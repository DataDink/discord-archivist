// Library operations: campaigns, channels, saved chats, import/export.
// These are the things the panel asks the background worker to do.

import * as db from './db.js';
import { discordGet, DiscordUnavailable, clearToken, parseJson } from './discord.js';
import * as sync from './sync.js';
import { displayName } from '../shared/messages.js';
import { applyNoteOp, cleanNotes } from '../shared/notes.js';
import { isSnowflake, maxId, snowflakeToMs } from '../shared/snowflake.js';

const INTERACTIVE_GAP_MS = 1200;

/** An error whose message is safe and useful to show to the person using the panel. */
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
    this.userFacing = true;
  }
}

function kindOfChannel(type) {
  if (type === 1 || type === 3) return 'dm';
  if (type === 10 || type === 11 || type === 12) return 'thread';
  if (type === 15 || type === 16) return 'forum';
  if (type === 4) return 'category';
  return 'text';
}

/** One interactive metadata request, with friendly errors. */
async function fetchJson(path) {
  const limitedUntil = await sync.isRateLimited();
  if (limitedUntil) {
    const secs = Math.ceil((limitedUntil - Date.now()) / 1000);
    throw new UserError(`Discord asked us to slow down. Try again in about ${secs > 90 ? `${Math.ceil(secs / 60)} minutes` : `${secs} seconds`}.`);
  }
  let res;
  try {
    res = await discordGet(path, { minGapMs: INTERACTIVE_GAP_MS });
  } catch (error) {
    if (error instanceof DiscordUnavailable) {
      throw new UserError(
        error.reason === 'no-token'
          ? "Still waiting to see your Discord sign-in. Click any channel in Discord, then try again."
          : 'No open Discord tab is responding. Reload the Discord tab and try again.',
      );
    }
    throw error;
  }
  if (res.status === 200) return { status: 200, json: parseJson(res.body) };
  if (res.status === 401) {
    await clearToken();
    throw new UserError('Discord says the sign-in is no longer valid. Reload Discord and try again.');
  }
  if (res.status === 429) {
    await sync.noteRateLimit(parseJson(res.body)?.retry_after || res.retryAfter);
    throw new UserError('Discord asked us to slow down. Wait a minute and try again.');
  }
  return { status: res.status, json: null };
}

async function getGuilds() {
  return (await chrome.storage.local.get('guilds')).guilds || {};
}

async function saveGuild(id, patch) {
  const guilds = await getGuilds();
  guilds[id] = { ...(guilds[id] || {}), ...patch };
  await chrome.storage.local.set({ guilds });
  return guilds[id];
}

async function guildInfo(guildId, hintName) {
  const guilds = await getGuilds();
  if (guilds[guildId]?.name) return guilds[guildId];
  const { status, json } = await fetchJson(`/api/v9/guilds/${guildId}`);
  if (status === 200 && json?.name) {
    const roles = {};
    for (const role of json.roles || []) if (role?.id && role.name) roles[role.id] = role.name;
    return saveGuild(guildId, { name: json.name, roles });
  }
  // Not fatal: the name is cosmetic. Don't cache the guess so a later add can try again.
  return { name: hintName || 'Server', roles: {} };
}

async function parentChannelName(guildId, parentId) {
  if (!parentId) return null;
  const archived = await db.get('channels', parentId);
  if (archived?.name) return archived.name;
  const guilds = await getGuilds();
  const cached = guilds[guildId]?.channelNames?.[parentId];
  if (cached) return cached;
  const { status, json } = await fetchJson(`/api/v9/channels/${parentId}`);
  if (status === 200 && json?.name) {
    if (guildId) await saveGuild(guildId, { channelNames: { ...(guilds[guildId]?.channelNames || {}), [parentId]: json.name } });
    return json.name;
  }
  return null;
}

export async function listState() {
  const [campaigns, channels, status] = await Promise.all([db.getAll('campaigns'), db.getAll('channels'), sync.getStatus()]);
  campaigns.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  channels.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
  return { campaigns, channels, sync: status };
}

export async function createCampaign({ name }) {
  const clean = String(name || '').trim().slice(0, 80);
  if (!clean) throw new UserError('Give the campaign a name.');
  const campaign = { id: crypto.randomUUID(), name: clean, notes: '', createdAt: Date.now() };
  await db.put('campaigns', campaign);
  sync.notify();
  return campaign;
}

