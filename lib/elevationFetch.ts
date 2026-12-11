// Server-only: fetching elevations from the providers. The profile math is in
// lib/elevation.ts, which the browser also imports.
import crypto from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import { haversineM } from './geometry';
import { recordExternalBreaker, recordExternalCall } from './metrics';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const ELEVATION_SHARD_DEG = 0.1; // ~11km shard files on disk
const MAX_SHARD_FILES = 500;
const SHARD_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
let lastShardSweepAt = 0;

function elevationCacheDir(): string | null {
    if (process.env.ELEVATION_CACHE_DIR) return process.env.ELEVATION_CACHE_DIR;
    if (process.env.NODE_ENV === 'test') return null;
    return path.join(process.cwd(), '.cache', 'elevation');
}

function shardNameFor(metric: string, lat: number, lon: number): string {
    const sy = Math.floor(lat / ELEVATION_SHARD_DEG);
    const sx = Math.floor(lon / ELEVATION_SHARD_DEG);
    return `${metric}_${sy}_${sx}.json.gz`;
}

async function readElevationShard(dir: string, fileName: string): Promise<Record<string, number>> {
    try {
        const raw = await fs.readFile(path.join(dir, fileName));
        return JSON.parse((await gunzip(raw)).toString('utf8')) as Record<string, number>;
    } catch {
        return {};
    }
}

async function writeElevationShard(dir: string, fileName: string, updates: Record<string, number>): Promise<void> {
    try {
        await fs.mkdir(dir, { recursive: true });
        const existing = await readElevationShard(dir, fileName);
        const merged = { ...existing, ...updates };
        const file = path.join(dir, fileName);
        const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, await gzip(Buffer.from(JSON.stringify(merged), 'utf8')));
        await fs.rename(tmp, file);

        const now = Date.now();
        if (now - lastShardSweepAt >= SHARD_SWEEP_INTERVAL_MS) {
            lastShardSweepAt = now;
            void sweepElevationShards(dir);
        }
    } catch {
        // Disk cache is best-effort
    }
}

async function sweepElevationShards(dir: string): Promise<void> {
    try {
        const names = (await fs.readdir(dir)).filter(n => n.endsWith('.json.gz'));
        if (names.length <= MAX_SHARD_FILES) return;
        const stats = await Promise.all(
            names.map(async n => {
                const full = path.join(dir, n);
                const st = await fs.stat(full).catch(() => null);
                return st ? { full, mtimeMs: st.mtimeMs } : null;
            })
        );
        const valid = stats.filter((s): s is { full: string; mtimeMs: number } => s !== null)
            .sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (let i = 0; i < valid.length - MAX_SHARD_FILES; i++) {
            await fs.unlink(valid[i].full).catch(() => {});
        }
    } catch {
        // Ignore sweep errors
    }
}

const METERS_PER_MILE = 1609.344;
const FETCH_TIMEOUT_MS = 15_000;
const BREAKER_COOLDOWN_MS = 60_000;

const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;

interface ElevationProvider {
    name: string;
    metric: string;
    batchSize: number;
    selfHosted?: boolean; // skips the inter-batch throttling delay meant for shared public APIs
    fetch(lats: string[], lons: string[]): Promise<number[]>;
}

// Self-hosted Open Topo Data instance (no rate limits) — see lib/overpass.ts
// for the same OVERPASS_URL pattern. Only serves copernicus90 (90m); falls
// through to Open-Meteo if the box is unreachable.
const OPEN_TOPO_URL = process.env.OPEN_TOPO_URL || 'https://opentopodata.bigtimber.cloud';

const OpenMeteoProvider: ElevationProvider = {
    name: 'Open-Meteo',
    metric: 'open_meteo',
    batchSize: 500, // Open-Meteo supports up to 5000 per request
    async fetch(lats, lons) {
        const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lons.join(',')}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!data.elevation) throw new Error('Malformed response');
        return data.elevation;
    }
};

function openTopoBatchSize(): number {
    const parsed = Number(process.env.OPEN_TOPO_BATCH_SIZE);
    return Number.isFinite(parsed) && parsed >= 10 ? Math.min(2000, Math.floor(parsed)) : 100;
}

