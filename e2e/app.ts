import fs from 'fs';
import path from 'path';
import { test as base, expect, type Page, type Request } from '@playwright/test';
import { haversineM } from '../lib/geometry';
import { E2E_BASE_URL } from './env';
import { fixtureRides, ridesAlong, seedRider, type Rider } from './seed';

type LatLon = { lat: number; lon: number };
type Coord = [number, number, ...(number | null)[]]; // [lon, lat, ...]

// Real corners in the fixture area (e2e/fixtures/osm.json), an ordinary two-way street grid.
export const CORNERS = {
    firstAndHelena: { lat: 47.65621, lon: -117.38721 },
    firstAndMagnolia: { lat: 47.65623, lon: -117.38270 },
    firstAndCrestline: { lat: 47.65625, lon: -117.37970 },
    pacificAndHelena: { lat: 47.65519, lon: -117.38719 },
    pacificAndMagnolia: { lat: 47.65521, lon: -117.38270 },
    pacificAndCrestline: { lat: 47.65523, lon: -117.37970 },
    pacificAndStone: { lat: 47.65524, lon: -117.37672 },
};
export const between = (a: LatLon, b: LatLon, t: number): LatLon => ({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t });

let riders = 0;

// `rider`: a signed-in rider nobody else is using, so tests can change settings and run side by side.
// `riddenStreets`: the streets that rider has ridden, instead of the usual two.
export const test = base.extend<{ rider: Rider; riddenStreets: string[] }>({
    riddenStreets: [[], { option: true }],
    context: async ({ context }, use, info) => {
        // Map tiles and anything else off-box are dropped so the run never depends on the network.
        await context.route(url => url.hostname !== 'localhost', route => route.abort());
        // The API's per-address limits would otherwise be shared by every test.
        await context.setExtraHTTPHeaders({ 'x-forwarded-for': `10.${info.workerIndex % 250}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` });
        await context.addInitScript(() => {
            localStorage.setItem('streetsweep_seen_tutorial', '1');
            if (!localStorage.getItem('activity_mode')) localStorage.setItem('activity_mode', 'cycling');
            localStorage.setItem('streetsweep_hide_export_tips', '1');
        });
        await use(context);
    },
    rider: async ({ context, riddenStreets }, use, info) => {
        const n = info.workerIndex * 1000 + riders++;
        const rider: Rider = { userId: `e2e-user-${n}`, athleteId: String(991_000_000 + n), sessionToken: `e2e-session-${n}`, name: 'Test Rider', firstActivityId: 5_000_000 + n * 100 };
        await seedRider(rider, riddenStreets.length > 0 ? ridesAlong(riddenStreets) : undefined);
        await context.addCookies([{ name: 'next-auth.session-token', value: rider.sessionToken, url: E2E_BASE_URL }]);
        await use(rider);
    },
});
export { expect };

export async function openApp(page: Page) {
    // Not asked for again when this browser already has the rides, as after a reload.
    const rides = page.waitForResponse(r => r.url().endsWith('/api/strava/activities'), { timeout: 4000 }).catch(() => null);
    await page.goto('/');
    await expect(page.locator('.leaflet-container')).toBeVisible();
    await rides;
    await expect(page.getByText('Welcome to StreetSweep')).toHaveCount(0);
    await expect(page.getByText('Syncing Strava')).toHaveCount(0);
    // Geolocation puts the map on the fixture area; clicks before that would land somewhere else.
    await expect.poll(async () => Math.abs((await mapView(page)).lat - 47.655)).toBeLessThan(0.01);
}

// Where the map is, worked out from a tile's address and its place on screen.
async function mapView(page: Page) {
    return page.evaluate(() => {
        const tiles = [...document.querySelectorAll<HTMLImageElement>('.leaflet-tile-pane img.leaflet-tile')];
        const tile = tiles[tiles.length - 1];
        const [, z, x, y] = tile ? /\/(\d+)\/(\d+)\/(\d+)/.exec(tile.src)!.map(Number) : [0, 0, 0, 0];
        const rect = tile?.getBoundingClientRect() ?? new DOMRect();
        const map = document.querySelector('.leaflet-container')!.getBoundingClientRect();
        const world = rect.width * 2 ** z;
        const left = rect.x - x * rect.width, top = rect.y - y * rect.height;
        const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (map.y + map.height / 2 - top) / world))) * 180 / Math.PI;
        return { world, left, top, lat };
    });
}

