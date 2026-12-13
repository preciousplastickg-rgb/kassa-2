// «Мы должны», «Нам должны» and the card models of stage 5 (SPEC §6.1, §6.4, §7.4–§7.6;
// stage-5 plan §4.4). Pure: no database, no DOM, nothing stored (invariant 3). A `view` is
// the store view (js/store.js getView): { records, live, refs, balances, allocation?, rows? }.
// Engine only: keys and numbers; the words are the screens' (js/describe.js).
//
// The record-derived part (supplier states, loan states) is debtBase(); js/store.js memoizes
// it per (generation, today, loans stamp). The rows, their order, ≈ сом and the totals are
// assembled on every call (hundreds of rows): a new rate, a renamed party or changed loan
// terms show without a record change.
import { carStates } from './cars.js';
import { allocatePayments, splitKey, supplierState } from './debts.js';
import { loanState, loanStates } from './loans.js';
import { CURRENCIES, latestRate, toKgs, todayIso } from './money.js';
import { pivot } from './pivot.js';

const CURRENCY_ORDER = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const currencyRank = (code) => CURRENCY_ORDER.get(code) ?? CURRENCIES.length;
const byDate = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
const byText = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'ru');

// ≈ сом of an amount by the rate on `date` (latestRate); null without a rate.
function kgsOf(refs, amount, currency, date) {
  if (currency === 'KGS') return amount;
  const rate = latestRate(refs.rates, currency, date)?.rate ?? null;
  return rate === null ? null : toKgs(amount, rate);
}

// Σ kgs of rows; currencies without a rate → missing (CURRENCIES order).
function totalOf(rows) {
  let kgs = 0;
  const missing = [];
  for (const row of rows) {
    if (row.kgs === null) {
      if (!missing.includes(row.currency)) missing.push(row.currency);
    } else {
      kgs += row.kgs;
    }
  }
  missing.sort((a, b) => currencyRank(a) - currencyRank(b));
  return { kgs, missing };
}

// The balances of people (kind person) from a balance map (key → amount), split into
// «Шеф» and the rest; zero amounts and unknown wallets out. Cars never.
function personBalances(balanceMap, refs) {
  const boss = [];
  const people = [];
  for (const [key, balance] of balanceMap) {
    if (!balance) continue;
    const { wallet_id, currency } = splitKey(key);
    const wallet = refs.walletById.get(wallet_id);
    if (!wallet || wallet.kind !== 'person') continue;
    (wallet.boss ? boss : people).push({ wallet_id, currency, balance });
  }
  return { boss, people };
}

// The record-derived part of the overview: supplier states (with their open items and
// advances, overdue against `today`) and the state of every live loan (refs.loans) on
// today (asOf = until = today). → { today, suppliers: Map, loans: Map }
export function debtBase(view, { today = todayIso() } = {}) {
  const allocation = view.allocation ?? allocatePayments(view.live);
  return {
    today,
    suppliers: supplierState(view.live, allocation, { today }),
    loans: loanStates(view.live, view.refs.loans, { asOf: today, until: today }),
  };
}

