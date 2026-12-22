"use strict";
const $ = (s) => document.querySelector(s);
/* Same localStorage keys as the previous version, so an existing PIN/webhook on a device carries over. */
const LS = { webhook: "sc_webhook", pinHash: "sc_pin_hash", pinSalt: "sc_pin_salt", fails: "sc_fails", cooldown: "sc_cooldown_until", journal: "sc_journal", favorites: "sc_favorites", outcomes: "sc_outcomes", style: "sc_signal_style", accountBalance: "sc_account_balance", sections: "sc_sections", sectionsV2: "sc_sections_defaults_v2", rgTab: "sc_rg_tab", feedSources: "sc_feed_sources", feedSource: "sc_feed_source", syncUpdatedAt: "sc_sync_updated_at", vaultCache: "sc_vault_cache" };
const BLOCKED = new Set(["GBPUSD", "USDJPY"]); // data-only on IQ, never send
const TF_MS = { "1m": 60e3, "5m": 300e3, "15m": 900e3, "1h": 3600e3, "4h": 14400e3, "1d": 86400e3, "1w": 604800e3 };

/* IQ's 50 live-tradeable pairs, grouped. Payload names exactly as IQ lists them. */
const PAIR_GROUPS = [
  ["Crypto", "AAVE ADA ALGO ARB ASTER AVAX BCH BNB BTC CRV DOGE DOT ENA ETH HYPE KPEPE LINK LTC NEAR PUMP SOL SUI TAO TRX UNI WLD XMR XRP ZEC ZRO".split(" ").map((b) => b + "USD")],
  ["Equities", "AMD COIN CRCL INTC META MRVL MSTR MU NVDA SNDK TSLA".split(" ").map((b) => b + "USD")],
  ["Indices", ["EWYUSD", "SP500USD", "XYZ100USD"]],
  ["Forex", ["AUDUSD", "EURUSD", "USDCAD"]],
  ["Commodities", ["XAUUSD", "XAGUSD", "WTIUSD"]],
];
const ALL_PAIRS = PAIR_GROUPS.flatMap(([, pairs]) => pairs);   // 50
const KNOWN_PAIRS = new Set(ALL_PAIRS);

/* Feed map: pair -> Hyperliquid coin. Verified live 2026-12-22 against main + xyz
   universe (meta) and candleSnapshot/allMids samples: 48/50 covered.
   Crypto = main dex (KPEPEUSD -> kPEPE), equities/indices/FX/commodities = xyz dex.
   AUDUSD + USDCAD have no Hyperliquid market -> honest unavailable, manual send works. */
const FEEDS = {};
for (const pair of PAIR_GROUPS[0][1]) {
  const base = pair.slice(0, -3);
  const coin = base === "KPEPE" ? "kPEPE" : base;
  FEEDS[pair] = { coin, label: `Hyperliquid ${coin}` };
}
for (const pair of PAIR_GROUPS[1][1]) {
  const coin = "xyz:" + pair.slice(0, -3);
  FEEDS[pair] = { coin, label: `Hyperliquid ${coin}` };
}
Object.assign(FEEDS, {
  EWYUSD: { coin: "xyz:EWY", label: "Hyperliquid xyz:EWY" },
  SP500USD: { coin: "xyz:SP500", label: "Hyperliquid xyz:SP500" },
  XYZ100USD: { coin: "xyz:XYZ100", label: "Hyperliquid xyz:XYZ100" },
  EURUSD: { coin: "xyz:EUR", label: "Hyperliquid xyz:EUR" },
  XAUUSD: { coin: "xyz:GOLD", label: "Hyperliquid xyz:GOLD" },
  XAGUSD: { coin: "xyz:SILVER", label: "Hyperliquid xyz:SILVER" },
  WTIUSD: { coin: "xyz:CL", label: "Hyperliquid xyz:CL (WTI)" },
  /* AUDUSD, USDCAD: no feed (see above) */
});
const CRYPTO = new Set(PAIR_GROUPS[0][1]);
const BINANCE_SYM = { KPEPEUSD: "1000PEPEUSDT" };  // matches kPEPE (1000x PEPE) scale

let unlocked = false;
let relockTimer = null, refreshTimer = null, lastActivity = 0;
let chartTF = "15m";
let chartCandles = [], hoverIdx = -1;
let signal = { verdict: "NO TRADE", pair: "", entry: null, R: null, side: null, style: "initial", zones: [], extraLines: [] };
let pendingPayload = null, pendingMsgSel = "#send-message", pendingAction = null;
let mode = "MANUAL";               // always starts MANUAL; AUTO never persists across lock/reload
let priceMap = {};                 // pair -> last known live price
let favQuotes = {};                // pair -> {price, changePct}
let autoTick = 0;
let priceTimer = null, clockTimer = null, lastPriceAt = 0, checkingOutcomes = false;
let viewCount = 90, viewOffset = 0;   // chart pan/zoom: candles visible + candles back from latest
let graphMode = "growth", graphPoints = [];
const _now = new Date(); let calCursor = { y: _now.getFullYear(), m: _now.getMonth() }, calSelected = null;

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fin = (v, fb = null) => { if (v === null || v === undefined || v === "") return fb; const n = Number(v); return Number.isFinite(n) ? n : fb; };
const PAIR_RE = /^[A-Z0-9]{3,14}$/;
let sessionGen = 0;   // bumped on lock: async completions from before lock must not write state
/* Cloud sync (Firebase): journal/settings sync as data; webhook syncs ONLY
   as an AES-GCM ciphertext vault (see vault crypto below) when the user
   enables it. Plaintext PIN/webhook never leave this browser. */
