import { acquireMapBudget, bboxSqDeg, withMapBudget } from './mapBudget';
import { ServerBusyError } from './apiErrors';

const settled = () => new Promise(resolve => setImmediate(resolve));

describe('map budget (#304)', () => {
    it('runs ordinary requests side by side but makes a second huge one wait', async () => {
        const small = await Promise.all(Array.from({ length: 10 }, () => acquireMapBudget(0.01)));
        small.forEach(release => release());

        const first = await acquireMapBudget(0.15);
        let secondStarted = false;
        const second = acquireMapBudget(0.15).then(release => { secondStarted = true; return release; });
        await settled();
        expect(secondStarted).toBe(false);

        (await acquireMapBudget(0.01))(); // a small request still gets through
        first();
        (await second)();
        expect(secondStarted).toBe(true);
    });

    it('runs an area over the whole budget on its own rather than never', async () => {
        const release = await acquireMapBudget(5);
        release();
        release(); // releasing twice gives nothing extra back
        const a = await acquireMapBudget(0.2);
        let started = false;
        const b = acquireMapBudget(0.2).then(r => { started = true; return r; });
        await settled();
        expect(started).toBe(false);
        a();
        (await b)();
    });

    it('turns requests away once too many are waiting', async () => {
        const holder = await acquireMapBudget(0.2);
        const queued = Array.from({ length: 20 }, () => acquireMapBudget(0.2));
        await expect(acquireMapBudget(0.2)).rejects.toBeInstanceOf(ServerBusyError);
        holder();
        for (const q of queued) (await q)();
    });

    it('gives the budget back when the work fails', async () => {
        const bbox = { south: 40, north: 40.4, west: -105, east: -104.6 };
        await expect(withMapBudget(bbox, async () => { throw new Error('overpass down'); })).rejects.toThrow('overpass down');
        await expect(withMapBudget(bbox, async () => 'ok')).resolves.toBe('ok');
    });

    it('charges nothing for a box too wide to be fetched', () => {
        expect(bboxSqDeg({ south: 40, north: 40.1, west: -105, east: -104.9 })).toBeCloseTo(0.01);
        expect(bboxSqDeg({ south: 40, north: 41, west: -105, east: -104 })).toBe(0);
    });
});
