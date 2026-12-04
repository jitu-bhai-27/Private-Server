'use strict';
// [OPT] Faster device <-> server file streaming over the WebSocket RPC link.
// Reads are pipelined (offset based, safe). Writes stay in-order (Android handles RPCs on a thread pool).
const fs = require('fs');
const crypto = require('crypto');

const READ_CHUNK = 1024 * 1024;
const READ_WINDOW = 8;
const WRITE_CHUNK = 1024 * 1024;

function waitDrain(res) {
  return new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
}

async function streamRange(wsRpc, deviceId, remoteSubPath, fileName, start, end, res) {
  const offsets = [];
  for (let o = start; o <= end; o += READ_CHUNK) offsets.push(o);
  const want = (o) => Math.min(READ_CHUNK, end - o + 1);
  const fetchAt = (o, len) => wsRpc.call(deviceId, 'read_chunk', { path: remoteSubPath || '/', name: fileName, offset: o, length: len }, 30000);
  const inflight = [];
  let next = 0;
  const launch = () => { const o = offsets[next++]; const p = fetchAt(o, want(o)); p.catch(() => {}); inflight.push({ o, p }); };
  try {
    while (next < offsets.length && inflight.length < READ_WINDOW) launch();
    while (inflight.length) {
      if (res.destroyed || res.writableEnded) break;
      const { o, p } = inflight.shift();
      const r = await p;
      let buf = r && r.dataB64 ? Buffer.from(r.dataB64, 'base64') : Buffer.alloc(0);
      if (buf.length === 0) break;
      let got = buf.length;
      let ok = res.write(buf);
      // device returned less than asked: fetch the missing remainder in order
      let truncated = false;
      while (got < want(o)) {
        const r2 = await fetchAt(o + got, want(o) - got);
        const b2 = r2 && r2.dataB64 ? Buffer.from(r2.dataB64, 'base64') : Buffer.alloc(0);
        if (b2.length === 0) { truncated = true; break; }
        got += b2.length;
        ok = res.write(b2);
      }
      if (truncated) break;
      if (!ok) await waitDrain(res);
      if (next < offsets.length) launch();
    }
  } finally {
    for (const f of inflight) f.p.catch(() => {});
  }
  if (!res.writableEnded) res.end();
}

async function pushFile(wsRpc, deviceId, remoteSubPath, fileName, localFilePath, totalSize, mimeType) {
  const uploadId = 'up_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  await wsRpc.call(deviceId, 'write_begin', { uploadId, path: remoteSubPath || '/', name: fileName, size: totalSize, mimeType }, 30000);
  const fh = await fs.promises.open(localFilePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(WRITE_CHUNK);
    let offset = 0;
    while (offset < totalSize) {
      const toRead = Math.min(WRITE_CHUNK, totalSize - offset);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      await wsRpc.call(deviceId, 'write_chunk', { uploadId, dataB64: buf.subarray(0, bytesRead).toString('base64') }, 45000);
      offset += bytesRead;
    }
    await wsRpc.call(deviceId, 'write_end', { uploadId }, 30000);
  } catch (err) {
    try { await wsRpc.call(deviceId, 'write_abort', { uploadId }, 5000); } catch (e) {}
    throw err;
  } finally {
    await fh.close();
  }
}

module.exports = { streamRange, pushFile };
