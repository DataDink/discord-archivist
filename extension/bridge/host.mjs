#!/usr/bin/env node
// The Claude Code bridge.
//
// Chrome starts this small program when the Archivist panel wants an answer
// through your Claude subscription. It runs the Claude Code that is already
// installed and signed in on this computer ("claude -p"), passes the question
// in, streams the answer back to the panel, and exits. One question per run.
// It can also start Claude Code's own sign-in ("claude auth login") when the
// sign-in has expired, and report back when that is done.
//
// What it does NOT do:
//   - It never reads, copies or sends your Claude sign-in. Claude Code handles
//     its own login exactly as it does in a terminal. When signing in again,
//     the only thing passed along is the address of Claude's sign-in page.
//   - It gives Claude no access to your files, shell or the web: every built-in
//     tool is switched off. It offers only the Archivist's own tools (see
//     archive-mcp.mjs): the two archive lookups for large campaigns, and the
//     two tools for keeping notes.
//   - It keeps nothing: the question and archive text live in a private
//     temporary folder that is deleted when the run ends, and Claude Code is
//     told not to save the session. A note Claude saves is passed back to the
//     panel, which is what stores it.
//
// Messages use Chrome's native-messaging framing: a 4-byte length, then JSON.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNoteTool } from '../src/shared/notes.js';

const BRIDGE_VERSION = 3; // 2: can start Claude Code's sign-in. 3: offers the note tools
const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.DISCORD_ARCHIVIST_HOME || path.join(os.homedir(), '.discord-archivist');
const MAX_TURNS = 16;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
// Claude Code's own words for "the sign-in is missing, expired or was revoked".
const SIGN_IN_PROBLEM = /Please run \/login|Not logged in|Failed to authenticate|OAuth token (?:revoked|has expired)/i;
const IS_WINDOWS = process.platform === 'win32';

// ---- Talking to the panel -------------------------------------------------------

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function send(message) {
  process.stdout.write(frame(message));
}

/** Send the last message of a run, then exit once it has been written. */
function finish(message) {
  cleanup();
  process.stdout.write(frame(message), () => process.exit(0));
}

// ---- Finding and running Claude Code ---------------------------------------------

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, 'bridge.json'), 'utf8'));
  } catch {
    return {};
  }
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** @returns {string[]|null} the command (and any leading arguments) that runs Claude Code */
function findClaude() {
  const config = loadConfig();
  // An explicit command in the config is used as-is and nothing else is tried.
  if (Array.isArray(config.claudeCommand) && config.claudeCommand.length) {
    return isFile(config.claudeCommand[0]) ? config.claudeCommand : null;
  }
  const home = os.homedir();
  const names = IS_WINDOWS ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const candidates = [config.claude];
  const dirs = IS_WINDOWS
    ? [path.join(home, '.local', 'bin'), path.join(process.env.APPDATA || '', 'npm')]
    : [path.join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin'), path.join(home, '.volta', 'bin'), path.join(home, '.bun', 'bin')];
  for (const dir of [...dirs, ...(process.env.PATH || '').split(path.delimiter)]) {
    if (dir) for (const name of names) candidates.push(path.join(dir, name));
  }
  const found = candidates.find((c) => c && isFile(c));
  return found ? [found] : null;
}

// Variables that only make sense inside another running Claude Code session.
// If Chrome was started from such a session they would be inherited and change
// how the Claude Code we start behaves, so they are dropped.
const SESSION_VARIABLES = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT_SDK_VERSION|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|EXECPATH|CHILD_NOTES_DIR|ENABLE_TASKS|EMIT_STARTUP_TIMING|STARTUP_FAILURE_RESULTS|ENABLE_SDK_FILE_CHECKPOINTING|QUESTION_PREVIEW_FORMAT))$/;

function childEnv() {
  const env = { ...process.env };
  // Chrome starts this program with a bare PATH (no shell profile). A Claude
  // Code installed through npm is a script that needs to find "node", so make
  // sure the folder of the Node.js running this file, and the usual install
  // locations, can be found.
  const usual = [path.dirname(process.execPath), path.join(os.homedir(), '.local', 'bin'), ...(IS_WINDOWS ? [] : ['/usr/local/bin', '/opt/homebrew/bin'])];
  env.PATH = [...new Set([...usual, ...(env.PATH || '').split(path.delimiter)])].filter(Boolean).join(path.delimiter);
  // Claude Code should use its own sign-in, not an API key that happens to be around.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  // Make Claude Code wait for the archive lookup tools before it starts answering.
  delete env.MCP_CONNECTION_NONBLOCKING;
  for (const name of Object.keys(env)) if (SESSION_VARIABLES.test(name)) delete env[name];
  return env;
}

