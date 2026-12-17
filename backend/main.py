from __future__ import annotations

import json
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.delta_client import ContractQuote, DeltaClient, get_api_trace, start_api_trace
from backend.execution_router import AdaptiveExecutionRouter
from backend.forecasting import build_forecast
from backend.model_insights import model_insights
from backend.pre_trade_gate import PreTradeGate
from backend.replay_benchmark import ReplayBenchmarkEngine
from backend.schemas import (
    ExecutionAuditCard,
    ExecutionDetails,
    GuardrailConfig,
    IncomingSignalSummary,
    ManualApprovalAction,
    ReplayBenchmarkResponse,
    TradeStatus,
    WebhookAlert,
)
from backend.structure_selector import StructureSelector


BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"
DATA_DIR = Path(__file__).resolve().parent / "data"
AUDIT_LOG_PATH = DATA_DIR / "audit_log.json"


@dataclass
class PendingApprovalContext:
    alert: WebhookAlert
    recommended_quote: ContractQuote
    perpetual_quote: ContractQuote
    lots: int
    perp_lots: int
    max_loss_usd: float | None
    was_thin_book_fallback: bool


delta_client = DeltaClient()
pre_trade_gate = PreTradeGate(delta_client)
structure_selector = StructureSelector()
execution_router = AdaptiveExecutionRouter(delta_client)
replay_engine = ReplayBenchmarkEngine()

current_config = GuardrailConfig(dry_run_mode=delta_client.env_dry_run)
audit_cards: list[ExecutionAuditCard] = []
pending_approvals: dict[str, PendingApprovalContext] = {}
trade_counter = 1041


def _load_persisted_audit_log() -> None:
    global trade_counter
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if AUDIT_LOG_PATH.exists():
        try:
            raw = json.loads(AUDIT_LOG_PATH.read_text(encoding="utf-8"))
            for item in raw:
                card = ExecutionAuditCard.model_validate(item)
                audit_cards.append(card)
                if card.trade_id.startswith("SR-"):
                    try:
                        num = int(card.trade_id.split("-")[1])
                        trade_counter = max(trade_counter, num)
                    except ValueError:
                        pass
        except Exception:
            audit_cards.clear()


def _persist_audit_log() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    serialized = [c.model_dump() for c in audit_cards[:100]]
    AUDIT_LOG_PATH.write_text(json.dumps(serialized, indent=2), encoding="utf-8")


def _next_trade_id() -> str:
    global trade_counter
    trade_counter += 1
    return f"SR-{trade_counter}"


def _resolve_trade_status(outcome_type: str, route: str) -> TradeStatus:
    if route == "SKIPPED_NO_CHASE":
        return "SKIPPED_NO_CHASE"
    if outcome_type == "FALLBACK_PERP":
        return "FALLBACK_PERP"
    if route == "PARTIAL_TAKER":
        return "PARTIAL_TAKER"
    if route == "TIMEOUT_TAKER":
        return "TIMEOUT_TAKER"
    return "FILLED"


@asynccontextmanager
async def lifespan(_: FastAPI):
    _load_persisted_audit_log()
    yield
    await delta_client.close()


app = FastAPI(
    title="Delta Execution Router",
    description="Post-Signal Options Structuring and Microstructure-Aware Routing for Delta Exchange AlgoHub",
    version="2.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

if (FRONTEND_DIR / "static").exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR / "static")), name="static")


@app.get("/", include_in_schema=False)
async def serve_dashboard():
    index_file = FRONTEND_DIR / "index.html"
    if not index_file.exists():
        raise HTTPException(status_code=404, detail="Frontend index.html not found")
    return FileResponse(str(index_file))


@app.get("/api/health")
async def get_health() -> dict[str, Any]:
    delta_status = await delta_client.check_health()
    # In dry-run mode the gate checks a simulated wallet, so the UI should show that one too.
    session_wallet = (
        await delta_client.get_wallet_summary(dry_run=True) if current_config.dry_run_mode else delta_status.get("wallet")
    )
    return {
        "session_wallet": session_wallet,
        "status": "ok",
        "service": "delta-execution-router",
        "dry_run_mode": current_config.dry_run_mode,
        "routing_mode": current_config.routing_mode,
        "approval_mode": current_config.approval_mode,
        "router_model_metrics": execution_router._bundle.get("metrics", {}),
        "open_session_positions": delta_client.simulated_positions,
        "delta_api": delta_status,
    }


