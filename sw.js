/**
 * Eat.in (KodadEats) - Service Worker for PWA
 * Never caches /api/, /socket.io/, or private portals
 */

const CACHE_NAME = 'kodadeats-v16';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './captain.html',
  './restaurant.html',
  './install.html',
  './privacy.html',
  './data.js',
  './realtime-sync.js',
  './qr-engine.js',
  './manifest.json',
  './eat-in-install-qr.png',
  './eat-in-qr-poster.png',
  './icon-192.png?v=15',
  './icon-512.png?v=15',
  './eat-in-mark.png?v=15',
  './icon-192.png',
  './icon-512.png',
  './eat-in-mark.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE).catch(() => {});
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url || '';
  if (url.includes('/api/') || url.includes('/socket.io/') || url.includes('hq-kodad') || event.request.method !== 'GET') {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => response)
      .catch(() => caches.match(event.request))
  );
});
