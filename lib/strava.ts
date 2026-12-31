import polyline from '@mapbox/polyline';
import { isModeActivity, isModeActivityBroad, ActivityMode } from './stats';
import { haversineM } from './geometry';
import { prisma } from './prisma';
import { riddenTileKey } from './roadTiles';
import { riddenRoadsCacheKey } from './riddenRoadsRefresh';
import { parseFtpFromComment, parseFtpFromNamedActivityComment, FtpReading } from './ftp';
import { enqueueAthleteSync } from './athleteSyncQueue';
import { stravaFetch } from './stravaApi';
import { incrementMetric } from './metrics';
import { UserFacingError } from './apiErrors';
import { decryptToken, encryptToken } from './tokenCrypto';
import type { RideTrack } from './suggestRoute';

// Stationary/indoor-trainer rides imported into Strava keep a fixed GPS point,
// so their track barely moves. Drop any ride whose bounding-box diagonal is
// under this — real rides (even a 0.9km Kuwait spin, ~360m span) clear it.
const MIN_TRACK_SPAN_METERS = 250;

function trackSpanMeters(poly: [number, number][]): number {
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    for (const [lat, lon] of poly) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
    }
    return haversineM(minLat, minLon, maxLat, maxLon);
}

function isRealTrack(poly: [number, number][]): boolean {
    return poly.length >= 2 && trackSpanMeters(poly) >= MIN_TRACK_SPAN_METERS;
}

export interface StravaActivity {
    id: string;
    name: string;
    map: {
        summary_polyline: string; // empty with no GPS track, as on a trainer
    };
    start_date: string;
    start_date_local?: string;
    distance?: number; // meters
    total_elevation_gain?: number; // meters; Strava returns 0 if unknown
    moving_time?: number; // seconds
    type: string;
    sport_type?: string;
    gear_id?: string | null;
    comment_count?: number;
    device_watts?: boolean;
    average_watts?: number;
    weighted_average_watts?: number;
    max_watts?: number;
    kilojoules?: number;
    has_heartrate?: boolean;
    average_heartrate?: number;
    max_heartrate?: number;
    suffer_score?: number;
}

// Wall-clock date in the rider's local timezone (Strava formats start_date_local as Z-suffixed
// local ISO), falling back to UTC start_date for older or synthetic records.
export function activityLocalDate(a: Pick<StravaActivity, 'start_date' | 'start_date_local'>): string {
    return a.start_date_local || a.start_date || '';
}

// How far the rider's clock is from UTC, going by their latest activity. Activity dates are
// local, so "today" and "this year" have to be too.
export function riderUtcOffsetMs(activities: Pick<StravaActivity, 'start_date' | 'start_date_local'>[]): number {
    const latest = activities.reduce<(typeof activities)[number] | null>((a, b) => (b.start_date_local && (!a || b.start_date > a.start_date) ? b : a), null);
    const offset = latest ? Date.parse(latest.start_date_local!) - Date.parse(latest.start_date) : 0;
    return Number.isFinite(offset) && Math.abs(offset) <= 14 * 60 * 60 * 1000 ? offset : 0;
}

export interface ActivityEffortSample {
    deviceWatts?: boolean;
    avgWatts?: number;
    weightedWatts?: number;
    maxWatts?: number;
    kilojoules?: number;
    avgHr?: number;
    maxHr?: number;
    sufferScore?: number;
}

type RawStravaIdObj = { id_str?: unknown; id?: unknown };

// Strava 64-bit IDs exceed Number.MAX_SAFE_INTEGER; prefer id_str when present.
export function extractStravaId(obj: RawStravaIdObj | null | undefined): string {
    if (typeof obj?.id_str === 'string' && obj.id_str.length > 0) return obj.id_str;
    if (typeof obj?.id === 'string' && obj.id.length > 0) return obj.id;
    if (typeof obj?.id === 'number' && Number.isFinite(obj.id)) return String(obj.id);
    return '';
}

// Every field the app reads. Strava sends about 60; dropping the rest almost halves
// the cached list, which is loaded whole on most requests (#308).
const STORED_FIELDS: Record<Exclude<keyof StravaActivity, 'id' | 'map'>, true> = {
    name: true, start_date: true, start_date_local: true, distance: true, total_elevation_gain: true, moving_time: true,
    type: true, sport_type: true, gear_id: true, comment_count: true, device_watts: true, average_watts: true,
    weighted_average_watts: true, max_watts: true, kilojoules: true, has_heartrate: true, average_heartrate: true,
    max_heartrate: true, suffer_score: true,
};

function toStoredActivity(raw: Omit<StravaActivity, 'id'> & RawStravaIdObj): StravaActivity {
    const fields = raw as unknown as Record<string, unknown>;
    const kept = Object.fromEntries(Object.keys(STORED_FIELDS).filter(f => fields[f] !== undefined).map(f => [f, fields[f]]));
    return { id: extractStravaId(raw), map: { summary_polyline: raw.map?.summary_polyline || '' }, ...kept } as StravaActivity;
}

// Rides and runs count toward stats without a GPS track, as on a trainer or treadmill (#371).
// Anything else is only worth keeping for its track.
function isKept(a: { type: string; sport_type?: string; map?: { summary_polyline?: string } }): boolean {
    const type = a.sport_type || a.type;
    return !!a.map?.summary_polyline || isModeActivityBroad(type, 'cycling') || isModeActivityBroad(type, 'running');
}

