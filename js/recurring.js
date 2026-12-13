// Recurring payments (SPEC §7.7, stage-6 plan §4.1): there is no reminder table — «К оплате»,
// the months of a template and its next due date are computed here from the templates and the
// live records. Pure: no database, no DOM, nothing stored (invariant 3); imports only money.js.
//
// A template (SPEC §4.1): { id, title, day 1..31, draft: { kind, wallet_id, currency, amount, … },
// amount_fixed, start_month, end_month|null, active, skipped: [{ period, reason }], deleted_at? }.
// A month 'YYYY-MM' of a template is paid when a live record has template_id = its id and
// period = that month; skipped when template.skipped lists it. Due date = min(day, month length).
import { CURRENCIES, daysBetween, addDays, monthOf, rateOn, toKgs } from './money.js';

export const SOON_DAYS = 7;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const CURRENCY_ORDER = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const currencyRank = (code) => CURRENCY_ORDER.get(code) ?? CURRENCIES.length;
const byText = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'ru');
const STATUS_RANK = { overdue: 0, today: 1, soon: 2 };
// How far nextDue looks past today for a month that is neither paid nor skipped (10 years).
const LOOKAHEAD_MONTHS = 120;

export const isMonth = (value) => typeof value === 'string' && MONTH.test(value);

// 'YYYY-MM' n months later (n may be negative).
export function shiftMonth(month, n) {
  const [year, number] = month.split('-').map(Number);
  const index = year * 12 + (number - 1) + n;
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

function daysInMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).getUTCDate();
}

function dayOf(template) {
  const day = Number(template?.day);
  return Number.isInteger(day) ? Math.min(31, Math.max(1, day)) : 1;
}

// «Повторять каждый месяц» of a record (SPEC §6.3 «Этап 6»): a record of this month or the
// last one starts the template at its own month (it becomes that month's payment); an older
// one — a paper-archive record — would start it with every month since then overdue, so it
// gets null and the template sheet follows the day (its defaultStartMonth).
export function repeatStart(date, today) {
  const month = monthOf(date);
  return month >= shiftMonth(monthOf(today), -1) ? month : null;
}

// SPEC §7.7: the due date of `month` for a template day 1..31 — min(day, days in the month)
// (example G: day 31 in February 2027 → 2027-02-28, day 30 in February 2028 → 2028-02-29).
export function dueDate(month, day) {
  const clamped = Math.min(Math.max(1, Math.trunc(Number(day)) || 1), daysInMonth(month));
  return `${month}-${String(clamped).padStart(2, '0')}`;
}

// The paid months of every template: live records with template_id and a valid period, one
// pass. Two payments of one month (a «template-paid» warning was accepted): the one with the
// lower number counts. → Map template_id → Map period → record
export function paidPeriods(records) {
  const result = new Map();
  for (const record of records ?? []) {
    if (record.deleted_at || !record.template_id || !isMonth(record.period)) continue;
    let months = result.get(record.template_id);
    if (!months) result.set(record.template_id, (months = new Map()));
    const found = months.get(record.period);
    if (!found || (record.number ?? 0) < (found.number ?? 0)) months.set(record.period, record);
  }
  return result;
}

const isLiveTemplate = (template) => Boolean(template) && !template.deleted_at;
const isActive = (template) => isLiveTemplate(template) && template.active !== false;
const startOf = (template, today) => (isMonth(template.start_month) ? template.start_month : monthOf(today));
const endOf = (template) => (isMonth(template.end_month) ? template.end_month : null);

function skippedOf(template) {
  const map = new Map();
  for (const item of Array.isArray(template.skipped) ? template.skipped : []) {
    if (item && isMonth(item.period)) map.set(item.period, String(item.reason ?? ''));
  }
  return map;
}

