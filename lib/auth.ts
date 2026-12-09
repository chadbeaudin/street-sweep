import type { NextAuthOptions } from 'next-auth';
import type { AdapterAccount } from 'next-auth/adapters';
import StravaProviderBase from 'next-auth/providers/strava';
import { PrismaAdapter } from '@auth/prisma-adapter';
import { prisma } from './prisma';
import { encryptToken } from './tokenCrypto';
import { incrementMetric, touchUserLastSeen } from './metrics';
import { alertNewUser, alertUserActive } from './userAlerts';
import { stravaFetch } from './stravaApi';

const providers: NextAuthOptions['providers'] = [];

if (process.env.STRAVA_CLIENT_ID && process.env.STRAVA_CLIENT_SECRET) {
    // Reuses the same Strava API application (STRAVA_CLIENT_ID/SECRET) already
    // used for activity import (lib/strava.ts) -- Strava's OAuth apps are
    // scoped to a callback *domain*, not a specific redirect path, so this
    // login flow's callback (/api/auth/callback/strava) coexists fine with
    // the existing manual OAuth flow used for importing activities.
    providers.push(StravaProviderBase({
        clientId: process.env.STRAVA_CLIENT_ID,
        clientSecret: process.env.STRAVA_CLIENT_SECRET,
        // activity:read lets a Strava sign-in double as activity access: the
        // resulting Account's refresh_token is directly usable by the existing
        // activity-sync code (lib/strava.ts) without a separate connect step.
        // See app/api/auth/strava-credentials/route.ts for the bridge.
        // activity:write lets a ride that followed an exported route be
        // credited in its description (lib/routeCredit.ts, #91).
        authorization: { params: { scope: 'read,activity:read,activity:write' } },
        // Strava's token-exchange response is non-standard: it embeds the full
        // athlete profile inline as an extra `athlete` field alongside the real
        // OAuth tokens. NextAuth passes the whole token response through to the
        // Prisma adapter's Account.create, which rejects any field that isn't
        // an actual Account column -- so without stripping it here, every
        // sign-in failed with "Unknown argument `athlete`." Do the exchange
        // manually and drop that field before NextAuth ever sees it.
        token: {
            async request({ params }) {
                const res = await stravaFetch('https://www.strava.com/oauth/token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        client_id: process.env.STRAVA_CLIENT_ID,
                        client_secret: process.env.STRAVA_CLIENT_SECRET,
                        code: params.code,
                        grant_type: 'authorization_code',
                    }),
                });
                if (!res.ok) throw new Error(`Strava token exchange failed: ${res.status}`);
                const { athlete: _athlete, ...tokens } = await res.json();
                // Strava reports the scopes the user actually granted (they can
                // untick activity:write) on the callback URL, not in this response.
                return { tokens: { ...tokens, scope: tokens.scope ?? params.scope } };
            },
        },
        // Strava's athlete endpoint returns numeric ids and no email; the base
        // provider's own profile() maps id straight through and sets email to
        // null (fine -- account linking here is by (provider, providerAccountId),
        // not email). Add athleteId, which isn't part of the base provider's
        // profile mapping but is a real column on our User model (links this
        // account to the existing athleteId-keyed caches: StravaActivityCache,
        // StravaActivityDetail, etc.) -- the Prisma adapter persists whatever
        // profile() returns, so this is enough to populate it at sign-in.
        profile(profile) {
            const raw = profile as { id_str?: string; id: string | number; firstname?: string; lastname?: string; profile?: string };
            const athleteId = typeof raw.id_str === 'string' && raw.id_str.length > 0 ? raw.id_str : String(raw.id);
            return {
                id: athleteId,
                athleteId,
                name: `${raw.firstname ?? ''} ${raw.lastname ?? ''}`.trim() || `Athlete ${athleteId}`,
                email: null,
                image: raw.profile,
            } as any;
        },
    }));
}

// Account.access_token/refresh_token were stored in plaintext -- encrypt
// them (see lib/tokenCrypto.ts) before the base Prisma adapter's
// linkAccount writes them, rather than replacing the adapter wholesale.
// Decryption happens at the one place these are read back out:
// app/api/auth/strava-credentials/route.ts.
const baseAdapter = PrismaAdapter(prisma) as NextAuthOptions['adapter'];
const adapter: NextAuthOptions['adapter'] = {
    ...baseAdapter,
    async linkAccount(account: AdapterAccount) {
        const toStore = {
            ...account,
            access_token: account.access_token ? encryptToken(account.access_token as string) : account.access_token,
            refresh_token: account.refresh_token ? encryptToken(account.refresh_token as string) : account.refresh_token,
        };
        return baseAdapter!.linkAccount!(toStore);
    },
};

export const authOptions: NextAuthOptions = {
    adapter,
    providers,
    // Same console output as NextAuth's default logger, plus a count for /admin.
    logger: {
        error(code, metadata) {
            incrementMetric('account.signin_error');
            console.error(`[next-auth][error][${code}]`, metadata);
        },
    },
    session: { strategy: 'database' },
    events: {
        // The adapter only stores tokens when an account is first linked, so a
        // returning user who re-consents (e.g. to grant activity:write) would
        // keep their old token and scope without this.
        async signIn({ user, account, isNewUser }) {
            if (isNewUser) alertNewUser({ ...user, athleteId: (user as { athleteId?: string }).athleteId ?? account?.providerAccountId });
            if (account?.provider !== 'strava' || !account.refresh_token) return;
            await prisma.account.updateMany({
                where: { provider: 'strava', providerAccountId: account.providerAccountId },
                data: {
                    refresh_token: encryptToken(account.refresh_token),
                    access_token: account.access_token ? encryptToken(account.access_token) : null,
                    expires_at: account.expires_at ?? null,
                    ...(account.scope ? { scope: account.scope } : {}),
                },
            });
        },
    },
    callbacks: {
        // Default database-session callback only exposes name/email/image;
        // surface id + athleteId too so the client/API routes can key off them.
        async session({ session, user }) {
            if (session.user) {
                const athleteId = (user as { athleteId?: string | null }).athleteId ?? null;
                (session.user as any).id = user.id;
                (session.user as any).athleteId = athleteId;
                (session.user as any).isAdmin = (user as any).isAdmin === true;
                const linked = athleteId
                    ? await prisma.account.findFirst({
                        where: { userId: user.id, provider: 'strava', refresh_token: { not: null } },
                        select: { id: true },
                    }).catch(() => null)
                    : null;
                (session.user as any).stravaConnected = !!linked;
                alertUserActive(user);
                touchUserLastSeen(user.id);
            }
            return session;
        },
    },
};
