// «Журнал» (SPEC §6.3, stage-3 plan 2.4) and the nested record lists `/records` opened
// from a number (a wallet, an object, «кто»). Records by day, newest first, with day
// totals; search over all time; chips (period, объект, кто, категория, метка, «Фильтры»);
// totals per currency ≈ сом and «в долг» at the bottom with «Excel»; row swipes
// (left «Удалить», right «Повторить»). Every sum comes from pivot over flatten (invariant
// 9): the rows are matched once per render (matchRow) and handed to every pivot. The
// period, filters and search live in the address (js/journal-query.js).
import { onRecordsChanged } from '../changes.js';
import { db } from '../db.js';
import { canEditInForm, dayTitle, filterLabel, partyLabel } from '../describe.js';
import { SHEETS, exportExcel } from '../excel.js';
import {
  currencyLine, dayTotalText, hasFilter, journalList, newestRows, parseQuery, searchRecords, sheetFilterCount, toParams,
} from '../journal-query.js';
import { deleteRecord, restoreRecord } from '../ledger.js';
import {
  CURRENCIES, currencyInfo, formatMoney, monthName, monthOf, pluralRu, todayIso,
} from '../money.js';
import { shortName } from '../names.js';
import { navigate, replaceParams } from '../nav.js';
import {
  KIND_LABELS, addMonths, periodLabel, periodRange,
} from '../pivot.js';
import { getRefs, getView, isWarm } from '../store.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { icon } from '../ui/icons.js';
import { openPicker } from '../ui/picker.js';
import { recordRow } from '../ui/record-row.js';
import { deliverFile } from '../ui/share.js';
import { openSheet } from '../ui/sheet.js';
import { attachSwipeRow, closeSwipeRows } from '../ui/swipe-row.js';
import { toast } from '../ui/toast.js';
import { failureText } from './backup.js';
import { checkLine } from './check.js';
import { showError } from './dir-list.js';

const PAGE = 200;
const SEARCH_DELAY_MS = 150;
const KIND_ORDER = ['in', 'out', 'move', 'credit', 'pay', 'borrow', 'repay'];
const MONTH = /^\d{4}-\d{2}$/;
const YEAR = /^\d{4}$/;
const SEARCH_PATH = 'M10.5 17.5a7 7 0 1 0 0-14 7 7 0 0 0 0 14 M15.6 15.6L20.5 20.5';

// Rows rendered per address: «‹ Назад» and a re-render on change render at least as many,
// so the scroll lands where it was (playbook: long lists).
const shownCounts = new Map();
// Flat rows of a store generation, newest first (by date, then number; FIFO parts of
// one payment stay together). One sort per generation, not per render.
const sortedCache = new WeakMap();
const facetCache = new WeakMap();

// «Деньги» in «Фильтры»: the rows of the «Приход» / «Расход» totals (SPEC §9.3).
const FLOW_LABELS = { in: 'Приход', out: 'Расход' };
const FLOW_ITEMS = [{ id: 'in', label: 'Приход' }, { id: 'out', label: 'Расход' }];

// The root of a stack: where «‹» of a nested screen leads when nothing is under it.
export function tabRoot(tab) {
  return !tab || tab === 'home' ? '#/' : `#/${tab}`;
}

function sortedRows(rows) {
  let sorted = sortedCache.get(rows);
  if (!sorted) {
    sorted = newestRows(rows);
    sortedCache.set(rows, sorted);
  }
  return sorted;
}

// What the pickers offer: kinds that occur, currencies that occur, months with records.
function facets(view) {
  let found = facetCache.get(view.rows);
  if (!found) {
    const kinds = new Set();
    const currencies = new Set();
    for (const row of view.rows) {
      kinds.add(row.kind_key);
      currencies.add(row.currency);
      if (row.to_currency) currencies.add(row.to_currency);
    }
    const months = new Map();
    for (const record of view.live) months.set(monthOf(record.date), (months.get(monthOf(record.date)) ?? 0) + 1);
    found = { kinds, currencies, months };
    facetCache.set(view.rows, found);
  }
  return found;
}

