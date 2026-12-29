import { BoundingBox, OverpassResponse, OSMElement } from './types';
import { isRoutableHighway } from './highwayFilter';
import { splitOversizedRegions } from './fetchRegions';
import { SizedCache } from './sizedCache';
import { MAX_FETCH_SPAN_DEG } from './mapBudget';
import { prisma } from './prisma';
import { readDiskCache, writeDiskCache } from './osmDiskCache';
import { outcomeForResponse, recordCacheLookup, recordExternalBreaker, recordExternalCall } from './metrics';

// Self-hosted Overpass first (no rate limits, worldwide coverage via Clone Mode),
// public mirrors as fallback if it's ever unreachable. Set OVERPASS_URL to the
// /api/interpreter endpoint of a self-hosted instance (e.g. via Cloudflare Tunnel).
const OVERPASS_ENDPOINTS = [
  ...(process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : []),
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.osm.ch/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.openstreetmap.ru/api/interpreter',
];

async function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;

const CACHE_TTL = 1000 * 60 * 60 * 24 * 30; // 30 days — OSM streets are effectively static at this timescale
const IN_FLIGHT_REQUESTS = new Map<string, Promise<OverpassResponse>>();
const MAX_INDEXED_CELLS_PER_FETCH = 400;

// These tiers only speed up repeat reads on top of the disk cache, so evicting
// costs a local file read, not a network fetch. They are capped by size because
// entries run from a few KB to 146MB, and 629 real ones held 680MB (#304).
const OSM_CACHE_MAX_ENTRIES = 2000;
const OSM_CACHE_MAX_BYTES = 120e6;
const OSM_CELL_CACHE_MAX_BYTES = 60e6;
const OSM_CACHE = new SizedCache<{ data: OverpassResponse; timestamp: number }>(OSM_CACHE_MAX_ENTRIES, OSM_CACHE_MAX_BYTES);
const OSM_CELL_CACHE = new SizedCache<{ elements: OSMElement[]; timestamp: number }>(OSM_CACHE_MAX_ENTRIES, OSM_CELL_CACHE_MAX_BYTES);

// Approximate heap use of parsed elements, fitted to measurements of real
// cached areas; it errs high for ordinary ones.
export function estimateElementBytes(elements: OSMElement[]): number {
  let bytes = 0;
  for (const el of elements) {
    bytes += 300;
    if (el.tags) for (const _ in el.tags) bytes += 80;
    if (el.type === 'way') bytes += (el.geometry?.length ?? 0) * 50 + (el.nodes?.length ?? 0) * 8;
  }
  return bytes;
}

export function osmCacheBytes(): number {
  return OSM_CACHE.size + OSM_CELL_CACHE.size;
}

function setOsmCache(key: string, data: OverpassResponse) {
  const bytes = estimateElementBytes(data.elements);
  if (bytes <= OSM_CACHE_MAX_BYTES) OSM_CACHE.set(key, { data, timestamp: Date.now() }, bytes);
}

// Public Overpass mirrors allow only ~2 query slots per IP; firing more concurrent
// requests queues them server-side until our client timeout aborts them. Our
// self-hosted instance (OVERPASS_URL) has no such limit and no other tenants, so
// it gets its own much larger pool — otherwise RiddenRoads' ~1750-tile refresh
// serializes through the same 2-slot queue as interactive map requests.
const PUBLIC_MAX_CONCURRENT_FETCHES = 2;
const SELF_HOSTED_MAX_CONCURRENT_FETCHES = 20;

class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>(resolve => this.waiters.push(resolve));
    this.active++;
  }
  release(): void {
    this.active--;
    this.waiters.shift()?.();
  }
}

const publicFetchSlots = new Semaphore(PUBLIC_MAX_CONCURRENT_FETCHES);
const selfHostedFetchSlots = new Semaphore(SELF_HOSTED_MAX_CONCURRENT_FETCHES);

function slotsFor(endpoint: string): Semaphore {
  return endpoint === process.env.OVERPASS_URL ? selfHostedFetchSlots : publicFetchSlots;
}

// Circuit breaker: skip mirrors that failed recently
const MIRROR_FAILURES = new Map<string, { time: number; transient: boolean }>();
const CIRCUIT_OPEN_TTL = 5 * 60 * 1000;         // 5 min for hard errors
const CIRCUIT_OPEN_TTL_TRANSIENT = 60 * 1000;    // 1 min for 429/504 (clears fast)

