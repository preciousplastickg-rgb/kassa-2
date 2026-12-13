// Directories under Ещё (SPEC §5, §8.3; stage 2 plan 2.4, 2.5): Кошельки, Люди, Кто,
// Объекты, Метки, and the card of one row (dir-categories.js uses it for «за что»).
// Stage 3 (plan 2.9): «Объединить с…» in the card of кто, «за что» and метки.
// 0.4.4 (SPEC §8.3 «Машины в справочниках»): Машины — the list and the card of a car
// (its object, full title, note). Stage 6 (SPEC §8.3 «Окно машины на этапе 6», plan D14):
// the car window also edits «Квартира», «VIN / номер», «Где стоит» (each with «Отменить»)
// and opens the car card («Карточка ›»); the barter flows live on the car card (car.js).
// Screens never write to the database themselves: every change goes through dict.js
// or ledger.js (invariant 4), and a screen re-renders only while it is still shown.
import { SERVICE_CATEGORY_CODES, db, getSettings } from '../db.js';
import {
  LIMITS, UNITS, addCar, addEntry, addFromForm, addWallet, archiveEntry, archivedElsewhere, archivedElsewhereText, carMovedText, carNames,
  carTitleTakenText, carTitleTwin, chipTakenText, chipTwin, deleteEntry, findSimilar, finishObject, isArchived, isDeletable, isLocked,
  isMergeable, matchesSearch, mergeConfirmText, mergeEntry, moveEntry, renameEntry, reopenObject, restoreEntry, scopeRows,
  setCarObject, unarchiveEntry, undoCarObject, updateEntry, whereUsed,
} from '../dict.js';
import { LedgerError, addOpenings } from '../ledger.js';
import { CURRENCIES, currencyInfo, formatDate, formatMoney, todayIso } from '../money.js';
import { normalizeName } from '../names.js';
import { navigate, replaceParams } from '../nav.js';
import { mergeWarnings, warningToast } from '../record-actions.js';
import { entryCardPath } from '../card-links.js';
import { confirmSheet } from '../ui/confirm.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openOptionsSheet } from '../ui/options-sheet.js';
import { openPicker } from '../ui/picker.js';
import { setPlusAction } from '../ui/plus.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';

const NAME_TAKEN = 'Такое имя уже есть';
const NAME_ARCHIVED = 'Такое имя есть в архиве — верните его оттуда';
const ONLY_RENAME = 'Эту строку приложение использует — её можно только переименовать';
// Rows with a code and «Шеф»: no «Удалить», and the card says why (SPEC §5, §8.3).
export const PROTECTED_NOTE = 'Эту строку приложение использует — удалить нельзя, можно переименовать или убрать в архив';
const BOSS_NOTE = 'Личные деньги шефа: минус — «Должны шефу», плюс — «Шеф должен»';

// Shared by the screens of this builder -----------------------------------------------

// A refused write says why (LedgerError carries the Russian text); anything else is
// unexpected and also goes to the console.
export function showError(error) {
  if (error?.name === 'LedgerError') {
    toast(error.message);
    return;
  }
  console.error(error);
  toast(`Не получилось: ${error?.message ?? error}`);
}

// The directory screen on display. An «Отменить» tapped after the user moved on to
// another of these screens redraws that one (each screen checks isCurrent itself).
let activeScreen = null;

export function trackScreen(screen) {
  activeScreen = screen;
  return screen;
}

export function refreshActive() {
  activeScreen?.refresh();
}

// Runs a change that may fail with a LedgerError: the error becomes a toast. `run`
// starts synchronously, still inside the tap: a sheet with a text field opened there
// gets the iOS keyboard.
export function attempt(run) {
  try {
    return Promise.resolve(run()).catch(showError);
  } catch (error) {
    showError(error);
    return Promise.resolve();
  }
}

export const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'ru');
export const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || byName(a, b);

// «Сом», «Доллар, $» — titles of currencies in pickers and on the rates screens.
export function currencyLabel(code) {
  const info = currencyInfo(code);
  if (!info) return code;
  return code === 'KGS' ? info.name : `${info.name}, ${info.symbol}`;
}

// The line under a typed name (SPEC §8.1): an active twin blocks saving, an archived
// one comes back from the archive on add (rename into it is refused), a similar one
// is only named. rowsPromise: the rows of the name's scope, archived included. Cars
// are matched by their name and the title of their card (dict.carNames).
export function nameCheck(table, rowsPromise, { selfId = null, wallet = null } = {}) {
  return (name) => rowsPromise.then((rows) => {
    const others = rows.filter((row) => row.id !== selfId).map((row) => (row.kind === 'car' ? carNames(row) : row));
    const { same, similar } = findSimilar(others, name, { party: table === 'parties' });
    if (same && !isArchived(table, same)) return { error: NAME_TAKEN };
    // wallet: { kind, boss } of a wallet or person being added (dict.addEntry refuses it too).
    if (same && wallet && archivedElsewhere(same, wallet)) return { error: archivedElsewhereText(same) };
    if (same) return selfId ? { error: NAME_ARCHIVED } : { similar: `Есть в архиве: «${same.name}» — вернётся оттуда` };
    // A category's chip shows the name while its label is the name (dict.checkChip).
    if (table === 'categories') {
      const self = rows.find((row) => row.id === selfId);
      if (!self || (self.short === self.name && normalizeName(name) !== normalizeName(self.short))) {
        const twin = chipTwin(rows, name, selfId);
        if (twin) return { error: chipTakenText(twin) };
      }
    }
    if (similar.length > 0) return { similar: `Похоже на: ${similar.map((row) => row.name).join(', ')}` };
    return {};
  });
}

