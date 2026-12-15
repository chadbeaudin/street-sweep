jest.mock('@/lib/auth', () => ({ authOptions: {} }));
const mockGetServerSession = jest.fn();
jest.mock('next-auth', () => ({ getServerSession: (...args: unknown[]) => mockGetServerSession(...args) }));
jest.mock('@/lib/prisma', () => ({ prisma: { verificationToken: { create: jest.fn().mockResolvedValue({}) } } }));

import { GET } from './route';
import { resetRateLimits } from '@/lib/rateLimit';

const CHALLENGE = 'a'.repeat(43);
const get = (challenge: string) => GET(new Request(`https://app.test/api/auth/mobile/complete?challenge=${challenge}`));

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
});
