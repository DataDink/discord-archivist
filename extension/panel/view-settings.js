// Settings tab: Claude connection, how gently to sync, and your data.

import { add, clear, formatCount, h, icon } from './dom.js';
import { rpc } from './rpc.js';
import { cancelSignIn, checkBridge, openSignInPage, refreshLibrary, saveSettings, startSignIn, state } from './store.js';
import { MODELS, describeError, testApiKey } from './claude.js';
import { CC_MODELS } from './claude-code.js';
import { forgetCatalogs } from './catalog.js';
import { forgetNotes } from './notes.js';
import { confirmDialog, exportDialog, toast } from './ui.js';

const KEYS_URL = 'https://platform.claude.com/settings/keys';
const CLAUDE_CODE_URL = 'https://claude.com/claude-code';
const NODE_URL = 'https://nodejs.org';
const CREDITS_URL = 'https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers';
const IMPORT_CHUNK = 2000;

/**
 * The "paste your Claude API key" form. Used on the Ask tab (first run) and here.
 * The key is checked with a free request before it is saved.
 */
export function createKeyForm({ onSaved, compact = false } = {}) {
  const input = h('input', {
    class: 'input',
    type: 'password',
    placeholder: 'sk-ant-…',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Claude API key',
  });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Save key');
  const message = h('p', { class: 'help', hidden: true });

  const form = h(
    'form',
    {
      onsubmit: async (event) => {
        event.preventDefault();
        const key = input.value.trim();
        if (!key) return;
        button.disabled = true;
        button.textContent = 'Checking…';
        message.hidden = true;
        try {
          await testApiKey(key);
          await saveSettings({ apiKey: key });
          input.value = '';
          toast('Claude is connected.');
          if (onSaved) onSaved();
        } catch (error) {
          message.hidden = false;
          message.className = 'error-text';
          message.textContent = describeError(error) || 'That key could not be checked.';
        } finally {
          button.disabled = false;
          button.textContent = 'Save key';
        }
      },
    },
    h('div', { class: 'row' }, h('div', { class: 'grow' }, input), button),
    message,
    h(
      'p',
      { class: 'help' },
      'Create a key at ',
      h('a', { href: KEYS_URL, target: '_blank', rel: 'noopener noreferrer' }, 'platform.claude.com'),
      compact
        ? '. It stays on this computer.'
        : '. It is stored only on this computer and sent only to Anthropic. API use is pay-as-you-go and billed separately from a Claude.ai subscription, though ',
      compact ? null : h('a', { href: CREDITS_URL, target: '_blank', rel: 'noopener noreferrer' }, 'some plans include API credits'),
      compact ? null : '.',
    ),
  );
  return form;
}

function link(href, text) {
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
}

/** Start signing Claude Code in again, and say so when it has worked. */
export function signInAndTell() {
  return startSignIn().then(() => {
    if (state.signIn.done) toast('Claude Code is signed in again.');
  });
}

/**
 * The button that signs Claude Code in again or, while a sign-in is under
 * way, what is happening and how to stop it. Reads state.signIn; rebuild it
 * when that changes.
 */
export function signInControls({ label = 'Sign in again', primary = false } = {}) {
  const { active, link, error } = state.signIn;
  if (active) {
    const waiting =
      link === undefined
        ? 'Starting Claude Code’s sign-in…'
        : link
          ? 'Claude’s sign-in page is open in a new tab. Approve it there; this page notices by itself.'
          : 'Claude Code opened its sign-in page in your default browser. Approve it there; this page notices by itself.';
    return h(
      'div',
      { class: 'notice soft signin' },
      h('p', null, waiting),
      h(
        'div',
        { class: 'row' },
        link ? h('button', { class: 'btn small', type: 'button', onclick: () => openSignInPage() }, 'Open the page again') : null,
        h('button', { class: 'btn small', type: 'button', onclick: () => cancelSignIn() }, 'Cancel'),
      ),
    );
  }
  return h(
    'div',
    { class: 'signin' },
    h('button', { class: `btn small${primary ? ' primary' : ''}`, type: 'button', onclick: () => signInAndTell() }, icon('person', 13), label),
    error ? h('p', { class: 'help signin-error' }, error) : null,
  );
}

/**
 * The three things the subscription path needs, with what to do about the
 * first one that is missing. Reads state.bridge and state.signIn; rebuild it
 * when either changes.
 */
