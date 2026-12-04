require('dotenv').config({ override: true });
// [OPT] default libuv threadpool is 4: too small for 50-100 users doing file + crypto work in parallel
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '32';
const http = require('http');
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const v8 = require('v8');
const { monitorEventLoopDelay } = require('perf_hooks');
const { execFile, spawn } = require('child_process');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mime = require('mime-types');
const { ZipArchive } = require('archiver');
const AdmZip = require('adm-zip');
const db = require('./db');
const mailer = require('./mailer');
const security = require('./security');
const scanner = require('./scanner');
const wsRpc = require('./ws-rpc');
const remoteTunnel = require('./remote-tunnel');
const fsUtils = require('./fs-utils');
const rpcStream = require('./rpc-stream');
let compression = null;
try { compression = require('compression'); } catch (e) { console.warn('[perf] "compression" package missing - run `npm install` to enable gzip (78% smaller pages).'); }

// [OPT] localeCompare(.., {options}) builds a new Collator on EVERY comparison (very slow). One shared collator = same order, ~50x faster.
const NAME_COLLATOR = new Intl.Collator();
const NAME_COLLATOR_NUMERIC = new Intl.Collator(undefined, { numeric: true });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
const PORT = process.env.PORT || 8081;
const JWT_SECRET = security.getOrCreateJwtSecret();
const EMERGENCY_KEY = process.env.EMERGENCY_MASTER_KEY || 'EMERGENCY_HP_LAPTOP_MASTER_KEY_2026';
if (!process.env.EMERGENCY_MASTER_KEY) console.warn('[SECURITY WARNING] EMERGENCY_MASTER_KEY is not set in .env - the public default key is in use. Set your own.');
if (!process.env.DATA_ENCRYPTION_KEY) console.warn('[SECURITY WARNING] DATA_ENCRYPTION_KEY is not set in .env - a weak fallback key is in use. Set your own.');
if ((process.env.INITIAL_ADMIN_PASSWORD || 'admin123') === 'admin123') console.warn('[SECURITY WARNING] Admin password is still the default "admin123" - change it after first login.');

// ================= REAL-TIME CPU, BANDWIDTH & NIC TELEMETRY =================
const loopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
loopDelayMonitor.enable();

let prevCpuSnapshot = os.cpus();
let liveCpuTelemetry = {
  overallPercent: 0,
  usedCores: 0,
  availableCores: os.cpus().length,
  totalCores: os.cpus().length,
  perCorePercent: os.cpus().map(() => 0),
  health: 'Healthy',
  eventLoopLagMs: 0
};

setInterval(() => {
  const cur = os.cpus();
  let totalDiff = 0;
  let idleDiff = 0;
  const perCorePercent = cur.map((cpu, idx) => {
    const prev = prevCpuSnapshot[idx] || cpu;
    const tPrev = prev.times.user + prev.times.nice + prev.times.sys + prev.times.irq + prev.times.idle;
    const tCur = cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
    const dt = Math.max(1, tCur - tPrev);
    const di = Math.max(0, cpu.times.idle - prev.times.idle);
    totalDiff += dt;
    idleDiff += di;
    return Math.max(0, Math.min(100, Math.round(((dt - di) / dt) * 100)));
  });
  prevCpuSnapshot = cur;

  const overallPercent = totalDiff > 0 ? Math.max(0, Math.min(100, Math.round(((totalDiff - idleDiff) / totalDiff) * 100))) : 0;
  const totalCores = cur.length || 1;
  const usedCores = Number(((overallPercent / 100) * totalCores).toFixed(2));
  const availableCores = Number(Math.max(0, totalCores - usedCores).toFixed(2));
  const lagMs = Number((loopDelayMonitor.mean / 1e6).toFixed(1));
  loopDelayMonitor.reset();

  let health = 'Healthy';
  if (overallPercent >= 85 || lagMs >= 80) health = 'High Load';
  else if (overallPercent >= 60 || lagMs >= 30) health = 'Elevated';

  liveCpuTelemetry = {
    overallPercent,
    usedCores,
    availableCores,
    totalCores,
    perCorePercent,
    health,
    eventLoopLagMs: lagMs
  };
}, 1500);

const netBandwidth = {
  windowRxBytes: 0,
  windowTxBytes: 0,
  currentUploadBps: 0,
  currentDownloadBps: 0,
  peakUploadBps: 0,
  peakDownloadBps: 0,
  totalUploadedBytes: 0,
  totalDownloadedBytes: 0,
  activeConnections: 0,
  nicName: 'Wi-Fi / LAN',
  nicLinkMbps: 0
};

setInterval(() => {
  netBandwidth.currentUploadBps = netBandwidth.windowRxBytes;
  netBandwidth.currentDownloadBps = netBandwidth.windowTxBytes;
  if (netBandwidth.currentUploadBps > netBandwidth.peakUploadBps) {
    netBandwidth.peakUploadBps = netBandwidth.currentUploadBps;
  }
  if (netBandwidth.currentDownloadBps > netBandwidth.peakDownloadBps) {
    netBandwidth.peakDownloadBps = netBandwidth.currentDownloadBps;
  }
  netBandwidth.windowRxBytes = 0;
  netBandwidth.windowTxBytes = 0;
}, 1000);

function refreshNicLinkSpeed() {
  if (process.platform !== 'win32') return;
  execFile(
    'powershell',
    ['-NoProfile', '-Command', "Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.Name -notmatch 'vEthernet|Bluetooth' } | Select-Object -First 1 -Property Name, LinkSpeed | ConvertTo-Json -Compress"],
    { timeout: 3500 },
    (err, stdout) => {
      if (err || !stdout) return;
      try {
        const parsed = JSON.parse(stdout.trim());
        if (parsed && parsed.Name) {
          netBandwidth.nicName = parsed.Name;
          const raw = String(parsed.LinkSpeed || '');
          const m = raw.match(/([\d.]+)\s*(Gbps|Mbps)/i);
          if (m) {
            netBandwidth.nicLinkMbps = m[2].toLowerCase() === 'gbps' ? Math.round(parseFloat(m[1]) * 1000) : Math.round(parseFloat(m[1]));
          }
        }
      } catch (e) {}
    }
  );
}
refreshNicLinkSpeed();
setInterval(refreshNicLinkSpeed, 30000);

function getStorageRoot() {
  return path.resolve(process.env.STORAGE_ROOT || path.join(__dirname, '..', 'storage'));
}

function ensureStorageStructure() {
  const root = getStorageRoot();
  const shared = path.join(root, 'shared');
  const users = path.join(root, 'users');
  const backups = path.join(root, 'backups');
  const devices = path.join(root, 'devices');
  const uploadsTmp = path.join(root, 'uploads_tmp');
  const chatBlobs = path.join(root, 'chat_blobs');
  const avatars = path.join(root, 'avatars');
  [root, shared, users, backups, devices, uploadsTmp, chatBlobs, avatars].forEach(d => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  });
  return { root, shared, users, backups, devices, uploadsTmp, chatBlobs, avatars };
}

ensureStorageStructure();
db.initDb();
db.setDeviceLiveChecker((deviceId) => wsRpc.isConnected(deviceId));

wsRpc.onStatusChange = (deviceId, isConnected) => {
  if (isConnected) {
    const updated = db.updateDeviceHeartbeat(deviceId, {});
    if (updated) {
      broadcastDeviceEvent('device_heartbeat', { deviceId, status: 'connected', connected: true, stats: updated.stats });
    }
  } else {
    const updated = db.markDeviceDisconnected(deviceId);
    broadcastDeviceEvent('device_heartbeat', { deviceId, status: 'not_connected', connected: false, stats: updated?.stats });
  }
};

wsRpc.onStatsUpdate = (deviceId, data = {}) => {
  const statsPayload = data.stats || (data.totalFiles !== undefined
    ? { totalFiles: Number(data.totalFiles) || 0, totalBytes: Number(data.totalBytes) || 0, lastSync: new Date().toISOString() }
    : undefined);
  const updated = db.updateDeviceHeartbeat(deviceId, {
    stats: statsPayload,
    deviceInfo: data.deviceInfo || null
  });
  if (updated) {
    broadcastDeviceEvent('device_heartbeat', {
      deviceId,
      status: wsRpc.isConnected(deviceId) ? 'connected' : 'not_connected',
      connected: wsRpc.isConnected(deviceId),
      stats: updated.stats
    });
  }
};

// Live Socket & Stream Bandwidth Metering
app.use((req, res, next) => {
  netBandwidth.activeConnections++;
  const trackRx = (chunk) => {
    if (chunk && (Buffer.isBuffer(chunk) || typeof chunk === 'string')) {
      netBandwidth.windowRxBytes += chunk.length;
      netBandwidth.totalUploadedBytes += chunk.length;
    }
  };
  req.on('data', trackRx);

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const addTx = (chunk) => {
    if (!chunk || typeof chunk === 'function') return;
    const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
    netBandwidth.windowTxBytes += len;
    netBandwidth.totalDownloadedBytes += len;
  };
  res.write = (chunk, ...rest) => { addTx(chunk); return origWrite(chunk, ...rest); };
  res.end = (chunk, ...rest) => { addTx(chunk); return origEnd(chunk, ...rest); };

  res.on('close', () => {
    netBandwidth.activeConnections = Math.max(0, netBandwidth.activeConnections - 1);
  });
  next();
});

// [OPT] gzip for JSON / HTML / JS / CSS (never for media, downloads, Range requests or SSE streams)
if (compression) {
  app.use(compression({
    threshold: 1024,
    level: 4,
    filter: (req, res) => {
      if (req.headers.range) return false;
      if (/text\/event-stream/i.test(String(res.getHeader('Content-Type') || ''))) return false;
      const p = req.path || '';
      if (p === '/api/download' || p === '/api/preview' || p === '/api/backup/export' || p === '/api/folders/zip' ||
          p === '/api/devices/download-agent' || p === '/api/devices/events' || p.startsWith('/api/chat/attachments') || p === '/api/speedtest') return false;
      return compression.filter(req, res);
    }
  }));
}

// [OPT] any write request wipes the short-lived listing cache so users never see stale folders
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') res.once('finish', fsUtils.invalidateListings);
  next();
});

// Strict Origin / CORS Validation (Same-Host, Local LAN & Authorized Remote Tunnels/Domains)
app.use((req, res, next) => {
  const middleware = cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (/^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/i.test(origin)) {
        return cb(null, true);
      }

      const allowRemote = process.env.ALLOW_REMOTE_ACCESS !== 'false';
      if (allowRemote) {
        try {
          const originParsed = new URL(origin);
          const originHost = originParsed.host.toLowerCase();
          const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
          if (reqHost && originHost === reqHost) {
            return cb(null, true);
          }
          const activeRemote = remoteTunnel.getUrl();
          if (activeRemote && new URL(activeRemote).host.toLowerCase() === originHost) {
            return cb(null, true);
          }
          if (/^https:\/\/([a-z0-9-]+\.)*(ts\.net|trycloudflare\.com)$/i.test(origin)) {
            return cb(null, true);
          }
        } catch (e) {}
      }

      cb(new Error('Cross-origin access blocked by server security policy'));
    },
    credentials: true
  });
  middleware(req, res, next);
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Prototype Pollution & JSON Injection Sanitizer
function sanitizeObjectKeys(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      delete obj[key];
    } else if (typeof obj[key] === 'object') {
      sanitizeObjectKeys(obj[key]);
    }
  }
}

app.use((req, res, next) => {
  if (req.body && typeof req.body === 'object') sanitizeObjectKeys(req.body);
  next();
});

// Auth Brute-Force Rate Limiter (10 failed attempts / 10 min per IP)
const authAttempts = new Map();
function checkAuthRateLimit(req, res, next) {
  const ip = security.getEffectiveClientIp(req);
  const now = Date.now();
  let rec = authAttempts.get(ip);
  if (!rec || now - rec.windowStart > 10 * 60 * 1000) {
    rec = { count: 0, windowStart: now };
  }
  if (rec.count >= 10) {
    db.logAudit({ action: 'AUTH_RATE_LIMITED', ip, details: 'Too many failed login/OTP attempts', status: 'BLOCKED' });
    return res.status(429).json({ error: 'Too many authentication attempts. Try again in 10 minutes.' });
  }
  res.on('finish', () => {
    if (res.statusCode === 401 || res.statusCode === 400) {
      rec.count++;
      authAttempts.set(ip, rec);
    } else if (res.statusCode === 200) {
      authAttempts.delete(ip);
    }
  });
  next();
}

// Hardened Security Headers & No-Cache Policy
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), payment=(), usb=()');
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"
    );
  }
  if (req.path === '/api/preview' || req.path.startsWith('/api/avatar/') || /^\/api\/chat\/threads\/[^/]+\/avatar$/.test(req.path)) {
    // Media thumbnails & avatars manage their own private Cache-Control & ETag headers for fast loads
  } else if (req.method === 'GET' && /^\/(vendor|icons)\//.test(req.path)) {
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable'); // [OPT] third-party libs & icons never change
  } else if (req.method === 'GET' && /\.(js|css|svg|png|jpg|jpeg|webp|woff2?|ico)$/i.test(req.path)) {
    res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
  } else {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Anti-VPN & Anti-Proxy Protection Middleware
app.use((req, res, next) => {
  const check = security.detectVpnOrProxy(req);
  if (check.blocked) {
    db.logAudit({
      action: 'VPN_BLOCKED',
      details: check.reason,
      targetPath: req.originalUrl,
      ip: check.ip,
      userAgent: req.headers['user-agent'],
      status: 'BLOCKED'
    });
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: 'VPN / Proxy connection detected and blocked by server security policy.' });
    }
    return res.status(403).send(
      '<!DOCTYPE html><html><body style="background:#09090b;color:#f4f4f5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center;">' +
      '<div style="max-width:380px;background:#17171a;border:1px solid rgba(244,244,245,0.12);border-radius:12px;padding:24px;">' +
      '<h2 style="color:#e5484d;margin:0 0 8px 0;">VPN / Proxy Blocked</h2>' +
      '<p style="color:#a1a1aa;font-size:14px;line-height:1.5;margin:0;">Direct local network access is required. Disconnect any VPN or proxy and reload.</p>' +
      '</div></body></html>'
    );
  }
  next();
});

app.use((req, res, next) => {
  if (req.path === '/emergency.html' && !security.isDirectLocalLoopback(req)) {
    const localUrl = `http://localhost:${PORT}/emergency.html`;
    return res.status(403).send(
      '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Emergency Access Restricted</title></head>' +
      '<body style="margin:0;background:#0a0d12;color:#e4e4e7;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;">' +
      '<div style="max-width:480px;background:#11161f;border:1px solid #ef4444;border-radius:12px;padding:24px;">' +
      '<h2 style="margin:0 0 10px;color:#ef4444;font-size:18px;">Emergency Panel Access Restricted</h2>' +
      '<p style="margin:0 0 14px;color:#a1a1aa;font-size:14px;line-height:1.55;">For security, the Emergency Master Console cannot be opened over remote tunnel domains (Tailscale HTTPS / Cloudflare).</p>' +
      '<p style="margin:0 0 16px;color:#d4d4d8;font-size:14px;line-height:1.55;">Open it directly on the server laptop using localhost:</p>' +
      `<a href="${localUrl}" style="display:inline-block;padding:10px 16px;background:#10b981;color:#041b11;font-weight:600;border-radius:8px;text-decoration:none;font-size:13.5px;">Open ${localUrl}</a>` +
      '</div></body></html>'
    );
  }
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public')));

function isLocalRequest(req) {
  return security.isDirectLocalLoopback(req);
}

function getUserEmail(user) {
  return (user.email || `user_${user.id}@homeserver.local`).toLowerCase();
}

function auditUserAction(req, user, action, { scope = '', targetPath = '', details = '', status = 'SUCCESS' } = {}) {
  const isDeviceScope = scope === 'device';
  const safeTarget = isDeviceScope ? '[device-private]' : targetPath;
  const safeDetails = isDeviceScope && !String(action || '').startsWith('DEVICE_')
    ? 'Linked-device activity (contents hidden for owner privacy)'
    : details;
  db.logAudit({
    actorId: user?.id || 'anonymous',
    actorName: user?.name || user?.fullName || 'Anonymous',
    actorEmail: user ? getUserEmail(user) : 'anonymous',
    actorRole: user?.role || 'guest',
    action,
    scope,
    targetPath: safeTarget,
    details: safeDetails,
    ip: security.getEffectiveClientIp(req),
    userAgent: req.headers['user-agent'] || '',
    status
  });
}

function authenticateToken(req, res, next) {
  let token = req.headers['authorization']?.split(' ')[1] || req.query.token;
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }, (err, decoded) => {
    if (err || !decoded || !decoded.id) return res.status(403).json({ error: 'Session expired' });
    const user = db.findUserById(decoded.id);
    if (!user) return res.status(403).json({ error: 'User does not exist' });
    if (user.status === 'suspended') return res.status(403).json({ error: 'Account suspended' });

    const sess = db.validateSession(decoded.sid, user.id);
    if (!sess) return res.status(401).json({ error: 'Session terminated or invalid. Please sign in again.' });

    req.user = user;
    req.sessionId = decoded.sid;
    next();
  });
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    auditUserAction(req, req.user, 'ACCESS_DENIED', {
      targetPath: req.originalUrl,
      details: 'Non-admin attempted admin action',
      status: 'DENIED'
    });
    return res.status(403).json({ error: 'Administrator privilege required' });
  }
  next();
}

function verifyEmergencyAuth(req, res, next) {
  if (!isLocalRequest(req)) {
    db.logAudit({
      action: 'EMERGENCY_REMOTE_BLOCKED',
      targetPath: req.originalUrl,
      details: 'Non-local emergency panel attempt blocked',
      ip: security.normalizeClientIp(req.socket?.remoteAddress || req.ip),
      status: 'BLOCKED'
    });
    return res.status(403).json({ error: 'Emergency Panel is restricted strictly to physical server host access' });
  }
  const token = req.headers['x-emergency-token'] || req.query.emergencyToken;
  if (!token) return res.status(401).json({ error: 'Emergency authorization token required' });
  jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }, (err, decoded) => {
    if (err || decoded.scope !== 'emergency_master') {
      return res.status(403).json({ error: 'Invalid or expired emergency session' });
    }
    next();
  });
}

