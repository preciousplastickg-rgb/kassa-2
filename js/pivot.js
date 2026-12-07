// The one source of record sums for screens and Excel (SPEC §9.1, §9.3, invariant 9):
// flatten turns live records into FlatRows with their measures, pivot adds them up,
// matchRow is the one filter. Pure: no database, no DOM. Refs come in as a parameter
// (js/refs.js makeRefs); nothing of ledger.js is imported. Money through money.js.
import { allocatePayments } from './debts.js';
import { addDays, commissionKgs, formatDate, monthName, monthOf, rateOn, splitKgs, toKgs } from './money.js';
import { isIsoDate } from './settings-rules.js';

const isLive = (record) => !record.deleted_at;

// kind_key → Excel «Вид» (SPEC §9.2). A supplier's refund of an advance is «Приход».
export const KIND_LABELS = Object.freeze({
  in: 'Приход',
  out: 'Расход',
  move: 'Перевод',
  credit: 'В долг',
  pay: 'Оплата долга',
  borrow: 'Заём',
  repay: 'Возврат займа',
});

// Numeric fields of a FlatRow that pivot can add up.
export const MEASURES = Object.freeze([
  'amount', 'amount_kgs', 'in_kgs', 'out_kgs', 'cost_kgs', 'paid_kgs', 'nomove_kgs', 'fee_kgs', 'interest_kgs', 'in_amount', 'out_amount',
]);

export function kindKey(record) {
  if (record.kind === 'move') return 'move';
  if (record.debt === 'credit' || record.debt === 'pay' || record.debt === 'borrow' || record.debt === 'repay') return record.debt;
  return record.kind === 'in' ? 'in' : 'out';
}

// Whose money a wallet holds (SPEC §9.3): the company's (money wallets and people) or
// outside it («Шеф», cars). An unknown id counts as the company's.
function sideOf(refs, walletId) {
  if (!walletId) return null;
  const wallet = refs.walletById.get(walletId);
  if (!wallet) return 'company';
  if (wallet.kind === 'car') return 'car';
  if (wallet.boss) return 'boss';
  return 'company';
}

function baseRow(record, refs) {
  const key = kindKey(record);
  const fromSide = sideOf(refs, record.wallet_id);
  const toSide = sideOf(refs, record.to_wallet_id);
  const carWallet = fromSide === 'car' ? record.wallet_id : toSide === 'car' ? record.to_wallet_id : null;
  return {
    key: record.id,
    record,
    record_id: record.id,
    number: record.number,
    date: record.date,
    kind_label: KIND_LABELS[key],
    kind_key: key,
    wallet_id: record.wallet_id ?? null,
    to_wallet_id: record.to_wallet_id ?? null,
    currency: record.currency,
    to_currency: record.to_currency ?? null,
    party_id: record.party_id ?? null,
    object_id: record.object_id ?? null,
    category_id: record.category_id ?? null,
    purpose_id: record.purpose_id ?? null,
    tag_ids: record.tag_ids ?? [],
    car_id: record.car_id ?? carWallet,
    debt: record.debt ?? null,
    amount: record.amount ?? 0,
    amount_kgs: record.amount_kgs ?? 0,
    in_kgs: 0,
    out_kgs: 0,
    cost_kgs: 0,
    paid_kgs: 0,
    nomove_kgs: 0,
    fee_kgs: 0,
    interest_kgs: 0,
    in_amount: null,
    in_currency: null,
    out_amount: null,
    out_currency: null,
    part: null,
  };
}

// Company money in (in_*) or out (out_*) of a row, or «Без движения денег» when the
// wallet is outside the company (critic 2: any record on «Шеф» or a car).
function moneyIn(row, company, kgs, amount, currency) {
  if (company) {
    row.in_kgs = kgs;
    row.in_amount = amount;
    row.in_currency = currency;
  } else {
    row.nomove_kgs = kgs;
  }
}

function moneyOut(row, company, kgs, amount, currency) {
  if (company) {
    row.out_kgs = kgs;
    row.out_amount = amount;
    row.out_currency = currency;
  } else {
    row.nomove_kgs = kgs;
  }
}

