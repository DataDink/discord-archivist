// Answering through a Claude subscription, by way of Claude Code.
//
// The panel can't run programs, so it talks to a small helper on this computer
// (bridge/host.mjs, registered with Chrome by bridge/install.mjs). The helper
// runs the Claude Code that is already installed and signed in here, with all
// of its file/shell/web tools switched off, and streams the answer back.
// Nothing about the Claude sign-in passes through the extension: when the
// sign-in has expired, the helper starts Claude Code's own sign-in and the
// extension only opens the page it names.

import { describeToolCall, explainLinksIn } from './archive.js';
import { buildSystem, historyPairs, sentStamp } from './claude.js';
import { describeNoteCall, isNoteTool } from '../src/shared/notes.js';

const HOST_NAME = 'com.discord_archivist.bridge';
const ARCHIVE_CHUNK = 1500; // messages per piece when handing the archive to the helper

// Claude Code's context is smaller than the raw API's, so "read everything" stops sooner.
export const CC_FULL_LIMIT_TOKENS = 140000;

export const CC_MODELS = [
  { id: '', label: "Automatic (your plan's default)", note: 'Whatever Claude Code picks for your plan.' },
  { id: 'sonnet', label: 'Sonnet', note: 'Fast and capable, and easier on your usage limits than Opus.' },
  { id: 'opus', label: 'Opus', note: 'The most thorough. Uses your limits the fastest.' },
  { id: 'haiku', label: 'Haiku', note: 'Fastest and lightest on your limits.' },
];

export class BridgeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'BridgeError';
    this.bridge = true;
    this.code = code;
  }
}

/** Why Chrome couldn't reach the helper, from the browser's own error text. */
function connectionProblem(detail) {
  if (/not found/i.test(detail)) return 'not-installed';
  return 'broken'; // registered, but it didn't start or isn't allowed for this copy of the extension
}

/**
 * Is everything in place to answer through Claude Code?
 * @returns {Promise<{ installed: boolean, claudeFound: boolean, loggedIn: boolean, ok: boolean,
 *   problem: null|'not-installed'|'broken'|'claude-not-found'|'not-logged-in', detail?: string,
 *   version?: string|null, plan?: string|null, method?: string|null, canSignIn?: boolean, canNote?: boolean }>}
 */
export function bridgeStatus() {
  return new Promise((resolve) => {
    const none = { installed: false, claudeFound: false, loggedIn: false, ok: false };
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      resolve({ ...none, problem: 'not-installed', detail: String(error?.message || error) });
      return;
    }
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        port.disconnect();
      } catch {
        // already closed
      }
      resolve(value);
    };
    const timer = setTimeout(() => done({ ...none, installed: true, problem: 'broken', detail: 'The bridge did not answer.' }), 30000);

    port.onMessage.addListener((message) => {
      if (message?.type !== 'status') return;
      const claudeFound = !!message.claude?.found;
      // An older Claude Code can't report its sign-in; assume it is fine and let a real question say otherwise.
      const loggedIn = claudeFound && (message.auth ? !!message.auth.loggedIn : true);
      done({
        installed: true,
        claudeFound,
        loggedIn,
        ok: claudeFound && loggedIn,
        problem: !claudeFound ? 'claude-not-found' : !loggedIn ? 'not-logged-in' : null,
        version: message.claude?.version || null,
        plan: message.auth?.plan || null,
        method: message.auth?.method || null,
        // Signing in from the panel needs a helper that knows how (version 2 on) and a
        // Claude Code with the "auth" commands (one that could report its sign-in).
        canSignIn: claudeFound && Number(message.bridge) >= 2 && !!message.auth,
        // Keeping notes needs a helper that offers the note tools (version 3 on).
        canNote: Number(message.bridge) >= 3,
      });
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message || 'The bridge closed unexpectedly.';
      const problem = connectionProblem(detail);
      done({ ...none, installed: problem !== 'not-installed', problem, detail });
    });
    port.postMessage({ type: 'status' });
  });
}

function buildPrompt(archive, turns, question, at) {
  // A link to a Discord message in a question is shown to Claude as the place it points at.
  const shown = (text) => explainLinksIn(archive, text);
  const parts = [];
  const pairs = historyPairs(turns);
  if (pairs.length) {
    parts.push('Earlier in this conversation:');
    for (const [user, assistant] of pairs) {
      parts.push(`<user sent="${sentStamp(user.at)}">\n${shown(user.text)}\n</user>\n<archivist>\n${assistant.text}\n</archivist>`);
    }
    parts.push('The new question:');
  }
  parts.push(`${shown(question)}\n\n(Sent ${sentStamp(at)}.)`);
  return parts.join('\n\n');
}

