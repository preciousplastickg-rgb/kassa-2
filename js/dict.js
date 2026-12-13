// Directories (SPEC §5, §8): wallets and people, кто, objects, categories, «за что»,
// tags. Adding, renaming, archive, finish, order, deleting unused rows and merging
// (stage 3), adding from the record form (SPEC §6.2 «Добавить сразу», stage 4), the
// object and full title of a car (§8.3 «Машины в справочниках», 0.4.4) — every change
// with its audit_log row in one transaction (invariants 4, 5).
// Names are unique by the §8.1 norm within their scope (SPEC §8.3):
// wallets and people among all non-car wallets, cars among cars (names and card titles),
// categories within their kind, «за что» within a category, кто, objects and tags in
// the whole table.
import { recordsChanged } from './changes.js';
import { Dexie, PURPOSE_CODES, SERVICE_CATEGORY_CODES, db, insertRow, updateRow, writeAudit } from './db.js';
import {
  LedgerError, MERGE_TABLES, RECORD_TABLES, STARTED_TABLES, addOpenings, checkStarted, moveCarRecords, reassignRefs, toLedgerError,
  undoCarRecords,
} from './ledger.js';
import { CURRENCIES, pluralRu, todayIso } from './money.js';
import { LIMITS, UNITS, cleanName, findSimilar, normFor, normalizeName } from './names.js';

export {
  normalizeName, normalizeParty, shortName, findSimilar, cleanName, normFor, LIMITS, UNITS, splitPurpose,
} from './names.js';

export const DICT_TABLES = ['wallets', 'parties', 'objects', 'categories', 'purposes', 'tags'];

// Categories the app sets or relies on: only renamed, their rules and archive stay (SPEC §5).
// 'car_barter' is «Авто для бартера».
export const FIXED_CATEGORY_CODES = ['opening', 'adjustment', 'loan_interest', 'loan', 'car_income', 'car_barter'];

const OBJECT_RULES = ['required', 'optional', 'hidden'];
const CURRENCY_CODES = new Set(CURRENCIES.map((currency) => currency.code));

// Rename only: no archive, no rule change (SPEC §5).
export function isLocked(table, row) {
  if (!row) return false;
  if (table === 'categories') return FIXED_CATEGORY_CODES.includes(row.code);
  if (table === 'purposes') return Boolean(row.code);
  if (table === 'objects') return row.is_general === true;
  return false;
}

// Rows the app relies on are never deleted: rows with a code, «Общее», «Шеф».
// Whether the row is used is checked separately (whereUsed).
export function isDeletable(table, row) {
  if (!row) return false;
  if (row.code) return false;
  if (row.is_general) return false;
  if (table === 'wallets' && row.boss) return false;
  return true;
}

export function isArchived(table, row) {
  return table === 'objects' ? row?.status === 'done' : row?.archived === true;
}

const PROTECTED_DELETE = 'Эту строку приложение использует — её можно переименовать или убрать в архив';
const PROTECTED_RULES = 'Правила этой категории нужны приложению';
const PROTECTED_ARCHIVE = 'Эту строку можно только переименовать';
const NAME_TAKEN = 'Такое имя уже есть';
const NAME_ARCHIVED = 'Такое имя есть в архиве — верните его оттуда';

// The chip of a category shows `short` (the form, new-record.js). Two chips with the
// same text in one kind would let an expense land in the wrong category, so a label is
// unique within «Расход» or «Приход» like a name (SPEC §8.3). → the other row or null.
export function chipTwin(rows, label, selfId = null) {
  const norm = normalizeName(label);
  if (!norm) return null;
  return rows.find((other) => other.id !== selfId && normalizeName(other.short || other.name) === norm) ?? null;
}

export function chipTakenText(twin) {
  return `Такая подпись чипа уже есть — у «${twin.name}»${twin.archived ? ' (в архиве)' : ''}`;
}

function checkChip(rows, label, selfId = null) {
  const twin = chipTwin(rows, label, selfId);
  if (twin) throw new LedgerError(chipTakenText(twin), { code: 'chip-taken', field: 'short', details: { row: twin } });
}

// «Шеф дал» is a chip of «Приход» too (a move from «Шеф», not a category: form-chips.js
// BOSS_SOURCE), so no income category is named or labelled like it — two equal chips
// would record different things (SPEC §8.3). → the refusal text or null.
export const BOSS_SOURCE_LABEL = 'Шеф дал';
const BOSS_SOURCE_NORM = normalizeName(BOSS_SOURCE_LABEL);

export function bossSourceTaken(kind, label) {
  return kind === 'in' && normalizeName(label) === BOSS_SOURCE_NORM ? `Такая подпись чипа уже есть — у «${BOSS_SOURCE_LABEL}»` : null;
}

function checkBossSource(kind, label, field = 'name') {
  const text = bossSourceTaken(kind, label);
  if (text) throw new LedgerError(text, { code: 'chip-taken', field });
}

function checkTable(table) {
  if (!DICT_TABLES.includes(table)) throw new LedgerError(`Нет справочника «${table}»`, { code: 'invalid' });
}

function notFound() {
  return new LedgerError('Не найдено', { code: 'not-found' });
}

// The clean name and its norm, or a LedgerError for an empty or too long one.
export function checkName(table, text) {
  const name = cleanName(text);
  const norm = normFor(table, name);
  if (!name || !norm) throw new LedgerError('Введите название', { code: 'name-empty', field: 'name' });
  const limit = table === 'tags' ? LIMITS.tag : LIMITS.name;
  if (name.length > limit) {
    const message = table === 'tags' ? `Метка — не длиннее ${limit} знаков` : `Не длиннее ${limit} знаков`;
    throw new LedgerError(message, { code: 'name-long', field: 'name' });
  }
  return { name, norm };
}

// Rows that share the name scope of a row (or of a new row with these fields). Wallets:
// a car among cars (archived included), anything else among the non-car wallets.
export async function scopeRows(table, { kind = null, category_id = null } = {}) {
  if (table === 'wallets') {
    if (kind === 'car') return db.wallets.where('kind').equals('car').toArray();
    return (await db.wallets.toArray()).filter((row) => row.kind !== 'car');
  }
  if (table === 'categories') return db.categories.where('kind').equals(kind).toArray();
  if (table === 'purposes') return db.purposes.where('category_id').equals(category_id).toArray();
  return db.table(table).toArray();
}

