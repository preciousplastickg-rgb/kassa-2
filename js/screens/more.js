// Stage 1 placeholder: the tab exists so the shell, swipes and the «+» can be checked.
import { el } from '../ui/dom.js';

export function renderMore({ view }) {
  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Ещё')),
    el('p', { class: 'stub-note', 'data-testid': 'stage-note' }, 'Справочники, бэкап и настройки — этап 2.'),
  );
}
