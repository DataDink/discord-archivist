// Unit tests for the campaign catalog logic. Run with: npm test
process.env.TZ = 'UTC';

import test from 'node:test';
import assert from 'node:assert/strict';

import { slimMessage } from '../../extension/src/shared/messages.js';
import { buildIndex } from '../../extension/src/shared/search.js';
import {
  buildExtractionPrompt,
  buildReviewPrompt,
  catalogIndex,
  chunkArchive,
  EXTRACTION_SYSTEM,
  inBrief,
  INDEX_CHARS,
  SORTS,
  computeMentions,
  countConnections,
  findMissingNames,
  findUntagged,
  makeEntity,
  mergeEntries,
  normalizeName,
  parseExtraction,
  renderCatalog,
  seedPlayers,
  sortEntities,
  unreadCount,
} from '../../extension/src/shared/catalog.js';

const EPOCH = 1420070400000n;
const idAt = (iso, seq) => String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(seq));

function entriesFrom(lines, channel = { id: '900000000000000001', name: 'session-logs', kind: 'text', guildName: 'Test Server' }) {
  const messages = lines.map(([iso, author, content, extra], i) =>
    slimMessage({ id: idAt(iso, i), type: 0, timestamp: iso, author: { id: `u-${author}`, username: author.toLowerCase(), global_name: author, ...(extra || {}) }, content }, channel.id),
  );
  return [{ channel, label: `#${channel.name}`, messages }];
}

const LOG = [
  ['2024-03-12T19:40:00.000Z', 'Alice', 'We arrive at Blackwater Keep at dusk.'],
  ['2024-03-12T19:42:00.000Z', 'Bob', 'The Baron greets us coldly and demands the amulet.'],
  ['2024-03-12T19:44:00.000Z', 'Carol', "Shade hides the amulet in her boot. The Baron's guards don't notice."],
  ['2024-03-12T19:46:00.000Z', 'DiceBot', 'Stealth: 17', { bot: true }],
  ['2024-03-19T20:00:00.000Z', 'Alice', 'Lord Vey sends riders after the party. The Order of the Silver Flame offers shelter.'],
  ['2024-03-19T20:05:00.000Z', 'Carol', 'Shade does not trust the order of the Silver Flame.'],
];

test('names compare without case, punctuation or a leading article', () => {
  assert.equal(normalizeName('The Baron'), 'baron');
  assert.equal(normalizeName('  baron '), 'baron');
  assert.equal(normalizeName("Lord Vey's"), 'lord vey s');
  assert.equal(normalizeName('An Old Friend'), 'old friend');
});

test('the people who post become starting player entries; bots do not', () => {
  const players = seedPlayers(entriesFrom(LOG));
  assert.deepEqual(players.map((p) => p.name), ['Alice', 'Carol']); // Bob posted once, DiceBot is a bot
  assert.ok(players.every((p) => p.kind === 'player' && p.source === 'seed'));
});

test('the archive is split into portions that each read on their own, and resumes after what was read', () => {
  const entries = entriesFrom(LOG);
  const whole = chunkArchive(entries);
  assert.equal(whole.length, 1);
  assert.equal(whole[0].messages, 6);
  assert.ok(whole[0].text.startsWith('===== #session-logs (Test Server) =====\n-- Tue 2024-03-12 --\n19:40 Alice: We arrive'));
  assert.equal(whole[0].through['900000000000000001'], entries[0].messages[5].key);

  const small = chunkArchive(entries, { maxChars: 260 });
  assert.ok(small.length >= 3);
  assert.equal(small.reduce((sum, c) => sum + c.messages, 0), 6, 'every message lands in exactly one portion');
  assert.ok(small.every((c) => c.text.startsWith('===== #session-logs')), 'each portion repeats the channel and day headings');
  assert.ok(small.every((c) => /\n-- \w{3} \d{4}-\d{2}-\d{2} --\n/.test(c.text)));

  const after = { '900000000000000001': entries[0].messages[3].key };
  const rest = chunkArchive(entries, { after });
  assert.equal(rest[0].messages, 2);
  assert.ok(!rest[0].text.includes('Blackwater'));
  assert.equal(unreadCount(entries, after), 2);
  assert.equal(unreadCount(entries, {}), 6);
  assert.deepEqual(chunkArchive(entries, { after: whole[0].through }), [], 'nothing to do when everything was read');
});

