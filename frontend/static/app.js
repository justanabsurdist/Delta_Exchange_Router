/* Delta Execution Router — AlgoHub Dark Terminal Client */

const state = {
  config: null,
  auditLog: [],
  activeTradeId: null,
  activeMarketSymbol: "BTCUSD",
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`HTTP ${res.status}: ${txt}`);
  }
  return res.json();
}

function badgeForStatus(status) {
  const map = {
    FILLED: ["badge-green", "FILLED"],
    PARTIAL_TAKER: ["badge-green", "PARTIAL → TAKER"],
    TIMEOUT_TAKER: ["badge-orange", "TIMEOUT → TAKER"],
    SKIPPED_NO_CHASE: ["badge-amber", "SKIPPED (NO-CHASE)"],
    FALLBACK_PERP: ["badge-amber", "FALLBACK PERP"],
    SUGGESTED: ["badge-amber", "SUGGESTED"],
    PENDING_APPROVAL: ["badge-amber", "AWAITING CONFIRM"],
    BLOCKED: ["badge-red", "BLOCKED (DESYNC)"],
    CANCELLED_BY_USER: ["badge-muted", "CANCELLED"],
  };
  const [cls, label] = map[status] || ["badge-muted", status];
  return `<span class="badge ${cls}">${label}</span>`;
}

function badgeForRoute(route) {
  if (route === "MAKER_PEG") return `<span class="badge badge-green">MAKER PEG</span>`;
  if (route === "TAKER") return `<span class="badge badge-orange">TAKER</span>`;
  if (route === "PARTIAL_TAKER") return `<span class="badge badge-green">MAKER + TAKER</span>`;
  if (route === "TIMEOUT_TAKER") return `<span class="badge badge-orange">TIMEOUT TAKER</span>`;
  if (route === "SKIPPED_NO_CHASE") return `<span class="badge badge-amber">CANCELLED (NO-CHASE)</span>`;
  if (route === "PENDING") return `<span class="badge badge-amber">PENDING</span>`;
  return `<span class="badge badge-muted">${route}</span>`;
}

function fmtUsd(val) {
  if (val === null || val === undefined) return "Uncapped";
  return `$${Number(val).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtOrdinal(n) {
  const num = Math.round(Number(n));
  const mod100 = num % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${num}th`;
  const mod10 = num % 10;
  if (mod10 === 1) return `${num}st`;
  if (mod10 === 2) return `${num}nd`;
  if (mod10 === 3) return `${num}rd`;
  return `${num}th`;
}

/* ========================================================================= */
/* NAVIGATION TABS                                                           */
/* ========================================================================= */
function switchTab(tabName) {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    const active = btn.getAttribute("data-tab") === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab-view").forEach((view) => {
    view.classList.toggle("active", view.id === `tab-${tabName}`);
  });
  if (tabName === "market") {
    refreshLiveMarket(state.activeMarketSymbol);
    refreshBenchmark();
  }
}

/* ========================================================================= */
/* HEALTH & TELEMETRY                                                        */
/* ========================================================================= */
async function refreshHealth() {
  try {
    const h = await api("/api/health");
    const d = h.delta_api || {};
    const dot = document.getElementById("apiDot");
    const lbl = document.getElementById("apiLabel");
    const spot = document.getElementById("hdrBtcSpot");
    const margin = document.getElementById("hdrFreeMargin");
    const envBadge = document.getElementById("envBadge");

    const telBox = document.querySelector(".live-telemetry");
    if (d.delta_api_reachable) {
      dot.className = "dot online";
      lbl.textContent = h.dry_run_mode ? "Delta v2 · Dry-Run" : "Testnet Live";
      spot.textContent = d.btc_spot_usd ? `$${Number(d.btc_spot_usd).toLocaleString()}` : "Live";
      telBox.title = (d.wallet && d.wallet.auth_warning) ? d.wallet.auth_warning : "Connected to Delta Exchange v2 REST API";
    } else {
      dot.className = "dot fallback";
      lbl.textContent = "Offline Cache";
      spot.textContent = "$45,500";
      telBox.title = "Offline snapshot fallback active";
    }

    envBadge.textContent = h.dry_run_mode ? "DRY-RUN" : "TESTNET";

    if (h.dry_run_mode) {
      margin.textContent = "$1,136.00";
    } else if (d.wallet && d.wallet.available_margin_usd !== undefined) {
      margin.textContent = `$${Number(d.wallet.available_margin_usd).toFixed(2)}`;
    } else {
      margin.textContent = "—";
    }
  } catch (err) {
    console.error("Health error:", err);
  }
}

