// Service Worker: Meldungen anzeigen und eine Offline-Seite bereithalten.
// Angemeldete Seiten und API-Antworten werden nie gespeichert, nur die Dateien aus STATIC.
'use strict';

const CACHE = 'serien-push-v1';
const OFFLINE = '/offline.html';
const STATIC = [OFFLINE, '/style.css', '/app.js', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(STATIC.map((path) => new Request(path, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

async function staticFile(request, path) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE);
      await cache.put(path, response.clone());
    }
    return response;
  } catch {
    return (await caches.match(path)) ?? Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => (await caches.match(OFFLINE)) ?? Response.error()));
  } else if (STATIC.includes(url.pathname)) {
    event.respondWith(staticFile(request, url.pathname));
  }
});

// ---------------------------------------------------------------- Meldungen

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** Ziel nur auf der eigenen Seite; alles andere fuehrt zur Startseite. */
function ownUrl(value) {
  try {
    const url = new URL(text(value) || '/', self.location.origin);
    if (url.origin === self.location.origin) return url.href;
  } catch {
    // keine gueltige Adresse
  }
  return new URL('/', self.location.origin).href;
}

self.addEventListener('push', (event) => {
  // Chrome verlangt zu jedem Push eine sichtbare Meldung, auch wenn der Inhalt unbrauchbar ist
  let data = null;
  try {
    data = event.data?.json();
  } catch {
    // kein JSON
  }
  if (!data || typeof data !== 'object') data = {};
  const title = text(data.title);
  const tag = text(data.tag);
  const options = {
    body: text(data.body) || (title ? '' : 'Es gibt Neuigkeiten.'),
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    lang: 'de',
    data: { url: ownUrl(data.url) },
  };
  if (tag) Object.assign(options, { tag, renotify: tag === 'test' });
  if (Number.isFinite(data.ts) && data.ts > 0) options.timestamp = data.ts * 1000;
  event.waitUntil(self.registration.showNotification(title || 'Serien-Push', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = ownUrl(event.notification.data?.url);
  event.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter((client) => new URL(client.url).origin === self.location.origin);
    const client = open.find((c) => c.focused) ?? open.find((c) => c.visibilityState === 'visible') ?? open[0];
    if (client) {
      try {
        const focused = await client.focus();
        await focused.navigate(target); // auch bei gleicher Adresse: zeigt den neuen Stand
        return;
      } catch {
        // Fenster laesst sich nicht steuern: neu oeffnen
      }
    }
    await self.clients.openWindow(target);
  })());
});

/**
 * Der Browser hat das Abo ausgetauscht: neu abonnieren und dem Server melden. Das CSRF-Token steht nur in
 * einer angemeldeten Seite. Klappt es nicht (abgemeldet, offline), holt app.js es beim naechsten Oeffnen nach.
 */
async function renewSubscription(event) {
  const keyResponse = await fetch('/api/push/schluessel', { headers: { Accept: 'application/json' } });
  if (!keyResponse.ok) return;
  const { publicKey } = await keyResponse.json();
  if (!publicKey) return;
  const subscription = event.newSubscription ?? await self.registration.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: publicKey,
  });
  const page = await (await fetch('/konto')).text();
  const token = /<meta name="csrf-token" content="([A-Za-z0-9_-]+)">/.exec(page)?.[1];
  if (!token) return;
  const post = (path, body) => fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify(body),
  });
  await post('/api/push/abo', subscription.toJSON());
  const old = event.oldSubscription?.endpoint;
  if (old && old !== subscription.endpoint) await post('/api/push/abo/entfernen', { endpoint: old });
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(renewSubscription(event).catch(() => {}));
});
