// A name typed in a sheet: add, rename, company, phone, chip label. The line under the
// field says «Похоже на: …» or why the name cannot be saved (SPEC §8.1, §8.3).
// Resolves to the clean name (cleanName), or undefined when closed.
import { cleanName } from '../names.js';
import { el } from './dom.js';
import { openSheet } from './sheet.js';

// check(name) → { error?: string, similar?: string } (or a promise of it): `error` blocks
// «Сохранить», `similar` is an info line («Похоже на: Бетон», «Есть в архиве: …»).
export function openNameSheet({
  title, value = '', placeholder = 'Название', maxLength = 80, submitLabel = 'Сохранить',
  inputMode = 'text', allowEmpty = false, check = null,
} = {}) {
  return new Promise((resolve) => {
    let verdict = { ok: false };
    let asked = 0;
    const input = el('input', {
      class: 'input name-input',
      type: inputMode === 'tel' ? 'tel' : 'text',
      inputMode,
      value: value ?? '',
      placeholder,
      // No maxlength attribute: a pasted or long name is not cut silently, the line
      // under the field says «Не длиннее N знаков» and «Сохранить» waits.
      autocomplete: 'off',
      autocapitalize: inputMode === 'text' ? 'sentences' : 'off',
      enterKeyHint: 'done',
      'aria-label': title,
      'data-testid': 'name-input',
      onInput: () => update(),
      onKeydown: (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        submit();
      },
    });
    const line = el('p', { class: 'name-similar', 'data-testid': 'name-similar', 'aria-live': 'polite' });
    const save = el('button', {
      class: 'button button-primary name-save', type: 'button', 'data-action': 'name-save', onClick: () => submit(),
    }, submitLabel);

    function show(next) {
      verdict = next;
      line.textContent = next.error ?? next.similar ?? '';
      line.classList.toggle('error', Boolean(next.error));
      save.disabled = !next.ok;
    }

    function update() {
      const name = cleanName(input.value);
      const ticket = ++asked;
      if (!name && !allowEmpty) {
        show({ ok: false });
        return;
      }
      if (name.length > maxLength) {
        show({ ok: false, error: `Не длиннее ${maxLength} знаков` });
        return;
      }
      const result = name && check ? check(name) : null;
      const apply = (answer) => {
        if (ticket !== asked) return; // a newer keystroke already answered
        show({ ok: !answer?.error, error: answer?.error ?? null, similar: answer?.similar ?? null });
      };
      if (result && typeof result.then === 'function') {
        save.disabled = true;
        result.then(apply, () => apply({ error: 'Не получилось проверить имя' }));
      } else {
        apply(result);
      }
    }

    function submit() {
      update();
      if (verdict.ok) sheet.close(cleanName(input.value));
    }

    const sheet = openSheet({
      title,
      onClose: (result) => resolve(typeof result === 'string' ? result : undefined),
      body: el('div', { class: 'name-sheet' }, input, line, save),
    });
    update();
    // At its place first: a field focused mid-slide pans the iPhone page (sheet.js).
    sheet.ready();
    input.focus();
    const end = input.value.length;
    try { input.setSelectionRange(end, end); } catch { /* type=tel may refuse selection */ }
  });
}