// Compares only stored fields, in a fixed order: Postgres returns stored JSON with
// its keys rearranged, so comparing it as-is reported a change on every sync (#308).
function sameActivities(a: StravaActivity[], b: StravaActivity[]): boolean {
    const normalized = (list: StravaActivity[]) => list.map(x => JSON.stringify(toStoredActivity(x))).sort();
    return a.length === b.length && JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}

function normalizeCachedActivities(raw: unknown): StravaActivity[] {
    if (!Array.isArray(raw)) return [];
    return raw.map(a => ({ ...a, id: extractStravaId(a as RawStravaIdObj) }));
}

export interface RiddenActivities {
    riddenRoads: [number, number][][];
    activityElevations: number[];
    activityTypes: string[];
    activityGearIds: string[];
    activityDistances: number[]; // meters
    activityStartDates: string[]; // ISO
    activityMovingTimes: number[]; // seconds
    activityIds?: string[];
    activityNames?: string[];
    // Broader than riddenRoads: also includes VirtualRide (real cycling
    // effort, no real-world GPS location) for lifetime activity/elevation
    // totals — see isCyclingActivity.
    totalCyclingActivities: number;
    totalCyclingElevationGainMeters: number;
    // The broad set minus the real-world tracks above: VirtualRide/VirtualRun
    // plus indoor trainer and GPS-less rides.
    virtualDistances: number[]; // meters
    virtualTypes?: string[];
    virtualElevations: number[];
    virtualStartDates: string[]; // ISO
    virtualMovingTimes: number[]; // seconds
    virtualIds?: string[];
    virtualNames?: string[];
    activityEffort?: ActivityEffortSample[];
    virtualEffort?: ActivityEffortSample[];
    utcOffsetMs?: number;
}

function toEffortSample(a: StravaActivity): ActivityEffortSample {
    return {
        deviceWatts: a.device_watts,
        avgWatts: a.average_watts,
        weightedWatts: a.weighted_average_watts,
        maxWatts: a.max_watts,
        kilojoules: a.kilojoules,
        avgHr: a.has_heartrate === false ? undefined : a.average_heartrate,
        maxHr: a.has_heartrate === false ? undefined : a.max_heartrate,
        sufferScore: a.suffer_score,
    };
}

// Single source of truth for what the app treats as "ridden": real-world
// activity of the selected mode (cycling or running) only. Everything else
// (the other mode, walks/hikes) and tracks that barely move (stationary/
// indoor trainers) are dropped here so they never reach the map overlay,
// coverage stats, or the routing ridden-penalty.
// `fullResolution` swaps in a ride's stored full GPS track where one exists --
// used by the ridden-roads worker for matching, while the browser keeps the
// smaller route line.
export async function fetchCyclingRiddenRoads(creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }, mode: ActivityMode = 'cycling', { fullResolution = false, deferBackfill = false } = {}): Promise<RiddenActivities> {
    const athleteId = await resolveAthleteId(creds);
    const all = await getCachedOrFetchActivities(creds);
    // No summary line means no GPS, so there's no track to ask Strava for either.
    const realCandidates = all.filter(a => a.map.summary_polyline && isModeActivity(a.sport_type || a.type, mode));

    // Prefer the full-resolution polyline (StravaActivityDetail) when it's been
    // backfilled -- Strava's summary_polyline is decimated for map thumbnails
    // and can flatten a tight loop or curve down to almost nothing, which made
    // ridden-road matching miss streets a rider had genuinely covered.
    const detailRows = await prisma.stravaActivityDetail.findMany({
        where: { activityId: { in: realCandidates.map(a => a.id) } },
    }).catch(() => [] as { activityId: string; polyline: string }[]);
    const detailByActivity = new Map(detailRows.map(d => [d.activityId, d.polyline]));

    if (deferBackfill) {
        fetchRecentActivityStreams(athleteId, realCandidates, creds)
            .catch((e: any) => console.warn(`[Strava] Stream fetch skipped: ${e.message}`));
    } else {
        try {
            await fetchRecentActivityStreams(athleteId, realCandidates, creds);
        } catch (e: any) {
            console.warn(`[Strava] Stream fetch skipped: ${e.message}`);
        }
    }
    const streamRows = fullResolution
        ? await prisma.stravaActivityStream.findMany({
            where: { activityId: { in: realCandidates.map(a => a.id) }, polyline: { not: '' } },
        }).catch(() => [] as { activityId: string; polyline: string }[])
        : [];
    const streamByActivity = new Map(streamRows.map(s => [s.activityId, s.polyline]));

    const real = realCandidates
        .map(a => ({
            a,
            poly: polyline.decode(streamByActivity.get(a.id) || detailByActivity.get(a.id) || a.map.summary_polyline) as [number, number][],
        }))
        .filter(({ poly }) => isRealTrack(poly));

    // Gradually backfill detail for real rides not yet cached, bounded per call so
    // a rider with a long backlog catches up over several syncs instead of one
    // sync hitting Strava's shared rate limit (#61) all at once. Permanent cache:
    // a completed ride's GPS trace never changes, so this is a one-time cost per
    // activity across the whole app's lifetime, not per sync.
    if (deferBackfill) {
        backfillActivityDetails(athleteId, real.map(r => r.a), creds)
            .catch((e: any) => console.warn(`[Strava] Detail backfill skipped: ${e.message}`));
    } else {
        try {
            await backfillActivityDetails(athleteId, real.map(r => r.a), creds);
        } catch (e: any) {
            console.warn(`[Strava] Detail backfill skipped: ${e.message}`);
        }
    }

    const allCycling = all.filter(a => isModeActivityBroad(a.sport_type || a.type, mode));
    const realIds = new Set(real.map(r => r.a.id));
    const virtual = allCycling.filter(a => !realIds.has(a.id));
    return {
        riddenRoads: real.map(r => r.poly),
        activityElevations: real.map(r => r.a.total_elevation_gain ?? 0),
        activityTypes: real.map(r => r.a.sport_type || r.a.type || ''),
        activityGearIds: real.map(r => r.a.gear_id ?? ''),
        activityDistances: real.map(r => r.a.distance ?? 0),
        activityStartDates: real.map(r => activityLocalDate(r.a)),
        activityMovingTimes: real.map(r => r.a.moving_time ?? 0),
        activityIds: real.map(r => r.a.id),
        activityNames: real.map(r => r.a.name ?? ''),
        totalCyclingActivities: allCycling.length,
        totalCyclingElevationGainMeters: allCycling.reduce((sum, a) => sum + (a.total_elevation_gain ?? 0), 0),
        virtualDistances: virtual.map(a => a.distance ?? 0),
        virtualTypes: virtual.map(a => a.sport_type || a.type || ''),
        virtualElevations: virtual.map(a => a.total_elevation_gain ?? 0),
        virtualStartDates: virtual.map(a => activityLocalDate(a)),
        virtualMovingTimes: virtual.map(a => a.moving_time ?? 0),
        virtualIds: virtual.map(a => a.id),
        virtualNames: virtual.map(a => a.name ?? ''),
        activityEffort: real.map(r => toEffortSample(r.a)),
        virtualEffort: virtual.map(toEffortSample),
        utcOffsetMs: riderUtcOffsetMs(all),
    };
}

