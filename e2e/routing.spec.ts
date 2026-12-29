import { test, expect, openApp, addPoints, routeAfter, clickMap, dragMap, drawBox, drawLasso, deleteWaypoint, waypoints, offStreetLegs, lengthM, distanceTo, endsNear, between, fixtureWays, pixelOf, CORNERS as C } from './app';

const BOX = [{ lat: 47.65665, lon: -117.3861 }, { lat: 47.6549, lon: -117.3833 }];
const LASSO = [{ lat: 47.6566, lon: -117.3816 }, { lat: 47.6567, lon: -117.3785 }, { lat: 47.6550, lon: -117.3782 }, { lat: 47.6549, lon: -117.3814 }];

test.beforeEach(async ({ page, rider }) => { void rider; await openApp(page); });

test('three points make a route along streets, in order, ending at the last one', async ({ page }) => {
    const points = [C.firstAndHelena, C.pacificAndMagnolia, C.firstAndCrestline];
    const route = await addPoints(page, points);
    expect(offStreetLegs(route)).toEqual([]);
    for (const p of points) expect(distanceTo(route, p)).toBeLessThan(20);
    expect(endsNear(route, C.firstAndCrestline)).toBeLessThan(20);
    // About four blocks east and two across; anything much longer is a detour.
    expect(lengthM(route)).toBeLessThan(1000);
    await expect(page.getByText(/^miles$/i)).toBeVisible();
});

test('a route starting and ending mid-block has no run-on to the next corner (#361, #364)', async ({ page }) => {
    const start = between(C.pacificAndHelena, C.pacificAndMagnolia, 0.15), end = between(C.firstAndMagnolia, C.firstAndCrestline, 0.65);
    const route = await addPoints(page, [start, C.pacificAndMagnolia, end]);
    expect(offStreetLegs(route)).toEqual([]);
    expect(distanceTo([route[0]], start)).toBeLessThan(15);
    expect(endsNear(route, end)).toBeLessThan(15);
    const manhattan = 0.85 * 337 + 113 + 0.65 * 225;
    expect(lengthM(route)).toBeLessThan(manhattan * 1.1);
});

test('two points across the freeway go around by street, never straight over', async ({ page }) => {
    const route = await addPoints(page, [C.pacificAndMagnolia, { lat: 47.65266, lon: -117.38268 }]);
    expect(offStreetLegs(route)).toEqual([]);
    expect(lengthM(route)).toBeGreaterThan(300);
});

test('one-way streets are ridden in their direction', async ({ page }) => {
    // 3rd Ave runs one way, east. Going west along it has to use other streets.
    const west = { lat: 47.65364, lon: -117.3835 }, east = { lat: 47.65365, lon: -117.3790 };
    const eastbound = lengthM(await addPoints(page, [west, east]));
    await page.getByRole('button', { name: 'Start Over' }).first().click();
    const westbound = await addPoints(page, [east, west]);
    expect(eastbound).toBeLessThan(400);
    expect(lengthM(westbound)).toBeGreaterThan(eastbound * 1.5);
    expect(offStreetLegs(westbound)).toEqual([]);
});

test('a box covers every street in it', async ({ page }) => {
    const route = await routeAfter(page, () => drawBox(page, BOX));
    expect(offStreetLegs(route)).toEqual([]);
    const inside = (p: { lat: number; lon: number }) => p.lat < BOX[0].lat && p.lat > BOX[1].lat && p.lon > BOX[0].lon && p.lon < BOX[1].lon;
    const corners = fixtureWays.filter(w => ['residential', 'tertiary', 'unclassified'].includes(w.tags.highway)).flatMap(w => w.geometry).filter(inside);
    expect(corners.length).toBeGreaterThan(5);
    for (const p of corners) expect(distanceTo(route, p), `${p.lat},${p.lon} is not on the route`).toBeLessThan(10);
});

test('point, box, point, lasso, point is ridden in that order without leaving the streets', async ({ page }) => {
    await clickMap(page, C.firstAndHelena);
    await expect(waypoints(page)).toHaveCount(1);
    await routeAfter(page, () => drawBox(page, BOX));
    const middle = C.pacificAndMagnolia;
    await routeAfter(page, () => clickMap(page, middle));
    await routeAfter(page, () => drawLasso(page, LASSO));
    const end = C.pacificAndStone;
    const route = await routeAfter(page, () => clickMap(page, end));
    expect(offStreetLegs(route)).toEqual([]);
    expect(distanceTo([route[0]], C.firstAndHelena)).toBeLessThan(20);
    expect(endsNear(route, end)).toBeLessThan(20);
    const firstNear = (p: { lat: number; lon: number }) => route.findIndex(c => distanceTo([c], p) < 20);
    const pittsburg = { lat: 47.65624, lon: -117.38422 }, crestline = C.firstAndCrestline;
    expect(firstNear(pittsburg)).toBeGreaterThanOrEqual(0);
    expect(firstNear(crestline)).toBeGreaterThan(firstNear(pittsburg));
});

