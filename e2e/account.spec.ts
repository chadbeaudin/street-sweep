import { test, expect, openApp, addPoints, CORNERS as C } from './app';
import { E2E_WEBHOOK_SECRET, E2E_WORKER_SECRET } from './env';
import { fixtureRides, giveReplacedToken, outdateStats } from './seed';

test('signed out: a rider is asked to sign in, and nothing about anyone is shown', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByText('Welcome to StreetSweep')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with Strava' }).first()).toBeVisible();
    await expect(page.getByTitle('View coverage stats')).toHaveCount(0);
});

test('signing out clears the rider\'s rides, roads and start point', async ({ page, rider }) => {
    await openApp(page);
    await page.evaluate(() => localStorage.setItem('streetsweep_start', JSON.stringify({ lat: 47.6562, lon: -117.3872, label: 'Home' })));
    await page.getByTitle(`Signed in as ${rider.name}`).click();
    await page.getByRole('button', { name: /sign out/i }).click();
    await expect(page.getByTitle('Sign in with Strava')).toBeVisible();
    await expect(page.getByTitle('View coverage stats')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('streetsweep_start'))).toBeNull();
    expect((await page.request.post('/api/stats', { data: {} })).status()).toBe(401);
});

test('one rider never sees another\'s marked roads', async ({ page, rider, browser }) => {
    void rider;
    await openApp(page);
    const roads = [[[47.656, -117.387], [47.656, -117.38]]];
    expect((await page.request.put('/api/avoided-roads', { data: { roads } })).ok()).toBe(true);
    expect((await (await page.request.get('/api/avoided-roads')).json()).roads).toEqual(roads);
    const stranger = await browser.newContext();
    expect((await stranger.request.get('/api/avoided-roads')).status()).toBe(401);
    await stranger.close();
});

test('preferences survive a reload and are sent with routes', async ({ page, rider }) => {
    void rider;
    await openApp(page);
    await page.getByTitle('Preferences').first().click();
    await page.getByRole('switch', { name: 'Avoid Trails' }).first().click();
    await page.getByRole('button', { name: 'Metric (km, m)' }).first().click();
    await openApp(page);
    const request = page.waitForRequest(r => r.url().endsWith('/api/generate'));
    await addPoints(page, [C.firstAndHelena, C.firstAndCrestline]);
    expect((await request).postDataJSON().routingOptions.avoidTrails).toBe(true);
    await expect(page.getByText(/^(km|kilometers)$/i).first()).toBeVisible();
});

