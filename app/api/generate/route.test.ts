// Tests for issue #14: stack traces must not appear in error responses.

const mockJson = jest.fn((data: any, init?: { status?: number }) => ({
    status: init?.status ?? 200,
    _data: data,
}));

jest.mock('next/server', () => ({ NextResponse: { json: mockJson } }));
jest.mock('@/lib/overpass', () => ({ fetchOSMData: jest.fn(), fetchOSMDataForRegions: jest.fn() }));
jest.mock('@/lib/graph', () => ({
    StreetGraph: { getCachedGraphAsync: jest.fn() },
    filterRiddenRoadsToBbox: jest.fn((riddenRoads: any) => riddenRoads ?? null),
}));
jest.mock('@/lib/elevation', () => ({ calculateElevationProfile: jest.fn() }));
jest.mock('@/lib/elevationFetch', () => ({ fetchElevationData: jest.fn() }));

import { POST } from './route';
import { fetchOSMData, fetchOSMDataForRegions } from '@/lib/overpass';
import { StreetGraph } from '@/lib/graph';
import { calculateElevationProfile } from '@/lib/elevation';
import { fetchElevationData } from '@/lib/elevationFetch';
import * as metrics from '@/lib/metrics';
import { resetRateLimits } from '@/lib/rateLimit';

beforeEach(() => resetRateLimits());

const mockedFetchOSM = fetchOSMData as jest.MockedFunction<typeof fetchOSMData>;
const mockedGetCachedGraph = StreetGraph.getCachedGraphAsync as jest.MockedFunction<typeof StreetGraph.getCachedGraphAsync>;
const mockedFetchElevation = fetchElevationData as jest.MockedFunction<typeof fetchElevationData>;
const mockedCalcElevationProfile = calculateElevationProfile as jest.MockedFunction<typeof calculateElevationProfile>;

const validBbox = { north: 39.03, south: 39.01, east: -104.69, west: -104.71 };