// The same real-world set fetchCyclingRiddenRoads counts, narrowed to one year,
// so a year's rides add up to its bar on the stats chart.
export async function fetchActivitiesForYear(creds: { clientId?: string; clientSecret?: string; refreshToken?: string; athleteId?: string } | undefined, mode: ActivityMode, year: number): Promise<StravaActivity[]> {
    const all = await getCachedOrFetchActivities(creds, { staleOk: true });
    const candidates = all.filter(a => activityLocalDate(a).startsWith(`${year}-`) && isModeActivity(a.sport_type || a.type, mode));
    const detailRows = await prisma.stravaActivityDetail.findMany({
        where: { activityId: { in: candidates.map(a => a.id) } },
    }).catch(() => [] as { activityId: string; polyline: string }[]);
    const detailByActivity = new Map(detailRows.map(d => [d.activityId, d.polyline]));
    return candidates.filter(a => isRealTrack(polyline.decode(detailByActivity.get(a.id) || a.map.summary_polyline) as [number, number][]));
}

export interface RangeStravaActivity {
    activity: StravaActivity;
    isVirtual: boolean;
}

// Broad mode activities (outdoor + virtual/indoor) in [startDate, endDate] (YYYY-MM-DD, inclusive),
// served from the Postgres activity cache so interactive zooming never burns Strava API quota.
export async function fetchActivitiesForRange(
    creds: { clientId?: string; clientSecret?: string; refreshToken?: string; athleteId?: string } | undefined,
    mode: ActivityMode,
    startDate: string,
    endDate: string,
): Promise<RangeStravaActivity[]> {
    const all = await getCachedOrFetchActivities(creds, { staleOk: true });
    return all
        .filter(a => {
            if (!isModeActivityBroad(a.sport_type || a.type, mode)) return false;
            const ymd = activityLocalDate(a).slice(0, 10);
            return ymd >= startDate && ymd <= endDate;
        })
        .map(a => {
            const outdoorType = isModeActivity(a.sport_type || a.type, mode);
            const hasRealTrack = outdoorType && !!a.map?.summary_polyline && isRealTrack(polyline.decode(a.map.summary_polyline) as [number, number][]);
            return { activity: a, isVirtual: !hasRealTrack };
        });
}

// Every real-world ride of the mode as a track, preferring the stored full-resolution
// polyline -- used to find the rider's most common route and mark ridden streets (#80).
export async function fetchRideTracks(creds: { clientId?: string; clientSecret?: string; refreshToken?: string; athleteId?: string } | undefined, mode: ActivityMode): Promise<RideTrack[]> {
    const all = await getCachedOrFetchActivities(creds, { staleOk: true });
    const candidates = all.filter(a => isModeActivity(a.sport_type || a.type, mode));
    const detailRows = await prisma.stravaActivityDetail.findMany({
        where: { activityId: { in: candidates.map(a => a.id) } },
    }).catch(() => [] as { activityId: string; polyline: string }[]);
    const detailByActivity = new Map(detailRows.map(d => [d.activityId, d.polyline]));
    return candidates
        .map(a => ({
            id: a.id,
            name: a.name,
            startDate: a.start_date ?? '',
            distanceM: a.distance ?? 0,
            elevationGainM: a.total_elevation_gain ?? 0,
            poly: polyline.decode(detailByActivity.get(a.id) || a.map.summary_polyline) as [number, number][],
        }))
        .filter(r => isRealTrack(r.poly));
}

