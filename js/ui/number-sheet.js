// A number typed with the app's own keypad in a sheet (CLAUDE.md UI: amounts and rates
// without the system keyboard). Resolves to the typed text («87,5»), or undefined when
// closed; callers parse it with parseAmount / parseRate.
import { createKeypad, displayTyped, pressKey } from './keypad.js';
import { el } from './dom.js';
import { openSheet } from './sheet.js';

const SIZE_M = 11; // characters shown, grouping included
const SIZE_S = 15;

export function openNumberSheet({
  title, value = '', decimals = 2, maxWhole = 12, prefix = '', suffix = '', note = null, allowZero = false,
} = {}) {
  return new Promise((resolve) => {
    let typed = String(value ?? '').replace(/[\s  ]/g, '').replace(/\./g, ',');
    const digits = el('span', { class: 'number-digits' });
    const shown = el('div', { class: 'number-value', 'data-testid': 'number-value', 'aria-live': 'polite' },
      prefix && el('span', { class: 'number-affix' }, prefix),
      digits,
      suffix && el('span', { class: 'number-affix number-suffix' }, suffix));
    const save = el('button', {
      class: 'button button-primary number-save', type: 'button', 'data-action': 'number-save', onClick: () => submit(),
    }, 'Готово');

    const isZero = () => /^[0,]*$/.test(typed);
    const ready = () => typed !== '' && (allowZero || !isZero());

    function update() {
      const text = displayTyped(typed);
      digits.textContent = text || '0';
      shown.classList.toggle('empty', text === '');
      shown.classList.toggle('size-m', text.length > SIZE_M && text.length <= SIZE_S);
      shown.classList.toggle('size-s', text.length > SIZE_S);
      save.disabled = !ready();
    }

    function press(key) {
      typed = pressKey(typed, key, { decimals, maxWhole });
      update();
    }

    function submit() {
      if (ready()) sheet.close(typed);
    }

    const sheet = openSheet({
      title,
      onClose: (result) => resolve(typeof result === 'string' ? result : undefined),
      body: el('div', { class: 'number-sheet' },
        shown,
        note && el('p', { class: 'number-note' }, note),
        createKeypad({ onKey: press }),
        save),
    });
    // A hardware keyboard types too (iPad, desktop checks).
    sheet.node.addEventListener('keydown', (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key) || event.key === ',' || event.key === '.' || event.key === 'Backspace') {
        event.preventDefault();
        press(event.key);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    update();
  });
}
