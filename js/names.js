// Names of directory rows (SPEC §8.1): the comparison form, «похоже на» and limits.
// Pure: imports nothing, so db.js, dict.js and screens can all use it without an
// import cycle (db → dict → ledger → db).

export const LIMITS = { name: 80, tag: 30, short: 20, note: 500, phone: 30 };

// Units of «за что» (SPEC §4.1): none, cubic metres, tonnes, pieces.
export const UNITS = [null, 'м³', 'т', 'шт'];

const LEGAL_FORMS = /^(осоо|ооо|ип|оао|зао)\s+/;

// Comparison form of a typed name: case, ё/е, quotes, dashes and punctuation do not
// matter, spaces collapse (SPEC §8.1). Quotes include ‘ ’ that iOS Smart Punctuation
// types for ', dashes include every Unicode hyphen and the minus sign.
export function normalizeName(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'„“”‘’‚‹›`´.,;:!?()[\]{}\-‐‑‒–—−_/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Parties also ignore the legal form: «ОсОО "Пример Бетон"» is «пример бетон».
export function normalizeParty(text) {
  return normalizeName(text).replace(LEGAL_FORMS, '').trim();
}

// Names carry examples in brackets; chips show the short form.
export function shortName(name) {
  return String(name ?? '').replace(/\s*\(.*\)$/, '');
}

// The name as it is stored: trimmed, inner runs of whitespace (no-break spaces and
// line breaks too) become one space. Case and punctuation stay as typed.
export function cleanName(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

// The norm a table keeps for a name: parties drop the legal form.
export function normFor(table, name) {
  return table === 'parties' ? normalizeParty(name) : normalizeName(name);
}

const PREFIX_LETTERS = 5;
const SIMILAR_LENGTH_GAP = 3;
const SIMILAR_MAX = 3;

function normsOf(row, norm) {
  const own = row.norm ?? norm(row.name);
  return [own, ...(row.aliases ?? []).map((alias) => norm(alias))].filter(Boolean);
}

function looksSimilar(a, b) {
  if (!a || !b || a === b) return false;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  return a.length >= PREFIX_LETTERS && b.length >= PREFIX_LETTERS
    && a.slice(0, PREFIX_LETTERS) === b.slice(0, PREFIX_LETTERS)
    && Math.abs(a.length - b.length) <= SIMILAR_LENGTH_GAP;
}

const isArchived = (row) => row.archived === true || row.status === 'done';

// SPEC §8.1 «похоже на». rows: candidates of the same scope, archived included.
// same: a row whose norm or one of whose aliases equals the norm of name (active rows
// win over archived ones); similar: up to 3 other rows (active first) where one norm
// starts with the other, or the first 5 letters are equal and the norm lengths differ
// by ≤ 3. Example J: «Бетонн» → similar «Бетон»; «Бетон » → same «Бетон».
export function findSimilar(rows, name, { party = false } = {}) {
  const norm = party ? normalizeParty : normalizeName;
  const target = norm(name);
  if (!target) return { same: null, similar: [] };
  const ordered = [...rows].sort((a, b) => Number(isArchived(a)) - Number(isArchived(b)));
  const same = ordered.find((row) => normsOf(row, norm).includes(target)) ?? null;
  const similar = ordered
    .filter((row) => row !== same && normsOf(row, norm).some((value) => looksSimilar(value, target)))
    .slice(0, SIMILAR_MAX);
  return { same, similar };
}