/* ========================================================================= */
/* MANDATE CONFIG (3 LEVELS OF CONTROL)                                      */
/* ========================================================================= */
function populateConfig(cfg) {
  state.config = cfg;
  const isRouter = cfg.routing_mode === "execution_router";
  document.getElementById("modeRouterBtn").classList.toggle("active", isRouter);
  document.getElementById("modeDirectBtn").classList.toggle("active", !isRouter);
  document.getElementById("routingModeHint").textContent = isRouter
    ? "Structures options/spreads under live IV and routes Maker/Taker within your risk cap."
    : "Legacy TradingView webhook mode: bypasses Hero Model #1 and sends a direct Perpetual market order.";

  document.getElementById("maxRiskInput").value = cfg.max_risk_usd;
  document.getElementById("minDepthInput").value = cfg.min_book_depth_usd;
  document.getElementById("timeoutSecInput").value = cfg.maker_timeout_sec;
  document.getElementById("maxSlippageInput").value = cfg.max_slippage_bps;
  document.getElementById("timeoutActionSelect").value = cfg.timeout_action;

  const allowed = new Set(cfg.allowed_instruments || []);
  document.querySelectorAll("#allowedInstrumentsGroup .chip-toggle").forEach((btn) => {
    btn.classList.toggle("active", allowed.has(btn.getAttribute("data-inst")));
  });

  const isSuggest = cfg.approval_mode === "suggest_first";
  document.getElementById("autonomyAutoBtn").classList.toggle("active", !isSuggest);
  document.getElementById("autonomySuggestBtn").classList.toggle("active", isSuggest);

  document.getElementById("venueLiveBtn").classList.toggle("active", !cfg.dry_run_mode);
  document.getElementById("venueDryRunBtn").classList.toggle("active", Boolean(cfg.dry_run_mode));
}

function readConfig() {
  const allowed = [];
  document.querySelectorAll("#allowedInstrumentsGroup .chip-toggle.active").forEach((btn) => {
    allowed.push(btn.getAttribute("data-inst"));
  });
  if (allowed.length === 0) allowed.push("perpetual");

  return {
    routing_mode: document.getElementById("modeRouterBtn").classList.contains("active")
      ? "execution_router"
      : "direct_perpetual",
    max_risk_usd: parseFloat(document.getElementById("maxRiskInput").value) || 200.0,
    min_book_depth_usd: parseFloat(document.getElementById("minDepthInput").value) || 5000.0,
    min_confidence: state.config ? state.config.min_confidence : 0.55,
    allowed_instruments: allowed,
    maker_timeout_sec: parseFloat(document.getElementById("timeoutSecInput").value) || 6.0,
    timeout_action: document.getElementById("timeoutActionSelect").value,
    max_slippage_bps: parseFloat(document.getElementById("maxSlippageInput").value) || 25.0,
    approval_mode: document.getElementById("autonomySuggestBtn").classList.contains("active")
      ? "suggest_first"
      : "auto",
    fallback_policy: state.config ? state.config.fallback_policy : "perpetual",
    dry_run_mode: document.getElementById("venueDryRunBtn").classList.contains("active"),
  };
}

async function saveConfig() {
  const pill = document.getElementById("saveStatus");
  pill.textContent = "Saving…";
  const updated = await api("/api/config", {
    method: "POST",
    body: JSON.stringify(readConfig()),
  });
  populateConfig(updated);
  pill.textContent = "Saved";
  await refreshHealth();
}

