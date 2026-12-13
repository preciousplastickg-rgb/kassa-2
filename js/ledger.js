// The only place that writes records and rates and checks them (SPEC §7.2, invariant 4).
// Every write runs in one db.transaction('rw', …) together with its audit_log row
// (invariant 5). Called inside an outer rw transaction whose scope covers the tables,
// Dexie runs these in the outer one, so startApp, addWallet and saveDraft stay atomic.
// Once the OUTERMOST transaction has committed, the writer tells js/changes.js which
// records changed (the store and the screens re-read them). Stage 6: records of cars
// (their receipt keeps the car card and the rate of the car's other records, §3.2 of the
// stage-6 plan) and the writes of templates (regular payments, §3.3).
import { Dexie, db, getSettings, insertRow, nowIso, updateRow, writeAudit } from './db.js';
import { carMoveKgs, carReceiptOf, isCarReceipt } from './car-math.js';
import { recordsChanged } from './changes.js';
import { balanceAt as balanceOnDate } from './debts.js';
import { canEditInForm, monthLabel, partyLabel } from './describe.js';
import { makeRefs } from './refs.js';
import { cleanName, findSimilar, LIMITS } from './names.js';
import { SETTING_RULES, isIsoDate } from './settings-rules.js';
import {
  CURRENCIES, RATE_ONE, computeAmountKgs, computeRates, currencyInfo, formatDate, formatMoney, formatRate, interestKgs, rateOn, toKgs, todayIso,
} from './money.js';

// Errors meant for the user: `message` is the Russian text to show.
export class LedgerError extends Error {
  constructor(message, { code = 'invalid', field = null, details = null } = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.field = field;
    this.details = details;
  }
}

// Scope of every record write: the record, its rate, the rows it points at (a car card the
// record's receipt keeps, the template a payment belongs to) and the log.
export const RECORD_TABLES = ['records', 'rates', 'wallets', 'categories', 'parties', 'objects', 'purposes', 'tags', 'loans', 'templates', 'audit_log'];
// Scope of a merge of directory rows (dict.mergeEntry → reassignRefs): templates point at
// rows too (a table named twice is not allowed in a Dexie scope).
export const MERGE_TABLES = [...new Set([...RECORD_TABLES, 'templates'])];
// Writers that refuse to act on replaced data (checkStarted reads settings).
export const STARTED_TABLES = [...RECORD_TABLES, 'settings'];

const CODES = new Set(CURRENCIES.map((currency) => currency.code));
const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;

// A real calendar day written as YYYY-MM-DD (settings-rules.js, shared with backup.js).
export { isIsoDate };

// Any past date or today, never a future one (SPEC §6.2, §7.2).
export function checkDate(date, today = todayIso(), field = 'date') {
  if (!isIsoDate(date)) throw new LedgerError('Неверная дата', { code: 'bad-date', field });
  if (date > today) throw new LedgerError('Дата позже сегодняшней', { code: 'future-date', field });
}

function checkCurrency(currency, field = 'currency') {
  if (!CODES.has(currency)) throw new LedgerError('Неизвестная валюта', { code: 'bad-currency', field });
}

const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

export function noRateMessage(currency, date) {
  return `Нет курса ${symbolOf(currency)} на ${formatDate(date)}`;
}

// Errors from IndexedDB into words (stage-3 plan 4.2). A LedgerError passes through.
export function toLedgerError(error) {
  if (error instanceof LedgerError) return error;
  const names = [error?.name, error?.inner?.name, error?.inner?.inner?.name];
  let message;
  if (names.includes('QuotaExceededError')) message = 'Не получилось сохранить: на телефоне не хватает места';
  else if (names.includes('AbortError')) message = 'Не получилось сохранить: запись прервалась — попробуйте ещё раз';
  else message = `Не получилось сохранить: ${error?.message || String(error)}`;
  return new LedgerError(message, { code: 'write-failed', details: { cause: error } });
}

// One writer: its transaction, errors in words (mapped after the transaction rejected, so
// a failed write always rolls back as a whole), then — only for the outermost
// transaction, after it committed — the changed record ids for js/changes.js. always
// (true or a test of the result): an empty list is announced too (a template write
// changes no record, yet «К оплате» and the lists re-render; the store marks nothing dirty).
async function write(tables, body, changedIds = () => [], { always = false } = {}) {
  let result;
  try {
    result = await db.transaction('rw', tables, body);
  } catch (error) {
    throw toLedgerError(error);
  }
  if (!Dexie.currentTransaction) {
    const ids = changedIds(result) ?? [];
    if (ids.length || (typeof always === 'function' ? always(result) : always)) recordsChanged(ids);
  }
  return result;
}

// Inside a rw transaction that includes `records`: max(number) + 1, 1 for an empty
// table. Deleted records keep their numbers, so a number is never reused.
export async function nextNumber() {
  const tx = Dexie.currentTransaction;
  if (!tx || tx.mode !== 'readwrite' || !tx.storeNames.includes('records')) {
    throw new Error('Номер записи выдаётся только в транзакции записи records');
  }
  const last = await db.records.orderBy('number').last();
  return (last?.number ?? 0) + 1;
}

// SPEC §4.2: every field of a record, absent ones empty.
function recordShape(fields) {
  return {
    number: null,
    date: null,
    kind: null,
    debt: null,
    wallet_id: null,
    currency: 'KGS',
    amount: null,
    rate: null,
    amount_kgs: null,
    to_wallet_id: null,
    to_currency: null,
    to_amount: null,
    to_rate: null,
    settle: null,
    settle_currency: null,
    interest: null,
    interest_kgs: null,
    loan_id: null,
    category_id: null,
    party_id: null,
    object_id: null,
    purpose_id: null,
    tag_ids: [],
    qty: null,
    note: '',
    car_id: null,
    due_date: null,
    template_id: null,
    period: null,
    deleted_at: null,
    delete_reason: null,
    import_ref: null,
    ...fields,
  };
}

// The plain income / expense writer of stage 2 («Начальный остаток» of addOpenings).
// Validates the date, currency, amount, wallet, category and rate, computes amount_kgs
// and the number, writes the row with its audit entry. Moves and debts go through
// saveRecord (the form's checks). Returns the row.
export async function insertRecord(fields, { today = todayIso() } = {}) {
  return write(RECORD_TABLES, async () => {
    const record = recordShape(fields);
    if (record.kind !== 'in' && record.kind !== 'out') {
      throw new LedgerError('Перевод записывается через форму', { code: 'invalid', field: 'kind' });
    }
    if (record.debt) throw new LedgerError('Долг записывается через форму', { code: 'invalid', field: 'debt' });
    checkDate(record.date, today);
    checkCurrency(record.currency);

    const category = record.category_id ? await db.categories.get(record.category_id) : null;
    if (!category) throw new LedgerError('Выберите категорию', { code: 'not-found', field: 'category' });
    if (category.kind !== record.kind) {
      throw new LedgerError('Категория не подходит к записи', { code: 'invalid', field: 'category' });
    }
    const zeroAllowed = category.code === 'opening';
    if (!Number.isSafeInteger(record.amount) || record.amount < 0 || (record.amount === 0 && !zeroAllowed)) {
      throw new LedgerError('Введите сумму', { code: 'bad-amount', field: 'amount' });
    }

    const wallet = record.wallet_id ? await db.wallets.get(record.wallet_id) : null;
    if (!wallet) throw new LedgerError('Выберите кошелёк', { code: 'not-found', field: 'wallet' });
    // A car takes only its «Корректировка» here (addAdjustments); openings never.
    if (wallet.kind === 'car' && category.code !== 'adjustment') {
      throw new LedgerError('Записи машины — через карточку машины', { code: 'invalid', field: 'wallet' });
    }

    let rate = RATE_ONE;
    if (record.currency !== 'KGS') {
      if (!isPositiveInteger(record.rate)) {
        throw new LedgerError(noRateMessage(record.currency, record.date), { code: 'no-rate', field: 'rate' });
      }
      rate = record.rate;
    }
    record.rate = rate;
    record.amount_kgs = safeAmountKgs({ currency: record.currency, amount: record.amount, rate });
    if (!Number.isSafeInteger(record.amount_kgs)) {
      throw new LedgerError('Слишком большая сумма', { code: 'bad-amount', field: 'amount' });
    }
    record.tag_ids = Array.isArray(record.tag_ids) ? record.tag_ids : [];
    record.note = String(record.note ?? '');
    record.number = await nextNumber();
    return insertRow('records', record);
  }, (record) => [record.id]);
}

// amount × rate beyond 2^53 tyiyn (a typo of extra zeros) is refused: a float there
// would break invariant 1 and every later backup (restore checks safe integers).
function safeAmountKgs(args) {
  try {
    return computeAmountKgs(args);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return null;
  }
}

// OpeningDraft = { currency, amount /* signed integer, minor units */, date, rate /* integer|null */, rateTyped /* bool */ }
// One «Начальный остаток» record per draft (SPEC §6.5). A typed rate is written to
// `rates` first. The record's rate: draft.rate when it is a positive integer (the rate
// the sheet showed), else the rate on the draft's date; none → 'no-rate'. A minus is
// an `out` record with |amount|, zero or plus an `in` record. Returns the records.
export async function addOpenings(walletId, drafts, { today = todayIso() } = {}) {
  return write(RECORD_TABLES, async () => {
    const wallet = await db.wallets.get(walletId);
    if (!wallet) throw new LedgerError('Кошелёк не найден', { code: 'not-found', field: 'wallet' });
    const openings = await db.categories.where('code').equals('opening').toArray();
    const records = [];
    for (const draft of drafts ?? []) {
      checkCurrency(draft.currency);
      checkDate(draft.date, today);
      if (!Number.isSafeInteger(draft.amount)) throw new LedgerError('Введите сумму', { code: 'bad-amount', field: 'amount' });
      let rate = RATE_ONE;
      if (draft.currency !== 'KGS') {
        if (draft.rateTyped && isPositiveInteger(draft.rate)) {
          await setRate({ currency: draft.currency, date: draft.date, rate: draft.rate }, { today });
        }
        rate = isPositiveInteger(draft.rate) ? draft.rate : (await rateOnDate(draft.currency, draft.date))?.rate;
        if (!isPositiveInteger(rate)) {
          throw new LedgerError(noRateMessage(draft.currency, draft.date), { code: 'no-rate', field: 'rate' });
        }
      }
      const kind = draft.amount < 0 ? 'out' : 'in';
      const category = openings.find((row) => row.kind === kind);
      if (!category) throw new LedgerError('Нет категории «Начальный остаток»', { code: 'not-found', field: 'category' });
      records.push(await insertRecord({
        kind,
        date: draft.date,
        wallet_id: walletId,
        currency: draft.currency,
        amount: Math.abs(draft.amount),
        rate,
        category_id: category.id,
      }, { today }));
    }
    return records;
  }, (records) => records.map((record) => record.id));
}

// The rate row of a currency on a date from the database (SPEC §4.1).
export async function rateOnDate(currency, date) {
  if (currency === 'KGS') return rateOn([], currency, date);
  const rows = await db.rates.where('[currency+date]').between([currency, Dexie.minKey], [currency, date], true, true).toArray();
  return rateOn(rows, currency, date);
}

// An «Отменить» from before the database was erased or replaced (a toast that stayed on
// screen): the app is not started any more, so nothing is written (the first launch
// needs empty tables). Called inside a transaction whose scope has `settings`.
export async function checkStarted() {
  const settings = await getSettings();
  if (settings?.started !== true) throw new LedgerError('Данные уже заменены — отменять нечего', { code: 'stale' });
}

// Checks of a record (SPEC §7.2, stage-3 plan 4.2) -----------------------------------

const SERVICE_OUT = new Set(['opening', 'adjustment', 'loan_interest']);
// «Заём» is set by a borrow only (stage 5). «Машина по бартеру» (car_income) is not here
// since stage 6: it is the category of «Получили машину», allowed on a car wallet only
// (checkRecord); the form never offers it as a chip (dict.js FORM_SERVICE_CATEGORIES).
const SERVICE_IN = new Set(['opening', 'adjustment', 'loan']);
const KINDS = new Set(['in', 'out', 'move']);
// kind · debt pairs a record can have (SPEC §4.2): plain, «В долг», «Оплата долга»,
// «Возврат займа» (out); plain, «Возврат аванса», «Заём» (in); a move has no debt.
const DEBTS_OF_KIND = {
  out: new Set([null, 'credit', 'pay', 'repay']),
  in: new Set([null, 'refund', 'borrow']),
  move: new Set([null]),
};

const MESSAGES = {
  notFound: 'Не найдено',
  deleted: 'Запись удалена — сначала верните её',
  notEditable: 'Эту запись форма пока не меняет',
  undoStale: 'Запись уже изменена — отменять нечего',
  loanDeleted: 'Заём удалён',
  loanUsed: 'У займа есть записи — удалить нельзя',
  // Stage 6: cars (plan §3.1) and templates (§3.3).
  carDebt: 'С машиной — только «Получили», «Передать», «Зачесть работы», «Вернули деньгами» и «Продано»',
  carIn: 'Машина принимает только «Получили машину»',
  carGive: 'Выберите, кому передали',
  receiptPurpose: 'У «Получили машину» нет «за что»',
  templateMonth: 'Неверный месяц регулярного',
  templateDeleted: 'Регулярный платёж удалён',
};

// Text of the refusal of a car record in another currency (SPEC §7.2 «Машины при записи»).
export function carCurrencyText(carName, currency) {
  return `Записи «${carName}» — в ${currency}: сначала измените их`;
}

// A month 'YYYY-MM' (template periods, start and end months).
export const isMonth = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

const hasName = (entry) => Boolean(cleanName(entry?.name));

// A wallet name read as plural («Наличные») takes «уйдут», others «уйдёт»: «Наличные
// уйдут в минус», «Оптима уйдёт в минус» (the form's warning and the delete toasts).
export function walletVerb(name) {
  return /(ые|ие)$/i.test(cleanName(name)) ? 'уйдут' : 'уйдёт';
}
const goes = walletVerb;

// Whether a record (or draft) is an exchange that writes a rate row (SPEC §4.3): a move
// between currencies with no car on either side.
function isExchangeMove(record, walletById) {
  if (record.kind !== 'move' || !record.to_currency || record.to_currency === record.currency) return false;
  return walletById.get(record.wallet_id)?.kind !== 'car' && walletById.get(record.to_wallet_id)?.kind !== 'car';
}

