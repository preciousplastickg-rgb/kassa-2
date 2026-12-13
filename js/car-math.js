// Car rules shared by pivot.js (flatten), ledger.js (stored amount_kgs, receipt rules) and the
// form's live «Разница по бартеру» line (stage-6 plan §4.3, §2). Pure; imports only money.js.
import { rateOn, toKgs } from './money.js';

// A car sold for ANOTHER currency (EUR car → USD): the record keeps the to_currency rate the ledger wrote at save
// (SPEC §4.3 «Записи хранят свой курс»), so a rate typed later on that date does not move «Приход, сом» away from
// the stored amount_kgs. Imported records keep the stage-4 order (rates first).
function storedToRate(record) {
  return !record.import_ref && Number.isSafeInteger(record.to_rate) && record.to_rate > 0 ? record.to_rate : null;
}

// SPEC §4.4 получено_kgs and разница_по_бартеру of a move out of a car. record: the move (amount, currency,
// to_amount, to_currency, date, rate, to_rate); car: the source wallet's `car` card or null; refs: needs .rates.
export function carMoveKgs(record, car, refs) {
  const receiptRate = car?.receipt_rate ?? record.rate;
  const toCurrency = record.to_currency ?? record.currency;
  const toAmount = record.to_amount ?? 0;
  let received;
  if (toCurrency === 'KGS') received = toAmount;
  else if (toCurrency === record.currency) received = toKgs(toAmount, receiptRate);
  else received = toKgs(toAmount, storedToRate(record) ?? rateOn(refs?.rates ?? [], toCurrency, record.date)?.rate ?? record.to_rate ?? 0);
  const difference = car?.legacy ? 0 : toKgs(record.amount ?? 0, receiptRate) - received;
  return { received_kgs: received, difference_kgs: difference };
}

// The receipt of a car (plan §2): live, an `in` on a car wallet, category car_income, no «за что».
export function isCarReceipt(record, refs) {
  if (!record || record.deleted_at || record.kind !== 'in' || record.purpose_id) return false;
  if (refs?.walletById?.get(record.wallet_id)?.kind !== 'car') return false;
  return refs?.categoryById?.get(record.category_id)?.code === 'car_income';
}

// The car's receipt among `records` (any order): the earliest by (date, number); excludeId skipped.
export function carReceiptOf(records, carId, refs, { excludeId = null } = {}) {
  let found = null;
  for (const record of records) {
    if (record.wallet_id !== carId || record.id === excludeId || !isCarReceipt(record, refs)) continue;
    if (!found || record.date < found.date || (record.date === found.date && (record.number ?? 0) < (found.number ?? 0))) found = record;
  }
  return found;
}
