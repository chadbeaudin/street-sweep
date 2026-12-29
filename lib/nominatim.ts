import { prisma } from './prisma';
import { placeBucketKey } from './stats';
import { outcomeForResponse, recordCacheLookup, recordExternalBreaker, recordExternalCall } from './metrics';

const PUBLIC_NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';
const USER_AGENT = 'StreetSweep/1.0 (https://github.com/chadbeaudin/street-sweep)';
const MIN_GAP_MS = 1100; // Nominatim TOS: max 1 req/sec
const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL = 1000 * 60 * 60 * 24 * 30; // 30 days
const SELF_HOSTED_COOLDOWN_MS = 60_000;
const REVERSE_CACHE_MAX = 10_000;
const POLYGON_CACHE_MAX = 2_000;

let selfHostedCooldownUntil = 0;

function selfHostedBase(): string | null {
    const raw = process.env.NOMINATIM_URL?.trim();
    return raw ? raw.replace(/\/+$/, '') : null;
}

// Mutex chain for public Nominatim only: each rate-limited fetch awaits the
// previous slot's release before its own fires (max 1 req/sec per TOS).
let rateLimitChain: Promise<void> = Promise.resolve();
async function rateLimit(): Promise<void> {
    const myTurn = rateLimitChain;
    rateLimitChain = (async () => {
        await myTurn;
        await new Promise<void>(r => setTimeout(r, MIN_GAP_MS));
    })();
    await myTurn;
}

async function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        recordExternalCall('nominatim', outcomeForResponse(res));
        return res;
    } catch (e) {
        recordExternalCall('nominatim', 'error');
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

// Tries self-hosted NOMINATIM_URL first (no 1.1s rate-limit wait) when set and
// not cooling down, falling back to public Nominatim with the 1 req/sec mutex (#266).
async function fetchNominatim(pathAndQuery: string, signal?: AbortSignal): Promise<Response | null> {
    const selfBase = selfHostedBase();
    if (selfBase && Date.now() >= selfHostedCooldownUntil) {
        if (signal?.aborted) return null;
        try {
            const res = await fetchWithTimeout(`${selfBase}${pathAndQuery}`, { headers: { 'User-Agent': USER_AGENT } });
            if (res.status < 500) return res;
            selfHostedCooldownUntil = Date.now() + SELF_HOSTED_COOLDOWN_MS;
            recordExternalBreaker('nominatim');
        } catch {
            selfHostedCooldownUntil = Date.now() + SELF_HOSTED_COOLDOWN_MS;
            recordExternalBreaker('nominatim');
        }
    }

    await rateLimit();
    if (signal?.aborted) return null;
    return fetchWithTimeout(`${PUBLIC_NOMINATIM_BASE}${pathAndQuery}`, { headers: { 'User-Agent': USER_AGENT } });
}

interface ReverseResult {
    city: string | null;
    county: string | null;
    state: string | null;
    country: string | null;
}

interface CityPolygon {
    name: string;
    polygon: [number, number][]; // [[lat, lon], ...]
    bbox: { south: number; west: number; north: number; east: number };
}

const REVERSE_CACHE = new Map<string, ReverseResult>();
const POLYGON_CACHE = new Map<string, CityPolygon | null>();
const IN_FLIGHT_REVERSE = new Map<string, Promise<ReverseResult>>();
const IN_FLIGHT_POLYGON = new Map<string, Promise<CityPolygon | null>>();

function setBounded<T>(cache: Map<string, T>, max: number, key: string, value: T) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > max) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
    }
}

export function clearNominatimCache() {
    REVERSE_CACHE.clear();
    POLYGON_CACHE.clear();
    IN_FLIGHT_REVERSE.clear();
    IN_FLIGHT_POLYGON.clear();
    selfHostedCooldownUntil = 0;
}

// Quantize lat/lon to ~5km grid so nearby activity centroids share a single
// reverse-geocode lookup. City attribution at this resolution is plenty accurate
// and keeps Nominatim's 1-req/sec limit from dominating the stats endpoint.
const reverseKey = placeBucketKey;

