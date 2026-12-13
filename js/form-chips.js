// Pure helpers of the record form (stage-3 plan 4.10): the ranking of its chips, moved
// out of js/screens/new-record.js unchanged and tested (SPEC §6.2: frequency and
// freshness by entry — created_at / number — over 60 days, never by the record date),
// and the rules between a stored record, the form and the RecordDraft it sends to
// save.js (plan 2.3, 4.0). No DOM, no database.
import { CURRENCIES, parseAmount, parseRate } from './money.js';

export const WINDOW_MS = 60 * 86400000; // «частые» — over the last 60 days of entry
export const BOSS_SOURCE = 'boss'; // the «Шеф дал» source of «Приход» (a move from «Шеф»)
// «Приход» sources of stage 3 (SPEC §6.2 «Этап 3»): «Заём» comes with loans (stage 5).
export const IN_SOURCE_CODES = ['accounting', 'supplier_refund', 'other_income'];

// Chips --------------------------------------------------------------------------------

// Unique keys in entry order, newest first (records come newest first).
export function recentKeys(records, keyOf, limit) {
  const keys = [];
  for (const record of records) {
    const key = keyOf(record);
    if (key == null || keys.includes(key)) continue;
    keys.push(key);
    if (keys.length >= limit) break;
  }
  return keys;
}

// «Заметка» hints (SPEC §8.2 «Заметка — текст с подсказками из прошлых заметок кто»): the latest
// distinct non-empty notes of the кто's records (live), by entry (number), newest first; only those
// that contain the typed text (case-insensitive), never the text already typed. excludeId: the
// record being edited. → [text] (at most limit)
export function noteHints(live, partyId, typed = '', { limit = 3, excludeId = null } = {}) {
  if (!partyId) return [];
  const needle = String(typed ?? '').trim().toLocaleLowerCase('ru');
  const rows = (live ?? []).filter((row) => row.party_id === partyId && row.id !== excludeId && !row.deleted_at
    && String(row.note ?? '').trim()).sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
  const seen = new Set();
  const hints = [];
  for (const row of rows) {
    const text = String(row.note).trim();
    const key = text.toLocaleLowerCase('ru');
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === needle || (needle && !key.includes(needle))) continue;
    hints.push(text);
    if (hints.length >= limit) break;
  }
  return hints;
}

// Frequency over the window by entry, then freshness. The newest one always stays
// in, so the combination just entered can be repeated at once.
// → [{ key, first, count, record }] (record: the newest record with that key)
export function frequentKeys(records, keyOf, limit, cutoff) {
  const stats = new Map();
  records.forEach((record, index) => {
    const key = keyOf(record);
    if (key == null) return;
    let item = stats.get(key);
    if (!item) {
      item = { key, first: index, count: 0, record };
      stats.set(key, item);
    }
    if (Date.parse(record.created_at) >= cutoff) item.count += 1;
  });
  const all = [...stats.values()];
  const newest = all[0];
  const top = [...all].sort((a, b) => b.count - a.count || a.first - b.first).slice(0, limit);
  if (newest && !top.includes(newest)) top[top.length - 1] = newest;
  return top.sort((a, b) => b.count - a.count || a.first - b.first);
}

// One «Недавние» combination: кто · объект (or машина) · за что, with its category.
export function comboKey(record) {
  return `${record.party_id}|${record.object_id}|${record.car_id}|${record.purpose_id}|${record.category_id}`;
}

// «Недавние» (SPEC §6.2): up to `limit` combinations of the expenses, by frequency then
// freshness; offered(record) drops combinations with an archived row or a finished object.
export function recentCombos(expenses, { limit = 4, cutoff, offered = () => true }) {
  return frequentKeys(expenses.filter(offered), comboKey, limit, cutoff);
}

// «Кто» (SPEC §6.2): the latest parties of the expenses, without those already in
// «Недавние» (exclude) and archived ones (offered); the chosen one is kept in front.
export function whoIds(expenses, { limit = 5, offered = (id) => Boolean(id), exclude = new Set(), selected = null } = {}) {
  const ids = recentKeys(expenses, (row) => (offered(row.party_id) && !exclude.has(row.party_id) ? row.party_id : null), limit);
  if (selected && !ids.includes(selected) && !exclude.has(selected)) ids.unshift(selected);
  return ids.slice(0, limit);
}

