// Dexie schema of «Касса 2» (SPEC §4.1). Existing versions are never edited: a
// change means a new db.version(n) with upgrade() and a test on data of the previous
// version (invariant 12). Only indexed fields are listed in stores(); the full row
// shapes are in docs/SPEC.md §4.
import Dexie from '../vendor/dexie.mjs';
import { normalizeName, normalizeParty } from './names.js';

export { Dexie };

export const SCHEMA_VERSION = 1;

export const db = new Dexie('kassa2');

db.version(1).stores({
  records:
    'id, &number, date, kind, debt, wallet_id, to_wallet_id, category_id, party_id, object_id, purpose_id, *tag_ids, ' +
    'car_id, loan_id, [template_id+period], [kind+date]',
  wallets: 'id, kind',
  categories: 'id, kind, code',
  purposes: 'id, category_id, &[category_id+norm], *aliases',
  parties: 'id, &norm, *aliases',
  objects: 'id, status',
  tags: 'id, &norm, *aliases',
  loans: 'id, party_id',
  templates: 'id',
  rates: 'id, [currency+date]',
  audit_log: 'id, [table+row_id], at',
  settings: 'id',
});

export function newId() {
  return crypto.randomUUID();
}

export function nowIso() {
  return new Date().toISOString();
}

// Log times only go forward: two changes in the same millisecond still show in the
// order they were made, since the history is sorted by `at`.
let lastAuditMs = 0;
export function auditTime() {
  lastAuditMs = Math.max(Date.now(), lastAuditMs + 1);
  return new Date(lastAuditMs).toISOString();
}

// A change and its audit entry commit together (invariant 5): writes are refused
// outside a rw transaction whose scope has both the table and audit_log.
function assertWriteScope(table) {
  const tx = Dexie.currentTransaction;
  if (!tx || tx.mode !== 'readwrite' || !tx.storeNames.includes(table) || !tx.storeNames.includes('audit_log')) {
    throw new Error(`Запись в «${table}» возможна только в транзакции вместе с audit_log`);
  }
}

export async function writeAudit(table, rowId, action, before, after) {
  assertWriteScope('audit_log');
  const at = auditTime();
  const row = {
    id: newId(),
    table,
    row_id: rowId,
    action,
    before: before ?? null,
    after: after ?? null,
    at,
    created_at: at,
    updated_at: at,
  };
  await db.audit_log.add(row);
  return row;
}

// Both helpers must be called inside a db.transaction('rw', …) that includes
// audit_log, so the change and its log entry commit together.
export async function insertRow(table, fields) {
  assertWriteScope(table);
  const at = nowIso();
  const row = { id: newId(), ...fields, created_at: at, updated_at: at };
  await db.table(table).add(row);
  await writeAudit(table, row.id, 'create', null, row);
  return row;
}

export async function updateRow(table, id, changes, action = 'update') {
  assertWriteScope(table);
  const before = await db.table(table).get(id);
  if (!before) throw new Error(`Нет строки ${id} в «${table}»`);
  const after = { ...before, ...changes, id, created_at: before.created_at, updated_at: nowIso() };
  await db.table(table).put(after);
  await writeAudit(table, id, action, before, after);
  return after;
}

export async function getSettings() {
  return db.settings.toCollection().first();
}

// Blocks of the home screen in their default order, all shown (SPEC §6.1).
export const HOME_BLOCKS = ['backup', 'money', 'we_owe', 'owed_to_us', 'due', 'objects', 'cars', 'latest'];

export function defaultSettings(fields = {}, at = nowIso()) {
  return {
    id: newId(),
    company: '',
    started: false,
    is_demo: false,
    last_backup_at: null,
    plus_side: 'right',
    theme: 'auto',
    home_blocks: HOME_BLOCKS.map((key) => ({ key, visible: true })),
    legacy_import: null,
    checked: {},
    created_at: at,
    updated_at: at,
    ...fields,
  };
}