// Strava refused the refresh token itself (revoked or invalid), as opposed to an outage.
// Strava's own response is logged where it's thrown, not shown (#196).
export class StravaTokenRejectedError extends UserFacingError {
    constructor() {
        super('Strava no longer accepts this sign-in. Sign in with Strava again.');
    }
}

async function storedRefreshToken(athleteId: string): Promise<{ token: string; encrypted: string } | null> {
    const account = await prisma.account.findFirst({ where: { provider: 'strava', providerAccountId: athleteId }, select: { refresh_token: true } });
    return account?.refresh_token ? { token: decryptToken(account.refresh_token), encrypted: account.refresh_token } : null;
}

// Strava can replace the refresh token on any refresh, and the old one stops working at once (#372).
async function saveReplacedRefreshToken(athleteId: string | undefined, used: string, issued: string): Promise<void> {
    if (!athleteId) {
        console.warn('[Strava] Strava replaced a refresh token that belongs to no account here; update STRAVA_REFRESH_TOKEN');
        return;
    }
    const stored = await storedRefreshToken(athleteId);
    // Anything else there was saved since, by a new sign-in.
    if (stored?.token !== used) return;
    await prisma.account.updateMany({
        where: { provider: 'strava', providerAccountId: athleteId, refresh_token: stored.encrypted },
        data: { refresh_token: encryptToken(issued) },
    });
    console.log(`[Strava] Saved a new refresh token for athlete ${athleteId}`);
}

type AccessTokenCreds = { clientId?: string; clientSecret?: string; refreshToken?: string; athleteId?: string };

// Opening the app asks Strava for several things at once. Sharing one refresh stops the
// others from sending a token that the first one has just had replaced.
const TOKEN_REFRESHES = new Map<string, Promise<string>>();

export async function getStravaAccessToken(creds?: AccessTokenCreds): Promise<string> {
    const key = creds?.refreshToken?.trim() ?? '';
    const inFlight = TOKEN_REFRESHES.get(key);
    if (inFlight) return inFlight;
    const refresh = refreshWithLatestToken(creds).finally(() => TOKEN_REFRESHES.delete(key));
    TOKEN_REFRESHES.set(key, refresh);
    return refresh;
}

async function refreshWithLatestToken(creds?: AccessTokenCreds): Promise<string> {
    try {
        return await exchangeRefreshToken(creds);
    } catch (e) {
        if (!(e instanceof StravaTokenRejectedError) || !creds?.refreshToken || !creds.athleteId) throw e;
        // Queued jobs and requests already under way hold a copy that may have been replaced since.
        const latest = await storedRefreshToken(creds.athleteId);
        if (!latest || latest.token === creds.refreshToken.trim()) throw e;
        return getStravaAccessToken({ ...creds, refreshToken: latest.token });
    }
}

async function exchangeRefreshToken(creds?: AccessTokenCreds): Promise<string> {
    // Check if we received any non-empty credentials in the UI object
    const hasUICreds = !!(creds && (creds.clientId || creds.clientSecret || creds.refreshToken));

    // Use UI value if present (even if empty string, but we trim first), otherwise fallback to ENV
    const clientId = (creds?.clientId?.trim() || process.env.STRAVA_CLIENT_ID?.trim());
    const clientSecret = (creds?.clientSecret?.trim() || process.env.STRAVA_CLIENT_SECRET?.trim());
    const refreshToken = (creds?.refreshToken?.trim() || process.env.STRAVA_REFRESH_TOKEN?.trim());

    const source = hasUICreds ? 'UI' : 'ENV';
    console.log(`[Strava] Attempting token refresh. Source: ${source}, ClientID: ${clientId?.substring(0, 5)}...`);

    if (!clientId || !clientSecret || !refreshToken) {
        throw new UserFacingError(`Missing Strava credentials (${source}). Please configure them in Settings or your environment variables.`);
    }

    const params = new URLSearchParams();
    params.append('client_id', clientId);
    params.append('client_secret', clientSecret);
    params.append('refresh_token', refreshToken);
    params.append('grant_type', 'refresh_token');

    const response = await stravaFetch('https://www.strava.com/oauth/token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: params.toString()
    });

    if (!response.ok) {
        const errorText = await response.text();
        if (errorText.trimStart().startsWith('<')) {
            throw new UserFacingError('Strava is temporarily unavailable. Please try again in a few minutes.');
        }
        let errorMessage = `Failed to refresh Strava token: ${response.status} ${response.statusText}`;
        try {
            const errorJson = JSON.parse(errorText);
            if (errorJson.message) errorMessage += ` - ${errorJson.message}`;
            if (errorJson.errors) errorMessage += ` (${JSON.stringify(errorJson.errors)})`;
        } catch {
            errorMessage += ` - ${errorText.substring(0, 200)}`;
        }
        if (response.status === 400 || response.status === 401) {
            incrementMetric('account.strava_token_rejected');
            console.warn(`[Strava] Refresh token rejected: ${errorMessage}`);
            throw new StravaTokenRejectedError();
        }
        throw new Error(errorMessage);
    }

    const data = await response.json();
    const responseKeys = Object.keys(data);
    const receivedScope = data.scope || 'NOT_RETURNED';

    console.log(`[Strava] Refresh successful. Response Keys: ${responseKeys.join(', ')}`);
    console.log(`[Strava] Scope in response: ${receivedScope}`);

    if (!data.access_token) {
        throw new Error('Strava token refresh response did not contain an access_token');
    }

    if (data.refresh_token && data.refresh_token !== refreshToken) {
        // The access token still works, so what was asked for can go ahead.
        await saveReplacedRefreshToken(creds?.refreshToken ? creds.athleteId : undefined, refreshToken, data.refresh_token)
            .catch(e => console.error(`[Strava] Couldn't save a new refresh token: ${e.message}`));
    }

    // Check for activity read permission in the scopes
    if (receivedScope !== 'NOT_RETURNED' && !receivedScope.includes('activity:read')) {
        console.warn(`[Strava] WARNING: Token refreshed but missing 'activity:read' scope. Current permitted scopes: ${receivedScope}`);
    } else if (receivedScope === 'NOT_RETURNED') {
        console.log(`[Strava] Note: No scope returned in refresh response. This usually means scopes remain unchanged.`);
    }

    return data.access_token;
}