// The order group of a wallet or category: wallets of the same kind, categories of the same kind.
async function maxPosition(table, kind) {
  const rows = await db.table(table).where('kind').equals(kind).toArray();
  return rows.reduce((max, row) => Math.max(max, row.position ?? 0), 0);
}

async function objectsMaxPosition() {
  const rows = await db.objects.toArray();
  return rows.reduce((max, row) => Math.max(max, row.position ?? 0), 0);
}

function txTables(table, ...more) {
  return [...new Set([table, ...more, 'audit_log'])];
}

function checkText(value, limit, field) {
  const text = String(value ?? '').trim();
  if (text.length > limit) throw new LedgerError(`Не длиннее ${limit} знаков`, { code: 'name-long', field });
  return text;
}

function checkCurrency(code) {
  if (!CURRENCY_CODES.has(code)) throw new LedgerError('Неизвестная валюта', { code: 'bad-currency', field: 'currency' });
  return code;
}

function checkUnit(unit) {
  const value = unit ?? null;
  if (!UNITS.includes(value)) throw new LedgerError('Неизвестная единица', { code: 'invalid', field: 'unit' });
  return value;
}

// A row back from the archive (objects: back to work). Wallets and categories go to
// the end of their group.
async function revive(table, row) {
  if (table === 'objects') return updateRow('objects', row.id, { status: 'active' }, 'reopen');
  const changes = { archived: false };
  if (table === 'wallets' || table === 'categories') changes.position = (await maxPosition(table, row.kind)) + 1;
  return updateRow(table, row.id, changes, 'unarchive');
}

// An archived wallet with the typed name that is not what is being added: a person
// on «Кошельки» (or a wallet on «Люди»), or a plain person when «Шеф» is added. It is
// not brought back where the user does not look — they return it from its own list.
export function archivedElsewhere(same, { kind, boss = false }) {
  return same.kind !== kind || (Boolean(boss) && !same.boss);
}

export function archivedElsewhereText(same) {
  return `Такое имя есть в архиве в «${same.kind === 'person' ? 'Люди' : 'Кошельки'}» — верните его оттуда`;
}

// Add an entry. Same norm (or alias) as an ACTIVE row of the scope → 'name-taken'
// (details.row = that row). Same as an ARCHIVED row → that row comes back, its name
// kept, with revived: true (SPEC §8.3). → { row, revived }
export async function addEntry(table, fields = {}) {
  checkTable(table);
  const { name, norm } = checkName(table, fields.name);
  return db.transaction('rw', txTables(table, table === 'purposes' ? 'categories' : table), async () => {
    let scope = {};
    if (table === 'wallets') {
      if (fields.kind !== 'money' && fields.kind !== 'person') {
        throw new LedgerError('Кошелёк — «деньги» или человек', { code: 'invalid', field: 'kind' });
      }
      if (fields.boss) {
        if (fields.kind !== 'person') throw new LedgerError('«Шеф» — это человек', { code: 'invalid', field: 'kind' });
        const boss = (await db.wallets.toArray()).find((row) => row.boss);
        if (boss) {
          const message = boss.archived ? '«Шеф» в архиве — верните его оттуда' : '«Шеф» уже есть';
          throw new LedgerError(message, { code: 'boss-exists', details: { row: boss } });
        }
      }
    } else if (table === 'categories') {
      if (fields.kind !== 'in' && fields.kind !== 'out') {
        throw new LedgerError('Категория — расход или приход', { code: 'invalid', field: 'kind' });
      }
      scope = { kind: fields.kind };
    } else if (table === 'purposes') {
      if (!fields.category_id || !(await db.categories.get(fields.category_id))) {
        throw new LedgerError('Категория не найдена', { code: 'not-found', field: 'category' });
      }
      scope = { category_id: fields.category_id };
    }

    const { same } = findSimilar(await scopeRows(table, scope), name, { party: table === 'parties' });
    if (same && !isArchived(table, same)) throw new LedgerError(NAME_TAKEN, { code: 'name-taken', field: 'name', details: { row: same } });
    if (table === 'categories') checkBossSource(fields.kind, name);
    if (same && table === 'wallets' && archivedElsewhere(same, fields)) {
      throw new LedgerError(archivedElsewhereText(same), { code: 'name-archived', field: 'name', details: { row: same } });
    }
    if (same) return { row: await revive(table, same), revived: true };
    if (table === 'categories') checkChip(await scopeRows(table, scope), name);

    let row;
    if (table === 'wallets') {
      row = {
        name, norm, kind: fields.kind, boss: Boolean(fields.boss), currency: checkCurrency(fields.currency ?? 'KGS'),
        position: (await maxPosition('wallets', fields.kind)) + 1, archived: false, note: checkText(fields.note, LIMITS.note, 'note'), car: null,
      };
    } else if (table === 'parties') {
      row = {
        name, norm, aliases: [], phone: checkText(fields.phone, LIMITS.phone, 'phone'), note: checkText(fields.note, LIMITS.note, 'note'), archived: false,
      };
    } else if (table === 'objects') {
      row = {
        name, norm, status: 'active', is_general: false, note: checkText(fields.note, LIMITS.note, 'note'), position: (await objectsMaxPosition()) + 1,
      };
    } else if (table === 'categories') {
      row = {
        name, short: name, kind: fields.kind, code: null, object_rule: 'optional', party_required: false, car_field: false,
        position: (await maxPosition('categories', fields.kind)) + 1, archived: false,
      };
    } else if (table === 'purposes') {
      row = { category_id: fields.category_id, name, norm, aliases: [], unit: checkUnit(fields.unit), code: null, archived: false };
    } else {
      row = { name, norm, aliases: [], archived: false };
    }
    return { row: await insertRow(table, row), revived: false };
  });
}

// A wallet or person with its openings in ONE transaction. Revived → the openings go to it.
// Once that transaction (the outermost one) has committed, the openings it wrote are
// announced to js/changes.js, so the store and the screens count them.
export async function addWallet(fields, openings = [], { today = todayIso() } = {}) {
  const result = await db.transaction('rw', RECORD_TABLES, async () => {
    const { row, revived } = await addEntry('wallets', fields);
    const records = openings?.length ? await addOpenings(row.id, openings, { today }) : [];
    return { row, revived, records };
  });
  if (!Dexie.currentTransaction && result.records.length) recordsChanged(result.records.map((record) => record.id));
  return result;
}

