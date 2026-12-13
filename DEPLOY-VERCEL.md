# Deploying OptionDeck to Vercel

The app is a single Express server. On Vercel it runs as one Function (zero-config
Express detection via the root `index.js`). The filesystem is read-only and not
shared between invocations, so **SQLite files, `accounts.json` and batch logs are
stored in a hosted libSQL database (Turso)** instead.

## 1. Create a Turso database

Easiest path (inside Vercel):

1. Vercel Dashboard → your project → **Storage** tab → **Create Database** → **Turso** (Marketplace integration).
2. Connect it to the project. Vercel injects `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` automatically.

Or manually at <https://turso.tech>:

```bash
turso db create optiondeck
turso db show optiondeck --url        # -> libsql://...
turso db tokens create optiondeck     # -> token
```

## 2. Set environment variables

Vercel Dashboard → project → **Settings → Environment Variables** (Production + Preview):

| Variable | Value | Notes |
|---|---|---|
| `TURSO_DATABASE_URL` | `libsql://...` | from step 1 |
| `TURSO_AUTH_TOKEN` | `...` | from step 1 |
| `SESSION_SECRET` | long random string (32+ chars) | **required** — otherwise sessions die on every cold start |
| `DHAN_ENV` | `live` or `sandbox` | global default |
| `ALLOW_LIVE` | `true` | required for live order placement |
| `DRY_RUN` | `true` (start here) | preview only, no real orders |
| `MAX_QUANTITY` | `100000` | per-order cap after multiplier |
| `SESSION_TTL_HOURS` | `168` | optional |

Generate a secret: `openssl rand -hex 32`

## 3. Build settings

`vercel.json` already forces `"framework": "express"`, so the project is built as a
single Express Function instead of a static site.

- **Output Directory**: leave **empty** (do *not* set it to `public` — that makes it a static-only site, which is why `/api/*` used to 404)
- Root Directory: repository root (where `package.json` and `index.js` live)

> **A push alone does not deploy this project.** The Vercel project is not linked to
> GitHub (no GitHub deployments are recorded on the repo), so either:
> - connect the repo once: project → **Settings → Git → Connect Git Repository**, then every push deploys, or
> - deploy from the CLI: `vercel link` then `vercel --prod`.

Then **Redeploy**.

## 4. Open the right URL

- Use the **production** domain: `https://<project>.vercel.app` (e.g. `https://optiondec.vercel.app`).
- The `*-<hash>-<team>.vercel.app` URLs are **preview deployments protected by Vercel SSO** — they always ask you to log in. To make previews public: Settings → **Deployment Protection** → disable *Vercel Authentication*.

## 5. Add your Dhan account

Open the app → Sign up / Sign in → **Add or update account** → paste Client ID + access token. The token is stored in Turso and never returned to the browser.

Sign-in accepts **email or user ID** (the user ID is chosen at sign-up). Sign-up is **closed after the first account** so strangers cannot create logins that can place live orders. To deliberately allow more accounts, set `ALLOW_SIGNUP=true` in the Vercel environment (optionally with `SIGNUP_CODE` for an invite code).

---

## Important limitations on Vercel

### Live orders and Dhan IP whitelisting
Vercel Functions egress from **shared, rotating IP addresses**. Dhan requires the
calling IP to be whitelisted and returns `DH-905 Invalid IP` when it is not. So:

- Keep `DRY_RUN=true` until you have verified the flow.
- For **reliable live trading**, run the app on a host with a **static egress IP**
  (a small VPS, or a fixed-IP proxy in front of Vercel).

### Cold starts and the scrip master
The Dhan scrip master CSV (~28 MB) is downloaded on the first option-chain request
and cached in `/tmp` per warm instance (best-effort). The first request after a
cold start can take several seconds. Vercel's Fluid compute default function duration is 300s, which is enough.

### Static assets
Vercel serves `public/` from its CDN and ignores `express.static()`. The
page-level login redirect therefore runs client-side (the dashboard JS redirects to
`/login.html` on a `401`), while all `/api/*` routes stay protected server-side.
