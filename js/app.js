// Start-up and the shell: hash routes, tabs, swipes, the «+» button. Screens get
// { view, actions, params, isCurrent } and never change location.hash themselves.
import { DATA_REPLACED } from './app-events.js';
import { maybeShowBackupWindow, snapshotBeforeMigration } from './backup.js';
import { db, getSettings } from './db.js';
import { askPersistentStorage, registerServiceWorker, showInstallGuide } from './install.js';
import { autoImportPath } from './legacy-auto.js';
import {
  currentDepth, firstShow, goBack, hasOverlay, hasUnsavedInput, initNav, isTab, navigate, parentKey, restart, switchTab, tabAt, tabIndex,
} from './nav.js';
import { renderBackup } from './screens/backup.js';
import { renderCategories, renderCategory } from './screens/dir-categories.js';
import {
  renderCars, renderObjectsDir, renderParties, renderPeople, renderTags, renderWallets,
} from './screens/dir-list.js';
import { renderCurrencyRates, renderRates } from './screens/rates.js';
import { clearStartDraft, renderStart, renderWelcome } from './screens/first-run.js';
import { renderHome } from './screens/home.js';
import { renderJournal, renderRecords } from './screens/journal.js';
import { renderRecord } from './screens/record.js';
import { renderDeleted } from './screens/deleted.js';
import { renderCheck } from './screens/check.js';
import { initCheckDot } from './check-dot.js';
import { renderMore } from './screens/more.js';
import { renderNewRecord } from './screens/new-record.js';
import { renderObjects } from './screens/objects.js';
import { renderObject } from './screens/object.js';
import { renderReports } from './screens/reports.js';
import { renderCarRegistry } from './screens/cars.js';
import { renderHomeBlocks } from './screens/home-blocks.js';
import { tabOf } from './card-links.js';
import { renderWallet } from './screens/wallet.js';
import { renderPerson } from './screens/person.js';
import { renderParty } from './screens/party.js';
import { renderLoan } from './screens/loan.js';
import { renderLoans } from './screens/loans.js';
import { renderCar } from './screens/car.js';
import { renderTemplates } from './screens/templates.js';
import { renderTemplate } from './screens/template.js';
import { renderReconcile } from './screens/reconcile.js';
import { renderRestore } from './screens/restore.js';
import { renderImport } from './screens/import.js';
import { applyPlusSide, applyTheme } from './theme.js';
import { el } from './ui/dom.js';
import { plusAction, resetPlusAction } from './ui/plus.js';
import { attachSwipes } from './ui/swipe.js';
import { dismissToast, toast } from './ui/toast.js';
import { forgetScreens, peek, restoreScroll, startTransition } from './ui/transition.js';

const ROUTES = {
  '/': { render: renderHome, nav: 'home' },
  '/journal': { render: renderJournal, nav: 'journal' },
  '/records': { render: renderRecords, nav: (p) => p.get('tab') ?? 'journal' },
  '/record': { render: renderRecord, nav: (p) => p.get('tab') ?? 'journal' },
  '/deleted': { render: renderDeleted, nav: 'more' },
  '/check': { render: renderCheck, nav: (p) => p.get('tab') ?? 'more' },
  '/objects': { render: renderObjects, nav: 'objects' },
  '/object': { render: renderObject, nav: (p) => p.get('tab') ?? 'objects' },
  '/reports': { render: renderReports, nav: 'reports' },
  '/cars': { render: renderCarRegistry, nav: 'more' },
  '/home-blocks': { render: renderHomeBlocks, nav: 'more' },
  '/wallet': { render: renderWallet, nav: (p) => tabOf(p, 'home') },
  '/person': { render: renderPerson, nav: (p) => tabOf(p, 'home') },
  '/party': { render: renderParty, nav: (p) => tabOf(p, 'home') },
  '/loan': { render: renderLoan, nav: (p) => tabOf(p, 'more') },
  '/loans': { render: renderLoans, nav: 'more' },
  '/car': { render: renderCar, nav: (p) => tabOf(p, 'home') },
  '/templates': { render: renderTemplates, nav: (p) => tabOf(p, 'more') },
  '/template': { render: renderTemplate, nav: (p) => tabOf(p, 'more') },
  '/reconcile': { render: renderReconcile, nav: (p) => tabOf(p, 'home') },
  '/more': { render: renderMore, nav: 'more' },
  '/new': { render: renderNewRecord, nav: null, modal: true },
  '/backup': { render: renderBackup, nav: 'more' },
  '/restore': { render: renderRestore, nav: 'more', setup: true },
  '/import': { render: renderImport, nav: 'more', setup: true },
  '/dir/wallets': { render: renderWallets, nav: 'more' },
  '/dir/people': { render: renderPeople, nav: 'more' },
  '/dir/parties': { render: renderParties, nav: 'more' },
  '/dir/objects': { render: renderObjectsDir, nav: 'more' },
  '/dir/cars': { render: renderCars, nav: 'more' },
  '/dir/tags': { render: renderTags, nav: 'more' },
  '/dir/categories': { render: renderCategories, nav: 'more' },
  '/dir/category': { render: renderCategory, nav: 'more' },
  '/rates': { render: renderRates, nav: 'more' },
  '/rates/currency': { render: renderCurrencyRates, nav: 'more' },
  '/welcome': { render: renderWelcome, nav: null, setup: true, firstRun: true },
  '/start': { render: renderStart, nav: null, setup: true, firstRun: true },
};

