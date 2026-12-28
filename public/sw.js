// Registered as /sw.js?v=<release>, so each release installs its own worker and
// cache, and activating it drops the files of older builds (#314).
const PREFIX = 'streetsweep-shell-';
const CACHE = PREFIX + (new URL(self.location.href).searchParams.get('v') || 'unversioned');
const SHELL = ['/manifest.webmanifest', '/icon.svg', '/apple-touch-icon.png'];
// Next puts a content hash in these URLs, so a good copy never goes stale.
const BUILD_FILES = '/_next/static/';

// The offline page and the build files it loads, taken from the same response so they match.
async function cacheHomePage(cache) {
    const res = await fetch('/', { cache: 'reload' });
    if (!res.ok) return;
    const html = await res.clone().text();
    const files = new Set(html.match(/\/_next\/static\/[^"'\\\s<>]+/g));
    await Promise.allSettled([...files].map((f) => cache.add(f)));
    await cache.put('/', res);
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE)
            .then((c) => Promise.allSettled([cacheHomePage(c), ...SHELL.map((u) => c.add(u))]))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

async function buildFile(event) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(event.request);
    if (hit) return hit;
    const res = await fetch(event.request);
    if (res.ok) event.waitUntil(cache.put(event.request, res.clone()).catch(() => { /* storage full */ }));
    return res;
}

async function networkFirst(request, fallback) {
    try {
        return await fetch(request);
    } catch (e) {
        const hit = await (await caches.open(CACHE)).match(fallback);
        if (hit) return hit;
        throw e;
    }
}

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);

    // Everything not handled below goes straight to the network, including API
    // calls and anything cross-origin (Overpass, Strava, tiles).
    if (url.origin !== self.location.origin || req.method !== 'GET') return;
    if (url.pathname.startsWith('/api/')) return;

    if (req.mode === 'navigate') event.respondWith(networkFirst(req, '/'));
    else if (url.pathname.startsWith(BUILD_FILES)) event.respondWith(buildFile(event));
    else if (SHELL.includes(url.pathname)) event.respondWith(networkFirst(req, url.pathname));
});
