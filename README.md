# Delta Execution Router

**Team Lorem Ipsum** — Delta Exchange × Techfest IIT Bombay 2026–27 (*The Algo Trading Innovation Challenge* Finals)  
**Selected AlgoHub Scope:** **Trading Bot (TradingView Webhooks)** + **APIs**

Post-signal options structuring and microstructure-aware order routing for Delta Exchange AlgoHub. Intercepts TradingView directional alerts (`buy` / `sell`), reconciles live open positions & margin buffer, ranks Perpetuals vs. Native Vertical Spreads (`CS-`/`PS-`) vs. Outright Options (`C-`/`P-`) under live IV regimes, executes via a calibrated Maker/Taker Fill-Probability Router with strict timeout $\tau$, and writes an explainable **Execution Audit Card**.

---

## Quick Start (Single Server — Backend + Dashboard)

```bash
cd delta-execution-router
./.venv/bin/python -m backend.train_router
./.venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload
```

Open **http://localhost:8000** in your browser.

---

## Key Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/` | Institutional Single-Screen Dashboard UI |
| `POST` | `/webhook/tradingview` | TradingView JSON webhook alert ingestion (`Gate -> Structure -> Router -> Audit Card`) |
| `GET / POST` | `/api/config` | Read / update opt-in routing mode, risk cap, allowed structures, timeout $\tau$, venue |
| `GET` | `/api/audit-log` | Retrieve session Execution Audit Cards (newest first) |
| `POST` | `/api/audit-log/{trade_id}/approval` | Resolve 1-Click Manual Approval (`{"action": "approve" \| "reject"}`) |
| `POST` | `/api/audit-log/reset` | Reset audit log, clear session locks, and cancel/flatten Testnet demo orders |
| `GET` | `/api/replay-benchmark` | Out-of-sample Net Execution Cost comparison (500 alerts across 3 policies) |
| `GET` | `/api/health` | Live Delta Testnet `v2` connectivity, BTC spot, free margin, and ML router metrics |

---

## Example TradingView Webhook `curl`

```bash
curl -X POST http://localhost:8000/webhook/tradingview \
  -H "Content-Type: application/json" \
  -d '{
    "symbol": "BTCUSD",
    "side": "buy",
    "horizon": "4h",
    "urgency": "moderate"
  }'
```

---

## Running Automated Acceptance Tests

```bash
cd delta-execution-router
./.venv/bin/pytest -v
```
