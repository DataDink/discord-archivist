// Ask tab: the conversation with the Archivist.

import { add, clear, formatCount, formatTokens, h, icon, timeAgo } from './dom.js';
import { rpc, tellHost } from './rpc.js';
import { activeCampaign, channelsOf, checkBridge, claudeReady, saveSettings, scanProgress, setTab, state } from './store.js';
import { renderMarkdown } from './markdown.js';
import { ensureArchive as loadCampaignArchive, readyChannels, resolveCitation } from './archive.js';
import { catalogTextFor } from './catalog.js';
import { applyNoteOps, loadNotes } from './notes.js';
import { MODELS, ask, chooseMode, describeError } from './claude.js';
import { CC_FULL_LIMIT_TOKENS, askClaudeCode, describeBridgeError, prettyModel } from './claude-code.js';
import { createKeyForm, signInAndTell, subscriptionSetup } from './view-settings.js';
import { toast } from './ui.js';

const SUGGESTIONS = [
  'Recap our most recent session.',
  'What plot threads are still unresolved?',
  'Who are the important NPCs so far, and what do we know about each?',
  'Help me plan the next session.',
];

function bookGlyph(size) {
  return icon('book', size);
}

export function createAskView() {
  const chatEl = h('div', { class: 'chat' });
  const input = h('textarea', { rows: 1, placeholder: 'Ask the Archivist…', 'aria-label': 'Your question' });
  const sendButton = h('button', { class: 'send', type: 'button', title: 'Send', 'aria-label': 'Send' }, icon('send', 17));
  const contextText = h('span', { class: 'grow' });
  const checkButton = h('button', { class: 'btn ghost', type: 'button', title: 'Ask Discord whether anything new was posted' }, icon('refresh', 12), 'Check for new');
  const newChatButton = h('button', { class: 'btn ghost', type: 'button', title: 'Clear this conversation and start over' }, 'New chat');
  const composerWrap = h(
    'div',
    { class: 'composer-wrap' },
    h('div', { class: 'composer' }, input, sendButton),
    h('div', { class: 'context-line' }, contextText, checkButton, newChatButton),
  );
  const el = h('section', { class: 'view' }, chatEl, composerWrap);

  // One conversation per campaign: { turns, loaded, busy, controller, pendingNodes }
  const sessions = new Map();
  let shownKey = null;
  // Set when this API key couldn't send an archive whole; later questions go straight to searching.
  let fullRefusedFor = null;

  function sessionFor(campaignId) {
    if (!sessions.has(campaignId)) sessions.set(campaignId, { turns: [], loaded: false, busy: false, controller: null, pendingNodes: null });
    return sessions.get(campaignId);
  }

  function currentSession() {
    const campaign = activeCampaign();
    return campaign ? sessionFor(campaign.id) : null;
  }

  function gate() {
    if (!state.ready) return 'loading';
    if (state.settings.backend !== 'api' && !state.bridge.checked) return 'loading';
    if (!claudeReady()) return 'connect';
    const campaign = activeCampaign();
    if (!campaign || state.lib.channels.length === 0) return 'empty';
    if (readyChannels(state.lib.channels, campaign.id).length === 0) return 'scanning';
    return 'chat';
  }

  // ---- Scrolling ------------------------------------------------------------

  function nearBottom() {
    return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 90;
  }

  function scrollToBottom() {
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  // ---- Turn rendering ---------------------------------------------------------

  function userNode(text) {
    return h('div', { class: 'turn user' }, h('div', { class: 'bubble' }, text));
  }

  function metaLine(turn) {
    const meta = turn.meta || {};
    const parts = [];
    const model = MODELS.find((m) => m.id === meta.model);
    if (meta.model) parts.push(model ? model.label.replace('Claude ', '') : prettyModel(meta.model));
    if (meta.mode === 'full') parts.push('read the whole archive');
    else if (meta.mode === 'search') parts.push(`${meta.lookups || 0} lookup${meta.lookups === 1 ? '' : 's'}`);
    // The Archivist saved, replaced or removed notes of its own; they are listed in the Library tab.
    if (meta.notes) parts.push(`updated ${meta.notes} note${meta.notes === 1 ? '' : 's'}`);
    if (meta.usage) {
      const totalIn = (meta.usage.input || 0) + (meta.usage.cacheRead || 0) + (meta.usage.cacheWrite || 0);
      parts.push(`${formatTokens(totalIn)} tokens in${meta.usage.cacheRead ? ` (${formatTokens(meta.usage.cacheRead)} cached)` : ''}, ${formatTokens(meta.usage.output || 0)} out`);
    }
    return h(
      'div',
      { class: 'meta' },
      h('span', null, parts.join(' · ')),
      h(
        'button',
        {
          class: 'btn ghost',
          type: 'button',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(turn.text);
              toast('Copied.');
            } catch {
              toast("Couldn't copy. Select the text and copy it instead.", 'error');
            }
          },
        },
        icon('copy', 12),
        'Copy',
      ),
    );
  }

  function assistantShell() {
    const body = h('div', { class: 'body' });
    const node = h('div', { class: 'turn assistant' }, h('div', { class: 'who' }, bookGlyph(15), 'Archivist'), body);
    return { node, body };
  }

  function assistantNode(turn) {
    const { node, body } = assistantShell();
    body.appendChild(renderMarkdown(turn.text));
    if (turn.meta?.truncated) body.appendChild(h('p', { class: 'muted' }, '(The answer was cut short.)'));
    node.appendChild(metaLine(turn));
    return node;
  }

  function welcomeNode(campaign) {
    return h(
      'div',
      { class: 'empty' },
      h('div', { class: 'glyph' }, bookGlyph(34)),
      h('h2', null, campaign.name),
      h('p', null, 'Ask about anything in this campaign’s archived channels: what happened, who said what, or what to do next.'),
      h(
        'div',
        { class: 'suggestions' },
        SUGGESTIONS.map((text) => h('button', { class: 'suggestion', type: 'button', onclick: () => send(text) }, text)),
      ),
    );
  }

  // ---- Gates (states where there is nothing to chat with yet) -------------------

  function gateNode(kind) {
    if (kind === 'loading') return h('div', { class: 'empty' }, h('p', null, 'Opening the archive…'));
    if (kind === 'connect') {
      const centered = { textAlign: 'center' };
      const shell = (...children) => h('div', { class: 'empty', style: { textAlign: 'left', maxWidth: '380px' } }, h('div', { class: 'glyph', style: centered }, bookGlyph(34)), h('h2', { style: centered }, 'Connect Claude'), children);
      if (state.settings.backend === 'api') {
        return shell(
          h('p', { style: centered }, 'Answer with an Anthropic API key.'),
          createKeyForm({ compact: true }),
          h('p', { style: { ...centered, marginTop: '14px' } }, h('button', { class: 'link-btn', type: 'button', onclick: () => saveSettings({ backend: 'subscription' }).then(checkBridge) }, 'Use my Claude subscription instead')),
        );
      }
      return shell(
        h('p', { style: centered }, 'The Archivist answers with your Claude subscription, through Claude Code on this computer. No API key needed.'),
        subscriptionSetup(),
        h('p', { style: { ...centered, marginTop: '14px' } }, h('button', { class: 'link-btn', type: 'button', onclick: () => saveSettings({ backend: 'api' }) }, 'Use an Anthropic API key instead')),
      );
    }
    if (kind === 'empty') {
      return h(
        'div',
        { class: 'empty' },
        h('div', { class: 'glyph' }, bookGlyph(34)),
        h('h2', null, 'Nothing archived yet'),
        h('p', null, 'Open a channel in Discord that your group uses for session logs, then add it from the Library tab.'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => setTab('library') }, 'Go to Library'),
      );
    }
    // scanning
    const campaign = activeCampaign();
    const channels = channelsOf(campaign.id);
    return h(
      'div',
      { class: 'empty' },
      h('div', { class: 'glyph' }, bookGlyph(34)),
      h('h2', null, 'Still scanning'),
      h('p', null, `${campaign.name} will be ready to ask about once a channel finishes its first scan. This is slow on purpose and only happens once.`),
      h(
        'p',
        null,
        channels.length
          ? channels.map((c) => `${c.name}: ${c.sync === 'error' ? 'needs attention' : `${Math.round(scanProgress(c) * 100)}%`}`).join(' · ')
          : 'This campaign has no channels yet.',
      ),
      h('button', { class: 'btn', type: 'button', onclick: () => setTab('library') }, 'See progress in Library'),
    );
  }

  // ---- Chat rendering -----------------------------------------------------------

  function renderChat(campaign, session) {
    clear(chatEl);
    if (!session.loaded) {
      chatEl.appendChild(h('div', { class: 'empty' }, h('p', null, 'Opening the conversation…')));
      return;
    }
    if (session.turns.length === 0 && !session.pendingNodes) {
      chatEl.appendChild(welcomeNode(campaign));
      return;
    }
    for (const turn of session.turns) chatEl.appendChild(turn.role === 'user' ? userNode(turn.text) : assistantNode(turn));
    if (session.pendingNodes) for (const node of session.pendingNodes) chatEl.appendChild(node);
    scrollToBottom();
  }

  async function loadSession(campaign, session) {
    try {
      const chat = await rpc('chat.get', { campaignId: campaign.id });
      // Don't clobber anything that was asked while this was loading.
      if (!session.loaded) session.turns = Array.isArray(chat.turns) ? chat.turns : [];
    } catch {
      // A missing saved chat just means starting fresh.
    }
    session.loaded = true;
    if (activeCampaign()?.id === campaign.id && gate() === 'chat') {
      renderChat(campaign, session);
      updateComposer();
    }
  }

  function updateComposer() {
    const kind = gate();
    const session = currentSession();
    const campaign = activeCampaign();
    composerWrap.hidden = kind !== 'chat';
    if (kind !== 'chat' || !campaign) return;

    const busy = !!session?.busy;
    input.placeholder = `Ask about ${campaign.name}…`;
    sendButton.classList.toggle('stop', busy);
    sendButton.title = busy ? 'Stop' : 'Send';
    sendButton.setAttribute('aria-label', busy ? 'Stop' : 'Send');
    sendButton.replaceChildren(icon(busy ? 'stop' : 'send', 17));
    sendButton.disabled = !busy && !input.value.trim();

    const all = channelsOf(campaign.id);
    const ready = all.filter((c) => c.initialDone);
    const total = ready.reduce((sum, c) => sum + (c.count || 0), 0);
    const oldestCheck = Math.min(...ready.map((c) => c.lastCheckedAt || 0));
    const checking = ready.some((c) => c.sync === 'queued');
    let text = `${ready.length} channel${ready.length === 1 ? '' : 's'} · ${formatCount(total)} messages · ${checking ? 'checking for new…' : `checked ${timeAgo(oldestCheck)}`}`;
    if (ready.length < all.length) text += ` · ${all.length - ready.length} still scanning`;
    contextText.textContent = text;
    contextText.title = text;
    newChatButton.hidden = !session || (session.turns.length === 0 && !busy);
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(180, input.scrollHeight)}px`;
  }

  // ---- Asking -------------------------------------------------------------------

  function ensureArchive(campaign, onProgress) {
    return loadCampaignArchive(campaign, state.lib.channels, onProgress);
  }

  async function send(text) {
    const campaign = activeCampaign();
    const session = currentSession();
    const question = String(text || '').trim();
    if (!campaign || !session || !session.loaded || session.busy || !question || gate() !== 'chat') return;

    session.busy = true;
    const controller = new AbortController();
    session.controller = controller;
    const at = Date.now();

    const visible = () => activeCampaign()?.id === campaign.id && gate() === 'chat';
    const { node: liveNode, body } = assistantShell();
    const statusText = h('span', null, 'Opening the archive…');
    const statusLine = h('div', { class: 'status-line' }, h('span', { class: 'quill' }), statusText);
    const answerHost = h('div');
    add(body, answerHost, statusLine);
    const asked = userNode(question);
    session.pendingNodes = [asked, liveNode];
    if (visible()) renderChat(campaign, session);
    updateComposer();

    let latestText = '';
    let frame = 0;
    const paint = () => {
      frame = 0;
      const stick = nearBottom();
      answerHost.replaceChildren(renderMarkdown(latestText));
      if (stick) scrollToBottom();
    };
    const onText = (value) => {
      latestText = value;
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onStatus = (value) => {
      statusLine.hidden = !value;
      if (value) statusText.textContent = value;
    };

    const finishWith = (...nodes) => {
      if (frame) cancelAnimationFrame(frame);
      statusLine.remove();
      add(body, nodes);
    };

    try {
      const archive = await ensureArchive(campaign, (n) => onStatus(`Loading ${formatCount(n)} messages…`));
      if (!archive.totalMessages) {
        finishWith(h('div', { class: 'notice soft' }, h('p', null, 'The archived channels in this campaign have no messages yet, so there is nothing to consult.')));
        return;
      }
      // The catalog of people, places and things, if this campaign has one.
      archive.catalogText = await catalogTextFor(campaign.id, archive).catch(() => '');
      const viaSubscription = state.settings.backend !== 'api';
      // What the Archivist noted for itself in earlier conversations, and the means to add to it.
      // (A bridge helper from an older copy of the extension has no note tools; the notes are then read-only.)
      const noted = await loadNotes(campaign.id, { fresh: true }).catch(() => null);
      archive.notes = noted ? noted.notes : null;
      const canNote = !!noted && (!viaSubscription || !!state.bridge.info?.canNote);
      const notes = canNote ? { apply: async (op) => (await applyNoteOps(campaign.id, [op]))[0] } : null;
      const choice = chooseMode(archive, state.settings.readMode, viaSubscription ? CC_FULL_LIMIT_TOKENS : undefined);
      if (choice.mode === 'full' && fullRefusedFor === archive.signature) choice.mode = 'search';
      const request = { archive, mode: choice.mode, turns: session.turns, question, at, signal: controller.signal, onText, onStatus, notes };
      const result = viaSubscription
        ? await askClaudeCode({ ...request, model: state.settings.ccModel })
        : await ask({ ...request, apiKey: state.settings.apiKey, model: state.settings.model });

      if (result.refused) {
        answerHost.replaceChildren();
        finishWith(
          h(
            'div',
            { class: 'notice soft' },
            h('p', null, 'Claude declined to answer that one. This sometimes happens when a safety filter misreads a request.'),
            h('p', null, 'Try rephrasing the question.'),
          ),
        );
        return;
      }

      if (result.fellBack) {
        fullRefusedFor = archive.signature;
        choice.note = viaSubscription
          ? 'Claude Code could not take the whole archive in one go, so the Archivist searched it instead.'
          : 'This API key could not send the whole archive in one request (new accounts often have a low per-minute limit), so the Archivist searched it instead.';
      }
      const answer = { role: 'assistant', text: result.text, at: Date.now(), meta: { mode: result.mode, model: result.model, usage: result.usage, lookups: result.lookups, notes: result.noteChanges || 0, truncated: !!result.truncated } };
      session.turns.push({ role: 'user', text: question, at }, answer);
      session.pendingNodes = null;
      rpc('chat.set', { campaignId: campaign.id, turns: session.turns }).catch(() => {});
      if (visible()) {
        const stick = nearBottom();
        liveNode.replaceWith(assistantNode(answer));
        if (choice.note) chatEl.appendChild(h('p', { class: 'muted', style: { fontSize: '12px' } }, choice.note));
        if (stick) scrollToBottom();
      }
    } catch (error) {
      const message = error?.bridge ? describeBridgeError(error) : describeError(error);
      // A sign-in or setup problem: look again so the panel shows the setup steps.
      if (error?.bridge && ['not-installed', 'claude-not-found', 'not-logged-in', 'disconnected'].includes(error.code)) checkBridge();
      if (frame) cancelAnimationFrame(frame);
      answerHost.replaceChildren(latestText ? renderMarkdown(latestText) : '');
      if (message === null) {
        finishWith(h('p', { class: 'muted' }, 'Stopped.'));
      } else {
        finishWith(
          h(
            'div',
            { class: 'notice' },
            h('p', null, message),
            h(
              'p',
              null,
              h(
                'button',
                {
                  class: 'btn small',
                  type: 'button',
                  onclick: () => {
                    asked.remove();
                    liveNode.remove();
                    send(question);
                  },
                },
                'Try again',
              ),
              // The sign-in has run out: offer to renew it. Progress is shown in Settings.
              error?.bridge && error.code === 'not-logged-in' && state.bridge.info?.canSignIn
                ? [
                    ' ',
                    h(
                      'button',
                      {
                        class: 'btn small primary',
                        type: 'button',
                        onclick: () => {
                          setTab('settings');
                          signInAndTell();
                        },
                      },
                      'Sign in again',
                    ),
                  ]
                : null,
            ),
          ),
        );
      }
    } finally {
      session.busy = false;
      session.controller = null;
      // Unsaved turns (stopped, declined or failed) stay on screen until the next
      // question or reload, but are not part of the saved conversation.
      session.pendingNodes = null;
      updateComposer();
    }
  }

  function submit() {
    const session = currentSession();
    if (session?.busy) {
      session.controller?.abort();
      return;
    }
    const text = input.value;
    if (!text.trim()) return;
    input.value = '';
    autosize();
    send(text);
  }

  // ---- Events -------------------------------------------------------------------

  input.addEventListener('input', () => {
    autosize();
    updateComposer();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!currentSession()?.busy) submit();
    }
  });
  sendButton.addEventListener('click', submit);

  checkButton.addEventListener('click', async () => {
    const campaign = activeCampaign();
    if (!campaign) return;
    try {
      const { queued } = await rpc('sync.check', { campaignId: campaign.id });
      toast(queued ? 'Checking Discord for new messages…' : 'Already checking.');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  newChatButton.addEventListener('click', () => {
    const campaign = activeCampaign();
    const session = currentSession();
    if (!campaign || !session) return;
    session.controller?.abort();
    session.turns = [];
    session.pendingNodes = null;
    rpc('chat.set', { campaignId: campaign.id, turns: [] }).catch(() => {});
    renderChat(campaign, session);
    updateComposer();
    input.focus();
  });

  // Citations: jump to the cited message in Discord.
  chatEl.addEventListener('click', async (event) => {
    const chip = event.target.closest('.cite');
    if (!chip) return;
    const campaign = activeCampaign();
    if (!campaign) return;
    try {
      const archive = await ensureArchive(campaign);
      const result = resolveCitation(archive, chip.dataset.channel, chip.dataset.date, chip.dataset.time);
      if (result.path) tellHost({ type: 'navigate', path: result.path });
      else toast(result.error, 'error');
    } catch (error) {
      toast(error.message || String(error), 'error');
    }
  });

  // ---- Updates from state ---------------------------------------------------------

  let scanningSignature = '';
  let connectSignature = '';
  let bridgeTimer = null;

  /** While the setup steps are on screen, keep looking so they tick off by themselves. */
  function pollBridge(wanted) {
    if (wanted && !bridgeTimer) {
      bridgeTimer = setInterval(() => {
        if (state.shown && document.visibilityState === 'visible') checkBridge();
      }, 4000);
    } else if (!wanted && bridgeTimer) {
      clearInterval(bridgeTimer);
      bridgeTimer = null;
    }
  }

  function update() {
    const waitingOnBridge = state.settings.backend !== 'api' && state.bridge.checked && !claudeReady();
    pollBridge(waitingOnBridge && (state.tab === 'ask' || state.tab === 'settings'));
    if (state.tab !== 'ask') return;
    const kind = gate();
    const campaign = activeCampaign();
    const key = `${kind}|${campaign?.id || ''}|${state.settings.backend}`;

    if (kind === 'connect' && state.settings.backend !== 'api') {
      // Nothing is typed into this card, so it can be redrawn whenever the bridge or sign-in state changes.
      const sig = JSON.stringify([state.bridge, state.signIn]);
      if (key !== shownKey || sig !== connectSignature) {
        connectSignature = sig;
        clear(chatEl).appendChild(gateNode(kind));
      }
      shownKey = key;
      updateComposer();
      return;
    }

    if (kind === 'scanning') {
      // Progress numbers change; nothing here is typed into, so a rebuild is safe.
      const sig = JSON.stringify(channelsOf(campaign.id).map((c) => [c.id, c.sync, c.count, c.lastTs]));
      if (key !== shownKey || sig !== scanningSignature) {
        scanningSignature = sig;
        clear(chatEl).appendChild(gateNode(kind));
      }
    } else if (key !== shownKey) {
      if (kind === 'chat') {
        const session = sessionFor(campaign.id);
        renderChat(campaign, session);
        if (!session.loaded && !session.loading) {
          session.loading = true;
          loadSession(campaign, session);
        }
      } else {
        clear(chatEl).appendChild(gateNode(kind));
      }
    }
    shownKey = key;
    updateComposer();
  }

  function focus() {
    if (gate() === 'chat' && state.tab === 'ask') input.focus();
  }

  /** Put a question in the box (from the Catalog tab's "Ask about" button). */
  function prefill(text) {
    input.value = text;
    autosize();
    updateComposer();
    setTimeout(focus, 0);
  }

  return { el, update, focus, prefill };
}