export async function getStravaAthleteId(accessToken: string): Promise<string> {
    const res = await stravaFetch('https://www.strava.com/api/v3/athlete', {
        headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    if (!res.ok) throw new Error(`Strava /athlete failed: ${res.status}`);
    const data = await res.json();
    const athleteId = extractStravaId(data);
    if (!athleteId) throw new Error('Strava /athlete response missing id');
    return athleteId;
}

// Resolving the athlete ID costs a live Strava call (token refresh + /athlete),
// so it's cached in-process by refresh_token. Shared here rather than each
// caller keeping its own copy, so they all draw down the same in-memory cache
// instead of independently re-resolving (and re-costing rate-limit budget).
const ATHLETE_ID_CACHE = new Map<string, string>();
// Concurrent callers on a cold cache share one lookup instead of each spending a token refresh and an /athlete call (#148).
const ATHLETE_ID_LOOKUPS = new Map<string, Promise<string>>();

export async function resolveAthleteId(creds?: { clientId?: string; clientSecret?: string; refreshToken?: string; athleteId?: string }): Promise<string> {
    if (creds?.athleteId) return creds.athleteId;
    const cacheKey = creds?.refreshToken || '';
    if (cacheKey && ATHLETE_ID_CACHE.has(cacheKey)) return ATHLETE_ID_CACHE.get(cacheKey)!;
    const inFlight = cacheKey ? ATHLETE_ID_LOOKUPS.get(cacheKey) : undefined;
    if (inFlight) return inFlight;
    const lookup = (async () => getStravaAthleteId(await getStravaAccessToken(creds)))();
    if (!cacheKey) return lookup;
    ATHLETE_ID_LOOKUPS.set(cacheKey, lookup);
    try {
        const athleteId = await lookup;
        ATHLETE_ID_CACHE.set(cacheKey, athleteId);
        return athleteId;
    } finally {
        ATHLETE_ID_LOOKUPS.delete(cacheKey);
    }
}

export async function fetchAllStravaActivities(creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }): Promise<StravaActivity[]> {
    const accessToken = await getStravaAccessToken(creds);
    return fetchAllStravaActivitiesWithToken(accessToken);
}

const ACTIVITIES_PER_PAGE = 200;
// Strava ends the list with an empty page; this only stops a loop if it never does.
const MAX_ACTIVITY_PAGES = 100;

// `after` (epoch seconds) limits the pull to activities started after it.
async function fetchAllStravaActivitiesWithToken(accessToken: string, after?: number): Promise<StravaActivity[]> {
    let page = 1;
    const allActivities: StravaActivity[] = [];
    let hasMore = true;

    while (hasMore) {
        const afterParam = after !== undefined ? `&after=${after}` : '';
        const response = await stravaFetch(`https://www.strava.com/api/v3/athlete/activities?page=${page}&per_page=${ACTIVITIES_PER_PAGE}${afterParam}`, {
            headers: {
                'Authorization': `Bearer ${accessToken}`
            }
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error(`[Strava] Activities fetch failed. Status: ${response.status}, Body: ${errorText.substring(0, 500)}`);
            if (errorText.trimStart().startsWith('<')) {
                throw new UserFacingError('Strava is temporarily unavailable. Please try again in a few minutes.');
            }
            let errorMessage = `Strava API error: ${response.status} ${response.statusText}`;
            try {
                const errorJson = JSON.parse(errorText);
                if (errorJson.message) errorMessage += ` - ${errorJson.message}`;
                if (errorJson.errors) errorMessage += ` (${JSON.stringify(errorJson.errors)})`;
            } catch {
                errorMessage += ` - ${errorText.substring(0, 200)}`;
            }
            throw new Error(errorMessage);
        }

        const activities = await response.json() as (Omit<StravaActivity, 'id'> & RawStravaIdObj)[];
        if (activities.length === 0) {
            hasMore = false;
        } else {
            allActivities.push(...activities.filter(isKept).map(toStoredActivity));
            page++;
        }

        if (hasMore && page > MAX_ACTIVITY_PAGES) {
            console.warn(`[Strava] Stopped after ${MAX_ACTIVITY_PAGES} pages of activities; older ones are missing`);
            hasMore = false;
        }
    }

    return allActivities;
}

// Postgres-backed cache for the raw activity list (per athlete), so the derived
// caches (ridden-roads, stats) and the client IndexedDB cache don't each force
// their own live paginated Strava fetch. Independent of Strava's rate limit,
// which is shared application-wide across every user — see issue #61.
const ACTIVITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// `staleOk` serves an out-of-date cache when Strava can't be reached, for readers
// that would rather show old data than none (#165); the worker never sets it.
async function getCachedOrFetchActivities(creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }, { staleOk = false } = {}): Promise<StravaActivity[]> {
    // Resolving athleteId (cached) costs no live call on a warm cache, so a
    // Postgres cache hit below needs zero Strava API calls at all.
    const athleteId = await resolveAthleteId(creds);

    const cached = await prisma.stravaActivityCache.findUnique({ where: { athleteId } }).catch(() => null);
    const cachedActivities = normalizeCachedActivities(cached?.activities);
    if (cached && Date.now() - cached.syncedAt.getTime() < ACTIVITY_CACHE_TTL_MS) {
        console.log(`[Strava] Serving ${cachedActivities.length} activities from Postgres cache for athlete ${athleteId}`);
        return cachedActivities;
    }

    let synced: Awaited<ReturnType<typeof syncActivities>>;
    try {
        synced = await syncActivities(athleteId, await getStravaAccessToken(creds), cached ? cachedActivities : null);
    } catch (e) {
        if (!cached || !staleOk) throw e;
        console.warn(`[Strava] Sync failed, serving ${cachedActivities.length} cached activities for athlete ${athleteId}: ${e instanceof Error ? e.message : e}`);
        return cachedActivities;
    }
    const { activities, changed } = synced;
    if (changed) await enqueueAthleteSync(athleteId, 'recompute', { creds });
    return activities;
}

// Pulls activities into the Postgres cache. Without `full` only rides newer than
// the newest cached one are fetched -- a full history download is dozens of
// seconds and pages of rate limit -- so deleted/edited rides are only picked up
// by a full pull (the manual Sync button, or the worker's weekly catch-up).
export async function syncActivities(athleteId: string, accessToken: string, cachedActivities: StravaActivity[] | null, { full = false } = {}): Promise<{ activities: StravaActivity[]; changed: boolean }> {
    const newestStart = Math.max(...(cachedActivities ?? []).map(a => Date.parse(a.start_date) || 0));
    const after = !full && newestStart > 0 ? Math.floor(newestStart / 1000) : undefined;
    const fetched = await fetchAllStravaActivitiesWithToken(accessToken, after);
    const fetchedIds = new Set(fetched.map(a => a.id));
    const activities = after === undefined ? fetched : [...fetched, ...(cachedActivities ?? []).filter(a => !fetchedIds.has(a.id))];
    const changed = after === undefined ? !sameActivities(activities, cachedActivities ?? []) : fetched.length > 0;
    console.log(`[Strava] ${after === undefined ? 'Full' : 'Incremental'} activity sync for athlete ${athleteId}: ${fetched.length} fetched, ${activities.length} total`);
    incrementMetric(`usage.strava_sync.${after === undefined ? 'full' : 'incremental'}`);
    const now = new Date();
    const fullSynced = after === undefined ? { fullSyncedAt: now } : {};
    await prisma.stravaActivityCache.upsert({
        where: { athleteId },
        create: { athleteId, activities: activities as any, syncedAt: now, ...fullSynced },
        update: { activities: activities as any, syncedAt: now, ...fullSynced },
    }).catch(e => console.warn(`[Strava] Failed to persist activity cache for ${athleteId}: ${e.message}`));
    return { activities, changed };
}

// One activity, for a webhook event. null when it's gone or no longer visible
// to this app (deleted, or made private without activity:read_all).
export async function fetchStravaActivity(accessToken: string, activityId: string): Promise<{ activity: StravaActivity; fullPolyline?: string } | null> {
    const res = await stravaFetch(`https://www.strava.com/api/v3/activities/${activityId}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`Strava activity ${activityId} fetch failed: ${res.status}`);
    const d = await res.json() as Omit<StravaActivity, 'id'> & RawStravaIdObj & { map?: { summary_polyline?: string; polyline?: string } };
    if (!isKept(d)) return null; // left out of the list, as fetchAllStravaActivitiesWithToken does
    return {
        activity: {
            id: extractStravaId(d) || activityId,
            name: d.name,
            map: { summary_polyline: d.map?.summary_polyline || '' },
            start_date: d.start_date,
            ...(d.start_date_local ? { start_date_local: d.start_date_local } : {}),
            distance: d.distance,
            total_elevation_gain: d.total_elevation_gain,
            moving_time: d.moving_time,
            type: d.type,
            sport_type: d.sport_type,
            gear_id: d.gear_id,
            comment_count: d.comment_count,
            device_watts: d.device_watts,
            average_watts: d.average_watts,
            weighted_average_watts: d.weighted_average_watts,
            max_watts: d.max_watts,
            kilojoules: d.kilojoules,
            has_heartrate: d.has_heartrate,
            average_heartrate: d.average_heartrate,
            max_heartrate: d.max_heartrate,
            suffer_score: d.suffer_score,
        },
        fullPolyline: d.map?.polyline || undefined,
    };
}

// A bike's Strava frame_type (1 mountain, 2 cross, 3 road, 4 TT, 5 gravel),
// looked up once per process; a failed lookup is retried next time.
const GEAR_FRAME_TYPE_CACHE = new Map<string, number>();

export async function fetchGearFrameTypes(creds: { clientId?: string; clientSecret?: string; refreshToken?: string } | undefined, gearIds: string[]): Promise<Map<string, number>> {
    const unknown = Array.from(new Set(gearIds.filter(g => g && !GEAR_FRAME_TYPE_CACHE.has(g))));
    if (unknown.length > 0) {
        const accessToken = await getStravaAccessToken(creds);
        for (const gearId of unknown) {
            const res = await stravaFetch(`https://www.strava.com/api/v3/gear/${gearId}`, { headers: { Authorization: `Bearer ${accessToken}` } });
            if (!res.ok) {
                console.warn(`[Strava] Gear ${gearId} lookup failed: ${res.status}`);
                continue;
            }
            const gear = await res.json() as { frame_type?: number };
            if (gear.frame_type !== undefined) GEAR_FRAME_TYPE_CACHE.set(gearId, gear.frame_type);
        }
    }
    return new Map(gearIds.filter(g => GEAR_FRAME_TYPE_CACHE.has(g)).map(g => [g, GEAR_FRAME_TYPE_CACHE.get(g)!]));
}

