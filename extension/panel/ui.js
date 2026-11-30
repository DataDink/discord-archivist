// Toasts and dialogs. (Browser alert/confirm dialogs don't work inside an
// embedded frame, so the panel draws its own.)

import { add, h, icon } from './dom.js';

let toastHost = null;

export function toast(message, kind = 'info') {
  if (!toastHost) {
    toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(toastHost);
  }
  const el = h('div', { class: `toast${kind === 'error' ? ' error' : ''}` }, message);
  toastHost.appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

function openDialog(build) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const close = (value) => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      if (previousFocus && previousFocus.focus) previousFocus.focus();
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close(null);
      }
    };
    const dialog = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true' });
    const overlay = h('div', { class: 'overlay', onmousedown: (event) => event.target === overlay && close(null) }, dialog);
    build(dialog, close);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    const focusTarget = dialog.querySelector('[data-autofocus]') || dialog.querySelector('button');
    if (focusTarget) focusTarget.focus();
  });
}

/** @returns {Promise<boolean>} */
export async function confirmDialog({ title, body, confirmLabel = 'OK', danger = false }) {
  const result = await openDialog((dialog, close) => {
    add(dialog, 
      h('h2', null, title),
      h('p', null, body),
      h(
        'div',
        { class: 'buttons' },
        h('button', { class: 'btn', type: 'button', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: `btn ${danger ? 'danger solid' : 'primary'}`, type: 'button', 'data-autofocus': true, onclick: () => close(true) }, confirmLabel),
      ),
    );
  });
  return result === true;
}

/** @returns {Promise<string|null>} the entered text, or null if cancelled */
export function promptDialog({ title, body, label, value = '', placeholder = '', confirmLabel = 'Save' }) {
  return openDialog((dialog, close) => {
    const input = h('input', { class: 'input', type: 'text', value, placeholder, maxlength: 80, 'data-autofocus': true, 'aria-label': label || title });
    const submit = () => {
      const text = input.value.trim();
      if (text) close(text);
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submit();
    });
    add(dialog, 
      h('h2', null, title),
      body ? h('p', { class: 'muted' }, body) : null,
      input,
      h(
        'div',
        { class: 'buttons' },
        h('button', { class: 'btn', type: 'button', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'btn primary', type: 'button', onclick: submit }, confirmLabel),
      ),
    );
    setTimeout(() => input.select(), 0);
  });
}

/**
 * Runs a long job behind a dialog, then offers the result as a file to save.
 * The save is a real link the person clicks, which browsers always allow.
 * @param {object} opts
 * @param {string} opts.title
 * @param {(report: (text: string) => void) => Promise<{ blob: Blob, filename: string, summary: string }>} opts.job
 */
export function exportDialog({ title, job }) {
  return openDialog((dialog, close) => {
    const status = h('p', { class: 'muted' }, 'Preparing…');
    const buttons = h('div', { class: 'buttons' }, h('button', { class: 'btn', type: 'button', onclick: () => close(null) }, 'Cancel'));
    add(dialog, h('h2', null, title), status, buttons);
    job((text) => {
      status.textContent = text;
    })
      .then(({ blob, filename, summary }) => {
        if (!dialog.isConnected) return;
        const url = URL.createObjectURL(blob);
        status.textContent = summary;
        buttons.replaceChildren(
          h('button', { class: 'btn', type: 'button', onclick: () => close(null) }, 'Close'),
          h('a', { class: 'btn primary', href: url, download: filename, onclick: () => setTimeout(() => close(true), 300) }, icon('download', 15), 'Save file'),
        );
        setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
      })
      .catch((error) => {
        status.textContent = `Export failed: ${error?.message || error}`;
        status.className = 'error-text';
      });
  });
}
