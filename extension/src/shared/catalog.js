// The campaign catalog: who and what exists in a campaign, the different names
// each thing goes by, what kind of thing it is, and how they connect.
//
// Claude builds it by reading the archive in portions (see EXTRACTION_SYSTEM).
// A local check then looks for names that keep coming up in the logs but are
// not in the catalog, so a recurring figure can't be silently missed. People
// can correct entries, and the Archivist is handed a compact index of it with
// every question (see catalogIndex).
//
// Everything in this file is plain logic with no browser or network use.

import { messagePlainText } from './messages.js';
import { tokenize } from './search.js';
import { channelHeader, dayHeader, dayKey, renderMessage } from './transcript.js';

export const KINDS = [
  { id: 'player', label: 'Players', one: 'Player' },
  { id: 'character', label: 'Player characters', one: 'Player character' },
  { id: 'npc', label: 'Non-player characters', one: 'NPC' },
  { id: 'place', label: 'Places', one: 'Place' },
  { id: 'faction', label: 'Factions and groups', one: 'Faction' },
  { id: 'item', label: 'Items', one: 'Item' },
  { id: 'thread', label: 'Plot threads', one: 'Plot thread' },
  { id: 'other', label: 'Other', one: 'Other' },
];
const KIND_IDS = new Set(KINDS.map((k) => k.id));

// How much of the logs Claude reads per request (about 20k tokens). Smaller
// portions are read more thoroughly: in one very long portion, minor but
// recurring figures tend to get left out.
export const CHUNK_CHARS = 60000;
const MAX_ALIASES = 16;
const MAX_LINKS = 16;
const MAX_TAGS = 8;

function clean(text, max) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Names compare without case, punctuation or a leading article: "The Baron" = "baron". */
export function normalizeName(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^(the|a|an) /, '');
}

/** Tags of an entry (catalogs saved before tags existed have none). */
export function tagsOf(entity) {
  return Array.isArray(entity.tags) ? entity.tags : [];
}

// Labels that only repeat what kind of entry it is add nothing to search by.
const EMPTY_TAGS = new Set(['player', 'character', 'player character', 'player-character', 'pc', 'npc', 'non-player character', 'place', 'location', 'faction', 'group', 'item', 'thread', 'plot thread', 'quest', 'other']);

function cleanTags(list) {
  const seen = new Set();
  const tags = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const tag = clean(raw, 40);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key) || EMPTY_TAGS.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags.slice(0, MAX_TAGS);
}

export function makeEntity(fields, now = Date.now()) {
  return {
    id: fields.id || globalThis.crypto.randomUUID(),
    name: clean(fields.name, 120),
    kind: KIND_IDS.has(fields.kind) ? fields.kind : 'other',
    aliases: [...(fields.aliases || [])],
    tags: cleanTags(fields.tags),
    summary: clean(fields.summary, 600),
    links: [...(fields.links || [])],
    source: fields.source || 'auto', // auto (from the logs) | seed (a Discord author) | manual (typed in)
    edited: !!fields.edited, // corrected by a person: later reading won't overwrite it
    createdAt: fields.createdAt || now,
    updatedAt: now,
  };
}

/** The people who post in the archived channels, as starting "player" entries. Costs nothing. */
export function seedPlayers(entries, now = Date.now()) {
  const counts = new Map();
  for (const entry of entries) {
    for (const m of entry.messages) {
      if (m.bot || !m.author) continue;
      counts.set(m.author, (counts.get(m.author) || 0) + 1);
    }
  }
  return [...counts]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => makeEntity({ name, kind: 'player', source: 'seed' }, now));
}

/**
 * Split the not-yet-read part of an archive into portions for Claude.
 * @param {Array<object>} entries   archive entries [{ channel, label, messages }]
 * @param {object} [opts]
 * @param {object} [opts.after]     { channelId: last message key already read }
 * @param {number} [opts.maxChars]
 * @param {object} [opts.renderContext]
 * @returns {Array<{ text: string, messages: number, through: object }>} `through` is the
 *          reading position once that portion is done (for every channel so far)
 */
