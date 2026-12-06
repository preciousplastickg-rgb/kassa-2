// «Сегодня / Вчера / Другая дата» (SPEC §6.2, CLAUDE.md UI): any past date, never a
// future one. Shared by the record form, first launch, openings and rates.
import { addDays, formatDate, todayIso } from '../money.js';
import { el } from './dom.js';
import { openSheet } from './sheet.js';
import { toast } from './toast.js';

// Resolves to the chosen 'YYYY-MM-DD', or undefined when the sheet is closed.
export function openDateSheet({ title = 'Дата', value, today = todayIso(), note = null } = {}) {
  return new Promise((resolve) => {
    const current = value || today;
    const yesterday = addDays(today, -1);
    const other = current !== today && current !== yesterday;
    const input = el('input', {
      class: 'date-input',
      type: 'date',
      max: today,
      value: current,
      'aria-label': 'Другая дата',
      'data-testid': 'date-input',
      onClick: () => {
        try { input.showPicker?.(); } catch { /* iOS opens its wheel by itself */ }
      },
      onChange: () => {
        const date = input.value;
        if (!date) return;
        if (date > today) {
          toast('Будущую дату выбрать нельзя');
          input.value = current;
          return;
        }
        sheet.close(date);
      },
    });
    const option = (date, label, testid) => el('button', {
      class: `nr-date-option${current === date ? ' selected' : ''}`, type: 'button', 'data-testid': testid, onClick: () => sheet.close(date),
    }, el('span', { class: 'nr-date-label' }, label), el('span', { class: 'nr-date-value' }, formatDate(date)));
    const sheet = openSheet({
      title,
      onClose: (date) => resolve(date || undefined),
      body: el('div', { class: 'nr-date-options' },
        option(today, 'Сегодня', 'date-today'),
        option(yesterday, 'Вчера', 'date-yesterday'),
        el('label', { class: `nr-date-option nr-date-other${other ? ' selected' : ''}`, 'data-testid': 'date-other' },
          el('span', { class: 'nr-date-label' }, 'Другая дата'),
          el('span', { class: 'nr-date-value' }, other ? formatDate(current) : 'любая прошлая'),
          input),
        note && el('p', { class: 'nr-date-note' }, note)),
    });
  });
}
