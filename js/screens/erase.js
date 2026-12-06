// «Удалить все данные» and «Начать со своими данными» (SPEC §6.5, §10), opened from
// Ещё. Erasing the user's data needs the word and a saved copy; leaving the demo
// needs one confirmation. Both end on the first launch.
import { announceDataReplaced } from '../app-events.js';
import { eraseAllData, needsCopy, prepareBackupFile, shareBackupFile } from '../backup.js';
import { db, getSettings } from '../db.js';
import { confirmSheet } from '../ui/confirm.js';
import { el } from '../ui/dom.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';
import { BUSY_NOTE, PREPARING, failed } from './backup.js';

const WORD = 'УДАЛИТЬ';

export async function openErase() {
  const [settings, count] = await Promise.all([getSettings(), db.records.count()]);
  const copyNeeded = needsCopy(settings);
  let prepared = null;
  let busy = false;

  const input = el('input', {
    class: 'input erase-input',
    type: 'text',
    id: 'erase-word',
    'data-testid': 'erase-word',
    autocapitalize: 'characters',
    autocomplete: 'off',
    enterkeyhint: 'done',
  });
  input.setAttribute('spellcheck', 'false');
  input.setAttribute('autocorrect', 'off');
  const button = el('button', {
    class: 'button button-danger', type: 'button', 'data-action': 'erase-confirm', disabled: true,
  }, 'Удалить');

  const wait = el('p', { class: 'confirm-text', 'data-testid': 'erase-wait', hidden: true }, BUSY_NOTE);

  function update() {
    const waiting = copyNeeded && !prepared;
    const wordOk = input.value.trim().toUpperCase() === WORD;
    button.disabled = busy || waiting || !wordOk;
    button.textContent = busy ? 'Удаляем…' : waiting ? PREPARING : 'Удалить';
    button.setAttribute('aria-busy', String(busy));
    wait.hidden = !busy;
  }

  input.addEventListener('input', update);
  // «Готово» on the keyboard only hides it: erasing takes the button.
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      input.blur();
    }
  });

  const sheet = openSheet({
    title: 'Удалить все данные?',
    body: el('div', { class: 'erase' },
      el('p', { class: 'confirm-text' },
        `С этого телефона удалятся записи (${count}), кошельки, люди, объекты, справочники, курсы и настройки. `
        + 'Вернуть их можно только из бэкапа.'),
      copyNeeded && el('p', { class: 'confirm-text' }, 'Сначала откроется сохранение копии.'),
      el('label', { class: 'field-label erase-label', for: 'erase-word' }, `Введите ${WORD}`),
      input,
      button,
      wait),
  });
  sheet.node.setAttribute('data-testid', 'erase-sheet');

  button.addEventListener('click', async () => {
    if (button.disabled) return;
    busy = true;
    update();
    try {
      // The copy's share starts inside eraseAllData before its first await (iOS).
      const done = await eraseAllData({ saveCopy: copyNeeded ? () => shareBackupFile(prepared) : null });
      if (done.erased) {
        sheet.close();
        announceDataReplaced('/welcome');
        toast('Все данные удалены');
        return;
      }
      toast('Копия не сохранена — данные не удалены');
    } catch (error) {
      failed(error);
    }
    busy = false;
    update();
  });

  if (copyNeeded) {
    prepareBackupFile('erase').then((file) => {
      prepared = file;
      update();
    }, failed);
  }
  update();
}

// Demo data: no word and no copy. Snapshots stay — they may hold the user's own data
// from before a demo file was restored.
export async function openLeaveDemo() {
  const accepted = await confirmSheet({
    title: 'Начать со своими данными?',
    message: 'Демо-данные удалятся, откроется первый запуск.',
    confirmLabel: 'Начать',
    cancelLabel: 'Отмена',
    danger: true,
  });
  if (!accepted) return;
  try {
    const done = await eraseAllData({ keepSnapshots: true });
    // Not demo data after all: nothing is erased without a copy.
    if (done.erased) {
      announceDataReplaced('/welcome');
      toast('Демо-данные удалены');
    } else {
      toast('Копия не сохранена — данные не удалены');
    }
  } catch (error) {
    failed(error);
  }
}
