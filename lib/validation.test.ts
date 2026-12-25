import { z } from 'zod';
import { encodeRoads } from './roadEncoding';
import { LatLon, BBox, CoordTuple, Polyline, PolylineList, RiddenRoads, Route, parseBody } from './validation';

describe('validation primitives', () => {
    it('LatLon accepts finite lat/lon and rejects NaN/Infinity/missing/out-of-range fields', () => {
        expect(LatLon.safeParse({ lat: 40.1, lon: -105.2 }).success).toBe(true);
        expect(LatLon.safeParse({ lat: NaN, lon: -105.2 }).success).toBe(false);
        expect(LatLon.safeParse({ lat: Infinity, lon: -105.2 }).success).toBe(false);
        expect(LatLon.safeParse({ lat: 91, lon: 0 }).success).toBe(false);
        expect(LatLon.safeParse({ lat: 0, lon: -181 }).success).toBe(false);
        expect(LatLon.safeParse({ lat: 40.1 }).success).toBe(false);
    });

    it('BBox requires all four finite in-range sides with north >= south and east >= west', () => {
        expect(BBox.safeParse({ north: 1, south: 0, east: 1, west: 0 }).success).toBe(true);
        expect(BBox.safeParse({ north: 1, south: 0, east: 1 }).success).toBe(false);
        expect(BBox.safeParse({ north: 95, south: 0, east: 1, west: 0 }).success).toBe(false);
        expect(BBox.safeParse({ north: 0, south: 1, east: 1, west: 0 }).success).toBe(false);
        expect(BBox.safeParse({ north: 1, south: 0, east: 0, west: 1 }).success).toBe(false);
    });

    it('CoordTuple accepts 2 or 3 numbers, rejects 0/1/4', () => {
        expect(CoordTuple.safeParse([1, 2]).success).toBe(true);
        expect(CoordTuple.safeParse([1, 2, 3]).success).toBe(true);
        expect(CoordTuple.safeParse([1]).success).toBe(false);
        expect(CoordTuple.safeParse([1, 2, 3, 4]).success).toBe(false);
    });

    it('Polyline caps at 20,000 points', () => {
        const ok = Array.from({ length: 20_000 }, () => [0, 0]);
        const tooMany = Array.from({ length: 20_001 }, () => [0, 0]);
        expect(Polyline.safeParse(ok).success).toBe(true);
        expect(Polyline.safeParse(tooMany).success).toBe(false);
    });

    it('Route accepts a generated route\'s [lon, lat, elevation, construction] points (#201)', () => {
        expect(Route.safeParse([[-117.42, 47.65, 600, 0], [-117.43, 47.66, 610, 1]]).success).toBe(true);
        expect(Route.safeParse([[-117.42, 47.65, null, 0]]).success).toBe(true);
        expect(Route.safeParse([[null, 47.65]]).success).toBe(false);
        expect(Route.safeParse([[-117.42, 47.65]]).success).toBe(true);
        expect(Route.safeParse([[1, 2, 3, 4, 5]]).success).toBe(false);
        expect(Route.safeParse(Array.from({ length: 25_000 }, () => [0, 0])).success).toBe(true);
        expect(Route.safeParse(Array.from({ length: 200_001 }, () => [0, 0])).success).toBe(false);
    });

    it('PolylineList caps at 50,000 polylines', () => {
        const ok = Array.from({ length: 50_000 }, () => [[0, 0]]);
        const tooMany = Array.from({ length: 50_001 }, () => [[0, 0]]);
        expect(PolylineList.safeParse(ok).success).toBe(true);
        expect(PolylineList.safeParse(tooMany).success).toBe(false);
    });
});

describe('RiddenRoads (#307)', () => {
    const roads = [[[47.65881, -117.42605], [47.65912, -117.42557]]];

    it('reads encoded roads and the plain coordinates older tabs send as the same thing', () => {
        expect(RiddenRoads.parse(encodeRoads(roads as [number, number][][]))).toEqual(roads);
        expect(RiddenRoads.parse(roads)).toEqual(roads);
        expect(RiddenRoads.parse([])).toEqual([]);
    });

    it('rejects more encoded points than any real history holds, and mixed input', () => {
        expect(RiddenRoads.safeParse(Array.from({ length: 31 }, () => 'a'.repeat(100_000))).success).toBe(false);
        expect(RiddenRoads.safeParse(['abc', [[1, 2]]]).success).toBe(false);
    });
});

describe('parseBody', () => {
    const schema = z.object({ foo: z.string() });

    it('returns data on valid JSON matching the schema', async () => {
        const req = new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ foo: 'bar' }) });
        const result = await parseBody(req, schema);
        expect('data' in result && result.data).toEqual({ foo: 'bar' });
    });

    it('returns a 400 NextResponse for malformed JSON', async () => {
        const req = new Request('http://localhost/x', { method: 'POST', body: '{not json' });
        const result = await parseBody(req, schema);
        expect('error' in result).toBe(true);
        if ('error' in result) expect(result.error.status).toBe(400);
    });

    it('returns a 400 NextResponse when the body fails schema validation', async () => {
        const req = new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ foo: 123 }) });
        const result = await parseBody(req, schema);
        expect('error' in result).toBe(true);
        if ('error' in result) expect(result.error.status).toBe(400);
    });

    it('returns a 413 for a body over the limit, and allows it where the route raises the limit (#304)', async () => {
        const body = JSON.stringify({ foo: 'x'.repeat(2 * 1024 * 1024) });
        const make = () => new Request('http://localhost/x', { method: 'POST', body });
        const rejected = await parseBody(make(), schema);
        expect('error' in rejected && rejected.error.status).toBe(413);
        expect('data' in await parseBody(make(), schema, 3 * 1024 * 1024)).toBe(true);
    });
});
