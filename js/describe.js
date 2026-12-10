// Russian words for records (stage-3 plan 4.4): labels, titles, amounts, the save
// toast, row lines, day titles, filter titles and the lines of «История». Pure: refs is
// a Refs object of js/refs.js; nothing here reads or writes the database.
import { currencyInfo, formatDate, formatDayMonth, formatMoney, formatRate, todayIso } from './money.js';
import { shortName } from './names.js';

const NBSP = ' ';
const LEGAL_FORM = /^(осоо|ооо|ип|оао|зао|общество с ограниченной ответственностью|индивидуальный предприниматель)\s+/i;
const IN_FORM_CODES = new Set(['accounting', 'supplier_refund', 'other_income']);
const SERVICE_CODES = new Set(['opening', 'adjustment', 'loan_interest', 'loan', 'car_income']);
const LATER_DEBTS = new Set(['pay', 'refund', 'borrow', 'repay']);

const DEBT_LABELS = {
  credit: 'В долг', pay: 'Оплата долга', repay: 'Возврат займа', refund: 'Возврат аванса', borrow: 'Заём',
};

// kind_key of pivot.js and the «Вид» filter (stage-3 plan 2.4).
const KIND_KEY_LABELS = {
  in: 'Приход', out: 'Расход', move: 'Перевод', credit: 'В долг', pay: 'Оплата долга', borrow: 'Заём', repay: 'Возврат займа',
};

// Chips and titles show a party without its legal form and outer quotes; the full name
// stays in the card (moved here from new-record.js).
export function partyLabel(name) {
  return shortName(name).replace(LEGAL_FORM, '').replace(/^[«"„“](.*)[»"“”]$/, '$1');
}

const walletOf = (refs, id) => (id ? refs?.walletById?.get(id) ?? null : null);
const categoryOf = (refs, record) => (record.category_id ? refs?.categoryById?.get(record.category_id) ?? null : null);
const isCar = (wallet) => wallet?.kind === 'car';
const isPerson = (wallet) => wallet?.kind === 'person' && !wallet.boss;

function moveLabel(record, refs) {
  const from = walletOf(refs, record.wallet_id);
  const to = walletOf(refs, record.to_wallet_id);
  if (from?.boss) return 'Шеф дал';
  if (to?.boss) return 'Вернули шефу';
  if (isCar(from) || isCar(to)) return 'Перевод';
  if (from?.kind === 'money' && isPerson(to)) return 'Выдано';
  if (isPerson(from) && to?.kind === 'money') return 'Вернули остаток';
  if (record.to_currency && record.to_currency !== record.currency) return 'Обмен';
  return 'Перевод';
}

// «Расход», «В долг», «Оплата долга», «Возврат займа», «Приход», «Возврат аванса», «Заём»,
// «Шеф дал», «Вернули шефу», «Выдано», «Вернули остаток», «Обмен», «Перевод»,
// «Начальный остаток», «Корректировка» (the category codes opening / adjustment win).
export function kindLabel(record, refs) {
  const code = categoryOf(refs, record)?.code;
  if (code === 'opening') return 'Начальный остаток';
  if (code === 'adjustment') return 'Корректировка';
  if (record.debt && DEBT_LABELS[record.debt]) return DEBT_LABELS[record.debt];
  if (record.kind === 'move') return moveLabel(record, refs);
  return record.kind === 'in' ? 'Приход' : 'Расход';
}

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;

