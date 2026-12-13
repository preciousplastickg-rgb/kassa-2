// «Отчёты» (SPEC §6.5 «Отчёты и «Займы» на этапе 5» and «подробно»; stage-5 plan §5.7):
// «Деньги · Долги» of a period. The switcher sits at the bottom above the menu, on the side
// away from «+» (playbook principle 4); the period «‹ Декабрь 2026 ›» with its sheet;
// «Excel» at the head's right (all sheets of the period, no filters). View and period live
// in the address (?view=debts, ?period=…; absent = «Деньги» of this month), so «‹ Назад»,
// a tab tap from a nested screen and a reload show the same report; a tap on the tab on
// its own screen resets it (the shell). Numbers come from report-views.js (moneyView,
// debtsView) over the store view (invariants 3, 9): this screen sums nothing itself except
// the «Приход» / «Расход» subtotals of the lines it shows. Every number opens what it is
// made of: a line its records (/records?line=…), «На начало» / «На конец» / «в т. ч.
// потрачено своих» / «Деньги компании» the sheet «Из чего сложилось», a «Долги» row its card.
// Stage 6 (plan §5.7, SPEC §6.5 «Этап 6»): a third view «Машины» (?view=cars) — the registry of
// js/screens/cars.js on today, without the period arrows (the period stays in the address for
// the other views and «Excel»); its segment only while some car is listed (the switcher then
// has three columns in the same width, one row at 360 px); «+» there — «Получили машину».
// «Долги» → «Нам должны» lists the contractors who owe for a car («за «Пример-Седан» с 15.12»).
import { carHref } from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { companyMoney } from '../debts.js';
import { moneyLineLabel, partyLabel, termsText } from '../describe.js';
import { toParams } from '../journal-query.js';
import {
  addDays, currencyInfo, formatDate, formatMoney, monthOf, toKgs, todayIso,
} from '../money.js';
import { replaceParams } from '../nav.js';
import { breakdownText, moneyTotalText } from '../objects-model.js';
import { addMonths, isPeriod, periodLabel, periodRange } from '../pivot.js';
import { carsView, debtsView, moneyView } from '../report-views.js';
import { carsStamp, getView, templatesStamp } from '../store.js';
import { el } from '../ui/dom.js';
import { openExcelSheet } from '../ui/excel-sheet.js';
import { icon } from '../ui/icons.js';
import { openPeriodSheet } from '../ui/period-sheet.js';
import { resetPlusAction } from '../ui/plus.js';
import { openSheet } from '../ui/sheet.js';
import { hasRegistryCars, renderCarsRegistry, setCarInPlus } from './cars.js';
import { showError } from './dir-list.js';

const TAB = 'reports';
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR = /^\d{4}$/;
const NBSP = '\u00A0';
const SOM = `${NBSP}сом`;
// The label column keeps at least this much in the columns layout; less → stacked.
const LABEL_MIN = 92;
// An amount longer than this many characters gets a smaller font (playbook ux: never cut).
const LONG_AMOUNT = 13;

const VIEWS = new Set(['money', 'debts', 'cars']);
// Whether the last load found a listed car: a second visit draws the three-segment switcher
// at once instead of growing it after the load.
let knownCars = null;

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
// «−150 000» / «+300 000» without the currency (a column says it).
const bare = (minor, signed = false) => formatMoney(minor, 'KGS', { signed }).replace(SOM, '');
// «05.11» in the current year, «05.11.2023» before it (stage-5 plan §5.3).
const shortDate = (date, today) => (date.slice(0, 4) === today.slice(0, 4) ? formatDate(date).slice(0, 5) : formatDate(date));

// The period of the address, never after today's month or year; anything else is this month.
export function reportsPeriod(value, today = todayIso()) {
  if (!isPeriod(value)) return monthOf(today);
  if (MONTH.test(value)) return value <= monthOf(today) ? value : monthOf(today);
  if (YEAR.test(value)) return value <= today.slice(0, 4) ? value : today.slice(0, 4);
  if (value === 'all') return value;
  return periodRange(value, null).from <= today ? value : monthOf(today);
}

// One step of «‹ ›»: months for a month, years for a year, never past today's; null for
// «Всё время» and own dates (no arrows).
export function stepPeriod(period, step, today = todayIso()) {
  if (MONTH.test(period)) {
    const target = addMonths(period, step);
    return target > monthOf(today) ? monthOf(today) : target;
  }
  if (YEAR.test(period)) {
    const target = String(Number(period) + step).padStart(4, '0');
    return target > today.slice(0, 4) ? today.slice(0, 4) : target;
  }
  return null;
}

