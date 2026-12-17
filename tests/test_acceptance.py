from __future__ import annotations

from fastapi.testclient import TestClient

from backend.main import app


client = TestClient(app)


def setup_function() -> None:
    # Run unit/acceptance checks in deterministic Dry-Run mode first so no external network is needed
    client.post(
        "/api/config",
        json={
            "routing_mode": "execution_router",
            "max_risk_usd": 200.0,
            "allowed_instruments": ["perpetual", "native_spread", "outright_option"],
            "min_book_depth_usd": 5000.0,
            "min_confidence": 0.55,
            "fallback_policy": "perpetual",
            "maker_timeout_sec": 4.0,
            "dry_run_mode": True,
        },
    )
    client.post("/api/audit-log/reset")


def test_dashboard_and_health() -> None:
    html_resp = client.get("/")
    assert html_resp.status_code == 200
    assert "Delta Execution Router" in html_resp.text

    health = client.get("/api/health")
    assert health.status_code == 200
    body = health.json()
    assert body["status"] == "ok"
    assert "val_fill_accuracy" in body["router_model_metrics"]


def test_scenario_1_hero_and_scenario_2_desync_block() -> None:
    # Scenario 1: Hero Run -> CS- Native Spread + Maker Peg + capped max loss <= $200
    r1 = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "BTCUSD",
            "side": "buy",
            "horizon": "4h",
            "urgency": "moderate",
            "scenario_hint": "hero",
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
    assert card1["execution"]["route"] == "MAKER_PEG"
    assert card1["execution"]["estimated_savings_bps"] > 0
    assert len(card1["candidates_evaluated"]) >= 3

    # Scenario 2: Re-fire duplicate BUY BTCUSD -> BLOCKED at Pre-Trade Gate before Models #1 or #2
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


def test_scenario_3_thin_altcoin_fallback() -> None:
    r3 = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "SOLUSD",
            "side": "buy",
            "horizon": "4h",
            "urgency": "moderate",
            "scenario_hint": "thin_liquidity",
        },
    )
    assert r3.status_code == 200
    card3 = r3.json()
    assert card3["status"] == "FALLBACK_PERP"
    assert card3["selected_type"] == "perpetual"
    assert card3["selected_contract"] == "SOLUSD.P"


def test_scenario_4_urgent_breakout_switches_to_taker() -> None:
    r4 = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "BTCUSD",
            "side": "buy",
            "horizon": "15m",
            "urgency": "breakout",
            "scenario_hint": "breakout",
        },
    )
    assert r4.status_code == 200
    card4 = r4.json()
    assert card4["status"] == "FILLED"
    assert card4["execution"]["route"] == "TAKER"


def test_scenario_5_one_click_manual_approval_flow() -> None:
    cfg = client.get("/api/config").json()
    cfg["fallback_policy"] = "manual_approval"
    client.post("/api/config", json=cfg)

    r5 = client.post(
        "/webhook/tradingview",
        json={
            "symbol": "ETHUSD",
            "side": "buy",
            "horizon": "4h",
            "urgency": "moderate",
            "scenario_hint": "manual_approval",
        },
    )
    assert r5.status_code == 200
    pending = r5.json()
    assert pending["status"] == "PENDING_APPROVAL"
    assert pending["execution"]["route"] == "PENDING"

    # Approve via 1-Click endpoint
    approved = client.post(
        f"/api/audit-log/{pending['trade_id']}/approval",
        json={"action": "approve"},
    )
    assert approved.status_code == 200
    done = approved.json()
    assert done["status"] == "FILLED"
    assert done["execution"]["route"] in ("MAKER_PEG", "TAKER")


def test_replay_benchmark_proves_router_beats_both_baselines() -> None:
    resp = client.get("/api/replay-benchmark")
    assert resp.status_code == 200
    data = resp.json()
    by_id = {p["policy_id"]: p for p in data["policies"]}
    assert set(by_id.keys()) == {"always_market", "naive_maker", "delta_execution_router"}

    router_cost = by_id["delta_execution_router"]["total_net_cost_bps"]
    market_cost = by_id["always_market"]["total_net_cost_bps"]
    naive_cost = by_id["naive_maker"]["total_net_cost_bps"]

    assert router_cost < market_cost
    assert router_cost < naive_cost
    assert by_id["delta_execution_router"]["savings_vs_market_pct"] > 25.0
