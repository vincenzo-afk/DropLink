/**
 * sw.js
 * -----
 * Makes DropLink installable and lets the app shell open without a network.
 * Pages, scripts and styles are fetched from the network first (so updates
 * arrive at once) and the cached copy is used only when offline. Nothing a
 * user sends or receives is ever cached: signaling (/ws), /config and
 * /health are never touched, and transfers never pass through here.
 */
const CACHE = 'droplink-shell-v1';
const SHELL = [
  './', 'index.html', 'room.html', 'css/style.css', 'manifest.webmanifest', 'assets/logo.svg', 'assets/icon-192.png',
  'js/settings.js', 'js/privacy-center.js', 'js/i18n.js', 'js/ux.js', 'js/theme.js', 'js/app.js', 'js/secure.js',
  'js/privacy.js', 'js/sha256.js', 'js/transfer.js', 'js/webrtc.js', 'js/files-ui.js', 'js/chat.js', 'js/media.js',
  'js/netdiag.js', 'js/room.js', 'vendor/qrcode.min.js', 'vendor/fonts/inter.woff2', 'vendor/fonts/jetbrains-mono.woff2',
];
const NEVER = /\/(ws|config|health)$/;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || NEVER.test(url.pathname)) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html')))
  );
});
