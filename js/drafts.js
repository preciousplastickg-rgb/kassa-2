// Presets of the record form for the debt actions of stage 5 (SPEC §6.2 «Этап 5»,
// stage-5 plan §3.7): «Оплатить», «Возврат аванса», «Вернуть» (a loan), «Записать
// получение» (a loan), «Вернуть остаток», «Отдать», «Вернуть» шефу. Pure: no database, no
// DOM. `view` is the store view of getView({ debts: true, today }) — { records, live,
// refs, balances, debts }; every number comes from the engine (js/debts.js, js/loans.js,
// js/overview.js), nothing is stored (invariant 3).
//
// Each function returns a record-like preset — the fields js/form-chips.js formFromRecord
// reads (kind, debt, date, wallet_id, to_wallet_id, currency, to_currency, amount,
// to_amount, category_id, party_id, tag_ids, note) plus settle, settle_currency, interest
// and loan_id — or null when there is nothing to pay or return (the form then opens as a
// plain record of that kind with the toast of DRAFT_EMPTY). Wallets offered: not archived,
// not a car, not «Шеф» unless named (decision D8: the wallet of the last pay of this party
// / repay of this loan, else the last expense wallet, else the first money wallet).
import { loanState } from './loans.js';
import { CURRENCIES, todayIso } from './money.js';

const CODES = new Set(CURRENCIES.map((row) => row.code));
const isLive = (record) => !record.deleted_at;
const pairCurrency = (record) => (record.debt === 'credit' ? record.currency : record.settle_currency ?? record.currency);
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name), 'ru');

// The draft types of `/new?draft=` and the toast of a null preset.
export const DRAFT_TYPES = Object.freeze(['pay', 'refund', 'repay', 'borrow', 'rest', 'payback', 'boss']);
export const DRAFT_EMPTY = Object.freeze({
  pay: 'Долга нет',
  refund: 'Нечего возвращать',
  repay: 'Займа нет',
  borrow: 'Займа нет',
  rest: 'Нечего возвращать',
  payback: 'Долга нет',
  boss: 'Долга нет',
});
// The form's kind of each draft type (the kind chip shown at once, before the numbers).
export const DRAFT_KINDS = Object.freeze({
  pay: 'out', repay: 'out', refund: 'in', borrow: 'in', rest: 'move', boss: 'move', payback: 'give',
});

// A wallet the form may offer: exists, not archived, not a car; «Шеф» only when allowed.
function usable(refs, id, { boss = false } = {}) {
  const wallet = id ? refs.walletById.get(id) : null;
  return Boolean(wallet) && !wallet.archived && wallet.kind !== 'car' && (boss || !wallet.boss);
}

function isMoneyWallet(refs, id) {
  const wallet = id ? refs.walletById.get(id) : null;
  return Boolean(wallet) && wallet.kind === 'money' && !wallet.archived;
}

function firstMoneyWallet(refs) {
  return refs.wallets.filter((row) => row.kind === 'money' && !row.archived).sort(byPosition)[0]?.id ?? null;
}

// The live record of the highest number (the last entered) that passes `test`, or null.
// The records come in any order (the store gives them by number, tests may not).
function latest(records, test) {
  let found = null;
  for (const record of records) {
    if (!isLive(record) || !test(record)) continue;
    if (!found || (record.number ?? 0) > (found.number ?? 0)) found = record;
  }
  return found;
}

const isPlainExpense = (record) => record.kind === 'out' && !record.debt;
const isPlainIncome = (record) => record.kind === 'in' && !record.debt;

// The last expense wallet (a plain expense, not a credit), else the first money wallet.
function expenseWallet(view) {
  const { refs } = view;
  return latest(view.live, (row) => isPlainExpense(row) && usable(refs, row.wallet_id))?.wallet_id ?? firstMoneyWallet(refs);
}

function incomeWallet(view) {
  const { refs } = view;
  return latest(view.live, (row) => isPlainIncome(row) && usable(refs, row.wallet_id))?.wallet_id ?? firstMoneyWallet(refs);
}

// Pair debt party × currency at the end of `date` (minus = advance): the overview's on
// today, else from the records dated ≤ date.
function pairDebt(view, partyId, currency, date, today) {
  if (date >= today && view.debts?.suppliers) return view.debts.suppliers.get(`${partyId}|${currency}`)?.debt ?? 0;
  let sum = 0;
  for (const record of view.live) {
    if (!isLive(record) || record.date > date || record.party_id !== partyId) continue;
    if (record.debt !== 'credit' && record.debt !== 'pay' && record.debt !== 'refund') continue;
    if (pairCurrency(record) !== currency) continue;
    const settled = Number.isSafeInteger(record.settle) ? Math.max(0, record.settle)
      : (record.settle_currency ?? record.currency) === record.currency ? Math.max(0, record.amount ?? 0) : 0;
    sum += record.debt === 'credit' ? (record.amount ?? 0) : record.debt === 'pay' ? -settled : settled;
  }
  return sum;
}

