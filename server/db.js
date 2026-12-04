const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const security = require('./security');
const sqliteStore = require('./sqlite-store');
const envSync = require('./env-sync');

const activeOTPs = new Map();
let envBootSynced = false;

function buildDefaultAdmin() {
  const salt = bcrypt.genSaltSync(10);
  const initialName = process.env.INITIAL_ADMIN_NAME || 'System Administrator';
  const initialEmail = (process.env.INITIAL_ADMIN_EMAIL || 'admin@homeserver.local').toLowerCase();
  const initialPassword = process.env.INITIAL_ADMIN_PASSWORD || 'admin123';
  return {
    id: 'admin_1',
    name: initialName,
    email: initialEmail,
    passwordHash: bcrypt.hashSync(initialPassword, salt),
    role: 'admin',
    status: 'active',
    otpEnabled: false,
    canAccessShared: true,
    storageQuotaMB: 50000,
    createdAt: new Date().toISOString()
  };
}

function moveOrMergeDirectory(srcDir, dstDir) {
  if (!fs.existsSync(srcDir) || srcDir === dstDir) return;
  if (!fs.existsSync(dstDir)) {
    fs.mkdirSync(path.dirname(dstDir), { recursive: true });
    try {
      fs.renameSync(srcDir, dstDir);
      return;
    } catch (e) {}
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      moveOrMergeDirectory(s, d);
    } else if (!fs.existsSync(d)) {
      try { fs.renameSync(s, d); } catch (e) { fs.copyFileSync(s, d); fs.unlinkSync(s); }
    }
  }
  try { fs.rmSync(srcDir, { recursive: true, force: true }); } catch (e) {}
}

function migrateUserEmailReferences(oldEmail, newEmail) {
  const oldClean = String(oldEmail || '').trim().toLowerCase();
  const newClean = String(newEmail || '').trim().toLowerCase();
  if (!oldClean || !newClean || oldClean === newClean) return;

  const storageRoot = path.resolve(process.env.STORAGE_ROOT || path.join(__dirname, '..', 'storage'));
  moveOrMergeDirectory(path.join(storageRoot, 'users', oldClean), path.join(storageRoot, 'users', newClean));
  moveOrMergeDirectory(path.join(storageRoot, 'backups', oldClean), path.join(storageRoot, 'backups', newClean));

  const sharedMap = { ...(sqliteStore.getKv('shared_owners', {}) || {}) };
  let sharedChanged = false;
  for (const k of Object.keys(sharedMap)) {
    if (sharedMap[k] && String(sharedMap[k].ownerEmail || '').toLowerCase() === oldClean) {
      sharedMap[k] = { ...sharedMap[k], ownerEmail: newClean };
      sharedChanged = true;
    }
  }
  if (sharedChanged) sqliteStore.setKv('shared_owners', sharedMap);

  const secMap = { ...(sqliteStore.getKv('folder_security', {}) || {}) };
  const nextSecMap = {};
  let secChanged = false;
  for (const [key, entry] of Object.entries(secMap)) {
    let nextKey = key;
    const prefix = `private:${oldClean}:`;
    if (key.startsWith(prefix)) {
      nextKey = `private:${newClean}:${key.slice(prefix.length)}`;
      secChanged = true;
    }
    const nextEntry = entry ? { ...entry } : {};
    if (String(nextEntry.owner || '').toLowerCase() === oldClean) {
      nextEntry.owner = newClean;
      secChanged = true;
    }
    if (Array.isArray(nextEntry.allowedUsers) && nextEntry.allowedUsers.includes(oldClean)) {
      nextEntry.allowedUsers = Array.from(new Set(nextEntry.allowedUsers.map(u => u === oldClean ? newClean : u)));
      secChanged = true;
    }
    nextSecMap[nextKey] = nextEntry;
  }
  if (secChanged) sqliteStore.setKv('folder_security', nextSecMap);

  const backupsList = sqliteStore.getKv('backups_meta', []);
  if (Array.isArray(backupsList)) {
    let bChanged = false;
    const nextBackups = backupsList.map(b => {
      if (b && String(b.ownerEmail || '').toLowerCase() === oldClean) {
        bChanged = true;
        return { ...b, ownerEmail: newClean };
      }
      return b;
    });
    if (bChanged) sqliteStore.setKv('backups_meta', nextBackups);
  }

  for (const dev of sqliteStore.getAllDevices()) {
    let dChanged = false;
    const copy = { ...dev };
    if (String(copy.ownerEmail || '').toLowerCase() === oldClean) {
      copy.ownerEmail = newClean;
      dChanged = true;
    }
    if (Array.isArray(copy.allowedUsers) && copy.allowedUsers.some(x => String(x || '').toLowerCase() === oldClean)) {
      copy.allowedUsers = Array.from(new Set(copy.allowedUsers.map(x => String(x || '').toLowerCase() === oldClean ? newClean : x)));
      dChanged = true;
    }
    if (dChanged) sqliteStore.upsertDevice(copy);
  }

  const chatKeys = { ...(sqliteStore.getKv('chat_keys', {}) || {}) };
  if (chatKeys[oldClean]) {
    chatKeys[newClean] = chatKeys[oldClean];
    delete chatKeys[oldClean];
    sqliteStore.setKv('chat_keys', chatKeys);
  }

  for (const th of sqliteStore.getAllThreads()) {
    let tChanged = false;
    const copy = { ...th };
    if (String(copy.ownerEmail || '').toLowerCase() === oldClean) { copy.ownerEmail = newClean; tChanged = true; }
    if (String(copy.participantEmail || '').toLowerCase() === oldClean) { copy.participantEmail = newClean; tChanged = true; }
    if (Array.isArray(copy.participants) && copy.participants.includes(oldClean)) {
      copy.participants = Array.from(new Set(copy.participants.map(p => p === oldClean ? newClean : p)));
      tChanged = true;
    }
    if (Array.isArray(copy.admins) && copy.admins.includes(oldClean)) {
      copy.admins = Array.from(new Set(copy.admins.map(a => a === oldClean ? newClean : a)));
      tChanged = true;
    }
    if (copy.sealedKeys && copy.sealedKeys[oldClean]) {
      copy.sealedKeys = { ...copy.sealedKeys, [newClean]: copy.sealedKeys[oldClean] };
      delete copy.sealedKeys[oldClean];
      tChanged = true;
    }
    if (tChanged) sqliteStore.upsertThread(copy);
  }

  try {
    sqliteStore.revokeSessionsMatching(s => String(s.userEmail || '').toLowerCase() === oldClean);
  } catch (e) {}
}

function getEffectiveEnvAdminConfig() {
  const fileEnv = envSync.readEnvFileValues();
  const rawName = (fileEnv.INITIAL_ADMIN_NAME !== undefined ? fileEnv.INITIAL_ADMIN_NAME : process.env.INITIAL_ADMIN_NAME) || '';
  const rawEmail = (fileEnv.INITIAL_ADMIN_EMAIL !== undefined ? fileEnv.INITIAL_ADMIN_EMAIL : process.env.INITIAL_ADMIN_EMAIL) || '';
  const rawPassword = (fileEnv.INITIAL_ADMIN_PASSWORD !== undefined ? fileEnv.INITIAL_ADMIN_PASSWORD : process.env.INITIAL_ADMIN_PASSWORD) || '';
  return {
    name: String(rawName).trim(),
    email: String(rawEmail).trim().toLowerCase(),
    password: String(rawPassword)
  };
}

function saveEnvAdminSnapshot(cfg) {
  sqliteStore.setKv('env_admin_snapshot', {
    name: String(cfg?.name || ''),
    email: String(cfg?.email || '').toLowerCase(),
    passwordHash: cfg?.password ? crypto.createHash('sha256').update(String(cfg.password)).digest('hex') : ''
  });
}

function syncAdminRecordToEnv(adminUser, plainPassword = null) {
  if (!adminUser || adminUser.id !== 'admin_1') return;
  try {
    const updates = {
      INITIAL_ADMIN_NAME: adminUser.name,
      INITIAL_ADMIN_EMAIL: adminUser.email
    };
    if (plainPassword && String(plainPassword).trim().length >= 4) {
      updates.INITIAL_ADMIN_PASSWORD = String(plainPassword).trim();
    }
    envSync.updateEnvKeys(updates);
    const current = getEffectiveEnvAdminConfig();
    saveEnvAdminSnapshot({
      name: adminUser.name,
      email: adminUser.email,
      password: (plainPassword && String(plainPassword).trim()) ? String(plainPassword).trim() : current.password
    });
  } catch (e) {}
}

