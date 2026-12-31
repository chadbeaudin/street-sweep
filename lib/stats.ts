import { haversineM } from './geometry';
import { addToRunSplit, emptyRunSplit, runKind, type RunKind, type RunTypeSplit } from './running';

const METERS_PER_MILE = 1609.344;

// A manual refresh pulls the rider's whole Strava history against the app-wide
// rate limit, so it's allowed at most this often per athlete.
export const STATS_REFRESH_COOLDOWN_MS = 15 * 60 * 1000;
const METERS_TO_FEET = 3.28084;
const SECONDS_PER_HOUR = 3600;

export interface RideRecords {
    totalDistanceMiles: number;
    longestRideMiles: number;
    biggestClimbFeet: number;
    activeDays: number;
    // Moving time (#230): time actually riding, which says more about effort than distance.
    totalHours: number;
    ridesPerYear: { year: number; rides: number; miles: number; hours: number }[];
}

// Records/totals derived from per-activity summary data (no geocoding needed).
// Arrays are parallel: distances/elevations in meters, startDates ISO strings.
export function computeRideRecords(distancesM: number[], elevationsM: number[], startDates: string[], movingTimesS: number[] = []): RideRecords {
    let totalM = 0, longestM = 0, biggestClimbM = 0, totalS = 0;
    const days = new Set<string>();
    const perYear = new Map<number, { rides: number; miles: number; hours: number }>();

    for (let i = 0; i < distancesM.length; i++) {
        const d = distancesM[i] || 0;
        totalM += d;
        if (d > longestM) longestM = d;
        const e = elevationsM[i] || 0;
        if (e > biggestClimbM) biggestClimbM = e;
        const seconds = movingTimesS[i] || 0;
        totalS += seconds;

        const iso = startDates[i];
        if (iso) {
            days.add(iso.slice(0, 10)); // YYYY-MM-DD
            const year = Number(iso.slice(0, 4));
            if (year) {
                const y = perYear.get(year) ?? { rides: 0, miles: 0, hours: 0 };
                y.rides += 1;
                y.miles += d / METERS_PER_MILE;
                y.hours += seconds / SECONDS_PER_HOUR;
                perYear.set(year, y);
            }
        }
    }

    return {
        totalDistanceMiles: totalM / METERS_PER_MILE,
        longestRideMiles: longestM / METERS_PER_MILE,
        biggestClimbFeet: biggestClimbM * METERS_TO_FEET,
        activeDays: days.size,
        totalHours: totalS / SECONDS_PER_HOUR,
        ridesPerYear: Array.from(perYear.entries())
            .map(([year, v]) => ({ year, ...v }))
            .sort((a, b) => a.year - b.year),
    };
}

export interface ActivityTotals {
    activities: number;
    distanceMiles: number;
    elevationFeet: number;
    longestRideMiles: number;
    biggestClimbFeet: number;
    activeDays: number;
    hours: number;
}

export function computeActivityTotals(distancesM: number[], elevationsM: number[], startDates: string[], movingTimesS: number[] = []): ActivityTotals {
    const records = computeRideRecords(distancesM, elevationsM, startDates, movingTimesS);
    return {
        activities: distancesM.length,
        distanceMiles: records.totalDistanceMiles,
        elevationFeet: elevationsM.reduce((sum, m) => sum + (m || 0), 0) * METERS_TO_FEET,
        longestRideMiles: records.longestRideMiles,
        biggestClimbFeet: records.biggestClimbFeet,
        activeDays: records.activeDays,
        hours: records.totalHours,
    };
}

export interface RideTypeTotals {
    rides: number;
    miles: number;
    elevationFeet: number;
    hours: number;
}

export interface RideTypeBreakdown {
    mountain: RideTypeTotals;
    roadGravel: RideTypeTotals;
    perYear: { year: number; mountainMiles: number; roadGravelMiles: number; mountainHours: number; roadGravelHours: number }[];
}

const MOUNTAIN_BIKE_FRAME_TYPE = 1;