const base = (date) => ({
  date, debt: null, category_id: null, object_id: null, purpose_id: null, car_id: null, qty: null, tag_ids: [], note: '',
  to_wallet_id: null, to_currency: null, to_amount: null, settle: null, settle_currency: null, interest: null, loan_id: null, due_date: null,
});

// Wallet and form currency of a pay or a refund (D8): the wallet of the party's last
// record of that debt in this pair — when it was in another currency, the form takes that
// currency and leaves the amount to type; else the party's last one of any pair; else
// (pay) the last expense wallet / (refund) the last pay wallet of the party or the last
// income wallet; else the first money wallet.
function settleWallet(view, debt, partyId, currency) {
  const { refs } = view;
  const ofParty = (row) => row.debt === debt && row.party_id === partyId && usable(refs, row.wallet_id);
  const pair = latest(view.live, (row) => ofParty(row) && pairCurrency(row) === currency);
  if (pair) return { wallet_id: pair.wallet_id, currency: pair.currency };
  // A wallet taken from a record keeps that record's own currency (plan §3.7: another
  // currency → amount null), so a $ advance never lands as $ in a сом-only wallet.
  const any = latest(view.live, ofParty);
  if (any) return { wallet_id: any.wallet_id, currency: any.currency };
  if (debt === 'refund') {
    const paid = latest(view.live, (row) => row.debt === 'pay' && row.party_id === partyId && usable(refs, row.wallet_id));
    return paid ? { wallet_id: paid.wallet_id, currency: paid.currency } : { wallet_id: incomeWallet(view), currency };
  }
  return { wallet_id: expenseWallet(view), currency };
}

function settlePreset(view, debt, { partyId, currency, today, date }) {
  const { refs } = view;
  if (!partyId || !refs.partyById.get(partyId) || !CODES.has(currency)) return null;
  const owed = pairDebt(view, partyId, currency, date, today);
  const left = debt === 'pay' ? owed : -owed;
  if (!(left > 0)) return null;
  const wallet = settleWallet(view, debt, partyId, currency);
  const same = wallet.currency === currency;
  return {
    ...base(date),
    kind: debt === 'pay' ? 'out' : 'in',
    debt,
    wallet_id: wallet.wallet_id,
    currency: wallet.currency,
    amount: same ? left : null,
    party_id: partyId,
    settle: left,
    settle_currency: currency,
  };
}

// «Оплатить» (out·pay): the whole debt D of the pair at the end of `date` (default today).
// null without a debt.
export function payDraft(view, { partyId, currency, today = todayIso(), date = today } = {}) {
  return settlePreset(view, 'pay', { partyId, currency, today, date });
}

// «Возврат аванса» (in·refund): the advance of the pair (−D). null without an advance.
export function refundDraft(view, { partyId, currency, today = todayIso(), date = today } = {}) {
  return settlePreset(view, 'refund', { partyId, currency, today, date });
}

// A live loan of the refs, or null (unknown or soft-deleted).
function liveLoan(refs, loanId) {
  const loan = loanId ? refs.loanById.get(loanId) : null;
  return loan && !loan.deleted_at ? loan : null;
}

// «Вернуть» a loan (out·repay): «в т. ч. проценты» = interest due on `date` (0 → empty),
// «Основной долг» empty, the amount = the interest (the form adds the principal typed).
// Wallet: the last repay of this loan, else the last expense wallet. null for a loan that
// is not live.
export function repayDraft(view, { loanId, today = todayIso(), date = today } = {}) {
  const { refs } = view;
  const loan = liveLoan(refs, loanId);
  if (!loan) return null;
  const state = date === today && view.debts?.loans?.get(loan.id) ? view.debts.loans.get(loan.id)
    : loanState(loan, view.live, { asOf: date, until: date });
  const due = state.interest_due ?? 0;
  const interest = due > 0 ? due : null;
  const last = latest(view.live, (row) => row.debt === 'repay' && row.loan_id === loan.id && usable(refs, row.wallet_id));
  return {
    ...base(date),
    kind: 'out',
    debt: 'repay',
    wallet_id: last?.wallet_id ?? expenseWallet(view),
    currency: loan.currency,
    amount: interest,
    party_id: loan.party_id ?? null,
    settle: null,
    settle_currency: loan.currency,
    interest,
    loan_id: loan.id,
  };
}

