import { test, expect } from '@playwright/test';

test('the app opens offline after a single visit (#314)', async ({ page, context }) => {
    await context.route(url => url.hostname !== 'localhost', route => route.abort());
    await page.goto('/');
    await expect(page.locator('.leaflet-container')).toBeVisible();
    await expect.poll(() => page.evaluate(async () => {
        const loaded = performance.getEntriesByType('resource').map(r => r.name).filter(url => url.includes('/_next/static/'));
        const saved = await Promise.all(loaded.map(url => caches.match(url)));
        return loaded.length > 0 && saved.every(Boolean);
    })).toBe(true);

    await context.setOffline(true);
    await page.goto('/');
    await expect(page.locator('.leaflet-container')).toBeVisible();
});
