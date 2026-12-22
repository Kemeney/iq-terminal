"use strict";
const $ = (s) => document.querySelector(s);
/* Same localStorage keys as the previous version, so an existing PIN/webhook on a device carries over. */
const LS = { webhook: "sc_webhook", pinHash: "sc_pin_hash", pinSalt: "sc_pin_salt", fails: "sc_fails", cooldown: "sc_cooldown_until", journal: "sc_journal", favorites: "sc_favorites" };
const BLOCKED = new Set(["GBPUSD", "USDJPY"]); // data-only on IQ, never send
const TF_MS = { "1m": 60e3, "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3, "1d": 86400e3, "1w": 604800e3 };

/* Feed map: pair -> Hyperliquid coin + label. Verified live 2026-12-22 (candleSnapshot, CORS *).
   xyz dex = tokenized stocks/commodities/FX on Hyperliquid. */
const FEEDS = {
  XAUUSD: { coin: "xyz:GOLD", label: "Hyperliquid xyz:GOLD" },
  XAGUSD: { coin: "xyz:SILVER", label: "Hyperliquid xyz:SILVER" },
  BTCUSD: { coin: "BTC", label: "Hyperliquid BTC" },
  ETHUSD: { coin: "ETH", label: "Hyperliquid ETH" },
  SOLUSD: { coin: "SOL", label: "Hyperliquid SOL" },
  XRPUSD: { coin: "XRP", label: "Hyperliquid XRP" },
  EURUSD: { coin: "xyz:EUR", label: "Hyperliquid xyz:EUR" },
  WTIUSD: { coin: "xyz:CL", label: "Hyperliquid xyz:CL (WTI)" },
  NAS100: { coin: "xyz:XYZ100", label: "Hyperliquid xyz:XYZ100 (Nasdaq-100 proxy)" },
  /* AUDUSD, USDCAD, US30: no working public feed found -> honest unavailable, manual sender still works */
};
const CRYPTO = new Set(["BTCUSD", "ETHUSD", "SOLUSD", "XRPUSD"]);

let unlocked = false;
let relockTimer = null, refreshTimer = null, lastActivity = 0;
let chartTF = "15m";
let chartCandles = [], hoverIdx = -1;
let signal = { verdict: "NO TRADE", pair: "", entry: null, R: null, side: null };
let pendingPayload = null, pendingMsgSel = "#send-message", pendingAction = null;
let mode = "MANUAL";               // always starts MANUAL; AUTO never persists across lock/reload
let priceMap = {};                 // pair -> last known live price
let favQuotes = {};                // pair -> {price, changePct}
let autoTick = 0;

function msg(sel, text, kind = "") { const e = $(sel); if (e) { e.textContent = text; e.className = `message ${kind}`.trim(); } }
function webhook() { return localStorage.getItem(LS.webhook) || ""; }
function selectedPair() {
  const v = $("#pair").value;
  return (v === "__custom" ? $("#custom-pair").value : v).trim().toUpperCase();
}
function fmt(n, pair = "") {
  if (n == null || !isFinite(n)) return "—";
  const d = Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 10 ? 3 : 5;
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

/* ---------- PIN gate ---------- */
async function hashPin(pin, salt) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${pin}`));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function setPin(pin) {
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(LS.pinSalt, salt);
  localStorage.setItem(LS.pinHash, await hashPin(pin, salt));
  localStorage.setItem(LS.fails, "0"); localStorage.removeItem(LS.cooldown);
}
function cooldownUntil() { return Number(localStorage.getItem(LS.cooldown) || 0); }
function pinIsSet() { return Boolean(localStorage.getItem(LS.pinHash)); }
function renderPinGate() {
  const cd = cooldownUntil(), firstTime = !pinIsSet();
  $("#pin-confirm-wrap").classList.toggle("hidden", !firstTime);
  $("#pin-reset").classList.toggle("hidden", firstTime);
  $("#pin-submit").textContent = firstTime ? "Set PIN" : "Unlock";
  $("#pin").placeholder = firstTime ? "New PIN" : "PIN";
  $("#pin").autocomplete = firstTime ? "new-password" : "current-password";
  if (firstTime) msg("#pin-message", "");
  else if (cd > Date.now()) {
    msg("#pin-message", `Locked until ${new Date(cd).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`, "error");
  } else {
    const fails = Number(localStorage.getItem(LS.fails) || 0);
    msg("#pin-message", fails > 0 ? `${3 - fails} attempts left` : "", fails > 0 ? "error" : "");
  }
}
function showApp() {
  unlocked = true;
  $("#pin-gate").classList.add("hidden");
  $("#app").classList.remove("hidden");
  armRelock(); renderWebhook(); renderPreview(); renderMode(); renderFavorites(); renderPositions();
  loadAll();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (unlocked && !document.hidden) loadAll(); }, 30000);
}
function lock() {
  unlocked = false;
  mode = "MANUAL"; renderMode();   // AUTO always stops on lock
  clearInterval(refreshTimer); clearTimeout(relockTimer);
  chartCandles = []; signal = { verdict: "NO TRADE", pair: "", entry: null, R: null, side: null };
  $("#app").classList.add("hidden");          // hide signal, chart, webhook — everything
  $("#pin-gate").classList.remove("hidden");
  $("#pin").value = ""; $("#pin-confirm").value = ""; renderPinGate();
  setTimeout(() => $("#pin").focus(), 50);
}
function armRelock() {
  clearTimeout(relockTimer);
  if (unlocked) relockTimer = setTimeout(lock, 5 * 60 * 1000);
}
for (const ev of ["pointerdown", "keydown", "touchstart", "wheel"]) {
  document.addEventListener(ev, () => {
    if (!unlocked) return;
    const now = Date.now();
    if (now - lastActivity > 5000) { lastActivity = now; armRelock(); }
  }, { passive: true });
}
$("#unlock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pin = $("#pin").value.trim();
  const confirm = $("#pin-confirm").value.trim();
  $("#pin").value = ""; $("#pin-confirm").value = "";
  if (!/^\d{4,12}$/.test(pin)) { msg("#pin-message", "4–12 digits.", "error"); $("#pin").focus(); return; }
  if (!pinIsSet()) {
    /* First time: confirm field prevents a typo from becoming the PIN. No attempt is burned. */
    if (pin !== confirm) {
      msg("#pin-message", "PINs don't match.", "error");
      $("#pin").focus(); return;
    }
    await setPin(pin); showApp(); return;
  }
  if (cooldownUntil() > Date.now()) { renderPinGate(); return; }
  const ok = (await hashPin(pin, localStorage.getItem(LS.pinSalt))) === localStorage.getItem(LS.pinHash);
  if (ok) { localStorage.setItem(LS.fails, "0"); showApp(); return; }
  const fails = Number(localStorage.getItem(LS.fails) || 0) + 1;
  if (fails >= 3) {
    localStorage.setItem(LS.cooldown, String(Date.now() + 24 * 3600 * 1000));
    localStorage.setItem(LS.fails, "0");
  } else localStorage.setItem(LS.fails, String(fails));
  renderPinGate();
  if (cooldownUntil() <= Date.now()) {
    const left = 3 - Number(localStorage.getItem(LS.fails) || 0);
    msg("#pin-message", `Wrong PIN · ${left} left`, "error");
  }
});
/* Show/hide PIN eye toggle (controls both PIN fields) */
$("#pin-toggle").addEventListener("click", () => {
  const show = $("#pin").type === "password";
  $("#pin").type = show ? "text" : "password";
  $("#pin-confirm").type = show ? "text" : "password";
  const btn = $("#pin-toggle");
  btn.textContent = show ? "Hide" : "Show";
  btn.setAttribute("aria-label", show ? "Hide PIN" : "Show PIN");
  btn.setAttribute("aria-pressed", String(show));
  $("#pin").focus();
});
/* Forgot PIN: reset this device. Safe because the saved webhook is wiped too,
   so a reset can never be used to send signals — it must be re-pasted after unlock. */
$("#pin-reset").addEventListener("click", () => $("#reset-dialog").showModal());
$("#reset-cancel").addEventListener("click", () => $("#reset-dialog").close());
$("#reset-confirm").addEventListener("click", () => {
  for (const key of [LS.pinHash, LS.pinSalt, LS.fails, LS.cooldown, LS.webhook]) {
    localStorage.removeItem(key);
  }
  $("#reset-dialog").close();
  $("#pin").value = ""; $("#pin-confirm").value = "";
  renderPinGate();   // back to first-time "Create your PIN" state
  msg("#pin-message", "Reset. Set a new PIN.", "success");
  $("#pin").focus();
});
$("#lock-now").addEventListener("click", lock);
$("#change-pin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cur = $("#current-pin").value.trim(), next = $("#new-pin").value.trim();
  $("#current-pin").value = ""; $("#new-pin").value = "";
  if ((await hashPin(cur, localStorage.getItem(LS.pinSalt))) !== localStorage.getItem(LS.pinHash)) {
    msg("#change-pin-message", "Current PIN is wrong.", "error"); return;
  }
  if (!/^\d{4,12}$/.test(next)) { msg("#change-pin-message", "New PIN must be 4–12 digits.", "error"); return; }
  await setPin(next); armRelock();
  msg("#change-pin-message", "PIN changed.", "success");
});

/* ---------- Webhook (localStorage only) ---------- */
function renderWebhook() {
  const set = Boolean(webhook());
  const b = $("#webhook-badge");
  b.textContent = set ? "Saved on this device" : "Not set";
  b.className = `badge ${set ? "ready" : ""}`;
  $("#webhook-url").placeholder = set ? "Saved •••••••• (paste to replace)" : "https://…";
  updateBannerSend(); renderPreview();
}
$("#webhook-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const url = $("#webhook-url").value.trim();
  if (!/^https:\/\/.+/.test(url)) { msg("#webhook-message", "Paste a valid https webhook URL.", "error"); return; }
  localStorage.setItem(LS.webhook, url); $("#webhook-url").value = "";
  msg("#webhook-message", "Saved in this browser only.", "success"); renderWebhook();
});
$("#webhook-clear").addEventListener("click", () => {
  localStorage.removeItem(LS.webhook);
  msg("#webhook-message", "Webhook cleared from this browser."); renderWebhook();
});

/* ---------- Data ---------- */
function feedFor(pair) {
  if (FEEDS[pair]) return FEEDS[pair];
  const base = pair.replace(/(USD|USDC|USDT)$/, "");
  if (base && base !== pair) return { coin: base, label: `Hyperliquid ${base} (custom)`, custom: true };
  return null;
}
async function fetchHL(coin, tf) {
  const now = Date.now();
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval: tf, startTime: now - TF_MS[tf] * 320, endTime: now } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d) || d.length < 30) throw new Error("no candles");
  return d.map((c) => ({ t: c.t, o: +c.o, h: +c.h, l: +c.l, c: +c.c, v: +c.v }));
}
async function fetchBinance(pair, tf) {
  const sym = pair.replace(/USD$/, "USDT");
  const res = await fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=${tf}&limit=320`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d) || d.length < 30) throw new Error("no candles");
  return d.map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
}
async function fetchCandles(pair, tf) {
  const feed = feedFor(pair);
  if (!feed) throw new Error("no feed");
  try { return { candles: await fetchHL(feed.coin, tf), label: feed.label }; }
  catch (e) {
    if (CRYPTO.has(pair)) return { candles: await fetchBinance(pair, tf), label: `Binance ${pair.replace(/USD$/, "USDT")} (fallback)` };
    throw e;
  }
}