let memoryWebhook = "";        // decrypted webhook, memory only while unlocked (sync on)
let vaultKey = null;           // non-extractable AES-GCM key while unlocked; cleared on lock
let vaultSaltB64 = "", vaultIterations = 0, vaultStale = false;
let vaultUid = null;           // uid the cached ciphertext belongs to (set after sign-in)
const SYNC_KEYS = ["journal", "outcomes", "favorites", "style", "accountBalance", "sections", "rgTab", "feedSource"];
let applyingCloud = false, syncTimer = null;
function safeSet(k, v) {
  try { localStorage.setItem(k, v); } catch { return false; }
  if (!applyingCloud && SYNC_KEYS.some((name) => LS[name] === k)) {
    try { localStorage.setItem(LS.syncUpdatedAt, String(Date.now())); } catch {}
    if (typeof scheduleCloudSync === "function") scheduleCloudSync();
  }
  return true;
}
function msg(sel, text, kind = "") { const e = $(sel); if (e) { e.textContent = text; e.className = `message ${["error","success"].includes(kind) ? kind : ""}`.trim(); } }
function webhook() { return memoryWebhook || localStorage.getItem(LS.webhook) || ""; }
/* Editable account balance: $ estimates rescale from stored % (default $10,000). */
const DEFAULT_BALANCE = 10000;
function validBalance(v) { const n = Number(v); return isFinite(n) && n > 0 && n <= 100000000 ? n : null; }
function loadAccountBalance() { return validBalance(localStorage.getItem(LS.accountBalance)) || DEFAULT_BALANCE; }
let accountBalance = loadAccountBalance();
function usdFromPct(pct, base = accountBalance) { return (Number(pct) || 0) / 100 * base; }
function outcomePct(o) {
  let v = null;
  if (o && o.pnlPct !== null && o.pnlPct !== "" && isFinite(Number(o.pnlPct))) v = Number(o.pnlPct);
  else if (o && isFinite(Number(o.pnlUsd))) v = Number(o.pnlUsd) / 100; // legacy $ were per $10k
  return v == null ? 0 : Math.max(-1000, Math.min(1000, v));
}
function outcomeUsd(o, base = accountBalance) { return usdFromPct(outcomePct(o), base); }
function fmtAccount(v = accountBalance) {
  return "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: Number.isInteger(Number(v)) ? 0 : 2 });
}
function accountEstLabel() { return `on ${fmtAccount()} account (est, verify in IQ)`; }
function renderAccountBalance() {
  document.querySelectorAll(".est-label").forEach((e) => { e.textContent = accountEstLabel(); });
  document.querySelectorAll(".account-balance-input").forEach((i) => {
    if (document.activeElement !== i) i.value = String(accountBalance);
  });
}
function setAccountBalance(v) {
  const n = validBalance(v);
  if (!n) return false;
  accountBalance = n;
  safeSet(LS.accountBalance, String(n));
  analyticsSig = "";
  renderAccountBalance();
  if (unlocked) renderPositions();
  return true;
}
function selectedPair() {
  const sel = $("#pair");
  let v = sel ? sel.value : "";
  if (v !== "__custom" && !KNOWN_PAIRS.has(v)) { v = "XAUUSD"; if (sel) sel.value = v; }
  return (v === "__custom" ? $("#custom-pair").value : v).trim().toUpperCase();
}
function validTF(tf) { return Object.prototype.hasOwnProperty.call(TF_MS, tf) ? tf : "15m"; }
function fmt(n, pair = "") {
  if (n == null || !isFinite(n)) return "—";
  const d = Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 10 ? 3 : 5;
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

/* ---------- Leverage presets (shared banner + manual) ----------
   IQ per-pair cap is 0.25x: 0.30x/0.50x presets are selectable for display
   but Send/AUTO are blocked with a clear warning — never silently clamped. */
const LEVERAGE_PRESETS = [0.01, 0.05, 0.10, 0.20, 0.30, 0.50];
const LEVERAGE_CAP = 0.25;
let selectedLeverage = 0.10;
function leverageAllowed(v) { return v > 0 && v <= LEVERAGE_CAP; }
function setLeverage(v) {
  if (!LEVERAGE_PRESETS.includes(v)) return;
  selectedLeverage = v;
  renderLeveragePresets();
  updateBannerSend();
  renderPreview();
}
function renderLeveragePresets() {
  for (const id of ["#banner-lev-presets", "#manual-lev-presets"]) {
    const box = $(id); if (!box) continue;
    box.innerHTML = LEVERAGE_PRESETS.map((v) =>
      `<button type="button" class="lev-chip${v === selectedLeverage ? " active" : ""}${v > LEVERAGE_CAP ? " over" : ""}" data-lev="${v}" aria-pressed="${v === selectedLeverage}" title="${v.toFixed(2)}x${v > LEVERAGE_CAP ? " — above IQ 0.25x cap" : ""}">${v.toFixed(2)}</button>`).join("");
    box.querySelectorAll(".lev-chip").forEach((b) => b.addEventListener("click", () => setLeverage(Number(b.dataset.lev))));
  }
  const over = !leverageAllowed(selectedLeverage);
  for (const id of ["#lev-warning", "#manual-lev-warning"]) {
    const w = $(id); if (w) w.classList.toggle("hidden", !over);
  }
}

/* ---------- PIN gate ---------- */
/* PIN hash: PBKDF2-HMAC-SHA256, 310k iterations, format "pbkdf2$<iter>$<hex>".
   Legacy single-round SHA-256 hashes still verify and are upgraded on unlock. */
const PIN_ITER = 310000;
const hexOf = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hashPin(pin, salt, iter = PIN_ITER) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations: iter, hash: "SHA-256" }, key, 256);
  return `pbkdf2$${iter}$${hexOf(bits)}`;
}
async function legacyHashPin(pin, salt) {
  return hexOf(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${pin}`)));
}
async function verifyPin(pin) {
  const stored = localStorage.getItem(LS.pinHash), salt = localStorage.getItem(LS.pinSalt);
  if (!stored || !salt || !crypto.subtle) return { ok: false, legacy: false };
  const m = /^pbkdf2\$(\d+)\$([0-9a-f]+)$/.exec(stored);
  if (m) return { ok: (await hashPin(pin, salt, Math.min(2000000, +m[1]))) === stored, legacy: false };
  return { ok: (await legacyHashPin(pin, salt)) === stored, legacy: true };
}
async function setPin(pin) {
  const salt = hexOf(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await hashPin(pin, salt);   // compute first: never desync salt from hash
  safeSet(LS.pinSalt, salt);
  safeSet(LS.pinHash, hash);
  safeSet(LS.fails, "0"); localStorage.removeItem(LS.cooldown);
}
function pinFails() { const n = Number(localStorage.getItem(LS.fails)); return Number.isFinite(n) ? Math.max(0, Math.min(3, Math.floor(n))) : 0; }
function cooldownUntil() { const n = Number(localStorage.getItem(LS.cooldown)); return Number.isFinite(n) && n > 0 ? n : 0; }
function pinIsSet() { return Boolean(localStorage.getItem(LS.pinHash) && localStorage.getItem(LS.pinSalt)); }
/* ---------- Encrypted PIN/webhook vault ----------
   Opt-in sync: webhook is encrypted in this browser with a key derived
   from the PIN (PBKDF2-HMAC-SHA256, 600k iterations, random 16B salt,
   AES-GCM-256, random 12B IV per encryption). Firestore stores ONLY
   {ciphertext, iv, salt, iterations, updatedAt} at
   users/{uid}/private/vault. Plaintext PIN/webhook are never uploaded
   or logged. PIN must be 6-12 digits to enable (offline brute-force
   resistance if ciphertext ever leaks). */
// VAULT_CRYPTO_START
const VAULT_ITER = 600000, VAULT_MIN_PIN = 6;
function vaultPinOk(pin) { return /^\d{6,12}$/.test(String(pin || "")); }
function b64Of(buf) {
  const bytes = new Uint8Array(buf); let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function bytesOfB64(b64) {
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function validVaultDoc(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const keys = Object.keys(d).sort().join(",");
  if (keys !== "ciphertext,iterations,iv,salt,updatedAt") return null;
  const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
  if (typeof d.ciphertext !== "string" || d.ciphertext.length < 24 || d.ciphertext.length > 4096 || !b64.test(d.ciphertext)) return null;
  if (typeof d.iv !== "string" || d.iv.length !== 16 || !b64.test(d.iv)) return null;       // 12 bytes
  if (typeof d.salt !== "string" || d.salt.length !== 24 || !b64.test(d.salt)) return null;   // 16 bytes
  if (!Number.isInteger(d.iterations) || d.iterations < 600000 || d.iterations > 2000000) return null;
  if (!Number.isFinite(d.updatedAt) || d.updatedAt <= 0 || d.updatedAt >= 4102444800000) return null;
  try {
    if (bytesOfB64(d.iv).length !== 12 || bytesOfB64(d.salt).length !== 16) return null;
  } catch { return null; }
  return { ciphertext: d.ciphertext, iv: d.iv, salt: d.salt, iterations: d.iterations, updatedAt: d.updatedAt };
}
async function deriveVaultKey(pin, saltBytes, iterations) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function encryptVaultWithKey(key, saltB64, iterations, webhookUrl) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify({ webhook: webhookUrl, v: 1 }));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return { ciphertext: b64Of(ct), iv: b64Of(iv), salt: saltB64, iterations, updatedAt: Date.now() };
}
async function encryptVault(pin, webhookUrl, iterations = VAULT_ITER) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveVaultKey(pin, salt, iterations);
  const doc = await encryptVaultWithKey(key, b64Of(salt), iterations, webhookUrl);
  return { doc, key };
}
/* Throws on wrong PIN (AES-GCM auth failure) or malformed vault. */
async function decryptVault(pin, rawDoc) {
  const doc = validVaultDoc(rawDoc);
  if (!doc) throw new Error("invalid vault");
  const key = await deriveVaultKey(pin, bytesOfB64(doc.salt), doc.iterations);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytesOfB64(doc.iv) }, key, bytesOfB64(doc.ciphertext));
  const data = JSON.parse(new TextDecoder().decode(pt));
  if (!data || data.v !== 1 || typeof data.webhook !== "string" || !data.webhook)
    throw new Error("invalid vault plaintext");
  return { webhook: data.webhook, key, salt: doc.salt, iterations: doc.iterations, updatedAt: doc.updatedAt };
}
// VAULT_CRYPTO_END
/* Cached ciphertext (this browser) so relock can decrypt offline.
   Ciphertext only — safe to keep in localStorage; bound to one uid. */
function vaultCache() {
  try {
    const c = JSON.parse(localStorage.getItem(LS.vaultCache) || "null");
    if (!c || !vaultUid || c.uid !== vaultUid) return null;
    return validVaultDoc(c.doc);
  } catch { return null; }
}
function setVaultCache(doc) {
  const clean = validVaultDoc(doc);
  if (!clean || !vaultUid) return false;
  try { localStorage.setItem(LS.vaultCache, JSON.stringify({ uid: vaultUid, doc: clean })); return true; }
  catch { return false; }
}
function clearVaultCache() { try { localStorage.removeItem(LS.vaultCache); } catch {} }
function vaultEnabled() { return Boolean(vaultCache()); }
function clearVaultMemory() {
  memoryWebhook = ""; vaultKey = null; vaultSaltB64 = ""; vaultIterations = 0;
}
function renderVaultStatus() {
  const el = $("#vault-status"); if (!el) return;
  const doc = vaultCache();
  el.textContent = doc
    ? `Encrypted sync ON · last synced ${new Date(doc.updatedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}${vaultStale ? " · cloud copy is stale — re-enable below with your PIN to re-sync" : ""}. Webhook is memory-only while unlocked.`
    : "Encrypted sync OFF. Webhook stays in this browser only. Enable to restore it on a new device with your PIN (6+ digits).";
  const dis = $("#vault-disable"); if (dis) dis.classList.toggle("hidden", !doc);
  const en = $("#vault-enable"); if (en) en.textContent = doc ? "Re-sync encrypted webhook" : "Enable encrypted sync";
}

function renderPinGate() {
  const cd = cooldownUntil();
  const vaultMode = vaultEnabled();              // synced webhook waiting for PIN
  const firstTime = !pinIsSet() && !vaultMode;
  $("#pin-confirm-wrap").classList.toggle("hidden", !firstTime);
  $("#pin-reset").classList.toggle("hidden", firstTime);
  $("#pin-submit").textContent = firstTime ? "Set PIN" : "Unlock";
  $("#pin").placeholder = firstTime ? "New PIN (6+ digits for sync)" : "PIN";
  $("#pin").autocomplete = firstTime ? "new-password" : "current-password";
  const note = $("#pin-note");
  if (note) note.textContent = vaultMode
    ? "Enter your PIN to unlock your synced webhook."
    : firstTime ? "Use 6+ digits if you want encrypted webhook sync." : "";
  if (cd > Date.now() && !firstTime) {
    msg("#pin-message", `Locked until ${new Date(cd).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`, "error");
  } else if (firstTime) msg("#pin-message", "");
  else {
    const fails = pinFails();
    msg("#pin-message", fails > 0 ? `${3 - fails} attempts left` : "", fails > 0 ? "error" : "");
  }
}
function showApp() {
  if (!authApproved) return;   // Google sign-in + owner approval required first
  unlocked = true;
  $("#pin-gate").classList.add("hidden");
  $("#app").classList.remove("hidden");
  armRelock();
  for (const fn of [syncPairBtn, renderAccountBalance, renderWebhook, renderPreview, renderMode, renderStyleBar, renderFavorites, renderPositions, renderFeedSources, renderVaultStatus]) {
    try { fn(); } catch { /* one panel must not block unlock */ }
  }
  requestAnimationFrame(() => { if (unlocked) loadAll(); }); // after unhide layout, so canvas has real size
  setTimeout(() => { if (unlocked && !loadInFlight) rankMarkets(); }, 6000); // scan last: it must never starve chart/signal
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (unlocked && !document.hidden) loadAll(); }, 30000);
  clearInterval(priceTimer);
  priceTimer = setInterval(() => { if (unlocked && !document.hidden) pollPrices(); }, 5000);
  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000); tickClock();
}
function lock() {
  unlocked = false;
  clearVaultMemory();   // decrypted webhook + key gone; ciphertext cache stays for PIN re-entry
  sessionGen++;
  pendingPayload = null; pendingAction = null;
  for (const d of document.querySelectorAll("dialog[open]")) { try { d.close(); } catch {} }
  for (const id of ["#info-popover", "#pair-panel"]) { const el = $(id); if (el) el.classList.add("hidden"); }
  const wh = $("#webhook-url"); if (wh) wh.value = "";
  for (const id of ["#positions", "#journal", "#signal-reasons", "#preview", "#hit-notices"]) {
    const el = $(id); if (el) el.innerHTML = "";
  }
  cancelFeedRetry(); setFeedLoading(false);
  mode = "MANUAL"; renderMode();   // AUTO always stops on lock
  clearInterval(refreshTimer); clearInterval(priceTimer); clearInterval(clockTimer); clearTimeout(relockTimer); clearTimeout(customTimer);
  chartCandles = []; signal = { verdict: "NO TRADE", pair: "", entry: null, R: null, side: null, style: selectedStyle, zones: [], extraLines: [] };
  styleResults = {}; stylePair = ""; lastSignalData = null;
  $("#app").classList.add("hidden");          // hide signal, chart, webhook — everything
  if (authApproved) { $("#auth-gate").classList.add("hidden"); $("#pin-gate").classList.remove("hidden"); }
  else { $("#pin-gate").classList.add("hidden"); $("#auth-gate").classList.remove("hidden"); }
  $("#pin").value = ""; $("#pin-confirm").value = ""; renderPinGate();
  if (authApproved) {
    setTimeout(() => $("#pin").focus(), 50);
    if (typeof loadVault === "function") loadVault().then(renderPinGate).catch(() => {});
  }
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
function pinStrike() {
  const fails = pinFails() + 1;
  if (fails >= 3) {
    safeSet(LS.cooldown, String(Date.now() + 24 * 3600 * 1000));
    safeSet(LS.fails, "0");
  } else safeSet(LS.fails, String(fails));
  renderPinGate();
  if (cooldownUntil() <= Date.now())
    msg("#pin-message", `Wrong PIN · ${3 - pinFails()} left`, "error");
}
$("#unlock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!authApproved) { msg("#pin-message", "Sign in and get owner approval first.", "error"); return; }
  const pin = $("#pin").value.trim();
  const confirm = $("#pin-confirm").value.trim();
  $("#pin").value = ""; $("#pin-confirm").value = "";
  if (!/^\d{4,12}$/.test(pin)) { msg("#pin-message", "4–12 digits.", "error"); $("#pin").focus(); return; }
  const vaultDoc = vaultCache();
  if (cooldownUntil() > Date.now() && (pinIsSet() || vaultDoc)) { renderPinGate(); return; }
  /* Encrypted sync: PIN decrypts the synced webhook (new-device flow).
     AES-GCM failure = wrong PIN and counts toward the 3-strike cooldown. */
  if (vaultDoc) {
    try {
      const out = await decryptVault(pin, vaultDoc);
      const url = validWebhook(out.webhook);
      if (!url) { msg("#pin-message", "Synced webhook is invalid — reset this device and re-paste it.", "error"); return; }
      memoryWebhook = url; vaultKey = out.key;
      vaultSaltB64 = out.salt; vaultIterations = out.iterations; vaultStale = false;
      localStorage.removeItem(LS.webhook);        // memory-only while sync is on
      try { await setPin(pin); } catch {}          // local hash follows the vault PIN
      safeSet(LS.fails, "0");
      showApp(); return;
    } catch {
      /* Vault PIN may differ from this device's local PIN (changed on
         another device). A correct local PIN still unlocks locally; the
         cloud copy is marked stale until re-synced in Settings. */
      if (pinIsSet()) {
        let verdict = { ok: false };
        try { verdict = await verifyPin(pin); } catch {}
        if (verdict.ok) {
          safeSet(LS.fails, "0");
          memoryWebhook = validWebhook(localStorage.getItem(LS.webhook)) || "";
          vaultStale = true;
          showApp();
          toast("Cloud webhook copy is stale — re-sync in Settings", "error");
          return;
        }
      }
      pinStrike(); return;
    }
  }
  if (!pinIsSet()) {
    /* First time: confirm field prevents a typo from becoming the PIN. No attempt is burned. */
    if (pin !== confirm) {
      msg("#pin-message", "PINs don't match.", "error");
      $("#pin").focus(); return;
    }
    try { await setPin(pin); } catch { msg("#pin-message", "Secure crypto unavailable here — use the https link.", "error"); return; }
    memoryWebhook = validWebhook(localStorage.getItem(LS.webhook)) || "";
    showApp(); return;
  }
  let verdict;
  try { verdict = await verifyPin(pin); }
  catch { msg("#pin-message", "Secure crypto unavailable here — use the https link.", "error"); return; }
  if (verdict.ok) {
    safeSet(LS.fails, "0");
    if (verdict.legacy) { try { await setPin(pin); } catch {} }  // upgrade hash silently
    memoryWebhook = validWebhook(localStorage.getItem(LS.webhook)) || "";
    showApp(); return;
  }
  pinStrike();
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
$("#reset-confirm").addEventListener("click", async () => {
  for (const key of [LS.pinHash, LS.pinSalt, LS.fails, LS.cooldown, LS.webhook]) {
    localStorage.removeItem(key);
  }
  clearVaultMemory(); clearVaultCache(); vaultStale = false;
  if (typeof deleteVaultDoc === "function") await deleteVaultDoc().catch(() => {});
  $("#reset-dialog").close();
  $("#pin").value = ""; $("#pin-confirm").value = "";
  renderPinGate();   // back to first-time "Create your PIN" state
  msg("#pin-message", "Reset. Set a new PIN.", "success");
  $("#pin").focus();
});
$("#lock-now").addEventListener("click", lock);
/* Share: only the public terminal link — never PIN, webhook, or journal data. */
const SHARE_PAYLOAD = Object.freeze({
  title: "Infinite Quant Terminal",
  text: "Infinite Quant Terminal — set your own PIN and webhook",
  url: "https://xaugorithm.github.io/iq-terminal/",
});
async function copyShareLink() {
  try {
    await navigator.clipboard.writeText(SHARE_PAYLOAD.url);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = SHARE_PAYLOAD.url;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } finally { ta.remove(); }
  }
  toast("Link copied");
}
$("#share-btn")?.addEventListener("click", async () => {
  if (navigator.share) {
    try { await navigator.share({ ...SHARE_PAYLOAD }); return; }
    catch (e) { if (e && e.name === "AbortError") return; /* fall through to copy */ }
  }
  try { await copyShareLink(); }
  catch { toast(SHARE_PAYLOAD.url); }
});
$("#change-pin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cur = $("#current-pin").value.trim(), next = $("#new-pin").value.trim();
  $("#current-pin").value = ""; $("#new-pin").value = "";
  let verdict;
  try { verdict = await verifyPin(cur); } catch { verdict = { ok: false }; }
  if (!verdict.ok) {
    const f = pinFails() + 1; safeSet(LS.fails, String(f));
    msg("#change-pin-message", "Current PIN is wrong.", "error"); return;
  }
  safeSet(LS.fails, "0");
  if (!/^\d{4,12}$/.test(next)) { msg("#change-pin-message", "New PIN must be 4–12 digits.", "error"); return; }
  const syncOn = vaultEnabled();
  if (syncOn && !vaultPinOk(next)) {
    msg("#change-pin-message", "Encrypted sync is on — new PIN must be 6–12 digits.", "error"); return;
  }
  try {
    const syncUrl = syncOn ? validWebhook(webhook()) : null;
    if (syncOn && syncUrl) {
      /* Re-encrypt + upload under the new PIN first; abort the change if
         the upload fails so local and cloud PINs never silently diverge. */
      const { doc, key } = await encryptVault(next, syncUrl);
      await uploadVaultDoc(doc);
      vaultKey = key; vaultSaltB64 = doc.salt; vaultIterations = doc.iterations;
      vaultStale = false; setVaultCache(doc);
      localStorage.removeItem(LS.webhook);
    }
    if (syncOn && !syncUrl) { await deleteVaultDoc().catch(() => {}); clearVaultCache(); vaultStale = false; }
    await setPin(next); armRelock();
    renderVaultStatus();
    msg("#change-pin-message", syncOn ? "PIN changed · encrypted webhook re-synced." : "PIN changed.", "success");
  } catch (err) {
    msg("#change-pin-message", "PIN not changed — encrypted sync upload failed (" +
      (err.code || err.message || "error") + "). Check connection/rules and retry.", "error");
  }
});

/* ---------- Webhook (localStorage, or memory-only + encrypted vault) ---------- */
function validWebhook(u) {
  try {
    const url = new URL(String(u || "").trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const h = url.hostname.toLowerCase();
    if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") ||
        /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return null;
    /* IQ webhooks only: CSP connect-src allows infinitequant.app hosts only,
       so any other host could never be sent to — reject it up front. */
    if (h !== "infinitequant.app" && !h.endsWith(".infinitequant.app")) return null;
    if (url.href.length > 2048) return null;
    return url.href;
  } catch { return null; }
}
function renderWebhook() {
  const valid = validWebhook(webhook());
  const set = Boolean(valid);
  const b = $("#webhook-badge");
  b.textContent = set ? `Saved · ${new URL(valid).hostname}${vaultEnabled() ? " · encrypted sync" : ""}` : (webhook() ? "Saved URL invalid — re-paste" : "Not set");
  b.className = `badge ${set ? "ready" : ""}`;
  $("#webhook-url").placeholder = set ? "Saved •••••••• (paste to replace)" : "https://…";
  updateBannerSend(); renderPreview();
}
$("#webhook-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = validWebhook($("#webhook-url").value);
  if (!url) { msg("#webhook-message", "Paste your IQ https webhook URL (infinitequant.app).", "error"); return; }
  $("#webhook-url").value = "";
  memoryWebhook = url;
  if (vaultEnabled() && vaultKey) {
    try {
      const doc = await encryptVaultWithKey(vaultKey, vaultSaltB64, vaultIterations, url);
      await uploadVaultDoc(doc);
      setVaultCache(doc); vaultStale = false;
      localStorage.removeItem(LS.webhook);       // memory-only while sync is on
      msg("#webhook-message", "Saved · encrypted and synced.", "success");
    } catch (err) {
      safeSet(LS.webhook, url);                  // keep locally so sends still work
      vaultStale = true;
      msg("#webhook-message", "Saved in this browser — encrypted sync failed (" +
        (err.code || err.message || "error") + "). Re-sync in Settings.", "error");
    }
  } else if (vaultEnabled()) {
    safeSet(LS.webhook, url); vaultStale = true;
    msg("#webhook-message", "Saved in this browser — re-sync encrypted copy in Settings with your PIN.", "error");
  } else {
    safeSet(LS.webhook, url);
    msg("#webhook-message", "Saved in this browser only.", "success");
  }
  renderWebhook(); renderVaultStatus();
});
$("#webhook-clear").addEventListener("click", async () => {
  memoryWebhook = "";
  localStorage.removeItem(LS.webhook);
  if (vaultEnabled()) {
    try { await deleteVaultDoc(); } catch {}
    clearVaultCache(); vaultKey = null; vaultSaltB64 = ""; vaultIterations = 0; vaultStale = false;
    msg("#webhook-message", "Webhook cleared · encrypted cloud copy deleted.");
  } else msg("#webhook-message", "Webhook cleared from this browser.");
  renderWebhook(); renderVaultStatus();
});
/* ----- Encrypted sync settings (enable / disable) ----- */
$("#vault-enable")?.addEventListener("click", async () => {
  const pin = $("#vault-pin").value.trim();
  $("#vault-pin").value = "";
  if (!vaultPinOk(pin)) {
    msg("#vault-message", "Encrypted sync needs a 6–12 digit PIN. Change your PIN below first, then enable.", "error");
    return;
  }
  let verdict = { ok: false };
  try { verdict = await verifyPin(pin); } catch {}
  if (!verdict.ok) {
    const f = pinFails() + 1; safeSet(LS.fails, String(f));
    msg("#vault-message", "PIN is wrong.", "error"); return;
  }
  safeSet(LS.fails, "0");
  const url = validWebhook(webhook());
  if (!url) { msg("#vault-message", "Save your webhook URL above first, then enable encrypted sync.", "error"); return; }
  try {
    const { doc, key } = await encryptVault(pin, url);
    await uploadVaultDoc(doc);
    vaultKey = key; vaultSaltB64 = doc.salt; vaultIterations = doc.iterations;
    vaultStale = false; setVaultCache(doc);
    memoryWebhook = url;
    localStorage.removeItem(LS.webhook);         // memory-only while sync is on
    msg("#vault-message", "Encrypted sync on. New device: sign in, enter PIN, webhook restored.", "success");
  } catch (err) {
    msg("#vault-message", "Could not enable encrypted sync (" +
      (err.code || err.message || "error") + "). Firestore rules may need republishing.", "error");
  }
  renderWebhook(); renderVaultStatus();
});
$("#vault-disable")?.addEventListener("click", async () => {
  try { await deleteVaultDoc(); }
  catch (err) {
    msg("#vault-message", "Could not delete cloud copy (" + (err.code || err.message || "error") + ") — sync stays on.", "error");
    return;
  }
  if (memoryWebhook) safeSet(LS.webhook, memoryWebhook);   // keep local copy
  clearVaultCache(); vaultKey = null; vaultSaltB64 = ""; vaultIterations = 0; vaultStale = false;
  msg("#vault-message", "Encrypted sync off · cloud copy deleted · webhook kept in this browser.", "success");
  renderWebhook(); renderVaultStatus();
});

/* ---------- Data ---------- */
function feedFor(pair) {
  if (FEEDS[pair]) return FEEDS[pair];
  if (KNOWN_PAIRS.has(pair)) return null;   // AUDUSD/USDCAD: known, no public feed
  const base = pair.replace(/(USD|USDC|USDT)$/, "");
  if (base && base !== pair) return { coin: base, label: `Hyperliquid ${base} (custom)`, custom: true };
  return null;
}
const fetchTimeout = (ms) => { try { return AbortSignal.timeout(ms); } catch { return undefined; } };
/* AbortController timeout (AbortSignal.timeout is missing on older Safari,
   where a hung fetch would leave the chart blank forever). */
function fetchWithTimeout(url, opts = {}, ms = 12000) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
  return fetch(url, { ...opts, signal: ctrl ? ctrl.signal : opts.signal })
    .finally(() => { if (timer) clearTimeout(timer); });
}
const feedErr = (e) => {
  if (!e) return "unknown error";
  if (e.name === "AbortError") return "timeout";
  return String(e.message || e).slice(0, 80);
};
function cleanCandles(rows) {
  const out = rows.filter((c) => c && [c.t, c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x)) &&
    c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0 && c.h >= c.l)
    .map((c) => ({ ...c, v: Number.isFinite(c.v) && c.v > 0 ? c.v : 0 }))
    .sort((a, b) => a.t - b.t);
  if (out.length < 30) throw new Error("no candles");
  return out;
}
async function fetchHL(coin, tf, count = 320) {
  tf = validTF(tf);
  const now = Date.now();
  const res = await fetchWithTimeout("https://api.hyperliquid.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval: tf, startTime: now - TF_MS[tf] * count, endTime: now } }),
  }, 12000);
  if (!res.ok) throw new Error(res.status === 429 ? "HTTP 429 rate limit" : `HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d)) throw new Error("no candles");
  return cleanCandles(d.map((c) => ({ t: +c.t, o: +c.o, h: +c.h, l: +c.l, c: +c.c, v: +c.v })));
}
async function fetchBinance(pair, tf) {
  const sym = BINANCE_SYM[pair] || pair.replace(/USD$/, "USDT");
  const res = await fetchWithTimeout(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(validTF(tf))}&limit=320`, {}, 8000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d)) throw new Error("no candles");
  return cleanCandles(d.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
}
/* ---------- Feed source (single-select radio chips) ----------
   Verified public + CORS 2026-12-22: Hyperliquid (all 48 pairs), Binance
   data-api.binance.vision (crypto), Kraken (crypto + EURUSD + XAUT gold
   token proxy), Coinbase (crypto, no 4h/1w granularity). Bybit excluded:
   403 geo-block from test network. Gold/equities/indices are
   Hyperliquid-only except Kraken XAUT proxy for XAUUSD. */
const FEED_SOURCES = [
  { id: "hyperliquid", label: "Hyperliquid", note: "all 48 pairs" },
  { id: "binance", label: "Binance", note: "crypto" },
  { id: "kraken", label: "Kraken", note: "crypto · EUR · gold proxy" },
  { id: "coinbase", label: "Coinbase", note: "crypto" },
  { id: "bybit", label: "Bybit", note: "crypto · may be geo-blocked" },
];
function sourceLabel(id) { const f = FEED_SOURCES.find((x) => x.id === id); return f ? f.label : id; }
/* Single-select: exactly one source drives chart/signal/scan/poll.
   Migrates the old multi-select array (sc_feed_sources) to its first entry. */
function loadFeedSource() {
  try {
    const one = localStorage.getItem(LS.feedSource);
    if (FEED_SOURCES.some((x) => x.id === one)) return one;
    const v = JSON.parse(localStorage.getItem(LS.feedSources) || "null");
    if (Array.isArray(v)) {
      const first = v.find((id) => FEED_SOURCES.some((x) => x.id === id));
      if (first) { safeSet(LS.feedSource, first); return first; }
    }
  } catch {}
  return "hyperliquid";
}
let feedSource = loadFeedSource();
function setFeedSource(id) {
  if (!FEED_SOURCES.some((x) => x.id === id)) return false;
  const changed = id !== feedSource;
  feedSource = id;
  safeSet(LS.feedSource, id);
  safeSet(LS.feedSources, JSON.stringify([id]));   // keep legacy key in sync
  candleCache.clear();
  scanAt = 0; scanResults = {}; rankCache = {};
  cancelFeedRetry(); feedRetry.attempt = 0;
  renderFeedSources(); renderRankings();
  if (changed && unlocked) loadAll();   // immediate reload with loading state
  return true;
}
/* Does this source carry the pair at all? (tf only matters for Coinbase,
   whose 4h/1w are aggregated from 1h/1d, so pair-level is enough.) */
function sourceHasPair(sourceId, pair) {
  if (sourceId === "hyperliquid") return Boolean(feedFor(pair));
  if (sourceId === "binance" || sourceId === "bybit") return CRYPTO.has(pair);
  if (sourceId === "kraken") return CRYPTO.has(pair) || ["EURUSD", "AUDUSD", "USDCAD", "XAUUSD"].includes(pair);
  if (sourceId === "coinbase") return CRYPTO.has(pair) && pair !== "KPEPEUSD";
  return false;
}
function unavailableError(pair, sourceId) {
  const e = new Error(`${pair} not on ${sourceLabel(sourceId)}`);
  e.unavailable = true; e.pair = pair; e.sourceId = sourceId;
  return e;
}
/* ---------- Feed loading spinner + auto-retry with backoff ----------
   Attempts: 3s, 6s, 12s, then every 30s. HTTP 429 backs off harder
   (15s, 30s, 60s…) with a visible countdown. Generation-guarded: lock,
   hide, pair change or source change cancels pending retries. */
const feedRetry = { attempt: 0, timer: null, tick: null, gen: 0 };
function retryDelayMs(attempt, is429) {
  if (is429) return Math.min(60000, 15000 * Math.pow(2, Math.max(0, attempt - 1)));
  return [3000, 6000, 12000][attempt - 1] || 30000;
}
function setFeedLoading(on, text) {
  const el = $("#feed-loading");
  if (el) {
    el.classList.toggle("hidden", !on);
    if (on && text) $("#feed-loading-text").textContent = text;
  }
  const banner = $("#signal-banner");
  if (banner) banner.classList.toggle("feed-loading-on", Boolean(on));
  const v = $("#verdict");
  if (v) v.classList.toggle("verdict-loading", Boolean(on));
}
function cancelFeedRetry() {
  feedRetry.gen++;
  clearTimeout(feedRetry.timer); clearInterval(feedRetry.tick);
  feedRetry.timer = feedRetry.tick = null;
}
function scheduleFeedRetry(pair, err) {
  cancelFeedRetry();
  const gen = feedRetry.gen, src = feedSource, sess = sessionGen;
  feedRetry.attempt++;
  const is429 = /429/.test(feedErr(err));
  const delay = retryDelayMs(feedRetry.attempt, is429);
  const until = Date.now() + delay;
  const label = () => {
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    setFeedLoading(true, `${is429 ? "Rate limit (429)" : "Feed error"} — retrying… attempt ${feedRetry.attempt} in ${left}s`);
  };
  label();
  feedRetry.tick = setInterval(() => { if (gen === feedRetry.gen) label(); }, 500);
  feedRetry.timer = setTimeout(() => {
    clearInterval(feedRetry.tick);
    if (gen !== feedRetry.gen || !unlocked || document.hidden) return;
    if (sess !== sessionGen || feedSource !== src || selectedPair() !== pair) return;
    loadAll(true);
  }, delay);
}
/* Simplified original brand-style marks (inline SVG, CSP/offline safe —
   no hotlinked logo files). */
const SOURCE_ICONS = {
  hyperliquid: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6" fill="#0e2a2a"/><path d="M7 6v12M17 6v12M7 12h10" stroke="#2dd4bf" stroke-width="2.4" stroke-linecap="round"/></svg>`,
  binance: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6" fill="#1a1a05"/><path d="M12 5l2.2 2.2L12 9.4 9.8 7.2Z M5 12l2.2-2.2L9.4 12 7.2 14.2Z M19 12l-2.2 2.2L14.6 12l2.2-2.2Z M12 19l-2.2-2.2L12 14.6l2.2 2.2Z M12 10.2l1.8 1.8-1.8 1.8-1.8-1.8Z" fill="#f0b90b"/></svg>`,
  kraken: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6" fill="#1d1033"/><path d="M8 5v14M16.5 5L9 12l7.5 7" stroke="#a78bfa" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
  coinbase: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6" fill="#0a1e4a"/><path d="M17.5 8.5A6.5 6.5 0 1 0 17.5 15.5" stroke="#4c8dff" stroke-width="2.8" stroke-linecap="round" fill="none"/></svg>`,
  bybit: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6" fill="#111"/><path d="M8 5v14M8 5h4.2a3.4 3.4 0 0 1 0 6.8H8M8 11.8h4.8a3.6 3.6 0 0 1 0 7.2H8" stroke="#f7a600" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
};
function renderFeedSources() {
  const box = $("#feed-sources"); if (!box) return;
  box.innerHTML = `<span class="fs-label">Feed source</span><span class="fs-chips" role="radiogroup" aria-label="Feed source (one only)">` +
    FEED_SOURCES.map((src) => {
      const on = feedSource === src.id;
      return `<label class="fs-chip${on ? " on" : ""}" title="${esc(src.label)} — ${esc(src.note)}">
        <input type="radio" name="feed-source" data-feed-source="${src.id}" ${on ? "checked" : ""} aria-label="${esc(src.label)} feed">
        <span class="fs-icon">${SOURCE_ICONS[src.id] || ""}</span>
        <span class="fs-name">${esc(src.label)}</span>
        <span class="fs-check-badge" aria-hidden="true">✓</span>
      </label>`;
    }).join("") + `</span><span class="fs-note">one source only · gold/equities/indices Hyperliquid-only</span>`;
  box.querySelectorAll("[data-feed-source]").forEach((rb) => rb.addEventListener("change", () => {
    if (rb.checked) setFeedSource(rb.dataset.feedSource);
  }));
}
const KRAKEN_SYM = { BTCUSD: "XBTUSD", DOGEUSD: "XDGUSD", XAUUSD: "XAUTUSD", KPEPEUSD: "PEPEUSD" };
const KRAKEN_TF = { "1m": 1, "5m": 5, "15m": 15, "1h": 60, "4h": 240, "1d": 1440, "1w": 10080 };
async function fetchKraken(pair, tf) {
  const sym = KRAKEN_SYM[pair] || (CRYPTO.has(pair) || ["EURUSD", "AUDUSD", "USDCAD"].includes(pair) ? pair : null);
  if (!sym) throw unavailableError(pair, "kraken");
  const res = await fetchWithTimeout(
    `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(sym)}&interval=${KRAKEN_TF[validTF(tf)]}`, {}, 10000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d || (d.error && d.error.length)) throw new Error((d && d.error && d.error[0]) || "no candles");
  const rows = Object.values(d.result || {}).find((v) => Array.isArray(v));
  if (!rows) throw new Error("no candles");
  const scale = pair === "KPEPEUSD" ? 1000 : 1;   // Kraken PEPE vs IQ kPEPE (1000x)
  return cleanCandles(rows.map((k) => ({ t: +k[0] * 1000, o: +k[1] * scale, h: +k[2] * scale,
    l: +k[3] * scale, c: +k[4] * scale, v: +k[6] })));
}
const COINBASE_TF = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "1d": 86400 };  // no 4h/1w
async function fetchCoinbase(pair, tf) {
  if (!CRYPTO.has(pair) || pair === "KPEPEUSD") throw unavailableError(pair, "coinbase");
  tf = validTF(tf);
  /* Coinbase has no 4h/1w granularity: aggregate 1h->4h and 1d->1w so the
     single selected source can still drive chart + 15m/1h/4h signal. */
  if (tf === "4h" || tf === "1w") {
    const base = await fetchCoinbase(pair, tf === "4h" ? "1h" : "1d");
    const step = tf === "4h" ? 4 * 3600e3 : 7 * 86400e3, out = [];
    for (const c of base) {
      const bucket = Math.floor(c.t / step) * step, last = out[out.length - 1];
      if (last && last.t === bucket) { last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c; last.v += c.v; }
      else out.push({ t: bucket, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    }
    return cleanCandles(out);
  }
  const gran = COINBASE_TF[tf];
  const sym = pair.slice(0, -3) + "-USD";
  const res = await fetchWithTimeout(
    `https://api.exchange.coinbase.com/products/${encodeURIComponent(sym)}/candles?granularity=${gran}`, {}, 10000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d)) throw new Error("no candles");
  /* Coinbase rows: [time, low, high, open, close, volume], newest first, max 300 */
  return cleanCandles(d.map((k) => ({ t: +k[0] * 1000, o: +k[3], h: +k[2], l: +k[1], c: +k[4], v: +k[5] })));
}
const BYBIT_TF = { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D", "1w": "W" };
async function fetchBybit(pair, tf) {
  if (!CRYPTO.has(pair)) throw unavailableError(pair, "bybit");
  const sym = BINANCE_SYM[pair] || pair.replace(/USD$/, "USDT");
  const res = await fetchWithTimeout(
    `https://api.bybit.com/v5/market/kline?category=spot&symbol=${encodeURIComponent(sym)}&interval=${BYBIT_TF[validTF(tf)]}&limit=320`, {}, 10000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  const rows = d && d.result && d.result.list;
  if (!Array.isArray(rows)) throw new Error((d && d.retMsg) || "no candles");
  /* Bybit rows: [start, open, high, low, close, volume, turnover], newest first */
  return cleanCandles(rows.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
}
async function fetchFromSource(sourceId, pair, tf, count) {
  if (sourceId === "hyperliquid") {
    const feed = feedFor(pair);
    if (!feed) throw unavailableError(pair, "hyperliquid");
    try { return { candles: await fetchHL(feed.coin, tf, count), label: feed.label, source: sourceId }; }
    catch (e1) {
      if (/429/.test(feedErr(e1))) throw e1;
      await new Promise((r) => setTimeout(r, 700));
      return { candles: await fetchHL(feed.coin, tf, count), label: feed.label, source: sourceId };
    }
  }
  if (sourceId === "binance") {
    if (!CRYPTO.has(pair)) throw unavailableError(pair, "binance");
    return { candles: await fetchBinance(pair, tf),
      label: `Binance ${BINANCE_SYM[pair] || pair.replace(/USD$/, "USDT")}`, source: sourceId };
  }
  if (sourceId === "kraken") {
    return { candles: await fetchKraken(pair, tf),
      label: `Kraken ${KRAKEN_SYM[pair] || pair}${pair === "XAUUSD" ? " (gold token proxy)" : ""}`, source: sourceId };
  }
  if (sourceId === "coinbase") {
    return { candles: await fetchCoinbase(pair, tf),
      label: `Coinbase ${pair.slice(0, -3)}-USD`, source: sourceId };
  }
  if (sourceId === "bybit") {
    return { candles: await fetchBybit(pair, tf),
      label: `Bybit ${BINANCE_SYM[pair] || pair.replace(/USD$/, "USDT")}`, source: sourceId };
  }
  throw new Error("unknown source");
}
const candleCache = new Map();   // pair|tf -> {at, promise, count} dedupes load/quotes/scan/AUTO
function fetchCandles(pair, tf, opts = {}) {
  tf = validTF(tf);
  const count = opts.count || 320, maxAge = opts.maxAge ?? 25000;
  const key = pair + "|" + tf + "|" + feedSource, hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < maxAge && hit.count >= count) return hit.promise;
  /* Exactly one selected source — no silent fallback to other sources. */
  const promise = sourceHasPair(feedSource, pair)
    ? fetchFromSource(feedSource, pair, tf, count)
    : Promise.reject(unavailableError(pair, feedSource));
  candleCache.set(key, { at: Date.now(), promise, count });
  promise.catch(() => { if (candleCache.get(key)?.promise === promise) candleCache.delete(key); });
  return promise;
}

/* ---------- Indicators + Entry Signal ---------- */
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
/* ---------- Signal Styles ----------
   8 styles share the same 15m/1h/4h candles (+ order book for Order Flow /
   Confluence). Every style returns BUY / SELL / NO TRADE with reason chips
   and strength; levels are always Entry, SL 1R, TP1 2R, TP2 4R with
   R = 1h ATR(14), so risk stays consistent whichever style is selected.
   Honest NO TRADE whenever a style's conditions are not clearly met. */
const SIGNAL_STYLES = [
  { id: "initial", label: "Initial", short: "Initial",
    help: "Initial: EMA21/89 trend must agree on 15m + 1h + 4h, 1h ATR volatility normal, price not overextended." },
  { id: "rsi", label: "RSI", short: "RSI",
    help: "RSI(14) on 15m/1h/4h: 55–70 rising = buy bias, 30–45 falling = sell bias, reversal when RSI crosses back from <30 / >70. No chasing ≥75 / ≤25. Needs 2 timeframes agreeing, none opposite." },
  { id: "vp", label: "Volume Profile", short: "VP",
    help: "Volume Profile (1h, ~200 candles): buy above POC holding value area, sell below POC; breakout past VAH/VAL is stronger; near POC = chop, NO TRADE." },
  { id: "flow", label: "Order Flow", short: "Flow",
    help: "Order Flow: Hyperliquid order-book snapshot (not trade tape). Bid depth ≥60% within 0.5% of mid = buy, ≤40% = sell, else NO TRADE. Wide spread blocks." },
  { id: "ema", label: "EMA", short: "EMA",
    help: "EMA stack 9/21/50/200 on 1h + 4h: price above a rising stack = buy, below a falling stack = sell, mixed = NO TRADE." },
  { id: "smc", label: "SMC", short: "SMC",
    help: "SMC: market structure (BOS/CHoCH), liquidity sweep + reclaim, nearest order block on 15m/1h. No structure break or sweep = NO TRADE." },
  { id: "fvg", label: "ICT FVG", short: "FVG",
    help: "ICT FVG: unfilled fair value gap (3-candle imbalance) on 15m/1h; buy the retrace into a bullish gap in an uptrend, sell into a bearish gap. No nearby gap = NO TRADE." },
  { id: "confluence", label: "Confluence", short: "Confluence",
    help: "Confluence: all 7 styles vote (weighted by strength). Needs ≥4 agreeing one way and at most 1 strong opposite, else NO TRADE." },
];
const STYLE_IDS = SIGNAL_STYLES.map((s) => s.id);
function styleLabel(id) {
  const s = SIGNAL_STYLES.find((x) => x.id === id);
  return s ? s.label : (id === "MANUAL" ? "Manual" : "Initial");
}
let selectedStyle = STYLE_IDS.includes(localStorage.getItem(LS.style)) ? localStorage.getItem(LS.style) : "initial";
let styleResults = {};        // styleId -> finalized signal for stylePair
let stylePair = "";
let lastSignalData = null;    // {pair, byTF, label} cached for instant style switch
const bookCache = {};         // pair -> {book, at}
function styleNeedsBook(id) { return id === "flow" || id === "confluence"; }

function atrOf(candles) {
  const a = atrSeries(candles);
  return a[a.length - 1];
}
function finalizeSignal(pair, byTF, styleId, raw) {
  const h1 = byTF["1h"];
  const price = h1[h1.length - 1].c;
  const R = atrOf(h1);
  const side = raw.side || null;
  const dir = side === "LONG" ? 1 : -1;
  const levels = side && R > 0
    ? { sl: price - dir * R, tp1: price + dir * 2 * R, tp2: price + dir * 4 * R, R } : null;
  return { verdict: side ? (side === "LONG" ? "BUY" : "SELL") : "NO TRADE", side, pair,
    style: styleId, entry: price, R, reasons: raw.reasons || [], why: raw.why || "",
    strength: Math.max(0, Math.min(100, Math.round(raw.strength || 0))), levels,
    zones: raw.zones || [], extraLines: raw.extraLines || [] };
}
function chip(text, cls = "", title = "") { return { text, cls, title }; }
function dirChip(label, dir, title = "") {
  return chip(`${label} ${dir === "up" ? "▲ UP" : dir === "down" ? "▼ DOWN" : "◆ —"}`,
    dir === "up" ? "up" : dir === "down" ? "down" : "", title);
}

/* 1) Initial — existing EMA21/89 agreement + vol gate + overextension */
function initialRaw(byTF) {
  const reasons = [], trends = {};
  for (const tf of ["15m", "1h", "4h"]) {
    trends[tf] = tfTrend(byTF[tf]);
    const t = trends[tf];
    reasons.push(dirChip(tf, t.dir,
      `${tf}: EMA21 ${t.e21 > t.e89 ? ">" : "<"} EMA89 · price ${t.price > t.e21 ? "above" : "below"} EMA21`));
  }
  const h1 = byTF["1h"], atrs = atrSeries(h1);
  const lastAtr = atrs[atrs.length - 1], price = h1[h1.length - 1].c;
  const atrPct = (lastAtr / price) * 100;
  const hist = atrs.slice(-60).filter((x) => x != null).map((x) => (x / price) * 100);
  const med = median(hist), ratio = med ? atrPct / med : 1;
  const volOk = ratio <= 1.8 && ratio >= 0.4;
  reasons.push(chip(`Vol ${volOk ? "NORMAL" : "ABNORMAL"} · ${ratio.toFixed(2)}×`,
    volOk ? "" : "down", `Volatility: 1h ATR ${atrPct.toFixed(3)}% (${ratio.toFixed(2)}× median)`));
  const dirs = ["15m", "1h", "4h"].map((tf) => trends[tf].dir);
  let side = null, why = "";
  if (!volOk) why = "Volatility abnormal — Initial gate blocks entries.";
  else if (dirs.every((d) => d === "up")) side = "LONG";
  else if (dirs.every((d) => d === "down")) side = "SHORT";
  else why = "Timeframes disagree — no A+ setup, wait for alignment.";
  if (side && lastAtr > 0) {
    const ext = Math.abs(price - trends["1h"].e21) / lastAtr;
    if (ext > 2.5) {
      reasons.push(chip(`Extension ${ext.toFixed(1)}× ATR · TOO FAR`, "down", "Price too far from 1h EMA21 — do not chase"));
      side = null; why = "Trend agrees but price is overextended — wait for a pullback toward EMA21.";
    }
  }
  const agree = side ? 3
    : Math.max(dirs.filter((d) => d === "up").length, dirs.filter((d) => d === "down").length);
  const strength = ((agree / 3) * 0.8 + (volOk ? 0.2 : 0)) * 100;
  return { side, reasons, why, strength };
}

/* 2) RSI */
function rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}
function rsiVote(candles) {
  const r = rsiSeries(candles.map((c) => c.c));
  const vals = r.filter((v) => v != null);
  if (vals.length < 6) return { vote: null, rsi: null, note: "not enough data" };
  const now = vals[vals.length - 1], prev = vals[vals.length - 2], prev3 = vals[vals.length - 4];
  const recent = vals.slice(-7, -1);
  const wasOversold = Math.min(...recent) < 30, wasOverbought = Math.max(...recent) > 70;
  const rising = now > prev3, falling = now < prev3;
  if (wasOversold && now > 32 && now > prev) return { vote: "up", rsi: now, note: "reversal up from oversold" };
  if (wasOverbought && now < 68 && now < prev) return { vote: "down", rsi: now, note: "reversal down from overbought" };
  if (now >= 75) return { vote: null, rsi: now, note: "overbought — no buy" };
  if (now <= 25) return { vote: null, rsi: now, note: "oversold — no sell" };
  if (now >= 55 && now <= 70 && rising) return { vote: "up", rsi: now, note: "bullish momentum" };
  if (now >= 30 && now <= 45 && falling) return { vote: "down", rsi: now, note: "bearish momentum" };
  return { vote: null, rsi: now, note: "neutral" };
}
function rsiRaw(byTF) {
  const reasons = [], votes = [];
  for (const tf of ["15m", "1h", "4h"]) {
    const v = rsiVote(byTF[tf]);
    votes.push(v.vote);
    reasons.push(chip(`${tf} RSI ${v.rsi == null ? "—" : v.rsi.toFixed(0)}${v.vote === "up" ? " ▲" : v.vote === "down" ? " ▼" : ""}`,
      v.vote === "up" ? "up" : v.vote === "down" ? "down" : "", `${tf}: ${v.note}`));
  }
  const up = votes.filter((v) => v === "up").length, down = votes.filter((v) => v === "down").length;
  let side = null, why = "";
  if (up >= 2 && down === 0) side = "LONG";
  else if (down >= 2 && up === 0) side = "SHORT";
  else why = up && down ? "RSI timeframes conflict — NO TRADE."
    : "RSI needs 2 timeframes agreeing (momentum or reversal) — not yet.";
  const agree = Math.max(up, down);
  return { side, reasons, why, strength: agree >= 3 ? 90 : agree === 2 ? 70 : agree === 1 ? 40 : 15 };
}

/* 3) Volume Profile */
function volumeProfile(candles, bins = 40) {
  const data = candles.slice(-200);
  let lo = Infinity, hi = -Infinity;
  for (const c of data) { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); }
  if (!(hi > lo)) return null;
  const width = (hi - lo) / bins, vol = new Array(bins).fill(0);
  for (const c of data) {
    const from = Math.max(0, Math.floor((c.l - lo) / width));
    const to = Math.min(bins - 1, Math.floor((c.h - lo) / width));
    const span = Math.max(c.h - c.l, width);
    for (let b = from; b <= to; b++) {
      const overlap = Math.min(c.h, lo + (b + 1) * width) - Math.max(c.l, lo + b * width);
      vol[b] += (c.v || 0) * Math.max(overlap, 0) / span;
    }
  }
  const total = vol.reduce((a, v) => a + v, 0);
  if (!total) return null;
  let pocBin = 0;
  vol.forEach((v, i) => { if (v > vol[pocBin]) pocBin = i; });
  let vaLo = pocBin, vaHi = pocBin, vaVol = vol[pocBin];
  while (vaVol < total * 0.7 && (vaLo > 0 || vaHi < bins - 1)) {
    const below = vaLo > 0 ? vol[vaLo - 1] : -1;
    const above = vaHi < bins - 1 ? vol[vaHi + 1] : -1;
    if (above >= below) { vaHi++; vaVol += vol[vaHi]; } else { vaLo--; vaVol += vol[vaLo]; }
  }
  return { poc: lo + (pocBin + 0.5) * width, vah: lo + (vaHi + 1) * width, val: lo + vaLo * width };
}
function vpRaw(byTF) {
  const h1 = byTF["1h"], vp = volumeProfile(h1);
  const price = h1[h1.length - 1].c, atr = atrOf(h1) || price * 0.001;
  if (!vp) return { side: null, reasons: [chip("VP unavailable", "down")], why: "Not enough volume data.", strength: 0 };
  const reasons = [
    chip(`POC ${fmt(vp.poc)}`, "", "Point of control — highest-volume price (1h)"),
    chip(`VAH ${fmt(vp.vah)}`, "", "Value area high (70% of volume)"),
    chip(`VAL ${fmt(vp.val)}`, "", "Value area low (70% of volume)"),
  ];
  const extraLines = [
    { label: "POC", price: vp.poc, color: "#d8b45a" },
    { label: "VAH", price: vp.vah, color: "#4c8dff", dash: [6, 4] },
    { label: "VAL", price: vp.val, color: "#4c8dff", dash: [6, 4] },
  ];
  const zones = [{ lo: vp.val, hi: vp.vah, label: "Value area", fill: "rgba(76,141,255,.07)" }];
  const closes = h1.slice(-3).map((c) => c.c);
  const distPoc = (price - vp.poc) / atr;
  let side = null, why = "", strength = 30;
  if (Math.abs(price - vp.poc) <= 0.25 * atr) {
    why = "Price at POC — chop zone, NO TRADE until it accepts above/below.";
    reasons.push(chip("At POC · CHOP", "down"));
  } else if (price > vp.poc && closes.filter((c) => c > vp.poc).length >= 2) {
    side = "LONG";
    const breakout = price > vp.vah;
    strength = breakout ? 85 : 65;
    reasons.push(chip(breakout ? "Above VAH · BREAKOUT ▲" : "Above POC ▲", "up",
      `Price ${distPoc.toFixed(1)}× ATR above POC, holding value area`));
  } else if (price < vp.poc && closes.filter((c) => c < vp.poc).length >= 2) {
    side = "SHORT";
    const breakout = price < vp.val;
    strength = breakout ? 85 : 65;
    reasons.push(chip(breakout ? "Below VAL · BREAKDOWN ▼" : "Below POC ▼", "down",
      `Price ${Math.abs(distPoc).toFixed(1)}× ATR below POC`));
  } else {
    why = "Price crossing POC without acceptance — wait for 2 closes holding one side.";
    reasons.push(chip("No acceptance yet", ""));
  }
  return { side, reasons, why, strength, extraLines, zones };
}

/* 4) Order Flow (Hyperliquid l2Book snapshot) */
function parseBook(d) {
  if (!d || !Array.isArray(d.levels) || d.levels.length < 2) return null;
  const side = (arr) => (arr || []).map((l) => ({ px: +l.px, sz: +l.sz })).filter((l) => l.px > 0 && l.sz > 0);
  const bids = side(d.levels[0]), asks = side(d.levels[1]);
  return bids.length && asks.length ? { bids, asks, time: d.time || Date.now() } : null;
}
function orderFlowStats(book) {
  if (!book) return null;
  const bestBid = Math.max(...book.bids.map((l) => l.px));
  const bestAsk = Math.min(...book.asks.map((l) => l.px));
  const mid = (bestBid + bestAsk) / 2;
  const spreadPct = ((bestAsk - bestBid) / mid) * 100;
  const band = mid * 0.005;
  const depth = (arr, keep) => arr.filter(keep).reduce((a, l) => a + l.px * l.sz, 0);
  const bidDepth = depth(book.bids, (l) => l.px >= mid - band);
  const askDepth = depth(book.asks, (l) => l.px <= mid + band);
  const total = bidDepth + askDepth;
  const wall = (arr, keep) => arr.filter(keep).reduce((a, l) => (l.px * l.sz > (a ? a.px * a.sz : 0) ? l : a), null);
  return { mid, spreadPct, bidDepth, askDepth,
    bidShare: total ? (bidDepth / total) * 100 : 50,
    bidWall: wall(book.bids, (l) => l.px >= mid - band),
    askWall: wall(book.asks, (l) => l.px <= mid + band) };
}
function flowRaw(byTF, book) {
  const st = orderFlowStats(book);
  if (!st) return { side: null, reasons: [chip("Order book unavailable", "down")],
    why: "Order book unavailable for this pair — NO TRADE in Order Flow style.", strength: 0 };
  const wallTxt = (w, label) => w ? `${label} wall ${fmt(w.px)} ($${Math.round(w.px * w.sz / 1000)}k)` : "";
  const reasons = [
    chip(`Bids ${st.bidShare.toFixed(0)}%`, st.bidShare >= 60 ? "up" : "", "Bid depth share within 0.5% of mid"),
    chip(`Asks ${(100 - st.bidShare).toFixed(0)}%`, st.bidShare <= 40 ? "down" : "", "Ask depth share within 0.5% of mid"),
    chip(`Spread ${st.spreadPct.toFixed(3)}%`, st.spreadPct > 0.15 ? "down" : ""),
    chip(wallTxt(st.bidShare >= 50 ? st.bidWall : st.askWall, st.bidShare >= 50 ? "Bid" : "Ask") || "No wall", "",
      "Largest single level near mid · book snapshot, not trade tape"),
  ];
  let side = null, why = "";
  if (st.spreadPct > 0.15) why = "Spread too wide — book too thin to trust, NO TRADE.";
  else if (st.bidShare >= 60) side = "LONG";
  else if (st.bidShare <= 40) side = "SHORT";
  else why = "Book balanced (40–60%) — no order-flow edge, NO TRADE.";
  const strength = Math.min(100, Math.round(Math.abs(st.bidShare - 50) * 2.5));
  return { side, reasons, why, strength };
}
async function fetchOrderBook(pair, maxAgeMs = 60000) {
  if (feedSource !== "hyperliquid") return null;   // book is Hyperliquid-only; never silently mix sources
  const cached = bookCache[pair];
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.book;
  const feed = feedFor(pair);
  if (!feed) { bookCache[pair] = { book: null, at: Date.now() }; return null; }
  try {
    const res = await fetchWithTimeout("https://api.hyperliquid.xyz/info", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "l2Book", coin: feed.coin }),
    }, 8000);
    const book = res.ok ? parseBook(await res.json()) : null;
    bookCache[pair] = { book, at: Date.now() };
    return book;
  } catch {
    bookCache[pair] = { book: null, at: Date.now() };
    return null;
  }
}

