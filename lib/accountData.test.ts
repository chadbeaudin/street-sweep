/**
 * @jest-environment jsdom
 */

const calls: string[] = [];
const mockSignOut = jest.fn();
jest.mock('next-auth/react', () => ({ signOut: (...args: unknown[]) => mockSignOut(...args) }));

import { ROUTING_OPTIONS_KEY, START_POINT_KEY, signOutAndClear } from './accountData';
import { getCachedRoads, setCachedRoads, getCachedPrecomputedRoads, setCachedPrecomputedRoads, rideCacheKey, getSavedResponse, saveResponse } from './stravaCache';

// Just enough of IndexedDB for lib/stravaCache.ts: one object store of whole values.
function fakeIndexedDB() {
    const store = new Map<string, unknown>();
    const request = (run: () => unknown) => {
        const req: { result?: unknown; onsuccess?: () => void } = {};
        queueMicrotask(() => { req.result = run(); req.onsuccess?.(); });
        return req;
    };
    const objectStore = () => ({
        get: (key: string) => request(() => store.get(key)),
        put: (value: unknown, key: string) => request(() => { store.set(key, value); }),
        delete: (key: string | { lower: string; upper: string }) => request(() => {
            if (typeof key === 'string') {
                calls.push(`clear ${key}`);
                store.delete(key);
                return;
            }
            calls.push(`clear ${key.lower}*`);
            for (const k of [...store.keys()]) if (k >= key.lower && k <= key.upper) store.delete(k);
        }),
    });
    return { open: () => request(() => ({ transaction: () => ({ objectStore }) })) };
}

const road: [number, number][] = [[47.6, -117.4], [47.61, -117.41]];
const riderA = rideCacheKey('111', 'cycling');
const riderB = rideCacheKey('222', 'cycling');

beforeEach(async () => {
    calls.length = 0;
    mockSignOut.mockReset().mockImplementation(async () => { calls.push('signOut'); });
    localStorage.clear();
    Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDB(), configurable: true });
    Object.defineProperty(globalThis, 'IDBKeyRange', { value: { bound: (lower: string, upper: string) => ({ lower, upper }) }, configurable: true });
    await setCachedRoads([road], [100], ['Ride'], riderA);
    await setCachedPrecomputedRoads({ '1,1': [road] }, null, riderA);
});

describe('ride caches', () => {
    it('return rides only to the rider they belong to', async () => {
        expect((await getCachedRoads(riderA))?.roads).toEqual([road]);
        expect(await getCachedPrecomputedRoads(riderA)).toEqual({ '1,1': [road] });
        expect(await getCachedRoads(riderB)).toBeNull();
        expect(await getCachedPrecomputedRoads(riderB)).toBeNull();
    });

    it('keep cycling and running apart', async () => {
        expect(await getCachedRoads(rideCacheKey('111', 'running'))).toBeNull();
    });

    it('keep old rides, marked for a refresh, and old matched roads, so they show offline (#352)', async () => {
        expect((await getCachedRoads(riderA))?.fresh).toBe(true);
        const later = Date.now() + 30 * 24 * 60 * 60 * 1000;
        jest.spyOn(Date, 'now').mockReturnValue(later);
        expect(await getCachedRoads(riderA)).toMatchObject({ roads: [road], fresh: false });
        expect(await getCachedPrecomputedRoads(riderA)).toEqual({ '1,1': [road] });
        jest.restoreAllMocks();
    });
});

describe('signOutAndClear', () => {
    it('clears both ride caches before signing out', async () => {
        await signOutAndClear();
        expect(await getCachedRoads(riderA)).toBeNull();
        expect(await getCachedPrecomputedRoads(riderA)).toBeNull();
        expect(calls).toEqual(['clear ridden_roads', 'clear precomputed_ridden_roads', 'clear saved_response:*', 'signOut']);
    });

    it('clears the stats saved for offline (#352)', async () => {
        await saveResponse('stats:cycling', { totalActivities: 3 });
        await saveResponse('stats:running', { ok: true });
        expect((await getSavedResponse('stats:cycling'))?.data).toEqual({ totalActivities: 3 });
        await signOutAndClear();
        expect(await getSavedResponse('stats:cycling')).toBeNull();
        expect(await getSavedResponse('stats:running')).toBeNull();
        expect((await getCachedRoads(riderA))).toBeNull();
    });

    it("drops the account's marked roads and Garmin email but keeps this browser's own settings", async () => {
        localStorage.setItem(ROUTING_OPTIONS_KEY, JSON.stringify({ avoidGravel: true, avoidedRoads: [road], preferredRoads: [road] }));
        localStorage.setItem('garmin_email', 'rider@example.com');
        localStorage.setItem('streetsweep_last_user', JSON.stringify({ athleteId: '111' }));
        localStorage.setItem('activity_mode', 'running');
        await signOutAndClear();
        expect(JSON.parse(localStorage.getItem(ROUTING_OPTIONS_KEY)!)).toEqual({ avoidGravel: true, avoidedRoads: [], preferredRoads: [] });
        expect(localStorage.getItem('streetsweep_last_user')).toBeNull();
        expect(localStorage.getItem('garmin_email')).toBeNull();
        expect(localStorage.getItem('activity_mode')).toBe('running');
    });

    it('clears the saved start point (#315)', async () => {
        localStorage.setItem(START_POINT_KEY, JSON.stringify({ lat: 47.6, lon: -117.4, label: 'Riverfront Park' }));
        await signOutAndClear();
        expect(localStorage.getItem(START_POINT_KEY)).toBeNull();
    });

    it('still signs out when stored settings are malformed', async () => {
        localStorage.setItem(ROUTING_OPTIONS_KEY, '{oops');
        await signOutAndClear({ callbackUrl: '/' });
        expect(mockSignOut).toHaveBeenCalledWith({ callbackUrl: '/' });
    });
});