// Cars (SPEC §8.3 «Машины в справочниках») --------------------------------------------

const isCar = (table, row) => table === 'wallets' && row?.kind === 'car';

// A car is found by its name and by the title of its card (the form's car picker labels
// a car by its title): the title counts as one more spelling of the car.
export const carNames = (row) => ({ ...row, aliases: [...(row.aliases ?? []), row.car?.title].filter(Boolean) });

// «Полное название» of a car is unique among the cars (archived included) by the §8.1
// norm, against both the names and the titles of the OTHER cars — the picker shows it.
// A title that is the car's own name adds no new spelling and is never refused (two
// migrated cars may share a name). → the other car or null
export function carTitleTwin(cars, title, self) {
  const norm = normalizeName(title);
  if (!norm || norm === normalizeName(self?.name ?? '')) return null;
  return cars.find((other) => other.id !== self?.id
    && (normalizeName(other.name) === norm || normalizeName(other.car?.title ?? '') === norm)) ?? null;
}

export function carTitleTakenText(twin) {
  return `Такое название уже есть — у «${twin.name}»`;
}

// The tail of a toast after the car's records followed its object (setCarObject, an
// archived car without an object brought back by addCar): « · записей перенесено: N»,
// nothing when none moved.
export function carMovedText(moved = []) {
  return moved.length ? ` · записей перенесено: ${moved.length}` : '';
}

// Rename (SPEC §8.3). Same norm as the row itself → only the spelling changes. Taken by
// another active row → 'name-taken'; by an archived one → 'name-archived'. A category
// chip label that was the name follows the new name; so does the title of a car card
// (a car's name is also checked against the titles of the other cars). options.carTitle:
// the car's title to set as it is (the undo of a rename puts the old one back).
export async function renameEntry(table, id, text, { carTitle } = {}) {
  checkTable(table);
  const { name, norm } = checkName(table, text);
  return db.transaction('rw', txTables(table), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    const car = isCar(table, row);
    if (row.name === name && !(car && carTitle !== undefined && carTitle !== (row.car?.title ?? null))) return row;
    const ownNorm = row.norm ?? normFor(table, row.name);
    if (norm !== ownNorm) {
      let others = (await scopeRows(table, row)).filter((other) => other.id !== id);
      if (car) others = others.map(carNames);
      const { same } = findSimilar(others, name, { party: table === 'parties' });
      if (same && !isArchived(table, same)) throw new LedgerError(NAME_TAKEN, { code: 'name-taken', field: 'name', details: { row: same } });
      if (same) throw new LedgerError(NAME_ARCHIVED, { code: 'name-archived', field: 'name', details: { row: same } });
    }
    const changes = { name };
    if (car && row.car) {
      if (carTitle !== undefined) changes.car = { ...row.car, title: carTitle };
      else if (row.car.title === row.name) changes.car = { ...row.car, title: name };
    }
    if (table === 'categories') {
      // The «Приход» chips show the name (new-record.js quickIn).
      if (normalizeName(name) !== normalizeName(row.name)) checkBossSource(row.kind, name);
      // The chip label that was the name follows it (SPEC §8.3).
      if (row.short === row.name) {
        if (normalizeName(name) !== normalizeName(row.short)) checkChip(await scopeRows(table, row), name, id);
        changes.short = name;
      }
    } else {
      changes.norm = norm;
    }
    return updateRow(table, id, changes, 'rename');
  });
}

// The car card's own fields edited in the car window / card (stage-6 plan §3.4), with
// their limits after cleanName; receipt_rate, received_date, buyer_id follow the receipt
// (ledger.js syncCar).
const CAR_TEXT_LIMITS = { apartment: 20, plate_vin: 40, location: 60 };
const CAR_KEYS = new Set(['title', ...Object.keys(CAR_TEXT_LIMITS)]);

const EDITABLE = {
  wallets: ['currency', 'note', 'title', ...Object.keys(CAR_TEXT_LIMITS)],
  parties: ['phone', 'note'],
  objects: ['note'],
  categories: ['short', 'object_rule', 'party_required'],
  purposes: ['unit'],
  tags: [],
};

// Other fields of a row: wallets { currency, note, title, apartment, plate_vin, location },
// parties { phone, note }, objects { note }, categories { short, object_rule,
// party_required }, purposes { unit }. Locked categories keep their rules ('protected').
// title — only of a car: «Полное название» of its card (≤ 80, empty → the name), unique
// as carTitleTwin says ('title-taken'). apartment (≤ 20), plate_vin (≤ 40), location
// (≤ 60) — only of a car (stage 6): «Квартира», «VIN / номер», «Где стоит» of its card,
// empty → ''. The car keys go into row.car in one updateRow.
export async function updateEntry(table, id, changes = {}) {
  checkTable(table);
  const keys = Object.keys(changes);
  const unknown = keys.filter((key) => !EDITABLE[table].includes(key));
  if (unknown.length) throw new LedgerError('Это поле здесь не меняется', { code: 'invalid', field: unknown[0] });
  return db.transaction('rw', txTables(table), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    const clean = {};
    for (const key of keys) {
      const value = changes[key];
      if (key === 'currency') clean.currency = checkCurrency(value);
      else if (key === 'note') clean.note = checkText(value, LIMITS.note, 'note');
      else if (key === 'phone') clean.phone = cleanName(checkText(value, LIMITS.phone, 'phone'));
      else if (key === 'unit') clean.unit = checkUnit(value);
      else if (key === 'short') {
        const short = cleanName(value);
        if (short.length > LIMITS.short) throw new LedgerError(`Не длиннее ${LIMITS.short} знаков`, { code: 'name-long', field: 'short' });
        clean.short = short || row.name; // an empty label means the name itself
        if (normalizeName(clean.short) !== normalizeName(row.short || row.name)) {
          checkBossSource(row.kind, clean.short, 'short');
          checkChip(await scopeRows(table, row), clean.short, id);
        }
      } else if (key === 'object_rule' || key === 'party_required') {
        if (isLocked(table, row) && value !== row[key]) throw new LedgerError(PROTECTED_RULES, { code: 'protected', field: key });
        if (key === 'object_rule' && !OBJECT_RULES.includes(value)) throw new LedgerError('Неизвестное правило', { code: 'invalid', field: key });
        if (key === 'party_required' && typeof value !== 'boolean') throw new LedgerError('Неизвестное правило', { code: 'invalid', field: key });
        clean[key] = value;
      } else if (key === 'title') {
        if (!isCar(table, row)) throw new LedgerError('Это поле здесь не меняется', { code: 'invalid', field: key });
        const title = cleanName(value);
        if (title.length > LIMITS.name) throw new LedgerError(`Не длиннее ${LIMITS.name} знаков`, { code: 'name-long', field: key });
        clean.title = title || row.name; // an empty title means the name itself
        const twin = carTitleTwin(await scopeRows('wallets', { kind: 'car' }), clean.title, row);
        if (twin) throw new LedgerError(carTitleTakenText(twin), { code: 'title-taken', field: key, details: { row: twin } });
      } else if (key in CAR_TEXT_LIMITS) {
        if (!isCar(table, row)) throw new LedgerError('Это поле здесь не меняется', { code: 'invalid', field: key });
        clean[key] = checkText(cleanName(String(value ?? '')), CAR_TEXT_LIMITS[key], key);
      }
    }
    // A car field never set (null) is the same as an empty one.
    const stored = (key) => (CAR_KEYS.has(key) ? row.car?.[key] ?? (key === 'title' ? null : '') : row[key]);
    if (keys.every((key) => clean[key] === stored(key))) return row;
    const fields = {};
    const card = {};
    for (const [key, value] of Object.entries(clean)) (CAR_KEYS.has(key) ? card : fields)[key] = value;
    if (Object.keys(card).length) fields.car = { ...(row.car ?? newCarCard(row.name, null)), ...card };
    return updateRow(table, id, fields);
  });
}

