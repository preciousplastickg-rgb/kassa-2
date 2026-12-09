// Fixed tables of the transfer from «Касса стройки» 1.7.x (SPEC §11, stage-4 plan §5.2):
// 1.7 articles → Kassa 2 categories (by code) and «за что», and the currency markers
// a dollar account carries in its name («Касса USD» → «Касса»). Pure data plus two
// small lookups; imports only names.js. The article mapping is not editable in stage 4:
// rows that need a look get the tag «Уточнить после импорта».
import { normalizeName } from './names.js';

// ArticleRule = { code /* Kassa 2 category code */, purpose?: name, purposeCode?: code,
//                 noPurpose?: true, clarify?: true }
// Without purpose / purposeCode / noPurpose «за что» is the 1.7 article name.

// Articles the 1.7 app finds by code (its db.js DEFAULT_CATEGORIES and barter.js).
export const ARTICLE_CODES = Object.freeze({
  bank_fee: { code: 'other', purposeCode: 'bank_fee' },
  fx_difference: { code: 'other', purposeCode: 'fx_difference' },
  cash_discrepancy: { code: 'adjustment', noPurpose: true },
  loan_repayment: { code: 'other', clarify: true },
  customer_payment: { code: 'other_income' },
  apartment_barter: { code: 'car_income', noPurpose: true },
  barter_income: { code: 'car_income', purpose: 'Доход при продаже' },
  barter_difference: { code: 'car_barter', purposeCode: 'barter_difference' },
});

// Expense articles by name (§8.1 norm). An article rule wins over its group's rule, so
// «Банковские комиссии» of the group «Постоянные» goes to «Прочее».
export const EXPENSE_ARTICLES = new Map([
  ['аренда офиса', { code: 'office' }],
  ['интернет и связь', { code: 'office' }],
  ['уборка', { code: 'office' }],
  ['коммунальные', { code: 'office' }],
  ['хозяйственные', { code: 'office', purpose: 'Хозтовары' }],
  ['банковские комиссии', { code: 'other', purposeCode: 'bank_fee' }],
  ['налоги и взносы', { code: 'other' }],
  ['курсовая разница', { code: 'other', purposeCode: 'fx_difference' }],
  ['прочее', { code: 'other' }],
  ['топливо', { code: 'other', clarify: true }],
]);

// Expense groups whose every article goes to one category.
export const EXPENSE_GROUPS = new Map([
  ['материалы', 'goods'],
  ['услуги подрядчиков', 'services'],
  ['прочие услуги', 'services'],
  ['персонал', 'salary'],
]);

// The income articles of 1.7.0. Any other income article (a user-made one) → «Прочий
// приход» with «Уточнить после импорта».
export const INCOME_ARTICLES = new Map([
  ['оплата заказчика', { code: 'other_income' }],
  ['оплата за квартиры', { code: 'other_income' }],
  ['прочие поступления', { code: 'other_income' }],
  ['средства от учредителя или директора', { code: 'other_income' }],
  ['возврат от поставщика', { code: 'supplier_refund', noPurpose: true }],
  ['оплата за квартиры бартером', { code: 'car_income', noPurpose: true }],
  ['доход по бартеру', { code: 'car_income', purpose: 'Доход при продаже' }],
]);

// 1.7 doc_type values that mean «no receipt» → tag «Без чека».
export const NO_RECEIPT_DOCS = new Set(['none', 'screenshot', 'transfer_screenshot']);

// Rule of one 1.7 article for a row of `type` ('expense' | 'income'). article: the 1.7
// categories row (or null), group: its parent row (or null).
export function articleRule(type, article, group) {
  const fallback = type === 'income' ? 'other_income' : 'other';
  if (!article) return { code: fallback, noPurpose: true, clarify: true };
  const byCode = article.code ? ARTICLE_CODES[article.code] : null;
  if (byCode) return byCode;
  const norm = normalizeName(article.name);
  if (type === 'income') {
    if (article.kind === 'income' && INCOME_ARTICLES.has(norm)) return INCOME_ARTICLES.get(norm);
    return { code: fallback, clarify: true };
  }
  if (article.kind === 'expense') {
    if (EXPENSE_ARTICLES.has(norm)) return EXPENSE_ARTICLES.get(norm);
    const groupCode = group ? EXPENSE_GROUPS.get(normalizeName(group.name)) : null;
    if (groupCode) return { code: groupCode };
  }
  return { code: fallback, clarify: true };
}

// Words that mark a dollar account: «USD», «$», «долл», «доллар», «долларов» …
const MARKER_WORD = /^(usd|долл[а-яё]*)$/;

// The §8.1 norm of an account name without its currency markers: «Касса USD», «Касса $»
// and «Касса (долл.)» all give 'касса'.
export function stripCurrencyMarkers(name) {
  return normalizeName(String(name ?? '').replace(/\$/g, ' '))
    .split(' ')
    .filter((word) => word && !MARKER_WORD.test(word))
    .join(' ');
}