function makeRequest(body: any): Request {
    return new Request('http://localhost/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('POST /api/generate', () => {
    it('returns 400 for missing bbox', async () => {
        await POST(makeRequest({}));
        const [data, init] = mockJson.mock.calls[0];
        expect(init?.status).toBe(400);
        expect(data).toHaveProperty('error');
    });

    it('does not include stack trace when an internal error occurs', async () => {
        mockedFetchOSM.mockRejectedValueOnce(new Error('OSM fetch failed'));
        await POST(makeRequest({ bbox: validBbox }));
        const [data, init] = mockJson.mock.calls[0];
        expect(init?.status).toBe(500);
        expect(data).toHaveProperty('error');
        expect(data).not.toHaveProperty('trace');
        expect(data).not.toHaveProperty('stack');
    });

    it('gives its map budget back after a failure, so later requests are not left waiting (#304)', async () => {
        mockedFetchOSM.mockRejectedValue(new Error('OSM fetch failed'));
        const large = { north: 39.2, south: 38.8, east: -104.5, west: -104.9 };
        for (let i = 0; i < 3; i++) await POST(makeRequest({ bbox: large }));
        expect(mockedFetchOSM).toHaveBeenCalledTimes(3);
    });

    describe('when the view is too dense to route whole (#304)', () => {
        const dense = { elements: [{ type: 'way', id: 1, nodes: new Array(500_001).fill(1), tags: {} }] } as any;
        const nearby = { elements: [{ type: 'way', id: 2, nodes: [1, 2], tags: {} }] } as any;
        const wideView = { north: 39.2, south: 38.8, east: -104.5, west: -104.9 };

        it('routes points on just the streets along the way', async () => {
            mockedFetchOSM.mockResolvedValueOnce(dense);
            (fetchOSMDataForRegions as jest.Mock).mockResolvedValueOnce(nearby);
            await POST(makeRequest({ bbox: wideView, selectedPoints: [{ lat: 39.01, lon: -104.7 }, { lat: 39.02, lon: -104.7 }] }));
            expect(mockedGetCachedGraph.mock.calls[0][1]).toBe(nearby);
        });

        it('turns away a drawn area that is itself that dense', async () => {
            mockedFetchOSM.mockResolvedValueOnce(dense);
            (fetchOSMDataForRegions as jest.Mock).mockResolvedValueOnce(dense);
            await POST(makeRequest({ bbox: validBbox, selectionBoxes: [wideView] }));
            const [data, init] = mockJson.mock.calls[0];
            expect(init?.status).toBe(400);
            expect(data.error).toMatch(/area is too large/i);
            expect(mockedGetCachedGraph).not.toHaveBeenCalled();
        });
    });

    it('does not expose the internal error message (#196)', async () => {
        mockedFetchOSM.mockRejectedValueOnce(new Error('Connection refused'));
        await POST(makeRequest({ bbox: validBbox }));
        const [data] = mockJson.mock.calls[0];
        expect(data.error).toMatch(/Map data unavailable/);
        expect(JSON.stringify(data)).not.toContain('Connection refused');
        expect(data.degraded).toBe(true);
        expect(Object.keys(data)).toEqual(expect.arrayContaining(['error', 'degraded']));
    });

    it('fails fast with a specific message for point-to-point routing across a long distance, without calling fetchOSMData', async () => {
        // Two points ~70km apart (> 0.5° span), no drawn area — should be rejected before any OSM fetch.
        await POST(makeRequest({
            bbox: { north: 39.03, south: 39.01, east: -104.69, west: -104.71 },
            manualRoute: [[-104.70, 39.02], [-104.00, 39.70]],
        }));
        const [data, init] = mockJson.mock.calls[0];
        expect(init?.status).toBe(400);
        expect(data.error).toMatch(/too far apart/i);
        expect(mockedFetchOSM).not.toHaveBeenCalled();
    });

    it('does not fast-fail two nearby points just because the viewport bbox is huge', async () => {
        // Regression: the span check used to be computed from bufferedBbox, which
        // folds in the client's current map-viewport bbox alongside the points --
        // so a user zoomed out to a city/state view got rejected even though the
        // two points they actually clicked were only ~1km apart. The check must
        // look at the points/manualRoute extent only.
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        await POST(makeRequest({
            bbox: { north: 40.5, south: 38.5, east: -103.5, west: -105.5 }, // ~220km-wide viewport
            manualRoute: [[-104.710, 39.020], [-104.715, 39.025]], // two points ~0.6km apart
        }));
        expect(mockedFetchOSM).toHaveBeenCalled();
    });

    it('does not fetch a corridor out to a distant home start that a point route never visits', async () => {
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        await POST(makeRequest({
            bbox: { north: 39.3, south: 38.7, east: -104.4, west: -105.0 }, // zoomed out, as after a suggestion
            selectedPoints: [{ lat: 39.020, lon: -104.710 }, { lat: 39.025, lon: -104.715 }],
            manualRoute: [[-104.710, 39.020], [-104.715, 39.025]],
            startPoint: { lat: 39.5, lon: -104.0 }, // home, ~80km away
        }));
        expect(fetchOSMDataForRegions).not.toHaveBeenCalled();
        expect(mockedFetchOSM).toHaveBeenCalled();
    });

    it('rejects two points genuinely far apart even when the viewport bbox is small', async () => {
        // The inverse of the above: a tight viewport doesn't mask two points that
        // are actually ~96km apart -- the check must be based on the points, not bbox.
        await POST(makeRequest({
            bbox: { north: 39.03, south: 39.01, east: -104.69, west: -104.71 },
            manualRoute: [[-104.70, 39.02], [-104.00, 39.70]],
        }));
        const [data, init] = mockJson.mock.calls[0];
        expect(init?.status).toBe(400);
        expect(data.error).toMatch(/too far apart/i);
        expect(mockedFetchOSM).not.toHaveBeenCalled();
    });

    it('does not fast-fail a large drawn-area selection (only applies to pure point-to-point)', async () => {
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        await POST(makeRequest({
            bbox: { north: 39.03, south: 39.01, east: -104.69, west: -104.71 },
            selectionBoxes: [{ north: 39.30, south: 39.02, east: -104.40, west: -104.70 }],
        }));
        expect(mockedFetchOSM).toHaveBeenCalled();
    });

    it('does not pass the pre-area waypoint as endPoint for a lasso-only selection with no post-area point yet', async () => {
        // A lasso (selectionPolygons, no selectionBoxes) drawn right after a 2-point
        // route, with no waypoint added past it yet. combinedSelections only tracks
        // boxes, so a lasso-only selection previously fell through to "no area
        // selected" and defaulted endPoint to the last real waypoint (the point
        // just before the lasso) — sending the area's own coverage trail back at
        // its own entry point instead of sweeping away from it.
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        const solveCPPSpy = jest.fn().mockReturnValue([{ lat: 1, lon: 1 }]);
        mockedGetCachedGraph.mockResolvedValueOnce({ solveCPP: solveCPPSpy } as any);
        mockedFetchElevation.mockResolvedValueOnce({ elevations: [0], sampledCoords: [[1, 1]] } as any);
        mockedCalcElevationProfile.mockReturnValueOnce([{ distance: 0 } as any]);

        const selectedPoints = [
            { lat: 39.02, lon: -104.71 }, // A
            { lat: 39.025, lon: -104.705 }, // B — last real point, entry to the lasso
        ];
        await POST(makeRequest({
            bbox: validBbox,
            manualRoute: [[-104.71, 39.02], [-104.705, 39.025]],
            selectedPoints,
            preAreaPointCount: selectedPoints.length,
            selectionPolygons: [[[39.02, -104.71], [39.03, -104.71], [39.03, -104.69], [39.02, -104.69]]],
        }));

        expect(solveCPPSpy).toHaveBeenCalled();
        const endPointArg = solveCPPSpy.mock.calls[0][1];
        expect(endPointArg).toBeUndefined();
    });
});