/* 5) EMA stack */
function emaStack(candles) {
  const closes = candles.map((c) => c.c), i = closes.length - 1, price = closes[i];
  const e = {};
  for (const p of [9, 21, 50, 200]) e[p] = ema(closes, p)[i];
  let dir = "mixed";
  if (e[9] > e[21] && e[21] > e[50] && price > e[9] && (e[200] == null || price > e[200])) dir = "up";
  else if (e[9] < e[21] && e[21] < e[50] && price < e[9] && (e[200] == null || price < e[200])) dir = "down";
  const full = e[200] != null && ((dir === "up" && e[50] > e[200]) || (dir === "down" && e[50] < e[200]));
  return { dir, price, e, full };
}
function emaRaw(byTF) {
  const reasons = [], stacks = {};
  for (const tf of ["1h", "4h"]) {
    stacks[tf] = emaStack(byTF[tf]);
    const s = stacks[tf];
    reasons.push(dirChip(`${tf} stack`, s.dir,
      `${tf}: EMA9 ${fmt(s.e[9])} · 21 ${fmt(s.e[21])} · 50 ${fmt(s.e[50])} · 200 ${s.e[200] == null ? "—" : fmt(s.e[200])}`));
  }
  let side = null, why = "";
  if (stacks["1h"].dir === "up" && stacks["4h"].dir === "up") side = "LONG";
  else if (stacks["1h"].dir === "down" && stacks["4h"].dir === "down") side = "SHORT";
  else why = "EMA stacks mixed or disagree (1h vs 4h) — NO TRADE.";
  const strength = side ? (stacks["1h"].full && stacks["4h"].full ? 90 : 75)
    : (stacks["1h"].dir !== "mixed" || stacks["4h"].dir !== "mixed" ? 45 : 20);
  return { side, reasons, why, strength };
}

/* 6) SMC: structure, BOS/CHoCH, liquidity sweep, order block */
function swingPoints(candles, wing = 2) {
  const highs = [], lows = [];
  for (let i = wing; i < candles.length - wing; i++) {
    let isHigh = true, isLow = true;
    for (let j = 1; j <= wing; j++) {
      if (candles[i].h <= candles[i - j].h || candles[i].h < candles[i + j].h) isHigh = false;
      if (candles[i].l >= candles[i - j].l || candles[i].l > candles[i + j].l) isLow = false;
    }
    if (isHigh) highs.push({ i, price: candles[i].h });
    if (isLow) lows.push({ i, price: candles[i].l });
  }
  return { highs, lows };
}
function smcTF(candles) {
  const n = candles.length, price = candles[n - 1].c, atr = atrOf(candles) || price * 0.001;
  const { highs, lows } = swingPoints(candles);
  const lastSH = highs[highs.length - 1], lastSL = lows[lows.length - 1];
  let structure = "range";
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
    const hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
    const lh = highs[highs.length - 1].price < highs[highs.length - 2].price;
    const ll = lows[lows.length - 1].price < lows[lows.length - 2].price;
    if (hh && hl) structure = "HH/HL bullish";
    else if (lh && ll) structure = "LH/LL bearish";
  }
  /* BOS: price holding beyond the latest swing, crossed within the last 40 candles */
  const crossed = (swing, above) => swing && candles.slice(Math.max(swing.i, n - 40))
    .some((c) => above ? c.c <= swing.price : c.c >= swing.price);
  const bosUp = Boolean(lastSH && price > lastSH.price && crossed(lastSH, true));
  const bosDown = Boolean(lastSL && price < lastSL.price && crossed(lastSL, false));
  /* Liquidity sweep: wick through a prior swing, close back inside (last 5 candles) */
  let sweepUp = false, sweepDown = false;
  for (let j = Math.max(3, n - 5); j < n; j++) {
    const c = candles[j];
    const poolLow = [...lows].reverse().find((s) => s.i < j - 1);
    const poolHigh = [...highs].reverse().find((s) => s.i < j - 1);
    if (poolLow && c.l < poolLow.price && c.c > poolLow.price) sweepUp = true;
    if (poolHigh && c.h > poolHigh.price && c.c < poolHigh.price) sweepDown = true;
  }
  /* Order block: last opposite candle before a displacement move */
  function orderBlock(dirSign) {
    for (let j = n - 2; j >= Math.max(1, n - 60); j--) {
      const c = candles[j], body = Math.abs(c.c - c.o);
      if (body > 1.1 * atr && Math.sign(c.c - c.o) === dirSign) {
        const ob = candles[j - 1];
        if (Math.sign(ob.c - ob.o) === -dirSign || ob.c === ob.o) return { lo: ob.l, hi: ob.h, i: j - 1 };
      }
    }
    return null;
  }
  let dir = null, event = "";
  if ((bosUp || sweepUp) && !(bosDown || sweepDown)) { dir = "up"; event = bosUp ? "BOS up" : "sweep lows + reclaim"; }
  else if ((bosDown || sweepDown) && !(bosUp || sweepUp)) { dir = "down"; event = bosDown ? "BOS down" : "sweep highs + reject"; }
  const ob = dir ? orderBlock(dir === "up" ? 1 : -1) : null;
  const nearOB = Boolean(ob && price >= ob.lo - 0.5 * atr && price <= ob.hi + 1 * atr);
  return { dir, event, structure, lastSH, lastSL, ob, nearOB, price, atr };
}
function smcRaw(byTF) {
  const reasons = [], res = {};
  for (const tf of ["15m", "1h"]) {
    res[tf] = smcTF(byTF[tf]);
    const r = res[tf];
    reasons.push(chip(`${tf} ${r.event || r.structure}`,
      r.dir === "up" ? "up" : r.dir === "down" ? "down" : "",
      `${tf}: structure ${r.structure}${r.lastSH ? ` · swing high ${fmt(r.lastSH.price)}` : ""}${r.lastSL ? ` · swing low ${fmt(r.lastSL.price)}` : ""}`));
  }
  const ups = ["15m", "1h"].filter((tf) => res[tf].dir === "up");
  const downs = ["15m", "1h"].filter((tf) => res[tf].dir === "down");
  let side = null, why = "", zones = [];
  const pick = ups.length && !downs.length ? ups : downs.length && !ups.length ? downs : null;
  if (pick) {
    side = pick === ups ? "LONG" : "SHORT";
    const withOB = pick.map((tf) => res[tf]).find((r) => r.ob);
    if (withOB) {
      zones = [{ lo: withOB.ob.lo, hi: withOB.ob.hi, label: side === "LONG" ? "Bullish OB" : "Bearish OB",
        fill: side === "LONG" ? "rgba(22,199,132,.13)" : "rgba(246,70,93,.13)" }];
      reasons.push(chip(`OB ${fmt(withOB.ob.lo)}–${fmt(withOB.ob.hi)}${withOB.nearOB ? " · price at OB" : ""}`,
        side === "LONG" ? "up" : "down", "Order block: last opposite candle before displacement"));
    }
  } else {
    why = ups.length && downs.length ? "SMC signals conflict (15m vs 1h) — NO TRADE."
      : "No BOS/CHoCH or liquidity sweep yet — NO TRADE.";
  }
  const strength = side ? Math.min(95, 55 + pick.length * 15 + (zones.length && pick.some((tf) => res[tf].nearOB) ? 10 : 0)) : 25;
  return { side, reasons, why, strength, zones };
}

/* 7) ICT FVG */
function findFVGs(candles) {
  const gaps = [], atr = atrOf(candles) || candles[candles.length - 1].c * 0.001;
  for (let i = 2; i < candles.length; i++) {
    const a = candles[i - 2], mid = candles[i - 1], c = candles[i];
    const disp = Math.abs(mid.c - mid.o) / atr;
    if (c.l > a.h && mid.c > mid.o) gaps.push({ dir: "up", lo: a.h, hi: c.l, i, disp });
    if (c.h < a.l && mid.c < mid.o) gaps.push({ dir: "down", lo: c.h, hi: a.l, i, disp });
  }
  return gaps.map((g) => {
    const after = candles.slice(g.i + 1);
    const filled = g.dir === "up"
      ? after.some((c) => c.l <= g.lo)
      : after.some((c) => c.h >= g.hi);
    return { ...g, filled };
  }).filter((g) => !g.filled);
}
function fvgRaw(byTF) {
  const reasons = [], candidates = [];
  for (const tf of ["15m", "1h"]) {
    const candles = byTF[tf], price = candles[candles.length - 1].c;
    const atr = atrOf(candles) || price * 0.001;
    const trend = tfTrend(candles).dir;
    for (const g of findFVGs(candles.slice(-90))) {
      /* price retracing into / just at the gap, in trend direction */
      const inGap = price >= g.lo && price <= g.hi;
      const nearGap = g.dir === "up"
        ? price > g.hi && price - g.hi <= 1.5 * atr
        : price < g.lo && g.lo - price <= 1.5 * atr;
      const context = g.dir === "up" ? trend !== "down" : trend !== "up";
      if ((inGap || nearGap) && context) {
        candidates.push({ ...g, tf, inGap, dist: inGap ? 0 : Math.abs(price - (g.dir === "up" ? g.hi : g.lo)) / atr });
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist || b.disp - a.disp);
  const best = candidates[0];
  const opposite = best && candidates.find((g) => g.dir !== best.dir && g.dist <= 0.5);
  let side = null, why = "", zones = [];
  if (best && !opposite) {
    side = best.dir === "up" ? "LONG" : "SHORT";
    zones = [{ lo: best.lo, hi: best.hi, label: `${best.tf} ${best.dir === "up" ? "Bullish" : "Bearish"} FVG`,
      fill: best.dir === "up" ? "rgba(22,199,132,.15)" : "rgba(246,70,93,.15)" }];
    reasons.push(chip(`${best.tf} ${best.dir === "up" ? "bullish" : "bearish"} FVG ${fmt(best.lo)}–${fmt(best.hi)}`,
      best.dir === "up" ? "up" : "down",
      `Unfilled fair value gap · displacement ${best.disp.toFixed(1)}× ATR · price ${best.inGap ? "inside gap" : "retracing to gap"}`));
  } else if (best && opposite) {
    why = "Bullish and bearish FVGs both nearby — conflict, NO TRADE.";
    reasons.push(chip("FVG conflict", "down"));
  } else {
    why = "No nearby unfilled FVG in trend direction — NO TRADE.";
    reasons.push(chip("No nearby FVG", ""));
  }
  const strength = side ? Math.min(95, 60 + Math.round(best.disp * 10) + (best.inGap ? 10 : 0)) : 20;
  return { side, reasons, why, strength, zones };
}

/* 8) Confluence vote */
function confluenceRaw(results) {
  const ids = STYLE_IDS.filter((id) => id !== "confluence");
  const reasons = ids.map((id) => {
    const r = results[id];
    return chip(`${SIGNAL_STYLES.find((s) => s.id === id).short} ${r.verdict === "NO TRADE" ? "NO" : r.verdict}`,
      r.verdict === "BUY" ? "up" : r.verdict === "SELL" ? "down" : "",
      `${styleLabel(id)}: ${r.verdict} · strength ${r.strength}%`);
  });
  const buys = ids.filter((id) => results[id].side === "LONG");
  const sells = ids.filter((id) => results[id].side === "SHORT");
  const strongOpp = (list) => list.filter((id) => results[id].strength >= 70).length;
  const weight = (list) => list.reduce((a, id) => a + results[id].strength / 100, 0);
  let side = null, why = "";
  if (buys.length >= 4 && strongOpp(sells) <= 1 && weight(buys) > weight(sells)) side = "LONG";
  else if (sells.length >= 4 && strongOpp(buys) <= 1 && weight(sells) > weight(buys)) side = "SHORT";
  else why = `Vote ${buys.length} BUY / ${sells.length} SELL of 7 — needs ≥4 agreeing, max 1 strong opposite. NO TRADE.`;
  reasons.push(chip(`Vote ${buys.length}▲ / ${sells.length}▼ of 7`, side ? (side === "LONG" ? "up" : "down") : ""));
  const agree = Math.max(buys.length, sells.length);
  const strength = side ? Math.min(98, 50 + agree * 7) : Math.round((agree / 7) * 60);
  /* carry zones/lines from agreeing styles so the chart still shows context */
  const zones = [], extraLines = [];
  if (side) {
    for (const id of side === "LONG" ? buys : sells) {
      zones.push(...(results[id].zones || []));
      extraLines.push(...(results[id].extraLines || []));
    }
  }
  return { side, reasons, why, strength, zones: zones.slice(0, 3), extraLines };
}

function rawForStyle(styleId, byTF, book, results) {
  switch (styleId) {
    case "rsi": return rsiRaw(byTF);
    case "vp": return vpRaw(byTF);
    case "flow": return flowRaw(byTF, book);
    case "ema": return emaRaw(byTF);
    case "smc": return smcRaw(byTF);
    case "fvg": return fvgRaw(byTF);
    case "confluence": return confluenceRaw(results);
    default: return initialRaw(byTF);
  }
}
function computeAllStyles(pair, byTF, book) {
  const results = {};
  for (const id of STYLE_IDS.filter((x) => x !== "confluence")) {
    results[id] = finalizeSignal(pair, byTF, id, rawForStyle(id, byTF, book, results));
  }
  results.confluence = finalizeSignal(pair, byTF, "confluence", confluenceRaw(results));
  return results;
}
function computeSignal(pair, byTF, styleId = selectedStyle, book = null) {
  if (styleId === "confluence") return computeAllStyles(pair, byTF, book).confluence;
  return finalizeSignal(pair, byTF, styleId, rawForStyle(styleId, byTF, book, null));
}

/* Style selector UI: chips + mini verdict row for all styles */
function renderStyleBar() {
  const chips = $("#style-chips"), mini = $("#style-mini"), help = $("#style-help");
  if (!chips) return;
  const keepScroll = chips.scrollLeft;
  chips.innerHTML = SIGNAL_STYLES.map((s) =>
    `<button type="button" class="style-chip${s.id === selectedStyle ? " active" : ""}" data-style="${s.id}" title="${esc(s.help)}" aria-pressed="${s.id === selectedStyle}">${esc(s.label)}</button>`).join("");
  if (help) help.textContent = SIGNAL_STYLES.find((s) => s.id === selectedStyle).help;
  if (mini) {
    const have = stylePair === selectedPair() && Object.keys(styleResults).length;
    mini.innerHTML = SIGNAL_STYLES.map((s) => {
      const r = have ? styleResults[s.id] : null;
      const v = r ? (r.verdict === "NO TRADE" ? "NO" : r.verdict) : "…";
      const cls = r && r.verdict === "BUY" ? "buy" : r && r.verdict === "SELL" ? "sell" : "";
      return `<button type="button" class="mini-chip ${cls}${s.id === selectedStyle ? " active" : ""}" data-style="${s.id}" title="${esc(s.label)}${r ? `: ${esc(r.verdict)} · strength ${r.strength}%` : ""}">${esc(s.short)} <b>${v}</b></button>`;
    }).join("");
  }
  chips.scrollLeft = keepScroll;
  if (mini) mini.scrollLeft = keepScroll;
  if (!keepScroll) {
    const act = chips.querySelector(".style-chip.active");
    if (act && act.offsetLeft > chips.clientWidth - 80) {
      chips.scrollLeft = act.offsetLeft - 40;
      if (mini) mini.scrollLeft = chips.scrollLeft;
    }
  }
}
/* Style chips + mini verdicts: one aligned grid, sliding either slides both. */
let styleScrollSyncing = false;
function syncStyleScroll(source, target) {
  if (!source || !target || styleScrollSyncing) return;
  if (Math.abs(target.scrollLeft - source.scrollLeft) < 1) return;
  styleScrollSyncing = true;
  target.scrollLeft = source.scrollLeft;
  requestAnimationFrame(() => { styleScrollSyncing = false; });
}
function initStyleScrollSync() {
  const chips = $("#style-chips"), mini = $("#style-mini");
  if (!chips || !mini || chips.dataset.syncInit) return;
  chips.dataset.syncInit = "1";
  chips.addEventListener("scroll", () => syncStyleScroll(chips, mini), { passive: true });
  mini.addEventListener("scroll", () => syncStyleScroll(mini, chips), { passive: true });
  for (const el of [chips, mini]) {
    el.addEventListener("wheel", (e) => {
      if (el.scrollWidth <= el.clientWidth) return;
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return;
      e.preventDefault();
      el.scrollLeft += d;
    }, { passive: false });
    /* mouse drag-to-slide (touch uses native scroll); suppress click after a real drag */
    let drag = null, dragged = false;
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "mouse") return;
      drag = { x: e.clientX, left: el.scrollLeft }; dragged = false;
    });
    el.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 5) dragged = true;
      if (dragged) el.scrollLeft = drag.left - dx;
    });
    const endDrag = () => { drag = null; };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);
    el.addEventListener("pointerleave", endDrag);
    el.addEventListener("click", (e) => {
      if (dragged) { e.preventDefault(); e.stopPropagation(); dragged = false; }
    }, true);
  }
}
initStyleScrollSync();

