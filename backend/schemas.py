from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator


RoutingMode = Literal["execution_router", "direct_perpetual"]
InstrumentCategory = Literal["perpetual", "native_spread", "outright_option"]
TimeoutAction = Literal["taker_fallback", "cancel_only"]
ApprovalMode = Literal["auto", "suggest_first"]
FallbackPolicy = Literal["perpetual", "manual_approval"]
HorizonType = Literal["15m", "1h", "4h", "1d"]
UrgencyType = Literal["low", "moderate", "breakout"]
TradeStatus = Literal[
    "FILLED",
    "PARTIAL_TAKER",
    "TIMEOUT_TAKER",
    "SKIPPED_NO_CHASE",
    "FALLBACK_PERP",
    "SUGGESTED",
    "PENDING_APPROVAL",
    "BLOCKED",
    "CANCELLED_BY_USER",
]
ExecutionRouteType = Literal[
    "MAKER_PEG",
    "TAKER",
    "PARTIAL_TAKER",
    "TIMEOUT_TAKER",
    "SKIPPED_NO_CHASE",
    "NONE",
    "PENDING",
]


class WebhookAlert(BaseModel):
    symbol: str = Field(..., description="Underlying symbol, e.g. DELTAIN:BTCUSD.P, BTCUSD, ETHUSD, SOLUSD")
    side: Literal["buy", "sell"]
    horizon: HorizonType = "4h"
    urgency: UrgencyType = "moderate"
    qty_hint: Optional[int] = None
    timestamp: Optional[str] = None

    @field_validator("symbol")
    @classmethod
    def normalize_symbol(cls, v: str) -> str:
        cleaned = v.strip().upper()
        if ":" in cleaned:
            cleaned = cleaned.split(":", 1)[1]
        if cleaned.endswith(".P"):
            cleaned = cleaned[:-2]
        if cleaned in ("BTC", "ETH", "SOL", "XRP"):
            cleaned = f"{cleaned}USD"
        return cleaned

    @field_validator("side", mode="before")
    @classmethod
    def normalize_side(cls, v: str) -> str:
        s = str(v).strip().lower()
        if s in ("long", "buy"):
            return "buy"
        if s in ("short", "sell"):
            return "sell"
        return s

    def effective_timestamp(self) -> str:
        return self.timestamp or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class GuardrailConfig(BaseModel):
    # Level 1: Top-level opt-in mode toggle
    routing_mode: RoutingMode = "execution_router"

    # Level 2: Trader risk, structure, and timeout boundaries
    max_risk_usd: float = Field(default=200.0, gt=0.0, le=50000.0)
    allowed_instruments: list[InstrumentCategory] = Field(
        default_factory=lambda: ["perpetual", "native_spread", "outright_option"]
    )
    min_book_depth_usd: float = Field(default=5000.0, ge=0.0)
    min_confidence: float = Field(default=0.55, ge=0.0, le=1.0)
    maker_timeout_sec: float = Field(default=6.0, ge=1.0, le=30.0)
    timeout_action: TimeoutAction = "taker_fallback"
    max_slippage_bps: float = Field(default=25.0, ge=1.0, le=200.0)

    # Level 3: Autonomy & fallback controls
    approval_mode: ApprovalMode = "auto"
    fallback_policy: FallbackPolicy = "perpetual"

    dry_run_mode: bool = Field(
        default=False,
        description="When True, skips live POST/DELETE /v2/orders mutations while still reading live market quotes",
    )


class ApiCallTrace(BaseModel):
    method: str
    path: str
    status_code: int
    latency_ms: float
    summary: str


class IncomingSignalSummary(BaseModel):
    symbol: str
    side: Literal["buy", "sell"]
    horizon: HorizonType
    urgency: UrgencyType
    timestamp: str


class PreTradeCheckResult(BaseModel):
    passed: bool
    open_position_size: float = 0.0
    wallet_equity_usd: float = 0.0
    available_margin_usd: float = 0.0
    margin_buffer_pct: float = 0.0
    reason: str
    data_source: str = "delta_testnet_v2"


