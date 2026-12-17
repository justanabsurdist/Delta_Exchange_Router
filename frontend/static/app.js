/*
 * Execution Router: web client.
 *
 * No framework and no build step. Four pages (route, orders, markets, proof) share one state object,
 * render from it with small template functions, and talk to the FastAPI backend in backend/main.py.
 */
"use strict";

/* ========================================================================== Helpers */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function icon(name, cls = "") {
  return `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

const nf = (dp) => new Intl.NumberFormat("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
const NF0 = nf(0);
const NF1 = nf(1);
const NF2 = nf(2);

function usd(v, dp = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
  const n = Number(v);
  return `${n < 0 ? "−" : ""}$${(dp === 0 ? NF0 : dp === 1 ? NF1 : NF2).format(Math.abs(n))}`;
}

function bps(v, dp = 1) {
  if (v === null || v === undefined) return "—";
  return `${Number(v).toFixed(dp)}`;
}

function pct(v, dp = 1) {
  if (v === null || v === undefined) return "—";
  return `${Number(v).toFixed(dp)}%`;
}

function signed(v, dp = 1) {
  const n = Number(v);
  if (Math.abs(n) < 0.05 && dp === 1) return (0).toFixed(dp);
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(dp)}`;
}

function ordinal(v) {
  const n = Math.round(Number(v));
  const m100 = n % 100;
  if (m100 >= 11 && m100 <= 13) return `${n}th`;
  return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
}

function price(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  const dp = a >= 1000 ? 1 : a >= 10 ? 2 : a >= 1 ? 3 : 4;
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }).format(n);
}

function compactUsd(v) {
  const n = Number(v) || 0;
  if (n >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return `$${NF0.format(n)}`;
}

function clock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return `${m} min ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function expiry(ddmmyy) {
  const d = Number(ddmmyy.slice(0, 2));
  const m = Number(ddmmyy.slice(2, 4));
  const y = Number(ddmmyy.slice(4, 6));
  if (!d || !m) return ddmmyy;
  return `${d} ${MONTHS[m - 1]} 20${String(y).padStart(2, "0")}`;
}

/* "16 Dec 07:00 to 17 Dec 18:55 UTC" from "2026-12-16 07:00 UTC -> 2026-12-17 18:55 UTC". */
function prettyRange(range) {
  const parts = String(range || "").split("->").map((s) => s.trim());
  const fmt = (s) => {
    const m = s.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})/);
    return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[4]}` : s;
  };
  if (parts.length !== 2) return range || "";
  return `${fmt(parts[0])} to ${fmt(parts[1])} UTC`;
}

/* Plain-words description of a Delta contract symbol. */
function describeContract(sym) {
  if (!sym) return null;
  let m = sym.match(/^(CS|PS)-([A-Z]+)-(\d+)-(\d+)-(\d{6})$/);
  if (m) {
    const kind = m[1] === "CS" ? "call spread" : "put spread";
    return { kind, short: kind, text: `${m[2]} ${NF0.format(m[3])}/${NF0.format(m[4])} ${kind}, expiring ${expiry(m[5])}` };
  }
  m = sym.match(/^(C|P)-([A-Z]+)-(\d+)-(\d{6})$/);
  if (m) {
    const kind = m[1] === "C" ? "call" : "put";
    return { kind, short: `${kind} option`, text: `${m[2]} ${NF0.format(m[3])} ${kind}, expiring ${expiry(m[4])}` };
  }
  m = sym.match(/^([A-Z]+)\.P$/);
  if (m) return { kind: "perpetual", short: "perpetual", text: `${m[1]} perpetual` };
  return { kind: "contract", short: "contract", text: sym };
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body.detail === "string") detail = body.detail;
      else if (Array.isArray(body.detail)) detail = body.detail.map((d) => d.msg).join("; ");
    } catch (_) {
      /* not JSON */
    }
    throw new Error(detail);
  }
  return res.json();
}

/* ========================================================================== Vocabulary */

const STATUS = {
  FILLED: { label: "Filled", tone: "success", group: "filled" },
  PARTIAL_TAKER: { label: "Filled", tone: "success", group: "filled" },
  TIMEOUT_TAKER: { label: "Filled at timeout", tone: "success", group: "filled" },
  FALLBACK_PERP: { label: "Filled on perpetual", tone: "warning", group: "filled" },
  SUGGESTED: { label: "Waiting for you", tone: "accent", group: "waiting" },
  PENDING_APPROVAL: { label: "Needs approval", tone: "accent", group: "waiting" },
  SKIPPED_NO_CHASE: { label: "Pulled, no chase", tone: "warning", group: "stopped" },
  BLOCKED: { label: "Blocked", tone: "danger", group: "stopped" },
  CANCELLED_BY_USER: { label: "Dismissed", tone: "neutral", group: "stopped" },
};

const ROUTE = {
  MAKER_PEG: "Maker peg",
  TAKER: "Taker",
  PARTIAL_TAKER: "Maker, then taker",
  TIMEOUT_TAKER: "Taker at timeout",
  SKIPPED_NO_CHASE: "Pulled at timeout",
  PENDING: "Paused",
  NONE: "No order",
};

const URGENCY = { low: "Low urgency", moderate: "Moderate urgency", breakout: "Breakout" };
const EXECUTED = new Set(["FILLED", "PARTIAL_TAKER", "TIMEOUT_TAKER", "FALLBACK_PERP"]);
const WAITING = new Set(["SUGGESTED", "PENDING_APPROVAL"]);

const SOURCE = {
  dry_run_wallet: "Simulated wallet",
  delta_testnet_v2: "Delta testnet",
  offline_fallback_wallet: "Offline wallet",
};

const statusBadge = (s) => {
  const v = STATUS[s] || { label: s, tone: "neutral" };
  return `<span class="badge ${v.tone}">${esc(v.label)}</span>`;
};

const sideTag = (side) => `<span class="side-tag ${side}">${side === "sell" ? "Sell" : "Buy"}</span>`;

/* ========================================================================== State */

const state = {
  page: "route",
  config: null,
  health: null,
  orders: [],
  activeId: null,
  draft: { symbol: "BTCUSD", side: "buy", horizon: "4h", urgency: "moderate", qty: "" },
  sending: false,
  filter: "all",
  market: { symbol: "BTCUSD", data: null, error: null, loading: false, at: 0 },
  proof: { tau: null, data: null, error: null, curve: null },
  forecast: {},
  models: { category: "perpetual", data: null, error: null, loading: false },
  theme: document.documentElement.dataset.theme || "light",
};

/* ========================================================================== Segmented controls */

function layoutSeg(seg) {
  const on = seg.querySelector('button[aria-pressed="true"]');
  if (!on || !on.offsetWidth) return;
  seg.style.setProperty("--x", `${on.offsetLeft}px`);
  seg.style.setProperty("--w", `${on.offsetWidth}px`);
}

function setSeg(seg, value, animate = true) {
  if (!seg) return;
  if (!animate) seg.classList.add("no-anim");
  $$("button", seg).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === String(value))));
  seg.dataset.v = String(value);
  layoutSeg(seg);
  if (!animate) requestAnimationFrame(() => requestAnimationFrame(() => seg.classList.remove("no-anim")));
}

const segObserver = new ResizeObserver((entries) => entries.forEach((e) => layoutSeg(e.target)));

/* ========================================================================== Toasts and overlays */

function toast(title, { tone = "success", text = "", ms = 3600 } = {}) {
  const icons = { success: "check", error: "x", warning: "alert", info: "info" };
  const el = document.createElement("div");
  el.className = `toast ${tone}`;
  el.setAttribute("role", tone === "error" ? "alert" : "status");
  el.innerHTML = `<span class="t-icon">${icon(icons[tone] || "info")}</span><div><b>${esc(title)}</b>${text ? `<p>${esc(text)}</p>` : ""}</div>`;
  $("#toasts").appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    el.addEventListener("animationend", () => el.remove(), { once: true });
  }, ms);
}

let overlay = null;

function openOverlay(html, { onClose, label = "Dialog" } = {}) {
  closeOverlay(true);
  const root = document.createElement("div");
  root.className = "overlay";
  root.innerHTML = html;
  const panel = root.firstElementChild;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", label);
  root.addEventListener("mousedown", (e) => {
    if (e.target === root) closeOverlay();
  });
  $("#overlayRoot").appendChild(root);
  overlay = { root, onClose, returnFocus: document.activeElement };
  panel.tabIndex = -1;
  (panel.querySelector("[autofocus]") || panel).focus({ preventScroll: true });
  return panel;
}

function closeOverlay(silent = false) {
  if (!overlay) return;
  const { root, onClose, returnFocus } = overlay;
  overlay = null;
  root.remove();
  if (!silent && onClose) onClose();
  if (returnFocus && returnFocus.focus) returnFocus.focus({ preventScroll: true });
}

function confirmDialog({ title, text, confirm, danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const panel = openOverlay(
      `<div class="modal small">
        <div class="modal-body"><h2>${esc(title)}</h2><p>${esc(text)}</p></div>
        <div class="modal-foot">
          <button type="button" class="btn btn-secondary" data-r="no">Keep it</button>
          <button type="button" class="btn ${danger ? "btn-danger solid" : "btn-primary"}" data-r="yes" autofocus>${esc(confirm)}</button>
        </div>
      </div>`,
      { onClose: () => done(false), label: title },
    );
    panel.addEventListener("click", (e) => {
      const r = e.target.closest("[data-r]");
      if (!r) return;
      done(r.dataset.r === "yes");
      closeOverlay(true);
    });
  });
}

/* ========================================================================== Theme */

function applyTheme(theme, persist = true) {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  $("#themeIcon").setAttribute("href", theme === "dark" ? "#i-sun" : "#i-moon");
  if (persist) {
    try {
      localStorage.setItem("router-theme", theme);
    } catch (_) {
      /* storage blocked */
    }
  }
}

/* ========================================================================== Router */

const PAGES = { route: "Route", orders: "Orders", markets: "Markets", models: "Models", proof: "Proof" };

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const page = PAGES[parts[0]] ? parts[0] : "route";
  return { page, arg: parts[1] ? decodeURIComponent(parts[1]) : null };
}

function go(page, arg) {
  const next = `#/${page}${arg ? `/${encodeURIComponent(arg)}` : ""}`;
  if (location.hash === next) onRoute();
  else location.hash = next;
}

