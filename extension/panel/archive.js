// The in-memory view of one campaign's archive, as the Archivist sees it:
// loading messages from local storage, rendering them as text for Claude,
// local search, the two lookup tools, working out where links between
// messages lead, and resolving citations to Discord links.

import { rpc } from './rpc.js';
import { buildIndex, searchIndex } from '../src/shared/search.js';
import {
  channelHeader,
  dayHeader,
  dayKey,
  estimateTokens,
  explainLinks,
  parseLocal,
  parseLocalDateTime,
  renderActivity,
  renderMessage,
  renderMessages,
  timeKey,
  uniqueChannelLabels,
} from '../src/shared/transcript.js';

const PAGE = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Messages already loaded, per channel, so follow-up questions and newly
// synced messages only fetch what's missing.
const channelCache = new Map(); // channelId -> { scanId, messages }

async function loadChannelMessages(channel, onProgress) {
  let cached = channelCache.get(channel.id);
  if (!cached || cached.scanId !== channel.scanId) {
    cached = { scanId: channel.scanId, messages: [] };
    channelCache.set(channel.id, cached);
  }
  for (;;) {
    const last = cached.messages[cached.messages.length - 1];
    const { messages, done } = await rpc('messages.page', { channelId: channel.id, afterKey: last ? last.key : null, limit: PAGE });
    for (const m of messages) cached.messages.push(m);
    if (onProgress) onProgress(messages.length);
    if (done) break;
  }
  return cached.messages;
}

/** Channels that have finished their first scan are the only ones the Archivist reads. */
export function readyChannels(channels, campaignId) {
  return channels.filter((c) => c.campaignId === campaignId && c.initialDone);
}

export function archiveSignature(channels) {
  return channels.map((c) => `${c.id}:${c.scanId}:${c.cursor || 0}`).join('|');
}

/**
 * Load everything the Archivist may read for a campaign.
 * @param {object} campaign
 * @param {Array<object>} channels  ready channels of this campaign
 * @param {(loaded: number) => void} [onProgress]
 */
export async function loadArchive(campaign, channels, onProgress) {
  const labels = uniqueChannelLabels(channels);
  const entries = [];
  let loaded = 0;
  for (const channel of channels) {
    const messages = await loadChannelMessages(channel, (n) => {
      loaded += n;
      if (onProgress) onProgress(loaded);
    });
    entries.push({ channel, label: labels.get(channel.id), messages });
  }

  return { ...buildArchive(campaign, entries), signature: archiveSignature(channels) };
}

/**
 * Wrap loaded channels as the object the transcript, search and citation
 * functions work on. Also used outside the browser by the Claude Code bridge.
 * @param {object} campaign              { name, notes }
 * @param {Array<object>} entries         [{ channel, label, messages }]
 */
export function buildArchive(campaign, entries) {
  const byId = new Map(); // message id -> message
  const entryOf = new Map(); // channel id -> entry
  const channelNames = {};
  for (const entry of entries) {
    entryOf.set(entry.channel.id, entry);
    channelNames[entry.channel.id] = entry.channel.name;
    for (const m of entry.messages) byId.set(m.id, m);
  }

  return {
    campaign,
    entries,
    renderContext: {
      authorOf: (id) => byId.get(id)?.author,
      messageOf: (id) => byId.get(id),
      channelNames,
      // Where a link to a Discord message or channel leads, if that is in this archive.
      linked: (channelId, messageId) => {
        const message = messageId ? byId.get(messageId) : null;
        // The message's own channel is the one to name, whatever the link said.
        const entry = entryOf.get(message ? message.channelId : channelId);
        return entry ? { label: entry.label || `#${entry.channel.name}`, message: message || null } : {};
      },
    },
    totalMessages: entries.reduce((sum, e) => sum + e.messages.length, 0),
    cache: {},
  };
}

/**
 * Text written outside the archive (a question, the campaign notes) with any
 * links to Discord messages replaced by pointers to where they are in it.
 */
export function explainLinksIn(archive, text) {
  return explainLinks(text, archive.renderContext);
}

let loaded = null; // the most recently loaded campaign archive

/**
 * Load a campaign's archive, reusing the last one while nothing about it changed.
 * @param {object} campaign
 * @param {Array<object>} allChannels  every archived channel (the campaign's ready ones are picked out)
 */
export async function ensureArchive(campaign, allChannels, onProgress) {
  const channels = readyChannels(allChannels, campaign.id);
  const signature = `${campaign.id}|${campaign.name}|${campaign.notes || ''}|${archiveSignature(channels)}`;
  if (loaded && loaded.signature === signature) return loaded.archive;
  const archive = await loadArchive(campaign, channels, onProgress);
  loaded = { signature, archive };
  return archive;
}

