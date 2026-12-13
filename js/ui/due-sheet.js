// «Отдать до» (SPEC §6.2, §7.4; stage-5 plan §3.8): when a debt or a loan is due. Unlike
// ui/date-sheet.js the future is the point here: «Через неделю», «Через 2 недели», «Через
// месяц» counted from `from` (the record's or the loan's date), «Другая дата» (not before
// `from`, no upper limit) and «Без срока». One sheet for the form («В долг», a new loan)
// and the loan sheet. Reuses the date sheet's rows (.nr-date-* of form.css).
import { addDays, formatDate, todayIso } from '../money.js';
import { el } from './dom.js';
import { openSheet } from './sheet.js';
import { toast } from './toast.js';

const pad = (n) => String(n).padStart(2, '0');

// The same day a month later; a day the month lacks → its last day (31.01 → 28.02).
export function addMonth(date) {
  const [year, month, day] = date.split('-').map(Number);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const last = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  return `${nextYear}-${pad(nextMonth)}-${pad(Math.min(day, last))}`;
}

// The quick choices for a start date: [{ key, label, date, testid }].
export function dueChoices(from) {
  return [
    { key: 'week', label: 'Через неделю', date: addDays(from, 7), testid: 'due-week' },
    { key: '2weeks', label: 'Через 2 недели', date: addDays(from, 14), testid: 'due-2weeks' },
    { key: 'month', label: 'Через месяц', date: addMonth(from), testid: 'due-month' },
  ];
}

// value: the current 'YYYY-MM-DD' or null («Без срока»). Resolves to the chosen date, null
// for «Без срока», or undefined when the sheet is closed without a choice.
export function openDueSheet({ value = null, from = null, today = todayIso() } = {}) {
  return new Promise((resolve) => {
    const start = from || today;
    const choices = dueChoices(start);
    const quick = choices.some((choice) => choice.date === value);
    const other = Boolean(value) && !quick;
    let chosen = false;
    const pick = (date) => {
      chosen = true;
      sheet.close(date);
    };
    const input = el('input', {
      class: 'date-input',
      type: 'date',
      min: start,
      value: value || start,
      'aria-label': 'Другая дата',
      'data-testid': 'due-input',
      onClick: () => {
        try { input.showPicker?.(); } catch { /* iOS opens its wheel by itself */ }
      },
      onChange: () => {
        const date = input.value;
        if (!date) return;
        // iOS wheels do not keep to `min`.
        if (date < start) {
          toast(`Срок — не раньше ${formatDate(start)}`);
          input.value = value || start;
          return;
        }
        pick(date);
      },
    });
    const option = (date, label, testid, selected) => el('button', {
      class: `nr-date-option${selected ? ' selected' : ''}`, type: 'button', 'data-testid': testid, onClick: () => pick(date),
    }, el('span', { class: 'nr-date-label' }, label), el('span', { class: 'nr-date-value' }, date ? formatDate(date) : ''));
    const sheet = openSheet({
      title: 'Отдать до',
      onClose: (date) => resolve(chosen ? date : undefined),
      body: el('div', { class: 'nr-date-options', 'data-testid': 'due-sheet' },
        choices.map((choice) => option(choice.date, choice.label, choice.testid, choice.date === value)),
        el('label', { class: `nr-date-option nr-date-other${other ? ' selected' : ''}`, 'data-testid': 'due-other' },
          el('span', { class: 'nr-date-label' }, 'Другая дата'),
          el('span', { class: 'nr-date-value' }, other ? formatDate(value) : `с ${formatDate(start)}`),
          input),
        option(null, 'Без срока', 'due-none', !value)),
    });
  });
}
