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

from backend.delta_client import ContractQuote, DeltaClient
from backend.execution_router import AdaptiveExecutionRouter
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
    quote: ContractQuote
    lots: int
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


@asynccontextmanager
async def lifespan(_: FastAPI):
    _load_persisted_audit_log()
    yield
    await delta_client.close()


app = FastAPI(
    title="Delta Execution Router",
    description="Post-Signal Options Structuring and Microstructure-Aware Routing for Delta Exchange AlgoHub",
    version="2.0.0",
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
    return {
        "status": "ok",
        "service": "delta-execution-router",
        "dry_run_mode": current_config.dry_run_mode,
        "routing_mode": current_config.routing_mode,
        "router_model_metrics": execution_router._bundle.get("metrics", {}),
        "open_session_positions": delta_client.simulated_positions,
        "delta_api": delta_status,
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


@app.post("/webhook/tradingview", response_model=ExecutionAuditCard)
async def handle_tradingview_webhook(alert: WebhookAlert) -> ExecutionAuditCard:
    t_start = time.perf_counter()
    # Allow stage demo preset buttons 4 (breakout) and 5 (manual_approval) to run seamlessly right after Scenario 1 & 2
    if alert.scenario_hint in ("breakout", "manual_approval"):
        delta_client.simulated_positions.pop(alert.symbol, None)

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
            selection_rationale="Execution halted at Pre-Trade Gate before invoking Models #1 or #2.",
            candidates_evaluated=[],
            execution=ExecutionDetails(
                route="NONE",
                order_type_sent="none",
                timeout_sec=current_config.maker_timeout_sec,
                execution_venue="blocked_pre_trade",
                market_baseline_bps=10.4,
                notes=gate_result.reason,
            ),
            latency_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
        )
        audit_cards.insert(0, card)
        _persist_audit_log()
        return card

    # Stage 2: Hero Model #1 — Payoff & IV-Regime Structure Selector
    universe = await delta_client.get_market_universe(
        symbol=alert.symbol,
        side=alert.side,
        scenario_hint=alert.scenario_hint,
    )
    selection = structure_selector.select(
        alert=alert,
        universe=universe,
        config=current_config,
        effective_risk_usd=effective_risk_usd,
    )

    # 1-Click Manual Approval Pause (when fallback_policy == "manual_approval" and thin book or low confidence)
    if selection.outcome_type == "PENDING_APPROVAL":
        was_thin = not any(
            c.contract_type in ("native_spread", "outright_option") and c.status != "REJECTED"
            for c in selection.evaluations
        )
        pending_approvals[trade_id] = PendingApprovalContext(
            alert=alert,
            quote=selection.selected_quote,
            lots=selection.lots,
            max_loss_usd=selection.max_loss_usd,
            was_thin_book_fallback=was_thin,
        )
        card = ExecutionAuditCard(
            trade_id=trade_id,
            created_at=now_iso,
            routing_mode=current_config.routing_mode,
            status="PENDING_APPROVAL",
            incoming_signal=sig_summary,
            pre_trade_check=gate_result,
            iv_rank_pct=universe.iv_rank_pct,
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
                order_type_sent="awaiting_user_approval",
                best_bid=selection.selected_quote.best_bid,
                best_ask=selection.selected_quote.best_ask,
                timeout_sec=current_config.maker_timeout_sec,
                execution_venue="human_in_the_loop_gate",
                market_baseline_bps=10.4,
                notes="Awaiting 1-Click Manual Approval from trader dashboard.",
            ),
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

    if selection.outcome_type == "FALLBACK_PERP":
        final_status: TradeStatus = "FALLBACK_PERP"
    elif exec_details.route == "TIMEOUT_TAKER":
        final_status = "TIMEOUT_TAKER"
    else:
        final_status = "FILLED"

    risk_reserved = selection.max_loss_usd if selection.max_loss_usd is not None else min(effective_risk_usd, 25.0)
    delta_client.record_executed_exposure(
        symbol=alert.symbol,
        side=alert.side,
        contract=selection.selected_quote.symbol,
        lots=selection.lots,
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
        latency_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
    )
    audit_cards.insert(0, card)
    _persist_audit_log()
    return card


@app.post("/api/audit-log/{trade_id}/approval", response_model=ExecutionAuditCard)
async def resolve_manual_approval(trade_id: str, body: ManualApprovalAction) -> ExecutionAuditCard:
    target_idx = next((i for i, c in enumerate(audit_cards) if c.trade_id == trade_id), None)
    if target_idx is None:
        raise HTTPException(status_code=404, detail=f"Trade {trade_id} not found")

    card = audit_cards[target_idx]
    if card.status != "PENDING_APPROVAL":
        raise HTTPException(status_code=400, detail=f"Trade {trade_id} is not awaiting approval (status={card.status})")

    ctx = pending_approvals.pop(trade_id, None)
    if body.action == "reject" or ctx is None:
        card.status = "REJECTED_BY_USER"
        card.execution.route = "NONE"
        card.execution.order_type_sent = "cancelled_by_user"
        card.execution.notes = "Rejected by trader via 1-Click Manual Approval."
        audit_cards[target_idx] = card
        _persist_audit_log()
        return card

    t0 = time.perf_counter()
    exec_details = await execution_router.route_and_execute(
        quote=ctx.quote,
        alert=ctx.alert,
        lots=ctx.lots,
        config=current_config,
        force_market=False,
    )
    exec_details.notes = f"[Approved by Trader] {exec_details.notes}"
    card.execution = exec_details
    if ctx.was_thin_book_fallback:
        card.status = "FALLBACK_PERP"
    elif exec_details.route == "TIMEOUT_TAKER":
        card.status = "TIMEOUT_TAKER"
    else:
        card.status = "FILLED"
    card.latency_ms = round(card.latency_ms + (time.perf_counter() - t0) * 1000.0, 2)

    delta_client.record_executed_exposure(
        symbol=ctx.alert.symbol,
        side=ctx.alert.side,
        contract=ctx.quote.symbol,
        lots=ctx.lots,
        risk_usd=ctx.max_loss_usd or 20.0,
    )
    audit_cards[target_idx] = card
    _persist_audit_log()
    return card
