# Private Server — Complete A-to-Z Setup, Deployment & Operations Guide

A self-hosted, zero-cloud-dependency personal cloud server featuring:
- **SQLite WAL Database + RAM Cache** ([`server/sqlite-store.js`](server/sqlite-store.js), [`server/db.js`](server/db.js)) — high-concurrency indexed storage with in-memory session & user caching and AES-256-GCM at-rest row encryption.
- **Unlimited Streaming AES-256-GCM File Encryption** ([`server/security.js`](server/security.js)) — video & audio stay unencrypted for native `206 Partial Content` Range streaming, while **every other file** (PDFs, text, images, documents, ZIPs, APKs of **any size**) is encrypted at rest (`HPHC_GCM1` up to 32 MB, chunked authenticated `HPHC_STR1` for >32 MB with ~1 MB RAM usage).
- **Live Devices WebSocket RPC** ([`server/ws-rpc.js`](server/ws-rpc.js)) — stream phone & PC file managers directly in real time with **zero server storage**, including Rename Device, Pause/Resume Sync (`423 Locked`), and shared device access.
- **End-to-End Encrypted Chat (`tweetnacl`)** — Personal Notes, Direct 1-on-1 chats, Encrypted Groups (group photo DP, admin controls, delivery/read ticks, encrypted file attachments).
- **Wireless & Remote Anywhere Access** ([`server/remote-tunnel.js`](server/remote-tunnel.js)) — works over Home Wi-Fi, Hotspot, **Free Fixed Tailscale Funnel** (`https://<laptop>.<tailnet>.ts.net`), **Cloudflare Tunnel**, or **Paid Custom Domain**, with automatic Admin email alerts via **Brevo**.
- **24/7 Boot Auto-Start & Lid-Close Operation** — native installers for **Windows**, **macOS**, and **Linux** with masked setup diagnostics (`data/setup.log`).

---