// Rows of «Мы должны» and «Нам должны» from states (used by debtOverview on today and by
// report-views.debtsView on a period end). suppliers: Map of SupplierState; loans: iterable
// of LoanState; boss / people: [{ wallet_id, currency, balance }]; cars (stage 6): an ARRAY of
// cars.js CarState — a `transferred` car with balance > 0 is a contractor row; rateDate: ≈ сом by
// the rate on it; today: overdue of a loan («Отдать до» before it).
// → { weOwe: Row[], owedToUs: Row[], weOweTotal: { kgs, missing }, owedToUsTotal: { kgs, missing } }
// Row = { type, key, currency, amount, kgs, action, party_id?, loan_id?, wallet_id?, car_id?,
//         overdue?, due_date?, oldest?, principal?, interest_due?, interest_over?, since? }
// owedToUs: contractors for cars first (SPEC §6.1 block 4, plan Q4), then advances, loan
// overpayments, «Шеф должен». A car row: { type: 'car', key: 'car:<car_id>', car_id, party_id
// (the contractor), currency, amount (the car's balance), kgs, action: 'car-work', since (the
// first transfer's date) }, by since, then the contractor's name, then the car's name.
export function debtRows({ suppliers, loans, boss = [], people = [], cars = [], refs, rateDate, today = rateDate }) {
  const partyName = (id) => refs.partyById.get(id)?.name ?? null;
  const loanOf = (state) => refs.loanById.get(state.loan_id) ?? null;

  const supplierRows = [];
  const advanceRows = [];
  for (const state of suppliers.values()) {
    const base = { party_id: state.party_id, currency: state.currency };
    const pairKey = `${state.party_id ?? ''}|${state.currency}`;
    if (state.debt > 0) {
      supplierRows.push({
        type: 'supplier', key: `supplier:${pairKey}`, ...base, amount: state.debt, kgs: kgsOf(refs, state.debt, state.currency, rateDate),
        action: 'pay', overdue: state.overdue, due_date: state.next_due, oldest: state.oldest,
      });
    } else if (state.debt < 0) {
      advanceRows.push({
        type: 'advance', key: `advance:${pairKey}`, ...base, amount: -state.debt, kgs: kgsOf(refs, -state.debt, state.currency, rateDate),
        action: 'refund', oldest: state.advances[0]?.date ?? null,
      });
    }
  }
  supplierRows.sort((a, b) => Number(b.overdue) - Number(a.overdue)
    || (a.overdue ? byDate(a.due_date, b.due_date) : 0)
    || byDate(a.oldest, b.oldest)
    || byText(partyName(a.party_id), partyName(b.party_id))
    || currencyRank(a.currency) - currencyRank(b.currency));
  advanceRows.sort((a, b) => byDate(a.oldest, b.oldest) || byText(partyName(a.party_id), partyName(b.party_id))
    || currencyRank(a.currency) - currencyRank(b.currency));

  const loanRows = [];
  const overRows = [];
  for (const state of loans) {
    const loan = loanOf(state);
    const base = { loan_id: state.loan_id, party_id: state.party_id, currency: state.currency, principal: state.principal };
    const due = state.interest_due ?? 0;
    if (state.principal > 0 || due > 0) {
      const amount = Math.max(0, state.principal);
      const dueDate = loan?.due_date ?? state.due_date ?? null;
      loanRows.push({
        type: 'loan', key: `loan:${state.loan_id}`, ...base, amount, kgs: kgsOf(refs, amount + due, state.currency, rateDate), action: 'repay',
        interest_due: state.interest_due, due_date: dueDate, overdue: dueDate !== null && dueDate < today, start_date: state.start_date,
      });
    }
    if (state.principal < 0 || state.interest_over > 0) {
      overRows.push({
        type: 'loan-over', key: `loan-over:${state.loan_id}`, ...base, amount: state.overpaid,
        kgs: kgsOf(refs, state.overpaid + state.interest_over, state.currency, rateDate), action: null,
        interest_over: state.interest_over, start_date: state.start_date,
      });
    }
  }
  const byStart = (a, b) => byDate(a.start_date, b.start_date) || byText(partyName(a.party_id), partyName(b.party_id))
    || byText(a.loan_id, b.loan_id);
  loanRows.sort(byStart);
  overRows.sort(byStart);

  const walletOrder = (a, b) => {
    const wa = refs.walletById.get(a.wallet_id);
    const wb = refs.walletById.get(b.wallet_id);
    return (wa?.position ?? 0) - (wb?.position ?? 0) || byText(wa?.name, wb?.name) || byText(a.wallet_id, b.wallet_id)
      || currencyRank(a.currency) - currencyRank(b.currency);
  };
  const byCurrency = (a, b) => currencyRank(a.currency) - currencyRank(b.currency) || byText(a.wallet_id, b.wallet_id);
  const bossOwe = [];
  const bossOwed = [];
  for (const item of boss) {
    const row = { wallet_id: item.wallet_id, currency: item.currency };
    if (item.balance < 0) {
      bossOwe.push({
        type: 'boss', key: `boss:${item.wallet_id}|${item.currency}`, ...row, amount: -item.balance,
        kgs: kgsOf(refs, -item.balance, item.currency, rateDate), action: 'boss-return',
      });
    } else if (item.balance > 0) {
      bossOwed.push({
        type: 'boss', key: `boss:${item.wallet_id}|${item.currency}`, ...row, amount: item.balance,
        kgs: kgsOf(refs, item.balance, item.currency, rateDate), action: null,
      });
    }
  }
  bossOwe.sort(byCurrency);
  bossOwed.sort(byCurrency);
  const personRows = people.filter((item) => item.balance < 0).map((item) => ({
    type: 'person', key: `person:${item.wallet_id}|${item.currency}`, wallet_id: item.wallet_id, currency: item.currency,
    amount: -item.balance, kgs: kgsOf(refs, -item.balance, item.currency, rateDate), action: 'payback',
  }));
  personRows.sort(walletOrder);

  const carRows = [];
  for (const state of cars instanceof Map ? cars.values() : cars ?? []) {
    if (state?.status !== 'transferred' || !(state.balance > 0)) continue;
    carRows.push({
      type: 'car', key: `car:${state.car_id}`, car_id: state.car_id, party_id: state.contractor_id, currency: state.currency,
      amount: state.balance, kgs: kgsOf(refs, state.balance, state.currency, rateDate), action: 'car-work', since: state.transfer_date,
    });
  }
  const carName = (row) => refs.walletById.get(row.car_id)?.name ?? null;
  carRows.sort((a, b) => byDate(a.since, b.since) || byText(partyName(a.party_id), partyName(b.party_id))
    || byText(carName(a), carName(b)) || byText(a.car_id, b.car_id));

  const weOwe = [...supplierRows, ...loanRows, ...bossOwe, ...personRows];
  const owedToUs = [...carRows, ...advanceRows, ...overRows, ...bossOwed];
  return { weOwe, owedToUs, weOweTotal: totalOf(weOwe), owedToUsTotal: totalOf(owedToUs) };
}

