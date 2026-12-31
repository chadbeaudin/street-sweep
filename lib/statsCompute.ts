import { fetchOSMData } from './overpass';
import { roadsFromOSM } from './roadsFromOSM';
import { reverseGeocode, searchCityPolygon } from './nominatim';
import {
    buildCoverageCells,
    cellsToMiles,
    pointInPolygon,
    placeBucketsAlong,
    computeRideRecords,
    computeActivityTotals,
    computeRideTypeBreakdown,
    ActivityTotals,
    RideRecords,
    RideTypeBreakdown
} from './stats';
import { computeRiderInsights, type RiderInsights } from './statsInsights';
import { computeRunTypeBreakdown, runKind, type RunTypeBreakdown } from './running';
import { fetchCyclingRiddenRoads, fetchGearFrameTypes, type ActivityEffortSample } from './strava';
import { prisma } from './prisma';
import type { ActivityMode, Creds } from './riddenRoadsRefresh';

const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;

const MAX_CITIES = 5;

// Bump when the stats computation changes shape/semantics so cached rows
// computed by an older version are recomputed in the background on next open.
// v2: dashboard is biking-only (walks/hikes/runs excluded from every metric).
// v3: bikingStats holds name lists (drill-down) instead of bare counts.
// v4: place names reverse-geocoded in English (accept-language=en).
// v5: virtual/indoor and stationary rides excluded from the ridden set.
// v6: bikingStats levels carry parent chain for hierarchical drill-down.
// v7: records added (total distance, exploration %, longest ride, climb, active days, per-year).
// v8: totalActivities/totalElevationFeet include VirtualRide.
// v9: rideTypeBreakdown (mountain bike vs road/gravel) added.
// v10: ride type decided by the bike's frame type; per-year ride type split.
// v11: totals split into IRL vs virtual; records are combined.
// v12: virtualPerYear added for the per-year chart.
// v13: moving time (hours) added to totals, per-year and ride types.
// v14: a ride counts toward every place it passes through, not just its midpoint (#233).
// v15: rider insights (Eddington, YTD pace, streaks, duration buckets, day-of-week & seasonality).
// v16: power (kJ, NP, peak watts, VI, monthly EF) and heart rate (avg/max HR, intensity mix) insights.
// v17: recent rolling trends (7d/14d/28d momentum + 12-week rolling average + NP/EF trends).
// v18: outlier-resistant 98th-percentile max HR and realistic ride-average HR intensity buckets (<70 / 70-80 / 80%+).
// v19: moving-time (minutes) Eddington number.
// v21: Training Load daily effort + climbing Eddington (#300).
// v22: Strava activity references for single-activity records (longest ride, biggest climb, peak power, max HR) (#311).
// v23: Weekly streak start/end date ranges for Timeline drill-down (#311).
// v24: e-mountain-bike rides counted, days and years in the rider's own time zone, freeways left out of city miles.
// v25: running insights (pace, best times, threshold pace, efficiency) and the run/trail/walk breakdown (#389).
export const STATS_VERSION = 25;

interface CityStats {
    name: string;
    state: string | null;
    activityCount: number;
    riddenMiles: number;
    totalMiles: number;
    percent: number;
}

export interface StatsPayload {
    version?: number;
    totalActivities: number;
    totalUniqueMiles: number;
    totalElevationFeet: number;
    totalDistanceMiles?: number;
    totalHours?: number;
    explorationPct?: number; // unique (deduped) miles / total distance ridden
    longestRideMiles?: number;
    biggestClimbFeet?: number;
    activeDays?: number;
    ridesPerYear?: RideRecords['ridesPerYear'];
    virtualPerYear?: RideRecords['ridesPerYear'];
    rideTypeBreakdown?: RideTypeBreakdown;
    runTypeBreakdown?: RunTypeBreakdown;
    split?: { irl: ActivityTotals; virtual: ActivityTotals };
    cities: CityStats[];
    bikingStats?: BikingGeographies;
    insights?: RiderInsights;
}

interface BikingGeographies {
    countries: string[];
    states: { name: string; country: string }[];
    counties: { name: string; state: string; country: string }[];
    cities: { name: string; county: string | null; state: string; country: string }[];
}

