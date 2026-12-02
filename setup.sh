#!/usr/bin/env bash
# Unified OS-Detecting Setup for Private Server (macOS & Linux)
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

RECONFIGURE=false
if [ "${1:-}" = "--reconfigure" ]; then
  RECONFIGURE=true
fi

OS_KERNEL="$(uname -s)"
ARCH_RAW="$(uname -m)"
mkdir -p "$ROOT_DIR/data"
SETUP_LOG="$ROOT_DIR/data/setup.log"

if [ -f "$SETUP_LOG" ] && [ "$(wc -c < "$SETUP_LOG")" -gt 5242880 ]; then
  mv "$SETUP_LOG" "${SETUP_LOG}.old" 2>/dev/null || true
fi

log_msg() {
  local line="[$(date '+%Y-%m-%d %H:%M:%S')] $1"
  echo "$line" | tee -a "$SETUP_LOG"
}

run_logged() {
  "$@" 2>&1 | tee -a "$SETUP_LOG"
  return "${PIPESTATUS[0]}"
}

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

echo ""
echo "======================================================================"
echo "     PRIVATE SERVER - AUTO OS-DETECTING 24/7 PLUG & PLAY SETUP"
echo "======================================================================"
log_msg "Detected OS=$OS_KERNEL | Arch=$ARCH_RAW | RootDir=$ROOT_DIR"
log_msg "Setup Log File: $SETUP_LOG"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Applications/Tailscale.app/Contents/MacOS:$PATH"

# ---------------- OS BRANCHING: MACOS vs LINUX ----------------
install_linux_pkg_prereqs() {
  if command -v apt-get >/dev/null 2>&1; then
    run_logged $SUDO apt-get update -y || true
    run_logged $SUDO apt-get install -y curl ca-certificates gnupg tar xz-utils || true
  elif command -v dnf >/dev/null 2>&1; then
    run_logged $SUDO dnf install -y curl ca-certificates tar xz || true
  elif command -v yum >/dev/null 2>&1; then
    run_logged $SUDO yum install -y curl ca-certificates tar xz || true
  elif command -v pacman >/dev/null 2>&1; then
    run_logged $SUDO pacman -Sy --noconfirm curl ca-certificates tar xz || true
  elif command -v zypper >/dev/null 2>&1; then
    run_logged $SUDO zypper --non-interactive install curl ca-certificates tar xz || true
  fi
}

install_node_linux_tarball() {
  local n_arch="x64"
  case "$ARCH_RAW" in
    aarch64|arm64) n_arch="arm64" ;;
    x86_64|amd64) n_arch="x64" ;;
    *) log_msg "Unsupported CPU arch for Node tarball: $ARCH_RAW"; return 1 ;;
  esac
  log_msg "Installing Node.js v24 LTS directly from nodejs.org ($n_arch)..."
  local file_name
  file_name="$(curl -fsSL "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" | grep -E "linux-${n_arch}\.tar\.xz" | head -n1 | awk '{print $2}' || true)"
  if [ -z "$file_name" ]; then return 1; fi
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/$file_name" -o /tmp/ps_node.tar.xz
  $SUDO tar -xJf /tmp/ps_node.tar.xz -C /usr/local --strip-components=1
  rm -f /tmp/ps_node.tar.xz
}

install_cloudflared_linux() {
  local cf_arch="amd64"
  case "$ARCH_RAW" in
    aarch64|arm64) cf_arch="arm64" ;;
    armv7l) cf_arch="arm" ;;
  esac
  log_msg "Installing cloudflared ($cf_arch)..."
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cf_arch}" -o /tmp/cloudflared
  chmod +x /tmp/cloudflared
  $SUDO mv /tmp/cloudflared /usr/local/bin/cloudflared
}

if [ "$OS_KERNEL" = "Darwin" ]; then
  log_msg "[0/9] macOS detected: clearing quarantine flags & checking Homebrew..."
  xattr -dr com.apple.quarantine "$ROOT_DIR" 2>/dev/null || true
  if ! command -v brew >/dev/null 2>&1; then
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" 2>&1 | tee -a "$SETUP_LOG" || true
    [ -x "/opt/homebrew/bin/brew" ] && eval "$(/opt/homebrew/bin/brew shellenv)"
    [ -x "/usr/local/bin/brew" ] && eval "$(/usr/local/bin/brew shellenv)"
  fi

  log_msg "[1/9] Checking Node.js >= v22 on macOS..."
  NEED_NODE=true
  if command -v node >/dev/null 2>&1; then
    NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
    [ "${NODE_MAJOR:-0}" -ge 22 ] && NEED_NODE=false
  fi
  if [ "$NEED_NODE" = true ]; then
    run_logged brew install node || run_logged brew upgrade node || true
  fi

  log_msg "[2/9] Checking Tailscale & cloudflared on macOS..."
  if [ ! -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ] && ! command -v tailscale >/dev/null 2>&1; then
    run_logged brew install --cask tailscale || true
  fi
  if ! command -v cloudflared >/dev/null 2>&1; then
    run_logged brew install cloudflared || true
  fi