// To the archive (objects: finishObject). Locked rows → 'protected'.
export async function archiveEntry(table, id) {
  checkTable(table);
  if (table === 'objects') return finishObject(id);
  return db.transaction('rw', txTables(table), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    if (isLocked(table, row)) throw new LedgerError(PROTECTED_ARCHIVE, { code: 'protected' });
    if (row.archived) return row;
    return updateRow(table, id, { archived: true }, 'archive');
  });
}

// Back from the archive: wallets and categories go to the end of their group.
export async function unarchiveEntry(table, id) {
  checkTable(table);
  if (table === 'objects') return reopenObject(id);
  return db.transaction('rw', txTables(table), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    if (!row.archived) return row;
    return revive(table, row);
  });
}

// An object is finished instead of archived (SPEC §8.3); «Общее» stays.
export async function finishObject(id) {
  return db.transaction('rw', db.objects, db.audit_log, async () => {
    const row = await db.objects.get(id);
    if (!row) throw notFound();
    if (row.is_general) throw new LedgerError('«Общее» нельзя завершить', { code: 'protected' });
    if (row.status === 'done') return row;
    return updateRow('objects', id, { status: 'done' }, 'finish');
  });
}

export async function reopenObject(id) {
  return db.transaction('rw', db.objects, db.audit_log, async () => {
    const row = await db.objects.get(id);
    if (!row) throw notFound();
    if (row.status === 'active') return row;
    return updateRow('objects', id, { status: 'active' }, 'reopen');
  });
}

// Where a row is used --------------------------------------------------------------

const WHERE_USED_TABLES = ['records', 'templates', 'loans', 'wallets', 'purposes'];

// One equals() per id: it reads the keys in one request, while anyOf() walks a cursor
// key by key — about a second in WebKit for a wallet used by 24 000 records, and the
// row's card waits for it (stage-2 Test phase, 50 000 records).
async function recordKeys(field, ids) {
  const lists = await Promise.all(ids.map((id) => db.records.where(field).equals(id).primaryKeys()));
  return lists.flat();
}

// A deleted template (stage 6, deleted_at) uses nothing: the user no longer sees it, and
// restoreTemplate drops the ids that are gone.
function templateUses(template, test) {
  return !template.deleted_at && test(template.draft ?? {});
}

// Every reference to a directory row, deleted records included. Car cards count as
// «машина», «за что» of a category count as the category's.
// → { total, records, templates, loans, cars, text }
export async function whereUsed(table, id) {
  checkTable(table);
  const keys = new Set();
  const add = (list) => list.forEach((key) => keys.add(key));
  let templateTest = () => false;
  let loans = 0;
  let cars = 0;
  const carWallets = async () => (await db.wallets.where('kind').equals('car').toArray()).filter((row) => row.id !== id);

  if (table === 'wallets') {
    for (const field of ['wallet_id', 'to_wallet_id', 'car_id']) add(await recordKeys(field, [id]));
    templateTest = (draft) => draft.wallet_id === id || draft.to_wallet_id === id || draft.car_id === id;
  } else if (table === 'parties') {
    add(await recordKeys('party_id', [id]));
    loans = await db.loans.where('party_id').equals(id).filter((loan) => !loan.deleted_at).count(); // a deleted loan never blocks (stage 5)
    cars = (await carWallets()).filter((row) => row.car?.buyer_id === id).length;
    templateTest = (draft) => draft.party_id === id;
  } else if (table === 'objects') {
    add(await recordKeys('object_id', [id]));
    cars = (await carWallets()).filter((row) => row.car?.object_id === id).length;
    templateTest = (draft) => draft.object_id === id;
  } else if (table === 'categories') {
    const purposeIds = await db.purposes.where('category_id').equals(id).primaryKeys();
    add(await recordKeys('category_id', [id]));
    add(await recordKeys('purpose_id', purposeIds));
    templateTest = (draft) => draft.category_id === id || purposeIds.includes(draft.purpose_id);
  } else if (table === 'purposes') {
    add(await recordKeys('purpose_id', [id]));
    templateTest = (draft) => draft.purpose_id === id;
  } else if (table === 'tags') {
    add(await recordKeys('tag_ids', [id]));
    templateTest = (draft) => Array.isArray(draft.tag_ids) && draft.tag_ids.includes(id);
  }
  const templates = (await db.templates.toArray()).filter((template) => templateUses(template, templateTest)).length;
  const records = keys.size;
  const parts = [];
  if (records) parts.push(`${records} ${pluralRu(records, ['запись', 'записи', 'записей'])}`);
  if (templates) parts.push(`${templates} ${pluralRu(templates, ['регулярный платёж', 'регулярных платежа', 'регулярных платежей'])}`);
  if (loans) parts.push(`${loans} ${pluralRu(loans, ['заём', 'займа', 'займов'])}`);
  if (cars) parts.push(`${cars} ${pluralRu(cars, ['машина', 'машины', 'машин'])}`);
  const total = records + templates + loans + cars;
  return { total, records, templates, loans, cars, text: total ? `Используется: ${parts.join(', ')}` : '' };
}

