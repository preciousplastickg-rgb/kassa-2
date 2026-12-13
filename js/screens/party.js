// Party card `/party?id=…&tab=…` (контрагент; SPEC §6.4 «Карточки этапа 5», stage-5 plan
// §5.4): per currency «Должны» with «Оплатить» right under it, or «Аванс» with «Возврат
// аванса»; «Взяли», «Оплатили» (all time, сом); the open debts by date (each opens its
// credit); the party's loans (each opens its card); «Записи ›». Every number opens the
// records it is made of. Numbers come from overview.partyCard (pivot and the FIFO of
// debts.js; invariants 3, 9). «+» — «Расход: Пример-Бетон».
import { loanHref, newHref, openItemTitle, recordsHref, rootOf, shortDate, tabOf } from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { partyLabel, termsText } from '../describe.js';
import { formatMoney, todayIso } from '../money.js';
import { navigate } from '../nav.js';
import { partyCard } from '../overview.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import {
  actionRow, cardSection, factRow, quietNote,
} from './card-parts.js';
import { notFoundScreen, showError, trackScreen } from './dir-list.js';

const som = (kgs) => formatMoney(kgs, 'KGS');

// «просрочено с 01.12» (red, in words) or «до 20.01».
function dueSub(overdue, due, today) {
  if (!due) return null;
  return overdue ? el('span', { class: 'debt-danger' }, `просрочено с ${shortDate(due, today)}`) : `до ${shortDate(due, today)}`;
}

// «основной 600 000 сом», «переплата 20 000 сом», «записей нет», «закрыт».
export function loanLine(state) {
  if (state.count === 0) return 'записей нет';
  if (state.principal < 0) return `переплата ${formatMoney(-state.principal, state.currency)}`;
  if (state.principal > 0) return `основной ${formatMoney(state.principal, state.currency)}`;
  if ((state.interest_due ?? 0) > 0) return `проценты ${formatMoney(state.interest_due, state.currency)}`;
  return 'закрыт';
}

export function renderParty({ view, params, isCurrent }) {
  const tab = tabOf(params, 'home');
  const id = params.get('id');
  const back = rootOf(tab);
  // «+» before any await: an expense to this party (the label gets the name when read).
  if (id) setPlusAction({ label: 'Расход', run: () => navigate(`/new?party=${encodeURIComponent(id)}`) });

  const head = formHead(' ', { href: back });
  const title = head.querySelector('h1');
  title.classList.add('debt-title');
  const body = el('div', { class: 'debt-body' });
  let loads = 0;
  let gone = false;

  function notFound() {
    gone = true;
    notFoundScreen(view, 'Кому и от кого', back);
  }

  function draw(data, today) {
    const party = data.refs.partyById.get(id);
    if (!party) return notFound();
    title.textContent = party.name;
    setPlusAction({ label: `Расход: ${partyLabel(party.name)}`, run: () => navigate(`/new?party=${encodeURIComponent(id)}`) });
    const model = partyCard(data, data.debts, id, { today });

    // Per currency: the debt or the advance, its action right under it.
    const pairs = [];
    for (const state of model.pairs) {
      if (state.debt > 0) {
        pairs.push(factRow({
          label: 'Должны', value: formatMoney(state.debt, state.currency), testid: 'party-debt', currency: state.currency,
          href: recordsHref({ party: id, currency: state.currency }, tab), danger: state.overdue,
          sub: dueSub(state.overdue, state.next_due, today),
        }));
        pairs.push(actionRow({
          label: 'Оплатить', testid: 'party-pay', currency: state.currency,
          href: newHref([['draft', 'pay'], ['party', id], ['currency', state.currency]]),
        }));
      } else if (state.debt < 0) {
        pairs.push(factRow({
          label: 'Аванс', value: formatMoney(-state.debt, state.currency), testid: 'party-debt', currency: state.currency,
          href: recordsHref({ party: id, currency: state.currency }, tab),
          sub: state.advances[0] ? `от ${shortDate(state.advances[0].date, today)}` : null,
        }));
        pairs.push(actionRow({
          label: 'Возврат аванса', testid: 'party-refund', currency: state.currency,
          href: newHref([['draft', 'refund'], ['party', id], ['currency', state.currency]]),
        }));
      }
    }

    const totals = [
      model.taken_kgs !== 0 && factRow({ label: 'Взяли', value: som(model.taken_kgs), testid: 'party-taken', href: recordsHref({ party: id }, tab) }),
      // «Оплатили» includes payments from «Шеф» (no company money moves) and refunds (a minus): the
      // records of the party hold them all (a list may hold more than the number, never less).
      model.paid_kgs !== 0 && factRow({ label: 'Оплатили', value: som(model.paid_kgs), testid: 'party-paid', href: recordsHref({ party: id }, tab) }),
    ];

    const credits = new Map(model.records.map((record) => [record.id, record]));
    const items = [];
    for (const state of model.pairs) {
      for (const item of state.open) {
        const due = item.due_date;
        items.push(factRow({
          label: openItemTitle(item, credits.get(item.debt_id), data.refs, today),
          value: formatMoney(item.left, state.currency),
          testid: 'debt-item',
          id: item.debt_id,
          currency: state.currency,
          danger: item.overdue,
          sub: dueSub(item.overdue, due, today),
          href: `#/record?id=${encodeURIComponent(item.debt_id)}&tab=${tab}`,
        }));
      }
    }

    const loans = model.loans.map((state) => factRow({
      label: termsText(data.refs.loanById.get(state.loan_id)),
      sub: state.start_date ? `с ${shortDate(state.start_date, today)}` : null,
      value: loanLine(state),
      testid: 'party-loan',
      id: state.loan_id,
      href: loanHref(state.loan_id, tab),
    }));

    const nothing = pairs.length === 0 && model.taken_kgs === 0 && model.paid_kgs === 0 && loans.length === 0 && model.records.length === 0;
    const top = view.scrollTop;
    body.replaceChildren(...[
      cardSection(null, pairs, { testid: 'party-pairs' }),
      cardSection(null, totals, { testid: 'party-totals' }),
      cardSection('Открытые долги', items, { testid: 'party-open' }),
      cardSection('Займы', loans, { testid: 'party-loans' }),
      nothing
        ? quietNote('Записей нет', 'party-empty')
        : cardSection(null, [factRow({ label: 'Записи', value: '', testid: 'party-records', href: recordsHref({ party: id }, tab) })]),
    ].filter(Boolean));
    view.scrollTop = top;
    return undefined;
  }

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ rows: true, debts: true, today });
    if (!isCurrent() || thisLoad !== loads || gone) return;
    if (!id) notFound();
    else draw(data, today);
  }

  const reload = () => {
    if (isCurrent() && !gone) load().catch(showError);
  };
  // A loan added, changed or deleted (no record change) redraws through refreshActive.
  trackScreen({ refresh: reload });
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(head, body);
  load().catch(showError);
  return off;
}