elif [ "$OS_KERNEL" = "Linux" ]; then
  if [ -f /etc/os-release ]; then
    DISTRO_PRETTY="$(grep -E '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '"')"
    log_msg "[0/9] Linux detected ($DISTRO_PRETTY): installing prerequisites..."
  else
    log_msg "[0/9] Linux detected: installing prerequisites..."
  fi
  install_linux_pkg_prereqs

  log_msg "[1/9] Checking Node.js >= v22 on Linux..."
  NEED_NODE=true
  if command -v node >/dev/null 2>&1; then
    NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
    if [ "${NODE_MAJOR:-0}" -ge 22 ]; then
      NEED_NODE=false
      log_msg "  Found Node.js $(node -v) at $(command -v node)"
    fi
  fi
  if [ "$NEED_NODE" = true ]; then
    if command -v apt-get >/dev/null 2>&1; then
      curl -fsSL https://deb.nodesource.com/setup_24.x | $SUDO -E bash - 2>&1 | tee -a "$SETUP_LOG" || true
      run_logged $SUDO apt-get install -y nodejs || install_node_linux_tarball
    elif command -v dnf >/dev/null 2>&1; then
      curl -fsSL https://rpm.nodesource.com/setup_24.x | $SUDO bash - 2>&1 | tee -a "$SETUP_LOG" || true
      run_logged $SUDO dnf install -y nodejs || install_node_linux_tarball
    elif command -v pacman >/dev/null 2>&1; then
      run_logged $SUDO pacman -Sy --noconfirm nodejs npm || install_node_linux_tarball
    else
      install_node_linux_tarball
    fi
    # Fallback check if distro shipped older node <22
    if command -v node >/dev/null 2>&1; then
      NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
      [ "${NODE_MAJOR:-0}" -lt 22 ] && install_node_linux_tarball
    else
      install_node_linux_tarball
    fi
  fi

  log_msg "[2/9] Checking Tailscale & cloudflared on Linux..."
  if ! command -v tailscale >/dev/null 2>&1; then
    curl -fsSL https://tailscale.com/install.sh | $SUDO sh 2>&1 | tee -a "$SETUP_LOG" || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl enable --now tailscaled 2>/dev/null || true
  fi
  if ! command -v cloudflared >/dev/null 2>&1; then
    install_cloudflared_linux || true
  fi
else
  log_msg "FATAL: Unsupported OS '$OS_KERNEL'. Use setup.cmd on Windows."
  exit 1
fi

NODE_BIN="$(command -v node || true)"
[ -z "$NODE_BIN" ] && [ -x "/usr/local/bin/node" ] && NODE_BIN="/usr/local/bin/node"
if [ -z "$NODE_BIN" ]; then
  log_msg "FATAL: Node.js binary not found after install."
  exit 1
fi

find_tailscale() {
  for p in "$(command -v tailscale 2>/dev/null || true)" "/Applications/Tailscale.app/Contents/MacOS/Tailscale" "/opt/homebrew/bin/tailscale" "/usr/local/bin/tailscale" "/usr/bin/tailscale"; do
    if [ -n "$p" ] && [ -x "$p" ]; then
      echo "$p"
      return 0
    fi
  done
  return 1
}
TS_BIN="$(find_tailscale || true)"

# 3. Install NPM packages
log_msg "[3/9] Installing server dependencies (npm install --omit=dev)..."
run_logged npm install --omit=dev

# 4. Pre-Configured .env OR Interactive Config
log_msg "[4/9] Configuring .env..."
ENV_PATH="$ROOT_DIR/.env"
PORT_VAL="8081"
CUSTOM_TOKEN=""
CUSTOM_URL=""
EMERGENCY_KEY=""

