// Unit tests for the pure logic (no browser needed). Run with: npm test
process.env.TZ = 'UTC';

import test from 'node:test';
import assert from 'node:assert/strict';

import { compareIds, maxId, padId, snowflakeToMs } from '../../extension/src/shared/snowflake.js';
import { slimMessage } from '../../extension/src/shared/messages.js';
import { parseLocalDateTime, renderActivity, renderMessages, uniqueChannelLabels } from '../../extension/src/shared/transcript.js';
import { buildIndex, searchIndex, tokenize } from '../../extension/src/shared/search.js';
import { resolveCitation, runTool, validateToolInput } from '../../extension/panel/archive.js';

const EPOCH = 1420070400000n;
/** A snowflake for a given UTC time, with a sequence number to keep ids unique. */
function idAt(iso, seq = 0) {
  return String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(seq));
}

function raw(iso, author, content, extra = {}) {
  return { id: idAt(iso, extra.seq || 0), type: 0, timestamp: iso, author: { id: `u-${author}`, username: author.toLowerCase(), global_name: author }, content, ...extra };
}

test('snowflakes convert to time and sort numerically', () => {
  // Example from the Discord documentation.
  assert.equal(snowflakeToMs('175928847299117063'), 1462015105796);
  assert.equal(snowflakeToMs('not-an-id'), null);
  assert.equal(compareIds('9', '10'), -1);
  assert.equal(maxId('99999999999999999', '100000000000000000'), '100000000000000000');
  assert.equal(padId('123').length, 20);
});

test('slimMessage keeps what matters and resolves mentions', () => {
  const m = slimMessage(
    {
      ...raw('2024-03-12T19:42:00.000Z', 'Alice', 'Hey <@42> and <@&7>, meet at <#555> <:d20:999>'),
      mentions: [{ id: '42', username: 'bob', global_name: 'Bob' }],
      attachments: [{ filename: 'map.png', url: 'https://cdn.example/x' }],
      embeds: [{ title: 'Roll', description: '1d20 = 17', fields: [{ name: 'Total', value: '17' }] }],
      edited_timestamp: '2024-03-12T19:50:00.000Z',
      thread: { id: '777000000000000000', name: 'Side chat' },
    },
    'chan',
    { 7: 'Players' },
  );
  assert.equal(m.channelId, 'chan');
  assert.equal(m.author, 'Alice');
  assert.equal(m.text, 'Hey @Bob and @Players, meet at <#555> :d20:');
  assert.deepEqual(m.attachments, ['map.png']);
  assert.equal(m.embeds[0].title, 'Roll');
  assert.equal(m.edited, true);
  assert.deepEqual(m.thread, { id: '777000000000000000', name: 'Side chat' });
  assert.equal(m.ts, Date.parse('2024-03-12T19:42:00.000Z'));
});

test('slimMessage drops join/pin notices and empty messages, keeps thread-created', () => {
  assert.equal(slimMessage({ ...raw('2024-03-12T19:42:00.000Z', 'Alice', ''), type: 7 }, 'chan'), null);
  assert.equal(slimMessage(raw('2024-03-12T19:42:00.000Z', 'Alice', ''), 'chan'), null);
  const created = slimMessage({ ...raw('2024-03-12T19:42:00.000Z', 'Alice', 'Loot split'), type: 18 }, 'chan');
  assert.equal(created.system, 'started a thread: Loot split');
});

test('transcript rendering groups by day and shows replies', () => {
  const a = slimMessage(raw('2024-03-12T19:42:00.000Z', 'Alice', 'The party entered the crypt.\nIt was dark.'), 'c');
  const b = slimMessage({ ...raw('2024-03-12T19:45:00.000Z', 'Bob', 'I check for traps.'), type: 19, message_reference: { message_id: a.id } }, 'c');
  const c = slimMessage(raw('2024-03-19T20:01:00.000Z', 'Alice', 'Next week: the baron.'), 'c');
  const authors = new Map([[a.id, 'Alice']]);
  const text = renderMessages([a, b, c], { authorOf: (id) => authors.get(id) });
  assert.equal(
    text,
    [
      '-- Tue 2024-03-12 --',
      '19:42 Alice: The party entered the crypt.',
      '  It was dark.',
      '19:45 Bob (replying to Alice): I check for traps.',
      '-- Tue 2024-03-19 --',
      '20:01 Alice: Next week: the baron.',
    ].join('\n'),
  );
  assert.equal(renderActivity([a, b, c]), '2024-03: 12(2) 19(1)');
});

test('channel labels are unique within a campaign', () => {
  const labels = uniqueChannelLabels([
    { id: '1', name: 'general', kind: 'text', guildName: 'Alpha' },
    { id: '2', name: 'general', kind: 'text', guildName: 'Beta' },
    { id: '3', name: 'session-logs', kind: 'text', guildName: 'Alpha' },
    { id: '4', name: 'Sam', kind: 'dm' },
  ]);
  assert.equal(labels.get('1'), '#general (Alpha)');
  assert.equal(labels.get('2'), '#general (Beta)');
  assert.equal(labels.get('3'), '#session-logs');
  assert.equal(labels.get('4'), '#DM with Sam');
});

