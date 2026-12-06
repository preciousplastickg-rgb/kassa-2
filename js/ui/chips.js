// Chips of the record form (SPEC §6.2): short choices that wrap to the next line,
// never a carousel. A chip is a real button with aria-pressed; a group has a label.
import { el } from './dom.js';

// One choice. sub makes a two-line chip (a recent combination: who, then where and
// what for). title keeps the full name when the label is cut.
export function chip({ label, sub = null, selected = false, onClick, testid = null, title = null, more = false, ariaLabel = null }) {
  const node = el('button', {
    class: `chip nr-chip${sub ? ' chip-two' : ''}${selected ? ' selected' : ''}${more ? ' chip-more' : ''}`,
    type: 'button',
    'aria-pressed': more ? null : String(selected),
    'aria-label': ariaLabel,
    'data-testid': testid,
    title: title ?? (sub ? `${label} · ${sub}` : label),
    onClick,
  });
  if (sub) node.append(el('span', { class: 'chip-title' }, label), el('span', { class: 'chip-sub' }, sub));
  else node.append(el('span', { class: 'chip-label' }, label));
  return node;
}

// «Ещё…» at the end of a group: opens the full list with search.
export function moreChip(onClick, { label = 'Ещё…', testid = null, ariaLabel = null } = {}) {
  return chip({ label, onClick, more: true, testid, ariaLabel });
}

// A labelled group: the label above, the chips wrapping below. grid lays two-line
// chips out two per row, so four recent ones take two rows at any width. action is
// a link at the right of the label («Ещё…» that must never be pushed out of sight).
// rows: at most that many rows of chips are shown, see fitRows. field names the
// record field the group sets, so «Сохранить» can bring a missing one into view.
export function chipGroup({ label, chips, grid = false, testid = null, invalid = false, note = null, action = null, rows = null, field = null }) {
  return el('section', { class: `chip-group${invalid ? ' invalid' : ''}`, 'data-testid': testid, 'data-field': field, 'aria-label': label },
    el('div', { class: 'chip-group-head' },
      el('h2', { class: 'chip-group-label' }, label),
      note && el('span', { class: 'chip-group-note' }, note),
      action),
    el('div', { class: grid ? 'chip-grid' : 'chip-wrap', 'data-rows': rows }, ...chips));
}

// The link at the right of a group label.
export function groupAction(label, onClick, { testid = null, ariaLabel = null } = {}) {
  return el('button', { class: 'chip-group-action', type: 'button', 'data-testid': testid, 'aria-label': ariaLabel, onClick }, label);
}

// Shows only the chips that fit in the group's rows (data-rows), so the chips of a
// kind stay above the keypad on a narrow phone: «до 5» means as many as fit, up to 5.
// bottom (a viewport y, as getBoundingClientRect gives it) also drops the rows past
// the first that would end below it, the top of the open keypad: a rate line or a
// long amount in words makes the money block taller. The first row always stays,
// «Ещё…» of such a group sits in its header. Call after the group is in the
// document, and again when the width, the keypad or the block above it changes.
export function fitRows(root, bottom = Infinity) {
  for (const wrap of root.querySelectorAll('.chip-wrap[data-rows]')) {
    const rows = Number(wrap.dataset.rows);
    const chips = [...wrap.children];
    for (const node of chips) node.hidden = false;
    const tops = [];
    for (const node of chips) {
      if (!tops.includes(node.offsetTop)) tops.push(node.offsetTop);
      if (tops.length > rows || (tops.length > 1 && node.getBoundingClientRect().bottom > bottom)) node.hidden = true;
    }
  }
}
