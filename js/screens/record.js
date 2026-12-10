// Record card `/record?id=…&tab=…` (SPEC §6.3, stage-3 plan 2.5): the facts of a record,
// links to its «кто» and object, «Изменить» / «Повторить» (what the stage-3 form edits),
// «Удалить» with «Отменить», «Вернуть» for a deleted one, and «История» from audit_log.
// «Начальный остаток» is corrected right here: сумма, дата, курс, заметка (plan D7).
import { onRecordsChanged } from '../changes.js';
import { db } from '../db.js';
import {
  amountText, canEditInForm, formatStamp, historyText, kindLabel,
} from '../describe.js';
import {
  deleteRecord, restoreRecord, undoUpdate, updateOpening,
} from '../ledger.js';
import {
  amountToTyping, currencyInfo, formatDate, formatMoney, formatRate, parseAmount, parseRate, rateOn,
} from '../money.js';
import { goBack, navigate } from '../nav.js';
import { signLabels } from '../start-draft.js';
import { getRefs } from '../store.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openNumberSheet } from '../ui/number-sheet.js';
import { toast } from '../ui/toast.js';
import { notFoundScreen, showError } from './dir-list.js';
import { tabRoot } from './journal.js';

const TABS = new Set(['home', 'journal', 'objects', 'more']);
// Fields of a record that point at directory rows, for the names of merged-away rows.
const FIELD_TABLES = {
  party_id: 'parties', purpose_id: 'purposes', tag_ids: 'tags', wallet_id: 'wallets', to_wallet_id: 'wallets',
  car_id: 'wallets', object_id: 'objects', category_id: 'categories',
};
const MAP_OF = {
  parties: 'partyById', purposes: 'purposeById', tags: 'tagById', wallets: 'walletById', objects: 'objectById', categories: 'categoryById',
};

const symbolOf = (code) => currencyInfo(code)?.symbol ?? code;
const byAt = (a, b) => String(a.at ?? '').localeCompare(String(b.at ?? ''));

function qtyText(qty, unit) {
  const whole = Math.trunc(qty / 1000);
  const frac = String(Math.abs(qty % 1000)).padStart(3, '0').replace(/0+$/, '');
  return `${frac ? `${whole},${frac}` : whole}${unit ? ` ${unit}` : ''}`;
}

// «$1 000 · по 87,50 · 87 500 сом» for a foreign currency; the rate is the record's own.
function withKgs(text, record) {
  if (record.currency === 'KGS') return text;
  return `${text} · по ${formatRate(record.rate)} · ${formatMoney(record.amount_kgs ?? 0, 'KGS')}`;
}

// «Получено»: what reached the other wallet, the commission of a transfer or the rate of
// an exchange (the foreign side: to_rate when the received currency is not сом).
function receivedText(record) {
  const received = formatMoney(record.to_amount ?? 0, record.to_currency ?? record.currency);
  const toCurrency = record.to_currency ?? record.currency;
  if (toCurrency === record.currency) {
    const fee = (record.amount ?? 0) - (record.to_amount ?? 0);
    if (fee > 0) return `${received} · комиссия ${formatMoney(fee, record.currency)}`;
    if (fee < 0) return `${received} · больше на ${formatMoney(-fee, record.currency)}`;
    return received;
  }
  const foreign = toCurrency !== 'KGS' ? toCurrency : record.currency;
  const rate = toCurrency !== 'KGS' ? record.to_rate : record.rate;
  return rate ? `${received} · курс ${symbolOf(foreign)} ${formatRate(rate)}` : received;
}

