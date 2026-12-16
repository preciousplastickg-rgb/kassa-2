// «Перенос из Кассы стройки» (SPEC §11, stage-4 plan §3.1): source (file or the 1.7 base on
// this device) → mapping → check (stop / differences / summary as the confirmation, with the
// mandatory copy) → «Перенести» → done («Перенос готов», «Сохранить бэкап» first). The steps
// share the parsed backup, the mapping and the conversion in module memory; a reload or a
// missing state starts at the source, except «done», which reads settings.legacy_import.
// The converter and the apply step are loaded with import() when a step needs them, so the
// shell does not load them at every cold start. Nothing here writes to any database: the
// apply step is js/import-apply.js (invariants 4, 6, 13).
import {
  needsCopy, prepareBackupFile, quickBackup, shareBackupFile,
} from '../backup.js';
import { getSettings } from '../db.js';
import { toParams } from '../journal-query.js';
import { setAutoUnfinished } from '../legacy-auto.js';
import {
  currencyInfo, formatDate, formatMoney, pluralRu, todayIso,
} from '../money.js';
import { cleanName, normalizeName } from '../names.js';
import { goBack, navigate } from '../nav.js';
import { getView } from '../store.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openOptionsSheet } from '../ui/options-sheet.js';
import { toast } from '../ui/toast.js';
import {
  BUSY_NOTE, PREPARING, failed, failureText,
} from './backup.js';

const TITLE = 'Перенос из Кассы стройки';
const STEPS = new Set(['source', 'map', 'check', 'done']);
const NBSP = ' ';
const MINUS = '−';
const BOSS = 'boss';
const OWN = 'own';
const STOP_TEXT = {
  barter_unlinked: 'В Кассе стройки есть строки бартера без машины',
  barter_opening: 'У счёта «Бартер» есть начальный остаток',
};
// What to do next, under the title of a stop and of a difference.
const STOP_NEXT = 'Исправьте эти записи в Кассе стройки или пришлите её файл бэкапа разработчику, затем сделайте перенос снова.';
const DIFF_NEXT = 'Касса стройки и Касса 2 посчитали остаток по-разному. Если вы меняли сопоставление — верните как было; '
  + 'иначе пришлите файл бэкапа Кассы стройки разработчику.';
// An automatic run that ends without the import.
const AUTO_LATER = 'Данные Кассы стройки на месте. Перенос повторится при следующем запуске; '
  + 'можно и вручную: Ещё → Перенести из Кассы стройки.';
// Kinds of checks whose numbers are money in minor units (the rest count rows).
const MONEY_CHECKS = new Set(['wallet', 'person', 'boss', 'supplier', 'loan', 'car']);

// ---- Module state ----------------------------------------------------------------------

// { backup, mapping, conversion, auto, applying, applied } of the flow on screen.
let flow = null;
// The text of a 1.7 file chosen in «Восстановить из бэкапа» (js/screens/restore.js).
let pendingText = null;
let runs = 0;
let v17 = null;

// restore.js hands a «Касса стройки» file over; /import?source=file then starts with it.
export function setPendingV17(text) {
  pendingText = typeof text === 'string' ? text : null;
  flow = null;
}

async function loadConverter() {
  v17 ??= await import('../import-v17.js');
  return v17;
}

const loadApply = () => import('../import-apply.js');

// ---- Small pure helpers ----------------------------------------------------------------

const groupInt = (n) => {
  const text = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return n < 0 ? `${MINUS}${text}` : text;
};
// Minor units without the currency sign: 12 000 050 → «120 000,50».
const plainMoney = (minor) => formatMoney(minor, 'KGS').replace(`${NBSP}сом`, '');
const symbol = (currency) => currencyInfo(currency)?.symbol ?? currency;
const records = (n) => `${groupInt(n)} ${pluralRu(Math.abs(n), ['запись', 'записи', 'записей'])}`;
const frame = () => new Promise((resolve) => {
  setTimeout(resolve, 0);
});
const isPersonAccount = (account) => account.type === 'imprest';

// An empty 1.7 base: 1.7.1 opened once, never started, no operations (D14).
function isEmptyV17(backup) {
  return backup.tables.transactions.length === 0 && backup.tables.settings?.[0]?.started !== true;
}

function walletAccounts(backup) {
  return v17.sortV17Accounts(backup.tables.accounts.filter((account) => account.type !== 'barter'));
}

// These helpers read the converter module (v17), loaded before any flow exists.

