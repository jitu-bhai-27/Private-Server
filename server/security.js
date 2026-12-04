const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Readable } = require('stream');
const mime = require('mime-types');

const RAW_KEY = process.env.DATA_ENCRYPTION_KEY || process.env.JWT_SECRET || 'hp-homecloud-default-secret-token';
const ENCRYPTION_KEY = crypto.scryptSync(RAW_KEY, 'hp-homecloud-aes256-salt-v1', 32);
const MAGIC_GCM_BUF = Buffer.from('HPHC_GCM1', 'ascii'); // 9-byte header for <=32MB single-shot GCM files
const MAGIC_STR_BUF = Buffer.from('HPHC_STR1', 'ascii'); // 9-byte header for unlimited chunked streaming GCM files
const MAGIC_JSON_PREFIX = 'HPHC_ENC_V1:';
const MAX_INMEM_ENCRYPT_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_PLAIN_BYTES = 1024 * 1024; // 1 MB per authenticated chunk
const STREAM_HEADER_BYTES = 25; // 9 magic + 4 chunkSize + 12 streamId
const STREAM_RECORD_OVERHEAD = 32; // 12 iv + 16 tag + 4 plainLen
const STREAM_RECORD_MAX = STREAM_CHUNK_PLAIN_BYTES + STREAM_RECORD_OVERHEAD;

const VIDEO_AUDIO_EXTS = new Set([
  '.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.ts', '.3gp', '.mpg', '.mpeg', '.ogv',
  '.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.opus', '.wma', '.aiff', '.amr'
]);

function isVideoOrAudioFile(filePath, mimeHint = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (VIDEO_AUDIO_EXTS.has(ext)) return true;
  const detected = String(mimeHint || mime.lookup(filePath || '') || '').toLowerCase();
  return detected.startsWith('video/') || detected.startsWith('audio/');
}

/**
 * Encrypt UTF-8 text or JSON object using AES-256-GCM
 */
function encryptText(plainText) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return MAGIC_JSON_PREFIX + Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decryptText(payload) {
  if (!payload || typeof payload !== 'string') return '';
  if (!payload.startsWith(MAGIC_JSON_PREFIX)) return payload; // Backwards compatible with plaintext JSON
  const raw = Buffer.from(payload.slice(MAGIC_JSON_PREFIX.length), 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function writeEncryptedJson(filePath, obj) {
  const jsonStr = JSON.stringify(obj, null, 2);
  const enc = encryptText(jsonStr);
  fs.writeFileSync(filePath, enc, 'utf8');
}

function readEncryptedJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return fallback;
    const text = raw.startsWith(MAGIC_JSON_PREFIX) ? decryptText(raw.trim()) : raw;
    return JSON.parse(text);
  } catch (err) {
    return fallback;
  }
}

