// Demo data of the preview (SPEC §13, stage 1): about three months up to today, six
// currencies, every record shape of SPEC §4.2, long names and large amounts. Names
// are fictional only (invariant 14). The dataset is built in memory and written with
// replaceAllData, the one exception to «records only through ledger.js» shared with
// restore and import (invariant 4).
//
// Deterministic for a given today: no Math.random, variety comes from indexes; only
// ids are random (invariant 11). Some records are entered days after their date, as
// the user does with the paper archive: `number` and `created_at` follow entry order,
// not dates (invariant 5).
//
// Stage 5 (stage-5 plan §7 «Seed»): every debt shape is on the demo — supplier debts
// with FIFO, advances (one still open), a refund, a dollar debt paid in soms, overdue
// and future «Отдать до», a credit without «за что», five loans with every kind of
// terms (two of one lender), «Шеф» both ways, a person who spent their own money and
// one with money on hand, a «Корректировка» of «Сверить остаток». Records follow the
// field rules of ledger.checkRecord (§3.1): pay / refund / repay without category,
// settle and settle_currency, interest_kgs by money.js. The seed bypasses ledger.js,
// so the stage-5 tests check every seeded record with checkRecord.
//
// Stage 6 (stage-6 plan §7.2): a car of every status — «Пример-Седан» handed to a
// contractor who still owes for it, «Пример-Универсал» held a few days, «Пример-Кроссовер»
// held longer than 60 days, «Пример-Хэтчбек» sold for soms below its valuation (with a
// «Возмещение разницы»), «Пример-Пикап» handed over and closed by money back — and a
// template in every «К оплате» state: paid, a month skipped, overdue (approximate),
// due within 7 days, and a «Выдать» skipped this month. Car records follow the ledger's
// rules (§3.1–§3.2): rate = the receipt rate, a move out of a car is priced by
// carMoveKgs, a receipt has car_id = the car and no «за что»; the card follows its receipt.
import { carMoveKgs } from './car-math.js';
import { defaultDirectories, defaultSettings, newId, replaceAllData } from './db.js';
import { normalizeName, normalizeParty } from './dict.js';
import { RATE_ONE, addDays, computeAmountKgs, formatMoney, interestKgs, monthOf, rateFromAmounts, todayIso } from './money.js';

const SPAN = 90; // days of history before today
const RATE_STEP = 14; // a typed rate every two weeks

// Typed rates ×10 000 from the first day, one every RATE_STEP days: they move.
const TYPED_RATES = {
  USD: [875000, 876200, 874800, 877500, 878100, 876900, 879300],
  EUR: [951000, 953400, 949800, 955200, 957000, 954500, 958800],
  RUB: [11250, 11180, 11310, 11090, 11140, 11220, 11060],
  KZT: [1724, 1731, 1718, 1709, 1715, 1722, 1704],
  CNY: [125000, 125600, 124700, 126100, 126500, 125900, 126800],
};

// All six currencies have two decimals: whole units -> minor units.
const minor = (units) => units * 100;

const LONG_PARTY = 'Общество с ограниченной ответственностью «Пример-Стройматериалы и Комплектация»';
const LONG_PURPOSE = 'Сухие строительные смеси, штукатурка и шпаклёвка для внутренних работ';

const PARTIES = {
  beton: 'ОсОО Пример-Бетон',
  montage: 'ИП Пример-Монтаж',
  sand: 'Пример-Песок',
  metal: 'Пример-Металл',
  tech: 'Пример-Техника',
  electro: 'Пример-Электро',
  market: 'Пример-Маркет',
  truck: 'Пример-Грузовик',
  logistic: 'Пример-Логистик',
  block: 'Пример-Блок',
  tool: 'Пример-Инструмент',
  media: 'Пример-Медиа',
  taxi: 'Пример-Такси',
  landlord: 'Офис-Пример',
  telecom: 'Пример-Связь',
  brigade: 'Бригада Пробная',
  worker: 'Рабочий Тестов',
  master: 'Мастер Пробный',
  customer: 'Заказчик Примеров',
  buyer: 'Покупатель Примеров',
  buyer2: 'Покупатель Пробный',
  friend: 'Пример-Друг',
  finance: 'ОсОО Пример-Финанс',
  lender: 'Пример-Кредит',
  investor: 'Пример-Инвест',
  long: LONG_PARTY,
};