// «Пример-Бетон · Бетон · Север»: party, «за что», object (or car); without a party:
// «за что» (or the category's chip label) · object. A move: «Наличные → Оптима»; an
// exchange in one wallet: «Наличные: $ → сом»; an opening: «Начальный остаток · Наличные».
export function recordTitle(record, refs) {
  const category = categoryOf(refs, record);
  const wallet = walletOf(refs, record.wallet_id);
  if (category?.code === 'opening') return ['Начальный остаток', wallet?.name].filter(Boolean).join(' · ');
  if (record.kind === 'move') {
    const to = walletOf(refs, record.to_wallet_id);
    const exchange = record.to_currency && record.to_currency !== record.currency;
    if (exchange && record.wallet_id === record.to_wallet_id) {
      return `${wallet?.name ?? '—'}: ${symbolOf(record.currency)} → ${symbolOf(record.to_currency)}`;
    }
    return `${wallet?.name ?? '—'} → ${to?.name ?? '—'}`;
  }
  const party = record.party_id ? refs?.partyById?.get(record.party_id) : null;
  const purpose = record.purpose_id ? refs?.purposeById?.get(record.purpose_id) : null;
  const car = walletOf(refs, record.car_id);
  const object = record.object_id ? refs?.objectById?.get(record.object_id) : null;
  const place = car?.name ?? (object ? shortName(object.name) : null);
  const parts = party
    ? [partyLabel(party.name), purpose?.name, place]
    : [purpose?.name ?? (category ? category.short || category.name : null), place];
  const title = parts.filter(Boolean).join(' · ');
  return title || kindLabel(record, refs);
}

// Money the record takes away from the company's side (or a debt): «−120 000 сом»;
// money in: «+2 500 000 сом»; a move: «500 000 сом»; an exchange: «$1 000 → 87 550 сом».
export function amountText(record) {
  if (record.kind === 'move') {
    const sent = formatMoney(record.amount ?? 0, record.currency);
    if (record.to_currency && record.to_currency !== record.currency) {
      return `${sent} → ${formatMoney(record.to_amount ?? 0, record.to_currency)}`;
    }
    return sent;
  }
  if (record.kind === 'in') return formatMoney(record.amount ?? 0, record.currency, { signed: true });
  return formatMoney(-(record.amount ?? 0), record.currency);
}

// SPEC §6.2: «№ 512 · Пример-Бетон −120 000» — сом without the word, other currencies
// with their symbol («№ 513 · Пример-Техника −$1 500»).
export function toastText(record, refs) {
  const party = record.party_id ? refs?.partyById?.get(record.party_id) : null;
  const label = party ? partyLabel(party.name) : recordTitle(record, refs).split(' · ')[0];
  const amount = amountText(record).replaceAll(`${NBSP}сом`, '');
  return `№ ${record.number} · ${label} ${amount}`;
}

// Whether the stage-3 form edits and repeats the record. true: an expense (paid or
// bought in debt) not from a car; an income «От бухгалтерии», «Возврат от поставщика»,
// «Прочий приход» or a category added by the user; a move without a car. false:
// «Начальный остаток», «Корректировка», service categories, pay, refund, borrow,
// repay and records of cars (their stages).
export function canEditInForm(record, refs) {
  if (!record || LATER_DEBTS.has(record.debt)) return false;
  const wallet = walletOf(refs, record.wallet_id);
  if (isCar(wallet)) return false;
  if (record.kind === 'move') return !isCar(walletOf(refs, record.to_wallet_id)) && !record.car_id;
  const category = categoryOf(refs, record);
  if (!category || category.kind !== record.kind || SERVICE_CODES.has(category.code)) return false;
  if (record.kind === 'in') return !category.code || IN_FORM_CODES.has(category.code);
  return record.kind === 'out' && (record.debt === null || record.debt === undefined || record.debt === 'credit');
}

const WEEKDAYS = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

// «Пт, 5 декабря»; another year «Пт, 5 декабря 2025».
export function dayTitle(date, today = todayIso()) {
  const [year, month, day] = date.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  const text = `${weekday}, ${formatDayMonth(date)}`;
  return date.slice(0, 4) === String(today).slice(0, 4) ? text : `${text} ${year}`;
}