const SelfHostedOpenTopoProvider: ElevationProvider = {
    name: 'Self-hosted Open Topo Data (Copernicus 90m)',
    metric: 'open_topo',
    // Default 100 matches stock Open Topo Data's max_locations_per_request.
    // Raise OPEN_TOPO_BATCH_SIZE (e.g. 500-1000) after raising max_locations_per_request
    // in the NAS Open Topo Data config.yaml; POST avoids URL-length limits (#264).
    get batchSize() { return openTopoBatchSize(); },
    selfHosted: true,
    async fetch(lats, lons) {
        const locations = lats.map((lat, i) => `${lat},${lons[i]}`).join('|');
        const url = `${OPEN_TOPO_URL}/v1/copernicus90`;
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ locations }),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!data.results) throw new Error('Malformed response');
        return data.results.map((r: any) => r.elevation);
    }
};

const PROVIDERS = [SelfHostedOpenTopoProvider, OpenMeteoProvider];

// Every added waypoint regenerates the whole route, so without this each click
// re-fetched elevation for every point already drawn. Keyed by provider so a
// fallback provider's values never mix into another's profile.
const ELEVATION_CACHE_MAX = 200_000;
const elevationCache = new Map<string, number>();
const providerCooldownUntil = new Map<string, number>();
const SELF_HOSTED_CONCURRENCY = 8;

function cacheElevation(key: string, elevation: number) {
    elevationCache.delete(key);
    elevationCache.set(key, elevation);
    if (elevationCache.size > ELEVATION_CACHE_MAX) {
        elevationCache.delete(elevationCache.keys().next().value!);
    }
}

export function clearElevationCache() {
    elevationCache.clear();
    providerCooldownUntil.clear();
}

const delay = (ms: number) => new Promise(res => setTimeout(res, ms));

async function fetchBatchWithRetry(provider: ElevationProvider, lats: string[], lons: string[]): Promise<number[]> {
    for (let retries = 0; retries < 3; retries++) {
        try {
            const elevations = await provider.fetch(lats, lons);
            recordExternalCall(provider.metric, 'ok');
            return elevations;
        } catch (err: any) {
            const rateLimited = err.message.includes('429');
            recordExternalCall(provider.metric, rateLimited ? 'rate_limited' : 'error');
            if (!rateLimited) throw err;
            const waitTime = Math.pow(2, retries) * 2000;
            console.warn(`${ts()} ${provider.name} rate limited (429). Retrying in ${waitTime}ms...`);
            await delay(waitTime);
        }
    }
    throw new Error(`Failed to fetch current batch from ${provider.name}`);
}

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            await worker(items[i], i);
        }
    });
    await Promise.all(lanes);
}

// The elevation data (Copernicus) resolves ~295 ft, so one sample per ~53 ft is already
// finer. Sparser sampling misses cell peaks and under-reports gain (about 4-5% at 50 per
// mile, under 2% at 100). Hover positions are densified from route geometry (#104).
const ELEVATION_POINTS_PER_MILE = 100;
const MIN_ELEVATION_POINTS = 50;
const MAX_ELEVATION_POINTS = 2000;

export function elevationSampleCount(totalMiles: number, coordinateCount: number): number {
    const wanted = Math.round(totalMiles * ELEVATION_POINTS_PER_MILE);
    return Math.min(Math.max(MIN_ELEVATION_POINTS, Math.min(MAX_ELEVATION_POINTS, wanted)), coordinateCount);
}

/**
 * Fetches elevation data for a list of coordinates using multiple fallback providers.
 */