const view = document.getElementById('view');
const actions = document.getElementById('actions');
const nav = document.getElementById('nav');
const plus = document.getElementById('plus');
let leaveScreen = null;
let visit = 0;
let shownPath = null;
let shownKey = null;
let underlay = null;
let underlaySide = null;
const scrolls = new Map();
// The first launch is finished (settings.started). Before it only the `setup` routes
// open; after it the `firstRun` ones are gone (stage-2 plan 2.1).
let started = false;

function currentRoute() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}

// Which way the screens move: forms rise from below, tabs slide by their order.
function transitionFor(direction, from, to, offset) {
  if (direction === 'tab' || direction === 'fade') {
    if (!offset || !isTab(from) || !isTab(to)) return 'fade';
    return tabIndex(to) > tabIndex(from) ? 'tab-next' : 'tab-prev';
  }
  if (direction === 'forward' && ROUTES[to]?.modal) return 'modal-in';
  if (direction === 'back' && ROUTES[from]?.modal && !offset) return 'modal-out';
  return direction;
}

// Before the first launch every other address shows «Касса 2»; after it the first-launch
// screens show Главная. Here, not only at start: popstate, a typed address and
// navigate() all come through this function.
function guardedRoute() {
  const { path } = currentRoute();
  const route = ROUTES[path] ?? ROUTES['/'];
  const redirect = !started && !route.setup ? '/welcome' : started && route.firstRun ? '/' : null;
  if (redirect) history.replaceState(history.state, '', `#${redirect}`);
  return currentRoute();
}

function showRoute(direction = 'none', key = null, { offset = 0 } = {}) {
  const { path, params } = guardedRoute();
  const route = ROUTES[path] ?? ROUTES['/'];
  leaveScreen?.();
  leaveScreen = null;
  visit += 1;
  const thisVisit = visit;
  // A screen left forward can be peeked at by a back swipe; a tab, by a tab swipe.
  const stashAs = direction === 'forward' ? shownKey : isTab(shownPath) && shownKey ? `tab:${shownPath}` : null;
  startTransition(view, transitionFor(direction, shownPath, path, offset), { offset, stashAs });
  shownPath = path;
  shownKey = key;
  view.scrollTop = 0;
  actions.style.transform = '';
  actions.replaceChildren();
  // A nested list or card highlights the tab of its stack (`tab` in its address).
  const navKey = typeof route.nav === 'function' ? route.nav(params) : route.nav;
  // No menu and no «+» before the first launch is finished, whatever the route.
  document.body.classList.toggle('focused', navKey === null || !started);
  for (const link of nav.querySelectorAll('a')) {
    const active = link.dataset.nav === navKey;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  // A screen that adds something of its own sets «+» while it renders.
  resetPlusAction();
  leaveScreen = route.render({ view, actions, params, isCurrent: () => thisVisit === visit }) ?? null;
  // Coming back to a screen puts it where it was scrolled to.
  if (direction === 'back' || direction === 'tab' || direction === 'fade') restoreScroll(view, scrolls.get(key));
}

document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[href^="#/"]');
  if (!link || event.defaultPrevented) return;
  event.preventDefault();
  const path = link.getAttribute('href').slice(1);
  if (link.dataset.nav) {
    // The open tab: the first tap scrolls to the top, the next one drops its filters.
    const sameTab = currentRoute().path === path && currentDepth() <= 1;
    if (sameTab && view.scrollTop > 0) view.scrollTo({ top: 0, behavior: 'smooth' });
    else if (!sameTab || (location.hash || '#/') !== `#${path}`) switchTab(path);
  } else if (link.hasAttribute('data-back')) {
    goBack(path);
  } else {
    navigate(path, { replace: link.hasAttribute('data-replace') });
  }
});

// iOS shows :active only when the page listens to touches.
document.addEventListener('touchstart', () => {}, { passive: true });

function dropPeek(commit = false) {
  if (commit) underlay?.commit();
  else underlay?.cancel();
  underlay = null;
  underlaySide = null;
}

