jest.mock('./prisma', () => ({ prisma: { account: { updateMany: jest.fn(), findFirst: jest.fn() } } }));
jest.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }));
jest.mock('./tokenCrypto', () => ({ encryptToken: (t: string) => `enc:${t}` }));
jest.mock('./metrics', () => ({ ...jest.requireActual('./metrics'), touchUserLastSeen: jest.fn(), incrementMetric: jest.fn() }));
jest.mock('./userAlerts', () => ({ alertNewUser: jest.fn(), alertUserActive: jest.fn() }));

process.env.STRAVA_CLIENT_ID = 'client';
process.env.STRAVA_CLIENT_SECRET = 'secret';

import { authOptions } from './auth';
import { prisma } from './prisma';
import { touchUserLastSeen } from './metrics';
import { incrementMetric } from './metrics';
import { alertNewUser, alertUserActive } from './userAlerts';

type StravaProviderOptions = {
    authorization: { params: { scope: string } };
    token: { request: (ctx: { params: Record<string, string> }) => Promise<{ tokens: Record<string, unknown> }> };
    profile: (profile: Record<string, unknown>) => Record<string, unknown>;
};

const strava = () => (authOptions.providers[0] as unknown as { options: StravaProviderOptions }).options;

describe('Strava sign-in', () => {
    it('asks for permission to update activities', () => {
        expect(strava().authorization.params.scope).toBe('read,activity:read,activity:write');
    });

    it('keeps the scopes the user actually granted, which Strava reports on the callback', async () => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ access_token: 'a', refresh_token: 'r', athlete: { id: 1 } }),
        }) as unknown as typeof fetch;

        const { tokens } = await strava().token.request({ params: { code: 'c', scope: 'read,activity:read' } });
        expect(tokens).toEqual({ access_token: 'a', refresh_token: 'r', scope: 'read,activity:read' });
    });

    it('replaces a returning user\'s stored tokens and scope on sign-in', async () => {
        await authOptions.events!.signIn!({
            user: { id: 'u1' },
            account: { provider: 'strava', providerAccountId: '42', type: 'oauth', refresh_token: 'new-r', access_token: 'new-a', expires_at: 99, scope: 'read,activity:read,activity:write' },
        });

        expect(prisma.account.updateMany).toHaveBeenCalledWith({
            where: { provider: 'strava', providerAccountId: '42' },
            data: { refresh_token: 'enc:new-r', access_token: 'enc:new-a', expires_at: 99, scope: 'read,activity:read,activity:write' },
        });
    });

    it('ignores non-Strava sign-ins', async () => {
        await authOptions.events!.signIn!({
            user: { id: 'u1' },
            account: { provider: 'google', providerAccountId: 'g', type: 'oauth', refresh_token: 'r' },
        });
        expect(prisma.account.updateMany).not.toHaveBeenCalled();
    });

    it('uses id_str for 64-bit athlete IDs above Number.MAX_SAFE_INTEGER (#244)', () => {
        const bigId = '9007199254740993';
        const user = strava().profile({ id: 9007199254740992, id_str: bigId, firstname: 'Ada', lastname: 'Lovelace', profile: 'https://img' });
        expect(user).toMatchObject({ id: bigId, athleteId: bigId, name: 'Ada Lovelace' });
    });
});

describe('session callback (#117)', () => {
    it('exposes id, athleteId, isAdmin, and stravaConnected and records the user as seen', async () => {
        (prisma.account.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'acc-1' });
        const session = await authOptions.callbacks!.session!({ session: { user: { name: 'x' } }, user: { id: 'u1', athleteId: '42', isAdmin: true } } as never);
        expect(session.user).toMatchObject({ id: 'u1', athleteId: '42', isAdmin: true, stravaConnected: true });
        expect(touchUserLastSeen).toHaveBeenCalledWith('u1');
        expect(alertUserActive).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }));
    });
});

describe('sign-in providers (#126)', () => {
    it('offers Strava as the only way to sign in, even when Google credentials are configured', () => {
        jest.isolateModules(() => {
            process.env.GOOGLE_CLIENT_ID = 'g';
            process.env.GOOGLE_CLIENT_SECRET = 'g';
            const { authOptions: fresh } = require('./auth');
            expect(fresh.providers.map((p: { id: string }) => p.id)).toEqual(['strava']);
            delete process.env.GOOGLE_CLIENT_ID;
            delete process.env.GOOGLE_CLIENT_SECRET;
        });
    });
});

describe('user alerts (#133, #134)', () => {
    const signIn = (isNewUser: boolean) => authOptions.events!.signIn!({
        user: { id: '42', athleteId: '42', name: 'New Rider' },
        account: { provider: 'strava', providerAccountId: '42', type: 'oauth' },
        isNewUser,
    } as never);

    it('messages the admin on Telegram the first time someone signs in', async () => {
        await signIn(true);
        expect(alertNewUser).toHaveBeenCalledWith(expect.objectContaining({ name: 'New Rider', athleteId: '42' }));
    });

    it('stays quiet for returning users', async () => {
        await signIn(false);
        expect(alertNewUser).not.toHaveBeenCalled();
    });
});

describe('sign-in errors (#117)', () => {
    it('counts NextAuth errors and still logs them', () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        authOptions.logger!.error!('OAUTH_CALLBACK_ERROR', new Error('state mismatch'));
        expect(incrementMetric).toHaveBeenCalledWith('account.signin_error');
        expect(error).toHaveBeenCalledWith('[next-auth][error][OAUTH_CALLBACK_ERROR]', expect.any(Error));
        error.mockRestore();
    });
});