/* ========================================================================= */
/* EXECUTION AUDIT RECEIPT RENDERING                                         */
/* ========================================================================= */
function renderReceipt(card) {
  const emptyEl = document.getElementById("receiptEmpty");
  const bodyEl = document.getElementById("receiptBody");

  if (!card) {
    emptyEl.classList.remove("hidden");
    bodyEl.classList.add("hidden");
    return;
  }

  emptyEl.classList.add("hidden");
  bodyEl.classList.remove("hidden");

  document.getElementById("recTradeId").textContent = card.trade_id;
  document.getElementById("recStatusBadge").innerHTML = badgeForStatus(card.status);
  const sig = card.incoming_signal;
  document.getElementById("recSignalText").textContent = `${sig.side.toUpperCase()} ${sig.symbol} · ${sig.horizon} · ${sig.urgency}`;
  document.getElementById("recOrderId").textContent = card.execution.delta_order_id || "—";
  document.getElementById("recLatency").textContent = `${card.latency_ms.toFixed(0)} ms`;

  // Update visual 3-stage pipeline stepper
  const p1 = document.getElementById("pNode1");
  const p2 = document.getElementById("pNode2");
  const p3 = document.getElementById("pNode3");
  if (card.status === "BLOCKED") {
    p1.className = "pnode fail";
    p1.textContent = "01 Gate · Blocked";
    p2.className = "pnode";
    p2.textContent = "02 Structure · Skipped";
    p3.className = "pnode";
    p3.textContent = "03 Execution · Halted";
  } else if (card.status === "SUGGESTED" || card.status === "PENDING_APPROVAL") {
    p1.className = "pnode pass";
    p1.textContent = "01 Gate · Passed";
    p2.className = "pnode warn";
    p2.textContent = "02 Structure · Awaiting Confirm";
    p3.className = "pnode";
    p3.textContent = "03 Execution · Paused";
  } else if (card.status === "CANCELLED_BY_USER" || card.status === "SKIPPED_NO_CHASE") {
    p1.className = "pnode pass";
    p1.textContent = "01 Gate · Passed";
    p2.className = "pnode pass";
    p2.textContent = "02 Structure · Selected";
    p3.className = "pnode warn";
    p3.textContent = card.status === "SKIPPED_NO_CHASE" ? "03 Execution · No-Chase Cancel" : "03 Execution · Cancelled";
  } else {
    p1.className = "pnode pass";
    p1.textContent = "01 Gate · Passed";
    p2.className = card.status === "FALLBACK_PERP" ? "pnode warn" : "pnode pass";
    p2.textContent = card.status === "FALLBACK_PERP" ? "02 Structure · Perp Fallback" : "02 Structure · Selected";
    p3.className = "pnode pass";
    p3.textContent = `03 Execution · ${card.execution.route}`;
  }

  // Suggest-First / Confirmation Banner
  const banner = document.getElementById("confirmBanner");
  if (card.status === "SUGGESTED" || card.status === "PENDING_APPROVAL") {
    banner.classList.remove("hidden");
    document.getElementById("confirmReasonText").textContent = card.selection_rationale;
    const isPerpAlready = card.selected_type === "perpetual";
    document.getElementById("btnOverridePerp").classList.toggle("hidden", isPerpAlready);
  } else {
    banner.classList.add("hidden");
  }

  // Step 1: Pre-Trade Account Check
  const pt = card.pre_trade_check;
  document.getElementById("step1Badge").innerHTML = pt.passed
    ? `<span class="badge badge-green">PASSED</span>`
    : `<span class="badge badge-red">BLOCKED</span>`;
  document.getElementById("step1Reason").textContent = pt.reason;
  document.getElementById("step1Meta").innerHTML = `
    <span>Open Exposure: <strong>${pt.open_position_size}</strong></span>
    <span>Free Margin: <strong>$${pt.available_margin_usd.toFixed(2)}</strong></span>
    <span>Buffer: <strong>${pt.margin_buffer_pct.toFixed(1)}%</strong></span>
    <span>Source: <strong>${pt.data_source}</strong></span>
  `;

  // Step 2: Structure Selection
  const step2Box = document.getElementById("step2Box");
  const step3Box = document.getElementById("step3Box");
  if (card.status === "BLOCKED") {
    step2Box.classList.add("hidden");
    step3Box.classList.add("hidden");
  } else {
    step2Box.classList.remove("hidden");
    step3Box.classList.remove("hidden");

    document.getElementById("step2Contract").textContent = `${card.selected_contract || "—"} (${card.lots} lots)`;
    document.getElementById("step2Rationale").textContent = card.selection_rationale;

    const metaBits = [
      `<span>Max Loss: <strong>${fmtUsd(card.max_loss_usd)}</strong></span>`,
    ];
    if (card.iv_rank_pct !== null) {
      metaBits.push(`<span>IV Rank: <strong>${fmtOrdinal(card.iv_rank_pct)} pct</strong></span>`);
    }
    if (card.atm_iv_pct !== null) {
      metaBits.push(`<span>ATM IV: <strong>${card.atm_iv_pct.toFixed(1)}%</strong></span>`);
    }
    if (card.realized_vol_pct !== null) {
      metaBits.push(`<span>24h RV: <strong>${card.realized_vol_pct.toFixed(1)}%</strong></span>`);
    }
    if (card.vega_reduction_pct !== null) {
      metaBits.push(`<span>Vega Cut: <strong class="green-text">-${card.vega_reduction_pct.toFixed(0)}%</strong></span>`);
    }
    document.getElementById("step2Meta").innerHTML = metaBits.join("");

    const rejected = (card.candidates_evaluated || []).filter((c) => c.status === "REJECTED");
    const rejEl = document.getElementById("step2Rejected");
    if (rejected.length === 0) {
      rejEl.classList.add("hidden");
    } else {
      rejEl.classList.remove("hidden");
      rejEl.innerHTML = rejected
        .map((c) => `<li>✕ Rejected <strong>${c.contract}</strong> — ${c.reason}</li>`)
        .join("");
    }

    // Step 3: Execution & τ Lifecycle
    const ex = card.execution;
    document.getElementById("step3RouteBadge").innerHTML = badgeForRoute(ex.route);

    const savCls = ex.estimated_savings_bps > 0 ? "green-text" : "";
    document.getElementById("step3Kpis").innerHTML = `
      <span>P(fill | τ=${ex.timeout_sec}s): <strong>${(ex.estimated_fill_prob * 100).toFixed(0)}%</strong></span>
      <span>L2 Spread: <strong>${ex.spread_bps.toFixed(1)} bps</strong></span>
      <span>Imbalance: <strong>${ex.book_imbalance >= 0 ? "+" : ""}${ex.book_imbalance.toFixed(2)}</strong></span>
      <span>Net Cost: <strong>${ex.net_cost_bps.toFixed(1)} bps</strong></span>
      <span>Savings: <strong class="${savCls}">${ex.estimated_savings_bps >= 0 ? "+" : ""}${ex.estimated_savings_bps.toFixed(1)} bps</strong></span>
    `;

    const steps = ex.lifecycle_steps && ex.lifecycle_steps.length > 0 ? ex.lifecycle_steps : [ex.notes || "Order processed."];
    document.getElementById("step3Lifecycle").innerHTML = steps.map((s) => `<li>${s}</li>`).join("");
  }

  // Collapsed Accordion: Scorecard + Real Delta v2 API Trace
  const traces = card.api_trace || [];
  document.getElementById("apiTraceCountLabel").textContent = `${traces.length} live API call${traces.length === 1 ? "" : "s"}`;

  const cands = card.candidates_evaluated || [];
  document.getElementById("scorecardHeading").classList.toggle("hidden", cands.length === 0);
  document.getElementById("scorecardWrap").classList.toggle("hidden", cands.length === 0);
  document.getElementById("scorecardTbody").innerHTML = cands
    .map((c) => {
      const drag = (c.theta_drag_usd || 0) + (c.vega_drag_usd || 0);
      const decCls = c.status === "SELECTED" ? "badge-green" : c.status === "FALLBACK" ? "badge-amber" : "badge-muted";
      return `<tr>
        <td><strong>${c.contract}</strong></td>
        <td>${c.contract_type}</td>
        <td>${c.score.toFixed(2)}</td>
        <td>${c.lots}</td>
        <td>${fmtUsd(c.total_max_loss_usd)}</td>
        <td>${drag > 0 ? `-$${drag.toFixed(2)}` : "$0.00"}</td>
        <td>$${Number(c.book_depth_usd).toLocaleString("en-US", { maximumFractionDigits: 0 })}</td>
        <td><span class="badge ${decCls}">${c.status}</span></td>
      </tr>`;
    })
    .join("");

  document.getElementById("apiTraceTbody").innerHTML =
    traces.length === 0
      ? `<tr><td colspan="5" class="empty-cell">Dry-Run / offline cache mode — zero live HTTP calls recorded.</td></tr>`
      : traces
          .map((t) => {
            const stCls = t.status_code >= 200 && t.status_code < 300 ? "green-text" : "red-text";
            return `<tr>
              <td><strong>${t.method}</strong></td>
              <td>${t.path}</td>
              <td class="${stCls}"><strong>${t.status_code}</strong></td>
              <td>${t.latency_ms.toFixed(0)} ms</td>
              <td>${t.summary}</td>
            </tr>`;
          })
          .join("");
}

