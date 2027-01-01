import { z } from 'zod';
import { NextResponse } from 'next/server';
import { decodeRoads } from './roadEncoding';
import { errorResponse, ServerBusyError } from './apiErrors';
import { BodyTooLargeError, DEFAULT_BODY_BYTES, withRequestBody } from './requestBody';

// Security-review finding: no request-body schema validation existed on any
// API route -- handlers destructured request.json() and trusted TypeScript
// types, which provide zero runtime protection against malformed/oversized
// input. Shared primitives here, applied to the routes most exposed to
// attacker-controlled complex input. Array caps exist specifically to bound
// resource exhaustion (a giant polyline/point array being parsed, matched,
// or handed to the routing engine), not to constrain legitimate usage --
// real routes/activities/imports never come remotely close to these sizes.

// Pages opened before running mode sent this leave it out.
export const ActivityModeOrCycling = z.enum(['cycling', 'running']).default('cycling');

export const LatLon = z.object({
    lat: z.number().finite().min(-90).max(90),
    lon: z.number().finite().min(-180).max(180),
});

export const BBox = z.object({
    north: z.number().finite().min(-90).max(90),
    south: z.number().finite().min(-90).max(90),
    east: z.number().finite().min(-180).max(180),
    west: z.number().finite().min(-180).max(180),
}).refine(b => b.north >= b.south && b.east >= b.west, {
    message: 'Bounding box must satisfy north >= south and east >= west',
});

// [lat, lon] or [lon, lat, elevation?] depending on call site -- this file
// doesn't care which axis order a given route uses, just that each point is
// 2-3 finite numbers.
export const CoordTuple = z.array(z.number().finite()).min(2).max(3);
export const Polyline = z.array(CoordTuple).max(20_000);
// riddenRoads/precomputedRidden is one entry per matched ridden OSM segment
// (lib/riddenRoads.ts), not per activity -- a rider with hundreds of activities
// over a wide area can easily have tens of thousands of distinct ridden
// segments within a single request's bbox. 2,000 was tuned for resource
// exhaustion, not real usage, and rejected legitimate requests.
export const PolylineList = z.array(Polyline).max(50_000);
// The rider's roads in view, as encoded polylines (#307); plain coordinates still come
// from tabs left open during a deploy. The length cap bounds what they decode to: a
// 906-ride history is about 700,000 characters.
const MAX_ENCODED_CHARS = 3_000_000;
const EncodedRoads = z.array(z.string()).max(50_000)
    .refine(roads => roads.reduce((n, r) => n + r.length, 0) <= MAX_ENCODED_CHARS, { message: 'Too many ridden road points' })
    .transform(decodeRoads);
export const RiddenRoads = z.union([EncodedRoads, PolylineList]);
// A generated route's points carry a fourth value, the construction flag
// (app/api/generate/route.ts), and optional elevation/flag slots can be null
// if a DEM lookup missed (#201).
export const RoutePoint = z
    .tuple([z.number().finite(), z.number().finite()])
    .rest(z.number().finite().nullable())
    .refine(pt => pt.length <= 4, { message: 'Route point must have at most 4 elements' });
export const Route = z.array(RoutePoint).max(200_000);

// routingOptions is an evolving, loosely-typed options bag (avoid toggles,
// penalties, user-marked avoided roads, etc.) -- deliberately kept
// passthrough rather than fully modeled here, so this validation doesn't
// have to be updated in lockstep with every new option. Still bounded: an
// object, not an arbitrary type, and callers that embed polylines in it
// (e.g. avoidedRoads) get the same array caps via their own route's schema.
export const RoutingOptions = z.record(z.string(), z.any()).optional();

/**
 * Parses the JSON body, up to `maxBytes` of it, against `schema`, returning either
 * the validated data or a ready-to-return error NextResponse. Callers check `'error' in
 * result` and return it directly on failure -- keeps route handlers from
 * repeating the same try/parse/format-error boilerplate.
 */
export async function parseBody<T extends z.ZodTypeAny>(
    request: Request,
    schema: T,
    maxBytes = DEFAULT_BODY_BYTES,
): Promise<{ data: z.infer<T> } | { error: NextResponse }> {
    let json: unknown;
    try {
        json = await withRequestBody(request, maxBytes, body => JSON.parse(body.toString('utf8')));
    } catch (error) {
        if (error instanceof BodyTooLargeError) return { error: NextResponse.json({ error: 'That request is too large.' }, { status: 413 }) };
        if (error instanceof ServerBusyError) return { error: errorResponse(error, 'Request body rejected:', error.message) };
        return { error: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) };
    }
    const result = schema.safeParse(json);
    if (!result.success) {
        console.warn('[Validation] Invalid request body:', JSON.stringify(result.error.issues.slice(0, 3)));
        return { error: NextResponse.json({ error: 'Invalid request body', details: result.error.flatten() }, { status: 400 }) };
    }
    return { data: result.data };
}