// Reverse-geocode results are stable, so persist them in Postgres keyed by the
// 5km bucket. This survives server restarts and serverless cold starts — without
// it, every cold start re-geocodes every bucket and trips Nominatim's rate limit.
async function readGeocodeCache(key: string): Promise<ReverseResult | null> {
    try {
        const row = await prisma.geocodeCache.findUnique({ where: { key } });
        if (!row) return null;
        if (Date.now() - row.fetchedAt.getTime() > CACHE_TTL) {
            await prisma.geocodeCache.delete({ where: { key } }).catch(() => {});
            return null;
        }
        return row.result as unknown as ReverseResult;
    } catch {
        return null; // best-effort — fall through to the network on any DB issue
    }
}

async function writeGeocodeCache(key: string, result: ReverseResult): Promise<void> {
    try {
        await prisma.geocodeCache.upsert({
            where: { key },
            create: { key, result: result as any, fetchedAt: new Date() },
            update: { result: result as any, fetchedAt: new Date() },
        });
    } catch {
        // best-effort — a failed cache write just means we re-fetch next time
    }
}

export async function reverseGeocode(lat: number, lon: number): Promise<ReverseResult> {
    const key = reverseKey(lat, lon);
    const cached = REVERSE_CACHE.get(key);
    if (cached) {
        recordCacheLookup('geocode', 'memory');
        return cached;
    }

    const inFlight = IN_FLIGHT_REVERSE.get(key);
    if (inFlight) return inFlight;

    const promise = (async () => {
        try {
            const dbHit = await readGeocodeCache(key);
            if (dbHit) {
                recordCacheLookup('geocode', 'db');
                setBounded(REVERSE_CACHE, REVERSE_CACHE_MAX, key, dbHit);
                return dbHit;
            }
            recordCacheLookup('geocode', 'miss');

            // accept-language=en so place names come back in English (e.g. "Germany",
            // not "Deutschland") for the stats drill-down lists.
            const res = await fetchNominatim(`/reverse?lat=${lat}&lon=${lon}&format=json&zoom=10&addressdetails=1&accept-language=en`);
            if (!res) throw new Error('Nominatim request aborted');

            if (!res.ok) {
                // Don't cache 429 — we want to retry on the next request after backoff.
                // A 5xx is an outage, so it's retried too. Other 4xx are permanent (bad coord, etc) — cache empty.
                if (res.status !== 429 && res.status < 500) {
                    const empty: ReverseResult = { city: null, county: null, state: null, country: null };
                    setBounded(REVERSE_CACHE, REVERSE_CACHE_MAX, key, empty);
                    return empty;
                }
                throw new Error(res.status === 429 ? 'Nominatim 429 (rate-limited)' : `Nominatim ${res.status}`);
            }
            const data = await res.json();
            const addr = data.address || {};
            const result: ReverseResult = {
                city: addr.city || addr.town || addr.village || addr.hamlet || addr.municipality || null,
                county: addr.county || addr.district || null,
                state: addr.state || addr.region || null,
                country: addr.country || null
            };
            setBounded(REVERSE_CACHE, REVERSE_CACHE_MAX, key, result);
            await writeGeocodeCache(key, result);
            return result;
        } finally {
            IN_FLIGHT_REVERSE.delete(key);
        }
    })();

    IN_FLIGHT_REVERSE.set(key, promise);
    return promise;
}