test("Claude's reply is read tolerantly and cleaned up", () => {
  const reply = 'Here is the catalog update:\n```json\n{"entries": [\n {"name": " The Baron ", "kind": "npc", "aliases": ["Baron", "the baron", "Lord Vey", 7], "tags": ["Vampire", "vampire", " noble ", "", "NPC", "character"], "summary": "Rules  Blackwater Keep.", "links": [{"to": "Blackwater Keep", "relation": "rules"}, {"to": "The Baron", "relation": "is"}, {"to": "", "relation": "x"}]},\n {"name": "Blackwater Keep", "kind": "castle"},\n {"kind": "npc"},\n "junk"\n]}\n```\nLet me know if you need more.';
  const entries = parseExtraction(reply);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], { name: 'The Baron', kind: 'npc', aliases: ['Lord Vey', '7'], tags: ['Vampire', 'noble'], summary: 'Rules Blackwater Keep.', links: [{ to: 'Blackwater Keep', relation: 'rules' }] });
  assert.deepEqual(entries[1].tags, [], 'an entry without tags gets an empty list');
  assert.equal(entries[1].kind, 'other', 'an unknown kind becomes "other"');
  assert.deepEqual(parseExtraction('{"entries": []}'), []);
  assert.throws(() => parseExtraction('I could not find anything.'), /no catalog data/);
  assert.throws(() => parseExtraction('{"entries": [oops]}'), /not readable/);
  assert.throws(() => parseExtraction('{"people": []}'), /missing its list/);
});

test('new information is folded in without duplicates, and corrections by a person are kept', () => {
  let catalog = seedPlayers(entriesFrom(LOG), 1);
  ({ entities: catalog } = mergeEntries(
    catalog,
    [
      { name: 'The Baron', kind: 'npc', aliases: ['Baron'], summary: 'Demands the amulet.', links: [{ to: 'Blackwater Keep', relation: 'rules' }] },
      { name: 'Shade', kind: 'character', aliases: [], summary: 'A rogue.', links: [{ to: 'Carol', relation: 'played by' }] },
      { name: 'Carol', kind: 'player', aliases: [], summary: 'Plays Shade.', links: [] },
    ],
    2,
  ));
  assert.equal(catalog.length, 4, 'Carol was already there');
  assert.equal(catalog.find((e) => e.name === 'Carol').summary, 'Plays Shade.');

  // Later portion: the same NPC under a new name, plus a place that shares a word with nothing.
  const second = mergeEntries(
    catalog,
    [
      { name: 'Lord Vey', kind: 'npc', aliases: ['the Baron'], summary: 'The Baron of Blackwater Keep; hunting the party.', links: [{ to: 'Blackwater Keep', relation: 'rules' }, { to: 'the amulet', relation: 'seeks' }] },
      { name: 'Carol', kind: 'character', aliases: [], summary: '', links: [] },
    ],
    3,
  );
  catalog = second.entities;
  assert.equal(second.added, 0);
  assert.equal(second.updated, 1);
  const baron = catalog.find((e) => e.name === 'The Baron');
  assert.deepEqual(baron.aliases, ['Baron', 'Lord Vey']);
  assert.equal(baron.summary, 'The Baron of Blackwater Keep; hunting the party.');
  assert.deepEqual(baron.links, [{ to: 'Blackwater Keep', relation: 'rules' }, { to: 'the amulet', relation: 'seeks' }]);
  assert.equal(catalog.find((e) => e.name === 'Carol').kind, 'player', 'someone who posts stays a player');

  // A person corrects the entry; later reading may add names but not rewrite it.
  const edited = catalog.map((e) => (e.name === 'The Baron' ? { ...e, name: 'Baron Aldric Vey', summary: 'Checked by the GM.', edited: true } : e));
  const third = mergeEntries(edited, [{ name: 'Baron Aldric Vey', kind: 'place', aliases: ['Old Ironface'], summary: 'Something else entirely.', links: [] }], 4);
  const kept = third.entities.find((e) => e.name === 'Baron Aldric Vey');
  const tagged = mergeEntries(third.entities, [{ name: 'Baron Aldric Vey', kind: 'npc', aliases: [], tags: ['noble', 'enemy'], summary: '', links: [] }, { name: 'Baron Aldric Vey', kind: 'npc', aliases: [], tags: ['Noble', 'vampire'], summary: '', links: [] }], 5);
  assert.deepEqual(tagged.entities.find((e) => e.name === 'Baron Aldric Vey').tags, ['noble', 'enemy', 'vampire'], 'tags accumulate without repeats, also on a corrected entry');
  assert.equal(tagged.entities.find((e) => e.name === 'Baron Aldric Vey').summary, 'Checked by the GM.', 'an empty summary keeps the existing one');
  assert.equal(kept.summary, 'Checked by the GM.');
  assert.equal(kept.kind, 'npc');
  assert.ok(kept.aliases.includes('Old Ironface'));

  // A place and a person sharing a name are not folded together through an alias.
  const split = mergeEntries([makeEntity({ name: 'Blackwater Keep', kind: 'place', aliases: ['Blackwater'] })], [{ name: 'Blackwater', kind: 'npc', aliases: [], summary: 'A ferryman.', links: [] }]);
  assert.equal(split.entities.length, 2);
});

