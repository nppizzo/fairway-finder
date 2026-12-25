/* Service worker: makes the app shell (and Leaflet) work offline. API calls are never intercepted. */
const VERSION = 'ff-v2';
const SHELL = [
  './', 'index.html', 'css/styles.css', 'js/config.js', 'js/util.js', 'js/store.js', 'js/geo.js', 'js/providers.js', 'js/app.js',
  'manifest.webmanifest', 'icons/icon.svg',
];
const CDN = ['https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then(async (c) => {
    await c.addAll(SHELL);
    await Promise.all(CDN.map((u) => c.add(new Request(u, { mode: 'cors' })).catch(() => {})));
  }).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const isCdn = CDN.includes(req.url);
  if (!sameOrigin && !isCdn) return; // APIs & map tiles go straight to the network

  if (isCdn) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
    return;
  }
  // same-origin: network first (so updates & fresh data/teetimes.json arrive), fall back to cache offline
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then((hit) => hit || caches.match('index.html')))
  );
});