// Delete and undo ------------------------------------------------------------------

// Physical delete of an UNUSED directory row (records are never deleted, invariant 6).
// A category goes together with its «за что» (all unused by then). → the deleted row
// (a category carries .purposes).
export async function deleteEntry(table, id) {
  checkTable(table);
  return db.transaction('rw', txTables(table, ...WHERE_USED_TABLES), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    if (!isDeletable(table, row)) throw new LedgerError(PROTECTED_DELETE, { code: 'protected' });
    const usage = await whereUsed(table, id);
    if (usage.total > 0) throw new LedgerError(usage.text, { code: 'in-use', details: usage });
    let purposes = [];
    if (table === 'categories') {
      purposes = await db.purposes.where('category_id').equals(id).toArray();
      for (const purpose of purposes) {
        await db.purposes.delete(purpose.id);
        await writeAudit('purposes', purpose.id, 'delete', purpose, null);
      }
    }
    await db.table(table).delete(id);
    await writeAudit(table, id, 'delete', row, null);
    return table === 'categories' ? { ...row, purposes } : row;
  });
}

// Undo of deleteEntry: the same row(s) with the same id. The name taken meanwhile in
// the scope → 'name-taken', nothing changes.
export async function restoreEntry(table, deleted) {
  checkTable(table);
  const { purposes = [], ...row } = deleted;
  return db.transaction('rw', txTables(table, 'purposes', 'settings'), async () => {
    await checkStarted();
    const present = await db.table(table).get(row.id);
    if (present) return present;
    const { same } = findSimilar(await scopeRows(table, row), row.name, { party: table === 'parties' });
    if (same) throw new LedgerError(NAME_TAKEN, { code: 'name-taken', field: 'name', details: { row: same } });
    await db.table(table).add(row);
    await writeAudit(table, row.id, 'restore', null, row);
    for (const purpose of table === 'categories' ? purposes : []) {
      await db.purposes.add(purpose);
      await writeAudit('purposes', purpose.id, 'restore', null, purpose);
    }
    return row;
  });
}

// Order ------------------------------------------------------------------------------

const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name), 'ru');

// The ACTIVE rows a wallet or category is ordered among: wallets of its kind (the boss
// never moves), categories of its kind without service ones.
async function orderGroup(table, row) {
  const rows = await db.table(table).where('kind').equals(row.kind).toArray();
  return rows
    .filter((other) => !other.archived && (table === 'wallets' ? !other.boss : !SERVICE_CATEGORY_CODES.includes(other.code)))
    .sort(byPosition);
}

// «Выше» (-1) / «Ниже» (+1): swaps with the neighbour in the group and renumbers the
// group 1..n. At an end, for the boss, an archived or a service row — no change.
// → rows of the group in order
export async function moveEntry(table, id, delta) {
  if (table !== 'wallets' && table !== 'categories') throw new LedgerError('Порядок здесь — по алфавиту', { code: 'invalid' });
  return db.transaction('rw', txTables(table), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    const group = await orderGroup(table, row);
    const index = group.findIndex((other) => other.id === id);
    const target = index + Math.sign(delta);
    if (index === -1 || target < 0 || target >= group.length) return group;
    [group[index], group[target]] = [group[target], group[index]];
    // People are numbered after «Шеф», so no person shares the boss's position and a
    // position-then-name sort still puts the boss first.
    const boss = table === 'wallets' ? (await db.wallets.where('kind').equals(row.kind).toArray()).find((other) => other.boss) : null;
    const base = boss?.position ?? 0;
    const result = [];
    for (const [at, other] of group.entries()) {
      const position = base + at + 1;
      result.push(other.position === position ? other : await updateRow(table, other.id, { position }, 'move'));
    }
    return result;
  });
}

// Merge «Объединить с…» (SPEC §8.3, example J; stage 3) ----------------------------

// Directories whose rows can be merged: кто, «за что» (within its category), метки.
export const MERGE_DIRS = ['parties', 'purposes', 'tags'];

const PROTECTED_MERGE = 'Эту строку приложение использует — её нельзя объединить в другую';

// Whether a row may be merged into another one: a row with a code («Бухгалтерия»,
// «Банковские комиссии»…) stays — the app finds it by that code.
export function isMergeable(table, row) {
  return MERGE_DIRS.includes(table) && Boolean(row) && !row.code;
}

// The aliases of `into` after `from` is merged into it: from's name and aliases are
// added as typed, each skipped when its norm is into's own norm or already there.
export function mergedAliases(table, into, from) {
  const aliases = [...(into.aliases ?? [])];
  const seen = new Set([into.norm ?? normFor(table, into.name), ...aliases.map((alias) => normFor(table, alias))]);
  for (const alias of [from.name, ...(from.aliases ?? [])]) {
    const norm = normFor(table, alias);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    aliases.push(alias);
  }
  return aliases;
}

// What `from` keeps after a merge besides its name: its phone where `into` has none, its
// note added to `into`'s (a different phone goes into the note too), its unit where
// `into` has none. Only fields the rows have. → fields to write into `into`
export function mergedDetails(into, from) {
  const fields = {};
  const text = (value) => cleanName(value ?? '');
  const notes = [text(into.note)];
  if ('phone' in into || 'phone' in from) {
    const [mine, theirs] = [text(into.phone), text(from.phone)];
    if (!mine && theirs) fields.phone = theirs;
    else if (mine && theirs && normalizeName(mine) !== normalizeName(theirs)) notes.push(theirs);
  }
  if ('unit' in into && !into.unit && from.unit) fields.unit = from.unit;
  if ('note' in into || 'note' in from) {
    const theirs = text(from.note);
    if (theirs && !notes.includes(theirs)) notes.push(theirs);
    const note = notes.filter(Boolean).join(' · ').slice(0, LIMITS.note).trim();
    if (note !== text(into.note)) fields.note = note;
  }
  return fields;
}

