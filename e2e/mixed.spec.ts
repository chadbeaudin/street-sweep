import { test, expect, openApp, clickMap, dragMap, drawBox, drawLasso, deleteWaypoint, waypoints, trackPlans, expectGoodRoute, missedCorners, distanceTo, lengthM, pixelOf, rect, CORNERS as C } from './app';

// Areas over the grid between 1st and Pacific Ave, west to east, and one south of the freeway.
const WEST = rect(47.65665, -117.3876, 47.6549, -117.3853);
const MIDDLE = rect(47.65665, -117.3848, 47.6549, -117.3823);
const SOUTH = rect(47.6530, -117.3830, 47.6512, -117.3805);
const EAST_LASSO = [{ lat: 47.6566, lon: -117.3802 }, { lat: 47.6568, lon: -117.3778 }, { lat: 47.6558, lon: -117.3772 }, { lat: 47.6549, lon: -117.3779 }, { lat: 47.6550, lon: -117.3801 }];
const NORTH_LASSO = [{ lat: 47.6584, lon: -117.3862 }, { lat: 47.6585, lon: -117.3835 }, { lat: 47.6571, lon: -117.3834 }, { lat: 47.6570, lon: -117.3861 }];
const NW = { lat: 47.6572, lon: -117.3898 };

// Each test has its own rider, and together they are slow one after another.
test.describe.configure({ mode: 'parallel' });

test.beforeEach(async ({ page, rider }) => { void rider; await openApp(page); });

test('point, box, lasso, point, box, point, lasso, point', async ({ page }) => {
    test.setTimeout(90_000);
    const plans = trackPlans(page);
    await clickMap(page, NW);
    await plans.settled();
    for (const step of [
        () => drawBox(page, WEST),
        () => drawLasso(page, NORTH_LASSO),
        () => clickMap(page, C.pacificAndMagnolia),
        () => drawBox(page, MIDDLE),
        () => clickMap(page, C.firstAndCrestline),
        () => drawLasso(page, EAST_LASSO),
        () => clickMap(page, C.pacificAndStone),
    ]) {
        await step();
        expectGoodRoute(await plans.settled());
    }
    const plan = (await plans.settled())!;
    expect(plan.selectionBoxes).toHaveLength(2);
    expect(plan.selectionPolygons).toHaveLength(2);
    expect(plan.selectedPoints).toHaveLength(4);
    expect(plans.errors).toEqual([]);
});

test('areas first, points later, across the freeway', async ({ page }) => {
    test.setTimeout(90_000);
    const plans = trackPlans(page);
    for (const step of [
        () => drawLasso(page, EAST_LASSO),
        () => drawBox(page, SOUTH),
        () => clickMap(page, C.pacificAndHelena),
        () => drawBox(page, WEST),
    ]) {
        await step();
        expectGoodRoute(await plans.settled());
    }
    // The sweep's end is a point of its own, and can be dragged somewhere else.
    const last = (await plans.settled())!.selectedPoints.length;
    const end = waypoints(page).nth(last - 1);
    const from = (await end.boundingBox())!, to = await pixelOf(page, C.firstAndMagnolia);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
    const moved = await plans.settled();
    expectGoodRoute(moved);
    expect(distanceTo([moved.route.at(-1)!], C.firstAndMagnolia)).toBeLessThan(25);
    expect(plans.errors).toEqual([]);
});

test('editing a mixed route: move, delete, undo, redo, clear the areas', async ({ page }) => {
    test.setTimeout(120_000);
    const plans = trackPlans(page);
    for (const step of [() => clickMap(page, NW), () => drawBox(page, WEST), () => clickMap(page, C.pacificAndMagnolia), () => drawLasso(page, EAST_LASSO), () => clickMap(page, C.pacificAndStone)]) {
        await step();
        await plans.settled();
    }
    const original = (await plans.settled())!;
    expectGoodRoute(original);

    await page.waitForTimeout(600);
    await dragMap(page, [original.selectedPoints[1], C.firstAndMagnolia]);
    const moved = await plans.settled();
    expectGoodRoute(moved);
    expect(distanceTo(moved.route, C.firstAndMagnolia)).toBeLessThan(25);

    await deleteWaypoint(page, 1);
    const deleted = await plans.settled();
    expectGoodRoute(deleted);
    expect(deleted.selectedPoints).toHaveLength(moved.selectedPoints.length - 1);

    for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Undo' }).first().click();
    const undone = await plans.settled();
    expectGoodRoute(undone);
    expect(Math.round(lengthM(undone.route))).toBe(Math.round(lengthM(original.route)));

    await page.getByRole('button', { name: 'Redo' }).first().click();
    expectGoodRoute(await plans.settled());

    await page.getByTitle('Clear selection area').click();
    const cleared = await plans.settled();
    expectGoodRoute(cleared);
    expect(cleared.selectionBoxes.length + cleared.selectionPolygons.length).toBe(0);
    expect(lengthM(cleared.route)).toBeLessThan(lengthM(original.route));
    expect(plans.errors).toEqual([]);
});