export function subscriptionSetup() {
  const { checked, checking, info } = state.bridge;
  const broken = info?.problem === 'broken';
  const steps = [
    {
      done: !!info?.installed && !broken,
      title: 'Set up the bridge (one time)',
      help: broken
        ? [
            `The bridge is registered but did not start (${info.detail || 'no details'}). `,
            'Run the installer again. That is needed after moving the extension folder, and it requires ',
            link(NODE_URL, 'Node.js'),
            '.',
          ]
        : [
            'Open a terminal, type ',
            h('code', null, 'node'),
            ' and a space, drag the file ',
            h('code', null, 'install.mjs'),
            ' from this extension’s ',
            h('code', null, 'bridge'),
            ' folder into the terminal window, and press Enter. On a Mac you can double-click ',
            h('code', null, 'Install on Mac.command'),
            ' in that folder instead. Requires ',
            link(NODE_URL, 'Node.js'),
            '.',
          ],
    },
    {
      done: !!info?.claudeFound,
      title: 'Install Claude Code',
      help: ['Get it from ', link(CLAUDE_CODE_URL, 'claude.com/claude-code'), ', then run the bridge installer once more so it can find it.'],
    },
    {
      done: !!info?.loggedIn,
      title: 'Sign in to Claude Code',
      help: info?.canSignIn
        ? ['Sign in with your Claude account. This opens Claude’s sign-in page in a new tab. (Or open a terminal, run ', h('code', null, 'claude'), ', and sign in there.)']
        : ['Open a terminal, run ', h('code', null, 'claude'), ', and sign in with your Claude account.'],
      action: info?.canSignIn ? () => signInControls({ label: 'Sign in', primary: true }) : null,
    },
  ];
  const current = steps.findIndex((step) => !step.done);

  return h(
    'div',
    { class: 'setup' },
    h(
      'ol',
      null,
      steps.map((step, i) =>
        h(
          'li',
          { class: step.done ? 'done' : i === current ? 'current' : 'later' },
          h('span', { class: 'mark' }, step.done ? icon('check', 13) : String(i + 1)),
          h(
            'div',
            { class: 'grow' },
            h('div', { class: 'title' }, step.title),
            !step.done && i === current && checked ? h('p', { class: 'help' }, step.help) : null,
            !step.done && i === current && checked && step.action ? step.action() : null,
          ),
        ),
      ),
    ),
    h(
      'div',
      { class: 'row', style: { marginTop: '10px' } },
      h('button', { class: 'btn small', type: 'button', disabled: checking, onclick: () => checkBridge() }, icon('refresh', 13), checking ? 'Checking…' : 'Check again'),
      h('span', { class: 'muted', style: { fontSize: '12.5px' } }, !checked ? 'Looking for Claude Code…' : 'This page notices by itself when a step is done.'),
    ),
  );
}

async function buildBackup(report) {
  const { campaigns, channels } = await rpc('state');
  const catalogs = await rpc('catalog.all');
  const notes = await rpc('notes.all');
  const parts = [
    `{"format":"discord-archivist-backup","version":1,"exportedAt":${Date.now()},"campaigns":${JSON.stringify(campaigns)},"channels":${JSON.stringify(channels)},"catalogs":${JSON.stringify(catalogs)},"notes":${JSON.stringify(notes)},"messages":[`,
  ];
  let count = 0;
  for (const channel of channels) {
    let afterKey = null;
    for (;;) {
      const { messages, done } = await rpc('messages.page', { channelId: channel.id, afterKey, limit: 4000 });
      for (const m of messages) parts.push(`${count++ ? ',' : ''}${JSON.stringify(m)}`);
      report(`Collecting messages… ${formatCount(count)}`);
      if (done || !messages.length) break;
      afterKey = messages[messages.length - 1].key;
    }
  }
  parts.push(']}');
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    blob: new Blob(parts, { type: 'application/json' }),
    filename: `discord-archivist-backup-${stamp}.json`,
    summary: `Ready: ${campaigns.length} campaign${campaigns.length === 1 ? '' : 's'}, ${channels.length} channel${channels.length === 1 ? '' : 's'}, ${formatCount(count)} messages. Your API key is not included.`,
  };
}

