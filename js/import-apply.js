// The apply step of the transfer from «Касса стройки» 1.7.x (SPEC §11 step 4, stage-4 plan
// §4.7): the converted tables replace the whole Kassa 2 database in ONE transaction, after
// the mandatory copy (when Kassa 2 holds the user's data) and a snapshot to kassa2-snapshots.
// Like restore, the one exception to «writes only through ledger.js» (invariants 4, 6).
// Nothing here opens, writes or deletes the 1.7 database 'stroy-cash' (invariant 13).
import { announceDataReplaced } from './app-events.js';
import {
  forgetPreparedBackup, hasAnyRows, needsCopy, prepareBackupFile, readAllTables, writeSnapshot,
} from './backup.js';
import {
  db, getSettings, newId, nowIso, replaceAllData,
} from './db.js';
import { reconcile } from './import-v17.js';

// Set by any successful import, kept by «Удалить все данные» (D13): the automatic import
// of the successor in /stroy-cash/ (dormant) runs once per device (js/legacy-auto.js reads it).
export const AUTO_DONE_KEY = 'kassa2:legacy-auto-done';
export const IMPORT_AUDIT_TITLE = 'Импорт из 1.7.0';
// Display preferences of the current settings that survive the import (D9).
const KEPT_PREFS = ['theme', 'plus_side', 'home_blocks'];

// Kassa 2 records that the import replaces, deleted ones included (the warning of step check).
export function replacedCount() {
  return db.records.count();
}

// The tables about to be written still reconcile to the tyiyn (a table changed after the
// conversion is caught here): no difference and every check kind of the report present.
function stillReconciles(conversion, backup, mapping) {
  const { tables, report } = conversion ?? {};
  if (!tables || !report || report.ok !== true || report.stop) return false;
  if (!backup || !mapping || !Array.isArray(report.checks) || !report.checks.length) return false;
  if (report.checks.some((check) => check.diff !== 0)) return false;
  let checks;
  try {
    checks = reconcile(backup, mapping, tables);
  } catch (error) {
    console.error(error);
    return false;
  }
  if (checks.some((check) => check.diff !== 0)) return false;
  const kinds = new Set(checks.map((check) => check.kind));
  return report.checks.every((check) => kinds.has(check.kind));
}

function importedSettings(draft, current, legacyImport, at) {
  const prefs = {};
  for (const key of KEPT_PREFS) if (current?.[key] !== undefined) prefs[key] = current[key];
  return {
    ...draft, ...prefs, started: true, is_demo: false, last_backup_at: null, legacy_import: legacyImport, updated_at: at,
  };
}

// Why the replace must not go on with these settings: another import already happened (an
// automatic run only), or Kassa 2 now holds data and no copy was saved.
function refusal(settings, { copied, auto }) {
  if (auto && settings?.legacy_import != null) return 'already';
  if (needsCopy(settings) && !copied) return 'no-copy';
  return null;
}

class Refused extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// Two tabs must not both replace the data: the whole apply runs under one lock where the
// browser has it, and the gate is checked again inside the replace transaction.
function exclusive(run) {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
  return locks?.request ? locks.request('kassa2-replace', run) : run();
}

// SPEC §11 step 4. `conversion` = { tables, report } of convertV17; backup and mapping are the
// ones convertV17 got. saveCopy (the share of a copy prepared before the tap) starts before
// the first await, so iOS still counts the tap. auto: the automatic run of the successor
// (dormant), which stops when another tab has imported meanwhile. → { applied: true } |
// { applied: false, reason: 'no-copy' | 'not-ok' | 'already' }. A failed snapshot or a
// failed replace throws, and nothing is replaced.
export async function applyImport(conversion, {
  backup, mapping, saveCopy = null, snapshot = writeSnapshot, now = nowIso, auto = false,
} = {}) {
  let copying = null;
  if (saveCopy) {
    try {
      copying = Promise.resolve(saveCopy());
    } catch (error) {
      copying = Promise.reject(error);
    }
    // A refused share must not end as an unhandled rejection when the import stops first.
    copying.catch(() => {});
  }
  if (!stillReconciles(conversion, backup, mapping)) return { applied: false, reason: 'not-ok' };
  const copied = copying ? (await copying) === true : false;
  return exclusive(() => replaceWith(conversion, { copied, auto, snapshot, now }));
}

async function replaceWith(conversion, {
  copied, auto, snapshot, now,
}) {
  const current = await getSettings();
  const refused = refusal(current, { copied, auto });
  if (refused) return { applied: false, reason: refused };

  // The snapshot is a second database: written first, and a failure stops the import.
  if (await hasAnyRows()) await snapshot('import', await readAllTables());

  const { tables, report } = conversion;
  const at = now();
  const source = report.source?.kind === 'db' ? 'db' : 'file';
  const fileCreatedAt = report.source?.created_at ?? null;
  const counts = { ...report.counts, first_date: report.first_date ?? null, last_date: report.last_date ?? null };
  const legacyImport = { at, source, file_created_at: fileCreatedAt, counts, ok: true };
  const draft = tables.settings?.[0] ?? {};
  const settings = importedSettings(draft, current, legacyImport, at);
  const audit = {
    id: newId(),
    table: 'settings',
    row_id: 'legacy_import',
    action: 'import',
    before: null,
    after: {
      title: IMPORT_AUDIT_TITLE,
      source,
      file_created_at: fileCreatedAt,
      counts,
      checks: report.checks.length,
      differences: 0,
      totals: report.totals ?? {},
    },
    at,
    created_at: at,
    updated_at: at,
  };
  // One transaction (db.js): a unique-index or quota failure keeps the old data whole.
  const guard = async () => {
    const reason = refusal(await getSettings(), { copied, auto });
    if (reason) throw new Refused(reason);
  };
  try {
    await replaceAllData({ ...tables, settings: [settings], audit_log: [...(tables.audit_log ?? []), audit] }, { guard });
  } catch (error) {
    if (error instanceof Refused) return { applied: false, reason: error.reason };
    throw error;
  }

  try {
    localStorage.setItem(AUTO_DONE_KEY, at);
  } catch {
    // no storage (private mode): the marker lives nowhere, the import is done anyway
  }
  forgetPreparedBackup();
  if (typeof window !== 'undefined') {
    announceDataReplaced('/import?step=done');
    // «Сохранить бэкап» of the summary shares on the tap: the file is built now.
    prepareBackupFile('backup').catch((error) => console.error(error));
  }
  return { applied: true };
}