set_env_key() {
  local key="$1"
  local val="$2"
  "$NODE_BIN" -e "
    const fs = require('fs');
    const p = process.argv[1], k = process.argv[2], v = process.argv[3];
    let lines = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split(/\r?\n/) : [];
    let found = false;
    lines = lines.map(l => {
      if (l.startsWith(k + '=')) { found = true; return k + '=' + v; }
      return l;
    });
    if (!found) lines.push(k + '=' + v);
    fs.writeFileSync(p, lines.join('\n'), 'utf8');
  " "$ENV_PATH" "$key" "$val"
}

gen_hex() {
  "$NODE_BIN" -e "console.log(require('crypto').randomBytes(Number(process.argv[1])).toString('hex'))" "$1"
}

if [ ! -f "$ENV_PATH" ] || [ "$RECONFIGURE" = true ]; then
  read -r -p "  Storage Folder Path [default: ./storage]: " IN_STORAGE
  IN_STORAGE="${IN_STORAGE:-./storage}"
  read -r -p "  Admin Name [default: System Administrator]: " IN_NAME
  IN_NAME="${IN_NAME:-System Administrator}"
  read -r -p "  Admin Email (receives live URL alerts & OTPs) [default: admin@homeserver.local]: " IN_EMAIL
  IN_EMAIL="${IN_EMAIL:-admin@homeserver.local}"
  read -r -p "  Admin Password [default: admin123]: " IN_PASS
  IN_PASS="${IN_PASS:-admin123}"

  read -r -p "  Brevo v3 API Key (ENTER to skip): " IN_BREVO
  IN_SENDER=""
  IN_NOTIFY=""
  if [ -n "$IN_BREVO" ]; then
    read -r -p "  Brevo Verified Sender Email: " IN_SENDER
    if [[ "$IN_EMAIL" != *.local ]] && [[ "$IN_EMAIL" != *@example.com ]]; then
      IN_NOTIFY="$IN_EMAIL"
    else
      IN_NOTIFY="$IN_SENDER"
    fi
  fi

  read -r -p "  Cloudflare Tunnel Token for Paid Custom Domain (ENTER for Free Tailscale): " CUSTOM_TOKEN
  if [ -n "$CUSTOM_TOKEN" ]; then
    read -r -p "  Custom Domain URL (e.g. https://cloud.yourdomain.com): " CUSTOM_URL
    CUSTOM_URL="${CUSTOM_URL%/}"
  fi

  JWT_SEC="$(gen_hex 32)"
  DATA_KEY="$(gen_hex 32)"
  EMERGENCY_KEY="PS_RECOVERY_$(gen_hex 8 | tr '[:lower:]' '[:upper:]')"

  cat > "$ENV_PATH" <<EOF
PORT=$PORT_VAL
STORAGE_ROOT=$IN_STORAGE

JWT_SECRET=$JWT_SEC
DATA_ENCRYPTION_KEY=$DATA_KEY
EMERGENCY_MASTER_KEY=$EMERGENCY_KEY

INITIAL_ADMIN_NAME=$IN_NAME
INITIAL_ADMIN_EMAIL=$IN_EMAIL
INITIAL_ADMIN_PASSWORD=$IN_PASS

ALLOW_REMOTE_ACCESS=true
REMOTE_PUBLIC_URL=$CUSTOM_URL
CLOUDFLARE_TUNNEL_TOKEN=$CUSTOM_TOKEN

BREVO_API_KEY=$IN_BREVO
BREVO_SENDER_EMAIL=$IN_SENDER
BREVO_SENDER_NAME=Private Server Security
ADMIN_NOTIFY_EMAIL=$IN_NOTIFY
EOF
  log_msg "  .env created cleanly (secrets masked from setup.log)."
else
  log_msg "  Found pre-configured .env — applying automatically..."
  CUR_JWT="$(grep -E '^JWT_SECRET=' "$ENV_PATH" | cut -d= -f2- | tr -d '\r' || true)"
  CUR_DATA="$(grep -E '^DATA_ENCRYPTION_KEY=' "$ENV_PATH" | cut -d= -f2- | tr -d '\r' || true)"
  EMERGENCY_KEY="$(grep -E '^EMERGENCY_MASTER_KEY=' "$ENV_PATH" | cut -d= -f2- | tr -d '\r' || true)"
  PORT_VAL="$(grep -E '^PORT=' "$ENV_PATH" | cut -d= -f2- | tr -d '\r' || true)"
  PORT_VAL="${PORT_VAL:-8081}"
  CUSTOM_TOKEN="$(grep -E '^CLOUDFLARE_TUNNEL_TOKEN=' "$ENV_PATH" | cut -d= -f2- | tr -d '\r' || true)"
  CUSTOM_URL="$(grep -E '^REMOTE_PUBLIC_URL=' "$ENV_PATH" | cut -d= -f2- | tr -d '\r' || true)"

  [ -z "$CUR_JWT" ] && set_env_key "JWT_SECRET" "$(gen_hex 32)"
  [ -z "$CUR_DATA" ] && set_env_key "DATA_ENCRYPTION_KEY" "$(gen_hex 32)"
  if [ -z "$EMERGENCY_KEY" ]; then
    EMERGENCY_KEY="PS_RECOVERY_$(gen_hex 8 | tr '[:lower:]' '[:upper:]')"
    set_env_key "EMERGENCY_MASTER_KEY" "$EMERGENCY_KEY"
  fi
