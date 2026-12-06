// Directories (SPEC §5, §8): wallets and people, кто, objects, categories, «за что»,
// tags. Adding, renaming, archive, finish, order and deleting unused rows — every
// change with its audit_log row in one transaction (invariants 4, 5). Merging is
// stage 3. Names are unique by the §8.1 norm within their scope (SPEC §8.3):
// wallets and people among all non-car wallets, categories within their kind,
// «за что» within a category, кто, objects and tags in the whole table.
import { SERVICE_CATEGORY_CODES, db, insertRow, updateRow, writeAudit } from './db.js';
import { LedgerError, RECORD_TABLES, addOpenings, checkStarted } from './ledger.js';
import { CURRENCIES, pluralRu, todayIso } from './money.js';
import { LIMITS, UNITS, cleanName, findSimilar, normFor, normalizeName } from './names.js';

export {
  normalizeName, normalizeParty, shortName, findSimilar, cleanName, normFor, LIMITS, UNITS,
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

// Rows that share the name scope of a row (or of a new row with these fields).
export async function scopeRows(table, { kind = null, category_id = null } = {}) {
  if (table === 'wallets') return (await db.wallets.toArray()).filter((row) => row.kind !== 'car');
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
export async function addWallet(fields, openings = [], { today = todayIso() } = {}) {
  return db.transaction('rw', RECORD_TABLES, async () => {
    const { row, revived } = await addEntry('wallets', fields);
    const records = openings?.length ? await addOpenings(row.id, openings, { today }) : [];
    return { row, revived, records };
  });
}

// Rename (SPEC §8.3). Same norm as the row itself → only the spelling changes. Taken by
// another active row → 'name-taken'; by an archived one → 'name-archived'. A category
// chip label that was the name follows the new name.
export async function renameEntry(table, id, text) {
  checkTable(table);
  const { name, norm } = checkName(table, text);
  return db.transaction('rw', txTables(table), async () => {
    const row = await db.table(table).get(id);
    if (!row) throw notFound();
    if (row.name === name) return row;
    const ownNorm = row.norm ?? normFor(table, row.name);
    if (norm !== ownNorm) {
      const others = (await scopeRows(table, row)).filter((other) => other.id !== id);
      const { same } = findSimilar(others, name, { party: table === 'parties' });
      if (same && !isArchived(table, same)) throw new LedgerError(NAME_TAKEN, { code: 'name-taken', field: 'name', details: { row: same } });
      if (same) throw new LedgerError(NAME_ARCHIVED, { code: 'name-archived', field: 'name', details: { row: same } });
    }
    const changes = { name };
    if (table === 'categories') {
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

const EDITABLE = {
  wallets: ['currency', 'note'],
  parties: ['phone', 'note'],
  objects: ['note'],
  categories: ['short', 'object_rule', 'party_required'],
  purposes: ['unit'],
  tags: [],
};

// Other fields of a row: wallets { currency, note }, parties { phone, note }, objects
// { note }, categories { short, object_rule, party_required }, purposes { unit }.
// Locked categories keep their rules ('protected').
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
        if (normalizeName(clean.short) !== normalizeName(row.short || row.name)) checkChip(await scopeRows(table, row), clean.short, id);
      } else if (key === 'object_rule' || key === 'party_required') {
        if (isLocked(table, row) && value !== row[key]) throw new LedgerError(PROTECTED_RULES, { code: 'protected', field: key });
        if (key === 'object_rule' && !OBJECT_RULES.includes(value)) throw new LedgerError('Неизвестное правило', { code: 'invalid', field: key });
        if (key === 'party_required' && typeof value !== 'boolean') throw new LedgerError('Неизвестное правило', { code: 'invalid', field: key });
        clean[key] = value;
      }
    }
    if (keys.every((key) => clean[key] === row[key])) return row;
    return updateRow(table, id, clean);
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

function templateUses(template, test) {
  return test(template.draft ?? {});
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
    loans = await db.loans.where('party_id').equals(id).count();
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
