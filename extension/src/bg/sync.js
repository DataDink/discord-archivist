// The sync engine: downloads channel history slowly, one request at a time.
//
// A channel is scanned oldest -> newest with a single cursor (the newest message
// id stored so far). The first scan and later "anything new?" checks are the
// same operation: ask for up to 100 messages after the cursor. Because history
// rarely changes, nothing already stored is ever requested again.
//
// Being a good citizen:
//   - one request every few seconds (see PACE_MS), never in parallel
//   - Discord's rate-limit headers and 429 responses are obeyed, with extra margin
//   - repeated rate limits slow everything down and then pause for a long while
//   - a lost sign-in, missing access, or server errors stop the work instead of retrying hard

import * as db from './db.js';
import { discordGet, DiscordUnavailable, clearToken, getToken, parseJson } from './discord.js';
import { slimMessage } from '../shared/messages.js';
import { compareIds, snowflakeToMs } from '../shared/snowflake.js';

export const PAGE_SIZE = 100;
export const PACE_MS = { gentle: 6000, normal: 3000 };
const JITTER = 0.2; // +/- 20% so requests aren't metronomic
const AUTO_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const SHORT_HOLD_MS = 20000; // holds shorter than this are simply waited out in place
const MAX_FAILURES = 5;
const LONG_RATE_LIMIT_HOLD_MS = 15 * 60 * 1000;

const HOLD_KEY = 'syncHold';

export const DEFAULT_SETTINGS = { pace: 'normal', autoCheck: true, paused: false };

let running = false;
let activeChannelId = null;
let blocked = null; // 'no-token' | 'no-tab' | null
let notifyTimer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function getSettings() {
  const stored = await chrome.storage.local.get(['pace', 'autoCheck', 'paused']);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function getHold() {
  const stored = await chrome.storage.session.get(HOLD_KEY);
  return { until: 0, reason: null, strikes: 0, paceFactor: 1, ...(stored[HOLD_KEY] || {}) };
}

async function setHold(patch) {
  const next = { ...(await getHold()), ...patch };
  await chrome.storage.session.set({ [HOLD_KEY]: next });
  return next;
}

/** Tell any open panel that something changed (throttled). */
export function notify() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    chrome.runtime.sendMessage({ da: 'event', kind: 'state' }).catch(() => {});
  }, 400);
}

export async function getStatus() {
  const [hold, settings, token] = await Promise.all([getHold(), getSettings(), getToken()]);
  const now = Date.now();
  return {
    running,
    activeChannelId,
    blocked: !token ? 'no-token' : blocked === 'no-token' ? null : blocked,
    holdUntil: hold.until > now ? hold.until : 0,
    holdReason: hold.until > now ? hold.reason : null,
    paused: !!settings.paused,
    pace: settings.pace,
  };
}

function pickNext(channels) {
  const queued = channels.filter((c) => c.sync === 'queued');
  // Quick "anything new?" checks go before long first-time scans.
  queued.sort((a, b) => Number(!!b.initialDone) - Number(!!a.initialDone) || (a.queuedAt || 0) - (b.queuedAt || 0));
  return queued[0] || null;
}

function paceFor(settings, hold) {
  const base = (PACE_MS[settings.pace] || PACE_MS.normal) * (hold.paceFactor || 1);
  return Math.round(base * (1 - JITTER + Math.random() * 2 * JITTER));
}

async function guildRoles(guildId) {
  if (!guildId) return null;
  const stored = await chrome.storage.local.get('guilds');
  return stored.guilds?.[guildId]?.roles || null;
}

async function failChannel(channel, code, message) {
  await db.updateChannel(channel.id, (row) => {
    if (row.scanId !== channel.scanId) return row;
    row.sync = 'error';
    row.error = { code, message, at: Date.now() };
    return row;
  });
}

/**
 * Run one request for one channel.
 * @returns {'continue'|'stop'}
 */
