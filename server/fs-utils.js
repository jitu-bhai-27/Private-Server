'use strict';
// [OPT] Non-blocking, cached directory-size + small async helpers.
const fs = require('fs');
const path = require('path');

const DIR_SIZE_TTL_MS = 30 * 1000;
const MAX_CACHE_ENTRIES = 5000;
const dirSizeCache = new Map(); // absPath -> { bytes, ts, refreshing }

function scanDirSizeSync(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  try {
    for (const f of fs.readdirSync(dirPath)) {
      const p = path.join(dirPath, f);
      const stat = fs.statSync(p);
      total += stat.isDirectory() ? scanDirSizeSync(p) : stat.size;
    }
  } catch (e) {}
  return total;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = [];
  const run = async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  };
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(run());
  await Promise.all(workers);
  return results;
}

async function scanDirSizeAsync(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { continue; }
    const files = [];
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p); else files.push(p);
    }
    const sizes = await mapLimit(files, 64, (f) => fs.promises.stat(f).then(s => s.size, () => 0));
    for (const n of sizes) total += n;
  }
  return total;
}

function refresh(key, entry) {
  entry.refreshing = true;
  scanDirSizeAsync(key)
    .then((b) => { entry.bytes = b; entry.ts = Date.now(); })
    .catch(() => {})
    .finally(() => { entry.refreshing = false; });
}

// Same signature as the old blocking function. First call per folder scans once;
// afterwards it returns instantly and refreshes in the background (stale-while-revalidate).
function calculateDirSize(dirPath) {
  const key = path.resolve(dirPath);
  const hit = dirSizeCache.get(key);
  const now = Date.now();
  if (hit) {
    if (now - hit.ts > DIR_SIZE_TTL_MS && !hit.refreshing) refresh(key, hit);
    return hit.bytes;
  }
  if (dirSizeCache.size >= MAX_CACHE_ENTRIES) dirSizeCache.delete(dirSizeCache.keys().next().value);
  const bytes = scanDirSizeSync(key);
  dirSizeCache.set(key, { bytes, ts: now, refreshing: false });
  return bytes;
}

// After upload / delete: update every cached ancestor folder instantly.
function adjustAncestors(filePath, delta) {
  if (!delta) return;
  const p = path.resolve(filePath);
  for (const [key, entry] of dirSizeCache) {
    if (p === key || p.startsWith(key + path.sep)) entry.bytes = Math.max(0, entry.bytes + delta);
  }
}

// Warm the cache in the background at boot so no user request ever pays for a first scan.
async function prime(dirPath) {
  const key = path.resolve(dirPath);
  const bytes = await scanDirSizeAsync(key);
  dirSizeCache.set(key, { bytes, ts: Date.now(), refreshing: false });
}

// Short-lived directory listing cache (entries + stats). Validated against the folder's mtime and wiped on every write request.
const LIST_TTL_MS = 3000;
const listCache = new Map();
async function getListing(dirPath) {
  const dirStat = await fs.promises.stat(dirPath);
  const hit = listCache.get(dirPath);
  const now = Date.now();
  if (hit && hit.mtimeMs === dirStat.mtimeMs && now - hit.ts < LIST_TTL_MS) return hit;
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  const statList = entries.length <= 300
    ? entries.map((e) => { try { return fs.statSync(path.join(dirPath, e.name)); } catch (err) { return null; } })
    : await mapLimit(entries, 64, (e) => fs.promises.stat(path.join(dirPath, e.name)).catch(() => null));
  const rec = { ts: now, mtimeMs: dirStat.mtimeMs, entries, statList };
  if (listCache.size >= 300) listCache.delete(listCache.keys().next().value);
  listCache.set(dirPath, rec);
  return rec;
}
function invalidateListings() { listCache.clear(); }

module.exports = { getListing, invalidateListings, prime, calculateDirSize, adjustAncestors, mapLimit, scanDirSizeAsync, scanDirSizeSync };