// «Деньги» as rows to draw (pure; stage-5 plan §5.7). mv: moneyView; refs; period; today.
// → { empty: bool, columns: [code], single: bool, missing: [code], rows: Row[], refsRows: Row[] }
// Row: { type: 'line' | 'section' | 'note', key, label, values: Map, kgs, signed, href, action }
export function moneyRows(mv, refs, { period, today }) {
  const byKey = new Map(mv.lines.map((line) => [line.key, line]));
  const columns = mv.currencies.length ? mv.currencies : ['KGS'];
  const single = columns.length === 1 && columns[0] === 'KGS';
  const recordsHref = (filter) => `#/records?${toParams({ period, filter, tab: TAB }, today)}`;
  const sumOf = (lines) => {
    const values = new Map();
    for (const line of lines) for (const [code, value] of line.values) values.set(code, (values.get(code) ?? 0) + value);
    for (const [code, value] of values) if (!value) values.delete(code);
    let kgs = 0;
    for (const [code, value] of values) {
      const rate = mv.rates.get(code) ?? null;
      if (rate !== null) kgs += toKgs(value, rate);
    }
    return { values, kgs };
  };
  const lineRow = (line, { signed = true, action = null } = {}) => ({
    type: 'line',
    key: line.key,
    label: moneyLineLabel(line.key, refs),
    values: line.values,
    kgs: line.kgs,
    signed,
    href: line.filter ? recordsHref(line.filter) : null,
    action,
  });
  const flows = (section) => mv.lines.filter((line) => line.section === section && line.values.size > 0);

  const rows = [];
  const start = byKey.get('start');
  const end = byKey.get('end');
  const openings = byKey.get('openings');
  rows.push(lineRow(start, { signed: false, action: 'start' }));
  let moved = false;
  if (openings && openings.values.size > 0) {
    rows.push(lineRow(openings));
    moved = true;
  }
  for (const [section, label, subtotal] of [['in', 'Приход', true], ['out', 'Расход', true], ['adjust', null, false], ['exchange', 'Обмен', false]]) {
    const lines = flows(section);
    if (!lines.length) continue;
    moved = true;
    if (label) {
      const sum = subtotal ? sumOf(lines) : { values: new Map(), kgs: null };
      // A subtotal opens the sheet of its lines (each line its records): every number opens
      // what it is made of (playbook principle 9).
      rows.push({
        type: 'section', key: section, label, values: sum.values, kgs: subtotal ? sum.kgs : null, signed: true, href: null,
        action: subtotal ? section : null,
      });
    }
    for (const line of lines) rows.push({ ...lineRow(line), nested: Boolean(label) });
  }
  if (!moved) rows.push({ type: 'note', key: 'none', label: 'Движения денег не было' });
  rows.push(lineRow(end, { signed: false, action: 'end' }));

  const refsRows = [];
  const spent = byKey.get('spent_own');
  if (spent && spent.values.size > 0) refsRows.push(lineRow(spent, { signed: false, action: 'spent' }));
  const company = byKey.get('company');
  if (company && (company.kgs !== 0 || company.missing?.length)) {
    refsRows.push({ ...lineRow(company, { signed: false, action: 'company' }), missing: company.missing ?? [] });
  }
  return { columns, single, missing: mv.missing, rows, refsRows };
}

// Where a wallet × currency row of «Из чего сложилось» leads: a person (not «Шеф») → the
// person card, a money wallet or «Шеф» → the wallet card (D1), anything else nowhere.
function walletHref(refs, walletId) {
  const wallet = refs.walletById.get(walletId);
  if (!wallet || wallet.kind === 'car') return null;
  const path = wallet.kind === 'person' && !wallet.boss ? '/person' : '/wallet';
  return `#${path}?id=${encodeURIComponent(walletId)}&tab=${TAB}`;
}