function syncAdminFromEnvOnBoot(force = false) {
  if (envBootSynced && !force) return;
  envBootSynced = true;
  try {
    const admin = sqliteStore.findUserById('admin_1');
    if (!admin) return;
    const cfg = getEffectiveEnvAdminConfig();
    const prevSnap = sqliteStore.getKv('env_admin_snapshot', null);
    const passDigest = cfg.password ? crypto.createHash('sha256').update(String(cfg.password)).digest('hex') : '';

    // Check if .env was changed since last known snapshot (or first run with .env values set)
    const envChanged = !prevSnap
      || (cfg.name && cfg.name !== prevSnap.name)
      || (cfg.email && cfg.email !== prevSnap.email)
      || (passDigest && passDigest !== prevSnap.passwordHash);

    if (!envChanged) return;

    let modified = false;
    let shouldRevoke = false;
    const oldEmail = String(admin.email || '').toLowerCase();

    if (cfg.name && cfg.name !== admin.name) {
      admin.name = cfg.name;
      modified = true;
    }
    if (cfg.email && cfg.email.includes('@') && cfg.email !== oldEmail) {
      const dup = sqliteStore.findUserByEmail(cfg.email);
      if (!dup || dup.id === admin.id) {
        admin.email = cfg.email;
        modified = true;
        shouldRevoke = true;
      }
    }
    if (cfg.password && cfg.password.trim().length >= 4) {
      const trimmedPass = cfg.password.trim();
      let matches = false;
      try { matches = bcrypt.compareSync(trimmedPass, admin.passwordHash); } catch (e) {}
      if (!matches) {
        admin.passwordHash = bcrypt.hashSync(trimmedPass, 10);
        modified = true;
        shouldRevoke = true;
      }
    }

    if (modified) {
      sqliteStore.upsertUser(admin);
      if (admin.email && admin.email !== oldEmail) {
        migrateUserEmailReferences(oldEmail, admin.email);
      }
      if (shouldRevoke) {
        try {
          sqliteStore.revokeSessionsMatching(s => s.userId === admin.id || String(s.userEmail || '').toLowerCase() === oldEmail);
        } catch (e) {}
      }
    }

    // Sync limits if SERVER_STORAGE_LIMIT_GB / SERVER_RAM_LIMIT_MB in .env changed since snapshot
    const fileEnv = envSync.readEnvFileValues();
    const envStorageGB = Number(fileEnv.SERVER_STORAGE_LIMIT_GB || process.env.SERVER_STORAGE_LIMIT_GB || 0);
    const envRamMB = Number(fileEnv.SERVER_RAM_LIMIT_MB || process.env.SERVER_RAM_LIMIT_MB || 0);
    const prevLim = sqliteStore.getKv('env_limits_snapshot', null);
    if (!prevLim || (envStorageGB >= 1 && envStorageGB !== prevLim.storageGB) || (envRamMB >= 128 && envRamMB !== prevLim.ramMB)) {
      const saved = { ...(sqliteStore.getKv('settings', {}) || {}) };
      if (envStorageGB >= 1) saved.serverStorageLimitGB = Math.round(envStorageGB);
      if (envRamMB >= 128) saved.serverRamLimitMB = Math.round(envRamMB);
      sqliteStore.setKv('settings', saved);
      sqliteStore.setKv('env_limits_snapshot', {
        storageGB: envStorageGB >= 1 ? Math.round(envStorageGB) : (saved.serverStorageLimitGB || 100),
        ramMB: envRamMB >= 128 ? Math.round(envRamMB) : (saved.serverRamLimitMB || 1024)
      });
    }

    saveEnvAdminSnapshot({
      name: admin.name,
      email: admin.email,
      password: cfg.password
    });
  } catch (e) {}
}

function initDb() {
  sqliteStore.initStore(buildDefaultAdmin);
  syncAdminFromEnvOnBoot();
}

function getUsers() {
  initDb();
  return sqliteStore.getUsers();
}

function findUserById(id) {
  initDb();
  return sqliteStore.findUserById(id);
}

// Strict Email-Only lookup (No username login)
function findUserByEmail(email) {
  initDb();
  return sqliteStore.findUserByEmail(email);
}

// Sanitized Directory (Returns ONLY Name, Email ID, and optional Avatar URL)
function getUserDirectory() {
  return getUsers()
    .filter(u => u.status !== 'suspended' && u.email)
    .map(u => {
      const em = u.email.toLowerCase();
      return {
        name: u.name || u.fullName || em.split('@')[0],
        email: em,
        avatarUrl: u.avatarFile ? `/api/avatar/${encodeURIComponent(em)}?v=${u.avatarUpdatedAt || 1}` : null
      };
    });
}

function updateUserAvatar(userId, avatarFile = null) {
  const user = findUserById(userId);
  if (!user) throw new Error('User not found');
  user.avatarFile = avatarFile || null;
  user.avatarUpdatedAt = avatarFile ? Date.now() : null;
  return sqliteStore.upsertUser(user);
}

function createUser({ name, email, password, role = 'user', storageQuotaMB = 5000, otpEnabled = false, canAccessShared = true }) {
  initDb();
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail.includes('@')) {
    throw new Error('Valid email address is required');
  }
  if (findUserByEmail(cleanEmail)) {
    throw new Error('Email already exists');
  }

  const salt = bcrypt.genSaltSync(10);
  const newUser = {
    id: 'user_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex'),
    name: name.trim(),
    email: cleanEmail,
    passwordHash: bcrypt.hashSync(password, salt),
    role: role === 'admin' ? 'admin' : 'user',
    status: 'active',
    otpEnabled: Boolean(otpEnabled),
    canAccessShared: canAccessShared !== undefined ? Boolean(canAccessShared) : true,
    storageQuotaMB: Number(storageQuotaMB) || 5000,
    createdAt: new Date().toISOString()
  };

  const saved = sqliteStore.upsertUser(newUser);
  logAudit({ action: 'USER_CREATED', details: `User created: ${saved.name} (${cleanEmail})`, targetPath: cleanEmail });
  return saved;
}

function updateUserRole(id, newRole) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  user.role = newRole;
  return sqliteStore.upsertUser(user);
}

function updateUserStatus(id, newStatus) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  user.status = newStatus;
  const saved = sqliteStore.upsertUser(user);
  if (newStatus === 'suspended' && saved.email) {
    revokeAllUserSessions(saved.email);
  }
  return saved;
}

function updateUserOtp(id, otpEnabled) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  user.otpEnabled = Boolean(otpEnabled);
  return sqliteStore.upsertUser(user);
}

function updateUserSharedAccess(id, canAccessShared) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  user.canAccessShared = Boolean(canAccessShared);
  return sqliteStore.upsertUser(user);
}

function updateUserQuota(id, storageQuotaMB) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  user.storageQuotaMB = Number(storageQuotaMB) || 5000;
  return sqliteStore.upsertUser(user);
}

function updateUserPassword(id, newPassword) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  const trimmed = String(newPassword || '').trim();
  user.passwordHash = bcrypt.hashSync(trimmed, 10);
  sqliteStore.upsertUser(user);
  if (user.id === 'admin_1') {
    syncAdminRecordToEnv(user, trimmed);
  }
  if (user.email) revokeAllUserSessions(user.email);
  return true;
}

