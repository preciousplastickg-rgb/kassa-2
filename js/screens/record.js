// Record card `/record?id=…&tab=…` (SPEC §6.3, stage-3 plan 2.5): the facts of a record,
// links to its «кто» and object, «Изменить» / «Повторить» (what the stage-3 form edits),
// «Удалить» with «Отменить», «Вернуть» for a deleted one, and «История» from audit_log.
// «Начальный остаток» is corrected right here: сумма, дата, курс, заметка (plan D7).
// Stage 5 (plan §5.4): a wallet opens its card (a car its records), «Кому» / «От кого» the
// party card, «Заём» the loan card; «Погашено», «Основной долг», «в т. ч. проценты», «Отдать
// до» and the debts a pay settled («Бетон от 05.11 — 50 000 сом», the FIFO of the store
// view); «Удалить» and «Вернуть» warn of a minus they make (record-actions.js).
// Stage 6 (plan §5.5, SPEC §6.3 «Этап 6»): «Повторять каждый месяц» (the template sheet,
// then ledger.addTemplate — the record becomes the payment of its month when that month is
// in the template's months, recurring.repeatStart; «Отменить»), the
// fact «Регулярный: Аренда офиса · за январь 2027» (opens the template card), «Машина» and a
// car wallet open the car card; car records have «Изменить» / «Повторить» (describe.js).
import {
  carHref, loanHref, openItemTitle, partyHref, pathOf, templateHref, walletHref,
} from '../card-links.js';
import { onRecordsChanged } from '../changes.js';
import { db } from '../db.js';
import {
  amountText, canEditInForm, formatStamp, historyText, kindLabel, monthLabel, partyLabel, templateTitle, termsText,
} from '../describe.js';
import {
  addTemplate, checkTemplate, restoreRecord, templateDraftOf, undoAddTemplate, undoUpdate, updateOpening,
} from '../ledger.js';
import {
  amountToTyping, currencyInfo, formatDate, formatMoney, formatRate, parseAmount, parseRate, rateOn, todayIso,
} from '../money.js';
import { goBack, navigate } from '../nav.js';
import { deleteChecked, restoreChecked, warningToast } from '../record-actions.js';
import { repeatStart } from '../recurring.js';
import { signLabels } from '../start-draft.js';
import { getRefs, getView } from '../store.js';
import { openDateSheet } from '../ui/date-sheet.js';
import { el } from '../ui/dom.js';
import { formHead } from '../ui/form.js';
import { openNameSheet } from '../ui/name-sheet.js';
import { openNumberSheet } from '../ui/number-sheet.js';
import { openTemplateSheet } from '../ui/template-sheet.js';
import { toast } from '../ui/toast.js';
import { notFoundScreen, showError } from './dir-list.js';
import { tabRoot } from './journal.js';
import { draftSummary, templateAmountText } from './templates.js';

