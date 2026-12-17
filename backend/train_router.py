from __future__ import annotations

from pathlib import Path
from typing import Any

import joblib
import numpy as np
from sklearn.calibration import CalibratedClassifierCV
from sklearn.ensemble import GradientBoostingClassifier, GradientBoostingRegressor

MODEL_DIR = Path(__file__).resolve().parent / "models"
MODEL_PATH = MODEL_DIR / "router_model.pkl"


def generate_microstructure_training_data(n_samples: int = 6000, seed: int = 42) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Generates realistic crypto derivatives L2 microstructure samples for calibrating Model #2:
    Features X = [spread_bps, signed_imbalance, urgency_encoded, timeout_sec, is_option_or_spread]
      - signed_imbalance: +1 means heavy same-side pressure (price running away -> low passive fill, high adverse/missed-fill cost)
                          -1 means heavy opposing supply hitting our passive peg (high fill prob)
    Targets:
      - y_fill: binary {0, 1} whether passive post-only Maker Peg fills within timeout τ
      - y_adv_bps: adverse selection + missed-move cost in bps when resting passively
    """
    rng = np.random.default_rng(seed)

    is_deriv = rng.binomial(1, 0.65, size=n_samples)
    spread_bps = np.where(
        is_deriv == 1,
        rng.gamma(shape=2.6, scale=14.0, size=n_samples) + 4.0,  # Option spreads: ~12-80 bps of option premium (equiv ~1.5-6 bps notional)
        rng.gamma(shape=2.0, scale=1.4, size=n_samples) + 0.8,   # Perps: ~1-8 bps
    )
    spread_bps = np.clip(spread_bps, 0.5, 160.0)

    urgency = rng.choice([0, 1, 2], size=n_samples, p=[0.30, 0.48, 0.22])
    signed_imbalance = np.clip(
        rng.normal(loc=0.18 * (urgency - 0.6), scale=0.38, size=n_samples),
        -0.95,
        0.95,
    )
    timeout_sec = rng.uniform(1.5, 10.0, size=n_samples)

    # Latent fill log-odds: passive order fills faster with longer τ, calm flow, and mild/negative same-side imbalance
    logit = (
        1.15
        + 0.22 * np.log1p(timeout_sec)
        - 1.95 * np.maximum(0.0, signed_imbalance)
        + 0.75 * np.maximum(0.0, -signed_imbalance)
        - 0.85 * (urgency == 2).astype(float)
        - 0.008 * spread_bps
    )
    fill_prob = 1.0 / (1.0 + np.exp(-logit))
    y_fill = rng.binomial(1, fill_prob)

    # Adverse selection & missed-fill cost in underlying-equivalent bps
    adv_bps = (
        0.95
        + 3.6 * np.maximum(0.0, signed_imbalance)
        + 4.4 * (urgency == 2).astype(float)
        + 0.8 * (urgency == 1).astype(float)
        + 0.018 * spread_bps
        + rng.normal(0.0, 0.45, size=n_samples)
    )
    adv_bps = np.clip(adv_bps, 0.3, 18.0)

    X = np.column_stack([spread_bps, signed_imbalance, urgency, timeout_sec, is_deriv])
    return X, y_fill, adv_bps


def train_and_save_router_model(output_path: Path = MODEL_PATH) -> dict[str, Any]:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    X, y_fill, y_adv = generate_microstructure_training_data(n_samples=6000, seed=42)

    split = 4800
    X_train, X_val = X[:split], X[split:]
    yf_train, yf_val = y_fill[:split], y_fill[split:]
    ya_train, ya_val = y_adv[:split], y_adv[split:]

    base_clf = GradientBoostingClassifier(
        n_estimators=120,
        max_depth=3,
        learning_rate=0.06,
        random_state=42,
    )
    calibrated_clf = CalibratedClassifierCV(estimator=base_clf, method="sigmoid", cv=3)
    calibrated_clf.fit(X_train, yf_train)

    adv_reg = GradientBoostingRegressor(
        n_estimators=120,
        max_depth=3,
        learning_rate=0.06,
        random_state=42,
    )
    adv_reg.fit(X_train, ya_train)

    val_acc = float(np.mean(calibrated_clf.predict(X_val) == yf_val))
    val_mae = float(np.mean(np.abs(adv_reg.predict(X_val) - ya_val)))

    bundle = {
        "feature_names": ["spread_bps", "signed_imbalance", "urgency_encoded", "timeout_sec", "is_derivative"],
        "fill_classifier": calibrated_clf,
        "adverse_regressor": adv_reg,
        "metrics": {
            "val_fill_accuracy": round(val_acc, 4),
            "val_adverse_mae_bps": round(val_mae, 4),
            "n_train": split,
        },
    }
    joblib.dump(bundle, output_path)
    return bundle["metrics"]


if __name__ == "__main__":
    metrics = train_and_save_router_model()
    print(f"Saved calibrated router model to {MODEL_PATH}: {metrics}")