attachSwipes(view, {
  movable: () => [view, actions],
  track: (offset, allowed) => {
    const side = allowed.back ? 'back' : offset > 0 ? 'prev' : 'next';
    if (side === underlaySide) {
      underlay?.move(offset);
      return;
    }
    underlay?.cancel(true);
    underlaySide = side;
    const { path } = currentRoute();
    const tab = side === 'back' ? null : tabAt(tabIndex(path) + (side === 'next' ? 1 : -1));
    const key = side === 'back' ? parentKey() : tab && `tab:${tab}`;
    underlay = key ? peek(view, key, side) : null;
    underlay?.move(offset);
  },
  cancel: () => dropPeek(),
  // [data-hold]: a screen that must not be left by a swipe (the automatic import while it runs).
  disabled: () => hasOverlay() || Boolean(document.querySelector('.install-screen, #view [data-hold]')),
  allowed: () => {
    const { path } = currentRoute();
    const lastTab = tabAt(tabIndex(path) + 1) === null;
    // A tab opened from another screen goes back to it.
    if (isTab(path) && currentDepth() <= 1) return { back: false, prev: path !== '/', next: !lastTab };
    // «Касса 2» and the steps at the bottom of the stack: back would lead to Главная,
    // which is «Касса 2» again before the start.
    if (ROUTES[path]?.firstRun && currentDepth() === 0) return { back: false, prev: false, next: false };
    return { back: true, prev: false, next: false };
  },
  commit: (kind, offset) => {
    const { path } = currentRoute();
    if (kind === 'back') {
      // Where the screen's own back button leads when nothing is under it.
      const fallback = view.querySelector('[data-back]')?.getAttribute('href').slice(1) ?? '/';
      if (hasUnsavedInput()) {
        goBack(fallback);
        return false;
      }
      dropPeek(true);
      goBack(fallback, { offset });
      return true;
    }
    const target = tabAt(tabIndex(path) + (kind === 'next' ? 1 : -1));
    if (!target) return false;
    dropPeek(true);
    switchTab(target, { direction: 'tab', offset });
    return true;
  },
});

// «+» does what fits the open screen (SPEC §6): a screen's own action (a directory adds
// its row), else the new record. Until start() reaches the first screen there is no
// stack to navigate in; before the first launch there is nothing to add to.
let ready = false;
plus.addEventListener('click', (event) => {
  event.preventDefault();
  if (!ready || !started) return;
  const run = plusAction();
  if (run) run();
  else navigate('/new');
});

// Restore, «Удалить все данные», demo and the end of the first launch replace the whole
// database: the shell starts over on the path they name, with the new settings. A toast
// of the old data goes first (its «Отменить» would write into the new database); the
// screens show their own toast after announcing.
async function dataReplaced(path) {
  dismissToast();
  forgetScreens();
  scrolls.clear();
  clearStartDraft();
  const settings = await getSettings();
  started = settings?.started === true;
  applyTheme(settings?.theme ?? 'auto');
  applyPlusSide(settings?.plus_side ?? 'right');
  resetPlusAction();
  restart(started ? path : '/welcome');
}

window.addEventListener(DATA_REPLACED, (event) => {
  dataReplaced(event.detail?.path ?? '/').catch(showFatal);
});

function showFatal(error) {
  console.error(error);
  document.body.classList.add('focused');
  view.replaceChildren(el('div', { class: 'fatal' },
    el('h1', {}, 'Приложение не запустилось'),
    el('p', {}, 'Данные не тронуты. Перезапустите приложение. Если ошибка повторяется, покажите этот текст разработчику.'),
    el('pre', {}, String(error?.message ?? error))));
}

// A failure nobody caught is said, not swallowed (SPEC §12).
window.addEventListener('unhandledrejection', (event) => {
  console.error(event.reason);
  toast(`Не получилось: ${event.reason?.message ?? event.reason}`);
});

async function start() {
  // A database of an older schema is copied aside before Dexie upgrades it (SPEC §10,
  // invariant 12). A failed copy does not stop the start: it is only said in the console.
  await snapshotBeforeMigration().catch((error) => console.error(error));
  await db.open();
  // No settings, or not started: the first launch (SPEC §6.5), nothing is seeded.
  const settings = await getSettings();
  started = settings?.started === true;
  applyTheme(settings?.theme ?? 'auto');
  applyPlusSide(settings?.plus_side ?? 'right');
  await askPersistentStorage();
  initNav({
    leave: (key) => scrolls.set(key, view.scrollTop),
    enter: showRoute,
  });
  // Only the successor in /stroy-cash/ (dormant, SPEC §3) opens on the import of the old
  // base the first time (SPEC §11);
  // otherwise null keeps the current address.
  firstShow(await autoImportPath(settings));
  ready = true;
  initCheckDot();
  showInstallGuide();
  // «Пора сделать бэкап» over the first screen, not over the install guide. It never
  // throws and is not waited for: the worker below registers meanwhile.
  if (started && !document.querySelector('.install-screen')) maybeShowBackupWindow();
  // The app is already on screen and works without a worker, only not offline:
  // say so instead of replacing it with the fatal screen.
  await registerServiceWorker().catch((error) => toast(`Не получилось включить работу без интернета: ${error?.message ?? error}`));
}

start().catch(showFatal);
