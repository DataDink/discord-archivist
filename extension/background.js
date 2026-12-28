// Service worker entry point. It owns the local database and the sync engine,
// and answers requests from the Archivist panel.

import { initTokenCapture, onTokenChange } from './src/bg/discord.js';
import * as sync from './src/bg/sync.js';
import * as library from './src/bg/library.js';

// Listeners must be registered synchronously on every start.
initTokenCapture();
onTokenChange((token) => {
  sync.notify();
  if (token) sync.pump();
});

/**
 * Open Claude's sign-in page in a tab beside the one that asked. The address
 * comes from Claude Code by way of the bridge; only a page at Anthropic is opened.
 */
async function openSignInPage({ url }, sender) {
  let page = null;
  try {
    page = new URL(String(url));
  } catch {
    // handled below
  }
  if (!page || page.protocol !== 'https:' || !/(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(page.hostname)) {
    throw new library.UserError('That is not a Claude sign-in page, so it was not opened.');
  }
  const beside = sender?.tab ? { windowId: sender.tab.windowId, index: sender.tab.index + 1, openerTabId: sender.tab.id } : {};
  await chrome.tabs.create({ url: page.href, active: true, ...beside });
  return true;
}

const handlers = {
  state: () => library.listState(),
  'campaign.create': library.createCampaign,
  'campaign.update': library.updateCampaign,
  'campaign.delete': library.deleteCampaign,
  'channel.add': library.addChannel,
  'channel.remove': library.removeChannel,
  'channel.move': library.moveChannel,
  'channel.rescan': library.rescanChannel,
  'channel.retry': library.retryChannel,
  'sync.check': library.checkNow,
  'messages.page': library.messagesPage,
  'chat.get': library.getChat,
  'chat.set': library.setChat,
  'catalog.get': library.getCatalog,
  'catalog.set': library.setCatalog,
  'catalog.clear': library.clearCatalog,
  'catalog.all': library.allCatalogs,
  'notes.get': library.getNotes,
  'notes.apply': library.applyNotes,
  'notes.all': library.allNotes,
  'import.meta': library.importMeta,
  'import.messages': library.importMessages,
  'import.finish': library.importFinish,
  'data.wipe': library.wipeEverything,
  'signin.open': openSignInPage,
  // The panel was opened or Discord was (re)loaded: refresh stale channels and resume work.
  hello: async () => {
    await sync.autoCheck();
    sync.pump();
    return true;
  },
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.da !== 'string' || message.da === 'event') return false;
  // Only our own pages and content scripts can reach this listener, but be explicit.
  if (sender.id !== chrome.runtime.id) return false;
  const handler = handlers[message.da];
  if (!handler) {
    sendResponse({ ok: false, error: `Unknown request: ${message.da}` });
    return false;
  }
  Promise.resolve()
    .then(() => handler(message.args || {}, sender))
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => {
      if (!error?.userFacing) console.error('[Discord Archivist]', message.da, error);
      sendResponse({ ok: false, error: error?.userFacing ? error.message : `Something went wrong (${error?.message || error}).` });
    });
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.paused || changes.pace || changes.autoCheck) {
    sync.notify();
    sync.scheduleWake().then(() => sync.pump());
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'da-autocheck') sync.autoCheck().then(() => sync.pump());
  else if (alarm.name === 'da-watchdog' || alarm.name === 'da-resume') sync.pump();
});

async function injectIntoOpenDiscordTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://discord.com/*' });
  for (const tab of tabs) {
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/content.js'] }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  chrome.alarms.create('da-autocheck', { periodInMinutes: 30 });
  // Discord tabs that were already open get the Archivist without a reload.
  injectIntoOpenDiscordTabs();
  if (details.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('da-autocheck', { periodInMinutes: 30 });
});

// Toolbar button: toggle the panel on a Discord tab, or bring Discord forward.
chrome.action.onClicked.addListener(async (tab) => {
  if (tab?.id && tab.url?.startsWith('https://discord.com/')) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'da:toggle-panel' });
      return;
    } catch {
      // No content script yet (for example a tab from before install that couldn't be injected).
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/content.js'] }).catch(() => {});
      chrome.tabs.sendMessage(tab.id, { type: 'da:toggle-panel' }).catch(() => {});
      return;
    }
  }
  const existing = await chrome.tabs.query({ url: 'https://discord.com/*' });
  if (existing.length) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId != null) await chrome.windows.update(existing[0].windowId, { focused: true });
    chrome.tabs.sendMessage(existing[0].id, { type: 'da:open-panel' }).catch(() => {});
  } else {
    chrome.tabs.create({ url: 'https://discord.com/channels/@me' });
  }
});

// Pick up any work left over from before the worker was last shut down.
sync.pump();
