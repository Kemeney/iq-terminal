"use strict";
const $ = (s) => document.querySelector(s);
/* Same localStorage keys as the previous version, so an existing PIN/webhook on a device carries over. */
const LS = { webhook: "sc_webhook", pinHash: "sc_pin_hash", pinSalt: "sc_pin_salt", fails: "sc_fails", cooldown: "sc_cooldown_until" };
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
let pendingPayload = null, pendingMsgSel = "#send-message";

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
  $("#pin-submit").textContent = firstTime ? "Set PIN & unlock" : "Unlock";
  $("#pin").autocomplete = firstTime ? "new-password" : "current-password";
  if (firstTime) {
    $("#pin-title").textContent = "Create your PIN";
    $("#pin-label").textContent = "New PIN (4–12 digits)";
    $("#pin-copy").textContent = "First time on this device: the PIN you type now becomes your PIN. Type it carefully, then confirm it below. It is stored only as a salted hash in this browser.";
    msg("#pin-message", "");
  } else {
    $("#pin-title").textContent = "Welcome back";
    $("#pin-label").textContent = "PIN";
    $("#pin-copy").textContent = "Enter your PIN to unlock. The chart, signal and webhook stay hidden until then.";
    if (cd > Date.now()) {
      msg("#pin-message", `Cooldown active until ${new Date(cd).toLocaleString()}. The correct PIN cannot bypass it — or use “Forgot PIN? Reset this device” below.`, "error");
    } else {
      const left = 3 - Number(localStorage.getItem(LS.fails) || 0);
      msg("#pin-message", `${left} attempt(s) remaining before 24-hour cooldown.`);
    }
  }
}
function showApp() {
  unlocked = true;
  $("#pin-gate").classList.add("hidden");
  $("#app").classList.remove("hidden");
  armRelock(); renderWebhook(); renderPreview();
  loadAll();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (unlocked && !document.hidden) loadAll(); }, 30000);
}
function lock() {
  unlocked = false;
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
  if (!/^\d{4,12}$/.test(pin)) { msg("#pin-message", "PIN must be 4–12 digits.", "error"); $("#pin").focus(); return; }
  if (!pinIsSet()) {
    /* First time: confirm field prevents a typo from becoming the PIN. No attempt is burned. */
    if (pin !== confirm) {
      msg("#pin-message", "PINs do not match. Type the same PIN in both fields — nothing was saved.", "error");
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
  msg("#pin-message", $("#pin-message").textContent + " Wrong PIN.", "error");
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
  msg("#pin-message", "Device reset. Create a new PIN below — after unlocking, paste your webhook URL again.", "success");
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
    drawChart();
    renderSignal(computeSignal(pair, byTF), label);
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

/* ---------- Sending (manual + banner, confirm first, never auto) ---------- */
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
  if (!webhook()) { msg(msgSel, "Save your webhook URL first (Webhook card below).", "error"); return false; }
  return true;
}
function askConfirm(p, msgSel) {
  if (!validatePayload(p, msgSel)) return;
  pendingPayload = p; pendingMsgSel = msgSel;
  $("#confirm-preview").textContent = JSON.stringify(p, null, 2);
  $("#confirm-dialog").showModal();
}
$("#signal-form").addEventListener("submit", (e) => { e.preventDefault(); askConfirm(manualPayload(), "#send-message"); });
$("#banner-send").addEventListener("click", () => {
  if (!signal.side) return;
  const leverage = Math.round(Number($("#banner-leverage").value) * 100) / 100;
  askConfirm({ pair: signal.pair, side: signal.side, leverage,
    target_leverage: signal.side === "LONG" ? leverage : -leverage }, "#banner-message");
});
$("#cancel-send").addEventListener("click", () => $("#confirm-dialog").close());
$("#confirm-send").addEventListener("click", async () => {
  $("#confirm-dialog").close();
  if (!pendingPayload) return;
  const p = pendingPayload; pendingPayload = null;
  msg(pendingMsgSel, "Sending…");
  try {
    const res = await fetch(webhook(), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p),
    });
    if (res.ok) msg(pendingMsgSel, `Accepted (HTTP ${res.status}) — not filled. Verify the position in IQ.`, "success");
    else msg(pendingMsgSel, `Webhook replied HTTP ${res.status}. Verify in IQ before retrying.`, "error");
  } catch {
    msg(pendingMsgSel, "Send failed or was blocked by the browser (CORS/network). Verify in IQ before retrying — do not double-send blindly.", "error");
  }
  armRelock();
});
document.querySelectorAll('input[name="side"]').forEach((r) => r.addEventListener("change", renderPreview));
$("#leverage-range").addEventListener("input", (e) => { $("#leverage").value = e.target.value; $("#banner-leverage").value = e.target.value; renderPreview(); });
$("#leverage").addEventListener("input", (e) => { $("#leverage-range").value = e.target.value; $("#banner-leverage").value = e.target.value; renderPreview(); });
$("#banner-leverage").addEventListener("input", (e) => { $("#leverage").value = e.target.value; $("#leverage-range").value = e.target.value; renderPreview(); });

/* Initial state: PIN gate only */
renderPinGate();
