// «Отчёты»: the views «Деньги» and «Долги» of a period (SPEC §6.5, §9.1; stage-5 plan §4.6).
// Pure: no database, no DOM. A `view` is the store view with rows (js/store.js
// getView({ rows: true })): { records, live, refs, balances, allocation, rows }.
// Engine only — line keys and numbers; labels are js/describe.js moneyLineLabel(key, refs).
//
// «Деньги»: every value is the line's effect on its currency column (приход +, расход −).
// Line values are pivots over the period's flatten rows by their money_lines key with the
// line's measure (pivot.js lineMeasure); start, openings and end are walletFlows of the
// company-side wallets (the side flatten uses: not «Шеф», not a car; an unknown id is the
// company's). So per currency start + openings + Σ lines = end exactly (`check`).
import { carMoneyAll, carStates, heldTotal } from './cars.js';
import {
  allocatePayments, companyMoney, openingCategoryIds, splitKey, supplierState, walletFlows,
} from './debts.js';
import { partyLabel } from './describe.js';
import { loanStates } from './loans.js';
import { CURRENCIES, RATE_ONE, addDays, latestRate, rateOn, toKgs, todayIso } from './money.js';
import { debtRows } from './overview.js';
import { lineMeasure, matchRow, pivot } from './pivot.js';

const CURRENCY_ORDER = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const currencyRank = (code) => CURRENCY_ORDER.get(code) ?? CURRENCIES.length;
const byText = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'ru');
const byDate = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);

// The fixed lines in their order, with their sections; category lines go at the marks.
const IN_FIXED = ['refund', 'boss_in', 'car_in'];
const OUT_FIXED = ['boss_out', 'pay', 'repay', 'car_out', 'transfer_diff'];
const SECTION = {
  refund: 'in', boss_in: 'in', car_in: 'in',
  boss_out: 'out', pay: 'out', repay: 'out', car_out: 'out', transfer_diff: 'out',
  adjust: 'adjust', bought: 'exchange', sold: 'exchange',
};
const FLOW_SECTIONS = new Set(['in', 'out', 'adjust', 'exchange']);

// Whose money a wallet holds, as flatten's sideOf: «Шеф» and cars are outside.
function isCompanyWallet(refs, walletId) {
  const wallet = refs.walletById.get(walletId);
  return !wallet || (wallet.kind !== 'car' && !wallet.boss);
}

// The date «≈ сом» of a period uses: its last day, never after today (all time: today).
function rateDateOf(to, today) {
  return to === null || to > today ? today : to;
}

function ratesOn(refs, date) {
  const rates = new Map();
  for (const { code } of CURRENCIES) rates.set(code, code === 'KGS' ? RATE_ONE : rateOn(refs.rates, code, date)?.rate ?? null);
  return rates;
}

const addTo = (map, key, value) => {
  if (value) map.set(key, (map.get(key) ?? 0) + value);
};

function kgsOfValues(values, rates) {
  let kgs = 0;
  for (const [currency, value] of values) {
    const rate = rates.get(currency) ?? null;
    if (rate !== null) kgs += toKgs(value, rate);
  }
  return kgs;
}

// Category lines in the order of the directory (position, then name); unknown ids and
// «none» last.
function categoryOrder(refs, kind) {
  const ordered = refs.categories.filter((row) => row.kind === kind)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || byText(a.name, b.name));
  return new Map(ordered.map((row, index) => [`${kind}:${row.id}`, index]));
}

const walletSort = (refs) => (a, b) => {
  const wa = refs.walletById.get(a.wallet_id);
  const wb = refs.walletById.get(b.wallet_id);
  const rank = (wallet) => (wallet?.kind === 'person' ? 1 : 0);
  return rank(wa) - rank(wb) || (wa?.position ?? 0) - (wb?.position ?? 0) || byText(wa?.name, wb?.name)
    || byText(a.wallet_id, b.wallet_id) || currencyRank(a.currency) - currencyRank(b.currency);
};

