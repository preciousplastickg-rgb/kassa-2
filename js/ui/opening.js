// «Начальный остаток» of one wallet or person (SPEC §6.5, stage-2 plan 2.10): one line
// per currency, the app keypad for amounts and rates, a date per line. Used by the first
// launch and by «Новый кошелёк» / «Новый человек» / «Добавить начальный остаток» in Ещё.
import {
  amountToTyping, currencyInfo, formatDate, formatMoney, formatRate, parseAmount, parseRate, todayIso,
} from '../money.js';
import {
  addableCurrencies, currencyLabel, fromSheetLines, lineRateInfo, missingRateHint, newSheetLine, openingSummary, signLabels,
  toSheetLines,
} from '../start-draft.js';
import { openDateSheet } from './date-sheet.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { openNumberSheet } from './number-sheet.js';
import { openSheet } from './sheet.js';

// A long sum gets a smaller font, never a second line (playbook ux.md): up to
// «999 999 999 999,99 ₽» fits one line at 360 px.
const SIZE_M = 14; // characters shown, grouping and sign included
const SIZE_S = 17;
function amountSize(text) {
  if (text.length > SIZE_S) return ' size-s';
  return text.length > SIZE_M ? ' size-m' : '';
}

export { openingSummary };

const NBSP = ' ';

