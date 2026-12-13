// Balances, company money and the FIFO allocation of supplier debts (SPEC §4.4, §7.4).
// Pure: no database, no DOM, nothing stored (invariant 3). Records are plain rows of
// `records` (SPEC §4.2); deleted ones (deleted_at set) are skipped everywhere. Amounts
// are integers in minor units, rates integers ×10 000; money goes through money.js.
//
// «Начальный остаток» (category code `opening`) is the balance at the start of its day
// (SPEC §4.4, A2). Records alone do not say which category is the opening one, so the
// functions below take `openingIds` (category ids, see openingCategoryIds) or read
// `records.openingIds`, which js/store.js puts on the arrays it hands out. Without
// either, an opening counts like any income or expense.
import { principalOf } from './loans.js';
import { CURRENCIES, addDays, latestRate, splitKgsParts, toKgs } from './money.js';

export { principalOf };

const isLive = (record) => !record.deleted_at;
const keyOf = (walletId, currency) => `${walletId}|${currency}`;
const byDate = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const CURRENCY_ORDER = new Map(CURRENCIES.map((currency, index) => [currency.code, index]));
const currencyOrder = (code) => CURRENCY_ORDER.get(code) ?? CURRENCIES.length;

// Ids of the «Начальный остаток» categories (`in` and `out`) of a Refs object.
export function openingCategoryIds(refs) {
  return new Set((refs?.categories ?? []).filter((row) => row.code === 'opening').map((row) => row.id));
}

function openingSet(records, openingIds) {
  const ids = openingIds ?? records?.openingIds ?? null;
  if (!ids) return null;
  return ids instanceof Set ? ids : new Set(ids);
}

const isOpening = (openings, record) => openings !== null && record.kind !== 'move'
  && record.category_id != null && openings.has(record.category_id);

// Calls fn(walletId, currency, delta) for every wallet × currency a record moves.
function eachEffect(record, fn) {
  if (record.kind === 'move') {
    if (record.wallet_id) fn(record.wallet_id, record.currency, -(record.amount ?? 0));
    if (record.to_wallet_id) fn(record.to_wallet_id, record.to_currency ?? record.currency, record.to_amount ?? 0);
  } else if (record.wallet_id && record.debt !== 'credit') {
    fn(record.wallet_id, record.currency, record.kind === 'in' ? (record.amount ?? 0) : -(record.amount ?? 0));
  }
}

// How a record moves wallets: in +amount (wallet), out −amount (wallet; a credit has
// none), move −amount (wallet, currency) and +to_amount (to_wallet, to_currency).
export function walletEffects(record) {
  const effects = [];
  eachEffect(record, (wallet_id, currency, delta) => effects.push({ wallet_id, currency, delta }));
  return effects;
}

// SPEC §4.4: balance of every wallet × currency over the live records. A key with
// openings: the openings of its latest opening day (several on one day add up, §8 D17)
// plus every other record from that day on; records before it do not count. No sort.
// → Map `${wallet_id}|${currency}` → integer
export function balances(records, { openingIds = null } = {}) {
  const openings = openingSet(records, openingIds);
  const since = new Map();
  if (openings) {
    for (const record of records) {
      if (!isLive(record) || !isOpening(openings, record)) continue;
      const key = keyOf(record.wallet_id, record.currency);
      const day = since.get(key);
      if (day === undefined || record.date > day) since.set(key, record.date);
    }
  }
  const result = new Map();
  for (const record of records) {
    if (!isLive(record)) continue;
    const opening = isOpening(openings, record);
    eachEffect(record, (walletId, currency, delta) => {
      const key = keyOf(walletId, currency);
      const day = since.get(key);
      const counts = day === undefined || (opening ? record.date === day : record.date >= day);
      result.set(key, (result.get(key) ?? 0) + (counts ? delta : 0));
    });
  }
  return result;
}

// Balance of one wallet × currency at the END of `date` (records of later dates do not
// count, §8 D4); excludeId leaves out one record (the edited one). Same opening rule as
// balances(). One pass over the records, no sort. → integer (0 without records).
export function balanceAt(records, walletId, currency, date, { excludeId = null, openingIds = null } = {}) {
  const openings = openingSet(records, openingIds);
  const picked = [];
  let since = null;
  for (const record of records) {
    if (!isLive(record) || record.date > date || (excludeId !== null && record.id === excludeId)) continue;
    const opening = isOpening(openings, record);
    eachEffect(record, (w, c, delta) => {
      if (w !== walletId || c !== currency) return;
      if (opening && (since === null || record.date > since)) since = record.date;
      picked.push({ date: record.date, opening, delta });
    });
  }
  let sum = 0;
  for (const entry of picked) {
    if (since !== null && (entry.opening ? entry.date !== since : entry.date < since)) continue;
    sum += entry.delta;
  }
  return sum;
}