// Title of a FilterSpec (pivot.js): «Север · Пример-Бетон · Бетон · Только в долг»;
// '' for none. The period is not part of it.
export function filterLabel(filter, refs) {
  if (!filter || typeof filter !== 'object') return '';
  const name = (map, id) => (id ? map?.get(id)?.name ?? null : null);
  const parts = [];
  if (filter.object) parts.push(filter.object === 'none' ? 'Без объекта' : shortName(name(refs?.objectById, filter.object) ?? '') || null);
  if (filter.party) parts.push(filter.party === 'none' ? 'Не указано, кому' : partyLabel(name(refs?.partyById, filter.party) ?? '') || null);
  if (filter.category) parts.push(name(refs?.categoryById, filter.category));
  if (filter.purpose) parts.push(name(refs?.purposeById, filter.purpose));
  if (filter.tag) parts.push(filter.tag === 'none' ? 'Без метки' : name(refs?.tagById, filter.tag));
  if (filter.wallet) parts.push(name(refs?.walletById, filter.wallet));
  if (filter.currency) parts.push(currencyInfo(filter.currency)?.name ?? filter.currency);
  if (filter.car) parts.push(name(refs?.walletById, filter.car));
  if (filter.kind) parts.push(KIND_KEY_LABELS[filter.kind] ?? null);
  if (filter.flow) parts.push(filter.flow === 'in' ? 'Только приход' : filter.flow === 'out' ? 'Только расход' : null);
  if (filter.debt) parts.push('Только в долг');
  if (filter.noObject) parts.push('Без объекта');
  if (filter.noPurpose) parts.push('Без „за что“');
  return parts.filter(Boolean).join(' · ');
}

// Names of record fields in «История» (deleted_at and delete_reason are not listed: the
// delete and restore lines say it).
export const FIELD_NAMES = Object.freeze({
  date: 'Дата',
  amount: 'Сумма',
  currency: 'Валюта',
  rate: 'Курс',
  wallet_id: 'Кошелёк',
  to_wallet_id: 'Куда',
  to_amount: 'Получено',
  to_currency: 'Валюта зачисления',
  category_id: 'Категория',
  party_id: 'Кому и от кого',
  object_id: 'Объект',
  purpose_id: 'За что',
  tag_ids: 'Метки',
  qty: 'Кол-во',
  note: 'Заметка',
  debt: 'Оплата',
  car_id: 'Машина',
  amount_kgs: 'В сомах',
});

const BISHKEK_OFFSET_MS = 6 * 3600 * 1000; // Kyrgyzstan: UTC+6 all year, no daylight saving time

// An ISO moment as «07.12.2026 14:05» in Asia/Bishkek (invariant 11).
export function formatStamp(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const local = new Date(ms + BISHKEK_OFFSET_MS).toISOString();
  return `${formatDate(local.slice(0, 10))} ${local.slice(11, 16)}`;
}

const EMPTY = '—';
const quoted = (text) => (text ? `«${text}»` : EMPTY);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function qtyText(qty) {
  if (qty === null || qty === undefined) return EMPTY;
  const whole = Math.trunc(qty / 1000);
  const frac = String(Math.abs(qty % 1000)).padStart(3, '0').replace(/0+$/, '');
  return frac ? `${whole},${frac}` : String(whole);
}

function nameOf(refs, lostNames, map, id) {
  if (!id) return EMPTY;
  const row = refs?.[map]?.get(id);
  const name = row?.name ?? lostNames?.get(id) ?? null;
  if (!name) return EMPTY;
  return quoted(map === 'objectById' ? shortName(name) : name);
}

const REF_MAPS = {
  wallet_id: 'walletById', to_wallet_id: 'walletById', car_id: 'walletById', category_id: 'categoryById',
  party_id: 'partyById', object_id: 'objectById', purpose_id: 'purposeById',
};

// «120 000 → 125 000 сом» (a trailing symbol once), «$1 000 → $1 200», «— → 500 сом».
function moneyChange(before, after, beforeCurrency, afterCurrency) {
  const left = before === null || before === undefined ? EMPTY : formatMoney(before, beforeCurrency);
  const right = after === null || after === undefined ? EMPTY : formatMoney(after, afterCurrency);
  const info = currencyInfo(afterCurrency);
  if (left !== EMPTY && right !== EMPTY && beforeCurrency === afterCurrency && info && !info.symbolBefore) {
    return `${left.slice(0, -(info.symbol.length + 1))} → ${right}`;
  }
  return `${left} → ${right}`;
}