// Counts on screens: «1 200 записей» (no-break space between the thousands).
const groupCount = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

// The question before a merge (stage-3 plan 2.9). records: the records of `from`,
// deleted ones included (whereUsed); with none the first sentence is left out. warnings:
// texts of the advances the merge makes new or deeper (two кто, SPEC §7.2), one sentence.
export function mergeConfirmText(fromName, intoName, records, warnings = []) {
  const parts = [];
  if (records > 0) {
    const noun = pluralRu(records, ['запись', 'записи', 'записей']);
    parts.push(`${groupCount(records)} ${noun} «${fromName}» ${noun === 'запись' ? 'перейдёт' : 'перейдут'} к «${intoName}».`);
  }
  parts.push(`«${fromName}» станет другим написанием «${intoName}»: при вводе найдётся «${intoName}».`);
  if (warnings.length) parts.push(`После объединения: ${warnings.join('; ')}.`);
  parts.push('Отменить нельзя.');
  return parts.join(' ');
}

// SPEC §8.3 «Объединить». table: 'parties' | 'purposes' | 'tags'. ONE transaction over
// MERGE_TABLES: every reference to `fromId` moves to `intoId` (ledger.reassignRefs:
// records incl. deleted ones, templates, loans, car buyers — records keep updated_at);
// from's name and aliases become aliases of `into` (audit 'merge-into'); the `from` row
// is deleted (audit 'merge', after = { into }). Refusals: a row missing ('not-found');
// the same row ('invalid'); «за что» of another category ('merge-scope'); `from` with a
// code ('protected'); `into` in the archive ('invalid'). It cannot be undone — the
// screen asks first. After the commit the moved records go to js/changes.js.
// → { into: the updated row, moved: { records: [ids], templates, loans, cars } }
export async function mergeEntry(table, fromId, intoId) {
  if (!MERGE_DIRS.includes(table)) throw new LedgerError('Объединять можно только «кому и от кого», «за что» и метки', { code: 'invalid' });
  if (!fromId || !intoId) throw notFound();
  let result;
  try {
    result = await db.transaction('rw', MERGE_TABLES, async () => {
      const [from, into] = await Promise.all([db.table(table).get(fromId), db.table(table).get(intoId)]);
      if (!from || !into) throw notFound();
      if (from.id === into.id) throw new LedgerError('Это та же строка', { code: 'invalid' });
      if (table === 'purposes' && from.category_id !== into.category_id) {
        throw new LedgerError('Объединять «за что» можно только внутри категории', { code: 'merge-scope' });
      }
      if (!isMergeable(table, from)) throw new LedgerError(PROTECTED_MERGE, { code: 'protected' });
      if (isArchived(table, into)) throw new LedgerError('Объединять можно только со строкой не из архива', { code: 'invalid' });

      const moved = await reassignRefs(table, from.id, into.id);
      const after = await updateRow(table, into.id, { aliases: mergedAliases(table, into, from), ...mergedDetails(into, from) }, 'merge-into');
      await db.table(table).delete(from.id);
      await writeAudit(table, from.id, 'merge', from, { into: into.id });
      return { into: after, moved };
    });
  } catch (error) {
    throw toLedgerError(error);
  }
  if (!Dexie.currentTransaction && result.moved.records.length) recordsChanged(result.moved.records);
  return result;
}

// Search in a directory list (Ещё → Кому и от кого): name, phone and the names merged into the
// row (aliases). needle: normalizeName of the typed text; empty → every row.
export function matchesSearch(row, needle) {
  if (!needle) return true;
  if (normalizeName(`${row.name} ${row.phone ?? ''}`).includes(needle)) return true;
  return (row.aliases ?? []).some((alias) => normalizeName(alias).includes(needle));
}

// Adding from the record form (SPEC §6.2 «Добавить сразу», inline-add plan 3.1) -------

// Categories the app sets itself, by kind: the form never adds, takes or chooses them.
// Mirrors SERVICE_OUT / SERVICE_IN of ledger.js checkRecord (not exported there).
const FORM_SERVICE_CATEGORIES = {
  out: new Set(['opening', 'adjustment', 'loan_interest']),
  in: new Set(['opening', 'adjustment', 'car_income', 'loan']),
};

const SERVICE_CATEGORY = 'Эту категорию приложение ставит само';
const SERVICE_PURPOSE = 'Это «за что» приложение ставит само';
const WALLET_TAKEN = 'Такое имя уже есть у кошелька';
const BAD_CATEGORY = 'Категория не подходит';
const BOSS_NORM = normalizeName('Шеф');

const isFormService = (category) => FORM_SERVICE_CATEGORIES[category?.kind]?.has(category?.code) === true;

// A category «за что» is added to (or moved into) from the form: an active expense
// category the user chooses, not a service one.
function formPurposeCategory(category) {
  return Boolean(category) && category.kind === 'out' && !category.archived && !isFormService(category);
}

// A database failure of a form write in words. verb: 'добавить' → «Не получилось
// добавить: на телефоне не хватает места». A LedgerError passes as it is.
export function formWriteError(error, verb) {
  if (error instanceof LedgerError) return error;
  const names = [error?.name, error?.inner?.name, error?.inner?.inner?.name];
  let reason;
  if (names.includes('QuotaExceededError')) reason = 'на телефоне не хватает места';
  else if (names.includes('AbortError')) reason = 'запись прервалась — попробуйте ещё раз';
  else reason = error?.message || String(error);
  return new LedgerError(`Не получилось ${verb}: ${reason}`, { code: 'write-failed', details: { cause: error } });
}

// One rw transaction of a form write. Only the outermost one puts a database failure
// into words; inside a caller's transaction (saveDraft) the raw error goes up and the
// caller says «Не получилось сохранить: …».
async function formWrite(verb, tables, body) {
  const outer = Boolean(Dexie.currentTransaction);
  try {
    return await db.transaction('rw', tables, body);
  } catch (error) {
    throw outer ? error : formWriteError(error, verb);
  }
}

function walletTaken(row) {
  return new LedgerError(WALLET_TAKEN, { code: 'name-taken', field: 'person', details: { row } });
}

