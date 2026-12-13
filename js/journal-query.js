// The address of the journal and of the nested record lists (stage-3 plan 2.4, 4.10):
// period, filters, search and the tab of the stack live in the URL, so «‹ Назад», a tab
// tap and a reload show the same list. And the search of SPEC §6.3. Pure: no DOM, no
// database.
import { CURRENCIES, formatMoney, monthOf, parseAmount, todayIso } from './money.js';
import { normalizeName } from './names.js';
import { isMoneyLine, isPeriod, lineByCurrency, matchRow, periodRange, pivot } from './pivot.js';

const CURRENCY_CODES = new Set(CURRENCIES.map((currency) => currency.code));
const KINDS = new Set(['in', 'out', 'move', 'credit', 'pay', 'borrow', 'repay']);
const TABS = new Set(['home', 'journal', 'objects', 'reports', 'more']);
const FLOWS = new Set(['in', 'out']); // the «Приход» / «Расход» totals tapped (matchRow f.flow)
// Address key → FilterSpec field (pivot.js matchRow) for the id filters; 'none' = without it.
const ID_KEYS = [
  ['object', 'object'], ['party', 'party'], ['category', 'category'], ['tag', 'tag'],
  ['wallet', 'wallet'], ['purpose', 'purpose'], ['car', 'car'], ['loan', 'loan'],
];
const FLAG_KEYS = [['debt', 'debt'], ['noobject', 'noObject'], ['nopurpose', 'noPurpose']];
const NONE_ALLOWED = new Set(['object', 'party', 'category', 'tag', 'purpose', 'car']);
// Order of the keys in a written address (stable, so the same state gives the same URL).
const ORDER = [
  'period', 'object', 'party', 'category', 'tag', 'kind', 'flow', 'wallet', 'currency', 'purpose', 'car', 'debt', 'noobject', 'nopurpose',
  'loan', 'line', 'notpurpose', 'measure', 'q', 'tab',
];
// A list opened from a number of a car card (stage 6, review spec-6): its foot is that measure.
const MEASURES = new Set(['cost']);
const MAX_QUERY = 100;

const isId = (value) => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

// URLSearchParams (or a query string) → { period, filter, q, tab }. period: this month when
// absent or not a period; filter: a FilterSpec without dates (the period gives them; only
// the set fields); q: the search text as typed (trimmed at the ends); tab: one of the five
// stacks or null. Stage 5: loan (an id) and line (a «Деньги» line key, pivot.isMoneyLine:
// in:<id>, out:<id>, in:none, out:none or a fixed key). Unknown keys and bad values are
// dropped, never thrown.
export function parseQuery(params, today = todayIso()) {
  const read = params instanceof URLSearchParams ? params : new URLSearchParams(params ?? '');
  const periodText = read.get('period');
  const period = isPeriod(periodText) ? periodText : monthOf(today);
  const filter = {};
  for (const [key, field] of ID_KEYS) {
    const value = read.get(key);
    if (value === 'none' ? NONE_ALLOWED.has(key) : isId(value)) filter[field] = value;
  }
  const kind = read.get('kind');
  if (KINDS.has(kind)) filter.kind = kind;
  const flow = read.get('flow');
  if (FLOWS.has(flow)) filter.flow = flow;
  const currency = read.get('currency');
  if (CURRENCY_CODES.has(currency)) filter.currency = currency;
  for (const [key, field] of FLAG_KEYS) if (read.get(key) === '1') filter[field] = true;
  const line = read.get('line');
  if (isMoneyLine(line)) filter.line = line;
  const notPurpose = read.get('notpurpose');
  if (isId(notPurpose)) filter.notPurpose = notPurpose;
  const measure = read.get('measure');
  if (MEASURES.has(measure)) filter.measure = measure;
  const q = (read.get('q') ?? '').trim().slice(0, MAX_QUERY);
  const tab = TABS.has(read.get('tab')) ? read.get('tab') : null;
  return { period, filter, q, tab };
}

