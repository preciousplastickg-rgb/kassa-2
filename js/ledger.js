// The only place that writes records and rates and checks them (SPEC §7.2, invariant 4).
// Every write runs in one db.transaction('rw', …) together with its audit_log row
// (invariant 5). Called inside an outer rw transaction whose scope covers the tables,
// Dexie runs these in the outer one, so startApp and addWallet stay atomic.
// Stage 2 writes plain incomes and expenses («Начальный остаток»); stage 3 extends
// insertRecord with debts, moves and the rest of §7.2.
import { Dexie, db, getSettings, insertRow, updateRow, writeAudit } from './db.js';
import { cleanName, LIMITS } from './names.js';
import { SETTING_RULES, isIsoDate } from './settings-rules.js';
import { CURRENCIES, RATE_ONE, computeAmountKgs, currencyInfo, formatDate, rateOn, todayIso } from './money.js';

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

// The generic record writer (stage 2: kind 'in' | 'out' without debt). Validates the
// date, currency, amount, wallet, category and rate, computes amount_kgs and the
// number, writes the row with its audit entry. Returns the row.
export async function insertRecord(fields, { today = todayIso() } = {}) {
  return db.transaction('rw', RECORD_TABLES, async () => {
    const record = recordShape(fields);
    if (record.kind !== 'in' && record.kind !== 'out') {
      throw new LedgerError('Такая запись появится на этапе 3', { code: 'invalid', field: 'kind' });
    }
    if (record.debt) throw new LedgerError('Долги появятся на этапе 5', { code: 'invalid', field: 'debt' });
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
    // amount × rate beyond 2^53 tyiyn (a typo of extra zeros) is refused: a float there
    // would break invariant 1 and every later backup (restore checks safe integers).
    try {
      record.amount_kgs = computeAmountKgs({ currency: record.currency, amount: record.amount, rate });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      record.amount_kgs = null;
    }
    if (!Number.isSafeInteger(record.amount_kgs)) {
      throw new LedgerError('Слишком большая сумма', { code: 'bad-amount', field: 'amount' });
    }
    record.tag_ids = Array.isArray(record.tag_ids) ? record.tag_ids : [];
    record.note = String(record.note ?? '');
    record.number = await nextNumber();
    return insertRow('records', record);
  });
}

// OpeningDraft = { currency, amount /* signed integer, minor units */, date, rate /* integer|null */, rateTyped /* bool */ }
// One «Начальный остаток» record per draft (SPEC §6.5). A typed rate is written to
// `rates` first. The record's rate: draft.rate when it is a positive integer (the rate
// the sheet showed), else the rate on the draft's date; none → 'no-rate'. A minus is
// an `out` record with |amount|, zero or plus an `in` record. Returns the records.
export async function addOpenings(walletId, drafts, { today = todayIso() } = {}) {
  return db.transaction('rw', RECORD_TABLES, async () => {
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
  });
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
