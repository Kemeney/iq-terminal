# Infinite Quant Terminal

Dark charting terminal with a Entry Signal BUY/SELL/NO TRADE signal banner at the top
and a manual Pair -> Short/Long/Close -> Leverage sender.

- PIN gate first: chart, signal and webhook stay hidden until unlocked;
  5 minutes without activity locks everything again.
  PIN is set per device (typed twice to confirm on first setup), stored only
  as a salted hash in localStorage; 3 wrong attempts = 24-hour cooldown.
  "Forgot PIN? Reset this device" on the PIN gate clears the PIN, saved
  webhook and cooldown on that browser only, back to first-time setup.
- Signal: EMA21/89 trend must agree on 15m + 1h + 4h, 1h ATR volatility
  gate must be normal, and price must not be overextended from 1h EMA21,
  else NO TRADE. Levels SL 1R / TP1 2R / TP2 4R, R = 1h ATR(14).
- Chart: canvas candles, EMA21/EMA89, volume, last-price line, crosshair.
  Feed source is single-select (icon chips): Hyperliquid (default, all 48
  feed pairs), Binance, Kraken, Coinbase or Bybit (crypto; Kraken also
  EUR/AUD/CAD + gold-token proxy). Exactly one source drives chart, signal,
  scan and price poll — no silent fallback. A pair the selected source does
  not carry shows e.g. "XAUUSD not on Binance" with a one-tap switch to
  Hyperliquid. Feed loads show a spinner and auto-retry with backoff
  (3s/6s/12s, then 30s; longer with countdown on HTTP 429).
- Payload: {pair, side, leverage, target_leverage}. No source field.
  Leverage >0 to 0.25x, default 0.10x. GBPUSD/USDJPY blocked (data-only).
- Webhook URL is pasted once and stored only in the browser (localStorage),
  never in this repo.
- MANUAL (default): confirm before every send. AUTO: opt-in per session,
  auto-sends BUY/SELL for the selected + favorite pairs while the page is
  open and unlocked, max 3 open sent positions, one per pair, no duplicates;
  stops and returns to MANUAL on lock/reload/close.
- Favorite pairs row (star to add/remove, saved per device) with live price.
- Below the chart: open sent signals with live unrealized PnL (est. per
  $10,000 base: direction x price move % x leverage; fees/fills differ,
  verify in IQ), Close / Close all, and a sent-signals journal. All local.
- HTTP 200 = accepted, not filled. Verify in IQ.

## v3
- Entry Signal (renamed), signal strength meter, session clock (Manila/London/New York).
- Results: Wins/Losses/Win rate/Net profit/Streak + Form strip (W/L chips; gold dot = manual close).
  SL/TP hits detected on price refresh; AUTO auto-sends Close, MANUAL shows one-tap Send Close.
- Calendar: green win days / red loss days with net est $ and W-L, tap a day for its signals.
- PnL graph: cumulative equity curve (W/L dots, tooltip) + Daily bars toggle. Est. per $10k — verify in IQ.
- Chart: drag to pan, wheel/pinch zoom, double-click or Latest to center; candle countdown timer;
  live price poll every 5s, full refresh 30s.

## v4 — 50 IQ pairs
- Pair picker: search box + grouped list (Crypto 30, Equities 11, Indices 3,
  Forex 3, Commodities 3) + Custom pair. Feed dot shows live/unavailable.
- Feeds verified 2026-12-22 vs Hyperliquid main + xyz universes: 48/50 live
  (crypto main dex, KPEPEUSD -> kPEPE; equities/indices/EUR/commodities xyz dex,
  e.g. xyz:AMD, xyz:SP500, xyz:XYZ100, xyz:EWY, xyz:GOLD).
  AUDUSD + USDCAD have no public feed: chart/signal unavailable, manual send works.
- NAS100/US30 removed (favorites migrate to XYZ100USD/SP500USD).

## Signal Styles
Selector above the Entry Signal banner (persisted per device, default Initial),
plus a mini verdict row showing all styles at once; click a mini chip to switch.
The selected style drives the banner verdict/reasons/strength/levels, chart
overlays, Send and AUTO scan. (Top 10 ranking is always the 1h Initial scan;
the selected style applies when a pair is opened.) Levels stay SL 1R / TP1 2R /
TP2 4R (R = 1h ATR) for every style. Journal entries record the style.