// Wallets offered on first launch (SPEC §5): `checked` ones are created by default.
export const DEFAULT_WALLETS = [
  { name: 'Наличные', kind: 'money', boss: false, checked: true },
  { name: 'М-банк', kind: 'money', boss: false, checked: true },
  { name: 'Оптима', kind: 'money', boss: false, checked: true },
  { name: 'Шеф', kind: 'person', boss: true, checked: true },
  { name: 'Р/с компании', kind: 'money', boss: false, checked: false },
  { name: 'Карта', kind: 'money', boss: false, checked: false },
];

// Category codes the app relies on. Service categories are set by the app itself
// and are never offered as chips; «Машина по бартеру» only comes from «Получили машину».
export const SERVICE_CATEGORY_CODES = ['opening', 'adjustment', 'loan_interest'];

// Purpose codes the app relies on: commissions, exchange difference and the barter
// difference are reported under these rows even after a rename.
export const PURPOSE_CODES = { bankFee: 'bank_fee', fxDifference: 'fx_difference', barterDifference: 'barter_difference' };

// name, short (chip), object_rule, party_required, car_field, purposes.
// A purpose is a name or [name, unit] or [name, unit, code].
const DEFAULT_CATEGORIES = {
  in: [
    { code: 'accounting', name: 'От бухгалтерии', object_rule: 'hidden' },
    { code: 'loan', name: 'Заём', object_rule: 'hidden', party_required: true },
    { code: 'supplier_refund', name: 'Возврат от поставщика', object_rule: 'optional', party_required: true },
    { code: 'other_income', name: 'Прочий приход', object_rule: 'optional' },
    { code: 'car_income', name: 'Машина по бартеру', object_rule: 'hidden', party_required: true, car_field: true },
    { code: 'opening', name: 'Начальный остаток', object_rule: 'hidden' },
    { code: 'adjustment', name: 'Корректировка', object_rule: 'hidden' },
  ],
  out: [
    {
      code: 'goods',
      name: 'Поставщики товаров',
      short: 'Товары',
      object_rule: 'required',
      party_required: true,
      purposes: [['Бетон', 'м³'], 'Цемент и смеси', ['Арматура и металл', 'т'], ['Кирпич и блоки', 'шт'], ['Песок и щебень', 'т'],
        'Отделочные', 'Электрика', 'Сантехника', 'Крепёж', 'Инструмент'],
    },
    {
      code: 'services',
      name: 'Поставщики услуг',
      short: 'Услуги',
      object_rule: 'required',
      party_required: true,
      purposes: ['Строительные работы', 'Спецтехника', 'Доставка', 'Грузчики', 'Вывоз мусора', 'Проектирование', 'Такси'],
    },
    {
      code: 'office',
      name: 'Офис',
      object_rule: 'hidden',
      purposes: ['Аренда', 'Интернет и связь', 'Коммунальные', 'Уборка', 'Канцтовары', 'Хозтовары', 'Вода'],
    },
    {
      code: 'salary',
      name: 'Зарплата',
      object_rule: 'optional',
      party_required: true,
      purposes: ['Зарплата', 'Аванс', 'Премия', 'Подённая оплата'],
    },
    { code: 'personal', name: 'Личные расходы', short: 'Личные', object_rule: 'hidden', purposes: [] },
    {
      code: 'hospitality',
      name: 'Представительские',
      object_rule: 'optional',
      purposes: ['Встречи и обеды', 'Подарки', 'Поездки'],
    },
    {
      // The object of these records is the car's object.
      code: 'car_barter',
      name: 'Авто для бартера: ГСМ и обслуживание',
      short: 'Авто бартер',
      object_rule: 'hidden',
      car_field: true,
      purposes: ['ГСМ', 'Ремонт и обслуживание', 'Мойка и стоянка', 'Документы', 'Возмещение разницы',
        ['Разница по бартеру', null, PURPOSE_CODES.barterDifference]],
    },
    {
      code: 'car_own',
      name: 'Личное авто: ГСМ и обслуживание',
      short: 'Своё авто',
      object_rule: 'hidden',
      purposes: ['ГСМ', 'Ремонт и обслуживание', 'Мойка и стоянка', 'Страховка и техосмотр'],
    },
    { code: 'ads', name: 'Реклама (таргет)', short: 'Реклама', object_rule: 'hidden', purposes: ['Таргет', 'Печать и вывески'] },
    {
      code: 'other',
      name: 'Прочее',
      object_rule: 'optional',
      purposes: ['Налоги и взносы', ['Банковские комиссии', null, PURPOSE_CODES.bankFee],
        ['Курсовая разница', null, PURPOSE_CODES.fxDifference]],
    },
    { code: 'loan_interest', name: 'Проценты по займам', object_rule: 'hidden' },
    { code: 'adjustment', name: 'Корректировка', object_rule: 'hidden' },
    { code: 'opening', name: 'Начальный остаток', object_rule: 'hidden' },
  ],
};