/* ---------- Indicators + Mekus signal ---------- */
function ema(values, period) {
  const k = 2 / (period + 1), out = new Array(values.length).fill(null);
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    prev = prev == null ? values[i] : values[i] * k + prev * (1 - k);
    if (i >= period - 1) out[i] = prev;
  }
  return out;
}
function atrSeries(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  let prev = null;
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(candles[i].h - candles[i].l,
      Math.abs(candles[i].h - candles[i - 1].c), Math.abs(candles[i].l - candles[i - 1].c));
    prev = prev == null ? tr : (prev * (period - 1) + tr) / period;
    if (i >= period) out[i] = prev;
  }
  return out;
}
function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; }
function tfTrend(candles) {
  const closes = candles.map((c) => c.c);
  const e21 = ema(closes, 21), e89 = ema(closes, 89);
  const i = closes.length - 1, price = closes[i];
  const a = e21[i], b = e89[i];
  let dir = "mixed";
  if (a > b && price > a) dir = "up";
  else if (a < b && price < a) dir = "down";
  return { dir, price, e21: a, e89: b };
}
function computeSignal(pair, byTF) {
  const reasons = [];
  const trends = {};
  for (const tf of ["15m", "1h", "4h"]) {
    trends[tf] = tfTrend(byTF[tf]);
    const t = trends[tf];
    reasons.push({ text: `${tf}: EMA21 ${t.e21 > t.e89 ? ">" : "<"} EMA89 · price ${t.price > t.e21 ? "above" : "below"} EMA21 → ${t.dir.toUpperCase()}`,
      cls: t.dir === "up" ? "up" : t.dir === "down" ? "down" : "" });
  }
  /* Volatility gate on 1h ATR% vs its recent median */
  const h1 = byTF["1h"], atrs = atrSeries(h1);
  const lastAtr = atrs[atrs.length - 1], price = h1[h1.length - 1].c;
  const atrPct = (lastAtr / price) * 100;
  const hist = atrs.slice(-60).filter((x, i) => x != null).map((x, i, arr) => (x / price) * 100);
  const med = median(hist), ratio = med ? atrPct / med : 1;
  const volOk = ratio <= 1.8 && ratio >= 0.4;
  reasons.push({ text: `Volatility: 1h ATR ${atrPct.toFixed(3)}% (${ratio.toFixed(2)}× median) → ${volOk ? "NORMAL" : "ABNORMAL"}`,
    cls: volOk ? "" : "down" });

  const dirs = ["15m", "1h", "4h"].map((tf) => trends[tf].dir);
  let verdict = "NO TRADE", side = null, why = "";
  if (!volOk) why = "Volatility abnormal — Mekus gate blocks entries.";
  else if (dirs.every((d) => d === "up")) { verdict = "BUY"; side = "LONG"; }
  else if (dirs.every((d) => d === "down")) { verdict = "SELL"; side = "SHORT"; }
  else why = "Timeframes disagree — no A+ setup, wait for alignment.";

  /* Overextension guard: don't chase price far from 1h EMA21 */
  if (side && lastAtr > 0) {
    const ext = Math.abs(price - trends["1h"].e21) / lastAtr;
    if (ext > 2.5) {
      reasons.push({ text: `Extension: price ${ext.toFixed(1)}× ATR from 1h EMA21 → TOO FAR, do not chase`, cls: "down" });
      verdict = "NO TRADE"; side = null; why = "Trend agrees but price is overextended — wait for a pullback toward EMA21.";
    }
  }
  return { verdict, side, pair, entry: price, R: lastAtr, reasons, why };
}
function renderSignal(sig, feedLabel) {
  signal = sig;
  const banner = $("#signal-banner");
  banner.className = `banner ${sig.verdict === "BUY" ? "buy" : sig.verdict === "SELL" ? "sell" : "neutral"}`;
  $("#verdict").textContent = sig.verdict;
  $("#signal-pair").textContent = `${sig.pair} · feed: ${feedLabel || "—"}${sig.why ? " · " + sig.why : ""}`;
  $("#signal-reasons").innerHTML = sig.reasons.map((r) => `<span class="${r.cls}">${r.text}</span>`).join("");
  if (sig.side && sig.R > 0) {
    const dir = sig.side === "LONG" ? 1 : -1, e = sig.entry, R = sig.R;
    const lvl = (name, v) => `<div><b>${name}</b>${fmt(v)}</div>`;
    $("#signal-levels").innerHTML =
      lvl("Entry (ref)", e) + lvl("SL · 1R", e - dir * R) + lvl("TP1 · 2R", e + dir * 2 * R) +
      lvl("TP2 · 4R", e + dir * 4 * R) + lvl("R = 1h ATR(14)", R);
  } else $("#signal-levels").innerHTML = "";
  updateBannerSend();
}
function updateBannerSend() {
  const btn = $("#banner-send");
  btn.disabled = !(unlocked && signal.side && webhook());
  btn.textContent = signal.side ? `Send ${signal.side} to webhook` : "Send to webhook";
  if (signal.side && !webhook()) msg("#banner-message", "Save your webhook URL below first, then send.", "error");
  else if (signal.side) msg("#banner-message", "");
}