test('starting from home, in running mode, avoiding a road inside the area', async ({ page }) => {
    test.setTimeout(90_000);
    const home = NW;
    const avoided = [[47.65623, -117.3848], [47.65625, -117.3823]];
    await page.evaluate(([start, road]) => {
        localStorage.setItem('activity_mode', 'running');
        localStorage.setItem('streetsweep_start', JSON.stringify({ ...(start as object), label: 'Home' }));
        localStorage.setItem('streetsweep_routing_options', JSON.stringify({ startFromHome: true, avoidedRoads: [road] }));
    }, [home, avoided]);
    await openApp(page);
    const plans = trackPlans(page);
    await drawBox(page, MIDDLE);
    await plans.settled();
    await drawLasso(page, EAST_LASSO);
    await plans.settled();
    await clickMap(page, C.pacificAndStone);
    const plan = (await plans.settled())!;
    expect(distanceTo([plan.route[0]], home)).toBeLessThan(40);
    expect(distanceTo([plan.route.at(-1)!], C.pacificAndStone)).toBeLessThan(25);
    // The avoided block's own corners don't have to be covered; everything else does.
    expect(missedCorners(plan).filter(p => !p.startsWith('47.6562'))).toEqual([]);
    expect(plans.errors).toEqual([]);
});

// Random editing, the same every run for a given seed. Whatever a rider does, the route stays on
// the streets, covers every area, and visits the points in order.
for (const seed of [1, 2, 3, 4, 5, 6, 117]) {
    test(`random mix of points, boxes, lassos, moves, deletes and undos #${seed}`, async ({ page }) => {
        test.setTimeout(180_000);
        page.setDefaultTimeout(10_000);
        let state = seed * 7919;
        const random = () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
        const spot = () => ({ lat: 47.6546 + random() * 0.0028, lon: -117.3895 + random() * 0.0135 });
        const plans = trackPlans(page);
        const log: string[] = [];
        for (let i = 0; i < 9; i++) {
            const count = await waypoints(page).count();
            const roll = random(), at = spot();
            if (roll < 0.35 || i === 0) { log.push('point'); await clickMap(page, at); }
            else if (roll < 0.5) { log.push('box'); await drawBox(page, rect(at.lat + 0.0008, at.lon - 0.001, at.lat - 0.0008, at.lon + 0.001)); }
            else if (roll < 0.65) { log.push('lasso'); await drawLasso(page, [0, 1, 2, 3, 4, 5].map(k => ({ lat: at.lat + 0.0009 * Math.sin(k * Math.PI / 3), lon: at.lon + 0.0013 * Math.cos(k * Math.PI / 3) }))); }
            else if (roll < 0.75 && count > 0) { log.push('move'); const box = (await waypoints(page).nth(Math.floor(random() * count)).boundingBox())!, to = await pixelOf(page, at); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps: 6 }); await page.mouse.up(); await page.waitForTimeout(600); }
            else if (roll < 0.85 && count > 2) {
                log.push('delete');
                // Whichever point is on top there, since points can overlap; none if a notice covers it.
                const box = (await waypoints(page).nth(Math.floor(random() * count)).boundingBox())!;
                await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
                const remove = page.getByRole('button', { name: 'Delete Waypoint' });
                if (await remove.isVisible()) await remove.click();
            }
            else if (roll < 0.95) { log.push('undo'); if (await page.getByRole('button', { name: 'Undo' }).first().isEnabled()) await page.getByRole('button', { name: 'Undo' }).first().click(); }
            else { log.push('redo'); if (await page.getByRole('button', { name: 'Redo' }).first().isEnabled()) await page.getByRole('button', { name: 'Redo' }).first().click(); }
            const plan = await plans.settled();
            expect(plans.errors, log.join(', ')).toEqual([]);
            // A single point, or nothing, has no route to check.
            if (await page.getByText(/^miles$/i).count() > 0) {
                await test.step(log.join(', '), () => expectGoodRoute(plan));
            }
        }
    });
}
