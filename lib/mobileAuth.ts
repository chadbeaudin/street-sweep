import { createHash, randomBytes } from 'crypto';
import { prisma } from './prisma';

// Strava sign-in for the mobile apps runs in the system browser (OAuth pages
// refuse embedded WebViews), so the session it creates lives in the browser's
// cookie jar, not the app's. These helpers hand it across: the app sends a
// challenge, the signed-in tab gets a short-lived one-time code delivered to the
// app, and the app redeems code + verifier for its own session cookie.

export const ANDROID_PACKAGE = 'com.streetsweep.app';
export const APP_SCHEME = 'streetsweep';

export type MobilePlatform = 'android' | 'ios';

// The apps append this to the WebView's User-Agent; renaming it breaks sign-in for installed apps.
const APP_USER_AGENT_RE = /(^|\s)StreetSweep(Android|IOS)\/\d/;
// iPads report themselves as a Macintosh.
const APPLE_USER_AGENT_RE = /\((iPhone|iPad|iPod|Macintosh)/;

const HANDOFF_PREFIX = 'mobile-handoff:';
const HANDOFF_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9_-]{43,128}$/;

export function isValidChallenge(challenge: unknown): challenge is string {
    return typeof challenge === 'string' && CHALLENGE_RE.test(challenge);
}

export function challengeForVerifier(verifier: string): string {
    return createHash('sha256').update(verifier).digest('base64url');
}

export function isAppRequest(request: Request): boolean {
    return APP_USER_AGENT_RE.test(request.headers.get('user-agent') ?? '');
}

export function handoffQuery(challenge: string, platform: unknown): string {
    return `challenge=${challenge}${platform === 'ios' ? '&platform=ios' : ''}`;
}

// The iOS callback can't name the app it is for, so only Apple browsers get one. On
// Android any app could register the scheme and ask for it to dodge the package pin.
export function handoffPlatform(requested: unknown, userAgent: string | null): MobilePlatform {
    return requested === 'ios' && APPLE_USER_AGENT_RE.test(userAgent ?? '') ? 'ios' : 'android';
}

function hashCode(code: string): string {
    return createHash('sha256').update(code).digest('hex');
}

export async function createHandoffCode(userId: string, challenge: string, now = Date.now()): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    await prisma.verificationToken.create({
        data: {
            identifier: `${HANDOFF_PREFIX}${userId}:${challenge}`,
            token: hashCode(code),
            expires: new Date(now + HANDOFF_TTL_MS),
        },
    });
    return code;
}

export interface MobileSession {
    sessionToken: string;
    expires: Date;
}

export async function redeemHandoffCode(code: string, verifier: string, now = Date.now()): Promise<MobileSession | null> {
    if (!code || !VERIFIER_RE.test(verifier)) return null;
    // Deleting first makes the code single-use even if the checks below fail.
    const row = await prisma.verificationToken.delete({ where: { token: hashCode(code) } }).catch(() => null);
    if (!row || row.expires.getTime() <= now || !row.identifier.startsWith(HANDOFF_PREFIX)) return null;

    const rest = row.identifier.slice(HANDOFF_PREFIX.length);
    const sep = rest.lastIndexOf(':');
    const userId = rest.slice(0, sep);
    const challenge = rest.slice(sep + 1);
    if (!userId || challengeForVerifier(verifier) !== challenge) return null;

    const session = {
        sessionToken: randomBytes(32).toString('hex'),
        expires: new Date(now + SESSION_TTL_MS),
    };
    await prisma.session.create({ data: { ...session, userId } });
    return session;
}

// Mirrors NextAuth v4's own choice: secure-prefixed cookies when the site is https.
export function sessionCookieName(baseUrl: string): string {
    return baseUrl.startsWith('https://') ? '__Secure-next-auth.session-token' : 'next-auth.session-token';
}

export function appCallbackUrl(code: string, platform: MobilePlatform): string {
    const callback = `auth/callback?code=${encodeURIComponent(code)}`;
    // iOS returns this only to the app that opened the sign-in sheet.
    if (platform === 'ios') return `${APP_SCHEME}://${callback}`;
    // The package pin stops any other app that registers the same scheme from receiving the code.
    return `intent://${callback}#Intent;scheme=${APP_SCHEME};package=${ANDROID_PACKAGE};end`;
}

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function handoffPage(callbackUrl: string): string {
    const href = escapeHtml(callbackUrl);
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>StreetSweep</title>
<style>body{font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box;text-align:center;background:#fff;color:#111}
a{margin-top:16px;padding:14px 22px;border-radius:12px;background:#FC4C02;color:#fff;font-weight:600;text-decoration:none}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}</style></head>
<body><p>Signed in. Returning to the StreetSweep app&hellip;</p><a id="open" href="${href}">Open StreetSweep</a>
<script>setTimeout(function(){location.replace(document.getElementById('open').href)},300)</script></body></html>`;
}