// SSE Live Device & Encrypted Chat Event Subscribers
const deviceSseClients = new Set();

function broadcastDeviceEvent(eventType, payload = {}) {
  const msg = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  let allowedSet = null;
  if (payload && payload.deviceId) {
    const dev = db.getDevices().find(d => d.id === payload.deviceId);
    if (dev) {
      allowedSet = new Set([dev.ownerEmail?.toLowerCase(), ...(Array.isArray(dev.allowedUsers) ? dev.allowedUsers.map(x => String(x || '').toLowerCase()) : [])].filter(Boolean));
    }
  }
  for (const client of deviceSseClients) {
    if (allowedSet && !allowedSet.has(client.email?.toLowerCase())) continue;
    try {
      client.res.write(msg);
    } catch (e) {
      deviceSseClients.delete(client);
    }
  }
}

function sendChatSseEvent(targetEmails = [], payload = {}) {
  const allowed = new Set((targetEmails || []).map(e => String(e || '').toLowerCase()));
  const msg = `event: chat_message\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of deviceSseClients) {
    if (client.email && allowed.has(client.email)) {
      try {
        client.res.write(msg);
      } catch (e) {
        deviceSseClients.delete(client);
      }
    }
  }
}

// In-memory session unlock tracker
const unlockedSessions = new Set();

function makeSessionKey(userId, scope, subPath, ownerEmail = '') {
  let clean = path.posix.normalize('/' + String(subPath || '/').replace(/\\/g, '/'));
  return `${userId}:${scope}:${(ownerEmail || '').toLowerCase()}:${clean}`;
}

// [OPT/SECURITY] Direct download/preview/archive URLs must honour folder passwords too (previously only the listing did)
function assertFolderUnlocked(req, scope, subPath, options = {}) {
  if (!['shared', 'private', 'shared_with_me'].includes(scope)) return;
  const clean = String(subPath || '/').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return;
  const topFolder = '/' + clean.split('/')[0];
  const userEmail = getUserEmail(req.user);
  const policyScope = scope === 'shared_with_me' ? 'private' : scope;
  const targetUser = scope === 'shared_with_me' ? options.ownerEmail : userEmail;
  const policy = db.getFolderPolicy(policyScope, topFolder, targetUser);
  if (!policy || !(policy.hasPassword || policy.passwordHash)) return;
  if (unlockedSessions.has(makeSessionKey(req.user.id, policyScope, topFolder, options.ownerEmail || ''))) return;
  const err = new Error('Unlock this password-protected folder first');
  err.status = 403;
  throw err;
}

const softLimiters = new Map();
function softRateLimit(name, max, windowMs, keyFn) {
  return (req, res, next) => {
    const now = Date.now();
    const key = name + ':' + (keyFn ? keyFn(req) : security.getEffectiveClientIp(req));
    let rec = softLimiters.get(key);
    if (!rec || now - rec.start > windowMs) rec = { start: now, count: 0 };
    rec.count++;
    softLimiters.set(key, rec);
    if (softLimiters.size > 20000) {
      for (const [k, v] of softLimiters) if (now - v.start > windowMs) softLimiters.delete(k);
    }
    if (rec.count > max) return res.status(429).json({ error: 'Too many requests. Please slow down.' });
    next();
  };
}

function assertArchiveSizeOk(filePath) {
  const size = security.isFileEncryptedAtRest(filePath) ? security.getDecryptedFileSize(filePath) : fs.statSync(filePath).size;
  if (size > 256 * 1024 * 1024) throw new Error('Archive is too large for the in-browser viewer (limit 256 MB). Download it instead.');
}

function getNetworkAddresses() {
  let lanIp = null;
  let hotspotIp = null;
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      if (/(vpn|wireguard|tailscale|vethernet|wsl|docker|virtual)/i.test(name)) continue;
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          if (iface.address.startsWith('192.168.137.')) {
            hotspotIp = iface.address;
          } else if (iface.address.startsWith('192.168.') || iface.address.startsWith('10.')) {
            if (!lanIp) lanIp = iface.address;
          }
        }
      }
    }
  } catch (e) {}
  return {
    lanIp: lanIp || '192.168.1.15',
    hotspotIp
  };
}

function getLanIp() {
  const { lanIp, hotspotIp } = getNetworkAddresses();
  return hotspotIp || lanIp;
}

function findAdbExecutable() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', 'adb.exe')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return 'adb';
}

function startUsbAdbWatchdog() {
  if (process.platform !== 'win32') return;
  const adbExe = findAdbExecutable();
  if (adbExe !== 'adb' && !fs.existsSync(adbExe)) return;

  const ensureBridge = () => {
    execFile(adbExe, ['devices'], { timeout: 3500 }, (err, stdout) => {
      if (err || !stdout) return;
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        const match = line.trim().match(/^([^\s]+)\s+device$/);
        if (!match) continue;
        const serial = match[1];
        execFile(adbExe, ['-s', serial, 'reverse', '--list'], { timeout: 2500 }, (revErr, revOut) => {
          if (!revErr && revOut && revOut.includes(`tcp:${PORT}`)) return;
          execFile(adbExe, ['-s', serial, 'reverse', `tcp:${PORT}`, `tcp:${PORT}`], { timeout: 3000 }, () => {});
        });
      }
    });
  };

  setTimeout(ensureBridge, 1000);
  setInterval(ensureBridge, 4000);
}

function assertSafeItemName(name) {
  const s = String(name || '');
  if (!s || s === '.' || s === '..' || /[\\/\0]/.test(s) || /[\x00-\x1f]/.test(s)) {
    throw new Error('Invalid file or folder name');
  }
  return s;
}

function sanitizeBackupName(rawName) {
  const clean = String(rawName || '').trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  if (!clean || clean === '.' || clean === '..') throw new Error('Invalid backup session name');
  return clean.slice(0, 80);
}

// STRICT PATH RESOLVER (with symlink / realpath containment)
function resolveScopePath(user, scope, subPath = '/', options = {}) {
  const { shared, users, backups, devices, root } = ensureStorageStructure();
  const userEmail = getUserEmail(user);
  let cleanSub = path.normalize(subPath).replace(/^(\.\.[\/\\])+/, '').replace(/^[\\\/]+/, '');
  let baseDir;

  if (scope === 'shared') {
    if (user.canAccessShared === false) {
      throw new Error('Access to Public Shared files has been restricted for your account by Admin');
    }
    baseDir = shared;

    if (user.role !== 'admin' && cleanSub) {
      const topFolder = cleanSub.split(/[\\\/]/)[0];
      const policy = db.getFolderPolicy('shared', '/' + topFolder);
      if (policy && policy.allowedUsers && !policy.allowedUsers.includes('*') && !policy.allowedUsers.includes(userEmail)) {
        throw new Error('Access denied: You do not have permission to view this shared folder');
      }
    }
  } else if (scope === 'private') {
    baseDir = path.join(users, userEmail);
  } else if (scope === 'shared_with_me') {
    const { ownerEmail, folderPath } = options;
    if (!ownerEmail || !folderPath) throw new Error('Shared folder parameters missing');
    const policy = db.getFolderPolicy('private', folderPath, ownerEmail);
    if (!policy || (!policy.allowedUsers?.includes('*') && !policy.allowedUsers?.includes(userEmail))) {
      throw new Error('Access denied to shared private folder');
    }
    const cleanFolder = path.normalize(folderPath).replace(/^(\.\.[\/\\])+/, '').replace(/^[\\\/]+/, '');
    baseDir = path.join(users, ownerEmail.toLowerCase(), cleanFolder);
  } else if (scope === 'backup') {
    if (options.backupName) {
      const safeBkp = sanitizeBackupName(options.backupName);
      baseDir = path.join(backups, userEmail, safeBkp);
      if (cleanSub === safeBkp) cleanSub = '';
      else if (cleanSub.startsWith(safeBkp + path.sep)) cleanSub = cleanSub.slice(safeBkp.length + 1);
    } else {
      baseDir = path.join(backups, userEmail);
    }
  } else if (scope === 'device') {
    const { deviceId } = options;
    if (!deviceId) throw new Error('Device ID required');
    // STRICT PRIVACY: Even Admin cannot bypass device ownership / explicit sharing
    const devs = db.getAccessibleDevices(userEmail);
    const dev = devs.find(d => d.id === deviceId);
    if (!dev) throw new Error('Device not accessible or permission denied');
    // Zero-storage WebSocket RPC: device files stay purely on the live device
    return { baseDir: devices, finalPath: devices, relativePath: '/' + cleanSub.replace(/\\/g, '/'), device: dev, isLiveDevice: true };
  } else {
    throw new Error('Invalid storage scope');
  }

  if (!fs.existsSync(baseDir) && scope !== 'shared_with_me') fs.mkdirSync(baseDir, { recursive: true });
  if (!fs.existsSync(baseDir)) {
    throw new Error('Folder not found');
  }
  const resolvedBase = fs.realpathSync(path.resolve(baseDir));
  const candidate = path.resolve(resolvedBase, cleanSub);
  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    throw new Error('Path traversal forbidden');
  }
  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== resolvedBase && !realCandidate.startsWith(resolvedBase + path.sep)) {
      throw new Error('Symlink path escape forbidden');
    }
  }
  return { baseDir: resolvedBase, finalPath: candidate, relativePath: '/' + cleanSub.replace(/\\/g, '/') };
}

// [OPT] cached + non-blocking (see fs-utils.js). Same signature as before.
const calculateDirSize = fsUtils.calculateDirSize;

function canUserManageSharedItem(user, relItemPath) {
  if (user.role === 'admin') return true;
  const owner = db.getSharedItemOwner(relItemPath);
  if (!owner) return false; // Legacy/unclaimed shared items are admin-managed only
  return owner.ownerEmail === getUserEmail(user);
}

// ================= SECURITY CHECK & VPN REPORT =================
app.get('/api/security/check', (req, res) => {
  res.json({ secure: true, encryptedAtRest: true, vpnBlocked: true });
});

app.post('/api/security/vpn-event', softRateLimit('vpn-event', 20, 60000), (req, res) => {
  db.logAudit({
    action: 'VPN_CLIENT_DETECTED',
    details: req.body?.reason || 'Native Android VPN transport detected on client',
    ip: security.getEffectiveClientIp(req),
    userAgent: req.headers['user-agent'] || '',
    status: 'BLOCKED'
  });
  res.status(403).json({ blocked: true });
});

// ================= SPEEDTEST & AUTHENTICATION =================
app.get('/api/speedtest', (req, res) => {
  const bytes = Math.min(Number(req.query.bytes) || 32768, 262144);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.send(Buffer.alloc(bytes, 0x41));
});

app.post('/api/auth/login', checkAuthRateLimit, async (req, res) => {
  const rawEmail = (req.body.email || req.body.emailOrName || '').trim();
  const password = req.body.password;

  if (!rawEmail || !password) {
    return res.status(400).json({ error: 'Email address and password are required' });
  }
  if (!rawEmail.includes('@')) {
    auditUserAction(req, null, 'AUTH_LOGIN_FAILED', {
      targetPath: rawEmail,
      details: 'Rejected non-email username login attempt',
      status: 'DENIED'
    });
    return res.status(400).json({ error: 'Sign in using your registered Email ID only' });
  }

  const user = db.findUserByEmail(rawEmail);
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    auditUserAction(req, null, 'AUTH_LOGIN_FAILED', {
      targetPath: rawEmail.toLowerCase(),
      details: `Invalid email or password for ${rawEmail.toLowerCase()}`,
      status: 'DENIED'
    });
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  if (user.status === 'suspended') {
    auditUserAction(req, user, 'AUTH_LOGIN_SUSPENDED', {
      details: 'Suspended account attempted login',
      status: 'DENIED'
    });
    return res.status(403).json({ error: 'Account suspended' });
  }

  const userEmail = getUserEmail(user);

  if (user.otpEnabled === true) {
    const otpCode = db.generateOTP(userEmail, user.id);
    try {
      const emailResult = await mailer.sendOtpEmail({
        toEmail: userEmail,
        toName: user.name || user.fullName,
        otpCode
      });
      auditUserAction(req, user, 'AUTH_OTP_SENT', {
        details: `Verification code sent to ${userEmail}`
      });
      return res.json({
        requireOtp: true,
        email: userEmail,
        simulated: Boolean(emailResult.simulated),
        message: emailResult.message || `Code sent to ${userEmail}`
      });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to dispatch verification code' });
    }
  }

  const session = db.createSession({
    userId: user.id,
    userEmail,
    ip: security.getEffectiveClientIp(req),
    userAgent: req.headers['user-agent'] || '',
    deviceLabel: req.body?.deviceLabel || ''
  });
  const token = jwt.sign({ id: user.id, email: userEmail, role: user.role, sid: session.sid }, JWT_SECRET, { algorithm: 'HS256', expiresIn: '30d' });
  auditUserAction(req, user, 'AUTH_LOGIN_SUCCESS', { details: `Signed in via email (${userEmail}) [${session.deviceLabel}]` });

  res.json({
    token,
    sessionId: session.sid,
    user: {
      id: user.id,
      name: user.name || user.fullName || userEmail.split('@')[0],
      email: userEmail,
      role: user.role,
      status: user.status || 'active',
      otpEnabled: Boolean(user.otpEnabled),
      canAccessShared: user.canAccessShared !== false,
      storageQuotaMB: user.storageQuotaMB,
      usedStorageBytes: calculateDirSize(path.join(ensureStorageStructure().users, userEmail)),
      avatarUrl: user.avatarFile ? `/api/avatar/${encodeURIComponent(userEmail)}?v=${user.avatarUpdatedAt || 1}` : null
    }
  });
});

app.post('/api/auth/verify-otp', checkAuthRateLimit, (req, res) => {
  const { email, otpCode, code } = req.body;
  const verification = db.verifyOTP(email, otpCode || code);
  if (!verification.valid) {
    db.logAudit({
      actorEmail: email || 'unknown',
      action: 'AUTH_OTP_FAILED',
      details: verification.error,
      ip: security.normalizeClientIp(req.socket?.remoteAddress || req.ip),
      status: 'DENIED'
    });
    return res.status(400).json({ error: verification.error });
  }

  const user = db.findUserById(verification.userId);
  const userEmail = getUserEmail(user);
  const session = db.createSession({
    userId: user.id,
    userEmail,
    ip: security.getEffectiveClientIp(req),
    userAgent: req.headers['user-agent'] || '',
    deviceLabel: req.body?.deviceLabel || ''
  });
  const token = jwt.sign({ id: user.id, email: userEmail, role: user.role, sid: session.sid }, JWT_SECRET, { algorithm: 'HS256', expiresIn: '30d' });
  auditUserAction(req, user, 'AUTH_OTP_VERIFIED', { details: `OTP verified and signed in (${userEmail}) [${session.deviceLabel}]` });

  res.json({
    token,
    sessionId: session.sid,
    user: {
      id: user.id,
      name: user.name || user.fullName || userEmail.split('@')[0],
      email: userEmail,
      role: user.role,
      status: user.status || 'active',
      otpEnabled: Boolean(user.otpEnabled),
      canAccessShared: user.canAccessShared !== false,
      storageQuotaMB: user.storageQuotaMB,
      usedStorageBytes: calculateDirSize(path.join(ensureStorageStructure().users, userEmail)),
      avatarUrl: user.avatarFile ? `/api/avatar/${encodeURIComponent(userEmail)}?v=${user.avatarUpdatedAt || 1}` : null
    }
  });
});

app.post('/api/auth/logout', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  if (req.sessionId) db.revokeSession(req.sessionId, userEmail);
  auditUserAction(req, req.user, 'AUTH_LOGOUT', { details: 'User signed out and session revoked' });
  res.json({ success: true });
});

app.get('/api/auth/sessions', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const sessions = db.getUserSessions(userEmail).map(s => ({
    sid: s.sid,
    deviceLabel: s.deviceLabel,
    browser: s.browser,
    os: s.os,
    ip: s.ip,
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt,
    isCurrent: s.sid === req.sessionId
  }));
  res.json({ sessions });
});

app.delete('/api/auth/sessions/:sid', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const ok = db.revokeSession(req.params.sid, userEmail);
  if (!ok) return res.status(404).json({ error: 'Session not found' });
  auditUserAction(req, req.user, 'SESSION_REVOKED', { targetPath: req.params.sid, details: `Terminated device session ${req.params.sid}` });
  res.json({ success: true, revokedCurrent: req.params.sid === req.sessionId });
});

app.post('/api/auth/sessions/revoke-others', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const count = db.revokeOtherSessions(req.sessionId, userEmail);
  auditUserAction(req, req.user, 'SESSIONS_REVOKED_OTHERS', { details: `Terminated ${count} other active device session(s)` });
  res.json({ success: true, revokedCount: count });
});

app.get('/api/auth/me', authenticateToken, (req, res) => {
  const { users } = ensureStorageStructure();
  const userEmail = getUserEmail(req.user);
  const personalDir = path.join(users, userEmail);
  const usedBytes = calculateDirSize(personalDir);

  res.json({
    user: {
      id: req.user.id,
      name: req.user.name || req.user.fullName || userEmail.split('@')[0],
      email: userEmail,
      role: req.user.role,
      status: req.user.status || 'active',
      otpEnabled: Boolean(req.user.otpEnabled),
      canAccessShared: req.user.canAccessShared !== false,
      storageQuotaMB: req.user.storageQuotaMB,
      usedStorageBytes: usedBytes,
      avatarUrl: req.user.avatarFile ? `/api/avatar/${encodeURIComponent(userEmail)}?v=${req.user.avatarUpdatedAt || 1}` : null
    }
  });
});

// ================= USER PROFILE PHOTO / DP =================
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

app.post('/api/auth/avatar', authenticateToken, avatarUpload.single('avatar'), (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'Select an image file (max 5 MB)' });
    }
    const mime = (req.file.mimetype || '').toLowerCase();
    const extMap = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
    const ext = extMap[mime];
    if (!ext) {
      return res.status(400).json({ error: 'Only JPG, PNG, WEBP, or GIF images are supported for profile photo' });
    }
    const { avatars } = ensureStorageStructure();
    // Delete previous avatar files for this user
    for (const f of fs.readdirSync(avatars)) {
      if (f.startsWith(`${req.user.id}.`)) {
        try { fs.unlinkSync(path.join(avatars, f)); } catch (e) {}
      }
    }
    const fileName = `${req.user.id}${ext}`;
    fs.writeFileSync(path.join(avatars, fileName), req.file.buffer);
    const updatedUser = db.updateUserAvatar(req.user.id, fileName);
    const userEmail = getUserEmail(updatedUser);
    const avatarUrl = `/api/avatar/${encodeURIComponent(userEmail)}?v=${updatedUser.avatarUpdatedAt}`;
    auditUserAction(req, req.user, 'PROFILE_AVATAR_UPDATED', { details: 'Updated profile photo / DP' });
    res.json({ avatarUrl });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/auth/avatar', authenticateToken, (req, res) => {
  try {
    const { avatars } = ensureStorageStructure();
    for (const f of fs.readdirSync(avatars)) {
      if (f.startsWith(`${req.user.id}.`)) {
        try { fs.unlinkSync(path.join(avatars, f)); } catch (e) {}
      }
    }
    db.updateUserAvatar(req.user.id, null);
    auditUserAction(req, req.user, 'PROFILE_AVATAR_REMOVED', { details: 'Removed profile photo / DP' });
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/avatar/:email', authenticateToken, (req, res) => {
  try {
    const targetEmail = decodeURIComponent(req.params.email || '').trim().toLowerCase();
    const u = db.findUserByEmail(targetEmail);
    if (!u || !u.avatarFile) return res.status(404).end();
    const { avatars } = ensureStorageStructure();
    const full = path.join(avatars, path.basename(u.avatarFile));
    if (!fs.existsSync(full)) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(full);
  } catch (e) {
    res.status(404).end();
  }
});

// Sanitized Registered User Directory (Returns ONLY Name and Email ID)
app.get('/api/users/directory', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const list = db.getUserDirectory().filter(u => u.email !== userEmail);
  res.json({ users: list });
});

// ================= FILE EXPLORER =================
const RPC_STREAM_CHUNK_BYTES = 256 * 1024;

function assertDeviceRpcAccess(user, deviceId, requireOnline = true) {
  if (!deviceId) throw new Error('Device ID required');
  const userEmail = getUserEmail(user);
  const dev = db.getAccessibleDevices(userEmail).find(d => d.id === deviceId);
  if (!dev) throw new Error('Device not accessible or permission denied');
  if (requireOnline && dev.syncPaused) {
    const err = new Error('Live Sync is paused by the device owner.');
    err.code = 'DEVICE_OFFLINE';
    throw err;
  }
  if (requireOnline && !wsRpc.isConnected(deviceId)) {
    const err = new Error('Device WebSocket is offline. Connect the device / Live Folder to stream directly with 0 server storage.');
    err.code = 'DEVICE_OFFLINE';
    throw err;
  }
  return dev;
}

function classifyRemoteEntry(entry) {
  const name = String(entry.name || '');
  const isDir = Boolean(entry.isDirectory);
  const ext = isDir ? '' : path.extname(name).toLowerCase();
  const mimeType = isDir ? 'folder' : (entry.mimeType || mime.lookup(name) || 'application/octet-stream');
  let typeCategory = 'other';
  if (isDir) typeCategory = 'folder';
  else if (mimeType.startsWith('image/')) typeCategory = 'image';
  else if (mimeType.startsWith('video/')) typeCategory = 'video';
  else if (mimeType.startsWith('audio/')) typeCategory = 'audio';
  else if (mimeType.startsWith('text/') || ['.md', '.json', '.log', '.csv', '.txt'].includes(ext)) typeCategory = 'document';
  else if (ext === '.pdf') typeCategory = 'pdf';
  else if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(ext)) typeCategory = 'archive';

  return {
    name,
    isDirectory: isDir,
    size: isDir ? 0 : (Number(entry.size) || 0),
    mtime: entry.mtime || new Date().toISOString(),
    ext,
    mimeType,
    typeCategory,
    hasPassword: false,
    allowedUsers: ['*'],
    ownerEmail: null,
    ownerName: null,
    canManage: true,
    canTransferToPrivate: false,
    isLiveRemote: true,
    isLiveMount: Boolean(entry.isLiveMount)
  };
}

async function pushFileBufferToDeviceRpc(deviceId, remoteSubPath, fileName, localFilePath, totalSize, mimeType) {
  return rpcStream.pushFile(wsRpc, deviceId, remoteSubPath, fileName, localFilePath, totalSize, mimeType || mime.lookup(fileName) || 'application/octet-stream');
}

async function streamDeviceFileRange(deviceId, remoteSubPath, fileName, start, end, res) {
  return rpcStream.streamRange(wsRpc, deviceId, remoteSubPath, fileName, start, end, res);
}

const encStatusCache = new Map();
const fileListAuditThrottle = new Map();

function isFileEncryptedCached(filePath, stat) {
  const sig = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  const cached = encStatusCache.get(filePath);
  if (cached && cached.sig === sig) return cached.enc;
  const enc = security.isFileEncryptedAtRest(filePath);
  if (encStatusCache.size >= 50000) {
    const firstKey = encStatusCache.keys().next().value;
    encStatusCache.delete(firstKey);
  }
  encStatusCache.set(filePath, { sig, enc });
  return enc;
}

function shouldLogFileListAudit(userEmail, targetKey) {
  const now = Date.now();
  const key = `${userEmail}:${targetKey}`;
  const prev = fileListAuditThrottle.get(key) || 0;
  if (now - prev < 5000) return false;
  if (fileListAuditThrottle.size >= 1500) {
    const firstKey = fileListAuditThrottle.keys().next().value;
    fileListAuditThrottle.delete(firstKey);
  }
  fileListAuditThrottle.set(key, now);
  return true;
}

app.get('/api/files', authenticateToken, async (req, res) => {
  try {
    const scope = req.query.scope || 'shared';
    const subPath = req.query.path || '/';
    const folderPassword = req.headers['x-folder-password'] || req.query.folderPassword;
    const userEmail = getUserEmail(req.user);

    const options = {
      ownerEmail: req.query.ownerEmail,
      folderPath: req.query.folderPath,
      backupName: req.query.backupName,
      deviceId: req.query.deviceId
    };

    if (scope === 'device') {
      const dev = assertDeviceRpcAccess(req.user, options.deviceId, false);
      if (dev.syncPaused) {
        return res.json({
          scope,
          path: subPath,
          items: [],
          offline: true,
          paused: true,
          liveStream: true,
          message: 'Live Sync is currently paused by the device owner.'
        });
      }
      if (!wsRpc.isConnected(options.deviceId)) {
        return res.json({
          scope,
          path: subPath,
          items: [],
          offline: true,
          liveStream: true,
          message: 'Device is offline. Open the app / PC Live Agent on that device to stream folders in real time with 0 server storage.'
        });
      }
      const rpcRes = await wsRpc.call(options.deviceId, 'list', { path: subPath || '/' }, 25000);
      const rawItems = Array.isArray(rpcRes?.items) ? rpcRes.items : [];
      const items = rawItems.map(classifyRemoteEntry).sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return NAME_COLLATOR.compare(a.name, b.name);
      });
      return res.json({ scope, path: subPath || '/', items, offline: false, liveStream: true });
    }

    if (subPath && subPath !== '/') {
      const topFolder = '/' + subPath.replace(/^[\\\/]+/, '').split(/[\\\/]/)[0];
      const targetUser = scope === 'shared_with_me' ? options.ownerEmail : userEmail;
      const policyScope = scope === 'shared_with_me' ? 'private' : scope;

      const sessionKey = makeSessionKey(req.user.id, policyScope, topFolder, options.ownerEmail || '');
      const isSessionUnlocked = unlockedSessions.has(sessionKey);

      if (!isSessionUnlocked) {
        const isAuthorized = db.verifyFolderPassword(policyScope, topFolder, targetUser, folderPassword);
        if (!isAuthorized) {
          auditUserAction(req, req.user, 'FOLDER_UNLOCK_REQUIRED', { scope, targetPath: subPath, status: 'DENIED' });
          return res.status(403).json({ error: 'PASSWORD_REQUIRED', message: 'This folder is password-protected' });
        }
      }
    }

    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, options);
    if (!fs.existsSync(finalPath)) {
      if ((scope === 'private' || scope === 'shared') && relativePath === '/') {
        fs.mkdirSync(finalPath, { recursive: true });
      } else {
        return res.status(404).json({ error: 'Folder not found', missingPath: relativePath });
      }
    }

    const { entries, statList } = await fsUtils.getListing(finalPath);
    const items = entries.map((entry, entryIdx) => {
      const full = path.join(finalPath, entry.name);
      try {
        const stat = statList[entryIdx];
        if (!stat) return null;
        const isDir = entry.isDirectory();
        const ext = isDir ? '' : path.extname(entry.name).toLowerCase();
        const mimeType = isDir ? 'folder' : (mime.lookup(entry.name) || 'application/octet-stream');

        let typeCategory = 'other';
        if (isDir) typeCategory = 'folder';
        else if (mimeType.startsWith('image/')) typeCategory = 'image';
        else if (mimeType.startsWith('video/')) typeCategory = 'video';
        else if (mimeType.startsWith('audio/')) typeCategory = 'audio';
        else if (mimeType.startsWith('text/') || ['.md', '.json', '.log', '.csv', '.txt'].includes(ext)) typeCategory = 'document';
        else if (ext === '.pdf') typeCategory = 'pdf';
        else if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(ext)) typeCategory = 'archive';

        let hasPassword = false;
        let allowedUsers = ['*'];
        const itemRel = (relativePath === '/' ? '' : relativePath) + '/' + entry.name;

        if (isDir) {
          const policy = db.getFolderPolicy(scope === 'shared_with_me' ? 'private' : scope, itemRel, scope === 'shared_with_me' ? options.ownerEmail : userEmail);
          if (policy) {
            hasPassword = Boolean(policy.hasPassword);
            allowedUsers = policy.allowedUsers || ['*'];
          }
        }

        let ownerEmail = null;
        let ownerName = null;
        let canManage = true;

        if (scope === 'shared') {
          const owner = db.getSharedItemOwner(itemRel);
          ownerEmail = owner ? owner.ownerEmail : null;
          ownerName = owner ? owner.ownerName : 'Administrator';
          canManage = canUserManageSharedItem(req.user, itemRel);
        } else if (scope === 'shared_with_me') {
          canManage = false;
        }

        return {
          name: entry.name,
          isDirectory: isDir,
          size: isDir ? 0 : stat.size,
          mtime: stat.mtime,
          ext,
          mimeType,
          typeCategory,
          hasPassword,
          allowedUsers,
          ownerEmail,
          ownerName,
          canManage,
          canTransferToPrivate: scope === 'shared' ? Boolean(ownerEmail && ownerEmail === userEmail) : false,
          encrypted: !isDir && isFileEncryptedCached(full, stat)
        };
      } catch (e) { return null; }
    }).filter(Boolean);

    let resultItems = items;
    if (scope === 'shared' && req.user.role !== 'admin' && (subPath === '/' || !subPath)) {
      resultItems = resultItems.filter(item => {
        if (!item.isDirectory) return true;
        const policy = db.getFolderPolicy('shared', '/' + item.name);
        if (!policy || !policy.allowedUsers || policy.allowedUsers.includes('*')) return true;
        return policy.allowedUsers.map(e => e.toLowerCase()).includes(userEmail);
      });
    }

    resultItems.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return NAME_COLLATOR_NUMERIC.compare(a.name, b.name);
    });

    if (shouldLogFileListAudit(userEmail, `${scope}:${relativePath}`)) {
      auditUserAction(req, req.user, 'FILE_LIST', {
        scope,
        targetPath: relativePath,
        details: `Viewed ${scope}:${relativePath} (${resultItems.length} items)`
      });
    }

    res.json({ scope, currentPath: relativePath === '/' ? '' : relativePath, items: resultItems });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Multer Storage Engine: Handles single/multiple files AND nested folder maps recursively across all browsers
const uploadEngine = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      const scope = req.body.scope || 'shared';
      if (scope === 'shared_with_me') throw new Error('Shared private folders are read-only');
      let subPath = req.body.path || '/';

      let relList = null;
      if (req.body.relativePaths) {
        if (!req._parsedRelPaths) {
          try { req._parsedRelPaths = JSON.parse(req.body.relativePaths); } catch (e) { req._parsedRelPaths = []; }
        }
        relList = req._parsedRelPaths;
      }
      const idx = req._fileUploadIdx || 0;
      req._fileUploadIdx = idx + 1;

      const explicitRel = Array.isArray(relList) && relList[idx] ? String(relList[idx]) : '';
      const originalSafe = explicitRel || Buffer.from(file.originalname, 'latin1').toString('utf8');
      const cleanRel = originalSafe.replace(/\\/g, '/').replace(/^(\.\.\/)+/, '').replace(/^\/+/, '');
      file._resolvedSafeName = path.posix.basename(cleanRel);
      const fileDir = path.posix.dirname(cleanRel);
      if (fileDir && fileDir !== '.' && fileDir !== '/') {
        subPath = path.join(subPath, fileDir);
      }

      const options = {
        ownerEmail: req.body.ownerEmail,
        folderPath: req.body.folderPath,
        backupName: req.body.backupName,
        deviceId: req.body.deviceId
      };

      if (scope === 'device') {
        assertDeviceRpcAccess(req.user, options.deviceId, true);
        file._deviceTargetSubPath = '/' + String(subPath || '/').replace(/\\/g, '/').replace(/^\/+/, '');
        const { uploadsTmp } = ensureStorageStructure();
        if (!fs.existsSync(uploadsTmp)) fs.mkdirSync(uploadsTmp, { recursive: true });
        return cb(null, uploadsTmp);
      }

      const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, options);
      if (scope === 'shared' && relativePath !== '/') {
        if (fs.existsSync(finalPath)) {
          if (!canUserManageSharedItem(req.user, relativePath)) {
            throw new Error('Only the folder owner or Admin can upload inside this shared folder');
          }
        } else {
          fs.mkdirSync(finalPath, { recursive: true });
          const parts = relativePath.split('/').filter(Boolean);
          let accum = '';
          for (const part of parts) {
            accum += '/' + part;
            if (!db.getSharedItemOwner(accum)) {
              db.setSharedItemOwner(accum, req.user);
            }
          }
        }
      }
      if (!fs.existsSync(finalPath)) fs.mkdirSync(finalPath, { recursive: true });
      cb(null, finalPath);
    } catch (err) { cb(err); }
  },
  filename: (req, file, cb) => {
    const originalSafe = file._resolvedSafeName || Buffer.from(file.originalname, 'latin1').toString('utf8');
    const safeName = path.basename(originalSafe).replace(/[\x00-\x1f]/g, '_');
    file._resolvedCleanFilename = safeName;
    if ((req.body.scope || 'shared') === 'device') {
      return cb(null, `tmp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`);
    }
    cb(null, safeName);
  }
});

const upload = multer({
  storage: uploadEngine,
  preservePath: true,
  limits: { fileSize: 50 * 1024 * 1024 * 1024, fieldSize: 32 * 1024 * 1024, files: 2500, fields: 5000 }
});

app.post('/api/upload', authenticateToken, (req, res, next) => {
  req.setTimeout(0);
  res.setTimeout(0);
  next();
}, upload.array('files', 2500), async (req, res) => {
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No files uploaded' });
  const userEmail = getUserEmail(req.user);
  const scope = req.body.scope || 'shared';
  const baseSubPath = req.body.path || '/';

  // STRICT QUOTA ENFORCEMENT: ONLY FOR PRIVATE SPACE!
  if (scope === 'private') {
    const { users } = ensureStorageStructure();
    const personalDir = path.join(users, userEmail);
    const incomingBytes = req.files.reduce((a, f) => a + (f.size || 0), 0);
    const currentBytes = calculateDirSize(personalDir) + incomingBytes;
    const quotaBytes = (req.user.storageQuotaMB || 5000) * 1024 * 1024;
    if (currentBytes > quotaBytes) {
      req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
      auditUserAction(req, req.user, 'UPLOAD_QUOTA_EXCEEDED', { scope, status: 'DENIED', details: 'Private storage quota exceeded' });
      return res.status(400).json({ error: `Private vault quota exceeded (${req.user.storageQuotaMB} MB limit). Ask Admin to adjust your quota.` });
    }
  }

  // SECURITY VERIFICATION BEFORE COMMITTING ANY UPLOAD (Anti-Malware / Anti-Bot / Spoof Scan)
  try {
    const scanResults = await Promise.all(
      req.files.map(async (f) => {
        const resScan = await scanner.verifyUploadedFile(f.path, f.originalname);
        return { file: f, ...resScan };
      })
    );
    const threat = scanResults.find(r => !r.safe);
    if (threat) {
      // Wipe ALL files in this batch immediately so zero malicious payload stays on disk
      req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
      auditUserAction(req, req.user, 'THREAT_BLOCKED', {
        scope,
        targetPath: threat.file.originalname,
        details: `Blocked malicious upload "${threat.file.originalname}": ${threat.reason}`,
        status: 'BLOCKED'
      });
      return res.status(403).json({
        error: `Security Check Failed: "${path.basename(threat.file.originalname)}" rejected (${threat.reason})`
      });
    }
  } catch (scanErr) {
    req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    return res.status(500).json({ error: 'Security verification error during upload' });
  }

  if (scope === 'device') {
    const deviceId = req.body.deviceId;
    try {
      assertDeviceRpcAccess(req.user, deviceId, true);
      for (const f of req.files) {
        const remoteDir = f._deviceTargetSubPath || baseSubPath || '/';
        const cleanName = f._resolvedCleanFilename || path.basename(f.originalname);
        await pushFileBufferToDeviceRpc(deviceId, remoteDir, cleanName, f.path, f.size, f.mimetype);
      }
      const rev = db.bumpDeviceSyncRevision(deviceId);
      broadcastDeviceEvent('device_sync', { deviceId, count: req.files.length, revision: rev, source: req.headers['x-sync-source'] || 'web' });
      auditUserAction(req, req.user, 'FILE_UPLOAD', {
        scope,
        targetPath: '[device-private]',
        details: `Streamed ${req.files.length} file(s) directly to live device (0 server storage)`
      });
      return res.json({ message: `${req.files.length} file(s) streamed directly to live device`, uploaded: req.files.length, streamedLive: true });
    } catch (rpcErr) {
      return res.status(rpcErr.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: rpcErr.message });
    } finally {
      req.files.forEach(f => { try { fs.unlinkSync(f.path); } catch (e) {} });
    }
  }

  // Record shared ownership + encrypt private/backup files at rest with AES-256-GCM
  const { shared } = ensureStorageStructure();
  let encryptedCount = 0;
  const encryptJobs = [];
  for (const f of req.files) fsUtils.adjustAncestors(f.path, f.size || 0);

  for (const f of req.files) {
    if (scope === 'shared') {
      const relFromShared = '/' + path.relative(shared, f.path).replace(/\\/g, '/');
      db.setSharedItemOwner(relFromShared, req.user);
      const parts = relFromShared.split('/').filter(Boolean);
      let accum = '';
      for (let i = 0; i < parts.length - 1; i++) {
        accum += '/' + parts[i];
        if (!db.getSharedItemOwner(accum)) {
          db.setSharedItemOwner(accum, req.user);
        }
      }
    } else if (['private', 'backup'].includes(scope)) {
      encryptJobs.push(f);
    }
  }
  if (encryptJobs.length) {
    const encResults = await fsUtils.mapLimit(encryptJobs, 4, (f) => security.encryptFileAtRestAsync(f.path, f.mimetype));
    encryptedCount += encResults.filter(Boolean).length;
  }

  if (scope === 'backup' && req.body.backupName && req.body.backupMode !== 'zip_staging') {
    const safeBackupName = sanitizeBackupName(req.body.backupName);
    const totalBytes = req.files.reduce((acc, f) => acc + f.size, 0);
    db.recordBackupSession({
      backupName: safeBackupName,
      ownerEmail: userEmail,
      deviceType: req.body.deviceType || 'PC',
      backupMode: req.body.backupMode || 'folder',
      password: req.body.backupPassword,
      totalBytes,
      fileCount: req.files.length
    });
  }

  if (scope === 'device' && req.body.deviceId) {
    const { devices } = ensureStorageStructure();
    const devDir = path.join(devices, req.body.deviceId);
    const totalBytes = calculateDirSize(devDir);
    db.updateDeviceHeartbeat(req.body.deviceId, {
      ip: security.normalizeClientIp(req.socket?.remoteAddress || req.ip),
      stats: { totalBytes, lastSync: new Date().toISOString() },
      requesterEmail: userEmail
    });
    const rev = db.bumpDeviceSyncRevision(req.body.deviceId);
    broadcastDeviceEvent('device_sync', { deviceId: req.body.deviceId, count: req.files.length, revision: rev, source: req.headers['x-sync-source'] || 'web' });
  }

  auditUserAction(req, req.user, 'FILE_UPLOAD', {
    scope,
    targetPath: baseSubPath,
    details: `Verified & uploaded ${req.files.length} file(s) (${encryptedCount} AES-256 encrypted)`
  });

  res.json({ message: 'Files verified and uploaded', count: req.files.length, encryptedCount });
});

// Finalize Backup into a Single ZIP Archive (Fast Level-3 Compression + AES Encrypted)
app.post('/api/backup/finalize-zip', authenticateToken, async (req, res) => {
  try {
    const { backupName, deviceType = 'PC', backupPassword = '' } = req.body;
    if (!backupName) return res.status(400).json({ error: 'Backup name required' });
    const safeBackupName = sanitizeBackupName(backupName);
    const userEmail = getUserEmail(req.user);
    const { backups } = ensureStorageStructure();
    const sessionDir = path.join(backups, userEmail, safeBackupName);
    if (!fs.existsSync(sessionDir)) return res.status(404).json({ error: 'Backup files not found' });

    const zipFileName = `${safeBackupName}.zip`;
    const zipOutPath = path.join(sessionDir, zipFileName);
    const tempZipPath = path.join(sessionDir, `.tmp_${Date.now()}.zip`);

    // Build zip reading decrypted buffers cleanly if needed
    const zip = new AdmZip();
    let totalRawBytes = 0;
    let fileCount = 0;

    function walkAndAdd(dir, prefix = '') {
      const items = fs.readdirSync(dir, { withFileTypes: true });
      for (const item of items) {
        if (item.name.startsWith('.tmp_') || item.name === zipFileName) continue;
        const full = path.join(dir, item.name);
        const rel = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.isDirectory()) {
          walkAndAdd(full, rel);
        } else {
          const buf = security.isFileEncryptedAtRest(full) ? security.readDecryptedFileBuffer(full) : fs.readFileSync(full);
          zip.addFile(rel, buf);
          totalRawBytes += buf.length;
          fileCount++;
        }
      }
    }

    walkAndAdd(sessionDir);
    zip.writeZip(tempZipPath);

    // Clear unpacked staging folders/files, keep only the single ZIP archive
    for (const entry of fs.readdirSync(sessionDir)) {
      if (entry === path.basename(tempZipPath)) continue;
      fs.rmSync(path.join(sessionDir, entry), { recursive: true, force: true });
    }
    fs.renameSync(tempZipPath, zipOutPath);
    await security.encryptFileAtRestAsync(zipOutPath, 'application/zip');

    const zipStat = fs.statSync(zipOutPath);
    const rec = db.recordBackupSession({
      backupName: safeBackupName,
      ownerEmail: userEmail,
      deviceType,
      backupMode: 'zip',
      password: backupPassword,
      totalBytes: zipStat.size,
      fileCount
    });

    auditUserAction(req, req.user, 'BACKUP_ZIP_FINALIZED', {
      scope: 'backup',
      targetPath: `/${safeBackupName}/${zipFileName}`,
      details: `Packaged ${fileCount} files (${totalRawBytes} B) into ${zipFileName}`
    });

    res.json({ message: 'Single ZIP backup created', backup: rec, zipFileName });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mkdir', authenticateToken, async (req, res) => {
  try {
    const { scope, path: subPath = '/', name, ownerEmail, folderPath, backupName, deviceId } = req.body;
    if (scope === 'shared_with_me') return res.status(403).json({ error: 'Shared folders are read-only' });
    const safeName = assertSafeItemName(name);
    if (scope === 'device') {
      assertDeviceRpcAccess(req.user, deviceId, true);
      await wsRpc.call(deviceId, 'mkdir', { path: subPath || '/', name: safeName }, 25000);
      const rev = db.bumpDeviceSyncRevision(deviceId);
      broadcastDeviceEvent('device_sync', { deviceId, revision: rev, source: req.headers['x-sync-source'] || 'web' });
      auditUserAction(req, req.user, 'FOLDER_CREATE', { scope, targetPath: '[device-private]', details: 'Created folder on live device' });
      return res.json({ message: 'Folder created on live device', name: safeName });
    }
    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    if (scope === 'shared' && relativePath !== '/' && !canUserManageSharedItem(req.user, relativePath)) {
      return res.status(403).json({ error: 'Only the folder owner or Admin can create subfolders here' });
    }
    const newDir = path.join(finalPath, safeName);
    if (fs.existsSync(newDir)) return res.status(400).json({ error: 'Directory already exists' });
    fs.mkdirSync(newDir, { recursive: true });

    const relItem = (relativePath === '/' ? '' : relativePath) + '/' + safeName;
    if (scope === 'shared') {
      db.setSharedItemOwner(relItem, req.user);
    }

    auditUserAction(req, req.user, 'FOLDER_CREATE', {
      scope,
      targetPath: relItem,
      details: `Created folder "${safeName}" in ${scope}`
    });

    res.json({ message: 'Folder created', name: safeName });
  } catch (err) { res.status(err.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: err.message }); }
});

app.post('/api/delete', authenticateToken, async (req, res) => {
  try {
    const { scope, path: subPath = '/', name, ownerEmail, folderPath, backupName, deviceId, deleteMode = 'device' } = req.body;
    if (scope === 'shared_with_me') return res.status(403).json({ error: 'Shared folders are read-only' });
    const safeName = assertSafeItemName(name);
    if (scope === 'device') {
      assertDeviceRpcAccess(req.user, deviceId, true);
      await wsRpc.call(deviceId, 'delete', { path: subPath || '/', name: safeName }, 30000);
      const rev = db.bumpDeviceSyncRevision(deviceId);
      broadcastDeviceEvent('device_sync', { deviceId, revision: rev, deleteMode: 'device', source: req.headers['x-sync-source'] || 'web' });
      auditUserAction(req, req.user, 'FILE_DELETE', { scope, targetPath: '[device-private]', details: 'Deleted item on live device' });
      return res.json({ message: 'Deleted from live device' });
    }
    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const relItem = (relativePath === '/' ? '' : relativePath) + '/' + safeName;

    if (scope === 'shared' && !canUserManageSharedItem(req.user, relItem)) {
      auditUserAction(req, req.user, 'FILE_DELETE', { scope, targetPath: relItem, details: 'Unauthorized delete blocked', status: 'DENIED' });
      return res.status(403).json({ error: 'Permission denied: Only the uploader or Admin can delete this item' });
    }

    const itemPath = path.join(finalPath, safeName);
    if (!fs.existsSync(itemPath)) return res.status(404).json({ error: 'Item not found' });

    const stat = fs.statSync(itemPath);
    const freedBytes = stat.isDirectory() ? calculateDirSize(itemPath) : stat.size;
    if (stat.isDirectory()) await fs.promises.rm(itemPath, { recursive: true, force: true });
    else await fs.promises.unlink(itemPath);
    fsUtils.adjustAncestors(itemPath, -freedBytes);

    if (scope === 'shared') db.deleteSharedItemOwner(relItem);
    if (scope === 'backup' && (subPath === '/' || !subPath)) db.deleteBackupMeta(safeName, getUserEmail(req.user));

    auditUserAction(req, req.user, 'FILE_DELETE', { scope, targetPath: relItem, details: `Deleted "${safeName}"` });
    res.json({ message: 'Deleted successfully' });
  } catch (err) { res.status(err.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: err.message }); }
});

app.post('/api/rename', authenticateToken, async (req, res) => {
  try {
    const { scope, path: subPath = '/', oldName, newName, ownerEmail, folderPath, backupName, deviceId } = req.body;
    if (scope === 'shared_with_me') return res.status(403).json({ error: 'Shared folders are read-only' });
    const safeOld = assertSafeItemName(oldName);
    const safeNew = assertSafeItemName(newName);
    if (scope === 'device') {
      assertDeviceRpcAccess(req.user, deviceId, true);
      await wsRpc.call(deviceId, 'rename', { path: subPath || '/', oldName: safeOld, newName: safeNew }, 25000);
      const rev = db.bumpDeviceSyncRevision(deviceId);
      broadcastDeviceEvent('device_sync', { deviceId, revision: rev, source: req.headers['x-sync-source'] || 'web' });
      auditUserAction(req, req.user, 'FILE_RENAME', { scope, targetPath: '[device-private]', details: 'Renamed item on live device' });
      return res.json({ message: 'Renamed on live device' });
    }
    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const oldRel = (relativePath === '/' ? '' : relativePath) + '/' + safeOld;
    const newRel = (relativePath === '/' ? '' : relativePath) + '/' + safeNew;

    if (scope === 'shared' && !canUserManageSharedItem(req.user, oldRel)) {
      auditUserAction(req, req.user, 'FILE_RENAME', { scope, targetPath: oldRel, details: 'Unauthorized rename blocked', status: 'DENIED' });
      return res.status(403).json({ error: 'Permission denied: Only the uploader or Admin can rename this item' });
    }

    const oldP = path.join(finalPath, safeOld);
    const newP = path.join(finalPath, safeNew);
    if (!fs.existsSync(oldP)) return res.status(404).json({ error: 'Item not found' });
    if (fs.existsSync(newP)) return res.status(400).json({ error: 'Target name already exists' });
    fs.renameSync(oldP, newP);

    if (scope === 'shared') db.moveSharedItemOwner(oldRel, newRel);

    auditUserAction(req, req.user, 'FILE_RENAME', { scope, targetPath: `${oldRel} -> ${newRel}`, details: `Renamed "${safeOld}" to "${safeNew}"` });
    res.json({ message: 'Renamed successfully' });
  } catch (err) { res.status(err.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: err.message }); }
});

app.get('/api/download', authenticateToken, async (req, res) => {
  try {
    const { scope, path: subPath = '/', name, ownerEmail, folderPath, backupName, deviceId } = req.query;
    const safeName = assertSafeItemName(name);
    if (scope === 'device') {
      assertDeviceRpcAccess(req.user, deviceId, true);
      const st = await wsRpc.call(deviceId, 'stat', { path: subPath || '/', name: safeName }, 20000);
      if (!st || !st.exists || st.isDirectory) return res.status(404).json({ error: 'File not found on live device' });
      const fileSize = Number(st.size) || 0;
      const contentType = resolveMediaContentType(safeName, path.extname(safeName).toLowerCase());
      auditUserAction(req, req.user, 'FILE_DOWNLOAD', { scope, targetPath: '[device-private]', details: 'Downloaded live file over WebSocket RPC' });
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(safeName)}"`
      });
      if (fileSize === 0) return res.end();
      await streamDeviceFileRange(deviceId, subPath || '/', safeName, 0, fileSize - 1, res);
      return;
    }
    assertFolderUnlocked(req, scope, subPath, { ownerEmail });
    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const filePath = path.join(finalPath, safeName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    auditUserAction(req, req.user, 'FILE_DOWNLOAD', { scope, targetPath: (relativePath === '/' ? '' : relativePath) + '/' + safeName, details: `Downloaded "${safeName}"` });

    if (security.isFileEncryptedAtRest(filePath)) {
      const plainSize = security.getDecryptedFileSize(filePath);
      res.writeHead(200, {
        'Content-Length': plainSize,
        'Content-Type': resolveMediaContentType(filePath, path.extname(filePath).toLowerCase()),
        'Content-Disposition': `attachment; filename="${encodeURIComponent(safeName)}"`
      });
      const rs = security.createDecryptedReadStream(filePath);
      const cleanup = () => { if (!rs.destroyed) rs.destroy(); };
      res.once('close', cleanup);
      rs.on('error', () => { cleanup(); if (!res.destroyed) res.end(); });
      rs.pipe(res);
      return;
    }
    res.download(filePath, safeName);
  } catch (err) {
    if (!res.headersSent) res.status(err.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: err.message });
  }
});