/* ---------- Chart ---------- */
function drawChart() {
  const canvas = $("#chart"), wrap = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) return;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d"); ctx.scale(dpr, dpr);
  ctx.fillStyle = "#0b0e14"; ctx.fillRect(0, 0, W, H);
  const data = chartCandles.slice(-120);
  if (data.length < 2) return;
  const axisW = 64, timeH = 20, volH = Math.round(H * 0.14);
  const plotW = W - axisW, plotH = H - timeH - volH;
  let hi = -Infinity, lo = Infinity, vmax = 0;
  for (const c of data) { hi = Math.max(hi, c.h); lo = Math.min(lo, c.l); vmax = Math.max(vmax, c.v); }
  const pad = (hi - lo) * 0.06 || hi * 0.001; hi += pad; lo -= pad;
  const x = (i) => (i + 0.5) * (plotW / data.length);
  const y = (p) => ((hi - p) / (hi - lo)) * plotH;
  const bw = Math.max(1, (plotW / data.length) * 0.65);
  /* grid + price axis */
  ctx.font = "11px system-ui"; ctx.textBaseline = "middle";
  for (let g = 0; g <= 5; g++) {
    const p = lo + ((hi - lo) * g) / 5, yy = y(p);
    ctx.strokeStyle = "rgba(139,150,169,.10)"; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke();
    ctx.fillStyle = "#8b96a9"; ctx.fillText(fmt(p), plotW + 6, yy);
  }
  /* volume */
  data.forEach((c, i) => {
    const vh = vmax ? (c.v / vmax) * (volH - 6) : 0;
    ctx.fillStyle = c.c >= c.o ? "rgba(22,199,132,.55)" : "rgba(246,70,93,.55)";
    ctx.fillRect(x(i) - bw / 2, plotH + volH - vh, bw, vh);
  });
  /* candles */
  data.forEach((c, i) => {
    const up = c.c >= c.o, col = up ? "#16c784" : "#f6465d";
    ctx.strokeStyle = col; ctx.fillStyle = col;
    ctx.beginPath(); ctx.moveTo(x(i), y(c.h)); ctx.lineTo(x(i), y(c.l)); ctx.stroke();
    const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
    ctx.fillRect(x(i) - bw / 2, top, bw, Math.max(1, bot - top));
  });
  /* EMA lines (computed on full series, drawn on visible window) */
  const closes = chartCandles.map((c) => c.c);
  const offset = chartCandles.length - data.length;
  for (const [period, col] of [[21, "#f0a13c"], [89, "#4c8dff"]]) {
    const e = ema(closes, period);
    ctx.strokeStyle = col; ctx.lineWidth = 1.4; ctx.beginPath();
    let started = false;
    data.forEach((c, i) => {
      const v = e[offset + i]; if (v == null) return;
      if (!started) { ctx.moveTo(x(i), y(v)); started = true; } else ctx.lineTo(x(i), y(v));
    });
    ctx.stroke(); ctx.lineWidth = 1;
  }
  /* last price dashed + label */
  const last = data[data.length - 1], ly = y(last.c);
  ctx.strokeStyle = last.c >= last.o ? "#16c784" : "#f6465d";
  ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(plotW, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = last.c >= last.o ? "#16c784" : "#f6465d";
  ctx.fillRect(plotW + 2, ly - 9, axisW - 4, 18);
  ctx.fillStyle = "#000"; ctx.fillText(fmt(last.c), plotW + 6, ly);
  /* time axis */
  ctx.fillStyle = "#8b96a9";
  for (let g = 0; g < 5; g++) {
    const i = Math.floor((data.length - 1) * g / 4), d = new Date(data[i].t);
    const label = chartTF === "1d" || chartTF === "1w"
      ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" })
      : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    ctx.fillText(label, Math.min(x(i), plotW - 40), H - timeH / 2);
  }
  /* crosshair */
  if (hoverIdx >= 0 && hoverIdx < data.length) {
    ctx.strokeStyle = "rgba(200,210,225,.45)"; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x(hoverIdx), 0); ctx.lineTo(x(hoverIdx), plotH + volH); ctx.stroke(); ctx.setLineDash([]);
  }
  canvas._visible = data;
}
function priceHeader(candle, pair) {
  $("#ph-pair").textContent = pair;
  if (!candle) { $("#ph-ohlc").textContent = "—"; $("#ph-change").textContent = ""; return; }
  $("#ph-ohlc").textContent = `O ${fmt(candle.o)}  H ${fmt(candle.h)}  L ${fmt(candle.l)}  C ${fmt(candle.c)}`;
  const ch = ((candle.c - candle.o) / candle.o) * 100;
  const el = $("#ph-change");
  el.textContent = `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`;
  el.className = ch >= 0 ? "pos" : "neg";
}
$("#chart").addEventListener("pointermove", (e) => {
  const data = e.target._visible; if (!data) return;
  const rect = e.target.getBoundingClientRect();
  const plotW = rect.width - 64;
  const i = Math.floor(((e.clientX - rect.left) / plotW) * data.length);
  hoverIdx = Math.max(0, Math.min(data.length - 1, i));
  priceHeader(data[hoverIdx], selectedPair());
  drawChart();
});
$("#chart").addEventListener("pointerleave", () => {
  hoverIdx = -1;
  priceHeader(chartCandles[chartCandles.length - 1], selectedPair());
  drawChart();
});
window.addEventListener("resize", () => { if (unlocked) drawChart(); });

