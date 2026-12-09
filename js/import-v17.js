// Transfer from «Касса стройки» 1.7.x (SPEC §11, stage-4 plan §4.1–§4.4, §5).
// readV17Db() reads the old database without a schema and without writing anything;
// parseV17() reads a 1.7 backup file. convertV17(backup, mapping) turns the 1.7 tables
// into the tables of Kassa 2 schema 1 and reconciles them to the tyiyn (reconcile()).
// Pure except readV17Db / hasV17Db: nothing here writes to any database. The apply step
// (one transaction, snapshot, copy) is js/import-apply.js.
//
// The database 'stroy-cash' is only ever listed (indexedDB.databases()) and, when it is
// there, opened by Dexie without version(): no upgrade, no create, no delete
// (invariant 13). Nothing here calls Dexie.exists / Dexie.delete or indexedDB.open on it.
import Dexie from '../vendor/dexie.mjs';
import { defaultDirectories, defaultSettings, newId, nowIso } from './db.js';
// C's functions (supplierDebts, loanPrincipal, carBalance) are read at call time through
// the namespace, so this module loads even before they exist (stage-4 plan §4.1).
import * as debts from './debts.js';
import { NO_RECEIPT_DOCS, articleRule, stripCurrencyMarkers } from './import-v17-maps.js';
import {
  RATE_ONE, computeAmountKgs, currencyInfo, formatDate, formatMoney, monthOf, rateOn, todayIso, toKgs,
} from './money.js';
import { cleanName, normalizeName, normalizeParty } from './names.js';

export const V17_APP = 'stroy-cash';
export const V17_SCHEMA = 1;
export const CLARIFY_TAG_NAME = 'Уточнить после импорта';
export const MISSING_PARTY_NAME = 'Не указан (1.7.0)';
export const BOSS_WALLET_NAME = 'Шеф';
// SCHEMA_TABLES[1] of backup.js (that module is not imported here: it pulls in the share UI).
export const KASSA2_TABLES = Object.freeze([
  'records', 'wallets', 'categories', 'purposes', 'parties', 'objects', 'tags', 'loans', 'templates', 'rates', 'audit_log', 'settings',
]);
export const PROGRESS_STEP = 2000;

const MESSAGES = {
  not_json: 'Файл повреждён или это не бэкап',
  kassa2_file: 'Это бэкап Кассы 2 — его открывают в «Восстановить из бэкапа»',
  not_v17: 'Это не бэкап Кассы стройки',
  newer_schema: 'Бэкап сделан более новой версией Кассы стройки',
  damaged: 'Файл повреждён',
  db_read: 'Не получилось прочитать базу Кассы стройки',
  no_db: 'Базы Кассы стройки на этом устройстве нет — выберите файл бэкапа',
};

export class ImportError extends Error {
  constructor(code, message = MESSAGES[code] ?? String(code), details = null) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
    this.details = details;
  }
}

const damaged = (what) => new ImportError('damaged', `${MESSAGES.damaged}: ${what}`);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const moment = new Date(Date.UTC(year, month - 1, day));
  return moment.getUTCFullYear() === year && moment.getUTCMonth() === month - 1 && moment.getUTCDate() === day;
}
const validTime = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);
const byId = (rows) => new Map(rows.map((row) => [row.id, row]));
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const zero = (value) => (value === 0 ? 0 : value); // no −0 in checks
const minOf = (a, b) => (a === null ? b : b === null ? a : a < b ? a : b);

// ---- Reading a 1.7 backup ------------------------------------------------------------

const REQUIRED_TABLES = ['accounts', 'transactions', 'categories', 'counterparties', 'objects', 'settings'];
const OPTIONAL_TABLES = ['barter_assets', 'recurring_templates', 'recurring_instances', 'attachments', 'periods', 'audit_log'];
const TX_TYPES = new Set(['income', 'expense', 'transfer']);
const TX_STATUSES = new Set(['posted', 'reversed', 'planned', 'cancelled']);
const NUMBERED = new Set(['posted', 'reversed']);

export function isV17Backup(data) {
  return isPlainObject(data) && data.app === V17_APP;
}

function txLabel(tx) {
  if (Number.isSafeInteger(tx.number)) return `у записи №${tx.number}`;
  return isIsoDate(tx.date) ? `у записи без номера от ${formatDate(tx.date)}` : 'у записи без номера';
}

// The structural check of a 1.7 backup (file or base). Returns the backup with every
// optional table present ([] when absent) and opening_balance null read as 0.
function checkV17(data) {
  if (!isPlainObject(data)) throw new ImportError('not_json');
  if (data.app === 'kassa2') throw new ImportError('kassa2_file');
  if (data.app !== V17_APP) throw new ImportError('not_v17');
  const version = data.schema_version;
  if (!Number.isInteger(version) || version < 1) throw damaged('нет версии схемы');
  if (version > V17_SCHEMA) throw new ImportError('newer_schema');
  if (!isPlainObject(data.tables)) throw damaged('нет таблиц');
  const tables = {};
  for (const name of REQUIRED_TABLES) {
    if (!Array.isArray(data.tables[name])) throw damaged(`нет таблицы «${name}»`);
    tables[name] = data.tables[name];
  }
  for (const name of OPTIONAL_TABLES) {
    const rows = data.tables[name];
    if (rows != null && !Array.isArray(rows)) throw damaged(`таблица «${name}» — не список строк`);
    tables[name] = rows ?? [];
  }
  for (const [name, rows] of Object.entries(tables)) {
    const ids = new Set();
    for (const row of rows) {
      if (!isPlainObject(row) || typeof row.id !== 'string' || row.id === '') throw damaged(`строка без id в таблице «${name}»`);
      if (ids.has(row.id)) throw damaged(`id «${row.id}» повторяется в таблице «${name}»`);
      ids.add(row.id);
    }
  }
  const accounts = new Map();
  tables.accounts = tables.accounts.map((account) => {
    // 1.x had only сом and dollar accounts; another currency is a hand-edited file.
    if (account.currency !== 'KGS' && account.currency !== 'USD') throw damaged(`неизвестная валюта у счёта «${account.name ?? account.id}»`);
    if (account.opening_balance != null && !Number.isSafeInteger(account.opening_balance)) {
      throw damaged(`начальный остаток счёта «${account.name ?? account.id}» — не целое число`);
    }
    const row = account.opening_balance == null ? { ...account, opening_balance: 0 } : account;
    accounts.set(row.id, row);
    return row;
  });
  const numbers = new Set();
  for (const tx of tables.transactions) {
    const where = txLabel(tx);
    if (!TX_TYPES.has(tx.type)) throw damaged(`неизвестный вид ${where}`);
    if (!TX_STATUSES.has(tx.status)) throw damaged(`неизвестное состояние ${where}`);
    if (!isIsoDate(tx.date)) throw damaged(`дата не в виде ГГГГ-ММ-ДД ${where}`);
    if (!Number.isSafeInteger(tx.amount)) throw damaged(`сумма не целое число ${where}`);
    if (tx.to_amount != null && !Number.isSafeInteger(tx.to_amount)) throw damaged(`зачислено не целое число ${where}`);
    if (!accounts.has(tx.account_id)) throw damaged(`неизвестный счёт ${where}`);
    if (tx.type === 'transfer' && !accounts.has(tx.to_account_id)) throw damaged(`неизвестный счёт зачисления ${where}`);
    if (NUMBERED.has(tx.status)) {
      if (!Number.isSafeInteger(tx.number) || tx.number < 1) throw damaged(`нет номера ${where}`);
      if (numbers.has(tx.number)) throw damaged(`номер ${tx.number} повторяется`);
      numbers.add(tx.number);
    }
  }
  const result = {
    app: V17_APP, schema_version: version, created_at: typeof data.created_at === 'string' ? data.created_at : null, tables,
  };
  if (data.source === 'db') result.source = 'db';
  return result;
}

// The text of a file «kassa-backup-ГГГГ-ММ-ДД.json» or «kassa-before-….json».
export function parseV17(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ImportError('not_json');
  }
  return checkV17(data);
}

// Whether this origin has the 1.7 database. Only lists databases: never opens one.
export async function hasV17Db({ idb = globalThis.indexedDB } = {}) {
  try {
    if (!idb || typeof idb.databases !== 'function') return false;
    const list = await idb.databases();
    return Array.isArray(list) && list.some((entry) => entry?.name === V17_APP);
  } catch {
    return false;
  }
}

// The 1.7 database as a backup ({app, schema_version, created_at, source: 'db', tables}),
// or null when there is none (it is then never opened). Read-only: Dexie without
// version() opens the existing version as it is; photos are read without `blob`.
export async function readV17Db({ DexieClass = Dexie, idb = globalThis.indexedDB, now = nowIso } = {}) {
  if (!(await hasV17Db({ idb }))) return null;
  let old = null;
  let verno = null;
  const tables = {};
  try {
    old = idb === globalThis.indexedDB
      ? new DexieClass(V17_APP)
      : new DexieClass(V17_APP, { indexedDB: idb, IDBKeyRange: globalThis.IDBKeyRange });
    await old.open();
    verno = old.verno;
    if (old.tables.length) {
      await old.transaction('r', old.tables, async () => {
        for (const table of old.tables) {
          const rows = await table.toArray();
          tables[table.name] = table.name === 'attachments' ? rows.map(({ blob, ...row }) => row) : rows;
        }
      });
    }
  } catch (error) {
    throw new ImportError('db_read', `${MESSAGES.db_read}: ${error?.message ?? error}`);
  } finally {
    old?.close();
  }
  return checkV17({ app: V17_APP, schema_version: verno, created_at: now(), source: 'db', tables });
}

// ---- 1.7 helpers and formulas (copied from 1.7.0 ledger.js / barter.js) ---------------

const ACCOUNT_TYPE_ORDER = ['cash', 'bank', 'card', 'ewallet', 'imprest', 'barter'];

// 1.7 sortAccounts: cash first, soms before dollars, then by name (id last, for ties).
export function sortV17Accounts(accounts) {
  const rank = (account) => ACCOUNT_TYPE_ORDER.indexOf(account.type);
  return [...accounts].sort((a, b) => rank(a) - rank(b)
    || String(a.currency).localeCompare(String(b.currency))
    || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ru')
    || compare(a.id, b.id));
}

// 1.7 personName: «Подотчёт: Прораб Тестов» → «Прораб Тестов».
export function v17PersonName(account) {
  return String(account?.name ?? '').replace(/^Подотчёт:\s*/, '');
}

// How 1.7 shows an account: a person by name, without the prefix.
export function v17AccountName(account) {
  if (!account) return '';
  return account.type === 'imprest' ? v17PersonName(account) : String(account.name ?? '');
}

const isWalletAccount = (account) => account.type !== 'barter';
const isPersonAccount = (account) => account.type === 'imprest';

function applyToBalance(balance, accountId, tx) {
  if (tx.status !== 'posted') return balance;
  if (tx.type === 'income' && tx.account_id === accountId) return balance + tx.amount;
  if (tx.type === 'expense' && tx.account_id === accountId) return balance - tx.amount;
  if (tx.type === 'transfer') {
    let next = balance;
    if (tx.account_id === accountId) next -= tx.amount;
    if (tx.to_account_id === accountId) next += tx.to_amount;
    return next;
  }
  return balance;
}