function parseHttpRange(rangeHeader, fileSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=') || fileSize <= 0) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const [rawStart, rawEnd] = spec.split('-');
  let start, end;
  if (rawStart === '') {
    const suffix = parseInt(rawEnd, 10);
    if (Number.isNaN(suffix) || suffix <= 0) return null;
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = parseInt(rawStart, 10);
    end = rawEnd ? parseInt(rawEnd, 10) : fileSize - 1;
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= fileSize || start > end) {
    return { invalid: true };
  }
  end = Math.min(end, fileSize - 1);
  return { start, end, length: (end - start) + 1 };
}

function resolveMediaContentType(filePath, ext) {
  const extra = {
    '.mkv': 'video/x-matroska',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.flac': 'audio/flac',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav'
  };
  return extra[ext] || mime.lookup(filePath) || 'application/octet-stream';
}

const PREVIEW_AUDIT_TTL_MS = 60 * 1000;
const previewAuditThrottle = new Map();

function shouldLogPreviewAudit(userEmail, targetKey, rangeHeader) {
  if (rangeHeader && !/^bytes=0-/i.test(String(rangeHeader).trim())) {
    return false;
  }
  const key = `${String(userEmail || '').toLowerCase()}|${targetKey}`;
  const now = Date.now();
  const prev = previewAuditThrottle.get(key) || 0;
  if (now - prev < PREVIEW_AUDIT_TTL_MS) return false;
  if (previewAuditThrottle.size >= 2000) {
    const firstKey = previewAuditThrottle.keys().next().value;
    previewAuditThrottle.delete(firstKey);
  }
  previewAuditThrottle.set(key, now);
  return true;
}

