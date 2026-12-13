// «Ещё → Займы» `/loans` and the loan sheet (SPEC §6.5 «Отчёты и «Займы» на этапе 5», §7.5;
// stage-5 plan §5.5, decision D15). The list: open loans (a loan without records is open,
// «записей нет»), then «Закрытые (N)» folded; empty — «Займов пока нет — «+» добавит».
// «+» — «Новый заём». The sheet (new, and «Изменить условия» of the loan card): «От кого»
// (picker that adds at once, SPEC §6.2 «Добавить сразу»), «Валюта», «Дата», the terms
// chips of the form («Без процентов | % в месяц | Сумма сверху», rate, «по дням | по
// месяцам», «Сверху»), «Отдать до», «Заметка», «Сохранить». A new loan has no amount: its
// money is the «Заём» record (one quiet line says so). With records the кто and the currency
// stay (ledger.updateLoan refuses them too). Writes only through ledger.js; «Отменить» in
// the toast. Loans change no record: the screens redraw through dir-list refreshActive.
import { loanHref } from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { db } from '../db.js';
import {
  formatRatePercent, parseRatePercent, partyLabel, termsText,
} from '../describe.js';
import { LIMITS, addFromForm, isArchived } from '../dict.js';
import {
  LedgerError, addLoan, checkLoan, deleteLoan, undoLoanUpdate, updateLoan,
} from '../ledger.js';
import {
  CURRENCIES, amountToTyping, currencyInfo, formatDate, formatMoney, parseAmount, todayIso,
} from '../money.js';
import { findSimilar, normalizeParty } from '../names.js';
import { getRefs, getView } from '../store.js';
import { chip, chipGroup } from '../ui/chips.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { openDueSheet } from '../ui/due-sheet.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openNumberSheet } from '../ui/number-sheet.js';
import { openPicker } from '../ui/picker.js';
import { setPlusAction } from '../ui/plus.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';
import {
  attempt, collapsedSection, refreshActive, showError, trackScreen,
} from './dir-list.js';

const SUM_NOTE = 'Сумму займа запишет приход «Заём» — кнопка «Записать получение» на карточке займа';
const ACCRUAL_HINTS = {
  days: 'по дням — месяц считается за 30 дней',
  months: 'по месяцам — ставка за каждый месяц от даты займа',
};
const TERMS = [
  { value: 'none', label: 'Без процентов', testid: 'terms-none' },
  { value: 'month', label: '% в месяц', testid: 'terms-month' },
  { value: 'fixed', label: 'Сумма сверху', testid: 'terms-fixed' },
];
const LOAN_FIELDS = ['party_id', 'currency', 'interest', 'rate_bp', 'accrual', 'fixed_amount', 'start_date', 'due_date', 'note'];

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const byName = (a, b) => String(a.label).localeCompare(String(b.label), 'ru');

// «основной 600 000 сом + проценты ≈ 6 000 сом», «переплата 20 000 сом», «записей нет».
export function loanAmountsText(state) {
  if (state.count === 0) return 'записей нет';
  const money = (value) => formatMoney(value, state.currency);
  const parts = [];
  if (state.principal < 0) parts.push(`переплата ${money(-state.principal)}`);
  else if (state.principal > 0) parts.push(`основной ${money(state.principal)}`);
  if ((state.interest_due ?? 0) > 0) parts.push(`проценты ≈\u00a0${money(state.interest_due)}`);
  if ((state.interest_over ?? 0) > 0) parts.push(`переплата процентов ${money(state.interest_over)}`);
  return parts.join(' + ') || 'закрыт';
}

// The loan sheet ----------------------------------------------------------------------

let sheetOpening = false;

