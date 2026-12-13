// «Сверить остаток» `/reconcile?wallet=…&tab=…` (SPEC §7.3, §6.4 «Сверить остаток подробно»;
// stage-5 plan §5.5, decision D14): a date («Сегодня ▾», past only), a row per currency of
// the wallet (a balance or records in it): «По записям N» at the end of that date, «Факт»
// (own keypad, 0 is a fact), «Разница». A person and «Шеф» choose the sign with the words
// of the first launch — «На руках | Потрачено своих», «Должны шефу | Шеф должен» — and
// «По записям» and «Разница» use the same words, never a bare minus; a money wallet has no
// sign. «+ валюта», «Заметка», «Записать корректировку» (ledger.addAdjustments: one
// «Корректировка» per currency with a difference), then back to the card and «Корректировка
// записана · Отменить».
// A car (stage 6, SPEC §7.3 «Сверить остаток машины», plan §5.7, decision D11): one row in the
// car's currency titled «Остаток машины» («Долг подрядчика» while the car is handed over), no
// «+ валюта», no sign; the «Корректировка» goes at the receipt rate (ledger.addAdjustments).
import { rootOf, tabOf } from '../card-links.js';
import { toParams } from '../journal-query.js';
import { balanceAt, openingCategoryIds } from '../debts.js';
import { addAdjustments, deleteRecord } from '../ledger.js';
import {
  CURRENCIES, addDays, amountToTyping, currencyInfo, formatDate, formatMoney, parseAmount, todayIso,
} from '../money.js';
import { goBack } from '../nav.js';
import { getView } from '../store.js';
import { chip } from '../ui/chips.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openNumberSheet } from '../ui/number-sheet.js';
import { openPicker } from '../ui/picker.js';
import { toast } from '../ui/toast.js';
import { notFoundScreen, showError } from './dir-list.js';

const CURRENCY_RANK = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const NOTE_LIMIT = 500;

// The words of a person and «Шеф» (SPEC §6.5 «Первый запуск подробно»): [plus, minus].
const SIDES = {
  person: { plus: 'На руках', minus: 'Потрачено своих', order: ['plus', 'minus'] },
  boss: { plus: 'Шеф должен', minus: 'Должны шефу', order: ['minus', 'plus'] },
};

const currencyTitle = (code) => {
  const info = currencyInfo(code);
  if (!info) return code;
  const name = `${info.name.charAt(0).toUpperCase()}${info.name.slice(1)}`;
  return code === 'KGS' ? name : `${name}, ${info.symbol}`;
};

// A signed balance in words: «на руках 5 000 сом», «потрачено своих 5 000 сом», «должны шефу
// …», «шеф должен …»; a money wallet — the amount with its minus.
export function balanceWords(kind, value, currency) {
  const money = formatMoney(Math.abs(value), currency);
  if (kind === 'money') return formatMoney(value, currency);
  if (value === 0) return money;
  const side = SIDES[kind][value > 0 ? 'plus' : 'minus'];
  return `${side.charAt(0).toLowerCase()}${side.slice(1)} ${money}`;
}

// The difference in words: a money wallet «+5 000 сом» / «−5 000 сом»; a person or «Шеф» on
// the side of the balance by records (of the fact when that balance is 0): «на руках меньше
// на 3 000 сом», «должны шефу больше на 10 000 сом». A fact on the other side reads from the
// records' side too: на руках 25 000, fact «потрачено своих 5» → «на руках меньше на 25 005
// сом». 0 → «нет».
export function diffWords(kind, before, fact, currency) {
  const diff = fact - before;
  if (diff === 0) return 'нет';
  if (kind === 'money') return formatMoney(diff, currency, { signed: true });
  const plusSide = before !== 0 ? before > 0 : fact > 0;
  const side = SIDES[kind][plusSide ? 'plus' : 'minus'].toLowerCase();
  // On the plus side a bigger balance is «больше»; on the minus side a bigger balance is «меньше».
  const more = plusSide ? diff > 0 : diff < 0;
  return `${side} ${more ? 'больше' : 'меньше'} на ${formatMoney(Math.abs(diff), currency)}`;
}