// SPEC §6.1 blocks «Мы должны» / «Нам должны» (plan §4.4) on `today`. base: debtBase of
// the same view and today (js/store.js passes its memo; computed when null). The contractor
// rows come from view.cars (js/store.js getView cars: true; carStates computed when absent).
// → { suppliers: Map 'party|cur' → SupplierState, loans: Map loan_id → LoanState,
//     weOwe, owedToUs, weOweTotal: { kgs, missing }, owedToUsTotal: { kgs, missing } }
export function debtOverview(view, { today = todayIso(), base = null } = {}) {
  const core = base ?? debtBase(view, { today });
  const { boss, people } = personBalances(view.balances, view.refs);
  const cars = view.cars ?? carStates(view.live, view.refs, today);
  const rows = debtRows({
    suppliers: core.suppliers, loans: core.loans.values(), boss, people, cars: [...cars.values()], refs: view.refs, rateDate: today, today,
  });
  return { suppliers: core.suppliers, loans: core.loans, ...rows };
}

// Balances of one wallet (all currencies with a non-zero balance, CURRENCIES order; none →
// one line «0 сом», as the home «Деньги», SPEC §6.4) with ≈ сом on today.
function walletAmounts(view, wallet, today) {
  const amounts = [];
  for (const [key, balance] of view.balances) {
    if (!balance) continue;
    const { wallet_id, currency } = splitKey(key);
    if (wallet_id !== wallet.id) continue;
    amounts.push({ currency, balance, kgs: kgsOf(view.refs, balance, currency, today) });
  }
  amounts.sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency));
  // zero: the placeholder line; its number opens all the wallet's records, not a currency.
  if (!amounts.length) amounts.push({ currency: 'KGS', balance: 0, kgs: 0, zero: true });
  const total = totalOf(amounts);
  return { amounts, kgs: total.kgs, missing: total.missing };
}

const touches = (walletId) => (record) => record.wallet_id === walletId || record.to_wallet_id === walletId;