export async function pixelOf(page: Page, { lat, lon }: LatLon) {
    const { world, left, top } = await mapView(page);
    const y = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;
    return { x: left + (lon + 180) / 360 * world, y: top + y * world };
}

export async function clickMap(page: Page, at: LatLon) {
    const { x, y } = await pixelOf(page, at);
    await page.mouse.click(x, y);
}

export async function dragMap(page: Page, points: LatLon[]) {
    const pixels = [];
    for (const p of points) pixels.push(await pixelOf(page, p));
    await page.mouse.move(pixels[0].x, pixels[0].y);
    await page.mouse.down();
    for (const { x, y } of pixels.slice(1)) await page.mouse.move(x, y, { steps: 8 });
    await page.mouse.up();
}

export const waypoints = (page: Page) => page.getByTitle(/Drag to move, right-click|Start and finish/);

export async function deleteWaypoint(page: Page, index: number) {
    await waypoints(page).nth(index).click({ button: 'right' });
    await page.getByRole('button', { name: 'Delete Waypoint' }).click();
}

// Runs `action`, then waits for the route that results from it.
export async function routeAfter(page: Page, action: () => Promise<unknown>): Promise<Coord[]> {
    const response = page.waitForResponse(r => r.url().endsWith('/api/generate') && r.ok());
    await action();
    const { features } = await (await response).json();
    return features[0].geometry.coordinates;
}

// Each click waits for the app to have routed the one before, as a rider watching the map would.
export async function addPoints(page: Page, points: LatLon[]): Promise<Coord[]> {
    let route: Coord[] = [];
    for (const p of points) {
        const before = await waypoints(page).count();
        const step = page.waitForResponse(r => r.url().endsWith('/api/step'));
        if (before === 0) { await clickMap(page, p); await step; } else route = await routeAfter(page, () => clickMap(page, p));
        await expect(waypoints(page)).toHaveCount(before + 1);
    }
    return route;
}

export const lengthM = (route: Coord[]) => route.slice(1).reduce((m, p, i) => m + haversineM(route[i][1], route[i][0], p[1], p[0]), 0);
export const distanceTo = (route: Coord[], p: LatLon) => Math.min(...route.map(c => haversineM(c[1], c[0], p.lat, p.lon)));
export const endsNear = (route: Coord[], p: LatLon) => haversineM(route.at(-1)![1], route.at(-1)![0], p.lat, p.lon);

interface Way { tags: Record<string, string>; geometry: LatLon[] }
export const fixtureWays = (JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'osm.json'), 'utf8')) as { elements: Way[] }).elements;
const M_LAT = 111_320, M_LON = M_LAT * Math.cos(47.655 * Math.PI / 180);

function metersFromStreet(p: LatLon): number {
    let best = Infinity;
    for (const { geometry } of fixtureWays) {
        for (let i = 1; i < geometry.length; i++) {
            const a = geometry[i - 1], b = geometry[i];
            const px = (p.lon - a.lon) * M_LON, py = (p.lat - a.lat) * M_LAT;
            const bx = (b.lon - a.lon) * M_LON, by = (b.lat - a.lat) * M_LAT;
            const t = Math.max(0, Math.min(1, (px * bx + py * by) / (bx * bx + by * by || 1)));
            best = Math.min(best, Math.hypot(px - t * bx, py - t * by));
        }
    }
    return best;
}

// Stretches of a route that leave the streets: what a rider sees as a straight line across blocks.
export function offStreetLegs(route: Coord[]): string[] {
    return route.slice(1).flatMap((to, i) => {
        const from = route[i];
        const strays = [0.25, 0.5, 0.75].some(t => metersFromStreet({ lon: from[0] + (to[0] - from[0]) * t, lat: from[1] + (to[1] - from[1]) * t }) > 8);
        return strays ? [`${from.slice(0, 2)} -> ${to.slice(0, 2)}`] : [];
    });
}

export const rect = (north: number, west: number, south: number, east: number): LatLon[] => [{ lat: north, lon: west }, { lat: south, lon: east }];

export async function drawBox(page: Page, corners: LatLon[]) {
    await page.getByTitle('Area Selection (A)').click();
    await dragMap(page, corners);
}
export async function drawLasso(page: Page, outline: LatLon[]) {
    await page.getByTitle('Lasso Selection (L)').click();
    await dragMap(page, [...outline, outline[0]]);
}