/* Info tip popover beside Lock */
(function initInfoPopover() {
  const btn = $("#info-btn"), pop = $("#info-popover"), closeBtn = $("#info-close");
  if (!btn || !pop) return;
  const setOpen = (open) => {
    pop.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", String(open));
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); setOpen(pop.classList.contains("hidden")); });
  if (closeBtn) closeBtn.addEventListener("click", () => setOpen(false));
  pop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (!pop.classList.contains("hidden")) setOpen(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(false); });
})();

async function setSignalStyle(id) {
  if (!STYLE_IDS.includes(id) || id === selectedStyle && stylePair === selectedPair()) {
    if (STYLE_IDS.includes(id)) { selectedStyle = id; safeSet(LS.style, id); renderStyleBar(); }
    return;
  }
  selectedStyle = id;
  safeSet(LS.style, id);
  renderStyleBar();
  renderRankings();   // Top 10 stays the 1h Initial scan; only its style note updates
  if (unlocked && lastSignalData && lastSignalData.pair === selectedPair()) {
    const { pair, byTF, label } = lastSignalData;
    const gen = loadSeq;
    const book = await fetchOrderBook(pair, styleNeedsBook(id) ? 25000 : 60000);
    if (selectedStyle !== id || selectedPair() !== pair || gen !== loadSeq || !unlocked) return;
    styleResults = computeAllStyles(pair, byTF, book);
    stylePair = pair;
    renderStyleBar();
    renderSignal(styleResults[id], label);
    drawChart();
  } else if (unlocked) loadAll();
}

function renderSignal(sig, feedLabel) {
  signal = sig;
  const eyebrow = $("#signal-eyebrow");
  if (eyebrow) eyebrow.textContent = `Entry Signal · ${styleLabel(sig.style || selectedStyle)}`;
  const banner = $("#signal-banner");
  banner.className = `banner ${sig.verdict === "BUY" ? "buy" : sig.verdict === "SELL" ? "sell" : "neutral"}`;
  $("#verdict").textContent = sig.verdict;
  const sp = $("#signal-pair");
  sp.textContent = `${sig.pair}${sig.why ? " · " + sig.why : ""}`;
  sp.title = `${sig.pair} · feed: ${feedLabel || "—"}`;
  $("#signal-reasons").innerHTML = sig.reasons.map((r) => `<span class="${esc(r.cls)}" title="${esc(r.title || "")}">${esc(r.text)}</span>`).join("");
  if (sig.side && sig.R > 0) {
    const dir = sig.side === "LONG" ? 1 : -1, e = sig.entry, R = sig.R;
    const lvl = (name, v, cls) => `<div class="${cls}"><b>${name}</b>${fmt(v)}</div>`;
    $("#signal-levels").innerHTML =
      lvl("Entry", e, "lvl-entry") + lvl("SL · 1R", e - dir * R, "lvl-sl") + lvl("TP1 · 2R", e + dir * 2 * R, "lvl-tp") +
      lvl("TP2 · 4R", e + dir * 4 * R, "lvl-tp2") + lvl("R · ATR", R, "lvl-r");
  } else $("#signal-levels").innerHTML = "";
  const st = sig.strength || 0;
  $("#strength-fill").style.width = st + "%";
  $("#strength-val").textContent = sig.side ? st + "%" : st + "% · no trade";
  updateBannerSend();
}
function updateBannerSend() {
  const btn = $("#banner-send");
  const over = !leverageAllowed(selectedLeverage);
  btn.disabled = !(unlocked && signal.side && webhook() && !over);
  btn.textContent = signal.side ? `Send ${signal.side} ${selectedLeverage.toFixed(2)}x` : "Send to webhook";
  if (signal.side && over) msg("#banner-message", `${selectedLeverage.toFixed(2)}x is above the IQ 0.25x cap — send blocked. Pick 0.20x or lower.`, "error");
  else if (signal.side && !webhook()) msg("#banner-message", "Save your webhook URL below first, then send.", "error");
  else if (signal.side) msg("#banner-message", "");
}

/* ---------- Chart ---------- */
function chartView() {
  const len = chartCandles.length;
  const count = Math.max(20, Math.min(300, viewCount));
  const end = Math.max(Math.min(len, count), Math.min(len, len - viewOffset));
  const start = Math.max(0, end - count);
  return { start, end, count: end - start };
}
function centerChart() { viewCount = 90; viewOffset = 0; hoverIdx = -1; drawChart(); }
function zoomChart(factor) {
  viewCount = Math.max(20, Math.min(300, Math.round(viewCount * factor)));
  drawChart();
}
function drawChart() {
  const canvas = $("#chart"), wrap = canvas.parentElement;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) {   // layout not ready (just unhidden/collapsed): retry next frame
    if (!drawChart._retry) drawChart._retry = requestAnimationFrame(() => { drawChart._retry = 0; if (unlocked) drawChart(); });
    return;
  }
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d"); ctx.scale(dpr, dpr);
  ctx.fillStyle = "#0b0e14"; ctx.fillRect(0, 0, W, H);
  const view = chartView();
  const data = chartCandles.slice(view.start, view.end);
  if (data.length < 2) return;
  const timeH = 20, volH = Math.round(H * 0.14);
  ctx.font = "11px system-ui";
  const axisW = Math.max(58, Math.min(96, ctx.measureText(fmt(chartCandles[chartCandles.length - 1]?.c || 0)).width + 16));
  const plotW = W - axisW, plotH = H - timeH - volH;
  let hi = -Infinity, lo = Infinity, vmax = 0;
  for (const c of data) { hi = Math.max(hi, c.h); lo = Math.min(lo, c.l); vmax = Math.max(vmax, c.v); }
  const pad = (hi - lo) * 0.06 || hi * 0.001; hi += pad; lo -= pad;
  const overlay = showLevels ? styleOverlayFor(selectedPair()) : { lines: [], zones: [] };
  const lvlLines = showLevels ? [...levelLinesFor(selectedPair()), ...overlay.lines] : [];
  /* include levels in scale only if reasonably near, so candles are not crushed */
  const range0 = hi - lo;
  for (const L of lvlLines) {
    if (L.price > hi && L.price < hi + range0 * 0.55) hi = L.price + range0 * 0.04;
    if (L.price < lo && L.price > lo - range0 * 0.55) lo = L.price - range0 * 0.04;
  }
  for (const z of overlay.zones) {
    if (z.hi > hi && z.hi < hi + range0 * 0.55) hi = z.hi + range0 * 0.04;
    if (z.lo < lo && z.lo > lo - range0 * 0.55) lo = z.lo - range0 * 0.04;
  }
  const slots = data.length + 6;   // right padding so latest candle is not squeezed at the corner
  const x = (i) => (i + 0.5) * (plotW / slots);
  const y = (p) => ((hi - p) / (hi - lo)) * plotH;
  const bw = Math.max(1, (plotW / slots) * 0.65);
  /* grid + price axis */
  ctx.font = "11px system-ui"; ctx.textBaseline = "middle";
  for (let g = 0; g <= 5; g++) {
    const p = lo + ((hi - lo) * g) / 5, yy = y(p);
    ctx.strokeStyle = "rgba(139,150,169,.10)"; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke();
    ctx.fillStyle = "#8b96a9"; ctx.fillText(fmt(p), plotW + 6, yy);
  }
  /* style zones: FVG / order block / value area bands */
  for (const z of overlay.zones) {
    const yTop = Math.max(0, y(z.hi)), yBot = Math.min(plotH, y(z.lo));
    if (yBot <= 0 || yTop >= plotH) continue;
    ctx.fillStyle = z.fill || "rgba(216,180,90,.12)";
    ctx.fillRect(0, yTop, plotW, Math.max(2, yBot - yTop));
    ctx.fillStyle = "rgba(230,236,245,.85)"; ctx.font = "bold 10px system-ui";
    ctx.fillText(`${z.label} ${fmt(z.lo)}–${fmt(z.hi)}`, 6, yTop + 8);
    ctx.font = "11px system-ui";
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
  const offset = view.start;
  const emaKey = chartCandles.length + ":" + (chartCandles[chartCandles.length - 1]?.t || 0);
  if (drawChart._emaKey !== emaKey) {
    const closes = chartCandles.map((c) => c.c);
    drawChart._ema = { 21: ema(closes, 21), 89: ema(closes, 89) };
    drawChart._emaKey = emaKey;
  }
  for (const [period, col] of [[21, "#f0a13c"], [89, "#4c8dff"]]) {
    const e = drawChart._ema[period];
    ctx.strokeStyle = col; ctx.lineWidth = 1.4; ctx.beginPath();
    let started = false;
    data.forEach((c, i) => {
      const v = e[offset + i]; if (v == null) return;
      if (!started) { ctx.moveTo(x(i), y(v)); started = true; } else ctx.lineTo(x(i), y(v));
    });
    ctx.stroke(); ctx.lineWidth = 1;
  }
  /* Entry / SL / TP level lines (pills separated so labels never stack) */
  const pillYs = [];
  for (const L of lvlLines) {
    let yy = Math.max(10, Math.min(plotH - 10, y(L.price)));
    for (const used of pillYs) if (Math.abs(yy - used) < 19) yy = Math.min(plotH - 10, used + 19);
    pillYs.push(yy);
    const off = L.price > hi ? " ↑" : L.price < lo ? " ↓" : "";
    ctx.strokeStyle = L.color; ctx.lineWidth = L.label.startsWith("Entry") ? 1.6 : 1.2;
    ctx.setLineDash(L.dash || []);
    ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke(); ctx.setLineDash([]); ctx.lineWidth = 1;
    const txt = `${L.label} ${fmt(L.price)}${off}`;
    ctx.font = "bold 10.5px system-ui";
    const tw = ctx.measureText(txt).width + 12;
    ctx.fillStyle = L.color; ctx.fillRect(Math.max(0, plotW - tw - 4), yy - 9, tw, 18);
    ctx.fillStyle = "#000"; ctx.fillText(txt, Math.max(4, plotW - tw + 2), yy);
    ctx.font = "11px system-ui";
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
  canvas._visible = data; canvas._slots = slots;
}
function priceHeader(candle, pair) {
  $("#ph-pair").textContent = pair;
  if (!candle) { $("#ph-ohlc").textContent = "—"; $("#ph-change").textContent = ""; return; }
  const ohlcEl = $("#ph-ohlc");
  ohlcEl.textContent = `O ${fmt(candle.o)} H ${fmt(candle.h)} L ${fmt(candle.l)} C ${fmt(candle.c)}`;
  ohlcEl.title = `Open ${fmt(candle.o)} · High ${fmt(candle.h)} · Low ${fmt(candle.l)} · Close ${fmt(candle.c)}`;
  const ch = candle.o > 0 ? ((candle.c - candle.o) / candle.o) * 100 : 0;
  const el = $("#ph-change");
  el.textContent = `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`;
  el.className = ch >= 0 ? "pos" : "neg";
}
const chartEl = $("#chart");
const pointers = new Map();
let dragStart = null, pinchDist = 0, dragged = false;
chartEl.addEventListener("pointerdown", (e) => {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  dragStart = { x: e.clientX, offset: viewOffset }; dragged = false;
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
  }
  chartEl.setPointerCapture(e.pointerId);
});
chartEl.addEventListener("pointermove", (e) => {
  const data = chartEl._visible; if (!data) return;
  const rect = chartEl.getBoundingClientRect();
  const plotW = rect.width - 64;
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {           // pinch zoom
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinchDist > 0 && Math.abs(d - pinchDist) > 8) {
      zoomChart(d > pinchDist ? 0.9 : 1.11); pinchDist = d; dragged = true;
    }
    return;
  }
  if (dragStart && pointers.size === 1 && Math.abs(e.clientX - dragStart.x) > 4) {
    dragged = true; chartEl.classList.add("dragging");
    const perCandle = plotW / (chartEl._slots || data.length);
    const delta = Math.round((e.clientX - dragStart.x) / perCandle);
    const maxOff = Math.max(0, chartCandles.length - 20);
    viewOffset = Math.max(0, Math.min(maxOff, dragStart.offset + delta));
    hoverIdx = -1; drawChart();
    return;
  }
  if (e.pointerType === "mouse") {     // crosshair hover
    const i = Math.floor(((e.clientX - rect.left) / plotW) * (chartEl._slots || data.length));
    hoverIdx = Math.max(0, Math.min(data.length - 1, i));
    priceHeader(data[hoverIdx], selectedPair());
    drawChart();
  }
});
function endPointer(e) {
  pointers.delete(e.pointerId);
  if (!pointers.size) { dragStart = null; chartEl.classList.remove("dragging"); }
}
chartEl.addEventListener("pointerup", endPointer);
chartEl.addEventListener("pointercancel", endPointer);
chartEl.addEventListener("pointerleave", () => {
  if (pointers.size) return;
  hoverIdx = -1;
  priceHeader(chartCandles[chartCandles.length - 1], selectedPair());
  drawChart();
});
chartEl.addEventListener("wheel", (e) => {
  e.preventDefault(); armRelock();
  zoomChart(e.deltaY > 0 ? 1.12 : 0.89);
}, { passive: false });
chartEl.addEventListener("dblclick", centerChart);
$("#chart-center").addEventListener("click", centerChart);
let resizeRaf = 0;
window.addEventListener("resize", () => {
  cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => { if (unlocked) { drawChart(); drawPnlGraph(); } });
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { cancelFeedRetry(); setFeedLoading(false); return; }
  if (unlocked && Date.now() - lastPriceAt > 30000) { loadAll(); pollPrices(); }
});

/* ---------- Load chart + signal ----------
   Chart timeframe loads FIRST and draws immediately; signal timeframes
   follow. (Before, the chart waited for all TFs + retries, so one slow or
   rate-limited request left a blank chart.) Hyperliquid budget is 1,200
   weight/min/IP and candleSnapshot costs ~20+, so the 48-pair Top-10 scan
   is paced and always yields to this load. */
let loadSeq = 0, loadFails = 0, loadRetryTimer = null, loadInFlight = false, lastFeedError = "";
function showChartMsg(text, retry = false, switchToHL = false) {
  const el = $("#chart-msg");
  el.innerHTML = `<span>${esc(text)}</span>` +
    (switchToHL ? ` <button type="button" id="chart-switch-hl" class="ghost small-btn">Switch to Hyperliquid</button>` : "") +
    (retry ? ` <button type="button" id="chart-retry" class="ghost small-btn">↻ Retry feed</button>` : "");
  el.classList.remove("hidden");
}
function hideChartMsg() { $("#chart-msg").classList.add("hidden"); }
document.addEventListener("click", (e) => {
  if (e.target.closest("#chart-switch-hl")) { setFeedSource("hyperliquid"); return; }
  if (e.target.closest("#chart-retry")) {
    loadFails = 0; feedRetry.attempt = 0; cancelFeedRetry();
    /* bust cached failures so Retry really refetches */
    for (const k of [...candleCache.keys()]) if (k.startsWith(selectedPair() + "|")) candleCache.delete(k);
    loadAll();
  }
});
async function loadAll(isRetry = false) {
  if (!unlocked) return;
  chartTF = validTF(chartTF);
  const pair = selectedPair(), seq = ++loadSeq;
  if (!isRetry) { cancelFeedRetry(); feedRetry.attempt = 0; }
  loadInFlight = true;
  setFeedLoading(true, `Loading ${pair || ""} · ${sourceLabel(feedSource)}…`);
  try {
    $("#manual-pair").textContent = pair ? `Pair: ${pair} (selected at the top)` : "Select a pair at the top.";
    renderPreview();
    if (!pair) { setFeedLoading(false); showChartMsg("Type a custom pair above, e.g. NVDAUSD."); return; }
    if (BLOCKED.has(pair)) {
      chartCandles = []; drawChart();
      showChartMsg(`${pair} is data-only on IQ — chart/signal unavailable and sending is blocked.`);
      styleResults = {}; stylePair = ""; lastSignalData = null; renderStyleBar();
      renderSignal({ verdict: "NO TRADE", side: null, pair, entry: null, R: null, style: selectedStyle, reasons: [], why: `${pair} cannot be sent to IQ.` }, "—");
      priceHeader(null, pair); $("#feed-label").textContent = "";
      setFeedLoading(false);
      return;
    }
    /* Pair not carried by the one selected source: clear message + one-tap
       switch, no retry loop (retrying cannot fix a missing market). */
    if (!sourceHasPair(feedSource, pair)) throw unavailableError(pair, feedSource);
    /* 1) chart TF first — draw as soon as it lands */
    let chartRes = null, chartErr = null;
    try { chartRes = await fetchCandles(pair, chartTF); }
    catch (e) { chartErr = e; }
    if (seq !== loadSeq || !unlocked) return;
    const byTF = {}; let label = "unavailable";
    if (chartRes) {
      byTF[chartTF] = chartRes.candles; label = chartRes.label;
      chartCandles = chartRes.candles; hoverIdx = -1;
      hideChartMsg();
      const fl = $("#feed-label");
      fl.textContent = `${String(label).split(" ")[0]} · ${chartTF}`;
      fl.title = `Feed: ${label} · ${chartTF}`;
      priceHeader(chartCandles[chartCandles.length - 1], pair);
      priceMap[pair] = chartCandles[chartCandles.length - 1].c;
      lastPriceAt = Date.now();
      drawChart();
    }
    /* 2) signal TFs */
    const rest = ["15m", "1h", "4h"].filter((tf) => tf !== chartTF);
    const settled = await Promise.allSettled(rest.map((tf) => fetchCandles(pair, tf)));
    if (seq !== loadSeq || !unlocked) return;
    const tfErrors = [];
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") { byTF[rest[i]] = r.value.candles; label = r.value.label; }
      else tfErrors.push(`${rest[i]}: ${feedErr(r.reason)}`);
    });
    if (!chartRes) {
      /* chart TF failed but another TF may still draw the chart */
      const fallbackTF = ["1h", "15m", "4h"].find((tf) => byTF[tf]);
      if (!fallbackTF) throw chartErr || new Error("chart feed unavailable");
      chartCandles = byTF[fallbackTF]; hoverIdx = -1;
      showChartMsg(`${chartTF} feed failed (${feedErr(chartErr)}) — showing ${fallbackTF}.`, true);
      priceHeader(chartCandles[chartCandles.length - 1], pair);
      priceMap[pair] = chartCandles[chartCandles.length - 1].c;
      drawChart();
    }
    if (!byTF["15m"] || !byTF["1h"] || !byTF["4h"]) {
      styleResults = {}; stylePair = ""; lastSignalData = null; renderStyleBar();
      renderSignal({ verdict: "NO TRADE", side: null, pair, entry: null, R: null, style: selectedStyle,
        reasons: [{ text: `Some timeframes failed (${tfErrors.join("; ") || "unknown"}) — retrying`, cls: "down" }],
        why: "Partial feed — chart live, no signal computed." }, label);
      renderFavorites(); renderPositions();
      scheduleFeedRetry(pair, new Error(tfErrors.join("; ") || "partial feed"));
      return;
    }
    loadFails = 0; lastFeedError = ""; feedRetry.attempt = 0; cancelFeedRetry(); setFeedLoading(false);
    const book = await fetchOrderBook(pair, styleNeedsBook(selectedStyle) ? 25000 : 60000);
    if (seq !== loadSeq || !unlocked) return;
    lastSignalData = { pair, byTF, label };
    styleResults = computeAllStyles(pair, byTF, book);
    stylePair = pair;
    renderStyleBar();
    const sig = styleResults[selectedStyle];
    renderSignal(sig, label); drawChart();
    renderFavorites(); renderPositions(); checkOutcomes();
    refreshQuotes();
    if (mode === "AUTO" && seq === loadSeq) {
      await maybeAutoSend(sig);
      if (seq === loadSeq && mode === "AUTO" && unlocked && ++autoTick % 2 === 0) autoScanFavorites();
    }
  } catch (err) {
    if (seq !== loadSeq || !unlocked) return;
    const unavailable = Boolean(err && err.unavailable) || !sourceHasPair(feedSource, pair);
    lastFeedError = feedErr(err);
    /* keep last good candles on screen if we have them for this pair */
    if (!chartCandles.length) drawChart();
    if (unavailable) {
      cancelFeedRetry(); feedRetry.attempt = 0; setFeedLoading(false);
      showChartMsg(`${pair} not on ${sourceLabel(feedSource)} — select Hyperliquid for this pair. Manual sender still works.`,
        false, feedSource !== "hyperliquid");
    } else {
      showChartMsg(`Feed unavailable for ${pair} on ${sourceLabel(feedSource)} (${lastFeedError}). Auto-retrying… Manual sender still works.`, true);
    }
    const fl = $("#feed-label");
    fl.textContent = unavailable ? `${pair} not on ${sourceLabel(feedSource)}` : `Feed error: ${lastFeedError}`;
    fl.title = `Feed: ${sourceLabel(feedSource)} unavailable (${lastFeedError})`;
    if (!chartCandles.length) priceHeader(null, pair);
    styleResults = {}; stylePair = ""; lastSignalData = null; renderStyleBar();
    renderSignal({ verdict: "NO TRADE", side: null, pair, entry: null, R: null, style: selectedStyle,
      reasons: [{ text: unavailable ? `${pair} not on ${sourceLabel(feedSource)} — select Hyperliquid`
        : `Feed error: ${lastFeedError} — auto-retrying`, cls: "down" }],
      why: unavailable ? `Not on ${sourceLabel(feedSource)}.` : "Feed hiccup — auto-retrying…" }, "unavailable");
    if (!unavailable) scheduleFeedRetry(pair, err);
    renderFavorites(); renderPositions();
  } finally {
    if (seq === loadSeq) {
      loadInFlight = false;
      if (!feedRetry.timer) setFeedLoading(false);
    }
  }
}
$("#pair").addEventListener("change", () => {
  syncPairBtn();
  $("#custom-pair").classList.toggle("hidden", $("#pair").value !== "__custom");
  if ($("#pair").value === "__custom") { $("#custom-pair").focus(); renderPreview(); return; }
  signal = { verdict: "NO TRADE", pair: selectedPair(), entry: null, R: null, side: null, style: selectedStyle, reasons: [], why: "Loading…", strength: 0, zones: [], extraLines: [] };
  renderSignal(signal, "loading");
  loadAll();
});
let customTimer = null;
$("#custom-pair").addEventListener("input", () => {
  syncPairBtn(); renderPreview();
  clearTimeout(customTimer); customTimer = setTimeout(loadAll, 700);
});
$("#tfs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-tf]"); if (!btn) return;
  chartTF = validTF(btn.dataset.tf); viewOffset = 0;
  document.querySelectorAll("#tfs button").forEach((b) => b.classList.toggle("active", b === btn));
  loadAll();
});


