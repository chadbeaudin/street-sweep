import polyline from '@mapbox/polyline';
import type { Page } from '@playwright/test';
import { test, expect, openApp, clickMap, drawBox, drawLasso, trackPlans, waypoints, offStreetLegs, distanceTo, endsNear, lengthM, rect, fixtureWays, CORNERS as C } from './app';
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

test.describe('an area that is ridden already (#381)', () => {
    // Everything between Magnolia, Crestline, 1st and Pacific.
    test.use({ riddenStreets: ['East 1st Avenue', 'East Pacific Avenue', 'South Magnolia Street', 'South Napa Street', 'South Crestline Street'] });
    const BLOCKS = { north: 47.65640, south: 47.65505, west: -117.38290, east: -117.37950 };
    const miles = (page: Page) => page.getByText(/^miles$/i);

    test('creates no route, and says so once', async ({ page, rider }) => {
        void rider;
        await openApp(page);
        const plans = trackPlans(page);
        await drawBox(page, rect(BLOCKS.north, BLOCKS.west, BLOCKS.south, BLOCKS.east));
        const dialog = page.getByRole('alertdialog');
        await expect(dialog).toContainText('All trails and roads in this area have already been ridden.');
        await expect(waypoints(page)).toHaveCount(0);
        await expect(miles(page)).toHaveCount(0);

        // Escape closes the dialog, not the area.
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Clear selection area' })).toBeVisible();

        // One point has nowhere to go yet, and the rider has been told already.
        await clickMap(page, C.pacificAndMagnolia);
        await plans.settled();
        await expect(waypoints(page)).toHaveCount(1);
        await expect(miles(page)).toHaveCount(0);
        await expect(dialog).toHaveCount(0);

        // An area that isn't ridden is still swept.
        await drawBox(page, rect(47.6566, -117.3790, 47.6549, -117.3760));
        await expect(miles(page).first()).toBeVisible();
        await expect(dialog).toHaveCount(0);
        expect(plans.errors).toEqual([]);
    });

    test('a point placed in it is ridden to directly', async ({ page, rider }) => {
        void rider;
        await openApp(page);
        const plans = trackPlans(page);
        await clickMap(page, C.firstAndHelena);
        await plans.settled();
        const { north, south, west, east } = BLOCKS;
        await drawLasso(page, [{ lat: north, lon: west }, { lat: north, lon: east }, { lat: south, lon: east }, { lat: south, lon: west }]);
        await page.getByRole('button', { name: 'OK' }).click();
        await expect(miles(page)).toHaveCount(0);
        await clickMap(page, C.pacificAndCrestline);
        const plan = (await plans.settled())!;
        await expect(miles(page).first()).toBeVisible();
        expect(offStreetLegs(plan.route)).toEqual([]);
        expect(distanceTo([plan.route[0]], C.firstAndHelena)).toBeLessThan(25);
        expect(endsNear(plan.route, C.pacificAndCrestline)).toBeLessThan(25);
        // The shortest way is along the grid; new streets may add up to 1.3 times that.
        const corner: [number, number] = [C.firstAndHelena.lon, C.pacificAndCrestline.lat];
        const straight = distanceTo([corner], C.firstAndHelena) + distanceTo([corner], C.pacificAndCrestline);
        expect(lengthM(plan.route)).toBeLessThan(straight * 1.35);
        expect(plans.errors).toEqual([]);
    });
});
