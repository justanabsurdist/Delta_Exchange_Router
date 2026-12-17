# Architecture

This document explains what happens between a TradingView alert arriving and an order reaching Delta Exchange, and why each step exists. For setup and results, start with the [README](../README.md).

## The shape of it

```text
TradingView ──► POST /webhook/tradingview
                  │
                  ├─ 1  Account check     pre_trade_gate.py       no model, reads your account
                  ├─ 2  Structure         structure_selector.py   scores spread, option, perpetual
                  ├─    (pause)           main.py                 only if you asked to approve orders
                  ├─ 3  Execution         execution_router.py     fill model picks maker or taker
                  │                       delta_client.py         places and manages the order
                  └─ Receipt              schemas.ExecutionAuditCard, with the Delta API trace
```

One FastAPI process holds everything. There is no database: receipts live in memory and are mirrored to `backend/data/audit_log.json` (the newest 100, ignored by git), and your rules live in memory until the next restart.

## The alert

TradingView sends intent, not an order. The schema is `WebhookAlert` in `backend/schemas.py`.

| Field | Required | Values |
| :-- | :-- | :-- |
| `symbol` | yes | `DELTAIN:BTCUSD.P`, `BTCUSD.P`, `BTCUSD` or `BTC`. All normalise to `BTCUSD`. |
| `side` | yes | `buy`, `sell`, `long`, `short`. |
| `horizon` | no, default `4h` | `15m`, `1h`, `4h`, `1d`. Sets how much theta a structure has to pay for. |
| `urgency` | no, default `moderate` | `low`, `moderate`, `breakout`. A breakout always crosses. |
| `qty_hint` | no | Fixes the lot count instead of sizing from risk. |

## Stage 1: account check

`PreTradeGate.evaluate` runs before anything is scored. It has no model on purpose: the question "do I already hold this?" has an exact answer, and a probabilistic one would be worse.

It reads three things from Delta v2:

- `GET /v2/positions/margined` for open positions,
- `GET /v2/orders?state=open` for resting orders,
- `GET /v2/wallet/balances` for equity and available margin.

Then it applies two rules, in order:

1. **Duplicate guard.** If you already hold a position on the same side of the same underlying, the alert is blocked. TradingView cannot see your account, so a strategy that re-fires, or a position you opened by hand, would otherwise double your exposure.
2. **Margin floor.** If free margin is under $5 or under 20% of equity, the alert is blocked.

If both pass, the gate works out the risk budget for this trade. It is your max loss per trade, unless free margin is under 1.4 times that, in which case the budget is scaled down to 24% of free margin so a small testnet wallet is never emptied by one trade.

In dry run, or when the API key is refused, the gate reads a simulated wallet ($1,136 of equity) and the positions this session has opened.

## Stage 2: structure

`StructureSelector.select` decides *what* to trade.

**Inputs.** `DeltaClient.get_market_universe` pulls the perpetual ticker and L2 book, the call or put chain for the alert's direction, Delta's listed spreads, and 30 days of hourly candles. From these it works out:

- **24h realized volatility** from hourly log returns,
- **ATM implied volatility** from the option chain,
- **IV rank**, where today's ATM IV sits against the realized-vol history, as a percentile.

**Candidates.** Up to three, filtered by your allowed instruments:

- a vertical spread near the money (`CS-` for longs, `PS-` for shorts),
- an outright option at the same strike (`C-` or `P-`),
- the perpetual (`.P`).

Any option or spread whose book depth is under your minimum is rejected with its depth on the receipt.

**Scoring.** Each candidate gets an expected payoff over the alert's horizon, minus:

- theta for the horizon and vega exposure, weighted by the IV regime (expensive IV punishes long vega),
- exchange fees with 18% GST,
- half the bid-ask spread,
- for the perpetual, a tail-risk penalty, because its loss is not capped.

Scores are normalised, the best one wins, and lots are sized as whole contracts so the structure's maximum loss stays inside the risk budget. The receipt lists every candidate, its score, max loss, theta and vega cost, depth, and one sentence on why it won or lost.

**Fallbacks.**