function onRoute() {
  const { page, arg } = parseHash();
  const changed = page !== state.page;
  state.page = page;
  $$(".page").forEach((p) => {
    const on = p.dataset.page === page;
    p.hidden = !on;
    if (on && changed) {
      p.classList.remove("is-entering");
      void p.offsetWidth;
      p.classList.add("is-entering");
    }
  });
  $$("[data-nav]").forEach((a) => (a.dataset.nav === page ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  $("#crumbHere").textContent = PAGES[page];
  document.title = page === "route" ? "Execution Router" : `${PAGES[page]} · Execution Router`;
  $("#app").classList.remove("nav-open");
  $(".nav-scrim")?.remove();
  if (changed) $("#main").scrollTo({ top: 0 });
  $$(`.page[data-page="${page}"] .seg`).forEach((seg) => {
    seg.classList.add("no-anim");
    layoutSeg(seg);
    requestAnimationFrame(() => requestAnimationFrame(() => seg.classList.remove("no-anim")));
  });

  if (page === "orders") {
    renderOrders();
    if (arg) openOrder(arg);
    else if (overlay && overlay.root.querySelector(".drawer")) closeOverlay(true);
  }
  if (page === "markets") {
    const sym = arg && /^[A-Z]{3,4}USD$/.test(arg) ? arg : state.market.symbol;
    if (sym !== state.market.symbol || (!state.market.data && !state.market.loading)) loadMarket(sym);
    else renderMarket();
  }
  if (page === "models") {
    if (state.models.data) renderModels();
    else if (!state.models.loading) loadModels();
  }
  if (page === "proof") {
    if (state.proof.data) renderProof();
    else if (state.booted && !state.proof.loading) loadProof();
    else renderProof();
  }
  requestAnimationFrame(() => $$("[data-payoff]").forEach((el) => el.offsetParent && mountPayoff(el)));
}

/* ========================================================================== Health */

async function refreshHealth() {
  try {
    state.health = await api("/api/health");
  } catch (err) {
    state.health = { error: err.message };
  }
  renderHealth();
}

function renderHealth() {
  const h = state.health || {};
  const d = h.delta_api || {};
  const wallet = h.session_wallet || d.wallet || null;
  let tone = "dry";
  let title = "Dry run";
  let text = "Live market data, simulated orders. Nothing reaches the exchange.";
  if (h.error) {
    tone = "warn";
    title = "Router unreachable";
    text = "The backend did not answer. Check that the server is running.";
  } else if (!d.delta_api_reachable) {
    tone = "warn";
    title = "Offline";
    text = "Delta API unreachable. Using the cached market snapshot.";
  } else if (!h.dry_run_mode) {
    tone = "live";
    title = "Delta testnet";
    text = wallet && wallet.auth_warning ? wallet.auth_warning : d.has_credentials ? "Orders go to the testnet with your API key." : "No API key set. Orders fall back to simulation.";
  }
  $("#statusDot").className = `dot ${tone}`;
  $("#statusTitle").textContent = title;
  $("#statusText").textContent = text;
  $("#envDot").className = `dot ${tone}`;
  $("#envText").textContent = title;
  $("#envPill").title = text;
  $("#tickBtc").textContent = d.btc_spot_usd ? usd(d.btc_spot_usd, 1) : "—";
  $("#tickMargin").textContent = wallet && wallet.available_margin_usd !== undefined ? usd(wallet.available_margin_usd) : "—";
  if (state.page === "orders") renderPositions();
}

/* ========================================================================== Rules (guardrail config) */

const MODE_HINT = {
  execution_router: "Scores spreads, options and the perpetual on every alert, then picks maker or taker.",
  direct_perpetual: "Acts like today's webhook: a market order on the perpetual. The duplicate guard still runs.",
};

function renderConfig() {
  const c = state.config;
  if (!c) return;
  setSeg($('[data-cfg="routing_mode"]'), c.routing_mode, false);
  setSeg($('[data-cfg="timeout_action"]'), c.timeout_action, false);
  setSeg($('[data-cfg="approval_mode"]'), c.approval_mode, false);
  setSeg($('[data-cfg="dry_run_mode"]'), String(Boolean(c.dry_run_mode)), false);
  $("#modeHint").textContent = MODE_HINT[c.routing_mode];
  $$("[data-cfg-num]").forEach((inp) => {
    if (document.activeElement !== inp) inp.value = c[inp.dataset.cfgNum];
  });
  const allowed = new Set(c.allowed_instruments || []);
  $$("[data-inst]").forEach((sw) => sw.setAttribute("aria-checked", String(allowed.has(sw.dataset.inst))));
  const direct = c.routing_mode === "direct_perpetual";
  $$(".toggle-row").forEach((row) => (row.style.opacity = direct ? "0.5" : ""));
}

function setSaveState(kind) {
  const el = $("#saveState");
  el.className = `save-state ${kind}`;
  el.innerHTML =
    kind === "saving" ? `<span class="spinner" style="width:11px;height:11px;border-width:1.5px"></span>Saving` : kind === "error" ? `${icon("alert", "sm")}Not saved` : `${icon("check", "sm")}Saved`;
}

async function saveConfig(patch, { quiet = false } = {}) {
  if (!state.config) return;
  const prev = state.config;
  state.config = { ...prev, ...patch };
  renderConfig();
  setSaveState("saving");
  try {
    state.config = await api("/api/config", { method: "POST", body: JSON.stringify(state.config) });
    renderConfig();
    setSaveState("saved");
    if (!quiet && "dry_run_mode" in patch) refreshHealth();
    if ("maker_timeout_sec" in patch) {
      state.proof.tau = state.config.maker_timeout_sec;
      state.proof.data = null;
      $("#proofHost").innerHTML = "";
    }
  } catch (err) {
    state.config = prev;
    renderConfig();
    setSaveState("error");
    toast("Rules not saved", { tone: "error", text: err.message });
  }
}

const NUM_LIMITS = {
  max_risk_usd: [1, 50000],
  min_book_depth_usd: [0, 10000000],
  maker_timeout_sec: [1, 30],
  max_slippage_bps: [1, 200],
};

function onNumberChange(inp) {
  const key = inp.dataset.cfgNum;
  const [lo, hi] = NUM_LIMITS[key];
  let v = parseFloat(inp.value);
  if (!Number.isFinite(v)) {
    inp.value = state.config[key];
    return;
  }
  v = Math.min(hi, Math.max(lo, v));
  inp.value = v;
  if (v !== state.config[key]) saveConfig({ [key]: v });
}

function toggleInstrument(inst) {
  const allowed = new Set(state.config.allowed_instruments);
  if (allowed.has(inst)) {
    if (allowed.size === 1) {
      toast("Keep at least one instrument on", { tone: "warning", text: "The router needs somewhere to send the order." });
      return;
    }
    allowed.delete(inst);
  } else allowed.add(inst);
  const order = ["perpetual", "native_spread", "outright_option"];
  saveConfig({ allowed_instruments: order.filter((i) => allowed.has(i)) });
}

/* ========================================================================== Composer (test alert) */

const PRESETS = {
  btc_bull: { symbol: "BTCUSD", side: "buy", horizon: "4h", urgency: "moderate", label: "BTC 4h long" },
  btc_dup: { symbol: "BTCUSD", side: "buy", horizon: "4h", urgency: "moderate", label: "Repeat it" },
  sol_thin: { symbol: "SOLUSD", side: "buy", horizon: "4h", urgency: "moderate", label: "SOL thin book" },
  btc_breakout: { symbol: "BTCUSD", side: "buy", horizon: "15m", urgency: "breakout", label: "BTC breakout" },
};

function payload() {
  const d = state.draft;
  const p = { symbol: d.symbol, side: d.side, horizon: d.horizon, urgency: d.urgency };
  const q = parseInt(d.qty, 10);
  if (q > 0) p.qty_hint = q;
  return p;
}

function highlightJson(obj) {
  return esc(JSON.stringify(obj, null, 2))
    .replace(/(&quot;[^&]+&quot;)(:)/g, '<span class="json-key">$1</span>$2')
    .replace(/(: )(&quot;[^&]*&quot;)/g, '$1<span class="json-str">$2</span>')
    .replace(/(: )(\d+)/g, '$1<span class="json-num">$2</span>');
}

function renderDraft(animate = true) {
  const d = state.draft;
  ["symbol", "side", "horizon", "urgency"].forEach((k) => setSeg($(`[data-draft="${k}"]`), d[k], animate));
  $("#composer").dataset.side = d.side;
  if ($("#draftQty").value !== d.qty) $("#draftQty").value = d.qty;
  $("#jsonPreview").innerHTML = highlightJson(payload());
}

function applyPreset(id) {
  const p = PRESETS[id];
  if (!p) return;
  Object.assign(state.draft, { symbol: p.symbol, side: p.side, horizon: p.horizon, urgency: p.urgency, qty: "" });
  $$("[data-preset]").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.preset === id)));
  renderDraft();
}

const STAGES = [
  { title: "Account check", sub: "Positions, open orders, margin" },
  { title: "Structure", sub: "Spreads, options and the perpetual, scored on live IV" },
  { title: "Execution", sub: "Fill probability, maker or taker" },
];

function routingHTML(p) {
  return `<article class="card receipt routing" aria-busy="true">
    <header class="rc-head">
      <div class="rc-id"><span class="spinner" style="color:var(--accent)"></span><span>Routing your alert</span></div>
      <div class="rc-meta"><span>${sideTag(p.side)}</span><span class="code">${esc(p.symbol)}</span></div>
    </header>
    <ol class="timeline" style="border-top:0">
      ${STAGES.map(
        (s, i) => `<li class="tl-step" data-stage="${i}">
          <span class="tl-node">${icon("dot")}</span>
          <div><div class="tl-head"><h3>${s.title}</h3></div><p class="tl-text muted">${s.sub}</p>
          <span class="skel" style="height:10px;width:${[62, 78, 54][i]}%;margin-top:12px"></span></div>
        </li>`,
      ).join("")}
    </ol>
  </article>`;
}

let stageTimer = null;

function animateStages(host) {
  let i = 0;
  const steps = $$(".tl-step", host);
  const tick = () => {
    steps.forEach((s, k) => {
      s.classList.toggle("done", k < i);
      s.classList.toggle("active", k === i);
      const node = $(".tl-node", s);
      node.innerHTML = k < i ? icon("check") : k === i ? '<span class="spinner" style="width:12px;height:12px"></span>' : icon("dot");
    });
    if (i < steps.length - 1) i += 1;
  };
  tick();
  stageTimer = setInterval(tick, 420);
}

async function sendAlert() {
  if (state.sending) return;
  if (state.page !== "route") go("route");
  state.sending = true;
  const btn = $("#sendBtn");
  btn.disabled = true;
  btn.querySelector("span").textContent = "Routing";
  const host = $("#receiptHost");
  const p = payload();
  host.innerHTML = routingHTML(p);
  animateStages(host);
  const started = performance.now();
  try {
    const card = await api("/webhook/tradingview", { method: "POST", body: JSON.stringify(p) });
    // Let the stage animation land on its last step before revealing the receipt.
    const wait = Math.max(0, 900 - (performance.now() - started));
    await new Promise((r) => setTimeout(r, wait));
    state.activeId = card.trade_id;
    upsertOrder(card);
    showReceipt(card, true);
    announce(card);
    refreshHealth();
  } catch (err) {
    host.innerHTML = "";
    showReceipt(currentCard());
    toast("Alert not routed", { tone: "error", text: err.message });
  } finally {
    clearInterval(stageTimer);
    state.sending = false;
    btn.disabled = false;
    btn.querySelector("span").textContent = "Send alert";
  }
}

function announce(card) {
  const s = STATUS[card.status] || { label: card.status };
  const tone = card.status === "BLOCKED" ? "error" : WAITING.has(card.status) ? "info" : card.status === "FILLED" || card.status === "PARTIAL_TAKER" || card.status === "TIMEOUT_TAKER" ? "success" : "warning";
  const what = card.selected_contract ? `${card.lots} lots of ${card.selected_contract}` : card.pre_trade_check.reason;
  toast(`${card.trade_id} ${s.label.toLowerCase()}`, { tone, text: what });
}

/* ========================================================================== Receipt */

function currentCard() {
  return state.orders.find((o) => o.trade_id === state.activeId) || state.orders[0] || null;
}

function showReceipt(card, reveal = false) {
  const host = $("#receiptHost");
  host.innerHTML = card ? receiptHTML(card, { reveal }) : emptyReceiptHTML();
}

function emptyReceiptHTML() {
  return `<section class="card">
    <div class="empty">
      <svg class="empty-art" viewBox="0 0 280 64" fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path class="flow" d="M30 32h22M88 32h22M146 32h22M204 32h22" stroke="currentColor"/>
        <rect class="n" x="6" y="20" width="24" height="24" rx="12"/>
        <path d="M13 34l4-4 3 3 4-5" stroke="currentColor"/>
        <rect class="na" x="52" y="16" width="36" height="32" rx="9"/>
        <path class="a" d="M70 25.5s6 2.2 6 5.8v3.2c0 3.6-6 6.5-6 6.5s-6-2.9-6-6.5v-3.2c0-3.6 6-5.8 6-5.8z"/>
        <rect class="na" x="110" y="16" width="36" height="32" rx="9"/>
        <path class="a" d="M128 25l7 3.6-7 3.6-7-3.6zM121 34.2l7 3.6 7-3.6"/>
        <rect class="na" x="168" y="16" width="36" height="32" rx="9"/>
        <path class="a" d="M187 23.5l-6 9h5l-1 7.5 6-9h-5z"/>
        <rect class="n" x="226" y="20" width="48" height="24" rx="12"/>
        <path d="M238 32h24M252 26l6 6-6 6" stroke="currentColor"/>
      </svg>
      <h3>No alerts routed yet</h3>
      <p>Send a test alert to watch the router check your account, score real option chains and place the order. Every step lands here as a receipt.</p>
      <button type="button" class="btn btn-primary" data-action="send">${icon("send", "sm")}Send a test alert</button>
    </div>
  </section>`;
}

function receiptTitle(c) {
  const code = c.selected_contract ? `<span class="code">${esc(c.selected_contract)}</span>` : "";
  const lots = `${NF0.format(c.lots)} ${c.lots === 1 ? "lot" : "lots"}`;
  switch (c.status) {
    case "FILLED":
    case "PARTIAL_TAKER":
      return `Filled ${lots} of ${code}`;
    case "TIMEOUT_TAKER":
      return `Filled ${lots} of ${code} at the timeout`;
    case "FALLBACK_PERP":
      return `Filled ${lots} of ${code} instead of options`;
    case "SKIPPED_NO_CHASE":
      return `Pulled the order on ${code}`;
    case "SUGGESTED":
    case "PENDING_APPROVAL":
      return `Ready to place ${lots} of ${code}`;
    case "BLOCKED":
      return "Blocked before any order was sent";
    case "CANCELLED_BY_USER":
      return "Dismissed. No order was sent";
    default:
      return code || esc(c.status);
  }
}

function receiptSub(c) {
  if (c.status === "BLOCKED") return esc(c.pre_trade_check.reason);
  const d = describeContract(c.selected_contract);
  const parts = [];
  if (d) parts.push(d.text);
  if (c.max_loss_usd !== null && c.max_loss_usd !== undefined) parts.push(`loss capped at ${usd(c.max_loss_usd)}`);
  else if (d && d.kind === "perpetual") parts.push("loss not capped by structure");
  let s = parts.join(", ");
  if (s) s = s.charAt(0).toUpperCase() + s.slice(1) + ".";
  if (c.status === "PARTIAL_TAKER") s += " Part rested as maker, the rest crossed as taker.";
  if (c.status === "SKIPPED_NO_CHASE") s += " Price drifted past your cap before τ ran out, so the router did not chase it.";
  return esc(s);
}

function figsHTML(c) {
  const x = c.execution;
  const fig = (label, value, cls = "") => `<div class="fig"><dt>${label}</dt><dd class="${cls}">${value}</dd></div>`;
  const items = [];
  if (c.status === "BLOCKED") {
    const g = c.pre_trade_check;
    items.push(fig("Free margin", usd(g.available_margin_usd)));
    items.push(fig("Open position", `${signed(g.open_position_size, 0)}<small>lots</small>`));
    items.push(fig("Orders sent", "0"));
    items.push(fig("Decided in", `${NF0.format(c.latency_ms)}<small>ms</small>`));
  } else if (WAITING.has(c.status) || c.status === "CANCELLED_BY_USER") {
    items.push(fig("Max loss", c.max_loss_usd !== null && c.max_loss_usd !== undefined ? usd(c.max_loss_usd) : "Uncapped"));
    items.push(fig("Lots", NF0.format(c.lots)));
    items.push(fig("IV rank", c.iv_rank_pct !== null && c.iv_rank_pct !== undefined ? ordinal(c.iv_rank_pct) : "—"));
    items.push(fig("Decided in", `${NF0.format(c.latency_ms)}<small>ms</small>`));
  } else {
    items.push(fig("Max loss", c.max_loss_usd !== null && c.max_loss_usd !== undefined ? usd(c.max_loss_usd) : "Uncapped"));
    items.push(fig("Net cost", `${bps(x.net_cost_bps)}<small>bps</small>`));
    const save = x.estimated_savings_bps;
    items.push(fig("Saved vs market", `${signed(save)}<small>bps</small>`, save > 0.05 ? "pos" : ""));
    items.push(fig("Routed in", `${NF0.format(c.latency_ms)}<small>ms</small>`));
  }
  return `<dl class="figs">${items.join("")}</dl>`;
}

function factsHTML(list) {
  const rows = list.filter(Boolean).map(([k, v, cls]) => `<div><dt>${k}</dt><dd class="${cls || ""}">${v}</dd></div>`);
  return rows.length ? `<dl class="facts">${rows.join("")}</dl>` : "";
}

function stageHTML({ cls, iconName, title, sub, badge, body }) {
  return `<li class="tl-step ${cls}">
    <span class="tl-node">${icon(iconName)}</span>
    <div>
      <div class="tl-head"><h3>${title}<small>${sub}</small></h3>${badge || ""}</div>
      ${body}
    </div>
  </li>`;
}

function candidatesHTML(cands) {
  if (!cands || !cands.length) return "";
  const kind = { native_spread: "Spread", outright_option: "Option", perpetual: "Perpetual" };
  const rows = cands
    .map((c) => {
      const picked = c.status === "SELECTED" || c.status === "FALLBACK";
      const drag = (c.theta_drag_usd || 0) + (c.vega_drag_usd || 0);
      return `<div class="cand ${picked ? "is-selected" : ""}">
        <span class="cand-mark">${picked ? icon("check", "sm") : icon("minus", "sm")}</span>
        <div class="cand-name"><span class="code">${esc(c.contract)}</span> <span class="tag">${kind[c.contract_type] || c.contract_type}</span><small>${esc(c.reason)}</small></div>
        <div class="score"><span class="score-track"><i style="width:${Math.round(Math.max(0, Math.min(1, c.score)) * 100)}%"></i></span><span>${Number(c.score).toFixed(2)}</span></div>
        <span class="num c-extra">${c.total_max_loss_usd !== null && c.total_max_loss_usd !== undefined ? usd(c.total_max_loss_usd) : "Uncapped"}</span>
        <span class="num c-extra">${drag > 0 ? usd(-drag) : "—"}</span>
        <span class="num c-extra">${compactUsd(c.book_depth_usd)}</span>
      </div>`;
    })
    .join("");
  return `<div class="cands">
    <div class="cand head"><span></span><span>Candidate</span><span>Score</span><span class="num c-extra">Max loss</span><span class="num c-extra">Theta + vega</span><span class="num c-extra">Depth</span></div>
    ${rows}
  </div>`;
}

