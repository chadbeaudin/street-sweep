// @ts-ignore
import { DEFAULT_AVOID_STRENGTH, DEFAULT_PREFER_STRENGTH } from './markedRoadStrength';
import createGraph, { Graph } from 'ngraph.graph';
// @ts-ignore
import path from 'ngraph.path';

import { OSMWay, OSMNode, OverpassResponse } from './types';
import { isRoutableHighway, bicycleTravelDirection } from './highwayFilter';
import { haversineM } from './geometry';
import { polylineSetFingerprint } from './riddenRoads';
import { legalSnapEnds } from './stepPath';
import { recordCacheLookup } from './metrics';
import type { AreaLeg } from './areaLegs';

interface NodeData {
    lat: number;
    lon: number;
    degree: number;
}

interface EdgeData {
    id: string; // usually wayId
    weight: number; // length in meters
    name?: string;
    isVirtual?: boolean;
    isRidden?: boolean;
    isAvoided?: boolean;
    isUserAvoided?: boolean;
    isPreferred?: boolean;
    highway?: string;
    hasConstruction?: boolean;
    hasBikeLane?: boolean;
}

export interface RoutingOptions {
    avoidGravel?: boolean;
    avoidHighways?: boolean;
    avoidTrails?: boolean;
    riddenPenalty?: number;
    // User-marked "avoid" roads (issue #45), stored per-browser as raw coordinate
    // polylines (same shape as riddenRoads) rather than OSM way ids, since the
    // client never receives way ids for rendered roads. Matched onto graph edges
    // the same way ridden roads are: proximity to these traces, not id equality.
    avoidedRoads?: [number, number][][];
    // User-marked preferred roads (#46), matched the same way.
    preferredRoads?: [number, number][][];
    // How strongly marked roads steer routing (#45, #46): avoided roads cost this many
    // times their length, preferred roads this many times less.
    avoidStrength?: number;
    preferStrength?: number;
}

// Options arrive from the client as untyped JSON, so anything unusable falls back.
function strengthOption(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : fallback;
}

const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;

type BBox = { south: number; west: number; north: number; east: number };
interface GraphCacheEntry { graph: StreetGraph; timestamp: number; bbox: BBox; reuseKey?: string }
const GRAPH_CACHE = new Map<string, GraphCacheEntry>();
const CACHE_TTL = 1000 * 60 * 60; // 1 hour
// Longest a graph build runs before letting other requests in (#216).
const BUILD_SLICE_MS = 50;

// A cached StreetGraph is big — a large selection holds ~100k edges plus the
// node/edge spatial indices built over them — and entries live for an hour.
// Left unbounded this is the process's largest retainer: every distinct bbox,
// routing-option set and ridden-roads revision a user touches pins another
// full graph, which is enough to exhaust a 1GB VM without any single request
// being unreasonable. Keep only the few most recently used, which is all the
// /api/step, /api/snap and /api/path reuse this cache exists for needs.
const GRAPH_CACHE_MAX_ENTRIES = 4;

// `timestamp` is the graph's original build time, not its last use: passing it
// through on a cache hit keeps the TTL measured from when the data was fetched,
// so refreshing recency for eviction can't keep a stale graph alive forever.
function setCachedGraph(key: string, entry: GraphCacheEntry) {
    GRAPH_CACHE.delete(key);
    GRAPH_CACHE.set(key, entry);
    while (GRAPH_CACHE.size > GRAPH_CACHE_MAX_ENTRIES) {
        const oldestKey = GRAPH_CACHE.keys().next().value;
        if (oldestKey === undefined) break;
        GRAPH_CACHE.delete(oldestKey);
    }
}

// Exposed for tests — lets a test assert eviction without reaching into module state.
export function graphCacheSize(): number {
    return GRAPH_CACHE.size;
}

// Default penalty for previously-ridden roads. Can be overridden per-request.
const DEFAULT_RIDDEN_PENALTY = 15;
// GPS traces sit a little off the road centreline, so the imported route's own streets
// always count as inside the corridor even at a detour tolerance of zero.
const IMPORT_SNAP_SLACK_M = 30;
// Odd-node (T-join) matching penalty for ridden roads. Deliberately much lower than
// DEFAULT_RIDDEN_PENALTY: that value made the matcher double back on long unridden
// required roads instead of taking a short ridden connector (#48). But using no
// penalty at all (as before this constant) let the matcher freely route through
// long ridden stretches whenever marginally shorter than doubling back. This value
// still favors real short connectors while discouraging casual ridden-road use.
const MATCHING_RIDDEN_PENALTY = 4;

// Spatial index cell size in degrees (~55m at equator). Small enough to
// keep cell buckets tiny, large enough that typical clicks find candidates
// within a 1-2 ring expansion.
const GRID_DEG = 0.0005;

function edgeCoordKey(u: { lat: number, lon: number }, v: { lat: number, lon: number }): string {
    const a = `${u.lat},${u.lon}`, b = `${v.lat},${v.lon}`;
    return a < b ? `${a}|${b}` : `${b}|${a}`;
}

const polygonBoundsCache = new WeakMap<[number, number][], { minLat: number; maxLat: number; minLon: number; maxLon: number }>();

export function getPolygonBounds(polygon: [number, number][]): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
    const cached = polygonBoundsCache.get(polygon);
    if (cached) return cached;
    let minLat = polygon[0][0], maxLat = polygon[0][0];
    let minLon = polygon[0][1], maxLon = polygon[0][1];
    for (const [lat, lon] of polygon) {
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
    }
    const bounds = { minLat, maxLat, minLon, maxLon };
    polygonBoundsCache.set(polygon, bounds);
    return bounds;
}

// Check if a point [lat, lon] is inside a polygon using ray casting algorithm
export function pointInPolygon(point: [number, number], polygon: [number, number][]): boolean {
    const [x, y] = point;

    // Quick bounding box check first (much faster than ray casting)
    const bounds = getPolygonBounds(polygon);
    if (x < bounds.minLat || x > bounds.maxLat || y < bounds.minLon || y > bounds.maxLon) {
        return false;
    }

    // Ray casting algorithm for actual point-in-polygon test
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i];
        const [xj, yj] = polygon[j];

        const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }

    return inside;
}

// Check if a point is inside any of the given polygons
export function pointInAnyPolygon(point: [number, number], polygons: [number, number][][]): boolean {
    return polygons.some(polygon => pointInPolygon(point, polygon));
}

// Flat-projection point-to-segment distance in meters. Fine at the tens-of-meters
// scale this is used at (a lasso-boundary buffer), where the equirectangular
// approximation's error is negligible.
function pointToSegmentDistanceMeters(pLat: number, pLon: number, lat1: number, lon1: number, lat2: number, lon2: number): number {
    const METERS_PER_DEG = 111320;
    const cosLat = Math.cos(lat1 * Math.PI / 180);
    const toXY = (lat: number, lon: number): [number, number] => [lon * cosLat * METERS_PER_DEG, lat * METERS_PER_DEG];
    const [px, py] = toXY(pLat, pLon);
    const [x1, y1] = toXY(lat1, lon1);
    const [x2, y2] = toXY(lat2, lon2);
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    const cx = x1 + t * dx, cy = y1 + t * dy;
    return Math.hypot(px - cx, py - cy);
}

// Unlike selection boxes (which get an unconditional ~10m buffer plus optional
// elasticity — see BOX_BUFFER below), lasso polygons previously used strict
// point-in-polygon containment with zero buffer: a street sitting right on or
// just outside the drawn boundary was silently excluded, and the elasticity
// slider had no effect on lassos at all. This mirrors the box behavior.
export function pointNearOrInPolygon(point: [number, number], polygon: [number, number][], bufferMeters: number): boolean {
    if (pointInPolygon(point, polygon)) return true;
    if (bufferMeters <= 0) return false;
    const [lat, lon] = point;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [lat1, lon1] = polygon[j];
        const [lat2, lon2] = polygon[i];
        if (pointToSegmentDistanceMeters(lat, lon, lat1, lon1, lat2, lon2) <= bufferMeters) return true;
    }
    return false;
}

export function pointNearOrInAnyPolygon(point: [number, number], polygons: [number, number][][], bufferMeters: number): boolean {
    return polygons.some(polygon => pointNearOrInPolygon(point, polygon, bufferMeters));
}

// riddenRoads sent from the client is the rider's entire ride history (raw
// Strava polylines plus the precomputed dataset -- see app/page.tsx's
// stravaRoadsRef), not scoped to the current request's area. Passed through
// unfiltered, buildRiddenIndex's 12m interpolation runs over every point the
// rider has ever logged on every /api/generate or /api/step call, regardless
// of route size -- for an account with years of history this OOM'd the
// server building the ridden index, before CPP solving even started. Only
// activities whose bounding box comes within checkIfRidden's 50m match
// threshold of the request bbox can ever match an edge in it, so drop the
// rest wholesale; keep matching activities whole (not per-point trimmed) so
// buildRiddenIndex's interpolation between consecutive points stays correct.
export function filterRiddenRoadsToBbox(
    riddenRoads: [number, number][][] | null | undefined,
    bbox: { north: number, south: number, east: number, west: number },
    paddingMeters: number = 50
): [number, number][][] | null {
    if (!riddenRoads || riddenRoads.length === 0) return riddenRoads ?? null;
    const padLat = paddingMeters / 111320;
    const cosLat = Math.cos(((bbox.north + bbox.south) / 2) * Math.PI / 180);
    const padLon = paddingMeters / (111320 * Math.max(cosLat, 0.01));
    const minLat = bbox.south - padLat;
    const maxLat = bbox.north + padLat;
    const minLon = bbox.west - padLon;
    const maxLon = bbox.east + padLon;
    return riddenRoads.filter(activity => activity.some(([lat, lon]) =>
        lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon
    ));
}

// Projects a mid-edge endpoint click onto its closest edge and trims/extends
// the trail's coords so the route ends exactly at that point.
//
// The Eulerian circuit's traversal order isn't dictated by click order — with
// a long/complex route, a street shared with an earlier segment (e.g. the
// endpoint clicked near the route's own start, a normal way to close a loop)
// can appear only once, and much earlier than the real end. Truncating there
// would silently discard the rest of the route down to just a handful of
// points, so a match is only trusted as the true terminus when it's actually
// near the tail.
export function applyEndpointSnap(
    coords: { lat: number; lon: number; hasConstruction?: boolean }[],
    endPoint: { lat: number; lon: number },
    snap: { lat: number; lon: number; u: string; v: string },
    uCoord: { lat: number; lon: number },
    vCoord: { lat: number; lon: number },
    canTravelUtoV = true,
    canTravelVtoU = true,
): { lat: number; lon: number; hasConstruction?: boolean }[] {
    const distToSnap = haversineM(endPoint.lat, endPoint.lon, snap.lat, snap.lon);
    const distToU = haversineM(endPoint.lat, endPoint.lon, uCoord.lat, uCoord.lon);
    const distToV = haversineM(endPoint.lat, endPoint.lon, vCoord.lat, vCoord.lon);
    const minNodeDist = Math.min(distToU, distToV);

    // Only truncate when the click is genuinely mid-edge, not just slightly
    // off an intersection due to map rounding. ~5m gap between node and edge snap.
    const NODE_THRESHOLD_M = 5;
    if (minNodeDist - distToSnap <= NODE_THRESHOLD_M) return coords;

    const eq = (a: number, b: number) => Math.abs(a - b) < 1e-9;
    const isU = (c: { lat: number, lon: number }) => eq(c.lat, uCoord.lat) && eq(c.lon, uCoord.lon);
    const isV = (c: { lat: number, lon: number }) => eq(c.lat, vCoord.lat) && eq(c.lon, vCoord.lon);

    // Find the last time the route traversed the snap edge.
    let lastIdx = -1;
    for (let i = 0; i < coords.length - 1; i++) {
        const a = coords[i], b = coords[i + 1];
        if ((isU(a) && isV(b)) || (isV(a) && isU(b))) lastIdx = i;
    }

    const NEAR_END_FRACTION = 0.1;
    const allowedFromEnd = Math.max(5, Math.ceil(coords.length * NEAR_END_FRACTION));
    const isNearEnd = lastIdx !== -1 && (coords.length - 1 - lastIdx) <= allowedFromEnd;
    if (isNearEnd) {
        // Truncate at the snap point during that traversal.
        return [...coords.slice(0, lastIdx + 1), { lat: snap.lat, lon: snap.lon }];
    }

    // The snap edge either wasn't traversed, or only appeared far from the
    // end. If the trail's final node is one of the snap edge's endpoints,
    // extend along that edge to the snap point; otherwise leave coords as-is
    // rather than risk discarding most of the route.
    const last = coords[coords.length - 1];
    if ((isU(last) && canTravelUtoV) || (isV(last) && canTravelVtoU)) {
        return [...coords, { lat: snap.lat, lon: snap.lon }];
    }
    return coords;
}

// The entry bridge (approach → area sweep, mixed mode) carries no coverage
// guarantee — only the area's own CPP-solved path does. So any edge the
// bridge shares with the path's own leading edges is pure redundant mileage:
// walking it via the bridge and then immediately again via the path is a
// visible backtrack with no coverage benefit (see #64). Safe to trim from the
// bridge's tail, walking backward only as long as it exactly mirrors the
// path's start — this can never drop required coverage since the path itself
// is never modified. (The symmetric exit-bridge case is NOT safe to trim the
// same way — see the comment at its one call site — so this only handles entry.)
export function trimBridgeOverlap(
    bridge: { lat: number; lon: number }[],
    path: { lat: number; lon: number }[]
): { lat: number; lon: number }[] {
    if (bridge.length < 2 || path.length < 2) return bridge;
    const key = (p: { lat: number; lon: number }) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
    let trimCount = 0;
    const maxTrim = Math.min(bridge.length - 1, path.length - 1);
    while (trimCount < maxTrim) {
        const bridgeNode = bridge[bridge.length - 2 - trimCount];
        const pathNode = path[1 + trimCount];
        if (key(bridgeNode) !== key(pathNode)) break;
        trimCount++;
    }
    if (trimCount === 0) return bridge;
    return bridge.slice(0, bridge.length - trimCount);
}

// Binary min-heap for Dijkstra. Replaces the previous `queue.sort()` on
// every iteration (which was O(n log n) per dequeue, making pathfinding
// O(V^2 log V) instead of O((V+E) log V)).
class MinHeap<T> {
    private heap: { k: number; v: T }[] = [];
    size(): number { return this.heap.length; }
    push(value: T, key: number): void {
        const h = this.heap;
        h.push({ k: key, v: value });
        let i = h.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (h[p].k <= h[i].k) break;
            [h[p], h[i]] = [h[i], h[p]];
            i = p;
        }
    }
    pop(): T | undefined {
        const h = this.heap;
        if (h.length === 0) return undefined;
        const top = h[0].v;
        const last = h.pop()!;
        if (h.length > 0) {
            h[0] = last;
            let i = 0;
            const n = h.length;
            while (true) {
                const l = 2 * i + 1, r = 2 * i + 2;
                let s = i;
                if (l < n && h[l].k < h[s].k) s = l;
                if (r < n && h[r].k < h[s].k) s = r;
                if (s === i) break;
                [h[i], h[s]] = [h[s], h[i]];
                i = s;
            }
        }
        return top;
    }
}

export class StreetGraph {
    graph: Graph<NodeData, EdgeData>;

    // Lazy spatial indices. Built on first query, invalidated on
    // buildFromOSM. Cached on the graph instance so they survive across
    // multiple /api/step calls via the GRAPH_CACHE.
    private nodeIndex: Map<string, string[]> | null = null;
    private edgeIndex: Map<string, any[]> | null = null;
    private riddenIndex: Map<string, [number, number, number][]> | null = null;
    private avoidedIndex: Map<string, [number, number, number][]> | null = null;
    private preferredIndex: Map<string, [number, number, number][]> | null = null;

    // Identifies everything besides the bbox that shapes a graph. riddenFingerprint
    // is the page's fingerprint of the rider's Strava activities, which stay fixed
    // while they pan; each request's riddenRoads is filtered to the viewport and
    // padded with per-tile precomputed data, so it changes with nearly every pan.
    public static reuseKey(riddenFingerprint: string, options?: RoutingOptions): string {
        return `G${options?.avoidGravel}|H${options?.avoidHighways}|T${options?.avoidTrails}|R${riddenFingerprint}|A${polylineSetFingerprint(options?.avoidedRoads)}|P${polylineSetFingerprint(options?.preferredRoads)}|S${strengthOption(options?.avoidStrength, DEFAULT_AVOID_STRENGTH)}|F${strengthOption(options?.preferStrength, DEFAULT_PREFER_STRENGTH)}`;
    }

    // Panning between clicks changes the viewport-derived bbox, so an exact-key
    // lookup missed and every /api/step re-fetched OSM data and rebuilt the graph
    // even though the previous graph already covered both clicks (#110).
    public static findCachedGraphCovering(need: BBox, reuseKey: string): StreetGraph | null {
        const now = Date.now();
        for (const [key, entry] of GRAPH_CACHE) {
            if (entry.reuseKey !== reuseKey || now - entry.timestamp >= CACHE_TTL) continue;
            const b = entry.bbox;
            if (b.south <= need.south && b.west <= need.west && b.north >= need.north && b.east >= need.east) {
                console.log(`${ts()} Reusing cached StreetGraph ${key} (covers requested area)`);
                setCachedGraph(key, entry);
                return entry.graph;
            }
        }
        return null;
    }

    public static getCachedGraph(bbox: BBox, data: OverpassResponse, riddenRoads: [number, number][][] | null = null, options?: RoutingOptions, reuseKey?: string): StreetGraph {
        const key = StreetGraph.graphCacheKey(bbox, data, riddenRoads, options);
        const cached = StreetGraph.cachedGraphFor(key);
        if (cached) return cached;
        const newGraph = new StreetGraph();
        newGraph.buildFromOSM(data, riddenRoads, options);
        return StreetGraph.cacheBuiltGraph(key, newGraph, bbox, reuseKey);
    }