function updateUserDetails(id, updates = {}) {
  const user = findUserById(id);
  if (!user) throw new Error('User not found');
  const oldEmail = String(user.email || '').toLowerCase();
  let emailChanged = false;
  let plainPasswordChanged = null;

  if (updates.name && updates.name.trim()) user.name = updates.name.trim();
  if (updates.email && updates.email.trim()) {
    const cleanEmail = updates.email.trim().toLowerCase();
    if (!cleanEmail.includes('@')) throw new Error('Valid email address required');
    const duplicate = findUserByEmail(cleanEmail);
    if (duplicate && duplicate.id !== id) throw new Error('Email address already in use by another user');
    if (cleanEmail !== oldEmail) {
      user.email = cleanEmail;
      emailChanged = true;
    }
  }
  if (updates.role && ['admin', 'user'].includes(updates.role)) {
    if (user.id === 'admin_1' && updates.role !== 'admin') {
      throw new Error('Root administrator role cannot be downgraded');
    }
    user.role = updates.role;
  }
  if (updates.status && ['active', 'suspended'].includes(updates.status)) {
    if (user.id === 'admin_1' && updates.status === 'suspended') {
      throw new Error('Root administrator cannot be suspended');
    }
    user.status = updates.status;
  }
  if (updates.storageQuotaMB !== undefined) {
    user.storageQuotaMB = Math.max(100, Number(updates.storageQuotaMB) || 5000);
  }
  if (updates.otpEnabled !== undefined) {
    user.otpEnabled = Boolean(updates.otpEnabled);
  }
  if (updates.canAccessShared !== undefined) {
    user.canAccessShared = Boolean(updates.canAccessShared);
  }
  if (updates.password && updates.password.trim().length >= 4) {
    plainPasswordChanged = updates.password.trim();
    user.passwordHash = bcrypt.hashSync(plainPasswordChanged, 10);
  }

  const saved = sqliteStore.upsertUser(user);
  if (emailChanged) {
    migrateUserEmailReferences(oldEmail, saved.email);
  }
  if (saved.id === 'admin_1') {
    syncAdminRecordToEnv(saved, plainPasswordChanged);
  }
  if (saved.status === 'suspended' && saved.email) {
    revokeAllUserSessions(saved.email);
  } else if (plainPasswordChanged && saved.email) {
    revokeAllUserSessions(saved.email);
  }
  return saved;
}

function deleteUser(id) {
  initDb();
  const existing = findUserById(id);
  if (!existing) throw new Error('User not found');
  if (existing.id === 'admin_1') throw new Error('Cannot delete root administrator');
  const deleted = sqliteStore.removeUser(id);
  if (deleted && deleted.email) revokeAllUserSessions(deleted.email);
  return deleted;
}

// --- SHARED FILE & FOLDER OWNERSHIP ---
function normalizeRelKey(relPath) {
  let clean = path.posix.normalize('/' + String(relPath || '/').replace(/\\/g, '/'));
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  return clean;
}

function getSharedOwnersMap() {
  initDb();
  const obj = sqliteStore.getKv('shared_owners', {});
  return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
}

function saveSharedOwnersMap(map) {
  sqliteStore.setKv('shared_owners', map);
}

function setSharedItemOwner(relPath, user) {
  if (!relPath || !user) return;
  const map = { ...getSharedOwnersMap() };
  const key = normalizeRelKey(relPath);
  if (key === '/') return;
  map[key] = {
    ownerId: user.id,
    ownerEmail: (user.email || '').toLowerCase(),
    ownerName: user.name || user.email,
    createdAt: new Date().toISOString()
  };
  saveSharedOwnersMap(map);
}

function getSharedItemOwner(relPath) {
  const map = getSharedOwnersMap();
  const key = normalizeRelKey(relPath);
  if (map[key]) return map[key];
  const parts = key.split('/').filter(Boolean);
  while (parts.length > 1) {
    parts.pop();
    const parentKey = '/' + parts.join('/');
    if (map[parentKey]) return map[parentKey];
  }
  return null;
}

function moveSharedItemOwner(oldRelPath, newRelPath) {
  const map = { ...getSharedOwnersMap() };
  const oldKey = normalizeRelKey(oldRelPath);
  const newKey = normalizeRelKey(newRelPath);
  let changed = false;
  for (const k of Object.keys(map)) {
    if (k === oldKey || k.startsWith(oldKey + '/')) {
      const updatedKey = newKey + k.slice(oldKey.length);
      map[updatedKey] = map[k];
      delete map[k];
      changed = true;
    }
  }
  if (changed) saveSharedOwnersMap(map);
}

function deleteSharedItemOwner(relPath) {
  const map = { ...getSharedOwnersMap() };
  const key = normalizeRelKey(relPath);
  let changed = false;
  for (const k of Object.keys(map)) {
    if (k === key || k.startsWith(key + '/')) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) saveSharedOwnersMap(map);
}

// --- FOLDER SECURITY ---
function getFolderSecurityData() {
  initDb();
  const obj = sqliteStore.getKv('folder_security', {});
  return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
}

function saveFolderSecurityData(data) {
  sqliteStore.setKv('folder_security', data);
}

function makeFolderKey(scope, pathStr, userEmail = '') {
  let clean = path.posix.normalize('/' + String(pathStr || '/').replace(/\\/g, '/'));
  if (clean.endsWith('/') && clean.length > 1) clean = clean.slice(0, -1);
  return `${scope}:${scope === 'private' ? userEmail.toLowerCase() : 'all'}:${clean}`;
}

function getFolderPolicy(scope, pathStr, userEmail = '') {
  const data = getFolderSecurityData();
  const key = makeFolderKey(scope, pathStr, userEmail);
  return data[key] || null;
}

function setFolderPassword(scope, pathStr, userEmail, password) {
  const data = { ...getFolderSecurityData() };
  const key = makeFolderKey(scope, pathStr, userEmail);
  const entry = data[key] ? { ...data[key] } : { owner: userEmail, allowedUsers: ['*'] };
  if (password && password.trim().length > 0) {
    entry.passwordHash = bcrypt.hashSync(password.trim(), 10);
    entry.hasPassword = true;
  } else {
    delete entry.passwordHash;
    entry.hasPassword = false;
  }
  data[key] = entry;
  saveFolderSecurityData(data);
  return { hasPassword: entry.hasPassword };
}

function verifyFolderPassword(scope, pathStr, userEmail, inputPassword) {
  const policy = getFolderPolicy(scope, pathStr, userEmail);
  if (!policy || !policy.passwordHash) return true;
  if (!inputPassword) return false;
  return bcrypt.compareSync(inputPassword.trim(), policy.passwordHash);
}

function setFolderSharing(scope, pathStr, userEmail, allowedUsers) {
  const data = { ...getFolderSecurityData() };
  const key = makeFolderKey(scope, pathStr, userEmail);
  const entry = data[key] ? { ...data[key] } : { owner: userEmail, hasPassword: false };
  entry.allowedUsers = Array.isArray(allowedUsers) ? allowedUsers.map(e => e.trim().toLowerCase()) : ['*'];
  entry.sharedAt = new Date().toISOString();
  data[key] = entry;
  saveFolderSecurityData(data);
  return entry;
}

function getFoldersSharedWithUser(userEmail) {
  const data = getFolderSecurityData();
  const target = userEmail.toLowerCase();
  const results = [];
  for (const [key, policy] of Object.entries(data)) {
    if (key.startsWith('private:')) {
      const parts = key.split(':');
      const owner = parts[1];
      const folderPath = parts.slice(2).join(':');
      if (owner !== target && (policy.allowedUsers?.includes('*') || policy.allowedUsers?.includes(target))) {
        const ownerObj = findUserByEmail(owner);
        results.push({
          owner,
          ownerName: ownerObj ? ownerObj.name : owner.split('@')[0],
          folderPath,
          folderName: path.basename(folderPath),
          hasPassword: Boolean(policy.hasPassword),
          sharedAt: policy.sharedAt
        });
      }
    }
  }
  return results;
}

// --- CONNECTED DEVICES (LIVE WEBSOCKET RPC) ---
const CONNECTED_TIMEOUT_MS = 90 * 1000;
let liveDeviceChecker = null;

function setDeviceLiveChecker(fn) {
  liveDeviceChecker = typeof fn === 'function' ? fn : null;
}

function computeDeviceConnected(dev) {
  if (!dev || !dev.id || dev.syncPaused) return false;
  if (liveDeviceChecker) return Boolean(liveDeviceChecker(dev.id));
  if (!dev.lastSeen) return false;
  const ageMs = Date.now() - new Date(dev.lastSeen).getTime();
  return ageMs >= 0 && ageMs <= CONNECTED_TIMEOUT_MS;
}

