// ===================================================
// Private Server - Controller (Smoked Obsidian & Jade)
// ===================================================

const state = {
  token: localStorage.getItem('private_server_token') || localStorage.getItem('homecloud_token') || null,
  user: null,
  currentScope: 'shared', // 'shared' | 'private' | 'shared_with_me' | 'backups' | 'devices' | 'admin'
  currentPath: '/',
  viewMode: localStorage.getItem('private_server_view') || localStorage.getItem('homecloud_view') || 'grid',
  files: [],
  searchQuery: '',
  unlockedFolders: new Set(),
  pendingUnlock: null,
  selectedBackupFiles: [],
  androidBackupStats: null,
  backupsList: [],
  measuredBps: null,
  activeDeviceId: null,
  activeDevice: null,
  deviceCurrentPath: '/',
  deviceFiles: [],
  deviceSearchQuery: '',
  sharedWithMeFolder: null,
  pendingOtpEmail: null,
  activeContextMenu: null,
  deviceEventSource: null,
  directoryUsers: [],
  adminTelemetryTimer: null,
  deviceHeartbeatTimer: null,
  chatKeyBundle: null,
  chatKeyPair: null,
  chatDirectory: [],
  chatThreads: [],
  activeChatThread: null,
  chatBlobCache: new Map(),
  chatPendingFiles: [],
  chatDrafts: new Map(),
  chatPendingMap: new Map(),
  chatSelectedIds: new Set(),
  chatSelectionMode: false,
  sharedBackCount: 0,
  sharedBackTimer: null,
  pendingTransfer: null,
  activeUploadXhr: null,
  browserLiveSockets: new Map(),
  browserLiveMounts: new Map(),
  isHandlingPopState: false
};

function autoResizeChatInput(el) {
  if (!el) return;
  el.style.height = 'auto';
  const maxH = 118; // ~5 lines max, then internal scroll
  const nextH = Math.min(el.scrollHeight || 38, maxH);
  el.style.height = Math.max(38, nextH) + 'px';
  el.style.overflowY = (el.scrollHeight > maxH) ? 'auto' : 'hidden';
}

document.addEventListener('DOMContentLoaded', () => {
  initLucide();
  checkAuth();

  const chatInp = document.getElementById('chatMessageInput');
  if (chatInp) {
    chatInp.addEventListener('input', () => {
      autoResizeChatInput(chatInp);
      if (state.activeChatThread?.id) {
        state.chatDrafts.set(state.activeChatThread.id, chatInp.value);
      }
    });
    chatInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 768) {
        e.preventDefault();
        const form = chatInp.closest('form');
        if (form) form.requestSubmit();
      }
    });
  }

  // Hide mobile bottom navigation cleanly whenever soft keyboard is open
  let baseViewportH = window.innerHeight;
  const syncKeyboardState = () => {
    if (window.innerWidth > 768) {
      document.body.classList.remove('keyboard-open');
      return;
    }
    const curH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const focusedInput = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
    const heightShrank = (baseViewportH - curH) > 110;
    document.body.classList.toggle('keyboard-open', Boolean(focusedInput || heightShrank));
  };
  document.addEventListener('focusin', (e) => {
    if (['INPUT', 'TEXTAREA'].includes(e.target?.tagName)) {
      if (window.innerWidth <= 768) document.body.classList.add('keyboard-open');
    }
  });
  document.addEventListener('focusout', () => setTimeout(syncKeyboardState, 120));
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncKeyboardState);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.currentScope === 'chat' && state.activeChatThread?.id) {
      markActiveChatThreadRead(state.activeChatThread.id);
    }
  });

  // Close context popover and upload dropdown on outside click
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#contextMenuPopover') && !e.target.closest('.file-card-menu-btn') && !e.target.closest('.media-tile-menu-btn')) {
      closeContextMenu();
    }
    if (!e.target.closest('#uploadDropdownMenu') && !e.target.closest('#btnUploadFiles')) {
      const uploadMenu = document.getElementById('uploadDropdownMenu');
      if (uploadMenu) uploadMenu.style.display = 'none';
    }
    if (!e.target.closest('#mobileUploadDropdownMenu') && !e.target.closest('#btnMobileUpload')) {
      const mobileUploadMenu = document.getElementById('mobileUploadDropdownMenu');
      if (mobileUploadMenu) mobileUploadMenu.style.display = 'none';
    }
  });
});

function initLucide() {
  if (window.lucide) window.lucide.createIcons();
}

// --- AUTHENTICATION ---
async function checkAuth() {
  if (!state.token) {
    showAuthView();
    return;
  }
  try {
    const res = await fetch('/api/auth/me', {
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    if (res.ok) {
      const data = await res.json();
      state.user = data.user;
      showAppView();
    } else {
      handleLogout();
    }
  } catch (err) {
    showAuthView();
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById('loginIdentifier').value.trim().toLowerCase();
  const password = document.getElementById('loginPassword').value;
  if (!email || !email.includes('@')) {
    showToast('Please enter a valid registered email address', 'error');
    return;
  }
  const btn = document.getElementById('loginSubmitBtn');

  btn.disabled = true;
  btn.innerHTML = `<span>Checking...</span>`;

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });

    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'Login failed', 'error');
      return;
    }

    if (data.requireOtp) {
      state.pendingOtpEmail = data.email;
      document.getElementById('otpTargetEmail').textContent = data.email;
      document.getElementById('loginForm').style.display = 'none';
      document.getElementById('otpForm').style.display = 'flex';
      showToast(data.message || 'OTP code sent to email', 'success');
      initLucide();
      return;
    }

    completeLogin(data);
  } catch (err) {
    showToast('Connection failed', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<span>Sign In</span><i data-lucide="arrow-right"></i>`;
    initLucide();
  }
}

async function handleVerifyOtp(e) {
  e.preventDefault();
  const otpCode = document.getElementById('otpCodeInput').value.trim();
  const btn = document.getElementById('otpSubmitBtn');

  btn.disabled = true;
  btn.innerHTML = `<span>Verifying...</span>`;

  try {
    const res = await fetch('/api/auth/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: state.pendingOtpEmail, otpCode })
    });

    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'Invalid OTP code', 'error');
      return;
    }

    completeLogin(data);
  } catch (err) {
    showToast('Verification failed', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<span>Verify OTP</span>`;
  }
}

function cancelOtpLogin() {
  state.pendingOtpEmail = null;
  document.getElementById('otpForm').style.display = 'none';
  document.getElementById('loginForm').style.display = 'flex';
  initLucide();
}

function completeLogin(data) {
  state.token = data.token;
  state.user = data.user;
  localStorage.setItem('private_server_token', state.token);
  showToast(`Welcome, ${data.user.name}`, 'success');
  showAppView();
}

async function handleLogout() {
  if (state.token) {
    try {
      await fetch('/api/auth/logout', { method: 'POST', headers: { 'Authorization': `Bearer ${state.token}` } });
    } catch (e) {}
  }
  if (state.deviceEventSource) {
    try { state.deviceEventSource.close(); } catch (e) {}
    state.deviceEventSource = null;
  }
  if (state.adminTelemetryTimer) {
    clearInterval(state.adminTelemetryTimer);
    state.adminTelemetryTimer = null;
  }
  if (state.deviceHeartbeatTimer) {
    clearInterval(state.deviceHeartbeatTimer);
    state.deviceHeartbeatTimer = null;
  }
  state.token = null;
  state.user = null;
  state.pendingOtpEmail = null;
  state.unlockedFolders.clear();
  state.chatKeyBundle = null;
  state.chatKeyPair = null;
  state.chatThreads = [];
  state.activeChatThread = null;
  state.activeDeviceId = null;
  state.activeDevice = null;
  const devCard = document.getElementById('activeDeviceExplorerCard');
  if (devCard) devCard.style.display = 'none';
  localStorage.removeItem('private_server_active_dev_id');
  state.chatPendingFiles = [];
  state.chatDrafts.clear();
  state.chatPendingMap.clear();
  state.chatSelectedIds.clear();
  state.chatSelectionMode = false;
  state.sharedBackCount = 0;
  if (state.chatBlobCache) {
    for (const url of state.chatBlobCache.values()) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    state.chatBlobCache.clear();
  }
  if (window.AndroidBridge && window.AndroidBridge.clearLiveWebSocketDevice) {
    try { window.AndroidBridge.clearLiveWebSocketDevice(); } catch (e) {}
  }
  if (state.browserLiveSockets) {
    for (const sock of state.browserLiveSockets.values()) {
      try { sock.close(); } catch (e) {}
    }
    state.browserLiveSockets.clear();
  }
  if (state.browserLiveMounts) {
    state.browserLiveMounts.clear();
  }
  localStorage.removeItem('private_server_token');
  localStorage.removeItem('homecloud_token');
  cancelOtpLogin();
  showAuthView();
}

function showAuthView() {
  document.getElementById('authView').style.display = 'flex';
  document.getElementById('appView').style.display = 'none';
  initLucide();
}

function renderUserAvatarUI() {
  const initial = (state.user?.name || state.user?.email || 'U').charAt(0).toUpperCase();
  const deskBox = document.getElementById('userAvatarText');
  const mobInner = document.getElementById('mobileUserAvatarInner');
  const modalBox = document.getElementById('profileAvatarPreviewBox');
  const removeBtn = document.getElementById('btnRemoveAvatar');
  const avatarUrl = state.user?.avatarUrl ? `${state.user.avatarUrl}&token=${encodeURIComponent(state.token)}` : '';

  if (deskBox) {
    deskBox.innerHTML = avatarUrl ? `<img src="${avatarUrl}" alt="">` : escapeHtml(initial);
  }
  if (mobInner) {
    mobInner.innerHTML = avatarUrl ? `<img src="${avatarUrl}" alt="">` : '';
    const mobBtn = document.getElementById('mobileUserAvatarBtn');
    if (mobBtn && !avatarUrl) {
      mobInner.textContent = initial;
    }
  }
  if (modalBox) {
    modalBox.innerHTML = avatarUrl ? `<img src="${avatarUrl}" alt="">` : '';
  }
  if (removeBtn) {
    removeBtn.style.display = avatarUrl ? 'inline-flex' : 'none';
  }
}

function openProfileAvatarModal() {
  renderUserAvatarUI();
  openModal('profileAvatarModal');
}

async function handleUploadUserAvatar(files) {
  if (!files || !files[0]) return;
  const fd = new FormData();
  fd.append('avatar', files[0]);
  try {
    const res = await fetch('/api/auth/avatar', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${state.token}` },
      body: fd
    });
    const data = await res.json();
    if (res.ok && data.avatarUrl) {
      state.user.avatarUrl = data.avatarUrl;
      renderUserAvatarUI();
      if (state.currentScope === 'chat') loadChatThreads();
      showToast('Profile photo updated', 'success');
    } else {
      showToast(data.error || 'Failed to upload profile photo', 'error');
    }
  } catch (e) {
    showToast('Upload failed', 'error');
  } finally {
    const inp = document.getElementById('avatarFileInput');
    if (inp) inp.value = '';
  }
}

async function handleRemoveUserAvatar() {
  const res = await fetch('/api/auth/avatar', {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${state.token}` }
  });
  if (res.ok) {
    state.user.avatarUrl = null;
    renderUserAvatarUI();
    if (state.currentScope === 'chat') loadChatThreads();
    showToast('Profile photo removed', 'success');
  } else {
    showToast('Failed to remove photo', 'error');
  }
}

function renderChatDpHtml(avatarUrl) {
  if (!avatarUrl || !state.token) return '';
  const sep = avatarUrl.includes('?') ? '&' : '?';
  return `<img src="${avatarUrl}${sep}token=${encodeURIComponent(state.token)}" alt="">`;
}

function showAppView() {
  document.getElementById('authView').style.display = 'none';
  document.getElementById('appView').style.display = 'flex';

  renderUserAvatarUI();
  document.getElementById('userFullNameText').textContent = state.user.name;
  document.getElementById('userRoleBadge').textContent = state.user.role === 'admin' ? 'Admin' : 'User';

  const adminNav = document.getElementById('adminNavSection');
  const mobileAdminNav = document.getElementById('mobileAdminNavItem');
  if (state.user.role === 'admin') {
    adminNav.style.display = 'block';
    if (mobileAdminNav) mobileAdminNav.style.display = 'flex';
  } else {
    adminNav.style.display = 'none';
    if (mobileAdminNav) mobileAdminNav.style.display = 'none';
  }

  renderUserQuotaWidgets({
    allottedMB: Number(state.user?.storageQuotaMB) || 5000,
    usedBytes: Number(state.user?.usedStorageBytes) || 0
  });
  fetchSystemStats();
  initDeviceLiveStream();
  silentInitChatKey();
  loadChatThreads();
  const savedDevId = localStorage.getItem('private_server_active_dev_id');
  if (savedDevId) {
    startBrowserDeviceHeartbeat(savedDevId);
    if (window.AndroidBridge && window.AndroidBridge.registerLiveWebSocketDevice) {
      try { window.AndroidBridge.registerLiveWebSocketDevice(savedDevId, state.token); } catch (e) {}
    }
  }
  try {
    window.history.replaceState({ appRoot: true, tab: 'shared', path: '/' }, '');
    window.history.pushState({ view: 'app', tab: 'shared', path: '/' }, '');
  } catch (e) {}
  switchTab(state.currentScope === 'admin' && state.user.role !== 'admin' ? 'shared' : state.currentScope, false);
  initLucide();
}

function pushAppHistory(tag = {}) {
  if (state.isHandlingPopState || !state.token) return;
  try {
    window.history.pushState({
      view: 'app',
      tab: state.currentScope,
      path: state.currentPath,
      deviceId: state.activeDeviceId,
      devicePath: state.deviceCurrentPath,
      chatId: state.activeChatThread?.id || null,
      ...tag
    }, '');
  } catch (e) {}
}

function resetSharedExitCounter() {
  state.sharedBackCount = 0;
  if (state.sharedBackTimer) {
    clearTimeout(state.sharedBackTimer);
    state.sharedBackTimer = null;
  }
}

window.addEventListener('popstate', (ev) => {
  if (!state.token) return;
  state.isHandlingPopState = true;
  try {
    // 1. Close top-most active modal first (ensures video/audio playback stops on Back!)
    const openModals = Array.from(document.querySelectorAll('.modal-overlay.active'));
    if (openModals.length > 0) {
      resetSharedExitCounter();
      const topModal = openModals[openModals.length - 1];
      closeModal(topModal.id);
      pushAppHistory({ modalClosed: true });
      return;
    }

    // 2. If inside a chat conversation on mobile, go back to chat list
    if (state.currentScope === 'chat' && state.activeChatThread) {
      resetSharedExitCounter();
      backToChatThreadList();
      pushAppHistory();
      return;
    }

    // 3. If inside a device folder, step back inside device or close explorer
    if (state.currentScope === 'devices' && state.activeDeviceId) {
      resetSharedExitCounter();
      if (state.deviceCurrentPath && state.deviceCurrentPath !== '/') {
        const parts = state.deviceCurrentPath.split('/').filter(Boolean);
        parts.pop();
        state.deviceCurrentPath = parts.length === 0 ? '/' : `/${parts.join('/')}`;
        renderDeviceBreadcrumbs();
        fetchDeviceFiles();
        pushAppHistory();
        return;
      }
      document.getElementById('activeDeviceExplorerCard').style.display = 'none';
      state.activeDeviceId = null;
      state.activeDevice = null;
      if (state.activeDeviceOpenedFromAccess) {
        state.activeDeviceOpenedFromAccess = false;
        switchTab('shared_with_me', false);
      }
      pushAppHistory();
      return;
    }

    // 4. If inside a subfolder in Shared / Private / Shared Access, go up one folder
    if (['shared', 'private', 'shared_with_me'].includes(state.currentScope) && state.currentPath && state.currentPath !== '/') {
      resetSharedExitCounter();
      navigateBackOneLevel();
      pushAppHistory();
      return;
    }

    // 5. If inside shared_with_me opened folder, return to parent access list
    if (state.currentScope === 'shared_with_me' && state.sharedWithMeFolder) {
      resetSharedExitCounter();
      switchTab('shared_with_me', false);
      pushAppHistory();
      return;
    }

    // 6. On any non-home tab, navigate back to Shared Files
    if (state.currentScope !== 'shared') {
      resetSharedExitCounter();
      switchTab('shared', false);
      pushAppHistory();
      return;
    }

    // 7. In Shared tab root: exit on 3 consecutive Back presses
    state.sharedBackCount = (state.sharedBackCount || 0) + 1;
    if (state.sharedBackTimer) clearTimeout(state.sharedBackTimer);
    state.sharedBackTimer = setTimeout(() => { state.sharedBackCount = 0; }, 3500);

    if (state.sharedBackCount < 3) {
      const rem = 3 - state.sharedBackCount;
      showToast(`Press back ${rem} more time${rem > 1 ? 's' : ''} to exit`, 'info');
      pushAppHistory({ stay: true });
      return;
    }

    resetSharedExitCounter();
    if (window.AndroidBridge && window.AndroidBridge.exitApp) {
      window.AndroidBridge.exitApp();
      return;
    }
    window.history.go(-2);
  } finally {
    state.isHandlingPopState = false;
  }
});

// --- TAB SWITCHING ---
function switchTab(tab, recordHistory = true) {
  if (tab === 'backups' || tab === 'backup') tab = 'shared';
  resetSharedExitCounter();
  closeContextMenu();
  document.body.classList.toggle('mobile-chat-open', tab === 'chat' && Boolean(state.activeChatThread));
  state.currentScope = tab;
  state.currentPath = '/';
  state.searchQuery = '';
  state.sharedWithMeFolder = null;
  const searchEl = document.getElementById('searchInput');
  if (searchEl) searchEl.value = '';
  const mobileSearchEl = document.getElementById('mobileSearchInput');
  if (mobileSearchEl) mobileSearchEl.value = '';
  const mobileSearchRow = document.getElementById('mobileSearchRow');
  if (mobileSearchRow) mobileSearchRow.classList.remove('open');

  const isUnifiedFilesTab = ['shared', 'private', 'shared_with_me'].includes(tab);
  const activeNavTab = isUnifiedFilesTab ? 'files' : tab;

  document.querySelectorAll('.sidebar-nav .nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.tab === activeNavTab);
  });
  document.querySelectorAll('.mobile-bottom-nav .mobile-nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.tab === activeNavTab);
  });

  const scopeSwitcher = document.getElementById('filesScopeSwitcher');
  if (scopeSwitcher) {
    scopeSwitcher.style.display = isUnifiedFilesTab ? 'flex' : 'none';
    scopeSwitcher.querySelectorAll('.scope-pill').forEach(p => {
      p.classList.toggle('active', p.dataset.subscope === tab);
    });
  }

  const filesTab = document.getElementById('filesTabContent');
  const sharedWithMeTab = document.getElementById('sharedWithMeTabContent');
  const devicesTab = document.getElementById('devicesTabContent');
  const adminTab = document.getElementById('adminTabContent');
  const chatTab = document.getElementById('chatTabContent');
  const mobileTitle = document.getElementById('mobileHeaderTitle');

  const btnNewFolder = document.getElementById('btnNewFolder');
  const btnUploadFiles = document.getElementById('btnUploadFiles');
  const headerSearchBox = document.getElementById('headerSearchBox');
  const btnToggleView = document.getElementById('btnToggleView');
  const mobileSearchToggleBtn = document.getElementById('mobileSearchToggleBtn');
  const mobileExplorerBar = document.getElementById('mobileExplorerBar');
  const mobileExplorerButtons = document.getElementById('mobileExplorerButtons');

  [filesTab, sharedWithMeTab, devicesTab, adminTab, chatTab].forEach(t => { if (t) t.style.display = 'none'; });
  if (btnNewFolder) btnNewFolder.style.display = 'inline-flex';
  if (btnUploadFiles) btnUploadFiles.style.display = 'inline-flex';
  if (mobileExplorerBar) mobileExplorerBar.style.display = 'none';
  if (mobileExplorerButtons) mobileExplorerButtons.style.display = 'flex';

  if (state.adminTelemetryTimer) {
    clearInterval(state.adminTelemetryTimer);
    state.adminTelemetryTimer = null;
  }

  // Search box and View toggle should ONLY be visible when inside file browsing folders
  if (['shared', 'private'].includes(tab)) {
    if (headerSearchBox) headerSearchBox.style.display = 'flex';
    if (btnToggleView) btnToggleView.style.display = 'inline-flex';
    if (mobileSearchToggleBtn) mobileSearchToggleBtn.style.display = '';
    if (mobileExplorerBar) mobileExplorerBar.style.display = '';
  } else {
    if (headerSearchBox) headerSearchBox.style.display = 'none';
    if (btnToggleView) btnToggleView.style.display = 'none';
    if (mobileSearchToggleBtn) mobileSearchToggleBtn.style.display = 'none';
  }

  if (tab === 'admin') {
    adminTab.style.display = 'block';
    mobileTitle.textContent = 'Admin Center';
    if (btnNewFolder) btnNewFolder.style.display = 'none';
    if (btnUploadFiles) btnUploadFiles.style.display = 'none';
    loadAdminDashboard();
    state.adminTelemetryTimer = setInterval(() => {
      if (state.currentScope === 'admin' && state.token) fetchAdminTelemetry();
    }, 2000);
  } else if (tab === 'chat') {
    if (chatTab) chatTab.style.display = 'block';
    mobileTitle.textContent = 'Encrypted Chat';
    if (btnNewFolder) btnNewFolder.style.display = 'none';
    if (btnUploadFiles) btnUploadFiles.style.display = 'none';
    initChatTab();
  } else if (tab === 'shared_with_me') {
    sharedWithMeTab.style.display = 'block';
    mobileTitle.textContent = 'Shared Access';
    if (btnNewFolder) btnNewFolder.style.display = 'none';
    if (btnUploadFiles) btnUploadFiles.style.display = 'none';
    const card = document.getElementById('activeDeviceExplorerCard');
    if (card && !state.activeDeviceOpenedFromAccess) card.style.display = 'none';
    loadSharedWithMe();
  } else if (tab === 'devices') {
    if (state.activeDeviceOpenedFromAccess) {
      state.activeDeviceId = null;
      state.activeDevice = null;
      const card = document.getElementById('activeDeviceExplorerCard');
      if (card) card.style.display = 'none';
    }
    state.activeDeviceOpenedFromAccess = false;
    devicesTab.style.display = 'block';
    mobileTitle.textContent = 'Connected Devices';
    if (btnNewFolder) btnNewFolder.style.display = 'none';
    if (btnUploadFiles) btnUploadFiles.style.display = 'none';
    loadDevices();
  } else {
    filesTab.style.display = 'block';
    mobileTitle.textContent = tab === 'shared' ? 'Shared Files' : 'Private Space';
    fetchFiles();
  }

  if (recordHistory) pushAppHistory({ tab });
  renderBreadcrumbs();
  initLucide();
}

// --- FILE EXPLORER ---
async function fetchFiles(attempt = 0) {
  if (!state.token) return;
  try {
    const scope = state.currentScope;
    if (scope === 'shared_with_me' && !state.sharedWithMeFolder) {
      loadSharedWithMe();
      return;
    }
    let url = `/api/files?scope=${scope}&path=${encodeURIComponent(state.currentPath || '/')}`;

    if (scope === 'shared_with_me' && state.sharedWithMeFolder) {
      url += `&ownerEmail=${encodeURIComponent(state.sharedWithMeFolder.owner)}&folderPath=${encodeURIComponent(state.sharedWithMeFolder.folderPath)}`;
    } else if (scope === 'device' && state.activeDeviceId) {
      url += `&deviceId=${encodeURIComponent(state.activeDeviceId)}`;
    }

    const res = await fetch(url, { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.status === 401) {
      handleLogout();
      return;
    }
    if (!res.ok) {
      let err = {};
      try { err = await res.json(); } catch (e) {}
      if (err.error === 'PASSWORD_REQUIRED') {
        promptFolderUnlock(scope, state.currentPath, state.sharedWithMeFolder?.owner);
        return;
      }
      if (res.status === 404 && state.currentPath && state.currentPath !== '/' && attempt < 1) {
        showToast('Folder moved or unavailable — opening parent directory', 'info');
        state.currentPath = '/';
        return fetchFiles(attempt + 1);
      }
      showToast(err.error || 'Failed to load files', 'error');
      return;
    }

    const data = await res.json();
    state.files = Array.isArray(data.items) ? data.items : [];
    renderBreadcrumbs();
    renderFileList();
    if (scope === 'private') fetchSystemStats();
  } catch (err) {
    if (attempt < 1) {
      setTimeout(() => fetchFiles(attempt + 1), 300);
      return;
    }
    showToast('Error loading directory', 'error');
  }
}

const videoThumbQueue = [];
let videoThumbActiveCount = 0;
let videoThumbObserver = null;

function drainVideoThumbQueue() {
  while (videoThumbActiveCount < 3 && videoThumbQueue.length > 0) {
    const vid = videoThumbQueue.shift();
    if (!vid || !vid.isConnected || vid.dataset.thumbLoaded === '1') continue;
    const src = vid.dataset.src;
    if (!src) continue;
    vid.dataset.thumbLoaded = '1';
    videoThumbActiveCount++;
    const finish = () => {
      vid.removeEventListener('loadeddata', finish);
      vid.removeEventListener('error', finish);
      vid.removeEventListener('abort', finish);
      videoThumbActiveCount = Math.max(0, videoThumbActiveCount - 1);
      drainVideoThumbQueue();
    };
    vid.addEventListener('loadeddata', finish, { once: true });
    vid.addEventListener('error', finish, { once: true });
    vid.addEventListener('abort', finish, { once: true });
    vid.preload = 'metadata';
    vid.src = src;
    setTimeout(finish, 6000);
  }
}

function scheduleVideoThumbnails(rootEl) {
  const videos = rootEl ? rootEl.querySelectorAll('video.media-video-thumb[data-src]') : [];
  if (!videos || videos.length === 0) return;

  if (!('IntersectionObserver' in window)) {
    videos.forEach(v => {
      if (v.dataset.thumbQueued !== '1') {
        v.dataset.thumbQueued = '1';
        videoThumbQueue.push(v);
      }
    });
    drainVideoThumbQueue();
    return;
  }

  if (!videoThumbObserver) {
    videoThumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const vid = entry.target;
        videoThumbObserver.unobserve(vid);
        if (vid.dataset.thumbQueued !== '1') {
          vid.dataset.thumbQueued = '1';
          videoThumbQueue.push(vid);
          drainVideoThumbQueue();
        }
      }
    }, { rootMargin: '180px' });
  }

  videos.forEach(v => videoThumbObserver.observe(v));
}

