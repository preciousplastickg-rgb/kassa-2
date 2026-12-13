// Money, rates and dates. Amounts are integers in minor units (tyiyn, cents,
// kopecks, tiyn, fen), rate is an integer number of tyiyn per minor unit scaled
// by RATE_SCALE (soms per 1 unit × 10 000). No float arithmetic on money here:
// every multiplication and division goes through BigInt, rounding is half away
// from zero.

export const RATE_SCALE = 10000;
export const RATE_ONE = RATE_SCALE;

// Operation dates are calendar days in this zone (invariant 11).
export const TIME_ZONE = 'Asia/Bishkek';
// Kyrgyzstan has no daylight saving time since 2005: UTC+6 all year.
const BISHKEK_OFFSET_MS = 6 * 3600 * 1000;

const NBSP = ' ';
const MINUS = '−';

// Order is the order of currency chips and pickers. All six have two decimals.
// symbolBefore: "$10 000" (true) or "15 000 ₽" (false, with a no-break space).
// major / minor: Russian plural forms for 1, 2–4 and 5+ (amountInWords).
export const CURRENCIES = Object.freeze([
  { code: 'KGS', symbol: 'сом', symbolBefore: false, name: 'Сом', major: ['сом', 'сома', 'сомов'], minor: ['тыйын', 'тыйына', 'тыйынов'] },
  { code: 'USD', symbol: '$', symbolBefore: true, name: 'Доллар', major: ['доллар', 'доллара', 'долларов'], minor: ['цент', 'цента', 'центов'] },
  { code: 'EUR', symbol: '€', symbolBefore: true, name: 'Евро', major: ['евро', 'евро', 'евро'], minor: ['цент', 'цента', 'центов'] },
  { code: 'RUB', symbol: '₽', symbolBefore: false, name: 'Рубль', major: ['рубль', 'рубля', 'рублей'], minor: ['копейка', 'копейки', 'копеек'] },
  { code: 'KZT', symbol: '₸', symbolBefore: false, name: 'Тенге', major: ['тенге', 'тенге', 'тенге'], minor: ['тиын', 'тиына', 'тиынов'] },
  { code: 'CNY', symbol: '¥', symbolBefore: false, name: 'Юань', major: ['юань', 'юаня', 'юаней'], minor: ['фэнь', 'фэня', 'фэней'] },
].map((currency) => Object.freeze({ ...currency, major: Object.freeze(currency.major), minor: Object.freeze(currency.minor) })));

const BY_CODE = new Map(CURRENCIES.map((currency) => [currency.code, currency]));

// CURRENCIES entry for a code, or null for an unknown one.
export function currencyInfo(code) {
  return BY_CODE.get(code) ?? null;
}

function parseScaled(input, decimals) {
  if (input == null) return null;
  const compact = String(input).replace(/[\s   ]/g, '');
  const match = compact.match(/^(\d*)(?:[.,](\d*))?$/);
  if (!match) return null;
  const whole = match[1];
  const frac = match[2] ?? '';
  if (!whole && !frac) return null;
  if (frac.length > decimals) return null;
  const value = Number(whole + frac.padEnd(decimals, '0'));
  return Number.isSafeInteger(value) ? value : null;
}

// "1 234,5" -> 123450. Returns null if the text is not an amount.
export function parseAmount(input) {
  return parseScaled(input, 2);
}

