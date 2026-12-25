import { NextRequest } from 'next/server';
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
    NextRequest: jest.fn(),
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

function makeReq(body: unknown): NextRequest {
    return new Request('http://localhost/api/step', { method: 'POST', body: JSON.stringify(body) }) as unknown as NextRequest;
}

function makeMockGraph(overrides: Partial<Record<string, any>> = {}) {
    const nodes = new Map<string, { data: { lat: number; lon: number } }>([
        ['n1', { data: { lat: 47.600, lon: -117.400 } }],
        ['n2', { data: { lat: 47.601, lon: -117.400 } }],
        ['n3', { data: { lat: 47.602, lon: -117.400 } }],
    ]);
    const links = new Set(['n1->n2', 'n2->n1', 'n2->n3', 'n3->n2']);
    return {
        graph: {
            getNodeCount: () => nodes.size,
            getNode: (id: string) => nodes.get(id),
            getLink: (a: string, b: string) => (links.has(`${a}->${b}`) ? { fromId: a, toId: b } : undefined),
        },
        getTraversalPenalties: jest.fn().mockReturnValue(new Map<string, number>()),
        buildRiddenPenaltyMap: jest.fn().mockReturnValue(new Map<string, number>()),
        findClosestPointOnEdge: jest.fn(),
        findClosestTargetCapped: jest.fn(),
        findClosestReachablePointOnEdge: jest.fn(),
        ...overrides,
    };
}

const VALID_BBOX = { south: 47.59, west: -117.41, north: 47.61, east: -117.39 };

