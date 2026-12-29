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
            expect(route.map(nodeOf)).toEqual(['1', '2', '3', '4']);
            expect(miles(route)).toBeCloseTo(miles(manual.map(point)), 5);
        }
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
        // Out to 4 with a side trip to 13, then back past the start and up Back St.
        const manual = [1, 2, 3, 13, 3, 4, 3, 2, 1, 12, 10].map(lonLat);
        const route = g.solveCPP(point(manual[0]), point(lonLat(10)), manual);
        expect(route.length).toBeGreaterThan(5);
        expect(jumps(g, route)).toEqual([]);
        expect(nodeOf(route[route.length - 1])).toBe('10');
    });

    test('gaps between unconnected stops are filled along streets', () => {
        expect(town().fillTrailGaps(['1', '2', '4', '10'])).toEqual(['1', '2', '3', '4', '3', '2', '1', '12', '10']);
    });
});
