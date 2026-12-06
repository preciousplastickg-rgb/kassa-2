// First launch (SPEC §6.5) and the opening-balance lines: pure rules shared by the
// opening sheet (js/ui/opening.js) and the first-launch steps (js/screens/first-run.js).
// No DOM and no database here; startApp (js/start.js) writes what buildStartPayload gives.
//
// A line is an OpeningDraft of js/ledger.js plus dateTyped (UI only):
//   { currency, amount /* signed integer, minor units */, date, dateTyped, rate /* integer|null */, rateTyped }
// In the sheet a line keeps its amount unsigned with a separate sign (+1 | -1), and null
// for an amount not typed yet.
import { DEFAULT_WALLETS } from './db.js';
import { findSimilar } from './names.js';
import { CURRENCIES, RATE_ONE, addDays, currencyInfo, daysBetween, formatDate, formatMoney, rateOn } from './money.js';

export const DRAFT_KEY = 'kassa2:start-draft';
export const GENERAL_OBJECT_NAME = 'Общее (все объекты)';
// A rate from an earlier date older than this is shown as a warning (SPEC §4.3).
export const STALE_RATE_DAYS = 31;

const CODES = CURRENCIES.map((currency) => currency.code);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const isPerson = (wallet) => wallet?.kind === 'person';

// ---- Opening lines ----

// «Шеф»: «Должны шефу» (minus, first and default) | «Шеф должен»; a person: «На руках» |
// «Потрачено своих»; money wallets have no sign (plus only).
export function signLabels(wallet) {
  if (!isPerson(wallet)) return null;
  if (wallet.boss) return { plus: 'Шеф должен', minus: 'Должны шефу', order: [-1, 1] };
  return { plus: 'На руках', minus: 'Потрачено своих', order: [1, -1] };
}

export function defaultSign(wallet) {
  return isPerson(wallet) && wallet.boss ? -1 : 1;
}

// «Сом», «Доллар, $».
export function currencyLabel(code) {
  const info = currencyInfo(code);
  if (!info) return code;
  return code === 'KGS' ? info.name : `${info.name}, ${info.symbol}`;
}

// «200 000 сом · $2 000», «Должны шефу 500 000 сом», «Потрачено своих 5 000 сом», «0 сом»,
// '' for none. Lists the lines one by one; never adds amounts of different lines (invariant 9).
export function openingSummary(wallet, lines) {
  const labels = signLabels(wallet);
  return (lines ?? [])
    .filter((line) => Number.isSafeInteger(line?.amount))
    .map((line) => {
      const money = formatMoney(Math.abs(line.amount), line.currency);
      if (!labels || line.amount === 0) return money;
      return `${line.amount < 0 ? labels.minus : labels.plus} ${money}`;
    })
    .join(' · ');
}

// The rate a non-KGS line shows: typed by hand, or rateOn over `rates` on the line's
// date (an earlier one comes with its date, stale when older than 31 days).
// → { rate: integer|null, from: date|null, stale, typed }
export function lineRateInfo(line, rates = []) {
  if (line.currency === 'KGS') return { rate: RATE_ONE, from: null, stale: false, typed: false };
  if (line.rateTyped && isPositiveInteger(line.rate)) return { rate: line.rate, from: null, stale: false, typed: true };
  const row = rateOn(rates, line.currency, line.date);
  if (!row || !isPositiveInteger(row.rate)) return { rate: null, from: null, stale: false, typed: false };
  const from = row.date === line.date ? null : row.date;
  return { rate: row.rate, from, stale: Boolean(from) && daysBetween(from, line.date) > STALE_RATE_DAYS, typed: false };
}

// «Введите курс $ на 01.03.2023» while a line with an amount has no rate, else null.
export function missingRateHint(lines, rates = []) {
  const line = (lines ?? []).find((item) => item.amount != null && lineRateInfo(item, rates).rate === null);
  return line ? `Введите курс ${symbolOf(line.currency)} на ${formatDate(line.date)}` : null;
}

function sortLines(lines) {
  return [...lines].sort((a, b) => CODES.indexOf(a.currency) - CODES.indexOf(b.currency));
}

