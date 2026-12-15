import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { GarminConnect } from 'garmin-connect';
import { z } from 'zod';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { parseBody } from '@/lib/validation';
import {
    MIN_WEIGHT_KG,
    MAX_WEIGHT_KG,
    serializeBiometrics,
    encryptGarminTokens,
    decryptGarminTokens,
    fetchGarminBiometrics,
} from '@/lib/garminBiometrics';

const PatchBody = z.object({
    weightKg: z.number().min(MIN_WEIGHT_KG).max(MAX_WEIGHT_KG).nullable().optional(),
    ftpSource: z.enum(['strava', 'garmin']).optional(),
}).refine(d => d.weightKg !== undefined || d.ftpSource !== undefined, {
    message: 'Provide weightKg or ftpSource',
});

const PostBody = z.discriminatedUnion('action', [
    z.object({
        action: z.literal('connect'),
        email: z.string().trim().min(1).max(320),
        password: z.string().min(1).max(500),
    }),
    z.object({ action: z.literal('sync') }),
    z.object({ action: z.literal('disconnect') }),
]);

async function sessionUserId(): Promise<string | undefined> {
    const session = await getServerSession(authOptions);
    return (session?.user as { id?: string } | undefined)?.id;
}

async function handleGET() {
    const userId = await sessionUserId();
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const record = await prisma.userBiometrics.findUnique({ where: { userId } });
    return NextResponse.json(serializeBiometrics(record));
}

async function handlePATCH(req: Request) {
    const userId = await sessionUserId();
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const parsed = await parseBody(req, PatchBody);
    if ('error' in parsed) return parsed.error;

    const patchData: { manualWeightKg?: number | null; manualWeightUpdatedAt?: Date | null; ftpSource?: string } = {};
    if (parsed.data.weightKg !== undefined) {
        const weightKg = parsed.data.weightKg !== null ? Math.round(parsed.data.weightKg * 10) / 10 : null;
        patchData.manualWeightKg = weightKg;
        patchData.manualWeightUpdatedAt = weightKg !== null ? new Date() : null;
    }
    if (parsed.data.ftpSource !== undefined) {
        patchData.ftpSource = parsed.data.ftpSource;
    }

    const saved = await prisma.userBiometrics.upsert({
        where: { userId },
        create: {
            userId,
            ...patchData,
        },
        update: patchData,
    });
    return NextResponse.json(serializeBiometrics(saved));
}

