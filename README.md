# Delta Execution Router

**Team Lorem Ipsum** — Himanshu Sharma (GSFC) · Dheer Shah (GSFC) · Tatva Shah (GSFC) · Taksh Mistry (IIT Guwahati)  
**Competition:** Delta Exchange × Techfest IIT Bombay 2026–27 — *The Algo Trading Innovation Challenge* (Finals)  
**Selected AlgoHub Features (2 of 6):** **Trading Bot (TradingView Webhooks)** + **APIs**

---

## Executive Performance Snapshot

| Metric | Current Webhook (Always Market) | Delta Execution Router | Delta / Impact |
| :--- | :---: | :---: | :--- |
| **Net Execution Cost (One-Way)** | `8.45 bps` | **`5.62 bps`** | **`-33.5%` to `-34.0%`** cost reduction |
| **Missed-Fill / Adverse-Selection Drag** | `4.64 bps` *(Naive Maker)* | **`0.56 bps`** | **`-87.9%`** vs. Naive Maker-Only |
| **Effective Fill Completion Rate** | `80.0%` *(Naive Maker)* | **`100.0%`** | Zero stale unfilled resting limits |
| **Options & Spread Flow Unlocked** | `0%` *(Perpetuals only)* | **`64.0%`** | Routes eligible alerts into `CS-`/`PS-` |
| **100x Round-Trip Margin Saved** | `11.8%` fee+GST bleed | **`+5.7%` margin preserved** | Cuts per-trade leverage bleed nearly in half |
| **Out-of-Sample Fill Model Accuracy** | N/A | **`85.4%`** | Trained on `2,880` real Delta 5m candles |
| **Local Inference & Gate Latency** | N/A | **`< 15 ms`** | Pure CPU (`scikit-learn`), zero LLM/GPU cost |

---

## 1. The Gap & End-to-End Trader Journey

Delta Exchange’s current TradingView webhook is a stateless, one-way pipe locked to **perpetual market orders**:
- **0% options/spreads access:** TradingView charts (`DELTAIN:BTCUSD.P`) expose perpetuals only—locking webhook traders out of defined-risk options (`C-`/`P-`) and atomic vertical spreads (`CS-`/`PS-`).
- **Forced taker bleed:** Every alert pays `0.05% + 18% GST` taker fee on full notional plus full bid-ask cross (`11.8%` of starting margin per 100x round trip in fees + GST alone).
- **Stateless position desync:** TradingView cannot read live Delta positions or free margin—missed alerts or manual closes trigger duplicate double-downs.
- **No dynamic sizing or timeout management:** Hardcoded integer lot sizes ignore wallet equity, while passive limits go stale without exchange-side timeout supervision.

**Delta Execution Router** sits natively inside **AlgoHub › Trading Bot**. TradingView owns directional intent (`symbol · side · horizon · urgency`), and Delta’s backend executes a 3-stage pipeline:
1. **Stage 1 — Deterministic Pre-Trade Gate (Zero ML):** Queries live Delta `v2` margined positions (`GET /v2/positions/margined`), open resting orders (`GET /v2/orders?state=open`), and balances (`GET /v2/wallet/balances`). Deterministically blocks duplicate same-side exposure and enforces `max_risk_usd` + margin floor.
2. **Stage 2 — Hero Model #1 (Payoff & IV-Regime Structure Selector):** Pulls live perpetuals, option chains (`GET /v2/tickers`), multi-level option L2 orderbooks (`GET /v2/l2orderbook`), and 30-day hourly candles (`GET /v2/history/candles`) to compute live 24h realized volatility and empirical IV Rank. Scores **Vertical Spreads (`CS-`/`PS-`)**, **Outright Options (`C-`/`P-`)**, and **Perpetuals (`.P`)** on risk-adjusted expected payoff minus Theta/Vega drag, fees + 18% GST, spread cost, and tail-risk penalty. Sizes integer lots strictly inside `max_risk_usd` and reverts to the Perpetual when option depth is thin (e.g., `SOLUSD`, `XRPUSD`).
3. **Stage 3 — Model #2 (Adaptive Fill-Probability & Adverse-Selection Router):** A calibrated `GradientBoostingClassifier` + `GradientBoostingRegressor` (`85.4%` holdout fill accuracy across `2,880` real Delta 5m candles) evaluates live L2 spread, top-5 book imbalance, and urgency. Calm regimes route to **Maker Peg** (`post_only` limit polled via `GET /v2/orders/{id}` through timeout $\tau$, with exact partial-fill accounting, `DELETE /v2/orders` cancellation, `PUT /v2/orders` edit support, and a **No-Chase slippage cap** vs. remainder Taker conversion); urgent breakouts cross immediately via **Taker**.