/* ---------- Load chart + signal ---------- */
let loadSeq = 0;
async function loadAll() {
  if (!unlocked) return;
  const pair = selectedPair(), seq = ++loadSeq;
  $("#manual-pair").textContent = pair ? `Pair: ${pair} (selected at the top)` : "Select a pair at the top.";
  renderPreview();
  if (!pair) return;
  if (BLOCKED.has(pair)) {
    chartCandles = []; drawChart();
    $("#chart-msg").textContent = `${pair} is data-only on IQ — chart/signal unavailable and sending is blocked.`;
    $("#chart-msg").classList.remove("hidden");
    renderSignal({ verdict: "NO TRADE", side: null, pair, entry: null, R: null, reasons: [], why: `${pair} cannot be sent to IQ.` }, "—");
    priceHeader(null, pair); $("#feed-label").textContent = "";
    return;
  }
  try {
    const tfs = [...new Set([chartTF, "15m", "1h", "4h"])];
    const results = await Promise.all(tfs.map((tf) => fetchCandles(pair, tf)));
    if (seq !== loadSeq || !unlocked) return;
    const byTF = {}; tfs.forEach((tf, i) => { byTF[tf] = results[i].candles; });
    const label = results[0].label;
    chartCandles = byTF[chartTF]; hoverIdx = -1;
    $("#chart-msg").classList.add("hidden");
    $("#feed-label").textContent = `Feed: ${label} · ${chartTF}`;
    priceHeader(chartCandles[chartCandles.length - 1], pair);
    priceMap[pair] = chartCandles[chartCandles.length - 1].c;
    drawChart();
    const sig = computeSignal(pair, byTF);
    renderSignal(sig, label);
    renderFavorites(); renderPositions();
    refreshQuotes();
    if (mode === "AUTO") {
      await maybeAutoSend(sig);
      if (++autoTick % 2 === 0) autoScanFavorites();  // favorites scan ~every 60s
    }
  } catch (err) {
    if (seq !== loadSeq || !unlocked) return;
    chartCandles = []; drawChart();
    $("#chart-msg").textContent = `Feed unavailable for ${pair} right now. Manual sender below still works.`;
    $("#chart-msg").classList.remove("hidden");
    $("#feed-label").textContent = "Feed: unavailable";
    priceHeader(null, pair);
    renderSignal({ verdict: "NO TRADE", side: null, pair, entry: null, R: null,
      reasons: [{ text: "No live feed for this pair — no signal can be computed", cls: "down" }],
      why: "Feed unavailable — manual send only." }, "unavailable");
    renderFavorites(); renderPositions(); refreshQuotes();
  }
}
$("#pair").addEventListener("change", () => {
  $("#custom-pair").classList.toggle("hidden", $("#pair").value !== "__custom");
  if ($("#pair").value === "__custom") { $("#custom-pair").focus(); renderPreview(); return; }
  loadAll();
});
let customTimer = null;
$("#custom-pair").addEventListener("input", () => {
  renderPreview();
  clearTimeout(customTimer); customTimer = setTimeout(loadAll, 700);
});
$("#tfs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-tf]"); if (!btn) return;
  chartTF = btn.dataset.tf;
  document.querySelectorAll("#tfs button").forEach((b) => b.classList.toggle("active", b === btn));
  loadAll();
});

