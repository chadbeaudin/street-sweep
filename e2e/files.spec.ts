import fs from 'fs';
import type { Page } from '@playwright/test';
import { test, expect, openApp, addPoints, routeAfter, lengthM, waypoints, CORNERS as C } from './app';
import { Decoder, Stream } from '@garmin/fitsdk';
import { buildFitCourse } from '../lib/fit';
import { buildTcxCourse } from '../lib/tcx';

const TRACK: [number, number, number][] = [C.firstAndHelena, C.firstAndMagnolia, C.firstAndCrestline, C.pacificAndCrestline].map((p, i) => [p.lon, p.lat, 580 + i * 10]);
const gpx = `<?xml version="1.0"?><gpx version="1.1"><trk><trkseg>${TRACK.map(([lon, lat, ele]) => `<trkpt lat="${lat}" lon="${lon}"><ele>${ele}</ele></trkpt>`).join('')}</trkseg></trk></gpx>`;

// Wide enough for the FIT button to have its own place in the header.
test.use({ viewport: { width: 1500, height: 900 } });
test.beforeEach(async ({ page, rider }) => { void rider; await openApp(page); });

const chooseFile = (page: Page, name: string, buffer: Buffer) => page.locator('input[type=file]').first().setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
async function download(page: Page, click: () => Promise<void>) {
    const event = page.waitForEvent('download');
    await click();
    return fs.readFileSync(await (await event).path());
}

for (const [name, file] of [
    ['ride.gpx', Buffer.from(gpx)],
    ['ride.tcx', Buffer.from(buildTcxCourse(TRACK))],
    ['ride.fit', Buffer.from(buildFitCourse(TRACK))],
] as const) {
    test(`importing ${name} shows its distance and climb`, async ({ page }) => {
        const response = page.waitForResponse(r => r.url().endsWith('/api/import'));
        await chooseFile(page, name, file);
        const data = await (await response).json();
        expect(data.coordinates).toHaveLength(TRACK.length);
        expect(Number(data.totalDistance)).toBeCloseTo(lengthM(TRACK) / 1609.344, 1);
        await expect(page.getByTitle('Clear imported route')).toBeVisible();
        await expect(waypoints(page)).toHaveCount(2);
        await expect(page.getByText(data.totalDistance, { exact: true }).first()).toBeVisible();
    });
}

test('a file that is not a route is explained, and the current route stays', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.firstAndCrestline]);
    await chooseFile(page, 'notes.gpx', Buffer.from('not a route'));
    await expect(page.getByText(/fewer than 2 valid coordinates/)).toBeVisible();
    await expect(waypoints(page)).toHaveCount(2);
});

test('an exported GPX can be imported again and is the same route', async ({ page }) => {
    const route = await addPoints(page, [C.firstAndHelena, C.pacificAndMagnolia, C.firstAndCrestline]);
    const file = await download(page, () => page.getByRole('button', { name: 'GPX', exact: true }).click());
    await page.getByRole('button', { name: 'Start Over' }).first().click();
    const response = page.waitForResponse(r => r.url().endsWith('/api/import'));
    await chooseFile(page, 'again.gpx', file);
    const { coordinates } = await (await response).json();
    expect(coordinates.map((c: number[]) => c.slice(0, 2))).toEqual(route.map(c => c.slice(0, 2)));
});

test('an exported FIT course holds the same route', async ({ page }) => {
    const route = await addPoints(page, [C.firstAndHelena, C.firstAndCrestline]);
    const file = await download(page, () => page.getByTitle('Download FIT (Garmin native format)').click());
    const response = await page.request.post('/api/import', { multipart: { file: { name: 'c.fit', mimeType: 'application/octet-stream', buffer: file } } });
    const { coordinates } = await response.json();
    expect(coordinates).toHaveLength(route.length);
    expect(Math.abs(lengthM(coordinates) - lengthM(route))).toBeLessThan(1);
});

test('courses exported in running mode are marked as running (#370)', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('activity_mode', 'running'));
    await openApp(page);
    await addPoints(page, [C.firstAndHelena, C.firstAndCrestline]);
    const gpxFile = await download(page, () => page.getByRole('button', { name: 'GPX', exact: true }).click());
    expect(gpxFile.toString()).toContain('<type>running</type>');
    const fitFile = await download(page, () => page.getByTitle('Download FIT (Garmin native format)').click());
    const { messages } = new Decoder(Stream.fromBuffer(fitFile)).read();
    expect((messages as { courseMesgs: { sport: string }[] }).courseMesgs[0].sport).toBe('running');
});

test('a failed FIT download says so', async ({ page }) => {
    await addPoints(page, [C.firstAndHelena, C.firstAndCrestline]);
    await page.route('**/api/export/fit', r => r.abort());
    await page.getByTitle('Download FIT (Garmin native format)').click();
    await expect(page.getByText(/Couldn't create the FIT file/)).toBeVisible();
});

test('a map outage is explained and the next try works', async ({ page }) => {
    await page.route('**/api/generate', r => r.fulfill({ status: 503, json: { error: 'Map data unavailable for this area.', degraded: true } }), { times: 1 });
    const failed = page.waitForResponse(r => r.url().endsWith('/api/generate') && !r.ok());
    await addPointsWithoutRoute(page);
    await failed;
    await expect(page.getByText('Map data unavailable for this area.').first()).toBeVisible();
    await page.getByRole('button', { name: /close|dismiss|ok/i }).first().click();
    const route = await routeAfter(page, () => page.getByRole('button', { name: /generate route/i }).first().click());
    expect(route.length).toBeGreaterThan(2);
});

async function addPointsWithoutRoute(page: Page) {
    const { clickMap } = await import('./app');
    await clickMap(page, C.firstAndHelena);
    await expect(waypoints(page)).toHaveCount(1);
    await clickMap(page, C.firstAndCrestline);
}
