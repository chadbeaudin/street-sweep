import { NextResponse } from 'next/server';
import { configuredBaseUrl } from '@/lib/baseUrl';
import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { isAndroidAppRequest, redeemHandoffCode, sessionCookieName } from '@/lib/mobileAuth';

async function handleGET(request: Request) {
    const params = new URL(request.url).searchParams;
    const baseUrl = configuredBaseUrl();
    // A link opened in an ordinary browser must never sign it in to whichever account minted the code.
    if (!isAndroidAppRequest(request)) {
        return NextResponse.redirect(`${baseUrl}/?mobileAuthError=1`);
    }
    const session = await redeemHandoffCode(params.get('code') ?? '', params.get('verifier') ?? '');
    if (!session) {
        return NextResponse.redirect(`${baseUrl}/?mobileAuthError=1`);
    }
    const response = NextResponse.redirect(`${baseUrl}/`);
    response.headers.set('Cache-Control', 'no-store');
    response.cookies.set(sessionCookieName(baseUrl), session.sessionToken, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: baseUrl.startsWith('https://'),
        expires: session.expires,
    });
    return response;
}

export const GET = withApiMetrics('GET', '/api/auth/mobile/exchange', withRateLimit('mobileAuth', handleGET));
