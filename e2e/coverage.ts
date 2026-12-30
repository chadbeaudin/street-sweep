import { haversineM } from '../lib/geometry';

// Checks a finished route against the street map alone, without the app's routing code.

export type LatLon = { lat: number; lon: number };
export interface Way { tags: Record<string, string | undefined>; geometry: LatLon[] }

const STREETS = new Set(['residential', 'tertiary', 'unclassified', 'secondary', 'primary']);
// GPS can't tell a street from a ridden one this close to it, so the app may count it as ridden.
const GPS_BLUR_M = 50;
const ON_STREET_M = 5;
// A street never ridden before is worth going this much farther for.
const FRESH_WORTH = 1.3;

const nodeKey = (p: LatLon) => `${p.lat},${p.lon}`;
const pieceKey = (a: string, b: string) => a < b ? `${a}|${b}` : `${b}|${a}`;
const places = new Map<string, LatLon>();
const at = (key: string): LatLon => {
    let place = places.get(key);
    if (!place) { const [lat, lon] = key.split(',').map(Number); places.set(key, place = { lat, lon }); }
    return place;
};
const meters = (a: string, b: string) => { const p = at(a), q = at(b); return haversineM(p.lat, p.lon, q.lat, q.lon); };

export interface RouteCheck {
    // Unridden streets inside the area that the route never rides.
    missed: string[];
    // The most that one stretch of the route could be shortened by, still riding every unridden street and passing every stop.
    needless: { meters: number; from: string; to: string };
    lengthM: number;
}

export function checkRoute({ ways, route, ridden, isInArea, stops = [] }: {
    ways: Way[];
    route: LatLon[];
    ridden: LatLon[][]; // the rider's past rides
    isInArea: (p: LatLon) => boolean;
    stops?: LatLon[];
}): RouteCheck {
    const next = new Map<string, Set<string>>();
    // The app also takes in streets just over the edge.
    const nearArea = (p: LatLon) => [[0, 0], [2e-4, 0], [-2e-4, 0], [0, 3e-4], [0, -3e-4]].some(([dLat, dLon]) => isInArea({ lat: p.lat + dLat, lon: p.lon + dLon }));
    // Everything the route may have come for, and the streets it must not leave out.
    const known = new Set<string>(), toRide = new Set<string>(), mustRide = new Map<string, string>();
    const riddenPieces = ridden.flatMap(ride => ride.slice(1).map((b, i) => [ride[i], b] as const));
    const nearRide = (from: LatLon, to: LatLon, within: number, pieces = riddenPieces.filter(([a, b]) => isAround(from, a, b) || isAround(to, a, b))) => [0.25, 0.5, 0.75].map(t => ({ lat: from.lat + (to.lat - from.lat) * t, lon: from.lon + (to.lon - from.lon) * t }))
        .filter(p => pieces.some(([a, b]) => metersFromPiece(p, a, b) < within)).length;
    const link = (a: string, b: string) => { if (!next.has(a)) next.set(a, new Set()); next.get(a)!.add(b); };
    for (const way of ways) {
        const street = STREETS.has(way.tags.highway ?? '');
        for (let i = 1; i < way.geometry.length; i++) {
            const from = way.geometry[i - 1], to = way.geometry[i], a = nodeKey(from), b = nodeKey(to);
            if (street && way.tags.oneway !== '-1') link(a, b);
            if (street && !['yes', '1', 'true'].includes(way.tags.oneway ?? '')) link(b, a);
            if (nearRide(from, to, ON_STREET_M) === 3) { known.add(pieceKey(a, b)); continue; }
            if (nearArea(from) || nearArea(to)) toRide.add(pieceKey(a, b));
            if (street && isInArea(from) && isInArea(to) && nearRide(from, to, GPS_BLUR_M) === 0) mustRide.set(pieceKey(a, b), way.tags.name ?? 'a street');
        }
    }

    const nodes = route.map(nodeKey).filter((k, i, all) => k !== all[i - 1]);
    const passes = new Map<string, number>();
    for (let i = 1; i < nodes.length; i++) passes.set(pieceKey(nodes[i - 1], nodes[i]), (passes.get(pieceKey(nodes[i - 1], nodes[i])) ?? 0) + 1);
    const missed = [...mustRide].filter(([piece]) => !passes.has(piece)).map(([piece, name]) => `${name} ${piece}`);

    const isStop = nodes.map(k => stops.some(s => haversineM(at(k).lat, at(k).lon, s.lat, s.lon) < 30));
    let needless = { meters: 0, from: '', to: '' };
    for (let i = 0; i < nodes.length - 2; i++) {
        const lengths = new Map<string, number>(), inStretch = new Map<string, number>();
        let length = 0;
        for (let j = i + 1; j < nodes.length; j++) {
            const piece = pieceKey(nodes[j - 1], nodes[j]);
            inStretch.set(piece, (inStretch.get(piece) ?? 0) + 1);
            if (toRide.has(piece) && inStretch.get(piece) === passes.get(piece)) break;
            length += meters(nodes[j - 1], nodes[j]) / (known.has(piece) || passes.get(piece)! > 1 ? 1 : FRESH_WORTH);
            lengths.set(nodes[j], length);
            if (isStop[j]) break;
        }
        if (lengths.size < 2 && !lengths.has(nodes[i])) continue;
        const shortest = distancesFrom(nodes[i], next, Math.max(...lengths.values()));
        for (const [to, taken] of lengths) {
            const saving = taken - (shortest.get(to) ?? Infinity);
            if (saving > needless.meters) needless = { meters: saving, from: nodes[i], to };
        }
    }
    return { missed, needless, lengthM: nodes.slice(1).reduce((sum, k, i) => sum + meters(nodes[i], k), 0) };
}

function distancesFrom(start: string, next: Map<string, Set<string>>, limit: number): Map<string, number> {
    const best = new Map<string, number>(), open = new Map([[start, 0]]);
    while (open.size > 0) {
        let here = '', reached = Infinity;
        for (const [k, d] of open) if (d < reached) { here = k; reached = d; }
        if (reached > limit) break;
        open.delete(here);
        best.set(here, reached);
        for (const to of next.get(here) ?? []) {
            const d = reached + meters(here, to);
            if (!best.has(to) && d < (open.get(to) ?? Infinity)) open.set(to, d);
        }
    }
    return best;
}

// A quick look before measuring: whether p is within about 300 ft of the piece's outline.
const isAround = (p: LatLon, a: LatLon, b: LatLon) => p.lat > Math.min(a.lat, b.lat) - 0.001 && p.lat < Math.max(a.lat, b.lat) + 0.001
    && p.lon > Math.min(a.lon, b.lon) - 0.0015 && p.lon < Math.max(a.lon, b.lon) + 0.0015;

function metersFromPiece(p: LatLon, a: LatLon, b: LatLon): number {
    const mLat = 111_320, mLon = mLat * Math.cos(p.lat * Math.PI / 180);
    const bx = (b.lon - a.lon) * mLon, by = (b.lat - a.lat) * mLat, px = (p.lon - a.lon) * mLon, py = (p.lat - a.lat) * mLat;
    const t = Math.max(0, Math.min(1, (px * bx + py * by) / (bx * bx + by * by || 1)));
    return Math.hypot(px - t * bx, py - t * by);
}