function buildMediaPhotoTile(item, thumbUrl, onOpen, onContextAction) {
  const tile = document.createElement('div');
  tile.className = 'media-photo-tile';
  tile.title = item.name || '';
  const isVideo = item.typeCategory === 'video';
  const playBadgeSvg = `<span class="media-video-badge"><svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg></span>`;

  tile.innerHTML = isVideo
    ? `<video class="media-video-thumb" data-src="${thumbUrl}#t=0.5" muted playsinline preload="none"></video>${playBadgeSvg}`
    : `<img src="${thumbUrl}&thumb=1" alt="" loading="lazy" decoding="async">`;

  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'media-tile-menu-btn';
  menuBtn.setAttribute('aria-label', 'Options');
  menuBtn.innerHTML = '<i data-lucide="more-vertical" style="width:14px;height:14px;"></i>';
  menuBtn.onclick = (e) => {
    e.stopPropagation();
    if (onContextAction) onContextAction(e);
  };
  tile.appendChild(menuBtn);

  let touchTimer = null;
  let longPressed = false;
  tile.addEventListener('touchstart', (e) => {
    if (e.target.closest('.media-tile-menu-btn')) return;
    longPressed = false;
    touchTimer = setTimeout(() => {
      longPressed = true;
      if (onContextAction) onContextAction({ currentTarget: tile, stopPropagation: () => {} });
    }, 450);
  }, { passive: true });
  const clearTouch = () => { if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; } };
  tile.addEventListener('touchend', clearTouch);
  tile.addEventListener('touchmove', clearTouch);
  tile.addEventListener('touchcancel', clearTouch);

  tile.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (onContextAction) onContextAction({ currentTarget: tile, stopPropagation: () => {} });
  });

  tile.onclick = (e) => {
    if (e.target.closest('.media-tile-menu-btn')) return;
    if (longPressed) { longPressed = false; return; }
    if (onOpen) onOpen();
  };
  return tile;
}

function renderFileList() {
  const container = document.getElementById('filesContainer');
  const emptyState = document.getElementById('emptyState');
  const isList = state.viewMode === 'list';
  container.className = isList ? 'files-list' : 'files-browser-root';
  container.innerHTML = '';

  const filtered = state.files.filter(item =>
    item.name.toLowerCase().includes(state.searchQuery.toLowerCase())
  );

  if (filtered.length === 0) {
    emptyState.style.display = 'block';
    return;
  }
  emptyState.style.display = 'none';

  const makeCard = (item) => {
    const card = document.createElement('div');
    card.className = 'file-card';
    card.onclick = (e) => {
      if (e.target.closest('.file-card-menu-btn')) return;
      if (item.isDirectory) {
        const nextPath = state.currentPath === '/' ? `/${item.name}` : `${state.currentPath}/${item.name}`;
        if (item.hasPassword && !state.unlockedFolders.has(nextPath)) {
          promptFolderUnlock(state.currentScope, nextPath, state.sharedWithMeFolder?.owner);
        } else {
          navigateTo(nextPath);
        }
      } else {
        previewItem(item.name, item.typeCategory);
      }
    };

    const iconType = item.isDirectory ? 'folder' : item.typeCategory;
    let iconSvg = getFileIconSvg(iconType);
    let thumbnailHtml = `<div class="file-card-icon ${iconType}">${iconSvg}</div>`;
    if (!item.isDirectory && item.typeCategory === 'image') {
      const thumbUrl = `/api/preview?scope=${state.currentScope}&path=${encodeURIComponent(state.currentPath)}&name=${encodeURIComponent(item.name)}&token=${state.token}&thumb=1`;
      thumbnailHtml = `<img src="${thumbUrl}" alt="" loading="lazy" decoding="async">`;
    }

    const lockBadge = item.hasPassword ? `<div class="folder-lock-badge"><i data-lucide="lock" style="width: 12px; height: 12px;"></i></div>` : '';
    card.innerHTML = `
      <div class="file-thumbnail-box">
        ${thumbnailHtml}
        ${lockBadge}
      </div>
      <div class="file-info">
        <span class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
        <div class="file-meta">
          <span>${item.isDirectory ? 'Folder' : formatBytes(item.size)}</span>
          <span>${formatDate(item.mtime)}</span>
        </div>
      </div>
      <button class="file-card-menu-btn" onclick="openFileActionDropdown(event, '${escapeHtml(item.name)}', ${item.isDirectory}, ${item.canManage !== false}, ${Boolean(item.canTransferToPrivate)})">
        <i data-lucide="more-vertical"></i>
      </button>
    `;
    return card;
  };

  if (isList) {
    filtered.forEach(item => container.appendChild(makeCard(item)));
    initLucide();
    return;
  }

  const nonMedia = filtered.filter(i => i.isDirectory || (i.typeCategory !== 'image' && i.typeCategory !== 'video'));
  const mediaItems = filtered.filter(i => !i.isDirectory && (i.typeCategory === 'image' || i.typeCategory === 'video'));

  if (nonMedia.length > 0) {
    const cardsGrid = document.createElement('div');
    cardsGrid.className = 'files-grid';
    nonMedia.forEach(item => cardsGrid.appendChild(makeCard(item)));
    container.appendChild(cardsGrid);
  }

  if (mediaItems.length > 0) {
    const mediaGrid = document.createElement('div');
    mediaGrid.className = 'media-photos-grid';
    const extraOwner = (state.currentScope === 'shared_with_me' && state.sharedWithMeFolder)
      ? `&ownerEmail=${encodeURIComponent(state.sharedWithMeFolder.owner)}&folderPath=${encodeURIComponent(state.sharedWithMeFolder.folderPath)}`
      : '';
    mediaItems.forEach(item => {
      const thumbUrl = `/api/preview?scope=${state.currentScope}&path=${encodeURIComponent(state.currentPath)}&name=${encodeURIComponent(item.name)}&token=${state.token}${extraOwner}`;
      const tile = buildMediaPhotoTile(
        item,
        thumbUrl,
        () => previewItem(item.name, item.typeCategory),
        (ev) => openFileActionDropdown(ev, item.name, false, item.canManage !== false, Boolean(item.canTransferToPrivate))
      );
      mediaGrid.appendChild(tile);
    });
    container.appendChild(mediaGrid);
    scheduleVideoThumbnails(mediaGrid);
  }

  initLucide();
}

function getFileIconSvg(type) {
  const icons = {
    folder: `<i data-lucide="folder" class="file-card-icon folder"></i>`,
    image: `<i data-lucide="image" class="file-card-icon image"></i>`,
    video: `<i data-lucide="video" class="file-card-icon video"></i>`,
    audio: `<i data-lucide="music" class="file-card-icon audio"></i>`,
    document: `<i data-lucide="file-text" class="file-card-icon document"></i>`,
    pdf: `<i data-lucide="file-badge" class="file-card-icon pdf"></i>`,
    archive: `<i data-lucide="archive" class="file-card-icon archive"></i>`,
    other: `<i data-lucide="file" class="file-card-icon other"></i>`
  };
  return icons[type] || icons.other;
}

function navigateTo(path) {
  state.currentPath = path;
  pushAppHistory({ path });
  fetchFiles();
}

function renderBreadcrumbs() {
  const container = document.getElementById('breadcrumbsNav');
  container.innerHTML = '';

  const mobilePathText = document.getElementById('mobileCurrentPathText');
  const mobileBackIcon = document.getElementById('mobileBackIcon');
  const mobilePathIcon = document.getElementById('mobilePathIcon');
  const mobileBar = document.getElementById('mobileExplorerBar');
  const mobileButtons = document.getElementById('mobileExplorerButtons');

  if (['admin', 'backups', 'devices'].includes(state.currentScope)) return;

  if (mobileBar && ['shared', 'private', 'shared_with_me', 'backup'].includes(state.currentScope)) {
    mobileBar.style.display = '';
    if (mobileButtons) {
      mobileButtons.style.display = ['shared', 'private', 'backup'].includes(state.currentScope) ? 'flex' : 'none';
    }
  }

  const scopeLabel = state.currentScope === 'shared'
    ? 'Shared Root'
    : (state.currentScope === 'private'
      ? 'Private Vault'
      : (state.currentScope === 'backup' ? 'Backup Archive' : (state.sharedWithMeFolder?.folderName || 'Shared Access')));

  if (mobilePathText) {
    if (state.currentPath === '/') {
      mobilePathText.textContent = scopeLabel;
      if (mobileBackIcon) mobileBackIcon.style.display = 'none';
      if (mobilePathIcon) mobilePathIcon.style.display = '';
    } else {
      const parts = state.currentPath.split('/').filter(Boolean);
      mobilePathText.textContent = parts[parts.length - 1] || scopeLabel;
      if (mobileBackIcon) mobileBackIcon.style.display = '';
      if (mobilePathIcon) mobilePathIcon.style.display = 'none';
    }
  }

  const rootSpan = document.createElement('span');
  rootSpan.className = `breadcrumb-item ${state.currentPath === '/' ? 'active' : ''}`;
  rootSpan.textContent = state.currentScope === 'shared' ? 'Shared Files' : (state.currentScope === 'private' ? 'My Private Space' : scopeLabel);
  rootSpan.onclick = () => navigateTo('/');
  container.appendChild(rootSpan);

  if (state.currentPath !== '/') {
    const parts = state.currentPath.split('/').filter(Boolean);
    let accum = '';
    parts.forEach((p, idx) => {
      accum += `/${p}`;
      const isLast = idx === parts.length - 1;
      const sep = document.createElement('span');
      sep.className = 'breadcrumb-separator';
      sep.textContent = '/';
      container.appendChild(sep);

      const span = document.createElement('span');
      span.className = `breadcrumb-item ${isLast ? 'active' : ''}`;
      span.textContent = p;
      const t = accum;
      span.onclick = () => navigateTo(t);
      container.appendChild(span);
    });
  }
}

function navigateBackOneLevel() {
  if (state.currentPath === '/' || !state.currentPath) {
    if (state.currentScope === 'shared_with_me') {
      switchTab('shared_with_me');
    } else if (state.currentScope === 'backup') {
      switchTab('backups');
    }
    return;
  }
  const parts = state.currentPath.split('/').filter(Boolean);
  parts.pop();
  const parentPath = parts.length === 0 ? '/' : `/${parts.join('/')}`;
  navigateTo(parentPath);
}

function toggleMobileSearch() {
  const row = document.getElementById('mobileSearchRow');
  if (!row) return;
  const isOpen = row.classList.toggle('open');
  if (isOpen) {
    const inp = document.getElementById('mobileSearchInput');
    if (inp) inp.focus();
  } else {
    const inp = document.getElementById('mobileSearchInput');
    if (inp) inp.value = '';
    handleSearch('');
  }
}

function syncAndSearch(val) {
  const desktopInput = document.getElementById('searchInput');
  if (desktopInput) desktopInput.value = val;
  handleSearch(val);
}

function handleSearch(val) {
  state.searchQuery = val.trim();
  renderFileList();
}

function toggleViewMode() {
  state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
  localStorage.setItem('private_server_view', state.viewMode);
  const icon = document.getElementById('viewModeIcon');
  icon.setAttribute('data-lucide', state.viewMode === 'grid' ? 'layout-grid' : 'list');
  renderFileList();
  initLucide();
}

// --- SLEEK DROPDOWN MENU (STRICT OWNERSHIP FOR SHARED SCOPE + PRIVATE <-> SHARED TRANSFER) ---
function openFileActionDropdown(e, name, isDir, canManage = true, canTransferToPrivate = false) {
  e.stopPropagation();
  closeContextMenu();

  const popover = document.getElementById('contextMenuPopover');
  const folderRelPath = state.currentPath === '/' ? `/${name}` : `${state.currentPath}/${name}`;
  let html = '';

  if (isDir) {
    if (state.currentScope === 'private') {
      html += `
        <button class="context-menu-item" onclick="openSetFolderPasswordModal('${folderRelPath}', '${escapeHtml(name)}')">
          <i data-lucide="key"></i> Set Password
        </button>
        <button class="context-menu-item" onclick="openShareFolderModal('${folderRelPath}')">
          <i data-lucide="share-2"></i> Share With User
        </button>
        <button class="context-menu-item" onclick="openScopeTransferModal('private_to_shared', '${escapeHtml(name)}')">
          <i data-lucide="share"></i> Send to Shared Tab
        </button>
      `;
    } else if (state.currentScope === 'shared' && state.user.role === 'admin') {
      html += `
        <button class="context-menu-item" onclick="openSetFolderPasswordModal('${folderRelPath}', '${escapeHtml(name)}')">
          <i data-lucide="key"></i> Set Password
        </button>
        <button class="context-menu-item" onclick="openSharedFolderPermsModal('${folderRelPath}', '${escapeHtml(name)}')">
          <i data-lucide="shield-check"></i> Restrict Access
        </button>
      `;
    } else if (state.currentScope === 'shared' && canManage) {
      html += `
        <button class="context-menu-item" onclick="openSetFolderPasswordModal('${folderRelPath}', '${escapeHtml(name)}')">
          <i data-lucide="key"></i> Set Password
        </button>
      `;
    }

    if (state.currentScope === 'shared' && canTransferToPrivate) {
      html += `
        <button class="context-menu-item" onclick="openScopeTransferModal('shared_to_private', '${escapeHtml(name)}')">
          <i data-lucide="folder-input"></i> Save to Private Tab
        </button>
      `;
    }

    if (['shared', 'private', 'shared_with_me'].includes(state.currentScope)) {
      html += `
        <button class="context-menu-item" onclick="convertFolderToZip('${escapeHtml(state.currentScope)}', '${escapeHtml(state.currentPath || '/')}', '${escapeHtml(name)}')">
          <i data-lucide="file-archive"></i> Convert to ZIP
        </button>
      `;
    }

    if (state.currentScope === 'private' || (state.currentScope === 'shared' && canManage)) {
      html += `
        <button class="context-menu-item" onclick="openRenameModal('${name}')">
          <i data-lucide="edit"></i> Rename
        </button>
        <button class="context-menu-item danger" onclick="deleteItem('${name}')">
          <i data-lucide="trash-2"></i> Delete
        </button>
      `;
    } else if (state.currentScope !== 'shared_with_me') {
      html += `<div style="padding: 8px 10px; font-size: 12px; color: var(--text-tertiary);">Read-only (Owned by uploader)</div>`;
    }
  } else {
    html = `
      <button class="context-menu-item" onclick="downloadItem('${name}')">
        <i data-lucide="download"></i> Download
      </button>
    `;
    if (state.currentScope === 'private') {
      html += `
        <button class="context-menu-item" onclick="openScopeTransferModal('private_to_shared', '${escapeHtml(name)}')">
          <i data-lucide="share"></i> Send to Shared Tab
        </button>
      `;
    } else if (state.currentScope === 'shared' && canTransferToPrivate) {
      html += `
        <button class="context-menu-item" onclick="openScopeTransferModal('shared_to_private', '${escapeHtml(name)}')">
          <i data-lucide="folder-input"></i> Save to Private Tab
        </button>
      `;
    }
    if (state.currentScope === 'private' || state.currentScope === 'backup' || (state.currentScope === 'shared' && canManage)) {
      html += `
        <button class="context-menu-item" onclick="openRenameModal('${name}')">
          <i data-lucide="edit"></i> Rename
        </button>
        <button class="context-menu-item danger" onclick="deleteItem('${name}')">
          <i data-lucide="trash-2"></i> Delete
        </button>
      `;
    }
  }

  popover.innerHTML = html;
  popover.style.display = 'flex';

  // Position relative to click
  const rect = e.currentTarget.getBoundingClientRect();
  popover.style.top = `${rect.bottom + 4}px`;
  popover.style.left = `${Math.min(rect.left, window.innerWidth - 190)}px`;

  initLucide();
}

async function convertFolderToZip(scope, curPath, folderName, overrideOwner = '', overrideFolderPath = '') {
  closeContextMenu();
  showToast(`Creating ZIP for "${folderName || 'folder'}"...`, 'info');
  try {
    const payload = {
      scope,
      path: curPath || '/',
      folderName: folderName || '',
      ownerEmail: overrideOwner || state.sharedWithMeFolder?.owner || '',
      folderPath: overrideFolderPath || state.sharedWithMeFolder?.folderPath || ''
    };
    const res = await fetch('/api/folders/zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (res.ok) {
      showToast(data.message || `Created ${data.zipName}`, 'success');
      if (data.savedIn === 'current' && ['shared', 'private'].includes(state.currentScope)) {
        fetchFiles();
      }
      fetchSystemStats();
    } else {
      showToast(data.error || 'Failed to convert folder to ZIP', 'error');
    }
  } catch (e) {
    showToast('Error creating ZIP archive', 'error');
  }
}

function closeContextMenu() {
  const popover = document.getElementById('contextMenuPopover');
  if (popover) popover.style.display = 'none';
}

async function openScopeTransferModal(action, itemName) {
  closeContextMenu();
  state.pendingTransfer = { action, sourcePath: state.currentPath || '/', itemName };
  const isToShared = action === 'private_to_shared';
  const targetScope = isToShared ? 'shared' : 'private';
  document.getElementById('transferModalTitle').textContent = isToShared ? 'Send to Shared Tab' : 'Save to Private Tab';
  document.getElementById('transferModalDesc').textContent = isToShared
    ? `Copy "${itemName}" to the Shared Tab where other users can view or share it:`
    : `Save "${itemName}" into any folder inside your Private Tab:`;
  document.getElementById('transferTargetPathInput').value = '/';
  document.getElementById('btnConfirmTransfer').textContent = isToShared ? 'Send to Shared' : 'Save to Private';

  const quickEl = document.getElementById('transferQuickFoldersList');
  if (quickEl) {
    quickEl.innerHTML = '<button type="button" class="badge active" onclick="document.getElementById(\'transferTargetPathInput\').value=\'/\'">/</button>';
    try {
      const res = await fetch(`/api/files?scope=${targetScope}&path=/`, {
        headers: { 'Authorization': `Bearer ${state.token}` }
      });
      if (res.ok) {
        const d = await res.json();
        const dirs = (d.items || []).filter(i => i.isDirectory).slice(0, 8);
        dirs.forEach(dir => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'badge';
          btn.textContent = '/' + dir.name;
          btn.onclick = () => { document.getElementById('transferTargetPathInput').value = '/' + dir.name; };
          quickEl.appendChild(btn);
        });
      }
    } catch (e) {}
  }
  openModal('transferScopeModal');
}

async function handleConfirmScopeTransfer(e) {
  e.preventDefault();
  if (!state.pendingTransfer) return;
  const targetPath = (document.getElementById('transferTargetPathInput').value || '/').trim() || '/';
  const res = await fetch('/api/files/transfer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ ...state.pendingTransfer, targetPath })
  });
  const data = await res.json();
  if (res.ok) {
    closeModal('transferScopeModal');
    showToast(data.message || 'Transfer completed', 'success');
    fetchSystemStats();
  } else {
    showToast(data.error || 'Transfer failed', 'error');
  }
}

// --- FOLDER PASSWORDS & SHARING DIALOGS ---
function promptFolderUnlock(scope, folderPath, ownerEmail) {
  state.pendingUnlock = { scope, folderPath, ownerEmail };
  document.getElementById('folderUnlockPassword').value = '';
  openModal('unlockFolderModal');
}

async function handleVerifyFolderPassword(e) {
  e.preventDefault();
  if (!state.pendingUnlock) return;
  const password = document.getElementById('folderUnlockPassword').value;
  const { scope, folderPath, ownerEmail } = state.pendingUnlock;

  const res = await fetch('/api/folders/verify-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ scope, path: folderPath, password, ownerEmail })
  });

  if (res.ok) {
    state.unlockedFolders.add(folderPath);
    closeModal('unlockFolderModal');
    navigateTo(folderPath);
  } else {
    showToast('Incorrect folder password', 'error');
  }
}

function openSetFolderPasswordModal(folderPath, folderName) {
  closeContextMenu();
  document.getElementById('pwdTargetScope').value = state.currentScope;
  document.getElementById('pwdTargetPath').value = folderPath;
  document.getElementById('pwdTargetFolderDisplay').textContent = `${folderName || folderPath} (${folderPath})`;
  document.getElementById('folderNewPassword').value = '';
  openModal('setFolderPasswordModal');
}

async function handleSaveFolderPassword(e) {
  e.preventDefault();
  const scope = document.getElementById('pwdTargetScope').value;
  const pathStr = document.getElementById('pwdTargetPath').value;
  const password = document.getElementById('folderNewPassword').value;

  const res = await fetch('/api/folders/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ scope, path: pathStr, password })
  });

  const data = await res.json();
  if (res.ok) {
    closeModal('setFolderPasswordModal');
    showToast(data.hasPassword ? 'Folder password locked/updated' : 'Folder password removed', 'success');
    fetchFiles();
  } else {
    showToast(data.error || 'Failed to update folder password', 'error');
  }
}

async function fetchDirectoryUsers() {
  try {
    const res = await fetch('/api/users/directory', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.ok) {
      const data = await res.json();
      state.directoryUsers = data.users || [];
    }
  } catch (e) {}
  return state.directoryUsers;
}

function renderDirectoryUserList(containerId, checkboxClass, filterText = '', preSelectedEmails = []) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const q = (filterText || '').trim().toLowerCase();
  const list = state.directoryUsers.filter(u =>
    !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q)
  );
  if (list.length === 0) {
    container.innerHTML = '<div style="padding: 12px; color: var(--text-tertiary); font-size: 13px; text-align: center;">No matching registered users found</div>';
    return;
  }
  const selectedSet = new Set((preSelectedEmails || []).map(e => e.toLowerCase()));
  container.innerHTML = list.map(u => `
    <label class="user-picker-row">
      <div style="display: flex; flex-direction: column; min-width: 0;">
        <strong style="font-size: 13px; color: var(--text-primary);">${escapeHtml(u.name)}</strong>
        <span style="font-size: 12px; color: var(--text-tertiary);">${escapeHtml(u.email)}</span>
      </div>
      <input type="checkbox" class="${checkboxClass}" value="${escapeHtml(u.email)}" ${selectedSet.has(u.email.toLowerCase()) ? 'checked' : ''}>
    </label>
  `).join('');
}

let shareFolderSelectedEmails = [];

async function openShareFolderModal(folderPath) {
  closeContextMenu();
  document.getElementById('shareTargetPath').value = folderPath;
  document.getElementById('shareFolderUserSearch').value = '';
  const currentItem = state.files.find(f => ((state.currentPath === '/' ? '' : state.currentPath) + '/' + f.name) === folderPath);
  shareFolderSelectedEmails = currentItem?.allowedUsers?.filter(x => x !== '*') || [];
  await fetchDirectoryUsers();
  renderDirectoryUserList('shareFolderUsersList', 'share-folder-user-chk', '', shareFolderSelectedEmails);
  openModal('shareFolderModal');
}

function filterShareFolderUsers(val) {
  const checked = Array.from(document.querySelectorAll('.share-folder-user-chk:checked')).map(el => el.value);
  shareFolderSelectedEmails = Array.from(new Set([...shareFolderSelectedEmails, ...checked]));
  renderDirectoryUserList('shareFolderUsersList', 'share-folder-user-chk', val, shareFolderSelectedEmails);
}

async function handleSaveSharePermissions(e) {
  e.preventDefault();
  const pathStr = document.getElementById('shareTargetPath').value;
  const checked = Array.from(document.querySelectorAll('.share-folder-user-chk:checked')).map(el => el.value);
  const allowedUsers = Array.from(new Set(checked));

  if (allowedUsers.length === 0) {
    showToast('Select at least one registered user', 'error');
    return;
  }

  const res = await fetch('/api/folders/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ path: pathStr, allowedUsers })
  });

  if (res.ok) {
    closeModal('shareFolderModal');
    showToast('Private folder access shared', 'success');
    fetchFiles();
  } else {
    const err = await res.json();
    showToast(err.error || 'Failed to update sharing', 'error');
  }
}

let allAdminUsers = [];

async function openSharedFolderPermsModal(folderPath, folderName) {
  closeContextMenu();
  document.getElementById('adminSharedPermsPath').value = folderPath;
  document.getElementById('adminSharedPermsFolderDisplay').textContent = `${folderName || folderPath} (${folderPath})`;

  try {
    const res = await fetch('/api/admin/users', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.ok) {
      const data = await res.json();
      allAdminUsers = data.users || [];
    }
  } catch (e) {}

  const currentItem = state.files.find(f => {
    const rel = state.currentPath === '/' ? `/${f.name}` : `${state.currentPath}/${f.name}`;
    return rel === folderPath;
  });
  const currentAllowed = currentItem?.allowedUsers || ['*'];
  const isAll = currentAllowed.includes('*');

  document.getElementById('permRadioAll').checked = isAll;
  document.getElementById('permRadioSelected').checked = !isAll;

  const list = document.getElementById('sharedFolderUsersList');
  list.innerHTML = allAdminUsers.map(u => {
    const isChecked = currentAllowed.map(e => e.toLowerCase()).includes(u.email.toLowerCase());
    return `
      <label style="display: flex; align-items: center; justify-content: space-between; padding: 6px 10px; border-radius: var(--radius-sm); background: var(--bg-hover); cursor: pointer;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" class="shared-user-chk" value="${escapeHtml(u.email)}" ${isChecked ? 'checked' : ''}>
          <span style="font-size: 0.84rem; font-weight: 500; color: var(--text-primary);">${escapeHtml(u.name)}</span>
        </div>
        <span style="font-size: 0.72rem; color: var(--text-tertiary);">${escapeHtml(u.email)}</span>
      </label>
    `;
  }).join('');

  toggleSharedPermRadio();
  openModal('sharedFolderPermsModal');
}