const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.number - a.number);
const recordsWord = (n) => pluralRu(n, ['запись', 'записи', 'записей']);

function svgIcon(path) {
  const node = icon('list', 'jr-icon');
  node.querySelector('path').setAttribute('d', path);
  return node;
}

function emptyText(period, today) {
  if (period === 'all') return 'Записей нет';
  if (MONTH.test(period)) {
    const year = period.slice(0, 4);
    return `За ${monthName(period)}${year === today.slice(0, 4) ? '' : ` ${year}`} записей нет`;
  }
  if (YEAR.test(period)) return `За ${period} год записей нет`;
  return `За ${periodLabel(period, today)} записей нет`;
}

export function renderJournal(context) {
  return renderRecordList(context, { nested: false });
}

export function renderRecords(context) {
  return renderRecordList(context, { nested: true });
}

function renderRecordList({ view, params, isCurrent }, { nested }) {
  const path = nested ? '/records' : '/journal';
  const today = todayIso();
  const parsed = parseQuery(params, today);
  const tab = nested ? parsed.tab ?? 'journal' : 'journal';
  const state = {
    period: parsed.period, filter: parsed.filter, q: nested ? '' : parsed.q, tab: nested ? tab : null,
  };
  let searching = Boolean(state.q);
  let address = location.hash || `#${path}`;
  let shown = Math.max(PAGE, shownCounts.get(address) ?? 0);
  let data = null; // the store view with rows
  let cold = null; // { refs, records } of one month read by the date index
  let listRecords = [];
  let rendered = 0;
  let lastGroup = null;
  let dayTotal = null;
  let searchTimer = 0;

  const title = el('h1', {}, nested ? 'Записи' : 'Журнал');
  const searchButton = el('button', {
    class: 'icon-button jr-search-open', type: 'button', 'data-action': 'search', 'aria-label': 'Поиск', onClick: () => openSearch(),
  }, svgIcon(SEARCH_PATH));
  const searchInput = el('input', {
    class: 'input jr-search-input',
    type: 'search',
    placeholder: 'Номер, кому, за что, заметка, сумма',
    autocomplete: 'off',
    enterKeyHint: 'search',
    'aria-label': 'Поиск',
    'data-testid': 'journal-search',
    value: state.q,
    onInput: () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (!isCurrent()) return;
        state.q = searchInput.value.trim();
        changed();
      }, SEARCH_DELAY_MS);
    },
    onKeydown: (event) => {
      if (event.key === 'Enter') searchInput.blur();
    },
  });
  const searchBar = el('div', { class: 'jr-search', hidden: !searching },
    searchInput,
    el('button', {
      class: 'icon-button jr-search-close', type: 'button', 'data-action': 'search-close', 'aria-label': 'Закрыть поиск', onClick: () => closeSearch(),
    }, '✕'));
  const head = nested
    ? formHead('Записи', { href: tabRoot(tab) })
    : el('header', { class: 'page-head jr-head' }, title, searchButton);
  const heading = nested ? head.querySelector('h1') : title;
  const chips = el('div', { class: 'jr-chips' });
  const found = el('p', { class: 'jr-found', 'data-testid': 'found', hidden: true });
  const list = el('div', { class: 'jr-list' });
  const sentinel = el('div', { class: 'jr-sentinel', 'aria-hidden': 'true', hidden: true });
  const totals = el('div', { class: 'jr-totals-slot' });

  // ---- state → address → screen ---------------------------------------------------

  function changed({ keepScroll = false } = {}) {
    const query = toParams(state, today).toString();
    address = `#${path}${query ? `?${query}` : ''}`;
    replaceParams(path, toParams(state, today));
    shown = Math.max(PAGE, shownCounts.get(address) ?? 0);
    if (!keepScroll) view.scrollTop = 0;
    drawChips();
    draw();
  }

  function setFilter(changes) {
    const next = { ...state.filter, ...changes };
    for (const key of Object.keys(next)) {
      if (next[key] === undefined || next[key] === null || next[key] === false || next[key] === '') delete next[key];
    }
    state.filter = next;
    changed();
  }

  function openSearch() {
    searching = true;
    searchBar.hidden = false;
    searchButton.hidden = true;
    searchInput.focus();
  }

  function closeSearch() {
    clearTimeout(searchTimer);
    searching = false;
    searchInput.value = '';
    searchBar.hidden = true;
    searchButton.hidden = false;
    if (state.q) {
      state.q = '';
      changed();
    }
  }

  // ---- chips ----------------------------------------------------------------------

  const refsNow = () => data?.refs ?? cold?.refs ?? null;

  function chip(testid, label, selected, onClick) {
    return el('button', {
      class: `chip jr-chip${selected ? ' selected' : ''}`, type: 'button', 'data-testid': testid, 'aria-pressed': String(selected), title: label, onClick,
    }, label);
  }

  function nameChipLabel(field, fallback) {
    const refs = refsNow();
    const id = state.filter[field];
    if (!id) return fallback;
    if (id === 'none') return { object: 'Без объекта', party: 'Не указано, кому', tag: 'Без метки', category: 'Без категории' }[field] ?? fallback;
    if (field === 'object') return shortName(refs?.objectById.get(id)?.name ?? '') || fallback;
    if (field === 'party') return partyLabel(refs?.partyById.get(id)?.name ?? '') || fallback;
    if (field === 'category') return refs?.categoryById.get(id)?.name ?? fallback;
    if (field === 'tag') return refs?.tagById.get(id)?.name ?? fallback;
    return fallback;
  }

  function drawChips() {
    const periodChip = chip('chip-period', periodLabel(state.period, today), state.period !== monthOf(today), () => openPeriod());
    if (nested) {
      chips.replaceChildren(periodChip);
      return;
    }
    const count = sheetFilterCount(state.filter);
    chips.replaceChildren(
      periodChip,
      chip('chip-object', nameChipLabel('object', 'Объект'), Boolean(state.filter.object), () => chooseObject()),
      chip('chip-party', nameChipLabel('party', 'Кому / от кого'), Boolean(state.filter.party), () => chooseParty()),
      chip('chip-category', nameChipLabel('category', 'Категория'), Boolean(state.filter.category), () => chooseCategory()),
      chip('chip-tag', nameChipLabel('tag', 'Метка'), Boolean(state.filter.tag), () => chooseTag()),
      chip('chip-filters', count ? `Фильтры · ${count}` : 'Фильтры', count > 0, () => openFilters()),
    );
    chips.hidden = Boolean(state.q);
  }

  // A picker whose first row «Все» clears the filter. → the chosen id, 'all' or undefined.
  async function pick({ title, items, field, none = null }) {
    const head = [{ id: 'all', label: 'Все' }];
    if (none) head.push({ id: 'none', label: none });
    const picked = await openPicker({
      title, items: [...head, ...items], selectedId: state.filter[field] ?? 'all', autofocus: items.length > 30,
    });
    if (typeof picked !== 'string' || !isCurrent()) return undefined;
    return picked;
  }

  async function withRefs() {
    if (!data) await load();
    return data?.refs ?? null;
  }

  const byLabel = (a, b) => a.label.localeCompare(b.label, 'ru');

  async function chooseObject() {
    const refs = await withRefs();
    if (!refs) return;
    const items = refs.objects.map((row) => ({
      id: row.id, label: shortName(row.name), group: row.status === 'done' ? 'Завершённые' : undefined, general: row.is_general,
    })).sort((a, b) => Number(b.general ?? false) - Number(a.general ?? false) || byLabel(a, b));
    const picked = await pick({ title: 'Объект', items: items.map(({ general, ...item }) => item), field: 'object' });
    if (picked !== undefined) setFilter({ object: picked === 'all' ? undefined : picked });
  }

  async function chooseParty() {
    const refs = await withRefs();
    if (!refs) return;
    const items = refs.parties.map((row) => ({
      id: row.id, label: row.name, aliases: row.aliases ?? [], group: row.archived ? 'В архиве' : undefined,
    })).sort(byLabel);
    const picked = await pick({ title: 'Кому / от кого', items, field: 'party', none: 'Не указано, кому' });
    if (picked !== undefined) setFilter({ party: picked === 'all' ? undefined : picked });
  }

  async function chooseCategory() {
    const refs = await withRefs();
    if (!refs) return;
    const group = { out: 'Расход', in: 'Приход' };
    const items = ['out', 'in'].flatMap((kind) => refs.categories
      .filter((row) => row.kind === kind)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name), 'ru'))
      .map((row) => ({ id: row.id, label: row.name, group: group[kind] })));
    const picked = await pick({ title: 'Категория', items, field: 'category' });
    if (picked !== undefined) setFilter({ category: picked === 'all' ? undefined : picked });
  }

  async function chooseTag() {
    const refs = await withRefs();
    if (!refs) return;
    const items = refs.tags.map((row) => ({
      id: row.id, label: row.name, aliases: row.aliases ?? [], group: row.archived ? 'В архиве' : undefined,
    })).sort(byLabel);
    const picked = await pick({ title: 'Метка', items, field: 'tag', none: 'Без метки' });
    if (picked !== undefined) setFilter({ tag: picked === 'all' ? undefined : picked });
  }

  // ---- period ---------------------------------------------------------------------

  function openPeriod() {
    const current = monthOf(today);
    const previous = addMonths(current, -1);
    const year = today.slice(0, 4);
    const otherMonth = MONTH.test(state.period) && state.period !== current && state.period !== previous;
    const ownDates = state.period.includes('_');
    const options = [
      { value: current, label: periodLabel(current, today), testid: 'period-current' },
      { value: previous, label: periodLabel(previous, today), testid: 'period-prev' },
      { value: year, label: `${year} год`, testid: 'period-year' },
      { value: 'all', label: 'Всё время', testid: 'period-all' },
      {
        value: 'month', label: 'Другой месяц…', testid: 'period-month', sub: otherMonth ? periodLabel(state.period, today) : null, selected: otherMonth,
      },
      {
        value: 'range', label: 'Свои даты…', testid: 'period-range', sub: ownDates ? periodLabel(state.period, today) : null, selected: ownDates,
      },
    ];
    let chosen;
    const sheet = openSheet({
      title: 'Период',
      onClose: () => {
        if (chosen === undefined || !isCurrent()) return;
        if (chosen === 'month') chooseMonth();
        else if (chosen === 'range') chooseRange();
        else if (chosen !== state.period) {
          state.period = chosen;
          changed();
        }
      },
      body: el('div', { class: 'option-list', role: 'radiogroup', 'aria-label': 'Период' },
        options.map((option) => {
          const selected = option.selected ?? option.value === state.period;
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
  }

  async function chooseMonth() {
    if (!data) await load();
    if (!data || !isCurrent()) return;
    const { months } = facets(data);
    const items = [...months.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([month, n]) => ({ id: month, label: periodLabel(month, today), sub: `${n} ${recordsWord(n)}` }));
    const picked = await openPicker({ title: 'Месяц', items, selectedId: state.period, autofocus: false });
    if (typeof picked !== 'string' || !isCurrent() || picked === state.period) return;
    state.period = picked;
    changed();
  }

  async function chooseRange() {
    const range = periodRange(state.period, today);
    const from = await openDateSheet({ title: 'С какого дня', value: range.from ?? `${monthOf(today)}-01`, today });
    if (!from || !isCurrent()) return;
    const to = await openDateSheet({ title: 'По какой день', value: range.to && range.to >= from ? range.to : today, today });
    if (!to || !isCurrent()) return;
    state.period = from <= to ? `${from}_${to}` : `${to}_${from}`;
    changed();
  }

  // ---- «Фильтры» ------------------------------------------------------------------

  function openFilters() {
    const body = el('div', { class: 'edit-sheet jr-filters' });
    const sheet = openSheet({ title: 'Фильтры', body });
    sheet.node.setAttribute('data-testid', 'filters-sheet');

    const valueRow = (testid, label, value, onClick) => el('button', {
      class: 'row row-button chevron jr-filter-row', type: 'button', 'data-testid': testid, onClick,
    }, el('span', { class: 'row-title' }, label), el('span', { class: `jr-filter-value${value ? '' : ' empty'}` }, value || 'Все'));

    const switchRow = (testid, label, field) => el('button', {
      class: 'row row-button jr-filter-switch',
      type: 'button',
      role: 'switch',
      'aria-checked': String(Boolean(state.filter[field])),
      'data-testid': testid,
      onClick: () => {
        setFilter({ [field]: !state.filter[field] });
        fill();
      },
    }, el('span', { class: 'row-title' }, label), el('span', { class: 'switch', 'aria-hidden': 'true' }));

    async function choose(field, title, items) {
      const picked = await pick({ title, items, field });
      if (picked === undefined) return;
      setFilter({ [field]: picked === 'all' ? undefined : picked });
      if (sheet.node.open) fill();
    }

    function fill() {
      const refs = data?.refs;
      if (!refs) {
        body.replaceChildren(el('p', { class: 'stub-note' }, 'Загружаем…'));
        return;
      }
      const { kinds, currencies } = facets(data);
      const f = state.filter;
      const walletName = (id) => refs.walletById.get(id)?.name ?? null;
      const purpose = f.purpose ? refs.purposeById.get(f.purpose) : null;
      const cars = refs.wallets.filter((row) => row.kind === 'car');

      const kindItems = KIND_ORDER.filter((kind) => kinds.has(kind) || f.kind === kind).map((kind) => ({ id: kind, label: KIND_LABELS[kind] }));
      const walletGroup = (row) => {
        if (row.archived) return 'В архиве';
        if (row.kind === 'money') return 'Кошельки';
        return 'Люди';
      };
      const walletItems = refs.wallets.filter((row) => row.kind !== 'car')
        .sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived))
          || Number(a.kind !== 'money') - Number(b.kind !== 'money')
          || Number(Boolean(a.boss)) - Number(Boolean(b.boss))
          || (a.position ?? 0) - (b.position ?? 0)
          || String(a.name).localeCompare(String(b.name), 'ru'))
        .map((row) => ({ id: row.id, label: row.name, group: walletGroup(row) }));
      const currencyItems = CURRENCIES.filter((currency) => currencies.has(currency.code) || f.currency === currency.code)
        .map((currency) => ({ id: currency.code, label: `${currency.name} · ${currency.symbol}` }));
      const categoryName = (id) => refs.categoryById.get(id)?.name ?? '';
      const purposeItems = refs.purposes
        .map((row) => ({ id: row.id, label: row.name, aliases: row.aliases ?? [], group: categoryName(row.category_id) }))
        .sort((a, b) => a.group.localeCompare(b.group, 'ru') || byLabel(a, b));
      const carItems = cars.map((row) => ({ id: row.id, label: row.name, group: row.archived ? 'В архиве' : undefined }));
      const currencyText = f.currency ? `${currencyInfo(f.currency)?.name ?? f.currency} · ${currencyInfo(f.currency)?.symbol ?? ''}` : null;

      body.replaceChildren(
        el('div', { class: 'jr-filter-group' },
          valueRow('filter-kind', 'Вид', f.kind ? KIND_LABELS[f.kind] : null, () => choose('kind', 'Вид', kindItems)),
          valueRow('filter-flow', 'Деньги', FLOW_LABELS[f.flow] ?? null, () => choose('flow', 'Деньги', FLOW_ITEMS)),
          valueRow('filter-wallet', 'Кошелёк', f.wallet ? walletName(f.wallet) : null, () => choose('wallet', 'Кошелёк', walletItems)),
          valueRow('filter-currency', 'Валюта', currencyText, () => choose('currency', 'Валюта', currencyItems)),
          valueRow('filter-purpose', 'За что', purpose ? purpose.name : null, () => choose('purpose', 'За что', purposeItems)),
          (cars.length > 0 || f.car) && valueRow('filter-car', 'Машина', f.car ? walletName(f.car) : null, () => choose('car', 'Машина', carItems))),
        el('div', { class: 'jr-filter-group' },
          switchRow('filter-debt', 'Только в долг', 'debt'),
          switchRow('filter-noobject', 'Без объекта', 'noObject'),
          switchRow('filter-nopurpose', 'Без „за что“', 'noPurpose')),
        el('button', {
          class: 'button jr-filters-reset',
          type: 'button',
          'data-testid': 'filters-reset',
          disabled: sheetFilterCount(f) === 0,
          onClick: () => {
            setFilter({
              kind: undefined, flow: undefined, wallet: undefined, currency: undefined, purpose: undefined, car: undefined, debt: undefined, noObject: undefined, noPurpose: undefined,
            });
            fill();
          },
        }, 'Сбросить'),
      );
    }

    fill();
    if (!data) load().then(() => { if (sheet.node.open) fill(); }).catch(showError);
  }

  // ---- list -----------------------------------------------------------------------

  async function removeRecord(record) {
    try {
      await deleteRecord(record.id);
    } catch (error) {
      showError(error);
      return false;
    }
    toast('Удалено', { actionLabel: 'Отменить', onAction: () => restoreRecord(record.id).catch(showError) });
    return true;
  }

  function swipeRow(record, refs) {
    const row = el('div', { class: 'swipe-row' },
      recordRow(record, refs, { testid: 'record-row', onClick: () => navigate(`/record?id=${record.id}&tab=${tab}`) }));
    attachSwipeRow(row, {
      left: { label: 'Удалить', action: 'row-delete', tone: 'danger', run: () => removeRecord(record) },
      right: canEditInForm(record, refs)
        ? { label: 'Повторить', action: 'row-repeat', tone: 'accent', run: () => navigate(`/new?repeat=${record.id}`) }
        : null,
    });
    return row;
  }

  function dayGroup(date) {
    const total = dayTotal?.(date);
    const rows = el('div', { class: 'jr-day-rows' });
    const node = el('section', { class: 'jr-day', 'data-testid': 'day', 'data-date': date },
      el('div', { class: 'jr-day-head', 'data-testid': 'day-head' },
        el('h2', { class: 'jr-day-title' }, dayTitle(date, today)),
        total && el('span', { class: 'jr-day-total', 'data-testid': 'day-total' }, total)),
      rows);
    return { date, node, rows };
  }

  function appendRows(upTo) {
    const refs = refsNow();
    const end = Math.min(upTo, listRecords.length);
    const fresh = [];
    for (; rendered < end; rendered += 1) {
      const record = listRecords[rendered];
      if (lastGroup?.date !== record.date) {
        lastGroup = dayGroup(record.date);
        fresh.push(lastGroup.node);
      }
      lastGroup.rows.append(swipeRow(record, refs));
    }
    list.append(...fresh);
    sentinel.hidden = rendered >= listRecords.length;
  }

  function more() {
    if (rendered >= listRecords.length || !isCurrent()) return;
    shown = rendered + PAGE;
    shownCounts.set(address, shown);
    appendRows(shown);
    // Still near the bottom (a tall screen): a fresh observation asks again.
    observer.unobserve(sentinel);
    if (!sentinel.hidden) observer.observe(sentinel);
  }

  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) more();
    }, { root: view, rootMargin: '0px 0px 900px 0px' })
    : { observe() {}, unobserve() {}, disconnect() {} };

  function totalsCard({ dayIn, dayOut, inByCurrency, outByCurrency, debt, count }) {
    // Each total opens what it is made of (playbook principle 9): it narrows the journal to
    // those rows, through the same filter as the «Фильтры» sheet. A list opened from a
    // number keeps its filters (D19): there the totals are plain lines.
    const line = (testid, label, value, narrow) => {
      const children = [el('span', { class: 'jr-total-label' }, label), el('span', { class: 'jr-total-value' }, value)];
      if (nested || !narrow) return el('li', { class: 'row jr-total-row', 'data-testid': testid }, ...children);
      return el('li', {}, el('button', {
        class: 'row row-button chevron jr-total-row', type: 'button', 'data-testid': testid, onClick: () => setFilter(narrow),
      }, ...children));
    };
    return el('section', { class: 'card jr-totals', 'data-testid': 'journal-totals' },
      el('ul', { class: 'rows' },
        line('total-in', 'Приход', currencyLine(inByCurrency.byCol, dayIn.total), dayIn.total !== 0 && state.filter.flow !== 'in' && { flow: 'in' }),
        line('total-out', 'Расход', currencyLine(outByCurrency.byCol, dayOut.total), dayOut.total !== 0 && state.filter.flow !== 'out' && { flow: 'out' }),
        debt.total > 0 && line('total-debt', 'в долг', formatMoney(debt.total, 'KGS'), !state.filter.debt && { debt: true }),
        el('li', { class: 'row jr-total-foot' },
          el('span', { class: 'jr-total-count', 'data-testid': 'total-count' }, `Записей: ${count}`),
          el('button', {
            class: 'button jr-excel', type: 'button', 'data-action': 'excel', onClick: () => openExcel(),
          }, 'Excel'))));
  }

  function draw() {
    if (!data && !cold) return;
    closeSwipeRows();
    const refs = refsNow();
    if (nested && refs) heading.textContent = filterLabel(state.filter, refs) || 'Записи';
    const search = Boolean(state.q);
    chips.hidden = search;
    let summary = null;
    if (search) {
      listRecords = data ? searchRecords(data.live, state.q, refs) : [];
      dayTotal = null;
      found.hidden = !data;
      found.textContent = listRecords.length ? `Найдено ${listRecords.length}` : 'Ничего не нашлось';
    } else if (data) {
      found.hidden = true;
      const result = journalList(sortedRows(data.rows), state, today);
      listRecords = result.records;
      summary = { ...result, count: listRecords.length };
      dayTotal = (date) => dayTotalText(result.dayIn, result.dayOut, date);
    } else {
      // Cold path: one month by the date index, rows without totals until the store answers.
      found.hidden = true;
      listRecords = cold.records;
      dayTotal = null;
    }
    list.replaceChildren();
    rendered = 0;
    lastGroup = null;
    appendRows(shown);
    if (!search && listRecords.length === 0 && (data || cold)) {
      list.append(el('p', { class: 'stub-note jr-empty', 'data-testid': 'journal-empty' },
        hasFilter(state.filter) ? 'Ничего не нашлось' : emptyText(state.period, today)));
    }
    totals.replaceChildren(...(summary && listRecords.length > 0 ? [totalsCard(summary)] : []));
    observer.unobserve(sentinel);
    if (!sentinel.hidden) observer.observe(sentinel);
  }

  // ---- Excel ----------------------------------------------------------------------

  function openExcel() {
    const filterText = data ? filterLabel(state.filter, data.refs) : '';
    const share = el('button', {
      class: 'button button-primary jr-excel-share', type: 'button', 'data-action': 'excel-share', disabled: true,
    }, 'Готовим файл…');
    const error = el('p', { class: 'jr-excel-error', 'data-testid': 'excel-error', hidden: true });
    const sheet = openSheet({
      title: 'Excel для бухгалтера',
      body: el('div', { class: 'jr-excel-sheet' },
        el('p', { class: 'jr-excel-line', 'data-testid': 'excel-period' },
          `${periodLabel(state.period, today)}${filterText ? ` · Фильтры: ${filterText}` : ''}`),
        el('p', { class: 'jr-excel-line muted' }, `Листы: ${SHEETS.join(', ')}`),
        share,
        error),
    });
    sheet.node.setAttribute('data-testid', 'excel-sheet');
    let file = null;
    // Built when the sheet opens: iOS shares only right after a tap (stage-2 rule).
    exportExcel({ period: state.period, filter: state.filter, filterText, today }).then((result) => {
      file = result;
      share.disabled = false;
      share.textContent = 'Поделиться';
    }, (failure) => {
      console.error(failure);
      share.textContent = 'Поделиться';
      error.textContent = `Не получилось: ${failure?.message ?? failure}`;
      error.hidden = false;
    });
    share.addEventListener('click', async () => {
      if (!file || share.disabled) return;
      share.disabled = true;
      error.hidden = true;
      let sent = false;
      try {
        // The share is the first await of the tap.
        sent = await deliverFile(file.blob, file.name);
      } catch (failure) {
        console.warn(failure);
        error.textContent = failureText(failure);
        error.hidden = false;
      }
      share.disabled = false;
      if (sent) {
        sheet.close();
        toast(`Готово: ${file.name}`);
      }
    });
  }

  // ---- data -----------------------------------------------------------------------

  let loading = null;
  function load() {
    loading ??= getView({ rows: true }).then((result) => {
      loading = null;
      if (!isCurrent()) return data;
      // An older read answering late never replaces a newer one.
      if (!data || result.generation >= data.generation) data = result;
      return data;
    }, (error) => {
      loading = null;
      throw error;
    });
    return loading;
  }

  async function reload() {
    const top = view.scrollTop;
    // A fresh read: a load started before the change may answer with the old generation.
    const result = await getView({ rows: true });
    if (!isCurrent()) return;
    if (!data || result.generation >= data.generation) data = result;
    drawChips();
    draw();
    view.scrollTop = top;
  }

  async function start() {
    const coldMonth = !isWarm() && MONTH.test(state.period) && !hasFilter(state.filter) && !state.q;
    if (coldMonth) {
      const range = periodRange(state.period, today);
      const [refs, records] = await Promise.all([
        getRefs(),
        db.records.where('date').between(range.from, range.to, true, true).toArray(),
      ]);
      if (!isCurrent() || data) return;
      cold = { refs, records: records.filter((record) => !record.deleted_at).sort(newestFirst) };
      drawChips();
      draw();
    }
    await load();
    if (!isCurrent()) return;
    drawChips();
    draw();
  }

  view.replaceChildren(head, ...(nested ? [] : [searchBar, checkLine(isCurrent)]), chips, found, list, sentinel, totals);
  if (searching) searchButton.hidden = true;
  drawChips();
  start().catch(showError);

  // Records changed (a save, «Отменить» on another screen, a delete here): re-read and
  // re-render with the same scroll and number of rows. The store's own listener marks the
  // ids first; the reload waits a microtask.
  const unsubscribe = onRecordsChanged(() => {
    if (!isCurrent()) return;
    queueMicrotask(() => {
      if (isCurrent()) reload().catch(showError);
    });
  });
  return () => {
    unsubscribe();
    clearTimeout(searchTimer);
    observer.disconnect();
    closeSwipeRows();
  };
}