export function chunkArchive(entries, { after = {}, maxChars = CHUNK_CHARS, renderContext } = {}) {
  const chunks = [];
  const through = { ...after };
  let lines = [];
  let size = 0;
  let count = 0;
  const flush = () => {
    if (count) chunks.push({ text: lines.join('\n'), messages: count, through: { ...through } });
    lines = [];
    size = 0;
    count = 0;
  };

  for (const entry of entries) {
    const start = after[entry.channel.id] || '';
    let needHeader = true;
    let lastDay = null;
    for (const m of entry.messages) {
      if (start && m.key <= start) continue;
      const line = renderMessage(m, renderContext).slice(0, maxChars);
      const day = dayKey(m.ts);
      let lead = [];
      if (needHeader) lead.push(channelHeader(entry.label, entry.channel));
      if (needHeader || day !== lastDay) lead.push(dayHeader(m.ts));
      let cost = line.length + 1 + lead.reduce((sum, l) => sum + l.length + 1, 0);
      if (count && size + cost > maxChars) {
        flush();
        // A new portion starts with its own headings so it reads on its own.
        lead = [channelHeader(entry.label, entry.channel), dayHeader(m.ts)];
        cost = line.length + 1 + lead.reduce((sum, l) => sum + l.length + 1, 0);
      }
      lines.push(...lead, line);
      size += cost;
      count++;
      needHeader = false;
      lastDay = day;
      through[entry.channel.id] = m.key;
    }
  }
  flush();
  return chunks;
}

/** How many archived messages the catalog has not read yet. */
export function unreadCount(entries, through = {}) {
  let n = 0;
  for (const entry of entries) {
    const start = through[entry.channel.id];
    if (!start) n += entry.messages.length;
    else for (let i = entry.messages.length - 1; i >= 0 && entry.messages[i].key > start; i--) n++;
  }
  return n;
}

export const EXTRACTION_SYSTEM = `You are building a reference catalog for a tabletop role-playing campaign from the group's Discord logs. The catalog is handed to an assistant, the Archivist, that answers the group's questions. It tells the Archivist who and what exists in the campaign, the different names each thing goes by, what kind of thing it is, and how things connect. The Archivist leans on it to recognise who someone means from a loose description ("that vampire queen lady"), to search the logs under the right names, and to notice relationships.

Usually you are given the catalog so far (possibly empty) and the next portion of the logs, in chronological order, and you work out which entries that portion adds or changes. Sometimes you are instead given a list of names or entries to review; the same entry format applies.

What belongs in the catalog:
- player: a real person in the group. The people who post are already listed; add to their entries rather than creating new ones.
- character: a player character.
- npc: a non-player character or creature.
- place, faction (any organisation, family, line or group), item (notable ones), thread (an ongoing quest, mystery or unresolved plot line).
- other: anything worth tracking that fits none of these.

Be thorough about named figures. Every named person or creature that speaks, acts or is talked about gets an entry, even when all you can say is one line; a recurring figure missing from the catalog is a much worse fault than a minor one being included. Leave out only the truly incidental (a nameless guard, an ordinary shop) and bots such as dice rollers.

For each entry:
- name: the fullest proper name the logs use for it.
- kind: one of player, character, npc, place, faction, item, thread, other.
- aliases: every other name, title, nickname, short form or spelling the logs use for the same thing, written exactly as in the logs. These are used for text search, so real variants matter and invented ones hurt. If the logs mostly use a first name or a title, that belongs here.
- tags: two to six short labels someone might use to describe or look for this entry without remembering its name. Cover what it is (vampire, bugbear, blacksmith, tavern), its role or title (queen, guard captain), the group, family or line it belongs to, where it is found, and its standing with the party (ally, enemy, dead, missing). Lowercase unless a proper name. Do not repeat the kind as a tag (no "npc", "character", "location").
- summary: one to three short sentences of what the logs establish. Facts only, no speculation. The first sentence says only what the thing is, in a dozen words or fewer and without repeating its name, for example "Half-elf ranger and the party's scout." or "Tavern in the harbour district, run by Mira." The Archivist is shown that sentence alone, as a line in an index, so it has to make sense by itself; the sentences after it are for people browsing the catalog. When a portion changes the picture (a death, a betrayal, a discovery), rewrite the summary to reflect where things now stand.
- links: connections to other entries, as {"to": "<the other entry's name>", "relation": "<short phrase>"}, for example "played by", "member of", "rules", "owns", "enemy of", "located in", "seeks". Read the relation from this entry to the other one. Link members to their faction or family.

Working out which player plays which character matters most of all: link each character to its player with the relation "played by", and say who the game master is in that player's summary if the logs show it.

When something is the same thing as an existing entry under another name, reuse the existing entry's exact name and add the new name as an alias; do not create a duplicate. Entries marked "confirmed": true were checked by a person: keep their name and kind as they are. In the catalog so far, entries shown without a summary are ones the portion does not appear to mention; they are listed so you can link to them and avoid duplicates.

Reply with JSON only, in this shape, containing just the entries that are new or changed (give a changed entry in full):
{"entries": [{"name": "...", "kind": "...", "aliases": ["..."], "tags": ["..."], "summary": "...", "links": [{"to": "...", "relation": "..."}]}]}
If there is nothing to add or change, reply {"entries": []}.`;

/**
 * The existing catalog, compactly, for a request. Entries the portion seems to
 * mention are given in full; the rest by name only, to keep requests small.
 */
