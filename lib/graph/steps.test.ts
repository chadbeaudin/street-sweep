import { runInSlices, runToEnd } from './steps';

function* busyWork(steps: number, msEach: number): Generator<void, string, void> {
    for (let i = 0; i < steps; i++) {
        const until = Date.now() + msEach;
        while (Date.now() < until) { /* work */ }
        yield;
    }
    return 'done';
}

describe('routing work runners (#306)', () => {
    it('return the same result', async () => {
        expect(runToEnd(busyWork(3, 0))).toBe('done');
        await expect(runInSlices(busyWork(3, 0))).resolves.toBe('done');
    });

    it('runInSlices lets other work in part-way through', async () => {
        let ticks = 0;
        const ticker = setInterval(() => ticks++, 1);
        await runInSlices(busyWork(20, 10));
        clearInterval(ticker);
        expect(ticks).toBeGreaterThanOrEqual(2);
    });

    it('pass on an error from the work', async () => {
        const failing = function* (): Generator<void, void, void> { yield; throw new Error('too large'); };
        expect(() => runToEnd(failing())).toThrow('too large');
        await expect(runInSlices(failing())).rejects.toThrow('too large');
    });
});