// SPEC §6.5 «Деньги» of the period [from, to] (null = open end; all time: both null).
// → { currencies: [code], rates: Map code → rate|null, missing: [code],
//     lines: [{ key, section, values: Map code → minor (signed), kgs, filter }],
//     check, checks: Map code → boolean,
//     wallets: { start: [{ wallet_id, currency, amount }], end: [...] } }
// section: start | in | out | adjust | exchange | end | ref. filter: { line: key } for the
// lines of in, out, adjust and exchange and for `openings` (the /records?line= list);
// null for start, end, spent_own, company.
export function moneyView(view, { from = null, to = null, today = todayIso() } = {}) {
  const refs = view.refs;
  const rateDate = rateDateOf(to, today);
  const rates = ratesOn(refs, rateDate);
  const openingIds = openingCategoryIds(refs);
  const flows = walletFlows(view.live, { from, to, openingIds });

  const start = new Map();
  const openings = new Map();
  const end = new Map();
  const spentOwn = new Map();
  const wallets = { start: [], end: [] };
  const endMap = new Map();
  for (const [key, flow] of flows) {
    endMap.set(key, flow.end);
    const { wallet_id, currency } = splitKey(key);
    if (!isCompanyWallet(refs, wallet_id)) continue;
    addTo(start, currency, flow.start);
    addTo(openings, currency, flow.openings);
    addTo(end, currency, flow.end);
    if (flow.start) wallets.start.push({ wallet_id, currency, amount: flow.start });
    if (flow.end) wallets.end.push({ wallet_id, currency, amount: flow.end });
    const wallet = refs.walletById.get(wallet_id);
    if (wallet?.kind === 'person' && flow.end < 0) addTo(spentOwn, currency, -flow.end);
  }
  wallets.start.sort(walletSort(refs));
  wallets.end.sort(walletSort(refs));

  // The period's rows with a line, then one pivot per (measure, currency dimension).
  const rows = view.rows.filter((row) => row.money_lines?.length && (from === null || row.date >= from) && (to === null || row.date <= to));
  const keys = new Set();
  for (const row of rows) for (const key of row.money_lines) keys.add(key);
  const cells = new Map();
  const cellOf = (measure, currency) => {
    const id = `${measure}|${currency}`;
    if (!cells.has(id)) cells.set(id, pivot(rows, { rows: 'money_line', cols: currency, measure }).byRow);
    return cells.get(id);
  };
  const valuesOf = (key) => {
    const values = new Map();
    for (const term of lineMeasure(key) ?? []) {
      const cell = cellOf(term.measure, term.currency).get(key);
      if (!cell) continue;
      for (const [currency, value] of cell.byCol) if (currency !== null) addTo(values, currency, term.sign * value);
    }
    for (const [currency, value] of values) if (value === 0) values.delete(currency);
    return values;
  };

  const lines = [];
  const push = (key, section, values, filter) => {
    lines.push({ key, section, values, kgs: kgsOfValues(values, rates), filter });
  };
  const categoryLines = (kind) => {
    const order = categoryOrder(refs, kind);
    return [...keys].filter((key) => key.startsWith(`${kind}:`))
      .sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || byText(a, b));
  };
  push('start', 'start', start, null);
  // Its list: the company-side «Начальный остаток» records of the period, in and out
  // (a person's minus opening too, «Шеф» not); its foot is this number (pivot lineByCurrency).
  push('openings', 'start', openings, { line: 'openings' });
  for (const key of [...categoryLines('in'), ...IN_FIXED]) push(key, SECTION[key] ?? 'in', valuesOf(key), { line: key });
  for (const key of [...categoryLines('out'), ...OUT_FIXED]) push(key, SECTION[key] ?? 'out', valuesOf(key), { line: key });
  for (const key of ['adjust', 'bought', 'sold']) push(key, SECTION[key], valuesOf(key), { line: key });
  push('end', 'end', end, null);
  push('spent_own', 'ref', spentOwn, null);
  const money = companyMoney(endMap, refs, rateDate);
  lines.push({ key: 'company', section: 'ref', values: new Map(), kgs: money.total_kgs, filter: null, missing: money.missing });

  // Per currency: start + openings + Σ flow lines = end.
  const all = new Set();
  for (const line of lines) if (line.key !== 'company') for (const [currency, value] of line.values) if (value) all.add(currency);
  const checks = new Map();
  for (const currency of all) {
    let sum = (start.get(currency) ?? 0) + (openings.get(currency) ?? 0);
    for (const line of lines) if (FLOW_SECTIONS.has(line.section)) sum += line.values.get(currency) ?? 0;
    checks.set(currency, sum === (end.get(currency) ?? 0));
  }
  const currencies = [...all].sort((a, b) => currencyRank(a) - currencyRank(b));
  const missing = currencies.filter((code) => rates.get(code) === null);
  return {
    currencies, rates, missing, lines, check: [...checks.values()].every(Boolean), checks, wallets,
  };
}

