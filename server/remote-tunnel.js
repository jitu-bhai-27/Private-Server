const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const mailer = require('./mailer');

const DATA_DIR = path.join(__dirname, '..', 'data');
const REMOTE_URL_FILE = path.join(DATA_DIR, 'remote-url.txt');

let tunnelChild = null;
let currentRemoteUrl = '';
let stopping = false;
let restartTimer = null;
let activeContext = { port: 8081, lanUrl: '', hostName: os.hostname() };

function findBinary(winCandidates, unixCandidates, cmdName) {
  const list = process.platform === 'win32' ? winCandidates : unixCandidates;
  for (const p of list) {
    if (p && fs.existsSync(p)) return p;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [cmdName], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 }).toString().trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch (e) {}
  return null;
}

function findCloudflaredBinary() {
  return findBinary(
    [
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
      path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'cloudflared.exe')
    ],
    ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared'],
    'cloudflared'
  );
}

function findTailscaleBinary() {
  return findBinary(
    [
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'
    ],
    ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/usr/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'],
    'tailscale'
  );
}

function persistAndNotifyRemoteUrl(url, mode) {
  const clean = url ? String(url).trim().replace(/\/+$/, '') : '';
  if (!clean) return;
  currentRemoteUrl = clean;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REMOTE_URL_FILE, clean + '\n', 'utf8');
  } catch (e) {}

  // Send 1-time email notification to Admin via Brevo if URL changed or first boot
  mailer.sendRemoteUrlNotificationEmail({
    remoteUrl: clean,
    lanUrl: activeContext.lanUrl,
    mode,
    hostName: activeContext.hostName
  }).catch(() => {});
}

function getUrl() {
  const fixedUrl = String(process.env.REMOTE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (fixedUrl) return fixedUrl;
  return currentRemoteUrl || null;
}

function stop() {
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (tunnelChild) {
    try { tunnelChild.kill(); } catch (e) {}
    tunnelChild = null;
  }
}

function tryEnsureTailscaleFunnel(port, callback) {
  const tsBin = findTailscaleBinary();
  if (!tsBin) return callback(null);

  execFile(tsBin, ['status', '--json'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
    if (err || !stdout) return callback(null);
    let status;
    try { status = JSON.parse(stdout); } catch (e) { return callback(null); }
    if (!status || status.BackendState !== 'Running' || !status.Self || !status.Self.DNSName) {
      return callback(null);
    }
    const dnsName = String(status.Self.DNSName).replace(/\.+$/, '');
    const tsUrl = `https://${dnsName}`;

    // Verify funnel is active on this port cleanly in background
    execFile(tsBin, ['funnel', '--bg', String(port)], { timeout: 6000, windowsHide: true }, (fErr) => {
      if (fErr) return callback(null);
      return callback(tsUrl);
    });
  });
}

function startCloudflared({ port, namedToken = '', fixedUrl = '' }) {
  const bin = findCloudflaredBinary();
  if (!bin) {
    if (fixedUrl) {
      persistAndNotifyRemoteUrl(fixedUrl, 'Configured Custom Domain');
    } else {
      console.log('Remote Tunnel: cloudflared / Tailscale not configured yet (run setup.cmd).');
    }
    return;
  }

  const launch = () => {
    if (stopping) return;
    const args = namedToken
      ? ['tunnel', '--no-autoupdate', 'run', '--token', namedToken]
      : ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${port}`];

    tunnelChild = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const handleLogChunk = (chunk) => {
      const text = chunk.toString('utf8');
      if (!namedToken) {
        const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match && match[0] && match[0] !== currentRemoteUrl) {
          persistAndNotifyRemoteUrl(match[0], 'Cloudflare Quick Tunnel');
          console.log(`Remote Anywhere URL (HTTPS/WSS): ${currentRemoteUrl}`);
        }
      }
    };

    tunnelChild.stdout?.on('data', handleLogChunk);
    tunnelChild.stderr?.on('data', handleLogChunk);

    tunnelChild.on('exit', () => {
      tunnelChild = null;
      if (!stopping) {
        restartTimer = setTimeout(launch, 8000);
      }
    });

    tunnelChild.on('error', () => {
      tunnelChild = null;
      if (!stopping) {
        restartTimer = setTimeout(launch, 10000);
      }
    });
  };

  if (namedToken && fixedUrl) {
    persistAndNotifyRemoteUrl(fixedUrl, 'Custom Paid Domain (Cloudflare Named Tunnel)');
    console.log(`Remote Custom Domain Active: ${fixedUrl}`);
  } else if (namedToken) {
    console.log('Cloudflare Named Tunnel running (set REMOTE_PUBLIC_URL in .env to display your domain).');
  }

  launch();
}

function start(port, meta = {}) {
  stopping = false;
  activeContext = {
    port,
    lanUrl: meta.lanUrl || '',
    hostName: meta.hostName || os.hostname()
  };

  if (process.env.ALLOW_REMOTE_ACCESS === 'false') {
    return;
  }

  const fixedUrl = String(process.env.REMOTE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const namedToken = String(process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();

  // Priority 1: Future / Custom Paid Domain via Cloudflare Tunnel Token in .env
  if (namedToken) {
    startCloudflared({ port, namedToken, fixedUrl });
    return;
  }

  // Priority 2: Explicit REMOTE_PUBLIC_URL in .env (Tailscale .ts.net OR Custom Reverse Proxy Domain)
  if (fixedUrl) {
    if (/\.ts\.net$/i.test(new URL(fixedUrl).hostname)) {
      tryEnsureTailscaleFunnel(port, (tsUrl) => {
        persistAndNotifyRemoteUrl(tsUrl || fixedUrl, 'Tailscale Funnel (Fixed Domain)');
        console.log(`Remote Fixed URL (Tailscale Funnel): ${currentRemoteUrl}`);
      });
    } else {
      persistAndNotifyRemoteUrl(fixedUrl, 'Custom Public Domain');
      console.log(`Remote Custom Domain Active: ${fixedUrl}`);
    }
    return;
  }

  // Priority 3: Auto-detect logged-in Tailscale Funnel before falling back to Quick Tunnel
  tryEnsureTailscaleFunnel(port, (tsUrl) => {
    if (tsUrl) {
      persistAndNotifyRemoteUrl(tsUrl, 'Tailscale Funnel (Fixed Domain)');
      console.log(`Remote Fixed URL (Tailscale Funnel): ${currentRemoteUrl}`);
      return;
    }
    startCloudflared({ port });
  });
}

process.once('exit', stop);

module.exports = {
  start,
  stop,
  getUrl
};
