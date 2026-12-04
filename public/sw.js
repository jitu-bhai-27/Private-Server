const CACHE_NAME = 'private-server-static-v16';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.json',
  '/vendor/lucide.min.js',
  '/vendor/nacl-fast.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).catch(err => console.log('SW cache skip:', err))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Never cache API calls or file downloads/streams
  if (event.request.url.includes('/api/')) {
    return;
  }

  // [OPT] Third-party libs & icons never change: serve instantly from cache, refresh quietly in background
  if (event.request.method === 'GET' && /^\/(vendor|icons)\//.test(new URL(event.request.url).pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const net = fetch(event.request).then((r) => {
          if (r && r.status === 200) { const c = r.clone(); caches.open(CACHE_NAME).then(cache => cache.put(event.request, c)).catch(() => {}); }
          return r;
        }).catch(() => cached);
        return cached || net;
      })
    );
    return;
  }

  // Network-first so branding & security updates apply immediately
  event.respondWith(
    fetch(event.request).then((networkResponse) => {
      if (networkResponse && networkResponse.status === 200 && event.request.method === 'GET') {
        const cloned = networkResponse.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, cloned)).catch(() => {});
      }
      return networkResponse;
    }).catch(() => caches.match(event.request).then(r => r || caches.match('/index.html')))
  );
});
