// New record — the stage-1 prototype of SPEC §6.2 (the reference for docs/design/).
// It reads the demo data and never writes: saving arrives in stage 3 with ledger.js,
// «Сохранить» only says so. Ranking of chips here is a draft for the look; stage 3
// moves it into tested pure functions.
//
// Layout: header (✕ · «Оплачено | В долг» · date, then the four kinds), the amount
// with currency chips and the wallet chip, the chips of the kind (Недавние and Кто
// for an expense), then the details card; at the bottom a dock with the own keypad
// (open on entry) and «Сохранить», always visible. A chip tap folds the keypad, a
// tap on an amount opens it for that amount.
import { PURPOSE_CODES, SERVICE_CATEGORY_CODES, db } from '../db.js';
import { shortName } from '../dict.js';
import {
  CURRENCIES, RATE_ONE, addDays, amountInWords, computeRates, currencyInfo, daysBetween, formatDate, formatMoney, formatRate, parseAmount,
  parseRate, todayIso,
} from '../money.js';
import { chip, chipGroup, fitRows, groupAction, moreChip } from '../ui/chips.js';
import { el } from '../ui/dom.js';
import { backButton } from '../ui/form.js';
import { createKeypad, displayTyped, pressKey } from '../ui/keypad.js';
import { openPicker } from '../ui/picker.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';

const KINDS = [
  { key: 'out', label: 'Расход' },
  { key: 'in', label: 'Приход' },
  { key: 'move', label: 'Перевод' },
  { key: 'give', label: 'Выдать' },
];
const RECENT_CHIPS = 4;
const WHO_CHIPS = 5;
const OBJECT_CHIPS = 4;
const PURPOSE_CHIPS = 6;
const TAG_CHIPS = 5;
const PAIR_CHIPS = 3;
const PEOPLE_CHIPS = 5;
const WALLET_CHIPS = 5;
const CURRENCY_CHIPS = 2; // сом and the wallet's latest other one; the rest under «Ещё…» (fits 360 px with the wallet chip)
const RECORDS_READ = 800; // newest by number: enough for chips, cheap with 50 000 records
const WINDOW_MS = 60 * 86400000; // «частые» — over the last 60 days of entry
const WORDS_FROM_KGS = 100000 * 100; // amount in words from 100 000 сом
const STALE_RATE_DAYS = 31;
const IN_SOURCE_CODES = ['accounting', 'loan', 'supplier_refund', 'other_income'];
const BOSS_SOURCE = 'boss';
const SAVE_LATER = 'Запись появится на этапе 3';

const LEGAL_FORM = /^(осоо|ооо|ип|оао|зао|общество с ограниченной ответственностью|индивидуальный предприниматель)\s+/i;
const PENCIL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name, 'ru');
// Chips show a party without its legal form; the full name stays in the title.
const partyLabel = (name) => shortName(name).replace(LEGAL_FORM, '').replace(/^[«"„“](.*)[»"“”]$/, '$1');

// Unique keys in entry order, newest first (records come newest first).
function recentKeys(records, keyOf, limit) {
  const keys = [];
  for (const record of records) {
    const key = keyOf(record);
    if (key == null || keys.includes(key)) continue;
    keys.push(key);
    if (keys.length >= limit) break;
  }
  return keys;
}

