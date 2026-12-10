import { withApiMetrics } from '@/lib/metrics';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { deleteAccount } from '@/lib/accountDeletion';
import { prisma } from '@/lib/prisma';
import { STRAVA_WRITE_SCOPE } from '@/lib/routeCredit';
import { parseBody } from '@/lib/validation';

const AccountPatchBody = z.object({
    creditRoutesOnStrava: z.boolean(),
});

async function sessionUserId(): Promise<string | undefined> {
    const session = await getServerSession(authOptions);
    return (session?.user as { id?: string } | undefined)?.id;
}

async function handleGET() {
    const userId = await sessionUserId();
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { creditRoutesOnStrava: true } });
    const account = await prisma.account.findFirst({ where: { userId, provider: 'strava' }, select: { scope: true } });
    return NextResponse.json({
        hasStravaAccount: !!account,
        creditRoutesOnStrava: user?.creditRoutesOnStrava ?? false,
        canWriteToStrava: !!account?.scope?.includes(STRAVA_WRITE_SCOPE),
    });
}

async function handlePATCH(req: Request) {
    const userId = await sessionUserId();
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const parsed = await parseBody(req, AccountPatchBody);
    if ('error' in parsed) return parsed.error;
    const { creditRoutesOnStrava } = parsed.data;

    await prisma.user.update({ where: { id: userId }, data: { creditRoutesOnStrava } });
    return NextResponse.json({ creditRoutesOnStrava });
}

async function handleDELETE() {
    const userId = await sessionUserId();
    if (!userId) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    try {
        await deleteAccount(userId);
        return NextResponse.json({ deleted: true });
    } catch (e) {
        console.error('Account deletion failed:', e);
        return NextResponse.json({ error: 'Account deletion failed. Please try again.' }, { status: 500 });
    }
}

export const GET = withApiMetrics('GET', '/api/account', handleGET);
export const PATCH = withApiMetrics('PATCH', '/api/account', handlePATCH);
export const DELETE = withApiMetrics('DELETE', '/api/account', handleDELETE);
