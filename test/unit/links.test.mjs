// Unit tests for the ways one Discord message points at another: links and replies. Run with: npm test
process.env.TZ = 'UTC';

import test from 'node:test';
import assert from 'node:assert/strict';

import { findDiscordLinks, parseDiscordLink, replaceDiscordLinks } from '../../extension/src/shared/links.js';
import { slimMessage } from '../../extension/src/shared/messages.js';
import { renderMessages, uniqueChannelLabels } from '../../extension/src/shared/transcript.js';
import { buildArchive, explainLinksIn, fullTranscript, runTool } from '../../extension/panel/archive.js';

const EPOCH = 1420070400000n;
function idAt(iso, seq = 0) {
  return String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(seq));
}

const GUILD = '800000000000000001';
const LOGS = '900000000000000001';
const LORE = '900000000000000002';
const ELSEWHERE = '900000000000000099';

const link = (channel, message) => `https://discord.com/channels/${GUILD}/${channel}${message ? `/${message}` : ''}`;

test('links to Discord messages and channels are recognised however they are written', () => {
  const message = '1217187651234567890';
  assert.deepEqual(parseDiscordLink(link(LOGS, message)), { channelId: LOGS, messageId: message });
  assert.deepEqual(parseDiscordLink(link(LOGS)), { channelId: LOGS, messageId: null });
  assert.deepEqual(parseDiscordLink(`https://discord.com/channels/@me/${LOGS}/${message}`), { channelId: LOGS, messageId: message });
  // A thread opened beside its parent channel: the thread is where the message is.
  assert.deepEqual(parseDiscordLink(`https://discord.com/channels/${GUILD}/${LOGS}/threads/${LORE}/${message}`), { channelId: LORE, messageId: message });
  assert.equal(parseDiscordLink('https://discord.com/channels/@me'), null);

  const text = [
    `bare ${link(LOGS, message)}.`,
    `no preview <${link(LOGS, message)}>`,
    `[with words](${link(LOGS, message)})`,
    `old name https://discordapp.com/channels/${GUILD}/${LOGS}/${message}`,
    `test build https://ptb.discord.com/channels/${GUILD}/${LOGS}/${message}?foo=1`,
    `a channel ${link(LORE)}`,
    'not ours https://example.com/channels/1/2 and https://discord.gg/abcdef and https://discord.com/invite/abc',
  ].join('\n');
  assert.equal(findDiscordLinks(text).length, 6);
  assert.equal(
    replaceDiscordLinks(text, (t) => (t.messageId ? '{message}' : '{channel}')),
    [
      'bare {message}.',
      'no preview {message}',
      'with words {message}',
      'old name {message}',
      'test build {message}',
      'a channel {channel}',
      'not ours https://example.com/channels/1/2 and https://discord.gg/abcdef and https://discord.com/invite/abc',
    ].join('\n'),
  );
  assert.equal(replaceDiscordLinks('nothing to see', () => 'x'), 'nothing to see');
});

