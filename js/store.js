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
import { onRecordsChanged } from './changes.js';
import { db } from './db.js';
import { allocatePayments, balances, openingCategoryIds } from './debts.js';
import { flatten } from './pivot.js';
import { makeRefs } from './refs.js';

const REF_TABLES = ['wallets', 'categories', 'purposes', 'parties', 'objects', 'tags', 'loans', 'rates'];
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
  return { gen: at, records: list, live: null, balances: null, allocation: null, rows: null };
}

// → { records, live, refs, balances, generation, allocation?, rows? } — live (not deleted),
// balances (debts.balances of live) memoized per generation; allocation and rows (flatten of
// live with the refs of the moment) only with rows: true, memoized per generation too.
export async function getView({ rows = false } = {}) {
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
  if (rows) {
    target.allocation ??= allocatePayments(target.live);
    target.rows ??= flatten(target.live, refs, { allocation: target.allocation });
    view.allocation = target.allocation;
    view.rows = target.rows;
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
