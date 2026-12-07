import { normalizeName } from '../names.js';
import { matchItems, sameItem } from './combo.js';
import { el } from './dom.js';
import { openSheet } from './sheet.js';

// Picker with search; recently used rows go first. items: { id, label, sub?, group?,
// aliases? } (aliases: other spellings, searched like the label). Resolves to an id, to
// { create: name } for a new record, to the `value` of an extra row, or to undefined.
// autofocus opens the keyboard at once: for pickers that are mostly typed into.
// normalize: the comparison form of a name (normalizeParty for «кто»): a typed name
// equal to an item's label or alias is that item — it goes first and no «create» row
// is offered (SPEC §8.1). extraRows(query) → [{ label, testid?, value }]: rows shown
// between the found ones and the «create» row (the form's «Бетон + в заметку «М300»»).
export function openPicker({
  title, items, recentIds = [], selectedId = null, searchPlaceholder = 'Поиск', canCreate = false, createLabel = 'Создать', autofocus = false,
  normalize = normalizeName, extraRows = null,
}) {
  return new Promise((resolve) => {
    const list = el('div', { class: 'picker-list' });
    const search = el('input', {
      class: 'input',
      type: 'search',
      placeholder: searchPlaceholder,
      autocomplete: 'off',
      enterKeyHint: 'done',
      'aria-label': searchPlaceholder,
      onInput: () => fill(),
      onKeydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        list.querySelector('.picker-row')?.click();
      },
    });
    const sheet = openSheet({
      title,
      onClose: resolve,
      tall: autofocus,
      body: el('div', { class: 'picker' }, el('div', { class: 'picker-search' }, search), list),
    });

    function row(item) {
      return el('button', {
        class: `picker-row${item.id === selectedId ? ' selected' : ''}`, type: 'button', 'data-testid': 'picker-row', 'data-id': item.id,
        onClick: () => sheet.close(item.id),
      }, el('span', { class: 'picker-label' }, item.label), item.sub && el('span', { class: 'picker-sub' }, item.sub));
    }

    function section(heading, rows) {
      if (rows.length === 0) return [];
      return [heading && el('h3', { class: 'picker-group' }, heading), ...rows.map(row)];
    }

    function typedRows(query) {
      const name = query.trim();
      const same = sameItem(items, name, normalize);
      const found = matchItems(items, query).filter((item) => item !== same);
      // The row the typed name is goes first, so Enter takes it instead of creating a twin.
      const shown = same ? [same, ...found] : found;
      const extras = (extraRows?.(name) ?? []).map((extra) => el('button', {
        class: 'picker-row picker-extra', type: 'button', 'data-testid': extra.testid ?? null, onClick: () => sheet.close(extra.value),
      }, el('span', { class: 'picker-label' }, extra.label)));
      const create = canCreate && !same && name && el('button', {
        class: 'picker-row picker-create', type: 'button', 'data-testid': 'picker-create', onClick: () => sheet.close({ create: name }),
      }, el('span', { class: 'picker-label' }, `${createLabel} «${name}»`));
      return [...section(null, shown), ...extras, create];
    }

    function allRows() {
      const recent = recentIds.map((id) => items.find((item) => item.id === id)).filter(Boolean);
      const others = items.filter((item) => !recent.includes(item));
      const nodes = section('Недавние', recent);
      for (const group of new Set(others.map((item) => item.group ?? ''))) {
        const heading = group || (recent.length > 0 ? 'Остальные' : null);
        nodes.push(...section(heading, others.filter((item) => (item.group ?? '') === group)));
      }
      return nodes;
    }

    function fill() {
      const nodes = (search.value.trim() ? typedRows(search.value) : allRows()).filter(Boolean);
      if (nodes.length === 0) nodes.push(el('p', { class: 'picker-empty' }, 'Ничего не найдено'));
      list.replaceChildren(...nodes);
    }

    fill();
    if (autofocus) search.focus();
    else sheet.node.querySelector('.sheet-panel').focus({ preventScroll: true });
  });
}
