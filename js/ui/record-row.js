// One record row for every list (stage-3 plan 4.4.1): the journal, /records, «Последние
// записи» and «Удалённые» show the same row. A <button>: line 1 the title and the
// amount, line 2 «№ 512 · М-банк · Фундамент». No swipe here — the journal wraps it.
import { amountText, recordTitle, rowSubText } from '../describe.js';
import { el } from './dom.js';

// Long amounts get a smaller font instead of being cut (playbook ux.md).
const LONG_AMOUNT = 16;

export function recordRow(record, refs, { testid = 'record-row', sub = null, onClick = null } = {}) {
  const tone = record.kind === 'in' ? 'rec-in' : record.kind === 'move' ? 'rec-move' : 'rec-out';
  const amount = amountText(record);
  const line = rowSubText(record, refs);
  return el('button', {
    class: 'rec-row',
    type: 'button',
    'data-testid': testid,
    'data-id': record.id,
    'data-number': String(record.number),
    onClick,
  },
  el('span', { class: 'rec-main' },
    el('span', { class: 'rec-title' }, recordTitle(record, refs)),
    el('span', { class: 'rec-sub' }, sub ? `${line} · ${sub}` : line)),
  el('span', { class: `rec-amount ${tone}${amount.length > LONG_AMOUNT ? ' rec-long' : ''}`, 'data-testid': 'row-amount' }, amount));
}
