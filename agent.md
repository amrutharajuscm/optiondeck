# agent.md — OptionDeck (Multi-Account Dhan Order Router)

Guidance for AI coding agents working in this repository.
Repo: https://github.com/amrutharajuscm/optiondeck (branch `main`)

## What this is

A local Node.js (Express, ES modules) app that lets a trader place ONE order
simultaneously across MULTIPLE Dhan trading accounts ("fan-out"), with a
NIFTY/SENSEX option-chain UI. Not a framework project — plain JS, no build step.

## Run

```bash
cd dhan-order-router
npm install
npm start            # node --env-file-if-exists=.env server/index.js
npm run dev          # same with --watch
```

- UI: http://localhost:8790 (default HOST 127.0.0.1, PORT 8790)
- Restart to pick up `.env` changes (no hot reload for env).
- Kill/restart pattern on macOS: `lsof -ti :8790 | xargs kill 2>/dev/null`

## Structure

```
server/
  index.js        Express app: all /api routes, auth gate, validation, fan-out, quotes, positions
  auth.js         email+password login: SQLite (better-sqlite3), scrypt, signed HttpOnly cookie, IP lockout
  db.js           SQLite database layer for users (data/users.db)
  dhan.js         DhanHQ v2 client (env-aware base URL, orders, funds, profile, IP, positions, quotes)
  accounts.js     accounts.json load/save/mask; per-account env + quantityMultiplier
  instruments.js  Dhan scrip-master cache/search; NIFTY/SENSEX expiries, option chain, futures
  store.js        order log (batches) persistence
public/
  index.html      single-page UI (accounts, chain, order ticket, positions/MTM)
  login.html      sign-in / sign-up page with tabs (+ login.js)
  app.js          UI logic (no framework; polling, rendering, ticket fill); 401 → /login.html
  styles.css
  sw.js           PWA service worker: network-first static shell, /api never cached. Bump CACHE on shell changes.
  manifest.webmanifest + icons/   PWA install metadata (icon.svg, icon-192.png, icon-512.png)
accounts.json     SECRETS — gitignored. Dhan clientId + accessToken per account.
users.db          SECRETS — gitignored. SQLite DB with scrypt password hashes.
data/             gitignored. Cached api-scrip-master.csv (~28 MB) + users.db + session-secret.key
.env.example      template for all env flags
accounts.example.json
data/             gitignored. Cached api-scrip-master.csv (~28 MB).
.env.example      template for all env flags
accounts.example.json
```

## Environment flags (.env)

| Flag | Default | Meaning |
|---|---|---|
| PORT / HOST | 8790 / 127.0.0.1 | server bind |
| DHAN_ENV | sandbox | `sandbox` or `live` (base URL switch) |
| ALLOW_LIVE | false | live order placement master switch (required + `confirm:true`) |
| DRY_RUN | false | `/api/orders/place` returns preview only, no API call |
| MAX_QUANTITY | 100000 | hard cap per order (units, after multiplier) |
| STAGGER_MS | 0 | delay between per-account order calls |

## API surface (server/index.js)

- Auth: `GET /api/auth/status`, `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- Every other `/api/*` route requires the signed session cookie (401 otherwise). `/` and `/index.html` redirect to `/login.html` when signed out.
- `GET  /api/health` — mode + account count (open)
- `GET  /api/config` — mode, flags, masked accounts
- `POST /api/accounts/check` — profile/funds/IP check per account
- `POST /api/accounts/connect` — validate token against live+sandbox, auto-detect env
- `POST /api/accounts`, `DELETE /api/accounts/:label` — manage accounts
- `POST /api/orders/preview` — validate + build per-account payloads
- `POST /api/orders/place` — fan-out; needs `confirm:true`; blocked for live accounts unless `ALLOW_LIVE=true`
- `POST /api/positions` — per-account positions + MTM totals
- `POST /api/orders/status` — order status by orderId
- `GET  /api/orders/log` — recent batches
- `GET  /api/instruments/search`, `/api/instruments/index-meta`, `/api/instruments/index-chain`
- `POST /api/quotes` — marketfeed/quote (5s UI poll, 1.5s server cache)

## Domain rules / gotchas

- Quantity is in UNITS, not lots. NIFTY lot = 65, SENSEX lot = 20.
- Dhan live order APIs require a whitelisted static IP; token must be
  regenerated after IP changes (7-day lock on IP edits). Check via
  `/api/accounts/check` (`ipMatchStatus`, `ordersAllowed`).
- Quote endpoint needs the Dhan Data API subscription; handle `DH-806`
  (not subscribed) and `DH-805`/429 (rate limit) gracefully.
- Sandbox accounts live on `https://sandbox.dhan.co/v2`; live on `https://api.dhan.co/v2`.
- Index spot for the chain: NIFTY securityId `13`, SENSEX `51` (segment `IDX_I`).

## Non-negotiable safety rules

1. NEVER commit or log real Dhan access tokens. `accounts.json`, `data/`, `.env`
   are gitignored — keep it that way. `accounts.example.json` is the only template.
2. Tokens are stored server-side only and never returned to the browser
   (`publicAccounts()` masks them).
3. Live orders require BOTH `ALLOW_LIVE=true` on the server AND `confirm: true`
   in the request. Do not weaken either gate.
4. Never auto-place orders from the chain UI; B/S buttons only fill the ticket.

## Conventions

- ES modules (`import`/`export`), Node >= 20.12, no TypeScript, no linter configured.
- Vanilla JS + CSS in `public/` — no frameworks, no bundler.
- Keep API responses JSON; surface Dhan errors with their codes.
- Commit style: short imperative message (e.g. "Add optiondeck multi-account Dhan order router").

## Current status / pending work

- [x] Login (email + password) — DONE: `server/auth.js`, `server/db.js`, `public/login.html` + `login.js`,
      SQLite database (`data/users.db`), **multi-user** sign up / sign in tabs,
      scrypt hashes, signed HttpOnly cookie (`od_session`, TTL `SESSION_TTL_HOURS`, default 7d),
      8-failure/10-min IP lockout, all `/api/*` gated, header shows email + Logout.
      Session HMAC key: `SESSION_SECRET` env or generated `data/session-secret.key`.
- [x] PWA — DONE: manifest + `sw.js` (network-first shell, `/api` never cached),
      icons in `public/icons/`, registered in `app.js`. Bump `CACHE` in sw.js on shell changes.
- [ ] IP whitelist mismatch for live account (dynamic ISP IP); needs static IP
      fix + token regeneration before live orders will work.

## When you change code

- Syntax-check with `node --check server/index.js` (and any edited file).
- Restart the server and verify `GET /api/health`, then the UI in a browser.
- Push when the user asks: `git add -A && git commit -m "..." && git push`
  (auth is on this machine via macOS keychain after first manual push).
