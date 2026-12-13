// New record — SPEC §6.2, the approved look of docs/design/ (its 9 decisions stay), and
// since stage 3 the one form that writes: a new record, an edit (`/new?id=`), «Повторить»
// (`/new?repeat=`), a preset object (`/new?object=`) or category (`/new?category=`) and
// a kind (`/new?kind=out|in|move|give`). A name typed in «Ещё…» of a list field is
// written at «Добавить» by dict.js (SPEC §6.2 «Добавить сразу», inline-add plan 2) and
// stays even if the form is closed; save.js saveDraft writes the record. The checks of
// SPEC §7.2 come live from ledger.js checkRecord: refusals in «Сохранить», warnings as
// lines above it. The ranking of chips is js/form-chips.js.
//
// Stage 5 (SPEC §6.2 «Этап 5», stage-5 plan §5.2): the debt modes — «Оплата долга»
// (out·pay), «Возврат займа» (out·repay), «Возврат аванса» (in·refund), «Заём» (in·borrow,
// an existing loan or a new one written with the record) —, «Отдать до» of a credit and a
// new loan, «Вернули шефу» in «Перевод», the hints «Оплатить долг» / «Вернуть заём» under
// «Кому», and the presets of `/new?draft=pay|refund|repay|borrow|rest|payback|boss`
// (js/drafts.js over the store view), `/new?wallet=`, `/new?party=`, `/new?kind=give&to=`,
// `/new?kind=move&from=` and `/new?date=`. The mode card (who, the debt, «Весь долг»)
// sits between the header and the amount. Card numbers are the pair / the loan at the
// END of the record's date, without the edited record (the same numbers as the ledger's
// advance / overpay warnings, which get debtAt from the store's records).
//
// Stage 6 (SPEC §6.2 «Этап 6», §7.7, §7.8; stage-6 plan §5.2): the car modes — an out or a
// move from a car wallet («Передать», «Зачесть работы», «Вернули деньгами», «Продано» and
// their edits): the fixed line «Из машины «…» · остаток …» instead of the wallet and the
// currency, the receipt's rate, the live «Разница по бартеру» of a move, no «Недавние», a
// «Кому» that sets only the кто, the kinds locked — and «Получили машину», the source
// «Машина» of «Приход» (the car to choose, «От кого» the buyer, the amount «Оценка»). The
// presets `/new?draft=template&template=&period=` (a month of a regular payment: the line
// «Аренда офиса · за январь 2027», a fixed sum filled, an approximate one with «Обычно ≈»)
// and `/new?draft=car_in|car_give|car_work|car_back|car_sell|car_cost[&car=]`; the template
// mode `/new?mode=template[&template=]` (the four kinds without debts, loans and cars, no
// date; «Сохранить» writes the template, not a record).
//
// Layout: header (✕ · «Оплачено | В долг» · date, then the four kinds), the amount
// with currency chips and the wallet chip, the chips of the kind (Недавние and Кто
// for an expense), then the details card; at the bottom a dock with the own keypad
// (open on entry), the warnings and «Сохранить», always visible. A chip tap folds the
// keypad, a tap on an amount opens it for that amount.
import { carMoveKgs, isCarReceipt } from '../car-math.js';
import { carStates } from '../cars.js';
import { PURPOSE_CODES, SERVICE_CATEGORY_CODES, db } from '../db.js';
import {
  balanceAt as balanceOf, loanPrincipalAt, pairDebtAt, supplierDebts, supplierState,
} from '../debts.js';
import {
  canEditInForm, monthLabel, parseRatePercent, partyLabel, templateTitle, termsText, toastText,
} from '../describe.js';
import {
  BOSS_SOURCE_LABEL, addCar, addFromForm, archivedElsewhereText, bossSourceTaken, carMovedText, chipTakenText, chipTwin, movePurpose,
} from '../dict.js';
import {
  DRAFT_KINDS, DRAFT_TYPES, TEMPLATE_GONE, draftEmptyText, draftPreset,
} from '../drafts.js';
import {
  BOSS_SOURCE, WINDOW_MS, buildDraft, currencyCodes, defaultSource, defaultWallet, formFromRecord, formKindOf, frequentKeys, recentCombos,
  noteHints, recentKeys, repayInLoanCurrency, sourceCategories, tagIds, typedAmount, typedValues, whoIds,
} from '../form-chips.js';
import {
  LedgerError, addTemplate, checkRecord, checkTemplate, deleteRecord, isIsoDate, templateDraftOf, toLedgerError, undoAddTemplate, undoTemplate,
  undoUpdate, updateTemplate,
} from '../ledger.js';
import { loanState, loanStates } from '../loans.js';
import {
  CURRENCIES, RATE_ONE, addDays, amountInWords, computeRates, currencyInfo, daysBetween, formatDate, formatMoney, formatRate, parseAmount,
  parseRate, rateOn, toKgs, todayIso,
} from '../money.js';
import {
  LIMITS, cleanName, findSimilar, normalizeName, normalizeParty, shortName, splitPurpose,
} from '../names.js';
import { goBack } from '../nav.js';
import { makeRefs } from '../refs.js';
import { saveDraft } from '../save.js';
import { getRecords, getView } from '../store.js';
import { openDateSheet as pickDate } from '../ui/date-sheet.js';
import { openDueSheet } from '../ui/due-sheet.js';
import { chip, chipGroup, fitRows, groupAction, moreChip } from '../ui/chips.js';
import { el } from '../ui/dom.js';
import { backButton } from '../ui/form.js';
import { createKeypad, displayTyped, pressKey } from '../ui/keypad.js';
import { openPicker } from '../ui/picker.js';
import { openTemplateSheet } from '../ui/template-sheet.js';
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
// «Добавить сразу» (SPEC §6.2, inline-add plan 2.5): dict.js refusals shown in the
// picker's note line; any other failure is a toast and the picker stays.
const INLINE_CODES = new Set([
  'name-empty', 'name-long', 'name-taken', 'name-archived', 'chip-taken', 'boss-name', 'boss-exists', 'service-category', 'service-purpose',
  'need-object', 'not-found',
]);
// Categories the app sets itself, never added in the form: ledger.js SERVICE_OUT /
// SERVICE_IN (not exported there; dict.js mirrors them the same way).
const SERVICE_CODES = { out: new Set(['opening', 'adjustment', 'loan_interest']), in: new Set(['opening', 'adjustment', 'car_income', 'loan']) };
const BOSS_NORM = normalizeName('Шеф');
const LONG_NAME = `Не длиннее ${LIMITS.name} знаков`;
const LONG_TAG = `Метка — не длиннее ${LIMITS.tag} знаков`;
const SERVICE_CATEGORY = 'Эту категорию приложение ставит само';
const SERVICE_PURPOSE = 'Это «за что» приложение ставит само';
const WALLET_NAME_TAKEN = 'Такое имя уже есть у кошелька';