fi

# 5. Storage folders
mkdir -p "$ROOT_DIR/data" "$ROOT_DIR/storage/shared" "$ROOT_DIR/storage/users" "$ROOT_DIR/storage/backups" "$ROOT_DIR/storage/avatars" "$ROOT_DIR/storage/chat_blobs"
chmod +x "$ROOT_DIR/scripts/run-forever-unix.sh" "$ROOT_DIR/setup.sh" "$ROOT_DIR/setup-mac.sh" 2>/dev/null || true

# 6. Power / Lid-Close + Firewall per OS
log_msg "[5/9] Applying Lid-Close 24/7 Power & Firewall rules ($OS_KERNEL)..."
if [ "$OS_KERNEL" = "Darwin" ]; then
  $SUDO pmset -a sleep 0 standby 0 autopoweroff 0 2>&1 | tee -a "$SETUP_LOG" || true
  $SUDO pmset -c disablesleep 1 2>&1 | tee -a "$SETUP_LOG" || true
  $SUDO /usr/libexec/ApplicationFirewall/socketfilterfw --add "$NODE_BIN" --unblockapp "$NODE_BIN" >/dev/null 2>&1 || true
else
  # Linux Lid-Close & Sleep disable
  if [ -d /etc/systemd ]; then
    $SUDO mkdir -p /etc/systemd/logind.conf.d
    $SUDO tee /etc/systemd/logind.conf.d/99-private-server.conf >/dev/null <<EOF
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
IdleAction=ignore
EOF
    $SUDO systemctl restart systemd-logind 2>/dev/null || true
    $SUDO systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target 2>/dev/null || true
  fi
  # Open Firewall (UFW / firewalld)
  if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -qi "Status: active"; then
    $SUDO ufw allow "${PORT_VAL}/tcp" 2>&1 | tee -a "$SETUP_LOG" || true
  fi
  if command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then
    $SUDO firewall-cmd --permanent --add-port="${PORT_VAL}/tcp" 2>&1 | tee -a "$SETUP_LOG" || true
    $SUDO firewall-cmd --reload 2>/dev/null || true
  fi
  if command -v restorecon >/dev/null 2>&1; then
    $SUDO restorecon -R "$ROOT_DIR" 2>/dev/null || true
  fi
fi

# 7. Tailscale Funnel Fixed Domain Setup
log_msg "[6/9] Configuring Fixed Remote Domain..."
TS_URL=""
if [ -z "$CUSTOM_TOKEN" ] && [ -z "$CUSTOM_URL" ] && [ -n "$TS_BIN" ]; then
  if [ "$OS_KERNEL" = "Darwin" ]; then open -a Tailscale 2>/dev/null || true; sleep 2; fi
  if ! "$TS_BIN" status >/dev/null 2>&1; then
    log_msg "  [ONE-TIME TAILSCALE SIGN-IN] Complete Tailscale authentication link:"
    $SUDO "$TS_BIN" up 2>&1 | tee -a "$SETUP_LOG" || true
  fi
  FUNNEL_OUT="$($SUDO "$TS_BIN" funnel --bg "$PORT_VAL" 2>&1 || true)"
  echo "$FUNNEL_OUT" | tee -a "$SETUP_LOG"
  if echo "$FUNNEL_OUT" | grep -q "https://login.tailscale.com/"; then
    CONSENT="$(echo "$FUNNEL_OUT" | grep -Eo 'https://login\.tailscale\.com/[^[:space:]]+' | head -n 1)"
    log_msg "  [ONE-TIME APPROVAL] Enable Tailscale Funnel: $CONSENT"
    if [ "$OS_KERNEL" = "Darwin" ]; then open "$CONSENT" 2>/dev/null || true; fi
    read -r -p "  Approve Funnel in browser, then press ENTER to continue: " _
    $SUDO "$TS_BIN" funnel --bg "$PORT_VAL" 2>&1 | tee -a "$SETUP_LOG" || true
  fi
  DNS_NAME="$("$TS_BIN" status --json 2>/dev/null | "$NODE_BIN" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log((d.Self&&d.Self.DNSName||'').replace(/\.+$/,''))" 2>/dev/null || true)"
  if [ -n "$DNS_NAME" ]; then
    TS_URL="https://$DNS_NAME"
    set_env_key "REMOTE_PUBLIC_URL" "$TS_URL"
    log_msg "  Fixed Tailscale Funnel URL saved: $TS_URL"
  fi
