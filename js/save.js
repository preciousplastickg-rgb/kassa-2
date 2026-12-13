// The form's one entry point (stage-3 plan 4.3): save.js writes the record. Names typed
// in the form (кто, «за что», метки, a person of «Выдать», wallets, objects, cars,
// categories) are written by dict.js at «Добавить», before «Сохранить» (SPEC §6.2
// «Добавить сразу», stage 4), so the form sends only real ids. `new_names` is the older
// path, kept for its callers (tests, seeding, an old draft): those names are created
// together with the record in ONE transaction by the same rules (dict.addFromForm) — a
// name equal to an existing name or alias takes that row, an archived one comes back
// (example J), a failed save leaves nothing behind.
import { Dexie, db } from './db.js';
import { recordsChanged } from './changes.js';
import { addFromForm } from './dict.js';
import { RECORD_TABLES, saveRecord, toLedgerError, updateRecord } from './ledger.js';
import { todayIso } from './money.js';
import { cleanName } from './names.js';

// The row for a typed name (dict.addFromForm: taken, back from the archive or new).
async function takeOrAdd(table, fields) {
  return (await addFromForm(table, fields)).row;
}

// A person of «Выдать»: an active person of that name is used; a money wallet or «Шеф»
// of that name is not a person to give money to (dict.addFromForm, take 'person').
async function takeOrAddPerson(name) {
  return (await addFromForm('wallets', { name, kind: 'person', take: 'person' })).row;
}

const named = (entry) => Boolean(cleanName(entry?.name));

// draft: RecordDraft (stage-3 plan 4.0) with optional new_names { party?: { name },
// purpose?: { name, category_id }, tags?: [{ name }], person?: { name } } and, for a
// borrow that opens a loan, new_loan (ledger.js saveRecord). Pending names first, their
// ids go into the draft, then saveRecord (new) or updateRecord (draft.id). opts.balanceAt
// and opts.debtAt feed the minus / advance / overpay warnings (ledger.js checkRecord).
// After the commit: recordsChanged([record.id, ...ids of the records a car's receipt
// re-priced]) — record ids only, never a loan id. repriced / cars (stage 6): what the
// write did to the other records and the card of a car (ledger.js syncCar); the form's
// «Отменить» passes them back as `revert` (deleteRecord / undoUpdate).
// → { record, before /* edit only */, created: { party, purpose, tags, person }, loan /* new loan or null */, warnings,
//     repriced: [{ before, after }], cars: [{ before, after }] }
export async function saveDraft(draft, { today = todayIso(), balanceAt = null, debtAt = null } = {}) {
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
      const options = { today, balanceAt, debtAt };
      const saved = next.id ? await updateRecord(next.id, next, options) : await saveRecord(next, options);
      return {
        record: saved.record,
        before: saved.before ?? null,
        created,
        loan: saved.loan ?? null,
        warnings: saved.warnings ?? [],
        repriced: saved.repriced ?? [],
        cars: saved.cars ?? [],
      };
    });
  } catch (error) {
    throw toLedgerError(error);
  }
  if (!Dexie.currentTransaction && (result.before || !draft?.id)) {
    recordsChanged([result.record.id, ...result.repriced.map(({ after }) => after.id)]);
  }
  return result;
}