// "87,45" -> 874500.
export function parseRate(input) {
  return parseScaled(input, 4);
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

// round_half_away(numerator / denominator), exact for any safe integers or BigInts (the
// one rounding of loan interest, js/loans.js). A result beyond ±2^53 would become an
// imprecise float (invariant 1): RangeError instead.
export function divideRounded(numerator, denominator) {
  const n = BigInt(numerator);
  const d = BigInt(denominator);
  const negative = n < 0n !== d < 0n;
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  const rounded = (absN * 2n + absD) / (absD * 2n);
  if (rounded > MAX_SAFE) throw new RangeError('Слишком большая сумма');
  return Number(negative ? -rounded : rounded);
}

// Minor units of any currency into tyiyn at the rate. Half away from zero.
// BigInt keeps precision for amount * rate above 2^53.
export function toKgs(amount, rate) {
  return divideRounded(BigInt(amount) * BigInt(rate), RATE_SCALE);
}

// Rate implied by two amounts of the same money: kgsAmount in tyiyn, the other
// side in minor units of its currency. Also gives to_rate of an exchange without
// som from amount_kgs and to_amount (SPEC §4.3).
export function rateFromAmounts(kgsAmount, otherAmount) {
  return divideRounded(BigInt(kgsAmount) * BigInt(RATE_SCALE), otherAmount);
}

const missing = (value) => value === null || value === undefined;

// The only place amount_kgs is calculated (invariant 2). A som side always wins:
// in an exchange it is the real number of soms that moved. Otherwise (any of the
// five currencies, a transfer in one currency, an exchange without som) it is
// toKgs(amount, rate). Returns null while the rate is not known yet.
export function computeAmountKgs({ currency, amount, rate, toCurrency = null, toAmount = null }) {
  if (currency === 'KGS') return amount;
  if (toCurrency === 'KGS') return toAmount;
  if (missing(rate) || missing(amount)) return null;
  return toKgs(amount, rate);
}

// rate, amount_kgs and to_rate of a record (SPEC §4.3). toCurrency is null for
// anything but a move. Values that cannot be known yet (no rate typed, an empty
// amount in an exchange) are null.
// - KGS side: rate 1 (RATE_ONE).
// - exchange with som: the foreign side's rate comes from the two amounts.
// - exchange without som (USD -> EUR): rate is the typed rate of the source
//   currency, to_rate comes from amount_kgs and to_amount.
// - transfer in one currency: to_rate = rate.
export function computeRates({ currency, amount, rate = null, toCurrency = null, toAmount = null }) {
  const exchange = !missing(toCurrency) && toCurrency !== currency;
  let ownRate = currency === 'KGS' ? RATE_ONE : rate;
  if (exchange && toCurrency === 'KGS' && currency !== 'KGS') {
    ownRate = amount > 0 && !missing(toAmount) ? rateFromAmounts(toAmount, amount) : null;
  }
  const amountKgs = computeAmountKgs({ currency, amount, rate: ownRate, toCurrency, toAmount });
  let toRate = null;
  if (toCurrency === 'KGS') toRate = RATE_ONE;
  else if (!missing(toCurrency) && !exchange) toRate = ownRate ?? null;
  else if (exchange && !missing(amountKgs) && toAmount > 0) toRate = rateFromAmounts(amountKgs, toAmount);
  return { rate: ownRate ?? null, amountKgs: amountKgs ?? null, toRate };
}

// SPEC §4.1: the rate row of `currency` on `date`: the largest row.date ≤ date; among equal dates the
// largest created_at; then the later one in the array. KGS → { currency: 'KGS', date, rate: RATE_ONE, source: 'fixed' }.
// No row → null. Pure, does not assume any order of `rates`.
export function rateOn(rates, currency, date) {
  if (currency === 'KGS') return { currency: 'KGS', date, rate: RATE_ONE, source: 'fixed' };
  let best = null;
  for (const row of rates ?? []) {
    if (row.currency !== currency || !(row.date <= date)) continue;
    if (!best || row.date > best.date || (row.date === best.date && (row.created_at ?? '') >= (best.created_at ?? ''))) best = row;
  }
  return best;
}

// The rate shown as «последний»: the one on today (SPEC §4.1).
export function latestRate(rates, currency, today = todayIso()) {
  return rateOn(rates, currency, today);
}

// splitKgs(total, part, whole) = round_half_away(total × part / whole) (SPEC §4.4):
// the share of total (tyiyn) that falls on part of whole. A zero whole has no
// shares, the result is 0.
export function splitKgs(total, part, whole) {
  if (Number(whole) === 0) return 0;
  return divideRounded(BigInt(total) * BigInt(part), whole);
}

// Splits total in proportion to parts (whole = their sum). Every part but the
// last gets splitKgs, the last one gets the remainder, so the shares always add
// up to total to the tyiyn (SPEC §4.4: paying several debts with one record).
export function splitKgsParts(total, parts) {
  if (parts.length === 0) return [];
  const whole = parts.reduce((sum, part) => sum + BigInt(part), 0n);
  const shares = parts.slice(0, -1).map((part) => (whole === 0n ? 0 : divideRounded(BigInt(total) * BigInt(part), whole)));
  const given = shares.reduce((sum, share) => sum + share, 0);
  shares.push(total - given);
  return shares;
}

// комиссия_kgs = amount_kgs − splitKgs(amount_kgs, to_amount, amount) (SPEC §4.4).
// The caller decides whether a move has a commission at all (one currency, not
// from a car, no import_ref).
export function commissionKgs({ amountKgs, amount, toAmount }) {
  return amountKgs - splitKgs(amountKgs, toAmount, amount);
}

// interest_kgs = splitKgs(amount_kgs, interest, settle + interest) (SPEC §4.4).
export function interestKgs({ amountKgs, settle, interest }) {
  return splitKgs(amountKgs, interest, settle + interest);
}

function groupThousands(digits, separator = NBSP) {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

function formatMinor(minor) {
  const digits = String(Math.abs(minor)).padStart(3, '0');
  const whole = groupThousands(digits.slice(0, -2));
  const frac = digits.slice(-2);
  return frac === '00' ? whole : `${whole},${frac}`;
}

// "1 234 567,50 сом", "$10 000", "€1 500", "15 000 ₽", "250 000 ₸", "3 000 ¥".
// Whole amounts have no kopecks, no-break spaces group thousands and separate a
// trailing symbol, negatives start with U+2212. signed: true adds a plus to
// positive amounts. An unknown code is written after the number.
export function formatMoney(minor, currency, { signed = false } = {}) {
  const sign = minor < 0 ? MINUS : signed && minor > 0 ? '+' : '';
  const body = formatMinor(minor);
  const info = currencyInfo(currency);
  if (info?.symbolBefore) return `${sign}${info.symbol}${body}`;
  return `${sign}${body}${NBSP}${info?.symbol ?? currency}`;
}

// 874500 -> "87,45", 874520 -> "87,452".
export function formatRate(rate) {
  const digits = String(rate).padStart(5, '0');
  const whole = digits.slice(0, -4);
  const frac = digits.slice(-4).replace(/0{1,2}$/, '').replace(/0$/, (zero, index) => (index < 2 ? zero : ''));
  return `${whole},${frac.padEnd(2, '0')}`;
}

// Live formatting for an amount field: digits grouped, a single comma, two decimals.
export function formatTyping(raw) {
  const text = String(raw).replace(/[^\d.,]/g, '').replace(/\./g, ',');
  const commaAt = text.indexOf(',');
  const whole = (commaAt === -1 ? text : text.slice(0, commaAt)).replace(/^0+(?=\d)/, '');
  const grouped = groupThousands(whole, ' ');
  if (commaAt === -1) return grouped;
  const frac = text.slice(commaAt + 1).replace(/,/g, '').slice(0, 2);
  return `${grouped || '0'},${frac}`;
}

// Stored amount back into the text of an amount field.
export function amountToTyping(minor) {
  const digits = String(minor).padStart(3, '0');
  const frac = digits.slice(-2);
  return formatTyping(frac === '00' ? digits.slice(0, -2) : `${digits.slice(0, -2)},${frac}`);
}

const ONES = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_FEMININE = ['', 'одна', 'две', ...ONES.slice(3)];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
const SCALES = [
  { forms: ['тысяча', 'тысячи', 'тысяч'], feminine: true },
  { forms: ['миллион', 'миллиона', 'миллионов'], feminine: false },
  { forms: ['миллиард', 'миллиарда', 'миллиардов'], feminine: false },
  { forms: ['триллион', 'триллиона', 'триллионов'], feminine: false },
];

export function pluralRu(n, [one, few, many]) {
  const lastTwo = n % 100;
  const last = n % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

function tripletWords(n, feminine) {
  const words = [HUNDREDS[Math.floor(n / 100)]];
  const rest = n % 100;
  if (rest >= 10 && rest < 20) {
    words.push(TEENS[rest - 10]);
  } else {
    words.push(TENS[Math.floor(rest / 10)]);
    words.push((feminine ? ONES_FEMININE : ONES)[rest % 10]);
  }
  return words.filter(Boolean);
}

// All six major units (сом, доллар, евро, рубль, тенге, юань) are masculine.
function integerWords(n) {
  if (n === 0) return 'ноль';
  const parts = [];
  let remaining = n;
  let scale = -1;
  while (remaining > 0) {
    const triplet = remaining % 1000;
    if (triplet > 0) {
      const info = SCALES[scale];
      const words = tripletWords(triplet, info?.feminine ?? false);
      if (info) words.push(pluralRu(triplet, info.forms));
      parts.unshift(words.join(' '));
    }
    remaining = Math.floor(remaining / 1000);
    scale += 1;
  }
  return parts.join(' ');
}

// 60000000 KGS -> "Шестьсот тысяч сомов", 150 RUB -> "Один рубль 50 копеек".
// Used to catch an extra zero. Minor units stay digits, as on a receipt.
export function amountInWords(minor, currency) {
  const info = currencyInfo(currency);
  const digits = String(Math.abs(minor)).padStart(3, '0');
  const whole = Number(digits.slice(0, -2));
  const frac = Number(digits.slice(-2));
  let text = `${integerWords(whole)} ${info ? pluralRu(whole, info.major) : currency}`;
  if (frac > 0) text += info ? ` ${frac} ${pluralRu(frac, info.minor)}` : ` ${frac}`;
  if (minor < 0) text = `минус ${text}`;
  return text[0].toUpperCase() + text.slice(1);
}

let bishkekDays;

function bishkekFormatter() {
  if (bishkekDays === undefined) {
    try {
      bishkekDays = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
      bishkekDays = null; // no time zone data: fixed UTC+6 below
    }
  }
  return bishkekDays;
}

// Today's calendar day in Asia/Bishkek as "YYYY-MM-DD", whatever the device's
// time zone. `now` (a Date or a timestamp) is for tests.
export function todayIso(now = new Date()) {
  const moment = new Date(now);
  const formatter = bishkekFormatter();
  if (formatter) {
    const parts = {};
    for (const { type, value } of formatter.formatToParts(moment)) parts[type] = value;
    return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
  }
  return new Date(moment.getTime() + BISHKEK_OFFSET_MS).toISOString().slice(0, 10);
}

export function monthOf(date) {
  return date.slice(0, 7);
}

function dayNumber(date) {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / 86400000;
}

export function daysBetween(from, to) {
  return dayNumber(to) - dayNumber(from);
}

export function addDays(date, days) {
  return new Date((dayNumber(date) + days) * 86400000).toISOString().slice(0, 10);
}

export function formatDate(date) {
  const [year, month, day] = date.split('-');
  return `${day}.${month}.${year}`;
}

const MONTHS_GENITIVE = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

// "1 ноября"
export function formatDayMonth(date) {
  const [, month, day] = date.split('-').map(Number);
  return `${day} ${MONTHS_GENITIVE[month - 1]}`;
}

// "ноябрь"
export function monthName(month) {
  return MONTHS[Number(month.slice(5, 7)) - 1];
}
