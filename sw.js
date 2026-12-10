// sw.js — offline support (dev/IMPROVEMENT_BACKLOG.md C.4).
//
// Network first, cache as fallback: online, every load is the deployed
// version (and Live Server's edits show up without a version bump); offline,
// the last copy fetched is served. Every successful same-origin GET refreshes
// the cache, so a file added later is picked up once it has been loaded online.
//
// "Network" means the server, not the browser's HTTP cache: GitHub Pages lets
// files be reused for ten minutes, which right after a deploy would mix old
// modules with new ones. `no-cache` asks the server each time; an unchanged
// file costs a 304.
//
// APP_SHELL is precached at install so the app works offline after the first
// visit, before every module has been fetched through this worker.
// test/serviceWorker.test.mjs checks it lists every shipped file, and only those.

const CACHE = 'xsd-interpreter';

const APP_SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'icon.svg',
  'css/main.css',
  'js/core/autosaveStore.js',
  'js/core/coloringService.js',
  'js/core/exportProfile.js',
  'js/core/facets.js',
  'js/core/flattener.js',
  'js/core/formEngine.js',
  'js/core/identityConstraints.js',
  'js/core/instanceIdentity.js',
  'js/core/navModel.js',
  'js/core/packager.js',
  'js/core/parser.js',
  'js/core/patternDescriber.js',
  'js/core/schemaDiff.js',
  'js/core/rawXml.js',
  'js/core/searchService.js',
  'js/core/settingsStore.js',
  'js/core/testDataFiller.js',
  'js/core/undoService.js',
  'js/core/xlsx.js',
  'js/core/xmlReader.js',
  'js/core/xmlWriter.js',
  'js/ui/app.js',
  'js/ui/autosave.js',
  'js/ui/chooseRootDialog.js',
  'js/ui/coloring.js',
  'js/ui/contextMenu.js',
  'js/ui/controlFactory.js',
  'js/ui/debug.js',
  'js/ui/deepLink.js',
  'js/ui/collapse.js',
  'js/ui/dialogs.js',
  'js/ui/errorBoundary.js',
  'js/ui/formHistory.js',
  'js/ui/formRenderer.js',
  'js/ui/modal.js',
  'js/ui/packaging.js',
  'js/ui/schemaDiff.js',
  'js/ui/schemaSettings.js',
  'js/ui/search.js',
  'js/ui/sidebar.js',
  'js/ui/theme.js',
  'js/ui/toolbar.js',
  'js/ui/undo.js',
  'js/ui/validation.js',
  'themes/dark.theme.json',
  'themes/default.theme.json',
  'themes/high-contrast.theme.json',
  'themes/ocean-blue.theme.json',
  'export-profiles/mef-state.profile.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)));
        }
        return response;
      })
      .catch(async () => (await caches.match(request, { ignoreSearch: true })) ?? (request.mode === 'navigate' ? caches.match('./') : Response.error()))
  );
});
