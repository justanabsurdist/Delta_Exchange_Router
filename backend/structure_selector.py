from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional

from backend.delta_client import ContractQuote, MarketUniverse
from backend.schemas import CandidateEvaluation, GuardrailConfig, WebhookAlert


HORIZON_DAYS = {
    "15m": 0.25 / 24.0,
    "1h": 1.0 / 24.0,
    "4h": 4.0 / 24.0,
    "1d": 1.0,
}


def _ordinal(n: float) -> str:
    num = int(round(n))
    if 11 <= num % 100 <= 13:
        return f"{num}th"
    return f"{num}{({1: 'st', 2: 'nd', 3: 'rd'}).get(num % 10, 'th')}"


def _structure_name(symbol: str) -> str:
    if symbol.startswith("CS-"):
        return "call spread"
    if symbol.startswith("PS-"):
        return "put spread"
    if symbol.startswith("C-"):
        return "call"
    if symbol.startswith("P-"):
        return "put"
    return "perpetual"


def _ordinal(n: float) -> str:
    num = int(round(n))
    if 11 <= num % 100 <= 13:
        return f"{num}th"
    return f"{num}{({1: 'st', 2: 'nd', 3: 'rd'}).get(num % 10, 'th')}"


def _structure_name(symbol: str) -> str:
    if symbol.startswith("CS-"):
        return "call spread"
    if symbol.startswith("PS-"):
        return "put spread"
    if symbol.startswith("C-"):
        return "call"
    if symbol.startswith("P-"):
        return "put"
    return "perpetual"


@dataclass
class SelectionOutcome:
    outcome_type: str  # "SELECTED" | "FALLBACK_PERP" | "PENDING_APPROVAL" | "SUGGESTED" | "DIRECT_PERP"
    selected_quote: ContractQuote
    perpetual_quote: ContractQuote
    lots: int
    perp_lots: int
    max_loss_usd: Optional[float]
    vega_reduction_pct: Optional[float]
    rationale: str
    evaluations: list[CandidateEvaluation]


