// Backups, restore, «Удалить все данные», snapshots and reminders (SPEC §10).
// A backup is one JSON file { app, schema_version, created_at, tables } with every
// table. Restore and erase replace the whole database after the mandatory copy: the
// one exception to «writes only through ledger.js» (invariants 4, 6). This module
// never imports ledger.js, dict.js or start.js; settings are written with updateRow
// inside a transaction together with audit_log (invariant 5).
import {
  Dexie, SCHEMA_VERSION, auditTime, clearAllData, db, defaultSettings, getSettings, newId, nowIso, replaceAllData, updateRow,
} from './db.js';
import { TIME_ZONE, formatDate, todayIso } from './money.js';
import { badSetting } from './settings-rules.js';
import { deliverFile } from './ui/share.js';

export const BACKUP_APP = 'kassa2';
export const SNAPSHOTS_DB = 'kassa2-snapshots';
export const SNAPSHOTS_KEEP = 3;
export const SNOOZE_KEY = 'kassa2:backup-snoozed-until';
// Fired on window after a backup was saved, so an open screen can drop its banner.
export const BACKUP_SAVED = 'kassa2:backup-saved';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

// The tables of every schema version a backup may come from. A new db.version(n)
// adds its list here together with BACKUP_MIGRATIONS[n - 1].
export const SCHEMA_TABLES = {
  1: ['records', 'wallets', 'categories', 'purposes', 'parties', 'objects', 'tags', 'loans', 'templates', 'rates', 'audit_log', 'settings'],
};

// ---- Building and sharing a backup ----

export async function buildBackup() {
  const tables = await readAllTables();
  return { app: BACKUP_APP, schema_version: SCHEMA_VERSION, created_at: nowIso(), tables };
}

// Every table in one read transaction, so the file is one consistent moment.
export async function readAllTables() {
  const tables = {};
  await db.transaction('r', db.tables, async () => {
    for (const table of db.tables) tables[table.name] = await table.toArray();
  });
  return tables;
}

export function backupFileName(kind = 'backup', date = todayIso()) {
  if (kind === 'restore') return `kassa2-before-restore-${date}.json`;
  if (kind === 'erase') return `kassa2-before-erase-${date}.json`;
  if (kind === 'import') return `kassa2-before-import-${date}.json`;
  return `kassa2-backup-${date}.json`;
}

// What the data looks like now, in one cheap read: every change writes an audit_log
// row (invariant 5) and a bulk replace changes the counts, so the same stamp means the
// same file. Settings carry updated_at for a change without a log row.
async function dataStamp() {
  return db.transaction('r', db.audit_log, db.records, db.settings, async () => {
    const [entries, last, records, settings] = await Promise.all([
      db.audit_log.count(), db.audit_log.orderBy('at').last(), db.records.count(), getSettings(),
    ]);
    return JSON.stringify([entries, last?.id ?? null, last?.at ?? null, records, settings?.id ?? null, settings?.updated_at ?? null]);
  });
}

// The last prepared file: Главная, the window, /backup, /restore and erase share it,
// so 50 000 records are read and stringified once per change of the data, not on
// every visit (stage-2 review, code-2). Same day only: the name carries the date.
let preparedCache = null; // { stamp, day, promise }

export function forgetPreparedBackup() {
  preparedCache = null;
}

// Built BEFORE the tap that shares it: iOS opens the share menu only right after a
// tap, and an IndexedDB read in between loses that tap (stage 2 plan, 2.8).
export async function prepareBackupFile(kind = 'backup') {
  const stamp = await dataStamp();
  const day = todayIso();
  if (!preparedCache || preparedCache.stamp !== stamp || preparedCache.day !== day) {
    const promise = buildBackup().then((data) => ({
      blob: new Blob([JSON.stringify(data)], { type: 'application/json' }), created_at: data.created_at,
    }));
    preparedCache = { stamp, day, promise };
    // A failed build is not kept: the next call tries again.
    promise.catch(() => {
      if (preparedCache?.promise === promise) preparedCache = null;
    });
  }
  const { blob, created_at } = await preparedCache.promise;
  return { blob, name: backupFileName(kind, todayIso(new Date(created_at))), created_at };
}