export function nameLimit(table) {
  return table === 'tags' ? LIMITS.tag : LIMITS.name;
}

function readOpen(key) {
  try {
    return localStorage.getItem(`kassa2:dir-open:${key}`) === '1';
  } catch {
    return false;
  }
}

function saveOpen(key, open) {
  try {
    if (open) localStorage.setItem(`kassa2:dir-open:${key}`, '1');
    else localStorage.removeItem(`kassa2:dir-open:${key}`);
  } catch {
    // private mode: the section just starts closed next time
  }
}

// «В архиве (N)» / «Завершённые (N)» at the bottom, closed by default; open or
// closed is remembered per screen in this browser only. Nothing when empty.
export function collapsedSection({ testid = 'dir-archived', label = 'В архиве', items, storeKey }) {
  if (items.length === 0) return null;
  const details = el('details', { class: 'dir-section', 'data-testid': testid },
    el('summary', { class: 'dir-summary' }, `${label} (${items.length})`),
    el('ul', { class: 'rows' }, items));
  details.open = readOpen(storeKey);
  details.addEventListener('toggle', () => saveOpen(storeKey, details.open));
  return details;
}

export function emptyNote(text = 'Пока пусто') {
  return el('p', { class: 'stub-note dir-empty', 'data-testid': 'dir-empty' }, text);
}

// A screen opened by an address whose row is gone (plan 2.1): header and one phrase.
export function notFoundScreen(view, title, href) {
  view.replaceChildren(formHead(title, { href }), emptyNote('Не найдено'));
}

export function dirRow({ table, row, sub = '', onClick, archived = false }) {
  return el('li', {}, el('button', {
    class: `row row-button dir-row${archived ? ' archived' : ''}`,
    type: 'button',
    'data-testid': table === 'purposes' ? 'purpose-row' : 'dir-row',
    'data-id': row.id,
    'data-name': row.name,
    onClick,
  }, el('span', { class: 'row-main' },
    el('span', { class: 'row-title' }, row.name),
    sub && el('span', { class: 'row-sub' }, sub))));
}

// Openings of a wallet ------------------------------------------------------------------

// Live «Начальный остаток» records of a wallet, oldest first. Found through the two
// opening categories, so a wallet with years of records is not read whole. One
// equals() per category: anyOf() walks the index with a cursor, ~0.4 s in WebKit with
// 50 000 records even for a few rows (stage-2 Test phase).
async function walletOpenings(walletId) {
  const ids = await db.categories.where('code').equals('opening').primaryKeys();
  const lists = await Promise.all(ids.map((id) => db.records.where('category_id').equals(id)
    .filter((record) => record.wallet_id === walletId && !record.deleted_at).toArray()));
  return lists.flat().sort((a, b) => a.date.localeCompare(b.date) || a.number - b.number);
}

// One line per record, never summed (invariant 9).
function openingText(wallet, record) {
  const date = `от ${formatDate(record.date)}`;
  const amount = formatMoney(record.amount, record.currency);
  if (record.kind === 'out') {
    if (wallet.boss) return `Должны шефу ${amount} ${date}`;
    if (wallet.kind === 'person') return `Потрачено своих ${amount} ${date}`;
    return `${formatMoney(-record.amount, record.currency)} ${date}`;
  }
  if (wallet.boss && record.amount > 0) return `Шеф должен ${amount} ${date}`;
  return `${amount} ${date}`;
}

// The opening sheet of builder D, loaded only when needed (cross-wave rule of the
// plan). → OpeningDraft[] («Готово»), [] («Без остатка»), undefined (closed).
async function askOpenings(wallet, exclude = []) {
  if (exclude.length >= CURRENCIES.length) return [];
  const [{ openOpeningSheet }, settings, rates] = await Promise.all([
    import('../ui/opening.js'), getSettings(), db.rates.toArray(),
  ]);
  return openOpeningSheet({
    wallet: { name: wallet.name, kind: wallet.kind, boss: Boolean(wallet.boss) },
    lines: [],
    startDate: settings?.start_date ?? todayIso(),
    rates,
    exclude,
  });
}

// Order -------------------------------------------------------------------------------

// Where a wallet or category stands among the rows it is ordered with (dict.js
// moveEntry): active rows of its kind, without «Шеф» and service categories.
export async function orderPlace(table, row) {
  if (row.archived || (table === 'wallets' && row.boss) || (table === 'categories' && SERVICE_CATEGORY_CODES.includes(row.code))) return null;
  const rows = await db.table(table).where('kind').equals(row.kind).toArray();
  const group = rows
    .filter((other) => !other.archived && (table === 'wallets' ? !other.boss : !SERVICE_CATEGORY_CODES.includes(other.code)))
    .sort(byPosition);
  return { index: group.findIndex((other) => other.id === row.id), size: group.length };
}