// Opens the sheet of a new loan (loan null) or of «Изменить условия». Data is read before
// it opens, so it appears whole. onDone(): the loan was written (or its write undone).
export async function openLoanSheet({ loan = null, onDone = () => {} } = {}) {
  if (sheetOpening) return;
  sheetOpening = true;
  let refs;
  let used = false;
  try {
    refs = await getRefs();
    if (loan) used = (await db.records.where('loan_id').equals(loan.id).count()) > 0;
  } finally {
    sheetOpening = false;
  }
  const today = todayIso();
  const state = loan
    ? Object.fromEntries(LOAN_FIELDS.map((field) => [field, loan[field] ?? null]))
    : {
      party_id: null, currency: 'KGS', interest: 'none', rate_bp: null, accrual: 'days', fixed_amount: null, start_date: today, due_date: null, note: '',
    };
  state.note ??= '';
  state.accrual ??= 'days';
  const body = el('div', { class: 'edit-sheet loan-sheet', 'data-testid': 'loan-sheet' });
  const sheet = openSheet({ title: loan ? 'Условия займа' : 'Новый заём', body });
  let busy = false;

  const nested = (run) => () => {
    if (busy) return;
    Promise.resolve(run()).then(() => {
      if (sheet.node.open) fill();
    }).catch(showError);
  };

  function partyItems() {
    const items = refs.parties.map((row) => ({
      id: row.id, label: row.name, aliases: row.aliases ?? [], group: isArchived('parties', row) ? 'В архиве' : null,
    }));
    return [...items.filter((item) => !item.group).sort(byName), ...items.filter((item) => item.group).sort(byName)];
  }

  async function chooseParty() {
    const id = await openPicker({
      title: 'От кого',
      items: partyItems(),
      selectedId: state.party_id,
      autofocus: true,
      normalize: normalizeParty,
      creates: [{
        label: 'Добавить',
        testid: 'picker-create',
        run: async (name) => {
          try {
            const { row } = await addFromForm('parties', { name });
            refs = await getRefs();
            return row.id;
          } catch (error) {
            if (error instanceof LedgerError) return { error: error.message };
            throw error;
          }
        },
      }],
      createCheck: (name) => (name.length > LIMITS.name ? { error: `Не длиннее ${LIMITS.name} знаков` } : null),
      similar: (name) => findSimilar(refs.parties.filter((row) => !isArchived('parties', row)), name, { party: true }).similar
        .map((row) => ({ id: row.id, label: row.name })),
    });
    if (typeof id === 'string') state.party_id = id;
  }

  async function chooseDate() {
    const date = await openDateSheet({ title: 'Дата займа', value: state.start_date, today });
    if (date) state.start_date = date;
  }

  async function chooseRate() {
    const typed = await openNumberSheet({
      title: 'Ставка, % в месяц', value: state.rate_bp ? formatRatePercent(state.rate_bp) : '', decimals: 2, maxWhole: 4, suffix: '%',
    });
    if (typed === undefined) return;
    const rate = parseRatePercent(typed);
    if (rate === null) toast('Ставка — больше 0 и не больше 1 000 %');
    else state.rate_bp = rate;
  }

  async function chooseFixed() {
    const info = currencyInfo(state.currency);
    const affix = info?.symbolBefore ? { prefix: info.symbol } : { suffix: info?.symbol ?? state.currency };
    const typed = await openNumberSheet({
      title: 'Сверху', value: state.fixed_amount ? amountToTyping(state.fixed_amount) : '', allowZero: true, note: '0 — по договорённости', ...affix,
    });
    if (typed === undefined) return;
    const value = parseAmount(typed);
    state.fixed_amount = value && value > 0 ? value : null;
  }

  async function chooseDue() {
    const value = await openDueSheet({ value: state.due_date, from: state.start_date, today });
    if (value !== undefined) state.due_date = value;
  }

  async function chooseNote() {
    const note = await openNameSheet({
      title: 'Заметка', value: state.note ?? '', placeholder: 'Заметка', maxLength: LIMITS.note, allowEmpty: true,
    });
    if (note !== undefined) state.note = note;
  }

  function fact(label, value, { testid, onClick = null, empty = false, locked = null }) {
    const parts = [
      el('span', { class: 'entry-fact-label' }, label),
      el('span', { class: `entry-fact-value${empty ? ' entry-empty' : ''}` }, value),
    ];
    if (!onClick || locked) {
      return el('div', { class: 'entry-fact loan-fact', 'data-testid': testid, 'aria-disabled': locked ? 'true' : null }, ...parts);
    }
    return el('button', { class: 'entry-fact entry-fact-button loan-fact', type: 'button', 'data-testid': testid, onClick: nested(onClick) }, ...parts);
  }

  function choiceChip({ label, selected, testid, onClick, disabled = false, data = null }) {
    const node = chip({ label, selected, testid, onClick: () => { if (!disabled && !busy) onClick(); } });
    if (disabled) node.setAttribute('aria-disabled', 'true');
    if (data) node.dataset.currency = data;
    return node;
  }

  function content() {
    const party = state.party_id ? refs.partyById.get(state.party_id) : null;
    const symbol = symbolOf(state.currency);
    const nodes = [];
    if (!loan) nodes.push(el('p', { class: 'entry-note loan-sum-note', 'data-testid': 'loan-sum-note' }, SUM_NOTE));
    nodes.push(el('div', { class: 'entry-list' },
      fact('От кого', party ? party.name : 'выберите', { testid: 'loan-party', onClick: chooseParty, empty: !party, locked: used }),
      fact('Дата', formatDate(state.start_date), { testid: 'loan-date', onClick: chooseDate })));
    if (used) nodes.push(el('p', { class: 'entry-note', 'data-testid': 'loan-locked' }, 'У займа есть записи — от кого и валюту не поменять'));
    nodes.push(chipGroup({
      label: 'Валюта',
      testid: 'loan-currency',
      chips: CURRENCIES.map((currency) => choiceChip({
        label: currency.symbol,
        selected: state.currency === currency.code,
        testid: `loan-currency-${currency.code}`,
        data: currency.code,
        disabled: used,
        onClick: () => {
          state.currency = currency.code;
          fill();
        },
      })),
    }));
    nodes.push(chipGroup({
      label: 'Условия',
      testid: 'loan-terms-chips',
      chips: TERMS.map((term) => choiceChip({
        label: term.label,
        selected: state.interest === term.value,
        testid: term.testid,
        onClick: () => {
          state.interest = term.value;
          fill();
          // «% в месяц» without a rate: the rate's keypad at once (the form moves its keypad there).
          if (term.value === 'month' && !state.rate_bp) nested(chooseRate)();
        },
      })),
    }));
    if (state.interest === 'month') {
      nodes.push(el('div', { class: 'entry-list' },
        fact('Ставка, % в месяц', state.rate_bp ? `${formatRatePercent(state.rate_bp)} %` : 'введите', {
          testid: 'rate-percent', onClick: chooseRate, empty: !state.rate_bp,
        })));
      nodes.push(chipGroup({
        label: 'Как считать',
        testid: 'loan-accrual',
        chips: [
          choiceChip({ label: 'по дням', selected: state.accrual !== 'months', testid: 'accrual-days', onClick: () => { state.accrual = 'days'; fill(); } }),
          choiceChip({ label: 'по месяцам', selected: state.accrual === 'months', testid: 'accrual-months', onClick: () => { state.accrual = 'months'; fill(); } }),
        ],
      }));
      nodes.push(el('p', { class: 'entry-note', 'data-testid': 'accrual-hint' }, ACCRUAL_HINTS[state.accrual === 'months' ? 'months' : 'days']));
    } else if (state.interest === 'fixed') {
      nodes.push(el('div', { class: 'entry-list' },
        fact(`Сверху, ${symbol}`, state.fixed_amount ? formatMoney(state.fixed_amount, state.currency) : 'по договорённости', {
          testid: 'fixed-amount', onClick: chooseFixed, empty: !state.fixed_amount,
        })));
    }
    nodes.push(el('div', { class: 'entry-list' },
      fact('Отдать до', state.due_date ? formatDate(state.due_date) : 'без срока', { testid: 'loan-due', onClick: chooseDue, empty: !state.due_date }),
      fact('Заметка', state.note || 'нет', { testid: 'loan-note', onClick: chooseNote, empty: !state.note })));
    nodes.push(el('button', {
      class: 'button button-primary button-save loan-save', type: 'button', 'data-testid': 'loan-save', onClick: () => save(),
    }, 'Сохранить'));
    return nodes;
  }

  function fill() {
    const top = body.scrollTop;
    body.replaceChildren(...content());
    body.scrollTop = top;
  }

  function fields() {
    return {
      ...state,
      rate_bp: state.interest === 'month' ? state.rate_bp : null,
      accrual: state.interest === 'month' ? (state.accrual ?? 'days') : null,
      fixed_amount: state.interest === 'fixed' ? state.fixed_amount : null,
    };
  }

  async function save() {
    if (busy) return;
    const next = fields();
    const { errors } = checkLoan(next, { today, refs });
    if (errors.length) {
      toast(errors[0].message);
      return;
    }
    busy = true;
    try {
      if (!loan) {
        const added = await addLoan(next, { today });
        sheet.close();
        onDone();
        toast('Заём добавлен', {
          actionLabel: 'Отменить',
          onAction: () => deleteLoan(added.id).then(() => onDone()).catch(showError),
        });
        return;
      }
      const changes = Object.fromEntries(LOAN_FIELDS.filter((field) => (next[field] ?? null) !== (loan[field] ?? null))
        .map((field) => [field, next[field]]));
      const { loan: after, before } = Object.keys(changes).length
        ? await updateLoan(loan.id, changes, { today })
        : { loan, before: null };
      sheet.close();
      if (!before) return;
      onDone();
      toast('Условия изменены', {
        actionLabel: 'Отменить',
        onAction: () => undoLoanUpdate(before, { after }).then(() => onDone()).catch(showError),
      });
    } catch (error) {
      showError(error);
    } finally {
      busy = false;
    }
  }

  fill();
}