// Keys, names and order of the wallet groups, as defaultMapping makes them: key = the first
// account in 1.7 order, name = the сом account's name (else the first's), «Имя (2)» for a
// name already taken («Шеф» is always taken).
function normalizeMapping(backup, mapping) {
  const accounts = walletAccounts(backup);
  const rank = new Map(accounts.map((account, index) => [account.id, index]));
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const taken = new Set([normalizeName(v17.BOSS_WALLET_NAME)]);
  const unique = (base) => {
    let name = base;
    for (let index = 2; taken.has(normalizeName(name)); index += 1) name = `${base} (${index})`;
    taken.add(normalizeName(name));
    return name;
  };
  const wallets = mapping.wallets
    .map((group) => ({ ...group, account_ids: [...group.account_ids].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9)) }))
    .filter((group) => group.account_ids.length)
    .sort((a, b) => (rank.get(a.account_ids[0]) ?? 1e9) - (rank.get(b.account_ids[0]) ?? 1e9))
    .map((group) => {
      const list = group.account_ids.map((id) => byId.get(id)).filter(Boolean);
      const head = list.find((account) => account.currency === 'KGS') ?? list[0];
      const kind = list.length ? (isPersonAccount(list[0]) ? 'person' : 'money') : group.kind;
      const base = cleanName(v17.v17AccountName(head)) || (kind === 'person' ? 'Человек' : 'Кошелёк');
      return { key: group.account_ids[0], name: unique(base), kind, account_ids: group.account_ids };
    });
  return { ...mapping, wallets, boss_account_ids: [...mapping.boss_account_ids] };
}

// The account goes to another wallet (its key), to a wallet of its own, or to «Шеф».
function moveAccount(backup, mapping, accountId, target) {
  const account = backup.tables.accounts.find((row) => row.id === accountId);
  const wallets = mapping.wallets.map((group) => ({ ...group, account_ids: group.account_ids.filter((id) => id !== accountId) }));
  const boss = mapping.boss_account_ids.filter((id) => id !== accountId);
  if (target === BOSS) boss.push(accountId);
  else if (target === OWN) {
    wallets.push({ key: accountId, name: '', kind: isPersonAccount(account) ? 'person' : 'money', account_ids: [accountId] });
  } else {
    const group = wallets.find((row) => row.key === target);
    if (group) group.account_ids.push(accountId);
    else wallets.push({ key: accountId, name: '', kind: isPersonAccount(account) ? 'person' : 'money', account_ids: [accountId] });
  }
  return normalizeMapping(backup, { ...mapping, wallets, boss_account_ids: boss });
}

// A person (all ids of one §8.1-norm group) in or out of «Шеф».
function toggleBossParty(mapping, ids, on) {
  const rest = mapping.boss_party_ids.filter((id) => !ids.includes(id));
  return { ...mapping, boss_party_ids: on ? [...rest, ...ids] : rest };
}

// Where the account goes now: a wallet key or BOSS.
function targetOf(mapping, accountId) {
  if (mapping.boss_account_ids.includes(accountId)) return BOSS;
  return mapping.wallets.find((group) => group.account_ids.includes(accountId))?.key ?? null;
}

// The choices of the sheet: wallets of the same kind without an account in this currency,
// a wallet of its own and, for money, «Шеф».
function accountOptions(backup, mapping, account) {
  const currencyOf = new Map(backup.tables.accounts.map((row) => [row.id, row.currency]));
  const kind = isPersonAccount(account) ? 'person' : 'money';
  const current = targetOf(mapping, account.id);
  const options = [];
  for (const group of mapping.wallets) {
    if (group.kind !== kind) continue;
    const own = group.account_ids.includes(account.id);
    if (!own && group.account_ids.some((id) => currencyOf.get(id) === account.currency)) continue;
    options.push({ value: group.key, label: group.name, testid: 'map-option' });
  }
  const alone = mapping.wallets.find((group) => group.key === current)?.account_ids.length === 1;
  if (!alone) options.push({ value: OWN, label: 'Отдельный кошелёк', testid: 'map-option' });
  if (kind === 'money') options.push({ value: BOSS, label: v17.BOSS_WALLET_NAME, testid: 'map-option' });
  return { options, current };
}

// People with founder / loan / repayment rows: one row per §8.1-norm group.
function bossCandidates(backup) {
  const lenders = v17.lendersFromTables(backup.tables);
  const sources = new Map();
  for (const tx of backup.tables.transactions) {
    if (tx.counterparty_id == null || tx.type === 'transfer' || !['posted', 'reversed'].includes(tx.status)) continue;
    if (!['founder', 'loan', 'repayment'].includes(tx.source_kind)) continue;
    const list = sources.get(tx.counterparty_id) ?? new Set();
    list.add(tx.source_kind);
    sources.set(tx.counterparty_id, list);
  }
  return v17.partyGroups(backup)
    .filter((group) => group.ids.some((id) => sources.has(id)))
    .map((group) => {
      const founder = group.rows.some((row) => row.type === 'founder') || group.ids.some((id) => sources.get(id)?.has('founder'));
      const sums = new Map();
      for (const [key, amount] of lenders) {
        const id = key.slice(0, key.lastIndexOf('|'));
        if (!group.ids.includes(id)) continue;
        const currency = key.slice(key.lastIndexOf('|') + 1);
        sums.set(currency, (sums.get(currency) ?? 0) + amount);
      }
      const sorted = [...sums].sort(([a], [b]) => (a === 'KGS' ? -1 : b === 'KGS' ? 1 : a.localeCompare(b)));
      const what = founder ? 'деньги учредителя' : 'заём';
      // Below zero the person got back more than they gave: said in words, not with a minus.
      const given = sorted.filter(([, amount]) => amount >= 0).map(([currency, amount]) => formatMoney(amount, currency)).join(' · ');
      const over = sorted.filter(([, amount]) => amount < 0).map(([currency, amount]) => formatMoney(-amount, currency)).join(' · ');
      const parts = [given && `${what} ${given}`, over && `вернули больше на ${over}`].filter(Boolean);
      return { group, text: `${cleanName(group.main.name)} — ${parts.length ? parts.join(', ') : what}` };
    });
}

