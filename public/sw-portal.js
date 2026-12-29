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

function resolveSafeSameOriginUrl(rawTarget) {
  const fallback = new URL('/portal', self.location.origin);
  if (typeof rawTarget !== 'string') return fallback;
  const trimmed = rawTarget.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return fallback;
  if (trimmed.startsWith('//')) return fallback;
  try {
    const parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin !== self.location.origin) return fallback;
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

self.addEventListener('push', (event) => {
  let payload = null;
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        const text = event.data.text();
        payload = text ? { title: 'Sunlark', body: text } : null;
      } catch {
        payload = null;
      }
    }
  }

  // Support both Safari 18.4+ Declarative Web Push ({ web_push: 8030, notification: {...} })
  // and standard flat payloads ({ title, body, url }).
  const isDeclarative =
    payload &&
    typeof payload === 'object' &&
    payload.web_push === 8030 &&
    payload.notification &&
    typeof payload.notification === 'object';

  const source = isDeclarative ? payload.notification : payload && typeof payload === 'object' ? payload : {};
  const title = typeof source.title === 'string' && source.title.trim() ? source.title.trim() : 'Sunlark';
  const body = typeof source.body === 'string' ? source.body : '';
  const targetUrl = resolveSafeSameOriginUrl(source.navigate || source.url || '/portal');
  const options = {
    body,
    icon: '/assets/sunlark-icon-192.png',
    badge: '/assets/sunlark-icon-192.png',
    data: { url: targetUrl.pathname + targetUrl.search + targetUrl.hash },
  };
  if (typeof source.tag === 'string' && source.tag.trim()) {
    options.tag = source.tag.trim();
  }
  if (typeof source.silent === 'boolean') {
    options.silent = source.silent;
  }

  const tasks = [self.registration.showNotification(title, options)];
  if (typeof source.app_badge === 'number' && self.navigator && typeof self.navigator.setAppBadge === 'function') {
    tasks.push(self.navigator.setAppBadge(source.app_badge).catch(() => {}));
  }
  event.waitUntil(Promise.all(tasks));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = resolveSafeSameOriginUrl(event.notification && event.notification.data && event.notification.data.url);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        try {
          if (new URL(client.url).origin === self.location.origin) {
            const navigatePromise =
              typeof client.navigate === 'function' && client.url !== targetUrl.href
                ? client.navigate(targetUrl.href).catch(() => client)
                : Promise.resolve(client);
            return navigatePromise.then((c) => (c && typeof c.focus === 'function' ? c.focus() : undefined));
          }
        } catch {
          // Ignore malformed client URL
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl.href);
      }
      return undefined;
    })
  );
});
