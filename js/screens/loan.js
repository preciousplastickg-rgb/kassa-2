// Loan card `/loan?id=…&tab=…` (SPEC §6.4 «Карточки этапа 5», §7.5; stage-5 plan §5.4):
// «Основной долг» (a minus is «Переплата»), «Проценты к оплате» / «Переплата процентов»
// and «Вернуть» right under them; «Записать получение» while the loan has no records (a
// loan added in «Займы» waits for its «Заём» record); then «Условия», the date, «Отдать
// до», «Получено», «Возвращено», «Набежало процентов на сегодня» (only «% в месяц»),
// «Уплачено процентов»; «Изменить условия» (the loan sheet of loans.js), «Удалить заём»
// (only without records; back first, then «Заём удалён · Отменить» on the screen below);
// «Записи ›». Every number opens the loan's records. State: overview.loanCard on today
// (loans.js loanState; invariant 3). A deleted or unknown loan → «Не найдено».
import {
  newHref, recordsHref, rootOf, shortDate, tabOf,
} from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { termsText } from '../describe.js';
import { deleteLoan, restoreLoan } from '../ledger.js';
import { formatDate, formatMoney, todayIso } from '../money.js';
import { goBack, navigate } from '../nav.js';
import { loanCard } from '../overview.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import { toast } from '../ui/toast.js';
import { actionRow, cardSection, factRow } from './card-parts.js';
import {
  notFoundScreen, refreshActive, showError, trackScreen,
} from './dir-list.js';
import { openLoanSheet } from './loans.js';

// Something to return: principal or interest due.
const returnable = (state) => state.principal > 0 || (state.interest_due ?? 0) > 0;

export function renderLoan({ view, params, isCurrent }) {
  const tab = tabOf(params, 'more');
  const id = params.get('id');
  const back = tab === 'more' ? '#/loans' : rootOf(tab);
  const repayPath = `/new?draft=repay&loan=${encodeURIComponent(id ?? '')}`;
  const borrowPath = `/new?draft=borrow&loan=${encodeURIComponent(id ?? '')}`;
  let model = null;
  // «+» before any await: «Вернуть заём» while there is something to return, else
  // «Получили по займу» (decided again at the tap, with the state shown).
  const plus = () => setPlusAction({
    label: model && !returnable(model) ? 'Получили по займу' : 'Вернуть заём',
    run: () => navigate(model && !returnable(model) ? borrowPath : repayPath),
  });
  if (id) plus();

  const head = formHead(' ', { href: back });
  const title = head.querySelector('h1');
  title.classList.add('debt-title');
  const sub = el('p', { class: 'page-sub debt-sub' }, 'Заём');
  const body = el('div', { class: 'debt-body' });
  let loads = 0;
  let gone = false;
  let leaving = false;

  function notFound() {
    gone = true;
    notFoundScreen(view, 'Заём', back);
  }

  async function remove() {
    try {
      await deleteLoan(id);
    } catch (error) {
      showError(error);
      return;
    }
    leaving = true;
    goBack(back);
    toast('Заём удалён', {
      actionLabel: 'Отменить',
      onAction: () => restoreLoan(id).then(() => refreshActive()).catch(showError),
    });
  }

  function draw(data, today) {
    model = loanCard(data, data.debts, id, { today });
    if (!model) return notFound();
    plus();
    const { loan, party } = model;
    title.textContent = party?.name ?? 'Не указано';
    const money = (value) => formatMoney(value, model.currency);
    const all = recordsHref({ loan: id }, tab);

    const main = [
      factRow({
        label: model.principal < 0 ? 'Переплата' : 'Основной долг',
        value: money(Math.abs(model.principal)),
        testid: 'loan-principal',
        href: all,
      }),
    ];
    if ((model.interest_due ?? 0) > 0) main.push(factRow({ label: 'Проценты к оплате', value: `≈\u00a0${money(model.interest_due)}`, testid: 'loan-interest-due', href: all }));
    else if (model.interest_due === null) main.push(factRow({ label: 'Проценты', value: 'по договорённости', testid: 'loan-interest-due', href: all }));
    if ((model.interest_over ?? 0) > 0) main.push(factRow({ label: 'Переплата процентов', value: money(model.interest_over), testid: 'loan-interest-over', href: all }));
    if (returnable(model)) main.push(actionRow({ label: 'Вернуть', testid: 'loan-repay', href: newHref([['draft', 'repay'], ['loan', id]]) }));
    if (model.count === 0) main.push(actionRow({ label: 'Записать получение', testid: 'loan-borrow', href: newHref([['draft', 'borrow'], ['loan', id]]) }));

    const overdue = Boolean(loan.due_date) && loan.due_date < today && returnable(model);
    const details = [
      // Words, not an amount: they wrap («Сверху — по договорённости» is wider than 62 %).
      factRow({ label: 'Условия', value: el('span', { class: 'debt-text' }, termsText(loan)), testid: 'loan-terms' }),
      factRow({ label: 'Дата займа', value: formatDate(loan.start_date), testid: 'loan-start' }),
      loan.due_date && factRow({
        label: 'Отдать до', value: formatDate(loan.due_date), testid: 'loan-due-date', danger: overdue,
        sub: overdue ? `просрочено с ${shortDate(loan.due_date, today)}` : null,
      }),
      model.received !== 0 && factRow({ label: 'Получено', value: money(model.received), testid: 'loan-received', href: recordsHref({ loan: id, kind: 'borrow' }, tab) }),
      model.returned !== 0 && factRow({ label: 'Возвращено', value: money(model.returned), testid: 'loan-returned', href: recordsHref({ loan: id, kind: 'repay' }, tab) }),
      loan.interest === 'month' && factRow({ label: 'Набежало процентов на сегодня', value: `≈\u00a0${money(model.accrued ?? 0)}`, testid: 'loan-accrued', href: all }),
      model.interest_paid !== 0 && factRow({
        label: 'Уплачено процентов', value: money(model.interest_paid), testid: 'loan-interest-paid', href: recordsHref({ loan: id, kind: 'repay' }, tab),
      }),
      loan.note && factRow({ label: 'Заметка', value: el('span', { class: 'debt-text' }, loan.note), testid: 'loan-note-fact' }),
    ];
    const actions = [
      actionRow({
        label: 'Изменить условия',
        testid: 'loan-edit',
        onClick: () => openLoanSheet({ loan, onDone: refreshActive }).catch(showError),
      }),
      model.count === 0 && actionRow({ label: 'Удалить заём', testid: 'loan-delete', danger: true, onClick: () => remove() }),
    ];
    const top = view.scrollTop;
    body.replaceChildren(...[
      cardSection(null, main, { testid: 'loan-main' }),
      cardSection(null, details, { testid: 'loan-details' }),
      cardSection(null, actions, { testid: 'loan-actions' }),
      model.count > 0 && cardSection(null, [factRow({ label: 'Записи', value: '', testid: 'loan-records', href: all })]),
    ].filter(Boolean));
    view.scrollTop = top;
    return undefined;
  }

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ debts: true, today });
    if (!isCurrent() || thisLoad !== loads || gone || leaving) return;
    if (!id) notFound();
    else draw(data, today);
  }

  const reload = () => {
    if (isCurrent() && !gone && !leaving) load().catch(showError);
  };
  // «Изменить условия» and its «Отменить» change no record: they redraw through refreshActive.
  trackScreen({ refresh: reload });
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(head, sub, body);
  load().catch(showError);
  return off;
}