// The rate row an exchange writes: with сом on one side the foreign currency and its
// rate from the two amounts; without сом the currency received and to_rate (example B).
function exchangeRateFields(record) {
  if (record.currency === 'KGS') return { currency: record.to_currency, date: record.date, rate: record.to_rate };
  if (record.to_currency === 'KGS') return { currency: record.currency, date: record.date, rate: record.rate };
  return { currency: record.to_currency, date: record.date, rate: record.to_rate };
}

// Pure (no DB). The checks of SPEC §7.2 for a draft, the same in the form (live) and in
// saveRecord / updateRecord. ctx: { today, refs, balanceAt?, debtAt?, excludeId?, before?,
// carRecords?, templatePaid? }; balanceAt (walletId, currency, date, { excludeId }) →
// integer | null, the balance at the END of the date; debtAt (kind, id, currency, date,
// { excludeId }) → integer | null, the pair debt ('supplier', party_id, settle_currency)
// or the loan principal ('loan', loan_id, currency ignored) at the END of the date
// (stage-5 plan §3.1). Without them no minus / advance / overpay warnings (tests, import).
// before: the stored record of an edit (an imported one, import_ref, keeps the import's
// exemptions). Stage 6 (plan §3.1): carRecords(carId) → the live records whose wallet_id
// or to_wallet_id is the car (any order) — the second receipt, the car's currency and,
// without balanceAt, the car's minus; templatePaid(templateId, period, { excludeId }) →
// the number of another live record paying that month, or null. Without them those
// checks are skipped (saveRecord / updateRecord always build them from the database).
// Names still pending in draft.new_names count as chosen (saveDraft creates them before
// the record).
// → { errors, warnings, fields, loan } — fields: what to write, null while there are
// errors; loan: the checked fields of draft.new_loan (a borrow that opens a loan; written
// by saveRecord in the record's transaction), else null.
export function checkRecord(draft, ctx = {}) {
  const {
    today = todayIso(), refs = makeRefs(), balanceAt = null, debtAt = null, carRecords = null, templatePaid = null,
  } = ctx;
  const excludeId = ctx.excludeId ?? draft?.id ?? null;
  const before = ctx.before ?? null;
  // An edit of a record of the 1.7.x import: drafts never carry import_ref.
  const imported = Boolean(before?.import_ref);
  const errors = [];
  const warnings = [];
  const fail = (code, field, message) => {
    if (field && errors.some((error) => error.field === field)) return;
    errors.push({ code, field, message });
  };
  // extra: { lead, amount } where the amount must stay readable on one cut line (the form
  // with its keypad open shows the lead cut and the amount whole).
  const warn = (code, field, message, extra = null) => warnings.push({ code, field, message, ...extra });
  let fields = null;
  let newLoan = null;
  const result = () => ({ errors, warnings, fields: errors.length ? null : fields, loan: errors.length ? null : newLoan });

  const kind = draft?.kind;
  if (!KINDS.has(kind)) {
    fail('invalid', 'kind', 'Неизвестный вид записи');
    return result();
  }
  const debt = draft.debt || null; // the form's «Оплачено» may come as false
  if (!DEBTS_OF_KIND[kind].has(debt)) fail('invalid', 'debt', 'Неизвестный вид долга');
  const credit = kind === 'out' && debt === 'credit';
  const pay = kind === 'out' && debt === 'pay';
  const repay = kind === 'out' && debt === 'repay';
  const refund = kind === 'in' && debt === 'refund';
  const borrow = kind === 'in' && debt === 'borrow';
  // Pay, refund, borrow and repay: category, object, «за что», car and qty are the app's
  // (stage-5 plan §3.1) — the draft's ones are ignored, never refused.
  const debtMode = pay || refund || borrow || repay;
  const pending = draft.new_names ?? {};

  const date = draft.date;
  const dateOk = isIsoDate(date);
  if (!dateOk) fail('bad-date', 'date', 'Неверная дата');
  else if (date > today) fail('future-date', 'date', 'Дата позже сегодняшней');

  const currency = draft.currency ?? 'KGS';
  const currencyOk = CODES.has(currency);
  if (!currencyOk) fail('bad-currency', 'currency', 'Неизвестная валюта');
  const amount = draft.amount;
  const amountOk = isPositiveInteger(amount);
  if (!amountOk) fail('bad-amount', 'amount', 'Введите сумму');

  const note = String(draft.note ?? '').trim();
  if (note.length > LIMITS.note) fail('long-note', 'note', `Заметка — не длиннее ${LIMITS.note} знаков`);
  let qty = debtMode ? null : draft.qty ?? null;
  if (qty === 0) qty = null;
  if (qty !== null && !isPositiveInteger(qty)) fail('invalid', 'qty', 'Неверное количество');
  const tagIds = [...new Set(Array.isArray(draft.tag_ids) ? draft.tag_ids : [])];
  if (tagIds.some((id) => !refs.tagById.has(id))) fail('not-found', 'tags', MESSAGES.notFound);

  // Wallets.
  const walletOf = (id) => (id ? refs.walletById.get(id) ?? null : null);
  const walletId = credit ? null : draft.wallet_id ?? null;
  const wallet = walletOf(walletId);
  const draftCategory = draft.category_id ? refs.categoryById.get(draft.category_id) ?? null : null;
  // «Получили машину» (stage 6): an income «Машина по бартеру» whose wallet is the car.
  const carIncome = kind === 'in' && !debt && draftCategory?.kind === 'in' && draftCategory.code === 'car_income';
  if (!credit) {
    if (!walletId) fail('need-wallet', 'wallet', kind === 'move' ? 'Выберите, откуда' : carIncome ? 'Выберите машину' : 'Выберите кошелёк');
    else if (!wallet) fail('not-found', 'wallet', MESSAGES.notFound);
  }
  // Records ON a car wallet (stage-6 plan §3.1): no debts, no income but its receipt,
  // nothing moved into a car — except what the import brought.
  const carWallet = wallet?.kind === 'car' ? wallet : null;
  if (carWallet && !imported) {
    if (debt) fail('car-debt', 'wallet', MESSAGES.carDebt);
    else if (kind === 'in' && !carIncome) fail('car-in', 'wallet', MESSAGES.carIn);
  }
  // An out or a move from a car: its rate is the car's receipt rate (SPEC §4.3).
  const carOut = Boolean(carWallet) && !debt && (kind === 'out' || kind === 'move');
  let toWalletId = null;
  let toWallet = null;
  let toCurrency = null;
  let toAmount = null;
  if (kind === 'move') {
    toWalletId = draft.to_wallet_id ?? null;
    toWallet = walletOf(toWalletId);
    toCurrency = draft.to_currency ?? currency;
    toAmount = draft.to_amount ?? (toCurrency === currency ? amount : null);
    if (!toWalletId && !hasName(pending.person)) fail('need-to-wallet', 'to_wallet', 'Выберите, куда');
    else if (toWalletId && !toWallet) fail('not-found', 'to_wallet', MESSAGES.notFound);
    else if (toWallet?.kind === 'car' && !imported) fail('car-in', 'to_wallet', MESSAGES.carIn);
    if (!CODES.has(toCurrency)) fail('bad-currency', 'to_currency', 'Неизвестная валюта');
    if (walletId && walletId === toWalletId && toCurrency === currency) fail('same-wallet', 'to_wallet', 'Откуда и куда совпадают');
    if (!isPositiveInteger(toAmount)) fail('bad-to-amount', 'to_amount', 'Введите, сколько получено');
  }

  // The loan of a borrow or a repay: an existing live one (loan_id), or a new one opened
  // by this borrow (draft.new_loan: party, currency and date of the record). The loan
  // decides the record's кто.
  let loan = null;
  let loanId = null;
  const opensLoan = borrow && Boolean(draft.new_loan);
  if ((borrow || repay) && !opensLoan) {
    loanId = draft.loan_id ?? null;
    const row = loanId ? refs.loanById?.get(loanId) ?? null : null;
    if (!loanId) fail('need-loan', 'loan', 'Выберите заём');
    else if (!row || row.deleted_at) fail('not-found', 'loan', MESSAGES.notFound);
    else loan = row;
  }

  // Category, кто, object or car, «за что».
  let categoryId = null;
  let partyId = loan ? loan.party_id ?? null : draft.party_id ?? null;
  let objectId = null;
  let purposeId = null;
  let carId = null;
  if (partyId && !refs.partyById.has(partyId)) fail('not-found', 'party', MESSAGES.notFound);
  const partyChosen = Boolean(partyId) || hasName(pending.party);
  // «Передать» / «Зачесть работы»: an out from a car goes to a contractor (a legacy
  // «Разница по бартеру» out without a кто stays editable).
  if (carOut && kind === 'out' && !imported && !partyChosen) fail('need-party', 'party', MESSAGES.carGive);
  if ((kind === 'out' || kind === 'in') && !debtMode) {
    categoryId = draft.category_id ?? null;
    const category = categoryId ? refs.categoryById.get(categoryId) ?? null : null;
    if (!categoryId) fail('need-category', 'category', 'Выберите категорию');
    else if (!category) fail('not-found', 'category', MESSAGES.notFound);
    else if (category.kind !== kind) fail('wrong-category', 'category', 'Категория не подходит к записи');
    else if ((kind === 'out' ? SERVICE_OUT : SERVICE_IN).has(category.code)) {
      fail('service-category', 'category', 'Эту категорию приложение ставит само');
    } else if (carIncome && wallet && !carWallet) {
      // «Машина по бартеру» outside a car: the app sets it with «Получили машину» only.
      fail('service-category', 'category', 'Эту категорию приложение ставит само');
    }

    if ((category?.party_required || credit) && !partyChosen) {
      const message = credit ? 'Выберите, у кого в долг' : kind === 'out' ? 'Выберите, кому' : 'Выберите, от кого';
      fail('need-party', 'party', message);
    }

    objectId = draft.object_id ?? null;
    if (category?.car_field) {
      // On a car wallet the car is the wallet itself (flatten files a row under car_id
      // first): missing → the wallet, another car → refused.
      carId = draft.car_id ?? (carWallet ? walletId : null);
      const car = walletOf(carId);
      if (!carId) fail('need-car', 'object', 'Выберите машину');
      else if (car?.kind !== 'car') fail('not-found', 'object', MESSAGES.notFound);
      else if (carWallet && carId !== walletId) fail('not-found', 'object', MESSAGES.notFound);
      objectId = car?.car?.object_id ?? null;
    } else if (category?.object_rule === 'hidden') {
      objectId = null;
    } else if (objectId && !refs.objectById.has(objectId)) {
      fail('not-found', 'object', MESSAGES.notFound);
    } else if (category?.object_rule === 'required' && !objectId) {
      fail('need-object', 'object', 'Выберите объект');
    }

    // A supplier refund takes «за что» of any expense category (SPEC §5).
    const anyExpense = kind === 'in' && category?.code === 'supplier_refund';
    const fits = (purposeCategoryId) => (anyExpense
      ? refs.categoryById.get(purposeCategoryId)?.kind === 'out'
      : purposeCategoryId === category?.id);
    purposeId = draft.purpose_id ?? null;
    if (purposeId) {
      const purpose = refs.purposeById.get(purposeId);
      if (!purpose) fail('not-found', 'purpose', MESSAGES.notFound);
      else if (category && !fits(purpose.category_id)) fail('wrong-purpose', 'purpose', 'Это «за что» из другой категории');
      // The receipt has no «за что»; an imported «Доход при продаже» keeps its own.
      else if (carIncome && carWallet && !imported) fail('wrong-purpose', 'purpose', MESSAGES.receiptPurpose);
    } else if (hasName(pending.purpose) && category && !fits(pending.purpose.category_id)) {
      fail('wrong-purpose', 'purpose', 'Это «за что» из другой категории');
    }
  }

  // Cars (stage-6 plan §3.1): one receipt per car; the records on a car wallet share its
  // currency once it has other records.
  if (carWallet && carRecords) {
    const others = carRecords(carWallet.id).filter((row) => !row.deleted_at && row.id !== excludeId);
    if (carIncome && !purposeId && !imported) {
      const receipt = carReceiptOf(others, carWallet.id, refs);
      if (receipt) fail('car-received', 'wallet', `У «${carWallet.name}» уже есть «Получили» (№ ${receipt.number}) — измените её`);
    }
    const keptCurrency = imported && before.currency === currency;
    if (currencyOk && !keptCurrency && others.length && currency !== carWallet.currency) {
      fail('car-currency', 'currency', carCurrencyText(carWallet.name, carWallet.currency));
    }
  }

  // The month a payment of a template is for (SPEC §7.7): both or none.
  const templateId = draft.template_id ?? null;
  const period = draft.period ?? null;
  if ((templateId === null) !== (period === null) || (period !== null && !isMonth(period))
    || (templateId !== null && (typeof templateId !== 'string' || !templateId))) {
    fail('template', 'template', MESSAGES.templateMonth);
  } else if (templateId && templatePaid) {
    const paid = templatePaid(templateId, period, { excludeId });
    if (paid !== null && paid !== undefined) warn('template-paid', 'template', `За ${monthLabel(period)} уже есть оплата № ${paid}`);
  }

  // Debts and loans (SPEC §4.2, §7.2; stage-5 plan §3.1).
  let settle = null;
  let settleCurrency = null;
  let interest = null;
  let dueDate = null;
  if (credit) {
    // «Отдать до» may be any day, the future too; no order check against the date.
    dueDate = draft.due_date ?? null;
    if (dueDate !== null && !isIsoDate(dueDate)) fail('bad-due', 'due_date', 'Неверная дата');
  }
  if (pay || refund) {
    if (!partyChosen) fail('need-party', 'party', pay ? 'Выберите, кому' : 'Выберите, от кого');
    settleCurrency = draft.settle_currency ?? currency;
    const settleCurrencyOk = CODES.has(settleCurrency);
    if (!settleCurrencyOk) fail('bad-currency', 'settle_currency', 'Неизвестная валюта');
    const given = draft.settle !== null && draft.settle !== undefined;
    settle = given ? draft.settle : settleCurrency === currency ? amount : null;
    if (given && !Number.isSafeInteger(settle)) fail('bad-amount', 'settle', 'Введите сумму');
    else if (settleCurrencyOk && currencyOk) {
      if (settleCurrency === currency) {
        if (amountOk && settle !== amount) fail('settle-mismatch', 'settle', 'Погашено должно быть равно сумме');
      } else if (!(settle > 0)) fail('need-settle', 'settle', 'Введите, сколько погашено в валюте долга');
    }
  }
  if (borrow) {
    const loanCategory = refs.categoryByCode?.in?.get('loan') ?? null;
    if (!loanCategory) fail('not-found', 'category', 'Нет категории «Заём»');
    else categoryId = loanCategory.id;
    if (opensLoan) {
      if (!partyChosen) fail('need-party', 'party', 'Выберите, от кого');
      const checked = checkLoan({ ...draft.new_loan, party_id: partyId, currency, start_date: date }, {
        today, refs, partyPending: !partyId && partyChosen,
      });
      // party, currency and date are the record's own fields, checked above.
      for (const error of checked.errors) if (!['party', 'currency', 'date'].includes(error.field)) fail(error.code, 'loan', error.message);
      newLoan = checked.fields;
    } else if (loan && currencyOk && currency !== loan.currency) {
      fail('loan-currency', 'currency', `Заём в ${symbolOf(loan.currency)} — запись должна быть в той же валюте`);
    }
  }
  if (repay) {
    // Principal (settle) and interest in the loan's currency, missing = 0.
    const part = (value, field) => {
      if (value === null || value === undefined) return 0;
      if (Number.isSafeInteger(value) && value >= 0) return value;
      fail('bad-amount', field, 'Введите сумму');
      return null;
    };
    settle = part(draft.settle, 'principal');
    interest = part(draft.interest, 'interest');
    settleCurrency = loan?.currency ?? null;
    if (settle !== null && interest !== null) {
      if (settle + interest === 0) fail('need-settle', 'principal', 'Введите основной долг или проценты');
      else if (loan && amountOk && loan.currency === currency && settle + interest !== amount) {
        fail('repay-mismatch', 'principal', 'Основной долг и проценты должны дать сумму');
      }
    }
  }

  // Rate (stage-3 plan 4.2.1 «Which rate the ledger takes»).
  const exchange = kind === 'move' && toCurrency !== currency;
  const somExchange = exchange && (currency === 'KGS' || toCurrency === 'KGS');
  const ownRates = excludeId ? refs.rates.filter((row) => row.record_id !== excludeId) : refs.rates;
  let rate = null;
  let rateTyped = false;
  const receiptRate = carWallet?.car?.receipt_rate;
  if (currency === 'KGS' || !currencyOk) rate = RATE_ONE;
  else if (carOut && imported && before.currency === currency && isPositiveInteger(before.rate)) {
    // An imported record keeps its own rate (the re-pricing never touches it either).
    rate = before.rate;
  } else if (carOut && isPositiveInteger(receiptRate) && currency === carWallet.currency) {
    // Out or move from a car (SPEC §4.3 «Курс записей машины»): the car card's receipt
    // rate, whatever came in the draft — before the сом exchange rule, which would take
    // the rate from the two amounts. Never written to «Курсы».
    rate = receiptRate;
  } else if (carOut) {
    // No receipt yet: a rate given, else the rate on the date; the receipt re-prices it.
    if (draft.rate !== null && draft.rate !== undefined) {
      if (isPositiveInteger(draft.rate)) rate = draft.rate;
      else fail('no-rate', 'rate', 'Введите курс');
    } else if (dateOk) {
      rate = rateOn(ownRates, currency, date)?.rate ?? null;
      if (!rate) fail('no-rate', 'rate', noRateMessage(currency, date));
    }
  } else if (somExchange) rate = null;
  else if (draft.rate !== null && draft.rate !== undefined) {
    if (isPositiveInteger(draft.rate)) {
      rate = draft.rate;
      rateTyped = draft.rate_typed === true;
    } else fail('no-rate', 'rate', 'Введите курс');
  } else if (dateOk) {
    rate = rateOn(ownRates, currency, date)?.rate ?? null;
    if (!rate) fail('no-rate', 'rate', noRateMessage(currency, date));
  }

  let computed = null;
  if (carOut) {
    if (amountOk && currencyOk && rate && (kind === 'out' || (isPositiveInteger(toAmount) && CODES.has(toCurrency)))) {
      computed = carComputed({
        kind, currency, amount, rate, toCurrency, toAmount, date, dateOk, ownRates, before: imported ? before : null, card: carWallet.car,
      }, fail);
    }
  } else if (amountOk && currencyOk && (kind !== 'move' || (isPositiveInteger(toAmount) && CODES.has(toCurrency))) && (rate || somExchange)) {
    try {
      computed = computeRates({
        currency, amount, rate, toCurrency: kind === 'move' ? toCurrency : null, toAmount: kind === 'move' ? toAmount : null,
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    if (!computed || !Number.isSafeInteger(computed.amountKgs)) {
      computed = null;
      fail('bad-amount', 'amount', 'Слишком большая сумма');
    } else if (!isPositiveInteger(computed.rate) || (kind === 'move' && !isPositiveInteger(computed.toRate))) {
      computed = null;
      fail('bad-to-amount', 'to_amount', 'Введите, сколько получено');
    }
  }

  // Warnings: minus on the record's date, rate off by more than 5 %, archived wallet,
  // a new name that looks like an existing one, more received than sent.
  const outflow = (kind === 'out' && !credit) || kind === 'move';
  // A car's minus (SPEC §7.2 «как минус кошелька»): only the outflow side, on the date.
  if (carOut && amountOk && currencyOk && dateOk && (balanceAt || carRecords)) {
    const held = balanceAt
      ? balanceAt(carWallet.id, currency, date, { excludeId })
      : balanceOnDate(carRecords(carWallet.id), carWallet.id, currency, date, { excludeId });
    if (Number.isSafeInteger(held) && held - amount < 0) {
      const lead = `Остаток «${carWallet.name}» — ${formatMoney(held, currency)}, после записи`;
      const after = formatMoney(held - amount, currency);
      warn('minus-car', 'wallet', `${lead} ${after}`, { lead, amount: after });
    }
  }
  if (balanceAt && outflow && wallet && wallet.kind !== 'car' && !wallet.boss && amountOk && currencyOk && dateOk) {
    const before = balanceAt(wallet.id, currency, date, { excludeId });
    if (Number.isSafeInteger(before) && before - amount < 0) {
      const after = before - amount;
      if (wallet.kind === 'money') {
        warn('minus', 'wallet', `${wallet.name} ${goes(wallet.name)} в минус на ${formatDate(date)}: ${formatMoney(after, currency)} — вероятно, не внесён приход`,
          { lead: `${wallet.name} в минус на ${formatDate(date)}:`, amount: formatMoney(after, currency) });
      } else if (wallet.kind === 'person') {
        warn('minus-person', 'wallet', `${wallet.name} потратит свои: ${formatMoney(-after, currency)}`,
          { lead: `${wallet.name} потратит свои:`, amount: formatMoney(-after, currency) });
      }
    }
  }

  // Debt minus on the record's date (SPEC §7.2 «Минус при записи…»): only the side that
  // lowers a pair — a pay (advance) and a repay (overpay); later dates are «Проверить».
  if (debtAt && pay && dateOk && amountOk && CODES.has(settleCurrency) && isPositiveInteger(settle) && partyChosen
    && !errors.some((error) => error.field === 'party')) {
    // A кто typed just now has no records, so no debt.
    const owed = partyId ? debtAt('supplier', partyId, settleCurrency, date, { excludeId }) : 0;
    if (Number.isSafeInteger(owed)) {
      const party = partyLabel(refs.partyById.get(partyId)?.name ?? pending.party?.name ?? '');
      const money = (value) => formatMoney(value, settleCurrency);
      if (owed > 0 && settle > owed) {
        warn('advance', 'settle', `Долг перед ${party} — ${money(owed)}, ${money(settle - owed)} станет авансом`,
          { lead: `Долг перед ${party} — ${money(owed)},`, amount: `${money(settle - owed)} станет авансом` });
      } else if (owed <= 0) {
        warn('advance', 'settle', `Долга перед ${party} нет — ${money(settle)} станет авансом`,
          { lead: `Долга перед ${party} нет —`, amount: `${money(settle)} станет авансом` });
      }
    }
  }
  if (debtAt && repay && loan && dateOk && Number.isSafeInteger(settle) && settle > 0) {
    const principal = debtAt('loan', loan.id, null, date, { excludeId });
    if (Number.isSafeInteger(principal) && settle > principal) {
      const party = partyLabel(refs.partyById.get(loan.party_id)?.name ?? '');
      const money = (value) => formatMoney(value, loan.currency);
      if (principal > 0) {
        warn('overpay', 'principal', `Заём ${party}: основной долг ${money(principal)}, ${money(settle - principal)} станет переплатой`,
          { lead: `Заём ${party}: основной долг ${money(principal)},`, amount: `${money(settle - principal)} станет переплатой` });
      } else {
        warn('overpay', 'principal', `Заём ${party}: основного долга нет — ${money(settle)} станет переплатой`,
          { lead: `Заём ${party}: основного долга нет —`, amount: `${money(settle)} станет переплатой` });
      }
    }
  }
  // Interest on a loan «Без процентов» (a repay migrated from 1.7.x whose interest is moved
  // into «в т. ч. проценты», SPEC §11) is «переплата процентов» until the terms are fixed.
  // Only new interest: an edit that keeps the record's own interest on its loan says nothing
  // (ctx.before — the stored record of an edit).
  const keptInterest = before?.debt === 'repay' && before.loan_id === loan?.id && before.interest === interest;
  if (repay && loan && (loan.interest ?? 'none') === 'none' && Number.isSafeInteger(interest) && interest > 0 && !keptInterest) {
    const party = partyLabel(refs.partyById.get(loan.party_id)?.name ?? '');
    const money = formatMoney(interest, loan.currency);
    warn('interest-none', 'interest', `Заём ${party} без процентов: ${money} станет переплатой процентов — сначала «Изменить условия» займа`,
      { lead: `Заём ${party} без процентов:`, amount: `${money} станет переплатой процентов` });
  }

  // A car's records take the receipt rate by rule: no «курс отличается» for them.
  if (computed && dateOk && !carOut) {
    const jumps = [];
    const check = (code, value, withSymbol) => {
      const ref = rateOn(ownRates, code, date)?.rate;
      if (!ref || !value || Math.abs(value - ref) * 100 <= ref * 5) return;
      const label = withSymbol ? `Курс ${symbolOf(code)} ${formatRate(value)}` : `Курс ${formatRate(value)}`;
      jumps.push(`${label} отличается от курса на ${formatDate(date)} (${formatRate(ref)}) больше чем на 5 %`);
    };
    if (somExchange) {
      if (currency !== 'KGS') check(currency, computed.rate, false);
      else check(toCurrency, computed.toRate, false);
    } else if (exchange) {
      if (rateTyped) check(currency, computed.rate, true);
      check(toCurrency, computed.toRate, true);
    } else if (currency !== 'KGS' && rateTyped) {
      check(currency, computed.rate, false);
    }
    for (const message of jumps) warn('rate-jump', 'rate', message);
  }

  for (const row of new Set([wallet, toWallet])) {
    if (row?.archived) warn('archived-wallet', row === wallet ? 'wallet' : 'to_wallet', `Кошелёк «${row.name}» в архиве`);
  }

  const similar = (rows, name, options) => {
    const found = findSimilar(rows, name, options);
    const row = found.same ? null : found.similar[0];
    if (row) warn('similar', null, `Новое имя «${cleanName(name)}» похоже на «${row.name}»`);
  };
  if (hasName(pending.party) && !partyId) similar(refs.parties, pending.party.name, { party: true });
  if (hasName(pending.purpose) && !purposeId) {
    similar(refs.purposes.filter((row) => row.category_id === pending.purpose.category_id), pending.purpose.name);
  }
  for (const tag of pending.tags ?? []) if (hasName(tag)) similar(refs.tags, tag.name);
  if (hasName(pending.person) && !toWalletId) similar(refs.wallets.filter((row) => row.kind !== 'car'), pending.person.name);

  // A car sold above its valuation is normal (a negative difference): no «Получено больше».
  if (kind === 'move' && !exchange && !carOut && isPositiveInteger(toAmount) && amountOk && toAmount > amount) {
    warn('more-received', 'to_amount', 'Получено больше, чем списано');
  }

  if (computed) {
    let interestKgsValue = null;
    if (repay && Number.isSafeInteger(settle) && Number.isSafeInteger(interest) && settle + interest > 0) {
      interestKgsValue = interestKgs({ amountKgs: computed.amountKgs, settle, interest });
    }
    fields = {
      kind,
      debt,
      date,
      wallet_id: walletId,
      currency,
      amount,
      rate: computed.rate,
      amount_kgs: computed.amountKgs,
      to_wallet_id: kind === 'move' ? toWalletId : null,
      to_currency: kind === 'move' ? toCurrency : null,
      to_amount: kind === 'move' ? toAmount : null,
      to_rate: kind === 'move' ? computed.toRate : null,
      category_id: categoryId,
      party_id: partyId,
      object_id: objectId,
      purpose_id: purposeId,
      car_id: carId,
      tag_ids: tagIds,
      qty,
      note,
      settle: pay || refund || repay ? settle : null,
      settle_currency: pay || refund || repay ? settleCurrency : null,
      interest: repay ? interest : null,
      interest_kgs: interestKgsValue,
      loan_id: borrow || repay ? loanId : null,
      due_date: dueDate,
      template_id: templateId,
      period: templateId ? period : null,
    };
  } else if (!errors.length) {
    fail('invalid', null, 'Запись не сложилась — проверьте поля');
  }
  return result();
}

// rate, amount_kgs and to_rate of an out or a move from a car (stage-6 plan §3.1): the out
// at its rate; the move's amount_kgs is «получено_kgs» (SPEC §4.4, car-math.js carMoveKgs)
// and its to_rate RATE_ONE (to сом), the same rate (the car's currency) or the rate of
// to_currency on the date (computeRates is not used). before: the stored record of an
// imported edit (its own to_rate stays). → { rate, amountKgs, toRate } or null (fail called).
function carComputed({ kind, currency, amount, rate, toCurrency, toAmount, date, dateOk, ownRates, before, card }, fail) {
  try {
    if (kind === 'out') {
      const amountKgs = currency === 'KGS' ? amount : toKgs(amount, rate);
      if (!Number.isSafeInteger(amountKgs)) throw new RangeError('Слишком большая сумма');
      return { rate, amountKgs, toRate: null };
    }
    let toRate = null;
    if (toCurrency === 'KGS') toRate = RATE_ONE;
    else if (toCurrency === currency) toRate = rate;
    else if (before && before.to_currency === toCurrency && isPositiveInteger(before.to_rate)) toRate = before.to_rate;
    else if (dateOk) toRate = rateOn(ownRates, toCurrency, date)?.rate ?? null;
    if (!isPositiveInteger(toRate)) {
      if (dateOk) fail('no-rate', 'to_currency', noRateMessage(toCurrency, date));
      return null;
    }
    const move = {
      kind, currency, amount, rate, to_currency: toCurrency, to_amount: toAmount, to_rate: toRate, date, import_ref: null,
    };
    const { received_kgs: amountKgs } = carMoveKgs(move, { ...(card ?? {}), receipt_rate: rate }, { rates: ownRates });
    if (!Number.isSafeInteger(amountKgs)) throw new RangeError('Слишком большая сумма');
    return { rate, amountKgs, toRate };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    fail('bad-amount', 'amount', 'Слишком большая сумма');
    return null;
  }
}

const LOAN_INTEREST = new Set(['none', 'month', 'fixed']);
const LOAN_ACCRUAL = new Set(['days', 'months']);
const MAX_RATE_BP = 100000; // 1 000 % a month
// The fields of a loan row a user sets (SPEC §4.1 `loans`, §7.5).
const LOAN_FIELDS = ['party_id', 'currency', 'interest', 'rate_bp', 'accrual', 'fixed_amount', 'start_date', 'due_date', 'note'];

// Pure. The terms of a loan (stage-5 plan §3.3): кто, currency, interest none / month
// (rate_bp 1…100 000, accrual days by default or months) / fixed (fixed_amount: a sum or
// null «по договорённости»), start_date (not in the future), due_date (any day or null),
// note. Fields that do not apply to the interest are stored null. partyPending: the кто
// is a name the form creates with the record (no id yet).
// → { errors: [{ code, field, message }], fields /* null while there are errors */ }
export function checkLoan(fields, { today = todayIso(), refs = makeRefs(), partyPending = false } = {}) {
  const errors = [];
  const fail = (code, field, message) => {
    if (errors.some((error) => error.field === field)) return;
    errors.push({ code, field, message });
  };
  const input = fields ?? {};
  const partyId = input.party_id ?? null;
  if (!partyPending && (!partyId || !refs.partyById?.has(partyId))) fail('need-party', 'party', 'Выберите, от кого');
  const currency = input.currency;
  if (!CODES.has(currency)) fail('bad-currency', 'currency', 'Неизвестная валюта');
  const interest = input.interest ?? 'none';
  if (!LOAN_INTEREST.has(interest)) fail('invalid', 'interest', 'Выберите условия займа');
  let rateBp = null;
  let accrual = null;
  let fixedAmount = null;
  if (interest === 'month') {
    rateBp = input.rate_bp;
    if (!Number.isSafeInteger(rateBp) || rateBp < 1 || rateBp > MAX_RATE_BP) fail('bad-rate', 'rate', 'Введите ставку');
    accrual = input.accrual ?? 'days';
    if (!LOAN_ACCRUAL.has(accrual)) fail('invalid', 'accrual', 'Выберите: по дням или по месяцам');
  } else if (interest === 'fixed') {
    fixedAmount = input.fixed_amount ?? null;
    if (fixedAmount !== null && !isPositiveInteger(fixedAmount)) fail('bad-amount', 'fixed_amount', 'Введите сумму');
  }
  const startDate = input.start_date;
  if (!isIsoDate(startDate)) fail('bad-date', 'date', 'Неверная дата');
  else if (startDate > today) fail('future-date', 'date', 'Дата позже сегодняшней');
  const dueDate = input.due_date ?? null;
  if (dueDate !== null && !isIsoDate(dueDate)) fail('bad-due', 'due_date', 'Неверная дата');
  const note = String(input.note ?? '').trim();
  if (note.length > LIMITS.note) fail('long-note', 'note', `Заметка — не длиннее ${LIMITS.note} знаков`);
  if (errors.length) return { errors, fields: null };
  return {
    errors,
    fields: {
      party_id: partyId, currency, interest, rate_bp: rateBp, accrual, fixed_amount: fixedAmount, start_date: startDate, due_date: dueDate, note,
    },
  };
}

const firstError = (errors) => {
  const [error] = errors;
  return new LedgerError(error.message, { code: error.code, field: error.field });
};

const hasPendingNames = (names) => Boolean(names) && (hasName(names.party) || hasName(names.purpose) || hasName(names.person)
  || (names.tags ?? []).some(hasName));

const idList = (...ids) => [...new Set(ids.flat().filter((id) => typeof id === 'string' && id))];

// Refs of the rows a draft points at, read inside the writer's transaction, and every
// rate of its currencies (no scan of records: SPEC §12, save ≤ 100 ms). The loan of
// draft.loan_id is read even when soft-deleted (the check names it «Не найдено»), with its
// кто; the «Заём» category by the `code` index.
async function draftRefs(draft) {
  const loans = (await db.loans.bulkGet(idList(draft.loan_id))).filter(Boolean);
  const wallets = (await db.wallets.bulkGet(idList(draft.wallet_id, draft.to_wallet_id, draft.car_id))).filter(Boolean);
  const purposes = (await db.purposes.bulkGet(idList(draft.purpose_id))).filter(Boolean);
  const ownCategories = (await db.categories.bulkGet(idList(draft.category_id, purposes.map((row) => row.category_id)))).filter(Boolean);
  const loanCategories = (await db.categories.where('code').equals('loan').toArray()).filter((row) => !ownCategories.some((own) => own.id === row.id));
  const categories = [...ownCategories, ...loanCategories];
  const parties = (await db.parties.bulkGet(idList(draft.party_id, loans.map((row) => row.party_id)))).filter(Boolean);
  const objects = (await db.objects.bulkGet(idList(draft.object_id))).filter(Boolean);
  const tags = (await db.tags.bulkGet(idList(Array.isArray(draft.tag_ids) ? draft.tag_ids : []))).filter(Boolean);
  // rateOn looks only at dates up to the record's own.
  const currencies = [...new Set([draft.currency, draft.to_currency].filter((code) => CODES.has(code) && code !== 'KGS'))];
  const upTo = isIsoDate(draft.date) ? draft.date : Dexie.maxKey;
  const rates = [];
  for (const code of currencies) {
    rates.push(...await db.rates.where('[currency+date]').between([code, Dexie.minKey], [code, upTo], true, true).toArray());
  }
  return makeRefs({ wallets, categories, purposes, parties, objects, tags, loans, rates });
}

// The rate rows of a record: an exchange row carries the record's currency or to_currency
// and its date, so only those keys are read (of the record now and as it was).
async function linkedRates(record, previous) {
  const currencies = new Set([record.currency, record.to_currency, previous?.currency, previous?.to_currency]);
  const dates = new Set([record.date, previous?.date]);
  const rows = [];
  for (const code of currencies) {
    if (!code || code === 'KGS') continue;
    for (const date of dates) {
      if (!date) continue;
      rows.push(...await db.rates.where('[currency+date]').equals([code, date]).toArray());
    }
  }
  return rows.filter((row) => row.record_id === record.id);
}

// The exchange's rate row follows its record (stage-3 plan 4.2.1): written, changed,
// removed with it. Each change with its audit row. previous: the record before this
// write (null for a new record, which has no row yet).
async function syncExchangeRate(record, previous = undefined) {
  const rows = previous === null ? [] : await linkedRates(record, previous);
  const wallets = (await db.wallets.bulkGet(idList(record.wallet_id, record.to_wallet_id))).filter(Boolean);
  const walletById = new Map(wallets.map((row) => [row.id, row]));
  const want = !record.deleted_at && isExchangeMove(record, walletById) ? exchangeRateFields(record) : null;
  const [keep, ...extra] = want ? rows : [null, ...rows];
  for (const row of extra) {
    await db.rates.delete(row.id);
    await writeAudit('rates', row.id, 'delete', row, null);
  }
  if (!want) return null;
  if (!keep) return insertRow('rates', { ...want, source: 'exchange', record_id: record.id });
  if (keep.currency === want.currency && keep.date === want.date && keep.rate === want.rate) return keep;
  return updateRow('rates', keep.id, want);
}

// A rate typed in this form session goes into «Курсы» with the record's date. Not for
// сом and not for an exchange with сом (its rate comes from the two amounts).
async function writeTypedRate(draft, fields, today) {
  if (draft.rate_typed !== true || fields.currency === 'KGS') return;
  const somExchange = fields.kind === 'move' && fields.to_currency !== fields.currency
    && (fields.currency === 'KGS' || fields.to_currency === 'KGS');
  if (somExchange || fields.rate !== draft.rate) return;
  await setRate({ currency: fields.currency, date: fields.date, rate: fields.rate }, { today });
}

// An out or a move from a car: its rate is the receipt rate, never a typed one for «Курсы».
const fromCar = (fields, refs) => fields.kind !== 'in' && refs.walletById.get(fields.wallet_id)?.kind === 'car';

const isLive = (row) => !row.deleted_at;
const byNumber = (a, b) => (a.number ?? 0) - (b.number ?? 0);

// The live records of a car wallet: its own (wallet_id) and those moved into it
// (to_wallet_id), by the indexes (inside the writer's transaction).
async function liveCarRecords(carId) {
  const byId = new Map();
  for (const field of ['wallet_id', 'to_wallet_id']) {
    for (const row of await db.records.where(field).equals(carId).toArray()) if (isLive(row)) byId.set(row.id, row);
  }
  return [...byId.values()];
}

// The car rules of plan §3.1 for a record that comes back exactly as it was («Вернуть»,
// «Отменить» of an edit; inside the writer's transaction, before it is written): a second
// «Получили» of the car → 'car-received'; another currency than the car's while it has
// other live records → 'car-currency'. Imported records keep theirs, as in checkRecord.
async function checkCarBack(record) {
  if (!record || record.import_ref) return;
  const car = record.wallet_id ? await db.wallets.get(record.wallet_id) : null;
  if (car?.kind !== 'car') return;
  const categories = await db.categories.bulkGet(idList(record.category_id));
  const incomes = await db.categories.where('code').equals('car_income').toArray();
  const refs = makeRefs({ wallets: [car], categories: [...categories.filter(Boolean), ...incomes] });
  const others = (await liveCarRecords(car.id)).filter((row) => row.id !== record.id);
  if (isCarReceipt({ ...record, deleted_at: null }, refs)) {
    const receipt = carReceiptOf(others, car.id, refs);
    if (receipt) {
      throw new LedgerError(`У «${car.name}» уже есть «Получили» (№ ${receipt.number}) — измените её`, { code: 'car-received', field: 'wallet' });
    }
  }
  if (others.length && record.currency !== car.currency) {
    throw new LedgerError(carCurrencyText(car.name, car.currency), { code: 'car-currency', field: 'currency' });
  }
}

// The stage-6 members of checkRecord's ctx, read from the database inside the writer's
// transaction whatever the caller passed (plan §3.1: the refusals hold without the form):
// carRecords of the draft's car wallets, templatePaid of its template month.
async function writerCtx(draft, refs) {
  const cars = new Map();
  for (const id of idList(draft.wallet_id, draft.to_wallet_id)) {
    if (refs.walletById.get(id)?.kind === 'car') cars.set(id, await liveCarRecords(id));
  }
  const paid = typeof draft.template_id === 'string' && draft.template_id && isMonth(draft.period)
    ? (await db.records.where('[template_id+period]').equals([draft.template_id, draft.period]).toArray()).filter(isLive).sort(byNumber)
    : [];
  return {
    carRecords: (id) => cars.get(id) ?? [],
    templatePaid: (templateId, period, { excludeId = null } = {}) => paid
      .find((row) => row.template_id === templateId && row.period === period && row.id !== excludeId)?.number ?? null,
  };
}

// The template a new payment points at must be live (plan §3.1, ledger part).
async function checkTemplateLink(fields) {
  if (!fields.template_id) return;
  const template = await db.templates.get(fields.template_id);
  if (!template || template.deleted_at) throw new LedgerError(MESSAGES.templateDeleted, { code: 'template', field: 'template' });
}

// A new record from the form (no draft.id; pending new names go through save.js
// saveDraft). Refs of the referenced rows and the rates of its currencies are read
// inside the transaction, then checkRecord (with carRecords and templatePaid from the
// database); the first error is thrown as LedgerError. A payment of a template needs a
// live template ('template'). A typed rate → «Курсы» (not of an out or move from a car);
// a borrow with draft.new_loan → its loan first (кто, currency and start date of the
// record); the record (number = max + 1); an exchange → its rate row; a record of a car →
// syncCar (its receipt keeps the card and the rate of the car's other records). All in
// one transaction: a failed save leaves no loan behind.
// → { record, loan /* the new loan or null */, warnings, repriced: [{ before, after }],
// cars: [{ before, after }] } (minus warnings need opts.balanceAt, debt warnings
// opts.debtAt; a car's minus is counted from its records without balanceAt).
export async function saveRecord(draft, { today = todayIso(), balanceAt = null, debtAt = null } = {}) {
  return write(RECORD_TABLES, async () => {
    if (draft?.id) throw new LedgerError('Правка записи — через updateRecord', { code: 'invalid' });
    if (hasPendingNames(draft?.new_names)) throw new LedgerError('Новые имена сохраняет форма', { code: 'invalid' });
    const { new_names: _names, ...clean } = draft ?? {};
    const refs = await draftRefs(clean);
    const extra = await writerCtx(clean, refs);
    const { errors, warnings, fields, loan: loanFields } = checkRecord(clean, { today, refs, balanceAt, debtAt, ...extra });
    if (errors.length) throw firstError(errors);
    await checkTemplateLink(fields);
    if (!fromCar(fields, refs)) await writeTypedRate(clean, fields, today);
    let loan = null;
    if (loanFields) {
      loan = await insertRow('loans', { ...loanFields, deleted_at: null });
      fields.loan_id = loan.id;
    }
    const record = await insertRow('records', recordShape({ ...fields, number: await nextNumber() }));
    await syncExchangeRate(record, null);
    const { repriced, cars } = await syncCars([record.wallet_id, record.to_wallet_id], { written: record, previous: null });
    return { record, loan, warnings, repriced, cars };
  }, ({ record, repriced }) => [record.id, ...repriced.map(({ after }) => after.id)]);
}

// The draft fields of a stored record (what the form would send for it unchanged).
function draftOf(record) {
  return {
    kind: record.kind,
    debt: record.debt,
    date: record.date,
    wallet_id: record.wallet_id,
    currency: record.currency,
    amount: record.amount,
    rate: record.rate,
    rate_typed: false,
    to_wallet_id: record.to_wallet_id,
    to_currency: record.to_currency,
    to_amount: record.to_amount,
    category_id: record.category_id,
    party_id: record.party_id,
    object_id: record.object_id,
    purpose_id: record.purpose_id,
    car_id: record.car_id,
    tag_ids: record.tag_ids ?? [],
    qty: record.qty,
    note: record.note ?? '',
    settle: record.settle ?? null,
    settle_currency: record.settle_currency ?? null,
    interest: record.interest ?? null,
    loan_id: record.loan_id ?? null,
    // Without it an edit of any imported credit would wipe its срок.
    due_date: record.due_date ?? null,
    // An edit keeps the payment of its template month (stage 6).
    template_id: record.template_id ?? null,
    period: record.period ?? null,
  };
}

const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// Invariant 2: changed → rate, amount_kgs and to_rate are recomputed; else the stored ones stay.
const MONEY_FIELDS = ['amount', 'to_amount', 'currency', 'to_currency', 'wallet_id', 'to_wallet_id'];
// Changed (or amount_kgs recomputed) → only interest_kgs is recomputed (D4).
const SPLIT_FIELDS = ['settle', 'interest'];
// The one debt change an edit may make: «Оплачено» ↔ «В долг» of an expense (stage 3).
const PAID_OR_CREDIT = new Set([null, 'credit']);

// Whether a «кто», «за что» or tag of the record is gone from its directory (merged away).
async function lostReference(record) {
  const missing = async (table, ids) => {
    const wanted = ids.filter(Boolean);
    if (wanted.length === 0) return false;
    return (await db[table].bulkGet(wanted)).some((row) => !row);
  };
  return (await missing('parties', [record.party_id])) || (await missing('purposes', [record.purpose_id]))
    || (await missing('tags', record.tag_ids ?? []));
}

async function liveRecord(id) {
  const record = id ? await db.records.get(id) : null;
  if (!record) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
  if (record.deleted_at) throw new LedgerError(MESSAGES.deleted, { code: 'deleted' });
  return record;
}

// Edit by the form (SPEC §7.3, example H). Only records canEditInForm and not deleted;
// the kind and the debt never change (except «Оплачено» ↔ «В долг»), an edit never opens
// a new loan (draft.new_loan → 'invalid'; it picks another live loan). The draft is
// merged into the record and checked like a new one (without the record itself). rate,
// amount_kgs and to_rate are recomputed ONLY when amount, to_amount, currency,
// to_currency, the wallets or the rate changed — with the record's own rate unless a new
// one came in the draft; a changed currency never reuses the old rate. interest_kgs of a
// repay follows settle / interest or a recomputed amount_kgs. A pay or refund in the debt's
// currency without `settle` in the draft settles its (new) amount. A record of a car →
// syncCar of its car (both cars when the edit moves it). Nothing changed → no write,
// before: null. → { record, before, warnings, repriced: [{ before, after }], cars: [{ before, after }] }
export async function updateRecord(id, draft, { today = todayIso(), balanceAt = null, debtAt = null } = {}) {
  return write(RECORD_TABLES, async () => {
    const current = await liveRecord(id);
    if (!canEditInForm(current, await draftRefs(current))) {
      throw new LedgerError(MESSAGES.notEditable, { code: 'not-editable' });
    }
    if (hasPendingNames(draft?.new_names)) throw new LedgerError('Новые имена сохраняет форма', { code: 'invalid' });
    const { new_names: _names, id: _id, new_loan: newLoan, ...changes } = draft ?? {};
    const currentDebt = current.debt || null;
    const changedDebt = changes.debt === undefined ? currentDebt : changes.debt || null;
    const debtSwap = current.kind === 'out' && PAID_OR_CREDIT.has(currentDebt) && PAID_OR_CREDIT.has(changedDebt);
    if ((changes.kind !== undefined && changes.kind !== current.kind) || (changedDebt !== currentDebt && !debtSwap)) {
      throw new LedgerError('Вид записи при правке не меняется — удалите её и введите заново', { code: 'invalid', field: 'kind' });
    }
    if (newLoan) throw new LedgerError('Новый заём — удалите запись и введите заново', { code: 'invalid', field: 'loan' });
    const next = { ...draftOf(current), ...changes, kind: current.kind, id };
    if ((currentDebt === 'pay' || currentDebt === 'refund') && !('settle' in changes)
      && (next.settle_currency ?? next.currency) === next.currency) next.settle = null;
    const newRate = changes.rate !== null && changes.rate !== undefined;
    const moneyChanged = MONEY_FIELDS.some((field) => !sameValue(next[field], current[field]))
      || (newRate && changes.rate !== current.rate);
    if (next.currency !== current.currency) next.rate = newRate ? changes.rate : null;
    else if (!newRate) next.rate = current.rate;
    if (!newRate) next.rate_typed = false;

    const refs = await draftRefs(next);
    const extra = await writerCtx(next, refs);
    const { errors, warnings, fields } = checkRecord(next, {
      today, refs, balanceAt, debtAt, excludeId: id, before: current, ...extra,
    });
    if (errors.length) throw firstError(errors);
    if (!moneyChanged) {
      Object.assign(fields, { rate: current.rate, amount_kgs: current.amount_kgs, to_rate: current.to_rate });
      if (fields.debt === 'repay' && Number.isSafeInteger(current.amount_kgs)) {
        const splitChanged = SPLIT_FIELDS.some((field) => !sameValue(fields[field], current[field]));
        fields.interest_kgs = splitChanged
          ? interestKgs({ amountKgs: current.amount_kgs, settle: fields.settle, interest: fields.interest })
          : current.interest_kgs ?? null;
      }
    }

    const diff = {};
    for (const [field, value] of Object.entries(fields)) {
      if (!sameValue(value, current[field])) diff[field] = value;
    }
    if (!Object.keys(diff).length) return { record: current, before: null, warnings, repriced: [], cars: [] };
    if (!fromCar(fields, refs)) await writeTypedRate(next, fields, today);
    const record = await updateRow('records', id, diff);
    await syncExchangeRate(record, current);
    const { repriced, cars } = await syncCars([current.wallet_id, current.to_wallet_id, record.wallet_id, record.to_wallet_id], {
      written: record, previous: current,
    });
    return { record, before: current, warnings, repriced, cars };
  }, ({ record, before, repriced }) => (before ? [record.id, ...repriced.map(({ after }) => after.id)] : []));
}

const OPENING_CHANGES = new Set(['amount', 'date', 'rate', 'rate_typed', 'note']);

// «Начальный остаток» in its card (stage-3 plan D7): changes ⊆ { amount (≥ 0), date
// (≤ today), rate, rate_typed, note }. A typed rate → «Курсы» on the (new) date. A new
// date without a rate: the rate follows it only when it was the rate on the old date
// in «Курсы» (SPEC §7.3) and there is one on the new date. → { record, before }
export async function updateOpening(id, changes = {}, { today = todayIso() } = {}) {
  const unknown = Object.keys(changes ?? {}).filter((key) => !OPENING_CHANGES.has(key));
  if (unknown.length) throw new LedgerError('У остатка меняются только сумма, дата, курс и заметка', { code: 'invalid', field: unknown[0] });
  return write(RECORD_TABLES, async () => {
    const record = await liveRecord(id);
    const category = record.category_id ? await db.categories.get(record.category_id) : null;
    if (category?.code !== 'opening') throw new LedgerError('Это не начальный остаток', { code: 'invalid' });
    const next = { amount: record.amount, date: record.date, rate: record.rate, note: record.note ?? '' };
    if ('amount' in changes) {
      if (!Number.isSafeInteger(changes.amount) || changes.amount < 0) throw new LedgerError('Введите сумму', { code: 'bad-amount', field: 'amount' });
      next.amount = changes.amount;
    }
    if ('date' in changes) {
      checkDate(changes.date, today);
      next.date = changes.date;
    }
    if ('note' in changes) {
      next.note = String(changes.note ?? '').trim();
      if (next.note.length > LIMITS.note) {
        throw new LedgerError(`Заметка — не длиннее ${LIMITS.note} знаков`, { code: 'long-note', field: 'note' });
      }
    }
    if (record.currency !== 'KGS') {
      if (changes.rate !== null && changes.rate !== undefined) {
        if (!isPositiveInteger(changes.rate)) throw new LedgerError('Введите курс', { code: 'bad-amount', field: 'rate' });
        next.rate = changes.rate;
        if (changes.rate_typed === true) await setRate({ currency: record.currency, date: next.date, rate: next.rate }, { today });
      } else if (next.date !== record.date && (await rateOnDate(record.currency, record.date))?.rate === record.rate) {
        next.rate = (await rateOnDate(record.currency, next.date))?.rate ?? record.rate;
      }
    }
    if (next.amount !== record.amount || next.rate !== record.rate) {
      next.amount_kgs = safeAmountKgs({ currency: record.currency, amount: next.amount, rate: next.rate });
      if (!Number.isSafeInteger(next.amount_kgs)) throw new LedgerError('Слишком большая сумма', { code: 'bad-amount', field: 'amount' });
    }
    const diff = Object.fromEntries(Object.entries(next).filter(([field, value]) => !sameValue(value, record[field])));
    if (!Object.keys(diff).length) return { record, before: null };
    return { record: await updateRow('records', id, diff), before: record };
  }, ({ record, before }) => (before ? [record.id] : []));
}

// Cars (stage-6 plan §3.2) ---------------------------------------------------------------

const RECEIPT_FIELDS = ['date', 'rate', 'party_id', 'currency'];

// The card of a car wallet that has none yet (dict.js newCarCard, same shape).
const emptyCard = (name) => ({
  title: name, plate_vin: null, buyer_id: null, object_id: null, apartment: null, location: null, receipt_rate: null,
  received_date: null, legacy: false,
});

// After a write of a record of the car `carId` (inside the writer's transaction):
// 1. its receipt (car-math.js carReceiptOf of its live records); none → the card keeps
//    its fields (a deleted receipt still prices new records);
// 2. the card follows the receipt: wallets.currency, car.receipt_rate, received_date,
//    buyer_id — one updateRow ('car-receipt') only when something differs. A legacy car
//    only when `written` is its receipt and this write set or changed its date, rate, кто
//    or currency (previous: the record before the write, null for a new one or a restore);
// 3. every other live, non-imported record ON the car (never a receipt) in its currency
//    whose rate is not the receipt rate is re-priced: rate, amount_kgs (toKgs; a move: carMoveKgs), to_rate
//    of a same-currency move — each with its audit row ('car-rate').
// → { repriced: [{ before, after }], car: { before, after } | null }
async function syncCar(carId, { written = null, previous = null } = {}) {
  const car = carId ? await db.wallets.get(carId) : null;
  if (car?.kind !== 'car') return { repriced: [], car: null };
  const records = await liveCarRecords(carId);
  const categories = await db.categories.where('code').equals('car_income').toArray();
  const carRefs = makeRefs({ wallets: [car], categories });
  const receipt = carReceiptOf(records, carId, carRefs);
  let current = car;
  let change = null;
  if (receipt) {
    const changedNow = written?.id === receipt.id
      && (!previous || RECEIPT_FIELDS.some((field) => (previous[field] ?? null) !== (written[field] ?? null)));
    if (!car.car?.legacy || changedNow) {
      const card = car.car ?? emptyCard(car.name);
      const next = { receipt_rate: receipt.rate ?? null, received_date: receipt.date, buyer_id: receipt.party_id ?? null };
      const differs = car.currency !== receipt.currency
        || Object.entries(next).some(([field, value]) => (card[field] ?? null) !== value);
      if (differs) {
        current = await updateRow('wallets', carId, { currency: receipt.currency, car: { ...card, ...next } }, 'car-receipt');
        change = { before: car, after: current };
      }
    }
  }
  const rate = current.car?.receipt_rate;
  const repriced = [];
  if (isPositiveInteger(rate)) {
    for (const record of records.sort(byNumber)) {
      // A receipt's rate is the user's own: never re-priced (not even a second one).
      if (record.wallet_id !== carId || record.import_ref || record.id === receipt?.id || isCarReceipt(record, carRefs)) continue;
      if (record.currency === 'KGS' || record.currency !== current.currency || record.rate === rate) continue;
      const changes = { rate };
      if (record.kind === 'move') {
        const toCurrency = record.to_currency ?? record.currency;
        changes.to_rate = toCurrency === 'KGS' ? RATE_ONE : toCurrency === record.currency ? rate : record.to_rate;
        const move = { ...record, rate, to_rate: changes.to_rate };
        changes.amount_kgs = carMoveKgs(move, current.car, { rates: [] }).received_kgs;
      } else {
        changes.amount_kgs = toKgs(record.amount ?? 0, rate);
      }
      repriced.push({ before: record, after: await updateRow('records', record.id, changes, 'car-rate') });
    }
  }
  return { repriced, car: change };
}

// syncCar of every car among the wallet ids (each once). → { repriced, cars }
async function syncCars(walletIds, options) {
  const repriced = [];
  const cars = [];
  for (const id of idList(walletIds)) {
    const result = await syncCar(id, options);
    repriced.push(...result.repriced);
    if (result.car) cars.push(result.car);
  }
  return { repriced, cars };
}

// The «Отменить» of a save or an edit of a car record (revert: its { repriced, cars }):
// each re-priced record and car card goes back to its `before` — only if every stored
// row is still exactly its `after`, else 'stale' and nothing changes (the caller's
// transaction rolls back). Audit 'undo' each. → ids of the records put back
async function revertCarSync(revert) {
  const repriced = revert?.repriced ?? [];
  const cars = revert?.cars ?? [];
  for (const { after } of repriced) {
    if (!sameRow(await db.records.get(after.id), after)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
  }
  for (const { after } of cars) {
    if (!sameRow(await db.wallets.get(after.id), after)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
  }
  for (const { before, after } of repriced) {
    await db.records.put(before);
    await writeAudit('records', before.id, 'undo', after, before);
  }
  for (const { before, after } of cars) {
    await db.wallets.put(before);
    await writeAudit('wallets', before.id, 'undo', after, before);
  }
  return repriced.map(({ before }) => before.id);
}

// Undo of an edit (toast «Отменить»): `before` comes back exactly — same id, its own
// updated_at — with an 'undo' audit row; the exchange's rate row follows. A record
// deleted meanwhile → 'deleted' (an old toast never brings a deleted record back).
// revert: { repriced, cars } of the edit being undone (stage 6, a car record): put back
// as revertCarSync says; then syncCar as after any write. The car rules hold for `before`
// (checkCarBack: 'car-received', 'car-currency'). → record
export async function undoUpdate(before, { after = null, revert = null } = {}) {
  let changed = [];
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const current = await liveRecord(before?.id);
    // Only the version the toast belongs to is undone: a later edit (another window) is
    // never overwritten, and a row merged away since (a merge keeps updated_at) is never
    // pointed at again.
    if (after && current.updated_at !== after.updated_at) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    if (await lostReference(before)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    await checkCarBack(before);
    // The loan the old version pointed at may have changed meanwhile (the edit freed it):
    // gone, another lender or another currency → stale; soft-deleted → back with it, as
    // restoreRecord does.
    const loan = before.loan_id && (before.debt === 'borrow' || before.debt === 'repay') ? await db.loans.get(before.loan_id) : null;
    if (before.loan_id && (before.debt === 'borrow' || before.debt === 'repay')) {
      const currency = before.debt === 'borrow' ? before.currency : before.settle_currency ?? loan?.currency;
      if (!loan || (before.party_id && loan.party_id !== before.party_id) || loan.currency !== currency) {
        throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
      }
    }
    await db.records.put(before);
    await writeAudit('records', before.id, 'undo', current, before);
    if (loan?.deleted_at) await updateRow('loans', loan.id, { deleted_at: null }, 'restore');
    const reverted = await revertCarSync(revert);
    await syncExchangeRate(before, current);
    const { repriced } = await syncCars([current.wallet_id, current.to_wallet_id, before.wallet_id, before.to_wallet_id], {
      written: before, previous: current,
    });
    changed = [before.id, ...reverted, ...repriced.map((row) => row.after.id)];
    return before;
  }, () => changed);
}

// Soft-deletes a loan nobody live points at any more (inside a writer's transaction).
async function dropUnusedLoan(loanId) {
  const loan = await db.loans.get(loanId);
  if (!loan || loan.deleted_at) return;
  const live = await db.records.where('loan_id').equals(loanId).filter((row) => !row.deleted_at).count();
  if (live) return;
  await updateRow('loans', loanId, { deleted_at: nowIso() }, 'delete');
}

// «Удалить» (invariant 6): deleted_at and the reason, the number stays taken; an
// exchange's rate row goes. Already deleted → returned as it is. dropLoan (a loan id):
// that loan is soft-deleted in the same transaction when no other live record points at
// it («Отменить» of a borrow that opened its loan: both go). revert: { repriced, cars }
// of the save being undone (stage 6, «Отменить» of a car record): put back as
// revertCarSync says. A record of a car → syncCar. → record
export async function deleteRecord(id, { reason = '', dropLoan = null, revert = null } = {}) {
  let changed = [];
  return write(RECORD_TABLES, async () => {
    const record = id ? await db.records.get(id) : null;
    if (!record) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    let after = record;
    if (!record.deleted_at) {
      after = { ...record, deleted_at: nowIso(), delete_reason: cleanName(reason).slice(0, LIMITS.note) || null };
      await db.records.put(after);
      await writeAudit('records', id, 'delete', record, after);
      await syncExchangeRate(after);
      changed.push(id);
    }
    if (dropLoan) await dropUnusedLoan(dropLoan);
    changed.push(...await revertCarSync(revert));
    if (changed.length) {
      const { repriced } = await syncCars([record.wallet_id, record.to_wallet_id], { written: after, previous: record });
      changed.push(...repriced.map((row) => row.after.id));
    }
    return after;
  }, () => changed);
}

// «Вернуть» from «Удалённые» or the toast: the same record and number back; an exchange
// gets its rate row again; a soft-deleted loan the record points at comes back with it
// (SPEC §7.5); a record of a car → syncCar (a restored receipt sets the card again). A
// second «Получили» of the car or another currency than its records' → 'car-received' /
// 'car-currency' (checkCarBack), nothing changes.
// Live already → returned as it is. → record
export async function restoreRecord(id) {
  let changed = [];
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const record = id ? await db.records.get(id) : null;
    if (!record) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (!record.deleted_at) return record;
    await checkCarBack(record);
    const after = { ...record, deleted_at: null, delete_reason: null };
    await db.records.put(after);
    await writeAudit('records', id, 'restore', record, after);
    await syncExchangeRate(after);
    const loan = record.loan_id ? await db.loans.get(record.loan_id) : null;
    if (loan?.deleted_at) await updateRow('loans', loan.id, { deleted_at: null }, 'restore');
    const { repriced } = await syncCars([after.wallet_id, after.to_wallet_id], { written: after, previous: null });
    changed = [id, ...repriced.map((row) => row.after.id)];
    return after;
  }, () => changed);
}

// Loans (stage-5 plan §3.3) ------------------------------------------------------------

// Refs a loan check needs: its кто (read inside the writer's transaction).
async function loanRefs(fields) {
  const parties = (await db.parties.bulkGet(idList(fields?.party_id))).filter(Boolean);
  return makeRefs({ parties });
}

async function liveLoan(id) {
  const loan = id ? await db.loans.get(id) : null;
  if (!loan) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
  if (loan.deleted_at) throw new LedgerError(MESSAGES.loanDeleted, { code: 'deleted' });
  return loan;
}

const loanTerms = (loan) => Object.fromEntries(LOAN_FIELDS.map((field) => [field, loan?.[field] ?? null]));

// «Ещё → Займы» «+»: a loan without records yet (its money comes with a «Заём» record).
// fields: { party_id, currency, interest, rate_bp, accrual, fixed_amount, start_date,
// due_date, note } (checkLoan). → loan
export async function addLoan(fields, { today = todayIso() } = {}) {
  return write(RECORD_TABLES, async () => {
    const { errors, fields: clean } = checkLoan(fields, { today, refs: await loanRefs(fields) });
    if (errors.length) throw firstError(errors);
    return insertRow('loans', { ...clean, deleted_at: null });
  });
}

// «Изменить условия» — an error fix (SPEC §7.5): accrued interest is recomputed, stored
// `interest` of repays never changes. With records (live or deleted) the кто and the
// currency stay. changes ⊆ LOAN_FIELDS. → { loan, before /* null when nothing changed */ }
export async function updateLoan(id, changes, { today = todayIso() } = {}) {
  const unknown = Object.keys(changes ?? {}).filter((key) => !LOAN_FIELDS.includes(key));
  if (unknown.length) throw new LedgerError('У займа меняются только условия, «от кого», валюта, даты и заметка', { code: 'invalid', field: unknown[0] });
  return write(RECORD_TABLES, async () => {
    const current = await liveLoan(id);
    const next = { ...loanTerms(current), ...changes };
    const { errors, fields } = checkLoan(next, { today, refs: await loanRefs(next) });
    const used = await db.records.where('loan_id').equals(id).count();
    if (used && (next.party_id ?? null) !== (current.party_id ?? null)) {
      throw new LedgerError('У займа есть записи — от кого не поменять', { code: 'loan-party-locked', field: 'party' });
    }
    if (used && next.currency !== current.currency) {
      throw new LedgerError('У займа есть записи — валюту не поменять', { code: 'loan-currency-locked', field: 'currency' });
    }
    if (errors.length) throw firstError(errors);
    // The stored terms as checkLoan writes them (an imported loan may lack a default):
    // only a real change writes.
    const stored = checkLoan(loanTerms(current), { today: '9999-12-31', refs: await loanRefs(current), partyPending: true }).fields ?? loanTerms(current);
    if (LOAN_FIELDS.every((field) => sameValue(fields[field], stored[field]))) return { loan: current, before: null };
    const diff = Object.fromEntries(LOAN_FIELDS.filter((field) => !sameValue(fields[field], current[field])).map((field) => [field, fields[field]]));
    return { loan: await updateRow('loans', id, diff), before: current };
  });
}

// «Отменить» of «Условия изменены»: `before` comes back exactly with an 'undo' audit row.
// A loan deleted, changed again (after: the row the toast belongs to) or whose кто is gone
// since → nothing changes. → loan
export async function undoLoanUpdate(before, { after = null } = {}) {
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const current = await liveLoan(before?.id);
    // The whole row, not updated_at: two changes may share a millisecond.
    if (after && !sameRow(current, after)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    if (before.party_id && !(await db.parties.get(before.party_id))) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    const locked = before.party_id !== current.party_id || before.currency !== current.currency;
    if (locked && await db.records.where('loan_id').equals(current.id).count()) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    await db.loans.put(before);
    await writeAudit('loans', before.id, 'undo', current, before);
    return before;
  });
}

// «Удалить заём» (and «Отменить» of «Заём добавлен»): soft — deleted_at = now. A live
// record points at it → 'loan-used'. Already deleted → returned as it is. → loan
export async function deleteLoan(id) {
  return write(RECORD_TABLES, async () => {
    const loan = id ? await db.loans.get(id) : null;
    if (!loan) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (loan.deleted_at) return loan;
    const live = await db.records.where('loan_id').equals(id).filter((row) => !row.deleted_at).count();
    if (live) throw new LedgerError(MESSAGES.loanUsed, { code: 'loan-used' });
    return updateRow('loans', id, { deleted_at: nowIso() }, 'delete');
  });
}

// «Отменить» of «Заём удалён». Live already → returned as it is; its кто gone since → stale. → loan
export async function restoreLoan(id) {
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const loan = id ? await db.loans.get(id) : null;
    if (!loan) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (!loan.deleted_at) return loan;
    if (loan.party_id && !(await db.parties.get(loan.party_id))) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    return updateRow('loans', id, { deleted_at: null }, 'restore');
  });
}

