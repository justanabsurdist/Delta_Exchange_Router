# Delta Execution Router

**Team Lorem Ipsum** — Himanshu Sharma (GSFC) · Dheer Shah (GSFC) · Tatva Shah (GSFC) · Taksh Mistry (IIT Guwahati)  
**Hackathon:** Delta Exchange × Techfest IIT Bombay 2026–27 (*The Algo Trading Innovation Challenge* — Finals)  
**Selected AlgoHub Features (2 of 6):** **Trading Bot (TradingView Webhooks)** + **APIs**

---

## 1. The Problem & Trader Journey

Today, Delta Exchange’s TradingView webhook is a stateless, one-way pipe that fires blind **market orders on perpetual futures only**:
- **0% options support:** TradingView charts (`DELTAIN:BTCUSD.P`) expose perpetuals, not option chains (`C-`/`P-`) or vertical spreads (`CS-`/`PS-`).
- **Forced taker bleed:** Every alert crosses the spread at `0.05% + 18% GST` on full notional size plus full bid-ask slippage (~`11.8%` of starting margin per round trip at 100x leverage in fees + GST alone).
- **One-way position desync:** TradingView cannot see live Delta positions or margin—missed alerts or manual closes lead to duplicate double-downs.
- **No dynamic sizing or timeout protection:** Traders hardcode integer lot counts and avoid limit orders because unfilled resting limits go stale.

**Delta Execution Router** is an opt-in backend layer inside **AlgoHub › Trading Bot**. TradingView keeps owning directional intent (`symbol · side · horizon · urgency`), while Delta’s native backend runs a transparent 3-stage pipeline:
1. **Stage 1 — Deterministic Pre-Trade Gate (Zero ML):** Queries live Delta `v2` positions (`GET /v2/positions/margined`), open resting orders (`GET /v2/orders?state=open`), and wallet balances (`GET /v2/wallet/balances`). Blocks duplicate same-side exposure and enforces the trader’s max dollar loss cap and margin floor.
2. **Stage 2 — Hero Model #1 (Payoff & IV-Regime Structure Selector):** Pulls Delta’s live perpetuals, option chains (`GET /v2/tickers`), real option L2 orderbooks (`GET /v2/l2orderbook`), and 30-day hourly candles (`GET /v2/history/candles`) to compute empirical IV Rank vs. 24h realized volatility. Scores **Native Vertical Spreads (`CS-`/`PS-`)**, **Outright Options (`C-`/`P-`)**, and **Perpetuals (`.P`)** on expected payoff minus Theta/Vega drag, fees + 18% GST, spread cost, and uncapped tail risk. Automatically sizes integer lots inside `max_risk_usd`, and falls back cleanly to the Perpetual when option depth is thin (e.g., `SOLUSD`, `XRPUSD`).
3. **Stage 3 — Model #2 (Adaptive Fill-Probability & Adverse-Selection Router):** A calibrated `GradientBoostingClassifier` + `GradientBoostingRegressor` trained strictly on **2,880 real Delta Exchange 5-minute candles** (`BTCUSD` + `ETHUSD`) predicts passive fill probability $P(\text{fill} \mid \tau)$ and adverse selection from real L2 spread, top-5 book imbalance, and urgency. Routes calm flow to **Maker Peg** (`post_only` limit with strict timeout $\tau$, `GET /v2/orders/{id}` monitoring, partial-fill accounting, `DELETE /v2/orders` cancellation, and a configurable **No-Chase slippage cap** vs. remainder Taker conversion), while crossing urgent breakouts immediately via **Taker**.

### 3 Levels of Explicit Trader Control (Zero Silent Overrides)
1. **Top-Level Mode Toggle:** `Direct Perpetual` (legacy stateless market order) vs. `Execution Router`.
2. **Mandate & Risk Guardrails:** Custom `Max Loss / Trade ($)`, `Allowed Instruments` chips (disabling options/spreads keeps Perpetuals while retaining Desync + Maker/Taker optimization), `Maker Timeout τ (s)`, `Max Drift Cap (bps)`, and `On Timeout τ` (`Taker Remainder` vs. `Strict Maker Cancel`).
3. **Autonomy (`Auto-Route` vs. `Suggest First`):** In `Suggest First`, the router pauses on the **Execution Audit Card** so the trader can **Confirm Recommended Spread**, **Override → Plain Perpetual**, or **Cancel** in one click.