// wallet: { name, kind, boss }. lines: OpeningDraft[] to start from. rates: rows usable by
// rateOn (db rows + rates typed elsewhere in the same draft). exclude: currencies that
// already have an opening. Resolves to OpeningDraft[] («Готово», empty lines dropped),
// [] («Без остатка»), or undefined (closed). Lines also carry dateTyped (UI only).
export function openOpeningSheet({ wallet, lines = [], startDate, rates = [], exclude = [], today = todayIso() }) {
  return new Promise((resolve) => {
    const start = startDate && startDate <= today ? startDate : today;
    const state = toSheetLines(wallet, lines, start, exclude);
    const labels = signLabels(wallet);
    let child = false; // a keypad or date sheet is open over this one

    const list = el('div', { class: 'op-lines edit-sheet' });
    const hint = el('p', { class: 'op-hint', 'data-testid': 'opening-hint', 'aria-live': 'polite' });
    const done = el('button', {
      class: 'button button-primary op-done', type: 'button', 'data-action': 'opening-done', onClick: () => finish(),
    }, 'Готово');
    const skip = el('button', {
      class: 'button op-skip', type: 'button', 'data-action': 'opening-skip', onClick: () => sheet.close([]),
    }, 'Без остатка');

    const sheet = openSheet({
      title: `Начальный остаток · ${wallet.name}`,
      tall: true,
      onClose: (result) => resolve(Array.isArray(result) ? result : undefined),
      body: el('div', { class: 'op-sheet' }, list, el('div', { class: 'op-foot' }, hint, done, skip)),
    });
    sheet.node.setAttribute('data-testid', 'opening-sheet');

    // Where the focus is inside the lines: { currency, key } of the focused control.
    function focusKey(node) {
      if (!node || !list.contains(node)) return null;
      return { currency: node.closest('[data-currency]')?.dataset.currency ?? null, key: node.dataset.testid ?? node.dataset.action ?? null };
    }

    // After the lines are drawn again the focus goes back to the same control (or to the
    // buttons below), never to the sheet itself.
    function refocus(spot) {
      if (!spot) return;
      const { currency, key } = spot;
      const again = currency && key
        && list.querySelector(`[data-currency="${currency}"] [data-testid="${key}"], [data-currency="${currency}"] [data-action="${key}"]`);
      (again || (done.disabled ? skip : done)).focus({ preventScroll: true });
    }

    // One child sheet at a time; the lines are drawn again when it closes and the focus
    // goes back to the control that opened it (WebKit does not focus a tapped button).
    async function withChild(spot, run) {
      if (child) return;
      child = true;
      try {
        await run();
      } finally {
        child = false;
        render();
        refocus(spot);
      }
    }

    function editAmount(line, { added = false } = {}) {
      return withChild({ currency: line.currency, key: 'opening-amount' }, async () => {
        const info = currencyInfo(line.currency);
        const typed = await openNumberSheet({
          title: `Остаток, ${info.symbol}`,
          value: line.amount === null ? '' : amountToTyping(line.amount),
          decimals: 2,
          allowZero: true,
          prefix: info.symbolBefore ? info.symbol : '',
          suffix: info.symbolBefore ? '' : info.symbol,
        });
        const amount = typed === undefined ? null : parseAmount(typed);
        if (amount !== null) line.amount = amount;
        // A currency added by its chip and closed without an amount goes away again.
        else if (added && line.amount === null) state.splice(state.indexOf(line), 1);
      });
    }

    function editDate(line) {
      return withChild({ currency: line.currency, key: 'opening-date' }, async () => {
        const date = await openDateSheet({ title: 'Дата остатка', value: line.date, today });
        if (!date) return;
        line.date = date;
        line.dateTyped = date !== start;
      });
    }

    function editRate(line) {
      return withChild({ currency: line.currency, key: 'opening-rate' }, async () => {
        const info = lineRateInfo(line, rates);
        const symbol = currencyInfo(line.currency).symbol;
        const typed = await openNumberSheet({
          title: `Курс ${symbol} на ${formatDate(line.date)}`,
          value: info.rate ? formatRate(info.rate) : '',
          decimals: 4,
          maxWhole: 6,
          suffix: 'сом',
        });
        const rate = typed === undefined ? null : parseRate(typed);
        if (!rate) return;
        // The rate of that very day confirmed as it was stays «not typed»: nothing new to write.
        if (!info.typed && rate === info.rate && !info.from) return;
        line.rate = rate;
        line.rateTyped = true;
      });
    }

    function addCurrency(code) {
      const line = newSheetLine(wallet, code, start);
      state.push(line);
      render();
      editAmount(line, { added: true });
    }

    function finish() {
      if (missingRateHint(state, rates)) return;
      sheet.close(fromSheetLines(wallet, state, rates));
    }

    function signControl(line) {
      return el('div', { class: 'segments op-signs', role: 'radiogroup', 'aria-label': 'Знак остатка' },
        labels.order.map((sign) => el('button', {
          class: `segment${line.sign === sign ? ' selected' : ''}`,
          type: 'button',
          role: 'radio',
          'aria-checked': String(line.sign === sign),
          'data-testid': sign < 0 ? 'opening-sign-minus' : 'opening-sign-plus',
          onClick: () => {
            line.sign = sign;
            render();
          },
        }, sign < 0 ? labels.minus : labels.plus)));
    }

    function rateButton(line) {
      const info = lineRateInfo(line, rates);
      const symbol = currencyInfo(line.currency).symbol;
      let text;
      if (info.rate === null) text = `Курс ${symbol} на ${formatDate(line.date)} — ввести`;
      else text = `по${NBSP}${formatRate(info.rate)}${info.from ? ` от ${formatDate(info.from)}` : ''}`;
      const warn = info.rate === null || info.stale;
      return el('button', {
        class: `op-pill op-rate${warn ? ' warn' : ''}`,
        type: 'button',
        'data-testid': 'opening-rate',
        'aria-label': `Курс ${symbol}: ${text}`,
        onClick: () => editRate(line),
      }, text);
    }

    function lineNode(line) {
      const kgs = line.currency === 'KGS';
      const empty = line.amount === null;
      return el('section', { class: 'op-line', 'data-testid': 'opening-line', 'data-currency': line.currency },
        el('div', { class: 'op-line-head' },
          el('span', { class: 'op-currency' }, currencyLabel(line.currency)),
          !kgs && el('button', {
            class: 'icon-button op-remove',
            type: 'button',
            'data-action': 'opening-remove',
            'aria-label': 'Убрать',
            onClick: () => {
              state.splice(state.indexOf(line), 1);
              render();
            },
          }, '✕')),
        el('button', {
          class: `op-amount${empty ? ' empty' : ''}${empty ? '' : amountSize(formatMoney(line.amount, line.currency))}`,
          type: 'button',
          'data-testid': 'opening-amount',
          'aria-label': `Сумма, ${currencyInfo(line.currency).symbol}`,
          onClick: () => editAmount(line),
        }, empty ? '—' : formatMoney(line.amount, line.currency)),
        labels && signControl(line),
        // «на 01.12.2026»: the balance at the start of that day (SPEC §4.4).
        el('div', { class: 'op-meta' },
          el('button', {
            class: `op-pill op-date${line.dateTyped ? ' typed' : ''}`,
            type: 'button',
            'data-testid': 'opening-date',
            'aria-label': `Дата остатка ${formatDate(line.date)}`,
            onClick: () => editDate(line),
          }, icon('calendar', 'op-pill-icon'), `на${NBSP}${formatDate(line.date)}`),
          !kgs && rateButton(line)));
    }

    function render() {
      const top = list.scrollTop;
      const spot = focusKey(document.activeElement);
      const chips = addableCurrencies(state, exclude);
      list.replaceChildren(...[
        ...state.map(lineNode),
        state.length === 0 && el('p', { class: 'op-empty' }, 'Выберите валюту'),
        chips.length > 0 && el('div', { class: 'op-add' },
          el('span', { class: 'op-add-label' }, 'Другая валюта'),
          el('div', { class: 'op-add-chips' }, chips.map((code) => el('button', {
            class: 'chip op-add-chip',
            type: 'button',
            'data-testid': `opening-add-${code}`,
            'aria-label': `Добавить ${currencyLabel(code)}`,
            onClick: () => addCurrency(code),
          }, `+ ${currencyInfo(code).symbol}`)))),
      ].filter(Boolean));
      list.scrollTop = top;
      const missing = missingRateHint(state, rates);
      hint.textContent = missing ?? '';
      hint.hidden = !missing;
      done.disabled = Boolean(missing);
      refocus(spot);
    }

    render();
  });
}
