// Directories and rates as one object (stage-3 plan 4.0). Pure; every screen and ledger.js
// build Refs here, so the shape is the same everywhere.
const byId = (rows) => new Map(rows.map((row) => [row.id, row]));

export function makeRefs({
  wallets = [], categories = [], purposes = [], parties = [], objects = [], tags = [], loans = [], rates = [], templates = [],
} = {}) {
  const categoryByCode = { in: new Map(), out: new Map() };
  for (const row of categories) if (row.code) categoryByCode[row.kind]?.set(row.code, row);
  const purposeByCode = new Map();
  for (const row of purposes) if (row.code) purposeByCode.set(row.code, row);
  // Stage 5 (plan §2): `loans` lists the live loans only (a soft-deleted one has deleted_at);
  // loanById keeps every loan — a deleted record may point at a deleted loan.
  // Stage 6 (plan §4.4): `templates` lists the live templates (no deleted_at); templateById keeps
  // every one — a paid record keeps the template_id of a deleted template.
  return {
    wallets, categories, purposes, parties, objects, tags, loans: loans.filter((row) => !row.deleted_at), rates,
    templates: templates.filter((row) => !row.deleted_at),
    walletById: byId(wallets),
    categoryById: byId(categories),
    purposeById: byId(purposes),
    partyById: byId(parties),
    objectById: byId(objects),
    tagById: byId(tags),
    loanById: byId(loans),
    templateById: byId(templates),
    categoryByCode,
    purposeByCode,
    boss: wallets.find((row) => row.boss) ?? null,
  };
}