// Cycling stays on the bare athleteId key so existing cached rows keep
// matching (no DB migration needed); running gets a distinct suffixed key so
// switching modes never mixes the two activity sets in the same cache row.
interface VirtualActivities {
    distances: number[];
    elevations: number[];
    startDates: string[];
    movingTimes: number[];
    ids?: string[];
    names?: string[];
    types?: string[];
    effort?: ActivityEffortSample[];
}

export const statsCacheKey = (athleteId: string, mode: ActivityMode) => mode === 'running' ? `${athleteId}__running` : athleteId;

function filterCellsByPolygon(cells: Set<string>, polygon: [number, number][]): Set<string> {
    const CELL_METERS = 15;
    const DEG_PER_METER = 1 / 111320;
    const CELL_DEG = CELL_METERS * DEG_PER_METER;
    const out = new Set<string>();
    for (const key of cells) {
        const [cLat, cLon] = key.split(':').map(Number);
        const lat = (cLat + 0.5) * CELL_DEG;
        const lon = (cLon + 0.5) * CELL_DEG;
        if (pointInPolygon(lat, lon, polygon)) out.add(key);
    }
    return out;
}

const METERS_TO_FEET = 3.28084;

// riddenRoads/activityElevations/etc. are the real-world-trackable subset
// (used for coverage miles and per-city geocoding, which need an actual GPS
// track). totalCyclingActivities/totalCyclingElevationGainMeters are broader
// — they also include VirtualRide (indoor trainer rides have no real-world
// location, but their elevation/activity count are still real) — so the
// "Activities" and "Climbed" dashboard totals aren't missing indoor rides.
async function computeStats(riddenRoads: [number, number][][], activityElevations: number[], activityDistances: number[] = [], activityStartDates: string[] = [], activityTypes: string[] = [], activityGearIds: string[] = [], gearFrameTypes: Map<string, number> = new Map(), mode: ActivityMode = 'cycling', totalCyclingActivities: number = riddenRoads.length, totalCyclingElevationGainMeters: number = activityElevations.reduce((sum, m) => sum + (m || 0), 0), virtual: VirtualActivities = { distances: [], elevations: [], startDates: [], movingTimes: [] }, activityMovingTimes: number[] = [], activityEffort: ActivityEffortSample[] = [], activityIds: string[] = [], activityNames: string[] = [], now: Date = new Date()): Promise<StatsPayload> {
    console.log(`${ts()} Stats: computing coverage cells for ${riddenRoads.length} cycling activities`);
    const records = computeRideRecords(activityDistances, activityElevations, activityStartDates, activityMovingTimes);
    const irl = computeActivityTotals(activityDistances, activityElevations, activityStartDates, activityMovingTimes);
    const virtualTotals = computeActivityTotals(virtual.distances, virtual.elevations, virtual.startDates, virtual.movingTimes);
    const virtualRecords = computeRideRecords(virtual.distances, virtual.elevations, virtual.startDates, virtual.movingTimes);
    const allDistances = [...activityDistances, ...virtual.distances];
    const allElevations = [...activityElevations, ...virtual.elevations];
    const allStartDates = [...activityStartDates, ...virtual.startDates];
    // Padded so virtual times line up when outdoor times are missing.
    const allMovingTimes = [...activityDistances.map((_, i) => activityMovingTimes[i] ?? 0), ...virtual.movingTimes];
    const allIds = [...activityDistances.map((_, i) => activityIds[i] ?? ''), ...virtual.distances.map((_, i) => virtual.ids?.[i] ?? '')];
    const allNames = [...activityDistances.map((_, i) => activityNames[i] ?? ''), ...virtual.distances.map((_, i) => virtual.names?.[i] ?? '')];
    const allTypes = [...activityDistances.map((_, i) => activityTypes[i] ?? ''), ...virtual.distances.map((_, i) => virtual.types?.[i] ?? '')];
    const allEffort: (ActivityEffortSample | undefined)[] = [
        ...activityDistances.map((_, i) => activityEffort[i]),
        ...virtual.distances.map((_, i) => virtual.effort?.[i]),
    ];
    const combined = computeRideRecords(allDistances, allElevations, allStartDates, allMovingTimes);
    const insights = computeRiderInsights(
        allDistances.map((distanceM, i) => ({
            id: allIds[i] || undefined,
            name: allNames[i] || undefined,
            distanceM,
            elevationM: allElevations[i] ?? 0,
            startDate: allStartDates[i] ?? '',
            movingTimeS: allMovingTimes[i] ?? 0,
            ...allEffort[i],
            ...(mode === 'running' ? { kind: runKind(allTypes[i]), isVirtual: i >= activityDistances.length } : {}),
        })),
        now,
        mode,
    );
    const totalCells = buildCoverageCells(riddenRoads);
    const totalUniqueMiles = cellsToMiles(totalCells.size);
    const totalElevationFeet = totalCyclingElevationGainMeters * METERS_TO_FEET;

    // A ride is credited to every place it passes through. Its midpoint alone missed any
    // city the rider started in and rode out of (#233). Buckets are ~5km and shared across
    // rides, so hundreds of rides in one metro area still collapse to a few dozen lookups.
    const bucketsByActivity = riddenRoads.map(placeBucketsAlong);
    const uniqueBuckets = new Map<string, [number, number]>();
    for (const buckets of bucketsByActivity) {
        for (const [bucketKey, point] of buckets) {
            if (!uniqueBuckets.has(bucketKey)) uniqueBuckets.set(bucketKey, point);
        }
    }
    console.log(`${ts()} Stats: ${uniqueBuckets.size} unique ~5km buckets to reverse-geocode`);

    const bucketResult = new Map<string, { city: string | null; county: string | null; state: string | null; country: string | null } | null>();
    const bucketEntries = Array.from(uniqueBuckets.entries());
    let rateLimitHits = 0;
    let bailed = false;
    for (let i = 0; i < bucketEntries.length; i++) {
        const [bucketKey, c] = bucketEntries[i];
        try {
            const r = await reverseGeocode(c[0], c[1]);
            bucketResult.set(bucketKey, { city: r.city, county: r.county, state: r.state, country: r.country });
            rateLimitHits = 0;
            if ((i + 1) % 25 === 0) {
                console.log(`${ts()} Stats: reverse-geocode progress ${i + 1}/${bucketEntries.length}`);
            }
        } catch (e: any) {
            const msg = e?.message || String(e);
            console.warn(`${ts()} reverse-geocode bucket ${bucketKey} failed: ${msg}`);
            bucketResult.set(bucketKey, null);
            if (msg.includes('429') || msg.includes('abort')) {
                rateLimitHits++;
                if (rateLimitHits >= 5) {
                    console.warn(`${ts()} Stats: bailing out of reverse-geocode after ${rateLimitHits} consecutive rate-limit/timeout errors`);
                    bailed = true;
                    break;
                }
            }
        }
    }
    console.log(`${ts()} Stats: reverse-geocoding complete (${bucketResult.size}/${bucketEntries.length} buckets resolved)`);

    // A rate-limit bail leaves geographies/cities incomplete. Throw instead of
    // returning a degraded result, so refreshInBackground skips persisting and
    // the previous good cache is preserved (a later refresh retries once the
    // Nominatim rate-limit window clears).
    if (bailed) {
        throw new Error('reverse-geocoding bailed on sustained rate-limits; skipping persist to protect cached stats');
    }

    type Place = { city: string | null; county: string | null; state: string | null; country: string | null };
    const placesByActivity: Place[][] = bucketsByActivity.map(buckets =>
        Array.from(buckets.keys()).map(bucketKey => bucketResult.get(bucketKey)).filter((place): place is Place => !!place));

    const byCity = new Map<string, { city: string; state: string | null; country: string | null; activityIdx: number[] }>();
    for (let i = 0; i < placesByActivity.length; i++) {
        for (const info of placesByActivity[i]) {
            if (!info.city) continue;
            const key = `${info.city}|${info.state ?? ''}|${info.country ?? ''}`;
            let entry = byCity.get(key);
            if (!entry) { entry = { city: info.city, state: info.state, country: info.country, activityIdx: [] }; byCity.set(key, entry); }
            // A ride crosses several buckets of the same city; count it once.
            if (entry.activityIdx[entry.activityIdx.length - 1] !== i) entry.activityIdx.push(i);
        }
    }

    const topCities = Array.from(byCity.values())
        .sort((a, b) => b.activityIdx.length - a.activityIdx.length)
        .slice(0, MAX_CITIES);

    const cities: CityStats[] = [];
    for (const entry of topCities) {
        try {
            const cityPoly = await searchCityPolygon(entry.city, entry.state, entry.country);
            if (!cityPoly) {
                cities.push({ name: entry.city, state: entry.state, activityCount: entry.activityIdx.length, riddenMiles: 0, totalMiles: 0, percent: 0 });
                continue;
            }

            console.log(`${ts()} Stats: fetching road network for ${entry.city} (bbox ${JSON.stringify(cityPoly.bbox)})`);
            const cityOSM = await fetchOSMData(cityPoly.bbox);
            const networkPolys = roadsFromOSM(cityOSM);

            const insidePolys = networkPolys.filter(p => {
                const mid = p[Math.floor(p.length / 2)];
                return pointInPolygon(mid[0], mid[1], cityPoly.polygon);
            });
            const totalNetCells = buildCoverageCells(insidePolys);
            const totalMiles = cellsToMiles(totalNetCells.size);

            const cityRiddenCells = filterCellsByPolygon(totalCells, cityPoly.polygon);
            const riddenInCity = new Set<string>();
            for (const k of cityRiddenCells) if (totalNetCells.has(k)) riddenInCity.add(k);
            const riddenMiles = cellsToMiles(riddenInCity.size);

            const percent = totalMiles > 0 ? (riddenMiles / totalMiles) * 100 : 0;
            cities.push({ name: entry.city, state: entry.state, activityCount: entry.activityIdx.length, riddenMiles, totalMiles, percent });
        } catch (e: any) {
            console.warn(`${ts()} city stats failed for ${entry.city}:`, e?.message || e);
            cities.push({ name: entry.city, state: entry.state, activityCount: entry.activityIdx.length, riddenMiles: 0, totalMiles: 0, percent: 0 });
        }
    }

    // placesByActivity is already biking-only (non-biking activities were filtered
    // out at the top). Dedup each level while keeping its parent chain so the UI
    // can drill Country -> State -> County -> City.
    const countrySet = new Set<string>();
    const stateMap = new Map<string, { name: string; country: string }>();
    const countyMap = new Map<string, { name: string; state: string; country: string }>();
    const cityMap = new Map<string, { name: string; county: string | null; state: string; country: string }>();

    for (const info of placesByActivity.flat()) {
        const country = info.country ?? '';
        const state = info.state ?? '';
        if (info.country) countrySet.add(info.country);
        if (info.state) stateMap.set(`${state}|${country}`, { name: info.state, country });
        if (info.county) countyMap.set(`${info.county}|${state}|${country}`, { name: info.county, state, country });
        if (info.city) cityMap.set(`${info.city}|${state}|${country}`, { name: info.city, county: info.county ?? null, state, country });
    }

    const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);
    const bikingStats: BikingGeographies = {
        countries: Array.from(countrySet).sort((a, b) => a.localeCompare(b)),
        states: Array.from(stateMap.values()).sort(byName),
        counties: Array.from(countyMap.values()).sort(byName),
        cities: Array.from(cityMap.values()).sort(byName),
    };

    // Virtual rides cover no real roads, so new ground is measured against IRL distance only.
    const explorationPct = irl.distanceMiles > 0
        ? (totalUniqueMiles / irl.distanceMiles) * 100
        : 0;

    return {
        version: STATS_VERSION,
        totalActivities: totalCyclingActivities,
        totalUniqueMiles,
        totalElevationFeet,
        totalDistanceMiles: combined.totalDistanceMiles,
        totalHours: combined.totalHours,
        explorationPct,
        longestRideMiles: combined.longestRideMiles,
        biggestClimbFeet: combined.biggestClimbFeet,
        activeDays: combined.activeDays,
        ridesPerYear: records.ridesPerYear,
        virtualPerYear: virtualRecords.ridesPerYear,
        rideTypeBreakdown: mode === 'cycling' ? computeRideTypeBreakdown(activityTypes, activityDistances, activityElevations, activityStartDates, activityGearIds, gearFrameTypes, activityMovingTimes) : undefined,
        runTypeBreakdown: mode === 'running' ? computeRunTypeBreakdown(activityTypes, activityDistances, activityElevations, activityStartDates, activityMovingTimes) : undefined,
        split: { irl, virtual: virtualTotals },
        cities,
        bikingStats,
        insights,
    };
}