function withDeviceStatus(dev) {
  if (!dev) return null;
  const isConnected = computeDeviceConnected(dev);
  return { ...dev, connected: isConnected, status: isConnected ? 'connected' : 'not_connected' };
}

function getDevices() {
  initDb();
  return sqliteStore.getAllDevices();
}

function getDeviceById(deviceId) {
  initDb();
  return sqliteStore.getDeviceById(deviceId);
}

function markDeviceDisconnected(deviceId) {
  const dev = getDeviceById(deviceId);
  if (!dev) return null;
  dev.status = 'not_connected';
  dev.connected = false;
  dev.lastSeen = new Date().toISOString();
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

function sanitizeDeviceInfo(raw = {}, ip = '', ua = '') {
  if (!raw || typeof raw !== 'object') raw = {};
  const str = (v, max = 140) => (v === undefined || v === null) ? '' : String(v).trim().slice(0, max);
  const normIp = security.normalizeClientIp(ip || raw.ip || '');
  const detectedIpv4 = normIp && normIp.includes('.') ? normIp : str(raw.ipv4, 64);
  const detectedIpv6 = normIp && normIp.includes(':') ? normIp : str(raw.ipv6, 128);
  return {
    os: str(raw.os || raw.platform, 80),
    osVersion: str(raw.osVersion, 80),
    androidVersion: str(raw.androidVersion, 64),
    securityPatch: str(raw.securityPatch, 40),
    browser: str(raw.browser, 100),
    model: str(raw.model, 80),
    baseband: str(raw.baseband, 80),
    kernel: str(raw.kernel, 140),
    hostname: str(raw.hostname, 80),
    arch: str(raw.arch, 40),
    cpuCores: Number(raw.cpuCores) || 0,
    ramGB: Number(raw.ramGB) || 0,
    internalStorage: str(raw.internalStorage, 80),
    browserStorage: str(raw.browserStorage, 80),
    gpu: str(raw.gpu, 120),
    battery: str(raw.battery, 60),
    screen: str(raw.screen, 40),
    language: str(raw.language, 32),
    timezone: str(raw.timezone, 64),
    networkType: str(raw.networkType, 48),
    ipv4: detectedIpv4,
    ipv6: detectedIpv6,
    localIps: str(raw.localIps, 180),
    publicIp: str(raw.publicIp, 64),
    macAddress: str(raw.macAddress, 120),
    bluetoothAddress: str(raw.bluetoothAddress, 64),
    fingerprint: str(raw.fingerprint, 64),
    ip: normIp,
    userAgent: str(ua || raw.userAgent, 240)
  };
}

function registerOrUpdateDevice({ id, name, platform, ownerEmail, deviceInfo = {}, ip = '', userAgent = '', stats = {}, isCurrentDevice = true }) {
  initDb();
  let dev = id ? sqliteStore.getDeviceById(id) : null;
  const nowIso = new Date().toISOString();

  if (!dev) {
    const cleanInfo = isCurrentDevice
      ? sanitizeDeviceInfo(deviceInfo, ip, userAgent)
      : { pendingConnection: true };
    dev = {
      id: id || 'dev_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
      name: (name || (isCurrentDevice ? (cleanInfo.model || cleanInfo.hostname) : '') || 'Device').trim(),
      platform: platform || cleanInfo.os || 'Android',
      ownerEmail: ownerEmail.toLowerCase(),
      status: isCurrentDevice ? 'connected' : 'not_connected',
      connected: Boolean(isCurrentDevice),
      allowedUsers: [ownerEmail.toLowerCase()],
      deviceInfo: cleanInfo,
      linkedIp: isCurrentDevice ? cleanInfo.ip : '',
      linkedAt: nowIso,
      lastSeen: isCurrentDevice ? nowIso : '',
      registeredAt: nowIso,
      syncRevision: Date.now(),
      excludedSyncPaths: [],
      stats: stats || { totalFiles: 0, totalBytes: 0 }
    };
  } else {
    if (dev.ownerEmail.toLowerCase() !== ownerEmail.toLowerCase()) {
      throw new Error('Permission denied: Device belongs to another user');
    }
    const cleanInfo = sanitizeDeviceInfo(deviceInfo, ip, userAgent);
    dev.name = name || dev.name;
    dev.platform = platform || dev.platform;
    dev.status = 'connected';
    dev.connected = true;
    dev.lastSeen = nowIso;
    const prevInfo = { ...(dev.deviceInfo || {}) };
    if (prevInfo.pendingConnection) delete prevInfo.pendingConnection;
    dev.deviceInfo = { ...prevInfo, ...Object.fromEntries(Object.entries(cleanInfo).filter(([, v]) => v !== '' && v !== 0)) };
    if (stats) dev.stats = { ...(dev.stats || {}), ...stats };
  }
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

function bumpDeviceSyncRevision(deviceId) {
  const dev = getDeviceById(deviceId);
  if (!dev) return null;
  dev.syncRevision = Date.now();
  sqliteStore.upsertDevice(dev);
  return dev.syncRevision;
}

function addDeviceSyncExclusion(deviceId, relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return [];
  const dev = getDeviceById(deviceId);
  if (!dev) return [];
  const exclusions = Array.isArray(dev.excludedSyncPaths) ? [...dev.excludedSyncPaths] : [];
  if (!exclusions.includes(clean)) exclusions.push(clean);
  dev.excludedSyncPaths = exclusions;
  dev.syncRevision = Date.now();
  sqliteStore.upsertDevice(dev);
  return dev.excludedSyncPaths;
}

function clearDeviceSyncExclusions(deviceId, ownerEmail) {
  const dev = getDeviceById(deviceId);
  if (!dev || dev.ownerEmail.toLowerCase() !== String(ownerEmail || '').toLowerCase()) {
    throw new Error('Device not found or permission denied');
  }
  dev.excludedSyncPaths = [];
  dev.syncRevision = Date.now();
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

function updateDeviceHeartbeat(deviceId, { stats = {}, deviceInfo = null, ip = '', userAgent = '', requesterEmail = '' } = {}) {
  const dev = getDeviceById(deviceId);
  if (!dev) return null;
  if (requesterEmail && dev.ownerEmail.toLowerCase() !== requesterEmail.toLowerCase()) {
    throw new Error('Permission denied: Only device owner can send device heartbeat');
  }
  dev.status = 'connected';
  dev.connected = true;
  dev.lastSeen = new Date().toISOString();
  if (deviceInfo && typeof deviceInfo === 'object') {
    const cleanInfo = sanitizeDeviceInfo(deviceInfo, ip, userAgent);
    dev.deviceInfo = { ...(dev.deviceInfo || {}), ...Object.fromEntries(Object.entries(cleanInfo).filter(([, v]) => v !== '' && v !== 0)) };
  } else if (ip) {
    dev.deviceInfo = { ...(dev.deviceInfo || {}), ip: security.normalizeClientIp(ip) };
  }
  if (stats) dev.stats = { ...(dev.stats || {}), ...stats };
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

function removeDevice(deviceId, requesterEmail) {
  const dev = getDeviceById(deviceId);
  if (!dev) throw new Error('Device not found');
  const isOwner = dev.ownerEmail.toLowerCase() === (requesterEmail || '').toLowerCase();
  if (!isOwner) {
    throw new Error('Unauthorized: Only the device owner can dislink this device');
  }
  return sqliteStore.deleteDeviceById(deviceId);
}

function renameDevice(deviceId, newName, ownerEmail) {
  const cleanName = String(newName || '').trim().slice(0, 80);
  if (!cleanName) throw new Error('Device name cannot be empty');
  const dev = getDeviceById(deviceId);
  if (!dev || dev.ownerEmail.toLowerCase() !== String(ownerEmail || '').toLowerCase()) {
    throw new Error('Device not found or only device owner can rename it');
  }
  dev.name = cleanName;
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

function setDeviceSyncPaused(deviceId, paused, ownerEmail) {
  const dev = getDeviceById(deviceId);
  if (!dev || dev.ownerEmail.toLowerCase() !== String(ownerEmail || '').toLowerCase()) {
    throw new Error('Device not found or only device owner can pause/resume sync');
  }
  dev.syncPaused = Boolean(paused);
  if (dev.syncPaused) {
    dev.status = 'not_connected';
    dev.connected = false;
  }
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

function setDeviceAccess(deviceId, allowedUsers, ownerEmail) {
  const dev = getDeviceById(deviceId);
  if (!dev || dev.ownerEmail.toLowerCase() !== ownerEmail.toLowerCase()) {
    throw new Error('Device not found or only device owner can share access');
  }
  dev.allowedUsers = Array.isArray(allowedUsers)
    ? allowedUsers.map(e => String(e || '').trim().toLowerCase()).filter(e => e && e !== '*')
    : [];
  if (!dev.allowedUsers.includes(dev.ownerEmail.toLowerCase())) {
    dev.allowedUsers.push(dev.ownerEmail.toLowerCase());
  }
  dev.sharedAt = new Date().toISOString();
  sqliteStore.upsertDevice(dev);
  return withDeviceStatus(dev);
}

// STRICT PRIVACY: ONLY explicit owner or explicitly shared user emails (NO Admin bypass, NO wildcard '*')
function getAccessibleDevices(userEmail) {
  const devices = getDevices();
  const target = (userEmail || '').toLowerCase();
  if (!target) return [];
  return devices
    .filter(d => {
      const ownerMatch = d.ownerEmail && d.ownerEmail.toLowerCase() === target;
      const sharedList = Array.isArray(d.allowedUsers) ? d.allowedUsers.map(x => String(x || '').toLowerCase()) : [];
      return ownerMatch || sharedList.includes(target);
    })
    .map(withDeviceStatus);
}

// Devices tab ONLY lists devices owned by the user (shared devices appear ONLY in Shared Access)
function getOwnedDevicesForUser(userEmail) {
  const target = (userEmail || '').toLowerCase();
  if (!target) return [];
  return getDevices()
    .filter(d => d.ownerEmail && d.ownerEmail.toLowerCase() === target)
    .map(withDeviceStatus);
}

function getDevicesSharedWithUser(userEmail) {
  const target = (userEmail || '').toLowerCase();
  if (!target) return [];
  return getAccessibleDevices(target)
    .filter(d => {
      const sharedList = Array.isArray(d.allowedUsers) ? d.allowedUsers.map(x => String(x || '').toLowerCase()) : [];
      return d.ownerEmail.toLowerCase() !== target && sharedList.includes(target);
    })
    .map(d => {
      const ownerObj = findUserByEmail(d.ownerEmail);
      return {
        ...d,
        ownerName: ownerObj ? ownerObj.name : d.ownerEmail.split('@')[0]
      };
    });
}

// --- BACKUPS METADATA ---
function getBackupsMeta() {
  initDb();
  const list = sqliteStore.getKv('backups_meta', []);
  return Array.isArray(list) ? list : [];
}

function saveBackupsMeta(list) {
  sqliteStore.setKv('backups_meta', Array.isArray(list) ? list : []);
}

function recordBackupSession({ backupName, ownerEmail, deviceType, backupMode = 'folder', password, totalBytes, fileCount, pathOnDisk }) {
  const list = [...getBackupsMeta()];
  let existingIdx = list.findIndex(b => b.backupName === backupName && b.ownerEmail.toLowerCase() === ownerEmail.toLowerCase());
  const salt = bcrypt.genSaltSync(10);
  const passwordHash = password ? bcrypt.hashSync(password, salt) : null;

  let existing;
  if (existingIdx >= 0) {
    existing = { ...list[existingIdx] };
    existing.totalBytes += (totalBytes || 0);
    existing.fileCount += (fileCount || 0);
    existing.lastUpdated = new Date().toISOString();
    if (backupMode) existing.backupMode = backupMode;
    if (password) {
      existing.passwordHash = passwordHash;
      existing.hasPassword = true;
    }
    list[existingIdx] = existing;
  } else {
    existing = {
      id: 'bk_' + Date.now(),
      backupName,
      ownerEmail: ownerEmail.toLowerCase(),
      deviceType: deviceType || 'PC',
      backupMode: backupMode || 'folder',
      passwordHash,
      hasPassword: Boolean(password),
      totalBytes: totalBytes || 0,
      fileCount: fileCount || 0,
      pathOnDisk,
      createdAt: new Date().toISOString(),
      lastUpdated: new Date().toISOString()
    };
    list.push(existing);
  }
  saveBackupsMeta(list);
  return existing;
}

function deleteBackupMeta(backupName, ownerEmail) {
  const list = getBackupsMeta();
  const next = list.filter(b => !(b.backupName === backupName && b.ownerEmail.toLowerCase() === ownerEmail.toLowerCase()));
  saveBackupsMeta(next);
}

// --- SETTINGS & SERVER RESOURCE ALLOCATION ---
function getSettings() {
  initDb();
  const saved = sqliteStore.getKv('settings', {});
  return {
    brevoConfigured: Boolean(process.env.BREVO_API_KEY && process.env.BREVO_API_KEY.trim().length > 0),
    storageRoot: process.env.STORAGE_ROOT || './storage',
    serverStorageLimitGB: Number(saved.serverStorageLimitGB || process.env.SERVER_STORAGE_LIMIT_GB || 100),
    serverRamLimitMB: Number(saved.serverRamLimitMB || process.env.SERVER_RAM_LIMIT_MB || 1024)
  };
}

function updateServerLimits({ storageLimitGB, ramLimitMB }) {
  initDb();
  const saved = { ...(sqliteStore.getKv('settings', {}) || {}) };
  const envUpdates = {};
  if (storageLimitGB !== undefined && Number(storageLimitGB) >= 1) {
    saved.serverStorageLimitGB = Math.round(Number(storageLimitGB));
    envUpdates.SERVER_STORAGE_LIMIT_GB = saved.serverStorageLimitGB;
  }
  if (ramLimitMB !== undefined && Number(ramLimitMB) >= 128) {
    saved.serverRamLimitMB = Math.round(Number(ramLimitMB));
    envUpdates.SERVER_RAM_LIMIT_MB = saved.serverRamLimitMB;
  }
  sqliteStore.setKv('settings', saved);
  if (Object.keys(envUpdates).length > 0) {
    try { envSync.updateEnvKeys(envUpdates); } catch (e) {}
    sqliteStore.setKv('env_limits_snapshot', {
      storageGB: saved.serverStorageLimitGB || Number(process.env.SERVER_STORAGE_LIMIT_GB || 100),
      ramMB: saved.serverRamLimitMB || Number(process.env.SERVER_RAM_LIMIT_MB || 1024)
    });
  }
  return getSettings();
}

// --- MULTI-DEVICE STATEFUL SESSIONS (IN-MEMORY RAM CACHE + SQLITE WAL) ---
function parseDeviceSummary(ua = '') {
  const s = String(ua || '');
  let os = 'Unknown OS';
  if (/android/i.test(s)) os = 'Android';
  else if (/iphone|ipad|ios/i.test(s)) os = 'iOS';
  else if (/windows/i.test(s)) os = 'Windows';
  else if (/mac os x|macintosh/i.test(s)) os = 'macOS';
  else if (/linux/i.test(s)) os = 'Linux';

  let browser = 'Web Browser';
  if (/PrivateServerApp/i.test(s)) browser = 'Mobile WebView';
  else if (/edg\//i.test(s)) browser = 'Edge';
  else if (/chrome|crios/i.test(s)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(s)) browser = 'Firefox';
  else if (/safari/i.test(s)) browser = 'Safari';
  else if (/node/i.test(s)) browser = 'Sync Agent';

  return { os, browser, deviceLabel: `${browser} on ${os}` };
}

function createSession({ userId, userEmail, ip = '', userAgent = '', deviceLabel = '' }) {
  initDb();
  const cleanEmail = (userEmail || '').toLowerCase();
  const parsed = parseDeviceSummary(userAgent);
  const sid = 'sess_' + crypto.randomBytes(16).toString('hex');
  const nowIso = new Date().toISOString();
  const session = {
    sid,
    userId,
    userEmail: cleanEmail,
    deviceLabel: deviceLabel || parsed.deviceLabel,
    browser: parsed.browser,
    os: parsed.os,
    ip: security.normalizeClientIp(ip),
    createdAt: nowIso,
    lastActiveAt: nowIso,
    revoked: false
  };

  // Cap per-user active sessions to 50 oldest-first so 100+ users never evict each other
  const userSessions = sqliteStore.getActiveSessionsForEmail(cleanEmail);
  if (userSessions.length >= 50) {
    const excessSids = new Set(userSessions.slice(49).map(s => s.sid));
    sqliteStore.revokeSessionsMatching(s => excessSids.has(s.sid));
  }

  return sqliteStore.saveSessionRecord(session);
}

function validateSession(sid, userId) {
  if (!sid) return null;
  initDb();
  return sqliteStore.getActiveSessionFast(sid, userId);
}

function getUserSessions(userEmail) {
  initDb();
  return sqliteStore.getActiveSessionsForEmail(userEmail);
}

function revokeSession(sid, userEmail) {
  initDb();
  return sqliteStore.revokeSessionBySid(sid, userEmail);
}

function revokeOtherSessions(keepSid, userEmail) {
  initDb();
  const target = (userEmail || '').toLowerCase();
  return sqliteStore.revokeSessionsMatching(s => s.userEmail === target && s.sid !== keepSid);
}

function revokeAllUserSessions(userEmail) {
  initDb();
  const target = (userEmail || '').toLowerCase();
  return sqliteStore.revokeSessionsMatching(s => s.userEmail === target);
}

// --- COMPREHENSIVE AUDIT LOGS (SQLITE WAL INDEXED APPEND) ---
function logAudit(arg1, arg2, arg3) {
  try {
    initDb();
    let entry;
    if (typeof arg1 === 'object' && arg1 !== null) {
      entry = {
        id: 'log_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        timestamp: new Date().toISOString(),
        actorId: arg1.actorId || 'system',
        actorName: arg1.actorName || 'System',
        actorEmail: arg1.actorEmail || 'system@homeserver.local',
        actorRole: arg1.actorRole || 'system',
        action: arg1.action || 'EVENT',
        scope: arg1.scope || '',
        targetPath: arg1.targetPath || '',
        details: arg1.details || '',
        ip: security.normalizeClientIp(arg1.ip || 'internal'),
        userAgent: (arg1.userAgent || '').slice(0, 120),
        status: arg1.status || 'SUCCESS'
      };
    } else {
      entry = {
        id: 'log_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        timestamp: new Date().toISOString(),
        actorId: 'system',
        actorName: 'System',
        actorEmail: 'system',
        actorRole: 'system',
        action: arg1 || 'EVENT',
        scope: '',
        targetPath: '',
        details: arg2 || '',
        ip: security.normalizeClientIp(arg3 || 'internal'),
        userAgent: '',
        status: 'SUCCESS'
      };
    }
    sqliteStore.appendAuditLog(entry);
  } catch (err) {}
}

function getAuditLogs(filters = {}) {
  initDb();
  return sqliteStore.queryAuditLogs(filters);
}

// --- OTP ---
function generateOTP(email, userId) {
  const code = require('crypto').randomInt(100000, 1000000).toString(); // [SECURITY] CSPRNG instead of Math.random
  activeOTPs.set(email.toLowerCase(), { code, expiresAt: Date.now() + 10 * 60 * 1000, userId });
  return code;
}

function verifyOTP(email, inputCode) {
  const rec = activeOTPs.get(email.toLowerCase());
  if (!rec) return { valid: false, error: 'OTP not found or expired' };
  if (Date.now() > rec.expiresAt) {
    activeOTPs.delete(email.toLowerCase());
    return { valid: false, error: 'OTP expired' };
  }
  const cleanCode = String(inputCode || '').trim();
  if (rec.code !== cleanCode) {
    return { valid: false, error: 'Invalid verification code' };
  }
  activeOTPs.delete(email.toLowerCase());
  return { valid: true, userId: rec.userId };
}

// --- END-TO-END ENCRYPTED CHAT & PERSONAL NOTES (6-MONTH RETENTION + LOW-SPACE OVERWRITE) ---
const CHAT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000; // 6 months

function getChatKeyBundlesMap() {
  initDb();
  const obj = sqliteStore.getKv('chat_keys', {});
  return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
}

function saveUserChatKeyBundle(email, bundle) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) throw new Error('Email required');
  const map = { ...getChatKeyBundlesMap() };
  map[cleanEmail] = {
    publicKey: String(bundle.publicKey || ''),
    encryptedPrivateKey: String(bundle.encryptedPrivateKey || ''),
    keyNonce: String(bundle.keyNonce || ''),
    salt: String(bundle.salt || ''),
    updatedAt: new Date().toISOString()
  };
  sqliteStore.setKv('chat_keys', map);
  return map[cleanEmail];
}

function getUserChatKeyBundle(email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  return getChatKeyBundlesMap()[cleanEmail] || null;
}

function getDirectoryWithChatKeys(excludeEmail = '') {
  const keys = getChatKeyBundlesMap();
  const skip = String(excludeEmail || '').trim().toLowerCase();
  return getUsers()
    .filter(u => u.status !== 'suspended' && u.email && u.email.toLowerCase() !== skip)
    .map(u => {
      const em = u.email.toLowerCase();
      return {
        name: u.name || u.fullName || em.split('@')[0],
        email: em,
        avatarUrl: u.avatarFile ? `/api/avatar/${encodeURIComponent(em)}?v=${u.avatarUpdatedAt || 1}` : null,
        chatPublicKey: keys[em]?.publicKey || null
      };
    });
}

function getChatThreadsRaw() {
  initDb();
  return sqliteStore.getAllThreads();
}

function createOrGetChatThread({ type = 'self', title = '', ownerEmail, participantEmail = '', memberEmails = [], sealedKeys = {} }) {
  initDb();
  const cleanOwner = String(ownerEmail || '').trim().toLowerCase();
  const cleanParticipant = String(participantEmail || '').trim().toLowerCase();
  const threads = getChatThreadsRaw();

  if (type === 'direct') {
    if (!cleanParticipant || cleanParticipant === cleanOwner) {
      throw new Error('Choose a valid registered user for direct chat');
    }
    const existing = threads.find(t =>
      t.type === 'direct' &&
      ((t.ownerEmail === cleanOwner && t.participantEmail === cleanParticipant) ||
       (t.ownerEmail === cleanParticipant && t.participantEmail === cleanOwner))
    );
    if (existing) {
      if (Array.isArray(existing.deletedFor) && existing.deletedFor.includes(cleanOwner)) {
        existing.deletedFor = existing.deletedFor.filter(e => e !== cleanOwner);
        sqliteStore.upsertThread(existing);
      }
      return existing;
    }
  }

  let normalizedType = 'self';
  let participants = [cleanOwner];
  if (type === 'direct') {
    normalizedType = 'direct';
    participants = [cleanOwner, cleanParticipant];
  } else if (type === 'group') {
    normalizedType = 'group';
    const set = new Set([cleanOwner]);
    (Array.isArray(memberEmails) ? memberEmails : []).forEach(e => {
      const ce = String(e || '').trim().toLowerCase();
      if (ce && ce.includes('@')) set.add(ce);
    });
    if (set.size < 2) throw new Error('Select at least 1 other user to create a group');
    participants = Array.from(set);
  }

  const nowIso = new Date().toISOString();
  const idPrefix = normalizedType === 'self' ? 'self_' : (normalizedType === 'group' ? 'grp_' : 'dm_');
  const thread = {
    id: idPrefix + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
    type: normalizedType,
    title: String(title || (normalizedType === 'self' ? 'Personal Chat' : (normalizedType === 'group' ? 'Encrypted Group' : 'Encrypted Chat'))).trim().slice(0, 80),
    ownerEmail: cleanOwner,
    participantEmail: normalizedType === 'direct' ? cleanParticipant : cleanOwner,
    participants,
    admins: normalizedType === 'group' ? [cleanOwner] : [],
    description: normalizedType === 'group' ? '' : undefined,
    settings: normalizedType === 'group' ? { editInfo: 'all', sendMessages: 'all', addMembers: 'all' } : undefined,
    sealedKeys: (sealedKeys && typeof sealedKeys === 'object') ? sealedKeys : {},
    deletedFor: [],
    createdAt: nowIso,
    updatedAt: nowIso
  };
  return sqliteStore.upsertThread(thread);
}

function getChatThreadByIdForUser(chatId, userEmail) {
  initDb();
  const target = String(userEmail || '').trim().toLowerCase();
  const thread = sqliteStore.getThreadById(chatId);
  if (!thread) return null;
  if (!Array.isArray(thread.participants) || !thread.participants.includes(target)) return null;
  return thread;
}

function rekeyThreadSealedKeys(chatId, requesterEmail, sealedKeys = {}) {
  const target = String(requesterEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, target);
  if (!thread) {
    throw new Error('Chat thread not found or access denied');
  }
  if (!sealedKeys || typeof sealedKeys !== 'object' || Object.keys(sealedKeys).length === 0) {
    throw new Error('Valid sealed keys required');
  }
  thread.sealedKeys = { ...(thread.sealedKeys || {}), ...sealedKeys };
  thread.updatedAt = new Date().toISOString();
  return sqliteStore.upsertThread(thread);
}

function ensureGroupAdmins(thread) {
  if (!Array.isArray(thread.admins) || thread.admins.length === 0) {
    thread.admins = [thread.ownerEmail];
  } else {
    thread.admins = [...thread.admins];
  }
  if (!thread.settings || typeof thread.settings !== 'object') {
    thread.settings = { editInfo: 'all', sendMessages: 'all', addMembers: 'all' };
  } else {
    thread.settings = { ...thread.settings };
  }
  return thread.admins;
}

function updateGroupSettings(chatId, actorEmail, { title, description, settings } = {}) {
  const actor = String(actorEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, actor);
  if (!thread || thread.type !== 'group') throw new Error('Group not found or access denied');
  const admins = ensureGroupAdmins(thread);
  const isAdmin = admins.includes(actor);
  if (thread.settings.editInfo === 'admins' && !isAdmin) {
    throw new Error('Only group admins can edit group info');
  }
  if (typeof title === 'string' && title.trim()) {
    thread.title = title.trim().slice(0, 80);
  }
  if (typeof description === 'string') {
    thread.description = description.trim().slice(0, 300);
  }
  if (settings && typeof settings === 'object') {
    if (!isAdmin) throw new Error('Only group admins can change group permissions');
    if (['all', 'admins'].includes(settings.editInfo)) thread.settings.editInfo = settings.editInfo;
    if (['all', 'admins'].includes(settings.sendMessages)) thread.settings.sendMessages = settings.sendMessages;
    if (['all', 'admins'].includes(settings.addMembers)) thread.settings.addMembers = settings.addMembers;
  }
  thread.updatedAt = new Date().toISOString();
  return sqliteStore.upsertThread(thread);
}

function updateGroupAvatar(chatId, actorEmail, avatarFile) {
  const actor = String(actorEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, actor);
  if (!thread || thread.type !== 'group') throw new Error('Group not found or access denied');
  const admins = ensureGroupAdmins(thread);
  const isAdmin = admins.includes(actor);
  if (thread.settings.editInfo === 'admins' && !isAdmin) {
    throw new Error('Only group admins can update group photo');
  }
  if (avatarFile) {
    thread.avatarFile = avatarFile;
    thread.avatarUpdatedAt = Date.now();
  } else {
    delete thread.avatarFile;
    delete thread.avatarUpdatedAt;
  }
  thread.updatedAt = new Date().toISOString();
  const saved = sqliteStore.upsertThread(thread);
  return {
    ...saved,
    avatarUrl: saved.avatarFile ? `/api/chat/threads/${encodeURIComponent(saved.id)}/avatar?v=${saved.avatarUpdatedAt || 1}` : null
  };
}

function toggleGroupAdmin(chatId, actorEmail, targetEmail, makeAdmin) {
  const actor = String(actorEmail || '').trim().toLowerCase();
  const target = String(targetEmail || '').trim().toLowerCase();
  initDb();
  const thread = sqliteStore.getThreadById(chatId);
  if (!thread || thread.type !== 'group') throw new Error('Group not found');
  const admins = ensureGroupAdmins(thread);
  if (!admins.includes(actor)) throw new Error('Only group admins can manage admin roles');
  if (!thread.participants.includes(target)) throw new Error('User is not a member of this group');
  if (makeAdmin) {
    if (!admins.includes(target)) admins.push(target);
  } else {
    if (target === thread.ownerEmail) throw new Error('Group creator cannot be dismissed as admin');
    thread.admins = admins.filter(a => a !== target);
  }
  thread.updatedAt = new Date().toISOString();
  return sqliteStore.upsertThread(thread);
}

function addGroupMembers(chatId, actorEmail, memberEmails = [], sealedKeys = {}) {
  const actor = String(actorEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, actor);
  if (!thread || thread.type !== 'group') throw new Error('Group not found');
  const admins = ensureGroupAdmins(thread);
  if (thread.settings.addMembers === 'admins' && !admins.includes(actor)) {
    throw new Error('Only group admins can add members');
  }
  thread.participants = [...(thread.participants || [])];
  for (const em of (Array.isArray(memberEmails) ? memberEmails : [])) {
    const clean = String(em || '').trim().toLowerCase();
    if (clean && !thread.participants.includes(clean)) {
      thread.participants.push(clean);
    }
  }
  if (sealedKeys && typeof sealedKeys === 'object') {
    thread.sealedKeys = { ...(thread.sealedKeys || {}), ...sealedKeys };
  }
  thread.deletedFor = (thread.deletedFor || []).filter(e => !thread.participants.includes(e));
  thread.updatedAt = new Date().toISOString();
  return sqliteStore.upsertThread(thread);
}

function removeOrLeaveGroupMember(chatId, actorEmail, targetEmail) {
  const actor = String(actorEmail || '').trim().toLowerCase();
  const target = String(targetEmail || actor).trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, actor);
  if (!thread || thread.type !== 'group') throw new Error('Group not found');
  const admins = ensureGroupAdmins(thread);
  if (actor !== target && !admins.includes(actor)) {
    throw new Error('Only group admins can remove another member');
  }
  thread.participants = thread.participants.filter(p => p !== target);
  thread.admins = admins.filter(a => a !== target);
  if (thread.admins.length === 0 && thread.participants.length > 0) {
    thread.admins = [thread.participants[0]];
  }
  thread.updatedAt = new Date().toISOString();
  return sqliteStore.upsertThread(thread);
}

function getUserChatThreads(userEmail) {
  const target = String(userEmail || '').trim().toLowerCase();
  const meObj = findUserByEmail(target);
  const myAvatarUrl = meObj?.avatarFile ? `/api/avatar/${encodeURIComponent(target)}?v=${meObj.avatarUpdatedAt || 1}` : null;
  const unreadByChat = sqliteStore.getUnreadCountsByUser(target, Date.now());
  return getChatThreadsRaw()
    .filter(t => Array.isArray(t.participants) && t.participants.includes(target) && !(t.deletedFor || []).includes(target))
    .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime())
    .map(t => {
      let displayName = t.title;
      let peerEmail = target;
      let avatarUrl = t.type === 'self' ? myAvatarUrl : null;
      if (t.type === 'direct') {
        peerEmail = t.participants.find(p => p !== target) || target;
        const peerObj = findUserByEmail(peerEmail);
        displayName = peerObj ? (peerObj.name || peerEmail) : peerEmail;
        avatarUrl = peerObj?.avatarFile ? `/api/avatar/${encodeURIComponent(peerEmail)}?v=${peerObj.avatarUpdatedAt || 1}` : null;
      } else if (t.type === 'group') {
        avatarUrl = t.avatarFile ? `/api/chat/threads/${encodeURIComponent(t.id)}/avatar?v=${t.avatarUpdatedAt || 1}` : null;
      }
      return {
        ...t,
        displayName,
        peerEmail,
        avatarUrl,
        unreadCount: t.type === 'self' ? 0 : Number(unreadByChat[t.id] || 0)
      };
    });
}

function markChatThreadDeletedForUser(chatId, userEmail, blobsDir = '') {
  const target = String(userEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, target);
  if (!thread) return null;
  const resolvedBlobs = blobsDir || path.join(path.resolve(process.env.STORAGE_ROOT || path.join(__dirname, '..', 'storage')), 'chat_blobs');
  return sqliteStore.deleteThreadAndMessagesImmediately(chatId, (blobId) => overwriteAndRemoveBlob(resolvedBlobs, blobId));
}

function computeMessageDeliveryStatus(msg, thread) {
  if (!thread || thread.type === 'self') return 'read';
  const peers = (thread.participants || []).filter(p => p !== msg.senderEmail);
  if (peers.length === 0) return 'read';
  if (Array.isArray(msg.readBy) && peers.every(p => msg.readBy.includes(p))) return 'read';
  if (Array.isArray(msg.deliveredTo) && peers.every(p => msg.deliveredTo.includes(p))) return 'delivered';
  return 'sent';
}

function appendChatMessage({ chatId, senderEmail, nonce, ciphertext, attachmentId = null, attachmentSize = 0, onlinePeers = [] }) {
  const sender = String(senderEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, sender);
  if (!thread) throw new Error('Chat access denied');
  if (thread.type === 'group' && thread.settings?.sendMessages === 'admins') {
    const admins = Array.isArray(thread.admins) && thread.admins.length > 0 ? thread.admins : [thread.ownerEmail];
    if (!admins.includes(sender)) {
      throw new Error('Only group admins can send messages in this group');
    }
  }

  thread.deletedFor = [];
  thread.updatedAt = new Date().toISOString();
  sqliteStore.upsertThread(thread);

  const now = Date.now();
  const isSelf = thread.type === 'self';
  const onlineDelivered = Array.isArray(onlinePeers)
    ? onlinePeers
        .map(p => String(p || '').trim().toLowerCase())
        .filter(p => p && p !== sender && thread.participants.includes(p))
    : [];
  const msg = {
    id: 'msg_' + now + '_' + crypto.randomBytes(4).toString('hex'),
    chatId,
    senderEmail: sender,
    nonce: String(nonce || ''),
    ciphertext: String(ciphertext || ''),
    attachmentId: attachmentId || null,
    attachmentSize: Number(attachmentSize) || 0,
    deliveredTo: isSelf ? [sender] : Array.from(new Set(onlineDelivered)),
    readBy: isSelf ? [sender] : [],
    deletedFor: [],
    createdAt: new Date(now).toISOString(),
    expiresAt: now + CHAT_RETENTION_MS
  };
  sqliteStore.insertMessage(msg, thread);
  return {
    msg: { ...msg, deliveryStatus: computeMessageDeliveryStatus(msg, thread) },
    participants: thread.participants
  };
}

function markMessagesDeliveredForUser(userEmail) {
  initDb();
  const target = String(userEmail || '').trim().toLowerCase();
  const threads = getChatThreadsRaw().filter(t => Array.isArray(t.participants) && t.participants.includes(target));
  const threadMap = new Map(threads.map(t => [t.id, t]));
  return sqliteStore.getMessagesPendingDeliveryForUser(target, threadMap);
}

function markChatThreadReadByUser(chatId, userEmail) {
  const target = String(userEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, target);
  if (!thread) return [];
  return sqliteStore.markMessagesReadInChat(chatId, target, thread);
}

function getChatMessagesForUser(chatId, userEmail) {
  const target = String(userEmail || '').trim().toLowerCase();
  const thread = getChatThreadByIdForUser(chatId, target);
  if (!thread) throw new Error('Chat not found or access denied');
  const now = Date.now();
  return sqliteStore.getMessagesByChat(chatId, now)
    .filter(m => !(m.deletedFor || []).includes(target))
    .map(m => ({ ...m, deliveryStatus: computeMessageDeliveryStatus(m, thread) }));
}

function markChatMessageDeletedForUser(msgId, userEmail, blobsDir = '') {
  return markChatMessagesBulkDeletedForUser([msgId], userEmail, blobsDir).deleted.length > 0;
}

function markChatMessagesBulkDeletedForUser(msgIds, userEmail, blobsDir = '') {
  initDb();
  const target = String(userEmail || '').trim().toLowerCase();
  const idList = Array.from(new Set(Array.isArray(msgIds) ? msgIds : []));
  if (idList.length === 0) return { count: 0, deleted: [] };
  const resolvedBlobs = blobsDir || path.join(path.resolve(process.env.STORAGE_ROOT || path.join(__dirname, '..', 'storage')), 'chat_blobs');
  const deleted = sqliteStore.deleteMessageIdsImmediately(idList, target, getChatThreadByIdForUser, (blobId) => overwriteAndRemoveBlob(resolvedBlobs, blobId));
  return { count: deleted.length, deleted };
}

function getChatAttachmentRecordForUser(blobId, userEmail) {
  initDb();
  const target = String(userEmail || '').trim().toLowerCase();
  const msg = sqliteStore.findMessageByAttachmentId(blobId);
  if (!msg) return null;
  if ((msg.deletedFor || []).includes(target)) return null;
  const thread = getChatThreadByIdForUser(msg.chatId, target);
  if (!thread) return null;
  return msg;
}

function overwriteAndRemoveBlob(blobsDir, blobId) {
  if (!blobId || !blobsDir) return;
  const filePath = path.join(blobsDir, path.basename(blobId) + '.e2ee');
  try {
    if (!fs.existsSync(filePath)) return;
    const size = fs.statSync(filePath).size;
    if (size > 0 && size <= 16 * 1024 * 1024) {
      fs.writeFileSync(filePath, crypto.randomBytes(size));
    }
    fs.unlinkSync(filePath);
  } catch (e) {}
}

function purgeExpiredOrLowSpaceChatData(blobsDir, isLowSpaceFn) {
  try {
    initDb();
    sqliteStore.purgeChatMessages({
      nowMs: Date.now(),
      retentionMs: CHAT_RETENTION_MS,
      isLowSpaceFn,
      onRemoveBlob: (blobId) => overwriteAndRemoveBlob(blobsDir, blobId)
    });
  } catch (e) {}
}

module.exports = {
  initDb,
  syncAdminFromEnvOnBoot,
  migrateUserEmailReferences,
  getUsers,
  getUserDirectory,
  updateUserAvatar,
  findUserById,
  findUserByEmail,
  createUser,
  updateUserRole,
  updateUserStatus,
  updateUserOtp,
  updateUserSharedAccess,
  updateUserQuota,
  updateUserPassword,
  updateUserDetails,
  deleteUser,
  setSharedItemOwner,
  getSharedItemOwner,
  moveSharedItemOwner,
  deleteSharedItemOwner,
  getFolderPolicy,
  setFolderPassword,
  verifyFolderPassword,
  setFolderSharing,
  getFoldersSharedWithUser,
  getDevices,
  getDeviceById,
  setDeviceLiveChecker,
  markDeviceDisconnected,
  registerOrUpdateDevice,
  bumpDeviceSyncRevision,
  addDeviceSyncExclusion,
  clearDeviceSyncExclusions,
  updateDeviceHeartbeat,
  removeDevice,
  renameDevice,
  setDeviceSyncPaused,
  setDeviceAccess,
  getAccessibleDevices,
  getOwnedDevicesForUser,
  getDevicesSharedWithUser,
  recordBackupSession,
  deleteBackupMeta,
  getBackupsMeta,
  getSettings,
  updateServerLimits,
  createSession,
  validateSession,
  getUserSessions,
  revokeSession,
  revokeOtherSessions,
  revokeAllUserSessions,
  saveUserChatKeyBundle,
  getUserChatKeyBundle,
  getDirectoryWithChatKeys,
  createOrGetChatThread,
  getUserChatThreads,
  getChatThreadByIdForUser,
  rekeyThreadSealedKeys,
  updateGroupSettings,
  updateGroupAvatar,
  toggleGroupAdmin,
  addGroupMembers,
  removeOrLeaveGroupMember,
  markChatThreadDeletedForUser,
  appendChatMessage,
  markMessagesDeliveredForUser,
  markChatThreadReadByUser,
  getChatMessagesForUser,
  markChatMessageDeletedForUser,
  markChatMessagesBulkDeletedForUser,
  getChatAttachmentRecordForUser,
  purgeExpiredOrLowSpaceChatData,
  logAudit,
  getAuditLogs,
  generateOTP,
  verifyOTP
};
