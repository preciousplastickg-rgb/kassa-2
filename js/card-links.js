// Where a tap on a wallet, a person, a party or a loan leads (stage-5 plan §5.1, decision
// D1): their cards, with the bottom tab of the stack passed on. A person (not «Шеф») →
// /person; a money wallet and «Шеф» (kind person, boss) → /wallet; a car → /car (stage-6
// plan §4.5); a template → /template. And the date and «за что» words the home rows,
// the cards and the form share (§5.3). Pure: no DOM, no database.
import { toParams } from './journal-query.js';
import { formatDate } from './money.js';

// The bottom tabs; `tab` keeps this one meaning on every card (plan §5.1).
export const TABS = new Set(['home', 'journal', 'objects', 'reports', 'more']);

// The tab of an address checked against the five; anything else → fallback.
export function tabOf(params, fallback = 'home') {
  const tab = params?.get?.('tab');
  return TABS.has(tab) ? tab : fallback;
}

// Where «‹» of a card leads when nothing is under it.
export function rootOf(tab) {
  return !tab || tab === 'home' ? '#/' : `#/${tab}`;
}

const query = (pairs) => {
  const params = new URLSearchParams();
  for (const [key, value] of pairs) if (value !== null && value !== undefined && value !== '') params.set(key, value);
  return params.toString();
};

// /records?… of a FilterSpec over all time (the list a card number is made of).
export function recordsHref(filter, tab = null) {
  const params = toParams({ period: 'all', filter, tab: TABS.has(tab) ? tab : null });
  return `#/records?${params.toString()}`;
}

// The card of a wallet row (a car → the car card). wallet: the row of refs.walletById.
export function walletHref(wallet, tab = 'home') {
  const t = TABS.has(tab) ? tab : 'home';
  if (!wallet?.id) return rootOf(t);
  if (wallet.kind === 'car') return carHref(wallet.id, t);
  const route = wallet.kind === 'person' && !wallet.boss ? '/person' : '/wallet';
  return `#${route}?${query([['id', wallet.id], ['tab', t]])}`;
}

export function partyHref(id, tab = 'home') {
  return `#/party?${query([['id', id], ['tab', TABS.has(tab) ? tab : 'home']])}`;
}

export function loanHref(id, tab = 'more') {
  return `#/loan?${query([['id', id], ['tab', TABS.has(tab) ? tab : 'more']])}`;
}

// The car card (stage-6 plan §4.5, §5.4): id = the car wallet's id.
export function carHref(id, tab = 'home') {
  return `#/car?${query([['id', id], ['tab', TABS.has(tab) ? tab : 'home']])}`;
}

// The template card («Регулярные», stage-6 plan §4.5, §5.5).
export function templateHref(id, tab = 'more') {
  return `#/template?${query([['id', id], ['tab', TABS.has(tab) ? tab : 'more']])}`;
}

export function reconcileHref(walletId, tab = 'home') {
  return `#/reconcile?${query([['wallet', walletId], ['tab', TABS.has(tab) ? tab : 'home']])}`;
}

// The form opened for something (plan §5.2): `/new?draft=pay&party=…&currency=…` and the
// like. pairs: [[key, value], …]; empty values left out.
export function newHref(pairs) {
  const text = query(pairs);
  return `#/new${text ? `?${text}` : ''}`;
}

// The path navigate() takes from one of the hrefs above.
export const pathOf = (href) => href.replace(/^#/, '');

// «Карточка ›» of a directory entry sheet (dir-list.js): wallets, cars (the car card, stage
// 6), people («Шеф» → the wallet card) and parties, with tab=more. Other rows → null.
export function entryCardPath(table, row) {
  if (!row?.id) return null;
  if (table === 'wallets') return pathOf(walletHref(row, 'more'));
  if (table === 'parties') return pathOf(partyHref(row.id, 'more'));
  return null;
}

// Dates in rows, the form's open items and the cards: «05.11» this year, «05.11.2023»
// another (the paper archive must not read as this year).
export function shortDate(date, today) {
  if (!date) return '';
  const full = formatDate(date);
  return String(today ?? '').slice(0, 4) === date.slice(0, 4) ? full.slice(0, 5) : full;
}

// What a debt is for: its «за что», else its category, else «Долг» (imported credits
// without «за что»). credit: the credit record (or an open item with purpose_id).
export function debtTitle(credit, refs) {
  const purpose = credit?.purpose_id ? refs?.purposeById?.get(credit.purpose_id)?.name : null;
  if (purpose) return purpose;
  const category = credit?.category_id ? refs?.categoryById?.get(credit.category_id) : null;
  return category?.name || 'Долг';
}

// «Бетон от 05.11» of an open item: the item and (when known) its credit record.
export function openItemTitle(item, credit, refs, today) {
  return `${debtTitle(credit ?? item, refs)} от ${shortDate(item.date, today)}`;
}