// The bike decides: Strava's activity type is unreliable (MountainBikeRide only
// arrived in 2022, so older MTB rides are plain "Ride"). Rides with no bike, or
// a bike whose frame type couldn't be looked up, fall back to the activity type.
export function isMountainBikeRide(type: string, gearId: string, gearFrameTypes: Map<string, number>): boolean {
    const frameType = gearFrameTypes.get(gearId);
    if (frameType !== undefined) return frameType === MOUNTAIN_BIKE_FRAME_TYPE;
    return ['mountainbikeride', 'emountainbikeride'].includes(type?.toLowerCase());
}

// Splits real-world rides into mountain bike vs everything else (road and
// gravel combined). Arrays are parallel, distances/elevations in meters.
export function computeRideTypeBreakdown(types: string[], distancesM: number[], elevationsM: number[], startDates: string[] = [], gearIds: string[] = [], gearFrameTypes: Map<string, number> = new Map(), movingTimesS: number[] = []): RideTypeBreakdown {
    const empty = (): RideTypeTotals => ({ rides: 0, miles: 0, elevationFeet: 0, hours: 0 });
    const breakdown: RideTypeBreakdown = { mountain: empty(), roadGravel: empty(), perYear: [] };
    const perYear = new Map<number, RideTypeBreakdown['perYear'][number]>();
    for (let i = 0; i < types.length; i++) {
        const isMountain = isMountainBikeRide(types[i], gearIds[i] ?? '', gearFrameTypes);
        const bucket = isMountain ? breakdown.mountain : breakdown.roadGravel;
        const miles = (distancesM[i] || 0) / METERS_PER_MILE;
        const hours = (movingTimesS[i] || 0) / SECONDS_PER_HOUR;
        bucket.rides += 1;
        bucket.miles += miles;
        bucket.hours += hours;
        bucket.elevationFeet += (elevationsM[i] || 0) * METERS_TO_FEET;

        const year = Number(startDates[i]?.slice(0, 4));
        if (year) {
            const y = perYear.get(year) ?? { year, mountainMiles: 0, roadGravelMiles: 0, mountainHours: 0, roadGravelHours: 0 };
            if (isMountain) { y.mountainMiles += miles; y.mountainHours += hours; } else { y.roadGravelMiles += miles; y.roadGravelHours += hours; }
            perYear.set(year, y);
        }
    }
    breakdown.perYear = Array.from(perYear.values()).sort((a, b) => a.year - b.year);
    return breakdown;
}

export interface YearRide {
    id: string;
    name: string;
    date: string;
    miles: number;
    elevationFeet: number;
    hours: number;
    mountainBike: boolean;
    kind?: RunKind; // running mode only
}

export interface YearDetail {
    year: number;
    months: { month: number; rides: number; mountainMiles: number; roadGravelMiles: number; mountainHours: number; roadGravelHours: number; onFoot?: RunTypeSplit }[];
    rides: YearRide[]; // newest first
}

interface YearActivity {
    id: string;
    name: string;
    start_date: string;
    start_date_local?: string;
    distance?: number;
    total_elevation_gain?: number;
    moving_time?: number;
    type: string;
    sport_type?: string;
    gear_id?: string | null;
}

export function computeYearDetail(year: number, activities: YearActivity[], gearFrameTypes: Map<string, number> = new Map(), mode: ActivityMode = 'cycling'): YearDetail {
    const months = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, rides: 0, mountainMiles: 0, roadGravelMiles: 0, mountainHours: 0, roadGravelHours: 0, ...(mode === 'running' ? { onFoot: emptyRunSplit() } : {}) }));
    const rides = activities.map(a => {
        const date = a.start_date_local || a.start_date;
        const ride: YearRide = {
            id: String(a.id),
            name: a.name,
            date,
            miles: (a.distance || 0) / METERS_PER_MILE,
            elevationFeet: (a.total_elevation_gain || 0) * METERS_TO_FEET,
            hours: (a.moving_time || 0) / SECONDS_PER_HOUR,
            mountainBike: isMountainBikeRide(a.sport_type || a.type, a.gear_id ?? '', gearFrameTypes),
            ...(mode === 'running' ? { kind: runKind(a.sport_type || a.type) } : {}),
        };
        const month = months[Number(date.slice(5, 7)) - 1];
        month.rides += 1;
        if (month.onFoot && ride.kind) addToRunSplit(month.onFoot, ride.kind, ride.miles, ride.hours);
        if (ride.mountainBike) { month.mountainMiles += ride.miles; month.mountainHours += ride.hours; } else { month.roadGravelMiles += ride.miles; month.roadGravelHours += ride.hours; }
        return ride;
    });
    return { year, months, rides: rides.sort((a, b) => b.date.localeCompare(a.date)) };
}

