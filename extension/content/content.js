// Runs inside the Discord tab. Three small jobs:
//   1. Show the Archivist launcher and host the panel (an isolated extension page in an iframe).
//   2. Tell the panel which channel is on screen.
//   3. Carry out the background worker's read requests as ordinary same-origin fetches.
// It never reads Discord's page data, storage, or messages on screen.

(() => {
  if (window.top !== window) return;

  const ROOT_ID = 'discord-archivist-root';
  const SHUTDOWN_EVENT = 'discord-archivist:shutdown';
  const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
  const API_PATH = /^\/api\/v9\/(?:channels\/\d{15,21}(?:\/messages\?limit=\d{1,3}&after=\d{1,21})?|guilds\/\d{15,21})$/;
  const NAV_PATH = /^\/channels\/(?:@me|\d{15,21})\/\d{15,21}(?:\/\d{15,21})?$/;
  const MIN_WIDTH = 340;
  const DEFAULT_WIDTH = 440;

  // If an older copy of this script is still around (for example after the
  // extension was reloaded), ask it to clean up so only one copy is ever active.
  document.dispatchEvent(new CustomEvent(SHUTDOWN_EVENT));
  document.getElementById(ROOT_ID)?.remove();

  const cleanups = [];
  const shutdown = () => {
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
  document.addEventListener(SHUTDOWN_EVENT, shutdown, { once: true });

  const extensionAlive = () => {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };

  // ---- UI shell -----------------------------------------------------------

  // Built with DOM and CSSOM calls only (no HTML strings, no inline <style>), so
  // it works no matter how strict the page's content security policy is.
  const host = document.createElement('div');
  host.id = ROOT_ID;
  const shadow = host.attachShadow({ mode: 'closed' });

  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host { all: initial; }
    .launcher {
      position: fixed; right: 0; top: 38vh; z-index: 2147483000;
      width: 38px; height: 46px; padding: 0 0 0 4px; border: 0; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      border-radius: 12px 0 0 12px;
      background: #1e1f22; color: #e9b458;
      box-shadow: -2px 2px 10px rgba(0, 0, 0, .35), inset 1px 0 0 rgba(233, 180, 88, .35), inset 0 1px 0 rgba(233, 180, 88, .2), inset 0 -1px 0 rgba(233, 180, 88, .2);
      transition: width .15s ease, background .15s ease;
      touch-action: none; user-select: none; -webkit-user-select: none;
    }
    .launcher:hover, .launcher:focus-visible { width: 44px; background: #2b2d31; outline: none; }
    .launcher:focus-visible { box-shadow: -2px 2px 10px rgba(0, 0, 0, .35), inset 0 0 0 2px #e9b458; }
    .launcher svg { width: 22px; height: 22px; pointer-events: none; }
    .launcher[hidden], .panel[hidden] { display: none; }
    .panel {
      position: fixed; top: 0; right: 0; bottom: 0; z-index: 2147483001;
      width: ${DEFAULT_WIDTH}px; max-width: 100vw; background: #1e1f22;
      box-shadow: -8px 0 28px rgba(0, 0, 0, .45);
      transform: translateX(105%); transition: transform .2s ease; visibility: hidden;
    }
    .panel.open { transform: none; visibility: visible; }
    .panel iframe { width: 100%; height: 100%; border: 0; display: block; background: #1e1f22; }
    .panel.resizing iframe { pointer-events: none; }
    .grip { position: absolute; left: -4px; top: 0; bottom: 0; width: 9px; cursor: ew-resize; touch-action: none; }
    .grip::after { content: ''; position: absolute; left: 4px; top: 0; bottom: 0; width: 1px; background: rgba(255, 255, 255, .08); }
    .grip:hover::after, .panel.resizing .grip::after { width: 2px; left: 3px; background: #e9b458; }
    @media (prefers-reduced-motion: reduce) { .panel, .launcher { transition: none; } }
  `);
  shadow.adoptedStyleSheets = [sheet];

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function bookIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M12 6.5C10 5 7 4.6 4 5.2v12.6c3-.6 6-.2 8 1.3', 'M12 6.5c2-1.5 5-1.9 8-1.3v12.6c-3-.6-6-.2-8 1.3', 'M12 6.5v12.6']) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  const launcher = document.createElement('button');
  launcher.className = 'launcher';
  launcher.type = 'button';
  launcher.title = 'Open the Archivist (drag to move)';
  launcher.setAttribute('aria-label', 'Open the Archivist');
  launcher.hidden = true;
  launcher.appendChild(bookIcon());

  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.hidden = true;
  const grip = document.createElement('div');
  grip.className = 'grip';
  grip.title = 'Drag to resize';
  panel.appendChild(grip);

  shadow.append(launcher, panel);
  let iframe = null;
  let panelReady = false;
  let isOpen = false;

  document.documentElement.appendChild(host);
  cleanups.push(() => host.remove());

  function inApp() {
    return location.pathname.startsWith('/channels/');
  }

  function postToPanel(message) {
    if (!iframe || !panelReady || !iframe.contentWindow) return;
    iframe.contentWindow.postMessage({ source: 'discord-archivist-host', ...message }, EXTENSION_ORIGIN);
  }

  function currentTheme() {
    return document.documentElement.classList.contains('theme-light') ? 'light' : 'dark';
  }

  function locationMessage() {
    return { type: 'location', href: location.href, title: document.title, theme: currentTheme() };
  }

  function openPanel() {
    if (!extensionAlive()) return;
    if (!iframe) {
      iframe = document.createElement('iframe');
      iframe.title = 'Archivist';
      iframe.allow = 'clipboard-write';
      iframe.src = chrome.runtime.getURL('panel/panel.html');
      panel.appendChild(iframe);
    }
    panel.hidden = false;
    // Next frame, so the slide-in transition runs.
    requestAnimationFrame(() => panel.classList.add('open'));
    isOpen = true;
    launcher.hidden = true;
    iframe.focus();
    postToPanel({ type: 'shown' });
  }

  function closePanel() {
    panel.classList.remove('open');
    isOpen = false;
    launcher.hidden = !inApp();
    postToPanel({ type: 'hidden' });
  }

  function togglePanel() {
    if (isOpen) closePanel();
    else openPanel();
  }

  // ---- Launcher: click to open, drag vertically to move ---------------------

  function applyLauncherPosition(fraction) {
    const clamped = Math.min(0.9, Math.max(0.05, fraction));
    launcher.style.top = `${(clamped * 100).toFixed(1)}vh`;
  }

  chrome.storage.local.get(['launcherY', 'panelWidth']).then((stored) => {
    if (typeof stored.launcherY === 'number') applyLauncherPosition(stored.launcherY);
    if (typeof stored.panelWidth === 'number') panel.style.width = `${Math.max(MIN_WIDTH, stored.panelWidth)}px`;
  }).catch(() => {});

  let drag = null;
  launcher.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    drag = { startY: event.clientY, startTop: launcher.getBoundingClientRect().top, moved: false };
    launcher.setPointerCapture(event.pointerId);
  });
  launcher.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const delta = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(delta) < 5) return;
    drag.moved = true;
    applyLauncherPosition((drag.startTop + delta) / window.innerHeight);
  });
  launcher.addEventListener('pointerup', (event) => {
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    launcher.releasePointerCapture(event.pointerId);
    if (wasDrag) {
      const fraction = launcher.getBoundingClientRect().top / window.innerHeight;
      if (extensionAlive()) chrome.storage.local.set({ launcherY: fraction }).catch(() => {});
    } else {
      openPanel();
    }
  });
  launcher.addEventListener('pointercancel', () => {
    drag = null;
  });
  launcher.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPanel();
    }
  });

  // ---- Panel resize -------------------------------------------------------

  let resize = null;
  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    resize = { startX: event.clientX, startWidth: panel.getBoundingClientRect().width };
    grip.setPointerCapture(event.pointerId);
    panel.classList.add('resizing');
    panel.style.transition = 'none';
  });
  grip.addEventListener('pointermove', (event) => {
    if (!resize) return;
    const max = Math.max(MIN_WIDTH, Math.min(1000, window.innerWidth - 60));
    const width = Math.min(max, Math.max(MIN_WIDTH, resize.startWidth + (resize.startX - event.clientX)));
    panel.style.width = `${Math.round(width)}px`;
  });
  const endResize = (event) => {
    if (!resize) return;
    resize = null;
    panel.classList.remove('resizing');
    panel.style.transition = '';
    try {
      grip.releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    if (extensionAlive()) chrome.storage.local.set({ panelWidth: Math.round(panel.getBoundingClientRect().width) }).catch(() => {});
  };
  grip.addEventListener('pointerup', endResize);
  grip.addEventListener('pointercancel', endResize);

  // ---- Messages from the panel ---------------------------------------------

  function onWindowMessage(event) {
    if (event.origin !== EXTENSION_ORIGIN || !iframe || event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (!data || data.source !== 'discord-archivist-panel') return;
    if (data.type === 'ready') {
      panelReady = true;
      postToPanel(locationMessage());
      if (isOpen) postToPanel({ type: 'shown' });
    } else if (data.type === 'close') {
      closePanel();
    } else if (data.type === 'navigate' && typeof data.path === 'string' && NAV_PATH.test(data.path)) {
      // Ask Discord's own router to go there, the same way the back/forward buttons do.
      history.pushState({}, '', data.path);
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    }
  }
  window.addEventListener('message', onWindowMessage);
  cleanups.push(() => window.removeEventListener('message', onWindowMessage));

  // ---- Messages from the background worker ---------------------------------

  async function discordGet(path, token) {
    try {
      const response = await fetch(path, { method: 'GET', headers: { Authorization: token }, credentials: 'include' });
      return {
        ok: true,
        status: response.status,
        body: await response.text(),
        retryAfter: response.headers.get('retry-after'),
        remaining: response.headers.get('x-ratelimit-remaining'),
        resetAfter: response.headers.get('x-ratelimit-reset-after'),
      };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  function onRuntimeMessage(message, sender, sendResponse) {
    if (sender.id !== chrome.runtime.id || !message) return false;
    if (message.type === 'da:discord-get') {
      // Only read-only lookups of a channel, a channel's messages, or a server are allowed.
      if (typeof message.path !== 'string' || !API_PATH.test(message.path) || typeof message.token !== 'string') {
        sendResponse({ ok: false, error: 'blocked path' });
        return false;
      }
      discordGet(message.path, message.token).then(sendResponse);
      return true;
    }
    if (message.type === 'da:toggle-panel') {
      togglePanel();
      sendResponse(true);
    } else if (message.type === 'da:open-panel') {
      openPanel();
      sendResponse(true);
    }
    return false;
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  cleanups.push(() => {
    try {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // The extension context is already gone.
    }
  });

  // ---- Keep the panel informed about where the user is ----------------------

  let lastReported = '';
  let greeted = false;
  function tick() {
    if (!extensionAlive()) {
      shutdown();
      return;
    }
    if (!isOpen) launcher.hidden = !inApp();
    if (inApp() && !greeted) {
      greeted = true;
      chrome.runtime.sendMessage({ da: 'hello' }).catch(() => {});
    }
    const message = locationMessage();
    const signature = `${message.href}\n${message.title}\n${message.theme}`;
    if (signature !== lastReported && panelReady) {
      lastReported = signature;
      postToPanel(message);
    }
  }
  const timer = setInterval(tick, 800);
  cleanups.push(() => clearInterval(timer));
  tick();
})();