function pipeFileStreamWithCleanup(filePath, opts, res) {
  const rs = fs.createReadStream(filePath, opts);
  const cleanup = () => {
    if (!rs.destroyed) rs.destroy();
  };
  res.once('close', cleanup);
  rs.on('error', () => {
    cleanup();
    if (!res.headersSent) res.status(500).end();
    else if (!res.destroyed) res.end();
  });
  rs.pipe(res);
}

app.get('/api/preview', authenticateToken, async (req, res) => {
  try {
    const { scope, path: subPath = '/', name, ownerEmail, folderPath, backupName, deviceId } = req.query;
    const safeName = assertSafeItemName(name);
    const ext = path.extname(safeName).toLowerCase();
    let contentType = resolveMediaContentType(safeName, ext);
    const range = req.headers.range;
    const userEmail = getUserEmail(req.user);

    if (scope === 'device') {
      assertDeviceRpcAccess(req.user, deviceId, true);
      const st = await wsRpc.call(deviceId, 'stat', { path: subPath || '/', name: safeName }, 20000);
      if (!st || !st.exists || st.isDirectory) return res.status(404).json({ error: 'File not found on live device' });
      const fileSize = Number(st.size) || 0;
      if (shouldLogPreviewAudit(userEmail, `device:${deviceId}:${subPath}:${safeName}`, range)) {
        auditUserAction(req, req.user, 'FILE_PREVIEW', { scope, targetPath: '[device-private]', details: 'Previewed live file via WebSocket RPC' });
      }

      if (['.html', '.htm', '.svg', '.xhtml', '.xml'].includes(ext)) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        contentType = 'text/plain; charset=utf-8';
      }

      if (range && fileSize > 0) {
        const parsed = parseHttpRange(range, fileSize);
        if (!parsed || parsed.invalid) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${parsed.start}-${parsed.end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': parsed.length,
          'Content-Type': contentType,
          'Content-Disposition': 'inline'
        });
        await streamDeviceFileRange(deviceId, subPath || '/', safeName, parsed.start, parsed.end, res);
        return;
      }

      res.writeHead(200, { 'Content-Length': fileSize, 'Accept-Ranges': 'bytes', 'Content-Type': contentType, 'Content-Disposition': 'inline' });
      if (fileSize === 0) return res.end();
      await streamDeviceFileRange(deviceId, subPath || '/', safeName, 0, fileSize - 1, res);
      return;
    }

    assertFolderUnlocked(req, scope, subPath, { ownerEmail });
    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const filePath = path.join(finalPath, safeName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const stat = fs.statSync(filePath);
    const isActiveDoc = ['.html', '.htm', '.svg', '.xhtml', '.xml'].includes(ext);
    const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;

    if (!range && !isActiveDoc) {
      res.setHeader('Cache-Control', 'private, max-age=86400, must-revalidate');
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }
    }

    const targetAuditPath = (relativePath === '/' ? '' : relativePath) + '/' + safeName;
    if (req.query.thumb !== '1' && shouldLogPreviewAudit(userEmail, `${scope}:${ownerEmail || ''}:${targetAuditPath}`, range)) {
      auditUserAction(req, req.user, 'FILE_PREVIEW', { scope, targetPath: targetAuditPath, details: `Previewed "${safeName}"` });
    }

    // Prevent Stored XSS when previewing active HTML/SVG/XML files
    if (isActiveDoc) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      contentType = 'text/plain; charset=utf-8';
    }

    const encFormat = security.getEncryptedFormat(filePath);
    if (encFormat === 'GCM1') {
      const plain = await security.readDecryptedMediaCachedAsync(filePath);
      const fileSize = plain.length;
      if (range) {
        const parsed = parseHttpRange(range, fileSize);
        if (!parsed || parsed.invalid) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${parsed.start}-${parsed.end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': parsed.length,
          'Content-Type': contentType,
          'Content-Disposition': 'inline'
        });
        return res.end(plain.subarray(parsed.start, parsed.end + 1));
      }
      const hdrs = { 'Content-Length': fileSize, 'Accept-Ranges': 'bytes', 'Content-Type': contentType, 'Content-Disposition': 'inline' };
      if (!isActiveDoc) { hdrs['Cache-Control'] = 'private, max-age=86400, must-revalidate'; hdrs['ETag'] = etag; }
      res.writeHead(200, hdrs);
      return res.end(plain);
    }

    if (encFormat === 'STR1') {
      const fileSize = security.getDecryptedFileSize(filePath);
      if (range) {
        const parsed = parseHttpRange(range, fileSize);
        if (!parsed || parsed.invalid) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${parsed.start}-${parsed.end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': parsed.length,
          'Content-Type': contentType,
          'Content-Disposition': 'inline'
        });
        const rs = security.createDecryptedReadStream(filePath, { start: parsed.start, end: parsed.end });
        res.once('close', () => { if (!rs.destroyed) rs.destroy(); });
        rs.on('error', () => { if (!res.destroyed) res.end(); });
        rs.pipe(res);
        return;
      }
      const hdrs = { 'Content-Length': fileSize, 'Accept-Ranges': 'bytes', 'Content-Type': contentType, 'Content-Disposition': 'inline' };
      if (!isActiveDoc) { hdrs['Cache-Control'] = 'private, max-age=86400, must-revalidate'; hdrs['ETag'] = etag; }
      res.writeHead(200, hdrs);
      const rs = security.createDecryptedReadStream(filePath);
      res.once('close', () => { if (!rs.destroyed) rs.destroy(); });
      rs.on('error', () => { if (!res.destroyed) res.end(); });
      rs.pipe(res);
      return;
    }

    const fileSize = stat.size;
    if (range) {
      const parsed = parseHttpRange(range, fileSize);
      if (!parsed || parsed.invalid) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': parsed.length,
        'Content-Type': contentType,
        'Content-Disposition': 'inline'
      });
      pipeFileStreamWithCleanup(filePath, { start: parsed.start, end: parsed.end, highWaterMark: 256 * 1024 }, res);
    } else {
      const hdrs = { 'Content-Length': fileSize, 'Accept-Ranges': 'bytes', 'Content-Type': contentType, 'Content-Disposition': 'inline' };
      if (!isActiveDoc) { hdrs['Cache-Control'] = 'private, max-age=86400, must-revalidate'; hdrs['ETag'] = etag; }
      res.writeHead(200, hdrs);
      pipeFileStreamWithCleanup(filePath, { highWaterMark: 256 * 1024 }, res);
    }
  } catch (err) {
    if (!res.headersSent) res.status(err.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: err.message });
  }
});