test('a new user sees the walkthrough once', async ({ browser }) => {
    const context = await browser.newContext({ geolocation: { latitude: 47.655, longitude: -117.385 }, permissions: ['geolocation'] });
    await context.route(url => url.hostname !== 'localhost', r => r.abort());
    const page = await context.newPage();
    await page.goto('/');
    const next = page.getByRole('button', { name: 'Next' });
    await expect(next).toBeVisible();
    while (await next.isVisible()) await next.click();
    await page.getByRole('button', { name: 'Got it' }).click();
    await page.getByRole('button', { name: 'Running' }).first().click();
    expect(await page.evaluate(() => localStorage.getItem('activity_mode'))).toBe('running');
    await page.reload();
    await expect(page.locator('.leaflet-container')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Running' })).toHaveCount(0);
    await expect(next).toHaveCount(0);
    await context.close();
});

// Everything a signed-out visitor must be turned away from.
for (const [method, path, data] of [
    ['POST', '/api/strava/activities', {}], ['POST', '/api/stats', {}], ['POST', '/api/stats/year', { year: 2026 }],
    ['POST', '/api/stats/range', { startDate: '2026-01-01', endDate: '2026-12-31' }], ['POST', '/api/ftp', {}],
    ['POST', '/api/ridden-roads', { bbox: { south: 47.65, north: 47.66, west: -117.39, east: -117.38 } }],
    ['POST', '/api/suggest', { start: { lat: 47.655, lon: -117.385 } }], ['POST', '/api/suggest/target', {}],
    ['GET', '/api/account', undefined], ['PATCH', '/api/account', { showOnLeaderboard: true }], ['DELETE', '/api/account', undefined],
    ['GET', '/api/biometrics', undefined], ['PATCH', '/api/biometrics', { weightKg: 70 }], ['POST', '/api/biometrics', { action: 'sync' }],
    ['GET', '/api/avoided-roads', undefined], ['PUT', '/api/preferred-roads', { roads: [] }], ['GET', '/api/leaderboard', undefined],
    ['POST', '/api/export/garmin', { route: [[-117, 47]], email: 'a@b.c', password: 'x' }],
] as const) {
    test(`signed out, ${method} ${path} is refused`, async ({ page }) => {
        expect((await page.request.fetch(path, { method, data })).status()).toBe(401);
    });
}

test('the worker and webhook only answer to their secrets', async ({ page, rider }) => {
    expect((await page.request.post('/api/internal/ridden-roads-tick', { headers: { 'x-internal-secret': 'guess' } })).status()).toBe(404);
    const event = { object_type: 'activity', object_id: 1, aspect_type: 'update', owner_id: Number(rider.athleteId), subscription_id: 77 };
    expect((await page.request.post('/api/strava/webhook/guess', { data: event })).status()).toBe(403);
    expect((await page.request.post(`/api/strava/webhook/${E2E_WEBHOOK_SECRET}`, { data: { ...event, subscription_id: 78 } })).status()).toBe(403);
    const hello = await page.request.get(`/api/strava/webhook/${E2E_WEBHOOK_SECRET}?hub.mode=subscribe&hub.verify_token=e2e-verify&hub.challenge=abc`);
    expect(await hello.json()).toEqual({ 'hub.challenge': 'abc' });
});

test('bad requests are refused, not crashed on', async ({ page }) => {
    const post = async (path: string, data: unknown) => (await page.request.post(path, { data })).status();
    const bbox = { south: 47.65, north: 47.66, west: -117.39, east: -117.38 };
    expect(await post('/api/step', { point: { lat: 95, lon: 0 }, bbox })).toBe(400);
    expect(await post('/api/generate', { bbox: { ...bbox, north: 40 } })).toBe(400);
    expect(await post('/api/generate', { bbox, selectedPoints: [{ lat: 47.6, lon: -117.4 }, { lat: 45.5, lon: -122.6 }] })).toBe(400);
    expect(await post('/api/exported-routes', { route: [[0, 0]] })).toBe(400);
    expect((await page.request.post('/api/import', { multipart: { file: { name: 'x.exe', mimeType: 'text/plain', buffer: Buffer.from('x') } } })).status()).toBe(400);
});

test('a ride becomes ridden streets, city coverage and stats', async ({ page, rider }) => {
    test.setTimeout(120_000);
    const [ride] = fixtureRides();
    const lats = ride.poly.map(p => p[0]), lons = ride.poly.map(p => p[1]);
    const bbox = { south: Math.min(...lats), north: Math.max(...lats), west: Math.min(...lons), east: Math.max(...lons) };
    const tick = () => page.request.post('/api/internal/ridden-roads-tick', { headers: { 'x-internal-secret': E2E_WORKER_SECRET } });

    const roads = async () => Object.values((await (await page.request.post('/api/ridden-roads', { data: { bbox } })).json()).tiles as Record<string, unknown[]>).flat();
    expect(await roads()).toEqual([]);
    await expect.poll(async () => { await tick(); return (await roads()).length; }, { timeout: 60_000, intervals: [500] }).toBeGreaterThan(0);

    await outdateStats(rider);
    const stats = async () => (await page.request.post('/api/stats', { data: {} })).json();
    await stats();
    await expect.poll(async () => { await tick(); return (await stats()).cities?.[0]?.name; }, { timeout: 90_000, intervals: [2000] }).toBe('Spokane');
    const fresh = await stats();
    expect(fresh.totalActivities).toBe(2);
    expect(fresh.cities[0].riddenMiles).toBeGreaterThan(0.2);
    expect(fresh.cities[0].percent).toBeLessThan(100);
    expect(fresh.bikingStats.states).toEqual([{ name: 'Washington', country: 'United States' }]);
});

test('a ride that Strava announces shows up without a sync', async ({ page, rider }) => {
    test.setTimeout(90_000);
    const tick = () => page.request.post('/api/internal/ridden-roads-tick', { headers: { 'x-internal-secret': E2E_WORKER_SECRET } });
    const rides = async () => (await (await page.request.post('/api/stats/range', { data: { startDate: '2026-01-01', endDate: '2100-01-01' } })).json()).activities as { id: string; name: string }[];
    expect(await rides()).toHaveLength(2);
    // Bigger than JavaScript can count exactly, as Strava's newer ids are (#244).
    const id = '9007199254740993';
    const body = `{"object_type":"activity","object_id":${id},"aspect_type":"create","owner_id":${rider.athleteId},"subscription_id":77}`;
    const announce = () => page.request.post(`/api/strava/webhook/${E2E_WEBHOOK_SECRET}`, { headers: { 'Content-Type': 'application/json' }, data: Buffer.from(body) });
    expect((await announce()).status()).toBe(200);
    await expect.poll(async () => { await tick(); return (await rides()).length; }, { timeout: 60_000, intervals: [1500] }).toBe(3);
    expect((await rides())[0]).toMatchObject({ id, name: 'Fresh ride' });
});

test('a rider stays connected when Strava replaces their sign-in on every use (#372)', async ({ page, rider }) => {
    test.setTimeout(90_000);
    await giveReplacedToken(rider);
    await openApp(page);
    const sync = async () => (await page.request.post('/api/strava/activities', { data: { forceSync: true } })).status();
    expect(await sync()).toBe(200);
    expect(await sync()).toBe(200);
    expect(await Promise.all([sync(), sync(), sync()])).toEqual([200, 200, 200]);

    // The syncs left the worker a job holding a sign-in that has been replaced since.
    const tick = () => page.request.post('/api/internal/ridden-roads-tick', { headers: { 'x-internal-secret': E2E_WORKER_SECRET } });
    const rides = async () => (await (await page.request.post('/api/stats/range', { data: { startDate: '2026-01-01', endDate: '2100-01-01' } })).json()).activities as { name: string }[];
    expect(await rides()).toEqual([]);
    const event = { object_type: 'activity', object_id: 7_000_000_001, aspect_type: 'create', owner_id: Number(rider.athleteId), subscription_id: 77 };
    expect((await page.request.post(`/api/strava/webhook/${E2E_WEBHOOK_SECRET}`, { data: event })).status()).toBe(200);
    await expect.poll(async () => { await tick(); return (await rides()).map(r => r.name); }, { timeout: 60_000, intervals: [1500] }).toEqual(['Fresh ride']);
    expect(await sync()).toBe(200);
});

test('an hour on a trainer with no GPS counts in the stats, but not on the map (#371)', async ({ page, rider }) => {
    test.setTimeout(90_000);
    const tick = () => page.request.post('/api/internal/ridden-roads-tick', { headers: { 'x-internal-secret': E2E_WORKER_SECRET } });
    const event = { object_type: 'activity', object_id: 8_000_000_001, aspect_type: 'create', owner_id: Number(rider.athleteId), subscription_id: 77 };
    expect((await page.request.post(`/api/strava/webhook/${E2E_WEBHOOK_SECRET}`, { data: event })).status()).toBe(200);
    await outdateStats(rider);
    const stats = async () => (await page.request.post('/api/stats', { data: {} })).json();
    await expect.poll(async () => { await tick(); return (await stats()).split?.virtual.hours; }, { timeout: 60_000, intervals: [1500] }).toBe(1);
    expect(await stats()).toMatchObject({ totalActivities: 3, split: { irl: { activities: 2 }, virtual: { activities: 1, distanceMiles: 0 } } });
    expect((await (await page.request.post('/api/strava/activities', { data: {} })).json()).riddenRoads).toHaveLength(2);

    await openApp(page);
    await page.getByTitle('View coverage stats').click();
    await page.getByRole('tab', { name: 'Timeline' }).click();
    const row = page.getByRole('row').filter({ hasText: 'Trainer hour' });
    await expect(row).toContainText('Virtual');
    await expect(row).toContainText('1h');
});