const PENCIL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name, 'ru');
const byName = (a, b) => a.name.localeCompare(b.name, 'ru');
// Amounts the keypad types (stage 5: «Погашено в валюте долга», «Основной долг», «в т. ч.
// проценты», a new loan's rate in % and «Сверху»).
const KEYPAD_FIELDS = new Set(['amount', 'rate', 'to_amount', 'settle', 'principal', 'interest', 'rate_percent', 'fixed_amount']);
const EMPTY_TYPED = Object.freeze({
  amount: '', to_amount: '', qty: '', rate: '', settle: '', principal: '', interest: '', rate_percent: '', fixed_amount: '',
});
// Stage 5 (plan §5.2).
const DEBT_ITEMS = 3; // open debts on the pay card, then «и ещё N»
const LENDER_CHIPS = 5;
const NEW_LOAN = Object.freeze({ interest: 'none', accrual: 'days', due_date: null });
const ACCRUAL_HINT = {
  days: 'по дням — месяц считается за 30 дней',
  months: 'по месяцам — ставка за каждый месяц от даты займа',
};
const SUPPLIER_DEBTS = new Set(['credit', 'pay', 'refund']);
const pairCurrencyOf = (record) => (record.debt === 'credit' ? record.currency : record.settle_currency ?? record.currency);
// Stage 6: the presets that open a car mode (their kinds stay; «Расход на машину» is a plain
// expense with the car).
const CAR_DRAFTS = new Set(['car_in', 'car_give', 'car_work', 'car_back', 'car_sell']);
// The head of a car mode says which button of the car card opened it (review ux-5).
const CAR_TITLES = {
  car_in: 'Получили машину', car_give: 'Передать', car_work: 'Зачесть работы', car_back: 'Вернули деньгами', car_sell: 'Продано',
};
const KIND_WORDS = { out: 'Расход', in: 'Приход', move: 'Перевод', give: 'Выдать' };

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
  // Stage 5 presets (plan §5.2): a debt action (`draft=` with party, currency, loan,
  // person), an expense from a wallet or to a party, a give to a person, a move from a
  // wallet, any of them on a past date.
  const asked = (key) => (mode === 'new' ? params?.get(key) || null : null);
  // Stage 6: the template mode (`/new?mode=template[&template=]`) — a new regular payment or
  // «Изменить запись» of one; «Сохранить» writes the template, never a record.
  const templateMode = mode === 'new' && asked('mode') === 'template';
  const draftType = DRAFT_TYPES.includes(asked('draft')) && !presetObject && !presetCategory && !templateMode ? asked('draft') : null;
  const paramParty = asked('party');
  const paramCurrency = CURRENCIES.some((row) => row.code === asked('currency')) ? asked('currency') : null;
  const paramLoan = asked('loan');
  const paramPerson = asked('person');
  const paramWallet = asked('wallet');
  const paramTo = asked('to');
  const paramFrom = asked('from');
  const paramDate = isIsoDate(asked('date')) && asked('date') <= today ? asked('date') : null;
  // Stage 6 presets: the car of `draft=car_*`, the template and month of `draft=template`.
  const paramCar = asked('car');
  const paramTemplate = asked('template');
  const paramPeriod = asked('period');
  const askedKind = params?.get('kind');
  const state = {
    // A template's kind comes with the template (null until the directories are read).
    kind: draftType ? DRAFT_KINDS[draftType]
      : KINDS.some((kind) => kind.key === askedKind) && !presetObject && !presetCategory && !templateMode ? askedKind : templateMode ? null : 'out',
    debt: false,
    // Stage 5: 'pay' | 'refund' | 'borrow' | 'repay' | null (a credit stays `debt`).
    debtKind: ['pay', 'refund', 'borrow', 'repay'].includes(draftType) ? draftType : null,
    // The debt's currency: the pair of a pay / refund, the loan's of a repay.
    settle_currency: null,
    loan_id: null,
    // A borrow that opens a loan: its terms ({ interest, accrual, due_date }), else null.
    newLoan: null,
    // «Отдать до» of a credit.
    due_date: null,
    // «в т. ч. проценты» typed (or kept from the record): no longer follows the date.
    interestTyped: false,
    date: paramDate ?? today,
    typed: { ...EMPTY_TYPED },
    // The rate was typed on the keypad in this form session: only then is it written to
    // «Курсы» (plan 4.2.1). A record's own rate shown for an edit is not.
    rateTyped: false,
    target: 'amount',
    // An edit and «Повторить» come with the amount: the keypad starts folded (one tap to save).
    // A draft opens it (or not) when its numbers are in; «Заём» has no amount to wait for.
    keypadOpen: mode === 'new' && (!draftType || draftType === 'borrow'),
    currency: 'KGS',
    to_currency: 'KGS',
    wallet_id: null,
    walletManual: false,
    to_wallet_id: null,
    category_id: null,
    // The expense category was chosen by hand (a chip, «+ Категория», a «за что» of another
    // category, a preset, the record of an edit or «Повторить»), not filled by «Недавние»
    // or a «Кто»: a «Кто» with no expenses keeps it (SPEC §6.2, by the user's request).
    categoryManual: false,
    // The car of «Расход на машину» (the car card's «+»): «Недавние» and «Кто» of a car
    // category keep it, as objectManual keeps the object card's object (stage 6).
    carManual: null,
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
    // Stage 6: the template month this record pays («Оплатить», an edit of a payment).
    template_id: null,
    period: null,
    // An approximate template's usual sum: «Обычно ≈ …» while the amount is empty.
    usualAmount: null,
  };
  // The directories as read (and as rows added here return them): refs are derived from
  // them, so a row added in «Ещё…» is in every list at once (plan 2.5).
  let tables = null;
  let readRecords = [];
  let refs = null;
  // Writes of «Добавить» and moves of an added «за что» still running: «Сохранить» waits.
  const inflight = new Set();
  // «За что» rows this form created (not taken, not revived): unused, they follow the
  // category (SPEC §6.2, plan 2.6). dbCategory: where each one is in the database.
  const addedHere = new Set();
  const dbCategory = new Map();
  let moveChain = Promise.resolve();
  let queuedMoves = 0;
  // «Возвращено из архива: «…»», shown when the picker that brought the row back closes.
  let notice = null;
  let waiting = mode !== 'new'; // the record of an edit or «Повторить» is not read yet
  let saving = false;
  let storeRecords = null; // every record (js/store.js) for the minus warning; null until read
  const balances = new Map(); // balance memo by wallet × currency × date (plan §3)
  // Numbers from the store's records (pair debts, loan states, debtAt), remembered until
  // they are read again (stage 5).
  const derived = new Map();
  // A `draft=` preset waits for the store view (its numbers); the window shows at once.
  let drafting = Boolean(draftType);
  // An edit or «Повторить» of a repay that has interest: «в т. ч. проценты» stays shown
  // even for a loan «Без процентов» (an imported repay, stage-5 plan §9).
  let keepInterest = false;
  // «Изменить» of a repay migrated from 1.7.x (SPEC §11): «в т. ч. проценты» stays shown for
  // the whole edit, whichever loan is picked (enterRepay resets keepInterest, not this).
  let migratedEdit = false;
  let editRecord = null; // the stored record of «Изменить» (checkRecord: only new interest warns)
  let editLoanId = null; // the loan of the record being edited (its loan-line says so)
  let templateRow = null; // the template of `/new?mode=template&template=` (its draft is edited)

  // Skeleton first: the window shows at once, the chips fill in when the data is read.
  const modeBox = el('div', { class: 'nr-mode-slot' });
  const dateButton = el('button', { class: 'nr-date', type: 'button', 'data-testid': 'date-pill', onClick: openDateSheet });
  const kindsBar = el('div', { class: 'segments nr-kinds', role: 'radiogroup', 'aria-label': 'Вид записи', 'data-no-swipe': true });
  const head = el('header', { class: 'nr-head' },
    el('div', { class: 'nr-top' }, backButton('#/', { modal: true }), modeBox, dateButton),
    kindsBar);
  // The card of a debt mode (who, the debt, «Весь долг»), between the header and the amount.
  const cardBox = el('div', { class: 'nr-debt-slot' });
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
      renderNoteHints();
      renderDock();
    },
    onFocus: () => {
      renderNoteHints();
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
  // Past notes of the «Кому» / «От кого» under the note (SPEC §8.2): below the keypad, so the
  // chips above it never move.
  const noteHintsBox = el('div', { class: 'nr-note-hints', 'data-testid': 'note-hints', hidden: true });
  const keypad = createKeypad({ onKey: press });
  const warningsBox = el('div', { class: 'nr-warnings', 'aria-live': 'polite', hidden: true });
  const saveButton = el('button', { class: 'button button-primary button-save nr-save', type: 'button', 'data-testid': 'save', onClick: save });
  const dock = el('div', { class: 'nr-dock' }, keypad, warningsBox, saveButton);
  if (mode === 'edit') view.dataset.mode = 'edit';
  view.replaceChildren(head, cardBox, moneyBlock, quick, details, dock);
  attachKindSwipe();
  renderAll();

  // A draft reads the store view with the debts (its numbers, < 1 s, plan §6); stage 6 adds
  // the cars (debts bring them) and, for a template, the paid months.
  const viewJob = draftType ? getView({ debts: true, cars: true, due: draftType === 'template', today }) : null;
  // The order of the «Машина» chips, per refs (carChipRows).
  const carOrders = new WeakMap();

  const refsJob = loadRefs().then((loaded) => {
    if (!isCurrent()) return false;
    refs = loaded;
    if (mode !== 'new' && !applyRecord(loaded.record)) return false;
    if (templateMode && !startTemplate()) return false;
    waiting = false;
    if (!state.kind) state.kind = templateKind();
    // Defaults first: a preset's wallet or party (with its last expense's wallet) wins.
    applyKindDefaults();
    applyPresets();
    renderAll();
    return true;
  }).catch((error) => {
    if (!isCurrent()) return false;
    toast(`Не получилось открыть: ${error?.message ?? String(error)}`);
    return false;
  });

  if (viewJob) {
    Promise.all([refsJob, viewJob]).then(([ready, store]) => {
      if (!isCurrent() || !ready) return;
      storeRecords = store.records;
      balances.clear();
      derived.clear();
      applyDraft(store);
      renderAll();
    }).catch((error) => {
      if (!isCurrent()) return;
      drafting = false;
      if (refs) {
        leaveDraft();
        renderAll();
      }
      toast(`Не получилось посчитать: ${error?.message ?? String(error)}`);
    });
  }

  // The store's records (all of them) for the minus, advance and overpay warnings and the
  // debt cards; «Сохранить» never waits for them.
  (viewJob ? viewJob.then((store) => store.records) : getRecords()).then((list) => {
    if (storeRecords === list) return; // the draft took them already
    storeRecords = list;
    balances.clear();
    derived.clear();
    if (!isCurrent() || !refs || waiting) return;
    syncInterest();
    renderAll();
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
    const [records, wallets, categories, parties, objects, purposes, tags, rates, loans, templates, record] = await Promise.all([
      db.records.orderBy('number').reverse().limit(RECORDS_READ).toArray(),
      db.wallets.toArray(),
      db.categories.toArray(),
      db.parties.toArray(),
      db.objects.toArray(),
      db.purposes.toArray(),
      db.tags.toArray(),
      db.rates.toArray(),
      db.loans.toArray(),
      db.templates.toArray(),
      recordId ? db.records.get(recordId) : null,
    ]);
    tables = {
      wallets, categories, parties, objects, purposes, tags, rates, loans, templates,
    };
    readRecords = records;
    return deriveRefs(tables, records, record ?? null);
  }

  // A row written by «Добавить» (or a moved / merged «за что») into the form's tables:
  // replaced by id or appended, removeId dropped; every list is derived again, so a row
  // back from the archive leaves «В архиве» by itself.
  function acceptRow(table, row, { removeId = null } = {}) {
    if (!tables || !row) return;
    const rows = tables[table].filter((item) => item.id !== removeId);
    const index = rows.findIndex((item) => item.id === row.id);
    if (index >= 0) rows[index] = row;
    else rows.push(row);
    tables = { ...tables, [table]: rows };
    refs = deriveRefs(tables, readRecords, refs?.record ?? null);
  }

  // Everything the form uses, from the raw tables and the newest records. Pure.
  function deriveRefs(raw, records, record) {
    const {
      wallets, categories, parties, objects, purposes, tags, rates, loans, templates,
    } = raw;
    const live = records.filter((row) => !row.deleted_at);
    // Refs of ledger.js (archived rows included) for checkRecord, describe.js and the toast.
    const all = makeRefs({
      wallets, categories, purposes, parties, objects, tags, loans, rates, templates,
    });
    const { walletById, categoryById } = all;
    const isCar = (id) => walletById.get(id)?.kind === 'car';
    const isService = (id) => SERVICE_CATEGORY_CODES.includes(categoryById.get(id)?.code);
    const usableWallets = wallets.filter((row) => !row.archived && row.kind !== 'car').sort(byPosition);
    const boss = wallets.find((row) => row.boss) ?? null;
    const isPerson = (id) => walletById.get(id)?.kind === 'person' && !walletById.get(id)?.boss;
    const sources = sourceCategories(categories);
    const sourceIds = new Set(sources.map((row) => row.id));
    return {
      tables: raw,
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
      // Stage 5: «Заём» (set by a borrow only) and «Возврат от поставщика» (a refund's source).
      loanCategory: categories.find((row) => row.kind === 'in' && row.code === 'loan' && !row.archived) ?? null,
      refundCategory: categories.find((row) => row.kind === 'in' && row.code === 'supplier_refund') ?? null,
      borrows: live.filter((row) => row.kind === 'in' && row.debt === 'borrow'),
      gives: live.filter((row) => row.kind === 'move' && isPerson(row.to_wallet_id) && !isCar(row.wallet_id)),
      moves: live.filter((row) => row.kind === 'move' && !isCar(row.wallet_id) && !isCar(row.to_wallet_id)
        && !(boss && row.wallet_id === boss.id) && !isPerson(row.to_wallet_id)),
      // Stage 6: «Машина по бартеру» (set by «Получили машину» only), the receipts (their
      // buyers come first in «От кого») and the transfers from cars (their contractors come
      // first in «Кому» of «Передать»).
      carCategory: categories.find((row) => row.kind === 'in' && row.code === 'car_income') ?? null,
      receipts: live.filter((row) => isCarReceipt(row, all)),
      transfers: live.filter((row) => row.kind === 'out' && !row.debt && isCar(row.wallet_id) && row.party_id),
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
    Object.assign(state, fields, {
      typed: { ...EMPTY_TYPED, ...fields.typed }, walletManual: true, categoryManual: Boolean(fields.category_id), keypadOpen: false, target: 'amount',
    });
    // «в т. ч. проценты» stays for a repay that has interest, and in «Изменить» of a repay
    // migrated from 1.7.x, whose interest may sit inside the amount (SPEC §11, §6.2).
    keepInterest = record.debt === 'repay' && Number.isSafeInteger(record.interest) && record.interest > 0;
    migratedEdit = mode === 'edit' && record.debt === 'repay' && record.import_ref?.table === 'transactions';
    if (mode === 'edit') {
      editLoanId = record.loan_id ?? null;
      editRecord = record;
    }
    noteInput.value = state.note;
    // A debt has no wallet: «Оплачено» then starts from the last one used.
    if (!state.wallet_id) state.wallet_id = defaultWallet(refs.expenses, usable) ?? refs.wallets.find((row) => row.kind === 'money')?.id ?? null;
    // «Повторить» of «Получили машину»: a car has one receipt, the car is chosen anew.
    if (mode === 'repeat' && isCarReceipt(record, refs.all)) Object.assign(state, { wallet_id: null, car_id: null });
    return true;
  }

  // `/new?mode=template&template=`: the template's draft into the form (its wallet when it is
  // still offered, else the kind's default). A deleted or unknown template goes back with
  // the reason. → whether the form goes on
  function startTemplate() {
    if (!paramTemplate) return true;
    const row = refs.all.templateById.get(paramTemplate) ?? null;
    if (!row || row.deleted_at) {
      toast(TEMPLATE_GONE);
      goBack('/templates');
      return false;
    }
    templateRow = row;
    const fields = formFromRecord({ ...templateDraftOf(row.draft), date: today, debt: null }, refs.all, { mode: 'new', today, rateOnDate: rateRowOn });
    Object.assign(state, fields, {
      typed: { ...EMPTY_TYPED, ...fields.typed },
      walletManual: usable(fields.wallet_id),
      categoryManual: Boolean(fields.category_id),
      keypadOpen: !fields.typed.amount,
      target: 'amount',
    });
    noteInput.value = state.note;
    return true;
  }

  // The kind of `draft=template` (its DRAFT_KINDS is null) from the template's draft; a new
  // template (template mode) starts as «Расход».
  function templateKind() {
    const own = paramTemplate ? refs.all.templateById.get(paramTemplate)?.draft ?? null : null;
    if (!own || !['out', 'in', 'move'].includes(own.kind)) return 'out';
    return formKindOf({ ...own, debt: null }, refs.all).kind;
  }

  // `/new?object=` and `/new?category=`: an expense with that object or category.
  // Stage 5: `/new?wallet=` an expense from that wallet, `/new?party=` an expense to that
  // party, `/new?kind=give&to=` a give to that person, `/new?kind=move&from=` a move from
  // that wallet; a draft shows its kind, mode and who at once (its numbers come later).
  function applyPresets() {
    if (draftType) {
      startDraft();
      return;
    }
    const given = (id) => {
      const row = wallet(id);
      return row && row.kind !== 'car' ? row : null;
    };
    if (state.kind === 'out' && given(paramWallet)) {
      state.wallet_id = paramWallet;
      state.walletManual = true;
    }
    if (state.kind === 'move' && given(paramFrom)) {
      state.wallet_id = paramFrom;
      state.walletManual = true;
    }
    if (state.kind === 'give' && given(paramTo)?.kind === 'person' && !given(paramTo).boss) state.to_wallet_id = paramTo;
    if (state.kind === 'out' && paramParty && party(paramParty)) applyParty(paramParty);
    if (presetObject && object(presetObject)) {
      state.object_id = presetObject;
      state.objectManual = presetObject;
    }
    const preset = presetCategory ? category(presetCategory) : null;
    if (preset && refs.outCategories.includes(preset)) {
      state.category_id = preset.id;
      state.categoryManual = true;
      if (preset.object_rule === 'hidden' || preset.car_field) state.object_id = null;
    }
  }

  // `/new?draft=`, before the store has answered: the kind, the mode and who (party,
  // loan, person, «Шеф») from the directories, so the window shows what it is at once.
  function startDraft() {
    if (draftType === 'template') return; // its kind is in already; the rest comes with the view
    if (CAR_DRAFTS.has(draftType) || draftType === 'car_cost') {
      startCarDraft();
      return;
    }
    const who = paramParty && party(paramParty) ? paramParty : null;
    const currency = paramCurrency ?? 'KGS';
    if (draftType === 'pay' || draftType === 'refund') {
      Object.assign(state, {
        debtKind: draftType, party_id: who, currency, settle_currency: currency, source: draftType === 'refund' ? refs.refundCategory?.id ?? null : null,
      });
      return;
    }
    if (draftType === 'repay' || draftType === 'borrow') {
      const loan = paramLoan ? refs.all.loanById.get(paramLoan) ?? null : null;
      Object.assign(state, {
        debtKind: draftType,
        loan_id: loan?.id ?? null,
        party_id: loan?.party_id ?? null,
        currency: loan?.currency ?? state.currency,
        settle_currency: draftType === 'repay' ? loan?.currency ?? null : null,
        source: draftType === 'borrow' ? refs.loanCategory?.id ?? null : null,
      });
      return;
    }
    const person = wallet(paramPerson)?.kind === 'person' && !wallet(paramPerson).boss ? paramPerson : null;
    Object.assign(state, { currency, to_currency: currency });
    if (draftType === 'rest' && person) Object.assign(state, { wallet_id: person, walletManual: true });
    if (draftType === 'payback' && person) state.to_wallet_id = person;
    if (draftType === 'boss' && refs.boss) state.to_wallet_id = refs.boss.id;
  }

  // `draft=car_*` before the store has answered: the car and its currency at once (the
  // numbers come with the view); «Получили машину» shows the source «Машина».
  function startCarDraft() {
    const car = wallet(paramCar)?.kind === 'car' ? wallet(paramCar) : null;
    if (draftType === 'car_in') {
      Object.assign(state, {
        source: refs.carCategory?.id ?? null, party_id: null, object_id: null, purpose_id: null, wallet_id: car?.id ?? null, car_id: car?.id ?? null, walletManual: true,
      });
      if (car?.currency) state.currency = car.currency;
      return;
    }
    if (!car) return;
    if (draftType === 'car_cost') {
      Object.assign(state, { car_id: car.id, carManual: car.id });
      return;
    }
    Object.assign(state, {
      wallet_id: car.id, walletManual: true, currency: car.currency ?? 'KGS', to_currency: car.currency ?? 'KGS',
    });
  }

  // The store view is in: the preset of js/drafts.js fills the form (plan §3.7). A filled
  // amount starts with the keypad folded (the mode card, «Весь долг» and «Сохранить» in
  // view); else it opens on the first empty money field.
  function applyDraft(store) {
    drafting = false;
    const preset = draftPreset(store, draftType, {
      partyId: paramParty, currency: paramCurrency, loanId: paramLoan, personId: paramPerson, carId: paramCar, templateId: paramTemplate, period: paramPeriod, today, date: state.date,
    });
    if (!preset) {
      leaveDraft();
      renderAll();
      toast(draftEmptyText(store, draftType, { templateId: paramTemplate }));
      return;
    }
    const typedBefore = state.typed.amount;
    const fields = formFromRecord(preset, refs.all, { mode: 'new', today, rateOnDate: rateRowOn });
    // A template's category and the car category of «Расход на машину» count as chosen: a
    // «Кто» with no expenses keeps them (SPEC §6.2).
    const ownCategory = Boolean(fields.category_id) && (draftType === 'template' || draftType === 'car_cost');
    Object.assign(state, fields, {
      typed: { ...EMPTY_TYPED, ...fields.typed },
      walletManual: true,
      categoryManual: ownCategory,
      target: 'amount',
      flash: null,
      usualAmount: preset.usual_amount ?? null,
      carManual: draftType === 'car_cost' ? preset.car_id ?? null : null,
    });
    if (!state.typed.amount && typedBefore && preset.amount === null) state.typed.amount = typedBefore;
    noteInput.value = state.note; // a template's note
    // A car mode keeps the car wallet (and «Получили машину» an empty one until a car is chosen).
    if (!usable(state.wallet_id) && !wallet(state.wallet_id)?.boss && !CAR_DRAFTS.has(draftType)) {
      state.walletManual = false;
      applyKindDefaults();
    }
    const filled = state.debtKind === 'repay' ? Boolean(state.typed.interest) : Boolean(state.typed.amount);
    // A borrow's amount typed while the view was read: the keypad stays under the finger.
    state.keypadOpen = !filled || (preset.amount === null && Boolean(typedBefore));
    if (!filled) state.target = state.debtKind === 'repay' && repayInLoanCurrency(state) ? 'principal' : 'amount';
    // «Продано»: the car's balance goes, what came for it is typed (plan §5.2).
    if (draftType === 'car_sell' && filled) {
      state.keypadOpen = true;
      state.target = 'to_amount';
    }
  }

  // Nothing to pay or return (or the view could not be read): a plain new record of that
  // kind — an expense to that party for «Оплатить».
  function leaveDraft() {
    clearDebt();
    state.keypadOpen = true;
    state.target = 'amount';
    // An unknown car (stage 6): a plain record of the kind, from a money wallet.
    if (wallet(state.wallet_id)?.kind === 'car' || isCarIncome()) {
      Object.assign(state, { wallet_id: null, car_id: null, walletManual: false, source: state.kind === 'in' ? null : state.source });
      if (state.kind !== 'in') applyKindDefaults();
    }
    if (state.kind === 'in') {
      state.source = null;
      applyKindDefaults();
    } else if (state.kind === 'out') {
      state.party_id = null;
      if (draftType === 'pay' && paramParty && party(paramParty)) applyParty(paramParty);
    }
  }

  // Leaves every debt mode: a plain record of the kind (the fields the mode typed go).
  function clearDebt() {
    Object.assign(state, {
      debtKind: null, settle_currency: null, loan_id: null, newLoan: null, interestTyped: false,
    });
    Object.assign(state.typed, {
      settle: '', principal: '', interest: '', rate_percent: '', fixed_amount: '',
    });
    keepInterest = false;
  }

  function wallet(id) { return refs?.walletById.get(id) ?? null; }
  function category(id = state.category_id) { return refs?.categoryById.get(id) ?? null; }
  function party(id) { return refs?.partyById.get(id) ?? null; }
  function object(id) { return refs?.objectById.get(id) ?? null; }
  function purpose(id) { return refs?.purposeById.get(id) ?? null; }
  function tag(id) { return refs?.tagById.get(id) ?? null; }
  function usable(id) { return Boolean(id && refs?.wallets.some((row) => row.id === id)); }
  // Stage 2 archives rows and finishes objects: chips built from past records skip them
  // (they stay reachable through «Ещё…»). A car archived in «Ещё → Справочники → Машины»
  // too (0.4.4): its chip and picker row are gone, a combination must not bring it back.
  function offeredParty(id) { return Boolean(id) && !party(id)?.archived; }
  function offeredCombo(record) {
    return !party(record.party_id)?.archived && !purpose(record.purpose_id)?.archived && !category(record.category_id)?.archived
      && object(record.object_id)?.status !== 'done' && !wallet(record.car_id)?.archived;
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

  // A repay in the loan's currency: the amount is «Основной долг» + «в т. ч. проценты».
  function amountMinor() {
    if (state.debtKind === 'repay' && repayInLoanCurrency(state)) return partMinor('principal') + partMinor('interest');
    return parseAmount(state.typed.amount) ?? 0;
  }
  function partMinor(field) { return parseAmount(state.typed[field]) ?? 0; }
  function isMove() { return state.kind === 'move'; }
  function isExchange() { return isMove() && state.to_currency !== state.currency; }
  function sameCurrencyMove() { return isMove() && !isExchange(); }

  function toAmountMinor() {
    if (sameCurrencyMove() && !state.typed.to_amount) return amountMinor();
    return parseAmount(state.typed.to_amount) ?? 0;
  }

  // Whether the record needs a rate of its own currency (an exchange with som gets it
  // from the two amounts). Out of a car it always does: «Продано» for сом is priced at the
  // car's receipt rate, not at the two amounts (stage-6 plan §3.1).
  function needsRate() {
    if (sourceCar()) return state.currency !== 'KGS';
    return state.currency !== 'KGS' && !(isExchange() && state.to_currency === 'KGS');
  }

  function rateInfo() {
    if (state.currency === 'KGS') return { rate: RATE_ONE };
    // Out of a car: its receipt rate (SPEC §4.3 «Курс записей машины»), never typed.
    const receipt = receiptRate();
    if (receipt) return { rate: receipt, receipt: true };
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
    if (state.debtKind) return missingDebt();
    if (!(amountMinor() > 0)) return { field: 'amount', hint: 'Введите сумму' };
    if (state.kind === 'out') {
      const cat = category();
      const fromCar = Boolean(sourceCar());
      if (!cat) return { field: 'category', hint: 'Выберите категорию' };
      // Out of a car: a contractor always (a legacy record of the import may have none).
      if ((cat.party_required || (fromCar && !editRecord?.import_ref)) && !state.party_id) {
        return { field: 'party', hint: fromCar ? 'Выберите, кому передали' : 'Выберите, кому' };
      }
      // On a car wallet the car is the wallet (ledger.js).
      if (cat.car_field && !state.car_id && !fromCar) return { field: 'object', hint: 'Выберите машину' };
      if (cat.object_rule === 'required' && !state.object_id) return { field: 'object', hint: 'Выберите объект' };
      if (!state.debt && !state.wallet_id) return { field: 'wallet', hint: 'Выберите кошелёк' };
    } else if (state.kind === 'in') {
      if (!state.source) return { field: 'source', hint: 'Выберите, откуда деньги' };
      if (carIn() && !state.wallet_id) return { field: 'wallet', hint: 'Выберите машину' };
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

  // The same for the debt modes (stage-5 plan §3.1: the messages of ledger.js).
  function missingDebt() {
    const kind = state.debtKind;
    if (kind === 'repay') {
      if (!state.loan_id) return { field: 'loan', hint: 'Выберите заём' };
      if (!repayInLoanCurrency(state) && !(amountMinor() > 0)) return { field: 'amount', hint: 'Введите сумму' };
      if (!(partMinor('principal') + partMinor('interest') > 0)) return { field: 'principal', hint: 'Введите основной долг или проценты' };
    } else {
      if (!(amountMinor() > 0)) return { field: 'amount', hint: 'Введите сумму' };
      if (kind === 'borrow') {
        if (!state.party_id) return { field: 'party', hint: 'Выберите, от кого' };
        if (!state.newLoan && !state.loan_id) return { field: 'loan', hint: 'Выберите заём' };
        if (state.newLoan?.interest === 'month' && !parseRatePercent(state.typed.rate_percent)) return { field: 'rate_percent', hint: 'Введите ставку' };
      } else {
        if (!state.party_id) return { field: 'party', hint: kind === 'pay' ? 'Выберите, кому' : 'Выберите, от кого' };
        if (settleInOther() && !(partMinor('settle') > 0)) return { field: 'settle', hint: 'Введите, сколько погашено в валюте долга' };
      }
    }
    if (!state.wallet_id) return { field: 'wallet', hint: 'Выберите кошелёк' };
    if (needsRate() && !rateInfo().rate) return { field: 'rate', hint: 'Введите курс' };
    return null;
  }

  // The RecordDraft of what the form shows (plan 4.0). Every id is a real row: names are
  // written at «Добавить» (SPEC §6.2 «Добавить сразу»).
  function draft() {
    const values = typedValues(state, { rateOnDate: rateRowOn, rateTyped: state.rateTyped });
    // Out of a car the rate shown goes (ledger.js takes the receipt rate; a car without one
    // yet: the typed or the day's rate, «Продано» for сом too).
    if (sourceCar() && state.currency !== 'KGS') values.rate = rateInfo().rate ?? null;
    return buildDraft({
      ...state,
      id: editId,
      ...values,
    }, { bossId: refs.boss?.id ?? null });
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

  // SPEC §7.2 for the draft, as ledger.js will check it: { errors, warnings }. Stage 6: the
  // car's records and the paid months from the store's records (a second receipt, the car's
  // currency, a month paid twice); the template mode checks a template.
  function check() {
    const record = draft();
    if (templateMode) return templateCheck(record);
    return checkRecord(record, {
      today,
      refs: refs.all,
      balanceAt: balanceAt(),
      debtAt: debtAt(),
      excludeId: editId,
      before: editRecord,
      carRecords: carRecordsAt(),
      templatePaid: templatePaidAt(),
    });
  }

  // The template mode (plan §5.2): the record's fields as checkRecord sees them today, no
  // balances (a template moves no money yet), then checkTemplate's own rules (no car, no
  // service category, the amount of «точная»).
  function templateCheck(record) {
    const { errors } = checkRecord(record, { today, refs: refs.all });
    const own = checkTemplate({ draft: templateDraftOf(record) }, {
      refs: refs.all, partial: true, stored: { amount_fixed: templateRow ? templateRow.amount_fixed !== false : true },
    });
    const more = own.errors.filter((error) => !errors.some((item) => item.field === error.field));
    return { errors: [...errors, ...more], warnings: [] };
  }

  // ctx.carRecords of checkRecord (stage-6 plan §3.1): the live records of a car wallet
  // (either side); null until the store has answered.
  function carRecordsAt() {
    if (!storeRecords) return null;
    return (carId) => remember(`car|${carId}`, () => storeRecords.filter((row) => !row.deleted_at && (row.wallet_id === carId || row.to_wallet_id === carId)));
  }

  // ctx.templatePaid: the number of another live record paying that month, or null.
  function templatePaidAt() {
    if (!storeRecords) return null;
    return (templateId, period, { excludeId = null } = {}) => remember(`paid|${templateId}|${period}|${excludeId ?? ''}`, () => {
      let found = null;
      for (const row of storeRecords) {
        if (row.deleted_at || row.template_id !== templateId || row.period !== period || row.id === excludeId) continue;
        if (!found || (row.number ?? 0) < (found.number ?? 0)) found = row;
      }
      return found?.number ?? null;
    });
  }

  // Stage-5 numbers from the store's records ------------------------------------------

  // A value worked out from the store's records, remembered until they are read again.
  function remember(key, compute) {
    if (!derived.has(key)) {
      if (derived.size > 96) derived.clear();
      derived.set(key, compute());
    }
    return derived.get(key);
  }

  // The live records without the edited one: every card number of an edit leaves it out
  // (plan §5.2), as debtAt does for the warnings.
  function otherRecords() {
    return remember('others', () => storeRecords.filter((row) => !row.deleted_at && row.id !== editId));
  }

  function recordById(id) {
    return remember('byId', () => new Map(otherRecords().map((row) => [row.id, row]))).get(id) ?? null;
  }

  // ctx.debtAt of checkRecord (plan §3.1): a pair debt or a loan principal at the END of a
  // date; null until the store has answered (no debt warnings yet, «Сохранить» never waits).
  function debtAt() {
    if (!storeRecords) return null;
    return (kind, id, currency, date, { excludeId = null } = {}) => remember(`at|${kind}|${id}|${currency ?? ''}|${date}|${excludeId ?? ''}`,
      () => (kind === 'loan' ? loanPrincipalAt(storeRecords, id, date, { excludeId }) : pairDebtAt(storeRecords, id, currency, date, { excludeId })));
  }

  // Pair debts 'party|currency' → integer at the end of a date (minus: an advance).
  function pairsAt(date) {
    if (!storeRecords) return null;
    return remember(`pairs|${date}`, () => supplierDebts(otherRecords().filter((row) => row.date <= date && SUPPLIER_DEBTS.has(row.debt))));
  }

  // One pair at the end of a date: debt, open items (oldest first), advance. null until read.
  function pairAt(partyId, currency, date) {
    if (!storeRecords || !partyId) return null;
    return remember(`pair|${partyId}|${currency}|${date}`, () => {
      const list = otherRecords().filter((row) => row.date <= date && row.party_id === partyId && SUPPLIER_DEBTS.has(row.debt)
        && pairCurrencyOf(row) === currency);
      // Overdue on the record's date: a back-dated pay is not told about a later срок.
      return supplierState(list, null, { today: date }).get(`${partyId}|${currency}`)
        ?? { party_id: partyId, currency, debt: 0, open: [], advance: 0 };
    });
  }

  // LoanState of every live loan at a date (asOf = until = the date, plan §5.2).
  function loansAt(date) {
    if (!storeRecords) return null;
    return remember(`loans|${date}`, () => loanStates(otherRecords(), refs.all.loans, { asOf: date, until: date }));
  }

  function loanAt(loan, date = state.date) {
    if (!loan || !storeRecords) return null;
    return loansAt(date).get(loan.id) ?? remember(`loan|${loan.id}|${date}`, () => loanState(loan, otherRecords(), { asOf: date, until: date }));
  }

  function currentLoan() { return state.loan_id ? refs?.all.loanById.get(state.loan_id) ?? null : null; }
  function debtCurrency() { return state.settle_currency ?? state.currency; }
  // A pay or a refund in another currency than the debt: «Погашено в валюте долга».
  function settleInOther() {
    return (state.debtKind === 'pay' || state.debtKind === 'refund') && debtCurrency() !== state.currency;
  }
  function typedOf(minor) { return Number.isSafeInteger(minor) && minor > 0 ? typedAmount(minor) : ''; }
  // «05.11» this year, «05.11.2023» before (a paper archive must not read as this year).
  function shortDate(date) {
    const [year, month, day] = date.split('-');
    return year === today.slice(0, 4) ? `${day}.${month}` : `${day}.${month}.${year}`;
  }
  function kgsOf(minor, currency) {
    if (currency === 'KGS') return minor;
    const rate = rateRowOn(currency, state.date)?.rate;
    return rate ? toKgs(minor, rate) : 0;
  }

  // Actions ---------------------------------------------------------------------------

  function press(key) {
    const target = state.target;
    // A draft's amounts are on the way (a borrow's amount is the user's to type).
    if (drafting && !(draftType === 'borrow' && target === 'amount')) return;
    const options = target === 'qty' ? { decimals: 3 }
      : target === 'rate' ? { decimals: 4, maxWhole: 6 }
        : target === 'rate_percent' ? { decimals: 2, maxWhole: 4 } : undefined;
    state.typed[target] = pressKey(state.typed[target], key, options);
    if (target === 'rate') state.rateTyped = true;
    if (target === 'interest') state.interestTyped = true;
    if (state.flash === target) state.flash = null;
    renderMoney();
    if (target === 'qty') renderDetails();
    if (state.debtKind) renderCard(); // «Весь долг» shows whether the typed amount is the whole
    renderDock();
    // The amount in words may wrap to another line while typing.
    fit();
  }

  function openKeypad(target) {
    if (drafting && !(draftType === 'borrow' && target === 'amount')) return;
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
    // An edit never changes the kind (delete and enter anew, plan D6); neither does a month
    // of a regular payment nor a car mode (stage 6).
    if (!kind || kind === state.kind || mode === 'edit' || waiting || drafting || kindFixed()) return;
    clearDebt(); // another kind leaves «Оплата долга», «Возврат займа», «Заём», «Возврат аванса»
    state.due_date = null;
    Object.assign(state, {
      kind, debt: false, category_id: null, categoryManual: false, party_id: null, object_id: kind === 'out' ? state.objectManual : null, car_id: null,
      purpose_id: null, tag_ids: [], source: null, to_wallet_id: null, to_currency: state.currency, categoryOpen: false, flash: null, walletManual: false,
    });
    state.typed.to_amount = '';
    state.typed.qty = '';
    if (state.target !== 'rate') state.target = 'amount';
    if (!state.typed.amount) state.keypadOpen = true;
    applyKindDefaults();
    renderAll();
  }

  // The card numbers follow the date (end of that day); the typed amounts stay.
  function setDate(date) {
    state.date = date;
    syncInterest();
    if (state.debtKind === 'borrow' && !state.newLoan) pickLoan();
    renderAll();
  }

  // The object for a category: none where the category has no object (or takes a car's).
  function objectFor(categoryId, id) {
    const cat = category(categoryId);
    return cat && (cat.object_rule === 'hidden' || cat.car_field) ? null : id ?? null;
  }

  // A recent combination: who, object, for what, with its category and wallet. A
  // wallet chosen by hand stays (SPEC §6.2), so does the object of the object card's
  // «+»; tags are not taken. An archived «за что» or car and a finished object are not
  // taken either (§6.2 «Архив в форме»): the «Кто» chip replays the party's last expense
  // even when «Недавние» hide it, so that field stays empty instead (a required object
  // and a car then ask for one: «Выберите объект» / «Выберите машину»).
  function applyCombo(record) {
    state.category_id = record.category_id;
    state.categoryManual = false;
    state.party_id = record.party_id;
    state.object_id = state.objectManual ? objectFor(record.category_id, state.objectManual)
      : object(record.object_id)?.status === 'done' ? null : record.object_id;
    // The car of «Расход на машину» stays with a car category (stage 6), as the object does.
    if (state.carManual && category(record.category_id)?.car_field) state.car_id = state.carManual;
    else state.car_id = wallet(record.car_id)?.archived ? null : record.car_id;
    state.purpose_id = purpose(record.purpose_id)?.archived ? null : record.purpose_id;
    if (!state.walletManual && usable(record.wallet_id)) state.wallet_id = record.wallet_id;
    state.categoryOpen = false;
  }

  // «Кто»: their last expense in a category that is not archived — its category, object,
  // for what and wallet; none — categories open. None and a category chosen by hand: it
  // stays, with its car, «за что» and object (SPEC §6.2, by the user's request: «Авто
  // бартер» → a car → a new «Кто»; «Архив в форме»).
  function applyParty(partyId) {
    const last = refs.expenses.find((row) => row.party_id === partyId && !category(row.category_id)?.archived);
    if (last) {
      applyCombo(last);
      return;
    }
    if (state.categoryManual && state.category_id) {
      state.party_id = partyId;
      return;
    }
    Object.assign(state, {
      party_id: partyId, category_id: null, categoryManual: false, object_id: state.objectManual, car_id: null, purpose_id: null, categoryOpen: true,
    });
  }

  function applySource(source) {
    const wasCar = isCarIncome();
    clearDebt(); // «Заём» and «Возврат аванса» are left by another source
    state.source = source;
    state.party_id = null;
    state.object_id = null;
    state.purpose_id = null;
    if (wasCar && !isCarIncome(source)) leaveCarIncome();
    if (source !== BOSS_SOURCE && category(source)?.code === 'accounting') {
      // By code; the stage-1 preview database has «Бухгалтерия» without one, so the norm stays a fallback.
      const accounting = refs.parties.find((row) => row.code === 'accounting') ?? refs.parties.find((row) => row.norm === 'бухгалтерия');
      state.party_id = accounting?.id ?? null;
    }
  }

  // Cars and regular payments (stage-6 plan §5.2) ------------------------------------

  // «Машина по бартеру»: the source of «Получили машину».
  function isCarIncome(source = state.source) {
    return Boolean(source) && source !== BOSS_SOURCE && category(source)?.code === 'car_income';
  }

  // «Получили машину»: an income «Машина по бартеру» into the car (its wallet and car_id).
  function carIn() { return state.kind === 'in' && !state.debtKind && isCarIncome(); }

  // The car an out or a move of the form comes from («Передать», «Зачесть работы»,
  // «Вернули деньгами», «Продано» and their edits), else null.
  function sourceCar() {
    if (state.kind !== 'out' && state.kind !== 'move') return null;
    const row = wallet(state.wallet_id);
    return row?.kind === 'car' ? row : null;
  }

  // The car's receipt rate when the form's money comes out of it in its currency, else null.
  function receiptRate() {
    const car = sourceCar();
    const rate = car?.car?.receipt_rate;
    return car && car.currency === state.currency && Number.isSafeInteger(rate) && rate > 0 ? rate : null;
  }

  // The kind stays: a month of a regular payment, a car mode, «Получили машину» of the car
  // card or the registry (the source chip «Машина» of a plain «Приход» does not lock it).
  function kindFixed() {
    return Boolean(state.template_id) || Boolean(sourceCar()) || (CAR_DRAFTS.has(draftType) && carIn());
  }

  // The chip «Машина» of «Приход»: «Получили машину», the car to choose.
  function enterCarIn() {
    if (carIn()) return;
    clearDebt();
    Object.assign(state, {
      source: refs.carCategory?.id ?? null, party_id: null, object_id: null, purpose_id: null, wallet_id: null, car_id: null, walletManual: true,
    });
  }

  // Out of «Получили машину» (another source, «Заём», another kind): a money wallet again.
  function leaveCarIncome() {
    Object.assign(state, { wallet_id: null, car_id: null, walletManual: false });
    applyKindDefaults();
  }

  // The car of «Получили машину»: its wallet and its car_id. The form's currency stays (the
  // car takes it with the receipt, SPEC §6.2).
  function setReceiptCar(id) {
    Object.assign(state, { wallet_id: id, car_id: id, walletManual: true });
    if (state.flash === 'wallet') state.flash = null;
  }

  // The cars that have «Получили» already (an edit's own does not count), from the store's
  // records (the newest ones until they are read): «Получили машину» offers the others.
  function receiptCarIds() {
    const list = storeRecords ?? readRecords;
    return remember(`receipts|${storeRecords ? 'all' : 'read'}`,
      () => new Set(list.filter((row) => row.id !== editId && isCarReceipt(row, refs.all)).map((row) => row.wallet_id)));
  }

  function freeCars() {
    const taken = receiptCarIds();
    return refs.cars.filter((row) => !taken.has(row.id));
  }

  // F6 «Машина» of «Получили машину»: the cars without «Получили»; «Добавить машину» takes
  // the form's currency (addCarInline, SPEC §6.2 «валюта машины — валюта формы до «Получили»»).
  function chooseReceiptCar() {
    const allCars = carRows(refs.all.wallets.filter((row) => row.kind === 'car'));
    const free = freeCars();
    pickName({
      title: 'Машина',
      items: free.map(carItem),
      creates: [{ label: 'Добавить машину', testid: 'picker-create', run: (name) => addCarInline(name, allCars) }],
      createCheck: (name) => longName(name) ?? reviveCheck(allCars, name),
      similar: (name) => similarTo(carRows(free), name).similar.map((row) => carItem(refs.walletById.get(row.id) ?? row)),
    }).then((id) => {
      if (!id) return;
      setReceiptCar(id);
      state.keypadOpen = false;
      renderAll();
    });
  }

  // «Кому» of «Передать» / «Зачесть работы»: the contractors of earlier transfers from any
  // car (newest first), then the usual recent «Кто», up to 5; the chosen one in front.
  function carWhoIds() {
    const ids = recentKeys(refs.transfers, (row) => (offeredParty(row.party_id) ? row.party_id : null), WHO_CHIPS);
    for (const id of whoIds(refs.expenses, { limit: WHO_CHIPS, offered: offeredParty, exclude: new Set(ids) })) {
      if (ids.length < WHO_CHIPS) ids.push(id);
    }
    if (state.party_id && !ids.includes(state.party_id) && party(state.party_id)) ids.unshift(state.party_id);
    return ids.slice(0, WHO_CHIPS);
  }

  // «От кого» of «Получили машину»: the buyers of earlier receipts, then the кто of incomes.
  function buyerIds() {
    const offered = (row) => (offeredParty(row.party_id) ? row.party_id : null);
    const ids = recentKeys(refs.receipts, offered, WHO_CHIPS);
    for (const id of recentKeys(refs.incomes, offered, WHO_CHIPS)) if (ids.length < WHO_CHIPS && !ids.includes(id)) ids.push(id);
    if (state.party_id && !ids.includes(state.party_id) && party(state.party_id)) ids.unshift(state.party_id);
    return ids.slice(0, WHO_CHIPS);
  }

  // The car's balance in its currency at the end of the record date, without the edited
  // record; null until the store has answered.
  function carBalance(car) {
    const at = balanceAt();
    return at ? at(car.id, car.currency, state.date, { excludeId: editId }) : null;
  }

  // «Разница по бартеру» of a move from a car in сом (SPEC §4.4, car-math carMoveKgs): what
  // the car was received at minus what came for it; 0 for a legacy car and before «Получено».
  function carDifference() {
    const car = sourceCar();
    if (!car || !isMove() || car.car?.legacy) return 0;
    const amount = amountMinor();
    const received = toAmountMinor();
    const { rate } = rateInfo();
    if (!(amount > 0) || !(received > 0) || !rate) return 0;
    return carMoveKgs({
      amount, currency: state.currency, to_amount: received, to_currency: state.to_currency, date: state.date, rate,
    }, car.car, refs.all).difference_kgs;
  }

  // «Расход · М-банк · Офис · Аренда · 60 000 сом»: what a new template is (its sheet).
  function templateSummary(record) {
    const first = state.kind === 'in' && state.source === BOSS_SOURCE ? BOSS_SOURCE_LABEL : KIND_WORDS[state.kind];
    const who = party(record.party_id);
    const parts = record.kind === 'move'
      ? [first, wallet(record.wallet_id)?.name, `→ ${wallet(record.to_wallet_id)?.name ?? ''}`]
      : [first, wallet(record.wallet_id)?.name, category(record.category_id)?.short, who ? partyLabel(who.name) : null, purpose(record.purpose_id)?.name];
    parts.push(formatMoney(record.amount ?? 0, record.currency));
    return parts.filter(Boolean).join(' · ');
  }

  // The template mode's «Сохранить» (plan §5.2): a new template through the sheet of its
  // name, day and months (addTemplate), or the draft of an existing one (updateTemplate);
  // then the toast «Регулярный «…» сохранён / изменён · Отменить».
  async function saveTemplate() {
    const record = draft();
    const own = templateDraftOf(record);
    const undoing = (run) => () => run().catch((error) => toast(toLedgerError(error).message));
    saving = true;
    renderDock();
    try {
      if (templateRow) {
        const result = await updateTemplate(templateRow.id, { draft: own });
        if (isCurrent()) goBack('/templates');
        if (!result.before) toast('Без изменений');
        else {
          toast(`Регулярный «${result.template.title}» изменён`, {
            actionLabel: 'Отменить', onAction: undoing(() => undoTemplate(result.before, { after: result.template })),
          });
        }
        return;
      }
      const fields = await openTemplateSheet({
        title: templateTitle(record, refs.all), summary: templateSummary(record), today, heading: 'Новый регулярный',
      });
      if (!fields) {
        saving = false;
        if (isCurrent()) renderDock();
        return;
      }
      const result = await addTemplate({ ...fields, draft: own });
      if (isCurrent()) goBack('/templates');
      toast(`Регулярный «${result.template.title}» сохранён`, { actionLabel: 'Отменить', onAction: undoing(() => undoAddTemplate(result)) });
    } catch (error) {
      saving = false;
      const failure = toLedgerError(error);
      toast(failure.message);
      if (!isCurrent()) return;
      if (failure.field && (KEYPAD_FIELDS.has(failure.field) || view.querySelector(`[data-field="${failure.field}"]`))) showProblem(failure.field);
      else renderDock();
    }
  }

  // Debt modes (stage-5 plan §5.2) ---------------------------------------------------

  // Another form currency: a pay / refund keeps what was typed on the side of the debt —
  // the amount becomes «Погашено в валюте долга» when the form leaves the debt's currency,
  // and back; a repay's parts stay in the loan currency, its big amount is typed anew; a
  // borrow takes a loan of the new currency (or stays a new loan).
  function debtCurrencyChanged(before) {
    const kind = state.debtKind;
    if (kind === 'pay' || kind === 'refund') {
      const debtCur = debtCurrency();
      if (before === debtCur) {
        state.typed.settle = state.typed.amount || typedOf(owedNow());
        state.typed.amount = '';
      } else if (state.currency === debtCur) {
        state.typed.amount = state.typed.settle;
        state.typed.settle = '';
      } else state.typed.amount = '';
    } else if (kind === 'repay') {
      state.typed.amount = '';
    } else if (kind === 'borrow' && !state.newLoan) {
      state.loan_id = null;
      pickLoan();
    }
  }

  // What the pair of a pay (debt) / refund (advance) holds at the end of the record date;
  // 0 until the store has answered.
  function owedNow() {
    const pair = pairAt(state.party_id, debtCurrency(), state.date);
    if (!pair) return 0;
    return state.debtKind === 'refund' ? -pair.debt : pair.debt;
  }

  // An empty side of a pay / refund gets the whole debt (advance): the amount in the
  // debt's currency, else «Погашено в валюте долга».
  function fillSettle() {
    const owed = owedNow();
    if (!(owed > 0)) return;
    if (settleInOther()) {
      if (!state.typed.settle) state.typed.settle = typedOf(owed);
    } else if (!state.typed.amount) state.typed.amount = typedOf(owed);
  }

  // «Оплатить долг ›» of «Кому», the pair picker: pay mode for that pair; the amount typed stays.
  function enterPay(partyId, currency) {
    Object.assign(state, {
      debtKind: 'pay', debt: false, party_id: partyId, settle_currency: currency, loan_id: null, newLoan: null, flash: null,
    });
    state.typed.settle = '';
    fillSettle();
  }

  // «Возврат аванса» of «Возврат от поставщика»: the pair of the form currency when it
  // has an advance, else the biggest ≈ сом.
  function enterRefund(partyId) {
    const pick = biggestPair(partyId, (value) => -value);
    if (!pick) return;
    Object.assign(state, { debtKind: 'refund', settle_currency: pick.currency, flash: null });
    state.typed.settle = '';
    fillSettle();
  }

  // The pair of a party with the most owed (by `sign`: a debt, or −debt an advance): the
  // form currency first, else the biggest ≈ сом on the record date. → { currency, value } | null
  function biggestPair(partyId, sign = (value) => value) {
    const pairs = pairsAt(state.date);
    if (!pairs || !partyId) return null;
    let best = null;
    for (const [key, raw] of pairs) {
      const [id, currency] = key.split('|');
      const value = sign(raw);
      if (id !== partyId || !(value > 0)) continue;
      const rank = [currency === state.currency ? 1 : 0, kgsOf(value, currency)];
      if (!best || rank[0] > best.rank[0] || (rank[0] === best.rank[0] && rank[1] > best.rank[1])) best = { currency, value, rank };
    }
    return best;
  }

  // «Вернуть заём ›», the loan picker, a draft: repay mode for a loan. Money typed before
  // in the loan's currency is split: interest due first, the rest is principal.
  function enterRepay(loanId) {
    const loan = refs.all.loanById.get(loanId);
    if (!loan) return;
    const typed = state.debtKind === 'repay' ? 0 : parseAmount(state.typed.amount) ?? 0;
    Object.assign(state, {
      debtKind: 'repay', debt: false, loan_id: loan.id, party_id: loan.party_id ?? null, settle_currency: loan.currency, newLoan: null,
      interestTyped: false, flash: null,
    });
    Object.assign(state.typed, { principal: '', interest: '', settle: '' });
    keepInterest = false;
    syncInterest();
    if (state.currency === loan.currency) {
      if (typed > 0) {
        const interest = Math.min(typed, partMinor('interest'));
        state.typed.interest = typedOf(interest);
        state.typed.principal = typedOf(typed - interest);
      }
      state.typed.amount = '';
    }
  }

  // «в т. ч. проценты» = interest due on the record date until typed (never in an edit:
  // the stored value stays).
  function syncInterest() {
    if (state.debtKind !== 'repay' || state.interestTyped || mode === 'edit') return;
    const loanNow = loanAt(currentLoan());
    if (loanNow) state.typed.interest = typedOf(loanNow.interest_due ?? 0);
  }

  // «Обычный расход» (`debt-cancel`): out of pay / repay mode into a plain expense with
  // the same кто, wallet, currency and amount (the way back from a hint tapped by mistake).
  function leaveDebtMode() {
    const amount = amountMinor();
    clearDebt();
    state.typed.amount = typedOf(amount);
    if (state.party_id && !state.category_id) {
      const keep = state.party_id;
      applyParty(keep);
      state.party_id = keep;
    }
  }

  // The chip «Заём»: a borrow (кто and the loan come next).
  function enterBorrow() {
    const wasCar = isCarIncome();
    clearDebt();
    Object.assign(state, {
      debtKind: 'borrow', source: refs.loanCategory?.id ?? null, party_id: null, object_id: null, purpose_id: null,
    });
    if (wasCar) leaveCarIncome();
  }

  // Live loans of a party in a currency that are still open at the record date (a loan
  // without records too), the newest first; an edit keeps its own loan in the list.
  function openLoansOf(partyId, currency) {
    if (!partyId) return [];
    const states = loansAt(state.date);
    return refs.all.loans
      .filter((loan) => loan.party_id === partyId && loan.currency === currency
        && ((mode === 'edit' && loan.id === state.loan_id) || !states || states.get(loan.id)?.open !== false))
      .sort((a, b) => (b.start_date ?? '').localeCompare(a.start_date ?? '') || String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  }

  // A borrow's loan for its кто and currency: the one chosen while it still fits, else the
  // newest open one, else a new loan (an edit picks only existing loans).
  function pickLoan() {
    const loans = openLoansOf(state.party_id, state.currency);
    if (state.loan_id && loans.some((loan) => loan.id === state.loan_id)) return;
    if (loans.length > 0) Object.assign(state, { loan_id: loans[0].id, newLoan: null });
    else Object.assign(state, { loan_id: null, newLoan: mode === 'edit' || !state.party_id ? null : state.newLoan ?? { ...NEW_LOAN } });
  }

  function setLender(partyId) {
    Object.assign(state, { party_id: partyId, loan_id: null, newLoan: null });
    pickLoan();
  }

  // «От кого» of a borrow: parties of live loans, by their last «Заём» (entry order).
  function lenderIds() {
    const lenders = new Set(refs.all.loans.map((loan) => loan.party_id));
    const ids = recentKeys(refs.borrows, (row) => (lenders.has(row.party_id) && offeredParty(row.party_id) ? row.party_id : null), LENDER_CHIPS);
    for (const loan of refs.all.loans) {
      if (ids.length < LENDER_CHIPS && offeredParty(loan.party_id) && !ids.includes(loan.party_id)) ids.push(loan.party_id);
    }
    if (state.party_id && !ids.includes(state.party_id) && party(state.party_id)) ids.unshift(state.party_id);
    return ids.slice(0, LENDER_CHIPS);
  }

  // «Ещё…» of «От кого» of a borrow: every party (archived ones under «В архиве»), a new
  // one added at once (SPEC §6.2 «Добавить сразу»).
  function chooseLender() {
    const archived = (tables?.parties ?? []).filter((row) => row.archived).map((row) => ({ ...nameItem(row), group: 'В архиве' }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    const items = [...refs.parties.map(nameItem).sort((a, b) => a.label.localeCompare(b.label, 'ru')), ...archived];
    pickName({
      title: 'От кого',
      items,
      normalize: normalizeParty,
      creates: [{ label: 'Добавить', testid: 'picker-create', run: (name) => addInline('parties', { name }) }],
      createCheck: (name) => longName(name) ?? reviveCheck(refs.all.parties, name, { party: true }),
      similar: (name) => similarTo(refs.parties, name, { party: true }).similar.map(nameItem),
    }).then((id) => {
      if (!id) return;
      setLender(id);
      if (state.flash === 'party' || state.flash === 'loan') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  // The party of a pay card (`debt-party`): the pairs with a debt (one row per party ×
  // currency with its amount), then every party under «Все» (a pay without a debt is an
  // advance, warned). A refund: the pairs with an advance only.
  function choosePair() {
    const pay = state.debtKind === 'pay';
    const items = [];
    for (const [key, raw] of pairsAt(state.date) ?? []) {
      const [partyId, currency] = key.split('|');
      const value = pay ? raw : -raw;
      const row = party(partyId);
      if (!row || !(value > 0)) continue;
      items.push({
        id: key, label: row.name, sub: formatMoney(value, currency), group: pay ? 'Долги' : 'Авансы', aliases: row.aliases ?? [],
      });
    }
    items.sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    if (pay) {
      for (const row of [...refs.parties].sort(byName)) {
        items.push({ id: `${row.id}|`, label: row.name, group: 'Все', aliases: row.aliases ?? [] });
      }
    }
    openPicker({
      title: pay ? 'Кому' : 'От кого', items, normalize: normalizeParty, selectedId: `${state.party_id}|${debtCurrency()}`,
    }).then((id) => {
      if (!id || typeof id !== 'string' || !isCurrent()) return;
      const [partyId, currency] = id.split('|');
      const changed = partyId !== state.party_id || (currency || state.currency) !== debtCurrency();
      state.party_id = partyId;
      state.settle_currency = currency || state.currency;
      if (changed) {
        // The whole debt of another pair is not this one's: filled anew (money typed in
        // another currency than the debt stays).
        state.typed.settle = '';
        if (!settleInOther()) state.typed.amount = '';
      }
      fillSettle();
      if (state.flash === 'party') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  // The party of a repay card (`loan-pick`): the open loans with their terms and principal.
  function chooseLoan() {
    const states = loansAt(state.date);
    const items = refs.all.loans
      .filter((loan) => loan.id === state.loan_id || !states || states.get(loan.id)?.open !== false)
      .map((loan) => {
        const now = states?.get(loan.id);
        return {
          id: loan.id,
          label: party(loan.party_id)?.name ?? '—',
          sub: [termsText(loan), now ? `основной ${formatMoney(now.principal, loan.currency)}` : null].filter(Boolean).join(' · '),
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    openPicker({ title: 'Заём', items, selectedId: state.loan_id }).then((id) => {
      if (!id || typeof id !== 'string' || !isCurrent()) return;
      if (id !== state.loan_id) enterRepay(id);
      if (state.flash === 'loan') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  // «Отдать до» of a credit or a new loan (B's sheet, plan §3.8).
  function chooseDue() {
    const loan = state.debtKind === 'borrow';
    openDueSheet({ value: loan ? state.newLoan?.due_date ?? null : state.due_date, from: state.date, today }).then((value) => {
      if (value === undefined || !isCurrent()) return;
      if (loan && state.newLoan) state.newLoan = { ...state.newLoan, due_date: value };
      else if (!loan) state.due_date = value;
      if (state.flash === 'due_date') state.flash = null;
      renderAll();
    });
  }

  // Terms of a new loan: «% в месяц» moves the keypad to «Ставка, % в месяц».
  function setTerms(interest) {
    state.newLoan = { ...(state.newLoan ?? NEW_LOAN), interest };
    if (state.flash === 'loan' || state.flash === 'rate_percent') state.flash = null;
    if (interest === 'month') {
      state.target = 'rate_percent';
      state.keypadOpen = true;
    } else {
      state.keypadOpen = false;
      if (state.target === 'rate_percent' || state.target === 'fixed_amount') state.target = 'amount';
    }
    renderAll();
    // The field the keypad now types into stays in sight (as openKeypad): the terms may have
    // been reached by a scroll, the rate field sits near the top of the form.
    if (interest === 'month') reveal(view.querySelector('[data-target="rate_percent"]'));
  }

  // F1 «Откуда» / «Куда» of the wallet chip, F2 «Ещё…» of the card's wallets (card: true),
  // F3 «Куда» of a transfer. A new wallet or person has the currency of its side.
  function chooseWallet(field, title, { card = false } = {}) {
    const items = [
      ...refs.wallets.map((row) => ({ id: row.id, label: row.name, group: row.kind === 'person' ? 'Люди' : null })),
      ...refs.archivedWallets.map((row) => ({ id: row.id, label: row.name, group: 'В архиве' })),
    ];
    const currency = field === 'to_wallet_id' ? state.to_currency : state.currency;
    openPicker({
      title,
      items,
      selectedId: state[field],
      creates: [
        { label: 'Добавить кошелёк', testid: 'picker-create', run: (name) => addInline('wallets', { name, kind: 'money', currency, take: 'any' }) },
        { label: 'Добавить человека', testid: 'picker-create-person', run: (name) => addInline('wallets', { name, kind: 'person', currency, take: 'any' }) },
      ],
      createCheck: (name) => longName(name) ?? bossHint(name),
      similar: (name) => similarTo(refs.wallets, name).similar.map((row) => ({ id: row.id, label: row.name })),
    }).then((id) => {
      flushNotice();
      if (!id || typeof id !== 'string' || !isCurrent()) return;
      state[field] = id;
      if (field === 'wallet_id') state.walletManual = true;
      if (card) {
        // As a tap on a wallet chip of the card: the expense is paid, the keypad folds.
        state.debt = false;
        state.keypadOpen = false;
      }
      if (state.flash === 'wallet' || state.flash === 'to_wallet') state.flash = null;
      renderAll();
    });
  }

  // «Добавить сразу» (SPEC §6.2, plan 2.5): the row is written by dict.js at once and put
  // into the form's lists before the id goes back to the picker. → id | { error } | undefined
  async function addInline(table, fields) {
    const job = table === 'car' ? addCar(fields) : addFromForm(table, fields);
    inflight.add(job);
    try {
      const { row, taken, revived, moved = [] } = await job;
      if (!isCurrent()) return row.id; // the form is gone: the row stays, nothing to show
      acceptRow(table === 'car' ? 'wallets' : table, row);
      if (table === 'purposes' && !taken && !revived) {
        addedHere.add(row.id);
        dbCategory.set(row.id, row.category_id);
      }
      // Told once the picker is gone: a toast shown now would go into its dialog and
      // leave with it (js/ui/toast.js).
      if (revived) {
        notice = table === 'objects' ? `Снова в работе: «${row.name}»` : `Возвращено из архива: «${row.car?.title ?? row.name}»${carMovedText(moved)}`;
        if (!document.querySelector('dialog[open] .picker')) flushNotice(); // the picker was closed while writing
      }
      return row.id;
    } catch (error) {
      if (error instanceof LedgerError && INLINE_CODES.has(error.code)) return { error: error.message };
      if (isCurrent()) toast(error?.message ?? String(error)); // dict.js says «Не получилось добавить: …»
      return undefined;
    } finally {
      inflight.delete(job);
    }
  }

  function flushNotice() {
    if (notice && isCurrent()) toast(notice);
    notice = null;
  }

  // createCheck parts (plan 2.2): the same limits, scopes and norms as dict.js, so the
  // picker never offers what dict.js refuses.
  function longName(name, table = 'name') {
    if (table === 'tags') return name.length > LIMITS.tag ? { error: LONG_TAG } : null;
    return name.length > LIMITS.name ? { error: LONG_NAME } : null;
  }

  // «Шеф» is never added in the form (plan 2.4); called only when no item is the name.
  function bossHint(name) {
    if (normalizeName(name) !== BOSS_NORM) return null;
    const { boss } = refs;
    return { hint: boss ? `Кошелёк шефа — «${boss.name}»` : '„Шеф“ добавляется в «Ещё → Справочники → Люди»' };
  }

  // «Похоже на» rows (SPEC §8.1). findSimilar keeps the first 3 in table order: the
  // closest ones (one name starts with the other) go first, so «Пример-Бетонн» shows
  // «ОсОО Пример-Бетон» rather than three other «Пример-…» names.
  function similarTo(rows, name, { party = false } = {}) {
    const norm = party ? normalizeParty : normalizeName;
    const target = norm(name);
    const close = (row) => [row.norm ?? norm(row.name), ...(row.aliases ?? []).map(norm)]
      .some((value) => value && (value.startsWith(target) || target.startsWith(value)));
    return findSimilar([...rows.filter(close), ...rows.filter((row) => !close(row))], name, { party });
  }

  // An archived row of the scope with that name comes back instead of a new one.
  function reviveCheck(rows, name, options) {
    const { same } = findSimilar(rows, name, options);
    return same?.archived === true ? { revive: same.car?.title ?? same.name } : null;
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
    const before = state[field];
    state[field] = code;
    if (field === 'currency') {
      state.typed.rate = '';
      state.rateTyped = false;
      if (before !== code) debtCurrencyChanged(before);
    }
    if (field === 'to_currency' || sameCurrencyMove()) state.typed.to_amount = '';
  }

  // A typed picker of a directory (autofocus): a row of the list, a row added at once
  // («Добавить …», SPEC §6.2 «Добавить сразу») or the «за что» split. → the id or null.
  function pickName({
    title, items, normalize = normalizeName, extraRows = null, creates = null, createCheck = null, similar = null,
  }) {
    return openPicker({
      title, items, autofocus: true, normalize, extraRows, creates, createCheck, similar,
    }).then((result) => {
      flushNotice();
      if (!result || !isCurrent()) return null;
      if (typeof result === 'string') return result;
      if (result.split) {
        appendNote(result.split.note);
        return result.split.id;
      }
      return null;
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

  // F4 «Кому» / «От кого» (the «кто» field, SPEC §6.2).
  function chooseParty(title = 'Кому') {
    const items = refs.parties.map(nameItem).sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    pickName({
      title,
      items,
      normalize: normalizeParty,
      creates: [{ label: 'Добавить', testid: 'picker-create', run: (name) => addInline('parties', { name }) }],
      createCheck: (name) => longName(name) ?? reviveCheck(refs.all.parties, name, { party: true }),
      similar: (name) => similarTo(refs.parties, name, { party: true }).similar.map(nameItem),
    }).then((id) => {
      if (!id) return;
      // Out of a car «Кому» is the contractor only: category, «за что», object stay (plan §5.2).
      if (state.kind === 'out' && sourceCar()) state.party_id = id;
      else if (state.kind === 'out') applyParty(id);
      else setInParty(id);
      if (state.flash === 'party') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  // The objects as picker rows: finished ones are chosen as they are, never reopened
  // (SPEC §6.2 «Архив в форме»). F5 and the car's «Объект машины» add one the same way.
  function objectPicker(title, selectedId) {
    const items = refs.objects.map((row) => ({ id: row.id, label: row.name, group: row.status === 'done' ? 'Завершённые' : null }));
    const active = refs.objects.filter((row) => row.status === 'active');
    return openPicker({
      title,
      items,
      selectedId,
      creates: [{ label: 'Добавить объект', testid: 'picker-create', run: (name) => addInline('objects', { name }) }],
      createCheck: (name) => longName(name),
      similar: (name) => similarTo(active, name).similar.map((row) => ({ id: row.id, label: row.name })),
    }).then((id) => {
      flushNotice();
      return id && typeof id === 'string' && isCurrent() ? id : null;
    });
  }

  function chooseObject() {
    objectPicker('Объект', state.object_id).then((id) => {
      if (!id) return;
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

  // Cars are matched by their name and by the title the picker shows (plan 2.3).
  function carRows(rows) {
    return rows.map((row) => ({ ...row, aliases: [...(row.aliases ?? []), row.car?.title].filter(Boolean) }));
  }

  function carItem(row) {
    const sub = [row.car?.plate_vin, shortName(object(row.car?.object_id)?.name ?? '')].filter(Boolean).join(' · ');
    return {
      id: row.id, label: row.car?.title ?? row.name, aliases: [row.name], sub: sub || null,
    };
  }

  // F6 «Машина» (a category with a car field, «Авто для бартера»).
  function chooseCar() {
    const allCars = carRows(refs.all.wallets.filter((row) => row.kind === 'car'));
    pickName({
      title: 'Машина',
      items: refs.cars.map(carItem),
      creates: [{ label: 'Добавить машину', testid: 'picker-create', run: (name) => addCarInline(name, allCars) }],
      createCheck: (name) => longName(name) ?? reviveCheck(allCars, name),
      similar: (name) => similarTo(carRows(refs.cars), name).similar.map((row) => carItem(refs.walletById.get(row.id) ?? row)),
    }).then((id) => {
      if (!id) return;
      state.car_id = id;
      if (state.flash === 'object') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  // A new car needs its object: the record's object is the car's (ledger.js, SPEC §5
  // row 7). «Объект машины» opens on top of the car picker; closed without a choice →
  // no car. An archived car with an object comes back without the step.
  async function addCarInline(name, allCars) {
    const { same } = findSimilar(allCars, name);
    const archived = same?.archived === true ? same : null;
    if (archived?.car?.object_id) return addInline('car', { name, currency: state.currency });
    const objectId = await objectPicker('Объект машины', state.objectManual);
    if (!objectId) return undefined;
    return addInline('car', { name, object_id: objectId, currency: state.currency });
  }

  function purposeCategories() {
    // A refund from a supplier takes «за что» of the expense categories (SPEC §5).
    return state.kind === 'in' ? refs.outCategories : refs.outCategories.filter((row) => !state.category_id || row.id === state.category_id);
  }

  // F9 «За что». A new one goes to the chosen category; a refund picks an existing one.
  // «Похоже на» shows the like-named «за что» of the OTHER expense categories (example
  // J: «ГСМ» typed in «Личное авто» → «ГСМ · Авто бартер»); taking one changes the category.
  function choosePurpose() {
    const categories = purposeCategories();
    const ids = new Set(categories.map((row) => row.id));
    const rows = refs.purposes.filter((row) => ids.has(row.category_id));
    const items = rows.map((row) => ({ ...nameItem(row), group: categories.length > 1 ? category(row.category_id)?.short : null }));
    const expense = state.kind === 'out';
    pickName({
      title: 'За что',
      items,
      creates: expense ? [{ label: 'Добавить', testid: 'picker-create', run: (name) => addInline('purposes', { name, category_id: state.category_id }) }] : null,
      createCheck: (name) => {
        if (!state.category_id) return { hint: 'Сначала выберите категорию' };
        const long = longName(name);
        if (long) return long;
        const { same } = findSimilar(refs.all.purposes.filter((row) => row.category_id === state.category_id), name);
        if (same?.code === PURPOSE_CODES.barterDifference) return { error: SERVICE_PURPOSE };
        return same?.archived === true ? { revive: same.name } : null;
      },
      // The list's own like-named rows first («Бетонн» → «Бетон»: search alone never finds
      // it), then those of the other expense categories.
      similar: (name) => {
        const like = similarTo(rows, name).similar;
        if (expense && state.category_id) {
          const others = new Set(refs.outCategories.filter((row) => row.id !== state.category_id).map((row) => row.id));
          const pool = refs.purposes.filter((row) => others.has(row.category_id));
          const { same, similar } = similarTo(pool, name);
          // Every row of that name, not only the first: «ГСМ» is in both car categories (example J).
          const twins = same ? pool.filter((row) => row !== same && findSimilar([row], name).same) : [];
          like.push(...[same, ...twins, ...similar].filter(Boolean));
        }
        return like.map((row) => ({ ...nameItem(row), sub: category(row.category_id)?.short ?? null }));
      },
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

  // «За что» of another category changes the category, except a refund (SPEC §8.1). The
  // purpose is set first: setCategory then keeps it (it is in that category already).
  function setPurpose(id) {
    state.purpose_id = id;
    const owner = purpose(id)?.category_id;
    if (state.kind === 'out' && owner && owner !== state.category_id) {
      setCategory(owner);
      state.categoryOpen = false;
    }
  }

  // The expense category (a chip, «+ Категория», a «за что» of another category). The
  // object follows the category's rule; a chosen «за что» of another category goes,
  // unless this form added it and it is unused: then it moves along (plan 2.6).
  function setCategory(id) {
    state.categoryManual = true;
    if (state.category_id === id) return;
    state.category_id = id;
    state.object_id = objectFor(id, state.object_id ?? state.objectManual);
    const chosen = purpose(state.purpose_id);
    if (!chosen || chosen.category_id === id) return;
    if (!addedHere.has(chosen.id)) {
      state.purpose_id = null;
      return;
    }
    moveLocally(chosen.id, id);
    queueMove(chosen.id);
  }

  // The form's copy of an added «за что» in a category (the database follows in queueMove).
  function moveLocally(purposeId, categoryId) {
    const row = purpose(purposeId);
    if (row && row.category_id !== categoryId) acceptRow('purposes', { ...row, category_id: categoryId });
  }

  // Moves of one form run one after another; each one, at its turn, takes the state as
  // it is then: it moves only the still chosen added «за что», into the current category.
  function queueMove(purposeId) {
    queuedMoves += 1;
    const job = moveChain.then(() => runMove(purposeId)).catch(() => {}).finally(() => {
      queuedMoves -= 1;
    });
    moveChain = job;
    inflight.add(job);
    job.finally(() => inflight.delete(job));
  }

  async function runMove(purposeId) {
    const target = state.category_id;
    if (!addedHere.has(purposeId) || state.purpose_id !== purposeId || !target) {
      // A chosen «за что» that is not in the category now is not kept (as a chip tap).
      const chosen = purpose(state.purpose_id);
      if (chosen && state.kind === 'out' && chosen.category_id !== target) {
        state.purpose_id = null;
        if (isCurrent()) renderAll();
      }
      return;
    }
    const goBackTo = () => {
      const row = purpose(purposeId);
      if (row && dbCategory.has(purposeId)) acceptRow('purposes', { ...row, category_id: dbCategory.get(purposeId) });
    };
    try {
      const { row, merged } = await movePurpose(purposeId, target);
      if (merged) {
        // The category had that name already: its row is taken, the empty one is gone.
        acceptRow('purposes', row, { removeId: purposeId });
        addedHere.delete(purposeId);
        dbCategory.delete(purposeId);
        if (state.purpose_id === purposeId) state.purpose_id = row.id;
      } else {
        dbCategory.set(purposeId, row.category_id);
        // A later move is queued: the form keeps showing the category it moves to.
        const local = purpose(purposeId);
        acceptRow('purposes', queuedMoves > 1 && local ? { ...row, category_id: local.category_id } : row);
      }
    } catch (error) {
      goBackTo();
      if (state.purpose_id === purposeId) state.purpose_id = null;
      const refused = error instanceof LedgerError && ['in-use', 'protected', 'not-found', 'invalid'].includes(error.code);
      if (refused) addedHere.delete(purposeId);
      else if (isCurrent()) toast(error?.message ?? String(error)); // «Не получилось перенести «за что»: …»
    }
    if (isCurrent()) renderAll();
  }

  // F7 «+ Категория» of «Расход» and F8 «+ Категория» of «Откуда деньги»: the same
  // check as dict.js (service categories, chip labels, archive) for the kind.
  function categoryCheck(kind) {
    return (name) => {
      const long = longName(name);
      if (long) return long;
      const rows = refs.all.categories.filter((row) => row.kind === kind);
      const norm = normalizeName(name);
      const named = (row) => normalizeName(row.name) === norm || normalizeName(row.short || row.name) === norm;
      if (rows.some((row) => SERVICE_CODES[kind].has(row.code) && named(row))) return { error: SERVICE_CATEGORY };
      const bossTaken = bossSourceTaken(kind, name);
      if (bossTaken) return { error: bossTaken };
      const revive = reviveCheck(rows, name);
      if (revive) return revive;
      const twin = chipTwin(rows, name);
      return twin?.archived ? { error: chipTakenText(twin) } : null;
    };
  }

  function categoryItem(row) {
    return { id: row.id, label: row.name, aliases: row.short ? [row.short] : [] };
  }

  function chooseCategory() {
    pickName({
      title: 'Категория',
      items: refs.outCategories.map(categoryItem),
      creates: [{ label: 'Добавить категорию', testid: 'picker-create', run: (name) => addInline('categories', { name, kind: 'out' }) }],
      createCheck: categoryCheck('out'),
      similar: (name) => similarTo(refs.outCategories, name).similar.map(categoryItem),
    }).then((id) => {
      if (!id) return;
      setCategory(id);
      state.categoryOpen = false;
      if (state.flash === 'category') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  function chooseSource() {
    pickName({
      title: 'Откуда деньги',
      items: refs.inSources.map(categoryItem),
      creates: [{ label: 'Добавить категорию', testid: 'picker-create', run: (name) => addInline('categories', { name, kind: 'in' }) }],
      createCheck: categoryCheck('in'),
      similar: (name) => similarTo(refs.inSources, name).similar.map(categoryItem),
    }).then((id) => {
      if (!id) return;
      applySource(id);
      if (state.flash === 'source') state.flash = null;
      state.keypadOpen = false;
      renderAll();
    });
  }

  // F10 «+ метка».
  function chooseTag() {
    pickName({
      title: 'Метка',
      items: refs.tags.map(nameItem),
      creates: [{ label: 'Добавить метку', testid: 'picker-create', run: (name) => addInline('tags', { name }) }],
      createCheck: (name) => longName(name, 'tags') ?? reviveCheck(refs.all.tags, name),
      similar: (name) => similarTo(refs.tags, name).similar.map(nameItem),
    }).then((id) => {
      if (!id) return;
      if (!state.tag_ids.includes(id)) state.tag_ids = [...state.tag_ids, id];
      state.keypadOpen = false;
      renderAll();
    });
  }

  // F11 «+ Человек» of «Выдать»: a person, never «Шеф» or a money wallet's name.
  function choosePerson() {
    pickName({
      title: 'Кому выдать',
      items: refs.people.map((row) => ({ id: row.id, label: row.name })),
      creates: [{
        label: 'Добавить человека', testid: 'picker-create', run: (name) => addInline('wallets', { name, kind: 'person', currency: state.currency, take: 'person' }),
      }],
      createCheck: (name) => {
        const long = longName(name);
        if (long) return long;
        const { same } = findSimilar(refs.all.wallets.filter((row) => row.kind !== 'car'), name);
        if (same) {
          if (same.boss || (same.kind !== 'person' && !same.archived)) return { error: WALLET_NAME_TAKEN };
          if (same.archived && same.kind !== 'person') return { error: archivedElsewhereText(same) };
          if (same.archived) return { revive: same.name };
        }
        return bossHint(name);
      },
      similar: (name) => similarTo(refs.people, name).similar.map((row) => ({ id: row.id, label: row.name })),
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
    if (saving || !refs || waiting || drafting) return;
    if (inflight.size > 0) {
      // A «Добавить» or a move of an added «за что» is still writing: its row first.
      saving = true;
      renderDock();
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
      saving = false;
      if (!isCurrent()) return;
      renderAll();
    }
    const gap = missing() ?? refusal();
    if (gap) {
      showProblem(gap.field);
      return;
    }
    if (templateMode) {
      await saveTemplate();
      return;
    }
    const payload = draft();
    saving = true;
    renderDock();
    let result;
    try {
      result = await saveDraft(payload, { today, balanceAt: balanceAt(), debtAt: debtAt() });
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

  // The save toast. «Отменить» deletes the record only: rows added in the form stay
  // (adding is not undone, SPEC §8.3) — but a loan this borrow opened goes with it
  // (plan §5.2: deleteRecord dropLoan). Stage 6: what the write did to the other records
  // and the card of a car (a receipt re-prices them) goes back with it (revert, plan §3.2).
  function announce({
    record, before, loan = null, repriced = [], cars = [],
  }) {
    const undo = (run) => () => run().catch((error) => toast(toLedgerError(error).message));
    const revert = { repriced, cars };
    if (mode === 'edit') {
      if (!before) toast('Без изменений');
      else toast(`Изменено: № ${record.number}`, { actionLabel: 'Отменить', onAction: undo(() => undoUpdate(before, { after: record, revert })) });
      return;
    }
    const named = loan ? { ...refs.all, loanById: new Map([...refs.all.loanById, [loan.id, loan]]) } : refs.all;
    toast(toastText(record, named), {
      actionLabel: 'Отменить',
      onAction: undo(() => deleteRecord(record.id, loan ? { reason: 'Отменено', dropLoan: loan.id, revert } : { reason: 'Отменено', revert })),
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
    renderCard();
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
    // The template mode has a title instead of «Оплачено | В долг» and no date (stage 6).
    if (templateMode) {
      modeBox.append(el('h1', { class: 'nr-title', 'data-testid': 'form-title' }, templateRow ? `Регулярный: ${templateRow.title}` : 'Новый регулярный'));
    }
    // A car mode has no «Оплачено | В долг»: its action stands there (stage 6).
    if (CAR_DRAFTS.has(draftType) && (draftType === 'car_in' ? carIn() : sourceCar())) {
      modeBox.append(el('h1', { class: 'nr-title', 'data-testid': 'form-title' }, CAR_TITLES[draftType]));
    }
    // A pay or a repay is never «В долг»: the radio goes (plan §5.2); neither has a car
    // mode nor a template.
    if (state.kind === 'out' && !waiting && !state.debtKind && !templateMode && !sourceCar()) {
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

    dateButton.hidden = templateMode;
    const yesterday = addDays(today, -1);
    const label = state.date === today ? 'Сегодня' : state.date === yesterday ? 'Вчера' : formatDate(state.date);
    dateButton.classList.toggle('past', state.date !== today);
    dateButton.setAttribute('aria-label', `Дата: ${label === formatDate(state.date) ? label : `${label}, ${formatDate(state.date)}`}`);
    dateButton.replaceChildren(el('span', {}, label));
    dateButton.insertAdjacentHTML('beforeend', CHEVRON);

    const fixed = mode === 'edit' || (Boolean(refs) && !waiting && kindFixed());
    kindsBar.replaceChildren(...KINDS.map((kind) => {
      const selected = !waiting && state.kind === kind.key;
      // An edit shows its kind; the others cannot be chosen (plan D6) — nor in a car mode
      // or a month of a regular payment (stage 6).
      const locked = fixed && !selected;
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

  // opens: the field the keypad types when the box is tapped (the big amount of a repay
  // in the loan's currency is the sum of its parts: it opens «Основной долг»).
  function amountBox({
    target, typed, currency, label = null, sub = [], extra = null, testid, mirror = null, opens = target, small = false,
  }) {
    const info = currencyInfo(currency);
    const active = state.keypadOpen && state.target === target;
    const shown = typed ? displayTyped(typed) : mirror ?? '0';
    const size = shown.length > 12 ? ' size-s' : shown.length > 9 ? ' size-m' : '';
    const value = el('span', { class: `nr-amount-value${typed ? '' : ' empty'}${size}` },
      info?.symbolBefore && el('span', { class: 'nr-sym before' }, info.symbol),
      el('span', { class: 'nr-digits' }, shown),
      active && el('span', { class: 'nr-caret', 'aria-hidden': 'true' }),
      !info?.symbolBefore && el('span', { class: 'nr-sym after' }, info?.symbol ?? currency));
    const said = info ? formatMoney(parseAmount(typed) ?? 0, currency) : `${displayTyped(typed)} ${currency}`;
    const spoken = `${label ?? 'Сумма'}: ${typed ? said : 'не введена'}`;
    return el('div', {
      class: `nr-amount-box${active ? ' active' : ''}${state.flash === target ? ' invalid' : ''}${small ? ' nr-part' : ''}`,
      'data-target': target,
      'data-field': target,
    },
    label && el('div', { class: 'nr-amount-head' }, el('span', { class: 'nr-amount-label' }, label), extra),
    el('button', {
      class: 'nr-amount', type: 'button', 'data-testid': testid, 'aria-label': spoken, onClick: () => openKeypad(opens),
    }, value),
    ...sub);
  }

  function rateLine() {
    if (!needsRate()) return null;
    const info = rateInfo();
    // Out of a car: «по 87,50 · курс получения», not typed (stage 6).
    if (info.receipt) {
      const kgs = toKgs(amountMinor(), info.rate);
      return el('p', { class: 'nr-rate fixed', 'data-testid': 'rate', 'aria-label': `Курс получения машины: ${formatRate(info.rate)}` },
        `по ${formatRate(info.rate)} · курс получения`, kgs > 0 && el('span', { class: 'nr-rate-kgs' }, ` · ≈\u00a0${formatMoney(kgs, 'KGS')}`));
    }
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
    // An approximate regular payment: «Обычно ≈ 2 500 сом» until the amount is typed (stage 6).
    if (!(amount > 0) && state.usualAmount) {
      return el('p', { class: 'nr-words nr-usual', 'data-testid': 'usual-amount' }, `Обычно ≈ ${formatMoney(state.usualAmount, state.currency)}`);
    }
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
    // A draft's amount stays «…» until its numbers are in (no half-filled amount flashes).
    const repaySum = state.debtKind === 'repay' && repayInLoanCurrency(state);
    const car = sourceCar();
    const nodes = [amountBox({
      target: 'amount',
      typed: repaySum ? typedOf(amountMinor()) : state.typed.amount,
      currency: state.currency,
      // «Получили машину»: the amount is the car's valuation (stage 6).
      label: carIn() ? 'Оценка' : null,
      sub,
      testid: 'amount',
      mirror: drafting ? '…' : null,
      opens: repaySum ? 'principal' : 'amount',
    })];
    if (car) {
      // Out of a car: no wallet and no currency to choose, the car's balance instead (stage 6).
      const left = carBalance(car);
      nodes.push(el('p', { class: 'nr-car-line', 'data-testid': 'form-car' },
        el('span', { class: 'nr-car-name' }, `Из машины «${car.name}»`),
        left !== null && el('span', { class: 'nr-car-left' }, `\u00a0· остаток ${formatMoney(left, car.currency)}`)));
    } else {
      const row = el('div', { class: 'nr-money-row' }, el('div', { class: 'nr-currencies' }, ...currencyChips('currency', state.wallet_id)));
      const prefix = state.kind === 'in' ? 'в' : 'из';
      // «Получили машину» goes into the car chosen above the keypad: no wallet line.
      if (carIn()) row.classList.add('no-wallet');
      else if (!(state.kind === 'out' && state.debt)) row.append(walletChip('wallet_id', prefix, 'wallet'));
      else row.append(el('span', { class: 'nr-debt-note' }, 'без кошелька'));
      nodes.push(row);
    }
    nodes.push(...debtFields());

    if (isMove()) {
      const { rate: ownRate, toRate } = rates();
      const received = toAmountMinor();
      let note = ' ';
      let warn = false;
      const difference = car ? carDifference() : 0;
      if (car) {
        // A move from a car: its «Разница по бартеру», live; nothing at 0 (stage 6).
        if (difference) note = `Разница по бартеру: ${formatMoney(difference, 'KGS')}`;
      } else if (isExchange()) {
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
        sub: [el('p', {
          class: `nr-received-note${warn ? ' warn' : ''}`, 'data-testid': difference ? 'form-car-diff' : null,
        }, note)],
      }));
    }
    moneyBlock.replaceChildren(...nodes);
  }

  // The money fields of a debt mode under the amount (above the keypad): «Погашено в
  // валюте долга», «Основной долг» and «в т. ч. проценты», a new loan's rate or «Сверху».
  function debtFields() {
    const kind = state.debtKind;
    if (!kind || drafting) return [];
    if ((kind === 'pay' || kind === 'refund') && settleInOther()) {
      return [amountBox({
        target: 'settle',
        typed: state.typed.settle,
        currency: debtCurrency(),
        label: kind === 'pay' ? 'Погашено в валюте долга' : 'Погашено в валюте аванса',
        testid: 'settle',
      })];
    }
    if (kind === 'repay') {
      const loan = currentLoan();
      const cur = debtCurrency();
      const showInterest = loan?.interest !== 'none' || keepInterest || migratedEdit || Boolean(state.typed.interest);
      return [el('div', { class: `nr-parts${showInterest ? '' : ' single'}` },
        amountBox({
          target: 'principal', typed: state.typed.principal, currency: cur, label: 'Основной долг', testid: 'principal', small: true,
        }),
        showInterest && amountBox({
          target: 'interest', typed: state.typed.interest, currency: cur, label: 'в т. ч. проценты', testid: 'interest', small: true,
        }))];
    }
    if (kind === 'borrow' && state.newLoan?.interest === 'month') {
      return [amountBox({
        target: 'rate_percent', typed: state.typed.rate_percent, currency: '%', label: 'Ставка, % в месяц', testid: 'rate-percent', small: true,
      })];
    }
    if (kind === 'borrow' && state.newLoan?.interest === 'fixed') {
      return [amountBox({
        target: 'fixed_amount',
        typed: state.typed.fixed_amount,
        currency: state.currency,
        label: `Сверху, ${symbolOf(state.currency)}`,
        testid: 'fixed-amount',
        small: true,
        sub: [el('p', { class: 'nr-received-note' }, state.typed.fixed_amount ? ' ' : 'не указано — по договорённости')],
      })];
    }
    return [];
  }

  // The card of a pay, refund or repay between the header and the amount (plan §5.2).
  function renderCard() {
    const kind = state.debtKind;
    // A month of a regular payment (stage 6): «Аренда офиса · за январь 2027» under the head.
    if (refs && !waiting && !kind && state.template_id) {
      const row = refs.all.templateById.get(state.template_id);
      cardBox.replaceChildren(el('p', { class: 'nr-template-line', 'data-testid': 'form-template' },
        el('span', { class: 'nr-template-title' }, row?.title ?? 'Регулярный платёж'),
        el('span', { class: 'nr-template-month' }, `\u00a0· за ${monthLabel(state.period)}`)));
      return;
    }
    // «Расход на машину» (stage 6): the car it is for, on the first screen (its chips are
    // under the keypad).
    const costCar = draftType === 'car_cost' && refs && !waiting && !kind && state.kind === 'out' && category()?.car_field
      ? wallet(state.car_id) : null;
    if (costCar) {
      cardBox.replaceChildren(el('p', { class: 'nr-template-line', 'data-testid': 'form-cost-car' },
        el('span', { class: 'nr-template-title' }, `На машину «${costCar.name}»`)));
      return;
    }
    if (!refs || waiting || !kind || kind === 'borrow') {
      cardBox.replaceChildren();
      return;
    }
    cardBox.replaceChildren(kind === 'repay' ? repayCard() : settleCard());
  }

  // «Оплата долга · ${party}» / «Возврат аванса · ${party}»: the debt (advance) of the
  // pair at the end of the record date, up to 3 open items, «Весь долг».
  function settleCard() {
    const pay = state.debtKind === 'pay';
    const who = party(state.party_id);
    const cur = debtCurrency();
    const pair = drafting ? null : pairAt(state.party_id, cur, state.date);
    const owed = pair ? (pay ? pair.debt : -pair.debt) : null;
    const money = (value) => formatMoney(value, cur);
    const title = cardTitle({
      kind: pay ? 'Оплата долга' : 'Возврат аванса',
      name: who ? partyLabel(who.name) : pay ? 'кому?' : 'от кого?',
      full: who?.name,
      testid: 'debt-party',
      field: 'party',
      onClick: choosePair,
    });
    let line;
    if (owed === null) line = state.party_id ? 'Считаю…' : ' ';
    else if (pay) line = owed > 0 ? `Долг ${money(owed)}` : owed < 0 ? `Уже оплачено вперёд: аванс ${money(-owed)}` : 'Долга нет';
    else line = owed > 0 ? `Аванс ${money(owed)}` : 'Аванса нет';
    const all = owed > 0 && chip({
      label: pay ? 'Весь долг' : 'Весь аванс',
      selected: (settleInOther() ? partMinor('settle') : parseAmount(state.typed.amount) ?? 0) === owed,
      testid: pay ? 'pay-all' : 'refund-all',
      onClick: choose(() => {
        if (settleInOther()) state.typed.settle = typedOf(owed);
        else state.typed.amount = typedOf(owed);
      }),
    });
    const items = pay && pair ? pair.open : [];
    const shown = items.slice(0, DEBT_ITEMS).map((item) => {
      const credit = recordById(item.debt_id);
      const what = purpose(item.purpose_id)?.name ?? category(credit?.category_id)?.name ?? 'Долг';
      return el('li', { class: `nr-debt-item${item.overdue ? ' overdue' : ''}`, 'data-testid': 'debt-item' },
        `${what} от ${shortDate(item.date)} — осталось ${money(item.left)}`,
        item.overdue && item.due_date && el('span', { class: 'nr-debt-overdue' }, ` · просрочено с ${shortDate(item.due_date)}`));
    });
    return el('section', { class: 'nr-debt-card', 'data-testid': 'debt-card', 'aria-label': pay ? 'Оплата долга' : 'Возврат аванса' },
      el('div', { class: 'nr-debt-top' }, title, pay && mode !== 'edit' && cancelButton()),
      el('div', { class: 'nr-debt-sum' }, el('p', { class: 'nr-debt-line', 'data-testid': 'debt-line' }, line), all),
      shown.length > 0 && el('ul', { class: 'nr-debt-items' }, ...shown,
        items.length > DEBT_ITEMS && el('li', { class: 'nr-debt-more' }, `и ещё ${items.length - DEBT_ITEMS}`)));
  }

  // «Возврат займа · ${party}»: terms, principal and interest due on the record date.
  function repayCard() {
    const loan = currentLoan();
    const now = drafting ? null : loanAt(loan);
    const who = party(loan?.party_id ?? state.party_id);
    const title = cardTitle({
      kind: 'Возврат займа',
      name: who ? partyLabel(who.name) : 'выберите заём',
      full: who?.name,
      testid: 'loan-pick',
      field: 'loan',
      onClick: chooseLoan,
    });
    let line = loan ? 'Считаю…' : ' ';
    if (loan && now) {
      const money = (value) => formatMoney(value, loan.currency);
      const parts = [termsText(loan), now.principal < 0 ? `переплата ${money(-now.principal)}` : `основной ${money(now.principal)}`];
      if (loan.interest === 'fixed' && !Number.isSafeInteger(loan.fixed_amount)) parts.push('проценты — по договорённости');
      else if (loan.interest !== 'none') parts.push(`проценты ≈\u00a0${money(now.interest_due ?? 0)} ${state.date === today ? 'на сегодня' : `на ${shortDate(state.date)}`}`);
      line = parts.join(' · ');
    }
    const all = now && now.principal > 0 && chip({
      label: 'Весь долг',
      selected: partMinor('principal') === now.principal,
      testid: 'repay-all',
      onClick: choose(() => { state.typed.principal = typedOf(now.principal); }),
    });
    return el('section', { class: 'nr-debt-card', 'data-testid': 'debt-card', 'aria-label': 'Возврат займа' },
      el('div', { class: 'nr-debt-top' }, title, mode !== 'edit' && cancelButton()),
      el('div', { class: 'nr-debt-sum' }, el('p', { class: 'nr-debt-line', 'data-testid': 'debt-line' }, line), all));
  }

  // The card's title: the mode and who, one tap opens the picker of pairs / loans.
  function cardTitle({ kind, name, full, testid, field, onClick }) {
    const node = el('button', {
      class: `nr-debt-title${state.flash === field ? ' invalid' : ''}`,
      type: 'button',
      'data-testid': testid,
      'data-field': field,
      title: full ? `${kind} · ${full}` : null,
      'aria-label': `${kind} · ${full ?? name}. Изменить`,
      onClick,
    }, el('span', { class: 'nr-debt-name' }, `${kind} · ${name}`));
    node.insertAdjacentHTML('beforeend', CHEVRON);
    return node;
  }

  // «Обычный расход»: out of pay / repay mode (a new record only).
  function cancelButton() {
    return el('button', {
      class: 'nr-debt-cancel', type: 'button', 'data-testid': 'debt-cancel',
      onClick: () => {
        leaveDebtMode();
        state.flash = null;
        renderAll();
      },
    }, 'Обычный расход');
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

  // «Недавние» of «Расход на машину» while its car category stays: only car expenses, so a
  // combination keeps the car (review ux-2); else every expense.
  // (The cache sits on the hoisted function: the first render runs before later `let`s.)
  function recentSource() {
    if (!(draftType === 'car_cost' && state.carManual && category()?.car_field)) return refs.expenses;
    if (recentSource.cache?.from !== refs.expenses) {
      recentSource.cache = { from: refs.expenses, rows: refs.expenses.filter((row) => category(row.category_id)?.car_field) };
    }
    return recentSource.cache.rows;
  }

  function quickOut() {
    // A pay or a repay: the card above says who; «Недавние» and «Кому» are a plain expense's.
    if (state.debtKind) return [];
    // Out of a car (stage 6): no «Недавние» (a combination would take another wallet); a
    // «Кому» chip sets the contractor only (plan §5.2).
    if (sourceCar()) {
      const who = carWhoIds().map((id) => chip({
        label: partyLabel(party(id)?.name ?? ''), title: party(id)?.name, selected: state.party_id === id, testid: 'who',
        onClick: choose(() => { state.party_id = id; }),
      }));
      return [chipGroup({
        label: 'Кому',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty(), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      })];
    }
    const combos = recentCombos(recentSource(), { limit: RECENT_CHIPS, cutoff: refs.cutoff, offered: offeredCombo });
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
        label: 'Кому',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty(), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      }),
      ...debtHints(),
    ];
  }

  // Under «Кому» (decision D3): «Долг перед …: D · Оплатить долг ›» and «Заём от …: P ·
  // Вернуть заём ›» — one button each, after the keypad has folded (the chips over the
  // keypad never move). Not tapped: a plain expense.
  function debtHints() {
    if (state.keypadOpen || state.debt || mode === 'edit' || templateMode || !state.party_id || !storeRecords) return [];
    const who = party(state.party_id);
    if (!who) return [];
    const name = partyLabel(who.name);
    const hints = [];
    const owed = biggestPair(state.party_id);
    if (owed) {
      hints.push(hintButton({
        testid: 'debt-hint',
        text: `Долг перед ${name}: ${formatMoney(owed.value, owed.currency)}`,
        action: 'Оплатить долг',
        onClick: () => {
          enterPay(state.party_id, owed.currency);
          state.keypadOpen = false;
          renderAll();
        },
      }));
    }
    const states = loansAt(state.date);
    let best = null;
    for (const loan of refs.all.loans) {
      if (loan.party_id !== state.party_id) continue;
      const now = states.get(loan.id);
      if (!now || !(now.principal > 0 || (now.interest_due ?? 0) > 0)) continue;
      const rank = [loan.currency === state.currency ? 1 : 0, kgsOf(Math.max(0, now.principal), loan.currency)];
      if (!best || rank[0] > best.rank[0] || (rank[0] === best.rank[0] && rank[1] > best.rank[1])) best = { loan, now, rank };
    }
    if (best) {
      hints.push(hintButton({
        testid: 'loan-hint',
        text: `Заём от ${name}: ${formatMoney(Math.max(0, best.now.principal), best.loan.currency)}`,
        action: 'Вернуть заём',
        onClick: () => {
          enterRepay(best.loan.id);
          state.keypadOpen = false;
          renderAll();
        },
      }));
    }
    return hints;
  }

  function hintButton({ testid, text, action, onClick }) {
    return el('button', { class: 'nr-hint', type: 'button', 'data-testid': testid, onClick },
      el('span', { class: 'nr-hint-text' }, `${text} · `),
      el('span', { class: 'nr-hint-action' }, `${action} ›`));
  }

  function quickIn() {
    // An edit of an income whose category is no longer a shown source keeps it as a chip.
    const shown = [...refs.inSources];
    const current = state.source !== BOSS_SOURCE && state.debtKind !== 'borrow' && !isCarIncome() ? category(state.source) : null;
    if (current && !shown.includes(current)) shown.push(current);
    // An edit keeps its kind (SPEC §7.3): «Шеф дал» is a move, the other sources are incomes,
    // so an edit cannot cross between them — the same lock as the kinds row (plan D6). A
    // borrow («Заём») and a refund of an advance keep theirs too (stage 5).
    let editSide = null;
    if (mode === 'edit') {
      editSide = state.debtKind === 'borrow' ? 'loan' : state.debtKind === 'refund' ? 'refund' : state.source === BOSS_SOURCE ? 'boss' : carIn() ? 'car' : 'in';
    }
    const borrow = state.debtKind === 'borrow';
    const sourceChip = (side, { onClick, ...options }) => {
      const locked = editSide !== null && editSide !== side;
      const node = chip({ ...options, onClick: locked ? () => {} : onClick });
      if (locked) node.setAttribute('aria-disabled', 'true');
      return node;
    };
    const inChip = (row) => sourceChip(state.debtKind === 'refund' && row === category(state.source) ? 'refund' : 'in', {
      label: row.name, selected: !borrow && state.source === row.id, testid: `source-${row.code ?? row.id}`, onClick: choose(() => applySource(row.id)),
    });
    // «Шеф дал» right after the app's own sources, then «Заём» (stage 5) and «Машина»
    // (stage 6), the user's categories after them: what is there on day one never moves
    // under the keypad, however many sources are added. A template has no loans or cars.
    const sources = [
      ...shown.filter((row) => row.code).map(inChip),
      refs.boss && sourceChip('boss', { label: BOSS_SOURCE_LABEL, selected: state.source === BOSS_SOURCE, testid: 'source-boss', onClick: choose(() => applySource(BOSS_SOURCE)) }),
      refs.loanCategory && !templateMode && sourceChip('loan', { label: 'Заём', selected: borrow, testid: 'source-loan', onClick: choose(() => { if (!borrow) enterBorrow(); }) }),
      refs.carCategory && !templateMode && sourceChip('car', { label: 'Машина', selected: carIn(), testid: 'source-car', onClick: choose(() => enterCarIn()) }),
      ...shown.filter((row) => !row.code).map(inChip),
    ].filter(Boolean);
    // «+ Категория» sits in the header, so the source chips above the keypad never move
    // (SPEC §6.2 «Добавить сразу подробно»); locked like the chips in an edit of «Шеф дал».
    const addLocked = editSide === 'boss';
    const addSource = groupAction('+ Категория', addLocked ? () => {} : () => chooseSource(), { testid: 'source-add', ariaLabel: 'Добавить категорию' });
    if (addLocked) addSource.setAttribute('aria-disabled', 'true');
    const groups = [chipGroup({
      label: 'Откуда деньги', chips: sources, testid: 'sources', field: 'source', invalid: state.flash === 'source', action: addSource,
    })];
    const source = category(state.source);
    if (borrow) {
      groups.push(...borrowGroups());
    } else if (carIn()) {
      groups.push(...carInGroups());
    } else if (state.source === BOSS_SOURCE) {
      groups.push(el('p', { class: 'nr-line' }, `Из кошелька «${refs.boss?.name ?? 'Шеф'}» в «${wallet(state.wallet_id)?.name ?? '…'}», запишется в «Должны шефу».`));
    } else if (source && source.code !== 'accounting') {
      const offered = (id) => (offeredParty(id) ? id : null);
      const ids = source.code === 'supplier_refund'
        ? recentKeys(refs.expenses, (row) => (category(row.category_id)?.party_required ? offered(row.party_id) : null), WHO_CHIPS)
        : recentKeys(refs.incomes.filter((row) => row.category_id === source.id), (row) => offered(row.party_id), WHO_CHIPS);
      if (state.party_id && !ids.includes(state.party_id)) ids.unshift(state.party_id);
      const who = ids.slice(0, WHO_CHIPS).map((id) => chip({
        label: partyLabel(party(id)?.name ?? ''), title: party(id)?.name, selected: state.party_id === id, testid: 'who',
        onClick: choose(() => setInParty(id)),
      }));
      groups.push(chipGroup({
        label: 'От кого',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty('От кого'), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      }));
      if (source.code === 'supplier_refund' && !templateMode) groups.push(refundToggle());
    }
    return groups.filter(Boolean);
  }

  // «Получили машину» (stage 6): the car — those without «Получили» yet, «+ Машина» adds one
  // in the form's currency — then «От кого», the buyer (required).
  function carInGroups() {
    const free = freeCars();
    let shown = free.slice(0, OBJECT_CHIPS);
    const chosen = wallet(state.wallet_id);
    if (chosen?.kind === 'car' && !shown.some((row) => row.id === chosen.id)) shown = [chosen, ...shown].slice(0, OBJECT_CHIPS);
    const cars = shown.map((row) => chip({
      label: row.name, title: row.car?.title, selected: state.wallet_id === row.id, testid: 'car', onClick: choose(() => setReceiptCar(row.id)),
    }));
    const more = free.length > 0
      ? groupAction('Ещё…', () => chooseReceiptCar(), { testid: 'car-more', ariaLabel: 'Ещё машины и новая' })
      : groupAction('+ Машина', () => chooseReceiptCar(), { testid: 'car-more', ariaLabel: 'Добавить машину' });
    const who = buyerIds().map((id) => chip({
      label: partyLabel(party(id)?.name ?? ''), title: party(id)?.name, selected: state.party_id === id, testid: 'who',
      onClick: choose(() => setInParty(id)),
    }));
    return [
      chipGroup({
        label: 'Машина', chips: cars, action: more, rows: 2, testid: 'cars', field: 'wallet', invalid: state.flash === 'wallet',
      }),
      chipGroup({
        label: 'От кого',
        chips: who,
        action: groupAction('Ещё…', () => chooseParty('От кого'), { testid: 'who-more', ariaLabel: 'Ещё: поиск и новый' }),
        rows: 2,
        testid: 'who-group',
        field: 'party',
        invalid: state.flash === 'party',
      }),
    ];
  }

  // «От кого» of an income. Another кто leaves «Возврат аванса» (its toggle shows again
  // when that кто has an advance); an edit keeps the refund.
  function setInParty(id) {
    if (state.debtKind === 'refund' && mode !== 'edit' && id !== state.party_id) clearDebt();
    state.party_id = id;
  }

  // «Возврат аванса» (`refund-toggle`): with a кто that has an advance in any currency the
  // income becomes a refund of it (in·refund), prefilled with the advance (plan §5.2).
  function refundToggle() {
    if (mode === 'edit' || !state.party_id) return null;
    const refund = state.debtKind === 'refund';
    const advance = refund ? { currency: debtCurrency(), value: owedNow() } : biggestPair(state.party_id, (value) => -value);
    if (!advance || (!refund && !(advance.value > 0))) return null;
    return chipGroup({
      label: 'Аванс',
      testid: 'refund',
      chips: [chip({
        label: 'Возврат аванса',
        sub: advance.value > 0 ? formatMoney(advance.value, advance.currency) : null,
        selected: refund,
        testid: 'refund-toggle',
        onClick: choose(() => {
          if (refund) clearDebt();
          else enterRefund(state.party_id);
        }),
      })],
    });
  }

  // «Заём»: «От кого» (parties of live loans), then the loan the money adds to, or a new
  // loan with its terms (plan §5.2).
  function borrowGroups() {
    const lenders = lenderIds().map((id) => chip({
      label: partyLabel(party(id)?.name ?? ''),
      title: party(id)?.name,
      selected: state.party_id === id,
      testid: 'lender',
      onClick: choose(() => {
        if (id !== state.party_id) setLender(id);
      }),
    }));
    const groups = [chipGroup({
      label: 'От кого',
      chips: lenders,
      action: groupAction('Ещё…', () => chooseLender(), { testid: 'lender-more', ariaLabel: 'Ещё: поиск и новый' }),
      rows: 2,
      testid: 'lenders',
      field: 'party',
      invalid: state.flash === 'party',
    })];
    if (!state.party_id) return groups;
    const who = partyLabel(party(state.party_id)?.name ?? '');
    const loans = openLoansOf(state.party_id, state.currency);
    const states = loansAt(state.date);
    const chips = [];
    if (loans.length > 1) {
      for (const loan of loans) {
        chips.push(chip({
          label: `от ${shortDate(loan.start_date ?? state.date)} · ${termsText(loan)}`,
          selected: !state.newLoan && state.loan_id === loan.id,
          testid: 'loan-choice',
          onClick: choose(() => Object.assign(state, { loan_id: loan.id, newLoan: null })),
        }));
      }
    }
    if (mode !== 'edit' && loans.length > 0) {
      chips.push(chip({
        label: 'Новый заём', selected: Boolean(state.newLoan), testid: 'loan-new', onClick: choose(() => Object.assign(state, { loan_id: null, newLoan: { ...NEW_LOAN } })),
      }));
    }
    const loan = !state.newLoan ? currentLoan() : null;
    let line = null;
    if (loan) {
      const now = states?.get(loan.id);
      const debt = now ? formatMoney(Math.max(0, now.principal), loan.currency) : null;
      // An edit of a record already in this loan adds nothing: the principal shown is the one
      // without this record (the states leave it out), and the words say so.
      const text = mode === 'edit' && loan.id === editLoanId
        ? `Заём: ${who}, ${termsText(loan)}${debt ? ` · без этой записи долг ${debt}` : ''}`
        : `Добавится к займу: ${who}, ${termsText(loan)}${debt ? `, долг ${debt}` : ''}`;
      line = el('p', { class: 'nr-line nr-loan-line', 'data-testid': 'loan-line' }, text);
    } else if (!state.newLoan && mode === 'edit') {
      line = el('p', { class: 'nr-line nr-loan-line', 'data-testid': 'loan-line' }, `Займа ${who} в ${symbolOf(state.currency)} нет`);
    }
    if (line || chips.length > 0) {
      groups.push(el('section', {
        class: `nr-loan${state.flash === 'loan' ? ' invalid' : ''}`, 'data-field': 'loan', 'data-testid': 'loan', 'aria-label': 'Заём',
      }, line, chips.length > 0 && el('div', { class: 'chip-wrap' }, ...chips)));
    }
    if (state.newLoan) groups.push(...termsGroups());
    return groups;
  }

  // Terms of a new loan: «Без процентов | % в месяц | Сумма сверху», «по дням | по месяцам».
  function termsGroups() {
    const terms = state.newLoan;
    const term = (interest, label) => chip({
      label, selected: terms.interest === interest, testid: `terms-${interest}`, onClick: () => setTerms(interest),
    });
    const groups = [chipGroup({
      label: 'Новый заём', testid: 'terms', chips: [term('none', 'Без процентов'), term('month', '% в месяц'), term('fixed', 'Сумма сверху')],
    })];
    if (terms.interest === 'month') {
      const accrual = (key, label) => chip({
        label,
        selected: (terms.accrual ?? 'days') === key,
        testid: `accrual-${key}`,
        onClick: choose(() => { state.newLoan = { ...state.newLoan, accrual: key }; }),
      });
      groups.push(el('div', { class: 'nr-accrual' },
        el('div', { class: 'chip-wrap' }, accrual('days', 'по дням'), accrual('months', 'по месяцам')),
        el('p', { class: 'nr-line nr-quiet', 'data-testid': 'accrual-hint' }, ACCRUAL_HINT[terms.accrual ?? 'days'])));
    }
    return groups;
  }

  // «Вернули шефу» (`form-boss-return`): «Куда» = «Шеф» in the form currency, «Откуда» =
  // the wallet of the last return to it (else the default). Only when «Шеф» exists. The
  // first chip of the «Недавние» grid, not a group of its own: a row more would push the
  // recent pairs under the keypad at 360×740 (SPEC §6.2; the grid keeps its 2 rows).
  // pairSelected: a recent pair already shows this choice (one lit chip per choice).
  function bossReturnChip(pairSelected = false) {
    const { boss } = refs;
    if (!boss) return null;
    const last = refs.live.find((row) => row.kind === 'move' && row.to_wallet_id === boss.id && usable(row.wallet_id));
    return chip({
      label: 'Вернули шефу',
      sub: `→ ${boss.name} · ${symbolOf(state.currency)}`,
      selected: state.to_wallet_id === boss.id && !pairSelected,
      testid: 'form-boss-return',
      onClick: choose(() => {
        state.to_wallet_id = boss.id;
        state.to_currency = state.currency;
        state.typed.to_amount = '';
        if (last) state.wallet_id = last.wallet_id;
        else if (!usable(state.wallet_id)) state.wallet_id = defaultWallet(refs.moves, usable) ?? refs.wallets.find((row) => row.kind === 'money')?.id ?? null;
        state.walletManual = true;
      }),
    });
  }

  function quickMove() {
    // A move from a car (stage 6): no «Недавние», no «Вернули шефу» — the car is the «откуда».
    if (sourceCar()) return [];
    const keys = recentKeys(refs.moves.filter((row) => usable(row.wallet_id) && usable(row.to_wallet_id)),
      (row) => `${row.wallet_id}|${row.currency}|${row.to_wallet_id}|${row.to_currency}`, PAIR_CHIPS);
    let pairSelected = false;
    const pairs = keys.map((key) => {
      const [from, currency, to, toCurrency] = key.split('|');
      const fromName = wallet(from)?.name ?? '?';
      const toName = wallet(to)?.name ?? '?';
      const selected = state.wallet_id === from && state.to_wallet_id === to && state.currency === currency && state.to_currency === toCurrency;
      if (selected) pairSelected = true;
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
    const chips = [bossReturnChip(pairSelected), ...pairs].filter(Boolean);
    return [chips.length > 0 && chipGroup({
      label: pairs.length > 0 ? 'Недавние' : 'Шеф', chips, grid: true, testid: 'pairs',
    })];
  }

  function quickGive() {
    const order = recentKeys(refs.gives, (row) => row.to_wallet_id, PEOPLE_CHIPS);
    const people = [...refs.people].sort((a, b) => {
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
        setCategory(row.id);
        state.categoryOpen = false;
      }),
    }));
    // «+ Категория» is the last chip of the group (SPEC §6.2 «Добавить сразу»).
    const add = moreChip(() => chooseCategory(), { label: '+ Категория', testid: 'category-add', ariaLabel: 'Добавить категорию' });
    return cardGroup({
      label: 'Категория', chips: [...chips, add], testid: 'categories', field: 'category', invalid: state.flash === 'category',
    });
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
    return cardGroup({ label: 'Кошелёк', chips: [...chips, moreChip(() => chooseWallet('wallet_id', 'Откуда', { card: true }), { testid: 'wallet-more' })], testid: 'wallets' });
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

  // The «Машина» chips: cars still in work first (no «Получили» yet, held, handed over), the
  // closed and sold ones after them, each part by position — however many old cars pile up,
  // the ones a cost is for stay on the chips (stage 6, cars.js status). Once per refs.
  function carChipRows() {
    let rows = carOrders.get(refs);
    if (!rows) {
      const states = carStates(refs.live, refs.all, today);
      const over = (row) => ['closed', 'sold'].includes(states.get(row.id)?.status);
      rows = [...refs.cars.filter((row) => !over(row)), ...refs.cars.filter(over)];
      carOrders.set(refs, rows);
    }
    return rows;
  }

  function carGroup() {
    const shown = carChipRows().slice(0, OBJECT_CHIPS);
    const chips = shown.map((row) => chip({
      label: row.name, title: row.car?.title, selected: state.car_id === row.id, testid: 'car', onClick: choose(() => { state.car_id = row.id; }),
    }));
    if (state.car_id && !shown.some((row) => row.id === state.car_id) && wallet(state.car_id)) {
      const row = wallet(state.car_id);
      chips.push(chip({ label: row.name, title: row.car?.title, selected: true, testid: 'car', onClick: choose(() => {}) }));
    }
    // No car yet: the chip says what it does — adds one (SPEC §6.2 «Добавить сразу»).
    const more = chips.length > 0
      ? moreChip(() => chooseCar(), { testid: 'car-more' })
      : moreChip(() => chooseCar(), { label: '+ Машина', testid: 'car-more', ariaLabel: 'Добавить машину' });
    return cardGroup({
      label: 'Машина', chips: [...chips, more], testid: 'cars', field: 'object', invalid: state.flash === 'object',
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
    for (const row of refs.purposes) if (list.length < PURPOSE_CHIPS && inScope(row.id) && !list.includes(row.id)) list.push(row.id);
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
    if (state.debtKind) {
      // A pay, repay, refund or borrow has no category, object or «за что» (ledger.js
      // stores them null): only «Отдать до» of a new loan, the tags and the note.
      if (state.debtKind === 'borrow' && state.newLoan) card.append(dueRow(state.newLoan.due_date));
      card.append(tagGroup());
    } else if (state.kind === 'out') {
      const cat = category();
      // Out of a car (stage 6): the car is the wallet — no wallet chips, no car to choose.
      const fromCar = Boolean(sourceCar());
      if (!cat || state.categoryOpen) {
        card.append(categoryGroup());
        if (cat && !fromCar) card.append(walletGroup());
      } else card.append(summaryRow());
      if (state.debt) card.append(dueRow(state.due_date));
      if (cat?.car_field) {
        if (!fromCar) card.append(carGroup());
      } else if (!cat || cat.object_rule !== 'hidden') card.append(objectGroup());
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
    details.replaceChildren(card, noteInput, noteHintsBox);
    renderNoteHints();
  }

  // Up to 3 past notes of the кто while the note is empty or being typed; a tap puts the text in.
  function renderNoteHints() {
    const typed = noteInput.value;
    const show = Boolean(refs) && !waiting && Boolean(state.party_id) && (!typed.trim() || document.activeElement === noteInput);
    const hints = show ? noteHints(refs.live, state.party_id, typed, { excludeId: editId }) : [];
    noteHintsBox.replaceChildren(...hints.map((text) => chip({
      label: text,
      testid: 'note-hint',
      onClick: () => {
        noteInput.value = text;
        state.note = text;
        renderNoteHints();
        renderDock();
      },
    })));
    noteHintsBox.hidden = hints.length === 0;
  }

  // «Отдать до · без срока ▾» (`due-date`) of a credit and of a new loan (plan §5.2).
  function dueRow(value) {
    const node = el('button', {
      class: `form-row nr-due${state.flash === 'due_date' ? ' invalid' : ''}`, type: 'button', 'data-testid': 'due-date', 'data-field': 'due_date', onClick: chooseDue,
    },
    el('span', { class: 'row-label' }, 'Отдать до'),
    el('span', { class: `row-value${value ? '' : ' empty'}` }, value ? formatDate(value) : 'без срока'));
    node.insertAdjacentHTML('beforeend', CHEVRON);
    return node;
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
    const ready = Boolean(refs) && !waiting && !drafting;
    const result = ready && amountMinor() > 0 ? check() : null;
    const [error] = result?.errors ?? [];
    let gap;
    if (!refs || waiting) gap = { hint: 'Загрузка…' };
    else if (drafting) gap = { hint: 'Считаю…' };
    else gap = missing() ?? (error ? { hint: error.message } : null);
    renderWarnings(result?.warnings ?? []);
    saveButton.setAttribute('aria-disabled', String(Boolean(gap) || saving));
    saveButton.textContent = gap ? gap.hint : 'Сохранить';
  }
}