// «Сверить остаток» (SPEC §7.3, stage-5 plan §3.5) ----------------------------------------

// facts: [{ currency, amount }] — what the wallet holds at the END of `date` (minor units,
// 0 and minus allowed: a person may have spent their own). One transaction: per currency
// the balance by the wallet's records at the end of `date` (the opening rule of
// balanceAt), diff = fact − balance, and for a diff ≠ 0 one «Корректировка» record (in
// for a plus, out for a minus) of |diff| on that date, at the rate on the date, with the
// note given or «Сверка остатка: по записям N, факт M». A car (stage 6, SPEC §7.3
// «Сверить остаток машины»): facts only in the car's currency ('car-currency'), the rate
// is the card's receipt rate (none yet → the rate on the date). Nothing to write →
// 'no-difference'. Undo: deleteRecord of each with reason «Отменено».
// → { records, diffs: [{ currency, before, fact, diff }] }
export async function addAdjustments(walletId, date, facts, { note = '', today = todayIso() } = {}) {
  return write(RECORD_TABLES, async () => {
    const wallet = walletId ? await db.wallets.get(walletId) : null;
    if (!wallet) throw new LedgerError('Кошелёк не найден', { code: 'not-found', field: 'wallet' });
    const car = wallet.kind === 'car';
    for (const fact of car ? facts ?? [] : []) {
      if (fact?.currency !== wallet.currency) {
        throw new LedgerError(carCurrencyText(wallet.name, wallet.currency), { code: 'car-currency', field: 'currency' });
      }
    }
    checkDate(date, today);
    const given = cleanName(note);
    if (given.length > LIMITS.note) throw new LedgerError(`Заметка — не длиннее ${LIMITS.note} знаков`, { code: 'long-note', field: 'note' });
    const seen = new Set();
    for (const fact of facts ?? []) {
      checkCurrency(fact?.currency);
      if (seen.has(fact.currency)) throw new LedgerError('Валюта указана дважды', { code: 'invalid', field: 'currency' });
      seen.add(fact.currency);
      if (!Number.isSafeInteger(fact.amount)) throw new LedgerError('Введите сумму', { code: 'bad-amount', field: 'amount' });
    }

    const categories = await db.categories.where('code').anyOf('adjustment', 'opening').toArray();
    const adjustment = (kind) => categories.find((row) => row.code === 'adjustment' && row.kind === kind);
    const openingIds = new Set(categories.filter((row) => row.code === 'opening').map((row) => row.id));
    // Only this wallet's records: indexed queries on both sides of a move.
    const byId = new Map();
    for (const field of ['wallet_id', 'to_wallet_id']) {
      for (const row of await db.records.where(field).equals(walletId).toArray()) byId.set(row.id, row);
    }
    const own = [...byId.values()];

    const diffs = [];
    const records = [];
    for (const fact of facts ?? []) {
      const before = balanceOnDate(own, walletId, fact.currency, date, { openingIds });
      const diff = fact.amount - before;
      diffs.push({ currency: fact.currency, before, fact: fact.amount, diff });
      if (diff === 0) continue;
      const kind = diff > 0 ? 'in' : 'out';
      const category = adjustment(kind);
      if (!category) throw new LedgerError('Нет категории «Корректировка»', { code: 'not-found', field: 'category' });
      const receiptRate = car ? wallet.car?.receipt_rate : null;
      const rate = isPositiveInteger(receiptRate) && fact.currency !== 'KGS' ? receiptRate : (await rateOnDate(fact.currency, date))?.rate ?? null;
      if (!isPositiveInteger(rate)) throw new LedgerError(noRateMessage(fact.currency, date), { code: 'no-rate', field: 'rate' });
      const money = (value) => formatMoney(value, fact.currency);
      records.push(await insertRecord({
        kind,
        date,
        wallet_id: walletId,
        currency: fact.currency,
        amount: Math.abs(diff),
        rate,
        category_id: category.id,
        note: given || `Сверка остатка: по записям ${money(before)}, факт ${money(fact.amount)}`,
      }, { today }));
    }
    if (!records.length) throw new LedgerError('Разницы нет — записывать нечего', { code: 'no-difference' });
    return { records, diffs };
  }, ({ records }) => records.map((record) => record.id));
}

