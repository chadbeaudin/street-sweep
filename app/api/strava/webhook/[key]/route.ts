import { withApiMetrics, incrementMetric } from '@/lib/metrics';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { enqueueAthleteSync } from '@/lib/athleteSyncQueue';
import { safeEqual } from '@/lib/secureCompare';

// Strava push subscription callback (#118). Strava gives up on an event after
// a few retries if this doesn't answer 200 within 2 seconds, so it only queues
// the event; the worker machine does the actual work (lib/athleteSyncWorker.ts).
// Register the subscription with scripts/strava-webhook.js, with callback URL
// /api/strava/webhook/<STRAVA_WEBHOOK_CALLBACK_SECRET>.

// Strava doesn't sign events, and the subscription id is a guessable integer,
// so the callback URL carries a secret only Strava knows (#199). It's a path
// segment, not a query param: Strava appends its own "?hub.*" query to the URL.
type Context = { params: Promise<{ key: string }> };

async function hasCallbackSecret({ params }: Context): Promise<boolean> {
    const secret = process.env.STRAVA_WEBHOOK_CALLBACK_SECRET;
    return !!secret && safeEqual((await params).key, secret);
}

// Subscription validation handshake, sent once when the subscription is created.
async function handleGET(request: Request, context: Context) {
    const params = new URL(request.url).searchParams;
    const verifyToken = process.env.STRAVA_WEBHOOK_VERIFY_TOKEN;
    if (!(await hasCallbackSecret(context)) || !verifyToken || params.get('hub.mode') !== 'subscribe' || !safeEqual(params.get('hub.verify_token') ?? '', verifyToken)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    return NextResponse.json({ 'hub.challenge': params.get('hub.challenge') });
}

const DigitId = z.string().regex(/^\d+$/);

const Event = z.object({
    object_type: z.enum(['activity', 'athlete']),
    object_id: DigitId,
    object_id_str: DigitId.optional(),
    aspect_type: z.enum(['create', 'update', 'delete']),
    owner_id: DigitId,
    owner_id_str: DigitId.optional(),
    subscription_id: z.number().int(),
    updates: z.record(z.string(), z.unknown()).optional(),
});

// Quote integer digits for object_id/owner_id before JSON.parse so 64-bit Strava
// IDs (> 2^53) are not rounded to IEEE 754 floats on Node 20 (#244).
function quoteWebhookIds(raw: string): string {
    return raw.replace(/"(object_id|owner_id)"\s*:\s*(\d+)\b/g, '"$1":"$2"');
}

async function handlePOST(request: Request, context: Context) {
    if (!(await hasCallbackSecret(context))) {
        incrementMetric('webhook.rejected');
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    let json: unknown;
    try {
        json = JSON.parse(quoteWebhookIds(await request.text()));
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const check = Event.safeParse(json);
    if (!check.success) {
        return NextResponse.json({ error: 'Invalid request body', details: check.error.flatten() }, { status: 400 });
    }
    const event = check.data;

    // Strava doesn't sign events, so at least reject ones for another subscription,
    // and all of them when ours isn't configured (#189).
    const subscriptionId = process.env.STRAVA_WEBHOOK_SUBSCRIPTION_ID;
    if (!subscriptionId || String(event.subscription_id) !== subscriptionId) {
        incrementMetric('webhook.rejected');
        return NextResponse.json({ error: 'Unknown subscription' }, { status: 403 });
    }

    const athleteId = event.owner_id_str ?? event.owner_id;
    const objectId = event.object_id_str ?? event.object_id;
    // Ignore athletes this app holds nothing for, so a forged event can't grow the queue.
    const known = await prisma.stravaActivityCache.findUnique({ where: { athleteId }, select: { athleteId: true } })
        ?? await prisma.account.findFirst({ where: { provider: 'strava', providerAccountId: athleteId }, select: { id: true } });
    if (!known) {
        incrementMetric('webhook.ignored');
        return NextResponse.json({ ok: true });
    }

    if (event.object_type === 'athlete') {
        if (event.updates?.authorized === 'false') await enqueueAthleteSync(athleteId, 'deauthorize');
    } else {
        await enqueueAthleteSync(athleteId, event.aspect_type, { activityId: objectId });
    }
    return NextResponse.json({ ok: true });
}

export const GET = withApiMetrics('GET', '/api/strava/webhook/[key]', handleGET);
export const POST = withApiMetrics('POST', '/api/strava/webhook/[key]', handlePOST);
