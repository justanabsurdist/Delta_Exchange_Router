"""
A look inside Model 2, the fill model, for the Models page.

- Decision surface: fill probability, expected adverse move and the resulting maker or taker choice over a grid
  of spreads and timeouts, using the same rule as AdaptiveExecutionRouter.predict_route.
- Calibration: on the holdout the model never trained on, how often orders it gave a probability p actually filled
  (ten equal-count bins).
- Feature importances for the classifier and the adverse-move regressor.
"""

from __future__ import annotations

import time
from typing import Any

import numpy as np
from sklearn.metrics import roc_auc_score

from backend.execution_router import (
    FUTURES_MAKER_FEE_GST_BPS,
    FUTURES_TAKER_FEE_GST_BPS,
    SPREAD_SINGLE_LEG_MAKER_BPS,
    SPREAD_SINGLE_LEG_TAKER_BPS,
)
from backend.train_router import build_samples_from_real_candles

FEATURE_LABELS = {
    "spread_bps": "Spread",
    "signed_imbalance": "Book imbalance",
    "urgency_encoded": "Urgency",
    "timeout_sec": "Timeout τ",
    "is_derivative": "Derivative or perpetual",
}

SPREADS = [0.5, 1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 10.0, 14.0, 18.0, 24.0, 32.0]
TAUS = [1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 10.0, 15.0, 20.0, 30.0]

_calibration_cache: tuple[float, dict[str, Any]] | None = None


def _importances(bundle: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    names = bundle.get("feature_names") or list(FEATURE_LABELS)
    clf = bundle["fill_classifier"]
    reg = bundle["adverse_regressor"]
    try:
        clf_imp = np.mean([c.estimator.feature_importances_ for c in clf.calibrated_classifiers_], axis=0)
    except AttributeError:
        clf_imp = np.zeros(len(names))
    reg_imp = getattr(reg, "feature_importances_", np.zeros(len(names)))

    def pack(arr):
        order = np.argsort(arr)[::-1]
        return [{"key": names[i], "name": FEATURE_LABELS.get(names[i], names[i]), "value": round(float(arr[i]), 4)} for i in order]

    return {"fill": pack(np.asarray(clf_imp)), "adverse": pack(np.asarray(reg_imp))}


def decision_surface(bundle: dict[str, Any], category: str = "perpetual", urgency: int = 1, imbalance: float = 0.0) -> dict[str, Any]:
    is_deriv = 1 if category in ("native_spread", "outright_option") else 0
    grid = np.array([[s, imbalance, urgency, tau, is_deriv] for tau in TAUS for s in SPREADS], dtype=float)
    p = bundle["fill_classifier"].predict_proba(grid)[:, 1].reshape(len(TAUS), len(SPREADS))
    adv = np.clip(bundle["adverse_regressor"].predict(grid), 0.25, 22.0).reshape(len(TAUS), len(SPREADS))
    fee_diff = (
        SPREAD_SINGLE_LEG_TAKER_BPS - SPREAD_SINGLE_LEG_MAKER_BPS
        if is_deriv
        else FUTURES_TAKER_FEE_GST_BPS - FUTURES_MAKER_FEE_GST_BPS
    )
    savings = np.array([fee_diff + 0.5 * max(s, 2.5) for s in SPREADS])[None, :].repeat(len(TAUS), axis=0)
    maker = (p >= 0.52) & (adv <= savings) & (urgency != 2)
    return {
        "category": category,
        "spreads": SPREADS,
        "taus": TAUS,
        "p_fill": np.round(p, 4).tolist(),
        "adverse_bps": np.round(adv, 3).tolist(),
        "maker_saving_bps": np.round(savings, 3).tolist(),
        "maker": maker.tolist(),
        "maker_share": round(float(np.mean(maker)), 4),
        "rule": "Rest as maker when P(fill) ≥ 0.52 and the expected adverse move is below the fee and spread saving.",
    }


def calibration(bundle: dict[str, Any]) -> dict[str, Any]:
    global _calibration_cache
    if _calibration_cache and time.time() - _calibration_cache[0] < 900:
        return _calibration_cache[1]
    ds = build_samples_from_real_candles(("BTCUSD", "ETHUSD"))
    X, y = ds["hold_X"], ds["hold_yf"]
    if len(X) == 0:
        return {"available": False}
    p = bundle["fill_classifier"].predict_proba(X)[:, 1]
    # Equal-count bins: the model's probabilities sit mostly between 0.7 and 1.0, so fixed-width bins would leave
    # most of the diagram empty.
    order = np.argsort(p)
    bins = []
    for chunk in np.array_split(order, 10):
        if len(chunk) == 0:
            continue
        bins.append({
            "lo": round(float(p[chunk].min()), 3),
            "hi": round(float(p[chunk].max()), 3),
            "predicted": round(float(p[chunk].mean()), 4),
            "observed": round(float(y[chunk].mean()), 4),
            "count": int(len(chunk)),
        })
    try:
        auc = float(roc_auc_score(y, p))
    except ValueError:
        auc = None
    out = {
        "available": True,
        "bins": bins,
        "auc": round(auc, 4) if auc is not None else None,
        "brier": round(float(np.mean((p - y) ** 2)), 4),
        "base_rate": round(float(np.mean(y)), 4),
        "n": int(len(y)),
        "holdout_date_range": ds["holdout_date_range"],
    }
    _calibration_cache = (time.time(), out)
    return out


def model_insights(bundle: dict[str, Any], category: str = "perpetual") -> dict[str, Any]:
    return {
        "metrics": bundle.get("metrics", {}),
        "importances": _importances(bundle),
        "surface": decision_surface(bundle, category),
        "calibration": calibration(bundle),
        "fees_bps": {
            "perpetual_maker": round(FUTURES_MAKER_FEE_GST_BPS, 2),
            "perpetual_taker": round(FUTURES_TAKER_FEE_GST_BPS, 2),
            "spread_leg_maker": round(SPREAD_SINGLE_LEG_MAKER_BPS, 2),
            "spread_leg_taker": round(SPREAD_SINGLE_LEG_TAKER_BPS, 2),
        },
    }
