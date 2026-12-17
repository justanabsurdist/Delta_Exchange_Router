from __future__ import annotations

import json
import math
import os
import time
from pathlib import Path
from typing import Any

import httpx
import numpy as np
from dotenv import load_dotenv

ENV_PATH = Path(__file__).resolve().parent.parent / ".env"
load_dotenv(dotenv_path=ENV_PATH)

DATA_DIR = Path(__file__).resolve().parent / "data"
CANDLES_CACHE_PATH = DATA_DIR / "real_candles_cache.json"

CACHE_TTL_SEC = 1800.0  # 30 minutes


def _load_cache() -> dict[str, Any]:
    if CANDLES_CACHE_PATH.exists():
        try:
            return json.loads(CANDLES_CACHE_PATH.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def _save_cache(cache: dict[str, Any]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CANDLES_CACHE_PATH.write_text(json.dumps(cache), encoding="utf-8")


def _fetch_candles_sync(base_url: str, symbol: str, resolution: str, start_ts: int, end_ts: int) -> list[dict[str, Any]]:
    url = f"{base_url.rstrip('/')}/v2/history/candles"
    params = {
        "resolution": resolution,
        "symbol": symbol,
        "start": start_ts,
        "end": end_ts,
    }
    with httpx.Client(timeout=8.0, headers={"Accept": "application/json", "User-Agent": "DeltaExecutionRouter/2.0"}) as client:
        resp = client.get(url, params=params)
        resp.raise_for_status()
        payload = resp.json()
        candles = payload.get("result") or []
        # Normalize ascending chronological order by timestamp
        candles.sort(key=lambda c: int(c.get("time", 0)))
        return candles


async def _fetch_candles_async(base_url: str, symbol: str, resolution: str, start_ts: int, end_ts: int) -> list[dict[str, Any]]:
    url = f"{base_url.rstrip('/')}/v2/history/candles"
    params = {
        "resolution": resolution,
        "symbol": symbol,
        "start": start_ts,
        "end": end_ts,
    }
    async with httpx.AsyncClient(timeout=6.0, headers={"Accept": "application/json", "User-Agent": "DeltaExecutionRouter/2.0"}) as client:
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        payload = resp.json()
        candles = payload.get("result") or []
        candles.sort(key=lambda c: int(c.get("time", 0)))
        return candles


def fetch_or_load_candles(symbol: str, resolution: str, lookback_days: int) -> list[dict[str, Any]]:
    """
    Synchronous loader for real Delta Exchange /v2/history/candles.
    Uses fresh cache (<30m), otherwise fetches from Testnet / Prod public API and persists locally.
    Falls back cleanly to cached real candles if offline.
    """
    cache = _load_cache()
    key = f"{symbol}:{resolution}:{lookback_days}d"
    now = time.time()
    entry = cache.get(key)
    if entry and (now - float(entry.get("fetched_at", 0.0))) < CACHE_TTL_SEC and entry.get("candles"):
        return entry["candles"]

    end_ts = int(now)
    start_ts = end_ts - lookback_days * 86400
    urls = [
        os.getenv("DELTA_BASE_URL", "https://cdn-ind.testnet.deltaex.org"),
        os.getenv("DELTA_PUBLIC_MARKET_URL", "https://api.india.delta.exchange"),
    ]
    for base in urls:
        try:
            candles = _fetch_candles_sync(base, symbol, resolution, start_ts, end_ts)
            if candles:
                cache[key] = {
                    "fetched_at": now,
                    "source_url": base,
                    "symbol": symbol,
                    "resolution": resolution,
                    "candles": candles,
                }
                _save_cache(cache)
                return candles
        except Exception:
            continue

    if entry and entry.get("candles"):
        return entry["candles"]
    return []


async def fetch_or_load_candles_async(symbol: str, resolution: str, lookback_days: int) -> tuple[list[dict[str, Any]], str]:
    """
    Async loader for FastAPI endpoints; returns (candles, source_tag).
    """
    cache = _load_cache()
    key = f"{symbol}:{resolution}:{lookback_days}d"
    now = time.time()
    entry = cache.get(key)
    if entry and (now - float(entry.get("fetched_at", 0.0))) < CACHE_TTL_SEC and entry.get("candles"):
        return entry["candles"], "delta_history_candles_cached"

    end_ts = int(now)
    start_ts = end_ts - lookback_days * 86400
    urls = [
        os.getenv("DELTA_BASE_URL", "https://cdn-ind.testnet.deltaex.org"),
        os.getenv("DELTA_PUBLIC_MARKET_URL", "https://api.india.delta.exchange"),
    ]
    for base in urls:
        try:
            candles = await _fetch_candles_async(base, symbol, resolution, start_ts, end_ts)
            if candles:
                cache[key] = {
                    "fetched_at": now,
                    "source_url": base,
                    "symbol": symbol,
                    "resolution": resolution,
                    "candles": candles,
                }
                _save_cache(cache)
                return candles, f"delta_v2_history_candles ({base})"
        except Exception:
            continue

    if entry and entry.get("candles"):
        return entry["candles"], "delta_history_candles_offline_cache"
    return [], "unavailable"


def compute_iv_regime_from_candles(
    hourly_candles: list[dict[str, Any]],
    live_atm_iv_decimal: float,
) -> tuple[float, float]:
    """
    Computes rolling 24-hour annualized realized volatility across real 1h Delta candles:
      sigma_24h = std(log(close_t / close_{t-1})) * sqrt(24 * 365)
    Returns (latest_realized_vol_decimal, empirical_iv_rank_pct) where IV Rank is the
    percentile (0..99) of live_atm_iv_decimal against the historical rolling 24h RV distribution.
    """
    closes = [float(c["close"]) for c in hourly_candles if float(c.get("close", 0.0)) > 0.0]
    if len(closes) < 30:
        fallback_rv = round(max(0.25, live_atm_iv_decimal * 0.85), 4)
        return fallback_rv, 55.0

    arr = np.asarray(closes, dtype=float)
    log_rets = np.diff(np.log(arr))
    ann_factor = math.sqrt(24.0 * 365.0)

    window = 24
    rolling_rvs: list[float] = []
    for idx in range(window, len(log_rets) + 1):
        seg = log_rets[idx - window : idx]
        rv = float(np.std(seg, ddof=1) * ann_factor)
        if rv > 0.05:
            rolling_rvs.append(rv)

    if not rolling_rvs:
        rv_all = float(np.std(log_rets, ddof=1) * ann_factor)
        return round(max(0.15, rv_all), 4), 50.0

    rv_arr = np.asarray(rolling_rvs, dtype=float)
    latest_rv = float(rv_arr[-1])
    # Empirical percentile of live ATM IV against historical realized volatility regime
    percentile = float(np.mean(rv_arr <= live_atm_iv_decimal) * 100.0)
    iv_rank_pct = round(max(1.0, min(99.0, percentile)), 1)
    return round(latest_rv, 4), iv_rank_pct
