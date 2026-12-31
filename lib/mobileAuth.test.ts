jest.mock('./prisma', () => ({
    prisma: {
        verificationToken: { create: jest.fn(), delete: jest.fn() },
        session: { create: jest.fn() },
    },
}));

import { createHash } from 'crypto';
import { prisma } from './prisma';
import {
    appCallbackUrl,
    challengeForVerifier,
    createHandoffCode,
    handoffPage,
    handoffPlatform,
    handoffQuery,
    isValidChallenge,
    redeemHandoffCode,
    sessionCookieName,
} from './mobileAuth';

const createToken = prisma.verificationToken.create as jest.Mock;
const deleteToken = prisma.verificationToken.delete as jest.Mock;
const createSession = prisma.session.create as jest.Mock;

const VERIFIER = 'v'.repeat(64);
const CHALLENGE = challengeForVerifier(VERIFIER);
const NOW = 1_700_000_000_000;

function storedRow(code: string, overrides: Partial<{ identifier: string; expires: Date }> = {}) {
    return {
        identifier: `mobile-handoff:user-1:${CHALLENGE}`,
        token: createHash('sha256').update(code).digest('hex'),
        expires: new Date(NOW + 60_000),
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    createToken.mockResolvedValue({});
    createSession.mockResolvedValue({});
});

describe('challenge helpers', () => {
    it('derives a base64url SHA-256 challenge that passes validation', () => {
        expect(CHALLENGE).toHaveLength(43);
        expect(isValidChallenge(CHALLENGE)).toBe(true);
    });

    it('rejects malformed challenges', () => {
        expect(isValidChallenge(null)).toBe(false);
        expect(isValidChallenge('short')).toBe(false);
        expect(isValidChallenge(`${CHALLENGE.slice(0, 42)}/`)).toBe(false);
    });
});

describe('createHandoffCode', () => {
    it('stores only a hash of the code, keyed to the user and challenge, with a short expiry', async () => {
        const code = await createHandoffCode('user-1', CHALLENGE, NOW);
        const { data } = createToken.mock.calls[0][0];
        expect(data.identifier).toBe(`mobile-handoff:user-1:${CHALLENGE}`);
        expect(data.token).toBe(createHash('sha256').update(code).digest('hex'));
        expect(data.token).not.toContain(code);
        expect(data.expires.getTime()).toBe(NOW + 5 * 60 * 1000);
    });
});

describe('redeemHandoffCode', () => {
    it('creates a 30-day session for the user when code and verifier match', async () => {
        deleteToken.mockResolvedValue(storedRow('abc'));
        const session = await redeemHandoffCode('abc', VERIFIER, NOW);
        expect(session).not.toBeNull();
        expect(session!.expires.getTime()).toBe(NOW + 30 * 24 * 60 * 60 * 1000);
        expect(createSession).toHaveBeenCalledWith({ data: { ...session, userId: 'user-1' } });
    });

    it('consumes the code before checking anything else, so it is single-use', async () => {
        deleteToken.mockResolvedValue(storedRow('abc'));
        await redeemHandoffCode('abc', 'w'.repeat(64), NOW);
        expect(deleteToken).toHaveBeenCalledWith({ where: { token: createHash('sha256').update('abc').digest('hex') } });
    });

    it('rejects a verifier that does not match the stored challenge', async () => {
        deleteToken.mockResolvedValue(storedRow('abc'));
        expect(await redeemHandoffCode('abc', 'w'.repeat(64), NOW)).toBeNull();
        expect(createSession).not.toHaveBeenCalled();
    });

    it('rejects an expired code', async () => {
        deleteToken.mockResolvedValue(storedRow('abc', { expires: new Date(NOW - 1) }));
        expect(await redeemHandoffCode('abc', VERIFIER, NOW)).toBeNull();
    });

    it('rejects unknown or already-used codes', async () => {
        deleteToken.mockRejectedValue(new Error('Record not found'));
        expect(await redeemHandoffCode('abc', VERIFIER, NOW)).toBeNull();
    });

    it('ignores verification tokens that are not mobile handoffs', async () => {
        deleteToken.mockResolvedValue(storedRow('abc', { identifier: `someone@example.com:${CHALLENGE}` }));
        expect(await redeemHandoffCode('abc', VERIFIER, NOW)).toBeNull();
    });

    it('rejects a malformed verifier without touching the database', async () => {
        expect(await redeemHandoffCode('abc', 'bad verifier', NOW)).toBeNull();
        expect(deleteToken).not.toHaveBeenCalled();
    });
});

describe('cookie and callback helpers', () => {
    it('uses the secure NextAuth cookie name only over https', () => {
        expect(sessionCookieName('https://streetsweep.fly.dev')).toBe('__Secure-next-auth.session-token');
        expect(sessionCookieName('http://localhost:3888')).toBe('next-auth.session-token');
    });

    it('pins the Android callback intent to the app package', () => {
        const url = appCallbackUrl('a b', 'android');
        expect(url).toBe('intent://auth/callback?code=a%20b#Intent;scheme=streetsweep;package=com.streetsweep.app;end');
    });

    it('gives iOS a plain callback link (#375)', () => {
        expect(appCallbackUrl('a b', 'ios')).toBe('streetsweep://auth/callback?code=a%20b');
    });

    it('keeps the platform between sign-in steps only when it is iOS (#375)', () => {
        expect(handoffQuery('c', 'ios')).toBe('challenge=c&platform=ios');
        expect(handoffQuery('c', undefined)).toBe('challenge=c');
        expect(handoffQuery('c', 'x&y=1')).toBe('challenge=c');
    });

    it.each([
        ['an iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15', 'ios'],
        ['an iPad', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'ios'],
        ['Android', 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36', 'android'],
        ['Android asking for desktop sites', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', 'android'],
        ['no User-Agent', null, 'android'],
    ])('answers an iOS request from %s with the right link (#375)', (_, userAgent, platform) => {
        expect(handoffPlatform('ios', userAgent)).toBe(platform);
    });

    it('stays on Android unless iOS is asked for (#375)', () => {
        expect(handoffPlatform(null, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)')).toBe('android');
    });

    it('escapes the intent URL in the handoff page', () => {
        const html = handoffPage('intent://x?a=1&b="2"');
        expect(html).toContain('href="intent://x?a=1&#38;b=&#34;2&#34;"');
        expect(html).not.toContain('b="2"');
    });
});