    // Same as getCachedGraph, but a cold build pauses every few milliseconds so the
    // server keeps answering other requests (health checks included) meanwhile (#216).
    public static async getCachedGraphAsync(bbox: BBox, data: OverpassResponse, riddenRoads: [number, number][][] | null = null, options?: RoutingOptions, reuseKey?: string): Promise<StreetGraph> {
        const key = StreetGraph.graphCacheKey(bbox, data, riddenRoads, options);
        const cached = StreetGraph.cachedGraphFor(key);
        if (cached) return cached;
        const newGraph = new StreetGraph();
        await newGraph.buildFromOSMAsync(data, riddenRoads, options);
        return StreetGraph.cacheBuiltGraph(key, newGraph, bbox, reuseKey);
    }

    private static graphCacheKey(bbox: BBox, data: OverpassResponse, riddenRoads: [number, number][][] | null, options?: RoutingOptions): string {
        const optionsKey = options ? `|G${options.avoidGravel}|H${options.avoidHighways}|T${options.avoidTrails}` : '';
        // riddenRoads affects which edges get marked isRidden during buildFromOSM,
        // so it must be part of the cache key — otherwise a graph built for this
        // bbox with different (or no) ridden data gets silently reused for up to
        // an hour, and required-edge selection for area boxes never reflects the
        // rider's actual ridden roads.
        // avoidedRoads (issue #45) affects isUserAvoided/weight the same way riddenRoads
        // affects isRidden, so it must also be part of the cache key.
        // The same bbox can now be backed by two very different datasets: the full
        // enclosing rectangle, or a corridor-only subset fetched as disjoint regions
        // (see lib/fetchRegions.ts). Including the source and element count keeps a
        // corridor graph from being served for a full-rect request, and vice versa.
        const dataKey = `|D${data.generator === 'StreetSweep regions' ? 'c' : 'f'}${data.elements.length}`;
        return `${bbox.south.toFixed(4)},${bbox.west.toFixed(4)},${bbox.north.toFixed(4)},${bbox.east.toFixed(4)}${optionsKey}${dataKey}|R${polylineSetFingerprint(riddenRoads)}|A${polylineSetFingerprint(options?.avoidedRoads)}|P${polylineSetFingerprint(options?.preferredRoads)}|S${strengthOption(options?.avoidStrength, DEFAULT_AVOID_STRENGTH)}|F${strengthOption(options?.preferStrength, DEFAULT_PREFER_STRENGTH)}`;
    }

