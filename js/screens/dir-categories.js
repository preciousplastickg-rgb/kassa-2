// Categories (SPEC §5, §8; stage 2 plan 2.6): the list of «Расход» or «Приход» and the
// screen of one category with its rules and «за что». Every rule applies at once;
// rows the app relies on show their value without the control (SPEC §5, plan §7 D2).
import { SERVICE_CATEGORY_CODES, db } from '../db.js';
import {
  LIMITS, chipTakenText, chipTwin, isArchived, isDeletable, isLocked, moveEntry, normalizeName, scopeRows, updateEntry, whereUsed,
} from '../dict.js';
import { goBack, navigate, replaceParams } from '../nav.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { resetPlusAction, setPlusAction } from '../ui/plus.js';
import { toast } from '../ui/toast.js';
import {
  addFlow, archiveFlow, attempt, byName, byPosition, collapsedSection, deleteFlow, dirRow, emptyNote, notFoundScreen,
  openEntryCard, orderPlace, PROTECTED_NOTE, refreshActive, renameFlow, showError, trackScreen, unarchiveFlow,
} from './dir-list.js';

const KINDS = [{ value: 'out', label: 'Расход' }, { value: 'in', label: 'Приход' }];
const OBJECT_RULES = [
  { value: 'required', label: 'Обязателен' },
  { value: 'optional', label: 'По желанию' },
  { value: 'hidden', label: 'Нет' },
];
const OBJECT_SUB = { required: 'объект обязателен', hidden: 'без объекта' };
// The «кто» rule by the direction of the category (SPEC §6.2): «Кому» of an expense,
// «От кого» of an income.
const partyRuleLabel = (kind) => (kind === 'in' ? 'Нужно «От кого»' : 'Нужно «Кому»');
const partyRuleSub = (kind) => (kind === 'in' ? 'нужно\u00a0«от\u00a0кого»' : 'нужно\u00a0«кому»');

const isService = (row) => SERVICE_CATEGORY_CODES.includes(row.code);
const kindOf = (params) => (params.get('kind') === 'in' ? 'in' : 'out');

// «Чип: Товары · объект обязателен · нужно «кому»» — only the parts that apply.
function categorySub(row) {
  return [
    row.short && row.short !== row.name && `Чип: ${row.short}`,
    OBJECT_SUB[row.object_rule],
    row.party_required && partyRuleSub(row.kind),
  ].filter(Boolean).join(' · ');
}

// Segmented control of radio buttons (tap only, no swipe), each ≥ 44 high.
function segments({ label, testid, options, value, onChoose, testidOf }) {
  return el('div', {
    class: `segments dir-segments${options.length === 3 ? ' segments-3' : ''}`,
    role: 'radiogroup',
    'aria-label': label,
    'data-testid': testid,
    'data-no-swipe': true,
  }, options.map((option) => el('button', {
    class: `segment${option.value === value ? ' selected' : ''}`,
    type: 'button',
    role: 'radio',
    'aria-checked': String(option.value === value),
    'data-testid': testidOf(option.value),
    onClick: () => {
      if (option.value !== value) onChoose(option.value);
    },
  }, option.label)));
}

function categoryLink(row, archived = false) {
  return el('li', {}, el('a', {
    class: `row row-button chevron cat-row${archived ? ' archived' : ''}`,
    href: `#/dir/category?id=${encodeURIComponent(row.id)}`,
    'data-testid': 'cat-row',
    'data-id': row.id,
    'data-code': row.code ?? null,
  }, el('span', { class: 'row-main' },
    el('span', { class: 'row-title' }, row.name),
    el('span', { class: 'row-sub' }, categorySub(row)))));
}

// /dir/categories?kind=out|in ---------------------------------------------------------