- Initial: EMA21/89 agreement 15m+1h+4h + ATR volatility gate + overextension guard.
- RSI: RSI(14) 15m/1h/4h momentum (55-70 rising / 30-45 falling) or reversal
  cross back from <30 / >70; no chasing >=75 / <=25; needs 2 TF agreeing, none opposite.
- Volume Profile: 1h ~200 candles, POC/VAH/VAL (70% value area) drawn on chart;
  buy above POC with acceptance, sell below, near POC = NO TRADE.
- Order Flow: Hyperliquid l2Book snapshot (not trade tape); bid depth share
  within 0.5% of mid >=60% buy / <=40% sell; wide spread or no book = NO TRADE.
- EMA: EMA9/21/50/200 stack on 1h+4h must align.
- SMC: swing structure, BOS/CHoCH, liquidity sweep + reclaim, order-block zone on chart.
- ICT FVG: nearby unfilled fair value gap in trend direction, zone drawn on chart.
- Confluence: 7 styles vote weighted by strength; needs >=4 agreeing and at
  most 1 strong opposite, else NO TRADE.

## Top 10 most tradeable now
On unlock/refresh, all 48 feed pairs are scanned (1h candles, concurrency 8,
plus allMids prices) with an Initial-style proxy score: EMA21/89 trend +
price vs EMA21, ATR volatility gate, overextension guard, 24h move, relative
volume. Top 10 by strength (BUY/SELL before NO TRADE) with verdict, strength,
price, 24h % and short reason; click opens the pair for the full 15m/1h/4h
signal. Auto-rescan at most every 5 min, Refresh button anytime, progress +
scanned time/count shown. AUDUSD/USDCAD excluded (no feed, manual send only).

## v5 — analytics, styles, audit hardening
- Title: Infinite Quant Terminal. Editable account balance (default $10,000);
  all $ estimates rescale from stored % — estimates only, verify in IQ.
- Analytics: Account Stats/Growth (Growth/Balance/Profit/Drawdown/Daily),
  Monthly Returns, Advanced Statistics, Breakdown by Symbol, Smart Insights
  (unlocks after 5 closed signals). Results & Growth combined panel;
  sections collapse via chevron (Webhook/Manual/Analytics/Open/Sent/Settings
  hidden by default; choices persist per device).
- Leverage presets 0.01/0.05/0.10/0.20/0.30/0.50 — 0.30x/0.50x are above
  the IQ 0.25x per-pair cap and block Send/AUTO with a warning.
- Session bar: local + Manila/Dubai clocks, London/New York open-closed with
  countdown. Chart Entry/SL/TP1/TP2 lines with Levels toggle.
- Security: PIN stored as PBKDF2-HMAC-SHA256 (310k iterations, salted;
  legacy hashes upgrade on unlock). Webhook must be an https
  infinitequant.app URL (no userinfo/localhost/IP), revalidated on every
  send, stored in localStorage — or memory-only when encrypted sync is
  on (below). All user-derived strings are HTML-escaped; pair names are
  validated; CSP + no-referrer meta tags. Client-side limits (honest):
  PIN/cooldown/journal live in localStorage on a shared github.io origin —
  anyone with device/devtools access can clear them; the PIN is a casual
  lock, not account security. GitHub Pages cannot set frame-ancestors /
  clickjacking headers. HTTP 200 = accepted, not filled. Verify in IQ.

## Login + owner approval (Firebase)

Sign-in is Google-only via Firebase Auth (project `iq-terminal`). New users
are created in Firestore as `users/{uid}` with `status: "pending"` and see a
waiting screen — the terminal stays hidden until the owner
(vkimny@gmail.com) approves them in the in-terminal **Access approvals**
panel (owner only). Approved users then use the existing local PIN gate.
Journal/outcomes/favorites/settings sync to `users/{uid}/private/state`.
**Plaintext webhook URL and PIN never sync.** Opt-in encrypted sync
(Settings → Encrypted PIN/webhook sync, PIN must be 6–12 digits)
encrypts the webhook in the browser with a PIN-derived key
(PBKDF2-HMAC-SHA256 600k iterations, random 16B salt, AES-GCM-256,
random 12B IV per encryption) and stores only
`{ciphertext, iv, salt, iterations, updatedAt}` at
`users/{uid}/private/vault`. New device: sign in → approved → enter PIN
→ webhook decrypts locally (wrong PIN = AES-GCM failure, counts toward
the 3-strike 24h cooldown). While sync is on the webhook is memory-only
(cleared on lock/sign-out; only ciphertext is cached locally), PIN or
webhook changes re-encrypt and re-upload, clearing the webhook or
disabling sync deletes the cloud vault. Forgot-PIN reset also deletes
the cloud vault (Google-approved recovery; the ciphertext is
unrecoverable without the PIN anyway).