// ---- Summary lines (step check and done) ------------------------------------------------

function line(kind, text, extra = null) {
  return el('li', { class: `row row-compact im-line${extra ? ` ${extra}` : ''}`, 'data-testid': 'import-line', 'data-kind': kind },
    el('p', { class: 'row-title' }, text));
}

function recordsText(count, first, last) {
  const dates = first ? ` (с ${formatDate(first)} по ${formatDate(last ?? first)})` : '';
  return `Записей: ${groupInt(count)}${dates}`;
}

function dirsText(c) {
  return `Кошельков: ${c.wallets ?? 0}, людей: ${c.people ?? 0}, кому и от кого: ${c.parties ?? 0}, объектов: ${c.objects ?? 0}, `
    + `машин: ${c.cars ?? 0}, займов: ${c.loans ?? 0}, регулярных: ${c.templates ?? 0}`;
}

function checksText(count) {
  return `Сверка: всё сходится до тыйына (${groupInt(count)} ${pluralRu(count, ['проверка', 'проверки', 'проверок'])})`;
}

function card(title, rows, extra = '') {
  return el('section', { class: `card im-card${extra ? ` ${extra}` : ''}` },
    title && el('div', { class: 'card-head' }, el('h2', {}, title)),
    el('ul', { class: 'rows' }, rows));
}

// The lines of a report. done: no «будут заменены», «Уточнить» as a button.
function summaryCards(report, { replaceCount = 0, done = false, onClarify = null } = {}) {
  const main = [
    line('records', recordsText(report.counts.records, report.first_date, report.last_date)),
    line('dirs', dirsText(report.counts)),
    line('checks', checksText(report.checks.length), 'im-ok'),
  ];
  if (report.clarify.count > 0) {
    if (done && onClarify) {
      main.push(el('li', { class: 'row row-compact im-line', 'data-testid': 'import-line', 'data-kind': 'clarify' },
        el('button', {
          class: 'row-button chevron im-clarify', type: 'button', 'data-action': 'import-clarify', onClick: onClarify,
        }, `Уточнить: ${records(report.clarify.count)}`)));
    } else {
      main.push(line('clarify', `Уточнить после импорта: ${records(report.clarify.count)}`));
    }
  }
  if (report.counts.photos > 0) main.push(line('photos', 'Фото остаются в старой базе этого телефона и в ZIP фото 1.7.x'));
  if (!done && replaceCount > 0) {
    const verb = replaceCount % 10 === 1 && replaceCount % 100 !== 11 ? 'будет заменена' : 'будут заменены';
    main.push(line('replace', `${records(replaceCount)} Кассы 2 (в т. ч. архив) ${verb}`, 'im-warn'));
  }
  return [
    card(null, main),
    report.folded.length > 0 && card('Свёрнуто', report.folded.map((fold) => line('folded', fold.text))),
    report.skipped.length > 0 && card('Не перенесено', report.skipped.map((skip) => line('skipped', skip.text))),
  ];
}

function diffText(check) {
  if (check.kind === 'numbers') {
    return `Касса стройки: ${groupInt(check.expected)} · Касса 2: ${groupInt(check.actual)} · не совпало: ${groupInt(check.diff)}`;
  }
  const show = MONEY_CHECKS.has(check.kind) ? plainMoney : groupInt;
  const diff = check.diff > 0 ? `+${show(check.diff)}` : show(check.diff);
  return `Касса стройки: ${show(check.expected)} · Касса 2: ${show(check.actual)} · разница: ${diff}`;
}

// ---- The screen ----------------------------------------------------------------------------

