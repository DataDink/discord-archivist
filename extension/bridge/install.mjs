#!/usr/bin/env node
// One-time setup for answering through your Claude subscription.
//
//   node install.mjs              set up (safe to run again, e.g. after moving the folder)
//   node install.mjs --uninstall  remove everything this script created
//
// It registers the small bridge program in this folder (host.mjs) with Chrome
// so that only the Discord Archivist extension can start it. Nothing is
// downloaded and nothing needs administrator rights.
//
// Options (mostly for testing): --home <dir>  --manifest-dir <dir>  --claude <path>
//                               --claude-command <cmd,arg,...>

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_NAME = 'com.discord_archivist.bridge';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

function option(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}
const uninstall = process.argv.includes('--uninstall');
const home = path.resolve(option('home') || path.join(os.homedir(), '.discord-archivist'));
const manifestDirOverride = option('manifest-dir');

function say(text = '') {
  process.stdout.write(`${text}\n`);
}

/** Chrome derives an unpacked extension's ID from the "key" in its manifest. */
function extensionId() {
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'manifest.json'), 'utf8'));
  const hash = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findClaude() {
  const given = option('claude');
  if (given) return isFile(given) ? path.resolve(given) : null;
  const userHome = os.homedir();
  const names = IS_WINDOWS ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(userHome, '.local', 'bin'),
    ...(IS_WINDOWS ? [path.join(process.env.APPDATA || '', 'npm')] : ['/usr/local/bin', '/opt/homebrew/bin', path.join(userHome, '.claude', 'local'), path.join(userHome, '.npm-global', 'bin')]),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Folders (macOS/Linux) where Chromium-family browsers look for native helpers. */
function manifestDirs() {
  if (manifestDirOverride) return [path.resolve(manifestDirOverride)];
  const userHome = os.homedir();
  const bases = IS_MAC
    ? ['Google/Chrome', 'Google/Chrome Beta', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge'].map((p) => path.join(userHome, 'Library', 'Application Support', p))
    : ['google-chrome', 'google-chrome-beta', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge'].map((p) => path.join(userHome, '.config', p));
  // Chrome always; the others only if that browser is installed.
  return bases.filter((base, i) => i === 0 || fs.existsSync(base)).map((base) => path.join(base, 'NativeMessagingHosts'));
}

const WINDOWS_KEYS = ['Google\\Chrome', 'Chromium', 'BraveSoftware\\Brave-Browser', 'Microsoft\\Edge'].map((p) => `HKCU\\Software\\${p}\\NativeMessagingHosts\\${HOST_NAME}`);

function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

function remove() {
  if (IS_WINDOWS && !manifestDirOverride) {
    for (const key of WINDOWS_KEYS) {
      try {
        execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
      } catch {
        // key was not there
      }
    }
  } else {
    for (const dir of manifestDirs()) fs.rmSync(path.join(dir, `${HOST_NAME}.json`), { force: true });
  }
  for (const name of ['bridge.json', 'bridge-host.sh', 'bridge-host.bat', `${HOST_NAME}.json`]) fs.rmSync(path.join(home, name), { force: true });
  try {
    fs.rmdirSync(home);
  } catch {
    // not empty or already gone
  }
  say('The Claude bridge has been removed.');
}

function install() {
  const id = extensionId();
  const hostScript = path.join(HERE, 'host.mjs');
  fs.mkdirSync(home, { recursive: true });

  // 1. Where Claude Code is (the bridge also looks in the usual places at run time).
  const commandOption = option('claude-command');
  const claude = commandOption ? null : findClaude();
  const config = { node: process.execPath, extensionDir: path.dirname(HERE), installedAt: new Date().toISOString() };
  if (commandOption) config.claudeCommand = commandOption.split(',');
  else if (claude) config.claude = claude;
  fs.writeFileSync(path.join(home, 'bridge.json'), `${JSON.stringify(config, null, 2)}\n`);

  // 2. A launcher with full paths, because Chrome starts helpers with a bare environment.
  let launcher;
  if (IS_WINDOWS) {
    launcher = path.join(home, 'bridge-host.bat');
    fs.writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${hostScript}" %*\r\n`);
  } else {
    launcher = path.join(home, 'bridge-host.sh');
    fs.writeFileSync(launcher, `#!/bin/sh\n${option('home') ? `export DISCORD_ARCHIVIST_HOME=${shellQuote(home)}\n` : ''}exec ${shellQuote(process.execPath)} ${shellQuote(hostScript)} "$@"\n`, { mode: 0o755 });
    fs.chmodSync(launcher, 0o755);
  }

  // 3. Tell the browser about it. Only this extension is allowed to start it.
  const manifest = {
    name: HOST_NAME,
    description: 'Discord Archivist: answers through the Claude Code installed on this computer',
    path: launcher,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${id}/`],
  };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  if (IS_WINDOWS && !manifestDirOverride) {
    const manifestPath = path.join(home, `${HOST_NAME}.json`);
    fs.writeFileSync(manifestPath, manifestJson);
    for (const key of WINDOWS_KEYS) execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'ignore' });
  } else {
    for (const dir of manifestDirs()) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${HOST_NAME}.json`), manifestJson);
    }
  }

  say('The Claude bridge is installed.');
  say();
  if (commandOption) {
    say(`Claude Code command: ${config.claudeCommand.join(' ')}`);
  } else if (!claude) {
    say('Claude Code was NOT found on this computer.');
    say('  1. Install it from https://claude.com/claude-code');
    say('  2. Run "claude" once in a terminal and sign in with your Claude account.');
    say('  3. Run this installer again.');
    return;
  } else {
    say(`Claude Code found: ${claude}`);
    try {
      const out = execFileSync(claude, ['auth', 'status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, shell: IS_WINDOWS && /\.(cmd|bat)$/i.test(claude) });
      const info = JSON.parse(out);
      if (info.loggedIn) say(`Signed in${info.subscriptionType ? ` (${info.subscriptionType} plan)` : ''}.`);
      else say('Claude Code is not signed in yet. Run "claude" in a terminal and sign in with your Claude account.');
    } catch {
      say('Could not confirm the sign-in. If needed, run "claude" in a terminal and sign in with your Claude account.');
    }
  }
  say();
  say('Next: go back to Discord, open the Archivist, and it will connect by itself.');
  say('If you ever move the extension folder, run this installer again.');
}

try {
  if (uninstall) remove();
  else install();
} catch (error) {
  say(`Setup failed: ${error?.message || error}`);
  process.exitCode = 1;
}