function sampleArchive() {
  const channels = [
    { id: LOGS, name: 'session-logs', kind: 'text', guildId: GUILD, guildName: 'Test Server' },
    { id: LORE, name: 'lore', kind: 'text', guildId: GUILD, guildName: 'Test Server' },
  ];
  const labels = uniqueChannelLabels(channels);
  let seq = 0;
  const post = (channelId, iso, author, content, extra = {}) =>
    slimMessage({ id: idAt(iso, seq++), type: 0, timestamp: iso, author: { id: `u-${author}`, username: author.toLowerCase(), global_name: author }, content, ...extra }, channelId);

  const baron = post(LOGS, '2024-03-12T19:42:00.000Z', 'Bob', 'The Baron greets us coldly and demands the amulet.');
  const long = post(LORE, '2024-01-02T18:00:00.000Z', 'Alice', `The amulet was forged in the first age by the smiths of Karn, who bound a fragment of the night sky into it. ${'It passed from hand to hand. '.repeat(12)}`);
  const hidden = post(LOGS, '2024-03-12T19:44:00.000Z', 'Carol', 'I hide the amulet in my boot.');
  const note = post(LOGS, '2024-06-04T20:00:00.000Z', 'Alice', `Note for the Archivist: the trouble with the Baron starts here ${link(LOGS, baron.id)} and the history is in ${link(LORE, long.id)}.`);
  const logs = [
    baron,
    hidden,
    note,
    post(LOGS, '2024-06-04T20:01:00.000Z', 'Bob', `See the earlier note: ${link(LOGS, note.id)}`),
    post(LOGS, '2024-06-04T20:02:00.000Z', 'Carol', `Deleted since: <${link(LOGS, idAt('2024-05-01T12:30:00.000Z', 77))}>, the channel itself: ${link(LORE)}, and [the GM's notes](${link(ELSEWHERE, idAt('2024-02-02T09:15:00.000Z', 5))}) plus ${link(ELSEWHERE)}`),
    post(LOGS, '2024-06-04T20:03:00.000Z', 'DiceBot', '', { embeds: [{ title: 'Recap', description: `Starts at ${link(LOGS, baron.id)}` }] }),
  ];
  const archive = buildArchive({ id: 'camp', name: 'Test', notes: '' }, [
    { channel: channels[0], label: labels.get(LOGS), messages: logs },
    { channel: channels[1], label: labels.get(LORE), messages: [long] },
  ]);
  return { archive, baron, long, logs };
}

