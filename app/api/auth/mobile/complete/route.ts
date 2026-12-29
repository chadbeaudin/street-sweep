import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { configuredBaseUrl } from '@/lib/baseUrl';
import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { appCallbackUrl, createHandoffCode, handoffPage, handoffPlatform, handoffQuery, isValidChallenge } from '@/lib/mobileAuth';

async function handleGET(request: Request) {
    const params = new URL(request.url).searchParams;
    const challenge = params.get('challenge');
    if (!isValidChallenge(challenge)) {
        return NextResponse.json({ error: 'Invalid challenge' }, { status: 400 });
    }
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) {
        return NextResponse.redirect(`${configuredBaseUrl()}/mobile-auth?${handoffQuery(challenge, params.get('platform'))}`);
    }
    const code = await createHandoffCode(userId, challenge);
    const platform = handoffPlatform(params.get('platform'), request.headers.get('user-agent'));
    return new NextResponse(handoffPage(appCallbackUrl(code, platform)), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

export const GET = withApiMetrics('GET', '/api/auth/mobile/complete', withRateLimit('mobileAuth', handleGET));
