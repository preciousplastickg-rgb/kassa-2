// Stage 1 placeholder: the tab exists so the shell, swipes and the «+» can be checked.
import { el } from '../ui/dom.js';

export function renderReports({ view }) {
  view.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, 'Отчёты')),
    el('p', { class: 'stub-note', 'data-testid': 'stage-note' }, '«Отчёт» и Excel для бухгалтера — этапы 3 и 7.'),
  );
}