test('a link to an archived message is shown as a pointer to where it is', () => {
  const { archive } = sampleArchive();
  const text = fullTranscript(archive).text;

  // The channel, date and time are written the way citations and the lookup tools take them.
  assert.match(text, /20:00 Alice: Note for the Archivist: the trouble with the Baron starts here \[link to #session-logs 2024-03-12 19:42, Bob: "The Baron greets us coldly and demands the amulet\."\] and the history is in \[link to #lore 2024-01-02 18:00, Alice: "The amulet was forged in the first age[^"]*\.\.\."\]\./);
  // A long message is cut short, at a word.
  const quoted = /\[link to #lore [^\]]*"([^"]*)"\]/.exec(text)[1];
  assert.ok(quoted.length <= 143 && quoted.endsWith('...') && !/\s\.\.\.$/.test(quoted), quoted);
  // A link inside the linked message is not followed any further.
  assert.match(text, /20:01 Bob: See the earlier note: \[link to #session-logs 2024-06-04 20:00, Alice: "Note for the Archivist: the trouble with the Baron starts here \(a link\) and the history is in \(a link\)\."\]/);
  // Links in a bot's embed are treated the same way.
  assert.match(text, /\[embed\] Recap - Starts at \[link to #session-logs 2024-03-12 19:42, Bob: /);
  assert.ok(!text.includes('discord.com/channels'), 'no raw message address is left for Claude to stumble on');
});

test('a link that leads outside the archive says so, with the time taken from the message id', () => {
  const { archive } = sampleArchive();
  const text = fullTranscript(archive).text;
  assert.match(
    text,
    /20:02 Carol: Deleted since: \[link to #session-logs 2024-05-01 12:30, a message that is not in the archive\], the channel itself: \[link to #lore\], and the GM's notes \[link to a Discord message from 2024-02-02 09:15 in a channel that is not in this archive\] plus \[link to a Discord channel that is not in this archive\]/,
  );
});

test('the lookup tools show the same pointers, and the place pointed at can be read', () => {
  const { archive } = sampleArchive();
  const found = runTool(archive, 'search_messages', { query: 'archivist note', context: 0 });
  assert.match(found, /> 20:00 Alice: Note for the Archivist: .* \[link to #session-logs 2024-03-12 19:42, Bob: "The Baron greets us coldly/);
  // Following the pointer: its channel, date and time are what read_messages takes.
  const there = runTool(archive, 'read_messages', { channel: '#session-logs', around: '2024-03-12 19:42', limit: 2 });
  assert.match(there, /19:42 Bob: The Baron greets us coldly and demands the amulet\.\n19:44 Carol: I hide the amulet in my boot\./);
});

test('links in a question or in the campaign notes are explained the same way', () => {
  const { archive, baron } = sampleArchive();
  assert.equal(
    explainLinksIn(archive, `What led up to this? ${link(LOGS, baron.id)}`),
    'What led up to this? [link to #session-logs 2024-03-12 19:42, Bob: "The Baron greets us coldly and demands the amulet."]',
  );
  assert.equal(explainLinksIn(archive, 'No links here.'), 'No links here.');
  assert.equal(explainLinksIn(archive, ''), '');
});

test('without an archive to look links up in, messages are rendered as written', () => {
  const { logs } = sampleArchive();
  const text = renderMessages([logs[2]], {});
  assert.ok(text.includes(`starts here ${link(LOGS, logs[0].id)} and`), text);
});

test('a reply to an older message says which message it answers', () => {
  const channel = { id: LOGS, name: 'session-logs', kind: 'text', guildId: GUILD, guildName: 'Test Server' };
  let seq = 100;
  const post = (iso, author, content, replyTo) =>
    slimMessage(
      { id: idAt(iso, seq++), type: replyTo ? 19 : 0, timestamp: iso, author: { id: `u-${author}`, username: author.toLowerCase(), global_name: author }, content, ...(replyTo ? { message_reference: { message_id: replyTo } } : {}) },
      channel.id,
    );
  const gone = (iso) => idAt(iso, seq++); // the id of a message the archive does not hold

  const baron = post('2024-03-12T19:42:00.000Z', 'Bob', 'The Baron greets us coldly and demands the amulet.');
  const late = post('2024-06-04T23:58:00.000Z', 'Bob', 'One last thing before we stop.');
  const messages = [
    baron,
    post('2024-03-12T19:45:00.000Z', 'Carol', 'I hide the amulet in my boot.', baron.id),
    post('2024-03-12T21:30:00.000Z', 'Alice', 'He never did get it back.', baron.id),
    post('2024-06-04T20:00:00.000Z', 'Alice', 'Archivist: this is where the trouble with the Baron began.', baron.id),
    post('2024-06-04T20:05:00.000Z', 'Carol', 'And this was the apology.', gone('2024-05-01T12:30:00.000Z')),
    post('2024-06-04T21:00:00.000Z', 'Carol', 'Still true.', gone('2024-06-04T19:00:00.000Z')),
    post('2024-06-04T21:05:00.000Z', 'Carol', 'Agreed.', gone('2024-06-04T21:01:00.000Z')),
    late,
    post('2024-06-05T00:05:00.000Z', 'Alice', 'Go on then.', late.id),
  ];
  const archive = buildArchive({ id: 'camp', name: 'Test', notes: '' }, [{ channel, label: '#session-logs', messages }]);
  const text = fullTranscript(archive).text;

  // Part of the same exchange: as before, only the author is named.
  assert.match(text, /^19:45 Carol \(replying to Bob\): I hide the amulet in my boot\.$/m);
  // Earlier the same day: the time is enough to find it.
  assert.match(text, /^21:30 Alice \(replying to Bob at 19:42\): He never did get it back\.$/m);
  // Another day: the date and time, and how the message starts.
  assert.match(text, /^20:00 Alice \(replying to Bob on 2024-03-12 19:42: "The Baron greets us coldly and demands the amulet\."\): Archivist: this is where the trouble with the Baron began\.$/m);
  // The message replied to is not in the archive: its id still says when it was posted.
  assert.match(text, /^20:05 Carol \(replying to a message from 2024-05-01 12:30 that is not in the archive\): And this was the apology\.$/m);
  assert.match(text, /^21:00 Carol \(replying to a message at 19:00 that is not in the archive\): Still true\.$/m);
  assert.match(text, /^21:05 Carol \(reply\): Agreed\.$/m);
  // A few minutes apart is the same exchange even across midnight.
  assert.match(text, /^00:05 Alice \(replying to Bob\): Go on then\.$/m);

  // The lookup tools show the same thing, and the time given is where to read.
  const found = runTool(archive, 'search_messages', { query: 'archivist trouble began', context: 0 });
  assert.match(found, /> 20:00 Alice \(replying to Bob on 2024-03-12 19:42: "The Baron greets us coldly/);
  const there = runTool(archive, 'read_messages', { channel: '#session-logs', around: '2024-03-12 19:42', limit: 2 });
  assert.match(there, /19:42 Bob: The Baron greets us coldly and demands the amulet\./);
});
