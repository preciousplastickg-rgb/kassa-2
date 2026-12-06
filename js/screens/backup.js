// «Бэкап и восстановление» (SPEC §10) and the «Пора сделать бэкап» window.
// iOS opens the share menu only right after a tap: the file is built when the screen
// or the window shows, and the tap only shares it (stage 2 plan, 2.8).
import {
  daysSince, formatDateTime, prepareBackupFile, quickBackup, snoozeBackupWindow,
} from '../backup.js';
import { getSettings, nowIso } from '../db.js';
import { formatDate, pluralRu, todayIso } from '../money.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { icon } from '../ui/icons.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';

export const PREPARING = 'Готовим файл…';
// Under a button while the whole database is replaced or erased (restore.js, erase.js).
export const BUSY_NOTE = 'Не закрывайте приложение — это займёт до минуты';
const ONLY_HERE = 'Данные хранятся только на этом телефоне.';

const isBrowserError = (error) => typeof DOMException !== 'undefined' && error instanceof DOMException;

// The toast text of a failure. Browser errors (the share sheet, a very large file)
// carry English text: the user gets plain Russian, the console keeps the original.
export function failureText(error) {
  if (error?.name === 'NotAllowedError') return 'Не получилось открыть «Поделиться» — нажмите ещё раз';
  if (isBrowserError(error)) return 'Не получилось сохранить файл';
  return `Не получилось: ${error?.message ?? error}`;
}

export function failed(error) {
  // A refused share is the browser's answer, not a bug: a warning keeps its text.
  if (isBrowserError(error)) console.warn(error);
  else console.error(error);
  toast(failureText(error));
}

export function daysAgoText(days) {
  if (days === 0) return 'сегодня';
  return `${days} ${pluralRu(days, ['день', 'дня', 'дней'])} назад`;
}

export function renderBackup({ view, isCurrent }) {
  const last = el('p', { class: 'row-title', 'data-testid': 'last-backup' }, ' ');
  const button = el('button', {
    class: 'button button-primary', type: 'button', 'data-action': 'backup-now', disabled: true,
  }, PREPARING);
  let prepared = null;
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    prepared = null;
    button.disabled = true;
    button.textContent = PREPARING;
    const settings = await getSettings();
    if (!isCurrent() || thisLoad !== loads) return;
    last.textContent = settings?.last_backup_at
      ? `Последний бэкап: ${formatDateTime(settings.last_backup_at)}`
      : 'Бэкапа ещё не было';
    const file = await prepareBackupFile('backup');
    if (!isCurrent() || thisLoad !== loads) return;
    prepared = file;
    button.disabled = false;
    button.textContent = 'Сделать бэкап';
  }

  button.addEventListener('click', async () => {
    if (!prepared || button.disabled) return;
    button.disabled = true;
    let saved = false;
    try {
      // The share is the first await of the tap (iOS).
      saved = await quickBackup(prepared);
    } catch (error) {
      failed(error);
    }
    if (saved) {
      toast('Бэкап сохранён');
      // last_backup_at changed: the prepared file is stale.
      if (isCurrent()) load().catch(failed);
    } else {
      button.disabled = false;
    }
  });

  view.replaceChildren(
    formHead('Бэкап и восстановление', { href: '#/more' }),
    el('section', { class: 'card' }, el('div', { class: 'row backup-last' }, el('div', { class: 'row-main' }, last))),
    button,
    el('p', { class: 'stub-note backup-note' },
      `Файл kassa2-backup-ГГГГ-ММ-ДД.json — сохраните его в «Файлы» или отправьте себе. ${ONLY_HERE}`),
    el('section', { class: 'card' },
      el('a', { class: 'row link-row', href: '#/restore', 'data-testid': 'open-restore' },
        el('span', { class: 'row-title' }, 'Восстановить из бэкапа'),
        icon('chevron', 'link-chevron'))),
  );
  load().catch(failed);
}

// The window of SPEC §10, opened by maybeShowBackupWindow() at start. Closing it any
// way but a saved backup snoozes it for an hour. → true when shown.
// Not over a sheet, the install guide or a form the user went into: the window waits
// for the next start.
const busyScreen = () => Boolean(document.querySelector('dialog[open], .install-screen')) || document.body.classList.contains('focused');

export async function openBackupWindow({ settings, now = nowIso() }) {
  // Checked before the file is built too: no reading of every table for nothing.
  if (busyScreen()) return false;
  const prepared = await prepareBackupFile('backup');
  if (busyScreen()) return false;
  const lastAt = settings?.last_backup_at;
  const text = lastAt
    ? `Последний бэкап — ${formatDate(todayIso(new Date(lastAt)))} (${daysAgoText(daysSince(lastAt, now))}). ${ONLY_HERE}`
    : `Бэкапа ещё не было. ${ONLY_HERE}`;
  let saved = false;
  const save = el('button', { class: 'button button-primary', type: 'button', 'data-action': 'backup-window-save' }, 'Сделать бэкап');
  const later = el('button', { class: 'button', type: 'button', 'data-action': 'backup-window-snooze' }, 'Отложить на час');
  const sheet = openSheet({
    title: 'Пора сделать бэкап',
    body: el('div', { class: 'backup-window' }, el('p', { class: 'confirm-text' }, text), el('div', { class: 'backup-window-actions' }, save, later)),
    onClose: () => {
      if (!saved) snoozeBackupWindow();
    },
  });
  sheet.node.setAttribute('data-testid', 'backup-window');
  save.addEventListener('click', async () => {
    save.disabled = true;
    later.disabled = true;
    try {
      saved = await quickBackup(prepared);
    } catch (error) {
      failed(error);
    }
    sheet.close();
    if (saved) toast('Бэкап сохранён');
  });
  later.addEventListener('click', () => sheet.close());
  return true;
}
