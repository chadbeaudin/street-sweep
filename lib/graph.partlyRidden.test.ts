import fs from 'fs';
import { StreetGraph } from './graph';
import { checkRoute, type LatLon, type Way } from '../e2e/coverage';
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
        for (const { n, ridden, box, start, lasso } of areas(48)) {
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