    private static cachedGraphFor(key: string): StreetGraph | null {
        const cached = GRAPH_CACHE.get(key);
        if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
            console.log(`${ts()} Returning cached StreetGraph for ${key}`);
            // Re-insert so this counts as the most recently used entry and the
            // eviction below drops a genuinely cold graph instead of this one.
            setCachedGraph(key, cached);
            recordCacheLookup('graph', 'memory');
            return cached.graph;
        }
        recordCacheLookup('graph', 'miss');
        return null;
    }

    private static cacheBuiltGraph(key: string, graph: StreetGraph, bbox: BBox, reuseKey?: string): StreetGraph {
        // Don't cache empty graphs — OSM data may have been transiently unavailable
        if (graph.graph.getNodesCount() > 0) {
            setCachedGraph(key, { graph, timestamp: Date.now(), bbox, reuseKey });
        }
        return graph;
    }

    constructor() {
        this.graph = createGraph({ multigraph: true });
    }

    public buildFromOSM(data: OverpassResponse, riddenRoads: [number, number][][] | null = null, options?: RoutingOptions) {
        for (const _ of this.buildSteps(data, riddenRoads, options)) { /* run to completion */ }
    }

    public async buildFromOSMAsync(data: OverpassResponse, riddenRoads: [number, number][][] | null = null, options?: RoutingOptions) {
        let sliceStart = Date.now();
        for (const _ of this.buildSteps(data, riddenRoads, options)) {
            if (Date.now() - sliceStart >= BUILD_SLICE_MS) {
                await new Promise(resolve => setImmediate(resolve));
                sliceStart = Date.now();
            }
        }
    }

    // The build, one OSM element per step, so it can run straight through or in slices.
    private *buildSteps(data: OverpassResponse, riddenRoads: [number, number][][] | null, options?: RoutingOptions): Generator<void> {
        // Log a summary, not the raw options object: avoidedRoads can hold hundreds of
        // coordinate pairs, and serializing/printing that on every cache-miss graph
        // build (frequent during interactive point-by-point routing, where the bbox
        // -- part of the cache key -- differs almost every click) measurably slowed
        // down every request, not just ones that touch avoided roads.
        console.log(`${ts()} Building graph with options:`, {
            ...options,
            avoidedRoads: options?.avoidedRoads
                ? `${options.avoidedRoads.length} road(s), ${options.avoidedRoads.reduce((n, r) => n + r.length, 0)} pts`
                : options?.avoidedRoads,
            preferredRoads: options?.preferredRoads ? `${options.preferredRoads.length} road(s)` : options?.preferredRoads,
        });
        // Any prior spatial indices are stale.
        this.nodeIndex = null;
        this.edgeIndex = null;
        this.riddenIndex = null;
        this.avoidedIndex = null;
        this.preferredIndex = null;
        const nodesMap = new Map<number, { lat: number, lon: number }>();

        // Debug: log first few nodes to verify coordinate parsing
        const nodeElements = data.elements.filter(e => e.type === 'node').slice(0, 3);
        if (nodeElements.length > 0) {
            console.log(`${ts()}   First ${nodeElements.length} OSM nodes:`, nodeElements.map((n: any) => `[${n.lat},${n.lon}]`));
        }

        if (riddenRoads && riddenRoads.length > 0) this.buildRiddenIndex(riddenRoads);
        const avoidedRoads = options?.avoidedRoads;
        if (avoidedRoads && avoidedRoads.length > 0) this.avoidedIndex = this.buildProximityIndex(avoidedRoads);
        const preferredRoads = options?.preferredRoads;
        if (preferredRoads && preferredRoads.length > 0) this.preferredIndex = this.buildProximityIndex(preferredRoads);

        // 1. First pass: Collect any top-level node elements (for backward compatibility/tests)
        for (const elem of data.elements) {
            if (elem.type === 'node') {
                nodesMap.set(elem.id, { lat: elem.lat, lon: elem.lon });
                // We don't necessarily add them to graph yet, just index them
            }
        }

        const overlayRiddenEdges = this.findOverlayRiddenEdges(data, nodesMap, riddenRoads);

        // 2. Second pass: Process ways
        for (const elem of data.elements) {
            yield;
            if (elem.type === 'way') {
                const way = elem as OSMWay;
                if (!way.nodes) continue;

                const highway = way.tags?.highway;

                // Reject non-routable highway types regardless of data source.
                if (!isRoutableHighway(highway, way.tags)) continue;

                // SAFETY: Exclude actual motorway lanes — cyclists cannot ride on them.
                // trunk is kept (with isAvoided=true) so divided-highway crossings remain connected.
                if (highway === 'motorway') {
                    continue;
                }

                const surface = way.tags?.surface;
                // trunk/motorway_link/trunk_link are kept in the graph for crossing connectivity
                // but treated as always-avoided so CPP never targets them for coverage and the
                // snap function skips them (they're not displayed on the map).
                // access=private (gated communities/HOA streets, #82-adjacent): fetched and kept
                // in the graph so a rider's actual ridden activity there still shows on the map
                // (see e3ab828), but there's no guarantee any *other* user can get in, so a newly
                // generated coverage route should never be routed through one on spec.
                const isPrivateAccess = way.tags?.access === 'private';
                let isAvoided = highway === 'trunk' || highway === 'motorway_link' || highway === 'trunk_link' || isPrivateAccess;

                // Determine if this way should be avoided
                const majorHighways = ['motorway', 'trunk', 'primary', 'secondary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link'];
                if (options?.avoidHighways && majorHighways.includes(highway || '')) {
                    isAvoided = true;
                }
                if (!isAvoided && options?.avoidTrails && ['path', 'track', 'footway', 'cycleway', 'bridleway'].includes(highway || '')) {
                    isAvoided = true;
                }
                if (!isAvoided && options?.avoidGravel) {
                    const gravelSurfaces = ['gravel', 'dirt', 'unpaved', 'sand', 'compacted', 'fine_gravel', 'earth', 'ground', 'woodchips', 'grass', 'mud'];
                    if (surface && gravelSurfaces.includes(surface)) {
                        isAvoided = true;
                    } else if (!surface && ['track', 'path', 'footway', 'bridleway'].includes(highway || '')) {
                        // These trail-like classes are almost always unpaved in practice (a
                        // park path, a dirt trail) but routinely lack an explicit surface tag
                        // in OSM. Only 'track' was covered here before, which let footway/path
                        // trails (e.g. informal park paths) slip through unmarked -- so a lasso
                        // drawn over a small area with only such a path nearby ended up with
                        // the gravel path as its only unavoided, unridden "required" edge,
                        // instead of the real streets the user actually wanted covered.
                        isAvoided = true;
                    }
                }

                const direction = bicycleTravelDirection(way.tags);

                // Detect construction
                const hasConstruction =
                    way.tags?.construction !== undefined ||
                    way.tags?.['construction:highway'] !== undefined ||
                    highway === 'construction';

                // A dedicated bike lane/track is safer and more pleasant than a shared
                // lane on the same street class, so it gets a mild preference (not a hard
                // requirement) when routing between two points with otherwise-comparable
                // options. Matches any of the common cycleway tagging schemes.
                const bikeLaneValues = ['lane', 'track', 'shared_lane', 'share_busway', 'opposite_lane', 'opposite_track'];
                const hasBikeLane = highway === 'cycleway' ||
                    bikeLaneValues.includes(way.tags?.cycleway || '') ||
                    bikeLaneValues.includes(way.tags?.['cycleway:left'] || '') ||
                    bikeLaneValues.includes(way.tags?.['cycleway:right'] || '') ||
                    bikeLaneValues.includes(way.tags?.['cycleway:both'] || '');

                // Precompute isRidden per edge along this way before adding any links, so a
                // short unridden gap fully bounded by ridden edges on both sides can be bridged
                // first. checkIfRidden works edge-by-edge on graph nodes, which OSM often splits
                // every few meters near intersections -- sparse/decimated GPS traces (cul-de-sacs
                // especially: two real dead-end streets, both confirmed ridden by the rider, each
                // had a 20-50m internal gap where the summary polyline just didn't have a point
                // close enough) can land outside the match window across a short run of those
                // internal edges even though the rider clearly rode straight through, producing a
                // spurious unridden sliver the CPP solver then treats as a real, isolated required
                // pocket (forcing an avoidable out-and-back to "cover" a few meters of
                // already-ridden street). Capped at the same 50m tolerance checkIfRidden's own
                // proximity match already allows (see MATCH tolerance there) -- bridging a gap no
                // wider than the slop the matcher already tolerates for a single point isn't a
                // meaningfully bigger leap of faith. Only bridges within this same way, never
                // across a real cross-street, and never a gap open at the way's own start/end
                // (that's a real unmatched edge, not a sandwiched sliver).
                const GAP_BRIDGE_METERS = 50;
                const wayEdgeCoords: ({ lat: number, lon: number } | undefined)[] = [];
                for (let i = 0; i < way.nodes.length; i++) {
                    wayEdgeCoords.push(way.geometry?.[i] || nodesMap.get(way.nodes[i]));
                }
                const wayEdges: { dist: number, isRidden: boolean }[] = [];
                for (let i = 0; i < way.nodes.length - 1; i++) {
                    const uCoord = wayEdgeCoords[i];
                    const vCoord = wayEdgeCoords[i + 1];
                    if (!uCoord || !vCoord) { wayEdges.push({ dist: 0, isRidden: false }); continue; }
                    wayEdges.push({
                        dist: this.haversine(uCoord.lat, uCoord.lon, vCoord.lat, vCoord.lon),
                        isRidden: overlayRiddenEdges.has(edgeCoordKey(uCoord, vCoord)) || this.checkIfRidden(uCoord, vCoord, riddenRoads),
                    });
                }
                {
                    let i = 0;
                    while (i < wayEdges.length) {
                        if (wayEdges[i].isRidden) { i++; continue; }
                        let j = i, gapLen = 0;
                        while (j < wayEdges.length && !wayEdges[j].isRidden) { gapLen += wayEdges[j].dist; j++; }
                        const boundedBefore = i > 0 && wayEdges[i - 1].isRidden;
                        const boundedAfter = j < wayEdges.length && wayEdges[j].isRidden;
                        if (boundedBefore && boundedAfter && gapLen <= GAP_BRIDGE_METERS) {
                            for (let k = i; k < j; k++) wayEdges[k].isRidden = true;
                        }
                        i = j;
                    }
                }

                for (let i = 0; i < way.nodes.length - 1; i++) {
                    const uId = way.nodes[i];
                    const vId = way.nodes[i + 1];
                    const uIdStr = uId.toString();
                    const vIdStr = vId.toString();

                    // Try to get coordinates from inline geometry or nodesMap fallback
                    const uCoord = way.geometry?.[i] || nodesMap.get(uId);
                    const vCoord = way.geometry?.[i + 1] || nodesMap.get(vId);

                    if (uCoord && vCoord) {
                        // Ensure nodes exist in the graph
                        if (!this.graph.hasNode(uIdStr)) {
                            this.graph.addNode(uIdStr, { lat: uCoord.lat, lon: uCoord.lon, degree: 0 });
                        }
                        if (!this.graph.hasNode(vIdStr)) {
                            this.graph.addNode(vIdStr, { lat: vCoord.lat, lon: vCoord.lon, degree: 0 });
                        }

                        let dist = this.haversine(uCoord.lat, uCoord.lon, vCoord.lat, vCoord.lon);
                        // Multiply distance for avoided roads to discourage their use in routing.
                        // This is a soft penalty, not a hard block — findPath/findClosestTarget
                        // weight by distance without excluding isAvoided links, so a route that
                        // genuinely needs a trunk segment (e.g. pins dropped directly on one)
                        // still uses it; it's just deprioritized when a real alternative exists.
                        // trunk: 12x with "Avoid Highways" on (prefer alternatives), 2x with it
                        // off (still nudge away from at-grade highway crossings, but let a
                        // direct route use it freely).
                        // trunk_link/motorway_link (on/off ramps): same idea — 30x by default
                        // so a route doesn't wander onto one for no reason, but only 5x with
                        // "Avoid Highways" off so a route that actually needs the ramp (e.g. to
                        // reach a trunk road pins were dropped on) can still take it.
                        // User-marked avoided roads (issue #45): matched by proximity to the
                        // client's persisted avoid-list, same as isRidden below. Checked before
                        // the category multipliers so a manually-avoided trunk road, say, still
                        // gets the heavier user penalty rather than the smaller category one.
                        const isUserAvoided = this.checkIfUserAvoided(uCoord, vCoord);
                        if (isUserAvoided) {
                            dist *= strengthOption(options?.avoidStrength, DEFAULT_AVOID_STRENGTH);
                            isAvoided = true;
                        } else if (highway === 'trunk') {
                            dist *= options?.avoidHighways ? 12 : 2;
                        } else if (highway === 'motorway_link' || highway === 'trunk_link') {
                            dist *= options?.avoidHighways ? 30 : 5;
                        } else if (isAvoided) {
                            dist *= 50;
                        }
                        // Mild preference, not a routing override: a real detour still wins
                        // on distance, but a bike lane breaks ties with an otherwise-equal
                        // alternative and nudges a close call its way.
                        if (hasBikeLane) {
                            dist *= 0.9;
                        }
                        const isPreferred = !isAvoided && this.checkIfUserPreferred(uCoord, vCoord);
                        if (isPreferred) {
                            dist /= strengthOption(options?.preferStrength, DEFAULT_PREFER_STRENGTH);
                        }
                        const isRidden = wayEdges[i].isRidden;
                        const edgeData: EdgeData = {
                            id: way.id.toString(),
                            weight: dist,
                            name: way.tags?.name,
                            highway: highway, // Store highway type for debugging/filtering
                            isRidden,
                            isAvoided,
                            isUserAvoided,
                            isPreferred,
                            hasConstruction,
                            hasBikeLane
                        };

                        // Links are directed: a one-way street only gets a link in its legal
                        // direction, so every directed search can never route against it.
                        if (direction !== 'backward') this.graph.addLink(uIdStr, vIdStr, { ...edgeData });
                        if (direction !== 'forward') this.graph.addLink(vIdStr, uIdStr, { ...edgeData });
                    }
                }
            }
        }
    }

    // The matched ridden overlay (lib/riddenRoads.ts) follows OSM geometry vertex for
    // vertex, and the client sends it along with the raw GPS. An OSM edge whose exact
    // vertex pair appears consecutively in it is ridden by definition -- no proximity
    // guess needed. checkIfRidden alone can't credit very short edges (its endpoint
    // exclusion leaves almost no match window), which left 5-20m slivers at street ends
    // "required" and pulled area routes down already-ridden streets to cover them.
    private findOverlayRiddenEdges(data: OverpassResponse, nodesMap: Map<number, { lat: number, lon: number }>, riddenRoads: [number, number][][] | null): Set<string> {
        const matched = new Set<string>();
        if (!riddenRoads || riddenRoads.length === 0) return matched;
        const osmEdges = new Set<string>();
        for (const elem of data.elements) {
            if (elem.type !== 'way') continue;
            const way = elem as OSMWay;
            if (!way.nodes) continue;
            for (let i = 0; i < way.nodes.length - 1; i++) {
                const u = way.geometry?.[i] || nodesMap.get(way.nodes[i]);
                const v = way.geometry?.[i + 1] || nodesMap.get(way.nodes[i + 1]);
                if (u && v) osmEdges.add(edgeCoordKey(u, v));
            }
        }
        for (const line of riddenRoads) {
            for (let i = 0; i < line.length - 1; i++) {
                const key = edgeCoordKey({ lat: line[i][0], lon: line[i][1] }, { lat: line[i + 1][0], lon: line[i + 1][1] });
                if (osmEdges.has(key)) matched.add(key);
            }
        }
        return matched;
    }

    private buildRiddenIndex(riddenRoads: [number, number][][]): void {
        this.riddenIndex = this.buildProximityIndex(riddenRoads);
    }

    /** Builds a spatial index of interpolated points along a set of GPS/road traces, for proximity matching against graph edges. Each point carries the local travel bearing so matching can reject perpendicular spurs the rider only passed near, not along (see checkProximity). */
    private buildProximityIndex(roads: [number, number][][]): Map<string, [number, number, number][]> {
        const index = new Map<string, [number, number, number][]>();
        // Real GPS traces (especially Strava's summary_polyline) can have consecutive
        // points 50-100m+ apart -- far enough that many short OSM edges between them
        // never get a nearby candidate point at all. The client's own ridden overlay
        // (lib/riddenRoads.ts, dedupeRiddenRoads) already solves this by interpolating
        // extra points every ~12m along each GPS segment before matching, which is why
        // it can look fully covered while this index, built from the raw points alone,
        // left most edges with zero candidates nearby. Mirror that here.
        const STEP_M = 12;
        const addPoint = (lat: number, lon: number, bearing: number) => {
            const cellLat = Math.floor(lat / GRID_DEG);
            const cellLon = Math.floor(lon / GRID_DEG);
            const key = `${cellLat}:${cellLon}`;
            let bucket = index.get(key);
            if (!bucket) { bucket = []; index.set(key, bucket); }
            bucket.push([lat, lon, bearing]);
        };
        for (const activity of roads) {
            for (let i = 0; i < activity.length; i++) {
                const [lat1, lon1] = activity[i];
                // Bearing of the segment leading out of this point (or, for the final
                // point, the segment leading into it) -- used to tell "GPS point sitting
                // near this edge while traveling along it" from "GPS point on a different,
                // perpendicular street that happens to pass within snap distance."
                let bearing = 0;
                if (i + 1 < activity.length) {
                    bearing = this.bearing(lat1, lon1, activity[i + 1][0], activity[i + 1][1]);
                } else if (i > 0) {
                    bearing = this.bearing(activity[i - 1][0], activity[i - 1][1], lat1, lon1);
                }
                addPoint(lat1, lon1, bearing);
                if (i + 1 < activity.length) {
                    const [lat2, lon2] = activity[i + 1];
                    const mPerDegLon = 111320 * Math.cos(lat1 * Math.PI / 180);
                    const distM = Math.hypot((lat2 - lat1) * 111320, (lon2 - lon1) * mPerDegLon);
                    const steps = Math.floor(distM / STEP_M);
                    for (let k = 1; k < steps; k++) {
                        const t = k / steps;
                        addPoint(lat1 + (lat2 - lat1) * t, lon1 + (lon2 - lon1) * t, bearing);
                    }
                }
            }
        }
        return index;
    }

    /** Compass bearing in degrees [0, 360) from point 1 to point 2. */
    private bearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
        const φ1 = lat1 * Math.PI / 180, φ2 = lat2 * Math.PI / 180;
        const Δλ = (lon2 - lon1) * Math.PI / 180;
        const y = Math.sin(Δλ) * Math.cos(φ2);
        const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
        return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    }

    private checkIfRidden(u: { lat: number, lon: number }, v: { lat: number, lon: number }, riddenRoads: [number, number][][] | null): boolean {
        if (!riddenRoads || riddenRoads.length === 0 || !this.riddenIndex) return false;
        return this.checkProximity(u, v, this.riddenIndex);
    }

    private checkIfUserAvoided(u: { lat: number, lon: number }, v: { lat: number, lon: number }): boolean {
        if (!this.avoidedIndex) return false;
        return this.checkProximity(u, v, this.avoidedIndex);
    }

    private checkIfUserPreferred(u: { lat: number, lon: number }, v: { lat: number, lon: number }): boolean {
        if (!this.preferredIndex) return false;
        return this.checkProximity(u, v, this.preferredIndex);
    }

    private checkProximity(u: { lat: number, lon: number }, v: { lat: number, lon: number }, index: Map<string, [number, number, number][]>): boolean {

        // Use segment-to-point distance: for each Strava GPS point near this edge,
        // compute the perpendicular distance to the segment u→v rather than checking
        // fixed sample positions. This handles sparse summary_polylines correctly — a
        // GPS point 100m along a 200m edge will be caught regardless of where u/v fall.
        //
        // 25m was too tight for real-world GPS accuracy: a live diagnostic against a
        // production dataset showed a large cluster of genuinely-ridden edges whose
        // closest matching point was 26-52m away (urban tree cover / building canyons
        // degrade phone GPS well beyond open-sky accuracy), so they were silently
        // treated as never-ridden. 50m catches that whole cluster while staying well
        // under the ~60-100m typical spacing between parallel residential streets in a
        // dense grid, so it shouldn't start crediting the wrong street.
        const thresholdMeters = 50;

        // Collect all grid cells that overlap the edge bounding box + threshold.
        // Longitude degrees are shorter than latitude degrees in real distance away
        // from the equator (scaled by cos(latitude) -- at Spokane's ~47.65°N, about
        // 33% shorter), so converting the threshold to a single flat degrees-per-meter
        // figure and applying it to both axes under-sized the east-west search
        // window: real ridden points within the threshold, offset mostly east-west,
        // sat just outside the (too-narrow) longitude cell range and were never even
        // considered, let alone measured. Pad lat/lon separately.
        const cosLat = Math.cos(((u.lat + v.lat) / 2) * Math.PI / 180);
        const minLat = Math.min(u.lat, v.lat);
        const maxLat = Math.max(u.lat, v.lat);
        const minLon = Math.min(u.lon, v.lon);
        const maxLon = Math.max(u.lon, v.lon);
        const padLat = thresholdMeters / 111320;
        const padLon = thresholdMeters / (111320 * cosLat);

        const cellMinLat = Math.floor((minLat - padLat) / GRID_DEG);
        const cellMaxLat = Math.floor((maxLat + padLat) / GRID_DEG);
        const cellMinLon = Math.floor((minLon - padLon) / GRID_DEG);
        const cellMaxLon = Math.floor((maxLon + padLon) / GRID_DEG);

        // Pre-compute segment in flat (meter-like) coords for projection
        const uX = u.lon * cosLat, uY = u.lat;
        const vX = v.lon * cosLat, vY = v.lat;
        const dx = vX - uX, dy = vY - uY;
        const lenSq = dx * dx + dy * dy;

        // The endpoint exclusion below was a *fraction* of this edge's own length (5%),
        // which starves short edges — most urban block-to-block edges are only 30-100m,
        // so the "safe middle zone" a real GPS point needs to land in shrinks to a few
        // meters (or the exclusion swallows the whole edge), especially with Strava's
        // coarser summary-polyline sampling. Genuinely-ridden short residential blocks
        // then almost never matched, so isRidden stayed false and they got required
        // again by area/lasso coverage despite being visibly ridden. Use a fixed
        // absolute distance instead (roughly an intersection's radius) so short edges
        // aren't disproportionately excluded, capped so it can never eat the whole edge.
        const edgeLengthMeters = Math.sqrt(lenSq) * 111320;
        const ENDPOINT_EXCLUSION_METERS = 10;
        const tExclusion = edgeLengthMeters > 0 ? Math.min(0.4, ENDPOINT_EXCLUSION_METERS / edgeLengthMeters) : 0;

        // Edge bearing, for rejecting GPS points that are merely nearby (e.g. on a
        // through-street) rather than traveling along this edge. A short dead-end
        // spur branching off a main road sits well within the 50m threshold of GPS
        // points on that main road, but the rider's travel direction there is
        // perpendicular to the spur, not along it -- proximity alone was crediting
        // those spurs as ridden. Compare mod 180 since travel could be in either
        // direction along the edge.
        const edgeBearing = this.bearing(uY, uX / cosLat, vY, vX / cosLat) % 180;
        // Sparse real-world GPS traces (summary_polylines, occasional dropped
        // points) plus genuine road curvature routinely put a real ridden
        // point's local bearing well off the edge's own bearing, even at
        // moderate distance from it (sharp turns, doglegs, sparse sampling
        // near intersections) -- a tighter threshold regressed
        // lib/graph.realworld.test.ts's brute-force-verified route distances
        // by un-crediting real coverage. Close matches (under
        // BEARING_CHECK_DISTANCE_METERS) skip the check entirely. 85 degrees
        // still rejects the near-exactly-perpendicular case a dead-end spur
        // branching off a through-street produces, without touching the wide
        // range of real-world angle noise short of that.
        const MAX_BEARING_DIFF_DEG = 85;
        const BEARING_CHECK_DISTANCE_METERS = 20;

        for (let cLat = cellMinLat; cLat <= cellMaxLat; cLat++) {
            for (let cLon = cellMinLon; cLon <= cellMaxLon; cLon++) {
                const bucket = index.get(`${cLat}:${cLon}`);
                if (!bucket) continue;
                for (const point of bucket) {
                    // Project point onto segment, clamp to [0,1], measure distance.
                    // Skip endpoint hits (within tExclusion of either end): a GPS point
                    // at an intersection is shared by all roads meeting there, so it
                    // cannot prove the rider actually traveled *this* segment.
                    const pX = point[1] * cosLat, pY = point[0];
                    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((pX - uX) * dx + (pY - uY) * dy) / lenSq));
                    if (t < tExclusion || t > 1 - tExclusion) continue;
                    const closestLat = uY + t * dy;
                    const closestLon = (uX + t * dx) / cosLat;
                    const dist = this.haversine(point[0], point[1], closestLat, closestLon);
                    if (dist >= thresholdMeters) continue;
                    if (dist >= BEARING_CHECK_DISTANCE_METERS) {
                        const bearingDiff = Math.abs(point[2] % 180 - edgeBearing);
                        if (Math.min(bearingDiff, 180 - bearingDiff) > MAX_BEARING_DIFF_DEG) continue;
                    }
                    return true;
                }
            }
        }
        return false;
    }

    private haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
        const R = 6371e3;
        const φ1 = lat1 * Math.PI / 180;
        const φ2 = lat2 * Math.PI / 180;
        const Δφ = (lat2 - lat1) * Math.PI / 180;
        const Δλ = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return R * c;
    }

    private calculateBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
        const phi1 = lat1 * Math.PI / 180;
        const phi2 = lat2 * Math.PI / 180;
        const lambda1 = lon1 * Math.PI / 180;
        const lambda2 = lon2 * Math.PI / 180;
        const y = Math.sin(lambda2 - lambda1) * Math.cos(phi2);
        const x = Math.cos(phi1) * Math.sin(phi2) -
                  Math.sin(phi1) * Math.cos(phi2) * Math.cos(lambda2 - lambda1);
        const theta = Math.atan2(y, x);
        return (theta * 180 / Math.PI + 360) % 360;
    }

    private getAngleDifference(b1: number, b2: number): number {
        let diff = Math.abs(b1 - b2);
        if (diff > 180) {
            diff = 360 - diff;
        }
        return diff;
    }

    /** Min-weight perfect matching of odd nodes: greedy plus random starts, each refined with 2-opt. */
    private matchOddNodes(oddArray: string[], distMatrix: Map<string, Map<string, number>>): { matching: { u: string, v: string, weight: number }[], totalWeight: number, attempts: number } {
        // Greedy alone can get stuck in local minima; try multiple starts to find better matchings
        const allPairs: { u: string, v: string, weight: number }[] = [];
        for (let i = 0; i < oddArray.length; i++) {
            for (let j = i + 1; j < oddArray.length; j++) {
                const u = oddArray[i];
                const v = oddArray[j];
                const weight = distMatrix.get(u)?.get(v);
                if (weight !== undefined) {
                    allPairs.push({ u, v, weight });
                }
            }
        }

        let bestMatching: { u: string, v: string, weight: number }[] | null = null;
        let bestTotalWeight = Infinity;

        // Try greedy + multiple random starts to escape local minima
        const numStartAttempts = Math.min(5, Math.ceil(oddArray.length / 2));

        for (let attempt = 0; attempt < numStartAttempts; attempt++) {
            let currentMatches: { u: string, v: string, weight: number }[] = [];

            if (attempt === 0) {
                // First: greedy by edge weight
                allPairs.sort((a, b) => a.weight - b.weight);
                const unmatched = new Set(oddArray);
                for (const pair of allPairs) {
                    if (unmatched.has(pair.u) && unmatched.has(pair.v)) {
                        unmatched.delete(pair.u);
                        unmatched.delete(pair.v);
                        currentMatches.push({ u: pair.u, v: pair.v, weight: pair.weight });
                    }
                }
            } else {
                const shuffled = allPairs.slice();
                for (let k = shuffled.length - 1; k > 0; k--) {
                    const swap = Math.floor(Math.random() * (k + 1));
                    const tmp = shuffled[k];
                    shuffled[k] = shuffled[swap];
                    shuffled[swap] = tmp;
                }
                const unmatched = new Set(oddArray);
                for (const pair of shuffled) {
                    if (unmatched.has(pair.u) && unmatched.has(pair.v)) {
                        unmatched.delete(pair.u);
                        unmatched.delete(pair.v);
                        currentMatches.push({ u: pair.u, v: pair.v, weight: pair.weight });
                    }
                }
            }

            // 3. Apply 2-opt refinement to this matching
            let improved = true;
            let iterations = 0;
            while (improved && iterations < 200) {
                improved = false;
                iterations++;
                for (let i = 0; i < currentMatches.length; i++) {
                    for (let j = i + 1; j < currentMatches.length; j++) {
                        const m1 = currentMatches[i];
                        const m2 = currentMatches[j];

                        const currentWeight = m1.weight + m2.weight;

                        // Option A: Pair (m1.u, m2.u) and (m1.v, m2.v)
                        const w_u1u2 = distMatrix.get(m1.u)?.get(m2.u) ?? Infinity;
                        const w_v1v2 = distMatrix.get(m1.v)?.get(m2.v) ?? Infinity;
                        const sumA = w_u1u2 + w_v1v2;

                        // Option B: Pair (m1.u, m2.v) and (m1.v, m2.u)
                        const w_u1v2 = distMatrix.get(m1.u)?.get(m2.v) ?? Infinity;
                        const w_v1u2 = distMatrix.get(m1.v)?.get(m2.u) ?? Infinity;
                        const sumB = w_u1v2 + w_v1u2;

                        // Compare and swap if better
                        if (sumA < currentWeight && sumA <= sumB) {
                            currentMatches[i] = { u: m1.u, v: m2.u, weight: w_u1u2 };
                            currentMatches[j] = { u: m1.v, v: m2.v, weight: w_v1v2 };
                            improved = true;
                            break;
                        } else if (sumB < currentWeight) {
                            currentMatches[i] = { u: m1.u, v: m2.v, weight: w_u1v2 };
                            currentMatches[j] = { u: m1.v, v: m2.u, weight: w_v1u2 };
                            improved = true;
                            break;
                        }
                    }
                    if (improved) break;
                }
            }

            const totalWeight = currentMatches.reduce((sum, m) => sum + m.weight, 0);
            if (totalWeight < bestTotalWeight) {
                bestTotalWeight = totalWeight;
                bestMatching = currentMatches;
            }
        }

        return { matching: bestMatching ?? [], totalWeight: bestTotalWeight, attempts: numStartAttempts };
    }

    // With no fixed end, picks where the trail should finish when the rider then heads
    // to `toward`: the node whose pairing with `toward` gives the cheapest matching,
    // which counts both the doubling the end choice causes and the ride there. Uses
    // plain distance rather than the ridden-weighted matching cost, since this is about
    // how far the rider goes; the route's own matching still runs with its usual
    // weights once the end is fixed.
    private chooseEndTowardReturn(oddNodes: Set<string>, startNode: string, toward: { lat: number, lon: number }): string | null {
        const towardNode = this.findClosestNode(toward.lat, toward.lon);
        if (!towardNode || towardNode === startNode) return null;
        const odd = new Set(oddNodes);
        for (const n of [startNode, towardNode]) if (odd.has(n)) odd.delete(n); else odd.add(n);
        // towardNode was already an odd node of the area itself: finishing there costs nothing extra.
        if (!odd.has(towardNode)) return towardNode;
        const oddArray = Array.from(odd);
        const dist = new Map<string, Map<string, number>>();
        for (const u of oddArray) dist.set(u, this.findAllTargetWeights(u, odd, 1));
        const pair = this.matchOddNodes(oddArray, dist).matching.find(m => m.u === towardNode || m.v === towardNode);
        if (!pair) return null;
        return pair.u === towardNode ? pair.v : pair.u;
    }

    private buildGeographicEulerianTrail(edges: { u: string, v: string, data: any }[], startNodeId: string | null): string[] {
        const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;
        const adj = new Map<string, { id: number, target: string, isConnector: boolean }[]>();
        let edgeCounter = 0;

        // Track which geometric edges (u-v pairs) have duplicates so we can prefer
        // "fresh" edges over edges whose copies have already been walked.
        const edgePairKey = (a: string, b: string) => a < b ? `${a}|${b}` : `${b}|${a}`;
        const edgePairCount = new Map<string, number>();

        for (const e of edges) {
            const id = edgeCounter++;
            if (!adj.has(e.u)) adj.set(e.u, []);
            if (!adj.has(e.v)) adj.set(e.v, []);
            const isConnector = !!(e.data.isVirtual || e.data.isRidden);
            adj.get(e.u)!.push({ id, target: e.v, isConnector });
            adj.get(e.v)!.push({ id, target: e.u, isConnector });

            const key = edgePairKey(e.u, e.v);
            edgePairCount.set(key, (edgePairCount.get(key) || 0) + 1);
        }

        // Track per-pair used count so we can detect "first traversal of a doubled pair" vs second.
        const edgePairUsed = new Map<string, number>();

        let startNode = startNodeId || edges[0].u;
        const oddNodes = Array.from(adj.entries()).filter(([_, neighbors]) => neighbors.length % 2 !== 0).map(([node]) => node);

        if (oddNodes.length > 0) {
            if (oddNodes.length === 2) {
                if (!startNodeId || !oddNodes.includes(startNodeId)) {
                    startNode = oddNodes[0];
                }
            } else {
                throw new Error(`Graph is not Eulerian (${oddNodes.length} odd nodes)`);
            }
        }

        const usedEdges = new Set<number>();
        const stack: string[] = [startNode];
        const trailPath: string[] = [];

        while (stack.length > 0) {
            const curr = stack[stack.length - 1];
            const neighbors = adj.get(curr) || [];

            const unused = neighbors.filter(n => !usedEdges.has(n.id));

            if (unused.length === 0) {
                trailPath.push(stack.pop()!);
            } else {
                let bestIdx = 0;

                if (unused.length > 1) {
                    const prevNodeId = stack.length >= 2 ? stack[stack.length - 2] : null;
                    const prevNode = prevNodeId ? this.graph.getNode(prevNodeId) : null;
                    const currNode = this.graph.getNode(curr);
                    const inBearing = (prevNode && currNode)
                        ? this.calculateBearing(prevNode.data.lat, prevNode.data.lon, currNode.data.lat, currNode.data.lon)
                        : null;

                    let bestScore = -Infinity;
                    for (let i = 0; i < unused.length; i++) {
                        const candidate = unused[i];
                        const nextNodeId = candidate.target;
                        // Prefer the legal direction of a one-way street; anything left
                        // wrong-way is detoured by repairOnewayViolations afterwards.
                        const wrongWayPenalty = this.graph.getLink(curr, nextNodeId) ? 0 : 20000;

                        const pairKey = edgePairKey(curr, nextNodeId);
                        const pairTotal = edgePairCount.get(pairKey) || 1;
                        const pairUsed = edgePairUsed.get(pairKey) || 0;
                        // If this is a duplicate edge AND its first copy was already used,
                        // we're about to do a "second traversal" of a doubled road.
                        const isSecondTraversal = pairTotal > 1 && pairUsed > 0;

                        if (nextNodeId === prevNodeId) {
                            // An immediate U-turn is allowed only to finish the second copy
                            // of the edge we just rode (out-and-back on a doubled spur).
                            // On a bike that's a natural maneuver, and for turn-by-turn
                            // navigation it beats jaunting onto connector roads first.
                            const score = (isSecondTraversal ? -5000 : -1e9) - wrongWayPenalty;
                            if (score > bestScore) { bestScore = score; bestIdx = i; }
                            continue;
                        }

                        // Tiers: fresh required edges (0) > spur-finishing U-turn (-5000,
                        // above) > connectors over ridden/virtual roads that cover nothing
                        // new (-8000) > deferred second traversals (-10000).
                        const isConnector = pairTotal === 1 && candidate.isConnector;
                        let score = (isSecondTraversal ? -10000 : (isConnector ? -8000 : 0)) - wrongWayPenalty;

                        // Tiebreaker: bearing (prefer continuing straight)
                        if (inBearing !== null && currNode) {
                            const nextNode = this.graph.getNode(nextNodeId);
                            if (nextNode) {
                                const outBearing = this.calculateBearing(currNode.data.lat, currNode.data.lon, nextNode.data.lat, nextNode.data.lon);
                                const diff = this.getAngleDifference(inBearing, outBearing);
                                score += -diff;
                            }
                        }

                        if (score > bestScore) {
                            bestScore = score;
                            bestIdx = i;
                        }
                    }
                }

                const next = unused[bestIdx];
                usedEdges.add(next.id);
                const pairKey = edgePairKey(curr, next.target);
                edgePairUsed.set(pairKey, (edgePairUsed.get(pairKey) || 0) + 1);
                stack.push(next.target);
            }
        }

        trailPath.reverse();

        if (usedEdges.size < edges.length) {
            throw new Error(`Partial solution - disconnected graph detected. Traversed ${usedEdges.size} of ${edges.length} edges.`);
        }

        // Log U-turn density to detect zig-zag patterns
        let uTurns = 0;
        for (let i = 1; i < trailPath.length - 1; i++) {
            const prevNode = this.graph.getNode(trailPath[i-1]);
            const currNode = this.graph.getNode(trailPath[i]);
            const nextNode = this.graph.getNode(trailPath[i+1]);
            if (prevNode && currNode && nextNode) {
                const inBearing = this.calculateBearing(prevNode.data.lat, prevNode.data.lon, currNode.data.lat, currNode.data.lon);
                const outBearing = this.calculateBearing(currNode.data.lat, currNode.data.lon, nextNode.data.lat, nextNode.data.lon);
                const diff = this.getAngleDifference(inBearing, outBearing);
                if (diff > 150) { // >150 degrees = approximate U-turn
                    uTurns++;
                }
            }
        }
        const uTurnPercent = (uTurns / Math.max(1, trailPath.length - 2) * 100).toFixed(1);
        console.log(`${ts()} Trail U-turn density: ${uTurns}/${trailPath.length} (${uTurnPercent}%)`);

        if (uTurns > trailPath.length * 0.08) {
            console.warn(`${ts()} Detected zig-zag pattern - post-processing to reduce sharp turns`);

            // Post-process: detect and fix adjacent sharp turns by reordering
            // A zig-zag looks like: ...A -> B -> C... where angle(A->B->C) > 120 degrees
            // We'll try to find segments that backtrack and defer them to the end
            const improved: string[] = [];
            const deferred: string[][] = [];
            let i = 0;

            while (i < trailPath.length) {
                improved.push(trailPath[i]);

                // Look ahead for sharp turn patterns
                if (i < trailPath.length - 2) {
                    const prevNode = this.graph.getNode(trailPath[i]);
                    const currNode = this.graph.getNode(trailPath[i + 1]);
                    const nextNode = this.graph.getNode(trailPath[i + 2]);

                    if (prevNode && currNode && nextNode) {
                        const inBearing = this.calculateBearing(prevNode.data.lat, prevNode.data.lon, currNode.data.lat, currNode.data.lon);
                        const outBearing = this.calculateBearing(currNode.data.lat, currNode.data.lon, nextNode.data.lat, nextNode.data.lon);
                        const diff = this.getAngleDifference(inBearing, outBearing);

                        // If we detect a sharp turn, try to batch subsequent sharp turns together
                        if (diff > 120) {
                            const segment = [trailPath[i + 1]];
                            let j = i + 2;
                            // Collect consecutive points involved in sharp turns
                            while (j < trailPath.length && j < i + 8) {
                                const p1 = this.graph.getNode(trailPath[j - 1]);
                                const p2 = this.graph.getNode(trailPath[j]);
                                const p3 = j + 1 < trailPath.length ? this.graph.getNode(trailPath[j + 1]) : null;

                                if (p1 && p2 && p3) {
                                    const b1 = this.calculateBearing(p1.data.lat, p1.data.lon, p2.data.lat, p2.data.lon);
                                    const b2 = this.calculateBearing(p2.data.lat, p2.data.lon, p3.data.lat, p3.data.lon);
                                    const d = this.getAngleDifference(b1, b2);
                                    if (d > 120) {
                                        segment.push(trailPath[j]);
                                        j++;
                                    } else {
                                        break;
                                    }
                                } else {
                                    break;
                                }
                            }
                            if (segment.length > 2) {
                                deferred.push(segment);
                                i += segment.length;
                                continue;
                            }
                        }
                    }
                }
                i++;
            }

            // Append deferred segments (they'll be at the end, but at least not interleaved)
            for (const segment of deferred) {
                improved.push(...segment);
            }

            if (improved.length === trailPath.length) {
                // Recompute U-turn count
                let uTurns2 = 0;
                for (let i = 1; i < improved.length - 1; i++) {
                    const prevNode = this.graph.getNode(improved[i-1]);
                    const currNode = this.graph.getNode(improved[i]);
                    const nextNode = this.graph.getNode(improved[i+1]);
                    if (prevNode && currNode && nextNode) {
                        const inBearing = this.calculateBearing(prevNode.data.lat, prevNode.data.lon, currNode.data.lat, currNode.data.lon);
                        const outBearing = this.calculateBearing(currNode.data.lat, currNode.data.lon, nextNode.data.lat, nextNode.data.lon);
                        const diff = this.getAngleDifference(inBearing, outBearing);
                        if (diff > 150) uTurns2++;
                    }
                }
                console.log(`${ts()}   After post-processing: ${uTurns2}/${improved.length} U-turns (${(uTurns2 / improved.length * 100).toFixed(1)}%)`);
                return improved;
            }
        }

        return trailPath;
    }

    private countOnewayViolations(trail: string[]): number {
        let count = 0;
        for (let i = 0; i < trail.length - 1; i++) {
            if (!this.graph.getLink(trail[i], trail[i + 1]) && this.graph.getLink(trail[i + 1], trail[i])) count++;
        }
        return count;
    }

    // The Eulerian trail is built over an undirected multigraph, so it can still walk a
    // one-way street backwards. Each such step becomes the shortest legal detour, and any
    // required one-way street that was only ever walked backwards gets a legal pass spliced
    // in where the route reaches its start. Inserting there is optimal for a closed detour:
    // any loop x -> from -> to -> x costs at least the edge plus the shortest to -> from path.
    public repairOnewayViolations(trail: string[], requiredOneways: Set<string>): string[] {
        const isWrongWay = (a: string, b: string) => !this.graph.getLink(a, b) && !!this.graph.getLink(b, a);
        const route: string[] = trail.length > 0 ? [trail[0]] : [];
        const wrongWay: [string, string][] = [];
        for (let i = 0; i < trail.length - 1; i++) {
            if (!isWrongWay(trail[i], trail[i + 1])) { route.push(trail[i + 1]); continue; }
            // Detour around a whole run of consecutive wrong-way steps at once; detouring
            // each block of a one-way boulevard separately loops around every block.
            let end = i + 1;
            while (end < trail.length - 1 && isWrongWay(trail[end], trail[end + 1])) end++;
            const detour = this.findPath(trail[i], trail[end]);
            if (detour.length === 0) {
                console.warn(`${ts()} No legal detour around one-way ${trail[end]} -> ${trail[i]}; leaving it as-is.`);
                route.push(...trail.slice(i + 1, end + 1));
            } else {
                for (const seg of detour) route.push(seg.idNext);
                for (let k = i; k < end; k++) {
                    if (requiredOneways.has(`${trail[k + 1]}|${trail[k]}`)) wrongWay.push([trail[k + 1], trail[k]]);
                }
            }
            i = end - 1;
        }

        for (const [from, to] of wrongWay) {
            const covered = route.some((n, i) => n === from && route[i + 1] === to);
            if (covered) continue;
            const at = route.indexOf(from);
            const back = this.findPath(to, from);
            if (at === -1 || back.length === 0) {
                console.warn(`${ts()} Could not add a legal pass over one-way ${from} -> ${to}.`);
                continue;
            }
            route.splice(at + 1, 0, to, ...back.map(seg => seg.idNext));
        }
        if (wrongWay.length > 0) console.log(`${ts()} Repaired ${wrongWay.length} wrong-way one-way traversal(s).`);
        return route;
    }

    public pruneDisconnectedComponents() {
        if (this.graph.getNodesCount() === 0) return;
        const visited = new Set<string>();
        const components: string[][] = [];
        this.graph.forEachNode((node) => {
            if (!visited.has(node.id.toString())) {
                const component: string[] = [];
                const stack = [node.id.toString()];
                visited.add(node.id.toString());
                while (stack.length > 0) {
                    const u = stack.pop()!;
                    component.push(u);
                    this.graph.getNode(u)?.links?.forEach((link: any) => {
                        const v = (link.fromId === u ? link.toId : link.fromId).toString();
                        if (!visited.has(v)) {
                            visited.add(v);
                            stack.push(v);
                        }
                    });
                }
                components.push(component);
            }
        });
        if (components.length <= 1) return;
        components.sort((a, b) => b.length - a.length);
        for (let i = 1; i < components.length; i++) {
            for (const nodeId of components[i]) {
                this.graph.removeNode(nodeId);
            }
        }
    }

    public findAllTargets(fromId: string, targetIds: Set<string>, allowedLinks?: Set<string>, riddenPenalty: number = DEFAULT_RIDDEN_PENALTY): Map<string, { path: { id: string, idNext: string, weight: number }[], weight: number }> {
        const distances = new Map<string, number>();
        const previous = new Map<string, { id: string, weight: number }>();
        const queue = new MinHeap<{ id: string; weight: number }>();
        queue.push({ id: fromId, weight: 0 }, 0);
        distances.set(fromId, 0);

        const results = new Map<string, { path: { id: string, idNext: string, weight: number }[], weight: number }>();
        const targetsLeft = new Set(targetIds);
        targetsLeft.delete(fromId);

        while (queue.size() > 0) {
            const { id: u, weight: distU } = queue.pop()!;

            // Stale entry: a better path to u was already processed.
            const known = distances.get(u);
            if (known !== undefined && known < distU) continue;

            if (targetsLeft.has(u)) {
                const p: { id: string, idNext: string, weight: number }[] = [];
                let curr = u;
                while (curr !== fromId) {
                    const prev = previous.get(curr)!;
                    p.unshift({ id: prev.id, idNext: curr, weight: prev.weight });
                    curr = prev.id;
                }
                results.set(u, { path: p, weight: distU });
                targetsLeft.delete(u);
                if (targetsLeft.size === 0) break;
            }

            const node = this.graph.getNode(u);
            node?.links?.forEach((link: any) => {
                if (allowedLinks && !allowedLinks.has(link.id)) return;
                if (link.fromId !== u) return;
                const v = link.toId.toString();
                // Penalise ridden roads heavily so T-join matching prefers unridden bridges
                const weight = link.data.weight * (link.data.isRidden ? riddenPenalty : 1);
                const alt = distU + weight;

                if (!distances.has(v) || alt < distances.get(v)!) {
                    distances.set(v, alt);
                    previous.set(v, { id: u, weight });
                    queue.push({ id: v, weight: alt }, alt);
                }
            });
        }
        return results;
    }

    /**
     * Shortest-path weights from one node to a set of targets, without building
     * the paths themselves.
     *
     * The odd-node matching step needs an all-pairs distance matrix over what
     * can be hundreds of nodes, but only ever compares weights — it doesn't
     * touch a path until the final matching is chosen. Materializing a path per
     * pair is what made that step run out of memory on large selections: 206
     * odd nodes means ~42,000 paths held at once, each potentially hundreds of
     * segments long across a miles-wide graph. Weights alone are two numbers
     * per pair, so the caller reconstructs the handful of paths it actually
     * needs afterwards.
     */
    public findAllTargetWeights(fromId: string, targetIds: Set<string>, riddenPenalty: number = DEFAULT_RIDDEN_PENALTY): Map<string, number> {
        const distances = new Map<string, number>();
        const queue = new MinHeap<{ id: string; weight: number }>();
        queue.push({ id: fromId, weight: 0 }, 0);
        distances.set(fromId, 0);

        const results = new Map<string, number>();
        const targetsLeft = new Set(targetIds);
        targetsLeft.delete(fromId);

        while (queue.size() > 0) {
            const { id: u, weight: distU } = queue.pop()!;

            const known = distances.get(u);
            if (known !== undefined && known < distU) continue;

            if (targetsLeft.has(u)) {
                results.set(u, distU);
                targetsLeft.delete(u);
                if (targetsLeft.size === 0) break;
            }

            const node = this.graph.getNode(u);
            node?.links?.forEach((link: any) => {
                if (link.fromId !== u) return;
                const v = link.toId.toString();
                const weight = link.data.weight * (link.data.isRidden ? riddenPenalty : 1);
                const alt = distU + weight;
                if (!distances.has(v) || alt < distances.get(v)!) {
                    distances.set(v, alt);
                    queue.push({ id: v, weight: alt }, alt);
                }
            });
        }
        return results;
    }

    /**
     * Like findClosestTarget, but caps how far ridden/backtrack penalties (penalizedLinks)
     * are allowed to detour the result. Point-to-point mode has no bounded area to fall back
     * on the way the CPP solver does, so a heavily-penalized route can wander several blocks
     * out of its way just to dodge one already-ridden segment — technically "preferring fresh
     * streets" but not what placing two waypoints on the same street means to the user. If the
     * penalized route's actual (unpenalized) distance exceeds capRatio times the real shortest
     * path between the same two nodes, the real shortest path is returned instead.
     */
    public findClosestTargetCapped(
        fromId: string,
        targetIds: Set<string>,
        penalizedLinks: Map<string, number> | undefined,
        capRatio: number = 1.3
    ): { path: { id: string, idNext: string, weight: number }[], targetId: string } | null {
        const penalizedResult = this.findClosestTarget(fromId, targetIds, undefined, penalizedLinks);
        if (!penalizedResult || !penalizedLinks) return penalizedResult;

        const rawResult = this.findClosestTarget(fromId, new Set([penalizedResult.targetId]), undefined, undefined);
        if (!rawResult) return penalizedResult;

        const realDistance = (path: { id: string, idNext: string }[]) => path.reduce((sum, seg) => {
            const link = this.graph.getLink(seg.id, seg.idNext);
            return sum + (link ? link.data.weight : 0);
        }, 0);

        const penalizedRealDistance = realDistance(penalizedResult.path);
        const rawDistance = realDistance(rawResult.path);

        if (rawDistance > 0 && penalizedRealDistance > rawDistance * capRatio) {
            return rawResult;
        }
        return penalizedResult;
    }

    public findClosestTarget(
        fromId: string,
        targetIds: Set<string>,
        allowedLinks?: Set<string>,
        penalizedLinks?: Map<string, number>
    ): { path: { id: string, idNext: string, weight: number }[], targetId: string } | null {
        const distances = new Map<string, number>();
        const previous = new Map<string, { id: string, weight: number }>();
        const queue = new MinHeap<{ id: string; weight: number }>();
        // Haversine is only an admissible A* heuristic when no link weights are discounted below true distance.
        const singleTargetNode = (!penalizedLinks && !this.preferredIndex && targetIds.size === 1)
            ? this.graph.getNode(targetIds.values().next().value!)?.data as { lat: number; lon: number } | undefined
            : undefined;
        const heuristic = (nodeId: string): number => {
            if (!singleTargetNode) return 0;
            const d = this.graph.getNode(nodeId)?.data as { lat: number; lon: number } | undefined;
            return d ? haversineM(d.lat, d.lon, singleTargetNode.lat, singleTargetNode.lon) : 0;
        };
        queue.push({ id: fromId, weight: 0 }, heuristic(fromId));
        distances.set(fromId, 0);

        let bestTarget: string | null = null;
        let minWeight = Infinity;

        while (queue.size() > 0) {
            const { id: u, weight: distU } = queue.pop()!;

            if (distU > minWeight) break;

            // Stale entry: a better path to u was already processed.
            const known = distances.get(u);
            if (known !== undefined && known < distU) continue;

            if (targetIds.has(u)) {
                if (distU < minWeight) {
                    minWeight = distU;
                    bestTarget = u;
                }
                if (singleTargetNode) break;
            }

            const node = this.graph.getNode(u);
            node?.links?.forEach((link: any) => {
                if (allowedLinks && !allowedLinks.has(link.id)) return;
                if (link.fromId !== u) return;
                const v = link.toId.toString();
                
                let weight = link.data.weight;
                if (penalizedLinks && penalizedLinks.has(link.id)) {
                    weight *= penalizedLinks.get(link.id)!;
                }

                const alt = distU + weight;

                if (!distances.has(v) || alt < distances.get(v)!) {
                    distances.set(v, alt);
                    previous.set(v, { id: u, weight });
                    queue.push({ id: v, weight: alt }, alt + heuristic(v));
                }
            });
        }

        if (bestTarget) {
            const p: { id: string, idNext: string, weight: number }[] = [];
            let curr = bestTarget;
            while (curr !== fromId) {
                const prev = previous.get(curr)!;
                p.push({ id: prev.id, idNext: curr, weight: prev.weight });
                curr = prev.id;
            }
            p.reverse();
            return { path: p, targetId: bestTarget };
        }

        return null;
    }

    public findPath(
        fromId: string,
        toId: string,
        allowedLinks?: Set<string>,
        penalizedLinks?: Map<string, number>
    ): { id: string, idNext: string, weight: number }[] {
        const result = this.findClosestTarget(fromId, new Set([toId]), allowedLinks, penalizedLinks);
        return result ? result.path : [];
    }

    /**
     * Multi-source Dijkstra: seeds the queue with every node in `fromIds` at distance 0
     * and returns the shortest path to whichever node in `targetIds` is reached first.
     * Used for bridging disconnected components in one pass instead of N single-source runs.
     */
    public findClosestTargetMultiSource(
        fromIds: Set<string>,
        targetIds: Set<string>,
        allowedLinks?: Set<string>,
        penalizedLinks?: Map<string, number>
    ): { path: { id: string, idNext: string, weight: number }[], sourceId: string, targetId: string } | null {
        const distances = new Map<string, number>();
        const previous = new Map<string, { id: string, weight: number }>();
        const sourceOf = new Map<string, string>();
        const queue = new MinHeap<{ id: string; weight: number }>();

        for (const src of fromIds) {
            queue.push({ id: src, weight: 0 }, 0);
            distances.set(src, 0);
            sourceOf.set(src, src);
        }

        while (queue.size() > 0) {
            const { id: u, weight: distU } = queue.pop()!;

            const known = distances.get(u);
            if (known !== undefined && known < distU) continue;

            // First popped target outside the source set is the shortest bridge.
            if (targetIds.has(u) && !fromIds.has(u)) {
                const sourceId = sourceOf.get(u)!;
                const p: { id: string, idNext: string, weight: number }[] = [];
                let curr = u;
                while (curr !== sourceId) {
                    const prev = previous.get(curr)!;
                    p.unshift({ id: prev.id, idNext: curr, weight: prev.weight });
                    curr = prev.id;
                }
                return { path: p, sourceId, targetId: u };
            }

            const node = this.graph.getNode(u);
            node?.links?.forEach((link: any) => {
                if (allowedLinks && !allowedLinks.has(link.id)) return;
                if (link.fromId !== u) return;
                const v = link.toId.toString();

                let weight = link.data.weight;
                if (penalizedLinks && penalizedLinks.has(link.id)) {
                    weight *= penalizedLinks.get(link.id)!;
                }
                const alt = distU + weight;

                if (!distances.has(v) || alt < distances.get(v)!) {
                    distances.set(v, alt);
                    previous.set(v, { id: u, weight });
                    sourceOf.set(v, sourceOf.get(u)!);
                    queue.push({ id: v, weight: alt }, alt);
                }
            });
        }

        return null;
    }

    /** Returns a penalty map (10×) for all ridden edges, for use when bridging disconnected components. */
    // Node ids of the largest connected piece of the road network, ignoring direction.
    public largestConnectedComponent(): Set<string> {
        const seen = new Set<string>();
        let largest: string[] = [];
        this.graph.forEachNode((start: any) => {
            const startId = start.id.toString();
            if (seen.has(startId)) return;
            const component = [startId];
            seen.add(startId);
            for (let k = 0; k < component.length; k++) {
                const u = component[k];
                this.graph.getNode(u)?.links?.forEach((link: any) => {
                    const v = (link.fromId.toString() === u ? link.toId : link.fromId).toString();
                    if (!seen.has(v)) { seen.add(v); component.push(v); }
                });
            }
            if (component.length > largest.length) largest = component;
        });
        return new Set(largest);
    }

    public buildRiddenPenaltyMap(riddenPenalty: number = DEFAULT_RIDDEN_PENALTY): Map<string, number> {
        const penalties = new Map<string, number>();
        this.graph.forEachLink((link: any) => {
            if (link.data.isRidden) penalties.set(link.id, riddenPenalty);
        });
        return penalties;
    }

    /**
     * Inflates the pathfinding weight of graph edges that correspond to already-traversed
     * manualRoute segments. This causes the step-by-step pathfinder to prefer fresh streets
     * over streets that have already been added to the in-progress route, without hard-blocking
     * backtracking (which would be impossible at dead ends).
     * 
     * @param segments  Already-drawn route segments as [[lon,lat], ...] arrays
     * @param multiplier  Weight inflation factor (e.g. 5 = strongly prefer fresh streets)
     */
    /**
     * Finds link IDs that correspond to already-traversed manualRoute segments.
     * Returns a Map of link IDs to the inflation multiplier.
     */
    public getTraversalPenalties(segments: [number, number][][], multiplier: number): Map<string, number> {
        const penalties = new Map<string, number>();
        for (const segment of segments) {
            for (let i = 0; i < segment.length - 1; i++) {
                const [lon1, lat1] = segment[i];
                const [lon2, lat2] = segment[i + 1];

                const n1 = this.findClosestNode(lat1, lon1);
                const n2 = this.findClosestNode(lat2, lon2);
                if (!n1 || !n2 || n1 === n2) continue;

                const link1 = this.graph.getLink(n1, n2);
                if (link1) penalties.set(link1.id, multiplier);

                const link2 = this.graph.getLink(n2, n1);
                if (link2) penalties.set(link2.id, multiplier);
            }
        }
        return penalties;
    }

    /**
     * Inflates the pathfinding weight of graph edges that correspond to already-traversed
     * manualRoute segments.
     * @deprecated Use getTraversalPenalties and pass them to findPath instead for non-mutating search.
     */
    public penalizeTraversedEdges(segments: [number, number][][], multiplier: number): void {
        for (const segment of segments) {
            for (let i = 0; i < segment.length - 1; i++) {
                const [lon1, lat1] = segment[i];
                const [lon2, lat2] = segment[i + 1];

                const n1 = this.findClosestNode(lat1, lon1);
                const n2 = this.findClosestNode(lat2, lon2);
                if (!n1 || !n2 || n1 === n2) continue;

                const link1 = this.graph.getLink(n1, n2);
                if (link1) link1.data.weight *= multiplier;

                const link2 = this.graph.getLink(n2, n1);
                if (link2) link2.data.weight *= multiplier;
            }
        }
    }

    private cellKey(lat: number, lon: number): string {
        const cLat = Math.floor(lat / GRID_DEG);
        const cLon = Math.floor(lon / GRID_DEG);
        return `${cLat}:${cLon}`;
    }

    private buildNodeIndex() {
        const index = new Map<string, string[]>();
        this.graph.forEachNode((node: any) => {
            const key = this.cellKey(node.data.lat, node.data.lon);
            let bucket = index.get(key);
            if (!bucket) { bucket = []; index.set(key, bucket); }
            bucket.push(node.id.toString());
        });
        this.nodeIndex = index;
    }

    private buildEdgeIndex() {
        const index = new Map<string, any[]>();
        const addLinkToCell = (key: string, link: any) => {
            let bucket = index.get(key);
            if (!bucket) { bucket = []; index.set(key, bucket); }
            bucket.push(link);
        };
        const seenLinks = new Set<any>();
        // Safety cap: a single edge can't add itself to more than this many
        // cells. Real OSM way segments are short (<200m) so they touch 1–4
        // cells; this only matters for pathological test inputs.
        const MAX_CELLS_PER_EDGE = 4096;

        this.graph.forEachLink((link: any) => {
            // ngraph multigraph has both u→v and v→u links per edge.
            // Dedupe by edge id so each physical segment is indexed once.
            const edgeKey = `${link.fromId}|${link.toId}|${link.data?.id}`;
            const revKey = `${link.toId}|${link.fromId}|${link.data?.id}`;
            if (seenLinks.has(edgeKey) || seenLinks.has(revKey)) return;
            seenLinks.add(edgeKey);

            const u = this.graph.getNode(link.fromId);
            const v = this.graph.getNode(link.toId);
            if (!u || !v) return;

            const cells = new Set<string>();
            const dLat = v.data.lat - u.data.lat;
            const dLon = v.data.lon - u.data.lon;
            // Rasterize the segment into every cell it passes through by
            // sampling at half-cell intervals.
            const span = Math.max(Math.abs(dLat), Math.abs(dLon));
            const steps = Math.min(MAX_CELLS_PER_EDGE, Math.max(1, Math.ceil((span / GRID_DEG) * 2)));
            for (let s = 0; s <= steps; s++) {
                const t = s / steps;
                cells.add(this.cellKey(u.data.lat + t * dLat, u.data.lon + t * dLon));
            }
            for (const c of cells) addLinkToCell(c, link);
        });
        this.edgeIndex = index;
    }

    // Returns all node IDs from edges within `maxCells` grid cells of (lat, lon).
    // Used as a broad fallback target set when the primary snap-edge nodes are disconnected.
    public findNodeIdsNearPoint(lat: number, lon: number, maxCells: number): Set<string> {
        if (!this.edgeIndex) this.buildEdgeIndex();
        const result = new Set<string>();
        const cLat = Math.floor(lat / GRID_DEG);
        const cLon = Math.floor(lon / GRID_DEG);
        for (let dLat = -maxCells; dLat <= maxCells; dLat++) {
            for (let dLon = -maxCells; dLon <= maxCells; dLon++) {
                const bucket = this.edgeIndex!.get(`${cLat + dLat}:${cLon + dLon}`);
                if (!bucket) continue;
                for (const link of bucket) {
                    result.add(link.fromId.toString());
                    result.add(link.toId.toString());
                }
            }
        }
        return result;
    }

    public findClosestNode(lat: number, lon: number, nodeIds?: Set<string>): string | null {
        // For a small candidate set, just iterate it directly.
        if (nodeIds && nodeIds.size <= 64) {
            let bestId: string | null = null;
            let minDist = Infinity;
            for (const id of nodeIds) {
                const n = this.graph.getNode(id);
                if (!n) continue;
                const d = this.haversine(lat, lon, n.data.lat, n.data.lon);
                if (d < minDist) { minDist = d; bestId = id; }
            }
            return bestId;
        }

        if (!this.nodeIndex) this.buildNodeIndex();

        const centerLat = Math.floor(lat / GRID_DEG);
        const centerLon = Math.floor(lon / GRID_DEG);
        let bestId: string | null = null;
        let minDist = Infinity;

        const MAX_RINGS = 20; // ~1km radius — covers typical dense street networks
        for (let radius = 0; radius <= MAX_RINGS; radius++) {
            for (let dLat = -radius; dLat <= radius; dLat++) {
                for (let dLon = -radius; dLon <= radius; dLon++) {
                    // Only scan the ring's perimeter (skip already-scanned interior)
                    if (radius > 0 && Math.abs(dLat) !== radius && Math.abs(dLon) !== radius) continue;
                    const key = `${centerLat + dLat}:${centerLon + dLon}`;
                    const bucket = this.nodeIndex!.get(key);
                    if (!bucket) continue;
                    for (const id of bucket) {
                        if (nodeIds && !nodeIds.has(id)) continue;
                        const n = this.graph.getNode(id);
                        if (!n) continue;
                        const d = this.haversine(lat, lon, n.data.lat, n.data.lon);
                        if (d < minDist) { minDist = d; bestId = id; }
                    }
                }
            }
            // Once we have a candidate, expand one more ring to confirm
            // nothing closer exists in the next ring out. Approximate
            // degrees-to-meters conversion is good enough as a lower bound.
            if (bestId) {
                const minDegDist = minDist / 111000;
                if (minDegDist < (radius - 1) * GRID_DEG) break;
            }
        }

        // Fallback for sparse graphs (or pathological tests) where no node
        // exists within MAX_RINGS: scan the entire index. This still beats
        // the old O(n) forEachNode because we skip empty cells, but is
        // primarily a correctness safety net.
        if (!bestId) {
            for (const bucket of this.nodeIndex!.values()) {
                for (const id of bucket) {
                    if (nodeIds && !nodeIds.has(id)) continue;
                    const n = this.graph.getNode(id);
                    if (!n) continue;
                    const d = this.haversine(lat, lon, n.data.lat, n.data.lon);
                    if (d < minDist) { minDist = d; bestId = id; }
                }
            }
        }

        return bestId;
    }

    // Snaps to the closest point on an edge the route can actually reach from
    // fromId. Clicks on an isolated fragment (e.g. a footpath that isn't joined
    // to any street in OSM) otherwise have no path, and falling back to "any
    // nearby node" picked fromId itself, drawing a straight line to the click.
    public findClosestReachablePointOnEdge(fromId: string, lat: number, lon: number, maxCells: number): { lat: number, lon: number, u: string, v: string } | null {
        const nearby = this.findNodeIdsNearPoint(lat, lon, maxCells);
        const reachable = new Set(this.findAllTargetWeights(fromId, nearby, 1).keys());
        reachable.add(fromId);
        return this.findClosestPointOnEdge(lat, lon, (u, v) => reachable.has(u) && reachable.has(v));
    }

    public findClosestPointOnEdge(lat: number, lon: number, acceptEdge?: (u: string, v: string) => boolean): { lat: number, lon: number, u: string, v: string } | null {
        if (!this.edgeIndex) this.buildEdgeIndex();

        const centerLat = Math.floor(lat / GRID_DEG);
        const centerLon = Math.floor(lon / GRID_DEG);
        let bestPoint: { lat: number, lon: number, u: string, v: string } | null = null;
        let minDist = Infinity;
        const seen = new Set<any>();

        const tryLink = (link: any) => {
            if (seen.has(link)) return;
            seen.add(link);
            // Don't snap to ramps — they're not visible on the map
            if (link.data.highway === 'trunk' || link.data.highway === 'motorway_link' || link.data.highway === 'trunk_link') return;
            if (acceptEdge && !acceptEdge(link.fromId.toString(), link.toId.toString())) return;
            const u = this.graph.getNode(link.fromId);
            const v = this.graph.getNode(link.toId);
            if (!u || !v) return;
            const res = this.pointToSegmentDistance(lat, lon, u.data.lat, u.data.lon, v.data.lat, v.data.lon);
            if (res.distance < minDist) {
                minDist = res.distance;
                bestPoint = { lat: res.lat, lon: res.lon, u: link.fromId.toString(), v: link.toId.toString() };
            }
        };

        const MAX_RINGS = 20;
        for (let radius = 0; radius <= MAX_RINGS; radius++) {
            for (let dLat = -radius; dLat <= radius; dLat++) {
                for (let dLon = -radius; dLon <= radius; dLon++) {
                    if (radius > 0 && Math.abs(dLat) !== radius && Math.abs(dLon) !== radius) continue;
                    const key = `${centerLat + dLat}:${centerLon + dLon}`;
                    const bucket = this.edgeIndex!.get(key);
                    if (!bucket) continue;
                    for (const link of bucket) tryLink(link);
                }
            }
            if (bestPoint) {
                const minDegDist = minDist / 111000;
                if (minDegDist < (radius - 1) * GRID_DEG) break;
            }
        }

        // Fallback for sparse graphs: scan all indexed edges.
        if (!bestPoint) {
            for (const bucket of this.edgeIndex!.values()) {
                for (const link of bucket) tryLink(link);
            }
        }

        return bestPoint;
    }

    private pointToSegmentDistance(pLat: number, pLon: number, lat1: number, lon1: number, lat2: number, lon2: number) {
        const dLat = lat2 - lat1;
        const dLon = lon2 - lon1;

        if (dLat === 0 && dLon === 0) {
            return { distance: this.haversine(pLat, pLon, lat1, lon1), lat: lat1, lon: lon1 };
        }

        // Scale longitude difference by cos(latitude) to account for aspect ratio
        const cosLat = Math.cos(lat1 * Math.PI / 180);
        const dLonScaled = dLon * cosLat;
        const relLonScaled = (pLon - lon1) * cosLat;
        const relLat = pLat - lat1;

        const t = (relLat * dLat + relLonScaled * dLonScaled) / (dLat * dLat + dLonScaled * dLonScaled);

        if (t <= 0) return { distance: this.haversine(pLat, pLon, lat1, lon1), lat: lat1, lon: lon1 };
        if (t >= 1) return { distance: this.haversine(pLat, pLon, lat2, lon2), lat: lat2, lon: lon2 };

        const closestLat = lat1 + t * dLat;
        const closestLon = lon1 + t * dLon;
        return { distance: this.haversine(pLat, pLon, closestLat, closestLon), lat: closestLat, lon: closestLon };
    }

    // One "walk the approach points, sweep the areas, walk on to the exit points"
    // leg. solveCPP's mixed mode is a single leg; solveOrderedLegs chains several so
    // points and areas are ridden in the order they were drawn (#52). Without an
    // approachStart the leg begins at the sweep itself. Returns null when the areas
    // can't be swept at all.
    private solveMixedLeg(
        approachStart: { lat: number, lon: number } | undefined,
        approachRoute: [number, number][] | undefined,
        endPoint: { lat: number, lon: number } | undefined,
        exitRoute: [number, number][] | undefined,
        selectionBoxes: { north: number, south: number, east: number, west: number }[] | null | undefined,
        selectionPolygons: [number, number][][] | null | undefined,
        riddenPenalty: number,
        boxElasticityMeters: number,
    ): { lat: number, lon: number, hasConstruction?: boolean }[] | null {
        // The point the route actually enters the area from: the last pre-area
        // waypoint if there were intermediate stops, otherwise approachStart
        // itself. Distinct from approachStart, which is the route's very FIRST
        // click — using approachStart here was the root cause of a recurring
        // straight-line/backtrack artifact: with a route like A -> B -> [area],
        // the area's own entry node AND its "far corner" target were both being
        // chosen relative to A instead of B, the point actually adjacent to the
        // area. That could pick an entry node far from B and/or a "far corner"
        // that's arbitrary relative to B (sometimes landing right back near B),
        // instead of truly farthest from where the route actually enters.
        const areaEntryReference = (approachRoute && approachRoute.length > 0)
            ? { lat: approachRoute[approachRoute.length - 1][1], lon: approachRoute[approachRoute.length - 1][0] }
            : approachStart;

        // Where the route goes after the area: the first post-area waypoint, or an
        // explicit endPoint.
        const realExitTarget = (exitRoute && exitRoute.length > 0)
            ? { lat: exitRoute[0][1], lon: exitRoute[0][0] }
            : endPoint;

        // With a real destination after the area, end the coverage trail at it (this
        // directly minimizes the exit bridge, see #64). Without one, the rider is most
        // likely heading back toward where the route started, so let the solver pick
        // the end that minimizes area doubling plus the ride back to the start. The
        // old "corner farthest from the entry" target ignored that ride entirely and
        // could finish the sweep on the far side of the area from home.
        const areaEnd = realExitTarget ?? undefined;
        const returnToward = realExitTarget ? undefined : approachStart;
        let areaPath = this.solveCPP(areaEntryReference, areaEnd, undefined, selectionBoxes, undefined, undefined, false, riddenPenalty, selectionPolygons, boxElasticityMeters, returnToward);
        if (areaPath.length === 0) {
            // All area streets already ridden — re-solve including ridden roads so the
            // route still physically connects through the area rather than cutting off.
            areaPath = this.solveCPP(areaEntryReference, areaEnd, undefined, selectionBoxes, undefined, undefined, true, riddenPenalty, selectionPolygons, boxElasticityMeters, returnToward);
        }
        if (areaPath.length === 0) return null;

        // Walk pre-computed approach segments through any intermediate pre-area waypoints,
        // then bridge from the last approach point to the area entry.
        // When no approachRoute is supplied, bridge directly from approachStart.
        const hasApproachRoute = approachRoute && approachRoute.length > 0;
        const entryWalk: { lat: number; lon: number }[] = [];
        let bridgeSource: { lat: number; lon: number } | undefined = areaEntryReference;
        if (hasApproachRoute) {
            for (const p of approachRoute!) {
                entryWalk.push({ lat: p[1], lon: p[0] });
            }
            const last = approachRoute![approachRoute!.length - 1];
            bridgeSource = { lat: last[1], lon: last[0] };
        }

        // Prefer fresh streets over already-ridden ones when bridging into/out of the area,
        // but capped like point-to-point steps so the penalty can't force a multi-mile loop.
        const bridgePenalty = this.buildRiddenPenaltyMap(riddenPenalty);

        const areaEntryNodeId = this.findClosestNode(areaPath[0].lat, areaPath[0].lon);
        // Mirror of the exit-bridge fix: target the actual edge bridgeSource snaps
        // onto (both endpoints), not just "closest node" — on rural/sparse graphs
        // a long edge can leave the nearest graph node far from where the approach
        // actually sits, and bridging to that node then jumping straight to the
        // mid-edge point (skipping the real edge geometry) draws a visible
        // straight line across open ground.
        const entryEdgeSnap = bridgeSource ? this.findClosestPointOnEdge(bridgeSource.lat, bridgeSource.lon) : null;
        const hasLink = (a: string, b: string) => !!this.graph.getLink(a, b);
        const entryStartCandidates = entryEdgeSnap
            ? legalSnapEnds(entryEdgeSnap, hasLink).exits
            : (bridgeSource ? [this.findClosestNode(bridgeSource.lat, bridgeSource.lon)] : []).filter((id): id is string => !!id);
        let entryBridge: { lat: number; lon: number }[] = [];
        if (areaEntryNodeId && entryStartCandidates.length > 0) {
            let bridgePath: { id: string, idNext: string, weight: number }[] = [];
            let usedEntryStartId: string | null = null;
            // Check for an exact-match candidate first, before attempting any
            // pathfinding — see the identical reasoning on the exit bridge below.
            if (entryStartCandidates.includes(areaEntryNodeId)) {
                usedEntryStartId = areaEntryNodeId;
            } else {
                for (const candidateId of entryStartCandidates) {
                    const p = this.findClosestTargetCapped(candidateId, new Set([areaEntryNodeId]), bridgePenalty)?.path ?? [];
                    if (p.length > 0) { bridgePath = p; usedEntryStartId = candidateId; break; }
                }
                // The snap-edge nodes can land on a small disconnected fragment (e.g. a trail
                // stub whose endpoints don't share a node with the surrounding street graph) —
                // fall back to any reachable node within ~550m so a straight-line gap doesn't
                // silently replace the bridge. Mirrors /api/step's broader fallback.
                if (usedEntryStartId === null) {
                    const broadCandidates = this.findNodeIdsNearPoint(bridgeSource!.lat, bridgeSource!.lon, 10);
                    for (const candidateId of broadCandidates) {
                        if (entryStartCandidates.includes(candidateId)) continue;
                        const p = this.findClosestTargetCapped(candidateId, new Set([areaEntryNodeId]), bridgePenalty)?.path ?? [];
                        if (p.length > 0) { bridgePath = p; usedEntryStartId = candidateId; break; }
                    }
                }
            }
            // Walk the "first mile" along the actual snap edge from the precise
            // mid-edge point to the chosen intersection node, instead of leaving a
            // straight-line gap between bridgeSource and the reached node.
            if (entryEdgeSnap && usedEntryStartId && (usedEntryStartId === entryEdgeSnap.u || usedEntryStartId === entryEdgeSnap.v)) {
                entryBridge.push({ lat: entryEdgeSnap.lat, lon: entryEdgeSnap.lon });
            }
            if (bridgePath.length > 0) {
                const firstNode = this.graph.getNode(bridgePath[0].id);
                if (firstNode && (entryBridge.length === 0 || entryBridge[entryBridge.length - 1].lat !== firstNode.data.lat || entryBridge[entryBridge.length - 1].lon !== firstNode.data.lon)) {
                    entryBridge.push({ lat: firstNode.data.lat, lon: firstNode.data.lon });
                }
                for (const seg of bridgePath) {
                    const n = this.graph.getNode(seg.idNext);
                    if (n) entryBridge.push({ lat: n.data.lat, lon: n.data.lon });
                }
            }
        }
        // The bridge carries no coverage guarantee (only areaPath does — see #64),
        // so any edge it shares with areaPath's own leading edges is pure redundant
        // mileage: trim it from the bridge's tail, walking backward only as long as
        // it exactly mirrors areaPath's start. Never touches areaPath itself, so
        // this can never drop required coverage — it only removes a bridge detour
        // that immediately retraces ground the coverage trail is about to walk anyway.
        entryBridge = trimBridgeOverlap(entryBridge, areaPath);

        // Exit bridge: area end → first post-area point (road bridge), then follow
        // pre-computed exit segments between subsequent post-area waypoints.
        // Only built when endPoint is a genuine post-area destination (caller's responsibility).
        const exitBridge: { lat: number; lon: number }[] = [];
        if (endPoint) {
            // Bridge target: first point of exitRoute (first post-area point), or endPoint directly
            const hasExitRoute = exitRoute && exitRoute.length > 0;
            const bridgeTarget = hasExitRoute
                ? { lat: exitRoute![0][1], lon: exitRoute![0][0] }
                : endPoint;

            const areaEndNodeId = this.findClosestNode(areaPath[areaPath.length - 1].lat, areaPath[areaPath.length - 1].lon);
            // Target the actual edge the bridgeTarget snaps onto (both endpoints),
            // not just "closest node" — on rural/sparse graphs, edges between
            // intersections can run hundreds of meters, so the nearest graph node
            // can sit far from where the click actually snapped. Bridging to a
            // node and then jumping straight to the mid-edge point (skipping the
            // real edge geometry between them) draws a visible straight line
            // across open ground. Mirrors /api/step's snap-edge handling.
            const edgeSnap = this.findClosestPointOnEdge(bridgeTarget.lat, bridgeTarget.lon);
            const exitStartCandidates = edgeSnap
                ? legalSnapEnds(edgeSnap, hasLink).entries
                : [this.findClosestNode(bridgeTarget.lat, bridgeTarget.lon)].filter((id): id is string => !!id);
            if (areaEndNodeId && exitStartCandidates.length > 0) {
                let bridgePath: { id: string, idNext: string, weight: number }[] = [];
                let usedExitStartId: string | null = null;
                // Check for an exact-match candidate FIRST, before attempting any
                // pathfinding. areaEndNodeId can equal a later candidate in the
                // array (e.g. the natural-endpoint search already landed the area's
                // trail on the snap edge's "v" node) — trying "u" first would find
                // a technically-valid but backwards path to the wrong edge endpoint,
                // locking in a real detour before ever checking that we were already there.
                if (exitStartCandidates.includes(areaEndNodeId)) {
                    usedExitStartId = areaEndNodeId;
                } else {
                    for (const candidateId of exitStartCandidates) {
                        const p = this.findClosestTargetCapped(areaEndNodeId, new Set([candidateId]), bridgePenalty)?.path ?? [];
                        if (p.length > 0) { bridgePath = p; usedExitStartId = candidateId; break; }
                    }
                    // See the identical broad fallback on the entry bridge above.
                    if (usedExitStartId === null) {
                        const broadCandidates = this.findNodeIdsNearPoint(bridgeTarget.lat, bridgeTarget.lon, 10);
                        for (const candidateId of broadCandidates) {
                            if (exitStartCandidates.includes(candidateId)) continue;
                            const p = this.findClosestTargetCapped(areaEndNodeId, new Set([candidateId]), bridgePenalty)?.path ?? [];
                            if (p.length > 0) { bridgePath = p; usedExitStartId = candidateId; break; }
                        }
                    }
                }
                if (bridgePath.length > 0) {
                    const firstNode = this.graph.getNode(bridgePath[0].id);
                    if (firstNode) exitBridge.push({ lat: firstNode.data.lat, lon: firstNode.data.lon });
                    for (const seg of bridgePath) {
                        const n = this.graph.getNode(seg.idNext);
                        if (n) exitBridge.push({ lat: n.data.lat, lon: n.data.lon });
                    }
                }
                // Walk the final "last mile" along the actual snap edge to the
                // precise mid-edge point, instead of leaving a straight-line gap
                // between the reached intersection node and bridgeTarget.
                if (edgeSnap && usedExitStartId && (usedExitStartId === edgeSnap.u || usedExitStartId === edgeSnap.v)) {
                    const last = exitBridge[exitBridge.length - 1];
                    if (!last || last.lat !== edgeSnap.lat || last.lon !== edgeSnap.lon) {
                        exitBridge.push({ lat: edgeSnap.lat, lon: edgeSnap.lon });
                    }
                }
            }
            // Unlike the entry bridge, trimming the exit bridge's overlap with
            // areaPath's own tail isn't a safe no-op: areaPath already used that
            // ground to legitimately reach its chosen terminus, so if the exit
            // bridge needs to leave via a different edge, retracing part of the
            // tail can be genuinely unavoidable (not a pure duplicate-point
            // artifact like the entry case). Left untrimmed pending a real fix.

            // Append pre-computed road segments between post-area points (C→D, D→E, ...)
            if (hasExitRoute) {
                for (const p of exitRoute!) {
                    exitBridge.push({ lat: p[1], lon: p[0] });
                }
            }
        }

        const assembled = [...(approachStart ? [{ lat: approachStart.lat, lon: approachStart.lon }] : []), ...entryWalk, ...entryBridge, ...areaPath, ...exitBridge];
        // Adjacent segments (approachStart/entryWalk/entryBridge/areaPath) are each
        // built independently and can end up meeting at the exact same point —
        // e.g. approachStart itself already IS the trimmed entry bridge's first
        // point. A zero-distance consecutive duplicate carries no information, so
        // it's always safe to collapse regardless of why it occurred.
        const deduped: { lat: number; lon: number; hasConstruction?: boolean }[] = [];
        for (const pt of assembled) {
            const prev = deduped[deduped.length - 1];
            if (!prev || prev.lat !== pt.lat || prev.lon !== pt.lon) deduped.push(pt);
        }
        for (let i = 1; i < deduped.length; i++) {
            const gapM = this.haversine(deduped[i - 1].lat, deduped[i - 1].lon, deduped[i].lat, deduped[i].lon);
            if (gapM > 150) {
                console.warn(`${ts()} [DEBUG] large gap in assembled mixed-mode route: ${gapM.toFixed(0)}m between index ${i - 1} (${deduped[i - 1].lat},${deduped[i - 1].lon}) and ${i} (${deduped[i].lat},${deduped[i].lon})`);
            }
        }
        return deduped;
    }

    // Links whose both ends lie within `meters` of `path` ([lat, lon] points). The path is
    // sampled every half cell so distance-to-nearest-sample stands in for distance-to-line.
    public linksNearPath(path: [number, number][], meters: number): Set<string> {
        if (!this.edgeIndex) this.buildEdgeIndex();
        const samples: [number, number][] = [];
        const stepDeg = GRID_DEG / 2;
        for (let i = 0; i < path.length; i++) {
            if (i === 0) { samples.push(path[i]); continue; }
            const [lat0, lon0] = path[i - 1];
            const [lat1, lon1] = path[i];
            const span = Math.max(Math.abs(lat1 - lat0), Math.abs(lon1 - lon0));
            const steps = Math.max(1, Math.ceil(span / stepDeg));
            for (let s = 1; s <= steps; s++) samples.push([lat0 + (lat1 - lat0) * s / steps, lon0 + (lon1 - lon0) * s / steps]);
        }
        const sampleCells = new Map<string, [number, number][]>();
        for (const p of samples) {
            const key = this.cellKey(p[0], p[1]);
            let bucket = sampleCells.get(key);
            if (!bucket) { bucket = []; sampleCells.set(key, bucket); }
            bucket.push(p);
        }
        const ring = Math.ceil(meters / (GRID_DEG * 111000)) + 1;
        const nearPath = (lat: number, lon: number): boolean => {
            const cLat = Math.floor(lat / GRID_DEG);
            const cLon = Math.floor(lon / GRID_DEG);
            for (let dLat = -ring; dLat <= ring; dLat++) {
                for (let dLon = -ring; dLon <= ring; dLon++) {
                    const bucket = sampleCells.get(`${cLat + dLat}:${cLon + dLon}`);
                    if (!bucket) continue;
                    for (const [sLat, sLon] of bucket) if (this.haversine(lat, lon, sLat, sLon) <= meters) return true;
                }
            }
            return false;
        };
        const nodeNear = new Map<string, boolean>();
        const isNodeNear = (id: string): boolean => {
            let v = nodeNear.get(id);
            if (v === undefined) {
                const n = this.graph.getNode(id);
                v = !!n && nearPath(n.data.lat, n.data.lon);
                nodeNear.set(id, v);
            }
            return v;
        };
        const links = new Set<string>();
        for (const key of sampleCells.keys()) {
            const [cLat, cLon] = key.split(':').map(Number);
            for (let dLat = -ring; dLat <= ring; dLat++) {
                for (let dLon = -ring; dLon <= ring; dLon++) {
                    const bucket = this.edgeIndex!.get(`${cLat + dLat}:${cLon + dLon}`);
                    if (!bucket) continue;
                    for (const link of bucket) {
                        if (isNodeNear(link.fromId) && isNodeNear(link.toId)) {
                            links.add(link.id);
                            const back = this.graph.getLink(link.toId, link.fromId);
                            if (back) links.add(back.id);
                        }
                    }
                }
            }
        }
        return links;
    }

    // Re-routes an imported route ([lon, lat] points) to pick up unridden streets, straying
    // at most `detourM` from it (#35). Anchors along the route are routed in turn inside a
    // corridor that wide, with ridden streets penalised so a fresh parallel street wins.
    public optimizeAlongPath(imported: [number, number][], detourM: number, riddenPenalty: number = DEFAULT_RIDDEN_PENALTY): { lat: number, lon: number, hasConstruction?: boolean }[] {
        const path: [number, number][] = imported.map(p => [p[1], p[0]]);
        if (path.length < 2) return [];
        const corridor = this.linksNearPath(path, detourM + IMPORT_SNAP_SLACK_M);
        const corridorNodes = new Set<string>();
        this.graph.forEachLink((link: any) => {
            if (corridor.has(link.id)) { corridorNodes.add(link.fromId); corridorNodes.add(link.toId); }
        });
        if (corridorNodes.size === 0) return [];
        const penalties = this.buildRiddenPenaltyMap(riddenPenalty);
        let riddenInCorridor = 0;
        for (const id of corridor) if (penalties.has(id)) riddenInCorridor++;
        console.log(`${ts()} Optimizing imported route: ${path.length} pts, detour ${detourM}m, corridor ${corridor.size} links (${riddenInCorridor} ridden), ${corridorNodes.size} nodes.`);

        const spacingM = Math.min(3000, Math.max(400, 4 * detourM));
        const anchors: string[] = [];
        let since = Infinity;
        for (let i = 0; i < path.length; i++) {
            if (i > 0) since += this.haversine(path[i - 1][0], path[i - 1][1], path[i][0], path[i][1]);
            if (since < spacingM && i !== path.length - 1) continue;
            since = 0;
            const id = this.findClosestNode(path[i][0], path[i][1], corridorNodes);
            if (id && anchors[anchors.length - 1] !== id) anchors.push(id);
        }

        const route: { lat: number, lon: number, hasConstruction?: boolean }[] = [];
        const push = (id: string, hasConstruction?: boolean) => {
            const n = this.graph.getNode(id);
            if (!n) return;
            const prev = route[route.length - 1];
            if (prev && prev.lat === n.data.lat && prev.lon === n.data.lon) return;
            route.push(hasConstruction ? { lat: n.data.lat, lon: n.data.lon, hasConstruction } : { lat: n.data.lat, lon: n.data.lon });
        };
        if (anchors.length > 0) push(anchors[0]);
        for (let i = 1; i < anchors.length; i++) {
            let leg = this.findPath(anchors[i - 1], anchors[i], corridor, penalties);
            if (leg.length === 0) leg = this.findPath(anchors[i - 1], anchors[i], undefined, penalties);
            for (const seg of leg) push(seg.idNext, this.graph.getLink(seg.id, seg.idNext)?.data?.hasConstruction || undefined);
        }
        return route;
    }

    // Rides each leg in turn: the approach points, then that leg's areas, ending
    // at the next leg's first point, so a route like point → area → point → area
    // keeps its drawn order instead of sweeping every area in one pass (#52).
    public solveOrderedLegs(legs: AreaLeg[], riddenPenalty: number = DEFAULT_RIDDEN_PENALTY, boxElasticityMeters = 0): { lat: number, lon: number, hasConstruction?: boolean }[] {
        const route: { lat: number, lon: number, hasConstruction?: boolean }[] = [];
        for (const leg of legs) {
            const solved = this.solveMixedLeg(
                leg.approachStart, leg.approachRoute, leg.endPoint, leg.exitRoute,
                leg.boxes.length > 0 ? leg.boxes : null, leg.polygons.length > 0 ? leg.polygons : null,
                riddenPenalty, boxElasticityMeters,
            );
            // An area that can't be swept is skipped: keep the walk to it and on to the next point.
            const part = solved ?? [
                ...(leg.approachStart ? [leg.approachStart] : []),
                ...leg.approachRoute.map(p => ({ lat: p[1], lon: p[0] })),
                ...leg.exitRoute.map(p => ({ lat: p[1], lon: p[0] })),
            ];
            for (const pt of part) {
                const prev = route[route.length - 1];
                if (!prev || prev.lat !== pt.lat || prev.lon !== pt.lon) route.push(pt);
            }
        }
        return route;
    }

    public solveCPP(startPoint?: { lat: number, lon: number }, endPoint?: { lat: number, lon: number }, manualRoute?: [number, number][], selectionBoxes?: { north: number, south: number, east: number, west: number }[] | null, exitRoute?: [number, number][], approachRoute?: [number, number][], includeRidden = false, riddenPenalty: number = DEFAULT_RIDDEN_PENALTY, selectionPolygons?: [number, number][][] | null, boxElasticityMeters = 0, returnTowardPoint?: { lat: number, lon: number }): { lat: number, lon: number, hasConstruction?: boolean }[] {
        console.log(`${ts()} Starting RPP Solver... Inputs: manualRoute=${manualRoute?.length || 0} pts, selectionBoxes=${selectionBoxes?.length || 0}`);

        // Mixed mode: point route is fixed, area coverage is appended.
        // Generate the area circuit freely (no forced start/end) so the CPP matching
        // is not pinned to the junction node, which previously caused long diagonal
        // bridge edges radiating from the junction across the entire area.
        // Then rotate the circuit so it begins at the point closest to the junction.
        const hasAreaSelection = (selectionBoxes && selectionBoxes.length > 0) || (selectionPolygons && selectionPolygons.length > 0);
        if (manualRoute && manualRoute.length > 1 && hasAreaSelection) {
            // Mixed mode: walk pre-area waypoints (approachRoute) → area sweep → walk post-area
            // waypoints (exitRoute). The full manualRoute is not used as-is because its final
            // approach→post-area segment would otherwise route around the area instead of through it.
            const approachStart = startPoint ?? { lat: manualRoute[0][1], lon: manualRoute[0][0] };
            return this.solveMixedLeg(approachStart, approachRoute, endPoint, exitRoute, selectionBoxes, selectionPolygons, riddenPenalty, boxElasticityMeters)
                ?? manualRoute.map(p => ({ lon: p[0], lat: p[1] }));
        }

        const requiredEdges: { u: string, v: string, link: any }[] = [];
        const requiredEdgeKeys = new Set<string>();
        const unriddenNodes = new Set<string>();
        const allowedLinks = new Set<string>();

        const edgeKey = (a: string, b: string) => a < b ? `${a}|${b}` : `${b}|${a}`;

        // The exact graph node the manual route's own first/last coordinate snaps to
        // in THIS graph build. Captured here (rather than re-snapping startPoint/endPoint
        // independently below) because a separately-built graph for this /api/generate
        // call can pick a different nearest node for the "same" click coordinate than the
        // one baked into the manual route's required-edge parity (dMap below) — e.g. near
        // a dense intersection with several nodes a couple meters apart. That mismatch left
        // the manual route's true odd endpoint un-toggled while flipping parity on a nearby
        // node instead, so a plain two-click route with no unridden streets in between could
        // still get "matched" into an unnecessary out-and-back detour.
        let manualRouteStartNode: string | null = null;
        let manualRouteEndNode: string | null = null;

        if (manualRoute && manualRoute.length > 1) {
            console.log(`${ts()} Identifying mandatory segments from ${manualRoute.length} manual points.`);

            const addRequiredEdge = (fromId: string, toId: string, link: any) => {
                if (!link) return;
                allowedLinks.add(link.id);
                const key = edgeKey(fromId, toId);
                if (!requiredEdgeKeys.has(key)) {
                    requiredEdgeKeys.add(key);
                    requiredEdges.push({ u: fromId, v: toId, link });
                }
                unriddenNodes.add(fromId);
                unriddenNodes.add(toId);
            };

            for (let i = 0; i < manualRoute.length - 1; i++) {
                const p1 = manualRoute[i];
                const p2 = manualRoute[i + 1];

                // Skip duplicate points (segment boundaries in flattened manualRoute share an endpoint)
                if (p1[0] === p2[0] && p1[1] === p2[1]) continue;

                const u = this.findClosestNode(p1[1], p1[0]);
                const v = this.findClosestNode(p2[1], p2[0]);

                if (i === 0 && u) manualRouteStartNode = u;
                if (i === manualRoute.length - 2 && v) manualRouteEndNode = v;

                if (u && v && u !== v) {
                    const directLink = this.graph.getLink(u, v);
                    if (directLink) {
                        addRequiredEdge(u, v, directLink);
                    } else {
                        // Fallback: If no direct link between manual points, find the path
                        // and add those edges as mandatory. This is critical for sparse manual routes.
                        const path = this.findPath(u, v);
                        path.forEach(seg => {
                            const link = this.graph.getLink(seg.id, seg.idNext);
                            if (link) addRequiredEdge(seg.id, seg.idNext, link);
                        });
                    }
                } else if (u && v && u === v) {
                    // Both endpoints snap to the same node. This happens when the
                    // user's clicked waypoints both fell mid-edge near the same
                    // intersection: the half-edge between the intersection and
                    // the snapped click points would otherwise be skipped, so
                    // the CPP solver never visits that street.
                    //
                    // But when the shared node IS itself the actual intersection —
                    // i.e. p1/p2 aren't really "a bit short of it" but sit right on
                    // top of it (the common case at the very start/end of a manual
                    // route, where the click IS the intersection) — there's no real
                    // half-edge to rescue. findClosestPointOnEdge is ambiguous right
                    // at a node with several edges meeting it, and can lock onto the
                    // wrong one (e.g. a crossing street continuing past the
                    // intersection instead of the direction actually travelled),
                    // wrongly marking that street mandatory. Skip in that case.
                    const nodeCoord = this.graph.getNode(u)?.data;
                    const ON_NODE_THRESHOLD_M = 5;
                    const p1OnNode = nodeCoord && this.haversine(p1[1], p1[0], nodeCoord.lat, nodeCoord.lon) < ON_NODE_THRESHOLD_M;
                    const p2OnNode = nodeCoord && this.haversine(p2[1], p2[0], nodeCoord.lat, nodeCoord.lon) < ON_NODE_THRESHOLD_M;

                    if (p1OnNode && p2OnNode) {
                        continue;
                    }

                    // Identify the edge each endpoint actually lies on, then
                    // mark it mandatory only when both agree. Falling back to
                    // the midpoint (as a previous version did) can snap to a
                    // parallel/crossing road and pin the wrong edge.
                    const snap1 = this.findClosestPointOnEdge(p1[1], p1[0]);
                    const snap2 = this.findClosestPointOnEdge(p2[1], p2[0]);
                    const sameEdge =
                        snap1 && snap2 &&
                        ((snap1.u === snap2.u && snap1.v === snap2.v) ||
                         (snap1.u === snap2.v && snap1.v === snap2.u));
                    if (sameEdge && snap1.u !== snap1.v) {
                        const link = this.graph.getLink(snap1.u, snap1.v) || this.graph.getLink(snap1.v, snap1.u);
                        if (link) addRequiredEdge(snap1.u, snap1.v, link);
                    }
                }
            }
        }

        // Add all roads that fall within any of the selection boxes to required edges
        if (selectionBoxes && selectionBoxes.length > 0) {
            console.log(`${ts()} Identifying roads in ${selectionBoxes.length} selection boxes...`);
            const boxStartTime = Date.now();
            let roadsChecked = 0;
            let roadsIncluded = 0;

            this.graph.forEachLink((link: any) => {
                roadsChecked++;
                if (link.data.isAvoided) return;
                if (link.data.isRidden && !includeRidden) return;

                const u = this.graph.getNode(link.fromId);
                const v = this.graph.getNode(link.toId);

                if (u && v) {
                    // ~10m base buffer to catch streets exactly on the drawn boundary, plus an optional
                    // user-configurable "elasticity" (in meters) that lets required-edge inclusion reach
                    // further beyond the drawn box. This is a direct, unconditional extension — the user
                    // is trading potential extra distance for more swept coverage, on purpose.
                    const BOX_BUFFER = 0.0001 + (boxElasticityMeters > 0 ? boxElasticityMeters / 111320 : 0);
                    const isRequired = selectionBoxes.some(box => {
                        const uIn = u.data.lat <= box.north + BOX_BUFFER && u.data.lat >= box.south - BOX_BUFFER &&
                            u.data.lon <= box.east + BOX_BUFFER && u.data.lon >= box.west - BOX_BUFFER;
                        const vIn = v.data.lat <= box.north + BOX_BUFFER && v.data.lat >= box.south - BOX_BUFFER &&
                            v.data.lon <= box.east + BOX_BUFFER && v.data.lon >= box.west - BOX_BUFFER;
                        return uIn || vIn;
                    });

                    if (isRequired) {
                        roadsIncluded++;
                        allowedLinks.add(link.id);
                        const key = edgeKey(link.fromId.toString(), link.toId.toString());
                        if (!requiredEdgeKeys.has(key)) {
                            requiredEdgeKeys.add(key);
                            requiredEdges.push({ u: link.fromId.toString(), v: link.toId.toString(), link });
                            unriddenNodes.add(link.fromId.toString());
                            unriddenNodes.add(link.toId.toString());
                        }
                    }
                }
            });
            console.log(`${ts()} Box filtering: ${roadsIncluded}/${roadsChecked} roads selected (${Date.now() - boxStartTime}ms)`);
        }

        // Add all roads that fall within any of the selection polygons to required edges
        if (selectionPolygons && selectionPolygons.length > 0) {
            console.log(`${ts()} Identifying roads in ${selectionPolygons.length} selection polygons...`);
            for (let i = 0; i < selectionPolygons.length; i++) {
                const bounds = getPolygonBounds(selectionPolygons[i]);
                console.log(`${ts()}   Polygon ${i}: bounds=[${bounds.minLat.toFixed(4)},${bounds.minLon.toFixed(4)} to ${bounds.maxLat.toFixed(4)},${bounds.maxLon.toFixed(4)}], ${selectionPolygons[i].length} points`);
            }
            const polygonStartTime = Date.now();
            let roadsChecked = 0;
            let roadsIncluded = 0;
            let sampleLogged = 0;

            this.graph.forEachLink((link: any) => {
                roadsChecked++;
                if (link.data.isAvoided) return;
                if (link.data.isRidden && !includeRidden) return;

                const u = this.graph.getNode(link.fromId);
                const v = this.graph.getNode(link.toId);

                if (u && v) {
                    // Check if either endpoint is inside (or within the boundary buffer
                    // of) any polygon — mirrors the box's BOX_BUFFER below so a street
                    // drawn right on the lasso line, or the elasticity slider, isn't
                    // silently ignored just because this is a polygon, not a box.
                    const uPoint: [number, number] = [u.data.lat, u.data.lon];
                    const vPoint: [number, number] = [v.data.lat, v.data.lon];
                    const polygonBufferMeters = 11 + Math.max(0, boxElasticityMeters);
                    const isRequired = pointNearOrInAnyPolygon(uPoint, selectionPolygons, polygonBufferMeters) ||
                        pointNearOrInAnyPolygon(vPoint, selectionPolygons, polygonBufferMeters);

                    if (sampleLogged < 3) {
                        const inPoly = pointInAnyPolygon(uPoint, selectionPolygons);
                        const swapped = pointInAnyPolygon([uPoint[1], uPoint[0]], selectionPolygons);
                        console.log(`${ts()}   Sample road: u=[${uPoint[0].toFixed(4)},${uPoint[1].toFixed(4)}] in=${inPoly}, swapped=${swapped}`);
                        sampleLogged++;
                    }

                    if (isRequired) {
                        roadsIncluded++;
                        allowedLinks.add(link.id);
                        const key = edgeKey(link.fromId.toString(), link.toId.toString());
                        if (!requiredEdgeKeys.has(key)) {
                            requiredEdgeKeys.add(key);
                            requiredEdges.push({ u: link.fromId.toString(), v: link.toId.toString(), link });
                            unriddenNodes.add(link.fromId.toString());
                            unriddenNodes.add(link.toId.toString());
                        }
                    }
                }
            });
            console.log(`${ts()} Polygon filtering: ${roadsIncluded}/${roadsChecked} roads selected (${Date.now() - polygonStartTime}ms)`);
        }

        if ((!manualRoute || manualRoute.length === 0) && (!selectionBoxes || selectionBoxes.length === 0) && (!selectionPolygons || selectionPolygons.length === 0)) {
            this.graph.forEachLink((link: any) => {
                if (!link.data.isRidden && !link.data.isAvoided) {
                    // Dedupe by key, not fromId < toId: a one-way street has only one link.
                    const key = edgeKey(link.fromId.toString(), link.toId.toString());
                    if (requiredEdgeKeys.has(key)) return;
                    requiredEdgeKeys.add(key); // needed for BFS component detection
                    requiredEdges.push({ u: link.fromId.toString(), v: link.toId.toString(), link });
                    unriddenNodes.add(link.fromId.toString());
                    unriddenNodes.add(link.toId.toString());
                }
            });
        }

        if (this.graph.getNodesCount() === 0) {
            console.warn(`${ts()} Cannot solve CPP: Graph is empty.`);
            return manualRoute ? manualRoute.map(p => ({ lon: p[0], lat: p[1] })) : [];
        }

        // A required edge that shares no path with the main road network (e.g. a
        // footpath stub mapped without a junction) can never be ridden to. Left in,
        // it could become the "main" component the sweep starts from, breaking the
        // route around it (#210), so treat it as already covered.
        const mainNetwork = this.largestConnectedComponent();
        const unreachable = requiredEdges.filter(re => !mainNetwork.has(re.u) || !mainNetwork.has(re.v));
        if (unreachable.length > 0) {
            console.log(`${ts()} Skipping ${unreachable.length} required edge(s) not connected to the road network.`);
            const keep = requiredEdges.filter(re => mainNetwork.has(re.u) && mainNetwork.has(re.v));
            requiredEdges.length = 0;
            requiredEdges.push(...keep);
            requiredEdgeKeys.clear();
            unriddenNodes.clear();
            for (const re of keep) {
                requiredEdgeKeys.add(edgeKey(re.u, re.v));
                unriddenNodes.add(re.u);
                unriddenNodes.add(re.v);
            }
        }

        if (requiredEdges.length === 0) {
            console.log(`${ts()} No unridden roads or mandatory segments found in this area.`);
            return manualRoute ? manualRoute.map(p => ({ lon: p[0], lat: p[1] })) : [];
        }

        let components: string[][] = [];
        const visitedNodes = new Set<string>();
        for (const node of unriddenNodes) {
            if (!visitedNodes.has(node)) {
                const component: string[] = [];
                const stack = [node];
                visitedNodes.add(node);
                while (stack.length > 0) {
                    const u = stack.pop()!;
                    component.push(u);
                    this.graph.getNode(u)?.links?.forEach((link: any) => {
                        const v = (link.fromId === u ? link.toId : link.fromId).toString();
                        if (visitedNodes.has(v)) return;
                        // Only walk required edges so we correctly detect disconnected
                        // pockets in the required-edge subgraph. Ridden/non-required
                        // roads provide bridges later (findClosestTarget), not here.
                        if (!requiredEdgeKeys.has(edgeKey(u, v))) return;
                        visitedNodes.add(v);
                        stack.push(v);
                    });
                }
                components.push(component);
            }
        }
        components.sort((a, b) => b.length - a.length);

        const edgesInFinalGraph: { u: string, v: string, data: EdgeData }[] = [];
        const reachableNodes = new Set(components[0]);
        const riddenPenaltyMap = this.buildRiddenPenaltyMap(riddenPenalty);

        // Every required edge is already unridden (the box/polygon filters above never
        // add an isRidden road to requiredEdges), so an "isolated pocket" — a required
        // component only reachable by detouring through already-ridden roads — is
        // always fresh mileage the user deliberately selected. It's bridged in
        // regardless of detour cost rather than silently dropped: a lasso is an
        // explicit request to cover everything inside it, and a street vanishing from
        // the route with no visible indication (previously logged as "skipping" and
        // otherwise unmentioned) was worse than an occasional longer detour.
        // Connect the nearest island first (Prim-style), not the largest. Bridging a big
        // island first can route its bridge straight over a small, not-yet-connected
        // island's required edges, which then get ridden twice: once as the bridge, once
        // as required coverage. Each step is one multi-source Dijkstra from everything
        // reachable so far to every remaining island node, using ANY link in the graph.
        const islandOf = new Map<string, string[]>();
        for (let i = 1; i < components.length; i++) for (const n of components[i]) islandOf.set(n, components[i]);
        while (islandOf.size > 0) {
            const bestResult = this.findClosestTargetMultiSource(reachableNodes, new Set(islandOf.keys()), undefined, riddenPenaltyMap);
            if (!bestResult) {
                for (const island of new Set(islandOf.values())) {
                    console.warn(`${ts()} Warning: Could not bridge component of size ${island.length}. Some roads may be omitted.`);
                }
                break;
            }
            const island = islandOf.get(bestResult.targetId)!;
            for (const n of island) {
                reachableNodes.add(n);
                islandOf.delete(n);
            }
            bestResult.path.forEach((p: any) => {
                const link = this.graph.getLink(p.id, p.idNext);
                if (link) {
                    edgesInFinalGraph.push({ u: p.id, v: p.idNext, data: { ...link.data, isVirtual: true } });
                    reachableNodes.add(p.id);
                    reachableNodes.add(p.idNext);
                }
            });
        }

        requiredEdges.forEach(re => {
            if (reachableNodes.has(re.u) && reachableNodes.has(re.v)) {
                edgesInFinalGraph.push({ u: re.u, v: re.v, data: re.link.data });
            }
        });

        const dMap = new Map<string, number>();
        edgesInFinalGraph.forEach(e => {
            dMap.set(e.u, (dMap.get(e.u) || 0) + 1);
            dMap.set(e.v, (dMap.get(e.v) || 0) + 1);
        });

        const nodesToFlip = new Set<string>();
        for (const [n, d] of dMap.entries()) if (d % 2 !== 0) nodesToFlip.add(n);

        // Prefer the node the manual route's own endpoint already snapped to (see
        // manualRouteStartNode/manualRouteEndNode above) over an independent re-snap of
        // startPoint/endPoint, so the parity toggle below always cancels the manual
        // route's actual odd endpoint instead of a nearby node that happens to be
        // literal-nearest to the raw click coordinate.
        const startNode = manualRouteStartNode ?? (startPoint ? this.findClosestNode(startPoint.lat, startPoint.lon, reachableNodes) : null);
        const endNode = manualRouteEndNode ?? (endPoint ? this.findClosestNode(endPoint.lat, endPoint.lon, reachableNodes) : null);

        if (startNode && endNode && startNode !== endNode) {
            if (nodesToFlip.has(startNode)) nodesToFlip.delete(startNode); else nodesToFlip.add(startNode);
            if (nodesToFlip.has(endNode)) nodesToFlip.delete(endNode); else nodesToFlip.add(endNode);
        }

        const remainingOdd = new Set(nodesToFlip);

        // Real prod crash (2026-09-13): a user drew two lassos several miles apart
        // (Duvall + Carnation, WA) without realizing selections accumulate rather
        // than replace -- selectionPolygons keeps every polygon ever drawn until
        // "Clear Workspace". The combined bbox fetched 102,100 OSM road edges and
        // produced 252 odd nodes needing pairwise APSP + 2-opt matching (each pair
        // needs a Dijkstra over the WHOLE fetched graph), which OOM-killed the
        // server.
        //
        // A flat odd-node cap doesn't work: a single legitimate selection (e.g. an
        // entire small town's street grid, all one connected area) can genuinely
        // have 200+ odd junctions just from real-world T-intersections, with no
        // fragmentation problem at all -- an early version of this guard capped at
        // 120 and false-positived on exactly that case. The actual cost driver is
        // odd-node count TIMES the size of the graph each Dijkstra has to search,
        // which is what blew up in the real crash (huge bbox from two far-apart
        // lassos -> huge graph) but stays small for a big-but-normal single area.
        const graphSize = this.graph.getLinkCount();
        const oddNodeWork = remainingOdd.size * graphSize;
        // The original crash was memory, not CPU: the distance matrix used to
        // hold a full path per pair (~42,000 multi-mile paths at 206 odd nodes),
        // which is what actually exhausted the heap. That matrix now holds
        // weights only and paths are built for the chosen pairs alone, so what
        // remains is one Dijkstra per odd node — bounded CPU that degrades
        // gracefully. These limits exist to keep a pathological selection from
        // tying up a request for minutes, and sit far above real routes:
        // 500 odd nodes over a 200k-edge network is already an extreme case.
        const MAX_ODD_NODE_WORK = 100_000_000;
        const MAX_ODD_NODES_HARD_CAP = 500;
        if (oddNodeWork > MAX_ODD_NODE_WORK || remainingOdd.size > MAX_ODD_NODES_HARD_CAP) {
            throw new Error(`This selection is too large or fragmented to route (${remainingOdd.size} disconnected junctions across a ${graphSize}-edge road network). If you drew more than one area, "Clear Workspace" and try a single, smaller selection -- separate areas that are far apart make routing exponentially more expensive.`);
        }

        // No fixed end, but the rider heads back toward returnTowardPoint afterwards.
        if (!endNode && startNode && returnTowardPoint) {
            const end = this.chooseEndTowardReturn(remainingOdd, startNode, returnTowardPoint);
            if (end && end !== startNode) {
                for (const n of [startNode, end]) if (remainingOdd.has(n)) remainingOdd.delete(n); else remainingOdd.add(n);
            }
        }

        console.log(`${ts()} Matching ${remainingOdd.size} odd nodes using APSP + 2-opt approach...`);
        
        const oddArray = Array.from(remainingOdd);
        // Weights only — see findAllTargetWeights. Carrying a path per pair here
        // is what exhausted memory on large selections; the paths for the pairs
        // actually chosen are reconstructed once the matching is settled.
        const distMatrix = new Map<string, Map<string, number>>();

        // 1. Compute APSP for odd nodes with a mild ridden penalty (see
        // MATCHING_RIDDEN_PENALTY comment) so short ridden connectors are still
        // preferred over long ones, without out-weighing doubling a nearby
        // required road entirely.
        for (const u of oddArray) {
            distMatrix.set(u, this.findAllTargetWeights(u, remainingOdd, MATCHING_RIDDEN_PENALTY));
        }

        // 2. Multiple random initial matchings with 2-opt refinement
        const { matching: bestMatching, totalWeight: bestTotalWeight, attempts: numStartAttempts } = this.matchOddNodes(oddArray, distMatrix);

        // Now that the pairing is settled, reconstruct paths for just these
        // pairs. Grouped by source so each source costs one Dijkstra regardless
        // of how many partners it ended up with.
        const matchedBySource = new Map<string, Set<string>>();
        for (const m of bestMatching || []) {
            if (!matchedBySource.has(m.u)) matchedBySource.set(m.u, new Set());
            matchedBySource.get(m.u)!.add(m.v);
        }
        const matchedPaths = new Map<string, any[]>();
        for (const [u, targets] of matchedBySource) {
            const res = this.findAllTargets(u, targets, undefined, MATCHING_RIDDEN_PENALTY);
            for (const [v, { path }] of res) matchedPaths.set(`${u}|${v}`, path);
        }

        const finalMatching = (bestMatching || []).map(m => ({
            ...m,
            path: matchedPaths.get(`${m.u}|${m.v}`) ?? [],
        }));
        console.log(`${ts()} Matching found with weight ${bestTotalWeight.toFixed(1)} after ${numStartAttempts} attempts.`);

        // Detailed match logging — coords help identify where doubled edges are visually
        if (finalMatching.length > 0) {
            for (let i = 0; i < finalMatching.length; i++) {
                const m = finalMatching[i];
                const uNode = this.graph.getNode(m.u);
                const vNode = this.graph.getNode(m.v);
                const uCoord = uNode ? `[${uNode.data.lat.toFixed(4)},${uNode.data.lon.toFixed(4)}]` : '?';
                const vCoord = vNode ? `[${vNode.data.lat.toFixed(4)},${vNode.data.lon.toFixed(4)}]` : '?';
                console.log(`${ts()}   Match ${i}: ${uCoord} ↔ ${vCoord} (wt=${m.weight.toFixed(0)}m, ${m.path.length} edges)`);
            }
        }

        // Forced bridging for any isolated odd nodes (safety fallback)
        const unmatched = new Set(oddArray);
        for (const match of finalMatching) {
            unmatched.delete(match.u);
            unmatched.delete(match.v);
        }
        for (const u of Array.from(unmatched)) {
             console.error(`${ts()} Could not match odd node ${u}. Adding forced bridge.`);
             const forced = this.findClosestTarget(u, reachableNodes, undefined, riddenPenaltyMap);
             if (forced) {
                 forced.path.forEach((p: any) => {
                     const link = this.graph.getLink(p.id, p.idNext);
                     if (link) edgesInFinalGraph.push({ u: p.id, v: p.idNext, data: { ...link.data, isVirtual: true } });
                 });
             }
        }

        // Apply final matched paths to the graph
        for (const match of finalMatching) {
            match.path.forEach((p: any) => {
                const link = this.graph.getLink(p.id, p.idNext);
                if (link) edgesInFinalGraph.push({ u: p.id, v: p.idNext, data: { ...link.data, isVirtual: true } });
            });
        }

        try {
            let trail: string[] = [];
            try {
                trail = this.buildGeographicEulerianTrail(edgesInFinalGraph, startNode || null);
            } catch (err) {
                console.warn(`${ts()} Eulerian trail failed. Attempting emergency repair (bridging disconnected components)...`, err);
                let repairSuccess = false;

                try {
                    // EMERGENCY REPAIR logic
                    const adj = new Map<string, string[]>();
                    edgesInFinalGraph.forEach(e => {
                        if (!adj.has(e.u)) adj.set(e.u, []);
                        if (!adj.has(e.v)) adj.set(e.v, []);
                        adj.get(e.u)!.push(e.v);
                        adj.get(e.v)!.push(e.u);
                    });

                    const visited = new Set<string>();
                    const repairComponents: string[][] = [];
                    for (const node of Array.from(adj.keys())) {
                        if (!visited.has(node)) {
                            const comp: string[] = [];
                            const stack = [node];
                            visited.add(node);
                            while (stack.length > 0) {
                                const u = stack.pop()!;
                                comp.push(u);
                                adj.get(u)?.forEach(v => {
                                    if (!visited.has(v)) { visited.add(v); stack.push(v); }
                                });
                            }
                            repairComponents.push(comp);
                        }
                    }

                    if (repairComponents.length > 1) {
                        console.log(`${ts()} Found ${repairComponents.length} disconnected components during repair. Bridging...`);
                        const mainComp = new Set(repairComponents[0]);
                        for (let i = 1; i < repairComponents.length; i++) {
                            const island = repairComponents[i];
                            const bestRepair = this.findClosestTargetMultiSource(new Set(island), mainComp, undefined, riddenPenaltyMap);

                            if (bestRepair) {
                                island.forEach(n => mainComp.add(n));
                                bestRepair.path.forEach((p: any) => {
                                    const link = this.graph.getLink(p.id, p.idNext);
                                    if (link) {
                                        edgesInFinalGraph.push({ u: p.id, v: p.idNext, data: { ...link.data, isVirtual: true } });
                                        edgesInFinalGraph.push({ u: p.idNext, v: p.id, data: { ...link.data, isVirtual: true } });
                                        mainComp.add(p.id);
                                        mainComp.add(p.idNext);
                                    }
                                });
                            }
                        }

                        trail = this.buildGeographicEulerianTrail(edgesInFinalGraph, startNode || null);
                        console.log(`${ts()} Emergency repair successful!`);
                        repairSuccess = true;
                    }
                } catch (repairErr) {
                    console.warn(`${ts()} Repair failed.`, repairErr);
                }

                if (!repairSuccess) {
                    console.warn(`${ts()} Falling back to greedy edge follower.`);
                    const fallbackNodes: string[] = [];
                    const remainingEdges = new Set(edgesInFinalGraph.map((e, idx) => idx));
                    let current = startNode || edgesInFinalGraph[0].u;
                    fallbackNodes.push(current);

                    while (remainingEdges.size > 0) {
                        let bestIdx = -1;
                        let flip = false;
                        for (const idx of remainingEdges) {
                            const e = edgesInFinalGraph[idx];
                            if (e.u === current) { bestIdx = idx; flip = false; break; }
                            if (e.v === current) { bestIdx = idx; flip = true; break; }
                        }

                        if (bestIdx !== -1) {
                            const e = edgesInFinalGraph[bestIdx];
                            current = flip ? e.u : e.v;
                            fallbackNodes.push(current);
                            remainingEdges.delete(bestIdx);
                        } else {
                            const nextIdx = Array.from(remainingEdges)[0];
                            const e = edgesInFinalGraph[nextIdx];
                            fallbackNodes.push(e.u, e.v);
                            current = e.v;
                            remainingEdges.delete(nextIdx);
                        }
                    }
                    trail = fallbackNodes;
                }
            }

            if (startNode) {
                if (startNode !== endNode) {
                    if (trail[0] !== startNode && trail[trail.length - 1] === startNode) trail.reverse();
                } else {
                    const idx = trail.indexOf(startNode);
                    if (idx !== -1 && (trail[0] !== startNode || trail[trail.length - 1] !== startNode)) {
                        const base = trail.slice(0, -1);
                        trail = [...base.slice(idx), ...base.slice(0, idx), startNode];
                    }
                }
            }
            // A closed circuit (or a trail with no fixed start) can run either way round;
            // take whichever direction walks fewer one-way streets backwards.
            if (!startNode || (trail.length > 1 && trail[0] === trail[trail.length - 1])) {
                const reversed = [...trail].reverse();
                if (this.countOnewayViolations(reversed) < this.countOnewayViolations(trail)) trail = reversed;
            }
            const requiredOneways = new Set<string>();
            for (const e of edgesInFinalGraph) {
                if (e.data.isVirtual) continue;
                const forward = !!this.graph.getLink(e.u, e.v), backward = !!this.graph.getLink(e.v, e.u);
                if (forward && !backward) requiredOneways.add(`${e.u}|${e.v}`);
                if (backward && !forward) requiredOneways.add(`${e.v}|${e.u}`);
            }
            trail = this.repairOnewayViolations(trail, requiredOneways);

            const coords: { lat: number; lon: number; hasConstruction?: boolean }[] = [];

            for (let i = 0; i < trail.length; i++) {
                const id = trail[i];
                const n = this.graph.getNode(id);
                if (!n) continue;

                // Check if the next edge has construction
                let hasConstruction = false;
                if (i < trail.length - 1) {
                    const nextId = trail[i + 1];
                    const edge = edgesInFinalGraph.find(e =>
                        (e.u === id && e.v === nextId) || (e.v === id && e.u === nextId)
                    );

                    if ((edge?.data ?? this.graph.getLink(id, nextId)?.data)?.hasConstruction) {
                        hasConstruction = true;
                    }

                    // NO LONGER SKIPPING VIRTUAL BRIDGES
                    // We want a continuous path for the user to follow, even if it includes backtracking.
                    // This prevents "jumps" on the map and fragmented GPX files.
                }

                // Add the current node with construction info
                coords.push({
                    lat: n.data.lat,
                    lon: n.data.lon,
                    ...(hasConstruction && { hasConstruction: true })
                });
            }

            // If the user's endpoint click landed mid-edge (not at an
            // intersection), the trail above ends at the nearest intersection
            // node which can be visually past the actual click. Project the
            // endpoint onto its closest edge and truncate (or extend) the
            // coords so the route stops exactly at that point.
            if (endPoint && coords.length > 0) {
                const snap = this.findClosestPointOnEdge(endPoint.lat, endPoint.lon);
                if (snap) {
                    const uNode = this.graph.getNode(snap.u);
                    const vNode = this.graph.getNode(snap.v);
                    if (uNode && vNode) {
                        return applyEndpointSnap(coords, endPoint, snap, uNode.data, vNode.data,
                            !!this.graph.getLink(snap.u, snap.v), !!this.graph.getLink(snap.v, snap.u));
                    }
                }
            }

            return coords;
        } catch (e: any) {
            console.error("Route construction failed:", e.message);
            throw e;
        }
    }
}
