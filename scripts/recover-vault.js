#!/usr/bin/env node
/**
 * Offline Vault & Storage Recovery Tool
 * Recovers uploaded Private, Shared, and Backup files directly from disk
 * even if login is unavailable or the server app is offline.
 *
 * Usage:
 *   node scripts/recover-vault.js
 *   node scripts/recover-vault.js --src ./storage --out D:/RecoveredFiles
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const security = require('../server/security');

function parseArg(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const rootDir = path.join(__dirname, '..');
const defaultStorage = process.env.STORAGE_ROOT
  ? (path.isAbsolute(process.env.STORAGE_ROOT) ? process.env.STORAGE_ROOT : path.resolve(rootDir, process.env.STORAGE_ROOT))
  : path.join(rootDir, 'storage');

const srcDir = path.resolve(parseArg('--src', defaultStorage));
const outDir = path.resolve(parseArg('--out', path.join(rootDir, `recovered_${Date.now()}`)));

if (!fs.existsSync(srcDir)) {
  console.error(`Source storage folder not found: ${srcDir}`);
  process.exit(1);
}

const stats = { decrypted: 0, copied: 0, failed: 0 };
const RECOVERABLE_SUBDIRS = ['users', 'shared', 'backups', 'avatars', 'devices'];

async function recoverTree(currentSrc, currentOut) {
  if (!fs.existsSync(currentSrc)) return;
  fs.mkdirSync(currentOut, { recursive: true });
  for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
    const srcPath = path.join(currentSrc, entry.name);
    const dstPath = path.join(currentOut, entry.name);
    if (entry.isDirectory()) {
      await recoverTree(srcPath, dstPath);
    } else if (entry.isFile()) {
      try {
        if (security.isFileEncryptedAtRest(srcPath)) {
          await security.decryptFileToPathAsync(srcPath, dstPath);
          stats.decrypted++;
        } else {
          fs.copyFileSync(srcPath, dstPath);
          stats.copied++;
        }
      } catch (err) {
        stats.failed++;
        console.error(`[FAIL] ${srcPath}: ${err.message}`);
      }
    }
  }
}

(async () => {
  console.log('=======================================================');
  console.log('  Private Server - Offline Storage Recovery Tool');
  console.log('=======================================================');
  console.log('Source Storage:', srcDir);
  console.log('Output Folder :', outDir);

  for (const sub of RECOVERABLE_SUBDIRS) {
    const s = path.join(srcDir, sub);
    if (fs.existsSync(s)) {
      await recoverTree(s, path.join(outDir, sub));
    }
  }

  console.log('-------------------------------------------------------');
  console.log(`Recovered Decrypted Files: ${stats.decrypted}`);
  console.log(`Copied Unencrypted Files : ${stats.copied}`);
  console.log(`Failed Files             : ${stats.failed}`);
  console.log('Done! All recovered files are saved in:', outDir);
})();