// «Шеф» typed where no wallet has that name: the boss is added in «Люди» only.
async function bossNameError() {
  const boss = (await db.wallets.toArray()).find((row) => row.boss) ?? null;
  const message = boss ? `Кошелёк шефа — «${boss.name}»` : '„Шеф“ добавляется в «Ещё → Справочники → Люди»';
  return new LedgerError(message, { code: 'boss-name', field: 'name', details: { row: boss } });
}

// SPEC §6.2 «Добавить сразу». table: 'wallets' | 'parties' | 'objects' | 'categories' |
// 'purposes' | 'tags'. fields: as addEntry, plus for wallets { kind: 'money' | 'person',
// currency, take: 'any' | 'person' } (the boss is never set). ONE transaction, nested in
// the caller's when there is one (saveDraft):
// - an ACTIVE row of the scope with the name (norm or alias, §8.1) is taken, nothing is
//   written; wallets, take 'person' («Выдать»): only a plain person, a money wallet or
//   the boss → 'name-taken';
// - an ARCHIVED row comes back (audit 'unarchive', objects 'reopen'; a wallet of the other
//   kind → 'name-archived'); the boss never does ('name-taken' / 'boss-name');
// - else a new row with addEntry's defaults (audit 'create'): «Шеф» is never added
//   ('boss-name'); a category named like another one's chip label is that category
//   (archived → 'chip-taken'); an income category is never named «Шеф дал» ('chip-taken').
// Service categories and «Разница по бартеру» are never added nor taken
// ('service-category' / 'service-purpose'); «за что» go only into an active expense
// category the user chooses ('invalid'). → { row, taken, revived }
export async function addFromForm(table, fields = {}) {
  checkTable(table);
  const { name } = checkName(table, fields.name);
  return formWrite('добавить', txTables(table, table === 'purposes' ? 'categories' : table), async () => {
    let scope = {};
    if (table === 'wallets') {
      if (fields.kind !== 'money' && fields.kind !== 'person') {
        throw new LedgerError('Кошелёк — «деньги» или человек', { code: 'invalid', field: 'kind' });
      }
    } else if (table === 'categories') {
      if (fields.kind !== 'in' && fields.kind !== 'out') {
        throw new LedgerError('Категория — расход или приход', { code: 'invalid', field: 'kind' });
      }
      scope = { kind: fields.kind };
    } else if (table === 'purposes') {
      const category = fields.category_id ? await db.categories.get(fields.category_id) : null;
      if (!category) throw new LedgerError('Категория не найдена', { code: 'not-found', field: 'category' });
      if (!formPurposeCategory(category)) throw new LedgerError(BAD_CATEGORY, { code: 'invalid', field: 'category' });
      scope = { category_id: category.id };
    }
    const forPerson = table === 'wallets' && fields.take === 'person';
    const rows = await scopeRows(table, scope);
    const { same } = findSimilar(rows, name, { party: table === 'parties' });
    // An active category of that name (made before this rule) is taken as it is.
    if (table === 'categories' && !(same && !isArchived(table, same))) checkBossSource(fields.kind, name);
    const add = async () => {
      const { row, revived } = await addEntry(table, { ...fields, name, boss: false });
      return { row, taken: false, revived };
    };

    if (same) {
      if (table === 'categories' && isFormService(same)) {
        throw new LedgerError(SERVICE_CATEGORY, { code: 'service-category', field: 'name', details: { row: same } });
      }
      if (table === 'purposes' && same.code === PURPOSE_CODES.barterDifference) {
        throw new LedgerError(SERVICE_PURPOSE, { code: 'service-purpose', field: 'name', details: { row: same } });
      }
      if (!isArchived(table, same)) {
        if (forPerson && (same.kind !== 'person' || same.boss)) throw walletTaken(same);
        return { row: same, taken: true, revived: false };
      }
      if (table === 'wallets' && same.boss) {
        if (forPerson) throw walletTaken(same);
        throw new LedgerError('„Шеф“ в архиве — верните его оттуда', { code: 'boss-name', field: 'name', details: { row: same } });
      }
      return add(); // back from the archive, or 'name-archived'
    }

    if (table === 'wallets' && normalizeName(name) === BOSS_NORM) throw await bossNameError();
    if (table === 'categories') {
      const twin = chipTwin(rows, name);
      if (twin && isFormService(twin)) {
        throw new LedgerError(SERVICE_CATEGORY, { code: 'service-category', field: 'name', details: { row: twin } });
      }
      if (twin?.archived) throw new LedgerError(chipTakenText(twin), { code: 'chip-taken', field: 'name', details: { row: twin } });
      if (twin) return { row: twin, taken: true, revived: false };
    }
    return add();
  });
}

// The card of a car added in the form; the rest of it comes in stage 6 (SPEC §4.1).
function newCarCard(title, objectId) {
  return {
    title, plate_vin: null, buyer_id: null, object_id: objectId, apartment: null, location: null, receipt_rate: null,
    received_date: null, legacy: false,
  };
}

// A car wallet from the form (SPEC §6.2 «Добавить сразу») and «+ Новая машина» (§8.3).
// fields { name, object_id?, currency? = 'KGS' }. The name is unique among the cars,
// archived included (it may be a money wallet's, a person's or a party's too). A car of
// that name or title: active → taken, object_id ignored (migrated cars may share a name:
// the first active one); archived → back at the end of the cars with its own object. An
// archived car with no object gets the given one, and its records follow as with
// setCarObject (ledger.moveCarRecords from «no object», same transaction): otherwise they
// would stay without an object until their next save. A new car needs its object
// ('need-object'): ledger.js takes the object of the car's records from car.object_id; a
// finished object is allowed. After the commit the moved records and the car's own
// wallet records go to js/changes.js. → { row, taken, revived, moved: [{ before, after }] }
export async function addCar(fields = {}) {
  const { name, norm } = checkName('wallets', fields.name);
  const objectId = fields.object_id ?? null;
  const result = await formWrite('добавить', RECORD_TABLES, async () => {
    const cars = await scopeRows('wallets', { kind: 'car' });
    const { same: match } = findSimilar(cars.map(carNames), name);
    const same = match ? cars.find((row) => row.id === match.id) : null;
    if (same && !same.archived) return { row: same, taken: true, revived: false };
    if (objectId && !(await db.objects.get(objectId))) {
      throw new LedgerError('Объект не найден', { code: 'not-found', field: 'object' });
    }
    const position = (await maxPosition('wallets', 'car')) + 1;
    if (same) {
      const changes = { archived: false, position };
      let follow = { moved: [], dependent: [] };
      if (!same.car?.object_id && objectId) {
        changes.car = { ...newCarCard(same.name, null), ...(same.car ?? {}), object_id: objectId };
        follow = await moveCarRecords(same.id, null, objectId);
      }
      return { row: await updateRow('wallets', same.id, changes, 'unarchive'), taken: false, revived: true, ...follow };
    }
    if (!objectId) throw new LedgerError('Выберите объект машины', { code: 'need-object', field: 'object' });
    const row = await insertRow('wallets', {
      name, norm, kind: 'car', boss: false, currency: checkCurrency(fields.currency ?? 'KGS'), position, archived: false, note: '',
      car: newCarCard(name, objectId),
    });
    return { row, taken: false, revived: false };
  });
  const { moved = [], dependent = [], ...change } = result;
  const ids = [...moved.map(({ after }) => after.id), ...dependent];
  if (!Dexie.currentTransaction && ids.length) recordsChanged(ids);
  return { ...change, moved };
}