// Undo of «В архив» for ordered rows: back from the archive (it lands at the end) and
// up to the place it had.
async function unarchiveInPlace(table, row, place) {
  await unarchiveEntry(table, row.id);
  if (!place) return;
  const now = await orderPlace(table, { ...row, archived: false });
  for (let step = now?.index ?? 0; step > place.index; step -= 1) await moveEntry(table, row.id, -1);
}

// Flows shared by the row card and the screens ---------------------------------------

const ARCHIVE_TEXT = { objects: 'Объект завершён' };

// Rename: the sheet opens before any await, so iOS shows the keyboard (the tap is
// still the user's). Undo renames back.
export async function renameFlow(table, row) {
  const name = await openNameSheet({
    title: 'Переименовать',
    value: row.name,
    maxLength: nameLimit(table),
    check: nameCheck(table, scopeRows(table, row), { selfId: row.id }),
  });
  if (!name || name === row.name) return;
  await renameEntry(table, row.id, name);
  refreshActive();
  // A car's title may have followed its name: the undo puts the old title back as well.
  const options = table === 'wallets' && row.kind === 'car' && row.car ? { carTitle: row.car.title ?? null } : {};
  toast('Переименовано', {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await renameEntry(table, row.id, row.name, options);
      refreshActive();
    }),
  });
}

export async function archiveFlow(table, row) {
  const place = table === 'wallets' || table === 'categories' ? await orderPlace(table, row) : null;
  if (table === 'objects') await finishObject(row.id);
  else await archiveEntry(table, row.id);
  refreshActive();
  toast(`${ARCHIVE_TEXT[table] ?? 'В архиве'}: «${row.name}»`, {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      if (table === 'objects') await reopenObject(row.id);
      else await unarchiveInPlace(table, row, place);
      refreshActive();
    }),
  });
}

export async function unarchiveFlow(table, row) {
  if (table === 'objects') await reopenObject(row.id);
  else await unarchiveEntry(table, row.id);
  refreshActive();
  toast(table === 'objects' ? `Снова в работе: «${row.name}»` : `Вернули из архива: «${row.name}»`);
}

// «Объединить с…» (SPEC §8.3, plan 2.9): pick the main row, confirm (it cannot be
// undone, so a question instead of «Отменить»), merge. items: the picker rows of the
// active rows it can go into, read with the card so the picker opens in the tap.
async function mergeFlow(table, row, items) {
  const intoId = await openPicker({ title: 'Объединить с…', items });
  const into = items.find((item) => item.id === intoId);
  if (!into) return;
  // Two кто: the advance the merge makes new or deeper goes into the question and the toast.
  const [usage, warnings] = await Promise.all([
    whereUsed(table, row.id),
    table === 'parties' ? mergeWarnings(row.id, into.id) : [],
  ]);
  const confirmed = await confirmSheet({
    title: 'Объединить?',
    message: mergeConfirmText(row.name, into.label, usage.records, warnings.map((warning) => warning.message)),
    confirmLabel: 'Объединить',
    cancelLabel: 'Отмена',
  });
  if (!confirmed) return;
  await mergeEntry(table, row.id, into.id);
  refreshActive();
  toast(warningToast(`Объединено: «${row.name}» → «${into.label}»`, warnings));
}

// The rows a row can be merged into: active rows of its scope (кто, метки — the whole
// list; «за что» — its category), without itself. Aliases let the picker find a row
// by a name merged into it earlier.
async function mergeTargets(table, row) {
  if (!isMergeable(table, row)) return [];
  const rows = await scopeRows(table, row);
  return rows
    .filter((other) => other.id !== row.id && !isArchived(table, other))
    .sort(byName)
    .map((other) => ({ id: other.id, label: other.name, aliases: other.aliases ?? [] }));
}

// Delete an unused row; undo puts the same row back (with a category's «за что»).
// after: what to do once it is gone (the category screen goes back to the list).
export async function deleteFlow(table, row, { after = null } = {}) {
  const deleted = await deleteEntry(table, row.id);
  if (after) after();
  else refreshActive();
  toast(`Удалено: «${row.name}»`, {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await restoreEntry(table, deleted);
      refreshActive();
    }),
  });
}

// Add with the name sheet; the name sheet opens before any await (iOS keyboard).
// → the row, or undefined when nothing was added.
export async function addFlow(table, { title, fields = {}, scope = fields }) {
  const name = await openNameSheet({
    title,
    maxLength: nameLimit(table),
    submitLabel: 'Добавить',
    check: nameCheck(table, scopeRows(table, scope)),
  });
  if (!name) return undefined;
  const { row, revived } = await addEntry(table, { ...fields, name });
  refreshActive();
  toast(revived ? `Вернули из архива: «${row.name}»` : `Добавлено: «${row.name}»`);
  return row;
}

// A wallet or person: name, then the opening sheet. Closing that sheet adds nothing,
// «Без остатка» adds without an opening. A name of an archived wallet brings it back.
async function addWalletFlow({ kind, boss = false, title, value = '' }) {
  const rows = scopeRows('wallets');
  const name = await openNameSheet({ title, value, submitLabel: 'Дальше', check: nameCheck('wallets', rows, { wallet: { kind, boss } }) });
  if (!name) return;
  const { same } = findSimilar(await rows, name);
  if (same && !isArchived('wallets', same)) {
    toast(NAME_TAKEN);
    return;
  }
  if (same && archivedElsewhere(same, { kind, boss })) {
    toast(archivedElsewhereText(same));
    return;
  }
  const exclude = same ? [...new Set((await walletOpenings(same.id)).map((record) => record.currency))] : [];
  const openings = await askOpenings(same ?? { name, kind, boss }, exclude);
  if (openings === undefined) return;
  const { row, revived } = await addWallet({ name, kind, boss }, openings);
  refreshActive();
  toast(revived ? `Вернули из архива: «${row.name}»` : `Добавлено: «${row.name}»`);
}

