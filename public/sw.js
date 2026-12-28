// Registered as /sw.js?v=<release>, so each release installs its own worker and
// cache, and activating it drops the files of older builds (#314).
const PREFIX = 'streetsweep-shell-';
const CACHE = PREFIX + (new URL(self.location.href).searchParams.get('v') || 'unversioned');
const SHELL = ['/manifest.webmanifest', '/icon.svg', '/apple-touch-icon.png'];
// Next puts a content hash in these URLs, so a good copy never goes stale.
const BUILD_FILES = '/_next/static/';
// On a weak connection, open the saved home page instead of waiting on the network (#351).
const HOME_TIMEOUT_MS = 3000;

// Map tiles outlive releases, so they get their own cache that activate never clears (#351).
// Viewed tiles only: the tile servers' usage policies forbid bulk downloads.
const TILE_CACHE = 'streetsweep-tiles-v1';
const TILE_HOSTS = ['tile.openstreetmap.org', 'tile-cyclosm.openstreetmap.fr', 'basemap.nationalmap.gov'];
const TILE_TIMEOUT_MS = 4000;
const MAX_TILES = 3000;
const TRIM_EVERY = 50;
let tilesSinceTrim = 0;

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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Network first. With waitMs, a saved copy is used once the network has taken that long;
// the network answer still lands in the cache for next time when onFresh is given.
async function networkFirst(event, fallback, { cacheName = CACHE, waitMs, onFresh } = {}) {
    const cache = await caches.open(cacheName);
    const network = fetch(event.request);
    network.catch(() => { /* answered from the cache below */ });
    if (onFresh) event.waitUntil(network.then((res) => (res.ok ? onFresh(cache, res.clone()) : undefined)).catch(() => { /* offline or storage full */ }));
    try {
        if (!waitMs) return await network;
        return (await Promise.race([network, delay(waitMs).then(() => cache.match(fallback))])) || await network;
    } catch (e) {
        const hit = await cache.match(fallback);
        if (hit) return hit;
        throw e;
    }
}

function isTile(url) {
    return TILE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith('.' + host));
}

async function saveTile(request, cache, res) {
    await cache.put(request, res);
    if (++tilesSinceTrim < TRIM_EVERY) return;
    tilesSinceTrim = 0;
    const keys = await cache.keys();
    // Oldest first, as keys() lists them in the order they were saved.
    await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_TILES)).map((k) => cache.delete(k)));
}

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);

    if (req.method !== 'GET') return;
    if (url.origin !== self.location.origin) {
        if (isTile(url)) event.respondWith(networkFirst(event, req, { cacheName: TILE_CACHE, waitMs: TILE_TIMEOUT_MS, onFresh: (cache, res) => saveTile(req, cache, res) }));
        // Everything else cross-origin (Overpass, Strava) goes straight to the network.
        return;
    }
    if (url.pathname.startsWith('/api/')) return;

    // Only the home page falls back early: other pages (sign-in among them) must not turn into it.
    if (req.mode === 'navigate') event.respondWith(networkFirst(event, '/', { waitMs: url.pathname === '/' ? HOME_TIMEOUT_MS : undefined }));
    else if (url.pathname.startsWith(BUILD_FILES)) event.respondWith(buildFile(event));
    else if (SHELL.includes(url.pathname)) event.respondWith(networkFirst(event, url.pathname));
});