// A city whose streets couldn't be loaded comes back as 0 of 0 miles. That's an outage, not
// lost progress, so it keeps the coverage it had.
export function keepKnownCoverage(cities: CityStats[], previous: CityStats[] | undefined): CityStats[] {
    return cities.map(city => {
        if (city.totalMiles > 0) return city;
        const known = previous?.find(p => p.name === city.name && p.state === city.state && p.totalMiles > 0);
        return known ? { ...known, activityCount: city.activityCount } : city;
    });
}

// The DB connection can intermittently reject on transient network blips.
// Retry idempotent DB ops rather than surfacing the blip to the user (reads)
// or throwing away minutes of compute (writes).
export async function withDbRetry<T>(op: () => Promise<T>, label: string): Promise<T> {
    const delays = [500, 2000, 5000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
            return await op();
        } catch (e: any) {
            if (attempt === delays.length) throw e;
            console.warn(`${ts()} Stats: ${label} attempt ${attempt + 1} failed (${e?.message || e}); retrying`);
            await new Promise(r => setTimeout(r, delays[attempt]));
        }
    }
    throw new Error('unreachable');
}

async function persistStats(athleteId: string, stats: StatsPayload): Promise<void> {
    await withDbRetry(() => prisma.statsCache.upsert({
        where: { athleteId },
        create: { athleteId, stats: stats as any, refreshedAt: new Date() },
        update: { stats: stats as any, refreshedAt: new Date() }
    }), 'persist');
}