export function renderCategories({ view, params, isCurrent }) {
  let kind = kindOf(params);
  setPlusAction({
    label: 'Новая категория',
    run: () => attempt(async () => {
      const row = await addFlow('categories', { title: 'Новая категория', fields: { kind } });
      if (row && isCurrent()) navigate(`/dir/category?id=${encodeURIComponent(row.id)}`);
    }),
  });
  const switcher = el('div', { class: 'dir-switcher' });
  const body = el('div', { class: 'dir-body' });
  let loads = 0;

  function drawSwitcher() {
    switcher.replaceChildren(segments({
      label: 'Категории',
      testid: 'cat-kind',
      options: KINDS,
      value: kind,
      testidOf: (value) => `cat-kind-${value}`,
      onChoose: (value) => {
        kind = value;
        params.set('kind', kind);
        replaceParams('/dir/categories', params);
        drawSwitcher();
        load().catch(showError);
      },
    }));
  }

  async function load() {
    const thisLoad = ++loads;
    const rows = await db.categories.where('kind').equals(kind).toArray();
    if (!isCurrent() || thisLoad !== loads) return;
    const active = rows.filter((row) => !row.archived && !isService(row)).sort(byPosition);
    const service = rows.filter((row) => !row.archived && isService(row)).sort(byPosition);
    const archived = rows.filter((row) => row.archived).sort(byName);
    body.replaceChildren(...[
      active.length > 0 ? el('section', { class: 'card' }, el('ul', { class: 'rows' }, active.map((row) => categoryLink(row)))) : emptyNote(),
      service.length > 0 && el('section', { class: 'card cat-service', 'data-testid': 'cat-service' },
        el('div', { class: 'card-head' }, el('h2', {}, 'Ставятся сами')),
        el('ul', { class: 'rows' }, service.map((row) => categoryLink(row)))),
      collapsedSection({ items: archived.map((row) => categoryLink(row, true)), storeKey: `/dir/categories?kind=${kind}` }),
    ].filter(Boolean));
  }

  trackScreen({ refresh: () => (isCurrent() ? load().catch(showError) : undefined) });
  drawSwitcher();
  view.replaceChildren(formHead('Категории', { href: '#/more' }), switcher, body);
  load().catch(showError);
}

// /dir/category?id=… ------------------------------------------------------------------

function settingRow({ label, value, action = null, testid = null, onClick = null }) {
  const children = [el('span', { class: 'row-label' }, label), el('span', { class: 'row-value' }, value)];
  if (!onClick) return el('li', { class: 'row cat-setting', 'data-testid': testid }, ...children);
  return el('li', {}, el('button', {
    class: 'row row-button chevron cat-setting', type: 'button', 'data-action': action, 'data-testid': testid, onClick,
  }, ...children));
}

function listAction(action, label, onClick, { danger = false } = {}) {
  return el('li', {}, el('button', {
    class: `row row-button list-action cat-action${danger ? ' danger' : ''}`, type: 'button', 'data-action': action, onClick,
  }, label));
}

