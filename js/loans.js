// Loans: principal, interest by days and by months, the state of a loan (SPEC §4.4, §7.5,
// stage-5 plan §4.2). Pure: no database, no DOM, nothing stored (invariant 3). Imports only
// money.js. Interest is one exact fraction over BigInt with ONE rounding at the end
// (half away from zero, money.js divideRounded): never floats, never a rounding per
// segment or per loan month (D7: 9 096,72, not the per-piece 9 096,71).
//
// «Набежало на дату d» counts the days before d (d itself does not count, decision D16).
// Words (terms text, the rate in percent) are js/describe.js — this module returns numbers.
import { addDays, daysBetween, divideRounded } from './money.js';

const isLive = (record) => !record.deleted_at;
const byDate = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Days of a month are 28…31; their lcm. Interest of a segment in loan month j is
// P × rate × days / (10 000 × len_j) = P × rate × days × (LCM / len_j) / (10 000 × LCM),
// so every month (and the 30-day month of «по дням») shares one denominator.
const DAYS_LCM = 377580n; // lcm(28, 29, 30, 31)
const RATE_DEN = 10000n;
export const INTEREST_DENOMINATOR = RATE_DEN * DAYS_LCM;
const DAYS_MONTH = 30n;

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate(); // month 1…12
}

