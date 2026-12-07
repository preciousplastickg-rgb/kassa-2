// Главная (SPEC §6.1, stage-3 plan 2.7): the company under the title, then independent
// blocks in the order of settings.home_blocks. Stage 3 renders the backup banner (the
// stage-2 code, unchanged), «Деньги» and «Последние записи»; keys of later stages render
// nothing yet, `visible: false` hides a block, an empty block is not shown. A block folds
// by its header; the state is saved in settings.home_blocks (`collapsed`). Each block
// draws into its own slot, so «Деньги» (waits for the store) appears in its place without
// moving the others. Balances and company money come from debts.js through the store
// (invariants 3, 9); every number opens what it is made of.
import {
  BACKUP_SAVED, backupReminder, prepareBackupFile, quickBackup, readSnooze,
} from '../backup.js';
import { onRecordsChanged } from '../changes.js';
import { HOME_BLOCKS, db, getSettings, nowIso } from '../db.js';
import { updateSettings } from '../ledger.js';
import { pluralRu, todayIso } from '../money.js';
import { navigate } from '../nav.js';
import {
  breakdownText, moneyBlock, moneyTotalText, personParts, walletAmountsText,
} from '../objects-model.js';
import { getRefs, getView } from '../store.js';
import { el } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { recordRow } from '../ui/record-row.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';
import { PREPARING, failed } from './backup.js';

const LATEST = 5;

function bannerText({ days }) {
  if (days == null) return 'Бэкапа ещё не было';
  return `Бэкап не делали ${days} ${pluralRu(days, ['день', 'дня', 'дней'])}`;
}

// The saved list with every known key: a key missing from an older settings row is
// added at the end, shown.
function blockList(settings) {
  const saved = Array.isArray(settings?.home_blocks)
    ? settings.home_blocks.filter((block) => block && typeof block.key === 'string').map((block) => ({ ...block }))
    : [];
  const keys = new Set(saved.map((block) => block.key));
  return [...saved, ...HOME_BLOCKS.filter((key) => !keys.has(key)).map((key) => ({ key, visible: true }))];
}

const walletHref = (id) => `#/records?wallet=${encodeURIComponent(id)}&period=all&tab=home`;

