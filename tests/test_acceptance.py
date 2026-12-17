from __future__ import annotations

from fastapi.testclient import TestClient

from backend.main import app


client = TestClient(app)


def setup_function() -> None:
    client.post(
        "/api/config",
        json={
            "routing_mode": "execution_router",
            "max_risk_usd": 200.0,
            "allowed_instruments": ["perpetual", "native_spread", "outright_option"],
            "min_book_depth_usd": 5000.0,
            "min_confidence": 0.55,
            "maker_timeout_sec": 6.0,
            "timeout_action": "taker_fallback",
            "max_slippage_bps": 25.0,
            "approval_mode": "auto",
            "fallback_policy": "perpetual",
            "dry_run_mode": True,
        },
    )
    client.post("/api/audit-log/reset")


def test_dashboard_health_and_live_market_endpoint() -> None:
    html_resp = client.get("/")
    assert html_resp.status_code == 200
    assert "Execution Router" in html_resp.text
    assert "/static/app.js" in html_resp.text

    health = client.get("/api/health").json()
    assert health["status"] == "ok"
    assert health["router_model_metrics"]["dataset_bars"] >= 1000

    mkt = client.get("/api/live-market/BTCUSD")
    assert mkt.status_code == 200
    mdata = mkt.json()
    assert mdata["symbol"] == "BTCUSD"
    assert mdata["spot_price"] > 0
    assert mdata["perpetual"]["symbol"] == "BTCUSD.P"


def test_hero_spread_selection_and_duplicate_desync_blocker() -> None:
    # Standard TradingView webhook payload — zero scenario_hint fields
    r1 = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "DELTAIN:BTCUSD.P",
            "side": "buy",
            "horizon": "4h",
            "urgency": "moderate",
        },
    )
    assert r1.status_code == 200
    card1 = r1.json()
    assert card1["status"] == "FILLED"
    assert card1["pre_trade_check"]["passed"] is True
    assert card1["selected_type"] == "native_spread"
    assert card1["selected_contract"].startswith("CS-BTC-")
    assert card1["lots"] >= 1
    assert card1["max_loss_usd"] is not None and card1["max_loss_usd"] <= 200.0
    assert len(card1["execution"]["lifecycle_steps"]) >= 1

    # Duplicate BUY BTCUSD -> deterministically blocked before Models #1 or #2
    r2 = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "BTCUSD",
            "side": "buy",
            "horizon": "4h",
            "urgency": "moderate",
        },
    )
    assert r2.status_code == 200
    card2 = r2.json()
    assert card2["status"] == "BLOCKED"
    assert card2["pre_trade_check"]["passed"] is False
    assert card2["candidates_evaluated"] == []
    assert card2["execution"]["route"] == "NONE"


def test_thin_liquidity_solusd_fallback() -> None:
    r = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "SOLUSD",
            "side": "buy",
            "horizon": "4h",
            "urgency": "moderate",
        },
    )
    assert r.status_code == 200
    card = r.json()
    assert card["status"] == "FALLBACK_PERP"
    assert card["selected_type"] == "perpetual"
    assert card["selected_contract"] == "SOLUSD.P"


def test_breakout_urgency_routes_taker() -> None:
    r = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "BTCUSD",
            "side": "buy",
            "horizon": "15m",
            "urgency": "breakout",
        },
    )
    assert r.status_code == 200
    card = r.json()
    assert card["status"] == "FILLED"
    assert card["execution"]["route"] == "TAKER"


def test_suggest_first_confirm_and_override_to_perpetual() -> None:
    cfg = client.get("/api/config").json()
    cfg["approval_mode"] = "suggest_first"
    client.post("/api/config", json=cfg)

    # First signal -> SUGGESTED -> Trader overrides back to plain Perpetual
    r1 = client.post(
        "/webhook/tradingview",
        json={"symbol": "BTCUSD", "side": "buy", "horizon": "4h", "urgency": "moderate"},
    )
    assert r1.status_code == 200
    sug1 = r1.json()
    assert sug1["status"] == "SUGGESTED"
    assert sug1["selected_type"] == "native_spread"

    ov = client.post(
        f"/api/audit-log/{sug1['trade_id']}/approval",
        json={"action": "override_perpetual"},
    )
    assert ov.status_code == 200
    ov_card = ov.json()
    assert ov_card["status"] == "FILLED"
    assert ov_card["selected_contract"] == "BTCUSD.P"
    assert ov_card["selected_type"] == "perpetual"

    # Reset and test confirming the recommended spread
    client.post("/api/audit-log/reset")
    r2 = client.post(
        "/webhook/tradingview",
        json={"symbol": "BTCUSD", "side": "buy", "horizon": "4h", "urgency": "moderate"},
    )
    sug2 = r2.json()
    assert sug2["status"] == "SUGGESTED"

    conf = client.post(
        f"/api/audit-log/{sug2['trade_id']}/approval",
        json={"action": "approve_recommended"},
    )
    assert conf.status_code == 200
    conf_card = conf.json()
    assert conf_card["status"] == "FILLED"
    assert conf_card["selected_contract"].startswith("CS-BTC-")


