import { test, expect, openApp, addPoints, clickMap, deleteWaypoint, waypoints, routeAfter, lengthM, distanceTo, dragMap, drawBox, pixelOf, rect, between, CORNERS as C } from './app';

const routeStats = 'text=/^miles$/i';

// Holds the next answer from `path` until released, to act while it is on its way.
async function hold(page: import('@playwright/test').Page, path: string) {
    let release = () => {};
    const gate = new Promise<void>(r => { release = r; });
    let reached = () => {};
    const asked = new Promise<void>(r => { reached = r; });
    await page.route(`**${path}`, async route => { reached(); await gate; await route.continue().catch(() => {}); });
    return { asked, release: async () => { release(); await page.waitForTimeout(1500); await page.unroute(`**${path}`); } };
}

test.beforeEach(async ({ page, rider }) => { void rider; await openApp(page); });

test('two clicks on the same block join directly, not by way of the corner', async ({ page }) => {
    const a = between(C.pacificAndMagnolia, C.pacificAndCrestline, 0.12), b = between(C.pacificAndMagnolia, C.pacificAndCrestline, 0.38);
    const step = page.waitForResponse(r => r.url().endsWith('/api/step') && !!r.request().postDataJSON().lastPoint);
    await clickMap(page, a);
    await expect(waypoints(page)).toHaveCount(1);
    await clickMap(page, b);
    const { path } = await (await step).json();
    expect(lengthM(path)).toBeLessThan(75);
});

test('undo takes back a point that is still being routed', async ({ page }) => {
    await addPoints(page, [C.firstAndMagnolia, C.pacificAndMagnolia]);
    const step = await hold(page, '/api/step');
    await clickMap(page, C.pacificAndCrestline);
    await step.asked;
    await expect(waypoints(page)).toHaveCount(3);
    await page.getByRole('button', { name: 'Undo' }).first().click();
    await step.release();
    await expect(waypoints(page)).toHaveCount(2);
});

test('Start Over while a point is being routed leaves an empty map', async ({ page }) => {
    await addPoints(page, [C.firstAndMagnolia, C.pacificAndMagnolia]);
    const step = await hold(page, '/api/step');
    await clickMap(page, C.pacificAndCrestline);
    await step.asked;
    await page.getByRole('button', { name: 'Start Over' }).first().click();
    await step.release();
    await expect(page.locator('.leaflet-container')).toBeVisible();
    await expect(waypoints(page)).toHaveCount(0);
});

test('Start Over while a route is being built does not bring the route back', async ({ page }) => {
    const generate = await hold(page, '/api/generate');
    await clickMap(page, C.firstAndMagnolia);
    await expect(waypoints(page)).toHaveCount(1);
    await clickMap(page, C.pacificAndCrestline);
    await generate.asked;
    await page.getByRole('button', { name: 'Start Over' }).first().click();
    await generate.release();
    await expect(page.locator(routeStats)).toHaveCount(0);
});

test('undoing back to one point removes the old route', async ({ page }) => {
    await addPoints(page, [C.firstAndMagnolia, C.pacificAndCrestline]);
    await expect(page.locator(routeStats)).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).first().click();
    await expect(waypoints(page)).toHaveCount(1);
    await expect(page.locator(routeStats)).toHaveCount(0);
});

test('deleting down to one point removes the old route', async ({ page }) => {
    await addPoints(page, [C.firstAndMagnolia, C.pacificAndCrestline]);
    await deleteWaypoint(page, 1);
    await expect(waypoints(page)).toHaveCount(1);
    await expect(page.locator(routeStats)).toHaveCount(0);
});

test('a click in Area mode does not add an area too small to see', async ({ page }) => {
    await page.getByTitle('Area Selection (A)').click();
    await clickMap(page, C.pacificAndMagnolia);
    await page.waitForTimeout(300);
    await expect(page.getByTitle('Clear selection area')).toHaveCount(0);
});

test('Escape leaves drawn areas alone, in a dialog and while drawing another (#373)', async ({ page }) => {
    const clearAreas = page.getByTitle('Clear selection area');
    await routeAfter(page, () => drawBox(page, rect(47.6566, -117.3835, 47.6549, -117.3790)));
    await expect(clearAreas).toBeVisible();
    await page.getByTitle('Preferences').first().click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await expect(clearAreas).toBeVisible();
    await page.getByRole('heading', { name: 'Preferences' }).locator('..').getByRole('button').click();

    await page.getByTitle('Area Selection (A)').click();
    const from = await pixelOf(page, C.firstAndHelena), to = await pixelOf(page, C.pacificAndMagnolia);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(clearAreas).toBeVisible();
    await expect(page.locator(routeStats)).toBeVisible();

    await clearAreas.click();
    await expect(clearAreas).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo' }).first().click();
    await expect(clearAreas).toBeVisible();
});

test('importing a route replaces a lasso drawn before it', async ({ page }) => {
    await page.getByTitle('Lasso Selection (L)').click();
    await routeAfter(page, () => dragMap(page, [{ lat: 47.6566, lon: -117.3835 }, { lat: 47.6566, lon: -117.3790 }, { lat: 47.6549, lon: -117.3790 }, { lat: 47.6549, lon: -117.3835 }, { lat: 47.6565, lon: -117.3835 }]));
    await expect(page.getByTitle('Clear selection area')).toBeVisible();
    const gpx = `<gpx><trk><trkseg>${[C.firstAndHelena, C.firstAndMagnolia, C.firstAndCrestline].map(p => `<trkpt lat="${p.lat}" lon="${p.lon}"/>`).join('')}</trkseg></trk></gpx>`;
    await page.locator('input[type=file]').first().setInputFiles({ name: 'ride.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx) });
    await expect(page.getByTitle('Clear imported route')).toBeVisible();
    await expect(page.getByTitle('Clear selection area')).toHaveCount(0);
});

test('moving the end of an imported route re-routes it', async ({ page }) => {
    const gpx = `<gpx><trk><trkseg>${[C.firstAndHelena, C.firstAndCrestline, C.pacificAndCrestline].map(p => `<trkpt lat="${p.lat}" lon="${p.lon}"/>`).join('')}</trkseg></trk></gpx>`;
    await page.locator('input[type=file]').first().setInputFiles({ name: 'ride.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx) });
    await expect(waypoints(page)).toHaveCount(2);
    await page.waitForTimeout(800);
    const route = await routeAfter(page, () => dragMap(page, [C.pacificAndCrestline, C.pacificAndMagnolia]));
    expect(distanceTo(route, C.pacificAndMagnolia)).toBeLessThan(30);
});