@app.get("/api/live-market/{symbol}")
async def get_live_market(symbol: str, side: str = "buy") -> dict[str, Any]:
    start_api_trace()
    clean_sym = symbol.strip().upper()
    if clean_sym in ("BTC", "ETH", "SOL"):
        clean_sym = f"{clean_sym}USD"
    norm_side = "sell" if side.lower() in ("sell", "short") else "buy"
    universe = await delta_client.get_market_universe(clean_sym, norm_side)
    p = universe.perpetual

    def _fmt_q(q: ContractQuote) -> dict[str, Any]:
        mid = max(1e-6, 0.5 * (q.best_bid + q.best_ask))
        spread_bps = round(((q.best_ask - q.best_bid) / max(mid, q.spot_price)) * 1e4, 2)
        return {
            "symbol": q.symbol,
            "category": q.category,
            "product_id": q.product_id,
            "mark_price": q.mark_price,
            "best_bid": q.best_bid,
            "best_ask": q.best_ask,
            "spread_bps": spread_bps,
            "book_depth_usd": q.book_depth_usd,
            "iv_pct": round(q.iv_decimal * 100.0, 1) if q.iv_decimal > 0 else None,
            "delta": q.delta,
            "theta_daily": q.theta_daily,
            "vega": q.vega,
        }

    return {
        "symbol": universe.symbol,
        "spot_price": round(universe.spot_price, 2),
        "realized_vol_pct": round(universe.realized_vol_decimal * 100.0, 1),
        "atm_iv_pct": round(universe.atm_iv_decimal * 100.0, 1),
        "iv_rank_pct": universe.iv_rank_pct,
        "data_source": universe.data_source,
        "perpetual": _fmt_q(p),
        "spreads": [_fmt_q(s) for s in universe.spreads],
        "outrights": [_fmt_q(o) for o in universe.outrights],
        "api_trace": [t.model_dump() for t in get_api_trace()],
    }


@app.get("/api/config", response_model=GuardrailConfig)
async def get_config() -> GuardrailConfig:
    return current_config


@app.post("/api/config", response_model=GuardrailConfig)
async def update_config(new_config: GuardrailConfig) -> GuardrailConfig:
    global current_config
    if not new_config.allowed_instruments:
        new_config.allowed_instruments = ["perpetual"]
    current_config = new_config
    return current_config


@app.get("/api/audit-log", response_model=list[ExecutionAuditCard])
async def get_audit_log() -> list[ExecutionAuditCard]:
    return audit_cards


@app.post("/api/audit-log/reset")
async def reset_audit_and_state() -> dict[str, Any]:
    global trade_counter
    audit_cards.clear()
    pending_approvals.clear()
    trade_counter = 1041
    _persist_audit_log()
    cleanup = await delta_client.reset_session_state()
    return {
        "status": "reset_complete",
        "audit_log_count": 0,
        **cleanup,
    }


@app.get("/api/replay-benchmark", response_model=ReplayBenchmarkResponse)
async def get_replay_benchmark(timeout_sec: float | None = None) -> ReplayBenchmarkResponse:
    tau = timeout_sec if timeout_sec is not None else current_config.maker_timeout_sec
    return replay_engine.run_benchmark(maker_timeout_sec=tau)


@app.get("/api/replay-benchmark/curve")
async def get_replay_curve(timeout_sec: float | None = None) -> dict[str, Any]:
    tau = timeout_sec if timeout_sec is not None else current_config.maker_timeout_sec
    tau = min(30.0, max(1.0, float(tau)))
    return replay_engine.run_curve(maker_timeout_sec=tau)


FORECAST_SYMBOLS = ("BTCUSD", "ETHUSD", "SOLUSD", "XRPUSD")


@app.get("/api/forecast/{symbol}")
async def get_forecast(symbol: str) -> dict[str, Any]:
    clean_sym = symbol.strip().upper()
    if clean_sym in ("BTC", "ETH", "SOL", "XRP"):
        clean_sym = f"{clean_sym}USD"
    if clean_sym not in FORECAST_SYMBOLS:
        raise HTTPException(status_code=404, detail=f"No forecast for {clean_sym}. Try one of {', '.join(FORECAST_SYMBOLS)}.")
    return await build_forecast(clean_sym)


@app.get("/api/models/insights")
async def get_model_insights(category: str = "perpetual") -> dict[str, Any]:
    if category not in ("perpetual", "native_spread", "outright_option"):
        raise HTTPException(status_code=400, detail="category must be perpetual, native_spread or outright_option")
    return model_insights(execution_router._bundle, category)