/* ---------- Pair picker: search + grouped list (native select stays source of truth) ---------- */
function renderPairList(filter = "") {
  const q = filter.trim().toUpperCase();
  const favs = favorites(), current = selectedPair();
  let html = "";
  for (const [group, pairs] of PAIR_GROUPS) {
    const shown = pairs.filter((pair) => !q || pair.includes(q) || group.toUpperCase().includes(q));
    if (!shown.length) continue;
    html += `<div class="pair-group">${group} <span>${pairs.length}</span></div>`;
    html += shown.map((pair) => {
      const feed = FEEDS[pair];
      const price = priceMap[pair] ? fmt(priceMap[pair]) : "";
      return `<button type="button" class="pair-item ${pair === current ? "active" : ""}" data-pick="${pair}">
        <span class="pair-name">${favs.includes(pair) ? "★ " : ""}${pair}</span>
        <span class="pair-meta">${price ? `<span class="pair-price">${price}</span>` : ""}<span class="feed-dot ${feed ? "on" : ""}" title="${esc(feed ? feed.label : "Feed unavailable — manual send only")}"></span>${feed ? "" : '<span class="no-feed">no feed</span>'}</span>
      </button>`;
    }).join("");
  }
  if (!q || "CUSTOM".includes(q)) {
    html += `<div class="pair-group">Other</div>
      <button type="button" class="pair-item" data-pick="__custom"><span class="pair-name">Custom pair…</span></button>`;
  }
  $("#pair-list").innerHTML = html || `<div class="pair-empty">No pair matches “${esc(filter)}”.</div>`;
}
function openPairPicker(open) {
  $("#pair-panel").classList.toggle("hidden", !open);
  $("#pair-btn").setAttribute("aria-expanded", String(open));
  if (open) { renderPairList($("#pair-search").value); $("#pair-search").focus(); $("#pair-search").select(); }
}
$("#pair-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  openPairPicker($("#pair-panel").classList.contains("hidden"));
});
$("#pair-search").addEventListener("input", (e) => renderPairList(e.target.value));
$("#pair-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const first = $("#pair-list .pair-item[data-pick]");
    if (first) first.click();
  }
});
$("#pair-list").addEventListener("click", (e) => {
  const item = e.target.closest("[data-pick]"); if (!item) return;
  openPairPicker(false);
  if (item.dataset.pick === "__custom") {
    $("#pair").value = "__custom";
    $("#custom-pair").classList.remove("hidden");
    $("#custom-pair").focus(); syncPairBtn(); renderPreview(); return;
  }
  switchPair(item.dataset.pick);
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".pair-picker")) openPairPicker(false);
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") openPairPicker(false); });

/* ---------- Favorites ---------- */
function favorites() {
  try {
    const f = JSON.parse(localStorage.getItem(LS.favorites) || "null");
    if (Array.isArray(f)) {
      /* Migrate superseded names: NAS100 -> XYZ100USD, US30 -> SP500USD; drop junk */
      const migrated = [...new Set(f.map((x) => x === "NAS100" ? "XYZ100USD" : x === "US30" ? "SP500USD" : x)
        .filter((x) => typeof x === "string" && PAIR_RE.test(x) && !BLOCKED.has(x)))].slice(0, 50);
      if (migrated.join() !== f.join()) saveFavorites(migrated);
      return migrated;
    }
  } catch {}
  return ["XAUUSD", "BTCUSD", "ETHUSD", "SOLUSD"];
}
function saveFavorites(f) { safeSet(LS.favorites, JSON.stringify(f)); }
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
    const ch = q && fin(q.changePct) != null
      ? `<span class="fc ${q.changePct >= 0 ? "pos" : "neg"}">${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(2)}%</span>` : "";
    return `<button class="fav-chip ${f === pair ? "active" : ""}" data-pair="${esc(f)}">${esc(f)}<span class="fp">${price}</span>${ch}</button>`;
  }).join("") || `<span class="muted small">Tap ☆ to add favorites</span>`;
}
$("#fav-toggle").addEventListener("click", () => {
  const pair = selectedPair(); if (!pair || !PAIR_RE.test(pair)) return;
  let f = favorites();
  f = f.includes(pair) ? f.filter((x) => x !== pair) : [...f, pair];
  saveFavorites(f); renderFavorites(); refreshQuotes();
});
$("#fav-chips").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-pair]"); if (!chip) return;
  switchPair(chip.dataset.pair);
});
function syncPairBtn() {
  const btn = $("#pair-btn-label");
  if (btn) btn.textContent = selectedPair() || "Pair";
}
function switchPair(pair) {
  if (!PAIR_RE.test(pair || "")) return;
  viewOffset = 0;
  signal = { verdict: "NO TRADE", pair, entry: null, R: null, side: null, style: selectedStyle, reasons: [], why: "Loading…", strength: 0, zones: [], extraLines: [] };
  renderSignal(signal, "loading");
  const sel = $("#pair");
  if ([...sel.options].some((o) => o.value === pair)) {
    sel.value = pair; $("#custom-pair").classList.add("hidden");
  } else {
    sel.value = "__custom"; $("#custom-pair").value = pair;
    $("#custom-pair").classList.remove("hidden");
  }
  syncPairBtn(); renderFavorites(); loadAll();
}
async function quoteFor(pair) {
  const { candles } = await fetchCandles(pair, "1h", { count: 160, maxAge: 300000 });
  const last = candles[candles.length - 1];
  const prev = candles[Math.max(0, candles.length - 25)];
  priceMap[pair] = last.c;
  return { price: last.c, changePct: prev && prev.c ? ((last.c - prev.c) / prev.c) * 100 : null };
}
let quotesGen = 0, quotesAt = 0;
async function refreshQuotes() {
  if (!unlocked) return;
  /* Favorites get price/change from the Top-10 scan + 5s allMids poll.
     Fetching 1h candles per favorite here burned Hyperliquid weight
     (candleSnapshot ~20+/call, budget 1,200/min/IP) and starved the chart.
     Only open positions still fetch, at most once a minute, cache-shared. */
  if (Date.now() - quotesAt < 60000) { renderFavorites(); renderPositions(true); return; }
  quotesAt = Date.now();
  const gen = ++quotesGen, sess = sessionGen;
  const pairs = Object.keys(openPositions());
  await Promise.all(pairs.map(async (pair) => {
    if (BLOCKED.has(pair)) return;
    try { const q = await quoteFor(pair); if (gen === quotesGen && sess === sessionGen) favQuotes[pair] = q; } catch { /* keep last quote */ }
  }));
  if (!unlocked || gen !== quotesGen) return;
  renderFavorites(); renderPositions(true); checkOutcomes();
}

/* ---------- Journal + open sent positions + PnL ---------- */
const SIDES = new Set(["LONG", "SHORT", "CLOSE"]);
function cleanJournalEntry(e) {
  if (!e || typeof e !== "object" || !PAIR_RE.test(e.pair || "") || !SIDES.has(e.side)) return null;
  const lv = e.levels && [e.levels.sl, e.levels.tp1].every((x) => fin(x) > 0)
    ? { sl: +e.levels.sl, tp1: +e.levels.tp1, tp2: fin(e.levels.tp2) > 0 ? +e.levels.tp2 : null, R: fin(e.levels.R) } : null;
  const t = fin(e.t, 0);
  return { id: typeof e.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(e.id) ? e.id : null,
    t: t > 0 && t < 4102444800000 ? t : 0, pair: e.pair, side: e.side,
    leverage: e.side === "CLOSE" ? 0 : Math.max(0, Math.min(1, fin(e.leverage, 0))),
    entry: fin(e.entry) > 0 && fin(e.entry) < 1e12 ? +e.entry : null,
    mode: e.mode === "AUTO" ? "AUTO" : "MANUAL",
    status: Math.max(0, Math.min(599, Math.floor(fin(e.status, 0)))),
    style: STYLE_IDS.includes(e.style) ? e.style : null, levels: lv };
}
function journal() {
  try {
    const j = JSON.parse(localStorage.getItem(LS.journal) || "[]");
    return Array.isArray(j) ? j.slice(-1000).map(cleanJournalEntry).filter(Boolean) : [];
  } catch { return []; }
}
function recordJournal(entry) {
  if (!entry.id) entry.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const j = journal(); j.push(entry);
  /* keep last 200 plus any still-open entry, so an open position never vanishes */
  const openIds = new Set(Object.values(derivePositions(j, outcomes())).map((e) => e.id));
  const kept = j.filter((e, i) => i >= j.length - 200 || openIds.has(e.id));
  if (!safeSet(LS.journal, JSON.stringify(kept)))
    msg("#positions-message", "⚠ Journal could not be saved (storage full?) — check IQ before sending more.", "error");
}
/* Open positions derived from successful (HTTP ok) journal sends only.
   LONG/SHORT opens (flip replaces), CLOSE closes that pair. */
function derivePositions(entries, outs) {
  const closedIds = new Set((outs || []).filter((o) => o.closeSent || o.manual).map((o) => o.journalId));
  const open = {};
  for (const e of entries) {
    if (!(e.status >= 200 && e.status < 300)) continue;
    if (e.id && closedIds.has(e.id)) { if (open[e.pair] && open[e.pair].id === e.id) delete open[e.pair]; continue; }
    if (e.side === "CLOSE") delete open[e.pair];
    else if (e.side === "LONG" || e.side === "SHORT") open[e.pair] = e;
  }
  return open;
}
function openPositions() { return derivePositions(journal(), outcomes()); }
/* PnL: % of account = direction * price move % * leverage. $ on editable account balance. */
function pnl(entry, live) {
  if (!entry || !(fin(entry.entry) > 0) || !(fin(live) > 0) || !(fin(entry.leverage) >= 0)) return null;
  const dir = entry.side === "LONG" ? 1 : -1;
  const pct = dir * ((live - entry.entry) / entry.entry) * entry.leverage * 100;
  return { pct, usd: usdFromPct(pct) };
}
function renderPositions(light = false) {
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
        ? `<span class="${p.pct >= 0 ? "pos" : "neg"}">${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(2)}%<span class="sub">${p.usd >= 0 ? "+" : "−"}$${Math.abs(p.usd).toFixed(2)} est.</span></span>`
        : `<span class="muted">—</span>`;
      return `<div class="pos-row">
        <span class="pair">${esc(pair)}<span class="sub">${esc(e.mode)}${e.style ? " · " + styleLabel(e.style) : ""} · ${new Date(e.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></span>
        <span><span class="side-badge ${esc(e.side.toLowerCase())}">${esc(e.side)}</span></span>
        <span class="hide-m">${Number(e.leverage).toFixed(2)}x</span>
        <span class="hide-m">${e.entry ? fmt(e.entry) : "—"}<span class="sub">${e.levels ? `SL ${fmt(e.levels.sl)} · TP ${fmt(e.levels.tp1)}` : "entry ref · no levels"}</span></span>
        <span>${live ? fmt(live) : "—"}<span class="sub">live</span></span>
        <span class="pnl">${pnlHtml}</span>
        <button class="close-btn" data-close="${esc(pair)}">Close</button>
      </div>`;
    }).join("");
  }
  updateCountBadges(pairs.length, journal().length);
  const j = [...journal()].reverse().slice(0, 30);
  $("#journal").innerHTML = j.length ? j.map((e) => `<div class="j-row">
      <span class="pair">${esc(e.pair)}<span class="sub">${new Date(e.t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span></span>
      <span><span class="side-badge ${esc(String(e.side).toLowerCase())}">${esc(e.side)}</span></span>
      <span class="hide-m">${e.side === "CLOSE" ? "0" : Number(e.leverage).toFixed(2)}x</span>
      <span class="hide-m">${e.entry ? fmt(e.entry) : "—"}</span>
      <span>${esc(e.mode)}<span class="sub">${e.style ? styleLabel(e.style) : ""}</span></span>
      <span class="${e.status >= 200 && e.status < 300 ? "pos" : "neg"}">${e.status || "error"}</span>
    </div>`).join("")
    : `<div class="empty">Nothing sent yet.</div>`;
  renderHitNotices();
  if (!light) { renderStats(); renderCalendar(); drawPnlGraph(); renderAnalytics(); renderRankings(); }
}
$("#positions").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-close]"); if (!btn) return;
  const pair = btn.dataset.close;
  askConfirmAction(`Close ${pair}?`, { pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
    async () => { await sendPayload({ pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
      { mode: "MANUAL", msgSel: "#positions-message", entry: priceMap[pair] || null, outcomeFor: openPositions()[pair] || null }); });
});
$("#close-all").addEventListener("click", () => {
  const pairs = Object.keys(openPositions());
  if (pairs.length <= 1) return;
  askConfirmAction(`Close all ${pairs.length} signals? AUTO will turn off.`, null, async () => {
    mode = "MANUAL"; renderMode();
    let okN = 0; const failed = [];
    for (const pair of pairs) {
      if (!unlocked) break;
      const r = await sendPayload({ pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
        { mode: "MANUAL", msgSel: "#positions-message", entry: priceMap[pair] || null, outcomeFor: openPositions()[pair] || null });
      if (r.ok) okN++; else failed.push(pair);
    }
    msg("#positions-message", failed.length
      ? `Closed ${okN}/${pairs.length} — failed: ${failed.join(", ")}. Verify in IQ and retry.`
      : `Close sent for all ${okN} signals — accepted, not filled. Verify in IQ.`,
      failed.length ? "error" : "success");
  });
});
$("#clear-journal").addEventListener("click", () => {
  localStorage.removeItem(LS.journal); localStorage.removeItem(LS.outcomes);
  renderPositions();
  msg("#positions-message", "Journal + results cleared here. IQ positions are not affected.");
});

/* ---------- Manual / Auto mode ---------- */
function renderMode() {
  $("#mode-manual").classList.toggle("active", mode === "MANUAL");
  $("#mode-auto").classList.toggle("active", mode === "AUTO");
  $("#mode-manual").setAttribute("aria-pressed", String(mode === "MANUAL"));
  $("#mode-auto").setAttribute("aria-pressed", String(mode === "AUTO"));
  $("#auto-badge").classList.toggle("hidden", mode !== "AUTO");
}
/* Visible feedback for every mode tap: the banner message sits far below
   the header on mobile, so a blocked AUTO tap looked like a dead button.
   Toast (fixed, always on screen) + scroll/highlight the blocking section. */
function flashSection(sel) {
  const el = $(sel); if (!el) return;
  const panel = el.closest("[data-collapse]");
  if (panel && panel.classList.contains("collapsed")) setSectionOpen(panel, true, { persist: true });
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("flash-highlight"); void el.offsetWidth;
  el.classList.add("flash-highlight");
  setTimeout(() => el.classList.remove("flash-highlight"), 2600);
}
function openAutoDialog() {
  const d = $("#auto-dialog");
  try {
    if (d.open) return;
    if (typeof d.showModal === "function") { d.showModal(); return; }
    throw new Error("no showModal");
  } catch {
    /* Older mobile browsers without <dialog>: in-page fallback overlay. */
    d.classList.add("dialog-fallback"); d.setAttribute("open", "");
  }
}
function closeAutoDialog() {
  const d = $("#auto-dialog");
  d.classList.remove("dialog-fallback"); d.removeAttribute("open");
  try { if (d.open) d.close(); } catch {}
}
$("#mode-manual").addEventListener("click", () => {
  const was = mode; mode = "MANUAL"; renderMode();
  toast(was === "AUTO" ? "AUTO off — MANUAL. Confirm before every send." : "MANUAL on — confirm before every send.");
});
$("#mode-auto").addEventListener("click", () => {
  if (mode === "AUTO") { toast("AUTO already on — scanning selected + favorite pairs."); return; }
  if (!validWebhook(webhook())) {
    const t = "Save your webhook URL first, then turn on AUTO.";
    msg("#banner-message", t, "error"); toast(t, "error"); flashSection("#webhook-url"); return;
  }
  if (!leverageAllowed(selectedLeverage)) {
    const t = `${selectedLeverage.toFixed(2)}x is above the IQ 0.25x cap — AUTO blocked. Pick 0.20x or lower.`;
    msg("#banner-message", t, "error"); toast(t, "error"); flashSection("#banner-lev-presets"); return;
  }
  openAutoDialog();
});
$("#auto-cancel").addEventListener("click", () => { closeAutoDialog(); toast("AUTO not turned on — still MANUAL."); });
$("#auto-confirm").addEventListener("click", () => {
  closeAutoDialog();
  mode = "AUTO"; renderMode();
  msg("#banner-message", "AUTO on — scanning selected + favorite pairs.", "success");
  toast("● AUTO ON — scanning selected + favorite pairs.", "success");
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
  const leverage = selectedLeverage;
  if (!leverageAllowed(leverage)) { msg("#banner-message", `AUTO blocked: ${leverage.toFixed(2)}x is above the IQ 0.25x cap.`, "error"); return; }
  await sendPayload(
    { pair: sig.pair, side: sig.side, leverage, target_leverage: sig.side === "LONG" ? leverage : -leverage },
    { mode: "AUTO", msgSel: "#banner-message", entry: sig.entry, levels: sig.levels || null, style: sig.style || selectedStyle });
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
      const book = styleNeedsBook(selectedStyle) ? await fetchOrderBook(pair, 60000) : null;
      await maybeAutoSend(computeSignal(pair, byTF, selectedStyle, book));
    } catch { /* feed unavailable: skip pair */ }
  }
}

/* ---------- Sending ---------- */
function manualPayload() {
  const pair = selectedPair();
  const side = document.querySelector('input[name="side"]:checked').value;
  if (side === "CLOSE") return { pair, side, leverage: 0, target_leverage: 0 };
  const leverage = selectedLeverage;
  return { pair, side, leverage, target_leverage: side === "LONG" ? leverage : -leverage };
}
function renderPreview() {
  $("#preview").textContent = JSON.stringify(manualPayload(), null, 2);
  const close = document.querySelector('input[name="side"]:checked').value === "CLOSE";
  const presets = $("#manual-lev-presets");
  if (presets) presets.classList.toggle("lev-disabled", close);
  const warn = $("#manual-lev-warning");
  if (warn) warn.classList.toggle("hidden", close || leverageAllowed(selectedLeverage));
}
/* Strict payload gate: the ONLY shape that can reach the webhook is
   {pair, side, leverage, target_leverage} rebuilt from validated fields —
   extra/injected fields in any caller object are dropped, never forwarded. */