function toggleSharedPermRadio() {
  const isSelected = document.getElementById('permRadioSelected').checked;
  document.getElementById('sharedFolderUsersContainer').style.display = isSelected ? 'block' : 'none';
}

async function handleSaveSharedFolderPerms(e) {
  e.preventDefault();
  const pathStr = document.getElementById('adminSharedPermsPath').value;
  const isAll = document.getElementById('permRadioAll').checked;

  let allowedUsers = ['*'];
  if (!isAll) {
    const checked = Array.from(document.querySelectorAll('.shared-user-chk:checked')).map(el => el.value);
    if (checked.length === 0) {
      showToast('Select at least one user or choose All Users (Public)', 'error');
      return;
    }
    allowedUsers = checked;
  }

  const res = await fetch('/api/folders/shared-permissions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ path: pathStr, allowedUsers })
  });

  if (res.ok) {
    closeModal('sharedFolderPermsModal');
    showToast('Folder access permissions updated!', 'success');
    fetchFiles();
  } else {
    const err = await res.json();
    showToast(err.error || 'Failed to save permissions', 'error');
  }
}

// --- SHARED ACCESS TAB (Shared Private Folders + Shared Linked Devices) ---
async function loadSharedWithMe() {
  const folderContainer = document.getElementById('sharedWithMeContainer');
  const deviceContainer = document.getElementById('sharedDevicesContainer');
  folderContainer.innerHTML = '<p style="color: var(--text-tertiary);">Loading shared folders...</p>';
  if (deviceContainer) deviceContainer.innerHTML = '<p style="color: var(--text-tertiary);">Loading shared devices...</p>';

  try {
    const res = await fetch('/api/shared-access', {
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    const data = await res.json();

    // 1. Render Shared Private Folders
    folderContainer.innerHTML = '';
    if (!data.folders || data.folders.length === 0) {
      folderContainer.innerHTML = '<p style="color: var(--text-tertiary); padding: 12px 0; font-size: 13px;">No private folders shared with you yet.</p>';
    } else {
      data.folders.forEach(f => {
        const card = document.createElement('div');
        card.className = 'file-card';
        card.onclick = () => {
          state.sharedWithMeFolder = f;
          state.currentScope = 'shared_with_me';
          document.getElementById('sharedWithMeTabContent').style.display = 'none';
          document.getElementById('filesTabContent').style.display = 'block';
          const mTitle = document.getElementById('mobileHeaderTitle');
          if (mTitle) mTitle.textContent = f.folderName;
          state.currentPath = '/';
          fetchFiles();
        };

        card.innerHTML = `
          <div class="file-thumbnail-box">
            <i data-lucide="folder" class="file-card-icon folder"></i>
            ${f.hasPassword ? '<div class="folder-lock-badge"><i data-lucide="lock" style="width: 12px; height: 12px;"></i></div>' : ''}
          </div>
          <div class="file-info">
            <span class="file-name">${escapeHtml(f.folderName)}</span>
            <div class="file-meta">
              <span>${escapeHtml(f.ownerName || f.owner.split('@')[0])}</span>
            </div>
          </div>
          <button type="button" class="file-card-menu-btn" onclick="event.stopPropagation(); convertFolderToZip('shared_with_me', '/', '', '${escapeHtml(f.owner)}', '${escapeHtml(f.folderPath)}')" title="Convert Folder to ZIP in Private Tab">
            <i data-lucide="file-archive"></i>
          </button>
        `;
        folderContainer.appendChild(card);
      });
    }

    // 2. Render Shared Linked Devices
    if (deviceContainer) {
      deviceContainer.innerHTML = '';
      if (!data.devices || data.devices.length === 0) {
        deviceContainer.innerHTML = '<p style="color: var(--text-tertiary); padding: 12px 0; font-size: 13px;">No linked devices shared with you yet.</p>';
      } else {
        data.devices.forEach(d => {
          const isPaused = Boolean(d.syncPaused);
          const isConnected = !isPaused && (d.connected || d.status === 'connected' || d.status === 'online');
          const devCard = document.createElement('button');
          devCard.type = 'button';
          devCard.className = `device-row-card ${state.activeDeviceId === d.id ? 'active-device-pill' : ''}`;
          devCard.onclick = () => {
            openDeviceFileManager(d, 'shared_access');
          };

          const iconName = getPlatformIcon(d.platform);
          const statusColor = isPaused ? '#f59e0b' : (isConnected ? 'var(--accent)' : 'var(--text-tertiary)');
          const statusLabel = isPaused ? 'Paused' : (isConnected ? 'Connected' : 'Not Connected');
          const sharerName = d.ownerName || (d.ownerEmail ? d.ownerEmail.split('@')[0] : 'Owner');
          const sharerEmail = d.ownerEmail || '';

          devCard.innerHTML = `
            <div class="device-row-top">
              <div class="device-row-title-wrap">
                <i data-lucide="${iconName}" class="device-row-icon" style="color: ${statusColor};"></i>
                <div class="device-row-name">${escapeHtml(d.name)}</div>
              </div>
              <span class="device-row-status" style="color: ${statusColor};">
                <span class="dot-live" style="${!isConnected ? `background: ${isPaused ? '#f59e0b' : 'var(--text-tertiary)'};` : ''}"></span>
                <span>${statusLabel}</span>
              </span>
            </div>
            <div class="device-row-meta">
              Shared by <strong>${escapeHtml(sharerName)}</strong>${sharerEmail ? ` (<span class="mono">${escapeHtml(sharerEmail)}</span>)` : ''} · ${escapeHtml(d.platform)}
            </div>
          `;
          deviceContainer.appendChild(devCard);
        });
      }
    }

    initLucide();
  } catch (err) {}
}

async function walkDirectoryHandle(dirHandle, prefix = '', out = []) {
  for await (const entry of dirHandle.values()) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === 'file') {
      const f = await entry.getFile();
      Object.defineProperty(f, 'customRelPath', { value: rel, configurable: true });
      out.push(f);
    } else if (entry.kind === 'directory') {
      await walkDirectoryHandle(entry, rel, out);
    }
  }
  return out;
}

// --- CONNECTED DEVICES & LIVE SYNC (MOBILE, WINDOWS, MAC, LINUX) ---
function openPairDeviceModal() {
  document.getElementById('devNameInput').value = '';
  document.getElementById('devPlatformSelect').value = 'Android';
  toggleSyncAgentDownloadHint();
  openModal('pairDeviceModal');
}

function toggleSyncAgentDownloadHint() {
  const box = document.getElementById('pcSyncDownloadBox');
  const plat = document.getElementById('devPlatformSelect')?.value || '';
  if (!box) return;
  box.style.display = ['Windows', 'macOS', 'Linux'].includes(plat) ? 'block' : 'none';
  initLucide();
}

function downloadSyncAgentPackage() {
  window.open(`/api/devices/download-agent?token=${state.token}`, '_blank');
}

async function gatherWebRtcLocalIps() {
  const ips = new Set();
  if (typeof RTCPeerConnection === 'undefined') return [];
  try {
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel('');
    pc.onicecandidate = (ev) => {
      if (!ev?.candidate?.candidate) return;
      const matches = ev.candidate.candidate.match(/(?:[0-9]{1,3}\.){3}[0-9]{1,3}|[0-9a-f:]{6,}/ig);
      if (matches) matches.forEach(ip => {
        if (!ip.endsWith('.local') && ip.includes('.') || ip.includes(':')) ips.add(ip);
      });
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await new Promise(r => setTimeout(r, 450));
    pc.close();
  } catch (e) {}
  return Array.from(ips);
}

async function collectBrowserDeviceInfo() {
  const ua = navigator.userAgent || '';
  let browser = 'Web Browser';
  if (/Edg\//i.test(ua)) browser = 'Microsoft Edge';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  let os = navigator.platform || 'Unknown';
  let osVersion = '';
  let model = '';
  let arch = '';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad/i.test(ua)) os = 'iOS';
  else if (/Win/i.test(os)) os = 'Windows';
  else if (/Mac/i.test(os)) os = 'macOS';
  else if (/Linux/i.test(os)) os = 'Linux';

  if (navigator.userAgentData?.getHighEntropyValues) {
    try {
      const he = await navigator.userAgentData.getHighEntropyValues(['model', 'platform', 'platformVersion', 'architecture', 'bitness']);
      if (he.model) model = he.model;
      if (he.platform) os = he.platform;
      if (he.platformVersion) osVersion = `${he.platform || os} ${he.platformVersion}`;
      if (he.architecture) arch = `${he.architecture}${he.bitness ? ' ' + he.bitness + '-bit' : ''}`;
    } catch (e) {}
  }

  let gpu = '';
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) gpu = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '';
    }
  } catch (e) {}

  let browserStorage = '';
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota) browserStorage = `Quota ${formatBytes(est.quota)}`;
    }
  } catch (e) {}

  let battery = '';
  try {
    if (navigator.getBattery) {
      const b = await navigator.getBattery();
      battery = `${Math.round((b.level || 0) * 100)}%${b.charging ? ' (Charging)' : ''}`;
    }
  } catch (e) {}

  const localIps = await gatherWebRtcLocalIps();
  const ipv4 = localIps.find(ip => ip.includes('.')) || '';
  const ipv6 = localIps.find(ip => ip.includes(':') && !ip.startsWith('fe80:')) || '';

  const screenStr = window.screen ? `${window.screen.width}x${window.screen.height}@${window.devicePixelRatio || 1}x` : '';
  const tz = Intl?.DateTimeFormat ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';
  const net = navigator.connection?.effectiveType ? `${navigator.connection.effectiveType} (${navigator.connection.downlink || '?'} Mbps)` : '';
  const rawSig = `${os}|${osVersion}|${model}|${browser}|${screenStr}|${navigator.hardwareConcurrency || 0}|${gpu}|${tz}`;
  let hash = 0;
  for (let i = 0; i < rawSig.length; i++) hash = ((hash << 5) - hash + rawSig.charCodeAt(i)) | 0;

  return {
    os,
    osVersion,
    androidVersion: /Android/i.test(os) && osVersion ? osVersion : '',
    browser,
    model,
    arch,
    cpuCores: navigator.hardwareConcurrency || 0,
    ramGB: navigator.deviceMemory || 0,
    browserStorage,
    gpu,
    battery,
    screen: screenStr,
    language: navigator.language || '',
    timezone: tz,
    networkType: net,
    ipv4,
    ipv6,
    localIps: localIps.join(', '),
    userAgent: ua.slice(0, 220),
    fingerprint: 'DEV-' + Math.abs(hash).toString(16).toUpperCase()
  };
}

async function handleRegisterDevice(e) {
  e.preventDefault();
  const name = document.getElementById('devNameInput').value.trim();
  const platform = document.getElementById('devPlatformSelect').value;

  const res = await fetch('/api/devices/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ name, platform, isCurrentDevice: false, deviceInfo: {} })
  });

  if (res.ok) {
    const data = await res.json();
    closeModal('pairDeviceModal');
    showToast(`Device "${name}" linked!`, 'success');
    loadDevices();
    if (data.device) {
      openDeviceFileManager(data.device);
    }
  } else {
    showToast('Failed to link device', 'error');
  }
}

function startBrowserDeviceHeartbeat(deviceId) {
  if (!deviceId) return;
  localStorage.setItem('private_server_active_dev_id', deviceId);
  if (state.deviceHeartbeatTimer) clearInterval(state.deviceHeartbeatTimer);
  const ping = async () => {
    if (!state.token) return;
    const savedId = localStorage.getItem('private_server_active_dev_id');
    if (!savedId) return;
    try {
      const info = await collectBrowserDeviceInfo();
      const r = await fetch('/api/devices/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
        body: JSON.stringify({ deviceId: savedId, deviceInfo: info })
      });
      if (r.status === 410) {
        localStorage.removeItem('private_server_active_dev_id');
        clearInterval(state.deviceHeartbeatTimer);
        state.deviceHeartbeatTimer = null;
      }
    } catch (e) {}
  };
  state.deviceHeartbeatTimer = setInterval(ping, 15000);
}

function getPlatformIcon(platform) {
  const p = (platform || '').toLowerCase();
  if (p.includes('ios') || p.includes('apple') || p.includes('iphone') || p.includes('ipad')) return 'apple';
  if (p.includes('mac') || p.includes('darwin')) return 'laptop';
  if (p.includes('win')) return 'monitor';
  if (p.includes('linux')) return 'terminal';
  return 'smartphone';
}

async function loadDevices() {
  const container = document.getElementById('devicesListContainer');
  try {
    const res = await fetch('/api/devices', { headers: { 'Authorization': `Bearer ${state.token}` } });
    const data = await res.json();
    container.innerHTML = '';
    if (!data.devices || data.devices.length === 0) {
      container.innerHTML = '<p style="color: var(--text-tertiary); font-size: 0.85rem; padding: 0.5rem 0;">No linked devices</p>';
      return;
    }

    data.devices.forEach(d => {
      const isPaused = Boolean(d.syncPaused);
      const isConnected = !isPaused && (d.connected || d.status === 'connected' || d.status === 'online');
      const devCard = document.createElement('button');
      devCard.type = 'button';
      devCard.className = `device-row-card ${state.activeDeviceId === d.id ? 'active-device-pill' : ''}`;
      devCard.onclick = () => openDeviceFileManager(d);

      const iconName = getPlatformIcon(d.platform);
      const statsText = d.stats && d.stats.totalFiles ? `${d.stats.totalFiles} files · ${d.platform}` : d.platform;
      const statusColor = isPaused ? '#f59e0b' : (isConnected ? 'var(--accent)' : 'var(--text-tertiary)');
      const statusLabel = isPaused ? 'Paused' : (isConnected ? 'Connected' : 'Not Connected');

      devCard.innerHTML = `
        <div class="device-row-top">
          <div class="device-row-title-wrap">
            <i data-lucide="${iconName}" class="device-row-icon" style="color: ${statusColor};"></i>
            <div class="device-row-name">${escapeHtml(d.name)}</div>
          </div>
          <span class="device-row-status" style="color: ${statusColor};">
            <span class="dot-live" style="${!isConnected ? `background: ${isPaused ? '#f59e0b' : 'var(--text-tertiary)'};` : ''}"></span>
            <span>${statusLabel}</span>
          </span>
        </div>
        <div class="device-row-meta mono">${escapeHtml(statsText)}</div>
      `;
      container.appendChild(devCard);
    });
    initLucide();
  } catch (err) {}
}

function openDeviceFileManager(device, origin = 'devices') {
  state.activeDeviceId = device.id;
  state.activeDevice = device;
  state.deviceCurrentPath = '/';
  state.deviceSearchQuery = '';
  state.activeDeviceOpenedFromAccess = origin === 'shared_access';
  const searchEl = document.getElementById('deviceSearchInput');
  if (searchEl) searchEl.value = '';

  const card = document.getElementById('activeDeviceExplorerCard');
  const hostId = state.activeDeviceOpenedFromAccess ? 'sharedDeviceExplorerHost' : 'devicesExplorerHost';
  const host = document.getElementById(hostId);
  if (host && card && card.parentElement !== host) {
    host.appendChild(card);
  }
  card.style.display = 'block';
  document.getElementById('activeDeviceExplorerTitle').textContent = device.name;

  const isOwner = device.ownerEmail && state.user?.email && device.ownerEmail.toLowerCase() === state.user.email.toLowerCase();
  const renameDevBtn = document.getElementById('btnRenameActiveDevice');
  const fullFsBtn = document.getElementById('btnDeviceFullFs');
  const liveBtn = document.getElementById('btnDeviceLiveFolder');
  const pauseBtn = document.getElementById('btnToggleDevicePause');
  const shareBtn = document.querySelector('#activeDeviceExplorerCard [onclick="openDeviceShareModal()"]');
  const delBtn = document.querySelector('#activeDeviceExplorerCard [onclick="handleDeleteActiveDevice()"]');
  if (renameDevBtn) renameDevBtn.style.display = isOwner ? 'inline-flex' : 'none';
  if (fullFsBtn) fullFsBtn.style.display = isOwner ? '' : 'none';
  if (liveBtn) liveBtn.style.display = isOwner ? '' : 'none';
  if (pauseBtn) {
    pauseBtn.style.display = isOwner ? '' : 'none';
    const isPaused = Boolean(device.syncPaused);
    pauseBtn.innerHTML = isPaused
      ? '<i data-lucide="play-circle"></i> Resume Sync'
      : '<i data-lucide="pause-circle"></i> Pause Sync';
    pauseBtn.style.color = isPaused ? 'var(--accent)' : '#f59e0b';
  }
  if (shareBtn) shareBtn.style.display = isOwner ? '' : 'none';
  if (delBtn) delBtn.style.display = isOwner ? '' : 'none';

  // If opened inside the Android App on this owner's Android device, immediately ensure 24/7 foreground service is bound
  if (isOwner && window.AndroidBridge && window.AndroidBridge.registerLiveWebSocketDevice && /android/i.test(device.platform || 'android')) {
    try {
      localStorage.setItem('private_server_active_dev_id', device.id);
      window.AndroidBridge.registerLiveWebSocketDevice(device.id, state.token);
    } catch (e) {}
  }

  const isPaused = Boolean(device.syncPaused);
  const isConnected = !isPaused && (device.connected || device.status === 'connected' || device.status === 'online');
  const badge = document.getElementById('activeDeviceBadge');
  badge.innerHTML = `<span class="${isConnected ? 'dot-live' : ''}" style="${!isConnected ? `background: ${isPaused ? '#f59e0b' : '#71717a'}; width: 7px; height: 7px; border-radius: 50%; display: inline-block;` : ''}"></span> ${isPaused ? 'Paused' : (isConnected ? 'Connected' : 'Not Connected')}`;
  badge.style.color = isPaused ? '#f59e0b' : (isConnected ? 'var(--accent)' : 'var(--text-tertiary)');

  const infoStrip = document.getElementById('activeDeviceInfoStrip');
  if (infoStrip) {
    const info = device.deviceInfo || {};
    const chips = [
      info.androidVersion || info.osVersion || info.os ? `OS: ${info.androidVersion || info.osVersion || info.os}` : '',
      info.model ? `Model: ${info.model}` : '',
      info.securityPatch ? `Security Patch: ${info.securityPatch}` : '',
      info.baseband ? `Baseband: ${info.baseband}` : '',
      info.kernel ? `Kernel: ${info.kernel}` : '',
      info.browser ? `Client: ${info.browser}` : '',
      info.hostname ? `Host: ${info.hostname}` : '',
      info.arch ? `Arch: ${info.arch}` : '',
      info.cpuCores ? `CPU: ${info.cpuCores} Cores` : '',
      info.ramGB ? `RAM: ${info.ramGB} GB` : '',
      info.internalStorage ? `Storage: ${info.internalStorage}` : (info.browserStorage ? `Storage: ${info.browserStorage}` : ''),
      info.gpu ? `GPU: ${info.gpu}` : '',
      info.battery ? `Battery: ${info.battery}` : '',
      info.screen ? `Screen: ${info.screen}` : '',
      info.ipv4 ? `IPv4: ${info.ipv4}` : '',
      info.ipv6 ? `IPv6: ${info.ipv6}` : '',
      info.macAddress ? `MAC: ${info.macAddress}` : '',
      info.networkType ? `Net: ${info.networkType}` : '',
      info.timezone ? `TZ: ${info.timezone}` : '',
      info.ip || device.linkedIp ? `Socket IP: ${info.ip || device.linkedIp}` : '',
      info.fingerprint ? `ID: ${info.fingerprint}` : ''
    ].filter(Boolean);
    infoStrip.innerHTML = chips.map(c => `<span class="badge mono" style="font-size: 11px;">${escapeHtml(c)}</span>`).join('');
  }

  pushAppHistory({ deviceId: device.id });
  renderDeviceBreadcrumbs();
  fetchDeviceFiles();
  loadDevices();
}

function handleDeviceSearch(val) {
  state.deviceSearchQuery = (val || '').trim();
  renderDeviceFilesList();
}

function renderDeviceBreadcrumbs() {
  const container = document.getElementById('deviceBreadcrumbs');
  if (!container) return;
  container.innerHTML = '';

  const rootSpan = document.createElement('span');
  rootSpan.className = `breadcrumb-item ${state.deviceCurrentPath === '/' ? 'active' : ''}`;
  rootSpan.textContent = state.activeDevice ? `${state.activeDevice.name} Root` : 'Device Root';
  rootSpan.onclick = () => {
    state.deviceCurrentPath = '/';
    state.deviceSearchQuery = '';
    const sEl = document.getElementById('deviceSearchInput');
    if (sEl) sEl.value = '';
    renderDeviceBreadcrumbs();
    fetchDeviceFiles();
  };
  container.appendChild(rootSpan);

  if (state.deviceCurrentPath !== '/') {
    const parts = state.deviceCurrentPath.split('/').filter(Boolean);
    let accum = '';
    parts.forEach((p, idx) => {
      accum += `/${p}`;
      const isLast = idx === parts.length - 1;
      const sep = document.createElement('span');
      sep.className = 'breadcrumb-separator';
      sep.textContent = '/';
      container.appendChild(sep);

      const span = document.createElement('span');
      span.className = `breadcrumb-item ${isLast ? 'active' : ''}`;
      span.textContent = p;
      const t = accum;
      span.onclick = () => {
        state.deviceCurrentPath = t;
        state.deviceSearchQuery = '';
        const sEl = document.getElementById('deviceSearchInput');
        if (sEl) sEl.value = '';
        renderDeviceBreadcrumbs();
        fetchDeviceFiles();
      };
      container.appendChild(span);
    });
  }
}