## Table of Contents
1. [System Requirements](#1-system-requirements)
2. [Pre-Setup Configuration (`.env` Field-by-Field Reference)](#2-pre-setup-configuration-env-reference)
3. [Windows Laptop Setup (`C:\PrivateServer`) — Two-Prompt Flow](#3-windows-laptop-setup-cprivateserver)
4. [macOS Laptop / Mac Mini Setup (`~/PrivateServer`)](#4-macos-setup-privateserver)
5. [Linux Laptop / Server Setup (`~/PrivateServer`)](#5-linux-setup-privateserver)
6. [Remote Anywhere Access (Tailscale Fixed URL vs Custom Paid Domain)](#6-remote-access-tailscale-funnel--custom-paid-domain)
7. [Brevo Email Setup (Admin Live-URL Alerts & 2FA Login OTP)](#7-brevo-email-setup-alerts--2fa-otp)
8. [Mobile App (Android) & PC Live Sync Agent Setup](#8-android-app--pc-live-sync-agent)
9. [Emergency Recovery, Offline Disk Decryption & Disaster Backups](#9-emergency-console-offline-recovery--backups)
10. [Upgrading Drives, Updating Config & Troubleshooting Logs](#10-upgrades-maintenance--troubleshooting)

---

## 1. System Requirements

| Component | Minimum (5–15 Users) | Recommended (50–100+ Concurrent Users / HD Streaming) |
| :--- | :--- | :--- |
| **OS** | Windows 10/11, macOS 12+, or Ubuntu/Debian/Fedora/Arch/SUSE | Windows 10/11 Pro, macOS, or Ubuntu LTS |
| **Runtime** | **Node.js v22+ / v24 LTS** *(auto-installed by setup)* | **Node.js v24 LTS** |
| **CPU / RAM** | Dual-core, 4 GB RAM | 6–8+ core CPU, 16–32 GB RAM |
| **Disk** | SSD / HDD (`STORAGE_ROOT` configurable to external drive) | **NVMe SSD** |
| **Network** | Wi-Fi / Hotspot / Internet | Gigabit Ethernet on server + Wi-Fi 6/6E router for heavy local video streaming |

---

## 2. Pre-Setup Configuration (`.env` Reference)

Copy `.env.example` to `.env` before running setup (or let `setup.cmd` / `setup.sh` ask interactively).

| Variable | Required? | Purpose & Default |
| :--- | :---: | :--- |
| `PORT` | Yes | HTTP & WebSocket port. Default: `8081` |
| `STORAGE_ROOT` | Yes | Where Private/Shared/Backup/Chat files live (`./storage` or e.g. `D:/ServerData`) |
| `JWT_SECRET` | Auto | 64-hex signing key. **Leave blank** — setup auto-generates securely |
| `DATA_ENCRYPTION_KEY` | Auto | 64-hex AES-256-GCM key for DB & vault files. **Leave blank** — auto-generated |
| `EMERGENCY_MASTER_KEY` | Auto | Local Emergency Console key (`PS_RECOVERY_...`). **Leave blank** — auto-generated |
| `INITIAL_ADMIN_NAME` | Yes | First admin display name (`System Administrator`) |
| `INITIAL_ADMIN_EMAIL` | Yes | Admin login email (use a real email to also receive alerts & OTPs) |
| `INITIAL_ADMIN_PASSWORD` | Yes | Admin initial password (change anytime after login) |
| `ALLOW_REMOTE_ACCESS` | Yes | `true` = LAN + Internet/Tunnels allowed (`emergency.html` stays local-only). Set `false` for strict LAN-only mode |
| `REMOTE_PUBLIC_URL` | Optional | Auto-filled by Tailscale Funnel (`https://laptop.tailnet.ts.net`) OR enter your custom domain (`https://cloud.yourdomain.com`) |
| `CLOUDFLARE_TUNNEL_TOKEN` | Optional | Token from Cloudflare Zero Trust for a **Paid Custom Domain** |
| `BREVO_API_KEY` | Optional | Brevo v3 API key (`xkeysib-...`) for sending 2FA OTPs & Live URL emails |
| `BREVO_SENDER_EMAIL` | Optional | Verified sender email address in your Brevo dashboard |
| `BREVO_SENDER_NAME` | Optional | Sender display name (`Private Server Security`) |
| `ADMIN_NOTIFY_EMAIL` | Optional | Target inbox for Live URL alerts (auto-falls back to `INITIAL_ADMIN_EMAIL` or `BREVO_SENDER_EMAIL`) |

---

## 3. Windows Laptop Setup (`C:\PrivateServer`)

### Prompt 1 — Clone into `C:\PrivateServer` & Configure `.env`
Open **Command Prompt (CMD)** on the target Windows laptop and run:
```cmd
git clone <YOUR_GITHUB_REPO_URL> C:\PrivateServer && copy C:\PrivateServer\.env.example C:\PrivateServer\.env && notepad C:\PrivateServer\.env
```
Fill in your Admin credentials, `STORAGE_ROOT`, Brevo keys, and (optional) Custom Domain inside Notepad, then **Save (`Ctrl+S`)** and close Notepad. *(Leave `JWT_SECRET`, `DATA_ENCRYPTION_KEY`, and `EMERGENCY_MASTER_KEY` blank.)*

### Prompt 2 — Run Complete Automatic Setup
```cmd
C:\PrivateServer\setup.cmd
```
**Everything `setup.cmd` ([`scripts/setup-server.ps1`](scripts/setup-server.ps1)) automates:**
1. **Fixes Windows Restrictions:** Unblocks files (`Unblock-File`), sets `ExecutionPolicy RemoteSigned`, and enables NTFS Long Paths (`LongPathsEnabled = 1`).
2. **Installs Missing Tools (with Direct Official Fallbacks):** Checks **Node.js v22+ LTS**, **Tailscale**, **Cloudflare Tunnel (`cloudflared`)**, and **Git**. Uses `winget` first and automatically falls back to direct MSI/EXE downloads if `winget` is missing or blocked.
3. **Installs Dependencies & Keys:** Runs `npm install --omit=dev`, initializes `data/` & `storage/`, and fills blank cryptographic keys in `.env`.
4. **24/7 Lid-Close Power Config (`powercfg`):** Sets `LIDACTION = 0` (**Do Nothing** when laptop lid closes on both AC & Battery) and disables AC sleep/hibernate timeouts.
5. **Firewall & Network:** Switches Wi-Fi/Ethernet profile to `Private` and opens port `8081`, `node.exe`, and `cloudflared.exe` across all firewall profiles.
6. **Tailscale Funnel Fixed Domain:** Connects Tailscale (`tailscale up` + 1-click browser Funnel approval if needed) and saves `REMOTE_PUBLIC_URL=https://<laptop>.<tailnet>.ts.net` into `.env`.
7. **24/7 Boot Auto-Start Service:** Registers Windows Scheduled Task **`PrivateServer24x7`** running [`scripts/run-forever.cmd`](scripts/run-forever.cmd) as **`SYSTEM`** **`AtStartup`** (auto-starts after shutdown/power cut **before Windows login**, runs on AC or battery, auto-restarts in 3s on exit).
8. **Emails Admin via Brevo** with the live Fixed Remote URL + Home Wi-Fi LAN URL and saves masked setup logs to `data\setup.log`.

*(Re-run `C:\PrivateServer\setup.cmd --reconfigure` anytime to edit `.env` interactively.)*

---

## 4. macOS Setup (`~/PrivateServer`)

### Step 1 — Clone & Configure `.env`
```bash
git clone <YOUR_GITHUB_REPO_URL> ~/PrivateServer && cp ~/PrivateServer/.env.example ~/PrivateServer/.env && open -e ~/PrivateServer/.env
```
Edit & Save `.env`.

### Step 2 — Run Unified OS-Detecting Setup
```bash
chmod +x ~/PrivateServer/setup.sh && ~/PrivateServer/setup.sh
```
**What `setup.sh` automatically does on `Darwin` (macOS):**
- Clears `com.apple.quarantine` attributes (`xattr -dr`).
- Installs Homebrew (if missing), **Node.js v22+**, **Tailscale**, and **`cloudflared`**, plus `npm install --omit=dev`.
- Configures `pmset` (`sleep 0`, `standby 0`, `autopoweroff 0`, AC `disablesleep 1`) so Mac stays awake with the lid closed while plugged in, and allows `node` in Application Firewall.
- Enables Tailscale Funnel (`tailscale funnel --bg 8081`) and saves `REMOTE_PUBLIC_URL` in `.env`.
- Registers & loads `/Library/LaunchDaemons/com.privateserver.daemon.plist` (`RunAtLoad` + `KeepAlive`, runs on boot before login) and emails Admin via Brevo.

---

## 5. Linux Setup (`~/PrivateServer`)

Supports **Ubuntu / Debian (`apt-get`)**, **Fedora / RHEL / Rocky / Alma (`dnf` / `yum`)**, **Arch / Manjaro (`pacman`)**, and **openSUSE (`zypper`)**.

### Step 1 — Clone & Configure `.env`
```bash
git clone <YOUR_GITHUB_REPO_URL> ~/PrivateServer && cp ~/PrivateServer/.env.example ~/PrivateServer/.env && nano ~/PrivateServer/.env
```

### Step 2 — Run Unified OS-Detecting Setup
```bash
chmod +x ~/PrivateServer/setup.sh && ~/PrivateServer/setup.sh
```
*(Or on any OS where Node.js is already present: `node setup.js` or `npm run setup`.)*

**What `setup.sh` automatically does on `Linux`:**
- Installs `curl`, `ca-certificates`, `gnupg`, `tar`, `xz-utils`, **Node.js v24 LTS** (via NodeSource or direct official `.tar.xz` fallback), **Tailscale**, and **`cloudflared`**.
- Disables laptop lid-close sleep via `/etc/systemd/logind.conf.d/99-private-server.conf` (`HandleLidSwitch=ignore`) and masks `sleep.target`, `suspend.target`, `hibernate.target`, `hybrid-sleep.target`.
- Opens TCP port `8081` in active `ufw` or `firewalld` and applies SELinux context (`restorecon`).
- Configures Tailscale Funnel (`tailscale funnel --bg 8081`), installs & starts **`/etc/systemd/system/private-server.service`** (`WantedBy=multi-user.target`, `Restart=always`), and emails Admin via Brevo.

---

## 6. Remote Access: Tailscale Funnel & Custom Paid Domain

### Automatic Mode Priority ([`server/remote-tunnel.js`](server/remote-tunnel.js))
1. **Paid Custom Domain (`CLOUDFLARE_TUNNEL_TOKEN` set in `.env`):** Launches Cloudflare Named Tunnel (`cloudflared tunnel --no-autoupdate run --token ...`).
2. **Fixed Domain (`REMOTE_PUBLIC_URL` set in `.env`):** Uses Tailscale Funnel (`*.ts.net`) or custom reverse-proxy domain directly.
3. **Auto-Detected Tailscale Funnel:** If Tailscale is signed in, enables `tailscale funnel --bg <PORT>`.
4. **Zero-Account Fallback (`trycloudflare.com`):** Starts Cloudflare Quick Tunnel automatically if neither Tailscale nor Named Tunnel is configured *(note: Quick Tunnel URL changes on reboot, caps single uploads at 100 MB, and buffers SSE)*.

### Upgrading Later to Your Own Paid Custom Domain (Zero Code Changes)
When you buy a custom domain (e.g., `yourdomain.com`) from GoDaddy/Namecheap/Hostinger:
1. Add the domain to a free **Cloudflare** account and copy the **2 Cloudflare Nameservers** (`xxx.ns.cloudflare.com`) into your domain registrar's DNS settings.
2. In **Cloudflare Zero Trust → Networks → Tunnels**, create a `Cloudflared` tunnel, copy the **Tunnel Token**, and under **Public Hostname** route `cloud.yourdomain.com` → **Service Type: `HTTP`**, **URL: `127.0.0.1:8081`**.
3. Open `.env` on your server and update only these 2 lines, then restart the service:
   ```env
   REMOTE_PUBLIC_URL=https://cloud.yourdomain.com
   CLOUDFLARE_TUNNEL_TOKEN=eyJhIjo...your_token...
   ```
   The server switches automatically, updates Phone Connection Links, and emails Admin the new URL.

---

## 7. Brevo Email Setup (Alerts & 2FA OTP)

1. Create a free account at **brevo.com**.
2. Go to **SMTP & API → API Keys → Generate a new API key** (`xkeysib-...`) → set `BREVO_API_KEY=` in `.env`.
3. Go to **Senders, Domains & IPs → Senders**, add and verify your sender email → set `BREVO_SENDER_EMAIL=` in `.env`.
4. **Automatic Admin Live-URL Email:** Whenever the remote HTTPS URL activates or changes, the server emails `ADMIN_NOTIFY_EMAIL` (or real `INITIAL_ADMIN_EMAIL` / `BREVO_SENDER_EMAIL`).
5. **Per-User 2FA OTP:** In the Web Admin Center → User Management, toggle **OTP** ON for any user with a real email address. *(If `BREVO_API_KEY` is blank, OTP prints in `data/server.log` dev mode.)*

---

## 8. Android App & PC Live Sync Agent

- **Android App ([`public/downloads/Private-Server.apk`](public/downloads/Private-Server.apk)):**
  - Download directly from `http://<LAN_IP>:8081/downloads/Private-Server.apk` (or from `Phone Connection Links` in the Web UI).
  - Supports **Home Wi-Fi**, **Hotspot (`192.168.137.1:8081`)**, **USB ADB (`127.0.0.1:8081`)**, and **Automatic Remote HTTPS/WSS Failover** (`/api/server-info` auto-saves your `.ts.net` / custom domain URL).
  - Includes `:live` background service (`LiveSyncService`), `MANAGE_EXTERNAL_STORAGE` (Full Phone File Manager), and `BootReceiver` auto-reconnect.
- **PC / Mac / Linux Live Sync Agent ([`companion-agent/`](companion-agent/)):**
  - Download pre-configured from the **Link Device** modal inside the Web UI or run [`companion-agent/sync-agent.js`](companion-agent/sync-agent.js) for 24/7 PC drive/folder streaming.

---

## 9. Emergency Console, Offline Recovery & Backups

### Local Physical Host Emergency Console
- Open **`http://localhost:8081/emergency.html`** **on the server machine itself** *(strictly blocked with `403` through Cloudflare Tunnel / Tailscale Funnel / LAN via `isDirectLocalLoopback`)*.
- Unlock using `EMERGENCY_MASTER_KEY` from `.env` to reset any password, promote/demote roles, suspend/activate accounts, inspect audit logs, or download a **Decrypted Full System ZIP**.

### Offline Disk Vault Recovery (No Login / Server Stopped)
If the server won't start or you move the storage drive to another machine, copy `.env` + `storage/` and run:
```cmd
node scripts/recover-vault.js --out C:\RecoveredFiles
```
Decrypts all `HPHC_GCM1` and `HPHC_STR1` Private/Backup files alongside Shared files directly to readable files using ~1 MB RAM.

### Full Server & E2EE Chat Disaster Backup
Chats are client-side End-to-End Encrypted (`tweetnacl`). To preserve/migrate all accounts, chats, chat attachments, and vault files to a brand new machine, keep a backup of:
1. `.env` (`DATA_ENCRYPTION_KEY`, `JWT_SECRET`)
2. `data/` (`app.db`, `app.db-wal`, `app.db-shm`)
3. `storage/` (`shared/`, `users/`, `backups/`, `chat_blobs/`, `avatars/`)

---

## 10. Upgrades, Maintenance & Troubleshooting

- **Expand Storage Drive:** Edit `STORAGE_ROOT=D:/PrivateServerData` in `.env` and restart the service.
- **Setup Issues / Customer Support Logs:** Share **`data/setup.log`** — every step, OS check, package install, firewall rule, and error stack is recorded there with **all passwords, API keys, and tokens masked**.
- **Runtime Logs:** Check **`data/server.log`**.
- **Restart Background Service:**
  - **Windows:** `schtasks /End /TN PrivateServer24x7` then `schtasks /Run /TN PrivateServer24x7`
  - **macOS:** `sudo launchctl kickstart -k system/com.privateserver.daemon`
  - **Linux:** `sudo systemctl restart private-server.service`