// «Метки» (SPEC §8.2): tags of this party and «за что», then the frequent ones over the
// window of entry, then the other active ones; `limit` of them, then the chosen ones
// that did not make it. active(id): an existing tag that is not archived.
export function tagIds({ live, partyId = null, purposeId = null, activeIds = [], active, cutoff, selected = [], limit = 5 }) {
  const related = live.filter((row) => (partyId && row.party_id === partyId) || (purposeId && row.purpose_id === purposeId));
  const own = [];
  for (const row of related) for (const id of row.tag_ids ?? []) if (!own.includes(id) && active(id)) own.push(id);
  const counts = new Map();
  for (const row of live) {
    if (Date.parse(row.created_at) < cutoff) continue;
    for (const id of row.tag_ids ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const frequent = [...counts.keys()].filter((id) => active(id)).sort((a, b) => counts.get(b) - counts.get(a));
  const ids = [...new Set([...own, ...frequent, ...activeIds])].slice(0, limit);
  for (const id of selected) if (!ids.includes(id)) ids.push(id);
  return ids;
}

// Currency chips next to the amount (design decision 2): сом and the wallet's latest
// other currency; the chosen one is added (a wallet with no history keeps сом).
export function currencyCodes(live, walletId, selected, limit = 2) {
  const used = recentKeys(live, (row) => {
    if (row.wallet_id === walletId) return row.currency;
    if (row.to_wallet_id === walletId) return row.to_currency;
    return null;
  }, CURRENCIES.length);
  const codes = ['KGS', ...used.filter((code) => code !== 'KGS')].slice(0, limit);
  if (selected && !codes.includes(selected)) {
    if (codes.length < limit) codes.push(selected);
    else codes[codes.length - 1] = selected;
  }
  return codes;
}

// The last wallet used by records of a kind (SPEC §6.2: «последний»), or null.
export function defaultWallet(records, usable, field = 'wallet_id') {
  return records.find((row) => usable(row[field]))?.[field] ?? null;
}

// «Приход» source chips: the coded ones in their order, then the categories the user
// added (no code); archived and app-set ones never. → category rows
export function sourceCategories(categories) {
  const live = categories.filter((row) => row.kind === 'in' && !row.archived);
  const coded = IN_SOURCE_CODES.map((code) => live.find((row) => row.code === code)).filter(Boolean);
  const added = live.filter((row) => !row.code)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name, 'ru'));
  return [...coded, ...added];
}

// The default «Приход» source: the last one entered among the shown ones («Шеф дал»
// counts), else «От бухгалтерии», else the first. incomes / bossIns newest first.
export function defaultSource({ incomes, bossIns, sources, hasBoss }) {
  const ids = new Set(sources.map((row) => row.id));
  const lastIncome = incomes.find((row) => ids.has(row.category_id));
  const lastBoss = hasBoss ? bossIns[0] : null;
  if (lastBoss && (!lastIncome || lastBoss.number > lastIncome.number)) return BOSS_SOURCE;
  if (lastIncome) return lastIncome.category_id;
  return sources.find((row) => row.code === 'accounting')?.id ?? sources[0]?.id ?? (hasBoss ? BOSS_SOURCE : null);
}

// Typed text ↔ stored integers -----------------------------------------------------------

function parseScaled(text, decimals) {
  const compact = String(text ?? '').replace(/\s/g, '');
  const match = compact.match(/^(\d*)(?:[.,](\d*))?$/);
  if (!match || (!match[1] && !match[2])) return null;
  const frac = match[2] ?? '';
  if (frac.length > decimals) return null;
  const value = Number((match[1] || '0') + frac.padEnd(decimals, '0'));
  return Number.isSafeInteger(value) ? value : null;
}

// «Кол-во» as typed on the keypad (3 decimals) → ×1000; empty or 0 → null.
export function parseQty(text) {
  const value = parseScaled(text, 3);
  return value && value > 0 ? value : null;
}

// Stored values back into keypad text (digits and one comma, no spaces — pressKey's form).
export function typedAmount(minor) {
  if (!Number.isSafeInteger(minor) || minor < 0) return '';
  const digits = String(minor).padStart(3, '0');
  const frac = digits.slice(-2);
  return frac === '00' ? digits.slice(0, -2) : `${digits.slice(0, -2)},${frac}`;
}

export function typedRate(rate) {
  if (!Number.isSafeInteger(rate) || rate <= 0) return '';
  const digits = String(rate).padStart(5, '0');
  return `${digits.slice(0, -4)},${digits.slice(-4).replace(/0+$/, '').padEnd(2, '0')}`;
}

