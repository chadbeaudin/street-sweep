const mockRedeem = jest.fn();
jest.mock('@/lib/mobileAuth', () => ({
    ...jest.requireActual('@/lib/mobileAuth'),
    redeemHandoffCode: (...args: unknown[]) => mockRedeem(...args),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { readFileSync } from 'fs';
import { join } from 'path';
import * as route from './route';
import { resetRateLimits } from '@/lib/rateLimit';

const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const APP_UA = `${BROWSER_UA} StreetSweepAndroid/1.0`;

const post = (form: string, userAgent: string | null = APP_UA) => route.POST(new Request(
    'https://app.test/api/auth/mobile/exchange',
    {
        method: 'POST',
        body: form,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(userAgent ? { 'User-Agent': userAgent } : {}) },
    },
));

const ORIGINAL_ENV = process.env;
beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, NEXTAUTH_URL: 'https://app.test' };
    resetRateLimits();
    mockRedeem.mockReset();
});
afterEach(() => { process.env = ORIGINAL_ENV; });

describe('POST /api/auth/mobile/exchange (#358)', () => {
    it('sets the NextAuth session cookie and redirects home on a valid code', async () => {
        const expires = new Date(Date.now() + 86_400_000);
        mockRedeem.mockResolvedValue({ sessionToken: 'tok', expires });
        const res = await post('code=c&verifier=v');
        expect(mockRedeem).toHaveBeenCalledWith('c', 'v');
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toBe('https://app.test/');
        const cookie = res.headers.get('set-cookie') ?? '';
        expect(cookie).toContain('__Secure-next-auth.session-token=tok');
        expect(cookie).toMatch(/HttpOnly/i);
        expect(cookie).toMatch(/Secure/);
        expect(cookie).toMatch(/SameSite=lax/i);
    });

    it('redirects with an error flag and no cookie when the code is rejected', async () => {
        mockRedeem.mockResolvedValue(null);
        const res = await post('code=c');
        expect(mockRedeem).toHaveBeenCalledWith('c', '');
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toBe('https://app.test/?mobileAuthError=1');
        expect(res.headers.get('set-cookie')).toBeNull();
    });

    it.each([
        ['an ordinary browser', BROWSER_UA],
        ['no User-Agent', null],
        ['a lookalike User-Agent', `${BROWSER_UA} NotStreetSweepAndroid/1.0`],
    ])('refuses %s without a cookie or using up the code', async (_, userAgent) => {
        mockRedeem.mockResolvedValue({ sessionToken: 'tok', expires: new Date(Date.now() + 86_400_000) });
        const res = await post('code=c&verifier=v', userAgent);
        expect(mockRedeem).not.toHaveBeenCalled();
        expect(res.headers.get('location')).toBe('https://app.test/?mobileAuthError=1');
        expect(res.headers.get('set-cookie')).toBeNull();
    });

    it('no longer takes the code and verifier in a URL', () => {
        expect('GET' in route).toBe(false);
    });

    it('treats a body that is not a form as a rejected code', async () => {
        mockRedeem.mockResolvedValue(null);
        const res = await route.POST(new Request('https://app.test/api/auth/mobile/exchange', { method: 'POST', body: '{', headers: { 'Content-Type': 'application/json', 'User-Agent': APP_UA } }));
        expect(mockRedeem).toHaveBeenCalledWith('', '');
        expect(res.headers.get('location')).toBe('https://app.test/?mobileAuthError=1');
    });

    it('recognizes the User-Agent marker the Android app sends', () => {
        const activity = readFileSync(join(process.cwd(), 'android/app/src/main/java/com/streetsweep/app/MainActivity.kt'), 'utf8');
        expect(activity).toContain('userAgentString = "$userAgentString StreetSweepAndroid/${BuildConfig.VERSION_NAME}"');
    });

    it('accepts the User-Agent marker the iOS app sends (#375)', async () => {
        const shell = readFileSync(join(process.cwd(), 'ios/StreetSweep/ShellViewController.swift'), 'utf8');
        expect(shell).toContain('applicationNameForUserAgent = "StreetSweepIOS/\\(');
        mockRedeem.mockResolvedValue({ sessionToken: 'tok', expires: new Date(Date.now() + 86_400_000) });
        const res = await post('code=c&verifier=v', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 StreetSweepIOS/0.9.30');
        expect(res.headers.get('set-cookie')).toContain('next-auth.session-token=tok');
    });
});