// Cap per call so a rider with a large backlog of un-backfilled rides doesn't
// spend a whole sync's rate-limit budget on detail fetches -- the remainder
// simply gets picked up on the next sync (see fetchCyclingRiddenRoads).
const DETAIL_BACKFILL_BATCH_SIZE = 8;

async function backfillActivityDetails(
    athleteId: string,
    activities: { id: string }[],
    creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }
): Promise<void> {
    if (activities.length === 0) return;
    const ids = activities.map(a => a.id);
    const existing = await prisma.stravaActivityDetail.findMany({
        where: { activityId: { in: ids } },
        select: { activityId: true },
    }).catch(() => [] as { activityId: string }[]);
    const have = new Set(existing.map(e => e.activityId));
    const missing = activities.filter(a => !have.has(a.id)).slice(0, DETAIL_BACKFILL_BATCH_SIZE);
    if (missing.length === 0) return; // steady state: no Strava calls at all

    const accessToken = await getStravaAccessToken(creds);
    for (const activity of missing) {
        try {
            const res = await stravaFetch(`https://www.strava.com/api/v3/activities/${activity.id}`, {
                headers: { Authorization: `Bearer ${accessToken}` }
            });
            if (res.status === 429) break; // rate-limited -- stop, the rest pick up next sync
            // Gone or private: record the miss below rather than asking again every sync (#148).
            const permanentMiss = res.status === 404 || res.status === 403;
            if (!res.ok && !permanentMiss) continue; // transient -- retry next sync
            const detail = res.ok ? await res.json() as { map?: { polyline?: string } } : {};
            // An empty polyline marks "no full-res track" (manual entry, hidden map), same as
            // StravaActivityStream; readers fall back to the summary line. A later webhook
            // update for the activity overwrites it if a track appears.
            const fullPolyline = detail.map?.polyline ?? '';
            await prisma.stravaActivityDetail.upsert({
                where: { activityId: activity.id },
                create: { activityId: activity.id, athleteId, polyline: fullPolyline },
                update: { athleteId, polyline: fullPolyline },
            });
        } catch (e: any) {
            console.warn(`[Strava] Detail backfill failed for activity ${activity.id}: ${e.message}`);
        }
    }
}

