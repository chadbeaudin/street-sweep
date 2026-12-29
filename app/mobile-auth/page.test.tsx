const mockRedirect = jest.fn();
const mockGetServerSession = jest.fn();
jest.mock('next/navigation', () => ({ redirect: (url: string) => mockRedirect(url) }));
jest.mock('next-auth', () => ({ getServerSession: (...args: unknown[]) => mockGetServerSession(...args) }));
jest.mock('@/lib/auth', () => ({ authOptions: {} }));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import type { ReactElement } from 'react';
import MobileAuthPage from './page';
import StravaSignInRedirect from './StravaSignInRedirect';

const CHALLENGE = 'a'.repeat(43);
const COMPLETE_URL = `/api/auth/mobile/complete?challenge=${CHALLENGE}`;
const render = (challenge?: string | string[], platform?: string) => MobileAuthPage({ searchParams: Promise.resolve({ challenge, platform }) });

beforeEach(() => {
    mockRedirect.mockImplementation((url: string) => { throw new Error(`NEXT_REDIRECT ${url}`); });
});

describe('/mobile-auth page', () => {
    it('sends an already signed-in browser straight to the handoff', async () => {
        mockGetServerSession.mockResolvedValue({ user: { id: 'user-1' } });
        await expect(render(CHALLENGE)).rejects.toThrow('NEXT_REDIRECT');
        expect(mockRedirect).toHaveBeenCalledWith(COMPLETE_URL);
    });

    it('starts Strava sign-in returning to the handoff when signed out', async () => {
        mockGetServerSession.mockResolvedValue(null);
        const el = (await render(CHALLENGE)) as ReactElement<{ callbackUrl: string }>;
        expect(el.type).toBe(StravaSignInRedirect);
        expect(el.props.callbackUrl).toBe(COMPLETE_URL);
    });

    it('carries the iOS platform through Strava sign-in to the handoff (#375)', async () => {
        mockGetServerSession.mockResolvedValue(null);
        const el = (await render(CHALLENGE, 'ios')) as ReactElement<{ callbackUrl: string }>;
        expect(el.props.callbackUrl).toBe(`${COMPLETE_URL}&platform=ios`);
    });

    it.each([undefined, 'bad', [CHALLENGE, CHALLENGE]])('rejects challenge %p without touching the session', async (challenge) => {
        const el = (await render(challenge)) as ReactElement<{ text: string }>;
        expect(el.props.text).toMatch(/invalid/);
        expect(mockGetServerSession).not.toHaveBeenCalled();
    });
});
