// The app's own number pad (SPEC §6.2, CLAUDE.md UI): amounts are typed without the
// system keyboard. pressKey is the pure rule of typing, createKeypad the 3×4 keys.
import { el } from './dom.js';

const NBSP = '\u00A0';
export const MAX_WHOLE_DIGITS = 12; // 999 999 999 999,99 still fits a safe integer
export const BACKSPACE = '⌫';

// One key pressed over the typed text; returns the new text. The text holds only
// digits and at most one comma (what this function produced before). Rules:
// - one comma, a '.' counts as a comma; a comma on empty text gives "0,";
// - at most `decimals` digits after it (2 for money, 3 for a quantity);
// - no leading zeros: "0" then "5" is "5", "0" then "0" stays "0";
// - at most `maxWhole` digits before the comma;
// - '⌫' removes the last character; "12,0" stays as typed, it is not collapsed;
// - any other key changes nothing.
export function pressKey(text, key, { decimals = 2, maxWhole = MAX_WHOLE_DIGITS } = {}) {
  const typed = String(text ?? '').replace(/\s/g, '').replace(/\./g, ',');
  const pressed = key === '.' ? ',' : key;
  if (pressed === BACKSPACE || pressed === 'Backspace') return typed.slice(0, -1);
  const commaAt = typed.indexOf(',');
  if (pressed === ',') {
    if (decimals <= 0 || commaAt !== -1) return typed;
    return typed === '' ? '0,' : `${typed},`;
  }
  if (!/^[0-9]$/.test(pressed)) return typed;
  if (commaAt !== -1) {
    return typed.length - commaAt - 1 >= decimals ? typed : typed + pressed;
  }
  if (typed === '0') return pressed;
  if (typed.length >= maxWhole) return typed;
  return typed + pressed;
}

// Typed text as shown: thousands grouped with no-break spaces, comma kept as typed.
// "1234567,5" -> "1 234 567,5"; empty stays empty.
export function displayTyped(text) {
  const typed = String(text ?? '');
  const commaAt = typed.indexOf(',');
  const whole = commaAt === -1 ? typed : typed.slice(0, commaAt);
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return commaAt === -1 ? grouped : `${grouped}${typed.slice(commaAt)}`;
}

const KEYS = [
  ['1', '1'], ['2', '2'], ['3', '3'],
  ['4', '4'], ['5', '5'], ['6', '6'],
  ['7', '7'], ['8', '8'], ['9', '9'],
  [',', 'Запятая'], ['0', '0'], [BACKSPACE, 'Стереть'],
];

const BACKSPACE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5h11v14H9l-6-7z"/><path d="M12.5 9.5l5 5M17.5 9.5l-5 5"/></svg>';

// 3×4 keys: 1–9, comma, 0, backspace. Every key is a real button with a label;
// onKey(key) gets '0'–'9', ',' or '⌫'. The pad never takes focus, so nothing opens
// the system keyboard.
export function createKeypad({ onKey }) {
  const pad = el('div', { class: 'keypad', role: 'group', 'aria-label': 'Цифры', 'data-testid': 'keypad', 'data-no-swipe': true });
  for (const [key, label] of KEYS) {
    const button = el('button', {
      class: `key${key === BACKSPACE ? ' key-erase' : ''}${key === ',' ? ' key-comma' : ''}`,
      type: 'button',
      'aria-label': label,
      'data-key': key,
      tabIndex: -1,
      // Keeps focus where it was (a note field keeps its text, iOS keeps the page still).
      onPointerdown: (event) => event.preventDefault(),
      onClick: () => onKey(key),
    });
    if (key === BACKSPACE) button.innerHTML = BACKSPACE_ICON;
    else button.textContent = key;
    pad.append(button);
  }
  return pad;
}