// 1.7.0 ledger.js balanceFromTransactions, as is.
export function balanceFromTransactions(account, transactions) {
  return transactions.reduce((balance, tx) => applyToBalance(balance, account.id, tx), account.opening_balance);
}

// balanceFromTransactions of every account in one pass (the same sums).
function allBalances17(tables) {
  const result = new Map(tables.accounts.map((account) => [account.id, account.opening_balance ?? 0]));
  const add = (id, delta) => result.set(id, (result.get(id) ?? 0) + delta);
  for (const tx of tables.transactions) {
    if (tx.status !== 'posted') continue;
    if (tx.type === 'income') add(tx.account_id, tx.amount);
    else if (tx.type === 'expense') add(tx.account_id, -tx.amount);
    else if (tx.type === 'transfer') {
      add(tx.account_id, -tx.amount);
      add(tx.to_account_id, tx.to_amount);
    }
  }
  return result;
}

const OWED_SOURCES = new Set(['founder', 'loan']);
const LENDER_SOURCES = new Set(['founder', 'loan', 'repayment']);
const lenderKey = (counterpartyId, currency) => `${counterpartyId ?? null}|${currency}`;

// 1.7 lenderBalances without the database: posted founder / loan / repayment rows,
// (received ? +1 : −1) × (reversal_kind ? −1 : +1) × amount, by counterparty (null too)
// and the currency of account_id. → Map `${counterparty_id}|${currency}` → minor units.
export function lendersFromTables(tables) {
  const currencies = new Map(tables.accounts.map((account) => [account.id, account.currency]));
  const result = new Map();
  for (const tx of tables.transactions) {
    if (tx.status !== 'posted' || !LENDER_SOURCES.has(tx.source_kind)) continue;
    const received = OWED_SOURCES.has(tx.source_kind);
    const key = lenderKey(tx.counterparty_id, currencies.get(tx.account_id));
    result.set(key, (result.get(key) ?? 0) + (received ? 1 : -1) * (tx.reversal_kind ? -1 : 1) * tx.amount);
  }
  return result;
}

// Σ amount of open 1.7 debts (planned, plan_kind 'debt') by counterparty × currency.
export function supplierDebtsFromTables(tables) {
  const currencies = new Map(tables.accounts.map((account) => [account.id, account.currency]));
  const result = new Map();
  for (const tx of tables.transactions) {
    if (tx.status !== 'planned' || tx.plan_kind !== 'debt') continue;
    const key = lenderKey(tx.counterparty_id, currencies.get(tx.account_id));
    result.set(key, (result.get(key) ?? 0) + tx.amount);
  }
  return result;
}

// 1.7 barter.js debtOf: the rows of one asset ON the barter account of its currency (a
// «Возмещение разницы» from a money account carries barter_asset_id and does not count).
export function carBalanceFromTables(tables, assetId) {
  const asset = (tables.barter_assets ?? []).find((row) => row.id === assetId);
  if (!asset) return 0;
  const account = tables.accounts.find((row) => row.type === 'barter' && row.currency === asset.currency);
  if (!account) return 0;
  return balanceFromTransactions({ id: account.id, opening_balance: 0 }, tables.transactions.filter((tx) => tx.barter_asset_id === assetId));
}

// ---- Shared reading of a backup (convert and reconcile agree on it) -------------------

// Counterparties with one §8.1 norm are one party. Groups in 1.7 order (created_at, id);
// main = the row with the most posted operations (tie: earliest created_at, then id);
// key = the smallest id of the group (the same on both sides of the reconciliation).
export function partyGroups(backup) {
  const t = backup.tables;
  const posted = new Map();
  for (const tx of t.transactions) {
    if (tx.status === 'posted' && tx.counterparty_id != null) posted.set(tx.counterparty_id, (posted.get(tx.counterparty_id) ?? 0) + 1);
  }
  const ordered = [...t.counterparties].sort((a, b) => compare(a.created_at ?? '', b.created_at ?? '') || compare(a.id, b.id));
  const groups = new Map();
  for (const row of ordered) {
    const norm = normalizeParty(row.name);
    let group = groups.get(norm);
    if (!group) groups.set(norm, (group = { norm, rows: [] }));
    group.rows.push(row);
  }
  return [...groups.values()].map((group) => {
    const main = [...group.rows].sort((a, b) => (posted.get(b.id) ?? 0) - (posted.get(a.id) ?? 0)
      || compare(a.created_at ?? '', b.created_at ?? '') || compare(a.id, b.id))[0];
    const ids = group.rows.map((row) => row.id);
    return { key: [...ids].sort()[0], norm: group.norm, main, ids, rows: group.rows };
  });
}

function indexV17(backup) {
  const t = backup.tables;
  const txById = byId(t.transactions);
  // Opposite operations by reversal_of_id only (a «Расхождение кассы» income carries
  // reversal_kind without a pair). Only a posted opposite of a posted original is a pair.
  const oppositeOf = new Map();
  for (const tx of t.transactions) {
    if (!tx.reversal_of_id || tx.status !== 'posted' || oppositeOf.has(tx.reversal_of_id)) continue;
    if (txById.get(tx.reversal_of_id)?.status === 'posted') oppositeOf.set(tx.reversal_of_id, tx);
  }
  const feeParents = new Set();
  for (const tx of t.transactions) {
    if (tx.parent_transaction_id && tx.type === 'expense' && !tx.reversal_kind) feeParents.add(tx.parent_transaction_id);
  }
  const groups = partyGroups(backup);
  const groupOf = new Map();
  for (const group of groups) for (const id of group.ids) groupOf.set(id, group);
  return {
    accountById: byId(t.accounts),
    categoryById: byId(t.categories),
    counterpartyById: byId(t.counterparties),
    assetById: byId(t.barter_assets ?? []),
    instanceById: byId(t.recurring_instances ?? []),
    txById,
    oppositeOf,
    feeParents,
    groups,
    groupOf,
    // Party key of a 1.7 counterparty id: its norm group, or 'missing' (null or unknown id).
    partyKey: (counterpartyId) => groupOf.get(counterpartyId)?.key ?? 'missing',
  };
}

const isOwedRow = (tx) => LENDER_SOURCES.has(tx.source_kind) && tx.type !== 'transfer';

// Founder / loan / repayment rows of a «Шеф» person on a «Шеф» account are not
// transferred (SPEC §11 table): the boss gave money to himself.
function bossSkipped(tx, bossParties, bossAccounts) {
  return NUMBERED.has(tx.status) && isOwedRow(tx) && tx.counterparty_id != null
    && bossParties.has(tx.counterparty_id) && bossAccounts.has(tx.account_id);
}

// ---- Mapping ---------------------------------------------------------------------------

// The 1.7 accounts that become wallets (every one but «Бартер»), in sortAccounts order.
function walletAccounts(backup) {
  return sortV17Accounts(backup.tables.accounts.filter(isWalletAccount));
}

function uniqueName(base, taken) {
  let name = base;
  for (let index = 2; taken.has(normalizeName(name)); index += 1) name = `${base} (${index})`;
  taken.add(normalizeName(name));
  return name;
}

// SPEC §11 «Сопоставление по умолчанию» (plan §7 B): a dollar account merges into the
// сом account of the same type whose name equals it without «USD», «$», «долл…»; every
// other account is its own wallet; imprest accounts of one name are one person (one per
// currency, another of the same currency → «Имя (2)»); boss persons = type founder or any
// posted founder money, widened to their norm group; no boss account.
export function defaultMapping(backup) {
  const accounts = walletAccounts(backup);
  const groups = [];
  const moneyGroups = [];
  for (const account of accounts.filter((row) => !isPersonAccount(row))) {
    if (account.currency !== 'KGS') {
      const stripped = stripCurrencyMarkers(account.name);
      const target = stripped && moneyGroups.find(({ accounts: list }) => {
        const head = list[0];
        return head.currency === 'KGS' && head.type === account.type && normalizeName(head.name) === stripped
          && !list.some((row) => row.currency === account.currency);
      });
      if (target) {
        target.accounts.push(account);
        continue;
      }
    }
    const group = { kind: 'money', accounts: [account] };
    moneyGroups.push(group);
    groups.push(group);
  }
  const personGroups = [];
  for (const account of accounts.filter(isPersonAccount)) {
    const norm = normalizeName(v17PersonName(account));
    const target = personGroups.find((group) => group.norm === norm && !group.accounts.some((row) => row.currency === account.currency));
    if (target) {
      target.accounts.push(account);
      continue;
    }
    const group = { kind: 'person', norm, accounts: [account] };
    personGroups.push(group);
    groups.push(group);
  }
  const taken = new Set([normalizeName(BOSS_WALLET_NAME)]);
  const wallets = groups.map((group) => {
    const head = group.accounts[0];
    const base = cleanName(v17AccountName(head)) || (group.kind === 'person' ? 'Человек' : 'Кошелёк');
    return { key: head.id, name: uniqueName(base, taken), kind: group.kind, account_ids: group.accounts.map((row) => row.id) };
  });

  const founders = new Set();
  for (const row of backup.tables.counterparties) if (row.type === 'founder') founders.add(row.id);
  for (const tx of backup.tables.transactions) {
    if (tx.status === 'posted' && tx.source_kind === 'founder' && tx.counterparty_id != null) founders.add(tx.counterparty_id);
  }
  const boss = new Set();
  for (const group of partyGroups(backup)) {
    if (group.ids.some((id) => founders.has(id))) for (const id of group.ids) boss.add(id);
  }
  return { wallets, boss_account_ids: [], boss_party_ids: [...boss] };
}

const PROBLEM_TEXT = {
  same_currency: () => 'В один кошелёк сливаются только счета разных валют',
  unmapped: (name) => `Счёт «${name}» никуда не перенесён`,
  twice: (name) => `Счёт «${name}» выбран дважды`,
  kind_mix: () => 'Счёт и человек не сливаются в один кошелёк',
  name_taken: () => 'Такое имя уже есть',
  boss_same_currency: () => 'В «Шеф» — только один счёт на валюту',
  boss_split: () => 'Один человек не может быть и «Шефом», и займом',
};