// Per wallet × currency for a period (sheet «Остатки», «Деньги» of a period): start (end
// of the day before `from`), openings (their contribution: the balance after a day's
// openings minus the balance before them, §4.4), in, out (positive), moves (+ in, − out),
// end (end of `to`). start + openings + in − out + moves = end exactly. from null = from
// the first record (start 0); to null = up to the last record. Keys without any record
// up to `to` are absent. → Map key → { start, openings, in, out, moves, end }
export function walletFlows(records, { from = null, to = null, openingIds = null } = {}) {
  const openings = openingSet(records, openingIds);
  const byKey = new Map();
  for (const record of records) {
    if (!isLive(record) || (to !== null && record.date > to)) continue;
    const opening = isOpening(openings, record);
    const type = opening ? 'opening' : record.kind === 'move' ? 'move' : record.kind;
    eachEffect(record, (walletId, currency, delta) => {
      const key = keyOf(walletId, currency);
      let list = byKey.get(key);
      if (!list) byKey.set(key, (list = []));
      list.push({ date: record.date, opening, type, delta });
    });
  }
  const result = new Map();
  for (const [key, entries] of byKey) {
    // Openings first within a day; the rest of the day keeps any order (sums only).
    entries.sort((a, b) => byDate(a.date, b.date) || Number(b.opening) - Number(a.opening));
    const flow = { start: 0, openings: 0, in: 0, out: 0, moves: 0, end: 0 };
    let running = 0;
    let started = from === null;
    let index = 0;
    while (index < entries.length) {
      const day = entries[index].date;
      const inPeriod = from === null || day >= from;
      if (inPeriod && !started) {
        flow.start = running;
        started = true;
      }
      if (entries[index].opening) {
        let sum = 0;
        while (index < entries.length && entries[index].date === day && entries[index].opening) {
          sum += entries[index].delta;
          index += 1;
        }
        if (inPeriod) flow.openings += sum - running;
        running = sum;
      }
      while (index < entries.length && entries[index].date === day) {
        const entry = entries[index];
        running += entry.delta;
        if (inPeriod) {
          if (entry.type === 'move') flow.moves += entry.delta;
          else if (entry.type === 'in') flow.in += entry.delta;
          else flow.out -= entry.delta;
        }
        index += 1;
      }
    }
    if (!started) flow.start = running;
    flow.end = running;
    result.set(key, flow);
  }
  return result;
}

// Field by field sum of walletFlows values (totals of the sheet «Остатки»).
export function sumFlows(flows) {
  const total = { start: 0, openings: 0, in: 0, out: 0, moves: 0, end: 0 };
  for (const flow of flows) for (const field of Object.keys(total)) total[field] += flow[field];
  return total;
}

// Splits a balance-map key back into its parts.
export function splitKey(key) {
  const at = key.lastIndexOf('|');
  return { wallet_id: key.slice(0, at), currency: key.slice(at + 1) };
}

const walletRank = (wallet) => (wallet.kind === 'person' ? 1 : 0);

// SPEC §4.4 «деньги компании»: Σ money wallets (archived too, a minus counts) + Σ max(0,
// person) per person × currency, without «Шеф» and cars (invariant 10), each in сом by
// latestRate(refs.rates, c, today). A currency without any rate is left out of total_kgs
// and listed in `missing`. Zero balances give no line.
// → { total_kgs, lines: [{ wallet_id, currency, amount, rate, kgs }], missing: [currency],
//     byCurrency: Map currency → amount }
export function companyMoney(balanceMap, refs, today) {
  const lines = [];
  for (const [key, amount] of balanceMap) {
    if (!amount) continue;
    const { wallet_id, currency } = splitKey(key);
    const wallet = refs.walletById.get(wallet_id);
    if (!wallet || wallet.kind === 'car' || wallet.boss) continue;
    if (wallet.kind === 'person' && amount <= 0) continue;
    const rate = latestRate(refs.rates, currency, today)?.rate ?? null;
    lines.push({ wallet_id, currency, amount, rate, kgs: rate === null ? null : toKgs(amount, rate) });
  }
  lines.sort((a, b) => {
    const wa = refs.walletById.get(a.wallet_id);
    const wb = refs.walletById.get(b.wallet_id);
    return walletRank(wa) - walletRank(wb) || (wa.position ?? 0) - (wb.position ?? 0)
      || String(wa.name ?? '').localeCompare(String(wb.name ?? ''), 'ru') || currencyOrder(a.currency) - currencyOrder(b.currency);
  });
  const missing = [];
  const byCurrency = new Map();
  let total = 0;
  for (const line of lines) {
    byCurrency.set(line.currency, (byCurrency.get(line.currency) ?? 0) + line.amount);
    if (line.kgs === null) {
      if (!missing.includes(line.currency)) missing.push(line.currency);
    } else {
      total += line.kgs;
    }
  }
  missing.sort((a, b) => currencyOrder(a) - currencyOrder(b));
  return { total_kgs: total, lines, missing, byCurrency };
}

// Settled in the debt's currency (SPEC §4.2): `settle`; an old row without it in the
// debt's own currency settles its amount.
function settleOf(record) {
  if (Number.isSafeInteger(record.settle)) return Math.max(0, record.settle);
  const currency = record.settle_currency ?? record.currency;
  return currency === record.currency ? Math.max(0, record.amount ?? 0) : 0;
}

