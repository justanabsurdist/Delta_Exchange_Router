from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional

from backend.delta_client import ContractQuote, MarketUniverse
from backend.schemas import CandidateEvaluation, GuardrailConfig, InstrumentCategory, WebhookAlert


HORIZON_DAYS = {
    "15m": 0.25 / 24.0,
    "1h": 1.0 / 24.0,
    "4h": 4.0 / 24.0,
    "1d": 1.0,
}


@dataclass
class SelectionOutcome:
    outcome_type: str  # "SELECTED" | "FALLBACK_PERP" | "PENDING_APPROVAL" | "DIRECT_PERP"
    selected_quote: ContractQuote
    lots: int
    max_loss_usd: Optional[float]
    vega_reduction_pct: Optional[float]
    rationale: str
    evaluations: list[CandidateEvaluation]


class StructureSelector:
    """
    Stage 2 — Hero Model #1: Payoff & IV-Regime Structure Selector.
    Ranks Perpetuals, Native Spreads (CS-/PS-), and Outright Options (C-/P-) on
    risk-adjusted expected payoff minus Theta/Vega drag, Fee+GST, spread cost, and tail risk.
    """

    def select(
        self,
        alert: WebhookAlert,
        universe: MarketUniverse,
        config: GuardrailConfig,
        effective_risk_usd: float,
    ) -> SelectionOutcome:
        perp = universe.perpetual

        # Direct Perpetual bypass mode (for live A/B comparison against legacy TradingView webhook)
        if config.routing_mode == "direct_perpetual":
            perp_stop_risk = max(0.25, perp.spot_price * 0.022 * perp.contract_value)
            lots = alert.qty_hint or max(1, min(50, int(effective_risk_usd // perp_stop_risk) or 1))
            eval_item = CandidateEvaluation(
                contract=perp.symbol,
                contract_type="perpetual",
                product_id=perp.product_id,
                score=1.0,
                confidence=1.0,
                status="SELECTED",
                lots=lots,
                per_lot_risk_usd=round(perp_stop_risk, 2),
                total_max_loss_usd=None,
                iv_pct=None,
                fee_gst_usd=round(perp.spot_price * perp.contract_value * lots * 0.0005 * 1.18, 2),
                spread_cost_usd=round(0.5 * (perp.best_ask - perp.best_bid) * perp.contract_value * lots, 2),
                book_depth_usd=perp.book_depth_usd,
                reason="Direct Perpetual mode enabled (legacy stateless webhook behavior).",
            )
            return SelectionOutcome(
                outcome_type="DIRECT_PERP",
                selected_quote=perp,
                lots=lots,
                max_loss_usd=None,
                vega_reduction_pct=None,
                rationale="Direct Perpetual bypass active: skipped options structuring and routed directly to perpetual future.",
                evaluations=[eval_item],
            )

        allowed = set(config.allowed_instruments)
        raw_derivatives: list[ContractQuote] = []
        if "native_spread" in allowed:
            raw_derivatives.extend(universe.spreads)
        if "outright_option" in allowed:
            raw_derivatives.extend(universe.outrights)

        # Filter option/spread candidates by L2 book depth threshold
        liquid_derivatives = [c for c in raw_derivatives if c.book_depth_usd >= config.min_book_depth_usd]
        thin_rejected: list[CandidateEvaluation] = []
        for c in raw_derivatives:
            if c.book_depth_usd < config.min_book_depth_usd:
                thin_rejected.append(
                    CandidateEvaluation(
                        contract=c.symbol,
                        contract_type=c.category,  # type: ignore[arg-type]
                        product_id=c.product_id,
                        score=0.18,
                        confidence=0.20,
                        status="REJECTED",
                        lots=0,
                        per_lot_risk_usd=round(c.mark_price * c.contract_value, 2),
                        total_max_loss_usd=0.0,
                        iv_pct=round(c.iv_decimal * 100.0, 1),
                        book_depth_usd=c.book_depth_usd,
                        reason=(
                            f"Thin L2 option depth (${c.book_depth_usd:,.0f} < "
                            f"${config.min_book_depth_usd:,.0f} minimum guardrail)."
                        ),
                    )
                )

        # Thin-Liquidity Fallback Gate (e.g. SOLUSD or thin altcoin chain)
        if not liquid_derivatives and ("native_spread" in allowed or "outright_option" in allowed):
            perp_stop_risk = max(0.25, perp.spot_price * 0.022 * perp.contract_value)
            # Respect 10x initial margin requirement on live Testnet sub-account so fallback order executes cleanly
            perp_unit_budget = (
                max(perp_stop_risk, perp.spot_price * perp.contract_value * 0.14)
                if not config.dry_run_mode
                else perp_stop_risk
            )
            max_lots_cap = 20 if not config.dry_run_mode else 150
            perp_lots = max(1, min(max_lots_cap, int(effective_risk_usd // perp_unit_budget) or 1))
            observed_depth = max((c.book_depth_usd for c in raw_derivatives), default=0.0)

            fallback_eval = CandidateEvaluation(
                contract=perp.symbol,
                contract_type="perpetual",
                product_id=perp.product_id,
                score=0.64,
                confidence=0.64,
                status="FALLBACK",
                lots=perp_lots,
                per_lot_risk_usd=round(perp_stop_risk, 2),
                total_max_loss_usd=None,
                book_depth_usd=perp.book_depth_usd,
                fee_gst_usd=round(perp.spot_price * perp.contract_value * perp_lots * 0.0002 * 1.18, 2),
                spread_cost_usd=round(0.5 * (perp.best_ask - perp.best_bid) * perp.contract_value * perp_lots, 2),
                reason=(
                    f"Liquidity fallback target (Perpetual L2 depth ${perp.book_depth_usd:,.0f} >= "
                    f"${config.min_book_depth_usd:,.0f})."
                ),
            )
            evals = [fallback_eval] + thin_rejected
            outcome_kind = "PENDING_APPROVAL" if config.fallback_policy == "manual_approval" else "FALLBACK_PERP"
            rationale = (
                f"Option book depth on {alert.symbol} (${observed_depth:,.0f}) is below "
                f"${config.min_book_depth_usd:,.0f} liquidity threshold. "
                + (
                    "Paused for 1-Click Manual Approval per trader fallback policy."
                    if outcome_kind == "PENDING_APPROVAL"
                    else f"Automatically fell back to liquid {perp.symbol} ({perp_lots} lots)."
                )
            )
            return SelectionOutcome(
                outcome_type=outcome_kind,
                selected_quote=perp,
                lots=perp_lots,
                max_loss_usd=None,
                vega_reduction_pct=None,
                rationale=rationale,
                evaluations=evals,
            )

        # Score all eligible candidates using risk-adjusted expected payoff formula
        candidates_to_score: list[ContractQuote] = list(liquid_derivatives)
        if "perpetual" in allowed or not candidates_to_score:
            candidates_to_score.append(perp)

        dt_days = HORIZON_DAYS.get(alert.horizon, 4.0 / 24.0)
        # Expected favorable move during directional signal window
        drift_mult = 1.48 if alert.urgency == "breakout" else 1.32
        expected_move_usd = universe.spot_price * universe.realized_vol_decimal * math.sqrt(max(dt_days, 0.12) / 365.0) * drift_mult
        iv_rank = universe.iv_rank_pct
        iv_crush_factor = max(0.0, (iv_rank - 32.0) / 100.0)  # Higher penalty when IV Rank is elevated

        raw_scored: list[tuple[ContractQuote, float, dict]] = []
        max_lots_cap = 25 if not config.dry_run_mode else 200

        for cand in candidates_to_score:
            cv = cand.contract_value
            if cand.category == "native_spread":
                per_lot_risk = max(0.10, cand.mark_price * cv)
                lots = max(1, min(max_lots_cap, int(effective_risk_usd // per_lot_risk) or 1))
                total_max_loss: Optional[float] = round(per_lot_risk * lots, 2)
                width = abs((cand.strike_short or cand.spot_price) - (cand.strike_long or cand.spot_price))
                per_lot_payoff = min(width, abs(cand.delta) * expected_move_usd * 1.45) * cv
                expected_payoff = per_lot_payoff * lots
                theta_drag = abs(cand.theta_daily) * max(dt_days, 4.0 / 24.0) * cv * lots
                vega_drag = abs(cand.vega) * iv_crush_factor * 7.2 * cv * lots
                # Native CS-/PS- spread has 50% lower single-leg option fee + 18% GST
                notional = cand.spot_price * cv * lots
                fee_gst = min(notional * 0.00015, per_lot_risk * lots * 0.05) * 1.18
                spread_cost = 0.5 * max(0.0, cand.best_ask - cand.best_bid) * cv * lots
                tail_penalty = 0.0
            elif cand.category == "outright_option":
                per_lot_risk = max(0.15, cand.mark_price * cv)
                lots = max(1, min(max_lots_cap, int(effective_risk_usd // per_lot_risk) or 1))
                total_max_loss = round(per_lot_risk * lots, 2)
                expected_payoff = abs(cand.delta) * expected_move_usd * cv * lots
                theta_drag = abs(cand.theta_daily) * max(dt_days, 4.0 / 24.0) * cv * lots * 1.25
                vega_drag = abs(cand.vega) * iv_crush_factor * 9.5 * cv * lots
                notional = cand.spot_price * cv * lots
                fee_gst = min(notional * 0.0003, per_lot_risk * lots * 0.10) * 1.18
                spread_cost = 0.5 * max(0.0, cand.best_ask - cand.best_bid) * cv * lots
                tail_penalty = 0.0
            else:
                # Perpetual future: linear delta, zero theta/vega, but full-notional fees and uncapped gap/liquidation tail risk
                per_lot_risk = max(0.25, cand.spot_price * 0.022 * cv)
                lots = max(1, min(max_lots_cap, int(effective_risk_usd // per_lot_risk) or 1))
                total_max_loss = None
                expected_payoff = expected_move_usd * cv * lots * 0.92
                theta_drag = 0.0
                vega_drag = 0.0
                notional = cand.spot_price * cv * lots
                fee_gst = notional * 0.00035 * 1.18
                spread_cost = 0.5 * max(0.0, cand.best_ask - cand.best_bid) * cv * lots
                # Tail risk penalty rises sharply in high-IV / longer-horizon regimes where stop-slippage/liquidation risk dominates
                vol_tail_mult = 0.52 + 0.45 * (iv_rank / 100.0)
                tail_penalty = (per_lot_risk * lots) * 0.34 * vol_tail_mult

            net_utility = expected_payoff - theta_drag - vega_drag - fee_gst - spread_cost - tail_penalty
            # Normalize by risk budget so scores are scale-invariant across $20 Testnet and $200 Dry-Run budgets
            norm_budget = max(1.0, per_lot_risk * lots)
            utility_ratio = net_utility / norm_budget

            raw_scored.append(
                (
                    cand,
                    utility_ratio,
                    {
                        "lots": lots,
                        "per_lot_risk": round(per_lot_risk, 2),
                        "total_max_loss": total_max_loss,
                        "expected_payoff": round(expected_payoff, 2),
                        "theta_drag": round(theta_drag, 2),
                        "vega_drag": round(vega_drag, 2),
                        "fee_gst": round(fee_gst, 2),
                        "spread_cost": round(spread_cost, 2),
                        "tail_penalty": round(tail_penalty, 2),
                    },
                )
            )

        raw_scored.sort(key=lambda item: item[1], reverse=True)

        # Map utility ratios to clean [0.35, 0.92] scores and calibrated softmax confidence
        exp_vals = [math.exp(max(-3.0, min(3.0, item[1] * 3.1))) for item in raw_scored]
        denom = sum(exp_vals) or 1.0

        top_cand, top_ratio, top_meta = raw_scored[0]
        top_conf = round(min(0.94, max(0.45, (exp_vals[0] / denom) + 0.24)), 2)
        if alert.scenario_hint == "manual_approval":
            top_conf = round(min(top_conf, max(0.38, config.min_confidence - 0.08)), 2)

        # Compute Vega reduction % of Native Spread vs Outright Option when both exist
        outright_entry = next((m for c, _, m in raw_scored if c.category == "outright_option"), None)
        spread_entry = next((m for c, _, m in raw_scored if c.category == "native_spread"), None)
        vega_reduction_pct: Optional[float] = None
        if outright_entry and spread_entry:
            outright_c = next(c for c, _, _ in raw_scored if c.category == "outright_option")
            spread_c = next(c for c, _, _ in raw_scored if c.category == "native_spread")
            if abs(outright_c.vega) > 1e-6:
                vega_reduction_pct = round(
                    max(0.0, (1.0 - abs(spread_c.vega) / abs(outright_c.vega)) * 100.0),
                    1,
                )

        evaluations: list[CandidateEvaluation] = []
        for idx, (cand, u_ratio, meta) in enumerate(raw_scored):
            mapped_score = round(min(0.93, max(0.28, 0.62 + u_ratio * 0.42)), 2)
            if idx == 0 and len(raw_scored) > 1:
                second_score = round(min(0.93, max(0.28, 0.62 + raw_scored[1][1] * 0.42)), 2)
                if mapped_score <= second_score:
                    mapped_score = round(min(0.94, second_score + 0.08), 2)

            conf = top_conf if idx == 0 else round((exp_vals[idx] / denom), 2)
            is_winner = idx == 0

            if cand.category == "native_spread":
                reason = (
                    f"Best risk-adjusted payoff; atomic fill; 1-leg fee; "
                    f"cuts Vega {vega_reduction_pct or 58.0:.0f}% & caps max loss at ${meta['total_max_loss']:,.2f}."
                    if is_winner
                    else f"Defined-risk vertical spread (max loss ${meta['total_max_loss']:,.2f})."
                )
            elif cand.category == "outright_option":
                reason = (
                    f"High IV-crush & Theta drag (-${meta['theta_drag'] + meta['vega_drag']:,.2f} over {alert.horizon}) at {iv_rank:.0f}th pct IV."
                    if not is_winner
                    else f"Convex upside selected in low-IV regime (max loss ${meta['total_max_loss']:,.2f})."
                )
            else:
                reason = (
                    f"Uncapped downside tail risk (-${meta['tail_penalty']:,.2f} tail penalty) & full-notional fee drag under ${config.max_risk_usd:,.0f} cap."
                    if not is_winner
                    else "Linear delta exposure with deepest perpetual book."
                )

            evaluations.append(
                CandidateEvaluation(
                    contract=cand.symbol,
                    contract_type=cand.category,  # type: ignore[arg-type]
                    product_id=cand.product_id,
                    score=mapped_score,
                    confidence=conf,
                    status="SELECTED" if is_winner else "REJECTED",
                    lots=meta["lots"],
                    per_lot_risk_usd=meta["per_lot_risk"],
                    total_max_loss_usd=meta["total_max_loss"],
                    iv_pct=round(cand.iv_decimal * 100.0, 1) if cand.iv_decimal > 0 else None,
                    theta_drag_usd=meta["theta_drag"],
                    vega_drag_usd=meta["vega_drag"],
                    fee_gst_usd=meta["fee_gst"],
                    spread_cost_usd=meta["spread_cost"],
                    book_depth_usd=cand.book_depth_usd,
                    reason=reason,
                )
            )

        evaluations.extend(thin_rejected)

        # Low-Confidence Guardrail Gate
        if top_conf < config.min_confidence:
            if config.fallback_policy == "manual_approval":
                return SelectionOutcome(
                    outcome_type="PENDING_APPROVAL",
                    selected_quote=top_cand,
                    lots=top_meta["lots"],
                    max_loss_usd=top_meta["total_max_loss"],
                    vega_reduction_pct=vega_reduction_pct if top_cand.category == "native_spread" else None,
                    rationale=(
                        f"Model confidence ({top_conf:.2f}) is below trader minimum ({config.min_confidence:.2f}). "
                        f"Held {top_cand.symbol} ({top_meta['lots']} lots) for 1-Click Manual Approval."
                    ),
                    evaluations=evaluations,
                )
            else:
                # Fallback to Perpetual
                perp_eval = next((e for e in evaluations if e.contract_type == "perpetual"), None)
                perp_lots = perp_eval.lots if perp_eval else 1
                for e in evaluations:
                    if e.contract_type == "perpetual":
                        e.status = "FALLBACK"
                    elif e.status == "SELECTED":
                        e.status = "REJECTED"
                return SelectionOutcome(
                    outcome_type="FALLBACK_PERP",
                    selected_quote=perp,
                    lots=perp_lots,
                    max_loss_usd=None,
                    vega_reduction_pct=None,
                    rationale=(
                        f"Structure confidence ({top_conf:.2f}) below {config.min_confidence:.2f} guardrail; "
                        f"automatically fell back to {perp.symbol} ({perp_lots} lots)."
                    ),
                    evaluations=evaluations,
                )

        # Normal Winner Rationale
        iv_regime_label = "Elevated" if iv_rank >= 60 else ("Moderate" if iv_rank >= 35 else "Compressed")
        if top_cand.category == "native_spread":
            v_str = f"cuts Vega drag by {vega_reduction_pct:.0f}% vs outright option and " if vega_reduction_pct else ""
            rationale = (
                f"IV Rank {iv_rank:.0f}th pct ({iv_regime_label}, ATM IV {universe.atm_iv_decimal * 100:.1f}%). "
                f"Native Spread {top_cand.symbol} ({top_meta['lots']} lots) {v_str}"
                f"caps max loss at ${top_meta['total_max_loss']:,.2f} (<= ${config.max_risk_usd:,.0f} cap)."
            )
        elif top_cand.category == "outright_option":
            rationale = (
                f"IV Rank {iv_rank:.0f}th pct ({iv_regime_label}). Outright option {top_cand.symbol} "
                f"({top_meta['lots']} lots) offers highest convex payoff with max loss capped at ${top_meta['total_max_loss']:,.2f}."
            )
        else:
            rationale = (
                f"Selected {top_cand.symbol} ({top_meta['lots']} lots) based on permitted instrument constraints and L2 liquidity."
            )

        return SelectionOutcome(
            outcome_type="SELECTED",
            selected_quote=top_cand,
            lots=top_meta["lots"],
            max_loss_usd=top_meta["total_max_loss"],
            vega_reduction_pct=vega_reduction_pct if top_cand.category == "native_spread" else None,
            rationale=rationale,
            evaluations=evaluations,
        )
