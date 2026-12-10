let recordTickResult: typeof import('./worker-tick-loop').recordTickResult;
let tick: typeof import('./worker-tick-loop').tick;
let MAX_CONSECUTIVE_FAILURES: number;

const mockExit = () => jest.fn<never, Parameters<typeof process.exit>>();

describe('worker-tick-loop failure tracking', () => {
    beforeEach(() => {
        jest.resetModules();
        ({ recordTickResult, tick, MAX_CONSECUTIVE_FAILURES } = require('./worker-tick-loop'));
    });

    test('resets failure count on success', () => {
        expect(recordTickResult(true, 5)).toBe(0);
    });

    test('increments failure count on failure', () => {
        expect(recordTickResult(false, 5)).toBe(6);
    });

    test('tick exits the process once consecutive failures hit the threshold', async () => {
        const failingFetch = jest.fn().mockRejectedValue(new Error('fetch failed'));
        const exitFn = mockExit();

        for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
            await tick(failingFetch, exitFn);
        }

        expect(exitFn).toHaveBeenCalledTimes(1);
        expect(exitFn).toHaveBeenCalledWith(1);
    });

    test('tick does not exit while a success resets the streak', async () => {
        const fetchFn = jest
            .fn()
            .mockRejectedValueOnce(new Error('fetch failed'))
            .mockResolvedValueOnce({ ok: true, status: 200 });
        const exitFn = mockExit();

        await tick(fetchFn, exitFn);
        await tick(fetchFn, exitFn);

        expect(exitFn).not.toHaveBeenCalled();
    });

    test('tick counts non-2xx HTTP responses toward the failure threshold (#254)', async () => {
        const errorFetch = jest.fn().mockResolvedValue({ ok: false, status: 500 });
        const exitFn = mockExit();

        for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
            await tick(errorFetch, exitFn);
        }

        expect(exitFn).toHaveBeenCalledTimes(1);
        expect(exitFn).toHaveBeenCalledWith(1);
    });

    test('tick returns true when work was processed so the loop skips the idle sleep (#265)', async () => {
        const busyFetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ processed: true, athleteSync: { processed: false } }),
        });
        const idleFetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ processed: false, athleteSync: { processed: false } }),
        });
        expect(await tick(busyFetch, mockExit())).toBe(true);
        expect(await tick(idleFetch, mockExit())).toBe(false);
    });
});