const pairCurrency = (record) => (record.debt === 'credit' ? record.currency : record.settle_currency ?? record.currency);
const DEBT_ORDER = { credit: 0, pay: 1, refund: 1 };

// SPEC §7.4 FIFO over live records, per pair party × currency (credit.currency; pay /
// refund settle_currency). Order (date, credits first, number). A pay settles open debts
// oldest first, the rest is an advance; a credit first eats open advances oldest first
// (that part of the advance becomes a part of the pay for this debt), the rest is open;
// a refund eats advances oldest first, an excess refund becomes an open item without
// object dated by the refund, settled by FIFO like a debt (§8 D13). The parts of a pay
// split its settle; amount and amount_kgs of the record are split over them with
// splitKgsParts (the last part takes the remainder). A refund is one part without debt.
// → { parts: Map recordId → [{ debt_id|null, settle, amount, amount_kgs }],
//     open: [{ debt_id, party_id, currency, left, object_id, date }],   // left > 0, oldest first
//     advances: [{ pay_id, party_id, currency, left, date }] }            // left > 0, oldest first
export function allocatePayments(records) {
  const pairs = new Map();
  for (const record of records) {
    if (!isLive(record) || DEBT_ORDER[record.debt] === undefined) continue;
    const key = `${record.party_id ?? ''}|${pairCurrency(record)}`;
    let list = pairs.get(key);
    if (!list) pairs.set(key, (list = []));
    list.push(record);
  }

  const settles = new Map(); // record id → [{ debt_id, settle }]
  const open = [];
  const advances = [];
  for (const list of pairs.values()) {
    list.sort((a, b) => byDate(a.date, b.date) || DEBT_ORDER[a.debt] - DEBT_ORDER[b.debt] || (a.number ?? 0) - (b.number ?? 0));
    // Open debts and advances in FIFO order; firstDebt / firstAdvance skip the settled head,
    // so a supplier with thousands of debts is still one pass.
    const debts = [];
    const ads = [];
    let firstDebt = 0;
    let firstAdvance = 0;
    for (const record of list) {
      const party_id = record.party_id ?? null;
      const currency = pairCurrency(record);
      if (record.debt === 'credit') {
        let left = Math.max(0, record.amount ?? 0);
        while (firstAdvance < ads.length && ads[firstAdvance].left <= 0) firstAdvance += 1;
        for (let index = firstAdvance; index < ads.length && left > 0; index += 1) {
          const advance = ads[index];
          if (advance.left <= 0) continue;
          const take = Math.min(advance.left, left);
          advance.left -= take;
          left -= take;
          advance.part.settle -= take;
          const payParts = settles.get(advance.pay_id);
          payParts.splice(payParts.indexOf(advance.part), 0, { debt_id: record.id, settle: take });
        }
        debts.push({ debt_id: record.id, party_id, currency, left, object_id: record.object_id ?? null, date: record.date });
      } else if (record.debt === 'pay') {
        let left = settleOf(record);
        const parts = [];
        while (firstDebt < debts.length && debts[firstDebt].left <= 0) firstDebt += 1;
        for (let index = firstDebt; index < debts.length && left > 0; index += 1) {
          const debt = debts[index];
          if (debt.left <= 0) continue;
          const take = Math.min(debt.left, left);
          debt.left -= take;
          left -= take;
          parts.push({ debt_id: debt.debt_id, settle: take });
        }
        if (left > 0) {
          const part = { debt_id: null, settle: left };
          parts.push(part);
          ads.push({ pay_id: record.id, party_id, currency, left, date: record.date, part });
        }
        settles.set(record.id, parts);
      } else {
        let left = settleOf(record);
        const total = left;
        while (firstAdvance < ads.length && ads[firstAdvance].left <= 0) firstAdvance += 1;
        for (let index = firstAdvance; index < ads.length && left > 0; index += 1) {
          const advance = ads[index];
          if (advance.left <= 0) continue;
          const take = Math.min(advance.left, left);
          advance.left -= take;
          left -= take;
        }
        if (left > 0) debts.push({ debt_id: record.id, party_id, currency, left, object_id: null, date: record.date });
        settles.set(record.id, total > 0 ? [{ debt_id: null, settle: total }] : []);
      }
    }
    for (const debt of debts) if (debt.left > 0) open.push(debt);
    for (const { part, ...advance } of ads) if (advance.left > 0) advances.push(advance);
  }

  const byId = new Map();
  for (const list of pairs.values()) for (const record of list) byId.set(record.id, record);
  const parts = new Map();
  for (const [id, list] of settles) {
    const record = byId.get(id);
    const kept = list.filter((part) => part.settle > 0);
    if (!kept.length) {
      parts.set(id, [{ debt_id: null, settle: 0, amount: record.amount ?? 0, amount_kgs: record.amount_kgs ?? 0 }]);
      continue;
    }
    const amounts = splitKgsParts(record.amount ?? 0, kept.map((part) => part.settle));
    const kgs = splitKgsParts(record.amount_kgs ?? 0, kept.map((part) => part.settle));
    parts.set(id, kept.map((part, index) => ({ debt_id: part.debt_id, settle: part.settle, amount: amounts[index], amount_kgs: kgs[index] })));
  }
  const oldest = (a, b) => byDate(a.date, b.date);
  open.sort(oldest);
  advances.sort(oldest);
  return { parts, open, advances };
}

