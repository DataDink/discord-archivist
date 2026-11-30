// Turns a raw Discord API message into the compact record the archive stores.
// Only what is useful for reading back later is kept; everything else is dropped.

import { padId, snowflakeToMs } from './snowflake.js';

// Ordinary chat messages: default, reply, slash command, context-menu command.
const CHAT_TYPES = new Set([0, 19, 20, 23]);
const THREAD_CREATED = 18;

const MAX_EMBED_TEXT = 1500;

export function displayName(user) {
  if (!user) return 'Unknown';
  return user.global_name || user.username || 'Unknown';
}

/** Replace `<@id>` user mentions with `@Name` using the message's own mention list. */
export function resolveUserMentions(text, mentions) {
  if (!text || !text.includes('<@')) return text;
  const names = new Map((mentions || []).map((u) => [u.id, displayName(u)]));
  return text.replace(/<@!?(\d+)>/g, (whole, id) => (names.has(id) ? `@${names.get(id)}` : whole));
}

/** Replace role mentions and custom emoji, which need no per-message context. */
export function tidyMarkup(text, roleNames) {
  if (!text || !text.includes('<')) return text;
  return text
    .replace(/<@&(\d+)>/g, (whole, id) => (roleNames && roleNames[id] ? `@${roleNames[id]}` : '@role'))
    .replace(/<a?:([A-Za-z0-9_~]+):\d+>/g, ':$1:');
}

function clip(text, max) {
  if (!text) return text;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function slimEmbed(embed, mentions, roleNames) {
  const fix = (s) => tidyMarkup(resolveUserMentions(s, mentions), roleNames);
  const out = {};
  const title = embed.title || embed.author?.name;
  if (title) out.title = clip(fix(title), 300);
  if (embed.description) out.description = clip(fix(embed.description), MAX_EMBED_TEXT);
  if (Array.isArray(embed.fields) && embed.fields.length) {
    out.fields = embed.fields.slice(0, 25).map((f) => ({ name: clip(fix(f.name || ''), 200), value: clip(fix(f.value || ''), 600) }));
  }
  if (embed.footer?.text) out.footer = clip(fix(embed.footer.text), 200);
  return Object.keys(out).length ? out : null;
}

function pollText(poll) {
  const question = poll?.question?.text;
  if (!question) return '';
  const answers = (poll.answers || []).map((a) => a?.poll_media?.text).filter(Boolean);
  return `[poll] ${question}${answers.length ? ` | options: ${answers.join(' / ')}` : ''}`;
}

/**
 * @param {object} raw        message object from GET /channels/{id}/messages
 * @param {string} channelId  the archive channel this message belongs to
 * @param {object} [roleNames] map of role id -> name for the server, if known
 * @returns {object|null} stored record, or null for messages not worth keeping
 */
export function slimMessage(raw, channelId, roleNames) {
  if (!raw || !raw.id) return null;
  const type = raw.type ?? 0;
  if (!CHAT_TYPES.has(type) && type !== THREAD_CREATED) return null;

  const record = {
    channelId,
    key: padId(raw.id),
    id: raw.id,
    ts: Date.parse(raw.timestamp) || snowflakeToMs(raw.id) || 0,
    author: displayName(raw.author),
    authorId: raw.author?.id || null,
  };
  if (raw.author?.bot) record.bot = true;

  if (type === THREAD_CREATED) {
    record.system = `started a thread: ${raw.content || raw.thread?.name || 'untitled'}`;
    return record;
  }

  const parts = [];
  const body = tidyMarkup(resolveUserMentions(raw.content || '', raw.mentions), roleNames);
  if (body) parts.push(body);

  // Forwarded messages carry their content in a snapshot rather than in `content`.
  for (const snap of raw.message_snapshots || []) {
    const inner = snap?.message;
    if (!inner) continue;
    const innerText = tidyMarkup(resolveUserMentions(inner.content || '', inner.mentions), roleNames);
    if (innerText) parts.push(`[forwarded] ${innerText}`);
  }
  if (raw.poll) {
    const poll = pollText(raw.poll);
    if (poll) parts.push(poll);
  }
  for (const sticker of raw.sticker_items || []) {
    if (sticker?.name) parts.push(`[sticker: ${sticker.name}]`);
  }
  if (parts.length) record.text = parts.join('\n');

  const attachments = (raw.attachments || []).map((a) => a?.filename).filter(Boolean);
  if (attachments.length) record.attachments = attachments;

  const embeds = (raw.embeds || []).map((e) => slimEmbed(e, raw.mentions, roleNames)).filter(Boolean);
  if (embeds.length) record.embeds = embeds;

  if (type === 19 && raw.message_reference?.message_id) record.replyTo = raw.message_reference.message_id;
  if (raw.thread?.id) record.thread = { id: raw.thread.id, name: raw.thread.name || 'thread' };
  if (raw.edited_timestamp) record.edited = true;
  if (raw.pinned) record.pinned = true;

  if (!record.text && !record.attachments && !record.embeds) return null;
  return record;
}

/** Everything searchable or countable about a stored message, as one string. */
export function messagePlainText(record) {
  const parts = [];
  if (record.system) parts.push(record.system);
  if (record.text) parts.push(record.text);
  for (const e of record.embeds || []) {
    if (e.title) parts.push(e.title);
    if (e.description) parts.push(e.description);
    for (const f of e.fields || []) parts.push(`${f.name} ${f.value}`);
    if (e.footer) parts.push(e.footer);
  }
  for (const name of record.attachments || []) parts.push(name);
  return parts.join('\n');
}
