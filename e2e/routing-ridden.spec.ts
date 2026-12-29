import polyline from '@mapbox/polyline';
import { test, expect, openApp, clickMap, drawBox, drawLasso, trackPlans, offStreetLegs, rect, fixtureWays, CORNERS as C } from './app';
import { checkRoute, type LatLon } from './coverage';

// Areas where some streets are ridden already and some are not (#379): every unridden street gets
// ridden, and the route doesn't go back over covered ones when there is a shorter way.
test.describe.configure({ mode: 'parallel' });

const GRID = { north: 47.65745, south: 47.6539, west: -117.3879, east: -117.3745 };
const LASSO: LatLon[] = [{ lat: 47.6574, lon: -117.3862 }, { lat: 47.6574, lon: -117.3775 }, { lat: 47.6560, lon: -117.3758 }, { lat: 47.6541, lon: -117.3775 }, { lat: 47.6541, lon: -117.3862 }, { lat: 47.6555, lon: -117.3879 }];
const inBox = (b: typeof GRID) => (p: LatLon) => p.lat < b.north && p.lat > b.south && p.lon > b.west && p.lon < b.east;
const inLasso = (p: LatLon) => LASSO.reduce((inside, a, i) => {
    const b = LASSO[(i + LASSO.length - 1) % LASSO.length];
    return (a.lon > p.lon) !== (b.lon > p.lon) && p.lat < (b.lat - a.lat) * (p.lon - a.lon) / (b.lon - a.lon) + a.lat ? !inside : inside;
}, false);
const NW = { lat: 47.6572, lon: -117.3898 };

const RIDDEN: Record<string, string[]> = {
    // Leaves the cross streets as separate pockets, joined only by ridden streets.
    'the avenues': ['East 1st Avenue', 'East Pacific Avenue', 'East 2nd Avenue', 'East Sprague Avenue'],
    'every other cross street': ['South Madelia Street', 'South Magnolia Street', 'South Crestline Street', 'South Stone Street'],
    // Leaves one-way 2nd Ave and a few blocks around it.
    'most of the grid': ['East 1st Avenue', 'East Pacific Avenue', 'South Helena Street', 'South Madelia Street', 'South Pittsburg Street', 'South Napa Street', 'South Crestline Street', 'South Lee Street'],
};
const SHAPES: Record<string, { before?: LatLon; after?: LatLon; lasso?: boolean }> = {
    'a box': {},
    'a lasso': { lasso: true },
    'point, box, point': { before: NW, after: C.pacificAndStone },
    'point, lasso, point': { before: C.firstAndHelena, after: C.pacificAndCrestline, lasso: true },
};

for (const [riddenName, riddenStreets] of Object.entries(RIDDEN)) {
    test.describe(`with ${riddenName} ridden`, () => {
        test.use({ riddenStreets });
        for (const [shape, { before, after, lasso }] of Object.entries(SHAPES)) {
            test(`${shape}: only unridden streets are swept, without needless riding`, async ({ page, rider }) => {
                void rider;
                test.setTimeout(60_000);
                await openApp(page);
                const plans = trackPlans(page);
                if (before) { await clickMap(page, before); await plans.settled(); }
                if (lasso) await drawLasso(page, LASSO); else await drawBox(page, rect(GRID.north, GRID.west, GRID.south, GRID.east));
                await plans.settled();
                if (after) await clickMap(page, after);
                const plan = (await plans.settled())!;
                expect(plans.errors).toEqual([]);
                expect(plan.riddenRoads.length).toBeGreaterThan(0);

                expect(offStreetLegs(plan.route), 'the route leaves the streets').toEqual([]);
                const { missed, needless } = checkRoute({
                    ways: fixtureWays,
                    route: plan.route.map(([lon, lat]) => ({ lat, lon })),
                    ridden: plan.riddenRoads.map(r => polyline.decode(r).map(([lat, lon]) => ({ lat, lon }))),
                    isInArea: lasso ? inLasso : inBox(GRID),
                    stops: [before, after].filter(p => !!p),
                });
                expect(missed, 'unridden streets in the area are left out').toEqual([]);
                expect(needless.meters, `needless riding between ${needless.from} and ${needless.to}`).toBeLessThan(150);
            });
        }
    });
}
