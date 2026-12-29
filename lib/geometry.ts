/**
 * Calculates the distance between two points on Earth using the Haversine formula.
 * @param lat1 Latitude of the first point in decimal degrees
 * @param lon1 Longitude of the first point in decimal degrees
 * @param lat2 Latitude of the second point in decimal degrees
 * @param lon2 Longitude of the second point in decimal degrees
 * @returns Distance in meters
 */
export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000; // Radius of the Earth in meters
    const toR = (d: number) => d * Math.PI / 180;
    const dLat = toR(lat2 - lat1);
    const dLon = toR(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + 
              Math.cos(toR(lat1)) * Math.cos(toR(lat2)) * 
              Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

// Whether a [lat, lon] line passes through the box, even with no point of its own inside:
// a straight road is often just its two ends, miles apart.
export function lineTouchesBox(line: [number, number][], box: { south: number; north: number; west: number; east: number }): boolean {
    if (line.length === 1) return segmentTouchesBox(line[0], line[0], box);
    for (let i = 1; i < line.length; i++) if (segmentTouchesBox(line[i - 1], line[i], box)) return true;
    return false;
}

function segmentTouchesBox(a: [number, number], b: [number, number], box: { south: number; north: number; west: number; east: number }): boolean {
    let from = 0, to = 1;
    for (const [start, end, low, high] of [[a[0], b[0], box.south, box.north], [a[1], b[1], box.west, box.east]]) {
        const delta = end - start;
        if (delta === 0) {
            if (start < low || start > high) return false;
            continue;
        }
        const t1 = (low - start) / delta, t2 = (high - start) / delta;
        from = Math.max(from, Math.min(t1, t2));
        to = Math.min(to, Math.max(t1, t2));
        if (from > to) return false;
    }
    return true;
}

/**
 * Converts decimal degrees to semicircles (Garmin internal format).
 * @param deg Decimal degrees
 * @returns Semicircles as an integer
 */
export function toSemicircles(deg: number): number {
    return Math.round(deg * (Math.pow(2, 31) / 180));
}
