#!/usr/bin/env node
/**
 * Cross-platform OS-detecting setup launcher for Private Server.
 * Supports Windows (win32), macOS (darwin), and Linux (linux).
 */
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const rootDir = __dirname;
const args = process.argv.slice(2);
const platform = os.platform();

let cmd;
let cmdArgs;

if (platform === 'win32') {
  cmd = 'cmd.exe';
  cmdArgs = ['/c', path.join(rootDir, 'setup.cmd'), ...args];
} else if (platform === 'darwin' || platform === 'linux') {
  cmd = 'bash';
  cmdArgs = [path.join(rootDir, 'setup.sh'), ...args];
} else {
  console.error(`Unsupported operating system: ${platform}`);
  process.exit(1);
}

console.log(`Detected OS: ${platform} (${os.arch()}) — launching native setup...`);
const child = spawn(cmd, cmdArgs, { cwd: rootDir, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (err) => {
  console.error('Failed to start setup:', err.message);
  process.exit(1);
});
