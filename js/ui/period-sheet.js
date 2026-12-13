// The period sheet of «Отчёты» (stage-5 plan §5.7): the same choices as the journal's
// period chip — this month, last month, this year, all time, «Другой месяц…» (the months
// that have records) and «Свои даты…» (two date sheets). Built anew here: the journal keeps
// its own sheet in stage 5. Never a month or year after today's.
import { monthOf, pluralRu, todayIso } from '../money.js';
import { addMonths, isPeriod, periodLabel, periodRange } from '../pivot.js';
import { openDateSheet } from './date-sheet.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { openPicker } from './picker.js';
import { openSheet } from './sheet.js';

const MONTH = /^\d{4}-\d{2}$/;
const recordsWord = (n) => pluralRu(n, ['запись', 'записи', 'записей']);

// The months of «Другой месяц…», newest first: those with records (months: Map 'YYYY-MM' →
// number of records), never after today's month.
function monthItems(months, today) {
  const current = monthOf(today);
  return [...(months ?? new Map()).entries()]
    .filter(([month]) => MONTH.test(month) && month <= current)
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([month, n]) => ({ id: month, label: periodLabel(month, today), sub: `${n} ${recordsWord(n)}` }));
}

// Resolves to the chosen period ('YYYY-MM' | 'YYYY' | 'all' | 'YYYY-MM-DD_YYYY-MM-DD'), or
// undefined when nothing new was chosen (the sheet closed, the same period tapped).
// months: Map 'YYYY-MM' → count, or a function returning it (or a promise of it), asked only
// when «Другой месяц…» is tapped. testids: period-sheet; options period-current,
// period-last (not «period-prev»: that is the screen's «‹»), period-year, period-all,
// period-month, period-range.
export function openPeriodSheet({ period, today = todayIso(), months = null } = {}) {
  return new Promise((resolve) => {
    const shown = isPeriod(period) ? period : monthOf(today);
    const current = monthOf(today);
    const previous = addMonths(current, -1);
    const year = today.slice(0, 4);
    const otherMonth = MONTH.test(shown) && shown !== current && shown !== previous;
    const ownDates = shown.includes('_');
    const options = [
      { value: current, label: periodLabel(current, today), testid: 'period-current' },
      { value: previous, label: periodLabel(previous, today), testid: 'period-last' },
      { value: year, label: `${year} год`, testid: 'period-year' },
      { value: 'all', label: 'Всё время', testid: 'period-all' },
      {
        value: 'month', label: 'Другой месяц…', testid: 'period-month', sub: otherMonth ? periodLabel(shown, today) : null, selected: otherMonth,
      },
      {
        value: 'range', label: 'Свои даты…', testid: 'period-range', sub: ownDates ? periodLabel(shown, today) : null, selected: ownDates,
      },
    ];

    const finish = (value) => resolve(isPeriod(value) && value !== shown ? value : undefined);

    async function chooseMonth() {
      const list = typeof months === 'function' ? await months() : months;
      const picked = await openPicker({ title: 'Месяц', items: monthItems(list, today), selectedId: shown, autofocus: false });
      finish(typeof picked === 'string' ? picked : undefined);
    }

    async function chooseRange() {
      const range = periodRange(shown, today);
      const from = await openDateSheet({ title: 'С какого дня', value: range.from ?? `${current}-01`, today });
      if (!from) return finish(undefined);
      const to = await openDateSheet({ title: 'По какой день', value: range.to && range.to >= from ? range.to : today, today });
      if (!to) return finish(undefined);
      return finish(from <= to ? `${from}_${to}` : `${to}_${from}`);
    }

    let chosen;
    const sheet = openSheet({
      title: 'Период',
      onClose: () => {
        if (chosen === 'month') chooseMonth().catch(() => finish(undefined));
        else if (chosen === 'range') chooseRange().catch(() => finish(undefined));
        else finish(chosen);
      },
      body: el('div', { class: 'option-list', role: 'radiogroup', 'aria-label': 'Период' },
        options.map((option) => {
          const selected = option.selected ?? option.value === shown;
          return el('button', {
            class: `option-row${selected ? ' selected' : ''}`,
            type: 'button',
            role: 'radio',
            'aria-checked': String(selected),
            'data-testid': option.testid,
            onClick: () => {
              chosen = option.value;
              sheet.close();
            },
          },
          el('span', { class: 'option-label' }, option.label),
          option.sub && el('span', { class: 'jr-option-sub' }, option.sub),
          selected && icon('check', 'option-check'));
        })),
    });
    sheet.node.setAttribute('data-testid', 'period-sheet');
  });
}
