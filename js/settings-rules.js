// What each setting may hold (SPEC §4.1). Pure: ledger.js checks a change with it and
// backup.js checks the settings row of a file, so a hand-edited is_demo: "false" is
// refused instead of being read one way by the summary and the other way by Ещё.

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// A real calendar day written as YYYY-MM-DD.
export function isIsoDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const moment = new Date(Date.UTC(year, month - 1, day));
  return moment.getUTCFullYear() === year && moment.getUTCMonth() === month - 1 && moment.getUTCDate() === day;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIsoMoment = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

export const SETTING_RULES = {
  company: (value) => typeof value === 'string',
  plus_side: (value) => value === 'right' || value === 'left',
  theme: (value) => value === 'auto' || value === 'light' || value === 'dark',
  home_blocks: (value) => Array.isArray(value) && value.every((block) => isPlainObject(block) && typeof block.key === 'string'),
  last_backup_at: (value) => value === null || isIsoMoment(value),
  checked: (value) => isPlainObject(value),
  started: (value) => typeof value === 'boolean',
  is_demo: (value) => typeof value === 'boolean',
  legacy_import: (value) => value === null || isPlainObject(value),
  start_date: (value) => value === null || isIsoDate(value),
};

// The first setting of a row whose value breaks its rule, or null. Fields without a
// rule (id, created_at, updated_at) are not checked here.
export function badSetting(row) {
  return Object.keys(SETTING_RULES).find((key) => key in row && !SETTING_RULES[key](row[key])) ?? null;
}
