import fs from 'fs';
import { StreetGraph } from './graph';
import { checkRoute, type LatLon, type Way } from '../e2e/coverage';
import type { AreaLeg } from './areaLegs';
import type { OverpassResponse } from './types';

// Areas over real Spokane streets where some are ridden already: the unridden ones must all be ridden,
// without going back over covered streets more than it takes (#379).
const osm = JSON.parse(fs.readFileSync('e2e/fixtures/osm.json', 'utf8')) as OverpassResponse;
const ways = (osm.elements as unknown as Way[]).filter(w => w.geometry);
const streets = ways.filter(w => /^(residential|tertiary|unclassified|secondary|primary)$/.test(w.tags.highway ?? ''));

// The same areas and ridden streets every run.
function* areas(count: number) {
    let state = 1;
    const random = () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
    for (let n = 0; n < count; n++) {
        const share = [0.2, 0.4, 0.6, 0.8][n % 4];
        const ridden = new Set(streets.filter(() => random() < share));
        const lat = 47.6546 + random() * 0.0028, lon = -117.3885 + random() * 0.0115, h = 0.0008 + random() * 0.0014, w = 0.0015 + random() * 0.004;
        const start = { lat: 47.6546 + random() * 0.0028, lon: -117.3895 + random() * 0.0135 };
        yield { n, ridden, box: { north: lat + h, south: lat - h, east: lon + w, west: lon - w }, start: n % 3 === 0 ? undefined : start, lasso: n % 2 === 1 };
    }
}

describe('areas with some streets ridden already', () => {
    beforeEach(() => { for (const k of ['log', 'warn', 'error'] as const) jest.spyOn(console, k).mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    test('every unridden street is ridden, with no needless riding on covered ones', () => {
        const problems: string[] = [];
        for (const { n, ridden, box, start, lasso } of areas(24)) {
            const graph = new StreetGraph();
            graph.buildFromOSM(osm, [...ridden].map(w => w.geometry.map(p => [p.lat, p.lon] as [number, number])));
            const outline: [number, number][] = [[box.north, box.west], [box.north, box.east], [box.south, box.east], [box.south, box.west]];
            const route: LatLon[] = graph.solveOrderedLegs([{ approachStart: start, approachRoute: [], exitRoute: [], boxes: lasso ? [] : [box], polygons: lasso ? [outline] : [] }]);
            const { missed, needless } = checkRoute({
                ways, route, ridden: [...ridden].map(w => w.geometry),
                isInArea: p => p.lat < box.north && p.lat > box.south && p.lon < box.east && p.lon > box.west,
            });
            if (missed.length > 0) problems.push(`area ${n} misses ${missed.join(', ')}`);
            if (needless.meters > 150) problems.push(`area ${n} rides ${Math.round(needless.meters)} m for nothing between ${needless.from} and ${needless.to}`);
        }
        expect(problems).toEqual([]);
    });

    test('a street ridden from end to end counts as ridden all the way, short pieces at the corners too', () => {
        let ridden = 0, total = 0;
        for (const street of streets.filter(w => w.geometry.length > 2)) {
            // Rounded like a Strava ride, so it doesn't pass exactly through the map's own points.
            const ride = street.geometry.map(p => [+p.lat.toFixed(5), +p.lon.toFixed(5)] as [number, number]);
            const graph = new StreetGraph();
            graph.buildFromOSM({ ...osm, elements: [street] } as unknown as OverpassResponse, [ride]);
            graph.graph.forEachLink(link => { total += link.data.weight; if (link.data.isRidden) ridden += link.data.weight; });
        }
        expect(ridden / total).toBeGreaterThan(0.99);
    });
});

describe('an area with nothing left to ride (#381)', () => {
    beforeEach(() => { for (const k of ['log', 'warn', 'error'] as const) jest.spyOn(console, k).mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    // Main St runs 1-2-3 with blocks of about 1,100 ft, all ridden. A second way from 1 to 3 goes by 4 and 5, `north` of it.
    const town = (north: number) => {
        const at: Record<number, [number, number]> = { 1: [0, 0], 2: [0, 0.003], 3: [0, 0.006], 4: [north, 0], 5: [north, 0.006] };
        const way = (id: number, nodes: number[]) => ({ type: 'way' as const, id, nodes, tags: { highway: 'residential' } });
        const graph = new StreetGraph();
        graph.buildFromOSM({
            version: 0.6, generator: 'test', osm3s: { timestamp_osm_base: '', copyright: '' },
            elements: [...Object.entries(at).map(([id, [lat, lon]]) => ({ type: 'node' as const, id: +id, lat, lon })), way(20, [1, 2, 3]), way(21, [1, 4]), way(22, [4, 5]), way(23, [5, 3])],
        }, [[at[1], at[2], at[3]]]);
        const go = (points: number[], anchor: number) => {
            const place = (id: number) => ({ lat: at[id][0], lon: at[id][1] });
            const before = points.slice(0, anchor), after = points.slice(anchor);
            const riddenLegs = new Set<AreaLeg>();
            const leg: AreaLeg = {
                approachStart: before.length > 0 ? place(before[0]) : undefined, approachRoute: [], exitRoute: [], polygons: [],
                boxes: [{ north: 0.0002, south: -0.0002, west: 0.001, east: 0.005 }],
                endPoint: after.length > 0 ? place(after[0]) : undefined,
            };
            const route = graph.solveOrderedLegs([leg], undefined, undefined, undefined, riddenLegs);
            return { stops: route.map(p => Object.keys(at).find(id => at[+id][0] === p.lat && at[+id][1] === p.lon)).join('-'), skipped: riddenLegs.has(leg) };
        };
        return go;
    };

    test('goes straight to the point when the way over new streets is much longer', () => {
        expect(town(0.003)([1, 3], 1)).toEqual({ stops: '1-2-3', skipped: true });
    });

    test('takes new streets to the point when that is about as short', () => {
        expect(town(0.0008)([1, 3], 1)).toEqual({ stops: '1-4-5-3', skipped: true });
    });

    test('without a point to go to, nothing is ridden again', () => {
        expect(town(0.003)([], 0)).toEqual({ stops: '', skipped: true });
        expect(town(0.003)([1], 1)).toEqual({ stops: '1', skipped: true });
    });
});
