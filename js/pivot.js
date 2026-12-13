// The one source of record sums for screens and Excel (SPEC §9.1, §9.3, invariant 9):
// flatten turns live records into FlatRows with their measures, pivot adds them up,
// matchRow is the one filter. Pure: no database, no DOM. Refs come in as a parameter
// (js/refs.js makeRefs); nothing of ledger.js is imported. Money through money.js.
import { carMoveKgs } from './car-math.js';
import { allocatePayments, principalOf, splitKey, walletFlows } from './debts.js';
import { addDays, commissionKgs, formatDate, monthName, monthOf, splitKgs } from './money.js';
import { isIsoDate } from './settings-rules.js';

const isLive = (record) => !record.deleted_at;
const NO_LINES = Object.freeze([]);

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
// Stage 5 (plan §4.5): interest_amount / principal_amount (a repay's interest and principal
// in the record currency), to_amount (what a move delivered), diff_amount (an imported
// one-currency transfer: to_amount − amount), sold_amount / bought_amount (an exchange
// between company wallets) — for «Деньги» (js/report-views.js) and the person card.
export const MEASURES = Object.freeze([
  'amount', 'amount_kgs', 'in_kgs', 'out_kgs', 'cost_kgs', 'paid_kgs', 'nomove_kgs', 'fee_kgs', 'interest_kgs', 'in_amount', 'out_amount',
  'interest_amount', 'principal_amount', 'to_amount', 'diff_amount', 'sold_amount', 'bought_amount',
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
    interest_amount: 0,
    principal_amount: 0,
    to_amount: null,
    diff_amount: 0,
    sold_amount: 0,
    sold_currency: null,
    bought_amount: 0,
    bought_currency: null,
    money_lines: NO_LINES,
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
      if (company) row.money_lines = ['pay'];
    } else {
      // Refund of an advance: money in, a minus in «Оплачено» without object.
      row.category_id = null;
      row.purpose_id = null;
      row.object_id = null;
      moneyIn(row, company, part.amount_kgs, part.amount, record.currency);
      row.paid_kgs = -part.amount_kgs;
      if (company) row.money_lines = ['refund'];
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
  row.to_amount = record.to_amount ?? null;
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
      row.money_lines = [`out:${row.category_id ?? 'none'}`];
    }
    if (!sameCurrency) {
      // An exchange between company wallets (plan §4.5): «Обмен: продано» / «куплено».
      row.sold_amount = amount;
      row.sold_currency = record.currency;
      row.bought_amount = toAmount;
      row.bought_currency = toCurrency;
      row.money_lines = ['sold', 'bought'];
    } else if (!feeApplies && amount !== toAmount) {
      // An imported uneven transfer has no fee (stage 3): «Разница переводов».
      row.diff_amount = toAmount - amount;
      row.money_lines = ['transfer_diff'];
    }
  } else if (fromSide === 'boss' && toSide === 'company') {
    // «Шеф дал»: what was received comes in; a fee is the boss's money, a cost all the same.
    setFee();
    row.nomove_kgs = feeKgs;
    row.in_kgs = sameCurrency ? splitKgs(kgs, toAmount, amount) : kgs;
    row.in_amount = toAmount;
    row.in_currency = toCurrency;
    row.money_lines = ['boss_in'];
  } else if (fromSide === 'company' && toSide === 'boss') {
    // «Вернули шефу»: everything sent goes out.
    setFee();
    row.out_kgs = kgs;
    row.out_amount = amount;
    row.out_currency = record.currency;
    row.money_lines = ['boss_out'];
  } else if (fromSide === 'company' && toSide === 'car') {
    row.out_kgs = kgs;
    row.out_amount = amount;
    row.out_currency = record.currency;
    row.money_lines = ['car_out'];
  } else if (fromSide === 'car' && (toSide === 'company' || toSide === 'boss')) {
    // Money for a car (SPEC §4.4 получено_kgs, разница_по_бартеру, §7.8): one rule with the
    // ledger's stored amount_kgs and the form's live line (js/car-math.js). Into «Шеф» the
    // money is the boss's (no company line, as «Шеф» everywhere); the difference stays a
    // cost of the car's object whatever the destination.
    const car = refs.walletById.get(record.wallet_id)?.car ?? null;
    const { received_kgs: received, difference_kgs: difference } = carMoveKgs(record, car, refs);
    if (toSide === 'company') {
      row.in_kgs = received;
      row.in_amount = toAmount;
      row.in_currency = toCurrency;
      row.money_lines = ['car_in'];
    } else {
      row.nomove_kgs = received;
    }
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

// A repay's interest and principal in the record currency (plan §4.5): interest when the
// record is in the loan currency, else its share of the amount by splitKgs (principal by
// debts.principalOf: a legacy row without settle in another currency is all interest);
// principal_amount = out_amount − interest_amount on a company wallet (outside it 0).
// «Деньги» lines: out:<Проценты по займам> for the interest, repay for the principal.
function repaySplit(record, refs, row, company, loanInterest) {
  const amount = record.amount ?? 0;
  const interest = Number.isSafeInteger(record.interest) ? record.interest : 0;
  const loanCurrency = record.settle_currency ?? refs.loanById.get(record.loan_id)?.currency ?? record.currency;
  if (loanCurrency === record.currency) row.interest_amount = interest;
  else row.interest_amount = interest === 0 ? 0 : splitKgs(amount, interest, principalOf(record) + interest);
  if (!company) return;
  row.principal_amount = (row.out_amount ?? 0) - row.interest_amount;
  const lines = [];
  if (row.interest_amount !== 0) lines.push(`out:${loanInterest?.id ?? 'none'}`);
  if (row.principal_amount !== 0) lines.push('repay');
  if (lines.length) row.money_lines = lines;
}

// SPEC §9.1, §9.3. One FlatRow per live record; a pay or a refund: one per part of
// allocatePayments (computed here when not given), key `${id}#${index}`.
// FlatRow = { key, record, record_id, number, date, kind_label, kind_key, wallet_id, to_wallet_id, currency,
//   to_currency, party_id, object_id, category_id, purpose_id, tag_ids, car_id, debt, amount, amount_kgs,
//   in_kgs, out_kgs, cost_kgs, paid_kgs, nomove_kgs, fee_kgs, interest_kgs (integers, 0 when none),
//   in_amount, in_currency, out_amount, out_currency (company money in its own currency, null when none),
//   part: null | { debt_id, settle, index, count },
//   stage 5 (plan §4.5): interest_amount, principal_amount, diff_amount, sold_amount, bought_amount (0 when
//   none), to_amount (a move's, else null), sold_currency, bought_currency (null when none),
//   money_lines: the «Деньги» line keys of the row (js/report-views.js; [] outside the company) }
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
  const loanCategory = refs.categoryByCode.in.get('loan') ?? null;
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
      // No money moves; the «Деньги» line «Начальные остатки» (its list and foot, an out
      // «Начальный остаток» — a minus — included).
      row.nomove_kgs = kgs;
      if (company) row.money_lines = ['openings'];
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
        repaySplit(record, refs, row, company, loanInterest);
      } else if (code === 'adjustment') {
        moneyOut(row, company, kgs, amount, record.currency);
        if (company) row.money_lines = ['adjust'];
      } else if (company) {
        moneyOut(row, true, kgs, amount, record.currency);
        row.cost_kgs = kgs;
        row.paid_kgs = kgs;
        row.money_lines = [`out:${row.category_id ?? 'none'}`];
      } else {
        // From «Шеф» or a car (or, malformed, without a wallet): a cost, paid, no money moved.
        row.cost_kgs = kgs;
        row.paid_kgs = kgs;
        row.nomove_kgs = kgs;
      }
    } else {
      moneyIn(row, company, kgs, amount, record.currency);
      if (company) {
        // The record's OWN category: a «Возврат от поставщика» row carries the category of
        // its «за что» in row.category_id, its line is still «Возврат от поставщика».
        const own = record.debt === 'borrow' ? loanCategory?.id ?? record.category_id : record.category_id;
        row.money_lines = code === 'adjustment' ? ['adjust'] : [`in:${own ?? 'none'}`];
      }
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
  to_currency: single('to_currency'),
  sold_currency: single('sold_currency'),
  bought_currency: single('bought_currency'),
  // The «Деньги» lines of the row (a repay can have two). Never sum one measure over all
  // its keys: each line has its own measure (lineMeasure).
  money_line: { multi: true, keys: (row) => row.money_lines ?? NO_LINES },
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
//   «за что» and is still found under «Возврат от поставщика»). Stage 5: loan — the record's loan_id; line —
//   a «Деньги» line key in row.money_lines (lineMeasure gives its value). Journal, /records, objects and Excel all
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
  if (given(f.notPurpose) && row.purpose_id === f.notPurpose) return false;
  if (given(f.car)) {
    if (f.car === 'none' ? row.car_id != null : row.car_id !== f.car && row.wallet_id !== f.car && row.to_wallet_id !== f.car) return false;
  }
  if (given(f.kind) && row.kind_key !== f.kind) return false;
  if (given(f.loan) && row.record?.loan_id !== f.loan) return false;
  if (given(f.line) && !(row.money_lines ?? NO_LINES).includes(f.line)) return false;
  if (f.debt && row.debt !== 'credit') return false;
  // «Приход» / «Расход» of the journal totals (SPEC §9.3): the rows that make them up.
  if (f.flow === 'in' && row.in_amount === null) return false;
  if (f.flow === 'out' && row.out_amount === null) return false;
  if (f.noObject && row.object_id != null) return false;
  if (f.noPurpose && (row.purpose_id != null || !NO_PURPOSE_KINDS.has(row.kind_key))) return false;
  return true;
}