class CandidateEvaluation(BaseModel):
    contract: str
    contract_type: InstrumentCategory
    product_id: Optional[int] = None
    score: float
    confidence: float = 0.0
    status: Literal["SELECTED", "REJECTED", "FALLBACK"]
    lots: int = 1
    per_lot_risk_usd: float = 0.0
    total_max_loss_usd: Optional[float] = None
    iv_pct: Optional[float] = None
    theta_drag_usd: float = 0.0
    vega_drag_usd: float = 0.0
    fee_gst_usd: float = 0.0
    spread_cost_usd: float = 0.0
    book_depth_usd: float = 0.0
    reason: str


class ExecutionDetails(BaseModel):
    route: ExecutionRouteType
    order_type_sent: str = "none"
    limit_or_fill_price: Optional[float] = None
    best_bid: Optional[float] = None
    best_ask: Optional[float] = None
    spread_bps: float = 0.0
    book_imbalance: float = 0.0
    estimated_fill_prob: float = 0.0
    adverse_selection_bps: float = 0.0
    timeout_sec: float = 6.0
    fill_time_sec: float = 0.0
    requested_lots: int = 0
    maker_filled_lots: int = 0
    taker_converted_lots: int = 0
    price_drift_bps: float = 0.0
    lifecycle_steps: list[str] = Field(default_factory=list)
    delta_order_id: Optional[str] = None
    execution_venue: str = "delta_testnet"
    fee_gst_bps: float = 0.0
    slippage_bps: float = 0.0
    net_cost_bps: float = 0.0
    market_baseline_bps: float = 10.4
    estimated_savings_bps: float = 0.0
    notes: str = ""


class ExecutionAuditCard(BaseModel):
    trade_id: str
    created_at: str
    routing_mode: RoutingMode = "execution_router"
    status: TradeStatus
    incoming_signal: IncomingSignalSummary
    pre_trade_check: PreTradeCheckResult
    iv_rank_pct: Optional[float] = None
    realized_vol_pct: Optional[float] = None
    atm_iv_pct: Optional[float] = None
    spot_price: Optional[float] = None
    selected_contract: Optional[str] = None
    selected_type: Optional[InstrumentCategory] = None
    selected_product_id: Optional[int] = None
    lots: int = 0
    max_loss_usd: Optional[float] = None
    vega_reduction_pct: Optional[float] = None
    selection_rationale: str
    candidates_evaluated: list[CandidateEvaluation] = Field(default_factory=list)
    execution: ExecutionDetails
    api_trace: list[ApiCallTrace] = Field(default_factory=list)
    latency_ms: float = 0.0


class ManualApprovalAction(BaseModel):
    action: Literal["approve_recommended", "override_perpetual", "reject", "approve"]

    @field_validator("action", mode="before")
    @classmethod
    def map_legacy_approve(cls, v: str) -> str:
        s = str(v).strip().lower()
        if s == "approve":
            return "approve_recommended"
        return s


class PolicyCostBreakdown(BaseModel):
    policy_id: str
    policy_name: str
    fees_and_gst_bps: float
    spread_and_slippage_bps: float
    missed_fill_and_adverse_bps: float
    total_net_cost_bps: float
    fill_rate_pct: float
    maker_share_pct: float
    savings_vs_market_pct: float
    summary: str


class ExchangeImpactMetrics(BaseModel):
    options_flow_unlocked_pct: float
    trader_cost_reduction_pct: float
    maker_liquidity_share_pct: float
    roundtrip_margin_saved_100x_pct: float
    headline: str


class ReplayBenchmarkResponse(BaseModel):
    sample_size: int
    dataset_source: str
    date_range_utc: str
    leverage_reference: str
    policies: list[PolicyCostBreakdown]
    exchange_impact: ExchangeImpactMetrics
    methodology_note: str
