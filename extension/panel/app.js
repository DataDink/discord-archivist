// Panel entry point: header, tabs, and wiring between the views and the host page.

import { h, icon } from './dom.js';
import { onHostMessage, rpc, tellHost } from './rpc.js';
import { changed, initStore, refreshLibrary, saveSettings, setTab, state, subscribe } from './store.js';
import { createAskView } from './view-ask.js';
import { createCatalogView } from './view-catalog.js';
import { createLibraryView } from './view-library.js';
import { createSettingsView } from './view-settings.js';

const TABS = [
  { id: 'ask', label: 'Ask' },
  { id: 'catalog', label: 'Catalog' },
  { id: 'library', label: 'Library' },
  { id: 'settings', label: 'Settings' },
];

const app = document.getElementById('app');
const views = { ask: createAskView(), library: createLibraryView(), settings: createSettingsView() };
views.catalog = createCatalogView({
  askAbout: (question) => {
    setTab('ask');
    views.ask.prefill(question);
  },
});

const campaignSelect = h('select', {
  class: 'campaign-select',
  'aria-label': 'Campaign',
  title: 'Which campaign the Archivist reads',
  hidden: true,
  onchange: (event) => saveSettings({ activeCampaignId: event.target.value }),
});

const tabButtons = new Map();
const tabBar = h(
  'div',
  { class: 'tabs', role: 'tablist' },
  TABS.map((tab) => {
    const button = h('button', { class: 'tab', type: 'button', role: 'tab', onclick: () => setTab(tab.id) }, tab.label);
    tabButtons.set(tab.id, button);
    return button;
  }),
);

app.append(
  h(
    'header',
    { class: 'header' },
    h('div', { class: 'brand' }, icon('book', 22), h('h1', null, 'Archivist')),
    h('div', { class: 'spacer' }),
    campaignSelect,
    h('button', { class: 'icon-btn', type: 'button', title: 'Close (Esc)', 'aria-label': 'Close the Archivist', onclick: () => tellHost({ type: 'close' }) }, icon('close', 18)),
  ),
  tabBar,
  views.ask.el,
  views.catalog.el,
  views.library.el,
  views.settings.el,
);

let campaignSignature = '';

function render() {
  // Campaign picker
  const { campaigns, channels, sync } = state.lib;
  const signature = JSON.stringify([campaigns.map((c) => [c.id, c.name]), state.settings.activeCampaignId]);
  if (signature !== campaignSignature) {
    campaignSignature = signature;
    campaignSelect.replaceChildren(...campaigns.map((c) => h('option', { value: c.id, selected: c.id === state.settings.activeCampaignId }, c.name)));
    campaignSelect.hidden = campaigns.length === 0;
  }

  // Tabs
  const working = !sync.paused && channels.some((c) => c.sync === 'queued');
  for (const tab of TABS) {
    const button = tabButtons.get(tab.id);
    const selected = state.tab === tab.id;
    button.setAttribute('aria-selected', String(selected));
    views[tab.id].el.hidden = !selected;
    if (tab.id === 'library') {
      const hasDot = !!button.querySelector('.dot');
      if (working && !hasDot) button.appendChild(h('span', { class: 'dot', title: 'Syncing' }));
      else if (!working && hasDot) button.querySelector('.dot').remove();
    }
  }

  for (const view of Object.values(views)) view.update();
}

subscribe(render);

onHostMessage((message) => {
  if (message.type === 'location') {
    state.location = { href: message.href || '', title: message.title || '', theme: message.theme === 'light' ? 'light' : 'dark' };
    document.documentElement.dataset.theme = state.location.theme;
    changed();
  } else if (message.type === 'shown') {
    state.shown = true;
    refreshLibrary().catch(() => {});
    // Opening the panel is a good moment to refresh stale channels and resume any waiting work.
    rpc('hello').catch(() => {});
    views.ask.focus();
  } else if (message.type === 'hidden') {
    state.shown = false;
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented) tellHost({ type: 'close' });
});

(async () => {
  try {
    await initStore();
  } catch (error) {
    app.append(h('div', { class: 'banner warn', style: { margin: '16px' } }, icon('alert', 17), h('p', null, error.message || String(error))));
    return;
  }
  // First visit with a key but no channels: start where the next step is.
  if (state.settings.apiKey && state.lib.channels.length === 0) state.tab = 'library';
  // Opened directly in its own tab (not inside Discord): behave as always visible.
  if (window.parent === window) state.shown = true;
  changed();
  tellHost({ type: 'ready' });
})();
