// Renders stored messages as compact plain text for Claude and for exports.
//
// Format (designed to be cheap in tokens and easy to cite):
//
//   ===== #session-logs (My Server) =====
//   -- Tue 2024-03-12 --
//   19:42 Alice: The party entered the crypt.
//   19:45 Bob (replying to Alice): I check for traps.
//
// All dates and times are in the reader's local timezone.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function timeKey(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function dayHeader(ts) {
  return `-- ${WEEKDAYS[new Date(ts).getDay()]} ${dayKey(ts)} --`;
}

/** Parse "YYYY-MM-DD" plus optional "HH:MM" as local time. Returns ms or null. */
export function parseLocal(date, time) {
  const dm = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(date || '').trim());
  if (!dm) return null;
  const tm = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim());
  const d = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), tm ? Number(tm[1]) : 0, tm ? Number(tm[2]) : 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** Parse "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" (a "T" separator is accepted too). */
export function parseLocalDateTime(value) {
  const m = /^\s*(\d{4}-\d{1,2}-\d{1,2})(?:[ T](\d{1,2}:\d{2}))?/.exec(String(value || ''));
  return m ? parseLocal(m[1], m[2]) : null;
}

function cleanLabelPart(text) {
  return String(text || '').replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Gives every channel a short label that is unique within the set, so a
 * citation like [#session-logs 2024-03-12 19:42] points at exactly one channel.
 * @returns {Map<string,string>} channel id -> label (always starts with "#")
 */
export function uniqueChannelLabels(channels) {
  const base = (c) => {
    const name = cleanLabelPart(c.name) || 'channel';
    if (c.kind === 'dm') return `#DM with ${name}`;
    return `#${name}`;
  };
  const labels = new Map();
  const counts = new Map();
  for (const c of channels) counts.set(base(c).toLowerCase(), (counts.get(base(c).toLowerCase()) || 0) + 1);
  const used = new Set();
  for (const c of channels) {
    let label = base(c);
    if (counts.get(label.toLowerCase()) > 1) {
      const where = cleanLabelPart(c.kind === 'thread' ? c.parentName : c.guildName);
      if (where) label = `${label} (${where})`;
    }
    let candidate = label;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${label} ${n}`;
    used.add(candidate.toLowerCase());
    labels.set(c.id, candidate);
  }
  return labels;
}

function finishText(text, ctx) {
  if (!text || !text.includes('<')) return text || '';
  return text
    .replace(/<#(\d+)>/g, (whole, id) => (ctx?.channelNames?.[id] ? `#${ctx.channelNames[id]}` : '#channel'))
    .replace(/<t:(-?\d+)(?::[a-zA-Z])?>/g, (whole, unix) => {
      const ms = Number(unix) * 1000;
      return Number.isFinite(ms) ? `${dayKey(ms)} ${timeKey(ms)}` : whole;
    })
    .replace(/<@!?\d+>/g, '@someone');
}

function indentContinuation(text) {
  return text.includes('\n') ? text.replace(/\r?\n/g, '\n  ') : text;
}

/**
 * @param {object} m    stored message record
 * @param {object} [ctx] { authorOf(messageId) -> name | undefined, channelNames: {id: name} }
 */
export function renderMessage(m, ctx) {
  const time = timeKey(m.ts);
  if (m.system) return `${time} * ${m.author} ${m.system}`;

  let head = `${time} ${m.author}`;
  if (m.replyTo) {
    const to = ctx?.authorOf?.(m.replyTo);
    head += to ? ` (replying to ${to})` : ' (reply)';
  }

  let out = `${head}: ${indentContinuation(finishText(m.text, ctx))}`;
  if (m.attachments?.length) out += `${m.text ? ' ' : ''}[file: ${m.attachments.join(', ')}]`;
  for (const e of m.embeds || []) {
    const lead = [e.title, e.description].filter(Boolean).map((s) => finishText(s, ctx)).join(' - ');
    out += `\n  [embed] ${indentContinuation(lead)}`;
    for (const f of e.fields || []) out += `\n    ${f.name}: ${indentContinuation(finishText(f.value, ctx)).replace(/\n {2}/g, '\n      ')}`;
    if (e.footer) out += `\n    (${e.footer})`;
  }
  if (m.thread) out += `\n  [a thread starts here: ${m.thread.name}]`;
  return out;
}

/** Messages in chronological order, with a date line whenever the day changes. */
export function renderMessages(messages, ctx) {
  const lines = [];
  let lastDay = null;
  for (const m of messages) {
    const day = dayKey(m.ts);
    if (day !== lastDay) {
      lines.push(dayHeader(m.ts));
      lastDay = day;
    }
    lines.push(renderMessage(m, ctx));
  }
  return lines.join('\n');
}

export function channelHeader(label, channel) {
  const where = channel?.kind === 'thread' && channel.parentName
    ? `thread in #${channel.parentName}${channel.guildName ? `, ${channel.guildName}` : ''}`
    : channel?.guildName || '';
  return `===== ${label}${where ? ` (${where})` : ''} =====`;
}

/**
 * A compact calendar of when a channel was active, e.g.
 *   2024-03: 03(41) 10(88) 17(52)
 * meaning 41 messages on the 3rd, 88 on the 10th, and so on.
 */
export function renderActivity(messages) {
  const months = new Map();
  for (const m of messages) {
    const key = dayKey(m.ts);
    const month = key.slice(0, 7);
    const day = key.slice(8);
    if (!months.has(month)) months.set(month, new Map());
    const days = months.get(month);
    days.set(day, (days.get(day) || 0) + 1);
  }
  const lines = [];
  for (const [month, days] of months) {
    lines.push(`${month}: ${[...days].map(([day, n]) => `${day}(${n})`).join(' ')}`);
  }
  return lines.join('\n');
}

/** Rough token estimate. Deliberately a little high so limits are respected. */
export function estimateTokens(text) {
  return Math.ceil((text ? text.length : 0) / 3);
}
