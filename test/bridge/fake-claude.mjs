#!/usr/bin/env node
// A stand-in for the Claude Code CLI, for tests. It answers the handful of
// invocations the bridge makes, in the same output format as the real thing,
// without contacting anyone. In search mode it behaves like a real MCP client:
// it starts the configured archive server and calls a tool on it.
//
// FAKE_CLAUDE_MODE: ok (default) | logged-out | limit | slow
// FAKE_CLAUDE_LOG:  a file to append a record of each "-p" run to

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const emit = (event) => process.stdout.write(`${JSON.stringify({ ...event, session_id: 'fake-session' })}\n`);

if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = mode !== 'logged-out';
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', apiProvider: 'firstParty', email: 'someone@example.com', orgName: 'Private Org', subscriptionType: loggedIn ? 'max' : null }));
  process.exit(loggedIn ? 0 : 1);
}
if (!args.includes('-p')) {
  console.error('fake-claude: unsupported invocation');
  process.exit(2);
}

async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** Minimal MCP client: start the archive server from the config and call one tool. */
async function callArchiveTool(name, input) {
  const config = JSON.parse(fs.readFileSync(flag('--mcp-config'), 'utf8'));
  const server = config.mcpServers.archive;
  const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = new Map();
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let nextId = 1;
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const listed = await request('tools/list', {});
  const called = await request('tools/call', { name, arguments: input });
  child.stdin.end();
  return { tools: listed.result.tools.map((t) => t.name), text: called.result.content[0].text, isError: called.result.isError };
}

function textMessage(text, withThinking) {
  emit({ type: 'stream_event', event: { type: 'message_start', message: { role: 'assistant', content: [] } }, parent_tool_use_id: null });
  let index = 0;
  if (withThinking) {
    emit({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }, parent_tool_use_id: null });
    emit({ type: 'stream_event', event: { type: 'content_block_stop', index }, parent_tool_use_id: null });
    index++;
  }
  emit({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, parent_tool_use_id: null });
  const size = Math.ceil(text.length / 3) || 1;
  for (let i = 0; i < text.length; i += size) emit({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: text.slice(i, i + size) } }, parent_tool_use_id: null });
  emit({ type: 'stream_event', event: { type: 'content_block_stop', index }, parent_tool_use_id: null });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null });
}

function result(fields) {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    stop_reason: 'end_turn',
    total_cost_usd: 0.001,
    usage: { input_tokens: 900, cache_creation_input_tokens: 300, cache_read_input_tokens: 0, output_tokens: 40 },
    modelUsage: { 'claude-fake-1': { contextWindow: 200000 } },
    ...fields,
  });
}

