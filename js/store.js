// All records in memory (SPEC §12): read once with one toArray, then only the records
// a write changed (bulkGet of their ids). Derived values (live records, balances, the FIFO
// allocation, flatten rows) are computed once per generation. Never writes.
//
// The store subscribes to onRecordsChanged when this module is evaluated, so its listener
// runs before any screen's: it only marks the ids dirty (synchronously); the next read
// applies them. DATA_REPLACED (demo, restore, erase, first launch) resets everything.
//
// Every array it hands out carries `openingIds` (a Set of the «Начальный остаток»
// category ids, not enumerable): debts.balanceAt(records, …) and the other balance
// functions of debts.js apply the opening rule (SPEC §4.4) to them without refs.
import { DATA_REPLACED } from './app-events.js';
import { carStates } from './cars.js';
import { onRecordsChanged } from './changes.js';
import { db } from './db.js';
import { allocatePayments, balances, openingCategoryIds } from './debts.js';
import { todayIso } from './money.js';
import { debtBase, debtOverview } from './overview.js';
import { flatten } from './pivot.js';
import { dueList, paidPeriods } from './recurring.js';
import { makeRefs } from './refs.js';

const REF_TABLES = ['wallets', 'categories', 'purposes', 'parties', 'objects', 'tags', 'loans', 'rates', 'templates'];
const BATCH_LIMIT = 200; // more changed ids than this: merge and sort instead of splicing

let records = null; // every record, by number asc; a new array after every applied change
let dirty = new Set();
let reloadAll = false;
let gen = 0;
let epoch = 0; // grows on reset: a read started before it is thrown away
let loading = null;
let memo = { gen: -1 };

const byNumber = (a, b) => a.number - b.number;
const isLive = (record) => !record.deleted_at;

function withOpenings(list, openingIds) {
  Object.defineProperty(list, 'openingIds', { value: openingIds, enumerable: false, configurable: true });
  return list;
}

// First index whose number is ≥ number (the array is sorted by number).
function positionOf(list, number) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle].number < number) low = middle + 1;
    else high = middle;
  }
  return low;
}

// The current array with the rows read back for `ids` (undefined: gone from the database).
function applyChanges(current, ids, rows) {
  if (ids.length > BATCH_LIMIT) {
    const byId = new Map(current.map((record) => [record.id, record]));
    ids.forEach((id, index) => {
      if (rows[index]) byId.set(id, rows[index]);
      else byId.delete(id);
    });
    return [...byId.values()].sort(byNumber);
  }
  const next = current.slice();
  ids.forEach((id, index) => {
    // The old copy: by its number when it kept it (the usual case), else by a scan.
    const row = rows[index];
    let at = row ? positionOf(next, row.number) : -1;
    if (!(at >= 0 && next[at]?.id === id)) at = next.findIndex((record) => record.id === id);
    if (at >= 0) next.splice(at, 1);
    if (row) next.splice(positionOf(next, row.number), 0, row);
  });
  return next;
}

function install(list) {
  records = list;
  gen += 1;
}

async function refresh() {
  for (;;) {
    const started = epoch;
    if (records === null || reloadAll) {
      reloadAll = false;
      dirty.clear();
      const [list, openingIds] = await db.transaction('r', db.records, db.categories, () => Promise.all([
        db.records.toArray(),
        db.categories.where('code').equals('opening').primaryKeys(),
      ]));
      if (epoch !== started) continue;
      list.sort(byNumber);
      install(withOpenings(list, new Set(openingIds)));
    } else if (dirty.size) {
      const ids = [...dirty];
      dirty.clear();
      const rows = await db.records.bulkGet(ids);
      if (epoch !== started) continue;
      install(withOpenings(applyChanges(records, ids, rows), records.openingIds));
    } else {
      return records;
    }
  }
}

// Every record incl. deleted, by number asc; the same array until a change (callers never
// mutate it or its rows).
export async function getRecords() {
  if (isWarm()) return records;
  loading ??= refresh().finally(() => {
    loading = null;
  });
  return loading;
}

// Records loaded and nothing waiting to be applied. A refresh in flight has already taken
// the dirty ids out of `dirty` (its bulkGet has not answered yet): not warm until it lands,
// otherwise a second reader in the same moment would get the records without the change.
export function isWarm() {
  return records !== null && !reloadAll && dirty.size === 0 && loading === null;
}

// Grows on every applied change and on reset.
export function generation() {
  return gen;
}

// Directories, loans and rates read fresh (small tables) → makeRefs.
export async function getRefs() {
  const tables = await db.transaction('r', REF_TABLES, () => Promise.all(REF_TABLES.map((name) => db.table(name).toArray())));
  return makeRefs(Object.fromEntries(REF_TABLES.map((name, index) => [name, tables[index]])));
}

function freshMemo(at, list) {
  return {
    gen: at, records: list, live: null, balances: null, allocation: null, rows: null, debtKey: null, debtBase: null,
    paid: null, dueKey: null, due: null, carsKey: null, cars: null,
  };
}

