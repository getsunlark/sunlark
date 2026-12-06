const CACHE_NAME = 'sunlark-portal-static-v2';
const STATIC_ASSETS = ['/assets/sunlark-icon.svg', '/assets/sunlark-icon-192.png', '/manifest-portal.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never cache API calls, auth endpoints, or kiosk routes
  if (
    event.request.method !== 'GET' ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/kiosk')
  ) {
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => cached || fetch(event.request))
    );
    return;
  }

  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(
          '<!doctype html><html><body style="font-family:system-ui;padding:2rem;text-align:center;background:#FDFBF6;color:#0F4C5C"><h2>You are offline</h2><p>Please reconnect to view live attendance and billing records.</p></body></html>',
          { headers: { 'Content-Type': 'text/html' } }
        )
    )
  );
});
