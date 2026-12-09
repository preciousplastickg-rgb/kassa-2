// «Проверить» outside its screen (SPEC §7.2, stage-4 plan 3.2, 4.6): the rows of
// debts.minuses() that «Верно» has not marked, the dot on «Журнал» and the marks in
// settings.checked. Nothing here is stored but the marks (invariant 3): the rows are
// computed from the live records in memory (js/store.js), once per store generation.
import { DATA_REPLACED } from './app-events.js';
import { onRecordsChanged } from './changes.js';
import { getSettings } from './db.js';
import { minuses } from './debts.js';
import { updateSettings } from './ledger.js';
import { currencyInfo, formatDate, formatMoney } from './money.js';
import { getView } from './store.js';

const DELAY_MS = 300;
const DOT_LABEL = 'Журнал, есть что проверить';
const NBSP = ' ';

let started = false;
let timer = 0;
let rowsMemo = null; // { generation, records, rows } — minuses() of one store generation
let resultMemo = null; // { rows, stamp, result } — the unchecked rows for one checked stamp
let chain = Promise.resolve();
const listeners = new Set();

// The rows of the current store generation, each with the number of its record. An older
// read answering late is used but not remembered.
async function allRows() {
  const view = await getView();
  if (rowsMemo && rowsMemo.generation === view.generation && rowsMemo.records === view.records) return rowsMemo.rows;
  const rows = minuses(view.live, view.refs);
  const wanted = new Set(rows.map((row) => row.record_id));
  const numbers = new Map();
  for (const record of view.live) if (wanted.has(record.id)) numbers.set(record.id, record.number);
  for (const row of rows) row.number = numbers.get(row.record_id) ?? null;
  if (!rowsMemo || view.generation >= rowsMemo.generation) rowsMemo = { generation: view.generation, records: view.records, rows };
  return rows;
}

// SPEC §7.2: the «Проверить» rows «Верно» has not marked (settings.checked[key] is not
// their signature), newest first. → MinusRow[] (checked: false, plus `number` of the record)
export async function uncheckedMinuses() {
  const [rows, settings] = await Promise.all([allRows(), getSettings()]);
  const checked = settings?.checked ?? {};
  const stamp = JSON.stringify(checked);
  if (resultMemo && resultMemo.rows === rows && resultMemo.stamp === stamp) return resultMemo.result;
  const result = rows.filter((row) => checked[row.key] !== row.signature).map((row) => ({ ...row, checked: false }));
  resultMemo = { rows, stamp, result };
  return result;
}

// Marks run one after another and read the settings fresh each time, so two quick taps
// never overwrite each other's key.
function queued(task) {
  const run = chain.then(task);
  chain = run.catch(() => {});
  return run.finally(schedule);
}

// «Верно»: settings.checked[key] = signature. → the value the key had before (undefined
// when none), for «Отменить».
export function markChecked(key, signature) {
  return queued(async () => {
    const settings = await getSettings();
    const checked = settings?.checked ?? {};
    const previous = checked[key];
    await updateSettings({ checked: { ...checked, [key]: signature } });
    return previous;
  });
}

// «Отменить» of «Верно»: the key gets its previous value back; undefined removes it.
export function unmarkChecked(key, previous) {
  return queued(async () => {
    const settings = await getSettings();
    const checked = { ...(settings?.checked ?? {}) };
    if (previous === undefined) delete checked[key];
    else checked[key] = previous;
    await updateSettings({ checked });
  });
}

// listener(count) after every refresh of the dot. → unsubscribe
export function onUncheckedChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setDot(count) {
  const link = globalThis.document?.querySelector('#nav [data-nav="journal"]');
  if (!link) return;
  if (count > 0) {
    link.setAttribute('data-dot', 'true');
    link.setAttribute('aria-label', DOT_LABEL);
  } else {
    link.removeAttribute('data-dot');
    if (link.getAttribute('aria-label') === DOT_LABEL) link.removeAttribute('aria-label');
  }
}

async function refresh() {
  const rows = await uncheckedMinuses();
  setDot(rows.length);
  for (const listener of [...listeners]) {
    try {
      listener(rows.length);
    } catch (error) {
      console.error(error);
    }
  }
}

const whenIdle = (run) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(run, { timeout: 2000 }) : setTimeout(run, 0));

// Records changed, the data replaced or a mark written: recount 300 ms later, in idle time.
function schedule() {
  if (!started) return;
  clearTimeout(timer);
  timer = setTimeout(() => whenIdle(() => {
    refresh().catch((error) => console.error(error));
  }), DELAY_MS);
}

// Called once from app.js start(); a second call does nothing.
export function initCheckDot() {
  if (started) return;
  started = true;
  onRecordsChanged(schedule);
  globalThis.window?.addEventListener?.(DATA_REPLACED, schedule);
  schedule();
}

// ---- texts of the rows (stage-4 plan 3.2) -------------------------------------------

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
// «170 000» — an amount without its currency (the currency is in the title).
const plain = (minor) => formatMoney(minor, 'KGS').replace(`${NBSP}сом`, '');
const recordRef = (row) => (row.number != null ? ` · запись № ${row.number}` : '');
const ended = (row) => (row.to ? ` · по ${formatDate(row.to)}` : '');

// One «Проверить» row in words. refs: a Refs object (js/refs.js); row.number: the number
// of its record (uncheckedMinuses adds it). → { title, note } (note null for an opening)
export function checkText(row, refs) {
  const since = formatDate(row.from);
  const wallet = row.wallet_id ? refs?.walletById?.get(row.wallet_id) : null;
  const walletName = wallet?.name ?? 'Кошелёк';
  const currency = symbolOf(row.currency);
  switch (row.kind) {
    case 'wallet':
      return {
        title: `${walletName}, ${currency}: минус с ${since}`,
        note: `до ${formatMoney(row.min, row.currency)}${recordRef(row)}${ended(row)}`,
      };
    case 'supplier': {
      const party = refs?.partyById?.get(row.party_id)?.name ?? 'Не указан';
      return {
        title: `${party}, ${currency}: оплачено больше долга с ${since}`,
        note: `аванс до ${formatMoney(-row.min, row.currency)}${recordRef(row)}${ended(row)}`,
      };
    }
    case 'loan': {
      const party = refs?.partyById?.get(row.party_id)?.name ?? 'Не указан';
      return {
        title: `Заём «${party}», ${currency}: возвращено больше полученного с ${since}`,
        note: `переплата до ${formatMoney(-row.min, row.currency)}${recordRef(row)}${ended(row)}`,
      };
    }
    case 'car':
      return {
        title: `Машина «${walletName}»: остаток ниже нуля с ${since}`,
        note: `до ${formatMoney(row.min, row.currency)}${recordRef(row)}${ended(row)}`,
      };
    case 'opening':
      return {
        title: `${walletName}, ${currency} до ${formatDate(row.date)}: по записям ${plain(row.before)}, начальный остаток ${plain(row.amount)}, разница ${plain(row.contribution)}`,
        note: null,
      };
    default:
      return { title: '', note: null };
  }
}