function traceHTML(traces) {
  const list = traces || [];
  const total = list.reduce((a, t) => a + (t.latency_ms || 0), 0);
  const max = Math.max(1, ...list.map((t) => t.latency_ms || 0));
  const body = list.length
    ? `<div class="table-wrap"><table class="table trace-table">
        <thead><tr><th>Method</th><th>Endpoint</th><th>Status</th><th class="num">Latency</th><th>Response</th></tr></thead>
        <tbody>${list
          .map((t) => {
            const ok = t.status_code >= 200 && t.status_code < 300;
            const st = t.status_code ? `<span class="${ok ? "pos" : "neg"}">${t.status_code}</span>` : `<span class="neg">No reply</span>`;
            return `<tr>
              <td><span class="method ${String(t.method).toLowerCase()}">${esc(t.method)}</span></td>
              <td class="path" title="${esc(t.path)}">${esc(t.path)}</td>
              <td>${st}</td>
              <td><div class="lat"><i style="width:${Math.round((t.latency_ms / max) * 48)}px"></i>${NF0.format(t.latency_ms)} ms</div></td>
              <td class="summary">${esc(t.summary) || '<span class="faint">—</span>'}</td>
            </tr>`;
          })
          .join("")}</tbody></table></div>`
    : `<p class="note">${icon("info")}<span>No outbound calls were recorded for this alert. In dry-run mode with a warm cache, the router answers from memory.</span></p>`;
  return `<details class="trace">
    <summary>${icon("chev", "sm chev")}Delta API calls<span class="muted">${list.length ? `${list.length} ${list.length === 1 ? "call" : "calls"}, ${NF0.format(total)} ms in total` : "None"}</span></summary>
    <div class="trace-body">${body}</div>
  </details>`;
}

function receiptHTML(c, { reveal = false } = {}) {
  const s = c.incoming_signal;
  const x = c.execution;
  const g = c.pre_trade_check;
  const blocked = c.status === "BLOCKED";
  const waiting = WAITING.has(c.status);
  const cancelled = c.status === "CANCELLED_BY_USER";
  const direct = c.routing_mode === "direct_perpetual";

  const stage1 = stageHTML({
    cls: g.passed ? "pass" : "fail",
    iconName: g.passed ? "check" : "x",
    title: "Account check",
    sub: "Stage 1",
    badge: `<span class="badge ${g.passed ? "success" : "danger"}">${g.passed ? "Passed" : "Blocked"}</span>`,
    body: `<p class="tl-text">${esc(g.reason)}</p>${factsHTML([
      ["Open position", `${signed(g.open_position_size, 0)} lots`],
      ["Free margin", usd(g.available_margin_usd)],
      ["Equity", usd(g.wallet_equity_usd)],
      ["Free after trade", pct(g.margin_buffer_pct)],
      ["Source", esc(SOURCE[g.data_source] || g.data_source)],
    ])}`,
  });

  let stage2;
  if (blocked) {
    stage2 = stageHTML({ cls: "skip", iconName: "minus", title: "Structure", sub: "Stage 2", badge: `<span class="badge neutral">Skipped</span>`, body: `<p class="tl-text">Not reached. Nothing was scored.</p>` });
  } else {
    const fallback = c.status === "FALLBACK_PERP";
    const badge = direct
      ? `<span class="badge neutral">Bypassed</span>`
      : fallback
        ? `<span class="badge warning">Fell back</span>`
        : `<span class="badge success">Picked</span>`;
    stage2 = stageHTML({
      cls: direct ? "skip" : fallback ? "warn" : "pass",
      iconName: fallback ? "alert" : direct ? "minus" : "check",
      title: "Structure",
      sub: "Stage 2",
      badge,
      body: `<p class="tl-text">${esc(c.selection_rationale)}</p>${factsHTML([
        c.spot_price ? ["Spot", usd(c.spot_price, c.spot_price < 10 ? 4 : 2)] : null,
        c.iv_rank_pct !== null && c.iv_rank_pct !== undefined ? ["IV rank", `${ordinal(c.iv_rank_pct)} percentile`] : null,
        c.atm_iv_pct !== null && c.atm_iv_pct !== undefined ? ["ATM IV", pct(c.atm_iv_pct)] : null,
        c.realized_vol_pct !== null && c.realized_vol_pct !== undefined ? ["Realized, 24h", pct(c.realized_vol_pct)] : null,
        c.vega_reduction_pct ? ["Vega cut", `−${NF0.format(c.vega_reduction_pct)}%`, "pos"] : null,
      ])}${direct ? "" : payoffHTML(c) + candidatesHTML(c.candidates_evaluated)}`,
    });
  }

  let stage3;
  if (blocked || cancelled) {
    stage3 = stageHTML({ cls: "skip", iconName: "minus", title: "Execution", sub: "Stage 3", badge: `<span class="badge neutral">Not sent</span>`, body: `<p class="tl-text">${esc(x.lifecycle_steps.slice(-1)[0] || "No order was sent.")}</p>` });
  } else if (waiting) {
    stage3 = stageHTML({ cls: "wait", iconName: "pause", title: "Execution", sub: "Stage 3", badge: `<span class="badge accent">Waiting for you</span>`, body: `<p class="tl-text">Nothing has been sent. Confirm the pick, switch to the perpetual, or dismiss it.</p>` });
  } else {
    const pulled = c.status === "SKIPPED_NO_CHASE";
    const prob = Math.round((x.estimated_fill_prob || 0) * 100);
    stage3 = stageHTML({
      cls: pulled ? "warn" : "pass",
      iconName: pulled ? "alert" : "check",
      title: "Execution",
      sub: "Stage 3",
      badge: `<span class="badge ${pulled ? "warning" : x.route === "MAKER_PEG" ? "success" : "info"} plain">${esc(ROUTE[x.route] || x.route)}</span>`,
      body: `${x.notes ? `<p class="tl-text">${esc(x.notes)}</p>` : ""}
        ${direct ? "" : `<div class="meter"><span class="meter-track"><i style="width:${prob}%"></i></span><span class="meter-label">Fill chance within τ = ${NF0.format(x.timeout_sec)}s <b>${prob}%</b></span></div>`}
        ${factsHTML([
          ["Spread", `${bps(x.spread_bps)} bps`],
          ["Book imbalance", signed(x.book_imbalance, 2)],
          ["Maker lots", NF0.format(x.maker_filled_lots)],
          ["Taker lots", NF0.format(x.taker_converted_lots)],
          ["Fees and GST", `${bps(x.fee_gst_bps, 2)} bps`],
          ["Market order would cost", `${bps(x.market_baseline_bps)} bps`],
          x.delta_order_id ? ["Delta order", `<span class="code">${esc(x.delta_order_id)}</span>`] : null,
        ])}
        ${x.lifecycle_steps && x.lifecycle_steps.length ? `<ol class="log">${x.lifecycle_steps.map((l) => `<li>${esc(l)}</li>`).join("")}</ol>` : ""}`,
    });
  }

  const confirm = waiting
    ? `<div class="confirm">
        <div class="confirm-copy"><b>${c.status === "SUGGESTED" ? "You asked to approve every order" : "This one needs your approval"}</b><p>${esc(x.notes || "Confirm the pick or switch to the perpetual.")}</p></div>
        <div class="confirm-actions">
          <button type="button" class="btn btn-primary" data-approve="approve_recommended" data-id="${esc(c.trade_id)}">${icon("check", "sm")}Place this order</button>
          ${c.selected_type !== "perpetual" ? `<button type="button" class="btn btn-secondary" data-approve="override_perpetual" data-id="${esc(c.trade_id)}">Use the perpetual</button>` : ""}
          <button type="button" class="btn btn-ghost" data-approve="reject" data-id="${esc(c.trade_id)}">Dismiss</button>
        </div>
      </div>`
    : "";

  return `<article class="card receipt ${reveal ? "reveal" : ""}" data-id="${esc(c.trade_id)}">
    <header class="rc-head">
      <div class="rc-id"><span class="code">${esc(c.trade_id)}</span>${statusBadge(c.status)}</div>
      <div class="rc-meta">
        <span title="${esc(c.created_at)}">${icon("clock", "sm")}${clock(c.created_at)}</span>
        ${x.delta_order_id ? `<span class="code" title="Delta order ID">${esc(x.delta_order_id)}</span>` : ""}
      </div>
    </header>
    <div class="rc-hero">
      <div class="rc-signal">
        ${sideTag(s.side)}<span class="tag code">${esc(s.symbol)}</span><span class="tag">${esc(s.horizon)}</span><span class="tag">${esc(URGENCY[s.urgency] || s.urgency)}</span>
        ${direct ? `<span class="tag">Direct perpetual</span>` : ""}
      </div>
      <h2 class="rc-title">${receiptTitle(c)}</h2>
      <p class="rc-sub">${receiptSub(c)}</p>
      ${figsHTML(c)}
    </div>
    ${confirm}
    <ol class="timeline">${stage1}${stage2}${stage3}</ol>
    ${traceHTML(c.api_trace)}
  </article>`;
}

async function resolveApproval(id, action, btn) {
  const group = btn.closest(".confirm-actions");
  $$("button", group).forEach((b) => (b.disabled = true));
  btn.innerHTML = `<span class="spinner"></span>${btn.textContent}`;
  try {
    const card = await api(`/api/audit-log/${encodeURIComponent(id)}/approval`, { method: "POST", body: JSON.stringify({ action }) });
    upsertOrder(card);
    state.activeId = card.trade_id;
    if (state.page === "route") showReceipt(card, true);
    const drawerBody = $("#drawerBody");
    if (drawerBody) drawerBody.innerHTML = receiptHTML(card, { reveal: true });
    if (action === "reject") toast(`${card.trade_id} dismissed`, { tone: "info", text: "No order was sent." });
    else announce(card);
    renderOrders();
    refreshHealth();
  } catch (err) {
    $$("button", group).forEach((b) => (b.disabled = false));
    toast("Could not finish that", { tone: "error", text: err.message });
    showReceipt(currentCard());
  }
}

/* ========================================================================== Orders */

async function refreshOrders() {
  try {
    state.orders = await api("/api/audit-log");
  } catch (err) {
    toast("Could not load orders", { tone: "error", text: err.message });
  }
  renderNavCount();
  if (state.page === "orders") renderOrders();
}

function upsertOrder(card) {
  const i = state.orders.findIndex((o) => o.trade_id === card.trade_id);
  if (i >= 0) state.orders[i] = card;
  else state.orders.unshift(card);
  renderNavCount();
}

function renderNavCount() {
  const waiting = state.orders.filter((o) => WAITING.has(o.status)).length;
  const el = $("#navOrders");
  el.textContent = waiting || state.orders.length;
  el.classList.toggle("attn", waiting > 0);
  el.title = waiting ? `${waiting} waiting for you` : `${state.orders.length} orders`;
}

function renderOrders() {
  setSeg($("#ordersFilter"), state.filter, false);
  const all = state.orders;
  const executed = all.filter((o) => EXECUTED.has(o.status));
  const waiting = all.filter((o) => WAITING.has(o.status)).length;
  const stopped = all.filter((o) => STATUS[o.status]?.group === "stopped").length;
  const avg = (arr, f) => (arr.length ? arr.reduce((a, o) => a + f(o), 0) / arr.length : null);
  const avgCost = avg(executed, (o) => o.execution.net_cost_bps);
  const avgSaved = avg(executed, (o) => o.execution.estimated_savings_bps);
  const options = executed.filter((o) => o.selected_type && o.selected_type !== "perpetual").length;

  const kpi = (label, value, foot = "") => `<div class="kpi"><dt>${label}</dt><dd>${value}</dd>${foot ? `<div class="foot">${foot}</div>` : ""}</div>`;
  $("#ordersStrip").innerHTML = [
    kpi("Alerts", NF0.format(all.length), waiting ? `${waiting} waiting for you` : "This session"),
    kpi("Filled", NF0.format(executed.length), executed.length ? `${NF0.format(options)} in options or spreads` : "None yet"),
    kpi("Stopped", NF0.format(stopped), "Blocked, pulled or dismissed"),
    kpi("Average net cost", avgCost === null ? "—" : `${bps(avgCost)}<small>bps</small>`, "Fees, GST and slippage"),
    kpi("Average saved", avgSaved === null ? "—" : `<span class="${avgSaved > 0 ? "pos" : ""}">${signed(avgSaved)}</span><small>bps</small>`, "Against a market order"),
  ].join("");

  renderPositions();
  renderOrderCharts(executed);

  const rows = all.filter((o) => state.filter === "all" || STATUS[o.status]?.group === state.filter);
  const body = $("#ordersBody");
  if (!all.length || !rows.length) {
    body.innerHTML = `<tr class="empty-row"><td colspan="10"><div class="empty">
      <h3>${all.length ? "Nothing matches this filter" : "No orders yet"}</h3>
      <p>${all.length ? "Try another filter, or show everything." : "Alerts you send from TradingView or the Route page show up here with a full receipt."}</p>
      ${all.length ? `<button type="button" class="btn btn-secondary" data-filter-reset>Show all orders</button>` : `<a class="btn btn-primary" href="#/route">${icon("send", "sm")}Send a test alert</a>`}
    </div></td></tr>`;
    return;
  }
  body.innerHTML = rows
    .map((o) => {
      const s = o.incoming_signal;
      const x = o.execution;
      const executedRow = EXECUTED.has(o.status);
      const maxLoss = !o.selected_contract ? "—" : o.max_loss_usd !== null && o.max_loss_usd !== undefined ? usd(o.max_loss_usd) : '<span class="muted">Uncapped</span>';
      return `<tr data-order="${esc(o.trade_id)}" tabindex="0" class="${o.trade_id === state.activeId ? "is-active" : ""}">
        <td><span class="code">${esc(o.trade_id)}</span></td>
        <td class="muted">${clock(o.created_at)}</td>
        <td>${sideTag(s.side)} <span style="margin-left:6px">${esc(s.symbol)}</span> <span class="muted" style="margin-left:4px">${esc(s.horizon)}</span></td>
        <td>${statusBadge(o.status)}</td>
        <td>${o.selected_contract ? `<span class="code">${esc(o.selected_contract)}</span>` : '<span class="faint">—</span>'}</td>
        <td class="num">${o.lots ? NF0.format(o.lots) : "—"}</td>
        <td class="num">${maxLoss}</td>
        <td>${x.route === "NONE" ? '<span class="faint">—</span>' : esc(ROUTE[x.route] || x.route)}</td>
        <td class="num">${executedRow ? `${bps(x.net_cost_bps)} bps` : '<span class="faint">—</span>'}</td>
        <td class="num">${executedRow ? `<span class="${x.estimated_savings_bps > 0.05 ? "pos" : ""}">${signed(x.estimated_savings_bps)} bps</span>` : '<span class="faint">—</span>'}</td>
      </tr>`;
    })
    .join("");
}

