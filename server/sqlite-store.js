const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const security = require('./security');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'app.db');
const JSON_BACKUP_DIR = path.join(DATA_DIR, 'json_backup_pre_sqlite');

const FILES = {
  users: path.join(DATA_DIR, 'users.json'),
  settings: path.join(DATA_DIR, 'settings.json'),
  audit: path.join(DATA_DIR, 'audit.json'),
  folder_security: path.join(DATA_DIR, 'folder_security.json'),
  devices: path.join(DATA_DIR, 'devices.json'),
  backups_meta: path.join(DATA_DIR, 'backups_meta.json'),
  shared_owners: path.join(DATA_DIR, 'shared_owners.json'),
  sessions: path.join(DATA_DIR, 'sessions.json'),
  chat_keys: path.join(DATA_DIR, 'chat_keys.json'),
  chat_threads: path.join(DATA_DIR, 'chats.json'),
  chat_messages: path.join(DATA_DIR, 'chat_messages.json')
};

const MAX_AUDIT_ROWS = 10000;
const REVOKED_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

let db = null;
let initialized = false;
let auditInsertCount = 0;

// Prepared statements (populated after schema init)
let stmts = {};

// In-Memory Hot Caches (cleared/updated synchronously on writes)
const usersById = new Map();
const usersByEmail = new Map();
let usersList = [];

const activeSessionsBySid = new Map();
const devicesById = new Map();
const threadsById = new Map();
const kvCache = new Map();

function enc(obj) {
  return security.encryptText(JSON.stringify(obj));
}

function dec(raw, fallback = null) {
  try {
    if (!raw || typeof raw !== 'string') return fallback;
    const text = raw.startsWith('HPHC_ENC_V1:') ? security.decryptText(raw) : raw;
    return JSON.parse(text);
  } catch (e) {
    return fallback;
  }
}

function cloneShallow(obj) {
  return obj && typeof obj === 'object' ? { ...obj } : obj;
}