// «Деньги» lines ------------------------------------------------------------------------
// The value of a line (js/report-views.js moneyView, the foot of a /records?line= list) is
// Σ sign × measure by the currency dimension over the rows with that key — one pivot per
// term (stage-5 plan §4.6). Signed: приход +, расход − (the line's effect on its currency).

const IN_LINE = Object.freeze([{ measure: 'in_amount', sign: 1, currency: 'in_currency' }]);
const OUT_WHOLE = Object.freeze([{ measure: 'out_amount', sign: -1, currency: 'out_currency' }]);
const LINE_TERMS = Object.freeze({
  refund: IN_LINE,
  boss_in: IN_LINE,
  car_in: IN_LINE,
  pay: OUT_WHOLE,
  boss_out: OUT_WHOLE,
  car_out: OUT_WHOLE,
  repay: Object.freeze([{ measure: 'principal_amount', sign: -1, currency: 'out_currency' }]),
  transfer_diff: Object.freeze([{ measure: 'diff_amount', sign: 1, currency: 'currency' }]),
  adjust: Object.freeze([
    { measure: 'in_amount', sign: 1, currency: 'in_currency' },
    { measure: 'out_amount', sign: -1, currency: 'out_currency' },
  ]),
  bought: Object.freeze([{ measure: 'bought_amount', sign: 1, currency: 'bought_currency' }]),
  sold: Object.freeze([{ measure: 'sold_amount', sign: -1, currency: 'sold_currency' }]),
});
// out:* — a repay row counts only its interest there (its principal is the line repay).
const OUT_LINE = Object.freeze([
  { measure: 'out_amount', sign: -1, currency: 'out_currency' },
  { measure: 'principal_amount', sign: 1, currency: 'out_currency' },
]);
const LINE_ID = /^(in|out):(none|[\w-]{1,64})$/;

