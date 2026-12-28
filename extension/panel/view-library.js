// Library tab: add the channel on screen, see scan progress, organise campaigns.

import { add, clear, formatCount, formatDate, formatDuration, h, icon, timeAgo } from './dom.js';
import { rpc } from './rpc.js';
import { channelsOf, parseDiscordLocation, refreshLibrary, saveSettings, scanProgress, setTab, state } from './store.js';
import { confirmDialog, exportDialog, promptDialog, toast } from './ui.js';
import { fullTranscript, loadArchive, readyChannels, renderOverview } from './archive.js';
import { applyNoteOps, cachedNotes, loadNotes } from './notes.js';
import { dayKey } from '../src/shared/transcript.js';

const NEW_CAMPAIGN = '__new__';
const MAX_THREADS_SHOWN = 25;

function kindIcon(channel) {
  return icon(channel.kind === 'thread' ? 'thread' : channel.kind === 'dm' ? 'person' : 'hash', 15);
}

function whereText(channel) {
  if (channel.kind === 'thread') return `Thread${channel.parentName ? ` in #${channel.parentName}` : ''}${channel.guildName ? ` · ${channel.guildName}` : ''}`;
  if (channel.kind === 'dm') return 'Direct messages';
  return channel.guildName || '';
}

function isTextEntry(el) {
  return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text'));
}