def test_allowed_instruments_perpetual_only_mandate() -> None:
    cfg = client.get("/api/config").json()
    cfg["allowed_instruments"] = ["perpetual"]
    client.post("/api/config", json=cfg)

    r = client.post(
        "/webhook/tradingview",
        json={"symbol": "BTCUSD", "side": "buy", "horizon": "4h", "urgency": "moderate"},
    )
    assert r.status_code == 200
    card = r.json()
    assert card["status"] == "FILLED"
    assert card["selected_contract"] == "BTCUSD.P"
    assert card["selected_type"] == "perpetual"


def test_real_candle_replay_benchmark() -> None:
    resp = client.get("/api/replay-benchmark")
    assert resp.status_code == 200
    data = resp.json()
    assert data["sample_size"] >= 200
    assert "UTC" in data["date_range_utc"]
    assert data["exchange_impact"]["trader_cost_reduction_pct"] > 20.0
    assert data["exchange_impact"]["options_flow_unlocked_pct"] > 0.0

    by_id = {p["policy_id"]: p for p in data["policies"]}
    assert by_id["delta_execution_router"]["total_net_cost_bps"] < by_id["always_market"]["total_net_cost_bps"]
    assert by_id["delta_execution_router"]["total_net_cost_bps"] < by_id["naive_maker"]["total_net_cost_bps"]


def test_judge_custom_qty_hint_xrpusd_and_direct_perpetual_mode() -> None:
    # Custom qty_hint respected within max_risk_usd cap on CS- spread
    r_qty = client.post(
        "/webhook/tradingview",
        json={"symbol": "BTCUSD", "side": "buy", "horizon": "4h", "urgency": "moderate", "qty_hint": 3},
    )
    assert r_qty.status_code == 200
    c_qty = r_qty.json()
    assert c_qty["status"] == "FILLED"
    assert c_qty["lots"] == 3

    # XRPUSD thin option book cleanly falls back to XRPUSD.P
    r_xrp = client.post(
        "/webhook/tradingview",
        json={"symbol": "XRPUSD", "side": "sell", "horizon": "1h", "urgency": "moderate"},
    )
    assert r_xrp.status_code == 200
    c_xrp = r_xrp.json()
    assert c_xrp["status"] == "FALLBACK_PERP"
    assert c_xrp["selected_contract"] == "XRPUSD.P"

    # Direct Perpetual top-level toggle bypasses Hero Model #1 and routes market taker
    client.post("/api/audit-log/reset")
    cfg = client.get("/api/config").json()
    cfg["routing_mode"] = "direct_perpetual"
    client.post("/api/config", json=cfg)

    r_dir = client.post(
        "/webhook/tradingview",
        json={"symbol": "ETHUSD", "side": "sell", "horizon": "4h", "urgency": "moderate"},
    )
    assert r_dir.status_code == 200
    c_dir = r_dir.json()
    assert c_dir["routing_mode"] == "direct_perpetual"
    assert c_dir["selected_contract"] == "ETHUSD.P"
    assert c_dir["execution"]["route"] == "TAKER"
    assert c_dir["execution"]["estimated_savings_bps"] == 0.0


def test_forecast_model_insights_and_replay_curve() -> None:
    fc = client.get("/api/forecast/BTC").json()
    assert fc["symbol"] == "BTCUSD"
    assert len(fc["forecast"]) == 25
    last = fc["forecast"][-1]
    # The cone widens with the horizon and the 50% band sits inside the 90% band.
    assert last["lo90"] < last["lo50"] < last["mid"] < last["hi50"] < last["hi90"]
    params = fc["volatility"]["params"]
    assert 0 < params["persistence"] < 1
    assert 0.0 <= fc["volatility"]["backtest"]["coverage90"] <= 1.0
    assert client.get("/api/forecast/DOGEUSD").status_code == 404

    ins = client.get("/api/models/insights?category=native_spread").json()
    surface = ins["surface"]
    assert len(surface["p_fill"]) == len(surface["taus"])
    assert len(surface["p_fill"][0]) == len(surface["spreads"])
    assert ins["calibration"]["available"] and len(ins["calibration"]["bins"]) == 10
    assert abs(sum(x["value"] for x in ins["importances"]["fill"]) - 1.0) < 0.01
    assert client.get("/api/models/insights?category=nonsense").status_code == 400

    curve = client.get("/api/replay-benchmark/curve?timeout_sec=6").json()
    bench = client.get("/api/replay-benchmark?timeout_sec=6").json()
    assert curve["n"] == bench["sample_size"]
    points = [p["router"] for p in curve["curve"]]
    assert len(points) <= 180
    # Average saving per alert implied by the curve matches the benchmark table.
    by = {p["policy_id"]: p for p in bench["policies"]}
    expected = by["always_market"]["total_net_cost_bps"] - by["delta_execution_router"]["total_net_cost_bps"]
    assert abs(curve["total_saved_bps"] / curve["n"] - expected) < 0.05
    assert sum(curve["histogram"]["router"]) == curve["n"]