function spawnOptions(command) {
  // On Windows a .cmd shim (npm installs) can only be started through the shell.
  const needsShell = IS_WINDOWS && /\.(cmd|bat)$/i.test(command);
  return { env: childEnv(), shell: needsShell, windowsHide: true };
}

function quoteForShell(args, command) {
  if (!(IS_WINDOWS && /\.(cmd|bat)$/i.test(command))) return args;
  return args.map((a) => `"${String(a).replace(/"/g, '""')}"`);
}

function run(command, args, timeoutMs) {
  const [file, ...lead] = command;
  return new Promise((resolve) => {
    execFile(file, quoteForShell([...lead, ...args], file), { ...spawnOptions(file), timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function claudeVersion(command) {
  const { stdout } = await run(command, ['--version'], 15000);
  return stdout.trim().split('\n')[0].replace(/\s*\(Claude Code\)\s*$/, '') || null;
}

/** Ask Claude Code whether it is signed in. Prints JSON even when it is not. */
async function authStatus(command) {
  const { stdout } = await run(command, ['auth', 'status'], 15000);
  try {
    const info = JSON.parse(stdout);
    // Only what the panel needs. No email, no organization details.
    return { loggedIn: !!info.loggedIn, method: info.authMethod || null, plan: info.subscriptionType || null };
  } catch {
    return null; // an older Claude Code without this command, or unexpected output
  }
}

// ---- One run ---------------------------------------------------------------------

let workDir = null;
let child = null;
let cancelled = false;

function cleanup() {
  if (child && child.exitCode === null) {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }
  if (workDir) {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
    workDir = null;
  }
}

async function reportStatus() {
  const command = findClaude();
  if (!command) {
    finish({ type: 'status', bridge: BRIDGE_VERSION, node: process.version, claude: { found: false }, auth: null });
    return;
  }
  const [version, auth] = await Promise.all([claudeVersion(command), authStatus(command)]);
  finish({ type: 'status', bridge: BRIDGE_VERSION, node: process.version, claude: { found: true, version }, auth });
}

function usageOf(result) {
  const u = result?.usage || {};
  return { input: u.input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, output: u.output_tokens || 0 };
}

async function ask(request, entries) {
  const command = findClaude();
  if (!command) {
    finish({ type: 'error', code: 'claude-not-found', message: 'Claude Code was not found on this computer.' });
    return;
  }

  // A private scratch folder for this one question (mkdtemp makes it owner-only).
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-archivist-'));
  const emptyDir = path.join(workDir, 'empty');
  fs.mkdirSync(emptyDir);
  const systemFile = path.join(workDir, 'system.txt');
  const mcpFile = path.join(workDir, 'mcp.json');
  fs.writeFileSync(systemFile, String(request.system || ''), { mode: 0o600 });

  const searching = request.mode === 'search';
  // The panel sends the Archivist's notes as they stand when Claude may keep notes.
  const noting = Array.isArray(request.notes);
  const noteLog = path.join(workDir, 'note-changes.jsonl');
  const mcp = { mcpServers: {} };
  const allowed = [];
  if (searching || noting) {
    const serverArgs = [path.join(HERE, 'archive-mcp.mjs')];
    if (searching) {
      const archiveFile = path.join(workDir, 'archive.json');
      fs.writeFileSync(archiveFile, JSON.stringify({ campaign: request.campaign || null, entries }), { mode: 0o600 });
      serverArgs.push('--archive', archiveFile);
      allowed.push('mcp__archive__search_messages', 'mcp__archive__read_messages');
    }
    if (noting) {
      const notesFile = path.join(workDir, 'notes.json');
      fs.writeFileSync(notesFile, JSON.stringify(request.notes), { mode: 0o600 });
      fs.writeFileSync(noteLog, '', { mode: 0o600 });
      serverArgs.push('--notes', notesFile, '--note-log', noteLog);
      allowed.push('mcp__archive__write_note', 'mcp__archive__delete_note');
    }
    mcp.mcpServers.archive = { type: 'stdio', command: process.execPath, args: serverArgs };
  }
  fs.writeFileSync(mcpFile, JSON.stringify(mcp), { mode: 0o600 });

  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--no-session-persistence', // don't keep the question or archive text in Claude Code's history
    '--setting-sources', '', // ignore personal/project Claude Code settings, hooks and instructions
    '--disable-slash-commands',
    '--tools', '', // no file, shell or web access
    '--max-turns', String(MAX_TURNS),
    '--system-prompt-file', systemFile,
    '--strict-mcp-config',
    '--mcp-config', mcpFile,
  ];
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  if (request.model) args.push('--model', String(request.model));
  // How hard Claude should think. Reading tasks such as building the catalog ask for less.
  if (['low', 'medium', 'high', 'max'].includes(request.effort)) args.push('--effort', request.effort);

  const [file, ...lead] = command;
  const options = spawnOptions(file);
  // Older models think to a fixed budget, not an effort level; cap it when asked.
  if (Number.isInteger(request.maxThinkingTokens) && request.maxThinkingTokens >= 0) options.env.MAX_THINKING_TOKENS = String(request.maxThinkingTokens);
  child = spawn(file, quoteForShell([...lead, ...args], file), { ...options, cwd: emptyDir, stdio: ['pipe', 'pipe', 'pipe'] });

  let result = null;
  let model = null;
  let lookups = 0;
  let sentText = false;
  let newMessage = false;
  let stderrTail = '';
  let spawnError = null;
  let signInFailed = false;

  // The note tools write each change they accept to a file; pass on what is new
  // in it, so the panel can store the change. Only whole lines are taken.
  let noteLogRead = 0;
  const passOnNotes = () => {
    if (!noting) return;
    let log;
    try {
      log = fs.readFileSync(noteLog);
    } catch {
      return;
    }
    const end = log.lastIndexOf(0x0a) + 1;
    if (end <= noteLogRead) return;
    const lines = log.subarray(noteLogRead, end).toString('utf8').split('\n');
    noteLogRead = end;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        send({ type: 'note', op: JSON.parse(line) });
      } catch {
        // not a change we can read: skip it
      }
    }
  };

  const onEvent = (event) => {
    // A tool's result has come back, or a new message begins: anything noted is on file by now.
    if (event.type === 'user' || event.type === 'assistant' || event.type === 'result') passOnNotes();
    if (event.type === 'system' && event.subtype === 'init') {
      model = event.model || null;
      send({ type: 'started', model });
    } else if (event.type === 'stream_event' && !event.parent_tool_use_id) {
      const e = event.event || {};
      if (e.type === 'message_start') {
        newMessage = true;
      } else if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') {
        send({ type: 'thinking' });
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
        // Text written before and after a lookup belongs to separate paragraphs.
        const lead = sentText && newMessage ? '\n\n' : '';
        newMessage = false;
        sentText = true;
        send({ type: 'text', text: lead + e.delta.text });
      }
    } else if (event.type === 'assistant' && !event.parent_tool_use_id) {
      if (event.error === 'authentication_failed') signInFailed = true;
      for (const block of event.message?.content || []) {
        if (block.type === 'tool_use') {
          const name = String(block.name || '').replace(/^mcp__archive__/, '');
          if (!isNoteTool(name)) lookups++;
          send({ type: 'tool', name, input: block.input || {} });
        }
      }
    } else if (event.type === 'result') {
      result = event;
    }
  };

  let buffered = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    let newline;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        onEvent(JSON.parse(line));
      } catch {
        // Not JSON (a stray log line): ignore.
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });
  child.on('error', (error) => {
    spawnError = error;
  });
  child.stdin.on('error', () => {});
  child.stdin.end(String(request.prompt || ''));

  const exitCode = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
  if (cancelled) {
    finish({ type: 'error', code: 'cancelled', message: 'Stopped.' });
    return;
  }
  passOnNotes();

  const hitTurnLimit = result?.subtype === 'error_max_turns';
  if (result && (!result.is_error || hitTurnLimit)) {
    const windows = Object.values(result.modelUsage || {}).map((m) => m.contextWindow).filter(Boolean);
    finish({
      type: 'result',
      text: typeof result.result === 'string' ? result.result : '',
      model: model || Object.keys(result.modelUsage || {})[0] || null,
      usage: usageOf(result),
      lookups,
      truncated: hitTurnLimit || result.stop_reason === 'max_tokens',
      contextWindow: windows.length ? Math.max(...windows) : null,
    });
    return;
  }

  // Something went wrong. Work out whether it is the sign-in before reporting.
  // A sign-in that has expired still counts as "logged in" to "claude auth
  // status", so what Claude Code said about the failure is looked at too.
  const detail = (typeof result?.result === 'string' && result.result.trim()) || stderrTail.trim() || (spawnError ? spawnError.message : `Claude Code stopped unexpectedly (exit code ${exitCode}).`);
  const auth = await authStatus(command);
  if (auth && !auth.loggedIn) {
    finish({ type: 'error', code: 'not-logged-in', message: 'Claude Code is not signed in.' });
    return;
  }
  if (signInFailed || SIGN_IN_PROBLEM.test(detail)) {
    finish({ type: 'error', code: 'not-logged-in', message: detail.slice(0, 600) });
    return;
  }
  finish({ type: 'error', code: 'failed', message: detail.slice(0, 1500) });
}