describe('POST /api/generate metrics (#117)', () => {
    it('records the route kind, its region, solve time and length', async () => {
        const recorded = jest.spyOn(metrics, 'recordGeneratedRoute');
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        mockedGetCachedGraph.mockResolvedValueOnce({ solveCPP: jest.fn().mockReturnValue([{ lat: 39.02, lon: -104.7 }, { lat: 39.021, lon: -104.7 }]) } as any);
        mockedFetchElevation.mockResolvedValueOnce({ elevations: [0], sampledCoords: [[-104.7, 39.02]] } as any);
        mockedCalcElevationProfile.mockReturnValueOnce([{ distance: 7.5 } as any]);

        await POST(makeRequest({ bbox: validBbox, selectionBoxes: [{ north: 39.025, south: 39.015, east: -104.695, west: -104.705 }] }));

        expect(recorded).toHaveBeenCalledWith('area', expect.closeTo(39.02, 1), expect.closeTo(-104.7, 1), 7.5, expect.any(Number));
    });

    it('counts a point route rejected for spanning too far', async () => {
        const counted = jest.spyOn(metrics, 'incrementMetric');
        await POST(makeRequest({ bbox: validBbox, selectedPoints: [{ lat: 39.0, lon: -104.7 }, { lat: 40.5, lon: -104.7 }] }));
        expect(counted).toHaveBeenCalledWith('cpp.too_large.span');
    });

    it('counts an area rejected as too large', async () => {
        const counted = jest.spyOn(metrics, 'incrementMetric');
        mockedFetchOSM.mockResolvedValueOnce({ elements: [], skippedTooLarge: true } as any);
        await POST(makeRequest({ bbox: validBbox, selectionBoxes: [{ north: 39.6, south: 39.0, east: -104.0, west: -104.7 }] }));
        expect(counted).toHaveBeenCalledWith('cpp.too_large.area');
    });
});

