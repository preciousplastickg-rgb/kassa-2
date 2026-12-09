// First launch (SPEC §6.5, stage-2 plan 2.9): «Касса 2» with Начать · Перенести из Кассы
// стройки · Восстановить из бэкапа · Посмотреть демо, then three skippable steps — wallets
// and their openings, people, objects. Nothing is written until «Начать работу»: startApp writes it all in
// one transaction. The draft lives here and in localStorage, so a reload keeps it.
import { announceDataReplaced } from '../app-events.js';
import { autoUnfinished } from '../legacy-auto.js';
import { LedgerError } from '../ledger.js';
import { todayIso } from '../money.js';
import { navigate } from '../nav.js';
import { startApp } from '../start.js';
import {
  DRAFT_KEY, GENERAL_OBJECT_NAME, buildStartPayload, checkDraftName, dateWord, draftRates, entryMissingRate, followStartDate, newDraft, nextKey,
  noRateText, openingSummary, readDraft, setStartDate, stepChanged,
} from '../start-draft.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { icon } from '../ui/icons.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openOpeningSheet } from '../ui/opening.js';
import { toast } from '../ui/toast.js';

const STEPS = {
  1: { title: 'Кошельки и остатки' },
  2: { title: 'Люди' },
  3: { title: 'Объекты' },
};
const BOSS_HINT = 'Личные деньги шефа — «Должны шефу» на дату начала';

let draft = null;
// Bumped when the draft is cleared: a sheet answered after that changes nothing.
let generation = 0;

function readStored() {
  try {
    return localStorage.getItem(DRAFT_KEY);
  } catch {
    return null;
  }
}

function loadDraft(today) {
  if (!draft) draft = readDraft(readStored(), today) ?? newDraft(today);
  else if (!draft.startDateTyped && draft.startDate !== today) setStartDate(draft, today, { typed: false });
  return draft;
}

function saveDraft() {
  if (!draft) return;
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // private mode: the draft lives until the app is closed
  }
}

// Called on finish, demo, restore and erase (the shell calls it whenever the whole
// database is replaced). B's eraseAllData also drops every kassa2:* key itself.
export function clearStartDraft() {
  draft = null;
  generation += 1;
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    // nothing stored
  }
}

function failure(error) {
  if (error instanceof LedgerError) return error.message;
  console.error(error);
  return `Не получилось: ${error?.message ?? error}`;
}

export function renderWelcome({ view }) {
  let busy = false;
  const buttons = [];
  const button = (label, action, run, primary = false) => {
    const node = el('button', {
      class: `button${primary ? ' button-primary' : ''}`, type: 'button', 'data-action': action, onClick: () => run(),
    }, label);
    buttons.push(node);
    return node;
  };

  async function demo() {
    if (busy) return;
    busy = true;
    for (const node of buttons) node.disabled = true;
    try {
      const { seedDemo } = await import('../seed.js');
      await seedDemo();
    } catch (error) {
      busy = false;
      for (const node of buttons) node.disabled = false;
      toast(failure(error));
      return;
    }
    clearStartDraft();
    announceDataReplaced('/');
  }

  // After an automatic import that did not finish, the import is the main way on (SPEC §11).
  const pending = autoUnfinished();
  view.replaceChildren(el('div', { class: 'welcome fr-welcome' },
    el('h1', {}, 'Касса 2'),
    el('p', {}, 'Учёт денег стройки. Все данные хранятся только на этом телефоне.'),
    pending && el('p', { 'data-testid': 'welcome-import-pending' },
      'Перенос из Кассы стройки не завершён. Её данные на месте.'),
    el('div', { class: 'fr-welcome-actions' },
      button('Начать', 'start-setup', () => navigate('/start?step=1'), !pending),
      button('Перенести из Кассы стройки', 'start-import', () => navigate('/import'), pending),
      button('Восстановить из бэкапа', 'start-restore', () => navigate('/restore')),
      button('Посмотреть демо', 'start-demo', demo))));
}