export async function updateCampaign({ id, name, notes }) {
  const campaign = await db.get('campaigns', id);
  if (!campaign) throw new UserError('That campaign no longer exists.');
  if (name !== undefined) {
    const clean = String(name).trim().slice(0, 80);
    if (!clean) throw new UserError('A campaign needs a name.');
    campaign.name = clean;
  }
  if (notes !== undefined) campaign.notes = String(notes).slice(0, 20000);
  await db.put('campaigns', campaign);
  sync.notify();
  return campaign;
}

export async function deleteCampaign({ id }) {
  const channels = (await db.getAll('channels')).filter((c) => c.campaignId === id);
  for (const c of channels) {
    await db.remove('channels', c.id);
    await db.deleteMessages(c.id);
  }
  await db.remove('campaigns', id);
  await db.remove('chats', id);
  await db.remove('catalogs', id);
  await db.remove('notes', id);
  await sync.scheduleWake();
  sync.notify();
}

/**
 * Add a channel to the archive and queue its first scan.
 * Costs one to three small metadata requests, then the slow history scan begins.
 */
export async function addChannel({ channelId, campaignId, newCampaignName, hint }) {
  if (!isSnowflake(channelId)) throw new UserError("That doesn't look like a Discord channel.");
  const existing = await db.get('channels', channelId);
  if (existing) throw new UserError('That channel is already in your archive.');
  if (!campaignId && !String(newCampaignName || '').trim()) throw new UserError('Choose a campaign for this channel.');
  if (campaignId && !(await db.get('campaigns', campaignId))) throw new UserError('That campaign no longer exists.');

  const { status, json: info } = await fetchJson(`/api/v9/channels/${channelId}`);
  if (status === 403 || status === 404) throw new UserError("Discord says you don't have access to that channel.");
  if (status !== 200 || !info?.id) throw new UserError(`Discord couldn't describe that channel (error ${status}). Try again in a moment.`);

  const kind = kindOfChannel(info.type);
  if (kind === 'forum') throw new UserError("That's a forum. Open one of its posts and add the post instead.");
  if (kind === 'category') throw new UserError("That's a category, not a channel.");

  const guildId = info.guild_id || null;
  let guildName = null;
  if (guildId) guildName = (await guildInfo(guildId, hint?.guildName)).name;

  let name = info.name;
  if (kind === 'dm') {
    const people = (info.recipients || []).map(displayName);
    name = info.name || people.join(', ') || 'Direct message';
  }
  const parentName = kind === 'thread' ? await parentChannelName(guildId, info.parent_id) : null;

  // The campaign is created last so a failed lookup doesn't leave an empty one behind.
  let campaign = campaignId ? await db.get('campaigns', campaignId) : null;
  if (!campaign) campaign = await createCampaign({ name: newCampaignName });

  const channel = {
    id: info.id,
    kind,
    name: name || 'channel',
    guildId,
    guildName,
    parentId: info.parent_id || null,
    parentName,
    campaignId: campaign.id,
    addedAt: Date.now(),
    startTs: snowflakeToMs(info.id),
    ...sync.freshScanState(info.last_message_id),
  };
  await db.put('channels', channel);
  sync.notify();
  sync.pump();
  return { channel, campaign };
}

export async function removeChannel({ channelId }) {
  await db.remove('channels', channelId);
  await db.deleteMessages(channelId);
  await sync.scheduleWake();
  sync.notify();
}

export async function moveChannel({ channelId, campaignId }) {
  if (!(await db.get('campaigns', campaignId))) throw new UserError('That campaign no longer exists.');
  await db.updateChannel(channelId, (row) => {
    row.campaignId = campaignId;
    return row;
  });
  sync.notify();
}

/** Throw away what's stored for a channel and download it again from the start. */
export async function rescanChannel({ channelId }) {
  const updated = await db.updateChannel(channelId, (row) => Object.assign(row, sync.freshScanState(null)));
  if (!updated) throw new UserError('That channel is no longer in your archive.');
  await db.deleteMessages(channelId);
  await sync.clearErrorBackoff();
  sync.notify();
  sync.pump();
}

