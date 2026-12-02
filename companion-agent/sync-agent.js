/**
 * Private Server - 24/7 Full File Manager & Live WebSocket RPC Agent (Windows / Mac / Linux)
 * Streams entire PC drives / Home folders live over WebSocket RPC with 0 server storage.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const CONFIG_FILE = path.join(__dirname, 'sync-config.json');
let config = {
  serverUrl: 'http://127.0.0.1:8081',
  deviceId: '',
  deviceName: os.hostname() + ' (' + (process.platform === 'win32' ? 'Windows' : (process.platform === 'darwin' ? 'Mac' : 'Linux')) + ')',
  platform: process.platform === 'win32' ? 'Windows' : (process.platform === 'darwin' ? 'macOS' : 'Linux'),
  liveMode: 'full', // 'full' (entire PC File Manager) | 'folder' (config.syncFolder / config.syncFolders)
  syncFolder: path.join(__dirname, 'SyncFolder'),
  syncFolders: [],
  authToken: '',
  statsIntervalSeconds: 15
};

if (fs.existsSync(CONFIG_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    config = { ...config, ...saved };
  } catch (e) {}
}

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
}

function log(msg, level = 'INFO') {
  const time = new Date().toLocaleTimeString();
  console.log(`[${time}] [${level}] ${msg}`);
}

let isUnlinkedPermanently = false;
const activeUploads = new Map(); // uploadId -> { fd, tmpPath, finalPath, bytesWritten }

function getFullFileManagerMounts() {
  const mounts = [];
  const home = os.homedir();
  const quickNames = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music'];
  for (const qn of quickNames) {
    const p = path.join(home, qn);
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
        mounts.push({ name: qn, rootPath: fs.realpathSync(p) });
      }
    } catch (e) {}
  }

  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const driveRoot = `${letter}:\\`;
      try {
        if (fs.existsSync(driveRoot)) {
          mounts.push({ name: `Drive ${letter}`, rootPath: driveRoot });
        }
      } catch (e) {}
    }
  } else {
    mounts.push({ name: 'Home', rootPath: home });
    mounts.push({ name: 'RootFS', rootPath: '/' });
  }
  return mounts;
}

function getActiveMounts() {
  if (config.liveMode !== 'folder') {
    return getFullFileManagerMounts();
  }
  const mounts = [];
  if (Array.isArray(config.syncFolders) && config.syncFolders.length > 0) {
    for (const item of config.syncFolders) {
      const p = typeof item === 'string' ? item : item?.path;
      if (!p) continue;
      if (!fs.existsSync(p)) {
        try { fs.mkdirSync(p, { recursive: true }); } catch (e) {}
      }
      const name = (typeof item === 'object' && item.name) ? item.name : path.basename(p);
      mounts.push({ name, rootPath: fs.realpathSync(path.resolve(p)) });
    }
  }
  if (mounts.length === 0 && config.syncFolder) {
    if (!fs.existsSync(config.syncFolder)) fs.mkdirSync(config.syncFolder, { recursive: true });
    mounts.push({ name: path.basename(config.syncFolder) || 'SyncFolder', rootPath: fs.realpathSync(path.resolve(config.syncFolder)), singleDirect: true });
  }
  return mounts;
}

function resolveMountTarget(subPath = '/', itemName = '') {
  const mounts = getActiveMounts();
  // Legacy single-folder direct root compatibility
  if (mounts.length === 1 && mounts[0].singleDirect) {
    const root = mounts[0].rootPath;
    const cleanSub = String(subPath || '/').replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleanSub.includes('..') || /\0/.test(cleanSub)) throw new Error('Invalid path');
    const dirTarget = path.resolve(root, cleanSub || '.');
    if (dirTarget !== root && !dirTarget.startsWith(root + path.sep)) throw new Error('Path escape forbidden');
    if (!itemName) return { isVirtualRoot: false, targetPath: dirTarget };
    const cleanName = String(itemName);
    if (!cleanName || cleanName === '.' || cleanName === '..' || /[\\/\0]/.test(cleanName)) throw new Error('Invalid name');
    const fullTarget = path.resolve(dirTarget, cleanName);
    if (fullTarget !== root && !fullTarget.startsWith(root + path.sep)) throw new Error('Path escape forbidden');
    return { isVirtualRoot: false, targetPath: fullTarget };
  }

  const parts = String(subPath || '/').replace(/\\/g, '/').split('/').filter(p => p && p !== '.');
  if (parts.some(p => p === '..' || /\0/.test(p))) throw new Error('Invalid path');
  if (parts.length === 0 && !itemName) {
    return { isVirtualRoot: true, mounts };
  }
  if (parts.length === 0 && itemName) {
    const m = mounts.find(x => x.name === itemName);
    return { isVirtualRoot: true, mountItem: m || null, mounts };
  }

  const mount = mounts.find(x => x.name === parts[0]);
  if (!mount) throw new Error(`Drive/Folder "${parts[0]}" not found`);
  const mountRoot = path.resolve(mount.rootPath);
  const subRel = parts.slice(1).join(path.sep);
  const dirTarget = path.resolve(mountRoot, subRel || '.');
  if (dirTarget !== mountRoot && !dirTarget.startsWith(mountRoot.endsWith(path.sep) ? mountRoot : (mountRoot + path.sep))) {
    throw new Error('Path escape forbidden');
  }
  if (!itemName) return { isVirtualRoot: false, targetPath: dirTarget, mount };
  const cleanName = String(itemName);
  if (!cleanName || cleanName === '.' || cleanName === '..' || /[\\/\0]/.test(cleanName)) throw new Error('Invalid name');
  const fullTarget = path.resolve(dirTarget, cleanName);
  if (fullTarget !== mountRoot && !fullTarget.startsWith(mountRoot.endsWith(path.sep) ? mountRoot : (mountRoot + path.sep))) {
    throw new Error('Path escape forbidden');
  }
  return { isVirtualRoot: false, targetPath: fullTarget, mount };
}

function computeStatsSnapshot() {
  const mounts = getActiveMounts();
  if (config.liveMode !== 'folder') {
    let totalBytes = 0;
    try {
      if (fs.statfsSync) {
        const homeDrive = mounts.find(m => m.name.startsWith('Drive ')) || mounts[0];
        if (homeDrive) {
          const st = fs.statfsSync(homeDrive.rootPath);
          totalBytes = Math.max(0, (Number(st.blocks) - Number(st.bavail)) * Number(st.bsize));
        }
      }
    } catch (e) {}
    return { totalFiles: mounts.length, totalBytes, liveMode: 'full', lastSync: new Date().toISOString() };
  }
  let totalFiles = 0;
  let totalBytes = 0;
  function walk(cur) {
    if (!fs.existsSync(cur)) return;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { return; }
    for (const item of entries) {
      if (item.name.startsWith('.rpc_part_')) continue;
      const full = path.join(cur, item.name);
      if (item.isDirectory()) walk(full);
      else {
        totalFiles++;
        try { totalBytes += fs.statSync(full).size; } catch (e) {}
      }
    }
  }
  for (const m of mounts) walk(m.rootPath);
  return { totalFiles, totalBytes, liveFoldersCount: mounts.length, lastSync: new Date().toISOString() };
}

function apiRequest(endpoint, method = 'GET', data = null, token = config.authToken) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, config.serverUrl);
    const isHttps = url.protocol === 'https:';
    const client = isHttps ? https : http;
    const payload = data ? JSON.stringify(data) : null;
    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      }
    };

    const req = client.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
        } catch (e) {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(body);
          else reject(new Error(`HTTP ${res.statusCode}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error('HTTP timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function getHostDeviceInfo() {
  const cpus = os.cpus();
  const ifaces = os.networkInterfaces();
  const ipv4List = [];
  const ipv6List = [];
  const macSet = new Set();
  for (const [ifName, addrs] of Object.entries(ifaces)) {
    if (/(loopback|pseudo|vethernet|wsl|docker)/i.test(ifName)) continue;
    for (const a of addrs || []) {
      if (a.internal) continue;
      if (a.mac && a.mac !== '00:00:00:00:00:00') macSet.add(`${ifName}: ${a.mac}`);
      if (a.family === 'IPv4') ipv4List.push(a.address);
      else if (a.family === 'IPv6' && !a.address.startsWith('fe80:')) ipv6List.push(a.address);
    }
  }
  let internalStorage = '';
  try {
    if (fs.statfsSync) {
      const st = fs.statfsSync(process.platform === 'win32' ? 'C:\\' : os.homedir());
      const totGB = ((Number(st.blocks) * Number(st.bsize)) / (1024 ** 3)).toFixed(1);
      const freeGB = ((Number(st.bavail) * Number(st.bsize)) / (1024 ** 3)).toFixed(1);
      internalStorage = `${freeGB} GB free / ${totGB} GB total`;
    }
  } catch (e) {}
  const fp = crypto.createHash('sha256').update(`${os.hostname()}|${os.platform()}|${os.arch()}|${Array.from(macSet).join(',')}`).digest('hex').slice(0, 24);
  return {
    os: `${os.type()} ${os.release()}`,
    osVersion: os.version ? os.version() : os.release(),
    kernel: os.release(),
    hostname: os.hostname(),
    arch: os.arch(),
    cpuCores: cpus.length,
    ramGB: Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(1)),
    internalStorage,
    ipv4: ipv4List[0] || '',
    ipv6: ipv6List[0] || '',
    localIps: ipv4List.concat(ipv6List).join(', '),
    macAddress: Array.from(macSet).join('; '),
    model: cpus[0]?.model || os.hostname(),
    fingerprint: fp
  };
}

// ================= RFC 6455 MASKED WEBSOCKET CLIENT =================
function encodeMaskedClientFrame(opcode, payloadBuf) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = data.length;
  const maskKey = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = data[i] ^ maskKey[i % 4];
  }
  return Buffer.concat([header, masked]);
}

async function handleRpcMethod(method, params = {}) {
  switch (method) {
    case 'ping':
      return { pong: true, time: Date.now() };

    case 'list': {
      const res = resolveMountTarget(params.path || '/');
      if (res.isVirtualRoot) {
        return {
          items: res.mounts.map(m => ({
            name: m.name,
            isDirectory: true,
            size: 0,
            mtime: new Date().toISOString(),
            isLiveMount: true
          }))
        };
      }
      if (!fs.existsSync(res.targetPath)) return { items: [] };
      const entries = fs.readdirSync(res.targetPath, { withFileTypes: true });
      const items = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.rpc_part_') || entry.name === 'System Volume Information' || entry.name === '$RECYCLE.BIN') continue;
        const full = path.join(res.targetPath, entry.name);
        try {
          const st = fs.statSync(full);
          items.push({
            name: entry.name,
            isDirectory: entry.isDirectory(),
            size: entry.isDirectory() ? 0 : st.size,
            mtime: st.mtime.toISOString()
          });
        } catch (e) {}
      }
      return { items };
    }

    case 'stat': {
      const res = resolveMountTarget(params.path || '/', params.name);
      if (res.isVirtualRoot) {
        return res.mountItem
          ? { exists: true, isDirectory: true, size: 0, mtime: new Date().toISOString() }
          : { exists: false };
      }
      if (!fs.existsSync(res.targetPath)) return { exists: false };
      const st = fs.statSync(res.targetPath);
      return {
        exists: true,
        isDirectory: st.isDirectory(),
        size: st.isDirectory() ? 0 : st.size,
        mtime: st.mtime.toISOString()
      };
    }

    case 'read_chunk': {
      const res = resolveMountTarget(params.path || '/', params.name);
      if (res.isVirtualRoot || !fs.existsSync(res.targetPath)) throw new Error('File not found on device');
      const st = fs.statSync(res.targetPath);
      const offset = Math.max(0, Number(params.offset) || 0);
      const length = Math.min(1024 * 1024, Math.max(1, Number(params.length) || (256 * 1024)));
      if (offset >= st.size) {
        return { dataB64: '', bytesRead: 0, totalSize: st.size, eof: true };
      }
      const toRead = Math.min(length, st.size - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const fd = fs.openSync(res.targetPath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      } finally {
        fs.closeSync(fd);
      }
      return {
        dataB64: buf.subarray(0, bytesRead).toString('base64'),
        bytesRead,
        totalSize: st.size,
        eof: (offset + bytesRead) >= st.size
      };
    }

    case 'mkdir': {
      const res = resolveMountTarget(params.path || '/', params.name);
      if (res.isVirtualRoot) throw new Error('Open a drive or folder first to create a subfolder inside it');
      if (fs.existsSync(res.targetPath)) throw new Error('Folder already exists');
      fs.mkdirSync(res.targetPath, { recursive: true });
      return { created: true };
    }

    case 'rename': {
      const oldRes = resolveMountTarget(params.path || '/', params.oldName);
      const newRes = resolveMountTarget(params.path || '/', params.newName);
      if (oldRes.isVirtualRoot || newRes.isVirtualRoot) throw new Error('Cannot rename root drives');
      if (!fs.existsSync(oldRes.targetPath)) throw new Error('Item not found on device');
      if (fs.existsSync(newRes.targetPath)) throw new Error('Target name already exists');
      fs.renameSync(oldRes.targetPath, newRes.targetPath);
      return { renamed: true };
    }

    case 'delete': {
      const res = resolveMountTarget(params.path || '/', params.name);
      if (res.isVirtualRoot) throw new Error('System drives/quick folders in Full PC mode cannot be deleted from root');
      if (!fs.existsSync(res.targetPath)) throw new Error('Item not found on device');
      const st = fs.statSync(res.targetPath);
      if (st.isDirectory()) fs.rmSync(res.targetPath, { recursive: true, force: true });
      else fs.unlinkSync(res.targetPath);
      return { deleted: true };
    }

    case 'write_begin': {
      const res = resolveMountTarget(params.path || '/', params.name);
      if (res.isVirtualRoot) throw new Error('Open a drive or folder first before uploading');
      fs.mkdirSync(path.dirname(res.targetPath), { recursive: true });
      const tmpPath = res.targetPath + `.rpc_part_${Date.now()}`;
      const fd = fs.openSync(tmpPath, 'w');
      activeUploads.set(params.uploadId, { fd, tmpPath, finalPath: res.targetPath, bytesWritten: 0 });
      return { ready: true };
    }

    case 'write_chunk': {
      const sess = activeUploads.get(params.uploadId);
      if (!sess) throw new Error('Upload session missing');
      const buf = Buffer.from(params.dataB64 || '', 'base64');
      if (buf.length > 0) {
        fs.writeSync(sess.fd, buf, 0, buf.length, sess.bytesWritten);
        sess.bytesWritten += buf.length;
      }
      return { written: sess.bytesWritten };
    }

    case 'write_end': {
      const sess = activeUploads.get(params.uploadId);
      if (!sess) throw new Error('Upload session missing');
      activeUploads.delete(params.uploadId);
      fs.closeSync(sess.fd);
      fs.renameSync(sess.tmpPath, sess.finalPath);
      return { saved: true, size: sess.bytesWritten };
    }

    case 'write_abort': {
      const sess = activeUploads.get(params.uploadId);
      if (sess) {
        activeUploads.delete(params.uploadId);
        try { fs.closeSync(sess.fd); } catch (e) {}
        try { fs.unlinkSync(sess.tmpPath); } catch (e) {}
      }
      return { aborted: true };
    }

    default:
      throw new Error(`Unsupported RPC method: ${method}`);
  }
}

function connectWebSocketRpc() {
  if (isUnlinkedPermanently) return;
  if (!config.deviceId || !config.authToken) {
    log('Missing deviceId or authToken in sync-config.json', 'ERROR');
    return;
  }

  const wsEndpoint = new URL(
    `/ws/device-rpc?deviceId=${encodeURIComponent(config.deviceId)}&token=${encodeURIComponent(config.authToken)}`,
    config.serverUrl
  );
  const isHttps = wsEndpoint.protocol === 'https:';
  const client = isHttps ? https : http;
  const wsKey = crypto.randomBytes(16).toString('base64');

  const req = client.request({
    hostname: wsEndpoint.hostname,
    port: wsEndpoint.port || (isHttps ? 443 : 80),
    path: wsEndpoint.pathname + wsEndpoint.search,
    method: 'GET',
    headers: {
      'Connection': 'Upgrade',
      'Upgrade': 'websocket',
      'Sec-WebSocket-Key': wsKey,
      'Sec-WebSocket-Version': '13'
    }
  });

  req.on('response', (res) => {
    if (res.statusCode === 410 || res.statusCode === 401 || res.statusCode === 403) {
      log(`WebSocket rejected (HTTP ${res.statusCode}). Device unlinked or token expired.`, 'WARN');
      if (res.statusCode === 410) {
        isUnlinkedPermanently = true;
        return;
      }
    } else {
      log(`Unexpected HTTP ${res.statusCode} during WebSocket upgrade`, 'WARN');
    }
    res.resume();
    setTimeout(connectWebSocketRpc, 4000);
  });

  req.on('upgrade', (res, socket, head) => {
    log(`LIVE 24/7 WebSocket RPC Connected (${config.liveMode === 'folder' ? 'Folder Mode' : 'Full PC File Manager'}) — 0 server storage!`, 'SUCCESS');
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10000);

    const sendJson = (obj) => {
      if (socket.destroyed || !socket.writable) return;
      socket.write(encodeMaskedClientFrame(0x1, JSON.stringify(obj)));
    };

    sendJson({
      op: 'hello',
      data: {
        deviceInfo: getHostDeviceInfo(),
        stats: computeStatsSnapshot()
      }
    });

    const statsTimer = setInterval(() => {
      sendJson({
        op: 'stats',
        data: { stats: computeStatsSnapshot() }
      });
    }, (config.statsIntervalSeconds || 15) * 1000);

    let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragments = [];
    let fragmentOp = null;

    const cleanup = (reconnectDelayMs = 3000) => {
      clearInterval(statsTimer);
      for (const [id, sess] of activeUploads.entries()) {
        try { fs.closeSync(sess.fd); } catch (e) {}
        try { fs.unlinkSync(sess.tmpPath); } catch (e) {}
        activeUploads.delete(id);
      }
      if (!isUnlinkedPermanently) {
        setTimeout(connectWebSocketRpc, reconnectDelayMs);
      }
    };

    const handleFrameText = (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.op === 'req' && msg.id && msg.method) {
        handleRpcMethod(msg.method, msg.params || {})
          .then(data => sendJson({ op: 'res', id: msg.id, ok: true, data }))
          .catch(err => sendJson({ op: 'res', id: msg.id, ok: false, error: err.message }));
      }
    };

    const drainFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = Boolean(b0 & 0x80);
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < offset + 2) return;
          payloadLen = buf.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (buf.length < offset + 8) return;
          payloadLen = Number(buf.readBigUInt64BE(offset));
          offset += 8;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;
        let maskKey = null;
        if (masked) {
          maskKey = buf.subarray(offset, offset + 4);
          offset += 4;
        }
        const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
        buf = buf.subarray(offset + payloadLen);
        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
        }

        if (opcode === 0x8) {
          let closeCode = 1000;
          if (payload.length >= 2) closeCode = payload.readUInt16BE(0);
          if (closeCode === 4100) {
            isUnlinkedPermanently = true;
            log('Device permanently dislinked from web UI. Agent stopping.', 'WARN');
          }
          try { socket.end(); } catch (e) {}
          return;
        } else if (opcode === 0x9) {
          try { socket.write(encodeMaskedClientFrame(0xA, payload)); } catch (e) {}
        } else if (opcode === 0xA) {
          continue;
        } else if (opcode === 0x0) {
          fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(fragments);
            const op = fragmentOp;
            fragments = [];
            fragmentOp = null;
            if (op === 0x1) handleFrameText(full.toString('utf8'));
          }
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (!fin) {
            fragments = [payload];
            fragmentOp = opcode;
          } else if (opcode === 0x1) {
            handleFrameText(payload.toString('utf8'));
          }
        }
      }
    };

    if (buf.length) drainFrames();
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      drainFrames();
    });
    let cleaned = false;
    const onClosed = () => {
      if (cleaned) return;
      cleaned = true;
      log('WebSocket RPC disconnected. Reconnecting...', 'WARN');
      cleanup(3500);
    };
    socket.on('close', onClosed);
    socket.on('end', () => { try { socket.destroy(); } catch (e) {} onClosed(); });
    socket.on('error', () => { try { socket.destroy(); } catch (e) {} onClosed(); });
  });

  req.on('error', (err) => {
    log(`WebSocket dial failed (${err.message}). Retrying in 4s...`, 'WARN');
    setTimeout(connectWebSocketRpc, 4000);
  });
  req.end();
}

async function initialize() {
  console.log('=======================================================');
  console.log('  Private Server 24/7 Live WebSocket RPC Agent');
  console.log(`  Platform: ${config.platform} | Host: ${os.hostname()}`);
  console.log(`  Target Server: ${config.serverUrl}`);
  console.log(`  Mode: ${config.liveMode === 'folder' ? config.syncFolder : 'Full PC File Manager (Drives + Home)'}`);
  console.log('=======================================================');

  if (!config.deviceId) {
    config.deviceId = 'dev_' + Date.now();
    saveConfig();
  }

  try {
    const reg = await apiRequest('/api/devices/register', 'POST', {
      id: config.deviceId,
      name: config.deviceName,
      platform: config.platform,
      deviceInfo: getHostDeviceInfo(),
      stats: computeStatsSnapshot()
    });
    if (reg?.device?.id) {
      config.deviceId = reg.device.id;
      saveConfig();
    }
  } catch (e) {
    log(`Device registration check note: ${e.message}`, 'WARN');
  }

  connectWebSocketRpc();
}

initialize().catch(err => log('Fatal: ' + err.message, 'ERROR'));