async function addOpeningFlow(wallet, exclude) {
  const openings = await askOpenings(wallet, exclude);
  if (!openings?.length) return;
  await addOpenings(wallet.id, openings);
  refreshActive();
  toast('Остаток добавлен');
}

async function editTextFlow(table, row, { field, title, placeholder, maxLength, inputMode = 'text' }) {
  const value = await openNameSheet({
    title, value: row[field] ?? '', placeholder, maxLength, inputMode, allowEmpty: true,
  });
  if (value === undefined || value === (row[field] ?? '')) return;
  await updateEntry(table, row.id, { [field]: value });
  refreshActive();
  toast('Сохранено');
}

async function editCurrencyFlow(row) {
  const code = await openPicker({
    title: 'Валюта по умолчанию',
    items: CURRENCIES.map((currency) => ({ id: currency.code, label: currencyLabel(currency.code) })),
    selectedId: row.currency,
  });
  if (!code || code === row.currency) return;
  await updateEntry('wallets', row.id, { currency: code });
  refreshActive();
  toast('Сохранено');
}

const UNIT_TESTIDS = { null: 'unit-none', 'м³': 'unit-m3', т: 'unit-t', шт: 'unit-pcs' };

async function editUnitFlow(row) {
  const unit = await openOptionsSheet({
    title: 'Единица',
    value: row.unit ?? null,
    options: UNITS.map((value) => ({ value, label: value ?? 'нет', testid: UNIT_TESTIDS[value] })),
  });
  if (unit === undefined || unit === (row.unit ?? null)) return;
  await updateEntry('purposes', row.id, { unit });
  refreshActive();
  toast('Сохранено');
}

// Cars (SPEC §8.3 «Машины в справочниках») ------------------------------------------

const isCarRow = (table, row) => table === 'wallets' && row?.kind === 'car';
const NO_CAR_OBJECT = 'объект не выбран';

// The object of a car in words: «Север», «Север · завершён», '' when none.
function carObjectText(row, objectById) {
  const object = objectById.get(row.car?.object_id ?? null);
  if (!object) return '';
  return object.status === 'done' ? `${object.name} · завершён` : object.name;
}

// «Похоже на» rows, the closest first (one name starts with the other), as in the form.
function similarRows(rows, name) {
  const target = normalizeName(name);
  const close = (row) => [row.norm ?? normalizeName(row.name), ...(row.aliases ?? []).map(normalizeName)]
    .some((value) => value && (value.startsWith(target) || target.startsWith(value)));
  return findSimilar([...rows.filter(close), ...rows.filter((row) => !close(row))], name).similar;
}

// «Добавить объект «…»» of the picker: written at once by dict.js, as in the form
// (SPEC §6.2 «Добавить сразу»). → id | { error } | undefined
async function addObjectInline(name) {
  try {
    const { row } = await addFromForm('objects', { name });
    return row.id;
  } catch (error) {
    if (error instanceof LedgerError && error.code !== 'write-failed') return { error: error.message };
    showError(error);
    return undefined;
  }
}

// «Объект машины»: the choices of the form's step (new-record.js addCarInline) — the
// objects in work, then the finished ones (chosen as they are, never reopened), and
// «Добавить объект «…»». objects: read before the tap, so the picker opens in it.
// → the object id, or null when closed.
function pickCarObject(objects, selectedId = null) {
  const active = objects.filter((row) => row.status !== 'done').sort(byPosition);
  const done = objects.filter((row) => row.status === 'done').sort(byPosition);
  const items = [
    ...active.map((row) => ({ id: row.id, label: row.name })),
    ...done.map((row) => ({ id: row.id, label: row.name, group: 'Завершённые' })),
  ];
  return openPicker({
    title: 'Объект машины',
    items,
    selectedId,
    creates: [{ label: 'Добавить объект', testid: 'picker-create', run: (name) => addObjectInline(name) }],
    createCheck: (name) => (name.length > LIMITS.name ? { error: `Не длиннее ${LIMITS.name} знаков` } : null),
    similar: (name) => similarRows(active, name).map((row) => ({ id: row.id, label: row.name })),
  }).then((id) => (typeof id === 'string' && id ? id : null));
}

// Change the object of a car: the car and the records that follow it, at once and with
// «Отменить» (dict.setCarObject); the same object writes nothing.
async function carObjectFlow(row, objects) {
  const objectId = await pickCarObject(objects, row.car?.object_id ?? null);
  if (!objectId || objectId === (row.car?.object_id ?? null)) return;
  const change = await setCarObject(row.id, objectId);
  refreshActive();
  if (!change.changed) return;
  toast(`Объект машины: «${change.object.name}»${carMovedText(change.moved)}`, {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await undoCarObject(change);
      refreshActive();
    }),
  });
}