// The amount of a template's draft; null or 0 (approximate without a sum, an imported one
// without a sum) → null.
function amountOf(template) {
  const amount = template?.draft?.amount;
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

const currencyOf = (template) => template?.draft?.currency ?? 'KGS';

// Whether a template's payment takes money out — what the heads «К оплате ≈ N» and «≈ N в месяц» add
// up (SPEC §7.7 «Подробно», принято по умолчанию, этап 6): an expense, or a move to a person («Выдать»,
// «Вернули шефу»); never an income nor a transfer between the company's own money wallets. Without
// walletById (or an unknown wallet) a move counts.
function paysOut(template, walletById) {
  const draft = template?.draft;
  if (draft?.kind === 'in') return false;
  if (draft?.kind !== 'move' || !walletById) return true;
  const to = walletById.get(draft.to_wallet_id);
  return !to || to.kind === 'person';
}

// State of an unpaid, unskipped month by its due date.
function dueState(due, today) {
  if (due < today) return 'overdue';
  if (due === today) return 'today';
  return due <= addDays(today, SOON_DAYS) ? 'soon' : 'later';
}

// SPEC §7.7 «К оплате» on `today`. For each live, active template, the months from start_month to
// min(end_month, month(today + 7)) that are neither paid nor skipped and whose due date ≤ today + 7
// (unpaid past months accumulate, each its own item). paid: paidPeriods(records), computed when null.
// Order: overdue by due date, then today, then soon by due date; then title (ru), then template id.
// → DueItem[] { template_id, period, due_date, status: 'overdue' | 'today' | 'soon', amount (null:
//   no sum), amount_fixed, currency, title, days: due_date − today (negative when overdue) }
export function dueList(templates, records, today, { paid = null } = {}) {
  const paidMap = paid ?? paidPeriods(records);
  const horizon = addDays(today, SOON_DAYS);
  const lastMonth = monthOf(horizon);
  const items = [];
  for (const template of templates ?? []) {
    if (!isActive(template)) continue;
    const end = endOf(template);
    const stop = end !== null && end < lastMonth ? end : lastMonth;
    const day = dayOf(template);
    const paidMonths = paidMap.get(template.id);
    const skipped = skippedOf(template);
    const amount = amountOf(template);
    for (let month = startOf(template, today); month <= stop; month = shiftMonth(month, 1)) {
      if (paidMonths?.has(month) || skipped.has(month)) continue;
      const due = dueDate(month, day);
      if (due > horizon) continue;
      items.push({
        template_id: template.id,
        period: month,
        due_date: due,
        status: due < today ? 'overdue' : due === today ? 'today' : 'soon',
        amount,
        amount_fixed: template.amount_fixed !== false,
        currency: currencyOf(template),
        title: template.title ?? '',
        days: daysBetween(today, due),
      });
    }
  }
  items.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]
    || (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0)
    || byText(a.title, b.title)
    || byText(a.template_id, b.template_id)
    || (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));
  return items;
}

// The months of one template for its card (plan §5.5), newest first: start_month … max(month(today
// + 7), month(today) + 1, the last paid month, start_month), not past end_month; a paid month outside
// that range is listed too (a payment is never hidden). state: 'paid' (record_id, number), 'skipped' (reason),
// else by the due date: 'overdue' | 'today' | 'soon' (≤ today + 7) | 'later'. The month after
// today's is always there (skip or pay ahead). Pause and delete do not change the months.
// → [{ period, due_date, state, record_id?, number?, reason? }]
export function templateMonths(template, records, today, { paid = null } = {}) {
  if (!template) return [];
  const paidMonths = (paid ?? paidPeriods(records)).get(template.id) ?? new Map();
  const skipped = skippedOf(template);
  const day = dayOf(template);
  const start = startOf(template, today);
  const end = endOf(template);
  let last = monthOf(addDays(today, SOON_DAYS));
  const next = shiftMonth(monthOf(today), 1);
  if (next > last) last = next;
  for (const period of paidMonths.keys()) if (period > last) last = period;
  if (start > last) last = start; // a template that starts later: its first month is listed
  if (end !== null && end < last) last = end;
  const periods = new Set();
  for (let month = start; month <= last; month = shiftMonth(month, 1)) periods.add(month);
  for (const period of paidMonths.keys()) periods.add(period);
  const months = [];
  for (const period of [...periods].sort().reverse()) {
    const due = dueDate(period, day);
    const record = paidMonths.get(period);
    if (record) months.push({ period, due_date: due, state: 'paid', record_id: record.id, number: record.number ?? null });
    else if (skipped.has(period)) months.push({ period, due_date: due, state: 'skipped', reason: skipped.get(period) });
    else months.push({ period, due_date: due, state: dueState(due, today) });
  }
  return months;
}

