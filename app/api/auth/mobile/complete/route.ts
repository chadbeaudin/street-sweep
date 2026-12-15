import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { configuredBaseUrl } from '@/lib/baseUrl';
import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { appCallbackIntentUrl, createHandoffCode, handoffPage, isValidChallenge } from '@/lib/mobileAuth';

async function handleGET(request: Request) {
    const challenge = new URL(request.url).searchParams.get('challenge');
    if (!isValidChallenge(challenge)) {
        return NextResponse.json({ error: 'Invalid challenge' }, { status: 400 });
    }
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) {
        return NextResponse.redirect(`${configuredBaseUrl()}/mobile-auth?challenge=${challenge}`);
    }
    const code = await createHandoffCode(userId, challenge);
    return new NextResponse(handoffPage(appCallbackIntentUrl(code)), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

export const GET = withApiMetrics('GET', '/api/auth/mobile/complete', withRateLimit('mobileAuth', handleGET));