function partRows(record, refs, parts, debtsById, rows) {
  const company = sideOf(refs, record.wallet_id) === 'company';
  parts.forEach((part, index) => {
    const row = baseRow(record, refs);
    row.key = `${record.id}#${index}`;
    row.part = { debt_id: part.debt_id, settle: part.settle, index, count: parts.length };
    row.amount = part.amount;
    row.amount_kgs = part.amount_kgs;
    if (record.debt === 'pay') {
      // A part of a debt takes that debt's category, «за что», object and car; the
      // advance part (and a part of an excess refund) has none (SPEC §7.4).
      const debt = part.debt_id ? debtsById.get(part.debt_id) : null;
      const credit = debt?.debt === 'credit' ? debt : null;
      row.category_id = credit?.category_id ?? null;
      row.purpose_id = credit?.purpose_id ?? null;
      row.object_id = credit?.object_id ?? null;
      row.car_id = credit?.car_id ?? (sideOf(refs, record.wallet_id) === 'car' ? record.wallet_id : null);
      moneyOut(row, company, part.amount_kgs, part.amount, record.currency);
      row.paid_kgs = part.amount_kgs;
    } else {
      // Refund of an advance: money in, a minus in «Оплачено» without object.
      row.category_id = null;
      row.purpose_id = null;
      row.object_id = null;
      moneyIn(row, company, part.amount_kgs, part.amount, record.currency);
      row.paid_kgs = -part.amount_kgs;
    }
    rows.push(row);
  });
}

function moveRow(record, refs, row) {
  const fromSide = sideOf(refs, record.wallet_id);
  const toSide = sideOf(refs, record.to_wallet_id);
  const amount = record.amount ?? 0;
  const toAmount = record.to_amount ?? 0;
  const kgs = record.amount_kgs ?? 0;
  const toCurrency = record.to_currency ?? record.currency;
  const sameCurrency = toCurrency === record.currency;
  const feeApplies = sameCurrency && fromSide !== 'car' && !record.import_ref;
  const fee = feeApplies ? amount - toAmount : 0;
  const feeKgs = feeApplies ? commissionKgs({ amountKgs: kgs, amount, toAmount }) : 0;
  row.category_id = null;
  row.purpose_id = null;
  const setFee = () => {
    row.fee_kgs = feeKgs;
    row.cost_kgs = feeKgs;
    row.paid_kgs = feeKgs;
    if (fee !== 0) {
      const bankFee = refs.purposeByCode.get('bank_fee');
      row.category_id = bankFee?.category_id ?? null;
      row.purpose_id = bankFee?.id ?? null;
    }
  };

  if (fromSide === 'company' && toSide === 'company') {
    setFee();
    if (fee !== 0) {
      row.out_kgs = feeKgs;
      row.out_amount = fee;
      row.out_currency = record.currency;
    }
  } else if (fromSide === 'boss' && toSide === 'company') {
    // «Шеф дал»: what was received comes in; a fee is the boss's money, a cost all the same.
    setFee();
    row.nomove_kgs = feeKgs;
    row.in_kgs = sameCurrency ? splitKgs(kgs, toAmount, amount) : kgs;
    row.in_amount = toAmount;
    row.in_currency = toCurrency;
  } else if (fromSide === 'company' && toSide === 'boss') {
    // «Вернули шефу»: everything sent goes out.
    setFee();
    row.out_kgs = kgs;
    row.out_amount = amount;
    row.out_currency = record.currency;
  } else if (fromSide === 'company' && toSide === 'car') {
    row.out_kgs = kgs;
    row.out_amount = amount;
    row.out_currency = record.currency;
  } else if (fromSide === 'car' && toSide === 'company') {
    // Money for a car (SPEC §4.4 получено_kgs, разница_по_бартеру, §7.8).
    const car = refs.walletById.get(record.wallet_id)?.car ?? null;
    const receiptRate = car?.receipt_rate ?? record.rate;
    let received;
    if (toCurrency === 'KGS') received = toAmount;
    else if (toCurrency === record.currency) received = toKgs(toAmount, receiptRate);
    else received = toKgs(toAmount, rateOn(refs.rates, toCurrency, record.date)?.rate ?? record.to_rate ?? 0);
    const difference = car?.legacy ? 0 : toKgs(amount, receiptRate) - received;
    row.in_kgs = received;
    row.in_amount = toAmount;
    row.in_currency = toCurrency;
    row.cost_kgs = difference;
    row.paid_kgs = difference;
    if (car?.object_id) row.object_id = car.object_id;
    if (difference !== 0) {
      const barter = refs.purposeByCode.get('barter_difference');
      row.category_id = barter?.category_id ?? null;
      row.purpose_id = barter?.id ?? null;
    }
  } else {
    // Exchanges inside «Шеф», car to car and the like: no money of the company moves.
    row.nomove_kgs = kgs;
  }
}

