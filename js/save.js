// The form's one entry point (stage-3 plan 4.3, SPEC §6.2 «Этап 3»): names typed in the
// form (кто, «за что», метки, a new person of «Выдать») are created together with the
// record, in ONE transaction — closing the form creates nothing, a failed save leaves
// nothing behind. A typed name equal to an existing name or alias takes that row; an
// archived one comes back (example J).
import { Dexie, db } from './db.js';
import { recordsChanged } from './changes.js';
import { addEntry, addWallet, scopeRows } from './dict.js';
import { LedgerError, RECORD_TABLES, saveRecord, toLedgerError, updateRecord } from './ledger.js';
import { todayIso } from './money.js';
import { cleanName, findSimilar } from './names.js';

const isActive = (table, row) => (table === 'objects' ? row.status !== 'done' : row.archived !== true);

// The row for a typed name: an ACTIVE row of the scope with the same norm or alias is
// used as it is; otherwise addEntry adds it (or brings an archived one back).
async function takeOrAdd(table, fields) {
  const scope = table === 'purposes' ? { category_id: fields.category_id } : {};
  const { same } = findSimilar(await scopeRows(table, scope), fields.name, { party: table === 'parties' });
  if (same && isActive(table, same)) return same;
  return (await addEntry(table, fields)).row;
}

// A new person of «Выдать»: an active person of that name is used; a money wallet or
// «Шеф» of that name is not a person to give money to.
async function takeOrAddPerson(name) {
  const { same } = findSimilar(await scopeRows('wallets'), name);
  if (same && same.archived !== true) {
    if (same.kind === 'person' && !same.boss) return same;
    throw new LedgerError('Такое имя уже есть у кошелька', { code: 'name-taken', field: 'person', details: { row: same } });
  }
  return (await addWallet({ name, kind: 'person' })).row;
}

const named = (entry) => Boolean(cleanName(entry?.name));

// draft: RecordDraft (stage-3 plan 4.0) with optional new_names { party?: { name },
// purpose?: { name, category_id }, tags?: [{ name }], person?: { name } }. Pending names
// first, their ids go into the draft, then saveRecord (new) or updateRecord (draft.id).
// After the commit: recordsChanged([record.id]).
// → { record, before /* edit only */, created: { party, purpose, tags, person }, warnings }
export async function saveDraft(draft, { today = todayIso(), balanceAt = null } = {}) {
  let result;
  try {
    result = await db.transaction('rw', RECORD_TABLES, async () => {
      const { new_names: names = {}, ...next } = draft ?? {};
      next.tag_ids = [...(Array.isArray(next.tag_ids) ? next.tag_ids : [])];
      const created = { party: null, purpose: null, tags: [], person: null };
      if (named(names?.party)) {
        created.party = await takeOrAdd('parties', { name: names.party.name });
        next.party_id = created.party.id;
      }
      if (named(names?.purpose)) {
        created.purpose = await takeOrAdd('purposes', { name: names.purpose.name, category_id: names.purpose.category_id });
        next.purpose_id = created.purpose.id;
      }
      for (const tag of names?.tags ?? []) {
        if (!named(tag)) continue;
        const row = await takeOrAdd('tags', { name: tag.name });
        created.tags.push(row);
        if (!next.tag_ids.includes(row.id)) next.tag_ids.push(row.id);
      }
      if (named(names?.person)) {
        created.person = await takeOrAddPerson(names.person.name);
        next.to_wallet_id = created.person.id;
      }
      const options = { today, balanceAt };
      const saved = next.id ? await updateRecord(next.id, next, options) : await saveRecord(next, options);
      return { record: saved.record, before: saved.before ?? null, created, warnings: saved.warnings ?? [] };
    });
  } catch (error) {
    throw toLedgerError(error);
  }
  if (!Dexie.currentTransaction && (result.before || !draft?.id)) recordsChanged([result.record.id]);
  return result;
}