const cleanText = (value) => String(value ?? '').trim();
// dict.js limits of the car card's texts (plan §3.4).
const CAR_APARTMENT_MAX = 20;
const CAR_PLATE_MAX = 40;
const CAR_LOCATION_MAX = 60;

// «Квартира», «VIN / номер» of a car (stage 6): a text in row.car through dict.updateEntry;
// «Отменить» writes the old value back the same way (plan §3.4).
async function editCarTextFlow(row, { field, title, maxLength }) {
  const before = row.car?.[field] ?? '';
  const value = await openNameSheet({
    title, value: before, placeholder: title, maxLength, allowEmpty: true,
  });
  if (value === undefined || value === before) return;
  await updateEntry('wallets', row.id, { [field]: value });
  refreshActive();
  toast('Сохранено', {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await updateEntry('wallets', row.id, { [field]: before });
      refreshActive();
    }),
  });
}

const LOCATION_PRESETS = [
  { place: 'У распорядителя', testid: 'location-keeper' },
  { place: 'У шефа', testid: 'location-boss' },
];
const LOCATION_OTHER = Symbol('other');

// «Где стоит» of a car (SPEC §6.4 «Карточка машины», §8.3 «Окно машины на этапе 6»): «У
// распорядителя», «У шефа», the places other cars stand (and stood) at, «Другое…» → a typed
// place, «Не указано» clears it. dict.updateEntry writes it with its audit row; the toast
// «Где стоит: У шефа · Отменить» writes the old place back. cars: the car rows (their
// row.car.location), read before the tap so the sheet opens in it.
export async function carLocationFlow(row, cars = []) {
  const current = row.car?.location ?? '';
  const presets = new Set(LOCATION_PRESETS.map((item) => normalizeName(item.place)));
  const earlier = [...new Set(cars.map((car) => cleanText(car.car?.location)).filter(Boolean))]
    .filter((place) => !presets.has(normalizeName(place)))
    .sort((a, b) => a.localeCompare(b, 'ru'));
  const options = [
    ...LOCATION_PRESETS.map((item) => ({ value: item.place, label: item.place, testid: item.testid })),
    ...earlier.map((place) => ({ value: place, label: place, testid: 'location-place' })),
    { value: LOCATION_OTHER, label: 'Другое…', testid: 'location-other' },
    current && { value: '', label: 'Не указано', testid: 'location-none' },
  ].filter(Boolean);
  let place = await openOptionsSheet({ title: 'Где стоит', options, value: current });
  if (place === LOCATION_OTHER) {
    place = await openNameSheet({
      title: 'Где стоит', value: '', placeholder: 'Где стоит', maxLength: CAR_LOCATION_MAX,
    });
  }
  if (place === undefined || place === current) return;
  await updateEntry('wallets', row.id, { location: place });
  refreshActive();
  toast(`Где стоит: ${place || 'не указано'}`, {
    actionLabel: 'Отменить',
    onAction: () => attempt(async () => {
      await updateEntry('wallets', row.id, { location: current });
      refreshActive();
    }),
  });
}

// «Полное название»: what the form's car picker shows. Empty → the name.
async function editCarTitleFlow(row) {
  const cars = scopeRows('wallets', { kind: 'car' });
  const current = row.car?.title || row.name;
  const value = await openNameSheet({
    title: 'Полное название',
    value: current,
    placeholder: row.name,
    maxLength: LIMITS.name,
    allowEmpty: true,
    check: (title) => cars.then((rows) => {
      const twin = carTitleTwin(rows, title, row);
      return twin ? { error: carTitleTakenText(twin) } : {};
    }),
  });
  if (value === undefined || (value || row.name) === current) return;
  await updateEntry('wallets', row.id, { title: value });
  refreshActive();
  toast('Сохранено');
}

// «+ Новая машина»: the name, then «Объект машины» (closed → no car), then dict.addCar
// (currency: its default, сом). The name of an active car is refused; of an archived
// one brings it back (with its own object — no picker — when it has one; one without an
// object gets the chosen one, and its records without an object follow it).
async function addCarFlow() {
  const rows = scopeRows('wallets', { kind: 'car' });
  const objects = db.objects.toArray();
  const name = await openNameSheet({
    title: 'Новая машина', maxLength: LIMITS.name, submitLabel: 'Дальше', check: nameCheck('wallets', rows),
  });
  if (!name) return;
  const { same } = findSimilar((await rows).map(carNames), name);
  if (same && !same.archived) {
    toast(NAME_TAKEN);
    return;
  }
  let objectId = null;
  if (!same?.car?.object_id) {
    objectId = await pickCarObject(await objects);
    if (!objectId) return;
  }
  const { row, taken, revived, moved } = await addCar({ name, object_id: objectId });
  refreshActive();
  if (taken) toast(NAME_TAKEN);
  else toast(revived ? `Возвращено из архива: «${row.name}»${carMovedText(moved)}` : `Добавлено: «${row.name}»`);
}

// The row card (plan 2.5) -----------------------------------------------------------

