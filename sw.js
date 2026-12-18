// JARVIS service worker — network-only.
// The old cache-first worker could keep serving stale HTML/JS after an update,
// which made the app show an old screen (no login UI). This version never
// serves stale files: every request goes to the network, so a deploy is live
// immediately. The worker still exists so the app stays installable as a PWA.
const BUILD = 'jarvis-netonly-2026-12-18-09';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'BUILD') {
    e.source && e.source.postMessage({ type: 'BUILD', build: BUILD });
  }
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== location.origin) return; // let API/CDN requests pass through

  // Network only; no cache writes, no stale responses.
  // 'no-store' also skips the HTTP cache so a new deploy is visible at once.
  e.respondWith(
    fetch(req, { cache: 'no-store' })
      .catch(() => new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } }))
  );
});
