// Stage 1 placeholder: the tab exists so the shell, swipes and the «+» can be checked.
import { el } from '../ui/dom.js';

export function renderHome({ view }) {
  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Главная')),
    el('p', { class: 'stub-note', 'data-testid': 'stage-note' }, 'Остатки кошельков, «Мы должны» и последние записи появятся на этапах 3–5.'),
  );
}