const MERGE_SCOPES = { parties: 'party_id', purposes: 'purpose_id', tags: 'tag_ids' };

// Merge support (SPEC §8.3; dict.mergeEntry calls it inside its own transaction).
// Every reference to `fromId` moves to `intoId`: parties — records.party_id (deleted
// records too), loans.party_id, templates' draft.party_id, cars' car.buyer_id; purposes —
// records.purpose_id, draft.purpose_id; tags — records.tag_ids (no duplicates),
// draft.tag_ids. Records keep updated_at; each changed row gets a 'merge' audit row.
// → { records: [ids], templates: count, loans: count, cars: count }
export async function reassignRefs(table, fromId, intoId) {
  const field = MERGE_SCOPES[table];
  if (!field) throw new LedgerError('Объединять можно только «кому и от кого», «за что» и метки', { code: 'invalid' });
  if (!fromId || !intoId) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
  return write(MERGE_TABLES, async () => {
    const moved = { records: [], templates: 0, loans: 0, cars: 0 };
    const swapTags = (ids) => [...new Set((ids ?? []).map((tag) => (tag === fromId ? intoId : tag)))];
    const rows = await db.records.where(field).equals(fromId).toArray();
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const after = { ...row, [field]: table === 'tags' ? swapTags(row.tag_ids) : intoId };
      await db.records.put(after);
      await writeAudit('records', row.id, 'merge', row, after);
      moved.records.push(row.id);
    }
    for (const template of await db.templates.toArray()) {
      const draft = template.draft ?? {};
      let next = null;
      if (table === 'tags' && Array.isArray(draft.tag_ids) && draft.tag_ids.includes(fromId)) next = { ...draft, tag_ids: swapTags(draft.tag_ids) };
      else if (table !== 'tags' && draft[field] === fromId) next = { ...draft, [field]: intoId };
      if (!next) continue;
      await updateRow('templates', template.id, { draft: next }, 'merge');
      moved.templates += 1;
    }
    if (table === 'parties') {
      for (const loan of await db.loans.where('party_id').equals(fromId).toArray()) {
        await updateRow('loans', loan.id, { party_id: intoId }, 'merge');
        moved.loans += 1;
      }
      for (const car of await db.wallets.where('kind').equals('car').toArray()) {
        if (car.car?.buyer_id !== fromId) continue;
        await updateRow('wallets', car.id, { car: { ...car.car, buyer_id: intoId } }, 'merge');
        moved.cars += 1;
      }
    }
    return moved;
  }, (moved) => moved.records);
}

