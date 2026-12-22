const $ = (s) => document.querySelector(s);
const LS = { webhook: "sc_webhook", pinHash: "sc_pin_hash", pinSalt: "sc_pin_salt", fails: "sc_fails", cooldown: "sc_cooldown_until" };
const BLOCKED = new Set(["GBPUSD", "USDJPY"]);
let unlocked = false;
let relockTimer = null;

function selectedPair() {
  const v = $("#pair").value;
  return (v === "__custom" ? $("#custom-pair").value : v).trim().toUpperCase();
}
function selectedSide() { return document.querySelector('input[name="side"]:checked').value; }
function payload() {
  const pair = selectedPair(), side = selectedSide();
  if (side === "CLOSE") return { pair, side, leverage: 0, target_leverage: 0 };
  const leverage = Math.round(Number($("#leverage").value) * 100) / 100;
  return { pair, side, leverage, target_leverage: side === "LONG" ? leverage : -leverage };
}
function msg(sel, text, kind = "") { const e = $(sel); e.textContent = text; e.className = `message ${kind}`.trim(); }
function webhook() { return localStorage.getItem(LS.webhook) || ""; }

function renderPreview() {
  $("#preview").textContent = JSON.stringify(payload(), null, 2);
  const close = selectedSide() === "CLOSE";
  $("#leverage").disabled = close; $("#leverage-range").disabled = close;
  $("#custom-pair").classList.toggle("hidden", $("#pair").value !== "__custom");
  $("#review-send").disabled = !unlocked || !selectedPair() || !webhook();
}
function renderWebhook() {
  const set = Boolean(webhook());
  const b = $("#webhook-badge");
  b.textContent = set ? "Saved on this device" : "Not set";
  b.className = `badge ${set ? "ready" : ""}`;
  if (set) $("#webhook-url").value = "";
  $("#webhook-url").placeholder = set ? "Saved •••••••• (paste to replace)" : "https://…";
  renderPreview();
}
function cooldownUntil() { return Number(localStorage.getItem(LS.cooldown) || 0); }
function renderLock() {
  const b = $("#lock-badge");
  b.textContent = unlocked ? "Unlocked" : "Locked";
  b.className = `badge ${unlocked ? "unlocked" : "locked"}`;
  $("#unlock-form").classList.toggle("hidden", unlocked);
  $("#lock-now").classList.toggle("hidden", !unlocked);
  $("#change-pin-box").classList.toggle("hidden", !unlocked);
  const cd = cooldownUntil();
  if (!localStorage.getItem(LS.pinHash)) {
    msg("#lock-message", "First time on this device: type a PIN (4–12 digits) and tap Unlock to set it.");
  } else if (cd > Date.now()) {
    msg("#lock-message", `Cooldown active until ${new Date(cd).toLocaleString()}.`, "error");
  } else if (!unlocked) {
    const left = 3 - Number(localStorage.getItem(LS.fails) || 0);
    msg("#lock-message", `${left} PIN attempt(s) remaining before 24-hour cooldown.`);
  } else {
    msg("#lock-message", "Unlocked. Auto-relocks after 5 minutes without activity.", "success");
  }
  renderPreview();
}
function armRelock() {
  clearTimeout(relockTimer);
  if (unlocked) relockTimer = setTimeout(() => { unlocked = false; renderLock(); }, 5 * 60 * 1000);
}
async function hashPin(pin, salt) {
  const data = new TextEncoder().encode(`${salt}:${pin}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function setPin(pin) {
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(LS.pinSalt, salt);
  localStorage.setItem(LS.pinHash, await hashPin(pin, salt));
  localStorage.setItem(LS.fails, "0"); localStorage.removeItem(LS.cooldown);
}

$("#unlock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pin = $("#pin").value.trim(); $("#pin").value = "";
  if (!/^\d{4,12}$/.test(pin)) { msg("#lock-message", "PIN must be 4–12 digits.", "error"); return; }
  if (cooldownUntil() > Date.now()) { renderLock(); return; }
  if (!localStorage.getItem(LS.pinHash)) {
    await setPin(pin); unlocked = true; armRelock(); renderLock();
    msg("#lock-message", "PIN set on this device and unlocked.", "success"); return;
  }
  const ok = (await hashPin(pin, localStorage.getItem(LS.pinSalt))) === localStorage.getItem(LS.pinHash);
  if (ok) {
    localStorage.setItem(LS.fails, "0"); unlocked = true; armRelock(); renderLock();
  } else {
    const fails = Number(localStorage.getItem(LS.fails) || 0) + 1;
    if (fails >= 3) {
      localStorage.setItem(LS.cooldown, String(Date.now() + 24 * 3600 * 1000));
      localStorage.setItem(LS.fails, "0");
    } else localStorage.setItem(LS.fails, String(fails));
    renderLock();
  }
});
$("#lock-now").addEventListener("click", () => { unlocked = false; renderLock(); });
$("#change-pin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cur = $("#current-pin").value.trim(), next = $("#new-pin").value.trim();
  $("#current-pin").value = ""; $("#new-pin").value = "";
  if ((await hashPin(cur, localStorage.getItem(LS.pinSalt))) !== localStorage.getItem(LS.pinHash)) {
    msg("#lock-message", "Current PIN is wrong.", "error"); return;
  }
  if (!/^\d{4,12}$/.test(next)) { msg("#lock-message", "New PIN must be 4–12 digits.", "error"); return; }
  await setPin(next); armRelock(); renderLock();
  msg("#lock-message", "PIN changed.", "success");
});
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

for (const id of ["#pair", "#custom-pair", "#leverage"]) $(id).addEventListener("input", () => { armRelock(); renderPreview(); });
document.querySelectorAll('input[name="side"]').forEach((r) => r.addEventListener("change", () => { armRelock(); renderPreview(); }));
$("#leverage-range").addEventListener("input", (e) => { $("#leverage").value = e.target.value; armRelock(); renderPreview(); });
$("#leverage").addEventListener("input", (e) => { $("#leverage-range").value = e.target.value; });

$("#signal-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = payload();
  if (BLOCKED.has(p.pair)) { msg("#send-message", `${p.pair} is data-only on IQ and cannot be sent.`, "error"); return; }
  if (p.side !== "CLOSE" && !(p.leverage > 0 && p.leverage <= 0.25)) {
    msg("#send-message", "Leverage must be above 0 and at most 0.25x.", "error"); return;
  }
  $("#confirm-preview").textContent = JSON.stringify(p, null, 2);
  $("#confirm-dialog").showModal();
});
$("#cancel-send").addEventListener("click", () => $("#confirm-dialog").close());
$("#confirm-send").addEventListener("click", async () => {
  $("#confirm-dialog").close();
  const btn = $("#review-send"); btn.disabled = true;
  msg("#send-message", "Sending…");
  try {
    const res = await fetch(webhook(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload()),
    });
    if (res.ok) msg("#send-message", `Accepted (HTTP ${res.status}) — not filled. Verify the position in IQ.`, "success");
    else msg("#send-message", `Webhook replied HTTP ${res.status}. Verify in IQ before retrying.`, "error");
  } catch {
    msg("#send-message", "Send failed or was blocked by the browser (CORS/network). Verify in IQ before retrying — do not double-send blindly.", "error");
  } finally { armRelock(); renderPreview(); }
});

renderWebhook(); renderLock();
