import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '@/lib/apiErrors';
import { z } from 'zod';
import { buildFitCourse } from '@/lib/fit';
import { ActivityModeOrCycling, Route, parseBody } from '@/lib/validation';
import { ROUTE_BODY_BYTES } from '@/lib/requestBody';

const Body = z.object({ route: Route.min(2), name: z.string().max(200).optional().nullable(), activityMode: ActivityModeOrCycling });

async function handlePOST(req: NextRequest) {
    try {
        const parsed = await parseBody(req, Body, ROUTE_BODY_BYTES);
        if ('error' in parsed) return parsed.error;
        const { route, name, activityMode } = parsed.data;

        const fitBytes = buildFitCourse(route as [number, number, number?, number?][], name ?? 'StreetSweep Course', activityMode);

        const fitBuffer = Buffer.from(fitBytes);

        return new NextResponse(fitBuffer, {
            status: 200,
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${(name ?? 'streetsweep-course').replace(/[^a-z0-9]/gi, '_')}.fit"`,
                'Content-Length': fitBuffer.byteLength.toString(),
            },
        });
    } catch (error: any) {
        return errorResponse(error, 'FIT export error:', "Couldn't build the FIT file. Try again.");
    }
}

export const POST = withApiMetrics('POST', '/api/export/fit', withRateLimit('exportFit', handlePOST));
