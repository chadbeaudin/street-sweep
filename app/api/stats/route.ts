import { withApiMetrics, incrementMetric } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse } from '@/lib/apiErrors';
import { parseBody } from '@/lib/validation';
import { resolveAthleteId } from '@/lib/strava';
import { prisma } from '@/lib/prisma';
import { resolveRequestStravaCredentials } from '@/lib/serverStravaCredentials';
import { enqueueAthleteSync, hasPendingSync } from '@/lib/athleteSyncQueue';
import { STATS_VERSION, StatsPayload, statsCacheKey, withDbRetry } from '@/lib/statsCompute';
import { STATS_REFRESH_COOLDOWN_MS } from '@/lib/stats';
import type { ActivityMode, Creds } from '@/lib/riddenRoadsRefresh';

// Stats are recomputed by the worker whenever the athlete's activity list
// changes (#118). This covers what changes without a new ride: "last 7 days",
// streaks and year to date, which go stale by themselves as days pass.
const SAFETY_TTL_MS = 24 * 60 * 60 * 1000;

interface StatsResponse extends Partial<StatsPayload> {
    refreshedAt: string | null;
    stale: boolean;
    refreshing: boolean;
    computing: boolean;
}

const StatsBody = z.object({
    activityMode: z.string().optional(),
    refresh: z.boolean().optional(),
    opened: z.boolean().optional(),
});

// A fast read of the worker-computed row: never computes in this process.
async function handlePOST(request: Request) {
    try {
        const parsed = await parseBody(request, StatsBody);
        if ('error' in parsed) return parsed.error;
        const body = parsed.data;
        if (body.opened) incrementMetric('usage.stats_open');
        const stravaCredentials = await resolveRequestStravaCredentials();
        if (!stravaCredentials) return NextResponse.json({ error: 'Sign in with Strava first' }, { status: 401 });
        const mode: ActivityMode = body.activityMode === 'running' ? 'running' : 'cycling';

        const athleteId = await resolveAthleteId(stravaCredentials);
        const cached = await withDbRetry(() => prisma.statsCache.findUnique({ where: { athleteId: statsCacheKey(athleteId, mode) } }), 'read cache');

        const outdated = !!cached && ((cached.stats as unknown as StatsPayload)?.version ?? 1) < STATS_VERSION;
        const expired = !!cached && Date.now() - cached.refreshedAt.getTime() > SAFETY_TTL_MS;
        let refreshing = await hasPendingSync(athleteId);
        const coolingDown = !!cached && Date.now() - cached.refreshedAt.getTime() < STATS_REFRESH_COOLDOWN_MS;
        if (body.refresh && !refreshing && !coolingDown) {
            // Clearing fullSyncedAt makes the worker's resync a full pull, which also catches edits and deletions.
            await prisma.stravaActivityCache.updateMany({ where: { athleteId }, data: { fullSyncedAt: null } });
            await enqueueAthleteSync(athleteId, 'resync', { creds: stravaCredentials });
            await enqueueAthleteSync(athleteId, 'recompute', { mode, creds: stravaCredentials });
            refreshing = true;
        }
        if (!refreshing && (!cached || outdated || expired)) {
            await enqueueAthleteSync(athleteId, 'recompute', { mode, creds: stravaCredentials });
            refreshing = true;
        }

        const response: StatsResponse = cached
            ? { ...(cached.stats as unknown as StatsPayload), refreshedAt: cached.refreshedAt.toISOString(), stale: outdated || expired, refreshing, computing: false }
            : { refreshedAt: null, stale: false, refreshing, computing: true };
        return NextResponse.json(response);
    } catch (error: any) {
        return errorResponse(error, 'Stats route error:', "Couldn't load your stats. Try again in a moment.");
    }
}

export const POST = withApiMetrics('POST', '/api/stats', withRateLimit('stats', handlePOST));