function isCircuitOpen(endpoint: string): boolean {
  const rec = MIRROR_FAILURES.get(endpoint);
  if (!rec) return false;
  const ttl = rec.transient ? CIRCUIT_OPEN_TTL_TRANSIENT : CIRCUIT_OPEN_TTL;
  return Date.now() - rec.time < ttl;
}

function recordFailure(endpoint: string, transient = false) {
  MIRROR_FAILURES.set(endpoint, { time: Date.now(), transient });
  recordExternalBreaker('overpass');
}

function recordSuccess(endpoint: string) {
  MIRROR_FAILURES.delete(endpoint);
}

const OSM_API_ENDPOINT = 'https://api.openstreetmap.org/api/0.6/map';

function parseOSMXML(xml: string): OverpassResponse {
  const elements: OSMElement[] = [];

  // Parse standalone nodes (needed as geometry lookup for ways)
  const nodeRe = /<node\b([^>]*?)(?:\/>|>[\s\S]*?<\/node>)/g;
  let m: RegExpExecArray | null;
  while ((m = nodeRe.exec(xml)) !== null) {
    const attrs = m[1];
    const id = /\bid="(\d+)"/.exec(attrs);
    const lat = /\blat="([^"]+)"/.exec(attrs);
    const lon = /\blon="([^"]+)"/.exec(attrs);
    if (id && lat && lon) {
      elements.push({ type: 'node', id: +id[1], lat: +lat[1], lon: +lon[1] });
    }
  }

  // Parse ways — must match the highway types allowed by the Overpass query
  const wayRe = /<way\b([^>]*)>([\s\S]*?)<\/way>/g;
  while ((m = wayRe.exec(xml)) !== null) {
    const attrs = m[1];
    const body = m[2];
    const id = /\bid="(\d+)"/.exec(attrs);
    if (!id) continue;

    const tags: Record<string, string> = {};
    const tagRe = /<tag\b[^>]*\bk="([^"]+)"[^>]*\bv="([^"]*)"[^>]*>/g;
    let t: RegExpExecArray | null;
    while ((t = tagRe.exec(body)) !== null) tags[t[1]] = t[2];

    if (!isRoutableHighway(tags['highway'], tags)) continue;
    // access=private (gated communities, HOA streets) is still a real street the
    // rider may have ridden through with permission — only access=no (genuinely
    // closed) is excluded.
    if (tags['access'] === 'no') continue;

    const nodes: number[] = [];
    const ndRe = /<nd\b[^>]*\bref="(\d+)"/g;
    let nd: RegExpExecArray | null;
    while ((nd = ndRe.exec(body)) !== null) nodes.push(+nd[1]);
    if (nodes.length < 2) continue;

    elements.push({ type: 'way', id: +id[1], nodes, tags });
  }

  return {
    version: 0.6,
    generator: 'OpenStreetMap API',
    osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: 'OpenStreetMap contributors' },
    elements
  };
}