export async function searchCityPolygon(name: string, state: string | null, country: string | null): Promise<CityPolygon | null> {
    const qParts = [name, state, country].filter(Boolean) as string[];
    const cacheKey = qParts.join('|').toLowerCase();
    if (POLYGON_CACHE.has(cacheKey)) return POLYGON_CACHE.get(cacheKey) ?? null;

    const inFlight = IN_FLIGHT_POLYGON.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = (async () => {
        try {
            const q = encodeURIComponent(qParts.join(', '));
            const res = await fetchNominatim(`/search?q=${q}&format=json&polygon_geojson=1&limit=1&featuretype=city&accept-language=en`);
            if (!res) return null;
            if (!res.ok) {
                if (res.status === 429) throw new Error('Nominatim 429 (rate-limited)');
                if (res.status >= 500) throw new Error(`Nominatim ${res.status}`);
                setBounded(POLYGON_CACHE, POLYGON_CACHE_MAX, cacheKey, null);
                return null;
            }
            const arr = await res.json();
            if (!arr || arr.length === 0) { setBounded(POLYGON_CACHE, POLYGON_CACHE_MAX, cacheKey, null); return null; }
            const top = arr[0];
            const bb = top.boundingbox; // [south, north, west, east] as strings
            const bbox = {
                south: parseFloat(bb[0]),
                north: parseFloat(bb[1]),
                west: parseFloat(bb[2]),
                east: parseFloat(bb[3])
            };
            const geom = top.geojson;
            let polygon: [number, number][] = [];
            if (geom?.type === 'Polygon') {
                polygon = geom.coordinates[0].map((p: [number, number]) => [p[1], p[0]] as [number, number]);
            } else if (geom?.type === 'MultiPolygon') {
                // Use the largest ring by vertex count as a reasonable approximation
                let best: [number, number][] = [];
                for (const poly of geom.coordinates) {
                    const ring = poly[0];
                    if (ring.length > best.length) best = ring;
                }
                polygon = best.map((p: [number, number]) => [p[1], p[0]] as [number, number]);
            } else {
                // No polygon available — fall back to bbox corners
                polygon = [
                    [bbox.south, bbox.west],
                    [bbox.south, bbox.east],
                    [bbox.north, bbox.east],
                    [bbox.north, bbox.west],
                    [bbox.south, bbox.west]
                ];
            }
            const result: CityPolygon = { name, polygon, bbox };
            setBounded(POLYGON_CACHE, POLYGON_CACHE_MAX, cacheKey, result);
            return result;
        } finally {
            IN_FLIGHT_POLYGON.delete(cacheKey);
        }
    })();

    IN_FLIGHT_POLYGON.set(cacheKey, promise);
    return promise;
}

interface GeocodeResult {
    lat: number;
    lon: number;
    label: string;
}

// Forward geocode: return up to `limit` candidate matches for a free-text query.
// Used for the start-point address autocomplete (#30/#53).
// Searches are first limited to this far around `near` (about 70 miles each way), so
// "Grand Blvd" finds the one in the rider's town before same-named streets elsewhere.
// Nominatim's soft viewbox bias barely changes the order, so it's a hard bound.
const NEARBY_LAT_DEG = 1;

async function searchAddressesIn(q: string, limit: number, viewbox: string | undefined, signal: AbortSignal | undefined): Promise<GeocodeResult[]> {
    const area = viewbox ? `&viewbox=${viewbox}&bounded=1` : '';
    const res = await fetchNominatim(`/search?q=${encodeURIComponent(q)}&format=json&limit=${Math.min(10, Math.max(1, limit))}&accept-language=en${area}`, signal);
    if (!res) return [];
    if (!res.ok) {
        if (res.status === 429) throw new Error('Nominatim 429 (rate-limited)');
        return [];
    }
    const arr = await res.json();
    if (!Array.isArray(arr)) return [];
    return arr
        .map((r: any) => ({ lat: parseFloat(r.lat), lon: parseFloat(r.lon), label: r.display_name ?? q }))
        .filter((r: GeocodeResult) => isFinite(r.lat) && isFinite(r.lon));
}

// Matches near `near` (the map the rider is looking at) when there are any; otherwise
// anywhere, so typing another town's name still finds it.
export async function searchAddresses(query: string, limit = 5, near?: { lat: number; lon: number }, signal?: AbortSignal): Promise<GeocodeResult[]> {
    const q = query.trim();
    if (!q) return [];
    if (near) {
        const lonDeg = NEARBY_LAT_DEG / Math.max(0.2, Math.cos(near.lat * Math.PI / 180));
        const viewbox = [near.lon - lonDeg, near.lat + NEARBY_LAT_DEG, near.lon + lonDeg, near.lat - NEARBY_LAT_DEG].map(n => n.toFixed(4)).join(',');
        const nearby = await searchAddressesIn(q, limit, viewbox, signal);
        if (nearby.length > 0 || signal?.aborted) return nearby;
    }
    return searchAddressesIn(q, limit, undefined, signal);
}

// Street address for a point (the start point picked on the map, #30).
export async function reverseAddress(lat: number, lon: number): Promise<string | null> {
    const res = await fetchNominatim(`/reverse?lat=${lat}&lon=${lon}&format=json&zoom=18&accept-language=en`);
    if (!res) return null;
    if (!res.ok) {
        if (res.status === 429) throw new Error('Nominatim 429 (rate-limited)');
        return null;
    }
    const data = await res.json();
    return typeof data?.display_name === 'string' ? data.display_name : null;
}

// Single best match (convenience wrapper).
export async function geocodeAddress(query: string): Promise<GeocodeResult | null> {
    const [first] = await searchAddresses(query, 1);
    return first ?? null;
}