// start_date + j months (j may be negative); a day the month does not have → its last
// day (31.01 + 1 → 28.02). Always counted from start_date, never from the previous month
// start: 31.01 → 28.02, 31.03, 30.04, 31.05 (D7). → 'YYYY-MM-DD'
export function loanMonthStart(startDate, j) {
  const [year, month, day] = startDate.split('-').map(Number);
  const index = year * 12 + (month - 1) + j;
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  const d = Math.min(day, daysInMonth(y, m));
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// The loan month j with t_j ≤ date < t_{j+1}.
function loanMonthOf(startDate, date) {
  const [sy, sm] = startDate.split('-').map(Number);
  const [y, m] = date.split('-').map(Number);
  let j = (y - sy) * 12 + (m - sm);
  while (loanMonthStart(startDate, j) > date) j -= 1;
  while (loanMonthStart(startDate, j + 1) <= date) j += 1;
  return j;
}

// Principal a repay settles in the loan currency (SPEC §4.2): `settle`; an old row without
// it in its own currency: its amount less the interest; in another currency: 0 (the whole
// amount counts as interest, as debts.loanPrincipal has always counted it).
export function principalOf(record) {
  if (Number.isSafeInteger(record.settle)) return record.settle;
  const currency = record.settle_currency ?? record.currency;
  return currency === record.currency ? (record.amount ?? 0) - (record.interest ?? 0) : 0;
}

const isLoanRecord = (record) => isLive(record) && Boolean(record.loan_id) && (record.debt === 'borrow' || record.debt === 'repay');

function eventOf(record) {
  return {
    date: record.date,
    number: record.number ?? 0,
    delta: record.debt === 'borrow' ? (record.amount ?? 0) : -principalOf(record),
  };
}

const byEvent = (a, b) => byDate(a.date, b.date) || a.number - b.number;

// Live borrows (+amount) and repays (−principal) of one loan, sorted by (date, number).
// → [{ date, number, delta }]
export function principalEvents(records, loanId) {
  const events = [];
  for (const record of records) if (isLoanRecord(record) && record.loan_id === loanId) events.push(eventOf(record));
  return events.sort(byEvent);
}

const ZERO = Object.freeze({ minor: 0, num: 0n, den: 1n });

// SPEC §4.4 набежало(loan, until): only interest 'month'. Segments [s, e) between the
// dates of the events (sorted as principalEvents gives them), the last one ends at `until`;
// the principal of a segment is the sum of the events dated ≤ s, max(0, P) (no interest on
// an overpayment). Segments start at the first event: before it the principal is 0.
// days:   Σ P × rate_bp × days / (10 000 × 30)
// months: per loan month j, [t_j, t_{j+1}): Σ P × rate_bp × daysIn_j / (10 000 × len_j)
// Exact: num over den = 10 000 × 377 580, minor = divideRounded(num, den) — the only
// rounding. A period's interest is accrued(to + 1) − accrued(from) of two such values,
// so consecutive periods add up to the whole exactly. → { minor, num, den }
export function accruedInterest(loan, events, until) {
  if (!loan || loan.interest !== 'month' || !until) return { ...ZERO };
  const rate = BigInt(Number.isSafeInteger(loan.rate_bp) ? loan.rate_bp : 0);
  if (rate === 0n) return { minor: 0, num: 0n, den: INTEREST_DENOMINATOR };
  const months = loan.accrual === 'months';
  const start = loan.start_date ?? events[0]?.date ?? until;
  let num = 0n;
  let principal = 0;
  let index = 0;
  while (index < events.length && events[index].date < until) {
    const day = events[index].date;
    while (index < events.length && events[index].date === day) {
      principal += events[index].delta;
      index += 1;
    }
    const end = index < events.length && events[index].date < until ? events[index].date : until;
    if (principal <= 0) continue;
    const base = BigInt(principal) * rate;
    if (!months) {
      num += base * BigInt(daysBetween(day, end)) * (DAYS_LCM / DAYS_MONTH);
      continue;
    }
    let cursor = day;
    let j = loanMonthOf(start, cursor);
    let monthStart = loanMonthStart(start, j);
    while (cursor < end) {
      const next = loanMonthStart(start, j + 1);
      const stop = next < end ? next : end;
      const len = BigInt(daysBetween(monthStart, next));
      if (DAYS_LCM % len !== 0n) throw new Error(`loan month of ${len} days`);
      num += base * BigInt(daysBetween(cursor, stop)) * (DAYS_LCM / len);
      cursor = stop;
      monthStart = next;
      j += 1;
    }
  }
  return { minor: divideRounded(num, INTEREST_DENOMINATOR), num, den: INTEREST_DENOMINATOR };
}

const repaidInterest = (record) => (record.debt === 'repay' && Number.isSafeInteger(record.interest) ? record.interest : 0);

// The state of one loan from its own live records (any order). asOf: records dated ≤ asOf
// count (null: all); until: interest of the days before it.
function stateOf(loan, list, { asOf, until }) {
  const events = [];
  let received = 0;
  let returned = 0;
  let paid = 0;
  let count = 0;
  let first = null;
  let last = null;
  for (const record of list) {
    if (asOf !== null && record.date > asOf) continue;
    count += 1;
    if (first === null || record.date < first) first = record.date;
    if (last === null || record.date > last) last = record.date;
    const event = eventOf(record);
    events.push(event);
    if (record.debt === 'borrow') received += event.delta;
    else returned -= event.delta;
    paid += repaidInterest(record);
  }
  events.sort(byEvent);
  const principal = received - returned;
  let accrued = 0;
  let due = 0;
  let over = 0;
  if (loan.interest === 'month') {
    accrued = accruedInterest(loan, events, until).minor;
    due = Math.max(0, accrued - paid);
    over = Math.max(0, paid - accrued);
  } else if (loan.interest === 'fixed') {
    // «Сверху» is owed once the loan's money is on the books at asOf: a loan just added,
    // or a report of a month before its first «Заём», owes nothing yet.
    if (received <= 0) {
      over = Math.max(0, paid);
    } else {
      accrued = Number.isSafeInteger(loan.fixed_amount) ? loan.fixed_amount : null;
      due = accrued === null ? null : Math.max(0, accrued - paid);
      over = accrued === null ? 0 : Math.max(0, paid - accrued);
    }
  } else {
    over = Math.max(0, paid);
  }
  return {
    loan_id: loan.id,
    party_id: loan.party_id ?? null,
    currency: loan.currency,
    interest: loan.interest ?? 'none',
    rate_bp: loan.rate_bp ?? null,
    accrual: loan.accrual ?? null,
    fixed_amount: loan.fixed_amount ?? null,
    start_date: loan.start_date ?? null,
    due_date: loan.due_date ?? null,
    received,
    returned,
    principal,
    overpaid: Math.max(0, -principal),
    accrued,
    interest_paid: paid,
    interest_due: due,
    interest_over: over,
    first_date: first,
    last_date: last,
    count,
    open: principal !== 0 || (due ?? 0) > 0 || over > 0 || count === 0,
  };
}

// LoanState of one loan (plan §4.2). asOf: records dated ≤ asOf (null: all); until: the
// interest of the days before it («на дату until»). The form and home use asOf = until =
// the record date / today; a report «на начало» asOf = from − 1, until = from.
// → { loan_id, party_id, currency, interest, rate_bp, accrual, fixed_amount, start_date, due_date,
//     received, returned, principal, overpaid, accrued, interest_paid, interest_due, interest_over,
//     first_date, last_date, count, open }
export function loanState(loan, records, { asOf = null, until } = {}) {
  const list = records.filter((record) => isLoanRecord(record) && record.loan_id === loan.id);
  return stateOf(loan, list, { asOf, until: until ?? (asOf === null ? null : addDays(asOf, 1)) });
}

// Every loan given (a loan without records too: count 0) in one pass over the records.
// → Map loan_id → LoanState
export function loanStates(records, loans, { asOf = null, until } = {}) {
  const byLoan = new Map(loans.map((loan) => [loan.id, []]));
  for (const record of records) {
    if (!isLoanRecord(record)) continue;
    byLoan.get(record.loan_id)?.push(record);
  }
  const result = new Map();
  const end = until ?? (asOf === null ? null : addDays(asOf, 1));
  for (const loan of loans) result.set(loan.id, stateOf(loan, byLoan.get(loan.id), { asOf, until: end }));
  return result;
}
