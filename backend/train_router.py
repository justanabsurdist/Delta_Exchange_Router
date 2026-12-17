from __future__ import annotations

import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import joblib
import numpy as np
from sklearn.calibration import CalibratedClassifierCV
from sklearn.ensemble import GradientBoostingClassifier, GradientBoostingRegressor

from backend.market_history import fetch_or_load_candles

MODEL_DIR = Path(__file__).resolve().parent / "models"
MODEL_PATH = MODEL_DIR / "router_model.pkl"

TIMEOUT_GRID = [3.0, 6.0, 10.0, 15.0]


def build_samples_from_real_candles(
    symbols: tuple[str, ...] = ("BTCUSD", "ETHUSD"),
    timeout_override: float | None = None,
) -> dict[str, Any]:
    """
    Constructs genuine microstructure samples from consecutive real Delta Exchange 5m bars (bar_t, bar_{t+1}).
    Returns chronological train (first 70% per symbol) and holdout (last 30% per symbol) arrays + metadata.
    """
    train_X, train_yf, train_ya = [], [], []
    hold_X, hold_yf, hold_ya, hold_spread_bps, hold_times = [], [], [], [], []

    total_bars_used = 0
    all_times: list[int] = []

    for sym in symbols:
        candles = fetch_or_load_candles(sym, "5m", 5)
        if len(candles) < 60:
            continue

        total_bars_used += len(candles)
        opens = np.array([float(c["open"]) for c in candles], dtype=float)
        highs = np.array([float(c["high"]) for c in candles], dtype=float)
        lows = np.array([float(c["low"]) for c in candles], dtype=float)
        closes = np.array([float(c["close"]) for c in candles], dtype=float)
        vols = np.array([max(1.0, float(c.get("volume") or 1.0)) for c in candles], dtype=float)
        times = np.array([int(c["time"]) for c in candles], dtype=int)
        all_times.extend(times.tolist())

        ranges = np.maximum(highs - lows, closes * 1e-5)
        log_rets = np.abs(np.diff(np.log(np.maximum(closes, 1e-6)), prepend=np.log(closes[0])))

        # Rolling 24-bar (2-hour) realized vol for regime classification
        rolling_vols = np.array(
            [np.std(log_rets[max(0, i - 24) : i + 1]) for i in range(len(candles))],
            dtype=float,
        )
        vol_55th = float(np.percentile(rolling_vols[24:], 55.0)) if len(rolling_vols) > 30 else 0.0

        split_idx = int(len(candles) * 0.70)

        for t in range(20, len(candles) - 1):
            o_t, h_t, l_t, c_t, v_t = opens[t], highs[t], lows[t], closes[t], vols[t]
            h_next, l_next, c_next = highs[t + 1], lows[t + 1], closes[t + 1]
            if c_t <= 0 or o_t <= 0:
                continue

            # Only directional bars (TradingView signals fire on directional momentum/breakout bars)
            if abs(c_t - o_t) < 1e-8:
                continue
            side = 1 if c_t > o_t else -1

            mean_vol_20 = float(np.mean(vols[t - 20 : t]))
            mean_rng_20 = float(np.mean(ranges[t - 20 : t]))

            spread_proxy_bps = float(np.clip(((h_t - l_t) / c_t) * 1e4 * 0.12, 0.8, 45.0))
            signed_imbalance = float(np.clip(((c_t - o_t) / ranges[t]) * side, -0.98, 0.98))

            if v_t > 1.7 * mean_vol_20 and ranges[t] > 1.3 * mean_rng_20:
                urgency_enc = 2  # Breakout
            elif v_t < 0.75 * mean_vol_20:
                urgency_enc = 0  # Low urgency
            else:
                urgency_enc = 1  # Moderate

            is_deriv = 1 if rolling_vols[t] >= vol_55th else 0

            tau = float(timeout_override) if timeout_override is not None else TIMEOUT_GRID[t % len(TIMEOUT_GRID)]
            # Passive touch window scales monotonically with timeout τ relative to the 5m bar horizon
            touch_tol = 0.00028 * (tau / 6.0) - 0.00040

            if side == 1:
                filled = 1 if l_next <= c_t * (1.0 + touch_tol) else 0
                if filled:
                    # Scale post-fill adverse excursion from 5m (300s) bar to τ-second waiting window
                    adv_bps = max(0.25, ((c_t - l_next) / c_t) * 1e4 * math.sqrt(tau / 300.0))
                else:
                    # Unfilled passive order misses the directional move
                    adv_bps = max(1.2, ((c_next - c_t) / c_t) * 1e4)
            else:
                filled = 1 if h_next >= c_t * (1.0 - touch_tol) else 0
                if filled:
                    adv_bps = max(0.25, ((h_next - c_t) / c_t) * 1e4 * math.sqrt(tau / 300.0))
                else:
                    adv_bps = max(1.2, ((c_t - c_next) / c_t) * 1e4)

            adv_bps = float(np.clip(adv_bps, 0.2, 22.0))
            feat = [spread_proxy_bps, signed_imbalance, urgency_enc, tau, is_deriv]

            if t < split_idx:
                train_X.append(feat)
                train_yf.append(filled)
                train_ya.append(adv_bps)
            else:
                hold_X.append(feat)
                hold_yf.append(filled)
                hold_ya.append(adv_bps)
                hold_spread_bps.append(float(np.clip(spread_proxy_bps * 0.45, 0.8, 12.0)))
                hold_times.append(int(times[t]))

    min_ts = min(all_times) if all_times else 0
    max_ts = max(all_times) if all_times else 0
    min_hold_ts = min(hold_times) if hold_times else min_ts
    max_hold_ts = max(hold_times) if hold_times else max_ts

    def _fmt_iso(ts: int) -> str:
        return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    return {
        "train_X": np.asarray(train_X, dtype=float),
        "train_yf": np.asarray(train_yf, dtype=int),
        "train_ya": np.asarray(train_ya, dtype=float),
        "hold_X": np.asarray(hold_X, dtype=float),
        "hold_yf": np.asarray(hold_yf, dtype=int),
        "hold_ya": np.asarray(hold_ya, dtype=float),
        "hold_spread_bps": np.asarray(hold_spread_bps, dtype=float),
        "hold_times": np.asarray(hold_times, dtype=int),
        "total_bars": total_bars_used,
        "symbols": list(symbols),
        "full_date_range": f"{_fmt_iso(min_ts)} -> {_fmt_iso(max_ts)}" if min_ts else "N/A",
        "holdout_date_range": f"{_fmt_iso(min_hold_ts)} -> {_fmt_iso(max_hold_ts)}" if min_hold_ts else "N/A",
    }