async function fetchDeviceFiles() {
  const container = document.getElementById('deviceFilesContainer');
  container.innerHTML = '<p style="color: var(--text-tertiary); font-size: 13px; padding: 12px 0;">Streaming live directory over WebSocket RPC...</p>';
  try {
    const res = await fetch(`/api/files?scope=device&deviceId=${encodeURIComponent(state.activeDeviceId)}&path=${encodeURIComponent(state.deviceCurrentPath)}`, {
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    const data = await res.json();
    state.deviceOffline = Boolean(data.offline);
    state.deviceOfflineMsg = data.message || '';
    state.deviceFiles = Array.isArray(data.items) ? data.items : [];
    renderDeviceFilesList();
  } catch (err) {
    container.innerHTML = '<p style="color: var(--danger);">Failed to stream live device directory.</p>';
  }
}

function renderDeviceFilesList() {
  const container = document.getElementById('deviceFilesContainer');
  if (!container) return;
  container.className = 'files-browser-root';
  container.innerHTML = '';

  if (state.deviceOffline) {
    container.innerHTML = `
      <div style="padding: 32px 14px; text-align: center; color: var(--text-tertiary); grid-column: 1 / -1;">
        <i data-lucide="wifi-off" style="width: 34px; height: 34px; margin-bottom: 10px; color: #f59e0b; opacity: 0.85;"></i>
        <p style="font-size: 14px; font-weight: 600; color: var(--text-primary); margin-bottom: 4px;">Device WebSocket Offline</p>
        <p style="font-size: 12.5px; max-width: 420px; margin: 0 auto; line-height: 1.5;">${escapeHtml(state.deviceOfflineMsg || 'This device is disconnected. Zero files are stored on the server — open the app / Sync Agent on that device to stream files live.')}</p>
      </div>
    `;
    initLucide();
    return;
  }

  const q = (state.deviceSearchQuery || '').toLowerCase();
  const filtered = state.deviceFiles.filter(item =>
    !q || item.name.toLowerCase().includes(q)
  );

  if (filtered.length === 0) {
    container.innerHTML = `
      <div style="padding: 32px 12px; text-align: center; color: var(--text-tertiary); grid-column: 1 / -1;">
        <i data-lucide="folder-open" style="width: 32px; height: 32px; margin-bottom: 8px; opacity: 0.6;"></i>
        <p style="font-size: 13px;">${q ? 'No matching files or folders in this directory.' : 'No files inside this live folder yet.'}</p>
        ${!q ? '<p style="font-size: 12px; color: var(--text-tertiary); margin-top: 4px;">Tap "Live Folder" on your phone/PC or upload files above (0 server storage).</p>' : ''}
      </div>
    `;
    initLucide();
    return;
  }

  const nonMedia = filtered.filter(i => i.isDirectory || (i.typeCategory !== 'image' && i.typeCategory !== 'video'));
  const mediaItems = filtered.filter(i => !i.isDirectory && (i.typeCategory === 'image' || i.typeCategory === 'video'));

  if (nonMedia.length > 0) {
    const cardsGrid = document.createElement('div');
    cardsGrid.className = 'files-grid';
    nonMedia.forEach(item => {
      const card = document.createElement('div');
      card.className = 'file-card';
      const iconType = item.isDirectory ? 'folder' : item.typeCategory;
      const iconSvg = getFileIconSvg(iconType);
      card.innerHTML = `
        <div class="file-thumbnail-box">
          <div class="file-card-icon ${iconType}">${iconSvg}</div>
        </div>
        <div class="file-info">
          <span class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
          <div class="file-meta">
            <span>${item.isDirectory ? 'Folder' : formatBytes(item.size)}</span>
            <span>${formatDate(item.mtime)}</span>
          </div>
        </div>
        <button class="file-card-menu-btn" onclick="openDeviceItemMenu(event, '${escapeHtml(item.name)}', ${item.isDirectory}, ${Boolean(item.isLiveMount)})">
          <i data-lucide="more-vertical"></i>
        </button>
      `;

      card.onclick = (e) => {
        if (e.target.closest('.file-card-menu-btn')) return;
        if (item.isDirectory) {
          state.deviceCurrentPath = state.deviceCurrentPath === '/' ? `/${item.name}` : `${state.deviceCurrentPath}/${item.name}`;
          state.deviceSearchQuery = '';
          const sEl = document.getElementById('deviceSearchInput');
          if (sEl) sEl.value = '';
          renderDeviceBreadcrumbs();
          fetchDeviceFiles();
        } else {
          previewDeviceItem(item.name, item.typeCategory, item);
        }
      };
      cardsGrid.appendChild(card);
    });
    container.appendChild(cardsGrid);
  }

  if (mediaItems.length > 0) {
    const mediaGrid = document.createElement('div');
    mediaGrid.className = 'media-photos-grid';
    mediaItems.forEach(item => {
      const thumbUrl = `/api/preview?scope=device&deviceId=${encodeURIComponent(state.activeDeviceId)}&path=${encodeURIComponent(state.deviceCurrentPath)}&name=${encodeURIComponent(item.name)}&token=${state.token}`;
      const tile = buildMediaPhotoTile(
        item,
        thumbUrl,
        () => previewDeviceItem(item.name, item.typeCategory, item),
        (ev) => openDeviceItemMenu(ev, item.name, false, Boolean(item.isLiveMount))
      );
      mediaGrid.appendChild(tile);
    });
    container.appendChild(mediaGrid);
    scheduleVideoThumbnails(mediaGrid);
  }
  initLucide();
}

async function handleDeviceFolderSync(files) {
  if (!files || files.length === 0) return;
  const list = Array.from(files);
  const relPaths = list.map(f => f.customRelPath || f.webkitRelativePath || f.name);
  const formData = new FormData();
  formData.append('scope', 'device');
  formData.append('deviceId', state.activeDeviceId);
  formData.append('path', state.deviceCurrentPath);
  formData.append('relativePaths', JSON.stringify(relPaths));

  list.forEach((f, idx) => {
    formData.append('files', f, relPaths[idx]);
  });

  try {
    await uploadWithProgress('/api/upload', formData, `Syncing ${list.length} item(s) to ${state.activeDevice?.name || 'device'}`);
    showToast(`Folder synchronized (${list.length} files)!`, 'success');
    fetchDeviceFiles();
    loadDevices();
  } catch (err) {
    if (err.message !== 'Upload cancelled') {
      showToast('Sync error: ' + err.message, 'error');
    }
  } finally {
    document.getElementById('deviceFolderInput').value = '';
  }
}

async function handleDeviceFilesUpload(files) {
  if (!files || files.length === 0) return;
  const list = Array.from(files);
  const formData = new FormData();
  formData.append('scope', 'device');
  formData.append('deviceId', state.activeDeviceId);
  formData.append('path', state.deviceCurrentPath);
  list.forEach(f => formData.append('files', f, f.name));

  const label = list.length === 1 ? `Uploading ${list[0].name}` : `Uploading ${list.length} device file(s)`;
  try {
    await uploadWithProgress('/api/upload', formData, label);
    showToast(`Uploaded ${list.length} file(s)!`, 'success');
    fetchDeviceFiles();
    loadDevices();
  } catch (err) {
    if (err.message !== 'Upload cancelled') {
      showToast('Upload error: ' + err.message, 'error');
    }
  } finally {
    document.getElementById('deviceFileInput').value = '';
  }
}

function handleDeleteActiveDevice() {
  if (!state.activeDeviceId || !state.activeDevice) return;
  showConfirmDialog('Dislink Device', `Dislink "${state.activeDevice.name}"? Syncing will stop until re-authenticated.`, 'Dislink Device', async () => {
    const res = await fetch(`/api/devices/${encodeURIComponent(state.activeDeviceId)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    if (res.ok) {
      if (localStorage.getItem('private_server_active_dev_id') === state.activeDeviceId) {
        localStorage.removeItem('private_server_active_dev_id');
      }
      showToast('Device dislinked', 'success');
      document.getElementById('activeDeviceExplorerCard').style.display = 'none';
      state.activeDeviceId = null;
      state.activeDevice = null;
      loadDevices();
    } else {
      const err = await res.json();
      showToast(err.error || 'Failed to dislink device', 'error');
    }
  });
}

function openDeviceItemMenu(e, name, isDir, isLiveMount = false) {
  e.stopPropagation();
  closeContextMenu();
  const popover = document.getElementById('contextMenuPopover');
  const atRootMount = Boolean(isLiveMount);
  popover.innerHTML = `
    ${!isDir ? `<button class="context-menu-item" onclick="window.open('/api/download?scope=device&deviceId=${encodeURIComponent(state.activeDeviceId)}&path=${encodeURIComponent(state.deviceCurrentPath)}&name=${encodeURIComponent(name)}&token=${state.token}', '_blank')">
      <i data-lucide="download"></i> Download
    </button>` : ''}
    ${!atRootMount ? `<button class="context-menu-item" onclick="openDeviceRenameModal('${escapeHtml(name)}')">
      <i data-lucide="edit"></i> Rename
    </button>` : ''}
    <button class="context-menu-item ${atRootMount ? '' : 'danger'}" onclick="deleteDeviceFile('${escapeHtml(name)}', ${atRootMount})" style="${atRootMount ? 'color: #f59e0b;' : ''}">
      <i data-lucide="${atRootMount ? 'unlink' : 'trash-2'}"></i> ${atRootMount ? 'Remove Live Folder (Keep Files)' : 'Delete from Device'}
    </button>
  `;
  popover.style.display = 'flex';
  const rect = e.currentTarget.getBoundingClientRect();
  popover.style.top = `${rect.bottom + 4}px`;
  popover.style.left = `${Math.min(rect.left, window.innerWidth - 220)}px`;
  initLucide();
}

function openDeviceRenameModal(oldName) {
  state.renamingDeviceItem = true;
  openRenameModal(oldName);
}

async function previewDeviceItem(name, typeCategory, itemMeta = null) {
  await openUniversalPreview({
    scope: 'device',
    path: state.deviceCurrentPath,
    deviceId: state.activeDeviceId,
    name,
    typeCategory,
    itemMeta
  });
}

async function deleteDeviceFile(name, isMountRemoval = false) {
  closeContextMenu();
  const title = isMountRemoval ? 'Remove Live Folder' : 'Delete Live File';
  const msg = isMountRemoval
    ? `Stop streaming "${name}"? Your original folder and files on the phone/PC will NOT be deleted.`
    : `Permanently delete "${name}" from the connected device?`;
  const btnText = isMountRemoval ? 'Remove Folder' : 'Delete';

  showConfirmDialog(title, msg, btnText, async () => {
    const res = await fetch('/api/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
      body: JSON.stringify({ scope: 'device', deviceId: state.activeDeviceId, path: state.deviceCurrentPath, name })
    });
    if (res.ok) {
      showToast(isMountRemoval ? 'Live folder removed (files kept safe)' : 'Deleted from live device', 'success');
      fetchDeviceFiles();
    } else {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Operation failed', 'error');
    }
  });
}

let shareDeviceSelectedEmails = [];

async function openDeviceShareModal() {
  document.getElementById('shareDeviceUserSearch').value = '';
  shareDeviceSelectedEmails = (state.activeDevice?.allowedUsers || []).filter(x => x !== '*' && x !== state.activeDevice?.ownerEmail);
  await fetchDirectoryUsers();
  renderDirectoryUserList('shareDeviceUsersList', 'share-device-user-chk', '', shareDeviceSelectedEmails);
  openModal('shareDeviceModal');
}

function filterShareDeviceUsers(val) {
  const checked = Array.from(document.querySelectorAll('.share-device-user-chk:checked')).map(el => el.value);
  shareDeviceSelectedEmails = Array.from(new Set([...shareDeviceSelectedEmails, ...checked]));
  renderDirectoryUserList('shareDeviceUsersList', 'share-device-user-chk', val, shareDeviceSelectedEmails);
}

async function handleSaveDevicePermissions(e) {
  e.preventDefault();
  const checked = Array.from(document.querySelectorAll('.share-device-user-chk:checked')).map(el => el.value);
  const allowedUsers = Array.from(new Set(checked));

  const res = await fetch(`/api/devices/${encodeURIComponent(state.activeDeviceId)}/permissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ allowedUsers })
  });
  if (res.ok) {
    const data = await res.json();
    if (data.device) state.activeDevice = data.device;
    closeModal('shareDeviceModal');
    showToast('Device file manager access updated', 'success');
    loadDevices();
  } else {
    const err = await res.json();
    showToast(err.error || 'Failed to share device', 'error');
  }
}

function initDeviceLiveStream() {
  if (!state.token) return;
  if (state.deviceEventSource) {
    try { state.deviceEventSource.close(); } catch (e) {}
  }
  try {
    const es = new EventSource(`/api/devices/events?token=${encodeURIComponent(state.token)}`);
    es.addEventListener('device_sync', () => {
      if (state.currentScope === 'devices') {
        loadDevices();
        if (state.activeDeviceId) fetchDeviceFiles();
      } else if (state.currentScope === 'shared_with_me') {
        loadSharedWithMe();
        if (state.activeDeviceId) fetchDeviceFiles();
      }
    });
    es.addEventListener('device_heartbeat', (ev) => {
      try {
        const d = JSON.parse(ev.data || '{}');
        if (state.activeDeviceId && d.deviceId === state.activeDeviceId) {
          const badge = document.getElementById('activeDeviceBadge');
          if (badge) {
            const isConn = Boolean(d.connected);
            badge.innerHTML = `<span class="${isConn ? 'dot-live' : ''}" style="${!isConn ? 'background: #71717a; width: 7px; height: 7px; border-radius: 50%; display: inline-block;' : ''}"></span> ${isConn ? 'Connected' : 'Not Connected'}`;
            badge.style.color = isConn ? 'var(--accent)' : 'var(--text-tertiary)';
          }
          if (state.deviceOffline !== !d.connected) {
            fetchDeviceFiles();
          }
        }
      } catch (e) {}
      if (state.currentScope === 'devices') loadDevices();
      else if (state.currentScope === 'shared_with_me') loadSharedWithMe();
    });
    es.addEventListener('device_removed', () => {
      if (state.currentScope === 'devices') loadDevices();
    });
    es.addEventListener('chat_message', (ev) => {
      try {
        const d = JSON.parse(ev.data || '{}');
        if (d.kind === 'group_updated' && d.thread) {
          loadChatThreads();
          if (state.activeChatThread && state.activeChatThread.id === d.chatId) {
            state.activeChatThread = { ...state.activeChatThread, ...d.thread };
            renderActiveChatHeader(state.activeChatThread);
            applyGroupComposerPermission(state.activeChatThread);
            if (document.getElementById('groupSettingsModal')?.classList.contains('active')) {
              renderGroupSettingsModalContent(state.activeChatThread);
            }
          }
          return;
        }
        if (d.kind === 'thread_deleted' && d.chatId) {
          state.chatThreads = (state.chatThreads || []).filter(t => t.id !== d.chatId);
          updateChatUnreadBadges(state.chatThreads);
          if (state.activeChatThread && state.activeChatThread.id === d.chatId) {
            backToChatThreadList();
          } else {
            loadChatThreads();
          }
          return;
        }
        if (d.kind === 'messages_deleted' && Array.isArray(d.ids)) {
          if (state.activeChatThread && d.chatId === state.activeChatThread.id) {
            d.ids.forEach(id => {
              const el = document.querySelector(`[data-chat-msg-id="${id}"]`);
              if (el) el.remove();
            });
          }
          loadChatThreads();
          return;
        }
        if (d.kind === 'receipt' && d.msgId && d.deliveryStatus) {
          const tickEl = document.querySelector(`[data-chat-msg-id="${d.msgId}"] .chat-tick-svg`);
          if (tickEl) {
            tickEl.outerHTML = renderChatTickHtml(d.deliveryStatus);
          }
          return;
        }
        if (d.kind === 'message') {
          const isActiveVisibleChat = (
            state.currentScope === 'chat' &&
            !document.hidden &&
            state.activeChatThread &&
            d.chatId === state.activeChatThread.id
          );
          if (isActiveVisibleChat && d.message) {
            if (state.chatKeyPair) appendIncomingEncryptedMessage(d.message);
            if (d.message.senderEmail?.toLowerCase() !== state.user?.email?.toLowerCase()) {
              markActiveChatThreadRead(d.chatId);
            }
          }
          loadChatThreads();
        }
      } catch (e) {}
    });
    state.deviceEventSource = es;
  } catch (e) {}
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToUint8Array(b64) {
  const bin = atob(b64 || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function resolveBrowserDirHandle(rootHandle, subPath, createMissing = false) {
  let cur = rootHandle;
  const parts = String(subPath || '/').split('/').filter(p => p && p !== '.' && p !== '..');
  for (const seg of parts) {
    cur = await cur.getDirectoryHandle(seg, { create: createMissing });
  }
  return cur;
}

async function countBrowserDirStats(dirHandle) {
  let totalFiles = 0;
  let totalBytes = 0;
  async function walk(cur) {
    for await (const [name, entry] of cur.entries()) {
      if (name.startsWith('.')) continue;
      if (entry.kind === 'directory') await walk(entry);
      else {
        totalFiles++;
        try {
          const f = await entry.getFile();
          totalBytes += f.size;
        } catch (e) {}
      }
    }
  }
  await walk(dirHandle);
  return { totalFiles, totalBytes, lastSync: new Date().toISOString() };
}

async function resolveBrowserMountPath(mounts, subPath, createMissing = false) {
  const parts = String(subPath || '/').split('/').filter(p => p && p !== '.' && p !== '..');
  if (parts.length === 0) return { isRoot: true, dir: null };
  const mountName = parts[0];
  const mount = mounts.find(m => m.name === mountName);
  if (!mount) throw new Error(`Live folder "${mountName}" not found`);
  let cur = mount.handle;
  for (let i = 1; i < parts.length; i++) {
    cur = await cur.getDirectoryHandle(parts[i], { create: createMissing });
  }
  return { isRoot: false, mount, dir: cur };
}

async function addBrowserLiveMount(deviceId, dirHandle) {
  if (!state.browserLiveMounts.has(deviceId)) state.browserLiveMounts.set(deviceId, []);
  const mounts = state.browserLiveMounts.get(deviceId);
  for (const m of mounts) {
    try {
      if (typeof m.handle.isSameEntry === 'function' && await m.handle.isSameEntry(dirHandle)) {
        return mounts;
      }
    } catch (e) {}
  }
  const baseName = (dirHandle.name || 'Folder').replace(/\//g, '_');
  let name = baseName;
  let suffix = 2;
  while (mounts.some(m => m.name.toLowerCase() === name.toLowerCase())) {
    name = `${baseName} (${suffix})`;
    suffix++;
  }
  mounts.push({ name, handle: dirHandle });
  return mounts;
}

async function countBrowserMountsStats(mounts) {
  let totalFiles = 0;
  let totalBytes = 0;
  for (const m of mounts) {
    const s = await countBrowserDirStats(m.handle);
    totalFiles += s.totalFiles;
    totalBytes += s.totalBytes;
  }
  return { totalFiles, totalBytes, liveFoldersCount: mounts.length, lastSync: new Date().toISOString() };
}

async function startBrowserDirectoryWebSocketRpc(deviceId, dirHandle) {
  if (!state.token || !deviceId || !dirHandle) return;
  const mounts = await addBrowserLiveMount(deviceId, dirHandle);

  // If browser WebSocket already open for this device, simply send updated stats (no reconnect blip!)
  const existingWs = state.browserLiveSockets.get(deviceId);
  if (existingWs && existingWs.readyState === WebSocket.OPEN) {
    try {
      const stats = await countBrowserMountsStats(mounts);
      existingWs.send(JSON.stringify({ op: 'stats', data: { stats } }));
    } catch (e) {}
    return existingWs;
  }
  if (existingWs) {
    try { existingWs.close(); } catch (e) {}
  }

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws/device-rpc?deviceId=${encodeURIComponent(deviceId)}&token=${encodeURIComponent(state.token)}`;
  const activeWrites = new Map();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    state.browserLiveSockets.set(deviceId, ws);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch (e) {}
        reject(new Error('WebSocket connection timeout'));
      }
    }, 8000);

    ws.onopen = async () => {
      clearTimeout(timer);
      try {
        const curMounts = state.browserLiveMounts.get(deviceId) || mounts;
        const stats = await countBrowserMountsStats(curMounts);
        ws.send(JSON.stringify({ op: 'hello', data: { stats } }));
      } catch (e) {}
      if (!settled) {
        settled = true;
        resolve(ws);
      }
    };

    ws.onerror = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error('Browser WebSocket connection failed'));
      }
    };

    ws.onclose = () => {
      if (state.browserLiveSockets.get(deviceId) === ws) {
        state.browserLiveSockets.delete(deviceId);
      }
      for (const w of activeWrites.values()) {
        try { w.abort(); } catch (e) {}
      }
      activeWrites.clear();
    };

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.op !== 'req' || !msg.id || !msg.method) return;
      const sendRes = (ok, data, error) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(ok ? { op: 'res', id: msg.id, ok: true, data } : { op: 'res', id: msg.id, ok: false, error }));
        }
      };

      try {
        const p = msg.params || {};
        const curMounts = state.browserLiveMounts.get(deviceId) || [];
        if (msg.method === 'ping') {
          return sendRes(true, { pong: true, time: Date.now() });
        }
        if (msg.method === 'list') {
          const resolved = await resolveBrowserMountPath(curMounts, p.path || '/', false);
          if (resolved.isRoot) {
            const items = curMounts.map(m => ({
              name: m.name,
              isDirectory: true,
              size: 0,
              mtime: new Date().toISOString(),
              isLiveMount: true
            }));
            return sendRes(true, { items });
          }
          const items = [];
          for await (const [name, entry] of resolved.dir.entries()) {
            if (name.startsWith('.')) continue;
            if (entry.kind === 'directory') {
              items.push({ name, isDirectory: true, size: 0, mtime: new Date().toISOString() });
            } else {
              const f = await entry.getFile();
              items.push({ name, isDirectory: false, size: f.size, mtime: new Date(f.lastModified || Date.now()).toISOString() });
            }
          }
          return sendRes(true, { items });
        }
        if (msg.method === 'delete') {
          const resolved = await resolveBrowserMountPath(curMounts, p.path || '/', false);
          if (resolved.isRoot) {
            const idx = curMounts.findIndex(m => m.name === p.name);
            if (idx === -1) return sendRes(false, null, 'Live folder mount not found');
            curMounts.splice(idx, 1);
            return sendRes(true, { deleted: true, unmounted: true });
          }
          await resolved.dir.removeEntry(p.name, { recursive: true });
          return sendRes(true, { deleted: true });
        }

        const resolved = await resolveBrowserMountPath(curMounts, p.path || '/', ['mkdir', 'write_begin'].includes(msg.method));
        if (resolved.isRoot) {
          return sendRes(false, null, 'Open one of the Live Folders first to create or edit items inside it');
        }
        const dir = resolved.dir;

        if (msg.method === 'stat') {
          try {
            const fh = await dir.getFileHandle(p.name, { create: false });
            const f = await fh.getFile();
            return sendRes(true, { exists: true, isDirectory: false, size: f.size, mtime: new Date(f.lastModified || Date.now()).toISOString() });
          } catch (e) {
            try {
              await dir.getDirectoryHandle(p.name, { create: false });
              return sendRes(true, { exists: true, isDirectory: true, size: 0, mtime: new Date().toISOString() });
            } catch (e2) {
              return sendRes(true, { exists: false });
            }
          }
        }
        if (msg.method === 'read_chunk') {
          const fh = await dir.getFileHandle(p.name, { create: false });
          const f = await fh.getFile();
          const offset = Math.max(0, Number(p.offset) || 0);
          const len = Math.min(1024 * 1024, Math.max(1, Number(p.length) || (256 * 1024)));
          if (offset >= f.size) return sendRes(true, { dataB64: '', bytesRead: 0, totalSize: f.size, eof: true });
          const end = Math.min(f.size, offset + len);
          const ab = await f.slice(offset, end).arrayBuffer();
          return sendRes(true, { dataB64: arrayBufferToBase64(ab), bytesRead: ab.byteLength, totalSize: f.size, eof: end >= f.size });
        }
        if (msg.method === 'mkdir') {
          await dir.getDirectoryHandle(p.name, { create: true });
          return sendRes(true, { created: true });
        }
        if (msg.method === 'rename') {
          try {
            const fh = await dir.getFileHandle(p.oldName, { create: false });
            if (typeof fh.move === 'function') {
              await fh.move(p.newName);
            } else {
              const f = await fh.getFile();
              const newFh = await dir.getFileHandle(p.newName, { create: true });
              const w = await newFh.createWritable();
              await w.write(await f.arrayBuffer());
              await w.close();
              await dir.removeEntry(p.oldName);
            }
            return sendRes(true, { renamed: true });
          } catch (e) {
            return sendRes(false, null, 'Browser rename failed: ' + e.message);
          }
        }
        if (msg.method === 'write_begin') {
          const fh = await dir.getFileHandle(p.name, { create: true });
          const writable = await fh.createWritable();
          activeWrites.set(p.uploadId, writable);
          return sendRes(true, { ready: true });
        }
        if (msg.method === 'write_chunk') {
          const writable = activeWrites.get(p.uploadId);
          if (!writable) return sendRes(false, null, 'Upload session missing');
          await writable.write(base64ToUint8Array(p.dataB64));
          return sendRes(true, { written: 1 });
        }
        if (msg.method === 'write_end') {
          const writable = activeWrites.get(p.uploadId);
          if (!writable) return sendRes(false, null, 'Upload session missing');
          activeWrites.delete(p.uploadId);
          await writable.close();
          return sendRes(true, { saved: true });
        }
        if (msg.method === 'write_abort') {
          const writable = activeWrites.get(p.uploadId);
          if (writable) {
            activeWrites.delete(p.uploadId);
            try { await writable.abort(); } catch (e) {}
          }
          return sendRes(true, { aborted: true });
        }
        return sendRes(false, null, 'Unsupported RPC method: ' + msg.method);
      } catch (err) {
        return sendRes(false, null, err.message || 'Browser RPC error');
      }
    };
  });
}

async function triggerDeviceFullFileManager() {
  if (!state.activeDeviceId) return;
  if (window.AndroidBridge && window.AndroidBridge.requestFullFileAccess) {
    localStorage.setItem('private_server_active_dev_id', state.activeDeviceId);
    window.AndroidBridge.requestFullFileAccess(state.activeDeviceId, state.token);
    return;
  }

  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(state.activeDeviceId)}/start-local-agent`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    const data = await res.json();
    if (res.ok && data.started) {
      showToast(data.message || 'Full PC File Manager connected 24/7 in background!', 'success');
      fetchDeviceFiles();
      loadDevices();
      return;
    }
    if (data.remote) {
      window.open(`/api/devices/download-agent?deviceId=${encodeURIComponent(state.activeDeviceId)}&token=${encodeURIComponent(state.token)}`, '_blank');
      showToast('Download started! Extract ZIP & double-click Start-Live-Background.vbs (or Install-Autostart.bat) so Full PC File Manager runs 24/7 even when browser closes.', 'info');
      return;
    }
    showToast(data.error || 'Could not start Full File Manager', 'error');
  } catch (err) {
    showToast('Failed to start 24/7 Full File Manager: ' + err.message, 'error');
  }
}

async function triggerDeviceFolderSync() {
  if (!state.activeDeviceId) return;
  if (window.AndroidBridge && window.AndroidBridge.pickFolder) {
    localStorage.setItem('private_server_active_dev_id', state.activeDeviceId);
    window.AndroidBridge.pickFolder(`device_sync:${state.activeDeviceId}:${state.deviceCurrentPath || '/'}:${state.token}`);
    return;
  }
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      let dirHandle;
      try {
        dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      } catch (rwErr) {
        if (rwErr && rwErr.name === 'AbortError') return;
        dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      }
      await startBrowserDirectoryWebSocketRpc(state.activeDeviceId, dirHandle);
      showToast(`Live Folder "${dirHandle.name}" active while this browser tab is open. Use "Full File Manager" for 24/7 background access even if browser closes.`, 'success');
      fetchDeviceFiles();
      loadDevices();
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      showToast('Live Folder connection failed: ' + (err.message || err), 'error');
      return;
    }
  }
  showToast('Tap "Full File Manager" to run the 24/7 background File Manager service.', 'info');
}

function openDeviceNewFolderModal() {
  if (!state.activeDeviceId) return;
  state.creatingDeviceFolder = true;
  openNewFolderModal();
}

// Native Android Folder Picker & Upload Progress Callbacks
window.onAndroidFolderSelected = function (mode, fileCount, totalBytes, summaryText) {
  if (mode === 'backup') {
    state.androidBackupStats = { fileCount, totalBytes };
    updateBackupPreflightUI(fileCount, totalBytes, summaryText);
    showToast(`Folder added: ${fileCount} files (${formatBytes(totalBytes)})`, 'success');
  } else if (mode.startsWith('device_sync:')) {
    showToast(`Live syncing ${fileCount} files from folder...`, 'info');
  } else if (mode.startsWith('upload:')) {
    showToast(`Uploading folder (${fileCount} files)...`, 'info');
  }
};

window.onAndroidUploadProgress = function (mode, uploadedBytes, totalBytes, speedBps, etaSec, filesDone, totalFiles, currentFile) {
  if (mode === 'backup') {
    const pct = totalBytes > 0 ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 100)) : 0;
    document.getElementById('activeBackupFill').style.width = `${pct}%`;
    document.getElementById('activeBackupPercent').textContent = `${pct}%`;
    document.getElementById('statUploadedSize').textContent = `${formatBytes(uploadedBytes)} / ${formatBytes(totalBytes)}`;
    document.getElementById('statUploadSpeed').textContent = `${(speedBps / (1024 * 1024)).toFixed(1)} MB/s`;
    document.getElementById('statEstimatedTime').textContent = etaSec > 60 ? `${Math.floor(etaSec / 60)}m ${etaSec % 60}s` : `${etaSec}s`;
    document.getElementById('statFilesTransferred').textContent = `${filesDone} / ${totalFiles}`;
    const fileEl = document.getElementById('activeBackupFile');
    if (fileEl && currentFile) fileEl.textContent = currentFile;
  }
};

