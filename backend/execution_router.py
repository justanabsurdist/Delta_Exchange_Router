from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import joblib
import numpy as np

from backend.delta_client import ContractQuote, DeltaClient
from backend.schemas import ExecutionDetails, GuardrailConfig, WebhookAlert
from backend.train_router import MODEL_PATH, train_and_save_router_model


URGENCY_MAP = {"low": 0, "moderate": 1, "breakout": 2}

# Delta Exchange India fee schedule (+ 18% GST)
FUTURES_MAKER_FEE_GST_BPS = 2.0 * 1.18   # 0.02% + 18% GST = 2.36 bps
FUTURES_TAKER_FEE_GST_BPS = 5.0 * 1.18   # 0.05% + 18% GST = 5.90 bps
SPREAD_SINGLE_LEG_MAKER_BPS = 1.5 * 1.18 # 1.77 bps underlying-equiv
SPREAD_SINGLE_LEG_TAKER_BPS = 3.0 * 1.18 # 3.54 bps underlying-equiv


@dataclass
class MicrostructureDecision:
    chosen_route: str  # "MAKER_PEG" | "TAKER"
    spread_bps: float
    signed_imbalance: float
    raw_imbalance: float
    fill_prob: float
    adverse_selection_bps: float
    expected_maker_savings_bps: float