export async function fetchElevationData(coordinates: [number, number][]): Promise<{ elevations: number[], sampledCoords: [number, number][] }> {
    if (coordinates.length === 0) return { elevations: [], sampledCoords: [] };

    let totalMiles = 0;
    for (let i = 1; i < coordinates.length; i++) {
        totalMiles += haversineM(coordinates[i - 1][1], coordinates[i - 1][0], coordinates[i][1], coordinates[i][0]) / METERS_PER_MILE;
    }

    const targetPoints = elevationSampleCount(totalMiles, coordinates.length);

    const sampledCoords: [number, number][] = [];
    if (coordinates.length <= targetPoints) {
        sampledCoords.push(...coordinates);
    } else {
        const step = (coordinates.length - 1) / (targetPoints - 1);
        for (let i = 0; i < targetPoints; i++) {
            const index = Math.min(Math.round(i * step), coordinates.length - 1);
            sampledCoords.push(coordinates[index]);
        }
    }

    // 4 decimals (~11m) is well inside 90m DEM resolution and improves cache reuse.
    const lats = sampledCoords.map(c => c[1].toFixed(4));
    const lons = sampledCoords.map(c => c[0].toFixed(4));

    const now = Date.now();
    const active = PROVIDERS.filter(p => (providerCooldownUntil.get(p.metric) ?? 0) <= now);
    const orderedProviders = active.length > 0 ? [...active, ...PROVIDERS.filter(p => !active.includes(p))] : PROVIDERS;

    for (const provider of orderedProviders) {
        try {
            console.log(`${ts()} Attempting elevation fetch with ${provider.name}...`);
            const keys = lats.map((lat, i) => `${provider.name}|${lat},${lons[i]}`);
            const diskDir = elevationCacheDir();

            // Warm RAM misses from disk shards before hitting the network (#264).
            let missing = [...new Set(keys.filter(k => !elevationCache.has(k)))];
            if (diskDir && missing.length > 0) {
                const shardToKeys = new Map<string, string[]>();
                for (const k of missing) {
                    const coordStr = k.slice(k.indexOf('|') + 1);
                    const [latS, lonS] = coordStr.split(',');
                    const shard = shardNameFor(provider.metric, Number(latS), Number(lonS));
                    let arr = shardToKeys.get(shard);
                    if (!arr) { arr = []; shardToKeys.set(shard, arr); }
                    arr.push(k);
                }
                await Promise.all(Array.from(shardToKeys.entries()).map(async ([shard, shardKeys]) => {
                    const data = await readElevationShard(diskDir, shard);
                    for (const k of shardKeys) {
                        const coordStr = k.slice(k.indexOf('|') + 1);
                        const v = data[coordStr];
                        if (typeof v === 'number' && Number.isFinite(v)) cacheElevation(k, v);
                    }
                }));
                missing = missing.filter(k => !elevationCache.has(k));
            }

            const batches: string[][] = [];
            const batchSize = provider.batchSize;
            for (let i = 0; i < missing.length; i += batchSize) batches.push(missing.slice(i, i + batchSize));

            const diskUpdates = new Map<string, Record<string, number>>();
            await runWithConcurrency(batches, provider.selfHosted ? SELF_HOSTED_CONCURRENCY : 1, async (batch, i) => {
                const coords = batch.map(k => k.slice(k.indexOf('|') + 1).split(','));
                const elevations = await fetchBatchWithRetry(provider, coords.map(c => c[0]), coords.map(c => c[1]));
                batch.forEach((k, j) => {
                    const v = elevations[j];
                    const clean = typeof v === 'number' && Number.isFinite(v) ? v : 0;
                    cacheElevation(k, clean);
                    if (diskDir) {
                        const coordStr = k.slice(k.indexOf('|') + 1);
                        const shard = shardNameFor(provider.metric, Number(coords[j][0]), Number(coords[j][1]));
                        let map = diskUpdates.get(shard);
                        if (!map) { map = {}; diskUpdates.set(shard, map); }
                        map[coordStr] = clean;
                    }
                });
                if (!provider.selfHosted && i < batches.length - 1) await delay(500);
            });

            if (diskDir && diskUpdates.size > 0) {
                for (const [shard, updates] of diskUpdates) {
                    void writeElevationShard(diskDir, shard, updates);
                }
            }

            providerCooldownUntil.delete(provider.metric);
            console.log(`${ts()} Successfully fetched elevation from ${provider.name} (${missing.length}/${keys.length} looked up, rest cached)`);
            return { elevations: keys.map(k => elevationCache.get(k)!), sampledCoords };
        } catch (err: any) {
            console.warn(`${ts()} ${provider.name} failed: ${err.message}. Trying fallback...`);
            providerCooldownUntil.set(provider.metric, Date.now() + BREAKER_COOLDOWN_MS);
            recordExternalBreaker(provider.metric);
        }
    }

    throw new Error('All elevation providers failed');
}
