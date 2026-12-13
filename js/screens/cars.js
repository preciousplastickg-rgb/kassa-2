// «Машины»: the registry of cars on today (SPEC §6.5 «Этап 6», stage-6 plan §5.7, decision D9),
// shared by «Отчёты → Машины» (reports.js, view=cars) and «Ещё → Машины» `/cars`. Totals on top —
// «У компании ≈ N сом» (receipt rate), «Подрядчики должны ≈ N сом» (last rate), «Разница по бартеру
// N сом» (all time) — each tapped: the first two unfold their section and bring it into sight, the
// difference opens its records; a zero total is not shown. Sections «У компании (N)», «Переданы (N)»
// (open), «Закрыты и проданы (N)», «Без «Получили» (N)» (folded); open or folded is remembered in
// this browser; an empty section is not shown. A row: name, status, object and flat, buyer and
// date, valuation with the receipt rate, contractor and debt or what came back, difference and
// costs; a tap opens the car card. Numbers come from report-views.carsView (A): statuses and
// balances from cars.carStates, difference and costs from pivot (invariants 3, 9) — nothing is
// summed here. Names are wrapped, amounts never cut (a long one gets a smaller font).
import { carHref, recordsHref, shortDate } from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { CAR_STATUS_LABELS } from '../cars.js';
import { partyLabel } from '../describe.js';
import { currencyInfo, formatMoney, formatRate, pluralRu, todayIso } from '../money.js';
import { navigate } from '../nav.js';
import { carsView } from '../report-views.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import { showError } from './dir-list.js';

const NBSP = ' ';
// An amount longer than this many characters gets a smaller font (playbook ux: never cut).
const LONG_AMOUNT = 13;

export const CAR_SECTIONS = Object.freeze({
  held: 'У компании',
  transferred: 'Переданы',
  done: 'Закрыты и проданы',
  none: 'Без «Получили»',
});
// Open on the first visit; afterwards the user's choice (localStorage).
const OPEN_BY_DEFAULT = new Set(['held', 'transferred']);

// «+» of the registry (SPEC §6 «+» на этапе 6): «Получили машину» — the form's car_in mode
// (C) with the «Машина» field empty.
export const CAR_IN_PATH = '/new?draft=car_in';
export function setCarInPlus() {
  setPlusAction({ label: 'Получили машину', run: () => navigate(CAR_IN_PATH) });
}

function readOpen(key) {
  try {
    const saved = localStorage.getItem(`kassa2:cars-open:${key}`);
    return saved === null ? OPEN_BY_DEFAULT.has(key) : saved === '1';
  } catch {
    return OPEN_BY_DEFAULT.has(key);
  }
}

function saveOpen(key, open) {
  try {
    localStorage.setItem(`kassa2:cars-open:${key}`, open ? '1' : '0');
  } catch {
    // private mode: the section just starts as by default next time
  }
}

// A car is listed when carsView lists it (an archived car only with a balance or records).
export function hasRegistryCars(cars) {
  for (const state of cars?.values?.() ?? []) {
    if (!(state.archived && state.balance === 0 && state.record_count === 0)) return true;
  }
  return false;
}

const join = (parts) => parts.filter(Boolean).join(' · ');
const amountsText = (list) => list.map(({ currency, amount }) => formatMoney(amount, currency)).join(' + ');

// «У компании · 75 дней» (the days red after 60, words too), «Передана», «Закрыта», «Продана»,
// «Без «Получили»»; « · в архиве» for an archived car.
// → [{ text, danger }]
export function carStatusParts(row) {
  const parts = [{ text: CAR_STATUS_LABELS[row.status] ?? row.status, danger: false }];
  if (row.status === 'held' && row.days_held !== null && row.days_held !== undefined) {
    const days = row.days_held === 0 ? 'сегодня' : `${row.days_held}${NBSP}${pluralRu(row.days_held, ['день', 'дня', 'дней'])}`;
    parts.push({ text: days, danger: Boolean(row.long) });
  }
  if (row.archived) parts.push({ text: 'в архиве', danger: false });
  return parts;
}

