// «Регулярные» `/templates[?tab=]` (SPEC §6.5 «Этап 6», §7.7; stage-6 plan §5.5): the live,
// active templates by their next due date — «каждое 5-е · 60 000 сом · М-банк», «оплачено за
// декабрь» / «к оплате до 05.01» / red «просрочено с 06.12» (« (2 месяца)» when more than one
// month is unpaid: «К оплате» on Главная has a row per month); «На паузе (N)» folded; deleted
// ones are not listed (their «Отменить» is in the toast). Under the title «≈ 62 500 сом в
// месяц» (recurring.monthlyTotal) — the rows under it are what it is made of. «+» — «Новый
// регулярный» (the form in template mode, builder C). Opened from Главная as
// /templates?tab=home, so «‹ Назад» returns there with its scroll (playbook principle 10).
// The words of a template (its day, amount, draft, state) are shared with the template card
// (template.js) and the record card (record.js). Nothing is summed here (invariant 9).
import {
  rootOf, shortDate, tabOf, templateHref,
} from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { partyLabel } from '../describe.js';
import {
  formatMoney, monthName, monthOf, pluralRu, todayIso,
} from '../money.js';
import { navigate } from '../nav.js';
import { moneyTotalText, objectName } from '../objects-model.js';
import { monthlyTotal, nextDue } from '../recurring.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import { collapsedSection, showError, trackScreen } from './dir-list.js';

export const NEW_TEMPLATE_PATH = '/new?mode=template';

// «декабрь», «декабрь 2025» (another year than today's).
export function monthWord(period, today) {
  const name = monthName(period);
  return period.slice(0, 4) === String(today).slice(0, 4) ? name : `${name} ${period.slice(0, 4)}`;
}

// «Январь», «Январь 2027» — a month at the start of a sentence or a toast.
export function monthWordCapital(period, today) {
  const word = monthWord(period, today);
  return word.charAt(0).toUpperCase() + word.slice(1);
}

// «60 000 сом», «≈ 4 000 сом» (approximate), '' (no sum: an imported one without it).
export function templateAmountText(template) {
  const amount = template?.draft?.amount;
  if (!Number.isSafeInteger(amount) || amount <= 0) return '';
  const text = formatMoney(amount, template.draft.currency ?? 'KGS');
  return template.amount_fixed === false ? `≈ ${text}` : text;
}

const walletName = (refs, id) => (id ? refs.walletById.get(id)?.name ?? '' : '');
const isPerson = (wallet) => wallet?.kind === 'person' && !wallet.boss;

// «Расход», «Приход», «Перевод», «Выдать» (a move to a person).
export function draftKindWord(draft, refs) {
  if (draft?.kind === 'in') return 'Приход';
  if (draft?.kind === 'move') return isPerson(refs.walletById.get(draft.to_wallet_id)) ? 'Выдать' : 'Перевод';
  return 'Расход';
}

// «Расход · М-банк · Пример-Аренда · Офис · Аренда» (+ « · 60 000 сом» with amount): what the
// payment is, in the words of the form. The wallet of a move: «Наличные → Прораб Тестов».
export function draftSummary(draft, refs, { amount = null } = {}) {
  if (!draft) return '';
  const from = walletName(refs, draft.wallet_id);
  const to = draft.kind === 'move' ? walletName(refs, draft.to_wallet_id) : '';
  const party = draft.party_id ? refs.partyById.get(draft.party_id)?.name ?? '' : '';
  const object = draft.object_id ? objectName(refs.objectById.get(draft.object_id)) : '';
  const purpose = draft.purpose_id ? refs.purposeById.get(draft.purpose_id)?.name ?? '' : '';
  const category = draft.category_id ? refs.categoryById.get(draft.category_id)?.name ?? '' : '';
  return [
    draftKindWord(draft, refs),
    to ? `${from || '—'} → ${to}` : from,
    party ? partyLabel(party) : '',
    object,
    purpose || category,
    amount ?? '',
  ].filter(Boolean).join(' · ');
}

// «каждое 5-е · 60 000 сом · М-банк»
export function templateLine(template, refs) {
  const wallet = walletName(refs, template.draft?.wallet_id);
  return [`каждое ${template.day}-е`, templateAmountText(template), wallet].filter(Boolean).join(' · ');
}

