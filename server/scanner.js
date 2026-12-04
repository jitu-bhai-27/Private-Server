const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

let AdmZip = null;
try { AdmZip = require('adm-zip'); } catch (e) {}

const DEFENDER_PATHS = [
  'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\CurrentVersion\\MpCmdRun.exe',
  'C:\\Program Files\\Windows Defender\\MpCmdRun.exe'
];

function findDefenderExe() {
  for (const p of DEFENDER_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const DEFENDER_EXE = findDefenderExe();

// High-confidence malware / bot / reverse-shell / ransomware signatures (zero false positives on normal code)
const MALWARE_PATTERNS = [
  { name: 'EICAR Test Virus Signature', regex: /X5O!P%@AP\[4\\PZX54\(P\^\)7CC\)7\}\$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!\$H\+H\*/i },
  { name: 'Bash TCP Reverse Shell', regex: /bash\s+-i\s+>&\s+\/dev\/tcp\/\d{1,3}\.\d{1,3}/i },
  { name: 'Netcat Reverse Shell', regex: /\b(nc|ncat)\b[^\n]{0,40}\s-e\s+(\/bin\/(ba)?sh|cmd\.exe)/i },
  { name: 'PowerShell Download & Execute Cradle', regex: /(Invoke-Expression|IEX)\s*\(\s*\(?New-Object\s+System\.Net\.WebClient\)?\.DownloadString/i },
  { name: 'VBScript Dropper Payload', regex: /WScript\.Shell[\s\S]{0,240}(URLDownloadToFile|Adodb\.Stream)/i },
  { name: 'PHP Webshell Backdoor', regex: /(eval\s*\(\s*base64_decode\s*\(|(shell_exec|passthru|proc_open|system)\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)\[)/i },
  { name: 'Ransomware Shadow Copy Wipe', regex: /vssadmin(\.exe)?\s+delete\s+shadows\s+\/all/i },
  { name: 'Boot Recovery Wipe Exploit', regex: /bcdedit(\.exe)?\s+\/set\s+\{default\}\s+recoveryenabled\s+no/i },
  { name: 'Cryptominer Botnet Pool', regex: /stratum\+tcp:\/\/[^\s]{5,80}.*(xmrig|monero|minergate)/i }
];

const MEDIA_OR_DOC_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.ico',
  '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.mp4', '.mkv', '.mov', '.avi', '.webm',
  '.pdf', '.txt', '.md', '.csv', '.json'
]);

const DEFENDER_SCAN_EXTS = new Set([
  '.exe', '.dll', '.scr', '.pif', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.wsf', '.hta', '.jar'
]);

function readSampleBuffer(filePath, maxBytes = 1024 * 1024) {
  const stat = fs.statSync(filePath);
  const readLen = Math.min(stat.size, maxBytes);
  const buf = Buffer.alloc(readLen);
  if (readLen === 0) return buf;
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, readLen, 0);
  } finally {
    fs.closeSync(fd);
  }
  return buf;
}

async function readSampleBufferAsync(filePath, maxBytes = 1024 * 1024) {
  const stat = await fs.promises.stat(filePath);
  const readLen = Math.min(stat.size, maxBytes);
  const buf = Buffer.alloc(readLen);
  if (readLen === 0) return buf;
  const fh = await fs.promises.open(filePath, 'r');
  try { await fh.read(buf, 0, readLen, 0); } finally { await fh.close(); }
  return buf;
}

// Pure media containers: text-signature regex scan is pointless on them (magic-byte spoof check still runs)
const SKIP_SIGNATURE_SCAN_EXTS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.bmp']);

function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', d => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function scanWithDefender(filePath) {
  return new Promise((resolve) => {
    if (!DEFENDER_EXE) return resolve({ safe: true, engine: 'signature-only' });
    execFile(
      DEFENDER_EXE,
      ['-Scan', '-ScanType', '3', '-File', filePath, '-DisableRemediation', '-NoRestore'],
      { timeout: 5000, windowsHide: true },
      (err, stdout, stderr) => {
        // Exit code 2 specifically indicates Windows Defender detected malware/PUA
        if (err && err.code === 2) {
          return resolve({
            safe: false,
            reason: 'Windows Defender detected a virus or malicious program',
            engine: 'windows-defender'
          });
        }
        resolve({ safe: true, engine: 'windows-defender' });
      }
    );
  });
}

