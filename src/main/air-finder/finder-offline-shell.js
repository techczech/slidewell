// The server prefixes the version and exact asset paths. Never intercept or cache API responses.
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(
    ASSETS.map((path) => new Request(path, { cache: 'reload', redirect: 'error' }))
  )))
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('slidewell-finder-shell-') && name !== CACHE_NAME) await caches.delete(name)
    }
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search ||
      !ASSETS.includes(url.pathname)) return
  event.respondWith(caches.open(CACHE_NAME).then(async (cache) =>
    (await cache.match(url.pathname)) ?? fetch(event.request)))
})
