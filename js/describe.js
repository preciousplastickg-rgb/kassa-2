// Russian words for records (stage-3 plan 4.4): labels, titles, amounts, the save
// toast, row lines, day titles, filter titles and the lines of «История». Pure: refs is
// a Refs object of js/refs.js; nothing here reads or writes the database.
import { currencyInfo, formatDate, formatDayMonth, formatMoney, formatRate, parseAmount, todayIso } from './money.js';
import { shortName } from './names.js';

const NBSP = ' ';
const LEGAL_FORM = /^(осоо|ооо|ип|оао|зао|общество с ограниченной ответственностью|индивидуальный предприниматель)\s+/i;
const IN_FORM_CODES = new Set(['accounting', 'supplier_refund', 'other_income']);
const SERVICE_CODES = new Set(['opening', 'adjustment', 'loan_interest', 'loan', 'car_income']);
// Debts the form writes in its own modes (stage 5), with the kind each belongs to.
const DEBT_KINDS = { pay: 'out', repay: 'out', refund: 'in', borrow: 'in' };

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

// What a debt record did, after its amount in the save toast (stage-5 plan §3.6).
const DEBT_TOAST = { pay: 'оплата долга', refund: 'возврат аванса', borrow: 'заём', repay: 'возврат займа' };

// SPEC §6.2: «№ 512 · Пример-Бетон −120 000» — сом without the word, other currencies
// with their symbol («№ 513 · Пример-Техника −$1 500»); a debt record says what it did:
// «№ 514 · Пример-Бетон −50 000 · оплата долга» (возврат аванса, заём, возврат займа).
export function toastText(record, refs) {
  const party = record.party_id ? refs?.partyById?.get(record.party_id) : null;
  const label = party ? partyLabel(party.name) : recordTitle(record, refs).split(' · ')[0];
  const amount = amountText(record).replaceAll(`${NBSP}сом`, '');
  const what = DEBT_TOAST[record.debt];
  return `№ ${record.number} · ${label} ${amount}${what ? ` · ${what}` : ''}`;
}

