// Главная of stage 2: the company under the title and the backup banner (SPEC §6.1
// block 1, §10). Balances, «Мы должны» and the latest records come in stages 3–5.
import {
  BACKUP_SAVED, backupReminder, prepareBackupFile, quickBackup, readSnooze,
} from '../backup.js';
import { getSettings, nowIso } from '../db.js';
import { pluralRu } from '../money.js';
import { el } from '../ui/dom.js';
import { toast } from '../ui/toast.js';
import { PREPARING, failed } from './backup.js';

function bannerText({ days }) {
  if (days == null) return 'Бэкапа ещё не было';
  return `Бэкап не делали ${days} ${pluralRu(days, ['день', 'дня', 'дней'])}`;
}

export function renderHome({ view, isCurrent }) {
  const head = el('header', { class: 'page-head' }, el('h1', {}, 'Главная'));
  const note = el('p', { class: 'stub-note', 'data-testid': 'stage-note' },
    'Остатки кошельков, «Мы должны» и последние записи появятся на этапах 3–5.');
  let banner = null;
  let loads = 0;

  async function load() {
    const thisLoad = ++loads;
    const settings = await getSettings();
    if (!isCurrent() || thisLoad !== loads) return;
    head.querySelector('[data-testid="home-company"]')?.remove();
    if (settings?.company) head.append(el('p', { class: 'page-sub', 'data-testid': 'home-company' }, settings.company));

    banner?.remove();
    banner = null;
    const reminder = backupReminder(settings, nowIso(), readSnooze());
    if (!reminder.banner) return;
    let prepared = null;
    const button = el('button', { class: 'banner-action', type: 'button', 'data-action': 'backup-now', disabled: true }, PREPARING);
    button.addEventListener('click', async () => {
      if (!prepared || button.disabled) return;
      button.disabled = true;
      let saved = false;
      try {
        // The share is the first await of the tap (iOS); a saved backup fires
        // BACKUP_SAVED, which redraws this screen without the banner.
        saved = await quickBackup(prepared);
      } catch (error) {
        failed(error);
      }
      if (saved) toast('Бэкап сохранён');
      else button.disabled = false;
    });
    banner = el('div', { class: 'banner', 'data-testid': 'backup-banner' }, el('p', {}, bannerText(reminder)), button);
    head.after(banner);
    const file = await prepareBackupFile('backup');
    if (!isCurrent() || thisLoad !== loads) return;
    prepared = file;
    button.disabled = false;
    button.textContent = 'Сделать';
  }

  const onSaved = () => {
    if (isCurrent()) load().catch(failed);
  };
  window.addEventListener(BACKUP_SAVED, onSaved);
  view.replaceChildren(head, note);
  load().catch(failed);
  return () => window.removeEventListener(BACKUP_SAVED, onSaved);
}