function cleanPayload(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  if (typeof p.pair !== "string" || !PAIR_RE.test(p.pair) || BLOCKED.has(p.pair)) return null;
  if (!["LONG", "SHORT", "CLOSE"].includes(p.side)) return null;
  if (p.side === "CLOSE") return { pair: p.pair, side: "CLOSE", leverage: 0, target_leverage: 0 };
  const lev = Number(p.leverage);
  if (!Number.isFinite(lev) || !leverageAllowed(lev)) return null;
  const leverage = Math.round(lev * 10000) / 10000;
  return { pair: p.pair, side: p.side, leverage,
    target_leverage: p.side === "LONG" ? leverage : -leverage };
}
function validatePayload(p, msgSel) {
  if (!p || typeof p.pair !== "string" || !PAIR_RE.test(p.pair)) { msg(msgSel, "Pair must be 3–14 letters/numbers (e.g. XAUUSD).", "error"); return false; }
  if (BLOCKED.has(p.pair)) { msg(msgSel, `${p.pair} is data-only on IQ and cannot be sent.`, "error"); return false; }
  if (!["LONG", "SHORT", "CLOSE"].includes(p.side)) { msg(msgSel, "Side must be LONG, SHORT or CLOSE.", "error"); return false; }
  if (p.side !== "CLOSE" && !leverageAllowed(Number(p.leverage))) {
    msg(msgSel, "Leverage must be above 0 and at most the IQ 0.25x cap — send blocked.", "error"); return false;
  }
  if (!validWebhook(webhook())) { msg(msgSel, "Save your IQ https webhook URL first (below).", "error"); return false; }
  return true;
}
function askConfirm(p, msgSel) {
  if (!validatePayload(p, msgSel)) return;
  pendingPayload = p; pendingMsgSel = msgSel; pendingAction = null;
  $("#confirm-title").textContent = "Confirm signal";
  $("#confirm-preview").textContent = JSON.stringify(cleanPayload(p) || p, null, 2);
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
function levelsFor(p, entry) {
  if (p.side === "CLOSE" || !entry) return null;
  if (signal.pair === p.pair && signal.levels && signal.side === p.side) return signal.levels;
  if (signal.pair === p.pair && signal.R > 0) {
    const dir = p.side === "LONG" ? 1 : -1, R = signal.R;
    return { sl: entry - dir * R, tp1: entry + dir * 2 * R, tp2: entry + dir * 4 * R, R };
  }
  return null;
}
const sendsInFlight = new Set();   // one in-flight send per pair: AUTO dedupe cannot race
async function sendPayload(p, { mode: sendMode = "MANUAL", msgSel = "#send-message", entry = null, levels = undefined, outcomeFor = null, style = null } = {}) {
  if (!unlocked) return { ok: false, status: 0, locked: true };
  if (sendsInFlight.has(p.pair)) return { ok: false, status: 0, busy: true };
  sendsInFlight.add(p.pair);
  try { return await sendPayloadInner(p, { mode: sendMode, msgSel, entry, levels, outcomeFor, style }); }
  finally { sendsInFlight.delete(p.pair); }
}
async function sendPayloadInner(rawP, { mode: sendMode = "MANUAL", msgSel = "#send-message", entry = null, levels = undefined, outcomeFor = null, style = null } = {}) {
  if (!validatePayload(rawP, msgSel)) return { ok: false, status: 0 };
  const p = cleanPayload(rawP);
  if (!p) { msg(msgSel, "Signal blocked: invalid pair/side/leverage.", "error"); return { ok: false, status: 0 }; }
  const prevOpen = openPositions()[p.pair] || null;
  msg(msgSel, `${sendMode === "AUTO" ? "AUTO sending" : "Sending"} ${p.pair} ${p.side}…`);
  let status = 0, ok = false;
  try {
    const res = await fetch(validWebhook(webhook()), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cleanPayload(p)),
      signal: fetchTimeout(10000),
    });
    status = res.status; ok = res.ok;
    if (ok) msg(msgSel, `${sendMode} ${p.pair} ${p.side} accepted (HTTP ${status}) — not filled. Verify in IQ.`, "success");
    else msg(msgSel, `Webhook replied HTTP ${status} for ${p.pair} ${p.side}. Verify in IQ before retrying.`, "error");
  } catch {
    msg(msgSel, `Send result unknown for ${p.pair} ${p.side} (timeout/CORS/network). Verify in IQ — do not double-send blindly.`, "error");
  }
  const entryRef = entry ?? priceMap[p.pair] ?? null;
  recordJournal({ t: Date.now(), pair: p.pair, side: p.side, leverage: p.leverage,
    entry: entryRef, mode: sendMode, status,
    style: style || (outcomeFor && outcomeFor.style) || (signal.pair === p.pair && signal.style) || selectedStyle,
    levels: levels !== undefined ? levels : levelsFor(p, entryRef) });
  if (ok && p.side === "CLOSE" && outcomeFor) recordManualOutcome(outcomeFor, entryRef);
  if (ok && p.side !== "CLOSE" && prevOpen && prevOpen.side !== p.side) recordManualOutcome(prevOpen, entryRef);
  renderPositions();
  armRelock();
  return { ok, status };
}
$("#signal-form").addEventListener("submit", (e) => { e.preventDefault(); askConfirm(manualPayload(), "#send-message"); });
$("#banner-send").addEventListener("click", () => {
  if (!signal.side || signal.pair !== selectedPair()) { msg("#banner-message", "Signal is still loading for this pair — wait a moment.", "error"); return; }
  const leverage = selectedLeverage;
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
renderLeveragePresets();


/* ---------- Outcomes: SL/TP hits, win rate, form, calendar, PnL graph ---------- */
function outcomes() {
  try {
    const o = JSON.parse(localStorage.getItem(LS.outcomes) || "[]");
    if (!Array.isArray(o)) return [];
    /* % is source of truth; $ always recomputed on current account balance. */
    return o.slice(-1000).filter((x) => x && typeof x === "object" && !Array.isArray(x) &&
        PAIR_RE.test(x.pair || "") && ["W", "L", "B"].includes(x.result) &&
        fin(x.t) > 0 && fin(x.t) < 4102444800000)
      .map((x) => { const pct = outcomePct(x); return {
        id: typeof x.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x.id) ? x.id : null,
        journalId: typeof x.journalId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x.journalId) ? x.journalId : null,
        t: fin(x.t), pair: x.pair, result: x.result,
        side: x.side === "SHORT" ? "SHORT" : "LONG",
        hit: ["TP1", "TP2", "SL", "MANUAL"].includes(x.hit) ? x.hit : "MANUAL",
        style: STYLE_IDS.includes(x.style) ? x.style : null,
        leverage: Math.max(0, Math.min(1, fin(x.leverage, 0))),
        entry: fin(x.entry) > 0 ? +x.entry : null, exit: fin(x.exit) > 0 ? +x.exit : null,
        mode: x.mode === "AUTO" ? "AUTO" : "MANUAL",
        manual: x.manual === true, closeSent: x.closeSent === true,
        openT: fin(x.openT) > 0 && fin(x.openT) < fin(x.t) ? fin(x.openT) : null,
        pnlPct: pct, pnlUsd: usdFromPct(pct) }; });
  } catch { return []; }
}
function saveOutcomes(o) { safeSet(LS.outcomes, JSON.stringify(o.slice(-500))); }
function toast(text, kind = "") {
  const box = $("#toasts"); if (!box) return;
  const el = document.createElement("div");
  el.className = `toast ${["error","success","win","loss"].includes(kind) ? kind : ""}`; el.textContent = text;
  box.appendChild(el);
  setTimeout(() => el.remove(), 7000);
  if (navigator.vibrate) navigator.vibrate(kind === "win" ? [60, 40, 60] : 80);
}
/* Pure hit test. Exit ref capped at the level price. TP2 checked before TP1. */
function outcomeHit(pos, live) {
  if (!pos || !pos.levels || !live) return null;
  const { sl, tp1, tp2 } = pos.levels;
  if (pos.side === "LONG") {
    if (tp2 && live >= tp2) return { result: "W", hit: "TP2", exit: tp2 };
    if (live >= tp1) return { result: "W", hit: "TP1", exit: tp1 };
    if (live <= sl) return { result: "L", hit: "SL", exit: sl };
  } else if (pos.side === "SHORT") {
    if (tp2 && live <= tp2) return { result: "W", hit: "TP2", exit: tp2 };
    if (live <= tp1) return { result: "W", hit: "TP1", exit: tp1 };
    if (live >= sl) return { result: "L", hit: "SL", exit: sl };
  }
  return null;
}
function makeOutcome(pos, exit, result, hit, manual) {
  const p = pnl(pos, exit) || { pct: 0, usd: 0 };
  return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    journalId: pos.id || null, t: Date.now(), pair: pos.pair, side: pos.side,
    leverage: pos.leverage, entry: pos.entry, exit, result, hit,
    pnlPct: p.pct, pnlUsd: p.usd, balanceAtClose: accountBalance, mode: pos.mode || "MANUAL", style: pos.style || null, manual: Boolean(manual),
    closeSent: Boolean(manual), openT: pos.t || null };
}
function recordManualOutcome(pos, exit) {
  if (!pos || !exit || !pos.entry) return;
  if (outcomes().some((o) => o.journalId && o.journalId === pos.id)) return;
  const p = pnl(pos, exit);
  if (!p) return;
  const o = makeOutcome(pos, exit, p.pct > 0 ? "W" : p.pct < 0 ? "L" : "B", "MANUAL", true);
  saveOutcomes([...outcomes(), o]);
}
async function checkOutcomes() {
  if (!unlocked || checkingOutcomes) return;
  checkingOutcomes = true;
  try {
    for (const [pair, pos] of Object.entries(openPositions())) {
      const live = priceMap[pair];
      const hit = outcomeHit(pos, live);
      if (!hit) continue;
      if (outcomes().some((o) => o.journalId && o.journalId === pos.id)) continue;
      const o = makeOutcome(pos, hit.exit, hit.result, hit.hit, false);
      saveOutcomes([...outcomes(), o]);
      toast(`${pair} ${hit.hit} hit — ${hit.result === "W" ? "WIN" : "LOSS"} ${o.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(o.pnlUsd).toFixed(2)} est.`,
        hit.result === "W" ? "win" : "loss");
      if (mode === "AUTO" && webhook()) {
        const r = await sendPayload({ pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
          { mode: "AUTO", msgSel: "#positions-message", entry: live, style: pos.style || null });
        if (r.ok) markCloseSent(o.id);
      }
      renderPositions();
    }
  } finally { checkingOutcomes = false; }
}
function markCloseSent(id) {
  saveOutcomes(outcomes().map((o) => o.id === id ? { ...o, closeSent: true } : o));
}
function renderHitNotices() {
  const pending = outcomes().filter((o) => !o.manual && !o.closeSent);
  $("#hit-notices").innerHTML = pending.map((o) => `<div class="hit-notice">
    <span>${esc(o.pair)} ${esc(o.hit)} hit — ${o.result === "W" ? "WIN" : "LOSS"} (${o.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(o.pnlUsd).toFixed(2)} est.) Send Close?</span>
    <button class="close-btn" data-hit-close="${esc(o.id)}" data-pair="${esc(o.pair)}">Send Close</button>
    <button class="ghost small-btn" data-hit-dismiss="${esc(o.id)}">Dismiss</button>
  </div>`).join("");
}
$("#hit-notices").addEventListener("click", async (e) => {
  const closeBtn = e.target.closest("[data-hit-close]");
  const dismiss = e.target.closest("[data-hit-dismiss]");
  if (dismiss) { markCloseSent(dismiss.dataset.hitDismiss); renderPositions(); return; }
  if (!closeBtn) return;
  const pair = closeBtn.dataset.pair;
  const r = await sendPayload({ pair, side: "CLOSE", leverage: 0, target_leverage: 0 },
    { mode: "MANUAL", msgSel: "#positions-message", entry: priceMap[pair] || null,
      style: (outcomes().find((o) => o.id === closeBtn.dataset.hitClose) || {}).style || null });
  if (r.ok) markCloseSent(closeBtn.dataset.hitClose);
  renderPositions();
});
function computeStats(outs) {
  const wins = outs.filter((o) => o.result === "W").length;
  const losses = outs.filter((o) => o.result === "L").length;
  const netUsd = outs.reduce((a, o) => a + (o.pnlUsd || 0), 0);
  const netPct = outs.reduce((a, o) => a + (o.pnlPct || 0), 0);
  let streak = 0, streakType = "";
  for (let i = outs.length - 1; i >= 0; i--) {
    if (!streakType) { streakType = outs[i].result; streak = 1; }
    else if (outs[i].result === streakType) streak++;
    else break;
  }
  return { wins, losses, total: wins + losses,
    winRate: wins + losses ? (wins / (wins + losses)) * 100 : null,
    netUsd, netPct, streak, streakType,
    form: outs.slice(-20) };
}
function renderStats() {
  const st = computeStats(outcomes());
  const money = (v) => fin(v) == null ? "—" : `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
  $("#stats").innerHTML = `<div class="stats-row">
    <div class="stat"><b>Wins</b><span class="pos">${st.wins}</span></div>
    <div class="stat"><b>Losses</b><span class="neg">${st.losses}</span></div>
    <div class="stat"><b>Win rate</b><span>${st.winRate == null ? "—" : st.winRate.toFixed(0) + "%"}</span></div>
    <div class="stat"><b>Net profit</b><span class="${st.netUsd >= 0 ? "pos" : "neg"}">${money(st.netUsd)}</span></div>
    <div class="stat"><b>Net %</b><span class="${st.netPct >= 0 ? "pos" : "neg"}">${st.netPct >= 0 ? "+" : ""}${st.netPct.toFixed(2)}%</span></div>
    <div class="stat"><b>Streak</b><span>${st.streak ? st.streakType + st.streak : "—"}</span></div>
  </div>`;
  $("#form-strip").innerHTML = `<span class="fl">Form</span>` + (st.form.length
    ? st.form.map((o) => `<span class="chip-${esc(o.result.toLowerCase())}${o.manual ? " manual" : ""}" title="${esc(o.pair)} ${esc(o.hit)} ${money(o.pnlUsd)}">${esc(o.result)}</span>`).join("")
    : `<span class="muted small">No closed signals yet.</span>`);
}
function dayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function aggregateByDay(outs) {
  const map = {};
  for (const o of outs) {
    const k = dayKey(o.t);
    if (!map[k]) map[k] = { net: 0, w: 0, l: 0, items: [] };
    map[k].net += o.pnlUsd || 0;
    if (o.result === "W") map[k].w++; else if (o.result === "L") map[k].l++;
    map[k].items.push(o);
  }
  return map;
}
function renderCalendar() {
  const { y, m } = calCursor;
  $("#cal-title").textContent = new Date(y, m, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const agg = aggregateByDay(outcomes());
  const firstDow = new Date(y, m, 1).getDay();
  const days = new Date(y, m + 1, 0).getDate();
  const todayKey = dayKey(Date.now());
  let html = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => `<div class="cal-dow">${d}</div>`).join("");
  for (let i = 0; i < firstDow; i++) html += `<div class="cal-cell blank"></div>`;
  for (let d = 1; d <= days; d++) {
    const k = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const a = agg[k];
    const cls = a ? (a.net > 0 ? "win" : a.net < 0 ? "loss" : "") : "";
    html += `<button class="cal-cell ${cls} ${k === todayKey ? "today" : ""} ${k === calSelected ? "sel" : ""}" data-day="${k}">
      <span class="d">${d}</span>
      ${a ? `<span class="n">${a.net >= 0 ? "+" : "−"}$${Math.abs(a.net).toFixed(0)}</span><span class="wl">${a.w}W-${a.l}L</span>` : ""}
    </button>`;
  }
  $("#calendar").innerHTML = html;
  const sel = calSelected && agg[calSelected];
  $("#cal-day").innerHTML = calSelected
    ? (sel ? `<b>${esc(calSelected)}</b> · net ${sel.net >= 0 ? "+" : "−"}$${Math.abs(sel.net).toFixed(2)} est.<br>` +
        sel.items.map((o) => `${o.result === "W" ? "🟢" : o.result === "L" ? "🔴" : "⚪"} ${esc(o.pair)} ${esc(o.side)} ${esc(o.hit)} ${o.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(o.pnlUsd).toFixed(2)}`).join("<br>")
      : `<b>${esc(calSelected)}</b> · no closed signals.`)
    : "Tap a day for its signals.";
}
function calNav(d) {
  const now = new Date(), idx = calCursor.y * 12 + calCursor.m + d;
  const lo = (now.getFullYear() - 10) * 12, hi = (now.getFullYear() + 2) * 12 + 11;
  const c = Math.max(lo, Math.min(hi, idx));
  calCursor = { y: Math.floor(c / 12), m: c % 12 }; calSelected = null; renderCalendar();
}
$("#cal-prev").addEventListener("click", () => calNav(-1));
$("#cal-next").addEventListener("click", () => calNav(1));
$("#calendar").addEventListener("click", (e) => {
  const cell = e.target.closest("[data-day]"); if (!cell) return;
  calSelected = cell.dataset.day; renderCalendar();
});
/* PnL graph: cumulative equity curve or daily bars */
function cumulativeSeries(outs) {
  let cum = 0;
  return [...outs].sort((a, b) => a.t - b.t).map((o) => {
    cum += o.pnlUsd || 0;
    return { t: o.t, pair: o.pair, result: o.result, trade: o.pnlUsd || 0, cum };
  });
}
function dailySeries(outs) {
  const agg = aggregateByDay(outs);
  return Object.keys(agg).sort().map((k) => ({ day: k, net: agg[k].net, w: agg[k].w, l: agg[k].l }));
}
document.querySelectorAll("[data-graph]").forEach((b) => b.addEventListener("click", () => { graphMode = b.dataset.graph; drawPnlGraph(); }));
function drawPnlGraph() {
  document.querySelectorAll("[data-graph]").forEach((b) => b.classList.toggle("active", b.dataset.graph === graphMode));
  const canvas = $("#pnl-chart"), wrap = canvas.parentElement;
  const outs = outcomes();
  $("#pnl-empty").classList.toggle("hidden", outs.length > 0);
  const _net = outs.reduce((a, o) => a + (o.pnlUsd || 0), 0);
  const _peak = Math.max(0, ...cumulativeSeries(outs).map((p) => p.cum));
  const _dd = _peak - _net;
  const head = $("#growth-head");
  if (head) {
    const hv = graphMode === "growth" ? `${_net >= 0 ? "+" : "−"}${Math.abs(_net / accountBalance * 100).toFixed(2)}%`
      : graphMode === "balance" ? `$${(accountBalance + _net).toFixed(2)}`
      : graphMode === "drawdown" ? `−${(_dd / accountBalance * 100).toFixed(2)}%`
      : `${_net >= 0 ? "+" : "−"}$${Math.abs(_net).toFixed(2)}`;
    head.textContent = outs.length ? hv : "—";
    head.className = "growth-head " + (graphMode === "drawdown" ? (_dd > 0 ? "neg" : "pos") : _net >= 0 ? "pos" : "neg");
  }
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) return;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d"); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  graphPoints = [];
  if (!outs.length) return;
  const axisW = 52, padT = 12, padB = 20;
  const plotW = W - axisW, plotH = H - padT - padB;
  ctx.font = "11px system-ui"; ctx.textBaseline = "middle";
  if (graphMode === "daily") {
    const days = dailySeries(outs);
    const max = Math.max(1, ...days.map((d) => Math.abs(d.net)));
    const zeroY = padT + plotH / 2;
    ctx.strokeStyle = "rgba(139,150,169,.35)"; ctx.beginPath(); ctx.moveTo(0, zeroY); ctx.lineTo(plotW, zeroY); ctx.stroke();
    const bw = Math.max(3, (plotW / days.length) * 0.6);
    days.forEach((d, i) => {
      const cx = ((i + 0.5) / days.length) * plotW;
      const h = (Math.abs(d.net) / max) * (plotH / 2 - 4);
      ctx.fillStyle = d.net >= 0 ? "#16c784" : "#f6465d";
      ctx.fillRect(cx - bw / 2, d.net >= 0 ? zeroY - h : zeroY, bw, Math.max(2, h));
      graphPoints.push({ x: cx, y: d.net >= 0 ? zeroY - h : zeroY + h,
        label: `${d.day} · ${d.w}W-${d.l}L · ${d.net >= 0 ? "+" : "−"}$${Math.abs(d.net).toFixed(2)}` });
    });
    ctx.fillStyle = "#8b96a9";
    ctx.fillText(`+$${max.toFixed(0)}`, plotW + 5, padT + 6);
    ctx.fillText(`−$${max.toFixed(0)}`, plotW + 5, padT + plotH - 6);
    return;
  }
  const rawPts = cumulativeSeries(outs);
  let peak = 0;
  const pts = rawPts.map((pt) => {
    peak = Math.max(peak, pt.cum);
    const v = graphMode === "growth" ? pt.cum / accountBalance * 100
      : graphMode === "balance" ? accountBalance + pt.cum
      : graphMode === "drawdown" ? -(peak - pt.cum) / accountBalance * 100
      : pt.cum; // profit
    return { ...pt, v };
  });
  const baseVal = graphMode === "balance" ? accountBalance : 0;
  const vals = [baseVal, ...pts.map((p) => p.v)];
  let hi = Math.max(...vals), lo = Math.min(...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.12; hi += pad; lo -= pad;
  const x = (i) => pts.length === 1 ? plotW / 2 : (i / (pts.length - 1)) * (plotW - 16) + 8;
  const y = (v) => padT + ((hi - v) / (hi - lo)) * plotH;
  /* zero line */
  ctx.strokeStyle = "rgba(139,150,169,.4)"; ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(0, y(baseVal)); ctx.lineTo(plotW, y(baseVal)); ctx.stroke(); ctx.setLineDash([]);
  const axisFmt = (v) => graphMode === "growth" || graphMode === "drawdown" ? `${v >= 0 ? "+" : ""}${v.toFixed(1)}%` : `$${v.toFixed(0)}`;
  ctx.fillStyle = "#8b96a9"; ctx.fillText(axisFmt(baseVal), plotW + 5, y(baseVal));
  ctx.fillText(axisFmt(hi), plotW + 5, padT + 6);
  ctx.fillText(axisFmt(lo), plotW + 5, padT + plotH - 6);
  /* area + line, colored by final sign segments simply: green above, red below via two passes */
  const last = pts[pts.length - 1].cum;
  /* smooth area curve like reference */
  const smoothPath = () => {
    ctx.beginPath();
    pts.forEach((p, i) => {
      if (i === 0) ctx.moveTo(x(i), y(p.v));
      else { const mx = (x(i - 1) + x(i)) / 2; ctx.quadraticCurveTo(x(i - 1), y(pts[i - 1].v), mx, (y(pts[i - 1].v) + y(p.v)) / 2); }
    });
    ctx.lineTo(x(pts.length - 1), y(pts[pts.length - 1].v));
  };
  smoothPath();
  ctx.lineTo(x(pts.length - 1), y(baseVal)); ctx.lineTo(x(0), y(baseVal)); ctx.closePath();
  ctx.fillStyle = last >= 0 ? "rgba(22,199,132,.20)" : "rgba(246,70,93,.20)"; ctx.fill();
  smoothPath();
  ctx.strokeStyle = last >= 0 ? "#16c784" : "#f6465d"; ctx.lineWidth = 2.4; ctx.stroke(); ctx.lineWidth = 1;
  pts.forEach((p, i) => {
    ctx.fillStyle = p.result === "W" ? "#16c784" : "#f6465d";
    ctx.beginPath(); ctx.arc(x(i), y(p.v), 3.5, 0, Math.PI * 2); ctx.fill();
    graphPoints.push({ x: x(i), y: y(p.v),
      label: `${new Date(p.t).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })} ${p.pair} ${p.result} ${p.trade >= 0 ? "+" : "−"}$${Math.abs(p.trade).toFixed(2)} · cum ${p.cum >= 0 ? "+" : "−"}$${Math.abs(p.cum).toFixed(2)}` });
  });
}
function pnlTip(e) {
  const tip = $("#pnl-tip");
  if (!graphPoints.length) { tip.classList.add("hidden"); return; }
  const rect = e.target.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  let best = null, bd = 1e9;
  for (const p of graphPoints) { const d = Math.hypot(p.x - mx, p.y - my); if (d < bd) { bd = d; best = p; } }
  if (!best || bd > 60) { tip.classList.add("hidden"); return; }
  tip.textContent = best.label;
  tip.classList.remove("hidden");
  tip.style.left = Math.max(0, Math.min(best.x + 10, rect.width - tip.offsetWidth - 4)) + "px";
  tip.style.top = (best.y > rect.height - 56 ? Math.max(0, best.y - 40) : best.y + 14) + "px";
}
$("#pnl-chart").addEventListener("pointermove", pnlTip);
$("#pnl-chart").addEventListener("pointerdown", pnlTip);
$("#pnl-chart").addEventListener("pointerleave", () => $("#pnl-tip").classList.add("hidden"));

/* ---------- Live price poll (5s) + candle timer + session clock ---------- */
let pollBusy = false;
async function pollPrices() {
  if (!unlocked || pollBusy) return;
  if (feedSource !== "hyperliquid") return;   // 5s mids are Hyperliquid-only; candles refresh 30s
  pollBusy = true;
  const pairAtStart = selectedPair(), seqAtStart = loadSeq, sess = sessionGen;
  try {
    const mids = await fetchAllMids();
    if (!unlocked || sess !== sessionGen) return;
    const pairs = new Set([pairAtStart, ...favorites(), ...Object.keys(openPositions())]);
    let received = 0;
    for (const pair of pairs) {
      const feed = feedFor(pair);
      const v = feed ? fin(mids[feed.coin]) : null;
      if (v > 0) { priceMap[pair] = v; received++; }
    }
    if (received) lastPriceAt = Date.now();   // freshness only when prices actually arrived
    if (pairAtStart === selectedPair() && seqAtStart === loadSeq &&
        priceMap[pairAtStart] && chartCandles.length && hoverIdx < 0) {
      const last = chartCandles[chartCandles.length - 1];
      last.c = priceMap[pairAtStart];
      last.h = Math.max(last.h, last.c); last.l = Math.min(last.l, last.c);
      priceHeader(last, pairAtStart); drawChart();
    }
    renderFavorites(); renderPositions(true); checkOutcomes();
  } catch { /* keep last prices */ }
  finally { pollBusy = false; }
}
function tickClock() {
  if (!unlocked || document.hidden) return;
  const ms = TF_MS[chartTF];
  const lastT = chartCandles.length ? chartCandles[chartCandles.length - 1].t : null;
  let remain = lastT ? lastT + ms - Date.now() : ms - (Date.now() % ms);
  if (!(remain > 0) || remain > ms) remain = ms - (Date.now() % ms);
  const totalSec = Math.floor(remain / 1000);
  const h = Math.floor(totalSec / 3600), m = Math.floor((totalSec % 3600) / 60), sec = totalSec % 60;
  $("#candle-timer").textContent = `⏱${h ? h + ":" + String(m).padStart(2, "0") : m}:${String(sec).padStart(2, "0")}`;
  $("#updated-ago").textContent = lastPriceAt ? `${Math.max(0, Math.round((Date.now() - lastPriceAt) / 1000))}s ago` : "";
  renderSessionBar();
}


/* ---------- v4: sessions/clocks, chart levels, market ranking, analytics ---------- */
let showLevels = true;
let monthlyUnit = "pct", advView = "table", breakdownView = "table";
let rankCache = {}, analyticsSig = "";   // rankCache mirrors the Top 10 scan (see scanResults)
/* accountBalance (editable) is the $ base; see top of file. */
const money = (v) => fin(v) == null ? "—" : `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
const pctFmt = (v, d = 2) => v == null || !isFinite(v) ? "—" : `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}%`;

function clockIn(tz) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date());
}
/* Session windows in each city's local time, Mon-Fri. Returns open + mins to next change. */
function sessionState(tz, start, end, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  const day = get("weekday"), mins = (+get("hour") % 24) * 60 + (+get("minute"));
  const weekday = !["Sat", "Sun"].includes(day);
  const open = weekday && mins >= start && mins < end;
  let toChange = null;
  if (open) toChange = end - mins;
  else {
    const dayIdx = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[day];
    for (let add = 0; add < 8 && toChange == null; add++) {
      const d = (dayIdx + add) % 7;
      if (d > 4) continue;
      const cand = add * 1440 + start - mins;
      if (cand > 0) toChange = cand;
    }
  }
  return { open, toChange, mins, day };
}
function currentSession(now = new Date()) {
  const asia = sessionState("Asia/Tokyo", 9 * 60, 18 * 60, now);
  const lon = sessionState("Europe/London", 8 * 60, 16 * 60 + 30, now);
  const ny = sessionState("America/New_York", 9 * 60 + 30, 16 * 60, now);
  let name = "Off-hours";
  if (lon.open && ny.open) name = "London + New York overlap";
  else if (ny.open) name = "New York session";
  else if (lon.open) name = "London session";
  else if (asia.open) name = "Asia session";
  return { name, asia, lon, ny };
}
function fmtCountdown(mins) {
  if (mins == null) return "";
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
}
/* Clocks shown once each: local first (labelled by its city, e.g. Manila),
   then Manila/Dubai only when they differ from the local timezone. */
function clockList(localTz) {
  const city = (tz) => tz.split("/").pop().replace(/_/g, " ");
  const list = [{ label: city(localTz), tz: localTz }];
  for (const tz of ["Asia/Manila", "Asia/Dubai"]) {
    if (tz !== localTz) list.push({ label: city(tz), tz });
  }
  return list;
}
function renderSessionBar() {
  const bar = $("#session-now"); if (!bar) return;
  const s = currentSession();
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
  $("#clock-chips").innerHTML = clockList(localTz)
    .map((c) => `<span class="clock-chip">${esc(c.label)} <b>${clockIn(c.tz)}</b></span>`).join("");
  bar.textContent = s.name;
  const dot = (label, st) => `<span class="dot ${st.open ? "on" : ""}"></span>${label} ${st.open ? "open" : "closed"}${st.toChange != null ? ` · ${st.open ? "closes" : "opens"} ${fmtCountdown(st.toChange)}` : ""}`;
  $("#session-dots").innerHTML = dot("London", s.lon) + dot("New York", s.ny);
}

/* Chart Entry/SL/TP lines: open sent position first, else current Entry Signal. */
function levelLinesFor(pair) {
  const open = openPositions()[pair];
  const src = open && open.levels && open.entry
    ? { entry: open.entry, levels: open.levels, label: `Open ${open.side}` }
    : signal.pair === pair && signal.side && signal.levels
      ? { entry: signal.entry, levels: signal.levels, label: "Entry" }
      : null;
  if (!src) return [];
  const { sl, tp1, tp2 } = src.levels;
  return [
    { label: src.label, price: src.entry, color: "#d8b45a" },
    { label: "SL", price: sl, color: "#f6465d" },
    { label: "TP1", price: tp1, color: "#16c784" },
    ...(tp2 ? [{ label: "TP2", price: tp2, color: "#16c784", dash: [6, 4] }] : []),
  ].filter((L) => L.price > 0);
}
/* Style context on chart: POC/VAH/VAL lines, FVG / order-block / value-area
   bands. (Restored: the QA audit deleted this as "dead code" while drawChart
   still called it — every chart draw threw and loadAll reported a feed
   failure. That, plus the fin(null) crash in showApp, blanked the chart.) */
function styleOverlayFor(pair) {
  if (signal.pair !== pair) return { lines: [], zones: [] };
  return { lines: signal.extraLines || [], zones: signal.zones || [] };
}
$("#levels-toggle").addEventListener("click", () => {
  showLevels = !showLevels;
  const b = $("#levels-toggle");
  b.classList.toggle("active-toggle", showLevels);
  b.setAttribute("aria-pressed", String(showLevels));
  drawChart();
});

/* ---------- Market ranking: favorites + Top 10 most tradeable ----------
   On unlock/refresh we scan ALL 48 feed pairs (AUDUSD/USDCAD have no feed)
   with 1h candles only — an Initial-style proxy: EMA21/89 trend + price vs
   EMA21, ATR volatility gate, overextension guard, 24h move, relative volume.
   Honest label: open a pair for the full 15m/1h/4h signal in the selected
   style. Auto-rescan at most every 5 min; Refresh button rescans anytime.
   Concurrency-limited so the page never blocks; partial results render live. */
function scanPairs() { return ALL_PAIRS.filter((p) => !BLOCKED.has(p) && sourceHasPair(feedSource, p)); }
const SCAN_CONCURRENCY = 3, SCAN_RESCAN_MS = 5 * 60 * 1000;
let scanResults = {}, scanAt = 0, scanBusy = false, scanDone = 0, scanFailed = 0;

