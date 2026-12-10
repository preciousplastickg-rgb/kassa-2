// «Восстановление» (SPEC §10): file → checks → summary (it is the confirmation) →
// mandatory copy of the current data → replace in one transaction. Before the first
// launch there is nothing to copy.
import { announceDataReplaced } from '../app-events.js';
import {
  BackupError, backupSummary, formatDateTime, needsCopy, parseBackup, prepareBackupFile, restoreBackup, shareBackupFile,
} from '../backup.js';
import { getSettings } from '../db.js';
import { formatDate } from '../money.js';
import { navigate } from '../nav.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { toast } from '../ui/toast.js';
import { BUSY_NOTE, PREPARING, failed } from './backup.js';
import { setPendingV17 } from './import.js';

function summaryRow(title, value, sub = null) {
  return el('li', { class: 'row row-compact' },
    el('div', { class: 'row-main' }, el('p', { class: 'row-title' }, title), sub && el('p', { class: 'row-sub' }, sub)),
    el('p', { class: 'row-amount' }, String(value)));
}

function summaryCard(data) {
  const summary = backupSummary(data);
  const dates = summary.first_date ? `с ${formatDate(summary.first_date)} по ${formatDate(summary.last_date)}` : null;
  const deleted = summary.deleted > 0 ? `удалённых: ${summary.deleted}` : null;
  const recordsSub = [dates, deleted].filter(Boolean).join(' · ') || null;
  return el('section', { class: 'card', 'data-testid': 'restore-summary' },
    el('div', { class: 'card-head' }, el('h2', {}, 'Что в файле')),
    el('ul', { class: 'rows' },
      summary.company && el('li', { class: 'row row-compact' },
        el('p', { class: 'row-title' }, 'Компания'),
        el('p', { class: 'row-amount summary-company' }, summary.company)),
      summaryRow('Записей', summary.records, recordsSub),
      summaryRow('Кошельков', summary.wallets),
      summaryRow('Людей', summary.people),
      summaryRow('Объектов', summary.objects),
      summaryRow('Кому и от кого', summary.parties),
      summary.created_at && summaryRow('Файл сделан', formatDateTime(summary.created_at))),
    summary.is_demo && el('p', { class: 'card-note summary-demo' }, 'Это демо-данные'));
}

export function renderRestore({ view, isCurrent }) {
  const head = formHead('Восстановление', { href: '#/backup' });
  const error = el('p', { class: 'field-error', 'data-testid': 'restore-error', role: 'alert', hidden: true });
  const result = el('div', { class: 'restore-result' });
  const input = el('input', {
    class: 'file-input', type: 'file', accept: '.json,application/json', 'data-testid': 'restore-file',
  });
  const pick = el('label', { class: 'button button-primary restore-pick' }, 'Выбрать файл', input);
  let picks = 0;

  // Before the first launch back leads to the welcome screen.
  getSettings().then((settings) => {
    if (isCurrent() && !settings?.started) head.querySelector('[data-back]')?.setAttribute('href', '#/welcome');
  }).catch(failed);

  function showError(message) {
    error.textContent = message;
    error.hidden = false;
    result.replaceChildren();
    pick.classList.add('button-primary');
  }

  async function showSummary(data, thisPick) {
    const settings = await getSettings();
    if (!isCurrent() || thisPick !== picks) return;
    const copyNeeded = needsCopy(settings);
    let prepared = null;
    let busy = false;
    const apply = el('button', {
      class: 'button button-primary', type: 'button', 'data-action': 'restore-apply', disabled: true,
    }, PREPARING);
    // A restore of 50 000 records takes many seconds: the button and a line say so,
    // so the page does not look frozen and the app is not closed half-way.
    const wait = el('p', { class: 'stub-note', 'data-testid': 'restore-wait', hidden: true }, BUSY_NOTE);
    const update = () => {
      const waiting = copyNeeded && !prepared;
      apply.disabled = busy || waiting;
      apply.textContent = busy ? 'Восстанавливаем…' : waiting ? PREPARING : copyNeeded ? 'Сохранить копию и восстановить' : 'Восстановить';
      apply.setAttribute('aria-busy', String(busy));
      wait.hidden = !busy;
    };
    apply.addEventListener('click', async () => {
      if (apply.disabled) return;
      busy = true;
      update();
      try {
        // The copy's share starts inside restoreBackup before its first await (iOS).
        const done = await restoreBackup(data, { saveCopy: copyNeeded ? () => shareBackupFile(prepared) : null });
        if (!done.restored) {
          toast('Копия не сохранена — данные не заменены');
        } else {
          announceDataReplaced('/');
          toast('Данные восстановлены');
          return;
        }
      } catch (failure) {
        failed(failure);
      }
      busy = false;
      if (isCurrent()) update();
    });
    pick.classList.remove('button-primary');
    result.replaceChildren(
      summaryCard(data),
      copyNeeded && el('p', { class: 'stub-note' }, 'Сначала сохраните копию текущих данных — без неё ничего не заменится.'),
      apply,
      wait,
    );
    update();
    // On a short screen the summary pushes the button down: bring it into view.
    apply.scrollIntoView({ block: 'nearest' });
    if (copyNeeded) {
      const file = await prepareBackupFile('restore');
      if (!isCurrent() || thisPick !== picks) return;
      prepared = file;
      update();
    }
  }

  input.addEventListener('change', async () => {
    const [file] = input.files ?? [];
    if (!file) return;
    const thisPick = ++picks;
    // A new file hides what the previous one showed.
    error.hidden = true;
    result.replaceChildren();
    let data;
    let text = null;
    try {
      text = await file.text();
      data = parseBackup(text);
    } catch (failure) {
      if (thisPick !== picks || !isCurrent()) return;
      if (failure instanceof BackupError && failure.code === 'v17') {
        // A «Касса стройки» 1.7.x file goes to the transfer (SPEC §10, §11).
        setPendingV17(text);
        navigate('/import?source=file', { replace: true });
      } else if (failure instanceof BackupError) showError(failure.message);
      else showError('Файл повреждён или это не бэкап');
      return;
    } finally {
      // The same file can be chosen again.
      input.value = '';
    }
    if (thisPick !== picks || !isCurrent()) return;
    await showSummary(data, thisPick).catch(failed);
  });

  view.replaceChildren(
    head,
    el('p', { class: 'stub-note' }, 'Выберите файл kassa2-backup-…json. Все данные на этом телефоне заменятся данными из файла.'),
    pick,
    error,
    result,
  );
}
