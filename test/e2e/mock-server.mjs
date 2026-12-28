// A stand-in for discord.com and api.anthropic.com, for end-to-end tests.
// The test browser is told to resolve both hostnames to this local server, so
// the extension runs exactly as it would for real, but talks only to this file.

import https from 'node:https';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dayKey, timeKey } from '../../extension/src/shared/transcript.js';

export const GUILD = '800000000000000001';
export const CH_LOGS = '900000000000000001';
export const CH_LORE = '900000000000000002';
export const CH_FORUM = '900000000000000003';
export const CH_SECRET = '900000000000000004';
export const USER_TOKEN = 'mock-user-token';
export const API_KEY = 'sk-ant-test-key';

const EPOCH = 1420070400000n;
function idAt(ms, seq = 0) {
  return String(((BigInt(ms) - EPOCH) << 22n) + BigInt(seq));
}

const AUTHORS = [
  { id: '700000000000000001', username: 'alice', global_name: 'Alice' },
  { id: '700000000000000002', username: 'bob', global_name: 'Bob' },
  { id: '700000000000000003', username: 'carol', global_name: 'Carol' },
  { id: '700000000000000009', username: 'DiceBot', global_name: null, bot: true },
];

const SCRIPTED = [
  'We arrive at Blackwater Keep at dusk.',
  'The Baron greets us coldly and demands the amulet.',
  'I hide the amulet in my boot and smile.',
  'The hermit warned us about the cursed amulet last week.',
  'Rolling to see if the guards notice.',
];

function makeMessages(channelId, count, startIso) {
  const start = Date.parse(startIso);
  const messages = [];
  for (let i = 0; i < count; i++) {
    // Sessions a week apart, 40 messages each, one message a minute.
    const session = Math.floor(i / 40);
    const ts = start + session * 7 * 24 * 3600 * 1000 + (i % 40) * 60000;
    const author = AUTHORS[i % 3];
    const message = {
      id: idAt(ts, i),
      type: 0,
      channel_id: channelId,
      timestamp: new Date(ts).toISOString(),
      edited_timestamp: null,
      author,
      content: i < SCRIPTED.length ? SCRIPTED[i] : `Session ${session + 1} note ${i}: the party discusses plan number ${i}.${i % 25 === 7 ? ' Rikka the smith disagrees.' : ''}`,
      mentions: [],
      attachments: [],
      embeds: [],
      pinned: false,
    };
    if (i === 2) {
      message.type = 19;
      message.message_reference = { message_id: messages[1].id };
    }
    if (i === 4) {
      message.author = AUTHORS[3];
      message.content = '';
      message.embeds = [{ title: 'Stealth check', description: '1d20 + 3 = 17' }];
    }
    if (i === 5) {
      message.content = 'Hey <@700000000000000002>, your turn.';
      message.mentions = [AUTHORS[1]];
      message.thread = { id: '910000000000000001', name: 'Loot split' };
    }
    if (i === 6) message.type = 7; // a "joined the server" notice, which should not be archived
    // A week later, someone replies to a message from the first session.
    if (i === 46) {
      message.type = 19;
      message.message_reference = { message_id: messages[3].id };
      message.content = 'For the archivist: this is the warning we keep coming back to.';
    }
    // A note that points back at an earlier message, with the address "Copy Message Link" gives.
    if (i === 9) message.content = `Note for the archivist: the background to all this is at https://discord.com/channels/${GUILD}/${channelId}/${messages[1].id}`;
    messages.push(message);
  }
  return messages;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'nonce-mock'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  'frame-src https://discordapp.com/domain-migration https://www.google.com/recaptcha/',
  "child-src 'self'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
].join('; ');

const PAGE = `<!doctype html>
<html class="theme-dark"><head><meta charset="utf-8"><title>Discord | #session-logs | Test Server</title></head>
<body><div id="app-mount">Mock Discord</div>
<script nonce="mock">
  // The real app hides localStorage and sends its token on API calls; mimic both.
  delete window.localStorage;
  const titles = { '${CH_LOGS}': '#session-logs', '${CH_LORE}': '#lore', '${CH_FORUM}': 'recaps', '${CH_SECRET}': '#gm-only' };
  function sync() {
    const id = location.pathname.split('/')[3];
    document.title = 'Discord | ' + (titles[id] || '#unknown') + ' | Test Server';
    document.body.dataset.path = location.pathname;
  }
  window.addEventListener('popstate', sync);
  sync();
  const ping = () => fetch('/api/v9/users/@me', { headers: { Authorization: '${USER_TOKEN}' } }).catch(() => {});
  setTimeout(ping, 300);
  setInterval(ping, 4000);
</script></body></html>`;

function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'da-e2e-cert-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=discord.com'], { stdio: 'ignore' });
  const result = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