// «Ещё должны» per object from allocation.open (SPEC §7.4): Map object_id|null →
// { byCurrency: Map currency → left (CURRENCIES order), kgs /* ≈ by latestRate on today */, missing: [currency] }.
export function owedByObject(allocation, refs, today) {
  const result = new Map();
  for (const item of allocation.open) {
    const key = item.object_id ?? null;
    let entry = result.get(key);
    if (!entry) result.set(key, (entry = { byCurrency: new Map(), kgs: 0, missing: [] }));
    entry.byCurrency.set(item.currency, (entry.byCurrency.get(item.currency) ?? 0) + item.left);
  }
  for (const entry of result.values()) {
    entry.byCurrency = new Map([...entry.byCurrency].sort((a, b) => currencyOrder(a[0]) - currencyOrder(b[0])));
    for (const [currency, left] of entry.byCurrency) {
      const rate = latestRate(refs.rates, currency, today)?.rate ?? null;
      if (rate === null) entry.missing.push(currency);
      else entry.kgs += toKgs(left, rate);
    }
  }
  return result;
}

// ---- Stage 4: supplier debts, loans, cars and «Проверить» (SPEC §4.4, §7.2) ---------

// principalOf (js/loans.js, re-exported above): the principal a repay settles in the
// loan's currency (SPEC §4.2): `settle`; an old row without it in one currency: its
// amount less the interest.

// SPEC §4.4 долг_поставщику(p, c) = Σ credit.amount − Σ pay.settle + Σ refund.settle by
// `${party_id}|${currency}` (credit: its own currency; pay / refund: settle_currency).
// The caller passes live records; deleted ones are skipped here as well. A minus is an
// advance (§7.4). → Map key → integer (a pair with records but 0 stays in the map)
export function supplierDebts(records) {
  const result = new Map();
  for (const record of records) {
    if (!isLive(record) || DEBT_ORDER[record.debt] === undefined) continue;
    const key = `${record.party_id ?? ''}|${pairCurrency(record)}`;
    const delta = record.debt === 'credit' ? (record.amount ?? 0) : record.debt === 'pay' ? -settleOf(record) : settleOf(record);
    result.set(key, (result.get(key) ?? 0) + delta);
  }
  return result;
}

// SPEC §4.4 основной_долг(loan) = Σ borrow.amount − Σ repay.settle by loan_id. A minus is
// an overpayment («переплата», §7.5). Live records (deleted ones skipped here too).
// → Map loan_id → integer
export function loanPrincipal(records) {
  const result = new Map();
  for (const record of records) {
    if (!isLive(record) || !record.loan_id || (record.debt !== 'borrow' && record.debt !== 'repay')) continue;
    const delta = record.debt === 'borrow' ? (record.amount ?? 0) : -principalOf(record);
    result.set(record.loan_id, (result.get(record.loan_id) ?? 0) + delta);
  }
  return result;
}

// SPEC §4.4 остаток_машины = balance(машина): the effects of the live records on the car
// wallet itself (wallet_id / to_wallet_id), as balances() counts them, without the
// opening rule (cars have no openings). Never by car_id: a «Возмещение разницы» from a
// money wallet carries car_id and is not part of the car's balance (1.7 debtOf).
// currency null: every effect on the wallet (a car wallet has one currency). → integer
export function carBalance(records, walletId, currency = null) {
  let sum = 0;
  for (const record of records) {
    if (!isLive(record) || (record.wallet_id !== walletId && record.to_wallet_id !== walletId)) continue;
    eachEffect(record, (w, c, delta) => {
      if (w === walletId && (currency === null || c === currency)) sum += delta;
    });
  }
  return sum;
}

const MINUS_KINDS = ['wallet', 'supplier', 'loan', 'car', 'opening'];
const minusRank = (kind) => MINUS_KINDS.indexOf(kind);

// Key of a «Проверить» row (SPEC §7.2): what, currency and first day; an opening row is
// its record. Stable across reloads (new ids after a re-import are new keys).
export function minusKey(row) {
  switch (row.kind) {
    case 'wallet': return `wallet:${row.wallet_id}:${row.currency}:${row.from}`;
    case 'supplier': return `supplier:${row.party_id ?? ''}:${row.currency}:${row.from}`;
    case 'loan': return `loan:${row.loan_id}:${row.from}`;
    case 'car': return `car:${row.wallet_id}:${row.from}`;
    case 'opening': return `opening:${row.record_id}`;
    default: throw new Error(`Unknown minus kind: ${row.kind}`);
  }
}

