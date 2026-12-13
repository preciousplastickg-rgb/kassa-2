// Template card `/template?id=…&tab=…` (SPEC §6.5 «Этап 6» «Карточка регулярного», §7.7;
// stage-6 plan §5.5). Under the title its state («просрочено с 06.12», «к оплате до 05.01», «на
// паузе»). Facts, each edited on its own: «Название», «Число» (the app's keypad, 1–31),
// «Сумма» and «Сумма точная | Сумма примерная», «Запись» (what the payment is) with «Изменить
// запись» (the form in template mode, builder C), «Как в последней оплате» (only when the last
// payment differs), «С месяца», «По месяц». Then the months, newest first
// (recurring.templateMonths): the month after today's is always there (skip or pay ahead),
// «к оплате до 05.01 · Оплатить», «оплачено, № 123» (opens the record), «пропущен: в отпуске ·
// Вернуть» (a tap — the reason), «пропущен · добавить причину ›»; an unpaid month's left swipe
// opens «Пропустить», which skips on its tap (lead Q14); paid and skipped months have no swipe,
// and a right swipe over the list goes back (js/ui/swipe.js); months older than the 12 newest
// are folded under «Раньше (N)». Last «Пауза» / «Возобновить» and «Удалить». Every write goes
// through ledger.js and has its «Отменить» (undoTemplate). «+» — «Оплатить за январь 2027» (the
// oldest unpaid month), else «Новый регулярный». A deleted or unknown template → «Не найдено».
import {
  newHref, shortDate, tabOf,
} from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { monthLabel, monthTitle } from '../describe.js';
import {
  deleteTemplate, sameTemplateDraft, skipPeriod, setSkipReason, templateDraftOf, undoTemplate, unskipPeriod, updateTemplate,
} from '../ledger.js';
import {
  amountToTyping, currencyInfo, parseAmount, todayIso,
} from '../money.js';
import { goBack, navigate } from '../nav.js';
import { templateMonths } from '../recurring.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openNumberSheet } from '../ui/number-sheet.js';
import { openPicker } from '../ui/picker.js';
import { setPlusAction } from '../ui/plus.js';
import { attachSwipeRow } from '../ui/swipe-row.js';
import { toast } from '../ui/toast.js';
import { addMonths } from '../ui/template-sheet.js';
import { actionRow, cardSection, factRow } from './card-parts.js';
import {
  notFoundScreen, refreshActive, showError, trackScreen,
} from './dir-list.js';
import {
  NEW_TEMPLATE_PATH, draftSummary, monthWordCapital, templateAmountText, templateState,
} from './templates.js';

const SHOWN_MONTHS = 12; // older months fold under «Раньше (N)» (plan §5.5)
const DAY_NOTE = 'Если в месяце меньше дней — последний день';
const REASON_MAX = 80;
const TITLE_MAX = 60;
const UNPAID = new Set(['overdue', 'today', 'soon', 'later']);

// A fact's words in the regular weight (amounts are bold).
const text = (value) => el('span', { class: 'debt-text' }, value);

const payPath = (id, period) => newHref([['draft', 'template'], ['template', id], ['period', period]]).slice(1);

// Months for «С месяца» / «По месяц», grouped by year (the picker of template-sheet.js).
function monthItems(from, to) {
  const items = [];
  for (let month = from; month <= to; month = addMonths(month, 1)) items.push({ id: month, label: monthTitle(month), group: month.slice(0, 4) });
  return items;
}

// The payment of the newest month (then the latest entered): «Как в последней оплате».
function lastPayment(view, templateId) {
  const months = view.paid?.get(templateId);
  if (!months?.size) return null;
  let last = null;
  for (const [period, record] of months) {
    if (!last || period > last.period || (period === last.period && (record.number ?? 0) > (last.record.number ?? 0))) last = { period, record };
  }
  return last.record;
}