/* ---------- Favorites ---------- */
function favorites() {
  try {
    const f = JSON.parse(localStorage.getItem(LS.favorites) || "null");
    if (Array.isArray(f)) return f;
  } catch {}
  return ["XAUUSD", "BTCUSD", "ETHUSD", "SOLUSD"];
}
function saveFavorites(f) { localStorage.setItem(LS.favorites, JSON.stringify(f)); }
function renderFavorites() {
  const pair = selectedPair();
  const star = $("#fav-toggle");
  const on = favorites().includes(pair);
  star.textContent = on ? "★" : "☆";
  star.classList.toggle("on", on);
  star.setAttribute("aria-pressed", String(on));
  $("#fav-chips").innerHTML = favorites().map((f) => {
    const q = favQuotes[f];
    const price = q ? fmt(q.price) : "—";
    const ch = q && q.changePct != null
      ? `<span class="fc ${q.changePct >= 0 ? "pos" : "neg"}">${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(2)}%</span>` : "";
    return `<button class="fav-chip ${f === pair ? "active" : ""}" data-pair="${f}">${f}<span class="fp">${price}</span>${ch}</button>`;
  }).join("") || `<span class="muted small">Tap ☆ to add favorites</span>`;
}
$("#fav-toggle").addEventListener("click", () => {
  const pair = selectedPair(); if (!pair) return;
  let f = favorites();
  f = f.includes(pair) ? f.filter((x) => x !== pair) : [...f, pair];
  saveFavorites(f); renderFavorites(); refreshQuotes();
});
$("#fav-chips").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-pair]"); if (!chip) return;
  switchPair(chip.dataset.pair);
});
function switchPair(pair) {
  const sel = $("#pair");
  if ([...sel.options].some((o) => o.value === pair)) {
    sel.value = pair; $("#custom-pair").classList.add("hidden");
  } else {
    sel.value = "__custom"; $("#custom-pair").value = pair;
    $("#custom-pair").classList.remove("hidden");
  }
  renderFavorites(); loadAll();
}
async function quoteFor(pair) {
  const { candles } = await fetchCandles(pair, "1h");
  const last = candles[candles.length - 1];
  const prev = candles[Math.max(0, candles.length - 25)];
  priceMap[pair] = last.c;
  return { price: last.c, changePct: prev && prev.c ? ((last.c - prev.c) / prev.c) * 100 : null };
}
async function refreshQuotes() {
  if (!unlocked) return;
  const pairs = [...new Set([...favorites(), ...Object.keys(openPositions())])];
  await Promise.all(pairs.map(async (pair) => {
    if (BLOCKED.has(pair)) return;
    try { favQuotes[pair] = await quoteFor(pair); } catch { /* keep last quote */ }
  }));
  if (!unlocked) return;
  renderFavorites(); renderPositions();
}

