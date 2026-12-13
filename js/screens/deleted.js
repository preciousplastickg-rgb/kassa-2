// «Ещё → Удалённые» (SPEC §6.5, invariant 6, stage-3 plan 2.6): deleted records, the
// newest deletion first, each with «Вернуть» (the same number comes back). No swipe here:
// a swipe on this screen goes back.
import { onRecordsChanged } from '../changes.js';
import { formatStamp } from '../describe.js';
import { restoreChecked, warningToast } from '../record-actions.js';
import { navigate } from '../nav.js';
import { getRecords, getRefs } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { recordRow } from '../ui/record-row.js';
import { toast } from '../ui/toast.js';
import { showError } from './dir-list.js';

export function renderDeleted({ view, isCurrent }) {
  const body = el('div', { class: 'rc-deleted-body' });
  view.replaceChildren(formHead('Удалённые', { href: '#/more' }), body);
  let shown = false;

  async function restore(record, button) {
    button.disabled = true;
    try {
      const { record: back, warnings } = await restoreChecked(record.id);
      toast(warningToast(`Возвращено: № ${back.number}`, warnings));
    } catch (error) {
      button.disabled = false;
      showError(error);
    }
  }

  function row(record, refs) {
    const day = formatStamp(record.deleted_at).slice(0, 10);
    const sub = `Удалена ${day}${record.delete_reason ? ` · ${record.delete_reason}` : ''}`;
    const button = el('button', { class: 'mini-button rc-restore', type: 'button', 'data-action': 'restore' }, 'Вернуть');
    button.addEventListener('click', () => restore(record, button));
    return el('div', { class: 'rc-deleted-row', 'data-id': record.id },
      recordRow(record, refs, { testid: 'deleted-row', sub, onClick: () => navigate(`/record?id=${record.id}&tab=more`) }),
      button);
  }

  async function load() {
    const [records, refs] = await Promise.all([getRecords(), getRefs()]);
    if (!isCurrent()) return;
    const deleted = records.filter((record) => record.deleted_at)
      .sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)) || b.number - a.number);
    const top = shown ? view.scrollTop : 0;
    body.replaceChildren(deleted.length
      ? el('section', { class: 'card rc-deleted' }, el('div', { class: 'rc-deleted-rows' }, deleted.map((record) => row(record, refs))))
      : el('p', { class: 'stub-note', 'data-testid': 'deleted-empty' }, 'Удалённых записей нет'));
    if (shown) view.scrollTop = top;
    shown = true;
  }

  load().catch(showError);

  const unsubscribe = onRecordsChanged(() => {
    if (!isCurrent()) return;
    queueMicrotask(() => {
      if (isCurrent()) load().catch(showError);
    });
  });
  return () => unsubscribe();
}
