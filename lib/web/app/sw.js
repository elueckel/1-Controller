// VERSION is replaced at serve time (sha256 over all app files), so any change installs a fresh cache.
const VERSION = '__VERSION__';
const CACHE = `ac-v2-${VERSION}`; // v2: the shell gained i18n, icons and help; older caches are dropped on activate
// i18n, icons and help are in the shell so language and help work offline (app.mjs imports the catalogue and help-index on demand)
const SHELL = ['/', '/app.css', '/app.mjs', '/vm.mjs', '/views.mjs', '/i18n.mjs', '/i18n-de.mjs', '/i18n-en.mjs', '/icons.mjs', '/help-index.mjs', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon.svg'];

self.addEventListener('install', (e) => {
  // one URL at a time, so a single failure cannot abort the whole install (addAll is all-or-nothing)
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return; // API: always network
  if (url.pathname.startsWith('/dashboard') || url.pathname.startsWith('/app/')) return; // the dashboard is not part of the app shell: never cached, never stored as '/'
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((r) => { if (r.ok) caches.open(CACHE).then((c) => c.put('/', r.clone())); return r; })
      .catch(() => caches.match('/'))); // offline: cached shell, the app shows 'Hub not reachable, retrying'
    return;
  }
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((r) => {
    if (r.ok) caches.open(CACHE).then((c) => c.put(req, r.clone()));
    return r;
  })));
});

// ---- Web Push. A classic script: it cannot import vm.mjs, so the base64url helper is repeated here.
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
// Same-origin URLs only; anything else opens the app root.
const target = (u) => { try { const t = new URL(String(u || '/'), self.location.origin); return t.origin === self.location.origin ? t : new URL('/', self.location.origin); } catch { return new URL('/', self.location.origin); } };

self.addEventListener('push', (e) => {
  let d;
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  if (!d || typeof d !== 'object') d = {};
  // app icon badge from the server's unread count (integer; needs iOS 16.4+ Home Screen app or a supporting browser)
  const badge = Promise.resolve().then(() => {
    const nv = self.navigator;
    if (!Number.isInteger(d.unread) || d.unread < 0 || !nv) return;
    if (d.unread > 0 && nv.setAppBadge) return nv.setAppBadge(d.unread);
    if (d.unread === 0 && nv.clearAppBadge) return nv.clearAppBadge();
  }).catch(() => {});
  // always show something: iOS revokes subscriptions that receive silent pushes
  e.waitUntil(Promise.all([badge, self.registration.showNotification(String(d.title || '1 Controller').slice(0, 120), {
    body: String(d.body || '').slice(0, 1000),
    tag: typeof d.tag === 'string' && d.tag ? d.tag.slice(0, 64) : undefined,
    renotify: typeof d.tag === 'string' && d.tag.length > 0,
    icon: '/icons/icon-192.png',
    data: { url: target(d.url).href },
  })]));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = target(e.notification.data && e.notification.data.url);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const w = list.find((c) => new URL(c.url).origin === self.location.origin);
    if (w) { if (url.hash) w.postMessage({ type: 'route', hash: url.hash }); return w.focus().catch(() => {}); }
    return self.clients.openWindow(url.href);
  }));
});

// The push service rotated the subscription: register the new one for the same session. Needs the session cookie.
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    const r = await fetch('/api/v1/app/push/status', { credentials: 'same-origin' });
    if (!r.ok) return;
    const { publicKey } = await r.json();
    const sub = e.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) });
    await fetch('/api/v1/app/push/subscribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON(), replaces: e.oldSubscription && e.oldSubscription.endpoint }) });
  })().catch(() => {}));
});