// What «Верно» remembers (SPEC §7.2): minimum, record and last day; an opening: the sum
// by the records before it and the opening itself. A change brings the row back.
function minusSignature(row) {
  return row.kind === 'opening' ? `${row.before}|${row.amount}` : `${row.min}|${row.record_id}|${row.to ?? ''}`;
}

// One pair's values day by day. entries: { date, rank, delta, id, opening } in (date,
// number) order; within a day rank 0 goes first (openings, credits, borrows), then the
// rest by number. An opening day of a wallet restarts from the sum of its openings
// (A2: the balance at the START of its day, as balanceAt). onDay(day, end, drop,
// opening) gets the end-of-day value, the record after which the value last went from
// ≥ 0 to < 0 that day (or null), and { before, amount, record_id } on an opening day.
function walkPair(entries, onDay) {
  let value = 0;
  let index = 0;
  while (index < entries.length) {
    const day = entries[index].date;
    let end = index;
    while (end < entries.length && entries[end].date === day) end += 1;
    let drop = null;
    let opening = null;
    for (let rank = 0; rank < 2; rank += 1) {
      for (let at = index; at < end; at += 1) {
        const entry = entries[at];
        if (entry.rank !== rank) continue;
        const before = value;
        if (entry.opening) {
          if (!opening) {
            opening = { before: value, amount: 0, record_id: entry.id };
            value = 0;
          }
          opening.amount += entry.delta;
        }
        value += entry.delta;
        if (before >= 0 && value < 0) drop = entry.id;
      }
    }
    onDay(day, value, drop, opening);
    index = end;
  }
}

// Episodes below zero of one pair: consecutive days whose end-of-day value is < 0.
// → [{ from, to, min, record_id }]; to = the last day still < 0, null when it is < 0 now.
function episodesOf(entries, { openings = null } = {}) {
  const found = [];
  let episode = null;
  walkPair(entries, (day, value, drop, opening) => {
    if (openings && opening && opening.before !== 0) openings.push({ date: day, ...opening });
    if (value < 0) {
      if (!episode) episode = { from: day, to: null, min: value, record_id: drop };
      else if (value < episode.min) episode.min = value;
    } else if (episode) {
      episode.to = addDays(day, -1);
      found.push(episode);
      episode = null;
    }
  });
  if (episode) found.push(episode);
  return found;
}

function pushEntry(map, key, make, entry) {
  let pair = map.get(key);
  if (!pair) map.set(key, (pair = { ...make(), entries: [] }));
  pair.entries.push(entry);
}

// SPEC §4.4 минусы() and §7.2 «Проверить»: one row per episode of days below zero —
// money wallet × currency (people and «Шеф» are not minuses, invariant 10), supplier ×
// currency (paid more than owed: an advance), loan (repaid more than received), car
// wallet — plus one row per «Начальный остаток» day of a wallet × currency (any kind)
// whose records before it sum to something else than 0 (A2: contribution ≠ ±amount).
// Live records only; opening ids from refs.categories (else records.openingIds). One
// sort by (date, number), then one pass per pair. settings.checked[key] === signature
// marks a row checked. Sorted: from desc, then kind, then key.
// → MinusRow[] { key, signature, checked, kind, wallet_id?, party_id?, loan_id?, currency,
//   from, to, min, record_id, (opening:) date, before, amount, contribution }
export function minuses(records, refs, { settings = null } = {}) {
  const openings = openingSet(records, refs?.categories ? openingCategoryIds(refs) : null);
  const live = records.filter(isLive);
  live.sort((a, b) => byDate(a.date, b.date) || (a.number ?? 0) - (b.number ?? 0));

  const wallets = new Map();
  const suppliers = new Map();
  const loans = new Map();
  for (const record of live) {
    const opening = isOpening(openings, record);
    eachEffect(record, (wallet_id, currency, delta) => {
      pushEntry(wallets, keyOf(wallet_id, currency), () => ({ wallet_id, currency }), {
        date: record.date, rank: opening ? 0 : 1, delta, id: record.id, opening,
      });
    });
    if (DEBT_ORDER[record.debt] !== undefined) {
      const party_id = record.party_id ?? null;
      const currency = pairCurrency(record);
      const delta = record.debt === 'credit' ? (record.amount ?? 0) : record.debt === 'pay' ? -settleOf(record) : settleOf(record);
      pushEntry(suppliers, `${party_id ?? ''}|${currency}`, () => ({ party_id, currency }), {
        date: record.date, rank: record.debt === 'credit' ? 0 : 1, delta, id: record.id, opening: false,
      });
    } else if ((record.debt === 'borrow' || record.debt === 'repay') && record.loan_id) {
      const delta = record.debt === 'borrow' ? (record.amount ?? 0) : -principalOf(record);
      const currency = record.debt === 'borrow' ? record.currency : record.settle_currency ?? record.currency;
      pushEntry(loans, record.loan_id, () => ({ loan_id: record.loan_id, currency }), {
        date: record.date, rank: record.debt === 'borrow' ? 0 : 1, delta, id: record.id, opening: false,
      });
    }
  }

  const rows = [];
  const add = (row) => {
    row.key = minusKey(row);
    row.signature = minusSignature(row);
    row.checked = settings?.checked?.[row.key] === row.signature;
    rows.push(row);
  };
  for (const pair of wallets.values()) {
    const wallet = refs?.walletById?.get(pair.wallet_id);
    if (!wallet) continue;
    const kind = wallet.kind === 'money' ? 'wallet' : wallet.kind === 'car' ? 'car' : null;
    const found = [];
    const episodes = episodesOf(pair.entries, { openings: found });
    if (kind) for (const episode of episodes) add({ kind, wallet_id: pair.wallet_id, currency: pair.currency, ...episode });
    for (const item of found) {
      add({
        kind: 'opening', wallet_id: pair.wallet_id, currency: pair.currency, from: item.date, to: null, min: 0, record_id: item.record_id,
        date: item.date, before: item.before, amount: item.amount, contribution: item.amount - item.before,
      });
    }
  }
  for (const pair of suppliers.values()) {
    for (const episode of episodesOf(pair.entries)) add({ kind: 'supplier', party_id: pair.party_id, currency: pair.currency, ...episode });
  }
  for (const pair of loans.values()) {
    const loan = refs?.loanById?.get(pair.loan_id) ?? null;
    const currency = loan?.currency ?? pair.currency;
    for (const episode of episodesOf(pair.entries)) {
      add({ kind: 'loan', loan_id: pair.loan_id, party_id: loan?.party_id ?? null, currency, ...episode });
    }
  }
  rows.sort((a, b) => byDate(b.from, a.from) || minusRank(a.kind) - minusRank(b.kind) || byDate(a.key, b.key));
  return rows;
}

