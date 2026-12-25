import { createHash, randomBytes } from 'crypto';
import { prisma } from './prisma';

// Strava sign-in for the Android app runs in a Chrome Custom Tab (OAuth pages
// refuse embedded WebViews), so the session it creates lives in Chrome's cookie
// jar, not the app's. These helpers hand it across: the app sends a challenge,
// the signed-in tab gets a short-lived one-time code delivered only to the app's
// package, and the app redeems code + verifier for its own session cookie.

export const ANDROID_PACKAGE = 'com.streetsweep.app';
export const ANDROID_SCHEME = 'streetsweep';

// MainActivity appends this to the WebView's User-Agent; renaming it breaks sign-in for installed apps.
const APP_USER_AGENT_RE = /(^|\s)StreetSweepAndroid\/\d/;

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

export function isAndroidAppRequest(request: Request): boolean {
    return APP_USER_AGENT_RE.test(request.headers.get('user-agent') ?? '');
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

export function appCallbackIntentUrl(code: string): string {
    // The package pin stops any other app that registers the same scheme from receiving the code.
    return `intent://auth/callback?code=${encodeURIComponent(code)}#Intent;scheme=${ANDROID_SCHEME};package=${ANDROID_PACKAGE};end`;
}

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function handoffPage(intentUrl: string): string {
    const href = escapeHtml(intentUrl);
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>StreetSweep</title>
<style>body{font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box;text-align:center;background:#fff;color:#111}
a{margin-top:16px;padding:14px 22px;border-radius:12px;background:#FC4C02;color:#fff;font-weight:600;text-decoration:none}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}</style></head>
<body><p>Signed in. Returning to the StreetSweep app&hellip;</p><a id="open" href="${href}">Open StreetSweep</a>
<script>setTimeout(function(){location.replace(document.getElementById('open').href)},300)</script></body></html>`;
}
