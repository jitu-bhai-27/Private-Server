const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '..', '.env');

function stripQuotes(val) {
  const s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function formatEnvValue(val) {
  const s = String(val ?? '');
  if (s === '') return '';
  if (/[\s#'"\\]/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function readEnvFileValues(envPath = ENV_PATH) {
  const result = {};
  try {
    if (!fs.existsSync(envPath)) return result;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = stripQuotes(line.slice(eqIdx + 1));
      if (key) result[key] = val;
    }
  } catch (e) {}
  return result;
}

function updateEnvKeys(updates = {}, envPath = ENV_PATH) {
  if (!updates || typeof updates !== 'object') return;
  const entries = Object.entries(updates).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;

  let lines = [];
  let eol = '\n';
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf8');
    if (raw.includes('\r\n')) eol = '\r\n';
    lines = raw.split(/\r?\n/);
  }

  const remaining = new Map(entries.map(([k, v]) => [k, String(v)]));
  const updatedLines = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) return line;
    const key = line.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const nextVal = remaining.get(key);
      remaining.delete(key);
      process.env[key] = nextVal;
      return `${key}=${formatEnvValue(nextVal)}`;
    }
    return line;
  });

  for (const [key, val] of remaining.entries()) {
    process.env[key] = val;
    updatedLines.push(`${key}=${formatEnvValue(val)}`);
  }

  // Keep clean single trailing newline
  const finalContent = updatedLines.join(eol).replace(/(?:\r?\n)*$/, eol);
  fs.writeFileSync(envPath, finalContent, 'utf8');
}

module.exports = {
  ENV_PATH,
  readEnvFileValues,
  updateEnvKeys
};