function existingForPrompt(entities, portionText) {
  if (!entities.length) return '(empty)';
  const haystack = portionText ? portionText.toLowerCase() : '';
  return entities
    .map((e) => {
      const row = { name: e.name, kind: e.kind };
      if (e.aliases.length) row.aliases = e.aliases;
      const mentioned =
        haystack &&
        [e.name, ...e.aliases].some((n) => {
          const key = n.toLowerCase().replace(/^(the|a|an) /, '');
          return key.length >= 3 && haystack.includes(key);
        });
      if (mentioned) {
        if (e.summary) row.summary = e.summary;
        if (tagsOf(e).length) row.tags = tagsOf(e);
      }
      if (e.edited) row.confirmed = true;
      return JSON.stringify(row);
    })
    .join('\n');
}

export function buildExtractionPrompt({ entities, chunk, part, total }) {
  return `Catalog so far (one entry per line):\n${existingForPrompt(entities, chunk.text)}\n\nPortion ${part} of ${total} of the logs:\n\n${chunk.text}\n\nReply with the JSON now.`;
}

/**
 * The request for a review pass: names the logs keep using that the catalog
 * lacks, and entries that have no tags yet.
 * @param {object} opts
 * @param {Array<object>} opts.entities
 * @param {Array<{ name: string, count: number, hint?: string, samples: string[] }>} opts.missing
 * @param {Array<{ entity: object, samples: string[] }>} opts.untagged
 */
export function buildReviewPrompt({ entities, missing = [], untagged = [] }) {
  const parts = [`Catalog so far (one entry per line):\n${existingForPrompt(entities, '')}`];
  if (missing.length) {
    parts.push(
      `These names come up repeatedly in the logs but are not in the catalog. Each is followed by how many messages use it and a few of those messages. For each name, do one of three things:
- If it is a person, creature, place, group, item or plot thread, add an entry for it from what the sample messages show. A one-line summary is fine.
- If it is another name for something already in the catalog, return that entry (its exact name and kind) with this name added to its aliases, and leave its summary empty so the existing one is kept.
- If it is none of those (an ordinary word, a game or rules term, a real-world reference), leave it out.

${missing
  .map((c, i) => `${i + 1}. ${c.name} (${c.count} message${c.count === 1 ? '' : 's'})${c.hint ? ` - possibly short for ${c.hint}` : ''}\n${c.samples.map((s) => `   ${s}`).join('\n')}`)
  .join('\n\n')}`,
    );
  }
  if (untagged.length) {
    parts.push(
      `These catalog entries have no tags yet. Return each one (its exact name and kind) with tags added, based on its summary and the sample messages. Where an entry already has a summary, leave the summary empty in your reply so the existing one is kept; where it has none, write a one-line summary from the samples.

${untagged
  .map(({ entity, samples }, i) => `${i + 1}. ${entity.name} (${entity.kind})${entity.summary ? `: ${entity.summary}` : ''}\n${samples.map((s) => `   ${s}`).join('\n')}`)
  .join('\n\n')}`,
    );
  }
  parts.push('Reply with the JSON now.');
  return parts.join('\n\n');
}

/**
 * Read Claude's reply. Tolerates code fences and stray prose around the JSON,
 * and drops entries that don't have the expected shape.
 * @returns {Array<object>} sanitized entries
 * @throws if no JSON object with an "entries" list can be found
 */
