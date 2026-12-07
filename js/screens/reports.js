// Stage 1 placeholder: the tab exists so the shell, swipes and the «+» can be checked.
import { el } from '../ui/dom.js';

export function renderReports({ view }) {
  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Отчёты')),
    el('p', { class: 'stub-note', 'data-testid': 'stage-note' }, '«Отчёт» появится на этапе 7. Excel для бухгалтера — в «Журнале», под итогом.'),
  );
}