| Situation | What happens |
| :-- | :-- |
| *Direct perpetual* mode | Scoring is skipped. The perpetual goes straight to a market order, like today's webhook. |
| Only perpetuals allowed | The perpetual is picked, and stage 3 still optimises maker or taker. |
| No option book is deep enough (SOL and XRP today) | Falls back to the perpetual and says so. |
| Best structure's confidence under 0.55 | Falls back to the perpetual, or pauses for approval if the fallback policy is `manual_approval`. |
| *Ask me first* is on | Every pick pauses before an order is sent. |

A paused order keeps both the pick and the perpetual alternative in memory, so `POST /api/audit-log/{id}/approval` can place either one without scoring again.

## Stage 3: execution

`AdaptiveExecutionRouter` decides *how* to trade it.

**The model.** Two gradient-boosted models (140 trees, depth 3) trained by `backend/train_router.py`:

- a classifier, calibrated with a sigmoid, for the probability that a passive order fills within τ,
- a regressor for the adverse move, in basis points, that follows a fill or a miss.

Both take five features: spread, signed top-of-book imbalance, urgency, τ, and whether the contract is a derivative.

**Training data.** Real Delta 5m candles for BTCUSD and ETHUSD from `GET /v2/history/candles`, cached in `backend/data/real_candles_cache.json`. Each directional bar becomes a sample. Whether a resting order at the close would have filled is read from the next bar's range, scaled to τ, and τ cycles through 3, 6, 10 and 15 seconds so the model learns how patience changes the odds. The first 70% of each symbol's bars, in time order, is training data. The last 30% is never seen in training and is what the replay and the accuracy figure use.

**The decision.**

```text
maker saving  = (taker fee − maker fee) + ½ × max(spread, 2.5 bps)

cross as taker  if  urgency is breakout
                or  P(fill within τ) < 0.52
                or  expected adverse move > maker saving
otherwise         rest as a post-only maker order
```

Fees used, with 18% GST: perpetuals 2.36 bps maker and 5.90 bps taker; spreads 1.77 and 3.54 bps per leg in underlying terms.

**The order lifecycle.** `DeltaClient` places the order with `POST /v2/orders` and, for a maker order, polls `GET /v2/orders/{id}` until it fills or τ runs out. Partial fills are counted exactly. When τ runs out:

- *Take the rest*: cancel the remainder with `DELETE /v2/orders` and send it as a market order, unless price has drifted past your max drift, in which case the router does not chase.
- *Cancel the rest*: cancel and stop.

Spreads are placed leg by leg. If a spread is abandoned halfway, any filled leg is flattened with a `reduce_only` order so you are never left holding a naked leg.

## The receipt

Every alert produces an `ExecutionAuditCard` whatever happens to it. It carries:

- the alert as received,
- the account check, with the numbers it used,
- IV rank, ATM IV, realized vol and the scored candidates,
- the route, fill probability, lots filled as maker and as taker, fees, slippage, net cost and the saving against a market order,
- a step-by-step log of the order's life,
- every outbound Delta v2 call: method, path, status and latency.

## Failure modes

| What fails | What the router does |
| :-- | :-- |
| Testnet unreachable | Public market data falls back to `DELTA_PUBLIC_MARKET_URL`. If that fails too, an offline snapshot is used and the sidebar says *Offline*. |
| API key missing or IP not whitelisted | Private reads use the simulated wallet. Orders are simulated against the live L2 book, and the receipt says so. |
| Dry run | Live quotes, simulated orders, nothing sent. Simulated positions still feed the duplicate guard. |
| Model file missing | Run `python -m backend.train_router` to rebuild it. |

## The replay

`ReplayBenchmarkEngine` replays every holdout sample three ways:

- **Today's webhook**: always a market order on the perpetual.
- **Maker only**: always a passive limit, and the missed move is charged when it does not fill.
- **Execution Router**: the stage 3 rule above.

Net cost is fees with GST, plus spread and impact slippage, plus the cost of missed fills and adverse selection, all in basis points of one-way notional. `GET /api/replay-benchmark?timeout_sec=τ` reruns it for any τ, which is what the slider on the Proof page calls.