async function cardData(table, id) {
  const row = await db.table(table).get(id);
  if (!row) return null;
  const deletable = isDeletable(table, row) && !(table === 'objects' && row.is_general);
  const usage = deletable ? await whereUsed(table, id) : null;
  const car = isCarRow(table, row);
  // A car has no openings (debts.js: a car wallet's balance has no opening rule).
  const openings = table === 'wallets' && !car ? await walletOpenings(id) : [];
  const place = table === 'wallets' ? await orderPlace(table, row) : null;
  const mergeItems = await mergeTargets(table, row);
  // A car: the objects for its fact and the «Объект машины» picker (opened in the tap), and
  // the places of all cars for «Где стоит».
  const objects = car ? await db.objects.toArray() : [];
  const cars = car ? await db.wallets.where('kind').equals('car').toArray() : [];
  return { row, deletable, usage, openings, place, mergeItems, objects, cars };
}

function fact(label, value, { action = null, onClick = null, testid = null } = {}) {
  const body = [el('span', { class: 'entry-fact-label' }, label), el('span', { class: 'entry-fact-value' }, value)];
  if (!onClick) return el('div', { class: 'entry-fact', 'data-testid': testid }, ...body);
  return el('button', {
    class: 'entry-fact entry-fact-button', type: 'button', 'data-action': action, 'data-testid': testid, onClick,
  }, ...body);
}

function actionButton(action, label, onClick, { danger = false } = {}) {
  return el('button', {
    class: `list-action entry-action${danger ? ' danger' : ''}`, type: 'button', 'data-action': action, onClick,
  }, label);
}

const empty = (text) => el('span', { class: 'entry-empty' }, text);

function cardContent(table, data, { sheet, refill, cardLink = true }) {
  const { row, deletable, usage, openings, place, mergeItems, objects, cars } = data;
  const archived = isArchived(table, row);
  const car = isCarRow(table, row);
  const locked = isLocked(table, row);
  // A choice that opens another sheet: this one closes first, in the same tap.
  const then = (flow) => () => {
    sheet.close();
    attempt(flow);
  };
  const intro = [];
  const facts = [];
  const actions = [];
  const notes = [];

  if (car) {
    const objectById = new Map(objects.map((object) => [object.id, object]));
    facts.push(fact('Объект машины', carObjectText(row, objectById) || empty('не выбран'), {
      action: 'edit-car-object', testid: 'card-car-object', onClick: then(() => carObjectFlow(row, objects)),
    }));
    facts.push(fact('Полное название', row.car?.title || row.name, {
      action: 'edit-car-title', testid: 'card-car-title', onClick: then(() => editCarTitleFlow(row)),
    }));
    facts.push(fact('Квартира', row.car?.apartment || empty('нет'), {
      action: 'edit-car-apartment',
      testid: 'entry-car-apartment',
      onClick: then(() => editCarTextFlow(row, { field: 'apartment', title: 'Квартира', maxLength: CAR_APARTMENT_MAX })),
    }));
    facts.push(fact('VIN / номер', row.car?.plate_vin || empty('нет'), {
      action: 'edit-car-plate',
      testid: 'entry-car-plate',
      onClick: then(() => editCarTextFlow(row, { field: 'plate_vin', title: 'VIN / номер', maxLength: CAR_PLATE_MAX })),
    }));
    facts.push(fact('Где стоит', row.car?.location || empty('не указано'), {
      action: 'edit-car-location', testid: 'entry-car-location', onClick: then(() => carLocationFlow(row, cars)),
    }));
    facts.push(fact('Заметка', row.note || empty('нет'), {
      action: 'edit-note',
      onClick: then(() => editTextFlow(table, row, { field: 'note', title: 'Заметка', placeholder: 'Заметка', maxLength: LIMITS.note })),
    }));
  } else if (table === 'wallets') {
    if (row.boss) intro.push(el('p', { class: 'entry-note' }, BOSS_NOTE));
    facts.push(fact('Валюта по умолчанию', currencyLabel(row.currency).toLowerCase(), {
      action: 'edit-currency', onClick: then(() => editCurrencyFlow(row)),
    }));
    facts.push(openings.length === 0
      ? fact('Начальный остаток', empty('нет'), { testid: 'card-openings' })
      : el('div', { class: 'entry-fact entry-openings', 'data-testid': 'card-openings' },
        el('span', { class: 'entry-fact-label' }, 'Начальный остаток'),
        el('ul', { class: 'entry-opening-list' }, openings.map((record) => el('li', { 'data-testid': 'card-opening' }, openingText(row, record))))));
  } else if (table === 'parties') {
    facts.push(fact('Телефон', row.phone || empty('нет'), {
      action: 'edit-phone',
      onClick: then(() => editTextFlow(table, row, {
        field: 'phone', title: 'Телефон', placeholder: 'Телефон', maxLength: LIMITS.phone, inputMode: 'tel',
      })),
    }));
    facts.push(fact('Заметка', row.note || empty('нет'), {
      action: 'edit-note',
      onClick: then(() => editTextFlow(table, row, { field: 'note', title: 'Заметка', placeholder: 'Заметка', maxLength: LIMITS.note })),
    }));
  } else if (table === 'objects' && !row.is_general) {
    facts.push(fact('Заметка', row.note || empty('нет'), {
      action: 'edit-note',
      onClick: then(() => editTextFlow(table, row, { field: 'note', title: 'Заметка', placeholder: 'Заметка', maxLength: LIMITS.note })),
    }));
  } else if (table === 'purposes' && !locked) {
    facts.push(fact('Единица', row.unit ?? empty('нет'), { action: 'edit-unit', onClick: then(() => editUnitFlow(row)) }));
  }

  actions.push(actionButton('rename', 'Переименовать', then(() => renameFlow(table, row))));
  if (mergeItems.length > 0) actions.push(actionButton('merge', 'Объединить с…', then(() => mergeFlow(table, row, mergeItems))));

  if (table === 'wallets' && !car && !archived) {
    const have = [...new Set(openings.map((record) => record.currency))];
    if (have.length < CURRENCIES.length) {
      actions.push(actionButton('add-opening', 'Добавить начальный остаток', then(() => addOpeningFlow(row, have))));
    }
  }

  // «Выше» / «Ниже» keep the card open: the order may need several steps.
  if (place) {
    const move = (delta) => () => attempt(async () => {
      await moveEntry(table, row.id, delta);
      refreshActive();
      await refill();
    });
    if (place.index > 0) actions.push(actionButton('move-up', 'Выше', move(-1)));
    if (place.index < place.size - 1) actions.push(actionButton('move-down', 'Ниже', move(1)));
  }

  if (table === 'objects') {
    if (!row.is_general) {
      actions.push(archived
        ? actionButton('reopen', 'Вернуть в работу', then(() => unarchiveFlow(table, row)))
        : actionButton('finish', 'Завершить', then(() => archiveFlow(table, row))));
    }
  } else if (!locked) {
    actions.push(archived
      ? actionButton('unarchive', 'Вернуть из архива', then(() => unarchiveFlow(table, row)))
      : actionButton('archive', 'В архив', then(() => archiveFlow(table, row))));
  }

  if (deletable && usage.total === 0) {
    actions.push(actionButton('delete', 'Удалить', then(() => deleteFlow(table, row)), { danger: true }));
  } else if (deletable) {
    const way = table === 'objects' ? 'можно завершить' : 'можно убрать в архив';
    notes.push(el('p', { class: 'entry-note', 'data-testid': 'where-used' }, `${usage.text} — удалить нельзя, ${way}`));
  }
  if (locked) notes.push(el('p', { class: 'entry-note' }, ONLY_RENAME));
  else if (!deletable) notes.push(el('p', { class: 'entry-note', 'data-testid': 'protected-note' }, PROTECTED_NOTE));

  // «Карточка ›» (stage 5, plan §5.4): wallets, people and parties; a car its car card
  // (stage 6, D14) — not in the window opened from that card (cardLink false).
  const cardPath = cardLink ? entryCardPath(table, row) : null;
  return [
    cardPath && el('div', { class: 'entry-list' }, el('button', {
      class: 'list-action entry-action', type: 'button', 'data-testid': 'entry-open-card', onClick: () => { sheet.close(); navigate(cardPath); },
    }, 'Карточка ›')),
    ...intro,
    facts.length > 0 && el('div', { class: 'entry-list' }, facts),
    el('div', { class: 'entry-list' }, actions),
    ...notes,
  ];
}