// «Начальные остатки» (company-side «Начальный остаток» records, in and out): its value is
// not a sum of a measure — an opening sets the balance, so the line is walletFlows'
// `openings` (opening sum − the balance before it, plan §4.4 A2); see lineByCurrency.
const OPENINGS = 'openings';

// The fixed keys of flatten's money_lines (besides in:<category id> and out:<category id>).
export const MONEY_LINE_KEYS = Object.freeze([...Object.keys(LINE_TERMS), OPENINGS]);

// Is `key` a «Деньги» line key flatten can put on a row?
export function isMoneyLine(key) {
  return typeof key === 'string' && (Object.hasOwn(LINE_TERMS, key) || key === OPENINGS || LINE_ID.test(key));
}

// «Начальные остатки» by currency: Σ walletFlows openings of the wallet × currency keys of
// the opening rows matching `filter` (its from / to are the period). rows must be ALL the
// flat rows (the balance before an opening needs every record), not only the matched ones.
function openingsByCurrency(rows, filter) {
  const spec = typeof filter === 'function' ? null : { ...(filter ?? {}), line: OPENINGS };
  const test = spec ? (row) => matchRow(row, spec) : (row) => (row.money_lines ?? NO_LINES).includes(OPENINGS) && filter(row);
  const keys = new Set();
  const openingIds = new Set();
  const records = new Map();
  for (const row of rows) {
    records.set(row.record_id, row.record);
    if (!(row.money_lines ?? NO_LINES).includes(OPENINGS)) continue;
    if (row.category_id) openingIds.add(row.category_id); // every opening, for the balances before
    if (test(row)) keys.add(`${row.wallet_id}|${row.currency}`);
  }
  const result = new Map();
  if (keys.size === 0) return result;
  const flows = walletFlows([...records.values()], { from: spec?.from || null, to: spec?.to || null, openingIds });
  for (const [key, flow] of flows) {
    if (!keys.has(key) || !flow.openings) continue;
    const { currency } = splitKey(key);
    result.set(currency, (result.get(currency) ?? 0) + flow.openings);
  }
  for (const [currency, value] of result) if (value === 0) result.delete(currency);
  return result;
}

// The terms of a line: [{ measure, sign, currency /* dimension */ }]; null for an unknown key.
export function lineMeasure(key) {
  if (typeof key !== 'string') return null;
  if (Object.hasOwn(LINE_TERMS, key)) return LINE_TERMS[key];
  const match = key.match(LINE_ID);
  if (!match) return null;
  return match[1] === 'in' ? IN_LINE : OUT_LINE;
}

// The value of line `key` by currency over the rows matching `filter` (FilterSpec or a
// function; the line key itself is added). → Map currency → signed minor units (zeros out)
// «Начальные остатки» ('openings'): rows must be all the flat rows; see openingsByCurrency.
export function lineByCurrency(rows, key, filter = null) {
  if (key === OPENINGS) return openingsByCurrency(rows, filter);
  const terms = lineMeasure(key);
  const result = new Map();
  if (!terms) return result;
  const test = typeof filter === 'function'
    ? (row) => (row.money_lines ?? NO_LINES).includes(key) && filter(row)
    : { ...(filter ?? {}), line: key };
  for (const term of terms) {
    for (const [currency, value] of pivot(rows, { cols: term.currency, filter: test, measure: term.measure }).byCol) {
      if (currency === null) continue;
      result.set(currency, (result.get(currency) ?? 0) + term.sign * value);
    }
  }
  for (const [currency, value] of result) if (value === 0) result.delete(currency);
  return result;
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