window.onAndroidUploadComplete = function (mode, ok, message) {
  if (mode === 'backup') {
    if (ok) {
      document.getElementById('statEstimatedTime').textContent = 'Done';
      showToast(message || 'Backup completed!', 'success');
      setTimeout(() => { document.getElementById('liveBackupProgressCard').style.display = 'none'; }, 3500);
      loadBackupsList();
    } else {
      showToast(message || 'Backup failed', 'error');
    }
  } else if (mode.startsWith('device_sync:') || mode.startsWith('full_storage:')) {
    showToast(message || 'Live device connection active!', ok ? 'success' : 'error');
    fetchDeviceFiles();
    loadDevices();
  } else if (mode.startsWith('upload:')) {
    showToast(message || 'Folder uploaded!', ok ? 'success' : 'error');
    fetchFiles();
    fetchSystemStats();
  }
};

// --- MOBILE CONNECTION MODAL (WIFI / HOTSPOT / REMOTE ANYWHERE) ---
async function openMobilePreviewModal() {
  let info = { mobileUrl: window.location.origin, remoteUrl: null, hotspotUrl: null, lanUrl: null, usbUrl: 'http://127.0.0.1:8081' };
  try {
    const res = await fetch('/api/server-info');
    if (res.ok) info = await res.json();
  } catch (e) {}

  document.getElementById('mobileUrlInput').value = info.remoteUrl || info.mobileUrl || window.location.origin;
  const listEl = document.getElementById('mobileAllUrlsList');
  if (listEl) {
    const entries = [
      info.remoteUrl ? { label: 'Remote Anywhere (HTTPS)', url: info.remoteUrl } : null,
      info.hotspotUrl ? { label: 'Hotspot Wi-Fi', url: info.hotspotUrl } : null,
      info.lanUrl ? { label: 'LAN Wi-Fi', url: info.lanUrl } : null,
      info.usbUrl ? { label: 'USB Bridge', url: info.usbUrl } : null
    ].filter(Boolean);
    listEl.innerHTML = entries.map(e => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 10px;background:var(--bg-subtle);border:1px solid var(--border);border-radius:8px;cursor:pointer;" onclick="navigator.clipboard?.writeText('${escapeHtml(e.url)}').then(()=>showToast('Copied link','success'))">
        <span style="color:var(--text-secondary);white-space:nowrap;">${escapeHtml(e.label)}</span>
        <code class="mono" style="color:var(--accent);word-break:break-all;text-align:right;">${escapeHtml(e.url)}</code>
      </div>
    `).join('');
  }

  openModal('mobilePreviewModal');
}

function copyMobileUrl() {
  const url = document.getElementById('mobileUrlInput').value;
  navigator.clipboard.writeText(url).then(() => {
    showToast('Link copied', 'success');
  });
}

// --- ACTIVE MULTI-DEVICE LOGIN SESSIONS ---
async function openActiveSessionsModal() {
  openModal('activeSessionsModal');
  await loadActiveSessions();
}

async function loadActiveSessions() {
  const listEl = document.getElementById('activeSessionsList');
  if (!listEl) return;
  listEl.innerHTML = '<div style="padding:12px;color:var(--text-tertiary);">Loading sessions...</div>';
  try {
    const res = await fetch('/api/auth/sessions', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.status === 401) { handleLogout(); return; }
    const data = await res.json();
    const sessions = data.sessions || [];
    if (sessions.length === 0) {
      listEl.innerHTML = '<div style="padding:12px;color:var(--text-tertiary);">No active sessions</div>';
      return;
    }
    listEl.innerHTML = sessions.map(s => `
      <div class="audit-log-row" style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
        <div style="min-width:0;">
          <div style="font-weight:600;color:var(--text-primary);">
            ${escapeHtml(s.deviceLabel || 'Device')}
            ${s.isCurrent ? '<span class="badge active" style="margin-left:6px;">Current</span>' : ''}
          </div>
          <div class="mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px;">
            IP: ${escapeHtml(s.ip || '')} · Active: ${new Date(s.lastActiveAt).toLocaleString()}
          </div>
        </div>
        <button type="button" class="btn-secondary" style="height:30px;padding:0 10px;font-size:12px;color:var(--danger);flex-shrink:0;" onclick="revokeSingleSession('${escapeHtml(s.sid)}', ${s.isCurrent})">
          End Session
        </button>
      </div>
    `).join('');
  } catch (e) {
    listEl.innerHTML = '<div style="padding:12px;color:var(--danger);">Failed to load sessions</div>';
  }
}

async function revokeSingleSession(sid, isCurrent) {
  const res = await fetch(`/api/auth/sessions/${encodeURIComponent(sid)}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${state.token}` }
  });
  if (res.ok) {
    showToast('Session ended', 'success');
    if (isCurrent) {
      closeModal('activeSessionsModal');
      handleLogout();
      return;
    }
    loadActiveSessions();
  }
}

async function revokeAllOtherSessions() {
  const res = await fetch('/api/auth/sessions/revoke-others', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${state.token}` }
  });
  if (res.ok) {
    const data = await res.json();
    showToast(`Ended ${data.revokedCount || 0} other session(s)`, 'success');
    loadActiveSessions();
  }
}

// --- STANDARD FILE & FOLDER UPLOAD (RECURSIVE FOLDER MAP PRESERVED) ---
function toggleUploadMenu(e) {
  e.stopPropagation();
  const menu = document.getElementById('uploadDropdownMenu');
  if (menu) menu.style.display = menu.style.display === 'flex' ? 'none' : 'flex';
}

function toggleMobileUploadMenu(e) {
  e.stopPropagation();
  const menu = document.getElementById('mobileUploadDropdownMenu');
  if (menu) menu.style.display = menu.style.display === 'flex' ? 'none' : 'flex';
}

function triggerFilesUpload() {
  const menu = document.getElementById('uploadDropdownMenu');
  if (menu) menu.style.display = 'none';
  const mobileMenu = document.getElementById('mobileUploadDropdownMenu');
  if (mobileMenu) mobileMenu.style.display = 'none';
  document.getElementById('fileInput').click();
}

async function triggerFolderUpload() {
  const menu = document.getElementById('uploadDropdownMenu');
  if (menu) menu.style.display = 'none';
  const mobileMenu = document.getElementById('mobileUploadDropdownMenu');
  if (mobileMenu) mobileMenu.style.display = 'none';
  if (window.AndroidBridge && window.AndroidBridge.pickFolder) {
    window.AndroidBridge.pickFolder(`upload:${state.currentScope}:${state.currentPath || '/'}:${state.token}`);
    return;
  }
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      const files = await walkDirectoryHandle(dirHandle, dirHandle.name, []);
      if (files.length > 0) {
        handleStandardUpload(files, true);
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  document.getElementById('folderInput').click();
}

// Fallback legacy trigger
function triggerFileUpload() {
  triggerFilesUpload();
}

function cancelActiveUpload() {
  if (state.activeUploadXhr) {
    try { state.activeUploadXhr.abort(); } catch (e) {}
    state.activeUploadXhr = null;
  }
  const hud = document.getElementById('globalUploadHud');
  if (hud) hud.style.display = 'none';
}

function uploadWithProgress(url, formData, label = 'Uploading...') {
  return new Promise((resolve, reject) => {
    const hud = document.getElementById('globalUploadHud');
    const titleEl = document.getElementById('hudUploadTitle');
    const pctEl = document.getElementById('hudUploadPercent');
    const barEl = document.getElementById('hudUploadBar');
    const loadedEl = document.getElementById('hudUploadLoaded');
    const remEl = document.getElementById('hudUploadRemaining');
    const speedEl = document.getElementById('hudUploadSpeed');
    const etaEl = document.getElementById('hudUploadEta');

    if (hud) {
      hud.style.display = 'block';
      titleEl.textContent = label;
      pctEl.textContent = '0%';
      barEl.style.width = '0%';
      loadedEl.textContent = '0 B / ...';
      remEl.textContent = '...';
      speedEl.textContent = '0 MB/s';
      etaEl.textContent = '...';
    }

    const startTs = performance.now();
    let lastTs = startTs;
    let lastLoaded = 0;
    let emaBps = state.measuredBps || 0;

    const xhr = new XMLHttpRequest();
    state.activeUploadXhr = xhr;
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable || !hud) return;
      const now = performance.now();
      const dt = Math.max(0.08, (now - lastTs) / 1000);
      const deltaBytes = Math.max(0, ev.loaded - lastLoaded);
      if (deltaBytes > 0) {
        const instBps = deltaBytes / dt;
        emaBps = emaBps ? (emaBps * 0.65 + instBps * 0.35) : instBps;
        lastTs = now;
        lastLoaded = ev.loaded;
      }

      const pct = ev.total > 0 ? Math.min(100, Math.round((ev.loaded / ev.total) * 100)) : 0;
      const remBytes = Math.max(0, ev.total - ev.loaded);
      pctEl.textContent = `${pct}%`;
      barEl.style.width = `${pct}%`;
      loadedEl.textContent = `${formatBytes(ev.loaded)} / ${formatBytes(ev.total)}`;
      remEl.textContent = formatBytes(remBytes);

      if (emaBps > 0) {
        speedEl.textContent = `${(emaBps / (1024 * 1024)).toFixed(2)} MB/s`;
        const etaSec = Math.max(0, Math.round(remBytes / emaBps));
        etaEl.textContent = etaSec >= 60 ? `${Math.floor(etaSec / 60)}m ${etaSec % 60}s` : `${etaSec}s`;
      }
    };

    const cleanup = () => {
      state.activeUploadXhr = null;
      if (hud) hud.style.display = 'none';
    };

    xhr.onload = () => {
      cleanup();
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.error || `Upload failed (${xhr.status})`));
      }
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('Network connection interrupted during upload'));
    };

    xhr.onabort = () => {
      cleanup();
      showToast('Upload cancelled', 'info');
      reject(new Error('Upload cancelled'));
    };

    xhr.send(formData);
  });
}

async function handleStandardUpload(files, isFolder = false) {
  if (!files || files.length === 0) return;
  const list = Array.from(files);
  const relPaths = list.map(f => f.customRelPath || f.webkitRelativePath || f.name);

  // Split huge multi-hundred-file folder uploads into clean batches to prevent network/multer exhaustion
  const MAX_BATCH_FILES = 40;
  const MAX_BATCH_BYTES = 120 * 1024 * 1024;
  const batches = [];
  let curBatch = [];
  let curBytes = 0;

  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    const sz = f.size || 0;
    if (curBatch.length > 0 && (curBatch.length >= MAX_BATCH_FILES || curBytes + sz > MAX_BATCH_BYTES)) {
      batches.push(curBatch);
      curBatch = [];
      curBytes = 0;
    }
    curBatch.push({ file: f, rel: relPaths[i] });
    curBytes += sz;
  }
  if (curBatch.length > 0) batches.push(curBatch);

  let uploadedCount = 0;
  try {
    for (let b = 0; b < batches.length; b++) {
      const batch = batches[b];
      const formData = new FormData();
      formData.append('scope', state.currentScope);
      formData.append('path', state.currentPath);
      formData.append('relativePaths', JSON.stringify(batch.map(x => x.rel)));

      if (state.currentScope === 'shared_with_me' && state.sharedWithMeFolder) {
        formData.append('ownerEmail', state.sharedWithMeFolder.owner);
        formData.append('folderPath', state.sharedWithMeFolder.folderPath);
      }

      batch.forEach(x => {
        formData.append('files', x.file, x.rel);
      });

      const batchPrefix = batches.length > 1 ? `[Batch ${b + 1}/${batches.length}] ` : '';
      const label = isFolder
        ? `${batchPrefix}Uploading folder (${uploadedCount + batch.length}/${list.length} items)`
        : (list.length === 1 ? `Uploading ${list[0].name}` : `${batchPrefix}Uploading ${uploadedCount + batch.length}/${list.length} files`);

      await uploadWithProgress('/api/upload', formData, label);
      uploadedCount += batch.length;
    }

    showToast(isFolder ? `Folder uploaded with ${uploadedCount} files!` : `Uploaded ${uploadedCount} file(s)!`, 'success');
    await fetchFiles();
    fetchSystemStats();
  } catch (err) {
    if (uploadedCount > 0) fetchFiles();
    if (err.message !== 'Upload cancelled') {
      showToast('Upload error: ' + err.message, 'error');
    }
  } finally {
    document.getElementById('fileInput').value = '';
    document.getElementById('folderInput').value = '';
  }
}

function handleFileSelect(files) {
  handleStandardUpload(files, false);
}

function handleDragOver(e) { e.preventDefault(); document.getElementById('dropZone').classList.add('active'); }
function handleDragLeave(e) { e.preventDefault(); document.getElementById('dropZone').classList.remove('active'); }
function handleDrop(e) {
  e.preventDefault();
  document.getElementById('dropZone').classList.remove('active');
  if (e.dataTransfer.files) handleStandardUpload(e.dataTransfer.files, false);
}

function openNewFolderModal() {
  document.getElementById('newFolderName').value = '';
  openModal('newFolderModal');
}

async function handleCreateFolder(e) {
  e.preventDefault();
  const name = document.getElementById('newFolderName').value.trim();
  const isDev = Boolean(state.creatingDeviceFolder && state.activeDeviceId);
  state.creatingDeviceFolder = false;

  const payload = isDev
    ? { scope: 'device', deviceId: state.activeDeviceId, path: state.deviceCurrentPath, name }
    : { scope: state.currentScope, path: state.currentPath, name };

  const res = await fetch('/api/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    closeModal('newFolderModal');
    showToast(`Folder "${name}" created`, 'success');
    if (isDev) fetchDeviceFiles();
    else fetchFiles();
  } else {
    const err = await res.json();
    showToast(err.error || 'Failed to create folder', 'error');
  }
}

function openActiveDeviceRenameModal() {
  if (!state.activeDeviceId || !state.activeDevice) return;
  state.renamingDeviceItem = false;
  state.renamingActiveDevice = true;
  openRenameModal(state.activeDevice.name || 'Device');
}