class StructureSelector:
    """
    Stage 2 — Hero Model #1: Quantitative Payoff & IV-Regime Structure Selector.
    Strictly bounded by the trader's 3-level mandate (Mode, Allowed Instruments, Autonomy).
    Zero directional alpha generation; evaluates real Delta v2 option chains, IV rank, Greeks, and L2 depth.
    """

    @staticmethod
    def _size_perpetual_lots(
        perp: ContractQuote,
        config: GuardrailConfig,
        effective_risk_usd: float,
        qty_hint: Optional[int] = None,
    ) -> tuple[int, float]:
        perp_stop_risk = max(0.25, perp.spot_price * 0.022 * perp.contract_value)
        perp_unit_budget = (
            max(perp_stop_risk, perp.spot_price * perp.contract_value * 0.14)
            if not config.dry_run_mode
            else perp_stop_risk
        )
        max_lots_cap = 20 if not config.dry_run_mode else 150
        if qty_hint and qty_hint > 0:
            lots = max(1, min(max_lots_cap, int(qty_hint)))
        else:
            lots = max(1, min(max_lots_cap, int(effective_risk_usd // perp_unit_budget) or 1))
        return lots, round(perp_stop_risk, 2)

    def select(
        self,
        alert: WebhookAlert,
        universe: MarketUniverse,
        config: GuardrailConfig,
        effective_risk_usd: float,
    ) -> SelectionOutcome:
        perp = universe.perpetual
        perp_lots, perp_stop_risk = self._size_perpetual_lots(perp, config, effective_risk_usd, alert.qty_hint)

        # Level 1 Control: Direct Perpetual Mode (legacy stateless webhook behavior)
        if config.routing_mode == "direct_perpetual":
            eval_item = CandidateEvaluation(
                contract=perp.symbol,
                contract_type="perpetual",
                product_id=perp.product_id,
                score=1.0,
                confidence=1.0,
                status="SELECTED",
                lots=perp_lots,
                per_lot_risk_usd=perp_stop_risk,
                total_max_loss_usd=None,
                iv_pct=None,
                fee_gst_usd=round(perp.spot_price * perp.contract_value * perp_lots * 0.0005 * 1.18, 2),
                spread_cost_usd=round(0.5 * (perp.best_ask - perp.best_bid) * perp.contract_value * perp_lots, 2),
                book_depth_usd=perp.book_depth_usd,
                reason="Direct perpetual mode is on, so structuring was skipped.",
            )
            return SelectionOutcome(
                outcome_type="DIRECT_PERP",
                selected_quote=perp,
                perpetual_quote=perp,
                lots=perp_lots,
                perp_lots=perp_lots,
                max_loss_usd=None,
                vega_reduction_pct=None,
                rationale="Direct perpetual mode is on. The router skipped options and sent a market order on the perpetual, exactly like the standard webhook.",
                evaluations=[eval_item],
            )

        allowed = set(config.allowed_instruments)

        # Level 2 Control: Allowed-Instruments Mandate restricted to Perpetuals only
        if allowed == {"perpetual"}:
            perp_eval = CandidateEvaluation(
                contract=perp.symbol,
                contract_type="perpetual",
                product_id=perp.product_id,
                score=0.80,
                confidence=0.85,
                status="SELECTED",
                lots=perp_lots,
                per_lot_risk_usd=perp_stop_risk,
                total_max_loss_usd=None,
                fee_gst_usd=round(perp.spot_price * perp.contract_value * perp_lots * 0.0002 * 1.18, 2),
                spread_cost_usd=round(0.5 * (perp.best_ask - perp.best_bid) * perp.contract_value * perp_lots, 2),
                book_depth_usd=perp.book_depth_usd,
                reason="Your rules allow perpetuals only.",
            )
            outcome_kind = "SUGGESTED" if config.approval_mode == "suggest_first" else "SELECTED"
            return SelectionOutcome(
                outcome_type=outcome_kind,
                selected_quote=perp,
                perpetual_quote=perp,
                lots=perp_lots,
                perp_lots=perp_lots,
                max_loss_usd=None,
                vega_reduction_pct=None,
                rationale=(
                    f"Your rules allow perpetuals only, so the router kept {perp.symbol} ({perp_lots} lots). "
                    f"The duplicate guard and maker/taker routing still apply."
                ),
                evaluations=[perp_eval],
            )

        raw_derivatives: list[ContractQuote] = []
        if "native_spread" in allowed:
            raw_derivatives.extend(universe.spreads)
        if "outright_option" in allowed:
            raw_derivatives.extend(universe.outrights)

        # Filter option/spread candidates by real L2 book depth threshold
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
                            f"Book too thin: ${c.book_depth_usd:,.0f} of depth against your "
                            f"${config.min_book_depth_usd:,.0f} minimum."
                        ),
                    )
                )

        # Thin-Liquidity Fallback Gate (e.g. SOLUSD on live Delta Testnet where 0 options exist)
        if not liquid_derivatives:
            observed_depth = max((c.book_depth_usd for c in raw_derivatives), default=0.0)
            fallback_eval = CandidateEvaluation(
                contract=perp.symbol,
                contract_type="perpetual",
                product_id=perp.product_id,
                score=0.64,
                confidence=0.64,
                status="FALLBACK",
                lots=perp_lots,
                per_lot_risk_usd=perp_stop_risk,
                total_max_loss_usd=None,
                book_depth_usd=perp.book_depth_usd,
                fee_gst_usd=round(perp.spot_price * perp.contract_value * perp_lots * 0.0002 * 1.18, 2),
                spread_cost_usd=round(0.5 * (perp.best_ask - perp.best_bid) * perp.contract_value * perp_lots, 2),
                reason=(
                    f"Fallback. The perpetual book has ${perp.book_depth_usd:,.0f} of depth, "
                    f"above your ${config.min_book_depth_usd:,.0f} minimum."
                ),
            )
            evals = [fallback_eval] + thin_rejected
            if config.approval_mode == "suggest_first":
                outcome_kind = "SUGGESTED"
            elif config.fallback_policy == "manual_approval":
                outcome_kind = "PENDING_APPROVAL"
            else:
                outcome_kind = "FALLBACK_PERP"

            rationale = (
                f"Options on {alert.symbol} show ${observed_depth:,.0f} of book depth, below your "
                f"${config.min_book_depth_usd:,.0f} minimum. "
                + (
                    f"Holding {perp.symbol} ({perp_lots} lots) until you confirm."
                    if outcome_kind in ("PENDING_APPROVAL", "SUGGESTED")
                    else f"The router fell back to {perp.symbol} ({perp_lots} lots), which is liquid."
                )
            )
            return SelectionOutcome(
                outcome_type=outcome_kind,
                selected_quote=perp,
                perpetual_quote=perp,
                lots=perp_lots,
                perp_lots=perp_lots,
                max_loss_usd=None,
                vega_reduction_pct=None,
                rationale=rationale,
                evaluations=evals,
            )

        # Score all eligible candidates using quantitative risk-adjusted expected payoff formula
        candidates_to_score: list[ContractQuote] = list(liquid_derivatives)
        if "perpetual" in allowed:
            candidates_to_score.append(perp)

        dt_days = HORIZON_DAYS.get(alert.horizon, 4.0 / 24.0)
        drift_mult = 1.48 if alert.urgency == "breakout" else 1.32
        expected_move_usd = (
            universe.spot_price
            * max(0.25, universe.realized_vol_decimal)
            * math.sqrt(max(dt_days, 0.12) / 365.0)
            * drift_mult
        )
        iv_rank = universe.iv_rank_pct
        iv_crush_factor = max(0.0, (iv_rank - 30.0) / 100.0)

        raw_scored: list[tuple[ContractQuote, float, dict]] = []
        max_lots_cap = 25 if not config.dry_run_mode else 200

        for cand in candidates_to_score:
            cv = cand.contract_value
            if cand.category == "native_spread":
                per_lot_risk = max(0.10, cand.mark_price * cv)
                max_safe_lots = max(1, min(max_lots_cap, int(effective_risk_usd // per_lot_risk) or 1))
                lots = min(max_safe_lots, max(1, int(alert.qty_hint))) if alert.qty_hint else max_safe_lots
                total_max_loss: Optional[float] = round(per_lot_risk * lots, 2)
                width = abs((cand.strike_short or cand.spot_price) - (cand.strike_long or cand.spot_price))
                per_lot_payoff = min(width, abs(cand.delta) * expected_move_usd * 1.45) * cv
                expected_payoff = per_lot_payoff * lots
                theta_drag = abs(cand.theta_daily) * max(dt_days, 4.0 / 24.0) * cv * lots
                vega_drag = abs(cand.vega) * iv_crush_factor * 7.2 * cv * lots
                notional = cand.spot_price * cv * lots
                fee_gst = min(notional * 0.00015, per_lot_risk * lots * 0.05) * 1.18
                spread_cost = 0.5 * max(0.0, cand.best_ask - cand.best_bid) * cv * lots
                tail_penalty = 0.0
            elif cand.category == "outright_option":
                per_lot_risk = max(0.15, cand.mark_price * cv)
                max_safe_lots = max(1, min(max_lots_cap, int(effective_risk_usd // per_lot_risk) or 1))
                lots = min(max_safe_lots, max(1, int(alert.qty_hint))) if alert.qty_hint else max_safe_lots
                total_max_loss = round(per_lot_risk * lots, 2)
                expected_payoff = abs(cand.delta) * expected_move_usd * cv * lots
                theta_drag = abs(cand.theta_daily) * max(dt_days, 4.0 / 24.0) * cv * lots * 1.25
                vega_drag = abs(cand.vega) * iv_crush_factor * 9.5 * cv * lots
                notional = cand.spot_price * cv * lots
                fee_gst = min(notional * 0.0003, per_lot_risk * lots * 0.10) * 1.18
                spread_cost = 0.5 * max(0.0, cand.best_ask - cand.best_bid) * cv * lots
                tail_penalty = 0.0
            else:
                per_lot_risk = perp_stop_risk
                lots = perp_lots
                total_max_loss = None
                expected_payoff = expected_move_usd * cv * lots * 0.92
                theta_drag = 0.0
                vega_drag = 0.0
                notional = cand.spot_price * cv * lots
                fee_gst = notional * 0.00035 * 1.18
                spread_cost = 0.5 * max(0.0, cand.best_ask - cand.best_bid) * cv * lots
                vol_tail_mult = 0.52 + 0.45 * (iv_rank / 100.0)
                tail_penalty = (per_lot_risk * lots) * 0.34 * vol_tail_mult

            net_utility = expected_payoff - theta_drag - vega_drag - fee_gst - spread_cost - tail_penalty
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

        exp_vals = [math.exp(max(-3.0, min(3.0, item[1] * 3.1))) for item in raw_scored]
        denom = sum(exp_vals) or 1.0

        top_cand, _, top_meta = raw_scored[0]
        top_conf = round(min(0.94, max(0.45, (exp_vals[0] / denom) + 0.24)), 2)

        outright_c = next((c for c, _, _ in raw_scored if c.category == "outright_option"), None)
        spread_c = next((c for c, _, _ in raw_scored if c.category == "native_spread"), None)
        vega_reduction_pct: Optional[float] = None
        if outright_c and spread_c and abs(outright_c.vega) > 1e-6:
            vega_reduction_pct = round(max(0.0, (1.0 - abs(spread_c.vega) / abs(outright_c.vega)) * 100.0), 1)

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
                v_txt = f"Cuts vega by {vega_reduction_pct:.0f}% and caps" if vega_reduction_pct else "Caps"
                reason = (
                    f"Best risk-adjusted payoff. {v_txt} the loss at ${meta['total_max_loss']:,.2f}."
                    if is_winner
                    else f"Defined risk, with the loss capped at ${meta['total_max_loss']:,.2f}."
                )
            elif cand.category == "outright_option":
                if not is_winner:
                    if iv_rank >= 55.0:
                        reason = (
                            f"Options are expensive ({_ordinal(iv_rank)} percentile IV). Theta and vega would cost "
                            f"${meta['theta_drag'] + meta['vega_drag']:,.2f} over {alert.horizon}."
                        )
                    else:
                        reason = (
                            f"Theta and the option's spread would cost ${meta['theta_drag'] + meta['spread_cost']:,.2f} "
                            f"over {alert.horizon}, more than the expected payoff."
                        )
                else:
                    reason = f"Most convex payoff, with the loss capped at ${meta['total_max_loss']:,.2f}."
            else:
                reason = (
                    f"Unlimited downside (${meta['tail_penalty']:,.2f} tail penalty) and fees on the full notional."
                    if not is_winner
                    else "Straight delta exposure on a deep perpetual book."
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

        iv_regime_label = "elevated" if iv_rank >= 60 else ("moderate" if iv_rank >= 35 else "compressed")
        if top_cand.category == "native_spread":
            v_str = f"cuts vega by {vega_reduction_pct:.0f}% against the outright option and " if vega_reduction_pct else ""
            rationale = (
                f"IV rank is in the {_ordinal(iv_rank)} percentile, so volatility is {iv_regime_label}: ATM IV "
                f"{universe.atm_iv_decimal * 100:.1f}% against {universe.realized_vol_decimal * 100:.1f}% realized over 24h. "
                f"The {_structure_name(top_cand.symbol)} {top_cand.symbol} ({top_meta['lots']} lots) {v_str}caps the loss "
                f"at ${top_meta['total_max_loss']:,.2f}, inside your ${config.max_risk_usd:,.0f} limit."
            )
        elif top_cand.category == "outright_option":
            rationale = (
                f"IV rank is in the {_ordinal(iv_rank)} percentile, so volatility is {iv_regime_label}. The "
                f"{_structure_name(top_cand.symbol)} {top_cand.symbol} ({top_meta['lots']} lots) has the most convex "
                f"payoff, with the loss capped at ${top_meta['total_max_loss']:,.2f}."
            )
        else:
            rationale = f"Picked {top_cand.symbol} ({top_meta['lots']} lots) on live liquidity and your rules."

        # Level 3 Control: Suggest-First Autonomy Mode
        if config.approval_mode == "suggest_first":
            return SelectionOutcome(
                outcome_type="SUGGESTED",
                selected_quote=top_cand,
                perpetual_quote=perp,
                lots=top_meta["lots"],
                perp_lots=perp_lots,
                max_loss_usd=top_meta["total_max_loss"],
                vega_reduction_pct=vega_reduction_pct if top_cand.category == "native_spread" else None,
                rationale=rationale,
                evaluations=evaluations,
            )

        # Low-Confidence Guardrail Gate
        if top_conf < config.min_confidence:
            if config.fallback_policy == "manual_approval":
                return SelectionOutcome(
                    outcome_type="PENDING_APPROVAL",
                    selected_quote=top_cand,
                    perpetual_quote=perp,
                    lots=top_meta["lots"],
                    perp_lots=perp_lots,
                    max_loss_usd=top_meta["total_max_loss"],
                    vega_reduction_pct=vega_reduction_pct if top_cand.category == "native_spread" else None,
                    rationale=(
                        f"Confidence in the best structure is {top_conf:.2f}, below your {config.min_confidence:.2f} threshold. "
                        f"Holding {top_cand.symbol} ({top_meta['lots']} lots) for you to confirm or switch to the perpetual."
                    ),
                    evaluations=evaluations,
                )
            for e in evaluations:
                if e.contract_type == "perpetual":
                    e.status = "FALLBACK"
                elif e.status == "SELECTED":
                    e.status = "REJECTED"
            return SelectionOutcome(
                outcome_type="FALLBACK_PERP",
                selected_quote=perp,
                perpetual_quote=perp,
                lots=perp_lots,
                perp_lots=perp_lots,
                max_loss_usd=None,
                vega_reduction_pct=None,
                rationale=(
                    f"Confidence in the best structure is {top_conf:.2f}, below your {config.min_confidence:.2f} threshold, "
                    f"so the router fell back to {perp.symbol} ({perp_lots} lots)."
                ),
                evaluations=evaluations,
            )

        return SelectionOutcome(
            outcome_type="SELECTED",
            selected_quote=top_cand,
            perpetual_quote=perp,
            lots=top_meta["lots"],
            perp_lots=perp_lots,
            max_loss_usd=top_meta["total_max_loss"],
            vega_reduction_pct=vega_reduction_pct if top_cand.category == "native_spread" else None,
            rationale=rationale,
            evaluations=evaluations,
        )
