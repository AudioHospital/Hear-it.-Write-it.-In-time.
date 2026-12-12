/* Audio Hospital service worker: offline app shell. Works at the site root or under /repo-name/.
   Never caches the transcription API (audio, jobs, exports). */
const CACHE = "ah-shell-v3";
const SCOPE = self.registration.scope;
const u = (p) => new URL(p, SCOPE).href;
const SHELL = ["./", "styles.css", "app.js", "local.js", "worker.js", "manifest.webmanifest", "favicon.svg", "icon-192.png", "icon-512.png"].map(u);

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.includes("/api/")) return;
  const key = req.mode === "navigate" ? u("./") : req;
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
      return res;
    }).catch(() => caches.match(key).then((r) => r || Response.error())));
});