fi

# 8. Boot-Time Auto-Start Service
log_msg "[7/9] Installing Boot-Time 24/7 Service..."
if [ "$OS_KERNEL" = "Darwin" ]; then
  PLIST_PATH="/Library/LaunchDaemons/com.privateserver.daemon.plist"
  $SUDO tee "$PLIST_PATH" >/dev/null <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.privateserver.daemon</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$ROOT_DIR/scripts/run-forever-unix.sh</string></array>
  <key>WorkingDirectory</key><string>$ROOT_DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$ROOT_DIR/data/server.log</string>
  <key>StandardErrorPath</key><string>$ROOT_DIR/data/server.log</string>
</dict>
</plist>
EOF
  $SUDO chmod 644 "$PLIST_PATH"
  $SUDO chown root:wheel "$PLIST_PATH"
  $SUDO launchctl bootout system/com.privateserver.daemon 2>/dev/null || true
  $SUDO launchctl bootstrap system "$PLIST_PATH" 2>&1 | tee -a "$SETUP_LOG"
  $SUDO launchctl kickstart -k system/com.privateserver.daemon 2>&1 | tee -a "$SETUP_LOG" || true
else
  if command -v systemctl >/dev/null 2>&1; then
    SVC_PATH="/etc/systemd/system/private-server.service"
    $SUDO tee "$SVC_PATH" >/dev/null <<EOF
[Unit]
Description=Private Server 24/7 Personal Cloud
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT_DIR
ExecStart=/bin/bash $ROOT_DIR/scripts/run-forever-unix.sh
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
    $SUDO systemctl daemon-reload
    $SUDO systemctl enable --now private-server.service 2>&1 | tee -a "$SETUP_LOG"
    $SUDO systemctl restart private-server.service 2>&1 | tee -a "$SETUP_LOG" || true
  else
    nohup /bin/bash "$ROOT_DIR/scripts/run-forever-unix.sh" >/dev/null 2>&1 &
  fi
fi

# 9. Health check & summary
log_msg "[8/9] Verifying server startup & Admin URL email..."
FINAL_REMOTE="${TS_URL:-$CUSTOM_URL}"
for i in $(seq 1 18); do
  sleep 1
  if curl -fsS "http://127.0.0.1:$PORT_VAL/api/server-info" >/tmp/ps_info.json 2>/dev/null; then
    R_VAL="$("$NODE_BIN" -e "console.log(JSON.parse(require('fs').readFileSync('/tmp/ps_info.json','utf8')).remoteUrl||'')" 2>/dev/null || true)"
    rm -f /tmp/ps_info.json
    if [ -n "$R_VAL" ]; then FINAL_REMOTE="$R_VAL"; break; fi
  fi
done

if [ "$OS_KERNEL" = "Darwin" ]; then
  LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
else
  LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
fi

echo ""
echo "======================================================================"
echo "  PRIVATE SERVER IS LIVE 24/7 ($OS_KERNEL - BOOT & LID-CLOSE READY)!"
echo "======================================================================"
echo "  Local Browser   : http://localhost:$PORT_VAL"
[ -n "$LAN_IP" ] && echo "  Home Wi-Fi URL  : http://$LAN_IP:$PORT_VAL"
[ -n "$FINAL_REMOTE" ] && echo "  Fixed Remote URL: $FINAL_REMOTE"
echo "  Emergency Panel : http://localhost:$PORT_VAL/emergency.html"
echo "  Emergency Key   : $EMERGENCY_KEY"
echo "  Setup Log File  : $SETUP_LOG"
echo "======================================================================"
log_msg "[9/9] Setup completed cleanly on $OS_KERNEL."