// Only rides from the last couple of weeks get a full-resolution track: one
// Strava call per new ride keeps this cheap, while backfilling a whole history
// would eat the app-wide rate limit for days. Older rides keep their route line.
const STREAM_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const STREAM_BATCH_SIZE = 5;

async function fetchRecentActivityStreams(
    athleteId: string,
    activities: { id: string; start_date: string }[],
    creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }
): Promise<void> {
    const recent = activities.filter(a => Date.now() - Date.parse(a.start_date) < STREAM_WINDOW_MS);
    if (recent.length === 0) return;
    const existing = await prisma.stravaActivityStream.findMany({
        where: { activityId: { in: recent.map(a => a.id) } },
        select: { activityId: true },
    });
    const have = new Set(existing.map(e => e.activityId));
    const missing = recent.filter(a => !have.has(a.id)).slice(0, STREAM_BATCH_SIZE);
    if (missing.length === 0) return; // steady state: no Strava calls at all

    const accessToken = await getStravaAccessToken(creds);
    for (const activity of missing) {
        const res = await stravaFetch(`https://www.strava.com/api/v3/activities/${activity.id}/streams?keys=latlng&key_by_type=true`, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (res.status === 429) break; // rate-limited -- the rest pick up next sync
        if (!res.ok && res.status !== 404) continue;
        const streams = res.ok ? await res.json() as { latlng?: { data?: [number, number][] } } : {};
        // Stored unsimplified: even 1-3m Douglas-Peucker simplification brought back
        // the corner-cutting gaps on tight loops that the full track exists to fix.
        const track = streams.latlng?.data ?? [];
        // An empty row records "no GPS stream" (manual/indoor entry) so it isn't refetched every sync.
        const encoded = track.length >= 2 ? polyline.encode(track) : '';
        await prisma.stravaActivityStream.upsert({
            where: { activityId: activity.id },
            create: { activityId: activity.id, athleteId, polyline: encoded },
            update: { athleteId, polyline: encoded },
        });
        if (track.length >= 2) await invalidateRiddenTilesForTrack(athleteId, track);
    }
}

// A new full track changes what the tiles it crosses should match, so drop
// their cached results; the next view of those areas rematches them.
async function invalidateRiddenTilesForTrack(athleteId: string, track: [number, number][]) {
    const tiles = Array.from(new Set(track.map(([lat, lon]) => riddenTileKey(lat, lon))));
    await prisma.riddenRoadsTile.deleteMany({
        where: { athleteKey: { in: [riddenRoadsCacheKey(athleteId, 'cycling'), riddenRoadsCacheKey(athleteId, 'running')] }, tile: { in: tiles } },
    });
}

// Bypasses the cache TTL check so the UI's "Sync" button can force a fresh pull.
export async function forceSyncStravaActivities(creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }): Promise<void> {
    const accessToken = await getStravaAccessToken(creds);
    const athleteId = await getStravaAthleteId(accessToken);
    if (creds?.refreshToken) ATHLETE_ID_CACHE.set(creds.refreshToken, athleteId);
    const cached = await prisma.stravaActivityCache.findUnique({ where: { athleteId } }).catch(() => null);
    const { changed } = await syncActivities(athleteId, accessToken, cached ? normalizeCachedActivities(cached.activities) : null, { full: true });
    if (changed) await enqueueAthleteSync(athleteId, 'recompute', { creds });
}