// Everyday expenses spread over the period. Amounts in soms, varied by index.
const ROUTINE = [
  { cat: 'goods', purpose: 'Бетон', party: 'beton', object: 'north', wallet: 'mbank', base: 180000, qty: 12000, note: 'М300' },
  { cat: 'services', purpose: 'Спецтехника', party: 'tech', object: 'north', wallet: 'cash', base: 35000 },
  { cat: 'office', purpose: 'Вода', wallet: 'cash', base: 1200 },
  { cat: 'salary', purpose: 'Подённая оплата', party: 'worker', object: 'south', wallet: 'cash', base: 15000 },
  { cat: 'goods', purpose: 'Арматура и металл', party: 'metal', object: 'south', wallet: 'mbank', base: 240000, qty: 2500 },
  { cat: 'personal', wallet: 'cash', base: 5000 },
  { cat: 'hospitality', purpose: 'Встречи и обеды', wallet: 'cash', base: 8500 },
  { cat: 'car_own', purpose: 'ГСМ', wallet: 'cash', base: 4000 },
  { cat: 'ads', purpose: 'Таргет', party: 'media', wallet: 'optima', base: 12000 },
  { cat: 'goods', purpose: LONG_PURPOSE, party: 'long', object: 'south', wallet: 'optima', base: 64000 },
  { cat: 'services', purpose: 'Доставка', party: 'truck', object: 'south', wallet: 'cash', base: 3500 },
  { cat: 'other', purpose: 'Налоги и взносы', wallet: 'optima', base: 45000 },
  { cat: 'goods', purpose: 'Кирпич и блоки', party: 'block', object: 'north', wallet: 'mbank', base: 96000, qty: 3200000 },
  { cat: 'salary', purpose: 'Зарплата', party: 'master', wallet: 'mbank', base: 85000 },
  { cat: 'office', purpose: 'Канцтовары', wallet: 'cash', base: 2300 },
  { cat: 'goods', purpose: 'Песок и щебень', party: 'sand', object: 'south', wallet: 'cash', base: 28000, qty: 15000 },
  { cat: 'services', purpose: 'Такси', party: 'taxi', object: 'general', wallet: 'cash', base: 600 },
  { cat: 'hospitality', purpose: 'Подарки', object: 'north', wallet: 'cash', base: 6000 },
];
const ROUTINE_COUNT = 42;
const STAGE_TAGS = ['Фундамент', 'Каркас', 'Кровля', 'Отделка', 'Сети'];

function nextMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`;
}

// Due day of a monthly template: 29–31 in a shorter month is its last day (SPEC §7.7).
function dueDate(month, day) {
  const last = Number(addDays(`${nextMonth(month)}-01`, -1).slice(8));
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

// 09:00 in Bishkek on `date`, plus minutes.
function morning(date, minutes = 0) {
  return new Date(Date.parse(`${date}T03:00:00.000Z`) + minutes * 60000).toISOString();
}

// The whole demo database as { table: rows } for replaceAllData.
export function buildDemo({ today = todayIso() } = {}) {
  const day = (offset) => addDays(today, offset - SPAN);
  const start = day(0);
  const dirAt = `${start}T02:00:00.000Z`;
  const stamp = (row, at = dirAt) => ({ id: newId(), ...row, created_at: at, updated_at: at });

  const dirs = defaultDirectories({ at: dirAt });

  // Directories -------------------------------------------------------------------
  const cat = { in: {}, out: {} };
  for (const row of dirs.categories) cat[row.kind][row.code] = row;
  const purpose = (category, name) => {
    const row = dirs.purposes.find((item) => item.category_id === category.id && item.name === name);
    if (!row) throw new Error(`seed: no purpose ${name}`);
    return row;
  };
  dirs.purposes.push(stamp({
    category_id: cat.out.goods.id, name: LONG_PURPOSE, norm: normalizeName(LONG_PURPOSE), aliases: [], unit: null, code: null, archived: false,
  }));

  const party = { accounting: dirs.parties[0] };
  for (const [key, name] of Object.entries(PARTIES)) {
    const aliases = key === 'beton' ? [normalizeParty('Пример Бетон Завод')] : [];
    party[key] = stamp({ name, norm: normalizeParty(name), aliases, phone: '', note: '', archived: false });
    dirs.parties.push(party[key]);
  }

  const object = { general: dirs.objects[0] };
  [['north', 'Север', 'active'], ['south', 'Юг', 'active'], ['east', 'Восток', 'done']].forEach(([key, name, status], index) => {
    object[key] = stamp({ name, norm: normalizeName(name), status, is_general: false, note: '', position: index + 1 });
    dirs.objects.push(object[key]);
  });

  const tag = Object.fromEntries(dirs.tags.map((row) => [row.name, row]));

  const [cash, mbank, optima, boss] = dirs.wallets;
  const wallet = { cash, mbank, optima, boss };
  wallet.foreman = stamp({
    name: 'Прораб Тестов', norm: normalizeName('Прораб Тестов'), kind: 'person', boss: false, currency: 'KGS',
    position: dirs.wallets.length + 1, archived: false, note: '', car: null,
  });
  dirs.wallets.push(wallet.foreman);

  // Rates book: typed rates now, exchange rates once the moves are known.
  const rates = [];
  const addRate = (currency, date, rate, source, at) => {
    if (rates.some((row) => row.currency === currency && row.date === date)) throw new Error(`seed: two ${currency} rates on ${date}`);
    const row = stamp({ currency, date, rate, source }, at);
    rates.push(row);
    return row;
  };
  for (const [currency, list] of Object.entries(TYPED_RATES)) {
    list.forEach((rate, index) => {
      const date = day(index * RATE_STEP);
      addRate(currency, date, rate, 'typed', `${date}T02:30:00.000Z`);
    });
  }
  // Rate on a date: the latest date ≤ d, then the latest created_at (SPEC §4.1).
  const rateOn = (currency, date) => {
    if (currency === 'KGS') return RATE_ONE;
    let best = null;
    for (const row of rates) {
      if (row.currency !== currency || row.date > date) continue;
      if (!best || row.date > best.date || (row.date === best.date && row.created_at > best.created_at)) best = row;
    }
    if (!best) throw new Error(`seed: no ${currency} rate on ${date}`);
    return best.rate;
  };

  // Cars: barter wallets with a card; their records go at the receipt rate (SPEC §4.3).
  const addCar = (key, offset, { title, plate, buyer, objectKey, apartment, location, price }) => {
    const receivedDate = day(offset);
    wallet[key] = stamp({
      name: title.split(',')[0], norm: normalizeName(title.split(',')[0]), kind: 'car', boss: false, currency: 'USD',
      position: dirs.wallets.length + 1, archived: false, note: '',
      car: {
        title, plate_vin: plate, buyer_id: party[buyer].id, object_id: object[objectKey].id, apartment, location,
        receipt_rate: null, received_date: receivedDate, legacy: false, // set once exchange rates are in
      },
    }, morning(receivedDate));
    dirs.wallets.push(wallet[key]);
    return { receivedDate, price };
  };
  const sedan = addCar('sedan', 30, {
    title: 'Пример-Седан, 2019', plate: '01KG 123 TST', buyer: 'buyer', objectKey: 'north', apartment: '12', location: 'Стоянка у офиса', price: 10000,
  });
  const wagon = addCar('wagon', 78, {
    title: 'Пример-Универсал, 2017', plate: '01KG 456 TST', buyer: 'buyer2', objectKey: 'south', apartment: '45', location: 'У покупателя', price: 8000,
  });
  // A second person (stage 5), after the cars so their positions stay.
  wallet.supplier = stamp({
    name: 'Снабженец Пробный', norm: normalizeName('Снабженец Пробный'), kind: 'person', boss: false, currency: 'KGS',
    position: dirs.wallets.length + 1, archived: false, note: '', car: null,
  });
  dirs.wallets.push(wallet.supplier);
  // Stage 6: three more cars, after the second person so every earlier position stays.
  const crossover = addCar('crossover', 5, {
    title: 'Пример-Кроссовер, 2018', plate: '01KG 789 TST', buyer: 'buyer', objectKey: 'north', apartment: '3', location: 'У шефа', price: 12000,
  });
  const hatchback = addCar('hatchback', 20, {
    title: 'Пример-Хэтчбек, 2016', plate: '01KG 246 TST', buyer: 'buyer2', objectKey: 'south', apartment: '27', location: '', price: 8000,
  });
  const pickup = addCar('pickup', 25, {
    title: 'Пример-Пикап, 2015', plate: '01KG 135 TST', buyer: 'customer', objectKey: 'north', apartment: '31', location: '', price: 6000,
  });

  // Loans: each with its own terms (SPEC §7.5).
  const loan = {};
  const addLoan = (key, partyKey, offset, terms) => {
    loan[key] = stamp({
      party_id: party[partyKey].id, currency: 'KGS', interest: 'none', rate_bp: null, accrual: null, fixed_amount: null,
      start_date: day(offset), due_date: null, note: '', ...terms,
    }, morning(day(offset)));
  };
  addLoan('friend', 'friend', 8, { currency: 'USD' });
  addLoan('finance', 'finance', 12, { interest: 'month', rate_bp: 300, accrual: 'days', due_date: day(12 + 180) });
  addLoan('lender', 'lender', 3, { interest: 'month', rate_bp: 200, accrual: 'months', note: 'Ставка за каждый месяц займа' });
  addLoan('investor', 'investor', 18, { interest: 'fixed', fixed_amount: minor(600000), due_date: day(18 + 120) });
  // A second open loan of the same lender and currency: the form offers a choice.
  addLoan('finance2', 'finance', 74, { interest: 'month', rate_bp: 250, accrual: 'days' });

  // Record specs ------------------------------------------------------------------
  const specs = [];
  const add = (date, fields, entered = date) => specs.push({ date, entered, currency: 'KGS', ...fields });
  const onDay = (offset, fields, enteredOffset = offset) => add(day(offset), fields, day(enteredOffset));

  const out = (offset, fields, entered) => onDay(offset, { kind: 'out', ...fields }, entered);
  const income = (offset, fields, entered) => onDay(offset, { kind: 'in', ...fields }, entered);
  const credit = (offset, fields, entered) => onDay(offset, { kind: 'out', debt: 'credit', wallet: null, ...fields }, entered);
  // Paid in the debt's currency settle = amount; from another currency settle is
  // the part of the debt it covers (SPEC §4.2, §7.2).
  const pay = (offset, from, partyKey, currency, amount, settle = amount, settleCurrency = currency, debt = 'pay') => onDay(offset, {
    kind: debt === 'refund' ? 'in' : 'out', debt, wallet: from, party: party[partyKey], currency, amount, settle, settle_currency: settleCurrency,
  });
  const borrow = (offset, loanKey, to, amount) => onDay(offset, {
    kind: 'in', debt: 'borrow', wallet: to, currency: loan[loanKey].currency, amount, category: cat.in.loan,
    party: dirs.parties.find((row) => row.id === loan[loanKey].party_id), loan: loan[loanKey],
  });
  // settle and interest are in the loan's currency (settle_currency), whatever the
  // wallet paid in (SPEC §4.2, stage-5 plan §3.1).
  const repay = (offset, loanKey, from, currency, amount, settle, interest = 0) => onDay(offset, {
    kind: 'out', debt: 'repay', wallet: from, currency, amount, settle, settle_currency: loan[loanKey].currency, interest,
    party: dirs.parties.find((row) => row.id === loan[loanKey].party_id), loan: loan[loanKey],
  });
  const move = (offset, from, to, currency, amount, toCurrency = currency, toAmount = amount, note = '') => onDay(offset, {
    kind: 'move', wallet: from, to, currency, amount, to_currency: toCurrency, to_amount: toAmount, note,
  });
  const opening = (offset, where, currency, amount, kind = 'in') => onDay(offset, {
    kind, wallet: where, currency, amount, category: cat[kind].opening,
  });

  const goods = cat.out.goods;
  const services = cat.out.services;

  // Opening balances on the first day; «Шеф» starts with a debt to the boss.
  opening(0, cash, 'KGS', minor(800000));
  opening(0, cash, 'USD', minor(12000));
  opening(0, cash, 'EUR', minor(2000));
  opening(0, cash, 'RUB', minor(150000));
  opening(0, cash, 'KZT', minor(500000));
  opening(0, cash, 'CNY', minor(20000));
  opening(0, mbank, 'KGS', minor(3500000));
  opening(0, optima, 'KGS', minor(1200000));
  opening(0, boss, 'KGS', minor(1000000), 'out');

  // Incomes: accounting, other income, a refund from a supplier.
  for (const [offset, amount] of [[2, 2500000], [32, 3000000], [54, 25000000], [84, 4000000]]) {
    income(offset, { wallet: mbank, amount: minor(amount), category: cat.in.accounting, party: party.accounting });
  }
  income(11, {
    wallet: optima, amount: minor(1200000), category: cat.in.other_income, party: party.customer, object: object.north, note: 'Кв. 7, первый взнос',
  });
  income(47, { wallet: cash, amount: minor(800000), category: cat.in.other_income, party: party.customer, object: object.south });
  income(72, {
    wallet: cash, currency: 'USD', amount: minor(3000), category: cat.in.other_income, party: party.customer, object: object.north, note: 'Кв. 9, предоплата',
  });
  income(37, {
    wallet: cash, amount: minor(6000), category: cat.in.supplier_refund, purpose: purpose(goods, 'Песок и щебень'), party: party.sand, object: object.south,
  });

  // A finished object.
  out(4, {
    wallet: cash, amount: minor(42000), category: goods, purpose: purpose(goods, 'Отделочные'), party: party.market, object: object.east,
    tags: ['Отделка', 'Окончательный расчёт'],
  });
  out(6, {
    wallet: mbank, amount: minor(150000), category: services, purpose: purpose(services, 'Строительные работы'), party: party.montage,
    object: object.east, tags: ['Окончательный расчёт'],
  });

  // Supplier debts. Пример-Бетон: two debts, a payment split by FIFO, an advance that
  // a later debt eats up (SPEC §7.4, example C).
  credit(15, {
    amount: minor(300000), category: goods, purpose: purpose(goods, 'Бетон'), party: party.beton, object: object.south, qty: 20000, due_date: day(35),
    tags: ['Фундамент'],
  });
  credit(19, { amount: minor(100000), category: goods, purpose: purpose(goods, 'Бетон'), party: party.beton, object: object.north, qty: 6500 });
  pay(24, mbank, 'beton', 'KGS', minor(350000));
  pay(70, cash, 'beton', 'KGS', minor(60000));
  credit(77, { amount: minor(30000), category: goods, purpose: purpose(goods, 'Бетон'), party: party.beton, object: object.south, qty: 2000 });
  // Пример-Песок: the payment was entered first, the debt later from the archive; a
  // later payment ahead of any debt is an advance still open («Нам должны», one
  // «Проверить» row).
  pay(10, cash, 'sand', 'KGS', minor(40000));
  credit(5, { amount: minor(40000), category: goods, purpose: purpose(goods, 'Песок и щебень'), party: party.sand, object: object.north }, 86);
  pay(83, cash, 'sand', 'KGS', minor(25000));
  // Пример-Металл: an advance, part of it returned, the rest covered by a debt.
  pay(33, optima, 'metal', 'KGS', minor(50000));
  pay(40, optima, 'metal', 'KGS', minor(20000), minor(20000), 'KGS', 'refund');
  credit(47, { amount: minor(30000), category: goods, purpose: purpose(goods, 'Арматура и металл'), party: party.metal, object: object.south, qty: 400 });
  // A dollar debt paid in soms: settled $1 000.
  credit(36, {
    currency: 'USD', amount: minor(1000), category: services, purpose: purpose(services, 'Спецтехника'), party: party.tech, object: object.south,
    due_date: day(50),
  });
  pay(52, mbank, 'tech', 'KGS', minor(88000), minor(1000), 'USD');
  // Пример-Техника owes in two currencies again: a dollar debt with «Отдать до» ahead
  // and a som debt without «за что» (the card falls back to the category name). Their
  // combinations are new ones, so the form's «Недавние» of the demo stay as they were.
  credit(79, { amount: minor(50000), category: services, party: party.tech, object: object.north });
  credit(81, {
    currency: 'USD', amount: minor(1000), category: services, purpose: purpose(services, 'Вывоз мусора'), party: party.tech, object: object.south,
    due_date: day(SPAN + 14),
  });
  // Overdue and unpaid.
  credit(60, { amount: minor(45000), category: goods, purpose: purpose(goods, 'Электрика'), party: party.electro, object: object.north, due_date: day(75) });
  // The long name with a large open debt and «Отдать до» ahead: the 360 px rows.
  credit(66, {
    amount: minor(12500000), category: goods, purpose: purpose(goods, LONG_PURPOSE), party: party.long, object: object.south, due_date: day(SPAN + 25),
  });

  // Loans: received and repaid, principal and interest (SPEC §7.5).
  borrow(8, 'friend', cash, minor(5000));
  repay(40, 'friend', cash, 'USD', minor(2000), minor(2000));
  repay(66, 'friend', mbank, 'KGS', minor(175000), minor(2000)); // from soms, settled $2 000
  borrow(12, 'finance', mbank, minor(1000000));
  repay(42, 'finance', mbank, 'KGS', minor(430000), minor(400000), minor(30000));
  borrow(3, 'lender', optima, minor(2000000));
  repay(64, 'lender', optima, 'KGS', minor(580000), minor(500000), minor(80000));
  // A som loan repaid from dollars: $1 000 at 87,93 covers 65 930 principal and
  // 22 000 interest in soms. From «Оптима», like the loan's first repay, so «Вернуть»
  // of this loan offers a wallet that holds its soms.
  repay(86, 'lender', optima, 'USD', minor(1000), minor(65930), minor(22000));
  borrow(18, 'investor', optima, minor(12000000));
  repay(80, 'investor', optima, 'KGS', minor(6300000), minor(6000000), minor(300000));
  borrow(74, 'finance2', mbank, minor(800000));

  // «Шеф»: money in, money back, a payment from the boss's own bank (SPEC §7.6).
  move(22, boss, cash, 'USD', minor(5000));
  move(55, boss, optima, 'KGS', minor(15000000));
  out(35, {
    wallet: boss, amount: minor(50000), category: services, purpose: purpose(services, 'Строительные работы'), party: party.montage, object: object.north,
  });
  move(58, cash, boss, 'USD', minor(2000));
  move(82, optima, boss, 'KGS', minor(3000000));

  // Imprest: «Прораб Тестов» spends more than was given at one point (SPEC §7.6).
  const foremanSpends = [
    [26, services, 'Доставка', 'truck', 'north', 8000],
    [27, goods, 'Крепёж', 'metal', 'north', 12500, ['Без чека']],
    [29, services, 'Грузчики', 'brigade', 'south', 9000],
    [31, goods, 'Песок и щебень', 'sand', 'south', 24000],
    [38, services, 'Такси', 'taxi', 'north', 1800],
    [46, goods, 'Электрика', 'electro', 'north', 14000],
    [85, services, 'Доставка', 'truck', 'south', 12000],
  ];
  move(25, cash, wallet.foreman, 'KGS', minor(50000));
  move(34, cash, wallet.foreman, 'KGS', minor(30000));
  for (const [offset, category, name, partyKey, objectKey, amount, tags] of foremanSpends) {
    out(offset, {
      wallet: wallet.foreman, amount: minor(amount), category, purpose: purpose(category, name), party: party[partyKey], object: object[objectKey], tags,
    });
  }
  // A second person still holds money: «Вернуть остаток».
  move(80, cash, wallet.supplier, 'KGS', minor(40000));
  out(84, {
    wallet: wallet.supplier, amount: minor(15000), category: goods, purpose: purpose(goods, 'Крепёж'), party: party.tool, object: object.south,
  });

  // Transfers and exchanges, one with a commission, one without som.
  move(9, mbank, cash, 'KGS', minor(100000), 'KGS', minor(99500), 'Снятие наличных');
  move(44, optima, mbank, 'KGS', minor(2000000));
  move(68, cash, optima, 'KGS', minor(500000));
  move(76, cash, optima, 'USD', minor(3000));
  move(20, cash, cash, 'USD', minor(1000), 'KGS', minor(87550));
  move(50, cash, cash, 'KGS', minor(175620), 'USD', minor(2000));
  move(63, cash, cash, 'USD', minor(1000), 'EUR', minor(920));

  // Expenses in the other currencies.
  out(16, {
    wallet: cash, currency: 'RUB', amount: minor(45000), category: goods, purpose: purpose(goods, 'Отделочные'), party: party.market, object: object.south,
  });
  out(39, {
    wallet: cash, currency: 'USD', amount: minor(1500), category: services, purpose: purpose(services, 'Спецтехника'), party: party.tech, object: object.south,
  });
  out(48, {
    wallet: cash, currency: 'KZT', amount: minor(250000), category: services, purpose: purpose(services, 'Доставка'), party: party.logistic,
    object: object.north,
  });
  out(57, {
    wallet: cash, currency: 'CNY', amount: minor(3000), category: goods, purpose: purpose(goods, 'Электрика'), party: party.electro, object: object.north,
  });
  out(74, {
    wallet: cash, currency: 'EUR', amount: minor(500), category: goods, purpose: purpose(goods, 'Инструмент'), party: party.tool, object: object.south,
  });
  // A large one.
  out(57, {
    wallet: optima, amount: minor(12340000), category: goods, purpose: purpose(goods, 'Бетон'), party: party.beton, object: object.north, qty: 1000000,
    tags: ['Каркас'], note: 'Бетон на все перекрытия',
  });

  // Barter (SPEC §7.8): a car received, handed to a contractor, works set off, part
  // returned in money; fuel for it; a second car still held. A receipt («Получили») is
  // an income «Машина по бартеру» on the car with car_id = the car and no «за что»;
  // car_field categories take the car's object (ledger.checkRecord).
  const carObject = (car) => dirs.objects.find((row) => row.id === car.car.object_id);
  const carIn = (offset, car, partyKey, price) => income(offset, {
    wallet: car, currency: 'USD', amount: minor(price), category: cat.in.car_income, party: party[partyKey],
    object: carObject(car), car, note: `За квартиру ${car.car.apartment}`,
  });
  carIn(30, wallet.sedan, 'buyer', sedan.price);
  out(45, {
    wallet: wallet.sedan, currency: 'USD', amount: minor(7000), category: services, purpose: purpose(services, 'Строительные работы'),
    party: party.montage, object: object.north, note: 'Передана за работы',
  });
  out(60, {
    wallet: wallet.sedan, currency: 'USD', amount: minor(1000), category: services, purpose: purpose(services, 'Строительные работы'),
    party: party.montage, object: object.north, note: 'Зачёт работ',
  });
  move(75, wallet.sedan, cash, 'USD', minor(1000), 'USD', minor(1000), 'Вернули деньгами');
  out(52, {
    wallet: cash, amount: minor(3000), category: cat.out.car_barter, purpose: purpose(cat.out.car_barter, 'ГСМ'), object: object.north, car: wallet.sedan,
  });
  carIn(78, wallet.wagon, 'buyer2', wagon.price);

  // Stage 6: «Пример-Кроссовер» held since the first week (longer than 60 days: red on
  // Главная); «Пример-Хэтчбек» sold for soms below its valuation — the barter difference
  // at its receipt rate goes to its object, a «Возмещение разницы» with the car too;
  // «Пример-Пикап» handed to «ИП Пример-Монтаж», the rest returned in money → closed.
  carIn(5, wallet.crossover, 'buyer', crossover.price);
  carIn(20, wallet.hatchback, 'buyer2', hatchback.price);
  move(60, wallet.hatchback, cash, 'USD', minor(hatchback.price), 'KGS', minor(680000), 'Продано');
  out(62, {
    wallet: cash, amount: minor(5000), category: cat.out.car_barter, purpose: purpose(cat.out.car_barter, 'Возмещение разницы'),
    object: carObject(wallet.hatchback), car: wallet.hatchback,
  });
  carIn(25, wallet.pickup, 'customer', pickup.price);
  out(40, {
    wallet: wallet.pickup, currency: 'USD', amount: minor(4000), category: services, purpose: purpose(services, 'Строительные работы'),
    party: party.montage, object: carObject(wallet.pickup), note: 'Передана за работы',
  });
  move(70, wallet.pickup, cash, 'USD', minor(2000), 'USD', minor(2000), 'Вернули деньгами');

  // Recurring payments: rent every month, internet with one month skipped. A draft has
  // the shape ledger.templateDraftOf gives a record (stage-6 plan §3.3), key order too:
  // «Как в последней оплате» compares the two as JSON.
  const templateDraft = ({ kind = 'out', from, to = null, amount, category = null, purposeRow = null, partyRow = null }) => ({
    kind,
    wallet_id: from.id,
    to_wallet_id: to?.id ?? null,
    currency: 'KGS',
    to_currency: to ? 'KGS' : null,
    amount,
    category_id: category?.id ?? null,
    purpose_id: purposeRow?.id ?? null,
    party_id: partyRow?.id ?? null,
    object_id: null,
    car_id: null,
    tag_ids: [],
    note: '',
  });
  const templates = [];
  const addTemplate = ({ title, day: dueDay, draft, amount_fixed: fixed, start_month: startMonth, skipped = [] }, at = dirAt) => {
    const template = stamp({
      title, day: dueDay, draft, amount_fixed: fixed, start_month: startMonth, end_month: null, active: true, skipped, deleted_at: null,
    }, at);
    templates.push(template);
    return template;
  };
  const rentTemplate = { title: 'Аренда офиса', day: 5, from: mbank, amount: minor(60000), purposeName: 'Аренда', partyKey: 'landlord' };
  const internetTemplate = { title: 'Интернет', day: 28, from: optima, amount: minor(2500), purposeName: 'Интернет и связь', partyKey: 'telecom' };
  for (const spec of [rentTemplate, internetTemplate]) {
    const months = [];
    for (let month = monthOf(start); month <= monthOf(today); month = nextMonth(month)) {
      const due = dueDate(month, spec.day);
      if (due >= start && due <= today) months.push({ month, due });
    }
    const skipped = spec === internetTemplate && months.length > 2 ? [{ period: months[1].month, reason: 'Оплачено вперёд' }] : [];
    const draft = templateDraft({
      from: spec.from, amount: spec.amount, category: cat.out.office, purposeRow: purpose(cat.out.office, spec.purposeName), partyRow: party[spec.partyKey],
    });
    const template = addTemplate({
      title: spec.title, day: spec.day, draft, amount_fixed: true, start_month: months[0]?.month ?? monthOf(today), skipped,
    });
    for (const { month, due } of months) {
      if (skipped.some((item) => item.period === month)) continue;
      add(due, {
        kind: 'out', wallet: spec.from, amount: spec.amount, category: cat.out.office, purpose: purpose(cat.out.office, spec.purposeName),
        party: party[spec.partyKey], template, period: month,
      });
    }
  }
  // Stage 6: «К оплате» on every seed date — one overdue by 5 days (approximate: the form
  // asks for the amount), one due in 3 days, and a «Выдать» skipped this month with a
  // reason (its card shows it). Each starts in the month of its first due date, so an
  // earlier month never comes up overdue whatever the day of today. Unpaid: no records.
  const templatesAt = morning(day(SPAN - 7));
  const overdueOn = addDays(today, -5);
  addTemplate({
    title: 'Электричество офиса', day: Number(overdueOn.slice(8)), amount_fixed: false, start_month: monthOf(overdueOn),
    draft: templateDraft({ from: optima, amount: minor(4000), category: cat.out.office, purposeRow: purpose(cat.out.office, 'Коммунальные') }),
  }, templatesAt);
  const soonOn = addDays(today, 3);
  addTemplate({
    title: 'Уборка офиса', day: Number(soonOn.slice(8)), amount_fixed: true, start_month: monthOf(soonOn),
    draft: templateDraft({ from: cash, amount: minor(8000), category: cat.out.office, purposeRow: purpose(cat.out.office, 'Уборка'), partyRow: party.market }),
  }, templatesAt);
  addTemplate({
    title: 'Зарплата прораба', day: 1, amount_fixed: true, start_month: monthOf(today),
    draft: templateDraft({ kind: 'move', from: cash, to: wallet.foreman, amount: minor(50000) }),
    skipped: [{ period: monthOf(today), reason: 'в отпуске' }],
  }, templatesAt);

  // Everyday expenses; every eleventh is entered from paper a few days later.
  for (let index = 0; index < ROUTINE_COUNT; index += 1) {
    const item = ROUTINE[index % ROUTINE.length];
    const category = cat.out[item.cat];
    const offset = 1 + Math.floor((index * 87) / ROUTINE_COUNT);
    const factor = 10 + ((index * 7) % 5); // 1.0 … 1.4
    const tags = [];
    if (item.object && index % 3 === 0) tags.push(STAGE_TAGS[index % STAGE_TAGS.length]);
    if (item.wallet === 'cash' && index % 4 === 1) tags.push('Без чека');
    out(offset, {
      wallet: wallet[item.wallet],
      amount: minor((item.base * factor) / 10),
      category,
      purpose: item.purpose ? purpose(category, item.purpose) : null,
      party: item.party ? party[item.party] : null,
      object: item.object ? object[item.object] : null,
      qty: item.qty ? (item.qty * factor) / 10 : null,
      note: item.note ?? '',
      tags,
    }, index % 11 === 5 ? SPAN - 1 : offset);
  }

  // A check of the cash («Сверить остаток»: its note is written once the balance is
  // known), a duplicate deleted, something for today.
  out(88, { wallet: cash, amount: minor(1250), category: cat.out.adjustment, reconcile: true });
  out(61, {
    wallet: cash, amount: minor(7000), category: cat.out.hospitality, purpose: purpose(cat.out.hospitality, 'Встречи и обеды'), deleted: 'Дубль',
  });
  out(SPAN, { wallet: cash, amount: minor(650), category: services, purpose: purpose(services, 'Такси'), party: party.taxi, object: object.general });

  // Exchanges write the rate they imply into `rates` on their date (SPEC §4.3); car
  // moves do not. Registered in date order before any record is priced.
  const isCar = (row) => row?.kind === 'car';
  // A deleted exchange has no rate row (stage-3 plan 4.2.1).
  const exchanges = specs
    .filter((spec) => spec.kind === 'move' && spec.to_currency !== spec.currency && !isCar(spec.wallet) && !isCar(spec.to) && !spec.deleted)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  for (const spec of exchanges) {
    if (spec.to_currency === 'KGS') {
      spec.rateRow = addRate(spec.currency, spec.date, rateFromAmounts(spec.to_amount, spec.amount), 'exchange', morning(spec.date));
    } else {
      const amountKgs = computeAmountKgs({ currency: spec.currency, amount: spec.amount, rate: rateOn(spec.currency, spec.date) });
      spec.rateRow = addRate(spec.to_currency, spec.date, rateFromAmounts(amountKgs, spec.to_amount), 'exchange', morning(spec.date));
    }
  }

  // A car keeps the rate of its receipt date: its receipt is priced on that date like any
  // income, and the card follows the receipt (stage-6 plan §3.2).
  for (const car of dirs.wallets.filter(isCar)) car.car.receipt_rate = rateOn(car.currency, car.car.received_date);

  // rate, amount_kgs, to_rate, interest_kgs: all through money.js (invariant 2).
  const price = (spec) => {
    const { currency, amount, date } = spec;
    const toCurrency = spec.to_currency ?? null;
    const toAmount = spec.to_amount ?? null;
    let rate;
    if (isCar(spec.wallet)) rate = spec.wallet.car.receipt_rate;
    else if (currency === 'KGS') rate = RATE_ONE;
    else if (toCurrency === 'KGS') rate = rateFromAmounts(toAmount, amount);
    else rate = rateOn(currency, date);
    if (isCar(spec.wallet) && spec.kind === 'move') {
      // Out of a car (stage-6 plan §3.1): «Получено» in soms, at the receipt rate in the
      // car's currency, else at the rate of its date — not toKgs(amount, rate), which is
      // wrong when «Получено» differs from the amount.
      let toRate = RATE_ONE;
      if (toCurrency === currency) toRate = rate;
      else if (toCurrency !== 'KGS') toRate = rateOn(toCurrency, date);
      const record = { currency, amount, date, rate, to_currency: toCurrency, to_amount: toAmount, to_rate: toRate, import_ref: null };
      return { rate, amountKgs: carMoveKgs(record, spec.wallet.car, { rates }).received_kgs, toRate };
    }
    const amountKgs = computeAmountKgs({ currency, amount, rate, toCurrency, toAmount });
    let toRate = null;
    if (toCurrency === 'KGS') toRate = RATE_ONE;
    else if (toCurrency === currency) toRate = rate;
    else if (toCurrency) toRate = rateFromAmounts(amountKgs, toAmount);
    return { rate, amountKgs, toRate };
  };

  const order = specs
    .map((spec, seq) => ({ spec, seq }))
    .sort((a, b) => a.spec.entered.localeCompare(b.spec.entered) || a.spec.date.localeCompare(b.spec.date) || a.seq - b.seq);

  let lastMs = 0;
  const records = order.map(({ spec }, index) => {
    const { rate, amountKgs, toRate } = price(spec);
    const repaid = spec.debt === 'repay';
    lastMs = Math.max(Date.parse(morning(spec.entered)), lastMs + 60000);
    const createdAt = new Date(lastMs).toISOString();
    const deletedAt = spec.deleted ? new Date(lastMs + 15 * 60000).toISOString() : null;
    const id = newId();
    if (spec.rateRow) Object.assign(spec.rateRow, { record_id: id, created_at: createdAt, updated_at: createdAt });
    return {
      id,
      number: index + 1,
      date: spec.date,
      kind: spec.kind,
      debt: spec.debt ?? null,
      wallet_id: spec.wallet?.id ?? null,
      currency: spec.currency,
      amount: spec.amount,
      rate,
      amount_kgs: amountKgs,
      to_wallet_id: spec.to?.id ?? null,
      to_currency: spec.to_currency ?? null,
      to_amount: spec.to_amount ?? null,
      to_rate: toRate,
      settle: spec.settle ?? null,
      settle_currency: spec.settle_currency ?? null,
      interest: repaid ? spec.interest : null,
      interest_kgs: repaid ? interestKgs({ amountKgs, settle: spec.settle, interest: spec.interest }) : null,
      loan_id: spec.loan?.id ?? null,
      category_id: spec.category?.id ?? null,
      party_id: spec.party?.id ?? null,
      object_id: spec.object?.id ?? null,
      purpose_id: spec.purpose?.id ?? null,
      tag_ids: (spec.tags ?? []).map((name) => tag[name].id),
      qty: spec.qty ?? null,
      note: spec.note ?? '',
      car_id: spec.car?.id ?? null,
      due_date: spec.due_date ?? null,
      template_id: spec.template?.id ?? null,
      period: spec.period ?? null,
      deleted_at: deletedAt,
      delete_reason: spec.deleted ?? null,
      import_ref: null,
      created_at: createdAt,
      updated_at: deletedAt ?? createdAt,
    };
  });

  // «Сверить остаток» notes the balance by the records at the end of its date and the
  // fact (stage-5 plan §3.5). Every opening of the demo is on the first day, before
  // any other record, so the balance is the plain sum of the wallet's effects.
  const balanceOf = (walletId, currency, date, excludeId) => {
    let sum = 0;
    for (const row of records) {
      if (row.deleted_at || row.id === excludeId || row.date > date || row.debt === 'credit') continue;
      if (row.wallet_id === walletId && row.currency === currency) sum += row.kind === 'in' ? row.amount : -row.amount;
      if (row.kind === 'move' && row.to_wallet_id === walletId && row.to_currency === currency) sum += row.to_amount;
    }
    return sum;
  };
  order.forEach(({ spec }, index) => {
    if (!spec.reconcile) return;
    const row = records[index];
    const before = balanceOf(row.wallet_id, row.currency, row.date, row.id);
    const fact = before + (row.kind === 'in' ? row.amount : -row.amount);
    row.note = `Сверка остатка: по записям ${formatMoney(before, row.currency)}, факт ${formatMoney(fact, row.currency)}`;
  });

  const settings = defaultSettings({ company: 'Пример Строй', started: true, is_demo: true }, dirAt);

  return {
    settings: [settings],
    wallets: dirs.wallets,
    categories: dirs.categories,
    purposes: dirs.purposes,
    parties: dirs.parties,
    objects: dirs.objects,
    tags: dirs.tags,
    loans: Object.values(loan),
    templates,
    rates,
    records,
    audit_log: [],
  };
}

// Replaces the whole database with the demo (the preview starts on it).
export async function seedDemo({ today = todayIso() } = {}) {
  const tables = buildDemo({ today });
  await replaceAllData(tables);
  return tables;
}