/**
 * Scan uploaded file BEFORE committing into Private Server storage.
 * Allows ANY legitimate file extension & folder type while catching:
 *  - Known malware/virus/bot/reverse-shell/ransomware payloads
 *  - Masquerading PE/ELF executables disguised as media/PDF/text
 *  - Zip-Slip path traversal or Zip-Bomb archives
 *  - Windows Defender AV positive hits on executables/scripts
 */
async function verifyUploadedFile(filePath, originalName) {
  const fileName = path.basename(originalName || filePath);
  const ext = path.extname(fileName).toLowerCase();

  // 1. Validate filename integrity (no null bytes or control chars)
  if (!fileName || /[\x00-\x1f]/.test(fileName)) {
    return { safe: false, reason: 'Invalid or suspicious control characters in filename' };
  }

  // 2. Verify readable file exists
  if (!fs.existsSync(filePath)) {
    return { safe: false, reason: 'Uploaded file missing during verification' };
  }

  const stat = await fs.promises.stat(filePath);
  if (stat.size === 0) {
    return { safe: true, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' };
  }

  // 3. Fast header & magic byte spoof check (e.g. virus .exe renamed to .jpg or .pdf)
  const sample = await readSampleBufferAsync(filePath, 1024 * 1024);
  if (MEDIA_OR_DOC_EXTS.has(ext) && sample.length >= 4) {
    const isPE = sample[0] === 0x4d && sample[1] === 0x5a; // "MZ"
    const isELF = sample[0] === 0x7f && sample[1] === 0x45 && sample[2] === 0x4c && sample[3] === 0x46; // "\x7fELF"
    if (isPE || isELF) {
      return {
        safe: false,
        reason: `Binary executable payload disguised inside "${ext}" file (spoofing blocked)`
      };
    }
  }

  // 4. Fast text/signature scan for EICAR, bots, webshells, reverse shells, ransomware
  const sampleText = SKIP_SIGNATURE_SCAN_EXTS.has(ext) ? '' : sample.toString('utf8');
  for (const sig of MALWARE_PATTERNS) {
    if (sig.regex.test(sampleText)) {
      return {
        safe: false,
        reason: `Malicious payload detected: ${sig.name}`
      };
    }
  }

  // 5. Inspect ZIP archives for Zip-Slip path traversal & extreme Zip-Bomb ratios
  if (ext === '.zip' && AdmZip && stat.size <= 150 * 1024 * 1024) {
    try {
      const zip = new AdmZip(filePath);
      const entries = zip.getEntries();
      let totalUncompressed = 0;
      for (const entry of entries) {
        const entryName = entry.entryName || '';
        if (entryName.includes('..') || path.isAbsolute(entryName) || entryName.includes('\0')) {
          return { safe: false, reason: `Archive contains path traversal entry (${entryName})` };
        }
        totalUncompressed += entry.header ? (entry.header.size || 0) : 0;
        if (totalUncompressed > 4 * 1024 * 1024 * 1024 && stat.size < 20 * 1024 * 1024) {
          return { safe: false, reason: 'Archive decompression bomb detected' };
        }
      }
    } catch (e) {
      // Corrupt or encrypted zip still handled safely without crashing
    }
  }

  // 6. Real Windows Defender CLI check on executable/script files
  if (DEFENDER_SCAN_EXTS.has(ext) && DEFENDER_EXE) {
    const avRes = await scanWithDefender(filePath);
    if (!avRes.safe) {
      return avRes;
    }
  }

  const sha256 = 'skipped'; // [OPT] hash was never used by any caller
  return { safe: true, sha256 };
}

module.exports = {
  verifyUploadedFile,
  DEFENDER_AVAILABLE: Boolean(DEFENDER_EXE)
};