function renderPositions() {
  const pos = (state.health && state.health.open_session_positions) || {};
  const entries = Object.entries(pos).filter(([, p]) => p && p.lots);
  const card = $("#positionsCard");
  if (!card) return;
  card.hidden = !entries.length;
  $("#positionsList").innerHTML = entries
    .map(
      ([sym, p]) => `<div class="position">${sideTag(p.side)}<span class="code">${esc(p.contract || sym)}</span><span>${NF0.format(p.lots)} lots</span><span class="muted">${usd(p.margin_used_usd)} margin</span></div>`,
    )
    .join("");
}

function openOrder(id) {
  const card = state.orders.find((o) => o.trade_id === id);
  if (!card) return;
  state.activeId = id;
  $$("#ordersBody tr").forEach((tr) => tr.classList.toggle("is-active", tr.dataset.order === id));
  if (overlay && $("#drawerBody")) {
    $("#drawerBody").innerHTML = receiptHTML(card);
    $("#drawerTitle").textContent = id;
    return;
  }
  openOverlay(
    `<aside class="drawer">
      <header class="drawer-head"><span id="drawerTitle">${esc(id)}</span>
        <span style="display:flex;gap:4px">
          <button type="button" class="btn btn-ghost btn-sm" data-action="show-in-route">Open on route page</button>
          <button type="button" class="icon-btn" data-action="close" aria-label="Close">${icon("x")}</button>
        </span>
      </header>
      <div class="drawer-body" id="drawerBody">${receiptHTML(card)}</div>
    </aside>`,
    { onClose: () => go("orders"), label: `Order ${id}` },
  );
}

