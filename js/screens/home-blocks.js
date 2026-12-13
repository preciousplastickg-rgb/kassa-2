// «Ещё → Настройки → Главная» `/home-blocks` (SPEC §6.1 «Блоки главной в настройках», принято по
// умолчанию, этап 6; stage-6 plan §5.7, decision D16; CLAUDE.md UI: what the home shows and in
// which order is the user's choice). The blocks in the order of settings.home_blocks (keys of
// HOME_BLOCKS missing from an older row at the end, shown — as home.js reads them); each row has
// «Выше» / «Ниже» and a switch «Показывать». Every change is written at once through
// ledger.updateSettings (the list read afresh: `collapsed`, set by a fold on the home, and keys
// this screen does not know stay as they are), the home is told by the window event
// 'kassa2:home-blocks' and redraws without a reload; toast «Сохранено · Отменить» undoes the
// change. Folding stays on the home (a tap on a block's head).
import { HOME_BLOCKS, getSettings } from '../db.js';
import { updateSettings } from '../ledger.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { toast } from '../ui/toast.js';
import { showError } from './dir-list.js';

// The home listens to it (D): sent after every write of settings.home_blocks here.
export const HOME_BLOCKS_CHANGED = 'kassa2:home-blocks';

export const HOME_BLOCK_NAMES = Object.freeze({
  backup: 'Бэкап',
  money: 'Деньги',
  we_owe: 'Мы должны',
  owed_to_us: 'Нам должны',
  due: 'К оплате',
  objects: 'Объекты · месяц',
  cars: 'Машины у компании',
  latest: 'Последние записи',
});

const KNOWN = new Set(HOME_BLOCKS);

// The saved list with every known key (pure): entries with a string key, copied, a repeated
// key only once (the home draws the first); then the keys of HOME_BLOCKS the row lacks, shown.
export function homeBlockList(saved) {
  const list = [];
  const keys = new Set();
  for (const block of Array.isArray(saved) ? saved : []) {
    if (!block || typeof block.key !== 'string' || keys.has(block.key)) continue;
    keys.add(block.key);
    list.push({ ...block });
  }
  for (const key of HOME_BLOCKS) if (!keys.has(key)) list.push({ key, visible: true });
  return list;
}

// «Показывать» flipped for `key`; every other entry and field as it was (pure).
export function toggleBlock(list, key) {
  return list.map((block) => (block.key === key ? { ...block, visible: block.visible === false } : { ...block }));
}

// `key` one place up (delta −1) or down (+1) among the known blocks: it swaps with the nearest
// known neighbour that way (an unknown key keeps its place). At the edge — the same list (pure).
export function moveBlock(list, key, delta) {
  const next = list.map((block) => ({ ...block }));
  const from = next.findIndex((block) => block.key === key);
  if (from < 0 || (delta !== -1 && delta !== 1)) return next;
  let to = from + delta;
  while (to >= 0 && to < next.length && !KNOWN.has(next[to].key)) to += delta;
  if (to < 0 || to >= next.length) return next;
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function renderHomeBlocks({ view, isCurrent }) {
  let list = null; // the full list as last read or written
  let saving = Promise.resolve();
  const body = el('div', { class: 'hb-body' });

  // One change: drawn at once, then written from the settings read afresh, so a fold made on
  // the home meanwhile is kept. undo: the change that takes it back (the toast's «Отменить»).
  function change(op, undo) {
    if (list) {
      list = op(list);
      draw();
    }
    saving = saving.then(async () => {
      const current = homeBlockList((await getSettings())?.home_blocks);
      const next = op(current);
      if (sameList(next, current)) return;
      await updateSettings({ home_blocks: next });
      window.dispatchEvent(new Event(HOME_BLOCKS_CHANGED));
      if (!isCurrent()) return;
      list = next;
      draw();
      if (undo) toast('Сохранено', { actionLabel: 'Отменить', onAction: () => change(undo, null) });
    }).catch((error) => {
      showError(error);
      return load();
    });
    return saving;
  }

  function row(block, index, shown) {
    const name = HOME_BLOCK_NAMES[block.key];
    const visible = block.visible !== false;
    const move = (delta, text, testid) => el('button', {
      class: 'hb-move', type: 'button', 'data-testid': testid, 'aria-label': `${text}: ${name}`,
      disabled: delta < 0 ? index === 0 : index === shown - 1,
      onClick: () => change((current) => moveBlock(current, block.key, delta), (current) => moveBlock(current, block.key, -delta)),
    }, text);
    return el('li', { class: `hb-row${visible ? '' : ' hb-off'}`, 'data-testid': 'home-block-row', 'data-key': block.key },
      el('span', { class: 'row-title hb-name' }, name),
      move(-1, 'Выше', 'home-block-up'),
      move(1, 'Ниже', 'home-block-down'),
      el('button', {
        class: 'hb-toggle', type: 'button', role: 'switch', 'aria-checked': String(visible), 'aria-label': `Показывать: ${name}`,
        'data-testid': 'home-block-toggle',
        onClick: () => change((current) => toggleBlock(current, block.key), (current) => toggleBlock(current, block.key)),
      }, el('span', { class: 'switch', 'aria-hidden': 'true' })));
  }

  function draw() {
    if (!isCurrent() || !list) return;
    const blocks = list.filter((block) => KNOWN.has(block.key));
    const top = view.scrollTop;
    body.replaceChildren(
      el('section', { class: 'card hb-card' },
        el('div', { class: 'card-head hb-head' }, el('h2', {}, 'Блоки по порядку'), el('span', { class: 'card-note' }, 'Показывать')),
        el('ul', { class: 'rows', 'data-testid': 'home-blocks-list' }, blocks.map((block, index) => row(block, index, blocks.length)))),
      el('p', { class: 'stub-note hb-note' }, 'Свернуть блок — нажатием на его заголовок на главной. Пустой блок главная не показывает.'),
    );
    view.scrollTop = top;
  }

  async function load() {
    const settings = await getSettings();
    if (!isCurrent()) return;
    list = homeBlockList(settings?.home_blocks);
    draw();
  }

  view.replaceChildren(formHead('Главная', { href: '#/more' }), body);
  load().catch(showError);
}
