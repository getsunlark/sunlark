const KIOSK_CACHE = 'sunlark-kiosk-static-v2';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(KIOSK_CACHE)
      .then((c) => c.addAll(['/assets/sunlark-icon.svg', '/assets/sunlark-icon-192.png', '/kiosk/manifest.webmanifest']))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== KIOSK_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Strictly never cache kiosk API or auth calls
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request) || new Response('Kiosk offline — reconnect to check in.', { status: 503 }))
  );
});
