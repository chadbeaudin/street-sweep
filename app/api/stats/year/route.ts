import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse } from '@/lib/apiErrors';
import { parseBody } from '@/lib/validation';
import { fetchActivitiesForYear, fetchGearFrameTypes } from '@/lib/strava';
import { computeYearDetail } from '@/lib/stats';
import { resolveRequestStravaCredentials } from '@/lib/serverStravaCredentials';
import type { ActivityMode, Creds } from '@/lib/riddenRoadsRefresh';

const StatsYearBody = z.object({
    activityMode: z.string().optional(),
    year: z.number().int().min(1970).max(2100),
});

async function handlePOST(request: Request) {
    try {
        const stravaCredentials = await resolveRequestStravaCredentials();
        if (!stravaCredentials) return NextResponse.json({ error: 'Sign in with Strava first' }, { status: 401 });
        const parsed = await parseBody(request, StatsYearBody);
        if ('error' in parsed) return parsed.error;
        const { year, activityMode } = parsed.data;
        const mode: ActivityMode = activityMode === 'running' ? 'running' : 'cycling';

        const activities = await fetchActivitiesForYear(stravaCredentials, mode, year);
        // Without frame types, rides fall back to their activity type rather than failing the page (#165).
        const gearFrameTypes = mode === 'cycling'
            ? await fetchGearFrameTypes(stravaCredentials, activities.map(a => a.gear_id ?? '')).catch(e => {
                console.warn(`Stats year: gear lookup failed: ${e.message}`);
                return new Map<string, number>();
            })
            : new Map<string, number>();
        return NextResponse.json(computeYearDetail(year, activities, gearFrameTypes, mode));
    } catch (error: any) {
        return errorResponse(error, 'Stats year route error:', "Couldn't load that year. Try again in a moment.");
    }
}

export const POST = withApiMetrics('POST', '/api/stats/year', withRateLimit('statsYear', handlePOST));
