# Private Server - Device Sync Agent (Windows / Mac / Linux / Mobile)

Sync any computer or phone live with your Private Server.

## Mobile Sync (Android / iPhone)
1. Open the Private Server app or `http://192.168.137.1:8081` (Hotspot) / `http://127.0.0.1:8081` (USB) on your phone.
2. Go to **Connected Devices**.
3. Tap **"Link & Sync Phone"**.
4. Select entire folders (DCIM, Downloads, Documents, etc.).
5. Files are scanned and continuously synced to your encrypted device vault!

---

## Windows PC / Laptop Sync
1. Copy this `companion-agent` folder to your Windows PC.
2. Double-click `Start-Windows-Sync.bat`.
3. Drop any files or folders into `SyncFolder` — they will automatically sync to Private Server live!

---

## Mac & Linux Sync
1. Open Terminal in the `companion-agent` directory.
2. Run:
   ```bash
   chmod +x start-mac-linux-sync.sh
   ./start-mac-linux-sync.sh
   ```
3. Drop files into `SyncFolder` to sync live!