async function fetchAllMids() {
  const post = (body) => fetchWithTimeout("https://api.hyperliquid.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }, 8000).then((r) => r.ok ? r.json() : null).catch(() => null);
  const [main, xyz] = await Promise.all([post({ type: "allMids" }), post({ type: "allMids", dex: "xyz" })]);
  return { ...(main || {}), ...(xyz || {}) };
}
/* Run fn over items with at most `limit` in flight; one failure never stops the rest. */
async function mapPool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { await fn(items[i], i); } catch { /* fn handles its own errors; belt-and-braces */ }
    }
  });
  await Promise.all(workers);
}
/* Score one pair from its 1h candles (+ live mid price when available). Pure — harness-tested. */
function scoreScanPair(pair, candles, midPrice) {
  if (!candles || candles.length < 100) return null;
  const closes = candles.map((c) => c.c);
  const e21s = ema(closes, 21), e89s = ema(closes, 89);
  const i = closes.length - 1;
  const e21 = e21s[i], e89 = e89s[i];
  const price = midPrice > 0 ? midPrice : closes[i];
  if (!(price > 0) || e21 == null || e89 == null) return null;
  const atrs = atrSeries(candles);
  const atr = atrs[atrs.length - 1];
  if (!(atr > 0)) return null;
  const atrPct = (atr / price) * 100;
  const hist = atrs.slice(-60).filter((x) => x != null).map((x) => (x / price) * 100);
  const med = median(hist), volRatio = med ? atrPct / med : 1;
  const volOk = volRatio >= 0.4 && volRatio <= 1.8;
  const dir = e21 > e89 && price > e21 ? "up" : e21 < e89 && price < e21 ? "down" : "mixed";
  const emaDistAtr = Math.abs(e21 - e89) / atr;          // trend separation
  const extAtr = Math.abs(price - e21) / atr;            // chase distance
  const prev24 = candles[Math.max(0, i - 24)];
  const changePct = prev24 && prev24.c ? ((price - prev24.c) / prev24.c) * 100 : 0;
  const volSum = (a) => a.reduce((s, c) => s + (c.v || 0), 0);
  const vol24 = volSum(candles.slice(-24)), volPrev = volSum(candles.slice(-48, -24));
  const relVol = volPrev > 0 ? vol24 / volPrev : 1;
  /* strength 0–100: trend 50 · vol gate 15 · 24h momentum 15 · rel volume 10 · location 10 */
  let strength = 0;
  if (dir !== "mixed") strength += 30 + Math.min(20, emaDistAtr * 12);
  else if ((e21 > e89) === (price > e21)) strength += 12;   // half-aligned
  if (volOk) strength += 15 - Math.min(5, Math.abs(volRatio - 1) * 5);
  const alignedMove = dir === "up" ? changePct : dir === "down" ? -changePct : 0;
  strength += Math.max(-8, Math.min(15, alignedMove * 3));
  strength += Math.max(0, Math.min(10, (relVol - 0.7) * 9));
  strength += extAtr <= 1.5 ? 10 : extAtr <= 2.5 ? 5 : -10;
  strength = Math.max(0, Math.min(100, Math.round(strength)));
  let side = null, reason;
  if (dir === "mixed") reason = "1h EMA mixed";
  else if (!volOk) reason = `vol ${volRatio > 1.8 ? "too hot" : "too quiet"} ${volRatio.toFixed(1)}×`;
  else if (extAtr > 2.5) reason = `overextended ${extAtr.toFixed(1)}×ATR`;
  else {
    side = dir === "up" ? "LONG" : "SHORT";
    reason = `1h ${dir}trend · vol normal${relVol >= 1.3 ? " · vol rising" : ""}`;
  }
  return { pair, verdict: side ? (side === "LONG" ? "BUY" : "SELL") : "NO TRADE", side,
    strength, price, changePct, reason, dir, volRatio, relVol, extAtr, t: Date.now() };
}
function rankScore(r) {
  if (!r) return -1;
  return (r.side ? 10000 : 0) + (r.strength || 0) * 10 + Math.min(9, Math.abs(r.changePct || 0) * 2);
}
function topTradeable(results, n = 10) {
  return Object.values(results).filter(Boolean)
    .sort((a, b) => rankScore(b) - rankScore(a) || a.pair.localeCompare(b.pair)).slice(0, n);
}
async function rankMarkets(force = false) {
  if (!unlocked || scanBusy) return;
  if (!force && scanAt && Date.now() - scanAt < SCAN_RESCAN_MS) { renderRankings(); return; }
  /* Wait for chart/signal load: scan is background, chart is priority. */
  for (let i = 0; i < 40 && unlocked && loadInFlight; i++)
    await new Promise((r) => setTimeout(r, 500));
  if (!unlocked || scanBusy) return;
  scanBusy = true; scanDone = 0; scanFailed = 0;
  const sess = sessionGen;
  renderRankings();
  try {
    const mids = feedSource === "hyperliquid" ? await fetchAllMids().catch(() => ({})) : {};
    let lastRender = 0, rateLimited = 0;
    /* Paced chunks: 48 candleSnapshots at ~22 weight each = ~1,050 of the
       1,200 weight/min IP budget. Bursting them (old: 8 at once) 429'd the
       tail of the scan AND the chart/signal on the next refresh. Chunks of
       6 with a pause keep scan weight ~500/min, leaving room for chart,
       signal, order book and the 5s price poll. Results render per chunk. */
    const CHUNK = 6, PAUSE_MS = feedSource === "hyperliquid" ? 7000 : 1500;
    const pairs = scanPairs();
    for (let start = 0; start < pairs.length; start += CHUNK) {
      if (!unlocked || sess !== sessionGen) break;
      if (rateLimited >= 3) { scanDone = scanPairs().length; break; }  // stop feeding a 429
      const chunk = pairs.slice(start, start + CHUNK);
      await mapPool(chunk, SCAN_CONCURRENCY, async (pair) => {
        if (!unlocked || sess !== sessionGen) return;
        try {
          const { candles } = await fetchCandles(pair, "1h", { count: 160, maxAge: 300000 });
          const feed = FEEDS[pair];
          const mid = feedSource === "hyperliquid" && feed && mids[feed.coin] != null ? +mids[feed.coin] : null;
          const r = scoreScanPair(pair, candles, mid);
          if (!r) throw new Error("not enough data");
          scanResults[pair] = r;
          rankCache[pair] = r;
          priceMap[pair] = r.price;
          favQuotes[pair] = { price: r.price, changePct: r.changePct };
        } catch (e) {
          scanFailed++;
          if (/429/.test(feedErr(e))) rateLimited++;
        }
        scanDone++;
        const now = Date.now();
        if (unlocked && (scanDone === scanPairs().length || now - lastRender > 300)) {
          lastRender = now; renderRankings();
        }
      });
      renderRankings(); renderFavorites();
      if (start + CHUNK < pairs.length && unlocked && sess === sessionGen) {
        /* pause between chunks; also yield while a chart load is running */
        const until = Date.now() + PAUSE_MS;
        while (unlocked && sess === sessionGen && (Date.now() < until || loadInFlight))
          await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (unlocked && sess === sessionGen && rateLimited < 3) scanAt = Date.now();
    if (rateLimited >= 3) {
      const status = $("#scan-status");
      if (status) status.textContent = `Scan paused — ${sourceLabel(feedSource)} rate limit (429). Chart/signal prioritized; tap Refresh in ~1 min.`;
    }
  } finally {
    scanBusy = false;
    if (unlocked) { renderRankings(); renderFavorites(); }
  }
}
function rankRow(r, i) {
  const verdict = ["BUY", "SELL", "NO TRADE"].includes(r.verdict) ? r.verdict : "—";
  const strength = Math.max(0, Math.min(100, Math.round(fin(r.strength, 0))));
  const cls = verdict === "BUY" ? "buy" : verdict === "SELL" ? "sell" : "";
  const sub = r.reason ? `strength ${strength}% · ${String(r.reason).slice(0, 80)}` : `strength ${strength}%`;
  return `<button class="rank-row" data-rank-pair="${esc(r.pair)}" title="Open ${esc(r.pair)} — full 15m/1h/4h signal">
    <span class="rank-no">${i + 1}</span>
    <span class="rank-pair">${esc(r.pair)}<span class="sub">${esc(sub)}</span></span>
    <span class="rank-price">${r.price ? fmt(r.price) : "—"}<span class="sub ${r.changePct >= 0 ? "pos" : "neg"}">${fin(r.changePct) == null ? "" : `${r.changePct >= 0 ? "+" : ""}${Number(r.changePct).toFixed(2)}% 24h`}</span></span>
    <span class="verdict-chip ${cls}">${esc(verdict)}</span></button>`;
}
function renderRankings() {
  const favEl = $("#fav-rank"), topEl = $("#tradeable-rank");
  if (!favEl || !topEl) return;
  const favs = favorites().map((p) => rankCache[p] || { pair: p, verdict: "—", strength: 0,
    price: priceMap[p] || (favQuotes[p] && favQuotes[p].price) || null,
    changePct: favQuotes[p] ? favQuotes[p].changePct : null,
    reason: sourceHasPair(feedSource, p) ? "scanning…" : `not on ${sourceLabel(feedSource)}` });
  favEl.innerHTML = favs.length ? favs.map((r, i) => rankRow(r, i)).join("")
    : `<div class="empty">Tap ☆ on a pair to add favorites.</div>`;
  const ranked = topTradeable(scanResults, 10);
  topEl.innerHTML = ranked.length ? ranked.map(rankRow).join("")
    : `<div class="empty">${scanBusy ? `Scanning ${scanDone}/${scanPairs().length} pairs…` : "No scan yet — tap Refresh."}</div>`;
  const status = $("#scan-status");
  if (status) {
    const scanned = Object.keys(scanResults).length;
    status.textContent = scanBusy
      ? `Scanning… ${scanDone}/${scanPairs().length} pairs${scanFailed ? ` · ${scanFailed} failed` : ""}`
      : scanAt
        ? `Scanned ${new Date(scanAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · ${scanned}/${scanPairs().length} pairs${scanFailed ? ` · ${scanFailed} failed` : ""} · auto-rescan 5 min`
        : "Not scanned yet";
  }
  const sub = $("#scan-sub-text");
  if (sub) sub.textContent = `1h Initial scan · ${sourceLabel(feedSource)} · ${scanPairs().length} pairs — open a pair for the full 15m/1h/4h signal`;
  const note = $("#scan-style-note");
  if (note) note.textContent = selectedStyle !== "initial"
    ? ` · selected style (${styleLabel(selectedStyle)}) applies when you open a pair` : "";
  const btn = $("#scan-refresh");
  if (btn) { btn.disabled = scanBusy; btn.textContent = scanBusy ? "Scanning…" : "↻ Refresh"; }
}
document.addEventListener("click", (e) => {
  const row = e.target.closest("[data-rank-pair]");
  if (row) switchPair(row.dataset.rankPair);
});
$("#scan-refresh").addEventListener("click", () => rankMarkets(true));

/* ---------- Analytics (local journal outcomes only, est. on editable account) ---------- */
function sortedOutcomes(outs) { return [...outs].sort((a, b) => a.t - b.t); }
function analytics(outs, openPnlUsd = 0, base = accountBalance) {
  const o = sortedOutcomes(outs);
  const wins = o.filter((x) => x.result === "W"), losses = o.filter((x) => x.result === "L");
  const net = o.reduce((a, x) => a + (x.pnlUsd || 0), 0);
  const grossWin = wins.reduce((a, x) => a + Math.max(0, x.pnlUsd || 0), 0);
  const grossLoss = Math.abs(losses.reduce((a, x) => a + Math.min(0, x.pnlUsd || 0), 0));
  let cum = 0, peak = 0, maxDD = 0, highest = base;
  for (const x of o) {
    cum += x.pnlUsd || 0;
    peak = Math.max(peak, cum); maxDD = Math.max(maxDD, peak - cum);
    highest = Math.max(highest, base + cum);
  }
  const days = new Set(o.map((x) => dayKey(x.t))).size;
  const months = new Set(o.map((x) => dayKey(x.t).slice(0, 7))).size;
  const pnls = o.map((x) => x.pnlUsd || 0);
  const mean = pnls.length ? net / pnls.length : 0;
  const sd = pnls.length > 1 ? Math.sqrt(pnls.reduce((a, v) => a + (v - mean) ** 2, 0) / (pnls.length - 1)) : 0;
  const longs = o.filter((x) => x.side === "LONG"), shorts = o.filter((x) => x.side === "SHORT");
  const best = o.length ? o.reduce((a, x) => (x.pnlUsd > a.pnlUsd ? x : a)) : null;
  const worst = o.length ? o.reduce((a, x) => (x.pnlUsd < a.pnlUsd ? x : a)) : null;
  const durations = o.filter((x) => x.openT && x.t > x.openT).map((x) => (x.t - x.openT) / 60000);
  let maxWinStreak = 0, maxLossStreak = 0, curW = 0, curL = 0;
  for (const x of o) {
    if (x.result === "W") { curW++; curL = 0; } else if (x.result === "L") { curL++; curW = 0; } else { curW = 0; curL = 0; }
    maxWinStreak = Math.max(maxWinStreak, curW); maxLossStreak = Math.max(maxLossStreak, curL);
  }
  return {
    total: o.length, wins: wins.length, losses: losses.length,
    winRate: o.length ? (wins.length / o.length) * 100 : null,
    net, netPct: base ? net / base * 100 : 0, gainPct: base ? net / base * 100 : 0,
    avgDailyPct: days && base ? net / base * 100 / days : null,
    avgMonthlyPct: months && base ? net / base * 100 / months : null,
    drawdownUsd: maxDD, drawdownPct: base ? maxDD / base * 100 : 0,
    balance: base + net, equity: base + net + openPnlUsd, highest,
    avgWin: wins.length ? grossWin / wins.length : null,
    avgLoss: losses.length ? grossLoss / losses.length : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : null),
    expectancy: o.length ? mean : null, sd,
    sharpe: sd > 0 ? mean / sd : null,
    longs: { n: longs.length, w: longs.filter((x) => x.result === "W").length },
    shorts: { n: shorts.length, w: shorts.filter((x) => x.result === "W").length },
    best, worst,
    avgDurationMin: durations.length ? durations.reduce((a, v) => a + v, 0) / durations.length : null,
    maxWinStreak, maxLossStreak,
    lastChange: o.length ? o[o.length - 1].t : null,
  };
}
function monthlyReturns(outs) {
  const map = {};
  for (const o of outs) {
    const d = new Date(o.t), y = d.getFullYear(), m = d.getMonth();
    if (!map[y]) map[y] = Array.from({ length: 12 }, () => ({ usd: 0, n: 0 }));
    map[y][m].usd += o.pnlUsd || 0; map[y][m].n++;
  }
  return map;
}
function breakdownBySymbol(outs) {
  const map = {};
  for (const o of outs) {
    if (!map[o.pair]) map[o.pair] = { pair: o.pair, longN: 0, longUsd: 0, shortN: 0, shortUsd: 0, n: 0, usd: 0, w: 0, l: 0 };
    const r = map[o.pair];
    if (o.side === "LONG") { r.longN++; r.longUsd += o.pnlUsd || 0; }
    else { r.shortN++; r.shortUsd += o.pnlUsd || 0; }
    r.n++; r.usd += o.pnlUsd || 0;
    if (o.result === "W") r.w++; else r.l++;
  }
  return Object.values(map).sort((a, b) => b.usd - a.usd);
}
function smartInsights(outs, a) {
  if (outs.length < 5) {
    return [{ icon: "💡", text: `Insights unlock after <b>5 closed signals</b> — you have <b>${outs.length}</b>. Send signals and let them reach SL/TP or close them; patterns will appear here.` }];
  }
  const out = [];
  out.push({ icon: "📉", text: a.drawdownPct <= 1
    ? `Very low drawdown of <b>${a.drawdownPct.toFixed(2)}%</b> indicates disciplined risk control.`
    : a.drawdownPct <= 4
      ? `Max drawdown <b>${a.drawdownPct.toFixed(2)}%</b> — controlled, keep position size steady.`
      : `Drawdown reached <b>${a.drawdownPct.toFixed(2)}%</b> — consider smaller leverage until the curve recovers.` });
  const lw = a.longs.n ? (a.longs.w / a.longs.n) * 100 : null;
  const sw = a.shorts.n ? (a.shorts.w / a.shorts.n) * 100 : null;
  if (lw != null && sw != null) {
    out.push({ icon: "⚖️", text: Math.abs(lw - sw) <= 10
      ? `Both long (<b>${lw.toFixed(1)}%</b>) and short (<b>${sw.toFixed(1)}%</b>) positions win at a similar rate — well-balanced approach.`
      : `${lw > sw ? "Longs" : "Shorts"} are stronger (<b>${Math.max(lw, sw).toFixed(1)}%</b> vs <b>${Math.min(lw, sw).toFixed(1)}%</b>) — lean into what works, be pickier on the other side.` });
  }
  out.push({ icon: "🏅", text: a.total >= 100
    ? `Reached <b>${a.total} closed trades</b> — solid statistical significance.`
    : a.total >= 30
      ? `<b>${a.total} closed trades</b> — patterns are starting to mean something; 100+ is stronger evidence.`
      : `Only <b>${a.total} closed trades</b> so far — treat win rate as early signal, not proof.` });
  out.push({ icon: "⭐", text: `Win rate of <b>${a.winRate.toFixed(1)}%</b> with ${a.total} trades${a.winRate >= 50 ? " — consistency is key to success." : " — entries need to be more selective."}` });
  if (a.profitFactor != null && isFinite(a.profitFactor)) {
    out.push({ icon: a.profitFactor >= 1.2 ? "✅" : "⛔", text: a.profitFactor >= 1.2
      ? `Profit factor <b>${a.profitFactor.toFixed(2)}</b> — wins are outpacing losses.`
      : `Profit factor below 1.2 (<b>${a.profitFactor.toFixed(2)}</b>) — losses are eating into profits. Reassess strategy.` });
  }
  const bd = breakdownBySymbol(outs);
  if (bd.length > 1) {
    out.push({ icon: "🎯", text: `Best pair <b>${esc(bd[0].pair)}</b> (${money(bd[0].usd)} est.) · weakest <b>${esc(bd[bd.length - 1].pair)}</b> (${money(bd[bd.length - 1].usd)} est.).` });
  }
  const byHour = {};
  for (const o of outs) { const h = new Date(o.t).getHours(); byHour[h] = (byHour[h] || 0) + (o.pnlUsd || 0); }
  const hours = Object.entries(byHour).sort((x, y) => y[1] - x[1]);
  if (hours.length > 2) {
    out.push({ icon: "🕐", text: `Best closing hour <b>${String(hours[0][0]).padStart(2, "0")}:00</b> (${money(hours[0][1])} est.) · weakest <b>${String(hours[hours.length - 1][0]).padStart(2, "0")}:00</b> (${money(hours[hours.length - 1][1])} est.) local time.` });
  }
  const st = computeStats(outs);
  if (st.streak >= 3) {
    out.push({ icon: st.streakType === "W" ? "🔥" : "🧊", text: st.streakType === "W"
      ? `On a <b>${st.streak}-win streak</b> — stay disciplined, do not size up mid-streak.`
      : `<b>${st.streak} losses in a row</b> — consider pausing Auto and reviewing before the next signal.` });
  }
  if (a.expectancy != null) {
    out.push({ icon: "🧮", text: `Expectancy <b>${money(a.expectancy)}</b> per trade (est. on ${fmtAccount()} account)${a.expectancy > 0 ? " — positive edge so far." : " — negative; the setup or exits need work."}` });
  }
  return out;
}
function openPnlTotal() {
  let total = 0;
  for (const [pair, pos] of Object.entries(openPositions())) {
    const p = pnl(pos, priceMap[pair]);
    if (p) total += p.usd;
  }
  return total;
}
function kv(label, value, cls = "") {
  return `<div class="kv-row"><span>${esc(label)}</span><b class="${esc(cls)}">${esc(value)}</b></div>`;
}
function miniBars(rows) {
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.value)));
  return `<div class="mini-bars">` + rows.map((r) => `
    <div class="mini-bar"><span>${esc(r.label)}</span>
      <span class="track"><span class="fill ${r.value < 0 ? "neg-fill" : ""}" style="display:block;width:${Math.max(2, Math.abs(r.value) / max * 100)}%"></span></span>
      <span class="val ${r.value >= 0 ? "pos" : "neg"}">${money(r.value)}</span></div>`).join("") + `</div>`;
}
function renderAnalytics() {
  const acct = $("#account-stats"); if (!acct) return;
  const outs = outcomes();
  const sig = accountBalance + ":" + outs.length + ":" + (outs.length ? outs[outs.length - 1].id : "") + ":" + Math.round(openPnlTotal()) + ":" + monthlyUnit + advView + breakdownView;
  if (sig === analyticsSig) return;
  analyticsSig = sig;
  const a = analytics(outs, openPnlTotal());
  const cls = (v) => v == null ? "" : v >= 0 ? "pos" : "neg";
  acct.innerHTML =
    kv("Gain", pctFmt(a.gainPct), cls(a.gainPct)) +
    kv("Avg daily %", pctFmt(a.avgDailyPct), cls(a.avgDailyPct)) +
    kv("Avg monthly %", pctFmt(a.avgMonthlyPct), cls(a.avgMonthlyPct)) +
    kv("Drawdown", `${a.drawdownPct.toFixed(2)}%`, a.drawdownPct > 0 ? "neg" : "pos") +
    kv("Balance est.", `$${a.balance.toFixed(2)}`) +
    kv("Equity est.", `$${a.equity.toFixed(2)}`) +
    kv("Highest $", `$${a.highest.toFixed(2)}`) +
    kv("Profit", money(a.net), cls(a.net)) +
    kv("Trades", String(a.total)) +
    kv("Last change", a.lastChange ? new Date(a.lastChange).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
  /* Monthly returns */
  const months = monthlyReturns(outs);
  const years = Object.keys(months).sort();
  const cell = (c) => !c || !c.n ? `<td class="muted">–</td>`
    : `<td class="${c.usd >= 0 ? "pos" : "neg"}">${monthlyUnit === "pct" ? pctFmt(c.usd / accountBalance * 100, 2) : money(c.usd)}</td>`;
  $("#monthly-returns").innerHTML = years.length
    ? `<table class="stats-table"><thead><tr><th>Year</th>${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].map((m) => `<th>${m}</th>`).join("")}<th>Total</th></tr></thead><tbody>` +
      years.map((y) => {
        const tot = months[y].reduce((acc, c) => acc + c.usd, 0);
        return `<tr><td>${y}</td>${months[y].map(cell).join("")}<td class="${tot >= 0 ? "pos" : "neg"}">${monthlyUnit === "pct" ? pctFmt(tot / accountBalance * 100) : money(tot)}</td></tr>`;
      }).join("") +
      `<tr class="total"><td>Total</td><td colspan="12"></td><td class="${a.net >= 0 ? "pos" : "neg"}">${monthlyUnit === "pct" ? pctFmt(a.net / accountBalance * 100) : money(a.net)}</td></tr></tbody></table>`
    : `<div class="empty">No closed signals yet.</div>`;
  /* Advanced */
  const adv = $("#advanced-stats");
  if (advView === "table") {
    const left =
      kv("Total trades", String(a.total)) +
      kv("Win rate", a.winRate == null ? "—" : a.winRate.toFixed(1) + "%") +
      kv("Avg win", a.avgWin == null ? "—" : money(a.avgWin), "pos") +
      kv("Avg loss", a.avgLoss == null ? "—" : "−$" + a.avgLoss.toFixed(2), "neg") +
      kv("Longs won", a.longs.n ? `(${a.longs.w}/${a.longs.n}) ${Math.round(a.longs.w / a.longs.n * 100)}%` : "—") +
      kv("Shorts won", a.shorts.n ? `(${a.shorts.w}/${a.shorts.n}) ${Math.round(a.shorts.w / a.shorts.n * 100)}%` : "—") +
      kv("Best trade", a.best ? `${a.best.pair} ${money(a.best.pnlUsd)}` : "—", "pos") +
      kv("Worst trade", a.worst ? `${a.worst.pair} ${money(a.worst.pnlUsd)}` : "—", "neg") +
      kv("Avg trade length", a.avgDurationMin == null ? "—" : a.avgDurationMin >= 60 ? `${(a.avgDurationMin / 60).toFixed(1)}h` : `${Math.round(a.avgDurationMin)} mins`);
    const right =
      kv("Profit factor", a.profitFactor == null ? "—" : isFinite(a.profitFactor) ? a.profitFactor.toFixed(2) : "∞", a.profitFactor >= 1.2 ? "pos" : "neg") +
      kv("Expectancy / trade", a.expectancy == null ? "—" : money(a.expectancy), cls(a.expectancy)) +
      kv("Std deviation", a.total > 1 ? `$${a.sd.toFixed(2)}` : "—") +
      kv("Sharpe (per-trade, approx)", a.sharpe == null ? "—" : a.sharpe.toFixed(2), cls(a.sharpe)) +
      kv("Max win streak", String(a.maxWinStreak)) +
      kv("Max loss streak", String(a.maxLossStreak)) +
      kv("Drawdown $", money(-a.drawdownUsd), a.drawdownUsd ? "neg" : "pos");
    adv.innerHTML = `<div class="adv-cols"><div>${left}</div><div>${right}</div></div>`;
  } else if (advView === "weekday") {
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const rows = names.map((label, i) => ({ label, value: outs.filter((o) => new Date(o.t).getDay() === i).reduce((acc, o) => acc + (o.pnlUsd || 0), 0) }));
    adv.innerHTML = miniBars(rows);
  } else if (advView === "hourly") {
    const buckets = [[0, 6], [6, 12], [12, 18], [18, 24]].map(([from, to]) => ({
      label: `${String(from).padStart(2, "0")}–${String(to).padStart(2, "0")}h`,
      value: outs.filter((o) => { const h = new Date(o.t).getHours(); return h >= from && h < to; }).reduce((acc, o) => acc + (o.pnlUsd || 0), 0),
    }));
    adv.innerHTML = miniBars(buckets);
  } else {
    const withDur = outs.filter((o) => o.openT && o.t > o.openT);
    const buckets = [["<15m", 0, 15], ["15–60m", 15, 60], ["1–4h", 60, 240], ["4h+", 240, Infinity]].map(([label, from, to]) => ({
      label, value: withDur.filter((o) => { const m = (o.t - o.openT) / 60000; return m >= from && m < to; }).reduce((acc, o) => acc + (o.pnlUsd || 0), 0),
    }));
    adv.innerHTML = withDur.length ? miniBars(buckets) : `<div class="empty">Duration data builds from new signals.</div>`;
  }
  /* Breakdown */
  const bd = breakdownBySymbol(outs);
  const bdEl = $("#breakdown");
  if (breakdownView === "chart") {
    bdEl.innerHTML = bd.length ? `<div class="symbol-bars">` + miniBars(bd.map((r) => ({ label: r.pair, value: r.usd }))) + `</div>`
      : `<div class="empty">No closed signals yet.</div>`;
  } else {
    bdEl.innerHTML = bd.length
      ? `<table class="stats-table"><thead><tr><th>Symbol</th><th>Long trades</th><th>Long profit</th><th>Short trades</th><th>Short profit</th><th>Total</th><th>Profit</th><th>Won %</th><th>Lost %</th></tr></thead><tbody>` +
        bd.map((r) => `<tr><td>${esc(r.pair)}</td><td>${r.longN}</td><td class="${r.longUsd >= 0 ? "pos" : "neg"}">${money(r.longUsd)}</td>
          <td>${r.shortN}</td><td class="${r.shortUsd >= 0 ? "pos" : "neg"}">${money(r.shortUsd)}</td>
          <td>${r.n}</td><td class="${r.usd >= 0 ? "pos" : "neg"}">${money(r.usd)}</td>
          <td class="pos">${r.w} (${Math.round(r.w / r.n * 100)}%)</td><td class="neg">${r.l} (${Math.round(r.l / r.n * 100)}%)</td></tr>`).join("") +
        `</tbody></table>`
      : `<div class="empty">No closed signals yet.</div>`;
  }
  /* Insights */
  $("#smart-insights").innerHTML = smartInsights(outs, a)
    .map((i) => `<div class="insight"><span class="ic">${i.icon}</span><span>${i.text}</span></div>`).join("");
}
$("#monthly-pct").addEventListener("click", () => { monthlyUnit = "pct"; analyticsSig = ""; renderAnalytics();
  $("#monthly-pct").classList.add("active"); $("#monthly-usd").classList.remove("active"); });
$("#monthly-usd").addEventListener("click", () => { monthlyUnit = "usd"; analyticsSig = ""; renderAnalytics();
  $("#monthly-usd").classList.add("active"); $("#monthly-pct").classList.remove("active"); });
document.querySelectorAll("[data-adv]").forEach((b) => b.addEventListener("click", () => {
  advView = b.dataset.adv; analyticsSig = "";
  document.querySelectorAll("[data-adv]").forEach((x) => x.classList.toggle("active", x === b));
  renderAnalytics();
}));
$("#breakdown-table-btn").addEventListener("click", () => { breakdownView = "table"; analyticsSig = ""; renderAnalytics();
  $("#breakdown-table-btn").classList.add("active"); $("#breakdown-chart-btn").classList.remove("active"); });
$("#breakdown-chart-btn").addEventListener("click", () => { breakdownView = "chart"; analyticsSig = ""; renderAnalytics();
  $("#breakdown-chart-btn").classList.add("active"); $("#breakdown-table-btn").classList.remove("active"); });


document.addEventListener("click", (e) => {
  const chipBtn = e.target.closest("#style-chips [data-style], #style-mini [data-style]");
  if (chipBtn) setSignalStyle(chipBtn.dataset.style);
});

document.querySelectorAll("[data-balance-form]").forEach((form) => {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const input = form.querySelector(".account-balance-input");
    const msgs = document.querySelectorAll(".balance-msg");
    if (setAccountBalance(input.value)) {
      msgs.forEach((m) => { m.textContent = `Saved — $ estimates now on ${fmtAccount()} account.`; m.className = "message balance-msg success"; });
    } else {
      msgs.forEach((m) => { m.textContent = "Enter a balance above $0."; m.className = "message balance-msg error"; });
      input.focus();
    }
  });
});
renderAccountBalance();


