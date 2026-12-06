// First launch (SPEC §6.5): the default directories, the chosen wallets and people,
// extra objects, typed rates and the «Начальный остаток» records, written in ONE
// transaction with an audit row each. It never clears anything: over existing data
// it refuses, so a silent wipe cannot happen.
import { db, defaultDirectories, defaultSettings, getSettings, insertRow, nowIso } from './db.js';
import { LedgerError, addOpenings, checkDate, setRate } from './ledger.js';
import { CURRENCIES, todayIso } from './money.js';
import { LIMITS, cleanName, normFor } from './names.js';

const CURRENCY_CODES = new Set(CURRENCIES.map((currency) => currency.code));

function draftName(table, text) {
  const name = cleanName(text);
  const norm = normFor(table, name);
  if (!name || !norm) throw new LedgerError('Введите название', { code: 'name-empty', field: 'name' });
  if (name.length > LIMITS.name) throw new LedgerError(`Не длиннее ${LIMITS.name} знаков`, { code: 'name-long', field: 'name' });
  return { name, norm };
}

function taken(name) {
  return new LedgerError(`Такое имя уже есть: «${name}»`, { code: 'name-taken', field: 'name', details: { name } });
}

// wallets: [{ name, kind: 'money'|'person', boss, currency, openings: OpeningDraft[] }] in the
// order of the draft; objects: [name]. → { settings, wallets, records }
export async function startApp({ startDate, wallets = [], objects = [], company = '', today = todayIso() } = {}) {
  checkDate(startDate, today, 'start_date');
  return db.transaction('rw', db.tables, async () => {
    const settings = await getSettings();
    const counts = await Promise.all(db.tables.map((table) => table.count()));
    if (settings?.started === true || counts.some((count) => count > 0)) {
      throw new LedgerError('Приложение уже начато', { code: 'already-started' });
    }

    // Names first: a duplicate must not leave half of the directories behind (the
    // transaction would roll back anyway, this only gives the clearer message).
    const walletNorms = new Set();
    const walletRows = wallets.map((wallet) => {
      const { name, norm } = draftName('wallets', wallet.name);
      if (walletNorms.has(norm)) throw taken(name);
      walletNorms.add(norm);
      if (wallet.kind !== 'money' && wallet.kind !== 'person') {
        throw new LedgerError('Кошелёк — «деньги» или человек', { code: 'invalid', field: 'kind' });
      }
      const currency = wallet.currency ?? 'KGS';
      if (!CURRENCY_CODES.has(currency)) throw new LedgerError('Неизвестная валюта', { code: 'bad-currency', field: 'currency' });
      return { draft: wallet, name, norm, kind: wallet.kind, boss: wallet.kind === 'person' && Boolean(wallet.boss), currency };
    });
    if (walletRows.filter((row) => row.boss).length > 1) throw new LedgerError('«Шеф» уже есть', { code: 'boss-exists' });

    const dirs = defaultDirectories({ at: nowIso() });
    const objectNorms = new Set(dirs.objects.map((row) => row.norm));
    const objectRows = objects.map((text) => {
      const { name, norm } = draftName('objects', text);
      if (objectNorms.has(norm)) throw taken(name);
      objectNorms.add(norm);
      return { name, norm };
    });

    for (const table of ['categories', 'purposes', 'parties', 'objects', 'tags']) {
      for (const row of dirs[table]) await insertRow(table, row);
    }

    // Positions per kind 1..n in the draft's order; the boss is first among people.
    const money = walletRows.filter((row) => row.kind === 'money');
    const people = [...walletRows.filter((row) => row.boss), ...walletRows.filter((row) => row.kind === 'person' && !row.boss)];
    const written = new Map();
    for (const group of [money, people]) {
      for (const [index, row] of group.entries()) {
        written.set(row, await insertRow('wallets', {
          name: row.name, norm: row.norm, kind: row.kind, boss: row.boss, currency: row.currency,
          position: index + 1, archived: false, note: '', car: null,
        }));
      }
    }

    for (const [index, row] of objectRows.entries()) {
      await insertRow('objects', { name: row.name, norm: row.norm, status: 'active', is_general: false, note: '', position: index + 1 });
    }

    // Every typed rate of the draft before any opening: a line of one wallet may show
    // the rate typed on another one.
    for (const row of walletRows) {
      for (const line of row.draft.openings ?? []) {
        if (line.rateTyped && line.currency !== 'KGS') await setRate({ currency: line.currency, date: line.date, rate: line.rate }, { today });
      }
    }

    const records = [];
    for (const row of walletRows) {
      const lines = (row.draft.openings ?? []).map((line) => ({ ...line, rateTyped: false }));
      if (lines.length) records.push(...await addOpenings(written.get(row).id, lines, { today }));
    }

    const saved = await insertRow('settings', defaultSettings({
      started: true, is_demo: false, company: cleanName(company).slice(0, LIMITS.name), start_date: startDate,
    }));
    return { settings: saved, wallets: walletRows.map((row) => written.get(row)), records };
  });
}
