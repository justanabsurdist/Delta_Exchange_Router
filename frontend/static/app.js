/* Delta Execution Router — Institutional Dashboard Client */

const state = {
  config: null,
  auditLog: [],
  activeTradeId: null,
  benchmark: null,
  health: null,
};

function statusBadgeHtml(status) {
  const map = {
    FILLED: ["badge-teal", "FILLED"],
    FALLBACK_PERP: ["badge-slate", "FALLBACK_PERP"],
    TIMEOUT_TAKER: ["badge-orange", "TIMEOUT_TAKER"],
    BLOCKED: ["badge-orange", "BLOCKED"],
    PENDING_APPROVAL: ["badge-navy", "PENDING_APPROVAL"],
    REJECTED_BY_USER: ["badge-slate", "REJECTED_BY_USER"],
    DIRECT_PERP_MARKET: ["badge-orange", "DIRECT_PERP"],
  };
  const [cls, label] = map[status] || ["badge-slate", status];
  return `<span class="badge ${cls}">${label}</span>`;
}

function routeBadgeHtml(route) {
  if (route === "MAKER_PEG") return `<span class="badge badge-teal">MAKER_PEG</span>`;
  if (route === "TAKER" || route === "TIMEOUT_TAKER") return `<span class="badge badge-orange">${route}</span>`;
  if (route === "PENDING") return `<span class="badge badge-navy">AWAITING_HITL</span>`;
  return `<span class="badge badge-slate">${route}</span>`;
}

function fmtUsd(val) {
  if (val === null || val === undefined) return "Uncapped";
  return `$${Number(val).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function apiFetch(path, options = {}) {
  const resp = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${errText}`);
  }
  return resp.json();
}

/* 1. Health & Telemetry */
async function refreshHealth() {
  try {
    const h = await apiFetch("/api/health");
    state.health = h;
    const dot = document.getElementById("apiStatusDot");
    const txt = document.getElementById("apiStatusText");
    const spotEl = document.getElementById("btcSpotVal");
    const marginEl = document.getElementById("walletMarginVal");

    const d = h.delta_api || {};
    if (d.delta_api_reachable) {
      dot.className = "status-dot online";
      txt.textContent = h.dry_run_mode ? "Delta v2 Connected (Dry-Run Venue)" : "Delta Testnet v2 Live";
      spotEl.textContent = d.btc_spot_usd ? `$${Number(d.btc_spot_usd).toLocaleString()}` : "Live";
    } else {
      dot.className = "status-dot fallback";
      txt.textContent = "Offline Snapshot Fallback";
      spotEl.textContent = "$92,150";
    }

    if (h.dry_run_mode) {
      marginEl.textContent = "$1,136.00 (Sim)";
    } else if (d.wallet && d.wallet.available_margin_usd !== undefined) {
      marginEl.textContent = `$${Number(d.wallet.available_margin_usd).toFixed(2)} (Testnet)`;
    } else {
      marginEl.textContent = "Ready";
    }
  } catch (err) {
    console.error("Health check error:", err);
  }
}

/* 2. Config Sync */
function populateConfigForm(cfg) {
  state.config = cfg;
  const isRouter = cfg.routing_mode === "execution_router";
  document.getElementById("modeRouterBtn").classList.toggle("active", isRouter);
  document.getElementById("modeDirectBtn").classList.toggle("active", !isRouter);
  document.getElementById("modeHelpText").textContent = isRouter
    ? "Intercepts TradingView intent → Pre-Trade Gate → IV Structure Selector → Adaptive Maker/Taker Router."
    : "Legacy stateless mode: bypasses Models #1 & #2 and fires an immediate Perpetual market order.";

  document.getElementById("venueLiveBtn").classList.toggle("active", !cfg.dry_run_mode);
  document.getElementById("venueDryRunBtn").classList.toggle("active", Boolean(cfg.dry_run_mode));

  document.getElementById("maxRiskInput").value = cfg.max_risk_usd;
  document.getElementById("makerTimeoutInput").value = cfg.maker_timeout_sec;
  document.getElementById("minDepthInput").value = cfg.min_book_depth_usd;
  document.getElementById("minConfInput").value = cfg.min_confidence;
  document.getElementById("fallbackPolicySelect").value = cfg.fallback_policy;

  const allowed = new Set(cfg.allowed_instruments || []);
  document.getElementById("allowSpread").checked = allowed.has("native_spread");
  document.getElementById("allowOutright").checked = allowed.has("outright_option");
  document.getElementById("allowPerp").checked = allowed.has("perpetual");
}

