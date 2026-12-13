// Person card `/person?id=…&tab=…` (подотчёт; SPEC §6.4 «Карточки этапа 5», §7.6, stage-5
// plan §5.4): «На руках» per currency (a minus is «Потрачено своих») with «Вернуть остаток»
// or «Отдать» of that currency right under it; «Выдано», «Потрачено» (all time; a zero one
// is left out); «Выдать», «Сверить остаток», «Записи ›». Every number opens its records.
// «Шеф» and money wallets have the wallet card (`/wallet`); here they are «Не найдено».
// Numbers: overview.personCard (balances of debts.js and pivot over flatten, invariant 9).
import { newHref, reconcileHref, recordsHref, rootOf, tabOf } from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { formatMoney, todayIso } from '../money.js';
import { navigate } from '../nav.js';
import { personCard } from '../overview.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import {
  actionRow, amountsNode, cardSection, factRow,
} from './card-parts.js';
import { notFoundScreen, showError } from './dir-list.js';

export function renderPerson({ view, params, isCurrent }) {
  const tab = tabOf(params, 'home');
  const id = params.get('id');
  const back = rootOf(tab);
  const expense = () => navigate(`/new?wallet=${encodeURIComponent(id)}`);
  if (id) setPlusAction({ label: 'Расход с кошелька', run: expense });

  const head = formHead(' ', { href: back });
  const title = head.querySelector('h1');
  title.classList.add('debt-title');
  const sub = el('p', { class: 'page-sub debt-sub', hidden: true });
  const body = el('div', { class: 'debt-body' });
  let loads = 0;
  let gone = false;

  function notFound() {
    gone = true;
    notFoundScreen(view, 'Человек', back);
  }

  function draw(data, today) {
    const wallet = data.refs.walletById.get(id);
    if (!wallet || wallet.kind !== 'person' || wallet.boss) return notFound();
    const model = personCard(data, id, { today });
    if (!model) return notFound();
    title.textContent = wallet.name;
    sub.textContent = wallet.archived ? 'в архиве' : '';
    sub.hidden = !wallet.archived;
    setPlusAction({ label: `Расход с кошелька «${wallet.name}»`, run: expense });

    // «На руках» / «Потрачено своих» per currency, each with its action under it.
    const balances = [];
    for (const line of model.amounts) {
      const spent = line.balance < 0;
      balances.push(factRow({
        label: spent ? 'Потрачено своих' : 'На руках',
        value: formatMoney(Math.abs(line.balance), line.currency),
        testid: 'person-balance', currency: line.currency, danger: spent,
        href: recordsHref({ wallet: id, currency: line.zero ? null : line.currency }, tab),
      }));
      if (line.balance > 0) {
        balances.push(actionRow({
          label: 'Вернуть остаток', testid: 'person-rest', currency: line.currency,
          href: newHref([['draft', 'rest'], ['person', id], ['currency', line.currency]]),
        }));
      } else if (spent) {
        balances.push(actionRow({
          label: 'Отдать', testid: 'person-payback', currency: line.currency,
          href: newHref([['draft', 'payback'], ['person', id], ['currency', line.currency]]),
        }));
      }
    }

    const flows = [
      model.given.length > 0 && factRow({
        label: 'Выдано', value: amountsNode(model.given), testid: 'person-given', href: recordsHref({ wallet: id, kind: 'move' }, tab),
      }),
      model.spent.length > 0 && factRow({
        label: 'Потрачено', value: amountsNode(model.spent), testid: 'person-spent', href: recordsHref({ wallet: id, flow: 'out' }, tab),
      }),
    ];
    const actions = [
      actionRow({ label: 'Выдать', testid: 'person-give', href: newHref([['kind', 'give'], ['to', id]]) }),
      actionRow({ label: 'Сверить остаток', testid: 'wallet-reconcile', href: reconcileHref(id, tab) }),
    ];
    const top = view.scrollTop;
    body.replaceChildren(...[
      cardSection(null, balances, { testid: 'person-balances' }),
      cardSection(null, flows, { testid: 'person-flows' }),
      cardSection(null, actions, { testid: 'person-actions' }),
      model.records.length > 0 && cardSection(null, [factRow({ label: 'Записи', value: '', testid: 'person-records', href: recordsHref({ wallet: id }, tab) })]),
    ].filter(Boolean));
    view.scrollTop = top;
    return undefined;
  }

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ rows: true, today });
    if (!isCurrent() || thisLoad !== loads || gone) return;
    if (!id) notFound();
    else draw(data, today);
  }

  const reload = () => {
    if (isCurrent() && !gone) load().catch(showError);
  };
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(head, sub, body);
  load().catch(showError);
  return off;
}
