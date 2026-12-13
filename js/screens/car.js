// Car card `/car?id=…&tab=…` (SPEC §6.4 «Карточка машины», «Карточка машины подробно»; stage-6
// plan §5.4): under the name its full title and status («У компании · 75 дней», «Передана ИП
// Пример-Монтаж · должны $2 000», «Закрыта», «Продана»; none without «Получили»: the quiet
// note «Нет записи «Получили»» says it); the first card —
// «Остаток» or «Долг подрядчика» with the buttons of the status right under it (the loan card
// pattern: «Передать» on the first screen at 360×740); then «Оценка», «Получили», «Объект»,
// «Где стоит», «Передано работами», «Вернули деньгами» / «Продано за», «Разница по бартеру»,
// «Расходы на машину» (non-zero only); last «Сверить остаток», «Карточка машины» (the stage-4
// window) and «Записи ›». Every number opens the records it is made of (playbook principle 9).
// State: cars.carStates through the store (invariant 3); difference and costs: cars.carMoney
// (pivot over the rows, invariant 9). The buttons open the form presets of builder C
// (/new?draft=car_…&car=…); after «Сохранить» the form closes onto this card, which redraws
// from recordsChanged with its scroll. «Где стоит» and the window change no record: they
// redraw through dir-list refreshActive. A deleted or unknown car → «Не найдено».
import {
  newHref, reconcileHref, recordsHref, rootOf, tabOf,
} from '../card-links.js';
import { carMoney } from '../cars.js';
import { onRecordsChanged } from '../changes.js';
import {
  formatDate, formatMoney, formatRate, pluralRu, todayIso,
} from '../money.js';
import { navigate } from '../nav.js';
import { objectName } from '../objects-model.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import {
  actionRow, amountsNode, cardSection, factRow, quietNote,
} from './card-parts.js';
import {
  carLocationFlow, notFoundScreen, openEntryCard, showError, trackScreen,
} from './dir-list.js';

const LEGACY_NOTE = 'Перенесена из Кассы стройки: разница по бартеру не пересчитывается';
const NO_RECEIPT = 'Нет записи «Получили»';

const daysText = (days) => (days === 0 ? 'сегодня' : `${days} ${pluralRu(days, ['день', 'дня', 'дней'])}`);

// The status line (car-status): words, and for a held car the days (red past 60).
function statusNode(state, refs) {
  const money = (value) => formatMoney(value, state.currency);
  if (state.status === 'held') {
    if (state.days_held === null || state.days_held === undefined) return 'У компании';
    const days = daysText(state.days_held);
    return ['У компании · ', state.long ? el('span', { class: 'car-long' }, days) : days];
  }
  if (state.status === 'transferred') {
    const contractor = refs.partyById.get(state.contractor_id)?.name ?? 'подрядчику';
    return `Передана ${contractor} · должны ${money(state.balance)}`;
  }
  if (state.status === 'closed') return 'Закрыта';
  if (state.status === 'sold') return 'Продана';
  // Without «Получили» the quiet note under the status says it (SPEC §6 «Карточка машины»).
  return '';
}

// The form presets of a status (builder C's addresses, plan §5.1).
function statusButtons(state, id) {
  const preset = (draft, label, testid) => actionRow({ label, testid, href: newHref([['draft', draft], ['car', id]]) });
  if (state.status === 'none') return [preset('car_in', 'Записать «Получили»', 'car-receive')];
  if (state.status === 'held') return [preset('car_give', 'Передать', 'car-give'), preset('car_sell', 'Продано', 'car-sell')];
  if (state.status === 'transferred') return [preset('car_work', 'Зачесть работы', 'car-work'), preset('car_back', 'Вернули деньгами', 'car-back')];
  return [];
}