async function step(channel, settings) {
  const hold = await getHold();
  const path = `/api/v9/channels/${channel.id}/messages?limit=${PAGE_SIZE}&after=${channel.cursor || '0'}`;

  let res;
  try {
    res = await discordGet(path, { minGapMs: paceFor(settings, hold) });
  } catch (error) {
    if (error instanceof DiscordUnavailable) {
      blocked = error.reason;
      return 'stop';
    }
    throw error;
  }
  blocked = null;

  if (res.status === 200) {
    const raw = parseJson(res.body);
    if (!Array.isArray(raw)) return transientFailure(channel, 'Discord sent an unexpected response.');

    raw.sort((a, b) => compareIds(a.id, b.id));
    const roles = await guildRoles(channel.guildId);
    const records = raw.map((m) => slimMessage(m, channel.id, roles)).filter(Boolean);
    const threads = raw.filter((m) => m.thread?.id).map((m) => ({ id: m.thread.id, name: m.thread.name || 'thread' }));
    const newestId = raw.length ? raw[raw.length - 1].id : null;
    const reachedPresent = raw.length < PAGE_SIZE;
    const now = Date.now();

    await db.putMessagesAndUpdateChannel(channel.id, records, (row) => {
      // The channel was removed or reset while this request was in flight: discard the page.
      if (row.scanId !== channel.scanId) return null;
      if (newestId) row.cursor = newestId;
      row.count = (row.count || 0) + records.length;
      if (records.length) {
        if (!row.firstTs) row.firstTs = records[0].ts;
        row.lastTs = records[records.length - 1].ts;
      }
      if (threads.length) {
        const known = new Map((row.threads || []).map((t) => [t.id, t]));
        for (const t of threads) known.set(t.id, t);
        row.threads = [...known.values()];
      }
      row.failures = 0;
      row.error = null;
      if (reachedPresent) {
        row.sync = 'idle';
        row.initialDone = true;
        row.lastCheckedAt = now;
      }
      return row;
    });

    const patch = { strikes: 0 };
    // If Discord says this route's budget is used up, wait for it to refill (plus a little).
    if (res.remaining === '0' && Number(res.resetAfter) > 0) {
      patch.until = now + Number(res.resetAfter) * 1000 + 1000;
      patch.reason = 'cooldown';
    }
    await setHold(patch);
    notify();
    return 'continue';
  }

  if (res.status === 429) {
    const body = parseJson(res.body);
    const retryAfterSec = Number(body?.retry_after) || Number(res.retryAfter) || 5;
    const strikes = (hold.strikes || 0) + 1;
    const wait = strikes >= 3 ? LONG_RATE_LIMIT_HOLD_MS : Math.max(30000, retryAfterSec * 2000 + 10000);
    await setHold({
      until: Date.now() + wait,
      reason: 'rate-limited',
      strikes,
      paceFactor: Math.min(4, (hold.paceFactor || 1) * 2),
    });
    return 'stop';
  }

  if (res.status === 401) {
    await clearToken();
    blocked = 'no-token';
    return 'stop';
  }

  if (res.status === 403 || res.status === 404) {
    await failChannel(
      channel,
      res.status,
      res.status === 403
        ? "Discord says the signed-in account can't read this channel."
        : "Discord can't find this channel any more.",
    );
    notify();
    return 'continue';
  }

  return transientFailure(channel, res.status ? `Discord returned an error (${res.status}).` : 'Network problem reaching Discord.');
}

async function transientFailure(channel, message) {
  let failures = 0;
  await db.updateChannel(channel.id, (row) => {
    if (row.scanId !== channel.scanId) return row;
    row.failures = (row.failures || 0) + 1;
    failures = row.failures;
    if (failures >= MAX_FAILURES) {
      row.sync = 'error';
      row.error = { code: 'failed', message: `${message} Gave up after ${MAX_FAILURES} tries.`, at: Date.now() };
    }
    return row;
  });
  if (failures >= MAX_FAILURES) {
    notify();
    return 'continue';
  }
  const wait = Math.min(10 * 60 * 1000, 30000 * 2 ** Math.max(0, failures - 1));
  await setHold({ until: Date.now() + wait, reason: 'error-backoff' });
  return 'stop';
}