const TABS = new Set(['home', 'journal', 'objects', 'reports', 'more']);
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
    const [lost, parts] = await Promise.all([lostNamesOf(audits, refs), payParts(record)]);
    if (!isCurrent() || leaving) return;
    const top = shown ? view.scrollTop : 0;
    draw(record, refs, audits, lost, parts);
    if (shown) view.scrollTop = top;
    shown = true;
  }

  // The debts a live pay settled (FIFO of the store view): [{ debt_id|null, settle, credit }].
  async function payParts(record) {
    if (record.debt !== 'pay' || record.deleted_at) return [];
    const data = await getView({ debts: true });
    const list = data.allocation?.parts?.get(record.id) ?? [];
    const ids = list.map((part) => part.debt_id).filter(Boolean);
    const credits = ids.length ? await db.records.bulkGet(ids) : [];
    const byId = new Map(credits.filter(Boolean).map((row) => [row.id, row]));
    return list.map((part) => ({ ...part, credit: part.debt_id ? byId.get(part.debt_id) ?? null : null }));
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

  function recordFacts(record, refs, parts = []) {
    const facts = [fact('date', 'Дата', formatDate(record.date))];
    const wallet = (walletId) => refs.walletById.get(walletId)?.name ?? '—';
    // A wallet opens its card (a car the car card, stage 6), as on Главная «Деньги» (plan §5.4, D1).
    const walletFact = (field, label, walletId) => (refs.walletById.has(walletId)
      ? fact(field, label, wallet(walletId), {
        testid: `record-${field}`, onClick: () => navigate(pathOf(walletHref(refs.walletById.get(walletId), tab))),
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
        testid: 'record-party', onClick: () => navigate(pathOf(partyHref(party.id, tab))),
      }));
    }
    facts.push(...debtFacts(record, refs, parts));
    const object = record.object_id ? refs.objectById.get(record.object_id) : null;
    if (object) {
      facts.push(fact('object', 'Объект', object.name, {
        testid: 'record-object', onClick: () => navigate(`/object?id=${object.id}&tab=${tab}`),
      }));
    }
    const car = record.car_id ? refs.walletById.get(record.car_id) : null;
    if (car) {
      facts.push(fact('car', 'Машина', car.name, {
        testid: 'record-car', onClick: () => navigate(pathOf(carHref(car.id, tab))),
      }));
    }
    const category = record.category_id ? refs.categoryById.get(record.category_id) : null;
    if (category) facts.push(fact('category', 'Категория', category.name));
    const purpose = record.purpose_id ? refs.purposeById.get(record.purpose_id) : null;
    if (purpose) facts.push(fact('purpose', 'За что', purpose.name));
    const tags = (record.tag_ids ?? []).map((tagId) => refs.tagById.get(tagId)?.name).filter(Boolean);
    if (tags.length) facts.push(fact('tags', 'Метки', tags.join(', ')));
    if (record.qty !== null && record.qty !== undefined) facts.push(fact('qty', 'Кол-во', qtyText(record.qty, purpose?.unit ?? null)));
    if (record.note) facts.push(fact('note', 'Заметка', record.note));
    if (record.template_id) facts.push(templateFact(record, refs));
    return facts;
  }

  // «Регулярный: Аренда офиса · за январь 2027» of a payment; a deleted template is named,
  // not opened (its card says «Не найдено»).
  function templateFact(record, refs) {
    const template = refs.templateById?.get(record.template_id) ?? null;
    const month = monthLabel(record.period);
    const name = template?.title || 'Регулярный';
    const text = [template?.deleted_at ? `${name} (удалён)` : name, month && `за ${month}`].filter(Boolean).join(' · ');
    if (!template || template.deleted_at) return fact('template', 'Регулярный', template ? text : `удалён${month ? ` · за ${month}` : ''}`);
    return fact('template', 'Регулярный', text, {
      testid: 'record-template', onClick: () => navigate(pathOf(templateHref(template.id, tab))),
    });
  }

  // «Повторять каждый месяц» (SPEC §6.3 «Этап 6»): a live record without a template whose
  // draft a template may take — расход, приход, перевод, «Выдать», no debt, not a car's.
  function canRepeatMonthly(record, refs) {
    if (record.deleted_at || record.template_id || record.debt) return false;
    const draft = templateDraftOf(record);
    return checkTemplate({ draft }, { refs, partial: true, stored: { amount_fixed: true } }).ok;
  }

  // The sheet opens in the tap (its «Название» is prefilled, not focused); «Сохранить» →
  // addTemplate with the record linked as the payment of its own month when that month is
  // in the template's months (repeatStart).
  async function repeatMonthly(record, refs) {
    const draft = templateDraftOf(record);
    const today = todayIso();
    const fields = await openTemplateSheet({
      title: templateTitle(record, refs),
      day: Number(record.date.slice(8, 10)),
      amountFixed: true,
      startMonth: repeatStart(record.date, today),
      summary: draftSummary(draft, refs, { amount: templateAmountText({ draft, amount_fixed: true }) }),
      today,
    });
    if (!fields) return;
    const month = record.date.slice(0, 7);
    const inRange = fields.start_month <= month && (!fields.end_month || month <= fields.end_month);
    let result;
    try {
      result = await addTemplate({ ...fields, draft }, { linkRecordId: inRange ? record.id : null });
    } catch (error) {
      showError(error);
      return;
    }
    toast(`Регулярный «${result.template.title}» создан`, {
      actionLabel: 'Отменить', onAction: () => undoAddTemplate(result).catch(showError),
    });
  }

  // Stage-5 facts of a debt record: «Погашено» (another currency), «Заём», «Основной долг»,
  // «в т. ч. проценты», «Отдать до», and what a pay settled.
  function debtFacts(record, refs, parts) {
    const facts = [];
    const settleCurrency = record.settle_currency ?? record.currency;
    if ((record.debt === 'pay' || record.debt === 'refund') && settleCurrency !== record.currency && Number.isSafeInteger(record.settle)) {
      facts.push(fact('settle', 'Погашено', formatMoney(record.settle, settleCurrency)));
    }
    const loan = record.loan_id ? refs.loanById.get(record.loan_id) : null;
    if (loan) {
      const lender = refs.partyById.get(loan.party_id)?.name;
      const text = `${lender ? `${partyLabel(lender)} · ` : ''}${termsText(loan)}`;
      facts.push(loan.deleted_at
        ? fact('loan', 'Заём', text)
        : fact('loan', 'Заём', text, { testid: 'record-loan', onClick: () => navigate(pathOf(loanHref(loan.id, tab))) }));
    }
    if (record.debt === 'repay') {
      const loanCurrency = settleCurrency;
      if (Number.isSafeInteger(record.settle) && record.settle > 0) facts.push(fact('principal', 'Основной долг', formatMoney(record.settle, loanCurrency)));
      if ((record.interest ?? 0) > 0) facts.push(fact('interest', 'в т. ч. проценты', formatMoney(record.interest, loanCurrency)));
    }
    if (record.due_date) facts.push(fact('due', 'Отдать до', formatDate(record.due_date)));
    const today = todayIso();
    for (const part of parts) {
      const amount = formatMoney(part.settle ?? part.amount ?? 0, settleCurrency);
      if (!part.debt_id) {
        facts.push(fact('part', 'Оплачено', `аванс — ${amount}`, { testid: 'record-part' }));
        continue;
      }
      const label = openItemTitle({ date: part.credit?.date ?? '' }, part.credit, refs, today);
      facts.push(fact('part', 'Оплачено', `${label} — ${amount}`, {
        testid: 'record-part', onClick: () => navigate(`/record?id=${encodeURIComponent(part.debt_id)}&tab=${tab}`),
      }));
    }
    return facts;
  }

  function draw(record, refs, audits, lost, parts = []) {
    const opening = refs.categoryById.get(record.category_id)?.code === 'opening';
    const deleted = Boolean(record.deleted_at);
    // A deleted opening is not corrected (the ledger would refuse): plain facts until «Вернуть».
    const facts = opening && !deleted ? openingFacts(record, refs) : recordFacts(record, refs, parts);
    if (record.created_at) facts.push(fact('created', 'Записана', formatStamp(record.created_at)));
    if (record.updated_at && record.updated_at !== record.created_at) facts.push(fact('updated', 'Изменена', formatStamp(record.updated_at)));

    const actions = [];
    if (deleted) {
      actions.push(action('record-restore', 'Вернуть', async () => {
        try {
          const { record: back, warnings } = await restoreChecked(record.id);
          toast(warningToast(`Возвращено: № ${back.number}`, warnings));
        } catch (error) {
          showError(error);
        }
      }));
    } else {
      if (!opening && canEditInForm(record, refs)) {
        actions.push(action('record-edit', 'Изменить', () => navigate(`/new?id=${record.id}`)));
        actions.push(action('record-repeat', 'Повторить', () => navigate(`/new?repeat=${record.id}`)));
      }
      if (!opening && canRepeatMonthly(record, refs)) {
        actions.push(action('record-repeat-monthly', 'Повторять каждый месяц', () => repeatMonthly(record, refs).catch(showError)));
      }
      actions.push(action('record-delete', 'Удалить', async () => {
        let warnings;
        try {
          ({ warnings } = await deleteChecked(record.id));
        } catch (error) {
          showError(error);
          return;
        }
        leaving = true;
        goBack(root);
        toast(warningToast('Удалено', warnings), { actionLabel: 'Отменить', onAction: () => restoreRecord(record.id).catch(showError) });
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
