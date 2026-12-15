const mockRedeem = jest.fn();
jest.mock('@/lib/mobileAuth', () => ({
    ...jest.requireActual('@/lib/mobileAuth'),
    redeemHandoffCode: (...args: unknown[]) => mockRedeem(...args),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { GET } from './route';
import { resetRateLimits } from '@/lib/rateLimit';

const get = (query: string) => GET(new Request(`https://app.test/api/auth/mobile/exchange?${query}`));

const ORIGINAL_ENV = process.env;
beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, NEXTAUTH_URL: 'https://app.test' };
    resetRateLimits();
    mockRedeem.mockReset();
});
afterEach(() => { process.env = ORIGINAL_ENV; });

describe('GET /api/auth/mobile/exchange', () => {
    it('sets the NextAuth session cookie and redirects home on a valid code', async () => {
        const expires = new Date(Date.now() + 86_400_000);
        mockRedeem.mockResolvedValue({ sessionToken: 'tok', expires });
        const res = await get('code=c&verifier=v');
        expect(mockRedeem).toHaveBeenCalledWith('c', 'v');
        expect(res.headers.get('location')).toBe('https://app.test/');
        const cookie = res.headers.get('set-cookie') ?? '';
        expect(cookie).toContain('__Secure-next-auth.session-token=tok');
        expect(cookie).toMatch(/HttpOnly/i);
        expect(cookie).toMatch(/Secure/);
        expect(cookie).toMatch(/SameSite=lax/i);
    });

    it('redirects with an error flag and no cookie when the code is rejected', async () => {
        mockRedeem.mockResolvedValue(null);
        const res = await get('code=c');
        expect(mockRedeem).toHaveBeenCalledWith('c', '');
        expect(res.headers.get('location')).toBe('https://app.test/?mobileAuthError=1');
        expect(res.headers.get('set-cookie')).toBeNull();
    });
});