// The car's object changes (SPEC §8.3 «Машины в справочниках»; dict.setCarObject calls
// it inside its own transaction, together with the car card). The records this file
// would re-derive on their next save (checkRecord: a car_field category takes the car's
// object) move now: car_id = carId, a car_field category, object_id = fromObjectId (null
// too), deleted ones included. Each gets toObjectId with updated_at and a 'car-object'
// audit row; numbers stay. dependent: the records of the car's own wallet — flatten
// reads the car's object for «Разница по бартеру» (pivot.js), so the store recomputes
// them. → { moved: [{ before, after }], dependent: [ids] }
export async function moveCarRecords(carId, fromObjectId, toObjectId) {
  if (!carId || !toObjectId) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
  const from = fromObjectId ?? null;
  return write(RECORD_TABLES, async () => {
    const carFields = new Set((await db.categories.toArray()).filter((row) => row.car_field).map((row) => row.id));
    const moved = [];
    if (from !== toObjectId) {
      for (const row of await db.records.where('car_id').equals(carId).toArray()) {
        if (!carFields.has(row.category_id) || (row.object_id ?? null) !== from) continue;
        moved.push({ before: row, after: await updateRow('records', row.id, { object_id: toObjectId }, 'car-object') });
      }
    }
    const dependent = await db.records.where('wallet_id').equals(carId).primaryKeys();
    return { moved, dependent };
  }, ({ moved, dependent }) => [...moved.map(({ after }) => after.id), ...dependent]);
}