describe('POST /api/generate draw order (#52)', () => {
    const boxA = { north: 39.022, south: 39.018, east: -104.702, west: -104.706 };
    const boxB = { north: 39.028, south: 39.024, east: -104.692, west: -104.696 };
    const selectedPoints = [{ lat: 39.02, lon: -104.71 }, { lat: 39.023, lon: -104.70 }, { lat: 39.03, lon: -104.69 }];
    const graphMock = () => {
        const graph = {
            solveCPP: jest.fn().mockReturnValue([{ lat: 39.02, lon: -104.7 }]),
            solveOrderedLegsAsync: jest.fn().mockResolvedValue([{ lat: 39.02, lon: -104.7 }]),
        };
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        mockedGetCachedGraph.mockResolvedValueOnce(graph as any);
        mockedFetchElevation.mockResolvedValueOnce({ elevations: [0], sampledCoords: [[-104.7, 39.02]] } as any);
        mockedCalcElevationProfile.mockReturnValueOnce([{ distance: 1 } as any]);
        return graph;
    };
    const body = { bbox: validBbox, selectedPoints, selectionBoxes: [boxA, boxB], manualSegments: [[], []], preAreaPointCount: 1 };

    it('rides areas in the order drawn when waypoints were placed between them', async () => {
        const graph = graphMock();
        await POST(makeRequest({ ...body, areaAnchors: { boxes: [1, 2], polygons: [] } }));

        expect(graph.solveCPP).not.toHaveBeenCalled();
        const [legs] = graph.solveOrderedLegsAsync.mock.calls[0];
        expect(legs).toHaveLength(2);
        expect(legs[0]).toMatchObject({ approachStart: selectedPoints[0], boxes: [boxA], endPoint: selectedPoints[1] });
        expect(legs[1]).toMatchObject({ approachStart: selectedPoints[1], boxes: [boxB], endPoint: selectedPoints[2] });
    });

    it('sweeps areas drawn back to back together', async () => {
        const graph = graphMock();
        await POST(makeRequest({ ...body, areaAnchors: { boxes: [1, 1], polygons: [] } }));
        const [legs] = graph.solveOrderedLegsAsync.mock.calls[0];
        expect(legs).toHaveLength(1);
        expect(legs[0]).toMatchObject({ approachStart: selectedPoints[0], boxes: [boxA, boxB], endPoint: selectedPoints[2] });
    });

    it('rides from a single point, or from home, to the area (#377)', async () => {
        const areaAnchors = { boxes: [1], polygons: [] };
        const fromPoint = graphMock();
        await POST(makeRequest({ bbox: validBbox, selectedPoints: [selectedPoints[0]], selectionBoxes: [boxA], areaAnchors }));
        expect(fromPoint.solveOrderedLegsAsync.mock.calls[0][0][0]).toMatchObject({ approachStart: selectedPoints[0], boxes: [boxA] });

        const home = { lat: 39.015, lon: -104.71 };
        const fromHome = graphMock();
        await POST(makeRequest({ bbox: validBbox, selectedPoints: [], startPoint: home, selectionBoxes: [boxA], areaAnchors: { boxes: [0], polygons: [] } }));
        expect(fromHome.solveOrderedLegsAsync.mock.calls[0][0][0]).toMatchObject({ approachStart: home, boxes: [boxA] });
    });

    it('says when there is nothing left to ride and nowhere to go (#381)', async () => {
        for (const circuit of [[], [{ lat: 39.02, lon: -104.71 }]]) {
            graphMock().solveOrderedLegsAsync.mockResolvedValue(circuit);
            await POST(makeRequest({ bbox: validBbox, selectedPoints: [selectedPoints[0]], selectionBoxes: [boxA], areaAnchors: { boxes: [1], polygons: [] } }));
            expect(mockJson).toHaveBeenLastCalledWith(expect.objectContaining({ features: [], nothingToRide: true }));
        }
        mockedFetchElevation.mockReset();
        mockedCalcElevationProfile.mockReset();
    });

    it('says when only the last area had nothing left to ride (#381)', async () => {
        const graph = graphMock();
        graph.solveOrderedLegsAsync.mockImplementation(async (legs: unknown[], _r: number, _b: number, _p: number, ridden: Set<unknown>) => { ridden.add(legs[1]); return [selectedPoints[0], selectedPoints[1]]; });
        const areaAnchors = { boxes: [1, 2], polygons: [] };
        await POST(makeRequest({ ...body, selectedPoints: selectedPoints.slice(0, 2), areaAnchors }));
        expect(mockJson.mock.lastCall![0].lastAreaRidden).toBe(true);

        const first = graphMock();
        first.solveOrderedLegsAsync.mockImplementation(async (legs: unknown[], _r: number, _b: number, _p: number, ridden: Set<unknown>) => { ridden.add(legs[0]); return [selectedPoints[0], selectedPoints[1]]; });
        await POST(makeRequest({ ...body, areaAnchors }));
        expect(mockJson.mock.lastCall![0].features).toHaveLength(1);
        expect(mockJson.mock.lastCall![0].lastAreaRidden).toBeUndefined();
    });

    it('only sweeps an area with nowhere to come from', async () => {
        const graph = graphMock();
        await POST(makeRequest({ bbox: validBbox, selectedPoints: [], selectionBoxes: [boxA], areaAnchors: { boxes: [0], polygons: [] } }));
        expect(graph.solveCPP).toHaveBeenCalled();
        expect(graph.solveOrderedLegsAsync).not.toHaveBeenCalled();
    });

    it('keeps the single pass for a request without draw order (an older open tab)', async () => {
        const graph = graphMock();
        await POST(makeRequest({ bbox: validBbox, selectedPoints, selectionBoxes: [boxA, boxB], preAreaPointCount: 1 }));
        expect(graph.solveCPP).toHaveBeenCalled();
        expect(graph.solveOrderedLegsAsync).not.toHaveBeenCalled();
    });

    it('falls back to the single pass when the anchors do not match the areas sent', async () => {
        const graph = graphMock();
        await POST(makeRequest({ ...body, areaAnchors: { boxes: [1], polygons: [] } }));
        expect(graph.solveCPP).toHaveBeenCalled();
        expect(graph.solveOrderedLegsAsync).not.toHaveBeenCalled();
    });

    it('rejects malformed draw order', async () => {
        mockJson.mockClear();
        await POST(makeRequest({ ...body, areaAnchors: { boxes: [-1, 2.5], polygons: [] } }));
        expect(mockJson.mock.calls[0][1]?.status).toBe(400);
    });
});