export function typedQty(qty) {
  if (!Number.isSafeInteger(qty) || qty <= 0) return '';
  const digits = String(qty).padStart(4, '0');
  const frac = digits.slice(-3).replace(/0+$/, '');
  return frac ? `${digits.slice(0, -3)},${frac}` : digits.slice(0, -3);
}

// Whether the form's record needs a rate of its own currency: not сом, and not an
// exchange with сом (its rate comes from the two amounts, SPEC §4.3).
export function needsRate(form) {
  const exchange = form.kind === 'move' && form.to_currency !== form.currency;
  return form.currency !== 'KGS' && !(exchange && form.to_currency === 'KGS');
}

// The debt modes of the form (stage 5): pay and repay in «Расход», refund and borrow in
// «Приход». A credit («В долг») stays the boolean `debt` of an expense, as in stage 3.
export const DEBT_MODES = Object.freeze(['pay', 'refund', 'borrow', 'repay']);
const DEBT_MODE_SET = new Set(DEBT_MODES);

// Whether a repay is entered in the loan's currency: then its amount is principal +
// interest, not typed (stage-5 plan §5.2).
export function repayInLoanCurrency(form) {
  return form.debtKind === 'repay' && (form.settle_currency ?? form.currency) === form.currency;
}

// A typed amount that may be left empty → minor units or null (0 counts as empty).
function optionalAmount(text) {
  const value = parseAmount(text);
  return value && value > 0 ? value : null;
}

// The numbers of the form's typed texts, as the draft carries them. A same-currency move
// with «Получено» left empty receives what was sent. The rate: the typed text, else the
// rate on the record's date (rateOnDate → rate row or null); rate_typed only when it was
// typed in this form session (rateTyped), never for a record's own rate (plan 4.2.1).
// Debt modes (stage 5): pay / refund settle the amount in the debt's currency, else the
// typed «Погашено в валюте долга»; a repay's settle is «Основной долг», interest «в т. ч.
// проценты», and in the loan's currency its amount is their sum; a new loan's rate in %
// (rate_bp) and «Сверху» (fixed_amount).
export function typedValues(form, { rateOnDate = () => null, rateTyped = false } = {}) {
  let amount = parseAmount(form.typed?.amount) ?? 0;
  let settle = null;
  let interest = null;
  if (form.debtKind === 'pay' || form.debtKind === 'refund') {
    settle = (form.settle_currency ?? form.currency) === form.currency ? (amount > 0 ? amount : null) : optionalAmount(form.typed?.settle);
  } else if (form.debtKind === 'repay') {
    settle = optionalAmount(form.typed?.principal);
    interest = optionalAmount(form.typed?.interest);
    if (repayInLoanCurrency(form)) amount = (settle ?? 0) + (interest ?? 0);
  }
  const loanTerms = form.debtKind === 'borrow' && form.newLoan ? {
    rate_bp: form.newLoan.interest === 'month' ? parseAmount(form.typed?.rate_percent) : null,
    fixed_amount: form.newLoan.interest === 'fixed' ? optionalAmount(form.typed?.fixed_amount) : null,
  } : null;
  const move = form.kind === 'move';
  const exchange = move && form.to_currency !== form.currency;
  let toAmount = null;
  if (move) toAmount = !exchange && !form.typed?.to_amount ? amount : parseAmount(form.typed?.to_amount) ?? 0;
  let rate = null;
  if (needsRate(form)) rate = form.typed?.rate ? parseRate(form.typed.rate) || null : rateOnDate(form.currency, form.date)?.rate ?? null;
  return {
    amount,
    to_amount: toAmount,
    rate,
    rate_typed: Boolean(rate) && rateTyped && Boolean(form.typed?.rate),
    qty: form.kind === 'out' && !form.debtKind ? parseQty(form.typed?.qty) : null,
    // Debt modes only: a stage-3 form gives the same numbers as before.
    ...(form.debtKind ? { settle, interest } : {}),
    ...(loanTerms ?? {}),
  };
}

// Record → form ---------------------------------------------------------------------------

// A move that needs no «Получено» field: one currency, received as sent.
const plainMove = (record) => (record.to_currency ?? record.currency) === record.currency
  && (record.to_amount ?? record.amount) === record.amount;