test('clearing the areas removes a route made only from them, and undo brings it back', async ({ page }) => {
    await routeAfter(page, () => drawBox(page, BOX));
    await expect(page.getByText(/^miles$/i)).toBeVisible();
    await page.getByTitle('Clear selection area').click();
    await expect(page.getByText(/^miles$/i)).toHaveCount(0);
    await routeAfter(page, () => page.getByRole('button', { name: 'Undo' }).first().click());
    await expect(page.getByTitle('Clear selection area')).toBeVisible();
});

test('dragging a point moves the route there', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.firstAndMagnolia]);
    await page.waitForTimeout(600);
    const route = await routeAfter(page, () => dragMap(page, [C.firstAndMagnolia, C.pacificAndCrestline]));
    expect(endsNear(route, C.pacificAndCrestline)).toBeLessThan(20);
    expect(distanceTo([route[0]], C.firstAndHelena)).toBeLessThan(20);
    expect(offStreetLegs(route)).toEqual([]);
});

test('a point dropped right on the route stays where it was dropped', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.firstAndMagnolia, C.pacificAndCrestline]);
    await page.waitForTimeout(600);
    const onRoute = between(C.firstAndHelena, C.firstAndMagnolia, 0.5);
    const route = await routeAfter(page, () => dragMap(page, [C.firstAndMagnolia, onRoute]));
    const [from, to] = [await pixelOf(page, onRoute), (await waypoints(page).nth(1).boundingBox())!];
    expect(Math.hypot(to.x + to.width / 2 - from.x, to.y + to.height / 2 - from.y)).toBeLessThan(8);
    expect(offStreetLegs(route)).toEqual([]);
});

test('dragging the line adds a point there', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.firstAndCrestline]);
    await page.waitForTimeout(600);
    const route = await routeAfter(page, () => dragMap(page, [between(C.firstAndMagnolia, C.firstAndCrestline, 0.5), C.pacificAndMagnolia]));
    await expect(waypoints(page)).toHaveCount(3);
    expect(distanceTo(route, C.pacificAndMagnolia)).toBeLessThan(20);
    expect(endsNear(route, C.firstAndCrestline)).toBeLessThan(20);
});

test('deleting a middle point joins its neighbours', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.pacificAndMagnolia, C.firstAndCrestline]);
    const route = await routeAfter(page, () => deleteWaypoint(page, 1));
    await expect(waypoints(page)).toHaveCount(2);
    expect(lengthM(route)).toBeLessThan(700);
    expect(endsNear(route, C.firstAndCrestline)).toBeLessThan(20);
});

test('undo and redo step through the points, by button and keyboard', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.pacificAndMagnolia, C.firstAndCrestline]);
    await page.getByRole('button', { name: 'Undo' }).first().click();
    await expect(waypoints(page)).toHaveCount(2);
    await page.getByRole('button', { name: 'Redo' }).first().click();
    await expect(waypoints(page)).toHaveCount(3);
    for (const left of [2, 1, 0]) {
        await page.keyboard.press('ControlOrMeta+z');
        await expect(waypoints(page)).toHaveCount(left);
    }
});

test('an avoided road is routed around, and stays marked after a reload', async ({ page }) => {
    const direct = [between(C.firstAndMagnolia, C.firstAndCrestline, 0.05), between(C.firstAndMagnolia, C.firstAndCrestline, 0.95)];
    await page.getByTitle(/mark them as avoided/).click();
    for (const p of [C.firstAndMagnolia, C.firstAndCrestline]) { await clickMap(page, p); await page.waitForTimeout(400); }
    const saved = page.waitForResponse(r => r.url().endsWith('/api/avoided-roads') && r.request().method() === 'PUT');
    await page.getByTitle(/mark them as avoided/).click();
    expect((await saved).ok()).toBe(true);
    const start = C.firstAndMagnolia, end = C.firstAndCrestline;
    const route = await addPoints(page, [start, end]);
    expect(distanceTo(route, between(direct[0], direct[1], 0.5))).toBeGreaterThan(50);
    await page.evaluate(() => localStorage.removeItem('routing_options'));
    await page.reload();
    await expect(page.getByTitle(/Erase avoided roads/)).toBeVisible();
});