describe('POST /api/generate imported route (#35)', () => {
    const track: [number, number][] = [[-104.705, 39.02], [-104.7, 39.02], [-104.695, 39.02]];
    const graphMock = () => {
        const graph = {
            solveCPP: jest.fn().mockReturnValue([{ lat: 39.02, lon: -104.7 }]),
            optimizeAlongPathAsync: jest.fn().mockResolvedValue([{ lat: 39.02, lon: -104.7 }]),
        };
        mockedFetchOSM.mockResolvedValueOnce({ elements: [{ type: 'node', id: 1 }] } as any);
        mockedGetCachedGraph.mockResolvedValueOnce(graph as any);
        mockedFetchElevation.mockResolvedValueOnce({ elevations: [0], sampledCoords: [[-104.7, 39.02]] } as any);
        mockedCalcElevationProfile.mockReturnValueOnce([{ distance: 1 } as any]);
        return graph;
    };

    it('re-routes the imported track within the detour tolerance instead of solving a point route', async () => {
        const graph = graphMock();
        await POST(makeRequest({ bbox: validBbox, importedRoute: track, detourToleranceM: 250, routingOptions: { riddenPenalty: 8 } }));
        expect(graph.optimizeAlongPathAsync).toHaveBeenCalledWith(track, 250, 8);
        expect(graph.solveCPP).not.toHaveBeenCalled();
    });

    it('defaults the detour tolerance to 100 m', async () => {
        const graph = graphMock();
        await POST(makeRequest({ bbox: validBbox, importedRoute: track }));
        expect(graph.optimizeAlongPathAsync).toHaveBeenCalledWith(track, 100, 15);
    });

    it('rejects a detour tolerance beyond the slider', async () => {
        mockJson.mockClear();
        await POST(makeRequest({ bbox: validBbox, importedRoute: track, detourToleranceM: 5000 }));
        expect(mockJson.mock.calls[0][1]?.status).toBe(400);
    });

    it('rejects an oversized selectionBox before fetching OSM (#252)', async () => {
        mockJson.mockClear();
        mockedFetchOSM.mockClear();
        await POST(makeRequest({
            bbox: validBbox,
            selectionBoxes: [{ south: 0, north: 50, west: 0, east: 50 }],
        }));
        expect(mockJson.mock.calls[0][1]?.status).toBe(400);
        expect(mockedFetchOSM).not.toHaveBeenCalled();
    });

    it('rejects empty selectionPolygons and out-of-range bbox (#252)', async () => {
        mockJson.mockClear();
        await POST(makeRequest({ bbox: validBbox, selectionPolygons: [[]] }));
        expect(mockJson.mock.calls[0][1]?.status).toBe(400);

        mockJson.mockClear();
        await POST(makeRequest({ bbox: { north: 120, south: 0, east: 1, west: 0 } }));
        expect(mockJson.mock.calls[0][1]?.status).toBe(400);
    });

    it('rejects an importedRoute spanning over 55km (#252)', async () => {
        mockJson.mockClear();
        mockedFetchOSM.mockClear();
        await POST(makeRequest({
            bbox: validBbox,
            importedRoute: [[-104.7, 39.0], [-104.0, 39.7]],
        }));
        expect(mockJson.mock.calls[0][1]?.status).toBe(400);
        expect(mockedFetchOSM).not.toHaveBeenCalled();
    });
});
