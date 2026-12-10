import { POST } from './route';
import { fetchOSMData } from '@/lib/overpass';
import { StreetGraph } from '@/lib/graph';

jest.mock('next/server', () => ({
    NextResponse: {
        json: (data: unknown, init?: { status?: number }) => ({
            status: init?.status ?? 200,
            json: async () => data,
        }),
    },
}));

jest.mock('@/lib/overpass', () => ({
    fetchOSMData: jest.fn(),
}));

jest.mock('@/lib/rateLimit', () => ({
    withRateLimit: (_name: string, fn: any) => fn,
}));

jest.mock('@/lib/metrics', () => ({
    withApiMetrics: (_method: string, _route: string, fn: any) => fn,
}));

function makeReq(body: unknown): Request {
    return {
        json: async () => body,
        headers: new Headers(),
    } as unknown as Request;
}

const VALID_BBOX = { south: 47.59, west: -117.41, north: 47.61, east: -117.39 };

describe('POST /api/path', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (fetchOSMData as jest.Mock).mockResolvedValue({ elements: [] });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('returns 400 when start or end coordinates are invalid', async () => {
        const res = await POST(makeReq({
            start: { lat: 200, lon: -117.4 },
            end: { lat: 47.6, lon: -117.4 },
            bbox: VALID_BBOX,
        }));
        expect(res.status).toBe(400);
    });

    it('returns 404 when no nearby roads exist for start or end', async () => {
        jest.spyOn(StreetGraph, 'getCachedGraphAsync').mockResolvedValue({
            findClosestNode: jest.fn().mockReturnValue(null),
        } as unknown as StreetGraph);

        const res = await POST(makeReq({
            start: { lat: 47.6, lon: -117.4 },
            end: { lat: 47.601, lon: -117.4 },
            bbox: VALID_BBOX,
        }));
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.error).toBe('Could not find nearby roads');
    });

    it('returns ordered [lon, lat] coordinates for a valid path', async () => {
        const nodes = new Map([
            ['n1', { data: { lat: 47.600, lon: -117.400 } }],
            ['n2', { data: { lat: 47.601, lon: -117.400 } }],
            ['n3', { data: { lat: 47.602, lon: -117.401 } }],
        ]);
        jest.spyOn(StreetGraph, 'getCachedGraphAsync').mockResolvedValue({
            findClosestNode: jest.fn().mockReturnValueOnce('n1').mockReturnValueOnce('n3'),
            findPath: jest.fn().mockReturnValue([
                { id: 'n1', idNext: 'n2', weight: 100 },
                { id: 'n2', idNext: 'n3', weight: 120 },
            ]),
            graph: { getNode: (id: string) => nodes.get(id) },
        } as unknown as StreetGraph);

        const res = await POST(makeReq({
            start: { lat: 47.600, lon: -117.400 },
            end: { lat: 47.602, lon: -117.401 },
            bbox: VALID_BBOX,
        }));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.coordinates).toEqual([
            [-117.400, 47.600],
            [-117.400, 47.601],
            [-117.401, 47.602],
        ]);
    });
});
