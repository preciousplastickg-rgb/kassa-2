// Cars (SPEC §7.8, §4.4; stage-6 plan §4.2): the state of every car wallet — receipt, balance,
// transfers to a contractor, money back, status — computed from the live records, never stored
// (invariant 3). Difference and costs of a car are record sums: they come from pivot over the
// flatten rows (invariant 9, carMoney / carMoneyAll), never from carStates. Pure: no database, no DOM.
import { carReceiptOf } from './car-math.js';
import { walletEffects } from './debts.js';
import { CURRENCIES, RATE_ONE, daysBetween, latestRate, toKgs } from './money.js';
import { matchRow, pivot } from './pivot.js';

export const LONG_DAYS = 60;

export const CAR_STATUS_LABELS = Object.freeze({
  none: 'Без «Получили»',
  held: 'У компании',
  transferred: 'Передана',
  closed: 'Закрыта',
  sold: 'Продана',
});

const CURRENCY_ORDER = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const currencyRank = (code) => CURRENCY_ORDER.get(code) ?? CURRENCIES.length;
const byDateNumber = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.number ?? 0) - (b.number ?? 0));

const diffPurposeId = (refs) => refs?.purposeByCode?.get('barter_difference')?.id ?? null;
const carBarterId = (refs) => refs?.categoryByCode?.out?.get('car_barter')?.id ?? null;
const isCarWallet = (wallet) => wallet?.kind === 'car';

// A transfer (SPEC §7.8 «Передать», «Зачесть работы»): a live `out` from the car to a кто that is
// not a «Корректировка» and not a «Разница по бартеру» (a legacy difference out is not works).
function isTransfer(record, carId, refs, diffId) {
  if (record.kind !== 'out' || record.wallet_id !== carId || !record.party_id) return false;
  if (record.debt === 'credit' || record.debt === 'repay') return false;
  if (refs.categoryById.get(record.category_id)?.code === 'adjustment') return false;
  return diffId === null || record.purpose_id !== diffId;
}

// Status, the first rule that matches (SPEC §7.8 «Подробно», plan §4.2).
function statusOf({ receipt, balance, transfers, moves }) {
  if (!receipt) return 'none';
  if (balance > 0) return transfers ? 'transferred' : 'held';
  if (!transfers && moves) return 'sold';
  return 'closed';
}

function stateOf(wallet, list, refs, today, diffId) {
  const carId = wallet.id;
  const card = wallet.car ?? {};
  const currency = wallet.currency ?? 'KGS';
  const receipt = carReceiptOf(list, carId, refs);
  let balance = 0;
  const others = new Map();
  const transfers = [];
  let returned = 0;
  const received = new Map();
  let moves = 0;
  let lastDate = null;
  for (const record of list) {
    if (lastDate === null || record.date > lastDate) lastDate = record.date;
    for (const effect of walletEffects(record)) {
      if (effect.wallet_id !== carId) continue;
      if (effect.currency === currency) balance += effect.delta;
      else others.set(effect.currency, (others.get(effect.currency) ?? 0) + effect.delta);
    }
    if (isTransfer(record, carId, refs, diffId)) transfers.push(record);
    if (record.kind === 'move' && record.wallet_id === carId && record.to_wallet_id !== carId) {
      moves += 1;
      if (record.currency === currency) returned += record.amount ?? 0;
      const to = record.to_currency ?? record.currency;
      received.set(to, (received.get(to) ?? 0) + (record.to_amount ?? 0));
    }
  }
  transfers.sort(byDateNumber);
  const first = transfers[0] ?? null;
  const status = statusOf({ receipt, balance, transfers: transfers.length, moves });
  const receivedDate = receipt?.date ?? card.received_date ?? null;
  const daysHeld = status === 'held' && receivedDate ? Math.max(0, daysBetween(receivedDate, today)) : null;
  return {
    car_id: carId,
    name: wallet.name ?? '',
    title: card.title || wallet.name || '',
    currency,
    legacy: Boolean(card.legacy),
    archived: Boolean(wallet.archived),
    object_id: card.object_id ?? null,
    apartment: card.apartment ?? '',
    location: card.location ?? '',
    plate_vin: card.plate_vin ?? '',
    buyer_id: card.buyer_id ?? receipt?.party_id ?? null,
    receipt,
    received_date: receivedDate,
    receipt_rate: Number.isSafeInteger(card.receipt_rate) && card.receipt_rate > 0 ? card.receipt_rate : null,
    valuation: receipt?.amount ?? 0,
    balance,
    other_balances: [...others].filter(([, amount]) => amount !== 0).map(([code, amount]) => ({ currency: code, amount }))
      .sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency)),
    transfers,
    contractor_id: first?.party_id ?? null,
    transfer_date: first?.date ?? null,
    worked: transfers.reduce((sum, record) => sum + (record.currency === currency ? record.amount ?? 0 : 0), 0),
    returned,
    received: [...received].filter(([, amount]) => amount !== 0).map(([code, amount]) => ({ currency: code, amount }))
      .sort((a, b) => currencyRank(a.currency) - currencyRank(b.currency)),
    status,
    days_held: daysHeld,
    long: daysHeld !== null && daysHeld > LONG_DAYS,
    record_count: list.length,
    last_date: lastDate,
  };
}

