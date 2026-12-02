#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
mkdir -p "$ROOT_DIR/data"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Applications/Tailscale.app/Contents/MacOS:$PATH"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] && [ -x "/opt/homebrew/bin/node" ]; then NODE_BIN="/opt/homebrew/bin/node"; fi
if [ -z "$NODE_BIN" ] && [ -x "/usr/local/bin/node" ]; then NODE_BIN="/usr/local/bin/node"; fi
if [ -z "$NODE_BIN" ] && [ -x "/usr/bin/node" ]; then NODE_BIN="/usr/bin/node"; fi

if [ -z "$NODE_BIN" ]; then
  echo "[$(date)] ERROR: node binary not found" >> "$ROOT_DIR/data/setup.log"
  exit 1
fi

exec "$NODE_BIN" "$ROOT_DIR/server/server.js" >> "$ROOT_DIR/data/server.log" 2>&1