// SPEC §9.1, §9.3. One FlatRow per live record; a pay or a refund: one per part of
// allocatePayments (computed here when not given), key `${id}#${index}`.
// FlatRow = { key, record, record_id, number, date, kind_label, kind_key, wallet_id, to_wallet_id, currency,
//   to_currency, party_id, object_id, category_id, purpose_id, tag_ids, car_id, debt, amount, amount_kgs,
//   in_kgs, out_kgs, cost_kgs, paid_kgs, nomove_kgs, fee_kgs, interest_kgs (integers, 0 when none),
//   in_amount, in_currency, out_amount, out_currency (company money in its own currency, null when none),
//   part: null | { debt_id, settle, index, count } }
// category / purpose / object are those of the row (the measure table of the stage-3 plan, 4.6):
// a pay part — the debt's; a supplier refund — the category of its «за что»; a fee — «Прочее ·
// Банковские комиссии»; repay interest — «Проценты по займам»; money for a car — «Авто для бартера ·
// Разница по бартеру» and the car's object.
export function flatten(records, refs, { allocation = null } = {}) {
  const alloc = allocation ?? allocatePayments(records);
  const debtsById = new Map();
  for (const record of records) {
    if (isLive(record) && (record.debt === 'credit' || record.debt === 'refund')) debtsById.set(record.id, record);
  }
  const loanInterest = refs.categoryByCode.out.get('loan_interest') ?? null;
  const rows = [];
  for (const record of records) {
    if (!isLive(record)) continue;
    if (record.debt === 'pay' || record.debt === 'refund') {
      const parts = alloc.parts.get(record.id)
        ?? [{ debt_id: null, settle: record.settle ?? 0, amount: record.amount ?? 0, amount_kgs: record.amount_kgs ?? 0 }];
      partRows(record, refs, parts, debtsById, rows);
      continue;
    }
    const row = baseRow(record, refs);
    const kgs = row.amount_kgs;
    const amount = row.amount;
    const company = sideOf(refs, record.wallet_id) === 'company';
    const code = refs.categoryById.get(record.category_id)?.code ?? null;
    if (record.kind === 'move') {
      moveRow(record, refs, row);
    } else if (code === 'opening') {
      row.nomove_kgs = kgs;
    } else if (record.kind === 'out') {
      if (record.debt === 'credit') {
        row.cost_kgs = kgs;
        row.nomove_kgs = kgs;
      } else if (record.debt === 'repay') {
        moneyOut(row, company, kgs, amount, record.currency);
        const interest = record.interest_kgs ?? 0;
        row.interest_kgs = interest;
        row.cost_kgs = interest;
        row.paid_kgs = interest;
        if (interest !== 0 && loanInterest) row.category_id = loanInterest.id;
      } else if (code === 'adjustment') {
        moneyOut(row, company, kgs, amount, record.currency);
      } else if (company) {
        moneyOut(row, true, kgs, amount, record.currency);
        row.cost_kgs = kgs;
        row.paid_kgs = kgs;
      } else {
        // From «Шеф» or a car (or, malformed, without a wallet): a cost, paid, no money moved.
        row.cost_kgs = kgs;
        row.paid_kgs = kgs;
        row.nomove_kgs = kgs;
      }
    } else {
      moneyIn(row, company, kgs, amount, record.currency);
      if (code === 'supplier_refund' && !record.debt) {
        row.cost_kgs = -kgs;
        row.paid_kgs = -kgs;
        const purposeCategory = refs.purposeById.get(record.purpose_id)?.category_id;
        if (purposeCategory) row.category_id = purposeCategory;
      }
    }
    rows.push(row);
  }
  return rows;
}

// Dimensions --------------------------------------------------------------------------

const single = (field) => ({ multi: false, key: (row) => row[field] ?? null });