// { period, filter, q, tab } → URLSearchParams with only what differs from the defaults:
// the period is left out when it is this month, empty filters and an empty search too;
// the tab is kept when given.
export function toParams({ period = null, filter = {}, q = '', tab = null } = {}, today = todayIso()) {
  const values = {};
  if (isPeriod(period) && period !== monthOf(today)) values.period = period;
  for (const [key, field] of ID_KEYS) {
    const value = filter?.[field];
    if (value === 'none' ? NONE_ALLOWED.has(key) : isId(value)) values[key] = value;
  }
  if (KINDS.has(filter?.kind)) values.kind = filter.kind;
  if (FLOWS.has(filter?.flow)) values.flow = filter.flow;
  if (CURRENCY_CODES.has(filter?.currency)) values.currency = filter.currency;
  for (const [key, field] of FLAG_KEYS) if (filter?.[field] === true) values[key] = '1';
  if (isMoneyLine(filter?.line)) values.line = filter.line;
  if (isId(filter?.notPurpose)) values.notpurpose = filter.notPurpose;
  if (MEASURES.has(filter?.measure)) values.measure = filter.measure;
  const text = String(q ?? '').trim().slice(0, MAX_QUERY);
  if (text) values.q = text;
  if (TABS.has(tab)) values.tab = tab;
  const params = new URLSearchParams();
  for (const key of ORDER) if (values[key] !== undefined) params.set(key, values[key]);
  return params;
}

// How many filters of the address are set (the «Фильтры · 2» chip counts only its own).
export const SHEET_FIELDS = ['kind', 'flow', 'wallet', 'currency', 'purpose', 'car', 'debt', 'noObject', 'noPurpose'];
export function sheetFilterCount(filter) {
  return SHEET_FIELDS.filter((field) => filter?.[field] !== undefined && filter[field] !== null && filter[field] !== false && filter[field] !== '').length;
}

export function hasFilter(filter) {
  return Object.values(filter ?? {}).some((value) => value !== undefined && value !== null && value !== false && value !== '');
}

const NUMBER_QUERY = /^\d[\d\s  ]*(?:[.,]\d{1,2})?$/;
const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.number - a.number);

// SPEC §6.3 search over live records. Digits only («512», «120 000», «120000,50»): the
// record with that number first, then the records whose amount or received amount equals
// it in major units. Text (compared as normalizeName, at least 2 characters): the «кто»
// (name or another spelling), the «за что» (name or another spelling) or the note
// contains it. Newest by date, then number. → records
export function searchRecords(records, query, refs) {
  const text = String(query ?? '').trim();
  if (!text) return [];
  const live = (records ?? []).filter((record) => !record.deleted_at);
  if (NUMBER_QUERY.test(text)) {
    const digits = text.replace(/[\s  ]/g, '');
    const number = /^\d+$/.test(digits) ? Number(digits) : null;
    const minor = parseAmount(digits);
    const exact = number === null ? null : live.find((record) => record.number === number) ?? null;
    const byAmount = minor === null ? [] : live.filter((record) => record !== exact && (record.amount === minor || record.to_amount === minor));
    return [...(exact ? [exact] : []), ...byAmount.sort(newestFirst)];
  }
  const needle = normalizeName(text);
  if (needle.length < 2) return [];
  const contains = (name) => normalizeName(name).includes(needle);
  const hit = (row) => contains(row.name) || (row.aliases ?? []).some(contains);
  const parties = new Set((refs?.parties ?? []).filter(hit).map((row) => row.id));
  const purposes = new Set((refs?.purposes ?? []).filter(hit).map((row) => row.id));
  return live
    .filter((record) => parties.has(record.party_id) || purposes.has(record.purpose_id) || (record.note && contains(record.note)))
    .sort(newestFirst);
}

// Flat rows newest first: by date, then number; the FIFO parts of one payment stay
// together in their order. A new array.
export function newestRows(rows) {
  return rows.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.number - a.number));
}

