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
import { CURRENCIES, latestRate, splitKgsParts, toKgs } from './money.js';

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
