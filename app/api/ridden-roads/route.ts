import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse } from '@/lib/apiErrors';
import { resolveAthleteId } from '@/lib/strava';
import { BBox as BBoxSchema, parseBody } from '@/lib/validation';
import {
    riddenRoadsCacheKey,
    refreshRiddenRoadsInBackground,
    getCachedRiddenTiles,
    cappedTilesForBbox,
    MAX_TILES,
    ActivityMode,
} from '@/lib/riddenRoadsRefresh';
import { resolveRequestStravaCredentials } from '@/lib/serverStravaCredentials';
import { ROAD_ENCODING, encodeRoads } from '@/lib/roadEncoding';

const FRESH_TTL_MS = 24 * 60 * 60 * 1000;

const RiddenRoadsBody = z.object({
    activityMode: z.string().optional(),
    bbox: BBoxSchema.optional(),
    encoding: z.string().max(32).optional(),
});

async function handlePOST(request: Request) {
    try {
        const parsed = await parseBody(request, RiddenRoadsBody);
        if ('error' in parsed) return parsed.error;
        const { activityMode, bbox, encoding } = parsed.data;
        const stravaCredentials = await resolveRequestStravaCredentials();
        if (!stravaCredentials) return NextResponse.json({ error: 'Sign in with Strava first' }, { status: 401 });
        if (!bbox) {
            return NextResponse.json({ error: 'bbox required -- only the requested viewport is matched against OSM roads' }, { status: 400 });
        }
        const mode: ActivityMode = activityMode === 'running' ? 'running' : 'cycling';
        const athleteId = await resolveAthleteId(stravaCredentials);
        const key = riddenRoadsCacheKey(athleteId, mode);

        const { tiles, truncated } = cappedTilesForBbox(bbox, MAX_TILES);
        const { tiles: tileRoads, refreshedAt, missing } = await getCachedRiddenTiles(key, tiles, FRESH_TTL_MS);

        if (missing.length > 0) refreshRiddenRoadsInBackground(athleteId, stravaCredentials, mode, missing);

        if (encoding === ROAD_ENCODING) {
            const encodedTiles: Record<string, string[]> = {};
            for (const [tile, roads] of Object.entries(tileRoads)) {
                encodedTiles[tile] = encodeRoads(roads);
            }
            return NextResponse.json({
                tiles: encodedTiles,
                encoding: ROAD_ENCODING,
                refreshedAt,
                refreshing: missing.length > 0,
                truncated,
                computing: Object.keys(tileRoads).length === 0 && missing.length > 0,
            });
        }

        return NextResponse.json({
            tiles: tileRoads,
            refreshedAt,
            refreshing: missing.length > 0,
            truncated,
            computing: Object.keys(tileRoads).length === 0 && missing.length > 0,
        });
    } catch (e: any) {
        return errorResponse(e, 'RiddenRoads route error:', "Couldn't load the roads you've ridden. Try again in a moment.");
    }
}

export const POST = withApiMetrics('POST', '/api/ridden-roads', withRateLimit('riddenRoads', handlePOST));