### Deploy Firestore rules (required once)

Rules live in `firestore.rules`. Until they are deployed, sign-in works but
the access check fails and nobody (including the owner) gets in.

Option A — Firebase Console: Firestore Database → Rules → paste the contents
of `firestore.rules` → Publish.

Option B — Firebase CLI (logged in as the project owner):

    npm i -g firebase-tools
    firebase login
    firebase deploy --only firestore:rules --project iq-terminal

Also confirm in Firebase Console → Authentication → Settings → Authorized
domains includes `xaugorithm.github.io`, and Google provider is enabled.

Sign-in uses Google Identity Services (official Google button) exchanging the
ID token via Firebase `signInWithCredential` — this bypasses the Firebase
authDomain iframe/redirect handler, which fails with `auth/internal-error` on
github.io. Required once in Google Cloud Console → APIs & Services →
Credentials → the web OAuth client: add `https://xaugorithm.github.io` to
**Authorized JavaScript origins**.

## Security model (hardened 2026-12-22)

**There is no SQL database** — so classic SQL injection does not apply.
Storage is Firestore (NoSQL) for login/approval/sync and browser
localStorage for PIN hash + webhook (or cached vault ciphertext only,
when encrypted sync is on). The equivalent attack classes are
handled as follows:

- **Access control (server-side):** Firestore rules in `firestore.rules`
  are the boundary. New users are `pending`; only the verified owner
  account can approve/reject/revoke; a user can never change their own
  status/role, read another user's doc, or write synced state before
  approval. Field allowlists, type checks and size caps on every write;
  everything outside `users/{uid}` is denied. Republish rules after any
  change (Console → Firestore → Rules → Publish).
- **XSS / injection:** all user/cloud/journal/admin strings are
  HTML-escaped or set via `textContent`; no `eval`, no inline handlers.
  Cloud sync data is sanitized on load and upload (pair/side/style/feed
  enums, finite numbers, capped arrays, whitelisted keys) so a poisoned
  cloud doc cannot inject markup or payload fields. Profile photos are
  accepted only from `*.googleusercontent.com`.
- **Webhook payload:** the only object that can be sent is rebuilt from
  validated fields as `{pair, side, leverage, target_leverage}` — side is
  LONG/SHORT/CLOSE, leverage finite and ≤0.25x (CLOSE = 0), blocked pairs
  refused, extra fields dropped. Webhook URL must be https on
  `infinitequant.app` (or a subdomain), no userinfo/IP/localhost, and is
  revalidated before every send. Plaintext lives only in that browser
  (localStorage, or memory-only with encrypted sync on) — never synced
  in plaintext, never in this repo. The optional cloud vault is
  AES-GCM ciphertext under a PIN-derived key (PBKDF2 600k); Firestore
  rules make it self-only (not even the owner can read another user's
  ciphertext), exact-field/type/size capped, approved users only.
  Residual risk: a leaked ciphertext can be brute-forced offline, which
  is why sync requires a 6+ digit PIN and 600k iterations; anyone with
  the unlocked device/browser profile can send as that user — PIN +
  5-min relock + sign-out mitigate, they do not eliminate it.
- **CSP:** strict meta CSP — scripts only self + gstatic (pinned Firebase
  SDK 12.6.0) + accounts.google.com (official GIS); `connect-src` is an
  explicit allowlist (feed APIs, Firestore/Auth endpoints, infinitequant
  webhook hosts) instead of `https:`; frames only Firebase auth + Google;
  images self/data/googleusercontent; object/base locked; no-referrer.
- **PIN/session:** PBKDF2-HMAC-SHA256 310k iterations, salted, 3 wrong =
  24h cooldown, 5-min inactivity relock. Sign-out/revoke locks the
  terminal, stops AUTO, and clears admin list/quotes plus the decrypted
  webhook/key from memory. Nothing sensitive is written to the console.
- **Honest limits:** GitHub Pages cannot set response headers, so no
  X-Frame-Options/frame-ancestors (clickjacking), HSTS or
  X-Content-Type-Options control — meta CSP + no-referrer are what a
  static Pages site can do. The PIN is a casual device lock, not account
  security; real access control is Google sign-in + owner approval +
  Firestore rules. Moving to Firebase Hosting would add real headers and
  same-site auth if that ever matters more than the github.io link.