// UTC month, matching the bucket computeYearDetail put the ride in.
export function ridesInMonth(rides: YearRide[], month: number): YearRide[] {
    return rides.filter(r => Number(r.date.slice(5, 7)) === month);
}

// Runs only: walks and hikes would drag the pace down.
function averageRunMph(rides: YearRide[]): number {
    const runs = rides.filter(r => r.kind && r.kind !== 'walk' && r.miles > 0 && r.hours > 0);
    const hours = runs.reduce((sum, r) => sum + r.hours, 0);
    return hours > 0 ? runs.reduce((sum, r) => sum + r.miles, 0) / hours : 0;
}

export function summarizeRides(rides: YearRide[]) {
    return {
        rides: rides.length,
        miles: rides.reduce((sum, r) => sum + r.miles, 0),
        elevationFeet: rides.reduce((sum, r) => sum + r.elevationFeet, 0),
        hours: rides.reduce((sum, r) => sum + r.hours, 0),
        activeDays: new Set(rides.map(r => r.date.slice(0, 10))).size,
        avgRunMph: averageRunMph(rides),
    };
}

// Cell side ≈ 15m. Small enough to capture a single road segment without
// merging adjacent parallel roads; large enough that GPS noise on the same
// segment maps to the same cell across activities.
const CELL_METERS = 15;
const DEG_PER_METER = 1 / 111320;
const CELL_DEG = CELL_METERS * DEG_PER_METER;

// "1,234 h" for totals; "5h 12m" for a single ride.
export function formatHours(hours: number): string {
    return `${Math.round(hours).toLocaleString()} h`;
}

export function formatDuration(hours: number): string {
    const minutes = Math.round(hours * 60);
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

export function quantizeCellKey(lat: number, lon: number): string {
    const cellLat = Math.floor(lat / CELL_DEG);
    const cellLon = Math.floor(lon / CELL_DEG);
    return `${cellLat}:${cellLon}`;
}

/**
 * Build the set of unique grid cells touched by all activity polylines.
 * Subdivides each segment so cells between sparse polyline vertices are
 * still counted (Strava summary_polylines can skip whole blocks).
 */
export function buildCoverageCells(riddenRoads: [number, number][][]): Set<string> {
    const cells = new Set<string>();
    for (const polyline of riddenRoads) {
        if (!polyline || polyline.length === 0) continue;
        cells.add(quantizeCellKey(polyline[0][0], polyline[0][1]));
        for (let i = 1; i < polyline.length; i++) {
            const [aLat, aLon] = polyline[i - 1];
            const [bLat, bLon] = polyline[i];
            const segMeters = haversineM(aLat, aLon, bLat, bLon);
            const steps = Math.max(1, Math.ceil(segMeters / CELL_METERS));
            for (let s = 1; s <= steps; s++) {
                const t = s / steps;
                cells.add(quantizeCellKey(aLat + (bLat - aLat) * t, aLon + (bLon - aLon) * t));
            }
        }
    }
    return cells;
}

export function cellsToMiles(cellCount: number): number {
    return (cellCount * CELL_METERS) / METERS_PER_MILE;
}

export function computeUniqueMiles(riddenRoads: [number, number][][]): number {
    return cellsToMiles(buildCoverageCells(riddenRoads).size);
}

/**
 * Build coverage cells from a road network represented as [lat, lon] polylines.
 * Same quantization as buildCoverageCells so the result is directly comparable
 * to a coverage set built from ridden activities.
 */
export function buildRoadNetworkCells(roads: [number, number][][]): Set<string> {
    return buildCoverageCells(roads);
}

export function pointInPolygon(lat: number, lon: number, polygon: [number, number][]): boolean {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [iLat, iLon] = polygon[i];
        const [jLat, jLon] = polygon[j];
        const intersect = (iLon > lon) !== (jLon > lon) &&
            lat < (jLat - iLat) * (lon - iLon) / (jLon - iLon) + iLat;
        if (intersect) inside = !inside;
    }
    return inside;
}

