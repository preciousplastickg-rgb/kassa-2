// «Проверить» (SPEC §7.2, stage-4 plan 3.2): the minuses in the history and the openings
// that do not match the records before them (debts.minuses), the newest first. A tap opens
// the record; «Верно» marks the row (settings.checked) with «Отменить» in the toast. No
// swipe on the rows: a swipe on this screen goes back. Also the line «Проверить: N» above
// the journal (checkLine), shown only while something is unchecked.
import {
  checkText, markChecked, onUncheckedChange, uncheckedMinuses, unmarkChecked,
} from '../check-dot.js';
import { navigate } from '../nav.js';
import { getRefs } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { icon } from '../ui/icons.js';
import { toast } from '../ui/toast.js';
import { showError } from './dir-list.js';

const HINT = 'Остаток или долг был ниже нуля, или начальный остаток не совпал с записями до него. '
  + 'Нажмите строку, чтобы открыть запись, или «Верно», если всё так.';

export function renderCheck({ view, params, isCurrent }) {
  const tab = params.get('tab') === 'journal' ? 'journal' : 'more';
  const body = el('div', { class: 'ck-body' });
  view.replaceChildren(formHead('Проверить', { href: tab === 'journal' ? '#/journal' : '#/more' }), body);
  let shown = false;
  let shownSignature = null;

  async function confirm(item, button) {
    button.disabled = true;
    try {
      const previous = await markChecked(item.key, item.signature);
      if (isCurrent()) await load();
      toast('Отмечено', {
        actionLabel: 'Отменить',
        onAction: () => {
          unmarkChecked(item.key, previous).then(() => (isCurrent() ? load() : null)).catch(showError);
        },
      });
    } catch (error) {
      button.disabled = false;
      showError(error);
    }
  }

  function row(item, refs) {
    const { title, note } = checkText(item, refs);
    const ok = el('button', { class: 'mini-button ck-ok', type: 'button', 'data-action': 'check-ok' }, 'Верно');
    ok.addEventListener('click', () => confirm(item, ok));
    return el('div', { class: 'ck-row', 'data-testid': 'check-row', 'data-key': item.key },
      el('button', {
        class: 'ck-open',
        type: 'button',
        'data-testid': 'check-open',
        disabled: !item.record_id,
        onClick: () => navigate(`/record?id=${item.record_id}&tab=${tab}`),
      },
      el('span', { class: 'ck-title' }, title),
      note && el('span', { class: 'ck-note' }, note)),
      ok);
  }

  async function load() {
    const [rows, refs] = await Promise.all([uncheckedMinuses(), getRefs()]);
    if (!isCurrent()) return;
    // The recount after a mark of this screen finds the same rows: nothing moves under the finger.
    const signature = rows.map((item) => `${item.key}#${item.signature}#${item.number}`).join('\n');
    if (shown && signature === shownSignature) return;
    shownSignature = signature;
    const top = shown ? view.scrollTop : 0;
    body.replaceChildren(...(rows.length
      ? [
        el('p', { class: 'ck-hint' }, HINT),
        el('section', { class: 'card ck-card' }, el('div', { class: 'ck-rows' }, rows.map((item) => row(item, refs)))),
      ]
      : [el('p', { class: 'stub-note ck-empty', 'data-testid': 'check-empty' }, 'Всё сходится')]));
    if (shown) view.scrollTop = top;
    shown = true;
  }

  load().catch(showError);
  // Records changed meanwhile («Отменить» of another toast): js/check-dot.js recounts and
  // tells; the list follows.
  const unsubscribe = onUncheckedChange(() => {
    if (isCurrent()) load().catch(showError);
  });
  return () => unsubscribe();
}

// «Проверить: N» above the journal list → /check?tab=journal; hidden while N = 0. It
// follows the recount of js/check-dot.js until its screen is left.
export function checkLine(isCurrent) {
  const text = el('span', { class: 'ck-line-text' });
  const node = el('a', {
    class: 'banner ck-line', href: '#/check?tab=journal', 'data-testid': 'journal-check', hidden: true,
  }, text, icon('chevron', 'ck-line-chevron'));
  const show = (count) => {
    text.textContent = `Проверить: ${count}`;
    node.hidden = count === 0;
  };
  uncheckedMinuses().then((rows) => {
    if (isCurrent()) show(rows.length);
  }).catch((error) => console.error(error));
  const unsubscribe = onUncheckedChange((count) => {
    if (isCurrent()) show(count);
    else unsubscribe();
  });
  return node;
}