/** Work through queued channels until there is nothing to do or we have to wait. */
export async function pump() {
  if (running) return;
  running = true;
  let watchdogSet = false;
  try {
    for (;;) {
      const settings = await getSettings();
      if (settings.paused) break;

      const hold = await getHold();
      const remaining = hold.until - Date.now();
      if (remaining > SHORT_HOLD_MS) break;
      if (remaining > 0) {
        await sleep(remaining);
        continue;
      }

      const channel = pickNext(await db.getAll('channels'));
      if (!channel) break;

      // If the browser shuts this worker down mid-scan, this alarm restarts it.
      if (!watchdogSet) {
        watchdogSet = true;
        chrome.alarms.create('da-watchdog', { periodInMinutes: 1 });
      }

      if (activeChannelId !== channel.id) {
        activeChannelId = channel.id;
        notify();
      }
      if ((await step(channel, settings)) === 'stop') break;
    }
  } catch (error) {
    console.error('[Discord Archivist] sync error', error);
    await setHold({ until: Date.now() + 60000, reason: 'error-backoff' });
  } finally {
    running = false;
    activeChannelId = null;
    await scheduleWake();
    notify();
  }
}

/** Make sure something wakes the service worker up while work remains. */
export async function scheduleWake() {
  const [channels, settings, hold] = await Promise.all([db.getAll('channels'), getSettings(), getHold()]);
  const pending = channels.some((c) => c.sync === 'queued');
  if (pending && !settings.paused) {
    if (hold.until > Date.now()) chrome.alarms.create('da-resume', { when: hold.until + 500 });
    chrome.alarms.create('da-watchdog', { periodInMinutes: 1 });
  } else {
    chrome.alarms.clear('da-watchdog');
  }
}

/**
 * Queue "anything new?" checks for channels that finished their first scan.
 * @param {object} [opts]
 * @param {boolean} [opts.force]      ignore the once-an-hour limit (a manual click)
 * @param {string} [opts.campaignId] only this campaign
 */
export async function queueChecks({ force = false, campaignId = null } = {}) {
  const now = Date.now();
  const channels = await db.getAll('channels');
  let queued = 0;
  for (const c of channels) {
    if (!c.initialDone) continue;
    if (campaignId && c.campaignId !== campaignId) continue;
    // A manual check also retries channels that previously errored.
    if (!(c.sync === 'idle' || (force && c.sync === 'error'))) continue;
    if (!force && now - (c.lastCheckedAt || 0) < AUTO_CHECK_INTERVAL_MS) continue;
    await db.updateChannel(c.id, (row) => {
      row.sync = 'queued';
      row.queuedAt = now;
      row.failures = 0;
      row.error = null;
      return row;
    });
    queued++;
  }
  if (queued) notify();
  return queued;
}

/** Hourly-ish background refresh, only when enabled and only while Discord is open. */
export async function autoCheck() {
  const settings = await getSettings();
  if (!settings.autoCheck || settings.paused) return;
  await queueChecks();
}

/** A manual "try again" clears any waiting period that came from errors (not from rate limits). */
export async function clearErrorBackoff() {
  const hold = await getHold();
  if (hold.reason === 'error-backoff') await setHold({ until: 0, reason: null });
}

export async function isRateLimited() {
  const hold = await getHold();
  return hold.reason === 'rate-limited' && hold.until > Date.now() ? hold.until : 0;
}

export async function noteRateLimit(retryAfterSec) {
  const hold = await getHold();
  await setHold({
    until: Date.now() + Math.max(30000, (Number(retryAfterSec) || 5) * 2000 + 10000),
    reason: 'rate-limited',
    strikes: (hold.strikes || 0) + 1,
    paceFactor: Math.min(4, (hold.paceFactor || 1) * 2),
  });
}

/** Fields for a freshly added (or reset) channel's scan state. */
export function freshScanState(lastMessageId) {
  return {
    sync: 'queued',
    queuedAt: Date.now(),
    scanId: crypto.randomUUID(),
    initialDone: false,
    cursor: null,
    count: 0,
    firstTs: null,
    lastTs: null,
    targetTs: snowflakeToMs(lastMessageId) || Date.now(),
    lastCheckedAt: null,
    failures: 0,
    error: null,
    threads: [],
  };
}
