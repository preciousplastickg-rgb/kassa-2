// «Ещё → Курсы» (SPEC §4.3, stage 2 plan 2.7): the latest rate of each currency, and the
// rates of one currency by date. A rate for any past date is typed with the app keypad;
// only typed rates change or go (exchange and import rates only show). Records keep
// their own rate whatever happens here (invariant 2).
import { db } from '../db.js';
import {
  deleteRate, restoreRate, setRate, updateRate,
} from '../ledger.js';
import {
  CURRENCIES, currencyInfo, formatDate, formatRate, latestRate, parseRate, todayIso,
} from '../money.js';
import { el } from '../ui/dom.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { formHead } from '../ui/form.js';
import { openNumberSheet } from '../ui/number-sheet.js';
import { openPicker } from '../ui/picker.js';
import { setPlusAction } from '../ui/plus.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';
import {
  attempt, currencyLabel, emptyNote, notFoundScreen, refreshActive, showError, trackScreen,
} from './dir-list.js';

const FOREIGN = CURRENCIES.filter((currency) => currency.code !== 'KGS');
const SOURCE_TEXT = { typed: 'введён', exchange: 'из обмена', import: 'из переноса' };
const RATE_KEYPAD = { decimals: 4, maxWhole: 6, suffix: 'сом' };

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const isForeign = (code) => FOREIGN.some((currency) => currency.code === code);

// Newest date first; on one day the later entry first.
const byDateDesc = (a, b) => b.date.localeCompare(a.date) || String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''));

async function ratesOf(code) {
  return (await db.rates.toArray()).filter((row) => row.currency === code);
}

// A new typed rate: its date (any past one), then the rate on the keypad. A typed rate
// already on that day is shown and gets replaced (SPEC §4.3).
async function addRateFlow(code) {
  const date = await openDateSheet({ title: 'Дата курса' });
  if (!date) return;
  const same = (await ratesOf(code)).find((row) => row.date === date && row.source === 'typed');
  const typed = await openNumberSheet({
    title: `Курс ${symbolOf(code)} на ${formatDate(date)}`,
    value: same ? formatRate(same.rate) : '',
    note: same ? `На эту дату уже введён курс ${formatRate(same.rate)} — он заменится` : null,
    ...RATE_KEYPAD,
  });
  const rate = parseRate(typed);
  if (!rate) return;
  const saved = await setRate({ currency: code, date, rate });
  refreshActive();
  if (!same || same.rate === rate) {
    toast('Курс сохранён');
    return;
  }
  // The replaced value comes back like any other change of a rate here.
  toast('Курс заменён', {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await updateRate(saved.id, { rate: same.rate });
      refreshActive();
    }),
  });
}

// A change of a typed rate, with «Отменить» back to what it was.
async function changeRate(row, changes) {
  await updateRate(row.id, changes);
  refreshActive();
  toast('Курс изменён', {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await updateRate(row.id, { date: row.date, rate: row.rate });
      refreshActive();
    }),
  });
}

function rateActions(row, sheet) {
  const then = (flow) => () => {
    sheet.close();
    attempt(flow);
  };
  const action = (name, label, onClick, danger = false) => el('button', {
    class: `list-action entry-action${danger ? ' danger' : ''}`, type: 'button', 'data-action': name, onClick,
  }, label);
  return el('div', { class: 'entry-list' },
    action('rate-edit', 'Изменить курс', then(async () => {
      const typed = await openNumberSheet({
        title: `Курс ${symbolOf(row.currency)} на ${formatDate(row.date)}`, value: formatRate(row.rate), ...RATE_KEYPAD,
      });
      const rate = parseRate(typed);
      if (!rate || rate === row.rate) return;
      await changeRate(row, { rate });
    })),
    action('rate-date', 'Изменить дату', then(async () => {
      const date = await openDateSheet({ title: 'Дата курса', value: row.date });
      if (!date || date === row.date) return;
      await changeRate(row, { date });
    })),
    action('rate-delete', 'Удалить', then(async () => {
      const deleted = await deleteRate(row.id);
      refreshActive();
      toast('Курс удалён', {
        actionLabel: 'Отменить',
        onAction: () => attempt(async () => {
          await restoreRate(deleted);
          refreshActive();
        }),
      });
    }), true));
}

