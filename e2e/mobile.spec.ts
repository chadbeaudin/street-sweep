import { test, expect } from '@playwright/test';
import { E2E_BASE_URL, E2E_SESSION_TOKEN } from './env';

test('mobile layout renders phone menu with Suggest Route and bottom toolbar (#251, #255)', async ({ page, context }) => {
    await context.route(url => url.hostname !== 'localhost', route => route.abort());
    await context.addCookies([{ name: 'next-auth.session-token', value: E2E_SESSION_TOKEN, url: E2E_BASE_URL }]);
    await page.addInitScript(() => localStorage.setItem('streetsweep_seen_tutorial', '1'));

    await page.goto('/');
    await expect(page.locator('.leaflet-container')).toBeVisible();

    const moreButton = page.getByRole('button', { name: 'More' });
    await expect(moreButton).toBeVisible();
    await moreButton.click();
    await expect(page.getByRole('button', { name: 'Suggest Route' })).toBeVisible();
    await moreButton.click();

    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Redo' })).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
});
