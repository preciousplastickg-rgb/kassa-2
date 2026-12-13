// Ещё (SPEC §6.5, stage 2 plan 2.3): directories, rates, backup, settings that apply at
// once, «Удалить все данные» (on demo data «Начать со своими данными») and the version.
// Items of later stages («Займы», «Регулярные», …) appear with their stage; «Машины» of
// «Справочники» since 0.4.4 (SPEC §8.3 «Машины в справочниках»); stage 6 «Регулярные» and
// «Машины» (the registry) beside «Займы».
import { uncheckedMinuses } from '../check-dot.js';
import { getSettings } from '../db.js';
import { updateSettings } from '../ledger.js';
import { pluralRu } from '../money.js';
import { getRecords, getView } from '../store.js';
import { applyPlusSide, applyTheme } from '../theme.js';
import { el } from '../ui/dom.js';
import { badge } from '../ui/icons.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openOptionsSheet } from '../ui/options-sheet.js';
import { toast } from '../ui/toast.js';
import { APP_VERSION } from '../version.js';
import { attempt, showError } from './dir-list.js';
import { openErase, openLeaveDemo } from './erase.js';
import { importedText } from './import.js';

const THEMES = [
  { value: 'auto', label: 'Авто', testid: 'theme-auto' },
  { value: 'light', label: 'Светлая', testid: 'theme-light' },
  { value: 'dark', label: 'Тёмная', testid: 'theme-dark' },
];
const SIDES = [
  { value: 'right', label: 'Справа', testid: 'plus-right' },
  { value: 'left', label: 'Слева', testid: 'plus-left' },
];
// A crescent for «Тема»: icons.js has no such glyph, the badge only swaps its path.
const MOON = 'M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z';

const labelOf = (options, value) => options.find((option) => option.value === value)?.label ?? options[0].label;

function lead([name, tone, path = null]) {
  const node = badge(name, tone);
  if (path) node.querySelector('path').setAttribute('d', path);
  return node;
}

function menu(title, rows) {
  return el('section', { class: 'card' },
    title && el('div', { class: 'card-head' }, el('h2', {}, title)),
    el('ul', { class: 'rows' }, rows));
}

// sub: a line under the label («Перенесено 09.12.2026»), shown when it has text.
function link(label, href, testid, icon, sub = null) {
  const title = el('span', { class: 'row-title' }, label);
  return el('li', {}, el('a', {
    class: 'row row-compact row-button menu-row chevron', href, 'data-testid': testid,
  }, lead(icon), sub ? el('span', { class: 'row-main menu-main' }, title, sub) : title));
}

function action(label, testid, icon, onClick, { value = null, danger = false } = {}) {
  return el('li', {}, el('button', {
    class: `row row-compact row-button menu-row${value ? ' chevron' : ''}${danger ? ' danger-text' : ''}`,
    type: 'button',
    'data-testid': testid,
    onClick,
  }, lead(icon), el('span', { class: 'row-title' }, label), value));
}

