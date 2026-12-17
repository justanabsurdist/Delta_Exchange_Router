# Execution Router

**TradingView decides what to trade. Execution Router decides how to trade it on Delta Exchange.**

A TradingView alert today becomes one thing on Delta: a market order on a perpetual. Execution Router sits inside AlgoHub's Trading Bot and turns the same alert into the right contract, the right size and the right order type. It checks your account first, scores vertical spreads, options and the perpetual on live implied volatility, and then decides whether to rest as maker or cross as taker. Every decision comes back as a receipt you can read.

Built by **Team Lorem Ipsum** for *The Algo Trading Innovation Challenge*, Delta Exchange × Techfest IIT Bombay 2026–27 (finals). Himanshu Sharma (GSFC), Dheer Shah (GSFC), Tatva Shah (GSFC) and Taksh Mistry (IIT Guwahati). AlgoHub features used: **Trading Bot (TradingView webhooks)** and **APIs**.

![The route page: a test alert, its receipt, and the trader's rules](docs/images/route.png)

## The result

Replayed out of sample on 846 alerts built from real Delta 5m candles (BTCUSD and ETHUSD, 16 to 17 Dec 2026), with a maker timeout of 6 seconds:

| | Today's webhook | Maker only | **Execution Router** |
| :-- | --: | --: | --: |
| Fees and 18% GST | 5.90 bps | 1.92 bps | **3.50 bps** |
| Spread and slippage | 2.58 bps | 0.21 bps | **1.58 bps** |
| Missed fills and adverse selection | 0.00 bps | 4.58 bps | **0.62 bps** |
| **Net cost per one-way trade** | 8.48 bps | 6.71 bps | **5.70 bps** |
| Fill rate | 100% | 81.3% | **100%** |
| Cost against today's webhook | baseline | −20.9% | **−32.8%** |

What that means in practice:

- **32.8% less** paid to execute each alert, and every alert still fills.
- **61%** of alerts move into Delta's options and spread books when IV allows it. Today that number is zero, because TradingView charts only expose perpetuals.
- **28%** of router orders rest on the book as maker, adding liquidity where a market order would take it away.
- **5.6% of starting margin** kept per round trip at 100x leverage, where every basis point is a percent of margin and a round trip pays it twice.
- The fill model is **86.9% accurate** on the holdout, runs on CPU in a few milliseconds and needs no GPU or LLM.

These numbers come from `GET /api/replay-benchmark` and move a little each time you refresh the candles and retrain. The Proof page in the app reruns the replay live as you drag the timeout.

## How it works

```mermaid
flowchart LR
    TV["TradingView alert<br/>symbol, side, horizon, urgency"] --> G
    subgraph Router["Execution Router"]
        G["1. Account check<br/>no ML"] -->|passed| S["2. Structure<br/>payoff and IV regime"]
        S --> E["3. Execution<br/>fill probability"]
    end
    G -->|blocked| R["Receipt"]
    E --> D["Delta Exchange v2<br/>POST /v2/orders"]
    E --> R
```

**1. Account check.** A deterministic gate with no model in it. It reads your margined positions, open orders and wallet from Delta (`/v2/positions/margined`, `/v2/orders?state=open`, `/v2/wallet/balances`). It blocks a second alert on the same side as a position you already hold, because TradingView cannot see your account and will happily send the same signal twice. It also blocks the trade if free margin would fall under 20% of equity, and scales risk down on small wallets.

**2. Structure.** The router pulls the perpetual, the option chain and L2 books (`/v2/tickers`, `/v2/l2orderbook`, `/v2/products`) and 30 days of hourly candles (`/v2/history/candles`) to work out 24h realized volatility and an IV rank. It scores a vertical spread (`CS-`/`PS-`), an outright option (`C-`/`P-`) and the perpetual (`.P`) on expected payoff after theta, vega, fees with GST, spread cost and a tail-risk penalty, and sizes whole lots inside your max loss. If option books are thinner than your minimum depth, as with SOL and XRP today, it falls back to the perpetual.

**3. Execution.** A gradient-boosted classifier predicts the chance a passive order fills within the timeout τ, and a regressor predicts the adverse move if it does. Calm books get a post-only maker order, which the router polls and manages until τ runs out. Then it either takes the rest as taker or cancels, whichever you chose, and it never chases price past your drift cap. Breakouts cross immediately.

More detail, including model features, the cost model and every fallback, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## You stay in control

The router only acts inside rules you set, and it never overrides them silently.

- **Mode.** *Router* uses the full pipeline. *Direct perpetual* behaves exactly like today's webhook, with the duplicate guard still on.
- **Risk.** Max loss per trade, minimum option book depth, and which instruments are allowed. Turning everything off except perpetuals keeps the account check and maker/taker routing without ever touching options.
- **Patience.** Maker timeout τ, maximum price drift, and what happens when τ runs out.
- **Approval.** *Auto-route*, or *Ask me first*, which pauses every order on its receipt with three buttons: place it, switch to the plain perpetual, or dismiss it.

## The app

Five pages, one sidebar, a command palette on <kbd>Ctrl</kbd> <kbd>K</kbd> and Linear-style <kbd>G</kbd> then letter navigation. Light and dark themes follow your system. Every chart is hand-drawn SVG with a crosshair or hover readout, and animates in once, then morphs when its data changes.

| Page | What it is for |
| :-- | :-- |
| **Route** | Send a test alert exactly as TradingView would, watch it move through the three stages, and read the receipt. Option picks come with a profit-and-loss-at-expiry chart against the perpetual. Your rules sit beside it and save as you change them. |
| **Orders** | Every alert this session, what got filled by structure, each fill's cost next to a market order, and the positions the duplicate guard checks against. Open any row for its full receipt. |
| **Markets** | The live Delta book the router scores against, a 24-hour GARCH(1,1) price cone, realised against modelled volatility, a 4-hour direction call with its holdout score, and the Delta API calls behind the page. |
| **Models** | The fill model's maker-or-taker decision map over spread and timeout, its calibration on the holdout, what each model looks at, and the Delta fee schedule it prices against. |
| **Proof** | The replay above, with a timeout slider that reruns it live: cost breakdown, cumulative savings alert by alert, the cost distribution and its tail. |

![Markets in dark mode: the price cone for the next 24 hours, and the direction gauge](docs/images/markets-dark.png)

<p>
  <img src="docs/images/models.png" alt="Models page: the fill model's maker region over spread and timeout" width="49%" />
  <img src="docs/images/proof.png" alt="Proof page: cumulative savings against market orders" width="49%" />
</p>

<p>
  <img src="docs/images/receipt-dark.png" alt="A receipt in dark mode with the profit and loss at expiry of the chosen spread" width="49%" />
  <img src="docs/images/orders.png" alt="Orders page with the structure mix and each fill's cost against a market order" width="49%" />
</p>

<p>
  <img src="docs/images/volatility.png" alt="Realised volatility against GARCH and EWMA, and the cone backtest" width="74%" />
  <img src="docs/images/mobile-dark.png" alt="The markets page on a phone" width="24%" />
</p>

The design rules behind the interface are in [docs/DESIGN.md](docs/DESIGN.md).

## Run it

You need Python 3.12.

```bash
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt
cp .env.example .env            # add DELTA_API_KEY and DELTA_API_SECRET for the testnet

./.venv/bin/uvicorn backend.main:app --port 8000 --reload
```

Open <http://localhost:8000>. Interactive API docs are at <http://localhost:8000/docs>.

| Task | Command |
| :-- | :-- |
| Run the tests (8 acceptance tests) | `./.venv/bin/pytest` |
| Refresh the candles and retrain the fill model | `./.venv/bin/python -m backend.train_router` |
| Run without touching the exchange | set `DRY_RUN_MODE=true` in `.env`, or pick *Dry run* under Your rules |

### Settings

| Variable | Default | Meaning |
| :-- | :-- | :-- |
| `DELTA_BASE_URL` | `https://cdn-ind.testnet.deltaex.org` | Where orders and private reads go. |
| `DELTA_PUBLIC_MARKET_URL` | `https://api.india.delta.exchange` | Fallback for public market data when the testnet is unreachable. |
| `DELTA_API_KEY`, `DELTA_API_SECRET` | none | Testnet API key. Without one, orders are simulated against the live book. |
| `DRY_RUN_MODE` | `false` | Start in dry run: live quotes, simulated orders. |

### Deploy

A `Dockerfile` and a `Procfile` are included, and the app listens on `$PORT`.

- **Any region** (Render, Railway, Fly.io). Public market endpoints need no key and fall back to Delta's public API. Set `DRY_RUN_MODE=true` so nothing depends on IP whitelisting.
- **Live testnet orders.** Delta API keys are tied to whitelisted IPs. Run on a host with a static Indian IP (for example AWS Lightsail or EC2 in `ap-south-1`), add that IP under API Keys in Delta, and set `DRY_RUN_MODE=false`.

## Connect TradingView

1. Copy the webhook URL from the sidebar. It is `https://<your-host>/webhook/tradingview`.
2. In a TradingView alert, turn on *Webhook URL* and paste it.
3. Set the message to plain JSON. Only `symbol` and `side` are required.

```json
{
  "symbol": "{{ticker}}",
  "side": "buy",
  "horizon": "4h",
  "urgency": "moderate"
}
```

`symbol` accepts `DELTAIN:BTCUSD.P`, `BTCUSD.P`, `BTCUSD` or `BTC`. `side` accepts `buy`, `sell`, `long` or `short`. `horizon` is one of `15m`, `1h`, `4h` or `1d`, and `urgency` is `low`, `moderate` or `breakout`. An optional `qty_hint` fixes the lot count.

## API

| Method | Path | What it does |
| :-- | :-- | :-- |
| `POST` | `/webhook/tradingview` | Route an alert and return its receipt. |
| `GET` | `/api/audit-log` | All receipts this session, newest first. |
| `POST` | `/api/audit-log/{trade_id}/approval` | Resolve a paused order: `approve_recommended`, `override_perpetual` or `reject`. |
| `POST` | `/api/audit-log/reset` | Clear the log and close simulated positions. On the testnet it also cancels demo orders and flattens demo positions. |
| `GET`, `POST` | `/api/config` | Read or replace your rules. |
| `GET` | `/api/live-market/{symbol}` | Spot, IV rank, and the scored perpetual, spreads and options. |
| `GET` | `/api/replay-benchmark?timeout_sec=6` | The out-of-sample replay for a given τ. |
| `GET` | `/api/replay-benchmark/curve?timeout_sec=6` | Cumulative savings in time order, cost histograms and percentiles for the same replay. |
| `GET` | `/api/forecast/{symbol}` | GARCH(1,1) volatility and 24-hour price cone, its coverage backtest, and the 4-hour direction model, from 30 days of Delta hourly candles. |
| `GET` | `/api/models/insights?category=perpetual` | The fill model's decision surface, holdout calibration and feature importances. |
| `GET` | `/api/health` | Delta connectivity, wallet, session positions and model metrics. |

Each receipt carries the outbound Delta v2 calls it made, with method, path, status and latency.

## Layout

```text
backend/
  main.py               FastAPI app, webhook pipeline, receipts
  pre_trade_gate.py     Stage 1: duplicate guard and margin floor
  structure_selector.py Stage 2: payoff and IV-regime scoring
  execution_router.py   Stage 3: fill model and maker/taker decision
  delta_client.py       Delta v2 REST client, signing, order lifecycle, fallbacks
  market_history.py     Candle download and cache
  train_router.py       Builds samples from real candles and trains the fill model
  replay_benchmark.py   Out-of-sample replay of the three policies, and its savings curve
  forecasting.py        GARCH(1,1) cone, EWMA, and the 4-hour direction model
  model_insights.py     Fill model decision surface, calibration and importances
  schemas.py            Request and response models
frontend/
  index.html            App shell
  static/styles.css     Design tokens and components
  static/charts.js      Dependency-free SVG charts: line, band, heatmap, histogram, donut, gauge
  static/app.js         Pages, receipt, command palette, shortcuts
docs/
  ARCHITECTURE.md       How the pipeline works, in depth
  DESIGN.md             The interface's design system
tests/
  test_acceptance.py    End-to-end scenarios against the API
```