test('mentions are found under every name, with plurals, possessives and small words in between', () => {
  const entries = entriesFrom(LOG);
  const index = buildIndex(entries[0].messages);
  const baron = makeEntity({ name: 'The Baron', kind: 'npc', aliases: ['Lord Vey'] });
  const order = makeEntity({ name: 'Order of the Silver Flame', kind: 'faction', aliases: [] });
  const keep = makeEntity({ name: 'Blackwater Keep', kind: 'place', aliases: [] });
  const carol = makeEntity({ name: 'Carol', kind: 'player', aliases: [] });
  const nobody = makeEntity({ name: 'Zanzibar the Unseen', kind: 'npc', aliases: [] });
  const mentions = computeMentions([baron, order, keep, carol, nobody], index);

  assert.equal(mentions.get(baron.id).count, 3, '"The Baron", "The Baron\'s" and "Lord Vey"');
  assert.equal(mentions.get(baron.id).first.author, 'Bob');
  assert.equal(mentions.get(baron.id).last.author, 'Alice');
  assert.equal(mentions.get(order.id).count, 2, 'case and small words do not matter');
  assert.equal(mentions.get(keep.id).count, 1);
  assert.equal(mentions.get(carol.id).count, 2, 'a player counts wherever they post');
  assert.deepEqual(mentions.get(nobody.id), { count: 0, first: null, last: null, sample: [] });
  assert.deepEqual(mentions.get(baron.id).sample.map((d) => d.author), ['Bob', 'Carol', 'Alice'], 'a few mentions spread over time are kept as samples');
});