/* ========================================================================= */
/* TAB 2: AUDIT LOG                                                          */
/* ========================================================================= */
function renderAuditLog() {
  const count = state.auditLog.length;
  document.getElementById("navLogCount").textContent = count;
  document.getElementById("auditSummaryLabel").textContent = `${count} alert${count === 1 ? "" : "s"} processed`;

  const tbody = document.getElementById("auditLogTbody");
  if (count === 0) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">No webhook alerts recorded yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.auditLog
    .map((c) => {
      const tShort = (c.created_at || "").split("T")[1] || c.created_at;
      const sig = `${c.incoming_signal.side.toUpperCase()} ${c.incoming_signal.symbol} (${c.incoming_signal.horizon}/${c.incoming_signal.urgency})`;
      const contractTxt = c.selected_contract ? `${c.selected_contract} (${c.lots})` : "—";
      const hideCost = ["BLOCKED", "SUGGESTED", "PENDING_APPROVAL", "CANCELLED_BY_USER", "SKIPPED_NO_CHASE"].includes(c.status);
      return `<tr data-id="${c.trade_id}">
        <td><strong>${c.trade_id}</strong></td>
        <td>${tShort}</td>
        <td>${sig}</td>
        <td>${badgeForStatus(c.status)}</td>
        <td>${contractTxt}</td>
        <td>${c.selected_contract ? fmtUsd(c.max_loss_usd) : "—"}</td>
        <td>${badgeForRoute(c.execution.route)}</td>
        <td>${c.execution.delta_order_id || "—"}</td>
        <td>${hideCost ? "—" : `${c.execution.net_cost_bps.toFixed(1)} bps`}</td>
        <td class="green-text">${hideCost ? "—" : `+${c.execution.estimated_savings_bps.toFixed(1)} bps`}</td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll("tr[data-id]").forEach((row) => {
    row.addEventListener("click", () => {
      const id = row.getAttribute("data-id");
      state.activeTradeId = id;
      const found = state.auditLog.find((x) => x.trade_id === id);
      renderReceipt(found);
      switchTab("terminal");
    });
  });
}

async function refreshAuditLog() {
  const list = await api("/api/audit-log");
  state.auditLog = list;
  const active = list.find((x) => x.trade_id === state.activeTradeId) || list[0] || null;
  if (active) state.activeTradeId = active.trade_id;
  renderReceipt(active);
  renderAuditLog();
}

/* ========================================================================= */
/* TAB 3: LIVE MARKET & REAL-CANDLE BENCHMARK                                */
/* ========================================================================= */
async function refreshLiveMarket(symbol) {
  state.activeMarketSymbol = symbol;
  document.querySelectorAll("#marketSymbolSwitch .seg-opt").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-mkt") === symbol);
  });

  const tbody = document.getElementById("liveMarketTbody");
  tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">Querying live Delta Exchange v2 tickers &amp; L2 orderbooks…</td></tr>`;

  try {
    const m = await api(`/api/live-market/${symbol}`);
    document.getElementById("mktSpot").textContent = `$${Number(m.spot_price).toLocaleString()}`;
    document.getElementById("mktAtmIv").textContent = `${m.atm_iv_pct.toFixed(1)}%`;
    document.getElementById("mktRv").textContent = `${m.realized_vol_pct.toFixed(1)}%`;
    document.getElementById("mktIvRank").textContent = `${fmtOrdinal(m.iv_rank_pct)} pct`;
    document.getElementById("mktSource").textContent = m.data_source;

    const rows = [m.perpetual, ...(m.spreads || []), ...(m.outrights || [])];
    tbody.innerHTML = rows
      .map((r) => `<tr>
        <td><strong>${r.symbol}</strong></td>
        <td>${r.category}</td>
        <td>${r.best_bid} / ${r.best_ask}</td>
        <td>${r.spread_bps.toFixed(2)}</td>
        <td>$${Number(r.book_depth_usd).toLocaleString("en-US", { maximumFractionDigits: 0 })}</td>
        <td>${r.iv_pct !== null ? `${r.iv_pct.toFixed(1)}%` : "—"}</td>
        <td>${Number(r.delta).toFixed(2)}</td>
        <td>${Number(r.theta_daily).toFixed(1)}</td>
        <td>${Number(r.vega).toFixed(1)}</td>
      </tr>`)
      .join("");
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">Error loading live market: ${err.message}</td></tr>`;
  }
}

async function refreshBenchmark() {
  const b = await api("/api/replay-benchmark");
  document.getElementById("benchSubtitle").textContent = `${b.dataset_source} (N = ${b.sample_size} directional alerts).`;
  document.getElementById("benchDateRange").textContent = b.date_range_utc;

  const maxTotal = Math.max(...b.policies.map((p) => p.total_net_cost_bps), 9.0);
  document.getElementById("benchmarkBars").innerHTML = b.policies
    .map((p) => {
      const isWin = p.policy_id === "delta_execution_router";
      const wFee = (p.fees_and_gst_bps / maxTotal) * 100;
      const wSlip = (p.spread_and_slippage_bps / maxTotal) * 100;
      const wAdv = (p.missed_fill_and_adverse_bps / maxTotal) * 100;
      return `<div class="bar-row">
        <div class="bar-name ${isWin ? "winner" : ""}">${p.policy_name}</div>
        <div class="bar-track">
          <div class="bar-seg ${isWin ? "fee-win" : "fee"}" style="width:${wFee.toFixed(1)}%">${p.fees_and_gst_bps >= 1.0 ? p.fees_and_gst_bps.toFixed(2) : ""}</div>
          <div class="bar-seg slip" style="width:${wSlip.toFixed(1)}%">${p.spread_and_slippage_bps >= 1.0 ? p.spread_and_slippage_bps.toFixed(2) : ""}</div>
          <div class="bar-seg adv" style="width:${wAdv.toFixed(1)}%">${p.missed_fill_and_adverse_bps >= 1.0 ? p.missed_fill_and_adverse_bps.toFixed(2) : ""}</div>
        </div>
        <div class="bar-total ${isWin ? "green-text" : ""}">${p.total_net_cost_bps.toFixed(2)} bps</div>
      </div>`;
    })
    .join("");

  document.getElementById("benchmarkTbody").innerHTML = b.policies
    .map((p) => {
      const isWin = p.policy_id === "delta_execution_router";
      const sav = p.savings_vs_market_pct > 0
        ? `<span class="badge badge-green">-${p.savings_vs_market_pct.toFixed(1)}%</span>`
        : p.savings_vs_market_pct < 0
        ? `<span class="badge badge-red">+${Math.abs(p.savings_vs_market_pct).toFixed(1)}%</span>`
        : `<span class="badge badge-muted">Baseline</span>`;
      return `<tr>
        <td><strong>${p.policy_name}</strong></td>
        <td>${p.fees_and_gst_bps.toFixed(2)} bps</td>
        <td>${p.spread_and_slippage_bps.toFixed(2)} bps</td>
        <td>${p.missed_fill_and_adverse_bps.toFixed(2)} bps</td>
        <td><strong class="${isWin ? "green-text" : ""}">${p.total_net_cost_bps.toFixed(2)} bps</strong></td>
        <td>${p.fill_rate_pct.toFixed(1)}%</td>
        <td>${p.maker_share_pct.toFixed(1)}%</td>
        <td>${sav}</td>
      </tr>`;
    })
    .join("");

  if (b.exchange_impact) {
    const imp = b.exchange_impact;
    document.getElementById("impactHeadline").textContent = imp.headline;
    document.getElementById("impOptionsUnlock").textContent = `${imp.options_flow_unlocked_pct.toFixed(0)}%`;
    document.getElementById("impCostCut").textContent = `-${imp.trader_cost_reduction_pct.toFixed(1)}%`;
    document.getElementById("impMakerShare").textContent = `${imp.maker_liquidity_share_pct.toFixed(1)}%`;
    document.getElementById("impMarginSaved").textContent = `${imp.roundtrip_margin_saved_100x_pct.toFixed(1)}%`;
  }
}

/* ========================================================================= */
/* WEBHOOK SENDER & EVENT BINDING                                            */
/* ========================================================================= */
function currentWebhookPayload() {
  const rawQty = document.getElementById("sigQtyHint").value.trim();
  const parsedQty = rawQty ? parseInt(rawQty, 10) : null;
  const payload = {
    symbol: document.getElementById("sigSymbol").value,
    side: document.getElementById("sigSide").value,
    horizon: document.getElementById("sigHorizon").value,
    urgency: document.getElementById("sigUrgency").value,
  };
  if (parsedQty && parsedQty > 0) {
    payload.qty_hint = parsedQty;
  }
  document.getElementById("rawPayloadPreview").textContent = JSON.stringify(payload, null, 2);
  return payload;
}

async function sendCurrentWebhook() {
  const btn = document.getElementById("fireWebhookBtn");
  btn.disabled = true;
  btn.textContent = "Routing…";
  try {
    const card = await api("/webhook/tradingview", {
      method: "POST",
      body: JSON.stringify(currentWebhookPayload()),
    });
    state.activeTradeId = card.trade_id;
    await Promise.all([refreshAuditLog(), refreshHealth()]);
  } catch (err) {
    alert(`Webhook error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Send Alert";
  }
}

async function resolveConfirmation(action) {
  if (!state.activeTradeId) return;
  const btns = document.querySelectorAll(".confirm-btns button");
  btns.forEach((b) => (b.disabled = true));
  try {
    const updated = await api(`/api/audit-log/${state.activeTradeId}/approval`, {
      method: "POST",
      body: JSON.stringify({ action }),
    });
    state.activeTradeId = updated.trade_id;
    await Promise.all([refreshAuditLog(), refreshHealth()]);
  } catch (err) {
    alert(`Confirmation error: ${err.message}`);
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  // Tab navigation
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.getAttribute("data-tab")));
  });

  // Load initial config & state
  const cfg = await api("/api/config");
  populateConfig(cfg);
  currentWebhookPayload();
  await Promise.all([refreshHealth(), refreshAuditLog()]);

  // Mandate segmented controls
  document.getElementById("modeRouterBtn").addEventListener("click", () => {
    document.getElementById("modeRouterBtn").classList.add("active");
    document.getElementById("modeDirectBtn").classList.remove("active");
    saveConfig();
  });
  document.getElementById("modeDirectBtn").addEventListener("click", () => {
    document.getElementById("modeDirectBtn").classList.add("active");
    document.getElementById("modeRouterBtn").classList.remove("active");
    saveConfig();
  });

  document.getElementById("autonomyAutoBtn").addEventListener("click", () => {
    document.getElementById("autonomyAutoBtn").classList.add("active");
    document.getElementById("autonomySuggestBtn").classList.remove("active");
    saveConfig();
  });
  document.getElementById("autonomySuggestBtn").addEventListener("click", () => {
    document.getElementById("autonomySuggestBtn").classList.add("active");
    document.getElementById("autonomyAutoBtn").classList.remove("active");
    saveConfig();
  });

  document.getElementById("venueLiveBtn").addEventListener("click", () => {
    document.getElementById("venueLiveBtn").classList.add("active");
    document.getElementById("venueDryRunBtn").classList.remove("active");
    saveConfig();
  });
  document.getElementById("venueDryRunBtn").addEventListener("click", () => {
    document.getElementById("venueDryRunBtn").classList.add("active");
    document.getElementById("venueLiveBtn").classList.remove("active");
    saveConfig();
  });

  // Allowed instruments toggle chips
  document.querySelectorAll("#allowedInstrumentsGroup .chip-toggle").forEach((chip) => {
    chip.addEventListener("click", () => {
      const activeCount = document.querySelectorAll("#allowedInstrumentsGroup .chip-toggle.active").length;
      if (chip.classList.contains("active") && activeCount <= 1) return;
      chip.classList.toggle("active");
      saveConfig();
    });
  });

  // Numeric & select guardrail inputs auto-save on change
  ["maxRiskInput", "minDepthInput", "timeoutSecInput", "maxSlippageInput", "timeoutActionSelect"].forEach((id) => {
    document.getElementById(id).addEventListener("change", saveConfig);
  });

  // Quick-fill signal presets (pure standard TradingView fields — zero hidden hints)
  document.querySelectorAll(".preset-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll(".preset-pill").forEach((x) => x.classList.remove("active"));
      pill.classList.add("active");
      const p = pill.getAttribute("data-preset");
      document.getElementById("sigQtyHint").value = "";
      if (p === "btc_bull" || p === "btc_dup") {
        document.getElementById("sigSymbol").value = "BTCUSD";
        document.getElementById("sigSide").value = "buy";
        document.getElementById("sigHorizon").value = "4h";
        document.getElementById("sigUrgency").value = "moderate";
      } else if (p === "sol_thin") {
        document.getElementById("sigSymbol").value = "SOLUSD";
        document.getElementById("sigSide").value = "buy";
        document.getElementById("sigHorizon").value = "4h";
        document.getElementById("sigUrgency").value = "moderate";
      } else if (p === "btc_breakout") {
        document.getElementById("sigSymbol").value = "BTCUSD";
        document.getElementById("sigSide").value = "buy";
        document.getElementById("sigHorizon").value = "15m";
        document.getElementById("sigUrgency").value = "breakout";
      }
      currentWebhookPayload();
    });
  });

  ["sigSymbol", "sigSide", "sigHorizon", "sigUrgency", "sigQtyHint"].forEach((id) => {
    document.getElementById(id).addEventListener("input", currentWebhookPayload);
    document.getElementById(id).addEventListener("change", currentWebhookPayload);
  });

  document.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      sendCurrentWebhook();
    }
  });

  document.getElementById("fireWebhookBtn").addEventListener("click", sendCurrentWebhook);

  // Suggest-first / approval buttons
  document.getElementById("btnConfirmRec").addEventListener("click", () => resolveConfirmation("approve_recommended"));
  document.getElementById("btnOverridePerp").addEventListener("click", () => resolveConfirmation("override_perpetual"));
  document.getElementById("btnDismissTrade").addEventListener("click", () => resolveConfirmation("reject"));

  // Market symbol switcher (Tab 3)
  document.querySelectorAll("#marketSymbolSwitch .seg-opt").forEach((btn) => {
    btn.addEventListener("click", () => refreshLiveMarket(btn.getAttribute("data-mkt")));
  });

  // Reset account button
  document.getElementById("resetAccountBtn").addEventListener("click", async () => {
    const btn = document.getElementById("resetAccountBtn");
    btn.disabled = true;
    btn.textContent = "Resetting…";
    try {
      await api("/api/audit-log/reset", { method: "POST" });
      state.activeTradeId = null;
      await Promise.all([refreshAuditLog(), refreshHealth()]);
    } finally {
      btn.disabled = false;
      btn.textContent = "Reset Account";
    }
  });
});
