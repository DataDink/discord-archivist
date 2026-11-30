// Tests for the Claude Code bridge (extension/bridge), run against a stand-in
// for the Claude Code CLI (test/bridge/fake-claude.mjs). Nothing here contacts
// Anthropic or uses a real sign-in. Run with: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { slimMessage } from '../../extension/src/shared/messages.js';
import { dayKey, timeKey } from '../../extension/src/shared/transcript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgeDir = path.resolve(here, '../../extension/bridge');
const fakeClaude = path.resolve(here, '../bridge/fake-claude.mjs');

const EPOCH = 1420070400000n;
const idAt = (iso, seq) => String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(seq));

function sampleEntries() {
  const channel = { id: '900000000000000001', name: 'session-logs', kind: 'text', guildId: '800000000000000001', guildName: 'Test Server' };
  const lines = [
    ['2024-03-12T19:40:00.000Z', 'Alice', 'We arrive at Blackwater Keep at dusk.'],
    ['2024-03-12T19:42:00.000Z', 'Bob', 'The Baron greets us coldly and demands the amulet.'],
    ['2024-03-12T19:44:00.000Z', 'Carol', 'I hide the amulet in my boot.'],
  ];
  const messages = lines.map(([iso, author, content], i) =>
    slimMessage({ id: idAt(iso, i), type: 0, timestamp: iso, author: { id: `u${i}`, username: author.toLowerCase(), global_name: author }, content }, channel.id),
  );
  return [{ channel, label: '#session-logs', messages }];
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function unframe(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    messages.push(JSON.parse(buffer.subarray(offset + 4, offset + 4 + length).toString('utf8')));
    offset += 4 + length;
  }
  return messages;
}

/**
 * Run the bridge host the way Chrome would: framed JSON in, framed JSON out.
 * @returns {Promise<{ messages: object[], runs: object[], home: string }>}
 */