// Lines as the sheet edits them: one per currency, the KGS line always there (unless
// KGS is excluded), currencies of `exclude` left out.
export function toSheetLines(wallet, lines, startDate, exclude = []) {
  const skip = new Set(exclude);
  const result = [];
  for (const line of lines ?? []) {
    if (!CODES.includes(line?.currency) || skip.has(line.currency) || result.some((item) => item.currency === line.currency)) continue;
    const amount = Number.isSafeInteger(line.amount) ? line.amount : null;
    result.push({
      currency: line.currency,
      amount: amount === null ? null : Math.abs(amount),
      sign: amount < 0 ? -1 : amount > 0 ? 1 : defaultSign(wallet),
      date: DATE.test(line.date ?? '') ? line.date : startDate,
      dateTyped: Boolean(line.dateTyped) && line.date !== startDate,
      rate: isPositiveInteger(line.rate) ? line.rate : null,
      rateTyped: Boolean(line.rateTyped) && isPositiveInteger(line.rate),
    });
  }
  if (!skip.has('KGS') && !result.some((line) => line.currency === 'KGS')) result.push(newSheetLine(wallet, 'KGS', startDate));
  return sortLines(result);
}

export function newSheetLine(wallet, currency, startDate) {
  return { currency, amount: null, sign: defaultSign(wallet), date: startDate, dateTyped: false, rate: null, rateTyped: false };
}

// Currencies the «+ $» chips still offer.
export function addableCurrencies(lines, exclude = []) {
  const taken = new Set([...(lines ?? []).map((line) => line.currency), ...exclude]);
  return CODES.filter((code) => !taken.has(code));
}

// The sheet's result: lines with an amount, signed; a non-KGS line always carries the
// rate it showed (or the typed one), rateTyped says which.
export function fromSheetLines(wallet, lines, rates = []) {
  return sortLines((lines ?? []).filter((line) => line.amount != null)).map((line) => {
    const sign = isPerson(wallet) ? line.sign : 1;
    const amount = line.amount === 0 ? 0 : sign * line.amount;
    if (line.currency === 'KGS') {
      return { currency: 'KGS', amount, date: line.date, dateTyped: line.dateTyped, rate: null, rateTyped: false };
    }
    const info = lineRateInfo(line, rates);
    return { currency: line.currency, amount, date: line.date, dateTyped: line.dateTyped, rate: info.rate, rateTyped: info.typed };
  });
}

// ---- The first-launch draft ----

// { v, startDate, startDateTyped, seq, wallets: Entry[], people: Entry[], objects: [{ key, name }] }
// Entry = { key, name, kind, boss, checked, preset, openings: Line[] }; preset is the
// default «checked» of a DEFAULT_WALLETS row, null for a wallet added by hand.
export function newDraft(today) {
  return {
    v: 1,
    startDate: today,
    startDateTyped: false,
    seq: DEFAULT_WALLETS.length,
    wallets: DEFAULT_WALLETS.map((wallet, index) => ({
      key: `w${index}`, name: wallet.name, kind: wallet.kind, boss: wallet.boss, checked: wallet.checked, preset: wallet.checked, openings: [],
    })),
    people: [],
    objects: [],
  };
}

export function nextKey(draft, prefix) {
  draft.seq = (Number.isSafeInteger(draft.seq) ? draft.seq : 0) + 1;
  return `${prefix}${draft.seq}`;
}

function validLine(line) {
  return line && CODES.includes(line.currency) && Number.isSafeInteger(line.amount) && DATE.test(line.date ?? '');
}

function validEntry(entry) {
  return entry && typeof entry.key === 'string' && typeof entry.name === 'string' && entry.name.trim()
    && Array.isArray(entry.openings) && entry.openings.every(validLine);
}

// The draft saved in localStorage (it survives a reload, SPEC §6.5), or null when the
// text is missing or not a draft. A start date nobody chose follows today.
export function readDraft(text, today) {
  if (!text) return null;
  let draft;
  try {
    draft = JSON.parse(text);
  } catch {
    return null;
  }
  if (!draft || draft.v !== 1 || !DATE.test(draft.startDate ?? '') || draft.startDate > today) return null;
  if (![draft.wallets, draft.people, draft.objects].every(Array.isArray)) return null;
  if (!draft.wallets.every(validEntry) || !draft.people.every(validEntry)) return null;
  if (!draft.objects.every((row) => row && typeof row.key === 'string' && typeof row.name === 'string')) return null;
  if (!draft.startDateTyped && draft.startDate !== today) return setStartDate(draft, today, { typed: false });
  return draft;
}