function getEncryptedFormat(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(9);
    const read = fs.readSync(fd, head, 0, 9, 0);
    if (read < 9) return null;
    if (head.equals(MAGIC_GCM_BUF)) return 'GCM1';
    if (head.equals(MAGIC_STR_BUF)) return 'STR1';
    return null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

function isFileEncryptedAtRest(filePath) {
  return getEncryptedFormat(filePath) !== null;
}

function encryptSingleShotInMem(filePath) {
  const raw = fs.readFileSync(filePath);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const enc = Buffer.concat([cipher.update(raw), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.concat([MAGIC_GCM_BUF, iv, tag, enc]);
  const tmpPath = `${filePath}.enc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmpPath, out);
  fs.renameSync(tmpPath, filePath);
  return true;
}

// [OPT] Non-blocking single-shot encryption: same on-disk format (HPHC_GCM1), but chunked + async so the event loop never stalls.
async function encryptSingleShotAsync(filePath) {
  const tmpPath = `${filePath}.enc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const inH = await fs.promises.open(filePath, 'r');
  let outH = null;
  try {
    outH = await fs.promises.open(tmpPath, 'w');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    const hdr = Buffer.alloc(37); // MAGIC(9) + IV(12) + TAG(16, filled at the end)
    MAGIC_GCM_BUF.copy(hdr, 0);
    iv.copy(hdr, 9);
    await outH.write(hdr, 0, 37, 0);
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let readPos = 0;
    let writePos = 37;
    while (true) {
      const { bytesRead } = await inH.read(buf, 0, buf.length, readPos);
      if (bytesRead <= 0) break;
      readPos += bytesRead;
      const enc = cipher.update(buf.subarray(0, bytesRead));
      if (enc.length) { await outH.write(enc, 0, enc.length, writePos); writePos += enc.length; }
    }
    const fin = cipher.final();
    if (fin.length) { await outH.write(fin, 0, fin.length, writePos); }
    const tag = cipher.getAuthTag();
    await outH.write(tag, 0, 16, 21);
    await outH.close(); outH = null;
    await inH.close();
    await fs.promises.rename(tmpPath, filePath);
    return true;
  } catch (err) {
    try { if (outH) await outH.close(); } catch (e) {}
    try { await inH.close(); } catch (e) {}
    try { await fs.promises.unlink(tmpPath); } catch (e) {}
    throw err;
  }
}

async function decryptGcm1Async(filePath) {
  const raw = await fs.promises.readFile(filePath);
  const offset = MAGIC_GCM_BUF.length;
  const iv = raw.subarray(offset, offset + 12);
  const tag = raw.subarray(offset + 12, offset + 28);
  const ciphertext = raw.subarray(offset + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  decipher.setAuthTag(tag);
  const out = Buffer.allocUnsafe(ciphertext.length);
  const SLICE = 4 * 1024 * 1024;
  let pos = 0;
  for (let i = 0; i < ciphertext.length; i += SLICE) {
    const part = decipher.update(ciphertext.subarray(i, i + SLICE));
    part.copy(out, pos);
    pos += part.length;
    await new Promise((r) => setImmediate(r));
  }
  const fin = decipher.final();
  if (fin.length) { fin.copy(out, pos); pos += fin.length; }
  return pos === out.length ? out : out.subarray(0, pos);
}

function buildStreamChunkAad(streamId, chunkIndex) {
  const aad = Buffer.alloc(16);
  streamId.copy(aad, 0, 0, 12);
  aad.writeUInt32BE(chunkIndex >>> 0, 12);
  return aad;
}

function encryptStreamingSync(filePath) {
  const tmpPath = `${filePath}.enc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const inFd = fs.openSync(filePath, 'r');
  const outFd = fs.openSync(tmpPath, 'w');
  try {
    const streamId = crypto.randomBytes(12);
    const hdr = Buffer.alloc(STREAM_HEADER_BYTES);
    MAGIC_STR_BUF.copy(hdr, 0);
    hdr.writeUInt32BE(STREAM_CHUNK_PLAIN_BYTES, 9);
    streamId.copy(hdr, 13);
    fs.writeSync(outFd, hdr);

    const buf = Buffer.allocUnsafe(STREAM_CHUNK_PLAIN_BYTES);
    let chunkIdx = 0;
    while (true) {
      const n = fs.readSync(inFd, buf, 0, STREAM_CHUNK_PLAIN_BYTES, null);
      if (n <= 0) break;
      const plain = n === STREAM_CHUNK_PLAIN_BYTES ? buf : buf.subarray(0, n);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
      cipher.setAAD(buildStreamChunkAad(streamId, chunkIdx));
      const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();

      const recHdr = Buffer.allocUnsafe(32);
      iv.copy(recHdr, 0);
      tag.copy(recHdr, 12);
      recHdr.writeUInt32BE(n >>> 0, 28);
      fs.writeSync(outFd, recHdr);
      fs.writeSync(outFd, enc);
      chunkIdx++;
    }
  } finally {
    try { fs.closeSync(inFd); } catch (e) {}
    try { fs.closeSync(outFd); } catch (e) {}
  }
  fs.renameSync(tmpPath, filePath);
  return true;
}

async function encryptStreamingAsync(filePath) {
  const tmpPath = `${filePath}.enc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const inHandle = await fs.promises.open(filePath, 'r');
  const outHandle = await fs.promises.open(tmpPath, 'w');
  try {
    const streamId = crypto.randomBytes(12);
    const hdr = Buffer.alloc(STREAM_HEADER_BYTES);
    MAGIC_STR_BUF.copy(hdr, 0);
    hdr.writeUInt32BE(STREAM_CHUNK_PLAIN_BYTES, 9);
    streamId.copy(hdr, 13);
    await outHandle.write(hdr);

    const buf = Buffer.allocUnsafe(STREAM_CHUNK_PLAIN_BYTES);
    let chunkIdx = 0;
    let position = 0;
    while (true) {
      const { bytesRead } = await inHandle.read(buf, 0, STREAM_CHUNK_PLAIN_BYTES, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const plain = bytesRead === STREAM_CHUNK_PLAIN_BYTES ? buf : buf.subarray(0, bytesRead);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
      cipher.setAAD(buildStreamChunkAad(streamId, chunkIdx));
      const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();

      const recHdr = Buffer.allocUnsafe(32);
      iv.copy(recHdr, 0);
      tag.copy(recHdr, 12);
      recHdr.writeUInt32BE(bytesRead >>> 0, 28);
      await outHandle.write(recHdr);
      await outHandle.write(enc);
      chunkIdx++;
    }
  } catch (err) {
    try { await outHandle.close(); } catch (e) {}
    try { await inHandle.close(); } catch (e) {}
    try { fs.unlinkSync(tmpPath); } catch (e) {}
    throw err;
  }
  await inHandle.close();
  await outHandle.close();
  fs.renameSync(tmpPath, filePath);
  return true;
}

/**
 * Encrypt all uploaded non-video/non-audio files at rest regardless of size.
 * Videos & audio stay unencrypted for native HTTP 206 streaming.
 */
function encryptFileAtRest(filePath, mimeHint = '') {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (isVideoOrAudioFile(filePath, mimeHint)) return false;
    if (getEncryptedFormat(filePath)) return true; // already encrypted

    if (stat.size <= MAX_INMEM_ENCRYPT_BYTES) {
      return encryptSingleShotInMem(filePath);
    }
    return encryptStreamingSync(filePath);
  } catch (e) {
    return false;
  }
}

async function encryptFileAtRestAsync(filePath, mimeHint = '') {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (isVideoOrAudioFile(filePath, mimeHint)) return false;
    if (getEncryptedFormat(filePath)) return true;

    if (stat.size <= MAX_INMEM_ENCRYPT_BYTES) {
      return await encryptSingleShotAsync(filePath);
    }
    return await encryptStreamingAsync(filePath);
  } catch (e) {
    return false;
  }
}

function readStreamHeader(fd) {
  const hdr = Buffer.alloc(STREAM_HEADER_BYTES);
  const read = fs.readSync(fd, hdr, 0, STREAM_HEADER_BYTES, 0);
  if (read < STREAM_HEADER_BYTES || !hdr.subarray(0, 9).equals(MAGIC_STR_BUF)) {
    throw new Error('Invalid streaming encrypted file header');
  }
  return {
    chunkPlainSize: hdr.readUInt32BE(9),
    streamId: hdr.subarray(13, 25)
  };
}

function getDecryptedFileSize(filePath) {
  const stat = fs.statSync(filePath);
  const fmt = getEncryptedFormat(filePath);
  if (!fmt) return stat.size;
  if (fmt === 'GCM1') return Math.max(0, stat.size - 37);

  const fd = fs.openSync(filePath, 'r');
  try {
    const { chunkPlainSize } = readStreamHeader(fd);
    const payloadBytes = stat.size - STREAM_HEADER_BYTES;
    if (payloadBytes <= 0) return 0;
    const recMax = chunkPlainSize + STREAM_RECORD_OVERHEAD;
    const fullChunks = Math.floor((payloadBytes - 1) / recMax);
    const lastOffset = STREAM_HEADER_BYTES + (fullChunks * recMax);
    const lenBuf = Buffer.alloc(4);
    fs.readSync(fd, lenBuf, 0, 4, lastOffset + 28);
    const lastPlainLen = lenBuf.readUInt32BE(0);
    return (fullChunks * chunkPlainSize) + lastPlainLen;
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }
}

function decryptStreamSyncToBuffer(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const { chunkPlainSize, streamId } = readStreamHeader(fd);
    const recMax = chunkPlainSize + STREAM_RECORD_OVERHEAD;
    const recHdr = Buffer.allocUnsafe(32);
    const parts = [];
    let pos = STREAM_HEADER_BYTES;
    let chunkIdx = 0;
    while (pos < stat.size) {
      const hRead = fs.readSync(fd, recHdr, 0, 32, pos);
      if (hRead < 32) break;
      const iv = recHdr.subarray(0, 12);
      const tag = recHdr.subarray(12, 28);
      const plainLen = recHdr.readUInt32BE(28);
      if (plainLen > chunkPlainSize || recMax <= 0) throw new Error('Corrupted encrypted chunk length');
      const ct = Buffer.allocUnsafe(plainLen);
      const cRead = fs.readSync(fd, ct, 0, plainLen, pos + 32);
      if (cRead !== plainLen) throw new Error('Truncated encrypted chunk');
      const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
      decipher.setAAD(buildStreamChunkAad(streamId, chunkIdx));
      decipher.setAuthTag(tag);
      parts.push(Buffer.concat([decipher.update(ct), decipher.final()]));
      pos += 32 + plainLen;
      chunkIdx++;
    }
    return Buffer.concat(parts);
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }
}

function readDecryptedFileBuffer(filePath) {
  const fmt = getEncryptedFormat(filePath);
  if (!fmt) return fs.readFileSync(filePath);
  if (fmt === 'STR1') return decryptStreamSyncToBuffer(filePath);

  const raw = fs.readFileSync(filePath);
  const offset = MAGIC_GCM_BUF.length;
  const iv = raw.subarray(offset, offset + 12);
  const tag = raw.subarray(offset + 12, offset + 28);
  const ciphertext = raw.subarray(offset + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function createDecryptedReadStream(filePath, { start = 0, end = Infinity } = {}) {
  const fmt = getEncryptedFormat(filePath);
  if (!fmt) {
    const opts = { highWaterMark: 256 * 1024 };
    if (start > 0) opts.start = start;
    if (Number.isFinite(end)) opts.end = end;
    return fs.createReadStream(filePath, opts);
  }
  if (fmt === 'GCM1') {
    return Readable.from((async function* () {
      const plain = await readDecryptedMediaCachedAsync(filePath);
      const s = Math.max(0, start);
      const e = Number.isFinite(end) ? Math.min(plain.length - 1, end) : (plain.length - 1);
      if (s <= e) yield plain.subarray(s, e + 1);
    })());
  }

  async function* generateChunks() {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      const hdr = Buffer.alloc(STREAM_HEADER_BYTES);
      await handle.read(hdr, 0, STREAM_HEADER_BYTES, 0);
      if (!hdr.subarray(0, 9).equals(MAGIC_STR_BUF)) throw new Error('Invalid streaming encrypted file');
      const chunkPlainSize = hdr.readUInt32BE(9);
      const streamId = hdr.subarray(13, 25);
      const recMax = chunkPlainSize + STREAM_RECORD_OVERHEAD;

      const startIdx = Math.max(0, Math.floor(start / chunkPlainSize));
      let pos = STREAM_HEADER_BYTES + (startIdx * recMax);
      let chunkIdx = startIdx;
      const recHdr = Buffer.allocUnsafe(32);

      while (pos < stat.size) {
        const chunkPlainStart = chunkIdx * chunkPlainSize;
        if (chunkPlainStart > end) break;

        const { bytesRead: hRead } = await handle.read(recHdr, 0, 32, pos);
        if (hRead < 32) break;
        const iv = Buffer.from(recHdr.subarray(0, 12));
        const tag = Buffer.from(recHdr.subarray(12, 28));
        const plainLen = recHdr.readUInt32BE(28);
        if (plainLen > chunkPlainSize) throw new Error('Corrupted encrypted chunk header');

        const ct = Buffer.allocUnsafe(plainLen);
        const { bytesRead: cRead } = await handle.read(ct, 0, plainLen, pos + 32);
        if (cRead !== plainLen) throw new Error('Truncated encrypted chunk');

        const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
        decipher.setAAD(buildStreamChunkAad(streamId, chunkIdx));
        decipher.setAuthTag(tag);
        let plain = Buffer.concat([decipher.update(ct), decipher.final()]);

        const sliceStart = Math.max(0, start - chunkPlainStart);
        const sliceEnd = Number.isFinite(end) ? Math.min(plain.length, (end - chunkPlainStart) + 1) : plain.length;
        if (sliceStart < sliceEnd) {
          yield (sliceStart === 0 && sliceEnd === plain.length) ? plain : plain.subarray(sliceStart, sliceEnd);
        }
        pos += 32 + plainLen;
        chunkIdx++;
      }
    } finally {
      await handle.close();
    }
  }

  return Readable.from(generateChunks());
}

async function decryptFileToPathAsync(srcPath, dstPath) {
  await new Promise((resolve, reject) => {
    const rs = createDecryptedReadStream(srcPath);
    const ws = fs.createWriteStream(dstPath);
    rs.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
}

/**
 * Anti-VPN & Anti-Proxy Detection
 * Allows direct physical loopback (127.0.0.1 / ::1 / USB ADB bridge) and local physical LAN subnets.
 * Blocks proxy forwarding headers, known VPN tunnel subnets (CGNAT/Tailscale 100.64.0.0/10, OpenVPN/WireGuard tunnels),
 * and client-reported VPN transport.
 */
function normalizeClientIp(rawIp) {
  if (!rawIp) return '';
  let ip = String(rawIp).trim();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') return '127.0.0.1';
  return ip.toLowerCase();
}

function getOrCreateJwtSecret() {
  const envSecret = process.env.JWT_SECRET;
  if (envSecret && envSecret !== 'hp-homecloud-default-secret-token' && envSecret.length >= 24) {
    return envSecret;
  }
  const secretPath = path.join(__dirname, '..', 'data', '.jwt_secret.enc');
  try {
    if (fs.existsSync(secretPath)) {
      const saved = decryptText(fs.readFileSync(secretPath, 'utf8').trim());
      if (saved && saved.length >= 32) return saved;
    }
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    const fresh = crypto.randomBytes(64).toString('hex');
    fs.writeFileSync(secretPath, encryptText(fresh), 'utf8');
    return fresh;
  } catch (e) {
    return crypto.randomBytes(64).toString('hex');
  }
}

function ipToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isIpInCidr(ip, cidrBase, maskBits) {
  const ipNum = ipToInt(ip);
  const baseNum = ipToInt(cidrBase);
  if (ipNum === null || baseNum === null) return false;
  const mask = maskBits === 0 ? 0 : (~((1 << (32 - maskBits)) - 1)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

function getAllowedPhysicalLanSubnets() {
  const subnets = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(ifaces)) {
      const lowerName = name.toLowerCase();
      // Exclude virtual / VPN / WSL / Hyper-V adapters
      if (/(vpn|wireguard|tailscale|zerotier|tap|tun|proton|nord|mullvad|expressvpn|vethernet|wsl|docker|vmware|virtualbox)/i.test(lowerName)) {
        continue;
      }
      for (const addr of addrs) {
        if (addr.family === 'IPv4' && !addr.internal && addr.netmask) {
          const baseParts = addr.address.split('.').map(Number);
          const maskParts = addr.netmask.split('.').map(Number);
          const netIp = baseParts.map((b, i) => b & maskParts[i]).join('.');
          const maskInt = ipToInt(addr.netmask);
          let bits = 0;
          if (maskInt !== null) {
            let m = maskInt;
            while ((m & 0x80000000) !== 0) {
              bits++;
              m = (m << 1) >>> 0;
            }
          }
          subnets.push({ name, netIp, bits: bits || 24 });
        }
      }
    }
  } catch (e) {}
  return subnets;
}

const PROXY_FORWARD_HEADERS = ['x-forwarded-for', 'via', 'forwarded', 'cf-connecting-ip', 'true-client-ip', 'x-real-ip', 'x-vpn-client'];

function hasForwardingHeaders(req) {
  if (!req || !req.headers) return false;
  return PROXY_FORWARD_HEADERS.some(h => Boolean(req.headers[h]));
}

function getLocalMachineIps() {
  const ips = new Set(['127.0.0.1', 'localhost']);
  try {
    const ifaces = os.networkInterfaces();
    for (const addrs of Object.values(ifaces)) {
      for (const addr of addrs || []) {
        if (addr && addr.address) {
          ips.add(normalizeClientIp(addr.address));
        }
      }
    }
  } catch (e) {}
  return ips;
}

function isDirectLocalLoopback(req) {
  if (hasForwardingHeaders(req)) return false;
  const socketIp = normalizeClientIp(req?.socket?.remoteAddress || req?.ip);
  return getLocalMachineIps().has(socketIp);
}

function getEffectiveClientIp(req) {
  const socketIp = normalizeClientIp(req?.socket?.remoteAddress || req?.ip);
  if (socketIp === '127.0.0.1' || socketIp === 'localhost') {
    const cfIp = req?.headers?.['cf-connecting-ip'];
    if (cfIp) return normalizeClientIp(cfIp);
    const xff = req?.headers?.['x-forwarded-for'];
    if (xff) return normalizeClientIp(String(xff).split(',')[0]);
    const realIp = req?.headers?.['x-real-ip'];
    if (realIp) return normalizeClientIp(realIp);
  }
  return socketIp;
}

function detectVpnOrProxy(req) {
  const allowRemote = process.env.ALLOW_REMOTE_ACCESS !== 'false';
  const clientIp = getEffectiveClientIp(req);

  if (allowRemote) {
    return { blocked: false, ip: clientIp, remoteAllowed: true };
  }

  // Strict LAN-only mode (when ALLOW_REMOTE_ACCESS=false)
  for (const h of PROXY_FORWARD_HEADERS) {
    if (req.headers[h]) {
      return { blocked: true, reason: `Proxy/VPN forwarding header detected (${h})`, ip: clientIp };
    }
  }

  if (req.headers['x-client-vpn'] === '1' || req.headers['x-client-vpn'] === 'true') {
    return { blocked: true, reason: 'Active VPN transport detected on client device', ip: clientIp };
  }

  if (clientIp === '127.0.0.1' || clientIp === 'localhost') {
    return { blocked: false, ip: clientIp };
  }

  if (clientIp.includes(':')) {
    if (clientIp.startsWith('fe80:')) {
      return { blocked: false, ip: clientIp };
    }
    if (clientIp.startsWith('fc') || clientIp.startsWith('fd')) {
      return { blocked: true, reason: `VPN IPv6 tunnel range blocked (${clientIp})`, ip: clientIp };
    }
  }

  const vpnCidrs = [
    ['100.64.0.0', 10],
    ['10.8.0.0', 16],
    ['10.9.0.0', 16],
    ['10.66.66.0', 24],
    ['198.18.0.0', 15]
  ];
  for (const [base, bits] of vpnCidrs) {
    if (isIpInCidr(clientIp, base, bits)) {
      return { blocked: true, reason: `VPN tunnel subnet blocked (${clientIp})`, ip: clientIp };
    }
  }

  const physicalSubnets = getAllowedPhysicalLanSubnets();
  const inPhysicalLan = physicalSubnets.some(s => isIpInCidr(clientIp, s.netIp, s.bits));
  if (!inPhysicalLan && physicalSubnets.length > 0) {
    return { blocked: true, reason: `External/VPN network IP rejected (${clientIp})`, ip: clientIp };
  }

  return { blocked: false, ip: clientIp };
}

const DECRYPT_MEDIA_CACHE_MAX_BYTES = 160 * 1024 * 1024;
const DECRYPT_MEDIA_CACHE_TTL_MS = 60000;
const decryptedMediaCache = new Map(); // filePath -> { buf, size, mtimeMs, byteLen, expiresAt }
let decryptedMediaCacheBytes = 0;

function evictExpiredMediaCache(now = Date.now()) {
  for (const [k, v] of decryptedMediaCache.entries()) {
    if (v.expiresAt <= now) {
      decryptedMediaCache.delete(k);
      decryptedMediaCacheBytes = Math.max(0, decryptedMediaCacheBytes - v.byteLen);
    }
  }
}

function readDecryptedMediaCached(filePath) {
  const now = Date.now();
  evictExpiredMediaCache(now);
  const stat = fs.statSync(filePath);
  const cached = decryptedMediaCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    cached.expiresAt = now + DECRYPT_MEDIA_CACHE_TTL_MS;
    decryptedMediaCache.delete(filePath);
    decryptedMediaCache.set(filePath, cached); // refresh LRU position
    return cached.buf;
  }
  const buf = readDecryptedFileBuffer(filePath);
  if (buf.length > 0 && buf.length <= MAX_INMEM_ENCRYPT_BYTES) {
    while (decryptedMediaCache.size >= 24 || (decryptedMediaCacheBytes + buf.length > DECRYPT_MEDIA_CACHE_MAX_BYTES && decryptedMediaCache.size > 0)) {
      const oldestKey = decryptedMediaCache.keys().next().value;
      const oldest = decryptedMediaCache.get(oldestKey);
      decryptedMediaCache.delete(oldestKey);
      if (oldest) decryptedMediaCacheBytes = Math.max(0, decryptedMediaCacheBytes - oldest.byteLen);
    }
    decryptedMediaCache.set(filePath, {
      buf,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      byteLen: buf.length,
      expiresAt: now + DECRYPT_MEDIA_CACHE_TTL_MS
    });
    decryptedMediaCacheBytes += buf.length;
  }
  return buf;
}

// [OPT] Async variant: never blocks the event loop and de-duplicates concurrent decrypts of the same file.
const mediaInflight = new Map();
async function readDecryptedMediaCachedAsync(filePath) {
  const stat = await fs.promises.stat(filePath);
  const now = Date.now();
  evictExpiredMediaCache(now);
  const cached = decryptedMediaCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    cached.expiresAt = now + DECRYPT_MEDIA_CACHE_TTL_MS;
    decryptedMediaCache.delete(filePath);
    decryptedMediaCache.set(filePath, cached);
    return cached.buf;
  }
  const flightKey = `${filePath}:${stat.size}:${stat.mtimeMs}`;
  if (mediaInflight.has(flightKey)) return mediaInflight.get(flightKey);
  const job = (async () => {
    const fmt = getEncryptedFormat(filePath);
    const buf = fmt === 'GCM1' ? await decryptGcm1Async(filePath) : readDecryptedFileBuffer(filePath);
    if (buf.length > 0 && buf.length <= MAX_INMEM_ENCRYPT_BYTES) {
      while (decryptedMediaCache.size >= 24 || (decryptedMediaCacheBytes + buf.length > DECRYPT_MEDIA_CACHE_MAX_BYTES && decryptedMediaCache.size > 0)) {
        const oldestKey = decryptedMediaCache.keys().next().value;
        const oldest = decryptedMediaCache.get(oldestKey);
        decryptedMediaCache.delete(oldestKey);
        if (oldest) decryptedMediaCacheBytes = Math.max(0, decryptedMediaCacheBytes - oldest.byteLen);
      }
      decryptedMediaCache.set(filePath, { buf, size: stat.size, mtimeMs: stat.mtimeMs, byteLen: buf.length, expiresAt: Date.now() + DECRYPT_MEDIA_CACHE_TTL_MS });
      decryptedMediaCacheBytes += buf.length;
    }
    return buf;
  })();
  mediaInflight.set(flightKey, job);
  try { return await job; } finally { mediaInflight.delete(flightKey); }
}

module.exports = {
  readDecryptedMediaCachedAsync,
  encryptText,
  decryptText,
  writeEncryptedJson,
  readEncryptedJson,
  isVideoOrAudioFile,
  getEncryptedFormat,
  encryptFileAtRest,
  encryptFileAtRestAsync,
  isFileEncryptedAtRest,
  getDecryptedFileSize,
  readDecryptedFileBuffer,
  readDecryptedMediaCached,
  createDecryptedReadStream,
  decryptFileToPathAsync,
  normalizeClientIp,
  isDirectLocalLoopback,
  getEffectiveClientIp,
  detectVpnOrProxy,
  getOrCreateJwtSecret
};