// «Записать получение» / «Получили по займу» (in·borrow) of a loan: its party and
// currency, the amount to type. Wallet: the last borrow of any loan, else the last income
// wallet. null for a loan that is not live.
export function borrowDraft(view, { loanId, today = todayIso(), date = today } = {}) {
  const { refs } = view;
  const loan = liveLoan(refs, loanId);
  if (!loan) return null;
  const last = latest(view.live, (row) => row.debt === 'borrow' && usable(refs, row.wallet_id));
  return {
    ...base(date),
    kind: 'in',
    debt: 'borrow',
    wallet_id: last?.wallet_id ?? incomeWallet(view),
    currency: loan.currency,
    amount: null,
    category_id: refs.categoryByCode?.in?.get('loan')?.id ?? null,
    party_id: loan.party_id ?? null,
    loan_id: loan.id,
  };
}

// A person (kind person, not «Шеф»), or null.
function personOf(refs, id) {
  const wallet = id ? refs.walletById.get(id) : null;
  return wallet && wallet.kind === 'person' && !wallet.boss ? wallet : null;
}

// The money wallet the person was last given from (entry order), else the first one.
function lastGiver(view, personId) {
  const { refs } = view;
  const give = latest(view.live, (row) => row.kind === 'move' && row.to_wallet_id === personId && isMoneyWallet(refs, row.wallet_id));
  return give?.wallet_id ?? firstMoneyWallet(refs);
}

const balanceOf = (view, walletId, currency) => view.balances?.get(`${walletId}|${currency}`) ?? 0;

const movePreset = (date, from, to, currency, amount) => ({
  ...base(date), kind: 'move', wallet_id: from, to_wallet_id: to, currency, to_currency: currency, amount, to_amount: amount,
});

// «Вернуть остаток» (a move from the person to the money wallet the person was last given
// from): everything on hand in that currency. null when nothing is on hand.
export function restDraft(view, { personId, currency, today = todayIso() } = {}) {
  if (!personOf(view.refs, personId) || !CODES.has(currency)) return null;
  const onHand = balanceOf(view, personId, currency);
  if (!(onHand > 0)) return null;
  return movePreset(today, personId, lastGiver(view, personId), currency, onHand);
}

// «Отдать» for «Потрачено своих» (the form's «Выдать»: a move to the person from the
// last-given wallet) of −on hand. null without a minus.
export function paybackDraft(view, { personId, currency, today = todayIso() } = {}) {
  if (!personOf(view.refs, personId) || !CODES.has(currency)) return null;
  const onHand = balanceOf(view, personId, currency);
  if (!(onHand < 0)) return null;
  return movePreset(today, lastGiver(view, personId), personId, currency, -onHand);
}

// «Вернуть» at «Должны шефу» (a move into «Шеф») of −balance of «Шеф» in that currency,
// from the wallet of the last «Вернули шефу», else the first money wallet. null without
// «Шеф» or without a debt to it.
export function bossReturnDraft(view, { currency, today = todayIso() } = {}) {
  const { refs } = view;
  const boss = refs.boss ?? refs.wallets.find((row) => row.boss) ?? null;
  if (!boss || !CODES.has(currency)) return null;
  const balance = balanceOf(view, boss.id, currency);
  if (!(balance < 0)) return null;
  const last = latest(view.live, (row) => row.kind === 'move' && row.to_wallet_id === boss.id && usable(refs, row.wallet_id));
  return movePreset(today, last?.wallet_id ?? firstMoneyWallet(refs), boss.id, currency, -balance);
}

// The preset of a `/new?draft=` type with its parameters (party, currency, loan, person).
// → preset | null
export function draftPreset(view, type, {
  partyId = null, currency = null, loanId = null, personId = null, today = todayIso(), date = today,
} = {}) {
  switch (type) {
    case 'pay': return payDraft(view, { partyId, currency, today, date });
    case 'refund': return refundDraft(view, { partyId, currency, today, date });
    case 'repay': return repayDraft(view, { loanId, today, date });
    case 'borrow': return borrowDraft(view, { loanId, today, date });
    case 'rest': return restDraft(view, { personId, currency, today });
    case 'payback': return paybackDraft(view, { personId, currency, today });
    case 'boss': return bossReturnDraft(view, { currency, today });
    default: return null;
  }
}