async function handlePOST(req: Request) {
    const userId = await sessionUserId();
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const parsed = await parseBody(req, PostBody);
    if ('error' in parsed) return parsed.error;
    const body = parsed.data;

    if (body.action === 'disconnect') {
        const existing = await prisma.userBiometrics.findUnique({ where: { userId } });
        if (!existing) return NextResponse.json(serializeBiometrics(null));
        const updated = await prisma.userBiometrics.update({
            where: { userId },
            data: {
                garminTokensEncrypted: null,
                garminEmail: null,
                garminConnectedAt: null,
                garminSyncedAt: null,
                garminWeightKg: null,
                garminWeightDate: null,
                garminVo2MaxCycling: null,
                garminVo2MaxRunning: null,
                garminRestingHr: null,
                garminLactateHr: null,
                garminFtpWatts: null,
            },
        });
        return NextResponse.json(serializeBiometrics(updated));
    }

    if (body.action === 'connect') {
        const client = new GarminConnect({ username: body.email, password: body.password });
        try {
            await client.login();
        } catch (err: any) {
            console.error('[Biometrics] Garmin login failed:', err?.message, err?.response?.status ?? '');
            return NextResponse.json(
                { error: "Couldn't sign in to Garmin. Check your email and password (note: accounts with MFA enabled may not be supported)." },
                { status: 502 },
            );
        }

        const tokens = client.exportToken();
        const encrypted = encryptGarminTokens(tokens);
        const snapshot = await fetchGarminBiometrics(client as any);
        const now = new Date();

        const saved = await prisma.userBiometrics.upsert({
            where: { userId },
            create: {
                userId,
                garminTokensEncrypted: encrypted,
                garminEmail: body.email,
                garminConnectedAt: now,
                garminSyncedAt: now,
                garminWeightKg: snapshot.weightKg,
                garminWeightDate: snapshot.weightDate,
                garminVo2MaxCycling: snapshot.vo2MaxCycling,
                garminVo2MaxRunning: snapshot.vo2MaxRunning,
                garminRestingHr: snapshot.restingHr,
                garminLactateHr: snapshot.lactateHr,
                garminFtpWatts: snapshot.ftpWatts,
            },
            update: {
                garminTokensEncrypted: encrypted,
                garminEmail: body.email,
                garminConnectedAt: now,
                garminSyncedAt: now,
                garminWeightKg: snapshot.weightKg,
                garminWeightDate: snapshot.weightDate,
                garminVo2MaxCycling: snapshot.vo2MaxCycling,
                garminVo2MaxRunning: snapshot.vo2MaxRunning,
                garminRestingHr: snapshot.restingHr,
                garminLactateHr: snapshot.lactateHr,
                garminFtpWatts: snapshot.ftpWatts,
            },
        });
        return NextResponse.json(serializeBiometrics(saved));
    }

    // action === 'sync'
    const existing = await prisma.userBiometrics.findUnique({ where: { userId } });
    if (!existing?.garminTokensEncrypted) {
        return NextResponse.json({ error: 'Garmin is not connected' }, { status: 400 });
    }

    let tokens: ReturnType<typeof decryptGarminTokens>;
    try {
        tokens = decryptGarminTokens(existing.garminTokensEncrypted);
    } catch {
        return NextResponse.json({ error: 'Garmin session expired. Please reconnect your Garmin account.' }, { status: 401 });
    }

    // garmin-connect's constructor throws 'Missing credentials' if omitted, even when loading tokens.
    const client = new GarminConnect({ username: existing.garminEmail ?? '', password: '' });
    client.loadToken(tokens.oauth1, tokens.oauth2);

    let snapshot: Awaited<ReturnType<typeof fetchGarminBiometrics>>;
    try {
        snapshot = await fetchGarminBiometrics(client as any);
    } catch (err: any) {
        console.error('[Biometrics] Garmin sync failed:', err?.message, err?.response?.status ?? '');
        return NextResponse.json({ error: "Couldn't refresh from Garmin. Try reconnecting if the issue persists." }, { status: 502 });
    }

    const refreshedTokens = client.exportToken();
    const now = new Date();
    const updated = await prisma.userBiometrics.update({
        where: { userId },
        data: {
            garminTokensEncrypted: encryptGarminTokens(refreshedTokens),
            garminSyncedAt: now,
            ...(snapshot.weightKg !== null && { garminWeightKg: snapshot.weightKg, garminWeightDate: snapshot.weightDate }),
            ...(snapshot.vo2MaxCycling !== null && { garminVo2MaxCycling: snapshot.vo2MaxCycling }),
            ...(snapshot.vo2MaxRunning !== null && { garminVo2MaxRunning: snapshot.vo2MaxRunning }),
            ...(snapshot.restingHr !== null && { garminRestingHr: snapshot.restingHr }),
            ...(snapshot.lactateHr !== null && { garminLactateHr: snapshot.lactateHr }),
            ...(snapshot.ftpWatts !== null && { garminFtpWatts: snapshot.ftpWatts }),
        },
    });
    return NextResponse.json(serializeBiometrics(updated));
}

export const GET = withApiMetrics('GET', '/api/biometrics', withRateLimit('biometrics', handleGET));
export const PATCH = withApiMetrics('PATCH', '/api/biometrics', withRateLimit('biometrics', handlePATCH));
export const POST = withApiMetrics('POST', '/api/biometrics', withRateLimit('garminConnect', handlePOST));
