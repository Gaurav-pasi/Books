/* Service worker — makes the library readable offline.
 *
 * Two caching strategies, because the two kinds of asset have opposite needs:
 *
 *   App shell (HTML/CSS/JS/fonts) — cache-first, refreshed on activate. Small,
 *   changes only when the app is rebuilt.
 *
 *   data/library.json — cache-first keyed by its ?v=<content-hash>. The blob is
 *   large and immutable for a given hash, so once cached it never re-downloads.
 *   Old versions are evicted when a new hash appears. data/version.json is
 *   always network-first so a rebuild is noticed immediately.
 *
 * Note: only ciphertext is ever cached. The decryption key lives in IndexedDB
 * and is never touched here.
 */

const SHELL_CACHE = 'library-shell-v18';
const DATA_CACHE = 'library-data-v1';

const SHELL_ASSETS = [
  '.',
  'index.html',
  'manifest.webmanifest',
  'assets/valley.jpg',
  'assets/jackets.jpg',
  'assets/collection.jpg',
  'assets/library-180.png',
  'assets/library-192.png',
  'assets/library-512.png',
  'assets/vendor/pdfjs/pdf.min.mjs',
  'assets/vendor/pdfjs/pdf.worker.min.mjs',
  'assets/fonts/8vIJ7ww63mVu7gt7-GT7LEc.woff2',
  'assets/fonts/8vIJ7ww63mVu7gt79mT7.woff2',
  'assets/fonts/wlp2gwHKFkZgtmSR3NB0oRJfbwhT.woff2',
  'assets/fonts/wlp2gwHKFkZgtmSR3NB0oRJfYAhTM_I.woff2',
  'assets/fonts/wlp2gwHKFkZgtmSR3NB0oRJfYQhTM_I.woff2',
  'assets/fonts/wlpogwHKFkZgtmSR3NB0oRJfajheK_Zt3Q.woff2',
  'assets/fonts/wlpogwHKFkZgtmSR3NB0oRJfajhfK_Zt3Q.woff2',
  'assets/fonts/wlpogwHKFkZgtmSR3NB0oRJfajhRK_Y.woff2',
  'assets/fonts/wlppgwHKFkZgtmSR3NB0oRJX1C1GA9NQ5LE.woff2',
  'assets/fonts/wlppgwHKFkZgtmSR3NB0oRJX1C1GAtNQ5LE.woff2',
  'assets/fonts/wlppgwHKFkZgtmSR3NB0oRJX1C1GDNNQ.woff2',
  'assets/fonts/wlppgwHKFkZgtmSR3NB0oRJXsCxGA9NQ5LE.woff2',
  'assets/fonts/wlppgwHKFkZgtmSR3NB0oRJXsCxGAtNQ5LE.woff2',
  'assets/fonts/wlppgwHKFkZgtmSR3NB0oRJXsCxGDNNQ.woff2',
  'assets/fonts/wlprgwHKFkZgtmSR3NB0oRJfajCOD-Nc_LV_fg.woff2',
  'assets/fonts/wlprgwHKFkZgtmSR3NB0oRJfajCOD-Nd_LV_fg.woff2',
  'assets/fonts/wlprgwHKFkZgtmSR3NB0oRJfajCOD-NS_LU.woff2',
  'favicon.svg',
  'assets/css/room.css',
  'assets/css/fonts.css',
  'assets/js/app.js',
  'assets/js/paginate.js',
  'assets/js/epub.js',
  'assets/js/pdfview.js',
  'assets/vendor/page-flip.browser.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      // Keep the last usable shell if the upgrade is interrupted.
      .then((cache) => cache.addAll(SHELL_ASSETS.map(url => new Request(url, {cache:'reload'}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            // Keep the (encrypted) page-layout cache the app manages itself.
            .filter((n) => n.startsWith('library-shell-') && n !== SHELL_CACHE)
            .map((n) => caches.delete(n))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Always try the network first for the version pointer so a rebuild is seen
  // as soon as the device is online; fall back to cache when offline.
  if (url.pathname.endsWith('/data/version.json')) {
    event.respondWith(
      fetch(request)
        .then(async (res) => {
          if (!res.ok) return (await caches.match(request)) || res;
          const copy = res.clone();
          await caches.open(DATA_CACHE).then((c) => c.put(request, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Full books: one encrypted file each, named by a content hash, so a name
  // never changes meaning — cache-first, kept across app updates.
  if (url.pathname.includes('/data/books/')) {
    event.respondWith(
      caches.open(DATA_CACHE).then(async (cache) => {
        const hit = await cache.match(request);
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) await cache.put(request, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }

  // The encrypted library: immutable per ?v= hash, so cache-first forever.
  if (url.pathname.endsWith('/data/library.json')) {
    event.respondWith(
      caches.open(DATA_CACHE).then(async (cache) => {
        const hit = await cache.match(request);
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) {
          // Preserve the last working blob when the phone is out of space.
          try { await cache.put(request,res.clone()); } catch { return res; }
          for (const key of await cache.keys()) {
            if (
              key.url.includes('/data/library.json') &&
              key.url !== request.url
            ) {
              await cache.delete(key);
            }
          }

        }
        return res;
      })
    );
    return;
  }

  // A release is installed as one unit. Never mix scripts from different releases.
  event.respondWith(caches.open(SHELL_CACHE).then(async cache => {
    const hit = await cache.match(request, {ignoreSearch:true});
    if (hit) return hit;
    const response = await fetch(request);
    if (response.ok && url.pathname.includes('/assets/')) await cache.put(request, response.clone());
    return response;
  }));
});