// ---- Stage 5: supplier state, debts on a date, minus after a delete / restore ---------
// (stage-5 plan §4.3). Pure, nothing stored (invariant 3).

const pairKey = (partyId, currency) => `${partyId ?? ''}|${currency}`;
const pairDelta = (record) => (record.debt === 'credit' ? (record.amount ?? 0) : record.debt === 'pay' ? -settleOf(record) : settleOf(record));

function splitPair(key) {
  const at = key.lastIndexOf('|');
  const party = key.slice(0, at);
  return { party_id: party === '' ? null : party, currency: key.slice(at + 1) };
}

// Per pair party × currency (the pairs of supplierDebts): the debt (minus = advance), the
// open items with their «за что» and срок, the advances. `allocation` is allocatePayments
// of the same records (computed when null). The «за что» and срок come from a Map id →
// credit built once (an excess refund is an open item without them). today: overdue =
// due_date < today.
// → Map 'party|cur' → { party_id, currency, debt,
//     open: [{ debt_id, date, due_date, left, object_id, purpose_id, overdue }],   // oldest first
//     advance, advances: [{ pay_id, date, left }], overdue, next_due, oldest }
export function supplierState(records, allocation = null, { today = null } = {}) {
  const alloc = allocation ?? allocatePayments(records);
  const credits = new Map();
  for (const record of records) if (isLive(record) && record.debt === 'credit') credits.set(record.id, record);
  const result = new Map();
  const stateOf = (key) => {
    let state = result.get(key);
    if (!state) {
      const { party_id, currency } = splitPair(key);
      result.set(key, (state = {
        party_id, currency, debt: 0, open: [], advance: 0, advances: [], overdue: false, next_due: null, oldest: null,
      }));
    }
    return state;
  };
  for (const [key, debt] of supplierDebts(records)) stateOf(key).debt = debt;
  for (const item of alloc.open) {
    const state = stateOf(pairKey(item.party_id, item.currency));
    const credit = credits.get(item.debt_id) ?? null;
    const due = credit?.due_date ?? null;
    const overdue = due !== null && today !== null && due < today;
    state.open.push({
      debt_id: item.debt_id, date: item.date, due_date: due, left: item.left, object_id: item.object_id ?? null,
      purpose_id: credit?.purpose_id ?? null, overdue,
    });
    if (overdue) state.overdue = true;
    if (due !== null && (state.next_due === null || due < state.next_due)) state.next_due = due;
    if (state.oldest === null || item.date < state.oldest) state.oldest = item.date;
  }
  for (const item of alloc.advances) {
    const state = stateOf(pairKey(item.party_id, item.currency));
    state.advances.push({ pay_id: item.pay_id, date: item.date, left: item.left });
    state.advance += item.left;
  }
  return result;
}

// Pair debt party × currency at the END of `date` (records of later dates do not count;
// excludeId leaves out the edited record). Minus = advance. → integer
export function pairDebtAt(records, partyId, currency, date, { excludeId = null } = {}) {
  const party = partyId ?? null;
  let sum = 0;
  for (const record of records) {
    if (!isLive(record) || DEBT_ORDER[record.debt] === undefined || record.date > date) continue;
    if (excludeId !== null && record.id === excludeId) continue;
    if ((record.party_id ?? null) !== party || pairCurrency(record) !== currency) continue;
    sum += pairDelta(record);
  }
  return sum;
}

