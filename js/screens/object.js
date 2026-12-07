// Object card (SPEC §6.4, stage-3 plan 2.8), all time:
//   /object?id=…&tab=…               costs, «в т. ч. в долг», «Ещё должны» (FIFO), «Кто получил»,
//                                    «Изменить», «Завершить» / «Вернуть в работу»;
//   /object?id=…&party=<id|none>&tab=…  one «кто» on the object: its «за что»;
//   /object?office=1&tab=…           «Офис»: costs and «за что».
// Every number opens its records: /records with the very filter the number is summed with
// (objects-model.js), so the list adds up to the number. «Изменить» and «Завершить» are the
// row card and the flows of Ещё → Объекты (dir-list.js); they redraw this screen through
// trackScreen / refreshActive. `tab` is the tab at the bottom of the stack (plan 2.1).
import { onRecordsChanged } from '../changes.js';
import { formatMoney, todayIso } from '../money.js';
import { navigate } from '../nav.js';
import {
  NONE, NO_PARTY, costOf, hasOwed, objectCard, objectName, objectPurposes, officeCategory, owedText, partyFilter, recordsQuery, scopeFilter,
} from '../objects-model.js';
import { getRefs, getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { setPlusAction } from '../ui/plus.js';
import {
  archiveFlow, attempt, notFoundScreen, openEntryCard, showError, trackScreen, unarchiveFlow,
} from './dir-list.js';

const TABS = new Set(['home', 'journal', 'objects', 'reports', 'more']);

function tabOf(params) {
  const tab = params.get('tab');
  return TABS.has(tab) ? tab : 'objects';
}

const rootOf = (tab) => (tab === 'home' ? '#/' : `#/${tab}`);
const som = (kgs) => formatMoney(kgs, 'KGS');

// A row whose number opens a list: the label on the left, the number (data-testid) on the right.
function numberRow({ label, value, href, testid }) {
  return el('li', {}, el('a', { class: 'row row-button chevron obj-fact', href },
    el('span', { class: 'row-title obj-fact-label' }, label),
    el('span', { class: 'obj-fact-value', 'data-testid': testid }, value)));
}

function listRow({ testid, id, title, sub = null, value, href }) {
  return el('li', {}, el('a', { class: 'row row-button chevron obj-row', href, 'data-testid': testid, 'data-id': id },
    el('span', { class: 'row-main' },
      el('span', { class: `row-title obj-row-title${id === NONE ? ' obj-none' : ''}` }, title),
      sub && el('span', { class: 'row-sub' }, sub)),
    el('span', { class: 'obj-row-sum' }, value)));
}

function card(title, rows, testid = null) {
  return el('section', { class: 'card', 'data-testid': testid },
    title && el('div', { class: 'card-head' }, el('h2', {}, title)),
    el('ul', { class: 'rows' }, rows));
}

export function renderObject({ view, params, isCurrent }) {
  const tab = tabOf(params);
  const office = params.get('office') === '1';
  const id = office ? 'office' : params.get('id');
  const party = office ? null : params.get('party');
  const records = (filter) => `#/records?${recordsQuery(filter, tab)}`;
  const objectHref = `#/object?id=${encodeURIComponent(id ?? '')}&tab=${tab}`;
  const back = party ? objectHref : rootOf(tab);

  // «+» before any await (SPEC §6 «+ на этапе 3»): an expense on this object, on «Офис».
  if (office) {
    setPlusAction({
      label: 'Расход на офис',
      run: () => attempt(async () => {
        const category = officeCategory(await getRefs());
        navigate(category ? `/new?category=${encodeURIComponent(category.id)}` : '/new');
      }),
    });
  } else if (id) {
    setPlusAction({ label: 'Расход по объекту', run: () => navigate(`/new?object=${encodeURIComponent(id)}`) });
  }

  const head = formHead(office ? 'Офис' : '', { href: back });
  const title = head.querySelector('h1');
  const sub = el('p', { class: 'page-sub obj-sub', 'data-testid': 'object-subtitle', hidden: true });
  const body = el('div', { class: 'obj-body' });
  let loads = 0;
  let gone = false;

  function show(nodes) {
    const top = view.scrollTop;
    body.replaceChildren(...nodes.filter(Boolean));
    view.scrollTop = top;
  }

  function setSub(text) {
    sub.textContent = text ?? '';
    sub.hidden = !text;
  }

  function notFound() {
    gone = true;
    notFoundScreen(view, office ? 'Офис' : 'Объект', back);
  }

  function drawOffice(data) {
    const base = scopeFilter(data.refs, 'office');
    const result = objectCard(data, 'office', todayIso());
    if (!result) return notFound();
    setSub(null);
    const summary = [numberRow({ label: 'Затраты', value: som(result.cost_kgs), href: records(base), testid: 'object-cost' })];
    if (result.credit_kgs > 0) {
      summary.push(numberRow({ label: 'в т. ч. в долг', value: som(result.credit_kgs), href: records({ ...base, debt: true }), testid: 'object-debt' }));
    }
    return show([
      card(null, summary, 'object-summary'),
      result.purposes.length > 0
        ? card('За что', result.purposes.map((purpose) => listRow({
          testid: 'object-purpose',
          id: purpose.id,
          title: purpose.name,
          value: som(purpose.cost_kgs),
          href: records(purpose.id === NONE ? { ...base, noPurpose: true } : { ...base, purpose: purpose.id }),
        })))
        : el('p', { class: 'stub-note obj-empty', 'data-testid': 'object-empty' }, 'Затрат нет'),
    ]);
  }

  function drawParty(data) {
    const object = data.refs.objectById.get(id);
    if (!object) return notFound();
    const partyRow = party === NONE ? null : data.refs.partyById.get(party);
    if (party !== NONE && !partyRow) return notFound();
    title.textContent = partyRow ? partyRow.name : NO_PARTY;
    setSub(objectName(object));
    const base = partyFilter(data.refs, id, party);
    const purposes = objectPurposes(data, id, party);
    const cost = costOf(data, base);
    return show([
      card(null, [numberRow({ label: 'Затраты', value: som(cost), href: records(base), testid: 'object-cost' })], 'object-summary'),
      purposes.length > 0
        ? card('За что', purposes.map((purpose) => listRow({
          testid: 'object-purpose',
          id: purpose.id,
          title: purpose.name,
          sub: purpose.category,
          value: som(purpose.cost_kgs),
          href: records(purpose.id === NONE ? { ...base, noPurpose: true } : { ...base, purpose: purpose.id }),
        })))
        : el('p', { class: 'stub-note obj-empty', 'data-testid': 'object-empty' }, 'Затрат нет'),
    ]);
  }

  function drawObject(data) {
    const result = objectCard(data, id, todayIso());
    if (!result) return notFound();
    const { object } = result;
    title.textContent = result.name;
    setSub(object.status === 'done' ? 'Завершён' : null);
    const base = scopeFilter(data.refs, id);
    const summary = [numberRow({ label: 'Затраты', value: som(result.cost_kgs), href: records(base), testid: 'object-cost' })];
    if (result.credit_kgs > 0) {
      summary.push(numberRow({ label: 'в т. ч. в долг', value: som(result.credit_kgs), href: records({ ...base, debt: true }), testid: 'object-debt' }));
    }
    if (hasOwed(result.owed)) {
      summary.push(numberRow({ label: 'Ещё должны', value: owedText(result.owed), href: records({ ...base, debt: true }), testid: 'object-owed' }));
    }
    const actions = [el('li', {}, el('button', {
      class: 'list-action', type: 'button', 'data-testid': 'object-edit', onClick: () => attempt(() => openEntryCard('objects', object)),
    }, 'Изменить'))];
    if (!object.is_general) {
      actions.push(object.status === 'done'
        ? el('li', {}, el('button', {
          class: 'list-action', type: 'button', 'data-testid': 'object-reopen', onClick: () => attempt(() => unarchiveFlow('objects', object)),
        }, 'Вернуть в работу'))
        : el('li', {}, el('button', {
          class: 'list-action', type: 'button', 'data-testid': 'object-finish', onClick: () => attempt(() => archiveFlow('objects', object)),
        }, 'Завершить')));
    }
    return show([
      card(null, summary, 'object-summary'),
      result.parties.length > 0
        ? card('Кто получил', result.parties.map((entry) => listRow({
          testid: 'object-party',
          id: entry.id,
          title: entry.name,
          value: som(entry.cost_kgs),
          href: `#/object?id=${encodeURIComponent(id)}&party=${encodeURIComponent(entry.id)}&tab=${tab}`,
        })))
        : el('p', { class: 'stub-note obj-empty', 'data-testid': 'object-empty' }, 'Затрат нет'),
      el('section', { class: 'card obj-actions' }, el('ul', { class: 'rows' }, actions)),
    ]);
  }

  async function load() {
    const thisLoad = ++loads;
    const data = await getView({ rows: true });
    if (!isCurrent() || thisLoad !== loads || gone) return;
    if (office) drawOffice(data);
    else if (!id) notFound();
    else if (party) drawParty(data);
    else drawObject(data);
  }

  const reload = () => {
    if (isCurrent() && !gone) load().catch(showError);
  };
  // Rename, «Завершить» and their «Отменить» (dir-list.js flows) redraw through refreshActive.
  trackScreen({ refresh: reload });
  // A record saved, deleted or brought back anywhere shows here at once (plan 2.1).
  const off = onRecordsChanged(() => queueMicrotask(reload));

  view.replaceChildren(head, sub, body);
  load().catch(showError);
  return off;
}