export function parseExtraction(text) {
  let body = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(body);
  if (fenced) body = fenced[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('The reply contained no catalog data.');
  let data;
  try {
    data = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error('The reply was not readable catalog data.');
  }
  if (!data || !Array.isArray(data.entries)) throw new Error('The reply was missing its list of entries.');

  const entries = [];
  for (const raw of data.entries) {
    if (!raw || typeof raw !== 'object') continue;
    const name = clean(raw.name, 120);
    if (!name) continue;
    const seen = new Set([normalizeName(name)]);
    const aliases = [];
    for (const alias of Array.isArray(raw.aliases) ? raw.aliases : []) {
      const value = clean(alias, 80);
      const key = normalizeName(value);
      if (!value || !key || seen.has(key)) continue;
      seen.add(key);
      aliases.push(value);
    }
    const links = [];
    for (const link of Array.isArray(raw.links) ? raw.links : []) {
      const to = clean(link?.to, 120);
      const relation = clean(link?.relation, 60);
      if (to && relation && normalizeName(to) !== normalizeName(name)) links.push({ to, relation });
    }
    entries.push({
      name,
      kind: KIND_IDS.has(raw.kind) ? raw.kind : 'other',
      aliases: aliases.slice(0, MAX_ALIASES),
      tags: cleanTags(raw.tags),
      summary: clean(raw.summary, 600),
      links: links.slice(0, MAX_LINKS),
    });
  }
  return entries;
}

/**
 * Fold new or changed entries into the catalog.
 * Entries a person edited keep their name, kind and summary; only new aliases,
 * tags and links are added to them. Seeded players keep their kind.
 * @returns {{ entities: Array<object>, added: number, updated: number }}
 */
export function mergeEntries(entities, incoming, now = Date.now()) {
  const list = entities.map((e) => ({ ...e, aliases: [...e.aliases], tags: [...tagsOf(e)], links: e.links.map((l) => ({ ...l })) }));
  const byName = new Map();
  const byAlias = new Map();
  const register = (entity) => {
    byName.set(normalizeName(entity.name), entity);
    for (const alias of entity.aliases) {
      const key = normalizeName(alias);
      if (key && !byAlias.has(key)) byAlias.set(key, entity);
    }
  };
  list.forEach(register);

  let added = 0;
  let updated = 0;
  for (const item of incoming) {
    const key = normalizeName(item.name);
    if (!key) continue;
    let target = byName.get(key) || null;
    if (!target) {
      // Same thing under another name? Only when the kinds agree, so a place and
      // a person that happen to share a word are not folded together.
      const candidates = [byAlias.get(key), ...item.aliases.map((a) => byName.get(normalizeName(a)) || byAlias.get(normalizeName(a)))].filter(Boolean);
      target = candidates.find((c) => c.kind === item.kind || c.kind === 'other' || item.kind === 'other') || null;
    }
    if (!target) {
      const entity = makeEntity({ ...item, source: item.source || 'auto' }, now);
      list.push(entity);
      register(entity);
      added++;
      continue;
    }

    const before = JSON.stringify([target.kind, target.aliases, target.tags, target.summary, target.links]);
    const names = new Map(target.aliases.map((a) => [normalizeName(a), a]));
    const targetKey = normalizeName(target.name);
    for (const alias of [...(key !== targetKey ? [item.name] : []), ...item.aliases]) {
      const aliasKey = normalizeName(alias);
      if (aliasKey && aliasKey !== targetKey && !names.has(aliasKey)) names.set(aliasKey, alias);
    }
    target.aliases = [...names.values()].slice(0, MAX_ALIASES);
    target.tags = cleanTags([...target.tags, ...(item.tags || [])]);

    const locked = target.edited;
    if (!locked && item.summary) target.summary = item.summary;
    if (!locked && target.source !== 'seed' && item.kind !== 'other') target.kind = item.kind;

    const links = new Map(target.links.map((l) => [`${normalizeName(l.to)}|${l.relation.toLowerCase()}`, l]));
    for (const link of item.links || []) {
      const linkKey = `${normalizeName(link.to)}|${link.relation.toLowerCase()}`;
      if (!links.has(linkKey)) links.set(linkKey, { to: link.to, relation: link.relation });
    }
    target.links = [...links.values()].slice(0, MAX_LINKS);

    if (JSON.stringify([target.kind, target.aliases, target.tags, target.summary, target.links]) !== before) {
      target.updatedAt = now;
      updated++;
      register(target);
    }
  }
  return { entities: list, added, updated };
}

/** Up to `max` items spread evenly from the first to the last. */
function spread(list, max) {
  if (list.length <= max) return list;
  const picked = [];
  for (let i = 0; i < max; i++) picked.push(list[Math.round((i * (list.length - 1)) / (max - 1))]);
  return [...new Set(picked)];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SMALL_WORDS = new Set(['the', 'a', 'an', 'of']);
const BETWEEN_WORDS = '[^\\p{L}\\p{N}]+(?:(?:the|a|an|of)[^\\p{L}\\p{N}]+)*';

/**
 * Where each entry shows up in the archive, worked out locally from its names.
 * Uses the search index, so it only looks at messages that contain one of the
 * name's words.
 * @param {Array<object>} entities
 * @param {object} index  from buildIndex() in search.js
 * @returns {Map<string, { count: number, first: object|null, last: object|null, sample: object[] }>} by entity id;
 *          `sample` is up to four mentions spread from first to last
 */
export function computeMentions(entities, index) {
  const result = new Map();
  for (const entity of entities) {
    const hits = new Set();
    for (const name of [entity.name, ...entity.aliases]) {
      const words = (name.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => !SMALL_WORDS.has(w));
      if (!words.length) continue;
      // Start from the rarest word of the name, then check the whole name is there.
      let rarest = null;
      for (const word of words) {
        const posting = index.postings.get(tokenize(word)[0]);
        if (!posting) {
          rarest = null;
          break;
        }
        if (!rarest || posting.docs.length < rarest.docs.length) rarest = posting;
      }
      if (!rarest) continue;
      if (words.length === 1) {
        for (const doc of rarest.docs) hits.add(doc);
        continue;
      }
      // The words in order, allowing a plural or possessive ending and small words in between.
      const phrase = new RegExp(`(?<![\\p{L}\\p{N}])${words.map((w) => `${escapeRegExp(w)}(?:['’]?s)?`).join(BETWEEN_WORDS)}(?![\\p{L}\\p{N}])`, 'u');
      for (const doc of rarest.docs) if (phrase.test(index.texts[doc])) hits.add(doc);
    }
    if (entity.kind === 'player') {
      // A player is "mentioned" wherever they post.
      for (let i = 0; i < index.docs.length; i++) if (index.docs[i].author === entity.name) hits.add(i);
    }
    const found = [...hits].map((i) => index.docs[i]).sort((a, b) => a.ts - b.ts);
    result.set(entity.id, { count: found.length, first: found[0] || null, last: found[found.length - 1] || null, sample: spread(found, 4) });
  }
  return result;
}

// ---- Order ------------------------------------------------------------------------

/**
 * The ways a category's entries can be ordered. `directions` describes the
 * usual order and the reversed one, in words a person can read.
 */
export const SORTS = [
  { id: 'mentions', label: 'Mentions', directions: ['Most first', 'Fewest first'] },
  { id: 'name', label: 'Name', directions: ['A to Z', 'Z to A'] },
  { id: 'recent', label: 'Latest mention', directions: ['Newest first', 'Oldest first'] },
  { id: 'first', label: 'First mention', directions: ['Earliest first', 'Latest first'] },
  { id: 'links', label: 'Connections', directions: ['Most first', 'Fewest first'] },
  { id: 'added', label: 'Date added', directions: ['Newest first', 'Oldest first'] },
];

// What each order compares, and whether its usual direction is largest first.
// A value of null means "nothing to go on" (for instance, never mentioned).
const SORT_RULES = {
  mentions: { largestFirst: true, value: (e, ctx) => ctx.mentions?.get(e.id)?.count ?? 0 },
  recent: { largestFirst: true, value: (e, ctx) => ctx.mentions?.get(e.id)?.last?.ts ?? null },
  first: { largestFirst: false, value: (e, ctx) => ctx.mentions?.get(e.id)?.first?.ts ?? null },
  links: { largestFirst: true, value: (e, ctx) => ctx.connections?.get(e.id) ?? 0 },
  added: { largestFirst: true, value: (e) => e.createdAt || null },
};

const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * How many other entries each entry is connected to, counting connections in
 * both directions (who it points at, and who points at it). A pair that point
 * at each other count once. Connections to names with no entry count too.
 *
 * @returns {Map<string, number>} entity id -> number of connections
 */
export function countConnections(entities) {
  const idByName = new Map();
  for (const entity of entities) {
    for (const name of [entity.name, ...entity.aliases]) {
      const key = normalizeName(name);
      if (key && !idByName.has(key)) idByName.set(key, entity.id);
    }
  }
  const connected = new Map(entities.map((e) => [e.id, new Set()]));
  for (const entity of entities) {
    for (const link of entity.links) {
      const key = normalizeName(link.to);
      if (!key) continue;
      const target = idByName.get(key);
      if (target === entity.id) continue;
      connected.get(entity.id).add(target || `name:${key}`);
      if (target) connected.get(target).add(entity.id);
    }
  }
  return new Map([...connected].map(([id, set]) => [id, set.size]));
}

/**
 * Entries in the chosen order (a new array). Names sort without a leading
 * "The", and are what ties fall back to. Entries an order has nothing to go on
 * for, such as one that is never mentioned when ordering by date, come last in
 * either direction.
 *
 * @param {Array<object>} entities
 * @param {object} [opts]
 * @param {string} [opts.by]           an id from SORTS
 * @param {boolean} [opts.reverse]
 * @param {Map|null} [opts.mentions]    computeMentions()' result
 * @param {Map|null} [opts.connections] countConnections()' result
 */
export function sortEntities(entities, { by = 'mentions', reverse = false, mentions = null, connections = null } = {}) {
  const keys = new Map(entities.map((e) => [e.id, normalizeName(e.name)]));
  const byName = (a, b) => nameOrder.compare(keys.get(a.id), keys.get(b.id)) || nameOrder.compare(a.name, b.name);
  const rule = SORT_RULES[by];
  if (!rule) {
    const sorted = [...entities].sort(byName);
    return reverse ? sorted.reverse() : sorted;
  }
  const ctx = { mentions, connections };
  const values = new Map(entities.map((e) => [e.id, rule.value(e, ctx)]));
  const sign = rule.largestFirst !== !!reverse ? -1 : 1;
  return [...entities].sort((a, b) => {
    const x = values.get(a.id);
    const y = values.get(b.id);
    if (x === null || y === null) return x === y ? byName(a, b) : x === null ? 1 : -1;
    return sign * (x - y) || byName(a, b);
  });
}

// ---- Names the catalog missed ---------------------------------------------------

// Capitalised words that are not names in chat logs. Deliberately short: the
// real filter is whether a word is also commonly written in lowercase.
const NOT_NAMES = new Set(
  'i ok okay yes no yeah nope lol session sessions chapter discord dm gm npc npcs pc pcs monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december mr mrs ms dr sir lord lady king queen prince princess captain god gods'.split(
    ' ',
  ),
);
const NAME_JOINERS = new Set(['of', 'the', 'de', 'del', 'la', 'le', 'von', 'van', 'al', 'el', 'da', 'di', 'du']);
const WORD = /[\p{L}][\p{L}\p{N}'’-]*/gu;

function isCapitalised(word) {
  const first = word[0];
  if (first === first.toLowerCase()) return false;
  // Words in all capitals are shouting or abbreviations (HP, AC), not names.
  return word.length === 1 || word !== word.toUpperCase();
}

function sampleLine(label, message, max = 220) {
  const text = messagePlainText(message).replace(/\s+/g, ' ').trim();
  return `[${label} ${dayKey(message.ts)}] ${message.author}: ${text.length > max ? `${text.slice(0, max)}...` : text}`;
}


/**
 * Names that keep coming up in the logs but that no catalog entry covers.
 *
 * Works on capitalisation alone, with no model: a word (or run of words) that
 * is written with a capital in the middle of sentences, and is not also common
 * in lowercase, is treated as a name. It will propose some things that are not
 * worth an entry; Claude sorts those out in the review pass.
 *
 * @param {Array<object>} entries   archive entries [{ channel, label, messages }]
 * @param {Array<object>} entities  the catalog
 * @param {object} [opts]
 * @param {Iterable<string>} [opts.dismissed] normalized names already reviewed and left out
 * @param {number} [opts.minCount=3]          messages a name must appear in
 * @param {number} [opts.limit=120]
 * @returns {Array<{ name: string, count: number, hint?: string, samples: string[] }>} most used first
 */
export function findMissingNames(entries, entities, { dismissed = [], minCount = 3, limit = 120 } = {}) {
  const lower = new Map(); // word -> times written in lowercase
  const singles = new Map(); // word -> { mid, start, display, found: [[label, message]] }
  const phrases = new Map(); // normalized phrase -> { count, display, found }
  const startRuns = []; // multi-word runs that began a sentence: [words, label, message]

  const note = (map, key, display, where, label, message) => {
    let item = map.get(key);
    if (!item) map.set(key, (item = { mid: 0, start: 0, count: 0, display, found: [] }));
    item[where]++;
    if (item.found[item.found.length - 1]?.[1] !== message) {
      item.count++;
      item.found.push([label, message]);
    }
  };
  const record = (words, atStart, label, message) => {
    while (words.length && SMALL_WORDS.has(words[0].toLowerCase())) words = words.slice(1); // "The Baron" -> "Baron"
    if (!words.length) return;
    if (words.length === 1) note(singles, words[0].toLowerCase(), words[0], atStart ? 'start' : 'mid', label, message);
    else note(phrases, normalizeName(words.join(' ')), words.join(' '), 'mid', label, message);
  };

  for (const entry of entries) {
    for (const message of entry.messages) {
      if (message.bot) continue;
      const text = messagePlainText(message);
      let run = [];
      let runAtStart = false;
      let lastEnd = 0;
      let previousWord = null;
      const closeRun = () => {
        // Drop joiners left dangling at the end ("Hall of").
        while (run.length && NAME_JOINERS.has(run[run.length - 1].toLowerCase())) run.pop();
        if (run.length > 1 && runAtStart) startRuns.push([run, entry.label, message]);
        else if (run.length) record(run, runAtStart, entry.label, message);
        run = [];
      };
      WORD.lastIndex = 0;
      for (let m = WORD.exec(text); m; m = WORD.exec(text)) {
        const word = m[0];
        const gap = text.slice(lastEnd, m.index);
        const adjacent = previousWord !== null && /^[ \t]+$/.test(gap);
        const atStart = previousWord === null || /[.!?:;\n"“(*_>-]\s*$/.test(gap) || /\n/.test(gap);
        if (!adjacent) closeRun();
        if (isCapitalised(word)) {
          if (!run.length) runAtStart = atStart;
          run.push(word);
        } else if (run.length && NAME_JOINERS.has(word)) {
          run.push(word); // may continue a name: "Hall of Mirrors"
        } else {
          closeRun();
          if (word === word.toLowerCase()) lower.set(word, (lower.get(word) || 0) + 1);
        }
        lastEnd = m.index + word.length;
        previousWord = word;
      }
      closeRun();
    }
  }

  const ordinary = (word) => {
    const key = word.toLowerCase();
    const single = singles.get(key);
    return (lower.get(key) || 0) > (single ? single.mid : 0);
  };
  // A sentence often starts with an ordinary capitalised word before a name ("Then Annie said").
  for (const [words, label, message] of startRuns) {
    let rest = words;
    while (rest.length > 1 && ordinary(rest[0])) rest = rest.slice(1);
    record(rest, rest.length === words.length, label, message);
  }

  // What the catalog already covers.
  const covered = new Set();
  const partOf = new Map(); // word -> names of entries whose name contains it
  for (const entity of entities) {
    for (const name of [entity.name, ...entity.aliases]) {
      covered.add(normalizeName(name));
      for (const word of normalizeName(name).split(' ')) {
        if (word.length < 3 || SMALL_WORDS.has(word)) continue;
        if (!partOf.has(word)) partOf.set(word, new Set());
        partOf.get(word).add(entity.name);
      }
    }
  }
  const skip = new Set([...dismissed].map((d) => normalizeName(d)));

  const candidates = [];
  for (const [key, item] of singles) {
    if (key.length < 3 || NOT_NAMES.has(key)) continue;
    const inLowercase = lower.get(key) || 0;
    // A name is capitalised in the middle of sentences. A name that mostly opens
    // sentences ("Rikka says...") still counts if it is never written in lowercase.
    const looksLikeName = item.mid >= 2 || (inLowercase === 0 && item.count > minCount);
    if (item.count < minCount || !looksLikeName) continue;
    if (inLowercase > item.mid) continue; // usually written in lowercase: an ordinary word
    candidates.push({ key: normalizeName(key), name: item.display, count: item.count, found: item.found });
  }
  for (const [key, item] of phrases) {
    if (item.count < minCount) continue;
    candidates.push({ key, name: item.display, count: item.count, found: item.found });
  }

  return candidates
    .filter((c) => c.key && !covered.has(c.key) && !skip.has(c.key))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((c) => {
      const owners = c.key.includes(' ') ? null : partOf.get(c.key);
      const result = { name: c.name, count: c.count, samples: spread(c.found, 4).map(([label, message]) => sampleLine(label, message)) };
      if (owners && owners.size === 1) result.hint = [...owners][0];
      return result;
    });
}

/**
 * Catalog entries (other than players) that have no tags, with a couple of the
 * messages that mention them, for the review pass.
 * @param {Array<object>} entities
 * @param {Map} mentions  from computeMentions()
 * @param {(channelId: string) => string} labelOf
 */
export function findUntagged(entities, mentions, labelOf, limit = 160) {
  return entities
    .filter((e) => e.kind !== 'player' && !tagsOf(e).length && !e.tagsChecked)
    .slice(0, limit)
    .map((entity) => {
      const docs = mentions?.get(entity.id)?.sample || [];
      return { entity, samples: docs.map((doc) => sampleLine(labelOf(doc.channelId), doc)) };
    });
}

// ---- The index given to the Archivist ---------------------------------------------

// The Archivist gets an index, not the catalog a person browses: for each entry
// the names it goes by, what it is in one line, and its main connections.
// Descriptions, history and detail stay in the logs, where it looks them up.
export const INDEX_CHARS = 18000; // room for the entries that get a line of their own
const INDEX_LINE_CHARS = 100; // how long "what it is" may run
const INDEX_LINKS = 6; // how many other entries one entry's line connects it to
const INDEX_RELATIONS = 2; // how many ways it may be connected to any one of them

// Words that end in a full stop without ending the sentence, and initials.
const ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:mr|mrs|ms|dr|st|sr|jr|vs|lt|sgt|capt|col|gen|prof|rev|fr|mt|ft|e\.g|i\.e|\p{L})$/iu;

/**
 * What an entry is, in one line: the first sentence of its summary without the
 * closing full stop, cut at a word if it runs long. An entry with no summary
 * is described by its tags.
 */
export function inBrief(entity, max = INDEX_LINE_CHARS) {
  const summary = String(entity.summary || '').replace(/\s+/g, ' ').trim();
  if (!summary) return tagsOf(entity).join(', ');
  let sentence = summary.replace(/[.!?]+$/, '');
  const ends = /[.!?]+(?=["'”’)\]]*(?:\s|$))/gu;
  for (let m = ends.exec(summary); m; m = ends.exec(summary)) {
    if (m[0] === '.' && ABBREVIATION.test(summary.slice(0, m.index))) continue; // "Dr. Malen", "J. Hale"
    // Keep a closing quote or bracket that comes after the stop: "the Smith."
    sentence = summary.slice(0, m.index) + /^["'”’)\]]*/.exec(summary.slice(m.index + m[0].length))[0];
    break;
  }
  if (sentence.length <= max) return sentence;
  const cut = sentence.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > max / 2 ? space : max).replace(/[^\p{L}\p{N}"'”’)\]]+$/u, '')}…`;
}

/**
 * The catalog as the Archivist is given it: a compact index.
 *
 * Entries are grouped by kind, most mentioned first, one line each:
 *   - Name (also: other names): what it is | relation Other; relation Other
 * "What it is" is inBrief(). The connections are the ones to the most-mentioned
 * entries, at most INDEX_LINKS of them, under the other entry's own name.
 * Summaries beyond their first sentence, tags and mention counts are left out.
 *
 * When the lines would take more than `maxChars`, the most-mentioned entries
 * keep theirs and the rest are listed by name and other names only, so every
 * entry can still be recognised and searched for. An index of the tags that
 * several entries share comes last.
 *
 * @param {Array<object>} entities
 * @param {Map|null} mentions   computeMentions()' result
 * @param {number} [maxChars]
 * @returns {{ text: string, described: number, named: number }} how many entries
 *          got a line, and how many are listed by name only
 */
export function catalogIndex(entities, mentions, maxChars = INDEX_CHARS) {
  const countOf = (e) => mentions?.get(e.id)?.count || 0;
  const byName = new Map();
  for (const e of entities) {
    for (const name of [e.name, ...e.aliases]) {
      const key = normalizeName(name);
      if (key && !byName.has(key)) byName.set(key, e);
    }
  }

  /** An entry's connections, one per other entry, the most-mentioned of those first. */
  const connections = (e) => {
    const byTarget = new Map();
    for (const link of e.links) {
      const target = byName.get(normalizeName(link.to));
      if (target === e) continue;
      const key = target ? target.id : `name:${normalizeName(link.to)}`;
      let item = byTarget.get(key);
      if (!item) byTarget.set(key, (item = { to: target ? target.name : link.to, relations: [], weight: target ? countOf(target) : 0, order: byTarget.size }));
      if (!item.relations.some((r) => r.toLowerCase() === link.relation.toLowerCase())) item.relations.push(link.relation);
    }
    return [...byTarget.values()]
      .sort((a, b) => b.weight - a.weight || a.order - b.order)
      .slice(0, INDEX_LINKS)
      .map((item) => `${item.relations.slice(0, INDEX_RELATIONS).join(', ')} ${item.to}`);
  };
  const names = (e) => `${e.name}${e.aliases.length ? ` (also: ${e.aliases.join(', ')})` : ''}`;
  const line = (e) => {
    const what = inBrief(e);
    const linked = connections(e);
    return `- ${names(e)}${what ? `: ${what}` : ''}${linked.length ? ` | ${linked.join('; ')}` : ''}`;
  };

  // Decide which entries get a line.
  const byMentions = (a, b) => countOf(b) - countOf(a) || a.name.localeCompare(b.name);
  const lines = new Map();
  let used = 0;
  for (const e of [...entities].sort(byMentions)) {
    const text = line(e);
    if (used + text.length + 1 > maxChars && lines.size) break;
    used += text.length + 1;
    lines.set(e.id, text);
  }

  const sections = [];
  const rest = [];
  for (const kind of KINDS) {
    const group = entities.filter((e) => e.kind === kind.id).sort(byMentions);
    const described = group.filter((e) => lines.has(e.id));
    if (described.length) sections.push(`### ${kind.label}\n${described.map((e) => lines.get(e.id)).join('\n')}`);
    const named = group.filter((e) => !lines.has(e.id));
    if (named.length) rest.push(`${kind.label}: ${named.map(names).join('; ')}`);
  }
  if (rest.length) sections.push(`### Also in the catalog (less mentioned; names only)\n${rest.join('\n')}`);

  // Tags shared by several entries, as another way in ("who are the vampires?").
  const byTag = new Map();
  for (const e of entities) {
    for (const tag of tagsOf(e)) {
      const key = tag.toLowerCase();
      if (!byTag.has(key)) byTag.set(key, { tag, names: [] });
      byTag.get(key).names.push(e.name);
    }
  }
  const shared = [...byTag.values()].filter((t) => t.names.length > 1).sort((a, b) => b.names.length - a.names.length || a.tag.localeCompare(b.tag)).slice(0, 80);
  if (shared.length) sections.push(`### Index by tag\n${shared.map((t) => `- ${t.tag}: ${t.names.join(', ')}`).join('\n')}`);

  return { text: sections.join('\n\n'), described: lines.size, named: entities.length - lines.size };
}

/** The index as text, for the Archivist's instructions. */
export function renderCatalog(entities, mentions, maxChars = INDEX_CHARS) {
  return catalogIndex(entities, mentions, maxChars).text;
}
