import { haversineM } from '../geometry';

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

export function pointInPolygon(point: [number, number], polygon: [number, number][]): boolean {
    const [x, y] = point;
    const bounds = getPolygonBounds(polygon);
    if (x < bounds.minLat || x > bounds.maxLat || y < bounds.minLon || y > bounds.maxLon) {
        return false;
    }
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i];
        const [xj, yj] = polygon[j];
        const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

export function pointInAnyPolygon(point: [number, number], polygons: [number, number][][]): boolean {
    return polygons.some(polygon => pointInPolygon(point, polygon));
}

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

    const NODE_THRESHOLD_M = 5;
    if (minNodeDist - distToSnap <= NODE_THRESHOLD_M) return coords;

    const eq = (a: number, b: number) => Math.abs(a - b) < 1e-9;
    const isU = (c: { lat: number, lon: number }) => eq(c.lat, uCoord.lat) && eq(c.lon, uCoord.lon);
    const isV = (c: { lat: number, lon: number }) => eq(c.lat, vCoord.lat) && eq(c.lon, vCoord.lon);

    let lastIdx = -1;
    for (let i = 0; i < coords.length - 1; i++) {
        const a = coords[i], b = coords[i + 1];
        if ((isU(a) && isV(b)) || (isV(a) && isU(b))) lastIdx = i;
    }

    const NEAR_END_FRACTION = 0.1;
    const allowedFromEnd = Math.max(5, Math.ceil(coords.length * NEAR_END_FRACTION));
    const isNearEnd = lastIdx !== -1 && (coords.length - 1 - lastIdx) <= allowedFromEnd;
    if (isNearEnd) {
        return [...coords.slice(0, lastIdx + 1), { lat: snap.lat, lon: snap.lon }];
    }

    const last = coords[coords.length - 1];
    if ((isU(last) && canTravelUtoV) || (isV(last) && canTravelVtoU)) {
        return [...coords, { lat: snap.lat, lon: snap.lon }];
    }
    return coords;
}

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
