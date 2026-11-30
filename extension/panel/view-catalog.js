// Catalog tab: the people, places and things of a campaign.
// Claude builds it from the archive; anyone can correct it; the Archivist reads it.

import { add, clear, formatCount, formatDate, formatTokens, h, icon } from './dom.js';
import { tellHost } from './rpc.js';
import { activeCampaign, changed, claudeReady, setTab, state } from './store.js';
import { ensureArchive, readyChannels } from './archive.js';
import { buildCatalog, cachedCatalog, loadCatalog, mentionsFor, planBuild, planReview, reviewCatalog, saveCatalog } from './catalog.js';
import { describeError } from './claude.js';
import { describeBridgeError } from './claude-code.js';
import { confirmDialog, toast } from './ui.js';
import { KINDS, makeEntity, normalizeName, tagsOf, unreadCount } from '../src/shared/catalog.js';

function isTextEntry(el) {
  return !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && el.type === 'text'));
}

function chevron() {
  const el = icon('chevron', 13);
  el.classList.add('chev');
  return el;
}

export function createCatalogView({ askAbout }) {
  const scroll = h('div', { class: 'scroll catalog-scroll' });
  const el = h('section', { class: 'view', hidden: true }, scroll);

  const ui = {
    filter: '',
    open: new Set(), // expanded entry ids
    editing: null, // entry id, or 'new'
    archive: null,
    archiveFor: null, // signature the archive was loaded for
    loading: false,
    job: null, // { campaignId, part, total, controller }
    lastError: null,
  };
  let listEl = null;
  let lastSignature = '';
  let deferred = false;

  // ---- Data ---------------------------------------------------------------------

  function archiveKey(campaign) {
    return `${campaign.id}|${readyChannels(state.lib.channels, campaign.id).map((c) => `${c.id}:${c.cursor}`).join(',')}`;
  }

  /** Make sure the catalog record and the campaign's messages are in memory. */
  function ensureData(campaign) {
    if (!cachedCatalog(campaign.id)) loadCatalog(campaign.id).catch((error) => toast(error.message, 'error'));
    const key = archiveKey(campaign);
    if (ui.archiveFor === key || ui.loading) return;
    ui.loading = true;
    ensureArchive(campaign, state.lib.channels)
      .then((archive) => {
        ui.archive = archive;
        ui.archiveFor = key;
      })
      .catch((error) => toast(error.message || String(error), 'error'))
      .finally(() => {
        ui.loading = false;
        changed();
      });
  }

  async function save(campaign, entities) {
    const record = cachedCatalog(campaign.id);
    try {
      await saveCatalog(campaign.id, { entities, through: record?.through || {}, builtAt: record?.builtAt || null, dismissed: record?.dismissed || [] });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  // ---- Building -------------------------------------------------------------------

  /** kind: 'build' (read what's new), 'rebuild' (read everything again) or 'review' (fill gaps only). */
  async function startJob(campaign, kind) {
    if (ui.job || !ui.archive) return;
    const controller = new AbortController();
    ui.job = { campaignId: campaign.id, part: 0, total: 0, phase: kind === 'review' ? 'review' : 'read', controller };
    ui.lastError = null;
    rebuild();
    const onProgress = ({ part, total, phase }) => {
      Object.assign(ui.job, { part, total, phase });
      changed();
    };
    try {
      const result =
        kind === 'review'
          ? await reviewCatalog({ campaign, archive: ui.archive, signal: controller.signal, onProgress })
          : await buildCatalog({ campaign, archive: ui.archive, restart: kind === 'rebuild', signal: controller.signal, onProgress });
      toast(result.added || result.updated ? `Catalog updated: ${result.added} new, ${result.updated} changed.` : 'Nothing to add: the catalog was already up to date.');
    } catch (error) {
      const message = error?.bridge ? describeBridgeError(error) : describeError(error);
      if (message) ui.lastError = message; // null means it was stopped on purpose
    } finally {
      ui.job = null;
      changed();
    }
  }

  // ---- Editing --------------------------------------------------------------------

  // Redrawing removes whatever had the keyboard focus. Left alone, the focus
  // falls back to the page, where Space and the arrow keys scroll the list
  // instead of doing what the person meant. So it is always handed on.

  /** Put the focus on an entry's row, without moving the list. */
  function focusEntry(id) {
    for (const item of listEl?.querySelectorAll('li.entity') || []) {
      if (item.dataset.id === id) {
        item.querySelector('.entity-row')?.focus({ preventScroll: true });
        return;
      }
    }
  }

  /** Put the focus in the first field of the form that is open. */
  function focusForm({ reveal = false } = {}) {
    scroll.querySelector('.entity-form input')?.focus({ preventScroll: !reveal });
  }

  function linksToText(links) {
    return links.map((l) => `${l.relation}: ${l.to}`).join('\n');
  }

  function textToLinks(text) {
    const links = [];
    for (const line of String(text).split('\n')) {
      const m = /^\s*([^:]+?)\s*:\s*(.+?)\s*$/.exec(line);
      if (m) links.push({ relation: m[1], to: m[2] });
    }
    return links;
  }

  function editForm(campaign, record, entity) {
    const isNew = !entity;
    const name = h('input', { class: 'input', type: 'text', maxlength: 120, value: entity?.name || '', placeholder: 'Name', 'aria-label': 'Name' });
    const kind = h('select', { 'aria-label': 'Kind' }, KINDS.map((k) => h('option', { value: k.id, selected: (entity?.kind || 'npc') === k.id }, k.one)));
    const aliases = h('input', { class: 'input', type: 'text', value: (entity?.aliases || []).join(', '), placeholder: 'Other names, separated by commas', 'aria-label': 'Other names' });
    const tags = h('input', { class: 'input', type: 'text', value: (entity ? tagsOf(entity) : []).join(', '), placeholder: 'Tags, separated by commas: vampire, queen, ally…', 'aria-label': 'Tags' });
    const summary = h('textarea', { rows: 3, maxlength: 600, value: entity?.summary || '', placeholder: 'What is known, in a sentence or two', 'aria-label': 'Summary' });
    const links = h('textarea', { rows: 2, value: linksToText(entity?.links || []), placeholder: 'Connections, one per line, e.g.  played by: Carol', 'aria-label': 'Connections' });

    const close = () => {
      ui.editing = null;
      rebuild();
      if (entity) focusEntry(entity.id);
    };
    const submit = async () => {
      const cleanName = name.value.trim();
      if (!cleanName) {
        toast('An entry needs a name.', 'error');
        return;
      }
      const clash = record.entities.find((e) => e.id !== entity?.id && normalizeName(e.name) === normalizeName(cleanName));
      if (clash) {
        toast(`There is already an entry called “${clash.name}”.`, 'error');
        return;
      }
      const fields = {
        name: cleanName,
        kind: kind.value,
        aliases: aliases.value.split(',').map((a) => a.trim()).filter((a) => a && normalizeName(a) !== normalizeName(cleanName)),
        tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean),
        summary: summary.value,
        links: textToLinks(links.value),
      };
      let entities;
      if (isNew) {
        entities = [...record.entities, makeEntity({ ...fields, source: 'manual', edited: true })];
      } else {
        const renamedFrom = normalizeName(entity.name) !== normalizeName(cleanName) ? normalizeName(entity.name) : null;
        entities = record.entities.map((e) => {
          if (e.id === entity.id) return { ...makeEntity({ ...e, ...fields, edited: true }), createdAt: e.createdAt };
          // Keep connections pointing at the entry under its new name.
          if (renamedFrom && e.links.some((l) => normalizeName(l.to) === renamedFrom)) {
            return { ...e, links: e.links.map((l) => (normalizeName(l.to) === renamedFrom ? { ...l, to: cleanName } : l)) };
          }
          return e;
        });
      }
      ui.editing = null;
      await save(campaign, entities);
      rebuild();
      if (entity) focusEntry(entity.id);
    };

    return h(
      'form',
      {
        class: 'entity-form',
        onsubmit: (event) => {
          event.preventDefault();
          submit();
        },
      },
      h('div', { class: 'row' }, h('div', { class: 'grow' }, name), h('div', { style: { width: '150px', flex: 'none' } }, kind)),
      aliases,
      tags,
      summary,
      links,
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'grow muted', style: { fontSize: '12px' } }, 'Entries you save are kept as you wrote them when the catalog is updated.'),
        h('button', { class: 'btn small', type: 'button', onclick: close }, 'Cancel'),
        h('button', { class: 'btn small primary', type: 'submit' }, isNew ? 'Add' : 'Save'),
      ),
    );
  }

  // ---- Entries --------------------------------------------------------------------

  function jump(doc) {
    const channel = state.lib.channels.find((c) => c.id === doc.channelId);
    if (!channel) return;
    tellHost({ type: 'navigate', path: `/channels/${channel.guildId || '@me'}/${channel.id}/${doc.id}` });
  }

  function entityItem(campaign, record, entity, mentions) {
    if (ui.editing === entity.id) return h('li', { class: 'entity open' }, editForm(campaign, record, entity));
    const open = ui.open.has(entity.id);
    const stats = mentions?.get(entity.id);

    const row = h(
      'button',
      {
        class: 'entity-row',
        type: 'button',
        'aria-expanded': String(open),
        onclick: () => {
          if (open) ui.open.delete(entity.id);
          else ui.open.add(entity.id);
          // Swap this one entry where it stands and keep the focus on it.
          // Drawing the whole list again while one of its rows has the focus
          // makes the browser move the scroll position.
          const next = entityItem(campaign, record, entity, mentions);
          item.replaceWith(next);
          next.querySelector('.entity-row')?.focus({ preventScroll: true });
        },
      },
      chevron(),
      h(
        'div',
        { class: 'grow' },
        h('div', { class: 'entity-name' }, entity.name, entity.aliases.length ? h('span', { class: 'aka' }, ` ${entity.aliases.join(', ')}`) : null),
        entity.summary ? h('div', { class: 'entity-summary' }, entity.summary) : null,
        tagsOf(entity).length ? h('div', { class: 'entity-tags' }, tagsOf(entity).map((tag) => h('span', { class: 'tag' }, tag))) : null,
      ),
      stats?.count ? h('div', { class: 'entity-count', title: 'Messages that mention this entry' }, formatCount(stats.count)) : null,
    );
    const item = h('li', { class: `entity${open ? ' open' : ''}`, dataset: { id: entity.id } }, row);
    if (!open) return item;

    const detail = h('div', { class: 'entity-detail' });
    if (entity.links.length) {
      add(detail, h('ul', { class: 'entity-links' }, entity.links.map((l) => h('li', null, h('span', { class: 'muted' }, `${l.relation} `), l.to))));
    }
    if (stats?.count) {
      add(
        detail,
        h(
          'p',
          { class: 'muted' },
          `${formatCount(stats.count)} mention${stats.count === 1 ? '' : 's'}, first ${formatDate(stats.first.ts)}, latest ${formatDate(stats.last.ts)}. `,
          h('button', { class: 'link-btn', type: 'button', onclick: () => jump(stats.first) }, 'Go to first'),
          ' · ',
          h('button', { class: 'link-btn', type: 'button', onclick: () => jump(stats.last) }, 'Go to latest'),
        ),
      );
    } else if (mentions) {
      add(detail, h('p', { class: 'muted' }, 'Not found by name in the archived messages.'));
    }
    add(
      detail,
      h(
        'div',
        { class: 'row wrap' },
        h('button', { class: 'btn small', type: 'button', onclick: () => askAbout(`Tell me everything the logs say about ${entity.name}.`) }, icon('sparkle', 13), 'Ask about'),
        h(
          'button',
          {
            class: 'btn small',
            type: 'button',
            onclick: () => {
              ui.editing = entity.id;
              rebuild();
              focusForm();
            },
          },
          icon('edit', 13),
          'Edit',
        ),
        h(
          'button',
          {
            class: 'btn small danger',
            type: 'button',
            onclick: async () => {
              const ok = await confirmDialog({ title: `Delete “${entity.name}”?`, body: 'It is removed from the catalog only. If the logs still mention it, a later update may add it back.', confirmLabel: 'Delete', danger: true });
              if (!ok) return;
              await save(campaign, record.entities.filter((e) => e.id !== entity.id));
              rebuild();
            },
          },
          'Delete',
        ),
        entity.edited ? h('span', { class: 'muted', style: { fontSize: '12px' } }, icon('check', 12), ' checked by you') : null,
      ),
    );
    item.appendChild(detail);
    return item;
  }

  function renderList() {
    if (!listEl) return;
    const campaign = activeCampaign();
    const record = campaign && cachedCatalog(campaign.id);
    // Redrawing the list can make the browser move the scroll position;
    // put it back once the list is drawn again.
    const top = scroll.scrollTop;
    clear(listEl);
    if (!record) return;
    const mentions = ui.archive && ui.archiveFor === archiveKey(campaign) ? mentionsFor(ui.archive, record) : null;
    const needle = ui.filter.trim().toLowerCase();
    const matches = (e) => !needle || [e.name, ...e.aliases, ...tagsOf(e), e.summary, ...e.links.map((l) => l.to)].some((text) => text.toLowerCase().includes(needle));
    const count = (e) => mentions?.get(e.id)?.count || 0;

    let shown = 0;
    for (const kind of KINDS) {
      const group = record.entities.filter((e) => e.kind === kind.id && matches(e)).sort((a, b) => count(b) - count(a) || a.name.localeCompare(b.name));
      if (!group.length) continue;
      shown += group.length;
      add(listEl, h('div', { class: 'section-title' }, `${kind.label} (${group.length})`), h('ul', { class: 'entities' }, group.map((e) => entityItem(campaign, record, e, mentions))));
    }
    if (!shown && needle) add(listEl, h('p', { class: 'muted' }, `Nothing in the catalog matches “${ui.filter.trim()}”.`));
    scroll.scrollTop = top;
  }

  // ---- Page -----------------------------------------------------------------------

  function costLine(plan) {
    const where = state.settings.backend === 'api' ? 'billed to your API key' : 'of your plan’s usage';
    return `Claude will read ${formatCount(plan.messages)} message${plan.messages === 1 ? '' : 's'} in ${plan.parts} part${plan.parts === 1 ? '' : 's'}: roughly ${formatTokens(plan.tokens)} tokens ${where}.`;
  }

  function progressCard(job) {
    const fraction = job.total ? (job.part - 1) / job.total : 0;
    return h(
      'div',
      { class: 'banner' },
      (() => {
        const glyph = icon('refresh', 17);
        glyph.classList.add('spin');
        return glyph;
      })(),
      h(
        'div',
        { class: 'grow' },
        h('p', null, !job.total ? 'Getting ready…' : job.phase === 'review' ? `Checking for missed names and adding tags (step ${job.part} of ${job.total})…` : `Reading part ${job.part} of ${job.total}…`),
        h('p', { class: 'sub' }, 'Entries appear below as each step is finished. You can keep using Discord.'),
        h('div', { class: 'progress', style: { margin: '8px 0 0' } }, h('i', { style: { width: `${Math.round(fraction * 100)}%` } })),
      ),
      h('button', { class: 'btn small', type: 'button', onclick: () => job.controller.abort() }, 'Stop'),
    );
  }

  function rebuild() {
    deferred = false;
    const top = scroll.scrollTop;
    // If an entry has the keyboard focus, it gets it back once the tab is redrawn.
    const focusedId = scroll.contains(document.activeElement) ? document.activeElement.closest('li.entity')?.dataset.id : null;
    clear(scroll);
    listEl = null;
    const campaign = activeCampaign();

    if (!campaign) {
      add(scroll, h('div', { class: 'empty' }, h('h2', null, 'No campaign yet'), h('p', null, 'Add a channel in the Library first.'), h('button', { class: 'btn primary', type: 'button', onclick: () => setTab('library') }, 'Go to Library')));
      return;
    }
    if (!readyChannels(state.lib.channels, campaign.id).length) {
      add(scroll, h('div', { class: 'empty' }, h('h2', null, 'Still scanning'), h('p', null, `The catalog for ${campaign.name} can be built once a channel has finished its first scan.`)));
      return;
    }
    ensureData(campaign);
    const record = cachedCatalog(campaign.id);
    const haveArchive = ui.archive && ui.archiveFor === archiveKey(campaign);
    if (!record || !haveArchive) {
      add(scroll, h('div', { class: 'empty' }, h('p', null, 'Opening the catalog…')));
      return;
    }

    const job = ui.job && ui.job.campaignId === campaign.id ? ui.job : null;
    const ready = claudeReady();
    const unread = unreadCount(ui.archive.entries, record.through);
    const everBuilt = !!record.builtAt;

    if (job) add(scroll, progressCard(job));
    if (ui.lastError && !job) add(scroll, h('div', { class: 'banner warn' }, icon('alert', 17), h('div', { class: 'grow' }, h('p', null, ui.lastError))));

    if (!everBuilt && !job) {
      // First time: explain, show the cost, offer to build.
      const plan = planBuild(ui.archive, record, false);
      add(
        scroll,
        h(
          'div',
          { class: 'card' },
          h('h2', null, `A catalog for ${campaign.name}`),
          h('p', null, 'Claude reads the campaign once and lists its players, characters, places, factions, items and open plot threads: the names each goes by and how they connect. The Archivist then uses it with every question, so it searches under the right names and sees who is tied to what.'),
          h('p', { class: 'help' }, costLine(plan), ' After that, only new messages are read.'),
          h(
            'div',
            { class: 'row', style: { marginTop: '12px' } },
            h('button', { class: 'btn primary', type: 'button', disabled: !ready, onclick: () => startJob(campaign, 'build') }, icon('sparkle', 14), 'Build the catalog'),
            ready ? null : h('span', { class: 'muted', style: { fontSize: '12.5px' } }, 'Connect Claude on the Ask tab first.'),
          ),
        ),
      );
    } else if (!job) {
      const plan = unread ? planBuild(ui.archive, record, false) : null;
      const gaps = planReview(ui.archive, record);
      const gapParts = [];
      if (gaps.missing.length) gapParts.push(`${formatCount(gaps.missing.length)} name${gaps.missing.length === 1 ? '' : 's'} that keep${gaps.missing.length === 1 ? 's' : ''} coming up in the logs ${gaps.missing.length === 1 ? 'is' : 'are'} not in the catalog (${gaps.missing.slice(0, 4).map((c) => c.name).join(', ')}${gaps.missing.length > 4 ? '…' : ''})`);
      if (gaps.untagged.length) gapParts.push(`${formatCount(gaps.untagged.length)} entr${gaps.untagged.length === 1 ? 'y has' : 'ies have'} no tags`);
      add(
        scroll,
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'campaign-head' }, h('h3', { class: 'grow' }, `${formatCount(record.entities.length)} entr${record.entities.length === 1 ? 'y' : 'ies'}`)),
          h('div', { class: 'campaign-meta' }, unread ? `${formatCount(unread)} new message${unread === 1 ? '' : 's'} not read into the catalog yet.` : `Up to date with the archive. Built ${formatDate(record.builtAt)}.`),
          plan ? h('p', { class: 'help' }, costLine(plan)) : null,
          gapParts.length ? h('p', { class: 'help' }, `${gapParts.join(', and ')}. “Fill gaps” has Claude look at a few sample messages for each, which costs far less than reading the logs again.`) : null,
          h(
            'div',
            { class: 'actions' },
            gapParts.length ? h('button', { class: `btn small${unread ? '' : ' primary'}`, type: 'button', disabled: !ready, onclick: () => startJob(campaign, 'review') }, icon('sparkle', 13), 'Fill gaps') : null,
            unread ? h('button', { class: 'btn small primary', type: 'button', disabled: !ready, onclick: () => startJob(campaign, 'build') }, icon('refresh', 13), 'Update') : null,
            h(
              'button',
              {
                class: 'btn ghost small',
                type: 'button',
                onclick: () => {
                  ui.editing = 'new';
                  rebuild();
                  focusForm({ reveal: true });
                },
              },
              icon('plus', 14),
              'Add entry',
            ),
            h(
              'button',
              {
                class: 'btn ghost small',
                type: 'button',
                disabled: !ready,
                title: 'Read the whole campaign again from the start',
                onclick: async () => {
                  const full = planBuild(ui.archive, record, true);
                  const ok = await confirmDialog({ title: 'Rebuild the catalog?', body: `${costLine(full)} Entries you edited or added yourself are kept; the rest are rebuilt from the logs.`, confirmLabel: 'Rebuild' });
                  if (ok) startJob(campaign, 'rebuild');
                },
              },
              icon('refresh', 14),
              'Rebuild',
            ),
          ),
        ),
      );
    }

    if (ui.editing === 'new') add(scroll, h('div', { class: 'card' }, h('h2', { style: { marginBottom: '10px' } }, 'New entry'), editForm(campaign, record, null)));

    if (record.entities.length) {
      add(
        scroll,
        h('input', {
          class: 'input',
          type: 'text',
          value: ui.filter,
          placeholder: 'Filter by name or tag…',
          'aria-label': 'Filter the catalog',
          oninput: (event) => {
            ui.filter = event.target.value;
            renderList();
          },
        }),
      );
      listEl = h('div', { class: 'catalog-list' });
      add(scroll, listEl);
      renderList();
    }
    scroll.scrollTop = top;
    if (focusedId) focusEntry(focusedId);
  }

  function signature() {
    const campaign = activeCampaign();
    const record = campaign && cachedCatalog(campaign.id);
    return JSON.stringify([
      campaign?.id,
      campaign && archiveKey(campaign),
      ui.archiveFor,
      ui.loading,
      record?.updatedAt,
      record?.entities.length,
      ui.job && [ui.job.part, ui.job.total, ui.job.phase],
      record?.dismissed?.length,
      ui.lastError,
      ui.editing,
      claudeReady(),
      state.settings.backend,
    ]);
  }

  el.addEventListener('focusout', () => {
    if (deferred) setTimeout(() => update(), 0);
  });

  function update() {
    if (state.tab !== 'catalog') return;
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