// ---- Signing in again ------------------------------------------------------------

/** Only a web page at Anthropic is ever handed on as a sign-in page. */
function isSignInAddress(text) {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Run Claude Code's own sign-in ("claude auth login") and wait for it.
 *
 * Claude Code opens a sign-in page in the browser, listens on this computer
 * for the browser coming back from it, and stores the new sign-in itself. It
 * replaces the stored sign-in only when that succeeds, so stopping part-way
 * changes nothing.
 *
 * Messages sent: "login-started" at once, "login-link" when the sign-in page
 * is known (url is null when Claude Code opened the page itself), and then
 * "login-result" or an error.
 */
async function login() {
  const command = findClaude();
  if (!command) {
    finish({ type: 'error', code: 'claude-not-found', message: 'Claude Code was not found on this computer.' });
    return;
  }
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-archivist-'));
  const [file, ...lead] = command;
  const options = spawnOptions(file);

  // Claude Code opens the page with the program named in BROWSER, or else in
  // the system's default browser. Naming a small script of our own means the
  // page's address comes back here, so the panel can open it in the browser
  // the person is already using. (Not done on Windows, where Claude Code opens
  // the default browser as usual.)
  const linkFile = path.join(workDir, 'link.txt');
  if (!IS_WINDOWS) {
    const catcher = path.join(workDir, 'open-link.sh');
    const quoted = `'${linkFile.replace(/'/g, `'\\''`)}'`;
    fs.writeFileSync(catcher, `#!/bin/sh\nprintf '%s' "$1" > ${quoted}\n`, { mode: 0o700 });
    options.env.BROWSER = catcher;
  }

  child = spawn(file, quoteForShell([...lead, 'auth', 'login'], file), { ...options, cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] });
  send({ type: 'login-started' });

  let output = '';
  let stderrTail = '';
  let spawnError = null;
  let linkSent = false;
  let timedOut = false;
  let openingSince = null;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output = (output + chunk).slice(-4000);
    if (openingSince === null && /Opening browser/i.test(output)) openingSince = Date.now();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });
  child.on('error', (error) => {
    spawnError = error;
  });

  const watch = setInterval(() => {
    if (linkSent) return;
    let address = '';
    try {
      address = fs.readFileSync(linkFile, 'utf8').trim();
    } catch {
      // not written yet
    }
    if (isSignInAddress(address)) {
      linkSent = true;
      send({ type: 'login-link', url: address });
    } else if (openingSince !== null && Date.now() - openingSince > (IS_WINDOWS ? 300 : 4000)) {
      // Claude Code said it was opening the browser but our script was not
      // used: it opened the page in the default browser itself.
      linkSent = true;
      send({ type: 'login-link', url: null });
    }
  }, 150);
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill();
    } catch {
      // already gone
    }
  }, LOGIN_TIMEOUT_MS);

  const exitCode = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
  clearInterval(watch);
  clearTimeout(timer);
  if (cancelled) {
    finish({ type: 'error', code: 'cancelled', message: 'Stopped.' });
    return;
  }
  if (timedOut) {
    finish({ type: 'error', code: 'login-timeout', message: 'The sign-in page was not finished within ten minutes.' });
    return;
  }
  if (exitCode === 0) {
    finish({ type: 'login-result', auth: await authStatus(command) });
    return;
  }
  const detail = stderrTail.trim() || (spawnError ? spawnError.message : output.trim().split('\n').pop() || `Claude Code stopped (exit code ${exitCode}).`);
  finish({ type: 'error', code: 'login-failed', message: detail.replace(/https?:\/\/\S+/g, '(link)').slice(0, 600) });
}

