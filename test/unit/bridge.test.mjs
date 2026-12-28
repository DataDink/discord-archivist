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
  const entries = sampleEntries();
  const { channel, messages } = entries[0];
  const baron = messages[1];
  // A later message that links back to the Baron's.
  const noted = '2024-06-04T20:00:00.000Z';
  messages.push(slimMessage({ id: idAt(noted, 9), type: 0, timestamp: noted, author: { id: 'u0', username: 'alice', global_name: 'Alice' }, content: `Note for the archivist: it began at https://discord.com/channels/${channel.guildId}/${channel.id}/${baron.id}` }, channel.id));
  fs.writeFileSync(file, JSON.stringify({ campaign: { name: 'Test', notes: '' }, entries }));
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
  say({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_messages', arguments: { query: 'archivist', context: 0 } } });
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  fs.rmSync(dir, { recursive: true, force: true });

  const replies = new Map(out.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(replies.size, 6, 'one reply per request, none for the notification');
  assert.equal(replies.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies.get(2).result.tools.map((t) => t.name), ['search_messages', 'read_messages']);
  assert.ok(replies.get(2).result.tools.every((t) => t.inputSchema?.type === 'object'));
  assert.match(replies.get(3).result.content[0].text, /> \d\d:\d\d Bob: The Baron greets us coldly/);
  assert.equal(replies.get(3).result.isError, false);
  assert.equal(replies.get(4).result.isError, true, 'invalid input is reported, not run');
  assert.equal(replies.get(5).error.code, -32601);
  // A link to another message comes back as a pointer to where that message is, not as an address.
  const withLink = replies.get(6).result.content[0].text;
  assert.ok(withLink.includes(`it began at [link to #session-logs ${dayKey(baron.ts)} ${timeKey(baron.ts)}, Bob: "The Baron greets us coldly and demands the amulet."]`), withLink);
  assert.ok(!withLink.includes('discord.com/channels'));
});

/** Talk to the MCP server the way Claude Code does: one request per line, then read every reply. */
async function mcpSession(args, requests) {
  const child = spawn(process.execPath, [path.join(bridgeDir, 'archive-mcp.mjs'), ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  requests.forEach((request, i) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...request })}\n`));
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  const replies = new Map(out.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  return requests.map((_, i) => replies.get(i + 1));
}
const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
const said = (reply) => reply.result.content[0].text;

test('note tools over MCP: accepted changes are put on record for the panel, refused ones are not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'da-mcp-notes-'));
  const notesFile = path.join(dir, 'notes.json');
  const noteLog = path.join(dir, 'note-changes.jsonl');
  const archiveFile = path.join(dir, 'archive.json');
  fs.writeFileSync(notesFile, JSON.stringify([{ key: 'who plays whom', text: 'Alice plays Pell.', source: 'the user', at: Date.parse('2026-12-01T10:00:00Z') }]));
  fs.writeFileSync(noteLog, '');
  fs.writeFileSync(archiveFile, JSON.stringify({ campaign: { name: 'Test', notes: '' }, entries: sampleEntries() }));
  const logged = () => fs.readFileSync(noteLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const noteArgs = ['--notes', notesFile, '--note-log', noteLog];

  // Given only notes, it offers only the note tools: this is what whole-archive questions get.
  const first = await mcpSession(noteArgs, [
    { method: 'tools/list' },
    call('write_note', { key: 'the incident', text: 'The fire at the\nGilded Stag.', source: '#session-logs 2024-03-12 19:42' }),
    call('write_note', { key: 'Who Plays Whom', text: 'Alice plays Pell; Bob plays Dorn.', source: 'the user' }),
    call('write_note', { key: 'no source', text: 'x' }),
    call('write_note', { key: 'empty', text: '  ', source: 'the user' }),
    call('delete_note', { key: 'never written' }),
    call('search_messages', { query: 'baron' }),
  ]);
  assert.deepEqual(first[0].result.tools.map((t) => t.name), ['write_note', 'delete_note']);
  assert.ok(first[0].result.tools.every((t) => t.inputSchema?.type === 'object'));
  assert.equal(said(first[1]), 'Saved the note "the incident".');
  assert.equal(said(first[2]), 'Replaced the note "Who Plays Whom".', 'a note that was there when the question was asked is replaced');
  assert.equal(first[3].result.isError, true, 'input that does not fit the tool is reported, not run');
  assert.match(said(first[4]), /Not saved: the note has no text/);
  assert.match(said(first[5]), /no note is saved under "never written"\. The saved keys are: "Who Plays Whom", "the incident"\./);
  assert.equal(first[6].result.isError, true, 'without an archive there are no lookups');
  assert.deepEqual(logged(), [
    { op: 'write', key: 'the incident', text: 'The fire at the\nGilded Stag.', source: '#session-logs 2024-03-12 19:42' },
    { op: 'write', key: 'Who Plays Whom', text: 'Alice plays Pell; Bob plays Dorn.', source: 'the user' },
  ]);

  // Given an archive as well, it offers all four. Started again during the same question, it
  // knows what was already changed.
  const second = await mcpSession(['--archive', archiveFile, ...noteArgs], [{ method: 'tools/list' }, call('delete_note', { key: 'THE INCIDENT' }), call('search_messages', { query: 'baron' })]);
  assert.deepEqual(second[0].result.tools.map((t) => t.name), ['search_messages', 'read_messages', 'write_note', 'delete_note']);
  assert.equal(said(second[1]), 'Deleted the note "the incident".');
  assert.match(said(second[2]), /Bob: The Baron greets us coldly/);
  assert.deepEqual(logged()[2], { op: 'delete', key: 'THE INCIDENT' });
  assert.equal(JSON.parse(fs.readFileSync(notesFile, 'utf8')).length, 1, 'the notes file itself is only read');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bridge: Claude Code keeps notes through the note tools, and each change is passed back to the panel', async () => {
  const system = 'You are the Archivist.\n\n===== #session-logs (Test Server) =====\n-- Tue 2024-03-12 --\n19:42 Bob: The Baron greets us coldly and demands the amulet.';
  const notes = [{ key: 'who plays whom', text: 'Alice plays Pell.', source: 'the user', at: Date.parse('2026-12-01T10:00:00Z') }];
  const { messages, runs } = await runHost([{ type: 'ask', mode: 'full', system, prompt: "Remember that the Baron's first name is Aldric.\n\n(Sent Fri 2026-12-25 at 10:00.)", notes }]);

  const op = { op: 'write', key: "the Baron's first name", text: "the Baron's first name is Aldric.", source: 'the user' };
  assert.deepEqual(messages.find((m) => m.type === 'tool'), { type: 'tool', name: 'write_note', input: { key: op.key, text: op.text, source: op.source } });
  assert.deepEqual(messages.filter((m) => m.type === 'note'), [{ type: 'note', op }], 'the accepted change is reported once');
  const types = messages.map((m) => m.type);
  assert.ok(types.indexOf('note') > types.indexOf('tool') && types.indexOf('note') < types.indexOf('result'), 'after the call, before the answer ends');
  const result = messages[messages.length - 1];
  assert.equal(result.type, 'result');
  assert.equal(result.text, `Saved the note "the Baron's first name". (Tools: write_note, delete_note.)`);
  assert.equal(result.lookups, 0, 'keeping a note is not counted as a lookup');

  // In whole-archive mode the note tools are the only tools there are.
  const args = runs[0].args;
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__archive__write_note,mcp__archive__delete_note');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(!fs.existsSync(path.dirname(runs[0].cwd)), 'the scratch folder, with its copy of the notes, is deleted afterwards');

  // In search mode they come on top of the lookups. A change the tool refuses is not passed back.
  const entries = sampleEntries();
  const searched = await runHost([
    { type: 'archive', entry: { channel: entries[0].channel, label: entries[0].label }, messages: entries[0].messages },
    { type: 'ask', mode: 'search', system: 'You are the Archivist.', prompt: 'Forget the note about the incident.', campaign: { name: 'Test', notes: '' }, notes },
  ]);
  const searchArgs = searched.runs[0].args;
  assert.equal(searchArgs[searchArgs.indexOf('--allowedTools') + 1], 'mcp__archive__search_messages,mcp__archive__read_messages,mcp__archive__write_note,mcp__archive__delete_note');
  assert.equal(searched.messages.filter((m) => m.type === 'note').length, 0);
  assert.match(searched.messages[searched.messages.length - 1].text, /Nothing was deleted: no note is saved under "the incident"\. The saved keys are: "who plays whom"\./);

  // A question that does not come with notes gets no note tools (catalog building, for one).
  const plain = await runHost([{ type: 'ask', mode: 'full', system, prompt: 'Remember that the sky is blue.' }]);
  assert.ok(!plain.runs[0].args.includes('--allowedTools'));
  assert.ok(!plain.messages.some((m) => m.type === 'note' || m.type === 'tool'));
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

  // A sign-in that has expired still looks "logged in" to "claude auth status";
  // it is recognised from what Claude Code says when the question fails.
  const expired = (await runHost([ask], { mode: 'expired' })).messages.pop();
  assert.equal(expired.code, 'not-logged-in');
  assert.match(expired.message, /OAuth token has expired/);
  const revoked = (await runHost([ask], { mode: 'revoked' })).messages.pop();
  assert.equal(revoked.code, 'not-logged-in');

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

/**
 * Start a sign-in through the bridge host. `onLink(url, stop)` plays the person:
 * it is called with the sign-in page the host reports, and can finish the
 * sign-in the way a browser would or call stop() to walk away.
 */
async function runLogin({ mode = 'ok', startAs = 'expired', onLink = () => {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'da-bridge-test-'));
  const stateFile = path.join(home, 'sign-in-state');
  const loginLog = path.join(home, 'logins.jsonl');
  if (startAs) fs.writeFileSync(stateFile, startAs);
  fs.writeFileSync(path.join(home, 'bridge.json'), JSON.stringify({ claudeCommand: [process.execPath, fakeClaude] }));
  const child = spawn(process.execPath, [path.join(bridgeDir, 'host.mjs'), 'chrome-extension://test/'], {
    env: { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', DISCORD_ARCHIVIST_HOME: home, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_STATE: stateFile, FAKE_CLAUDE_LOGIN_LOG: loginLog, ANTHROPIC_API_KEY: 'sk-should-not-reach-claude', BROWSER: '/usr/bin/false' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const messages = [];
  let pending = Buffer.alloc(0);
  let played = Promise.resolve();
  child.stdout.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE(0)) {
      const length = pending.readUInt32LE(0);
      const message = JSON.parse(pending.subarray(4, 4 + length).toString('utf8'));
      pending = pending.subarray(4 + length);
      messages.push(message);
      if (message.type === 'login-link') played = Promise.resolve(onLink(message.url, () => child.stdin.end()));
    }
  });
  child.stdin.write(frame({ type: 'login' }));
  const code = await new Promise((resolve) => child.on('close', resolve));
  await played;
  const logins = fs.existsSync(loginLog) ? fs.readFileSync(loginLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const stillSignedOut = fs.existsSync(stateFile);
  fs.rmSync(home, { recursive: true, force: true });
  return { messages, code, logins, stillSignedOut };
}

/** What a browser does once the person approves: go back to the address Claude Code is listening on. */
async function approveInBrowser(signInPage) {
  const page = new URL(signInPage);
  const back = new URL(page.searchParams.get('redirect_uri'));
  back.hostname = '127.0.0.1';
  back.searchParams.set('code', 'approved');
  back.searchParams.set('state', page.searchParams.get('state'));
  const response = await fetch(back);
  return response.status;
}

test('bridge reports that it can sign in and offer the note tools', async () => {
  const { messages } = await runHost([{ type: 'status' }]);
  assert.equal(messages[0].bridge, 3);
});

test('signing in again: the bridge runs Claude Code’s own sign-in and hands over only the page to open', async () => {
  let page = null;
  let status = null;
  const { messages, logins, stillSignedOut } = await runLogin({
    onLink: async (url) => {
      page = url;
      status = await approveInBrowser(url);
    },
  });
  assert.deepEqual(messages.map((m) => m.type), ['login-started', 'login-link', 'login-result']);
  // The page is Claude's own, and it is the one that comes back to this computer by itself
  // (not the one printed for people to copy, which ends in a code to paste).
  const url = new URL(page);
  assert.equal(`${url.protocol}//${url.hostname}${url.pathname}`, 'https://claude.ai/oauth/authorize');
  assert.match(url.searchParams.get('redirect_uri'), /^http:\/\/localhost:\d+\/callback$/);
  assert.equal(status, 200);
  // Afterwards: signed in, and nothing about the account is passed on.
  assert.deepEqual(messages[2], { type: 'login-result', auth: { loggedIn: true, method: 'claude.ai', plan: 'max' } });
  assert.equal(stillSignedOut, false);
  // Claude Code was started as "auth login", without a stray API key, and with a page-catching
  // script of the bridge's own in place of whatever BROWSER was set to; the script is gone afterwards.
  assert.equal(logins.length, 1);
  assert.deepEqual(logins[0].args.slice(-2), ['auth', 'login']);
  assert.equal(logins[0].hasApiKey, false);
  assert.match(logins[0].browser, /open-link\.sh$/);
  assert.equal(fs.existsSync(path.dirname(logins[0].browser)), false);
});

test('signing in again: walking away changes nothing and stops Claude Code', async () => {
  let page = null;
  const started = Date.now();
  const { messages, stillSignedOut } = await runLogin({
    onLink: (url, stop) => {
      page = url;
      stop();
    },
  });
  assert.ok(Date.now() - started < 15000, 'the bridge exits promptly instead of waiting for the sign-in');
  assert.ok(!messages.some((m) => m.type === 'login-result'));
  assert.equal(stillSignedOut, true);
  // Nobody is listening for the browser any more.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await assert.rejects(approveInBrowser(page));
});

test('signing in again: a failure is reported in Claude Code’s words', async () => {
  const { messages, stillSignedOut } = await runLogin({ mode: 'login-fails', startAs: null });
  const last = messages.pop();
  assert.equal(last.code, 'login-failed');
  assert.match(last.message, /Login failed: Token exchange failed/);
  assert.equal(stillSignedOut, false);
});

