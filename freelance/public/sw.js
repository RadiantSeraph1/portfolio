// Caches only the font, icon and offline page. Pages, documents and money are always fetched live and never stored.
// "/offline", not "/offline.html": Cloudflare redirects the latter, and browsers refuse a redirected page here.
const CACHE = "shell-2", SHELL = ["/offline", "/fonts/onest.woff2", "/icons/icon.svg", "/offline.css"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  if (e.request.mode === "navigate") return e.respondWith(fetch(e.request).catch(() => caches.match("/offline")));
  if (SHELL.includes(new URL(e.request.url).pathname)) e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
});
self.addEventListener("push", (e) => {
  const { title = "Something needs you", path = "/" } = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(title, { icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", tag: path, data: { path } }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data.path, self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((w) => (w[0] ? w[0].focus().then((c) => c.navigate(url)) : self.clients.openWindow(url))));
});