const DEBT_KINDS = new Set(['credit', 'pay', 'refund']);
const pairCurrency = (record) => (record.debt === 'credit' ? record.currency : record.settle_currency ?? record.currency);
// Settled in the debt currency (debts.js settleOf): settle; an old row without it in the
// debt currency settles its amount.
function settleOf(record) {
  if (Number.isSafeInteger(record.settle)) return Math.max(0, record.settle);
  return pairCurrency(record) === record.currency ? Math.max(0, record.amount ?? 0) : 0;
}

// SPEC §6.5 «Долги» of the period [from, to]. Suppliers by pair party × currency
// (supplierDebts' pairs): start (records before `from`), taken (credits in the period),
// paid (pays − refunds in the period, settled amounts), end = start + taken − paid, open
// items on `to` (FIFO over records ≤ to). Loans (every live loan): principal on from − 1
// and on the end, received / returned / interest paid in the period, accrued =
// accrued(end) − accrued(from) for 'month' (else null), interest due / over on the end.
// «На конец» of a period that has not ended (to null or ≥ today) is «на сегодня» (decision
// D16): asOf = until = today. Boss and people: walletFlows start / end; people with a
// minus only. Rows with all numbers 0 are left out. ≈ сом by the rate on the period end.
// Stage 6: «Нам должны» has the contractor rows of cars (overview.debtRows type 'car') from
// cars.carStates over the records up to the period end, as every other row there.
// → { suppliers: [{ party_id, currency, start, taken, paid, end, end_kgs, overdue, next_due,
//       open: [{ debt_id, date, due_date, left, object_id, purpose_id, overdue }] }],
//     loans: [{ loan_id, party_id, currency, start, received, returned, end, accrued, interest_paid,
//       interest_due, interest_over }],
//     boss: [{ wallet_id, currency, start, end }], people: [{ wallet_id, currency, end }],
//     owedToUs: Row[] (overview.debtRows), totals: { weOweKgs, owedToUsKgs, missing } }
export function debtsView(view, { from = null, to = null, today = todayIso() } = {}) {
  const refs = view.refs;
  const live = view.live;
  const rateDate = rateDateOf(to, today);
  const partyName = (id) => refs.partyById.get(id)?.name ?? null;
  // ≈ сом of a row's own amount by the last rate on rateDate (SPEC §6.1: each row of «Долги»
  // has its ≈ сом); null without a rate.
  const kgsAt = (amount, currency) => {
    const rate = currency === 'KGS' ? RATE_ONE : rateOn(refs.rates, currency, rateDate)?.rate ?? null;
    return rate === null ? null : toKgs(amount, rate);
  };

  // Suppliers.
  const sums = new Map();
  let lastDate = null;
  const upTo = [];
  for (const record of live) {
    if (lastDate === null || record.date > lastDate) lastDate = record.date;
    if (to !== null && record.date > to) continue;
    upTo.push(record);
    if (!DEBT_KINDS.has(record.debt)) continue;
    const key = `${record.party_id ?? ''}|${pairCurrency(record)}`;
    let sum = sums.get(key);
    if (!sum) sums.set(key, (sum = { start: 0, taken: 0, paid: 0 }));
    const delta = record.debt === 'credit' ? (record.amount ?? 0) : record.debt === 'pay' ? -settleOf(record) : settleOf(record);
    if (from !== null && record.date < from) sum.start += delta;
    else if (record.debt === 'credit') sum.taken += delta;
    else sum.paid -= delta;
  }
  const whole = to === null || lastDate === null || to >= lastDate;
  const allocation = whole ? view.allocation ?? allocatePayments(live) : allocatePayments(upTo);
  const states = supplierState(whole ? live : upTo, allocation, { today: rateDate });
  const suppliers = [];
  for (const [key, sum] of sums) {
    const state = states.get(key);
    const end = sum.start + sum.taken - sum.paid;
    if (!sum.start && !sum.taken && !sum.paid && !end) continue;
    const rate = state.currency === 'KGS' ? RATE_ONE : rateOn(refs.rates, state.currency, rateDate)?.rate ?? null;
    suppliers.push({
      party_id: state.party_id, currency: state.currency, start: sum.start, taken: sum.taken, paid: sum.paid, end,
      end_kgs: rate === null ? null : toKgs(end, rate), overdue: state.overdue, next_due: state.next_due, open: state.open,
    });
  }
  // Overdue first, then by the name as shown (partyLabel: no legal form, no quotes — the
  // full name would put «ООО «Пример-…»» before every «Пример-…»); «Не указано» (no кто) last.
  const unnamed = (row) => Number(partyName(row.party_id) === null);
  const shown = (row) => (partyName(row.party_id) === null ? null : partyLabel(partyName(row.party_id)));
  suppliers.sort((a, b) => Number(b.overdue) - Number(a.overdue) || unnamed(a) - unnamed(b)
    || byText(shown(a), shown(b)) || currencyRank(a.currency) - currencyRank(b.currency));

  // Loans.
  const endsToday = to === null || to >= today;
  const endAt = endsToday ? { asOf: today, until: today } : { asOf: to, until: addDays(to, 1) };
  const endStates = loanStates(live, refs.loans, endAt);
  const startStates = from === null ? null : loanStates(live, refs.loans, { asOf: addDays(from, -1), until: from });
  const loans = [];
  for (const loan of refs.loans) {
    const e = endStates.get(loan.id);
    const s = startStates?.get(loan.id) ?? null;
    const row = {
      loan_id: loan.id,
      party_id: e.party_id,
      currency: e.currency,
      start: s?.principal ?? 0,
      received: e.received - (s?.received ?? 0),
      returned: e.returned - (s?.returned ?? 0),
      end: e.principal,
      // ≈ сом of what the row adds to «Мы должны»: principal and the interest due (as the
      // home row and debtRows), or the overpaid principal of a «переплата» row.
      end_kgs: kgsAt(e.principal < 0 ? e.principal : e.principal + (e.interest_due ?? 0), e.currency),
      // A «переплата» row with interest still due: that due is in «Мы должны» — its own ≈.
      due_kgs: e.principal < 0 && (e.interest_due ?? 0) > 0 ? kgsAt(e.interest_due, e.currency) : null,
      accrued: e.interest === 'month' ? e.accrued - (s?.accrued ?? 0) : null,
      interest_paid: e.interest_paid - (s?.interest_paid ?? 0),
      interest_due: e.interest_due,
      interest_over: e.interest_over,
      start_date: e.start_date,
    };
    if (!row.start && !row.received && !row.returned && !row.end && !row.accrued && !row.interest_paid && !row.interest_due
      && !row.interest_over) continue;
    loans.push(row);
  }
  loans.sort((a, b) => byDate(a.start_date, b.start_date) || byText(partyName(a.party_id), partyName(b.party_id))
    || byText(a.loan_id, b.loan_id));

  // «Шеф» and people.
  const flows = walletFlows(live, { from, to, openingIds: openingCategoryIds(refs) });
  const boss = [];
  const people = [];
  const bossEnd = [];
  const peopleEnd = [];
  for (const [key, flow] of flows) {
    const { wallet_id, currency } = splitKey(key);
    const wallet = refs.walletById.get(wallet_id);
    if (!wallet || wallet.kind !== 'person') continue;
    if (wallet.boss) {
      if (flow.start || flow.end) boss.push({ wallet_id, currency, start: flow.start, end: flow.end, end_kgs: kgsAt(flow.end, currency) });
      if (flow.end) bossEnd.push({ wallet_id, currency, balance: flow.end });
    } else {
      if (flow.end < 0) people.push({ wallet_id, currency, end: flow.end, end_kgs: kgsAt(flow.end, currency) });
      if (flow.end) peopleEnd.push({ wallet_id, currency, balance: flow.end });
    }
  }
  boss.sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency) || byText(a.wallet_id, b.wallet_id));
  people.sort((a, b) => {
    const wa = refs.walletById.get(a.wallet_id);
    const wb = refs.walletById.get(b.wallet_id);
    return (wa?.position ?? 0) - (wb?.position ?? 0) || byText(wa?.name, wb?.name) || byText(a.wallet_id, b.wallet_id)
      || currencyRank(a.currency) - currencyRank(b.currency);
  });

  const cars = carStates(whole ? live : upTo, refs, rateDate);
  const rows = debtRows({
    suppliers: states, loans: endStates.values(), boss: bossEnd, people: peopleEnd, cars: [...cars.values()], refs, rateDate,
    today: rateDate,
  });
  const missing = [...new Set([...rows.weOweTotal.missing, ...rows.owedToUsTotal.missing])]
    .sort((a, b) => currencyRank(a) - currencyRank(b));
  // Each total names its own currencies without a rate (as the home blocks do).
  const byRank = (list) => [...new Set(list)].sort((a, b) => currencyRank(a) - currencyRank(b));
  return {
    suppliers,
    loans: loans.map(({ start_date, ...row }) => row),
    boss,
    people,
    owedToUs: rows.owedToUs,
    totals: {
      weOweKgs: rows.weOweTotal.kgs, owedToUsKgs: rows.owedToUsTotal.kgs, missing,
      weOweMissing: byRank(rows.weOweTotal.missing), owedToUsMissing: byRank(rows.owedToUsTotal.missing),
    },
  };
}