// The state of a template on `today`: «просрочено с 06.12 (2 месяца)» (overdue: true),
// «к оплате сегодня», «к оплате до 16.12» (due within the week), «оплачено за декабрь» (this
// month paid), else «к оплате до 05.01» (the next unpaid month). view: { live, paid } of the
// store (paid = paidPeriods). → { text, overdue, next }
export function templateState(template, view, today) {
  const next = nextDue(template, view.live, today, { paid: view.paid });
  const count = next?.count ?? 0;
  const more = count > 1 ? ` (${count} ${pluralRu(count, ['месяц', 'месяца', 'месяцев'])})` : '';
  if (next?.state === 'overdue') return { text: `просрочено с ${shortDate(next.due_date, today)}${more}`, overdue: true, next };
  if (next?.state === 'today') return { text: `к оплате сегодня${more}`, overdue: false, next };
  if (next?.state === 'soon') return { text: `к оплате до ${shortDate(next.due_date, today)}${more}`, overdue: false, next };
  const paid = view.paid?.get(template.id);
  const thisMonth = monthOf(today);
  if (paid?.has(thisMonth)) return { text: `оплачено за ${monthWord(thisMonth, today)}`, overdue: false, next };
  if (next) return { text: `к оплате до ${shortDate(next.due_date, today)}`, overdue: false, next };
  const last = paid ? [...paid.keys()].sort().at(-1) : null;
  return { text: last ? `оплачено за ${monthWord(last, today)}` : 'нет месяцев к оплате', overdue: false, next };
}

const byTitle = (a, b) => String(a.title ?? '').localeCompare(String(b.title ?? ''), 'ru') || String(a.id).localeCompare(String(b.id));

function templateRow(item, refs, tab, { paused = false } = {}) {
  const { template, state } = item;
  return el('li', {}, el('a', {
    class: 'row row-button chevron tpl-row', href: templateHref(template.id, tab), 'data-testid': 'template-row', 'data-id': template.id,
  }, el('span', { class: 'row-main' },
    el('span', { class: 'row-title' }, template.title || 'Регулярный'),
    el('span', { class: 'row-sub' }, templateLine(template, refs)),
    el('span', {
      class: `row-sub tpl-state${!paused && state.overdue ? ' tpl-overdue' : ''}`, 'data-testid': 'template-state',
    }, paused ? 'на паузе' : state.text))));
}

export function renderTemplates({ view, params, isCurrent }) {
  const tab = tabOf(params, 'more');
  const back = tab === 'more' ? '#/more' : rootOf(tab);
  const sub = el('p', { class: 'page-sub debt-sub', 'data-testid': 'templates-monthly', hidden: true });
  const body = el('div', { class: 'debt-body', 'data-testid': 'templates-list' });
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ due: true, today });
    if (!isCurrent() || thisLoad !== loads) return;
    const { refs } = data;
    const live = refs.templates ?? [];
    const items = live.map((template) => ({ template, state: templateState(template, data, today) }));
    const active = items.filter((item) => item.template.active !== false)
      .sort((a, b) => String(a.state.next?.due_date ?? '9999').localeCompare(String(b.state.next?.due_date ?? '9999')) || byTitle(a.template, b.template));
    const paused = items.filter((item) => item.template.active === false).sort((a, b) => byTitle(a.template, b.template));
    const total = monthlyTotal(live, { rates: refs.rates, today, walletById: refs.walletById });
    sub.textContent = total.count > 0 ? `${moneyTotalText({ total_kgs: total.kgs, missing: total.missing, approx: total.approx })} в месяц` : '';
    sub.hidden = !sub.textContent;
    const top = view.scrollTop;
    body.replaceChildren(...[
      active.length > 0 && el('section', { class: 'card', 'data-testid': 'templates-active' },
        el('ul', { class: 'rows' }, active.map((item) => templateRow(item, refs, tab)))),
      collapsedSection({
        testid: 'templates-paused', label: 'На паузе', items: paused.map((item) => templateRow(item, refs, tab, { paused: true })), storeKey: 'templates-paused',
      }),
      live.length === 0 && el('p', { class: 'stub-note dir-empty', 'data-testid': 'templates-empty' },
        'Регулярных платежей нет. Откройте запись и нажмите «Повторять каждый месяц»'),
    ].filter(Boolean));
    view.scrollTop = top;
  }

  const reload = () => {
    if (isCurrent()) load().catch(showError);
  };
  setPlusAction({ label: 'Новый регулярный', run: () => navigate(NEW_TEMPLATE_PATH) });
  trackScreen({ refresh: reload });
  // Template writes announce recordsChanged([]) (plan §3.3): the list redraws on any change.
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(formHead('Регулярные', { href: back }), sub, body);
  load().catch(showError);
  return off;
}