class AdaptiveExecutionRouter:
    """
    Stage 3 — Supporting AI Model #2: Fill-Probability & Adverse-Selection Router.
    Loads calibrated microstructure classifier/regressor trained on real Delta Exchange 5m candles
    to decide Maker Peg (with timeout τ, partial-fill accounting, and no-chase guardrail) vs immediate Taker.
    """

    def __init__(self, client: DeltaClient) -> None:
        self.client = client
        self._bundle: dict[str, Any] = self._load_or_train_model()

    def _load_or_train_model(self) -> dict[str, Any]:
        if not MODEL_PATH.exists():
            train_and_save_router_model(MODEL_PATH)
        return joblib.load(MODEL_PATH)

    async def extract_features(
        self,
        quote: ContractQuote,
        alert: WebhookAlert,
    ) -> tuple[float, float, float, float]:
        """Extracts real live L2 spread_bps, top-5 volume imbalance, and model feature spread."""
        bids = list(quote.top_bids)
        asks = list(quote.top_asks)

        if (not bids or not asks) and quote.product_id is not None and not quote.symbol.startswith(("CS-", "PS-")):
            raw_sym = quote.symbol[:-2] if quote.symbol.endswith(".P") else quote.symbol
            ob = await self.client.get_l2_orderbook(raw_sym, quote.contract_value, depth=5)
            if ob["bids"] and ob["asks"]:
                bids = ob["bids"]
                asks = ob["asks"]

        best_bid = bids[0][0] if bids else quote.best_bid
        best_ask = asks[0][0] if asks else quote.best_ask
        mid = max(1e-6, 0.5 * (best_bid + best_ask))

        # Underlying-notional spread in bps for consistent comparison across Perps & Options
        ref_notional = max(mid, quote.spot_price)
        spread_bps = max(0.5, ((best_ask - best_bid) / ref_notional) * 1e4)

        v_bid = sum(sz for _, sz in bids[:5]) if bids else quote.bid_size_lots
        v_ask = sum(sz for _, sz in asks[:5]) if asks else quote.ask_size_lots
        denom = max(1e-6, v_bid + v_ask)
        raw_imbalance = (v_bid - v_ask) / denom
        signed_imbalance = raw_imbalance if alert.side == "buy" else -raw_imbalance

        # Feature scaling consistent with real 5m bar spread_proxy_bps in [0.8, 45.0]
        model_spread = float(np.clip(spread_bps * 1.8, 0.8, 45.0))
        return round(spread_bps, 2), round(raw_imbalance, 3), round(signed_imbalance, 3), round(model_spread, 2)

    def predict_route(
        self,
        spread_bps: float,
        model_spread_bps: float,
        raw_imbalance: float,
        signed_imbalance: float,
        urgency: str,
        timeout_sec: float,
        category: str,
    ) -> MicrostructureDecision:
        urg_enc = URGENCY_MAP.get(urgency, 1)
        is_deriv = 1 if category in ("native_spread", "outright_option") else 0

        X = np.array([[model_spread_bps, signed_imbalance, urg_enc, timeout_sec, is_deriv]], dtype=float)
        clf = self._bundle["fill_classifier"]
        reg = self._bundle["adverse_regressor"]

        fill_prob = float(clf.predict_proba(X)[0, 1])
        adv_bps = float(np.clip(reg.predict(X)[0], 0.25, 22.0))

        fee_diff_bps = (
            (SPREAD_SINGLE_LEG_TAKER_BPS - SPREAD_SINGLE_LEG_MAKER_BPS)
            if category == "native_spread"
            else (FUTURES_TAKER_FEE_GST_BPS - FUTURES_MAKER_FEE_GST_BPS)
        )
        expected_maker_savings = fee_diff_bps + 0.5 * max(spread_bps, 2.5)

        if urgency == "breakout" or fill_prob < 0.52 or adv_bps > expected_maker_savings:
            chosen = "TAKER"
        else:
            chosen = "MAKER_PEG"

        return MicrostructureDecision(
            chosen_route=chosen,
            spread_bps=spread_bps,
            signed_imbalance=signed_imbalance,
            raw_imbalance=raw_imbalance,
            fill_prob=round(fill_prob, 2),
            adverse_selection_bps=round(adv_bps, 2),
            expected_maker_savings_bps=round(expected_maker_savings, 2),
        )

    async def route_and_execute(
        self,
        quote: ContractQuote,
        alert: WebhookAlert,
        lots: int,
        config: GuardrailConfig,
        force_market: bool = False,
    ) -> ExecutionDetails:
        spread_bps, raw_imb, signed_imb, model_spread = await self.extract_features(quote, alert)

        if force_market:
            exec_res = await self.client.execute_order(
                quote=quote,
                side=alert.side,
                lots=lots,
                route="TAKER",
                timeout_sec=config.maker_timeout_sec,
                timeout_action=config.timeout_action,
                max_slippage_bps=config.max_slippage_bps,
                dry_run=config.dry_run_mode,
            )
            fee_bps = FUTURES_TAKER_FEE_GST_BPS
            slip_bps = round(max(1.8, 0.5 * spread_bps + 1.8), 2)
            baseline_bps = round(fee_bps + slip_bps, 2)
            return ExecutionDetails(
                route="TAKER",
                order_type_sent=exec_res["order_type_sent"],
                limit_or_fill_price=exec_res["price"],
                best_bid=quote.best_bid,
                best_ask=quote.best_ask,
                spread_bps=spread_bps,
                book_imbalance=raw_imb,
                estimated_fill_prob=1.0,
                adverse_selection_bps=0.0,
                timeout_sec=config.maker_timeout_sec,
                fill_time_sec=exec_res["fill_time_sec"],
                requested_lots=exec_res["requested_lots"],
                maker_filled_lots=exec_res["maker_filled_lots"],
                taker_converted_lots=exec_res["taker_converted_lots"],
                price_drift_bps=exec_res["price_drift_bps"],
                lifecycle_steps=exec_res["lifecycle_steps"],
                delta_order_id=exec_res["delta_order_id"],
                execution_venue=exec_res["venue"],
                fee_gst_bps=round(fee_bps, 2),
                slippage_bps=slip_bps,
                net_cost_bps=baseline_bps,
                market_baseline_bps=baseline_bps,
                estimated_savings_bps=0.0,
                notes="Direct Perpetual mode: fired immediate market (taker) order.",
            )

        decision = self.predict_route(
            spread_bps=spread_bps,
            model_spread_bps=model_spread,
            raw_imbalance=raw_imb,
            signed_imbalance=signed_imb,
            urgency=alert.urgency,
            timeout_sec=config.maker_timeout_sec,
            category=quote.category,
        )

        exec_res = await self.client.execute_order(
            quote=quote,
            side=alert.side,
            lots=lots,
            route=decision.chosen_route,
            timeout_sec=config.maker_timeout_sec,
            timeout_action=config.timeout_action,
            max_slippage_bps=config.max_slippage_bps,
            dry_run=config.dry_run_mode,
        )

        final_route = exec_res["final_route"]
        market_baseline_bps = round(max(8.5, FUTURES_TAKER_FEE_GST_BPS + max(2.6, 0.5 * spread_bps + 1.8)), 1)

        if final_route == "SKIPPED_NO_CHASE":
            maker_part = exec_res["maker_filled_lots"]
            fee_bps = (
                (SPREAD_SINGLE_LEG_MAKER_BPS if quote.category == "native_spread" else FUTURES_MAKER_FEE_GST_BPS)
                if maker_part > 0
                else 0.0
            )
            slip_bps = 0.0
            net_cost_bps = round(fee_bps, 1)
            savings_bps = 0.0
        elif final_route == "MAKER_PEG":
            fee_bps = SPREAD_SINGLE_LEG_MAKER_BPS if quote.category == "native_spread" else FUTURES_MAKER_FEE_GST_BPS
            slip_bps = round(max(0.3, min(decision.adverse_selection_bps * 0.55, 2.2)), 2)
            net_cost_bps = round(fee_bps + slip_bps, 1)
            savings_bps = round(market_baseline_bps - net_cost_bps, 1)
        elif final_route in ("TIMEOUT_TAKER", "PARTIAL_TAKER"):
            m_frac = exec_res["maker_filled_lots"] / max(1, exec_res["requested_lots"])
            f_maker = SPREAD_SINGLE_LEG_MAKER_BPS if quote.category == "native_spread" else FUTURES_MAKER_FEE_GST_BPS
            f_taker = SPREAD_SINGLE_LEG_TAKER_BPS if quote.category == "native_spread" else FUTURES_TAKER_FEE_GST_BPS
            fee_bps = m_frac * f_maker + (1.0 - m_frac) * f_taker
            slip_bps = round(max(1.2, (1.0 - m_frac) * (0.5 * spread_bps + 1.2) + exec_res["price_drift_bps"] * 0.5), 2)
            net_cost_bps = round(fee_bps + slip_bps, 1)
            savings_bps = round(market_baseline_bps - net_cost_bps, 1)
        else:
            fee_bps = SPREAD_SINGLE_LEG_TAKER_BPS if quote.category == "native_spread" else FUTURES_TAKER_FEE_GST_BPS
            slip_bps = round(max(1.5, 0.5 * spread_bps + 1.3), 2)
            net_cost_bps = round(fee_bps + slip_bps, 1)
            savings_bps = round(market_baseline_bps - net_cost_bps, 1)

        return ExecutionDetails(
            route=final_route,  # type: ignore[arg-type]
            order_type_sent=exec_res["order_type_sent"],
            limit_or_fill_price=exec_res["price"],
            best_bid=quote.best_bid,
            best_ask=quote.best_ask,
            spread_bps=spread_bps,
            book_imbalance=raw_imb,
            estimated_fill_prob=decision.fill_prob,
            adverse_selection_bps=decision.adverse_selection_bps,
            timeout_sec=config.maker_timeout_sec,
            fill_time_sec=exec_res["fill_time_sec"],
            requested_lots=exec_res["requested_lots"],
            maker_filled_lots=exec_res["maker_filled_lots"],
            taker_converted_lots=exec_res["taker_converted_lots"],
            price_drift_bps=exec_res["price_drift_bps"],
            lifecycle_steps=exec_res["lifecycle_steps"],
            delta_order_id=exec_res["delta_order_id"],
            execution_venue=exec_res["venue"],
            fee_gst_bps=round(fee_bps, 2),
            slippage_bps=slip_bps,
            net_cost_bps=net_cost_bps,
            market_baseline_bps=market_baseline_bps,
            estimated_savings_bps=savings_bps,
            notes=exec_res["notes"],
        )