/* ---------- Journal + open sent positions + PnL ---------- */
function journal() {
  try { const j = JSON.parse(localStorage.getItem(LS.journal) || "[]"); return Array.isArray(j) ? j : []; }
  catch { return []; }
}
function recordJournal(entry) {
  const j = journal(); j.push(entry);
  localStorage.setItem(LS.journal, JSON.stringify(j.slice(-200)));
}
/* Open positions derived from successful (HTTP ok) journal sends only.
   LONG/SHORT opens (flip replaces), CLOSE closes that pair. */
function derivePositions(entries) {
  const open = {};
  for (const e of entries) {
    if (!(e.status >= 200 && e.status < 300)) continue;
    if (e.side === "CLOSE") delete open[e.pair];
    else if (e.side === "LONG" || e.side === "SHORT") open[e.pair] = e;
  }
  return open;
}
function openPositions() { return derivePositions(journal()); }
/* PnL: % of base = direction * price move % * leverage. $ shown per $10,000 base. */
function pnl(entry, live) {
  if (!entry || !entry.entry || !live) return null;
  const dir = entry.side === "LONG" ? 1 : -1;
  const pct = dir * ((live - entry.entry) / entry.entry) * entry.leverage * 100;
  return { pct, usd: (pct / 100) * 10000 };
}
function renderPositions() {
  const open = openPositions();
  const pairs = Object.keys(open);
  $("#close-all").classList.toggle("hidden", pairs.length <= 1);
  if (!pairs.length) {
    $("#positions").innerHTML = `<div class="empty">No open signals.</div>`;
  } else {
    $("#positions").innerHTML = pairs.map((pair) => {
      const e = open[pair], live = priceMap[pair];
      const p = pnl(e, live);
      const pnlHtml = p
        ? `<span class="${p.pct >= 0 ? "pos" : "neg"}">${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(2)}%<span class="sub">${p.usd >= 0 ? "+" : "−"}$${Math.abs(p.usd).toFixed(2)} / $10k</span></span>`
        : `<span class="muted">—</span>`;
      return `<div class="pos-row">
        <span class="pair">${pair}<span class="sub">${e.mode} · ${new Date(e.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></span>
        <span><span class="side-badge ${e.side.toLowerCase()}">${e.side}</span></span>
        <span class="hide-m">${Number(e.leverage).toFixed(2)}x</span>
        <span class="hide-m">${e.entry ? fmt(e.entry) : "—"}<span class="sub">entry ref</span></span>
        <span>${live ? fmt(live) : "—"}<span class="sub">live</span></span>
        <span class="pnl">${pnlHtml}</span>
        <button class="close-btn" data-close="${pair}">Close</button>
      </div>`;
    }).join("");
  }
  const j = [...journal()].reverse().slice(0, 30);
  $("#journal").innerHTML = j.length ? j.map((e) => `<div class="j-row">
      <span class="pair">${e.pair}<span class="sub">${new Date(e.t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span></span>
      <span><span class="side-badge ${String(e.side).toLowerCase()}">${e.side}</span></span>
      <span class="hide-m">${e.side === "CLOSE" ? "0" : Number(e.leverage).toFixed(2)}x</span>
      <span class="hide-m">${e.entry ? fmt(e.entry) : "—"}</span>
      <span>${e.mode}</span>
      <span class="${e.status >= 200 && e.status < 300 ? "pos" : "neg"}">${e.status || "error"}</span>
    </div>`).join("")
    : `<div class="empty">Nothing sent yet.</div>`;
}
$("#positions").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-close]"); if (!btn) return;
  const pair = btn.dataset.close;
  askConfirmAction(`Close ${pair}?`, { pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
    async () => { await sendPayload({ pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
      { mode: "MANUAL", msgSel: "#positions-message", entry: priceMap[pair] || null }); });
});
$("#close-all").addEventListener("click", () => {
  const pairs = Object.keys(openPositions());
  if (pairs.length <= 1) return;
  askConfirmAction(`Close all ${pairs.length} signals?`, null, async () => {
    for (const pair of pairs) {
      await sendPayload({ pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
        { mode: "MANUAL", msgSel: "#positions-message", entry: priceMap[pair] || null });
    }
  });
});
$("#clear-journal").addEventListener("click", () => {
  localStorage.removeItem(LS.journal);
  renderPositions();
  msg("#positions-message", "Journal cleared here. IQ positions are not affected.");
});

/* ---------- Manual / Auto mode ---------- */
function renderMode() {
  $("#mode-manual").classList.toggle("active", mode === "MANUAL");
  $("#mode-auto").classList.toggle("active", mode === "AUTO");
  $("#mode-manual").setAttribute("aria-pressed", String(mode === "MANUAL"));
  $("#mode-auto").setAttribute("aria-pressed", String(mode === "AUTO"));
  $("#auto-badge").classList.toggle("hidden", mode !== "AUTO");
}
$("#mode-manual").addEventListener("click", () => { mode = "MANUAL"; renderMode(); });
$("#mode-auto").addEventListener("click", () => {
  if (mode === "AUTO") return;
  if (!webhook()) { msg("#banner-message", "Save your webhook URL first, then turn on AUTO.", "error"); return; }
  $("#auto-dialog").showModal();
});
$("#auto-cancel").addEventListener("click", () => $("#auto-dialog").close());
$("#auto-confirm").addEventListener("click", () => {
  $("#auto-dialog").close();
  mode = "AUTO"; renderMode();
  msg("#banner-message", "AUTO on — scanning selected + favorite pairs.", "success");
  loadAll();
});
/* Pure AUTO gate: BUY/SELL side, no open position on that pair, under max 3 open.
   Dedupe is structural: once sent, the pair is open, so it cannot resend
   until that position is closed. */
function autoDecision(open, pair, side) {
  if (!side || BLOCKED.has(pair)) return false;
  if (open[pair]) return false;
  if (Object.keys(open).length >= 3) return false;
  return true;
}
async function maybeAutoSend(sig) {
  if (mode !== "AUTO" || !unlocked || !webhook()) return;
  if (!autoDecision(openPositions(), sig.pair, sig.side)) return;
  const leverage = Math.round(Number($("#banner-leverage").value) * 100) / 100;
  if (!(leverage > 0 && leverage <= 0.25)) return;
  await sendPayload(
    { pair: sig.pair, side: sig.side, leverage, target_leverage: sig.side === "LONG" ? leverage : -leverage },
    { mode: "AUTO", msgSel: "#banner-message", entry: sig.entry });
}
async function autoScanFavorites() {
  if (mode !== "AUTO" || !unlocked) return;
  const sel = selectedPair();
  for (const pair of favorites()) {
    if (mode !== "AUTO" || !unlocked) return;
    if (pair === sel || BLOCKED.has(pair)) continue;
    if (!autoDecision(openPositions(), pair, "LONG")) continue; // full or already open: skip fetch
    try {
      const byTF = {};
      for (const tf of ["15m", "1h", "4h"]) byTF[tf] = (await fetchCandles(pair, tf)).candles;
      priceMap[pair] = byTF["1h"][byTF["1h"].length - 1].c;
      await maybeAutoSend(computeSignal(pair, byTF));
    } catch { /* feed unavailable: skip pair */ }
  }
}

/* ---------- Sending ---------- */
function manualPayload() {
  const pair = selectedPair();
  const side = document.querySelector('input[name="side"]:checked').value;
  if (side === "CLOSE") return { pair, side, leverage: 0, target_leverage: 0 };
  const leverage = Math.round(Number($("#leverage").value) * 100) / 100;
  return { pair, side, leverage, target_leverage: side === "LONG" ? leverage : -leverage };
}
function renderPreview() {
  $("#preview").textContent = JSON.stringify(manualPayload(), null, 2);
  const close = document.querySelector('input[name="side"]:checked').value === "CLOSE";
  $("#leverage").disabled = close; $("#leverage-range").disabled = close;
}
function validatePayload(p, msgSel) {
  if (!p.pair) { msg(msgSel, "Select a pair first.", "error"); return false; }
  if (BLOCKED.has(p.pair)) { msg(msgSel, `${p.pair} is data-only on IQ and cannot be sent.`, "error"); return false; }
  if (p.side !== "CLOSE" && !(p.leverage > 0 && p.leverage <= 0.25)) {
    msg(msgSel, "Leverage must be above 0 and at most 0.25x.", "error"); return false;
  }
  if (!webhook()) { msg(msgSel, "Save your webhook URL first (below).", "error"); return false; }
  return true;
}
function askConfirm(p, msgSel) {
  if (!validatePayload(p, msgSel)) return;
  pendingPayload = p; pendingMsgSel = msgSel; pendingAction = null;
  $("#confirm-title").textContent = "Confirm signal";
  $("#confirm-preview").textContent = JSON.stringify(p, null, 2);
  $("#confirm-dialog").showModal();
}
function askConfirmAction(title, payload, action) {
  if (!webhook()) { msg("#positions-message", "Save your webhook URL first.", "error"); return; }
  pendingPayload = null; pendingAction = action;
  $("#confirm-title").textContent = title;
  $("#confirm-preview").textContent = payload ? JSON.stringify(payload, null, 2) : "Sends CLOSE for each open pair, one by one.";
  $("#confirm-dialog").showModal();
}
/* Single send path for manual, banner, AUTO and closes. Records every send
   in the journal with its HTTP status; positions derive from ok sends. */
async function sendPayload(p, { mode: sendMode = "MANUAL", msgSel = "#send-message", entry = null } = {}) {
  if (!validatePayload(p, msgSel)) return { ok: false, status: 0 };
  msg(msgSel, `${sendMode === "AUTO" ? "AUTO sending" : "Sending"} ${p.pair} ${p.side}…`);
  let status = 0, ok = false;
  try {
    const res = await fetch(webhook(), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p),
    });
    status = res.status; ok = res.ok;
    if (ok) msg(msgSel, `${sendMode} ${p.pair} ${p.side} accepted (HTTP ${status}) — not filled. Verify in IQ.`, "success");
    else msg(msgSel, `Webhook replied HTTP ${status} for ${p.pair} ${p.side}. Verify in IQ before retrying.`, "error");
  } catch {
    msg(msgSel, `Send failed/blocked for ${p.pair} ${p.side} (CORS/network). Verify in IQ — do not double-send blindly.`, "error");
  }
  recordJournal({ t: Date.now(), pair: p.pair, side: p.side, leverage: p.leverage,
    entry: entry ?? priceMap[p.pair] ?? null, mode: sendMode, status });
  renderPositions();
  armRelock();
  return { ok, status };
}
$("#signal-form").addEventListener("submit", (e) => { e.preventDefault(); askConfirm(manualPayload(), "#send-message"); });
$("#banner-send").addEventListener("click", () => {
  if (!signal.side) return;
  const leverage = Math.round(Number($("#banner-leverage").value) * 100) / 100;
  askConfirm({ pair: signal.pair, side: signal.side, leverage,
    target_leverage: signal.side === "LONG" ? leverage : -leverage }, "#banner-message");
});
$("#cancel-send").addEventListener("click", () => { pendingPayload = null; pendingAction = null; $("#confirm-dialog").close(); });
$("#confirm-send").addEventListener("click", async () => {
  $("#confirm-dialog").close();
  if (pendingAction) { const a = pendingAction; pendingAction = null; await a(); return; }
  if (!pendingPayload) return;
  const p = pendingPayload; pendingPayload = null;
  await sendPayload(p, { mode: "MANUAL", msgSel: pendingMsgSel,
    entry: p.pair === signal.pair && signal.entry ? signal.entry : (priceMap[p.pair] || null) });
});
document.querySelectorAll('input[name="side"]').forEach((r) => r.addEventListener("change", renderPreview));
$("#leverage-range").addEventListener("input", (e) => { $("#leverage").value = e.target.value; $("#banner-leverage").value = e.target.value; renderPreview(); });
$("#leverage").addEventListener("input", (e) => { $("#leverage-range").value = e.target.value; $("#banner-leverage").value = e.target.value; renderPreview(); });
$("#banner-leverage").addEventListener("input", (e) => { $("#leverage").value = e.target.value; $("#leverage-range").value = e.target.value; renderPreview(); });

/* Initial state: PIN gate only */
renderPinGate();
