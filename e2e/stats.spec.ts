import { test, expect, openApp, waypoints, routeAfter, clickMap, offStreetLegs, distanceTo, CORNERS as C } from './app';

test.beforeEach(async ({ page, rider }) => { void rider; await openApp(page); });

test('every stats tab opens without an error', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.getByTitle('View coverage stats').click();
    for (const name of ['Overview', 'Saddle & Effort', 'Timeline', 'Exploration', 'Leaderboard']) {
        await page.getByRole('tab', { name }).click();
        await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    }
    await page.getByRole('button', { name: 'Close stats' }).click();
    await expect(page.getByRole('tab', { name: 'Overview' })).toHaveCount(0);
    expect(errors).toEqual([]);
});

test('the timeline lists the rides in its range', async ({ page }) => {
    await page.getByTitle('View coverage stats').click();
    await page.getByRole('tab', { name: 'Timeline' }).click();
    const rides = page.getByTitle('View on Strava');
    const show = async (start: string, end: string) => { await page.getByLabel('Start date').fill(start); await page.getByLabel('End date').fill(end); };
    await show('2026-01-14', '2026-01-16');
    await expect(rides).toHaveCount(2);
    await show('2026-01-14', '2026-01-14');
    await expect(rides).toHaveCount(0);
    await show('2025-01-01', '2026-01-15');
    await expect(rides).toHaveCount(2);
});

test('a year\'s rides add up to its total', async ({ page }) => {
    const year = await (await page.request.post('/api/stats/year', { data: { year: 2026 } })).json();
    expect(year.rides).toHaveLength(2);
    expect(year.months[0].rides).toBe(2);
    expect(year.months.reduce((n: number, m: { rides: number }) => n + m.rides, 0)).toBe(year.rides.length);
    expect((await (await page.request.post('/api/stats/year', { data: { year: 2025 } })).json()).rides).toEqual([]);
});

test('Suggest a Route plans a loop back to the start, along streets', async ({ page }) => {
    await page.getByRole('button', { name: /^Suggest/ }).first().click();
    const start = C.pacificAndMagnolia;
    const route = await routeAfter(page, () => clickMap(page, start));
    await expect(waypoints(page).first()).toBeVisible();
    expect(offStreetLegs(route)).toEqual([]);
    expect(distanceTo([route[0]], start)).toBeLessThan(150);
    expect(distanceTo([route.at(-1)!], start)).toBeLessThan(150);
});

test('manual weight is saved and converted', async ({ page }) => {
    const saved = await (await page.request.patch('/api/biometrics', { data: { weightKg: 75.26 } })).json();
    expect(saved).toMatchObject({ weightKg: 75.3, weightSource: 'manual' });
    expect((await page.request.patch('/api/biometrics', { data: { weightKg: 5 } })).status()).toBe(400);
});
