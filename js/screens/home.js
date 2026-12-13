// Главная (SPEC §6.1, stage-3 plan 2.7): the company under the title, then independent
// blocks in the order of settings.home_blocks. Stage 3 renders the backup banner (the
// stage-2 code, unchanged), «Деньги» and «Последние записи»; stage 5 «Мы должны» and «Нам
// должны» (plan §5.3); keys of later stages render nothing yet, `visible: false` hides a
// block, an empty block is not shown. A block folds by its header; the state is saved in
// settings.home_blocks (`collapsed`). Each block draws into its own slot, so a block that
// waits for the store appears in its place without moving the others. Balances, debts and
// company money come from debts.js / overview.js through the store (invariants 3, 9);
// every number opens what it is made of. A wallet or a person opens its card (D1).
import {
  BACKUP_SAVED, backupReminder, prepareBackupFile, quickBackup, readSnooze,
} from '../backup.js';
import {
  loanHref, newHref, openItemTitle, partyHref, recordsHref, shortDate, walletHref,
} from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { HOME_BLOCKS, db, getSettings, nowIso } from '../db.js';
import { partyLabel } from '../describe.js';
import { updateSettings } from '../ledger.js';
import { formatMoney, pluralRu, todayIso } from '../money.js';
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
const DEBT_ROWS = 7; // rows of «Мы должны» / «Нам должны»; more → «Все — N ›» (plan §5.3)
const LONG_AMOUNT = 14; // a longer amount gets a smaller font, never a cut (playbook ux)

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