async function toggleActiveDevicePause() {
  if (!state.activeDeviceId || !state.activeDevice) return;
  const nextPaused = !Boolean(state.activeDevice.syncPaused);
  const res = await fetch(`/api/devices/${encodeURIComponent(state.activeDeviceId)}/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ paused: nextPaused })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.error || 'Failed to update sync state', 'error');
    return;
  }
  if (data.device) {
    state.activeDevice = data.device;
    openDeviceFileManager(data.device, state.activeDeviceOpenedFromAccess ? 'shared_access' : 'devices');
  }
  if (!nextPaused && window.AndroidBridge && window.AndroidBridge.triggerDeviceSyncNow) {
    try { window.AndroidBridge.triggerDeviceSyncNow(); } catch (e) {}
  }
  showToast(data.message || (nextPaused ? 'Live sync paused' : 'Live sync resumed'), nextPaused ? 'info' : 'success');
  loadDevices();
}

function openRenameModal(oldName) {
  closeContextMenu();
  document.getElementById('renameOldName').value = oldName;
  document.getElementById('renameNewName').value = oldName;
  openModal('renameModal');
}

async function handleRenameSubmit(e) {
  e.preventDefault();
  const oldName = document.getElementById('renameOldName').value;
  const newName = document.getElementById('renameNewName').value.trim();

  if (state.renamingActiveDevice && state.activeDeviceId) {
    state.renamingActiveDevice = false;
    const res = await fetch(`/api/devices/${encodeURIComponent(state.activeDeviceId)}/rename`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
      body: JSON.stringify({ name: newName })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      closeModal('renameModal');
      if (data.device) state.activeDevice = data.device;
      document.getElementById('activeDeviceExplorerTitle').textContent = newName;
      showToast('Device renamed', 'success');
      loadDevices();
      if (state.currentScope === 'shared_with_me') loadSharedWithMe();
    } else {
      showToast(data.error || 'Device rename failed', 'error');
    }
    return;
  }

  const isDev = Boolean(state.renamingDeviceItem && state.activeDeviceId);
  state.renamingDeviceItem = false;

  const payload = isDev
    ? { scope: 'device', deviceId: state.activeDeviceId, path: state.deviceCurrentPath, oldName, newName }
    : { scope: state.currentScope, path: state.currentPath, oldName, newName };

  const res = await fetch('/api/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    closeModal('renameModal');
    showToast('Renamed', 'success');
    if (isDev) fetchDeviceFiles();
    else fetchFiles();
  } else {
    const err = await res.json();
    showToast(err.error || 'Rename failed', 'error');
  }
}

function showConfirmDialog(title, message, btnText, onConfirm) {
  document.getElementById('confirmDialogTitle').textContent = title || 'Confirm Action';
  document.getElementById('confirmDialogMessage').textContent = message || 'Are you sure you want to proceed?';
  const btn = document.getElementById('confirmDialogBtn');
  btn.textContent = btnText || 'Delete';
  btn.onclick = () => {
    closeModal('confirmDialogModal');
    if (typeof onConfirm === 'function') onConfirm();
  };
  openModal('confirmDialogModal');
}

async function deleteItem(name) {
  closeContextMenu();
  showConfirmDialog('Delete Item', `Are you sure you want to delete "${name}"? This cannot be undone.`, 'Delete', async () => {
    const res = await fetch('/api/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
      body: JSON.stringify({ scope: state.currentScope, path: state.currentPath, name })
    });
    if (res.ok) {
      showToast('Deleted', 'success');
      fetchFiles();
      fetchSystemStats();
    } else {
      showToast('Failed to delete item', 'error');
    }
  });
}

function downloadItem(name) {
  closeContextMenu();
  window.open(`/api/download?scope=${state.currentScope}&path=${encodeURIComponent(state.currentPath)}&name=${encodeURIComponent(name)}&token=${state.token}`, '_blank');
}

async function previewItem(name, typeCategory) {
  const itemMeta = (state.files || []).find(f => f.name === name) || null;
  await openUniversalPreview({
    scope: state.currentScope,
    path: state.currentPath,
    ownerEmail: state.sharedWithMeFolder?.owner || '',
    folderPath: state.sharedWithMeFolder?.folderPath || '',
    name,
    typeCategory,
    itemMeta
  });
}

const TEXT_VIEWABLE_EXTS = new Set([
  '.txt', '.md', '.json', '.log', '.csv', '.js', '.ts', '.jsx', '.tsx', '.py', '.java',
  '.c', '.cpp', '.h', '.cs', '.go', '.rs', '.php', '.rb', '.html', '.htm', '.css', '.scss',
  '.xml', '.yaml', '.yml', '.ini', '.conf', '.env', '.sh', '.bat', '.cmd', '.ps1', '.sql', '.svg', '.gitignore'
]);

async function renderInlinePdfViewer(body, pdfUrl, fileName, downloadUrl) {
  body.innerHTML = `
    <div class="pdf-viewer-shell">
      <div class="pdf-viewer-toolbar">
        <span id="pdfPageInfo" class="mono" style="font-size: 12px; color: var(--text-secondary);">Loading PDF...</span>
        <div style="display: flex; align-items: center; gap: 6px;">
          <button type="button" id="pdfZoomOutBtn" class="btn-secondary" style="height: 28px; padding: 0 10px; font-size: 12px;">-</button>
          <span id="pdfZoomLabel" class="mono" style="font-size: 11.5px; min-width: 42px; text-align: center;">100%</span>
          <button type="button" id="pdfZoomInBtn" class="btn-secondary" style="height: 28px; padding: 0 10px; font-size: 12px;">+</button>
        </div>
      </div>
      <div id="pdfPagesScroll" class="pdf-viewer-pages">
        <div style="padding: 28px; color: var(--text-tertiary); font-size: 13px;">Rendering PDF pages...</div>
      </div>
    </div>
  `;

  const infoEl = document.getElementById('pdfPageInfo');
  const pagesEl = document.getElementById('pdfPagesScroll');
  const zoomLabel = document.getElementById('pdfZoomLabel');

  if (!window.pdfjsLib) {
    pagesEl.innerHTML = `<iframe src="${pdfUrl}" style="width:100%;height:100%;border:none;background:#fff;"></iframe>`;
    return;
  }

  try {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
    const res = await fetch(pdfUrl, pdfUrl.startsWith('blob:') ? undefined : {
      headers: state.token ? { 'Authorization': `Bearer ${state.token}` } : {}
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = new Uint8Array(await res.arrayBuffer());

    let pdfDoc;
    try {
      pdfDoc = await window.pdfjsLib.getDocument({ data }).promise;
    } catch (workerErr) {
      pdfDoc = await window.pdfjsLib.getDocument({ data, disableWorker: true }).promise;
    }

    let zoomScale = 1.0;
    const renderAllPages = async () => {
      if (!pagesEl.isConnected) return;
      pagesEl.innerHTML = '';
      infoEl.textContent = `${pdfDoc.numPages} page${pdfDoc.numPages === 1 ? '' : 's'}`;
      zoomLabel.textContent = `${Math.round(zoomScale * 100)}%`;

      const containerW = Math.max(280, (pagesEl.clientWidth || 720) - 28);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      for (let num = 1; num <= pdfDoc.numPages; num++) {
        if (!pagesEl.isConnected) return;
        const page = await pdfDoc.getPage(num);
        const unscaledVp = page.getViewport({ scale: 1 });
        const fitScale = (containerW / unscaledVp.width) * zoomScale;
        const renderVp = page.getViewport({ scale: fitScale * dpr });

        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(renderVp.width);
        canvas.height = Math.floor(renderVp.height);
        canvas.style.width = `${Math.floor(renderVp.width / dpr)}px`;
        canvas.style.height = `${Math.floor(renderVp.height / dpr)}px`;
        pagesEl.appendChild(canvas);

        await page.render({
          canvasContext: canvas.getContext('2d'),
          viewport: renderVp
        }).promise;
      }
    };

    document.getElementById('pdfZoomOutBtn').onclick = () => {
      zoomScale = Math.max(0.5, Number((zoomScale - 0.25).toFixed(2)));
      renderAllPages();
    };
    document.getElementById('pdfZoomInBtn').onclick = () => {
      zoomScale = Math.min(2.5, Number((zoomScale + 0.25).toFixed(2)));
      renderAllPages();
    };

    await renderAllPages();
  } catch (err) {
    if (infoEl) infoEl.textContent = 'Preview unavailable';
    if (pagesEl) {
      pagesEl.innerHTML = `
        <div style="padding: 28px; text-align: center; color: var(--text-secondary);">
          <p style="margin-bottom: 12px;">Could not render "${escapeHtml(fileName)}" inline (${escapeHtml(err.message)}).</p>
          <a href="${downloadUrl || pdfUrl}" download="${escapeHtml(fileName)}" class="btn-primary" style="text-decoration: none;">Download PDF</a>
        </div>
      `;
    }
  }
}

async function openUniversalPreview(opts) {
  const { scope, path: subPath, name, typeCategory, deviceId = '', ownerEmail = '', folderPath = '', itemMeta = null } = opts;
  let query = `scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(subPath)}&name=${encodeURIComponent(name)}&token=${encodeURIComponent(state.token)}`;
  if (deviceId) query += `&deviceId=${encodeURIComponent(deviceId)}`;
  if (ownerEmail) query += `&ownerEmail=${encodeURIComponent(ownerEmail)}`;
  if (folderPath) query += `&folderPath=${encodeURIComponent(folderPath)}`;

  const previewUrl = `/api/preview?${query}`;
  const downloadUrl = `/api/download?${query}`;

  document.getElementById('previewFileName').textContent = name;
  document.getElementById('previewDownloadLink').href = downloadUrl;
  const body = document.getElementById('previewBody');
  body.innerHTML = '<div style="padding: 24px; color: var(--text-tertiary); font-size: 13px;">Opening file...</div>';
  openModal('previewModal');

  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : '';
  const canEdit = (scope === 'private' || scope === 'backup' || scope === 'device' || (scope === 'shared' && itemMeta?.canManage !== false));

  try {
    if (typeCategory === 'image' && ext !== '.svg') {
      body.innerHTML = `<img src="${previewUrl}" alt="${escapeHtml(name)}" style="max-width: 100%; max-height: 74vh; object-fit: contain;">`;
      return;
    }
    if (typeCategory === 'video' || ['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi'].includes(ext)) {
      body.innerHTML = `<video src="${previewUrl}" controls playsinline controlslist="" allowfullscreen preload="metadata" style="width: 100%; max-height: 74vh; background: #000; border-radius: 8px;"></video>`;
      return;
    }
    if (typeCategory === 'audio' || ['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac'].includes(ext)) {
      body.innerHTML = `<div style="width:100%;max-width:480px;padding:18px;background:var(--bg-subtle);border:1px solid var(--border);border-radius:10px;"><div style="font-size:14px;font-weight:600;margin-bottom:10px;word-break:break-all;">${escapeHtml(name)}</div><audio src="${previewUrl}" controls preload="metadata" style="width: 100%;"></audio></div>`;
      return;
    }
    if (ext === '.pdf' || typeCategory === 'pdf') {
      await renderInlinePdfViewer(body, previewUrl, name, downloadUrl);
      return;
    }
    if (ext === '.zip') {
      const res = await fetch(`/api/archive/list?${query}`);
      const data = await res.json();
      if (!res.ok) {
        body.innerHTML = `<p style="color: var(--danger); padding: 16px;">${escapeHtml(data.error || 'Could not inspect ZIP archive')}</p>`;
        return;
      }
      const entries = data.entries || [];
      body.innerHTML = `
        <div style="width: 100%; display: flex; flex-direction: column; gap: 10px;">
          <div style="display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: var(--text-secondary);">
            <span>Archive Contents (${entries.length} entries)</span>
            <a href="${downloadUrl}" download class="btn-secondary" style="height: 30px; font-size: 12px; text-decoration: none;">Download ZIP</a>
          </div>
          <div class="audit-log-box" style="max-height: 58vh;">
            ${entries.map(e => `
              <div class="audit-log-row" style="cursor: ${e.isDirectory ? 'default' : 'pointer'};" onclick="${e.isDirectory ? '' : `previewZipEntry('${escapeHtml(query)}', '${escapeHtml(e.name)}')`}">
                <div class="audit-log-top">
                  <span style="color: ${e.isDirectory ? 'var(--accent)' : 'var(--text-primary)'}; font-weight: 500;">${escapeHtml(e.name)}</span>
                  <span class="mono" style="color: var(--text-tertiary);">${e.isDirectory ? 'Folder' : formatBytes(e.size)}</span>
                </div>
              </div>
            `).join('')}
          </div>
          <div id="zipEntryPreviewPane" style="display: none; border-top: 1px solid var(--border); padding-top: 10px;"></div>
        </div>
      `;
      return;
    }
    if (typeCategory === 'document' || TEXT_VIEWABLE_EXTS.has(ext) || (itemMeta && itemMeta.size > 0 && itemMeta.size < 256 * 1024 && !ext)) {
      const text = await (await fetch(previewUrl)).text();
      if (canEdit) {
        body.innerHTML = `
          <div style="width: 100%; display: flex; flex-direction: column; gap: 10px;">
            <textarea id="inlineTextEditor" style="width: 100%; height: 56vh; padding: 12px; font-family: var(--font-mono); font-size: 12.5px; line-height: 1.5; resize: vertical;">${escapeHtml(text.slice(0, 200000))}</textarea>
            <div style="display: flex; justify-content: flex-end; gap: 8px;">
              <a href="${downloadUrl}" download class="btn-secondary" style="text-decoration: none;">Download</a>
              <button type="button" class="btn-primary" onclick="saveInlineEditedText('${escapeHtml(scope)}', '${escapeHtml(subPath)}', '${escapeHtml(name)}', '${escapeHtml(deviceId)}')">Save Changes</button>
            </div>
          </div>
        `;
      } else {
        body.innerHTML = `<pre style="font-family: var(--font-mono); font-size: 12.5px; padding: 12px; width: 100%; max-height: 70vh; overflow: auto; white-space: pre-wrap;">${escapeHtml(text.slice(0, 200000))}</pre>`;
      }
      return;
    }

    // Any other file type: open clean File Inspector Card (never auto-download!)
    body.innerHTML = `
      <div style="width: 100%; max-width: 420px; background: var(--bg-subtle); border: 1px solid var(--border); border-radius: 10px; padding: 18px; display: flex; flex-direction: column; gap: 12px;">
        <div style="font-size: 15px; font-weight: 600; color: var(--text-primary); word-break: break-all;">${escapeHtml(name)}</div>
        <div style="font-size: 13px; color: var(--text-secondary); display: grid; gap: 6px;">
          <div><strong>Size:</strong> <span class="mono">${itemMeta ? formatBytes(itemMeta.size) : 'Unknown'}</span></div>
          <div><strong>Type:</strong> <span class="mono">${escapeHtml(itemMeta?.mimeType || ext || 'Binary File')}</span></div>
          <div><strong>Security:</strong> <span style="color: var(--accent);">${itemMeta?.encrypted ? 'AES-256-GCM Encrypted' : 'Verified Clean'}</span></div>
        </div>
        <div style="display: flex; gap: 8px; margin-top: 6px;">
          <button type="button" class="btn-secondary" style="flex: 1;" onclick="openRawTextFallback('${escapeHtml(previewUrl)}')">Open as Text</button>
          <a href="${downloadUrl}" download class="btn-primary" style="flex: 1; text-decoration: none;">Download</a>
        </div>
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<p style="color: var(--danger); padding: 16px;">Failed to open file preview</p>`;
  }
}

async function previewZipEntry(baseQuery, entryName) {
  const pane = document.getElementById('zipEntryPreviewPane');
  if (!pane) return;
  pane.style.display = 'block';
  pane.innerHTML = '<div style="font-size: 12px; color: var(--text-tertiary);">Reading archive entry...</div>';
  const url = `/api/archive/read?${baseQuery}&entry=${encodeURIComponent(entryName)}`;
  const ext = entryName.includes('.') ? entryName.slice(entryName.lastIndexOf('.')).toLowerCase() : '';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
    pane.innerHTML = `<img src="${url}" style="max-width: 100%; max-height: 36vh; object-fit: contain;">`;
  } else {
    const txt = await (await fetch(url)).text();
    pane.innerHTML = `<div style="font-size: 12px; color: var(--accent); margin-bottom: 4px;">${escapeHtml(entryName)}</div><pre style="font-family: var(--font-mono); font-size: 12px; max-height: 34vh; overflow: auto; background: var(--bg-input); padding: 10px; border-radius: 6px; white-space: pre-wrap;">${escapeHtml(txt.slice(0, 60000))}</pre>`;
  }
}

async function openRawTextFallback(previewUrl) {
  const body = document.getElementById('previewBody');
  const txt = await (await fetch(previewUrl)).text();
  body.innerHTML = `<pre style="font-family: var(--font-mono); font-size: 12px; padding: 12px; width: 100%; max-height: 70vh; overflow: auto; white-space: pre-wrap;">${escapeHtml(txt.slice(0, 120000))}</pre>`;
}

async function saveInlineEditedText(scope, subPath, name, deviceId) {
  const editor = document.getElementById('inlineTextEditor');
  if (!editor) return;
  const res = await fetch('/api/files/save-text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ scope, path: subPath, name, content: editor.value, deviceId })
  });
  const data = await res.json();
  if (res.ok) {
    showToast('File changes saved securely', 'success');
    if (scope === 'device') fetchDeviceFiles();
    else fetchFiles();
  } else {
    showToast(data.error || 'Failed to save changes', 'error');
  }
}

// --- ADMIN DASHBOARD, REAL-TIME LAPTOP & SERVER TELEMETRY & CONTROLS ---
async function loadAdminDashboard() {
  await fetchAdminTelemetry();
  await loadAdminUsers();
  await loadAdminLogs();
}

function renderUserQuotaWidgets(userQuota) {
  if (!userQuota) return;
  const allottedMB = Number(userQuota.allottedMB) || 5000;
  const allottedBytes = Number(userQuota.allottedBytes) || (allottedMB * 1024 * 1024);
  const usedBytes = Number(userQuota.usedBytes) || 0;
  const pct = allottedBytes > 0 ? Math.min(100, Math.round((usedBytes / allottedBytes) * 1000) / 10) : 0;
  const remBytes = Math.max(0, allottedBytes - usedBytes);
  const barColor = pct >= 90 ? '#ef4444' : (pct >= 75 ? '#f59e0b' : 'var(--accent)');

  const pctEl = document.getElementById('myQuotaPercentText');
  const barEl = document.getElementById('myQuotaProgressBar');
  const usedEl = document.getElementById('myQuotaUsedText');
  const totEl = document.getElementById('myQuotaTotalText');
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (barEl) {
    barEl.style.width = `${pct}%`;
    barEl.style.background = barColor;
  }
  if (usedEl) usedEl.textContent = formatBytes(usedBytes);
  if (totEl) totEl.textContent = formatBytes(allottedBytes);

  const banner = document.getElementById('userQuotaBanner');
  if (banner) {
    banner.style.display = 'block';
    const sumEl = document.getElementById('bannerQuotaSummary');
    const bBar = document.getElementById('bannerQuotaBar');
    const remEl = document.getElementById('bannerQuotaRemaining');
    if (sumEl) sumEl.textContent = `${formatBytes(usedBytes)} used / ${formatBytes(allottedBytes)} allotted (${pct}%)`;
    if (bBar) {
      bBar.style.width = `${pct}%`;
      bBar.style.background = barColor;
    }
    if (remEl) remEl.textContent = `${formatBytes(remBytes)} free of your Private Vault limit`;
  }
}

async function fetchSystemStats() {
  if (!state.token) return;
  try {
    const res = await fetch('/api/system/stats', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.status === 401) { handleLogout(); return; }
    if (!res.ok) return;
    const data = await res.json();
    const disk = data.disk;
    if (disk && disk.totalMB > 0) {
      document.getElementById('storagePercentText').textContent = `${disk.percentUsed}%`;
      document.getElementById('storageProgressBar').style.width = `${disk.percentUsed}%`;
      document.getElementById('storageUsedText').textContent = `${(disk.usedMB / 1024).toFixed(1)} GB`;
      document.getElementById('storageTotalText').textContent = `${(disk.totalMB / 1024).toFixed(1)} GB`;
    }
    if (data.userQuota) {
      if (state.user) {
        state.user.storageQuotaMB = data.userQuota.allottedMB;
        state.user.usedStorageBytes = data.userQuota.usedBytes;
      }
      renderUserQuotaWidgets(data.userQuota);
    }
    if (data.cpu && state.user?.role === 'admin') renderTelemetryData(data);
  } catch (err) {}
}

async function fetchAdminTelemetry() {
  if (!state.token || state.user?.role !== 'admin') return;
  try {
    const res = await fetch('/api/admin/telemetry', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.status === 401) { handleLogout(); return; }
    if (!res.ok) return;
    const data = await res.json();
    renderTelemetryData(data);
  } catch (err) {}
}

function renderTelemetryData(data) {
  if (!data) return;
  const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  const setBar = (id, pct) => { const el = document.getElementById(id); if (el) el.style.width = `${Math.min(100, Math.max(0, pct || 0))}%`; };

  // Laptop Disk Storage
  if (data.disk) {
    const dTotal = (data.disk.totalMB / 1024).toFixed(1);
    const dUsed = (data.disk.usedMB / 1024).toFixed(1);
    const dFree = (data.disk.freeMB / 1024).toFixed(1);
    setTxt('statHostDisk', `${dUsed} / ${dTotal} GB (${data.disk.percentUsed}%)`);
    setTxt('statHostDiskAvail', `Available: ${dFree} GB`);
    setBar('statHostDiskBar', data.disk.percentUsed);
  }

  // Server Allotted Storage
  if (data.serverStorage) {
    const ss = data.serverStorage;
    setTxt('statServerDisk', `${formatBytes(ss.usedBytes)} / ${ss.allottedGB} GB`);
    setTxt('statServerDiskAvail', `Available: ${formatBytes(ss.availableBytes)} (${ss.percentUsed}%)`);
    setBar('statServerDiskBar', ss.percentUsed);
    state.lastServerStorageLimitGB = ss.allottedGB;
  }

  // Laptop Physical RAM
  if (data.memory) {
    const m = data.memory;
    setTxt('statHostRam', `${(m.usedMB / 1024).toFixed(2)} / ${(m.totalMB / 1024).toFixed(2)} GB (${m.percentUsed}%)`);
    setTxt('statHostRamAvail', `Available: ${(m.freeMB / 1024).toFixed(2)} GB`);
    setBar('statHostRamBar', m.percentUsed);
  }

  // Server Allotted RAM
  if (data.serverMemory) {
    const sm = data.serverMemory;
    setTxt('statServerRam', `${sm.usedMB} / ${sm.allottedMB} MB (${sm.percentUsed}%)`);
    setTxt('statServerRamAvail', `Available: ${sm.availableMB} MB · Heap: ${sm.heapUsedMB} MB`);
    setBar('statServerRamBar', sm.percentUsed);
    state.lastServerRamLimitMB = sm.allottedMB;
  }

  // CPU Health & Cores
  if (data.cpu) {
    const c = data.cpu;
    setTxt('statCpuPerf', `${c.overallPercent}% · ${c.health}`);
    setTxt('statCpuCores', `Used: ${c.usedCores} · Avail: ${c.availableCores} / ${c.totalCores} Cores`);
    setTxt('statCpuModel', (data.cpuModel || '').split('@')[0].trim());
    setTxt('statLoopLag', `Event Loop Lag: ${c.eventLoopLagMs} ms`);
  }

  // Live Network Upload, Download, Peak Max & NIC Link
  if (data.network) {
    const n = data.network;
    const upMbps = ((n.currentUploadBps * 8) / 1000000).toFixed(2);
    const downMbps = ((n.currentDownloadBps * 8) / 1000000).toFixed(2);
    const peakUpMbps = ((n.peakUploadBps * 8) / 1000000).toFixed(2);
    const peakDownMbps = ((n.peakDownloadBps * 8) / 1000000).toFixed(2);
    setTxt('statNetLive', `↑ ${formatBytes(n.currentUploadBps)}/s · ↓ ${formatBytes(n.currentDownloadBps)}/s`);
    setTxt('statNetPeak', `Max ↑ ${peakUpMbps} Mbps · Max ↓ ${peakDownMbps} Mbps`);
    setTxt('statNetNic', `${n.nicName || 'LAN'}${n.nicLinkMbps ? ` (${n.nicLinkMbps} Mbps Link)` : ''} · Now ${upMbps}/${downMbps} Mbps`);
  }

  setTxt('statUptime', `${data.uptimeHours || 0} hrs (Proc: ${Math.floor((data.processUptimeSeconds || 0) / 60)}m)`);
  setTxt('statHostname', `${data.hostname || ''} · ${data.platform || ''}`);
}

function openServerLimitsModal() {
  document.getElementById('srvStorageLimitInput').value = state.lastServerStorageLimitGB || 100;
  document.getElementById('srvRamLimitInput').value = state.lastServerRamLimitMB || 1024;
  openModal('serverLimitsModal');
}

async function handleSaveServerLimits(e) {
  e.preventDefault();
  const storageLimitGB = Number(document.getElementById('srvStorageLimitInput').value);
  const ramLimitMB = Number(document.getElementById('srvRamLimitInput').value);
  const res = await fetch('/api/admin/server-limits', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ storageLimitGB, ramLimitMB })
  });
  if (res.ok) {
    closeModal('serverLimitsModal');
    showToast('Server limits updated', 'success');
    fetchAdminTelemetry();
  } else {
    showToast('Failed to update limits', 'error');
  }
}

async function loadAdminUsers() {
  const res = await fetch('/api/admin/users', { headers: { 'Authorization': `Bearer ${state.token}` } });
  if (!res.ok) return;
  const data = await res.json();
  const tbody = document.getElementById('usersTableBody');
  const mobileList = document.getElementById('mobileUsersContainer');
  tbody.innerHTML = '';
  if (mobileList) mobileList.innerHTML = '';

  data.users.forEach(u => {
    const tr = document.createElement('tr');
    const isRoot = u.id === 'admin_1';
    const allottedMB = Number(u.storageQuotaMB) || 5000;
    const allottedBytes = allottedMB * 1024 * 1024;
    const usedBytes = Number(u.usedPrivateBytes) || 0;
    const pct = allottedBytes > 0 ? Math.min(100, Math.round((usedBytes / allottedBytes) * 1000) / 10) : 0;
    const remBytes = Math.max(0, allottedBytes - usedBytes);
    const barColor = pct >= 90 ? '#ef4444' : (pct >= 75 ? '#f59e0b' : 'var(--accent)');

    tr.innerHTML = `
      <td>
        <strong style="color: var(--text-primary);">${escapeHtml(u.name)}</strong>
        <div style="font-size: 12px; color: var(--text-tertiary);">${escapeHtml(u.email)}</div>
      </td>
      <td>
        <select onchange="updateUserRole('${u.id}', this.value)" style="padding: 0 8px; height: 30px; font-size: 12px; width: auto;" ${isRoot ? 'disabled' : ''}>
          <option value="user" ${u.role === 'user' ? 'selected' : ''}>User</option>
          <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
        </select>
      </td>
      <td>
        <button class="badge ${u.status === 'suspended' ? 'danger' : 'active'}" onclick="toggleUserStatus('${u.id}', '${u.status}')" ${isRoot ? 'disabled' : ''}>
          ${u.status}
        </button>
      </td>
      <td>
        <button class="badge ${u.otpEnabled ? 'active' : ''}" onclick="toggleUserOtp('${u.id}', ${Boolean(u.otpEnabled)})">
          ${u.otpEnabled ? 'OTP: Required' : 'OTP: Off'}
        </button>
      </td>
      <td>
        <button class="badge ${u.canAccessShared ? 'active' : 'danger'}" onclick="toggleUserSharedAccess('${u.id}', ${Boolean(u.canAccessShared)})" ${isRoot ? 'disabled' : ''}>
          ${u.canAccessShared ? 'Shared: Allowed' : 'Shared: Blocked'}
        </button>
      </td>
      <td>
        <div class="admin-quota-cell">
          <div class="admin-quota-top">
            <span class="mono"><strong>${formatBytes(usedBytes)}</strong> / ${formatBytes(allottedBytes)} (${pct}%)</span>
            <button class="btn-icon" style="width: 26px; height: 26px;" onclick="openEditQuotaModal('${u.id}', '${escapeHtml(u.email)}', ${allottedMB})" title="Edit Allotted Limit">
              <i data-lucide="edit" style="width: 12px; height: 12px;"></i>
            </button>
          </div>
          <div class="progress-bar" style="height: 5px; margin: 4px 0 2px;">
            <div class="progress-fill" style="width: ${pct}%; background: ${barColor};"></div>
          </div>
          <div class="mono" style="font-size: 10.5px; color: var(--text-tertiary);">Free: ${formatBytes(remBytes)}</div>
        </div>
      </td>
      <td>
        <div style="display: flex; gap: 6px; align-items: center;">
          <button class="btn-icon" style="width: 30px; height: 30px; color: var(--accent);" onclick="openEditUserModal('${u.id}')" title="Edit Full Profile">
            <i data-lucide="user-cog" style="width: 14px; height: 14px;"></i>
          </button>
          ${!isRoot ? `<button class="btn-icon" style="width: 30px; height: 30px; color: var(--danger);" onclick="deleteUser('${u.id}')" title="Delete Account"><i data-lucide="trash-2" style="width: 14px; height: 14px;"></i></button>` : '<span style="color: var(--text-tertiary); font-size: 12px;">Root</span>'}
        </div>
      </td>
    `;
    tbody.appendChild(tr);

    if (mobileList) {
      const mCard = document.createElement('div');
      mCard.className = 'mobile-user-card';
      mCard.innerHTML = `
        <div class="mobile-user-top">
          <div class="mobile-user-identity">
            <strong>${escapeHtml(u.name)}</strong>
            <span>${escapeHtml(u.email)}</span>
          </div>
          <select onchange="updateUserRole('${u.id}', this.value)" style="width: auto; height: 32px; padding: 0 8px; font-size: 12px;" ${isRoot ? 'disabled' : ''}>
            <option value="user" ${u.role === 'user' ? 'selected' : ''}>User</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
          </select>
        </div>
        <div class="mobile-user-controls">
          <button class="badge ${u.status === 'suspended' ? 'danger' : 'active'}" onclick="toggleUserStatus('${u.id}', '${u.status}')" ${isRoot ? 'disabled' : ''}>
            Status: ${u.status}
          </button>
          <button class="badge ${u.otpEnabled ? 'active' : ''}" onclick="toggleUserOtp('${u.id}', ${Boolean(u.otpEnabled)})">
            ${u.otpEnabled ? 'OTP: Required' : 'OTP: Off'}
          </button>
          <button class="badge ${u.canAccessShared ? 'active' : 'danger'}" onclick="toggleUserSharedAccess('${u.id}', ${Boolean(u.canAccessShared)})" ${isRoot ? 'disabled' : ''}>
            ${u.canAccessShared ? 'Shared: Allowed' : 'Shared: Blocked'}
          </button>
        </div>
        <div style="padding: 8px 10px; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px;">
          <div class="admin-quota-top">
            <span class="mono" style="font-size: 11.5px;">Used: <strong>${formatBytes(usedBytes)}</strong> / ${formatBytes(allottedBytes)} (${pct}%)</span>
            <span class="mono" style="font-size: 11px; color: var(--text-tertiary);">Free: ${formatBytes(remBytes)}</span>
          </div>
          <div class="progress-bar" style="height: 5px; margin-top: 5px;">
            <div class="progress-fill" style="width: ${pct}%; background: ${barColor};"></div>
          </div>
        </div>
        <div class="mobile-user-footer">
          <button class="badge" onclick="openEditQuotaModal('${u.id}', '${escapeHtml(u.email)}', ${allottedMB})">
            Edit Limit: <strong class="mono">${allottedMB} MB</strong>
          </button>
          <div style="display: flex; gap: 6px; align-items: center;">
            <button class="btn-secondary" style="height: 32px; padding: 0 10px; font-size: 12px;" onclick="openEditUserModal('${u.id}')">
              <i data-lucide="user-cog" style="width: 14px; height: 14px;"></i> Edit
            </button>
            ${!isRoot ? `<button class="btn-icon" style="width: 32px; height: 32px; color: var(--danger);" onclick="deleteUser('${u.id}')" title="Delete Account"><i data-lucide="trash-2" style="width: 14px; height: 14px;"></i></button>` : ''}
          </div>
        </div>
      `;
      mobileList.appendChild(mCard);
    }
  });
  initLucide();
}

async function updateUserRole(id, role) {
  const res = await fetch(`/api/admin/users/${id}/role`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ role })
  });
  if (res.ok) showToast('Role updated', 'success');
}

async function toggleUserStatus(id, current) {
  const next = current === 'suspended' ? 'active' : 'suspended';
  const res = await fetch(`/api/admin/users/${id}/status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ status: next })
  });
  if (res.ok) {
    showToast(`Status: ${next}`, 'success');
    loadAdminUsers();
  }
}

async function toggleUserOtp(id, currentVal) {
  const next = !currentVal;
  const res = await fetch(`/api/admin/users/${id}/otp`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ otpEnabled: next })
  });
  if (res.ok) {
    showToast(`OTP requirement updated`, 'success');
    loadAdminUsers();
  }
}

async function toggleUserSharedAccess(id, currentVal) {
  const next = !currentVal;
  const res = await fetch(`/api/admin/users/${id}/shared-access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ canAccessShared: next })
  });
  if (res.ok) {
    showToast(`Shared access updated`, 'success');
    loadAdminUsers();
  }
}

function openEditQuotaModal(userId, userEmail, currentQuota) {
  document.getElementById('quotaUserId').value = userId;
  document.getElementById('quotaUserEmail').textContent = userEmail;
  document.getElementById('quotaLimitInput').value = currentQuota;
  openModal('editQuotaModal');
}

async function handleSaveQuota(e) {
  e.preventDefault();
  const id = document.getElementById('quotaUserId').value;
  const storageQuotaMB = document.getElementById('quotaLimitInput').value;

  const res = await fetch(`/api/admin/users/${id}/quota`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ storageQuotaMB })
  });
  if (res.ok) {
    closeModal('editQuotaModal');
    showToast('Private storage limit adjusted', 'success');
    loadAdminUsers();
  }
}

async function openEditUserModal(userId) {
  const res = await fetch('/api/admin/users', { headers: { 'Authorization': `Bearer ${state.token}` } });
  if (!res.ok) return;
  const data = await res.json();
  const user = (data.users || []).find(u => u.id === userId);
  if (!user) return;

  document.getElementById('editUserId').value = user.id;
  document.getElementById('editUserName').value = user.name || '';
  document.getElementById('editUserEmail').value = user.email || '';
  document.getElementById('editUserRole').value = user.role || 'user';
  document.getElementById('editUserStatus').value = user.status || 'active';
  document.getElementById('editUserQuota').value = user.storageQuotaMB || 5000;
  document.getElementById('editUserCanShared').checked = user.canAccessShared !== false;
  document.getElementById('editUserOtp').checked = Boolean(user.otpEnabled);
  document.getElementById('editUserPassword').value = '';

  const isRoot = user.id === 'admin_1';
  document.getElementById('editUserRole').disabled = isRoot;
  document.getElementById('editUserStatus').disabled = isRoot;

  openModal('editUserModal');
}

async function handleSaveEditUser(e) {
  e.preventDefault();
  const id = document.getElementById('editUserId').value;
  const name = document.getElementById('editUserName').value;
  const email = document.getElementById('editUserEmail').value;
  const role = document.getElementById('editUserRole').value;
  const status = document.getElementById('editUserStatus').value;
  const storageQuotaMB = Number(document.getElementById('editUserQuota').value) || 5000;
  const canAccessShared = document.getElementById('editUserCanShared').checked;
  const otpEnabled = document.getElementById('editUserOtp').checked;
  const password = document.getElementById('editUserPassword').value;

  const payload = { name, email, role, status, storageQuotaMB, canAccessShared, otpEnabled };
  if (password && password.trim().length >= 4) {
    payload.password = password.trim();
  }

  const res = await fetch(`/api/admin/users/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify(payload)
  });

  const data = await res.json();
  if (res.ok) {
    closeModal('editUserModal');
    showToast('User profile updated successfully!', 'success');
    loadAdminUsers();
  } else {
    showToast(data.error || 'Failed to update user', 'error');
  }
}

