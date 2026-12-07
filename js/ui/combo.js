import { normalizeName } from '../names.js';

// Suggestions for a typed text: start of the name first, then the start of any
// word. From three letters on, a match inside a word counts too. An item's other
// spellings (`aliases`, SPEC §8.3: a merged name) are searched like its label, so
// «бетон м-300» finds «Бетон» after a merge; the best of them ranks the item.
function rankText(text, needle) {
  if (text.startsWith(needle)) return 0;
  if (text.split(/[^a-zа-я0-9]+/).some((word) => word.startsWith(needle))) return 1;
  return needle.length >= 3 && text.includes(needle) ? 2 : null;
}

export function matchItems(items, query) {
  const needle = normalizeName(query);
  if (!needle) return [];
  const score = (item) => {
    let best = rankText(normalizeName(`${item.label} ${item.sub ?? ''}`), needle);
    for (const alias of item.aliases ?? []) {
      const rank = rankText(normalizeName(alias), needle);
      if (rank !== null && (best === null || rank < best)) best = rank;
    }
    return best;
  };
  return items
    .map((item) => ({ item, rank: score(item) }))
    .filter(({ rank }) => rank !== null)
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

// The item a typed name IS (SPEC §8.1): its label or one of its aliases has the same
// comparison form. normalize: normalizeName, or normalizeParty for «кто» (the legal
// form does not count: «ОсОО "Пример Бетон"» is «Пример-Бетон»). → item or null
export function sameItem(items, query, normalize = normalizeName) {
  const norm = normalize(query);
  if (!norm) return null;
  return items.find((item) => [item.label, ...(item.aliases ?? [])].some((text) => normalize(text) === norm)) ?? null;
}