`GET /api/replay-benchmark/curve?timeout_sec=τ` runs the same replay and keeps the per-alert costs. It returns the cumulative saving against the always-market policy in time order (downsampled to at most 180 points), the share of alerts where the router was cheaper, 1 bps histograms of cost per alert for each policy, and the median, 90th and 99th percentile cost. The curve's final value divided by the alert count equals the difference in the benchmark table, which a test checks.

## Forecasts

`backend/forecasting.py` gives the trader context on the Markets page. Nothing in it places, sizes or routes an order.

It reads 30 days of hourly candles from `GET /v2/history/candles` (720 bars per symbol, cached on disk) and fits two models on every request, cached for five minutes.

**Volatility.** A GARCH(1,1) on demeaned hourly log returns in percent,

```text
h[t+1] = ω + α · r[t]² + β · h[t]
```

fitted by maximum likelihood with L-BFGS-B, keeping α + β below 0.999. If the fit fails, it falls back to α = 0.06, β = 0.88 with ω set to match the sample variance, and says so. The k-step variance forecast decays towards the long-run level σ² = ω / (1 − α − β):

```text
h[t+k] = σ² + (α + β)^(k−1) · (h[t+1] − σ²)
```

Summing those over 24 hours gives the price cone: the 50% band is ±0.674 standard deviations and the 90% band ±1.645, in log space. The response also carries rolling 24-hour realised volatility and a RiskMetrics EWMA (λ = 0.94) for comparison, all annualised, and the half-life of a volatility shock, ln 0.5 / ln(α + β).

The cone is backtested honestly: parameters are fitted on the first 70% of hours, then each of the remaining hours is checked against the one-step 50% and 90% bands. On BTCUSD the 90% band holds about 92% of next-hour moves and the 50% band about 63%.

**Direction.** A gradient-boosted classifier for "is the close four hours from now higher than now", on ten features: returns over 1, 4, 12 and 24 hours, 24-hour realised volatility, the ratio of 6-hour to 24-hour volatility, the bar's range, a volume z-score, and the hour of day as sine and cosine. It trains on the first 70% of labelled hours and is scored on the rest against the baseline of always guessing the more common direction. Hourly crypto direction is close to a coin toss, and the page says so when the model does not beat the baseline.

## Model insights

`backend/model_insights.py` opens up the stage 3 fill model for the Models page, through `GET /api/models/insights?category=`.

- **Decision surface.** The classifier and regressor evaluated over 12 spreads (0.5 to 32 bps) and 10 timeouts (1 to 30 s) for a perpetual, spread or option, with the same rule the live router uses: rest as maker when the fill chance is at least 0.52 and the expected adverse move is below the fee saving plus half the spread.
- **Calibration.** Predicted fill chance on the 846 holdout samples, sorted into ten equal-count groups, against how often each group actually filled, with ROC AUC and the Brier score.
- **Importances.** Split importance for the fill classifier, averaged over its calibration folds, and for the adverse-move regressor.

## Your rules

`GuardrailConfig` in `backend/schemas.py`, read and written at `/api/config`:

| Field | Default | Meaning |
| :-- | :-- | :-- |
| `routing_mode` | `execution_router` | Or `direct_perpetual`, today's behaviour. |
| `max_risk_usd` | 200 | Max loss per trade. |
| `allowed_instruments` | all three | Any of `native_spread`, `outright_option`, `perpetual`. At least one. |
| `min_book_depth_usd` | 5,000 | Option and spread books thinner than this are rejected. |
| `min_confidence` | 0.55 | Below this, the pick falls back or pauses. |
| `maker_timeout_sec` | 6 | τ, from 1 to 30 seconds. |
| `timeout_action` | `taker_fallback` | Or `cancel_only`. |
| `max_slippage_bps` | 25 | Drift past this and the router will not chase. |
| `approval_mode` | `auto` | Or `suggest_first`. |
| `fallback_policy` | `perpetual` | Or `manual_approval` for low-confidence picks. |
| `dry_run_mode` | from `DRY_RUN_MODE` | Live quotes, simulated orders. |