function fieldChange(field, before, after, refs, lostNames) {
  const label = FIELD_NAMES[field];
  const from = before?.[field];
  const to = after?.[field];
  let text;
  if (field === 'amount') text = moneyChange(from, to, before?.currency, after?.currency);
  else if (field === 'to_amount') text = moneyChange(from, to, before?.to_currency, after?.to_currency);
  else if (field === 'amount_kgs') text = moneyChange(from, to, 'KGS', 'KGS');
  else if (field === 'rate') text = `${from ? formatRate(from) : EMPTY} → ${to ? formatRate(to) : EMPTY}`;
  else if (field === 'date') text = `${from ? formatDate(from) : EMPTY} → ${to ? formatDate(to) : EMPTY}`;
  else if (field === 'currency' || field === 'to_currency') text = `${from ? symbolOf(from) : EMPTY} → ${to ? symbolOf(to) : EMPTY}`;
  else if (field === 'debt') {
    const debtText = (value) => (value ? DEBT_LABELS[value] ?? value : 'Оплачено');
    text = `${debtText(from)} → ${debtText(to)}`;
  } else if (field === 'tag_ids') {
    const names = (ids) => {
      const list = (ids ?? []).map((id) => refs?.tagById?.get(id)?.name ?? lostNames?.get(id) ?? null).filter(Boolean);
      return list.length ? quoted(list.join(', ')) : EMPTY;
    };
    text = `${names(from)} → ${names(to)}`;
  } else if (field === 'qty') text = `${qtyText(from)} → ${qtyText(to)}`;
  else if (field === 'note') text = `${quoted(from)} → ${quoted(to)}`;
  else if (REF_MAPS[field]) text = `${nameOf(refs, lostNames, REF_MAPS[field], from)} → ${nameOf(refs, lostNames, REF_MAPS[field], to)}`;
  else text = `${from ?? EMPTY} → ${to ?? EMPTY}`;
  return `${label} ${text}`;
}

// «В сомах» of a сом record is its «Сумма» again: it is left out there.
const kgsEcho = (record) => record?.currency === 'KGS' && record.amount_kgs === record.amount;

function changesText(before, after, refs, lostNames) {
  return Object.keys(FIELD_NAMES)
    .filter((field) => !same(before?.[field], after?.[field]))
    .filter((field) => field !== 'amount_kgs' || !(kgsEcho(before) && kgsEcho(after)))
    .map((field) => fieldChange(field, before, after, refs, lostNames))
    .join('; ');
}

// One line of «История» for an audit row of a record: «07.12.2026 14:05 · Записана»,
// «… · Изменена: Сумма 120 000 → 125 000 сом; Заметка — → «М300»», «… · Удалена · Дубль»,
// «… · Возвращена», «… · Объединение: Кому и от кого «Бетон М-300» → «Бетон»», «… · Правка отменена».
// lostNames: id → name of rows that are gone from the directories (merged away).
export function historyText(audit, refs, lostNames = new Map()) {
  const stamp = formatStamp(audit.at ?? audit.created_at);
  let what;
  if (audit.action === 'create') what = 'Записана';
  else if (audit.action === 'delete') what = audit.after?.delete_reason ? `Удалена · ${audit.after.delete_reason}` : 'Удалена';
  else if (audit.action === 'restore') what = 'Возвращена';
  else if (audit.action === 'undo') what = 'Правка отменена';
  else if (audit.action === 'merge') {
    const changes = changesText(audit.before, audit.after, refs, lostNames);
    what = changes ? `Объединение: ${changes}` : 'Объединение';
  } else {
    const changes = changesText(audit.before, audit.after, refs, lostNames);
    what = changes ? `Изменена: ${changes}` : 'Изменена';
  }
  return stamp ? `${stamp} · ${what}` : what;
}

// Line 2 of a record row: «№ 512 · М-банк · Фундамент» (number, the wallet or «в долг»,
// tag names). A move names its wallets in the title already.
export function rowSubText(record, refs) {
  const parts = [`№ ${record.number}`];
  if (record.kind !== 'move') {
    if (record.debt === 'credit') parts.push('в долг');
    else {
      const wallet = walletOf(refs, record.wallet_id);
      if (wallet) parts.push(wallet.name);
    }
  }
  const tags = (record.tag_ids ?? []).map((id) => refs?.tagById?.get(id)?.name).filter(Boolean);
  if (tags.length) parts.push(tags.join(', '));
  return parts.join(' · ');
}
