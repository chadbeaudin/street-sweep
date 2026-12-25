import polyline from '@mapbox/polyline';
import { filterRiddenRoadsToBbox } from './riddenRoads';
import type { BBox } from './roadTiles';

// /api/roads sends each road as an encoded polyline when asked (#181): about 7x
// smaller than [lat, lon] arrays, and 3x smaller after gzip. Precision 5 is about
// 1m, finer than OSM's own geometry and invisible at map scale; the client only
// draws with these roads and hit-tests the cursor against them.
export const ROAD_ENCODING = 'polyline5';
const PRECISION = 5;

export const encodeRoads = (roads: [number, number][][]): string[] => roads.map(r => polyline.encode(r, PRECISION));

export const decodeRoads = (encoded: string[]): [number, number][][] => encoded.map(s => polyline.decode(s, PRECISION) as [number, number][]);

// Every click sends the same rides, so each is encoded only the first time.
const encodedRides = new WeakMap<[number, number][], string>();

function encodeRide(ride: [number, number][]): string {
    const known = encodedRides.get(ride);
    if (known !== undefined) return known;
    const encoded = polyline.encode(ride, PRECISION);
    encodedRides.set(ride, encoded);
    return encoded;
}

// What a routing request carries of the rider's roads (#307). Nothing is lost: these
// roads were decoded from polylines of the same precision in the first place.
export function encodeRoadsInBbox(roads: [number, number][][] | null, bbox: BBox): string[] | null {
    return filterRiddenRoadsToBbox(roads, bbox)?.map(encodeRide) ?? null;
}
