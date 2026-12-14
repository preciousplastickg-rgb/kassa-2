import { cleanName, normalizeName } from '../names.js';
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
//
// Rows that write at once (SPEC §6.2 «Добавить сразу»): creates [{ label, testid, run }]
// are shown after the found rows, «Похоже на» and the extra rows when the typed name is
// no item; a row reads `${label} «${name}»`. run(name) → Promise of an id (the sheet
// closes with it), { error } (the text goes to the note line under the search, the
// sheet stays) or undefined (the sheet stays: the caller showed a toast, or a nested
// step was cancelled). While run is pending every create row is busy and further taps
// and Enter are ignored, so two quick taps never add two rows. createCheck(name), run
// on every input: null → create rows; { error } → create rows disabled, the error in
// the note line; { hint } → no create rows, the hint in the note line; { revive: name }
// → one row «Вернуть из архива «name»» that runs the first create. similar(name) →
// items like the typed name, under «Похоже на» right above the create rows (only when
// no item IS the name), taken out of the found rows. Enter never writes while «Похоже
// на» rows are shown: with no found or extra row it only hides the keyboard (the iPhone
// «Готово» key), so a partly typed name never becomes a twin of a similar row (§8.1).
// A picker that can add says so: the search reads «Найти или добавить», and an empty
// list before typing reads «Пока пусто — наберите имя, чтобы добавить».
export function openPicker({
  title, items, recentIds = [], selectedId = null, searchPlaceholder = null, canCreate = false, createLabel = 'Создать', autofocus = false,
  normalize = normalizeName, extraRows = null, creates = null, createCheck = null, similar = null,
}) {
  const adds = canCreate || Boolean(creates?.length);
  const placeholder = searchPlaceholder ?? (adds ? 'Найти или добавить' : 'Поиск');
  return new Promise((resolve) => {
    let busy = false;
    // The row Enter takes in the typed list: a found one, else an extra, else a create row.
    let enterRow = null;
    const list = el('div', { class: 'picker-list' });
    const note = el('p', { class: 'picker-note', 'data-testid': 'picker-note', 'aria-live': 'polite', hidden: true });
    const search = el('input', {
      class: 'input',
      type: 'search',
      placeholder,
      autocomplete: 'off',
      enterKeyHint: 'done',
      'aria-label': placeholder,
      onInput: () => fill(),
      onKeydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (busy) return;
        const target = search.value.trim() ? enterRow : list.querySelector('.picker-row');
        if (target && target.getAttribute('aria-disabled') !== 'true') target.click();
        else if (!target) search.blur();
      },
    });
    const sheet = openSheet({
      title,
      onClose: resolve,
      tall: autofocus,
      body: el('div', { class: 'picker' }, el('div', { class: 'picker-search' }, search, note), list),
    });
    // With the iPhone keyboard open every picker takes the tall size (css/app.css, data-vv).
    sheet.node.classList.add('picker-sheet');

    function setNote(text = '', error = false) {
      note.textContent = text;
      note.hidden = !text;
      note.classList.toggle('error', Boolean(text) && error);
    }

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

    async function runCreate(create, name) {
      if (busy) return;
      busy = true;
      for (const node of list.querySelectorAll('.picker-create')) {
        node.classList.add('busy');
        node.setAttribute('aria-disabled', 'true');
      }
      let result;
      try {
        result = await create.run(name);
      } catch {
        result = undefined; // the caller reports its own failures
      } finally {
        busy = false;
      }
      if (typeof result === 'string' && result) {
        sheet.close(result);
        return;
      }
      if (!sheet.node.open) return;
      fill();
      if (result?.error) setNote(result.error, true);
    }

    function createRow(create, name, label, { disabled = false } = {}) {
      return el('button', {
        class: `picker-row picker-create${busy ? ' busy' : ''}`,
        type: 'button',
        'data-testid': create.testid ?? 'picker-create',
        'aria-disabled': disabled || busy ? 'true' : null,
        onClick: (event) => {
          if (event.currentTarget.getAttribute('aria-disabled') === 'true') return;
          runCreate(create, name);
        },
      }, el('span', { class: 'picker-label' }, label));
    }

    // The rows that write: none, one «Вернуть из архива», or one per create (disabled
    // with an error). Sets the note line.
    function createRows(name) {
      if (!creates?.length) return [];
      const check = createCheck?.(name) ?? null;
      if (check?.hint) {
        setNote(check.hint);
        return [];
      }
      if (check?.error) setNote(check.error, true);
      if (check?.revive) return [createRow(creates[0], name, `Вернуть из архива «${check.revive}»`)];
      return creates.map((create) => createRow(create, name, `${create.label} «${name}»`, { disabled: Boolean(check?.error) }));
    }

    function typedRows(query) {
      const name = cleanName(query);
      const same = sameItem(items, name, normalize);
      const like = same ? [] : (similar?.(name) ?? []).filter((item) => item && item.id !== undefined);
      const likeIds = new Set(like.map((item) => item.id));
      const found = matchItems(items, query).filter((item) => item !== same && !likeIds.has(item.id));
      // The row the typed name is goes first, so Enter takes it instead of creating a twin.
      const shown = same ? [same, ...found] : found;
      const shownRows = section(null, shown);
      const likeGroup = like.length > 0 && el('div', { class: 'picker-similar', 'data-testid': 'picker-similar' },
        el('h3', { class: 'picker-group' }, 'Похоже на'), ...like.map(row));
      const extras = (extraRows?.(name) ?? []).map((extra) => el('button', {
        class: 'picker-row picker-extra', type: 'button', 'data-testid': extra.testid ?? null, onClick: () => sheet.close(extra.value),
      }, el('span', { class: 'picker-label' }, extra.label)));
      const create = canCreate && !same && name && el('button', {
        class: 'picker-row picker-create', type: 'button', 'data-testid': 'picker-create', onClick: () => sheet.close({ create: name }),
      }, el('span', { class: 'picker-label' }, `${createLabel} «${name}»`));
      const writes = !same && name ? createRows(name) : [];
      // `create` is false (not null) without canCreate: `||` so Enter reaches the rows that
      // write — but never past «Похоже на» rows (they are seen before adding, SPEC §6.2).
      enterRow = shownRows.find((node) => node?.classList.contains('picker-row')) ?? extras[0]
        ?? (like.length > 0 ? null : (create || writes[0])) ?? null;
      return [...shownRows, likeGroup, ...extras, create, ...writes];
    }

    function allRows() {
      enterRow = null;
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
      setNote();
      const nodes = (search.value.trim() ? typedRows(search.value) : allRows()).filter(Boolean);
      if (nodes.length === 0 && note.hidden) {
        const empty = adds && !search.value.trim() ? 'Пока пусто — наберите имя, чтобы добавить' : 'Ничего не найдено';
        nodes.push(el('p', { class: 'picker-empty', 'data-testid': 'picker-empty' }, empty));
      }
      list.replaceChildren(...nodes);
    }

    fill();
    if (autofocus) {
      // At its place first: a field focused mid-slide pans the iPhone page (sheet.js).
      sheet.ready();
      search.focus();
    } else {
      sheet.node.querySelector('.sheet-panel').focus({ preventScroll: true });
    }
  });
}
