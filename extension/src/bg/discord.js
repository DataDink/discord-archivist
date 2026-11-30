// Talking to Discord, politely.
//
// - The sign-in token is never read from the page. Instead we passively notice
//   the Authorization header on requests the Discord web app already makes. It
//   is kept in session storage only (memory; cleared when the browser closes)
//   and is only ever sent back to discord.com.
// - Requests are made by the content script inside an open Discord tab, so they
//   are ordinary same-origin requests from the user's own logged-in session.
// - Every request goes through one queue with a minimum gap between requests.
//   Nothing ever runs in parallel.

const TOKEN_KEY = 'discordToken';
const LAST_REQUEST_KEY = 'lastRequestAt';
const TAB_TIMEOUT_MS = 30000;

/** Thrown when a request can't even be attempted. `reason` is 'no-token' or 'no-tab'. */
export class DiscordUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'DiscordUnavailable';
    this.reason = reason;
  }
}

let token; // undefined = not loaded from session storage yet, null = none
const tokenListeners = new Set();

export async function getToken() {
  if (token === undefined) {
    const stored = await chrome.storage.session.get(TOKEN_KEY);
    if (token === undefined) token = stored[TOKEN_KEY] || null;
  }
  return token;
}

async function setToken(value) {
  if (token === value) return;
  token = value;
  if (value) await chrome.storage.session.set({ [TOKEN_KEY]: value });
  else await chrome.storage.session.remove(TOKEN_KEY);
  for (const listener of tokenListeners) {
    try {
      listener(value);
    } catch (error) {
      console.error(error);
    }
  }
}

export function clearToken() {
  return setToken(null);
}

export function onTokenChange(listener) {
  tokenListeners.add(listener);
}

/** Must be called synchronously at service-worker start so the listener is registered. */
export function initTokenCapture() {
  chrome.webRequest.onSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0 || details.initiator !== 'https://discord.com') return;
      const header = (details.requestHeaders || []).find((h) => h.name.toLowerCase() === 'authorization');
      const value = header?.value;
      // The web app sends the bare user token. Skip OAuth/bot style values.
      if (!value || /^(Bearer|Bot|Basic)\s/i.test(value)) return;
      if (value !== token) setToken(value).catch((error) => console.error(error));
    },
    { urls: ['https://discord.com/api/*'] },
    ['requestHeaders', 'extraHeaders'],
  );
}

async function listTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://discord.com/*' });
  return tabs
    .filter((t) => !t.discarded && t.status === 'complete')
    .sort((a, b) => Number(b.active) - Number(a.active));
}

export async function hasDiscordTab() {
  return (await listTabs()).length > 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let lastRequestAt; // undefined until loaded
let queue = Promise.resolve();

async function waitForGap(minGapMs) {
  if (lastRequestAt === undefined) {
    const stored = await chrome.storage.session.get(LAST_REQUEST_KEY);
    lastRequestAt = stored[LAST_REQUEST_KEY] || 0;
  }
  for (;;) {
    const wait = lastRequestAt + minGapMs - Date.now();
    if (wait <= 0) return;
    // Sleep in short slices so the service worker keeps getting activity.
    await sleep(Math.min(wait, 5000));
    await chrome.storage.session.get(LAST_REQUEST_KEY);
  }
}

async function performGet(path, minGapMs) {
  const currentToken = await getToken();
  if (!currentToken) throw new DiscordUnavailable('no-token');
  if (!(await hasDiscordTab())) throw new DiscordUnavailable('no-tab');

  await waitForGap(minGapMs);

  // Tabs may have changed while we waited.
  const tabs = await listTabs();
  let reachedTab = false;
  let failure = null;
  for (const tab of tabs) {
    let response;
    try {
      response = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'da:discord-get', path, token: currentToken }), TAB_TIMEOUT_MS);
    } catch (error) {
      continue; // No content script in this tab (or it didn't answer); try the next one.
    }
    if (!response) continue;
    reachedTab = true;
    lastRequestAt = Date.now();
    await chrome.storage.session.set({ [LAST_REQUEST_KEY]: lastRequestAt });
    if (response.ok) return response;
    failure = response.error || 'request failed';
    break; // The request was attempted and failed at the network level; don't repeat it elsewhere.
  }
  if (!reachedTab) throw new DiscordUnavailable('no-tab');
  return { ok: false, status: 0, error: failure, body: '' };
}

/**
 * GET a Discord API path through an open Discord tab.
 * @param {string} path        e.g. "/api/v9/channels/123/messages?limit=100&after=0"
 * @param {object} opts
 * @param {number} opts.minGapMs minimum time since the previous request (of any kind)
 * @returns {Promise<{ok: boolean, status: number, body: string, retryAfter?: string, remaining?: string, resetAfter?: string, error?: string}>}
 */
export function discordGet(path, { minGapMs }) {
  const run = queue.then(() => performGet(path, minGapMs));
  queue = run.catch(() => {});
  return run;
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
