// «Удалить» and «Вернуть» with the minus check of SPEC §7.2 «Минус при записи, удалении и
// возврате» (stage-5 plan §3.4, decision D13). Before writing, debts.minusAfterChange over
// the warm store says which minuses the change makes new or deeper from the record's date
// on (day by day); then ledger.js writes. The words go into the toast: «Удалено. Наличные
// уйдут в минус с 05.12.2026: −20 000 сом». «Отменить» (ledger restoreRecord / deleteRecord
// straight) never warns. Callers: journal.js swipe delete, record.js «Удалить» / «Вернуть»,
// deleted.js «Вернуть»; dir-list.js «Объединить с…» of two кто (mergeWarnings, invariant 7).
import { db } from './db.js';
import { minusAfterChange, minusAfterMerge } from './debts.js';
import { partyLabel } from './describe.js';
import { deleteRecord, restoreRecord, walletVerb } from './ledger.js';
import { formatDate, formatMoney } from './money.js';
import { getView } from './store.js';

const NO_PARTY = 'Не указано';

function partyName(refs, id) {
  const party = id ? refs?.partyById?.get(id) : null;
  return party ? partyLabel(party.name) : NO_PARTY;
}

// One MinusChange of debts.minusAfterChange in words (plan §3.4): a wallet, a person and a
// car (stage 6) with the lowest value; a supplier and a loan with what stays owed to us after
// all records (the lowest only when a later debt ate it all).
export function minusText(change, refs) {
  const money = (value) => formatMoney(value, change.currency);
  const from = formatDate(change.from);
  const left = change.end < 0 ? -change.end : -change.min;
  if (change.kind === 'wallet') {
    const name = refs?.walletById?.get(change.wallet_id)?.name ?? 'Кошелёк';
    return `${name} ${walletVerb(name)} в минус с ${from}: ${money(change.min)}`;
  }
  if (change.kind === 'person') {
    const name = refs?.walletById?.get(change.wallet_id)?.name ?? 'Человек';
    return `${name} потратит свои с ${from}: ${money(-change.min)}`;
  }
  if (change.kind === 'car') {
    // Stage 6 (plan §4.5): «Остаток «Пример-Седан» уйдёт в минус с 15.12.2026: −$10 000».
    const name = refs?.walletById?.get(change.wallet_id)?.name ?? 'Машина';
    return `Остаток «${name}» уйдёт в минус с ${from}: ${money(change.min)}`;
  }
  if (change.kind === 'supplier') return `${partyName(refs, change.party_id)}: аванс ${money(left)} с ${from}`;
  if (change.kind === 'loan') {
    const loan = change.loan_id ? refs?.loanById?.get(change.loan_id) : null;
    return `Заём ${partyName(refs, loan?.party_id ?? change.party_id)}: переплата ${money(left)} с ${from}`;
  }
  return '';
}

// → [{ code: change.kind, message, change }] in the order of minusAfterChange.
export function minusWarnings(changes, refs) {
  return (changes ?? []).map((change) => ({ code: change.kind, message: minusText(change, refs), change }))
    .filter((warning) => warning.message);
}

// The toast: «Удалено» / «Возвращено: № 512» alone, or with the first warning
// («Удалено. Наличные уйдут в минус с 05.12.2026: −20 000 сом») and « (и ещё N)» for the rest.
// warnings: from deleteChecked / restoreChecked (objects with `message`, or plain strings).
export function warningToast(prefix, warnings = []) {
  const texts = (warnings ?? []).map((warning) => (typeof warning === 'string' ? warning : warning?.message)).filter(Boolean);
  if (!texts.length) return prefix;
  const more = texts.length > 1 ? ` (и ещё ${texts.length - 1})` : '';
  return `${prefix}. ${texts[0]}${more}`;
}

// «Удалить» with the check. → { record, warnings }
export async function deleteChecked(id, { reason = '' } = {}) {
  const view = await getView();
  const changes = minusAfterChange(view.records, view.refs, { removeId: id });
  const record = await deleteRecord(id, { reason });
  return { record, warnings: minusWarnings(changes, view.refs) };
}

// «Вернуть» (record card of a deleted record, «Удалённые») with the check. The row as it
// will be is the stored one with deleted_at null. → { record, warnings }
export async function restoreChecked(id) {
  const [view, row] = await Promise.all([getView(), id ? db.records.get(id) : null]);
  const changes = row?.deleted_at ? minusAfterChange(view.records, view.refs, { add: { ...row, deleted_at: null } }) : [];
  const record = await restoreRecord(id);
  return { record, warnings: minusWarnings(changes, view.refs) };
}

// «Объединить с…» of two кто (SPEC §7.2, invariant 7): the advances the merge makes new or
// deeper, read before the question (a merge cannot be undone). → [{ code, message, change }]
export async function mergeWarnings(fromId, intoId) {
  const view = await getView();
  return minusWarnings(minusAfterMerge(view.records, view.refs, fromId, intoId), view.refs);
}