test('the Archivist is given an index: the names, what each entry is in a line, and its connections', () => {
  const entries = entriesFrom(LOG);
  const index = buildIndex(entries[0].messages);
  const catalog = [
    makeEntity({ name: 'Blackwater Keep', kind: 'place' }),
    makeEntity({
      name: 'The Baron',
      kind: 'npc',
      aliases: ['Lord Vey'],
      tags: ['noble', 'enemy'],
      summary: 'Lord of the keep, hungry for the amulet. Has thrown the party out twice and keeps a griffon in the stables.',
      links: [{ to: 'Blackwater Keep', relation: 'rules' }],
    }),
    makeEntity({ name: 'Shade', kind: 'character', aliases: ['the Shadow'], tags: ['rogue', 'Enemy'], summary: 'A rogue.', links: [{ to: 'Carol', relation: 'played by' }] }),
    makeEntity({ name: 'Carol', kind: 'player' }),
  ];
  const mentions = computeMentions(catalog, index);
  const text = renderCatalog(catalog, mentions);
  assert.equal(
    text,
    [
      '### Players',
      '- Carol',
      '',
      '### Player characters',
      '- Shade (also: the Shadow): A rogue | played by Carol',
      '',
      '### Non-player characters',
      '- The Baron (also: Lord Vey): Lord of the keep, hungry for the amulet | rules Blackwater Keep',
      '',
      '### Places',
      '- Blackwater Keep',
      '',
      '### Index by tag',
      '- enemy: The Baron, Shade',
    ].join('\n'),
  );
  assert.ok(!/griffon|thrown/.test(text), 'the rest of a description is left out');
  assert.ok(!/\{|mentions?,|\d{4}-\d{2}-\d{2}/.test(text), 'and so are the tags on each entry, the mention counts and the dates');
  assert.deepEqual({ ...catalogIndex(catalog, mentions), text: null }, { text: null, described: 4, named: 0 });
  assert.equal(INDEX_CHARS, 18000, 'by default the lines get about 18,000 characters between them');

  // When the lines would not fit, the most mentioned keep theirs.
  const tight = catalogIndex(catalog, mentions, 100);
  assert.deepEqual([tight.described, tight.named], [1, 3]);
  assert.equal(
    tight.text,
    [
      '### Non-player characters',
      '- The Baron (also: Lord Vey): Lord of the keep, hungry for the amulet | rules Blackwater Keep',
      '',
      '### Also in the catalog (less mentioned; names only)',
      'Players: Carol',
      'Player characters: Shade (also: the Shadow)',
      'Places: Blackwater Keep',
      '',
      '### Index by tag',
      '- enemy: The Baron, Shade',
    ].join('\n'),
    'the rest are listed by kind, under every name they go by',
  );
  assert.equal(renderCatalog([], null), '');
});

test('what an entry is, in one line: the first sentence of its description', () => {
  const brief = (summary, tags) => inBrief({ summary, tags });
  assert.equal(brief('A rogue. Carries two daggers. Wanted in three cities.'), 'A rogue');
  assert.equal(brief('Rules the keep and wants the amulet.'), 'Rules the keep and wants the amulet');
  assert.equal(brief('No full stop at all'), 'No full stop at all');
  assert.equal(brief('  Spread over\n two lines.  Then more. '), 'Spread over two lines');
  assert.equal(brief('Is she alive? Nobody knows.'), 'Is she alive');
  // A full stop that does not end the sentence.
  assert.equal(brief('Assistant to Dr. Malen at St. Aurel. Lives above the shop.'), 'Assistant to Dr. Malen at St. Aurel');
  assert.equal(brief('J. R. Hale, mayor of Tarn. Elected twice.'), 'J. R. Hale, mayor of Tarn');
  assert.equal(brief('Worth 3.5 gold at most. Cheap.'), 'Worth 3.5 gold at most');
  assert.equal(brief('Known to the party as "the Smith." Works in Tarn.'), 'Known to the party as "the Smith"');
  assert.equal(brief('A scholar (retired). Lives alone.'), 'A scholar (retired)');
  // A long sentence is cut at a word.
  const long = brief('A wandering knight of the old northern order who has sworn seven separate oaths to seven separate lords, none of whom agree. More.');
  assert.equal(long, 'A wandering knight of the old northern order who has sworn seven separate oaths to seven separate…');
  assert.ok(long.length <= 101);
  assert.equal(inBrief({ summary: 'One two three four five six.' }, 12), 'One two…');
  assert.equal(inBrief({ summary: 'Unbreakablewordthatgoeson forever.' }, 10), 'Unbreakabl…');
  // Nothing written about it: its tags say what it is.
  assert.equal(brief('', ['smith', 'Tarn']), 'smith, Tarn');
  assert.equal(brief('', []), '');
  assert.equal(inBrief({}), '');
  assert.match(EXTRACTION_SYSTEM, /The first sentence says only what the thing is/, 'Claude is asked to write the first sentence for this use');
});

test("an entry's line connects it to at most six others, the most mentioned first, under their own names", () => {
  const others = ['Ada', 'Bram', 'Cole', 'Dara', 'Edda', 'Finn', 'Gil', 'Hob'].map((name) => makeEntity({ name, kind: 'npc', aliases: name === 'Ada' ? ['the Duchess'] : [] }));
  const hub = makeEntity({
    name: 'Tessa',
    kind: 'character',
    summary: 'A bard.',
    links: [
      { to: 'Hob', relation: 'owes' },
      { to: 'the Duchess', relation: 'serves' }, // another name for Ada
      { to: 'Ada', relation: 'spies on' },
      { to: 'ada', relation: 'Serves' }, // said already
      { to: 'Ada', relation: 'fears' }, // a third way: left out
      { to: 'Tessa', relation: 'is' }, // itself
      { to: 'Someone Unlisted', relation: 'seeks' },
      ...['Gil', 'Finn', 'Edda', 'Dara', 'Cole', 'Bram'].map((to) => ({ to, relation: 'knows' })),
    ],
  });
  const loner = makeEntity({ name: 'Wick', kind: 'npc', links: [{ to: 'Someone Unlisted', relation: 'seeks' }, { to: 'Tessa', relation: 'follows' }] });
  // Ada is mentioned most, Hob least.
  const mentions = new Map([[hub.id, { count: 90 }], [loner.id, { count: 1 }], ...others.map((e, i) => [e.id, { count: 40 - i }])]);
  const lines = renderCatalog([hub, loner, ...others], mentions).split('\n');
  assert.ok(lines.includes('- Tessa: A bard | serves, spies on Ada; knows Bram; knows Cole; knows Dara; knows Edda; knows Finn'), lines.join('\n'));
  assert.ok(lines.includes('- Wick | follows Tessa; seeks Someone Unlisted'), 'a name with no entry of its own is given as written, after the ones that have');
  assert.ok(lines.includes('- Ada (also: the Duchess)'));
  assert.equal(lines.indexOf('- Hob'), lines.indexOf('- Ada (also: the Duchess)') + 7, 'entries of a kind stay in order of mentions');
});

test('the request to Claude carries the catalog so far and the next portion', () => {
  const entries = entriesFrom(LOG);
  const [chunk] = chunkArchive(entries);
  const prompt = buildExtractionPrompt({ entities: [makeEntity({ name: 'The Baron', kind: 'npc', aliases: ['Baron'], summary: 'x', edited: true })], chunk, part: 1, total: 1 });
  assert.ok(prompt.includes('{"name":"The Baron","kind":"npc","aliases":["Baron"],"summary":"x","confirmed":true}'));
  const sparse = buildExtractionPrompt({ entities: [makeEntity({ name: 'Old Mab', kind: 'npc', tags: ['hermit'], summary: 'A hermit far away.' })], chunk, part: 1, total: 1 });
  assert.ok(sparse.includes('{"name":"Old Mab","kind":"npc"}'), 'an entry this portion does not mention is listed by name only');
  assert.ok(prompt.includes('Portion 1 of 1 of the logs:'));
  assert.ok(prompt.includes('19:42 Bob: The Baron greets us coldly'));
  assert.ok(buildExtractionPrompt({ entities: [], chunk, part: 1, total: 2 }).includes('Catalog so far (one entry per line):\n(empty)'));
});

const GAPPY_LOG = [
  ['2024-04-02T19:00:00.000Z', 'Dana', 'Session 3. The party meets Annie Drakulya in the Hall of Mirrors.'],
  ['2024-04-02T19:05:00.000Z', 'Priya', 'Kess asks Annie about the missing villagers. We wait. Then Annie laughs.'],
  ['2024-04-02T19:10:00.000Z', 'Dana', 'She says the Bugbear Queen took them. HP check for everyone.'],
  ['2024-04-02T19:12:00.000Z', 'Tom', 'does anyone trust annie? I do not think annie is honest. I ask Helen instead.'],
  ['2024-04-02T19:15:00.000Z', 'Dana', 'Rikka opens the door. Then you see the Hall of Mirrors is empty.'],
  ['2024-04-09T19:00:00.000Z', 'Dana', 'Session 4. Rikka leads you out. Helen stays behind with Annie.'],
  ['2024-04-09T19:05:00.000Z', 'Priya', 'We follow. I think the Bugbear Queen is watching, and so does Helen.'],
  ['2024-04-09T19:10:00.000Z', 'Dana', 'Rikka stops. "The queen knows," says Annie Drakulya.'],
  ['2024-04-16T19:00:00.000Z', 'Dana', 'Session 5. Rikka is gone. The Hall of Mirrors is dark; the Bugbear Queen waits.'],
  ['2024-04-16T19:05:00.000Z', 'Tom', 'Then we go in. We ask Annie to stay. The queen can wait.'],
  ['2024-04-16T19:06:00.000Z', 'Dana', 'Rikka would have warned you.'],
];

test('names the logs keep using but the catalog lacks are found without asking Claude', () => {
  const entries = entriesFrom(GAPPY_LOG);
  const catalog = [makeEntity({ name: 'Annie Drakulya', kind: 'npc' }), makeEntity({ name: 'Dana', kind: 'player' }), makeEntity({ name: 'Kess', kind: 'character' })];
  const missing = findMissingNames(entries, catalog);
  const names = missing.map((c) => c.name);

  assert.deepEqual(names.slice(0, 2), ['Rikka', 'Annie'], 'most used first (Rikka in five messages, a bare "Annie" in three)');
  assert.ok(names.includes('Bugbear Queen') && names.includes('Hall of Mirrors') && names.includes('Helen'));
  const annie = missing.find((c) => c.name === 'Annie');
  assert.equal(annie.hint, 'Annie Drakulya', 'a short form of an existing entry is flagged as such');
  assert.ok(annie.count === 3 && annie.samples.length === 3 && missing.find((c) => c.name === 'Rikka').samples.length === 4 && /^\[#session-logs 2024-04-02\] Priya: Kess asks Annie/.test(annie.samples[0]), 'each comes with a count and sample messages');
  assert.ok(missing.find((c) => c.name === 'Rikka').count >= 4, 'a name that only ever opens sentences is still found');

  for (const notAName of ['Then', 'We', 'She', 'Session', 'HP', 'Queen', 'The', 'Kess', 'Dana', 'Annie Drakulya']) {
    assert.ok(!names.includes(notAName), `${notAName} is not proposed`);
  }
  assert.ok(!findMissingNames(entries, catalog, { dismissed: ['rikka', 'Hall of Mirrors'] }).some((c) => c.name === 'Rikka' || c.name === 'Hall of Mirrors'), 'names already reviewed and left out are not proposed again');
  assert.deepEqual(findMissingNames(entries, [...catalog, makeEntity({ name: 'Rikka', kind: 'npc' }), makeEntity({ name: 'Helen', kind: 'npc', aliases: ['Annie', 'Bugbear Queen', 'Hall of Mirrors'] })]), [], 'nothing is proposed once every name is covered');
});

test('the review request lists missing names and untagged entries with sample messages', () => {
  const entries = entriesFrom(GAPPY_LOG);
  const annie = makeEntity({ name: 'Annie Drakulya', kind: 'npc', aliases: ['Annie'], summary: 'Hostess of the Hall of Mirrors.' });
  const tagged = makeEntity({ name: 'Kess', kind: 'character', tags: ['rogue'] });
  const player = makeEntity({ name: 'Dana', kind: 'player' });
  const declined = { ...makeEntity({ name: 'Old Mab', kind: 'npc' }), tagsChecked: true };
  const catalog = [annie, tagged, player, declined];
  const index = buildIndex(entries[0].messages);

  const untagged = findUntagged(catalog, computeMentions(catalog, index), () => '#session-logs');
  assert.deepEqual(untagged.map((u) => u.entity.name), ['Annie Drakulya'], 'players, tagged entries and ones already checked are skipped');
  assert.equal(untagged[0].samples.length, 4, 'up to four mentions, spread from first to last');

  const missing = findMissingNames(entries, catalog).filter((c) => c.name === 'Rikka');
  const prompt = buildReviewPrompt({ entities: catalog, missing, untagged });
  assert.ok(prompt.includes('{"name":"Annie Drakulya","kind":"npc","aliases":["Annie"]}'), 'the catalog is listed by name only');
  assert.match(prompt, /1\. Rikka \(\d+ messages\)\n   \[#session-logs 2024-04-02\] Dana: Rikka opens the door\./);
  assert.match(prompt, /1\. Annie Drakulya \(npc\): Hostess of the Hall of Mirrors\.\n   \[#session-logs 2024-04-02\] Dana: Session 3\./);
  assert.ok(!buildReviewPrompt({ entities: catalog, missing, untagged: [] }).includes('have no tags yet'));
});

test('connections are counted in both directions, once per pair', () => {
  const baron = makeEntity({ name: 'The Baron', kind: 'npc', aliases: ['Lord Vey'], links: [{ relation: 'rules', to: 'Blackwater Keep' }, { relation: 'hunts', to: 'Shade' }, { relation: 'fears', to: 'The Lich' }] });
  const keep = makeEntity({ name: 'Blackwater Keep', kind: 'place', links: [{ relation: 'ruled by', to: 'lord vey' }] });
  const shade = makeEntity({ name: 'Shade', kind: 'character', links: [{ relation: 'is', to: 'Shade' }] });
  const hermit = makeEntity({ name: 'The Hermit', kind: 'npc' });
  const counts = countConnections([baron, keep, shade, hermit]);
  // The Baron: the keep, Shade, and a name that has no entry. The keep points back under an alias: still one pair.
  assert.deepEqual([counts.get(baron.id), counts.get(keep.id), counts.get(shade.id), counts.get(hermit.id)], [3, 1, 1, 0]);
});

test('entries can be ordered by name, mentions, dates, connections and when they were added', () => {
  const index = buildIndex(entriesFrom(LOG)[0].messages);
  const baron = makeEntity({ name: 'The Baron', kind: 'npc', aliases: ['Lord Vey'], links: [{ relation: 'rules', to: 'Blackwater Keep' }] }, 3000);
  const keep = makeEntity({ name: 'Blackwater Keep', kind: 'place' }, 1000);
  const order = makeEntity({ name: 'Order of the Silver Flame', kind: 'faction' }, 2000);
  const amulet = makeEntity({ name: 'an Amulet', kind: 'item', links: [{ relation: 'wanted by', to: 'The Baron' }, { relation: 'hidden by', to: 'Shade' }] }, 4000);
  const ghost = makeEntity({ name: 'Zed the Unseen', kind: 'npc' }, 5000);
  const all = [ghost, order, baron, amulet, keep];
  const mentions = computeMentions(all, index);
  const connections = countConnections(all);
  const names = (opts) => sortEntities(all, { mentions, connections, ...opts }).map((e) => e.name);

  // Mention counts here: Baron 3 (two by name, one as Lord Vey), amulet 2, order 2, keep 1, Zed 0.
  assert.deepEqual(names({ by: 'mentions' }), ['The Baron', 'an Amulet', 'Order of the Silver Flame', 'Blackwater Keep', 'Zed the Unseen']);
  assert.deepEqual(names({ by: 'mentions', reverse: true }), ['Zed the Unseen', 'Blackwater Keep', 'an Amulet', 'Order of the Silver Flame', 'The Baron']);

  // By name, a leading "The" or "an" is not what an entry is filed under.
  assert.deepEqual(names({ by: 'name' }), ['an Amulet', 'The Baron', 'Blackwater Keep', 'Order of the Silver Flame', 'Zed the Unseen']);
  assert.deepEqual(names({ by: 'name', reverse: true }), ['Zed the Unseen', 'Order of the Silver Flame', 'Blackwater Keep', 'The Baron', 'an Amulet']);

  // By date, an entry that is never mentioned has no date and comes last either way.
  assert.deepEqual(names({ by: 'recent' }), ['Order of the Silver Flame', 'The Baron', 'an Amulet', 'Blackwater Keep', 'Zed the Unseen']);
  assert.deepEqual(names({ by: 'recent', reverse: true }), ['Blackwater Keep', 'an Amulet', 'The Baron', 'Order of the Silver Flame', 'Zed the Unseen']);
  // The amulet and the Baron first appear in the same message; the name settles it.
  assert.deepEqual(names({ by: 'first' }), ['Blackwater Keep', 'an Amulet', 'The Baron', 'Order of the Silver Flame', 'Zed the Unseen']);

  assert.deepEqual(names({ by: 'links' }), ['an Amulet', 'The Baron', 'Blackwater Keep', 'Order of the Silver Flame', 'Zed the Unseen']);
  assert.deepEqual(names({ by: 'added' }), ['Zed the Unseen', 'an Amulet', 'The Baron', 'Order of the Silver Flame', 'Blackwater Keep']);
  assert.deepEqual(names({ by: 'added', reverse: true }), ['Blackwater Keep', 'Order of the Silver Flame', 'The Baron', 'an Amulet', 'Zed the Unseen']);

  // An order that isn't known falls back to the name; nothing is lost or changed in place.
  assert.deepEqual(names({ by: 'nonsense' }), names({ by: 'name' }));
  assert.deepEqual(all.map((e) => e.name), ['Zed the Unseen', 'Order of the Silver Flame', 'The Baron', 'an Amulet', 'Blackwater Keep']);
  assert.ok(SORTS.every((s) => s.directions.length === 2) && SORTS[0].id === 'mentions');
});