// Names of rows the audit rows point at but the directories no longer have (merged
// away): from that row's own audit, the merge or delete entry's `before.name`.
async function lostNamesOf(audits, refs) {
  const unknown = new Map();
  for (const audit of audits) {
    for (const side of [audit.before, audit.after]) {
      if (!side) continue;
      for (const [field, table] of Object.entries(FIELD_TABLES)) {
        const values = field === 'tag_ids' ? side[field] ?? [] : [side[field]];
        for (const value of values) {
          if (value && !refs[MAP_OF[table]]?.has(value)) unknown.set(value, table);
        }
      }
    }
  }
  const lost = new Map();
  await Promise.all([...unknown].map(async ([rowId, table]) => {
    const rows = (await db.audit_log.where('[table+row_id]').equals([table, rowId]).toArray()).sort(byAt).reverse();
    const gone = rows.find((row) => (row.action === 'merge' || row.action === 'delete') && row.before?.name);
    const name = gone?.before?.name ?? rows.find((row) => row.after?.name || row.before?.name)?.after?.name ?? null;
    if (name) lost.set(rowId, name);
  }));
  return lost;
}

export function renderRecord({ view, params, isCurrent }) {
  const id = params.get('id');
  const tab = TABS.has(params.get('tab')) ? params.get('tab') : 'journal';
  const root = tabRoot(tab);
  let leaving = false;
  let shown = false;

  view.replaceChildren(formHead(' ', { href: root }));

  async function load() {
    if (!id) {
      notFoundScreen(view, 'Запись', root);
      return;
    }
    const [record, refs, audits] = await Promise.all([
      db.records.get(id),
      getRefs(),
      db.audit_log.where('[table+row_id]').equals(['records', id]).toArray(),
    ]);
    if (!isCurrent() || leaving) return;
    if (!record) {
      notFoundScreen(view, 'Запись', root);
      return;
    }
    audits.sort(byAt);
    const lost = await lostNamesOf(audits, refs);
    if (!isCurrent() || leaving) return;
    const top = shown ? view.scrollTop : 0;
    draw(record, refs, audits, lost);
    if (shown) view.scrollTop = top;
    shown = true;
  }

  function fact(field, label, value, { onClick = null, testid = null, empty = false } = {}) {
    const children = [
      el('span', { class: 'rc-label' }, label),
      el('span', { class: `rc-value${empty ? ' empty' : ''}` }, value),
    ];
    return el('li', { class: 'rc-fact', 'data-testid': 'record-fact', 'data-field': field },
      onClick
        ? el('button', {
          class: 'row row-button chevron rc-fact-row', type: 'button', 'data-testid': testid, onClick,
        }, ...children)
        : el('div', { class: 'row rc-fact-row' }, ...children));
  }

  function action(testid, label, onClick, { danger = false } = {}) {
    return el('li', {}, el('button', {
      class: `row row-button list-action rc-action${danger ? ' danger' : ''}`, type: 'button', 'data-testid': testid, onClick,
    }, label));
  }

  async function saveOpening(record, changes) {
    let result;
    try {
      result = await updateOpening(record.id, changes);
    } catch (error) {
      showError(error);
      return;
    }
    if (!result.before) return;
    const { before, record: after } = result;
    toast('Сохранено', { actionLabel: 'Отменить', onAction: () => undoUpdate(before, { after }).catch(showError) });
  }

  function openingFacts(record, refs) {
    const info = currencyInfo(record.currency);
    const affix = info?.symbolBefore ? { prefix: info.symbol } : { suffix: info?.symbol ?? record.currency };
    // «Шеф» and people in the words of the first launch: «Должны шефу 1 000 000 сом», never a
    // bare minus; money wallets keep «Сумма».
    const labels = signLabels(refs.walletById.get(record.wallet_id));
    const amountLabel = labels ? (record.kind === 'out' ? labels.minus : labels.plus) : 'Сумма';
    const shown = labels ? formatMoney(record.amount ?? 0, record.currency) : amountText(record);
    const amount = record.currency === 'KGS'
      ? shown
      : `${shown} · ${formatMoney(record.amount_kgs ?? 0, 'KGS')}`;
    const facts = [
      fact('date', 'Дата', formatDate(record.date), {
        testid: 'edit-date',
        onClick: async () => {
          const date = await openDateSheet({ title: 'Дата', value: record.date });
          if (date && date !== record.date) await saveOpening(record, { date });
        },
      }),
      fact('amount', amountLabel, amount, {
        testid: 'edit-amount',
        onClick: async () => {
          const typed = await openNumberSheet({
            title: 'Сумма', value: amountToTyping(record.amount ?? 0), decimals: 2, allowZero: true, ...affix,
          });
          const value = typed === undefined ? null : parseAmount(typed);
          if (value !== null && value !== record.amount) await saveOpening(record, { amount: value });
        },
      }),
    ];
    if (record.currency !== 'KGS') {
      facts.push(fact('rate', 'Курс', `${symbolOf(record.currency)} ${formatRate(record.rate)}`, {
        testid: 'edit-rate',
        onClick: async () => {
          const typed = await openNumberSheet({ title: `Курс ${symbolOf(record.currency)}`, value: formatRate(record.rate), decimals: 4, maxWhole: 7 });
          const rate = typed === undefined ? null : parseRate(typed);
          if (!rate || rate === record.rate) return;
          // The rate of that day in «Курсы» confirmed as it is: nothing new to write there.
          const dayRate = rateOn(refs.rates, record.currency, record.date);
          const typedNew = !(dayRate && dayRate.date === record.date && dayRate.rate === rate);
          await saveOpening(record, { rate, rate_typed: typedNew });
        },
      }));
    }
    facts.push(fact('wallet', 'Кошелёк', refs.walletById.get(record.wallet_id)?.name ?? '—'));
    facts.push(fact('note', 'Заметка', record.note || 'Добавить', {
      testid: 'edit-note',
      empty: !record.note,
      onClick: async () => {
        const note = await openNameSheet({
          title: 'Заметка', value: record.note ?? '', placeholder: 'Заметка', maxLength: 500, allowEmpty: true,
        });
        if (note !== undefined && note !== (record.note ?? '')) await saveOpening(record, { note });
      },
    }));
    return facts;
  }

  function recordFacts(record, refs) {
    const facts = [fact('date', 'Дата', formatDate(record.date))];
    const wallet = (walletId) => refs.walletById.get(walletId)?.name ?? '—';
    // A wallet opens its records, as on Главная «Деньги» (a tap on an entity opens it).
    const walletFact = (field, label, walletId) => (refs.walletById.has(walletId)
      ? fact(field, label, wallet(walletId), {
        testid: `record-${field}`, onClick: () => navigate(`/records?wallet=${walletId}&period=all&tab=${tab}`),
      })
      : fact(field, label, wallet(walletId)));
    if (record.kind === 'move') {
      facts.push(fact('amount', 'Сумма', withKgs(formatMoney(record.amount ?? 0, record.currency), record)));
      facts.push(walletFact('from', 'Откуда', record.wallet_id));
      facts.push(walletFact('to', 'Куда', record.to_wallet_id));
      facts.push(fact('received', 'Получено', receivedText(record)));
    } else {
      facts.push(fact('amount', 'Сумма', withKgs(amountText(record), record)));
      facts.push(record.debt === 'credit' || !record.wallet_id ? fact('wallet', 'Кошелёк', 'в долг') : walletFact('wallet', 'Кошелёк', record.wallet_id));
    }
    const party = record.party_id ? refs.partyById.get(record.party_id) : null;
    if (party) {
      const partyTitle = record.kind === 'in' ? 'От кого' : record.kind === 'out' ? 'Кому' : 'Кому и от кого';
      facts.push(fact('party', partyTitle, party.name, {
        testid: 'record-party', onClick: () => navigate(`/records?party=${party.id}&period=all&tab=${tab}`),
      }));
    }
    const object = record.object_id ? refs.objectById.get(record.object_id) : null;
    if (object) {
      facts.push(fact('object', 'Объект', object.name, {
        testid: 'record-object', onClick: () => navigate(`/object?id=${object.id}&tab=${tab}`),
      }));
    }
    const car = record.car_id ? refs.walletById.get(record.car_id) : null;
    if (car) facts.push(fact('car', 'Машина', car.name));
    const category = record.category_id ? refs.categoryById.get(record.category_id) : null;
    if (category) facts.push(fact('category', 'Категория', category.name));
    const purpose = record.purpose_id ? refs.purposeById.get(record.purpose_id) : null;
    if (purpose) facts.push(fact('purpose', 'За что', purpose.name));
    const tags = (record.tag_ids ?? []).map((tagId) => refs.tagById.get(tagId)?.name).filter(Boolean);
    if (tags.length) facts.push(fact('tags', 'Метки', tags.join(', ')));
    if (record.qty !== null && record.qty !== undefined) facts.push(fact('qty', 'Кол-во', qtyText(record.qty, purpose?.unit ?? null)));
    if (record.note) facts.push(fact('note', 'Заметка', record.note));
    return facts;
  }

  function draw(record, refs, audits, lost) {
    const opening = refs.categoryById.get(record.category_id)?.code === 'opening';
    const deleted = Boolean(record.deleted_at);
    // A deleted opening is not corrected (the ledger would refuse): plain facts until «Вернуть».
    const facts = opening && !deleted ? openingFacts(record, refs) : recordFacts(record, refs);
    if (record.created_at) facts.push(fact('created', 'Записана', formatStamp(record.created_at)));
    if (record.updated_at && record.updated_at !== record.created_at) facts.push(fact('updated', 'Изменена', formatStamp(record.updated_at)));

    const actions = [];
    if (deleted) {
      actions.push(action('record-restore', 'Вернуть', async () => {
        try {
          const back = await restoreRecord(record.id);
          toast(`Возвращено: № ${back.number}`);
        } catch (error) {
          showError(error);
        }
      }));
    } else {
      if (!opening && canEditInForm(record, refs)) {
        actions.push(action('record-edit', 'Изменить', () => navigate(`/new?id=${record.id}`)));
        actions.push(action('record-repeat', 'Повторить', () => navigate(`/new?repeat=${record.id}`)));
      }
      actions.push(action('record-delete', 'Удалить', async () => {
        try {
          await deleteRecord(record.id);
        } catch (error) {
          showError(error);
          return;
        }
        leaving = true;
        goBack(root);
        toast('Удалено', { actionLabel: 'Отменить', onAction: () => restoreRecord(record.id).catch(showError) });
      }, { danger: true }));
    }

    const history = audits.map((audit) => el('li', { class: 'rc-history', 'data-testid': 'history-entry' }, historyText(audit, refs, lost)));
    view.replaceChildren(...[
      formHead(`${kindLabel(record, refs)} № ${record.number}`, { href: root }),
      deleted && el('p', { class: 'rc-deleted-note', 'data-testid': 'deleted-note' },
        `Удалена ${formatStamp(record.deleted_at)}${record.delete_reason ? ` · ${record.delete_reason}` : ''}`),
      el('section', { class: 'card rc-facts' }, el('ul', { class: 'rows' }, facts)),
      el('section', { class: 'card rc-actions' }, el('ul', { class: 'rows' }, actions)),
      history.length > 0 && el('section', { class: 'card' },
        el('div', { class: 'card-head' }, el('h2', {}, 'История')),
        el('ul', { class: 'rows rc-history-list', 'data-testid': 'history' }, history)),
    ].filter(Boolean));
  }

  load().catch(showError);

  const unsubscribe = onRecordsChanged((ids) => {
    if (!isCurrent() || leaving || (ids && !ids.includes(id))) return;
    queueMicrotask(() => {
      if (isCurrent() && !leaving) load().catch(showError);
    });
  });
  return () => unsubscribe();
}
