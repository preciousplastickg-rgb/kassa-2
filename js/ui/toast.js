import { el } from './dom.js';

// One toast at a time, above the menu (playbook ux.md): 3 s, or 5 s with an action
// («Переименовано · Отменить»). Tapping the action runs it and hides the toast.
// While a sheet is open the page under it is inert and dimmed, so the toast goes
// into that sheet's dialog (shown above the sheet, css/backup.css).
const PLAIN_MS = 3000;
const ACTION_MS = 5000;
let current = null;

// Hides the toast on display. The shell calls it when the whole database is replaced:
// an «Отменить» of the old data must not write into the new one.
export function dismissToast() {
  current?.remove();
  current = null;
}

export function toast(text, { actionLabel = null, onAction = null, duration = null } = {}) {
  current?.remove();
  const withAction = Boolean(actionLabel && onAction);
  const node = el('div', {
    class: `toast${withAction ? ' has-action' : ''}`, role: 'status', 'aria-live': 'polite', 'data-testid': 'toast',
  }, el('span', { class: 'toast-text' }, text));
  if (withAction) {
    node.append(el('button', {
      class: 'toast-action',
      type: 'button',
      'data-testid': 'toast-action',
      onClick: () => {
        node.remove();
        if (current === node) current = null;
        onAction();
      },
    }, actionLabel));
  }
  const host = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
  host.append(node);
  current = node;
  setTimeout(() => {
    node.remove();
    if (current === node) current = null;
  }, duration ?? (withAction ? ACTION_MS : PLAIN_MS));
  return node;
}