// Every line whose date was not changed by hand follows the new start date; its rate,
// unless typed, is looked up again for that date (lineRateInfo always looks it up).
// Changes the draft in place (rows keep their identity for the screen) and returns it.
export function setStartDate(draft, date, { typed = true } = {}) {
  draft.startDate = date;
  draft.startDateTyped = typed;
  for (const entry of [...draft.wallets, ...draft.people]) followStartDate(draft, entry);
  return draft;
}

// An entry's untyped lines on the draft's start date (also for a row put back by «Отменить»).
export function followStartDate(draft, entry) {
  entry.openings = entry.openings.map((line) => (line.dateTyped ? line : { ...line, date: draft.startDate }));
  return entry;
}

// The wallets startApp writes, in its order: checked wallets, then the people.
export function activeEntries(draft) {
  return [...draft.wallets.filter((entry) => entry.checked), ...draft.people];
}

// Rates typed anywhere in the draft (checked wallets and people only — an unchecked
// wallet writes nothing), as rows for rateOn. A later entry wins a tie, as in startApp,
// which writes the typed rates in this order.
export function draftRates(draft, { exceptKey = null } = {}) {
  const rows = [];
  for (const entry of activeEntries(draft)) {
    if (entry.key === exceptKey) continue;
    for (const line of entry.openings) {
      if (line.currency === 'KGS' || !line.rateTyped || !isPositiveInteger(line.rate)) continue;
      rows.push({ currency: line.currency, date: line.date, rate: line.rate, source: 'typed', created_at: String(rows.length).padStart(6, '0') });
    }
  }
  return rows;
}

// The first line of an active entry that has no rate (it relied on a rate typed on a
// wallet that was unchecked or removed since), or null.
export function entryMissingRate(draft, entry) {
  const rates = draftRates(draft);
  return entry.openings.find((line) => lineRateInfo(line, rates).rate === null) ?? null;
}

// «Дальше» once anything on the step differs from the defaults, «Пропустить» before.
export function stepChanged(draft, step) {
  if (step === 1) {
    return draft.startDateTyped || draft.wallets.some((entry) => entry.preset === null || entry.preset === undefined
      || entry.checked !== entry.preset || entry.openings.length > 0);
  }
  if (step === 2) return draft.people.length > 0;
  return draft.objects.length > 0;
}

// The name sheet's check over the draft: wallets and people share one scope (the
// unchecked defaults too: they may be checked later), objects among themselves and
// «Общее». So startApp never fails on a duplicate at the very end.
export function checkDraftName(draft, scope, name, { exceptKey = null } = {}) {
  const rows = scope === 'object'
    ? [{ name: GENERAL_OBJECT_NAME }, ...draft.objects]
    : [...draft.wallets, ...draft.people];
  const { same, similar } = findSimilar(rows.filter((row) => !exceptKey || row.key !== exceptKey), name);
  if (same) return { error: 'Такое имя уже есть' };
  if (similar.length) return { similar: `Похоже на: ${similar.map((row) => row.name).join(', ')}` };
  return {};
}

// What startApp gets. A non-KGS line not typed by hand gets the rate it shows now
// (rateOn over the draft's typed rates); none → { missing } and nothing to write.
export function buildStartPayload(draft, { company = '' } = {}) {
  const rates = draftRates(draft);
  let missing = null;
  const wallets = activeEntries(draft).map((entry) => ({
    name: entry.name,
    kind: entry.kind === 'person' ? 'person' : 'money',
    boss: entry.kind === 'person' && Boolean(entry.boss),
    currency: 'KGS',
    openings: entry.openings.map((line) => {
      const info = lineRateInfo(line, rates);
      if (info.rate === null && !missing) missing = { name: entry.name, currency: line.currency, date: line.date };
      return {
        currency: line.currency,
        amount: line.amount,
        date: line.date,
        rate: line.currency === 'KGS' ? null : info.rate,
        rateTyped: info.typed,
      };
    }),
  }));
  if (missing) return { payload: null, missing };
  return {
    payload: { startDate: draft.startDate, wallets, objects: draft.objects.map((row) => row.name), company },
    missing: null,
  };
}

// «Сегодня», «Вчера», «01.03.2023».
export function dateWord(date, today) {
  if (date === today) return 'Сегодня';
  if (date === addDays(today, -1)) return 'Вчера';
  return formatDate(date);
}

// «Нет курса $ на 01.03.2023».
export function noRateText(currency, date) {
  return `Нет курса ${symbolOf(currency)} на ${formatDate(date)}`;
}