/** Resume a channel that stopped with an error. */
export async function retryChannel({ channelId }) {
  await db.updateChannel(channelId, (row) => {
    row.sync = 'queued';
    row.queuedAt = Date.now();
    row.failures = 0;
    row.error = null;
    return row;
  });
  await sync.clearErrorBackoff();
  sync.notify();
  sync.pump();
}

export async function checkNow({ campaignId }) {
  await sync.clearErrorBackoff();
  const queued = await sync.queueChecks({ force: true, campaignId: campaignId || null });
  sync.pump();
  return { queued };
}

export async function messagesPage({ channelId, afterKey, limit }) {
  const size = Math.min(Math.max(Number(limit) || 2000, 1), 5000);
  const messages = await db.getMessages(channelId, afterKey || null, size);
  return { messages, done: messages.length < size };
}

export async function getChat({ campaignId }) {
  return (await db.get('chats', campaignId)) || { campaignId, turns: [] };
}

export async function setChat({ campaignId, turns }) {
  if (!Array.isArray(turns) || turns.length === 0) {
    await db.remove('chats', campaignId);
    return;
  }
  await db.put('chats', { campaignId, turns, updatedAt: Date.now() });
}

// ---- Catalog (people, places and things per campaign) ---------------------

function emptyCatalog(campaignId) {
  return { campaignId, entities: [], through: {}, dismissed: [], builtAt: null, updatedAt: null };
}

export async function getCatalog({ campaignId }) {
  return (await db.get('catalogs', campaignId)) || emptyCatalog(campaignId);
}

/** Replace a campaign's catalog. The panel does the reading and merging; this only stores. */
export async function setCatalog({ campaignId, entities, through, builtAt, dismissed }) {
  if (!(await db.get('campaigns', campaignId))) throw new UserError('That campaign no longer exists.');
  const record = {
    campaignId,
    entities: Array.isArray(entities) ? entities : [],
    through: through && typeof through === 'object' ? through : {},
    // Names that were reviewed and deliberately left out, so they aren't proposed again.
    dismissed: Array.isArray(dismissed) ? dismissed.filter((d) => typeof d === 'string').slice(0, 5000) : [],
    builtAt: builtAt ?? null,
    updatedAt: Date.now(),
  };
  await db.put('catalogs', record);
  return record;
}

export async function clearCatalog({ campaignId }) {
  await db.remove('catalogs', campaignId);
}

export async function allCatalogs() {
  return db.getAll('catalogs');
}

// ---- The Archivist's own notes (per campaign) ------------------------------
//
// Kept in a store of their own. Rescanning a channel, building or rebuilding
// the catalog and starting a new chat do not touch it; only deleting the
// campaign, or everything, removes a campaign's notes.

function emptyNotes(campaignId) {
  return { campaignId, notes: [], updatedAt: null };
}

export async function getNotes({ campaignId }) {
  return (await db.get('notes', campaignId)) || emptyNotes(campaignId);
}

/**
 * Apply changes to a campaign's notes, in order, in one transaction.
 * @param {{ campaignId: string, ops: Array<object> }} args  ops as applyNoteOp() takes them
 * @returns {Promise<{ record: object, results: Array<{ changed: boolean, message: string }> }>}
 */
export async function applyNotes({ campaignId, ops }) {
  if (!(await db.get('campaigns', campaignId))) throw new UserError('That campaign no longer exists.');
  const results = [];
  let record = null;
  await db.update('notes', campaignId, (row) => {
    record = row || emptyNotes(campaignId);
    let notes = cleanNotes(record.notes);
    const now = Date.now();
    for (const op of Array.isArray(ops) ? ops : []) {
      const outcome = applyNoteOp(notes, op, now);
      notes = outcome.notes;
      results.push({ changed: outcome.changed, message: outcome.message });
    }
    if (!results.some((r) => r.changed)) return null;
    record = { campaignId, notes, updatedAt: now };
    return record;
  });
  return { record, results };
}

export async function allNotes() {
  return db.getAll('notes');
}

// ---- Backup import -------------------------------------------------------

