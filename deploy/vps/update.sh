#!/usr/bin/env bash
# Pull the latest OptionDeck code and restart the service.
# Usage: sudo bash deploy/vps/update.sh
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash deploy/vps/update.sh" >&2
  exit 1
fi

APP_DIR=/opt/optiondeck
BRANCH="${BRANCH:-main}"

cd "$APP_DIR"
git fetch --all --prune
git reset --hard "origin/$BRANCH"
npm ci --omit=dev
chown -R optiondeck:optiondeck "$APP_DIR"
systemctl restart optiondeck

echo "OptionDeck updated to $(git rev-parse --short HEAD) and restarted."