export function renderStart({ view, params, isCurrent }) {
  const step = [1, 2, 3].includes(Number(params.get('step'))) ? Number(params.get('step')) : 1;
  const today = todayIso();
  loadDraft(today);
  const own = generation;
  // A sheet answered after the draft was finished or cleared changes nothing.
  const live = () => draft !== null && generation === own;
  let running = false;

  const content = el('div', { class: 'fr-content', 'data-testid': `setup-step-${step}` });
  const action = el('button', {
    class: 'button button-primary button-save',
    type: 'button',
    'data-action': step === 3 ? 'setup-finish' : 'setup-next',
    onClick: () => (step === 3 ? finish() : navigate(`/start?step=${step + 1}`)),
  });
  view.replaceChildren(
    formHead(STEPS[step].title, { href: step === 1 ? '#/welcome' : `#/start?step=${step - 1}` }),
    el('p', { class: 'fr-step-no' }, `Шаг ${step} из 3`),
    content,
    el('div', { class: 'save-bar fr-bar' }, action));

  function changed() {
    saveDraft();
    if (isCurrent()) refresh();
  }

  function refresh() {
    if (step === 1) content.replaceChildren(...stepWallets());
    else if (step === 2) content.replaceChildren(...stepPeople());
    else content.replaceChildren(...stepObjects());
    if (step === 3) action.textContent = 'Начать работу';
    else action.textContent = stepChanged(draft, step) ? 'Дальше' : 'Пропустить';
  }

  // ---- rows ----

  function subLines(entry, empty) {
    const summary = openingSummary(entry, entry.openings);
    const missing = (entry.checked !== false) && entryMissingRate(draft, entry);
    return [
      el('span', { class: 'fr-row-sub' }, summary || empty),
      missing && el('span', { class: 'fr-row-warn' }, noRateText(missing.currency, missing.date)),
    ];
  }

  function walletRow(entry) {
    return el('li', { class: `fr-row${entry.checked ? '' : ' off'}`, 'data-testid': 'setup-wallet', 'data-name': entry.name },
      el('button', {
        class: 'fr-check',
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(entry.checked),
        'aria-label': entry.name,
        'data-testid': 'setup-wallet-check',
        onClick: () => {
          entry.checked = !entry.checked;
          changed();
        },
      }, el('span', { class: 'fr-check-box' }, icon('check', 'fr-check-icon'))),
      el('button', {
        class: 'fr-row-body', type: 'button', 'data-action': 'setup-wallet-open', onClick: () => editOpenings(entry),
      }, el('span', { class: 'fr-row-name' }, entry.name), ...subLines(entry, entry.boss ? BOSS_HINT : 'без остатка')));
  }

  function personRow(entry) {
    return el('li', { class: 'fr-row', 'data-testid': 'setup-person', 'data-name': entry.name },
      el('button', {
        class: 'fr-row-body', type: 'button', 'data-action': 'setup-person-open', onClick: () => editOpenings(entry),
      }, el('span', { class: 'fr-row-name' }, entry.name), ...subLines(entry, 'без остатка')),
      removeButton('people', entry));
  }

  function objectRow(entry) {
    return el('li', { class: 'fr-row', 'data-testid': 'setup-object', 'data-name': entry.name },
      el('div', { class: 'fr-row-body' }, el('span', { class: 'fr-row-name' }, entry.name)),
      removeButton('objects', entry));
  }

  function removeButton(list, entry) {
    return el('button', {
      class: 'icon-button fr-remove',
      type: 'button',
      'data-action': 'setup-remove',
      'aria-label': 'Убрать',
      onClick: () => {
        const index = draft[list].indexOf(entry);
        if (index < 0) return;
        draft[list].splice(index, 1);
        changed();
        toast(`Убрано: «${entry.name}»`, {
          actionLabel: 'Отменить',
          onAction: () => {
            if (!live() || draft[list].includes(entry)) return;
            // The same name added meanwhile: two rows of one name cannot be started.
            if (checkDraftName(draft, list === 'objects' ? 'object' : 'wallet', entry.name).error) {
              toast('Такое имя уже есть');
              return;
            }
            if (list === 'people') followStartDate(draft, entry);
            draft[list].splice(Math.min(index, draft[list].length), 0, entry);
            changed();
          },
        });
      },
    }, '✕');
  }

  function addButton(label, testAction, run) {
    return el('li', { class: 'fr-row' }, el('button', { class: 'fr-add', type: 'button', 'data-action': testAction, onClick: run }, label));
  }

  // ---- steps ----

  function stepWallets() {
    const past = draft.startDate !== today;
    return [
      el('button', {
        class: `fr-date${past ? ' past' : ''}`, type: 'button', 'data-testid': 'setup-start-date', onClick: pickStartDate,
      }, 'Дата начала:', el('span', { class: 'fr-date-value' }, dateWord(draft.startDate, today)), icon('chevron', 'fr-chevron')),
      el('ul', { class: 'fr-list' },
        draft.wallets.map(walletRow),
        addButton('+ Кошелёк', 'setup-add-wallet', addWallet)),
    ];
  }

  function stepPeople() {
    return [
      el('p', { class: 'fr-text' }, 'Кому выдаёте деньги под отчёт.'),
      el('ul', { class: 'fr-list' },
        draft.people.map(personRow),
        addButton('+ Человек', 'setup-add-person', addPerson)),
    ];
  }

  function stepObjects() {
    return [
      el('ul', { class: 'fr-list' },
        el('li', { class: 'fr-row' }, el('div', { class: 'fr-row-body' },
          el('span', { class: 'fr-row-name' }, GENERAL_OBJECT_NAME),
          el('span', { class: 'fr-row-sub' }, 'есть всегда'))),
        draft.objects.map(objectRow),
        addButton('+ Объект', 'setup-add-object', addObject)),
    ];
  }

  // ---- actions ----

  async function pickStartDate() {
    const date = await openDateSheet({
      title: 'Дата начала',
      value: draft.startDate,
      today,
      note: 'С этой даты вы ведёте записи. Можно выбрать любую прошлую — первый день бумажного архива.',
    });
    if (!date || !live()) return;
    setStartDate(draft, date, { typed: date !== today });
    changed();
  }

  function openingsOf(entry, lines = entry.openings) {
    return openOpeningSheet({ wallet: entry, lines, startDate: draft.startDate, rates: draftRates(draft, { exceptKey: entry.key }), today });
  }

  async function editOpenings(entry) {
    const lines = await openingsOf(entry);
    if (!lines || !live() || ![...draft.wallets, ...draft.people].includes(entry)) return;
    entry.openings = lines;
    if ('checked' in entry) entry.checked = true;
    changed();
  }

  // A wallet or a person: the name, then the openings; closing the openings adds nothing.
  async function addEntry(list, { title, placeholder, kind, prefix }) {
    const name = await openNameSheet({
      title, placeholder, submitLabel: 'Дальше', check: (text) => checkDraftName(draft, 'wallet', text),
    });
    if (!name || !live()) return;
    const entry = { key: nextKey(draft, prefix), name, kind, boss: false, openings: [] };
    if (list === 'wallets') Object.assign(entry, { checked: true, preset: null });
    const lines = await openingsOf(entry, []);
    if (!lines || !live() || checkDraftName(draft, 'wallet', name).error) return;
    entry.openings = lines;
    draft[list].push(entry);
    changed();
  }

  function addWallet() {
    return addEntry('wallets', { title: 'Новый кошелёк', placeholder: 'Название кошелька', kind: 'money', prefix: 'w' });
  }

  function addPerson() {
    return addEntry('people', { title: 'Новый человек', placeholder: 'Имя', kind: 'person', prefix: 'p' });
  }

  async function addObject() {
    const name = await openNameSheet({
      title: 'Новый объект', placeholder: 'Название объекта', check: (text) => checkDraftName(draft, 'object', text),
    });
    if (!name || !live() || checkDraftName(draft, 'object', name).error) return;
    draft.objects.push({ key: nextKey(draft, 'o'), name });
    changed();
  }

  async function finish() {
    if (running) return;
    const { payload, missing } = buildStartPayload(draft);
    if (missing) {
      toast(`${missing.name}: ${noRateText(missing.currency, missing.date).toLowerCase()}`);
      return;
    }
    running = true;
    action.disabled = true;
    try {
      await startApp({ ...payload, today: todayIso() });
    } catch (error) {
      running = false;
      action.disabled = false;
      toast(failure(error));
      return;
    }
    clearStartDraft();
    announceDataReplaced('/');
    toast('Готово');
  }

  refresh();
}