// The credit records of open items by id, once per store generation (the «за что» and
// category of «Бетон от 05.11»): never a find per row.
const creditMaps = new WeakMap();
function creditOf(view, id) {
  let map = creditMaps.get(view.live);
  if (!map) {
    map = new Map();
    for (const record of view.live) if (record.debt === 'credit' || record.debt === 'refund') map.set(record.id, record);
    creditMaps.set(view.live, map);
  }
  return map.get(id) ?? null;
}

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
  // own control — siblings, never a button inside a button. folded: a line under the
  // title shown only while the block is folded (the urgent stays visible, playbook
  // principle 8: «просрочено: 2»).
  function blockShell(block, { testid, title, right = null, body, folded = null }) {
    const node = el('section', { class: 'home-block', 'data-block': block.key, 'data-testid': testid });
    const titleNode = el('span', { class: 'home-block-title' }, title);
    const toggle = el('button', {
      class: 'home-block-head',
      type: 'button',
      'data-testid': 'block-head',
      'aria-expanded': String(!block.collapsed),
      onClick: () => {
        block.collapsed = !block.collapsed;
        toggle.setAttribute('aria-expanded', String(!block.collapsed));
        body.hidden = Boolean(block.collapsed);
        if (folded) folded.hidden = !block.collapsed;
        saveBlocks();
      },
    }, folded ? el('span', { class: 'home-block-titles' }, titleNode, folded) : titleNode, icon('chevron', 'home-block-chevron'));
    if (folded) folded.hidden = !block.collapsed;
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
      class: 'row row-button chevron home-breakdown-row', href: walletHref(refs.walletById.get(line.wallet_id) ?? { id: line.wallet_id }, 'home'), 'data-id': line.wallet_id,
    }, el('span', { class: 'row-title' }, breakdownText(line, refs)))));
    const body = el('div', { class: 'edit-sheet home-breakdown', 'data-testid': 'money-breakdown' },
      rows.length > 0 && el('section', { class: 'card' }, el('ul', { class: 'rows' }, rows)),
      el('p', { class: 'home-breakdown-total' }, el('span', {}, 'Итого'), el('span', { class: 'home-breakdown-sum' }, moneyTotalText(data.total))),
      el('p', { class: 'home-breakdown-note' }, 'Минус на руках и «Шеф» сюда не входят'));
    openSheet({ title: 'Из чего сложилось', body });
  }

  function walletRow(wallet) {
    return el('li', {}, el('a', {
      class: 'row row-button chevron home-money-row', href: walletHref({ id: wallet.id, kind: 'money' }, 'home'), 'data-testid': 'money-wallet', 'data-id': wallet.id,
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
      class: 'row row-button chevron home-money-row', href: walletHref({ id: person.id, kind: 'person' }, 'home'), 'data-testid': 'money-person', 'data-id': person.id,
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

  // «Мы должны», «Нам должны» (SPEC §6.1 «Блоки этапа 5», plan §5.3) -----------------------

  // One row: the name (up to 2 lines), under it the sub and the amount; the row opens its
  // card, the button at the right does the row's action — siblings, both ≥ 44 px.
  function debtRow({ testid, id, currency, href, title, sub, amount, button = null }) {
    const amountNode = el('span', { class: `owe-amount${amount.length > LONG_AMOUNT ? ' owe-long' : ''}`, 'data-testid': 'owe-amount' }, amount);
    return el('li', { class: 'owe-item' },
      el('a', {
        class: 'owe-row', href, 'data-testid': testid, 'data-id': id, 'data-currency': currency,
      },
      el('span', { class: 'owe-title' }, title),
      el('span', { class: 'owe-line' }, sub && el('span', { class: 'owe-sub' }, sub), amountNode)),
      button && el('a', {
        class: 'mini-button owe-button', href: button.href, 'data-testid': button.testid, 'data-id': id, 'data-currency': currency,
      }, button.label));
  }

  // « · просрочено с 01.12» (red and in words) or « · до 20.01».
  function dueParts(row, today) {
    if (!row.due_date) return [];
    return row.overdue
      ? [' · ', el('span', { class: 'owe-overdue' }, `просрочено с ${shortDate(row.due_date, today)}`)]
      : [` · до ${shortDate(row.due_date, today)}`];
  }

  const partyTitle = (refs, id) => (id ? partyLabel(refs.partyById.get(id)?.name ?? '') || '—' : 'Не указано');
  const money = (amount, currency) => formatMoney(amount, currency);

  function weOweRow(row, view, today) {
    const { refs } = view;
    if (row.type === 'supplier') {
      const state = view.debts.suppliers.get(`${row.party_id ?? ''}|${row.currency}`);
      const item = state?.open[0] ?? null;
      const sub = el('span', {}, item ? openItemTitle(item, creditOf(view, item.debt_id), refs, today) : 'Долг', ...dueParts(row, today));
      return debtRow({
        testid: 'owe-supplier', id: row.party_id ?? 'none', currency: row.currency, href: row.party_id ? partyHref(row.party_id, 'home') : recordsHref({ party: 'none', currency: row.currency }, 'home'),
        title: partyTitle(refs, row.party_id), sub, amount: money(row.amount, row.currency),
        button: row.party_id && { testid: 'owe-pay', label: 'Оплатить', href: newHref([['draft', 'pay'], ['party', row.party_id], ['currency', row.currency]]) },
      });
    }
    if (row.type === 'loan') {
      const loan = refs.loanById.get(row.loan_id);
      const due = row.interest_due;
      const parts = [];
      if (row.amount > 0 || !(due > 0)) parts.push(`основной ${money(row.amount, row.currency)}`);
      if (due > 0) parts.push(`проценты ≈\u00a0${money(due, row.currency)} на сегодня`);
      else if (due === null && loan?.interest === 'fixed') parts.push('проценты по договорённости');
      const total = row.amount + (due > 0 ? due : 0);
      return debtRow({
        testid: 'owe-loan', id: row.loan_id, currency: row.currency, href: loanHref(row.loan_id, 'home'),
        title: partyTitle(refs, row.party_id),
        sub: el('span', {}, parts.join(' + '), ...dueParts(row, today)),
        amount: `${due > 0 ? '≈\u00a0' : ''}${money(total, row.currency)}`,
        button: { testid: 'owe-repay', label: 'Вернуть', href: newHref([['draft', 'repay'], ['loan', row.loan_id]]) },
      });
    }
    if (row.type === 'boss') {
      return debtRow({
        testid: 'owe-boss', id: row.wallet_id, currency: row.currency, href: walletHref(refs.walletById.get(row.wallet_id) ?? { id: row.wallet_id, kind: 'person', boss: true }, 'home'),
        title: 'Должны шефу', sub: null, amount: money(row.amount, row.currency),
        button: { testid: 'owe-boss-return', label: 'Вернуть', href: newHref([['draft', 'boss'], ['currency', row.currency]]) },
      });
    }
    return debtRow({
      testid: 'owe-person', id: row.wallet_id, currency: row.currency, href: walletHref({ id: row.wallet_id, kind: 'person' }, 'home'),
      title: refs.walletById.get(row.wallet_id)?.name ?? '—', sub: 'потрачено своих', amount: money(row.amount, row.currency),
      button: { testid: 'owe-payback', label: 'Отдать', href: newHref([['draft', 'payback'], ['person', row.wallet_id], ['currency', row.currency]]) },
    });
  }

  function owedRow(row, view, today) {
    const { refs } = view;
    if (row.type === 'advance') {
      return debtRow({
        testid: 'owed-advance', id: row.party_id ?? 'none', currency: row.currency, href: row.party_id ? partyHref(row.party_id, 'home') : recordsHref({ party: 'none', currency: row.currency }, 'home'),
        title: partyTitle(refs, row.party_id), sub: row.oldest ? `аванс от ${shortDate(row.oldest, today)}` : 'аванс',
        amount: money(row.amount, row.currency),
        button: row.party_id && { testid: 'owed-refund', label: 'Возврат аванса', href: newHref([['draft', 'refund'], ['party', row.party_id], ['currency', row.currency]]) },
      });
    }
    if (row.type === 'loan-over') {
      const over = row.interest_over ?? 0;
      const sub = row.amount > 0
        ? `переплата${over > 0 ? `, переплата процентов ${money(over, row.currency)}` : ''}`
        : 'переплата процентов';
      return debtRow({
        testid: 'owed-loan', id: row.loan_id, currency: row.currency, href: loanHref(row.loan_id, 'home'),
        title: partyTitle(refs, row.party_id), sub, amount: money(row.amount > 0 ? row.amount : over, row.currency),
      });
    }
    return debtRow({
      testid: 'owed-boss', id: row.wallet_id, currency: row.currency, href: walletHref(refs.walletById.get(row.wallet_id) ?? { id: row.wallet_id, kind: 'person', boss: true }, 'home'),
      title: 'Шеф должен', sub: null, amount: money(row.amount, row.currency),
    });
  }

  // «≈ 1 234 сом» (≈ when another currency or interest is in it; «+ € без курса»): a link
  // to «Отчёты → Долги», the same tab switch as «Все — N ›».
  function debtTotal(rows, total, testid) {
    const approx = rows.some((row) => row.currency !== 'KGS' || (row.interest_due ?? 0) > 0);
    // «≈» stays with its number; a long total gets a smaller font, never a cut.
    const text = moneyTotalText({ total_kgs: total.kgs, missing: total.missing, approx }).replace('≈ ', '≈\u00a0');
    return el('a', {
      class: `home-block-total${text.length > LONG_AMOUNT ? ' home-total-long' : ''}`,
      href: '#/reports?view=debts',
      'data-nav': 'reports',
      'data-testid': testid,
      'aria-label': `Долги: ${text}`,
    }, text);
  }

  function debtBlock(block, { testid, title, rows, total, totalTestid, allTestid, rowOf, folded = null }) {
    const shown = rows.slice(0, DEBT_ROWS);
    const list = el('ul', { class: 'rows owe-list' }, shown.map(rowOf));
    if (rows.length > shown.length) {
      list.append(el('li', { class: 'owe-item' }, el('a', {
        class: 'home-owe-all', href: '#/reports?view=debts', 'data-nav': 'reports', 'data-testid': allTestid,
      }, `Все — ${rows.length} ›`)));
    }
    const body = el('div', { class: 'home-block-body' }, el('section', { class: 'card owe-card' }, list));
    return blockShell(block, {
      testid, title, right: debtTotal(rows, total, totalTestid), body, folded,
    });
  }

  async function drawWeOwe(block) {
    const fresh = nextDraw(block.key);
    const today = todayIso();
    const view = await getView({ debts: true, today });
    if (!fresh()) return;
    const { weOwe, weOweTotal } = view.debts;
    if (weOwe.length === 0) {
      fill(block.key, null);
      return;
    }
    const overdue = weOwe.filter((row) => row.overdue).length;
    const folded = overdue > 0 ? el('span', { class: 'home-block-urgent', 'data-testid': 'we-owe-overdue' }, `просрочено: ${overdue}`) : null;
    const node = debtBlock(block, {
      testid: 'block-we-owe', title: 'Мы должны', rows: weOwe, total: weOweTotal, totalTestid: 'we-owe-total', allTestid: 'owe-all',
      rowOf: (row) => weOweRow(row, view, today), folded,
    });
    fill(block.key, node);
  }

  async function drawOwedToUs(block) {
    const fresh = nextDraw(block.key);
    const today = todayIso();
    const view = await getView({ debts: true, today });
    if (!fresh()) return;
    const { owedToUs, owedToUsTotal } = view.debts;
    if (owedToUs.length === 0) {
      fill(block.key, null);
      return;
    }
    fill(block.key, debtBlock(block, {
      testid: 'block-owed', title: 'Нам должны', rows: owedToUs, total: owedToUsTotal, totalTestid: 'owed-total', allTestid: 'owed-all',
      rowOf: (row) => owedRow(row, view, today),
    }));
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

  const RECORD_BLOCKS = {
    money: drawMoney, we_owe: drawWeOwe, owed_to_us: drawOwedToUs, latest: drawLatest,
  };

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