function openRateCard(row) {
  const typed = row.source === 'typed';
  const body = el('div', { class: 'edit-sheet entry-card', 'data-testid': 'rate-card' });
  const sheet = openSheet({ title: `${currencyLabel(row.currency)} · ${formatDate(row.date)}`, body });
  body.append(
    el('div', { class: 'entry-list' },
      el('div', { class: 'entry-fact' },
        el('span', { class: 'entry-fact-label' }, 'Курс'),
        el('span', { class: 'entry-fact-value rate-value' }, `${formatRate(row.rate)} сом`)),
      el('div', { class: 'entry-fact' },
        el('span', { class: 'entry-fact-label' }, 'Откуда'),
        el('span', { class: 'entry-fact-value' }, SOURCE_TEXT[row.source] ?? row.source))),
    typed
      ? rateActions(row, sheet)
      : el('p', { class: 'entry-note', 'data-testid': 'rate-readonly' }, 'Курс записан обменом или переносом — меняется правкой записи'),
  );
}

// /rates ------------------------------------------------------------------------------

export function renderRates({ view, isCurrent }) {
  setPlusAction({
    label: 'Новый курс',
    run: () => attempt(async () => {
      const code = await openPicker({
        title: 'Валюта',
        items: FOREIGN.map((currency) => ({ id: currency.code, label: currencyLabel(currency.code) })),
      });
      if (code) await addRateFlow(code);
    }),
  });
  const list = el('ul', { class: 'rows' });
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    const rows = await db.rates.toArray();
    if (!isCurrent() || thisLoad !== loads) return;
    const today = todayIso();
    list.replaceChildren(...FOREIGN.map((currency) => {
      const latest = latestRate(rows, currency.code, today);
      return el('li', {}, el('a', {
        class: 'row row-button chevron rate-currency',
        href: `#/rates/currency?code=${currency.code}`,
        'data-testid': 'rate-currency',
        'data-currency': currency.code,
      }, el('span', { class: 'row-main' },
        el('span', { class: 'row-title' }, currencyLabel(currency.code)),
        el('span', { class: `row-sub${latest ? '' : ' muted'}` }, latest ? `${formatRate(latest.rate)} от ${formatDate(latest.date)}` : 'нет курса'))));
    }));
  }

  trackScreen({ refresh: () => (isCurrent() ? load().catch(showError) : undefined) });
  view.replaceChildren(
    formHead('Курсы', { href: '#/more' }),
    el('section', { class: 'card' }, list),
    el('p', { class: 'stub-note rates-note' }, 'Курс — сомов за 1 единицу валюты. Записи хранят свой курс: правка здесь их не меняет.'),
  );
  load().catch(showError);
}

// /rates/currency?code=USD ------------------------------------------------------------

export function renderCurrencyRates({ view, params, isCurrent }) {
  const code = params.get('code') ?? '';
  if (!isForeign(code)) {
    notFoundScreen(view, 'Курс', '#/rates');
    return;
  }
  setPlusAction({ label: `Новый курс ${symbolOf(code)}`, run: () => attempt(() => addRateFlow(code)) });
  const body = el('div', { class: 'dir-body' });
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    const rows = (await ratesOf(code)).sort(byDateDesc);
    if (!isCurrent() || thisLoad !== loads) return;
    body.replaceChildren(rows.length === 0
      ? emptyNote()
      : el('section', { class: 'card' }, el('ul', { class: 'rows' }, rows.map((row) => el('li', {}, el('button', {
        class: 'row row-button rate-row',
        type: 'button',
        'data-testid': 'rate-row',
        'data-id': row.id,
        'data-source': row.source,
        onClick: () => openRateCard(row),
      }, el('span', { class: 'row-main' },
        el('span', { class: 'row-title rate-line' }, `${formatDate(row.date)} · ${formatRate(row.rate)}`),
        el('span', { class: 'row-sub' }, SOURCE_TEXT[row.source] ?? row.source))))))));
  }

  trackScreen({ refresh: () => (isCurrent() ? load().catch(showError) : undefined) });
  view.replaceChildren(formHead(currencyLabel(code), { href: '#/rates' }), body);
  load().catch(showError);
}