### Three Levels of Explicit Trader Control (Zero Silent Overrides)
1. **Mode Toggle:** `Direct Perpetual` (legacy market order) vs. `Execution Router`.
2. **Mandate & Guardrails:** Configurable `Max Loss / Trade ($)`, `Allowed Instruments` toggles (restricting to Perpetuals keeps Desync + Maker/Taker optimization active without changing contracts), `Maker Timeout τ (s)`, `Max Drift Cap (bps)`, and `On Timeout τ` (`Taker Remainder` vs. `Strict Maker Cancel`).
3. **Autonomy (`Auto-Route` vs. `Suggest First`):** In `Suggest First`, execution pauses on the **Execution Audit Card** for one-click **Confirm Recommended**, **Override → Plain Perpetual**, or **Cancel**.

---

## 2. Quantified Value for Delta Exchange

Evaluated strictly out-of-sample on **841 chronological holdout 5m bars** from Delta Exchange `GET /v2/history/candles` (`BTCUSD` + `ETHUSD`):

| Execution Policy | Fees + 18% GST | Spread & Slippage | Missed-Fill / Adv. Sel. | Total Net Cost | Fill Rate | Maker Share | vs. Market |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Current Webhook (Always Market)** | `5.90 bps` | `2.55 bps` | `0.00 bps` | **`8.45 bps`** | `100.0%` | `0.0%` | Baseline |
| **Naive Maker-Only (Passive Limit)** | `1.89 bps` | `0.20 bps` | `4.64 bps` | **`6.73 bps`** | `80.0%` | `100.0%` | `-20.4%` |
| **Delta Execution Router (Adaptive)** | `3.47 bps` | `1.58 bps` | `0.56 bps` | **`5.62 bps`** | `100.0%` | `26.6%` | **`-33.5%`** |

### Exchange-Level Scale Scenario (Illustrative Cohort: 1,000 Active Webhook Traders × 10 Alerts/Day)
- **+6,400 daily Options & Spread orders unlocked:** Converts `64%` of eligible directional webhook volume from perpetual-only into Delta’s Options and `CS-`/`PS-` Spread books (vs. `0` today), compounding options liquidity and spread turnover.
- **+2,660 daily passive Maker orders added to Delta books:** Shifts over a quarter of aggressive market blasts into resting Maker liquidity, tightening exchange-wide spreads.
- **Higher Trader LTV & 90-Day Retention:** Cutting net execution bleed by `33.5%`–`34.0%` (`~5.7%` margin saved per 100x round trip) and capping downside via vertical spreads slows early account wipeouts (SEBI FY26: `87.7%` retail F&O loss rate), extending active trading lifespan and cumulative fee revenue.
- **Zero Relay Leakage & Ship-Ready Footprint:** Native FastAPI service on existing Delta `v2` REST/WebSocket APIs—eliminates third-party webhook key sharing with zero GPU, LLM, or matching-engine changes required.

---

## 3. Architecture & Live Delta `v2` API Surface

```text
TradingView Alert (JSON) ──► POST /webhook/tradingview (FastAPI)
                               ├─ 01 Pre-Trade Gate ───► GET /v2/positions/margined, /v2/orders, /v2/wallet/balances
                               ├─ 02 Structure Scorer ─► GET /v2/tickers, /v2/l2orderbook, /v2/products, /v2/history/candles
                               ├─ 03 Adaptive Router ──► POST /v2/orders ──► poll GET /v2/orders/{id} (τ)
                               │                            └─ on τ expiry: DELETE /v2/orders (+ PUT / remainder market)
                               └─ 04 Audit Receipt + Live HTTP Trace ──► Delta Exchange Dark Terminal UI
```

Every Execution Audit Card records the live outbound Delta `v2` HTTP trace (`method`, `endpoint`, status code, latency in ms) and exposes a collapsible candidate scorecard.

---

## 4. Run Locally & Deploy

```bash
cd delta-execution-router
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt
cp .env.example .env                    # set DELTA_API_KEY & DELTA_API_SECRET

./.venv/bin/python -m backend.train_router   # optional: refresh Delta 5m candles & retrain
./.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload
```

- **Dashboard:** `http://localhost:8000` · **Swagger Docs:** `http://localhost:8000/docs` · **Tests (`8/8` passing):** `./.venv/bin/pytest -v`
- **Cloud Deployment (`Dockerfile` & `Procfile` included):**
  - *Fix 1 (Any cloud region — Render / Railway / Fly.io):* Public endpoints (`tickers`, `l2orderbook`, `products`, `history/candles`) run keyless with automatic fallback to `https://api.india.delta.exchange`; set `DRY_RUN_MODE=true` for zero-IP-restriction judge demos.
  - *Fix 2 (Live private orders — AWS Lightsail / EC2 Mumbai `ap-south-1`):* Attach a static Indian IP, whitelist it under Delta **API Keys → Edit**, and run with `DRY_RUN_MODE=false`.
