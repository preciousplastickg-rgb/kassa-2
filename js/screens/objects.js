// Stage 1 placeholder: the tab exists so the shell, swipes and the «+» can be checked.
import { el } from '../ui/dom.js';

export function renderObjects({ view }) {
  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Объекты')),
    el('p', { class: 'stub-note', 'data-testid': 'stage-note' }, 'Кто, за что и сколько получил по каждому объекту — этап 3.'),
  );
}