export function renderTemplate({ view, params, isCurrent }) {
  const tab = tabOf(params, 'more');
  const id = params.get('id');
  const back = `#/templates?tab=${tab}`;
  let model = null; // { template, months }
  let leaving = false;
  let gone = false;
  let loads = 0;
  let busy = false;

  // «+» before any await; the month is decided at the tap from what is shown.
  const oldestUnpaid = () => model?.months.filter((month) => UNPAID.has(month.state)).at(-1) ?? null;
  const plus = () => {
    const month = oldestUnpaid();
    setPlusAction({
      label: month ? `Оплатить за ${monthLabel(month.period)}` : 'Новый регулярный',
      run: () => {
        const next = oldestUnpaid();
        navigate(next ? payPath(id, next.period) : NEW_TEMPLATE_PATH);
      },
    });
  };
  if (id) plus();

  const head = formHead(' ', { href: back });
  const title = head.querySelector('h1');
  title.classList.add('debt-title');
  const stateLine = el('p', { class: 'page-sub debt-sub tpl-head-state', 'data-testid': 'template-head-state' });
  const body = el('div', { class: 'debt-body', 'data-testid': 'template-card' });

  function notFound() {
    gone = true;
    notFoundScreen(view, 'Регулярный', back);
  }

  // One write of the card with its toast; «Отменить» puts the row back (undoTemplate).
  async function change(run, words) {
    if (busy) return;
    busy = true;
    let result;
    try {
      result = await run();
    } catch (error) {
      showError(error);
      return;
    } finally {
      busy = false;
    }
    if (!result?.before) return;
    const { before, template: after } = result;
    toast(words, { actionLabel: 'Отменить', onAction: () => undoTemplate(before, { after }).catch(showError) });
  }

  async function editTitle(template) {
    const value = await openNameSheet({
      title: 'Название', value: template.title ?? '', placeholder: 'Название', maxLength: TITLE_MAX,
    });
    if (value === undefined || value === template.title) return;
    await change(() => updateTemplate(id, { title: value }), 'Сохранено');
  }

  async function editDay(template) {
    const typed = await openNumberSheet({
      title: 'Число месяца', value: String(template.day ?? ''), decimals: 0, maxWhole: 2, note: DAY_NOTE,
    });
    if (typed === undefined) return;
    const day = Number(String(typed).replace(/\D/g, ''));
    if (!Number.isSafeInteger(day) || day < 1 || day > 31) {
      toast('Число месяца — от 1 до 31');
      return;
    }
    if (day === template.day) return;
    await change(() => updateTemplate(id, { day }), 'Сохранено');
  }

  // The amount of the draft (the app's keypad). fixed: what «Сумма точная | примерная» will
  // be — a switch to «точная» without a sum asks for it first. → the amount, or undefined.
  async function askAmount(template, fixed) {
    const currency = template.draft?.currency ?? 'KGS';
    const info = currencyInfo(currency);
    const affix = info?.symbolBefore ? { prefix: info.symbol } : { suffix: info?.symbol ?? currency };
    const amount = template.draft?.amount;
    const typed = await openNumberSheet({
      title: 'Сумма', value: Number.isSafeInteger(amount) && amount > 0 ? amountToTyping(amount) : '', decimals: 2, allowZero: !fixed, ...affix,
    });
    if (typed === undefined) return undefined;
    const value = parseAmount(typed);
    return value === null ? undefined : value;
  }

  async function editAmount(template) {
    const fixed = template.amount_fixed !== false;
    const amount = await askAmount(template, fixed);
    if (amount === undefined || amount === template.draft?.amount) return;
    await change(() => updateTemplate(id, { draft: { ...template.draft, amount: fixed || amount > 0 ? amount : null } }), 'Сохранено');
  }

  async function setFixed(template, fixed) {
    if ((template.amount_fixed !== false) === fixed) return;
    const amount = template.draft?.amount;
    if (fixed && !(Number.isSafeInteger(amount) && amount > 0)) {
      const typed = await askAmount(template, true);
      if (!typed) return;
      await change(() => updateTemplate(id, { amount_fixed: true, draft: { ...template.draft, amount: typed } }), 'Сумма точная');
      return;
    }
    await change(() => updateTemplate(id, { amount_fixed: fixed }), fixed ? 'Сумма точная' : 'Сумма примерная');
  }

  async function editMonth(template, which, today) {
    const thisMonth = today.slice(0, 7);
    const start = template.start_month ?? thisMonth;
    const items = which === 'start'
      ? monthItems(addMonths(start < thisMonth ? start : thisMonth, -24), addMonths(thisMonth, 24)).reverse()
      : [{ id: 'none', label: 'Без конца' }, ...monthItems(start, addMonths(start > thisMonth ? start : thisMonth, 36))];
    const picked = await openPicker({
      title: which === 'start' ? 'С месяца' : 'По месяц',
      items,
      selectedId: which === 'start' ? start : template.end_month ?? 'none',
      autofocus: false,
    });
    if (typeof picked !== 'string') return;
    if (which === 'start') {
      if (picked === start) return;
      await change(() => updateTemplate(id, { start_month: picked }), 'Сохранено');
    } else {
      const end = picked === 'none' ? null : picked;
      if (end === (template.end_month ?? null)) return;
      await change(() => updateTemplate(id, { end_month: end }), 'Сохранено');
    }
  }

  async function likeLast(record) {
    await change(() => updateTemplate(id, { draft: templateDraftOf(record) }), `Обновлено по оплате № ${record.number}`);
  }

  async function remove() {
    if (busy) return;
    busy = true;
    let result;
    try {
      result = await deleteTemplate(id);
    } catch (error) {
      showError(error);
      return;
    } finally {
      busy = false;
    }
    leaving = true;
    goBack(back.slice(1));
    if (!result.before) return;
    const { before, template: after } = result;
    toast('Удалено', {
      actionLabel: 'Отменить',
      onAction: () => undoTemplate(before, { after }).then(() => refreshActive()).catch(showError),
    });
  }

  // A month's skip (its swipe action): no reason asked, «Отменить» in the toast.
  async function skip(period, today) {
    let result;
    try {
      result = await skipPeriod(id, period);
    } catch (error) {
      showError(error);
      return false;
    }
    if (result.before) {
      const { before, template: after } = result;
      toast(`${monthWordCapital(period, today)} пропущен`, {
        actionLabel: 'Отменить', onAction: () => undoTemplate(before, { after }).catch(showError),
      });
    }
    return true;
  }

  async function unskip(period, today) {
    await change(() => unskipPeriod(id, period), `${monthWordCapital(period, today)} снова к оплате`);
  }

  async function editReason(month) {
    const reason = await openNameSheet({
      title: 'Причина', value: month.reason ?? '', placeholder: 'Причина', maxLength: REASON_MAX, allowEmpty: true,
    });
    if (reason === undefined || reason === (month.reason ?? '')) return;
    await change(() => setSkipReason(id, month.period, reason), 'Причина сохранена');
  }

  // One month: the front (tm-row) holds the month and its state, and at the right «Оплатить»
  // (unpaid) or «Вернуть» (skipped); an unpaid one swipes left to «Пропустить».
  function monthRow(month, today) {
    const unpaid = UNPAID.has(month.state);
    const label = monthTitle(month.period);
    let main;
    let action = null;
    if (month.state === 'paid') {
      main = el('a', {
        class: 'tm-main chevron-link', href: `#/record?id=${encodeURIComponent(month.record_id)}&tab=${tab}`,
      }, el('span', { class: 'tm-text' },
        el('span', { class: 'tm-title' }, label),
        el('span', { class: 'tm-sub' }, `оплачено${month.number ? `, № ${month.number}` : ''}`)));
    } else if (month.state === 'skipped') {
      const sub = month.reason ? `пропущен: ${month.reason}` : 'пропущен · добавить причину ›';
      main = el('button', {
        class: 'tm-main', type: 'button', 'data-action': 'month-reason', onClick: () => editReason(month).catch(showError),
      }, el('span', { class: 'tm-title' }, label), el('span', { class: `tm-sub${month.reason ? '' : ' tm-hint'}` }, sub));
      action = el('button', {
        class: 'mini-button tm-action', type: 'button', 'data-action': 'month-unskip', onClick: () => unskip(month.period, today).catch(showError),
      }, 'Вернуть');
    } else {
      const when = month.state === 'overdue' ? `просрочено с ${shortDate(month.due_date, today)}`
        : month.state === 'today' ? 'к оплате сегодня'
          : month.state === 'soon' ? `к оплате до ${shortDate(month.due_date, today)}` : `до ${shortDate(month.due_date, today)}`;
      main = el('a', { class: 'tm-main', href: `#${payPath(id, month.period)}` },
        el('span', { class: 'tm-title' }, label),
        el('span', { class: `tm-sub${month.state === 'overdue' ? ' tm-overdue' : ''}` }, when));
      action = el('a', { class: 'mini-button tm-action', href: `#${payPath(id, month.period)}`, 'data-action': 'month-pay' }, 'Оплатить');
    }
    const front = el('div', {
      class: 'tm-row', 'data-testid': 'template-month', 'data-period': month.period, 'data-state': month.state,
    }, main, action);
    const row = el('div', { class: 'tm-item' }, front);
    if (unpaid) {
      attachSwipeRow(row, {
        left: {
          label: 'Пропустить', action: 'month-skip', tone: 'warn', run: () => skip(month.period, today),
        },
        full: false,
      });
    }
    return row;
  }

  function draw(data, today) {
    const { refs } = data;
    const template = refs.templateById?.get(id);
    if (!template || template.deleted_at) return notFound();
    const months = templateMonths(template, data.live, today, { paid: data.paid });
    model = { template, months };
    plus();
    title.textContent = template.title || 'Регулярный';
    const paused = template.active === false;
    const state = templateState(template, data, today);
    stateLine.textContent = paused ? 'на паузе' : state.text;
    stateLine.classList.toggle('tpl-overdue', !paused && state.overdue);

    const fixed = template.amount_fixed !== false;
    const amount = templateAmountText(template);
    const last = lastPayment(data, id);
    const differs = last && !sameTemplateDraft(templateDraftOf(last), template.draft);
    const facts = [
      factRow({
        label: 'Название', value: text(template.title ?? ''), testid: 'tpl-title', onClick: () => editTitle(template).catch(showError),
      }),
      factRow({
        label: 'Число', value: text(`${template.day}-е`), sub: template.day >= 29 ? DAY_NOTE.toLowerCase() : null, testid: 'tpl-day', onClick: () => editDay(template).catch(showError),
      }),
      factRow({
        label: 'Сумма',
        value: amount || el('span', { class: 'debt-empty' }, 'не указана'),
        sub: fixed ? null : 'уточняется при оплате',
        testid: 'tpl-amount',
        onClick: () => editAmount(template).catch(showError),
      }),
      el('li', { class: 'tpl-fixed-item' }, el('div', {
        class: 'segments tpl-fixed', role: 'radiogroup', 'aria-label': 'Сумма', 'data-no-swipe': true,
      }, [[true, 'Точная', 'tpl-fixed'], [false, 'Примерная', 'tpl-approx']].map(([value, label, testid]) => el('button', {
        class: `segment${fixed === value ? ' selected' : ''}`,
        type: 'button',
        role: 'radio',
        'aria-checked': String(fixed === value),
        'data-testid': testid,
        onClick: () => setFixed(template, value).catch(showError),
      }, label)))),
      factRow({
        label: 'Запись', value: text(draftSummary(template.draft, refs) || '—'), testid: 'tpl-draft',
      }),
      actionRow({ label: 'Изменить запись', testid: 'template-edit-draft', href: `#/new?mode=template&template=${encodeURIComponent(id)}` }),
      differs && actionRow({
        label: `Как в последней оплате (№ ${last.number})`, testid: 'template-like-last', onClick: () => likeLast(last).catch(showError),
      }),
      factRow({
        label: 'С месяца', value: text(monthTitle(template.start_month) || '—'), testid: 'tpl-start', onClick: () => editMonth(template, 'start', today).catch(showError),
      }),
      factRow({
        label: 'По месяц', value: text(template.end_month ? monthTitle(template.end_month) : 'Без конца'), testid: 'tpl-end', onClick: () => editMonth(template, 'end', today).catch(showError),
      }),
    ];

    const recent = months.slice(0, SHOWN_MONTHS).map((month) => monthRow(month, today));
    const older = months.slice(SHOWN_MONTHS).map((month) => monthRow(month, today));
    const earlier = older.length > 0 ? el('details', { class: 'dir-section tm-earlier', 'data-testid': 'template-earlier' },
      el('summary', { class: 'dir-summary' }, `Раньше (${older.length})`),
      el('div', { class: 'tm-list' }, older)) : null;
    const monthsCard = months.length > 0 ? el('section', { class: 'card tm-card', 'data-testid': 'template-months' },
      el('div', { class: 'card-head' }, el('h2', {}, 'Месяцы')),
      el('div', { class: 'tm-list' }, recent)) : null;

    const actions = [
      actionRow({
        label: paused ? 'Возобновить' : 'Пауза',
        testid: 'template-pause',
        onClick: () => change(() => updateTemplate(id, { active: paused }), paused ? 'Возобновлено' : 'На паузе').catch(showError),
      }),
      actionRow({
        label: 'Удалить', testid: 'template-delete', danger: true, onClick: () => remove().catch(showError),
      }),
    ];

    const top = view.scrollTop;
    // An «Раньше» left open stays open after a redraw.
    const wasOpen = body.querySelector('.tm-earlier')?.open ?? false;
    if (earlier) earlier.open = wasOpen;
    body.replaceChildren(...[
      cardSection(null, facts, { testid: 'template-facts' }),
      monthsCard,
      earlier,
      cardSection(null, actions, { testid: 'template-actions' }),
    ].filter(Boolean));
    view.scrollTop = top;
    return undefined;
  }

  async function load() {
    const thisLoad = ++loads;
    const today = todayIso();
    const data = await getView({ due: true, today });
    if (!isCurrent() || thisLoad !== loads || gone || leaving) return;
    if (!id) notFound();
    else draw(data, today);
  }

  const reload = () => {
    if (isCurrent() && !gone && !leaving) load().catch(showError);
  };
  trackScreen({ refresh: reload });
  // Template writes announce recordsChanged([]); a payment saved in the form too.
  const off = onRecordsChanged(() => queueMicrotask(reload));
  view.replaceChildren(head, stateLine, body);
  load().catch(showError);
  return off;
}
