// Dictionaries: «за что», parties, tags, objects (SPEC §8). Stage 1 holds only the
// comparison form of a name; renaming, archive and merge arrive in stages 2–3 and
// always go through ledger.js.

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