// Problem[] of a mapping ([] = it can be converted). Problem = { code, account_ids, text }
// (boss_split also carries party_ids).
export function validateMapping(backup, mapping) {
  const problems = [];
  const push = (code, accountIds, name = '', extra = {}) => problems.push({ code, account_ids: accountIds, text: PROBLEM_TEXT[code](name), ...extra });
  const accounts = new Map(walletAccounts(backup).map((row) => [row.id, row]));
  const wallets = Array.isArray(mapping?.wallets) ? mapping.wallets : [];
  const bossAccountIds = Array.isArray(mapping?.boss_account_ids) ? mapping.boss_account_ids : [];
  const bossPartyIds = new Set(Array.isArray(mapping?.boss_party_ids) ? mapping.boss_party_ids : []);

  const uses = new Map();
  const use = (id) => uses.set(id, (uses.get(id) ?? 0) + 1);
  for (const group of wallets) for (const id of group.account_ids ?? []) use(id);
  for (const id of bossAccountIds) use(id);
  for (const [id, count] of uses) {
    const account = accounts.get(id);
    if (!account) push('kind_mix', [id]);
    else if (count > 1) push('twice', [id], v17AccountName(account));
  }
  for (const [id, account] of accounts) if (!uses.has(id)) push('unmapped', [id], v17AccountName(account));

  const taken = new Map([[normalizeName(BOSS_WALLET_NAME), null]]);
  for (const group of wallets) {
    const list = (group.account_ids ?? []).map((id) => accounts.get(id)).filter(Boolean);
    if (!list.length) continue;
    const ids = list.map((row) => row.id);
    const person = group.kind === 'person';
    if (list.some((row) => isPersonAccount(row) !== person)) push('kind_mix', ids);
    const currencies = list.map((row) => row.currency);
    if (new Set(currencies).size !== currencies.length) push('same_currency', ids);
    const name = cleanName(group.name) || v17AccountName(sortV17Accounts(list)[0]);
    const norm = normalizeName(name);
    if (taken.has(norm)) push('name_taken', ids, name);
    else taken.set(norm, group);
  }

  const bossList = bossAccountIds.map((id) => accounts.get(id)).filter(Boolean);
  if (bossList.some(isPersonAccount)) push('kind_mix', bossList.filter(isPersonAccount).map((row) => row.id));
  const bossCurrencies = new Map();
  for (const account of bossList) {
    const list = bossCurrencies.get(account.currency) ?? [];
    list.push(account.id);
    bossCurrencies.set(account.currency, list);
  }
  for (const ids of bossCurrencies.values()) if (ids.length > 1) push('boss_same_currency', ids);

  for (const group of partyGroups(backup)) {
    const inBoss = group.ids.filter((id) => bossPartyIds.has(id));
    if (inBoss.length && inBoss.length !== group.ids.length) push('boss_split', [], '', { party_ids: group.ids });
  }
  return problems;
}

// ---- Conversion --------------------------------------------------------------------------

// SPEC §4.2 field order (ledger.js recordShape).
function recordShape(fields) {
  return {
    id: newId(),
    number: null,
    date: null,
    kind: null,
    debt: null,
    wallet_id: null,
    currency: 'KGS',
    amount: null,
    rate: null,
    amount_kgs: null,
    to_wallet_id: null,
    to_currency: null,
    to_amount: null,
    to_rate: null,
    settle: null,
    settle_currency: null,
    interest: null,
    interest_kgs: null,
    loan_id: null,
    category_id: null,
    party_id: null,
    object_id: null,
    purpose_id: null,
    tag_ids: [],
    qty: null,
    note: '',
    car_id: null,
    due_date: null,
    template_id: null,
    period: null,
    deleted_at: null,
    delete_reason: null,
    import_ref: null,
    ...fields,
  };
}

function emptyTables() {
  return Object.fromEntries(KASSA2_TABLES.map((name) => [name, []]));
}

function emptyReport(source, photos) {
  return {
    ok: false,
    stop: null,
    source,
    counts: {
      records: 0, deleted: 0, wallets: 0, people: 0, parties: 0, objects: 0, cars: 0, loans: 0, templates: 0, purposes: 0, rates: 0, photos,
    },
    first_date: null,
    last_date: null,
    folded: [],
    skipped: [],
    clarify: { count: 0, tag_id: null },
    checks: [],
    differences: [],
    numbers: { kept: 0, new_from: null, new_to: null },
    totals: {},
  };
}

const withReason = (prefix, reason) => {
  const text = String(reason ?? '').trim();
  return text ? `${prefix}: ${text}` : prefix;
};
const oppositeReason = (tx) => String(tx.description ?? '').replace(/^Обратная к №\d+:\s*/, '');

// Stop conditions (plan §4.2 step 1): a barter row without its car, a barter opening.
function stopOf(backup, idx) {
  const barter = new Set(backup.tables.accounts.filter((row) => row.type === 'barter').map((row) => row.id));
  const rows = [];
  const ordered = [...backup.tables.transactions].sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || compare(a.date, b.date));
  for (const tx of ordered) {
    if (tx.status === 'cancelled' || (tx.status === 'planned' && tx.plan_kind !== 'debt')) continue;
    const on = barter.has(tx.account_id) ? tx.account_id : tx.type === 'transfer' && barter.has(tx.to_account_id) ? tx.to_account_id : null;
    if (on && !idx.assetById.has(tx.barter_asset_id)) {
      const account = idx.accountById.get(on);
      rows.push({ number: tx.number ?? null, date: tx.date, account: v17AccountName(account), amount: tx.amount, currency: idx.accountById.get(tx.account_id).currency });
    }
  }
  if (rows.length) return { code: 'barter_unlinked', rows };
  const openings = sortV17Accounts(backup.tables.accounts.filter((row) => row.type === 'barter' && (row.opening_balance ?? 0) !== 0));
  if (openings.length) {
    return {
      code: 'barter_opening',
      rows: openings.map((row) => ({ number: null, date: row.opening_date ?? null, account: v17AccountName(row), amount: row.opening_balance, currency: row.currency })),
    };
  }
  return null;
}

// The rate row an exchange writes (ledger.js exchangeRateFields, stage 3).
function exchangeRateFields(record) {
  if (record.currency === 'KGS') return { currency: record.to_currency, date: record.date, rate: record.to_rate };
  if (record.to_currency === 'KGS') return { currency: record.currency, date: record.date, rate: record.rate };
  return { currency: record.to_currency, date: record.date, rate: record.to_rate };
}

