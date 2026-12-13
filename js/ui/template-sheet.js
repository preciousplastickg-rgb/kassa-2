// The fields of a regular payment (SPEC §7.7; stage-6 plan §3.6): «Повторять каждый месяц»
// of a record's card (D) and the template mode of the form (C). «Название» (prefilled, not
// focused on open: the system keyboard would cover the sheet), «Число месяца» (the app's
// keypad, 1–31), «Сумма точная | Сумма примерная», «С месяца» (this, next, «Другой…»),
// «По месяц» («Без конца», «Другой…»), a read-only line of what the payment is, and
// «Сохранить» in the sticky footer (visible without scrolling at 360×740). The template
// card edits its fields one by one, not through this sheet.
import { monthTitle } from '../describe.js';
import { todayIso } from '../money.js';
import { cleanName } from '../names.js';
import { chip } from './chips.js';
import { el } from './dom.js';
import { openNumberSheet } from './number-sheet.js';
import { openPicker } from './picker.js';
import { openSheet } from './sheet.js';
import { toast } from './toast.js';

const TITLE_MAX = 60;
const DAY_NOTE = 'Если в месяце меньше дней — последний день';
const pad = (n) => String(n).padStart(2, '0');
const isMonth = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

// 'YYYY-MM' moved by n months (n may be negative).
export function addMonths(month, n) {
  const [year, number] = month.split('-').map(Number);
  const index = year * 12 + (number - 1) + n;
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}`;
}

export function daysInMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).getUTCDate();
}

// The month a new template starts: this month when its payment date (the day, or the
// month's last day) is today or later, else the next month — a template made on the 15th
// for the 5th does not start overdue.
export function defaultStartMonth(day, today = todayIso()) {
  const month = today.slice(0, 7);
  const due = `${month}-${pad(Math.min(day, daysInMonth(month)))}`;
  return due >= today ? month : addMonths(month, 1);
}

// «Декабрь» in the current year, «Январь 2027» in another one.
function monthChipLabel(month, today) {
  const title = monthTitle(month);
  return month.slice(0, 4) === today.slice(0, 4) ? title.replace(/ \d{4}$/, '') : title;
}

// Months from `from` to `to` for «Другой…», grouped by year.
function monthItems(from, to) {
  const items = [];
  for (let month = from; month <= to; month = addMonths(month, 1)) {
    items.push({ id: month, label: monthTitle(month), group: month.slice(0, 4) });
  }
  return items;
}

const titleError = (text) => {
  if (!text) return 'Введите название';
  if (text.length > TITLE_MAX) return `Не длиннее ${TITLE_MAX} знаков`;
  return null;
};

// → Promise of { title, day, amount_fixed, start_month, end_month }, or undefined when the
// sheet is closed without «Сохранить». summary: «Расход · М-банк · Офис · Аренда · 60 000 сом».
// heading (optional): the sheet's title, «Регулярный платёж» by default.
export function openTemplateSheet({
  title = '', day = null, amountFixed = true, startMonth = null, endMonth = null, summary = '', today = todayIso(),
  heading = 'Регулярный платёж',
} = {}) {
  return new Promise((resolve) => {
    const state = {
      day: Number.isSafeInteger(day) && day >= 1 && day <= 31 ? day : Number(today.slice(8, 10)),
      fixed: amountFixed !== false,
      start: isMonth(startMonth) ? startMonth : null,
      end: isMonth(endMonth) ? endMonth : null,
    };
    // Until the user picks «С месяца», it follows the day (defaultStartMonth).
    let startPicked = Boolean(state.start);
    const thisMonth = today.slice(0, 7);
    const nextMonth = addMonths(thisMonth, 1);
    const startOf = () => (startPicked ? state.start : defaultStartMonth(state.day, today));
    let saved = false;
    let busy = false;

    const input = el('input', {
      class: 'input',
      type: 'text',
      value: cleanName(title),
      autocomplete: 'off',
      enterKeyHint: 'done',
      'aria-label': 'Название',
      'data-testid': 'template-title',
      onInput: () => update(),
      onKeydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          input.blur();
        }
      },
    });
    const titleNote = el('p', { class: 'name-similar error', 'data-testid': 'template-title-error', 'aria-live': 'polite' });
    const parts = el('div', { class: 'edit-fields' });
    const saveButton = el('button', {
      class: 'button button-primary button-save', type: 'button', 'data-testid': 'template-save', onClick: () => submit(),
    }, 'Сохранить');

    const body = el('div', { class: 'edit-sheet template-sheet', 'data-testid': 'template-sheet' },
      summary && el('p', { class: 'entry-note', 'data-testid': 'template-summary' }, summary),
      el('label', { class: 'edit-field' }, el('span', { class: 'chips-label' }, 'Название'), input, titleNote),
      parts,
      el('div', { class: 'sheet-save-bar' }, saveButton));

    const endError = () => (state.end && state.end < startOf() ? '«По месяц» — не раньше «С месяца»' : null);

    function update() {
      const error = titleError(cleanName(input.value));
      // An empty name says so only after it was touched; too long — at once.
      titleNote.textContent = error && (input.value !== '' || input.dataset.touched) ? error : '';
      if (input.value !== '') input.dataset.touched = 'true';
      saveButton.disabled = Boolean(error) || Boolean(endError()) || busy;
    }

    async function chooseDay() {
      if (busy) return;
      busy = true;
      try {
        const typed = await openNumberSheet({ title: 'Число месяца', value: String(state.day), decimals: 0, maxWhole: 2, note: DAY_NOTE });
        if (typed === undefined) return;
        const value = Number(String(typed).replace(/\D/g, ''));
        if (!Number.isSafeInteger(value) || value < 1 || value > 31) {
          toast('Число месяца — от 1 до 31');
          return;
        }
        state.day = value;
      } finally {
        busy = false;
        render();
      }
    }

    async function chooseMonth(which) {
      if (busy) return;
      busy = true;
      try {
        const start = startOf();
        const items = which === 'start'
          ? monthItems(addMonths(thisMonth, -12), addMonths(thisMonth, 24))
          : monthItems(start, addMonths(start, 36));
        const id = await openPicker({
          title: which === 'start' ? 'С месяца' : 'По месяц',
          items,
          selectedId: which === 'start' ? start : state.end,
          autofocus: false,
        });
        if (!isMonth(id)) return;
        if (which === 'start') {
          state.start = id;
          startPicked = true;
        } else state.end = id;
      } finally {
        busy = false;
        render();
      }
    }

    const choice = (label, selected, testid, onClick) => chip({ label, selected, testid, onClick });

    function render() {
      const start = startOf();
      const other = start !== thisMonth && start !== nextMonth;
      const endText = endError();
      parts.replaceChildren(...[
        el('div', { class: 'entry-list' },
          el('button', {
            class: 'entry-fact entry-fact-button', type: 'button', 'data-testid': 'template-day', onClick: () => chooseDay(),
          },
          el('span', { class: 'entry-fact-label' }, 'Число месяца'),
          el('span', { class: 'entry-fact-value' }, String(state.day)))),
        state.day >= 29 && el('p', { class: 'entry-note', 'data-testid': 'template-day-note' }, DAY_NOTE),
        el('div', {
          class: 'segments dir-segments', role: 'radiogroup', 'aria-label': 'Сумма', 'data-no-swipe': true,
        }, [[true, 'Сумма точная', 'template-amount-fixed'], [false, 'Сумма примерная', 'template-amount-approx']].map(([value, label, testid]) => el('button', {
          class: `segment${state.fixed === value ? ' selected' : ''}`,
          type: 'button',
          role: 'radio',
          'aria-checked': String(state.fixed === value),
          'data-testid': testid,
          onClick: () => {
            state.fixed = value;
            render();
          },
        }, label))),
        el('div', { class: 'edit-field' },
          el('span', { class: 'chips-label' }, 'С месяца'),
          el('div', { class: 'chip-wrap' },
            choice(monthChipLabel(thisMonth, today), start === thisMonth, 'template-start-this', () => {
              state.start = thisMonth;
              startPicked = true;
              render();
            }),
            choice(monthChipLabel(nextMonth, today), start === nextMonth, 'template-start-next', () => {
              state.start = nextMonth;
              startPicked = true;
              render();
            }),
            choice(other ? monthTitle(start) : 'Другой…', other, 'template-start-other', () => chooseMonth('start')))),
        el('div', { class: 'edit-field' },
          el('span', { class: 'chips-label' }, 'По месяц'),
          el('div', { class: 'chip-wrap' },
            choice('Без конца', !state.end, 'template-end-none', () => {
              state.end = null;
              render();
            }),
            choice(state.end ? monthTitle(state.end) : 'Другой…', Boolean(state.end), 'template-end-other', () => chooseMonth('end'))),
          endText && el('p', { class: 'name-similar error', 'data-testid': 'template-end-error' }, endText)),
      ].filter(Boolean));
      update();
    }

    function submit() {
      const text = cleanName(input.value);
      input.dataset.touched = 'true';
      update();
      if (titleError(text) || endError() || busy) return;
      saved = true;
      sheet.close({ title: text, day: state.day, amount_fixed: state.fixed, start_month: startOf(), end_month: state.end });
    }

    const sheet = openSheet({
      title: heading,
      body,
      onClose: (result) => resolve(saved ? result : undefined),
    });
    render();
  });
}
