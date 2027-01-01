import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { GarminConnect } from 'garmin-connect';
import { authOptions } from '@/lib/auth';
import { haversineM } from '@/lib/geometry';
import { calculateElevationGainLoss } from '@/lib/elevation';
import { z } from 'zod';
import { ActivityModeOrCycling, Route, parseBody } from '@/lib/validation';
import { ROUTE_BODY_BYTES } from '@/lib/requestBody';

// Garmin's activity type ids, and a typical speed (m/s) for the course's times.
const GARMIN_COURSE = {
    running: { activityTypePk: 1, speed: 3 },
    cycling: { activityTypePk: 2, speed: 5 },
};

const Body = z.object({
    route: Route.min(1),
    name: z.string().max(200).optional().nullable(),
    email: z.string().min(1).max(320),
    password: z.string().min(1).max(500),
    activityMode: ActivityModeOrCycling,
});

async function handlePOST(req: Request) {
    try {
        // Without this, anyone could use the server to test Garmin logins (#93).
        const session = await getServerSession(authOptions);
        if (!(session?.user as { id?: string } | undefined)?.id) {
            return NextResponse.json({ error: 'Sign in to send routes to Garmin' }, { status: 401 });
        }

        const parsed = await parseBody(req, Body, ROUTE_BODY_BYTES);
        if ('error' in parsed) return parsed.error;
        const { route, name, email, password, activityMode } = parsed.data;

        const GCClient = new GarminConnect({ username: email, password });
        try {
            await GCClient.login();
        } catch (err: any) {
            console.error('Garmin login failed:', err.message, err.response?.status ?? '');
            return NextResponse.json({ error: "Couldn't sign in to Garmin. Check your email and password, then try again." }, { status: 502 });
        }

        let totalDist = 0;
        let totalTime = 0;
        // The same noise filter as the page and the FIT file: summing every tiny rise overstates the climb.
        const { gain: totalAscent, loss: totalDescent } = calculateElevationGainLoss(route.map(pt => pt[2] ?? 0), 4.5);
        const { activityTypePk, speed } = GARMIN_COURSE[activityMode];

        const geoPoints = route.map((pt: any, i: number) => {
            if (i > 0) {
                const p1 = route[i - 1];
                const d = haversineM(p1[1], p1[0], pt[1], pt[0]);
                totalDist += d;
                totalTime += Math.max(1, Math.round(d / speed));
            }
            return {
                latitude: pt[1],
                longitude: pt[0],
                elevation: pt[2] ?? 0,
                distance: totalDist,
                time: totalTime
            };
        });

        const coursePayload = {
            courseName: name || 'StreetSweep Route',
            activityTypePk,
            rulePK: 2,
            sourceTypeId: 2,
            totalAscent: totalAscent,
            totalDescent: totalDescent,
            startPoint: {
                latitude: route[0][1],
                longitude: route[0][0]
            },
            geoPoints
        };

        console.log(`[Garmin] totalAscent=${totalAscent}m totalDescent=${totalDescent}m points=${route.length}`);

        const url = 'https://connectapi.garmin.com/course-service/course';
        // @ts-ignore
        const createRes = await GCClient.client.post(url, coursePayload, {
            headers: { 'Content-Type': 'application/json', 'NK': 'NT' }
        });

        console.log(`[Garmin] Course created (id ${(createRes as { courseId?: number } | undefined)?.courseId ?? 'unknown'})`);

        return NextResponse.json({
            success: true,
            message: 'Course created successfully in your Garmin account!',
        });

    } catch (err: any) {
        // Only the message and status: the client library's error can carry the
        // request, including the login (#196, #16).
        console.error('Garmin export error:', err.message, err.response?.status ?? '');
        return NextResponse.json({ error: "Couldn't create the course in Garmin. Try again in a moment." }, { status: 500 });
    }
}

export const POST = withApiMetrics('POST', '/api/export/garmin', withRateLimit('exportGarmin', handlePOST));