// «Север · кв. 12 · от Пример-Покупатель 10.12.2026» — each part only when it has a value.
export function carPlaceText(row, refs) {
  const object = row.object_id ? refs.objectById.get(row.object_id)?.name ?? null : null;
  const buyer = row.buyer_id ? refs.partyById.get(row.buyer_id)?.name ?? null : null;
  const date = row.received_date ? shortDate(row.received_date, '') : null;
  let from = null;
  // The date stays with the last word of the name: never alone on a line.
  if (buyer) from = `от ${partyLabel(buyer)}${date ? `${NBSP}${date}` : ''}`;
  else if (date) from = `получили ${date}`;
  return join([object, row.apartment ? `кв.${NBSP}${row.apartment}` : null, from]);
}

// «ИП Пример-Монтаж · должны $2 000», «вернули деньгами $2 000» / «продано за 850 000 сом»,
// «разница 25 000 сом», «расходы 3 000 сом» — each only when it has a value.
export function carMoneyText(row, refs) {
  const contractor = row.contractor_id ? refs.partyById.get(row.contractor_id)?.name ?? null : null;
  const parts = [];
  if (contractor && row.status === 'transferred' && row.balance > 0) {
    parts.push(`${partyLabel(contractor)} · должны ${formatMoney(row.balance, row.currency)}`);
  } else if (contractor && row.status !== 'held') {
    parts.push(partyLabel(contractor));
  }
  if (row.received?.length) parts.push(`${row.status === 'sold' ? 'продано за' : 'вернули деньгами'} ${amountsText(row.received)}`);
  if (row.difference_kgs) parts.push(`разница ${formatMoney(row.difference_kgs, 'KGS')}`);
  if (row.costs_kgs) parts.push(`расходы ${formatMoney(row.costs_kgs, 'KGS')}`);
  return join(parts);
}

// The amount at the right: the valuation (the receipt), else the balance when there is one.
export function carAmountText(row) {
  if (row.receipt) return formatMoney(row.valuation, row.currency);
  return row.balance ? formatMoney(row.balance, row.currency) : '';
}

// «по 87,50» under the valuation: the receipt rate of a car in another currency.
export function carRateText(row) {
  if (!row.receipt || row.currency === 'KGS' || !row.receipt_rate) return '';
  return `по ${formatRate(row.receipt_rate)}`;
}

function registryRow(row, refs, tab) {
  const amount = carAmountText(row);
  const rate = carRateText(row);
  const status = carStatusParts(row);
  const place = carPlaceText(row, refs);
  const money = carMoneyText(row, refs);
  const statusNode = el('span', { class: 'row-sub cr-status', 'data-testid': 'cars-registry-status' },
    ...status.flatMap((part, index) => [
      index ? ' · ' : null,
      part.danger ? el('span', { class: 'cr-long' }, part.text) : part.text,
    ]).filter((part) => part !== null));
  return el('li', {}, el('a', {
    class: 'row row-button chevron cr-row', href: carHref(row.car_id, tab), 'data-testid': 'cars-registry-row', 'data-id': row.car_id,
    'data-status': row.status,
  }, el('span', { class: 'row-main cr-main' },
    el('span', { class: 'cr-top' },
      el('span', { class: 'row-title cr-name' }, row.name || row.title || '—'),
      amount ? el('span', { class: `cr-amount${amount.length > LONG_AMOUNT ? ' cr-amount-long' : ''}`, 'data-testid': 'cars-registry-amount' }, amount) : null),
    // The status and, at the right under the valuation, its receipt rate.
    el('span', { class: 'cr-line' }, statusNode, rate ? el('span', { class: 'row-sub cr-rate' }, rate) : null),
    place ? el('span', { class: 'row-sub cr-place' }, place) : null,
    money ? el('span', { class: 'row-sub cr-money', 'data-testid': 'cars-registry-money' }, money) : null)));
}

function totalText(prefix, kgs, missing) {
  const symbols = (missing ?? []).map((code) => currencyInfo(code)?.symbol ?? code);
  return `${prefix} ≈${NBSP}${formatMoney(kgs, 'KGS')}${symbols.length ? ` + ${symbols.join(', ')} без курса` : ''}`;
}