async function fetchFromOSMAPI(bbox: BoundingBox): Promise<OverpassResponse | null> {
  // OSM API has a 50k-node limit that trips even in small cities at ~0.003 sq deg.
  // Only attempt it for very small bboxes where it's likely to succeed.
  const latSpan = bbox.north - bbox.south;
  const lonSpan = bbox.east - bbox.west;
  if (latSpan * lonSpan > 0.004) {
    console.warn(`${ts()} OSM API fallback skipped — bbox too large (${(latSpan * lonSpan).toFixed(4)} sq deg)`);
    return null;
  }

  const url = `${OSM_API_ENDPOINT}?bbox=${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
  console.log(`${ts()} Trying OSM API fallback (${latSpan.toFixed(3)}x${lonSpan.toFixed(3)})...`);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'StreetSweep/1.0 (Local Development)' }
    });
    clearTimeout(timeoutId);
    recordExternalCall('osm_api', outcomeForResponse(response));
    if (!response.ok) {
      const body = await response.text();
      console.warn(`${ts()} OSM API returned ${response.status}: ${body.substring(0, 200)}`);
      // 509 = rate limited — signal the split not to retry
      if (response.status === 509 || response.status === 429) throw Object.assign(new Error('rate-limited'), { rateLimit: true });
      return null;
    }
    const xml = await response.text();
    const data = parseOSMXML(xml);
    if (data.elements.length === 0) {
      console.warn(`${ts()} OSM API returned 0 elements`);
      return null;
    }
    console.log(`${ts()} OSM API fallback succeeded (${data.elements.length} elements)`);
    return data;
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err.rateLimit) throw err; // propagate so quadrant split can bail early
    recordExternalCall('osm_api', 'error');
    console.error(`${ts()} OSM API fallback failed:`, err.message);
    return null;
  }
}

async function fetchFromOSMAPIWithSplit(bbox: BoundingBox): Promise<OverpassResponse | null> {
  try {
    const result = await fetchFromOSMAPI(bbox);
    if (result) return result;
  } catch (e: any) {
    if (e.rateLimit) { console.warn(`${ts()} OSM API rate-limited — skipping quadrant split`); return null; }
    throw e;
  }

  // Single call failed (likely node limit) — split into 2×2 quadrants sequentially to avoid
  // hammering the API with parallel requests and triggering a 509 rate limit.
  const midLat = (bbox.north + bbox.south) / 2;
  const midLon = (bbox.east + bbox.west) / 2;
  const quadrants: BoundingBox[] = [
    { south: bbox.south, west: bbox.west, north: midLat,      east: midLon      },
    { south: bbox.south, west: midLon,    north: midLat,      east: bbox.east   },
    { south: midLat,     west: bbox.west, north: bbox.north,  east: midLon      },
    { south: midLat,     west: midLon,    north: bbox.north,  east: bbox.east   },
  ];

  console.log(`${ts()} OSM API single call failed — trying 2×2 quadrant split...`);
  const merged: OSMElement[] = [];
  const seenIds = new Set<string>();
  let complete = true;

  for (const q of quadrants) {
    try {
      const r = await fetchFromOSMAPI(q);
      if (!r) { complete = false; continue; }
      for (const el of r.elements) {
        const key = `${el.type}:${el.id}`;
        if (!seenIds.has(key)) { seenIds.add(key); merged.push(el); }
      }
    } catch (e: any) {
      if (e.rateLimit) { console.warn(`${ts()} OSM API rate-limited mid-split — using partial results`); complete = false; break; }
      complete = false;
    }
  }

  if (merged.length === 0) return null;
  console.log(`${ts()} OSM API quadrant split succeeded (${merged.length} elements)`);
  return {
    version: 0.6,
    generator: 'OpenStreetMap API (split)',
    osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: 'OpenStreetMap contributors' },
    elements: merged,
    ...(complete ? {} : { partial: true }),
  };
}

const DB_CACHE_TTL = 1000 * 60 * 60 * 24 * 30; // 30 days

async function getDbCached(key: string, minElements = 0, requestedBbox?: BoundingBox): Promise<OverpassResponse | null> {
  try {
    const row = await prisma.osmCache.findUnique({ where: { key } });
    if (!row) return null;
    if (Date.now() - row.fetchedAt.getTime() > DB_CACHE_TTL) {
      await prisma.osmCache.delete({ where: { key } }).catch(() => {});
      return null;
    }
    const data = row.data as unknown as OverpassResponse;

    // Validate that cached data actually covers the requested area
    if (requestedBbox && data.elements.length > 0) {
      const nodeElements = data.elements.filter(e => e.type === 'node');
      if (nodeElements.length > 0) {
        const lats = nodeElements.map((n: any) => n.lat);
        const lons = nodeElements.map((n: any) => n.lon);
        const minLat = Math.min(...lats);
        const maxLat = Math.max(...lats);
        const minLon = Math.min(...lons);
        const maxLon = Math.max(...lons);

        // Check if actual data bounds cover the requested area
        // Use a generous margin to account for tile-snapping: requests rounded to 0.001 degree
        // tiles might have small overlaps that don't perfectly align. 0.01 degree (~1km) is safe.
        const margin = 0.01;
        const covers = minLat <= requestedBbox.south + margin &&
                       maxLat >= requestedBbox.north - margin &&
                       minLon <= requestedBbox.west + margin &&
                       maxLon >= requestedBbox.east - margin;

        if (!covers) {
          console.warn(`${ts()} DB cache for ${key} doesn't cover requested bbox — invalidating`);
          await prisma.osmCache.delete({ where: { key } }).catch(() => {});
          return null;
        }
      }
    }
    // If the response is suspiciously sparse for the requested area and was not
    // fetched recently (i.e. it's not a legitimately sparse area we just confirmed),
    // invalidate so the next request re-fetches fresh data.
    if (minElements > 0 && data.elements.length < minElements) {
      const ageMs = Date.now() - row.fetchedAt.getTime();
      if (ageMs > 300000) { // older than 5 min → not a "just confirmed sparse" entry
        console.warn(`${ts()} DB cache for ${key} is stale+sparse (${data.elements.length} < ${minElements} elems) — invalidating`);
        await prisma.osmCache.delete({ where: { key } }).catch(() => {});
        return null;
      }
    }
    return data;
  } catch {
    return null;
  }
}