// ---- Incoming messages -----------------------------------------------------------

const entries = []; // archive data for search mode arrives in pieces before the question
let started = false;

function onMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'cancel') {
    cancelled = true;
    cleanup();
    return;
  }
  if (started) return;
  if (message.type === 'archive') {
    if (message.entry) entries.push({ channel: message.entry.channel, label: message.entry.label, messages: [] });
    const target = entries[entries.length - 1];
    if (target && Array.isArray(message.messages)) for (const m of message.messages) target.messages.push(m);
  } else if (message.type === 'status') {
    started = true;
    reportStatus().catch((error) => finish({ type: 'error', code: 'failed', message: String(error?.message || error) }));
  } else if (message.type === 'ask') {
    started = true;
    ask(message, entries).catch((error) => finish({ type: 'error', code: 'failed', message: String(error?.message || error) }));
  } else if (message.type === 'login') {
    started = true;
    login().catch((error) => finish({ type: 'error', code: 'login-failed', message: String(error?.message || error) }));
  }
}

let pending = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  for (;;) {
    if (pending.length < 4) return;
    const length = pending.readUInt32LE(0);
    if (pending.length < 4 + length) return;
    const body = pending.subarray(4, 4 + length);
    pending = pending.subarray(4 + length);
    try {
      onMessage(JSON.parse(body.toString('utf8')));
    } catch {
      // A malformed message is ignored.
    }
  }
});

// The panel went away (closed, or the user pressed Stop): stop Claude Code too.
process.stdin.on('end', () => {
  cancelled = true;
  cleanup();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