// Party card (контрагент): «Взяли» / «Оплатили» all time (≈ сом, pivot over view.rows:
// cost_kgs / paid_kgs of the party, invariant 9), the supplier pairs of the party
// (CURRENCIES order), its live loans (by date) and its live records. view needs rows.
// → { taken_kgs, paid_kgs, pairs: [SupplierState], loans: [LoanState], records }
export function partyCard(view, overview, partyId, { today = todayIso() } = {}) {
  const core = overview ?? debtBase(view, { today });
  const filter = { party: partyId };
  const pairs = [...core.suppliers.values()].filter((state) => state.party_id === partyId)
    .sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency));
  const loans = [...core.loans.values()].filter((state) => state.party_id === partyId)
    .sort((a, b) => byDate(a.start_date, b.start_date) || byText(a.loan_id, b.loan_id));
  return {
    taken_kgs: pivot(view.rows, { filter, measure: 'cost_kgs' }).total,
    paid_kgs: pivot(view.rows, { filter, measure: 'paid_kgs' }).total,
    pairs,
    loans,
    records: view.live.filter((record) => record.party_id === partyId),
  };
}

// Wallet card (money wallets and «Шеф»): balances by currency with ≈ сом on today (a
// «Шеф» minus is «Должны шефу», a plus «Шеф должен» — the screen's words), the live
// records of the wallet. null for an unknown wallet.
// → { kind, boss, amounts: [{ currency, balance, kgs }], kgs, missing, records }
export function walletCard(view, walletId, { today = todayIso() } = {}) {
  const wallet = view.refs.walletById.get(walletId);
  if (!wallet) return null;
  return {
    kind: wallet.kind,
    boss: Boolean(wallet.boss),
    ...walletAmounts(view, wallet, today),
    records: view.live.filter(touches(walletId)),
  };
}

const byCurrencyRows = (byCol) => [...byCol]
  .filter(([currency, amount]) => currency !== null && amount !== 0)
  .map(([currency, amount]) => ({ currency, amount }))
  .sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency));

// Person card: «На руках» by currency (a minus is «Потрачено своих»), «Выдано» — moves to
// the person from other company wallets (not «Шеф», not a car) by what the person
// received (to_amount by to_currency), «Потрачено» — what left the person's wallet other
// than moves and «Корректировка» (out_amount by out_currency); all time, pivot over
// view.rows (invariant 9). null for an unknown wallet. view needs rows.
// → { amounts, kgs, missing, given: [{ currency, amount }], spent: [{ currency, amount }], records }
export function personCard(view, walletId, { today = todayIso() } = {}) {
  const wallet = view.refs.walletById.get(walletId);
  if (!wallet) return null;
  const companySource = (id) => {
    const source = view.refs.walletById.get(id);
    return Boolean(id) && id !== walletId && (!source || (source.kind !== 'car' && !source.boss));
  };
  const given = pivot(view.rows, {
    cols: 'to_currency',
    measure: 'to_amount',
    filter: (row) => row.kind_key === 'move' && row.to_wallet_id === walletId && companySource(row.wallet_id),
  });
  const spent = pivot(view.rows, {
    cols: 'out_currency',
    measure: 'out_amount',
    filter: (row) => row.wallet_id === walletId && row.kind_key !== 'move' && row.out_amount !== null && !row.money_lines?.includes('adjust'),
  });
  return {
    ...walletAmounts(view, wallet, today),
    given: byCurrencyRows(given.byCol),
    spent: byCurrencyRows(spent.byCol),
    records: view.live.filter(touches(walletId)),
  };
}

// Loan card: the LoanState on today (overview's, else computed) + the loan row and its
// party. null for an unknown or soft-deleted loan (the screen shows «not found»).
// → LoanState & { loan, party }
export function loanCard(view, overview, loanId, { today = todayIso() } = {}) {
  const loan = view.refs.loanById.get(loanId);
  if (!loan || loan.deleted_at) return null;
  const state = overview?.loans?.get(loanId) ?? loanState(loan, view.live, { asOf: today, until: today });
  return { ...state, loan, party: view.refs.partyById.get(loan.party_id) ?? null };
}
