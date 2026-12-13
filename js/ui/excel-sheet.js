// «Excel для бухгалтера» window (SPEC §9.2 «Подробно», stage-5 plan §5.7): moved here from
// the journal so «Журнал» and «Отчёты» open the same window. The file is built as soon as
// the window opens; «Поделиться» sends it (iOS shares only right after a tap, so the share
// is the first await of the tap). testids and data-action stay as the journal tests know
// them: excel-sheet, excel-period, excel-error, excel-share; classes jr-excel-* of
// css/journal.css.
import { SHEETS, exportExcel } from '../excel.js';
import { todayIso } from '../money.js';
import { periodLabel } from '../pivot.js';
import { failureText } from '../screens/backup.js';
import { el } from './dom.js';
import { deliverFile } from './share.js';
import { openSheet } from './sheet.js';
import { toast } from './toast.js';

// period: the screen's period; filter: its FilterSpec without dates (null: none);
// filterText: the filter in words for the window and the file's header ('' for none).
// → the sheet ({ close, node })
export function openExcelSheet({ period, filter = null, filterText = '', today = todayIso() } = {}) {
  const share = el('button', {
    class: 'button button-primary jr-excel-share', type: 'button', 'data-action': 'excel-share', disabled: true,
  }, 'Готовим файл…');
  const error = el('p', { class: 'jr-excel-error', 'data-testid': 'excel-error', hidden: true });
  const sheet = openSheet({
    title: 'Excel для бухгалтера',
    body: el('div', { class: 'jr-excel-sheet' },
      el('p', { class: 'jr-excel-line', 'data-testid': 'excel-period' },
        `${periodLabel(period, today)}${filterText ? ` · Фильтры: ${filterText}` : ''}`),
      el('p', { class: 'jr-excel-line muted' }, `Листы: ${SHEETS.join(', ')}`),
      share,
      error),
  });
  sheet.node.setAttribute('data-testid', 'excel-sheet');
  let file = null;
  exportExcel({ period, filter, filterText, today }).then((result) => {
    file = result;
    share.disabled = false;
    share.textContent = 'Поделиться';
  }, (failure) => {
    console.error(failure);
    share.textContent = 'Поделиться';
    error.textContent = `Не получилось: ${failure?.message ?? failure}`;
    error.hidden = false;
  });
  share.addEventListener('click', async () => {
    if (!file || share.disabled) return;
    share.disabled = true;
    error.hidden = true;
    let sent = false;
    try {
      // The share is the first await of the tap.
      sent = await deliverFile(file.blob, file.name);
    } catch (failure) {
      console.warn(failure);
      error.textContent = failureText(failure);
      error.hidden = false;
    }
    share.disabled = false;
    if (sent) {
      sheet.close();
      toast(`Готово: ${file.name}`);
    }
  });
  return sheet;
}