const prompt = await readStdin();
const system = fs.readFileSync(flag('--system-prompt-file'), 'utf8');
if (process.env.FAKE_CLAUDE_LOG) {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, prompt, system, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), hasApiKey: 'ANTHROPIC_API_KEY' in process.env, inherited: ['MCP_CONNECTION_NONBLOCKING', 'CLAUDECODE', 'CLAUDE_EFFORT', 'CLAUDE_CODE_SESSION_ID'].filter((name) => name in process.env), configDir: process.env.CLAUDE_CONFIG_DIR || null, maxThinking: process.env.MAX_THINKING_TOKENS || null })}\n`);
}

emit({ type: 'system', subtype: 'init', model: flag('--model') ? `claude-fake-${flag('--model')}` : 'claude-fake-1', tools: [], mcp_servers: [] });

if (mode === 'logged-out') {
  result({ is_error: true, result: 'Not logged in · Please run /login' });
  process.exit(1);
}
if (mode === 'limit') {
  result({ is_error: true, result: "You've hit your session limit · resets 3pm" });
  process.exit(1);
}
if (mode === 'slow') {
  textMessage('Starting a very long answer', true);
  await new Promise((resolve) => setTimeout(resolve, 60000));
}

const searching = String(flag('--allowedTools') || '').includes('mcp__archive__search_messages');
if (system.includes('reference catalog')) {
  // Catalog building: reply with entries for what this portion of the logs mentions,
  // wrapped in prose and a code fence the way a real reply sometimes is.
  const entries = [];
  const reviewing = prompt.includes('come up repeatedly in the logs but are not in the catalog') || prompt.includes('have no tags yet');
  if (reviewing) {
    // Review pass. Missing names: add Rikka, leave anything else out. Untagged entries: tag them.
    const [missingPart, untaggedPart = ''] = prompt.split('have no tags yet');
    if (missingPart.includes('come up repeatedly') && /^\d+\. Rikka \(\d+ messages?\)/m.test(missingPart)) {
      entries.push({ name: 'Rikka', kind: 'npc', aliases: [], tags: ['smith'], summary: 'A smith who keeps disagreeing with the party.', links: [] });
    }
    for (const m of untaggedPart.matchAll(/^\d+\. (.+?) \((\w+)\)/gm)) entries.push({ name: m[1], kind: m[2], aliases: [], tags: [m[1].replace(/^The /, '').toLowerCase()], summary: '', links: [] });
  } else {
    const portion = prompt.slice(prompt.indexOf('of the logs:'));
    if (/Baron/.test(portion)) entries.push({ name: 'The Baron', kind: 'npc', aliases: ['Baron', 'His Lordship'], tags: ['noble', 'Blackwater'], summary: 'Demands the amulet at Blackwater Keep.', links: [{ to: 'Blackwater Keep', relation: 'rules' }] });
    if (/Blackwater Keep/.test(portion)) entries.push({ name: 'Blackwater Keep', kind: 'place', aliases: [], tags: ['castle', 'Blackwater'], summary: 'Where the party arrives at dusk.', links: [] });
    if (/amulet/.test(portion)) entries.push({ name: 'The Amulet', kind: 'item', aliases: ['cursed amulet'], tags: ['cursed'], summary: 'Wanted by the Baron; said to be cursed.', links: [{ to: 'Carol', relation: 'hidden by' }] });
    // Deliberately left without tags, so the review pass has something to tag.
    if (/hermit/.test(portion)) entries.push({ name: 'The Hermit', kind: 'npc', aliases: ['hermit'], summary: 'Warned the party about the amulet.', links: [] });
    if (prompt.includes('"name":"Carol"')) entries.push({ name: 'Carol', kind: 'player', aliases: [], summary: 'Hid the amulet in her boot.', links: [] });
  }
  const answer = `Here is the update for this portion.\n\n\`\`\`json\n${JSON.stringify({ entries }, null, 1)}\n\`\`\`\n`;
  textMessage(answer, true);
  result({ result: answer });
} else if (searching) {
  textMessage('Let me check the archive.', true);
  const input = { query: 'amulet', limit: 5 };
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fake_1', name: 'mcp__archive__search_messages', input }] }, parent_tool_use_id: null });
  const found = await callArchiveTool('search_messages', input);
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake_1', content: found.text }] }, parent_tool_use_id: null });
  // Quote the first matching line and cite it the way the instructions ask.
  const header = /^(#.+?) -- \w{3} (\d{4}-\d{2}-\d{2}) --$/m.exec(found.text);
  const match = /^> (\d\d:\d\d) (.+)$/m.exec(found.text);
  const answer = match && header ? `After searching (${found.tools.join(', ')}): ${match[2]} [${header[1]} ${header[2]} ${match[1]}]` : `The search returned: ${found.text.slice(0, 200)}`;
  textMessage(answer, false);
  result({ result: answer, num_turns: 2 });
} else {
  // Whole-archive mode: answer from the transcript in the system prompt.
  const lines = system.split('\n');
  const at = lines.findIndex((line) => /^\d\d:\d\d \S+: The Baron greets/.test(line));
  let answer = 'I could not find the Baron in the archive I was given.';
  if (at >= 0) {
    const day = lines.slice(0, at).reverse().find((line) => /^-- \w{3} \d{4}-\d{2}-\d{2} --$/.test(line));
    const channel = lines.slice(0, at).reverse().find((line) => /^===== #/.test(line));
    const label = /^===== (#\S+)/.exec(channel || '')?.[1] || '#unknown';
    answer = `### From the whole archive\n\nThe **Baron** demanded the amulet [${label} ${day.slice(7, 17)} ${lines[at].slice(0, 5)}].\n\n- Asked: ${prompt.trim().split('\n').pop().slice(0, 80)}`;
  }
  textMessage(answer, true);
  result({ result: answer });
}
