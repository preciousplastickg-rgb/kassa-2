// «Excel для бухгалтера» (SPEC §9.2, stage 3): sheets «Записи», «Объекты», «Остатки»,
// «Как раньше». Sums of records come from pivot over flatten (invariant 9), balances
// from debts.js. buildWorkbook and workbookBytes are pure given the SheetJS object
// (node tests load vendor/xlsx.full.min.js in a vm); exportExcel reads the store.
import { getSettings, nowIso } from './db.js';
import { openingCategoryIds, owedByObject, sumFlows, splitKey, walletFlows } from './debts.js';
import { CURRENCIES, currencyInfo, formatDate, monthOf, todayIso } from './money.js';
import { isPeriod, matchRow, periodFile, periodRange, pivot } from './pivot.js';
import { getView } from './store.js';

export const SHEETS = ['Записи', 'Объекты', 'Остатки', 'Как раньше'];
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const TITLES = {
  'Записи': 'Записи',
  'Объекты': 'Затраты по объектам',
  'Остатки': 'Остатки кошельков',
  'Как раньше': 'Приход и расход (как раньше)',
};

let loading = null;

// Browser: vendor/xlsx.full.min.js once (precached, works offline) → window.XLSX.
export function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  loading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'vendor/xlsx.full.min.js';
    script.onload = () => resolve(window.XLSX);
    script.onerror = () => {
      loading = null;
      script.remove();
      reject(new Error('Не удалось загрузить модуль Excel'));
    };
    document.head.append(script);
  });
  return loading;
}

export function excelFileName(period) {
  return `kassa2-${periodFile(period)}.xlsx`;
}

// Cells ---------------------------------------------------------------------------------

const MONEY = '#,##0.00';
const DATE = 'dd.mm.yyyy';
const RATE = '0.0000';
const QTY = '#,##0.###';
const BISHKEK_OFFSET_MS = 6 * 3600 * 1000; // UTC+6 all year (money.js)

const money = (minor) => ({ t: 'n', v: minor / 100, z: MONEY });
const moneyIf = (minor) => (minor ? money(minor) : null);
const rateCell = (rate) => ({ t: 'n', v: rate / 10000, z: RATE });
// A whole quantity with '#,##0.###' would show a trailing separator («1 000,»).
const qtyCell = (qty) => ({ t: 'n', v: qty / 1000, z: qty % 1000 === 0 ? '#,##0' : QTY });