async function deleteUser(id) {
  showConfirmDialog('Delete User Account', 'Are you sure you want to permanently delete this user account and revoke their access?', 'Delete Account', async () => {
    const res = await fetch(`/api/admin/users/${id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    if (res.ok) {
      showToast('User deleted', 'success');
      loadAdminUsers();
    } else {
      showToast('Failed to delete user', 'error');
    }
  });
}

async function loadAdminLogs() {
  const box = document.getElementById('adminAuditLogsList');
  if (!box) return;
  const search = (document.getElementById('adminLogSearch')?.value || '').trim();
  try {
    const res = await fetch(`/api/admin/logs?search=${encodeURIComponent(search)}&limit=200`, {
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    if (!res.ok) return;
    const data = await res.json();
    const logs = data.logs || [];
    if (logs.length === 0) {
      box.innerHTML = '<div style="padding: 16px; color: var(--text-tertiary); font-size: 13px;">No audit activity logs found.</div>';
      return;
    }
    box.innerHTML = logs.map(l => {
      const isDenied = l.status === 'DENIED' || l.status === 'BLOCKED';
      return `
        <div class="audit-log-row">
          <div class="audit-log-top">
            <span class="audit-action-tag ${isDenied ? 'audit-status-denied' : ''}">[${escapeHtml(l.action)}] ${escapeHtml(l.status || 'SUCCESS')}</span>
            <span class="mono" style="color: var(--text-tertiary);">${new Date(l.timestamp).toLocaleString()}</span>
          </div>
          <div style="color: var(--text-primary);">${escapeHtml(l.details || l.targetPath || '')}</div>
          <div class="mono" style="color: var(--text-tertiary); font-size: 11px;">
            Actor: ${escapeHtml(l.actorName || 'System')} (${escapeHtml(l.actorEmail || '')}) · IP: ${escapeHtml(l.ip || '')}
          </div>
        </div>
      `;
    }).join('');
  } catch (e) {}
}

function openCreateUserModal() { openModal('createUserModal'); }
async function handleCreateUserSubmit(e) {
  e.preventDefault();
  const name = document.getElementById('newUserName').value.trim();
  const email = document.getElementById('newUserEmail').value.trim();
  const password = document.getElementById('newUserPassword').value;
  const role = document.getElementById('newUserRole').value;
  const storageQuotaMB = document.getElementById('newUserQuota').value;

  const res = await fetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ name, email, password, role, storageQuotaMB })
  });
  if (res.ok) {
    closeModal('createUserModal');
    showToast(`User ${name} created`, 'success');
    loadAdminUsers();
  } else {
    const err = await res.json();
    showToast(err.error || 'Failed to create user', 'error');
  }
}

// Modal & Toast Helpers
function stopPreviewMediaPlayback() {
  const body = document.getElementById('previewBody');
  if (body) {
    body.querySelectorAll('video, audio').forEach(media => {
      try { media.pause(); } catch (e) {}
      try { media.removeAttribute('src'); media.load(); } catch (e) {}
    });
    body.innerHTML = '';
  }
  const card = document.getElementById('previewCard');
  if (card) card.classList.remove('is-fullscreen');
  if (document.fullscreenElement) {
    try { document.exitFullscreen().catch(() => {}); } catch (e) {}
  }
}

function togglePreviewFullscreen() {
  const card = document.getElementById('previewCard');
  const body = document.getElementById('previewBody');
  const videoEl = body ? body.querySelector('video') : null;
  if (!card) return;

  const isFs = Boolean(document.fullscreenElement) || card.classList.contains('is-fullscreen');
  if (isFs) {
    card.classList.remove('is-fullscreen');
    if (document.fullscreenElement) {
      try { document.exitFullscreen().catch(() => {}); } catch (e) {}
    }
    return;
  }

  card.classList.add('is-fullscreen');
  const target = videoEl || card;
  if (target.requestFullscreen) {
    target.requestFullscreen().catch(() => {});
  } else if (target.webkitRequestFullscreen) {
    try { target.webkitRequestFullscreen(); } catch (e) {}
  } else if (videoEl && videoEl.webkitEnterFullscreen) {
    try { videoEl.webkitEnterFullscreen(); } catch (e) {}
  }
}

function openModal(id) {
  resetSharedExitCounter();
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('active');
  pushAppHistory({ modal: id });
  initLucide();
}
function closeModal(id) {
  if (id === 'previewModal') {
    stopPreviewMediaPlayback();
  }
  const el = document.getElementById(id);
  if (el) el.classList.remove('active');
}
function showToast(message, type = 'success') {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<i data-lucide="${type === 'success' ? 'check' : 'alert-circle'}" style="width: 15px; height: 15px;"></i><span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  initLucide();
  setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 200); }, 3000);
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'], i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}
function formatDate(d) { return d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''; }
function escapeHtml(s) { return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

// ================= ZERO-KNOWLEDGE E2EE CHAT, MEDIA & MULTIPLE SELF-CHATS =================
function toB64(u8) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function fromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function utf8ToBytes(str) {
  return new TextEncoder().encode(String(str || ''));
}

function bytesToUtf8(u8) {
  return new TextDecoder().decode(u8);
}

function deriveWrappingKey(passphrase, saltBytes) {
  const passBytes = utf8ToBytes(passphrase);
  let stateHash = nacl.hash(new Uint8Array([...passBytes, ...saltBytes]));
  for (let i = 0; i < 1500; i++) {
    stateHash = nacl.hash(stateHash);
  }
  return stateHash.subarray(0, 32);
}

async function ensureAutoChatKey() {
  if (state.chatKeyPair) return true;
  if (!window.nacl || !state.user) return false;
  const myEmail = state.user.email.toLowerCase();
  const storageKey = `ps_chat_kp_${state.user.id || myEmail}`;
  const autoPass = `ps_auto_kdf_${state.user.id}_${myEmail}`;

  // 1. Try local cached keypair first (matches server bundle if present)
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed?.publicKey && parsed?.secretKey) {
        if (!state.chatKeyBundle || state.chatKeyBundle.publicKey === parsed.publicKey) {
          state.chatKeyPair = {
            publicKey: fromB64(parsed.publicKey),
            secretKey: fromB64(parsed.secretKey)
          };
          if (!state.chatKeyBundle) {
            const salt = nacl.randomBytes(16);
            const wrapKey = deriveWrappingKey(autoPass, salt);
            const nonce = nacl.randomBytes(24);
            const encPriv = nacl.secretbox(state.chatKeyPair.secretKey, nonce, wrapKey);
            const payload = {
              publicKey: toB64(state.chatKeyPair.publicKey),
              encryptedPrivateKey: toB64(encPriv),
              keyNonce: toB64(nonce),
              salt: toB64(salt)
            };
            const r = await fetch('/api/chat/keys', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
              body: JSON.stringify(payload)
            });
            if (r.ok) state.chatKeyBundle = payload;
          }
          return true;
        }
      }
    }
  } catch (e) {}

  // 2. Try auto-unwrap server bundle using account-bound key derivation
  if (state.chatKeyBundle && state.chatKeyBundle.salt && state.chatKeyBundle.encryptedPrivateKey) {
    try {
      const salt = fromB64(state.chatKeyBundle.salt);
      const wrapKey = deriveWrappingKey(autoPass, salt);
      const plainPriv = nacl.secretbox.open(
        fromB64(state.chatKeyBundle.encryptedPrivateKey),
        fromB64(state.chatKeyBundle.keyNonce),
        wrapKey
      );
      if (plainPriv) {
        state.chatKeyPair = {
          publicKey: fromB64(state.chatKeyBundle.publicKey),
          secretKey: plainPriv
        };
        localStorage.setItem(storageKey, JSON.stringify({
          publicKey: state.chatKeyBundle.publicKey,
          secretKey: toB64(plainPriv)
        }));
        return true;
      }
    } catch (e) {}
  }

  // 3. Provision fresh E2EE keypair automatically without passphrase prompt
  const kp = nacl.box.keyPair();
  const salt = nacl.randomBytes(16);
  const wrapKey = deriveWrappingKey(autoPass, salt);
  const nonce = nacl.randomBytes(24);
  const encPriv = nacl.secretbox(kp.secretKey, nonce, wrapKey);
  const payload = {
    publicKey: toB64(kp.publicKey),
    encryptedPrivateKey: toB64(encPriv),
    keyNonce: toB64(nonce),
    salt: toB64(salt)
  };
  const res = await fetch('/api/chat/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    state.chatKeyBundle = payload;
    state.chatKeyPair = kp;
    localStorage.setItem(storageKey, JSON.stringify({
      publicKey: payload.publicKey,
      secretKey: toB64(kp.secretKey)
    }));
    return true;
  }
  return false;
}

async function silentInitChatKey() {
  if (!window.nacl || !state.token || state.chatKeyPair) return;
  try {
    const res = await fetch('/api/chat/bootstrap', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (!res.ok) return;
    const data = await res.json();
    state.chatKeyBundle = data.myKeyBundle || null;
    state.chatDirectory = data.directory || [];
    await ensureAutoChatKey();
  } catch (e) {}
}

async function initChatTab() {
  if (!window.nacl) {
    showToast('Encryption module failed to load', 'error');
    return;
  }
  try {
    const res = await fetch('/api/chat/bootstrap', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.status === 401) { handleLogout(); return; }
    const data = await res.json();
    state.chatKeyBundle = data.myKeyBundle || null;
    state.chatDirectory = data.directory || [];

    await ensureAutoChatKey();
    const hdrBtns = document.getElementById('chatHeaderButtons');
    if (hdrBtns) hdrBtns.style.display = 'flex';
    const ws = document.getElementById('chatWorkspaceCard');
    if (ws) ws.style.display = '';
    await loadChatThreads();
    initLucide();
  } catch (e) {
    showToast('Failed to initialize encrypted chat', 'error');
  }
}

function unwrapThreadRoomKey(thread) {
  if (!thread || !state.chatKeyPair || !state.user) return null;
  const myEmail = state.user.email.toLowerCase();
  const sealed = thread.sealedKeys ? thread.sealedKeys[myEmail] : null;
  if (!sealed) return null;
  try {
    const senderPub = fromB64(sealed.senderPublicKey);
    const nonce = fromB64(sealed.nonce);
    const box = fromB64(sealed.box);
    return nacl.box.open(box, nonce, senderPub, state.chatKeyPair.secretKey);
  } catch (e) {
    return null;
  }
}

function sealThreadRoomKeyFor(roomKeyBytes, recipientPublicKeyB64) {
  const nonce = nacl.randomBytes(24);
  const recPub = fromB64(recipientPublicKeyB64);
  const box = nacl.box(roomKeyBytes, nonce, recPub, state.chatKeyPair.secretKey);
  return {
    senderPublicKey: toB64(state.chatKeyPair.publicKey),
    nonce: toB64(nonce),
    box: toB64(box)
  };
}

function updateChatUnreadBadges(threads = state.chatThreads) {
  const total = (threads || []).reduce((sum, t) => sum + (Number(t.unreadCount) || 0), 0);
  const label = total > 99 ? '99+' : String(total);
  const deskBadge = document.getElementById('navChatUnreadBadge');
  const mobBadge = document.getElementById('mobileNavChatUnreadBadge');
  [deskBadge, mobBadge].forEach(el => {
    if (!el) return;
    if (total > 0) {
      el.textContent = label;
      el.style.display = 'inline-flex';
    } else {
      el.style.display = 'none';
    }
  });
}

async function loadChatThreads() {
  try {
    const res = await fetch('/api/chat/threads', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (!res.ok) return;
    const data = await res.json();
    state.chatThreads = data.threads || [];
    updateChatUnreadBadges(state.chatThreads);

    const listEl = document.getElementById('chatThreadsList');
    if (!listEl) return;
    listEl.innerHTML = '';
    if (state.chatThreads.length === 0) {
      listEl.innerHTML = '<div style="padding:16px;font-size:12.5px;color:var(--text-tertiary);text-align:center;">No chats yet. Create a Self-Chat, Group, or Direct Chat.</div>';
      return;
    }
    state.chatThreads.forEach(t => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chat-thread-item ${state.activeChatThread?.id === t.id ? 'active' : ''}`;
      btn.onclick = () => openChatThread(t);
      const isSelf = t.type === 'self';
      const isGroup = t.type === 'group';
      const subText = isSelf
        ? 'Self Note'
        : (isGroup ? `${(t.participants || []).length} members · Group` : (t.peerEmail || 'Direct'));
      const iconName = isSelf ? 'notebook-pen' : (isGroup ? 'users' : 'lock');
      const unread = Number(t.unreadCount) || 0;
      const unreadBadgeHtml = unread > 0
        ? `<span class="chat-unread-badge" style="margin-left:4px;">${unread > 99 ? '99+' : unread}</span>`
        : '';
      btn.innerHTML = `
        <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
          <div class="chat-dp-circle">${renderChatDpHtml(t.avatarUrl)}</div>
          <div style="min-width:0;">
            <div style="font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(t.displayName || t.title)}</div>
            <div class="mono" style="font-size:11px;color:var(--text-tertiary);">${escapeHtml(subText)}</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          ${unreadBadgeHtml}
          <i data-lucide="${iconName}" style="width:14px;height:14px;color:var(--accent);flex-shrink:0;"></i>
        </div>
      `;
      listEl.appendChild(btn);
    });
    initLucide();
  } catch (e) {}
}

function openNewSelfChatModal() {
  document.getElementById('selfChatTitleInput').value = '';
  openModal('newSelfChatModal');
}

async function handleCreateSelfChat(e) {
  e.preventDefault();
  const title = document.getElementById('selfChatTitleInput').value.trim();
  if (!title) return;
  await ensureAutoChatKey();
  if (!state.chatKeyPair) return;
  const roomKey = nacl.randomBytes(32);
  const myEmail = state.user.email.toLowerCase();
  const sealedKeys = {
    [myEmail]: sealThreadRoomKeyFor(roomKey, toB64(state.chatKeyPair.publicKey))
  };
  const res = await fetch('/api/chat/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ type: 'self', title, sealedKeys })
  });
  if (res.ok) {
    const data = await res.json();
    closeModal('newSelfChatModal');
    await loadChatThreads();
    if (data.thread) openChatThread({ ...data.thread, displayName: title });
  } else {
    showToast('Failed to create self-chat', 'error');
  }
}

async function openNewDirectChatModal() {
  document.getElementById('chatUserSearchInput').value = '';
  const res = await fetch('/api/chat/bootstrap', { headers: { 'Authorization': `Bearer ${state.token}` } });
  if (res.ok) {
    const data = await res.json();
    state.chatDirectory = data.directory || [];
  }
  filterChatUsersList('');
  openModal('newDirectChatModal');
}

function filterChatUsersList(q) {
  const list = document.getElementById('chatUsersPickerList');
  if (!list) return;
  const term = (q || '').trim().toLowerCase();
  const matches = (state.chatDirectory || []).filter(u =>
    !term || u.name.toLowerCase().includes(term) || u.email.toLowerCase().includes(term)
  );
  if (matches.length === 0) {
    list.innerHTML = '<div style="padding:12px;color:var(--text-tertiary);font-size:12.5px;">No matching users found</div>';
    return;
  }
  list.innerHTML = matches.map(u => `
    <button type="button" class="user-picker-row" style="width:100%;text-align:left;cursor:pointer;" onclick="handleStartDirectChat('${escapeHtml(u.email)}')">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <div class="chat-dp-circle">${renderChatDpHtml(u.avatarUrl)}</div>
        <div style="min-width:0;">
          <strong style="display:block;font-size:13px;">${escapeHtml(u.name)}</strong>
          <span class="mono" style="font-size:11.5px;color:var(--text-tertiary);">${escapeHtml(u.email)}</span>
        </div>
      </div>
      <span class="badge ${u.chatPublicKey ? 'active' : ''}">${u.chatPublicKey ? 'E2EE Ready' : 'Not Opened Chat'}</span>
    </button>
  `).join('');
}

async function autoRepairThreadKey(thread) {
  if (!thread || !state.chatKeyPair || !state.user) return null;
  await silentInitChatKey();
  const res = await fetch('/api/chat/bootstrap', { headers: { 'Authorization': `Bearer ${state.token}` } });
  if (res.ok) {
    const d = await res.json();
    state.chatDirectory = d.directory || state.chatDirectory;
  }
  const myEmail = state.user.email.toLowerCase();
  const roomKey = nacl.randomBytes(32);
  const sealedKeys = {
    [myEmail]: sealThreadRoomKeyFor(roomKey, toB64(state.chatKeyPair.publicKey))
  };
  const others = (thread.participants || [thread.peerEmail]).filter(e => e && e.toLowerCase() !== myEmail);
  for (const em of others) {
    const peer = (state.chatDirectory || []).find(u => u.email.toLowerCase() === em.toLowerCase());
    if (peer && peer.chatPublicKey) {
      sealedKeys[em.toLowerCase()] = sealThreadRoomKeyFor(roomKey, peer.chatPublicKey);
    }
  }
  const r = await fetch(`/api/chat/threads/${encodeURIComponent(thread.id)}/rekey`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ sealedKeys })
  });
  if (r.ok) {
    const updated = await r.json();
    if (updated.thread) {
      thread.sealedKeys = updated.thread.sealedKeys;
      return roomKey;
    }
  }
  return null;
}

async function handleStartDirectChat(peerEmail) {
  await ensureAutoChatKey();
  const peer = (state.chatDirectory || []).find(u => u.email.toLowerCase() === peerEmail.toLowerCase());
  if (!peer || !state.chatKeyPair) return;
  if (!peer.chatPublicKey) {
    showToast(`${peer.name} must sign in once to initialize encryption`, 'error');
    return;
  }
  const roomKey = nacl.randomBytes(32);
  const myEmail = state.user.email.toLowerCase();
  const sealedKeys = {
    [myEmail]: sealThreadRoomKeyFor(roomKey, toB64(state.chatKeyPair.publicKey)),
    [peer.email.toLowerCase()]: sealThreadRoomKeyFor(roomKey, peer.chatPublicKey)
  };
  const res = await fetch('/api/chat/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ type: 'direct', title: peer.name, participantEmail: peer.email, sealedKeys })
  });
  if (res.ok) {
    const data = await res.json();
    let threadObj = data.thread ? { ...data.thread, displayName: peer.name, peerEmail: peer.email, avatarUrl: peer.avatarUrl || null } : null;
    if (threadObj && !unwrapThreadRoomKey(threadObj)) {
      await fetch(`/api/chat/threads/${encodeURIComponent(threadObj.id)}/rekey`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
        body: JSON.stringify({ sealedKeys })
      });
      threadObj.sealedKeys = sealedKeys;
    }
    closeModal('newDirectChatModal');
    await loadChatThreads();
    if (threadObj) openChatThread(threadObj);
  } else {
    const err = await res.json();
    showToast(err.error || 'Could not start chat', 'error');
  }
}

let selectedGroupEmails = new Set();

async function openNewGroupChatModal() {
  selectedGroupEmails = new Set();
  document.getElementById('groupChatTitleInput').value = '';
  document.getElementById('groupChatUserSearchInput').value = '';
  const res = await fetch('/api/chat/bootstrap', { headers: { 'Authorization': `Bearer ${state.token}` } });
  if (res.ok) {
    const data = await res.json();
    state.chatDirectory = data.directory || [];
  }
  filterGroupUsersList('');
  openModal('newGroupChatModal');
}

function toggleGroupMemberEmail(email, checked) {
  const norm = (email || '').toLowerCase();
  if (checked) selectedGroupEmails.add(norm);
  else selectedGroupEmails.delete(norm);
}

function filterGroupUsersList(q) {
  const list = document.getElementById('groupChatUsersPickerList');
  if (!list) return;
  const term = (q || '').trim().toLowerCase();
  const matches = (state.chatDirectory || []).filter(u =>
    !term || u.name.toLowerCase().includes(term) || u.email.toLowerCase().includes(term)
  );
  if (matches.length === 0) {
    list.innerHTML = '<div style="padding:12px;color:var(--text-tertiary);font-size:12.5px;">No matching users found</div>';
    return;
  }
  list.innerHTML = matches.map(u => {
    const norm = u.email.toLowerCase();
    const disabledAttr = u.chatPublicKey ? '' : 'disabled';
    return `
      <label class="user-picker-row" style="${u.chatPublicKey ? 'cursor:pointer;' : 'opacity:0.55;'}">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <div class="chat-dp-circle">${renderChatDpHtml(u.avatarUrl)}</div>
          <div style="display:flex;flex-direction:column;min-width:0;">
            <strong style="font-size:13px;">${escapeHtml(u.name)}</strong>
            <span class="mono" style="font-size:11.5px;color:var(--text-tertiary);">${escapeHtml(u.email)}${u.chatPublicKey ? '' : ' · Sign in once first'}</span>
          </div>
        </div>
        <input type="checkbox" value="${escapeHtml(norm)}" ${selectedGroupEmails.has(norm) ? 'checked' : ''} ${disabledAttr} onchange="toggleGroupMemberEmail('${escapeHtml(norm)}', this.checked)">
      </label>
    `;
  }).join('');
}

async function handleCreateGroupChat(e) {
  e.preventDefault();
  await ensureAutoChatKey();
  const title = document.getElementById('groupChatTitleInput').value.trim();
  if (!title || !state.chatKeyPair) return;
  const memberEmails = Array.from(selectedGroupEmails);
  if (memberEmails.length === 0) {
    showToast('Select at least 1 group member', 'error');
    return;
  }

  const roomKey = nacl.randomBytes(32);
  const myEmail = state.user.email.toLowerCase();
  const sealedKeys = {
    [myEmail]: sealThreadRoomKeyFor(roomKey, toB64(state.chatKeyPair.publicKey))
  };

  for (const em of memberEmails) {
    const peer = (state.chatDirectory || []).find(u => u.email.toLowerCase() === em);
    if (peer && peer.chatPublicKey) {
      sealedKeys[em] = sealThreadRoomKeyFor(roomKey, peer.chatPublicKey);
    }
  }

  const res = await fetch('/api/chat/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ type: 'group', title, memberEmails, sealedKeys })
  });
  if (res.ok) {
    const data = await res.json();
    closeModal('newGroupChatModal');
    await loadChatThreads();
    if (data.thread) openChatThread({ ...data.thread, displayName: title });
  } else {
    const err = await res.json();
    showToast(err.error || 'Could not create group', 'error');
  }
}

function saveCurrentThreadComposerState() {
  if (!state.activeChatThread?.id) return;
  const inp = document.getElementById('chatMessageInput');
  if (inp) state.chatDrafts.set(state.activeChatThread.id, inp.value);
  state.chatPendingMap.set(state.activeChatThread.id, [...(state.chatPendingFiles || [])]);
}

function backToChatThreadList() {
  saveCurrentThreadComposerState();
  exitChatSelectionMode();
  state.activeChatThread = null;
  state.chatPendingFiles = [];
  const inp = document.getElementById('chatMessageInput');
  if (inp) { inp.value = ''; autoResizeChatInput(inp); }
  renderChatPendingTray();
  document.body.classList.remove('mobile-chat-open');
  const tabShell = document.getElementById('chatTabContent');
  if (tabShell) tabShell.classList.remove('chat-in-conversation');
  const ws = document.getElementById('chatWorkspaceCard');
  if (ws) ws.classList.remove('in-conversation');
  document.getElementById('chatActivePane').style.display = 'none';
  document.getElementById('chatEmptyPane').style.display = 'block';
  loadChatThreads();
}

function renderActiveChatHeader(thread) {
  document.getElementById('activeChatTitle').textContent = thread.displayName || thread.title;
  const dpBox = document.getElementById('activeChatDp');
  if (dpBox) dpBox.innerHTML = renderChatDpHtml(thread.avatarUrl);

  const grpBtn = document.getElementById('btnGroupSettings');
  if (grpBtn) grpBtn.style.display = thread.type === 'group' ? 'inline-flex' : 'none';

  const subEl = document.getElementById('activeChatSubtitle');
  if (subEl) {
    if (thread.type === 'self') {
      subEl.innerHTML = `Self Note<br><span style="font-size:10px;opacity:0.85;">E2EE</span>`;
    } else if (thread.type === 'group') {
      const descPart = thread.description ? ` · ${escapeHtml(thread.description)}` : '';
      subEl.innerHTML = `${(thread.participants || []).length} members${descPart}<br><span style="font-size:10px;opacity:0.85;">E2EE</span>`;
    } else {
      subEl.innerHTML = `${escapeHtml(thread.peerEmail || '')}<br><span style="font-size:10px;opacity:0.85;">E2EE</span>`;
    }
  }
}

function applyGroupComposerPermission(thread) {
  const form = document.querySelector('#chatActivePane .chat-composer');
  const banner = document.getElementById('chatReadOnlyBanner');
  if (!form || !banner) return;
  if (thread?.type === 'group' && thread.settings?.sendMessages === 'admins') {
    const myEmail = (state.user?.email || '').toLowerCase();
    const admins = Array.isArray(thread.admins) && thread.admins.length > 0 ? thread.admins : [thread.ownerEmail];
    const isAdmin = admins.includes(myEmail);
    form.style.display = isAdmin ? 'flex' : 'none';
    banner.style.display = isAdmin ? 'none' : 'block';
  } else {
    form.style.display = 'flex';
    banner.style.display = 'none';
  }
}

async function openChatThread(thread) {
  saveCurrentThreadComposerState();
  exitChatSelectionMode();
  state.activeChatThread = thread;
  const inp = document.getElementById('chatMessageInput');
  if (inp) {
    inp.value = state.chatDrafts.get(thread.id) || '';
    autoResizeChatInput(inp);
  }
  state.chatPendingFiles = [...(state.chatPendingMap.get(thread.id) || [])];
  renderChatPendingTray();

  document.body.classList.toggle('mobile-chat-open', state.currentScope === 'chat');
  const tabShell = document.getElementById('chatTabContent');
  if (tabShell) tabShell.classList.add('chat-in-conversation');
  const ws = document.getElementById('chatWorkspaceCard');
  if (ws) ws.classList.add('in-conversation');
  document.getElementById('chatEmptyPane').style.display = 'none';
  document.getElementById('chatActivePane').style.display = 'flex';

  renderActiveChatHeader(thread);
  applyGroupComposerPermission(thread);

  await ensureAutoChatKey();
  if (!unwrapThreadRoomKey(thread)) {
    await autoRepairThreadKey(thread);
  }

  pushAppHistory({ chatId: thread.id });
  const matchThread = (state.chatThreads || []).find(t => t.id === thread.id);
  if (matchThread && matchThread.unreadCount) {
    matchThread.unreadCount = 0;
    updateChatUnreadBadges(state.chatThreads);
  }
  await fetchAndRenderChatMessages();
  loadChatThreads();
}

// --- WHATSAPP-STYLE GROUP SETTINGS ---
async function openGroupSettingsModal() {
  if (!state.activeChatThread || state.activeChatThread.type !== 'group') return;
  try {
    const res = await fetch('/api/chat/bootstrap', { headers: { 'Authorization': `Bearer ${state.token}` } });
    if (res.ok) {
      const d = await res.json();
      state.chatDirectory = d.directory || state.chatDirectory;
    }
  } catch (e) {}
  renderGroupSettingsModalContent(state.activeChatThread);
  openModal('groupSettingsModal');
}