export function renderReconcile({ view, params, isCurrent }) {
  const tab = tabOf(params, 'home');
  const walletId = params.get('wallet');
  const back = rootOf(tab);
  const today = todayIso();
  let date = today;
  let note = '';
  let saving = false;
  let data = null;
  let wallet = null;
  let kind = 'money';
  let car = false;
  let carTitle = '';
  let own = [];
  let openingIds = null;
  const shown = new Set(); // currencies on screen
  const facts = new Map(); // currency → { typed: string | null, minus: boolean }

  const head = formHead('Сверить остаток', { href: back });
  const title = head.querySelector('h1');
  title.classList.add('debt-title');
  const body = el('div', { class: 'debt-body reconcile-body' });

  function notFound() {
    notFoundScreen(view, 'Сверить остаток', back);
  }

  const beforeOf = (currency) => balanceAt(own, walletId, currency, date, { openingIds });

  function factOf(currency) {
    const entry = facts.get(currency);
    if (!entry || entry.typed === null) return null;
    const value = parseAmount(entry.typed) ?? 0;
    return entry.minus ? -value : value;
  }

  function dateLabel() {
    if (date === today) return 'Сегодня';
    if (date === addDays(today, -1)) return 'Вчера';
    return formatDate(date);
  }

  // Currencies of the wallet: those with records on either side, or a balance at the date.
  function walletCurrencies() {
    const codes = new Set();
    for (const record of own) {
      if (record.wallet_id === walletId) codes.add(record.currency);
      if (record.to_wallet_id === walletId) codes.add(record.to_currency ?? record.currency);
    }
    if (!codes.size) codes.add(wallet.currency ?? 'KGS');
    return codes;
  }

  async function chooseDate() {
    const next = await openDateSheet({ title: 'Дата сверки', value: date, today });
    if (!next || next === date || !isCurrent()) return;
    date = next;
    draw();
  }

  async function typeFact(currency) {
    const info = currencyInfo(currency);
    const affix = info?.symbolBefore ? { prefix: info.symbol } : { suffix: info?.symbol ?? currency };
    const entry = facts.get(currency) ?? { typed: null, minus: false };
    const typed = await openNumberSheet({
      title: `Факт · ${currencyTitle(currency)}`, value: entry.typed ?? '', allowZero: true, ...affix,
    });
    if (typed === undefined || !isCurrent()) return;
    facts.set(currency, { ...entry, typed });
    draw();
  }

  async function addCurrency() {
    const items = CURRENCIES.filter((currency) => !shown.has(currency.code))
      .map((currency) => ({ id: currency.code, label: currencyTitle(currency.code) }));
    const code = await openPicker({ title: 'Валюта', items });
    if (typeof code !== 'string' || !isCurrent()) return;
    shown.add(code);
    draw();
  }

  async function editNote() {
    const value = await openNameSheet({
      title: 'Заметка', value: note, placeholder: 'Сверка остатка: по записям …, факт …', maxLength: NOTE_LIMIT, allowEmpty: true,
    });
    if (value === undefined || !isCurrent()) return;
    note = value;
    draw();
  }

  function signChips(currency, before) {
    const sides = SIDES[kind];
    const entry = facts.get(currency) ?? { typed: null, minus: before < 0 || (kind === 'boss' && before === 0) };
    if (!facts.has(currency)) facts.set(currency, entry);
    return el('div', { class: 'chip-wrap reconcile-signs', 'data-testid': 'reconcile-sign', role: 'radiogroup', 'aria-label': 'Знак' },
      sides.order.map((side) => {
        const selected = entry.minus === (side === 'minus');
        const node = chip({
          label: sides[side],
          selected,
          testid: `reconcile-sign-${side}`,
          onClick: () => {
            facts.set(currency, { ...facts.get(currency), minus: side === 'minus' });
            draw();
          },
        });
        node.setAttribute('role', 'radio');
        node.setAttribute('aria-checked', String(selected));
        return node;
      }));
  }

  // The records of the wallet in that currency up to the end of the date (all time for today).
  function beforeHref(currency) {
    const first = own.reduce((min, record) => (min === null || record.date < min ? record.date : min), null);
    const period = date === today || first === null || first > date ? 'all' : `${first}_${date}`;
    return `#/records?${toParams({ period, filter: { wallet: walletId, currency }, tab }, today).toString()}`;
  }

  function row(currency) {
    const before = beforeOf(currency);
    if (kind === 'money' && !facts.has(currency)) facts.set(currency, { typed: null, minus: false });
    const signs = kind === 'money' ? null : signChips(currency, before);
    const entry = facts.get(currency);
    const fact = factOf(currency);
    const factText = entry.typed === null ? 'введите' : formatMoney(Math.abs(parseAmount(entry.typed) ?? 0), currency);
    return el('section', { class: 'card reconcile-row', 'data-testid': 'reconcile-row', 'data-currency': currency },
      el('div', { class: 'card-head' }, el('h2', {}, car ? carTitle : currencyTitle(currency))),
      el('ul', { class: 'rows' },
        // «По записям» opens the records it is made of (playbook principle 9).
        el('li', {}, el('a', { class: 'row row-button chevron debt-fact', href: beforeHref(currency), 'data-testid': 'reconcile-before-row' },
          el('span', { class: 'row-title debt-fact-label' }, 'По записям'),
          el('span', { class: 'debt-fact-value', 'data-testid': 'reconcile-before' }, balanceWords(kind, before, currency)))),
        signs && el('li', { class: 'reconcile-sign-row' }, signs),
        el('li', {}, el('button', {
          class: 'row row-button chevron debt-fact', type: 'button', 'data-testid': 'reconcile-fact', 'data-currency': currency, onClick: () => typeFact(currency).catch(showError),
        },
        el('span', { class: 'row-title debt-fact-label' }, 'Факт'),
        el('span', { class: `debt-fact-value${entry.typed === null ? ' debt-empty' : ''}` }, factText))),
        el('li', {}, el('div', { class: 'row debt-fact' },
          el('span', { class: 'row-title debt-fact-label' }, 'Разница'),
          el('span', { class: 'debt-fact-value', 'data-testid': 'reconcile-diff' }, fact === null ? '—' : diffWords(kind, before, fact, currency))))));
  }

  function hasDifference() {
    return [...shown].some((currency) => {
      const fact = factOf(currency);
      return fact !== null && fact !== beforeOf(currency);
    });
  }

  async function save() {
    if (saving || !hasDifference()) return;
    saving = true;
    const list = [...shown].map((currency) => ({ currency, amount: factOf(currency) })).filter((item) => item.amount !== null);
    let result;
    try {
      result = await addAdjustments(walletId, date, list, { note, today });
    } catch (error) {
      saving = false;
      showError(error);
      return;
    }
    goBack(back);
    const ids = result.records.map((record) => record.id);
    toast('Корректировка записана', {
      actionLabel: 'Отменить',
      onAction: () => Promise.all(ids.map((id) => deleteRecord(id, { reason: 'Отменено' }))).catch(showError),
    });
  }

  function draw() {
    if (!isCurrent() || !wallet) return;
    const codes = [...shown].sort((a, b) => (CURRENCY_RANK.get(a) ?? 9) - (CURRENCY_RANK.get(b) ?? 9));
    const ready = hasDifference();
    const top = view.scrollTop;
    body.replaceChildren(...[
      el('section', { class: 'card' }, el('ul', { class: 'rows' },
        // «Сегодня ▾» (SPEC) is the row's one affordance: no row chevron beside it.
        el('li', {}, el('button', {
          class: 'row row-button debt-fact', type: 'button', 'data-testid': 'reconcile-date', onClick: () => chooseDate().catch(showError),
        },
        el('span', { class: 'row-title debt-fact-label' }, 'На дату'),
        el('span', { class: 'debt-fact-value' }, `${dateLabel()} ▾`))))),
      ...codes.map(row),
      !car && shown.size < CURRENCIES.length && el('button', {
        class: 'button reconcile-add', type: 'button', 'data-testid': 'reconcile-currency', onClick: () => addCurrency().catch(showError),
      }, '+ валюта'),
      el('section', { class: 'card' }, el('ul', { class: 'rows' },
        el('li', {}, el('button', {
          class: 'row row-button chevron debt-fact', type: 'button', 'data-testid': 'reconcile-note', onClick: () => editNote().catch(showError),
        },
        el('span', { class: 'row-title debt-fact-label' }, 'Заметка'),
        el('span', { class: `debt-fact-value debt-text${note ? '' : ' debt-empty'}` }, note || 'по умолчанию'))))),
      el('button', {
        class: 'button button-primary button-save', type: 'button', 'data-testid': 'reconcile-save', disabled: !ready, onClick: () => save(),
      }, 'Записать корректировку'),
    ].filter(Boolean));
    view.scrollTop = top;
  }

  async function load() {
    data = await getView({ cars: true, today });
    if (!isCurrent()) return;
    wallet = walletId ? data.refs.walletById.get(walletId) : null;
    if (!wallet) {
      notFound();
      return;
    }
    car = wallet.kind === 'car';
    // A car reads as a money wallet (no sign chips, «+5 000 сом» differences).
    kind = car ? 'money' : wallet.boss ? 'boss' : wallet.kind === 'person' ? 'person' : 'money';
    carTitle = data.cars?.get(walletId)?.status === 'transferred' ? 'Долг подрядчика' : 'Остаток машины';
    title.textContent = `Сверить остаток · ${wallet.name}`;
    openingIds = openingCategoryIds(data.refs);
    own = data.live.filter((record) => record.wallet_id === walletId || record.to_wallet_id === walletId);
    if (car) shown.add(wallet.currency ?? 'KGS');
    else for (const code of walletCurrencies()) shown.add(code);
    draw();
  }

  view.replaceChildren(head, body);
  load().catch(showError);
}
