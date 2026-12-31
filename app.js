/* LocalCast web dashboard. Renders /api/dashboard (localcast/webview.py) with plain DOM + SVG.
   Rules this file keeps: every string from the server is inserted as TEXT (textContent /
   createTextNode, never innerHTML) -- the digest is LLM-written; no inline handlers or styles
   in markup (the page ships a strict Content-Security-Policy); values arrive in SI and are
   converted here; times are formatted in the SITE's timezone, not the browser's. */
"use strict";
(() => {
  // The public copy on GitHub Pages (publish.py, v0.30.0): <html data-mode="public">, data from
  // data/<site>.json beside the page, nothing private or interactive in it.
  const PUBLIC = document.documentElement.dataset.mode === "public";
  const REFRESH_MS = PUBLIC ? 300000 : 60000;   // the public data changes every 15 min
  const SITE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  // the site shown first: "home" here; on the public page the first one data/sites.json lists (its
  // ids are public names, e.g. "portland" -- never the install's own ids)
  let HOME = "home";
  const S = {
    data: null, lastOk: 0, failing: false, error: "",
    units: pref("lc.units", ""), range: pref("lc.range", "48"), view: pref("lc.view", "chart"),
    hoverT: null,
    // which site is on screen: ?site= (bookmarkable) > the last one picked here > home
    site: initialSite(), sites: [], seq: 0,
    both: null,                    // [{site, i, data | error}] while "Both" is on screen
    // Ask LocalCast: kept here so the 60-s re-render keeps the draft, the answer and the caret
    ask: { draft: "", q: "", answer: "", error: "", meta: "", busy: false },
    // the briefing's Refresh, for the site it was pressed on
    brief: { site: null, busy: false, error: "" },
    // "now" (the forecast dashboard) or "history" -- from ?page=, so a History link is bookmarkable
    page: "now",
    // History: the period, its anchor date (null = today; site-local YYYY-MM-DD) and what's loaded
    hist: { range: pref("lc.hrange", "week"), end: null, view: pref("lc.hview", "chart"),
      data: null, key: "", busy: false, error: "", seq: 0, cache: new Map() },
  };
  let TZ = "America/New_York";
  let chartRO = null;
  let afterAttach = null;     // charts draw once the new tree is in the document (see render)

  function pref(k, d) { try { return localStorage.getItem(k) || d; } catch (e) { return d; } }
  function setPref(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
  function initialSite() {
    let q = null;
    try { q = new URLSearchParams(location.search).get("site"); } catch (e) { /* no URLSearchParams */ }
    const s = q || pref("lc.site", HOME);
    return SITE_RE.test(s) ? s : HOME;
  }
  const dashUrl = () => (PUBLIC ? `data/${encodeURIComponent(S.site)}.json`
    : S.site === "home" ? "/api/dashboard" : `/api/dashboard?site=${encodeURIComponent(S.site)}`);
  const HRANGE_IDS = ["day", "week", "month", "year"];
  function initialPage() {
    let q = null;
    try { q = new URLSearchParams(location.search); } catch (e) { return; }
    if (PUBLIC || q.get("page") !== "history") return;            // the public page has no History
    S.page = "history";
    if (S.site === "both") S.site = HOME;                         // History shows one site at a time
    if (HRANGE_IDS.includes(q.get("range"))) S.hist.range = q.get("range");
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.get("date") || "")) S.hist.end = q.get("date");
  }
  // the address bar follows what's on screen (replaceState: switching views doesn't pile up history)
  function syncUrl() {
    const q = [];
    if (S.site !== HOME) q.push(`site=${encodeURIComponent(S.site)}`);
    if (S.page === "history") {
      q.push("page=history", `range=${S.hist.range}`);
      if (S.hist.end) q.push(`date=${S.hist.end}`);
    }
    try { history.replaceState(null, "", q.length ? `?${q.join("&")}` : location.pathname); } catch (e) { /* file: or sandboxed */ }
  }
  initialPage();

  // ---------------------------------------------------------------- DOM helpers
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat(3)) {
      if (c == null || c === false) continue;
      n.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return n;
  }
  const NS = "http://www.w3.org/2000/svg";
  function sv(tag, attrs, ...kids) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    for (const c of kids.flat(3)) if (c != null) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return n;
  }

  // ---------------------------------------------------------------- units + time
  const units = () => S.units || (S.data && S.data.meta.units) || "imperial";
  const imp = () => units() !== "metric";
  const toT = (c) => (c == null ? null : imp() ? c * 9 / 5 + 32 : c);
  // toFixed keeps the sign of a value that rounds to zero ("-0°" at 31.8 F, "-0.3" C): drop it
  const nz = (s) => (/^-0(\.0+)?$/.test(s) ? s.slice(1) : s);
  const deg = (c, digits = 0) => (c == null ? "--" : `${nz(toT(c).toFixed(digits))}°`);
  // a signed whole number: never "+0" or "-0"
  const signed = (v, unit) => { const r = Math.round(v); return `${r > 0 ? "+" : ""}${r === 0 ? 0 : r}${unit}`; };
  const toW = (ms) => (ms == null ? null : imp() ? ms * 2.23694 : ms * 3.6);
  const wUnit = () => (imp() ? "mph" : "km/h");
  const wind = (ms) => (ms == null ? "--" : `${Math.round(toW(ms))} ${wUnit()}`);
  const pres = (mb) => (mb == null ? "--" : imp() ? `${(mb * 0.02953).toFixed(2)} inHg` : `${Math.round(mb)} hPa`);
  const rain = (mm) => (mm == null ? "--" : imp() ? `${(mm / 25.4).toFixed(2)} in` : `${mm.toFixed(1)} mm`);
  // a FORECAST amount, as precise as it deserves: hundredths of an inch only under a tenth, tenths
  // above, whole mm from 10 (forecasts run ~1.2-1.6x the gauge on wet days; units.rain_amount)
  const rainAmt = (mm) => {
    if (mm == null) return "--";
    if (imp()) { const x = mm / 25.4; return `${x < 0.095 ? x.toFixed(2) : x.toFixed(1)} in`; }
    return `${mm < 9.5 ? mm.toFixed(1) : mm.toFixed(0)} mm`;
  };
  const snowAmt = (cm) => (imp() ? `${(cm / 2.54).toFixed(1)} in` : `${Math.round(cm)} cm`);
  const WET_MM = 0.25;          // 0.01 in: less is a trace, shown as "<0.01 in"
  const MOD_MM_H = 2.5;         // 0.10 in an hour: moderate rain and up (NWS), the amount in bold
  // What one forecast hour or day will bring: {txt, say, snow, strong}, or null where no chance is
  // shown. Every chance shown gets an amount (v0.24.1, James: "why doesnt everything say how much
  // rain?" -- a 55% hour expecting 0.003 in was left blank and read as missing): a trace says so.
  const amountOf = (x, perHour) => {
    if (x.pop == null || x.pop < 10) return null;
    if (x.kind === "snow" && (x.snow || 0) >= (perHour ? 0.1 : 0.5)) {
      const t = snowAmt(x.snow);
      return { txt: t, say: `about ${t}`, snow: true, strong: false };
    }
    if ((x.mm || 0) < WET_MM) return { txt: imp() ? "<0.01 in" : "<0.3 mm", say: imp() ? "under 0.01 in" : "under 0.3 mm", snow: false, strong: false };
    const t = rainAmt(x.mm);
    return { txt: t, say: `about ${t}`, snow: false, strong: perHour && x.mm >= MOD_MM_H };
  };
  const pct = (p) => (p == null ? "--" : `${Math.round(p)}%`);
  const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  const compass = (d) => (d == null ? "" : COMPASS[Math.round((((d % 360) + 360) % 360) / 22.5) % 16]);

  const fmts = {};
  function fmt(opts) {
    const k = JSON.stringify(opts);
    return fmts[k] || (fmts[k] = new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts }));
  }
  const hourLbl = (ts) => fmt({ hour: "numeric" }).format(ts * 1000);
  const clock = (ts) => fmt({ hour: "numeric", minute: "2-digit" }).format(ts * 1000);
  const dow = (ts) => fmt({ weekday: "short" }).format(ts * 1000);
  const longDate = (ts) => fmt({ weekday: "long", month: "long", day: "numeric" }).format(ts * 1000);
  function isoDay(ts) {
    const p = {};
    for (const x of fmt({ year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ts * 1000)) p[x.type] = x.value;
    return `${p.year}-${p.month}-${p.day}`;
  }
  const hour24 = (ts) => Number(fmt({ hour: "numeric", hourCycle: "h23" }).format(ts * 1000));
  function ago(sec) {
    if (sec == null) return "";
    if (sec < 90) return "just now";
    if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
    if (sec < 86400 * 2) return `${Math.round(sec / 3600)} h ago`;
    return `${Math.round(sec / 86400)} days ago`;
  }

  // ---------------------------------------------------------------- weather icons (SVG)
  let maskSeq = 0;
  const CLOUD = "M17 47h30a11 11 0 0 0 0-22 15 15 0 0 0-28.6-4.6A12.5 12.5 0 0 0 17 47z";
  function sun(g, cx, cy, r) {
    const rays = [];
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      rays.push(`M${cx + Math.cos(a) * (r + 5)} ${cy + Math.sin(a) * (r + 5)}L${cx + Math.cos(a) * (r + 10)} ${cy + Math.sin(a) * (r + 10)}`);
    }
    g.append(sv("path", { d: rays.join(""), class: "i-ray" }), sv("circle", { cx, cy, r, class: "i-sun" }));
  }
  function moon(svg, g, cx, cy, r) {
    const id = `lcm${++maskSeq}`;
    svg.append(sv("defs", null, sv("mask", { id }, sv("rect", { width: 64, height: 64, fill: "#fff" }),
      sv("circle", { cx: cx + r * 0.55, cy: cy - r * 0.45, r: r * 0.85, fill: "#000" }))));
    g.append(sv("circle", { cx, cy, r, class: "i-moon", mask: `url(#${id})` }));
  }
  function icon(kind, day = true, size = 32) {
    const s = sv("svg", { viewBox: "0 0 64 64", width: size, height: size, "aria-hidden": "true", focusable: "false" });
    const g = sv("g");
    const sky = (cx, cy, r) => (day ? sun(g, cx, cy, r) : moon(s, g, cx, cy, r));
    const cloud = (dy = 0, cls = "i-cloud", sc = 1, dx = 0) =>
      sv("path", { d: CLOUD, class: cls, transform: `translate(${dx + 32 * (1 - sc)} ${dy + 34 * (1 - sc)}) scale(${sc})` });
    const drops = (cls) => sv("path", { d: "M24 52l-3 7M34 52l-3 7M44 52l-3 7", class: cls });
    switch (kind) {
      case "clear": sky(32, 32, day ? 13 : 16); break;
      case "partly": sky(22, 22, day ? 10 : 12); g.append(cloud(4, "i-cloud", 0.82, 6)); break;
      case "cloudy": g.append(cloud(-6, "i-cloud2", 0.72, 10), cloud(4)); break;
      case "rain": g.append(cloud(-5), drops("i-drop")); break;
      case "storm": g.append(cloud(-5, "i-cloud2"), sv("path", { d: "M33 44l-7 11h6l-3 9 10-13h-6l4-7z", class: "i-bolt" })); break;
      case "snow": g.append(cloud(-5), sv("path", { d: "M24 53v6M21 56h6M34 53v6M31 56h6M44 53v6M41 56h6", class: "i-flake" })); break;
      case "fog": g.append(cloud(-9, "i-cloud", 0.8, 0), sv("path", { d: "M14 46h36M18 53h32M14 60h28", class: "i-fog" })); break;
      case "sunrise": case "sunset": {
        const clip = `lcc${++maskSeq}`;
        s.append(sv("defs", null, sv("clipPath", { id: clip }, sv("rect", { width: 64, height: 45 }))));
        g.append(sv("circle", { cx: 32, cy: 45, r: 13, class: "i-sun", "clip-path": `url(#${clip})` }),
          sv("path", { d: "M10 46h44", class: "i-horizon" }),
          sv("path", { d: kind === "sunrise" ? "M32 25V9M26 15l6-6 6 6" : "M32 9v16M26 19l6 6 6-6", class: "i-horizon" }));
        break;
      }
      default: g.append(cloud());
    }
    s.append(g);
    return s;
  }

  // ---------------------------------------------------------------- scales + chart parts
  function niceTicks(min, max, n = 4) {
    if (!isFinite(min) || !isFinite(max)) return [0, 1];
    if (max - min < 1e-9) { min -= 1; max += 1; }
    const raw = (max - min) / n, mag = 10 ** Math.floor(Math.log10(raw)), e = raw / mag;
    const step = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag;
    const out = [];
    for (let v = Math.floor(min / step) * step; v <= Math.ceil(max / step) * step + step / 2; v += step) out.push(+v.toFixed(6));
    return out;
  }
  function linePath(pts) {
    let d = "", pen = false;
    for (const p of pts) {
      if (p == null || p[1] == null || !isFinite(p[1])) { pen = false; continue; }
      d += `${pen ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`;
      pen = true;
    }
    return d;
  }
  function bandPath(rows, X, Y) {
    let d = "", seg = [];
    const flush = () => {
      if (seg.length > 1) {
        d += "M" + seg.map((r) => `${X(r.t).toFixed(1)} ${Y(toT(r.hi)).toFixed(1)}`).join("L");
        d += "L" + seg.slice().reverse().map((r) => `${X(r.t).toFixed(1)} ${Y(toT(r.lo)).toFixed(1)}`).join("L") + "Z";
      }
      seg = [];
    };
    for (const r of rows) (r.lo != null && r.hi != null ? seg.push(r) : flush());
    flush();
    return d;
  }
  function barPath(x, y, w, h, r = 4) {
    r = Math.max(0, Math.min(r, w / 2, h));
    return `M${x} ${y + h}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h}Z`;
  }

  // ---------------------------------------------------------------- charts (small multiples, one crosshair)
  function buildCharts(host, tip) {
    host.replaceChildren();
    const d = S.data, now = d.meta.generated_at;
    const span = S.range === "168" ? 168 : 48, past = S.range === "168" ? 24 : 12;
    const x0 = now - past * 3600, x1 = now + span * 3600;
    const hours = d.hours.filter((h) => h.t >= x0 && h.t <= x1);
    const recent = (d.recent || []).filter((r) => r.t >= x0 && r.t < now - 900);
    if (d.now.temp != null && d.now.ts && d.now.ts > now - 1800) recent.push({ t: Math.min(d.now.ts, now), temp: d.now.temp, rh: d.now.rh });
    if (!hours.length) { host.append(el("p", { class: "sub", text: "Warming up — collecting data…" })); return; }
    const W = Math.max(300, Math.round(host.clientWidth || 640));
    const M = { l: 40, r: 12 };
    const X = (t) => M.l + ((t - x0) / (x1 - x0)) * (W - M.l - M.r);
    const parts = [];

    function frame(title, height, yTicks, fmtTick, withX, keys, top = 8) {
      const bottom = withX ? 24 : 6, H = height + top + bottom;
      const svg = sv("svg", { class: "chart", width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": title });
      const y0 = yTicks[0], y1 = yTicks[yTicks.length - 1];
      const Y = (v) => top + height - ((v - y0) / (y1 - y0 || 1)) * height;
      for (const v of yTicks) {
        svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: Y(v), y2: Y(v), class: "c-grid" }),
          sv("text", { x: M.l - 6, y: Y(v) + 3.5, "text-anchor": "end" }, fmtTick(v)));
      }
      // local midnights: day boundaries as hairlines, named on the bottom axis
      for (let t = Math.ceil(x0 / 3600) * 3600; t <= x1; t += 3600) {
        if (hour24(t) !== 0) continue;
        svg.append(sv("line", { x1: X(t), x2: X(t), y1: top, y2: top + height, class: "c-day" }));
      }
      if (withX) {
        svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: top + height, y2: top + height, class: "c-axis" }));
        const stepH = span === 48 ? (W < 560 ? 12 : 6) : 24;
        for (let t = Math.ceil(x0 / 3600) * 3600; t <= x1; t += 3600) {
          const h = hour24(t);
          if (h % stepH !== 0) continue;
          const x = X(t);
          if (x < M.l + 14 || x > W - M.r - 14) continue;
          svg.append(sv("text", { x, y: top + height + 17, "text-anchor": "middle", class: h === 0 ? "lbl" : null },
            h === 0 ? dow(t) : span === 48 ? hourLbl(t) : ""));
        }
      }
      const nowX = X(now);
      svg.append(sv("line", { x1: nowX, x2: nowX, y1: top, y2: top + height, class: "c-now" }));
      const cross = sv("line", { x1: 0, x2: 0, y1: top, y2: top + height, class: "c-cross", visibility: "hidden" });
      svg.append(cross);
      const block = el("div", { class: "chart-block" },
        el("div", { class: "legend" }, el("span", { class: "ttl-t" }, el("b", { text: title })), keys || []), svg);
      host.append(block);
      const part = { svg, Y, cross, dots: [], top, height };
      parts.push(part);
      return part;
    }

    // temperature: observed past (grey) + forecast (accent) + likely range (wash)
    const tvals = [];
    for (const h of hours) for (const v of [h.temp, h.lo, h.hi]) if (v != null) tvals.push(toT(v));
    for (const r of recent) if (r.temp != null) tvals.push(toT(r.temp));
    const tt = niceTicks(Math.min(...tvals), Math.max(...tvals), 4);
    const T = frame("Temperature", 150, tt, (v) => `${v}°`, false, [
      el("span", null, el("i", { class: "key-line k-hist" }), "Observed"),
      el("span", null, el("i", { class: "key-line k-fc" }), "Forecast"),
      el("span", null, el("i", { class: "key-wash k-band" }), "Likely range (80%)"),
    ], 18);
    const band = bandPath(hours, X, T.Y);
    if (band) T.svg.insertBefore(sv("path", { d: band, class: "c-band" }), T.cross);
    T.svg.insertBefore(sv("path", { d: linePath(recent.map((r) => [X(r.t), T.Y(toT(r.temp))])), class: "c-hist" }), T.cross);
    T.svg.insertBefore(sv("path", { d: linePath(hours.map((h) => [X(h.t), h.temp == null ? null : T.Y(toT(h.temp))])), class: "c-fc" }), T.cross);
    // label the extremes of the visible forecast -- selectively, never every point
    const fut = hours.filter((h) => h.t >= now - 1800 && h.temp != null);
    if (fut.length) {
      const hi = fut.reduce((a, b) => (b.temp > a.temp ? b : a)), lo = fut.reduce((a, b) => (b.temp < a.temp ? b : a));
      for (const [h, above] of [[hi, true], [lo, false]]) {
        const x = X(h.t), y = T.Y(toT(h.temp));
        T.svg.insertBefore(sv("circle", { cx: x, cy: y, r: 4, class: "c-dot" }), T.cross);
        let lx = Math.min(Math.max(x, M.l + 16), W - M.r - 16), ly = above ? y - 9 : y + 17, anchor = "middle";
        if (ly < T.top + 10 || ly > T.top + T.height + 4) {        // no room above/below: go beside
          const right = x < W - M.r - 40;
          lx = right ? x + 8 : x - 8; ly = y + 4; anchor = right ? "start" : "end";
        }
        T.svg.insertBefore(sv("text", { x: lx, y: ly, "text-anchor": anchor, class: "lbl" }, deg(h.temp)), T.cross);
      }
    }
    const tDot = sv("circle", { r: 4.5, class: "c-dot", visibility: "hidden" });
    T.svg.append(tDot, sv("text", { x: X(now), y: T.top - 6, "text-anchor": "middle", class: "lbl" }, "Now"));
    T.dots.push({ dot: tDot, y: (p) => (p.temp == null ? null : T.Y(toT(p.temp))) });

    // chance of rain: hourly columns (6-hourly max over 7 days, so bars stay readable)
    const R = frame("Chance of rain", 64, [0, 50, 100], (v) => `${v}%`, false, null);
    const bin = span === 48 ? 1 : 6, slotW = ((W - M.l - M.r) / (x1 - x0)) * 3600 * bin;
    const bw = Math.max(2, Math.min(24, slotW - 2));
    let maxBar = null, anyRain = false;
    for (let i = 0; i < hours.length; i += bin) {
      const grp = hours.slice(i, i + bin).filter((h) => h.pop != null);
      if (!grp.length) continue;
      const p = Math.max(...grp.map((h) => h.pop));
      const x = X(grp[0].t) - (bin === 1 ? bw / 2 : 0);
      if (p >= 1) {
        anyRain = true;
        const y = R.Y(p);
        R.svg.insertBefore(sv("path", { d: barPath(x, y, bw, R.Y(0) - y), class: "c-bar" }), R.cross);
      }
      if (!maxBar || p > maxBar.p) maxBar = { p, x: x + bw / 2 };
    }
    if (maxBar && maxBar.p >= 20) {
      R.svg.insertBefore(sv("text", { x: Math.min(Math.max(maxBar.x, M.l + 14), W - M.r - 14), y: R.Y(maxBar.p) - 5, "text-anchor": "middle", class: "lbl" }, pct(maxBar.p)), R.cross);
    }
    if (!anyRain) R.svg.append(sv("text", { x: (M.l + W - M.r) / 2, y: R.top + R.height / 2 + 4, "text-anchor": "middle" }, "No rain in the forecast"));

    // how much rain: per hour (48 h) or per 6 hours (7 days) -- how heavy, not just how likely.
    // Its own chart (one measure per axis), drawn only when the forecast brings a measurable amount.
    // The axis never tops out below moderate rain (0.10 in an hour), so drizzle stays small.
    // Binned exactly as the chance-of-rain columns above, so the two line up.
    if (hours.reduce((s, h) => s + (h.mm || 0), 0) >= WET_MM) {
      const toR = (mm) => (imp() ? mm / 25.4 : mm);
      const sums = [];
      for (let i = 0; i < hours.length; i += bin) {
        const grp = hours.slice(i, i + bin);
        sums.push({ t: grp[0].t, mm: grp.reduce((s, h) => s + (h.mm || 0), 0) });
      }
      const top = Math.max(toR(MOD_MM_H * bin), ...sums.map((s) => toR(s.mm)));
      const A = frame(`Rain amount (${imp() ? "in" : "mm"} ${bin === 1 ? "per hour" : "per 6 hours"})`, 56,
        niceTicks(0, top, 2), (v) => (imp() ? `${+v.toFixed(2)}` : `${v}`), false, null, 16);
      let most = null;
      for (const s of sums) {
        if (s.mm < 0.05) continue;
        const x = X(s.t) - (bin === 1 ? bw / 2 : 0);
        const hgt = Math.max(1.5, A.Y(0) - A.Y(toR(s.mm))), y = A.Y(0) - hgt;
        A.svg.insertBefore(sv("path", { d: barPath(x, y, bw, hgt, Math.min(4, bw / 2)), class: "c-bar" }), A.cross);
        if (!most || s.mm > most.mm) most = { mm: s.mm, x: x + bw / 2, y };
      }
      if (most && most.mm >= WET_MM) {
        A.svg.insertBefore(sv("text", { x: Math.min(Math.max(most.x, M.l + 18), W - M.r - 18), y: most.y - 5, "text-anchor": "middle", class: "lbl" }, rainAmt(most.mm)), A.cross);
      }
    }

    // humidity: observed past (grey) + forecast (accent), like temperature; dew point in the hover
    const Hm = frame("Humidity (%)", 56, [0, 50, 100], (v) => `${v}%`, false, null);
    Hm.svg.insertBefore(sv("path", { d: linePath(recent.map((r) => [X(r.t), r.rh == null ? null : Hm.Y(r.rh)])), class: "c-hist" }), Hm.cross);
    Hm.svg.insertBefore(sv("path", { d: linePath(hours.map((h) => [X(h.t), h.rh == null ? null : Hm.Y(h.rh)])), class: "c-fc" }), Hm.cross);
    const hDot = sv("circle", { r: 4.5, class: "c-dot", visibility: "hidden" });
    Hm.svg.append(hDot);
    Hm.dots.push({ dot: hDot, y: (p) => (p.rh == null ? null : Hm.Y(p.rh)) });

    // wind: sustained (accent) + gusts (series 2), one axis
    const wv = [];
    for (const h of hours) for (const v of [h.wind, h.gust]) if (v != null) wv.push(toW(v));
    const wt = niceTicks(0, Math.max(5, ...wv), 3);
    const Wn = frame(`Wind (${wUnit()})`, 84, wt, (v) => `${v}`, true, [
      el("span", null, el("i", { class: "key-line k-fc" }), "Sustained"),
      el("span", null, el("i", { class: "key-line k-gust" }), "Gusts"),
    ]);
    Wn.svg.insertBefore(sv("path", { d: linePath(hours.map((h) => [X(h.t), h.gust == null ? null : Wn.Y(toW(h.gust))])), class: "c-gust" }), Wn.cross);
    Wn.svg.insertBefore(sv("path", { d: linePath(hours.map((h) => [X(h.t), h.wind == null ? null : Wn.Y(toW(h.wind))])), class: "c-fc" }), Wn.cross);
    const wDot = sv("circle", { r: 4.5, class: "c-dot", visibility: "hidden" });
    Wn.svg.append(wDot);
    Wn.dots.push({ dot: wDot, y: (p) => (p.pt === "fc" && p.wind != null ? Wn.Y(toW(p.wind)) : null) });

    // hover/keyboard targets: forecast hours + observed history, snapped by x
    const pts = [
      ...recent.map((r) => ({ pt: "obs", t: r.t, temp: r.temp, rh: r.rh })),
      ...hours.filter((h) => h.t >= now - 1800).map((h) => ({ ...h, pt: "fc" })),   // pt, not kind: h.kind is the weather
    ].sort((a, b) => a.t - b.t);
    host._crosshair = { pts, X, parts, M, W };
  }

  function showCross(host, tip, idx, px, py) {
    const c = host._crosshair;
    if (!c || !c.pts.length) return;
    idx = Math.max(0, Math.min(c.pts.length - 1, idx));
    const p = c.pts[idx], x = c.X(p.t);
    S.hoverT = p.t;
    for (const part of c.parts) {
      part.cross.setAttribute("x1", x); part.cross.setAttribute("x2", x);
      part.cross.setAttribute("visibility", "visible");
      for (const { dot, y } of part.dots) {
        const yy = y(p);
        if (yy == null) { dot.setAttribute("visibility", "hidden"); continue; }
        dot.setAttribute("cx", x); dot.setAttribute("cy", yy); dot.setAttribute("visibility", "visible");
      }
    }
    const rows = [el("div", { class: "when", text: `${dow(p.t)} ${p.pt === "obs" ? clock(p.t - 1800) : hourLbl(p.t)}` })];
    const row = (key, val, label) => el("div", { class: "row" }, key, el("b", { text: val }), el("span", { class: "l", text: label }));
    if (p.pt === "obs") {
      rows.push(row(el("i", { class: "key-line k-hist" }), deg(p.temp), "observed"));
      if (p.rh != null) rows.push(row(el("i", { class: "key-line k-hist" }), pct(p.rh), "humidity"));
    } else {
      if (p.text) rows.push(el("div", { class: "row" }, icon(p.kind, p.day, 18), el("span", { text: p.text })));
      rows.push(row(el("i", { class: "key-line k-fc" }), deg(p.temp),
        p.lo != null && p.hi != null ? `range ${deg(p.lo)}–${deg(p.hi)}` : "forecast"));
      rows.push(row(el("i", { class: "key-wash k-bar" }), pct(p.pop), (p.mm || 0) >= WET_MM ? `chance · ${rainAmt(p.mm)} this hour` : "chance of rain"));
      if (p.rh != null) rows.push(row(el("i", { class: "key-line k-fc" }), pct(p.rh), p.dew != null ? `humidity · dew point ${deg(p.dew)}` : "humidity"));
      rows.push(row(el("i", { class: "key-line k-fc" }), wind(p.wind), `wind ${compass(p.dir)}${p.gust != null ? ` · gusts ${Math.round(toW(p.gust))}` : ""}`));
    }
    if (tip._t !== S.hoverT || !tip.classList.contains("show")) { tip.replaceChildren(...rows); tip._t = S.hoverT; }
    tip.classList.add("show");
    const box = host.getBoundingClientRect();
    const tw = tip.offsetWidth || 180, th = tip.offsetHeight || 100;
    let left = px != null ? px + 14 : x + 14;
    if (left + tw > box.width) left = (px != null ? px : x) - tw - 14;
    let top = py != null ? py - th / 2 : 30;
    top = Math.max(0, Math.min(top, host.offsetHeight - th));
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${top}px`;
  }
  function hideCross(host, tip) {
    const c = host._crosshair;
    S.hoverT = null; tip._t = null;
    tip.classList.remove("show");
    if (!c) return;
    for (const part of c.parts) {
      part.cross.setAttribute("visibility", "hidden");
      for (const { dot } of part.dots) dot.setAttribute("visibility", "hidden");
    }
  }
  const nearestT = (c, t) => c.pts.reduce((b, p, i) => (Math.abs(p.t - t) < Math.abs(c.pts[b].t - t) ? i : b), 0);
  function nearest(c, px) {
    let best = 0, bd = Infinity;
    c.pts.forEach((p, i) => { const dd = Math.abs(c.X(p.t) - px); if (dd < bd) { bd = dd; best = i; } });
    return best;
  }

  function hourlyTable() {
    const d = S.data, now = d.meta.generated_at, span = S.range === "168" ? 168 : 48;
    const rows = d.hours.filter((h) => h.t >= now - 1800 && h.t <= now + span * 3600);
    return el("div", { class: "tbl-wrap" }, el("table", null,
      el("thead", null, el("tr", null, ["Time", "Conditions", "Temp", "Likely range", "Rain", "Amount", "Wind", "Gusts", "Humidity"]
        .map((t) => el("th", { scope: "col", text: t })))),
      el("tbody", null, rows.map((h) => el("tr", null,
        el("td", { text: `${dow(h.t)} ${hourLbl(h.t)}` }), el("td", { text: h.text || "" }), el("td", { text: deg(h.temp) }),
        el("td", { text: h.lo != null && h.hi != null ? `${deg(h.lo)}–${deg(h.hi)}` : "" }), el("td", { text: pct(h.pop) }),
        el("td", { text: !h.mm ? "" : h.mm >= WET_MM ? rainAmt(h.mm) : imp() ? "<0.01 in" : "<0.3 mm" }),
        el("td", { text: `${wind(h.wind)} ${compass(h.dir)}` }),
        el("td", { text: h.gust != null ? wind(h.gust) : "" }), el("td", { text: pct(h.rh) }))))));
  }

  // ---------------------------------------------------------------- sections
  function seg(label, options, current, onPick) {
    return el("div", { class: "seg", role: "group", "aria-label": label },
      options.map(([v, t]) => el("button", { type: "button", "aria-pressed": String(v === current), text: t, onclick: () => onPick(v) })));
  }

  // the site switcher (only when this install runs more than one site)
  function siteSwitch() {
    if (S.sites.length < 2) return null;
    const opts = S.sites.map((s) => [s.id, s.name]);
    // side by side (two series slots) -- on the forecast page; History shows one site at a time
    if (S.sites.length === 2 && S.page !== "history") opts.push(["both", "Both"]);
    return seg("Site", opts, S.site, pickSite);
  }
  function pickSite(id) {
    if (id === S.site || !SITE_RE.test(id)) return;
    const name = id === "both" ? "both sites" : (S.sites.find((s) => s.id === id) || {}).name || id;
    S.site = id; setPref("lc.site", id);
    S.data = null; S.both = null; S.failing = false; S.hoverT = null;
    syncUrl();
    if (S.page === "history") { loadHistory(); load(); return; }
    document.getElementById("app").replaceChildren(el("div", { class: "wrap" },
      el("header", { class: "top" }, el("div", null), el("div", { class: "top-right" }, siteSwitch())),
      el("p", { class: "boot", text: `Loading ${name}…` })));
    load();
  }

  // History needs a server that has /api/history (v0.11+): app.js is read from disk per request,
  // so this page can be newer than the engine that is running until LocalCast restarts
  const hasHistory = () => S.page === "history" || !!(S.data ? S.data.history
    : (S.both || []).some((x) => x.data && x.data.history));
  function pageSwitch() {
    if (!hasHistory()) return null;
    return seg("Page", [["now", "Forecast"], ["history", "History"]], S.page, pickPage);
  }
  function pickPage(p) {
    if (p === S.page) return;
    S.page = p; S.hoverT = null;
    if (p === "history" && S.site === "both") {       // History shows one site: start with home
      S.site = HOME; setPref("lc.site", HOME); S.both = null; S.data = null;
      load();
    }
    syncUrl();
    if (p === "history") loadHistory();
    else if (S.site === "both" ? !S.both : !S.data) load();
    render();
  }
  function openHistoryDay(date) {
    S.page = "history"; S.hist.range = "day"; S.hist.end = date >= todayIso() ? null : date;
    if (S.site === "both") { S.site = HOME; S.both = null; S.data = null; load(); }
    syncUrl(); loadHistory(); render();
    window.scrollTo(0, 0);
  }

  function header(d) {
    const lvl = d.meta.worst_health;
    const nWarn = d.health.filter((c) => c.level === "warn").length, nErr = d.health.filter((c) => c.level === "error").length;
    const status = nErr ? `${nErr} problem${nErr > 1 ? "s" : ""}` : nWarn ? `${nWarn} warning${nWarn > 1 ? "s" : ""}` : "All systems normal";
    return el("header", { class: "top" },
      el("div", null, el("h1", { text: d.meta.locale || d.meta.site }),
        el("div", { class: "where", text: `${d.meta.locale ? `${d.meta.site} · ` : ""}${longDate(d.meta.generated_at)}` })),
      el("div", { class: "top-right" },
        pageSwitch(),
        siteSwitch(),
        PUBLIC ? null : el("a", { class: "pill", href: "#health" }, el("i", { class: `dot lvl-${lvl}` }), status),
        el("span", { class: "sub", text: `Updated ${clock(d.meta.generated_at)}` }),
        seg("Units", [["imperial", "°F"], ["metric", "°C"]], units(), (v) => { S.units = v; setPref("lc.units", v); render(); })));
  }

  // How much better the next 24 h of temperature has scored than the reference forecast (Tempest's),
  // from the accuracy card's own 30-day buckets, each weighted by the hours it covers: the 0-3 h
  // bucket is 3 of those 24 hours, 12-24 h is 12. The 7-day "improvement" overstates the near term.
  const NEAR_H = { "0-3": 3, "3-6": 3, "6-12": 6, "12-24": 12 };
  function nearGain(d) {
    const row = (d.accuracy || []).find((a) => a.var === "air_temp_c");
    let s = 0, r = 0, h = 0;
    for (const b of (row && row.buckets) || []) {
      const w = NEAR_H[b.bucket];
      if (w && b.score != null && b.ref_score != null) { s += w * b.score; r += w * b.ref_score; h += w; }
    }
    if (h < 12 || !r) return null;                  // too little of the 24 h scored yet
    const g = Math.round((1 - s / r) * 100);
    return g >= 1 ? `${g}% more accurate than the ${(row.vs || "Tempest forecast").replace(/^the /i, "")}` : null;
  }

  const stat = (k, v, tag) => el("div", { class: "stat" }, el("div", { class: "k" }, k, tag || null), el("div", { class: "v" }, v));

  function hero(d) {
    const n = d.now, m = d.meta;
    const arrow = n.dir == null ? null : sv("svg", { viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": "true" },
      sv("path", { d: "M8 1l4 12-4-3-4 3z", class: "i-arrow", transform: `rotate(${(n.dir + 180) % 360} 8 8)` }));
    const stale = n.age_s != null && n.age_s > 1800;
    const gain = n.source_temp_ml ? nearGain(d) : null;
    return el("section", { class: "card", "aria-labelledby": "now-h" },
      el("h2", { id: "now-h", text: "Now" }),
      el("div", { class: "hero" },
        el("div", { class: "hero-main" }, el("div", { class: "hero-icon" }, icon(n.kind, n.day, 88)),
          el("div", null, el("div", { class: "hero-temp", text: deg(n.temp) }),
            el("div", { class: "hero-cond", text: n.text || "" }),
            el("div", { class: "hero-hl", text: `Feels like ${deg(n.feels)} · H ${deg(n.hi)} · L ${deg(n.lo)}${n.uv != null && n.day ? ` · UV ${Math.round(n.uv)}` : ""}` }))),
        el("div", { class: "stats" },
          stat("Humidity", pct(n.rh)), stat("Dew point", deg(n.dew)),
          stat("Wind", el("span", null, arrow, wind(n.wind)), n.wind_from_forecast ? el("span", { class: "tag", title: "The station anemometer reads far below every model, so this is the forecast wind", text: "forecast" }) : null),
          stat("Pressure", pres(n.pressure)),
          stat("Sunrise", m.sunrise ? clock(m.sunrise) : "--"), stat("Sunset", m.sunset ? clock(m.sunset) : "--")),
        el("div", { class: "hero-foot" },
          el("span", null, el("i", { class: `dot ${stale ? "lvl-warn" : "lvl-ok"}` }), ` Station reading ${ago(n.age_s)}${stale ? " — stale" : ""}`),
          n.source_temp ? el("span", { class: "ml" }, `Next 24 h temperature: ${n.source_temp}`, n.source_temp_ml ? el("span", { class: "tag", text: "ML" }) : null,
            gain ? el("span", { title: "Average error over the next 24 hours of forecasts, scored against the station for the last 30 days (Accuracy card)", text: `${gain} over the last 30 days` }) : null) : null,
          m.wind_sensor_suspect ? el("span", { text: "Wind is forecast: the station anemometer reads far below every model" }) : null,
          // the radar nowcast (v0.31.0): shown once there's a real chance, not "2%" all day
          d.nowcast && d.nowcast.p >= 0.1 ? el("span", { title: "From the radar's echoes and their motion, plus the weather models, for the hour after the radar frame", text: `Rain in the next hour (radar): ${Math.round(d.nowcast.p * 100)}%` }) : null)));
  }

  // Tomorrow, right below Now (James 2026-11-21): the 10-day list's next day, with its strongest wind
  // and the hours rain is most likely taken from the hourly forecast (wind isn't in the day rows)
  function tomorrow(d) {
    const today = isoDay(d.meta.generated_at);
    const x = (d.days || []).find((y) => y.date > today);
    if (!x) return null;
    const hrs = (d.hours || []).filter((h) => isoDay(h.t) === x.date);
    const top = (k) => { const v = hrs.map((h) => h[k]).filter((v) => v != null); return v.length ? Math.max(...v) : null; };
    const a = amountOf(x, false);
    const gust = top("gust"), wmax = top("wind");
    const wet = hrs.filter((h) => (h.pop || 0) >= 50);
    const when = wet.length ? `${a && a.snow ? "Snow" : "Rain"} most likely ${hourLbl(wet[0].t)}–${hourLbl(wet[wet.length - 1].t + 3600)}` : null;
    return el("section", { class: "card tmrw", "aria-labelledby": "tmrw-h" },
      el("div", { class: "card-head" }, el("h2", { id: "tmrw-h", text: "Tomorrow" }),
        el("span", { class: "sub", text: hrs.length ? longDate(hrs[0].t) : x.dow })),
      el("div", { class: "hero" },
        el("div", { class: "hero-main" }, el("div", { class: "tmrw-icon" }, icon(x.kind, true, 64)),
          el("div", null,
            el("div", { class: "tmrw-temp", "aria-label": `High ${deg(x.hi)}, low ${deg(x.lo)}` },
              deg(x.hi), el("span", { class: "tmrw-lo", text: ` / ${deg(x.lo)}` })),
            el("div", { class: "hero-cond", text: x.text || "" }))),
        el("div", { class: "stats" },
          stat(a && a.snow ? "Chance of snow" : "Chance of rain", pct(x.pop)),
          stat(a && a.snow ? "Snow" : "Rain", a ? a.txt : "None"),
          stat("Strongest wind", wmax == null ? "--" : [wind(wmax),
            gust != null && gust > wmax ? el("small", { text: `gusts ${wind(gust)}` }) : null]),
          stat("Humidity", pct(x.rh))),
        when ? el("div", { class: "hero-foot", text: when }) : null));
  }

  function hazards(d) {
    if (!d.hazards.length) return null;
    const txt = (h) => {
      if (h.kind === "freeze") return `Low ${deg(h.value_c)} · ${dow(h.at)} ${hourLbl(h.at)}`;
      if (h.kind === "wind") return `${wind(h.value_ms)} · ${dow(h.at)} ${hourLbl(h.at)}`;
      if (h.kind === "rain") return `${pct(h.pop)} · from ${hourLbl(h.at)}${(h.mm || 0) >= WET_MM ? ` · about ${rainAmt(h.mm)}` : ""}`;
      if (h.kind === "snow") return `${imp() ? `${(h.cm / 2.54).toFixed(1)} in` : `${h.cm} cm`}${h.at ? ` · from ${hourLbl(h.at)}` : ""}`;
      if (h.kind === "nws") return `NWS${h.until ? ` · until ${dow(h.until)} ${hourLbl(h.until)}` : ""}`;
      return "";
    };
    const lvl = (h) => (h.kind === "nws" && (h.severity === "Extreme" || h.severity === "Severe") ? "lvl-error" : "lvl-warn");
    return el("div", { class: "hazards", role: "list", "aria-label": "Weather alerts" }, d.hazards.map((h) =>
      el("div", { class: "hazard", role: "listitem" }, el("i", { class: `dot ${lvl(h)}` }), el("b", { text: h.title }), el("span", { class: "sub", text: txt(h) }))));
  }

  // unusual weather (events.py): the detection is arithmetic, the explanation is Claude's -- text only.
  // `events` is absent from a server older than v0.10, so everything here tolerates its absence.
  const HAPPEN_SUB = "Unusual weather, last 24 h";
  function evItem(e, who) {
    return el("li", null,
      el("div", { class: "ev-t" }, who ? key(who.i) : null, el("b", { text: `${who ? `${who.site.name}: ` : ""}${e.title || ""}` }),
        el("span", { class: "sub", text: e.at ? `${dow(e.at)} ${clock(e.at)}` : "" })),
      e.text ? el("p", { text: e.text }) : null);
  }
  function happenings(d) {
    const evs = (d.events || []).filter((e) => e && e.title);
    if (!evs.length) return null;
    return el("section", { class: "card happen", "aria-labelledby": "ev-h" },
      el("div", { class: "card-head" }, el("h2", { id: "ev-h", text: "What just happened" }), el("span", { class: "sub", text: HAPPEN_SUB })),
      el("ul", { class: "events" }, evs.map((e) => evItem(e))));
  }
  function happeningsBoth(list) {
    const rows = [];
    for (const x of list) for (const e of ((x.data && x.data.events) || [])) if (e && e.title) rows.push([e, x]);
    if (!rows.length) return null;
    rows.sort((a, b) => (b[0].at || 0) - (a[0].at || 0));
    return el("section", { class: "card happen", "aria-labelledby": "ev-h" },
      el("div", { class: "card-head" }, el("h2", { id: "ev-h", text: "What just happened" }), el("span", { class: "sub", text: HAPPEN_SUB })),
      el("ul", { class: "events" }, rows.slice(0, 6).map(([e, x]) => evItem(e, x))));
  }

  // a raindrop marks the chance of rain, so it can't be mistaken for the humidity beside it
  const drop = () => sv("svg", { class: "drop", viewBox: "0 0 10 13", "aria-hidden": "true" },
    sv("path", { d: "M5 .6C5 .6 1 5.6 1 8.4a4 4 0 0 0 8 0C9 5.6 5 .6 5 .6Z" }));
  const rainKey = () => el("div", { class: "mini-key", "aria-hidden": "true" },
    el("span", null, drop(), "Chance of rain"), el("span", null, el("b", { class: "rh", text: "%" }), "Humidity"));
  function strip(d) {
    const now = d.meta.generated_at;
    const rows = d.hours.filter((h) => h.t >= now - 1800).slice(0, 25);
    const cells = [];
    const sunEv = [[d.meta.sunrise, "Sunrise"], [d.meta.sunset, "Sunset"]].filter(([t]) => t);
    // tomorrow's events land ~24 h later; good enough for the strip's 24-hour window
    for (const [t, name] of sunEv.slice()) sunEv.push([t + 86400, name]);
    // the amount row appears only when some hour brings a measurable amount (otherwise it's blank space)
    const anyAmt = rows.some((h) => amountOf(h, true));
    const amtCell = (a) => el("div", { class: `amt${a && a.strong ? " strong" : ""}`, text: a ? a.txt : "" });
    rows.forEach((h, i) => {
      const live = i === 0 && d.now.temp != null;
      const rh = live && d.now.rh != null ? d.now.rh : h.rh, rainy = h.pop != null && h.pop >= 10;
      const when = i === 0 ? "Now" : hourLbl(h.t), temp = deg(live ? d.now.temp : h.temp);
      const a = amountOf(h, true);
      const wet = rainy ? `, ${pct(h.pop)} chance of ${a && a.snow ? "snow" : "rain"}${a ? ` (${h.text ? `${h.text.toLowerCase()}, ` : ""}${a.say})` : ""}` : "";
      cells.push(el("div", { class: `hr${i === 0 ? " now" : ""}`, role: "listitem",
          "aria-label": `${when}: ${temp}${wet}${rh != null ? `, humidity ${pct(rh)}` : ""}` },
        el("div", { class: "t", text: when }),
        icon(live ? d.now.kind : h.kind, live ? d.now.day : h.day, 32),
        el("div", { class: "v", text: temp }),
        el("div", { class: "p" }, rainy ? [drop(), pct(h.pop)] : []),
        anyAmt ? amtCell(a) : null,
        el("div", { class: "rh", text: rh != null ? pct(rh) : "" })));
      const next = rows[i + 1];
      for (const [t, name] of sunEv) {
        if (next && t > h.t && t <= next.t) {
          cells.push(el("div", { class: "hr sun" }, el("div", { class: "t", text: clock(t) }),
            icon(name === "Sunrise" ? "sunrise" : "sunset", true, 32), el("div", { class: "v", text: name }), el("div", { class: "p" }),
            anyAmt ? amtCell(null) : null, el("div", { class: "rh" })));
        }
      }
    });
    return el("section", { class: "card", "aria-labelledby": "hrs-h" },
      el("div", { class: "card-head" }, el("h2", { id: "hrs-h", text: "Next 24 hours" }), rows.length ? rainKey() : null),
      rows.length ? el("div", { class: "strip", id: "strip", role: "list" }, cells) : el("p", { class: "sub", text: "Warming up — collecting data…" }));
  }

  function charts() {
    const host = el("div", { class: "chart-stack", tabindex: "0", "aria-label": "Forecast charts. Use the left and right arrow keys to read values." });
    const tip = el("div", { class: "tip", role: "status" });
    const wrapper = el("div", { class: "chart-host" }, host, tip);
    const card = el("section", { class: "card", "aria-labelledby": "ch-h" },
      el("div", { class: "card-head" }, el("h2", { id: "ch-h", text: "Forecast" }),
        el("div", { class: "top-right" },
          seg("Time range", [["48", "48 hours"], ["168", "7 days"]], S.range, (v) => { S.range = v; setPref("lc.range", v); render(); }),
          seg("View", [["chart", "Chart"], ["table", "Table"]], S.view, (v) => { S.view = v; setPref("lc.view", v); render(); }))),
      S.view === "table" ? hourlyTable() : wrapper);
    if (S.view === "table") { if (chartRO) { chartRO.disconnect(); chartRO = null; } return card; }
    let lastW = 0;
    const draw = () => {
      if (!S.data) return;      // a site switch cleared the data; the next render draws again
      lastW = Math.round(host.clientWidth);
      buildCharts(host, tip);
      if (S.hoverT != null && host._crosshair) showCross(host, tip, nearestT(host._crosshair, S.hoverT));
    };
    // Draw as soon as render() attaches the tree: reading clientWidth forces layout even in a
    // background tab, where ResizeObserver never fires (it runs only when the page paints).
    // The observer then handles later resizes only.
    afterAttach = draw;
    if (chartRO) chartRO.disconnect();
    chartRO = new ResizeObserver((ents) => {
      const w = Math.round(ents[0].contentRect.width);
      if (Math.abs(w - lastW) > 2) { lastW = w; draw(); }
    });
    chartRO.observe(host);
    host.addEventListener("pointermove", (e) => {
      const c = host._crosshair; if (!c) return;
      const b = host.getBoundingClientRect();
      const px = e.clientX - b.left;
      if (px < c.M.l - 4 || px > c.W - c.M.r + 4) { hideCross(host, tip); return; }
      showCross(host, tip, nearest(c, px), px, e.clientY - b.top);
    });
    host.addEventListener("pointerleave", () => hideCross(host, tip));
    host.addEventListener("keydown", (e) => {
      const c = host._crosshair; if (!c) return;
      let i = S.hoverT == null ? null : nearestT(c, S.hoverT);
      if (e.key === "ArrowRight") i = i == null ? c.pts.findIndex((p) => p.pt === "fc") : i + 1;
      else if (e.key === "ArrowLeft") i = i == null ? c.pts.findIndex((p) => p.pt === "fc") : i - 1;
      else if (e.key === "Home") i = 0;
      else if (e.key === "End") i = c.pts.length - 1;
      else if (e.key === "Escape") { hideCross(host, tip); return; }
      else return;
      e.preventDefault();
      showCross(host, tip, i);
    });
    host.addEventListener("blur", () => hideCross(host, tip));
    return card;
  }

  function days(d) {
    const list = d.days.slice(0, 10);
    if (!list.length) return el("section", { class: "card" }, el("h2", { text: "10-day forecast" }), el("p", { class: "sub", text: "Warming up — collecting data…" }));
    const lo = Math.min(...list.map((x) => toT(x.lo))), hi = Math.max(...list.map((x) => toT(x.hi)));
    const pos = (v) => `${Math.min(100, Math.max(0, ((toT(v) - lo) / (hi - lo || 1)) * 100)).toFixed(1)}%`;
    const today = isoDay(d.meta.generated_at);
    return el("section", { class: "card", "aria-labelledby": "days-h" },
      el("div", { class: "card-head" }, el("h2", { id: "days-h", text: `${list.length}-day forecast` }), rainKey()),
      el("div", { class: "days", role: "list" }, list.map((x) => {
        const isToday = x.date === today;
        const bar = el("div", { class: "range", "aria-hidden": "true" });
        const fill = el("div", { class: "fill" });
        fill.style.left = pos(x.lo);
        fill.style.right = `${(100 - parseFloat(pos(x.hi))).toFixed(1)}%`;
        bar.append(fill);
        if (isToday && d.now.temp != null) { const dot = el("div", { class: "now" }); dot.style.left = pos(d.now.temp); bar.append(dot); }
        const hum = x.rh != null ? `, humidity ${pct(x.rh)} on average` : "";
        // how much: the day's forecast rain (or snow) under its chance -- today's is the rest of today
        const a = amountOf(x, false);
        const much = a ? `, ${a.say} of ${a.snow ? "snow" : "rain"}${isToday ? " for the rest of today" : ""}` : "";
        return el("div", { class: "day", role: "listitem", title: a ? `${x.text}: ${a.say}${isToday ? " for the rest of today" : ""}` : null,
            "aria-label": `${isToday ? "Today" : x.dow}: ${x.text}, high ${deg(x.hi)}, low ${deg(x.lo)}, ${pct(x.pop)} chance of rain${much}${hum}` },
          el("span", { class: "dn", text: isToday ? "Today" : x.dow }), icon(x.kind, true, 28),
          el("span", { class: "pp" }, x.pop >= 10 ? [el("span", { class: "pc" }, drop(), pct(x.pop)),
            a ? el("span", { class: "amt", text: a.txt }) : null] : []),
          el("span", { class: "lo", text: deg(x.lo) }), bar, el("span", { class: "hi", text: deg(x.hi) }),
          el("span", { class: "rh", title: x.rh_lo != null ? `humidity ${pct(x.rh_lo)}–${pct(x.rh_hi)}` : null,
            text: x.rh != null ? pct(x.rh) : "" }));
      })));
  }

  // LLM text (the briefing, the weekly review) is built as DOM -- bold + bullets only -- never as HTML
  function richLine(s) {
    const out = [];
    s.split(/\*\*(.+?)\*\*/g).forEach((part, i) => { if (part) out.push(i % 2 ? el("strong", { text: part }) : part); });
    return out;
  }
  function mdBody(txt) {
    const body = el("div", { class: "digest" });
    let list = null;
    for (const raw of txt.split(/\n/)) {
      const line = raw.trim();
      if (!line) { list = null; continue; }
      const b = line.match(/^[*\-•]\s+(.*)$/);
      if (b) { if (!list) { list = el("ul"); body.append(list); } list.append(el("li", null, richLine(b[1]))); continue; }
      list = null;
      body.append(el("p", null, richLine(line.replace(/^#+\s*/, ""))));
    }
    return body;
  }
  // "Today 6:02 AM" / "Yesterday 4:00 PM" / "Mon, Sep 28, 4:00 PM", in the site's timezone
  function whenLabel(ts, now) {
    if (!ts) return "";
    if (isoDay(ts) === isoDay(now)) return `Today ${clock(ts)}`;
    if (isoDay(ts) === isoDay(now - 86400)) return `Yesterday ${clock(ts)}`;
    return `${fmt({ weekday: "short", month: "short", day: "numeric" }).format(ts * 1000)}, ${clock(ts)}`;
  }
  const hourWords = (hs) => {
    const w = (hs || []).map((h) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`);
    return w.length > 1 ? `${w.slice(0, -1).join(", ")} and ${w[w.length - 1]}` : w.join("");
  };
  function localVia(txt) {
    const m = (txt || "").match(/\n*\(Written locally by (.+?) via Ollama\.\)\s*$/);
    return m ? { via: `local model (${m[1]})`, clean: txt.slice(0, m.index) } : { via: "Claude", clean: txt || "" };
  }
  function digest(d) {
    const dg = d.digest || {}, txt = dg.text || "", now = d.meta.generated_at;
    const { via, clean } = localVia(txt);
    const b = S.brief.site === S.site ? S.brief : { busy: false, error: "" };
    const refresh = d.briefing && d.briefing.refresh
      ? el("button", { type: "button", class: "btn-sm", disabled: b.busy, onclick: refreshBriefing,
        title: "Refresh: write a new briefing now (about 1¢)", text: b.busy ? "Writing…" : "Refresh" }) : null;
    const next = dg.next ? `Next at ${hourLbl(dg.next)}${isoDay(dg.next) === isoDay(now) ? "" : " tomorrow"}` : "";
    return el("section", { class: "card", "aria-labelledby": "dg-h" },
      el("div", { class: "card-head" }, el("h2", { id: "dg-h", text: "Daily briefing" }),
        el("div", { class: "top-right" }, txt ? el("span", { class: "sub", text: `${via} · ${whenLabel(dg.ts, now)}` }) : null, refresh)),
      b.busy ? el("p", { class: "sub", role: "status", text: "Writing a new briefing… (usually 10–30 s)" }) : null,
      b.error ? el("p", { class: "bad-text", role: "alert", text: b.error }) : null,
      txt ? mdBody(clean) : el("p", { class: "sub", text: `No briefing yet. It's written at ${hourWords(dg.hours) || "6 AM and 4 PM"} (Claude, or the local model if Claude is unavailable).` }),
      next || hasHistory() ? el("p", { class: "note" }, next, next && hasHistory() ? " · " : "",
        hasHistory() ? el("a", { href: "?page=history&range=day", text: "Earlier briefings", onclick: (e) => { e.preventDefault(); openHistoryDay(isoDay(now)); } }) : null) : null);
  }
  async function refreshBriefing() {
    const site = S.site;
    if (S.brief.busy && S.brief.site === site) return;
    S.brief = { site, busy: true, error: "" };
    render();
    try {
      const r = await fetch("/api/briefing", { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-LocalCast-Refresh": "1" }, body: JSON.stringify({ site }) });
      let out = null;
      try { out = await r.json(); } catch (e) { /* not JSON */ }
      if (!r.ok || !out || !out.text) throw new Error((out && out.error) || `The briefing couldn't be refreshed (HTTP ${r.status})`);
      if (S.data && S.site === site) S.data.digest = { ...(S.data.digest || {}), text: out.text, ts: out.ts };
      S.brief = { site, busy: false, error: "" };
    } catch (e) {
      S.brief = { site, busy: false, error: e && e.message && !(e instanceof TypeError) ? e.message : "Can't reach LocalCast (network error)" };
    }
    render();
  }
  // the weekly accuracy review (review.py): Claude's write-up of numbers computed by LocalCast
  function weekly(d) {
    const rv = d.review;                   // absent from a server older than v0.10
    if (!rv || !rv.text) return null;
    const md = (ts) => fmt({ month: "short", day: "numeric" }).format(ts * 1000);
    return el("section", { class: "card", "aria-labelledby": "rv-h" },
      el("div", { class: "card-head" }, el("h2", { id: "rv-h", text: "Weekly review" }),
        el("span", { class: "sub", text: `Claude · ${rv.start && rv.end ? `${md(rv.start)} – ${md(rv.end)}` : ""}` })),
      mdBody(rv.text));
  }

  function accuracy(d) {
    const tiles = d.accuracy.map((a) => {
      if (a.suspect) return el("div", { class: "kpi" }, el("div", { class: "k", text: a.label }), el("div", { class: "v", text: "—" }), el("div", { class: "d", text: "Not scored: anemometer reads low" }));
      const v = a.improvement;
      const cls = v == null ? "" : v > 0.5 ? "good-text" : v < -0.5 ? "bad-text" : "";
      return el("div", { class: "kpi" }, el("div", { class: "k", text: a.label }),
        el("div", { class: `v ${cls}`, text: v == null ? "--" : signed(v, "%") }),
        el("div", { class: "d", text: `vs ${a.vs} · ML at ${a.ml_buckets}/${a.buckets.length} lead times` }));
    });
    const vars = d.accuracy.filter((a) => !a.suspect);
    const buckets = vars.length ? vars[0].buckets.map((b) => b.bucket) : [];
    const table = el("div", { class: "tbl-wrap" }, el("table", null,
      el("thead", null, el("tr", null, el("th", { scope: "col", text: "Lead time" }), vars.map((a) => el("th", { scope: "col", text: a.label })))),
      el("tbody", null, buckets.map((bk, i) => el("tr", null, el("td", { text: `${bk} h` }), vars.map((a) => {
        const b = a.buckets[i] || {};
        const v = b.improvement;
        return el("td", { class: v == null ? "" : v > 0.5 ? "good-text" : v < -0.5 ? "bad-text" : "", title: `${b.source_label || ""}${b.n ? ` · ${b.n} scored hours` : ""}`,
          text: v == null ? "–" : signed(v, "%") });
      }))))));
    return el("section", { class: "card", "aria-labelledby": "ac-h" },
      el("h2", { id: "ac-h", text: "Accuracy, last 30 days" }),
      el("p", { class: "sub", text: "How much smaller the displayed forecast's error is than the baseline's. LocalCast only shows its own model where it measurably wins." }),
      el("div", { class: "kpis" }, tiles),
      el("details", { id: "acc-details" }, el("summary", { text: "By lead time" }), table),
      el("p", { class: "note", text: "Rain chance is scored with the Brier score; the others with mean absolute error." }));
  }

  function health(d) {
    if (PUBLIC) return null;
    const order = { error: 0, warn: 1, ok: 2 };
    const all = d.health.slice().sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3));
    const bad = all.filter((c) => c.level !== "ok"), ok = all.filter((c) => c.level === "ok");
    const item = (c) => el("div", { class: "check" },
      el("span", { class: `ico lvl-${c.level}`, "aria-hidden": "true", text: c.level === "ok" ? "✓" : c.level === "warn" ? "!" : "×" }),
      el("div", null, el("div", { class: "n" }, c.name, el("span", { class: "sub", text: c.level === "ok" ? "" : c.level === "warn" ? " · warning" : " · problem" })),
        el("div", { class: "dt", text: c.detail || "" })));
    return el("section", { class: "card", id: "health", "aria-labelledby": "hl-h" },
      el("h2", { id: "hl-h", text: "System health" }),
      !d.health.length ? el("p", { class: "sub", text: "Health checks unavailable." }) : null,
      el("div", { class: "checks" }, bad.map(item)),
      ok.length ? el("details", { id: "ok-details" }, el("summary", { text: `${ok.length} check${ok.length > 1 ? "s" : ""} OK` }), el("div", { class: "checks" }, ok.map(item))) : null);
  }

  function panel(d) {
    if (!(d.site && d.site.panel)) return null;          // the e-ink panel shows the home site
    return el("section", { class: "card panel", "aria-labelledby": "pn-h" },
      el("div", { class: "card-head" }, el("h2", { id: "pn-h", text: "E-ink panel" }), el("a", { class: "sub", href: "/panel", text: "Open" })),
      el("img", { src: `/forecast.png?t=${d.meta.generated_at}`, alt: "The forecast image served to the e-ink panel", loading: "lazy", width: 800, height: 480 }));
  }

  function footer(d) {
    if (PUBLIC) {
      return el("footer", null,
        el("span", { text: "LocalCast: weather models corrected by machine learning on these stations' own readings, and scored against them every hour" }),
        d.meta.issued_at ? el("span", { text: `Forecast issued ${clock(d.meta.issued_at)}` }) : null,
        el("a", { href: dashUrl(), text: "Data (JSON)" }));
    }
    return el("footer", null,
      el("span", { text: `LocalCast v${d.meta.version} · build ${d.meta.build}` }),
      d.meta.issued_at ? el("span", { text: `Forecast issued ${clock(d.meta.issued_at)}` }) : null,
      el("a", { href: dashUrl(), text: "Data (JSON)" }),
      // Home Assistant and the e-ink panel are fed by the home site only
      !d.site || d.site.id === "home" ? el("a", { href: "/ha.json", text: "Home Assistant feed" }) : null,
      d.site && d.site.panel ? el("a", { href: "/panel", text: "Panel preview" }) : null);
  }

  // ---------------------------------------------------------------- Ask LocalCast
  // POST /api/ask with the X-LocalCast-Ask header (the server refuses requests without it, which a
  // page on another site can't send). The answer is LLM text: rendered by mdBody, as text only.
  function askCard(d) {
    if (!(d && d.ask && d.ask.enabled)) return null;          // Claude is off, keyless or over its cap
    const a = S.ask;                                          // Claude answers (a local engine until v0.27.0)
    const input = el("textarea", { id: "ask-q", rows: 2, maxlength: 500, disabled: a.busy,
      placeholder: "Will I need a jacket tonight? How much rain fell yesterday?", "aria-label": "Your question about the weather" });
    input.value = a.draft;
    input.addEventListener("input", () => { a.draft = input.value; });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitAsk(); } });
    const form = el("form", { class: "ask-form", onsubmit: (e) => { e.preventDefault(); submitAsk(); } },
      input, el("button", { type: "submit", class: "ask-btn", disabled: a.busy, text: a.busy ? "Asking…" : "Ask" }));
    let out = null;
    if (a.busy) out = el("p", { class: "sub ask-out", role: "status",
      text: "Looking it up in LocalCast's data… (usually 10–40 s)" });
    else if (a.error) { out = el("p", { class: "ask-out bad-text", role: a.errorNew ? "alert" : null, text: a.error }); a.errorNew = false; }
    else if (a.answer) out = el("div", { class: "ask-out", "aria-live": "polite" },
      el("p", { class: "sub", text: `“${a.q}”` }), mdBody(a.answer), a.meta ? el("p", { class: "note", text: a.meta }) : null);
    return el("section", { class: "card ask", "aria-labelledby": "ask-h" },
      el("div", { class: "card-head" }, el("h2", { id: "ask-h", text: "Ask LocalCast" })),
      el("p", { class: "sub ask-by", text: "Answered by Claude from this dashboard's data" }), form, out);
  }
  async function submitAsk() {
    const a = S.ask, q = (a.draft || "").trim();
    if (!q || a.busy) return;
    Object.assign(a, { busy: true, q, error: "", answer: "", meta: "" });
    render();
    try {
      const r = await fetch("/api/ask", { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-LocalCast-Ask": "1" },
        body: JSON.stringify({ question: q, site: S.site }) });
      let d = null;
      try { d = await r.json(); } catch (e) { /* not JSON */ }
      if (!r.ok || !d || !d.answer) throw new Error((d && d.error) || `LocalCast couldn't answer (HTTP ${r.status})`);
      a.answer = d.answer; a.draft = "";
      const secs = Math.round(d.secs || 0);
      a.meta = d.cost_usd != null ? `Answered by Claude in ${secs} s · about $${Number(d.cost_usd).toFixed(2)}` : "";
    } catch (e) {
      a.error = e && e.message && !(e instanceof TypeError) ? e.message : "Can't reach LocalCast (network error)";
      a.errorNew = true;
    }
    a.busy = false;
    render();
  }
  // the whole page is rebuilt every minute: put the caret back where the reader left it
  function keepFocus() {
    const n = document.activeElement;
    if (!n || n.id !== "ask-q") return () => {};
    const [s, e] = [n.selectionStart, n.selectionEnd];
    return () => { const m = document.getElementById("ask-q"); if (m && !m.disabled) { m.focus(); m.setSelectionRange(s, e); } };
  }

  // ---------------------------------------------------------------- both sites, side by side
  // Two sites = two categorical series: slot 1 (accent) is the first site in the list (home), slot
  // 2 the other -- color follows the SITE, never which one is warmer. Text stays in ink colours;
  // the coloured key beside a name carries identity. Offered only for exactly two sites: the
  // palette has two validated series slots.
  const SERIES = ["s1", "s2"];
  const key = (i) => el("i", { class: `key-line k-${SERIES[i]}`, "aria-hidden": "true" });
  const siteUrl = (id) => (PUBLIC ? `data/${encodeURIComponent(id)}.json`
    : id === "home" ? "/api/dashboard" : `/api/dashboard?site=${encodeURIComponent(id)}`);

  async function loadBoth(seq) {
    if (S.sites.length < 2) {              // opened as ?site=both before any dashboard said who exists
      try { const r = await fetch(PUBLIC ? "data/sites.json" : "/api/sites", { cache: "no-store" }); if (r.ok) S.sites = await r.json(); } catch (e) { /* retried next minute */ }
      if (seq !== S.seq) return;
    }
    if (S.sites.length !== 2) { S.site = HOME; setPref("lc.site", HOME); return load(); }
    const list = await Promise.all(S.sites.map(async (s, i) => {
      try {
        const r = await fetch(siteUrl(s.id), { cache: "no-store" });
        let d = null;
        try { d = await r.json(); } catch (e) { /* not JSON */ }
        return r.ok ? { site: s, i, data: d } : { site: s, i, error: d && d.error ? d.error : `HTTP ${r.status}` };
      } catch (e) { return { site: s, i, error: `Can't reach ${s.name} (network error)` }; }
    }));
    if (seq !== S.seq) return;
    const ok = list.filter((x) => x.data);
    const bad = list.find((x) => !x.data);
    S.failing = !!bad; S.error = bad ? bad.error : "";
    if (!ok.length) {
      if (!S.both) {
        document.getElementById("app").replaceChildren(el("div", { class: "wrap" },
          el("header", { class: "top" }, el("div", null), el("div", { class: "top-right" }, siteSwitch())),
          el("p", { class: "boot", text: `${S.error}. Retrying every minute…` })));
        return;
      }
      S.both = S.both.map((x) => ({ ...x, error: S.error }));   // keep the last frame, marked stale
    } else {
      const tz = ok[0].data.meta.tz;
      if (tz && tz !== TZ) { TZ = tz; for (const k of Object.keys(fmts)) delete fmts[k]; }
      S.both = list; S.lastOk = Date.now();
    }
    render();
  }

  function headerBoth(list) {
    const d0 = (list.find((x) => x.data) || {}).data;
    return el("header", { class: "top" },
      el("div", null, el("h1", { text: list.map((x) => x.site.name).join(" & ") }),
        el("div", { class: "where", text: d0 ? longDate(d0.meta.generated_at) : "" })),
      el("div", { class: "top-right" },
        pageSwitch(),
        siteSwitch(),
        d0 ? el("span", { class: "sub", text: `Updated ${clock(d0.meta.generated_at)}` }) : null,
        seg("Units", [["imperial", "°F"], ["metric", "°C"]], units(), (v) => { S.units = v; setPref("lc.units", v); render(); })));
  }

  function nowPair(list) {
    const stat = (k, v) => el("div", { class: "stat" }, el("div", { class: "k", text: k }), el("div", { class: "v", text: v }));
    return el("div", { class: "pair" }, list.map((x) => {
      const head = el("div", { class: "card-head" }, el("h2", null, key(x.i), x.site.name),
        el("a", { class: "sub", href: `?site=${encodeURIComponent(x.site.id)}`, text: "Open", onclick: (e) => { e.preventDefault(); pickSite(x.site.id); } }));
      if (!x.data) return el("section", { class: "card mini" }, head, el("p", { class: "sub", text: x.error || "No data" }));
      const n = x.data.now, stale = n.age_s != null && n.age_s > 1800;
      const nBad = x.data.health.filter((c) => c.level !== "ok").length;
      return el("section", { class: "card mini", "aria-label": `${x.site.name}, now` }, head,
        el("div", { class: "mini-main" }, el("div", { class: "mini-icon" }, icon(n.kind, n.day, 64)),
          el("div", null, el("div", { class: "mini-temp", text: deg(n.temp) }), el("div", { class: "hero-cond", text: n.text || "" }),
            el("div", { class: "hero-hl", text: `Feels ${deg(n.feels)} · H ${deg(n.hi)} · L ${deg(n.lo)}` }))),
        el("div", { class: "stats mini-stats" }, stat("Humidity", pct(n.rh)), stat("Dew point", deg(n.dew)),
          stat(n.wind_from_forecast ? "Wind (forecast)" : "Wind", `${wind(n.wind)} ${compass(n.dir)}`.trim())),
        el("div", { class: "hero-foot" },
          el("span", null, el("i", { class: `dot ${stale ? "lvl-warn" : "lvl-ok"}` }), ` Station reading ${ago(n.age_s)}${stale ? " — stale" : ""}`),
          nBad ? el("span", null, el("i", { class: "dot lvl-warn" }), ` ${nBad} health warning${nBad > 1 ? "s" : ""}`) : null));
    }));
  }

  // one sentence a glance can use: who is warmer right now
  function diffNow(ok) {
    if (ok.length !== 2 || ok[0].data.now.temp == null || ok[1].data.now.temp == null) return null;
    const dlt = toT(ok[1].data.now.temp) - toT(ok[0].data.now.temp);
    const txt = Math.abs(dlt) < 0.5 ? `${ok[1].site.name} and ${ok[0].site.name} are the same temperature right now`
      : `${ok[1].site.name} is ${Math.abs(dlt).toFixed(0)}° ${dlt > 0 ? "warmer" : "cooler"} than ${ok[0].site.name} right now`;
    return el("p", { class: "sub cmp-now", text: txt });
  }

  function drawCompare(host, ok) {
    host.replaceChildren();
    const now = ok[0].data.meta.generated_at;
    const span = S.range === "168" ? 168 : 48, past = S.range === "168" ? 24 : 12;
    const x0 = now - past * 3600, x1 = now + span * 3600;
    const W = Math.max(300, Math.round(host.clientWidth || 640));
    const M = { l: 40, r: W < 480 ? 74 : 92 };                 // the right margin holds direct labels
    const X = (t) => M.l + ((t - x0) / (x1 - x0)) * (W - M.l - M.r);
    const series = ok.map((x) => {
      const n = x.data.now;
      const obs = (x.data.recent || []).filter((r) => r.t >= x0 && r.t < now - 900);
      if (n.temp != null && n.ts && n.ts > now - 1800) obs.push({ t: Math.min(n.ts, now), temp: n.temp });
      return { i: x.i, name: x.site.name, obs,
        fc: x.data.hours.filter((h) => h.t >= now - 1800 && h.t <= x1 && h.temp != null) };
    });
    const vals = [];
    for (const s of series) for (const p of s.fc.concat(s.obs)) vals.push(toT(p.temp));
    if (!vals.length) { host.append(el("p", { class: "sub", text: "Warming up — collecting data…" })); return; }
    const ticks = niceTicks(Math.min(...vals), Math.max(...vals), 4);
    const top = 14, height = 200, H = top + height + 24;
    const y0 = ticks[0], y1 = ticks[ticks.length - 1];
    const Y = (v) => top + height - ((v - y0) / (y1 - y0 || 1)) * height;
    const svg = sv("svg", { class: "chart", width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img",
      "aria-label": `Temperature at ${series.map((s) => s.name).join(" and ")}, ${span === 48 ? "next 48 hours" : "next 7 days"}` });
    for (const v of ticks) {
      svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: Y(v), y2: Y(v), class: "c-grid" }),
        sv("text", { x: M.l - 6, y: Y(v) + 3.5, "text-anchor": "end" }, `${v}°`));
    }
    svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: top + height, y2: top + height, class: "c-axis" }));
    const stepH = span === 48 ? (W < 560 ? 12 : 6) : 24;
    for (let t = Math.ceil(x0 / 3600) * 3600; t <= x1; t += 3600) {
      const h = hour24(t);
      if (h === 0) svg.append(sv("line", { x1: X(t), x2: X(t), y1: top, y2: top + height, class: "c-day" }));
      if (h % stepH !== 0 || X(t) < M.l + 14 || X(t) > W - M.r - 14) continue;
      svg.append(sv("text", { x: X(t), y: top + height + 17, "text-anchor": "middle", class: h === 0 ? "lbl" : null },
        h === 0 ? dow(t) : span === 48 ? hourLbl(t) : ""));
    }
    svg.append(sv("line", { x1: X(now), x2: X(now), y1: top, y2: top + height, class: "c-now" }));
    for (const s of series) {
      svg.append(sv("path", { d: linePath(s.obs.map((r) => [X(r.t), Y(toT(r.temp))])), class: `c-obs c-${SERIES[s.i]}` }),
        sv("path", { d: linePath(s.fc.map((h) => [X(h.t), Y(toT(h.temp))])), class: `c-line c-${SERIES[s.i]}` }));
    }
    // direct labels at each line's right end, pushed apart so the two never overlap
    const ends = series.filter((s) => s.fc.length).map((s) => {
      const last = s.fc[s.fc.length - 1];
      return { s, x: X(last.t), y: Y(toT(last.temp)) };
    }).sort((a, b) => a.y - b.y);
    for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 15) ends[k].y = ends[k - 1].y + 15;
    for (const e of ends) svg.append(sv("text", { x: e.x + 8, y: Math.min(top + height, Math.max(top + 8, e.y)) + 4, class: "lbl" }, e.s.name));
    const cross = sv("line", { x1: 0, x2: 0, y1: top, y2: top + height, class: "c-cross", visibility: "hidden" });
    const dots = series.map((s) => sv("circle", { r: 4.5, class: `c-dot d-${SERIES[s.i]}`, visibility: "hidden" }));
    svg.append(cross, ...dots);
    host.append(el("div", { class: "chart-block" },
      el("div", { class: "legend" }, series.map((s) => el("span", null, key(s.i), s.name)),
        el("span", null, el("i", { class: "key-dash", "aria-hidden": "true" }), "Observed")), svg));
    const byT = new Map();
    series.forEach((s, k) => { for (const h of s.fc) { if (!byT.has(h.t)) byT.set(h.t, []); byT.get(h.t)[k] = h; } });
    host._cmp = { pts: [...byT.keys()].sort((a, b) => a - b), byT, series, X, Y, M, W, cross, dots };
  }

  function showCmp(host, tip, idx, px, py) {
    const c = host._cmp;
    if (!c || !c.pts.length) return;
    idx = Math.max(0, Math.min(c.pts.length - 1, idx));
    const t = c.pts[idx], x = c.X(t), row = c.byT.get(t) || [];
    S.hoverT = t;
    c.cross.setAttribute("x1", x); c.cross.setAttribute("x2", x); c.cross.setAttribute("visibility", "visible");
    c.series.forEach((s, k) => {
      const h = row[k], dot = c.dots[k];
      if (!h) { dot.setAttribute("visibility", "hidden"); return; }
      dot.setAttribute("cx", x); dot.setAttribute("cy", c.Y(toT(h.temp))); dot.setAttribute("visibility", "visible");
    });
    const rows = [el("div", { class: "when", text: `${dow(t)} ${hourLbl(t)}` })];
    c.series.forEach((s, k) => {
      const h = row[k];
      rows.push(el("div", { class: "row" }, key(s.i), el("b", { text: h ? deg(h.temp) : "--" }),
        el("span", { class: "l", text: h && h.text ? `${s.name} · ${h.text}` : s.name })));
    });
    if (row[0] && row[1]) {
      const dlt = toT(row[1].temp) - toT(row[0].temp);
      rows.push(el("div", { class: "row" }, el("span", { class: "l", text: Math.abs(dlt) < 0.5 ? "Same temperature"
        : `${c.series[1].name} ${Math.abs(dlt).toFixed(0)}° ${dlt > 0 ? "warmer" : "cooler"}` })));
    }
    if (tip._t !== S.hoverT || !tip.classList.contains("show")) { tip.replaceChildren(...rows); tip._t = S.hoverT; }
    tip.classList.add("show");
    const box = host.getBoundingClientRect();
    const tw = tip.offsetWidth || 180, th = tip.offsetHeight || 100;
    let left = px != null ? px + 14 : x + 14;
    if (left + tw > box.width) left = (px != null ? px : x) - tw - 14;
    let tp = py != null ? py - th / 2 : 30;
    tp = Math.max(0, Math.min(tp, host.offsetHeight - th));
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${tp}px`;
  }
  function hideCmp(host, tip) {
    const c = host._cmp;
    S.hoverT = null; tip._t = null;
    tip.classList.remove("show");
    if (!c) return;
    c.cross.setAttribute("visibility", "hidden");
    for (const d of c.dots) d.setAttribute("visibility", "hidden");
  }
  const nearestCmpT = (c, t) => c.pts.reduce((b, p, i) => (Math.abs(p - t) < Math.abs(c.pts[b] - t) ? i : b), 0);

  function compareTable(ok) {
    const now = ok[0].data.meta.generated_at, span = S.range === "168" ? 168 : 48;
    const maps = ok.map((x) => new Map(x.data.hours.map((h) => [h.t, h])));
    const ts = ok[0].data.hours.filter((h) => h.t >= now - 1800 && h.t <= now + span * 3600).map((h) => h.t);
    return el("div", { class: "tbl-wrap" }, el("table", null,
      el("thead", null, el("tr", null, el("th", { scope: "col", text: "Time" }),
        ok.map((x) => el("th", { scope: "col", text: x.site.name })),
        ok.length === 2 ? el("th", { scope: "col", text: `${ok[1].site.name} vs ${ok[0].site.name}` }) : null)),
      el("tbody", null, ts.map((t) => {
        const hs = maps.map((m) => m.get(t));
        const both = hs[0] && hs[1] && hs[0].temp != null && hs[1].temp != null;
        const dlt = both ? toT(hs[1].temp) - toT(hs[0].temp) : null;
        return el("tr", null, el("td", { text: `${dow(t)} ${hourLbl(t)}` }),
          hs.map((h) => el("td", { text: h ? `${deg(h.temp)} ${h.text || ""}`.trim() : "--" })),
          ok.length === 2 ? el("td", { text: dlt == null ? "" : signed(dlt, "°") }) : null);
      }))));
  }

  function compareChart(list) {
    const ok = list.filter((x) => x.data);
    if (!ok.length) return null;
    const host = el("div", { class: "chart-stack", tabindex: "0", "aria-label": "Temperature at both sites. Use the left and right arrow keys to read values." });
    const tip = el("div", { class: "tip", role: "status" });
    const card = el("section", { class: "card", "aria-labelledby": "cmp-h" },
      el("div", { class: "card-head" }, el("h2", { id: "cmp-h", text: "Temperature, both sites" }),
        el("div", { class: "top-right" },
          seg("Time range", [["48", "48 hours"], ["168", "7 days"]], S.range, (v) => { S.range = v; setPref("lc.range", v); render(); }),
          seg("View", [["chart", "Chart"], ["table", "Table"]], S.view, (v) => { S.view = v; setPref("lc.view", v); render(); }))),
      diffNow(ok),
      S.view === "table" ? compareTable(ok) : el("div", { class: "chart-host" }, host, tip));
    if (S.view === "table") { if (chartRO) { chartRO.disconnect(); chartRO = null; } return card; }
    let lastW = 0;
    const draw = () => {
      lastW = Math.round(host.clientWidth);
      drawCompare(host, ok);
      if (S.hoverT != null && host._cmp) showCmp(host, tip, nearestCmpT(host._cmp, S.hoverT));
    };
    afterAttach = draw;
    if (chartRO) chartRO.disconnect();
    chartRO = new ResizeObserver((ents) => {
      const w = Math.round(ents[0].contentRect.width);
      if (Math.abs(w - lastW) > 2) { lastW = w; draw(); }
    });
    chartRO.observe(host);
    host.addEventListener("pointermove", (e) => {
      const c = host._cmp; if (!c) return;
      const b = host.getBoundingClientRect(), px = e.clientX - b.left;
      if (px < c.M.l - 4 || px > c.W - c.M.r + 4) { hideCmp(host, tip); return; }
      let best = 0, bd = Infinity;
      c.pts.forEach((t, i) => { const dd = Math.abs(c.X(t) - px); if (dd < bd) { bd = dd; best = i; } });
      showCmp(host, tip, best, px, e.clientY - b.top);
    });
    host.addEventListener("pointerleave", () => hideCmp(host, tip));
    host.addEventListener("keydown", (e) => {
      const c = host._cmp; if (!c) return;
      let i = S.hoverT == null ? null : nearestCmpT(c, S.hoverT);
      if (e.key === "ArrowRight") i = i == null ? 0 : i + 1;
      else if (e.key === "ArrowLeft") i = i == null ? 0 : i - 1;
      else if (e.key === "Home") i = 0;
      else if (e.key === "End") i = c.pts.length - 1;
      else if (e.key === "Escape") { hideCmp(host, tip); return; }
      else return;
      e.preventDefault();
      showCmp(host, tip, i);
    });
    host.addEventListener("blur", () => hideCmp(host, tip));
    return card;
  }

  // the next 24 hours of both sites on shared hour columns, scrolling together
  function compareStrip(list) {
    const ok = list.filter((x) => x.data);
    if (!ok.length) return null;
    const now = ok[0].data.meta.generated_at;
    const hours = ok[0].data.hours.filter((h) => h.t >= now - 1800).slice(0, 25).map((h) => h.t);
    const maps = ok.map((x) => new Map(x.data.hours.map((h) => [h.t, h])));
    const grid = el("div", { class: "cmp-grid", role: "table", "aria-label": "Next 24 hours at both sites" });
    grid.style.gridTemplateColumns = `var(--cmp-label) repeat(${hours.length}, 56px)`;
    grid.append(el("div", { class: "cmp-lab", role: "columnheader" }),
      ...hours.map((t, j) => el("div", { class: "cmp-t", role: "columnheader", text: j === 0 ? "Now" : hourLbl(t) })));
    ok.forEach((x, k) => {
      grid.append(el("div", { class: "cmp-lab", role: "rowheader" }, key(x.i), el("span", { text: x.site.name })));
      hours.forEach((t, j) => {
        const h = maps[k].get(t), n = x.data.now, live = j === 0 && n.temp != null;
        const kind = live ? n.kind : h && h.kind, day = live ? n.day : h && h.day;
        grid.append(el("div", { class: `cmp-c${j === 0 ? " now" : ""}`, role: "cell" },
          kind ? icon(kind, day, 26) : null,
          el("div", { class: "v", text: deg(live ? n.temp : h && h.temp) }),
          el("div", { class: "p", text: h && h.pop != null && h.pop >= 10 ? pct(h.pop) : "" })));
      });
    });
    return el("section", { class: "card", "aria-labelledby": "cs-h" }, el("h2", { id: "cs-h", text: "Next 24 hours" }),
      el("div", { class: "cmp-scroll", id: "cmp-strip" }, grid));
  }

  // the 10-day outlook: two range bars per day on ONE shared temperature scale
  function compareDays(list) {
    const ok = list.filter((x) => x.data && x.data.days.length);
    if (!ok.length) return null;
    const dates = ok[0].data.days.slice(0, 10).map((d) => d.date);
    const maps = ok.map((x) => new Map(x.data.days.map((d) => [d.date, d])));
    const all = [];
    for (const m of maps) for (const dt of dates) { const d = m.get(dt); if (d) all.push(toT(d.lo), toT(d.hi)); }
    const lo = Math.min(...all), hi = Math.max(...all);
    const pos = (v) => Math.min(100, Math.max(0, ((toT(v) - lo) / (hi - lo || 1)) * 100));
    const today = isoDay(ok[0].data.meta.generated_at);
    return el("section", { class: "card", "aria-labelledby": "cd-h" },
      el("h2", { id: "cd-h", text: `${dates.length}-day forecast` }),
      el("div", { class: "legend" }, ok.map((x) => el("span", null, key(x.i), x.site.name))),
      el("div", { class: "cdays", role: "list" }, dates.map((dt) => {
        const first = maps.map((m) => m.get(dt)).find(Boolean);
        const name = dt === today ? "Today" : first ? first.dow : dt;
        const rows = ok.map((x, k) => {
          const d = maps[k].get(dt);
          if (!d) return el("div", { class: "cd-row" });
          const bar = el("div", { class: "range", "aria-hidden": "true" }), fill = el("div", { class: `fill f-${SERIES[x.i]}` });
          fill.style.left = `${pos(d.lo).toFixed(1)}%`;
          fill.style.right = `${(100 - pos(d.hi)).toFixed(1)}%`;
          bar.append(fill);
          return el("div", { class: "cd-row", "aria-label": `${x.site.name}: ${d.text}, high ${deg(d.hi)}, low ${deg(d.lo)}, ${pct(d.pop)} chance of rain` },
            icon(d.kind, true, 24), el("span", { class: "pp", text: d.pop >= 10 ? pct(d.pop) : "" }),
            el("span", { class: "lo", text: deg(d.lo) }), bar, el("span", { class: "hi", text: deg(d.hi) }));
        });
        return el("div", { class: "cday", role: "listitem" }, el("span", { class: "dn", text: name }), el("div", { class: "cd-rows" }, rows));
      })));
  }

  function renderBoth() {
    const list = S.both, app = document.getElementById("app");
    if (!list) return;
    const keep = (document.getElementById("cmp-strip") || {}).scrollLeft || 0;
    const d0 = (list.find((x) => x.data) || {}).data;
    const main = el("main", { class: "both" }, nowPair(list), happeningsBoth(list), askCard(d0), compareChart(list), compareStrip(list), compareDays(list));
    const refocus = keepFocus();
    app.replaceChildren(el("div", { class: `wrap${S.failing ? " stale" : ""}` }, headerBoth(list), banner(), main,
      el("footer", null, d0 ? el("span", { text: PUBLIC ? "LocalCast" : `LocalCast v${d0.meta.version} · build ${d0.meta.build}` }) : null,
        list.map((x) => el("a", { href: siteUrl(x.site.id), text: `${x.site.name} data (JSON)` })))));
    if (afterAttach) { const f = afterAttach; afterAttach = null; f(); }
    refocus();
    const st = document.getElementById("cmp-strip"); if (st) st.scrollLeft = keep;
    document.title = `${list.map((x) => (x.data ? `${x.site.name} ${deg(x.data.now.temp)}` : x.site.name)).join(" · ")} — LocalCast`;
  }

  // ---------------------------------------------------------------- History (/api/history, history.py)
  // What the station measured over a day, a week (the 7 days ending on the chosen date), a calendar
  // month or a calendar year. Dates are the SITE's calendar dates (YYYY-MM-DD), formatted at UTC
  // noon so the browser's own timezone can never shift them; instants arrive as epoch seconds.
  const HRANGES = [["day", "Day"], ["week", "Week"], ["month", "Month"], ["year", "Year"]];
  const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
  const pad2 = (n) => String(n).padStart(2, "0");
  const isoOf = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
  const ymd = (s) => s.split("-").map(Number);
  const noonUTC = (s) => { const [y, m, d] = ymd(s); return Date.UTC(y, m - 1, d, 12); };
  const dfmts = {};
  function dfmt(s, opts) {
    const k = JSON.stringify(opts);
    return (dfmts[k] || (dfmts[k] = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }))).format(noonUTC(s));
  }
  const monthDays = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();          // m: 1-12
  function addDays(s, n) {
    const t = new Date(noonUTC(s) + n * 86400000);
    return isoOf(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  const todayIso = () => isoDay(Date.now() / 1000);
  const histSite = () => (S.site === "both" ? HOME : S.site);
  const shortDay = (s) => dfmt(s, { weekday: "short", month: "short", day: "numeric" });
  const dayName = (s) => `${dfmt(s, { weekday: "short" })} ${Number(s.slice(8))}`;
  const toR = (mm) => (imp() ? mm / 25.4 : mm);
  const toP = (mb) => (imp() ? mb * 0.02953 : mb);

  function histSpan(range, end) {
    const [y, m] = ymd(end);
    if (range === "day") return [end, end];
    if (range === "week") return [addDays(end, -6), end];
    if (range === "month") return [isoOf(y, m, 1), isoOf(y, m, monthDays(y, m))];
    return [isoOf(y, 1, 1), isoOf(y, 12, 31)];
  }
  function histStep(range, end, dir) {
    const [y, m, d] = ymd(end);
    if (range === "day") return addDays(end, dir);
    if (range === "week") return addDays(end, 7 * dir);
    if (range === "month") {
      const k = y * 12 + (m - 1) + dir, yy = Math.floor(k / 12), mm = (k % 12) + 1;
      return isoOf(yy, mm, Math.min(d, monthDays(yy, mm)));
    }
    return isoOf(y + dir, m, Math.min(d, monthDays(y + dir, m)));
  }
  function histTitle(range, from, to) {
    if (range === "day") return dfmt(from, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    if (range === "week") {
      const sameYear = from.slice(0, 4) === to.slice(0, 4), sameMonth = from.slice(0, 7) === to.slice(0, 7);
      return `${dfmt(from, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" })} – ` +
        `${dfmt(to, { month: sameMonth ? undefined : "short", day: "numeric" })}, ${to.slice(0, 4)}`;
    }
    if (range === "month") return dfmt(from, { month: "long", year: "numeric" });
    return from.slice(0, 4);
  }
  function histReq() {
    const today = todayIso(), end = S.hist.end && S.hist.end < today ? S.hist.end : today;
    const [from, to] = histSpan(S.hist.range, end), site = histSite();
    return { site, end, from, to, key: `${site}|${from}|${to}` };
  }

  async function loadHistory(force) {
    const h = S.hist, q = histReq(), hit = h.cache.get(q.key);
    if (!force && hit && Date.now() - hit.at < (hit.live ? 300000 : 3600000)) {
      Object.assign(h, { data: hit.data, key: q.key, error: "" });
      render();
      return;
    }
    const seq = ++h.seq;
    h.busy = true;
    if (h.data && !h.key.startsWith(`${q.site}|`)) h.data = null;       // never show another site's
    render();
    try {
      const r = await fetch(`/api/history?from=${q.from}&to=${q.to}${q.site === "home" ? "" : `&site=${encodeURIComponent(q.site)}`}`, { cache: "no-store" });
      let d = null;
      try { d = await r.json(); } catch (e) { /* not JSON */ }
      if (seq !== h.seq) return;
      if (!r.ok || !d || !Array.isArray(d.days)) throw new Error((d && d.error) || `Couldn't load the history (HTTP ${r.status})`);
      Object.assign(h, { data: d, key: q.key, error: "" });
      h.cache.set(q.key, { data: d, at: Date.now(), live: q.to >= d.meta.today });
      if (h.cache.size > 12) h.cache.delete(h.cache.keys().next().value);
    } catch (e) {
      if (seq !== h.seq) return;
      h.error = e && e.message && !(e instanceof TypeError) ? e.message : "Can't reach LocalCast (network error)";
    }
    h.busy = false;
    render();
  }
  // a range that includes today is re-read every 5 minutes (the dashboard's 1-minute poll asks)
  function keepHistoryFresh() {
    const h = S.hist, c = h.cache.get(histReq().key);
    if (!h.busy && (!c || (c.live && Date.now() - c.at > 300000))) loadHistory(true);
  }
  function goHist(range, end, keep = true) {
    S.hist.range = range;
    if (keep) setPref("lc.hrange", range);
    S.hist.end = end && end < todayIso() ? end : null;
    S.hoverT = null;
    syncUrl(); loadHistory(); render();
  }

  function histControls(q, hd) {
    const h = S.hist, today = todayIso(), first = hd && hd.meta.first_day;
    const atEnd = q.to >= today, atStart = !!first && q.from <= first;
    const picker = el("input", { type: "date", class: "hdate", value: q.end, max: today, min: first || null, "aria-label": "Go to a date" });
    picker.addEventListener("change", () => { if (ISO_RE.test(picker.value)) goHist(h.range, picker.value); });
    return el("div", { class: "hist-bar" },
      el("div", { class: "hist-nav" },
        el("button", { type: "button", class: "btn-sm", "aria-label": "Earlier", disabled: atStart, text: "‹",
          onclick: () => goHist(h.range, histStep(h.range, q.end, -1)) }),
        el("h2", { class: "hist-title", "aria-live": "polite", text: histTitle(h.range, q.from, q.to) }),
        el("button", { type: "button", class: "btn-sm", "aria-label": "Later", disabled: atEnd, text: "›",
          onclick: () => goHist(h.range, histStep(h.range, q.end, 1)) }),
        atEnd ? null : el("button", { type: "button", class: "btn-sm", text: "Today", onclick: () => goHist(h.range, null) }),
        picker),
      el("div", { class: "top-right" },
        seg("Period", HRANGES, h.range, (v) => goHist(v, h.end)),
        seg("View", [["chart", "Chart"], ["table", "Table"]], h.view, (v) => { h.view = v; setPref("lc.hview", v); render(); })));
  }

  function histKpis(hd) {
    const s = hd.summary || {}, windOk = !hd.meta.wind_sensor_suspect;
    const tile = (k, v, dd) => el("div", { class: "kpi" }, el("div", { class: "k", text: k }), el("div", { class: "v", text: v }), el("div", { class: "d", text: dd || "" }));
    const first = hd.meta.first_day;
    if (!s.days) {
      return el("p", { class: "sub", text: first && hd.to < first ? `The station's record starts ${shortDay(first)}.` : "No station readings in this period." });
    }
    if (S.hist.range === "day") {
      const x = hd.days.find((y) => !y.missing) || {};
      const wet = (x.rain || 0) >= hd.meta.rainy_mm;
      return [el("div", { class: "kpis hist-kpis" },
        tile("High", deg(x.hi), x.hi_at ? `around ${hourLbl(x.hi_at)}` : ""),
        tile("Low", deg(x.lo), x.lo_at ? `around ${hourLbl(x.lo_at)}` : ""),
        tile("Rain", rain(x.rain || 0), wet ? `most in one hour: ${rain(x.rain_max_h)}` : "none to speak of"),
        windOk ? tile("Strongest gust", wind(x.gust), x.gust_at ? `around ${hourLbl(x.gust_at)}` : "") : null,
        tile("Humidity", pct(x.rh), x.rh_min != null ? `lowest ${pct(x.rh_min)}` : "average"),
        tile("Pressure", pres(x.p), x.p_min != null ? `${pres(x.p_min)} to ${pres(x.p_max)}` : "average")),
        x.text || x.partial ? el("p", { class: "note hsky" }, x.kind ? icon(x.kind, true, 18) : null,
          `${x.text || ""}${x.text && x.partial ? " · " : ""}${x.partial ? "today so far" : ""}`) : null];
    }
    const kinds = s.kinds || {};
    const sky = [["clear", "sunny"], ["partly", "partly cloudy"], ["cloudy", "cloudy"], ["rain", "with rain"], ["snow", "with snow or mix"]]
      .filter(([k]) => kinds[k]).map(([k, w]) => `${kinds[k]} ${w}`).join(" · ");
    const want = hd.days.length;
    return [el("div", { class: "kpis hist-kpis" },
      tile("Warmest", deg(s.hi && s.hi.v), s.hi ? shortDay(s.hi.date) : ""),
      tile("Coldest", deg(s.lo && s.lo.v), s.lo ? shortDay(s.lo.date) : ""),
      tile("Average high / low", `${deg(s.avg_hi)} / ${deg(s.avg_lo)}`, `over ${s.days} day${s.days === 1 ? "" : "s"}`),
      tile("Rain", rain(s.rain || 0), `${s.rain_days} day${s.rain_days === 1 ? "" : "s"} with rain`),
      s.wettest ? tile("Wettest day", rain(s.wettest.v), shortDay(s.wettest.date)) : null,
      windOk && s.gust ? tile("Strongest gust", wind(s.gust.v), shortDay(s.gust.date)) : null),
      el("p", { class: "note", text: `${sky ? `Days: ${sky}.` : ""}${s.days < want ? ` Readings on ${s.days} of ${want} days${first && first > hd.from ? ` (the record starts ${shortDay(first)})` : ""}.` : ""}` })];
  }

  // small multiples on one time axis, one crosshair: temperature, rain, wind, humidity, pressure.
  // A day or a week is drawn per hour, a month or a year per day.
  function drawHistory(host, hd) {
    host.replaceChildren();
    host._hist = null;
    const hourly = Array.isArray(hd.hours), windOk = !hd.meta.wind_sensor_suspect;
    const mids = hd.midnights || [], nDays = mids.length - 1;
    if (nDays < 1) return;
    const x0 = mids[0], x1 = mids[nDays];
    const pts = hourly
      ? hd.hours.map((r) => ({ t: r.t + 1800, a: r.t, b: r.t + 3600, r }))
      : hd.days.filter((x) => !x.missing).map((x) => ({ t: (x.t0 + x.t1) / 2, a: x.t0, b: x.t1, r: x }));
    if (!pts.length) { host.append(el("p", { class: "sub", text: "No station readings in this period." })); return; }
    const W = Math.max(300, Math.round(host.clientWidth || 640));
    const M = { l: 44, r: 12 };
    const X = (t) => M.l + ((t - x0) / (x1 - x0)) * (W - M.l - M.r);
    const parts = [];
    // [x, y] points with a break across any missing hour or day, so a gap is never drawn over
    const series = (val, Y) => {
      const out = [];
      let prev = null;
      for (const p of pts) {
        if (prev && p.a - prev.b > 60) out.push(null);
        const v = val(p.r);
        out.push(v == null ? null : [X(p.t), Y(v)]);
        prev = p;
      }
      return out;
    };
    const lab = (svg, x, y, s, cls) => {
      if (x >= M.l + 10 && x <= W - M.r - 10) svg.append(sv("text", { x, y, "text-anchor": "middle", class: cls || null }, s));
    };
    function frame(title, height, ticks, fmtTick, withX, keys, top = 8) {
      const bottom = withX ? 24 : 6, H = height + top + bottom;
      const svg = sv("svg", { class: "chart", width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": title });
      const y0 = ticks[0], y1 = ticks[ticks.length - 1];
      const Y = (v) => top + height - ((v - y0) / (y1 - y0 || 1)) * height;
      for (const v of ticks) {
        svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: Y(v), y2: Y(v), class: "c-grid" }),
          sv("text", { x: M.l - 6, y: Y(v) + 3.5, "text-anchor": "end" }, fmtTick(v)));
      }
      // day boundaries (a day or a week) or the months (a year) as hairlines
      for (let i = 1; i < nDays; i++) {
        if (nDays > 62 ? addDays(hd.from, i).slice(8) !== "01" : nDays > 8) continue;
        svg.append(sv("line", { x1: X(mids[i]), x2: X(mids[i]), y1: top, y2: top + height, class: "c-day" }));
      }
      if (withX) {
        const yl = top + height + 17;
        svg.append(sv("line", { x1: M.l, x2: W - M.r, y1: top + height, y2: top + height, class: "c-axis" }));
        if (nDays === 1) {
          const step = W < 560 ? 6 : 3;
          for (let t = x0 + 3600; t < x1; t += 3600) if (hour24(t) % step === 0) lab(svg, X(t), yl, hourLbl(t));
        } else if (nDays <= 8) {
          for (let i = 0; i < nDays; i++) lab(svg, X((mids[i] + mids[i + 1]) / 2), yl, dayName(addDays(hd.from, i)), "lbl");
        } else if (nDays <= 62) {
          const every = W < 560 ? 7 : 5;
          for (let i = 0; i < nDays; i++) {
            const dn = Number(addDays(hd.from, i).slice(8));
            if (dn === 1 || dn % every === 0) lab(svg, X((mids[i] + mids[i + 1]) / 2), yl, String(dn), dn === 1 ? "lbl" : null);
          }
        } else {
          for (let i = 0; i < nDays; i++) {
            const dt = addDays(hd.from, i);
            if (dt.slice(8) === "15") lab(svg, X(mids[i]), yl, dfmt(dt, { month: W < 560 ? "narrow" : "short" }));
          }
        }
      }
      const cross = sv("line", { x1: 0, x2: 0, y1: top, y2: top + height, class: "c-cross", visibility: "hidden" });
      svg.append(cross);
      host.append(el("div", { class: "chart-block" }, el("div", { class: "legend" }, el("span", { class: "ttl-t" }, el("b", { text: title })), keys || []), svg));
      const part = { svg, Y, cross, dots: [], top, height };
      parts.push(part);
      return part;
    }
    const put = (part, node) => part.svg.insertBefore(node, part.cross);
    const hoverDot = (part, y) => {
      const dot = sv("circle", { r: 4.5, class: "c-dot", visibility: "hidden" });
      part.svg.append(dot);
      part.dots.push({ dot, y });
    };
    const key = (cls, text) => el("span", null, el("i", { class: cls }), text);

    // temperature: hourly average + the hour's range, or each day's low-to-high
    const tv = [];
    for (const p of pts) for (const v of hourly ? [p.r.tmin, p.r.tmax] : [p.r.lo, p.r.hi]) if (v != null) tv.push(toT(v));
    if (tv.length) {
      const slot = X(x0 + 86400) - X(x0), bars = !hourly && slot >= 5;
      const T = frame("Temperature", 150, niceTicks(Math.min(...tv), Math.max(...tv), 4), (v) => `${v}°`, false,
        hourly ? [key("key-line k-fc", "Hourly average"), key("key-wash k-band", "Low to high within the hour")]
          : bars ? [key("key-wash k-bar", "Each day's low to high")]
            : [key("key-line k-fc", "Daily average"), key("key-wash k-band", "Low to high")], 18);
      const Yt = (v) => T.Y(toT(v));
      if (bars) {
        const w = Math.max(3, Math.min(14, slot - 2));
        for (const p of pts) {
          if (p.r.hi == null || p.r.lo == null) continue;
          const yT = Yt(p.r.hi), yB = Yt(p.r.lo);
          put(T, sv("rect", { x: X(p.t) - w / 2, y: yT, width: w, height: Math.max(2, yB - yT), rx: Math.min(4, w / 2), class: "c-bar" }));
        }
        hoverDot(T, (p) => (p.r.hi == null ? null : Yt(p.r.hi)));
        hoverDot(T, (p) => (p.r.lo == null ? null : Yt(p.r.lo)));
      } else {
        const rows = [];
        let prev = null;
        for (const p of pts) {
          if (prev && p.a - prev.b > 60) rows.push({ t: p.t, lo: null, hi: null });
          rows.push({ t: p.t, lo: hourly ? p.r.tmin : p.r.lo, hi: hourly ? p.r.tmax : p.r.hi });
          prev = p;
        }
        const band = bandPath(rows, X, T.Y);
        if (band) put(T, sv("path", { d: band, class: "c-band" }));
        const mean = (r) => (hourly ? r.temp : r.mean);
        put(T, sv("path", { d: linePath(series(mean, Yt)), class: "c-fc" }));
        hoverDot(T, (p) => (mean(p.r) == null ? null : Yt(mean(p.r))));
      }
      // the period's extremes, labelled -- selectively, never every point
      const hiOf = (r) => (hourly ? r.tmax : r.hi), loOf = (r) => (hourly ? r.tmin : r.lo);
      const withHi = pts.filter((p) => hiOf(p.r) != null), withLo = pts.filter((p) => loOf(p.r) != null);
      if (withHi.length && withLo.length) {
        const hp = withHi.reduce((a, b) => (hiOf(b.r) > hiOf(a.r) ? b : a)), lp = withLo.reduce((a, b) => (loOf(b.r) < loOf(a.r) ? b : a));
        for (const [p, v, above] of [[hp, hiOf(hp.r), true], [lp, loOf(lp.r), false]]) {
          const x = X(p.t), y = Yt(v);
          let lx = Math.min(Math.max(x, M.l + 16), W - M.r - 16), ly = above ? y - 8 : y + 15, anchor = "middle";
          if (ly < T.top + 8 || ly > T.top + T.height + 4) {                 // no room: beside it
            const right = x < W - M.r - 40;
            lx = right ? x + 8 : x - 8; ly = y + 4; anchor = right ? "start" : "end";
          }
          put(T, sv("text", { x: lx, y: ly, "text-anchor": anchor, class: "lbl" }, deg(v)));
        }
      }
    }

    // rain: per hour (a day or a week) or per day, as measured by the station
    const rmax = Math.max(0, ...pts.map((p) => p.r.rain || 0));
    const R = frame(`Rain (${imp() ? "in" : "mm"})`, 64, niceTicks(0, Math.max(imp() ? 0.1 : 2, toR(rmax)), 2),
      (v) => (imp() ? v.toFixed(v > 0 && v < 1 ? 2 : 1) : `${v}`), false, null);
    let best = null;
    for (const p of pts) {
      const mm = p.r.rain || 0;
      if (mm <= 0) continue;
      const xa = X(p.a) + 1, w = Math.max(1.5, X(p.b) - X(p.a) - 2);
      const hgt = Math.max(1.5, R.Y(0) - R.Y(toR(mm))), y = R.Y(0) - hgt;
      put(R, sv("path", { d: barPath(xa, y, w, hgt, Math.min(3, w / 2)), class: "c-bar" }));
      if (!best || mm > best.mm) best = { mm, x: xa + w / 2, y };
    }
    if (best && best.mm >= hd.meta.rainy_mm) put(R, sv("text", { x: Math.min(Math.max(best.x, M.l + 18), W - M.r - 18), y: best.y - 5, "text-anchor": "middle", class: "lbl" }, rain(best.mm)));
    if (!best) R.svg.append(sv("text", { x: (M.l + W - M.r) / 2, y: R.top + R.height / 2 + 4, "text-anchor": "middle" }, "No rain measured"));

    // wind: average + gusts -- left out while the anemometer is suspect (the note says why)
    if (windOk) {
      const wv = [];
      for (const p of pts) for (const v of [p.r.wind, p.r.gust]) if (v != null) wv.push(toW(v));
      if (wv.length) {
        const Wn = frame(`Wind (${wUnit()})`, 84, niceTicks(0, Math.max(5, ...wv), 3), (v) => `${v}`, false,
          [key("key-line k-fc", hourly ? "Average" : "Daily average"), key("key-line k-gust", hourly ? "Strongest gust" : "The day's strongest gust")]);
        const Yw = (v) => Wn.Y(toW(v));
        put(Wn, sv("path", { d: linePath(series((r) => r.gust, Yw)), class: "c-gust" }));
        put(Wn, sv("path", { d: linePath(series((r) => r.wind, Yw)), class: "c-fc" }));
        hoverDot(Wn, (p) => (p.r.wind == null ? null : Yw(p.r.wind)));
      }
    }

    // humidity, then pressure (which carries the time axis)
    const Hm = frame(hourly ? "Humidity (%)" : "Humidity, daily average (%)", 56, [0, 50, 100], (v) => `${v}%`, false, null);
    put(Hm, sv("path", { d: linePath(series((r) => r.rh, Hm.Y)), class: "c-fc" }));
    hoverDot(Hm, (p) => (p.r.rh == null ? null : Hm.Y(p.r.rh)));
    const pv = pts.map((p) => p.r.p).filter((v) => v != null).map(toP);
    const Pr = frame(`${hourly ? "Pressure" : "Pressure, daily average"} (${imp() ? "inHg" : "hPa"})`, 56,
      niceTicks(Math.min(...pv), Math.max(...pv), 2), (v) => (imp() ? v.toFixed(2) : `${Math.round(v)}`), true, null);
    put(Pr, sv("path", { d: linePath(series((r) => r.p, (v) => Pr.Y(toP(v)))), class: "c-fc" }));
    hoverDot(Pr, (p) => (p.r.p == null ? null : Pr.Y(toP(p.r.p))));

    host._hist = { pts, X, parts, M, W, hourly, windOk };
  }

  function placeTip(host, tip, x, px, py) {
    const box = host.getBoundingClientRect();
    const tw = tip.offsetWidth || 180, th = tip.offsetHeight || 100;
    let left = px != null ? px + 14 : x + 14;
    if (left + tw > box.width) left = (px != null ? px : x) - tw - 14;
    let top = py != null ? py - th / 2 : 30;
    top = Math.max(0, Math.min(top, host.offsetHeight - th));
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${top}px`;
  }
  function showHist(host, tip, idx, px, py) {
    const c = host._hist;
    if (!c || !c.pts.length) return;
    idx = Math.max(0, Math.min(c.pts.length - 1, idx));
    const p = c.pts[idx], x = c.X(p.t), r = p.r;
    S.hoverT = p.t;
    for (const part of c.parts) {
      part.cross.setAttribute("x1", x); part.cross.setAttribute("x2", x); part.cross.setAttribute("visibility", "visible");
      for (const { dot, y } of part.dots) {
        const yy = y(p);
        if (yy == null) { dot.setAttribute("visibility", "hidden"); continue; }
        dot.setAttribute("cx", x); dot.setAttribute("cy", yy); dot.setAttribute("visibility", "visible");
      }
    }
    const row = (k, val, label) => el("div", { class: "row" }, el("i", { class: k }), el("b", { text: val }), el("span", { class: "l", text: label }));
    const rows = [];
    if (c.hourly) {
      rows.push(el("div", { class: "when", text: `${dow(p.a)} ${hourLbl(p.a)}` }));
      rows.push(row("key-line k-fc", deg(r.temp), r.tmin != null ? `${deg(r.tmin)} to ${deg(r.tmax)} in the hour` : "average"));
      rows.push(row("key-wash k-bar", rain(r.rain || 0), "rain"));
      if (c.windOk) rows.push(row("key-line k-gust", wind(r.gust), `gusts · average ${wind(r.wind)}`));
      rows.push(row("key-line", pct(r.rh), "humidity"));
      rows.push(row("key-line", pres(r.p), "pressure"));
    } else {
      rows.push(el("div", { class: "when", text: shortDay(r.date) }));
      if (r.text) rows.push(el("div", { class: "row" }, icon(r.kind, true, 18), el("span", { text: r.text })));
      rows.push(row("key-wash k-bar", `${deg(r.hi)} / ${deg(r.lo)}`, "high / low"));
      rows.push(row("key-wash k-bar", rain(r.rain || 0), "rain"));
      if (c.windOk && r.gust != null) rows.push(row("key-line k-gust", wind(r.gust), "strongest gust"));
      rows.push(row("key-line", pct(r.rh), "humidity"));
      const f = r.forecast && (r.forecast.day_ahead || r.forecast.same_day);
      if (f) rows.push(el("div", { class: "row" }, el("span", { class: "l", text: `Forecast ${r.forecast.day_ahead ? "the day before" : "that morning"}: ${deg(f.hi)} / ${deg(f.lo)}` })));
    }
    if (tip._t !== S.hoverT || !tip.classList.contains("show")) { tip.replaceChildren(...rows); tip._t = S.hoverT; }
    tip.classList.add("show");
    placeTip(host, tip, x, px, py);
  }
  function hideHist(host, tip) {
    const c = host._hist;
    S.hoverT = null; tip._t = null;
    tip.classList.remove("show");
    if (!c) return;
    for (const part of c.parts) {
      part.cross.setAttribute("visibility", "hidden");
      for (const { dot } of part.dots) dot.setAttribute("visibility", "hidden");
    }
  }
  function histCharts(hd) {
    const host = el("div", { class: "chart-stack", tabindex: "0", "aria-label": "Weather history charts. Use the left and right arrow keys to read values." });
    const tip = el("div", { class: "tip", role: "status" });
    let lastW = 0;
    const draw = () => {
      lastW = Math.round(host.clientWidth);
      drawHistory(host, hd);
      if (S.hoverT != null && host._hist) showHist(host, tip, nearestT(host._hist, S.hoverT));
    };
    afterAttach = draw;
    if (chartRO) chartRO.disconnect();
    chartRO = new ResizeObserver((ents) => {
      const w = Math.round(ents[0].contentRect.width);
      if (Math.abs(w - lastW) > 2) { lastW = w; draw(); }
    });
    chartRO.observe(host);
    host.addEventListener("pointermove", (e) => {
      const c = host._hist; if (!c) return;
      const b = host.getBoundingClientRect(), px = e.clientX - b.left;
      if (px < c.M.l - 4 || px > c.W - c.M.r + 4) { hideHist(host, tip); return; }
      showHist(host, tip, nearest(c, px), px, e.clientY - b.top);
    });
    host.addEventListener("pointerleave", () => hideHist(host, tip));
    host.addEventListener("keydown", (e) => {
      const c = host._hist; if (!c) return;
      let i = S.hoverT == null ? null : nearestT(c, S.hoverT);
      if (e.key === "ArrowRight") i = i == null ? 0 : i + 1;
      else if (e.key === "ArrowLeft") i = i == null ? c.pts.length - 1 : i - 1;
      else if (e.key === "Home") i = 0;
      else if (e.key === "End") i = c.pts.length - 1;
      else if (e.key === "Escape") { hideHist(host, tip); return; }
      else return;
      e.preventDefault();
      showHist(host, tip, i);
    });
    host.addEventListener("blur", () => hideHist(host, tip));
    return el("div", { class: "chart-host" }, host, tip);
  }

  function histTable(hd) {
    const windOk = !hd.meta.wind_sensor_suspect;
    const table = (cols, rows) => el("div", { class: "tbl-wrap" }, el("table", null,
      el("thead", null, el("tr", null, cols.filter(Boolean).map((t) => el("th", { scope: "col", text: t })))),
      el("tbody", null, rows.map((cells) => el("tr", null, cells.filter((v) => v !== false).map((v) => el("td", { text: v })))))));
    if (S.hist.range === "day" && Array.isArray(hd.hours)) {
      return table(["Time", "Temp", "Low–high", "Rain", windOk && "Wind", windOk && "Gusts", "Humidity", "Dew point", "Pressure"],
        hd.hours.map((r) => [hourLbl(r.t), deg(r.temp), r.tmin != null ? `${deg(r.tmin)}–${deg(r.tmax)}` : "",
          r.rain ? rain(r.rain) : "", windOk && wind(r.wind), windOk && wind(r.gust), pct(r.rh), deg(r.dew), pres(r.p)]));
    }
    return table(["Date", "Sky", "High", "Low", "Rain", windOk && "Gust", "Humidity", "Pressure", "Forecast the day before"],
      hd.days.map((x) => {
        if (x.missing) return [shortDay(x.date), "No readings", "", "", "", windOk && "", "", "", ""];
        const f = x.forecast && x.forecast.day_ahead;
        return [shortDay(x.date), x.text || "", deg(x.hi), deg(x.lo), x.rain ? rain(x.rain) : "", windOk && wind(x.gust),
          pct(x.rh), pres(x.p), f ? `${deg(f.hi)} / ${deg(f.lo)}` : ""];
      }));
  }

  // a week or a month: one row per day (pick one for its hours); a year: one row per month
  function rangeScale(vals) {
    const lo = Math.min(...vals), hi = Math.max(...vals);
    return (v) => Math.min(100, Math.max(0, ((toT(v) - lo) / (hi - lo || 1)) * 100));
  }
  function rangeBar(pos, lo, hi) {
    const bar = el("div", { class: "range", "aria-hidden": "true" }), fill = el("div", { class: "fill" });
    fill.style.left = `${pos(lo).toFixed(1)}%`;
    fill.style.right = `${(100 - pos(hi)).toFixed(1)}%`;
    bar.append(fill);
    return bar;
  }
  function histDayList(hd) {
    const have = hd.days.filter((x) => !x.missing && x.lo != null && x.hi != null);
    if (!have.length) return null;
    const pos = rangeScale(have.flatMap((x) => [toT(x.lo), toT(x.hi)]));
    const rows = hd.days.map((x) => {
      if (x.missing || x.lo == null) {
        return el("div", { class: "hday gap" }, el("span", { class: "dn", text: dayName(x.date) }), el("span", { class: "sub", text: "No readings" }));
      }
      const wet = (x.rain || 0) >= hd.meta.rainy_mm;
      return el("button", { type: "button", class: "hday", onclick: () => { goHist("day", x.date, false); window.scrollTo(0, 0); },
        "aria-label": `${shortDay(x.date)}${x.partial ? " so far" : ""}: ${x.text ? `${x.text}, ` : ""}high ${deg(x.hi)}, low ${deg(x.lo)}, ${wet ? `${rain(x.rain)} of rain` : "no rain"}` },
        el("span", { class: "dn", text: dayName(x.date) }), x.kind ? icon(x.kind, true, 26) : el("span"),
        el("span", { class: "lo", text: deg(x.lo) }), rangeBar(pos, x.lo, x.hi), el("span", { class: "hi", text: deg(x.hi) }),
        el("span", { class: "rn", text: wet ? rain(x.rain) : "" }));
    });
    return el("section", { class: "card", "aria-labelledby": "hd-h" },
      el("div", { class: "card-head" }, el("h2", { id: "hd-h", text: "Day by day" }), el("span", { class: "sub", text: "Pick a day for its hours, its forecast and its briefings" })),
      el("div", { class: "hdays" }, rows));
  }
  function histMonthList(hd) {
    const by = new Map();
    for (const x of hd.days) {
      if (x.missing || x.hi == null || x.lo == null) continue;
      const k = x.date.slice(0, 7);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(x);
    }
    if (!by.size) return null;
    const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
    const months = [...by.entries()].map(([k, xs]) => ({ k, n: xs.length, hi: avg(xs.map((x) => x.hi)), lo: avg(xs.map((x) => x.lo)),
      rain: xs.reduce((s, x) => s + (x.rain || 0), 0), wet: xs.filter((x) => (x.rain || 0) >= hd.meta.rainy_mm).length,
      sunny: xs.filter((x) => x.kind === "clear").length }));
    const pos = rangeScale(months.flatMap((m) => [toT(m.lo), toT(m.hi)]));
    const rows = months.map((m) => {
      const [y, mo] = ymd(`${m.k}-01`);
      return el("button", { type: "button", class: "hmon", onclick: () => { goHist("month", isoOf(y, mo, monthDays(y, mo)), false); window.scrollTo(0, 0); },
        title: `${m.wet} days with rain · ${m.sunny} sunny · readings on ${m.n} days`,
        "aria-label": `${dfmt(`${m.k}-15`, { month: "long" })}: average high ${deg(m.hi)}, average low ${deg(m.lo)}, ${rain(m.rain)} of rain on ${m.wet} days, ${m.sunny} sunny days` },
        el("span", { class: "dn", text: dfmt(`${m.k}-15`, { month: "short" }) }),
        el("span", { class: "lo", text: deg(m.lo) }), rangeBar(pos, m.lo, m.hi), el("span", { class: "hi", text: deg(m.hi) }),
        el("span", { class: "rn", text: rain(m.rain) }));
    });
    return el("section", { class: "card", "aria-labelledby": "hm-h" },
      el("div", { class: "card-head" }, el("h2", { id: "hm-h", text: "Month by month" }), el("span", { class: "sub", text: "Average low and high, and the month's rain" })),
      el("div", { class: "hmons" }, rows));
  }

  // one day: how the forecast did, the unusual weather noted, the briefings written
  function histDayDetail(hd) {
    const x = hd.days[0];
    if (!x || x.missing) return [];
    const out = [];
    const f = x.forecast || {};
    if (f.day_ahead || f.same_day) {
      const line = (lbl, v) => el("p", null, el("b", { text: `${lbl}: ` }), `high ${deg(v.hi)}, low ${deg(v.lo)}${v.pop != null ? `, ${pct(v.pop)} chance of rain` : ""}`);
      out.push(el("section", { class: "card", "aria-labelledby": "fd-h" }, el("h2", { id: "fd-h", text: "How the forecast did" }),
        f.day_ahead ? line("Forecast the day before", f.day_ahead) : null,
        f.same_day ? line("Forecast that morning", f.same_day) : null,
        el("p", null, el("b", { text: `Measured${x.partial ? " so far" : ""}: ` }), `high ${deg(x.hi)}, low ${deg(x.lo)}, ${rain(x.rain || 0)} of rain`)));
    }
    if (x.events && x.events.length) {
      out.push(el("section", { class: "card happen", "aria-labelledby": "fe-h" }, el("h2", { id: "fe-h", text: "Unusual weather" }),
        el("ul", { class: "events" }, x.events.map((e) => evItem(e)))));
    }
    const bs = (x.briefings || []).slice().reverse();                         // newest first
    const whyWords = { refresh: " · refreshed", upgrade: " · rewritten by Claude" };
    out.push(el("section", { class: "card", "aria-labelledby": "fb-h" },
      el("h2", { id: "fb-h", text: bs.length > 1 ? "Briefings written that day" : "Briefing written that day" }),
      bs.length ? bs.map((b, i) => {
        const { via, clean } = localVia(b.text || "");
        const head = `${clock(b.ts)} · ${via}${whyWords[b.why] || ""}`;
        const body = b.text ? mdBody(clean) : null;
        return i === 0 ? el("div", { class: "brief" }, el("p", { class: "sub", text: head }), body)
          : el("details", { class: "brief" }, el("summary", { text: head }), body);
      }) : el("p", { class: "sub", text: hd.meta.first_briefing && x.date < hd.meta.first_briefing
        ? `Briefings are kept from ${shortDay(hd.meta.first_briefing)} on.` : "None was written that day." })));
    return out;
  }

  function headerLite() {
    return el("header", { class: "top" }, el("div", null, el("h1", { text: "LocalCast" })),
      el("div", { class: "top-right" }, pageSwitch(), siteSwitch()));
  }
  function renderHistory() {
    const app = document.getElementById("app"), h = S.hist, hd = h.data, q = histReq(), d = S.data;
    const loading = h.busy || !!(hd && h.key !== q.key);
    const body = [el("section", { class: "card hist-top", "aria-label": "Period" }, histControls(q, hd),
      h.error ? el("p", { class: "bad-text", role: "alert", text: h.error }) : null,
      hd ? histKpis(hd) : el("p", { class: "sub", role: "status", text: h.busy ? "Loading the history…" : "" }))];
    if (hd) {
      body.push(el("section", { class: "card", "aria-labelledby": "hc-h" },
        el("div", { class: "card-head" }, el("h2", { id: "hc-h", text: "Measured by the station" }),
          el("span", { class: "sub", text: (h.view === "table" ? h.range === "day" : Array.isArray(hd.hours)) ? "hour by hour" : "day by day" })),
        h.view === "table" ? histTable(hd) : histCharts(hd),
        hd.meta.wind_sensor_suspect ? el("p", { class: "note", text: "Wind isn't shown: this station's anemometer reads far below every weather model, so its wind would mislead (see System health)." }) : null,
        el("p", { class: "note", text: "Rain is what the station's sensor measured; it doesn't catch snow. Sunny and cloudy come from its sunshine sensor." })));
      if (h.view === "table" && chartRO) { chartRO.disconnect(); chartRO = null; }
      if (h.range === "day") body.push(...histDayDetail(hd));
      else body.push(h.range === "year" ? histMonthList(hd) : histDayList(hd));
    }
    app.replaceChildren(el("div", { class: `wrap${S.failing ? " stale" : ""}` }, d ? header(d) : headerLite(), banner(),
      el("main", { class: `hist${loading ? " loading" : ""}` }, body), d ? footer(d) : null));
    if (afterAttach) { const f = afterAttach; afterAttach = null; f(); }
    document.title = `History · ${histTitle(h.range, q.from, q.to)} — LocalCast`;
  }

  // ---------------------------------------------------------------- render + refresh
  function banner() {
    const age = S.lastOk ? Math.round((Date.now() - S.lastOk) / 60000) : null;
    return el("div", { class: `banner${S.failing ? " show" : ""}`, role: "status" }, el("i", { class: "dot lvl-warn" }),
      S.failing ? `${S.error}. Showing data from ${age == null ? "earlier" : `${age} min ago`}; retrying every minute.` : "");
  }

  let deferred = false;
  const readerBusy = () => {
    const n = document.activeElement;
    return !!n && (n.id === "ask-q" || !!(n.closest && n.closest(".chart-stack, .tbl-wrap")));
  };
  // the timer's rebuild, deferred while the reader is busy (a click or a choice calls render())
  function refresh() {
    if (readerBusy()) { deferred = true; return; }
    deferred = false;
    render();
  }
  const catchUp = () => { if (deferred && !readerBusy()) { deferred = false; render(); } };
  document.addEventListener("focusout", () => setTimeout(catchUp, 0));   // focus has moved on by the next tick
  setInterval(catchUp, 2000);      // and a check: focusout doesn't fire in every case (an unfocused window)

  function render() {
    if (S.page === "history") return renderHistory();
    if (S.site === "both") return renderBoth();
    const d = S.data, app = document.getElementById("app");
    if (!d) return;
    // keep the reader's place across the 60 s refresh
    const keep = { strip: (document.getElementById("strip") || {}).scrollLeft || 0, open: {} };
    for (const id of ["acc-details", "ok-details"]) { const n = document.getElementById(id); if (n) keep.open[id] = n.open; }
    keep.tbl = [...document.querySelectorAll(".tbl-wrap")].map((n) => [n.scrollTop, n.scrollLeft]);
    const hz = hazards(d);
    const main = el("div", { class: "col" }, hero(d), tomorrow(d), hz, happenings(d), strip(d), charts(), panel(d));
    const side = el("div", { class: "col" }, askCard(d), days(d), digest(d), accuracy(d), weekly(d), health(d));
    const refocus = keepFocus();
    app.replaceChildren(el("div", { class: `wrap${S.failing ? " stale" : ""}` }, header(d), banner(), el("main", { class: "grid" }, main, side), footer(d)));
    if (afterAttach) { const f = afterAttach; afterAttach = null; f(); }
    refocus();
    const st = document.getElementById("strip"); if (st) st.scrollLeft = keep.strip;
    for (const [id, open] of Object.entries(keep.open)) { const n = document.getElementById(id); if (n) n.open = open; }
    document.querySelectorAll(".tbl-wrap").forEach((n, i) => { if (keep.tbl[i]) [n.scrollTop, n.scrollLeft] = keep.tbl[i]; });
    document.title = `${deg(d.now.temp)} ${d.now.text || ""} · ${d.meta.locale || d.meta.site} — LocalCast`;
  }

  // the public page: which sites it has, and the first one is HOME. A site taken off the page (or
  // a remembered "home" / "occ" from before v0.31.2) falls back to it.
  async function publicSites() {
    try {
      const r = await fetch("data/sites.json", { cache: "no-store" });
      const list = r.ok ? await r.json() : null;
      if (!Array.isArray(list) || !list.length) return;
      S.sites = list; HOME = list[0].id;
      if (S.site !== "both" && !list.some((x) => x.id === S.site)) S.site = HOME;
    } catch (e) { /* the dashboard fetch below says what went wrong */ }
  }

  async function load() {
    const seq = ++S.seq;
    if (PUBLIC && !S.sites.length) {
      await publicSites();
      if (seq !== S.seq) return;
    }
    const site = S.site;
    if (site === "both") return loadBoth(seq);
    try {
      const r = await fetch(dashUrl(), { cache: "no-store" });
      let d = null;
      try { d = await r.json(); } catch (e) { /* not JSON: a proxy or a crash page */ }
      if (seq !== S.seq) return;                         // the site was switched meanwhile
      if (d && Array.isArray(d.sites)) S.sites = d.sites;
      if (r.status === 404 && site !== HOME) {                   // a site that was removed
        S.site = HOME; setPref("lc.site", HOME);
        syncUrl();
        if (S.page === "history") loadHistory();
        return load();
      }
      if (!r.ok) throw new Error(d && d.error ? d.error : `Can't reach LocalCast (HTTP ${r.status})`);
      if (d.meta && d.meta.tz && d.meta.tz !== TZ) { TZ = d.meta.tz; for (const k of Object.keys(fmts)) delete fmts[k]; }
      const quiet = S.page === "history" && S.data && !S.failing;
      S.data = d; S.lastOk = Date.now(); S.failing = false;
      if (S.page === "history") { keepHistoryFresh(); if (quiet) return; }
      refresh();
    } catch (e) {
      if (seq !== S.seq) return;
      S.failing = true;
      S.error = e && e.message && !(e instanceof TypeError) ? e.message : "Can't reach LocalCast (network error)";
      if (S.data) refresh();
      else document.getElementById("app").replaceChildren(el("div", { class: "wrap" },
        el("header", { class: "top" }, el("div", null), el("div", { class: "top-right" }, siteSwitch())),
        el("p", { class: "boot", text: `${S.error}. Retrying every minute…` })));
    }
  }
  load();
  if (S.page === "history") loadHistory();
  setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);   // a hidden tab doesn't poll
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - S.lastOk > REFRESH_MS / 2) load(); });
})();