// The list `/loans` --------------------------------------------------------------------

function loanRow(state, refs) {
  const loan = refs.loanById.get(state.loan_id);
  const party = refs.partyById.get(state.party_id);
  return el('li', {}, el('a', {
    class: 'row row-button chevron loans-row', href: loanHref(state.loan_id, 'more'), 'data-testid': 'loan-row', 'data-id': state.loan_id,
  }, el('span', { class: 'row-main' },
    el('span', { class: 'row-title' }, party ? partyLabel(party.name) : 'Не указано'),
    el('span', { class: 'row-sub' }, termsText(loan)),
    el('span', { class: 'row-sub loans-amounts' }, loanAmountsText(state)))));
}

const byStart = (refs) => (a, b) => String(a.start_date ?? '').localeCompare(String(b.start_date ?? ''))
  || String(refs.partyById.get(a.party_id)?.name ?? '').localeCompare(String(refs.partyById.get(b.party_id)?.name ?? ''), 'ru');

export function renderLoans({ view, isCurrent }) {
  const body = el('div', { class: 'debt-body' });
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ debts: true, today });
    if (!isCurrent() || thisLoad !== loads) return;
    const states = [...data.debts.loans.values()];
    const open = states.filter((state) => state.open).sort(byStart(data.refs));
    const closed = states.filter((state) => !state.open)
      .sort((a, b) => String(b.last_date ?? '').localeCompare(String(a.last_date ?? '')) || byStart(data.refs)(a, b));
    const top = view.scrollTop;
    body.replaceChildren(...[
      open.length > 0 && el('section', { class: 'card', 'data-testid': 'loans-open' }, el('ul', { class: 'rows' }, open.map((state) => loanRow(state, data.refs)))),
      collapsedSection({
        testid: 'loans-closed', label: 'Закрытые', items: closed.map((state) => loanRow(state, data.refs)), storeKey: 'loans-closed',
      }),
      states.length === 0 && el('p', { class: 'stub-note dir-empty', 'data-testid': 'loans-empty' }, 'Займов пока нет — «+» добавит'),
    ].filter(Boolean));
    view.scrollTop = top;
  }

  const reload = () => {
    if (isCurrent()) load().catch(showError);
  };
  setPlusAction({ label: 'Новый заём', run: () => attempt(() => openLoanSheet({ onDone: refreshActive })) });
  trackScreen({ refresh: reload });
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(formHead('Займы', { href: '#/more' }), body);
  load().catch(showError);
  return off;
}