let cardOpening = false;

// The card of one row: facts, then what can be done with it. Data is read before the
// sheet opens, so the sheet appears whole; a second tap meanwhile is ignored. cardLink:
// false hides «Карточка ›» (the window opened from that card, «Карточка машины»).
export async function openEntryCard(table, row, { cardLink = true } = {}) {
  if (cardOpening) return;
  cardOpening = true;
  let data;
  try {
    data = await cardData(table, row.id);
  } finally {
    cardOpening = false;
  }
  if (!data) {
    toast('Не найдено');
    refreshActive();
    return;
  }
  const body = el('div', { class: 'edit-sheet entry-card', 'data-testid': 'entry-card' });
  const sheet = openSheet({ title: data.row.name, body });
  const fill = (next) => body.replaceChildren(...cardContent(table, next, { sheet, refill, cardLink }).filter(Boolean));
  async function refill() {
    const next = await cardData(table, row.id);
    if (next) fill(next);
    else sheet.close();
  }
  fill(data);
}

// The list screens ------------------------------------------------------------------

const walletSub = (row) => `по умолчанию: ${currencyLabel(row.currency).split(',')[0].toLowerCase()}`;

const SCREENS = {
  wallets: {
    route: '/dir/wallets',
    title: 'Кошельки',
    table: 'wallets',
    add: 'Новый кошелёк',
    run: () => addWalletFlow({ kind: 'money', title: 'Новый кошелёк' }),
    async load() {
      const rows = await db.wallets.where('kind').equals('money').toArray();
      return { active: rows.filter((row) => !row.archived).sort(byPosition), archived: rows.filter((row) => row.archived).sort(byName) };
    },
    sub: walletSub,
  },
  people: {
    route: '/dir/people',
    title: 'Люди',
    table: 'wallets',
    add: 'Новый человек',
    run: () => addWalletFlow({ kind: 'person', title: 'Новый человек' }),
    async load() {
      const rows = await db.wallets.where('kind').equals('person').toArray();
      const active = rows.filter((row) => !row.archived).sort((a, b) => Number(b.boss) - Number(a.boss) || byPosition(a, b));
      return { active, archived: rows.filter((row) => row.archived).sort(byName), noBoss: !rows.some((row) => row.boss) };
    },
    sub: (row) => (row.boss ? 'Личные деньги шефа, вне денег компании' : ''),
  },
  parties: {
    route: '/dir/parties',
    title: 'Кому и от кого',
    table: 'parties',
    add: 'Новый контрагент',
    search: true,
    run: () => addFlow('parties', { title: 'Новый контрагент' }),
    async load() {
      const rows = await db.parties.toArray();
      return { active: rows.filter((row) => !row.archived).sort(byName), archived: rows.filter((row) => row.archived).sort(byName) };
    },
    sub: (row) => row.phone ?? '',
  },
  objects: {
    route: '/dir/objects',
    title: 'Объекты',
    table: 'objects',
    add: 'Новый объект',
    run: () => addFlow('objects', { title: 'Новый объект' }),
    async load() {
      const rows = await db.objects.toArray();
      const active = rows.filter((row) => row.status !== 'done').sort((a, b) => Number(Boolean(b.is_general)) - Number(Boolean(a.is_general)) || byName(a, b));
      return { active, archived: rows.filter((row) => row.status === 'done').sort(byName) };
    },
    sub: (row) => row.note ?? '',
    archivedLabel: 'Завершённые',
    archivedTestid: 'dir-done',
  },
  // In the order of the form's car chips (new-record.js refs.cars); under the name — its object.
  cars: {
    route: '/dir/cars',
    title: 'Машины',
    table: 'wallets',
    add: 'Новая машина',
    run: () => addCarFlow(),
    async load() {
      const [rows, objects] = await Promise.all([db.wallets.where('kind').equals('car').toArray(), db.objects.toArray()]);
      return {
        active: rows.filter((row) => !row.archived).sort(byPosition),
        archived: rows.filter((row) => row.archived).sort(byName),
        objectById: new Map(objects.map((object) => [object.id, object])),
      };
    },
    sub: (row, data) => carObjectText(row, data.objectById) || NO_CAR_OBJECT,
  },
  tags: {
    route: '/dir/tags',
    title: 'Метки',
    table: 'tags',
    add: 'Новая метка',
    run: () => addFlow('tags', { title: 'Новая метка' }),
    async load() {
      const rows = await db.tags.toArray();
      return { active: rows.filter((row) => !row.archived).sort(byName), archived: rows.filter((row) => row.archived).sort(byName) };
    },
    sub: () => '',
  },
};