// Same stored row: every field equal (JSON per value, rows are plain data).
function sameRow(a, b) {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => sameValue(a[key], b[key]));
}

// Undo of moveCarRecords (the toast «Отменить»): every moved record back exactly as it
// was (same updated_at) with an 'undo' audit row. A record changed since (edited,
// deleted, restored) → 'stale' and nothing changes: the undo is all or nothing.
// → ids of the records put back
export async function undoCarRecords(moved = []) {
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const current = [];
    for (const { before, after } of moved) {
      const row = await db.records.get(before.id);
      if (!sameRow(row, after)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
      current.push(row);
    }
    for (const [index, { before }] of moved.entries()) {
      await db.records.put(before);
      await writeAudit('records', before.id, 'undo', current[index], before);
    }
    return moved.map(({ before }) => before.id);
  }, (ids) => ids);
}

// Templates (regular payments, SPEC §7.7; stage-6 plan §3.3) ----------------------------

// Scope of every template write: the template, a record it links, the rows its draft
// points at and the log (undos add settings: checkStarted).
export const TEMPLATE_TABLES = ['templates', 'records', 'wallets', 'categories', 'parties', 'objects', 'purposes', 'tags', 'audit_log'];
const TEMPLATE_UNDO_TABLES = [...TEMPLATE_TABLES, 'settings'];
// What updateTemplate changes (skipped and deleted_at have their own writers).
export const TEMPLATE_FIELDS = ['title', 'day', 'draft', 'amount_fixed', 'start_month', 'end_month', 'active'];
const TEMPLATE_TITLE_MAX = 60;
const SKIP_REASON_MAX = 80;
const TEMPLATE_KINDS = new Set(['out', 'in', 'move']);
// Categories a template never takes: the app's own (openings, corrections, loans, cars).
const TEMPLATE_SERVICE = new Set(['opening', 'adjustment', 'loan', 'loan_interest', 'car_income']);
const DRAFT_KEYS = ['kind', 'wallet_id', 'to_wallet_id', 'currency', 'to_currency', 'amount', 'category_id', 'purpose_id', 'party_id',
  'object_id', 'car_id', 'tag_ids', 'note'];