const DIMENSIONS = {
  object: single('object_id'),
  party: single('party_id'),
  category: single('category_id'),
  purpose: single('purpose_id'),
  currency: single('currency'),
  in_currency: single('in_currency'),
  out_currency: single('out_currency'),
  date: single('date'),
  kind: single('kind_key'),
  car: single('car_id'),
  record: single('record_id'),
  month: { multi: false, key: (row) => monthOf(row.date) },
  // Each tag of the row; «Без метки» is 'none'.
  tag: { multi: true, keys: (row) => (row.tag_ids?.length ? new Set(row.tag_ids) : ['none']) },
  // Both wallets of a move; a row without a wallet (credit) is null.
  wallet: {
    multi: true,
    keys: (row) => {
      if (row.wallet_id && row.to_wallet_id && row.wallet_id !== row.to_wallet_id) return [row.wallet_id, row.to_wallet_id];
      return [row.wallet_id ?? row.to_wallet_id ?? null];
    },
  },
};

// A dimension name, or a function row → key (or an array / Set of keys: multi).
function dimension(dim) {
  if (dim === null || dim === undefined) return null;
  if (typeof dim === 'function') {
    return { multi: true, keys: (row) => { const key = dim(row); return Array.isArray(key) || key instanceof Set ? key : [key]; } };
  }
  const found = DIMENSIONS[dim];
  if (!found) throw new Error(`pivot: неизвестный разрез «${dim}»`);
  return found;
}

function eachKey(dim, row, fn) {
  if (dim.multi) for (const key of dim.keys(row)) fn(key);
  else fn(dim.key(row));
}

// SPEC §9.1. filter: FilterSpec (matchRow), a function, or null. measure: a FlatRow
// numeric field (MEASURES; null counts as 0). A multi dimension (tag, wallet) counts a
// row under every key; total and count take it once.
// → { total, count, byRow: Map key → { total, count, byCol: Map key → total }, byCol: Map key → total }
export function pivot(rows, { rows: rowDim = null, cols: colDim = null, filter = null, measure } = {}) {
  if (!MEASURES.includes(measure)) throw new Error(`pivot: неизвестная мера «${measure}»`);
  const test = typeof filter === 'function' ? filter : filter ? (row) => matchRow(row, filter) : null;
  const rowDimension = dimension(rowDim);
  const colDimension = dimension(colDim);
  const byRow = new Map();
  const byCol = new Map();
  let total = 0;
  let count = 0;
  for (const row of rows) {
    if (test && !test(row)) continue;
    const value = row[measure] ?? 0;
    total += value;
    count += 1;
    if (colDimension) eachKey(colDimension, row, (col) => byCol.set(col, (byCol.get(col) ?? 0) + value));
    if (rowDimension) {
      eachKey(rowDimension, row, (key) => {
        let cell = byRow.get(key);
        if (!cell) byRow.set(key, (cell = { total: 0, count: 0, byCol: new Map() }));
        cell.total += value;
        cell.count += 1;
        if (colDimension) eachKey(colDimension, row, (col) => cell.byCol.set(col, (cell.byCol.get(col) ?? 0) + value));
      });
    }
  }
  return { total, count, byRow, byCol };
}

// Filters ------------------------------------------------------------------------------

const given = (value) => value !== undefined && value !== null && value !== '';
const NO_PURPOSE_KINDS = new Set(['in', 'out', 'credit']);
const sameOrNone = (filterValue, rowValue) => (filterValue === 'none' ? rowValue == null : rowValue === filterValue);

