from __future__ import annotations

from backend.delta_client import DeltaClient
from backend.schemas import GuardrailConfig, PreTradeCheckResult, WebhookAlert


class PreTradeGate:
    """Stage 1: Purely deterministic pre-trade safety gate (zero ML)."""

    MIN_FREE_MARGIN_USD = 5.0
    MIN_MARGIN_RATIO = 0.20  # Require at least 20% free margin buffer relative to equity

    def __init__(self, client: DeltaClient) -> None:
        self.client = client

    async def evaluate(
        self,
        alert: WebhookAlert,
        config: GuardrailConfig,
    ) -> tuple[PreTradeCheckResult, float]:
        """
        Returns (PreTradeCheckResult, effective_risk_budget_usd).
        Blocks duplicate directional exposure (position desync) and margin exhaustion.
        """
        positions = await self.client.get_open_positions(
            symbol=alert.symbol,
            dry_run=config.dry_run_mode,
        )
        wallet = await self.client.get_wallet_summary(dry_run=config.dry_run_mode)

        equity = float(wallet["net_equity_usd"])
        avail = float(wallet["available_margin_usd"])
        source = str(wallet.get("data_source", "delta_testnet_v2"))

        open_signed = float(positions["net_signed_lots"])
        abs_lots = float(positions["abs_lots"])
        net_side = positions["net_side"]

        # 1. Desync / Duplicate Exposure Blocker
        if abs_lots > 0 and net_side == alert.side:
            held_desc = ", ".join(positions["contracts_held"]) or f"{int(abs_lots)} lots"
            current_buf = round((avail / equity * 100.0), 1) if equity > 0 else 0.0
            return (
                PreTradeCheckResult(
                    passed=False,
                    open_position_size=open_signed,
                    wallet_equity_usd=round(equity, 2),
                    available_margin_usd=round(avail, 2),
                    margin_buffer_pct=current_buf,
                    reason=(
                        f"You already hold a {'long' if alert.side == 'buy' else 'short'} {alert.symbol} position "
                        f"({held_desc}). A second {alert.side} alert would double it, so nothing was sent."
                    ),
                    data_source=source,
                ),
                0.0,
            )

        # 2. Free Margin Floor & Buffer Reconciliation
        free_ratio = (avail / equity) if equity > 0 else 0.0
        if avail < self.MIN_FREE_MARGIN_USD or free_ratio < self.MIN_MARGIN_RATIO:
            return (
                PreTradeCheckResult(
                    passed=False,
                    open_position_size=open_signed,
                    wallet_equity_usd=round(equity, 2),
                    available_margin_usd=round(avail, 2),
                    margin_buffer_pct=round(free_ratio * 100.0, 1),
                    reason=(
                        f"Free margin is ${avail:,.2f}, {free_ratio * 100:.1f}% of equity. "
                        f"The floor is 20%, so nothing was sent."
                    ),
                    data_source=source,
                ),
                0.0,
            )

        # Effective trade risk budget respects both user max_risk_usd ceiling and safe sub-account margin (<= 25% of free margin on small Testnet wallets)
        if avail >= config.max_risk_usd * 1.4:
            effective_risk = config.max_risk_usd
        else:
            effective_risk = round(min(config.max_risk_usd, avail * 0.24), 2)

        post_trade_free = max(0.0, avail - effective_risk)
        margin_buffer_pct = round((post_trade_free / equity) * 100.0, 1) if equity > 0 else 0.0

        underlying = alert.symbol.replace("USD", "")
        if effective_risk < config.max_risk_usd:
            reason = (
                f"No open {underlying} position on this side. Free margin is ${avail:,.2f}, so risk was "
                f"scaled to ${effective_risk:,.2f} (your cap is ${config.max_risk_usd:,.0f}). "
                f"{margin_buffer_pct}% of equity stays free after the trade."
            )
        else:
            reason = (
                f"No open {underlying} position on this side. ${avail:,.2f} of free margin covers your "
                f"${config.max_risk_usd:,.0f} risk cap, and {margin_buffer_pct}% of equity stays free after the trade."
            )

        return (
            PreTradeCheckResult(
                passed=True,
                open_position_size=open_signed,
                wallet_equity_usd=round(equity, 2),
                available_margin_usd=round(avail, 2),
                margin_buffer_pct=margin_buffer_pct,
                reason=reason,
                data_source=source,
            ),
            effective_risk,
        )