// SPEC §7.8: the state of every car wallet of refs (archived too) on `today`, one pass over the
// live records (grouped by the car on either side of a record).
// → Map car_id → CarState {
//   car_id, name, title, currency, legacy, archived, object_id, apartment, location, plate_vin, buyer_id,
//   receipt: record | null (car-math carReceiptOf), received_date (receipt.date, else the card's),
//   receipt_rate (the card's, null when none), valuation (the receipt amount, 0 without one),
//   balance (effects on the car wallet in its currency: adjustments and imported records included),
//   other_balances: [{ currency, amount }] (effects in another currency — imported data only; usually []),
//   transfers: [record] (by date, number), contractor_id, transfer_date (of the first transfer),
//   worked (Σ amount of the transfers), returned (Σ amount of moves out of the car, car currency),
//   received: [{ currency, amount }] (Σ to_amount of moves out of the car by to_currency),
//   status: 'none' | 'held' | 'transferred' | 'closed' | 'sold', days_held (today − received_date
//   while held, else null), long (days_held > 60), record_count, last_date (latest record date | null) }
export function carStates(records, refs, today) {
  const groups = new Map();
  for (const wallet of refs?.wallets ?? []) if (isCarWallet(wallet)) groups.set(wallet.id, []);
  for (const record of records ?? []) {
    if (record.deleted_at) continue;
    const from = groups.get(record.wallet_id);
    if (from) from.push(record);
    if (record.to_wallet_id && record.to_wallet_id !== record.wallet_id) groups.get(record.to_wallet_id)?.push(record);
  }
  const diffId = diffPurposeId(refs);
  const states = new Map();
  for (const wallet of refs?.wallets ?? []) {
    if (isCarWallet(wallet)) states.set(wallet.id, stateOf(wallet, groups.get(wallet.id), refs, today, diffId));
  }
  return states;
}

// The car keys a flatten row belongs to — pivot.matchRow's `car` filter: its car_id, or a car
// wallet on either side.
function carKeysOf(refs) {
  return (row) => {
    const keys = new Set();
    if (row.car_id) keys.add(row.car_id);
    if (isCarWallet(refs.walletById.get(row.wallet_id))) keys.add(row.wallet_id);
    if (isCarWallet(refs.walletById.get(row.to_wallet_id))) keys.add(row.to_wallet_id);
    return keys;
  };
}

// «Расходы на машину» rows: category «Авто для бартера» (the row's or the record's own), not the
// «Разница по бартеру» rows (those carry that category too) — fuel, repairs, «Возмещение разницы».
function costFilter(refs) {
  const category = carBarterId(refs);
  const diffId = diffPurposeId(refs);
  if (category === null) return null;
  return (row) => matchRow(row, { category }) && (diffId === null || row.purpose_id !== diffId);
}

// The car card's «Разница по бартеру» and «Расходы на машину» (SPEC §7.8, §4.4), all time: pivot
// cost_kgs over view.rows of { car, purpose: «Разница по бартеру» } and of { car, category «Авто для
// бартера» } without the difference rows. A negative difference is a gain. view needs rows.
// → { difference_kgs, costs_kgs }
export function carMoney(view, carId) {
  const { rows, refs } = view;
  const diffId = diffPurposeId(refs);
  const costs = costFilter(refs);
  return {
    difference_kgs: diffId === null ? 0 : pivot(rows, { filter: { car: carId, purpose: diffId }, measure: 'cost_kgs' }).total,
    costs_kgs: costs === null ? 0 : pivot(rows, { filter: (row) => matchRow(row, { car: carId }) && costs(row), measure: 'cost_kgs' }).total,
  };
}

// carMoney of every car wallet in two pivots (the registry). → Map car_id → { difference_kgs, costs_kgs }
export function carMoneyAll(view) {
  const { rows, refs } = view;
  const diffId = diffPurposeId(refs);
  const costs = costFilter(refs);
  const keys = carKeysOf(refs);
  const difference = diffId === null ? new Map() : pivot(rows, { rows: keys, filter: { purpose: diffId }, measure: 'cost_kgs' }).byRow;
  const spent = costs === null ? new Map() : pivot(rows, { rows: keys, filter: costs, measure: 'cost_kgs' }).byRow;
  const result = new Map();
  for (const wallet of refs.wallets) {
    if (!isCarWallet(wallet)) continue;
    result.set(wallet.id, {
      difference_kgs: difference.get(wallet.id)?.total ?? 0,
      costs_kgs: spent.get(wallet.id)?.total ?? 0,
    });
  }
  return result;
}

// ≈ сом of the `held` cars (home block «Машины у компании», carsView totals.held_kgs): Σ toKgs(balance,
// receipt_rate); a car without a receipt rate by the last rate on today; none → its currency in missing.
// states: carStates' Map or any iterable of CarState. → { kgs, missing: [currency], count }
export function heldTotal(states, refs, today) {
  let kgs = 0;
  let count = 0;
  const missing = [];
  const list = typeof states?.values === 'function' && !Array.isArray(states) ? states.values() : states ?? [];
  for (const state of list) {
    if (state.status !== 'held') continue;
    count += 1;
    const rate = state.receipt_rate
      ?? (state.currency === 'KGS' ? RATE_ONE : latestRate(refs?.rates ?? [], state.currency, today)?.rate ?? null);
    if (rate === null) {
      if (!missing.includes(state.currency)) missing.push(state.currency);
    } else {
      kgs += toKgs(state.balance, rate);
    }
  }
  missing.sort((a, b) => currencyRank(a) - currencyRank(b));
  return { kgs, missing, count };
}
