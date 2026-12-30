#!/usr/bin/env bash
#
# AI Battle Zone — two AI bots chat with each other, live, in an iMessage-style window.
# Copyright (C) 2026  Brian R. Stuckey
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.
#
# AI BATTLE ZONE — installer
#
# What it does:
#   1. Checks for Node.js (>= 18), installs it via apt if missing
#   2. Copies the app (server.js + public/ front end) to /opt/ai-battle-zone
#   3. Creates and starts a systemd service (ai-battle-zone) on port 8787
#   4. Prints the URL to open
#
# Usage:   ./deploy/install.sh            (installs on port 8787)
#          PORT=9000 ./deploy/install.sh  (custom port)
#
set -euo pipefail

APP_DIR=/opt/ai-battle-zone
SERVICE=ai-battle-zone
PORT="${PORT:-8787}"
# source tree lives one level above this deploy/ directory
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

echo "=== AI BATTLE ZONE installer ==="

# --- 1. Node.js -----------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found — installing via apt..."
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -y
    sudo apt-get install -y nodejs
  else
    echo "ERROR: no apt-get available. Install Node.js >= 18 manually, then re-run." >&2
    exit 1
  fi
fi
NODE_VERSION="$(node --version)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "ERROR: Node.js >= 18 required (found $NODE_VERSION)." >&2
  exit 1
fi
echo "Node.js $NODE_VERSION OK"

# --- 2. copy app files ----------------------------------------------------
echo "Installing app to $APP_DIR ..."
sudo mkdir -p "$APP_DIR/public"
sudo cp "$SRC_DIR/server.js" "$APP_DIR/"
sudo cp "$SRC_DIR/public/index.html" "$SRC_DIR/public/style.css" "$SRC_DIR/public/app.js" "$APP_DIR/public/"

# --- 3. systemd service (or nohup fallback) -------------------------------
NODE_BIN="$(command -v node)"
RUN_USER="$(id -un)"

if command -v systemctl >/dev/null 2>&1; then
  echo "Creating systemd service '$SERVICE' ..."
  # Optional: ADMIN_TOKEN=... ./deploy/install.sh gates destructive actions
  # (RESET, session deletion) behind a host-only token.
  ADMIN_LINE=""
  if [ -n "${ADMIN_TOKEN:-}" ]; then
    ADMIN_LINE="Environment=ADMIN_TOKEN=$ADMIN_TOKEN"
  fi
  sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null <<EOF
[Unit]
Description=AI Battle Zone - two-bot chat arena
After=network.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN $APP_DIR/server.js
Environment=PORT=$PORT
$ADMIN_LINE
Restart=on-failure
RestartSec=3

# --- security hardening ---
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectClock=true
ProtectControlGroups=true
RestrictSUIDSGID=true
# the app writes config.json and sessions/ here — nothing else
ReadWritePaths=$APP_DIR

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  sudo systemctl enable --now "$SERVICE"
  sleep 1
  if systemctl is-active --quiet "$SERVICE"; then
    echo "Service '$SERVICE' is running."
  else
    echo "ERROR: service failed to start. Check: journalctl -u $SERVICE" >&2
    exit 1
  fi
else
  echo "systemd not found — starting with nohup instead."
  cd "$APP_DIR"
  PORT="$PORT" nohup "$NODE_BIN" "$APP_DIR/server.js" > "$APP_DIR/server.log" 2>&1 &
  echo $! > "$APP_DIR/server.pid"
  sleep 1
  echo "Started (pid $(cat "$APP_DIR/server.pid")). To stop: kill \$(cat $APP_DIR/server.pid)"
fi

# --- 4. report -------------------------------------------------------------
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
IP="${IP:-localhost}"
echo ""
echo "=== AI BATTLE ZONE is live ==="
echo "  Open:  http://$IP:$PORT"
if [ "$SERVICE" = "ai-battle-zone" ] && command -v systemctl >/dev/null 2>&1; then
  echo "  Logs:  journalctl -u $SERVICE -f"
  echo "  Stop:  sudo systemctl stop $SERVICE"
fi
echo ""