---

## 2. Value for Delta Exchange (Backed by Real-Candle Prototype Data)

Evaluated out-of-sample on **841 chronological holdout 5m bars** fetched directly from Delta Exchange `GET /v2/history/candles` (`BTCUSD` + `ETHUSD`, `85.4%` holdout fill-prediction accuracy):

| Execution Policy | Fees + 18% GST | Spread & Slippage | Missed-Fill / Adv. Sel. | Total Net Cost | Fill Rate | vs. Always Market |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Current Webhook (Always Market)** | `5.90 bps` | `2.55 bps` | `0.00 bps` | **`8.45 bps`** | `100.0%` | Baseline |
| **Naive Maker-Only (Passive Limit)** | `1.89 bps` | `0.20 bps` | `4.64 bps` | **`6.73 bps`** | `80.0%` | `-20.4%` |
| **Delta Execution Router (Adaptive)** | `3.47 bps` | `1.58 bps` | `0.56 bps` | **`5.62 bps`** | `100.0%` | **`-33.5%`** |

**Direct Exchange Benefits:**
- **Options & Spread Volume Activation:** Unlocks **~45%–58%** of TradingView directional alert flow into Delta’s Options & Native Spreads (`CS-`/`PS-`) vs. **0% today**, deepening option books.
- **Higher Trader Retention & Lifetime Volume:** Cutting net execution friction by **33.5%** (~`5.7%` round-trip margin drag saved per 100x trade) and capping downside via vertical spreads reduces early retail blowups (SEBI FY26: `87.7%` individual F&O loss rate), keeping active algo traders trading longer on Delta.
- **Zero Third-Party Relay Leakage & Easy to Ship:** Runs as a lightweight stateless FastAPI microservice (`<15ms` model inference, zero LLMs/GPUs) directly on Delta’s existing `v2` REST/WebSocket APIs, keeping API keys native inside AlgoHub.

---

## 3. Architecture & Real Delta `v2` API Integration

```text
TradingView Alert (JSON) ──► POST /webhook/tradingview (FastAPI)
                               ├─ 1. Pre-Trade Gate ──► GET /v2/positions/margined, /v2/orders, /v2/wallet/balances
                               ├─ 2. Structure Selector ► GET /v2/tickers, /v2/l2orderbook, /v2/products, /v2/history/candles
                               ├─ 3. Adaptive Fill Router ► POST /v2/orders ──► poll GET /v2/orders/{id} (τ)
                               │                             └─ on τ expiry: DELETE /v2/orders (+ PUT /v2/orders / remainder market)
                               └─ 4. Execution Audit Card + Live Delta v2 HTTP Trace ──► Delta Dark Terminal UI
```

Every Execution Audit Card records and displays the **exact live HTTP trace** (`method`, `endpoint`, HTTP status, latency ms) executed against Delta Exchange.

---

## 4. Quick Start (Local Run & Tests)

```bash
cd delta-execution-router
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt
cp .env.example .env   # add your Delta Exchange Testnet API key & secret

# Optional: refresh real 5m/1h Delta candles & retrain Model #2
./.venv/bin/python -m backend.train_router

# Launch unified backend + Delta dark-mode web app
./.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload
```

- **Web App:** `http://localhost:8000`
- **Swagger API Docs:** `http://localhost:8000/docs`
- **Automated Acceptance Tests:** `./.venv/bin/pytest -v`

---

## 5. Cloud Deployment (Delta Fix 1 & Fix 2)

- **Fix 1 (Any Cloud Host — Render / Railway / Fly.io via included `Dockerfile` & `Procfile`):** Public endpoints (`tickers`, `l2orderbook`, `products`, `history/candles`) send no API key and automatically fall back to `https://api.india.delta.exchange` with zero IP restrictions; set `DRY_RUN_MODE=true` for frictionless judge testing from any region.
- **Fix 2 (Live Private Orders — AWS Lightsail / EC2 Mumbai `ap-south-1`):** Deploy the included `Dockerfile` on a Mumbai instance with a static IP, whitelist that IP under Delta Exchange **API Keys → Edit**, and set `DRY_RUN_MODE=false` with `DELTA_API_KEY` & `DELTA_API_SECRET`.