// The form's kind for a stored record (plan 2.3): an expense «Расход», an income
// «Приход» with its category as the source; a move from «Шеф» → «Приход» with «Шеф дал»;
// a move from a money wallet into a person (not «Шеф») → «Выдать»; other moves —
// «Перевод». «Шеф дал» and «Выдать» have no «Получено», so a move with another currency
// or amount received opens as «Перевод» (every field stays visible and kept).
// Stage 5: a pay and a repay open in «Расход»; a refund in «Приход» with the source
// «Возврат от поставщика» (it has no category of its own), a borrow with «Заём».
// refs: { walletById, categoryByCode? }. → { kind: 'out'|'in'|'move'|'give', source? }
export function formKindOf(record, refs) {
  if (record.kind === 'out') return { kind: 'out' };
  if (record.kind === 'in' && record.debt === 'refund') {
    return { kind: 'in', source: refs?.categoryByCode?.in?.get('supplier_refund')?.id ?? record.category_id ?? null };
  }
  if (record.kind === 'in') return { kind: 'in', source: record.category_id ?? null };
  const from = refs?.walletById?.get(record.wallet_id) ?? null;
  const to = refs?.walletById?.get(record.to_wallet_id) ?? null;
  if (plainMove(record) && from?.boss && to && !to.boss && to.kind !== 'car') return { kind: 'in', source: BOSS_SOURCE };
  if (plainMove(record) && from?.kind === 'money' && to?.kind === 'person' && !to.boss) return { kind: 'give' };
  return { kind: 'move' };
}

// Form fields for an edit (mode 'edit': the record's date; the rate kept as typed text
// only when it is not the rate on the record's date in «Курсы», plan 2.3), for
// «Повторить» (mode 'repeat': today, today's rate, plan 2.3 / D8) or for a preset of
// js/drafts.js (mode 'new': the preset's date, else today). rateOnDate(currency, date) →
// rate row or null (without the record's own exchange row). Stage 5: the debt mode
// (debtKind), settle / settle_currency (typed.settle only in another currency than the
// debt's), a repay's «Основной долг» (typed.principal) and «в т. ч. проценты»
// (typed.interest; interestTyped: an edit and «Повторить» keep the stored value, a preset's
// interest follows the date until typed), loan_id, and the «Отдать до» of a credit (an
// edit only: «Повторить» never copies it, §6.3). Fields the RecordDraft has no place for
// (import_ref, deletion) are not taken. Stage 6 (plan §3.1, §5.2): a payment of a template
// keeps template_id and period in an edit and in a preset («Оплатить»), «Повторить» drops
// them (only a record that has them gets the keys); a record of a car opens with the car
// wallet as it is (the form's car modes), the car_id of «Получили машину» too.
export function formFromRecord(record, refs, { mode = 'edit', today, rateOnDate = () => null } = {}) {
  const { kind, source = null } = formKindOf(record, refs);
  const boss = source === BOSS_SOURCE;
  const toCurrency = record.to_currency ?? record.currency;
  const ownRate = needsRate({ kind: record.kind, currency: record.currency, to_currency: toCurrency });
  let rate = '';
  if (mode === 'edit' && ownRate && record.rate && rateOnDate(record.currency, record.date)?.rate !== record.rate) {
    rate = typedRate(record.rate);
  }
  const knownTag = (id) => refs?.tagById ? refs.tagById.has(id) : true;
  const debtKind = DEBT_MODE_SET.has(record.debt) && (kind === 'out' || kind === 'in') ? record.debt : null;
  const loanCurrency = record.loan_id ? refs?.loanById?.get(record.loan_id)?.currency ?? null : null;
  let settleCurrency = null;
  if (debtKind === 'repay') settleCurrency = record.settle_currency ?? loanCurrency ?? record.currency ?? 'KGS';
  else if (debtKind) settleCurrency = record.settle_currency ?? record.currency ?? 'KGS';
  const positive = (value) => (Number.isSafeInteger(value) && value > 0 ? typedAmount(value) : '');
  let principal = '';
  if (debtKind === 'repay') {
    const sameCurrency = settleCurrency === record.currency;
    const value = Number.isSafeInteger(record.settle) ? record.settle
      : sameCurrency && Number.isSafeInteger(record.amount) ? record.amount - (record.interest ?? 0) : 0;
    principal = positive(value);
  }
  const fields = {
    kind,
    source,
    debt: record.debt === 'credit',
    date: mode === 'edit' || (mode === 'new' && record.date) ? record.date : today,
    currency: record.currency ?? 'KGS',
    to_currency: kind === 'move' ? toCurrency : record.currency ?? 'KGS',
    typed: {
      amount: typedAmount(record.amount),
      to_amount: kind === 'move' && !plainMove(record) ? typedAmount(record.to_amount) : '',
      qty: kind === 'out' && !debtKind ? typedQty(record.qty) : '',
      rate,
    },
    wallet_id: boss ? record.to_wallet_id : record.wallet_id ?? null,
    to_wallet_id: kind === 'move' || kind === 'give' ? record.to_wallet_id ?? null : null,
    category_id: kind === 'out' && !debtKind ? record.category_id ?? null : null,
    party_id: kind === 'out' || (kind === 'in' && !boss) ? record.party_id ?? null : null,
    object_id: (kind === 'out' || (kind === 'in' && !boss)) && !debtKind ? record.object_id ?? null : null,
    car_id: (kind === 'out' || (kind === 'in' && !boss)) && !debtKind ? record.car_id ?? null : null,
    purpose_id: (kind === 'out' || (kind === 'in' && !boss)) && !debtKind ? record.purpose_id ?? null : null,
    tag_ids: (record.tag_ids ?? []).filter(knownTag),
    note: record.note ?? '',
  };
  // Stage 5: only the records that have them carry the debt fields (a stage-3 record
  // gives the same fields as before).
  if (debtKind) {
    Object.assign(fields, {
      debtKind,
      settle_currency: settleCurrency,
      interestTyped: debtKind === 'repay' && mode !== 'new',
      loan_id: debtKind === 'repay' || debtKind === 'borrow' ? record.loan_id ?? null : null,
      newLoan: null,
    });
    Object.assign(fields.typed, {
      settle: (debtKind === 'pay' || debtKind === 'refund') && settleCurrency !== record.currency ? positive(record.settle) : '',
      principal,
      interest: debtKind === 'repay' ? positive(record.interest) : '',
    });
  }
  if (record.debt === 'credit') fields.due_date = mode === 'edit' ? record.due_date ?? null : null;
  if (mode !== 'repeat' && record.template_id) Object.assign(fields, { template_id: record.template_id, period: record.period ?? null });
  return fields;
}