// SPEC §11: convertV17(backup) → { tables, report } (with the default mapping). Async only to
// report progress: `await onProgress?.(done, total)` every PROGRESS_STEP transactions.
// `now` (conversion time) and `fns` (reconcile overrides) are for tests.
export async function convertV17(backup, mapping = undefined, {
  today = todayIso(), onProgress = null, now = nowIso, fns = {},
} = {}) {
  backup = checkV17(backup); // idempotent: optional tables present, the same checks as a file
  mapping ??= defaultMapping(backup); // after the checks: a damaged file is an ImportError, not a TypeError
  const problems = validateMapping(backup, mapping);
  if (problems.length) throw new ImportError('mapping', problems[0].text, problems);
  const at = now();
  const t = backup.tables;
  const idx = indexV17(backup);
  const settings17 = t.settings[0] ?? {};
  const fileTime = validTime(backup.created_at) ?? at;
  const fileDate = todayIso(new Date(fileTime));
  const lastUsdRate = isPositiveInteger(settings17.last_usd_rate) ? settings17.last_usd_rate : null;
  const source = {
    kind: backup.source === 'db' ? 'db' : 'file', created_at: backup.created_at ?? null, file_date: fileDate, company: String(settings17.company_name ?? ''),
  };
  const report = emptyReport(source, t.attachments.length);

  const stop = stopOf(backup, idx);
  if (stop) {
    report.stop = stop;
    return { tables: emptyTables(), report };
  }

  // Directories --------------------------------------------------------------------------
  const dirs = defaultDirectories({ at });
  const { categories, purposes, tags } = dirs;
  const parties = [...dirs.parties];
  const objects = [...dirs.objects];
  const wallets = [];
  const folded = { wallet: [], person: [], boss: [], party: [], opening: [], date: [] };
  // Kassa 2 saves no record after today (SPEC §6, §7.2): later 1.7 dates take the file date (or today).
  const dateLimit = [fileDate, today].sort()[0];
  const limitWhy = dateLimit === fileDate ? 'датой файла' : 'сегодняшней датой';
  const catOf = (kind, code) => categories.find((row) => row.kind === kind && row.code === code) ?? null;

  // «за что» per category: by norm (aliases too) and by code.
  const purposeIndex = new Map();
  const purposeEntry = (categoryId) => {
    let entry = purposeIndex.get(categoryId);
    if (!entry) purposeIndex.set(categoryId, (entry = { byNorm: new Map(), byCode: new Map() }));
    return entry;
  };
  for (const row of purposes) {
    const entry = purposeEntry(row.category_id);
    entry.byNorm.set(row.norm, row);
    if (row.code) entry.byCode.set(row.code, row);
  }
  const createdPurposes = new Set();
  const purposeNamed = (category, name) => {
    const clean = cleanName(name);
    const norm = normalizeName(clean);
    if (!category || !norm) return null;
    const entry = purposeEntry(category.id);
    const found = entry.byNorm.get(norm);
    if (found) return found.id;
    const row = { id: newId(), category_id: category.id, name: clean, norm, aliases: [], unit: null, code: null, archived: false, created_at: at, updated_at: at };
    purposes.push(row);
    entry.byNorm.set(norm, row);
    createdPurposes.add(row.id);
    return row.id;
  };
  const purposeCoded = (category, code) => (category ? purposeEntry(category.id).byCode.get(code)?.id ?? null : null);

  // Wallets from the mapping: money wallets, «Шеф», people (1.7 sortAccounts order), cars.
  const bossAccountIds = new Set(mapping.boss_account_ids);
  const bossParties = new Set(mapping.boss_party_ids);
  const sortedAccounts = walletAccounts(backup);
  const accountRank = new Map(sortedAccounts.map((row, index) => [row.id, index]));
  const walletOfAccount = new Map();
  const earliest = (rows, field) => rows.map((row) => validTime(row[field])).filter(Boolean).sort()[0] ?? null;
  let position = 0;
  const groups = mapping.wallets
    .map((group) => ({
      group,
      accounts: sortV17Accounts((group.account_ids ?? []).map((id) => idx.accountById.get(id)).filter((row) => row && isWalletAccount(row) && !bossAccountIds.has(row.id))),
    }))
    .filter(({ accounts }) => accounts.length)
    .sort((a, b) => accountRank.get(a.accounts[0].id) - accountRank.get(b.accounts[0].id));
  const addGroupWallet = ({ group, accounts }) => {
    const head = accounts[0];
    const name = cleanName(group.name) || v17AccountName(head);
    const person = isPersonAccount(head);
    const created = earliest(accounts, 'created_at') ?? at;
    const wallet = {
      id: newId(),
      name,
      norm: normalizeName(name),
      kind: person ? 'person' : 'money',
      boss: false,
      currency: accounts.some((row) => row.currency === 'KGS') ? 'KGS' : head.currency,
      position: (position += 1),
      archived: accounts.every((row) => row.is_archived === true),
      note: '',
      car: null,
      import_ref: { table: 'accounts', ids: accounts.map((row) => row.id) },
      created_at: created,
      updated_at: earliest(accounts, 'updated_at') ?? created,
    };
    wallets.push(wallet);
    for (const account of accounts) walletOfAccount.set(account.id, wallet);
    for (const account of accounts.slice(1)) {
      const from = person ? `${v17PersonName(account)}, ${currencyInfo(account.currency).symbol}` : String(account.name);
      folded[person ? 'person' : 'wallet'].push({ kind: person ? 'person' : 'wallet', from: [account.name], to: name, text: `${from} → ${name}` });
    }
  };
  for (const entry of groups.filter(({ accounts }) => !isPersonAccount(accounts[0]))) addGroupWallet(entry);
  const boss = { ...dirs.wallets.find((row) => row.boss) };
  boss.position = (position += 1);
  const bossAccounts = sortV17Accounts([...bossAccountIds].map((id) => idx.accountById.get(id)).filter(Boolean));
  boss.import_ref = { table: 'accounts', ids: bossAccounts.map((row) => row.id) };
  wallets.push(boss);
  for (const account of bossAccounts) {
    walletOfAccount.set(account.id, boss);
    folded.boss.push({ kind: 'boss', from: [account.name], to: boss.name, text: `${account.name} → ${boss.name}` });
  }
  for (const entry of groups.filter(({ accounts }) => isPersonAccount(accounts[0]))) addGroupWallet(entry);

  // Parties: one per norm group; a «Шеф» group only when something refers to it.
  const partyEntryOf = new Map(); // 1.7 counterparty id → { row, added }
  const partyByNorm = new Map(parties.map((row) => [row.norm, { row, added: true }]));
  for (const group of idx.groups) {
    const main = group.main;
    const mainName = cleanName(main.name) || '—';
    const names = [...new Set(group.rows.map((row) => cleanName(row.name)).filter(Boolean))];
    const ordered = [main, ...group.rows.filter((row) => row !== main)];
    const notes = [...new Set(ordered.map((row) => String(row.note ?? '').trim()).filter(Boolean))];
    const inns = [...new Set(ordered.map((row) => String(row.inn ?? '').trim()).filter(Boolean))].map((inn) => `ИНН ${inn}`);
    const note = [...notes, ...inns].join(' · ');
    const phone = ordered.map((row) => String(row.phone ?? '').trim()).find(Boolean) ?? '';
    const importRef = { table: 'counterparties', ids: group.ids, type: main.type ?? null };
    let entry = partyByNorm.get(group.norm);
    if (entry) {
      // A default row of the same norm («Бухгалтерия»): reused, 1.7 names become aliases.
      const row = entry.row;
      row.aliases = [...new Set([...(row.aliases ?? []), ...names.filter((name) => name !== row.name)])];
      if (!row.phone) row.phone = phone;
      row.note = [row.note, note].filter(Boolean).join(' · ');
      row.import_ref = importRef;
    } else {
      const created = validTime(main.created_at) ?? at;
      entry = {
        row: {
          id: newId(),
          name: mainName,
          norm: group.norm,
          aliases: names.filter((name) => name !== mainName),
          phone,
          note,
          archived: group.rows.every((row) => row.is_archived === true),
          import_ref: importRef,
          created_at: created,
          updated_at: validTime(main.updated_at) ?? created,
        },
        added: false,
      };
      partyByNorm.set(group.norm, entry);
      const isBoss = group.ids.every((id) => bossParties.has(id));
      if (!isBoss) {
        parties.push(entry.row);
        entry.added = true;
      }
    }
    for (const id of group.ids) partyEntryOf.set(id, entry);
    if (names.length > 1) {
      const others = names.filter((name) => name !== mainName);
      folded.party.push({ kind: 'party', from: others, to: mainName, text: `${others.join(', ')} → ${mainName}` });
    }
    if (group.ids.every((id) => bossParties.has(id))) {
      folded.boss.push({ kind: 'boss', from: names, to: boss.name, text: `${mainName} → ${boss.name}` });
    }
  }
  const partyIdOf = (counterpartyId) => {
    if (counterpartyId == null) return null;
    const entry = partyEntryOf.get(counterpartyId);
    if (!entry) return null;
    if (!entry.added) {
      parties.push(entry.row);
      entry.added = true;
    }
    return entry.row.id;
  };
  let missingParty = null;
  const missingPartyId = () => {
    if (!missingParty) {
      const norm = normalizeParty(MISSING_PARTY_NAME);
      const same = partyByNorm.get(norm);
      if (same) {
        if (!same.added) {
          parties.push(same.row);
          same.added = true;
        }
        missingParty = same.row;
      } else {
        missingParty = {
          id: newId(), name: MISSING_PARTY_NAME, norm, aliases: [], phone: '', note: '', archived: false,
          import_ref: { table: 'counterparties', ids: [], role: 'missing' }, created_at: at, updated_at: at,
        };
        parties.push(missingParty);
        partyByNorm.set(norm, { row: missingParty, added: true });
      }
    }
    return missingParty.id;
  };

  // Objects: every 1.7 object but «Офис / общие»; a second one of the same norm → «Имя (2)».
  const objectOf = new Map();
  const general = objects[0];
  const objectNorms = new Set([general.norm]);
  let objectPosition = 0;
  const sortedObjects = [...t.objects].sort((a, b) => compare(a.created_at ?? '', b.created_at ?? '') || compare(a.id, b.id));
  for (const object of sortedObjects) {
    if (object.is_overhead) {
      objectOf.set(object.id, null);
      continue;
    }
    const importRef = { table: 'objects', id: object.id, customer_id: object.customer_id ?? null };
    const base = cleanName(object.name) || 'Объект';
    if (normalizeName(base) === general.norm && !general.import_ref) {
      general.import_ref = importRef;
      objectOf.set(object.id, general.id);
      continue;
    }
    let name = base;
    for (let index = 2; objectNorms.has(normalizeName(name)); index += 1) name = `${base} (${index})`;
    objectNorms.add(normalizeName(name));
    const created = validTime(object.created_at) ?? at;
    const row = {
      id: newId(),
      name,
      norm: normalizeName(name),
      status: object.status === 'completed' || object.status === 'archived' ? 'done' : 'active',
      is_general: false,
      note: String(object.address ?? ''),
      position: (objectPosition += 1),
      import_ref: importRef,
      created_at: created,
      updated_at: validTime(object.updated_at) ?? created,
    };
    objects.push(row);
    objectOf.set(object.id, row.id);
  }
  const mappedObject = (objectId) => (objectId != null && objectOf.has(objectId) ? objectOf.get(objectId) : null);

  // Car wallets, one per asset, in the currency of its barter account.
  const carOfAsset = new Map();
  const sortedAssets = [...t.barter_assets].sort((a, b) => compare(a.received_date ?? '', b.received_date ?? '')
    || compare(a.created_at ?? '', b.created_at ?? '') || compare(a.id, b.id));
  const receiveRows = new Map();
  for (const tx of t.transactions) {
    if (!tx.barter_asset_id || tx.type !== 'income' || tx.reversal_kind) continue;
    if (idx.categoryById.get(tx.category_id)?.code !== 'apartment_barter') continue;
    if (idx.accountById.get(tx.account_id)?.type !== 'barter') continue;
    const known = receiveRows.get(tx.barter_asset_id);
    if (!known || (known.status !== 'posted' && tx.status === 'posted')) receiveRows.set(tx.barter_asset_id, tx);
  }
  for (const asset of sortedAssets) {
    const name = cleanName(asset.name) || 'Машина';
    const receive = receiveRows.get(asset.id) ?? null;
    const receiptRate = asset.currency === 'KGS' ? RATE_ONE : isPositiveInteger(receive?.rate) ? receive.rate : null;
    const created = validTime(asset.created_at) ?? at;
    const wallet = {
      id: newId(),
      name,
      norm: normalizeName(name),
      kind: 'car',
      boss: false,
      currency: asset.currency,
      position: (position += 1),
      archived: false,
      note: '',
      car: {
        title: name,
        plate_vin: [asset.vin, asset.plate].map((value) => cleanName(value)).filter(Boolean).join(' · '),
        buyer_id: partyIdOf(asset.buyer_id),
        object_id: mappedObject(asset.object_id),
        apartment: String(asset.apartment ?? ''),
        location: String(asset.location ?? ''),
        receipt_rate: receiptRate,
        received_date: isIsoDate(asset.received_date) ? asset.received_date : receive?.date ?? null,
        legacy: true,
      },
      import_ref: { table: 'barter_assets', id: asset.id },
      created_at: created,
      updated_at: validTime(asset.updated_at) ?? created,
    };
    wallets.push(wallet);
    carOfAsset.set(asset.id, wallet);
  }

  // Tags: «Без чека» exists; «Уточнить после импорта» only when a record needs it.
  const noReceiptTag = tags.find((row) => row.norm === normalizeName('Без чека')) ?? null;
  let clarifyTag = null;
  const clarifyTagId = () => {
    if (!clarifyTag) {
      clarifyTag = { id: newId(), name: CLARIFY_TAG_NAME, norm: normalizeName(CLARIFY_TAG_NAME), aliases: [], archived: false, created_at: at, updated_at: at };
      tags.push(clarifyTag);
    }
    return clarifyTag.id;
  };

  // Category, «за что» and object of a 1.7 article (plan §5.2).
  const articleOf = (categoryId) => {
    const article = idx.categoryById.get(categoryId) ?? null;
    const group = article?.parent_id ? idx.categoryById.get(article.parent_id) ?? null : null;
    return { article, group };
  };
  const categorize = (kind, rule, articleName) => {
    let category = catOf(kind, rule.code);
    let clarify = rule.clarify === true;
    if (!category) {
      category = catOf(kind, kind === 'in' ? 'other_income' : 'other');
      clarify = true;
    }
    let purposeId = null;
    if (rule.purposeCode) purposeId = purposeCoded(category, rule.purposeCode);
    else if (rule.purpose) purposeId = purposeNamed(category, rule.purpose);
    else if (!rule.noPurpose && articleName) purposeId = purposeNamed(category, articleName);
    return { category, purposeId, clarify };
  };
  const objectFor = (category, objectId, car = null) => {
    if (!category) return null;
    if (category.car_field) return car?.car?.object_id ?? null;
    if (category.object_rule === 'hidden') return null;
    const mapped = mappedObject(objectId);
    return mapped === null && category.object_rule === 'required' ? general.id : mapped;
  };
  const CAR_CODES = new Set(['car_income', 'car_barter']);

  // Templates (ids first: paid records carry template_id).
  const templateOf = new Map();
  const instancesOf = new Map();
  for (const instance of t.recurring_instances) {
    const list = instancesOf.get(instance.template_id) ?? [];
    list.push(instance);
    instancesOf.set(instance.template_id, list);
  }
  const templates = [];
  for (const template of [...t.recurring_templates].sort((a, b) => compare(a.created_at ?? '', b.created_at ?? '') || compare(a.id, b.id))) {
    const instances = (instancesOf.get(template.id) ?? []).filter((row) => isIsoDate(row.due_date)).sort((a, b) => compare(a.due_date, b.due_date));
    const account = idx.accountById.get(template.account_id) ?? null;
    const wallet = account && isWalletAccount(account) ? walletOfAccount.get(account.id) ?? null : null;
    const { article, group } = articleOf(template.category_id);
    let rule = articleRule('expense', article, group);
    if (CAR_CODES.has(rule.code) || rule.code === 'adjustment') rule = { code: 'other' };
    const { category, purposeId } = categorize('out', rule, article?.name);
    const startMonth = instances.length ? monthOf(instances[0].due_date) : isIsoDate(template.start_date) ? monthOf(template.start_date) : monthOf(fileDate);
    const created = validTime(template.created_at) ?? at;
    const row = {
      id: newId(),
      title: cleanName(template.name) || 'Регулярный платёж',
      day: Math.min(31, Math.max(1, Number.isSafeInteger(template.day_of_month) ? template.day_of_month : 1)),
      draft: {
        kind: 'out',
        wallet_id: wallet?.id ?? null,
        currency: account?.currency ?? 'KGS',
        amount: Number.isSafeInteger(template.amount) ? template.amount : 0,
        category_id: category.id,
        purpose_id: purposeId,
        party_id: partyIdOf(template.counterparty_id),
        object_id: objectFor(category, template.object_id),
        tag_ids: [],
        note: '',
      },
      amount_fixed: template.amount_is_fixed === true,
      start_month: startMonth,
      end_month: isIsoDate(template.end_date) ? monthOf(template.end_date) : null,
      active: template.is_active !== false,
      skipped: [],
      import_ref: { table: 'recurring_templates', id: template.id },
      created_at: created,
      updated_at: validTime(template.updated_at) ?? created,
    };
    templates.push(row);
    templateOf.set(template.id, { row, instances });
  }
  const templateLink = (tx) => {
    const instance = tx.recurring_instance_id ? idx.instanceById.get(tx.recurring_instance_id) : null;
    const entry = instance ? templateOf.get(instance.template_id) : null;
    if (!entry || !isIsoDate(instance.due_date)) return {};
    return { template_id: entry.row.id, period: monthOf(instance.due_date) };
  };

  // Records ----------------------------------------------------------------------------
  const records = [];
  const metaOf = new Map(); // record → { tx, flags, opening?, credit? }
  const recordsOfTx = new Map(); // 1.7 id → [records]
  const loans = [];
  const loanByKey = new Map();
  const skipped = { cancelled: [], plan_unpaid: [], boss_account: [] };

  const deletionOf = (tx) => {
    if (tx.status === 'reversed') {
      return { deleted_at: validTime(tx.reversed_at) ?? fileTime, delete_reason: withReason('Сторно в Кассе стройки', tx.reversal_reason) };
    }
    if (tx.status !== 'posted') return null;
    const opposite = idx.oppositeOf.get(tx.id);
    if (opposite) {
      return { deleted_at: validTime(opposite.created_at) ?? fileTime, delete_reason: withReason('Обратная операция в Кассе стройки', oppositeReason(opposite)) };
    }
    if (tx.reversal_of_id && idx.oppositeOf.get(tx.reversal_of_id) === tx) {
      return { deleted_at: validTime(tx.created_at) ?? fileTime, delete_reason: withReason('Обратная операция в Кассе стройки', oppositeReason(tx)) };
    }
    return null;
  };
  const importRef = (tx, extra = {}) => ({
    table: 'transactions', id: tx.id, number: tx.number ?? null, type: tx.type, source_kind: tx.source_kind ?? null, ...extra,
  });
  const noteOf = (tx, extras = [], withDoc = true) => {
    const parts = [String(tx.description ?? '').trim(), ...extras];
    if (withDoc && String(tx.doc_number ?? '').trim()) parts.push(`Док. № ${String(tx.doc_number).trim()}`);
    return parts.filter(Boolean).join(' · ');
  };
  const tagIds = (tx, flags, withDoc = true) => {
    const ids = [];
    if (withDoc && noReceiptTag && NO_RECEIPT_DOCS.has(tx.doc_type)) ids.push(noReceiptTag.id);
    if (flags.clarify) ids.push(clarifyTagId());
    return ids;
  };
  // A rate that is not a positive integer (1.6.0 data) is fixed after the rate rows.
  const ownRate = (currency, tx, flags) => {
    if (currency === 'KGS') return RATE_ONE;
    if (isPositiveInteger(tx.rate)) return tx.rate;
    flags.fixRate = true;
    flags.clarify = true;
    return 0;
  };
  const copiedKgs = (tx, flags) => {
    if (Number.isSafeInteger(tx.amount_kgs)) return tx.amount_kgs;
    flags.fixKgs = true;
    flags.clarify = true;
    return 0;
  };
  const times = (tx) => {
    const created = validTime(tx.created_at) ?? at;
    return { created_at: created, updated_at: validTime(tx.updated_at) ?? created };
  };
  const push = (record, tx, flags, extra = {}) => {
    records.push(record);
    metaOf.set(record, { tx, flags, ...extra });
    const list = recordsOfTx.get(tx.id) ?? [];
    list.push(record);
    recordsOfTx.set(tx.id, list);
    return record;
  };
  const targetWallet = (account, tx) => (account.type === 'barter' ? carOfAsset.get(tx.barter_asset_id) : walletOfAccount.get(account.id));

  const loanFor = (tx, currency, partyId) => {
    const key = `${idx.partyKey(tx.counterparty_id)}|${currency}`;
    let loan = loanByKey.get(key);
    if (!loan) {
      const group = idx.groupOf.get(tx.counterparty_id);
      const created = validTime(tx.created_at) ?? at;
      loan = {
        id: newId(),
        party_id: partyId,
        currency,
        interest: 'none',
        rate_bp: null,
        accrual: null,
        fixed_amount: null,
        start_date: tx.date,
        due_date: null,
        note: 'Из Кассы стройки',
        import_ref: group ? { table: 'counterparties', ids: group.ids, currency } : { table: 'counterparties', ids: [], role: 'missing', currency },
        created_at: created,
        updated_at: created,
      };
      loanByKey.set(key, loan);
      loans.push(loan);
    }
    if (tx.date < loan.start_date) loan.start_date = tx.date;
    if (isIsoDate(tx.due_date) && (loan.due_date === null || tx.due_date > loan.due_date)) loan.due_date = tx.due_date;
    return loan;
  };

  const convertPlain = (tx, deleted) => {
    const flags = {};
    const account = idx.accountById.get(tx.account_id);
    const kind = tx.type === 'income' ? 'in' : 'out';
    const onBarter = account.type === 'barter';
    const car = tx.barter_asset_id ? carOfAsset.get(tx.barter_asset_id) ?? null : null;
    const wallet = targetWallet(account, tx);
    const { article, group } = articleOf(tx.category_id);
    const code17 = article?.code ?? null;
    const extras = [];
    let rule;
    let purposeName = article?.name ?? null;
    if (code17 === 'cash_discrepancy') {
      rule = { code: 'adjustment', noPurpose: true };
    } else if (tx.reversal_kind && tx.reversal_of_id) {
      // An opposite operation (deleted with its pair): a valid kind for «Вернуть».
      if (kind === 'in') {
        // of an expense → «Возврат от поставщика» with the expense's «за что».
        let expenseRule = tx.parent_transaction_id ? { code: 'other', purposeCode: 'bank_fee' } : articleRule('expense', article, group);
        if (CAR_CODES.has(expenseRule.code) && !car) expenseRule = { code: 'other', clarify: true };
        if (expenseRule.code === 'adjustment') expenseRule = { code: 'other', noPurpose: true };
        const expense = categorize('out', expenseRule, purposeName);
        rule = { code: 'supplier_refund', noPurpose: true };
        const result = categorize('in', rule, null);
        return finishPlain(tx, deleted, flags, { kind, wallet, account, category: result.category, purposeId: expense.purposeId, car: null, extras });
      }
      rule = { code: 'adjustment', noPurpose: true };
    } else if (tx.parent_transaction_id && kind === 'out') {
      rule = { code: 'other', purposeCode: 'bank_fee' };
      const result = categorize('out', rule, null);
      return finishPlain(tx, deleted, flags, { kind, wallet, account, category: result.category, purposeId: result.purposeId, car: null, extras, noObject: true });
    } else if (code17 === 'barter_difference' && !onBarter && car) {
      rule = { code: 'car_barter', purpose: 'Возмещение разницы' };
      const meta = tx.barter_meta ?? {};
      const asset = idx.assetById.get(tx.barter_asset_id);
      const parts = [];
      if (Number.isSafeInteger(meta.sale_price)) parts.push(`цена: ${formatMoney(meta.sale_price, asset?.currency ?? account.currency)}`);
      if (String(meta.reason ?? '').trim()) parts.push(`причина: ${String(meta.reason).trim()}`);
      if (String(meta.approved_by ?? '').trim()) parts.push(`согласовано: ${String(meta.approved_by).trim()}`);
      if (parts.length) extras.push(parts.join(', '));
    } else if (!article && onBarter && kind === 'out') {
      rule = { code: 'services', noPurpose: true };
    } else {
      rule = articleRule(tx.type, article, group);
    }
    if (CAR_CODES.has(rule.code) && !car) {
      rule = { code: kind === 'in' ? 'other_income' : 'other', clarify: true };
    }
    if (rule.clarify) flags.clarify = true;
    const result = categorize(kind, rule, purposeName);
    if (result.clarify) flags.clarify = true;
    return finishPlain(tx, deleted, flags, {
      kind, wallet, account, category: result.category, purposeId: result.purposeId, car: result.category.car_field ? car : null, extras,
    });
  };
  const finishPlain = (tx, deleted, flags, { kind, wallet, account, category, purposeId, car, extras, noObject = false }) => {
    const partyId = partyIdOf(tx.counterparty_id) ?? (category.party_required ? (flags.clarify = true, missingPartyId()) : null);
    const rate = ownRate(account.currency, tx, flags);
    const record = recordShape({
      number: tx.number,
      date: tx.date,
      kind,
      wallet_id: wallet.id,
      currency: account.currency,
      amount: tx.amount,
      rate,
      amount_kgs: copiedKgs(tx, flags),
      category_id: category.id,
      party_id: partyId,
      object_id: noObject ? null : objectFor(category, tx.object_id, car),
      purpose_id: purposeId,
      note: noteOf(tx, extras),
      car_id: car?.id ?? null,
      ...templateLink(tx),
      ...(deleted ?? {}),
      import_ref: importRef(tx),
      ...times(tx),
    });
    record.tag_ids = tagIds(tx, flags);
    return push(record, tx, flags);
  };

  const convertMove = (tx, deleted) => {
    const flags = {};
    const account = idx.accountById.get(tx.account_id);
    const toAccount = idx.accountById.get(tx.to_account_id);
    const from = targetWallet(account, tx);
    const to = targetWallet(toAccount, tx);
    const toAmount = Number.isSafeInteger(tx.to_amount) ? tx.to_amount : tx.amount;
    let rate;
    let toRate;
    if (account.currency === toAccount.currency) {
      rate = ownRate(account.currency, tx, flags);
      toRate = rate;
      if (tx.amount !== toAmount && !idx.feeParents.has(tx.id)) flags.clarify = true;
    } else {
      const typed = isPositiveInteger(tx.rate) ? tx.rate : (flags.fixRate = true, flags.clarify = true, 0);
      rate = account.currency === 'KGS' ? RATE_ONE : typed;
      toRate = toAccount.currency === 'KGS' ? RATE_ONE : typed;
    }
    const record = recordShape({
      number: tx.number,
      date: tx.date,
      kind: 'move',
      wallet_id: from.id,
      currency: account.currency,
      amount: tx.amount,
      rate,
      amount_kgs: copiedKgs(tx, flags),
      to_wallet_id: to.id,
      to_currency: toAccount.currency,
      to_amount: toAmount,
      to_rate: toRate,
      party_id: partyIdOf(tx.counterparty_id),
      note: noteOf(tx),
      ...(deleted ?? {}),
      import_ref: importRef(tx),
      ...times(tx),
    });
    record.tag_ids = tagIds(tx, flags);
    return push(record, tx, flags);
  };

  const convertBossMove = (tx, deleted) => {
    const flags = {};
    const account = idx.accountById.get(tx.account_id);
    const wallet = targetWallet(account, tx);
    const income = tx.type === 'income';
    const rate = ownRate(account.currency, tx, flags);
    const person = cleanName(idx.counterpartyById.get(tx.counterparty_id)?.name);
    const record = recordShape({
      number: tx.number,
      date: tx.date,
      kind: 'move',
      wallet_id: income ? boss.id : wallet.id,
      currency: account.currency,
      amount: tx.amount,
      rate,
      amount_kgs: copiedKgs(tx, flags),
      to_wallet_id: income ? wallet.id : boss.id,
      to_currency: account.currency,
      to_amount: tx.amount,
      to_rate: rate,
      note: [person, noteOf(tx)].filter(Boolean).join(' · '),
      ...templateLink(tx),
      ...(deleted ?? {}),
      import_ref: importRef(tx),
      ...times(tx),
    });
    record.tag_ids = tagIds(tx, flags);
    return push(record, tx, flags);
  };

  const convertLoan = (tx, deleted) => {
    const flags = {};
    const account = idx.accountById.get(tx.account_id);
    const wallet = targetWallet(account, tx);
    let partyId = partyIdOf(tx.counterparty_id);
    if (!partyId) {
      partyId = missingPartyId();
      flags.clarify = true;
    }
    const loan = loanFor(tx, account.currency, partyId);
    const borrow = tx.type === 'income';
    const record = recordShape({
      number: tx.number,
      date: tx.date,
      kind: borrow ? 'in' : 'out',
      debt: borrow ? 'borrow' : 'repay',
      wallet_id: wallet.id,
      currency: account.currency,
      amount: tx.amount,
      rate: ownRate(account.currency, tx, flags),
      amount_kgs: copiedKgs(tx, flags),
      settle: borrow ? null : tx.amount,
      interest: borrow ? null : 0,
      interest_kgs: borrow ? null : 0,
      loan_id: loan.id,
      category_id: borrow ? catOf('in', 'loan').id : null,
      party_id: partyId,
      note: noteOf(tx),
      ...templateLink(tx),
      ...(deleted ?? {}),
      import_ref: importRef(tx),
      ...times(tx),
    });
    record.tag_ids = tagIds(tx, flags);
    return push(record, tx, flags);
  };

  // A 1.7 debt row → `credit` (and, when paid, `pay`).
  const debtParts = (tx, flags) => {
    const { article, group } = articleOf(tx.category_id);
    let rule = articleRule('expense', article, group);
    if (CAR_CODES.has(rule.code) || rule.code === 'adjustment') rule = { code: 'other', clarify: true };
    const result = categorize('out', rule, article?.name);
    if (rule.clarify || result.clarify) flags.clarify = true;
    let partyId = partyIdOf(tx.counterparty_id);
    if (!partyId) {
      partyId = missingPartyId();
      flags.clarify = true;
    }
    return { category: result.category, purposeId: result.purposeId, partyId };
  };
  const creditRecord = (tx, flags, parts, { date, extras, deleted, withDoc = true }) => {
    const account = idx.accountById.get(tx.account_id);
    const record = recordShape({
      number: null,
      date,
      kind: 'out',
      debt: 'credit',
      wallet_id: null,
      currency: account.currency,
      amount: tx.amount,
      rate: ownRate(account.currency, tx, flags),
      amount_kgs: copiedKgs(tx, flags),
      category_id: parts.category.id,
      party_id: parts.partyId,
      object_id: objectFor(parts.category, tx.object_id),
      purpose_id: parts.purposeId,
      note: noteOf(tx, extras, withDoc),
      due_date: isIsoDate(tx.due_date) ? tx.due_date : null,
      ...(deleted ?? {}),
      import_ref: importRef(tx, { role: 'credit' }),
      ...times(tx),
    });
    record.tag_ids = tagIds(tx, flags, withDoc);
    return push(record, tx, flags, { credit: true });
  };
  const convertOpenDebt = (tx) => {
    const flags = {};
    const parts = debtParts(tx, flags);
    const account = idx.accountById.get(tx.account_id);
    const date = [tx.date, fileDate, today].sort()[0];
    return creditRecord(tx, flags, parts, { date, extras: [`Через: ${v17AccountName(account)}`], deleted: null });
  };
  const convertPaidDebt = (tx, deleted) => {
    const flags = {};
    const parts = debtParts(tx, flags);
    const account = idx.accountById.get(tx.account_id);
    const own = isIsoDate(tx.cost_date) ? tx.cost_date : tx.date;
    // 1.6.0 could pay a debt dated in the future: the debt is never after its payment or the file.
    const date = [own, tx.date, dateLimit].sort()[0];
    const creditFlags = { ...flags };
    if (date !== own) {
      creditFlags.clarify = true;
      const why = date === tx.date ? 'датой оплаты' : limitWhy;
      folded.date.push({ kind: 'date', from: [], to: null, text: `Долг №${tx.number ?? '—'} — ${why} ${formatDate(date)}` });
    }
    // The document belongs to the payment: «Без чека» and «Док. №» go on the pay only.
    creditRecord(tx, creditFlags, parts, { date, extras: [], deleted, withDoc: false });
    const rate = ownRate(account.currency, tx, flags);
    const record = recordShape({
      number: tx.number,
      date: tx.date,
      kind: 'out',
      debt: 'pay',
      wallet_id: targetWallet(account, tx).id,
      currency: account.currency,
      amount: tx.amount,
      rate,
      amount_kgs: copiedKgs(tx, flags),
      settle: tx.amount,
      settle_currency: account.currency,
      party_id: parts.partyId,
      note: noteOf(tx),
      ...templateLink(tx),
      ...(deleted ?? {}),
      import_ref: importRef(tx, { role: 'pay' }),
      ...times(tx),
    });
    record.tag_ids = tagIds(tx, flags);
    return push(record, tx, flags);
  };

  const ordered = [...t.transactions].sort((a, b) => {
    const rank = (tx) => (NUMBERED.has(tx.status) ? 0 : tx.status === 'planned' ? 1 : 2);
    return rank(a) - rank(b) || (a.number ?? 0) - (b.number ?? 0) || compare(a.date, b.date)
      || compare(a.created_at ?? '', b.created_at ?? '') || compare(a.id, b.id);
  });
  const total = ordered.length;
  let done = 0;
  for (const tx of ordered) {
    if (tx.status === 'cancelled') skipped.cancelled.push(tx);
    else if (tx.status === 'planned') {
      if (tx.plan_kind === 'debt') convertOpenDebt(tx);
      else skipped.plan_unpaid.push(tx);
    } else if (bossSkipped(tx, bossParties, bossAccountIds)) skipped.boss_account.push(tx);
    else {
      const deleted = deletionOf(tx);
      if (isOwedRow(tx)) {
        if (tx.counterparty_id != null && bossParties.has(tx.counterparty_id)) convertBossMove(tx, deleted);
        else convertLoan(tx, deleted);
      } else if (tx.plan_kind === 'debt' && tx.type === 'expense' && !tx.reversal_kind) convertPaidDebt(tx, deleted);
      else if (tx.type === 'transfer') convertMove(tx, deleted);
      else convertPlain(tx, deleted);
    }
    done += 1;
    if (onProgress && done % PROGRESS_STEP === 0) await onProgress(done, total);
  }
  if (onProgress && done % PROGRESS_STEP !== 0) await onProgress(done, total);

  // Rows Kassa 2 would not save (SPEC §6 «Нельзя сохранить»), only from a damaged or
  // hand-edited 1.7 file: a later date takes the limit, and every such row is tagged.
  for (const record of records) {
    const meta = metaOf.get(record);
    if (meta.credit) continue; // credits are dated by their own rules above
    let odd = record.amount <= 0;
    if (record.kind === 'move') {
      if (!(record.to_amount > 0)) odd = true;
      if (record.wallet_id === record.to_wallet_id && (record.to_currency ?? record.currency) === record.currency) odd = true;
    }
    if (record.date > dateLimit) {
      folded.date.push({ kind: 'date', from: [], to: null, text: `Запись №${record.number ?? '—'} от ${formatDate(record.date)} — ${limitWhy} ${formatDate(dateLimit)}` });
      record.date = dateLimit;
      odd = true;
    }
    if (odd && !meta.flags.clarify) {
      meta.flags.clarify = true;
      record.tag_ids = [...record.tag_ids, clarifyTagId()];
    }
  }

  // Rates (plan §4.2 step 8) -------------------------------------------------------------
  const walletById = new Map(wallets.map((row) => [row.id, row]));
  const isCar = (id) => walletById.get(id)?.kind === 'car';
  const isExchange = (record) => record.kind === 'move' && record.to_currency && record.to_currency !== record.currency
    && !isCar(record.wallet_id) && !isCar(record.to_wallet_id);
  const rates = [];
  for (const record of records) {
    if (record.deleted_at || !isExchange(record)) continue;
    const fields = exchangeRateFields(record);
    if (!isPositiveInteger(fields.rate)) continue;
    rates.push({ id: newId(), ...fields, source: 'exchange', record_id: record.id, created_at: record.created_at, updated_at: record.created_at });
  }
  const candidates = new Map(); // `${currency}|${date}` → { rate, created_at, date, currency }
  for (const record of records) {
    const { tx, flags, credit } = metaOf.get(record);
    if (record.deleted_at || flags.fixRate || isExchange(record) || !isPositiveInteger(tx.rate)) continue;
    if (tx.plan_kind === 'debt' && tx.status === 'posted' && credit) continue; // the pay carries the paid debt's rate
    const account = idx.accountById.get(tx.account_id);
    if (account.currency === 'KGS') continue;
    if (tx.type === 'transfer' && account.type === 'barter' && idx.accountById.get(tx.to_account_id)?.currency === 'KGS') continue;
    const key = `${account.currency}|${record.date}`;
    const created = validTime(tx.created_at) ?? at;
    const best = candidates.get(key);
    if (!best || created >= best.created_at) candidates.set(key, { currency: account.currency, date: record.date, rate: tx.rate, created_at: created });
  }
  for (const item of candidates.values()) {
    rates.push({ id: newId(), currency: item.currency, date: item.date, rate: item.rate, source: 'import', record_id: null, created_at: item.created_at, updated_at: item.created_at });
  }
  if (lastUsdRate !== null && rateOn(rates, 'USD', fileDate)?.rate !== lastUsdRate) {
    const sameDay = rates.filter((row) => row.currency === 'USD' && row.date === fileDate).map((row) => row.created_at).sort().at(-1);
    const created = sameDay && sameDay >= at ? new Date(Date.parse(sameDay) + 1).toISOString() : at;
    rates.push({ id: newId(), currency: 'USD', date: fileDate, rate: lastUsdRate, source: 'import', record_id: null, created_at: created, updated_at: created });
  }
  rates.sort((a, b) => compare(a.currency, b.currency) || compare(a.date, b.date) || compare(a.created_at, b.created_at));
  const earliestRate = (currency) => rates.filter((row) => row.currency === currency).sort((a, b) => compare(a.date, b.date) || compare(a.created_at, b.created_at))[0]?.rate ?? null;
  const lastRate = (currency) => (currency === 'USD' ? lastUsdRate : null);
  // A row with an unusable 1.7 rate: the imported rate on its date, else `last_usd_rate` (plan §4.3).
  const fallbackRate = (currency, date) => rateOn(rates, currency, date)?.rate ?? lastRate(currency) ?? earliestRate(currency) ?? 0;
  // An opening: the rate on its date, else the earliest imported rate, else `last_usd_rate` (plan §4.2 step 7).
  const openingRate = (currency, date) => rateOn(rates, currency, date)?.rate ?? earliestRate(currency) ?? lastRate(currency) ?? 0;

  // Records whose 1.7 rate was not usable: the imported rate on their date.
  for (const record of records) {
    const { flags } = metaOf.get(record);
    if (!flags.fixRate && !flags.fixKgs) continue;
    if (flags.fixRate) {
      if (record.kind === 'move' && record.to_currency !== record.currency) {
        if (record.currency === 'KGS') record.to_rate = fallbackRate(record.to_currency, record.date);
        else record.rate = fallbackRate(record.currency, record.date);
      } else {
        record.rate = fallbackRate(record.currency, record.date);
        if (record.kind === 'move') record.to_rate = record.rate;
      }
    }
    if (flags.fixKgs) {
      const toCurrency = record.kind === 'move' ? record.to_currency : null;
      try {
        record.amount_kgs = computeAmountKgs({
          currency: record.currency, amount: record.amount, rate: record.rate, toCurrency, toAmount: record.to_amount,
        }) ?? 0;
      } catch {
        record.amount_kgs = 0;
      }
    }
  }

  // Openings (plan §4.2 step 7) --------------------------------------------------------
  const firstDateOf = new Map(); // `${wallet}|${currency}` → earliest date of a record moving it (live or deleted)
  let firstAll = null;
  const touch = (walletId, currency, date) => {
    if (!walletId) return;
    const key = `${walletId}|${currency}`;
    const known = firstDateOf.get(key);
    if (!known || date < known) firstDateOf.set(key, date);
  };
  for (const record of records) {
    firstAll = minOf(firstAll, record.date);
    if (record.kind === 'move') {
      touch(record.wallet_id, record.currency, record.date);
      touch(record.to_wallet_id, record.to_currency ?? record.currency, record.date);
    } else if (record.debt !== 'credit') touch(record.wallet_id, record.currency, record.date);
  }
  const openings = [];
  const openingAccounts = sortV17Accounts(t.accounts.filter((row) => isWalletAccount(row) && walletOfAccount.has(row.id)));
  for (const account of openingAccounts) {
    const wallet = walletOfAccount.get(account.id);
    const own = isIsoDate(account.opening_date) ? account.opening_date : null;
    const first = firstDateOf.get(`${wallet.id}|${account.currency}`) ?? null;
    let date = own;
    let why = null;
    if (first && (!date || first < date)) {
      date = first;
      why = `датой первой записи ${formatDate(first)}`;
    }
    if (!date) {
      date = firstAll ?? fileDate;
      why = `датой ${formatDate(date)}`;
    }
    if (why) {
      const name = v17AccountName(account);
      folded.opening.push({ kind: 'opening', from: [account.name], to: wallet.name, text: `Начальный остаток «${name}» — ${why}` });
    }
    const amount = account.opening_balance ?? 0;
    const flags = {};
    let rate = RATE_ONE;
    if (account.currency !== 'KGS') {
      rate = openingRate(account.currency, date);
      if (!rate) flags.clarify = true;
    }
    const kind = amount < 0 ? 'out' : 'in';
    const created = validTime(account.created_at) ?? at;
    const record = recordShape({
      date,
      kind,
      wallet_id: wallet.id,
      currency: account.currency,
      amount: Math.abs(amount),
      rate,
      amount_kgs: rate ? toKgs(Math.abs(amount), rate) : 0,
      category_id: catOf(kind, 'opening').id,
      note: v17AccountName(account) !== wallet.name ? v17AccountName(account) : '',
      import_ref: { table: 'accounts', id: account.id, role: 'opening' },
      created_at: created,
      updated_at: validTime(account.updated_at) ?? created,
    });
    record.tag_ids = flags.clarify ? [clarifyTagId()] : [];
    records.push(record);
    metaOf.set(record, { tx: null, flags, opening: true });
    openings.push(record);
  }

  // Numbers (plan §4.2 step 6): 1.7 numbers kept; openings, then new credits get max + 1….
  let maxNumber = 0;
  for (const tx of t.transactions) if (Number.isSafeInteger(tx.number) && tx.number > maxNumber) maxNumber = tx.number;
  let next = maxNumber + 1;
  for (const record of openings) record.number = next++;
  const credits = records.filter((record) => metaOf.get(record).credit)
    .sort((a, b) => compare(a.date, b.date) || compare(metaOf.get(a).tx.created_at ?? '', metaOf.get(b).tx.created_at ?? '')
      || compare(metaOf.get(a).tx.id, metaOf.get(b).tx.id));
  for (const record of credits) record.number = next++;
  records.sort((a, b) => a.number - b.number);
  report.numbers = {
    kept: records.filter((record) => record.number <= maxNumber).length,
    new_from: next > maxNumber + 1 ? maxNumber + 1 : null,
    new_to: next > maxNumber + 1 ? next - 1 : null,
  };

  // Templates: skipped months (plan §4.2 step 9).
  for (const { row, instances } of templateOf.values()) {
    const skips = new Map();
    const months = new Set(instances.map((instance) => monthOf(instance.due_date)));
    for (const instance of instances) {
      const period = monthOf(instance.due_date);
      if (instance.status === 'skipped') skips.set(period, String(instance.skip_reason ?? '').trim() || 'Пропущено в Кассе стройки');
      if (instance.status === 'paid') {
        const paid = (recordsOfTx.get(instance.transaction_id) ?? []).filter((record) => record.debt !== 'credit');
        if (!paid.length || paid.every((record) => record.deleted_at)) {
          if (!skips.has(period)) skips.set(period, 'Оплата отменена в Кассе стройки');
        }
      }
    }
    if (instances.length) {
      const last = monthOf(instances.at(-1).due_date);
      for (let month = row.start_month; month < last; month = nextMonth(month)) {
        if (!months.has(month) && !skips.has(month)) skips.set(month, 'Не было напоминания в Кассе стройки');
      }
    }
    row.skipped = [...skips].sort((a, b) => compare(a[0], b[0])).map(([period, reason]) => ({ period, reason }));
  }

  // Settings draft (D merges the display preferences and legacy_import on apply).
  let firstLive = null;
  let lastLive = null;
  for (const record of records) {
    if (record.deleted_at) continue;
    firstLive = minOf(firstLive, record.date);
    if (lastLive === null || record.date > lastLive) lastLive = record.date;
  }
  const startDate = openings.map((record) => record.date).sort()[0] ?? firstLive ?? today;
  const settings = defaultSettings({
    company: source.company, started: true, start_date: startDate, is_demo: false, legacy_import: null, checked: {},
  }, at);

  const tables = {
    records,
    wallets,
    categories,
    purposes,
    parties,
    objects,
    tags,
    loans,
    templates,
    rates,
    audit_log: [],
    settings: [settings],
  };

  // Report ------------------------------------------------------------------------------
  const liveRecords = records.filter((record) => !record.deleted_at);
  report.counts = {
    records: liveRecords.length,
    deleted: records.length - liveRecords.length,
    wallets: wallets.filter((row) => row.kind === 'money').length,
    people: wallets.filter((row) => row.kind === 'person' && !row.boss).length,
    parties: parties.filter((row) => row.import_ref).length,
    objects: objects.filter((row) => row.import_ref).length,
    cars: wallets.filter((row) => row.kind === 'car').length,
    loans: loans.length,
    templates: templates.length,
    purposes: createdPurposes.size,
    rates: rates.length,
    photos: t.attachments.length,
  };
  report.first_date = firstLive;
  report.last_date = lastLive;
  report.folded = [...folded.wallet, ...folded.person, ...folded.boss, ...folded.party, ...folded.opening, ...folded.date];
  const numbersText = (list) => list.map((tx) => tx.number).filter((n) => n != null).sort((a, b) => a - b);
  if (skipped.cancelled.length) {
    report.skipped.push({ code: 'cancelled', count: skipped.cancelled.length, numbers: [], text: `Отменённые планы: ${skipped.cancelled.length}` });
  }
  if (skipped.plan_unpaid.length) {
    report.skipped.push({ code: 'plan_unpaid', count: skipped.plan_unpaid.length, numbers: [], text: `Неоплаченные планы: ${skipped.plan_unpaid.length}` });
  }
  if (skipped.boss_account.length) {
    const numbers = numbersText(skipped.boss_account);
    report.skipped.push({
      code: 'boss_account', count: numbers.length, numbers, text: `Записи шефа на его счёт: ${numbers.length} (№ ${numbers.join(', ')})`,
    });
  }
  const serviceCount = t.periods.length + t.audit_log.length;
  if (serviceCount > 0 || settings17.pin_hash) {
    report.skipped.push({ code: 'service', count: serviceCount, numbers: [], text: 'Закрытие месяцев, PIN и журнал изменений Кассы стройки' });
  }
  report.clarify = {
    count: clarifyTag ? liveRecords.filter((record) => record.tag_ids.includes(clarifyTag.id)).length : 0,
    tag_id: clarifyTag?.id ?? null,
  };
  const balanceMap = debts.balances(records, { openingIds: debts.openingCategoryIds({ categories }) });
  const totals = {};
  for (const [key, amount] of balanceMap) {
    const { wallet_id: walletId, currency } = debts.splitKey(key);
    const wallet = walletById.get(walletId);
    if (!wallet || wallet.boss || wallet.kind === 'car') continue;
    totals[currency] = (totals[currency] ?? 0) + amount;
  }
  report.totals = totals;
  report.checks = reconcile(backup, mapping, tables, fns);
  report.differences = report.checks.filter((check) => check.diff !== 0);
  report.ok = report.differences.length === 0;
  return { tables, report };
}

function nextMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`;
}

// ---- Reconciliation (plan §4.4) ------------------------------------------------------------

// Check[] of a conversion: every wallet × currency, «Шеф», supplier, loan and car, the
// record count, people, cars and numbers; expected = 1.7, actual = Kassa 2, diff = actual −
// expected (numbers: the size of the symmetric difference plus numbers used twice). The
// Kassa 2 side runs the app's own functions over `tables`; rows are joined by import_ref
// (1.7 ids), never by name. fns = { supplierDebts, loanPrincipal, carBalance, balances }
// overrides for tests.
export function reconcile(backup, mapping, tables, fns = {}) {
  const supplierDebts = fns.supplierDebts ?? debts.supplierDebts;
  const loanPrincipal = fns.loanPrincipal ?? debts.loanPrincipal;
  const carBalance = fns.carBalance ?? debts.carBalance;
  const balancesOf = fns.balances ?? debts.balances;
  for (const [name, fn] of Object.entries({ supplierDebts, loanPrincipal, carBalance })) {
    if (typeof fn !== 'function') throw new Error(`debts.js: нет функции ${name}`);
  }
  const t17 = backup.tables;
  const idx = indexV17(backup);
  const bossAccountIds = new Set(mapping?.boss_account_ids ?? []);
  const bossParties = new Set(mapping?.boss_party_ids ?? []);
  const records = tables.records ?? [];
  const wallets = tables.wallets ?? [];
  const live = records.filter((record) => !record.deleted_at);
  const balanceMap = balancesOf(records, { openingIds: debts.openingCategoryIds({ categories: tables.categories ?? [] }) });
  const byWallet = new Map();
  for (const [key, amount] of balanceMap) {
    const { wallet_id: walletId, currency } = debts.splitKey(key);
    const list = byWallet.get(walletId) ?? new Map();
    list.set(currency, amount);
    byWallet.set(walletId, list);
  }
  const symbol = (currency) => currencyInfo(currency)?.symbol ?? currency;
  const checks = [];
  const addChecks = (kind, expected, actual, labels) => {
    const keys = [...new Set([...expected.keys(), ...actual.keys()])].sort();
    for (const key of keys) {
      const exp = zero(expected.get(key) ?? 0);
      const act = zero(actual.get(key) ?? 0);
      const { label, currency } = labels(key);
      checks.push({ kind, key, label, currency, expected: exp, actual: act, diff: zero(act - exp) });
    }
  };
  const addTo = (map, key, amount) => map.set(key, (map.get(key) ?? 0) + amount);
  const splitCurrency = (key) => key.slice(key.lastIndexOf('|') + 1);

  // Wallets and people: joined by the first of their 1.7 accounts (sortAccounts order).
  const balances17 = allBalances17(t17);
  const headOf = (ids) => sortV17Accounts(ids.map((id) => idx.accountById.get(id)).filter(Boolean))[0]?.id ?? null;
  const groupNames = new Map();
  const expectedWallets = { wallet: new Map(), person: new Map() };
  const actualWallets = { wallet: new Map(), person: new Map() };
  for (const group of mapping?.wallets ?? []) {
    const ids = (group.account_ids ?? []).filter((id) => {
      const account = idx.accountById.get(id);
      return account && isWalletAccount(account) && !bossAccountIds.has(id);
    });
    const head = headOf(ids);
    if (!head) continue;
    const kind = isPersonAccount(idx.accountById.get(head)) ? 'person' : 'wallet';
    groupNames.set(head, cleanName(group.name) || v17AccountName(idx.accountById.get(head)));
    for (const id of ids) {
      const account = idx.accountById.get(id);
      addTo(expectedWallets[kind], `${head}|${account.currency}`, balances17.get(id) ?? 0);
    }
  }
  const tableNames = new Map();
  for (const wallet of wallets) {
    if (wallet.boss || (wallet.kind !== 'money' && wallet.kind !== 'person')) continue;
    const kind = wallet.kind === 'person' ? 'person' : 'wallet';
    const ids = wallet.import_ref?.table === 'accounts' && Array.isArray(wallet.import_ref.ids) ? wallet.import_ref.ids : [];
    const head = headOf(ids) ?? `wallet:${wallet.id}`;
    tableNames.set(head, wallet.name);
    for (const id of ids) {
      const account = idx.accountById.get(id);
      if (account) addTo(actualWallets[kind], `${head}|${account.currency}`, 0);
    }
    for (const [currency, amount] of byWallet.get(wallet.id) ?? []) addTo(actualWallets[kind], `${head}|${currency}`, amount);
  }
  const walletLabel = (key) => {
    const head = key.slice(0, key.lastIndexOf('|'));
    const currency = splitCurrency(key);
    return { label: `${tableNames.get(head) ?? groupNames.get(head) ?? ''}, ${symbol(currency)}`, currency };
  };
  addChecks('wallet', expectedWallets.wallet, actualWallets.wallet, walletLabel);
  addChecks('person', expectedWallets.person, actualWallets.person, walletLabel);

  // «Шеф»: −balance(Шеф, c) = Σ lenders of the boss persons in c − Σ balances of the boss accounts in c.
  const lenders = lendersFromTables(t17);
  const expectedBoss = new Map();
  for (const [key, amount] of lenders) {
    const counterparty = key.slice(0, key.lastIndexOf('|'));
    if (counterparty !== 'null' && bossParties.has(counterparty)) addTo(expectedBoss, splitCurrency(key), amount);
  }
  for (const id of bossAccountIds) {
    const account = idx.accountById.get(id);
    if (account && isWalletAccount(account)) addTo(expectedBoss, account.currency, -(balances17.get(id) ?? 0));
  }
  const actualBoss = new Map();
  const bossWallet = wallets.find((wallet) => wallet.boss);
  if (bossWallet) for (const [currency, amount] of byWallet.get(bossWallet.id) ?? []) addTo(actualBoss, currency, -amount);
  addChecks('boss', expectedBoss, actualBoss, (currency) => ({ label: `${bossWallet?.name ?? BOSS_WALLET_NAME}, ${symbol(currency)}`, currency }));

  // Parties of Kassa 2 by the key of their 1.7 norm group.
  const partyKeyOf = new Map();
  const partyNames = new Map();
  for (const party of tables.parties ?? []) {
    const ref = party.import_ref;
    const key = ref?.role === 'missing' ? 'missing'
      : ref?.table === 'counterparties' && Array.isArray(ref.ids) && ref.ids.length ? [...ref.ids].sort()[0] : `party:${party.id}`;
    partyKeyOf.set(party.id, key);
    partyNames.set(key, party.name);
  }
  for (const group of idx.groups) if (!partyNames.has(group.key)) partyNames.set(group.key, cleanName(group.main.name));
  if (!partyNames.has('missing')) partyNames.set('missing', MISSING_PARTY_NAME);
  const partyLabel = (prefix) => (key) => {
    const party = key.slice(0, key.lastIndexOf('|'));
    const currency = splitCurrency(key);
    return { label: `${prefix}${partyNames.get(party) ?? ''}, ${symbol(currency)}`, currency };
  };

  // Suppliers: open 1.7 debts vs supplierDebts(live).
  const expectedSuppliers = new Map();
  for (const [key, amount] of supplierDebtsFromTables(t17)) {
    const counterparty = key.slice(0, key.lastIndexOf('|'));
    addTo(expectedSuppliers, `${idx.partyKey(counterparty === 'null' ? null : counterparty)}|${splitCurrency(key)}`, amount);
  }
  const actualSuppliers = new Map();
  for (const [key, amount] of supplierDebts(live)) {
    const partyId = key.slice(0, key.lastIndexOf('|'));
    addTo(actualSuppliers, `${partyKeyOf.get(partyId) ?? `party:${partyId}`}|${splitCurrency(key)}`, amount);
  }
  addChecks('supplier', expectedSuppliers, actualSuppliers, partyLabel('Долг: '));

  // Loans: 1.7 lenders of persons who are not «Шеф» vs loanPrincipal(live).
  const expectedLoans = new Map();
  for (const [key, amount] of lenders) {
    const counterparty = key.slice(0, key.lastIndexOf('|'));
    if (counterparty !== 'null' && bossParties.has(counterparty)) continue;
    addTo(expectedLoans, `${idx.partyKey(counterparty === 'null' ? null : counterparty)}|${splitCurrency(key)}`, amount);
  }
  const principal = loanPrincipal(live);
  const actualLoans = new Map();
  const loanIds = new Set();
  for (const loan of tables.loans ?? []) {
    loanIds.add(loan.id);
    const ref = loan.import_ref;
    const party = ref?.role === 'missing' ? 'missing'
      : ref?.table === 'counterparties' && Array.isArray(ref.ids) && ref.ids.length ? [...ref.ids].sort()[0] : `loan:${loan.id}`;
    if (!partyNames.has(party)) partyNames.set(party, tables.parties?.find((row) => row.id === loan.party_id)?.name ?? '');
    addTo(actualLoans, `${party}|${ref?.currency ?? loan.currency}`, principal.get(loan.id) ?? 0);
  }
  for (const [loanId, amount] of principal) {
    if (!loanIds.has(loanId)) addTo(actualLoans, `loan:${loanId}|?`, amount);
  }
  addChecks('loan', expectedLoans, actualLoans, partyLabel('Заём: '));

  // Cars: the rows of an asset on its barter account vs the balance of its car wallet.
  const expectedCars = new Map();
  const carNames = new Map();
  for (const asset of t17.barter_assets ?? []) {
    expectedCars.set(`car:${asset.id}`, carBalanceFromTables(t17, asset.id));
    carNames.set(`car:${asset.id}`, cleanName(asset.name));
  }
  const actualCars = new Map();
  for (const wallet of wallets) {
    if (wallet.kind !== 'car') continue;
    const key = wallet.import_ref?.table === 'barter_assets' ? `car:${wallet.import_ref.id}` : `wallet:${wallet.id}`;
    carNames.set(key, wallet.name);
    addTo(actualCars, key, carBalance(live, wallet.id));
  }
  addChecks('car', expectedCars, actualCars, (key) => ({
    label: `Машина: ${carNames.get(key) ?? ''}`,
    currency: (t17.barter_assets ?? []).find((asset) => `car:${asset.id}` === key)?.currency
      ?? wallets.find((wallet) => `wallet:${wallet.id}` === key)?.currency ?? null,
  }));

  // Counts and numbers: every posted / reversed 1.7 row but the skipped «Шеф» ones.
  const counted = t17.transactions.filter((tx) => NUMBERED.has(tx.status) && !bossSkipped(tx, bossParties, bossAccountIds));
  const converted = records.filter((record) => record.import_ref?.table === 'transactions' && record.import_ref.role !== 'credit');
  const count = (kind, key, label, expected, actual) => checks.push({
    kind, key, label, currency: null, expected, actual, diff: actual - expected,
  });
  count('count', 'records', 'Записей', counted.length, converted.length);
  const people = new Set();
  for (const group of mapping?.wallets ?? []) {
    const ids = (group.account_ids ?? []).filter((id) => {
      const account = idx.accountById.get(id);
      return account && isPersonAccount(account) && !bossAccountIds.has(id);
    });
    const head = headOf(ids);
    if (head) people.add(head);
  }
  count('count', 'people', 'Людей', people.size, wallets.filter((wallet) => wallet.kind === 'person' && !wallet.boss).length);
  count('count', 'cars', 'Машин', (t17.barter_assets ?? []).length, wallets.filter((wallet) => wallet.kind === 'car').length);
  const expectedNumbers = new Set(counted.map((tx) => tx.number));
  const seen = new Set();
  let twice = 0;
  for (const record of converted) {
    if (seen.has(record.number)) twice += 1;
    seen.add(record.number);
  }
  let apart = 0;
  for (const number of expectedNumbers) if (!seen.has(number)) apart += 1;
  for (const number of seen) if (!expectedNumbers.has(number)) apart += 1;
  checks.push({
    kind: 'numbers', key: 'numbers', label: 'Номера записей', currency: null, expected: expectedNumbers.size, actual: converted.length, diff: apart + twice,
  });
  return checks;
}