// ---- Text for Claude --------------------------------------------------------

function overviewLine(entry) {
  const { channel, label, messages } = entry;
  const where = channel.kind === 'thread' && channel.parentName ? `thread in #${channel.parentName}` : channel.kind === 'dm' ? 'direct messages' : channel.guildName || '';
  if (!messages.length) return `- ${label}${where ? ` (${where})` : ''}: no messages`;
  return `- ${label}${where ? ` (${where})` : ''}: ${messages.length.toLocaleString('en-US')} messages, ${dayKey(messages[0].ts)} to ${dayKey(messages[messages.length - 1].ts)}`;
}

export function renderOverview(archive) {
  return archive.entries.map(overviewLine).join('\n');
}

export function renderCalendar(archive) {
  return archive.entries
    .filter((e) => e.messages.length)
    .map((e) => `${e.label}\n${renderActivity(e.messages)}`)
    .join('\n\n');
}

/** The whole campaign as one text, channel by channel. Cached per archive. */
export function fullTranscript(archive) {
  if (!archive.cache.transcript) {
    const text = archive.entries
      .map((e) => `${channelHeader(e.label, e.channel)}\n${e.messages.length ? renderMessages(e.messages, archive.renderContext) : '(no messages)'}`)
      .join('\n\n');
    archive.cache.transcript = { text, tokens: estimateTokens(text) };
  }
  return archive.cache.transcript;
}

// ---- Lookup tools -------------------------------------------------------------