/** Step 1 of an import: campaigns and channel rows. Existing rows are kept. */
export async function importMeta({ campaigns, channels, catalogs, notes }) {
  const existingCampaigns = new Set((await db.getAll('campaigns')).map((c) => c.id));
  for (const c of campaigns || []) {
    if (!c?.id || !c.name || existingCampaigns.has(c.id)) continue;
    await db.put('campaigns', { id: String(c.id), name: String(c.name).slice(0, 80), notes: String(c.notes || ''), createdAt: Number(c.createdAt) || Date.now() });
    existingCampaigns.add(c.id);
  }
  let added = 0;
  for (const c of channels || []) {
    if (!c || !isSnowflake(c.id) || !existingCampaigns.has(c.campaignId)) continue;
    if (await db.get('channels', c.id)) continue;
    await db.put('channels', {
      id: c.id,
      kind: ['text', 'thread', 'dm'].includes(c.kind) ? c.kind : 'text',
      name: String(c.name || 'channel'),
      guildId: c.guildId || null,
      guildName: c.guildName || null,
      parentId: c.parentId || null,
      parentName: c.parentName || null,
      campaignId: c.campaignId,
      addedAt: Date.now(),
      startTs: snowflakeToMs(c.id),
      ...sync.freshScanState(null),
      // An imported channel that was fully scanned stays usable right away and
      // only needs to fetch what came after the backup was made.
      sync: 'idle',
      initialDone: !!c.initialDone,
      cursor: isSnowflake(c.cursor) ? c.cursor : null,
      targetTs: Number(c.targetTs) || Date.now(),
      lastCheckedAt: Number(c.lastCheckedAt) || null,
      threads: Array.isArray(c.threads) ? c.threads.filter((t) => isSnowflake(t?.id)).map((t) => ({ id: t.id, name: String(t.name || 'thread') })) : [],
    });
    added++;
  }
  // Catalogs come along too, for campaigns that don't already have one here.
  for (const c of catalogs || []) {
    if (!c || !existingCampaigns.has(c.campaignId) || !Array.isArray(c.entities)) continue;
    if (await db.get('catalogs', c.campaignId)) continue;
    await db.put('catalogs', {
      campaignId: c.campaignId,
      entities: c.entities.filter((e) => e && typeof e.name === 'string' && typeof e.id === 'string'),
      through: c.through && typeof c.through === 'object' ? c.through : {},
      dismissed: Array.isArray(c.dismissed) ? c.dismissed.filter((d) => typeof d === 'string') : [],
      builtAt: Number(c.builtAt) || null,
      updatedAt: Number(c.updatedAt) || Date.now(),
    });
  }
  // So do the Archivist's notes, likewise only where this computer has none for the campaign.
  for (const n of notes || []) {
    if (!n || !existingCampaigns.has(n.campaignId)) continue;
    const kept = cleanNotes(n.notes);
    if (!kept.length || (await db.get('notes', n.campaignId))?.notes?.length) continue;
    await db.put('notes', { campaignId: n.campaignId, notes: kept, updatedAt: Number(n.updatedAt) || Date.now() });
  }
  return { added };
}

/** Step 2: message rows, sent in chunks. Only rows for channels we know are accepted. */
export async function importMessages({ messages }) {
  const known = new Set((await db.getAll('channels')).map((c) => c.id));
  const clean = [];
  for (const m of messages || []) {
    if (!m || !known.has(m.channelId) || !isSnowflake(m.id) || typeof m.ts !== 'number') continue;
    clean.push({ ...m, key: String(m.id).padStart(20, '0'), author: String(m.author || 'Unknown') });
  }
  await db.putMessages(clean);
  return { stored: clean.length };
}

/** Step 3: recompute counts and cursors for the channels that were touched. */
export async function importFinish({ channelIds }) {
  for (const id of channelIds || []) {
    const count = await db.countMessages(id);
    const first = await db.edgeMessage(id, 'next');
    const last = await db.edgeMessage(id, 'prev');
    await db.updateChannel(id, (row) => {
      // A new scan id tells open panels to reload this channel's messages.
      row.scanId = crypto.randomUUID();
      row.count = count;
      row.firstTs = first?.ts || null;
      row.lastTs = last?.ts || null;
      if (last) row.cursor = maxId(row.cursor, last.id);
      // A channel whose first scan never finished picks up where the backup left off.
      if (!row.initialDone) {
        row.sync = 'queued';
        row.queuedAt = Date.now();
      }
      return row;
    });
  }
  await sync.scheduleWake();
  sync.notify();
  sync.pump();
}

export async function wipeEverything() {
  await db.wipeAll();
  await chrome.storage.local.remove('guilds');
  await sync.scheduleWake();
  sync.notify();
}