// FilterSpec = { from, to /* dates or null */, object, party, category, tag, wallet, currency, purpose, car,
//   kind /* kind_key */, debt /* true: credit only */, noObject, noPurpose } — absent (undefined, null, '')
//   = any. object, party, category, purpose, car and tag also take 'none' (no value). wallet matches wallet_id
//   or to_wallet_id; currency matches currency or to_currency; car matches car_id or a car wallet on either
//   side; noObject: object_id null; noPurpose: purpose_id null and kind_key in / out / credit. category
//   matches the row's category_id OR the record's own (a supplier refund counts under the category of its
//   «за что» and is still found under «Возврат от поставщика»). Journal, /records, objects and Excel all
//   filter through here, so «SUM Расход, сом = журнал» holds for every filter (SPEC §9.1, example I).
export function matchRow(row, filter) {
  if (!filter) return true;
  const f = filter;
  if (given(f.from) && row.date < f.from) return false;
  if (given(f.to) && row.date > f.to) return false;
  if (given(f.object) && !sameOrNone(f.object, row.object_id)) return false;
  if (given(f.party) && !sameOrNone(f.party, row.party_id)) return false;
  if (given(f.category)) {
    const own = row.record?.category_id ?? null;
    if (f.category === 'none' ? row.category_id != null || own != null : row.category_id !== f.category && own !== f.category) return false;
  }
  if (given(f.tag)) {
    const tags = row.tag_ids ?? [];
    if (f.tag === 'none' ? tags.length > 0 : !tags.includes(f.tag)) return false;
  }
  if (given(f.wallet) && row.wallet_id !== f.wallet && row.to_wallet_id !== f.wallet) return false;
  if (given(f.currency) && row.currency !== f.currency && row.to_currency !== f.currency) return false;
  if (given(f.purpose) && !sameOrNone(f.purpose, row.purpose_id)) return false;
  if (given(f.car)) {
    if (f.car === 'none' ? row.car_id != null : row.car_id !== f.car && row.wallet_id !== f.car && row.to_wallet_id !== f.car) return false;
  }
  if (given(f.kind) && row.kind_key !== f.kind) return false;
  if (f.debt && row.debt !== 'credit') return false;
  // «Приход» / «Расход» of the journal totals (SPEC §9.3): the rows that make them up.
  if (f.flow === 'in' && row.in_amount === null) return false;
  if (f.flow === 'out' && row.out_amount === null) return false;
  if (f.noObject && row.object_id != null) return false;
  if (f.noPurpose && (row.purpose_id != null || !NO_PURPOSE_KINDS.has(row.kind_key))) return false;
  return true;
}

// Periods ------------------------------------------------------------------------------
// 'YYYY-MM' | 'YYYY' | 'all' | 'YYYY-MM-DD_YYYY-MM-DD' (journal, objects, Excel).

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR = /^\d{4}$/;
const RANGE = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/;

export function isPeriod(period) {
  if (typeof period !== 'string') return false;
  if (period === 'all' || MONTH.test(period) || YEAR.test(period)) return true;
  const match = period.match(RANGE);
  return Boolean(match) && isIsoDate(match[1]) && isIsoDate(match[2]) && match[1] <= match[2];
}

// 'YYYY-MM' n months later (n may be negative).
export function addMonths(month, n) {
  const [year, number] = month.split('-').map(Number);
  const index = year * 12 + (number - 1) + n;
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

function lastDayOf(month) {
  return addDays(`${addMonths(month, 1)}-01`, -1);
}

// → { from, to }: both null for 'all'; `to` never after today (today null: not clamped).
// A value that is not a period counts as the month of today.
export function periodRange(period, today = null) {
  let range;
  if (period === 'all') return { from: null, to: null };
  if (!isPeriod(period)) {
    if (!today) return { from: null, to: null };
    return periodRange(monthOf(today), today);
  }
  if (YEAR.test(period)) range = { from: `${period}-01-01`, to: `${period}-12-31` };
  else if (MONTH.test(period)) range = { from: `${period}-01`, to: lastDayOf(period) };
  else {
    const [, from, to] = period.match(RANGE);
    range = { from, to };
  }
  if (today && range.to > today) range.to = today;
  return range;
}

const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// «Декабрь 2026», «2026 год», «Всё время», «01.12.2026 – 15.12.2026» (one day: «01.12.2026»).
export function periodLabel(period, today = null) {
  if (period === 'all') return 'Всё время';
  if (!isPeriod(period)) return today ? periodLabel(monthOf(today), today) : 'Всё время';
  if (YEAR.test(period)) return `${period} год`;
  if (MONTH.test(period)) return `${capitalize(monthName(period))} ${period.slice(0, 4)}`;
  const [, from, to] = period.match(RANGE);
  return from === to ? formatDate(from) : `${formatDate(from)} – ${formatDate(to)}`;
}

// File name part: '2026-12', '2026', 'all', '2026-12-01_2026-12-15'.
export function periodFile(period) {
  return isPeriod(period) ? period : 'all';
}
