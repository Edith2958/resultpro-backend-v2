// v2: pages are now fetched from the network first (so a new version of a page or
// script is picked up as soon as you are online) and the cache is only the offline
// fallback. The old version served cached pages first, so users kept seeing outdated
// screens after every update. Bumping the name below clears the old cache.
const CACHE_NAME = 'resultpro-v2';
const ASSETS = [
  '/gateway',
  '/student',
  '/teacher',
  '/form-teacher',
  '/exam-office',
  '/result-slip.js',
  '/auth-client.js',
  '/manifest.json'
];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  // Never cache API requests (always fetch fresh data)
  if (e.request.url.includes('/api/')) return;

  e.respondWith(
    fetch(e.request)
      .then((response) => {
        if (response && response.ok && new URL(e.request.url).origin === self.location.origin) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(e.request))
  );
});