// What the page last asked for and the route it got.
export interface Plan {
    selectedPoints: LatLon[];
    selectionBoxes: { north: number; south: number; east: number; west: number }[];
    selectionPolygons: [number, number][][];
    riddenRoads: string[];
    route: Coord[];
}

// Keeps the latest plan, and waits for the page to finish working after an edit.
export function trackPlans(page: Page) {
    const busy = new Set<Request>();
    let lastActivity = Date.now(), plan: Plan | null = null;
    const errors: string[] = [];
    const done = (r: Request) => { if (busy.delete(r)) lastActivity = Date.now(); };
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/\/api\/(step|generate)$/.test(r.url())) { busy.add(r); lastActivity = Date.now(); } });
    page.on('requestfailed', done); // replaced by a newer request
    page.on('requestfinished', async r => {
        if (!busy.has(r)) return;
        const response = (await r.response())!;
        const body = await response.json().catch(() => null);
        if (!response.ok()) errors.push(`${new URL(r.url()).pathname} ${response.status()}: ${body?.error}`);
        else if (r.url().endsWith('/api/generate') && body) plan = body.features.length > 0 ? { ...r.postDataJSON(), route: body.features[0].geometry.coordinates } : null;
        done(r);
    });
    return {
        errors,
        // The page waits 1.5 s after an edit before it asks for a route.
        async settled(): Promise<Plan | null> {
            lastActivity = Date.now();
            await expect.poll(() => busy.size === 0 && Date.now() - lastActivity > 1900, { timeout: 30_000, intervals: [100] }).toBe(true);
            return plan;
        },
    };
}

const STREETS = new Set(['residential', 'tertiary', 'unclassified', 'secondary', 'primary']);
const inPolygon = (p: LatLon, polygon: [number, number][]) => polygon.reduce((inside, [lat, lon], i) => {
    const [prevLat, prevLon] = polygon[(i + polygon.length - 1) % polygon.length];
    return (lon > p.lon) !== (prevLon > p.lon) && p.lat < (prevLat - lat) * (p.lon - lon) / (prevLon - lon) + lat ? !inside : inside;
}, false);

// Street corners inside the drawn areas that the route misses, other than streets already ridden.
export function missedCorners({ selectionBoxes, selectionPolygons, route }: Plan): string[] {
    const ridden = fixtureRides().map(r => r.poly.map(([lat, lon]) => [lon, lat] as Coord));
    return fixtureWays.filter(w => STREETS.has(w.tags.highway)).flatMap(w => w.geometry)
        .filter(p => selectionBoxes.some(b => p.lat < b.north && p.lat > b.south && p.lon > b.west && p.lon < b.east) || selectionPolygons.some(poly => inPolygon(p, poly)))
        .filter(p => ridden.every(line => distanceTo(line, p) > 60))
        .filter(p => distanceTo(route, p) > 10)
        .map(p => `${p.lat},${p.lon}`);
}

// Checks everything that must hold for any mix of points and areas.
export function expectGoodRoute(plan: Plan | null): asserts plan is Plan {
    expect(plan, 'no route was built').not.toBeNull();
    const { route, selectedPoints } = plan!;
    expect(offStreetLegs(route), 'the route leaves the streets').toEqual([]);
    expect(missedCorners(plan!), 'streets inside an area are missed').toEqual([]);
    let at = 0;
    for (const [i, p] of selectedPoints.entries()) {
        const next = route.findIndex((c, j) => j >= at && (distanceTo([c], p) < 25 || (j > 0 && nearSegment(route[j - 1], c, p))));
        expect(next, `point ${i + 1} is not reached in order`).toBeGreaterThanOrEqual(0);
        at = next;
    }
    if (selectedPoints.length > 0) expect(endsNear(route, selectedPoints.at(-1)!), 'the route does not end at the last point').toBeLessThan(25);
}

function nearSegment(a: Coord, b: Coord, p: LatLon): boolean {
    const bx = (b[0] - a[0]) * M_LON, by = (b[1] - a[1]) * M_LAT, px = (p.lon - a[0]) * M_LON, py = (p.lat - a[1]) * M_LAT;
    const t = Math.max(0, Math.min(1, (px * bx + py * by) / (bx * bx + by * by || 1)));
    return Math.hypot(px - t * bx, py - t * by) < 25;
}
