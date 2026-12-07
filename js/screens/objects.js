// «Объекты» (SPEC §6.4, stage-3 plan 2.8): «‹ месяц ›», active objects with the month's
// costs, all-time costs and «в т. ч. в долг», the row «Офис», «Завершённые (N)» folded.
// Numbers come from objects-model.js (pivot over the store's rows, invariant 9). The month
// lives in the address (?month=YYYY-MM, absent for this month), so «‹ Назад» and a tab tap
// from a card come back to it. No swipe rows: a swipe anywhere flips the tab.
import { onRecordsChanged } from '../changes.js';
import { formatMoney, monthName, monthOf, todayIso } from '../money.js';
import { replaceParams } from '../nav.js';
import { bareSom, objectsTab } from '../objects-model.js';
import { addMonths, isPeriod, periodLabel } from '../pivot.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { showError } from './dir-list.js';

const DONE_OPEN = 'kassa2:objects-done-open';
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function readDoneOpen() {
  try {
    return localStorage.getItem(DONE_OPEN) === '1';
  } catch {
    return false;
  }
}

function saveDoneOpen(open) {
  try {
    if (open) localStorage.setItem(DONE_OPEN, '1');
    else localStorage.removeItem(DONE_OPEN);
  } catch {
    // private mode: the section starts closed next time
  }
}

// A month of the address, never after this one; anything else is this month.
function monthParam(value, current) {
  return typeof value === 'string' && MONTH.test(value) && isPeriod(value) && value < current ? value : current;
}

function subText(entry) {
  if (entry.all_kgs === 0 && entry.credit_kgs === 0) return 'затрат нет';
  const parts = [`всего ${bareSom(entry.all_kgs)}`];
  if (entry.credit_kgs > 0) parts.push(`в т. ч. в долг ${bareSom(entry.credit_kgs)}`);
  return parts.join(' · ');
}

function costRow({ href, testid, id, name, entry, month }) {
  return el('li', {}, el('a', {
    class: 'row row-button chevron obj-row', href, 'data-testid': testid, 'data-id': id,
  },
  el('span', { class: 'row-main' },
    el('span', { class: 'row-title obj-row-title' }, name),
    el('span', { class: 'row-sub', 'data-testid': 'object-sub' }, subText(entry))),
  // «за декабрь 0 сом» is not shown: empty is not shown (next to «затрат нет» it said it twice).
  entry.month_kgs === 0 ? null : el('span', { class: 'obj-month-cost', 'data-testid': 'object-month' },
    el('span', { class: 'obj-month-label' }, `за ${monthName(month)}`), ' ',
    el('span', { class: 'obj-month-sum' }, formatMoney(entry.month_kgs, 'KGS')))));
}

export function renderObjects({ view, params, isCurrent }) {
  const today = todayIso();
  const current = monthOf(today);
  let month = monthParam(params.get('month'), current);
  let data = null;
  let loads = 0;

  const label = el('span', { class: 'obj-month-label-main', 'aria-live': 'polite' });
  const prev = el('button', {
    class: 'icon-button obj-month-prev', type: 'button', 'data-action': 'month-prev', 'aria-label': 'Предыдущий месяц', onClick: () => go(-1),
  }, icon('chevron', 'obj-month-icon'));
  const next = el('button', {
    class: 'icon-button obj-month-next', type: 'button', 'data-action': 'month-next', 'aria-label': 'Следующий месяц', onClick: () => go(1),
  }, icon('chevron', 'obj-month-icon'));
  const switcher = el('div', { class: 'obj-month', 'data-testid': 'objects-month' }, prev, label, next);
  const body = el('div', { class: 'obj-body' });

  function showMonth() {
    label.textContent = periodLabel(month);
    next.hidden = month >= current;
  }

  function draw() {
    if (!data) return;
    const tab = objectsTab(data, month, today);
    const href = (id) => `#/object?id=${encodeURIComponent(id)}&tab=objects`;
    const row = (entry) => costRow({ href: href(entry.id), testid: 'object-row', id: entry.id, name: entry.name, entry, month });
    const parts = [el('section', { class: 'card' }, el('ul', { class: 'rows' }, tab.active.map(row)))];
    if (tab.office) {
      parts.push(el('section', { class: 'card' }, el('ul', { class: 'rows' }, costRow({
        href: '#/object?office=1&tab=objects', testid: 'office-row', id: tab.office.category_id, name: 'Офис', entry: tab.office, month,
      }))));
    }
    if (tab.done.length > 0) {
      const details = el('details', { class: 'dir-section obj-done', 'data-testid': 'objects-done' },
        el('summary', { class: 'dir-summary' }, `Завершённые (${tab.done.length})`),
        el('ul', { class: 'rows' }, tab.done.map(row)));
      details.open = readDoneOpen();
      details.addEventListener('toggle', () => saveDoneOpen(details.open));
      parts.push(details);
    }
    const top = view.scrollTop;
    body.replaceChildren(...parts);
    view.scrollTop = top;
  }

  function go(step) {
    const target = addMonths(month, step);
    month = target > current ? current : target;
    if (month === current) params.delete('month');
    else params.set('month', month);
    replaceParams('/objects', params);
    showMonth();
    draw();
  }

  async function load() {
    const thisLoad = ++loads;
    const fresh = await getView({ rows: true });
    if (!isCurrent() || thisLoad !== loads) return;
    data = fresh;
    draw();
  }

  // A save, an undo or a delete anywhere shows here at once (stage-3 plan 2.1). The
  // store's own listener marks the ids first; the reload waits a microtask for it.
  const off = onRecordsChanged(() => queueMicrotask(() => {
    if (isCurrent()) load().catch(showError);
  }));

  showMonth();
  view.replaceChildren(el('header', { class: 'page-head' }, el('h1', {}, 'Объекты')), switcher, body);
  load().catch(showError);
  return off;
}
