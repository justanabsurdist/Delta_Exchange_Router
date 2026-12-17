/* Execution Router · chart kit
 *
 * Small SVG charts with no dependencies. Every chart:
 *  - takes its colours from CSS custom properties, so light and dark themes need no extra work;
 *  - measures its host and redraws on resize;
 *  - animates in (a left-to-right reveal, a staggered fade or a grow) and morphs between values when its data
 *    changes, unless the reader has asked for reduced motion;
 *  - shows a crosshair or hover tooltip where one helps.
 *
 * Exposed as window.Charts: line, heatmap, hbars, donut, histogram, gauge, spark.
 */
"use strict";

(() => {
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const registry = new WeakMap();
  let uid = 0;

  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const escText = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fx = (v) => (Math.round(v * 10) / 10).toString();

  function tween(r, ms, step, ease = easeOut) {
    if (r.raf) cancelAnimationFrame(r.raf);
    const t0 = performance.now();
    const tick = (now) => {
      const k = clamp((now - t0) / ms, 0, 1);
      step(ease(k));
      r.raf = k < 1 ? requestAnimationFrame(tick) : 0;
    };
    r.raf = requestAnimationFrame(tick);
  }

  const resizer = new ResizeObserver((entries) => {
    entries.forEach((e) => {
      const r = registry.get(e.target);
      if (!r || !r.draw) return;
      const w = Math.round(e.contentRect.width);
      if (!w || w === r.w) return;
      r.w = w;
      r.draw("static");
    });
  });

  function host(el) {
    let r = registry.get(el);
    if (!r) {
      r = { id: ++uid, w: 0 };
      registry.set(el, r);
      el.classList.add("chart-host");
      resizer.observe(el);
      el.addEventListener("pointermove", (e) => r.hover && r.hover(e));
      el.addEventListener("pointerleave", () => r.leave && r.leave());
    }
    r.w = Math.round(el.clientWidth);
    return r;
  }

  function motion(r, requested) {
    if (reduceMotion.matches) return "static";
    if (requested === "auto") return r.drawn ? "morph" : "reveal";
    return requested || "reveal";
  }

  function niceStep(span, count) {
    const raw = span / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    return (n >= 7.5 ? 10 : n >= 3.5 ? 5 : n >= 1.5 ? 2 : 1) * mag;
  }

  function ticks(min, max, count = 5) {
    if (!(max > min)) return [min];
    const step = niceStep(max - min, count);
    const out = [];
    for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
    return out;
  }

  function tooltipEl(el) {
    let tip = el.querySelector(":scope > .chart-tip");
    if (!tip) {
      tip = document.createElement("div");
      tip.className = "chart-tip";
      tip.hidden = true;
      el.appendChild(tip);
    }
    return tip;
  }

  function placeTip(el, tip, x, y) {
    tip.hidden = false;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const W = el.clientWidth;
    let left = x + 14;
    if (left + w > W - 4) left = x - w - 14;
    tip.style.transform = `translate(${Math.round(clamp(left, 4, Math.max(4, W - w - 4)))}px, ${Math.round(Math.max(0, y - h / 2))}px)`;
  }

  /* ------------------------------------------------------------------ Line, area and band chart */

  /**
   * opts:
   *  x            number[]  shared x values (timestamps in seconds, prices, probabilities)
   *  series       [{ label, values, color, width, dash, area, points, fmt, hidden }]
   *  bands        [{ label, lo, hi, color, opacity }]
   *  height       px, default 260
   *  xFormat      (v) => string for axis and tooltip
   *  xTicks       number of x ticks, or an array of x values
   *  yFormat      (v) => string
   *  yMin, yMax, xMin, xMax, yPad
   *  divider      { x, label }   vertical marker; everything to its right is shaded as the forecast
   *  refLines     [{ y, label, color, dash }]
   *  splitAt      number         first area series is filled green above and red below this y
   *  pulse        true           pulsing dot on the last point of the first series' solid segment
   *  tooltip      (i) => html    custom tooltip body
   */
  function line(el, opts, mode = "auto") {
    const r = host(el);
    const prev = r.opts && r.opts.series ? r.opts : null;
    r.opts = opts;
    r.draw = (m) => drawLine(el, r, m);
    const m = motion(r, mode);
    if (m === "morph" && prev && sameShape(prev, opts)) {
      const from = snapshot(prev);
      const to = snapshot(opts);
      tween(r, 620, (t) => {
        r.frame = interpolate(from, to, t);
        drawLine(el, r, "static");
      }, easeInOut);
      r.frame = interpolate(from, to, 0);
      drawLine(el, r, "static");
      return;
    }
    r.frame = null;
    drawLine(el, r, m === "morph" ? "static" : m);
  }

  const snapshot = (o) => ({
    series: o.series.map((s) => s.values.slice()),
    lo: (o.bands || []).map((b) => b.lo.slice()),
    hi: (o.bands || []).map((b) => b.hi.slice()),
    yMin: o.yMin,
    yMax: o.yMax,
  });

  const mix = (a, b, t) => a.map((v, i) => (isNum(v) && isNum(b[i]) ? lerp(v, b[i], t) : b[i]));

  function interpolate(a, b, t) {
    return {
      series: b.series.map((v, i) => mix(a.series[i], v, t)),
      lo: b.lo.map((v, i) => mix(a.lo[i], v, t)),
      hi: b.hi.map((v, i) => mix(a.hi[i], v, t)),
    };
  }

  function sameShape(a, b) {
    if (a.x.length !== b.x.length || a.series.length !== b.series.length) return false;
    if ((a.bands || []).length !== (b.bands || []).length) return false;
    return a.series.every((s, i) => s.values.length === b.series[i].values.length);
  }

  function pathOf(xs, ys, sx, sy) {
    let d = "";
    let pen = false;
    for (let i = 0; i < xs.length; i++) {
      if (!isNum(ys[i])) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${fx(sx(xs[i]))},${fx(sy(ys[i]))}`;
      pen = true;
    }
    return d;
  }

  function bandPath(xs, lo, hi, sx, sy) {
    const idx = xs.map((_, i) => i).filter((i) => isNum(lo[i]) && isNum(hi[i]));
    if (idx.length < 2) return "";
    const top = idx.map((i, k) => `${k ? "L" : "M"}${fx(sx(xs[i]))},${fx(sy(hi[i]))}`).join("");
    const bottom = idx.slice().reverse().map((i) => `L${fx(sx(xs[i]))},${fx(sy(lo[i]))}`).join("");
    return `${top}${bottom}Z`;
  }

  function areaPath(xs, ys, sx, sy, base) {
    const idx = xs.map((_, i) => i).filter((i) => isNum(ys[i]));
    if (idx.length < 2) return "";
    const top = idx.map((i, k) => `${k ? "L" : "M"}${fx(sx(xs[i]))},${fx(sy(ys[i]))}`).join("");
    return `${top}L${fx(sx(xs[idx[idx.length - 1]]))},${fx(base)}L${fx(sx(xs[idx[0]]))},${fx(base)}Z`;
  }

  function drawLine(el, r, mode) {
    const o = r.opts;
    const W = Math.max(240, r.w || el.clientWidth || 600);
    const H = o.height || 260;
    const frame = r.frame;
    const seriesVals = o.series.map((s, i) => (frame ? frame.series[i] : s.values));
    const los = (o.bands || []).map((b, i) => (frame ? frame.lo[i] : b.lo));
    const his = (o.bands || []).map((b, i) => (frame ? frame.hi[i] : b.hi));

    const yFormat = o.yFormat || ((v) => String(v));
    const xFormat = o.xFormat || ((v) => String(v));

    let lo = Infinity;
    let hi = -Infinity;
    const seen = (v) => {
      if (isNum(v)) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    };
    seriesVals.forEach((vals, i) => !o.series[i].hidden && vals.forEach(seen));
    los.forEach((v) => v.forEach(seen));
    his.forEach((v) => v.forEach(seen));
    (o.refLines || []).forEach((l) => seen(l.y));
    if (isNum(o.splitAt)) seen(o.splitAt);
    if (!isFinite(lo)) {
      lo = 0;
      hi = 1;
    }
    if (hi === lo) {
      hi += 1;
      lo -= 1;
    }
    const pad = (hi - lo) * (o.yPad ?? 0.08);
    let yMin = isNum(o.yMin) ? o.yMin : lo - pad;
    let yMax = isNum(o.yMax) ? o.yMax : hi + pad;
    const yt = ticks(yMin, yMax, H < 200 ? 3 : 4);
    if (!isNum(o.yMin)) yMin = Math.min(yMin, yt[0]);
    if (!isNum(o.yMax)) yMax = Math.max(yMax, yt[yt.length - 1]);

    // Measure the widest y label so the plot starts right after it.
    const labelW = Math.max(...yt.map((v) => yFormat(v).length)) * 6.6 + 14;
    const M = { t: 14, r: o.marginRight ?? 14, b: 26, l: Math.max(34, labelW) };
    const pw = W - M.l - M.r;
    const ph = H - M.t - M.b;

    const xs = o.x;
    const xMin = isNum(o.xMin) ? o.xMin : Math.min(...xs);
    const xMax = isNum(o.xMax) ? o.xMax : Math.max(...xs);
    const sx = (v) => M.l + ((v - xMin) / (xMax - xMin || 1)) * pw;
    const sy = (v) => M.t + (1 - (v - yMin) / (yMax - yMin || 1)) * ph;

    const id = `c${r.id}`;
    const parts = [];
    parts.push(`<defs>
      <clipPath id="${id}-clip"><rect x="${M.l}" y="0" width="${mode === "reveal" ? 0 : pw + M.r}" height="${H}" class="reveal-rect" /></clipPath>
      ${o.series
        .map((s, i) =>
          s.area
            ? `<linearGradient id="${id}-a${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:${s.color};stop-opacity:${s.areaOpacity ?? 0.22}" /><stop offset="1" style="stop-color:${s.color};stop-opacity:0" /></linearGradient>`
            : "",
        )
        .join("")}
      ${
        isNum(o.splitAt)
          ? (() => {
              const off = clamp((sy(o.splitAt) - M.t) / ph, 0, 1);
              return `<linearGradient id="${id}-split" gradientUnits="userSpaceOnUse" x1="0" y1="${M.t}" x2="0" y2="${M.t + ph}">
                <stop offset="0" style="stop-color:var(--buy);stop-opacity:0.28" /><stop offset="${off}" style="stop-color:var(--buy);stop-opacity:0.05" />
                <stop offset="${off}" style="stop-color:var(--sell);stop-opacity:0.05" /><stop offset="1" style="stop-color:var(--sell);stop-opacity:0.28" /></linearGradient>
                <linearGradient id="${id}-splitl" gradientUnits="userSpaceOnUse" x1="0" y1="${M.t}" x2="0" y2="${M.t + ph}">
                <stop offset="${off}" style="stop-color:var(--buy)" /><stop offset="${off}" style="stop-color:var(--sell)" /></linearGradient>`;
            })()
          : ""
      }
    </defs>`);

    // Grid and y labels
    parts.push(`<g class="grid">${yt
      .filter((v) => v >= yMin - 1e-9 && v <= yMax + 1e-9)
      .map((v) => `<line x1="${M.l}" x2="${M.l + pw}" y1="${fx(sy(v))}" y2="${fx(sy(v))}" /><text x="${M.l - 8}" y="${fx(sy(v))}" dy="0.32em" text-anchor="end">${escText(yFormat(v))}</text>`)
      .join("")}</g>`);

    // X labels
    let xt;
    if (Array.isArray(o.xTicks)) xt = o.xTicks;
    else {
      const n = Math.max(2, Math.min(o.xTicks || 6, Math.floor(pw / 92)));
      xt = Array.from({ length: n }, (_, k) => xMin + ((xMax - xMin) * (k + 0.5)) / n);
    }
    parts.push(`<g class="xaxis">${xt.map((v) => `<text x="${fx(sx(v))}" y="${H - 8}" text-anchor="middle">${escText(xFormat(v))}</text>`).join("")}</g>`);

    // Forecast region
    if (o.divider && isNum(o.divider.x)) {
      const dx = sx(o.divider.x);
      parts.push(`<rect class="future" x="${fx(dx)}" y="${M.t}" width="${fx(M.l + pw - dx)}" height="${ph}" />
        <line class="divider" x1="${fx(dx)}" x2="${fx(dx)}" y1="${M.t}" y2="${M.t + ph}" />
        ${o.divider.label ? `<text class="divider-label" x="${fx(dx + 6)}" y="${M.t + 11}">${escText(o.divider.label)}</text>` : ""}`);
    }

    // Reference lines
    (o.refLines || []).forEach((l) => {
      const y = sy(l.y);
      parts.push(`<g class="ref"><line x1="${M.l}" x2="${M.l + pw}" y1="${fx(y)}" y2="${fx(y)}" style="stroke:${l.color || "var(--border-strong)"}" ${l.dash === false ? "" : 'stroke-dasharray="3 4"'} />
        ${l.label ? `<text x="${l.align === "left" ? M.l + 6 : M.l + pw - 4}" y="${fx(y - 5)}" text-anchor="${l.align === "left" ? "start" : "end"}" style="fill:${l.color || "var(--muted)"}">${escText(l.label)}</text>` : ""}</g>`);
    });

    // Data, clipped for the reveal
    const data = [];
    (o.bands || []).forEach((b, i) => {
      data.push(`<path class="band" d="${bandPath(xs, los[i], his[i], sx, sy)}" style="fill:${b.color};fill-opacity:${b.opacity ?? 0.14}" />`);
    });
    o.series.forEach((s, i) => {
      if (s.hidden) return;
      const vals = seriesVals[i];
      if (s.area) {
        const base = isNum(o.splitAt) && i === 0 ? sy(o.splitAt) : M.t + ph;
        const fill = isNum(o.splitAt) && i === 0 ? `url(#${id}-split)` : `url(#${id}-a${i})`;
        data.push(`<path class="area" d="${areaPath(xs, vals, sx, sy, base)}" style="fill:${fill}" />`);
      }
    });
    o.series.forEach((s, i) => {
      if (s.hidden) return;
      const vals = seriesVals[i];
      const stroke = isNum(o.splitAt) && i === 0 ? `url(#${id}-splitl)` : s.color;
      data.push(`<path class="line" d="${pathOf(xs, vals, sx, sy)}" style="stroke:${stroke};stroke-width:${s.width || 1.75}px" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} />`);
      if (s.points) {
        const maxC = Math.max(1, ...(s.sizes || [1]));
        data.push(
          vals
            .map((v, k) =>
              isNum(v) ? `<circle class="pt" cx="${fx(sx(xs[k]))}" cy="${fx(sy(v))}" r="${s.sizes ? fx(2.5 + 3.5 * Math.sqrt(s.sizes[k] / maxC)) : 3}" style="fill:var(--surface);stroke:${s.color}" />` : "",
            )
            .join(""),
        );
      }
    });
    parts.push(`<g clip-path="url(#${id}-clip)">${data.join("")}</g>`);

    // Pulse on the latest real point
    if (o.pulse) {
      const v = seriesVals[0];
      let k = v.length - 1;
      while (k >= 0 && !isNum(v[k])) k--;
      if (k >= 0) {
        const cx = fx(sx(xs[k]));
        const cy = fx(sy(v[k]));
        parts.push(`<g class="pulse ${mode === "reveal" ? "late" : ""}" style="color:${o.series[0].color}"><circle class="ring" cx="${cx}" cy="${cy}" r="4" /><circle class="core" cx="${cx}" cy="${cy}" r="3.5" /></g>`);
      }
    }

    parts.push(`<g class="cross" hidden><line class="cross-x" y1="${M.t}" y2="${M.t + ph}" /><g class="cross-dots"></g></g>`);

    const svg = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escText(o.label || "Chart")}">${parts.join("")}</svg>`;
    const tip = el.querySelector(":scope > .chart-tip");
    el.innerHTML = svg;
    if (tip) el.appendChild(tip);
    r.drawn = true;

    if (mode === "reveal") {
      const rect = el.querySelector(".reveal-rect");
      tween(r, o.revealMs || 1100, (t) => rect.setAttribute("width", fx((pw + M.r) * t)), easeInOut);
    }

    // Crosshair and tooltip
    const svgEl = el.querySelector("svg");
    const cross = svgEl.querySelector(".cross");
    const crossX = svgEl.querySelector(".cross-x");
    const dots = svgEl.querySelector(".cross-dots");
    r.hover = (e) => {
      const box = svgEl.getBoundingClientRect();
      const px = ((e.clientX - box.left) / box.width) * W;
      if (px < M.l - 4 || px > M.l + pw + 4) return r.leave();
      let best = 0;
      let bestD = Infinity;
      for (let k = 0; k < xs.length; k++) {
        const d = Math.abs(sx(xs[k]) - px);
        if (d < bestD) {
          bestD = d;
          best = k;
        }
      }
      const cx = sx(xs[best]);
      cross.removeAttribute("hidden");
      crossX.setAttribute("x1", fx(cx));
      crossX.setAttribute("x2", fx(cx));
      dots.innerHTML = o.series
        .map((s, i) => (!s.hidden && isNum(seriesVals[i][best]) ? `<circle cx="${fx(cx)}" cy="${fx(sy(seriesVals[i][best]))}" r="3.5" style="fill:${isNum(o.splitAt) && i === 0 ? (seriesVals[i][best] >= o.splitAt ? "var(--buy)" : "var(--sell)") : s.color}" />` : ""))
        .join("");
      const tipEl = tooltipEl(el);
      if (o.tooltip) tipEl.innerHTML = o.tooltip(best);
      else {
        const rows = [];
        o.series.forEach((s, i) => {
          const v = seriesVals[i][best];
          if (!s.hidden && isNum(v)) rows.push(`<div class="tip-row"><i style="background:${s.color}"></i><span>${escText(s.label)}</span><b>${escText((s.fmt || yFormat)(v))}</b></div>`);
        });
        (o.bands || []).forEach((b, i) => {
          if (b.label && isNum(los[i][best])) rows.push(`<div class="tip-row"><i class="band-swatch" style="background:${b.color}"></i><span>${escText(b.label)}</span><b>${escText(yFormat(los[i][best]))} – ${escText(yFormat(his[i][best]))}</b></div>`);
        });
        tipEl.innerHTML = `<div class="tip-head">${escText(xFormat(xs[best], true))}</div>${rows.join("")}`;
      }
      placeTip(el, tipEl, (cx / W) * box.width, (M.t + ph / 2) * (box.height / H));
    };
    r.leave = () => {
      cross.setAttribute("hidden", "");
      const t = el.querySelector(":scope > .chart-tip");
      if (t) t.hidden = true;
    };
  }

  /* ------------------------------------------------------------------ Heatmap */

  /**
   * opts: xs, ys, values[yi][xi] in [0, 1], decision[yi][xi] (bool, outlined), xLabel, yLabel,
   *       xFormat, yFormat, cellFormat, tooltip(xi, yi) => html, color (CSS colour), low (CSS colour)
   */
  function heatmap(el, opts, mode = "auto") {
    const r = host(el);
    r.opts = opts;
    r.draw = (m) => drawHeatmap(el, r, m);
    const m = motion(r, mode);
    drawHeatmap(el, r, m);
  }

  function drawHeatmap(el, r, mode) {
    const o = r.opts;
    const W = Math.max(280, r.w || el.clientWidth || 600);
    const nx = o.xs.length;
    const ny = o.ys.length;
    const M = { t: 8, r: 8, b: 40, l: 54 };
    const cw = (W - M.l - M.r) / nx;
    const ch = o.cellHeight || clamp(cw * 0.5, 20, 28);
    const H = M.t + M.b + ch * ny;
    const xFormat = o.xFormat || String;
    const yFormat = o.yFormat || String;
    const cellFormat = o.cellFormat || ((v) => v.toFixed(2));
    const lo = o.min ?? 0;
    const hi = o.max ?? 1;
    const color = o.color || "var(--accent)";
    const low = o.low || "var(--surface-2)";
    const cells = [];
    for (let yi = 0; yi < ny; yi++) {
      for (let xi = 0; xi < nx; xi++) {
        const v = o.values[yi][xi];
        const t = clamp((v - lo) / (hi - lo || 1), 0, 1);
        const p = Math.round(8 + t * 86);
        const x = M.l + xi * cw;
        const y = M.t + (ny - 1 - yi) * ch;
        const delay = mode === "reveal" ? (xi + (ny - 1 - yi)) * 16 : 0;
        cells.push(`<g class="cell ${mode === "reveal" ? "in" : ""}" data-x="${xi}" data-y="${yi}" style="animation-delay:${delay}ms">
          <rect x="${fx(x + 1)}" y="${fx(y + 1)}" width="${fx(cw - 2)}" height="${fx(ch - 2)}" rx="3" style="fill:color-mix(in oklab, ${color} ${p}%, ${low})" />
          ${cw > 40 ? `<text x="${fx(x + cw / 2)}" y="${fx(y + ch / 2)}" dy="0.33em" text-anchor="middle" class="${p > 58 ? "on" : ""}">${escText(cellFormat(v))}</text>` : ""}
        </g>`);
      }
    }
    // Outline of the decision region: an edge wherever a cell inside borders one outside.
    const edges = [];
    if (o.decision) {
      const inside = (xi, yi) => xi >= 0 && yi >= 0 && xi < nx && yi < ny && o.decision[yi][xi];
      for (let yi = 0; yi < ny; yi++) {
        for (let xi = 0; xi < nx; xi++) {
          if (!inside(xi, yi)) continue;
          const x0 = M.l + xi * cw;
          const x1 = x0 + cw;
          const y0 = M.t + (ny - 1 - yi) * ch;
          const y1 = y0 + ch;
          if (!inside(xi, yi + 1)) edges.push(`M${fx(x0)},${fx(y0)}H${fx(x1)}`);
          if (!inside(xi, yi - 1)) edges.push(`M${fx(x0)},${fx(y1)}H${fx(x1)}`);
          if (!inside(xi - 1, yi)) edges.push(`M${fx(x0)},${fx(y0)}V${fx(y1)}`);
          if (!inside(xi + 1, yi)) edges.push(`M${fx(x1)},${fx(y0)}V${fx(y1)}`);
        }
      }
    }
    const xl = o.xs.map((v, xi) => `<text x="${fx(M.l + xi * cw + cw / 2)}" y="${fx(M.t + ny * ch + 15)}" text-anchor="middle">${escText(xFormat(v))}</text>`).join("");
    const yl = o.ys.map((v, yi) => `<text x="${M.l - 8}" y="${fx(M.t + (ny - 1 - yi) * ch + ch / 2)}" dy="0.33em" text-anchor="end">${escText(yFormat(v))}</text>`).join("");
    const svg = `<svg class="chart-svg heat" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escText(o.label || "Heatmap")}">
      <g class="cells">${cells.join("")}</g>
      ${edges.length ? `<path class="decision ${mode === "reveal" ? "in" : ""}" d="${edges.join("")}" />` : ""}
      <g class="xaxis">${xl}<text class="axis-title" x="${fx(M.l + (W - M.l - M.r) / 2)}" y="${H - 4}" text-anchor="middle">${escText(o.xLabel || "")}</text></g>
      <g class="yaxis">${yl}<text class="axis-title" transform="rotate(-90)" x="${fx(-(M.t + (ny * ch) / 2))}" y="12" text-anchor="middle">${escText(o.yLabel || "")}</text></g>
    </svg>`;
    const tip = el.querySelector(":scope > .chart-tip");
    el.innerHTML = svg;
    if (tip) el.appendChild(tip);
    r.drawn = true;
    let lastCell = null;
    r.hover = (e) => {
      const g = e.target.closest && e.target.closest(".cell");
      if (lastCell && lastCell !== g) lastCell.classList.remove("hot");
      if (!g || !o.tooltip) return r.leave();
      g.classList.add("hot");
      lastCell = g;
      const tipEl = tooltipEl(el);
      tipEl.innerHTML = o.tooltip(Number(g.dataset.x), Number(g.dataset.y));
      const box = el.getBoundingClientRect();
      const cb = g.getBoundingClientRect();
      placeTip(el, tipEl, cb.right - box.left - 6, cb.top - box.top + cb.height / 2);
    };
    r.leave = () => {
      if (lastCell) lastCell.classList.remove("hot");
      lastCell = null;
      const t = el.querySelector(":scope > .chart-tip");
      if (t) t.hidden = true;
    };
  }

  /* ------------------------------------------------------------------ Horizontal bars */

  /** opts: items [{ label, value, color, note }], max, format */
  function hbars(el, opts) {
    const r = host(el);
    r.draw = null;
    const max = opts.max || Math.max(...opts.items.map((i) => i.value), 1e-9);
    const fmt = opts.format || ((v) => v.toFixed(2));
    const fresh = !el.querySelector(".hbars") || el.dataset.key !== (opts.key || "");
    if (fresh) {
      el.dataset.key = opts.key || "";
      el.innerHTML = `<div class="hbars">${opts.items
        .map(
          (it, i) => `<div class="hbar" style="--d:${i * 70}ms">
            <div class="hbar-label"><span>${escText(it.label)}</span>${it.note ? `<small>${escText(it.note)}</small>` : ""}</div>
            <div class="hbar-track"><i style="width:0;background:${it.color || "var(--accent)"}"></i></div>
            <b class="hbar-value">${escText(fmt(it.value))}</b>
          </div>`,
        )
        .join("")}</div>`;
    }
    const rows = el.querySelectorAll(".hbar");
    const apply = () =>
      opts.items.forEach((it, i) => {
        const row = rows[i];
        if (!row) return;
        row.querySelector("i").style.width = `${clamp((it.value / max) * 100, 0.6, 100)}%`;
        row.querySelector(".hbar-value").textContent = fmt(it.value);
      });
    if (fresh && !reduceMotion.matches) requestAnimationFrame(() => requestAnimationFrame(apply));
    else apply();
  }

  /* ------------------------------------------------------------------ Donut */

  /** opts: items [{ label, value, color }], center { value, label }, size */
  function donut(el, opts, mode = "auto") {
    const r = host(el);
    r.draw = null;
    const size = opts.size || 148;
    const stroke = opts.stroke || 16;
    const rad = (size - stroke) / 2;
    const total = opts.items.reduce((a, b) => a + b.value, 0) || 1;
    const gap = opts.items.filter((i) => i.value > 0).length > 1 ? 1.4 : 0;
    let acc = 0;
    const segs = opts.items
      .map((it, i) => {
        const len = (it.value / total) * 100;
        const seg = len > 0 ? `<circle class="donut-seg" data-i="${i}" cx="${size / 2}" cy="${size / 2}" r="${rad}" pathLength="100" style="stroke:${it.color};stroke-width:${stroke}px" stroke-dasharray="0 100" stroke-dashoffset="${fx(-acc)}" data-len="${fx(Math.max(0, len - gap))}" />` : "";
        acc += len;
        return seg;
      })
      .join("");
    el.innerHTML = `<div class="donut">
      <div class="donut-ring" style="width:${size}px;height:${size}px">
        <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${escText(opts.label || "Breakdown")}">
          <circle cx="${size / 2}" cy="${size / 2}" r="${rad}" class="donut-track" style="stroke-width:${stroke}px" />
          <g transform="rotate(-90 ${size / 2} ${size / 2})">${segs}</g>
        </svg>
        ${opts.center ? `<div class="donut-center"><b>${escText(opts.center.value)}</b><span>${escText(opts.center.label)}</span></div>` : ""}
      </div>
      <ul class="donut-legend">${opts.items
        .map((it) => `<li><i style="background:${it.color}"></i><span>${escText(it.label)}</span><b>${escText(opts.format ? opts.format(it.value, total) : it.value)}</b></li>`)
        .join("")}</ul>
    </div>`;
    const circles = [...el.querySelectorAll(".donut-seg")];
    const set = (t) => circles.forEach((c) => c.setAttribute("stroke-dasharray", `${fx(Number(c.dataset.len) * t)} 100`));
    if (motion(r, mode) === "static") set(1);
    else tween(r, 900, set, easeInOut);
    r.drawn = true;
  }

  /* ------------------------------------------------------------------ Histogram */

  /** opts: edges number[], series [{ label, color, values }], height, xFormat, xLabel */
  function histogram(el, opts, mode = "auto") {
    const r = host(el);
    const prev = r.opts && r.opts.series ? r.opts.series.map((s) => s.values.slice()) : null;
    r.opts = opts;
    r.draw = (m) => drawHistogram(el, r, m);
    const m = motion(r, mode);
    if (m === "morph" && prev && prev.length === opts.series.length) {
      const to = opts.series.map((s) => s.values);
      tween(r, 560, (t) => {
        r.frame = to.map((v, i) => mix(prev[i], v, t));
        drawHistogram(el, r, "static");
      }, easeInOut);
      return;
    }
    r.frame = null;
    drawHistogram(el, r, m === "morph" ? "static" : m);
  }

  function drawHistogram(el, r, mode) {
    const o = r.opts;
    const W = Math.max(260, r.w || el.clientWidth || 600);
    const H = o.height || 220;
    const M = { t: 12, r: 10, b: 30, l: 36 };
    const pw = W - M.l - M.r;
    const ph = H - M.t - M.b;
    const vals = o.series.map((s, i) => (r.frame ? r.frame[i] : s.values));
    const totals = vals.map((v) => v.reduce((a, b) => a + b, 0) || 1);
    const shares = vals.map((v, i) => v.map((c) => c / totals[i]));
    const yMaxRaw = Math.max(...shares.flat(), 0.01);
    const yt = ticks(0, yMaxRaw * 1.08, 3);
    const yMax = Math.max(yMaxRaw * 1.08, yt[yt.length - 1]);
    const e = o.edges;
    const n = e.length - 1;
    const sx = (v) => M.l + ((v - e[0]) / (e[n] - e[0])) * pw;
    const sy = (v) => M.t + (1 - v / yMax) * ph;
    const parts = [];
    parts.push(`<g class="grid">${yt.map((v) => `<line x1="${M.l}" x2="${M.l + pw}" y1="${fx(sy(v))}" y2="${fx(sy(v))}" /><text x="${M.l - 8}" y="${fx(sy(v))}" dy="0.32em" text-anchor="end">${Math.round(v * 100)}%</text>`).join("")}</g>`);
    shares.forEach((s, i) => {
      let d = `M${fx(sx(e[0]))},${fx(sy(0))}`;
      for (let k = 0; k < n; k++) d += `V${fx(sy(s[k]))}H${fx(sx(e[k + 1]))}`;
      d += `V${fx(sy(0))}Z`;
      parts.push(`<path class="hist ${mode === "reveal" ? "grow" : ""}" d="${d}" style="fill:${o.series[i].color};stroke:${o.series[i].color};animation-delay:${i * 120}ms" />`);
    });
    const step = Math.max(1, Math.ceil(n / Math.floor(pw / 46)));
    const xl = [];
    for (let k = 0; k <= n; k += step) xl.push(`<text x="${fx(sx(e[k]))}" y="${H - 12}" text-anchor="middle">${escText((o.xFormat || String)(e[k]))}</text>`);
    parts.push(`<g class="xaxis">${xl.join("")}</g>`);
    if (o.xLabel) parts.push(`<text class="axis-title" x="${M.l + pw}" y="${H - 1}" text-anchor="end">${escText(o.xLabel)}</text>`);
    parts.push(`<line class="hover-x" y1="${M.t}" y2="${M.t + ph}" hidden />`);
    const tip = el.querySelector(":scope > .chart-tip");
    el.innerHTML = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escText(o.label || "Distribution")}" style="--base:${fx(M.t + ph)}px">${parts.join("")}</svg>`;
    if (tip) el.appendChild(tip);
    r.drawn = true;
    const svgEl = el.querySelector("svg");
    const hx = svgEl.querySelector(".hover-x");
    r.hover = (ev) => {
      const box = svgEl.getBoundingClientRect();
      const px = ((ev.clientX - box.left) / box.width) * W;
      const k = Math.floor(((px - M.l) / pw) * n);
      if (k < 0 || k >= n) return r.leave();
      const cx = sx((e[k] + e[k + 1]) / 2);
      hx.removeAttribute("hidden");
      hx.setAttribute("x1", fx(cx));
      hx.setAttribute("x2", fx(cx));
      const tipEl = tooltipEl(el);
      tipEl.innerHTML = `<div class="tip-head">${escText((o.xFormat || String)(e[k]))} to ${escText((o.xFormat || String)(e[k + 1]))} ${escText(o.unit || "")}</div>${o.series
        .map((s, i) => `<div class="tip-row"><i style="background:${s.color}"></i><span>${escText(s.label)}</span><b>${(shares[i][k] * 100).toFixed(1)}%</b></div>`)
        .join("")}`;
      placeTip(el, tipEl, (cx / W) * box.width, box.height / 2);
    };
    r.leave = () => {
      hx.setAttribute("hidden", "");
      const t = el.querySelector(":scope > .chart-tip");
      if (t) t.hidden = true;
    };
  }

  /* ------------------------------------------------------------------ Gauge */

  /** opts: value in [0, 1], baseline in [0, 1], label, lowLabel, highLabel */
  function gauge(el, opts, mode = "auto") {
    const r = host(el);
    r.draw = null;
    const W = 220;
    const H = 138;
    const cx = W / 2;
    const cy = 112;
    const R = 88;
    const at = (t, rad = R) => {
      const a = Math.PI * (1 - t);
      return [cx + rad * Math.cos(a), cy - rad * Math.sin(a)];
    };
    const arc = (t0, t1, rad = R) => {
      const [x0, y0] = at(t0, rad);
      const [x1, y1] = at(t1, rad);
      return `M${fx(x0)},${fx(y0)}A${rad},${rad} 0 0 1 ${fx(x1)},${fx(y1)}`;
    };
    const from = r.gaugeValue ?? 0.5;
    const to = clamp(opts.value, 0, 1);
    const tickMarks = [0, 0.25, 0.5, 0.75, 1]
      .map((t) => {
        const [x0, y0] = at(t, R + 9);
        const [x1, y1] = at(t, R + 4);
        return `<line x1="${fx(x0)}" y1="${fx(y0)}" x2="${fx(x1)}" y2="${fx(y1)}" />`;
      })
      .join("");
    const [bx0, by0] = at(opts.baseline ?? 0.5, R - 13);
    const [bx1, by1] = at(opts.baseline ?? 0.5, R + 13);
    el.innerHTML = `<svg class="gauge" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escText(opts.label || "Gauge")}">
      <defs><linearGradient id="g${r.id}" x1="0" x2="1"><stop offset="0" style="stop-color:var(--sell)" /><stop offset="0.5" style="stop-color:var(--border-strong)" /><stop offset="1" style="stop-color:var(--buy)" /></linearGradient></defs>
      <path d="${arc(0, 1)}" class="gauge-track" />
      <path d="${arc(0, 1)}" class="gauge-fill" style="stroke:url(#g${r.id})" />
      <g class="gauge-ticks">${tickMarks}</g>
      <line class="gauge-base" x1="${fx(bx0)}" y1="${fx(by0)}" x2="${fx(bx1)}" y2="${fx(by1)}" />
      <g class="gauge-needle"><line x1="${cx}" y1="${cy}" x2="${cx}" y2="${cy - R + 16}" /><circle cx="${cx}" cy="${cy}" r="5.5" /></g>
      <text class="gauge-end" x="${cx - R}" y="${cy + 24}" text-anchor="middle">${escText(opts.lowLabel || "Down")}</text>
      <text class="gauge-end" x="${cx + R}" y="${cy + 24}" text-anchor="middle">${escText(opts.highLabel || "Up")}</text>
    </svg>`;
    const needle = el.querySelector(".gauge-needle");
    const set = (v) => needle.setAttribute("transform", `rotate(${fx((v - 0.5) * 180)} ${cx} ${cy})`);
    if (motion(r, mode) === "static") set(to);
    else tween(r, 1100, (t) => set(lerp(from, to, t)), (t) => {
      // A little overshoot so the needle settles like a real dial.
      const c1 = 1.4;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
    });
    r.gaugeValue = to;
    r.drawn = true;
  }

  /* ------------------------------------------------------------------ Sparkline */

  function spark(el, values, { color = "var(--accent)", width = 64, height = 20 } = {}) {
    const v = values.filter(isNum);
    if (v.length < 2) {
      el.innerHTML = "";
      return;
    }
    const lo = Math.min(...v);
    const hi = Math.max(...v);
    const sx = (i) => 1 + (i / (v.length - 1)) * (width - 2);
    const sy = (x) => 2 + (1 - (x - lo) / (hi - lo || 1)) * (height - 4);
    const d = v.map((x, i) => `${i ? "L" : "M"}${fx(sx(i))},${fx(sy(x))}`).join("");
    const id = `s${++uid}`;
    el.innerHTML = `<svg class="spark" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
      <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:${color};stop-opacity:0.25" /><stop offset="1" style="stop-color:${color};stop-opacity:0" /></linearGradient></defs>
      <path d="${d}L${fx(sx(v.length - 1))},${height}L${fx(sx(0))},${height}Z" style="fill:url(#${id})" />
      <path d="${d}" style="fill:none;stroke:${color};stroke-width:1.25px;stroke-linejoin:round;stroke-linecap:round" />
      <circle cx="${fx(sx(v.length - 1))}" cy="${fx(sy(v[v.length - 1]))}" r="1.8" style="fill:${color}" />
    </svg>`;
  }

  /* ------------------------------------------------------------------ Count-up for headline numbers */

  function countUp(el, to, { dp = 1, ms = 900, prefix = "", suffix = "" } = {}) {
    const from = Number(el.dataset.v ?? 0);
    el.dataset.v = String(to);
    const fmt = new Intl.NumberFormat("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
    if (reduceMotion.matches || from === to) {
      el.innerHTML = `${prefix}${fmt.format(to)}${suffix}`;
      return;
    }
    let r = registry.get(el);
    if (!r) registry.set(el, (r = { id: ++uid }));
    tween(r, ms, (t) => (el.innerHTML = `${prefix}${fmt.format(lerp(from, to, t))}${suffix}`));
  }

  window.Charts = { line, heatmap, hbars, donut, histogram, gauge, spark, countUp, ticks };
})();