// Runs only on the worker machine (lib/athleteSyncWorker.ts). Fetches the ride
// set server-side so no client ever ships it in a request body.
export async function recomputeStats(athleteId: string, creds: Creds | undefined, mode: ActivityMode): Promise<void> {
    const key = statsCacheKey(athleteId, mode);
    console.log(`${ts()} Stats: recompute starting for ${key}`);
    const { riddenRoads, activityElevations, activityDistances, activityStartDates, activityTypes, activityGearIds, activityIds, activityNames, totalCyclingActivities, totalCyclingElevationGainMeters, virtualDistances, virtualElevations, virtualStartDates, activityMovingTimes, virtualMovingTimes, virtualIds, virtualNames, virtualTypes, activityEffort, virtualEffort, utcOffsetMs } = await fetchCyclingRiddenRoads(creds, mode);
    const gearFrameTypes = mode === 'cycling' ? await fetchGearFrameTypes(creds, activityGearIds) : new Map<string, number>();
    const fresh = await computeStats(riddenRoads, activityElevations, activityDistances, activityStartDates, activityTypes, activityGearIds, gearFrameTypes, mode, totalCyclingActivities, totalCyclingElevationGainMeters, { distances: virtualDistances, elevations: virtualElevations, startDates: virtualStartDates, movingTimes: virtualMovingTimes ?? [], ids: virtualIds, names: virtualNames, types: virtualTypes, effort: virtualEffort }, activityMovingTimes ?? [], activityEffort ?? [], activityIds ?? [], activityNames ?? [], new Date(Date.now() + (utcOffsetMs ?? 0)));
    const previous = await prisma.statsCache.findUnique({ where: { athleteId: key } }).catch(() => null);
    fresh.cities = keepKnownCoverage(fresh.cities, (previous?.stats as unknown as StatsPayload | undefined)?.cities);
    await persistStats(key, fresh);
    console.log(`${ts()} Stats: recompute complete for ${key}`);
}