describe('POST /api/step', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(StreetGraph, 'findCachedGraphCovering').mockReturnValue(null);
        jest.spyOn(StreetGraph, 'getCachedGraphAsync').mockResolvedValue(makeMockGraph() as unknown as StreetGraph);
        (fetchOSMData as jest.Mock).mockResolvedValue({ elements: [] });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('returns 400 on invalid request body', async () => {
        const res = await POST(makeReq({ point: { lat: 999, lon: 0 }, bbox: VALID_BBOX }));
        expect(res.status).toBe(400);
    });

    it('returns 404 when the clicked point cannot snap to any road', async () => {
        const mockGraph = makeMockGraph({ findClosestPointOnEdge: jest.fn().mockReturnValue(null) });
        (StreetGraph.getCachedGraphAsync as jest.Mock).mockResolvedValue(mockGraph);

        const res = await POST(makeReq({
            point: { lat: 47.6005, lon: -117.400 },
            bbox: VALID_BBOX,
        }));
        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.error).toMatch(/Could not snap point/);
    });

    it('reuses a cached covering graph without calling fetchOSMData', async () => {
        const mockGraph = makeMockGraph({
            findClosestPointOnEdge: jest.fn().mockReturnValue({
                lat: 47.6005, lon: -117.4, u: 'n1', v: 'n2', t: 0.5,
            }),
        });
        (StreetGraph.findCachedGraphCovering as jest.Mock).mockReturnValue(mockGraph);

        const res = await POST(makeReq({
            point: { lat: 47.6005, lon: -117.4 },
            bbox: VALID_BBOX,
        }));
        expect(res.status).toBe(200);
        expect(fetchOSMData).not.toHaveBeenCalled();
        const body = await res.json();
        expect(body.snappedPoint).toEqual({ lat: 47.6005, lon: -117.4 });
        expect(body.path).toEqual([]);
    });

    it('loads only the streets around the clicks when the view is too dense to route whole (#304)', async () => {
        const dense = { elements: [{ type: 'way', id: 1, nodes: new Array(500_001).fill(1), tags: {} }] };
        const nearby = { elements: [{ type: 'way', id: 2, nodes: [1, 2], tags: {} }] };
        (fetchOSMData as jest.Mock).mockResolvedValueOnce(dense).mockResolvedValueOnce(nearby);
        await POST(makeReq({ point: { lat: 47.6, lon: -117.4 }, bbox: { south: 47.45, west: -117.55, north: 47.75, east: -117.25 } }));

        const [wide, tight] = (fetchOSMData as jest.Mock).mock.calls.map(([b]) => b);
        expect(wide.north - wide.south).toBeGreaterThan(0.3);
        expect(tight.north - tight.south).toBeLessThan(0.1);
        const [builtBbox, builtFrom] = (StreetGraph.getCachedGraphAsync as jest.Mock).mock.calls[0];
        expect(builtBbox).toEqual(tight);
        expect(builtFrom).toBe(nearby);
    });

    it('combines manualRoute traversal penalties with ridden penalties during pathfinding', async () => {
        const findClosestPointOnEdge = jest.fn()
            .mockReturnValueOnce({ lat: 47.6015, lon: -117.4, u: 'n2', v: 'n3', t: 0.5 })
            .mockReturnValueOnce({ lat: 47.6005, lon: -117.4, u: 'n1', v: 'n2', t: 0.5 });
        const findClosestTargetCapped = jest.fn().mockReturnValue({
            targetId: 'n2',
            path: [{ id: 'n2', idNext: 'n2', weight: 0 }],
        });
        const mockGraph = makeMockGraph({
            getTraversalPenalties: jest.fn().mockReturnValue(new Map([['n1->n2', 5]])),
            buildRiddenPenaltyMap: jest.fn().mockReturnValue(new Map([['n1->n2', 4], ['n2->n3', 4]])),
            findClosestPointOnEdge,
            findClosestTargetCapped,
        });
        (StreetGraph.findCachedGraphCovering as jest.Mock).mockReturnValue(mockGraph);

        const res = await POST(makeReq({
            point: { lat: 47.6015, lon: -117.4 },
            lastPoint: { lat: 47.6005, lon: -117.4 },
            bbox: VALID_BBOX,
            manualRoute: [[[-117.4, 47.6], [-117.4, 47.601]]],
            routingOptions: { pointRoutePenalty: 4 },
        }));

        expect(res.status).toBe(200);
        expect(findClosestTargetCapped).toHaveBeenCalled();
        const passedPenalties = findClosestTargetCapped.mock.calls[0][2] as Map<string, number>;
        expect(passedPenalties.get('n1->n2')).toBe(20);
        expect(passedPenalties.get('n2->n3')).toBe(4);
        const body = await res.json();
        expect(body.path.length).toBeGreaterThan(0);
    });

    it('falls back to the closest reachable edge when the initial snap is disconnected', async () => {
        const disconnectedSnap = { lat: 47.6019, lon: -117.4, u: 'n2', v: 'n3', t: 0.9 };
        const reachableSnap = { lat: 47.6008, lon: -117.4, u: 'n1', v: 'n2', t: 0.8 };
        const findClosestPointOnEdge = jest.fn()
            .mockReturnValueOnce(disconnectedSnap)
            .mockReturnValueOnce({ lat: 47.6002, lon: -117.4, u: 'n1', v: 'n2', t: 0.2 });
        const findClosestTargetCapped = jest.fn()
            .mockReturnValueOnce(null)
            .mockReturnValueOnce(null)
            .mockReturnValueOnce({ targetId: 'n2', path: [{ id: 'n1', idNext: 'n2', weight: 100 }] });
        const mockGraph = makeMockGraph({
            findClosestPointOnEdge,
            findClosestTargetCapped,
            findClosestReachablePointOnEdge: jest.fn().mockReturnValue(reachableSnap),
        });
        (StreetGraph.findCachedGraphCovering as jest.Mock).mockReturnValue(mockGraph);

        const res = await POST(makeReq({
            point: { lat: 47.6019, lon: -117.4 },
            lastPoint: { lat: 47.6002, lon: -117.4 },
            bbox: VALID_BBOX,
        }));

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.snappedPoint).toEqual({ lat: reachableSnap.lat, lon: reachableSnap.lon });
        expect(body.path.length).toBeGreaterThan(0);
    });
});
