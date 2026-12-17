"""
Short-horizon forecasts from real Delta Exchange hourly candles (GET /v2/history/candles, 1h, 30 days).

Two models, both refit on demand and cached for a few minutes:

1. Volatility: a GARCH(1,1) fitted by maximum likelihood on hourly log returns. It gives the conditional
   volatility path, a 24-hour volatility term structure, and a price cone (50% and 90% bands) for the next
   24 hours. Its 1-step bands are backtested on the final 30% of hours with parameters fitted on the first 70%.
2. Direction: a gradient-boosted classifier for "is the close 4 hours from now higher than now", trained on
   the first 70% of hours and scored on the last 30%, next to the naive "always the majority class" baseline.

Neither model is used to place orders. The router's decisions come from stage 2 (structure) and stage 3
(fill model); these forecasts are context for the trader and for the IV-versus-realized picture.
"""

from __future__ import annotations

import math
import time
from typing import Any

import numpy as np
from scipy.optimize import minimize
from sklearn.ensemble import GradientBoostingClassifier

from backend.market_history import fetch_or_load_candles_async

HOURS_PER_YEAR = 24.0 * 365.0
FORECAST_STEPS = 24
DIRECTION_HORIZON = 4
CACHE_TTL_SEC = 300.0

_cache: dict[str, tuple[float, dict[str, Any]]] = {}

DIRECTION_FEATURES = [
    ("ret_1h", "Return, last hour"),
    ("ret_4h", "Return, last 4h"),
    ("ret_12h", "Return, last 12h"),
    ("ret_24h", "Return, last 24h"),
    ("rv_24h", "Realized vol, 24h"),
    ("vol_ratio", "Vol, 6h against 24h"),
    ("range_pct", "Bar range"),
    ("volume_z", "Volume surprise"),
    ("hour_sin", "Hour of day (sin)"),
    ("hour_cos", "Hour of day (cos)"),
]


# --------------------------------------------------------------------------------------------- GARCH(1,1)
def _garch_filter(r: np.ndarray, omega: float, alpha: float, beta: float, h0: float) -> np.ndarray:
    h = np.empty(len(r) + 1)
    h[0] = h0
    for t in range(len(r)):
        h[t + 1] = omega + alpha * r[t] ** 2 + beta * h[t]
    return h


def _garch_nll(params: np.ndarray, r: np.ndarray, h0: float) -> float:
    omega, alpha, beta = params
    if omega <= 0 or alpha < 0 or beta < 0 or alpha + beta >= 0.999:
        return 1e12
    h = _garch_filter(r, omega, alpha, beta, h0)[:-1]
    h = np.maximum(h, 1e-10)
    return float(0.5 * np.sum(np.log(2 * math.pi) + np.log(h) + r**2 / h))


def fit_garch(r: np.ndarray) -> dict[str, float]:
    """Fit GARCH(1,1) to returns in percent. Falls back to a RiskMetrics-like model if the fit fails."""
    var = float(np.var(r))
    h0 = var
    best = None
    for a0, b0 in ((0.05, 0.90), (0.10, 0.85), (0.03, 0.95), (0.15, 0.75)):
        x0 = np.array([var * (1 - a0 - b0), a0, b0])
        res = minimize(
            _garch_nll,
            x0,
            args=(r, h0),
            method="L-BFGS-B",
            bounds=[(1e-8, var * 5), (0.0, 0.6), (0.0, 0.998)],
        )
        if np.isfinite(res.fun) and (best is None or res.fun < best.fun) and res.x[1] + res.x[2] < 0.999:
            best = res
    if best is None:
        return {"omega": var * 0.06, "alpha": 0.06, "beta": 0.88, "h0": h0, "fallback": True}
    omega, alpha, beta = (float(v) for v in best.x)
    return {"omega": omega, "alpha": alpha, "beta": beta, "h0": h0, "fallback": False}


def _garch_coverage(r: np.ndarray) -> dict[str, float]:
    """Fit on the first 70%, filter the rest with fixed parameters, count 1-step band hits."""
    split = int(len(r) * 0.7)
    train, test = r[:split], r[split:]
    p = fit_garch(train)
    h_all = _garch_filter(r, p["omega"], p["alpha"], p["beta"], p["h0"])
    h_test = h_all[split : split + len(test)]
    sd = np.sqrt(np.maximum(h_test, 1e-10))
    cover90 = float(np.mean(np.abs(test) <= 1.645 * sd))
    cover50 = float(np.mean(np.abs(test) <= 0.674 * sd))
    # Correlation between forecast vol and the absolute move that followed: does the model know when it is calm?
    corr = float(np.corrcoef(sd, np.abs(test))[0, 1]) if len(test) > 5 else 0.0
    return {"coverage90": cover90, "coverage50": cover50, "vol_move_corr": corr, "n_test": int(len(test))}


