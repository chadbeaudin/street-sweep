import { E2E_WORKER_SECRET } from './env';
import { seedRuns } from './seed';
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

test('running mode has its own stats: pace, race times, efficiency and the leaderboard (#389)', async ({ page, rider }) => {
    test.setTimeout(120_000);
    await seedRuns(rider);
    const stats = async () => (await page.request.post('/api/stats', { data: { activityMode: 'running' } })).json();
    await stats();
    await expect.poll(async () => {
        await page.request.post('/api/internal/ridden-roads-tick', { headers: { 'x-internal-secret': E2E_WORKER_SECRET } });
        return (await stats()).insights?.running?.runs;
    }, { timeout: 90_000, intervals: [1500] }).toBe(17);

    await page.evaluate(() => localStorage.setItem('activity_mode', 'running'));
    await openApp(page);
    await page.getByTitle('View coverage stats').click();
    await expect(page.getByRole('heading', { name: 'Runner Insights' })).toBeVisible();
    await expect(page.getByText('Trail Run').first()).toBeVisible();
    await expect(page.getByText(/saddle/i)).toHaveCount(0);

    await page.getByRole('tab', { name: 'Time & Effort' }).click();
    const fiveK = page.getByRole('row').filter({ hasText: /^5K/ });
    await expect(fiveK).toContainText('20:00');
    await expect(fiveK).toContainText('6:26 /mi');
    await expect(page.getByRole('row').filter({ hasText: 'Half Marathon' })).toContainText('1:57:');
    await expect(page.getByText('Running Efficiency', { exact: true })).toBeVisible();
    await expect(page.getByText('Threshold Pace Progression')).toBeVisible();
    await expect(page.getByText(/FTP|saddle|W\/bpm/i)).toHaveCount(0);

    await page.getByRole('tab', { name: 'Timeline' }).click();
    await expect(page.getByRole('row').filter({ hasText: 'Dog walk' })).toContainText('Walk / Hike');
    await expect(page.getByRole('row').filter({ hasText: 'Easy five' })).toContainText('9:00 /mi');
    await page.getByLabel('Sort activities').selectOption('pace');
    await expect(page.getByTitle('View on Strava').first()).toHaveText('Parkrun');

    // One switch covers both boards.
    await page.getByRole('tab', { name: 'Leaderboard' }).click();
    await page.getByRole('switch', { name: 'Show me on the leaderboard' }).click();
    await expect(page.getByRole('row').filter({ hasText: '(you)' })).toBeVisible();
    const you = async (query: string) => (await (await page.request.get(`/api/leaderboard${query}`)).json()).rows.find((r: { isYou: boolean }) => r.isYou);
    expect((await you('')).eddingtonMiles).toBe(42);
    expect((await you('?activityMode=running')).eddingtonMiles).toBeGreaterThan(2);
});