def train_and_save_router_model(output_path: Path = MODEL_PATH) -> dict[str, Any]:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    ds = build_samples_from_real_candles(("BTCUSD", "ETHUSD"))
    X_train, yf_train, ya_train = ds["train_X"], ds["train_yf"], ds["train_ya"]
    X_val, yf_val, ya_val = ds["hold_X"], ds["hold_yf"], ds["hold_ya"]

    if len(X_train) < 50 or len(X_val) < 20:
        raise RuntimeError(
            "Insufficient real Delta historical candles cached; check network connectivity to /v2/history/candles."
        )

    base_clf = GradientBoostingClassifier(
        n_estimators=140,
        max_depth=3,
        learning_rate=0.05,
        random_state=42,
    )
    calibrated_clf = CalibratedClassifierCV(estimator=base_clf, method="sigmoid", cv=3)
    calibrated_clf.fit(X_train, yf_train)

    adv_reg = GradientBoostingRegressor(
        n_estimators=140,
        max_depth=3,
        learning_rate=0.05,
        random_state=42,
    )
    adv_reg.fit(X_train, ya_train)

    val_acc = float(np.mean(calibrated_clf.predict(X_val) == yf_val))
    val_mae = float(np.mean(np.abs(adv_reg.predict(X_val) - ya_val)))

    metrics = {
        "val_fill_accuracy": round(val_acc, 4),
        "val_adverse_mae_bps": round(val_mae, 4),
        "n_train": int(len(X_train)),
        "n_holdout": int(len(X_val)),
        "dataset_bars": int(ds["total_bars"]),
        "symbols": ds["symbols"],
        "date_range": ds["full_date_range"],
        "holdout_date_range": ds["holdout_date_range"],
        "source": "Delta Exchange /v2/history/candles (5m real OHLCV)",
    }

    bundle = {
        "feature_names": ["spread_bps", "signed_imbalance", "urgency_encoded", "timeout_sec", "is_derivative"],
        "fill_classifier": calibrated_clf,
        "adverse_regressor": adv_reg,
        "metrics": metrics,
    }
    joblib.dump(bundle, output_path)
    return metrics


if __name__ == "__main__":
    info = train_and_save_router_model()
    print(f"Trained Model #2 on real Delta Exchange 5m candles -> {MODEL_PATH}:")
    for k, v in info.items():
        print(f"  {k}: {v}")
