// Objects tab, object card and the home block «Деньги» (SPEC §6.1, §6.4; stage-3 plan
// 2.7, 2.8, 4.12). Pure: everything comes from a store view { rows, allocation, refs,
// balances } (js/store.js getView). Sums of records only through pivot over flatten rows
// (invariant 9); balances, company money and «ещё должны» only through debts.js
// (invariant 3). Amounts are integers: сом in tyiyn (cost_kgs), other currencies in
// their minor units.
import { companyMoney, owedByObject } from './debts.js';
import { CURRENCIES, currencyInfo, formatMoney, formatRate } from './money.js';
import { shortName } from './names.js';
import { periodRange, pivot } from './pivot.js';

export const NONE = 'none';
export const NO_PARTY = 'Не указано, кому';
export const NO_PURPOSE = 'Без „за что“';

const COST = 'cost_kgs';
const NBSP = '\u00a0'; // the one formatMoney puts before «сом»
const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'ru');
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || byName(a, b);
const byCost = (a, b) => b.cost_kgs - a.cost_kgs || byName(a, b);

// The category «Офис» (code office), or null.
export function officeCategory(refs) {
  return refs?.categoryByCode?.out?.get('office') ?? null;
}

// «Общее (все объекты)» is «Общее» in lists and titles; other objects keep their name.
export function objectName(object) {
  if (!object) return '';
  return object.is_general ? shortName(object.name) : object.name;
}

// The FilterSpec (pivot.js matchRow) of an object's numbers: 'office' is the category
// «Офис». The screens open /records with exactly this filter, so the list adds up to the
// number that was tapped.
export function scopeFilter(refs, objectId) {
  if (objectId === 'office') {
    const office = officeCategory(refs);
    return office ? { category: office.id } : null;
  }
  return refs?.objectById?.get(objectId) ? { object: objectId } : null;
}

// /records?… of a FilterSpec: object, party, category, purpose (or nopurpose=1), debt=1,
// always over all time, with the tab of the stack.
export function recordsQuery(filter, tab) {
  const params = new URLSearchParams();
  if (filter.object) params.set('object', filter.object);
  if (filter.category) params.set('category', filter.category);
  if (filter.party) params.set('party', filter.party);
  if (filter.purpose) params.set('purpose', filter.purpose);
  if (filter.noPurpose) params.set('nopurpose', '1');
  if (filter.debt) params.set('debt', '1');
  params.set('period', 'all');
  if (tab) params.set('tab', tab);
  return params.toString();
}

const totalOf = (rows, filter) => pivot(rows, { filter, measure: COST }).total;

// The objects tab for a month ('YYYY-MM'): active objects («Общее» first, then by the
// month's costs, then by name), the row «Офис», finished objects (by name). Each:
// { id, name, general, month_kgs, all_kgs /* all time */, credit_kgs /* bought in debt, all time */ }.
export function objectsTab(view, month, today) {
  const { rows, refs } = view;
  const { from, to } = periodRange(month, today);
  const inMonth = pivot(rows, { rows: 'object', filter: { from, to }, measure: COST }).byRow;
  const allTime = pivot(rows, { rows: 'object', measure: COST }).byRow;
  const credit = pivot(rows, { rows: 'object', filter: { debt: true }, measure: COST }).byRow;
  const entry = (object) => ({
    id: object.id,
    name: objectName(object),
    general: Boolean(object.is_general),
    month_kgs: inMonth.get(object.id)?.total ?? 0,
    all_kgs: allTime.get(object.id)?.total ?? 0,
    credit_kgs: credit.get(object.id)?.total ?? 0,
  });
  const active = refs.objects.filter((object) => object.status !== 'done').map(entry)
    .sort((a, b) => Number(b.general) - Number(a.general) || b.month_kgs - a.month_kgs || byName(a, b));
  const done = refs.objects.filter((object) => object.status === 'done').map(entry).sort(byName);

  let office = null;
  const category = officeCategory(refs);
  if (category) {
    const base = { category: category.id };
    office = {
      category_id: category.id,
      month_kgs: totalOf(rows, { ...base, from, to }),
      all_kgs: totalOf(rows, base),
      credit_kgs: totalOf(rows, { ...base, debt: true }),
    };
  }
  return { active, office, done };
}

