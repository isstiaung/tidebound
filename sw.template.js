// Offline support. At build time, vite.config.ts fills in the precache list
// with every file the game needs (hashed JS, CSS, fonts) and the version with
// a hash of that list, so the first visit caches everything and each deploy
// gets a fresh cache.
const CACHE = 'tidebound-__VERSION__';
const PRECACHE = __PRECACHE__;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // Cache pages without their query string, so links with tracking
    // parameters (?fbclid=..., ?utm_source=...) don't each add a copy.
    const key = new URL(req.url);
    key.search = '';
    key.hash = '';
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(key.href, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(key.href, { ignoreVary: true }).then((r) => r || caches.match('./index.html', { ignoreVary: true })),
        ),
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreVary: true }).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
