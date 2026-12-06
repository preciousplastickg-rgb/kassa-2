// Parts shared by screens and forms (from 1.7.0, without its ledger dependency).
import { el } from './dom.js';

const BACK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

// The button returns to the screen that opened this one; href is where it leads
// when nothing is under it (the app was opened right on this screen).
// A form closes with ✕, a page goes back with an arrow.
export function backButton(href = '#/', { modal = false } = {}) {
  const button = el('a', {
    class: `icon-button${modal ? '' : ' back-button'}`, href, 'data-back': true, 'aria-label': modal ? 'Закрыть' : 'Назад',
  });
  if (modal) button.textContent = '✕';
  else button.innerHTML = BACK_ICON;
  return button;
}

export function formHead(title, { href = '#/', right = null, modal = false } = {}) {
  return el('header', { class: 'form-head' },
    backButton(href, { modal }),
    el('h1', {}, title),
    right ?? el('span', {}));
}