@app.post("/webhook/tradingview", response_model=ExecutionAuditCard)
async def handle_tradingview_webhook(alert: WebhookAlert) -> ExecutionAuditCard:
    start_api_trace()
    t_start = time.perf_counter()
    trade_id = _next_trade_id()
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    sig_summary = IncomingSignalSummary(
        symbol=alert.symbol,
        side=alert.side,
        horizon=alert.horizon,
        urgency=alert.urgency,
        timestamp=alert.effective_timestamp(),
    )

    # Stage 1: Deterministic Pre-Trade Safety Gate (Zero ML)
    gate_result, effective_risk_usd = await pre_trade_gate.evaluate(alert, current_config)
    if not gate_result.passed:
        card = ExecutionAuditCard(
            trade_id=trade_id,
            created_at=now_iso,
            routing_mode=current_config.routing_mode,
            status="BLOCKED",
            incoming_signal=sig_summary,
            pre_trade_check=gate_result,
            selection_rationale="Stopped at the account check. No structure was scored and no order was sent.",
            candidates_evaluated=[],
            execution=ExecutionDetails(
                route="NONE",
                order_type_sent="none",
                timeout_sec=current_config.maker_timeout_sec,
                execution_venue="blocked_pre_trade",
                market_baseline_bps=8.5,
                lifecycle_steps=["Blocked at the account check. No order was sent to Delta."],
                notes=gate_result.reason,
            ),
            api_trace=get_api_trace(),
            latency_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
        )
        audit_cards.insert(0, card)
        _persist_audit_log()
        return card

    # Stage 2: Hero Model #1 — Payoff & IV-Regime Structure Selector
    universe = await delta_client.get_market_universe(symbol=alert.symbol, side=alert.side)
    selection = structure_selector.select(
        alert=alert,
        universe=universe,
        config=current_config,
        effective_risk_usd=effective_risk_usd,
    )

    # Level 3 Control: Suggest-First or Low-Confidence / Thin-Book Manual Confirmation Pause
    if selection.outcome_type in ("SUGGESTED", "PENDING_APPROVAL"):
        was_thin = not any(
            c.contract_type in ("native_spread", "outright_option") and c.status != "REJECTED"
            for c in selection.evaluations
        )
        pending_approvals[trade_id] = PendingApprovalContext(
            alert=alert,
            recommended_quote=selection.selected_quote,
            perpetual_quote=selection.perpetual_quote,
            lots=selection.lots,
            perp_lots=selection.perp_lots,
            max_loss_usd=selection.max_loss_usd,
            was_thin_book_fallback=was_thin,
        )
        paused_status: TradeStatus = "SUGGESTED" if selection.outcome_type == "SUGGESTED" else "PENDING_APPROVAL"
        card = ExecutionAuditCard(
            trade_id=trade_id,
            created_at=now_iso,
            routing_mode=current_config.routing_mode,
            status=paused_status,
            incoming_signal=sig_summary,
            pre_trade_check=gate_result,
            iv_rank_pct=universe.iv_rank_pct,
            realized_vol_pct=round(universe.realized_vol_decimal * 100.0, 1),
            atm_iv_pct=round(universe.atm_iv_decimal * 100.0, 1),
            spot_price=round(universe.spot_price, 2),
            selected_contract=selection.selected_quote.symbol,
            selected_type=selection.selected_quote.category,  # type: ignore[arg-type]
            selected_product_id=selection.selected_quote.product_id,
            lots=selection.lots,
            max_loss_usd=selection.max_loss_usd,
            vega_reduction_pct=selection.vega_reduction_pct,
            selection_rationale=selection.rationale,
            candidates_evaluated=selection.evaluations,
            execution=ExecutionDetails(
                route="PENDING",
                order_type_sent="awaiting_trader_confirmation",
                best_bid=selection.selected_quote.best_bid,
                best_ask=selection.selected_quote.best_ask,
                timeout_sec=current_config.maker_timeout_sec,
                requested_lots=selection.lots,
                execution_venue="trader_confirmation_gate",
                market_baseline_bps=8.5,
                lifecycle_steps=[
                    f"Paused before placing any order. Confirm {selection.selected_quote.symbol}, or switch to {selection.perpetual_quote.symbol}."
                ],
                notes="Waiting for you to confirm or switch to the perpetual.",
            ),
            api_trace=get_api_trace(),
            latency_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
        )
        audit_cards.insert(0, card)
        _persist_audit_log()
        return card

    # Stage 3: Supporting Model #2 — Fill-Probability & Adverse-Selection Router
    force_mkt = selection.outcome_type == "DIRECT_PERP"
    exec_details = await execution_router.route_and_execute(
        quote=selection.selected_quote,
        alert=alert,
        lots=selection.lots,
        config=current_config,
        force_market=force_mkt,
    )

    final_status = _resolve_trade_status(selection.outcome_type, exec_details.route)

    # Record fallback session exposure whenever order wasn't booked live on Delta Testnet (dry-run or IP whitelist fallback)
    total_filled = exec_details.maker_filled_lots + exec_details.taker_converted_lots
    if exec_details.execution_venue != "delta_testnet_v2_live" and total_filled > 0:
        risk_reserved = selection.max_loss_usd if selection.max_loss_usd is not None else min(effective_risk_usd, 25.0)
        delta_client.record_executed_exposure(
            symbol=alert.symbol,
            side=alert.side,
            contract=selection.selected_quote.symbol,
            lots=total_filled,
            risk_usd=risk_reserved,
        )

    card = ExecutionAuditCard(
        trade_id=trade_id,
        created_at=now_iso,
        routing_mode=current_config.routing_mode,
        status=final_status,
        incoming_signal=sig_summary,
        pre_trade_check=gate_result,
        iv_rank_pct=universe.iv_rank_pct,
        realized_vol_pct=round(universe.realized_vol_decimal * 100.0, 1),
        atm_iv_pct=round(universe.atm_iv_decimal * 100.0, 1),
        spot_price=round(universe.spot_price, 2),
        selected_contract=selection.selected_quote.symbol,
        selected_type=selection.selected_quote.category,  # type: ignore[arg-type]
        selected_product_id=selection.selected_quote.product_id,
        lots=selection.lots,
        max_loss_usd=selection.max_loss_usd,
        vega_reduction_pct=selection.vega_reduction_pct,
        selection_rationale=selection.rationale,
        candidates_evaluated=selection.evaluations,
        execution=exec_details,
        api_trace=get_api_trace(),
        latency_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
    )
    audit_cards.insert(0, card)
    _persist_audit_log()
    return card