export function renderHome({ view, isCurrent }) {
  const head = el('header', { class: 'page-head' }, el('h1', {}, 'Главная'));
  const container = el('div', { class: 'home-blocks', 'data-testid': 'home-blocks' });
  const slots = new Map(); // key → slot element
  let blocks = [];
  let banner = null;
  let loads = 0;
  let saving = Promise.resolve();
  const draws = new Map(); // key → number of the latest draw: an older one finishing late is dropped

  function nextDraw(key) {
    const number = (draws.get(key) ?? 0) + 1;
    draws.set(key, number);
    return () => isCurrent() && draws.get(key) === number;
  }

  // Collapse ----------------------------------------------------------------------------

  function saveBlocks() {
    const snapshot = blocks.map((block) => ({ ...block }));
    saving = saving.then(() => updateSettings({ home_blocks: snapshot })).catch(failed);
  }

  // The block's head: the fold toggle (title and chevron) and, beside it, the block's
  // own control — siblings, never a button inside a button.
  function blockShell(block, { testid, title, right = null, body }) {
    const node = el('section', { class: 'home-block', 'data-block': block.key, 'data-testid': testid });
    const toggle = el('button', {
      class: 'home-block-head',
      type: 'button',
      'data-testid': 'block-head',
      'aria-expanded': String(!block.collapsed),
      onClick: () => {
        block.collapsed = !block.collapsed;
        toggle.setAttribute('aria-expanded', String(!block.collapsed));
        body.hidden = Boolean(block.collapsed);
        saveBlocks();
      },
    }, el('span', { class: 'home-block-title' }, title), icon('chevron', 'home-block-chevron'));
    body.hidden = Boolean(block.collapsed);
    node.append(el('div', { class: 'block-head-row' }, toggle, right), body);
    return node;
  }

  function fill(key, node) {
    const slot = slots.get(key);
    if (!slot) return;
    const top = view.scrollTop;
    slot.replaceChildren(...(node ? [node] : []));
    view.scrollTop = top;
  }

  // «Деньги» ------------------------------------------------------------------------------

  function openBreakdown(data, refs) {
    const rows = data.total.lines.map((line) => el('li', {}, el('a', {
      class: 'row row-button chevron home-breakdown-row', href: walletHref(line.wallet_id), 'data-id': line.wallet_id,
    }, el('span', { class: 'row-title' }, breakdownText(line, refs)))));
    const body = el('div', { class: 'edit-sheet home-breakdown', 'data-testid': 'money-breakdown' },
      rows.length > 0 && el('section', { class: 'card' }, el('ul', { class: 'rows' }, rows)),
      el('p', { class: 'home-breakdown-total' }, el('span', {}, 'Итого'), el('span', { class: 'home-breakdown-sum' }, moneyTotalText(data.total))),
      el('p', { class: 'home-breakdown-note' }, 'Минус на руках и «Шеф» сюда не входят'));
    openSheet({ title: 'Из чего сложилось', body });
  }

  function walletRow(wallet) {
    return el('li', {}, el('a', {
      class: 'row row-button chevron home-money-row', href: walletHref(wallet.id), 'data-testid': 'money-wallet', 'data-id': wallet.id,
    },
    el('span', { class: 'row-main' },
      el('span', { class: 'row-title' }, wallet.name),
      wallet.archived && el('span', { class: 'row-sub' }, 'в архиве')),
    el('span', { class: `home-money-amount${wallet.amounts.some((item) => item.amount < 0) ? ' home-minus' : ''}` },
      walletAmountsText(wallet.amounts))));
  }

  function personRow(person) {
    const parts = personParts(person.amounts);
    const amount = el('span', { class: 'home-money-amount' });
    parts.forEach((part, index) => {
      if (index > 0) amount.append(' · ');
      amount.append(el('span', { class: part.spent ? 'home-spent' : null }, part.text));
    });
    return el('li', {}, el('a', {
      class: 'row row-button chevron home-money-row', href: walletHref(person.id), 'data-testid': 'money-person', 'data-id': person.id,
    },
    el('span', { class: 'row-main' },
      el('span', { class: 'row-title' }, person.name),
      person.archived && el('span', { class: 'row-sub' }, 'в архиве')),
    amount));
  }

  async function drawMoney(block) {
    const fresh = nextDraw(block.key);
    const data = await getView();
    if (!fresh()) return;
    const result = moneyBlock(data, todayIso());
    if (result.wallets.length === 0 && result.people.length === 0) {
      fill(block.key, null);
      return;
    }
    const total = el('button', {
      class: 'home-block-total',
      type: 'button',
      'data-testid': 'money-total',
      'data-action': 'money-breakdown',
      'aria-label': `Из чего сложилось: ${moneyTotalText(result.total)}`,
      onClick: () => openBreakdown(result, data.refs),
    }, moneyTotalText(result.total));
    const body = el('div', { class: 'home-block-body' },
      result.wallets.length > 0 && el('section', { class: 'card' }, el('ul', { class: 'rows' }, result.wallets.map(walletRow))),
      result.people.length > 0 && el('div', { class: 'home-people', 'data-testid': 'money-people' },
        el('h3', { class: 'home-subhead' }, 'На руках'),
        el('section', { class: 'card' }, el('ul', { class: 'rows' }, result.people.map(personRow)))));
    fill(block.key, blockShell(block, { testid: 'block-money', title: 'Деньги', right: total, body }));
  }

  // «Последние записи» ---------------------------------------------------------------------

  async function drawLatest(block) {
    const fresh = nextDraw(block.key);
    // The newest by entry order straight from IndexedDB: no need to wait for the store.
    const [records, refs] = await Promise.all([
      db.records.orderBy('number').reverse().filter((record) => !record.deleted_at).limit(LATEST).toArray(),
      getRefs(),
    ]);
    if (!fresh()) return;
    if (records.length === 0) {
      fill(block.key, null);
      return;
    }
    const all = el('a', { class: 'home-block-link', href: '#/journal', 'data-nav': 'journal' }, 'Все ›');
    const body = el('div', { class: 'home-block-body' },
      el('section', { class: 'card home-latest' }, records.map((record) => recordRow(record, refs, {
        testid: 'latest-row',
        onClick: () => navigate(`/record?id=${encodeURIComponent(record.id)}&tab=home`),
      }))));
    fill(block.key, blockShell(block, { testid: 'block-latest', title: 'Последние записи', right: all, body }));
  }

  // The backup banner (stage 2, SPEC §10) -----------------------------------------------------

  async function drawBackup(settings, thisLoad) {
    banner = null;
    fill('backup', null);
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
    banner = el('div', { class: 'banner', 'data-block': 'backup', 'data-testid': 'backup-banner' }, el('p', {}, bannerText(reminder)), button);
    fill('backup', banner);
    const file = await prepareBackupFile('backup');
    if (!isCurrent() || thisLoad !== loads) return;
    prepared = file;
    button.disabled = false;
    button.textContent = 'Сделать';
  }

  // Loading ------------------------------------------------------------------------------------

  const RECORD_BLOCKS = { money: drawMoney, latest: drawLatest };

  function drawRecordBlocks() {
    for (const block of blocks) {
      if (block.visible === false || !RECORD_BLOCKS[block.key]) continue;
      RECORD_BLOCKS[block.key](block).catch(failed);
    }
  }

  async function load() {
    const thisLoad = ++loads;
    const settings = await getSettings();
    if (!isCurrent() || thisLoad !== loads) return;
    head.querySelector('[data-testid="home-company"]')?.remove();
    if (settings?.company) head.append(el('p', { class: 'page-sub', 'data-testid': 'home-company' }, settings.company));

    blocks = blockList(settings);
    slots.clear();
    const order = [];
    for (const block of blocks) {
      if (block.visible === false || slots.has(block.key)) continue;
      const slot = el('div', { class: 'home-slot' });
      slots.set(block.key, slot);
      order.push(slot);
    }
    container.replaceChildren(...order);
    drawRecordBlocks();
    if (slots.has('backup')) await drawBackup(settings, thisLoad);
  }

  // A saved backup removes the banner; nothing else changes.
  const onSaved = () => {
    if (!isCurrent()) return;
    getSettings().then((settings) => {
      if (isCurrent() && slots.has('backup')) return drawBackup(settings, loads);
      return undefined;
    }).catch(failed);
  };
  // A save, an undo or a delete anywhere shows here at once (stage-3 plan 2.1). The
  // store's own listener marks the ids first; the redraw waits a microtask for it.
  const off = onRecordsChanged(() => queueMicrotask(() => {
    if (isCurrent() && blocks.length > 0) drawRecordBlocks();
  }));
  window.addEventListener(BACKUP_SAVED, onSaved);
  view.replaceChildren(head, container);
  load().catch(failed);
  return () => {
    window.removeEventListener(BACKUP_SAVED, onSaved);
    off();
  };
}