// Whether the form edits and repeats the record. true: an expense (paid or bought in
// debt) not from a car; an income «От бухгалтерии», «Возврат от поставщика», «Прочий
// приход» or a category added by the user; a move without a car; a pay, refund, borrow
// or repay not from a car (stage 5; a borrow with «Заём», the others without a service
// category). false: «Начальный остаток», «Корректировка», other service categories and
// records of cars (stage 6).
export function canEditInForm(record, refs) {
  if (!record) return false;
  const wallet = walletOf(refs, record.wallet_id);
  if (isCar(wallet)) return false;
  if (DEBT_KINDS[record.debt]) {
    if (record.kind !== DEBT_KINDS[record.debt] || record.car_id) return false;
    const code = categoryOf(refs, record)?.code;
    return !SERVICE_CODES.has(code) || (record.debt === 'borrow' && code === 'loan');
  }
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
  if (filter.loan) {
    const loan = refs?.loanById?.get(filter.loan);
    const party = loan?.party_id ? refs?.partyById?.get(loan.party_id) : null;
    parts.push(`Заём: ${party ? partyLabel(party.name) : '—'}`);
  }
  if (filter.category) parts.push(name(refs?.categoryById, filter.category));
  if (filter.line) parts.push(moneyLineLabel(filter.line, refs));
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

// Loans and «Деньги» in words (stage-5 plan §3.6) ---------------------------------------

// «3,5» of a rate in basis points per month (rate_bp 350): up to two decimals, no zeros
// at the end ('3', '2,5', '0,25').
export function formatRatePercent(rateBp) {
  if (!Number.isSafeInteger(rateBp)) return '';
  const whole = Math.trunc(rateBp / 100);
  const frac = String(Math.abs(rateBp % 100)).padStart(2, '0').replace(/0+$/, '');
  return frac ? `${whole},${frac}` : String(whole);
}

// A typed rate in % a month → rate_bp: '3' → 300, '2,5' → 250, '0,25' → 25 (comma or
// point, up to 2 decimals, more than 0, at most 1 000 %). Anything else → null.
export function parseRatePercent(text) {
  const value = parseAmount(String(text ?? '').trim());
  return value !== null && value > 0 && value <= 100000 ? value : null;
}

// The terms of a loan: «Без процентов», «3 % в месяц, по дням», «2,5 % в месяц, по
// месяцам», «Сверху 10 000 сом», «Сверху — по договорённости» (a no-break space before %).
export function termsText(loan) {
  if (!loan) return '';
  if (loan.interest === 'month') {
    const how = loan.accrual === 'months' ? 'по месяцам' : 'по дням';
    return `${formatRatePercent(loan.rate_bp)}${NBSP}% в месяц, ${how}`;
  }
  if (loan.interest === 'fixed') {
    return Number.isSafeInteger(loan.fixed_amount) ? `Сверху ${formatMoney(loan.fixed_amount, loan.currency)}` : 'Сверху — по договорённости';
  }
  return 'Без процентов';
}

// Labels of the «Деньги» lines (stage-5 plan §4.6) that are not categories.
const MONEY_LINES = Object.freeze({
  start: 'На начало',
  openings: 'Начальные остатки',
  refund: 'Возврат авансов',
  boss_in: 'Шеф дал',
  car_in: 'Деньги за машины',
  boss_out: 'Вернули шефу',
  pay: 'Оплата долгов',
  repay: 'Возврат займов (основной)',
  car_out: 'В машины',
  transfer_diff: 'Разница переводов',
  adjust: 'Корректировки',
  bought: 'Обмен: куплено',
  sold: 'Обмен: продано',
  end: 'На конец',
  spent_own: 'в т. ч. потрачено своих',
  company: 'Деньги компании',
});

// The label of a «Деньги» line key: 'in:<category id>' / 'out:<category id>' → the
// category's name ('in:none' / 'out:none' and a category not in refs → «Без категории»);
// a fixed key → its words; an unknown key → ''.
export function moneyLineLabel(key, refs) {
  const text = String(key ?? '');
  const match = /^(in|out):(.+)$/.exec(text);
  if (match) return (match[2] !== 'none' && refs?.categoryById?.get(match[2])?.name) || 'Без категории';
  return Object.hasOwn(MONEY_LINES, text) ? MONEY_LINES[text] : '';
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
  settle: 'Погашено в валюте долга',
  settle_currency: 'Валюта долга',
  interest: 'в т. ч. проценты',
  loan_id: 'Заём',
  due_date: 'Отдать до',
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

// «от Пример-Финанс, 3 % в месяц, по дням» of a loan id (history: «Заём от …»).
function loanText(refs, id) {
  const loan = id ? refs?.loanById?.get(id) : null;
  if (!loan) return EMPTY;
  const party = loan.party_id ? refs?.partyById?.get(loan.party_id) : null;
  const terms = termsText(loan);
  return `от ${party ? partyLabel(party.name) : EMPTY}, ${terms.charAt(0).toLowerCase()}${terms.slice(1)}`;
}

// The currency of settle and interest: the debt's (loan's) currency, else the record's.
const settleCurrencyOf = (record) => record?.settle_currency ?? record?.currency;

function fieldChange(field, before, after, refs, lostNames) {
  // The settle of a repay is its principal (the record card calls it so too).
  const label = field === 'settle' && (after?.debt ?? before?.debt) === 'repay' ? 'Основной долг' : FIELD_NAMES[field];
  const from = before?.[field];
  const to = after?.[field];
  let text;
  if (field === 'amount') text = moneyChange(from, to, before?.currency, after?.currency);
  else if (field === 'to_amount') text = moneyChange(from, to, before?.to_currency, after?.to_currency);
  else if (field === 'amount_kgs') text = moneyChange(from, to, 'KGS', 'KGS');
  else if (field === 'settle' || field === 'interest') text = moneyChange(from, to, settleCurrencyOf(before), settleCurrencyOf(after));
  else if (field === 'loan_id') return `${label} ${loanText(refs, from)} → ${loanText(refs, to)}`;
  else if (field === 'rate') text = `${from ? formatRate(from) : EMPTY} → ${to ? formatRate(to) : EMPTY}`;
  else if (field === 'date' || field === 'due_date') text = `${from ? formatDate(from) : EMPTY} → ${to ? formatDate(to) : EMPTY}`;
  else if (field === 'currency' || field === 'to_currency' || field === 'settle_currency') {
    text = `${from ? symbolOf(from) : EMPTY} → ${to ? symbolOf(to) : EMPTY}`;
  }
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
// So is «Погашено» of a pay or refund in the debt's own currency.
const settleEcho = (record) => record?.debt !== 'repay' && settleCurrencyOf(record) === record?.currency && record?.settle === record?.amount;

function changesText(before, after, refs, lostNames) {
  return Object.keys(FIELD_NAMES)
    .filter((field) => !same(before?.[field], after?.[field]))
    .filter((field) => field !== 'amount_kgs' || !(kgsEcho(before) && kgsEcho(after)))
    .filter((field) => field !== 'settle' || !(settleEcho(before) && settleEcho(after)))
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
