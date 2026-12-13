#!/usr/bin/env bash
# OptionDeck — one-shot Ubuntu VPS setup.
#
# Usage:
#   sudo bash deploy/vps/setup.sh <domain>
#
# <domain> must point at this server (A record). If you do not own a domain you
# can use a free sslip.io name derived from the public IPv4, e.g.
#   203.0.113.10.sslip.io
#
# Installs Node.js 22, Caddy (automatic HTTPS), the systemd service and a
# firewall. Safe to re-run: existing .env and the SQLite database are kept.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash deploy/vps/setup.sh <domain>" >&2
  exit 1
fi

DOMAIN="${1:-}"
if [ -z "$DOMAIN" ]; then
  read -rp "Public domain for HTTPS (e.g. optiondeck.example.com or 203.0.113.10.sslip.io): " DOMAIN
fi
if [ -z "$DOMAIN" ]; then
  echo "A domain is required so the PWA gets a trusted HTTPS certificate." >&2
  exit 1
fi

APP_DIR=/opt/optiondeck
APP_USER=optiondeck
REPO_URL="${REPO_URL:-https://github.com/amrutharajuscm/optiondeck.git}"
BRANCH="${BRANCH:-main}"

echo "==> System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y ca-certificates curl gnupg git build-essential python3 ufw \
  debian-keyring debian-archive-keyring apt-transport-https

echo "==> Node.js 22"
NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' || echo 0)"
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

echo "==> Service user"
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
fi

echo "==> Application"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --all --prune
  git -C "$APP_DIR" checkout "$BRANCH"
  git -C "$APP_DIR" reset --hard "origin/$BRANCH"
else
  rm -rf "$APP_DIR"
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi

echo "==> Dependencies"
cd "$APP_DIR"
npm ci --omit=dev

echo "==> Configuration"
mkdir -p "$APP_DIR/data"
if [ ! -f "$APP_DIR/.env" ]; then
  SECRET="$(openssl rand -hex 32)"
  cat > "$APP_DIR/.env" <<EOF
DHAN_ENV=live
ALLOW_LIVE=true
HOST=127.0.0.1
PORT=8790
MAX_QUANTITY=100000
STAGGER_MS=0
NODE_ENV=production
SESSION_SECRET=$SECRET
EOF
  echo "    wrote $APP_DIR/.env (edit it to change mode, limits, etc.)"
else
  echo "    keeping existing $APP_DIR/.env"
fi
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
chmod 600 "$APP_DIR/.env"

echo "==> systemd service"
install -m 0644 "$APP_DIR/deploy/vps/optiondeck.service" /etc/systemd/system/optiondeck.service
systemctl daemon-reload
systemctl enable optiondeck >/dev/null
systemctl restart optiondeck

echo "==> Caddy (HTTPS)"
if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8790

	header {
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "same-origin"
	}
}
EOF
systemctl enable caddy >/dev/null
systemctl restart caddy

echo "==> Firewall"
ufw allow OpenSSH >/dev/null 2>&1 || true
ufw allow 80/tcp >/dev/null 2>&1 || true
ufw allow 443/tcp >/dev/null 2>&1 || true
yes | ufw enable >/dev/null 2>&1 || true

sleep 2
echo
echo "============================================================"
echo " OptionDeck is deployed."
echo "   URL:        https://$DOMAIN"
echo "   Service:    systemctl status optiondeck"
echo "   Logs:       journalctl -u optiondeck -f"
echo "   Public IP:  $(curl -4 -s https://ifconfig.me || echo 'check provider dashboard')"
echo "============================================================"
echo
echo "Next:"
echo "  1. Open https://$DOMAIN and create your login (Sign Up)."
echo "  2. Add your Dhan account (Label, Client ID, Access Token)."
echo "  3. Whitelist the Public IP above in Dhan Web -> Profile ->"
echo "     Access DhanHQ APIs -> IP Setup, then regenerate the access token"
echo "     and update it in the app."