function renderGroupSettingsModalContent(thread) {
  if (!thread) return;
  const myEmail = (state.user?.email || '').toLowerCase();
  const admins = Array.isArray(thread.admins) && thread.admins.length > 0 ? thread.admins : [thread.ownerEmail];
  const isAdmin = admins.includes(myEmail);
  const settings = thread.settings || { editInfo: 'all', sendMessages: 'all', addMembers: 'all' };

  const canEditInfo = isAdmin || settings.editInfo === 'all';
  const grpAvPrev = document.getElementById('grpAvatarPreviewBox');
  const grpUpBtn = document.getElementById('btnUploadGroupAvatar');
  const grpRemBtn = document.getElementById('btnRemoveGroupAvatar');
  if (grpAvPrev) grpAvPrev.innerHTML = renderChatDpHtml(thread.avatarUrl);
  if (grpUpBtn) grpUpBtn.style.display = canEditInfo ? 'inline-flex' : 'none';
  if (grpRemBtn) grpRemBtn.style.display = (canEditInfo && thread.avatarUrl) ? 'inline-flex' : 'none';

  document.getElementById('grpEditNameInput').value = thread.title || '';
  document.getElementById('grpEditDescInput').value = thread.description || '';
  document.getElementById('grpEditNameInput').disabled = !canEditInfo;
  document.getElementById('grpEditDescInput').disabled = !canEditInfo;
  document.getElementById('btnSaveGroupInfo').style.display = canEditInfo ? 'block' : 'none';

  const permSec = document.getElementById('grpPermissionsSection');
  if (permSec) {
    permSec.style.display = isAdmin ? 'block' : 'none';
    document.getElementById('grpPermEditInfo').value = settings.editInfo || 'all';
    document.getElementById('grpPermSendMsgs').value = settings.sendMessages || 'all';
    document.getElementById('grpPermAddMembers').value = settings.addMembers || 'all';
  }

  const addSec = document.getElementById('grpAddMemberSection');
  if (addSec) {
    addSec.style.display = (isAdmin || settings.addMembers === 'all') ? 'block' : 'none';
    document.getElementById('grpAddMemberSearch').value = '';
    renderGroupAddCandidates('');
  }

  const members = thread.participants || [];
  document.getElementById('grpMembersHeading').textContent = `Participants (${members.length})`;
  const listEl = document.getElementById('grpMembersList');
  listEl.innerHTML = members.map(em => {
    const dirUser = (state.chatDirectory || []).find(u => u.email.toLowerCase() === em.toLowerCase());
    const dispName = em.toLowerCase() === myEmail ? `${state.user.name} (You)` : (dirUser?.name || em.split('@')[0]);
    const avUrl = em.toLowerCase() === myEmail ? state.user?.avatarUrl : dirUser?.avatarUrl;
    const isTargetAdmin = admins.includes(em.toLowerCase());
    const isCreator = em.toLowerCase() === (thread.ownerEmail || '').toLowerCase();

    let actionsHtml = '';
    if (isAdmin && em.toLowerCase() !== myEmail) {
      actionsHtml = `
        <div style="display:flex;gap:4px;flex-shrink:0;">
          ${!isCreator ? `<button type="button" class="btn-secondary" style="height:26px;padding:0 8px;font-size:11px;" onclick="handleToggleGroupAdmin('${escapeHtml(em)}', ${!isTargetAdmin})">${isTargetAdmin ? 'Dismiss Admin' : 'Make Admin'}</button>` : ''}
          ${!isCreator ? `<button type="button" class="btn-secondary" style="height:26px;padding:0 8px;font-size:11px;color:var(--danger);" onclick="handleRemoveGroupMember('${escapeHtml(em)}')">Remove</button>` : ''}
        </div>
      `;
    }

    return `
      <div class="user-picker-row">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <div class="chat-dp-circle">${renderChatDpHtml(avUrl)}</div>
          <div style="min-width:0;">
            <div style="font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px;">
              <span>${escapeHtml(dispName)}</span>
              ${isTargetAdmin ? '<span class="badge active" style="font-size:10px;padding:1px 6px;">Admin</span>' : ''}
            </div>
            <div class="mono" style="font-size:11px;color:var(--text-tertiary);">${escapeHtml(em)}</div>
          </div>
        </div>
        ${actionsHtml}
      </div>
    `;
  }).join('');
}

function renderGroupAddCandidates(q) {
  const list = document.getElementById('grpAddCandidatesList');
  if (!list || !state.activeChatThread) return;
  const term = (q || '').trim().toLowerCase();
  const existing = new Set((state.activeChatThread.participants || []).map(x => x.toLowerCase()));
  const candidates = (state.chatDirectory || []).filter(u =>
    !existing.has(u.email.toLowerCase()) &&
    u.chatPublicKey &&
    (!term || u.name.toLowerCase().includes(term) || u.email.toLowerCase().includes(term))
  );
  if (candidates.length === 0) {
    list.innerHTML = '<div style="padding:10px;font-size:12px;color:var(--text-tertiary);">No additional E2EE users available</div>';
    return;
  }
  list.innerHTML = candidates.map(u => `
    <div class="user-picker-row">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        <div class="chat-dp-circle">${renderChatDpHtml(u.avatarUrl)}</div>
        <div style="min-width:0;">
          <strong style="display:block;font-size:12.5px;">${escapeHtml(u.name)}</strong>
          <span class="mono" style="font-size:11px;color:var(--text-tertiary);">${escapeHtml(u.email)}</span>
        </div>
      </div>
      <button type="button" class="btn-secondary" style="height:28px;padding:0 10px;font-size:11.5px;" onclick="handleAddGroupMember('${escapeHtml(u.email)}')">Add</button>
    </div>
  `).join('');
}

async function handleUploadGroupAvatar(files) {
  if (!state.activeChatThread || state.activeChatThread.type !== 'group' || !files || !files[0]) return;
  const fd = new FormData();
  fd.append('avatar', files[0]);
  try {
    const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/avatar`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${state.token}` },
      body: fd
    });
    const data = await res.json();
    if (res.ok && data.thread) {
      state.activeChatThread = { ...state.activeChatThread, ...data.thread, avatarUrl: data.avatarUrl };
      renderActiveChatHeader(state.activeChatThread);
      renderGroupSettingsModalContent(state.activeChatThread);
      loadChatThreads();
      showToast('Group photo updated', 'success');
    } else {
      showToast(data.error || 'Failed to update group photo', 'error');
    }
  } catch (e) {
    showToast('Group photo upload failed', 'error');
  } finally {
    const inp = document.getElementById('grpAvatarFileInput');
    if (inp) inp.value = '';
  }
}

async function handleRemoveGroupAvatar() {
  if (!state.activeChatThread || state.activeChatThread.type !== 'group') return;
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/avatar`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${state.token}` }
  });
  if (res.ok) {
    state.activeChatThread = { ...state.activeChatThread, avatarUrl: null, avatarFile: null };
    renderActiveChatHeader(state.activeChatThread);
    renderGroupSettingsModalContent(state.activeChatThread);
    loadChatThreads();
    showToast('Group photo removed', 'success');
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || 'Failed to remove group photo', 'error');
  }
}

async function handleSaveGroupInfo(e) {
  e.preventDefault();
  if (!state.activeChatThread) return;
  const title = document.getElementById('grpEditNameInput').value.trim();
  const description = document.getElementById('grpEditDescInput').value.trim();
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/group-settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ title, description })
  });
  const data = await res.json();
  if (res.ok && data.thread) {
    state.activeChatThread = { ...state.activeChatThread, ...data.thread, displayName: data.thread.title };
    renderActiveChatHeader(state.activeChatThread);
    loadChatThreads();
    showToast('Group info updated', 'success');
  } else {
    showToast(data.error || 'Failed to update group info', 'error');
  }
}

async function handleSaveGroupPermissions() {
  if (!state.activeChatThread) return;
  const settings = {
    editInfo: document.getElementById('grpPermEditInfo').value,
    sendMessages: document.getElementById('grpPermSendMsgs').value,
    addMembers: document.getElementById('grpPermAddMembers').value
  };
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/group-settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ settings })
  });
  const data = await res.json();
  if (res.ok && data.thread) {
    state.activeChatThread = { ...state.activeChatThread, ...data.thread };
    applyGroupComposerPermission(state.activeChatThread);
    renderGroupSettingsModalContent(state.activeChatThread);
    showToast('Group permissions updated', 'success');
  } else {
    showToast(data.error || 'Failed to update permissions', 'error');
  }
}

async function handleAddGroupMember(email) {
  if (!state.activeChatThread) return;
  await ensureAutoChatKey();
  const roomKey = unwrapThreadRoomKey(state.activeChatThread);
  const peer = (state.chatDirectory || []).find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!roomKey || !peer || !peer.chatPublicKey) {
    showToast('Cannot share group key with this user yet', 'error');
    return;
  }
  const sealedKeys = { [peer.email.toLowerCase()]: sealThreadRoomKeyFor(roomKey, peer.chatPublicKey) };
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/members/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ memberEmails: [peer.email], sealedKeys })
  });
  const data = await res.json();
  if (res.ok && data.thread) {
    state.activeChatThread = { ...state.activeChatThread, ...data.thread };
    renderActiveChatHeader(state.activeChatThread);
    renderGroupSettingsModalContent(state.activeChatThread);
    showToast(`Added ${peer.name} to group`, 'success');
  } else {
    showToast(data.error || 'Failed to add member', 'error');
  }
}

async function handleToggleGroupAdmin(targetEmail, makeAdmin) {
  if (!state.activeChatThread) return;
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/group-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ targetEmail, makeAdmin })
  });
  const data = await res.json();
  if (res.ok && data.thread) {
    state.activeChatThread = { ...state.activeChatThread, ...data.thread };
    renderGroupSettingsModalContent(state.activeChatThread);
    showToast(makeAdmin ? 'Promoted to Group Admin' : 'Removed Admin role', 'success');
  } else {
    showToast(data.error || 'Failed to update admin role', 'error');
  }
}

async function handleRemoveGroupMember(targetEmail) {
  if (!state.activeChatThread) return;
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/members/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ targetEmail })
  });
  const data = await res.json();
  if (res.ok && data.thread) {
    state.activeChatThread = { ...state.activeChatThread, ...data.thread };
    renderActiveChatHeader(state.activeChatThread);
    renderGroupSettingsModalContent(state.activeChatThread);
    showToast('Member removed from group', 'success');
  } else {
    showToast(data.error || 'Failed to remove member', 'error');
  }
}

async function handleLeaveGroup() {
  if (!state.activeChatThread) return;
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/leave`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${state.token}` }
  });
  if (res.ok) {
    closeModal('groupSettingsModal');
    showToast('You exited the group', 'success');
    backToChatThreadList();
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || 'Failed to exit group', 'error');
  }
}

async function markActiveChatThreadRead(chatId) {
  if (!chatId || !state.token) return;
  try {
    const match = (state.chatThreads || []).find(t => t.id === chatId);
    if (match && match.unreadCount) {
      match.unreadCount = 0;
      updateChatUnreadBadges(state.chatThreads);
    }
    await fetch(`/api/chat/threads/${encodeURIComponent(chatId)}/read`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    loadChatThreads();
  } catch (e) {}
}

function decryptChatMessagePayload(msg, roomKey) {
  if (!roomKey) return { text: '[Key unavailable]', error: true };
  try {
    const plainBytes = nacl.secretbox.open(fromB64(msg.ciphertext), fromB64(msg.nonce), roomKey);
    if (!plainBytes) return { text: '[Unable to decrypt]', error: true };
    return JSON.parse(bytesToUtf8(plainBytes));
  } catch (e) {
    return { text: '[Corrupt ciphertext]', error: true };
  }
}

function renderChatTickHtml(deliveryStatus) {
  const st = deliveryStatus || 'sent';
  if (st === 'sent') {
    return '<span class="chat-tick-svg sent" title="Sent"><svg width="11" height="10" viewBox="0 0 12 10" fill="none"><path d="M1.5 5.2L4.3 8L10.5 1.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
  }
  const cls = st === 'read' ? 'read' : 'delivered';
  const title = st === 'read' ? 'Read' : 'Delivered';
  return `<span class="chat-tick-svg ${cls}" title="${title}"><svg width="16" height="10" viewBox="0 0 17 10" fill="none"><path d="M1.2 5.2L4 8L9.8 2" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.8 5.2L8.6 8L14.8 2" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
}

async function fetchAndRenderChatMessages() {
  if (!state.activeChatThread) return;
  const feed = document.getElementById('chatMessagesFeed');
  feed.innerHTML = '<div style="padding:12px;color:var(--text-tertiary);font-size:12px;">Loading messages...</div>';
  const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}/messages`, {
    headers: { 'Authorization': `Bearer ${state.token}` }
  });
  if (!res.ok) {
    feed.innerHTML = '<div style="padding:12px;color:var(--danger);font-size:12px;">Could not load chat</div>';
    return;
  }
  const data = await res.json();
  const roomKey = unwrapThreadRoomKey(state.activeChatThread);
  feed.innerHTML = '';
  const msgs = data.messages || [];
  if (msgs.length === 0) {
    feed.innerHTML = '<div style="padding:24px;color:var(--text-tertiary);text-align:center;font-size:12.5px;">No messages yet. Messages &amp; media are E2EE encrypted.</div>';
    return;
  }
  msgs.forEach(m => renderSingleChatMessage(m, roomKey));
  feed.scrollTop = feed.scrollHeight;
  initLucide();
}

function appendIncomingEncryptedMessage(msg) {
  if (!state.activeChatThread || msg.chatId !== state.activeChatThread.id) return;
  if (document.querySelector(`[data-chat-msg-id="${msg.id}"]`)) return;
  const feed = document.getElementById('chatMessagesFeed');
  if (feed.children.length === 1 && !feed.firstElementChild?.dataset?.chatMsgId) feed.innerHTML = '';
  const roomKey = unwrapThreadRoomKey(state.activeChatThread);
  renderSingleChatMessage(msg, roomKey);
  feed.scrollTop = feed.scrollHeight;
  initLucide();
}

function enterChatSelectionMode(firstMsgId) {
  state.chatSelectionMode = true;
  if (firstMsgId) state.chatSelectedIds.add(firstMsgId);
  updateChatSelectionUI();
}

function toggleChatMsgSelection(msgId) {
  if (!msgId) return;
  if (state.chatSelectedIds.has(msgId)) state.chatSelectedIds.delete(msgId);
  else state.chatSelectedIds.add(msgId);

  if (state.chatSelectedIds.size === 0) {
    exitChatSelectionMode();
  } else {
    updateChatSelectionUI();
  }
}

function exitChatSelectionMode() {
  state.chatSelectionMode = false;
  state.chatSelectedIds.clear();
  updateChatSelectionUI();
}

function updateChatSelectionUI() {
  const bar = document.getElementById('chatSelectionBar');
  const hdr = document.getElementById('chatConvHeader');
  const countEl = document.getElementById('chatSelectCount');
  if (bar && hdr) {
    if (state.chatSelectionMode && state.chatSelectedIds.size > 0) {
      bar.style.display = 'flex';
      hdr.style.display = 'none';
      if (countEl) countEl.textContent = `${state.chatSelectedIds.size} selected`;
    } else {
      bar.style.display = 'none';
      hdr.style.display = 'flex';
    }
  }
  document.querySelectorAll('.chat-msg-bubble[data-chat-msg-id]').forEach(el => {
    const id = el.dataset.chatMsgId;
    el.classList.toggle('selected', state.chatSelectedIds.has(id));
  });
}

async function deleteSelectedChatMessages() {
  const ids = Array.from(state.chatSelectedIds);
  if (ids.length === 0) return;
  const res = await fetch('/api/chat/messages/bulk-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({ ids })
  });
  if (res.ok) {
    ids.forEach(id => {
      const el = document.querySelector(`[data-chat-msg-id="${id}"]`);
      if (el) el.remove();
    });
    exitChatSelectionMode();
    loadChatThreads();
    showToast(`Permanently deleted ${ids.length} message(s)`, 'success');
  } else {
    showToast('Failed to delete messages', 'error');
  }
}

function renderSingleChatMessage(msg, roomKey) {
  const feed = document.getElementById('chatMessagesFeed');
  const payload = decryptChatMessagePayload(msg, roomKey);
  const mine = msg.senderEmail.toLowerCase() === state.user.email.toLowerCase();
  const isGroup = state.activeChatThread?.type === 'group';

  const div = document.createElement('div');
  div.className = `chat-msg-bubble ${mine ? 'mine' : ''} ${state.chatSelectedIds.has(msg.id) ? 'selected' : ''}`;
  div.dataset.chatMsgId = msg.id;

  let bodyHtml = '';
  if (isGroup && !mine && msg.senderName) {
    bodyHtml += `<div class="chat-sender-label">${escapeHtml(msg.senderName)}</div>`;
  }
  if (msg.attachmentId && payload.fileName) {
    bodyHtml += `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px;background:rgba(0,0,0,0.22);border-radius:6px;margin-bottom:${payload.text ? '6px' : '0'};">
        <div style="min-width:0;">
          <div style="font-weight:600;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(payload.fileName)}</div>
          <div class="mono" style="font-size:11px;color:var(--text-tertiary);">${formatBytes(payload.fileSize || msg.attachmentSize)}</div>
        </div>
        <button type="button" class="btn-secondary" style="height:28px;padding:0 10px;font-size:11.5px;flex-shrink:0;" onclick="event.stopPropagation(); openE2eeAttachment('${escapeHtml(msg.attachmentId)}', '${escapeHtml(payload.fileNonce || '')}', '${escapeHtml(payload.fileName)}', '${escapeHtml(payload.mimeType || 'application/octet-stream')}')">
          Open
        </button>
      </div>
    `;
  }
  if (payload.text) {
    bodyHtml += `<div style="white-space:pre-wrap;">${escapeHtml(payload.text)}</div>`;
  }

  const tickHtml = mine ? renderChatTickHtml(msg.deliveryStatus || 'sent') : '';
  div.innerHTML = `
    ${bodyHtml}
    <div class="chat-msg-meta">
      <span class="mono">${new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
      ${tickHtml}
    </div>
  `;

  // Long-press multi-select delete support (touch + desktop mouse)
  let pressTimer = null;
  let longPressed = false;
  const startPress = (e) => {
    if (e.target.closest('button')) return;
    longPressed = false;
    pressTimer = setTimeout(() => {
      longPressed = true;
      enterChatSelectionMode(msg.id);
    }, 450);
  };
  const cancelPress = () => {
    if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
  };

  div.addEventListener('touchstart', startPress, { passive: true });
  div.addEventListener('touchend', cancelPress);
  div.addEventListener('touchmove', cancelPress);
  div.addEventListener('touchcancel', cancelPress);
  div.addEventListener('mousedown', startPress);
  div.addEventListener('mouseup', cancelPress);
  div.addEventListener('mouseleave', cancelPress);
  div.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    enterChatSelectionMode(msg.id);
  });
  div.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (longPressed) { longPressed = false; return; }
    if (state.chatSelectionMode) {
      toggleChatMsgSelection(msg.id);
    }
  });

  feed.appendChild(div);
}

function stageChatAttachments(files) {
  if (!files || files.length === 0) return;
  const arr = Array.from(files);
  for (const f of arr) {
    if (f.size > 120 * 1024 * 1024) {
      showToast(`"${f.name}" exceeds 120 MB encrypted chat limit`, 'error');
      continue;
    }
    state.chatPendingFiles.push(f);
  }
  const inp = document.getElementById('chatAttachmentInput');
  if (inp) inp.value = '';
  renderChatPendingTray();
}

function removeStagedChatFile(idx) {
  state.chatPendingFiles.splice(idx, 1);
  renderChatPendingTray();
}

function renderChatPendingTray() {
  const tray = document.getElementById('chatPendingTray');
  if (!tray) return;
  if (!state.chatPendingFiles || state.chatPendingFiles.length === 0) {
    tray.style.display = 'none';
    tray.innerHTML = '';
    return;
  }
  tray.style.display = 'flex';
  tray.innerHTML = state.chatPendingFiles.map((f, idx) => `
    <div class="chat-pending-chip">
      <span>${escapeHtml(f.name)} (${formatBytes(f.size)})</span>
      <button type="button" onclick="removeStagedChatFile(${idx})" title="Remove">&times;</button>
    </div>
  `).join('');
}

async function handleSendChatMessage(e) {
  e.preventDefault();
  if (!state.activeChatThread) return;
  await ensureAutoChatKey();
  if (!state.chatKeyPair) return;

  const input = document.getElementById('chatMessageInput');
  const text = input.value.trim();
  const queuedFiles = [...state.chatPendingFiles];

  if (!text && queuedFiles.length === 0) return;

  let roomKey = unwrapThreadRoomKey(state.activeChatThread);
  if (!roomKey) {
    roomKey = await autoRepairThreadKey(state.activeChatThread);
  }
  if (!roomKey) { showToast('Encryption key initializing, try again', 'error'); return; }

  input.value = '';
  autoResizeChatInput(input);
  state.chatDrafts.delete(state.activeChatThread.id);
  state.chatPendingFiles = [];
  state.chatPendingMap.delete(state.activeChatThread.id);
  renderChatPendingTray();

  if (queuedFiles.length > 0) {
    for (let i = 0; i < queuedFiles.length; i++) {
      const file = queuedFiles[i];
      const caption = (i === queuedFiles.length - 1) ? text : '';
      try {
        const buf = new Uint8Array(await file.arrayBuffer());
        const fileNonce = nacl.randomBytes(24);
        const encryptedBytes = nacl.secretbox(buf, fileNonce, roomKey);

        const fd = new FormData();
        fd.append('chatId', state.activeChatThread.id);
        fd.append('blob', new Blob([encryptedBytes], { type: 'application/octet-stream' }), 'encrypted.e2ee');

        const upData = await uploadWithProgress('/api/chat/attachments', fd, `Sending ${file.name}`);
        const msgNonce = nacl.randomBytes(24);
        const metaPlain = utf8ToBytes(JSON.stringify({
          kind: 'file',
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          fileNonce: toB64(fileNonce),
          text: caption
        }));
        const cipher = nacl.secretbox(metaPlain, msgNonce, roomKey);

        const msgRes = await fetch('/api/chat/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
          body: JSON.stringify({
            chatId: state.activeChatThread.id,
            nonce: toB64(msgNonce),
            ciphertext: toB64(cipher),
            attachmentId: upData.blobId,
            attachmentSize: upData.size
          })
        });
        if (msgRes.ok) {
          const data = await msgRes.json();
          if (data.message) appendIncomingEncryptedMessage(data.message);
        }
      } catch (err) {
        if (err.message !== 'Upload cancelled') {
          showToast('Failed to send attachment', 'error');
        }
      }
    }
    return;
  }

  const nonce = nacl.randomBytes(24);
  const plainBytes = utf8ToBytes(JSON.stringify({ kind: 'text', text }));
  const cipher = nacl.secretbox(plainBytes, nonce, roomKey);

  const res = await fetch('/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.token}` },
    body: JSON.stringify({
      chatId: state.activeChatThread.id,
      nonce: toB64(nonce),
      ciphertext: toB64(cipher)
    })
  });
  if (res.ok) {
    const data = await res.json();
    if (data.message) appendIncomingEncryptedMessage(data.message);
  } else {
    showToast('Failed to send message', 'error');
  }
}

async function openE2eeAttachment(blobId, fileNonceB64, fileName, mimeType) {
  if (!state.activeChatThread) return;
  await ensureAutoChatKey();
  if (!state.chatKeyPair) return;
  const roomKey = unwrapThreadRoomKey(state.activeChatThread);
  if (!roomKey) { showToast('Key unavailable', 'error'); return; }

  let objUrl = state.chatBlobCache.get(blobId);
  if (!objUrl) {
    const res = await fetch(`/api/chat/attachments/${encodeURIComponent(blobId)}`, {
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    if (!res.ok) { showToast('Attachment unavailable', 'error'); return; }
    const enc = new Uint8Array(await res.arrayBuffer());
    const plain = nacl.secretbox.open(enc, fromB64(fileNonceB64), roomKey);
    if (!plain) { showToast('Decryption failed', 'error'); return; }
    objUrl = URL.createObjectURL(new Blob([plain], { type: mimeType || 'application/octet-stream' }));
    state.chatBlobCache.set(blobId, objUrl);
  }

  document.getElementById('previewFileName').textContent = fileName;
  document.getElementById('previewDownloadLink').href = objUrl;
  document.getElementById('previewDownloadLink').download = fileName;
  const body = document.getElementById('previewBody');
  if (mimeType.startsWith('image/')) {
    body.innerHTML = `<img src="${objUrl}" alt="${escapeHtml(fileName)}" style="max-width:100%;max-height:74vh;object-fit:contain;">`;
  } else if (mimeType.startsWith('video/')) {
    body.innerHTML = `<video src="${objUrl}" controls playsinline style="width:100%;max-height:74vh;background:#000;border-radius:8px;"></video>`;
  } else if (mimeType.startsWith('audio/')) {
    body.innerHTML = `<audio src="${objUrl}" controls style="width:100%;max-width:460px;"></audio>`;
  } else if (mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf')) {
    renderInlinePdfViewer(body, objUrl, fileName, objUrl);
  } else {
    body.innerHTML = `<div style="padding:24px;text-align:center;"><p style="margin-bottom:12px;">${escapeHtml(fileName)}</p><a href="${objUrl}" download="${escapeHtml(fileName)}" class="btn-primary" style="text-decoration:none;">Save File</a></div>`;
  }
  openModal('previewModal');
}

function deleteActiveChatThread() {
  if (!state.activeChatThread) return;
  const title = state.activeChatThread.displayName || state.activeChatThread.title;
  showConfirmDialog('Delete Chat', `Permanently delete "${title}"? All messages and files will be deleted immediately.`, 'Delete Chat', async () => {
    const res = await fetch(`/api/chat/threads/${encodeURIComponent(state.activeChatThread.id)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    if (res.ok) {
      showToast('Chat removed', 'success');
      backToChatThreadList();
    }
  });
}