// Кто is searched by name, phone and the names merged into it (dict.matchesSearch).
const matches = matchesSearch;

function renderDirectory(key, { view, params, isCurrent }) {
  const spec = SCREENS[key];
  // Before any await: the label of «+» is right the moment the screen shows.
  setPlusAction({ label: spec.add, run: () => attempt(spec.run) });
  const body = el('div', { class: 'dir-body' });
  let data = null;
  let query = params.get('q') ?? '';
  let loads = 0;

  const open = (row) => () => attempt(() => openEntryCard(spec.table, row));
  const row = (item, archived = false) => dirRow({
    table: spec.table, row: item, sub: spec.sub(item, data), archived, onClick: open(item),
  });

  function draw() {
    const needle = normalizeName(query);
    const active = data.active.filter((item) => matches(item, needle));
    const archived = data.archived.filter((item) => matches(item, needle));
    const items = active.map((item) => row(item));
    if (data.noBoss) {
      items.unshift(el('li', {}, el('button', {
        class: 'row row-button dir-add-boss',
        type: 'button',
        'data-action': 'add-boss',
        onClick: () => attempt(() => addWalletFlow({ kind: 'person', boss: true, title: 'Добавить „Шеф“', value: 'Шеф' })),
      }, el('span', { class: 'row-title' }, 'Добавить „Шеф“'))));
    }
    const nothing = needle ? 'Ничего не найдено' : 'Пока пусто';
    body.replaceChildren(...[
      items.length > 0 ? el('section', { class: 'card' }, el('ul', { class: 'rows' }, items)) : emptyNote(nothing),
      collapsedSection({
        testid: spec.archivedTestid,
        label: spec.archivedLabel,
        items: archived.map((item) => row(item, true)),
        storeKey: spec.route,
      }),
    ].filter(Boolean));
  }

  async function load() {
    const thisLoad = ++loads;
    const next = await spec.load();
    if (!isCurrent() || thisLoad !== loads) return;
    data = next;
    draw();
  }

  trackScreen({ refresh: () => (isCurrent() ? load().catch(showError) : undefined) });

  let search = null;
  if (spec.search) {
    search = el('input', {
      class: 'input dir-search',
      type: 'search',
      placeholder: 'Найти',
      value: query,
      autocomplete: 'off',
      enterKeyHint: 'search',
      'aria-label': 'Найти',
      'data-testid': 'dir-search',
      onInput: () => {
        query = search.value;
        if (query) params.set('q', query);
        else params.delete('q');
        replaceParams(spec.route, params);
        if (data) draw();
      },
      onKeydown: (event) => {
        if (event.key === 'Enter') search.blur();
      },
    });
  }
  view.replaceChildren(...[formHead(spec.title, { href: '#/more' }), search, body].filter(Boolean));
  load().catch(showError);
}

export function renderWallets(context) {
  renderDirectory('wallets', context);
}

export function renderPeople(context) {
  renderDirectory('people', context);
}

export function renderParties(context) {
  renderDirectory('parties', context);
}

export function renderObjectsDir(context) {
  renderDirectory('objects', context);
}

export function renderTags(context) {
  renderDirectory('tags', context);
}

export function renderCars(context) {
  renderDirectory('cars', context);
}
