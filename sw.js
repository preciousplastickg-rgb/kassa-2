// Cache-first service worker. The cache name follows the app version: bump VERSION
// together with js/version.js on every release, tests/pwa.test.js checks both.
// Several apps share the github.io origin (1.7.x in /stroy-cash/, Kassa 2 in /kassa-2/), so the
// cache carries the folder it serves and a worker deletes only its own old caches
// (SPEC §3, CLAUDE.md invariant 13).
const VERSION = '2.0.0';
const FOLDER = new URL(self.registration.scope).pathname.split('/').filter(Boolean).pop() ?? 'root';
const PREFIX = `kassa2-${FOLDER}-`;
const CACHE = `${PREFIX}${VERSION}`;

const PRECACHE = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'css/form.css',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'js/app.js',
  'js/db.js',
  'js/dict.js',
  'js/install.js',
  'js/money.js',
  'js/names.js',
  'js/theme.js',
  'js/ui/plus.js',
  'js/ledger.js',
  'js/changes.js',
  'js/refs.js',
  'js/debts.js',
  'js/loans.js',
  'js/car-math.js',
  'js/recurring.js',
  'js/cars.js',
  'js/overview.js',
  'js/report-views.js',
  'js/pivot.js',
  'js/excel.js',
  'js/store.js',
  'js/save.js',
  'js/describe.js',
  'js/ui/due-sheet.js',
  'js/ui/template-sheet.js',
  'js/ui/record-row.js',
  'js/settings-rules.js',
  'js/start.js',
  'js/ui/date-sheet.js',
  'js/ui/number-sheet.js',
  'js/ui/name-sheet.js',
  'js/ui/options-sheet.js',
  'js/screens/dir-list.js',
  'js/screens/dir-categories.js',
  'js/screens/rates.js',
  'css/dirs.css',
  'css/inputs.css',
  'js/backup.js',
  'js/app-events.js',
  'js/screens/backup.js',
  'js/screens/restore.js',
  'js/screens/import.js',
  'js/import-apply.js',
  'css/import.css',
  'js/screens/erase.js',
  'css/backup.css',
  'js/start-draft.js',
  'js/ui/opening.js',
  'css/first-run.css',
  'js/screens/first-run.js',
  'js/nav.js',
  'js/legacy-auto.js',
  'js/seed.js',
  'js/version.js',
  'js/screens/home.js',
  'js/screens/wallet.js',
  'js/screens/person.js',
  'js/screens/party.js',
  'js/screens/loan.js',
  'js/screens/loans.js',
  'js/screens/car.js',
  'js/screens/templates.js',
  'js/screens/template.js',
  'js/screens/reconcile.js',
  'js/screens/card-parts.js',
  'js/card-links.js',
  'css/cars.css',
  'js/record-actions.js',
  'js/screens/journal.js',
  'js/screens/record.js',
  'js/screens/deleted.js',
  'js/screens/check.js',
  'js/check-dot.js',
  'css/check.css',
  'js/import-v17.js',
  'js/import-v17-maps.js',
  'js/journal-query.js',
  'js/ui/swipe-row.js',
  'css/journal.css',
  'js/screens/more.js',
  'js/screens/new-record.js',
  'js/form-chips.js',
  'js/drafts.js',
  'js/screens/objects.js',
  'js/screens/object.js',
  'js/objects-model.js',
  'css/home.css',
  'css/debts.css',
  'css/objects.css',
  'css/reports.css',
  'js/screens/reports.js',
  'js/screens/cars.js',
  'js/screens/home-blocks.js',
  'js/ui/excel-sheet.js',
  'js/ui/period-sheet.js',
  'js/ui/chips.js',
  'js/ui/combo.js',
  'js/ui/confirm.js',
  'js/ui/dom.js',
  'js/ui/form.js',
  'js/ui/icons.js',
  'js/ui/keypad.js',
  'js/ui/picker.js',
  'js/ui/share.js',
  'js/ui/sheet.js',
  'js/ui/swipe.js',
  'js/ui/toast.js',
  'js/ui/transition.js',
  'vendor/dexie.mjs',
  'vendor/xlsx.full.min.js',
];

// The successor in /stroy-cash/ also clears the caches of the 1.7.x it replaces (dormant:
// Kassa 2 stays in /kassa-2/, SPEC §3; the stage-7 cleanup removes this branch).
// What follows the prefix must be a whole version (0.1.0, 0.1.0-t1): from /kassa/,
// kassa2-kassa-2-0.1.0 and kassa2-kassa-2-beta-0.1.0 belong to other folders.
const OWN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
function isOwnOldCache(name) {
  if (name === CACHE) return false;
  const ownVersion = name.startsWith(PREFIX) && OWN_VERSION.test(name.slice(PREFIX.length));
  return ownVersion || (FOLDER === 'stroy-cash' && name.startsWith('stroy-cash-'));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Past the HTTP cache: two releases within GitHub's 10 minutes must not mix files.
    await cache.addAll(PRECACHE.map((path) => new Request(path, { cache: 'reload' })));
  })());
});

// The new version waits until the user taps «Обновить» (1.7.1 sends the same message).
self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(isOwnOldCache).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith((async () => {
    // Only this version's cache: caches.match() would also find files of other apps.
    const cache = await caches.open(CACHE);
    const cached = await cache.match(event.request, { ignoreSearch: true });
    return cached ?? fetch(event.request);
  })());
});