// Form → RecordDraft -------------------------------------------------------------------------

// The RecordDraft (plan 4.0) for the form's values. form: { id?, kind ('out'|'in'|'move'|
// 'give'), source, debt, date, currency, to_currency, amount, to_amount, rate, rate_typed,
// wallet_id, to_wallet_id, category_id, party_id, object_id, car_id, purpose_id, tag_ids,
// qty, note } — stage 5 adds debtKind ('pay'|'refund'|'borrow'|'repay'|null), settle,
// settle_currency, interest, loan_id, due_date (a credit), newLoan ({ interest, accrual,
// due_date } of a borrow that opens a loan) with rate_bp and fixed_amount (typedValues);
// amounts, rate and qty already integers. pending: Map of the ids the form
// gave to names typed in it (not yet in the database) → { name }; those go into new_names
// and their ids become null (saveDraft creates them in the record's transaction). A
// «за что» typed in the form belongs to the chosen category. Each kind sends only the
// fields the form shows for it, so an edit keeps the others as they are. Stage 6: an
// income sends its car_id («Получили машину»: the car, as its wallet); template_id and
// period go with the draft only when the form has them (a payment of a template).
export function buildDraft(form, { pending = new Map(), bossId = null } = {}) {
  const isNew = (id) => typeof id === 'string' && pending.has(id);
  const nameOf = (id) => ({ name: pending.get(id).name });
  const names = {};
  const takeParty = (id) => {
    if (!isNew(id)) return id ?? null;
    names.party = nameOf(id);
    return null;
  };
  const takePurpose = (id, categoryId) => {
    if (!isNew(id)) return id ?? null;
    names.purpose = { name: pending.get(id).name, category_id: categoryId ?? null };
    return null;
  };
  const tags = form.tag_ids ?? [];
  const newTags = tags.filter(isNew).map(nameOf);
  if (newTags.length) names.tags = newTags;
  const base = {
    date: form.date,
    currency: form.currency,
    amount: form.amount,
    rate: form.rate ?? null,
    rate_typed: form.rate_typed === true,
    tag_ids: tags.filter((id) => !isNew(id)),
    note: form.note ?? '',
  };
  let draft;
  if ((form.kind === 'out' && (form.debtKind === 'pay' || form.debtKind === 'repay'))
    || (form.kind === 'in' && form.source !== BOSS_SOURCE && (form.debtKind === 'refund' || form.debtKind === 'borrow'))) {
    draft = debtDraft(form, base, takeParty);
  } else if (form.kind === 'out') {
    const credit = Boolean(form.debt);
    draft = {
      ...base,
      kind: 'out',
      debt: credit ? 'credit' : null,
      wallet_id: credit ? null : form.wallet_id ?? null,
      category_id: form.category_id ?? null,
      party_id: takeParty(form.party_id),
      object_id: form.object_id ?? null,
      car_id: form.car_id ?? null,
      purpose_id: takePurpose(form.purpose_id, form.category_id),
      qty: form.qty ?? null,
    };
    // «Отдать до» of a credit (stage 5); a paid expense has none.
    if (credit) draft.due_date = form.due_date ?? null;
  } else if (form.kind === 'in' && form.source === BOSS_SOURCE) {
    // «Шеф дал»: a move from «Шеф» into the chosen wallet (SPEC §4.2).
    draft = {
      ...base, kind: 'move', debt: null, wallet_id: bossId, to_wallet_id: form.wallet_id ?? null, to_currency: form.currency, to_amount: form.amount,
    };
  } else if (form.kind === 'in') {
    draft = {
      ...base,
      kind: 'in',
      debt: null,
      wallet_id: form.wallet_id ?? null,
      category_id: form.source ?? null,
      party_id: takeParty(form.party_id),
      object_id: form.object_id ?? null,
      car_id: form.car_id ?? null,
      purpose_id: takePurpose(form.purpose_id, null),
    };
  } else if (form.kind === 'give') {
    // «Выдать»: a move from a wallet into a person, one currency, received as sent.
    const toWallet = isNew(form.to_wallet_id) ? null : form.to_wallet_id ?? null;
    if (isNew(form.to_wallet_id)) names.person = nameOf(form.to_wallet_id);
    draft = {
      ...base, kind: 'move', debt: null, wallet_id: form.wallet_id ?? null, to_wallet_id: toWallet, to_currency: form.currency, to_amount: form.amount,
    };
  } else {
    draft = {
      ...base,
      kind: 'move',
      debt: null,
      wallet_id: form.wallet_id ?? null,
      to_wallet_id: form.to_wallet_id ?? null,
      to_currency: form.to_currency ?? form.currency,
      to_amount: form.to_amount ?? null,
    };
  }
  if (form.id) draft.id = form.id;
  if (form.template_id) Object.assign(draft, { template_id: form.template_id, period: form.period ?? null });
  if (Object.keys(names).length) draft.new_names = names;
  return draft;
}