// Principal of a loan at the END of `date` (Σ borrow.amount − Σ repay principal), same
// rules. Minus = overpaid. → integer
export function loanPrincipalAt(records, loanId, date, { excludeId = null } = {}) {
  let sum = 0;
  for (const record of records) {
    if (!isLive(record) || record.loan_id !== loanId || record.date > date) continue;
    if (record.debt !== 'borrow' && record.debt !== 'repay') continue;
    if (excludeId !== null && record.id === excludeId) continue;
    sum += record.debt === 'borrow' ? (record.amount ?? 0) : -principalOf(record);
  }
  return sum;
}

// The keys of minusAfterChange a record touches: wallet × currency of both sides (money
// wallets → 'wallet', people without «Шеф» → 'person', cars → 'car' (stage 6, per wallet ×
// currency as minuses() walks them: an imported car with two currencies never adds them up);
// «Шеф» and unknown wallets none), the supplier pair, the loan. fn(key, meta, entry) per key.
function eachMinusKey(record, refs, openings, fn) {
  const opening = isOpening(openings, record);
  eachEffect(record, (wallet_id, currency, delta) => {
    const wallet = refs?.walletById?.get(wallet_id);
    const kind = wallet?.kind === 'money' ? 'wallet' : wallet?.kind === 'person' && !wallet.boss ? 'person'
      : wallet?.kind === 'car' ? 'car' : null;
    if (!kind) return;
    fn(`${kind === 'car' ? 'c' : 'w'}|${keyOf(wallet_id, currency)}`, { kind, wallet_id, currency }, {
      date: record.date, number: record.number ?? 0, rank: opening ? 0 : 1, delta, id: record.id, opening,
    });
  });
  if (DEBT_ORDER[record.debt] !== undefined) {
    const party_id = record.party_id ?? null;
    const currency = pairCurrency(record);
    fn(`s|${pairKey(party_id, currency)}`, { kind: 'supplier', party_id, currency }, {
      date: record.date, number: record.number ?? 0, rank: record.debt === 'credit' ? 0 : 1, delta: pairDelta(record), id: record.id, opening: false,
    });
  } else if ((record.debt === 'borrow' || record.debt === 'repay') && record.loan_id) {
    const loan = refs?.loanById?.get(record.loan_id) ?? null;
    const currency = loan?.currency ?? (record.debt === 'borrow' ? record.currency : record.settle_currency ?? record.currency);
    fn(`l|${record.loan_id}`, { kind: 'loan', loan_id: record.loan_id, party_id: loan?.party_id ?? record.party_id ?? null, currency }, {
      date: record.date, number: record.number ?? 0, rank: record.debt === 'borrow' ? 0 : 1,
      delta: record.debt === 'borrow' ? (record.amount ?? 0) : -principalOf(record), id: record.id, opening: false,
    });
  }
}

function endOfDays(entries) {
  entries.sort((a, b) => byDate(a.date, b.date) || a.number - b.number);
  const days = [];
  walkPair(entries, (day, value) => days.push([day, value]));
  return days;
}

// Day by day over the days of either walk (a day without entries keeps the previous
// value): the first day ≥ since where after < 0 and after < before.
function worseFrom(beforeDays, afterDays, since) {
  let i = 0;
  let j = 0;
  let before = 0;
  let after = 0;
  let found = null;
  while (i < beforeDays.length || j < afterDays.length) {
    const nextBefore = beforeDays[i]?.[0];
    const nextAfter = afterDays[j]?.[0];
    const day = nextAfter === undefined || (nextBefore !== undefined && nextBefore < nextAfter) ? nextBefore : nextAfter;
    if (nextBefore === day) before = beforeDays[i++][1];
    if (nextAfter === day) after = afterDays[j++][1];
    if (found) {
      if (after < found.min) found.min = after;
      if (before < found.before_min) found.before_min = before;
    } else if (day >= since && after < 0 && after < before) {
      found = { from: day, min: after, before_min: Math.min(0, before) };
    }
  }
  if (!found) return null;
  found.end = after;
  return found;
}

// SPEC §7.2 «Минус при записи, удалении и возврате», decision D13: the minuses a delete
// (removeId) or a restore (add: the row as it will be, deleted_at null) — or both, an edit —
// makes new or deeper, from the changed record's date on. Only the keys the changed record
// touches are walked (one pass to collect them), each twice with walkPair (the order and
// opening rule of minuses()): before = the live records now, after = with the change. A
// worse day d ≥ date: after(d) < 0 and after(d) < before(d). from = the first worse day,
// min = the lowest after(d) from it on, before_min = the lowest before(d) from it on (0 when
// none is below zero), end = the value after the last entry. minuses() is not changed.
// → [{ kind: 'wallet' | 'person' | 'car' | 'supplier' | 'loan', wallet_id?, party_id?, loan_id?, currency,
//      from, min, before_min, end }]
export function minusAfterChange(records, refs, { removeId = null, add = null } = {}) {
  const openings = openingSet(records, refs?.categories ? openingCategoryIds(refs) : null);
  const removed = removeId === null ? null : records.find((record) => record.id === removeId && isLive(record)) ?? null;
  const added = add ? { ...add, deleted_at: null } : null;
  if (!removed && !added) return [];
  const since = [removed?.date, added?.date].filter(Boolean).sort()[0];
  const keys = new Map();
  const collect = (record) => eachMinusKey(record, refs, openings, (key, meta) => {
    if (!keys.has(key)) keys.set(key, { meta, before: [], after: [] });
  });
  if (removed) collect(removed);
  if (added) collect(added);
  const skip = new Set([removed?.id, added?.id].filter(Boolean));
  for (const record of records) {
    if (!isLive(record)) continue;
    eachMinusKey(record, refs, openings, (key, meta, entry) => {
      const pair = keys.get(key);
      if (!pair) return;
      pair.before.push(entry);
      if (!skip.has(record.id)) pair.after.push({ ...entry });
    });
  }
  if (added) {
    eachMinusKey(added, refs, openings, (key, meta, entry) => keys.get(key)?.after.push(entry));
  }
  const changes = [];
  for (const { meta, before, after } of keys.values()) {
    const worse = worseFrom(endOfDays(before), endOfDays(after), since);
    if (worse) changes.push({ ...meta, ...worse });
  }
  return changes;
}

