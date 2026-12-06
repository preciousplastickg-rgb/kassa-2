// One choice out of a few, applied at once (playbook ux.md «Настройки»): theme, the
// side of «+», the unit of «за что». The chosen row carries a check mark.
import { el } from './dom.js';
import { icon } from './icons.js';
import { openSheet } from './sheet.js';

// options: [{ value, label, testid }]. Resolves to the chosen value (null is a valid
// choice), or undefined when the sheet is closed without a choice.
export function openOptionsSheet({ title, options, value }) {
  return new Promise((resolve) => {
    let chosen = false;
    const sheet = openSheet({
      title,
      onClose: (result) => resolve(chosen ? result : undefined),
      body: el('div', { class: 'option-list', role: 'radiogroup', 'aria-label': title },
        options.map((option) => {
          const selected = option.value === value;
          return el('button', {
            class: `option-row${selected ? ' selected' : ''}`,
            type: 'button',
            role: 'radio',
            'aria-checked': String(selected),
            'data-testid': option.testid,
            onClick: () => {
              chosen = true;
              sheet.close(option.value);
            },
          }, el('span', { class: 'option-label' }, option.label), selected && icon('check', 'option-check'));
        })),
    });
  });
}