const DRAFT_DEFAULTS = { currency: 'KGS', tag_ids: [], note: '' };
const TEMPLATE_TEXT = {
  kind: 'Регулярным бывает расход, приход, перевод и «Выдать»',
  car: 'Регулярный не бывает из машины или в машину',
  stale: 'Регулярный уже изменён — отменять нечего',
  notSkipped: 'Этот месяц не пропущен',
  linked: 'Запись уже оплата регулярного',
};

// The template draft of a record (stage-6 plan §3.3; «Повторять каждый месяц», «Как в
// последней оплате»): its kind, wallets, currencies, amount and the layers; a «Выдать» is
// a move to a person. Every key present, missing ones null (tag_ids [], note '').
export function templateDraftOf(record) {
  const move = record?.kind === 'move';
  return {
    kind: record?.kind ?? null,
    wallet_id: record?.wallet_id ?? null,
    to_wallet_id: move ? record.to_wallet_id ?? null : null,
    currency: record?.currency ?? 'KGS',
    to_currency: move ? record.to_currency ?? record.currency ?? null : null,
    amount: record?.amount ?? null,
    category_id: record?.category_id ?? null,
    purpose_id: record?.purpose_id ?? null,
    party_id: record?.party_id ?? null,
    object_id: record?.object_id ?? null,
    car_id: record?.car_id ?? null,
    tag_ids: [...(record?.tag_ids ?? [])],
    note: record?.note ?? '',
  };
}

// Whether two template drafts are the same, key by key (a missing key counts as its
// default): the seed and the 1.7.x import write drafts with fewer keys or another order.
export function sameTemplateDraft(a, b) {
  return DRAFT_KEYS.every((key) => sameValue(a?.[key] ?? DRAFT_DEFAULTS[key] ?? null, b?.[key] ?? DRAFT_DEFAULTS[key] ?? null));
}

// Pure. The fields of a template (stage-6 plan §3.3): title 1–60 characters (clean), day
// 1–31, start_month 'YYYY-MM', end_month null or not before start_month, amount_fixed and
// active booleans, the draft: kind out / in / move without a debt, wallet (and the «куда»
// of a move) existing and not a car, an existing category of the kind that is not the
// app's own (in / out), a known currency, amount > 0 when fixed (≥ 0 or null when
// approximate). refs: wallets and categories the draft points at. partial (updates): only
// the keys present are checked; stored (the template row) completes the month order and
// the amount rule. → { ok, errors: [{ code, field, message }], fields /* the clean ones */ }
export function checkTemplate(fields, { refs = makeRefs(), partial = false, stored = null } = {}) {
  const input = fields ?? {};
  const errors = [];
  const fail = (code, field, message) => {
    if (!errors.some((error) => error.field === field)) errors.push({ code, field, message });
  };
  const has = (key) => !partial || Object.hasOwn(input, key);
  const clean = {};
  if (has('title')) {
    clean.title = cleanName(input.title);
    if (!clean.title) fail('name-empty', 'title', 'Введите название');
    else if (clean.title.length > TEMPLATE_TITLE_MAX) fail('name-long', 'title', `Не длиннее ${TEMPLATE_TITLE_MAX} знаков`);
  }
  if (has('day')) {
    clean.day = input.day;
    if (!Number.isSafeInteger(input.day) || input.day < 1 || input.day > 31) fail('bad-day', 'day', 'Число месяца — от 1 до 31');
  }
  if (has('start_month')) {
    clean.start_month = input.start_month;
    if (!isMonth(input.start_month)) fail('bad-month', 'start_month', 'Неверный месяц');
  }
  if (has('end_month')) {
    clean.end_month = input.end_month ?? null;
    if (clean.end_month !== null && !isMonth(clean.end_month)) fail('bad-month', 'end_month', 'Неверный месяц');
  }
  const start = Object.hasOwn(clean, 'start_month') ? clean.start_month : stored?.start_month;
  const end = Object.hasOwn(clean, 'end_month') ? clean.end_month : stored?.end_month ?? null;
  if (isMonth(start) && isMonth(end) && end < start) fail('bad-month', 'end_month', '«По месяц» — не раньше «С месяца»');
  if (has('amount_fixed')) {
    clean.amount_fixed = input.amount_fixed;
    if (typeof input.amount_fixed !== 'boolean') fail('invalid', 'amount_fixed', 'Выберите: сумма точная или примерная');
  }
  if (partial && Object.hasOwn(input, 'active')) {
    clean.active = input.active;
    if (typeof input.active !== 'boolean') fail('invalid', 'active', 'Неверное значение');
  }
  if (has('draft')) clean.draft = checkTemplateDraft(input.draft, refs, fail);
  // The amount follows «точная / примерная»: checked when either of them is set.
  if (has('draft') || has('amount_fixed')) {
    const draft = Object.hasOwn(clean, 'draft') ? clean.draft : stored?.draft;
    const fixed = Object.hasOwn(clean, 'amount_fixed') ? clean.amount_fixed : stored?.amount_fixed ?? true;
    const amount = draft?.amount ?? null;
    const ok = fixed ? isPositiveInteger(amount) : amount === null || (Number.isSafeInteger(amount) && amount >= 0);
    if (draft && !ok) fail('bad-amount', 'amount', 'Введите сумму');
  }
  return { ok: errors.length === 0, errors, fields: clean };
}

// The draft part of checkTemplate. → the draft with every key (templateDraftOf's shape).
function checkTemplateDraft(draft, refs, fail) {
  if (!draft || typeof draft !== 'object') {
    fail('template-kind', 'draft', TEMPLATE_TEXT.kind);
    return null;
  }
  const clean = { ...templateDraftOf(draft), note: String(draft.note ?? '').trim() };
  if (!TEMPLATE_KINDS.has(draft.kind) || draft.debt) fail('template-kind', 'draft', TEMPLATE_TEXT.kind);
  if (!CODES.has(clean.currency)) fail('bad-currency', 'currency', 'Неизвестная валюта');
  const walletOf = (id) => (id ? refs.walletById?.get(id) ?? null : null);
  const wallet = walletOf(clean.wallet_id);
  if (!clean.wallet_id) fail('need-wallet', 'wallet', draft.kind === 'move' ? 'Выберите, откуда' : 'Выберите кошелёк');
  else if (!wallet) fail('not-found', 'wallet', MESSAGES.notFound);
  else if (wallet.kind === 'car') fail('template-car', 'wallet', TEMPLATE_TEXT.car);
  if (draft.kind === 'move') {
    const to = walletOf(clean.to_wallet_id);
    if (!clean.to_wallet_id) fail('need-to-wallet', 'to_wallet', 'Выберите, куда');
    else if (!to) fail('not-found', 'to_wallet', MESSAGES.notFound);
    else if (to.kind === 'car') fail('template-car', 'to_wallet', TEMPLATE_TEXT.car);
    if (!CODES.has(clean.to_currency)) fail('bad-currency', 'to_currency', 'Неизвестная валюта');
  } else if (TEMPLATE_KINDS.has(draft.kind)) {
    const category = clean.category_id ? refs.categoryById?.get(clean.category_id) ?? null : null;
    if (!clean.category_id) fail('need-category', 'category', 'Выберите категорию');
    else if (!category) fail('not-found', 'category', MESSAGES.notFound);
    else if (category.kind !== draft.kind) fail('wrong-category', 'category', 'Категория не подходит к записи');
    else if (TEMPLATE_SERVICE.has(category.code)) fail('service-category', 'category', 'Эту категорию приложение ставит само');
  }
  if (clean.note.length > LIMITS.note) fail('long-note', 'note', `Заметка — не длиннее ${LIMITS.note} знаков`);
  return clean;
}

// Refs of the rows a template draft points at (inside the writer's transaction).
async function templateRefs(draft) {
  const wallets = (await db.wallets.bulkGet(idList(draft?.wallet_id, draft?.to_wallet_id))).filter(Boolean);
  const categories = (await db.categories.bulkGet(idList(draft?.category_id))).filter(Boolean);
  return makeRefs({ wallets, categories });
}