// The next month of a template to pay: the oldest month from start_month on that is neither paid
// nor skipped (an overdue one first), looking up to end_month (or 10 years past today). count: how
// many of its months are in «К оплате» now (overdue, today or soon) — «просрочено с 06.12 (2 месяца)».
// null when every month up to end_month is paid or skipped. Pause and delete do not change it.
// → { period, due_date, state: 'overdue' | 'today' | 'soon' | 'later', count } | null
export function nextDue(template, records, today, { paid = null } = {}) {
  if (!template) return null;
  const paidMonths = (paid ?? paidPeriods(records)).get(template.id);
  const skipped = skippedOf(template);
  const day = dayOf(template);
  const end = endOf(template);
  const horizon = addDays(today, SOON_DAYS);
  const limit = shiftMonth(monthOf(today), LOOKAHEAD_MONTHS);
  const stop = end !== null && end < limit ? end : limit;
  let found = null;
  let count = 0;
  for (let month = startOf(template, today); month <= stop; month = shiftMonth(month, 1)) {
    if (paidMonths?.has(month) || skipped.has(month)) continue;
    const due = dueDate(month, day);
    if (!found) found = { period: month, due_date: due, state: dueState(due, today) };
    if (due > horizon) break;
    count += 1;
  }
  return found ? { ...found, count } : null;
}

// Σ ≈ сом of amounts by currency at the rate on `today` (rateOn over rates; KGS 1).
function kgsTotal(entries, rates, today) {
  let kgs = 0;
  const missing = [];
  for (const { currency, amount } of entries) {
    const rate = rateOn(rates ?? [], currency, today)?.rate ?? null;
    if (rate === null) {
      if (!missing.includes(currency)) missing.push(currency);
    } else {
      kgs += toKgs(amount, rate);
    }
  }
  missing.sort((a, b) => currencyRank(a) - currencyRank(b));
  return { kgs, missing };
}

// «≈ 62 500 сом в месяц» of «Регулярные»: the live, active templates with a sum that pay out (paysOut;
// walletById: refs.walletById) and have not ended before today's month, each in сом by the last rate on
// today (a currency without a rate → missing). approx: an approximate template or a currency other than
// сом is in the sum. → { kgs, missing: [currency], approx: boolean, count }
export function monthlyTotal(templates, { rates = [], today, walletById = null } = {}) {
  const entries = [];
  let approx = false;
  const month = today ? monthOf(today) : null;
  for (const template of templates ?? []) {
    if (!isActive(template) || !paysOut(template, walletById)) continue;
    if (month && endOf(template) !== null && endOf(template) < month) continue;
    const amount = amountOf(template);
    if (amount === null) continue;
    const currency = currencyOf(template);
    entries.push({ currency, amount });
    if (template.amount_fixed === false || currency !== 'KGS') approx = true;
  }
  return { ...kgsTotal(entries, rates, today), approx, count: entries.length };
}

// The head of the home block «К оплате · ≈ N сом»: Σ of the items' amounts (an approximate one by
// its template amount; an item without a sum is skipped; with `templates` an item whose template
// does not pay out — paysOut with walletById — is skipped too) in сом by the last rate on today.
// count: all items; overdue / today: items with that status (the folded line «просрочено: N» /
// «сегодня: N»). → { kgs, missing: [currency], count, overdue, today }
export function dueTotal(items, { rates = [], today, templates = null, walletById = null } = {}) {
  const list = items ?? [];
  const byId = templates ? new Map(templates.map((template) => [template.id, template])) : null;
  const counted = (item) => !byId || !byId.has(item.template_id) || paysOut(byId.get(item.template_id), walletById);
  const entries = list.filter((item) => item.amount !== null && item.amount !== undefined && counted(item))
    .map((item) => ({ currency: item.currency, amount: item.amount }));
  return {
    ...kgsTotal(entries, rates, today),
    count: list.length,
    overdue: list.filter((item) => item.status === 'overdue').length,
    today: list.filter((item) => item.status === 'today').length,
  };
}
