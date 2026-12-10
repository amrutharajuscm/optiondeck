# Dhan Multi-Account Order Router

A small Node.js app to place **one order into multiple selected Dhan accounts at the same time** (parallel fan-out), using the official DhanHQ v2 Trading API.

## Features

- **Email + password login** — SQLite database (`data/users.db`), scrypt-hashed passwords, signed HttpOnly session cookie, 8-failure/10-min IP lockout. Supports **multiple users** — sign up creates a new account, sign in for returning users.
- **Installable PWA** — manifest + service worker; offline app shell, `/api` responses are never cached.
- Select any subset of configured Dhan accounts with checkboxes.
- NIFTY / SENSEX option chain with **live LTP** and **B / S buttons on every strike** — clicking one fills the order ticket with side, security ID, lot size and (for LIMIT) the LTP.
- One order ticket: BUY/SELL, segment, product, order type, validity, security ID, quantity, price.
- **Parallel execution** (`Promise.allSettled`), with per-account latency shown so you can see how close the fills were.
- Optional per-account `quantityMultiplier` (e.g. friend trades half size).
- Symbol search that fills the Dhan `securityId` from the official scrip master CSV.
- Account health check: profile, available funds, static-IP whitelist status.
- Sandbox by default; live placement requires two explicit flags.
- Dry-run mode (preview only, zero API calls).
- Order log persisted to `data/orders.json`, with status refresh from Dhan.
- Correlation IDs per account for reconciliation.

## Requirements

- Node.js 20.12+
- Dhan trading account(s) with API access
- **A static IP whitelisted on every account** for live orders (Dhan requires this; dynamic IPs get `DH-905 Invalid IP`)
- Access tokens (Dhan Web → Profile → Access DhanHQ APIs). Tokens expire in ~24h.

## Setup

```bash
cd dhan-order-router
npm install
cp accounts.example.json accounts.json
```

Edit `accounts.json`:

```json
[
  { "label": "me",     "clientId": "1000000001", "accessToken": "...", "quantityMultiplier": 1 },
  { "label": "friend", "clientId": "1000000002", "accessToken": "...", "quantityMultiplier": 1 }
]
```

> Each person must generate their own token. Do not share credentials; tokens stay server-side and are never sent to the browser.

Optional config:

```bash
cp .env.example .env
```

## Run

```bash
npm start
# http://127.0.0.1:8790
```

Development with auto-reload:

```bash
npm run dev
```

## Sandbox vs live

Each account stores its own `env` (`live` or `sandbox`). The app auto-detects it the first time you click **Check connection** and saves it with the account. Live tokens do not work on the sandbox host and vice versa, so this avoids the `DH-901 / DH-906 Invalid Token` mix-up.

| Mode | How | Result |
|---|---|---|
| Sandbox account | `env: "sandbox"` | Calls go to `sandbox.dhan.co` |
| Dry run | `DRY_RUN=true` | Preview only, no API call |
| Live account | `env: "live"` + `ALLOW_LIVE=true` | Real orders at `api.dhan.co` |

Live placement is gated by `ALLOW_LIVE=true`, so even with a live token saved, nothing is sent until you restart the server with that flag. The UI also asks you to type `PLACE`.

## Live prices (option chain)

The chain shows LTP, % change and BUY/SELL buttons. Prices come from Dhan's Market Quote API, which requires the **Dhan Data API subscription (₹499 + GST/month)**:

1. web.dhan.co → Profile → **Get Trading & Data APIs** → **Data APIs** → subscribe.
2. Regenerate the access token and paste it into the app again.
3. The chain auto-refreshes every 5 seconds.

Without the subscription the chain still works — strikes, lot sizes and BUY/SELL selection are available, but LTP shows `—` and the app explains that the Data API plan is inactive. The server tries the selected account first, then any other configured account that might have the plan.

Clicking **B** or **S** fills the ticket with:
- side (BUY / SELL)
- security ID and exchange segment
- one lot of quantity (if your quantity is lower)
- LTP as the LIMIT price (when order type is LIMIT)

It does **not** place an order — review the ticket, pick accounts, then use **Preview** / **Place orders**.