// ---- Stage 6: «Отчёты → Машины» (plan §4.6) ------------------------------------------------

const SECTION_KEYS = ['held', 'transferred', 'done', 'none'];
const sectionOf = (status) => (status === 'closed' || status === 'sold' ? 'done' : status);
const byCarName = (a, b) => byText(a.name, b.name) || byText(a.car_id, b.car_id);
const laterFirst = (a, b) => byDate(b, a);

// SPEC §6.5 «Машины»: the registry on `today`. view needs rows and cars (js/store.js getView({ rows:
// true, cars: true, today })). sections, always all four in this order (an empty one has rows []):
// 'held' (days_held desc), 'transferred' (transfer_date asc), 'done' = closed + sold (the latest
// record date first), 'none' (by name); an archived car only when its balance ≠ 0 or it has records.
// Each row is the CarState with difference_kgs and costs_kgs (cars.carMoneyAll: pivot, all time).
// totals: held_kgs (cars.heldTotal: receipt rate, else the last rate), owed_kgs (the contractors:
// balance of transferred cars by the last rate on today), difference_kgs (pivot of «Разница по
// бартеру» over all rows — what recordsHref({ purpose }) lists), costs_kgs (pivot of every car's
// «Расходы на машину»), held_missing / owed_missing (currencies without a rate); missing = both.
// → { sections: [{ key, rows }], totals: { held_kgs, owed_kgs, difference_kgs, costs_kgs, held_missing,
//     owed_missing }, missing }
export function carsView(view, { today = todayIso() } = {}) {
  const refs = view.refs;
  const states = view.cars ?? carStates(view.live, refs, today);
  const money = carMoneyAll(view);
  const sections = new Map(SECTION_KEYS.map((key) => [key, []]));
  const shown = [];
  for (const state of states.values()) {
    if (state.archived && state.balance === 0 && state.record_count === 0) continue;
    const row = { ...state, ...(money.get(state.car_id) ?? { difference_kgs: 0, costs_kgs: 0 }) };
    shown.push(row);
    sections.get(sectionOf(state.status))?.push(row);
  }
  sections.get('held').sort((a, b) => (b.days_held ?? -1) - (a.days_held ?? -1) || byCarName(a, b));
  sections.get('transferred').sort((a, b) => byDate(a.transfer_date, b.transfer_date) || byCarName(a, b));
  sections.get('done').sort((a, b) => laterFirst(a.last_date, b.last_date) || byCarName(a, b));
  sections.get('none').sort(byCarName);

  const held = heldTotal(shown, refs, today);
  let owed = 0;
  const owedMissing = [];
  for (const row of sections.get('transferred')) {
    if (!(row.balance > 0)) continue;
    const rate = row.currency === 'KGS' ? RATE_ONE : latestRate(refs.rates, row.currency, today)?.rate ?? null;
    if (rate === null) {
      if (!owedMissing.includes(row.currency)) owedMissing.push(row.currency);
    } else {
      owed += toKgs(row.balance, rate);
    }
  }
  owedMissing.sort((a, b) => currencyRank(a) - currencyRank(b));

  const diffId = refs.purposeByCode.get('barter_difference')?.id ?? null;
  const carBarter = refs.categoryByCode.out.get('car_barter')?.id ?? null;
  const isCar = (id) => refs.walletById.get(id)?.kind === 'car';
  const ofCar = (row) => Boolean(row.car_id) || isCar(row.wallet_id) || isCar(row.to_wallet_id);
  const difference = diffId === null ? 0 : pivot(view.rows, { filter: { purpose: diffId }, measure: 'cost_kgs' }).total;
  const costs = carBarter === null ? 0 : pivot(view.rows, {
    filter: (row) => ofCar(row) && matchRow(row, { category: carBarter }) && (diffId === null || row.purpose_id !== diffId),
    measure: 'cost_kgs',
  }).total;
  return {
    sections: SECTION_KEYS.map((key) => ({ key, rows: sections.get(key) })),
    totals: {
      held_kgs: held.kgs, owed_kgs: owed, difference_kgs: difference, costs_kgs: costs, held_missing: held.missing, owed_missing: owedMissing,
    },
    missing: [...new Set([...held.missing, ...owedMissing])].sort((a, b) => currencyRank(a) - currencyRank(b)),
  };
}
