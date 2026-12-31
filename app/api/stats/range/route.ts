import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse } from '@/lib/apiErrors';
import { parseBody } from '@/lib/validation';
import { activityLocalDate, fetchActivitiesForRange, fetchGearFrameTypes } from '@/lib/strava';
import { isMountainBikeRide } from '@/lib/stats';
import { resolveRequestStravaCredentials } from '@/lib/serverStravaCredentials';
import type { ActivityMode } from '@/lib/riddenRoadsRefresh';
import type { TimelineActivity } from '@/lib/statsTimeline';
import { runKind } from '@/lib/running';

const METERS_PER_MILE = 1609.344;
const METERS_TO_FEET = 3.28084;
const SECONDS_PER_HOUR = 3600;

const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

const StatsRangeBody = z.object({
    activityMode: z.string().optional(),
    startDate: DateOnly,
    endDate: DateOnly,
}).refine(d => d.startDate <= d.endDate, { message: 'startDate must be <= endDate' });

async function handlePOST(request: Request) {
    try {
        const stravaCredentials = await resolveRequestStravaCredentials();
        if (!stravaCredentials) return NextResponse.json({ error: 'Sign in with Strava first' }, { status: 401 });
        const parsed = await parseBody(request, StatsRangeBody);
        if ('error' in parsed) return parsed.error;
        const { startDate, endDate, activityMode } = parsed.data;
        const mode: ActivityMode = activityMode === 'running' ? 'running' : 'cycling';

        const rows = await fetchActivitiesForRange(stravaCredentials, mode, startDate, endDate);
        const gearFrameTypes = mode === 'cycling'
            ? await fetchGearFrameTypes(stravaCredentials, rows.map(r => r.activity.gear_id ?? '')).catch(e => {
                console.warn(`Stats range: gear lookup failed: ${e.message}`);
                return new Map<string, number>();
            })
            : new Map<string, number>();

        const activities: TimelineActivity[] = rows
            .map(({ activity: a, isVirtual }) => ({
                id: String(a.id),
                name: a.name,
                date: activityLocalDate(a),
                miles: (a.distance || 0) / METERS_PER_MILE,
                elevationFeet: (a.total_elevation_gain || 0) * METERS_TO_FEET,
                hours: (a.moving_time || 0) / SECONDS_PER_HOUR,
                mountainBike: !isVirtual && isMountainBikeRide(a.sport_type || a.type, a.gear_id ?? '', gearFrameTypes),
                isVirtual,
                ...(mode === 'running' ? { kind: runKind(a.sport_type || a.type) } : {}),
                deviceWatts: a.device_watts,
                avgWatts: a.average_watts,
                weightedWatts: a.weighted_average_watts,
                kilojoules: a.kilojoules,
                avgHr: a.has_heartrate === false ? undefined : a.average_heartrate,
                maxHr: a.has_heartrate === false ? undefined : a.max_heartrate,
            }))
            .sort((a, b) => b.date.localeCompare(a.date));

        return NextResponse.json({ startDate, endDate, activities });
    } catch (error: unknown) {
        return errorResponse(error, 'Stats range route error:', "Couldn't load that timeframe. Try again in a moment.");
    }
}

export const POST = withApiMetrics('POST', '/api/stats/range', withRateLimit('statsRange', handlePOST));