// The registry into `container` (replaced). view: getView({ rows: true, cars: true, today });
// tab: the bottom tab of the stack (rows open carHref(id, tab), the difference its records);
// model: carsView(view, { today }) when the caller has it already (reports.js caches it).
// → the carsView model drawn
export function renderCarsRegistry(container, view, { tab = 'reports', today = todayIso(), model = null } = {}) {
  const refs = view.refs;
  const cv = model ?? carsView(view, { today });
  const sections = cv.sections.filter((section) => section.rows.length > 0);
  if (!sections.length) {
    container.replaceChildren(el('div', { class: 'cars-registry', 'data-testid': 'cars-registry' },
      el('p', { class: 'stub-note cr-empty', 'data-testid': 'cars-empty' }, 'Машин нет — «+» запишет «Получили машину»')));
    return cv;
  }

  const nodes = new Map(); // section key → <details>
  for (const section of sections) {
    const details = el('details', { class: 'dir-section cr-section', 'data-testid': 'cars-section', 'data-section': section.key },
      el('summary', { class: 'cr-summary' }, `${CAR_SECTIONS[section.key]} (${section.rows.length})`),
      el('ul', { class: 'rows' }, section.rows.map((row) => registryRow(row, refs, tab))));
    details.open = readOpen(section.key);
    details.addEventListener('toggle', () => saveOpen(section.key, details.open));
    nodes.set(section.key, details);
  }

  // A total opens what it is made of: its section unfolded and in sight.
  const unfold = (key) => () => {
    const details = nodes.get(key);
    if (!details) return;
    details.open = true;
    details.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const totalButton = (text, key, testid) => (nodes.has(key)
    ? el('button', { class: 'rp-total-part rp-total-link cr-total', type: 'button', 'data-testid': testid, onClick: unfold(key) }, text)
    : el('span', { class: 'rp-total-part cr-total', 'data-testid': testid }, text));
  const { totals } = cv;
  const parts = [];
  if (totals.held_kgs !== 0 || totals.held_missing.length) {
    parts.push(totalButton(totalText('У компании', totals.held_kgs, totals.held_missing), 'held', 'cars-total-held'));
  }
  if (totals.owed_kgs !== 0 || totals.owed_missing.length) {
    parts.push(totalButton(totalText('Подрядчики должны', totals.owed_kgs, totals.owed_missing), 'transferred', 'cars-total-owed'));
  }
  const diffId = refs.purposeByCode?.get('barter_difference')?.id ?? null;
  if (totals.difference_kgs !== 0 && diffId) {
    parts.push(el('a', {
      class: 'rp-total-part rp-total-link cr-total', href: recordsHref({ purpose: diffId, measure: 'cost' }, tab), 'data-testid': 'cars-total-diff',
    }, `Разница по бартеру ${formatMoney(totals.difference_kgs, 'KGS')}`));
  }

  container.replaceChildren(el('div', { class: 'cars-registry', 'data-testid': 'cars-registry' },
    parts.length > 0 && el('p', { class: 'rp-debts-totals cr-totals', 'data-testid': 'cars-totals' }, parts),
    ...nodes.values()));
  return cv;
}

// «Ещё → Машины» `/cars`: the same registry, rows open the car card with tab=more; «+» —
// «Получили машину». Redraws on any record change (a «Где стоит» or a receipt-card change
// comes with its record write or on the next visit).
export function renderCarRegistry({ view, isCurrent }) {
  const today = todayIso();
  const body = el('div', { class: 'cr-body' });
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    const data = await getView({ rows: true, cars: true, today });
    if (!isCurrent() || thisLoad !== loads) return;
    const top = view.scrollTop;
    renderCarsRegistry(body, data, { tab: 'more', today });
    view.scrollTop = top;
  }

  setCarInPlus();
  const off = onRecordsChanged(() => queueMicrotask(() => {
    if (isCurrent()) load().catch(showError);
  }));
  view.replaceChildren(formHead('Машины', { href: '#/more' }), body);
  load().catch(showError);
  return off;
}
