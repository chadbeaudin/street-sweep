import { StreetGraph } from './graph';
import { haversineM } from './geometry';
import type { OverpassResponse } from './types';

// Two parallel streets about 130 ft apart. Main St has long blocks, so the middle of its
// first block is closer to Back St's junction (11) than to either end of the block.
const LAT = 47.65, LON = -117.385;
const NODES: Record<number, [number, number]> = {
    1: [LAT, LON], 2: [LAT, LON + 0.002], 3: [LAT, LON + 0.004], 4: [LAT + 0.002, LON + 0.004],
    10: [LAT + 0.00035, LON - 0.001], 11: [LAT + 0.00035, LON + 0.001], 12: [LAT, LON - 0.001], 13: [LAT - 0.002, LON + 0.004],
};
const way = (id: number, nodes: number[], tags: Record<string, string> = {}) => ({ type: 'way' as const, id, nodes, tags: { highway: 'residential', ...tags } });
const build = (...ways: ReturnType<typeof way>[]) => {
    const g = new StreetGraph();
    g.buildFromOSM({
        version: 0.6, generator: 'test', osm3s: { timestamp_osm_base: '', copyright: '' },
        elements: [...Object.entries(NODES).map(([id, [lat, lon]]) => ({ type: 'node' as const, id: +id, lat, lon })), ...ways],
    } as OverpassResponse);
    return g;
};
const town = (backTags = {}) => build(way(100, [12, 1, 2, 3, 4]), way(101, [11, 10, 12], backTags), way(102, [3, 13]));
const lonLat = (id: number): [number, number] => [NODES[id][1], NODES[id][0]];
const mid: [number, number] = [LON + 0.001, LAT];
const point = ([lon, lat]: [number, number]) => ({ lat, lon });
const nodeOf = (p: { lat: number; lon: number }) => Object.keys(NODES).find(k => NODES[+k][0] === p.lat && NODES[+k][1] === p.lon);
const miles = (r: { lat: number; lon: number }[]) => r.slice(1).reduce((m, p, i) => m + haversineM(r[i].lat, r[i].lon, p.lat, p.lon), 0) / 1609.34;

const jumps = (g: StreetGraph, route: { lat: number; lon: number }[]) => route.slice(1).filter((p, i) => {
    const a = nodeOf(route[i]), b = nodeOf(p);
    return a && b && !g.graph.getLink(a, b) && !g.graph.getLink(b, a);
});