// Cap on cached OSM tiles. Each tile is large JSON (~0.5-1MB), so an unbounded
// cache filled the 512MB Neon project. Keep the most-recently-fetched tiles and
// evict the oldest beyond the cap.
const OSM_CACHE_MAX_ROWS = 300;

async function setDbCached(key: string, data: OverpassResponse): Promise<void> {
  // With a self-hosted Overpass (OVERPASS_URL), re-querying is fast and unlimited,
  // so there's no reason to persist tiles in Neon — skip the write entirely and
  // let the in-memory cache handle hot repeats. Keeps the DB tiny.
  if (process.env.OVERPASS_URL) return;
  try {
    await prisma.osmCache.upsert({
      where: { key },
      update: { data: data as any, fetchedAt: new Date() },
      create: { key, data: data as any }
    });
    await evictOsmCache();
  } catch (e: any) {
    console.error(`${ts()} DB cache write failed:`, e.message);
  }
}

async function evictOsmCache(): Promise<void> {
  try {
    const count = await prisma.osmCache.count();
    if (count <= OSM_CACHE_MAX_ROWS) return;
    const stale = await prisma.osmCache.findMany({
      orderBy: { fetchedAt: 'asc' },
      take: count - OSM_CACHE_MAX_ROWS,
      select: { key: true }
    });
    await prisma.osmCache.deleteMany({ where: { key: { in: stale.map(s => s.key) } } });
  } catch (e: any) {
    console.warn(`${ts()} OSM cache eviction failed:`, e.message);
  }
}

export function clearOSMCache() {
  OSM_CACHE.clear();
  OSM_CELL_CACHE.clear();
}

function setOsmCell(key: string, elements: OSMElement[], now: number) {
  OSM_CELL_CACHE.set(key, { elements, timestamp: now }, estimateElementBytes(elements));
}

function cellRangeForBbox(bbox: BoundingBox) {
  const cy0 = Math.round(bbox.south / TILE_DEG);
  const cy1 = Math.round(bbox.north / TILE_DEG);
  const cx0 = Math.round(bbox.west / TILE_DEG);
  const cx1 = Math.round(bbox.east / TILE_DEG);
  return { cy0, cy1, cx0, cx1, count: Math.max(0, cy1 - cy0) * Math.max(0, cx1 - cx0) };
}

function indexResponseIntoCells(bbox: BoundingBox, data: OverpassResponse, now = Date.now()) {
  if (data.elements.length === 0) return;
  const { cy0, cy1, cx0, cx1, count } = cellRangeForBbox(bbox);
  if (count === 0 || count > MAX_INDEXED_CELLS_PER_FETCH) return;

  const buckets = new Map<string, OSMElement[]>();
  for (let cy = cy0; cy < cy1; cy++) {
    for (let cx = cx0; cx < cx1; cx++) {
      buckets.set(`${cy},${cx}`, []);
    }
  }

  const nodeCoords = new Map<number, { lat: number; lon: number }>();
  for (const el of data.elements) {
    if (el.type === 'node') nodeCoords.set(el.id, { lat: el.lat, lon: el.lon });
  }

  const addToCell = (cy: number, cx: number, el: OSMElement, touched: Set<string>) => {
    if (cy < cy0 || cy >= cy1 || cx < cx0 || cx >= cx1) return;
    const key = `${cy},${cx}`;
    if (touched.has(key)) return;
    touched.add(key);
    buckets.get(key)?.push(el);
  };

  for (const el of data.elements) {
    const touched = new Set<string>();
    if (el.type === 'node') {
      addToCell(Math.floor(el.lat / TILE_DEG), Math.floor(el.lon / TILE_DEG), el, touched);
    } else if (el.type === 'way') {
      const line = el.geometry?.length ? el.geometry : (el.nodes ?? []).flatMap(id => nodeCoords.get(id) ?? []);
      line.forEach((pt, i) => {
        // Stepping along the street, not just its points: a long straight one can cross a cell with none in it.
        const from = line[Math.max(0, i - 1)];
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(pt.lat - from.lat), Math.abs(pt.lon - from.lon)) / (TILE_DEG / 4)));
        for (let s = i === 0 ? steps : 1; s <= steps; s++) {
          addToCell(Math.floor((from.lat + (pt.lat - from.lat) * s / steps) / TILE_DEG), Math.floor((from.lon + (pt.lon - from.lon) * s / steps) / TILE_DEG), el, touched);
        }
      });
    }
    if (touched.size === 0) {
      for (const bucket of buckets.values()) bucket.push(el);
    }
  }

  for (const [key, elements] of buckets) {
    setOsmCell(key, elements, now);
  }
}