/* ---------- Collapsible sections (accordion) + Results & Growth tabs ---------- */
/* Default open unless listed false. User choices persist in localStorage.
   Default hidden: manual, open signals, sent signals.
   Analytics, webhook and settings are visible by default.
   Entry Signal + chart are never collapsible. Collapsing stops nothing:
   timers/scans keep running, canvases redraw on expand. */
const SECTION_DEFAULTS = {
  "results-growth": true, "calendar": true, "favorites": true, "tradeable": true,
  "open-signals": false, "sent-signals": false, "analytics": true,
  "manual": false, "webhook": true, "settings": true,
};
function resolveSectionOpen(id, stored) {
  if (stored && typeof stored[id] === "boolean") return stored[id];
  return SECTION_DEFAULTS[id] !== false;
}
function loadSectionState() {
  try { const s = JSON.parse(localStorage.getItem(LS.sections) || "null");
    if (!s || typeof s !== "object" || Array.isArray(s)) return {};
    const out = {};
    for (const id of Object.keys(SECTION_DEFAULTS)) if (typeof s[id] === "boolean") out[id] = s[id];
    return out;
  } catch { return {}; }
}
/* One-time migration (2026-12-22): user wants Analytics/Webhook/Settings
   visible — drop any previously persisted collapsed choice for those three
   once; future toggles are respected again. */
function migrateSectionDefaults(stored) {
  try {
    if (localStorage.getItem(LS.sectionsV2)) return stored;
    const next = { ...stored };
    delete next.analytics; delete next.webhook; delete next.settings;
    safeSet(LS.sections, JSON.stringify(next));
    safeSet(LS.sectionsV2, "1");
    return next;
  } catch { return stored; }
}
function saveSectionState(id, open) {
  const s = loadSectionState(); s[id] = open;
  try { safeSet(LS.sections, JSON.stringify(s)); } catch {}
}
function updateCountBadges(openCount, sentCount) {
  const ob = $("#open-badge"), sb = $("#sent-badge");
  if (ob) { ob.textContent = String(openCount); ob.classList.toggle("hidden", !openCount); }
  if (sb) { sb.textContent = String(sentCount); sb.classList.toggle("hidden", !sentCount); }
}
function setSectionOpen(el, open, opts = {}) {
  const id = el.dataset.collapse;
  const startH = opts.animate ? el.offsetHeight : 0;
  el.classList.toggle("collapsed", !open);
  const chev = el.querySelector(":scope > .collapse-head .collapse-chev");
  if (chev) chev.setAttribute("aria-expanded", String(open));
  if (opts.persist) saveSectionState(id, open);
  if (opts.animate && el.animate && startH) {
    const endH = el.offsetHeight;
    if (endH && endH !== startH && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.animate([{ height: startH + "px" }, { height: endH + "px" }],
        { duration: 260, easing: "ease" });
    }
  }
  if (open) requestAnimationFrame(() => { drawPnlGraph(); drawChart(); });
}
function initCollapsibles() {
  const stored = migrateSectionDefaults(loadSectionState());
  document.querySelectorAll("[data-collapse]").forEach((el) => {
    const id = el.dataset.collapse;
    let head = el.querySelector(":scope > .panel-head, :scope > .analytics-head");
    if (!head) {
      const h2 = el.querySelector(":scope > h2");
      if (!h2) return;
      head = document.createElement("div"); head.className = "panel-head";
      el.insertBefore(head, h2); head.appendChild(h2);
    }
    head.classList.add("collapse-head");
    const body = document.createElement("div");
    body.className = "collapse-body"; body.id = "collapse-body-" + id;
    [...el.children].forEach((child) => { if (child !== head) body.appendChild(child); });
    el.appendChild(body);
    const chev = document.createElement("button");
    chev.type = "button"; chev.className = "collapse-chev"; chev.textContent = "▾";
    chev.setAttribute("aria-controls", body.id);
    const title = (head.querySelector("h2") || {}).textContent || id;
    chev.setAttribute("aria-label", "Show/hide " + title.trim());
    head.appendChild(chev);
    head.addEventListener("click", (e) => {
      const interactive = e.target.closest("button, input, select, textarea, a, label, details");
      if (interactive && interactive !== chev) return; // controls in header keep working
      setSectionOpen(el, el.classList.contains("collapsed"), { persist: true, animate: true });
    });
    setSectionOpen(el, resolveSectionOpen(id, stored), {});
  });
}
/* Results & Growth combined panel tabs */
let rgTab = localStorage.getItem(LS.rgTab) === "growth" ? "growth" : "results";
function setRgTab(name, persist = true) {
  rgTab = name === "growth" ? "growth" : "results";
  if (persist) { try { safeSet(LS.rgTab, rgTab); } catch {} }
  const r = $("#rg-results"), g = $("#rg-growth");
  if (r) r.classList.toggle("hidden", rgTab !== "results");
  if (g) g.classList.toggle("hidden", rgTab !== "growth");
  document.querySelectorAll("[data-rg-tab]").forEach((b) => {
    const on = b.dataset.rgTab === rgTab;
    b.classList.toggle("active", on); b.setAttribute("aria-selected", String(on));
  });
  if (rgTab === "growth") requestAnimationFrame(() => drawPnlGraph());
}
document.querySelectorAll("[data-rg-tab]").forEach((b) =>
  b.addEventListener("click", () => setRgTab(b.dataset.rgTab)));
initCollapsibles();
setRgTab(rgTab, false);

/* Initial state: PIN gate only */
renderStyleBar();
renderPinGate();

/* ---------- Firebase login + owner approval gate ----------
   Google sign-in first; new users land as "pending" in Firestore and the
   terminal stays hidden until the owner approves them in the admin panel.
   Approved users then use the PIN gate. Plaintext webhook/PIN never sync;
   opt-in encrypted vault ciphertext lives at users/{uid}/private/vault. */
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyASVQ5coG-ajqcBN1sit0lxFb9CetS8gzs",
  authDomain: "iq-terminal.firebaseapp.com",
  projectId: "iq-terminal",
  storageBucket: "iq-terminal.firebasestorage.app",
  messagingSenderId: "478440936248",
  appId: "1:478440936248:web:b76eed49f656c85734a7cd",
};
const OWNER_EMAIL = "vkimny@gmail.com";
const FIREBASE_SDK = "12.6.0";
/* Google Identity Services web client (public ID). GIS returns an ID token
   on this origin, exchanged via signInWithCredential — this bypasses the
   Firebase authDomain iframe/redirect handler, which fails with
   auth/internal-error on github.io under cross-site cookie partitioning.
   Requires https://xaugorithm.github.io in the OAuth client's Authorized
   JavaScript origins (Google Cloud Console). */
const GOOGLE_CLIENT_ID = "478440936248-6o60nlk2hn93jrd248or8vilifl6nr2l.apps.googleusercontent.com";
let authApproved = false, authUser = null, authProfile = null, fb = null;
let unsubProfile = null, unsubAdmin = null, cloudReady = false;
let signInBusy = false, gisLoadPromise = null, gisInitialized = false;

function isOwnerEmail(email) { return String(email || "").toLowerCase() === OWNER_EMAIL; }
/* Profile photos: Google avatar host only — never an arbitrary URL from a
   (possibly poisoned) Firestore doc into an <img src>. */
function validPhotoUrl(u) {
  try { const url = new URL(String(u || ""));
    return url.protocol === "https:" && /(^|\.)googleusercontent\.com$/.test(url.hostname)
      && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
const cleanText = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max);
/* Pure gate state machine (harness-tested):
   signed-out | pending | approved | rejected | owner */
function gateState(user, profile) {
  if (!user) return "signed-out";
  if (isOwnerEmail(user.email)) return "owner";
  const st = profile && profile.status;
  if (st === "approved") return "approved";
  if (st === "rejected") return "rejected";
  return "pending";
}
/* State sync payload: whitelisted keys only — webhook/PIN can never leak in.
   Every value is sanitized both ways: a poisoned cloud doc (or tampered
   localStorage) cannot inject markup, payload fields or junk types. */
function sanitizeSyncValue(name, v) {
  if (typeof v !== "string" || v.length > 600000) return null;
  try {
    if (name === "journal") {
      const j = JSON.parse(v);
      return Array.isArray(j) ? JSON.stringify(j.slice(-1000).map(cleanJournalEntry).filter(Boolean)) : null;
    }
    if (name === "outcomes") {
      const o = JSON.parse(v);
      if (!Array.isArray(o)) return null;
      /* reuse outcomes() whitelist by round-tripping through a temp key is
         avoided; filter/rebuild here with the same rules */
      return JSON.stringify(o.slice(-1000).filter((x) => x && typeof x === "object" && !Array.isArray(x) &&
        PAIR_RE.test(x.pair || "") && ["W", "L", "B"].includes(x.result) && fin(x.t) > 0)
        .map((x) => ({ id: typeof x.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x.id) ? x.id : null,
          journalId: typeof x.journalId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x.journalId) ? x.journalId : null,
          t: fin(x.t), pair: x.pair, result: x.result,
          side: x.side === "SHORT" ? "SHORT" : "LONG",
          hit: ["TP1", "TP2", "SL", "MANUAL"].includes(x.hit) ? x.hit : "MANUAL",
          style: STYLE_IDS.includes(x.style) ? x.style : null,
          leverage: Math.max(0, Math.min(1, fin(x.leverage, 0))),
          entry: fin(x.entry) > 0 ? +x.entry : null, exit: fin(x.exit) > 0 ? +x.exit : null,
          pnlPct: outcomePct(x), mode: x.mode === "AUTO" ? "AUTO" : "MANUAL",
          manual: x.manual === true, closeSent: x.closeSent === true,
          openT: fin(x.openT) > 0 && fin(x.openT) < fin(x.t) ? fin(x.openT) : null })));
    }
    if (name === "favorites") {
      const f = JSON.parse(v);
      return Array.isArray(f) ? JSON.stringify([...new Set(f.filter((x) =>
        typeof x === "string" && PAIR_RE.test(x) && !BLOCKED.has(x)))].slice(0, 50)) : null;
    }
    if (name === "style") return STYLE_IDS.includes(v) ? v : null;
    if (name === "accountBalance") { const n = validBalance(v); return n ? String(n) : null; }
    if (name === "sections") {
      const s2 = JSON.parse(v);
      if (!s2 || typeof s2 !== "object" || Array.isArray(s2)) return null;
      const out = {};
      for (const id of Object.keys(SECTION_DEFAULTS)) if (typeof s2[id] === "boolean") out[id] = s2[id];
      return JSON.stringify(out);
    }
    if (name === "rgTab") return ["results", "growth"].includes(v) ? v : null;
    if (name === "feedSource") return FEED_SOURCES.some((x) => x.id === v) ? v : null;
  } catch { return null; }
  return null;
}
function syncPayloadFromStorage(get) {
  const data = {};
  for (const name of SYNC_KEYS) {
    const v = sanitizeSyncValue(name, get(LS[name]));
    if (v != null) data[name] = v;
  }
  const at = Number(get(LS.syncUpdatedAt));
  return { data, updatedAt: Number.isFinite(at) && at > 0 && at < 4102444800000 ? at : 0 };
}
function authShow(state) {
  for (const id of ["#auth-loading", "#auth-login", "#auth-waiting", "#auth-rejected"])
    $(id).classList.toggle("hidden", id !== "#auth-" + state);
  $("#auth-gate").classList.remove("hidden");
  $("#pin-gate").classList.add("hidden");
  $("#app").classList.add("hidden");
}
function authMsg(text, kind = "") { msg("#auth-message", text, kind); }
function renderUserChip() {
  const chip = $("#user-chip");
  if (!authUser) { chip.classList.add("hidden"); return; }
  chip.classList.remove("hidden");
  $("#user-name").textContent = authUser.displayName || authUser.email || "";
  const av = $("#user-avatar");
  const photo = validPhotoUrl(authUser.photoURL);
  if (photo) { av.src = photo; av.classList.remove("hidden"); }
  else { av.removeAttribute("src"); av.classList.add("hidden"); }
}
async function enterApproved() {
  authApproved = true;
  renderUserChip();
  $("#admin-panel").classList.toggle("hidden", gateState(authUser, authProfile) !== "owner");
  if (gateState(authUser, authProfile) === "owner") startAdminListener();
  await Promise.all([cloudLoadOrUpload(), loadVault()]);
  if (!authApproved) return;   // revoked while loading
  if (!unlocked) {   // approved -> existing local PIN gate
    $("#auth-gate").classList.add("hidden");
    $("#pin-gate").classList.remove("hidden");
    renderPinGate();
    setTimeout(() => $("#pin").focus(), 50);
  }
}
function leaveApproved(state) {
  const wasApproved = authApproved;
  authApproved = false; cloudReady = false;
  clearVaultMemory(); clearVaultCache(); vaultStale = false;
  clearTimeout(syncTimer);
  if (unsubAdmin) { unsubAdmin(); unsubAdmin = null; }
  $("#admin-panel").classList.add("hidden");
  $("#admin-users").innerHTML = "";           // no user list left in DOM
  priceMap = {}; favQuotes = {};              // drop account-linked quotes
  if (unlocked || wasApproved) lock();       // lock() shows auth gate when not approved
  if (state === "waiting" || state === "rejected") {
    const who = `${authUser?.displayName || ""} ${authUser?.email ? "(" + authUser.email + ")" : ""}`.trim();
    $("#auth-" + state + "-who").textContent = who;
  }
  authShow(state);
  renderUserChip();
}
async function ensureProfile(user) {
  const ref = fb.doc(fb.db, "users", user.uid);
  const snap = await fb.getDoc(ref);
  const base = { email: cleanText(user.email, 200), name: cleanText(user.displayName, 200), photo: validPhotoUrl(user.photoURL), lastSeen: Date.now() };
  if (!snap.exists()) {
    const owner = isOwnerEmail(user.email);
    await fb.setDoc(ref, { ...base, status: owner ? "approved" : "pending",
      role: owner ? "owner" : "user", createdAt: Date.now() });
  } else {
    await fb.updateDoc(ref, base).catch(() => {});   // profile refresh; status untouched
  }
  return ref;
}
function startAdminListener() {
  if (unsubAdmin || !fb) return;
  unsubAdmin = fb.onSnapshot(fb.collection(fb.db, "users"), (snap) => {
    const order = { pending: 0, approved: 1, rejected: 2 };
    const users = snap.docs.map((d) => ({ uid: d.id, ...d.data() }))
      .sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3) || (a.createdAt || 0) - (b.createdAt || 0));
    $("#admin-users").innerHTML = users.length ? users.map((u) => {
      const status = ["pending", "approved", "rejected"].includes(u.status) ? u.status : "pending";
      const photo = validPhotoUrl(u.photo);
      const uid = /^[A-Za-z0-9_-]{1,128}$/.test(u.uid || "") ? u.uid : "";
      return `
      <div class="admin-row">
        ${photo ? `<img src="${esc(photo)}" alt="" width="34" height="34" referrerpolicy="no-referrer">` : ""}
        <div class="admin-who"><b>${esc(cleanText(u.name, 200) || "—")}${isOwnerEmail(u.email) ? " 👑" : ""}</b><span>${esc(cleanText(u.email, 200))}</span></div>
        <span class="status-chip ${status}">${status}</span>
        <span class="admin-actions">
          ${uid && status !== "approved" ? `<button type="button" class="primary small-btn" data-admin="approved" data-uid="${esc(uid)}">Approve</button>` : ""}
          ${uid && status === "pending" ? `<button type="button" class="danger small-btn" data-admin="rejected" data-uid="${esc(uid)}">Reject</button>` : ""}
          ${uid && status === "approved" && !isOwnerEmail(u.email) ? `<button type="button" class="ghost small-btn" data-admin="rejected" data-uid="${esc(uid)}">Revoke</button>` : ""}
        </span>
      </div>`; }).join("") : `<div class="empty">No users yet.</div>`;
    $("#admin-users").querySelectorAll("[data-admin]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!["approved", "rejected"].includes(b.dataset.admin) ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(b.dataset.uid || "")) return;
        b.disabled = true;
        try {
          await fb.updateDoc(fb.doc(fb.db, "users", b.dataset.uid),
            { status: b.dataset.admin, decidedAt: Date.now(), decidedBy: authUser.email });
          msg("#admin-message", "Updated.", "success");
        } catch (e) { msg("#admin-message", "Update failed: " + (e.code || e.message), "error"); b.disabled = false; }
      }));
  }, (e) => msg("#admin-message", "User list failed: " + (e.code || e.message) + " — check Firestore rules are deployed.", "error"));
}
/* ----- Cloud sync: users/{uid}/private/state (approved only) ----- */
function scheduleCloudSync() {
  if (!cloudReady || !authApproved || !fb || !authUser) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(uploadCloudState, 1500);
}
async function uploadCloudState() {
  if (!cloudReady || !authApproved || !fb || !authUser) return;
  try {
    const payload = syncPayloadFromStorage((k) => localStorage.getItem(k));
    await fb.setDoc(fb.doc(fb.db, "users", authUser.uid, "private", "state"),
      { ...payload, updatedAt: payload.updatedAt || Date.now() });
  } catch { /* sync best-effort; never log account data */ }
}
async function cloudLoadOrUpload() {
  if (!fb || !authUser) return;
  try {
    const snap = await fb.getDoc(fb.doc(fb.db, "users", authUser.uid, "private", "state"));
    const localAt = Number(localStorage.getItem(LS.syncUpdatedAt)) || 0;
    if (snap.exists() && (snap.data().updatedAt || 0) > localAt && snap.data().data) {
      applyingCloud = true;
      for (const name of SYNC_KEYS) {
        const v = sanitizeSyncValue(name, snap.data().data[name]);
        if (v != null) { try { localStorage.setItem(LS[name], v); } catch {} }
      }
      try { localStorage.setItem(LS.syncUpdatedAt, String(snap.data().updatedAt)); } catch {}
      applyingCloud = false;
      accountBalance = loadAccountBalance();
      selectedStyle = STYLE_IDS.includes(localStorage.getItem(LS.style)) ? localStorage.getItem(LS.style) : selectedStyle;
      feedSource = loadFeedSource();
      renderAccountBalance(); renderStyleBar(); renderFeedSources(); renderFavorites(); renderPositions();
      const stored = loadSectionState();
      document.querySelectorAll("[data-collapse]").forEach((el) =>
        setSectionOpen(el, resolveSectionOpen(el.dataset.collapse, stored), {}));
      setRgTab(localStorage.getItem(LS.rgTab) === "growth" ? "growth" : "results", false);
    }
    cloudReady = true;
    if (!snap.exists() || localAt > (snap.data()?.updatedAt || 0)) uploadCloudState();
  } catch (e) {
    cloudReady = true;   // sync is best-effort; never block the terminal
    /* sync best-effort; never log account data */
  }
}


/* ----- Encrypted vault: users/{uid}/private/vault (ciphertext only) ----- */
async function loadVault() {
  if (!fb || !authUser || !authApproved) return null;
  vaultUid = authUser.uid;
  try {
    const snap = await fb.getDoc(fb.doc(fb.db, "users", authUser.uid, "private", "vault"));
    if (!authApproved || !authUser || authUser.uid !== vaultUid) return null;
    if (snap.exists()) {
      const doc = validVaultDoc(snap.data());
      if (doc) { setVaultCache(doc); return doc; }
      clearVaultCache(); return null;      // malformed cloud doc: ignore it
    }
    clearVaultCache();                     // no cloud vault -> sync off
    return null;
  } catch {
    return vaultCache();                   // offline/rules: keep cached ciphertext
  }
}
async function uploadVaultDoc(doc) {
  if (!fb || !authUser || !authApproved) throw new Error("not signed in / approved");
  const clean = validVaultDoc(doc);
  if (!clean) throw new Error("invalid vault document");
  vaultUid = authUser.uid;
  await fb.setDoc(fb.doc(fb.db, "users", authUser.uid, "private", "vault"), clean);
  return clean;
}
async function deleteVaultDoc() {
  if (!fb || !authUser) return;
  await fb.deleteDoc(fb.doc(fb.db, "users", authUser.uid, "private", "vault"));
}

/* ----- Google Identity Services (GIS) sign-in ----- */
function loadGis() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (gisLoadPromise) return gisLoadPromise;
  gisLoadPromise = new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = "https://accounts.google.com/gsi/client";
    el.async = true; el.defer = true;
    el.onload = () => window.google?.accounts?.id
      ? resolve() : reject(new Error("Google sign-in library did not initialise"));
    el.onerror = () => { gisLoadPromise = null; reject(new Error("Could not load Google sign-in library (network/blocked)")); };
    document.head.appendChild(el);
  });
  return gisLoadPromise;
}
async function handleGoogleCredential(response) {
  if (signInBusy) return;
  const idToken = response?.credential;
  if (!idToken) { authMsg("Sign-in failed: Google returned no credential.", "error"); return; }
  if (!fb) { authMsg("Sign-in failed: Firebase not ready yet — tap Retry connection.", "error"); return; }
  signInBusy = true;
  authMsg("Signing in…");
  try {
    await fb.setPersistence(fb.auth, fb.browserLocalPersistence).catch(() => {});
    const credential = fb.GoogleAuthProvider.credential(idToken);
    await fb.signInWithCredential(fb.auth, credential);
    authMsg("");   // onAuthStateChanged takes over (approval gate / PIN)
  } catch (e) {
    authMsg("Sign-in failed: " + (e.code || "auth/error") +
      (e.message ? " — " + e.message : ""), "error");
  } finally { signInBusy = false; }
}
async function initGisButton() {
  const wrap = $("#google-signin");
  if (!wrap || !fb) return;
  try {
    await loadGis();
    if (!gisInitialized) {
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleGoogleCredential,
        auto_select: false,
        ux_mode: "popup",
      });
      gisInitialized = true;
    }
    const width = Math.max(240, Math.min(400, Math.floor(wrap.clientWidth) || 320));
    wrap.innerHTML = "";
    window.google.accounts.id.renderButton(wrap, {
      type: "standard", theme: "filled_black", size: "large",
      text: "signin_with", shape: "rectangular", logo_alignment: "left", width,
    });
  } catch (e) {
    wrap.innerHTML = "";
    authMsg("Google sign-in unavailable: " + (e.message || e) +
      ". If this says the origin is not allowed, add https://xaugorithm.github.io" +
      " to the OAuth client's Authorized JavaScript origins in Google Cloud Console.", "error");
    $("#auth-retry").classList.remove("hidden");
  }
}
async function initAuth() {
  authShow("loading"); authMsg(""); $("#auth-retry").classList.add("hidden");
  try {
    const [appMod, authMod, fsMod] = await Promise.all([
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK}/firebase-app.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK}/firebase-auth.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK}/firebase-firestore.js`),
    ]);
    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(FIREBASE_CONFIG);
    fb = { auth: authMod.getAuth(app), db: fsMod.getFirestore(app), ...authMod, ...fsMod };
    /* GIS credential sign-in (see GOOGLE_CLIENT_ID): no authDomain
       iframe/redirect. Local persistence keeps the Firebase session
       across page reloads. */
    await fb.setPersistence(fb.auth, fb.browserLocalPersistence).catch(() => {});
    fb.onAuthStateChanged(fb.auth, async (user) => {
      if (unsubProfile) { unsubProfile(); unsubProfile = null; }
      authUser = user; authProfile = null;
      vaultUid = user ? user.uid : null;
      if (!user) {
        leaveApproved("login");
        initGisButton();   // render official Google button in the login card
        return;
      }
      authShow("loading");
      try {
        const ref = await ensureProfile(user);
        unsubProfile = fb.onSnapshot(ref, (snap) => {
          authProfile = snap.exists() ? snap.data() : null;
          const st = gateState(authUser, authProfile);
          if (st === "approved" || st === "owner") { if (!authApproved) enterApproved(); else renderUserChip(); }
          else leaveApproved(st === "rejected" ? "rejected" : "waiting");
        }, (e) => {
          authShow("login");
          authMsg("Could not read your access status (" + (e.code || e.message) + "). Firestore rules may not be deployed yet.", "error");
          $("#auth-retry").classList.remove("hidden");
        });
      } catch (e) {
        authShow("login");
        authMsg("Sign-in worked but access check failed (" + (e.code || e.message) + "). Firestore rules may not be deployed yet.", "error");
        $("#auth-retry").classList.remove("hidden");
      }
    });
  } catch (e) {
    fb = null;
    authShow("login");
    authMsg("Could not load sign-in (network?). Check connection and retry — terminal stays locked.", "error");
    $("#auth-retry").classList.remove("hidden");
  }
}
document.querySelectorAll(".auth-signout").forEach((b) =>
  b.addEventListener("click", () => {
    clearVaultMemory(); clearVaultCache(); vaultStale = false;
    window.google?.accounts?.id?.disableAutoSelect?.();
    if (fb) fb.signOut(fb.auth);
  }));
$("#sign-out").addEventListener("click", async () => {
  clearVaultMemory(); clearVaultCache(); vaultStale = false;
  if (unlocked) lock();
  authApproved = false;
  window.google?.accounts?.id?.disableAutoSelect?.();
  if (fb) await fb.signOut(fb.auth).catch(() => {});
});
$("#auth-retry").addEventListener("click", initAuth);
let gisResizeTimer = null;
window.addEventListener("resize", () => {
  if (!fb || authUser || $("#auth-login").classList.contains("hidden")) return;
  clearTimeout(gisResizeTimer);
  gisResizeTimer = setTimeout(initGisButton, 250);
});
initAuth();
