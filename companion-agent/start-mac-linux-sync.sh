#!/usr/bin/env bash
# Private Server - macOS & Linux Live Sync Agent

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

echo "======================================================================"
echo "          Private Server - Mac & Linux Device Sync Agent"
echo "======================================================================"
echo ""

if ! command -v node &> /dev/null; then
    echo "[ERROR] Node.js is not found."
    echo "Please install Node.js (brew install node on Mac, or apt install nodejs on Linux)."
    exit 1
fi

mkdir -p SyncFolder
echo "Starting Live Continuous File Synchronizer..."
echo "Files placed in $SCRIPT_DIR/SyncFolder will sync live to Private Server."
echo ""

node sync-agent.js
