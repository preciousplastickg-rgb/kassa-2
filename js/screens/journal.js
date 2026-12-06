// Stage 1 placeholder: the tab exists so the shell, swipes and the «+» can be checked.
import { el } from '../ui/dom.js';

export function renderJournal({ view }) {
  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Журнал')),
    el('p', { class: 'stub-note', 'data-testid': 'stage-note' }, 'Записи по дням, поиск и фильтры появятся на этапе 3.'),
  );
}