async function liveTemplate(id) {
  const template = id ? await db.templates.get(id) : null;
  if (!template) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
  if (template.deleted_at) throw new LedgerError(MESSAGES.templateDeleted, { code: 'deleted' });
  return template;
}

// The live records paying a template (any month), by the [template_id+period] index.
async function templatePayments(templateId) {
  const rows = await db.records.where('[template_id+period]').between([templateId, Dexie.minKey], [templateId, Dexie.maxKey], true, true).toArray();
  return rows.filter(isLive);
}

const announced = (result) => Boolean(result?.before);

// «Повторять каждый месяц» (a record's card) and «Новый регулярный» (the form). fields:
// title, day, draft, amount_fixed, start_month, end_month (checkTemplate). A new row,
// active, nothing skipped. linkRecordId: that record (live, not a payment yet, its draft
// a template's) becomes the payment of its own month in the same transaction. Audit of
// both. → { template, linked: { before, after } | null }
export async function addTemplate(fields, { linkRecordId = null } = {}) {
  return write(TEMPLATE_TABLES, async () => {
    const { errors, fields: clean } = checkTemplate(fields, { refs: await templateRefs(fields?.draft) });
    if (errors.length) throw firstError(errors);
    let record = null;
    if (linkRecordId) {
      record = await liveRecord(linkRecordId);
      if (record.template_id) throw new LedgerError(TEMPLATE_TEXT.linked, { code: 'invalid', field: 'template' });
      if (record.debt) throw new LedgerError(TEMPLATE_TEXT.kind, { code: 'template-kind', field: 'draft' });
      const draft = templateDraftOf(record);
      const own = checkTemplate({ draft }, { refs: await templateRefs(draft), partial: true, stored: { amount_fixed: true } });
      if (!own.ok) throw firstError(own.errors);
    }
    const template = await insertRow('templates', {
      title: clean.title,
      day: clean.day,
      draft: clean.draft,
      amount_fixed: clean.amount_fixed,
      start_month: clean.start_month,
      end_month: clean.end_month,
      active: true,
      skipped: [],
      deleted_at: null,
      import_ref: null,
    });
    const linked = record
      ? { before: record, after: await updateRow('records', record.id, { template_id: template.id, period: record.date.slice(0, 7) }) }
      : null;
    return { template, linked };
  }, ({ linked }) => (linked ? [linked.after.id] : []), { always: true });
}

// «Отменить» of addTemplate: the row is deleted (it existed seconds; audit 'undo') and the
// linked record goes back to linked.before. A record paying the template meanwhile, or
// the linked record changed since → 'stale', nothing changes. Gone already → nothing.
export async function undoAddTemplate({ template = null, linked = null } = {}) {
  let ids = [];
  return write(TEMPLATE_UNDO_TABLES, async () => {
    await checkStarted();
    const current = template?.id ? await db.templates.get(template.id) : null;
    if (current && (await templatePayments(current.id)).some((row) => row.id !== linked?.after?.id)) {
      throw new LedgerError(TEMPLATE_TEXT.stale, { code: 'stale' });
    }
    const record = linked ? await db.records.get(linked.after.id) : null;
    if (linked && current && !sameRow(record, linked.after)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    if (!current) return null;
    await db.templates.delete(current.id);
    await writeAudit('templates', current.id, 'undo', current, null);
    if (linked) {
      await db.records.put(linked.before);
      await writeAudit('records', linked.before.id, 'undo', record, linked.before);
      ids = [linked.before.id];
    }
    return null;
  }, () => ids, { always: true });
}

// A template's own fields (TEMPLATE_FIELDS; the partial check of checkTemplate). Nothing
// changed → before: null. → { template, before }
export async function updateTemplate(id, changes = {}) {
  const unknown = Object.keys(changes ?? {}).filter((key) => !TEMPLATE_FIELDS.includes(key));
  if (unknown.length) throw new LedgerError('Это поле здесь не меняется', { code: 'invalid', field: unknown[0] });
  return write(TEMPLATE_TABLES, async () => {
    const current = await liveTemplate(id);
    const refs = Object.hasOwn(changes, 'draft') ? await templateRefs(changes.draft) : makeRefs();
    const { errors, fields } = checkTemplate(changes, { refs, partial: true, stored: current });
    if (errors.length) throw firstError(errors);
    const diff = Object.fromEntries(Object.entries(fields).filter(([field, value]) => !sameValue(value, current[field])));
    if (!Object.keys(diff).length) return { template: current, before: null };
    return { template: await updateRow('templates', id, diff), before: current };
  }, () => [], { always: announced });
}

// «Отменить» of updateTemplate, a skip, an unskip, a reason, a delete or a restore:
// `before` comes back exactly (audit 'undo') if the stored row is still `after`, else
// 'stale' and nothing changes. → template
export async function undoTemplate(before, { after = null } = {}) {
  return write(TEMPLATE_UNDO_TABLES, async () => {
    await checkStarted();
    const current = before?.id ? await db.templates.get(before.id) : null;
    if (!current || (after && !sameRow(current, after))) throw new LedgerError(TEMPLATE_TEXT.stale, { code: 'stale' });
    await db.templates.put(before);
    await writeAudit('templates', before.id, 'undo', current, before);
    return before;
  }, () => [], { always: true });
}

// «Удалить» of a template: soft (deleted_at); its payments keep template_id. Deleted
// already → before: null. → { template, before }
export async function deleteTemplate(id) {
  return write(TEMPLATE_TABLES, async () => {
    const current = id ? await db.templates.get(id) : null;
    if (!current) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (current.deleted_at) return { template: current, before: null };
    return { template: await updateRow('templates', id, { deleted_at: nowIso() }, 'delete'), before: current };
  }, () => [], { always: announced });
}

// The draft ids that still exist (a deleted template does not keep a directory row from
// being deleted, dict.whereUsed): gone ones become null, gone tags drop out.
async function liveDraft(draft) {
  if (!draft || typeof draft !== 'object') return draft;
  const next = { ...draft };
  const keep = async (key, table) => {
    if (next[key] && !(await db.table(table).get(next[key]))) next[key] = null;
  };
  for (const key of ['wallet_id', 'to_wallet_id', 'car_id']) await keep(key, 'wallets');
  await keep('category_id', 'categories');
  await keep('purpose_id', 'purposes');
  await keep('party_id', 'parties');
  await keep('object_id', 'objects');
  if (Array.isArray(next.tag_ids)) next.tag_ids = (await db.tags.bulkGet(next.tag_ids)).filter(Boolean).map((row) => row.id);
  return next;
}

// Back from deleted (the toast «Отменить» goes through undoTemplate; this is the plain
// «Вернуть»): deleted_at null, the draft's gone ids null. Live already → before: null.
// → { template, before }
export async function restoreTemplate(id) {
  return write(TEMPLATE_TABLES, async () => {
    const current = id ? await db.templates.get(id) : null;
    if (!current) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (!current.deleted_at) return { template: current, before: null };
    const draft = await liveDraft(current.draft);
    const changes = sameValue(draft, current.draft) ? { deleted_at: null } : { deleted_at: null, draft };
    return { template: await updateRow('templates', id, changes, 'restore'), before: current };
  }, () => [], { always: announced });
}

function checkPeriodArg(period) {
  if (!isMonth(period)) throw new LedgerError(MESSAGES.templateMonth, { code: 'template', field: 'period' });
}

function checkReason(reason) {
  const text = cleanName(reason ?? '');
  if (text.length > SKIP_REASON_MAX) throw new LedgerError(`Не длиннее ${SKIP_REASON_MAX} знаков`, { code: 'name-long', field: 'reason' });
  return text;
}

const skippedOf = (template) => (Array.isArray(template.skipped) ? template.skipped : []);
const byPeriod = (a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0);

// «Пропустить» a month (SPEC §7.7): one entry per period, the reason optional (≤ 80).
// Skipped already → before: null. → { template, before }
export async function skipPeriod(id, period, reason = '') {
  checkPeriodArg(period);
  const text = checkReason(reason);
  return write(TEMPLATE_TABLES, async () => {
    const current = await liveTemplate(id);
    const skipped = skippedOf(current);
    if (skipped.some((entry) => entry.period === period)) return { template: current, before: null };
    const next = [...skipped, { period, reason: text }].sort(byPeriod);
    return { template: await updateRow('templates', id, { skipped: next }, 'skip'), before: current };
  }, () => [], { always: announced });
}

// «Вернуть» a skipped month. Not skipped → before: null. → { template, before }
export async function unskipPeriod(id, period) {
  checkPeriodArg(period);
  return write(TEMPLATE_TABLES, async () => {
    const current = await liveTemplate(id);
    const skipped = skippedOf(current);
    if (!skipped.some((entry) => entry.period === period)) return { template: current, before: null };
    const next = skipped.filter((entry) => entry.period !== period);
    return { template: await updateRow('templates', id, { skipped: next }, 'unskip'), before: current };
  }, () => [], { always: announced });
}

// «Причина» of a skipped month (≤ 80, empty allowed). Not skipped → 'not-found'; the same
// reason → before: null. → { template, before }
export async function setSkipReason(id, period, reason = '') {
  checkPeriodArg(period);
  const text = checkReason(reason);
  return write(TEMPLATE_TABLES, async () => {
    const current = await liveTemplate(id);
    const skipped = skippedOf(current);
    const entry = skipped.find((item) => item.period === period);
    if (!entry) throw new LedgerError(TEMPLATE_TEXT.notSkipped, { code: 'not-found', field: 'period' });
    if ((entry.reason ?? '') === text) return { template: current, before: null };
    const next = skipped.map((item) => (item.period === period ? { ...item, reason: text } : item));
    return { template: await updateRow('templates', id, { skipped: next }, 'skip-reason'), before: current };
  }, () => [], { always: announced });
}

// Rates (SPEC §4.3) ---------------------------------------------------------------

const PROTECTED_RATE = 'Этот курс записан обменом или переносом';

function checkRateFields({ currency, date, rate }, today) {
  checkCurrency(currency);
  if (currency === 'KGS') throw new LedgerError('У сома курса нет', { code: 'bad-currency', field: 'currency' });
  checkDate(date, today);
  if (!isPositiveInteger(rate)) throw new LedgerError('Введите курс', { code: 'bad-amount', field: 'rate' });
}

async function typedRateOn(currency, date) {
  const rows = await db.rates.where('[currency+date]').equals([currency, date]).toArray();
  return rows.filter((row) => row.source === 'typed');
}

// A typed rate of a currency on a date: the typed row of that day is changed, else a
// new row is added. Records keep their own rate (invariant 2).
export async function setRate({ currency, date, rate }, { today = todayIso() } = {}) {
  checkRateFields({ currency, date, rate }, today);
  return db.transaction('rw', db.rates, db.audit_log, async () => {
    const [existing] = await typedRateOn(currency, date);
    if (existing) return existing.rate === rate ? existing : updateRow('rates', existing.id, { rate });
    return insertRow('rates', { currency, date, rate, source: 'typed' });
  });
}

async function typedRate(id) {
  const row = await db.rates.get(id);
  if (!row) throw new LedgerError('Курс не найден', { code: 'not-found' });
  if (row.source !== 'typed') throw new LedgerError(PROTECTED_RATE, { code: 'protected' });
  return row;
}

// changes: { date?, rate? }. Moving onto a date that already has another typed rate of
// the currency → 'rate-exists'.
export async function updateRate(id, changes, { today = todayIso() } = {}) {
  const unknown = Object.keys(changes ?? {}).filter((key) => key !== 'date' && key !== 'rate');
  if (unknown.length) throw new LedgerError('У курса меняются только дата и курс', { code: 'invalid' });
  return db.transaction('rw', db.rates, db.audit_log, async () => {
    const row = await typedRate(id);
    const next = { date: changes.date ?? row.date, rate: changes.rate ?? row.rate };
    checkRateFields({ currency: row.currency, ...next }, today);
    if (next.date !== row.date) {
      const others = (await typedRateOn(row.currency, next.date)).filter((other) => other.id !== id);
      if (others.length) throw new LedgerError('На эту дату уже есть курс — измените его', { code: 'rate-exists', field: 'date' });
    }
    if (next.date === row.date && next.rate === row.rate) return row;
    return updateRow('rates', id, next);
  });
}

// Removes a typed rate; returns the row for restoreRate (undo).
export async function deleteRate(id) {
  return db.transaction('rw', db.rates, db.audit_log, async () => {
    const row = await typedRate(id);
    await db.rates.delete(id);
    await writeAudit('rates', id, 'delete', row, null);
    return row;
  });
}

// Undo of deleteRate: the same row with the same id. A typed rate added meanwhile on
// that day → 'rate-exists', nothing changes.
export async function restoreRate(row) {
  return db.transaction('rw', db.rates, db.audit_log, db.settings, async () => {
    await checkStarted();
    const present = await db.rates.get(row.id);
    if (present) return present;
    if ((await typedRateOn(row.currency, row.date)).length) {
      throw new LedgerError('На эту дату уже есть курс — измените его', { code: 'rate-exists', field: 'date' });
    }
    await db.rates.add(row);
    await writeAudit('rates', row.id, 'restore', null, row);
    return row;
  });
}

// Settings ------------------------------------------------------------------------

// Changes the single settings row (with its audit entry). Unknown keys and bad values
// are refused; company is stored clean and not longer than a name.
export async function updateSettings(changes) {
  const clean = { ...changes };
  for (const [key, value] of Object.entries(clean)) {
    const rule = SETTING_RULES[key];
    if (!rule) throw new LedgerError(`Неизвестная настройка: ${key}`, { code: 'invalid', field: key });
    if (!rule(value)) throw new LedgerError('Неверное значение настройки', { code: 'invalid', field: key });
  }
  if ('company' in clean) {
    clean.company = cleanName(clean.company);
    if (clean.company.length > LIMITS.name) {
      throw new LedgerError(`Не длиннее ${LIMITS.name} знаков`, { code: 'name-long', field: 'company' });
    }
  }
  return db.transaction('rw', db.settings, db.audit_log, async () => {
    const row = await getSettings();
    if (!row) throw new LedgerError('Настройки не найдены', { code: 'not-found' });
    return updateRow('settings', row.id, clean);
  });
}