// The lower of two day walks, day by day (a day missing in one keeps its previous value).
function lowerOfDays(a, b) {
  const days = [];
  let i = 0;
  let j = 0;
  let left = 0;
  let right = 0;
  while (i < a.length || j < b.length) {
    const nextA = a[i]?.[0];
    const nextB = b[j]?.[0];
    const day = nextB === undefined || (nextA !== undefined && nextA < nextB) ? nextA : nextB;
    if (nextA === day) left = a[i++][1];
    if (nextB === day) right = b[j++][1];
    days.push([day, Math.min(left, right)]);
  }
  return days;
}

// The merge walk: after (both sides as one pair) against before (the lower side). A merged
// advance is one run of days with after < 0; inside it the worse days are those with
// after < before (both sides were below zero). → the run still open at the end, if it has
// worse days: its first worse day, the lowest after on its worse days and end = after if the
// last day is still worse (else 0: minusText then gives that lowest value); otherwise the
// closed run with the deepest worse day, end 0. Date and amount always come from one run.
function mergeWorse(beforeDays, afterDays) {
  let i = 0;
  let j = 0;
  let before = 0;
  let after = 0;
  let run = null;
  let best = null;
  let worse = false;
  const close = () => {
    if (run?.from && (!best || run.min < best.min)) best = { from: run.from, min: run.min, before_min: run.before_min, end: 0 };
    run = null;
  };
  while (i < beforeDays.length || j < afterDays.length) {
    const nextBefore = beforeDays[i]?.[0];
    const nextAfter = afterDays[j]?.[0];
    const day = nextAfter === undefined || (nextBefore !== undefined && nextBefore < nextAfter) ? nextBefore : nextAfter;
    if (nextBefore === day) before = beforeDays[i++][1];
    if (nextAfter === day) after = afterDays[j++][1];
    worse = after < 0 && after < before;
    if (after >= 0) {
      close();
      continue;
    }
    run ??= { from: null, min: 0, before_min: 0 };
    if (!worse) continue;
    run.from ??= day;
    if (after < run.min) run.min = after;
    if (before < run.before_min) run.before_min = before;
  }
  if (run?.from) return { from: run.from, min: run.min, before_min: run.before_min, end: worse ? after : 0 };
  return best;
}

// SPEC §7.2 «Минус при записи, удалении и возврате», CLAUDE.md invariant 7: merging the кто
// `fromId` into `intoId` (§8.3). Only supplier pairs change (wallets keep their records, a
// loan keeps its loan_id). Per currency, after = both parties' pay / credit / refund records
// walked as one pair; before = the lower of the two pairs on each day, so a merge warns only
// where the merged advance is new or deeper than either side had alone. Same shape as
// minusAfterChange (kind 'supplier', party_id = intoId).
export function minusAfterMerge(records, refs, fromId, intoId) {
  if (!fromId || !intoId || fromId === intoId) return [];
  const sides = new Map();
  for (const record of records) {
    if (!isLive(record) || DEBT_ORDER[record.debt] === undefined) continue;
    if (record.party_id !== fromId && record.party_id !== intoId) continue;
    const currency = pairCurrency(record);
    if (!sides.has(currency)) sides.set(currency, { from: [], into: [] });
    sides.get(currency)[record.party_id === fromId ? 'from' : 'into'].push({
      date: record.date, number: record.number ?? 0, rank: record.debt === 'credit' ? 0 : 1, delta: pairDelta(record), id: record.id, opening: false,
    });
  }
  const changes = [];
  for (const [currency, { from, into }] of sides) {
    if (!from.length) continue;
    const before = lowerOfDays(endOfDays(from.map((entry) => ({ ...entry }))), endOfDays(into.map((entry) => ({ ...entry }))));
    const worse = mergeWorse(before, endOfDays([...from, ...into]));
    if (worse) changes.push({ kind: 'supplier', party_id: intoId, currency, ...worse });
  }
  return changes;
}