@app.post("/api/audit-log/{trade_id}/approval", response_model=ExecutionAuditCard)
async def resolve_manual_approval(trade_id: str, body: ManualApprovalAction) -> ExecutionAuditCard:
    start_api_trace()
    target_idx = next((i for i, c in enumerate(audit_cards) if c.trade_id == trade_id), None)
    if target_idx is None:
        raise HTTPException(status_code=404, detail=f"Trade {trade_id} not found")

    card = audit_cards[target_idx]
    if card.status not in ("PENDING_APPROVAL", "SUGGESTED"):
        raise HTTPException(status_code=400, detail=f"Trade {trade_id} is not awaiting confirmation (status={card.status})")

    ctx = pending_approvals.pop(trade_id, None)
    if body.action == "reject" or ctx is None:
        card.status = "CANCELLED_BY_USER"
        card.execution.route = "NONE"
        card.execution.order_type_sent = "cancelled_by_trader"
        card.execution.lifecycle_steps.append("You dismissed the suggestion. No order was sent to Delta.")
        card.execution.notes = "Dismissed before execution."
        audit_cards[target_idx] = card
        _persist_audit_log()
        return card

    t0 = time.perf_counter()
    if body.action == "override_perpetual":
        exec_quote = ctx.perpetual_quote
        exec_lots = ctx.perp_lots
        card.selected_contract = exec_quote.symbol
        card.selected_type = "perpetual"
        card.selected_product_id = exec_quote.product_id
        card.lots = exec_lots
        card.max_loss_usd = None
        card.vega_reduction_pct = None
        card.selection_rationale = (
            f"You switched to the plain perpetual {exec_quote.symbol} ({exec_lots} lots). "
            f"Maker/taker routing still applied."
        )
        for ev in card.candidates_evaluated:
            if ev.contract_type == "perpetual":
                ev.status = "SELECTED"
                ev.reason = "Chosen by you."
            elif ev.status == "SELECTED":
                ev.status = "REJECTED"
                ev.reason = "Passed over when you switched to the perpetual."
        outcome_tag = "SELECTED"
    else:
        exec_quote = ctx.recommended_quote
        exec_lots = ctx.lots
        outcome_tag = "FALLBACK_PERP" if ctx.was_thin_book_fallback else "SELECTED"

    exec_details = await execution_router.route_and_execute(
        quote=exec_quote,
        alert=ctx.alert,
        lots=exec_lots,
        config=current_config,
        force_market=False,
    )
    prefix = "You switched to the perpetual. " if body.action == "override_perpetual" else "You confirmed. "
    exec_details.notes = f"{prefix}{exec_details.notes}"
    card.execution = exec_details
    card.status = _resolve_trade_status(outcome_tag, exec_details.route)
    card.api_trace = card.api_trace + get_api_trace()
    card.latency_ms = round(card.latency_ms + (time.perf_counter() - t0) * 1000.0, 2)

    total_filled = exec_details.maker_filled_lots + exec_details.taker_converted_lots
    if exec_details.execution_venue != "delta_testnet_v2_live" and total_filled > 0:
        delta_client.record_executed_exposure(
            symbol=ctx.alert.symbol,
            side=ctx.alert.side,
            contract=exec_quote.symbol,
            lots=total_filled,
            risk_usd=card.max_loss_usd or 20.0,
        )

    audit_cards[target_idx] = card
    _persist_audit_log()
    return card