// Frequency over the window by entry, then freshness. The newest one always stays
// in, so the combination just entered can be repeated at once.
function frequentKeys(records, keyOf, limit, cutoff) {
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

export function renderNewRecord({ view, params, isCurrent }) {
  const today = todayIso();
  const askedKind = params?.get('kind');
  const state = {
    kind: KINDS.some((kind) => kind.key === askedKind) ? askedKind : 'out',
    debt: false,
    date: today,
    typed: { amount: '', to_amount: '', qty: '', rate: '' },
    target: 'amount',
    keypadOpen: true,
    currency: 'KGS',
    to_currency: 'KGS',
    wallet_id: null,
    walletManual: false,
    to_wallet_id: null,
    category_id: null,
    party_id: null,
    object_id: null,
    car_id: null,
    purpose_id: null,
    tag_ids: [],
    source: null,
    note: '',
    categoryOpen: false,
    flash: null,
  };
  // Names created in this form. Stage 1 keeps them only here: nothing is written.
  const created = { parties: [], purposes: [], tags: [], people: [] };
  let refs = null;

  // Skeleton first: the window shows at once, the chips fill in when the data is read.
  const modeBox = el('div', { class: 'nr-mode-slot' });
  const dateButton = el('button', { class: 'nr-date', type: 'button', 'data-testid': 'date-pill', onClick: openDateSheet });
  const kindsBar = el('div', { class: 'segments nr-kinds', role: 'radiogroup', 'aria-label': 'Вид записи', 'data-no-swipe': true });
  const head = el('header', { class: 'nr-head' },
    el('div', { class: 'nr-top' }, backButton('#/', { modal: true }), modeBox, dateButton),
    kindsBar);
  const moneyBlock = el('section', { class: 'nr-money', 'aria-label': 'Сумма' });
  const quick = el('div', { class: 'nr-quick' });
  const details = el('div', { class: 'nr-details' });
  const noteInput = el('input', {
    class: 'input nr-note',
    type: 'text',
    placeholder: 'Заметка',
    autocomplete: 'off',
    enterKeyHint: 'done',
    'aria-label': 'Заметка',
    'data-testid': 'note',
    onInput: () => { state.note = noteInput.value; },
    onFocus: () => {
      // The system keyboard takes over: the own pad folds.
      if (!state.keypadOpen) return;
      state.keypadOpen = false;
      renderMoney();
      renderDock();
    },
    onKeydown: (event) => {
      if (event.key === 'Enter') noteInput.blur();
    },
  });
  const keypad = createKeypad({ onKey: press });
  const saveButton = el('button', { class: 'button button-primary button-save nr-save', type: 'button', 'data-testid': 'save', onClick: save });
  const dock = el('div', { class: 'nr-dock' }, keypad, saveButton);
  view.replaceChildren(head, moneyBlock, quick, details, dock);
  attachKindSwipe();
  renderAll();

  loadRefs().then((loaded) => {
    if (!isCurrent()) return;
    refs = loaded;
    applyKindDefaults();
    renderAll();
  });

  // Hardware keys type too (a Mac, the tests); never while a field or sheet has them.
  function onKeydown(event) {
    if (!state.keypadOpen || event.metaKey || event.ctrlKey || event.altKey) return;
    if (document.querySelector('dialog[open]') || event.target.closest?.('input, textarea, select')) return;
    const key = event.key === 'Backspace' ? '⌫' : event.key === '.' ? ',' : event.key;
    if (!/^[0-9,⌫]$/.test(key)) return;
    event.preventDefault();
    press(key);
  }
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', fit);

  return () => {
    document.removeEventListener('keydown', onKeydown);
    window.removeEventListener('resize', fit);
  };

  // Data -------------------------------------------------------------------------

  async function loadRefs() {
    const [records, wallets, categories, parties, objects, purposes, tags, rates, loans] = await Promise.all([
      db.records.orderBy('number').reverse().limit(RECORDS_READ).toArray(),
      db.wallets.toArray(),
      db.categories.toArray(),
      db.parties.toArray(),
      db.objects.toArray(),
      db.purposes.toArray(),
      db.tags.toArray(),
      db.rates.toArray(),
      db.loans.toArray(),
    ]);
    const live = records.filter((record) => !record.deleted_at);
    const walletById = new Map(wallets.map((row) => [row.id, row]));
    const categoryById = new Map(categories.map((row) => [row.id, row]));
    const isCar = (id) => walletById.get(id)?.kind === 'car';
    const isService = (id) => SERVICE_CATEGORY_CODES.includes(categoryById.get(id)?.code);
    const usableWallets = wallets.filter((row) => !row.archived && row.kind !== 'car').sort(byPosition);
    const boss = wallets.find((row) => row.boss) ?? null;
    const isPerson = (id) => walletById.get(id)?.kind === 'person' && !walletById.get(id)?.boss;
    return {
      live,
      cutoff: Date.now() - WINDOW_MS,
      walletById,
      categoryById,
      partyById: new Map(parties.map((row) => [row.id, row])),
      objectById: new Map(objects.map((row) => [row.id, row])),
      purposeById: new Map(purposes.map((row) => [row.id, row])),
      tagById: new Map(tags.map((row) => [row.id, row])),
      wallets: usableWallets,
      boss,
      people: usableWallets.filter((row) => row.kind === 'person' && !row.boss),
      cars: wallets.filter((row) => row.kind === 'car' && !row.archived).sort(byPosition),
      outCategories: categories.filter((row) => row.kind === 'out' && !row.archived && !SERVICE_CATEGORY_CODES.includes(row.code)).sort(byPosition),
      inSources: IN_SOURCE_CODES.map((code) => categories.find((row) => row.kind === 'in' && row.code === code && !row.archived)).filter(Boolean),
      parties: parties.filter((row) => !row.archived),
      objects: objects.slice().sort(byPosition),
      // «Разница по бартеру» is set by the app itself (SPEC §5), never offered.
      purposes: purposes.filter((row) => !row.archived && row.code !== PURPOSE_CODES.barterDifference),
      tags: tags.filter((row) => !row.archived),
      rates: rates.slice().sort((a, b) => a.date.localeCompare(b.date) || a.created_at.localeCompare(b.created_at)),
      loans,
      // Expenses that make chips: paid or bought in debt, no service categories, no cars.
      expenses: live.filter((row) => row.kind === 'out' && (!row.debt || row.debt === 'credit') && !isService(row.category_id) && !isCar(row.wallet_id)),
      // Incomes of the source chips (a borrow carries the «Заём» category, a refund of an advance none).
      incomes: live.filter((row) => row.kind === 'in' && row.debt !== 'refund' && IN_SOURCE_CODES.includes(categoryById.get(row.category_id)?.code)),
      bossIns: live.filter((row) => row.kind === 'move' && boss && row.wallet_id === boss.id),
      gives: live.filter((row) => row.kind === 'move' && isPerson(row.to_wallet_id) && !isCar(row.wallet_id)),
      moves: live.filter((row) => row.kind === 'move' && !isCar(row.wallet_id) && !isCar(row.to_wallet_id)
        && !(boss && row.wallet_id === boss.id) && !isPerson(row.to_wallet_id)),
    };
  }

  function wallet(id) { return refs?.walletById.get(id) ?? created.people.find((row) => row.id === id) ?? null; }
  function category(id = state.category_id) { return refs?.categoryById.get(id) ?? null; }
  function party(id) { return refs?.partyById.get(id) ?? created.parties.find((row) => row.id === id) ?? null; }
  function object(id) { return refs?.objectById.get(id) ?? null; }
  function purpose(id) { return refs?.purposeById.get(id) ?? created.purposes.find((row) => row.id === id) ?? null; }
  function tag(id) { return refs?.tagById.get(id) ?? created.tags.find((row) => row.id === id) ?? null; }
  function usable(id) { return Boolean(id && refs?.wallets.some((row) => row.id === id)); }

  // The rate of a currency on a date: the latest date ≤ d, then the latest entered (SPEC §4.1).
  function rateRowOn(currency, date) {
    let best = null;
    for (const row of refs?.rates ?? []) {
      if (row.currency === currency && row.date <= date) best = row;
    }
    return best;
  }

  function lastWallet(records, field = 'wallet_id') {
    return records.find((row) => usable(row[field]))?.[field] ?? null;
  }

  // Defaults of a kind: the last wallet and, for an income, the last source (SPEC §6.2).
  function applyKindDefaults() {
    if (!refs) return;
    const fallback = refs.wallets.find((row) => row.kind === 'money')?.id ?? null;
    if (!state.walletManual) {
      const fromKind = {
        out: () => lastWallet(refs.expenses),
        in: () => lastWallet([...refs.incomes, ...refs.bossIns.map((row) => ({ ...row, wallet_id: row.to_wallet_id }))].sort((a, b) => b.number - a.number)),
        move: () => lastWallet(refs.moves),
        give: () => lastWallet(refs.gives),
      }[state.kind];
      state.wallet_id = fromKind() ?? (usable(state.wallet_id) ? state.wallet_id : fallback);
    }
    if (state.kind === 'in' && !state.source) {
      const lastIncome = refs.incomes[0];
      const lastBoss = refs.bossIns[0];
      if (lastBoss && (!lastIncome || lastBoss.number > lastIncome.number)) state.source = BOSS_SOURCE;
      else state.source = lastIncome?.category_id ?? refs.inSources[0]?.id ?? null;
      applySource(state.source);
    }
  }

  // Derived values ------------------------------------------------------------------

  function amountMinor() { return parseAmount(state.typed.amount) ?? 0; }
  function isMove() { return state.kind === 'move'; }
  function isExchange() { return isMove() && state.to_currency !== state.currency; }
  function sameCurrencyMove() { return isMove() && !isExchange(); }

  function toAmountMinor() {
    if (sameCurrencyMove() && !state.typed.to_amount) return amountMinor();
    return parseAmount(state.typed.to_amount) ?? 0;
  }

  // Whether the record needs a rate of its own currency (an exchange with som gets it
  // from the two amounts).
  function needsRate() { return state.currency !== 'KGS' && !(isExchange() && state.to_currency === 'KGS'); }

  function rateInfo() {
    if (state.currency === 'KGS') return { rate: RATE_ONE };
    if (state.typed.rate) return { rate: parseRate(state.typed.rate) || null, typed: true };
    const row = rateRowOn(state.currency, state.date);
    if (!row) return { rate: null };
    return { rate: row.rate, from: row.date === state.date ? null : row.date, stale: daysBetween(row.date, state.date) > STALE_RATE_DAYS };
  }

  function rates() {
    const { rate } = rateInfo();
    return computeRates({
      currency: state.currency,
      amount: amountMinor(),
      rate: needsRate() ? rate : null,
      toCurrency: isMove() ? state.to_currency : null,
      toAmount: isMove() ? toAmountMinor() : null,
    });
  }

  // What is still missing for «Сохранить» (SPEC §7.2 «Нельзя сохранить», the form part).
  function missing() {
    if (!(amountMinor() > 0)) return { field: 'amount', hint: 'Введите сумму' };
    if (state.kind === 'out') {
      const cat = category();
      if (!cat) return { field: 'category', hint: 'Выберите категорию' };
      if (cat.party_required && !state.party_id) return { field: 'party', hint: 'Выберите, кому' };
      if (cat.car_field && !state.car_id) return { field: 'object', hint: 'Выберите машину' };
      if (cat.object_rule === 'required' && !state.object_id) return { field: 'object', hint: 'Выберите объект' };
      if (!state.debt && !state.wallet_id) return { field: 'wallet', hint: 'Выберите кошелёк' };
    } else if (state.kind === 'in') {
      if (!state.source) return { field: 'source', hint: 'Выберите, откуда деньги' };
      if (category(state.source)?.party_required && !state.party_id) return { field: 'party', hint: 'Выберите, от кого' };
      if (!state.wallet_id) return { field: 'wallet', hint: 'Выберите кошелёк' };
    } else if (state.kind === 'give') {
      if (!state.wallet_id) return { field: 'wallet', hint: 'Выберите, откуда' };
      if (!state.to_wallet_id) return { field: 'person', hint: 'Выберите, кому выдать' };
    } else {
      if (!state.wallet_id) return { field: 'wallet', hint: 'Выберите, откуда' };
      if (!state.to_wallet_id) return { field: 'to_wallet', hint: 'Выберите, куда' };
      if (state.wallet_id === state.to_wallet_id && !isExchange()) return { field: 'to_wallet', hint: 'Откуда и куда совпадают' };
      if (!(toAmountMinor() > 0)) return { field: 'to_amount', hint: 'Введите, сколько получено' };
    }
    if (needsRate() && !rateInfo().rate) return { field: 'rate', hint: 'Введите курс' };
    return null;
  }

  // Actions ---------------------------------------------------------------------------

  function press(key) {
    const target = state.target;
    const options = target === 'qty' ? { decimals: 3 } : target === 'rate' ? { decimals: 4, maxWhole: 6 } : undefined;
    state.typed[target] = pressKey(state.typed[target], key, options);
    if (state.flash === target) state.flash = null;
    renderMoney();
    if (target === 'qty') renderDetails();
    renderDock();
    // The amount in words may wrap to another line while typing.
    fit();
  }

  function openKeypad(target) {
    state.target = target;
    state.keypadOpen = true;
    if (state.flash === target) state.flash = null;
    document.activeElement?.blur?.();
    renderAll();
    if (target === 'amount' || target === 'rate') view.scrollTo({ top: 0 });
    else reveal(view.querySelector(`[data-target="${target}"]`));
  }

  // The first tap on a chip folds the keypad and counts as the choice (SPEC §6.2).
  function choose(apply) {
    return () => {
      apply();
      state.keypadOpen = false;
      state.flash = null;
      renderAll();
    };
  }

  function setKind(kind) {
    if (!kind || kind === state.kind) return;
    Object.assign(state, {
      kind, debt: false, category_id: null, party_id: null, object_id: null, car_id: null, purpose_id: null, tag_ids: [], source: null,
      to_wallet_id: null, to_currency: state.currency, categoryOpen: false, flash: null, walletManual: false,
    });
    state.typed.to_amount = '';
    state.typed.qty = '';
    if (state.target !== 'rate') state.target = 'amount';
    if (!state.typed.amount) state.keypadOpen = true;
    applyKindDefaults();
    renderAll();
  }

  function setDate(date) {
    state.date = date;
    renderAll();
  }

  // A recent combination: who, object, for what, with its category and wallet. A
  // wallet chosen by hand stays (SPEC §6.2); tags are not taken.
  function applyCombo(record) {
    state.category_id = record.category_id;
    state.party_id = record.party_id;
    state.object_id = record.object_id;
    state.car_id = record.car_id;
    state.purpose_id = record.purpose_id;
    if (!state.walletManual && usable(record.wallet_id)) state.wallet_id = record.wallet_id;
    state.categoryOpen = false;
  }

  // «Кто»: their last category, object, for what and wallet; no history — categories open.
  function applyParty(partyId) {
    const last = refs.expenses.find((row) => row.party_id === partyId);
    if (last) {
      applyCombo(last);
      return;
    }
    Object.assign(state, { party_id: partyId, category_id: null, object_id: null, car_id: null, purpose_id: null, categoryOpen: true });
  }

  function applySource(source) {
    state.source = source;
    state.party_id = null;
    state.object_id = null;
    state.purpose_id = null;
    if (source !== BOSS_SOURCE && category(source)?.code === 'accounting') {
      state.party_id = refs.parties.find((row) => row.norm === 'бухгалтерия')?.id ?? null;
    }
  }

  function chooseWallet(field, title) {
    const items = [...refs.wallets, ...created.people].map((row) => ({
      id: row.id, label: row.name, group: row.kind === 'person' ? 'Люди' : null,
    }));
    openPicker({ title, items, selectedId: state[field] }).then((id) => {
      if (!id || typeof id !== 'string') return;
      state[field] = id;
      if (field === 'wallet_id') state.walletManual = true;
      renderAll();
    });
  }

  function chooseCurrency(field) {
    const items = CURRENCIES.map((row) => ({ id: row.code, label: `${row.name}, ${row.symbol}` }));
    openPicker({ title: 'Валюта', items, selectedId: state[field] }).then((code) => {
      if (!code || typeof code !== 'string') return;
      setCurrency(field, code);
      renderAll();
    });
  }

  function setCurrency(field, code) {
    state[field] = code;
    if (field === 'currency') state.typed.rate = '';
    if (field === 'to_currency' || sameCurrencyMove()) state.typed.to_amount = '';
  }

  // A name from the full list or a new one typed in the search. Stage 1 keeps a new
  // name in the form only.
  function pickName({ title, items, list, createLabel = 'Добавить', makeRow }) {
    return openPicker({ title, items, canCreate: true, createLabel, autofocus: true }).then((result) => {
      if (!result) return null;
      if (typeof result === 'string') return result;
      const row = { id: `new-${crypto.randomUUID()}`, ...makeRow(result.create.trim()) };
      created[list].push(row);
      return row.id;
    });
  }

  function chooseParty(title = 'Кто') {
    const items = [...refs.parties, ...created.parties].map((row) => ({ id: row.id, label: row.name })).sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    pickName({ title, items, list: 'parties', makeRow: (name) => ({ name }) }).then((id) => {
      if (!id) return;
      if (state.kind === 'out') applyParty(id);
      else state.party_id = id;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function chooseObject() {
    const items = refs.objects.map((row) => ({ id: row.id, label: row.name, group: row.status === 'done' ? 'Завершённые' : null }));
    openPicker({ title: 'Объект', items, selectedId: state.object_id }).then((id) => {
      if (!id || typeof id !== 'string') return;
      state.object_id = id;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function chooseCar() {
    const items = refs.cars.map((row) => ({ id: row.id, label: row.car?.title ?? row.name, sub: row.car?.plate_vin }));
    openPicker({ title: 'Машина', items, selectedId: state.car_id }).then((id) => {
      if (!id || typeof id !== 'string') return;
      state.car_id = id;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function purposeCategories() {
    // A refund from a supplier takes «за что» of the expense categories (SPEC §5).
    return state.kind === 'in' ? refs.outCategories : refs.outCategories.filter((row) => !state.category_id || row.id === state.category_id);
  }

  function choosePurpose() {
    const categories = purposeCategories();
    const ids = new Set(categories.map((row) => row.id));
    const items = [...refs.purposes, ...created.purposes]
      .filter((row) => ids.has(row.category_id) || (!row.category_id && !state.category_id))
      .map((row) => ({ id: row.id, label: row.name, group: categories.length > 1 ? category(row.category_id)?.short : null }));
    pickName({
      title: 'За что', items, list: 'purposes', createLabel: 'Новое', makeRow: (name) => ({ name, category_id: state.category_id }),
    }).then((id) => {
      if (!id) return;
      setPurpose(id);
      state.keypadOpen = false;
      renderAll();
    });
  }

  // «За что» of another category changes the category, except a refund (SPEC §8.1).
  function setPurpose(id) {
    state.purpose_id = id;
    const owner = purpose(id)?.category_id;
    if (state.kind === 'out' && owner && owner !== state.category_id) {
      state.category_id = owner;
      state.categoryOpen = false;
    }
  }

  function chooseTag() {
    const items = [...refs.tags, ...created.tags].map((row) => ({ id: row.id, label: row.name }));
    pickName({ title: 'Метка', items, list: 'tags', createLabel: 'Новая метка', makeRow: (name) => ({ name: name.slice(0, 30) }) }).then((id) => {
      if (!id) return;
      if (!state.tag_ids.includes(id)) state.tag_ids.push(id);
      state.keypadOpen = false;
      renderAll();
    });
  }

  function choosePerson() {
    const items = [...refs.people, ...created.people].map((row) => ({ id: row.id, label: row.name }));
    pickName({ title: 'Кому выдать', items, list: 'people', createLabel: 'Добавить человека', makeRow: (name) => ({ name, kind: 'person' }) }).then((id) => {
      if (!id) return;
      state.to_wallet_id = id;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function openDateSheet() {
    const yesterday = addDays(today, -1);
    const other = state.date !== today && state.date !== yesterday;
    const input = el('input', {
      class: 'date-input',
      type: 'date',
      max: today,
      value: state.date,
      'aria-label': 'Другая дата',
      'data-testid': 'date-input',
      onClick: () => {
        try { input.showPicker?.(); } catch { /* iOS opens its wheel by itself */ }
      },
      onChange: () => {
        const value = input.value;
        if (!value) return;
        // Any past date, never a future one (SPEC §6.2, §7.2).
        if (value > today) {
          toast('Будущую дату выбрать нельзя');
          input.value = state.date;
          return;
        }
        sheet.close(value);
      },
    });
    const option = (value, label) => el('button', {
      class: `nr-date-option${state.date === value ? ' selected' : ''}`, type: 'button', onClick: () => sheet.close(value),
    }, el('span', { class: 'nr-date-label' }, label), el('span', { class: 'nr-date-value' }, formatDate(value)));
    const sheet = openSheet({
      title: 'Дата записи',
      onClose: (value) => {
        if (value) setDate(value);
      },
      body: el('div', { class: 'nr-date-options' },
        option(today, 'Сегодня'),
        option(yesterday, 'Вчера'),
        el('label', { class: `nr-date-option nr-date-other${other ? ' selected' : ''}` },
          el('span', { class: 'nr-date-label' }, 'Другая дата'),
          el('span', { class: 'nr-date-value' }, other ? formatDate(state.date) : 'любая прошлая'),
          input),
        el('p', { class: 'nr-date-note' }, 'Записи задним числом вводятся здесь же, курс берётся на дату записи.')),
    });
  }

  function save() {
    const gap = missing();
    if (gap) {
      // Shows what is missing instead of doing nothing.
      if (gap.field === 'amount' || gap.field === 'rate' || gap.field === 'to_amount') {
        state.flash = gap.field;
        openKeypad(gap.field);
        return;
      }
      state.flash = gap.field;
      state.keypadOpen = false;
      if (gap.field === 'category') state.categoryOpen = true;
      renderAll();
      reveal(view.querySelector(`[data-field="${gap.field}"]`));
      return;
    }
    toast(SAVE_LATER);
  }

  // Keeps a node above the dock (the keypad and «Сохранить» cover the bottom).
  function reveal(node) {
    if (!node) return;
    requestAnimationFrame(() => {
      const dockTop = dock.getBoundingClientRect().top;
      const viewTop = view.getBoundingClientRect().top;
      const box = node.getBoundingClientRect();
      if (box.bottom > dockTop - 8) view.scrollTop += box.bottom - dockTop + 16;
      else if (box.top < viewTop) view.scrollTop -= viewTop - box.top + 8;
    });
  }

  // The kinds flip with a swipe over them (SPEC §6.2); elsewhere a swipe closes the form.
  function attachKindSwipe() {
    let start = null;
    kindsBar.addEventListener('touchstart', (event) => {
      const touch = event.touches[0];
      start = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
    }, { passive: true });
    kindsBar.addEventListener('touchend', (event) => {
      if (!start) return;
      const touch = event.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      start = null;
      if (Math.abs(dx) < 36 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      const index = KINDS.findIndex((kind) => kind.key === state.kind) + (dx < 0 ? 1 : -1);
      setKind(KINDS[index]?.key);
    });
  }

  // Rendering -------------------------------------------------------------------------

  function renderAll() {
    renderHead();
    renderMoney();
    renderQuick();
    renderDetails();
    renderDock();
    fit();
  }

  // The kind's chips stay above the open keypad (SPEC §6.2): a second row that would
  // slide under it is dropped. The dock is sticky, its top does not move with the
  // scroll, so the bound is taken as if the form were scrolled to the top.
  function fit() {
    fitRows(quick, state.keypadOpen ? dock.getBoundingClientRect().top - view.scrollTop : Infinity);
  }

  function renderHead() {
    modeBox.replaceChildren();
    if (state.kind === 'out') {
      const option = (debt, label) => el('button', {
        class: `nr-mode-option${state.debt === debt ? ' selected' : ''}`,
        type: 'button',
        role: 'radio',
        'aria-checked': String(state.debt === debt),
        'data-testid': debt ? 'mode-debt' : 'mode-paid',
        onClick: () => {
          state.debt = debt;
          if (state.flash === 'wallet') state.flash = null;
          renderAll();
        },
      }, label);
      modeBox.append(el('div', { class: 'nr-mode', role: 'radiogroup', 'aria-label': 'Оплата' }, option(false, 'Оплачено'), option(true, 'В долг')));
    }

    const yesterday = addDays(today, -1);
    const label = state.date === today ? 'Сегодня' : state.date === yesterday ? 'Вчера' : formatDate(state.date);
    dateButton.classList.toggle('past', state.date !== today);
    dateButton.setAttribute('aria-label', `Дата: ${label === formatDate(state.date) ? label : `${label}, ${formatDate(state.date)}`}`);
    dateButton.replaceChildren(el('span', {}, label));
    dateButton.insertAdjacentHTML('beforeend', CHEVRON);

    kindsBar.replaceChildren(...KINDS.map((kind) => el('button', {
      class: `segment${state.kind === kind.key ? ' selected' : ''}`,
      type: 'button',
      role: 'radio',
      'aria-checked': String(state.kind === kind.key),
      'data-testid': `kind-${kind.key}`,
      onClick: () => setKind(kind.key),
    }, kind.label)));
  }

  function amountBox({ target, typed, currency, label = null, sub = [], extra = null, testid, mirror = null }) {
    const info = currencyInfo(currency);
    const active = state.keypadOpen && state.target === target;
    const shown = typed ? displayTyped(typed) : mirror ?? '0';
    const size = shown.length > 12 ? ' size-s' : shown.length > 9 ? ' size-m' : '';
    const value = el('span', { class: `nr-amount-value${typed ? '' : ' empty'}${size}` },
      info?.symbolBefore && el('span', { class: 'nr-sym before' }, info.symbol),
      el('span', { class: 'nr-digits' }, shown),
      active && el('span', { class: 'nr-caret', 'aria-hidden': 'true' }),
      !info?.symbolBefore && el('span', { class: 'nr-sym after' }, info?.symbol ?? currency));
    const spoken = `${label ?? 'Сумма'}: ${typed ? formatMoney(parseAmount(typed) ?? 0, currency) : 'не введена'}`;
    return el('div', {
      class: `nr-amount-box${active ? ' active' : ''}${state.flash === target ? ' invalid' : ''}`, 'data-target': target, 'data-field': target,
    },
    label && el('div', { class: 'nr-amount-head' }, el('span', { class: 'nr-amount-label' }, label), extra),
    el('button', {
      class: 'nr-amount', type: 'button', 'data-testid': testid, 'aria-label': spoken, onClick: () => openKeypad(target),
    }, value),
    ...sub);
  }

  function rateLine() {
    if (!needsRate()) return null;
    const info = rateInfo();
    const active = state.keypadOpen && state.target === 'rate';
    const kgs = rates().amountKgs;
    let text;
    if (state.typed.rate || active) {
      // Before a digit is typed the rate in use stays, greyed: ≈ is still worked out
      // from it. A no-break space: a plain one is lost at the edge of a flex item.
      const shown = state.typed.rate ? displayTyped(state.typed.rate) : info.rate ? formatRate(info.rate) : '0';
      text = [el('span', {}, 'по\u00A0'), el('span', { class: `nr-rate-typed${state.typed.rate ? '' : ' empty'}` }, shown),
        active && el('span', { class: 'nr-caret small', 'aria-hidden': 'true' })];
    } else if (info.rate) {
      text = [`по ${formatRate(info.rate)}${info.from ? ` от ${formatDate(info.from)}` : ''}`];
    } else {
      text = [`Курс на ${formatDate(state.date)} — ввести`];
    }
    const warn = !state.typed.rate && !active && (!info.rate || info.stale);
    return el('button', {
      class: `nr-rate${warn ? ' warn' : ''}${active ? ' active' : ''}${state.flash === 'rate' ? ' invalid' : ''}`,
      type: 'button',
      'data-testid': 'rate',
      'data-target': 'rate',
      'aria-label': 'Курс',
      onClick: () => openKeypad('rate'),
    }, ...text, kgs > 0 && info.rate && el('span', { class: 'nr-rate-kgs' }, `\u00A0· ≈\u00A0${formatMoney(kgs, 'KGS')}`));
  }

  function wordsLine() {
    const amount = amountMinor();
    // By the som value: a foreign amount without a rate shows no words yet.
    const kgs = rates().amountKgs ?? (state.currency === 'KGS' ? amount : null);
    const show = amount > 0 && kgs != null && kgs >= WORDS_FROM_KGS;
    return el('p', { class: 'nr-words', 'data-testid': 'words' }, show ? amountInWords(amount, state.currency) : ' ');
  }

  // Currencies of the wallet: used ones, сом first; the rest under «Ещё…» (SPEC §6.2).
  function currencyChips(field, walletId) {
    const used = recentKeys(refs?.live ?? [], (row) => {
      if (row.wallet_id === walletId) return row.currency;
      if (row.to_wallet_id === walletId) return row.to_currency;
      return null;
    }, CURRENCIES.length);
    const codes = ['KGS', ...used.filter((code) => code !== 'KGS')].slice(0, CURRENCY_CHIPS);
    if (!codes.includes(state[field])) codes[codes.length - 1] = state[field];
    return [
      ...codes.map((code) => chip({
        label: symbolOf(code),
        selected: state[field] === code,
        testid: `${field === 'currency' ? 'cur' : 'to-cur'}-${code}`,
        ariaLabel: currencyInfo(code)?.name,
        onClick: () => {
          setCurrency(field, code);
          renderAll();
        },
      })),
      moreChip(() => chooseCurrency(field), { label: 'Ещё…', ariaLabel: 'Другие валюты', testid: `${field}-more` }),
    ];
  }

  // «из М-банк ▾» / «в Наличные ▾»; with no wallet yet «Откуда ▾» / «Куда ▾».
  function walletChip(field, prefix, testid) {
    const row = wallet(state[field]);
    const side = prefix === 'из' ? 'Откуда' : 'Куда';
    const node = el('button', {
      class: `chip nr-chip nr-wallet${state.flash === field || (field === 'to_wallet_id' && state.flash === 'to_wallet') ? ' invalid' : ''}`,
      type: 'button',
      'data-testid': testid,
      'data-field': field === 'wallet_id' ? 'wallet' : 'to_wallet',
      'aria-label': `${side}: ${row?.name ?? 'не выбрано'}`,
      onClick: () => chooseWallet(field, side),
    }, row && el('span', { class: 'nr-wallet-prefix' }, prefix), el('span', { class: 'nr-wallet-name' }, row?.name ?? side));
    node.insertAdjacentHTML('beforeend', CHEVRON);
    return node;
  }

  function renderMoney() {
    // The rate right under a foreign amount, the words (reserved line) last.
    const sub = [rateLine(), wordsLine()].filter(Boolean);
    const nodes = [amountBox({ target: 'amount', typed: state.typed.amount, currency: state.currency, sub, testid: 'amount' })];
    const row = el('div', { class: 'nr-money-row' }, el('div', { class: 'nr-currencies' }, ...currencyChips('currency', state.wallet_id)));
    const prefix = state.kind === 'in' ? 'в' : 'из';
    if (!(state.kind === 'out' && state.debt)) row.append(walletChip('wallet_id', prefix, 'wallet'));
    else row.append(el('span', { class: 'nr-debt-note' }, 'без кошелька'));
    nodes.push(row);

    if (isMove()) {
      const { rate: ownRate, toRate } = rates();
      const received = toAmountMinor();
      let note = ' ';
      let warn = false;
      if (isExchange()) {
        const foreign = state.to_currency === 'KGS' ? { code: state.currency, rate: ownRate } : { code: state.to_currency, rate: toRate };
        if (foreign.rate && received > 0) note = `курс ${symbolOf(foreign.code)} ${formatRate(foreign.rate)}`;
      } else if (state.typed.to_amount) {
        const fee = amountMinor() - received;
        if (fee > 0) note = `комиссия ${formatMoney(fee, state.currency)}`;
        else if (fee < 0) {
          note = 'получено больше, чем списано';
          warn = true;
        } else note = 'без комиссии';
      } else note = 'как списано; меньше — комиссия';
      nodes.push(amountBox({
        target: 'to_amount',
        typed: state.typed.to_amount,
        currency: state.to_currency,
        label: 'Получено',
        testid: 'to-amount',
        mirror: sameCurrencyMove() && !state.typed.to_amount ? displayTyped(state.typed.amount) || '0' : null,
        extra: walletChip('to_wallet_id', 'в', 'to-wallet'),
        sub: [el('p', { class: `nr-received-note${warn ? ' warn' : ''}` }, note)],
      }));
    }
    moneyBlock.replaceChildren(...nodes);
  }

  function renderQuick() {
    if (!refs) {
      quick.replaceChildren();
      return;
    }
    const groups = {
      out: quickOut,
      in: quickIn,
      move: quickMove,
      give: quickGive,
    }[state.kind]();
    quick.replaceChildren(...groups.filter(Boolean));
  }

  function quickOut() {
    const combos = frequentKeys(refs.expenses, (row) => `${row.party_id}|${row.object_id}|${row.car_id}|${row.purpose_id}|${row.category_id}`,
      RECENT_CHIPS, refs.cutoff);
    const recent = combos.map(({ record }) => {
      const who = party(record.party_id);
      const where = record.car_id ? wallet(record.car_id)?.name : object(record.object_id)?.name;
      const what = purpose(record.purpose_id)?.name;
      const cat = category(record.category_id);
      const label = who ? partyLabel(who.name) : what ?? cat?.short ?? '—';
      const subParts = who ? [where, what ?? cat?.short] : [where, what ? cat?.short : null];
      const from = wallet(record.wallet_id);
      // A payment from the boss's own bank is told apart; a chip with nothing else names its wallet.
      if (from?.boss || subParts.every((part) => !part)) subParts.push(from?.name);
      const selected = state.party_id === record.party_id && state.object_id === record.object_id && state.purpose_id === record.purpose_id
        && state.category_id === record.category_id && state.car_id === record.car_id;
      return chip({
        label, sub: subParts.filter(Boolean).map(shortName).join(' · ') || ' ', selected, testid: 'recent', onClick: choose(() => applyCombo(record)),
      });
    });
    const shownParties = new Set(combos.map(({ record }) => record.party_id));
    const whoIds = recentKeys(refs.expenses, (row) => (row.party_id && !shownParties.has(row.party_id) ? row.party_id : null), WHO_CHIPS);
    if (state.party_id && !whoIds.includes(state.party_id) && !shownParties.has(state.party_id)) whoIds.unshift(state.party_id);
    const who = whoIds.slice(0, WHO_CHIPS).map((id) => chip({
      label: partyLabel(party(id)?.name ?? ''), title: party(id)?.name, selected: state.party_id === id, testid: 'who',
      onClick: choose(() => applyParty(id)),
    }));
    return [
      recent.length > 0 && chipGroup({ label: 'Недавние', chips: recent, grid: true, testid: 'recents' }),
      chipGroup({
        label: 'Кто',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty(), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      }),
    ];
  }

  function quickIn() {
    const sources = [
      ...refs.inSources.map((row) => chip({
        label: row.name, selected: state.source === row.id, testid: `source-${row.code}`, onClick: choose(() => applySource(row.id)),
      })),
      refs.boss && chip({ label: 'Шеф дал', selected: state.source === BOSS_SOURCE, testid: 'source-boss', onClick: choose(() => applySource(BOSS_SOURCE)) }),
    ].filter(Boolean);
    const groups = [chipGroup({ label: 'Откуда деньги', chips: sources, testid: 'sources', field: 'source', invalid: state.flash === 'source' })];
    const source = category(state.source);
    if (state.source === BOSS_SOURCE) {
      groups.push(el('p', { class: 'nr-line' }, `Из кошелька «${refs.boss.name}» в «${wallet(state.wallet_id)?.name ?? '…'}», запишется в «Должны шефу».`));
    } else if (source && source.code !== 'accounting') {
      let ids;
      if (source.code === 'loan') ids = recentKeys(refs.loans.slice().reverse(), (row) => row.party_id, WHO_CHIPS);
      else if (source.code === 'supplier_refund') ids = recentKeys(refs.expenses, (row) => (category(row.category_id)?.party_required ? row.party_id : null), WHO_CHIPS);
      else ids = recentKeys(refs.incomes.filter((row) => row.category_id === source.id), (row) => row.party_id, WHO_CHIPS);
      if (state.party_id && !ids.includes(state.party_id)) ids.unshift(state.party_id);
      const who = ids.slice(0, WHO_CHIPS).map((id) => chip({
        label: partyLabel(party(id)?.name ?? ''), title: party(id)?.name, selected: state.party_id === id, testid: 'who',
        onClick: choose(() => { state.party_id = id; }),
      }));
      const loan = source.code === 'loan' && state.party_id ? refs.loans.find((row) => row.party_id === state.party_id) : null;
      groups.push(chipGroup({
        label: 'Кто дал',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty('Кто дал'), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      }));
      if (source.code === 'loan' && state.party_id) {
        groups.push(el('p', { class: 'nr-line' }, loan ? `Добавится к займу: ${partyLabel(party(state.party_id)?.name ?? '')}, ${loanTerms(loan)}` : 'Новый заём: условия — на этапе 5'));
      }
    }
    return groups;
  }

  function loanTerms(loan) {
    if (loan.interest === 'month') return `${String(loan.rate_bp / 100).replace('.', ',')} % в месяц`;
    if (loan.interest === 'fixed') return loan.fixed_amount ? `сверху ${formatMoney(loan.fixed_amount, loan.currency)}` : 'сумма сверху';
    return 'без процентов';
  }

  function quickMove() {
    const keys = recentKeys(refs.moves, (row) => `${row.wallet_id}|${row.currency}|${row.to_wallet_id}|${row.to_currency}`, PAIR_CHIPS);
    const pairs = keys.map((key) => {
      const [from, currency, to, toCurrency] = key.split('|');
      const fromName = wallet(from)?.name ?? '?';
      const toName = wallet(to)?.name ?? '?';
      const selected = state.wallet_id === from && state.to_wallet_id === to && state.currency === currency && state.to_currency === toCurrency;
      // «Наличные» / «→ Оптима · $», an exchange in one wallet: «Наличные» / «$ → сом».
      const money = currency === toCurrency ? symbolOf(currency) : `${symbolOf(currency)} → ${symbolOf(toCurrency)}`;
      return chip({
        label: fromName,
        sub: from === to ? money : `→ ${toName} · ${money}`,
        selected,
        testid: 'pair',
        onClick: choose(() => {
          Object.assign(state, { wallet_id: from, to_wallet_id: to, currency, to_currency: toCurrency, walletManual: true });
          state.typed.to_amount = '';
          state.typed.rate = '';
        }),
      });
    });
    return [pairs.length > 0 && chipGroup({ label: 'Недавние', chips: pairs, grid: true, testid: 'pairs' })];
  }

  function quickGive() {
    const order = recentKeys(refs.gives, (row) => row.to_wallet_id, PEOPLE_CHIPS);
    const people = [...refs.people, ...created.people].sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    }).slice(0, PEOPLE_CHIPS);
    if (state.to_wallet_id && !people.some((row) => row.id === state.to_wallet_id)) people.unshift(wallet(state.to_wallet_id));
    return [chipGroup({
      label: 'Кому',
      chips: people.map((row) => chip({
        label: row.name, selected: state.to_wallet_id === row.id, testid: 'person', onClick: choose(() => { state.to_wallet_id = row.id; }),
      })),
      action: groupAction('+ Человек', () => choosePerson(), { testid: 'person-add', ariaLabel: 'Добавить человека' }),
      rows: 2,
      testid: 'people',
      field: 'person',
      invalid: state.flash === 'person',
    })];
  }

  // Details card ------------------------------------------------------------------------

  function cardGroup(options) {
    const node = chipGroup(options);
    node.classList.add('in-card');
    return node;
  }

  function categoryGroup() {
    const chips = refs.outCategories.map((row) => chip({
      label: row.short, title: row.name, selected: state.category_id === row.id, testid: 'category',
      onClick: choose(() => {
        if (state.category_id !== row.id) {
          state.category_id = row.id;
          if (purpose(state.purpose_id)?.category_id !== row.id) state.purpose_id = null;
          if (row.object_rule === 'hidden') state.object_id = null;
        }
        state.categoryOpen = false;
      }),
    }));
    return cardGroup({ label: 'Категория', chips, testid: 'categories', field: 'category', invalid: state.flash === 'category' });
  }

  function walletGroup() {
    const ids = recentKeys(refs.expenses, (row) => (usable(row.wallet_id) ? row.wallet_id : null), WALLET_CHIPS);
    for (const row of refs.wallets) if (ids.length < WALLET_CHIPS && !ids.includes(row.id)) ids.push(row.id);
    if (state.wallet_id && !ids.includes(state.wallet_id)) ids[ids.length - 1] = state.wallet_id;
    const chips = ids.map((id) => chip({
      label: wallet(id)?.name ?? '', selected: !state.debt && state.wallet_id === id, testid: 'wallet-chip',
      onClick: choose(() => {
        state.wallet_id = id;
        state.walletManual = true;
        state.debt = false;
      }),
    }));
    return cardGroup({ label: 'Кошелёк', chips: [...chips, moreChip(() => chooseWallet('wallet_id', 'Откуда'), { testid: 'wallet-more' })], testid: 'wallets' });
  }

  function objectGroup() {
    const active = refs.objects.filter((row) => row.status === 'active');
    const ids = recentKeys(refs.live, (row) => (object(row.object_id)?.status === 'active' ? row.object_id : null), OBJECT_CHIPS);
    for (const row of active) if (ids.length < OBJECT_CHIPS && !ids.includes(row.id)) ids.push(row.id);
    if (state.object_id && !ids.includes(state.object_id)) ids[ids.length - 1] = state.object_id;
    const rule = state.kind === 'out' ? category()?.object_rule : category(state.source)?.object_rule;
    const chips = ids.map((id) => chip({
      label: shortName(object(id)?.name ?? ''), title: object(id)?.name, selected: state.object_id === id, testid: 'object',
      onClick: choose(() => { state.object_id = state.object_id === id && rule !== 'required' ? null : id; }),
    }));
    return cardGroup({
      label: 'Объект',
      note: rule === 'optional' ? 'по желанию' : null,
      chips: [...chips, moreChip(() => chooseObject(), { testid: 'object-more', ariaLabel: 'Ещё объекты' })],
      testid: 'objects',
      field: 'object',
      invalid: state.flash === 'object',
    });
  }

  function carGroup() {
    const chips = refs.cars.slice(0, OBJECT_CHIPS).map((row) => chip({
      label: row.name, title: row.car?.title, selected: state.car_id === row.id, testid: 'car', onClick: choose(() => { state.car_id = row.id; }),
    }));
    return cardGroup({
      label: 'Машина', chips: [...chips, moreChip(() => chooseCar(), { testid: 'car-more' })], testid: 'cars', field: 'object', invalid: state.flash === 'object',
    });
  }

  function purposeGroup() {
    const categories = purposeCategories();
    const ids = new Set(categories.map((row) => row.id));
    const inScope = (id) => {
      const row = purpose(id);
      return row && ids.has(row.category_id) && !row.archived;
    };
    // This party's «за что» first, then the frequent ones of the category (SPEC §8.1).
    const ofParty = state.party_id ? recentKeys(refs.expenses.filter((row) => row.party_id === state.party_id), (row) => (inScope(row.purpose_id) ? row.purpose_id : null), PURPOSE_CHIPS) : [];
    const frequent = frequentKeys(refs.expenses, (row) => (inScope(row.purpose_id) ? row.purpose_id : null), PURPOSE_CHIPS, refs.cutoff).map((item) => item.key);
    const list = [...new Set([...ofParty, ...frequent])];
    for (const row of [...refs.purposes, ...created.purposes]) if (list.length < PURPOSE_CHIPS && inScope(row.id) && !list.includes(row.id)) list.push(row.id);
    const idsShown = list.slice(0, PURPOSE_CHIPS);
    if (state.purpose_id && !idsShown.includes(state.purpose_id)) idsShown[Math.max(0, idsShown.length - 1)] = state.purpose_id;
    const chips = idsShown.map((id) => chip({
      label: purpose(id)?.name ?? '', selected: state.purpose_id === id, testid: 'purpose',
      onClick: choose(() => {
        if (state.purpose_id === id) state.purpose_id = null;
        else setPurpose(id);
      }),
    }));
    return cardGroup({
      label: 'За что', chips: [...chips, moreChip(() => choosePurpose(), { label: 'Ещё…', testid: 'purpose-more', ariaLabel: 'Поиск: за что' })], testid: 'purposes',
    });
  }

  function tagGroup() {
    // Tags of this party and «за что», then the frequent ones over 60 days of entry (SPEC §8.2).
    const related = refs.live.filter((row) => (state.party_id && row.party_id === state.party_id) || (state.purpose_id && row.purpose_id === state.purpose_id));
    const tagKeys = (rows) => {
      const keys = [];
      for (const row of rows) for (const id of row.tag_ids ?? []) if (!keys.includes(id) && tag(id) && !tag(id).archived) keys.push(id);
      return keys;
    };
    const counts = new Map();
    for (const row of refs.live) {
      if (Date.parse(row.created_at) < refs.cutoff) continue;
      for (const id of row.tag_ids ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const frequent = [...counts.keys()].filter((id) => tag(id)).sort((a, b) => counts.get(b) - counts.get(a));
    const ids = [...new Set([...tagKeys(related), ...frequent, ...refs.tags.map((row) => row.id)])].slice(0, TAG_CHIPS);
    for (const id of state.tag_ids) if (!ids.includes(id)) ids.push(id);
    const chips = ids.map((id) => chip({
      label: tag(id)?.name ?? '', selected: state.tag_ids.includes(id), testid: 'tag',
      onClick: choose(() => {
        state.tag_ids = state.tag_ids.includes(id) ? state.tag_ids.filter((item) => item !== id) : [...state.tag_ids, id];
      }),
    }));
    return cardGroup({ label: 'Метки', chips: [...chips, moreChip(() => chooseTag(), { label: '+ метка', testid: 'tag-add', ariaLabel: 'Добавить метку' })], testid: 'tags' });
  }

  function summaryRow() {
    const cat = category();
    const where = state.debt ? 'в долг' : wallet(state.wallet_id)?.name;
    const node = el('button', {
      class: 'form-row nr-summary', type: 'button', 'data-testid': 'summary', 'aria-expanded': 'false',
      'aria-label': `${cat.name}, ${where ?? ''}. Изменить категорию и кошелёк`,
      onClick: () => {
        state.categoryOpen = true;
        renderDetails();
        // The wallet chips come under the categories: keep them above «Сохранить».
        reveal(view.querySelector('[data-testid="wallets"]'));
      },
    }, el('span', { class: 'row-value' }, [cat.short, where].filter(Boolean).join(' · ')));
    node.insertAdjacentHTML('beforeend', PENCIL);
    return node;
  }

  function qtyRow() {
    const unit = purpose(state.purpose_id)?.unit;
    const active = state.keypadOpen && state.target === 'qty';
    return el('button', {
      class: `form-row nr-qty${active ? ' active' : ''}`, type: 'button', 'data-target': 'qty', 'data-testid': 'qty', onClick: () => openKeypad('qty'),
    },
    el('span', { class: 'row-label' }, 'Кол-во'),
    el('span', { class: `row-value${state.typed.qty ? '' : ' empty'}` },
      state.typed.qty ? displayTyped(state.typed.qty) : active ? '' : 'не указано',
      active && el('span', { class: 'nr-caret small', 'aria-hidden': 'true' }),
      state.typed.qty && unit ? ` ${unit}` : ''),
    unit && !state.typed.qty && el('span', { class: 'row-note' }, unit));
  }

  function renderDetails() {
    if (!refs) {
      details.replaceChildren();
      return;
    }
    const card = el('div', { class: 'form-rows nr-card' });
    if (state.kind === 'out') {
      const cat = category();
      if (!cat || state.categoryOpen) {
        card.append(categoryGroup());
        if (cat) card.append(walletGroup());
      } else card.append(summaryRow());
      if (cat?.car_field) card.append(carGroup());
      else if (!cat || cat.object_rule !== 'hidden') card.append(objectGroup());
      card.append(purposeGroup(), tagGroup(), qtyRow());
    } else if (state.kind === 'in') {
      const source = category(state.source);
      if (source?.code === 'supplier_refund') card.append(purposeGroup());
      if (source && source.object_rule !== 'hidden') card.append(objectGroup());
      card.append(tagGroup());
    } else if (state.kind === 'move') {
      card.append(cardGroup({ label: 'Валюта зачисления', chips: currencyChips('to_currency', state.to_wallet_id), testid: 'to-currencies' }));
      card.append(tagGroup());
    } else {
      card.append(tagGroup());
    }
    details.replaceChildren(card, noteInput);
  }

  function renderDock() {
    keypad.hidden = !state.keypadOpen;
    dock.classList.toggle('open', state.keypadOpen);
    const gap = refs ? missing() : { hint: 'Загрузка…' };
    saveButton.setAttribute('aria-disabled', String(Boolean(gap)));
    saveButton.textContent = gap ? gap.hint : 'Сохранить';
  }
}