export function renderReports({ view, params, isCurrent }) {
  const today = todayIso();
  let mode = VIEWS.has(params.get('view')) ? params.get('view') : 'money';
  let period = reportsPeriod(params.get('period'), today);
  let data = null;
  let loads = 0;
  let laidWidth = 0;
  // `${generation}|${mode}|${period}|${cars stamp}|${templates stamp}` → view model: «Где стоит» and a
  // receipt-card change write no record (the generation stays), the stamps follow them.
  const cache = new Map();

  // Head, period, body, switcher -------------------------------------------------------------

  const excel = el('button', {
    class: 'rp-excel', type: 'button', 'data-testid': 'reports-excel', onClick: () => openExcelSheet({ period, filter: null, filterText: '', today }),
  }, 'Excel');
  const head = el('header', { class: 'page-head rp-head' }, el('h1', {}, 'Отчёты'), excel);

  const label = el('span', { class: 'rp-period-text' });
  const labelButton = el('button', {
    class: 'rp-period-label', type: 'button', 'data-testid': 'period-label', 'aria-haspopup': 'dialog', onClick: () => choosePeriod(),
  }, label, icon('chevron', 'rp-period-more'));
  const prev = el('button', {
    class: 'icon-button rp-period-step rp-period-prev', type: 'button', 'data-testid': 'period-prev', 'aria-label': 'Раньше', onClick: () => step(-1),
  }, icon('chevron', 'rp-period-icon'));
  const next = el('button', {
    class: 'icon-button rp-period-step rp-period-next', type: 'button', 'data-testid': 'period-next', 'aria-label': 'Позже', onClick: () => step(1),
  }, icon('chevron', 'rp-period-icon'));
  const periodRow = el('div', { class: 'rp-period', 'data-testid': 'reports-period' }, prev, labelButton, next);

  const body = el('div', { class: 'rp-body', 'data-testid': 'reports-body', 'aria-live': 'polite' });

  const segment = (value, text, testid) => el('button', {
    class: 'segment', type: 'button', role: 'radio', 'data-testid': testid, 'data-view': value, onClick: () => setMode(value),
  }, text);
  const carsSegment = segment('cars', 'Машины', 'reports-cars');
  const switcher = el('div', {
    class: 'segments rp-switch', role: 'radiogroup', 'aria-label': 'Отчёт', 'data-testid': 'reports-switch',
  }, segment('money', 'Деньги', 'reports-money'), segment('debts', 'Долги', 'reports-debts'), carsSegment);

  // The «Машины» segment only while a car is listed (empty is not shown); the address asking
  // for it keeps it until the load says.
  function showCarsSegment(on) {
    carsSegment.hidden = !on;
    switcher.classList.toggle('segments-3', on);
  }
  showCarsSegment(knownCars === true || mode === 'cars');

  function showState() {
    periodRow.hidden = mode === 'cars';
    if (mode === 'cars') setCarInPlus();
    else resetPlusAction();
    label.textContent = periodLabel(period, today);
    const stepping = stepPeriod(period, -1, today) !== null;
    prev.classList.toggle('rp-hidden', !stepping);
    next.classList.toggle('rp-hidden', !stepping);
    prev.disabled = !stepping;
    next.disabled = !stepping || stepPeriod(period, 1, today) === period;
    for (const button of switcher.querySelectorAll('[role="radio"]')) {
      const on = button.dataset.view === mode;
      button.classList.toggle('selected', on);
      button.setAttribute('aria-checked', String(on));
    }
  }

  function writeAddress() {
    if (mode !== 'money') params.set('view', mode);
    else params.delete('view');
    if (period === monthOf(today)) params.delete('period');
    else params.set('period', period);
    replaceParams('/reports', params);
  }

  function setMode(value) {
    if (value === mode) return;
    mode = value;
    writeAddress();
    showState();
    view.scrollTop = 0;
    draw();
  }

  function setPeriod(value) {
    if (!value || value === period) return;
    period = value;
    writeAddress();
    showState();
    draw();
  }

  function step(direction) {
    const target = stepPeriod(period, direction, today);
    if (target !== null) setPeriod(target);
  }

  async function choosePeriod() {
    const picked = await openPeriodSheet({ period, today, months: () => monthsOf() });
    if (picked && isCurrent()) setPeriod(reportsPeriod(picked, today));
  }

  async function monthsOf() {
    const fresh = data ?? await load();
    const months = new Map();
    for (const record of fresh?.live ?? []) {
      const month = monthOf(record.date);
      months.set(month, (months.get(month) ?? 0) + 1);
    }
    return months;
  }

  // Data ---------------------------------------------------------------------------------------

  function model() {
    const range = periodRange(period, today);
    const key = `${data.generation}|${mode}|${mode === 'cars' ? '' : period}|${carsStamp(data.refs)}|${templatesStamp(data.refs)}`;
    if (!cache.has(key)) {
      if (cache.size > 8) cache.clear();
      let result;
      if (mode === 'money') result = moneyView(data, { from: range.from, to: range.to, today });
      else if (mode === 'debts') result = debtsView(data, { from: range.from, to: range.to, today });
      else result = carsView(data, { today });
      cache.set(key, result);
    }
    return { range, result: cache.get(key) };
  }

  function draw() {
    if (!data) return;
    const top = view.scrollTop;
    const { range, result } = model();
    if (mode === 'money') drawMoney(result, range);
    else if (mode === 'debts') drawDebts(result);
    else drawCars(result);
    view.scrollTop = top;
  }

  // «Машины» ------------------------------------------------------------------------------------

  function drawCars(cv) {
    moneyState = null;
    const slot = el('div', { class: 'rp-cars', 'data-testid': 'reports-cars-view' });
    body.replaceChildren(el('p', { class: 'rp-asof', 'data-testid': 'reports-cars-asof' }, 'На сегодня'), slot);
    renderCarsRegistry(slot, data, { tab: TAB, today, model: cv });
  }

  // «Деньги» ------------------------------------------------------------------------------------

  let moneyState = null; // { table: model rows, range } for a re-layout on resize

  function cellText(row, code, single) {
    const value = row.values.get(code) ?? 0;
    if (!value && row.type !== 'line') return '';
    if (!value) return row.signed ? '' : (single ? formatMoney(0, 'KGS') : '0');
    return single ? formatMoney(value, 'KGS', { signed: row.signed }) : bare(value, row.signed);
  }

  function kgsText(row) {
    if (row.kgs === null || row.kgs === undefined) return '';
    if (!row.kgs && row.signed) return '';
    return bare(row.kgs, row.signed);
  }

  function rowShell(row, children) {
    const testid = row.type === 'section' ? 'money-section' : row.type === 'note' ? 'money-note' : 'money-line';
    const classes = `rp-line rp-${row.type}${row.nested ? ' rp-nested' : ''}${row.href || row.action ? ' rp-link' : ''}`;
    const props = { class: classes, 'data-testid': testid, 'data-key': row.key };
    if (row.href) return el('a', { ...props, href: row.href }, children);
    if (row.action) return el('button', { ...props, type: 'button', 'data-action': `breakdown-${row.action}`, onClick: () => openBreakdown(row.action) }, children);
    return el('div', props, children);
  }

  function columnsTable(table) {
    const { columns, single } = table;
    const withKgs = !single;
    const cells = (row) => [
      ...columns.map((code) => el('span', { class: 'rp-cell', 'data-currency': code }, cellText(row, code, single))),
      withKgs && el('span', { class: 'rp-cell rp-kgs' }, kgsText(row)),
    ];
    const line = (row) => rowShell(row, row.type === 'note'
      ? [el('span', { class: 'rp-label' }, row.label)]
      : [el('span', { class: 'rp-label' }, row.label), ...cells(row), el('span', { class: 'rp-chevron', 'aria-hidden': 'true' })]);
    const headRow = single ? null : el('div', { class: 'rp-line rp-colhead', 'data-testid': 'money-head', 'aria-hidden': 'true' },
      el('span', { class: 'rp-label' }),
      ...columns.map((code) => el('span', { class: 'rp-cell' }, symbolOf(code))),
      el('span', { class: 'rp-cell rp-kgs' }, '≈ сом'),
      el('span', { class: 'rp-chevron' }));
    const node = el('div', { class: 'rp-table rp-columns', 'data-layout': 'columns', 'data-testid': 'money-table' },
      headRow, ...table.rows.map(line));
    node.style.setProperty('--rp-count', String(columns.length + (withKgs ? 1 : 0)));
    return node;
  }

  function stackedTable(table) {
    const amounts = (row) => {
      const parts = table.columns.filter((code) => row.values.get(code))
        .map((code) => el('span', { class: 'rp-amount' }, formatMoney(row.values.get(code), code, { signed: row.signed })));
      // «·» stays at the end of a line when the amounts wrap.
      return parts.flatMap((part, index) => (index ? [`${NBSP}· `, part] : [part]));
    };
    const line = (row) => {
      if (row.type === 'note') return rowShell(row, [el('span', { class: 'rp-top' }, el('span', { class: 'rp-label' }, row.label))]);
      const onlySom = [...row.values.keys()].every((code) => code === 'KGS');
      const top = el('span', { class: 'rp-top' },
        el('span', { class: 'rp-label' }, row.label),
        el('span', { class: 'rp-kgs' }, row.kgs === null ? '' : `${onlySom ? '' : '≈\u00a0'}${formatMoney(row.kgs, 'KGS', { signed: row.signed && row.kgs !== 0 })}`),
        el('span', { class: 'rp-chevron', 'aria-hidden': 'true' }));
      const rest = onlySom ? null : el('span', { class: 'rp-amounts' }, amounts(row));
      return rowShell(row, [top, rest]);
    };
    return el('div', { class: 'rp-table rp-stacked', 'data-layout': 'stacked', 'data-testid': 'money-table' }, table.rows.map(line));
  }

  // Columns while every cell fits (measured after render), else stacked (stage-5 plan §5.7).
  function layoutMoney() {
    if (!moneyState) return;
    const slot = moneyState.slot;
    const table = moneyState.table;
    const columns = columnsTable(table);
    columns.classList.add('rp-measuring');
    slot.replaceChildren(columns);
    const width = slot.clientWidth;
    if (!width) return; // not on screen yet: the resize observer comes back
    laidWidth = width;
    const count = table.columns.length + (table.single ? 0 : 1);
    const widths = new Array(count).fill(0);
    for (const line of columns.querySelectorAll('.rp-line')) {
      line.querySelectorAll('.rp-cell').forEach((cell, index) => {
        widths[index] = Math.max(widths[index], Math.ceil(cell.getBoundingClientRect().width));
      });
    }
    columns.style.setProperty('--rp-cols', widths.map((w) => `${w}px`).join(' '));
    columns.classList.remove('rp-measuring');
    const fits = [...columns.querySelectorAll('.rp-line')].every((line) => {
      const labelBox = line.querySelector('.rp-label');
      const cut = [...line.querySelectorAll('.rp-cell')].some((cell) => cell.scrollWidth > cell.clientWidth + 1);
      return !cut && line.scrollWidth <= line.clientWidth + 1 && (!labelBox || labelBox.clientWidth >= LABEL_MIN || line.classList.contains('rp-colhead'));
    });
    if (!fits) slot.replaceChildren(stackedTable(table));
  }

  function drawMoney(mv, range) {
    if (data.live.length === 0) {
      moneyState = null;
      body.replaceChildren(el('p', { class: 'stub-note rp-empty', 'data-testid': 'reports-empty' }, 'Пока нет записей'));
      return;
    }
    const table = moneyRows(mv, data.refs, { period, today });
    const slot = el('div', { class: 'rp-slot' });
    const parts = [el('section', { class: 'rp-money', 'data-testid': 'reports-money-view' }, slot)];
    if (table.missing.length) {
      parts.push(el('p', { class: 'rp-missing', 'data-testid': 'money-missing' },
        `Нет курса: ${table.missing.map(symbolOf).join(', ')} — в «≈ сом» не входит`));
    }
    if (table.refsRows.length) {
      parts.push(el('section', { class: 'card rp-refs', 'data-testid': 'money-refs' },
        el('div', { class: 'card-head' }, el('h2', {}, 'Справочно')),
        el('div', { class: 'rp-refs-rows' }, table.refsRows.map((row) => rowShell(row, [
          el('span', { class: 'rp-top' },
            el('span', { class: 'rp-label' }, row.label),
            el('span', { class: 'rp-kgs' }, row.key === 'company'
              ? moneyTotalText({ total_kgs: row.kgs, missing: row.missing, approx: !table.single })
              : [...row.values].map(([code, value]) => formatMoney(value, code)).join(' · ')),
            el('span', { class: 'rp-chevron', 'aria-hidden': 'true' })),
        ])))));
    }
    moneyState = { slot, table, mv, range };
    body.replaceChildren(...parts);
    layoutMoney();
  }

  // «Из чего сложилось» -----------------------------------------------------------------------

  function openBreakdown(action) {
    if (!moneyState || !data) return;
    const { mv, range } = moneyState;
    const refs = data.refs;
    const endDate = range.to ?? today;
    const rateDate = endDate > today ? today : endDate;
    const name = (id) => refs.walletById.get(id)?.name ?? '—';
    const item = (text, walletId) => {
      const href = walletHref(refs, walletId);
      const content = el('span', { class: 'row-title' }, text);
      return el('li', {}, href
        ? el('a', { class: 'row row-button chevron rp-breakdown-row', href, 'data-testid': 'breakdown-row', 'data-id': walletId }, content)
        : el('div', { class: 'row rp-breakdown-row', 'data-testid': 'breakdown-row', 'data-id': walletId }, content));
    };
    const walletText = (entry) => {
      const wallet = refs.walletById.get(entry.wallet_id);
      const amount = wallet?.kind === 'person' && entry.amount < 0
        ? `потрачено своих ${formatMoney(-entry.amount, entry.currency)}`
        : formatMoney(entry.amount, entry.currency);
      return `${name(entry.wallet_id)} · ${amount}`;
    };
    const totalOf = (values) => ([...values].filter(([, value]) => value).map(([code, value]) => formatMoney(value, code)).join(' · ') || formatMoney(0, 'KGS'));
    const lineValues = (key) => mv.lines.find((line) => line.key === key)?.values ?? new Map();
    const dayText = (date) => (date === today ? 'Остатки на сегодня' : `Остатки на конец дня ${formatDate(date)}`);

    let title = 'Из чего сложилось';
    let sub = '';
    let rows = [];
    let total = '';
    let note = '';
    if (action === 'start') {
      sub = range.from === null ? 'На начало: записей раньше нет' : `На начало · ${dayText(addDays(range.from, -1))}`;
      rows = mv.wallets.start.map((entry) => item(walletText(entry), entry.wallet_id));
      total = totalOf(lineValues('start'));
      note = 'Кошельки и люди, с минусами; «Шеф» сюда не входит';
    } else if (action === 'end') {
      sub = `На конец · ${dayText(rateDate)}`;
      rows = mv.wallets.end.map((entry) => item(walletText(entry), entry.wallet_id));
      total = totalOf(lineValues('end'));
      note = 'Кошельки и люди, с минусами; «Шеф» сюда не входит';
    } else if (action === 'in' || action === 'out') {
      // «Приход» / «Расход» subtotal: its lines with their values, each opening its records.
      title = action === 'in' ? 'Приход' : 'Расход';
      sub = periodLabel(period, today);
      const lines = mv.lines.filter((line) => line.section === action && line.values.size > 0);
      const values = new Map();
      for (const line of lines) for (const [code, value] of line.values) values.set(code, (values.get(code) ?? 0) + value);
      rows = lines.map((line) => {
        const amounts = [...line.values].map(([code, value]) => formatMoney(value, code, { signed: true })).join(' · ');
        return el('li', {}, el('a', {
          class: 'row row-button chevron rp-breakdown-row', href: `#/records?${toParams({ period, filter: line.filter, tab: TAB }, today)}`,
          'data-testid': 'breakdown-row', 'data-key': line.key,
        }, el('span', { class: 'row-title' }, `${moneyLineLabel(line.key, refs)} · ${amounts}`)));
      });
      total = [...values].filter(([, value]) => value).map(([code, value]) => formatMoney(value, code, { signed: true })).join(' · ') || formatMoney(0, 'KGS');
      note = 'Строка открывает свои записи';
    } else if (action === 'spent') {
      title = 'Потрачено своих';
      sub = dayText(rateDate);
      rows = mv.wallets.end.filter((entry) => refs.walletById.get(entry.wallet_id)?.kind === 'person' && entry.amount < 0)
        .map((entry) => item(walletText(entry), entry.wallet_id));
      total = totalOf(lineValues('spent_own'));
      note = 'Уже внутри «На конец»';
    } else {
      const ends = new Map(mv.wallets.end.map((entry) => [`${entry.wallet_id}|${entry.currency}`, entry.amount]));
      const money = companyMoney(ends, refs, rateDate);
      sub = `Деньги компании · по курсу на ${formatDate(rateDate)}`;
      rows = money.lines.map((line) => item(breakdownText(line, refs), line.wallet_id));
      total = moneyTotalText({ total_kgs: money.total_kgs, missing: money.missing, approx: money.lines.some((line) => line.currency !== 'KGS') });
      note = 'Минус на руках и «Шеф» сюда не входят';
    }
    const body = el('div', { class: 'edit-sheet rp-breakdown', 'data-testid': `money-breakdown-${action}` },
      el('p', { class: 'rp-breakdown-sub' }, sub),
      rows.length > 0 ? el('section', { class: 'card' }, el('ul', { class: 'rows' }, rows)) : el('p', { class: 'rp-breakdown-sub' }, 'Пусто'),
      el('p', { class: 'rp-breakdown-total' }, el('span', {}, 'Итого'), el('span', { class: 'rp-breakdown-sum', 'data-testid': 'breakdown-total' }, total)),
      el('p', { class: 'rp-breakdown-note' }, note));
    openSheet({ title, body });
  }

  // «Долги» --------------------------------------------------------------------------------------

  // Open credits of the shown rows, for the «за что» fallback to their category.
  function creditsOf(ids) {
    const found = new Map();
    if (!ids.size) return found;
    for (const record of data.live) if (ids.has(record.id)) found.set(record.id, record);
    return found;
  }

  function amountNode(text, extra = '') {
    return el('span', { class: `rp-debt-amount${text.length > LONG_AMOUNT ? ' rp-long' : ''}${extra}` }, text);
  }

  // kgs: ≈ сом of the row's amount (report-views), shown under it for another currency, so
  // the «≈» totals above can be followed row by row (SPEC §6.1).
  // kgsNote: « с процентами» when the ≈ holds the interest due of a loan.
  function debtRow({
    testid, href, id, currency, title, terms = null, lines = [], amount, amountClass = '', items = [], kgs = null, kgsNote = '', kind = null,
  }) {
    const approx = currency !== 'KGS' && Number.isSafeInteger(kgs) && kgs !== 0
      ? el('span', { class: 'row-sub rp-debt-kgs', 'data-testid': 'debts-kgs' }, `≈\u00a0${formatMoney(Math.abs(kgs), 'KGS')}${kgsNote}`)
      : null;
    const main = el('span', { class: 'row-main rp-debt-main' },
      el('span', { class: 'rp-debt-top' }, el('span', { class: 'row-title rp-debt-title' }, title), amountNode(amount, amountClass)),
      approx,
      terms && el('span', { class: 'row-sub rp-debt-terms' }, terms),
      ...lines.filter(Boolean).map((text) => el('span', { class: 'row-sub rp-debt-sub' }, text)),
      ...items);
    const props = {
      class: `row rp-debt${href ? ' row-button chevron' : ''}`, 'data-testid': testid, 'data-id': id ?? '', 'data-currency': currency,
      'data-kind': kind ?? undefined,
    };
    return el('li', {}, href ? el('a', { ...props, href }, main) : el('div', props, main));
  }

  const joinParts = (parts) => parts.filter(Boolean).join(' · ');
  const partyName = (id) => (id ? partyLabel(data.refs.partyById.get(id)?.name ?? '—') : 'Не указано');
  const cardHref = (path, id) => (id ? `#${path}?id=${encodeURIComponent(id)}&tab=${TAB}` : null);

  function drawDebts(dv) {
    const refs = data.refs;
    const fmt = (minor, code) => formatMoney(minor, code);
    const ids = new Set(dv.suppliers.flatMap((pair) => pair.open.map((item) => item.debt_id)));
    const credits = creditsOf(ids);
    const purposeOf = (item) => refs.purposeById.get(item.purpose_id)?.name
      ?? refs.categoryById.get(credits.get(item.debt_id)?.category_id)?.name ?? 'Долг';
    const openItem = (item, currency) => {
      const due = item.due_date
        ? (item.overdue ? ` · просрочено с ${shortDate(item.due_date, today)}` : ` · до ${shortDate(item.due_date, today)}`)
        : '';
      return el('span', { class: `row-sub rp-open${item.overdue ? ' rp-overdue' : ''}`, 'data-testid': 'debts-open' },
        `${purposeOf(item)} от ${shortDate(item.date, today)} — осталось ${fmt(item.left, currency)}${due}`);
    };

    const sections = [];
    const section = (key, title, rows) => {
      if (!rows.length) return;
      sections.push(el('section', { class: 'card rp-debts-section', 'data-section': key },
        el('div', { class: 'card-head' }, el('h2', {}, title)),
        el('ul', { class: 'rows' }, rows)));
    };

    section('supplier', 'Поставщики', dv.suppliers.map((pair) => debtRow({
      testid: 'debts-supplier',
      href: cardHref('/party', pair.party_id),
      id: pair.party_id,
      currency: pair.currency,
      title: partyName(pair.party_id),
      amount: pair.end < 0 ? `аванс ${fmt(-pair.end, pair.currency)}` : fmt(pair.end, pair.currency),
      amountClass: pair.end < 0 ? ' rp-owed' : '',
      kgs: pair.end_kgs,
      lines: [joinParts([
        pair.start && `на начало ${pair.start < 0 ? `аванс ${fmt(-pair.start, pair.currency)}` : fmt(pair.start, pair.currency)}`,
        pair.taken && `взято ${fmt(pair.taken, pair.currency)}`,
        pair.paid && `оплачено ${fmt(pair.paid, pair.currency)}`,
      ])],
      items: pair.open.map((item) => openItem(item, pair.currency)),
    })));

    section('loan', 'Займы', dv.loans.map((row) => {
      const loan = refs.loanById.get(row.loan_id) ?? null;
      const interest = joinParts([
        row.accrued !== null && row.accrued !== 0 && `набежало ${fmt(row.accrued, row.currency)}`,
        row.interest_paid && `уплачено ${fmt(row.interest_paid, row.currency)}`,
        row.interest_due && `проценты к оплате ${fmt(row.interest_due, row.currency)}${
          row.currency !== 'KGS' && Number.isSafeInteger(row.due_kgs) && row.due_kgs > 0 ? ` ≈\u00a0${formatMoney(row.due_kgs, 'KGS')}` : ''}`,
        row.interest_over && `переплата процентов ${fmt(row.interest_over, row.currency)}`,
      ]);
      return debtRow({
        testid: 'debts-loan',
        href: cardHref('/loan', row.loan_id),
        id: row.loan_id,
        currency: row.currency,
        title: partyName(row.party_id),
        terms: termsText(loan),
        amount: row.end < 0 ? `переплата ${fmt(-row.end, row.currency)}` : fmt(row.end, row.currency),
        amountClass: row.end < 0 ? ' rp-owed' : '',
        kgs: row.end_kgs,
        kgsNote: row.end >= 0 && (row.interest_due ?? 0) > 0 ? ' с процентами' : '',
        lines: [
          joinParts([
            row.start && `на начало ${fmt(row.start, row.currency)}`,
            row.received && `получено ${fmt(row.received, row.currency)}`,
            row.returned && `возвращено ${fmt(row.returned, row.currency)}`,
          ]),
          interest,
        ],
      });
    }));

    const boss = refs.boss;
    section('boss', 'Шеф', dv.boss.map((row) => {
      const owe = (row.end || row.start) < 0;
      return debtRow({
        testid: 'debts-boss',
        href: cardHref('/wallet', row.wallet_id),
        id: row.wallet_id,
        currency: row.currency,
        title: owe ? 'Должны шефу' : 'Шеф должен',
        amount: fmt(Math.abs(row.end), row.currency),
        amountClass: owe ? '' : ' rp-owed',
        kgs: row.end_kgs,
        lines: [row.start ? `на начало ${row.start < 0 ? 'должны шефу' : 'шеф должен'} ${fmt(Math.abs(row.start), row.currency)}` : null],
      });
    }));

    section('person', 'Люди', dv.people.map((row) => debtRow({
      testid: 'debts-person',
      href: cardHref('/person', row.wallet_id),
      id: row.wallet_id,
      currency: row.currency,
      title: refs.walletById.get(row.wallet_id)?.name ?? '—',
      amount: fmt(-row.end, row.currency),
      kgs: row.end_kgs,
      lines: ['потрачено своих'],
    })));

    section('owed', 'Нам должны', dv.owedToUs.map((row) => {
      // A contractor who owes for a car (stage 6): the car card is what the debt is made of.
      if (row.type === 'car') {
        const car = refs.walletById.get(row.car_id)?.name ?? '—';
        return debtRow({
          testid: 'debts-owed', kind: 'car', href: carHref(row.car_id, TAB), id: row.car_id, currency: row.currency, title: partyName(row.party_id),
          amount: fmt(row.amount, row.currency), amountClass: ' rp-owed', kgs: row.kgs,
          lines: [`за «${car}»${row.since ? ` с ${shortDate(row.since, today)}` : ''}`],
        });
      }
      if (row.type === 'advance') {
        return debtRow({
          testid: 'debts-owed', href: cardHref('/party', row.party_id), id: row.party_id, currency: row.currency, title: partyName(row.party_id),
          amount: fmt(row.amount, row.currency), amountClass: ' rp-owed', kgs: row.kgs, lines: [row.oldest ? `аванс от ${shortDate(row.oldest, today)}` : 'аванс'],
        });
      }
      if (row.type === 'loan-over') {
        const over = row.interest_over ?? 0;
        return debtRow({
          testid: 'debts-owed', href: cardHref('/loan', row.loan_id), id: row.loan_id, currency: row.currency, title: partyName(row.party_id),
          amount: fmt(row.amount + over, row.currency),
          amountClass: ' rp-owed',
          kgs: row.kgs,
          lines: [joinParts([row.amount > 0 && `переплата ${fmt(row.amount, row.currency)}`, over > 0 && `переплата процентов ${fmt(over, row.currency)}`])],
        });
      }
      return debtRow({
        testid: 'debts-owed', href: cardHref('/wallet', row.wallet_id ?? boss?.id), id: row.wallet_id, currency: row.currency, title: 'Шеф должен',
        amount: fmt(row.amount, row.currency), amountClass: ' rp-owed', kgs: row.kgs,
      });
    }));

    moneyState = null;
    if (!sections.length) {
      body.replaceChildren(el('p', { class: 'stub-note rp-empty', 'data-testid': 'reports-empty' }, 'За этот период долгов нет'));
      return;
    }
    const noRate = (list) => (list?.length ? ` + ${list.map(symbolOf).join(', ')} без курса` : '');
    // Each total opens what it is made of: a tap brings its first section into sight (the
    // rows there open their cards).
    const jump = (keys) => () => {
      const target = keys.map((key) => body.querySelector(`[data-section="${key}"]`)).find(Boolean);
      target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    };
    const totalPart = (text, keys, testid) => (sections.some((node) => keys.includes(node.dataset.section))
      ? el('button', { class: 'rp-total-part rp-total-link', type: 'button', 'data-testid': testid, onClick: jump(keys) }, text)
      : el('span', { class: 'rp-total-part', 'data-testid': testid }, text));
    // Two stacked lines, no separator: with big sums a « · » between them wrapped and hung
    // alone at the end of the first line.
    const totals = el('p', { class: 'rp-debts-totals', 'data-testid': 'debts-totals' },
      totalPart(`Мы должны ≈\u00a0${formatMoney(dv.totals.weOweKgs, 'KGS')}${noRate(dv.totals.weOweMissing)}`, ['supplier', 'loan', 'boss', 'person'], 'debts-total-we-owe'),
      totalPart(`Нам должны ≈\u00a0${formatMoney(dv.totals.owedToUsKgs, 'KGS')}${noRate(dv.totals.owedToUsMissing)}`, ['owed'], 'debts-total-owed'));
    body.replaceChildren(totals, ...sections);
  }

  // Loading --------------------------------------------------------------------------------------

  async function load() {
    const thisLoad = ++loads;
    const fresh = await getView({ rows: true, cars: true, today });
    if (!isCurrent() || thisLoad !== loads) return data;
    data = fresh;
    knownCars = hasRegistryCars(data.cars);
    showCarsSegment(knownCars);
    // `view=cars` without a listed car falls back to «Деньги» (plan §5.7).
    if (mode === 'cars' && !knownCars) {
      mode = 'money';
      writeAddress();
      showState();
    }
    draw();
    return data;
  }

  // A save, an undo or a delete anywhere shows here at once; the store's own listener marks
  // the ids first, the reload waits a microtask for it.
  const off = onRecordsChanged(() => queueMicrotask(() => {
    if (isCurrent()) load().catch(showError);
  }));
  // Columns or stacked follows the width (a turned phone, a wider window).
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (!moneyState || !isCurrent()) return;
    const width = moneyState.slot.clientWidth;
    if (width && width !== laidWidth) layoutMoney();
  }) : null;
  resize?.observe(body);

  showState();
  view.replaceChildren(head, periodRow, body, switcher);
  load().catch(showError);
  return () => {
    off();
    resize?.disconnect();
  };
}