test('local date parsing accepts dates with and without times', () => {
  assert.equal(parseLocalDateTime('2024-03-12'), Date.parse('2024-03-12T00:00:00.000Z'));
  assert.equal(parseLocalDateTime('2024-03-12 19:42'), Date.parse('2024-03-12T19:42:00.000Z'));
  assert.equal(parseLocalDateTime('2024-03-12T19:42'), Date.parse('2024-03-12T19:42:00.000Z'));
  assert.equal(parseLocalDateTime('next tuesday'), null);
});

function sampleArchive() {
  const channel = { id: '900000000000000001', name: 'session-logs', kind: 'text', guildId: '800000000000000001', guildName: 'Test Server' };
  const lines = [
    ['2024-03-12T19:40:00.000Z', 'Alice', 'We arrive at Blackwater Keep at dusk.'],
    ['2024-03-12T19:42:00.000Z', 'Bob', 'The Baron greets us coldly and demands the amulet.'],
    ['2024-03-12T19:44:00.000Z', 'Carol', 'I hide the amulet in my boot.'],
    ['2024-03-19T20:00:00.000Z', 'Alice', 'Session 2: the dragons circle the keep.'],
    ['2024-03-19T20:05:00.000Z', 'Bob', "The baron's guards flee. We loot the armory."],
    ['2024-03-26T20:00:00.000Z', 'Carol', 'Recap: the amulet is cursed, says the hermit.'],
  ];
  const messages = lines.map(([iso, author, content], i) => slimMessage(raw(iso, author, content, { seq: i }), channel.id));
  const authors = new Map(messages.map((m) => [m.id, m.author]));
  return {
    campaign: { id: 'camp', name: 'Test', notes: '' },
    entries: [{ channel, label: '#session-logs', messages }],
    renderContext: { authorOf: (id) => authors.get(id), channelNames: {} },
    totalMessages: messages.length,
    cache: {},
  };
}

test('search ranks relevant messages, handles plurals, prefixes and phrases', () => {
  const archive = sampleArchive();
  const index = buildIndex(archive.entries[0].messages);
  assert.deepEqual(tokenize("The Baron's dragons"), ['the', 'baron', 'dragon']);

  const baron = searchIndex(index, { query: 'baron' });
  assert.equal(baron.total, 2);

  const dragon = searchIndex(index, { query: 'dragon' });
  assert.equal(dragon.hits[0].doc.author, 'Alice');

  const phrase = searchIndex(index, { query: '"amulet is cursed"' });
  assert.equal(phrase.total, 1);
  assert.equal(phrase.hits[0].doc.author, 'Carol');

  const prefix = searchIndex(index, { query: 'black' });
  assert.equal(prefix.total, 1);

  const filtered = searchIndex(index, { query: 'amulet', filter: (d) => d.author === 'Bob' });
  assert.equal(filtered.total, 1);

  const none = searchIndex(index, { query: '', sort: 'newest', limit: 2 });
  assert.equal(none.total, 6);
  assert.equal(none.hits[0].doc.author, 'Carol');
});

test('lookup tools return citeable excerpts', () => {
  const archive = sampleArchive();

  const found = runTool(archive, 'search_messages', { query: 'amulet', context: 1 });
  assert.match(found, /3 messages matched/);
  assert.match(found, /> 19:44 Carol: I hide the amulet in my boot\./);
  assert.match(found, /#session-logs -- Tue 2024-03-12 --/);

  const latest = runTool(archive, 'read_messages', { channel: '#session-logs', limit: 2 });
  assert.match(latest, /messages 5-6 of 6/);
  assert.match(latest, /ends at the newest archived message/);

  const day = runTool(archive, 'read_messages', { channel: 'session-logs', from: '2024-03-12', to: '2024-03-12' });
  assert.match(day, /messages 1-3 of 6/);
  assert.match(day, /3 later messages follow \(next one at 2024-03-19 20:00\)/);

  const around = runTool(archive, 'read_messages', { channel: '#session-logs', around: '2024-03-19 20:05', limit: 2 });
  assert.match(around, /messages 4-5 of 6/);

  assert.match(runTool(archive, 'read_messages', { channel: '#nope' }), /No archived channel matches/);
  assert.match(runTool(archive, 'search_messages', { query: 'zeppelin' }), /No messages matched/);
});

test('tool inputs are validated before use', () => {
  assert.equal(validateToolInput('search_messages', { query: 'x', limit: 5 }), null);
  assert.match(validateToolInput('search_messages', { limit: 5 }), /query/);
  assert.match(validateToolInput('search_messages', { query: 'x', limit: 'many' }), /limit/);
  assert.equal(validateToolInput('read_messages', { channel: '#a' }), null);
  assert.match(validateToolInput('read_messages', {}), /channel/);
  assert.match(validateToolInput('delete_everything', {}), /unknown tool/);
});

test('citations resolve to a Discord message path', () => {
  const archive = sampleArchive();
  const { messages } = archive.entries[0];
  assert.deepEqual(resolveCitation(archive, 'session-logs', '2024-03-12', '19:42'), { path: `/channels/800000000000000001/900000000000000001/${messages[1].id}` });
  // A date without a time points at the first message of that day.
  assert.deepEqual(resolveCitation(archive, 'session-logs', '2024-03-19', ''), { path: `/channels/800000000000000001/900000000000000001/${messages[3].id}` });
  assert.ok(resolveCitation(archive, 'session-logs', '2021-01-01', '10:00').error);
  assert.ok(resolveCitation(archive, 'other-channel', '2024-03-12', '19:42').error);
});