// The list of the journal (or of /records) for a period and a filter. rows: flat rows
// newest first (newestRows). The rows are matched once (matchRow) and every sum is a
// pivot over them (invariant 9). records: the records of the list, a payment split by
// FIFO once (its matching parts decide whether it is in and how much it adds).
// → { matched, records, dayIn, dayOut, inByCurrency, outByCurrency, debt, lineByCurrency, cost }
//   dayIn / dayOut: by date × currency of in_kgs / out_kgs (their totals are the period's);
//   inByCurrency / outByCurrency: in_amount / out_amount by currency; debt: cost_kgs of «в долг»;
//   lineByCurrency (filter.line set, else null): the «Деньги» line's value by currency
//   (pivot.lineByCurrency, signed: приход +, расход −) — the number the list was opened from
//   (a repay row counts only its principal under `repay`, its interest under out:<Проценты…>);
//   cost (filter.measure 'cost', else null): the rows' «Затраты» (cost_kgs) — the car card's
//   «Разница по бартеру» / «Расходы на машину» the list was opened from.
export function journalList(rows, { period, filter = {} }, today = todayIso()) {
  const range = periodRange(period, today);
  const spec = { ...filter, from: range.from, to: range.to };
  const matched = rows.filter((row) => matchRow(row, spec));
  const records = [];
  let last = null;
  for (const row of matched) {
    if (row.record_id !== last) records.push(row.record);
    last = row.record_id;
  }
  return {
    matched,
    records,
    dayIn: pivot(matched, { rows: 'date', cols: 'in_currency', measure: 'in_kgs' }),
    dayOut: pivot(matched, { rows: 'date', cols: 'out_currency', measure: 'out_kgs' }),
    inByCurrency: pivot(matched, { cols: 'in_currency', measure: 'in_amount' }),
    outByCurrency: pivot(matched, { cols: 'out_currency', measure: 'out_amount' }),
    debt: pivot(matched, { filter: (row) => row.debt === 'credit', measure: 'cost_kgs' }),
    // «Начальные остатки» need every row (the balance before an opening), with the list's filter.
    lineByCurrency: !filter?.line ? null : filter.line === 'openings' ? lineByCurrency(rows, 'openings', spec) : lineByCurrency(matched, filter.line),
    cost: filter?.measure === 'cost' ? pivot(matched, { measure: 'cost_kgs' }) : null,
  };
}

const kgsNumber = (text) => text.replace(/ сом$/, '');
const hasForeign = (byCol) => [...byCol.entries()].some(([code, value]) => code && code !== 'KGS' && value !== 0);

// Day head: «+300 000 −150 500» in сом without the word; «≈ …» when a foreign row is in that
// day; null when nothing came in or went out. Both parts are signed: a negative «Расход»
// (more arrived by a transfer than was sent) reads «+20», never a bare «20».
export function dayTotalText(dayIn, dayOut, date) {
  const income = dayIn.byRow.get(date);
  const outcome = dayOut.byRow.get(date);
  const parts = [];
  if (income && income.total !== 0) parts.push(kgsNumber(formatMoney(income.total, 'KGS', { signed: true })));
  if (outcome && outcome.total !== 0) parts.push(kgsNumber(formatMoney(-outcome.total, 'KGS', { signed: true })));
  if (parts.length === 0) return null;
  const foreign = [income, outcome].some((cell) => cell && hasForeign(cell.byCol));
  return `${foreign ? '≈ ' : ''}${parts.join(' ')}`;
}

// «2 500 000 сом · $3 000 ≈ 2 762 500 сом»: amounts per currency in CURRENCIES order, then
// ≈ сом when a foreign currency is in; «0 сом» for none. byCol: a pivot by currency of an
// amount measure; kgs: the same rows' сом total.
export function currencyLine(byCol, kgs) {
  const parts = CURRENCIES.filter((currency) => (byCol.get(currency.code) ?? 0) !== 0)
    .map((currency) => formatMoney(byCol.get(currency.code), currency.code));
  if (parts.length === 0) return formatMoney(0, 'KGS');
  return hasForeign(byCol) ? `${parts.join(' · ')} ≈ ${formatMoney(kgs, 'KGS')}` : parts.join(' · ');
}
