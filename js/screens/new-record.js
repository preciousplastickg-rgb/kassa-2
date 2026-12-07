// New record — SPEC §6.2, the approved look of docs/design/ (its 9 decisions stay), and
// since stage 3 the one form that writes: a new record, an edit (`/new?id=`), «Повторить»
// (`/new?repeat=`), a preset object (`/new?object=`) or category (`/new?category=`) and
// a kind (`/new?kind=out|in|move|give`). Every write goes through save.js saveDraft
// (one transaction with the names typed here, stage-3 plan 2.3, 4.3); the checks of
// SPEC §7.2 come live from ledger.js checkRecord: refusals in «Сохранить», warnings as
// lines above it. The ranking of chips is js/form-chips.js.
//
// Layout: header (✕ · «Оплачено | В долг» · date, then the four kinds), the amount
// with currency chips and the wallet chip, the chips of the kind (Недавние and Кто
// for an expense), then the details card; at the bottom a dock with the own keypad
// (open on entry), the warnings and «Сохранить», always visible. A chip tap folds the
// keypad, a tap on an amount opens it for that amount.
import { PURPOSE_CODES, SERVICE_CATEGORY_CODES, db } from '../db.js';
import { balanceAt as balanceOf } from '../debts.js';
import { canEditInForm, partyLabel, toastText } from '../describe.js';
import {
  BOSS_SOURCE, WINDOW_MS, buildDraft, currencyCodes, defaultSource, defaultWallet, formFromRecord, frequentKeys, recentCombos,
  recentKeys, sourceCategories, tagIds, typedValues, whoIds,
} from '../form-chips.js';
import { checkRecord, deleteRecord, toLedgerError, undoUpdate } from '../ledger.js';
import {
  CURRENCIES, RATE_ONE, addDays, amountInWords, computeRates, currencyInfo, daysBetween, formatDate, formatMoney, formatRate, parseAmount,
  parseRate, rateOn, todayIso,
} from '../money.js';
import {
  LIMITS, cleanName, normalizeName, normalizeParty, shortName, splitPurpose,
} from '../names.js';
import { goBack } from '../nav.js';
import { makeRefs } from '../refs.js';
import { saveDraft } from '../save.js';
import { getRecords } from '../store.js';
import { openDateSheet as pickDate } from '../ui/date-sheet.js';
import { chip, chipGroup, fitRows, groupAction, moreChip } from '../ui/chips.js';
import { el } from '../ui/dom.js';
import { backButton } from '../ui/form.js';
import { createKeypad, displayTyped, pressKey } from '../ui/keypad.js';
import { openPicker } from '../ui/picker.js';
import { dismissToast, toast } from '../ui/toast.js';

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
const WORDS_FROM_KGS = 100000 * 100; // amount in words from 100 000 сом
const STALE_RATE_DAYS = 31;
const WARNINGS_SHOWN = 2; // lines above «Сохранить» (one while the keypad is open), then «и ещё N»
const LEAVE_TO = '/journal'; // a record the form cannot open goes back to the journal

const PENCIL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name, 'ru');
const byName = (a, b) => a.name.localeCompare(b.name, 'ru');
const KEYPAD_FIELDS = new Set(['amount', 'rate', 'to_amount']);