// Loans change accrued interest without any record change (addLoan / updateLoan / deleteLoan
// send no recordsChanged): the debt memo follows this stamp of every loan row.
// The terms too: two writes of one loan in the same millisecond keep updated_at.
const STAMP_FIELDS = ['id', 'updated_at', 'deleted_at', 'party_id', 'currency', 'interest', 'rate_bp', 'accrual', 'fixed_amount', 'start_date', 'due_date'];
function loansStamp(refs) {
  let stamp = '';
  for (const loan of refs.loanById.values()) stamp += `${STAMP_FIELDS.map((field) => loan[field] ?? '').join(':')};`;
  return stamp;
}

// Stage 6 (plan §4.4): template and car-card writes send recordsChanged([]) or nothing — the
// generation stays — so «К оплате» and the car states follow these stamps of the rows they read.
// Templates: every field dueList reads (two writes in one millisecond keep updated_at).
const TEMPLATE_FIELDS = ['id', 'updated_at', 'deleted_at', 'active', 'day', 'start_month', 'end_month', 'title', 'amount_fixed'];
export function templatesStamp(refs) {
  let stamp = '';
  for (const template of refs.templateById?.values() ?? []) {
    const draft = template.draft ?? {};
    const skipped = Array.isArray(template.skipped) ? template.skipped : [];
    stamp += `${TEMPLATE_FIELDS.map((field) => template[field] ?? '').join(':')}:${draft.amount ?? ''}:${draft.currency ?? ''}:`
      + `${skipped.length}:${skipped.map((item) => item?.period ?? '').join(',')};`;
  }
  return stamp;
}

// Car wallets: id, name, updated_at, currency, archived and the whole card (receipt sync, «Где
// стоит»); plus the codes carStates reads (the receipt category, the difference purpose).
export function carsStamp(refs) {
  let stamp = `${refs.categoryByCode?.in?.get('car_income')?.id ?? ''}|${refs.purposeByCode?.get('barter_difference')?.id ?? ''}|`;
  for (const wallet of refs.wallets) {
    if (wallet.kind !== 'car') continue;
    stamp += `${wallet.id}:${wallet.name ?? ''}:${wallet.updated_at ?? ''}:${wallet.currency ?? ''}:${wallet.archived ? 1 : 0}:`
      + `${JSON.stringify(wallet.car ?? null)};`;
  }
  return stamp;
}

// → { records, live, refs, balances, generation, allocation?, rows?, debts?, cars?, due?, paid? } —
// live (not deleted), balances (debts.balances of live) memoized per generation; allocation and
// rows (flatten of live with the refs of the moment) only with rows: true, memoized per generation
// too. debts: true (stage 5) adds allocation (without flatten: the home must not pay for the
// rows) and debts = overview.debtOverview on `today`; its record-derived part (supplier and
// loan states) is memoized per (generation, today, loans stamp), the rows and totals are
// assembled per call (a new rate or a renamed party shows at once).
// Stage 6 (plan §4.4): cars: true adds cars = cars.carStates(live, refs, today) (Map car_id →
// CarState), memoized per (generation, today, carsStamp); debts: true implies it (the contractor
// rows of «Нам должны»). due: true adds paid = recurring.paidPeriods(live) (per generation) and
// due = recurring.dueList(refs.templates, live, today, { paid }) (per generation, today, templatesStamp).
export async function getView({ rows = false, debts = false, cars = false, due = false, today = todayIso() } = {}) {
  const list = await getRecords();
  const at = gen;
  const refs = await getRefs();
  let target;
  if (memo.gen === at && memo.records === list) target = memo;
  else if (at >= memo.gen) target = memo = freshMemo(at, list);
  else target = freshMemo(at, list); // an older read finishing late: not remembered
  target.live ??= withOpenings(list.filter(isLive), list.openingIds);
  target.balances ??= balances(target.live, { openingIds: openingCategoryIds(refs) });
  const view = { records: list, live: target.live, refs, balances: target.balances, generation: at };
  if (rows || debts) {
    target.allocation ??= allocatePayments(target.live);
    view.allocation = target.allocation;
  }
  if (rows) {
    target.rows ??= flatten(target.live, refs, { allocation: target.allocation });
    view.rows = target.rows;
  }
  if (cars || debts) {
    const key = `${today}|${carsStamp(refs)}`;
    if (target.carsKey !== key) {
      target.cars = carStates(target.live, refs, today);
      target.carsKey = key;
    }
    view.cars = target.cars;
  }
  if (due) {
    target.paid ??= paidPeriods(target.live);
    view.paid = target.paid;
    const key = `${today}|${templatesStamp(refs)}`;
    if (target.dueKey !== key) {
      target.due = dueList(refs.templates, target.live, today, { paid: target.paid });
      target.dueKey = key;
    }
    view.due = target.due;
  }
  if (debts) {
    const key = `${today}|${loansStamp(refs)}`;
    if (target.debtKey !== key) {
      target.debtBase = debtBase(view, { today });
      target.debtKey = key;
    }
    view.debts = debtOverview(view, { today, base: target.debtBase });
  }
  return view;
}

// Forget everything (tests, DATA_REPLACED): the next read loads all records again.
export function resetStore() {
  records = null;
  dirty = new Set();
  reloadAll = false;
  epoch += 1;
  gen += 1;
  memo = { gen: -1 };
}

onRecordsChanged((ids) => {
  if (ids === null) reloadAll = true;
  else for (const id of ids) dirty.add(id);
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(DATA_REPLACED, () => resetStore());
}
