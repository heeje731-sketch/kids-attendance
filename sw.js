self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => self.clients.claim());
self.addEventListener('fetch', e => {
  // 단순 통과(네트워크 우선) — PWA 설치 조건을 맞추기 위한 최소 서비스워커
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