// The ~5 km buckets a track passes through, each with the first track point seen in it.
// Same quantization as lib/nominatim's reverse-geocode cache key, so each bucket is one lookup.
export function placeBucketKey(lat: number, lon: number): string {
    return `${Math.round(lat * 20) / 20}:${Math.round(lon * 20) / 20}`;
}

export function placeBucketsAlong(polyline: [number, number][]): Map<string, [number, number]> {
    const buckets = new Map<string, [number, number]>();
    for (const [lat, lon] of polyline ?? []) {
        const key = placeBucketKey(lat, lon);
        if (!buckets.has(key)) buckets.set(key, [lat, lon]);
    }
    return buckets;
}

export function polylineCentroid(polyline: [number, number][]): [number, number] | null {
    if (!polyline || polyline.length === 0) return null;
    let sumLat = 0, sumLon = 0;
    for (const [lat, lon] of polyline) { sumLat += lat; sumLon += lon; }
    return [sumLat / polyline.length, sumLon / polyline.length];
}

// Outdoor cycling types only. 'virtualride' (Zwift and other indoor trainers)
// is deliberately excluded: its GPS coordinates are fictional and land in
// random real countries, polluting coverage stats, geography, and the map.
// StreetSweep only cares about real roads ridden.
const BIKING_TYPES = new Set([
    'ride',
    'ebikeride',
    'gravelride',
    'mountainbikeride',
    'emountainbikeride',
    'velomobile',
    'handcycle'
]);

export function isBikingActivity(type?: string): boolean {
    if (!type) return false; // Must have an explicit biking type
    return BIKING_TYPES.has(type.toLowerCase());
}

// VirtualRide (Zwift/indoor trainer) is real cycling effort but has no
// real-world GPS location, so it's deliberately excluded from
// isBikingActivity — including it there would put fake locations on the
// ridden-roads map and inflate geographic coverage stats. It should still
// count toward lifetime activity/elevation totals, which don't need a real
// location, hence this separate, broader check.
export function isCyclingActivity(type?: string): boolean {
    if (!type) return false;
    return isBikingActivity(type) || type.toLowerCase() === 'virtualride';
}

// "Running" mode really means "on foot" -- runs, walks, and hikes all count
// (#88 follow-up: a rider wants credit for any street covered on foot, not
// just actual runs). 'virtualrun' (treadmill) is deliberately excluded for
// the same reason 'virtualride' is: no real-world GPS location.
const RUNNING_TYPES = new Set([
    'run',
    'trailrun',
    'walk',
    'hike',
    'snowshoe',
]);

export function isRunningActivity(type?: string): boolean {
    if (!type) return false;
    return RUNNING_TYPES.has(type.toLowerCase());
}

// Mirrors isCyclingActivity's broader "counts toward lifetime totals" check.
export function isRunningActivityBroad(type?: string): boolean {
    if (!type) return false;
    return isRunningActivity(type) || type.toLowerCase() === 'virtualrun';
}

export type ActivityMode = 'cycling' | 'running';

// Real-world-GPS check (map overlay / ridden roads) for the given mode.
export function isModeActivity(type: string | undefined, mode: ActivityMode): boolean {
    return mode === 'cycling' ? isBikingActivity(type) : isRunningActivity(type);
}

// Broader "counts toward lifetime totals" check for the given mode.
export function isModeActivityBroad(type: string | undefined, mode: ActivityMode): boolean {
    return mode === 'cycling' ? isCyclingActivity(type) : isRunningActivityBroad(type);
}

// Shown as soon as the rider is known to be on Strava, without waiting for their
// rides to load; the dialog fetches its own numbers. Hidden only once we know there are none.
// Lives here rather than in StatsDialog so the page can use it without loading the dialog's chart code (#182).
export function shouldShowStatsButton(stravaConnected: boolean, signedInWithStrava: boolean, riddenRoads: unknown[] | null): boolean {
    return (stravaConnected || signedInWithStrava) && riddenRoads?.length !== 0;
}
