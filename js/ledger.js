// The only place that writes records and rates and checks them (SPEC §7.2, invariant 4).
// Every write runs in one db.transaction('rw', …) together with its audit_log row
// (invariant 5). Called inside an outer rw transaction whose scope covers the tables,
// Dexie runs these in the outer one, so startApp, addWallet and saveDraft stay atomic.
// Once the OUTERMOST transaction has committed, the writer tells js/changes.js which
// records changed (the store and the screens re-read them).
import { Dexie, db, getSettings, insertRow, nowIso, updateRow, writeAudit } from './db.js';
import { recordsChanged } from './changes.js';
import { canEditInForm } from './describe.js';
import { makeRefs } from './refs.js';
import { cleanName, findSimilar, LIMITS } from './names.js';
import { SETTING_RULES, isIsoDate } from './settings-rules.js';
import {
  CURRENCIES, RATE_ONE, computeAmountKgs, computeRates, currencyInfo, formatDate, formatMoney, formatRate, rateOn, todayIso,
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

// Scope of every record write: the record, its rate, the rows it points at and the log.
export const RECORD_TABLES = ['records', 'rates', 'wallets', 'categories', 'parties', 'objects', 'purposes', 'tags', 'loans', 'audit_log'];
// Scope of a merge of directory rows (dict.mergeEntry → reassignRefs): templates point at rows too.
export const MERGE_TABLES = [...RECORD_TABLES, 'templates'];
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
// transaction, after it committed — the changed record ids for js/changes.js.
async function write(tables, body, changedIds = () => []) {
  let result;
  try {
    result = await db.transaction('rw', tables, body);
  } catch (error) {
    throw toLedgerError(error);
  }
  if (!Dexie.currentTransaction) {
    const ids = changedIds(result);
    if (ids?.length) recordsChanged(ids);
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
    if (wallet.kind === 'car') throw new LedgerError('Записи машин появятся на этапе 6', { code: 'invalid', field: 'wallet' });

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
// «Заём» until stage 5; «Машина по бартеру» only comes from «Получили машину» (stage 6).
const SERVICE_IN = new Set(['opening', 'adjustment', 'car_income', 'loan']);
const LATER_DEBTS = new Set(['pay', 'refund', 'borrow', 'repay']);
const KINDS = new Set(['in', 'out', 'move']);

const MESSAGES = {
  notFound: 'Не найдено',
  deleted: 'Запись удалена — сначала верните её',
  notEditable: 'Эту запись форма пока не меняет',
  undoStale: 'Запись уже изменена — отменять нечего',
};

const hasName = (entry) => Boolean(cleanName(entry?.name));

// A wallet name read as plural («Наличные») takes «уйдут», others «уйдёт».
const goes = (name) => (/(ые|ие)$/i.test(cleanName(name)) ? 'уйдут' : 'уйдёт');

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
// saveRecord / updateRecord. ctx: { today, refs, balanceAt?, excludeId? }; balanceAt
// (walletId, currency, date, { excludeId }) → integer | null, the balance at the END of
// the date. Names still pending in draft.new_names count as chosen (saveDraft creates
// them before the record). → { errors, warnings, fields } — fields: what to write, null
// while there are errors.
export function checkRecord(draft, ctx = {}) {
  const { today = todayIso(), refs = makeRefs(), balanceAt = null } = ctx;
  const excludeId = ctx.excludeId ?? draft?.id ?? null;
  const errors = [];
  const warnings = [];
  const fail = (code, field, message) => {
    if (field && errors.some((error) => error.field === field)) return;
    errors.push({ code, field, message });
  };
  // extra: { lead, amount } where the amount must stay readable on one cut line (the form
  // with its keypad open shows the lead cut and the amount whole).
  const warn = (code, field, message, extra = null) => warnings.push({ code, field, message, ...extra });
  const result = () => ({ errors, warnings, fields: errors.length ? null : fields });
  let fields = null;

  const kind = draft?.kind;
  if (!KINDS.has(kind)) {
    fail('invalid', 'kind', 'Неизвестный вид записи');
    return result();
  }
  const debt = draft.debt || null; // the form's «Оплачено» may come as false
  if (LATER_DEBTS.has(debt)) fail('later-stage', 'kind', 'Такая запись появится на этапе 5');
  else if (debt !== null && !(debt === 'credit' && kind === 'out')) fail('invalid', 'debt', 'Неизвестный вид долга');
  const credit = kind === 'out' && debt === 'credit';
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
  let qty = draft.qty ?? null;
  if (qty === 0) qty = null;
  if (qty !== null && !isPositiveInteger(qty)) fail('invalid', 'qty', 'Неверное количество');
  const tagIds = [...new Set(Array.isArray(draft.tag_ids) ? draft.tag_ids : [])];
  if (tagIds.some((id) => !refs.tagById.has(id))) fail('not-found', 'tags', MESSAGES.notFound);

  // Wallets.
  const walletOf = (id) => (id ? refs.walletById.get(id) ?? null : null);
  const walletId = credit ? null : draft.wallet_id ?? null;
  const wallet = walletOf(walletId);
  if (!credit) {
    if (!walletId) fail('need-wallet', 'wallet', kind === 'move' ? 'Выберите, откуда' : 'Выберите кошелёк');
    else if (!wallet) fail('not-found', 'wallet', MESSAGES.notFound);
    else if (wallet.kind === 'car') fail('car-later', 'wallet', 'Записи машин появятся на этапе 6');
  }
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
    else if (toWallet?.kind === 'car') fail('car-later', 'to_wallet', 'Записи машин появятся на этапе 6');
    if (!CODES.has(toCurrency)) fail('bad-currency', 'to_currency', 'Неизвестная валюта');
    if (walletId && walletId === toWalletId && toCurrency === currency) fail('same-wallet', 'to_wallet', 'Откуда и куда совпадают');
    if (!isPositiveInteger(toAmount)) fail('bad-to-amount', 'to_amount', 'Введите, сколько получено');
  }

  // Category, кто, object or car, «за что».
  let categoryId = null;
  let partyId = draft.party_id ?? null;
  let objectId = null;
  let purposeId = null;
  let carId = null;
  if (partyId && !refs.partyById.has(partyId)) fail('not-found', 'party', MESSAGES.notFound);
  const partyChosen = Boolean(partyId) || hasName(pending.party);
  if (kind === 'out' || kind === 'in') {
    categoryId = draft.category_id ?? null;
    const category = categoryId ? refs.categoryById.get(categoryId) ?? null : null;
    if (!categoryId) fail('need-category', 'category', 'Выберите категорию');
    else if (!category) fail('not-found', 'category', MESSAGES.notFound);
    else if (category.kind !== kind) fail('wrong-category', 'category', 'Категория не подходит к записи');
    else if ((kind === 'out' ? SERVICE_OUT : SERVICE_IN).has(category.code)) {
      fail('service-category', 'category', 'Эту категорию приложение ставит само');
    }

    if ((category?.party_required || credit) && !partyChosen) {
      const message = credit ? 'Выберите, у кого в долг' : kind === 'out' ? 'Выберите, кому' : 'Выберите, от кого';
      fail('need-party', 'party', message);
    }

    objectId = draft.object_id ?? null;
    if (category?.car_field) {
      carId = draft.car_id ?? null;
      const car = walletOf(carId);
      if (!carId) fail('need-car', 'object', 'Выберите машину');
      else if (car?.kind !== 'car') fail('not-found', 'object', MESSAGES.notFound);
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
    } else if (hasName(pending.purpose) && category && !fits(pending.purpose.category_id)) {
      fail('wrong-purpose', 'purpose', 'Это «за что» из другой категории');
    }
  }

  // Rate (stage-3 plan 4.2.1 «Which rate the ledger takes»).
  const exchange = kind === 'move' && toCurrency !== currency;
  const somExchange = exchange && (currency === 'KGS' || toCurrency === 'KGS');
  const ownRates = excludeId ? refs.rates.filter((row) => row.record_id !== excludeId) : refs.rates;
  let rate = null;
  let rateTyped = false;
  if (currency === 'KGS' || !currencyOk) rate = RATE_ONE;
  else if (somExchange) rate = null;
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
  if (amountOk && currencyOk && (kind !== 'move' || (isPositiveInteger(toAmount) && CODES.has(toCurrency))) && (rate || somExchange)) {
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

  if (computed && dateOk) {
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

  if (kind === 'move' && !exchange && isPositiveInteger(toAmount) && amountOk && toAmount > amount) {
    warn('more-received', 'to_amount', 'Получено больше, чем списано');
  }

  if (computed) {
    fields = {
      kind,
      debt: credit ? 'credit' : null,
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
    };
  } else if (!errors.length) {
    fail('invalid', null, 'Запись не сложилась — проверьте поля');
  }
  return result();
}

const firstError = (errors) => {
  const [error] = errors;
  return new LedgerError(error.message, { code: error.code, field: error.field });
};

const hasPendingNames = (names) => Boolean(names) && (hasName(names.party) || hasName(names.purpose) || hasName(names.person)
  || (names.tags ?? []).some(hasName));

const idList = (...ids) => [...new Set(ids.flat().filter((id) => typeof id === 'string' && id))];

// Refs of the rows a draft points at, read inside the writer's transaction, and every
// rate of its currencies (no scan of records: SPEC §12, save ≤ 100 ms).
async function draftRefs(draft) {
  const wallets = (await db.wallets.bulkGet(idList(draft.wallet_id, draft.to_wallet_id, draft.car_id))).filter(Boolean);
  const purposes = (await db.purposes.bulkGet(idList(draft.purpose_id))).filter(Boolean);
  const categories = (await db.categories.bulkGet(idList(draft.category_id, purposes.map((row) => row.category_id)))).filter(Boolean);
  const parties = (await db.parties.bulkGet(idList(draft.party_id))).filter(Boolean);
  const objects = (await db.objects.bulkGet(idList(draft.object_id))).filter(Boolean);
  const tags = (await db.tags.bulkGet(idList(Array.isArray(draft.tag_ids) ? draft.tag_ids : []))).filter(Boolean);
  // rateOn looks only at dates up to the record's own.
  const currencies = [...new Set([draft.currency, draft.to_currency].filter((code) => CODES.has(code) && code !== 'KGS'))];
  const upTo = isIsoDate(draft.date) ? draft.date : Dexie.maxKey;
  const rates = [];
  for (const code of currencies) {
    rates.push(...await db.rates.where('[currency+date]').between([code, Dexie.minKey], [code, upTo], true, true).toArray());
  }
  return makeRefs({ wallets, categories, purposes, parties, objects, tags, rates });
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

// A new record from the form (no draft.id; pending new names go through save.js
// saveDraft). Refs of the referenced rows and the rates of its currencies are read
// inside the transaction, then checkRecord; the first error is thrown as LedgerError.
// A typed rate → «Курсы»; the record (number = max + 1); an exchange → its rate row.
// → { record, warnings } (minus warnings need opts.balanceAt).
export async function saveRecord(draft, { today = todayIso(), balanceAt = null } = {}) {
  return write(RECORD_TABLES, async () => {
    if (draft?.id) throw new LedgerError('Правка записи — через updateRecord', { code: 'invalid' });
    if (hasPendingNames(draft?.new_names)) throw new LedgerError('Новые имена сохраняет форма', { code: 'invalid' });
    const { new_names: _names, ...clean } = draft ?? {};
    const refs = await draftRefs(clean);
    const { errors, warnings, fields } = checkRecord(clean, { today, refs, balanceAt });
    if (errors.length) throw firstError(errors);
    await writeTypedRate(clean, fields, today);
    const record = await insertRow('records', recordShape({ ...fields, number: await nextNumber() }));
    await syncExchangeRate(record, null);
    return { record, warnings };
  }, ({ record }) => [record.id]);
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
  };
}

const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const MONEY_FIELDS = ['amount', 'to_amount', 'currency', 'to_currency', 'wallet_id', 'to_wallet_id'];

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
// the kind never changes. The draft is merged into the record and checked like a new
// one (without the record itself). rate, amount_kgs and to_rate are recomputed ONLY
// when amount, to_amount, currency, to_currency, the wallets or the rate changed — with
// the record's own rate unless a new one came in the draft; a changed currency never
// reuses the old rate. Nothing changed → no write, before: null. → { record, before, warnings }
export async function updateRecord(id, draft, { today = todayIso(), balanceAt = null } = {}) {
  return write(RECORD_TABLES, async () => {
    const current = await liveRecord(id);
    if (!canEditInForm(current, await draftRefs(current))) {
      throw new LedgerError(MESSAGES.notEditable, { code: 'not-editable' });
    }
    if (hasPendingNames(draft?.new_names)) throw new LedgerError('Новые имена сохраняет форма', { code: 'invalid' });
    const { new_names: _names, id: _id, ...changes } = draft ?? {};
    if (changes.kind !== undefined && changes.kind !== current.kind) {
      throw new LedgerError('Вид записи при правке не меняется — удалите её и введите заново', { code: 'invalid', field: 'kind' });
    }
    const next = { ...draftOf(current), ...changes, kind: current.kind, id };
    const newRate = changes.rate !== null && changes.rate !== undefined;
    const moneyChanged = MONEY_FIELDS.some((field) => !sameValue(next[field], current[field]))
      || (newRate && changes.rate !== current.rate);
    if (next.currency !== current.currency) next.rate = newRate ? changes.rate : null;
    else if (!newRate) next.rate = current.rate;
    if (!newRate) next.rate_typed = false;

    const refs = await draftRefs(next);
    const { errors, warnings, fields } = checkRecord(next, { today, refs, balanceAt, excludeId: id });
    if (errors.length) throw firstError(errors);
    if (!moneyChanged) Object.assign(fields, { rate: current.rate, amount_kgs: current.amount_kgs, to_rate: current.to_rate });

    const diff = {};
    for (const [field, value] of Object.entries(fields)) {
      if (!sameValue(value, current[field])) diff[field] = value;
    }
    if (!Object.keys(diff).length) return { record: current, before: null, warnings };
    await writeTypedRate(next, fields, today);
    const record = await updateRow('records', id, diff);
    await syncExchangeRate(record, current);
    return { record, before: current, warnings };
  }, ({ record, before }) => (before ? [record.id] : []));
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

// Undo of an edit (toast «Отменить»): `before` comes back exactly — same id, its own
// updated_at — with an 'undo' audit row; the exchange's rate row follows. A record
// deleted meanwhile → 'deleted' (an old toast never brings a deleted record back). → record
export async function undoUpdate(before, { after = null } = {}) {
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const current = await liveRecord(before?.id);
    // Only the version the toast belongs to is undone: a later edit (another window) is
    // never overwritten, and a row merged away since (a merge keeps updated_at) is never
    // pointed at again.
    if (after && current.updated_at !== after.updated_at) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    if (await lostReference(before)) throw new LedgerError(MESSAGES.undoStale, { code: 'stale' });
    await db.records.put(before);
    await writeAudit('records', before.id, 'undo', current, before);
    await syncExchangeRate(before, current);
    return before;
  }, (record) => [record.id]);
}

// «Удалить» (invariant 6): deleted_at and the reason, the number stays taken; an
// exchange's rate row goes. Already deleted → returned as it is. → record
export async function deleteRecord(id, { reason = '' } = {}) {
  let changed = false;
  return write(RECORD_TABLES, async () => {
    const record = id ? await db.records.get(id) : null;
    if (!record) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (record.deleted_at) return record;
    const after = { ...record, deleted_at: nowIso(), delete_reason: cleanName(reason).slice(0, LIMITS.note) || null };
    await db.records.put(after);
    await writeAudit('records', id, 'delete', record, after);
    await syncExchangeRate(after);
    changed = true;
    return after;
  }, (record) => (changed ? [record.id] : []));
}

// «Вернуть» from «Удалённые» or the toast: the same record and number back; an exchange
// gets its rate row again. Live already → returned as it is. → record
export async function restoreRecord(id) {
  let changed = false;
  return write(STARTED_TABLES, async () => {
    await checkStarted();
    const record = id ? await db.records.get(id) : null;
    if (!record) throw new LedgerError(MESSAGES.notFound, { code: 'not-found' });
    if (!record.deleted_at) return record;
    const after = { ...record, deleted_at: null, delete_reason: null };
    await db.records.put(after);
    await writeAudit('records', id, 'restore', record, after);
    await syncExchangeRate(after);
    changed = true;
    return after;
  }, (record) => (changed ? [record.id] : []));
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