function messageEvents(model, blocks, stopReason) {
  const events = [
    {
      type: 'message_start',
      message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1200, cache_creation_input_tokens: 800, cache_read_input_tokens: 0, output_tokens: 1 } },
    },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      // Split into a few deltas, as the real API does.
      const size = Math.ceil(block.text.length / 4) || 1;
      for (let i = 0; i < block.text.length; i += size) events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text.slice(i, i + size) } });
    } else if (block.type === 'thinking') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
    } else if (block.type === 'tool_use') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      const json = JSON.stringify(block.input);
      const half = Math.ceil(json.length / 2);
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, half) } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(half) } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 57 } });
  events.push({ type: 'message_stop' });
  return events;
}

/**
 * @returns {Promise<{ port: number, close: () => Promise<void>, log: object, data: object }>}
 */
export async function startMockServer() {
  const data = {
    messages: {
      [CH_LOGS]: makeMessages(CH_LOGS, 260, '2024-03-12T19:40:00.000Z'),
      [CH_LORE]: makeMessages(CH_LORE, 30, '2024-01-02T18:00:00.000Z'),
    },
  };
  const log = {
    discord: [], // { path, at, auth, status }
    anthropic: [], // { path, headers, body }
    claude: [], // { path } requests for Claude's sign-in page
    rateLimitOnce: true, // answer one history request with 429 to exercise back-off
    rejectNextMessages: false, // set to make the next Claude request fail with a rate-limit error
  };

  const channelInfo = (id) => {
    const list = data.messages[id];
    if (id === CH_LOGS) return { id, type: 0, guild_id: GUILD, name: 'session-logs', last_message_id: list[list.length - 1].id };
    if (id === CH_LORE) return { id, type: 0, guild_id: GUILD, name: 'lore', last_message_id: list[list.length - 1].id };
    if (id === CH_FORUM) return { id, type: 15, guild_id: GUILD, name: 'recaps' };
    return null;
  };

  function handleDiscord(req, res, url) {
    const json = (status, body, headers = {}) => {
      log.discord.push({ path: url.pathname + url.search, at: Date.now(), auth: req.headers.authorization || null, status });
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': CSP, 'set-cookie': '__dcfduid=mock; Path=/; Secure; SameSite=Lax' });
      res.end(PAGE);
      return;
    }
    if (req.headers.authorization !== USER_TOKEN) return json(401, { message: '401: Unauthorized', code: 0 });
    if (url.pathname === '/api/v9/users/@me') {
      // The app's own traffic: answer without logging it as an Archivist request.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: '700000000000000001', username: 'alice' }));
      return;
    }

    let m = /^\/api\/v9\/guilds\/(\d+)$/.exec(url.pathname);
    if (m) return json(200, { id: m[1], name: 'Test Server', roles: [{ id: '600000000000000001', name: 'Players' }] });

    m = /^\/api\/v9\/channels\/(\d+)$/.exec(url.pathname);
    if (m) {
      if (m[1] === CH_SECRET) return json(403, { message: 'Missing Access', code: 50001 });
      const info = channelInfo(m[1]);
      return info ? json(200, info) : json(404, { message: 'Unknown Channel', code: 10003 });
    }

    m = /^\/api\/v9\/channels\/(\d+)\/messages$/.exec(url.pathname);
    if (m) {
      const list = data.messages[m[1]];
      if (!list) return json(403, { message: 'Missing Access', code: 50001 });
      const historyRequests = log.discord.filter((r) => r.path.includes('/messages')).length;
      if (log.rateLimitOnce && historyRequests === 1) {
        log.rateLimitOnce = false;
        return json(429, { message: 'You are being rate limited.', retry_after: 0.5, global: false }, { 'retry-after': '1' });
      }
      const after = BigInt(url.searchParams.get('after') || '0');
      const limit = Number(url.searchParams.get('limit') || '50');
      const page = list.filter((msg) => BigInt(msg.id) > after).slice(0, limit);
      // Discord returns newest first.
      return json(200, [...page].reverse(), { 'x-ratelimit-remaining': '4', 'x-ratelimit-reset-after': '1.0' });
    }
    return json(404, { message: '404: Not Found', code: 0 });
  }

  function handleAnthropic(req, res, url, bodyText) {
    const headers = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    const body = bodyText ? JSON.parse(bodyText) : null;
    log.anthropic.push({ method: req.method, path: url.pathname + url.search, headers: req.headers, body });

    // Current SDK releases send the API key as a Bearer token.
    if (req.headers.authorization !== `Bearer ${API_KEY}`) {
      res.writeHead(401, headers);
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
      return;
    }
    if (url.pathname === '/v1/models') {
      res.writeHead(200, headers);
      res.end(JSON.stringify({ data: [{ type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-09-01T00:00:00Z' }], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-opus-5-5' }));
      return;
    }
    if (url.pathname === '/v1/messages' && req.method === 'POST') {
      if (log.rejectNextMessages) {
        // Pretend the account's per-minute input limit is too small for this request.
        log.rejectNextMessages = false;
        res.writeHead(429, { ...headers, 'retry-after': '30' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed your organization rate limit of 30,000 input tokens per minute.' } }));
        return;
      }
      if (typeof body.system === 'string' && body.system.includes('reference catalog')) {
        // Catalog building through the API-key path.
        const entries = [
          { name: 'The Baron', kind: 'npc', aliases: ['Lord of the Keep'], tags: ['noble', 'appeased'], summary: 'A summary from a later reading that must not replace a corrected one.', links: [] },
          { name: 'Return of the amulet', kind: 'thread', aliases: [], tags: ['resolved'], summary: 'The party returned the amulet in session 8.', links: [{ to: 'The Baron', relation: 'involves' }] },
        ];
        return sse(res, messageEvents(body.model, [{ type: 'text', text: JSON.stringify({ entries }) }], 'end_turn'));
      }
      const last = body.messages[body.messages.length - 1];
      const hasToolResult = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
      const offered = (body.tools || []).map((t) => t.name);
      // "Remember that <key> is <text>." is answered by saving a note, when the note tools are offered.
      const asked = Array.isArray(last.content) ? last.content.find((b) => b.type === 'text')?.text || '' : String(last.content || '');
      const remember = /^Remember that (.+?) is (.+?)\.?$/.exec(asked);
      if (remember && offered.includes('write_note') && !hasToolResult) {
        return sse(
          res,
          messageEvents(
            body.model,
            [
              { type: 'text', text: 'I will keep that in mind.' },
              { type: 'tool_use', id: 'toolu_mock_note', name: 'write_note', input: { key: remember[1], text: `${remember[1]} is ${remember[2]}.`, source: 'the user' } },
            ],
            'tool_use',
          ),
        );
      }
      const noteResult = hasToolResult ? last.content.find((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_mock_note') : null;
      if (noteResult) return sse(res, messageEvents(body.model, [{ type: 'text', text: `Noted. ${noteResult.content}` }], 'end_turn'));
      if (offered.includes('search_messages') && !hasToolResult) {
        return sse(
          res,
          messageEvents(
            body.model,
            [
              { type: 'thinking', signature: 'sig-abc123' },
              { type: 'tool_use', id: 'toolu_mock_1', name: 'search_messages', input: { query: 'amulet', limit: 5 } },
            ],
            'tool_use',
          ),
        );
      }
      const how = hasToolResult ? 'After searching the archive' : 'Reading the whole archive';
      // Cite the Baron's message the way the archive shows it (local date and time).
      const citedTs = Date.parse(data.messages[CH_LOGS][1].timestamp);
      const citedStamp = `${dayKey(citedTs)} ${timeKey(citedTs)}`;
      return sse(
        res,
        messageEvents(
          body.model,
          [
            {
              type: 'text',
              text: `### What the logs say\n\n${how}: the **Baron** demanded the amulet at Blackwater Keep [#session-logs ${citedStamp}], and Carol hid it in her boot.\n\n- The hermit called it cursed.\n- Nobody has told the Baron.`,
            },
          ],
          'end_turn',
        ),
      );
    }
    res.writeHead(404, headers);
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
  }

  /**
   * Claude's sign-in page. The real one asks the person to approve; this one
   * approves at once and sends the browser back to the address it was given,
   * which is where Claude Code is listening.
   */
  function handleClaudeSignIn(req, res, url) {
    log.claude.push({ path: url.pathname + url.search });
    const back = url.searchParams.get('redirect_uri');
    if (url.pathname !== '/oauth/authorize' || !/^http:\/\/localhost:\d+\/callback$/.test(back || '')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const target = new URL(back);
    target.searchParams.set('code', 'mock-approval');
    target.searchParams.set('state', url.searchParams.get('state') || '');
    res.writeHead(302, { location: target.href });
    res.end();
  }

  const server = https.createServer(makeCert(), (req, res) => {
    const host = String(req.headers.host || '').split(':')[0];
    const url = new URL(req.url, `https://${host}`);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        if (host === 'api.anthropic.com') handleAnthropic(req, res, url, Buffer.concat(chunks).toString('utf8'));
        else if (host === 'claude.ai') handleClaudeSignIn(req, res, url);
        else handleDiscord(req, res, url);
      } catch (error) {
        console.error('[mock server]', error);
        res.writeHead(500);
        res.end('mock server error');
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    log,
    data,
    /** Simulate people posting after the first scan. */
    postNewMessages(channelId, texts) {
      const list = data.messages[channelId];
      const base = Date.parse(list[list.length - 1].timestamp) + 7 * 24 * 3600 * 1000;
      texts.forEach((content, i) => {
        const ts = base + i * 60000;
        list.push({ id: idAt(ts, i), type: 0, channel_id: channelId, timestamp: new Date(ts).toISOString(), edited_timestamp: null, author: AUTHORS[i % 3], content, mentions: [], attachments: [], embeds: [] });
      });
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
