/* NB: the origin ikotlov-ux.github.io is shared with Habitat 32 (khingan-field-app): delete only our own hf-shell-* caches. */
/* Offline app-shell cache + tile cache + Background Sync upload for Habitat/Footprint. Bump CACHE on every release. */
const CACHE = 'hf-shell-v47';
const TILES = 'fp-tiles';
const SHELL = [
  './', './index.html', './app.js', './i18n.js', './habitats.js', './sync-core.js', './baidu-core.js', './measure.js', './manifest.webmanifest',
  './icon.svg', './icon-192.png', './icon-512.png', './icon-180.png', './lab-logo.png',
  './vendor/ol.js', './vendor/ol.css', './vendor/jszip.min.js', './vendor/piexif.js', './vendor/qrcode.js',
  './card/footprint-card-5cm.png', './card/footprint-cards-A4.png'
];
importScripts('./sync-core.js', './baidu-core.js');

self.addEventListener('install', (e) => {
  // cache:'reload' bypasses the HTTP cache so a new release never stores stale files
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
});
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('hf-shell-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (/\/habitats\.js$/.test(url.pathname) && url.searchParams.has('ts')) {
      // Explicit background check for a new reference database: network, then refresh the cached copy.
      e.respondWith(fetch(new Request(url.href, { cache: 'no-store' })).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(new Request(new URL('habitats.js', self.registration.scope).href), copy)); }
        return res;
      }).catch(() => caches.match(req, { ignoreSearch: true })));
      return;
    }
    // App shell: cache first (instant start, works offline). New releases arrive through a new sw.js
    // (CACHE name bump), which re-downloads the shell and shows the "update available" bar.
    e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && /\.(js|css|png|svg|html|webmanifest)$|\/$/.test(url.pathname)) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })));
  } else if (/tile\.openstreetmap\.org|arcgisonline\.com|tianditu\.gov\.cn|imagery1\.arcgis\.com|planetarycomputer\.microsoft\.com|gibs\.earthdata\.nasa\.gov/.test(url.host)) {
    // Map tiles: cache first (tiles rarely change), network otherwise; opaque responses are cached too.
    e.respondWith(caches.open(TILES).then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }))));
  }
  // Everything else (cloud APIs etc.): default network handling.
});

// Background Sync: upload the outbox when connectivity returns, even if the page is closed (Chrome/Android).
self.addEventListener('sync', (e) => {
  if (e.tag !== 'hf-upload') return;
  e.waitUntil((async () => {
    const db = await H32Sync.openDb();
    if (!db.objectStoreNames.contains('outbox') || !db.objectStoreNames.contains('meta')) return;
    const cloud = (await H32Sync.getMeta(db, 'cloud')) === 'baidu' ? 'baidu' : 'yandex';
    const token = await H32Sync.getMeta(db, cloud === 'baidu' ? 'btoken' : 'ytoken');
    if (!token) return;
    const btokenExpires = cloud === 'baidu' ? Number(await H32Sync.getMeta(db, 'btoken_expires')) : 0;
    if (cloud === 'baidu' && btokenExpires > 0 && Date.now() >= btokenExpires) return;
    if (!(await H32Sync.count(db, 'outbox'))) return;
    const adapter = cloud === 'baidu'
      ? H32Baidu.createAdapter(token, `${H32Baidu.APP_DIR}/IPEE/Habitat32`)
      : H32Sync.yandexAdapter(token);
    try {
      await H32Sync.processOutbox(db, adapter);
      const cs = await self.clients.matchAll({ type: 'window' });
      cs.forEach((c) => c.postMessage({ type: 'synced', at: Date.now() }));
    } catch (err) {
      if (err && err.name === 'AuthError') return; // do not retry with a bad token
      throw err;                                     // let the browser retry later
    }
  })());
});
