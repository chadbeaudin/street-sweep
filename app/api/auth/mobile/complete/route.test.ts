jest.mock('@/lib/auth', () => ({ authOptions: {} }));
const mockGetServerSession = jest.fn();
jest.mock('next-auth', () => ({ getServerSession: (...args: unknown[]) => mockGetServerSession(...args) }));
jest.mock('@/lib/prisma', () => ({ prisma: { verificationToken: { create: jest.fn().mockResolvedValue({}) } } }));

import { GET } from './route';
import { resetRateLimits } from '@/lib/rateLimit';

const CHALLENGE = 'a'.repeat(43);
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const get = (query: string, userAgent = ANDROID_UA) => GET(new Request(
    `https://app.test/api/auth/mobile/complete?challenge=${query}`,
    { headers: { 'User-Agent': userAgent } },
));

const ORIGINAL_ENV = process.env;
beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, NEXTAUTH_URL: 'https://app.test' };
    resetRateLimits();
    mockGetServerSession.mockReset();
});
afterEach(() => { process.env = ORIGINAL_ENV; });

describe('GET /api/auth/mobile/complete', () => {
    it('rejects an invalid challenge', async () => {
        const res = await get('nope');
        expect(res.status).toBe(400);
    });

    it('sends a signed-out browser back to the mobile sign-in page', async () => {
        mockGetServerSession.mockResolvedValue(null);
        const res = await get(CHALLENGE);
        expect(res.status).toBe(307);
        expect(res.headers.get('location')).toBe(`https://app.test/mobile-auth?challenge=${CHALLENGE}`);
    });

    it('returns an uncached page that hands a one-time code to the app package', async () => {
        mockGetServerSession.mockResolvedValue({ user: { id: 'user-1' } });
        const res = await get(CHALLENGE);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const html = await res.text();
        expect(html).toMatch(/intent:\/\/auth\/callback\?code=[A-Za-z0-9_-]{43}#Intent;scheme=streetsweep;package=com\.streetsweep\.app;end/);
    });

    it('keeps the platform when a signed-out iPhone goes back to sign in (#375)', async () => {
        mockGetServerSession.mockResolvedValue(null);
        const res = await get(`${CHALLENGE}&platform=ios`, IPHONE_UA);
        expect(res.headers.get('location')).toBe(`https://app.test/mobile-auth?challenge=${CHALLENGE}&platform=ios`);
    });

    it('hands the iOS app its own callback link (#375)', async () => {
        mockGetServerSession.mockResolvedValue({ user: { id: 'user-1' } });
        const html = await (await get(`${CHALLENGE}&platform=ios`, IPHONE_UA)).text();
        expect(html).toMatch(/href="streetsweep:\/\/auth\/callback\?code=[A-Za-z0-9_-]{43}"/);
        expect(html).not.toContain('intent://');
    });

    it('never gives an Android browser an unpinned link, even when it asks for iOS (#375)', async () => {
        mockGetServerSession.mockResolvedValue({ user: { id: 'user-1' } });
        const html = await (await get(`${CHALLENGE}&platform=ios`, ANDROID_UA)).text();
        expect(html).toContain('package=com.streetsweep.app');
        expect(html).not.toContain('streetsweep://');
    });
});
