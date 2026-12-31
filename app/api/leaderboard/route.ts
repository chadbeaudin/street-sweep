import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { errorResponse } from '@/lib/apiErrors';
import { getLeaderboard } from '@/lib/leaderboard';

async function handleGET(request: Request) {
    const session = await getServerSession(authOptions);
    const userId = (session?.user as { id?: string } | undefined)?.id;
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const mode = new URL(request.url).searchParams.get('activityMode') === 'running' ? 'running' : 'cycling';
    try {
        return NextResponse.json({ rows: await getLeaderboard(userId, mode) });
    } catch (error) {
        return errorResponse(error, 'Leaderboard route error:', "Couldn't load the leaderboard. Try again in a moment.");
    }
}

export const GET = withApiMetrics('GET', '/api/leaderboard', withRateLimit('leaderboard', handleGET));