# --------------------------------------------------------------------------------------------- Direction
def _direction_dataset(o, h, l, c, v, times) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    lc = np.log(c)
    r1 = np.diff(lc, prepend=lc[0])
    rows, labels, idx = [], [], []
    for t in range(24, len(c)):
        rv24 = float(np.std(r1[t - 23 : t + 1]))
        rv6 = float(np.std(r1[t - 5 : t + 1]))
        vol_mu = float(np.mean(v[t - 24 : t]))
        vol_sd = float(np.std(v[t - 24 : t])) or 1.0
        hour = (int(times[t]) // 3600) % 24
        rows.append(
            [
                r1[t],
                lc[t] - lc[t - 4],
                lc[t] - lc[t - 12],
                lc[t] - lc[t - 24],
                rv24 * math.sqrt(HOURS_PER_YEAR),
                rv6 / rv24 if rv24 > 0 else 1.0,
                (h[t] - l[t]) / c[t],
                (v[t] - vol_mu) / vol_sd,
                math.sin(2 * math.pi * hour / 24),
                math.cos(2 * math.pi * hour / 24),
            ]
        )
        labels.append(1 if t + DIRECTION_HORIZON < len(c) and c[t + DIRECTION_HORIZON] > c[t] else -1)
        idx.append(t)
    return np.asarray(rows, dtype=float), np.asarray(labels, dtype=int), np.asarray(idx, dtype=int)


def _direction_model(o, h, l, c, v, times) -> dict[str, Any]:
    X, y, idx = _direction_dataset(o, h, l, c, v, times)
    labelled = idx + DIRECTION_HORIZON < len(c)
    X_l, y_l = X[labelled], (y[labelled] == 1).astype(int)
    if len(X_l) < 120:
        return {"available": False}
    split = int(len(X_l) * 0.7)
    clf = GradientBoostingClassifier(n_estimators=120, max_depth=2, learning_rate=0.05, subsample=0.8, random_state=7)
    clf.fit(X_l[:split], y_l[:split])
    p_test = clf.predict_proba(X_l[split:])[:, 1]
    y_test = y_l[split:]
    acc = float(np.mean((p_test >= 0.5).astype(int) == y_test))
    base = float(max(np.mean(y_test), 1 - np.mean(y_test)))
    brier = float(np.mean((p_test - y_test) ** 2))
    # Refit on everything labelled before predicting the latest hour.
    clf_all = GradientBoostingClassifier(n_estimators=120, max_depth=2, learning_rate=0.05, subsample=0.8, random_state=7)
    clf_all.fit(X_l, y_l)
    p_up = float(clf_all.predict_proba(X[-1:])[0, 1])
    imp = clf_all.feature_importances_
    order = np.argsort(imp)[::-1]
    return {
        "available": True,
        "horizon_h": DIRECTION_HORIZON,
        "p_up": round(p_up, 4),
        "accuracy": round(acc, 4),
        "baseline": round(base, 4),
        "brier": round(brier, 4),
        "edge_pts": round((acc - base) * 100, 1),
        "n_train": int(split),
        "n_test": int(len(y_test)),
        "importances": [
            {"key": DIRECTION_FEATURES[i][0], "name": DIRECTION_FEATURES[i][1], "value": round(float(imp[i]), 4)}
            for i in order
        ],
    }


# --------------------------------------------------------------------------------------------- Entry point
async def build_forecast(symbol: str) -> dict[str, Any]:
    sym = symbol.strip().upper()
    hit = _cache.get(sym)
    if hit and time.time() - hit[0] < CACHE_TTL_SEC:
        return hit[1]

    candles, source = await fetch_or_load_candles_async(sym, "1h", 30)
    candles = sorted(candles, key=lambda k: int(k["time"]))
    if len(candles) < 200:
        raise ValueError(f"Not enough hourly candles for {sym} ({len(candles)}).")

    times = np.array([int(k["time"]) for k in candles])
    o = np.array([float(k["open"]) for k in candles])
    h = np.array([float(k["high"]) for k in candles])
    l = np.array([float(k["low"]) for k in candles])
    c = np.array([float(k["close"]) for k in candles])
    v = np.array([max(1.0, float(k.get("volume") or 1.0)) for k in candles])

    r = np.diff(np.log(c)) * 100.0  # percent
    r = r - np.mean(r)
    g = fit_garch(r)
    h_path = _garch_filter(r, g["omega"], g["alpha"], g["beta"], g["h0"])  # len(r)+1, last one is next hour
    persistence = g["alpha"] + g["beta"]
    long_run_var = g["omega"] / max(1e-9, 1 - persistence)
    h_next = float(h_path[-1])

    steps = np.arange(1, FORECAST_STEPS + 1)
    h_fore = long_run_var + persistence ** (steps - 1) * (h_next - long_run_var)
    cum_var = np.cumsum(h_fore)
    last = float(c[-1])
    t_last = int(times[-1])

    ann = lambda hv: float(math.sqrt(max(hv, 0.0) * HOURS_PER_YEAR) / 100.0)  # noqa: E731
    forecast = [{"t": t_last, "mid": last, "lo50": last, "hi50": last, "lo90": last, "hi90": last}]
    for k in range(FORECAST_STEPS):
        sd = math.sqrt(cum_var[k]) / 100.0
        forecast.append(
            {
                "t": t_last + 3600 * (k + 1),
                "mid": last,
                "lo50": last * math.exp(-0.674 * sd),
                "hi50": last * math.exp(0.674 * sd),
                "lo90": last * math.exp(-1.645 * sd),
                "hi90": last * math.exp(1.645 * sd),
            }
        )

    # Rolling 24h realized vol, GARCH conditional vol and EWMA (RiskMetrics, lambda 0.94), annualised.
    ewma = np.empty(len(r))
    ewma[0] = float(np.var(r[:24]))
    for t in range(1, len(r)):
        ewma[t] = 0.94 * ewma[t - 1] + 0.06 * r[t - 1] ** 2
    vol_series = []
    start = max(24, len(r) - 240)
    for t in range(start, len(r)):
        rv = float(np.std(r[t - 23 : t + 1]))
        vol_series.append(
            {
                "t": int(times[t + 1]),
                "rv24": round(rv * math.sqrt(HOURS_PER_YEAR) / 100.0, 4),
                "garch": round(ann(h_path[t]), 4),
                "ewma": round(ann(ewma[t]), 4),
            }
        )
    vol_forecast = [{"t": t_last + 3600 * int(k), "garch": round(ann(hv), 4)} for k, hv in zip(steps, h_fore)]

    cover = _garch_coverage(r)
    direction = _direction_model(o, h, l, c, v, times)

    history = [
        {"t": int(times[i]), "o": float(o[i]), "h": float(h[i]), "l": float(l[i]), "c": float(c[i])}
        for i in range(max(0, len(c) - 120), len(c))
    ]

    half_life = math.log(0.5) / math.log(persistence) if 0 < persistence < 1 else None
    out = {
        "symbol": sym,
        "source": source,
        "endpoint": "GET /v2/history/candles?resolution=1h (30 days)",
        "as_of": t_last,
        "last_price": last,
        "history": history,
        "forecast": forecast,
        "range_24h_pct": {
            "p50": round((math.exp(0.674 * math.sqrt(cum_var[-1]) / 100.0) - 1) * 100, 2),
            "p90": round((math.exp(1.645 * math.sqrt(cum_var[-1]) / 100.0) - 1) * 100, 2),
        },
        "volatility": {
            "series": vol_series,
            "forecast": vol_forecast,
            "now": round(ann(h_next), 4),
            "long_run": round(ann(long_run_var), 4),
            "params": {
                "omega": round(g["omega"], 6),
                "alpha": round(g["alpha"], 4),
                "beta": round(g["beta"], 4),
                "persistence": round(persistence, 4),
                "half_life_h": round(half_life, 1) if half_life else None,
                "fallback": g["fallback"],
            },
            "backtest": {k: (round(val, 4) if isinstance(val, float) else val) for k, val in cover.items()},
        },
        "direction": direction,
        "n_candles": int(len(c)),
    }
    _cache[sym] = (time.time(), out)
    return out