export function createLibraryView() {
  const scroll = h('div', { class: 'scroll' });
  const el = h('section', { class: 'view', hidden: true }, scroll);

  const ui = {
    openChannels: new Set(),
    openNotes: new Set(),
    openOwnNotes: new Set(), // campaigns whose list of the Archivist's own notes is unfolded
    addChoice: null,
    addName: null,
    adding: null, // channel id currently being added
    draftNotes: new Map(), // campaignId -> text not yet saved
  };
  const noteTimers = new Map();
  let lastSignature = '';
  let deferred = false;

  async function run(action, successMessage) {
    try {
      const result = await action();
      if (successMessage) toast(successMessage);
      await refreshLibrary();
      return result;
    } catch (error) {
      toast(error.message || String(error), 'error');
      return undefined;
    }
  }

  // ---- Sync banner --------------------------------------------------------

  function banner({ iconName, spin, warn, title, sub, action }) {
    const glyph = icon(iconName, 17);
    if (spin) glyph.classList.add('spin');
    return h(
      'div',
      { class: `banner${warn ? ' warn' : ''}` },
      glyph,
      h('div', { class: 'grow' }, h('p', null, title), sub ? h('p', { class: 'sub' }, sub) : null),
      action || null,
    );
  }

  function syncBanner() {
    const { sync, channels } = state.lib;
    const pending = channels.filter((c) => c.sync === 'queued');
    if (sync.paused) {
      return banner({
        iconName: 'pause',
        title: 'Syncing with Discord is paused.',
        sub: pending.length ? `${pending.length} channel${pending.length === 1 ? ' is' : 's are'} waiting.` : 'Nothing will be downloaded until you resume.',
        action: h('button', { class: 'btn small', type: 'button', onclick: () => saveSettings({ paused: false }) }, 'Resume'),
      });
    }
    if (!pending.length) return null;
    const pauseButton = h('button', { class: 'btn small', type: 'button', onclick: () => saveSettings({ paused: true }) }, 'Pause');
    if (sync.blocked === 'no-token') {
      return banner({
        iconName: 'clock',
        title: 'Waiting to see your Discord sign-in.',
        sub: 'Click any channel in Discord and scanning will start by itself.',
      });
    }
    if (sync.holdReason === 'rate-limited') {
      return banner({
        iconName: 'alert',
        warn: true,
        title: 'Discord asked us to slow down.',
        sub: `Taking a break and then continuing more slowly. Resuming in about ${formatDuration(sync.holdUntil - Date.now())}.`,
        action: pauseButton,
      });
    }
    if (sync.holdReason === 'error-backoff') {
      return banner({
        iconName: 'alert',
        warn: true,
        title: 'Having trouble reaching Discord.',
        sub: `Trying again in about ${formatDuration(sync.holdUntil - Date.now())}.`,
        action: pauseButton,
      });
    }
    const active = channels.find((c) => c.id === sync.activeChannelId) || pending[0];
    const firstScan = !active.initialDone;
    return banner({
      iconName: 'refresh',
      spin: true,
      title: firstScan ? `Scanning ${active.kind === 'dm' ? '' : '#'}${active.name}…` : 'Checking for new messages…',
      sub: firstScan
        ? `Slow on purpose, to go easy on Discord. It keeps going while a Discord tab is open${pending.length > 1 ? `; ${pending.length - 1} more waiting` : ''}.`
        : null,
      action: pauseButton,
    });
  }

  // ---- "On your screen now" -------------------------------------------------

  function defaultCampaignName(hint) {
    return hint?.guildName || 'My campaign';
  }

  async function addChannel(channelId, campaignId, newCampaignName, hint) {
    if (ui.adding) return;
    ui.adding = channelId;
    rebuild();
    const result = await run(() => rpc('channel.add', { channelId, campaignId, newCampaignName, hint }));
    ui.adding = null;
    if (result) {
      ui.addChoice = result.campaign.id;
      ui.addName = null;
      toast('Added. The first scan has started and will take a while.');
      await saveSettings({ activeCampaignId: result.campaign.id });
    }
    rebuild();
  }

  function addControls(target, hint) {
    const { campaigns } = state.lib;
    let choice = ui.addChoice;
    if (choice !== NEW_CAMPAIGN && !campaigns.some((c) => c.id === choice)) {
      choice = campaigns.some((c) => c.id === state.settings.activeCampaignId) ? state.settings.activeCampaignId : campaigns[0]?.id || NEW_CAMPAIGN;
    }
    const isNew = choice === NEW_CAMPAIGN;
    const name = ui.addName ?? defaultCampaignName(hint);
    const busy = ui.adding === target.channelId;

    const nameInput = isNew
      ? h('input', {
          class: 'input',
          type: 'text',
          maxlength: 80,
          value: name,
          placeholder: 'Campaign name',
          'aria-label': 'New campaign name',
          oninput: (event) => {
            ui.addName = event.target.value;
          },
        })
      : null;

    const select = campaigns.length
      ? h(
          'select',
          {
            'aria-label': 'Add to campaign',
            onchange: (event) => {
              ui.addChoice = event.target.value;
              rebuild();
            },
          },
          campaigns.map((c) => h('option', { value: c.id, selected: c.id === choice }, c.name)),
          h('option', { value: NEW_CAMPAIGN, selected: isNew }, '+ New campaign…'),
        )
      : null;

    const button = h(
      'button',
      {
        class: 'btn primary',
        type: 'button',
        disabled: !!ui.adding,
        onclick: () => {
          const typed = (nameInput ? nameInput.value : '').trim();
          if (isNew && !typed) {
            toast('Give the new campaign a name first.', 'error');
            return;
          }
          addChannel(target.channelId, isNew ? null : choice, isNew ? typed : null, { guildName: hint?.guildName });
        },
      },
      busy ? 'Adding…' : 'Add to archive',
    );

    return [
      select ? h('div', { class: 'add-row' }, select, isNew ? null : button) : null,
      isNew ? h('div', { class: 'add-row' }, nameInput, button) : null,
    ];
  }

  function onScreenCard() {
    const card = h('div', { class: 'card on-screen' }, h('h2', null, 'On your screen now'));
    const loc = parseDiscordLocation(state.location);
    if (!loc) {
      add(card, h('p', { class: 'muted' }, 'Open a channel in Discord and it will show up here, ready to add to your archive.'));
      return card;
    }
    let offeredAdd = false;
    for (const target of loc.targets) {
      const existing = state.lib.channels.find((c) => c.id === target.channelId);
      if (existing) {
        const campaign = state.lib.campaigns.find((c) => c.id === existing.campaignId);
        add(card, 
          h(
            'div',
            { class: 'target' },
            kindIcon(existing),
            h('span', { class: 'grow' }, existing.name),
            h('span', { class: 'muted', style: { fontWeight: '400', fontSize: '12.5px' } }, icon('check', 14), ` in ${campaign ? campaign.name : 'your archive'}`),
          ),
        );
        continue;
      }
      const isSplitThread = target.isThread;
      const rawName = !isSplitThread && loc.targets.length === 1 ? loc.hint.channelName : null;
      const label = isSplitThread ? 'The thread you have open' : rawName ? rawName.replace(/^[#@]/, '') : 'This channel';
      add(card, 
        h('div', { class: 'target' }, icon(isSplitThread ? 'thread' : loc.guildId ? 'hash' : 'person', 15), h('span', { class: 'grow' }, label), loc.hint.guildName && !isSplitThread ? h('span', { class: 'muted', style: { fontWeight: '400', fontSize: '12.5px' } }, loc.hint.guildName) : null),
        addControls(target, loc.hint),
      );
      offeredAdd = true;
    }
    if (offeredAdd) {
      add(card, h('p', { class: 'help' }, 'The first scan is slow on purpose (roughly 2,000 messages a minute). After that, only new messages are fetched.'));
    }
    return card;
  }

  // ---- Campaigns ------------------------------------------------------------

  function channelStatus(channel, active) {
    if (channel.sync === 'error') return { text: 'Needs attention', cls: 'err' };
    if (!channel.initialDone) {
      if (channel.sync === 'queued' && channel.count) return { text: `${Math.round(scanProgress(channel) * 100)}% · ${formatCount(channel.count)} so far`, cls: '' };
      return { text: channel.sync === 'queued' && active ? 'Starting…' : 'Waiting to scan', cls: '' };
    }
    if (channel.sync === 'queued') return { text: 'Checking for new…', cls: '' };
    return { text: `${formatCount(channel.count)} messages`, cls: 'ok' };
  }

  function channelItem(channel, campaign) {
    const open = ui.openChannels.has(channel.id);
    const active = state.lib.sync.activeChannelId === channel.id;
    const status = channelStatus(channel, active);
    const scanning = !channel.initialDone && channel.sync === 'queued';

    const row = h(
      'button',
      {
        class: 'channel-row',
        type: 'button',
        'aria-expanded': String(open),
        onclick: () => {
          if (open) ui.openChannels.delete(channel.id);
          else ui.openChannels.add(channel.id);
          rebuild();
        },
      },
      (() => {
        const chev = icon('chevron', 13);
        chev.classList.add('chev');
        return chev;
      })(),
      kindIcon(channel),
      h('div', { class: 'grow' }, h('div', { class: 'channel-name' }, channel.name), whereText(channel) ? h('div', { class: 'channel-where' }, whereText(channel)) : null),
      h('div', { class: `channel-status ${status.cls}` }, status.text),
    );

    const item = h('li', { class: `channel${open ? ' open' : ''}` }, row);
    if (scanning) add(item, h('div', { class: 'progress' }, h('i', { style: { width: `${Math.round(scanProgress(channel) * 100)}%` } })));
    if (open) add(item, channelDetail(channel, campaign));
    return item;
  }

  function channelDetail(channel, campaign) {
    const detail = h('div', { class: 'channel-detail' });
    if (channel.sync === 'error') {
      add(detail, h('p', { class: 'error-text', style: { marginTop: '0' } }, channel.error?.message || 'Something went wrong while syncing.'));
      if (channel.initialDone) add(detail, h('p', null, 'What was already archived is still available to the Archivist.'));
    } else if (channel.initialDone) {
      add(detail, h('p', null, channel.count ? `Archived through ${formatDate(channel.lastTs)}. Last checked ${timeAgo(channel.lastCheckedAt)}.` : `No messages found. Last checked ${timeAgo(channel.lastCheckedAt)}.`));
    } else {
      add(detail, h('p', null, channel.lastTs ? `Scanned up to ${formatDate(channel.lastTs)} so far. It becomes available to the Archivist when the scan finishes.` : 'Not scanned yet. It becomes available to the Archivist when the scan finishes.'));
    }

    const others = state.lib.campaigns.filter((c) => c.id !== campaign.id);
    const controls = h('div', { class: 'row wrap' });
    if (channel.sync === 'error') {
      add(controls, h('button', { class: 'btn small primary', type: 'button', onclick: () => run(() => rpc('channel.retry', { channelId: channel.id })) }, 'Try again'));
    }
    if (others.length) {
      add(controls, 
        h(
          'select',
          {
            style: { width: 'auto', padding: '3px 26px 3px 8px', fontSize: '12px' },
            'aria-label': 'Move to another campaign',
            onchange: (event) => {
              const campaignId = event.target.value;
              if (campaignId) run(() => rpc('channel.move', { channelId: channel.id, campaignId }), 'Moved.');
            },
          },
          h('option', { value: '' }, 'Move to…'),
          others.map((c) => h('option', { value: c.id }, c.name)),
        ),
      );
    }
    add(controls, 
      h(
        'button',
        {
          class: 'btn small',
          type: 'button',
          title: 'Throw away the stored copy and download the whole channel again',
          onclick: async () => {
            const ok = await confirmDialog({
              title: `Rescan ${channel.name}?`,
              body: 'This deletes the stored copy of this channel and downloads all of it again, slowly. Only worth doing if old messages were edited or deleted and that matters to you.',
              confirmLabel: 'Rescan',
            });
            if (ok) run(() => rpc('channel.rescan', { channelId: channel.id }), 'Rescan started.');
          },
        },
        'Rescan',
      ),
      h(
        'button',
        {
          class: 'btn small danger',
          type: 'button',
          onclick: async () => {
            const ok = await confirmDialog({
              title: `Remove ${channel.name}?`,
              body: 'Its archived messages will be deleted from this computer. Nothing changes in Discord.',
              confirmLabel: 'Remove',
              danger: true,
            });
            if (ok) run(() => rpc('channel.remove', { channelId: channel.id }), 'Removed.');
          },
        },
        'Remove',
      ),
    );
    add(detail, controls);

    const archivedIds = new Set(state.lib.channels.map((c) => c.id));
    const threads = (channel.threads || []).filter((t) => !archivedIds.has(t.id));
    if (threads.length) {
      add(detail, 
        h('p', { style: { margin: '12px 0 0' } }, `Threads found in this channel (their messages are separate, add the ones you want):`),
        h(
          'ul',
          { class: 'thread-list' },
          threads.slice(0, MAX_THREADS_SHOWN).map((t) =>
            h(
              'li',
              null,
              icon('thread', 14),
              h('span', { class: 'name grow' }, t.name),
              h(
                'button',
                {
                  class: 'btn small',
                  type: 'button',
                  disabled: !!ui.adding,
                  onclick: () => addChannel(t.id, campaign.id, null, { guildName: channel.guildName }),
                },
                ui.adding === t.id ? 'Adding…' : 'Add',
              ),
            ),
          ),
          threads.length > MAX_THREADS_SHOWN ? h('li', { class: 'muted' }, `…and ${threads.length - MAX_THREADS_SHOWN} more. Open a thread in Discord to add it from the top of this tab.`) : null,
        ),
      );
    }
    return detail;
  }

  function saveNotes(campaignId) {
    clearTimeout(noteTimers.get(campaignId));
    noteTimers.delete(campaignId);
    if (!ui.draftNotes.has(campaignId)) return;
    const notes = ui.draftNotes.get(campaignId);
    rpc('campaign.update', { id: campaignId, notes })
      .then(() => {
        if (ui.draftNotes.get(campaignId) === notes) ui.draftNotes.delete(campaignId);
        return refreshLibrary();
      })
      .catch((error) => toast(error.message, 'error'));
  }

  /** What the Archivist has noted for itself about a campaign. It writes them; here they can be read and removed. */
  function ownNotes(campaign) {
    const record = cachedNotes(campaign.id);
    const list = record?.notes || [];
    const chevron = icon('chevron', 13);
    chevron.classList.add('chev');
    return h(
      'details',
      {
        class: 'notes own-notes',
        open: ui.openOwnNotes.has(campaign.id),
        ontoggle: (event) => {
          if (event.target.open) ui.openOwnNotes.add(campaign.id);
          else ui.openOwnNotes.delete(campaign.id);
        },
      },
      h('summary', null, chevron, `The Archivist’s own notes (${record ? (list.length ? formatCount(list.length) : 'none yet') : '…'})`),
      list.length
        ? h(
            'ul',
            { class: 'own-note-list' },
            list.map((note) =>
              h(
                'li',
                null,
                h(
                  'div',
                  { class: 'grow' },
                  h('div', { class: 'own-note-key' }, note.key),
                  h('div', { class: 'own-note-text' }, note.text),
                  h('div', { class: 'own-note-meta' }, `As of ${dayKey(note.at)}${note.source ? ` · from ${note.source}` : ''}`),
                ),
                h(
                  'button',
                  {
                    class: 'icon-btn danger',
                    type: 'button',
                    title: 'Remove this note',
                    'aria-label': `Remove the note ${note.key}`,
                    onclick: async () => {
                      const ok = await confirmDialog({
                        title: `Remove the note “${note.key}”?`,
                        body: 'The Archivist will no longer know this in later conversations, unless it works it out again.',
                        confirmLabel: 'Remove',
                        danger: true,
                      });
                      if (ok) run(() => applyNoteOps(campaign.id, [{ op: 'delete', key: note.key }]), 'Note removed.');
                    },
                  },
                  icon('trash', 15),
                ),
              ),
            ),
          )
        : null,
      h(
        'p',
        { class: 'help' },
        'The Archivist writes these itself, to remember from one conversation to the next what it has learned: something you told it, what a nickname means, where a fact is recorded. They are kept on this computer, apart from the archived messages and the catalog, so a rescan, a catalog rebuild or a new chat leaves them alone. To change one, ask the Archivist, or remove it here.',
      ),
    );
  }

  function exportTranscript(campaign) {
    exportDialog({
      title: `Export “${campaign.name}”`,
      job: async (report) => {
        const channels = readyChannels(state.lib.channels, campaign.id);
        if (!channels.length) throw new Error('no channel in this campaign has finished scanning yet.');
        const archive = await loadArchive(campaign, channels, (n) => report(`Loading messages… ${formatCount(n)}`));
        report('Writing the transcript…');
        const notes = (campaign.notes || '').trim();
        const text = [
          `${campaign.name}`,
          `Discord archive exported ${new Date().toLocaleString()} by Discord Archivist. Times are local to the exporting computer.`,
          notes ? `NOTES\n${notes}` : null,
          `CHANNELS\n${renderOverview(archive)}`,
          fullTranscript(archive).text,
        ]
          .filter(Boolean)
          .join('\n\n');
        const safeName = campaign.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'campaign';
        return {
          blob: new Blob([text], { type: 'text/plain' }),
          filename: `${safeName}-discord-archive.txt`,
          summary: `Ready: ${formatCount(archive.totalMessages)} messages as one text file. You can also add this file to a Claude Project on claude.ai.`,
        };
      },
    });
  }

  function campaignCard(campaign) {
    const channels = channelsOf(campaign.id);
    const total = channels.reduce((sum, c) => sum + (c.count || 0), 0);
    const ready = channels.filter((c) => c.initialDone).length;
    const meta = channels.length
      ? `${channels.length} channel${channels.length === 1 ? '' : 's'} · ${formatCount(total)} messages${ready < channels.length ? ` · ${channels.length - ready} still scanning` : ''}`
      : 'No channels yet. Open one in Discord and add it above.';

    const notesValue = ui.draftNotes.has(campaign.id) ? ui.draftNotes.get(campaign.id) : campaign.notes || '';
    const notesOpen = ui.openNotes.has(campaign.id);
    const notes = h(
      'details',
      {
        class: 'notes',
        open: notesOpen,
        ontoggle: (event) => {
          if (event.target.open) ui.openNotes.add(campaign.id);
          else ui.openNotes.delete(campaign.id);
        },
      },
      h(
        'summary',
        null,
        (() => {
          const chev = icon('chevron', 13);
          chev.classList.add('chev');
          return chev;
        })(),
        `Notes for the Archivist${(campaign.notes || '').trim() ? '' : ' (optional)'}`,
      ),
      h('textarea', {
        rows: 4,
        maxlength: 20000,
        value: notesValue,
        placeholder: 'Things the logs don’t say: who plays which character, who the GM is, the setting, house rules…',
        'aria-label': `Notes for ${campaign.name}`,
        oninput: (event) => {
          ui.draftNotes.set(campaign.id, event.target.value);
          clearTimeout(noteTimers.get(campaign.id));
          noteTimers.set(campaign.id, setTimeout(() => saveNotes(campaign.id), 900));
        },
        onblur: () => saveNotes(campaign.id),
      }),
      h('p', { class: 'help' }, 'Saved automatically and included with every question about this campaign.'),
    );

    const renameButton = h(
      'button',
      {
        class: 'icon-btn',
        type: 'button',
        title: 'Rename campaign',
        'aria-label': `Rename ${campaign.name}`,
        onclick: async () => {
          const name = await promptDialog({ title: 'Rename campaign', value: campaign.name, label: 'Campaign name' });
          if (name && name !== campaign.name) run(() => rpc('campaign.update', { id: campaign.id, name }));
        },
      },
      icon('edit', 15),
    );
    const deleteButton = h(
      'button',
      {
        class: 'icon-btn danger',
        type: 'button',
        title: 'Delete campaign',
        'aria-label': `Delete ${campaign.name}`,
        onclick: async () => {
          const ok = await confirmDialog({
            title: `Delete “${campaign.name}”?`,
            body: channels.length
              ? `This deletes the campaign, its ${channels.length} channel${channels.length === 1 ? '' : 's'} and ${formatCount(total)} archived messages from this computer. Nothing changes in Discord.`
              : 'This deletes the empty campaign.',
            confirmLabel: 'Delete',
            danger: true,
          });
          if (ok) run(() => rpc('campaign.delete', { id: campaign.id }), 'Campaign deleted.');
        },
      },
      icon('trash', 15),
    );

    return h(
      'div',
      { class: 'card' },
      h('div', { class: 'campaign-head' }, h('h3', { class: 'grow' }, campaign.name), renameButton, deleteButton),
      h('div', { class: 'campaign-meta' }, meta),
      h(
        'div',
        { class: 'actions' },
        h(
          'button',
          {
            class: 'btn ghost small',
            type: 'button',
            disabled: ready === 0,
            onclick: async () => {
              await saveSettings({ activeCampaignId: campaign.id });
              setTab('ask');
            },
          },
          icon('sparkle', 14),
          'Ask',
        ),
        h(
          'button',
          {
            class: 'btn ghost small',
            type: 'button',
            disabled: ready === 0,
            title: 'Ask Discord whether anything new was posted',
            onclick: () =>
              run(async () => {
                const { queued } = await rpc('sync.check', { campaignId: campaign.id });
                toast(queued ? 'Checking for new messages…' : 'Already checking.');
              }),
          },
          icon('refresh', 14),
          'Check for new',
        ),
        h('button', { class: 'btn ghost small', type: 'button', disabled: ready === 0, title: 'Save this campaign as one text file', onclick: () => exportTranscript(campaign) }, icon('download', 14), 'Export'),
      ),
      channels.length ? h('ul', { class: 'channels' }, channels.map((c) => channelItem(c, campaign))) : null,
      notes,
      ownNotes(campaign),
    );
  }

  function howItWorks() {
    return h(
      'div',
      { class: 'card' },
      h('h2', null, 'How the archive works'),
      h(
        'ol',
        { class: 'steps' },
        h('li', null, 'In Discord, open a channel your group uses for session logs.'),
        h('li', null, 'Click “Add to archive” above and name the campaign it belongs to.'),
        h('li', null, 'Wait for the first scan. It is slow on purpose and only happens once per channel.'),
        h('li', null, 'Ask the Archivist anything on the Ask tab.'),
      ),
      h('p', { class: 'help' }, 'Only channels you add are ever read, and everything is stored on this computer.'),
    );
  }

  // ---- Rendering --------------------------------------------------------------

  function rebuild() {
    deferred = false;
    const top = scroll.scrollTop;
    clear(scroll);
    const { campaigns } = state.lib;
    add(scroll, 
      syncBanner(),
      onScreenCard(),
      campaigns.length ? h('div', { class: 'section-title' }, 'Campaigns') : null,
      campaigns.map(campaignCard),
      campaigns.length === 0 ? howItWorks() : null,
      h(
        'button',
        {
          class: 'btn',
          type: 'button',
          onclick: async () => {
            const name = await promptDialog({ title: 'New campaign', body: 'A campaign is a group of channels the Archivist reads together.', placeholder: 'Campaign name', label: 'Campaign name', confirmLabel: 'Create' });
            if (name) run(() => rpc('campaign.create', { name }));
          },
        },
        icon('plus', 14),
        'New campaign',
      ),
    );
    scroll.scrollTop = top;
  }

  function signature() {
    const { sync } = state.lib;
    const clock = sync.holdUntil ? Math.floor(Date.now() / 10000) : Math.floor(Date.now() / 60000);
    const noted = state.lib.campaigns.map((c) => {
      const record = cachedNotes(c.id);
      return record ? [record.updatedAt, record.notes.length] : null;
    });
    return JSON.stringify([state.lib, state.location.href, state.location.title, state.settings.activeCampaignId, clock, noted]);
  }

  el.addEventListener('focusout', () => {
    if (deferred) setTimeout(() => update(), 0);
  });

  const notesAsked = new Set(); // campaigns whose notes have been asked for; a failure is tried again after a while, not on every redraw

  function update() {
    if (state.tab !== 'library') return;
    for (const campaign of state.lib.campaigns) {
      if (cachedNotes(campaign.id) || notesAsked.has(campaign.id)) continue;
      notesAsked.add(campaign.id);
      loadNotes(campaign.id).catch(() => setTimeout(() => notesAsked.delete(campaign.id), 10000));
    }
    const next = signature();
    if (next === lastSignature && !deferred) return;
    // Don't rebuild underneath someone who is typing.
    if (isTextEntry(document.activeElement) && el.contains(document.activeElement)) {
      deferred = true;
      return;
    }
    lastSignature = next;
    rebuild();
  }

  return { el, update };
}