async function runHost(incoming, { mode = 'ok', claudeCommand, closeAfterMs, barePath = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-bridge-test-'));
  const log = path.join(home, 'runs.jsonl');
  fs.writeFileSync(path.join(home, 'bridge.json'), JSON.stringify({ claudeCommand: claudeCommand || [process.execPath, fakeClaude] }));
  const child = spawn(process.execPath, [path.join(bridgeDir, 'host.mjs'), 'chrome-extension://test/'], {
    env: { ...process.env, ...(barePath ? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } : {}), DISCORD_ARCHIVIST_HOME: home, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: log, ANTHROPIC_API_KEY: 'sk-should-not-reach-claude', MCP_CONNECTION_NONBLOCKING: 'true', CLAUDECODE: '1', CLAUDE_EFFORT: 'max', CLAUDE_CODE_SESSION_ID: 'outer-session', CLAUDE_CONFIG_DIR: '/kept/config/dir' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const chunks = [];
  child.stdout.on('data', (c) => chunks.push(c));
  for (const message of incoming) child.stdin.write(frame(message));
  if (closeAfterMs) setTimeout(() => child.stdin.end(), closeAfterMs);
  const code = await new Promise((resolve) => child.on('close', resolve));
  const runs = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  fs.rmSync(home, { recursive: true, force: true });
  return { messages: unframe(Buffer.concat(chunks)), runs, code };
}

test('archive lookup server speaks MCP and runs the real search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'da-mcp-test-'));
  const file = path.join(dir, 'archive.json');
  fs.writeFileSync(file, JSON.stringify({ campaign: { name: 'Test', notes: '' }, entries: sampleEntries() }));
  const child = spawn(process.execPath, [path.join(bridgeDir, 'archive-mcp.mjs'), file], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  const say = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  say({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  say({ jsonrpc: '2.0', method: 'notifications/initialized' });
  say({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  say({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_messages', arguments: { query: 'baron' } } });
  say({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_messages', arguments: {} } });
  say({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  fs.rmSync(dir, { recursive: true, force: true });

  const replies = new Map(out.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(replies.size, 5, 'one reply per request, none for the notification');
  assert.equal(replies.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies.get(2).result.tools.map((t) => t.name), ['search_messages', 'read_messages']);
  assert.ok(replies.get(2).result.tools.every((t) => t.inputSchema?.type === 'object'));
  assert.match(replies.get(3).result.content[0].text, /> \d\d:\d\d Bob: The Baron greets us coldly/);
  assert.equal(replies.get(3).result.isError, false);
  assert.equal(replies.get(4).result.isError, true, 'invalid input is reported, not run');
  assert.equal(replies.get(5).error.code, -32601);
});

test('bridge reports Claude Code status without leaking account details', async () => {
  const { messages } = await runHost([{ type: 'status' }]);
  assert.equal(messages.length, 1);
  const status = messages[0];
  assert.equal(status.type, 'status');
  assert.deepEqual(status.claude, { found: true, version: '9.9.9' });
  assert.deepEqual(status.auth, { loggedIn: true, method: 'claude.ai', plan: 'max' });
  assert.ok(!JSON.stringify(status).includes('someone@example.com') && !JSON.stringify(status).includes('Private Org'));
});

test('bridge works when started with a bare PATH, as Chrome starts it', { skip: process.platform === 'win32' }, async () => {
  // An npm-installed Claude Code is a "#!/usr/bin/env node" script; the stand-in is one too.
  // With only the system folders on PATH it can still be started, because the bridge adds Node's own folder.
  const { messages } = await runHost([{ type: 'status' }], { claudeCommand: [fakeClaude], barePath: true });
  assert.deepEqual(messages[0].claude, { found: true, version: '9.9.9' });
  assert.equal(messages[0].auth.loggedIn, true);
});

test('bridge answers a whole-archive question and locks Claude Code down', async () => {
  const system = 'You are the Archivist.\n\n===== #session-logs (Test Server) =====\n-- Tue 2024-03-12 --\n19:42 Bob: The Baron greets us coldly and demands the amulet.';
  const { messages, runs } = await runHost([{ type: 'ask', mode: 'full', model: 'haiku', system, prompt: 'What does the Baron want?' }]);

  const types = messages.map((m) => m.type);
  assert.equal(types[0], 'started');
  assert.ok(types.includes('thinking') && types.includes('text'));
  const result = messages[messages.length - 1];
  assert.equal(result.type, 'result');
  assert.match(result.text, /The \*\*Baron\*\* demanded the amulet \[#session-logs 2024-03-12 19:42\]/);
  assert.equal(messages.filter((m) => m.type === 'text').map((m) => m.text).join(''), result.text, 'streamed text adds up to the final answer');
  assert.deepEqual(result.usage, { input: 900, cacheRead: 0, cacheWrite: 300, output: 40 });
  assert.equal(result.model, 'claude-fake-haiku');
  assert.equal(result.lookups, 0);

  assert.equal(runs.length, 1);
  const run = runs[0];
  assert.equal(run.system, system, 'the system prompt reached Claude Code intact');
  assert.equal(run.prompt, 'What does the Baron want?');
  assert.equal(run.hasApiKey, false, 'an API key in the environment is not passed on');
  assert.deepEqual(run.inherited, [], 'settings from an enclosing Claude Code session are not passed on');
  assert.equal(run.configDir, '/kept/config/dir', 'where Claude Code keeps its sign-in is left alone');
  assert.deepEqual(run.cwdEntries, [], 'Claude Code runs in an empty folder');
  const arg = (name) => run.args[run.args.indexOf(name) + 1];
  assert.equal(arg('--tools'), '', 'all built-in tools are off');
  assert.equal(arg('--setting-sources'), '');
  assert.equal(arg('--model'), 'haiku');
  assert.ok(run.args.includes('--no-session-persistence') && run.args.includes('--strict-mcp-config'));
  assert.ok(!run.args.includes('--allowedTools'), 'no tools are allowed in whole-archive mode');
  assert.ok(!fs.existsSync(path.dirname(run.cwd)), 'the scratch folder is deleted afterwards');
});

test('bridge passes on a thinking effort and cap only when asked (used for catalog building)', async () => {
  const system = 'You are building a reference catalog.';
  const prompt = 'Catalog so far (one entry per line):\n{"name":"Carol","kind":"player"}\n\nPortion 1 of 1 of the logs:\n\n19:42 Bob: The Baron greets us coldly and demands the amulet.';
  const light = await runHost([{ type: 'ask', mode: 'full', effort: 'low', maxThinkingTokens: 4000, system, prompt }]);
  const run = light.runs[0];
  assert.equal(run.args[run.args.indexOf('--effort') + 1], 'low');
  assert.equal(run.maxThinking, '4000');
  const reply = light.messages[light.messages.length - 1];
  assert.equal(reply.type, 'result');
  assert.deepEqual(JSON.parse(/```json\n([\s\S]*?)```/.exec(reply.text)[1]).entries.map((e) => e.name), ['The Baron', 'The Amulet', 'Carol']);

  const plain = await runHost([{ type: 'ask', mode: 'full', effort: 'ludicrous', maxThinkingTokens: 'lots', system: 's', prompt: 'p' }]);
  assert.ok(!plain.runs[0].args.includes('--effort'), 'an unknown effort level is ignored');
  assert.equal(plain.runs[0].maxThinking, null);
});

test('bridge search mode: Claude Code reaches the archive tools through MCP', async () => {
  const entries = sampleEntries();
  const { messages, runs } = await runHost([
    { type: 'archive', entry: { channel: entries[0].channel, label: entries[0].label }, messages: entries[0].messages.slice(0, 2) },
    { type: 'archive', messages: entries[0].messages.slice(2) },
    { type: 'ask', mode: 'search', system: 'You are the Archivist.', prompt: 'Where is the amulet?', campaign: { name: 'Test', notes: '' } },
  ]);
  const tool = messages.find((m) => m.type === 'tool');
  assert.deepEqual(tool, { type: 'tool', name: 'search_messages', input: { query: 'amulet', limit: 5 } });
  const result = messages[messages.length - 1];
  assert.equal(result.type, 'result');
  assert.equal(result.lookups, 1);
  // The best match for "amulet" is Carol's short message; the stand-in quotes and cites it.
  const hit = entries[0].messages[2];
  assert.equal(result.text, `After searching (search_messages, read_messages): Carol: I hide the amulet in my boot. [#session-logs ${dayKey(hit.ts)} ${timeKey(hit.ts)}]`);
  const streamed = messages.filter((m) => m.type === 'text').map((m) => m.text).join('');
  assert.equal(streamed, `Let me check the archive.\n\n${result.text}`, 'text before and after a lookup is separated by a blank line');
  const args = runs[0].args;
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__archive__search_messages,mcp__archive__read_messages');
  assert.equal(args[args.indexOf('--tools') + 1], '');
});

test('bridge explains sign-in, usage-limit and missing-install problems', async () => {
  const ask = { type: 'ask', mode: 'full', system: 's', prompt: 'p' };

  const loggedOut = await runHost([ask], { mode: 'logged-out' });
  assert.deepEqual(loggedOut.messages.pop(), { type: 'error', code: 'not-logged-in', message: 'Claude Code is not signed in.' });

  const limited = await runHost([ask], { mode: 'limit' });
  const limitError = limited.messages.pop();
  assert.equal(limitError.code, 'failed');
  assert.match(limitError.message, /session limit/);

  const missing = await runHost([ask], { claudeCommand: ['/nonexistent/claude'] });
  assert.equal(missing.messages.pop().code, 'claude-not-found');
  const missingStatus = await runHost([{ type: 'status' }], { claudeCommand: ['/nonexistent/claude'] });
  assert.equal(missingStatus.messages[0].claude.found, false);
});

test('bridge stops Claude Code when the panel disconnects', async () => {
  const started = Date.now();
  const { messages } = await runHost([{ type: 'ask', mode: 'full', system: 's', prompt: 'p' }], { mode: 'slow', closeAfterMs: 1500 });
  assert.ok(Date.now() - started < 15000, 'the bridge exits promptly instead of waiting for the answer');
  assert.ok(messages.some((m) => m.type === 'text'), 'partial text had been streamed');
  assert.ok(!messages.some((m) => m.type === 'result'));
});