function findEntry(archive, name) {
  const wanted = String(name || '').trim().replace(/^#/, '').toLowerCase();
  if (!wanted) return null;
  const plain = (entry) => entry.label.replace(/^#/, '').toLowerCase();
  return (
    archive.entries.find((e) => plain(e) === wanted) ||
    archive.entries.find((e) => e.channel.name.toLowerCase() === wanted) ||
    (() => {
      const partial = archive.entries.filter((e) => plain(e).includes(wanted));
      return partial.length === 1 ? partial[0] : null;
    })()
  );
}

function channelList(archive) {
  return archive.entries.map((e) => e.label).join(', ');
}

/** Index of the first message with ts >= target. */
function lowerBound(messages, target) {
  let lo = 0;
  let hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (messages[mid].ts < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** End of a "to"/"before" bound: a bare date means through the end of that day. */
function endBound(value) {
  const ms = parseLocalDateTime(value);
  if (ms == null) return null;
  return /\d{1,2}:\d{2}/.test(String(value)) ? ms + 60000 : ms + DAY_MS;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)} ...[message shortened]` : text;
}

/** The search index for an archive, built on first use. */
export function getIndex(archive) {
  if (!archive.cache.index) {
    const docs = [];
    const meta = [];
    archive.entries.forEach((entry) => {
      entry.messages.forEach((m, pos) => {
        docs.push(m);
        meta.push({ entry, pos });
      });
    });
    archive.cache.index = { index: buildIndex(docs), meta };
  }
  return archive.cache.index;
}

export const TOOLS = [
  {
    name: 'search_messages',
    description:
      'Search the archived Discord messages by keyword and return the best matches, each with its channel, date, time and author, plus a little surrounding context. Matching is on words (case-insensitive, with simple plural handling and prefix matching), not on meaning, so try the different names and spellings the group might have used. Put a phrase in double quotes to require it exactly. Leave query empty to list messages using only the filters.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words or "quoted phrases" to look for.' },
        channel: { type: 'string', description: 'Only search this channel (its label, e.g. "#session-logs").' },
        author: { type: 'string', description: 'Only messages whose author name contains this text.' },
        from: { type: 'string', description: 'Only messages on or after this local date, "YYYY-MM-DD" or "YYYY-MM-DD HH:MM".' },
        to: { type: 'string', description: 'Only messages on or before this local date, "YYYY-MM-DD" or "YYYY-MM-DD HH:MM".' },
        sort: { type: 'string', enum: ['relevance', 'newest', 'oldest'], description: 'Order of results. Default: relevance.' },
        limit: { type: 'integer', description: 'How many matches to return (1-40). Default 15.' },
        context: { type: 'integer', description: 'Messages of context to show before and after each match (0-3). Default 1.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_messages',
    description:
      'Read a continuous stretch of one channel in chronological order, exactly as it was written. With no date options it returns the most recent messages. Use "around" to see what happened near a moment (for example around a search hit, or at the place a link or a reply points to), "from" to read forward from a date, or "to" to read the messages leading up to a date. To read a whole session, call it with "from" set to that day and call again with a later "from" if the result says more messages follow.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'The channel label, e.g. "#session-logs".' },
        around: { type: 'string', description: 'Center the excerpt on this local moment, "YYYY-MM-DD HH:MM" (or just a date).' },
        from: { type: 'string', description: 'Start at this local date, "YYYY-MM-DD" or "YYYY-MM-DD HH:MM", reading forward.' },
        to: { type: 'string', description: 'Stop at this local date. Alone, returns the messages leading up to it.' },
        limit: { type: 'integer', description: 'Maximum messages to return (1-300). Default 80.' },
      },
      required: ['channel'],
    },
  },
];

function isOptional(value, type) {
  if (value === undefined || value === null) return true;
  if (type === 'integer') return Number.isInteger(value);
  return typeof value === type;
}

/** Check a tool input against its schema. Returns an error string, or null if valid. */
export function validateToolInput(name, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input is not an object';
  if (name === 'search_messages') {
    if (typeof input.query !== 'string') return 'query must be a string';
    for (const key of ['channel', 'author', 'from', 'to', 'sort']) if (!isOptional(input[key], 'string')) return `${key} must be a string`;
    for (const key of ['limit', 'context']) if (!isOptional(input[key], 'integer')) return `${key} must be an integer`;
    if (input.sort != null && !['relevance', 'newest', 'oldest'].includes(input.sort)) return 'sort must be relevance, newest or oldest';
    return null;
  }
  if (name === 'read_messages') {
    if (typeof input.channel !== 'string' || !input.channel.trim()) return 'channel must be a non-empty string';
    for (const key of ['around', 'from', 'to']) if (!isOptional(input[key], 'string')) return `${key} must be a string`;
    if (!isOptional(input.limit, 'integer')) return 'limit must be an integer';
    return null;
  }
  return `unknown tool ${name}`;
}

function clampInt(value, fallback, min, max) {
  const n = Number.isInteger(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

function searchMessages(archive, input) {
  const { index, meta } = getIndex(archive);
  const limit = clampInt(input.limit, 15, 1, 40);
  const context = clampInt(input.context, 1, 0, 3);

  let entry = null;
  if (input.channel) {
    entry = findEntry(archive, input.channel);
    if (!entry) return `No archived channel matches "${input.channel}". Available channels: ${channelList(archive)}.`;
  }
  const from = input.from ? parseLocalDateTime(input.from) : null;
  const to = input.to ? endBound(input.to) : null;
  if (input.from && from == null) return `Could not read the "from" date "${input.from}". Use YYYY-MM-DD or YYYY-MM-DD HH:MM.`;
  if (input.to && to == null) return `Could not read the "to" date "${input.to}". Use YYYY-MM-DD or YYYY-MM-DD HH:MM.`;
  const author = input.author ? input.author.trim().toLowerCase() : null;

  const filter = (doc) => {
    if (entry && doc.channelId !== entry.channel.id) return false;
    if (author && !doc.author.toLowerCase().includes(author)) return false;
    if (from != null && doc.ts < from) return false;
    if (to != null && doc.ts >= to) return false;
    return true;
  };

  const { hits, total } = searchIndex(index, { query: input.query, filter, limit, sort: input.sort || 'relevance' });
  if (!hits.length) {
    return `No messages matched${input.query.trim() ? ` "${input.query.trim()}"` : ''} with those filters. Try other words, names or spellings, or fewer filters.`;
  }

  const blocks = hits.map((hit) => {
    const { entry: e, pos } = meta[hit.index];
    const lines = [`${e.label} ${dayHeader(hit.doc.ts)}`];
    const start = Math.max(0, pos - context);
    const end = Math.min(e.messages.length - 1, pos + context);
    for (let p = start; p <= end; p++) {
      const m = e.messages[p];
      const sameDay = dayKey(m.ts) === dayKey(hit.doc.ts);
      const prefix = p === pos ? '> ' : '  ';
      const stamp = sameDay ? '' : `(${dayKey(m.ts)}) `;
      lines.push(prefix + stamp + clip(renderMessage(m, archive.renderContext), p === pos ? 700 : 300).replace(/\n/g, '\n  '));
    }
    return lines.join('\n');
  });

  const head = total > hits.length ? `${total} messages matched; showing ${hits.length}.` : `${hits.length} message${hits.length === 1 ? '' : 's'} matched.`;
  return `${head} Lines starting with ">" are the matches; the others are context.\n\n${blocks.join('\n\n')}`;
}

function readMessages(archive, input) {
  const entry = findEntry(archive, input.channel);
  if (!entry) return `No archived channel matches "${input.channel}". Available channels: ${channelList(archive)}.`;
  const { messages, label } = entry;
  if (!messages.length) return `${label} has no archived messages.`;
  const limit = clampInt(input.limit, 80, 1, 300);

  let start;
  let end;
  if (input.around) {
    const target = parseLocalDateTime(input.around);
    if (target == null) return `Could not read the "around" value "${input.around}". Use YYYY-MM-DD HH:MM.`;
    const center = lowerBound(messages, target);
    start = Math.max(0, Math.min(center - Math.floor(limit / 2), messages.length - limit));
    end = Math.min(messages.length, start + limit);
  } else if (input.from) {
    const from = parseLocalDateTime(input.from);
    if (from == null) return `Could not read the "from" date "${input.from}". Use YYYY-MM-DD or YYYY-MM-DD HH:MM.`;
    start = lowerBound(messages, from);
    end = Math.min(messages.length, start + limit);
    if (input.to) {
      const to = endBound(input.to);
      if (to == null) return `Could not read the "to" date "${input.to}". Use YYYY-MM-DD or YYYY-MM-DD HH:MM.`;
      end = Math.min(end, lowerBound(messages, to));
    }
  } else if (input.to) {
    const to = endBound(input.to);
    if (to == null) return `Could not read the "to" date "${input.to}". Use YYYY-MM-DD or YYYY-MM-DD HH:MM.`;
    end = lowerBound(messages, to);
    start = Math.max(0, end - limit);
  } else {
    end = messages.length;
    start = Math.max(0, end - limit);
  }

  if (end <= start) return `${label} has no messages in that range. It covers ${dayKey(messages[0].ts)} to ${dayKey(messages[messages.length - 1].ts)}.`;

  const slice = messages.slice(start, end).map((m) => (m.text && m.text.length > 2500 ? { ...m, text: clip(m.text, 2500) } : m));
  const notes = [];
  if (start > 0) notes.push(`${start.toLocaleString('en-US')} earlier messages come before this excerpt`);
  if (end < messages.length) {
    const next = messages[end];
    notes.push(`${(messages.length - end).toLocaleString('en-US')} later messages follow (next one at ${dayKey(next.ts)} ${timeKey(next.ts)})`);
  } else {
    notes.push('this excerpt ends at the newest archived message');
  }
  return `${label}: messages ${start + 1}-${end} of ${messages.length.toLocaleString('en-US')} (${notes.join('; ')}).\n\n${renderMessages(slice, archive.renderContext)}`;
}

/** Run one tool call. Always returns text for Claude. */
export function runTool(archive, name, input) {
  if (name === 'search_messages') return searchMessages(archive, input);
  if (name === 'read_messages') return readMessages(archive, input);
  return `Unknown tool: ${name}`;
}

/** A short human description of a tool call, for the status line. */
export function describeToolCall(name, input) {
  if (name === 'search_messages') {
    const q = String(input?.query || '').trim();
    return q ? `Searching for “${q.length > 40 ? `${q.slice(0, 40)}…` : q}”` : 'Searching the archive';
  }
  if (name === 'read_messages') {
    const where = String(input?.channel || '').trim();
    const when = input?.around || input?.from || input?.to;
    return `Reading ${where || 'the archive'}${when ? ` around ${String(when).slice(0, 16)}` : ' (latest)'}`;
  }
  return 'Consulting the archive';
}

// ---- Citations ----------------------------------------------------------------

/**
 * Turn a citation like [#session-logs 2024-03-12 19:42] into a Discord path.
 * @returns {{ path: string } | { error: string }}
 */
export function resolveCitation(archive, channelName, date, time) {
  const entry = findEntry(archive, channelName);
  if (!entry) return { error: `"#${channelName}" isn't one of this campaign's archived channels.` };
  const target = parseLocal(date, time || '00:00');
  if (target == null) return { error: "That citation's date couldn't be read." };
  const { messages, channel } = entry;
  // Normally the cited message is the first one at or after the cited minute.
  const i = lowerBound(messages, target);
  const after = messages[i];
  const before = messages[i - 1];
  let chosen = after || before;
  // If that lands well past the cited moment, the message just before may be closer.
  const slack = time ? 2 * 60000 : DAY_MS;
  if (after && before && after.ts - target > slack && target - before.ts < after.ts - target) chosen = before;
  if (!chosen || Math.abs(chosen.ts - target) > DAY_MS) {
    return { error: `No archived message near ${date}${time ? ` ${time}` : ''} in ${entry.label}.` };
  }
  return { path: `/channels/${channel.guildId || '@me'}/${channel.id}/${chosen.id}` };
}