function readConfigFromForm() {
  const isRouter = document.getElementById("modeRouterBtn").classList.contains("active");
  const isDryRun = document.getElementById("venueDryRunBtn").classList.contains("active");
  const allowed = [];
  if (document.getElementById("allowSpread").checked) allowed.push("native_spread");
  if (document.getElementById("allowOutright").checked) allowed.push("outright_option");
  if (document.getElementById("allowPerp").checked) allowed.push("perpetual");
  if (allowed.length === 0) allowed.push("perpetual");

  return {
    routing_mode: isRouter ? "execution_router" : "direct_perpetual",
    dry_run_mode: isDryRun,
    max_risk_usd: parseFloat(document.getElementById("maxRiskInput").value) || 200.0,
    maker_timeout_sec: parseFloat(document.getElementById("makerTimeoutInput").value) || 4.0,
    min_book_depth_usd: parseFloat(document.getElementById("minDepthInput").value) || 5000.0,
    min_confidence: parseFloat(document.getElementById("minConfInput").value) || 0.55,
    allowed_instruments: allowed,
    fallback_policy: document.getElementById("fallbackPolicySelect").value,
  };
}

async function saveConfig() {
  const badge = document.getElementById("configSaveBadge");
  badge.textContent = "Saving…";
  const payload = readConfigFromForm();
  const updated = await apiFetch("/api/config", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  populateConfigForm(updated);
  badge.textContent = "Saved ✓";
  setTimeout(() => {
    badge.textContent = "Active";
  }, 1400);
  await Promise.all([refreshHealth(), refreshBenchmark()]);
}

/* 3. Render Execution Audit Card & Feed */
function renderActiveAuditCard(card) {
  const emptyEl = document.getElementById("auditEmptyState");
  const contentEl = document.getElementById("auditCardContent");
  const metaEl = document.getElementById("activeCardMeta");

  if (!card) {
    emptyEl.classList.remove("hidden");
    contentEl.classList.add("hidden");
    metaEl.innerHTML = `<span>Awaiting TradingView webhook trigger…</span>`;
    return;
  }

  emptyEl.classList.add("hidden");
  contentEl.classList.remove("hidden");

  metaEl.innerHTML = `
    <strong>${card.trade_id}</strong>
    ${statusBadgeHtml(card.status)}
    <span>Latency: <strong>${card.latency_ms.toFixed(1)} ms</strong></span>
    ${card.iv_rank_pct !== null ? `<span>IV Rank: <strong>${card.iv_rank_pct.toFixed(0)}th pct</strong></span>` : ""}
    ${card.spot_price !== null ? `<span>Spot: <strong>$${Number(card.spot_price).toLocaleString()}</strong></span>` : ""}
  `;

  // Manual Approval HITL Banner
  const banner = document.getElementById("manualApprovalBanner");
  if (card.status === "PENDING_APPROVAL") {
    banner.classList.remove("hidden");
    document.getElementById("approvalBannerReason").textContent = card.selection_rationale;
  } else {
    banner.classList.add("hidden");
  }

  // KPI Strip
  const sig = card.incoming_signal;
  document.getElementById("kpiSignal").textContent = `${sig.side.toUpperCase()} ${sig.symbol}`;
  document.getElementById("kpiHorizonUrgency").textContent = `Horizon: ${sig.horizon} • Urgency: ${sig.urgency}`;

  const kpiContract = document.getElementById("kpiContract");
  if (card.status === "BLOCKED") {
    kpiContract.textContent = "NONE (BLOCKED)";
    kpiContract.className = "kpi-val mono highlight-orange";
    document.getElementById("kpiLotsRisk").textContent = "Halted before Model #1";
  } else {
    kpiContract.textContent = card.selected_contract || "—";
    kpiContract.className = "kpi-val mono highlight-teal";
    const maxLossTxt = card.max_loss_usd !== null ? `Max Loss: ${fmtUsd(card.max_loss_usd)}` : "Linear Perp Exposure";
    document.getElementById("kpiLotsRisk").textContent = `${card.lots} lots • ${maxLossTxt}`;
  }

  const ex = card.execution;
  document.getElementById("kpiRoute").innerHTML = routeBadgeHtml(ex.route);
  document.getElementById("kpiOrderVenue").textContent = ex.delta_order_id
    ? `${ex.delta_order_id} (${ex.fill_time_sec}s)`
    : ex.execution_venue;

  const kpiSav = document.getElementById("kpiSavings");
  if (card.status === "BLOCKED" || card.status === "PENDING_APPROVAL" || card.status === "REJECTED_BY_USER") {
    kpiSav.textContent = "0.0 bps";
    kpiSav.className = "kpi-val mono";
    document.getElementById("kpiCostCompare").textContent = "No order fees incurred";
  } else {
    const sign = ex.estimated_savings_bps >= 0 ? "+" : "";
    kpiSav.textContent = `${sign}${ex.estimated_savings_bps.toFixed(1)} bps saved`;
    kpiSav.className = `kpi-val mono ${ex.estimated_savings_bps > 0 ? "highlight-teal" : ""}`;
    document.getElementById("kpiCostCompare").textContent =
      `Router: ${ex.net_cost_bps.toFixed(1)} bps vs Mkt: ${ex.market_baseline_bps.toFixed(1)} bps`;
  }

  // 3-Stage Pipeline Table
  const pt = card.pre_trade_check;
  const stageRows = [
    `<tr>
      <td><strong>01 • Pre-Trade Gate</strong></td>
      <td class="mono">${pt.passed ? '<span class="badge badge-teal">APPROVED</span>' : '<span class="badge badge-orange">BLOCKED</span>'}</td>
      <td>${pt.reason}</td>
    </tr>`,
  ];

  if (card.status !== "BLOCKED") {
    stageRows.push(`<tr>
      <td><strong>02 • Structure Selector</strong></td>
      <td class="mono"><strong>${card.selected_contract}</strong> (${card.lots} lots)</td>
      <td>${card.selection_rationale}</td>
    </tr>`);

    const routeDetail =
      ex.route === "PENDING"
        ? "Held in Human-in-the-Loop queue"
        : `${ex.route} • ${ex.order_type_sent} @ ${ex.limit_or_fill_price ?? "mkt"}`;
    const quantExec =
      ex.route === "PENDING" || ex.route === "NONE"
        ? ex.notes
        : `P(fill | τ=${ex.timeout_sec}s) = ${(ex.estimated_fill_prob * 100).toFixed(0)}% • Est. Adv. Selection: ${ex.adverse_selection_bps.toFixed(1)} bps • L2 Spread: ${ex.spread_bps.toFixed(1)} bps • Imbalance: ${ex.book_imbalance >= 0 ? "+" : ""}${ex.book_imbalance.toFixed(2)}. ${ex.notes}`;

    stageRows.push(`<tr>
      <td><strong>03 • Fill Router</strong></td>
      <td class="mono">${routeDetail}</td>
      <td>${quantExec}</td>
    </tr>`);
  }

  document.getElementById("pipelineStagesTbody").innerHTML = stageRows.join("");

  // Candidates Scorecard Table
  const candSec = document.getElementById("candidatesSection");
  const candTbody = document.getElementById("candidatesTbody");
  if (!card.candidates_evaluated || card.candidates_evaluated.length === 0) {
    candSec.classList.add("hidden");
  } else {
    candSec.classList.remove("hidden");
    candTbody.innerHTML = card.candidates_evaluated
      .map((c) => {
        const decBadge =
          c.status === "SELECTED"
            ? `<span class="badge badge-teal">SELECTED</span>`
            : c.status === "FALLBACK"
            ? `<span class="badge badge-navy">FALLBACK</span>`
            : `<span class="badge badge-slate">REJECTED</span>`;
        const drag = (c.theta_drag_usd || 0) + (c.vega_drag_usd || 0);
        return `<tr>
          <td class="mono"><strong>${c.contract}</strong></td>
          <td class="mono">${c.contract_type}</td>
          <td class="mono"><strong>${c.score.toFixed(2)}</strong></td>
          <td class="mono">${c.lots}</td>
          <td class="mono">${fmtUsd(c.total_max_loss_usd)}</td>
          <td class="mono">${drag > 0 ? `-$${drag.toFixed(2)}` : "$0.00"}</td>
          <td class="mono">$${c.fee_gst_usd.toFixed(2)}</td>
          <td class="mono">$${Number(c.book_depth_usd).toLocaleString("en-US", { maximumFractionDigits: 0 })}</td>
          <td>${decBadge}</td>
          <td>${c.reason}</td>
        </tr>`;
      })
      .join("");
  }
}

function renderAuditHistory() {
  const tbody = document.getElementById("auditHistoryTbody");
  document.getElementById("auditCountLabel").textContent = `${state.auditLog.length} alert${state.auditLog.length === 1 ? "" : "s"}`;

  if (state.auditLog.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted-cell">No alerts logged yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.auditLog
    .map((c) => {
      const isSel = c.trade_id === state.activeTradeId ? "selected-row" : "";
      const timeOnly = (c.created_at || "").split("T")[1] || c.created_at;
      const sig = `${c.incoming_signal.side.toUpperCase()} ${c.incoming_signal.symbol} (${c.incoming_signal.horizon}/${c.incoming_signal.urgency})`;
      const modeShort = c.routing_mode === "direct_perpetual" ? "Direct Perp" : "Router";
      const netBps =
        c.status === "BLOCKED" || c.status === "PENDING_APPROVAL" || c.status === "REJECTED_BY_USER"
          ? "—"
          : `${c.execution.net_cost_bps.toFixed(1)} bps`;
      const savBps =
        c.status === "BLOCKED" || c.status === "PENDING_APPROVAL" || c.status === "REJECTED_BY_USER"
          ? "—"
          : `+${c.execution.estimated_savings_bps.toFixed(1)} bps`;

      return `<tr class="${isSel}" data-trade-id="${c.trade_id}">
        <td class="mono"><strong>${c.trade_id}</strong></td>
        <td class="mono">${timeOnly}</td>
        <td class="mono">${sig}</td>
        <td>${modeShort}</td>
        <td>${statusBadgeHtml(c.status)}</td>
        <td class="mono">${c.selected_contract || "—"}</td>
        <td>${routeBadgeHtml(c.execution.route)}</td>
        <td class="mono">${c.execution.delta_order_id || "—"}</td>
        <td class="mono">${netBps}</td>
        <td class="mono highlight-teal"><strong>${savBps}</strong></td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll("tr[data-trade-id]").forEach((row) => {
    row.addEventListener("click", () => {
      const tid = row.getAttribute("data-trade-id");
      state.activeTradeId = tid;
      const found = state.auditLog.find((x) => x.trade_id === tid);
      renderActiveAuditCard(found);
      renderAuditHistory();
    });
  });
}

async function refreshAuditLog() {
  const list = await apiFetch("/api/audit-log");
  state.auditLog = list;
  if (list.length > 0 && !state.activeTradeId) {
    state.activeTradeId = list[0].trade_id;
  }
  const active = list.find((x) => x.trade_id === state.activeTradeId) || list[0] || null;
  renderActiveAuditCard(active);
  renderAuditHistory();
}

/* 4. Replay Benchmark Chart */
async function refreshBenchmark() {
  const data = await apiFetch("/api/replay-benchmark");
  state.benchmark = data;

  const maxCost = Math.max(...data.policies.map((p) => p.total_net_cost_bps), 11.0);
  const chartEl = document.getElementById("benchmarkChartContainer");

  chartEl.innerHTML = data.policies
    .map((p) => {
      const isWinner = p.policy_id === "delta_execution_router";
      const wFee = (p.fees_and_gst_bps / maxCost) * 100;
      const wSlip = (p.spread_and_slippage_bps / maxCost) * 100;
      const wAdv = (p.missed_fill_and_adverse_bps / maxCost) * 100;

      return `<div class="bar-row">
        <div class="bar-label ${isWinner ? "router-winner" : ""}">${p.policy_name}</div>
        <div class="bar-track">
          <div class="bar-seg ${isWinner ? "router-fee" : "fee"}" style="width: ${wFee.toFixed(1)}%" title="Fees + 18% GST: ${p.fees_and_gst_bps} bps">
            ${p.fees_and_gst_bps >= 1.1 ? `${p.fees_and_gst_bps} bps` : ""}
          </div>
          <div class="bar-seg slip" style="width: ${wSlip.toFixed(1)}%" title="Spread & Slippage: ${p.spread_and_slippage_bps} bps">
            ${p.spread_and_slippage_bps >= 1.1 ? `${p.spread_and_slippage_bps} bps` : ""}
          </div>
          <div class="bar-seg adv" style="width: ${wAdv.toFixed(1)}%" title="Missed-Fill / Adverse Selection: ${p.missed_fill_and_adverse_bps} bps">
            ${p.missed_fill_and_adverse_bps >= 1.1 ? `${p.missed_fill_and_adverse_bps} bps` : ""}
          </div>
        </div>
        <div class="bar-total ${isWinner ? "highlight-teal" : ""}">${p.total_net_cost_bps.toFixed(2)} bps</div>
      </div>`;
    })
    .join("");

  document.getElementById("benchmarkTableBody").innerHTML = data.policies
    .map((p) => {
      const isWinner = p.policy_id === "delta_execution_router";
      const savTxt =
        p.savings_vs_market_pct > 0
          ? `<span class="badge badge-teal">-${p.savings_vs_market_pct.toFixed(1)}% cost</span>`
          : `<span class="badge badge-slate">Baseline</span>`;
      return `<tr>
        <td><strong>${p.policy_name}</strong></td>
        <td class="mono">${p.fees_and_gst_bps.toFixed(2)} bps</td>
        <td class="mono">${p.spread_and_slippage_bps.toFixed(2)} bps</td>
        <td class="mono">${p.missed_fill_and_adverse_bps.toFixed(2)} bps</td>
        <td class="mono"><strong class="${isWinner ? "highlight-teal" : ""}">${p.total_net_cost_bps.toFixed(2)} bps</strong></td>
        <td class="mono">${p.fill_rate_pct.toFixed(1)}%</td>
        <td class="mono">${p.maker_share_pct.toFixed(1)}%</td>
        <td>${savTxt}</td>
      </tr>`;
    })
    .join("");
}

/* 5. Webhook Triggers & Stage Scenarios */
async function fireWebhookPayload(payload, temporaryFallbackOverride = null) {
  const btns = document.querySelectorAll(".scenario-btn, #fireCustomWebhookBtn");
  btns.forEach((b) => (b.disabled = true));

  let prevPolicy = null;
  try {
    if (temporaryFallbackOverride && state.config && state.config.fallback_policy !== temporaryFallbackOverride) {
      prevPolicy = state.config.fallback_policy;
      await apiFetch("/api/config", {
        method: "POST",
        body: JSON.stringify({ ...state.config, fallback_policy: temporaryFallbackOverride }),
      });
    }

    const card = await apiFetch("/webhook/tradingview", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    if (prevPolicy !== null) {
      const restored = await apiFetch("/api/config", {
        method: "POST",
        body: JSON.stringify({ ...state.config, fallback_policy: prevPolicy }),
      });
      populateConfigForm(restored);
    }

    state.activeTradeId = card.trade_id;
    await Promise.all([refreshAuditLog(), refreshHealth()]);
  } catch (err) {
    alert(`Webhook Execution Error: ${err.message}`);
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

function updateCustomJsonPreview() {
  const payload = {
    symbol: document.getElementById("customSymbol").value,
    side: document.getElementById("customSide").value,
    horizon: document.getElementById("customHorizon").value,
    urgency: document.getElementById("customUrgency").value,
    qty_hint: null,
  };
  document.getElementById("webhookJsonPreview").textContent = JSON.stringify(payload, null, 2);
  return payload;
}

/* 6. Event Wiring */
document.addEventListener("DOMContentLoaded", async () => {
  const cfg = await apiFetch("/api/config");
  populateConfigForm(cfg);
  updateCustomJsonPreview();
  await Promise.all([refreshHealth(), refreshAuditLog(), refreshBenchmark()]);

  // Mode segmented toggle
  document.getElementById("modeRouterBtn").addEventListener("click", async () => {
    document.getElementById("modeRouterBtn").classList.add("active");
    document.getElementById("modeDirectBtn").classList.remove("active");
    await saveConfig();
  });
  document.getElementById("modeDirectBtn").addEventListener("click", async () => {
    document.getElementById("modeDirectBtn").classList.add("active");
    document.getElementById("modeRouterBtn").classList.remove("active");
    await saveConfig();
  });

  // Venue segmented toggle
  document.getElementById("venueLiveBtn").addEventListener("click", async () => {
    document.getElementById("venueLiveBtn").classList.add("active");
    document.getElementById("venueDryRunBtn").classList.remove("active");
    await saveConfig();
  });
  document.getElementById("venueDryRunBtn").addEventListener("click", async () => {
    document.getElementById("venueDryRunBtn").classList.add("active");
    document.getElementById("venueLiveBtn").classList.remove("active");
    await saveConfig();
  });

  document.getElementById("applyConfigBtn").addEventListener("click", saveConfig);
  document.getElementById("fallbackPolicySelect").addEventListener("change", saveConfig);

  // Reset Demo State
  document.getElementById("resetDemoBtn").addEventListener("click", async () => {
    const btn = document.getElementById("resetDemoBtn");
    btn.textContent = "Resetting…";
    btn.disabled = true;
    try {
      await apiFetch("/api/audit-log/reset", { method: "POST" });
      state.activeTradeId = null;
      await Promise.all([refreshAuditLog(), refreshHealth()]);
    } finally {
      btn.textContent = "↺ Reset Demo State";
      btn.disabled = false;
    }
  });

  // 5 Stage Demo Scenario Buttons
  document.querySelectorAll(".scenario-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sc = btn.getAttribute("data-scenario");
      if (sc === "1") {
        await fireWebhookPayload({
          symbol: "BTCUSD",
          side: "buy",
          horizon: "4h",
          urgency: "moderate",
          scenario_hint: "hero",
        });
      } else if (sc === "2") {
        await fireWebhookPayload({
          symbol: "BTCUSD",
          side: "buy",
          horizon: "4h",
          urgency: "moderate",
          scenario_hint: "desync",
        });
      } else if (sc === "3") {
        await fireWebhookPayload({
          symbol: "SOLUSD",
          side: "buy",
          horizon: "4h",
          urgency: "moderate",
          scenario_hint: "thin_liquidity",
        });
      } else if (sc === "4") {
        await fireWebhookPayload({
          symbol: "BTCUSD",
          side: "buy",
          horizon: "15m",
          urgency: "breakout",
          scenario_hint: "breakout",
        });
      } else if (sc === "5") {
        await fireWebhookPayload(
          {
            symbol: "ETHUSD",
            side: "buy",
            horizon: "4h",
            urgency: "moderate",
            scenario_hint: "manual_approval",
          },
          "manual_approval"
        );
      }
    });
  });

  // Custom JSON Webhook Form
  ["customSymbol", "customSide", "customHorizon", "customUrgency"].forEach((id) => {
    document.getElementById(id).addEventListener("change", updateCustomJsonPreview);
  });
  document.getElementById("fireCustomWebhookBtn").addEventListener("click", async () => {
    const payload = updateCustomJsonPreview();
    await fireWebhookPayload(payload);
  });

  // 1-Click Manual Approval Buttons
  document.getElementById("approveTradeBtn").addEventListener("click", async () => {
    if (!state.activeTradeId) return;
    const updated = await apiFetch(`/api/audit-log/${state.activeTradeId}/approval`, {
      method: "POST",
      body: JSON.stringify({ action: "approve" }),
    });
    state.activeTradeId = updated.trade_id;
    await Promise.all([refreshAuditLog(), refreshHealth()]);
  });

  document.getElementById("rejectTradeBtn").addEventListener("click", async () => {
    if (!state.activeTradeId) return;
    const updated = await apiFetch(`/api/audit-log/${state.activeTradeId}/approval`, {
      method: "POST",
      body: JSON.stringify({ action: "reject" }),
    });
    state.activeTradeId = updated.trade_id;
    await refreshAuditLog();
  });
});
