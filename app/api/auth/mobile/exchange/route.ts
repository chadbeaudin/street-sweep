import { NextResponse } from 'next/server';
import { configuredBaseUrl } from '@/lib/baseUrl';
import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { isAndroidAppRequest, redeemHandoffCode, sessionCookieName } from '@/lib/mobileAuth';

// 303 so the WebView follows with a GET rather than posting the form again.
const redirectTo = (url: string) => NextResponse.redirect(url, 303);

// A POST form, so the code and verifier never sit in a URL that logs or history keep (#358).
async function handlePOST(request: Request) {
    const baseUrl = configuredBaseUrl();
    // A form posted from an ordinary browser must never sign it in to whichever account minted the code.
    if (!isAndroidAppRequest(request)) {
        return redirectTo(`${baseUrl}/?mobileAuthError=1`);
    }
    const form = await request.formData().catch(() => null);
    const field = (name: string) => (typeof form?.get(name) === 'string' ? form.get(name) as string : '');
    const session = await redeemHandoffCode(field('code'), field('verifier'));
    if (!session) {
        return redirectTo(`${baseUrl}/?mobileAuthError=1`);
    }
    const response = redirectTo(`${baseUrl}/`);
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

export const POST = withApiMetrics('POST', '/api/auth/mobile/exchange', withRateLimit('mobileAuth', handlePOST));