// «Объект машины» in Ещё → Справочники → Машины (SPEC §8.3 «Машины в справочниках»).
// ONE transaction: the car card's object_id and, through ledger.moveCarRecords, the
// car's records that sit on its old object (car_id = this car, a car_field category,
// object_id = the car's old object — none only when the car had none — deleted ones
// too) — each with updated_at and an audit row, numbers kept. Its other records stay:
// ledger.js gives them the car's object on their next save. A finished object is allowed (as in addCar). The same
// object → nothing is written (changed: false). Refusals: 'not-found' (car or object),
// not a car → 'invalid'. After the commit the moved records and the records of the car's
// own wallet (flatten reads the car's object, «Разница по бартеру») go to js/changes.js.
// → { changed, before, after (car rows), object, moved: [{ before, after }] }
export async function setCarObject(id, objectId) {
  let result;
  try {
    result = await db.transaction('rw', RECORD_TABLES, async () => {
      const before = id ? await db.wallets.get(id) : null;
      if (!before) throw notFound();
      if (before.kind !== 'car') throw new LedgerError('Это не машина', { code: 'invalid' });
      const object = objectId ? await db.objects.get(objectId) : null;
      if (!object) throw new LedgerError('Объект не найден', { code: 'not-found', field: 'object' });
      const from = before.car?.object_id ?? null;
      if (from === object.id) return { changed: false, before, after: before, object, moved: [], dependent: [] };
      const { moved, dependent } = await moveCarRecords(before.id, from, object.id);
      const car = { ...(before.car ?? newCarCard(before.name, null)), object_id: object.id };
      const after = await updateRow('wallets', before.id, { car }, 'car-object');
      return { changed: true, before, after, object, moved, dependent };
    });
  } catch (error) {
    throw toLedgerError(error);
  }
  const { dependent, ...change } = result;
  const ids = [...change.moved.map(({ after }) => after.id), ...dependent];
  if (!Dexie.currentTransaction && ids.length) recordsChanged(ids);
  return change;
}

// Same stored row: every field equal (JSON per value, rows are plain data).
function sameStored(a, b) {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => JSON.stringify(a[key] ?? null) === JSON.stringify(b[key] ?? null));
}

// «Отменить» of setCarObject: the car and exactly the moved records back as they were
// (same updated_at), audit 'undo', in one transaction. The car or a moved record
// changed since, or the data replaced → 'stale', nothing changes. → the car row
export async function undoCarObject(change) {
  if (!change?.changed) return change?.before ?? null;
  let dependent;
  try {
    dependent = await db.transaction('rw', STARTED_TABLES, async () => {
      await checkStarted();
      const current = await db.wallets.get(change.before.id);
      if (!sameStored(current, change.after)) {
        throw new LedgerError('Машина уже изменена — отменять нечего', { code: 'stale' });
      }
      await undoCarRecords(change.moved);
      await db.wallets.put(change.before);
      await writeAudit('wallets', change.before.id, 'undo', current, change.before);
      return db.records.where('wallet_id').equals(change.before.id).primaryKeys();
    });
  } catch (error) {
    throw toLedgerError(error);
  }
  const ids = [...change.moved.map(({ before }) => before.id), ...dependent];
  if (!Dexie.currentTransaction && ids.length) recordsChanged(ids);
  return change.before;
}

// An unused «за что» added in the form follows the record's new category (SPEC §6.2
// «Добавить сразу подробно»). The target category has a row of that name (norm or alias,
// archived included) → that row is the one (an archived one comes back) and the moved
// row, unused, is deleted (§8.3, audit 'delete'); else the row moves (audit
// 'move-category'). The same category → nothing is written. Refusals: 'not-found'; a row
// with a code, or a twin the form never offers («Разница по бартеру») → 'protected'; used
// by a record (deleted ones too) or a template → 'in-use'; a target that is not an active
// expense category the user chooses → 'invalid'. → { row, merged }
export async function movePurpose(id, categoryId) {
  return formWrite('перенести «за что»', txTables('purposes', 'categories', ...WHERE_USED_TABLES), async () => {
    const row = id ? await db.purposes.get(id) : null;
    if (!row) throw notFound();
    if (row.category_id === categoryId) return { row, merged: false };
    if (row.code) throw new LedgerError(PROTECTED_ARCHIVE, { code: 'protected' });
    const usage = await whereUsed('purposes', id);
    if (usage.total > 0) throw new LedgerError(usage.text, { code: 'in-use', details: usage });
    const target = categoryId ? await db.categories.get(categoryId) : null;
    if (!formPurposeCategory(target)) throw new LedgerError(BAD_CATEGORY, { code: 'invalid', field: 'category' });
    const { same: twin } = findSimilar(await scopeRows('purposes', { category_id: target.id }), row.name);
    if (twin?.code === PURPOSE_CODES.barterDifference) throw new LedgerError(SERVICE_PURPOSE, { code: 'protected', details: { row: twin } });
    if (twin) {
      const into = twin.archived ? await revive('purposes', twin) : twin;
      await db.purposes.delete(row.id);
      await writeAudit('purposes', row.id, 'delete', row, null);
      return { row: into, merged: true };
    }
    return { row: await updateRow('purposes', id, { category_id: target.id }, 'move-category'), merged: false };
  });
}
