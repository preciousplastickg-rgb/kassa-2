// The automatic import of «Касса стройки» 1.7.x at the first launch of the successor in
// /stroy-cash/ (SPEC §11 step 1, stage-4 plan §2.3, D13, D14). Dormant: Kassa 2 stays in
// /kassa-2/ (SPEC §3), where it never imports by itself; the stage-7 cleanup removes it.
// The old base is only listed here (indexedDB.databases()), never opened: reading it is
// the import screen's job (import-v17.js readV17Db).
import { needsCopy } from './backup.js';

export const AUTO_IMPORT_PATH = '/import?source=db&auto=1';
// Set by the import on success and kept by «Удалить все данные» (D13).
export const AUTO_DONE_KEY = 'kassa2:legacy-auto-done';
// The folder of «Касса стройки», where the successor would have replaced 1.7.x.
export const LEGACY_FOLDER = 'stroy-cash';

// An automatic run that ended without the import (a stop, a difference, an error): the
// welcome then puts «Перенести из Кассы стройки» first. Module memory only — the next launch
// tries again by itself anyway (SPEC §11).
let unfinished = false;
export function setAutoUnfinished(on) {
  unfinished = on === true;
}
export function autoUnfinished() {
  return unfinished;
}

// The folder the app is served from: the last segment of the page's directory, the same
// rule as sw.js (registration.scope), but known before the worker is registered.
// 'kassa-2' for Kassa 2, 'stroy-cash' for the successor, 'root' at the top of a site.
export function appFolder(href = location.href) {
  try {
    return new URL('.', href).pathname.split('/').filter(Boolean).pop() ?? 'root';
  } catch {
    return 'root';
  }
}

// Where the first screen of this launch goes: the import of the old base, or null (the
// current address stays). Cheap checks first, so the preview never lists the databases;
// the converter module is loaded only when everything else allows the import.
// Never throws: any error means «no automatic import» (the button in «Ещё» still works).
export async function autoImportPath(settings, options = {}) {
  try {
    const { folder = appFolder(), hasDb = null, storage = globalThis.localStorage } = options;
    if (folder !== LEGACY_FOLDER) return null;
    // Imported once already, or Kassa 2 holds the user's own data (not demo).
    if (settings?.legacy_import != null || needsCopy(settings)) return null;
    // Once per device: erasing the successor does not bring the old base back by itself.
    if (storage && storage.getItem(AUTO_DONE_KEY) != null) return null;
    const exists = hasDb ?? (await import('./import-v17.js')).hasV17Db;
    return (await exists()) === true ? AUTO_IMPORT_PATH : null;
  } catch {
    return null;
  }
}