function slimChannel(channel) {
  const { id, name, kind, guildId, guildName, parentName } = channel;
  return { id, name, kind, guildId, guildName, parentName };
}

/**
 * One run of the helper: optional pieces of archive first, then a single request.
 * Resolves with what Claude Code wrote; rejects with a BridgeError.
 */
function runBridge({ request, pieces = [], signal, onText = () => {}, onStatus = () => {}, onNote = () => {} }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BridgeError('cancelled'));
      return;
    }
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      reject(new BridgeError('not-installed', String(error?.message || error)));
      return;
    }

    let text = '';
    let lookups = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      try {
        port.disconnect(); // also tells the helper to stop Claude Code if it is still running
      } catch {
        // already closed
      }
      fn(value);
    };
    const onAbort = () => settle(reject, new BridgeError('cancelled'));
    signal?.addEventListener('abort', onAbort);

    port.onMessage.addListener((message) => {
      if (!message) return;
      if (message.type === 'thinking') {
        onStatus('Thinking…');
      } else if (message.type === 'text') {
        text += message.text;
        onStatus(null);
        onText(text);
      } else if (message.type === 'tool') {
        if (isNoteTool(message.name)) {
          onStatus(`${describeNoteCall(message.name, message.input)}…`);
        } else {
          lookups++;
          onStatus(`${describeToolCall(message.name, message.input)}…`);
        }
      } else if (message.type === 'note') {
        // A change to the Archivist's notes that the helper's note tool accepted.
        if (message.op) onNote(message.op);
      } else if (message.type === 'result') {
        settle(resolve, {
          text: text.trim() ? text : message.text || '',
          usage: message.usage || null,
          model: message.model || null,
          lookups: message.lookups ?? lookups,
          truncated: !!message.truncated,
          streamed: !!text,
        });
      } else if (message.type === 'error') {
        const error = new BridgeError(message.code || 'failed', message.message);
        error.streamed = !!text;
        settle(reject, error);
      }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message || 'The bridge closed unexpectedly.';
      const error = new BridgeError(connectionProblem(detail) === 'not-installed' ? 'not-installed' : 'disconnected', detail);
      error.streamed = !!text;
      settle(reject, error);
    });

    try {
      for (const piece of pieces) port.postMessage(piece);
      port.postMessage(request);
    } catch (error) {
      settle(reject, new BridgeError('disconnected', String(error?.message || error)));
    }
  });
}

async function askOnce({ model, archive, mode, turns, question, at, signal, onText, onStatus, notes = null }) {
  onStatus(mode === 'full' ? 'Handing the archive to Claude Code…' : 'Starting Claude Code…');
  const pieces = [];
  if (mode === 'search') {
    // The lookup tools run next to Claude Code, so they need the messages too.
    for (const entry of archive.entries) {
      let first = true;
      for (let i = 0; i < entry.messages.length || first; i += ARCHIVE_CHUNK) {
        const piece = { type: 'archive', messages: entry.messages.slice(i, i + ARCHIVE_CHUNK) };
        if (first) piece.entry = { channel: slimChannel(entry.channel), label: entry.label };
        first = false;
        pieces.push(piece);
      }
    }
  }
  const request = {
    type: 'ask',
    mode,
    model: model || null,
    campaign: { name: archive.campaign.name, notes: '' },
    system: buildSystem(archive, mode, { noteTools: !!notes }).map((block) => block.text).join('\n\n'),
    prompt: buildPrompt(archive, turns, question, at),
  };
  // With its notes as they stand, the helper offers Claude Code the two note tools.
  if (notes) request.notes = Array.isArray(archive.notes) ? archive.notes : [];

  // Each change the note tools accept is stored as it is reported, in order.
  let noteChanges = 0;
  let storing = Promise.resolve();
  const onNote = (op) => {
    storing = storing
      .then(() => notes.apply(op))
      .then((outcome) => {
        if (outcome?.changed) noteChanges++;
      })
      .catch(() => {});
  };
  try {
    const result = await runBridge({ request, pieces, signal, onText, onStatus, onNote: notes ? onNote : undefined });
    await storing;
    return { ...result, mode, noteChanges };
  } catch (error) {
    await storing; // what was noted before the failure is kept
    throw error;
  }
}