export function renderCategory({ view, params, isCurrent }) {
  const id = params.get('id') ?? '';
  let category = null;
  const purposePlus = () => setPlusAction({
    label: 'Новое «за что»',
    run: () => attempt(() => category && addFlow('purposes', {
      title: 'Новое «за что»', fields: { category_id: category.id },
    })),
  });
  purposePlus();
  let loads = 0;

  async function editShort() {
    const self = category;
    const rows = scopeRows('categories', self);
    const short = await openNameSheet({
      title: 'Подпись чипа',
      value: self.short ?? '',
      placeholder: self.name,
      maxLength: LIMITS.short,
      allowEmpty: true,
      // Two chips with one text in a kind: dict.updateEntry refuses it too.
      check: (label) => rows.then((list) => {
        if (normalizeName(label) === normalizeName(self.short || self.name)) return {};
        const twin = chipTwin(list, label, self.id);
        return twin ? { error: chipTakenText(twin) } : {};
      }),
    });
    if (short === undefined || short === category.short) return;
    await updateEntry('categories', category.id, { short });
    refreshActive();
    toast('Сохранено');
  }

  const saveRule = (changes) => attempt(async () => {
    await updateEntry('categories', category.id, changes);
    refreshActive();
    toast('Сохранено');
  });

  function draw({ row, usage, place, purposes }) {
    const service = isService(row);
    const locked = isLocked('categories', row);
    const archived = isArchived('categories', row);
    const back = `#/dir/categories?kind=${row.kind}`;

    const settings = [
      settingRow({ label: 'Название', value: row.name, action: 'rename', onClick: () => attempt(() => renameFlow('categories', row)) }),
      !service && settingRow({ label: 'Подпись чипа', value: row.short || row.name, testid: 'cat-short', onClick: () => attempt(editShort) }),
    ];
    if (locked) {
      // Both fixed values in one case: «обязателен» / «нет», like «Нужно «Кому»: нет».
      settings.push(settingRow({ label: 'Объект', value: OBJECT_RULES.find((rule) => rule.value === row.object_rule)?.label.toLowerCase() ?? '—' }));
      settings.push(settingRow({ label: partyRuleLabel(row.kind), value: row.party_required ? 'да' : 'нет' }));
    } else {
      settings.push(el('li', { class: 'cat-rule' },
        el('span', { class: 'row-label' }, 'Объект'),
        segments({
          label: 'Объект',
          testid: 'cat-object-rule',
          options: OBJECT_RULES,
          value: row.object_rule,
          testidOf: (value) => `cat-object-${value}`,
          onChoose: (value) => saveRule({ object_rule: value }),
        })));
      settings.push(el('li', {}, el('button', {
        class: 'row row-button cat-switch',
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(row.party_required)),
        'data-testid': 'cat-party-required',
        onClick: () => saveRule({ party_required: !row.party_required }),
      }, el('span', { class: 'row-title' }, partyRuleLabel(row.kind)), el('span', { class: 'switch', 'aria-hidden': 'true' }))));
    }

    const actions = [];
    if (place && place.index > 0) {
      actions.push(listAction('move-up', 'Выше', () => attempt(async () => {
        await moveEntry('categories', row.id, -1);
        refreshActive();
        toast('Сохранено');
      })));
    }
    if (place && place.index < place.size - 1) {
      actions.push(listAction('move-down', 'Ниже', () => attempt(async () => {
        await moveEntry('categories', row.id, 1);
        refreshActive();
        toast('Сохранено');
      })));
    }
    if (!locked) {
      actions.push(archived
        ? listAction('unarchive', 'Вернуть из архива', () => attempt(() => unarchiveFlow('categories', row)))
        : listAction('archive', 'В архив', () => attempt(() => archiveFlow('categories', row))));
    }
    const deletable = isDeletable('categories', row);
    if (deletable && usage.total === 0) {
      actions.push(listAction('delete', 'Удалить', () => attempt(() => deleteFlow('categories', row, {
        after: () => goBack(`/dir/categories?kind=${row.kind}`),
      })), { danger: true }));
    }

    const lockNote = service ? 'Эту категорию приложение ставит само' : 'Правила этой категории нужны приложению';
    const activePurposes = purposes.filter((purpose) => !purpose.archived).sort(byName);
    const archivedPurposes = purposes.filter((purpose) => purpose.archived).sort(byName);
    const purposeRow = (purpose, isOld = false) => dirRow({
      table: 'purposes',
      row: purpose,
      sub: purpose.unit ?? '',
      archived: isOld,
      onClick: () => attempt(() => openEntryCard('purposes', purpose)),
    });

    view.replaceChildren(...[
      formHead(row.name, { href: back }),
      el('section', { class: 'card' },
        el('ul', { class: 'rows cat-settings' }, settings.filter(Boolean)),
        locked && el('p', { class: 'card-note cat-lock-note', 'data-testid': 'cat-locked' }, lockNote)),
      actions.length > 0 && el('section', { class: 'card' }, el('ul', { class: 'rows' }, actions)),
      deletable && usage.total > 0 && el('p', { class: 'stub-note entry-note', 'data-testid': 'where-used' },
        `${usage.text} — удалить нельзя, можно убрать в архив`),
      !deletable && !locked && el('p', { class: 'stub-note entry-note', 'data-testid': 'protected-note' }, PROTECTED_NOTE),
      !service && el('section', { class: 'card', 'data-testid': 'cat-purposes' },
        el('div', { class: 'card-head' }, el('h2', {}, 'За что')),
        activePurposes.length > 0
          ? el('ul', { class: 'rows' }, activePurposes.map((purpose) => purposeRow(purpose)))
          : el('p', { class: 'card-note', 'data-testid': 'dir-empty' }, 'Пока пусто')),
      !service && collapsedSection({ items: archivedPurposes.map((purpose) => purposeRow(purpose, true)), storeKey: '/dir/category' }),
    ].filter(Boolean));
  }

  async function load() {
    const thisLoad = ++loads;
    const row = await db.categories.get(id);
    const [usage, place, purposes] = row
      ? await Promise.all([
        isDeletable('categories', row) ? whereUsed('categories', row.id) : null,
        orderPlace('categories', row),
        db.purposes.where('category_id').equals(row.id).toArray(),
      ])
      : [];
    if (!isCurrent() || thisLoad !== loads) return;
    category = row ?? null;
    if (!row) {
      resetPlusAction();
      notFoundScreen(view, 'Категория', '#/dir/categories');
      return;
    }
    // Service categories have no «за что», and one of an archived category could not be
    // picked in the form: «+» goes back to its usual job (and returns with the category).
    if (isService(row) || isArchived('categories', row)) resetPlusAction();
    else purposePlus();
    draw({ row, usage, place, purposes });
  }

  trackScreen({ refresh: () => (isCurrent() ? load().catch(showError) : undefined) });
  load().catch(showError);
}
