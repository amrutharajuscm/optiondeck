# Deploy OptionDeck on a VPS (fixed IP)

This is the recommended production setup for **live Dhan orders**.

Why a VPS instead of Vercel:

- **Dhan requires a whitelisted IP.** Vercel functions egress from shared,
  rotating IPs, so orders fail with `DH-905 Invalid IP`. A VPS has one fixed IP.
- **SQLite persists** on disk, so you do **not** need Turso.
- Dhan tokens and user data stay on your own server.

Minimum spec: **1 vCPU / 2 GB RAM**, Ubuntu 22.04 or 24.04, public IPv4.
(2 GB avoids out-of-memory while parsing the ~28 MB scrip master.)

Provider examples (any works):

- Hetzner Cloud — CX22, ~€4/month
- DigitalOcean — Basic Droplet, 2 GB, ~$12/month
- Oracle Cloud — Always Free Ampere/AMD VM (public IP included)

---

## 1. Point a name at the server

HTTPS (required for the PWA/service worker) needs a hostname.

**Option A — you own a domain.** Add an `A` record, e.g.
`optiondeck.example.com -> <VPS IPv4>`.

**Option B — no domain.** Use a free `sslip.io` name built from the IP, e.g.
for IP `203.0.113.10` use `203.0.113.10.sslip.io`. It resolves to that IP with
no DNS setup, and Caddy can still get a Let's Encrypt certificate for it.

## 2. Run the setup script

SSH into the server as root, then:

```bash
apt-get update && apt-get install -y git
git clone --branch main https://github.com/amrutharajuscm/optiondeck.git /tmp/optiondeck
sudo bash /tmp/optiondeck/deploy/vps/setup.sh optiondeck.example.com
```

(Replace the domain. If you omit it, the script prompts.)

The script installs Node.js 22 and Caddy, clones the app to `/opt/optiondeck`,
creates the `optiondeck` service user, writes `.env` with a random
`SESSION_SECRET`, starts the systemd service and configures automatic HTTPS.

## 3. Finish inside the app

1. Open `https://<your-domain>`.
2. **Sign Up** to create your login.
3. **Add account**: Label, Client ID, Access Token.
4. Open Dhan Web → **Profile → Access DhanHQ APIs → IP Setup** and set the
   Primary IP to the server's public IPv4.
5. **Regenerate the Dhan access token** (IP changes can invalidate the old one),
   then update the token in OptionDeck.
6. In OptionDeck, use **Check connection** — `detectedIP` should equal the
   server IP and `ipMatchStatus` should be `MATCH`.

---

## Operations

```bash
# status / logs
systemctl status optiondeck
journalctl -u optiondeck -f

# update to latest main
sudo bash /opt/optiondeck/deploy/vps/update.sh

# edit mode / limits
sudo nano /opt/optiondeck/.env      # then: sudo systemctl restart optiondeck
```

### Backup

All state lives in `/opt/optiondeck/data/` (SQLite `users.db`, scrip cache).
Take a consistent copy with:

```bash
sudo mkdir -p /var/backups/optiondeck
cd /opt/optiondeck
sudo -u optiondeck node --input-type=module -e "
  import Database from 'better-sqlite3'
  const db = new Database('data/users.db')
  const out = '/var/backups/optiondeck/users-' + Date.now() + '.db'
  await db.backup(out); db.close(); console.log('backup ->', out)
"
```

Restore by stopping the service, replacing `data/users.db`, and starting it
again. `accounts.json` / `data/orders.json` are only imported once for legacy
migration; the database is the source of truth after first run.

### Moving an existing local database

```bash
# on your Mac, from the repo folder
node --input-type=module -e "
  import Database from 'better-sqlite3'
  const db = new Database('data/users.db'); await db.backup('/tmp/users.db'); db.close()
"
scp /tmp/users.db root@<VPS-IP>:/tmp/users.db
# on the VPS
sudo systemctl stop optiondeck
sudo install -o optiondeck -g optiondeck -m 600 /tmp/users.db /opt/optiondeck/data/users.db
sudo systemctl start optiondeck
```

---

## Notes

- The app listens on `127.0.0.1:8790`; only Caddy is exposed (80/443).
- `DHAN_ENV=live` and `ALLOW_LIVE=true` are set by the script. To test safely,
  set `DRY_RUN=true` in `.env` and restart.
- Keep the server patched: `sudo apt update && sudo apt upgrade -y`.
- Use a strong, unique login password — the app is reachable from the internet.
