// Shared panel state: the library (from the background worker), settings
// (chrome.storage.local), and where the user currently is in Discord.

import { rpc } from './rpc.js';
import { DEFAULT_MODEL, MODELS } from './claude.js';
import { CC_MODELS, bridgeStatus, describeBridgeError, signInToClaudeCode } from './claude-code.js';

export const SETTING_DEFAULTS = {
  backend: 'subscription', // subscription (through Claude Code on this computer) | api (an Anthropic API key)
  ccModel: '', // model for the subscription path; '' lets Claude Code choose
  apiKey: '',
  model: DEFAULT_MODEL,
  readMode: 'auto', // auto | full | search
  pace: 'normal', // normal | gentle
  autoCheck: true,
  paused: false,
  activeCampaignId: null,
  catalogSort: 'mentions', // how the Catalog tab orders each category: an id from SORTS
  catalogReverse: false,
  catalogCollapsed: [], // kinds whose category is folded away in the Catalog tab
};

export const state = {
  ready: false,
  tab: 'ask',
  shown: false,
  lib: { campaigns: [], channels: [], sync: {} },
  settings: { ...SETTING_DEFAULTS },
  location: { href: '', title: '', theme: 'dark' },
  // Whether Claude Code can be reached, for the subscription path. `info` is bridgeStatus()'s result.
  bridge: { checked: false, checking: false, info: null },
  // Signing Claude Code in again. `link` is undefined until the sign-in page is known,
  // then its address, or null when Claude Code opened the page in the default browser itself.
  signIn: { active: false, link: undefined, error: null, done: false },
};

const listeners = new Set();
let scheduled = false;

export function subscribe(listener) {
  listeners.add(listener);
}

export function changed() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const listener of listeners) {
      try {
        listener(state);
      } catch (error) {
        console.error(error);
      }
    }
  });
}

export function setTab(tab) {
  state.tab = tab;
  changed();
}

let refreshing = null;
export function refreshLibrary() {
  if (!refreshing) {
    refreshing = rpc('state')
      .then((lib) => {
        state.lib = lib;
        ensureActiveCampaign();
        changed();
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

function ensureActiveCampaign() {
  const { campaigns } = state.lib;
  if (!campaigns.some((c) => c.id === state.settings.activeCampaignId)) {
    state.settings.activeCampaignId = campaigns[0]?.id || null;
  }
}

export async function saveSettings(patch) {
  Object.assign(state.settings, patch);
  changed();
  await chrome.storage.local.set(patch);
}

/** Look at the Claude Code bridge again (it starts a small helper, so not on every render). */
export async function checkBridge() {
  if (state.bridge.checking) return state.bridge.info;
  state.bridge.checking = true;
  changed();
  let info;
  try {
    info = await bridgeStatus();
  } catch (error) {
    info = { installed: false, claudeFound: false, loggedIn: false, ok: false, problem: 'broken', detail: String(error?.message || error) };
  }
  state.bridge = { checked: true, checking: false, info };
  changed();
  return info;
}

let signInStop = null;

/** Ask the background worker to open the sign-in page in a tab next to this one. */
export function openSignInPage() {
  const url = state.signIn.link;
  if (!url) return;
  rpc('signin.open', { url }).catch((error) => {
    state.signIn = { ...state.signIn, error: error.message };
    changed();
  });
}

/**
 * Sign Claude Code in again (when its sign-in has expired, or it never was
 * signed in). Opens Claude's sign-in page in a new tab and waits for Claude
 * Code to say it worked. Progress is in state.signIn.
 */
export async function startSignIn() {
  if (state.signIn.active) return;
  signInStop = new AbortController();
  state.signIn = { active: true, link: undefined, error: null, done: false };
  changed();
  try {
    await signInToClaudeCode({
      signal: signInStop.signal,
      onLink: (url) => {
        state.signIn = { ...state.signIn, link: url };
        changed();
        openSignInPage();
      },
    });
    state.signIn = { active: false, link: undefined, error: null, done: true };
  } catch (error) {
    state.signIn = { active: false, link: undefined, error: describeBridgeError(error), done: false }; // null when stopped on purpose
  }
  signInStop = null;
  changed();
  await checkBridge();
}

export function cancelSignIn() {
  signInStop?.abort();
}

/** Can the Archivist answer right now, with the way of reaching Claude that is selected? */
export function claudeReady() {
  if (state.settings.backend === 'api') return !!state.settings.apiKey;
  return !!state.bridge.info?.ok;
}

export function activeCampaign() {
  return state.lib.campaigns.find((c) => c.id === state.settings.activeCampaignId) || null;
}

export function channelsOf(campaignId) {
  return state.lib.channels.filter((c) => c.campaignId === campaignId);
}

/** 0..1 progress of a channel's first scan, estimated from message dates. */
export function scanProgress(channel) {
  if (channel.initialDone) return 1;
  const start = channel.firstTs || channel.startTs;
  const end = channel.targetTs;
  const now = channel.lastTs;
  if (!start || !end || !now || end <= start) return channel.count ? 0.05 : 0;
  return Math.min(0.99, Math.max(0.02, (now - start) / (end - start)));
}

/**
 * What Discord is showing, from the tab's address.
 * @returns {{ guildId: string|null, targets: Array<{ channelId: string, isThread: boolean }>, hint: object } | null}
 */
export function parseDiscordLocation(location) {
  const m = /^https:\/\/discord\.com\/channels\/(@me|\d{15,21})\/(\d{15,21})(?:\/threads\/(\d{15,21}))?/.exec(location.href || '');
  if (!m) return null;
  const targets = [{ channelId: m[2], isThread: false }];
  if (m[3]) targets.push({ channelId: m[3], isThread: true });
  return { guildId: m[1] === '@me' ? null : m[1], targets, hint: parseDiscordTitle(location.title) };
}

/** Discord's tab title looks like "Discord | #channel | Server". Used only as a display hint. */
export function parseDiscordTitle(title) {
  const parts = String(title || '').split(' | ').map((s) => s.trim());
  const start = parts.findIndex((p) => /Discord$/.test(p));
  if (start < 0 || parts.length < start + 2) return {};
  return { channelName: parts[start + 1] || undefined, guildName: parts[start + 2] || undefined };
}

export async function initStore() {
  const stored = await chrome.storage.local.get(Object.keys(SETTING_DEFAULTS));
  Object.assign(state.settings, SETTING_DEFAULTS, stored);
  if (!MODELS.some((m) => m.id === state.settings.model)) state.settings.model = DEFAULT_MODEL;
  if (!CC_MODELS.some((m) => m.id === state.settings.ccModel)) state.settings.ccModel = '';
  if (state.settings.backend !== 'api') state.settings.backend = 'subscription';

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let touched = false;
    for (const key of Object.keys(SETTING_DEFAULTS)) {
      if (changes[key]) {
        state.settings[key] = changes[key].newValue ?? SETTING_DEFAULTS[key];
        touched = true;
      }
    }
    if (touched) changed();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.da === 'event') refreshLibrary().catch(() => {});
    return false;
  });

  await refreshLibrary();
  state.ready = true;
  changed();
  if (state.settings.backend === 'subscription') checkBridge();

  // A slow poll keeps progress and "x min ago" fresh while the panel is visible.
  setInterval(() => {
    if (state.shown && document.visibilityState === 'visible') refreshLibrary().catch(() => {});
  }, 4000);
}
