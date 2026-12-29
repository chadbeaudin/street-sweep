import { test, expect } from '@playwright/test';
import { E2E_BASE_URL, E2E_LIVE, E2E_SESSION_TOKEN } from './env';
import { test as phone, openApp, addPoints, offStreetLegs, waypoints, CORNERS as C } from './app';

test('mobile layout renders phone menu with Suggest Route and bottom toolbar (#251, #255)', async ({ page, context }) => {
    await context.route(url => url.hostname !== 'localhost', route => route.abort());
    await context.addCookies([{ name: 'next-auth.session-token', value: E2E_SESSION_TOKEN, url: E2E_BASE_URL }]);
    await page.addInitScript(() => localStorage.setItem('streetsweep_seen_tutorial', '1'));

    const ridesResponse = page.waitForResponse(r => r.url().endsWith('/api/strava/activities'));
    await page.goto('/');
    await expect(page.locator('.leaflet-container')).toBeVisible();
    await ridesResponse;
    await page.getByRole('button', { name: 'Cycling' }).click();

    const moreButton = page.getByRole('button', { name: 'More' });
    await expect(moreButton).toBeVisible();
    await moreButton.click();
    await expect(page.getByRole('button', { name: 'Import Route' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Suggest a Route' })).toBeVisible();
    await page.mouse.click(10, 10);

    const generateButton = page.getByRole('button', { name: 'Generate Route' });
    await expect(generateButton).toBeVisible();
    await expect(generateButton).toBeDisabled();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
});

phone('a route can be built, exported and cleared on a phone', async ({ page, rider }) => {
    phone.skip(E2E_LIVE, 'measured against the fixture streets');
    void rider;
    await openApp(page);
    const route = await addPoints(page, [C.firstAndMagnolia, C.pacificAndCrestline]);
    expect(offStreetLegs(route)).toEqual([]);
    await expect(page.getByText(/^miles$/i)).toBeVisible();
    await page.getByRole('button', { name: 'Export' }).click();
    await expect(page.getByRole('button', { name: 'GPX' }).last()).toBeVisible();
    await page.mouse.click(200, 420);
    await page.getByRole('button', { name: 'Start Over' }).click();
    await expect(waypoints(page)).toHaveCount(0);
});
