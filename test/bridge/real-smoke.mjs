// Optional check against the REAL Claude Code on this computer (uses a little
// of your plan's usage: two short questions on the smallest model).
// Run with: node test/bridge/real-smoke.mjs
//      or:  node test/bridge/real-smoke.mjs ~/.discord-archivist/bridge-host.sh
//
// It drives the bridge exactly as Chrome would, but with your real `claude`.
// Given the installed launcher as an argument, it also starts it the way Chrome
// does: with a bare environment (no shell profile, minimal PATH).

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { slimMessage } from '../../extension/src/shared/messages.js';
import { renderMessages } from '../../extension/src/shared/transcript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const host = path.resolve(here, '../../extension/bridge/host.mjs');
const EPOCH = 1420070400000n;
const idAt = (iso, seq) => String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(seq));

const channel = { id: '900000000000000001', name: 'session-logs', kind: 'text', guildId: '800000000000000001', guildName: 'Test Server' };
const messages = [
  ['2024-03-12T19:40:00.000Z', 'Alice', 'We arrive at Blackwater Keep at dusk.'],
  ['2024-03-12T19:42:00.000Z', 'Bob', 'The Baron greets us coldly and demands the silver amulet.'],
  ['2024-03-12T19:44:00.000Z', 'Carol', 'I hide the amulet in my left boot and smile.'],
  ['2024-03-19T20:00:00.000Z', 'Alice', 'Session 2: the hermit says the amulet is cursed.'],
].map(([iso, author, content], i) => slimMessage({ id: idAt(iso, i), type: 0, timestamp: iso, author: { id: `u${i}`, username: author.toLowerCase(), global_name: author }, content }, channel.id));

const INSTRUCTIONS = 'You are the Archivist for a tabletop role-playing group. Answer only from the archived Discord messages. Cite messages inline as [#channel-name YYYY-MM-DD HH:MM]. Be brief.';

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

const launcher = process.argv[2] || null;
const bareEnv = { HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME, TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };

async function runHost(incoming) {
  const child = launcher
    ? spawn(launcher, ['chrome-extension://smoke-test/'], { stdio: ['pipe', 'pipe', 'inherit'], env: bareEnv })
    : spawn(process.execPath, [host], { stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks = [];
  child.stdout.on('data', (c) => chunks.push(c));
  for (const m of incoming) child.stdin.write(frame(m));
  await new Promise((resolve) => child.on('close', resolve));
  const buffer = Buffer.concat(chunks);
  const out = [];
  for (let o = 0; o + 4 <= buffer.length; ) {
    const n = buffer.readUInt32LE(o);
    out.push(JSON.parse(buffer.subarray(o + 4, o + 4 + n).toString('utf8')));
    o += 4 + n;
  }
  return out;
}

function summarize(label, out) {
  const last = out[out.length - 1];
  console.log(`\n== ${label}`);
  console.log('events:', out.map((m) => (m.type === 'tool' ? `tool(${m.name} ${JSON.stringify(m.input)})` : m.type)).filter((t, i, a) => t !== 'text' || a[i - 1] !== 'text').join(' > '));
  if (last.type === 'result') console.log(`model: ${last.model}\nlookups: ${last.lookups}\nusage: ${JSON.stringify(last.usage)}\nanswer: ${last.text}`);
  else console.log('ended with:', JSON.stringify(last));
  return last;
}

const status = await runHost([{ type: 'status' }]);
console.log('status:', JSON.stringify(status[0]));
if (!status[0]?.claude?.found || !status[0]?.auth?.loggedIn) {
  console.log('Claude Code is not installed or not signed in; stopping.');
  process.exit(1);
}

const full = summarize(
  'Whole-archive mode',
  await runHost([{ type: 'ask', mode: 'full', model: 'haiku', system: `${INSTRUCTIONS}\n\n===== #session-logs (Test Server) =====\n${renderMessages(messages)}`, prompt: 'What does the Baron want, and where is it now?' }]),
);

const search = summarize(
  'Search mode (MCP lookup tools)',
  await runHost([
    { type: 'archive', entry: { channel, label: '#session-logs' }, messages },
    {
      type: 'ask',
      mode: 'search',
      model: 'haiku',
      campaign: { name: 'Test', notes: '' },
      system: `${INSTRUCTIONS}\n\nThe archive is not included here. You have two tools, search_messages and read_messages; look things up with them before answering.\n\nArchived: #session-logs, 4 messages.`,
      prompt: 'What did the hermit say about the amulet?',
    },
  ]),
);

const ok = full.type === 'result' && /amulet/i.test(full.text) && search.type === 'result' && search.lookups > 0 && /curs/i.test(search.text);
console.log(ok ? '\nREAL SMOKE TEST PASSED' : '\nREAL SMOKE TEST FAILED');
process.exit(ok ? 0 : 1);
