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
//
// Stage 6 (SPEC §6.2 «Этап 6», §7.7, §7.8; stage-6 plan §5.2): «Оплатить» a month of a
// regular payment (`template`) and the car presets — «Получили машину» (`car_in`),
// «Передать» (`car_give`), «Зачесть работы» (`car_work`), «Вернули деньгами» (`car_back`),
// «Продано» (`car_sell`), «Расход на машину» (`car_cost`). `view` then is getView({ debts:
// true, due: true, cars: true, today }) (view.paid, view.cars; computed here when absent).
import { isCarReceipt } from './car-math.js';
import { carStates } from './cars.js';
import { loanState } from './loans.js';
import { CURRENCIES, todayIso } from './money.js';
import { isMonth, nextDue, paidPeriods } from './recurring.js';

const CODES = new Set(CURRENCIES.map((row) => row.code));
const isLive = (record) => !record.deleted_at;
const pairCurrency = (record) => (record.debt === 'credit' ? record.currency : record.settle_currency ?? record.currency);
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name), 'ru');

// The draft types of `/new?draft=` and the toast of a null preset.
export const DRAFT_TYPES = Object.freeze([
  'pay', 'refund', 'repay', 'borrow', 'rest', 'payback', 'boss',
  'template', 'car_in', 'car_give', 'car_work', 'car_back', 'car_sell', 'car_cost',
]);
const NO_CAR = 'Машина не найдена';
export const DRAFT_EMPTY = Object.freeze({
  pay: 'Долга нет',
  refund: 'Нечего возвращать',
  repay: 'Займа нет',
  borrow: 'Займа нет',
  rest: 'Нечего возвращать',
  payback: 'Долга нет',
  boss: 'Долга нет',
  template: 'Уже оплачено',
  car_in: NO_CAR,
  car_give: NO_CAR,
  car_work: NO_CAR,
  car_back: NO_CAR,
  car_sell: NO_CAR,
  car_cost: NO_CAR,
});
// A template that is deleted or unknown (ledger.js says the same at save).
export const TEMPLATE_GONE = 'Регулярный платёж удалён';
// The form's kind of each draft type (the kind chip shown at once, before the numbers).
// A template's kind comes with the template (null: the form reads it from the template row).
export const DRAFT_KINDS = Object.freeze({
  pay: 'out',
  repay: 'out',
  refund: 'in',
  borrow: 'in',
  rest: 'move',
  boss: 'move',
  payback: 'give',
  template: null,
  car_in: 'in',
  car_give: 'out',
  car_work: 'out',
  car_cost: 'out',
  car_back: 'move',
  car_sell: 'move',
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

// Stage 6 ----------------------------------------------------------------------------

// A row of a directory that still exists, else null (a template's draft may point at rows
// deleted since it was made).
const known = (map, id) => (id && map?.get(id) ? id : null);

// A wallet a template may pay from: exists, not archived, not a car («Шеф» may: «Шеф дал»
// is a move from it).
function templateWallet(refs, id) {
  const wallet = id ? refs.walletById.get(id) : null;
  return Boolean(wallet) && !wallet.archived && wallet.kind !== 'car';
}

// The live, not deleted template of an id, or null.
function liveTemplate(refs, templateId) {
  const template = templateId ? refs.templateById?.get(templateId) ?? null : null;
  return template && !template.deleted_at ? template : null;
}

// «Оплатить» a month of a regular payment (SPEC §6.2 «Этап 6», §7.7): the template's draft,
// date today, template_id and period. The month: `period`, else the oldest month to pay
// (recurring.nextDue). A wallet that is missing, archived or a car (an imported template
// may have none) → the last expense wallet, else the first money wallet; ids gone from
// their directories → null, gone tags dropped. A fixed sum fills the amount; an
// approximate one (or none: 0 / null) leaves it empty, `usual_amount` keeps the sum for
// the hint «Обычно ≈ …». null: the template is deleted or unknown, the month is paid
// already, or nothing is left to pay.
export function templateDraft(view, { templateId, period = null, today = todayIso() } = {}) {
  const { refs } = view;
  const template = liveTemplate(refs, templateId);
  if (!template) return null;
  const paid = view.paid ?? paidPeriods(view.live);
  const month = isMonth(period) ? period : nextDue(template, view.live, today, { paid })?.period ?? null;
  if (!month || paid.get(template.id)?.has(month)) return null;
  const draft = template.draft ?? {};
  const kind = draft.kind === 'in' || draft.kind === 'move' ? draft.kind : 'out';
  const currency = CODES.has(draft.currency) ? draft.currency : 'KGS';
  const sum = Number.isSafeInteger(draft.amount) && draft.amount > 0 ? draft.amount : null;
  const fixed = template.amount_fixed !== false && sum !== null;
  const amount = fixed ? sum : null;
  const toCurrency = kind === 'move' && CODES.has(draft.to_currency) ? draft.to_currency : currency;
  const toWallet = kind === 'move' ? refs.walletById.get(draft.to_wallet_id) ?? null : null;
  return {
    ...base(today),
    kind,
    wallet_id: templateWallet(refs, draft.wallet_id) ? draft.wallet_id : expenseWallet(view),
    to_wallet_id: toWallet && toWallet.kind !== 'car' ? toWallet.id : null,
    currency,
    to_currency: kind === 'move' ? toCurrency : null,
    amount,
    to_amount: kind === 'move' && toCurrency === currency ? amount : null,
    category_id: kind === 'move' ? null : known(refs.categoryById, draft.category_id),
    party_id: kind === 'move' ? null : known(refs.partyById, draft.party_id),
    object_id: kind === 'move' ? null : known(refs.objectById, draft.object_id),
    purpose_id: kind === 'move' ? null : known(refs.purposeById, draft.purpose_id),
    car_id: kind === 'out' && refs.walletById.get(draft.car_id)?.kind === 'car' ? draft.car_id : null,
    tag_ids: (Array.isArray(draft.tag_ids) ? draft.tag_ids : []).filter((id) => refs.tagById.has(id)),
    note: typeof draft.note === 'string' ? draft.note : '',
    template_id: template.id,
    period: month,
    usual_amount: fixed ? null : sum,
  };
}

// A car wallet of the refs and its CarState (view.cars, else computed), or null.
function carOf(view, carId, today) {
  const car = carId ? view.refs.walletById.get(carId) ?? null : null;
  if (!car || car.kind !== 'car') return null;
  const state = view.cars?.get(car.id) ?? carStates(view.live, view.refs, today).get(car.id) ?? null;
  return { car, state };
}

const carBalance = (found) => {
  const balance = found.state?.balance ?? 0;
  return balance > 0 ? balance : null;
};

const isCarWallet = (refs, id) => refs.walletById.get(id)?.kind === 'car';

// The last move from a car into a money wallet («Вернули деньгами», «Продано»), entry order.
function lastCarMoney(view) {
  const { refs } = view;
  return latest(view.live, (row) => row.kind === 'move' && isCarWallet(refs, row.wallet_id) && isMoneyWallet(refs, row.to_wallet_id));
}

// «Получили машину» (car_in): an income «Машина по бартеру» into the car (its wallet and its
// car_id), «От кого» the card's buyer when it is still a кто, the amount («Оценка») to type,
// in the car's currency. Without a car (the registry's «+»): the «Машина» field empty, the
// currency of the last receipt (else сом). null: the car is unknown or not a car.
export function carInDraft(view, { carId = null, today = todayIso() } = {}) {
  const { refs } = view;
  const category = refs.categoryByCode?.in?.get('car_income') ?? null;
  if (!category) return null;
  let car = null;
  if (carId) {
    car = carOf(view, carId, today)?.car ?? null;
    if (!car) return null;
  }
  const lastReceipt = latest(view.live, (row) => isCarReceipt(row, refs));
  return {
    ...base(today),
    kind: 'in',
    wallet_id: car?.id ?? null,
    car_id: car?.id ?? null,
    currency: car?.currency ?? lastReceipt?.currency ?? 'KGS',
    amount: null,
    category_id: category.id,
    party_id: known(refs.partyById, car?.car?.buyer_id),
  };
}

// The out of «Передать» / «Зачесть работы»: from the car, in its currency, «Поставщики
// услуг» with «Строительные работы» when they are there, the object of the car.
function carOutPreset(view, found, today, { amount, partyId }) {
  const { refs } = view;
  const services = refs.categoryByCode?.out?.get('services') ?? null;
  const category = services && !services.archived ? services : null;
  const works = category ? refs.purposes.find((row) => row.category_id === category.id && row.name === 'Строительные работы' && !row.archived) : null;
  return {
    ...base(today),
    kind: 'out',
    wallet_id: found.car.id,
    currency: found.car.currency ?? 'KGS',
    amount,
    category_id: category?.id ?? null,
    party_id: known(refs.partyById, partyId),
    object_id: known(refs.objectById, found.car.car?.object_id),
    purpose_id: works?.id ?? null,
  };
}

// «Передать» (car_give): the whole balance of the car (empty when ≤ 0), «Кому» to choose.
export function carGiveDraft(view, { carId, today = todayIso() } = {}) {
  const found = carOf(view, carId, today);
  if (!found) return null;
  return carOutPreset(view, found, today, { amount: carBalance(found), partyId: null });
}

// «Зачесть работы» (car_work): the contractor of the car (its first transfer), the amount to type.
export function carWorkDraft(view, { carId, today = todayIso() } = {}) {
  const found = carOf(view, carId, today);
  if (!found) return null;
  return carOutPreset(view, found, today, { amount: null, partyId: found.state?.contractor_id ?? null });
}

// «Вернули деньгами» (car_back): a move of the whole balance from the car into the money
// wallet that last got money from a car (else the first money wallet), received as sent.
export function carBackDraft(view, { carId, today = todayIso() } = {}) {
  const found = carOf(view, carId, today);
  if (!found) return null;
  const currency = found.car.currency ?? 'KGS';
  const amount = carBalance(found);
  return {
    ...base(today),
    kind: 'move',
    wallet_id: found.car.id,
    to_wallet_id: lastCarMoney(view)?.to_wallet_id ?? firstMoneyWallet(view.refs),
    currency,
    to_currency: currency,
    amount,
    to_amount: amount,
  };
}

// «Продано» (car_sell): the whole balance from the car; «Получено» to type, in the currency
// and into the wallet of the last money from a car (a car is often sold for сом), else the
// car's currency and the first money wallet.
export function carSellDraft(view, { carId, today = todayIso() } = {}) {
  const found = carOf(view, carId, today);
  if (!found) return null;
  const currency = found.car.currency ?? 'KGS';
  const last = lastCarMoney(view);
  const toCurrency = CODES.has(last?.to_currency) ? last.to_currency : currency;
  return {
    ...base(today),
    kind: 'move',
    wallet_id: found.car.id,
    to_wallet_id: last?.to_wallet_id ?? firstMoneyWallet(view.refs),
    currency,
    to_currency: toCurrency,
    amount: carBalance(found),
    to_amount: null,
  };
}

// «Расход на машину» (car_cost, the car card's «+»): an expense «Авто для бартера» with the
// car and the car's object, from the last expense wallet, in сом, the amount to type.
export function carCostDraft(view, { carId, today = todayIso() } = {}) {
  const found = carOf(view, carId, today);
  const category = view.refs.categoryByCode?.out?.get('car_barter') ?? null;
  if (!found || !category) return null;
  return {
    ...base(today),
    kind: 'out',
    wallet_id: expenseWallet(view),
    currency: 'KGS',
    amount: null,
    category_id: category.id,
    object_id: known(view.refs.objectById, found.car.car?.object_id),
    car_id: found.car.id,
  };
}

// The toast of a null preset: a template that is gone says so, a paid month «Уже оплачено».
export function draftEmptyText(view, type, { templateId = null } = {}) {
  if (type === 'template' && !liveTemplate(view?.refs ?? { templateById: new Map() }, templateId)) return TEMPLATE_GONE;
  return DRAFT_EMPTY[type] ?? '';
}

// The preset of a `/new?draft=` type with its parameters (party, currency, loan, person;
// stage 6: car, template, period). → preset | null
export function draftPreset(view, type, {
  partyId = null, currency = null, loanId = null, personId = null, carId = null, templateId = null, period = null,
  today = todayIso(), date = today,
} = {}) {
  switch (type) {
    case 'pay': return payDraft(view, { partyId, currency, today, date });
    case 'refund': return refundDraft(view, { partyId, currency, today, date });
    case 'repay': return repayDraft(view, { loanId, today, date });
    case 'borrow': return borrowDraft(view, { loanId, today, date });
    case 'rest': return restDraft(view, { personId, currency, today });
    case 'payback': return paybackDraft(view, { personId, currency, today });
    case 'boss': return bossReturnDraft(view, { currency, today });
    case 'template': return templateDraft(view, { templateId, period, today });
    case 'car_in': return carInDraft(view, { carId, today });
    case 'car_give': return carGiveDraft(view, { carId, today });
    case 'car_work': return carWorkDraft(view, { carId, today });
    case 'car_back': return carBackDraft(view, { carId, today });
    case 'car_sell': return carSellDraft(view, { carId, today });
    case 'car_cost': return carCostDraft(view, { carId, today });
    default: return null;
  }
}
