import { StreetGraph } from './graph';
import { OverpassResponse } from './types';

// A grid big enough that building it takes well over one 50 ms slice.
function bigGrid(n: number): OverpassResponse {
    const ways: unknown[] = [];
    const id = (i: number, j: number) => 1 + i * n + j;
    const coord = (i: number, j: number) => ({ lat: 47.6 + i * 0.0005, lon: -117.4 + j * 0.0007 });
    let w = 1;
    for (let i = 0; i < n; i++) {
        const cells = Array.from({ length: n }, (_, j) => [i, j] as const);
        ways.push({ type: 'way', id: w++, nodes: cells.map(([a, b]) => id(a, b)), geometry: cells.map(([a, b]) => coord(a, b)), tags: { highway: 'residential' } });
        const col = Array.from({ length: n }, (_, k) => [k, i] as const);
        ways.push({ type: 'way', id: w++, nodes: col.map(([a, b]) => id(a, b)), geometry: col.map(([a, b]) => coord(a, b)), tags: { highway: 'residential' } });
    }
    return { version: 0.6, generator: 'test', osm3s: { timestamp_osm_base: '', copyright: '' }, elements: ways } as OverpassResponse;
}

describe('buildFromOSMAsync (#216)', () => {
    it('builds the same graph as the synchronous build', async () => {
        const data = bigGrid(30);
        const sync = new StreetGraph();
        sync.buildFromOSM(data);
        const async = new StreetGraph();
        await async.buildFromOSMAsync(data);
        expect(async.graph.getNodesCount()).toBe(sync.graph.getNodesCount());
        expect(async.graph.getLinksCount()).toBe(sync.graph.getLinksCount());
    });

    it('lets other requests run while a large graph builds', async () => {
        const data = bigGrid(220);
        const events: string[] = [];
        const ticker = setInterval(() => events.push('other work'), 10);
        const g = new StreetGraph();
        await g.buildFromOSMAsync(data);
        events.push('built');
        clearInterval(ticker);
        expect(events.indexOf('other work')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('other work')).toBeLessThan(events.indexOf('built'));
    });

    it('getCachedGraphAsync builds once and then serves the cached graph', async () => {
        const data = bigGrid(10);
        const bbox = { south: 47.6, west: -117.4, north: 47.61, east: -117.39 };
        const first = await StreetGraph.getCachedGraphAsync(bbox, data);
        expect(await StreetGraph.getCachedGraphAsync(bbox, data)).toBe(first);
        expect(StreetGraph.getCachedGraph(bbox, data)).toBe(first);
    });
});

describe('solveCPPAsync (#255)', () => {
    it('produces the exact same route as synchronous solveCPP', async () => {
        const data = bigGrid(6);
        const g = new StreetGraph();
        g.buildFromOSM(data);
        const start = { lat: 47.6, lon: -117.4 };
        const syncRoute = g.solveCPP(start);
        const asyncRoute = await g.solveCPPAsync(start);
        expect(asyncRoute).toEqual(syncRoute);
        expect(asyncRoute.length).toBeGreaterThan(1);
    });
});

describe('mixed, ordered and imported routes (#306)', () => {
    const start = { lat: 47.6, lon: -117.4 };
    const end = { lat: 47.6245, lon: -117.3657 };
    const box = { south: 47.6049, north: 47.6201, west: -117.3951, east: -117.3749 };
    const solvers = {
        'point, area, point': {
            sync: (g: StreetGraph) => g.solveCPP(start, end, [[start.lon, start.lat], [end.lon, end.lat]], [box]),
            async: (g: StreetGraph) => g.solveCPPAsync(start, end, [[start.lon, start.lat], [end.lon, end.lat]], [box]),
        },
        'ordered areas': {
            sync: (g: StreetGraph) => g.solveOrderedLegs([{ approachStart: start, approachRoute: [], endPoint: end, exitRoute: [], boxes: [box], polygons: [] }]),
            async: (g: StreetGraph) => g.solveOrderedLegsAsync([{ approachStart: start, approachRoute: [], endPoint: end, exitRoute: [], boxes: [box], polygons: [] }]),
        },
        'imported route': {
            sync: (g: StreetGraph) => g.optimizeAlongPath([[start.lon, start.lat], [end.lon, end.lat]], 200),
            async: (g: StreetGraph) => g.optimizeAlongPathAsync([[start.lon, start.lat], [end.lon, end.lat]], 200),
        },
    };
    const g = new StreetGraph();
    beforeAll(() => { g.buildFromOSM(bigGrid(50)); });

    it.each(Object.entries(solvers))('%s: the pausing solver gives the exact same route', async (_, { sync, async }) => {
        const route = sync(g);
        expect(route.length).toBeGreaterThan(10);
        expect(await async(g)).toEqual(route);
    });

    it('lets other requests run while a point, area, point route solves', async () => {
        let ticks = 0;
        const ticker = setInterval(() => ticks++, 5);
        await solvers['point, area, point'].async(g);
        clearInterval(ticker);
        expect(ticks).toBeGreaterThan(0);
    });

    it('rules out an unconnected cluster of streets near the exit in one go, not one search each', () => {
        const island = { type: 'way', id: 9999, tags: { highway: 'residential' } };
        // South of the grid, so the nearby-street scan meets these before any connected street.
        const at = (i: number) => ({ lat: 47.5985 - i * 0.0001, lon: end.lon });
        const nodes = Array.from({ length: 25 }, (_, i) => 90_000 + i);
        const data = bigGrid(50);
        const separate = new StreetGraph();
        separate.buildFromOSM({ ...data, elements: [...data.elements, { ...island, nodes, geometry: nodes.map((_, i) => at(i)) }] } as OverpassResponse);
        const exit = at(2);
        const searches = jest.spyOn(separate, 'findClosestTargetCapped');

        const route = separate.solveOrderedLegs([{ approachStart: start, approachRoute: [], endPoint: exit, exitRoute: [], boxes: [box], polygons: [] }]);
        expect(route.length).toBeGreaterThan(10);
        expect(searches.mock.calls.filter(([, targets]) => [...targets].some(id => Number(id) >= 90_000)).length).toBeLessThanOrEqual(2);
        expect(searches.mock.results.some(r => r.value?.path.length > 0)).toBe(true);
    });
});