// The RecordDraft of a debt mode (stage-5 plan §3.1, §5.2). Category, object, «за что»,
// car and qty are the app's for these (the ledger ignores them): not sent. A pay or a
// refund: кто, settle in settle_currency (in the debt's own currency settle = amount); a
// repay: the loan, settle = «Основной долг», interest (the ledger takes the кто and
// settle_currency from the loan); a borrow: an existing loan, or new_loan with the terms
// typed in the form (кто, currency and date are the record's).
function debtDraft(form, base, takeParty) {
  const common = { ...base, kind: form.kind, debt: form.debtKind, wallet_id: form.wallet_id ?? null };
  if (form.debtKind === 'pay' || form.debtKind === 'refund') {
    return {
      ...common, party_id: takeParty(form.party_id), settle: form.settle ?? null, settle_currency: form.settle_currency ?? form.currency,
    };
  }
  if (form.debtKind === 'repay') {
    return {
      ...common, loan_id: form.loan_id ?? null, settle: form.settle ?? null, interest: form.interest ?? null,
    };
  }
  const draft = { ...common, party_id: takeParty(form.party_id), loan_id: form.newLoan ? null : form.loan_id ?? null };
  if (form.newLoan) {
    const terms = form.newLoan;
    draft.new_loan = {
      interest: terms.interest ?? 'none',
      rate_bp: terms.interest === 'month' ? form.rate_bp ?? null : null,
      accrual: terms.interest === 'month' ? terms.accrual ?? 'days' : null,
      fixed_amount: terms.interest === 'fixed' ? form.fixed_amount ?? null : null,
      due_date: terms.due_date ?? null,
      note: '',
    };
  }
  return draft;
}