function openDatabase() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA cache_size = -64000;
    PRAGMA mmap_size = 268435456;
    PRAGMA temp_store = MEMORY;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_email TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      last_active_at TEXT,
      created_at TEXT,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_email ON sessions(user_email, revoked);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id, revoked);

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      owner_email TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_email);

    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      updated_at TEXT,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_threads_updated ON chat_threads(updated_at DESC);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      sender_email TEXT NOT NULL,
      attachment_id TEXT,
      expires_at INTEGER,
      created_at TEXT,
      pending_delivery INTEGER NOT NULL DEFAULT 1,
      pending_read INTEGER NOT NULL DEFAULT 1,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_chat ON chat_messages(chat_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_attachment ON chat_messages(attachment_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_expires ON chat_messages(expires_at);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_delivery ON chat_messages(pending_delivery, chat_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_read ON chat_messages(chat_id, pending_read);

    CREATE TABLE IF NOT EXISTS audit_logs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT,
      timestamp TEXT,
      actor_email TEXT,
      action TEXT,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_email, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action, seq DESC);

    CREATE TABLE IF NOT EXISTS kv_store (
      key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT
    );
  `);

  stmts = {
    kvGet: db.prepare('SELECT data FROM kv_store WHERE key = ?'),
    kvUpsert: db.prepare('INSERT INTO kv_store (key, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'),

    usersAll: db.prepare('SELECT data FROM users'),
    userUpsert: db.prepare('INSERT INTO users (id, email, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email, data = excluded.data'),
    userDelete: db.prepare('DELETE FROM users WHERE id = ?'),

    sessionsActiveAll: db.prepare('SELECT data FROM sessions WHERE revoked = 0'),
    sessionUpsert: db.prepare('INSERT INTO sessions (sid, user_id, user_email, revoked, last_active_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sid) DO UPDATE SET user_id = excluded.user_id, user_email = excluded.user_email, revoked = excluded.revoked, last_active_at = excluded.last_active_at, data = excluded.data'),
    sessionPruneOldRevoked: db.prepare('DELETE FROM sessions WHERE revoked = 1 AND created_at < ?'),

    devicesAll: db.prepare('SELECT data FROM devices'),
    deviceUpsert: db.prepare('INSERT INTO devices (id, owner_email, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_email = excluded.owner_email, data = excluded.data'),
    deviceDelete: db.prepare('DELETE FROM devices WHERE id = ?'),

    threadsAll: db.prepare('SELECT data FROM chat_threads'),
    threadUpsert: db.prepare('INSERT INTO chat_threads (id, type, updated_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET type = excluded.type, updated_at = excluded.updated_at, data = excluded.data'),
    threadDelete: db.prepare('DELETE FROM chat_threads WHERE id = ?'),

    msgInsert: db.prepare('INSERT OR REPLACE INTO chat_messages (id, chat_id, sender_email, attachment_id, expires_at, created_at, pending_delivery, pending_read, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    msgUpdateData: db.prepare('UPDATE chat_messages SET pending_delivery = ?, pending_read = ?, data = ? WHERE id = ?'),
    msgDeleteById: db.prepare('DELETE FROM chat_messages WHERE id = ?'),
    msgsByChat: db.prepare('SELECT id, data FROM chat_messages WHERE chat_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at ASC, rowid ASC'),
    msgsByChatAll: db.prepare('SELECT id, data FROM chat_messages WHERE chat_id = ?'),
    msgsPendingDeliveryByChat: db.prepare('SELECT id, data FROM chat_messages WHERE pending_delivery = 1 AND chat_id = ?'),
    msgsPendingReadByChat: db.prepare('SELECT id, data FROM chat_messages WHERE chat_id = ? AND pending_read = 1 AND sender_email != ?'),
    msgsPendingReadByUser: db.prepare('SELECT chat_id, data FROM chat_messages WHERE pending_read = 1 AND sender_email != ?'),
    msgById: db.prepare('SELECT id, data FROM chat_messages WHERE id = ?'),
    msgByAttachment: db.prepare('SELECT id, data FROM chat_messages WHERE attachment_id = ?'),
    msgsExpired: db.prepare('SELECT id, data FROM chat_messages WHERE expires_at IS NOT NULL AND expires_at <= ?'),
    msgsAll: db.prepare('SELECT id, data FROM chat_messages ORDER BY created_at ASC, rowid ASC'),

    auditInsert: db.prepare('INSERT INTO audit_logs (id, timestamp, actor_email, action, data) VALUES (?, ?, ?, ?, ?)'),
    auditMaxSeq: db.prepare('SELECT MAX(seq) AS m FROM audit_logs'),
    auditTrimOlderThan: db.prepare('DELETE FROM audit_logs WHERE seq <= ?'),
    auditRecent: db.prepare('SELECT data FROM audit_logs ORDER BY seq DESC LIMIT ?'),
    auditByActor: db.prepare('SELECT data FROM audit_logs WHERE actor_email LIKE ? ORDER BY seq DESC LIMIT ?'),
    auditByAction: db.prepare('SELECT data FROM audit_logs WHERE action LIKE ? ORDER BY seq DESC LIMIT ?'),
    auditByActorAndAction: db.prepare('SELECT data FROM audit_logs WHERE actor_email LIKE ? AND action LIKE ? ORDER BY seq DESC LIMIT ?')
  };
}

function withTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) {}
    throw err;
  }
}

function backupLegacyJsonFiles() {
  try {
    if (!fs.existsSync(JSON_BACKUP_DIR)) fs.mkdirSync(JSON_BACKUP_DIR, { recursive: true });
    for (const filePath of Object.values(FILES)) {
      if (fs.existsSync(filePath)) {
        const dest = path.join(JSON_BACKUP_DIR, path.basename(filePath));
        if (!fs.existsSync(dest)) fs.copyFileSync(filePath, dest);
      }
    }
  } catch (e) {}
}

function computeMessagePendingFlags(msg, thread) {
  if (!thread || thread.type === 'self') return { pendingDelivery: 0, pendingRead: 0 };
  const sender = String(msg.senderEmail || '').toLowerCase();
  const peers = (thread.participants || []).filter(p => String(p).toLowerCase() !== sender);
  if (peers.length === 0) return { pendingDelivery: 0, pendingRead: 0 };
  const delSet = new Set(Array.isArray(msg.deliveredTo) ? msg.deliveredTo.map(x => String(x).toLowerCase()) : []);
  const readSet = new Set(Array.isArray(msg.readBy) ? msg.readBy.map(x => String(x).toLowerCase()) : []);
  const allDelivered = peers.every(p => delSet.has(String(p).toLowerCase()));
  const allRead = peers.every(p => readSet.has(String(p).toLowerCase()));
  return {
    pendingDelivery: allDelivered ? 0 : 1,
    pendingRead: allRead ? 0 : 1
  };
}

function migrateFromJsonIfNeeded() {
  const row = stmts.kvGet.get('migrated_from_json_v1');
  if (row) return;

  backupLegacyJsonFiles();
  const counts = {};

  withTransaction(() => {
    const nowIso = new Date().toISOString();

    // 1. Users
    const users = security.readEncryptedJson(FILES.users, []);
    if (Array.isArray(users)) {
      users.forEach(u => {
        if (!u || !u.id || !u.email) return;
        if (u.otpEnabled === undefined) u.otpEnabled = false;
        if (u.canAccessShared === undefined) u.canAccessShared = true;
        if (u.username !== undefined) delete u.username;
        stmts.userUpsert.run(u.id, u.email.toLowerCase(), enc(u));
      });
      counts.users = users.length;
    }

    // 2. KV collections
    const kvFiles = {
      settings: security.readEncryptedJson(FILES.settings, { storageRoot: process.env.STORAGE_ROOT || './storage' }),
      folder_security: security.readEncryptedJson(FILES.folder_security, {}),
      shared_owners: security.readEncryptedJson(FILES.shared_owners, {}),
      chat_keys: security.readEncryptedJson(FILES.chat_keys, {}),
      backups_meta: security.readEncryptedJson(FILES.backups_meta, [])
    };
    for (const [k, v] of Object.entries(kvFiles)) {
      stmts.kvUpsert.run(k, enc(v), nowIso);
    }

    // 3. Devices
    const devices = security.readEncryptedJson(FILES.devices, []);
    if (Array.isArray(devices)) {
      devices.forEach(d => {
        if (!d || !d.id) return;
        stmts.deviceUpsert.run(d.id, String(d.ownerEmail || '').toLowerCase(), enc(d));
      });
      counts.devices = devices.length;
    }

    // 4. Sessions
    const sessions = security.readEncryptedJson(FILES.sessions, []);
    if (Array.isArray(sessions)) {
      sessions.forEach(s => {
        if (!s || !s.sid || !s.userId) return;
        stmts.sessionUpsert.run(
          s.sid,
          s.userId,
          String(s.userEmail || '').toLowerCase(),
          s.revoked ? 1 : 0,
          s.lastActiveAt || nowIso,
          s.createdAt || nowIso,
          enc(s)
        );
      });
      counts.sessions = sessions.length;
    }

    // 5. Chat threads
    const threads = security.readEncryptedJson(FILES.chat_threads, []);
    const threadMap = new Map();
    if (Array.isArray(threads)) {
      threads.forEach(t => {
        if (!t || !t.id) return;
        threadMap.set(t.id, t);
        stmts.threadUpsert.run(t.id, t.type || 'self', t.updatedAt || t.createdAt || nowIso, enc(t));
      });
      counts.chatThreads = threads.length;
    }

    // 6. Chat messages
    const msgs = security.readEncryptedJson(FILES.chat_messages, []);
    if (Array.isArray(msgs)) {
      msgs.forEach(m => {
        if (!m || !m.id || !m.chatId) return;
        const th = threadMap.get(m.chatId);
        const flags = computeMessagePendingFlags(m, th);
        stmts.msgInsert.run(
          m.id,
          m.chatId,
          String(m.senderEmail || '').toLowerCase(),
          m.attachmentId || null,
          m.expiresAt ? Number(m.expiresAt) : null,
          m.createdAt || nowIso,
          flags.pendingDelivery,
          flags.pendingRead,
          enc(m)
        );
      });
      counts.chatMessages = msgs.length;
    }

    // 7. Audit logs (legacy array is newest-first; insert oldest-first so seq DESC matches chronological order)
    const audits = security.readEncryptedJson(FILES.audit, []);
    if (Array.isArray(audits)) {
      for (let i = audits.length - 1; i >= 0; i--) {
        const a = audits[i];
        if (!a) continue;
        stmts.auditInsert.run(
          a.id || null,
          a.timestamp || nowIso,
          String(a.actorEmail || '').toLowerCase(),
          String(a.action || ''),
          enc(a)
        );
      }
      counts.auditLogs = audits.length;
    }

    stmts.kvUpsert.run('migrated_from_json_v1', enc({ migratedAt: nowIso, counts }), nowIso);
  });
}

function hydrateHotCaches() {
  usersById.clear();
  usersByEmail.clear();
  usersList = [];
  for (const row of stmts.usersAll.all()) {
    const u = dec(row.data, null);
    if (!u || !u.id) continue;
    usersList.push(u);
    usersById.set(u.id, u);
    if (u.email) usersByEmail.set(u.email.toLowerCase(), u);
  }

  activeSessionsBySid.clear();
  for (const row of stmts.sessionsActiveAll.all()) {
    const s = dec(row.data, null);
    if (!s || !s.sid || s.revoked) continue;
    activeSessionsBySid.set(s.sid, s);
  }

  devicesById.clear();
  for (const row of stmts.devicesAll.all()) {
    const d = dec(row.data, null);
    if (!d || !d.id) continue;
    devicesById.set(d.id, d);
  }

  threadsById.clear();
  for (const row of stmts.threadsAll.all()) {
    const t = dec(row.data, null);
    if (!t || !t.id) continue;
    threadsById.set(t.id, t);
  }

  kvCache.clear();
  for (const key of ['settings', 'folder_security', 'shared_owners', 'chat_keys', 'backups_meta']) {
    const row = stmts.kvGet.get(key);
    if (row) {
      const val = dec(row.data, null);
      if (val !== null) kvCache.set(key, val);
    }
  }
}

function initStore(createDefaultAdminFn) {
  if (initialized) return;
  openDatabase();
  migrateFromJsonIfNeeded();
  hydrateHotCaches();

  if (usersList.length === 0 && typeof createDefaultAdminFn === 'function') {
    const defaultAdmin = createDefaultAdminFn();
    upsertUser(defaultAdmin);
  }

  if (!kvCache.has('settings')) {
    setKv('settings', { storageRoot: process.env.STORAGE_ROOT || './storage' });
  }
  if (!kvCache.has('folder_security')) setKv('folder_security', {});
  if (!kvCache.has('shared_owners')) setKv('shared_owners', {});
  if (!kvCache.has('chat_keys')) setKv('chat_keys', {});
  if (!kvCache.has('backups_meta')) setKv('backups_meta', []);

  // Prune stale revoked sessions > 7 days cleanly at startup
  try {
    const cutoff = new Date(Date.now() - REVOKED_SESSION_RETENTION_MS).toISOString();
    stmts.sessionPruneOldRevoked.run(cutoff);
  } catch (e) {}

  initialized = true;
}

// --- USERS (RAM-cached reads + atomic row write) ---
function getUsers() {
  return usersList.map(cloneShallow);
}

function findUserById(id) {
  const u = usersById.get(id);
  return u ? cloneShallow(u) : null;
}

function findUserByEmail(email) {
  if (!email || typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  if (!clean.includes('@')) return null;
  const u = usersByEmail.get(clean);
  return u ? cloneShallow(u) : null;
}

function upsertUser(user) {
  const copy = cloneShallow(user);
  const cleanEmail = String(copy.email || '').trim().toLowerCase();
  copy.email = cleanEmail;
  stmts.userUpsert.run(copy.id, cleanEmail, enc(copy));

  const prev = usersById.get(copy.id);
  if (prev && prev.email && prev.email.toLowerCase() !== cleanEmail) {
    usersByEmail.delete(prev.email.toLowerCase());
  }
  usersById.set(copy.id, copy);
  usersByEmail.set(cleanEmail, copy);

  const idx = usersList.findIndex(u => u.id === copy.id);
  if (idx >= 0) usersList[idx] = copy;
  else usersList.push(copy);
  return cloneShallow(copy);
}

function removeUser(id) {
  const prev = usersById.get(id);
  if (!prev) return null;
  stmts.userDelete.run(id);
  usersById.delete(id);
  if (prev.email) usersByEmail.delete(prev.email.toLowerCase());
  usersList = usersList.filter(u => u.id !== id);
  return cloneShallow(prev);
}

// --- SESSIONS (O(1) RAM validation + throttled single-row DB update) ---
function saveSessionRecord(sess) {
  const copy = cloneShallow(sess);
  stmts.sessionUpsert.run(
    copy.sid,
    copy.userId,
    String(copy.userEmail || '').toLowerCase(),
    copy.revoked ? 1 : 0,
    copy.lastActiveAt || new Date().toISOString(),
    copy.createdAt || new Date().toISOString(),
    enc(copy)
  );
  if (copy.revoked) {
    activeSessionsBySid.delete(copy.sid);
  } else {
    activeSessionsBySid.set(copy.sid, copy);
  }
  return cloneShallow(copy);
}

function getActiveSessionFast(sid, userId) {
  const sess = activeSessionsBySid.get(sid);
  if (!sess || sess.revoked || sess.userId !== userId) return null;
  const now = Date.now();
  const lastMs = sess.lastActiveAt ? new Date(sess.lastActiveAt).getTime() : 0;
  if (now - lastMs > 60000) {
    sess.lastActiveAt = new Date(now).toISOString();
    stmts.sessionUpsert.run(
      sess.sid,
      sess.userId,
      String(sess.userEmail || '').toLowerCase(),
      0,
      sess.lastActiveAt,
      sess.createdAt || sess.lastActiveAt,
      enc(sess)
    );
  }
  return cloneShallow(sess);
}

function getActiveSessionsForEmail(userEmail) {
  const target = String(userEmail || '').toLowerCase();
  const res = [];
  for (const s of activeSessionsBySid.values()) {
    if (s.userEmail === target && !s.revoked) res.push(cloneShallow(s));
  }
  return res.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
}

function revokeSessionBySid(sid, userEmail) {
  const target = String(userEmail || '').toLowerCase();
  const s = activeSessionsBySid.get(sid);
  if (!s || s.userEmail !== target) return false;
  s.revoked = true;
  s.revokedAt = new Date().toISOString();
  saveSessionRecord(s);
  return true;
}

function revokeSessionsMatching(predicate) {
  const toRevoke = [];
  for (const s of activeSessionsBySid.values()) {
    if (!s.revoked && predicate(s)) toRevoke.push(s);
  }
  if (toRevoke.length === 0) return 0;
  const nowIso = new Date().toISOString();
  withTransaction(() => {
    for (const s of toRevoke) {
      s.revoked = true;
      s.revokedAt = nowIso;
      stmts.sessionUpsert.run(s.sid, s.userId, String(s.userEmail || '').toLowerCase(), 1, s.lastActiveAt || nowIso, s.createdAt || nowIso, enc(s));
      activeSessionsBySid.delete(s.sid);
    }
  });
  return toRevoke.length;
}

// --- KV COLLECTIONS (RAM cache + transactional persistence) ---
function getKv(key, fallback) {
  if (kvCache.has(key)) return kvCache.get(key);
  const row = stmts.kvGet.get(key);
  const val = row ? dec(row.data, fallback) : fallback;
  kvCache.set(key, val);
  return val;
}

function setKv(key, value) {
  kvCache.set(key, value);
  stmts.kvUpsert.run(key, enc(value), new Date().toISOString());
  return value;
}

// --- DEVICES ---
function getAllDevices() {
  return Array.from(devicesById.values()).map(d => ({ ...d }));
}

function getDeviceById(deviceId) {
  const d = devicesById.get(deviceId);
  return d ? { ...d } : null;
}

function upsertDevice(dev) {
  const copy = { ...dev };
  stmts.deviceUpsert.run(copy.id, String(copy.ownerEmail || '').toLowerCase(), enc(copy));
  devicesById.set(copy.id, copy);
  return { ...copy };
}

function deleteDeviceById(deviceId) {
  const prev = devicesById.get(deviceId);
  if (!prev) return null;
  stmts.deviceDelete.run(deviceId);
  devicesById.delete(deviceId);
  return { ...prev };
}

// --- CHAT THREADS ---
function getAllThreads() {
  return Array.from(threadsById.values()).map(t => ({ ...t }));
}

function getThreadById(chatId) {
  const t = threadsById.get(chatId);
  return t ? { ...t } : null;
}

function upsertThread(thread) {
  const copy = { ...thread };
  stmts.threadUpsert.run(copy.id, copy.type || 'self', copy.updatedAt || copy.createdAt || new Date().toISOString(), enc(copy));
  threadsById.set(copy.id, copy);
  return { ...copy };
}

// --- CHAT MESSAGES (Indexed SQLite rows) ---
function insertMessage(msg, thread) {
  const flags = computeMessagePendingFlags(msg, thread);
  stmts.msgInsert.run(
    msg.id,
    msg.chatId,
    String(msg.senderEmail || '').toLowerCase(),
    msg.attachmentId || null,
    msg.expiresAt ? Number(msg.expiresAt) : null,
    msg.createdAt || new Date().toISOString(),
    flags.pendingDelivery,
    flags.pendingRead,
    enc(msg)
  );
  return msg;
}

function getMessagesByChat(chatId, nowMs) {
  const rows = stmts.msgsByChat.all(chatId, nowMs);
  const out = [];
  for (const r of rows) {
    const m = dec(r.data, null);
    if (m) out.push(m);
  }
  return out;
}

function getMessagesPendingDeliveryForUser(userEmail, userThreadMap) {
  const target = String(userEmail || '').toLowerCase();
  const updatedByPeer = [];
  withTransaction(() => {
    for (const [chatId, th] of userThreadMap.entries()) {
      const rows = stmts.msgsPendingDeliveryByChat.all(chatId);
      for (const r of rows) {
        const m = dec(r.data, null);
        if (!m || String(m.senderEmail || '').toLowerCase() === target) continue;
        if (!Array.isArray(m.deliveredTo)) m.deliveredTo = [];
        if (!m.deliveredTo.includes(target)) {
          m.deliveredTo.push(target);
          const flags = computeMessagePendingFlags(m, th);
          stmts.msgUpdateData.run(flags.pendingDelivery, flags.pendingRead, enc(m), m.id);
          const peers = (th.participants || []).filter(p => p !== m.senderEmail);
          let deliveryStatus = 'sent';
          if (th.type === 'self' || peers.length === 0) deliveryStatus = 'read';
          else if (Array.isArray(m.readBy) && peers.every(p => m.readBy.includes(p))) deliveryStatus = 'read';
          else if (peers.every(p => m.deliveredTo.includes(p))) deliveryStatus = 'delivered';
          updatedByPeer.push({ chatId: m.chatId, senderEmail: m.senderEmail, msgId: m.id, deliveryStatus });
        }
      }
    }
  });
  return updatedByPeer;
}

function markMessagesReadInChat(chatId, userEmail, thread) {
  const target = String(userEmail || '').toLowerCase();
  const updated = [];
  withTransaction(() => {
    const rows = stmts.msgsPendingReadByChat.all(chatId, target);
    for (const r of rows) {
      const m = dec(r.data, null);
      if (!m) continue;
      if (!Array.isArray(m.deliveredTo)) m.deliveredTo = [];
      if (!Array.isArray(m.readBy)) m.readBy = [];
      let changed = false;
      if (!m.deliveredTo.includes(target)) { m.deliveredTo.push(target); changed = true; }
      if (!m.readBy.includes(target)) {
        m.readBy.push(target);
        changed = true;
        updated.push({ chatId, senderEmail: m.senderEmail, msgId: m.id, deliveryStatus: 'read' });
      }
      if (changed) {
        const flags = computeMessagePendingFlags(m, thread);
        stmts.msgUpdateData.run(flags.pendingDelivery, flags.pendingRead, enc(m), m.id);
      }
    }
  });
  return updated;
}

function markMessagesDeletedForUserInChat(chatId, userEmail) {
  const target = String(userEmail || '').toLowerCase();
  withTransaction(() => {
    const rows = stmts.msgsByChatAll.all(chatId);
    for (const r of rows) {
      const m = dec(r.data, null);
      if (!m) continue;
      if (!Array.isArray(m.deletedFor)) m.deletedFor = [];
      if (!m.deletedFor.includes(target)) {
        m.deletedFor.push(target);
        const th = threadsById.get(m.chatId);
        const flags = computeMessagePendingFlags(m, th);
        stmts.msgUpdateData.run(flags.pendingDelivery, flags.pendingRead, enc(m), m.id);
      }
    }
  });
}

function getUnreadCountsByUser(userEmail, nowMs = Date.now()) {
  const target = String(userEmail || '').toLowerCase();
  const counts = {};
  if (!target) return counts;
  const rows = stmts.msgsPendingReadByUser.all(target);
  for (const r of rows) {
    const m = dec(r.data, null);
    if (!m) continue;
    if (m.expiresAt && Number(m.expiresAt) <= nowMs) continue;
    if (Array.isArray(m.deletedFor) && m.deletedFor.includes(target)) continue;
    const readBy = Array.isArray(m.readBy) ? m.readBy.map(x => String(x).toLowerCase()) : [];
    if (readBy.includes(target)) continue;
    counts[r.chat_id] = (counts[r.chat_id] || 0) + 1;
  }
  return counts;
}

function deleteThreadAndMessagesImmediately(chatId, onRemoveBlob) {
  const th = threadsById.get(chatId);
  if (!th) return null;
  withTransaction(() => {
    const rows = stmts.msgsByChatAll.all(chatId);
    for (const r of rows) {
      const m = dec(r.data, null);
      if (m && m.attachmentId && onRemoveBlob) onRemoveBlob(m.attachmentId);
      stmts.msgDeleteById.run(r.id);
    }
    stmts.threadDelete.run(chatId);
  });
  threadsById.delete(chatId);
  return { ...th };
}

function deleteMessageIdsImmediately(msgIds, userEmail, threadLookupFn, onRemoveBlob) {
  const target = String(userEmail || '').toLowerCase();
  const deleted = [];
  withTransaction(() => {
    for (const id of msgIds) {
      const row = stmts.msgById.get(id);
      if (!row) continue;
      const m = dec(row.data, null);
      if (!m) continue;
      const thread = threadLookupFn(m.chatId, target);
      if (!thread) continue;
      if (m.attachmentId && onRemoveBlob) onRemoveBlob(m.attachmentId);
      stmts.msgDeleteById.run(m.id);
      deleted.push({ id: m.id, chatId: m.chatId, participants: thread.participants || [] });
    }
  });
  return deleted;
}

function markMessageIdsDeletedForUser(msgIds, userEmail, threadLookupFn) {
  const target = String(userEmail || '').toLowerCase();
  let count = 0;
  withTransaction(() => {
    for (const id of msgIds) {
      const row = stmts.msgById.get(id);
      if (!row) continue;
      const m = dec(row.data, null);
      if (!m) continue;
      const thread = threadLookupFn(m.chatId, target);
      if (!thread) continue;
      if (!Array.isArray(m.deletedFor)) m.deletedFor = [];
      if (!m.deletedFor.includes(target)) {
        m.deletedFor.push(target);
        m.lastDeletedAt = new Date().toISOString();
        const flags = computeMessagePendingFlags(m, thread);
        stmts.msgUpdateData.run(flags.pendingDelivery, flags.pendingRead, enc(m), m.id);
        count++;
      }
    }
  });
  return count;
}

function findMessageByAttachmentId(blobId) {
  const row = stmts.msgByAttachment.get(blobId);
  return row ? dec(row.data, null) : null;
}

function purgeChatMessages({ nowMs, retentionMs, isLowSpaceFn, onRemoveBlob }) {
  const expiredRows = stmts.msgsExpired.all(nowMs);
  if (expiredRows.length > 0) {
    withTransaction(() => {
      for (const r of expiredRows) {
        const m = dec(r.data, null);
        if (m && m.attachmentId && onRemoveBlob) onRemoveBlob(m.attachmentId);
        stmts.msgDeleteById.run(r.id);
      }
    });
  }

  // Also check legacy messages without expiresAt or low-space eviction only when needed
  if (typeof isLowSpaceFn === 'function' && isLowSpaceFn()) {
    const allRows = stmts.msgsAll.all();
    withTransaction(() => {
      for (const r of allRows) {
        const m = dec(r.data, null);
        if (!m) continue;
        const legacyExpired = !m.expiresAt && (nowMs - new Date(m.createdAt).getTime()) >= retentionMs;
        if (legacyExpired || (isLowSpaceFn() && Array.isArray(m.deletedFor) && m.deletedFor.length > 0)) {
          if (m.attachmentId && onRemoveBlob) onRemoveBlob(m.attachmentId);
          stmts.msgDeleteById.run(r.id);
        }
      }
    });
  }
}

// --- AUDIT LOGS (Append-only single-row insert + indexed query) ---
function appendAuditLog(entry) {
  stmts.auditInsert.run(
    entry.id || null,
    entry.timestamp || new Date().toISOString(),
    String(entry.actorEmail || '').toLowerCase(),
    String(entry.action || ''),
    enc(entry)
  );
  auditInsertCount++;
  if (auditInsertCount % 200 === 0) {
    try {
      const row = stmts.auditMaxSeq.get();
      if (row && row.m && row.m > MAX_AUDIT_ROWS) {
        stmts.auditTrimOlderThan.run(row.m - MAX_AUDIT_ROWS);
      }
    } catch (e) {}
  }
}

function queryAuditLogs(filters = {}) {
  const limit = Math.min(Number(filters.limit) || 250, 2000);
  const hasUser = Boolean(filters.userEmail);
  const hasAction = Boolean(filters.action);
  const hasSearch = Boolean(filters.search);

  // When searching free-text across all encrypted fields, fetch a wider window first
  const fetchLimit = hasSearch ? Math.min(Math.max(limit * 4, 1500), MAX_AUDIT_ROWS) : limit;

  let rows;
  if (hasUser && hasAction) {
    rows = stmts.auditByActorAndAction.all(`%${filters.userEmail.toLowerCase()}%`, `%${filters.action.toLowerCase()}%`, fetchLimit);
  } else if (hasUser) {
    rows = stmts.auditByActor.all(`%${filters.userEmail.toLowerCase()}%`, fetchLimit);
  } else if (hasAction) {
    rows = stmts.auditByAction.all(`%${filters.action.toLowerCase()}%`, fetchLimit);
  } else {
    rows = stmts.auditRecent.all(fetchLimit);
  }

  let logs = [];
  for (const r of rows) {
    const l = dec(r.data, null);
    if (l) logs.push(l);
  }

  if (hasSearch) {
    const s = filters.search.toLowerCase();
    logs = logs.filter(l =>
      (l.actorEmail || '').toLowerCase().includes(s) ||
      (l.actorName || '').toLowerCase().includes(s) ||
      (l.action || '').toLowerCase().includes(s) ||
      (l.details || '').toLowerCase().includes(s) ||
      (l.targetPath || '').toLowerCase().includes(s) ||
      (l.ip || '').toLowerCase().includes(s)
    );
  }

  return logs.slice(0, limit);
}

module.exports = {
  DB_PATH,
  initStore,
  getUsers,
  findUserById,
  findUserByEmail,
  upsertUser,
  removeUser,
  saveSessionRecord,
  getActiveSessionFast,
  getActiveSessionsForEmail,
  revokeSessionBySid,
  revokeSessionsMatching,
  getKv,
  setKv,
  getAllDevices,
  getDeviceById,
  upsertDevice,
  deleteDeviceById,
  getAllThreads,
  getThreadById,
  upsertThread,
  insertMessage,
  getMessagesByChat,
  getMessagesPendingDeliveryForUser,
  getUnreadCountsByUser,
  markMessagesReadInChat,
  markMessagesDeletedForUserInChat,
  markMessageIdsDeletedForUser,
  deleteThreadAndMessagesImmediately,
  deleteMessageIdsImmediately,
  findMessageByAttachmentId,
  purgeChatMessages,
  appendAuditLog,
  queryAuditLogs
};