// Excel keeps a date as a day count from 1899-12-30 (1.7.0 excelDate): no time zone shift.
export function excelDate(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return { t: 'n', v: (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000, z: DATE };
}

// Text as typed; one that Excel or «Числа» could take for a formula gets an apostrophe.
export function textCell(value) {
  const text = String(value ?? '');
  if (!text) return null;
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

function bishkek(iso) {
  const moment = new Date(Date.parse(iso) + BISHKEK_OFFSET_MS).toISOString();
  return { date: moment.slice(0, 10), time: moment.slice(11, 16) };
}

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const CURRENCY_ORDER = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const currencyOrder = (code) => CURRENCY_ORDER.get(code) ?? CURRENCIES.length;

function sheet(XLSX, { head, row6 = [], columns, data, widths }) {
  // Dense: three times faster to build at 50 000 rows (SheetJS 0.20).
  const ws = XLSX.utils.aoa_to_sheet([...head, row6, columns, ...data], { dense: true });
  const lastRow = 7 + data.length;
  ws['!autofilter'] = { ref: `A7:${XLSX.utils.encode_col(columns.length - 1)}${lastRow}` };
  ws['!cols'] = columns.map((_, index) => ({ wch: widths[index] ?? 14 }));
  return ws;
}

// Names ---------------------------------------------------------------------------------

function namer(refs) {
  const name = (map, id) => (id ? map.get(id)?.name ?? '' : '');
  return {
    party: (id) => name(refs.partyById, id),
    wallet: (id) => name(refs.walletById, id),
    object: (id) => name(refs.objectById, id),
    category: (id) => name(refs.categoryById, id),
    purpose: (id) => name(refs.purposeById, id),
    tags: (ids) => (ids ?? []).map((id) => refs.tagById.get(id)?.name).filter(Boolean).join(', '),
    unit: (id) => (id ? refs.purposeById.get(id)?.unit ?? '' : ''),
  };
}

const byDateNumber = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
  || (a.number ?? 0) - (b.number ?? 0) || (a.part?.index ?? 0) - (b.part?.index ?? 0);

// «Записи» ------------------------------------------------------------------------------

const RECORD_COLUMNS = [
  'Дата', 'Вид', 'Кому / от кого', 'Сколько', 'Валюта', 'В сомах', 'За что', 'Объект', 'Категория', 'Кошелёк', 'Метки', 'Заметка', '№',
  'Приход, сом', 'Расход, сом', 'Затраты, сом', 'Оплачено, сом', 'Без движения денег', 'Курс', 'Зачислено', 'Валюта зачисления',
  'в т. ч. проценты', 'Машина', 'Кол-во', 'Ед.', 'Изменено',
];
const RECORD_WIDTHS = [11, 13, 28, 14, 8, 15, 24, 18, 22, 16, 18, 28, 7, 15, 15, 15, 15, 15, 9, 14, 10, 14, 16, 9, 6, 11];
// Columns with SUBTOTAL in row 6: F and N–R.
const RECORD_TOTALS = [[5, 'amount_kgs'], [13, 'in_kgs'], [14, 'out_kgs'], [15, 'cost_kgs'], [16, 'paid_kgs'], [17, 'nomove_kgs']];

// «Курс» is the rate of the record's foreign side: its own rate, or for a purchase of
// currency with сом the rate of what arrived (to_rate), as the record card shows it.
function rateOf(row, record) {
  if (row.currency !== 'KGS') return Number.isSafeInteger(record.rate) ? rateCell(record.rate) : null;
  const bought = row.kind_key === 'move' && record.to_currency && record.to_currency !== 'KGS';
  return bought && Number.isSafeInteger(record.to_rate) ? rateCell(record.to_rate) : null;
}

function recordsSheet(XLSX, ctx) {
  const { rows, refs, head } = ctx;
  const names = namer(refs);
  const data = rows.map((row) => {
    const record = row.record;
    const who = row.kind_key === 'move' ? names.wallet(row.to_wallet_id) : names.party(row.party_id);
    const changed = record.updated_at && record.created_at && record.updated_at !== record.created_at;
    return [
      excelDate(row.date),
      row.kind_label,
      textCell(who),
      money(row.amount),
      row.currency,
      money(row.amount_kgs),
      textCell(names.purpose(row.purpose_id)),
      textCell(names.object(row.object_id)),
      textCell(names.category(row.category_id)),
      textCell(names.wallet(row.wallet_id)),
      textCell(names.tags(row.tag_ids)),
      textCell(record.note),
      row.number,
      moneyIf(row.in_kgs),
      moneyIf(row.out_kgs),
      moneyIf(row.cost_kgs),
      moneyIf(row.paid_kgs),
      moneyIf(row.nomove_kgs),
      rateOf(row, record),
      row.kind_key === 'move' && Number.isSafeInteger(record.to_amount) ? money(record.to_amount) : null,
      row.kind_key === 'move' ? record.to_currency ?? null : null,
      moneyIf(row.interest_kgs),
      textCell(names.wallet(row.car_id)),
      Number.isSafeInteger(record.qty) ? qtyCell(record.qty) : null,
      textCell(names.unit(row.purpose_id)),
      changed ? excelDate(bishkek(record.updated_at).date) : null,
    ];
  });
  const row6 = [];
  for (const [column, measure] of RECORD_TOTALS) {
    const letter = XLSX.utils.encode_col(column);
    const total = pivot(rows, { measure }).total;
    row6[column] = data.length
      ? { t: 'n', f: `SUBTOTAL(9,${letter}8:${letter}${7 + data.length})`, v: total / 100, z: MONEY }
      : { t: 'n', v: 0, z: MONEY };
  }
  return sheet(XLSX, { head: head('Записи'), row6, columns: RECORD_COLUMNS, data, widths: RECORD_WIDTHS });
}

// «Объекты» -----------------------------------------------------------------------------

function objectsSheet(XLSX, ctx) {
  const { rows, refs, head, allocation, allRows, ownedFilter, today } = ctx;
  const office = refs.categoryByCode.out.get('office') ?? null;
  // The rows do not overlap: an object, «Офис» (no object, category office), «Без объекта».
  const place = (row) => row.object_id ?? (office && row.category_id === office.id ? 'office' : 'none');
  const cost = pivot(rows, { rows: place, cols: 'category', measure: 'cost_kgs' });
  const credit = pivot(rows, { rows: place, measure: 'cost_kgs', filter: (row) => row.debt === 'credit' });
  const paid = pivot(rows, { rows: place, measure: 'paid_kgs' });

  // «Ещё должны» now: open items of debts whose own row passes the filter (dates aside).
  const firstRow = new Map();
  for (const row of allRows) if (!firstRow.has(row.record_id)) firstRow.set(row.record_id, row);
  const open = [];
  for (const item of allocation.open) {
    const row = firstRow.get(item.debt_id);
    if (!row || !matchRow(row, ownedFilter)) continue;
    open.push({ ...item, object_id: place(row) });
  }
  const owed = owedByObject({ open }, refs, today);

  // Category columns: every category with costs, expense categories in their order first.
  const categoryRank = (id) => {
    const category = refs.categoryById.get(id);
    if (!category) return [2, 0, ''];
    return [category.kind === 'out' ? 0 : 1, category.position ?? 0, category.name ?? ''];
  };
  const categories = [...cost.byCol.entries()].filter(([, total]) => total !== 0).map(([id]) => id).sort((a, b) => {
    const [ka, pa, na] = categoryRank(a);
    const [kb, pb, nb] = categoryRank(b);
    return ka - kb || pa - pb || na.localeCompare(nb, 'ru');
  });
  const categoryTitle = (id) => (id === null ? 'Без категории' : refs.categoryById.get(id)?.name ?? '—');

  const line = (title, key) => {
    const cell = cost.byRow.get(key);
    return [
      textCell(title),
      ...categories.map((id) => money(cell?.byCol.get(id) ?? 0)),
      money(cell?.total ?? 0),
      money(credit.byRow.get(key)?.total ?? 0),
      money(paid.byRow.get(key)?.total ?? 0),
      money(owed.get(key)?.kgs ?? 0),
    ];
  };
  const hasAny = (key) => Boolean(cost.byRow.get(key)?.total || credit.byRow.get(key)?.total || paid.byRow.get(key)?.total
    || owed.get(key)?.kgs);

  const objectIds = new Set([...cost.byRow.keys(), ...paid.byRow.keys(), ...owed.keys()]);
  const objects = [...objectIds].filter((id) => id !== 'office' && id !== 'none' && hasAny(id)).sort((a, b) => {
    const oa = refs.objectById.get(a);
    const ob = refs.objectById.get(b);
    return Number(Boolean(ob?.is_general)) - Number(Boolean(oa?.is_general)) || String(oa?.name ?? '').localeCompare(String(ob?.name ?? ''), 'ru');
  });
  const data = objects.map((id) => line(refs.objectById.get(id)?.name ?? '—', id));
  if (office) data.push(line('Офис', 'office'));
  data.push(line('Без объекта', 'none'));
  let owedTotal = 0;
  for (const entry of owed.values()) owedTotal += entry.kgs;
  data.push([
    'Итого',
    ...categories.map((id) => money(cost.byCol.get(id) ?? 0)),
    money(cost.total),
    money(credit.total),
    money(paid.total),
    money(owedTotal),
  ]);
  const columns = ['Объект', ...categories.map(categoryTitle), 'Затраты', 'в т. ч. в долг', 'Оплачено', 'Ещё должны'];
  const widths = [26, ...categories.map(() => 16), 15, 15, 15, 15];
  return sheet(XLSX, { head: head('Объекты'), columns, data, widths });
}

// «Остатки» -----------------------------------------------------------------------------

const FLOW_COLUMNS = ['Кошелёк', 'Валюта', 'На начало', 'Начальные', 'Приход', 'Расход', 'Переводы', 'На конец'];
const isEmptyFlow = (flow) => !flow.start && !flow.openings && !flow.in && !flow.out && !flow.moves && !flow.end;
const flowCells = (flow) => [money(flow.start), money(flow.openings), money(flow.in), money(flow.out), money(flow.moves), money(flow.end)];

function balancesSheet(XLSX, ctx) {
  const { records, refs, range } = ctx;
  const flows = walletFlows(records, { from: range.from, to: range.to, openingIds: openingCategoryIds(refs) });
  const groups = { money: [], people: [], boss: [] };
  for (const [key, flow] of flows) {
    if (isEmptyFlow(flow)) continue;
    const { wallet_id, currency } = splitKey(key);
    const wallet = refs.walletById.get(wallet_id);
    if (!wallet || wallet.kind === 'car') continue;
    const group = wallet.boss ? 'boss' : wallet.kind === 'person' ? 'people' : 'money';
    groups[group].push({ wallet, currency, flow });
  }
  const order = (a, b) => (a.wallet.position ?? 0) - (b.wallet.position ?? 0)
    || String(a.wallet.name).localeCompare(String(b.wallet.name), 'ru') || currencyOrder(a.currency) - currencyOrder(b.currency);
  const data = [];
  const section = (title, items) => {
    if (!items.length) return;
    data.push([title]);
    for (const item of items.sort(order)) data.push([textCell(item.wallet.name), item.currency, ...flowCells(item.flow)]);
  };
  section('Кошельки', groups.money);
  section('Люди', groups.people);
  const ours = [...groups.money, ...groups.people];
  const currencies = [...new Set(ours.map((item) => item.currency))].sort((a, b) => currencyOrder(a) - currencyOrder(b));
  if (currencies.length) {
    data.push(['Итого по валютам (кошельки и люди)']);
    for (const currency of currencies) {
      data.push(['Итого', currency, ...flowCells(sumFlows(ours.filter((item) => item.currency === currency).map((item) => item.flow)))]);
    }
  }
  section('Шеф (вне итога)', groups.boss);
  return sheet(XLSX, { head: ctx.head('Остатки', 'Фильтры к остаткам не применяются'), columns: FLOW_COLUMNS, data, widths: [26, 8, 15, 15, 15, 15, 15, 15] });
}

// «Как раньше» --------------------------------------------------------------------------

function legacySheet(XLSX, ctx) {
  const { rows, refs, head } = ctx;
  const names = namer(refs);
  const moved = rows.filter((row) => row.in_amount !== null || row.out_amount !== null);
  const occurring = new Set(['KGS', 'USD']); // сом and $ always, as in the current Excel (SPEC §9.2)
  for (const row of moved) occurring.add(row.in_amount !== null ? row.in_currency : row.out_currency);
  const currencies = [...occurring].sort((a, b) => currencyOrder(a) - currencyOrder(b));
  const data = moved.map((row) => {
    const record = row.record;
    const incoming = row.in_amount !== null;
    const move = row.kind_key === 'move';
    const from = incoming ? (move ? names.wallet(row.wallet_id) : names.party(row.party_id)) : '';
    let who = '';
    if (!incoming) {
      if (!move) who = names.party(row.party_id);
      else if (refs.walletById.get(row.to_wallet_id)?.kind === 'car' || refs.walletById.get(row.to_wallet_id)?.boss) who = names.wallet(row.to_wallet_id);
    }
    const wallet = incoming && move ? names.wallet(row.to_wallet_id) : names.wallet(row.wallet_id);
    const what = [names.purpose(row.purpose_id), record.note].filter(Boolean).join(' · ');
    return [
      excelDate(row.date),
      ...currencies.map((code) => (incoming && row.in_currency === code ? money(row.in_amount) : null)),
      textCell(from),
      textCell(wallet),
      textCell(who),
      textCell(names.object(row.object_id)),
      textCell(what),
      Number.isSafeInteger(record.qty) ? qtyCell(record.qty) : null,
      ...currencies.map((code) => (!incoming && row.out_currency === code ? money(row.out_amount) : null)),
      textCell(names.tags(row.tag_ids)),
      row.number,
    ];
  });
  const columns = [
    'Дата', ...currencies.map((code) => `Приход ${symbolOf(code)}`), 'От кого', 'Кошелёк', 'Кому', 'Объект', 'На что', 'Кол-во',
    ...currencies.map((code) => `Расход ${symbolOf(code)}`), 'Метки', '№',
  ];
  const widths = [11, ...currencies.map(() => 14), 24, 16, 24, 18, 32, 9, ...currencies.map(() => 14), 18, 7];
  return sheet(XLSX, { head: head('Как раньше'), columns, data, widths });
}

// Workbook ------------------------------------------------------------------------------

// data: { company, period, today, now /* ISO */, filter /* FilterSpec without dates, or null */, filterText,
//         records /* all, deleted too */, refs, rows /* flatten of the live records */, allocation }
export function buildWorkbook(XLSX, data) {
  const { company = '', today = todayIso(), now = nowIso(), filter = null, filterText = '', records, refs, rows, allocation } = data;
  const period = isPeriod(data.period) ? data.period : monthOf(today);
  const range = periodRange(period, today);
  const nominal = periodRange(period, null);
  const periodText = period === 'all' ? 'Всё время' : `${formatDate(nominal.from)} – ${formatDate(nominal.to)}`;
  const exported = bishkek(now);
  const baseFilter = { ...(filter ?? {}) };
  delete baseFilter.from;
  delete baseFilter.to;
  const spec = { ...baseFilter, from: range.from, to: range.to };
  const head = (name, filterLine = `Фильтры: ${filterText || 'нет'}`) => [
    [company ? `Компания: ${company}` : 'Касса 2'],
    [TITLES[name]],
    [`Период: ${periodText}`],
    [filterLine],
    [`Выгружено: ${formatDate(exported.date)} ${exported.time}`],
  ];
  const picked = rows.filter((row) => matchRow(row, spec)).sort(byDateNumber);
  const ctx = { rows: picked, allRows: rows, records, refs, allocation, head, range, today, ownedFilter: baseFilter };

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, recordsSheet(XLSX, ctx), 'Записи');
  XLSX.utils.book_append_sheet(workbook, objectsSheet(XLSX, ctx), 'Объекты');
  XLSX.utils.book_append_sheet(workbook, balancesSheet(XLSX, ctx), 'Остатки');
  XLSX.utils.book_append_sheet(workbook, legacySheet(XLSX, ctx), 'Как раньше');
  return workbook;
}

const PLAIN_VIEW = '<sheetView workbookViewId="0"/>';
const FROZEN_VIEW = '<sheetView workbookViewId="0"><pane ySplit="7" topLeftCell="A8" activePane="bottomLeft" state="frozen"/></sheetView>';

// The file: SheetJS CE does not write frozen panes, so the sheet XML gets one under
// row 7 (the column names) before the zip is written again. Compressed both times: the
// file of 50 000 records is 2.5 times smaller and written faster. → Uint8Array
export function workbookBytes(XLSX, workbook) {
  const written = XLSX.write(workbook, { type: 'array', bookType: 'xlsx', compression: true });
  const zip = XLSX.CFB.read(new Uint8Array(written), { type: 'array' });
  zip.FullPaths.forEach((path, index) => {
    if (!/xl\/worksheets\/sheet\d+\.xml$/.test(path)) return;
    const entry = zip.FileIndex[index];
    const bytes = ArrayBuffer.isView(entry.content) ? entry.content : Uint8Array.from(entry.content);
    const xml = new TextDecoder().decode(bytes);
    if (!xml.includes(PLAIN_VIEW)) throw new Error(`Excel: нет sheetView в ${path}`);
    const content = new TextEncoder().encode(xml.replace(PLAIN_VIEW, FROZEN_VIEW));
    entry.content = content;
    entry.size = content.length;
  });
  return new Uint8Array(XLSX.CFB.write(zip, { fileType: 'zip', type: 'array', compression: true }));
}

// Browser: the store view with rows → the file of the period and filter of the screen.
// filter: FilterSpec of the screen without dates (the period gives them); filterText: its
// words for the header («Север · Пример-Бетон»), '' for none. → { blob, name }
export async function exportExcel({ period, filter = null, filterText = '', today = todayIso(), now = nowIso() } = {}) {
  const [view, settings, XLSX] = await Promise.all([getView({ rows: true }), getSettings(), loadXlsx()]);
  const workbook = buildWorkbook(XLSX, {
    company: settings?.company ?? '',
    period,
    today,
    now,
    filter,
    filterText,
    records: view.records,
    refs: view.refs,
    rows: view.rows,
    allocation: view.allocation,
  });
  const bytes = workbookBytes(XLSX, workbook);
  return { blob: new Blob([bytes], { type: XLSX_MIME }), name: excelFileName(isPeriod(period) ? period : monthOf(today)) };
}