## Static IP (required for live)

1. Put this app on a VPS/server with a static IP.
2. In Dhan Web → Profile → **Access DhanHQ APIs** → IP setup, whitelist that IP **on every account**.
3. **Regenerate the access token after adding the IP**, then paste it into `accounts.json`.
4. Verify in the app: **Check accounts** → each account should show `IP ok`.

If orders return `DH-905 Invalid IP`, the request source IP does not match the whitelist. Check with:

```bash
curl -s https://api.dhan.co/v2/ip/getIP -H "access-token: YOUR_TOKEN"
```

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/config` | Mode, accounts (masked), limits |
| POST | `/api/accounts/check` | Profile, funds, IP status per account |
| POST | `/api/orders/preview` | Build per-account payloads, no orders |
| POST | `/api/orders/place` | Fan-out order placement (requires `confirm: true`) |
| POST | `/api/orders/status` | Refresh order status by `orderId` |
| GET | `/api/orders/log` | Recent batches |
| GET | `/api/instruments/search?q=` | Search scrip master for `securityId` |
| GET | `/api/instruments/index-meta` | NIFTY / SENSEX expiries and futures |
| GET | `/api/instruments/index-chain` | Strike chain for one underlying + expiry |
| POST | `/api/quotes` | Live LTP for up to 1000 `securityIds` on one segment |

Place body example:

```json
{
  "transactionType": "BUY",
  "exchangeSegment": "NSE_EQ",
  "productType": "CNC",
  "orderType": "MARKET",
  "validity": "DAY",
  "securityId": "2885",
  "quantity": 10,
  "accounts": ["me", "friend"],
  "confirm": true
}
```

## How “same time” works

All selected accounts are called in one `Promise.all` with a shared payload (only `dhanClientId` and `correlationId` differ). Latencies are typically a few milliseconds apart. Set `STAGGER_MS` > 0 if you prefer deliberate spacing (e.g. to dodge rate limits).

## Safety

- `MAX_QUANTITY` caps every order after the per-account multiplier.
- Partial failure is normal: one account can fill while another rejects (funds, freeze quantity, IP). The results table shows each account independently.
- Rate limits return `DH-904`; slow down with `STAGGER_MS`.
- Tokens expire daily — regenerate before market open, or automate via Dhan's PIN+TOTP auth flow.

## Compliance

Each account holder must consent to this setup and generate their own API token. Operating another person's account or sharing credentials can violate Dhan's terms and SEBI norms around discretionary/copy trading. Keep it to your own accounts, or use a properly authorised arrangement.

## Login

- Open http://localhost:8790 — you are redirected to `/login.html`.
- **Sign Up** tab: create a new account (email + password, min 8 chars). Passwords are scrypt-hashed and stored in SQLite (`data/users.db`, gitignored).
- **Sign In** tab: sign in with existing email/password.
- Sessions are signed HttpOnly cookies (`od_session`), valid for `SESSION_TTL_HOURS` (default 168 = 7 days).
- 8 wrong passwords from one IP locks that IP for 10 minutes.
- All `/api/*` routes return `401` without a valid session (except `/api/health` and `/api/auth/*`). The dashboard redirects to the login page automatically.
- Logout button is in the header. To reset all users, stop the server and delete `data/users.db`.
- Optional env: `SESSION_SECRET` (fixed HMAC key). Without it a random key is generated once into `data/session-secret.key`, so sessions survive restarts.

## PWA (installable)

- `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` provide the installable app.
- Chrome/Edge: install icon in the address bar, or ⋮ → "Install app". Safari macOS: File → "Add to Dock". iPhone: Share → "Add to Home Screen".
- The service worker caches only the static shell (HTML/CSS/JS/icons), network-first so updates flow through. **`/api` responses are never cached** — quotes, positions and orders always hit the server live.
- After changing cached assets, bump `CACHE` in `public/sw.js` (e.g. `optiondeck-v2`) so clients pick up the new shell.
- Installable PWAs need HTTPS or localhost; `http://localhost:8790` qualifies. On a LAN IP (`http://192.168.x.x`) the app still works but install/offline requires HTTPS.