export function renderMore({ view, isCurrent }) {
  let settings = null;
  const company = el('span', { class: 'row-value', 'data-testid': 'row-value' });
  const theme = el('span', { class: 'row-value', 'data-testid': 'row-value' });
  const side = el('span', { class: 'row-value', 'data-testid': 'row-value' });
  const danger = el('div', { class: 'more-danger', hidden: true });
  const imported = el('span', { class: 'row-sub', 'data-testid': 'more-import-date', hidden: true });
  const loansOpen = el('span', { class: 'row-sub', 'data-testid': 'more-loans-open', hidden: true });
  // «Регулярные» (stage 6) always — a new regular payment is added there (SPEC §7.7), like
  // «Займы»; «Машины» once the store says there are car wallets; «к оплате: 2» / «у компании: 3»
  // under them.
  const dueCount = el('span', { class: 'row-sub', 'data-testid': 'more-templates-due', hidden: true });
  const heldCount = el('span', { class: 'row-sub', 'data-testid': 'more-cars-held', hidden: true });
  const templatesRow = link('Регулярные', '#/templates', 'more-templates', ['calendar', 'orange'], dueCount);
  const carsRow = link('Машины', '#/cars', 'more-cars-registry', ['car', 'teal'], heldCount);
  carsRow.hidden = true;

  // Values and the danger row appear once the settings are read (a few ms): no
  // «не указана» flashing before the company name.
  function show() {
    if (!settings) return;
    company.textContent = settings.company || 'не указана';
    company.classList.toggle('empty', !settings.company);
    theme.textContent = labelOf(THEMES, settings.theme ?? 'auto');
    side.textContent = labelOf(SIDES, settings.plus_side ?? 'right');
    imported.textContent = importedText(settings);
    imported.hidden = !imported.textContent;
    danger.replaceChildren(settings.is_demo
      ? menu(null, [action('Начать со своими данными', 'more-leave-demo', ['play', 'red'], () => attempt(openLeaveDemo), { danger: true })])
      : menu(null, [action('Удалить все данные', 'more-erase', ['trash', 'red'], () => attempt(openErase), { danger: true })]));
    danger.hidden = false;
  }

  async function save(changes) {
    settings = await updateSettings(changes);
    if (isCurrent()) show();
  }

  const editCompany = () => attempt(async () => {
    const before = settings?.company ?? '';
    const value = await openNameSheet({
      title: 'Компания', value: before, placeholder: 'Название компании', maxLength: 80, allowEmpty: true,
    });
    if (value === undefined || value === before) return;
    await save({ company: value });
    toast('Сохранено');
  });

  const editTheme = () => attempt(async () => {
    const value = await openOptionsSheet({ title: 'Тема', options: THEMES, value: settings?.theme ?? 'auto' });
    if (value === undefined || value === (settings?.theme ?? 'auto')) return;
    await save({ theme: value });
    applyTheme(value);
  });

  const editSide = () => attempt(async () => {
    const value = await openOptionsSheet({ title: 'Кнопка «+»', options: SIDES, value: settings?.plus_side ?? 'right' });
    if (value === undefined || value === (settings?.plus_side ?? 'right')) return;
    await save({ plus_side: value });
    applyPlusSide(value);
  });

  // «Удалённые» (stage 3) goes right after it once the store says something is deleted.
  const backupCard = menu(null, [
    link('Бэкап и восстановление', '#/backup', 'more-backup', ['backup', 'blue']),
    link('Перенести из Кассы стройки', '#/import', 'more-import', ['restore', 'teal'], imported),
  ]);

  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Ещё')),
    menu('Справочники', [
      link('Кошельки', '#/dir/wallets', 'more-wallets', ['wallet', 'blue']),
      link('Люди', '#/dir/people', 'more-people', ['person', 'indigo']),
      link('Кому и от кого', '#/dir/parties', 'more-parties', ['people', 'teal']),
      link('Объекты', '#/dir/objects', 'more-objects', ['building', 'orange']),
      link('Машины', '#/dir/cars', 'more-cars', ['car', 'green']),
      link('Категории', '#/dir/categories?kind=out', 'more-categories', ['list', 'purple']),
      link('Метки', '#/dir/tags', 'more-tags', ['tag', 'brown']),
    ]),
    // «Займы» (stage 5, plan §5.5): always here; «2 открытых» under it when there are.
    menu(null, [link('Займы', '#/loans', 'more-loans', ['bank', 'purple'], loansOpen), templatesRow, carsRow]),
    menu(null, [link('Курсы', '#/rates', 'more-rates', ['rate', 'green'])]),
    backupCard,
    menu('Настройки', [
      action('Компания', 'more-company', ['briefcase', 'gray'], editCompany, { value: company }),
      action('Тема', 'more-theme', ['list', 'gray', MOON], editTheme, { value: theme }),
      action('Кнопка «+»', 'more-plus-side', ['plus', 'green'], editSide, { value: side }),
      link('Главная', '#/home-blocks', 'more-home-blocks', ['list', 'blue', 'M4 11.5L12 5l8 6.5 M6 10v10h12V10 M10 20v-5h4v5']),
    ]),
    danger,
    el('p', { class: 'version more-version' }, `Версия ${APP_VERSION}`),
  );
  show();

  getSettings().then((row) => {
    if (!isCurrent()) return;
    settings = row ?? null;
    show();
  }).catch(showError);

  // «Удалённые» only when some record is deleted: the records in memory (js/store.js),
  // no scan of IndexedDB on every visit; «Ещё» shows at once without the row.
  getRecords().then((records) => {
    if (!isCurrent() || !records.some((record) => record.deleted_at)) return;
    backupCard.after(menu(null, [link('Удалённые', '#/deleted', 'more-deleted', ['trash', 'gray'])]));
  }).catch(showError);

  getView({ debts: true }).then((data) => {
    const open = [...data.debts.loans.values()].filter((state) => state.open).length;
    if (!isCurrent() || !open) return;
    loansOpen.textContent = `${open} ${pluralRu(open, ['открытый', 'открытых', 'открытых'])}`;
    loansOpen.hidden = false;
  }).catch(showError);

  getView({ due: true, cars: true }).then((data) => {
    if (!isCurrent()) return;
    const due = data.due?.length ?? 0;
    dueCount.textContent = due > 0 ? `к оплате: ${due}` : '';
    dueCount.hidden = due === 0;
    const cars = [...(data.cars?.values() ?? [])];
    const held = cars.filter((state) => state.status === 'held').length;
    carsRow.hidden = cars.length === 0;
    heldCount.textContent = held > 0 ? `у компании: ${held}` : '';
    heldCount.hidden = held === 0;
  }).catch(showError);

  // «Проверить» (SPEC §7.2) is the first card, only while something is unchecked.
  uncheckedMinuses().then((rows) => {
    if (!isCurrent() || !rows.length) return;
    const row = link('Проверить', '#/check', 'more-check', ['check', 'red']);
    row.firstChild.append(el('span', { class: 'pill pill-danger', 'data-testid': 'check-count' }, String(rows.length)));
    view.querySelector('.page-head').after(menu(null, [row]));
  }).catch(showError);
}