async function resetSession() {
  const ok = await confirmDialog({
    title: "Reset this session?",
    text: "This clears the order log and closes the simulated positions. On the testnet it also cancels open orders and flattens demo positions.",
    confirm: "Reset session",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("/api/audit-log/reset", { method: "POST" });
    state.orders = [];
    state.activeId = null;
    renderNavCount();
    renderOrders();
    showReceipt(null);
    refreshHealth();
    toast("Session reset", { text: "Order log cleared and positions closed." });
  } catch (err) {
    toast("Reset failed", { tone: "error", text: err.message });
  }
}

/* ========================================================================== Markets */

async function loadMarket(symbol) {
  state.market = { ...state.market, symbol, loading: true, error: null };
  setSeg($("#marketSwitch"), symbol);
  if (!state.market.data || state.market.data.symbol !== symbol) renderMarket();
  else $("#marketAge").textContent = "Refreshing";
  try {
    const data = await api(`/api/live-market/${symbol}`);
    if (state.market.symbol !== symbol) return;
    state.market = { ...state.market, data, loading: false, at: Date.now() };
  } catch (err) {
    state.market = { ...state.market, loading: false, error: err.message };
  }
  renderMarket();
  renderForecast(symbol);
}

function regimeOf(rank) {
  if (rank >= 60) return { word: "Expensive", tone: "warning", text: "Options cost more than usual next to the last 30 days. The router leans to vertical spreads, which sell back most of the vega it would otherwise pay for." };
  if (rank >= 35) return { word: "Fair", tone: "neutral", text: "Options are priced in line with recent movement. Spreads and outrights compete on payoff, theta and fees." };
  return { word: "Cheap", tone: "success", text: "Options are cheap next to the last 30 days. Outright calls and puts get attractive because there is little volatility premium to pay." };
}

function marketFrame() {
  const host = $("#marketHost");
  if (!$("#mkHero", host)) host.innerHTML = `<div id="mkHero"></div><div id="fcHost"></div><div id="mkTable"></div><div class="grid-2" id="mkExtra"></div>`;
  return host;
}

function renderMarket() {
  marketFrame();
  const host = $("#mkHero");
  const m = state.market;
  setSeg($("#marketSwitch"), m.symbol);
  $("#marketAge").textContent = m.loading ? "Refreshing" : m.at ? `Updated ${ago(m.at)}` : "Refresh";
  if (m.error && !m.data) {
    host.innerHTML = `<section class="card"><div class="empty"><h3>Market data did not load</h3><p>${esc(m.error)}</p><button type="button" class="btn btn-secondary" data-action="refresh-market">${icon("refresh", "sm")}Try again</button></div></section>`;
    return;
  }
  const d = m.data && m.data.symbol === m.symbol ? m.data : null;
  if (!d) {
    host.innerHTML = `<section class="card market-hero">
        <div class="spot"><span class="skel" style="height:12px;width:90px"></span><span class="skel" style="height:40px;width:220px;margin-top:12px"></span><span class="skel" style="height:12px;width:160px;margin-top:14px"></span></div>
        <div class="regime"><span class="skel" style="height:14px;width:200px"></span><span class="skel" style="height:12px;width:80%"></span><span class="skel" style="height:8px;width:100%"></span><span class="skel" style="height:30px;width:60%"></span></div>
      </section>
`;
    $("#mkTable").innerHTML = `<section class="card section-gap">${[0, 1, 2, 3, 4].map(() => `<div style="padding:14px 18px;border-bottom:1px solid var(--border)"><span class="skel" style="height:12px;width:${50 + Math.random() * 40}%"></span></div>`).join("")}</section>`;
    $("#mkExtra").innerHTML = "";
    return;
  }
  const r = regimeOf(d.iv_rank_pct);
  const premium = d.atm_iv_pct - d.realized_vol_pct;
  const rows = [];
  const maxDepth = Math.max(1, ...[d.perpetual, ...d.spreads, ...d.outrights].map((q) => q.book_depth_usd));
  const minDepth = (state.config && state.config.min_book_depth_usd) || 0;
  const row = (q) => {
    const desc = describeContract(q.symbol);
    const thin = q.category !== "perpetual" && q.book_depth_usd < minDepth;
    return `<tr>
      <td><span class="code">${esc(q.symbol)}</span><div class="muted" style="font-size:12px">${esc(desc ? desc.text : "")}${q.product_id ? `<span class="pid" title="Delta product ID"> #${esc(q.product_id)}</span>` : ""}</div></td>
      <td class="num">${price(q.best_bid)}</td>
      <td class="num">${price(q.best_ask)}</td>
      <td class="num">${bps(q.spread_bps, 2)}</td>
      <td class="num"><div class="depth-cell ${thin ? "thin" : ""}" title="${thin ? "Below your minimum option depth" : ""}"><span>${compactUsd(q.book_depth_usd)}</span><span class="depth-bar"><i style="width:${Math.max(3, Math.sqrt(q.book_depth_usd / maxDepth) * 100)}%"></i></span></div></td>
      <td class="num">${q.iv_pct !== null && q.iv_pct !== undefined ? pct(q.iv_pct) : '<span class="faint">—</span>'}</td>
      <td class="num">${Number(q.delta).toFixed(2)}</td>
      <td class="num">${q.category === "perpetual" ? '<span class="faint">—</span>' : Number(q.theta_daily).toFixed(1)}</td>
      <td class="num">${q.category === "perpetual" ? '<span class="faint">—</span>' : Number(q.vega).toFixed(2)}</td>
    </tr>`;
  };
  const group = (title, note, list) =>
    list.length ? `<tr class="group"><td colspan="9">${title}<span>${note}</span></td></tr>${list.map(row).join("")}` : `<tr class="group"><td colspan="9">${title}<span>None listed with depth right now</span></td></tr>`;
  rows.push(group("Perpetual", "The fallback, and the only thing today's webhook can trade", [d.perpetual]));
  rows.push(group("Vertical spreads", "Defined risk, low vega", d.spreads));
  rows.push(group("Options", "Convex payoff, full theta and vega", d.outrights));

  host.innerHTML = `<section class="card market-hero">
      <div class="spot">
        <div class="spot-label">${esc(d.symbol)} spot <span class="badge plain">${esc(SOURCE[d.data_source] || d.data_source)}</span></div>
        <div class="spot-value"><span class="cur">$</span>${new Intl.NumberFormat("en-US", { minimumFractionDigits: d.spot_price < 10 ? 4 : 2, maximumFractionDigits: d.spot_price < 10 ? 4 : 2 }).format(d.spot_price)}</div>
        <div class="spot-foot">Perpetual ${price(d.perpetual.best_bid)} bid, ${price(d.perpetual.best_ask)} ask, ${bps(d.perpetual.spread_bps, 2)} bps wide.</div>
      </div>
      <div class="regime">
        <div class="regime-head"><h2>IV rank <b>${ordinal(d.iv_rank_pct)}</b> percentile</h2><span class="badge ${r.tone}">Options look ${r.word.toLowerCase()}</span></div>
        <p>${r.text}</p>
        <div>
          <div class="rank"><span class="rank-pin" style="left:${Math.max(0, Math.min(100, d.iv_rank_pct))}%"></span></div>
          <div class="rank-zones"><span>Cheap</span><span>Fair</span><span>Expensive</span></div>
        </div>
        ${factsHTML([
          ["ATM implied vol", pct(d.atm_iv_pct)],
          ["Realized, 24h", pct(d.realized_vol_pct)],
          ["Volatility premium", `${signed(premium)} pts`, premium > 0 ? "" : "pos"],
          ["Contracts scored", NF0.format(1 + d.spreads.length + d.outrights.length)],
        ])}
      </div>
    </section>`;
  $("#mkTable").innerHTML = `<section class="card section-gap">
      <header class="card-head"><div><h2>What the router can trade right now</h2><p>Every contract stage 2 scores for ${esc(d.symbol)}, with the live top of book and Greeks.</p></div></header>
      <div class="table-wrap" style="margin-top:10px"><table class="table">
        <thead><tr><th>Instrument</th><th class="num">Bid</th><th class="num">Ask</th><th class="num">Spread, bps</th><th class="num">Depth</th><th class="num">IV</th><th class="num">Delta</th><th class="num">Theta / day</th><th class="num">Vega</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table></div>
      <footer class="card-foot">${sourceLine("GET /v2/tickers", "and /v2/l2orderbook per contract")}<span>${esc(SOURCE[d.data_source] || d.data_source)}</span></footer>
    </section>`;
  const trace = d.api_trace || [];
  const total = trace.reduce((a, t) => a + (t.latency_ms || 0), 0);
  $("#mkExtra").innerHTML = `<section class="card">
      <header class="card-head"><div><h2>Delta API calls</h2><p>${trace.length ? `${trace.length} ${trace.length === 1 ? "request" : "requests"} for this refresh, ${NF0.format(total)} ms in total.` : "Requests made to build this page."}</p></div><a class="btn btn-ghost btn-sm" href="https://docs.delta.exchange" target="_blank" rel="noopener">${icon("book", "sm")}API reference</a></header>
      <div style="margin-top:10px">${apiLogHTML(trace)}</div>
    </section>
    <section class="card">
      <header class="card-head"><div><h2>How stage 2 reads this book</h2></div></header>
      <div class="card-body">${factsHTML([
        ["Perpetual product", d.perpetual.product_id ? `<span class="code">#${esc(d.perpetual.product_id)}</span>` : "—"],
        ["Spreads with depth", NF0.format(d.spreads.length)],
        ["Options with depth", NF0.format(d.outrights.length)],
        ["Your minimum option depth", state.config ? usd(state.config.min_book_depth_usd, 0) : "—"],
      ])}<p class="hint" style="margin-top:12px">Contracts below your minimum depth are skipped, so a thin option book can never trap an order. When nothing qualifies, the router falls back to the perpetual.</p></div>
    </section>`;
}

/* ========================================================================== Proof */

async function loadProof() {
  const tau = state.proof.tau ?? (state.config ? state.config.maker_timeout_sec : 6);
  state.proof.tau = tau;
  state.proof.loading = true;
  try {
    const data = await api(`/api/replay-benchmark?timeout_sec=${tau}`);
    if (state.proof.tau !== tau) return;
    state.proof.data = data;
    state.proof.error = null;
    loadProofCurve(tau);
  } catch (err) {
    state.proof.error = err.message;
  }
  state.proof.loading = false;
  renderProof();
}

const loadProofSoon = debounce(loadProof, 140);

function renderProof() {
  const host = $("#proofHost");
  const p = state.proof;
  if (p.error && !p.data) {
    host.innerHTML = `<section class="card"><div class="empty"><h3>The replay did not run</h3><p>${esc(p.error)}</p></div></section>`;
    return;
  }
  if (!p.data) {
    host.innerHTML = `<section class="card proof-hero"><div><span class="skel" style="height:52px;width:200px"></span><span class="skel" style="height:16px;width:320px;margin-top:14px"></span><span class="skel" style="height:12px;width:420px;margin-top:10px"></span></div></section>`;
    return;
  }
  const b = p.data;
  const by = Object.fromEntries(b.policies.map((x) => [x.policy_id, x]));
  const router = by.delta_execution_router;
  const market = by.always_market;
  const tau = p.tau;

  // Update in place when the page is already drawn, so the bars animate between values.
  if ($("#proofBars")) {
    fillProof(b, router, market, tau);
    return;
  }

  host.innerHTML = `<section class="card proof-hero">
      <div>
        <div class="proof-big" id="proofBig"></div>
        <div class="proof-claim">cheaper to execute than today's TradingView webhook</div>
        <p class="proof-detail" id="proofDetail"></p>
      </div>
      <div class="tau">
        <div class="tau-head"><label for="tauRange">Maker timeout τ</label><b id="tauValue"></b></div>
        <input type="range" id="tauRange" min="1" max="30" step="1" />
        <p>How long a maker order may rest before the router takes the rest. Drag to replay.</p>
      </div>
    </section>

    <div class="stack">
      <section class="card">
        <header class="card-head">
          <div><h2>Where the cost goes</h2><p>Average one-way cost per alert, in basis points of notional.</p></div>
          <div class="legend"><span><i style="background:var(--chart-1)"></i>Fees and GST</span><span><i style="background:var(--chart-2)"></i>Spread and slippage</span><span><i style="background:var(--chart-3)"></i>Missed fills</span></div>
        </header>
        <div class="chart"><div class="bars" id="proofBars"></div><div class="axis"><span></span><div class="axis-ticks" id="proofAxis"></div><span></span></div></div>
      </section>

      <section class="card chart-card">
        <header class="card-head">
          <div><h2>Savings, alert by alert</h2><p id="proofCurveNote">Cumulative basis points saved against a market order, in time order across the holdout.</p></div>
          <div class="chips">${chip("Execution Router", undefined, { color: "var(--accent)", kind: "line" })}${chip("Maker only", undefined, { color: "var(--faint)", kind: "dash" })}</div>
        </header>
        <div class="chart-body"><div id="proofCurve"></div></div>
      </section>

      <div class="grid-2">
        <section class="card chart-card">
          <header class="card-head">
            <div><h2>Cost per alert</h2><p>Share of alerts at each cost. The router keeps the cheap fills of maker-only without its long tail of missed moves.</p></div>
          </header>
          <div class="chart-body"><div id="proofHist"></div></div>
          <footer class="card-foot"><span class="chips">${chip("Market order", undefined, { color: "var(--chart-3)" })}${chip("Maker only", undefined, { color: "var(--faint)" })}${chip("Execution Router", undefined, { color: "var(--accent)" })}</span></footer>
        </section>
        <section class="card">
          <header class="card-head"><div><h2>Tail cost</h2><p>Basis points per alert at the median, the worst 10% and the worst 1%.</p></div></header>
          <div class="table-wrap" style="margin-top:10px"><table class="table">
            <thead><tr><th>Policy</th><th class="num">Median</th><th class="num">90th</th><th class="num">99th</th></tr></thead>
            <tbody id="proofPct"></tbody>
          </table></div>
        </section>
      </div>

      <section class="card">
        <header class="card-head"><div><h2>Breakdown</h2><p id="proofSource"></p></div></header>
        <div class="table-wrap" style="margin-top:12px"><table class="table">
          <thead><tr><th>Policy</th><th class="num">Fees and GST</th><th class="num">Spread and slippage</th><th class="num">Missed fills</th><th class="num">Total</th><th class="num">Fill rate</th><th class="num">Maker share</th><th class="num">Against market</th></tr></thead>
          <tbody id="proofTable"></tbody>
        </table></div>
      </section>

      <section class="card">
        <header class="card-head"><div><h2>What it means for Delta</h2><p id="proofHeadline"></p></div></header>
        <div class="impact" id="proofImpact" style="margin-top:8px"></div>
      </section>

      <div class="two-col">
        <section class="card">
          <header class="card-head"><div><h2>The fill model</h2><p>Model 2 decides between resting as maker and crossing as taker.</p></div></header>
          <div class="card-body" id="proofModel"></div>
        </section>
        <section class="card">
          <header class="card-head"><div><h2>How this was measured</h2></div></header>
          <div class="card-body"><p class="note">${icon("info")}<span id="proofMethod"></span></p></div>
        </section>
      </div>
    </div>`;
  fillProof(b, router, market, tau);
  if (state.proof.curve && state.proof.curve.timeout_sec === tau) renderProofCurve();
}

function fillProof(b, router, market, tau) {
  C.countUp($("#proofBig"), router.savings_vs_market_pct, { dp: 1, suffix: "<small>%</small>" });
  $("#proofDetail").textContent = `${router.total_net_cost_bps.toFixed(2)} bps against ${market.total_net_cost_bps.toFixed(2)} bps per one-way trade, averaged over ${NF0.format(b.sample_size)} alerts from ${prettyRange(b.date_range_utc)}. Every alert still fills.`;
  const range = $("#tauRange");
  if (document.activeElement !== range) range.value = tau;
  range.style.setProperty("--p", `${((tau - 1) / 29) * 100}%`);
  $("#tauValue").textContent = `${tau}s`;

  const maxTotal = Math.max(...b.policies.map((x) => x.total_net_cost_bps));
  const scale = Math.ceil(maxTotal / 2) * 2 || 10;
  const order = ["always_market", "naive_maker", "delta_execution_router"];
  const policies = order.map((id) => b.policies.find((x) => x.policy_id === id)).filter(Boolean);
  const bars = $("#proofBars");
  if (!bars.children.length) {
    bars.innerHTML = policies
      .map(
        (x) => `<div class="bar-row ${x.policy_id === "delta_execution_router" ? "win" : ""}" data-p="${x.policy_id}">
          <div class="bar-name"><b>${esc(x.policy_name)}</b><small>${esc(x.summary)}</small></div>
          <div class="bar-track"><span class="bar-seg fee" style="width:0"></span><span class="bar-seg slip" style="width:0"></span><span class="bar-seg adv" style="width:0"></span></div>
          <div class="bar-total"></div>
        </div>`,
      )
      .join("");
  }
  requestAnimationFrame(() =>
    policies.forEach((x) => {
      const rowEl = bars.querySelector(`[data-p="${x.policy_id}"]`);
      const segs = $$(".bar-seg", rowEl);
      const vals = [x.fees_and_gst_bps, x.spread_and_slippage_bps, x.missed_fill_and_adverse_bps];
      segs.forEach((s, i) => {
        s.style.width = `${(vals[i] / scale) * 100}%`;
        s.textContent = vals[i] / scale > 0.09 ? vals[i].toFixed(2) : "";
        s.title = `${["Fees and GST", "Spread and slippage", "Missed fills"][i]}: ${vals[i].toFixed(2)} bps`;
      });
      $(".bar-name small", rowEl).textContent = x.summary;
      $(".bar-total", rowEl).innerHTML = `${x.total_net_cost_bps.toFixed(2)}<small>bps</small>`;
    }),
  );
  const ticks = [];
  for (let t = 0; t <= scale; t += scale / 5) ticks.push(`<span>${Number(t.toFixed(1))}</span>`);
  $("#proofAxis").innerHTML = ticks.join("");

  $("#proofSource").textContent = `${b.dataset_source}. ${b.leverage_reference}.`;
  $("#proofTable").innerHTML = policies
    .map((x) => {
      const win = x.policy_id === "delta_execution_router";
      const vs = x.savings_vs_market_pct;
      return `<tr>
        <td><b style="font-weight:${win ? 650 : 500}">${esc(x.policy_name)}</b></td>
        <td class="num">${x.fees_and_gst_bps.toFixed(2)}</td>
        <td class="num">${x.spread_and_slippage_bps.toFixed(2)}</td>
        <td class="num">${x.missed_fill_and_adverse_bps.toFixed(2)}</td>
        <td class="num"><b class="${win ? "pos" : ""}" style="font-weight:650">${x.total_net_cost_bps.toFixed(2)}</b></td>
        <td class="num">${pct(x.fill_rate_pct)}</td>
        <td class="num">${pct(x.maker_share_pct)}</td>
        <td class="num">${vs > 0 ? `<span class="badge success plain">−${NF1.format(vs)}%</span>` : vs < 0 ? `<span class="badge danger plain">+${NF1.format(-vs)}%</span>` : '<span class="muted">Baseline</span>'}</td>
      </tr>`;
    })
    .join("");

  const imp = b.exchange_impact;
  $("#proofHeadline").textContent = imp.headline;
  const item = (big, title, text, cls = "") => `<div class="impact-item"><div class="big ${cls}">${big}</div><div><b>${title}</b><p>${text}</p></div></div>`;
  $("#proofImpact").innerHTML = [
    item(`${NF0.format(imp.options_flow_unlocked_pct)}%`, "Of alerts move into options and spreads", "When IV allows it, the router picks a defined-risk structure. Today's webhook can only trade perpetuals, so this flow is zero."),
    item(`−${NF1.format(imp.trader_cost_reduction_pct)}%`, "Execution cost per alert", "Less paid in fees, GST, spread and missed fills. Cheaper trading keeps accounts alive for longer, and keeps them trading.", "pos"),
    item(`${NF1.format(imp.maker_liquidity_share_pct)}%`, "Of orders rest as maker", "Liquidity added to Delta's books where a market order would have taken it away."),
    item(`${NF1.format(imp.roundtrip_margin_saved_100x_pct)}%`, "Of margin kept per round trip at 100x", "At 100x leverage, every basis point saved is one percent of starting margin. A round trip pays it twice.", "pos"),
  ].join("");

  const mm = (state.health && state.health.router_model_metrics) || {};
  $("#proofModel").innerHTML = mm.val_fill_accuracy
    ? `${factsHTML([
        ["Holdout accuracy", pct(mm.val_fill_accuracy * 100), "pos"],
        ["Adverse selection error", `${Number(mm.val_adverse_mae_bps).toFixed(2)} bps`],
        ["Trained on", `${NF0.format(mm.n_train)} bars`],
        ["Tested on", `${NF0.format(mm.n_holdout)} bars`],
      ])}<p class="hint" style="margin-top:12px">Gradient-boosted classifier and regressor on ${NF0.format(mm.dataset_bars)} real 5m candles of ${(mm.symbols || []).join(" and ")}, ${prettyRange(mm.date_range)}. Runs on CPU in a few milliseconds.</p>`
    : `<p class="hint">Model metrics are not available. Run <code>python -m backend.train_router</code> to train it.</p>`;
  $("#proofMethod").textContent = b.methodology_note;
}

/* ========================================================================== Chart helpers */

const C = window.Charts;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function timeFmt(span) {
  return (v, full) => {
    const d = new Date(v * 1000);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const day = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
    if (full) return `${DAYS[d.getDay()]} ${day}, ${hm}`;
    return span > 2.5 * 86400 ? day : `${day} ${hm}`;
  };
}

const priceFmt = (v) => (Math.abs(v) >= 1000 ? NF0.format(v) : Math.abs(v) >= 10 ? NF2.format(v) : v.toFixed(4));
const pctFmt = (dp = 0) => (v) => `${(v * 100).toFixed(dp)}%`;

function chip(label, value, { color, kind = "" } = {}) {
  return `<span class="chip ${kind}">${color ? `<i style="background:${color};color:${color}"></i>` : ""}${label}${value !== undefined ? ` <b>${value}</b>` : ""}</span>`;
}

function sourceLine(endpoint, extra = "") {
  return `<span class="source-line">${icon("bolt", "sm")}Delta Exchange <code>${esc(endpoint)}</code>${extra ? ` ${esc(extra)}` : ""}</span>`;
}

/* ========================================================================== Forecast (Markets) */

async function loadForecast(symbol, { force = false } = {}) {
  const have = state.forecast[symbol];
  if (have && !force && Date.now() - have.at < 240000) return have.data;
  try {
    const data = await api(`/api/forecast/${symbol}`);
    state.forecast[symbol] = { data, at: Date.now() };
    if (symbol === "BTCUSD") renderTickSpark();
    return data;
  } catch (err) {
    state.forecast[symbol] = { error: err.message, at: Date.now() };
    return null;
  }
}

function renderTickSpark() {
  const f = state.forecast.BTCUSD && state.forecast.BTCUSD.data;
  const el = $("#tickSpark");
  if (!f || !el) return;
  const closes = f.history.slice(-48).map((h) => h.c);
  const prev = f.history[f.history.length - 25]?.c;
  const chg = prev ? (f.last_price / prev - 1) * 100 : 0;
  C.spark(el, closes, { color: chg >= 0 ? "var(--buy)" : "var(--sell)" });
  const c = $("#tickChg");
  c.textContent = `${chg >= 0 ? "+" : "−"}${Math.abs(chg).toFixed(2)}%`;
  c.className = `tick-change ${chg >= 0 ? "pos" : "neg"}`;
  c.title = "Change over the last 24 hourly candles";
}

function forecastSkeleton() {
  return `<div class="forecast-grid section-gap">
    <section class="card chart-card"><div class="card-body"><span class="skel" style="height:14px;width:220px"></span><span class="skel" style="height:260px;width:100%;margin-top:16px"></span></div></section>
    <section class="card"><div class="card-body"><span class="skel" style="height:14px;width:140px"></span><span class="skel" style="height:120px;width:100%;margin-top:16px"></span></div></section>
  </div>`;
}

async function renderForecast(symbol) {
  const fc = $("#fcHost");
  if (!fc) return;
  const cached = state.forecast[symbol];
  if (fc.dataset.sym === symbol && cached && cached.data && fc.dataset.at === String(cached.at)) return;
  if (!cached || !cached.data) {
    if (fc.dataset.sym !== symbol || !fc.children.length) fc.innerHTML = forecastSkeleton();
    fc.dataset.sym = symbol;
    await loadForecast(symbol);
    if (state.market.symbol !== symbol || state.page !== "markets") return;
  }
  const entry = state.forecast[symbol];
  if (!entry || !entry.data) {
    fc.innerHTML = `<section class="card section-gap"><div class="empty"><h3>The forecast did not load</h3><p>${esc((entry && entry.error) || "No hourly candles came back from Delta.")}</p></div></section>`;
    return;
  }
  const f = entry.data;
  fc.dataset.sym = symbol;
  fc.dataset.at = String(entry.at);
  const d = f.direction;
  const v = f.volatility;
  const p = v.params;
  const bt = v.backtest;
  const up = d.available ? d.p_up : 0.5;
  const edge = d.available ? d.edge_pts : 0;
  const lean = Math.abs(up - 0.5) < 0.06 ? "No clear lean" : up > 0.5 ? "Leans up" : "Leans down";
  const iv = state.market.data && state.market.data.symbol === symbol ? state.market.data.atm_iv_pct / 100 : null;

  fc.innerHTML = `<div class="forecast-grid section-gap">
      <section class="card chart-card">
        <header class="card-head">
          <div><h2>Price and the next 24 hours</h2><p>Five days of hourly closes, then a GARCH(1,1) cone. Half of outcomes should land in the inner band, nine in ten in the outer.</p></div>
          <div class="chips">${chip("24h, 50%", `±${NF1.format(f.range_24h_pct.p50)}%`)}${chip("24h, 90%", `±${NF1.format(f.range_24h_pct.p90)}%`)}</div>
        </header>
        <div class="chart-body"><div id="fcPrice"></div></div>
        <footer class="card-foot">${sourceLine("GET /v2/history/candles", `1h, ${NF0.format(f.n_candles)} candles`)}
          <span class="chips">${chip("Close", undefined, { color: "var(--ink-line)", kind: "line" })}${chip("Median path", undefined, { color: "var(--model)", kind: "dash" })}${chip("50% and 90% bands", undefined, { color: "var(--model)", kind: "band" })}</span></footer>
      </section>
      <section class="card">
        <header class="card-head"><div><h2>Next ${d.horizon_h || 4} hours</h2><p>Gradient-boosted direction model, refit on every load.</p></div></header>
        <div class="direction">
          <div id="fcGauge"></div>
          <div class="dir-value" id="fcUp"></div>
          <div class="dir-label">${esc(lean)}. Chance the close ${d.horizon_h || 4}h from now is higher.</div>
          ${d.available ? factsHTML([
            ["Holdout accuracy", pct(d.accuracy * 100)],
            ["Majority-class baseline", pct(d.baseline * 100)],
            ["Brier score", d.brier.toFixed(3)],
            ["Tested on", `${NF0.format(d.n_test)} hours`],
          ]) : ""}
          <p class="verdict ${edge > 1 ? "ok" : "meh"}">${edge > 1
            ? `Beats always guessing the more common direction by ${NF1.format(edge)} points on hours it never saw.`
            : `Within ${NF1.format(Math.abs(edge))} points of always guessing the more common direction. Hourly crypto direction is close to a coin toss, and the router never trades on it.`}</p>
        </div>
      </section>
    </div>
    <div class="grid-2 section-gap">
      <section class="card chart-card">
        <header class="card-head">
          <div><h2>Volatility, annualised</h2><p>Realised over 24 hours against two models, and where GARCH expects it to go next.</p></div>
          <div class="chips">${chip("Now", pct(v.now * 100))}${chip("Long run", pct(v.long_run * 100))}</div>
        </header>
        <div class="chart-body"><div id="fcVol"></div></div>
        <footer class="card-foot"><span class="chips">${chip("Realised 24h", undefined, { color: "var(--ink-line)", kind: "line" })}${chip("GARCH", undefined, { color: "var(--accent)", kind: "line" })}${chip("EWMA λ 0.94", undefined, { color: "var(--chart-5)", kind: "line" })}${chip("Forecast", undefined, { color: "var(--model)", kind: "dash" })}${iv ? chip("ATM implied", pct(iv * 100), { color: "var(--chart-4)", kind: "dash" }) : ""}</span></footer>
      </section>
      <section class="card">
        <header class="card-head"><div><h2>Does the cone hold up?</h2><p>Fitted on the first 70% of hours, then checked one hour ahead on the last ${NF0.format(bt.n_test)}.</p></div></header>
        <div class="card-body">
          <div id="fcCover"></div>
          ${factsHTML([
            ["α, reaction to news", p.alpha.toFixed(3)],
            ["β, memory", p.beta.toFixed(3)],
            ["Persistence α + β", p.persistence.toFixed(3)],
            ["Shock half-life", p.half_life_h ? `${NF1.format(p.half_life_h)} hours` : "—"],
          ])}
          <p class="hint" style="margin-top:12px">${p.fallback ? "The likelihood fit did not converge, so textbook parameters are in use. " : ""}A shock to ${esc(symbol.replace("USD", ""))} volatility fades by half in about ${p.half_life_h ? NF0.format(p.half_life_h) : "—"} hours. Higher persistence means calm and stormy spells last longer.</p>
        </div>
      </section>
    </div>`;

  // Price and cone
  const hist = f.history;
  const fore = f.forecast.slice(1);
  const xs = [...hist.map((h) => h.t), ...fore.map((x) => x.t)];
  const nH = hist.length;
  const pad = (arr, at) => xs.map((_, i) => (i < nH - 1 ? null : i === nH - 1 ? at : arr[i - nH]));
  const span = xs[xs.length - 1] - xs[0];
  C.line($("#fcPrice"), {
    label: `${symbol} hourly closes and 24-hour forecast cone`,
    x: xs,
    height: 290,
    series: [
      { label: "Close", values: [...hist.map((h) => h.c), ...fore.map(() => null)], color: "var(--ink-line)", width: 1.6, area: true, areaOpacity: 0.1 },
      { label: "Median path", values: pad(fore.map((x) => x.mid), f.last_price), color: "var(--model)", width: 1.5, dash: "4 4" },
    ],
    bands: [
      { label: "90% band", lo: pad(fore.map((x) => x.lo90), f.last_price), hi: pad(fore.map((x) => x.hi90), f.last_price), color: "var(--model)", opacity: 0.13 },
      { label: "50% band", lo: pad(fore.map((x) => x.lo50), f.last_price), hi: pad(fore.map((x) => x.hi50), f.last_price), color: "var(--model)", opacity: 0.24 },
    ],
    divider: { x: f.as_of, label: "Now" },
    pulse: true,
    yFormat: priceFmt,
    xFormat: timeFmt(span),
  }, "reveal");

  // Gauge
  C.gauge($("#fcGauge"), { value: up, baseline: d.available ? (d.baseline >= 0.5 ? d.baseline : 1 - d.baseline) : 0.5, label: `Probability of an up move: ${Math.round(up * 100)}%` });
  C.countUp($("#fcUp"), up * 100, { dp: 0, suffix: "<small>% up</small>" });

  // Volatility
  const vs = v.series;
  const vf = v.forecast;
  const vx = [...vs.map((s) => s.t), ...vf.map((s) => s.t)];
  const nV = vs.length;
  const vpad = (arr) => vx.map((_, i) => (i < nV ? arr[i] : null));
  C.line($("#fcVol"), {
    label: "Annualised volatility",
    x: vx,
    height: 240,
    series: [
      { label: "Realised 24h", values: vpad(vs.map((s) => s.rv24)), color: "var(--ink-line)", width: 1.3 },
      { label: "EWMA", values: vpad(vs.map((s) => s.ewma)), color: "var(--chart-5)", width: 1.3 },
      { label: "GARCH", values: vpad(vs.map((s) => s.garch)), color: "var(--accent)", width: 1.8 },
      { label: "GARCH forecast", values: vx.map((_, i) => (i < nV - 1 ? null : i === nV - 1 ? vs[nV - 1].garch : vf[i - nV].garch)), color: "var(--model)", width: 1.8, dash: "4 3" },
    ],
    refLines: iv ? [{ y: iv, color: "var(--chart-4)" }] : [],
    divider: { x: f.as_of },
    yMin: 0,
    yFormat: pctFmt(0),
    xFormat: timeFmt(vx[vx.length - 1] - vx[0]),
  }, "reveal");

  C.hbars($("#fcCover"), {
    key: symbol,
    max: 1,
    format: pctFmt(1),
    items: [
      { label: "90% band", note: "Target 90%", value: bt.coverage90, color: "var(--model)" },
      { label: "50% band", note: "Target 50%", value: bt.coverage50, color: "var(--accent)" },
    ],
  });
}

function apiLogHTML(trace) {
  const list = (trace || []).slice(0, 12);
  if (!list.length) return `<p class="note" style="margin:14px 18px 18px">${icon("info")}<span>No outbound calls this refresh. The router served the book from its short-lived cache.</span></p>`;
  const max = Math.max(1, ...list.map((t) => t.latency_ms || 0));
  return `<ul class="api-log">${list
    .map((t, i) => {
      const ok = t.status_code >= 200 && t.status_code < 300;
      return `<li style="animation-delay:${i * 40}ms"><span class="verb">${esc(t.method)}</span><span class="path" title="${esc(t.summary || t.path)}">${esc(t.path)}</span><span class="lat"><i style="width:${Math.max(4, ((t.latency_ms || 0) / max) * 100)}%"></i></span><span class="ms ${ok ? "" : "neg"}">${t.status_code ? `${NF0.format(t.latency_ms)} ms` : "No reply"}</span></li>`;
    })
    .join("")}</ul>`;
}

/* ========================================================================== Models */

async function loadModels(category = state.models.category) {
  state.models.category = category;
  state.models.loading = true;
  if (!state.models.data) renderModels();
  try {
    const [ins] = await Promise.all([
      api(`/api/models/insights?category=${category}`),
      loadForecast("BTCUSD"),
      state.proof.data ? null : api(`/api/replay-benchmark?timeout_sec=${state.proof.tau ?? (state.config ? state.config.maker_timeout_sec : 6)}`).then((d) => (state.proof.data = state.proof.data || d)).catch(() => null),
    ]);
    if (state.models.category !== category) return;
    state.models.data = ins;
    state.models.error = null;
  } catch (err) {
    state.models.error = err.message;
  }
  state.models.loading = false;
  renderModels();
}

const CATEGORY_NAME = { perpetual: "Perpetual", native_spread: "Spread", outright_option: "Option" };

function renderModels() {
  const host = $("#modelsHost");
  const m = state.models;
  if (m.error && !m.data) {
    host.innerHTML = `<section class="card"><div class="empty"><h3>Model details did not load</h3><p>${esc(m.error)}</p></div></section>`;
    return;
  }
  if (!m.data) {
    host.innerHTML = `<div class="model-cards">${[0, 1, 2].map(() => `<section class="card model-card"><span class="skel" style="height:12px;width:90px"></span><span class="skel" style="height:16px;width:70%"></span><span class="skel" style="height:40px;width:100%"></span></section>`).join("")}</div>`;
    return;
  }
  const d = m.data;
  const mt = d.metrics || {};
  const cal = d.calibration || {};
  const fcb = state.forecast.BTCUSD && state.forecast.BTCUSD.data;
  const imp = state.proof.data ? state.proof.data.exchange_impact : null;
  const s = d.surface;

  if (!$("#mdHeat")) {
    host.innerHTML = `<div class="model-cards">
        <section class="card model-card" style="--mc:var(--accent)">
          <div class="mc-head"><span class="mc-kicker">Stage 2</span><span class="badge neutral">Scoring rules</span></div>
          <h3>Structure selector</h3>
          <p>Scores call and put spreads, outright options and the perpetual on IV rank, theta and vega drag, fees, spread and book depth, then picks the best payoff per dollar of risk.</p>
          <dl class="mc-stats"><div><dt>Structures</dt><dd>5</dd></div><div><dt>Inputs</dt><dd>7</dd></div><div><dt>Options flow</dt><dd>${imp ? `${NF0.format(imp.options_flow_unlocked_pct)}%` : "—"}</dd></div></dl>
        </section>
        <section class="card model-card" style="--mc:var(--model)">
          <div class="mc-head"><span class="mc-kicker">Stage 3</span><span class="badge neutral">Gradient boosting</span></div>
          <h3>Fill model</h3>
          <p>A calibrated classifier for the chance a resting maker order fills within τ, and a regressor for the price you give up if it does not.</p>
          <dl class="mc-stats"><div><dt>Accuracy</dt><dd>${mt.val_fill_accuracy ? pct(mt.val_fill_accuracy * 100) : "—"}</dd></div><div><dt>AUC</dt><dd>${cal.auc ? cal.auc.toFixed(2) : "—"}</dd></div><div><dt>Brier</dt><dd>${cal.brier !== undefined ? cal.brier.toFixed(3) : "—"}</dd></div></dl>
        </section>
        <section class="card model-card" style="--mc:var(--chart-5)">
          <div class="mc-head"><span class="mc-kicker">Context</span><span class="badge neutral">GARCH and boosting</span></div>
          <h3>Forecaster</h3>
          <p>Volatility cones and a 4-hour direction call on the Markets page. Shown to the trader for context; it never places or sizes an order.</p>
          <dl class="mc-stats"><div><dt>90% band hit</dt><dd>${fcb ? pct(fcb.volatility.backtest.coverage90 * 100) : "—"}</dd></div><div><dt>Direction</dt><dd>${fcb && fcb.direction.available ? pct(fcb.direction.accuracy * 100) : "—"}</dd></div><div><dt>Baseline</dt><dd>${fcb && fcb.direction.available ? pct(fcb.direction.baseline * 100) : "—"}</dd></div></dl>
        </section>
      </div>

      <section class="card chart-card section-gap">
        <header class="card-head">
          <div><h2>Where the router rests as maker</h2><p>Fill chance within τ for every spread and timeout. Inside the outline, the expected saving beats the expected adverse move, so the router posts a limit order instead of crossing.</p></div>
          <div class="seg" id="modelCat" role="group" aria-label="Instrument">
            <button type="button" data-v="perpetual">Perpetual</button>
            <button type="button" data-v="native_spread">Spread</button>
            <button type="button" data-v="outright_option">Option</button>
          </div>
        </header>
        <div class="chart-body"><div id="mdHeat"></div></div>
        <footer class="card-foot"><span class="heat-scale">Fill chance <span class="ramp"></span><span class="outline"></span>Rests as maker</span><span id="mdRule"></span></footer>
      </section>

      <div class="grid-2 section-gap">
        <section class="card chart-card">
          <header class="card-head"><div><h2>Are its probabilities honest?</h2><p>Holdout orders in ten equal groups by predicted fill chance, against how often they really filled.</p></div></header>
          <div class="chart-body"><div id="mdCal"></div></div>
          <footer class="card-foot"><span>${cal.n ? `${NF0.format(cal.n)} holdout bars, ${esc(prettyRange(cal.holdout_date_range))}` : ""}</span><span class="chips">${chip("Observed", undefined, { color: "var(--model)", kind: "line" })}${chip("Perfect calibration", undefined, { color: "var(--faint)", kind: "dash" })}</span></footer>
        </section>
        <section class="card">
          <header class="card-head"><div><h2>What the fill model looks at</h2><p>Share of each model's splits that use a feature.</p></div></header>
          <div class="card-body"><h4 class="sub-h">Fill chance</h4><div id="mdImpFill"></div><h4 class="sub-h">Adverse move</h4><div id="mdImpAdv"></div></div>
        </section>
      </div>

      <div class="grid-2 section-gap">
        <section class="card">
          <header class="card-head"><div><h2>What the direction model looks at</h2><p>BTCUSD, ten features from hourly candles.</p></div></header>
          <div class="card-body"><div id="mdImpDir"></div></div>
        </section>
        <section class="card">
          <header class="card-head"><div><h2>Delta fees in the cost model</h2><p>One-way, in basis points of notional, with 18% GST added.</p></div></header>
          <div class="table-wrap"><table class="table fee-table">
            <thead><tr><th>Instrument</th><th class="num">Maker</th><th class="num">Taker</th><th class="num">Saved by resting</th></tr></thead>
            <tbody id="mdFees"></tbody>
          </table></div>
          <div class="card-body"><p class="hint">Base rates: futures 0.02% maker and 0.05% taker. Options fees are charged per leg on the underlying notional. <a href="https://www.delta.exchange/fees" target="_blank" rel="noopener">Delta fee schedule</a></p></div>
        </section>
      </div>`;
    segObserver.observe($("#modelCat"));
  }
  setSeg($("#modelCat"), m.category, !!$("#mdHeat").children.length);
  $("#mdRule").textContent = `${CATEGORY_NAME[s.category]}: rests as maker in ${Math.round(s.maker_share * 100)}% of the grid`;

  C.heatmap($("#mdHeat"), {
    label: "Fill probability by spread and timeout",
    xs: s.spreads,
    ys: s.taus,
    values: s.p_fill,
    decision: s.maker,
    min: 0.5,
    max: 1,
    color: "var(--accent)",
    xLabel: "Spread, bps",
    yLabel: "Timeout τ, seconds",
    xFormat: (v) => (v < 1 ? v.toFixed(1) : NF0.format(v)),
    yFormat: (v) => `${v}s`,
    cellFormat: (v) => `${Math.round(v * 100)}`,
    tooltip: (xi, yi) => {
      const p = s.p_fill[yi][xi];
      const a = s.adverse_bps[yi][xi];
      const sv = s.maker_saving_bps[yi][xi];
      const mk = s.maker[yi][xi];
      return `<div class="tip-head">${s.spreads[xi]} bps spread, τ ${s.taus[yi]}s</div>
        <div class="tip-row"><i style="background:var(--accent)"></i><span>Fill chance</span><b>${Math.round(p * 100)}%</b></div>
        <div class="tip-row"><i style="background:var(--sell)"></i><span>Expected adverse move</span><b>${a.toFixed(2)} bps</b></div>
        <div class="tip-row"><i style="background:var(--buy)"></i><span>Saving if it rests</span><b>${sv.toFixed(2)} bps</b></div>
        <div class="tip-note">${mk ? "Rests as maker" : p < 0.52 ? "Crosses as taker: fill chance too low" : "Crosses as taker: adverse move outweighs the saving"}</div>`;
    },
  });

  if (cal.available && !$("#mdCal").dataset.done) {
    $("#mdCal").dataset.done = "1";
    const bins = cal.bins;
    const lo = Math.max(0, Math.floor(Math.min(...bins.map((b) => Math.min(b.predicted, b.observed))) * 20) / 20 - 0.05);
    const xs = [lo, ...bins.map((b) => b.predicted), 1];
    const pad = (arr) => [null, ...arr, null];
    C.line($("#mdCal"), {
      label: "Calibration: predicted against observed fill rate",
      x: xs,
      height: 250,
      xMin: lo,
      xMax: 1,
      yMin: lo,
      yMax: 1,
      series: [
        { label: "Observed", values: pad(bins.map((b) => b.observed)), color: "var(--model)", width: 1.8, points: true, sizes: pad(bins.map((b) => b.count)), fmt: pctFmt(1) },
        { label: "Perfect", values: xs.slice(), color: "var(--faint)", width: 1, dash: "3 4", fmt: pctFmt(1) },
      ],
      xTicks: Charts.ticks(lo, 1, 5),
      yFormat: pctFmt(0),
      xFormat: (v) => `${Math.round(v * 100)}%`,
      tooltip: (i) => {
        const b = bins[Math.min(bins.length - 1, Math.max(0, i - 1))];
        return `<div class="tip-head">Predicted ${(b.predicted * 100).toFixed(1)}%</div>
          <div class="tip-row"><i style="background:var(--model)"></i><span>Actually filled</span><b>${(b.observed * 100).toFixed(1)}%</b></div>
          <div class="tip-row"><i></i><span>Orders in group</span><b>${NF0.format(b.count)}</b></div>`;
      },
    }, "reveal");
  }

  C.hbars($("#mdImpFill"), { key: "fill", max: 1, format: pctFmt(0), items: d.importances.fill.map((x) => ({ label: x.name, value: x.value, color: "var(--accent)" })) });
  C.hbars($("#mdImpAdv"), { key: "adv", max: 1, format: pctFmt(0), items: d.importances.adverse.map((x) => ({ label: x.name, value: x.value, color: "var(--sell)" })) });
  if (fcb && fcb.direction.available) C.hbars($("#mdImpDir"), { key: "dir", format: pctFmt(0), items: fcb.direction.importances.map((x) => ({ label: x.name, value: x.value, color: "var(--chart-5)" })) });
  else $("#mdImpDir").innerHTML = `<p class="hint">The direction model needs at least 120 labelled hours.</p>`;

  const fz = d.fees_bps;
  $("#mdFees").innerHTML = [
    ["Perpetual futures", fz.perpetual_maker, fz.perpetual_taker],
    ["Spread, per leg", fz.spread_leg_maker, fz.spread_leg_taker],
  ]
    .map(([n, mk, tk]) => `<tr><td>${n}</td><td class="num">${mk.toFixed(2)}</td><td class="num">${tk.toFixed(2)}</td><td class="num pos">${(tk - mk).toFixed(2)}</td></tr>`)
    .join("");
}

/* ========================================================================== Proof charts */

async function loadProofCurve(tau) {
  try {
    const data = await api(`/api/replay-benchmark/curve?timeout_sec=${tau}`);
    if (state.proof.tau !== tau) return;
    state.proof.curve = data;
    renderProofCurve();
  } catch (_) {
    /* the bars still show */
  }
}

function renderProofCurve() {
  const c = state.proof.curve;
  if (!c || !$("#proofCurve")) return;
  const span = c.curve[c.curve.length - 1].t - c.curve[0].t;
  $("#proofCurveNote").textContent = `${NF0.format(c.total_saved_bps)} bps saved across ${NF0.format(c.n)} alerts at τ = ${c.timeout_sec}s. The router beat a market order on ${pct(c.win_rate * 100)} of them.`;
  C.line($("#proofCurve"), {
    label: "Cumulative basis points saved against market orders",
    x: c.curve.map((p) => p.t),
    height: 260,
    yMin: 0,
    series: [
      { label: "Execution Router", values: c.curve.map((p) => p.router), color: "var(--accent)", width: 2, area: true },
      { label: "Maker only", values: c.curve.map((p) => p.naive), color: "var(--faint)", width: 1.4, dash: "4 3" },
    ],
    yFormat: (v) => NF0.format(v),
    xFormat: timeFmt(span),
    tooltip: (i) => {
      const p = c.curve[i];
      return `<div class="tip-head">${timeFmt(span)(p.t, true)}, alert ${NF0.format(p.i)}</div>
        <div class="tip-row"><i style="background:var(--accent)"></i><span>Execution Router</span><b>${NF0.format(p.router)} bps</b></div>
        <div class="tip-row"><i style="background:var(--faint)"></i><span>Maker only</span><b>${NF0.format(p.naive)} bps</b></div>`;
    },
  });
  const h = c.histogram;
  C.histogram($("#proofHist"), {
    label: "Distribution of cost per alert",
    edges: h.edges,
    unit: "bps",
    xLabel: "bps per alert",
    height: 230,
    series: [
      { label: "Market order", values: h.market, color: "var(--chart-3)" },
      { label: "Maker only", values: h.naive, color: "var(--faint)" },
      { label: "Execution Router", values: h.router, color: "var(--accent)" },
    ],
  });
  const pc = c.percentiles;
  $("#proofPct").innerHTML = [
    ["Market order", pc.market, "var(--chart-3)"],
    ["Maker only", pc.naive, "var(--faint)"],
    ["Execution Router", pc.router, "var(--accent)"],
  ]
    .map(([n, q, col]) => `<tr><td><span class="swatch" style="background:${col}"></span>${n}</td><td class="num">${q.p50.toFixed(2)}</td><td class="num">${q.p90.toFixed(2)}</td><td class="num">${q.p99.toFixed(2)}</td></tr>`)
    .join("");
}

/* ========================================================================== Orders charts */

function renderOrderCharts(executed) {
  const host = $("#ordersCharts");
  if (!host) return;
  host.hidden = !executed.length;
  if (!executed.length) return;
  const kinds = { native_spread: 0, outright_option: 0, perpetual: 0 };
  executed.forEach((o) => (kinds[o.selected_type] = (kinds[o.selected_type] || 0) + 1));
  const routes = { maker: 0, taker: 0 };
  executed.forEach((o) => {
    routes.maker += o.execution.maker_filled_lots || 0;
    routes.taker += o.execution.taker_converted_lots || 0;
  });
  const sig = executed.map((o) => o.trade_id).join(",");
  if (host.dataset.sig === sig) return;
  host.dataset.sig = sig;
  const count = (v) => NF0.format(v);
  C.donut($("#ordersMix"), {
    label: "Filled orders by structure",
    items: [
      { label: "Spreads", value: kinds.native_spread, color: "var(--accent)" },
      { label: "Options", value: kinds.outright_option, color: "var(--model)" },
      { label: "Perpetual", value: kinds.perpetual, color: "var(--ink-line)" },
    ],
    center: { value: NF0.format(executed.length), label: executed.length === 1 ? "order" : "orders" },
    format: count,
  });
  const lots = routes.maker + routes.taker;
  $("#ordersMakerShare").innerHTML = lots
    ? `<div class="split-bar"><i style="width:${(routes.maker / lots) * 100}%"></i></div><div class="split-legend"><span><b>${NF0.format(routes.maker)}</b> lots rested as maker</span><span><b>${NF0.format(routes.taker)}</b> crossed as taker</span></div>`
    : "";
  const list = executed.slice(0, 10).reverse();
  const vals = list.flatMap((o) => [o.execution.market_baseline_bps, o.execution.net_cost_bps]);
  const lo0 = Math.max(0, Math.floor(Math.min(...vals) - 1));
  const hi0 = Math.ceil(Math.max(...vals) + 1);
  const at = (v) => ((v - lo0) / (hi0 - lo0 || 1)) * 100;
  $("#ordersCost").innerHTML = `<div class="dumbbells">${list
    .map((o, i) => {
      const x = o.execution;
      const a = at(x.net_cost_bps);
      const b = at(x.market_baseline_bps);
      return `<div class="db-row" style="--d:${i * 50}ms" title="${esc(o.trade_id)}: ${bps(x.net_cost_bps)} bps against ${bps(x.market_baseline_bps)} bps for a market order">
        <span class="code">${esc(o.trade_id)}</span>
        <span class="db-track"><i class="db-gap" style="left:${Math.min(a, b)}%;width:${Math.abs(b - a)}%"></i><i class="db-dot mkt" style="left:${b}%"></i><i class="db-dot rt" style="left:${a}%"></i></span>
        <b class="${x.estimated_savings_bps > 0.05 ? "pos" : ""}">${signed(-x.estimated_savings_bps)}</b>
      </div>`;
    })
    .join("")}<div class="db-row db-axis"><span></span><span class="db-scale"><span>${lo0} bps</span><span>${hi0} bps</span></span><span></span></div></div>`;
}

/* ========================================================================== Receipt payoff */

const CONTRACT_VALUE = { BTC: 0.001, ETH: 0.01, SOL: 1, XRP: 1 };

function payoffSpec(c) {
  if (!c.selected_contract || !c.spot_price || !c.candidates_evaluated) return null;
  const sel = c.candidates_evaluated.find((k) => k.contract === c.selected_contract);
  const perp = c.candidates_evaluated.find((k) => k.contract_type === "perpetual");
  if (!sel || sel.contract_type === "perpetual") return null;
  let m = sel.contract.match(/^(CS|PS)-([A-Z]+)-(\d+)-(\d+)-\d{6}$/);
  let spec;
  if (m) spec = { kind: m[1], asset: m[2], k1: Number(m[3]), k2: Number(m[4]) };
  else {
    m = sel.contract.match(/^(C|P)-([A-Z]+)-(\d+)-\d{6}$/);
    if (!m) return null;
    spec = { kind: m[1], asset: m[2], k1: Number(m[3]) };
  }
  return {
    ...spec,
    side: c.incoming_signal.side,
    spot: c.spot_price,
    lots: c.lots || sel.lots || 1,
    debit: c.max_loss_usd && c.lots ? c.max_loss_usd / c.lots : sel.per_lot_risk_usd,
    perpLots: perp ? perp.lots : 0,
    cv: CONTRACT_VALUE[spec.asset] || 1,
  };
}

function payoffHTML(c) {
  const p = payoffSpec(c);
  if (!p) return "";
  return `<div class="payoff"><div class="payoff-head"><span>Profit and loss at expiry</span><span class="chips">${chip("This pick", undefined, { color: "var(--accent)", kind: "line" })}${p.perpLots ? chip("Perpetual instead", undefined, { color: "var(--faint)", kind: "dash" }) : ""}</span></div><div class="payoff-chart" data-payoff="${esc(JSON.stringify(p))}"></div></div>`;
}

function mountPayoff(el) {
  let p;
  try {
    p = JSON.parse(el.dataset.payoff);
  } catch (_) {
    return;
  }
  el.removeAttribute("data-payoff");
  const lo = p.spot * 0.94;
  const hi = p.spot * 1.06;
  const n = 121;
  const xs = Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1));
  const intrinsic = (S) => {
    if (p.kind === "CS") return Math.min(Math.max(S - Math.min(p.k1, p.k2), 0), Math.abs(p.k2 - p.k1));
    if (p.kind === "PS") return Math.min(Math.max(Math.max(p.k1, p.k2) - S, 0), Math.abs(p.k2 - p.k1));
    if (p.kind === "C") return Math.max(S - p.k1, 0);
    return Math.max(p.k1 - S, 0);
  };
  const pick = xs.map((S) => p.lots * (p.cv * intrinsic(S) - p.debit));
  const dir = p.side === "sell" ? -1 : 1;
  const perp = p.perpLots ? xs.map((S) => p.perpLots * p.cv * (S - p.spot) * dir) : null;
  const maxLoss = Math.min(...pick);
  C.line(el, {
    label: "Profit and loss at expiry",
    x: xs,
    height: 190,
    splitAt: 0,
    series: [
      { label: "This pick", values: pick, color: "var(--accent)", width: 2, area: true },
      ...(perp ? [{ label: "Perpetual instead", values: perp, color: "var(--faint)", width: 1.3, dash: "4 3" }] : []),
    ],
    refLines: [{ y: 0, color: "var(--border-strong)", dash: false }, { y: maxLoss, label: `Max loss ${usd(maxLoss)}`, color: "var(--sell)" }],
    divider: { x: p.spot, label: "Spot" },
    xTicks: 5,
    yFormat: (v) => usd(v, 0),
    xFormat: (v, full) => (full ? `${p.asset} at ${priceFmt(v)}` : priceFmt(v)),
  }, "reveal");
}

new MutationObserver(() => $$("[data-payoff]").forEach((el) => el.offsetParent && mountPayoff(el))).observe(document.body, { childList: true, subtree: true });

/* ========================================================================== Command palette */

function commands() {
  const c = state.config || {};
  const list = [
    { group: "Go to", label: "Route", icon: "route", keys: ["G", "R"], run: () => go("route") },
    { group: "Go to", label: "Orders", icon: "list", keys: ["G", "O"], run: () => go("orders") },
    { group: "Go to", label: "Markets", icon: "candles", keys: ["G", "M"], run: () => go("markets") },
    { group: "Go to", label: "Models", icon: "spark", keys: ["G", "L"], run: () => go("models") },
    { group: "Go to", label: "Proof", icon: "proof", keys: ["G", "P"], run: () => go("proof") },
    { group: "Delta Exchange", label: "Open the Delta API reference", icon: "book", run: () => window.open("https://docs.delta.exchange", "_blank", "noopener") },
    { group: "Alert", label: "Send the test alert", icon: "send", keys: [IS_MAC ? "⌘" : "Ctrl", "↵"], run: () => sendAlert() },
    ...Object.entries(PRESETS).map(([id, p]) => ({
      group: "Alert",
      label: `Load scenario: ${p.label}`,
      icon: "bolt",
      run: () => {
        go("route");
        applyPreset(id);
      },
    })),
    { group: "Alert", label: "Copy webhook URL", icon: "hook", run: () => copyText(hookUrl(), "Webhook URL copied") },
    {
      group: "Rules",
      label: c.dry_run_mode ? "Switch venue to Delta testnet" : "Switch venue to dry run",
      icon: "layers",
      run: () => saveConfig({ dry_run_mode: !c.dry_run_mode }),
    },
    {
      group: "Rules",
      label: c.approval_mode === "suggest_first" ? "Let the router place orders on its own" : "Ask me before every order",
      icon: "shield",
      run: () => saveConfig({ approval_mode: c.approval_mode === "suggest_first" ? "auto" : "suggest_first" }),
    },
    {
      group: "Rules",
      label: c.routing_mode === "direct_perpetual" ? "Turn the router on" : "Use direct perpetual mode",
      icon: "route",
      run: () => saveConfig({ routing_mode: c.routing_mode === "direct_perpetual" ? "execution_router" : "direct_perpetual" }),
    },
    { group: "App", label: state.theme === "dark" ? "Use light theme" : "Use dark theme", icon: state.theme === "dark" ? "sun" : "moon", run: () => applyTheme(state.theme === "dark" ? "light" : "dark") },
    { group: "App", label: "Keyboard shortcuts", icon: "keyboard", keys: ["?"], run: () => openShortcuts() },
    { group: "App", label: "Open API docs", icon: "book", run: () => window.open("/docs", "_blank", "noopener") },
    { group: "App", label: "Reset session", icon: "reset", run: () => resetSession() },
  ];
  state.orders.slice(0, 8).forEach((o) =>
    list.push({
      group: "Recent orders",
      label: `${o.trade_id} ${o.incoming_signal.side} ${o.incoming_signal.symbol}`,
      meta: STATUS[o.status]?.label || o.status,
      icon: "list",
      run: () => go("orders", o.trade_id),
    }),
  );
  return list;
}

function openPalette() {
  const panel = openOverlay(
    `<div class="modal">
      <div class="palette-input">${icon("search", "lg")}<input id="paletteInput" placeholder="Search pages, actions and orders" autocomplete="off" spellcheck="false" autofocus /></div>
      <div class="palette-list" id="paletteList" role="listbox"></div>
      <div class="palette-foot"><span><span class="kbd">↑</span><span class="kbd">↓</span>Move</span><span><span class="kbd">↵</span>Run</span><span><span class="kbd">Esc</span>Close</span></div>
    </div>`,
    { label: "Command palette" },
  );
  const input = $("#paletteInput", panel);
  const listEl = $("#paletteList", panel);
  const all = commands();
  let shown = all;
  let sel = 0;

  const score = (label, q) => {
    const l = label.toLowerCase();
    if (!q) return 1;
    if (l.startsWith(q)) return 3;
    if (l.includes(q)) return 2;
    let i = 0;
    for (const ch of l) if (ch === q[i]) i += 1;
    return i === q.length ? 1 : 0;
  };

  const draw = () => {
    const q = input.value.trim().toLowerCase();
    shown = all.map((c) => ({ c, s: score(`${c.group} ${c.label}`, q) || score(c.label, q) })).filter((x) => x.s > 0).map((x) => x.c);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    if (!shown.length) {
      listEl.innerHTML = `<div class="palette-empty">Nothing matches “${esc(input.value)}”.</div>`;
      return;
    }
    let last = "";
    listEl.innerHTML = shown
      .map((c, i) => {
        const head = c.group !== last ? `<div class="palette-group">${esc(c.group)}</div>` : "";
        last = c.group;
        const right = c.keys ? `<span style="margin-left:auto;display:inline-flex;gap:3px">${c.keys.map((k) => `<span class="kbd">${k}</span>`).join("")}</span>` : c.meta ? `<span class="meta">${esc(c.meta)}</span>` : "";
        return `${head}<button type="button" class="palette-item" role="option" data-i="${i}" aria-selected="${i === sel}">${icon(c.icon)}<span>${esc(c.label)}</span>${right}</button>`;
      })
      .join("");
    const active = listEl.querySelector('[aria-selected="true"]');
    if (active) active.scrollIntoView({ block: "nearest" });
  };

  const run = (i) => {
    const c = shown[i];
    if (!c) return;
    closeOverlay(true);
    c.run();
  };

  input.addEventListener("input", () => {
    sel = 0;
    draw();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
      e.preventDefault();
      sel = (sel + 1) % Math.max(1, shown.length);
      draw();
    } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
      e.preventDefault();
      sel = (sel - 1 + shown.length) % Math.max(1, shown.length);
      draw();
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(sel);
    }
  });
  listEl.addEventListener("mousemove", (e) => {
    const b = e.target.closest("[data-i]");
    if (b && Number(b.dataset.i) !== sel) {
      sel = Number(b.dataset.i);
      $$(".palette-item", listEl).forEach((x) => x.setAttribute("aria-selected", String(Number(x.dataset.i) === sel)));
    }
  });
  listEl.addEventListener("click", (e) => {
    const b = e.target.closest("[data-i]");
    if (b) run(Number(b.dataset.i));
  });
  draw();
}

function openShortcuts() {
  const mod = IS_MAC ? "⌘" : "Ctrl";
  const k = (...keys) => keys.map((x) => `<span class="kbd">${x}</span>`).join("");
  const rows = [
    ["Search or run a command", k(mod, "K")],
    ["Send the test alert", k(mod, "↵")],
    ["Go to route", k("G", "R")],
    ["Go to orders", k("G", "O")],
    ["Go to markets", k("G", "M")],
    ["Go to models", k("G", "L")],
    ["Go to proof", k("G", "P")],
    ["Set side to buy", k("B")],
    ["Set side to sell", k("S")],
    ["Switch theme", k("T")],
    ["Close a panel", k("Esc")],
  ];
  openOverlay(
    `<div class="modal">
      <div class="modal-body">
        <h2>Keyboard shortcuts</h2>
        <p>Letters work anywhere outside a text field.</p>
        <div class="keys">${rows.map(([a, b]) => `<div class="key-row"><span>${a}</span><span>${b}</span></div>`).join("")}</div>
      </div>
      <div class="modal-foot"><button type="button" class="btn btn-secondary" data-action="close">Close</button></div>
    </div>`,
    { label: "Keyboard shortcuts" },
  );
}

/* ========================================================================== Clipboard */

function hookUrl() {
  return `${location.origin}/webhook/tradingview`;
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message, { text: text.length < 80 ? text : "" });
  } catch (_) {
    toast("Could not copy", { tone: "error", text: "Your browser blocked clipboard access." });
  }
}

/* ========================================================================== Events */

function bindEvents() {
  document.addEventListener("click", (e) => {
    const t = e.target;

    const segBtn = t.closest(".seg button");
    if (segBtn) {
      const seg = segBtn.closest(".seg");
      const v = segBtn.dataset.v;
      if (seg.dataset.draft) {
        state.draft[seg.dataset.draft] = v;
        $$("[data-preset]").forEach((c) => c.setAttribute("aria-pressed", "false"));
        renderDraft();
      } else if (seg.dataset.cfg) {
        const key = seg.dataset.cfg;
        const value = key === "dry_run_mode" ? v === "true" : v;
        if (state.config && state.config[key] !== value) saveConfig({ [key]: value });
      } else if (seg.id === "ordersFilter") {
        state.filter = v;
        renderOrders();
      } else if (seg.id === "marketSwitch") {
        go("markets", v);
      } else if (seg.id === "modelCat") {
        setSeg(seg, v);
        loadModels(v);
      }
      return;
    }

    const inst = t.closest("[data-inst-row]");
    if (inst) {
      toggleInstrument(inst.dataset.instRow);
      return;
    }

    const preset = t.closest("[data-preset]");
    if (preset) {
      applyPreset(preset.dataset.preset);
      return;
    }

    const approve = t.closest("[data-approve]");
    if (approve) {
      resolveApproval(approve.dataset.id, approve.dataset.approve, approve);
      return;
    }

    const orderRow = t.closest("tr[data-order]");
    if (orderRow) {
      go("orders", orderRow.dataset.order);
      return;
    }

    if (t.closest("[data-filter-reset]")) {
      state.filter = "all";
      renderOrders();
      return;
    }

    const act = t.closest("[data-action]");
    if (!act) return;
    switch (act.dataset.action) {
      case "send":
        sendAlert();
        break;
      case "palette":
        openPalette();
        break;
      case "theme":
        applyTheme(state.theme === "dark" ? "light" : "dark");
        break;
      case "shortcuts":
        openShortcuts();
        break;
      case "reset":
        resetSession();
        break;
      case "close":
        closeOverlay();
        break;
      case "nav": {
        $("#app").classList.add("nav-open");
        const scrim = document.createElement("div");
        scrim.className = "nav-scrim";
        scrim.addEventListener("click", () => {
          $("#app").classList.remove("nav-open");
          scrim.remove();
        });
        document.body.appendChild(scrim);
        break;
      }
      case "json": {
        const panel = $("#jsonPanel");
        panel.hidden = !panel.hidden;
        act.setAttribute("aria-expanded", String(!panel.hidden));
        break;
      }
      case "copy-json":
        copyText(JSON.stringify(payload(), null, 2), "Alert JSON copied");
        break;
      case "copy-hook":
        copyText(hookUrl(), "Webhook URL copied");
        break;
      case "refresh-market":
        loadMarket(state.market.symbol);
        break;
      case "show-in-route": {
        const card = currentCard();
        closeOverlay(true);
        go("route");
        showReceipt(card);
        break;
      }
      default:
        break;
    }
  });

  document.addEventListener("keydown", (e) => {
    const row = e.target.closest && e.target.closest("tr[data-order]");
    if (row && e.key === "Enter") go("orders", row.dataset.order);
  });

  $$("[data-cfg-num]").forEach((inp) => {
    inp.addEventListener("change", () => onNumberChange(inp));
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") inp.blur();
    });
  });

  $("#draftQty").addEventListener("input", (e) => {
    state.draft.qty = e.target.value.replace(/[^\d]/g, "");
    $("#jsonPreview").innerHTML = highlightJson(payload());
  });

  document.addEventListener("input", (e) => {
    if (e.target.id === "tauRange") {
      state.proof.tau = Number(e.target.value);
      $("#tauValue").textContent = `${state.proof.tau}s`;
      e.target.style.setProperty("--p", `${((state.proof.tau - 1) / 29) * 100}%`);
      loadProofSoon();
    }
  });

  // Keyboard: Linear-style "g then letter" navigation, plus a few single keys.
  let gAt = 0;
  document.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (overlay && $("#paletteInput")) closeOverlay(true);
      else openPalette();
      return;
    }
    if (mod && e.key === "Enter") {
      e.preventDefault();
      if (!overlay) sendAlert();
      return;
    }
    if (e.key === "Escape") {
      if (overlay) {
        e.preventDefault();
        closeOverlay();
      } else if ($("#app").classList.contains("nav-open")) {
        $("#app").classList.remove("nav-open");
        $(".nav-scrim")?.remove();
      }
      return;
    }
    if (overlay && overlay.root.querySelector(".modal, .drawer") && e.key === "Tab") {
      const f = $$("button, input, a[href], [tabindex]:not([tabindex='-1'])", overlay.root).filter((x) => !x.disabled && x.offsetParent);
      if (f.length) {
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) {
          e.preventDefault();
          f[f.length - 1].focus();
        } else if (!e.shiftKey && i === f.length - 1) {
          e.preventDefault();
          f[0].focus();
        }
      }
    }
    const el = e.target;
    if (mod || e.altKey || overlay || el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return;
    const key = e.key.toLowerCase();
    if (key === "g") {
      gAt = Date.now();
      return;
    }
    if (Date.now() - gAt < 900) {
      const to = { r: "route", o: "orders", m: "markets", l: "models", p: "proof" }[key];
      gAt = 0;
      if (to) {
        e.preventDefault();
        go(to);
        return;
      }
    }
    if (e.key === "?") {
      e.preventDefault();
      openShortcuts();
    } else if (e.key === "/") {
      e.preventDefault();
      openPalette();
    } else if (key === "t") {
      applyTheme(state.theme === "dark" ? "light" : "dark");
    } else if ((key === "b" || key === "s") && state.page === "route") {
      state.draft.side = key === "b" ? "buy" : "sell";
      renderDraft();
    }
  });

  window.addEventListener("hashchange", onRoute);
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
    let saved = null;
    try {
      saved = localStorage.getItem("router-theme");
    } catch (_) {
      /* storage blocked */
    }
    if (!saved) applyTheme(e.matches ? "dark" : "light", false);
  });
}

/* ========================================================================== Boot */

async function boot() {
  applyTheme(state.theme, false);
  if (IS_MAC) $$("[data-mod]").forEach((el) => (el.textContent = el.textContent.replace("Ctrl ", "⌘")));
  $("#hookUrl").textContent = hookUrl().replace(/^https?:\/\//, "");
  $$(".seg").forEach((s) => segObserver.observe(s));
  bindEvents();
  renderDraft(false);
  setSeg($("#marketSwitch"), state.market.symbol, false);
  setSeg($("#ordersFilter"), state.filter, false);
  onRoute();

  const [cfg] = await Promise.allSettled([api("/api/config"), refreshHealth(), refreshOrders()]);
  if (cfg.status === "fulfilled") {
    state.config = cfg.value;
    renderConfig();
  } else {
    setSaveState("error");
    toast("Could not load your rules", { tone: "error", text: cfg.reason.message });
  }
  state.activeId = state.orders[0]?.trade_id || null;
  if (!state.sending) showReceipt(currentCard());
  state.booted = true;
  onRoute();
  loadForecast("BTCUSD");

  setInterval(() => {
    if (!document.hidden) refreshHealth();
  }, 15000);
  setInterval(() => {
    if (document.hidden || state.page !== "markets") return;
    if (Date.now() - state.market.at > 30000) loadMarket(state.market.symbol);
    else $("#marketAge").textContent = state.market.at ? `Updated ${ago(state.market.at)}` : "Refresh";
  }, 5000);
}

boot();
