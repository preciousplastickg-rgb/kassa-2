// Wallet card `/wallet?id=…&tab=…` (money wallets and «Шеф»; SPEC §6.4 «Карточки этапа 5»,
// stage-5 plan §5.4): the balance per currency (each opens the wallet's records in that
// currency), ≈ сом; «Шеф» in its words — «Должны шефу» with «Вернуть» right under it, «Шеф
// должен»; «Сверить остаток», «Перевести», «Записи ›». A wallet with all zeros keeps «0 сом».
// A person (not «Шеф») or a car on this address → «Не найдено» (cards.js links never send
// them here). Balances: overview.walletCard (debts.balances, invariant 3).
import { newHref, reconcileHref, recordsHref, rootOf, tabOf } from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { currencyInfo, formatMoney, formatRate, latestRate, todayIso } from '../money.js';
import { navigate } from '../nav.js';
import { walletCard } from '../overview.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openSheet } from '../ui/sheet.js';
import { setPlusAction } from '../ui/plus.js';
import { actionRow, cardSection, factRow } from './card-parts.js';
import { notFoundScreen, showError } from './dir-list.js';

const currencyName = (code) => {
  const info = currencyInfo(code);
  return info ? `${info.name.charAt(0).toUpperCase()}${info.name.slice(1)}` : code;
};

export function renderWallet({ view, params, isCurrent }) {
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
    notFoundScreen(view, 'Кошелёк', back);
  }

  function openTotal(data, model, today, totalText) {
    const lineText = (line) => {
      const amount = formatMoney(line.balance, line.currency);
      if (line.currency === 'KGS') return amount;
      const rate = latestRate(data.refs.rates, line.currency, today)?.rate ?? null;
      return rate === null || line.kgs === null ? `${amount} — нет курса` : `${amount} × ${formatRate(rate)} = ${formatMoney(line.kgs, 'KGS')}`;
    };
    const rows = model.amounts.filter((line) => line.balance !== 0).map((line) => el('li', {}, el('a', {
      class: 'row row-button chevron home-breakdown-row', href: recordsHref({ wallet: id, currency: line.zero ? null : line.currency }, tab), 'data-currency': line.currency,
    }, el('span', { class: 'row-title' }, lineText(line)))));
    const body = el('div', { class: 'edit-sheet home-breakdown', 'data-testid': 'wallet-breakdown' },
      el('section', { class: 'card' }, el('ul', { class: 'rows' }, rows)),
      el('p', { class: 'home-breakdown-total' }, el('span', {}, 'Итого'), el('span', { class: 'home-breakdown-sum' }, `≈\u00a0${totalText}`)));
    openSheet({ title: 'Из чего сложилось', body });
  }

  function draw(data, today) {
    const wallet = data.refs.walletById.get(id);
    if (!wallet || wallet.kind === 'car' || (wallet.kind === 'person' && !wallet.boss)) return notFound();
    const model = walletCard(data, id, { today });
    if (!model) return notFound();
    title.textContent = wallet.name;
    sub.textContent = wallet.archived ? 'в архиве' : '';
    sub.hidden = !wallet.archived;
    setPlusAction({ label: `Расход с кошелька «${wallet.name}»`, run: expense });

    const boss = Boolean(wallet.boss);
    const several = model.amounts.length > 1;
    const balances = [];
    for (const line of model.amounts) {
      const href = recordsHref({ wallet: id, currency: line.zero ? null : line.currency }, tab);
      const approx = line.currency !== 'KGS' && line.kgs !== null && line.balance !== 0 ? `≈\u00a0${formatMoney(Math.abs(line.kgs), 'KGS')}` : null;
      if (boss) {
        const owe = line.balance < 0;
        balances.push(factRow({
          label: owe ? 'Должны шефу' : line.balance > 0 ? 'Шеф должен' : 'Остаток',
          value: formatMoney(Math.abs(line.balance), line.currency),
          testid: 'wallet-balance', currency: line.currency, href, sub: approx, danger: false,
        }));
        if (owe) {
          balances.push(actionRow({
            label: 'Вернуть', testid: 'wallet-boss-return', currency: line.currency, href: newHref([['draft', 'boss'], ['currency', line.currency]]),
          }));
        }
      } else {
        balances.push(factRow({
          label: several ? currencyName(line.currency) : 'Остаток',
          value: formatMoney(line.balance, line.currency),
          testid: 'wallet-balance', currency: line.currency, href, sub: approx, danger: line.balance < 0,
        }));
      }
    }
    // ≈ сом of several currencies (the money wallets; «Шеф» has no total: owed and owing
    // are not netted). It opens «Из чего сложилось»: currency × rate = сом, each line its records.
    const totalText = `${formatMoney(model.kgs, 'KGS')}${model.missing.length ? ` + ${model.missing.map((code) => currencyInfo(code)?.symbol ?? code).join(', ')} без курса` : ''}`;
    const total = !boss && model.amounts.some((line) => line.currency !== 'KGS' && line.balance !== 0)
      ? factRow({
        label: 'Всего ≈',
        value: totalText,
        testid: 'wallet-total',
        onClick: () => openTotal(data, model, today, totalText),
      })
      : null;

    const actions = [
      actionRow({ label: 'Сверить остаток', testid: 'wallet-reconcile', href: reconcileHref(id, tab) }),
      !boss && actionRow({ label: 'Перевести', testid: 'wallet-move', href: newHref([['kind', 'move'], ['from', id]]) }),
    ];
    const top = view.scrollTop;
    body.replaceChildren(...[
      cardSection(null, [...balances, total], { testid: 'wallet-balances' }),
      cardSection(null, actions, { testid: 'wallet-actions' }),
      model.records.length > 0 && cardSection(null, [factRow({ label: 'Записи', value: '', testid: 'wallet-records', href: recordsHref({ wallet: id }, tab) })]),
    ].filter(Boolean));
    view.scrollTop = top;
    return undefined;
  }

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ today });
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