// In-App Archive (ZIP) Viewer & Text File Editor Endpoints
app.get('/api/archive/list', authenticateToken, (req, res) => {
  try {
    const { scope, path: subPath = '/', name, ownerEmail, folderPath, backupName, deviceId } = req.query;
    const safeName = assertSafeItemName(name);
    assertFolderUnlocked(req, scope, subPath, { ownerEmail });
    const { finalPath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const filePath = path.join(finalPath, safeName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archive not found' });
    assertArchiveSizeOk(filePath);

    const buf = security.isFileEncryptedAtRest(filePath) ? security.readDecryptedFileBuffer(filePath) : fs.readFileSync(filePath);
    const zip = new AdmZip(buf);
    const entries = zip.getEntries().map(e => ({
      name: e.entryName,
      isDirectory: e.isDirectory,
      size: e.header ? e.header.size : 0,
      compressedSize: e.header ? e.header.compressedSize : 0
    }));
    res.json({ archive: name, entries });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/archive/read', authenticateToken, (req, res) => {
  try {
    const { scope, path: subPath = '/', name, entry, ownerEmail, folderPath, backupName, deviceId } = req.query;
    const safeName = assertSafeItemName(name);
    if (!entry || entry.includes('..')) return res.status(400).json({ error: 'Invalid archive entry' });
    assertFolderUnlocked(req, scope, subPath, { ownerEmail });
    const { finalPath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const filePath = path.join(finalPath, safeName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archive not found' });
    assertArchiveSizeOk(filePath);

    const buf = security.isFileEncryptedAtRest(filePath) ? security.readDecryptedFileBuffer(filePath) : fs.readFileSync(filePath);
    const zip = new AdmZip(buf);
    const targetEntry = zip.getEntry(entry);
    if (!targetEntry || targetEntry.isDirectory) return res.status(404).json({ error: 'Entry not found' });

    const content = targetEntry.getData();
    const contentType = mime.lookup(entry) || 'application/octet-stream';
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Type', contentType);
    res.send(content);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/files/save-text', authenticateToken, async (req, res) => {
  try {
    const { scope, path: subPath = '/', name, content = '', ownerEmail, folderPath, backupName, deviceId } = req.body;
    const safeName = assertSafeItemName(name);
    if (scope === 'shared_with_me') {
      return res.status(403).json({ error: 'Shared private folders are read-only' });
    }

    if (scope === 'device') {
      assertDeviceRpcAccess(req.user, deviceId, true);
      const { uploadsTmp } = ensureStorageStructure();
      const tmpPath = path.join(uploadsTmp, `edit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`);
      try {
        const textBuf = Buffer.from(String(content), 'utf8');
        fs.writeFileSync(tmpPath, textBuf);
        const scan = await scanner.verifyUploadedFile(tmpPath, safeName);
        if (!scan.safe) {
          auditUserAction(req, req.user, 'THREAT_BLOCKED', { scope, targetPath: '[device-private]', details: scan.reason, status: 'BLOCKED' });
          return res.status(403).json({ error: `Security check blocked save: ${scan.reason}` });
        }
        await pushFileBufferToDeviceRpc(deviceId, subPath || '/', safeName, tmpPath, textBuf.length, mime.lookup(safeName) || 'text/plain');
        const rev = db.bumpDeviceSyncRevision(deviceId);
        broadcastDeviceEvent('device_sync', { deviceId, revision: rev, source: req.headers['x-sync-source'] || 'web' });
        auditUserAction(req, req.user, 'FILE_EDIT', { scope, targetPath: '[device-private]', details: 'Modified file on live device via WebSocket RPC' });
        return res.json({ message: 'File saved directly on live device' });
      } finally {
        try { fs.unlinkSync(tmpPath); } catch (e) {}
      }
    }

    const { finalPath, relativePath } = resolveScopePath(req.user, scope, subPath, { ownerEmail, folderPath, backupName, deviceId });
    const relItem = (relativePath === '/' ? '' : relativePath) + '/' + safeName;

    if (scope === 'shared' && !canUserManageSharedItem(req.user, relItem)) {
      auditUserAction(req, req.user, 'FILE_EDIT', { scope, targetPath: relItem, details: 'Unauthorized shared file edit blocked', status: 'DENIED' });
      return res.status(403).json({ error: 'Permission denied: Only the uploader or Admin can edit this file' });
    }

    const filePath = path.join(finalPath, safeName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const tmpPath = filePath + '.edit_' + Date.now();
    fs.writeFileSync(tmpPath, String(content), 'utf8');
    const scan = await scanner.verifyUploadedFile(tmpPath, safeName);
    if (!scan.safe) {
      fs.unlinkSync(tmpPath);
      auditUserAction(req, req.user, 'THREAT_BLOCKED', { scope, targetPath: relItem, details: scan.reason, status: 'BLOCKED' });
      return res.status(403).json({ error: `Security check blocked save: ${scan.reason}` });
    }
    fs.renameSync(tmpPath, filePath);
    if (['private', 'backup'].includes(scope)) {
      await security.encryptFileAtRestAsync(filePath, mime.lookup(safeName) || 'text/plain');
    }

    auditUserAction(req, req.user, 'FILE_EDIT', { scope, targetPath: relItem, details: `Modified text content of "${name}"` });
    res.json({ message: 'File saved successfully' });
  } catch (err) {
    res.status(err.code === 'DEVICE_OFFLINE' ? 503 : 400).json({ error: err.message });
  }
});

// ================= PRIVATE <-> SHARED TAB TRANSFER (STRICT OWNERSHIP) =================
async function copyItemAcrossScopes({ srcPath, dstPath, dstScope, user, sharedBaseDir }) {
  const stat = fs.statSync(srcPath);
  if (stat.isDirectory()) {
    if (!fs.existsSync(dstPath)) fs.mkdirSync(dstPath, { recursive: true });
    if (dstScope === 'shared') {
      const rel = '/' + path.relative(sharedBaseDir, dstPath).replace(/\\/g, '/');
      db.setSharedItemOwner(rel, user);
    }
    const entries = fs.readdirSync(srcPath, { withFileTypes: true });
    for (const ent of entries) {
      await copyItemAcrossScopes({
        srcPath: path.join(srcPath, ent.name),
        dstPath: path.join(dstPath, ent.name),
        dstScope,
        user,
        sharedBaseDir
      });
    }
    return;
  }

  // File copy handling AES-256-GCM (both GCM1 & STR1) seamlessly
  if (security.isFileEncryptedAtRest(srcPath)) {
    await security.decryptFileToPathAsync(srcPath, dstPath);
  } else {
    fs.copyFileSync(srcPath, dstPath);
  }

  if (dstScope === 'shared') {
    const scan = await scanner.verifyUploadedFile(dstPath, path.basename(dstPath));
    if (!scan.safe) {
      try { fs.unlinkSync(dstPath); } catch (e) {}
      throw new Error(`Security check blocked transfer: ${scan.reason}`);
    }
    const rel = '/' + path.relative(sharedBaseDir, dstPath).replace(/\\/g, '/');
    db.setSharedItemOwner(rel, user);
  } else if (dstScope === 'private') {
    await security.encryptFileAtRestAsync(dstPath);
  }
}

app.post('/api/files/transfer', authenticateToken, async (req, res) => {
  try {
    const { action, sourcePath = '/', itemName, targetPath = '/' } = req.body;
    const safeName = assertSafeItemName(itemName);
    const userEmail = getUserEmail(req.user);
    const { shared, users } = ensureStorageStructure();

    if (action === 'private_to_shared') {
      if (req.user.canAccessShared === false) {
        return res.status(403).json({ error: 'Public Shared access is restricted for your account' });
      }
      const srcDir = resolveScopePath(req.user, 'private', sourcePath);
      const srcFull = path.join(srcDir.finalPath, safeName);
      if (!fs.existsSync(srcFull)) return res.status(404).json({ error: 'Source item not found in Private tab' });

      const dstDir = resolveScopePath(req.user, 'shared', targetPath);
      if (!fs.existsSync(dstDir.finalPath)) fs.mkdirSync(dstDir.finalPath, { recursive: true });
      let dstFull = path.join(dstDir.finalPath, safeName);
      if (fs.existsSync(dstFull)) {
        const ext = path.extname(safeName);
        const base = ext ? safeName.slice(0, -ext.length) : safeName;
        dstFull = path.join(dstDir.finalPath, `${base}_${Date.now()}${ext}`);
      }

      await copyItemAcrossScopes({ srcPath: srcFull, dstPath: dstFull, dstScope: 'shared', user: req.user, sharedBaseDir: shared });
      auditUserAction(req, req.user, 'TRANSFER_PRIVATE_TO_SHARED', {
        scope: 'shared',
        targetPath: '/' + path.relative(shared, dstFull).replace(/\\/g, '/'),
        details: `Sent "${safeName}" from Private tab to Shared tab (${targetPath})`
      });
      return res.json({ message: `"${path.basename(dstFull)}" sent to Shared tab` });
    }

    if (action === 'shared_to_private') {
      const srcDir = resolveScopePath(req.user, 'shared', sourcePath);
      const srcFull = path.join(srcDir.finalPath, safeName);
      if (!fs.existsSync(srcFull)) return res.status(404).json({ error: 'Source item not found in Shared tab' });

      const relFromShared = '/' + path.relative(shared, srcFull).replace(/\\/g, '/');
      const ownerRec = db.getSharedItemOwner(relFromShared);
      // STRICT RULE: ONLY the exact user who shared/uploaded this item can copy it to their Private tab
      if (!ownerRec || ownerRec.ownerEmail.toLowerCase() !== userEmail) {
        auditUserAction(req, req.user, 'TRANSFER_SHARED_TO_PRIVATE', {
          scope: 'shared',
          targetPath: relFromShared,
          details: 'Blocked non-owner from moving shared item into Private tab',
          status: 'DENIED'
        });
        return res.status(403).json({ error: 'Only the user who shared this item can save it to their Private tab' });
      }

      const personalDir = path.join(users, userEmail);
      const quotaBytes = (req.user.storageQuotaMB || 5000) * 1024 * 1024;
      const srcBytes = fs.statSync(srcFull).isDirectory() ? calculateDirSize(srcFull) : fs.statSync(srcFull).size;
      if (calculateDirSize(personalDir) + srcBytes > quotaBytes) {
        return res.status(413).json({ error: 'Private storage quota exceeded' });
      }

      const dstDir = resolveScopePath(req.user, 'private', targetPath);
      if (!fs.existsSync(dstDir.finalPath)) fs.mkdirSync(dstDir.finalPath, { recursive: true });
      let dstFull = path.join(dstDir.finalPath, safeName);
      if (fs.existsSync(dstFull)) {
        const ext = path.extname(safeName);
        const base = ext ? safeName.slice(0, -ext.length) : safeName;
        dstFull = path.join(dstDir.finalPath, `${base}_${Date.now()}${ext}`);
      }

      await copyItemAcrossScopes({ srcPath: srcFull, dstPath: dstFull, dstScope: 'private', user: req.user, sharedBaseDir: shared });
      auditUserAction(req, req.user, 'TRANSFER_SHARED_TO_PRIVATE', {
        scope: 'private',
        targetPath: '/' + path.relative(personalDir, dstFull).replace(/\\/g, '/'),
        details: `Saved "${safeName}" from Shared tab to Private tab (${targetPath})`
      });
      return res.json({ message: `"${path.basename(dstFull)}" saved to your Private tab` });
    }

    return res.status(400).json({ error: 'Invalid transfer action' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ================= FOLDER PASSWORDS & SHARING PERMISSIONS =================
app.post('/api/folders/password', authenticateToken, (req, res) => {
  try {
    const { scope, path: subPath, password } = req.body;
    const userEmail = getUserEmail(req.user);

    if (scope === 'shared') {
      if (!canUserManageSharedItem(req.user, subPath)) {
        auditUserAction(req, req.user, 'FOLDER_PASSWORD_SET', { scope, targetPath: subPath, details: 'Unauthorized shared folder password change blocked', status: 'DENIED' });
        return res.status(403).json({ error: 'Only the folder owner or Administrator can set password on this shared folder' });
      }
    } else if (scope !== 'private') {
      return res.status(400).json({ error: 'Invalid scope for folder password' });
    }

    const result = db.setFolderPassword(scope, subPath, userEmail, password);

    const cleanSub = path.posix.normalize('/' + String(subPath || '/').replace(/\\/g, '/'));
    for (const key of unlockedSessions) {
      if (key.includes(`:${scope}:`) && key.endsWith(`:${cleanSub}`)) {
        unlockedSessions.delete(key);
      }
    }

    auditUserAction(req, req.user, 'FOLDER_PASSWORD_SET', {
      scope,
      targetPath: subPath,
      details: result.hasPassword ? 'Folder password lock enabled/updated' : 'Folder password lock removed'
    });

    res.json({ message: result.hasPassword ? 'Password set successfully' : 'Password removed', hasPassword: result.hasPassword });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/folders/verify-password', authenticateToken, softRateLimit('folder-pw', 30, 600000, (r) => r.user && r.user.id), (req, res) => {
  try {
    const { scope, path: subPath, password, ownerEmail } = req.body;
    const userEmail = getUserEmail(req.user);
    const targetUser = scope === 'shared' ? 'all' : (ownerEmail || userEmail);
    const isOk = db.verifyFolderPassword(scope, subPath, targetUser, password);
    if (!isOk) {
      auditUserAction(req, req.user, 'FOLDER_UNLOCK_FAILED', { scope, targetPath: subPath, status: 'DENIED', details: 'Incorrect folder password entered' });
      return res.status(403).json({ error: 'Incorrect password' });
    }

    const sessionKey = makeSessionKey(req.user.id, scope, subPath, ownerEmail || '');
    unlockedSessions.add(sessionKey);
    auditUserAction(req, req.user, 'FOLDER_UNLOCK_SUCCESS', { scope, targetPath: subPath, details: 'Unlocked password-protected folder' });

    res.json({ verified: true });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/folders/share', authenticateToken, (req, res) => {
  try {
    const { path: subPath, allowedUsers } = req.body;
    const userEmail = getUserEmail(req.user);
    const policy = db.setFolderSharing('private', subPath, userEmail, allowedUsers);
    auditUserAction(req, req.user, 'FOLDER_SHARE_UPDATED', {
      scope: 'private',
      targetPath: subPath,
      details: `Shared private folder with: ${(allowedUsers || []).join(', ')}`
    });
    res.json({ message: 'Sharing permissions updated', policy });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/folders/shared-permissions', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { path: subPath, allowedUsers } = req.body;
    const policy = db.setFolderSharing('shared', subPath, 'admin', allowedUsers);
    auditUserAction(req, req.user, 'SHARED_FOLDER_PERMS_UPDATED', {
      scope: 'shared',
      targetPath: subPath,
      details: `Updated shared folder access: ${(allowedUsers || []).join(', ')}`
    });
    res.json({ message: 'Shared folder access permissions updated', policy });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.get('/api/folders/shared-with-me', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const folders = db.getFoldersSharedWithUser(userEmail);
  res.json({ folders });
});

// Convert Any Folder in Files Tab (Shared / Private / Shared Access) to .zip
app.post('/api/folders/zip', authenticateToken, async (req, res) => {
  try {
    const { scope = 'shared', path: subPath = '/', folderName = '', ownerEmail, folderPath } = req.body || {};
    if (!['shared', 'private', 'shared_with_me'].includes(scope)) {
      return res.status(400).json({ error: 'Folder-to-ZIP is supported for Files tab folders' });
    }
    const isSharedAccessRoot = (scope === 'shared_with_me' && !folderName && folderPath);
    const safeFolder = isSharedAccessRoot
      ? assertSafeItemName(path.posix.basename(String(folderPath).replace(/\\/g, '/')))
      : assertSafeItemName(folderName);
    const userEmail = getUserEmail(req.user);
    const { shared, users } = ensureStorageStructure();

    const parentRes = resolveScopePath(req.user, scope, isSharedAccessRoot ? '/' : subPath, { ownerEmail, folderPath });
    const srcDir = isSharedAccessRoot ? parentRes.finalPath : path.join(parentRes.finalPath, safeFolder);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      return res.status(404).json({ error: 'Folder not found' });
    }

    const relFolder = isSharedAccessRoot
      ? path.posix.normalize('/' + String(folderPath).replace(/\\/g, '/'))
      : ((parentRes.relativePath === '/' ? '' : parentRes.relativePath) + '/' + safeFolder);
    const policyScope = scope === 'shared_with_me' ? 'private' : scope;
    const topFolder = '/' + relFolder.replace(/^[\\\/]+/, '').split(/[\\\/]/)[0];
    const targetOwner = scope === 'shared_with_me' ? ownerEmail : userEmail;
    const policy = db.getFolderPolicy(policyScope, topFolder, targetOwner);
    const sessionKey = makeSessionKey(req.user.id, policyScope, topFolder, ownerEmail || '');
    if (policy && policy.hasPassword && !unlockedSessions.has(sessionKey)) {
      return res.status(403).json({ error: 'Unlock password-protected folder first' });
    }

    const canWriteHere = (scope === 'private') || (scope === 'shared' && canUserManageSharedItem(req.user, relFolder));
    const destScope = canWriteHere ? scope : 'private';
    const destDir = canWriteHere ? parentRes.finalPath : path.join(users, userEmail);
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

    if (destScope === 'private') {
      const personalDir = path.join(users, userEmail);
      const quotaBytes = (req.user.storageQuotaMB || 5000) * 1024 * 1024;
      const srcSize = calculateDirSize(srcDir);
      if (calculateDirSize(personalDir) + srcSize > quotaBytes) {
        return res.status(413).json({ error: 'Private storage quota exceeded for ZIP file' });
      }
    }

    let zipName = `${safeFolder}.zip`;
    let zipOutPath = path.join(destDir, zipName);
    if (fs.existsSync(zipOutPath)) {
      zipName = `${safeFolder}_${Date.now()}.zip`;
      zipOutPath = path.join(destDir, zipName);
    }

    const tempZipPath = zipOutPath + '.tmp_' + Date.now();
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(tempZipPath);
      const archive = new ZipArchive({ zlib: { level: 1 } });
      output.on('close', resolve);
      output.on('error', reject);
      archive.on('error', reject);
      archive.pipe(output);

      function addDirToZip(curDir, zipPrefix) {
        const entries = fs.readdirSync(curDir, { withFileTypes: true });
        if (entries.length === 0 && zipPrefix) {
          archive.append('', { name: zipPrefix.replace(/\/+$/, '') + '/' });
          return;
        }
        for (const ent of entries) {
          const full = path.join(curDir, ent.name);
          const entryName = zipPrefix ? `${zipPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            addDirToZip(full, entryName);
          } else if (ent.isFile()) {
            if (security.isFileEncryptedAtRest(full)) {
              archive.append(security.createDecryptedReadStream(full), { name: entryName });
            } else {
              archive.file(full, { name: entryName });
            }
          }
        }
      }
      addDirToZip(srcDir, safeFolder);
      archive.finalize();
    });

    fs.renameSync(tempZipPath, zipOutPath);
    if (destScope === 'private') {
      await security.encryptFileAtRestAsync(zipOutPath, 'application/zip');
    } else if (destScope === 'shared') {
      const relZip = '/' + path.relative(shared, zipOutPath).replace(/\\/g, '/');
      db.setSharedItemOwner(relZip, req.user);
    }

    auditUserAction(req, req.user, 'FOLDER_ZIP_CONVERT', {
      scope: destScope,
      targetPath: relFolder,
      details: `Converted folder "${safeFolder}" to ZIP archive "${zipName}"`
    });

    res.json({
      message: canWriteHere ? `Created "${zipName}"` : `Created "${zipName}" in your Private tab`,
      zipName,
      savedIn: canWriteHere ? 'current' : 'private'
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Unified Shared Access API (Private Folders + Linked Devices shared with current user)
app.get('/api/shared-access', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const folders = db.getFoldersSharedWithUser(userEmail);
  const devices = db.getDevicesSharedWithUser(userEmail);
  res.json({ folders, devices });
});

// ================= DEVICE BACKUP MANAGEMENT =================
app.get('/api/backups', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const metas = db.getBackupsMeta().filter(b => b.ownerEmail.toLowerCase() === userEmail);
  res.json({ backups: metas });
});

app.get('/api/backup/export', (req, res, next) => {
  // Support either regular authenticated admin/user OR verified local Emergency Console
  if (req.query.scope === 'full_system' && req.query.emergencyToken && isLocalRequest(req)) {
    return verifyEmergencyAuth(req, res, () => {
      req.user = { id: 'emergency_host', name: 'Physical Host', email: 'host@localhost', role: 'admin' };
      next();
    });
  }
  authenticateToken(req, res, next);
}, (req, res) => {
  const { scope = 'private', backupName } = req.query;
  const { shared, users, backups, root } = ensureStorageStructure();
  const userEmail = getUserEmail(req.user);
  let targetDir = path.join(users, userEmail);
  let archiveName = `backup-${userEmail}-${Date.now()}.zip`;

  if (scope === 'shared') {
    targetDir = shared;
    archiveName = `backup-shared-${Date.now()}.zip`;
  } else if (scope === 'backup' && backupName) {
    targetDir = path.join(backups, userEmail, sanitizeBackupName(backupName));
    archiveName = `backup-${backupName}-${Date.now()}.zip`;
  } else if (scope === 'full_system' && req.user.role === 'admin') {
    targetDir = root;
    archiveName = `full-system-backup-${Date.now()}.zip`;
  }

  auditUserAction(req, req.user, 'BACKUP_EXPORT', { scope, targetPath: archiveName, details: `Exported ZIP archive (${scope})` });

  res.setHeader('Content-Type', 'application/zip');
  res.attachment(archiveName);
  const archive = new ZipArchive({ zlib: { level: 1 } });
  archive.on('error', err => { if (!res.headersSent) res.status(500).send({ error: err.message }); });
  archive.pipe(res);

  const appendDecryptedDir = (dirPath, zipBase = '') => {
    if (!fs.existsSync(dirPath)) return;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      const zipRel = zipBase ? `${zipBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (scope === 'full_system' && zipRel === 'uploads_tmp') continue;
        appendDecryptedDir(full, zipRel);
      } else if (entry.isFile()) {
        if (security.isFileEncryptedAtRest(full)) {
          try {
            archive.append(security.createDecryptedReadStream(full), { name: zipRel });
          } catch (e) {
            archive.file(full, { name: zipRel });
          }
        } else {
          archive.file(full, { name: zipRel });
        }
      }
    }
  };
  appendDecryptedDir(targetDir);
  archive.finalize();
});

// ================= CONNECTED MOBILE & DESKTOP DEVICES (LIVE SYNC) =================
app.get('/api/devices/events', authenticateToken, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  res.write('event: connected\ndata: {"ok":true}\n\n');

  const client = { id: req.user.id, email: getUserEmail(req.user), res };
  deviceSseClients.add(client);

  // When a user connects online with active session, immediately deliver waiting chat messages (Single ✓ -> Double ✓✓)
  try {
    const deliveredUpdates = db.markMessagesDeliveredForUser(client.email);
    deliveredUpdates.forEach(u => {
      sendChatSseEvent([u.senderEmail], { kind: 'receipt', ...u });
    });
  } catch (e) {}

  const keepAlive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch (e) {}
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    deviceSseClients.delete(client);
  });
});

app.get('/api/devices', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  // Devices tab shows ONLY owner's own linked devices (shared devices show strictly in Shared Access!)
  const devices = db.getOwnedDevicesForUser(userEmail);
  res.json({ devices });
});

app.delete('/api/devices/:id/sync-exclusions', authenticateToken, (req, res) => {
  try {
    const dev = db.clearDeviceSyncExclusions(req.params.id, getUserEmail(req.user));
    broadcastDeviceEvent('device_sync', { deviceId: dev.id, revision: dev.syncRevision, source: 'web' });
    res.json({ success: true, device: dev });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.get('/api/devices/:id/sync-manifest', authenticateToken, async (req, res) => {
  try {
    const deviceId = req.params.id;
    const { finalPath } = resolveScopePath(req.user, 'device', '/', { deviceId });
    const dev = db.getDevices().find(d => d.id === deviceId);
    const dirs = [];
    const files = [];

    async function walk(dirPath, relPrefix = '') {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const fileEnts = [];
      for (const ent of entries) {
        const full = path.join(dirPath, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          dirs.push(rel);
          await walk(full, rel);
        } else if (ent.isFile()) {
          fileEnts.push({ full, rel });
        }
      }
      const stats = await fsUtils.mapLimit(fileEnts, 64, (fe) => fs.promises.stat(fe.full).catch(() => null));
      fileEnts.forEach((fe, i) => {
        const st = stats[i];
        if (st) files.push({ relPath: fe.rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      });
    }
    if (fs.existsSync(finalPath)) await walk(finalPath, '');
    res.json({
      deviceId,
      syncRevision: dev?.syncRevision || Date.now(),
      excludedSyncPaths: Array.isArray(dev?.excludedSyncPaths) ? dev.excludedSyncPaths : [],
      dirs,
      files
    });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

let localHostAgentChild = null;

app.get('/api/devices/download-agent', authenticateToken, (req, res) => {
  try {
    const agentDir = path.join(__dirname, '..', 'companion-agent');
    if (!fs.existsSync(agentDir)) return res.status(404).json({ error: 'Sync agent package not found' });

    const token = req.headers['authorization']?.split(' ')[1] || req.query.token;
    const requestedDevId = String(req.query.deviceId || '').trim();
    const userEmail = getUserEmail(req.user);
    let targetDev = null;
    if (requestedDevId) {
      const dev = db.getDeviceById(requestedDevId);
      if (dev && dev.ownerEmail.toLowerCase() === userEmail) targetDev = dev;
    }

    const lanIp = getLanIp();
    const configContent = JSON.stringify({
      serverUrl: `http://${lanIp}:${PORT}`,
      deviceId: targetDev ? targetDev.id : '',
      deviceName: targetDev ? targetDev.name : `${req.user.name}'s PC`,
      platform: targetDev ? targetDev.platform : 'Windows',
      liveMode: 'full',
      statsIntervalSeconds: 15,
      authToken: token
    }, null, 2);

    auditUserAction(req, req.user, 'DEVICE_AGENT_DOWNLOAD', { details: 'Downloaded Private-Server-Sync-Agent.zip' });

    res.setHeader('Content-Type', 'application/zip');
    res.attachment('Private-Server-Sync-Agent.zip');
    const archive = new ZipArchive({ zlib: { level: 1 } });
    archive.on('error', err => { if (!res.headersSent) res.status(500).send({ error: err.message }); });
    archive.pipe(res);
    archive.directory(agentDir, false, (entry) => {
      if (entry.name === 'sync-config.json' || entry.name === '.sync_state.json') return false;
      return entry;
    });
    archive.append(configContent, { name: 'sync-config.json' });
    archive.finalize();
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/devices/:id/start-local-agent', authenticateToken, async (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const dev = db.getDeviceById(req.params.id);
    if (!dev || dev.ownerEmail.toLowerCase() !== userEmail) {
      return res.status(403).json({ error: 'Only the device owner can launch the background agent' });
    }
    if (!isLocalRequest(req)) {
      return res.json({
        started: false,
        remote: true,
        downloadUrl: `/api/devices/download-agent?deviceId=${encodeURIComponent(dev.id)}&token=${encodeURIComponent(req.headers['authorization']?.split(' ')[1] || '')}`
      });
    }

    const agentDir = path.join(__dirname, '..', 'companion-agent');
    const agentScript = path.join(agentDir, 'sync-agent.js');
    if (!fs.existsSync(agentScript)) {
      return res.status(404).json({ error: 'Background agent script missing on host' });
    }

    const token = req.headers['authorization']?.split(' ')[1] || req.query.token;
    const cfgPath = path.join(agentDir, 'sync-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      serverUrl: `http://127.0.0.1:${PORT}`,
      deviceId: dev.id,
      deviceName: dev.name,
      platform: dev.platform,
      liveMode: 'full',
      statsIntervalSeconds: 15,
      authToken: token
    }, null, 2), 'utf8');

    if (localHostAgentChild && !localHostAgentChild.killed) {
      try { process.kill(localHostAgentChild.pid); } catch (e) {}
      localHostAgentChild = null;
    }
    localHostAgentChild = spawn(process.execPath, [agentScript], {
      cwd: agentDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    localHostAgentChild.unref();

    await new Promise(r => setTimeout(r, 450));
    auditUserAction(req, req.user, 'DEVICE_HOST_AGENT_STARTED', { scope: 'device', targetPath: dev.id, details: `Started 24/7 host background file manager for "${dev.name}"` });
    res.json({
      started: true,
      remote: false,
      connected: wsRpc.isConnected(dev.id),
      message: `Full PC File Manager is now running 24/7 in background for "${dev.name}" (closing browser will NOT disconnect it).`
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Non-blocking USB ADB device hardware enrichment (strictly genuine properties when phone plugged in)
function getUsbAndroidDeviceProps() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({});
    const adbExe = findAdbExecutable();
    if (adbExe !== 'adb' && !fs.existsSync(adbExe)) return resolve({});
    execFile(adbExe, ['devices'], { timeout: 2000 }, (err, out) => {
      if (err || !out) return resolve({});
      const match = out.split(/\r?\n/).map(l => l.trim().match(/^([^\s]+)\s+device$/)).find(Boolean);
      if (!match) return resolve({});
      const serial = match[1];
      const cmd = [
        'echo MODEL=$(getprop ro.product.model)',
        'echo ANDROID=$(getprop ro.build.version.release)',
        'echo SECPATCH=$(getprop ro.build.version.security_patch)',
        'echo BASEBAND=$(getprop gsm.version.baseband)',
        'echo KERNEL=$(uname -r)',
        'echo STORAGE=$(df -h /data 2>/dev/null | tail -n 1)',
        'echo IP4=$(ip -4 -o addr show wlan0 2>/dev/null | head -n 1)',
        'echo IP6=$(ip -6 -o addr show wlan0 2>/dev/null | head -n 1)'
      ].join('; ');
      execFile(adbExe, ['-s', serial, 'shell', cmd], { timeout: 2500 }, (e2, stdout) => {
        if (e2 || !stdout) return resolve({});
        const kv = {};
        stdout.split(/\r?\n/).forEach(line => {
          const i = line.indexOf('=');
          if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
        });
        const extra = {};
        if (kv.MODEL) extra.model = kv.MODEL;
        if (kv.ANDROID) extra.androidVersion = `Android ${kv.ANDROID}`;
        if (kv.SECPATCH) extra.securityPatch = kv.SECPATCH;
        if (kv.BASEBAND) extra.baseband = kv.BASEBAND.split(',')[0];
        if (kv.KERNEL) extra.kernel = kv.KERNEL;
        if (kv.STORAGE) {
          const cols = kv.STORAGE.trim().split(/\s+/);
          if (cols.length >= 4) extra.internalStorage = `${cols[3]} free / ${cols[1]} total`;
        }
        const m4 = (kv.IP4 || '').match(/inet\s+([\d.]+)/);
        if (m4) extra.ipv4 = m4[1];
        const m6 = (kv.IP6 || '').match(/inet6\s+([0-9a-f:]+)/i);
        if (m6) extra.ipv6 = m6[1];
        resolve(extra);
      });
    });
  });
}

app.post('/api/devices/register', authenticateToken, async (req, res) => {
  const { id, name, platform, deviceInfo, stats, isCurrentDevice = true } = req.body;
  const userEmail = getUserEmail(req.user);
  const clientIp = security.normalizeClientIp(req.socket?.remoteAddress || req.ip);
  const ua = req.headers['user-agent'] || '';
  let mergedInfo = {};
  if (isCurrentDevice) {
    mergedInfo = { ...(deviceInfo && typeof deviceInfo === 'object' ? deviceInfo : {}) };
    if (/android/i.test(platform || mergedInfo.os || '')) {
      const adbProps = await getUsbAndroidDeviceProps();
      mergedInfo = { ...adbProps, ...mergedInfo };
    }
  }
  try {
    const dev = db.registerOrUpdateDevice({
      id,
      name,
      platform,
      ownerEmail: userEmail,
      deviceInfo: mergedInfo,
      ip: isCurrentDevice ? clientIp : '',
      userAgent: isCurrentDevice ? ua : '',
      stats,
      isCurrentDevice: Boolean(isCurrentDevice)
    });
    auditUserAction(req, req.user, 'DEVICE_REGISTERED', { scope: 'device', targetPath: dev.id, details: `Linked device "${dev.name}" (${dev.platform})` });
    broadcastDeviceEvent('device_sync', { deviceId: dev.id, source: req.headers['x-sync-source'] || 'web' });
    res.json({ message: 'Device linked successfully', device: dev });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/devices/:id/permissions', authenticateToken, (req, res) => {
  try {
    const { allowedUsers } = req.body;
    const userEmail = getUserEmail(req.user);
    const updated = db.setDeviceAccess(req.params.id, allowedUsers, userEmail);
    auditUserAction(req, req.user, 'DEVICE_SHARE_UPDATED', {
      scope: 'device',
      targetPath: req.params.id,
      details: `Updated device access for "${updated.name}": ${(allowedUsers || []).join(', ')}`
    });
    broadcastDeviceEvent('device_sync', { deviceId: updated.id });
    res.json({ message: 'Device permissions updated', device: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/devices/:id/rename', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const updated = db.renameDevice(req.params.id, req.body?.name, userEmail);
    auditUserAction(req, req.user, 'DEVICE_RENAMED', {
      scope: 'device',
      targetPath: updated.id,
      details: `Renamed linked device to "${updated.name}"`
    });
    broadcastDeviceEvent('device_sync', { deviceId: updated.id, source: 'rename' });
    res.json({ message: 'Device renamed', device: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/devices/:id/pause', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const paused = Boolean(req.body?.paused);
    const updated = db.setDeviceSyncPaused(req.params.id, paused, userEmail);
    if (paused) {
      wsRpc.disconnect(req.params.id, 4101, 'SYNC_PAUSED');
    }
    auditUserAction(req, req.user, paused ? 'DEVICE_SYNC_PAUSED' : 'DEVICE_SYNC_RESUMED', {
      scope: 'device',
      targetPath: updated.id,
      details: paused ? `Paused live sync for "${updated.name}"` : `Resumed live sync for "${updated.name}"`
    });
    const isConn = !paused && wsRpc.isConnected(updated.id);
    broadcastDeviceEvent('device_heartbeat', {
      deviceId: updated.id,
      status: isConn ? 'connected' : 'not_connected',
      connected: isConn,
      syncPaused: Boolean(updated.syncPaused),
      stats: updated.stats
    });
    res.json({
      message: paused ? 'Live sync paused' : 'Live sync resumed (reconnecting device...)',
      device: updated
    });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/devices/heartbeat', authenticateToken, (req, res) => {
  const { deviceId, stats, deviceInfo } = req.body;
  if (!deviceId) return res.status(400).json({ error: 'Device ID required' });
  const clientIp = security.normalizeClientIp(req.socket?.remoteAddress || req.ip);
  const ua = req.headers['user-agent'] || '';
  const userEmail = getUserEmail(req.user);

  let updated;
  try {
    updated = db.updateDeviceHeartbeat(deviceId, { stats, deviceInfo, ip: clientIp, userAgent: ua, requesterEmail: userEmail });
  } catch (err) {
    return res.status(403).json({ error: err.message });
  }
  if (!updated) {
    // Reject auto-reregister if device was permanently dislinked by owner or Admin!
    return res.status(410).json({ error: 'DEVICE_UNLINKED', message: 'Device was permanently dislinked. Sign in and link again.' });
  }
  const isWsConnected = wsRpc.isConnected(updated.id);
  broadcastDeviceEvent('device_heartbeat', { deviceId: updated.id, status: isWsConnected ? 'connected' : 'not_connected', connected: isWsConnected, stats: updated.stats });
  res.json({ success: true, device: updated });
});

app.delete('/api/devices/:id', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const removed = db.removeDevice(req.params.id, userEmail);
    wsRpc.disconnect(req.params.id, 4100, 'DEVICE_UNLINKED');
    auditUserAction(req, req.user, 'DEVICE_DISLINKED', {
      scope: 'device',
      targetPath: req.params.id,
      details: `Dislinked device "${removed.name}"`
    });
    broadcastDeviceEvent('device_removed', { deviceId: req.params.id });
    res.json({ message: `Device "${removed.name}" dislinked`, device: removed });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

// ================= SYSTEM & REAL-TIME ADMIN TELEMETRY =================
function buildSystemTelemetryPayloadUncached() {
  const { root, shared, users: usersDir, backups: backupsDir, devices: devicesDir } = ensureStorageStructure();
  const settings = db.getSettings();
  const statfs = fs.statfsSync ? fs.statfsSync(root) : null;
  let disk = { totalMB: 0, freeMB: 0, usedMB: 0, percentUsed: 0, totalBytes: 0, freeBytes: 0, usedBytes: 0 };

  if (statfs) {
    const totalBytes = Number(statfs.blocks) * Number(statfs.bsize);
    const freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
    const usedBytes = totalBytes - freeBytes;
    disk = {
      totalBytes,
      freeBytes,
      usedBytes,
      totalMB: Math.round(totalBytes / (1024 * 1024)),
      freeMB: Math.round(freeBytes / (1024 * 1024)),
      usedMB: Math.round(usedBytes / (1024 * 1024)),
      percentUsed: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0
    };
  }

  const serverUsedBytes = calculateDirSize(root);
  const serverAllottedBytes = (settings.serverStorageLimitGB || 100) * 1024 * 1024 * 1024;
  const serverAvailableBytes = Math.max(0, serverAllottedBytes - serverUsedBytes);

  const totalMemBytes = os.totalmem();
  const freeMemBytes = os.freemem();
  const usedMemBytes = totalMemBytes - freeMemBytes;
  const totalMemMB = Math.round(totalMemBytes / (1024 * 1024));
  const freeMemMB = Math.round(freeMemBytes / (1024 * 1024));
  const usedMemMB = totalMemMB - freeMemMB;

  const procMem = process.memoryUsage();
  const heapStats = v8.getHeapStatistics ? v8.getHeapStatistics() : { heap_size_limit: 0 };
  const serverAllottedRamMB = settings.serverRamLimitMB || 1024;
  const serverUsedRamMB = Number((procMem.rss / (1024 * 1024)).toFixed(1));
  const serverAvailableRamMB = Number(Math.max(0, serverAllottedRamMB - serverUsedRamMB).toFixed(1));

  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    cpuModel: os.cpus()[0]?.model || 'CPU',
    cpuCores: os.cpus().length,
    cpu: liveCpuTelemetry,
    uptimeSeconds: Math.round(os.uptime()),
    uptimeHours: (os.uptime() / 3600).toFixed(1),
    processUptimeSeconds: Math.round(process.uptime()),
    memory: {
      totalBytes: totalMemBytes,
      freeBytes: freeMemBytes,
      usedBytes: usedMemBytes,
      totalMB: totalMemMB,
      freeMB: freeMemMB,
      usedMB: usedMemMB,
      percentUsed: Math.round((usedMemMB / totalMemMB) * 100)
    },
    serverMemory: {
      allottedMB: serverAllottedRamMB,
      usedMB: serverUsedRamMB,
      availableMB: serverAvailableRamMB,
      heapUsedMB: Number((procMem.heapUsed / (1024 * 1024)).toFixed(1)),
      v8HeapLimitMB: Math.round((heapStats.heap_size_limit || 0) / (1024 * 1024)),
      percentUsed: serverAllottedRamMB > 0 ? Math.min(100, Math.round((serverUsedRamMB / serverAllottedRamMB) * 100)) : 0
    },
    disk,
    serverStorage: {
      allottedGB: settings.serverStorageLimitGB,
      allottedBytes: serverAllottedBytes,
      usedBytes: serverUsedBytes,
      availableBytes: serverAvailableBytes,
      percentUsed: serverAllottedBytes > 0 ? Math.min(100, Math.round((serverUsedBytes / serverAllottedBytes) * 100)) : 0,
      breakdown: {
        sharedBytes: calculateDirSize(shared),
        privateBytes: calculateDirSize(usersDir),
        backupBytes: calculateDirSize(backupsDir),
        deviceBytes: calculateDirSize(devicesDir)
      }
    },
    network: {
      ...netBandwidth
    },
    sharedStorageBytes: calculateDirSize(shared)
  };
}

let telemetryCache = { at: 0, payload: null };
function buildSystemTelemetryPayload() {
  const now = Date.now();
  if (telemetryCache.payload && now - telemetryCache.at < 1500) return telemetryCache.payload;
  telemetryCache = { at: now, payload: buildSystemTelemetryPayloadUncached() };
  return telemetryCache.payload;
}

app.get('/api/system/stats', authenticateToken, (req, res) => {
  const full = buildSystemTelemetryPayload();
  const { users: usersRoot } = ensureStorageStructure();
  const userEmail = getUserEmail(req.user);
  const personalDir = path.join(usersRoot, userEmail);
  const usedBytes = calculateDirSize(personalDir);
  const allottedMB = Number(req.user.storageQuotaMB) || 5000;
  const userQuota = {
    allottedMB,
    allottedBytes: allottedMB * 1024 * 1024,
    usedBytes
  };
  if (req.user.role === 'admin') {
    return res.json({ ...full, userQuota });
  }
  // Regular users get only basic storage bar + their own allotted quota (zero host internals leaked)
  res.json({
    disk: full.disk,
    sharedStorageBytes: full.sharedStorageBytes,
    userQuota
  });
});

app.get('/api/admin/telemetry', authenticateToken, requireAdmin, (req, res) => {
  res.json(buildSystemTelemetryPayload());
});

app.put('/api/admin/server-limits', authenticateToken, requireAdmin, (req, res) => {
  const { storageLimitGB, ramLimitMB } = req.body;
  const updated = db.updateServerLimits({ storageLimitGB, ramLimitMB });
  auditUserAction(req, req.user, 'ADMIN_SERVER_LIMITS_UPDATED', {
    details: `Updated server limits: ${updated.serverStorageLimitGB} GB storage, ${updated.serverRamLimitMB} MB RAM`
  });
  res.json({ message: 'Server resource limits updated', settings: updated });
});

// ================= ADMIN USER & AUDIT LOG MANAGEMENT =================
app.get('/api/admin/users', authenticateToken, requireAdmin, (req, res) => {
  const { users: usersRoot } = ensureStorageStructure();
  const list = db.getUsers().map(u => {
    const userEmail = getUserEmail(u);
    const userFolder = path.join(usersRoot, userEmail);
    return {
      id: u.id,
      name: u.name || u.fullName,
      email: userEmail,
      role: u.role,
      status: u.status || 'active',
      otpEnabled: Boolean(u.otpEnabled),
      canAccessShared: u.canAccessShared !== false,
      storageQuotaMB: u.storageQuotaMB || 5000,
      usedPrivateBytes: calculateDirSize(userFolder),
      createdAt: u.createdAt
    };
  });
  res.json({ users: list });
});

// Admin Audit Logs (Access Point 1 of 2: Admin Only)
app.get('/api/admin/logs', authenticateToken, requireAdmin, (req, res) => {
  const { userEmail, action, search, limit } = req.query;
  const logs = db.getAuditLogs({ userEmail, action, search, limit });
  res.json({ logs });
});

app.post('/api/admin/users', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { name, email, password, role, storageQuotaMB, otpEnabled, canAccessShared } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password required' });
    const user = db.createUser({ name, email, password, role, storageQuotaMB, otpEnabled, canAccessShared });
    auditUserAction(req, req.user, 'ADMIN_USER_CREATED', { targetPath: user.email, details: `Created ${user.role} account for ${user.email}` });
    res.json({ message: 'User created successfully', user });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/admin/users/:id/role', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { role } = req.body;
    const updated = db.updateUserRole(req.params.id, role);
    auditUserAction(req, req.user, 'ADMIN_ROLE_CHANGED', { targetPath: updated.email, details: `Changed role of ${updated.email} to ${role}` });
    res.json({ message: `Role updated to ${role}`, user: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/admin/users/:id/status', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { status } = req.body;
    const updated = db.updateUserStatus(req.params.id, status);
    auditUserAction(req, req.user, 'ADMIN_STATUS_CHANGED', { targetPath: updated.email, details: `Changed status of ${updated.email} to ${status}` });
    res.json({ message: `Status updated to ${status}`, user: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/admin/users/:id/otp', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { otpEnabled } = req.body;
    const updated = db.updateUserOtp(req.params.id, otpEnabled);
    auditUserAction(req, req.user, 'ADMIN_OTP_TOGGLED', { targetPath: updated.email, details: `Set OTP for ${updated.email} to ${updated.otpEnabled}` });
    res.json({ message: `OTP requirement updated for ${updated.email}`, user: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/admin/users/:id/shared-access', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { canAccessShared } = req.body;
    const updated = db.updateUserSharedAccess(req.params.id, canAccessShared);
    auditUserAction(req, req.user, 'ADMIN_SHARED_ACCESS_TOGGLED', { targetPath: updated.email, details: `Set Public Shared access for ${updated.email} to ${updated.canAccessShared}` });
    res.json({ message: `Public shared access updated for ${updated.email}`, user: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/admin/users/:id/quota', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { storageQuotaMB } = req.body;
    const updated = db.updateUserQuota(req.params.id, storageQuotaMB);
    auditUserAction(req, req.user, 'ADMIN_QUOTA_CHANGED', { targetPath: updated.email, details: `Adjusted private quota for ${updated.email} to ${updated.storageQuotaMB} MB` });
    res.json({ message: `Private storage limit adjusted to ${updated.storageQuotaMB} MB`, user: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/admin/users/:id', authenticateToken, requireAdmin, (req, res) => {
  try {
    const deleted = db.deleteUser(req.params.id);
    auditUserAction(req, req.user, 'ADMIN_USER_DELETED', { targetPath: deleted.email, details: `Deleted user ${deleted.email}` });
    res.json({ message: `User ${deleted.email} deleted` });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/admin/users/:id', authenticateToken, requireAdmin, (req, res) => {
  try {
    const updated = db.updateUserDetails(req.params.id, req.body);
    auditUserAction(req, req.user, 'ADMIN_USER_UPDATED', { targetPath: updated.email, details: `Updated profile details for ${updated.email}` });
    res.json({ message: 'User updated successfully', user: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Server Info
app.get('/api/server-info', (req, res) => {
  const { lanIp, hotspotIp } = getNetworkAddresses();
  const preferredIp = hotspotIp || lanIp;
  const remoteUrl = remoteTunnel.getUrl();
  res.json({
    lanIp,
    hotspotIp: hotspotIp || null,
    port: PORT,
    lanUrl: `http://${lanIp}:${PORT}`,
    hotspotUrl: hotspotIp ? `http://${hotspotIp}:${PORT}` : null,
    usbUrl: `http://127.0.0.1:${PORT}`,
    remoteUrl: remoteUrl || null,
    mobileUrl: remoteUrl || `http://${preferredIp}:${PORT}`
  });
});

// ================= EMERGENCY MASTER PANEL (Access Point 2 of 2: Physical Server Host ONLY) =================
app.post('/api/emergency/auth', (req, res) => {
  if (!isLocalRequest(req)) {
    return res.status(403).json({ error: 'Emergency Panel is restricted strictly to local laptop access' });
  }
  const { masterKey } = req.body;
  if (!masterKey || masterKey !== EMERGENCY_KEY) {
    db.logAudit({
      action: 'EMERGENCY_AUTH_FAILED',
      details: 'Invalid Master Recovery Key entered on local console',
      ip: security.normalizeClientIp(req.socket?.remoteAddress || req.ip),
      status: 'DENIED'
    });
    return res.status(401).json({ error: 'Invalid Master Recovery Key' });
  }
  const emergencyToken = jwt.sign({ scope: 'emergency_master' }, JWT_SECRET, { expiresIn: '2h' });
  db.logAudit({
    actorName: 'Physical Server Host',
    actorEmail: 'host@localhost',
    actorRole: 'host',
    action: 'EMERGENCY_UNLOCKED',
    details: 'Emergency Master Panel unlocked from server laptop',
    ip: security.normalizeClientIp(req.socket?.remoteAddress || req.ip)
  });
  res.json({ emergencyToken, message: 'Emergency Master Panel Unlocked' });
});

app.get('/api/emergency/data', verifyEmergencyAuth, (req, res) => {
  const users = db.getUsers().map(u => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    status: u.status || 'active',
    otpEnabled: Boolean(u.otpEnabled)
  }));
  const auditLogs = db.getAuditLogs({ limit: 500 });
  res.json({ users, auditLogs });
});

app.post('/api/emergency/user-action', verifyEmergencyAuth, (req, res) => {
  try {
    const { action, userId, newRole, newStatus, newPassword, newEmail, otpEnabled } = req.body;
    if (action === 'change_role') {
      const updated = db.updateUserRole(userId, newRole);
      db.logAudit({ actorName: 'Physical Host', actorRole: 'host', action: 'EMERGENCY_ROLE_CHANGE', targetPath: updated.email, details: `Host changed role of ${updated.email} to ${newRole}` });
      return res.json({ message: `Role changed to ${newRole}` });
    }
    if (action === 'change_status') {
      const updated = db.updateUserStatus(userId, newStatus);
      db.logAudit({ actorName: 'Physical Host', actorRole: 'host', action: 'EMERGENCY_STATUS_CHANGE', targetPath: updated.email, details: `Host changed status of ${updated.email} to ${newStatus}` });
      return res.json({ message: `Status changed to ${newStatus}` });
    }
    if (action === 'toggle_otp') {
      const updated = db.updateUserOtp(userId, Boolean(otpEnabled));
      db.logAudit({ actorName: 'Physical Host', actorRole: 'host', action: 'EMERGENCY_OTP_TOGGLE', targetPath: updated.email, details: `Host ${updated.otpEnabled ? 'enabled' : 'disabled'} Email OTP for ${updated.email}` });
      return res.json({ message: `Email OTP ${updated.otpEnabled ? 'enabled' : 'disabled'} for ${updated.email}` });
    }
    if (action === 'change_email') {
      if (!newEmail || !String(newEmail).includes('@')) {
        return res.status(400).json({ error: 'Valid email address is required' });
      }
      const updated = db.updateUserDetails(userId, { email: newEmail });
      db.logAudit({ actorName: 'Physical Host', actorRole: 'host', action: 'EMERGENCY_EMAIL_CHANGE', targetPath: updated.email, details: `Host changed email to ${updated.email}` });
      return res.json({ message: `Email updated to ${updated.email}` });
    }
    if (action === 'reset_password') {
      if (!newPassword || String(newPassword).trim().length < 4) {
        return res.status(400).json({ error: 'Password must be at least 4 characters' });
      }
      db.updateUserPassword(userId, newPassword);
      const u = db.findUserById(userId);
      db.logAudit({ actorName: 'Physical Host', actorRole: 'host', action: 'EMERGENCY_PASSWORD_RESET', targetPath: u?.email || userId, details: `Host reset password for ${u?.email || userId}` });
      return res.json({ message: 'Password reset successfully' });
    }
    res.status(400).json({ error: 'Unknown emergency action' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ================= ZERO-KNOWLEDGE END-TO-END ENCRYPTED CHAT & NOTES =================
// Server stores ONLY client-encrypted ciphertext, nonces, wrapped user keys & opaque E2EE blobs.
// Admin and server operator CANNOT read or decrypt any chat messages, notes, or attachments.
const chatBlobStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const { chatBlobs } = ensureStorageStructure();
    cb(null, chatBlobs);
  },
  filename: (req, file, cb) => {
    const blobId = 'cblob_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex');
    req._generatedBlobId = blobId;
    cb(null, blobId + '.e2ee');
  }
});
const chatBlobUpload = multer({ storage: chatBlobStorage, limits: { fileSize: 250 * 1024 * 1024 } });

function isLowSpaceForChatRetention() {
  try {
    const { root } = ensureStorageStructure();
    const settings = db.getSettings();
    const allottedBytes = (settings.serverStorageLimitGB || 100) * 1024 * 1024 * 1024;
    const usedBytes = calculateDirSize(root);
    if (allottedBytes > 0 && (usedBytes / allottedBytes) >= 0.90) return true;
    const statfs = fs.statfsSync ? fs.statfsSync(root) : null;
    if (statfs) {
      const freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
      if (freeBytes < 2 * 1024 * 1024 * 1024) return true;
    }
  } catch (e) {}
  return false;
}

let lastChatRetentionSweepAt = 0;
const CHAT_RETENTION_SWEEP_MIN_INTERVAL_MS = 5 * 60 * 1000;

function runChatRetentionSweep(force = false) {
  const now = Date.now();
  if (!force && (now - lastChatRetentionSweepAt) < CHAT_RETENTION_SWEEP_MIN_INTERVAL_MS) return;
  lastChatRetentionSweepAt = now;
  const { chatBlobs } = ensureStorageStructure();
  db.purgeExpiredOrLowSpaceChatData(chatBlobs, isLowSpaceForChatRetention);
}

app.get('/api/chat/bootstrap', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  res.json({
    myKeyBundle: db.getUserChatKeyBundle(userEmail),
    directory: db.getDirectoryWithChatKeys(userEmail)
  });
});

app.post('/api/chat/keys', authenticateToken, (req, res) => {
  const { publicKey, encryptedPrivateKey, keyNonce, salt } = req.body;
  if (!publicKey || !encryptedPrivateKey || !keyNonce || !salt) {
    return res.status(400).json({ error: 'Invalid encrypted key bundle' });
  }
  const userEmail = getUserEmail(req.user);
  const saved = db.saveUserChatKeyBundle(userEmail, { publicKey, encryptedPrivateKey, keyNonce, salt });
  auditUserAction(req, req.user, 'CHAT_E2EE_KEY_SAVED', { details: 'Initialized/updated E2EE key pair' });
  res.json({ keyBundle: saved });
});

app.get('/api/chat/threads', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const deliveredUpdates = db.markMessagesDeliveredForUser(userEmail);
  deliveredUpdates.forEach(u => {
    sendChatSseEvent([u.senderEmail], { kind: 'receipt', ...u });
  });
  const threads = db.getUserChatThreads(userEmail);
  const totalUnreadCount = threads.reduce((acc, t) => acc + (t.unreadCount || 0), 0);
  res.json({ threads, totalUnreadCount });
});

app.post('/api/chat/threads', authenticateToken, (req, res) => {
  try {
    const { type = 'self', title = '', participantEmail = '', memberEmails = [], sealedKeys = {} } = req.body;
    const userEmail = getUserEmail(req.user);
    if (type === 'direct') {
      const targetUser = db.findUserByEmail(participantEmail);
      if (!targetUser || targetUser.status === 'suspended') {
        return res.status(404).json({ error: 'Registered user not found' });
      }
    } else if (type === 'group') {
      const validMembers = (Array.isArray(memberEmails) ? memberEmails : []).filter(em => {
        const u = db.findUserByEmail(em);
        return u && u.status !== 'suspended';
      });
      if (validMembers.length === 0) return res.status(400).json({ error: 'Select valid registered group members' });
    }
    const thread = db.createOrGetChatThread({
      type,
      title,
      ownerEmail: userEmail,
      participantEmail,
      memberEmails,
      sealedKeys
    });
    res.json({ thread });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/chat/threads/:chatId', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const { chatBlobs, avatars } = ensureStorageStructure();
  const removedThread = db.markChatThreadDeletedForUser(req.params.chatId, userEmail, chatBlobs);
  if (!removedThread) return res.status(404).json({ error: 'Chat not found' });
  try {
    for (const f of fs.readdirSync(avatars)) {
      if (f.startsWith(`grp_${req.params.chatId}.`)) {
        try { fs.unlinkSync(path.join(avatars, f)); } catch (e) {}
      }
    }
  } catch (e) {}
  sendChatSseEvent(removedThread.participants || [userEmail], { kind: 'thread_deleted', chatId: req.params.chatId });
  auditUserAction(req, req.user, 'CHAT_THREAD_DELETED', { targetPath: req.params.chatId, details: 'Permanently deleted chat thread, messages, and attachments immediately' });
  res.json({ success: true });
});

app.get('/api/chat/threads/:chatId/messages', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const readUpdates = db.markChatThreadReadByUser(req.params.chatId, userEmail);
    readUpdates.forEach(u => sendChatSseEvent([u.senderEmail], { kind: 'receipt', ...u }));
    const messages = db.getChatMessagesForUser(req.params.chatId, userEmail);
    res.json({ messages });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/threads/:chatId/read', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const readUpdates = db.markChatThreadReadByUser(req.params.chatId, userEmail);
  readUpdates.forEach(u => sendChatSseEvent([u.senderEmail], { kind: 'receipt', ...u }));
  res.json({ updatedCount: readUpdates.length });
});

app.post('/api/chat/threads/:chatId/rekey', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const updated = db.rekeyThreadSealedKeys(req.params.chatId, userEmail, req.body?.sealedKeys || {});
    res.json({ thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.put('/api/chat/threads/:chatId/group-settings', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const updated = db.updateGroupSettings(req.params.chatId, userEmail, req.body || {});
    const withAvatar = {
      ...updated,
      avatarUrl: updated.avatarFile ? `/api/chat/threads/${encodeURIComponent(updated.id)}/avatar?v=${updated.avatarUpdatedAt || 1}` : null
    };
    sendChatSseEvent(withAvatar.participants, { kind: 'group_updated', chatId: withAvatar.id, thread: withAvatar });
    res.json({ thread: withAvatar });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/threads/:chatId/avatar', authenticateToken, avatarUpload.single('avatar'), (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'Select an image file (max 5 MB)' });
    }
    const mime = (req.file.mimetype || '').toLowerCase();
    const extMap = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
    const ext = extMap[mime];
    if (!ext) {
      return res.status(400).json({ error: 'Only JPG, PNG, WEBP, or GIF images are supported for group photo' });
    }
    const userEmail = getUserEmail(req.user);
    const chatId = assertSafeItemName(req.params.chatId);
    const { avatars } = ensureStorageStructure();
    for (const f of fs.readdirSync(avatars)) {
      if (f.startsWith(`grp_${chatId}.`)) {
        try { fs.unlinkSync(path.join(avatars, f)); } catch (e) {}
      }
    }
    const fileName = `grp_${chatId}${ext}`;
    fs.writeFileSync(path.join(avatars, fileName), req.file.buffer);
    const updated = db.updateGroupAvatar(chatId, userEmail, fileName);
    auditUserAction(req, req.user, 'CHAT_GROUP_AVATAR_UPDATED', { targetPath: chatId, details: 'Updated encrypted group photo' });
    sendChatSseEvent(updated.participants, { kind: 'group_updated', chatId: updated.id, thread: updated });
    res.json({ avatarUrl: updated.avatarUrl, thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.delete('/api/chat/threads/:chatId/avatar', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const chatId = assertSafeItemName(req.params.chatId);
    const updated = db.updateGroupAvatar(chatId, userEmail, null);
    const { avatars } = ensureStorageStructure();
    for (const f of fs.readdirSync(avatars)) {
      if (f.startsWith(`grp_${chatId}.`)) {
        try { fs.unlinkSync(path.join(avatars, f)); } catch (e) {}
      }
    }
    auditUserAction(req, req.user, 'CHAT_GROUP_AVATAR_REMOVED', { targetPath: chatId, details: 'Removed encrypted group photo' });
    sendChatSseEvent(updated.participants, { kind: 'group_updated', chatId: updated.id, thread: updated });
    res.json({ success: true, thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.get('/api/chat/threads/:chatId/avatar', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const chatId = assertSafeItemName(req.params.chatId);
    const thread = db.getChatThreadByIdForUser(chatId, userEmail);
    if (!thread || !thread.avatarFile) return res.status(404).end();
    const { avatars } = ensureStorageStructure();
    const full = path.join(avatars, path.basename(thread.avatarFile));
    if (!fs.existsSync(full)) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(full);
  } catch (e) {
    res.status(404).end();
  }
});

app.post('/api/chat/threads/:chatId/group-admin', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const { targetEmail, makeAdmin } = req.body || {};
    const updated = db.toggleGroupAdmin(req.params.chatId, userEmail, targetEmail, Boolean(makeAdmin));
    sendChatSseEvent(updated.participants, { kind: 'group_updated', chatId: updated.id, thread: updated });
    res.json({ thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/threads/:chatId/members/add', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const { memberEmails = [], sealedKeys = {} } = req.body || {};
    const updated = db.addGroupMembers(req.params.chatId, userEmail, memberEmails, sealedKeys);
    sendChatSseEvent(updated.participants, { kind: 'group_updated', chatId: updated.id, thread: updated });
    res.json({ thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/threads/:chatId/members/remove', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const { targetEmail } = req.body || {};
    const updated = db.removeOrLeaveGroupMember(req.params.chatId, userEmail, targetEmail);
    sendChatSseEvent([...updated.participants, String(targetEmail || '').toLowerCase()], { kind: 'group_updated', chatId: updated.id, thread: updated });
    res.json({ thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/threads/:chatId/leave', authenticateToken, (req, res) => {
  try {
    const userEmail = getUserEmail(req.user);
    const updated = db.removeOrLeaveGroupMember(req.params.chatId, userEmail, userEmail);
    sendChatSseEvent(updated.participants, { kind: 'group_updated', chatId: updated.id, thread: updated });
    res.json({ success: true, thread: updated });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/messages', authenticateToken, (req, res) => {
  try {
    const { chatId, nonce, ciphertext, attachmentId = null, attachmentSize = 0 } = req.body;
    if (!chatId || !nonce || !ciphertext) {
      return res.status(400).json({ error: 'Encrypted payload required' });
    }
    const userEmail = getUserEmail(req.user);
    const onlinePeers = [];
    for (const c of deviceSseClients) {
      if (c.email && c.email !== userEmail) onlinePeers.push(c.email);
    }
    const { msg, participants } = db.appendChatMessage({
      chatId,
      senderEmail: userEmail,
      nonce,
      ciphertext,
      attachmentId,
      attachmentSize,
      onlinePeers
    });
    runChatRetentionSweep();
    sendChatSseEvent(participants, { kind: 'message', chatId, message: msg });
    res.json({ message: msg });
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.post('/api/chat/messages/bulk-delete', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const { ids = [] } = req.body;
  const { chatBlobs } = ensureStorageStructure();
  const result = db.markChatMessagesBulkDeletedForUser(ids, userEmail, chatBlobs);
  const byChat = new Map();
  for (const item of result.deleted) {
    if (!byChat.has(item.chatId)) byChat.set(item.chatId, { participants: item.participants, ids: [] });
    byChat.get(item.chatId).ids.push(item.id);
  }
  for (const [chatId, entry] of byChat.entries()) {
    sendChatSseEvent(entry.participants, { kind: 'messages_deleted', chatId, ids: entry.ids });
  }
  auditUserAction(req, req.user, 'CHAT_MESSAGES_BULK_DELETED', { details: `Permanently deleted ${result.count} encrypted message(s) immediately` });
  res.json({ success: true, count: result.count });
});

app.delete('/api/chat/messages/:id', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const { chatBlobs } = ensureStorageStructure();
  const result = db.markChatMessagesBulkDeletedForUser([req.params.id], userEmail, chatBlobs);
  if (result.count === 0) return res.status(404).json({ error: 'Message not found' });
  const deletedItem = result.deleted[0];
  if (deletedItem) {
    sendChatSseEvent(deletedItem.participants, { kind: 'messages_deleted', chatId: deletedItem.chatId, ids: [deletedItem.id] });
  }
  auditUserAction(req, req.user, 'CHAT_MESSAGE_DELETED_USER', { targetPath: req.params.id, details: 'Permanently deleted encrypted message immediately' });
  res.json({ success: true });
});

app.post('/api/chat/attachments', authenticateToken, chatBlobUpload.single('blob'), (req, res) => {
  try {
    const { chatId } = req.body;
    const userEmail = getUserEmail(req.user);
    const thread = db.getChatThreadByIdForUser(chatId, userEmail);
    if (!thread || !req.file) {
      if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
      return res.status(403).json({ error: 'Unauthorized chat attachment' });
    }
    runChatRetentionSweep();
    res.json({ blobId: req._generatedBlobId, size: req.file.size });
  } catch (err) {
    if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/chat/attachments/:blobId', authenticateToken, (req, res) => {
  const userEmail = getUserEmail(req.user);
  const blobId = assertSafeItemName(req.params.blobId);
  const rec = db.getChatAttachmentRecordForUser(blobId, userEmail);
  if (!rec) return res.status(403).json({ error: 'Access denied or deleted' });
  const { chatBlobs } = ensureStorageStructure();
  const filePath = path.join(chatBlobs, blobId + '.e2ee');
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Encrypted attachment unavailable' });
  res.setHeader('Content-Type', 'application/octet-stream');
  fs.createReadStream(filePath).pipe(res);
});

app.use((err, req, res, next) => {
  const status = err.status || 400;
  if (!res.headersSent) {
    res.status(status).json({ error: err.message || 'Request failed' });
  }
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

const server = http.createServer(app);

server.on('upgrade', (req, socket) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/ws/device-rpc') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const vpnCheck = security.detectVpnOrProxy(req);
    if (vpnCheck.blocked) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = url.searchParams.get('token') || (req.headers['authorization']?.split(' ')[1] || '');
    const deviceId = url.searchParams.get('deviceId') || '';
    if (!token || !deviceId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }, (err, decoded) => {
      if (err || !decoded || !decoded.id) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const user = db.findUserById(decoded.id);
      if (!user || user.status === 'suspended' || !db.validateSession(decoded.sid, user.id)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const userEmail = getUserEmail(user);
      const dev = db.getDeviceById(deviceId);
      if (!dev) {
        socket.write('HTTP/1.1 410 Gone\r\n\r\n');
        socket.destroy();
        return;
      }
      if (dev.ownerEmail.toLowerCase() !== userEmail) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (dev.syncPaused) {
        socket.write('HTTP/1.1 423 Locked\r\n\r\n');
        socket.destroy();
        return;
      }

      const clientIp = security.getEffectiveClientIp(req);
      db.updateDeviceHeartbeat(deviceId, { ip: clientIp, userAgent: req.headers['user-agent'] || '' });
      wsRpc.handleUpgrade(req, socket, { deviceId, ownerEmail: userEmail });
    });
  } catch (e) {
    try { socket.destroy(); } catch (err) {}
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const { root, uploadsTmp } = ensureStorageStructure();
  // Clean any leftover transient upload temp files on startup
  try {
    for (const f of fs.readdirSync(uploadsTmp)) {
      fs.rmSync(path.join(uploadsTmp, f), { recursive: true, force: true });
    }
  } catch (e) {}
  const { lanIp, hotspotIp } = getNetworkAddresses();
  startUsbAdbWatchdog();
  remoteTunnel.start(PORT, { lanUrl: `http://${lanIp}:${PORT}`, hostName: os.hostname() });
  runChatRetentionSweep(true);
  setInterval(runChatRetentionSweep, 60 * 60 * 1000);

  // Auto-resume Host PC 24/7 Live File Manager agent if previously enabled
  try {
    const agentDir = path.join(__dirname, '..', 'companion-agent');
    const cfgPath = path.join(agentDir, 'sync-config.json');
    const agentScript = path.join(agentDir, 'sync-agent.js');
    if (fs.existsSync(cfgPath) && fs.existsSync(agentScript)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg.deviceId && cfg.authToken && db.getDeviceById(cfg.deviceId)) {
        localHostAgentChild = spawn(process.execPath, [agentScript], {
          cwd: agentDir,
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        localHostAgentChild.unref();
        console.log(`Host PC 24/7 Live File Manager auto-resumed for device ${cfg.deviceId}`);
      }
    }
  } catch (e) {}
  console.log(`=======================================================`);
  console.log(`Private Server Live on http://localhost:${PORT}`);
  if (hotspotIp) console.log(`Hotspot Wireless URL: http://${hotspotIp}:${PORT}`);
  console.log(`Wi-Fi LAN URL: http://${lanIp}:${PORT}`);
  console.log(`USB Bridge URL: http://127.0.0.1:${PORT} (auto-maintained)`);
  console.log(`Active Storage Drive: ${root}`);
  console.log(`WebSocket RPC Endpoint: ws://localhost:${PORT}/ws/device-rpc`);
  console.log(`Physical Emergency Panel: http://localhost:${PORT}/emergency.html`);
  console.log(`=======================================================`);
});
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000; // [OPT] must be > keepAliveTimeout, otherwise random connection resets behind tunnels
server.on('connection', (socket) => { try { socket.setNoDelay(true); } catch (e) {} });

// [OPT] warm the folder-size cache in the background right after boot (non-blocking)
setTimeout(async () => {
  try {
    const { root, shared, users, backups, devices } = ensureStorageStructure();
    for (const d of [root, shared, users, backups, devices]) await fsUtils.prime(d);
    for (const u of db.getUsers()) await fsUtils.prime(path.join(users, getUserEmail(u)));
  } catch (e) {}
}, 1500);