// SPEC §6.1 block 6 «Объекты · декабрь» (stage-6 plan §4.5): the n objects (any status, «Общее»
// too; «Офис» is a category, not an object) with the largest costs of `month` ('YYYY-MM', up to
// today), cost > 0 only, by cost desc, then name. more: how many other objects had costs that
// month. Costs by pivot over view.rows (the objectsTab rule), never summed by hand.
// → { month, rows: [{ id, name, month_kgs }], more }
export function homeObjects(view, month, today, n = 3) {
  const { rows, refs } = view;
  const { from, to } = periodRange(month, today);
  const list = [];
  for (const [id, cell] of pivot(rows, { rows: 'object', filter: { from, to }, measure: COST }).byRow) {
    const object = id === null ? null : refs.objectById.get(id);
    if (!object || !(cell.total > 0)) continue;
    list.push({ id, name: objectName(object), month_kgs: cell.total });
  }
  list.sort((a, b) => b.month_kgs - a.month_kgs || byName(a, b) || String(a.id).localeCompare(String(b.id)));
  return { month, rows: list.slice(0, n), more: Math.max(0, list.length - n) };
}

// «За что» under a FilterSpec: named ones by cost (non-zero), then «Без „за что“» (the
// noPurpose filter, the same one its link opens). → [{ id | 'none', name, category, cost_kgs }]
function purposesUnder(rows, refs, base) {
  const list = [];
  for (const [id, cell] of pivot(rows, { rows: 'purpose', filter: base, measure: COST }).byRow) {
    if (id === null || cell.total === 0) continue;
    const purpose = refs.purposeById.get(id);
    const category = purpose ? refs.categoryById.get(purpose.category_id) : null;
    list.push({ id, name: purpose?.name ?? '—', category: category ? category.short || category.name : null, cost_kgs: cell.total });
  }
  list.sort(byCost);
  const none = totalOf(rows, { ...base, noPurpose: true });
  if (none !== 0) list.push({ id: NONE, name: NO_PURPOSE, category: null, cost_kgs: none });
  return list;
}

const NO_OWED = () => ({ byCurrency: new Map(), kgs: 0, missing: [] });

// The card of an object (all time) or of «Офис» (objectId 'office'):
// { object | category, name, cost_kgs, credit_kgs, owed: { byCurrency, kgs, missing } | null,
//   parties: [{ id | 'none', name, cost_kgs }] (objects), purposes: [...] (office) } — null for an unknown id.
export function objectCard(view, objectId, today) {
  const { rows, refs } = view;
  const base = scopeFilter(refs, objectId);
  if (!base) return null;
  const cost_kgs = totalOf(rows, base);
  const credit_kgs = totalOf(rows, { ...base, debt: true });
  if (objectId === 'office') {
    return {
      category: officeCategory(refs), name: 'Офис', cost_kgs, credit_kgs, owed: null, parties: [], purposes: purposesUnder(rows, refs, base),
    };
  }
  const object = refs.objectById.get(objectId);
  const allocation = view.allocation ?? { open: [] };
  const owed = owedByObject(allocation, refs, today).get(objectId) ?? NO_OWED();
  const parties = [];
  for (const [id, cell] of pivot(rows, { rows: 'party', filter: base, measure: COST }).byRow) {
    if (cell.total === 0) continue;
    parties.push(id === null
      ? { id: NONE, name: NO_PARTY, cost_kgs: cell.total }
      : { id, name: refs.partyById.get(id)?.name ?? '—', cost_kgs: cell.total });
  }
  parties.sort((a, b) => Number(a.id === NONE) - Number(b.id === NONE) || byCost(a, b));
  return { object, name: objectName(object), cost_kgs, credit_kgs, owed, parties, purposes: [] };
}

// «За что» of one «кто» (an id or 'none') on an object (or 'office'), by cost.
// → [{ id | 'none', name, category, cost_kgs }]; [] for an unknown object.
export function objectPurposes(view, objectId, partyId) {
  const base = scopeFilter(view.refs, objectId);
  if (!base) return [];
  return purposesUnder(view.rows, view.refs, partyId ? { ...base, party: partyId } : base);
}

// The FilterSpec of one party (or 'none') on an object: the party screen's «Затраты».
export function partyFilter(refs, objectId, partyId) {
  const base = scopeFilter(refs, objectId);
  return base ? { ...base, party: partyId } : null;
}

// Costs (cost_kgs) of the rows matching a FilterSpec — the number of a /records link.
export function costOf(view, filter) {
  return totalOf(view.rows, filter);
}

// Texts ---------------------------------------------------------------------------------

// «3 400 000» — сом without the word (sub lines next to a figure that has it).
export function bareSom(kgs) {
  return formatMoney(kgs, 'KGS').replace(`${NBSP}сом`, '');
}

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const missingText = (missing) => `${missing.map(symbolOf).join(', ')} без курса`;