export function renderNewRecord({ view, params, isCurrent }) {
  // The toast of the screen below (the last save's «№ 512 · … · Отменить») would lie over
  // the keypad's bottom row, «Отменить» over «⌫»: a new record is the next thing, it goes.
  dismissToast();
  const today = todayIso();
  const editId = params?.get('id') || null;
  const repeatId = editId ? null : params?.get('repeat') || null;
  const mode = editId ? 'edit' : repeatId ? 'repeat' : 'new';
  const presetObject = mode === 'new' ? params?.get('object') || null : null;
  const presetCategory = mode === 'new' ? params?.get('category') || null : null;
  const askedKind = params?.get('kind');
  const state = {
    kind: KINDS.some((kind) => kind.key === askedKind) && !presetObject && !presetCategory ? askedKind : 'out',
    debt: false,
    date: today,
    typed: { amount: '', to_amount: '', qty: '', rate: '' },
    // The rate was typed on the keypad in this form session: only then is it written to
    // «Курсы» (plan 4.2.1). A record's own rate shown for an edit is not.
    rateTyped: false,
    target: 'amount',
    // An edit and «Повторить» come with the amount: the keypad starts folded (one tap to save).
    keypadOpen: mode === 'new',
    currency: 'KGS',
    to_currency: 'KGS',
    wallet_id: null,
    walletManual: false,
    to_wallet_id: null,
    category_id: null,
    party_id: null,
    object_id: null,
    // The object of `/new?object=` (the object card's «+»): «Недавние» and «Кто» keep it
    // unless the chosen category has no object (SPEC §6 «+ на этапе 3»).
    objectManual: null,
    car_id: null,
    purpose_id: null,
    tag_ids: [],
    source: null,
    note: '',
    categoryOpen: false,
    flash: null,
  };
  // Names typed in this form (кто, «за что», метки, люди): only here until «Сохранить»,
  // which creates them together with the record (SPEC §6.2 «Этап 3»). Closing creates nothing.
  const created = { parties: [], purposes: [], tags: [], people: [] };
  let refs = null;
  let waiting = mode !== 'new'; // the record of an edit or «Повторить» is not read yet
  let saving = false;
  let storeRecords = null; // every record (js/store.js) for the minus warning; null until read
  const balances = new Map(); // balance memo by wallet × currency × date (plan §3)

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
    maxLength: LIMITS.note,
    'aria-label': 'Заметка',
    'data-testid': 'note',
    'data-field': 'note',
    onInput: () => {
      state.note = noteInput.value;
      renderDock();
    },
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
  const warningsBox = el('div', { class: 'nr-warnings', 'aria-live': 'polite', hidden: true });
  const saveButton = el('button', { class: 'button button-primary button-save nr-save', type: 'button', 'data-testid': 'save', onClick: save });
  const dock = el('div', { class: 'nr-dock' }, keypad, warningsBox, saveButton);
  if (mode === 'edit') view.dataset.mode = 'edit';
  view.replaceChildren(head, moneyBlock, quick, details, dock);
  attachKindSwipe();
  renderAll();

  loadRefs().then((loaded) => {
    if (!isCurrent()) return;
    refs = loaded;
    if (mode !== 'new' && !applyRecord(loaded.record)) return;
    waiting = false;
    applyPresets();
    applyKindDefaults();
    renderAll();
  }).catch((error) => {
    if (!isCurrent()) return;
    toast(`Не получилось открыть: ${error?.message ?? String(error)}`);
  });

  // The store's records (all of them) for the minus warning; «Сохранить» never waits for it.
  getRecords().then((list) => {
    storeRecords = list;
    balances.clear();
    if (!isCurrent()) return;
    renderDock();
    fit();
  }).catch(() => {});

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
    if (view.dataset.mode === 'edit') delete view.dataset.mode;
  };

  // Data -------------------------------------------------------------------------

  async function loadRefs() {
    const recordId = editId ?? repeatId;
    const [records, wallets, categories, parties, objects, purposes, tags, rates, loans, record] = await Promise.all([
      db.records.orderBy('number').reverse().limit(RECORDS_READ).toArray(),
      db.wallets.toArray(),
      db.categories.toArray(),
      db.parties.toArray(),
      db.objects.toArray(),
      db.purposes.toArray(),
      db.tags.toArray(),
      db.rates.toArray(),
      db.loans.toArray(),
      recordId ? db.records.get(recordId) : null,
    ]);
    const live = records.filter((row) => !row.deleted_at);
    // Refs of ledger.js (archived rows included) for checkRecord, describe.js and the toast.
    const all = makeRefs({ wallets, categories, purposes, parties, objects, tags, loans, rates });
    const { walletById, categoryById } = all;
    const isCar = (id) => walletById.get(id)?.kind === 'car';
    const isService = (id) => SERVICE_CATEGORY_CODES.includes(categoryById.get(id)?.code);
    const usableWallets = wallets.filter((row) => !row.archived && row.kind !== 'car').sort(byPosition);
    const boss = wallets.find((row) => row.boss) ?? null;
    const isPerson = (id) => walletById.get(id)?.kind === 'person' && !walletById.get(id)?.boss;
    const sources = sourceCategories(categories);
    const sourceIds = new Set(sources.map((row) => row.id));
    return {
      all,
      record: record ?? null,
      live,
      cutoff: Date.now() - WINDOW_MS,
      walletById,
      categoryById,
      partyById: all.partyById,
      objectById: all.objectById,
      purposeById: all.purposeById,
      tagById: all.tagById,
      wallets: usableWallets,
      // Archived wallets stay reachable in «Ещё…» of the wallet chip (SPEC §7.2).
      archivedWallets: wallets.filter((row) => row.archived && row.kind !== 'car').sort(byPosition),
      boss,
      people: usableWallets.filter((row) => row.kind === 'person' && !row.boss),
      cars: wallets.filter((row) => row.kind === 'car' && !row.archived).sort(byPosition),
      outCategories: categories.filter((row) => row.kind === 'out' && !row.archived && !SERVICE_CATEGORY_CODES.includes(row.code)).sort(byPosition),
      inSources: sources,
      parties: parties.filter((row) => !row.archived),
      objects: objects.slice().sort(byPosition),
      // «Разница по бартеру» is set by the app itself (SPEC §5), never offered.
      // By name, as in «Ещё → Справочники»: the pickers list them so, and the chips that
      // no history ranks are not a random pick of the table's id order.
      purposes: purposes.filter((row) => !row.archived && row.code !== PURPOSE_CODES.barterDifference).sort(byName),
      tags: tags.filter((row) => !row.archived).sort(byName),
      // An edit never compares with the record's own exchange rate row (plan 4.2).
      rates: rates.filter((row) => !editId || row.record_id !== editId)
        .sort((a, b) => a.date.localeCompare(b.date) || a.created_at.localeCompare(b.created_at)),
      // Expenses that make chips: paid or bought in debt, no service categories, no cars.
      expenses: live.filter((row) => row.kind === 'out' && (!row.debt || row.debt === 'credit') && !isService(row.category_id) && !isCar(row.wallet_id)),
      // Incomes of the shown source chips (a borrow carries «Заём», a refund of an advance none).
      incomes: live.filter((row) => row.kind === 'in' && row.debt !== 'refund' && sourceIds.has(row.category_id)),
      bossIns: live.filter((row) => row.kind === 'move' && boss && row.wallet_id === boss.id),
      gives: live.filter((row) => row.kind === 'move' && isPerson(row.to_wallet_id) && !isCar(row.wallet_id)),
      moves: live.filter((row) => row.kind === 'move' && !isCar(row.wallet_id) && !isCar(row.to_wallet_id)
        && !(boss && row.wallet_id === boss.id) && !isPerson(row.to_wallet_id)),
    };
  }

  // An edit or «Повторить»: the record's fields into the form (plan 2.3). A record the
  // form cannot open sends the user back with the reason. → whether the form goes on.
  function applyRecord(record) {
    const leave = (text) => {
      toast(text);
      goBack(LEAVE_TO);
      return false;
    };
    if (!record) return leave('Не найдено');
    if (mode === 'edit' && record.deleted_at) return leave('Запись удалена — сначала верните её');
    if (!canEditInForm(record, refs.all)) return leave(mode === 'edit' ? 'Эту запись форма пока не меняет' : 'Такую запись форма пока не повторяет');
    const fields = formFromRecord(record, refs.all, { mode, today, rateOnDate: rateRowOn });
    Object.assign(state, fields, { typed: { ...fields.typed }, walletManual: true, keypadOpen: false, target: 'amount' });
    noteInput.value = state.note;
    // A debt has no wallet: «Оплачено» then starts from the last one used.
    if (!state.wallet_id) state.wallet_id = defaultWallet(refs.expenses, usable) ?? refs.wallets.find((row) => row.kind === 'money')?.id ?? null;
    return true;
  }

  // `/new?object=` and `/new?category=`: an expense with that object or category.
  function applyPresets() {
    if (presetObject && object(presetObject)) {
      state.object_id = presetObject;
      state.objectManual = presetObject;
    }
    const preset = presetCategory ? category(presetCategory) : null;
    if (preset && refs.outCategories.includes(preset)) {
      state.category_id = preset.id;
      if (preset.object_rule === 'hidden' || preset.car_field) state.object_id = null;
    }
  }

  function wallet(id) { return refs?.walletById.get(id) ?? created.people.find((row) => row.id === id) ?? null; }
  function category(id = state.category_id) { return refs?.categoryById.get(id) ?? null; }
  function party(id) { return refs?.partyById.get(id) ?? created.parties.find((row) => row.id === id) ?? null; }
  function object(id) { return refs?.objectById.get(id) ?? null; }
  function purpose(id) { return refs?.purposeById.get(id) ?? created.purposes.find((row) => row.id === id) ?? null; }
  function tag(id) { return refs?.tagById.get(id) ?? created.tags.find((row) => row.id === id) ?? null; }
  function usable(id) { return Boolean(id && refs?.wallets.some((row) => row.id === id)); }
  // Stage 2 archives rows and finishes objects: chips built from past records skip them
  // (they stay reachable through «Ещё…»).
  function offeredParty(id) { return Boolean(id) && !party(id)?.archived; }
  function offeredCombo(record) {
    return !party(record.party_id)?.archived && !purpose(record.purpose_id)?.archived && !category(record.category_id)?.archived
      && object(record.object_id)?.status !== 'done';
  }

  // The rate of a currency on a date: the latest date ≤ d, then the latest entered (SPEC §4.1).
  function rateRowOn(currency, date) {
    return rateOn(refs?.rates ?? [], currency, date);
  }

  // Defaults of a kind: the last wallet and, for an income, the last source (SPEC §6.2).
  function applyKindDefaults() {
    if (!refs) return;
    const fallback = refs.wallets.find((row) => row.kind === 'money')?.id ?? null;
    if (!state.walletManual) {
      const fromKind = {
        out: () => defaultWallet(refs.expenses, usable),
        in: () => defaultWallet([...refs.incomes, ...refs.bossIns.map((row) => ({ ...row, wallet_id: row.to_wallet_id }))].sort((a, b) => b.number - a.number), usable),
        move: () => defaultWallet(refs.moves, usable),
        give: () => defaultWallet(refs.gives, usable),
      }[state.kind];
      state.wallet_id = fromKind() ?? (usable(state.wallet_id) ? state.wallet_id : fallback);
    }
    if (state.kind === 'in' && !state.source) {
      applySource(defaultSource({ incomes: refs.incomes, bossIns: refs.bossIns, sources: refs.inSources, hasBoss: Boolean(refs.boss) }));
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

  // Names typed in this form, by the ids the chips use for them.
  function pendingNames() {
    const map = new Map();
    for (const rows of Object.values(created)) for (const row of rows) map.set(row.id, { name: row.name });
    return map;
  }

  // The RecordDraft of what the form shows (plan 4.0).
  function draft() {
    return buildDraft({
      ...state,
      id: editId,
      ...typedValues(state, { rateOnDate: rateRowOn, rateTyped: state.rateTyped }),
    }, { pending: pendingNames(), bossId: refs.boss?.id ?? null });
  }

  // The balance of a wallet × currency at the end of a date, from the store's records
  // (deleted ones skipped); remembered until the store answers again. null while the
  // store has not answered: no minus lines, and «Сохранить» does not wait.
  function balanceAt() {
    if (!storeRecords) return null;
    return (walletId, currency, date, { excludeId = null } = {}) => {
      const key = `${walletId}|${currency}|${date}|${excludeId ?? ''}`;
      if (!balances.has(key)) {
        if (balances.size > 64) balances.clear();
        balances.set(key, balanceOf(storeRecords, walletId, currency, date, { excludeId }));
      }
      return balances.get(key);
    };
  }

  // SPEC §7.2 for the draft, as ledger.js will check it: { errors, warnings }.
  function check() {
    return checkRecord(draft(), { today, refs: refs.all, balanceAt: balanceAt(), excludeId: editId });
  }

  // Actions ---------------------------------------------------------------------------

  function press(key) {
    const target = state.target;
    const options = target === 'qty' ? { decimals: 3 } : target === 'rate' ? { decimals: 4, maxWhole: 6 } : undefined;
    state.typed[target] = pressKey(state.typed[target], key, options);
    if (target === 'rate') state.rateTyped = true;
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
    // An edit never changes the kind (delete and enter anew, plan D6).
    if (!kind || kind === state.kind || mode === 'edit' || waiting) return;
    Object.assign(state, {
      kind, debt: false, category_id: null, party_id: null, object_id: kind === 'out' ? state.objectManual : null, car_id: null, purpose_id: null,
      tag_ids: [], source: null, to_wallet_id: null, to_currency: state.currency, categoryOpen: false, flash: null, walletManual: false,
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

  // The object for a category: none where the category has no object (or takes a car's).
  function objectFor(categoryId, id) {
    const cat = category(categoryId);
    return cat && (cat.object_rule === 'hidden' || cat.car_field) ? null : id ?? null;
  }

  // A recent combination: who, object, for what, with its category and wallet. A
  // wallet chosen by hand stays (SPEC §6.2), so does the object of the object card's
  // «+»; tags are not taken.
  function applyCombo(record) {
    state.category_id = record.category_id;
    state.party_id = record.party_id;
    state.object_id = state.objectManual ? objectFor(record.category_id, state.objectManual) : record.object_id;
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
    Object.assign(state, {
      party_id: partyId, category_id: null, object_id: state.objectManual, car_id: null, purpose_id: null, categoryOpen: true,
    });
  }

  function applySource(source) {
    state.source = source;
    state.party_id = null;
    state.object_id = null;
    state.purpose_id = null;
    if (source !== BOSS_SOURCE && category(source)?.code === 'accounting') {
      // By code; the stage-1 preview database has «Бухгалтерия» without one, so the norm stays a fallback.
      const accounting = refs.parties.find((row) => row.code === 'accounting') ?? refs.parties.find((row) => row.norm === 'бухгалтерия');
      state.party_id = accounting?.id ?? null;
    }
  }

  function chooseWallet(field, title) {
    const items = [
      ...[...refs.wallets, ...created.people].map((row) => ({ id: row.id, label: row.name, group: row.kind === 'person' ? 'Люди' : null })),
      ...refs.archivedWallets.map((row) => ({ id: row.id, label: row.name, group: 'В архиве' })),
    ];
    openPicker({ title, items, selectedId: state[field] }).then((id) => {
      if (!id || typeof id !== 'string') return;
      state[field] = id;
      if (field === 'wallet_id') state.walletManual = true;
      if (state.flash === 'wallet' || state.flash === 'to_wallet') state.flash = null;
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
    if (field === 'currency') {
      state.typed.rate = '';
      state.rateTyped = false;
    }
    if (field === 'to_currency' || sameCurrencyMove()) state.typed.to_amount = '';
  }

  // A row from the full list, a new name typed in the search (kept in the form until
  // «Сохранить»), or an extra row (the «за что» split). → the chosen id or null.
  function pickName({
    title, items, list, createLabel = 'Добавить', makeRow, canCreate = true, normalize = normalizeName, extraRows = null,
  }) {
    return openPicker({
      title, items, canCreate, createLabel, autofocus: true, normalize, extraRows,
    }).then((result) => {
      if (!result) return null;
      if (typeof result === 'string') return result;
      if (result.split) {
        appendNote(result.split.note);
        return result.split.id;
      }
      const name = cleanName(result.create);
      if (!name) return null;
      // The same name typed twice in one form is one row.
      const twin = created[list].find((row) => normalize(row.name) === normalize(name));
      if (twin) return twin.id;
      const row = { id: `new-${crypto.randomUUID()}`, ...makeRow(name), pending: true };
      created[list].push(row);
      return row.id;
    });
  }

  function appendNote(text) {
    const note = cleanName(text);
    if (!note) return;
    state.note = (state.note.trim() ? `${state.note.trim()} ${note}` : note).slice(0, LIMITS.note);
    noteInput.value = state.note;
  }

  // A picker row of a directory with other spellings (кто, «за что», метки).
  function nameItem(row) {
    return { id: row.id, label: row.name, aliases: row.aliases ?? [] };
  }

  function chooseParty(title = 'Кто') {
    const items = [...refs.parties, ...created.parties].map(nameItem).sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    pickName({
      title, items, list: 'parties', normalize: normalizeParty, makeRow: (name) => ({ name: name.slice(0, LIMITS.name) }),
    }).then((id) => {
      if (!id) return;
      if (state.kind === 'out') applyParty(id);
      else state.party_id = id;
      if (state.flash === 'party') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function chooseObject() {
    const items = refs.objects.map((row) => ({ id: row.id, label: row.name, group: row.status === 'done' ? 'Завершённые' : null }));
    openPicker({ title: 'Объект', items, selectedId: state.object_id }).then((id) => {
      if (!id || typeof id !== 'string') return;
      setObject(id);
      state.keypadOpen = false;
      renderAll();
    });
  }

  function setObject(id) {
    state.object_id = id;
    if (state.objectManual && id) state.objectManual = id;
    if (state.flash === 'object') state.flash = null;
  }

  function chooseCar() {
    const items = refs.cars.map((row) => ({ id: row.id, label: row.car?.title ?? row.name, sub: row.car?.plate_vin }));
    openPicker({ title: 'Машина', items, selectedId: state.car_id }).then((id) => {
      if (!id || typeof id !== 'string') return;
      state.car_id = id;
      if (state.flash === 'object') state.flash = null;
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
    const rows = refs.purposes.filter((row) => ids.has(row.category_id));
    const items = [...rows, ...created.purposes.filter((row) => ids.has(row.category_id) || (!row.category_id && !state.category_id))]
      .map((row) => ({ ...nameItem(row), group: categories.length > 1 ? category(row.category_id)?.short : null }));
    // A new «за что» belongs to the chosen category; a refund picks an existing one.
    const canCreate = state.kind === 'out' && Boolean(state.category_id);
    pickName({
      title: 'За что',
      items,
      list: 'purposes',
      createLabel: 'Новое',
      canCreate,
      makeRow: (name) => ({ name: name.slice(0, LIMITS.name), category_id: state.category_id }),
      // «Бетон М300» → «Бетон» + «М300» in the note (SPEC §8.1 «Разделение», example J).
      extraRows: (query) => {
        const split = splitPurpose(rows, query);
        return split ? [{ label: `${split.row.name} + в заметку «${split.note}»`, testid: 'purpose-split', value: { split: { id: split.row.id, note: split.note } } }] : [];
      },
    }).then((id) => {
      if (!id) return;
      setPurpose(id);
      if (state.flash === 'purpose') state.flash = null;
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
      state.object_id = objectFor(owner, state.object_id ?? state.objectManual);
    }
  }

  function chooseTag() {
    const items = [...refs.tags, ...created.tags].map(nameItem);
    pickName({
      title: 'Метка', items, list: 'tags', createLabel: 'Новая метка', makeRow: (name) => ({ name: name.slice(0, LIMITS.tag) }),
    }).then((id) => {
      if (!id) return;
      if (!state.tag_ids.includes(id)) state.tag_ids.push(id);
      state.keypadOpen = false;
      renderAll();
    });
  }

  function choosePerson() {
    const items = [...refs.people, ...created.people].map((row) => ({ id: row.id, label: row.name }));
    pickName({
      title: 'Кому выдать', items, list: 'people', createLabel: 'Добавить человека', makeRow: (name) => ({ name: name.slice(0, LIMITS.name), kind: 'person' }),
    }).then((id) => {
      if (!id) return;
      state.to_wallet_id = id;
      if (state.flash === 'person') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function openDateSheet() {
    pickDate({
      title: 'Дата записи',
      value: state.date,
      today,
      note: 'Записи задним числом вводятся здесь же, курс берётся на дату записи.',
    }).then((value) => {
      if (value) setDate(value);
    });
  }

  // Shows a field that stops «Сохранить» (decision 5): the keypad for an amount or the
  // rate, else the field highlighted and scrolled above the dock.
  function showProblem(field) {
    const target = field === 'to_wallet' && state.kind === 'give' ? 'person' : field;
    if (KEYPAD_FIELDS.has(target)) {
      state.flash = target;
      openKeypad(target);
      return;
    }
    state.flash = target;
    state.keypadOpen = false;
    if (target === 'category' || (target === 'wallet' && state.kind === 'out' && !state.debt && !view.querySelector('[data-field="wallet"]'))) {
      state.categoryOpen = true;
    }
    renderAll();
    if (target === 'note') noteInput.focus();
    else reveal(view.querySelector(`[data-field="${target}"]`));
  }

  // The first refusal of checkRecord the form's own hints do not cover (a «за что» of
  // another category, a debt without «кто», a stale row…), shown like them.
  function refusal() {
    const [error] = check().errors;
    return error ? { field: error.field, hint: error.message } : null;
  }

  async function save() {
    if (saving || !refs || waiting) return;
    const gap = missing() ?? refusal();
    if (gap) {
      showProblem(gap.field);
      return;
    }
    const payload = draft();
    saving = true;
    renderDock();
    let result;
    try {
      result = await saveDraft(payload, { today, balanceAt: balanceAt() });
    } catch (error) {
      saving = false;
      // The form stays open with everything typed (SPEC §6.2); the reason in a toast.
      const failure = toLedgerError(error);
      toast(failure.message);
      if (!isCurrent()) return;
      if (failure.field && (KEYPAD_FIELDS.has(failure.field) || view.querySelector(`[data-field="${failure.field}"]`))) showProblem(failure.field);
      else renderDock();
      return;
    }
    // The window closes after the write (SPEC §6.2), then the toast with «Отменить».
    if (isCurrent()) goBack('/');
    announce(result);
  }

  function announce({ record, before, created: made }) {
    const undo = (run) => () => run().catch((error) => toast(toLedgerError(error).message));
    if (mode === 'edit') {
      if (!before) toast('Без изменений');
      else toast(`Изменено: № ${record.number}`, { actionLabel: 'Отменить', onAction: undo(() => undoUpdate(before, { after: record })) });
      return;
    }
    toast(toastText(record, refsWith(made)), {
      actionLabel: 'Отменить', onAction: undo(() => deleteRecord(record.id, { reason: 'Отменено' })),
    });
  }

  // Refs with the rows saveDraft just created, so the toast names a new «кто».
  function refsWith(made) {
    const { all } = refs;
    const plus = (rows, extra) => [...rows, ...extra.filter(Boolean)];
    return makeRefs({
      wallets: plus(all.wallets, [made?.person]),
      categories: all.categories,
      purposes: plus(all.purposes, [made?.purpose]),
      parties: plus(all.parties, [made?.party]),
      objects: all.objects,
      tags: plus(all.tags, made?.tags ?? []),
      loans: all.loans,
      rates: all.rates,
    });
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
    if (state.kind === 'out' && !waiting) {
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

    kindsBar.replaceChildren(...KINDS.map((kind) => {
      const selected = !waiting && state.kind === kind.key;
      // An edit shows its kind; the others cannot be chosen (plan D6).
      const locked = mode === 'edit' && !selected;
      return el('button', {
        class: `segment${selected ? ' selected' : ''}`,
        type: 'button',
        role: 'radio',
        'aria-checked': String(selected),
        'aria-disabled': locked ? 'true' : null,
        'data-testid': `kind-${kind.key}`,
        onClick: () => setKind(kind.key),
      }, kind.label);
    }));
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
      text = [el('span', {}, 'по '), el('span', { class: `nr-rate-typed${state.typed.rate ? '' : ' empty'}` }, shown),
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
    }, ...text, kgs > 0 && info.rate && el('span', { class: 'nr-rate-kgs' }, ` · ≈ ${formatMoney(kgs, 'KGS')}`));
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
    const codes = currencyCodes(refs?.live ?? [], walletId, state[field], CURRENCY_CHIPS);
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
      class: `chip nr-chip nr-wallet${state.flash === field || (field === 'wallet_id' && state.flash === 'wallet') || (field === 'to_wallet_id' && state.flash === 'to_wallet') ? ' invalid' : ''}`,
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
    if (!refs || waiting) {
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
    const combos = recentCombos(refs.expenses, { limit: RECENT_CHIPS, cutoff: refs.cutoff, offered: offeredCombo });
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
    const ids = whoIds(refs.expenses, {
      limit: WHO_CHIPS, offered: offeredParty, exclude: shownParties, selected: state.party_id,
    });
    const who = ids.map((id) => chip({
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
    // An edit of an income whose category is no longer a shown source keeps it as a chip.
    const shown = [...refs.inSources];
    const current = state.source !== BOSS_SOURCE ? category(state.source) : null;
    if (current && !shown.includes(current)) shown.push(current);
    // An edit keeps its kind (SPEC §7.3): «Шеф дал» is a move, the other sources are incomes,
    // so an edit cannot cross between them — the same lock as the kinds row (plan D6).
    const editSide = mode === 'edit' ? (state.source === BOSS_SOURCE ? 'boss' : 'in') : null;
    const sourceChip = (side, { onClick, ...options }) => {
      const locked = editSide !== null && editSide !== side;
      const node = chip({ ...options, onClick: locked ? () => {} : onClick });
      if (locked) node.setAttribute('aria-disabled', 'true');
      return node;
    };
    const sources = [
      ...shown.map((row) => sourceChip('in', {
        label: row.name, selected: state.source === row.id, testid: `source-${row.code ?? row.id}`, onClick: choose(() => applySource(row.id)),
      })),
      refs.boss && sourceChip('boss', { label: 'Шеф дал', selected: state.source === BOSS_SOURCE, testid: 'source-boss', onClick: choose(() => applySource(BOSS_SOURCE)) }),
    ].filter(Boolean);
    const groups = [chipGroup({ label: 'Откуда деньги', chips: sources, testid: 'sources', field: 'source', invalid: state.flash === 'source' })];
    const source = category(state.source);
    if (state.source === BOSS_SOURCE) {
      groups.push(el('p', { class: 'nr-line' }, `Из кошелька «${refs.boss?.name ?? 'Шеф'}» в «${wallet(state.wallet_id)?.name ?? '…'}», запишется в «Должны шефу».`));
    } else if (source && source.code !== 'accounting') {
      const offered = (id) => (offeredParty(id) ? id : null);
      const ids = source.code === 'supplier_refund'
        ? recentKeys(refs.expenses, (row) => (category(row.category_id)?.party_required ? offered(row.party_id) : null), WHO_CHIPS)
        : recentKeys(refs.incomes.filter((row) => row.category_id === source.id), (row) => offered(row.party_id), WHO_CHIPS);
      if (state.party_id && !ids.includes(state.party_id)) ids.unshift(state.party_id);
      const who = ids.slice(0, WHO_CHIPS).map((id) => chip({
        label: partyLabel(party(id)?.name ?? ''), title: party(id)?.name, selected: state.party_id === id, testid: 'who',
        onClick: choose(() => { state.party_id = id; }),
      }));
      groups.push(chipGroup({
        label: 'Кто дал',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty('Кто дал'), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      }));
    }
    return groups;
  }

  function quickMove() {
    const keys = recentKeys(refs.moves.filter((row) => usable(row.wallet_id) && usable(row.to_wallet_id)),
      (row) => `${row.wallet_id}|${row.currency}|${row.to_wallet_id}|${row.to_currency}`, PAIR_CHIPS);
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
          state.rateTyped = false;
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
    if (state.to_wallet_id && !people.some((row) => row.id === state.to_wallet_id) && wallet(state.to_wallet_id)) people.unshift(wallet(state.to_wallet_id));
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
          const current = purpose(state.purpose_id);
          // A «за что» typed in this form is not saved yet: it moves with the category.
          if (current?.pending) current.category_id = row.id;
          else if (current?.category_id !== row.id) state.purpose_id = null;
          state.object_id = objectFor(row.id, state.object_id ?? state.objectManual);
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
      onClick: choose(() => setObject(state.object_id === id && rule !== 'required' ? null : id)),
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
    if (state.car_id && !refs.cars.slice(0, OBJECT_CHIPS).some((row) => row.id === state.car_id) && wallet(state.car_id)) {
      const row = wallet(state.car_id);
      chips.push(chip({ label: row.name, title: row.car?.title, selected: true, testid: 'car', onClick: choose(() => {}) }));
    }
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
      label: 'За что',
      chips: [...chips, moreChip(() => choosePurpose(), { label: 'Ещё…', testid: 'purpose-more', ariaLabel: 'Поиск: за что' })],
      testid: 'purposes',
      field: 'purpose',
      invalid: state.flash === 'purpose',
    });
  }

  function tagGroup() {
    // Tags of this party and «за что», then the frequent ones over 60 days of entry (SPEC §8.2).
    const ids = tagIds({
      live: refs.live,
      partyId: state.party_id,
      purposeId: state.purpose_id,
      activeIds: refs.tags.map((row) => row.id),
      active: (id) => Boolean(refs.tagById.get(id)) && !refs.tagById.get(id).archived,
      cutoff: refs.cutoff,
      selected: state.tag_ids,
      limit: TAG_CHIPS,
    });
    const chips = ids.map((id) => chip({
      label: tag(id)?.name ?? '', selected: state.tag_ids.includes(id), testid: 'tag',
      onClick: choose(() => {
        state.tag_ids = state.tag_ids.includes(id) ? state.tag_ids.filter((item) => item !== id) : [...state.tag_ids, id];
      }),
    }));
    return cardGroup({
      label: 'Метки',
      chips: [...chips, moreChip(() => chooseTag(), { label: '+ метка', testid: 'tag-add', ariaLabel: 'Добавить метку' })],
      testid: 'tags',
      field: 'tags',
      invalid: state.flash === 'tags',
    });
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
    if (!refs || waiting) {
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

  // Warnings of SPEC §7.2 (plan 2.3): lines above «Сохранить» that never block it — two
  // at most (one while the keypad is open, cut to a line), then «и ещё N». With the
  // keypad open a warning with an amount shows it whole after a short lead that may be
  // cut («Наличные в минус на 12.03.2023: −$2 500»); the full text is its title.
  function renderWarnings(warnings) {
    const room = state.keypadOpen ? 1 : WARNINGS_SHOWN;
    const shown = warnings.slice(0, room);
    const more = warnings.length - shown.length;
    warningsBox.hidden = shown.length === 0;
    dock.classList.toggle('has-warnings', shown.length > 0);
    warningsBox.replaceChildren(...shown.map((warning, index) => {
      const short = state.keypadOpen && warning.amount;
      return el('p', { class: 'nr-warning', 'data-testid': 'warning', 'data-code': warning.code, title: short ? warning.message : null },
        el('span', { class: 'nr-warning-text' }, short ? `${warning.lead} ` : warning.message),
        short && el('span', { class: 'nr-warning-amount', 'data-testid': 'warning-amount' }, warning.amount),
        index === shown.length - 1 && more > 0 && el('span', { class: 'nr-warning-more', 'data-testid': 'warning-more' }, `и ещё ${more}`));
    }));
  }

  function renderDock() {
    keypad.hidden = !state.keypadOpen;
    dock.classList.toggle('open', state.keypadOpen);
    const ready = Boolean(refs) && !waiting;
    const result = ready && amountMinor() > 0 ? check() : null;
    const [error] = result?.errors ?? [];
    const gap = !ready ? { hint: 'Загрузка…' } : missing() ?? (error ? { hint: error.message } : null);
    renderWarnings(result?.warnings ?? []);
    saveButton.setAttribute('aria-disabled', String(Boolean(gap) || saving));
    saveButton.textContent = gap ? gap.hint : 'Сохранить';
  }
}