/**
 * One question, one answer, no archive tools: used for building the catalog.
 * @returns {Promise<{ text: string, usage: object|null }>}
 */
export function completeWithClaudeCode({ model, system, prompt, signal }) {
  // Listing who and what is in a stretch of logs needs careful reading, not long deliberation;
  // without a cap some models spend ten times the answer's length on thinking.
  return runBridge({ request: { type: 'ask', mode: 'full', model: model || null, effort: 'low', maxThinkingTokens: 4000, system, prompt }, signal });
}

/**
 * Sign Claude Code in again, through its own "claude auth login".
 *
 * The helper reports the sign-in page; `onLink(url)` is expected to open it
 * (url is null when Claude Code opened the page in the default browser
 * itself). Resolves once Claude Code says the sign-in worked; rejects with a
 * BridgeError, code "cancelled" when `signal` is aborted. Stopping part-way
 * leaves the existing sign-in as it was.
 */
export function signInToClaudeCode({ signal, onLink = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BridgeError('cancelled'));
      return;
    }
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      reject(new BridgeError('not-installed', String(error?.message || error)));
      return;
    }
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(noAnswer);
      signal?.removeEventListener('abort', onAbort);
      try {
        port.disconnect(); // also stops Claude Code's sign-in if it is still waiting
      } catch {
        // already closed
      }
      fn(value);
    };
    const onAbort = () => settle(reject, new BridgeError('cancelled'));
    signal?.addEventListener('abort', onAbort);
    // A helper from an older copy of the extension doesn't know this request and stays silent.
    const noAnswer = setTimeout(() => settle(reject, new BridgeError('bridge-outdated')), 10000);

    port.onMessage.addListener((message) => {
      if (!message) return;
      if (message.type === 'login-started') clearTimeout(noAnswer);
      else if (message.type === 'login-link') onLink(typeof message.url === 'string' ? message.url : null);
      else if (message.type === 'login-result') settle(resolve, message.auth || null);
      else if (message.type === 'error') settle(reject, new BridgeError(message.code || 'login-failed', message.message));
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message || 'The bridge closed unexpectedly.';
      settle(reject, new BridgeError(connectionProblem(detail) === 'not-installed' ? 'not-installed' : 'disconnected', detail));
    });
    try {
      port.postMessage({ type: 'login' });
    } catch (error) {
      settle(reject, new BridgeError('disconnected', String(error?.message || error)));
    }
  });
}

/**
 * Ask one question through Claude Code. Same contract as ask() in claude.js.
 * If handing over the whole archive fails outright (too large for the model's
 * context, for instance), it tries again in search mode.
 */
export async function askClaudeCode(opts) {
  if (opts.mode !== 'full') return askOnce(opts);
  try {
    return await askOnce(opts);
  } catch (error) {
    const retry = error?.bridge && error.code === 'failed' && !error.streamed && !opts.signal?.aborted;
    if (!retry) throw error;
    opts.onText('');
    try {
      return { ...(await askOnce({ ...opts, mode: 'search' })), fellBack: true };
    } catch {
      throw error; // the first failure is the informative one (a usage limit, for example)
    }
  }
}

/** A sentence a person can act on, or null when the question was stopped on purpose. */
export function describeBridgeError(error) {
  switch (error.code) {
    case 'cancelled':
      return null;
    case 'not-installed':
      return "The Claude Code bridge isn't set up on this computer. Open Settings to see the one-time setup.";
    case 'claude-not-found':
      return "Claude Code wasn't found on this computer. Install it, then run the bridge installer again.";
    case 'not-logged-in':
      return 'Claude Code is not signed in, or its sign-in has expired. Sign in again, then ask once more.';
    case 'login-failed':
      return `The sign-in did not go through. ${error.message || ''}`.trim();
    case 'login-timeout':
      return 'The sign-in page was not finished in time. Nothing was changed; try again when you are ready.';
    case 'bridge-outdated':
      return 'The bridge on this computer belongs to an older copy of the extension and cannot sign in. Run the bridge installer again, or sign in from a terminal by running “claude”.';
    case 'disconnected':
      return `The connection to Claude Code closed unexpectedly. ${error.message || ''} If you moved the extension folder, run the bridge installer again.`;
    default:
      return `Claude Code reported a problem: ${error.message || 'unknown error'}`;
  }
}

/** "claude-haiku-4-5-20251001" -> "Haiku 4.5". Unknown shapes are returned as they are. */
export function prettyModel(id) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[.*\])?$/.exec(String(id || ''));
  if (!m) return String(id || '');
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}