// true — saved or sent, false — the share menu was closed.
export async function shareBackupFile(prepared) {
  if (!prepared?.blob) throw new Error('Файл бэкапа не готов');
  return deliverFile(prepared.blob, prepared.name);
}

// The prepared file is required: building it inside the tap would lose the tap on iOS.
export async function quickBackup(prepared) {
  const saved = await shareBackupFile(prepared);
  if (saved) await markBackedUp();
  return saved;
}

export async function markBackedUp(at = nowIso()) {
  const row = await db.transaction('rw', db.settings, db.audit_log, async () => {
    const settings = await getSettings();
    if (!settings) return null;
    return updateRow('settings', settings.id, { last_backup_at: at });
  });
  if (row && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(BACKUP_SAVED, { detail: { at } }));
  return row;
}

// ---- Reading a backup file ----

export class BackupError extends Error {
  // code 'v17': a file of «Касса стройки» 1.7.x — the restore screen hands it to the import.
  constructor(message, code = null) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

const NOT_A_BACKUP = 'Файл повреждён или это не бэкап';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RECORD_KINDS = ['in', 'out', 'move'];
const WALLET_KINDS = ['money', 'person', 'car'];
// Money fields of a record that are always filled, and those that may be empty.
const RECORD_INTS = ['amount', 'amount_kgs', 'rate'];
const RECORD_OPTIONAL_INTS = ['to_amount', 'to_rate', 'settle', 'interest', 'interest_kgs'];
// Unique indexes of db.js: bulkAdd would stop half-way with a raw ConstraintError.
const UNIQUE_INDEXES = {
  parties: [['norm']],
  tags: [['norm']],
  purposes: [['category_id', 'norm']],
  records: [['number']],
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidDate = (text) => {
  if (typeof text !== 'string' || !DATE_RE.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
// What IndexedDB indexes: a string, a finite number, a date (arrays of those for compound keys).
const isKey = (value) => typeof value === 'string' || (typeof value === 'number' && !Number.isNaN(value));
// A value IndexedDB would put in a unique index without it being a string or number
// (an array is a valid key): such a row would end in a raw BulkError, so it is broken.
const oddKey = (value) => value != null && !isKey(value);

function broken(table, index, what) {
  const where = index == null ? `таблица «${table}»` : `таблица «${table}», строка ${index + 1}`;
  return new BackupError(`Файл повреждён: ${where} — ${what}`);
}

function checkRow(table, row, index) {
  if (!isObject(row)) throw broken(table, index, 'это не строка таблицы');
  if (typeof row.id !== 'string' || row.id === '') throw broken(table, index, 'нет id');
  if (table === 'records') {
    if (!Number.isSafeInteger(row.number) || row.number < 1) throw broken(table, index, 'номер записи не целое положительное число');
    if (!isValidDate(row.date)) throw broken(table, index, 'дата не в виде ГГГГ-ММ-ДД');
    if (!RECORD_KINDS.includes(row.kind)) throw broken(table, index, `неизвестный вид записи «${row.kind}»`);
    for (const field of RECORD_INTS) {
      if (!Number.isSafeInteger(row[field])) throw broken(table, index, `«${field}» не целое число`);
    }
    for (const field of RECORD_OPTIONAL_INTS) {
      if (row[field] != null && !Number.isSafeInteger(row[field])) throw broken(table, index, `«${field}» не целое число`);
    }
    if (row.tag_ids != null && !Array.isArray(row.tag_ids)) throw broken(table, index, 'метки не списком');
  }
  if (table === 'rates') {
    if (!isValidDate(row.date)) throw broken(table, index, 'дата не в виде ГГГГ-ММ-ДД');
    if (!Number.isSafeInteger(row.rate) || row.rate <= 0) throw broken(table, index, 'курс не целое положительное число');
  }
  if (table === 'wallets' && !WALLET_KINDS.includes(row.kind)) throw broken(table, index, `неизвестный вид кошелька «${row.kind}»`);
  if (table === 'settings') {
    const key = badSetting(row);
    if (key) throw broken(table, index, `неверное значение «${key}»`);
  }
}

function checkTable(table, rows) {
  if (!Array.isArray(rows)) throw broken(table, null, 'это не список строк');
  const ids = new Set();
  const unique = (UNIQUE_INDEXES[table] ?? []).map((fields) => ({ fields, seen: new Set() }));
  rows.forEach((row, index) => {
    checkRow(table, row, index);
    if (ids.has(row.id)) throw broken(table, index, `id «${row.id}» повторяется`);
    ids.add(row.id);
    for (const { fields, seen } of unique) {
      const values = fields.map((field) => row[field]);
      const odd = fields.find((field) => oddKey(row[field]));
      if (odd) throw broken(table, index, `«${odd}» не строка`);
      if (!values.every(isKey)) continue; // a row without the key is not in the index
      const key = JSON.stringify(values);
      if (seen.has(key)) {
        const what = table === 'records' ? `номер ${row.number} повторяется` : `имя «${row.name ?? row.norm}» повторяется`;
        throw broken(table, index, what);
      }
      seen.add(key);
    }
  });
  if (table === 'settings' && rows.length !== 1) throw broken(table, null, `должна быть одна строка, а их ${rows.length}`);
}

// Parses and checks the text of a file; nothing is read from or written to the
// database. Returns the data migrated to the current schema.
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new BackupError(NOT_A_BACKUP);
  }
  if (!isObject(data)) throw new BackupError(NOT_A_BACKUP);
  if (data.app === 'stroy-cash') throw new BackupError('Это бэкап Кассы стройки — открываем перенос', 'v17');
  if (data.app !== BACKUP_APP) throw new BackupError('Это не бэкап Кассы 2');
  const version = data.schema_version;
  if (!Number.isInteger(version) || version < 1) throw new BackupError('В файле нет версии схемы — файл повреждён');
  if (version > SCHEMA_VERSION) {
    throw new BackupError('Бэкап сделан более новой версией приложения. Обновите приложение и повторите');
  }
  const expected = SCHEMA_TABLES[version] ?? SCHEMA_TABLES[SCHEMA_VERSION];
  const tables = isObject(data.tables) ? data.tables : {};
  const missing = expected.filter((name) => !(name in tables));
  if (missing.length) throw new BackupError(`В файле нет таблиц: ${missing.join(', ')}`);
  const unknown = Object.keys(tables).filter((name) => !expected.includes(name));
  if (unknown.length) throw new BackupError(`Неизвестная таблица в файле: ${unknown.join(', ')}`);
  for (const name of expected) checkTable(name, tables[name]);
  return migrateBackup(data);
}

// BACKUP_MIGRATIONS[n] turns the tables of schema n into schema n + 1 (pure). A new
// db.version(n + 1).upgrade() and BACKUP_MIGRATIONS[n] call the same transform, so an
// old backup goes through the same migration as the database (invariant 12).
export const BACKUP_MIGRATIONS = {};

export function migrateBackup(data) {
  let tables = data.tables;
  for (let version = data.schema_version; version < SCHEMA_VERSION; version += 1) {
    const step = BACKUP_MIGRATIONS[version];
    if (!step) throw new BackupError(`Нет перехода со схемы ${version} — обновите приложение`);
    tables = step(tables);
  }
  return { ...data, schema_version: SCHEMA_VERSION, tables };
}

// What the file holds, shown before anything is replaced: counts, not balances.
export function backupSummary(data) {
  const { tables } = data;
  const settings = tables.settings?.[0] ?? null;
  const live = (tables.records ?? []).filter((record) => record.deleted_at == null);
  let first = null;
  let last = null;
  for (const { date } of live) {
    if (first === null || date < first) first = date;
    if (last === null || date > last) last = date;
  }
  const wallets = tables.wallets ?? [];
  return {
    company: settings?.company ?? '',
    is_demo: settings?.is_demo === true,
    created_at: data.created_at ?? null,
    records: live.length,
    deleted: (tables.records ?? []).length - live.length,
    first_date: first,
    last_date: last,
    wallets: wallets.filter((wallet) => wallet.kind === 'money').length,
    people: wallets.filter((wallet) => wallet.kind === 'person').length,
    objects: (tables.objects ?? []).length,
    parties: (tables.parties ?? []).length,
  };
}

// ---- Restore and erase ----

// The user's own data is on the phone: a copy is required before it is replaced or
// erased. Not on demo data and not before the first launch (SPEC §10).
export function needsCopy(settings) {
  return settings?.started === true && !settings.is_demo;
}

export async function hasAnyRows() {
  for (const table of db.tables) {
    if ((await table.count()) > 0) return true;
  }
  return false;
}

// SPEC §10: copy → snapshot → replace in one transaction. `data` comes from
// parseBackup. saveCopy (the share of a file prepared before the tap) is started
// before the first await, so iOS still counts the tap. `snapshot` is for tests.
export async function restoreBackup(data, { saveCopy = null, snapshot = writeSnapshot } = {}) {
  const copying = saveCopy ? saveCopy() : null;
  const copied = copying ? (await copying) === true : false;
  const settings = await getSettings();
  if (needsCopy(settings) && !copied) return { restored: false, reason: 'no-copy' };

  if (await hasAnyRows()) await snapshot('restore', await readAllTables());

  const at = auditTime();
  const tables = { ...data.tables };
  tables.settings = restoredSettings(tables.settings, data.created_at, at);
  tables.audit_log = [...(tables.audit_log ?? []), {
    id: newId(),
    table: 'settings',
    row_id: 'restore',
    action: 'restore',
    before: null,
    after: { from: data.created_at ?? null },
    at,
    created_at: at,
    updated_at: at,
  }];
  await replaceAllData(tables);
  return { restored: true };
}

// The restored app is started. The file itself is a backup of exactly this data, so
// its time counts as the last backup: no «Бэкапа ещё не было» right after a restore.
function restoredSettings(rows = [], createdAt, at) {
  const fileTime = typeof createdAt === 'string' && !Number.isNaN(Date.parse(createdAt)) ? createdAt : null;
  if (!rows.length) return [defaultSettings({ started: true, last_backup_at: fileTime }, at)];
  return rows.map((row) => {
    const changes = {};
    if (row.started !== true) changes.started = true;
    if (fileTime && (!row.last_backup_at || Date.parse(row.last_backup_at) < Date.parse(fileTime))) changes.last_backup_at = fileTime;
    return Object.keys(changes).length ? { ...row, ...changes, updated_at: at } : row;
  });
}

// «Удалить все данные» (SPEC §10): copy (as for restore) → every table emptied →
// the snapshots and the app's own browser keys go too. No defaults are created: the
// app shows the first launch.
export async function eraseAllData({ saveCopy = null, keepSnapshots = false } = {}) {
  const copying = saveCopy ? saveCopy() : null;
  const copied = copying ? (await copying) === true : false;
  const settings = await getSettings();
  if (needsCopy(settings) && !copied) return { erased: false, reason: 'no-copy' };
  await clearAllData();
  if (!keepSnapshots) await Dexie.delete(SNAPSHOTS_DB);
  clearOwnKeys();
  return { erased: true };
}

// Every 'kassa2:' key (theme, snooze, first-launch draft, open sections), except the
// motion switch used by tests and the reduced-motion preference.
// The import marker stays too (stage-4 D13): erasing the successor does not import the old
// base again by itself.
const KEEP_KEYS = new Set(['kassa2:force-motion', 'kassa2:legacy-auto-done']);
function clearOwnKeys() {
  try {
    const keys = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith('kassa2:') && !KEEP_KEYS.has(key)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // no storage (private mode): nothing kept there
  }
}

// ---- Snapshots (kassa2-snapshots) ----

function openSnapshots(DexieClass = Dexie) {
  const snapshots = new DexieClass(SNAPSHOTS_DB);
  snapshots.version(1).stores({ snapshots: 'created_at' });
  return snapshots;
}

let lastSnapshotMs = 0;

// Writes { created_at, reason, schema_version, tables } and keeps the newest SNAPSHOTS_KEEP.
export async function writeSnapshot(reason, tables, schemaVersion = SCHEMA_VERSION, DexieClass = Dexie) {
  const snapshots = openSnapshots(DexieClass);
  try {
    return await snapshots.transaction('rw', snapshots.table('snapshots'), async () => {
      const store = snapshots.table('snapshots');
      const newest = (await store.toCollection().primaryKeys()).at(-1);
      // Keys only go forward, so two snapshots in one millisecond both stay.
      lastSnapshotMs = Math.max(Date.now(), lastSnapshotMs + 1, newest ? Date.parse(newest) + 1 : 0);
      const row = { created_at: new Date(lastSnapshotMs).toISOString(), reason, schema_version: schemaVersion, tables };
      await store.add(row);
      const keys = await store.toCollection().primaryKeys(); // oldest first
      if (keys.length > SNAPSHOTS_KEEP) await store.bulkDelete(keys.slice(0, keys.length - SNAPSHOTS_KEEP));
      return row;
    });
  } finally {
    snapshots.close();
  }
}

export async function listSnapshots(DexieClass = Dexie) {
  if (!(await DexieClass.exists(SNAPSHOTS_DB))) return [];
  const snapshots = openSnapshots(DexieClass);
  try {
    return await snapshots.table('snapshots').reverse().toArray();
  } finally {
    snapshots.close();
  }
}

// Called before db.open(): a database of an older version is copied aside before
// Dexie upgrades it — the app cannot ask for a file at that moment (SPEC §10,
// invariant 12). Opened without a version, as Dexie allows, so nothing is upgraded.
export async function snapshotBeforeMigration(DexieClass = Dexie, name = 'kassa2', targetVersion = SCHEMA_VERSION) {
  if (!(await DexieClass.exists(name))) return false;
  const current = new DexieClass(name);
  await current.open();
  let version;
  const tables = {};
  try {
    version = current.verno;
    if (version >= targetVersion) return false;
    for (const table of current.tables) tables[table.name] = await table.toArray();
  } finally {
    current.close();
  }
  await writeSnapshot('migration', tables, version, DexieClass);
  return true;
}

// ---- Reminders (SPEC §10) ----

// Pure. The banner: never backed up, or more than a day ago. The window: more than
// three days since the last backup (or since the start), unless snoozed.
export function backupReminder(settings, nowIsoText, snoozedUntil = null) {
  if (!needsCopy(settings)) return { banner: false, window: false, days: null };
  const now = Date.parse(nowIsoText);
  const last = settings.last_backup_at ? Date.parse(settings.last_backup_at) : null;
  const ref = last ?? (settings.created_at ? Date.parse(settings.created_at) : now);
  const snoozed = Boolean(snoozedUntil) && now < Date.parse(snoozedUntil);
  return {
    banner: last === null || now - last > DAY_MS,
    window: now - ref > 3 * DAY_MS && !snoozed,
    days: last === null ? null : Math.max(0, Math.floor((now - last) / DAY_MS)),
  };
}

export function snoozeBackupWindow(now = Date.now()) {
  const until = new Date(now + HOUR_MS).toISOString();
  try {
    localStorage.setItem(SNOOZE_KEY, until);
  } catch {
    // no storage: the window shows again on the next start
  }
  return until;
}

export function readSnooze() {
  try {
    return localStorage.getItem(SNOOZE_KEY) || null;
  } catch {
    return null;
  }
}

// After the first screen on a started app: opens «Пора сделать бэкап» when it is due.
// Never throws — a reminder must not break the start.
export async function maybeShowBackupWindow({ now = nowIso() } = {}) {
  try {
    const settings = await getSettings();
    if (!backupReminder(settings, now, readSnooze()).window) return false;
    const { openBackupWindow } = await import('./screens/backup.js');
    return await openBackupWindow({ settings, now });
  } catch (error) {
    console.error(error);
    return false;
  }
}

// ---- Formatting ----

// «05.12.2026, 14:05» in Asia/Bishkek, whatever the phone's zone.
export function formatDateTime(iso) {
  const moment = new Date(iso);
  let time;
  try {
    time = new Intl.DateTimeFormat('ru-RU', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(moment);
  } catch {
    time = new Date(moment.getTime() + 6 * HOUR_MS).toISOString().slice(11, 16);
  }
  return `${formatDate(todayIso(moment))}, ${time}`;
}

// Whole days since a moment, for «Последний бэкап — 01.12.2026 (5 дней назад)».
export function daysSince(iso, now = nowIso()) {
  return Math.max(0, Math.floor((Date.parse(now) - Date.parse(iso)) / DAY_MS));
}