export function renderImport({ view, params, isCurrent }) {
  let step = STEPS.has(params.get('step')) ? params.get('step') : 'source';
  const auto = params.get('auto') === '1';
  if ((step === 'map' || step === 'check') && !flow?.backup) step = 'source';
  if (step === 'check' && !flow?.conversion) step = flow?.backup ? 'map' : 'source';

  const head = formHead(TITLE, { href: '#/', modal: true });
  const close = head.querySelector('[data-back]');
  const body = el('div', { class: 'im-body', 'data-step': step });
  view.replaceChildren(head, body);
  const run = ++runs;
  const live = () => run === runs && isCurrent();
  // One [data-action="import-close"] per screen: the ✕, or the «Закрыть» button of a stop.
  const closeOnHead = (on) => {
    if (on) close.setAttribute('data-action', 'import-close');
    else close.removeAttribute('data-action');
  };
  closeOnHead(true);
  // The automatic run of the successor (dormant) cannot be left halfway: no ✕ and no back
  // swipe (app.js reads [data-hold]) until it is applied or has said what went wrong.
  const hold = (on) => {
    close.hidden = on;
    body.toggleAttribute('data-hold', on);
  };
  const closeButton = ({ primary = false } = {}) => el('button', {
    class: `button${primary ? ' button-primary' : ''}`, type: 'button', 'data-action': 'import-close', onClick: () => goBack('/'),
  }, 'Закрыть');
  const go = (next, { keepAuto = false } = {}) => {
    if (!live()) return;
    navigate(`/import?step=${next}${keepAuto ? '&auto=1' : ''}`, { replace: true });
  };

  // Progress and errors under the buttons of a step.
  const error = el('p', { class: 'field-error im-error', 'data-testid': 'import-error', role: 'alert', hidden: true });
  const progress = el('p', { class: 'im-progress', 'data-testid': 'import-progress', 'aria-live': 'polite', hidden: true });
  const showError = (message) => {
    error.textContent = message;
    error.hidden = !message;
  };
  const setProgress = (text) => {
    progress.textContent = text ?? '';
    progress.hidden = !text;
  };
  const errorText = (failure) => {
    if (failure?.name === 'ImportError') return failure.message;
    console.error(failure);
    return failureText(failure);
  };

  // Conversion with the progress line; → true when the flow moved on.
  async function convertFlow() {
    const { convertV17 } = await loadConverter();
    const total = flow.backup.tables.transactions.length;
    setProgress(`Переносим записи: 0 из ${groupInt(total)}`);
    await frame();
    const conversion = await convertV17(flow.backup, flow.mapping, {
      onProgress: async (done, all) => {
        if (live()) setProgress(done < all ? `Переносим записи: ${groupInt(done)} из ${groupInt(all)}` : 'Сверяем остатки…');
        await frame();
      },
    });
    if (!live()) return false;
    flow.conversion = conversion;
    return true;
  }

  // After reading: an empty base on the automatic run → the welcome; otherwise the mapping,
  // or straight on with the default one when automatic.
  async function afterRead(backup, { fromAuto }) {
    const m = await loadConverter();
    if (!live()) return;
    if (fromAuto && isEmptyV17(backup)) {
      flow = null;
      setAutoUnfinished(false);
      navigate('/', { replace: true });
      return;
    }
    flow = {
      backup, mapping: normalizeMapping(backup, m.defaultMapping(backup)), conversion: null, auto: fromAuto, applying: false, applied: false,
    };
    if (fromAuto && m.validateMapping(backup, flow.mapping).length === 0) {
      if (await convertFlow()) go('check', { keepAuto: true });
      return;
    }
    flow.auto = false;
    hold(false);
    go('map');
  }

  // ---- step source ----
  function renderSource() {
    if (flow?.applied) flow = null;
    // The automatic run: a waiting screen, not the manual choice of a source.
    const waiting = auto && params.get('source') === 'db';
    let busy = false;
    const input = el('input', {
      class: 'file-input', type: 'file', accept: 'application/json,.json', 'data-testid': 'import-file',
    });
    const pick = el('label', { class: 'button button-primary im-pick', 'data-action': 'import-file' }, 'Выбрать файл бэкапа', input);
    const base = el('div', { class: 'im-base' });
    let baseButton = null;
    const setBusy = (on) => {
      busy = on;
      input.disabled = on;
      pick.setAttribute('aria-disabled', String(on));
      if (baseButton) baseButton.disabled = on;
    };

    async function readWith(load, { fromAuto = false } = {}) {
      if (busy) return;
      setBusy(true);
      showError('');
      try {
        const backup = await load();
        if (!live()) return;
        await afterRead(backup, { fromAuto });
      } catch (failure) {
        if (!live()) return;
        flow = null;
        showError(errorText(failure));
        setProgress('');
        setBusy(false);
        if (fromAuto) {
          hold(false);
          body.append(el('p', { class: 'stub-note', 'data-testid': 'import-auto-later' }, AUTO_LATER));
        }
      }
    }

    const fromText = (text) => readWith(async () => {
      setProgress('Читаем файл…');
      await frame();
      const m = await loadConverter();
      return m.parseV17(text);
    });

    const fromBase = (fromAuto) => readWith(async () => {
      setProgress('Читаем базу…');
      await frame();
      const m = await loadConverter();
      const backup = await m.readV17Db();
      if (!backup) throw new m.ImportError('no_db');
      return backup;
    }, { fromAuto });

    input.addEventListener('change', async () => {
      const [file] = input.files ?? [];
      input.value = '';
      if (!file || busy) return;
      let text;
      try {
        text = await file.text();
      } catch (failure) {
        if (live()) showError(errorText(failure));
        return;
      }
      if (live()) fromText(text);
    });

    if (waiting) {
      setAutoUnfinished(true);
      hold(true);
      progress.classList.add('im-progress-main');
      body.replaceChildren(
        el('h2', { class: 'im-title', 'data-testid': 'import-auto' }, 'Переносим данные из Кассы стройки'),
        progress,
        el('p', { class: 'stub-note' }, BUSY_NOTE),
        error,
      );
      fromBase(true);
      return;
    }

    body.replaceChildren(
      el('p', { class: 'stub-note' }, 'Перенос заменит все данные Кассы 2 данными Кассы стройки. Старая база не меняется.'),
      pick,
      el('p', { class: 'stub-note im-hint' }, 'Файл kassa-backup-….json из «Бэкап» Кассы стройки'),
      base,
      error,
      progress,
    );

    loadConverter().then((m) => m.hasV17Db()).then((has) => {
      if (!live()) return;
      if (has) {
        baseButton = el('button', {
          class: 'button', type: 'button', 'data-action': 'import-db', disabled: busy, onClick: () => fromBase(false),
        }, 'Из базы Кассы стройки на этом устройстве');
        base.replaceChildren(baseButton);
      } else {
        base.replaceChildren(el('p', { class: 'stub-note im-hint', 'data-testid': 'import-no-db' },
          'Базы Кассы стройки на этом устройстве нет — выберите файл бэкапа'));
      }
    }).catch((failure) => console.error(failure));

    // A file from «Восстановить из бэкапа».
    if (params.get('source') === 'file' && pendingText !== null) {
      const text = pendingText;
      pendingText = null;
      fromText(text);
    }
  }

  // ---- step map ----
  function renderMap() {
    const { backup } = flow;
    let busy = false;
    const sections = el('div', { class: 'im-sections' });
    const check = el('button', {
      class: 'button button-primary button-save', type: 'button', 'data-action': 'import-check',
    }, 'Сверить');

    flow.balances ??= new Map(walletAccounts(backup).map((account) => [account.id, v17.balanceFromTransactions(account, backup.tables.transactions)]));
    const balanceOf = (account) => flow.balances.get(account.id) ?? 0;
    // While «Сверить» is off, the reason is right above it; a tap shows the first red line.
    const reason = el('button', {
      class: 'field-error im-reason', type: 'button', 'data-testid': 'map-reason', hidden: true,
      onClick: () => sections.querySelector('[data-testid="map-problem"]')?.scrollIntoView({ block: 'center' }),
    });

    function problemLines(problems, match) {
      return problems.filter(match).map((problem) => el('p', { class: 'field-error im-problem', 'data-testid': 'map-problem' }, problem.text));
    }

    function draw() {
      const { mapping } = flow;
      const problems = v17.validateMapping(backup, mapping);
      // A problem shows under every row it names (both accounts of a pair, the person).
      const shown = new Set();
      const names = (problem, test) => {
        if (!test(problem)) return false;
        shown.add(problem);
        return true;
      };
      const groupName = new Map(mapping.wallets.map((group) => [group.key, group.name]));
      const accountRows = walletAccounts(backup).map((account) => {
        const target = targetOf(mapping, account.id);
        const to = target === BOSS ? v17.BOSS_WALLET_NAME : groupName.get(target) ?? '—';
        // The 1.7 balance tells two accounts of the same name apart.
        const subs = [`остаток ${formatMoney(balanceOf(account), account.currency)}`];
        if (account.is_archived === true) subs.push('в архиве');
        const sub = subs.join(' · ');
        return el('li', { class: 'im-item' },
          el('button', {
            class: 'row row-button chevron im-row',
            type: 'button',
            'data-testid': 'map-account',
            'data-account-id': account.id,
            disabled: busy,
            onClick: () => chooseTarget(account),
          },
          el('span', { class: 'row-main' },
            el('span', { class: 'row-title' }, `${v17.v17AccountName(account)} · ${symbol(account.currency)} → ${to}`),
            sub && el('span', { class: 'row-sub' }, sub))),
          problemLines(problems, (problem) => names(problem, (item) => item.account_ids.includes(account.id))));
      });

      const bossRows = bossCandidates(backup).map(({ group, text }) => {
        const on = group.ids.every((id) => mapping.boss_party_ids.includes(id));
        return el('li', { class: 'im-item' },
          el('button', {
            class: 'row row-button im-row im-switch-row',
            type: 'button',
            'data-testid': 'map-boss-party',
            'data-party-id': group.main.id,
            'aria-pressed': String(on),
            disabled: busy,
            onClick: () => {
              flow.mapping = toggleBossParty(flow.mapping, group.ids, !on);
              flow.conversion = null;
              draw();
            },
          },
          el('span', { class: 'row-main' },
            el('span', { class: 'row-title' }, text),
            el('span', { class: 'row-sub' }, on ? 'В „Шеф“' : 'Заём')),
          el('span', { class: 'switch', 'aria-hidden': 'true' })),
          problemLines(problems, (problem) => names(problem, (item) => Boolean(item.party_ids?.some((id) => group.ids.includes(id))))));
      });

      const merged = v17.partyGroups(backup).filter((group) => group.ids.length > 1).map((group) => {
        const others = group.rows.filter((row) => row.id !== group.main.id).map((row) => cleanName(row.name));
        return el('li', { class: 'row row-compact', 'data-testid': 'map-merged' },
          el('p', { class: 'row-title' }, `${cleanName(group.main.name)} ← ${others.join(', ')}`));
      });

      const rest = problems.filter((problem) => !shown.has(problem))
        .map((problem) => el('p', { class: 'field-error im-problem', 'data-testid': 'map-problem' }, problem.text));
      // replaceChildren (unlike el) would write `false` and arrays as text.
      sections.replaceChildren(...[
        card('Кошельки', accountRows, 'im-map'),
        bossRows.length > 0 && el('section', { class: 'card im-card im-map' },
          el('div', { class: 'card-head' }, el('h2', {}, 'Шеф')),
          el('p', { class: 'card-note im-note' }, 'Деньги этих людей — переводы «Шеф» ↔ кошелёк; выключено — отдельный заём.'),
          el('ul', { class: 'rows' }, bossRows)),
        merged.length > 0 && el('section', { class: 'card im-card' },
          el('div', { class: 'card-head' }, el('h2', {}, 'Кому и от кого')),
          el('p', { class: 'card-note im-note' }, 'Одинаковые имена сливаются в одно.'),
          el('ul', { class: 'rows' }, merged)),
        ...rest,
      ].filter(Boolean));
      check.disabled = busy || problems.length > 0;
      reason.hidden = problems.length === 0;
      reason.textContent = problems.length ? `Исправьте отмеченное красным: ${problems[0].text}` : '';
    }

    async function chooseTarget(account) {
      if (busy) return;
      const { options, current } = accountOptions(backup, flow.mapping, account);
      const value = await openOptionsSheet({ title: `${v17.v17AccountName(account)} · ${symbol(account.currency)}`, options, value: current });
      if (value === undefined || value === current || !live()) return;
      flow.mapping = moveAccount(backup, flow.mapping, account.id, value);
      flow.conversion = null;
      draw();
    }

    check.addEventListener('click', async () => {
      if (busy || check.disabled) return;
      busy = true;
      draw();
      check.textContent = 'Сверяем…';
      showError('');
      try {
        if (await convertFlow()) go('check');
      } catch (failure) {
        if (!live()) return;
        busy = false;
        check.textContent = 'Сверить';
        setProgress('');
        showError(errorText(failure));
        draw();
      }
    });

    body.replaceChildren(
      el('p', { class: 'stub-note' }, 'Проверьте, куда попадут счета Кассы стройки. Обычно менять ничего не нужно.'),
      sections,
      el('div', { class: 'im-actions' }, reason, check, progress, error),
    );
    draw();
  }

  // ---- step check ----
  function renderCheck() {
    const { conversion: { report } } = flow;
    if (report.stop) {
      closeOnHead(false);
      hold(false);
      if (flow.auto) setAutoUnfinished(true);
      const rows = report.stop.rows.map((row) => {
        const first = row.number != null ? `№ ${row.number}` : row.date ? 'Начальный остаток' : 'Без номера';
        return el('li', { class: 'row row-compact im-line', 'data-testid': 'import-stop-row' },
          el('div', { class: 'row-main' },
            el('p', { class: 'row-title' }, row.date ? `${first} · ${formatDate(row.date)}` : first),
            el('p', { class: 'row-sub' }, `${row.account} · ${formatMoney(row.amount, row.currency)}`)));
      });
      // replaceChildren (unlike el) would write `false` as text.
      body.replaceChildren(...[
        el('h2', { class: 'im-title im-bad' }, 'Перенос остановлен — ничего не изменено'),
        el('p', { class: 'stub-note' }, STOP_TEXT[report.stop.code] ?? ''),
        el('p', { class: 'stub-note', 'data-testid': 'import-next' }, STOP_NEXT),
        flow.auto && el('p', { class: 'stub-note', 'data-testid': 'import-auto-later' }, AUTO_LATER),
        card(null, rows),
        el('div', { class: 'im-actions' }, closeButton({ primary: true })),
      ].filter(Boolean));
      return;
    }
    if (!report.ok) {
      closeOnHead(false);
      hold(false);
      if (flow.auto) setAutoUnfinished(true);
      const rows = report.differences.map((check) => el('li', { class: 'row row-compact im-line', 'data-testid': 'import-diff-row' },
        el('div', { class: 'row-main' },
          el('p', { class: 'row-title' }, check.label),
          el('p', { class: 'row-sub im-diff' }, diffText(check)))));
      body.replaceChildren(...[
        el('h2', { class: 'im-title im-bad' }, 'Перенос не сошёлся — ничего не изменено'),
        el('p', { class: 'stub-note', 'data-testid': 'import-next' }, DIFF_NEXT),
        flow.auto && el('p', { class: 'stub-note', 'data-testid': 'import-auto-later' }, AUTO_LATER),
        el('section', { class: 'card im-card', 'data-testid': 'import-diff' }, el('ul', { class: 'rows' }, rows)),
        el('div', { class: 'im-actions' },
          closeButton({ primary: true }),
          !flow.auto && el('button', {
            class: 'button', type: 'button', 'data-action': 'import-remap', onClick: () => go('map'),
          }, 'Изменить сопоставление')),
      ].filter(Boolean));
      return;
    }

    // (c) The summary is the confirmation.
    // The buttons sit right under the main lines, the details («Свёрнуто», «Не перенесено») below.
    const summary = el('div', { class: 'im-summary', 'data-testid': 'import-confirm' });
    const actions = el('div', { class: 'im-actions' });
    const wait = el('p', { class: 'stub-note', 'data-testid': 'import-wait', hidden: true }, BUSY_NOTE);
    const noCopy = el('p', { class: 'field-error', 'data-testid': 'import-no-copy', hidden: true }, 'Не сохранили копию — перенос не начат');
    const controls = el('div', { class: 'im-actions' }, actions, noCopy, wait, error);
    const fill = (cards) => {
      const [main, ...details] = cards;
      summary.replaceChildren(main, controls, ...details.filter(Boolean));
    };
    fill(summaryCards(report));
    body.replaceChildren(summary);

    let copyNeeded = false;
    let prepared = null;
    let copied = false;
    let busy = false;
    const copy = el('button', {
      class: 'button button-primary', type: 'button', 'data-action': 'import-copy', disabled: true,
    }, PREPARING);
    const apply = el('button', {
      class: 'button', type: 'button', 'data-action': 'import-apply', disabled: true,
    }, 'Перенести');

    function update() {
      copy.disabled = busy || !prepared || copied;
      copy.textContent = copied ? 'Копия сохранена' : prepared ? 'Сохранить копию' : PREPARING;
      copy.classList.toggle('button-primary', !copied);
      apply.disabled = busy || (copyNeeded && !copied);
      apply.textContent = busy ? 'Переносим…' : 'Перенести';
      apply.classList.toggle('button-primary', !copyNeeded || copied);
      apply.setAttribute('aria-busy', String(busy));
      wait.hidden = !busy;
    }

    copy.addEventListener('click', async () => {
      if (copy.disabled) return;
      copy.disabled = true;
      noCopy.hidden = true;
      let saved = false;
      try {
        // The share is the first await of the tap (iOS).
        saved = await shareBackupFile(prepared);
      } catch (failure) {
        failed(failure);
      }
      if (!live()) return;
      copied = saved === true;
      noCopy.hidden = copied;
      update();
    });

    async function doApply() {
      busy = true;
      flow.applying = true;
      showError('');
      noCopy.hidden = true;
      update();
      let result = null;
      try {
        const { applyImport } = await loadApply();
        result = await applyImport(flow.conversion, {
          backup: flow.backup, mapping: flow.mapping, saveCopy: copyNeeded ? () => copied : null, auto: flow.auto,
        });
      } catch (failure) {
        result = { applied: false, reason: 'error', failure };
      }
      if (result.applied) {
        flow.applied = true;
        setAutoUnfinished(false);
        return; // the shell starts over on /import?step=done (DATA_REPLACED)
      }
      flow.applying = false;
      if (!live()) return;
      busy = false;
      hold(false);
      if (result.reason === 'already') {
        // Another tab has imported meanwhile: its summary.
        flow = null;
        setAutoUnfinished(false);
        go('done');
        return;
      }
      if (result.reason === 'no-copy') {
        copied = false;
        noCopy.hidden = false;
        // Data came in meanwhile (another tab): the copy is needed now, in any run.
        showButtons(true);
      } else if (result.reason === 'not-ok') {
        showError('Сверка не сошлась — ничего не изменено. Начните перенос заново.');
      } else {
        showError(errorText(result.failure));
      }
      update();
    }
    apply.addEventListener('click', () => {
      if (!apply.disabled) doApply();
    });

    function showButtons(needCopy) {
      copyNeeded = needCopy;
      actions.replaceChildren(...[
        copyNeeded && el('p', { class: 'stub-note' }, 'Сначала сохраните копию данных Кассы 2 — без неё перенос не начнётся.'),
        copyNeeded && copy,
        apply,
      ].filter(Boolean));
      update();
      if (copyNeeded && !prepared) {
        prepareBackupFile('import').then((file) => {
          if (!live()) return;
          prepared = file;
          update();
        }, failed);
      }
    }

    Promise.all([getSettings(), loadApply().then((m) => m.replacedCount())]).then(([settings, count]) => {
      if (!live()) return;
      fill(summaryCards(report, { replaceCount: count }));
      const needCopy = needsCopy(settings);
      // The automatic run applies at once: by §2.3 there is nothing to copy.
      if (flow.auto && !needCopy) {
        hold(true);
        actions.replaceChildren(apply);
        doApply();
        return;
      }
      showButtons(needCopy);
    }).catch((failure) => {
      if (live()) showError(errorText(failure));
    });
  }

  // ---- step done ----
  function renderDone() {
    const backupButton = el('button', {
      class: 'button button-primary', type: 'button', 'data-action': 'import-backup', disabled: true,
    }, PREPARING);
    const doneButton = el('button', {
      class: 'button', type: 'button', 'data-action': 'import-done', onClick: () => goBack('/'),
    }, 'Готово');
    const lines = el('div', { class: 'im-summary' });
    body.replaceChildren(el('div', { class: 'im-done', 'data-testid': 'import-summary' },
      el('h2', { class: 'im-title' }, 'Перенос готов'),
      el('p', { class: 'stub-note' }, 'Сохраните бэкап сразу — в нём уже данные Кассы 2.'),
      el('div', { class: 'im-actions' }, backupButton, doneButton),
      lines));

    let prepared = null;
    let loads = 0;
    async function prepare() {
      const thisLoad = ++loads;
      prepared = null;
      backupButton.disabled = true;
      backupButton.textContent = PREPARING;
      const file = await prepareBackupFile('backup');
      if (!live() || thisLoad !== loads) return;
      prepared = file;
      backupButton.disabled = false;
      backupButton.textContent = 'Сохранить бэкап';
    }
    backupButton.addEventListener('click', async () => {
      if (!prepared || backupButton.disabled) return;
      backupButton.disabled = true;
      let saved = false;
      try {
        saved = await quickBackup(prepared);
      } catch (failure) {
        failed(failure);
      }
      if (saved) {
        toast('Бэкап сохранён');
        if (live()) prepare().catch(failed);
      } else {
        backupButton.disabled = false;
      }
    });

    const clarify = (tagId) => () => navigate(`/journal?${toParams({ period: 'all', filter: { tag: tagId } })}`);

    getSettings().then(async (settings) => {
      if (!live()) return;
      const legacy = settings?.legacy_import;
      if (!legacy) {
        // Nothing was imported here: the flow starts over.
        flow = null;
        navigate('/import', { replace: true });
        return;
      }
      const report = flow?.applied || flow?.applying ? flow.conversion.report : null;
      if (report) {
        lines.replaceChildren(...summaryCards(report, { done: true, onClarify: clarify(report.clarify.tag_id) }).filter(Boolean));
      } else {
        // After a reload: what settings.legacy_import keeps, and «Уточнить» from the records.
        const counts = legacy.counts ?? {};
        const rows = [line('records', recordsText(counts.records ?? 0, counts.first_date, counts.last_date)), line('dirs', dirsText(counts))];
        const [m, view] = await Promise.all([loadConverter(), getView()]);
        if (!live()) return;
        const tag = view.refs.tags.find((row) => row.norm === normalizeName(m.CLARIFY_TAG_NAME));
        const count = tag ? view.live.filter((record) => record.tag_ids?.includes(tag.id)).length : 0;
        if (count > 0) {
          rows.push(el('li', { class: 'row row-compact im-line', 'data-testid': 'import-line', 'data-kind': 'clarify' },
            el('button', {
              class: 'row-button chevron im-clarify', type: 'button', 'data-action': 'import-clarify', onClick: clarify(tag.id),
            }, `Уточнить: ${records(count)}`)));
        }
        lines.replaceChildren(card(null, rows));
      }
      await prepare();
    }).catch(failed);
  }

  if (step === 'source') renderSource();
  else if (step === 'map') renderMap();
  else if (step === 'check') renderCheck();
  else renderDone();
}

// «Перенесено ДД.ММ.ГГГГ» under the Ещё row (settings.legacy_import.at, Bishkek date).
export function importedText(settings) {
  const at = settings?.legacy_import?.at;
  if (!at || Number.isNaN(Date.parse(at))) return '';
  return `Перенесено ${formatDate(todayIso(new Date(at)))}`;
}