function mergeElementLists(lists: OSMElement[][]): OSMElement[] {
  const seen = new Set<string>();
  const merged: OSMElement[] = [];
  for (const list of lists) {
    for (const el of list) {
      const id = `${el.type}/${el.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      merged.push(el);
    }
  }
  return merged;
}

export function resetCircuitBreakers() {
  MIRROR_FAILURES.clear();
}

// Tile size in degrees. ~550m at the equator, ~370m at latitude 47.
// Any requested bbox is snapped UP to align with this grid, so near-identical
// requests share the same cache entry while still keeping the fetched area
// close to what was actually requested (avoids dragging in roads from far away).
const TILE_DEG = 0.005;

export function snapBboxToTileGrid(bbox: BoundingBox): BoundingBox {
  const snap = (n: number, dir: 'floor' | 'ceil') => Math[dir](n / TILE_DEG) * TILE_DEG;
  return {
    south: snap(bbox.south, 'floor'),
    west:  snap(bbox.west,  'floor'),
    north: snap(bbox.north, 'ceil'),
    east:  snap(bbox.east,  'ceil'),
  };
}

export async function fetchOSMData(requestedBbox: BoundingBox, allowPartialSplit = true): Promise<OverpassResponse> {
  // Snap to a fine grid (~500m) so panning/redrawing similar areas hits cache
  // without fetching tiles much larger than the request.
  const bbox = snapBboxToTileGrid(requestedBbox);

  // Guard against excessively large bounding boxes that crash mirrors
  const latSpan = Math.abs(bbox.north - bbox.south);
  const lonSpan = Math.abs(bbox.east - bbox.west);
  if (latSpan > MAX_FETCH_SPAN_DEG || lonSpan > MAX_FETCH_SPAN_DEG) {
    console.warn(`${ts()} Bounding box too large (${latSpan.toFixed(3)}x${lonSpan.toFixed(3)}), skipping request.`);
    return {
      version: 0.6,
      generator: 'StreetSweep Dummy',
      osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: '' },
      elements: [],
      skippedTooLarge: true
    };
  }

  // Tile coords are already multiples of TILE_DEG; format to fixed precision for a stable key.
  const k = (n: number) => n.toFixed(4);
  // v4: fine-grained tile-aligned cache keys (0.005° tiles, ~500m). Old v3 entries ignored.
  // v8: access=private ways (gated communities/HOA streets) are no longer
  // excluded — bump so previously-cached tiles (fetched without them) refetch.
  const cacheKey = `v8_${k(bbox.south)},${k(bbox.west)},${k(bbox.north)},${k(bbox.east)}`;
  const now = Date.now();

  // For medium/large areas, reject cached responses that are clearly incomplete.
  const bboxArea = latSpan * lonSpan;
  // Density floor calibrated to the ways-only Overpass query (`out geom`), which
  // returns ~500k ways/sq deg in urban grids — NOT the node-heavy OSM API fallback
  // format (~40M elems/sq deg). 100k/sq deg catches truncated/corrupt fetches with
  // ~5x margin. Small selections (< 0.003 sq deg) are trusted entirely.
  const minElements = bboxArea > 0.003 ? Math.min(500, Math.round(bboxArea * 100_000)) : 0;

  // 1. Check in-memory cache
  const cached = OSM_CACHE.get(cacheKey);
  if (cached && (now - cached.timestamp < CACHE_TTL)) {
    if (cached.data.elements.length > 0) {
      const isSparse = minElements > 0 && cached.data.elements.length < minElements;
      const isStale = now - cached.timestamp > 300000; // older than 5 min in memory
      if (isSparse && isStale) {
        console.warn(`${ts()} In-memory cache for ${cacheKey} is stale+sparse (${cached.data.elements.length} elems) — invalidating`);
        OSM_CACHE.delete(cacheKey);
      } else {
        console.log(`${ts()} Returning cached OSM data (${cached.data.elements.length} elems) for ${cacheKey}`);
        recordCacheLookup('osm', 'memory');
        return cached.data;
      }
    } else {
      console.log(`${ts()} Cached data for ${cacheKey} is empty. Retrying network...`);
    }
  }

  // 1b. Check per-cell in-memory cache so overlapping viewports, /api/step,
  // and /api/generate share already-fetched 0.005° cells without hitting Overpass (#263).
  const cellRange = cellRangeForBbox(bbox);
  const cachedCellLists: OSMElement[][] = [];
  const missingCells: { cy: number; cx: number }[] = [];
  if (cellRange.count > 0 && cellRange.count <= MAX_INDEXED_CELLS_PER_FETCH) {
    for (let cy = cellRange.cy0; cy < cellRange.cy1; cy++) {
      for (let cx = cellRange.cx0; cx < cellRange.cx1; cx++) {
        const entry = OSM_CELL_CACHE.get(`${cy},${cx}`);
        if (entry && now - entry.timestamp < CACHE_TTL) {
          cachedCellLists.push(entry.elements);
        } else {
          missingCells.push({ cy, cx });
        }
      }
    }
    if (missingCells.length === 0 && cachedCellLists.length > 0) {
      const merged = mergeElementLists(cachedCellLists);
      if (merged.length > 0) {
        const assembled: OverpassResponse = {
          version: 0.6,
          generator: 'StreetSweep cell-cache',
          osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: '' },
          elements: merged,
        };
        setOsmCache(cacheKey, assembled);
        recordCacheLookup('osm', 'memory');
        return assembled;
      }
    }
  }

  // 2. Check on-disk cache (survives process restart, no Neon egress).
  // OSM data is effectively static at 30-day timescales, so the disk layer is
  // the workhorse: after first read, Neon never sees this tile again.
  const diskCached = await readDiskCache(cacheKey);
  if (diskCached && diskCached.elements.length > 0) {
    console.log(`${ts()} Returning disk-cached OSM data (${diskCached.elements.length} elems) for ${cacheKey}`);
    setOsmCache(cacheKey, diskCached);
    indexResponseIntoCells(bbox, diskCached, now);
    recordCacheLookup('osm', 'disk');
    return diskCached;
  }

  // 3. Check persistent DB cache (Neon — shared across instances).
  // With a self-hosted Overpass, re-querying it is as fast as a Neon round-trip
  // and doesn't cost egress, so skip Neon reads entirely and fall through to it.
  const dbCached = process.env.OVERPASS_URL ? null : await getDbCached(cacheKey, minElements, bbox);
  if (dbCached && dbCached.elements.length > 0) {
    console.log(`${ts()} Returning DB-cached OSM data (${dbCached.elements.length} elems) for ${cacheKey}`);
    setOsmCache(cacheKey, dbCached);
    indexResponseIntoCells(bbox, dbCached, now);
    recordCacheLookup('osm', 'db');
    // Seed the local disk so subsequent reads skip Neon entirely.
    // writeDiskCache catches internally, so a fire-and-forget call is safe.
    void writeDiskCache(cacheKey, dbCached);
    return dbCached;
  }

  // 3b. Partial cell-cache hit (e.g. small pan): fetch only the tight missing
  // strip in one Overpass call and merge with cached cells (#263).
  if (allowPartialSplit && cachedCellLists.length > 0 && missingCells.length > 0) {
    let minCy = Infinity, maxCy = -Infinity, minCx = Infinity, maxCx = -Infinity;
    for (const c of missingCells) {
      if (c.cy < minCy) minCy = c.cy;
      if (c.cy > maxCy) maxCy = c.cy;
      if (c.cx < minCx) minCx = c.cx;
      if (c.cx > maxCx) maxCx = c.cx;
    }
    const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
    const missingBbox: BoundingBox = {
      south: round4(minCy * TILE_DEG),
      north: round4((maxCy + 1) * TILE_DEG),
      west: round4(minCx * TILE_DEG),
      east: round4((maxCx + 1) * TILE_DEG),
    };
    const missingArea = (missingBbox.north - missingBbox.south) * (missingBbox.east - missingBbox.west);
    if (missingArea < bboxArea * 0.99) {
      const strip = await fetchOSMData(missingBbox, false);
      const merged = mergeElementLists([...cachedCellLists, strip.elements]);
      const assembled: OverpassResponse = {
        version: 0.6,
        generator: 'StreetSweep cell-cache',
        osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: '' },
        elements: merged,
      };
      if (strip.unavailable) return { ...assembled, unavailable: true };
      if (merged.length > 0) setOsmCache(cacheKey, assembled);
      return assembled;
    }
  }

  // 3. Check for in-flight requests to avoid concurrent duplicate network calls
  const inFlight = IN_FLIGHT_REQUESTS.get(cacheKey);
  if (inFlight) {
    console.log(`${ts()} Joining in-flight request for ${cacheKey}`);
    return inFlight;
  }

  recordCacheLookup('osm', 'miss');

  // 3. Define the actual fetch logic as a promise
  const requestPromise = (async () => {
    const bikeQuery = `
      [out:json][timeout:90];
      (
        way["highway"~"motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|track|cycleway|path|bridleway"]
           ["access"!="no"]
           (${bbox.south},${bbox.west},${bbox.north},${bbox.east});
        way["highway"="footway"]["footway"!~"sidewalk|crossing"]["bicycle"!~"no|private"]
           ["access"!="no"]
           (${bbox.south},${bbox.west},${bbox.north},${bbox.east});
        way["highway"="service"]["service"!~"alley|driveway|parking_aisle|emergency_access|drive-through"]
           ["surface"~"unpaved|compacted|gravel|fine_gravel|dirt|ground|grass|earth|woodchips|pebblestone"]
           ["access"!="no"]
           (${bbox.south},${bbox.west},${bbox.north},${bbox.east});
      );
      out geom qt;
    `;

    let lastError: Error | null = null;
    const maxRetries = 1; // One pass through all mirrors

    try {
      for (let attempt = 0; attempt < maxRetries; attempt++) {
        for (const endpoint of OVERPASS_ENDPOINTS) {
          if (isCircuitOpen(endpoint)) {
            console.log(`${ts()} Skipping ${endpoint} (circuit open)`);
            continue;
          }
          const slots = slotsFor(endpoint);
          await slots.acquire();
          try {
            console.log(`${ts()} Fetching OSM data from ${endpoint}...`);
            const controller = new AbortController();
            // 25s: large-area queries legitimately take >10s; aborting too early
            // cascades through every mirror and lands on the slow OSM API fallback.
            const timeoutId = setTimeout(() => controller.abort(), 25000);

            const response = await fetch(endpoint, {
              method: 'POST',
              body: 'data=' + encodeURIComponent(bikeQuery),
              signal: controller.signal,
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Accept': 'application/json',
                'User-Agent': 'StreetSweep/1.0 (Local Development)'
              }
            });
            clearTimeout(timeoutId);
            recordExternalCall('overpass', outcomeForResponse(response));

            if (response.ok) {
              const data = (await response.json()) as OverpassResponse;

              // Reject responses that are clearly incomplete for the requested area.
              // Calibrated to the ways-only query above (~500k ways/sq deg urban);
              // see minElements above. Rejecting valid responses here cascades into
              // circuit-breaker failures on healthy mirrors and slow API fallbacks.
              // The density floor assumes urban road grids — it's wrong for legitimately
              // sparse/rural terrain (e.g. high desert), so only apply it to public
              // mirrors; our self-hosted instance (OVERPASS_URL) is full-coverage and
              // authoritative, so a low count there -- even zero, e.g. open plains or
              // a lake -- means the area really is that sparse. Treating zero as a
              // failure opened its circuit for 5 minutes on every roadless tile.
              const isSelfHosted = endpoint === process.env.OVERPASS_URL;
              const sparseFloor = Math.min(500, Math.round(bboxArea * 100_000));
              if (!isSelfHosted && (data.elements.length === 0 || (bboxArea > 0.003 && data.elements.length < sparseFloor))) {
                console.warn(`${ts()} Mirror ${endpoint} returned ${data.elements.length} elements (floor ${sparseFloor}). Trying next mirror...`);
                recordFailure(endpoint);
                continue;
              }

              recordSuccess(endpoint);
              setOsmCache(cacheKey, data);
              indexResponseIntoCells(bbox, data);
              setDbCached(cacheKey, data); // fire-and-forget
              void writeDiskCache(cacheKey, data);
              return data;
            }

            if (response.status === 504 || response.status === 429 || response.status === 509) {
              console.warn(`${ts()} Endpoint ${endpoint} failed with ${response.status}. Trying next...`);
              lastError = new Error(`Overpass API error: ${response.status}`);
              recordFailure(endpoint, true); // transient — short circuit TTL
              continue;
            }

            const errorText = await response.text();
            recordFailure(endpoint, false);
            throw new Error(`Overpass API error: ${response.status}. ${errorText.substring(0, 100)}`);
          } catch (error: any) {
            console.error(`${ts()} Request to ${endpoint} failed:`, error.message);
            if (error.name === 'AbortError' || error instanceof TypeError) recordExternalCall('overpass', 'error');
            // Timeouts (AbortError) mean the endpoint is slow/overloaded — use full TTL
            recordFailure(endpoint, false);
            lastError = error;
          } finally {
            slots.release();
          }
        }
      }

      // All Overpass endpoints failed — try the direct OSM API as a last resort.
      // If the bbox is too large for one call, split it into a 2×2 grid and merge.
      console.warn(`${ts()} All Overpass endpoints exhausted. Trying OSM API fallback...`);
      const osmFallback = await fetchFromOSMAPIWithSplit(bbox);
      // Good enough for this request, but caching it would leave holes in the map for 30 days.
      if (osmFallback?.partial) return osmFallback;
      if (osmFallback && osmFallback.elements.length > 0) {
        setOsmCache(cacheKey, osmFallback);
        indexResponseIntoCells(bbox, osmFallback);
        setDbCached(cacheKey, osmFallback);
        void writeDiskCache(cacheKey, osmFallback);
        return osmFallback;
      }

      return {
        version: 0.6,
        generator: 'StreetSweep fallback',
        osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: '' },
        elements: [],
        unavailable: true
      };
    } finally {
      IN_FLIGHT_REQUESTS.delete(cacheKey);
    }
  })();

  // 4. Register in-flight promise and return it
  IN_FLIGHT_REQUESTS.set(cacheKey, requestPromise);
  return requestPromise;
}

export async function fetchOSMDataByQuery(queryStr: string): Promise<OverpassResponse> {
  throw new Error("Not implemented");
}

/**
 * Fetch several disjoint regions and merge them into one response.
 *
 * Used instead of a single enclosing bbox when a route's areas are far apart
 * (see lib/fetchRegions.ts): fetching only the corridor the route actually
 * travels keeps the resulting graph proportional to the route rather than to
 * the empty rectangle spanning it.
 *
 * Regions are fetched with limited concurrency so a long corridor doesn't
 * burst dozens of simultaneous Overpass queries and trip the circuit breakers.
 * A region that fails or comes back empty is skipped rather than failing the
 * whole route — the remaining regions still produce a usable graph.
 */
export async function fetchOSMDataForRegions(requestedRegions: BoundingBox[]): Promise<OverpassResponse> {
  const regions = splitOversizedRegions(requestedRegions);
  const CONCURRENCY = process.env.OVERPASS_URL ? 12 : 4;
  const results: OverpassResponse[] = [];
  let skippedTooLarge = false;

  for (let i = 0; i < regions.length; i += CONCURRENCY) {
    const batch = regions.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(batch.map(async (region) => {
      try {
        return await fetchOSMData(region);
      } catch (err: any) {
        console.warn(`${ts()} Region fetch failed (${region.south},${region.west},${region.north},${region.east}): ${err?.message}`);
        return null;
      }
    }));
    for (const res of settled) {
      if (!res) continue;
      if (res.skippedTooLarge) skippedTooLarge = true;
      results.push(res);
    }
  }

  // Regions are disjoint but their tile-snapped fetches overlap at the seams,
  // and a way crossing a seam comes back from both — dedupe by type/id so the
  // graph doesn't get duplicate edges.
  const seen = new Set<string>();
  const elements: OverpassResponse['elements'] = [];
  for (const res of results) {
    for (const el of res.elements) {
      const key = `${el.type}/${el.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      elements.push(el);
    }
  }

  console.log(`${ts()} Fetched ${regions.length} regions -> ${elements.length} unique elements.`);

  return {
    version: 0.6,
    generator: 'StreetSweep regions',
    osm3s: { timestamp_osm_base: new Date().toISOString(), copyright: '' },
    elements,
    ...(skippedTooLarge ? { skippedTooLarge: true } : {}),
  };
}
