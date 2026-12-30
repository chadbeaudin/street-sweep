import { test, expect, openApp } from './app';
import { E2E_BASE_URL } from './env';
import { seedRider } from './seed';

const goOffline = (page: import('@playwright/test').Page) => page.route('**/api/**', r => r.abort());

async function openTimeline(page: import('@playwright/test').Page) {
    await page.getByTitle('View coverage stats').click();
    await page.getByRole('tab', { name: 'Timeline' }).click();
}

test('stats seen online are still there offline, with a note saying so', async ({ page, rider }) => {
    void rider;
    await openApp(page);
    await openTimeline(page);
    await expect(page.getByTitle('View on Strava')).toHaveCount(2);
    await page.getByRole('button', { name: 'Close stats' }).click();
    await goOffline(page);
    await openTimeline(page);
    await expect(page.getByText(/^Offline\. Showing what was saved/)).toHaveCount(1);
    await expect(page.getByTitle('View on Strava')).toHaveCount(2);
});

test('looking at an old month does not lose the recent rides saved for offline', async ({ page, rider }) => {
    void rider;
    await openApp(page);
    await openTimeline(page);
    await expect(page.getByTitle('View on Strava')).toHaveCount(2);
    await page.getByLabel('Start date').fill('2019-06-01');
    await page.getByLabel('End date').fill('2019-06-30');
    await expect(page.getByTitle('View on Strava')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close stats' }).click();
    await goOffline(page);
    await openTimeline(page);
    await expect(page.getByTitle('View on Strava')).toHaveCount(2);
    // A range that isn't saved says so, instead of looking like months without a ride.
    await page.getByLabel('Start date').fill('2010-06-01');
    await expect(page.getByText(/rides since .* are saved/)).toBeVisible();
});

test("the next rider on this browser never sees the last one's saved stats", async ({ page, context, rider }) => {
    await openApp(page);
    await openTimeline(page);
    await expect(page.getByTitle('View on Strava')).toHaveCount(2);
    // The session ends without a sign-out, as when it expires, and somebody else signs in.
    const next = { ...rider, userId: `${rider.userId}-next`, athleteId: `${rider.athleteId}9`, sessionToken: `${rider.sessionToken}-next`, name: 'Next Person', firstActivityId: rider.firstActivityId + 5 };
    await seedRider(next);
    await context.addCookies([{ name: 'next-auth.session-token', value: next.sessionToken, url: E2E_BASE_URL }]);
    await openApp(page);
    await expect(page.getByTitle('Signed in as Next Person')).toBeVisible();
    await goOffline(page);
    await page.getByTitle('View coverage stats').click();
    await expect(page.getByText(/Failed to fetch|Couldn't load/).first()).toBeVisible();
    await expect(page.getByText(/Showing what was saved/)).toHaveCount(0);
});