async function importBackup(file, report) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error("That file isn't a readable backup.");
  }
  if (data?.format !== 'discord-archivist-backup' || !Array.isArray(data.channels) || !Array.isArray(data.messages)) {
    throw new Error("That file isn't a Discord Archivist backup.");
  }
  report('Adding campaigns and channels…');
  await rpc('import.meta', { campaigns: data.campaigns || [], channels: data.channels, catalogs: Array.isArray(data.catalogs) ? data.catalogs : [], notes: Array.isArray(data.notes) ? data.notes : [] });
  let stored = 0;
  for (let i = 0; i < data.messages.length; i += IMPORT_CHUNK) {
    const result = await rpc('import.messages', { messages: data.messages.slice(i, i + IMPORT_CHUNK) });
    stored += result.stored;
    report(`Importing messages… ${formatCount(Math.min(i + IMPORT_CHUNK, data.messages.length))} of ${formatCount(data.messages.length)}`);
  }
  await rpc('import.finish', { channelIds: data.channels.map((c) => c.id) });
  forgetCatalogs();
  forgetNotes();
  await refreshLibrary();
  return stored;
}

export function createSettingsView() {
  const scroll = h('div', { class: 'scroll' });
  const el = h('section', { class: 'view', hidden: true }, scroll);
  let lastSignature = '';
  let replacingKey = false;
  // Import progress lives here (not in the DOM) so it survives a re-render.
  let importStatus = null;
  let importStatusEl = null;

  function setImportStatus(text, cls) {
    importStatus = { text, cls };
    if (importStatusEl) importStatusEl.replaceChildren(h('p', { class: cls }, text));
  }

  function claudeCard() {
    const { backend, apiKey, model, ccModel, readMode } = state.settings;
    const subscription = backend !== 'api';
    const card = h(
      'div',
      { class: 'card' },
      h('h2', null, 'Claude'),
      h(
        'label',
        { class: 'field' },
        h('span', null, 'Answer with'),
        h(
          'select',
          {
            'aria-label': 'Answer with',
            onchange: async (event) => {
              await saveSettings({ backend: event.target.value });
              if (event.target.value === 'subscription') checkBridge();
            },
          },
          h('option', { value: 'subscription', selected: subscription }, 'My Claude subscription (through Claude Code)'),
          h('option', { value: 'api', selected: !subscription }, 'An Anthropic API key'),
        ),
      ),
    );

    if (subscription) {
      const info = state.bridge.info;
      if (info?.ok) {
        const plan = info.plan ? `${info.plan[0].toUpperCase()}${info.plan.slice(1)} plan` : info.method === 'claude.ai' ? 'Claude subscription' : 'signed in';
        add(
          card,
          h(
            'div',
            { class: 'row', style: { marginTop: '10px' } },
            h('span', { class: 'grow ok-inline' }, icon('check', 15), ` Connected: Claude Code${info.version ? ` ${info.version}` : ''}, ${plan}`),
            h('button', { class: 'btn small', type: 'button', disabled: state.bridge.checking, onclick: () => checkBridge() }, state.bridge.checking ? 'Checking…' : 'Check again'),
          ),
          info.method && info.method !== 'claude.ai'
            ? h('p', { class: 'help' }, 'Note: Claude Code on this computer is signed in with an API account, not a Claude subscription, so questions are billed to that account.')
            : null,
          // A sign-in that has expired still shows as connected here; it only fails when a question is asked.
          info.canSignIn
            ? h(
                'div',
                { style: { marginTop: '10px' } },
                signInControls(),
                state.signIn.active ? null : h('p', { class: 'help' }, 'For when answers stop because Claude Code’s sign-in has expired. It opens Claude’s sign-in page in a new tab and finishes by itself.'),
              )
            : h('p', { class: 'help' }, ['If Claude Code’s sign-in expires, open a terminal, run ', h('code', null, 'claude'), ' and sign in again.']),
        );
      } else {
        add(card, h('div', { style: { marginTop: '10px' } }), subscriptionSetup());
      }
      const current = CC_MODELS.find((m) => m.id === ccModel) || CC_MODELS[0];
      add(
        card,
        h(
          'label',
          { class: 'field' },
          h('span', null, 'Model'),
          h('select', { 'aria-label': 'Model', onchange: (event) => saveSettings({ ccModel: event.target.value }) }, CC_MODELS.map((m) => h('option', { value: m.id, selected: m.id === ccModel }, m.label))),
        ),
        h('p', { class: 'help' }, `${current.note} Questions count toward your plan’s usage limits, the same as using Claude Code yourself.`),
      );
    } else {
      if (apiKey && !replacingKey) {
        add(
          card,
          h(
            'div',
            { class: 'row', style: { marginTop: '10px' } },
            h('span', { class: 'grow' }, icon('key', 15), ` Key saved (…${apiKey.slice(-4)})`),
            h(
              'button',
              {
                class: 'btn small',
                type: 'button',
                onclick: () => {
                  replacingKey = true;
                  rebuild();
                },
              },
              'Replace',
            ),
            h(
              'button',
              {
                class: 'btn small danger',
                type: 'button',
                onclick: async () => {
                  const ok = await confirmDialog({ title: 'Remove the API key?', body: 'The Archivist will stop answering until you add a key again. Your archive is not affected.', confirmLabel: 'Remove', danger: true });
                  if (ok) await saveSettings({ apiKey: '' });
                },
              },
              'Remove',
            ),
          ),
        );
      } else {
        add(
          card,
          h('div', { style: { marginTop: '10px' } }),
          createKeyForm({
            onSaved: () => {
              replacingKey = false;
              rebuild();
            },
          }),
        );
      }
      const current = MODELS.find((m) => m.id === model);
      add(
        card,
        h(
          'label',
          { class: 'field' },
          h('span', null, 'Model'),
          h('select', { 'aria-label': 'Model', onchange: (event) => saveSettings({ model: event.target.value }) }, MODELS.map((m) => h('option', { value: m.id, selected: m.id === model }, m.label))),
        ),
        h('p', { class: 'help' }, current ? current.note : ''),
      );
    }

    const heavier = subscription ? 'use noticeably more of your usage limits' : 'cost noticeably more';
    add(
      card,
      h(
        'label',
        { class: 'field' },
        h('span', null, 'How the Archivist reads'),
        h(
          'select',
          { 'aria-label': 'How the Archivist reads', onchange: (event) => saveSettings({ readMode: event.target.value }) },
          h('option', { value: 'auto', selected: readMode === 'auto' }, 'Automatic (recommended)'),
          h('option', { value: 'full', selected: readMode === 'full' }, 'Always read the whole campaign'),
          h('option', { value: 'search', selected: readMode === 'search' }, 'Always search for the relevant parts'),
        ),
      ),
      h(
        'p',
        { class: 'help' },
        readMode === 'full'
          ? `Most thorough. Every question sends the entire campaign, so large archives ${heavier} per question.`
          : readMode === 'search'
            ? 'Lightest. Claude looks up only the passages it needs, which can miss things on broad questions.'
            : 'Small campaigns are read in full for the best recall. Large ones are searched, to keep each question fast and light.',
      ),
    );
    return card;
  }

  function syncCard() {
    const { pace, autoCheck, paused } = state.settings;
    return h(
      'div',
      { class: 'card' },
      h('h2', null, 'Syncing with Discord'),
      h(
        'label',
        { class: 'field' },
        h('span', null, 'Pace'),
        h(
          'select',
          { onchange: (event) => saveSettings({ pace: event.target.value }) },
          h('option', { value: 'normal', selected: pace !== 'gentle' }, 'Normal: one request about every 3 seconds'),
          h('option', { value: 'gentle', selected: pace === 'gentle' }, 'Extra gentle: one request about every 6 seconds'),
        ),
      ),
      h('p', { class: 'help' }, 'Each request fetches up to 100 messages. Requests are never sent in parallel, and the Archivist backs off whenever Discord asks.'),
      h(
        'label',
        { class: 'check' },
        h('input', { type: 'checkbox', checked: !!autoCheck, onchange: (event) => saveSettings({ autoCheck: event.target.checked }) }),
        h('span', null, 'Check archived channels for new messages about once an hour', h('br'), h('span', { class: 'muted', style: { fontSize: '12.5px' } }, 'Only while Discord is open. One small request per channel.')),
      ),
      h(
        'label',
        { class: 'check' },
        h('input', { type: 'checkbox', checked: !!paused, onchange: (event) => saveSettings({ paused: event.target.checked }) }),
        h('span', null, 'Pause all syncing'),
      ),
    );
  }

  function dataCard() {
    const fileInput = h('input', {
      type: 'file',
      accept: '.json,application/json',
      hidden: true,
      onchange: async (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        setImportStatus('Reading the file…', 'help');
        try {
          const stored = await importBackup(file, (text) => setImportStatus(text, 'help'));
          setImportStatus(`Imported ${formatCount(stored)} messages.`, 'ok-text');
        } catch (error) {
          setImportStatus(error.message || String(error), 'error-text');
        }
      },
    });
    importStatusEl = h('div', null, importStatus ? h('p', { class: importStatus.cls }, importStatus.text) : null);
    const total = state.lib.channels.reduce((sum, c) => sum + (c.count || 0), 0);

    return h(
      'div',
      { class: 'card' },
      h('h2', null, 'Your data'),
      h('p', { class: 'muted' }, `${formatCount(total)} messages from ${state.lib.channels.length} channel${state.lib.channels.length === 1 ? '' : 's'} are stored on this computer.`),
      h(
        'div',
        { class: 'row wrap', style: { marginTop: '10px' } },
        h('button', { class: 'btn', type: 'button', onclick: () => exportDialog({ title: 'Back up the archive', job: buildBackup }) }, icon('download', 14), 'Back up'),
        h('label', { class: 'btn', tabindex: '0', role: 'button' }, icon('upload', 14), 'Restore from backup', fileInput),
      ),
      importStatusEl,
      h('p', { class: 'help' }, 'A backup is one file with everything archived so far. Someone else in your group can restore it instead of scanning the same channels again.'),
      h('p', { class: 'help' }, "It also holds each campaign's catalog, your notes for the Archivist and the Archivist's own notes (both are in the Library tab), so look those over before passing a backup on. Saved chats are not included."),
      h(
        'div',
        { style: { marginTop: '14px' } },
        h(
          'button',
          {
            class: 'btn danger',
            type: 'button',
            onclick: async () => {
              const ok = await confirmDialog({
                title: 'Delete everything?',
                body: "All campaigns, archived messages, catalogs, saved chats and the Archivist's own notes will be deleted from this computer. Nothing changes in Discord. Your API key and settings are kept.",
                confirmLabel: 'Delete everything',
                danger: true,
              });
              if (!ok) return;
              try {
                await rpc('data.wipe');
                forgetCatalogs();
                forgetNotes();
                await refreshLibrary();
                toast('Archive deleted.');
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          },
          icon('trash', 14),
          'Delete all archived data',
        ),
      ),
    );
  }

  function aboutCard() {
    return h(
      'div',
      { class: 'card' },
      h('h2', null, 'What this does, plainly'),
      h(
        'ul',
        { class: 'facts' },
        h('li', null, 'Reads only the channels you add, using your own Discord sign-in in this browser. It never posts, reacts, or changes anything.'),
        h('li', null, 'Stores the archive on this computer only.'),
        h('li', null, 'When you ask a question, the relevant archive text is sent to Anthropic so Claude can answer: through Claude Code on this computer if you use your subscription, or directly with your API key. It goes nowhere else.'),
        h('li', null, "Discord's terms don't allow automated use of a personal account. This reads slowly and politely, but use it at your own discretion, and let your group know their messages are being archived."),
      ),
      h('p', { class: 'help' }, `Discord Archivist ${chrome.runtime.getManifest().version}`),
    );
  }

  function rebuild() {
    const top = scroll.scrollTop;
    clear(scroll);
    add(scroll, claudeCard(), syncCard(), dataCard(), aboutCard());
    scroll.scrollTop = top;
  }

  function update() {
    if (state.tab !== 'settings') return;
    const s = state.settings;
    const signature = JSON.stringify([s.backend, s.ccModel, state.bridge, state.signIn, s.apiKey, s.model, s.readMode, s.pace, s.autoCheck, s.paused, state.lib.channels.length, state.lib.channels.reduce((sum, c) => sum + (c.count || 0), 0)]);
    if (signature === lastSignature) return;
    // Leave the key field alone while someone is typing in it.
    const focused = document.activeElement;
    if (focused && focused.tagName === 'INPUT' && focused.type === 'password' && el.contains(focused) && lastSignature) return;
    lastSignature = signature;
    rebuild();
  }

  return { el, update };
}