// «Ещё должны»: «50 000 сом»; with other currencies «50 000 сом · $1 000 ≈ 137 500 сом»;
// a currency without a rate is named («+ ¥ без курса»).
export function owedText(owed) {
  const parts = [...owed.byCurrency].filter(([, left]) => left !== 0).map(([currency, left]) => formatMoney(left, currency));
  const foreign = [...owed.byCurrency.keys()].some((currency) => currency !== 'KGS');
  if (!foreign) return parts.join(' · ');
  const counted = [...owed.byCurrency.keys()].some((currency) => !owed.missing.includes(currency));
  let text = parts.join(' · ');
  if (counted) text += ` ≈ ${formatMoney(owed.kgs, 'KGS')}`;
  if (owed.missing.length) text += ` + ${missingText(owed.missing)}`;
  return text;
}

export function hasOwed(owed) {
  return Boolean(owed) && [...owed.byCurrency.values()].some((left) => left > 0);
}

// Home «Деньги» ------------------------------------------------------------------------

function amountsOf(balances, walletId) {
  const amounts = [];
  for (const { code } of CURRENCIES) {
    const amount = balances.get(`${walletId}|${code}`) ?? 0;
    if (amount !== 0) amounts.push({ currency: code, amount });
  }
  return amounts;
}

// SPEC §6.1 «Деньги» (§8 D11): money wallets by position (an archived one only with a
// non-zero balance), people without «Шеф» with any non-zero balance («На руках»), and the
// company money of debts.companyMoney for the head and «Из чего сложилось».
// → { total: { total_kgs, lines, missing, approx }, wallets: [{ id, name, archived, amounts }],
//     people: [{ id, name, archived, amounts }] }   amounts: [{ currency, amount }] (CURRENCIES order)
export function moneyBlock(view, today) {
  const { refs, balances } = view;
  const money = companyMoney(balances, refs, today);
  const total = {
    total_kgs: money.total_kgs,
    lines: money.lines,
    missing: money.missing,
    approx: money.lines.some((line) => line.currency !== 'KGS' && line.kgs !== null),
  };
  const wallets = refs.wallets.filter((wallet) => wallet.kind === 'money').sort(byPosition)
    .map((wallet) => ({ id: wallet.id, name: wallet.name, archived: Boolean(wallet.archived), amounts: amountsOf(balances, wallet.id) }))
    .filter((wallet) => !wallet.archived || wallet.amounts.length > 0);
  const people = refs.wallets.filter((wallet) => wallet.kind === 'person' && !wallet.boss).sort(byPosition)
    .map((wallet) => ({ id: wallet.id, name: wallet.name, archived: Boolean(wallet.archived), amounts: amountsOf(balances, wallet.id) }))
    .filter((person) => person.amounts.length > 0);
  return { total, wallets, people };
}

// «≈ 524 500 сом» (≈ only when another currency is in it); «≈ 437 000 сом + ¥ без курса».
export function moneyTotalText(total) {
  let text = `${total.approx ? '≈ ' : ''}${formatMoney(total.total_kgs, 'KGS')}`;
  if (total.missing.length) text += ` + ${missingText(total.missing)}`;
  return text;
}

// A wallet's line: «237 000 сом · $1 000»; nothing → «0 сом».
export function walletAmountsText(amounts) {
  if (!amounts.length) return formatMoney(0, 'KGS');
  return amounts.map(({ currency, amount }) => formatMoney(amount, currency)).join(' · ');
}

// A person's parts: a plus as is, a minus «потрачено своих 5 000 сом» (not counted).
export function personParts(amounts) {
  return amounts.map(({ currency, amount }) => (amount > 0
    ? { spent: false, text: formatMoney(amount, currency) }
    : { spent: true, text: `потрачено своих ${formatMoney(-amount, currency)}` }));
}

// A line of «Из чего сложилось»: «Наличные · 237 000 сом», «Наличные · $1 000 × 87,50 =
// 87 500 сом», «Карта · 3 000 ¥ — нет курса».
export function breakdownText(line, refs) {
  const name = refs.walletById.get(line.wallet_id)?.name ?? '—';
  const amount = formatMoney(line.amount, line.currency);
  if (line.currency === 'KGS') return `${name} · ${amount}`;
  if (line.kgs === null) return `${name} · ${amount} — нет курса`;
  return `${name} · ${amount} × ${formatRate(line.rate)} = ${formatMoney(line.kgs, 'KGS')}`;
}