export const DEFAULT_TAGS = ['Аванс', 'Окончательный расчёт', 'Без чека', 'Фундамент', 'Каркас', 'Кровля', 'Отделка', 'Сети'];

// The directories a new database starts with (SPEC §5), as rows ready for bulkAdd.
// Pure: reads and writes nothing, only makes ids and timestamps.
export function defaultDirectories({ at = nowIso() } = {}) {
  const stamp = (row) => ({ id: newId(), ...row, created_at: at, updated_at: at });

  const wallets = DEFAULT_WALLETS.filter((wallet) => wallet.checked).map(({ name, kind, boss }, index) => stamp({
    name, norm: normalizeName(name), kind, boss, currency: 'KGS', position: index + 1, archived: false, note: '', car: null,
  }));

  const categories = [];
  const purposes = [];
  for (const kind of ['in', 'out']) {
    DEFAULT_CATEGORIES[kind].forEach((spec, index) => {
      const category = stamp({
        name: spec.name,
        short: spec.short ?? spec.name,
        kind,
        code: spec.code,
        object_rule: spec.object_rule,
        party_required: spec.party_required ?? false,
        car_field: spec.car_field ?? false,
        position: index + 1,
        archived: false,
      });
      categories.push(category);
      for (const item of spec.purposes ?? []) {
        const [name, unit = null, code = null] = Array.isArray(item) ? item : [item];
        purposes.push(stamp({ category_id: category.id, name, norm: normalizeName(name), aliases: [], unit, code, archived: false }));
      }
    });
  }

  // «Бухгалтерия» is found by its code (the source «От бухгалтерии» fills it in); not an index, no schema change.
  const parties = [stamp({
    name: 'Бухгалтерия', norm: normalizeParty('Бухгалтерия'), aliases: [], phone: '', note: '', archived: false, code: 'accounting',
  })];
  const objects = [stamp({
    name: 'Общее (все объекты)', norm: normalizeName('Общее (все объекты)'), status: 'active', is_general: true, note: '', position: 0,
  })];
  const tags = DEFAULT_TAGS.map((name) => stamp({ name, norm: normalizeName(name), aliases: [], archived: false }));

  return { wallets, categories, purposes, parties, objects, tags };
}

// Full replacement in one rw transaction: every table is cleared, then the given
// rows are added. The only bulk write besides clearAllData — demo seed, restore and
// import (invariant 4); any failure leaves the previous data untouched.
// guard (optional) runs first inside the same transaction: it throws to stop the replace
// when the data changed since the caller checked them (another tab).
export async function replaceAllData(tables, { guard = null } = {}) {
  const names = new Set(db.tables.map((table) => table.name));
  const unknown = Object.keys(tables).filter((name) => !names.has(name));
  if (unknown.length) throw new Error(`Неизвестные таблицы: ${unknown.join(', ')}`);
  await db.transaction('rw', db.tables, async () => {
    if (guard) await guard();
    await Promise.all(db.tables.map((table) => table.clear()));
    for (const [name, rows] of Object.entries(tables)) {
      if (rows?.length) await db.table(name).bulkAdd(rows);
    }
  });
}

// «Удалить все данные» after the mandatory copy (SPEC §10).
export async function clearAllData() {
  await db.transaction('rw', db.tables, async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });
}