export function renderCar({ view, params, isCurrent }) {
  const tab = tabOf(params, 'home');
  const id = params.get('id');
  const back = rootOf(tab);
  // «+» before any await: «Расход на машину» (category «Авто для бартера», the car and its
  // object set by the form, SPEC §6 «+» на этапе 6).
  if (id) setPlusAction({ label: 'Расход на машину', run: () => navigate(`/new?draft=car_cost&car=${encodeURIComponent(id)}`) });

  const head = formHead(' ', { href: back });
  const title = head.querySelector('h1');
  title.classList.add('debt-title');
  const sub = el('p', { class: 'page-sub debt-sub car-sub', hidden: true });
  const status = el('p', { class: 'page-sub debt-sub car-status', 'data-testid': 'car-status' });
  const body = el('div', { class: 'debt-body', 'data-testid': 'car-card' });
  let loads = 0;
  let gone = false;

  function notFound() {
    gone = true;
    notFoundScreen(view, 'Машина', back);
  }

  function draw(data) {
    const { refs } = data;
    const wallet = refs.walletById.get(id);
    const state = wallet?.kind === 'car' ? data.cars?.get(id) : null;
    if (!state) return notFound();
    const money = (value) => formatMoney(value, state.currency);
    const { difference_kgs: difference, costs_kgs: costs } = carMoney(data, id);
    title.textContent = state.name;
    const subText = [state.title !== state.name ? state.title : '', state.archived ? 'в архиве' : ''].filter(Boolean).join(' · ');
    sub.textContent = subText;
    sub.hidden = !subText;
    status.replaceChildren(...[statusNode(state, refs)].flat());
    status.dataset.status = state.status;
    status.hidden = state.status === 'none';

    const records = recordsHref({ wallet: id }, tab);
    const bare = state.status === 'none' && state.record_count === 0 && difference === 0 && costs === 0;
    const balance = [{ currency: state.currency, amount: state.balance }, ...state.other_balances];
    const main = [
      !bare && factRow({
        label: state.status === 'transferred' ? 'Долг подрядчика' : 'Остаток',
        value: amountsNode(balance),
        testid: 'car-balance',
        currency: state.currency,
        href: records,
        danger: state.balance < 0,
      }),
      ...statusButtons(state, id),
    ];

    const details = [];
    if (!bare) {
      const { receipt } = state;
      if (receipt) {
        const rate = state.receipt_rate ?? receipt.rate;
        const foreign = state.currency !== 'KGS' && rate;
        details.push(factRow({
          label: 'Оценка',
          value: money(state.valuation),
          sub: foreign ? `по ${formatRate(rate)} · ≈ ${formatMoney(receipt.amount_kgs ?? 0, 'KGS')}` : null,
          testid: 'car-valuation',
          href: `#/record?id=${encodeURIComponent(receipt.id)}&tab=${tab}`,
        }));
        const buyer = refs.partyById.get(receipt.party_id ?? state.buyer_id)?.name;
        details.push(factRow({
          label: 'Получили', value: formatDate(state.received_date ?? receipt.date), sub: buyer ? `от ${buyer}` : null, testid: 'car-received',
        }));
      }
      const object = state.object_id ? refs.objectById.get(state.object_id) : null;
      const place = [object ? objectName(object) : '', state.apartment ? `кв. ${state.apartment}` : ''].filter(Boolean).join(' · ');
      if (place) {
        details.push(factRow({
          label: 'Объект',
          value: el('span', { class: 'debt-text' }, place),
          testid: 'car-object',
          href: object ? `#/object?id=${encodeURIComponent(object.id)}&tab=${tab}` : null,
        }));
      }
      details.push(factRow({
        label: 'Где стоит',
        value: el('span', { class: `debt-text${state.location ? '' : ' debt-empty'}` }, state.location || 'не указано'),
        testid: 'car-location',
        onClick: () => carLocationFlow(wallet, refs.wallets.filter((row) => row.kind === 'car')).catch(showError),
      }));
      if (state.worked !== 0) {
        details.push(factRow({
          label: 'Передано работами', value: money(state.worked), testid: 'car-worked', href: recordsHref({ wallet: id, kind: 'out' }, tab),
        }));
      }
      if (state.received.length > 0) {
        details.push(factRow({
          label: state.status === 'sold' ? 'Продано за' : 'Вернули деньгами',
          value: amountsNode(state.received),
          testid: 'car-money-back',
          href: recordsHref({ wallet: id, kind: 'move' }, tab),
        }));
      }
      const diffId = refs.purposeByCode.get('barter_difference')?.id ?? null;
      // A legacy car shows its imported difference too (the registry and «Объекты» count it).
      if (difference !== 0 && diffId) {
        details.push(factRow({
          label: 'Разница по бартеру', value: formatMoney(difference, 'KGS'), testid: 'car-difference', href: recordsHref({ car: id, purpose: diffId, measure: 'cost' }, tab),
        }));
      }
      const barterId = refs.categoryByCode.out.get('car_barter')?.id ?? null;
      if (costs !== 0 && barterId) {
        details.push(factRow({
          label: 'Расходы на машину', value: formatMoney(costs, 'KGS'), testid: 'car-costs', href: recordsHref({
            car: id, category: barterId, ...(diffId ? { notPurpose: diffId } : {}), measure: 'cost',
          }, tab),
        }));
      }
    }

    const actions = bare ? [] : [
      state.status !== 'none' && actionRow({ label: 'Сверить остаток', testid: 'car-reconcile', href: reconcileHref(id, tab) }),
      actionRow({
        label: 'Карточка машины', testid: 'car-edit', onClick: () => openEntryCard('wallets', wallet, { cardLink: false }).catch(showError),
      }),
    ];

    const top = view.scrollTop;
    body.replaceChildren(...[
      state.status === 'none' && quietNote(NO_RECEIPT, 'car-no-receipt'),
      cardSection(null, main, { testid: 'car-main' }),
      state.legacy && quietNote(LEGACY_NOTE, 'car-legacy'),
      cardSection(null, details, { testid: 'car-details' }),
      cardSection(null, actions, { testid: 'car-actions' }),
      !bare && cardSection(null, [factRow({
        label: 'Записи', value: '', testid: 'car-records', href: recordsHref({ car: id }, tab),
      })]),
    ].filter(Boolean));
    view.scrollTop = top;
    return undefined;
  }

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ rows: true, cars: true, today });
    if (!isCurrent() || thisLoad !== loads || gone) return;
    if (!id) notFound();
    else draw(data);
  }

  const reload = () => {
    if (isCurrent() && !gone) load().catch(showError);
  };
  // «Где стоит» and the car window change no record: they redraw through refreshActive.
  trackScreen({ refresh: reload });
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(head, sub, status, body);
  load().catch(showError);
  return off;
}