describe('a waypoint in the middle of a block (#361)', () => {
    beforeEach(() => { for (const k of ['log', 'warn', 'error'] as const) jest.spyOn(console, k).mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    test('a route starting there does not begin on the parallel street', () => {
        const route = town().solveCPP(point(mid), point(lonLat(4)), [mid, lonLat(2), lonLat(3), lonLat(4)]);
        expect(route.map(nodeOf)).not.toContain('11');
        expect(route.map(nodeOf).slice(-3)).toEqual(['2', '3', '4']);
    });

    test('a route passing through it rides straight past', () => {
        const manual = [lonLat(1), mid, mid, lonLat(2), lonLat(3), lonLat(4)];
        for (const g of [town(), town({ oneway: 'yes' })]) {
            const route = g.solveCPP(point(lonLat(1)), point(lonLat(4)), manual);
            expect(route.map(nodeOf).filter(Boolean)).toEqual(['1', '2', '3', '4']);
            expect(route).toContainEqual(point(mid));
            expect(miles(route)).toBeCloseTo(miles(manual.map(point)), 5);
        }
    });
});

describe('a route that starts or ends partway along a block (#364)', () => {
    beforeEach(() => { for (const k of ['log', 'warn', 'error'] as const) jest.spyOn(console, k).mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());
    const along = (a: number, b: number, t: number): [number, number] => [NODES[a][1] + (NODES[b][1] - NODES[a][1]) * t, NODES[a][0] + (NODES[b][0] - NODES[a][0]) * t];

    test.each([0.2, 0.8])('it starts and ends exactly there (%d of the way)', t => {
        const start = along(1, 2, t), end = along(3, 4, t);
        const manual = [start, lonLat(2), lonLat(3), end];
        const route = town().solveCPP(point(start), point(end), manual);
        expect(route[0].lon).toBeCloseTo(start[0], 6);
        expect(route[route.length - 1].lat).toBeCloseTo(end[1], 6);
        expect(miles(route)).toBeCloseTo(miles(manual.map(point)), 4);
    });

    test('a point partway along a block is reached before turning back, and not overshot (#377)', () => {
        const turn = along(1, 2, 0.3);
        const manual = [lonLat(12), lonLat(1), turn, turn, lonLat(1), lonLat(12), lonLat(10)];
        const route = town().solveCPP(point(lonLat(12)), point(lonLat(10)), manual);
        expect(route).toContainEqual(point(turn));
        expect(miles(route)).toBeCloseTo(miles(manual.map(point)), 4);
    });

    test('points are visited in the order they were placed, even when another order is shorter (#377)', () => {
        const stops = [1, 3, 4, 3, 13, 3, 2, 1, 12].map(lonLat);
        const route = town().solveCPP(point(stops[0]), point(lonLat(12)), stops);
        expect(route.map(nodeOf)).toEqual(['1', '2', '3', '4', '3', '13', '3', '2', '1', '12']);
    });

    test('a street ridden twice on purpose stays ridden twice', () => {
        const loop = [1, 2, 1, 2, 3].map(lonLat);
        expect(town().solveCPP(point(loop[0]), point(lonLat(3)), loop).map(nodeOf)).toEqual(['1', '2', '1', '2', '3']);
    });

    test('a leg with no route of its own is filled in along streets', () => {
        const route = town().solveCPP(point(lonLat(10)), point(lonLat(4)), [lonLat(10), lonLat(4)]);
        expect(route.map(nodeOf)).toEqual(['10', '12', '1', '2', '3', '4']);
        expect(jumps(town(), route)).toEqual([]);
    });

    test('a route within one block is returned as drawn', () => {
        const a = along(1, 2, 0.3), b = along(1, 2, 0.7);
        expect(town().solveCPP(point(a), point(b), [a, b])).toEqual([point(a), point(b)]);
    });
});

describe('one-way streets between unmatched corners (#361)', () => {
    test('corners only connected in one direction are still paired', () => {
        const g = new StreetGraph() as unknown as { matchOddNodes: (n: string[], d: Map<string, Map<string, number>>) => { matching: { u: string; v: string }[] } };
        const d = new Map(Object.entries({ a: { d: 1 }, b: {}, c: { b: 5 }, d: { a: 1 } }).map(([k, v]) => [k, new Map(Object.entries(v))]));
        const { matching } = g.matchOddNodes(['a', 'b', 'c', 'd'], d as Map<string, Map<string, number>>);
        expect(matching.map(m => `${m.u}${m.v}`).sort()).toEqual(['ad', 'cb']);
    });
});

describe('choosing which corner to arrive by', () => {
    beforeEach(() => { for (const k of ['log', 'warn', 'error'] as const) jest.spyOn(console, k).mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());
    // Block 1-2-3 along Main St, with a parallel street 4-5-6 to the north.
    const N: Record<number, [number, number]> = { 1: [0, 0], 2: [0, 0.002], 3: [0, 0.004], 4: [0.001, 0], 5: [0.001, 0.002], 6: [0.001, 0.004] };
    const grid = (options = {}) => {
        const g = new StreetGraph();
        const w = (id: number, nodes: number[], tags = {}) => ({ type: 'way' as const, id, nodes, tags: { highway: 'residential', ...tags } });
        g.buildFromOSM({ version: 0.6, generator: 'test', osm3s: { timestamp_osm_base: '', copyright: '' }, elements: [
            ...Object.entries(N).map(([id, [lat, lon]]) => ({ type: 'node' as const, id: +id, lat, lon })),
            w(1, [1, 2, 3]), w(2, [4, 5, 6]), w(3, [1, 4]), w(4, [2, 5]), w(5, [3, 6]),
        ] } as OverpassResponse, null, options);
        return g;
    };

    test('an avoided road is not used for the last block just because its first corner is nearer', () => {
        const g = grid({ avoidedRoads: [[[0, 0], [0, 0.002], [0, 0.004]]] });
        const from = g.findClosestPointOnEdge(0.0005, 0)!, to = g.findClosestPointOnEdge(0, 0.0039)!;
        const found = g.findPathBetweenSnaps(from, to, undefined)!;
        expect(found.targetId).toBe('3');
        expect(found.path.map(p => p.idNext)).toEqual(['5', '6', '3']);
    });

    test('the shorter way in total wins, counting the stretch from the corner', () => {
        const g = grid();
        const from = g.findClosestPointOnEdge(0, 0.0018)!, to = g.findClosestPointOnEdge(0.001, 0.0022)!;
        const found = g.findPathBetweenSnaps(from, to, undefined)!;
        expect([found.startId, found.targetId]).toEqual(['2', '5']);
    });

    test('a bike lane is still found when it is the better way', () => {
        const g = new StreetGraph();
        const at: Record<number, [number, number]> = { 1: [0, 0], 2: [0, 0.01], 3: [0.0016, 0.005] };
        g.buildFromOSM({ version: 0.6, generator: 'test', osm3s: { timestamp_osm_base: '', copyright: '' }, elements: [
            ...Object.entries(at).map(([id, [lat, lon]]) => ({ type: 'node' as const, id: +id, lat, lon })),
            { type: 'way' as const, id: 1, nodes: [1, 2], tags: { highway: 'residential' } },
            { type: 'way' as const, id: 2, nodes: [1, 3, 2], tags: { highway: 'cycleway' } },
        ] } as OverpassResponse);
        expect(g.findPath('1', '2').map(p => p.idNext)).toEqual(['3', '2']);
    });
});

describe('when the solver falls back to stitching edges together (#361)', () => {
    beforeEach(() => { for (const k of ['log', 'warn', 'error'] as const) jest.spyOn(console, k).mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    test('the route has no straight-line jumps and ends at the last waypoint', () => {
        const g = town();
        // One-way streets can leave junctions that no legal path pairs up.
        jest.spyOn(g as unknown as { matchOddNodes: () => unknown }, 'matchOddNodes')
            .mockReturnValue({ matching: [], totalWeight: 0, attempts: 1 });
        const everything = { north: LAT + 0.01, south: LAT - 0.01, west: LON - 0.01, east: LON + 0.01 };
        const route = g.solveCPP(point(lonLat(1)), point(lonLat(10)), undefined, [everything]);
        expect(route.length).toBeGreaterThan(5);
        expect(jumps(g, route)).toEqual([]);
        expect(nodeOf(route[route.length - 1])).toBe('10');
    });

    test('gaps between unconnected stops are filled along streets', () => {
        expect(town().fillTrailGaps(['1', '2', '4', '10'])).toEqual(['1', '2', '3', '4', '3', '2', '1', '12', '10']);
    });
});