// activityId -> comment_count when that activity was last scanned.
export type FtpScanState = Record<string, number>;

export interface FtpScanResult {
    readings: FtpReading[];
    scanned: FtpScanState;
}

// Scans the athlete's own comments on their activities for FTP mentions (#76).
// The activity list already carries comment_count, so only activities that
// actually have comments cost an extra API call. Activities named "FTP ..."
// (e.g. "FTP Test") also get their full description checked — that field only
// comes back from the per-activity detail endpoint, so it's reserved for
// name-matched activities to avoid one detail call per activity in the history.
// Incremental (#148): an activity whose comment_count hasn't changed since the
// previous scan keeps its previous readings without any API call, so a refresh
// costs one call per new or newly-commented activity instead of one per
// commented activity in the whole history.
export async function fetchFtpReadings(creds?: { clientId?: string; clientSecret?: string; refreshToken?: string }, previous?: FtpScanResult): Promise<FtpScanResult> {
    const activities = await getCachedOrFetchActivities(creds);
    const previousScanned = previous?.scanned ?? {};
    const previousReadings = previous?.readings ?? [];

    const readings: FtpReading[] = [];
    const scanned: FtpScanState = {};
    let authHeaders: { Authorization: string } | undefined;
    const headers = async () => authHeaders ??= { Authorization: `Bearer ${await getStravaAccessToken(creds)}` };

    for (const activity of activities) {
        const key = activity.id;
        const commentCount = activity.comment_count ?? 0;
        scanned[key] = commentCount;
        if (previousScanned[key] === commentCount) {
            readings.push(...previousReadings.filter(r => String(r.activityId) === key).map(r => ({ ...r, activityId: key })));
            continue;
        }

        const nameSignalsFtp = /ftp/i.test(activity.name);

        if (nameSignalsFtp) {
            const detailRes = await stravaFetch(`https://www.strava.com/api/v3/activities/${activity.id}`, { headers: await headers() });
            if (detailRes.ok) {
                const detail = await detailRes.json() as { description?: string };
                if (detail.description) {
                    const value = parseFtpFromNamedActivityComment(detail.description);
                    if (value !== null) readings.push({ value, date: activity.start_date, activityId: activity.id });
                }
            }
        }

        if (commentCount === 0) continue;
        const res = await stravaFetch(`https://www.strava.com/api/v3/activities/${activity.id}/comments`, { headers: await headers() });
        if (!res.ok) {
            delete scanned[key]; // retry on the next refresh
            continue;
        }
        const comments = await res.json() as { text: string }[];
        for (const comment of comments) {
            const value = nameSignalsFtp
                ? parseFtpFromNamedActivityComment(comment.text)
                : parseFtpFromComment(comment.text);
            if (value !== null) readings.push({ value, date: activity.start_date, activityId: activity.id });
        }
    }
    return { readings: readings.sort((a, b) => a.date.localeCompare(b.date)), scanned };
}
