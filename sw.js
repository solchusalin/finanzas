// Service worker: permite abrir la app sin conexión.
// Estrategia "primero la red": si hay internet siempre trae la versión nueva;
// si no hay, usa la última copia guardada. Los datos (Supabase) no se cachean acá.
const CACHE = 'finanzas-v1';
const SHELL = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/store.js', 'js/config.js',
  'icons/icon-192.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  const url = new URL(req.url);
  // Solo archivos de la app y la librería de Supabase; nunca las llamadas a la API.
  const isApp = url.origin === location.origin;
  const isLib = url.hostname === 'cdn.jsdelivr.net';
  if (req.method !== 'GET' || !(isApp || isLib)) return;
  ev.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true })),
  );
});
