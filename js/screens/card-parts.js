// Parts of the stage-5 cards (party, wallet, person, loan; stage-5 plan §5.4) and of «Займы»
// and «Сверить остаток»: a number row that opens its records, an action row, a card. The
// pattern of object.js (`numberRow`, `card`): every number is a link (playbook principle
// 9), a long amount gets a smaller font instead of a cut, several currencies wrap between
// amounts, never inside one.
import { formatMoney } from '../money.js';
import { el } from '../ui/dom.js';

const LONG_AMOUNT = 16;

// «200 000 сом · $100»: each amount whole on its line, the dots between them may wrap.
// parts: [{ currency, amount }] (or strings).
export function amountsNode(parts, { signed = false } = {}) {
  const texts = parts.map((part) => (typeof part === 'string' ? part : formatMoney(part.amount, part.currency, { signed })));
  const long = texts.join(' · ').length > LONG_AMOUNT;
  const node = el('span', { class: `debt-amounts${long ? ' debt-long' : ''}` });
  texts.forEach((text, index) => {
    if (index > 0) node.append(' · ');
    node.append(el('span', { class: 'debt-amount' }, text));
  });
  return node;
}

// A fact: label on the left, value on the right; with href it is a link with a chevron.
// value: a string or a node; sub: a small line under the label.
export function factRow({
  label, value, href = null, testid = null, currency = null, id = null, sub = null, danger = false, onClick = null,
}) {
  const children = [
    el('span', { class: 'row-main debt-fact-main' },
      el('span', { class: 'row-title debt-fact-label' }, label),
      sub && el('span', { class: 'row-sub debt-fact-sub' }, sub)),
    el('span', { class: `debt-fact-value${danger ? ' debt-danger' : ''}`, 'data-testid': testid ? `${testid}-value` : null },
      typeof value === 'string' ? el('span', { class: `debt-amount${value.length > LONG_AMOUNT ? ' debt-long' : ''}` }, value) : value),
  ];
  const attrs = { 'data-testid': testid, 'data-currency': currency, 'data-id': id };
  if (href) return el('li', {}, el('a', { class: 'row row-button chevron debt-fact', href, ...attrs }, ...children));
  if (onClick) return el('li', {}, el('button', { class: 'row row-button chevron debt-fact', type: 'button', onClick, ...attrs }, ...children));
  return el('li', {}, el('div', { class: 'row debt-fact', ...attrs }, ...children));
}

// An action under its number («Оплатить», «Вернуть остаток»): a link to the form or a button.
export function actionRow({
  label, href = null, onClick = null, testid = null, currency = null, id = null, danger = false,
}) {
  const attrs = {
    class: `list-action debt-action${danger ? ' danger' : ''}`, 'data-testid': testid, 'data-currency': currency, 'data-id': id,
  };
  if (href) return el('li', {}, el('a', { ...attrs, href }, label));
  return el('li', {}, el('button', { ...attrs, type: 'button', onClick }, label));
}

export function cardSection(title, rows, { testid = null, cls = '' } = {}) {
  const items = rows.filter(Boolean);
  if (!items.length) return null;
  return el('section', { class: `card debt-card${cls ? ` ${cls}` : ''}`, 'data-testid': testid },
    title && el('div', { class: 'card-head' }, el('h2', {}, title)),
    el('ul', { class: 'rows' }, items));
}

// A quiet line («Записей нет»).
export function quietNote(text, testid = null) {
  return el('p', { class: 'stub-note debt-note', 'data-testid': testid }, text);
}
