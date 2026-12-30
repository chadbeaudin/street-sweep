jest.mock('./prisma', () => ({
    prisma: {
        stravaSyncEvent: { groupBy: jest.fn(), findMany: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn() },
        stravaActivityCache: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn(), deleteMany: jest.fn() },
        stravaActivityDetail: { upsert: jest.fn(), deleteMany: jest.fn() },
        stravaActivityStream: { deleteMany: jest.fn() },
        statsCache: { findMany: jest.fn(), deleteMany: jest.fn() },
        riddenRoadsTile: { findMany: jest.fn(), deleteMany: jest.fn() },
        riddenRoadsJob: { deleteMany: jest.fn() },
        ftpReadingCache: { deleteMany: jest.fn() },
        account: { findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
        user: { findUnique: jest.fn() },
        $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
    },
}));
jest.mock('./strava', () => ({
    fetchStravaActivity: jest.fn(),
    getStravaAccessToken: jest.fn(),
    resolveAthleteId: jest.fn(),
    syncActivities: jest.fn(),
    StravaTokenRejectedError: class extends Error {},
}));
jest.mock('./statsCompute', () => ({
    recomputeStats: jest.fn(),
    statsCacheKey: (id: string, mode: string) => mode === 'running' ? `${id}__running` : id,
}));
jest.mock('./athleteSyncQueue', () => ({ enqueueAthleteSync: jest.fn() }));
jest.mock('./routeCredit', () => ({ creditMatchingActivities: jest.fn() }));
jest.mock('./tokenCrypto', () => ({ decryptToken: (v: string) => `dec:${v}`, encryptToken: (v: string) => v }));
jest.mock('./riddenRoadsRefresh', () => ({
    ...jest.requireActual('./riddenRoadsRefresh'),
    refreshRiddenRoadsInBackground: jest.fn(),
    decryptJobCreds: (v: string) => JSON.parse(v),
}));

import polyline from '@mapbox/polyline';
import { tickAthleteSyncWorker, enqueueDueResync, DEBOUNCE_MS } from './athleteSyncWorker';
import { prisma } from './prisma';
import { fetchStravaActivity, getStravaAccessToken, syncActivities, StravaTokenRejectedError } from './strava';
import { recomputeStats } from './statsCompute';
import { enqueueAthleteSync } from './athleteSyncQueue';
import { refreshRiddenRoadsInBackground, tilesForBbox } from './riddenRoadsRefresh';
import { creditMatchingActivities } from './routeCredit';
import * as metrics from './metrics';

const p = prisma as any;
const TRACK = polyline.encode([[47.65, -117.42], [47.66, -117.43]]);
const ride = (id: number, start = '2026-10-01T00:00:00Z', type = 'Ride') => ({ id, name: `ride ${id}`, map: { summary_polyline: TRACK }, start_date: start, type });
const event = (overrides: Record<string, unknown>) => ({ id: 1, athleteId: '42', aspect: 'create', activityId: null, mode: null, credsEncrypted: null, attempts: 0, availableAt: new Date(0), createdAt: new Date(0), ...overrides });
let clock = 1_000_000_000_000;
const tick = () => tickAthleteSyncWorker((clock += 10 * 60 * 1000));

function queue(...events: ReturnType<typeof event>[]) {
    p.stravaSyncEvent.groupBy.mockResolvedValue(events.length ? [{ athleteId: '42' }] : []);
    p.stravaSyncEvent.findMany.mockResolvedValue(events);
    p.stravaSyncEvent.updateMany.mockResolvedValue({ count: events.length });
}

beforeEach(() => {
    p.$transaction.mockImplementation((ops: unknown[]) => Promise.all(ops));
    p.account.findFirst.mockResolvedValue({ refresh_token: 'enc' });
    p.account.findMany.mockResolvedValue([]);
    p.statsCache.findMany.mockResolvedValue([]);
    p.riddenRoadsTile.findMany.mockResolvedValue([]);
    p.user.findUnique.mockResolvedValue({ id: 'user-42' });
    (creditMatchingActivities as jest.Mock).mockResolvedValue(0);
    (getStravaAccessToken as jest.Mock).mockResolvedValue('token');
});

describe('tickAthleteSyncWorker (#118)', () => {
    it('only claims athletes whose events have been quiet for the debounce window', async () => {
        queue();
        const now = clock += 10 * 60 * 1000;
        expect(await tickAthleteSyncWorker(now)).toEqual({ processed: false });
        const args = p.stravaSyncEvent.groupBy.mock.calls[0][0];
        expect(args.having.createdAt._max.lte).toEqual(new Date(now - DEBOUNCE_MS));
    });

    it('skips events another tick has already claimed, so a long run is never processed twice', async () => {
        queue(event({ aspect: 'create', activityId: '2' }));
        p.stravaSyncEvent.updateMany.mockResolvedValue({ count: 0 });
        expect(await tick()).toEqual({ processed: false });
        expect(getStravaAccessToken).not.toHaveBeenCalled();
        expect(p.stravaSyncEvent.deleteMany).not.toHaveBeenCalled();
    });

    it('only considers unclaimed events or claims abandoned for 30 minutes', async () => {
        queue();
        const now = clock += 10 * 60 * 1000;
        await tickAthleteSyncWorker(now);
        expect(p.stravaSyncEvent.groupBy.mock.calls[0][0].where.OR).toEqual([{ claimedAt: null }, { claimedAt: { lt: new Date(now - 30 * 60 * 1000) } }]);
    });

    it('applies a new ride: adds it to the cached list, stores its full track, recomputes stats and rematches its cached tiles', async () => {
        const existingTile = tilesForBbox({ south: 47.65, north: 47.65, west: -117.42, east: -117.42 })[0];
        queue(event({ id: 7, aspect: 'create', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [ride(1, '2026-09-01T00:00:00Z')] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(2), fullPolyline: 'full' });
        p.riddenRoadsTile.findMany.mockResolvedValue([{ tile: existingTile }]);

        expect(await tick()).toEqual({ processed: true, athleteId: '42' });

        expect(fetchStravaActivity).toHaveBeenCalledWith('token', '2');
        const saved = p.stravaActivityCache.update.mock.calls[0][0].data.activities;
        expect(saved.map((a: { id: number }) => a.id)).toEqual([2, 1]);
        expect(p.stravaActivityDetail.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { activityId: '2' } }));
        expect(recomputeStats).toHaveBeenCalledWith('42', { refreshToken: 'dec:enc', athleteId: '42' }, 'cycling');
        expect(refreshRiddenRoadsInBackground).toHaveBeenCalledWith('42', { refreshToken: 'dec:enc', athleteId: '42' }, 'cycling', [existingTile]);
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [7] } } });
    });

    it('rematches tiles a new ride crosses on a straight road, not only those with a point in them', async () => {
        queue(event({ id: 8, aspect: 'create', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [] });
        const straight = { ...ride(2), map: { summary_polyline: polyline.encode([[47.65, -117.42], [47.65, -117.30]]) } };
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: straight });
        await tick();
        const asked = p.riddenRoadsTile.findMany.mock.calls[0][0].where.tile.in;
        expect(asked).toEqual(expect.arrayContaining(tilesForBbox({ south: 47.65, north: 47.65, west: -117.36, east: -117.36 })));
    });

    it('credits a newly delivered ride on Strava before the slower stats recompute (#122)', async () => {
        queue(event({ aspect: 'create', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(2) });
        const order: string[] = [];
        (creditMatchingActivities as jest.Mock).mockImplementation(async () => { order.push('credit'); return 1; });
        (recomputeStats as jest.Mock).mockImplementation(async () => { order.push('stats'); });

        await tick();

        expect(p.user.findUnique).toHaveBeenCalledWith({ where: { athleteId: '42' }, select: { id: true } });
        expect(creditMatchingActivities).toHaveBeenCalledWith('user-42');
        expect(order).toEqual(['credit', 'stats']);
    });

    it('still finishes the batch when crediting fails, and skips athletes with no account (#122)', async () => {
        queue(event({ aspect: 'create', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(2) });
        (creditMatchingActivities as jest.Mock).mockRejectedValue(new Error('strava down'));
        await tick();
        expect(recomputeStats).toHaveBeenCalled();
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalled();

        queue(event({ aspect: 'create', activityId: '3' }));
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(3) });
        p.user.findUnique.mockResolvedValue(null);
        (creditMatchingActivities as jest.Mock).mockClear();
        await tick();
        expect(creditMatchingActivities).not.toHaveBeenCalled();
    });

    it('forwards the owner\'s new ride to the bridge, and finishes the batch when the bridge is down (#138)', async () => {
        const env = process.env;
        const originalFetch = global.fetch;
        process.env = { ...env, BRIDGE_URL: 'http://bridge:8095/events', BRIDGE_SECRET: 's', BRIDGE_ATHLETE_ID: '42' };
        global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            queue(event({ id: 7, aspect: 'create', activityId: '2' }));
            p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [] });
            (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(2) });

            expect(await tick()).toEqual({ processed: true, athleteId: '42' });

            expect(global.fetch).toHaveBeenCalledWith('https://www.strava.com/api/v3/activities/2', expect.anything());
            expect(recomputeStats).toHaveBeenCalled();
            expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [7] } } });
        } finally {
            process.env = env;
            global.fetch = originalFetch;
        }
    });

    it('does not run the credit check when the activity list did not change (#122)', async () => {
        queue(event({ aspect: 'recompute', mode: 'cycling' }));
        await tick();
        expect(creditMatchingActivities).not.toHaveBeenCalled();
    });

    it('removes a deleted ride once Strava confirms it is gone, and drops its stored tracks', async () => {
        queue(event({ aspect: 'create', activityId: '2' }), event({ id: 2, aspect: 'delete', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [ride(1), ride(2)] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue(null);

        await tick();

        expect(fetchStravaActivity).toHaveBeenCalledTimes(1);
        expect(p.stravaActivityCache.update.mock.calls[0][0].data.activities.map((a: { id: number }) => a.id)).toEqual([1]);
        expect(p.stravaActivityDetail.deleteMany).toHaveBeenCalledWith({ where: { activityId: '2' } });
        expect(p.stravaActivityStream.deleteMany).toHaveBeenCalledWith({ where: { activityId: '2' } });
    });

    it('adds a ride with no GPS track to the stats, with no streets to match (#371)', async () => {
        queue(event({ aspect: 'create', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [ride(1, '2026-09-01T00:00:00Z')] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: { ...ride(2), map: { summary_polyline: '' } } });

        await tick();

        expect(p.stravaActivityCache.update.mock.calls[0][0].data.activities.map((a: { id: number }) => a.id)).toEqual([2, 1]);
        expect(recomputeStats).toHaveBeenCalled();
        expect(refreshRiddenRoadsInBackground).not.toHaveBeenCalled();
    });

    it('drops the stored tracks of a ride whose GPS track was removed on Strava (#371)', async () => {
        queue(event({ aspect: 'update', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [ride(2)] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: { ...ride(2), map: { summary_polyline: '' } } });

        await tick();

        expect(p.stravaActivityCache.update.mock.calls[0][0].data.activities).toHaveLength(1);
        expect(p.stravaActivityDetail.deleteMany).toHaveBeenCalledWith({ where: { activityId: '2' } });
        expect(p.stravaActivityStream.deleteMany).toHaveBeenCalledWith({ where: { activityId: '2' } });
    });

    it('keeps a ride a forged delete event names, since Strava still has it (#189)', async () => {
        queue(event({ aspect: 'delete', activityId: '2' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [ride(1), ride(2)] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(2) });

        await tick();

        expect(p.stravaActivityCache.update.mock.calls[0][0].data.activities.map((a: { id: number }) => a.id)).toEqual([1, 2]);
        expect(p.stravaActivityDetail.deleteMany).not.toHaveBeenCalled();
    });

    it('also recomputes running stats when the athlete has them', async () => {
        queue(event({ aspect: 'update', activityId: '1' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [ride(1)] });
        (fetchStravaActivity as jest.Mock).mockResolvedValue({ activity: ride(1) });
        p.statsCache.findMany.mockResolvedValue([{ athleteId: '42' }, { athleteId: '42__running' }]);

        await tick();

        expect((recomputeStats as jest.Mock).mock.calls.map(c => c[2]).sort()).toEqual(['cycling', 'running']);
    });

    it('recomputes just the requested mode, using the creds queued with the request', async () => {
        queue(event({ aspect: 'recompute', mode: 'running', credsEncrypted: JSON.stringify({ refreshToken: 'queued' }) }));

        await tick();

        expect(p.account.findFirst).not.toHaveBeenCalled();
        expect(recomputeStats).toHaveBeenCalledTimes(1);
        expect(recomputeStats).toHaveBeenCalledWith('42', { refreshToken: 'queued', athleteId: '42' }, 'running');
    });

    it('runs a catch-up resync and recomputes only if the list changed', async () => {
        queue(event({ aspect: 'resync' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [], fullSyncedAt: new Date() });
        (syncActivities as jest.Mock).mockResolvedValue({ activities: [], changed: false });
        await tick();
        expect((syncActivities as jest.Mock).mock.calls[0][3]).toEqual({ full: false });
        expect(recomputeStats).not.toHaveBeenCalled();

        queue(event({ aspect: 'resync' }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [], fullSyncedAt: null });
        (syncActivities as jest.Mock).mockResolvedValue({ activities: [], changed: true });
        await tick();
        expect((syncActivities as jest.Mock).mock.calls[1][3]).toEqual({ full: true });
        expect(recomputeStats).toHaveBeenCalled();
    });

    it('purges everything held for an athlete whose token Strava now rejects', async () => {
        queue(event({ aspect: 'deauthorize' }));
        (getStravaAccessToken as jest.Mock).mockRejectedValue(new StravaTokenRejectedError());

        await tick();

        expect(p.stravaActivityCache.deleteMany).toHaveBeenCalledWith({ where: { athleteId: '42' } });
        expect(p.statsCache.deleteMany).toHaveBeenCalledWith({ where: { athleteId: { in: ['42', '42__running'] } } });
        expect(p.account.updateMany).toHaveBeenCalledWith({ where: { provider: 'strava', providerAccountId: '42' }, data: { refresh_token: null, access_token: null } });
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalled();
    });

    it('ignores a forged deauthorize while the athlete\'s token still works (#189)', async () => {
        queue(event({ aspect: 'deauthorize' }));

        await tick();

        expect(p.stravaActivityCache.deleteMany).not.toHaveBeenCalled();
        expect(p.account.updateMany).not.toHaveBeenCalled();
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalled();
    });

    it('retries a deauthorize rather than purging when Strava cannot confirm it (#189)', async () => {
        queue(event({ aspect: 'deauthorize' }));
        (getStravaAccessToken as jest.Mock).mockRejectedValue(new Error('Strava is temporarily unavailable'));

        await tick();

        expect(p.stravaActivityCache.deleteMany).not.toHaveBeenCalled();
        expect(p.stravaSyncEvent.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ claimedAt: null }) }));
    });

    it('purges on a deauthorize when there is no token left to check (#189)', async () => {
        queue(event({ aspect: 'deauthorize' }));
        p.account.findFirst.mockResolvedValue(null);

        await tick();

        expect(getStravaAccessToken).not.toHaveBeenCalled();
        expect(p.stravaActivityCache.deleteMany).toHaveBeenCalledWith({ where: { athleteId: '42' } });
    });

    it('drops events for an athlete it has no credentials for', async () => {
        queue(event({ aspect: 'create', activityId: '2' }));
        p.account.findFirst.mockResolvedValue(null);

        await tick();

        expect(getStravaAccessToken).not.toHaveBeenCalled();
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalled();
    });

    it('backs off on failure and gives up after repeated attempts', async () => {
        queue(event({ aspect: 'create', activityId: '2', attempts: 1 }));
        p.stravaActivityCache.findUnique.mockResolvedValue({ athleteId: '42', activities: [] });
        (fetchStravaActivity as jest.Mock).mockRejectedValue(new Error('429'));
        await tick();
        expect(p.stravaSyncEvent.updateMany.mock.calls[0][0].data).toEqual({ claimedAt: new Date(clock), attempts: 2 });
        expect(p.stravaSyncEvent.updateMany).toHaveBeenLastCalledWith({ where: { id: { in: [1] } }, data: { claimedAt: null, availableAt: new Date(clock + 2 * 5 * 60 * 1000) } });
        expect(p.stravaSyncEvent.deleteMany).not.toHaveBeenCalled();

        queue(event({ aspect: 'create', activityId: '2', attempts: 4 }));
        await tick();
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalled();
    });
});

describe('crashed runs (#123)', () => {
    it('counts the attempt when claiming, so a run killed mid-way still counts', async () => {
        queue(event({ aspect: 'recompute', mode: 'cycling', attempts: 2 }));
        await tick();
        expect(p.stravaSyncEvent.updateMany.mock.calls[0][0].data).toEqual({ claimedAt: new Date(clock), attempts: 3 });
    });

    it('gives up on events whose earlier runs never finished, without running them again', async () => {
        queue(event({ aspect: 'recompute', mode: 'cycling', attempts: 5 }));
        expect(await tick()).toEqual({ processed: true, athleteId: '42' });
        expect(recomputeStats).not.toHaveBeenCalled();
        expect(p.stravaSyncEvent.updateMany).not.toHaveBeenCalled();
        expect(p.stravaSyncEvent.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1] } } });
    });
});

describe('enqueueDueResync (#118)', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('queues a resync for a signed-in athlete not synced in a day, skipping ones with work pending', async () => {
        const now = clock += 10 * 60 * 1000;
        p.account.findMany.mockResolvedValue([{ providerAccountId: '1' }, { providerAccountId: '2' }, { providerAccountId: '3' }]);
        p.stravaActivityCache.findMany.mockResolvedValue([
            { athleteId: '1', syncedAt: new Date(now - 2 * DAY), fullSyncedAt: new Date(now) },
            { athleteId: '2', syncedAt: new Date(now - 2 * DAY), fullSyncedAt: new Date(now) },
            { athleteId: '3', syncedAt: new Date(now), fullSyncedAt: new Date(now) },
        ]);
        p.stravaSyncEvent.findMany.mockResolvedValue([{ athleteId: '1' }]);

        expect(await enqueueDueResync(now)).toBe('2');
        expect(enqueueAthleteSync).toHaveBeenCalledWith('2', 'resync');
    });

    it('queues one when the weekly full pull is due even if recently synced', async () => {
        const now = clock += 10 * 60 * 1000;
        p.account.findMany.mockResolvedValue([{ providerAccountId: '3' }]);
        p.stravaActivityCache.findMany.mockResolvedValue([{ athleteId: '3', syncedAt: new Date(now), fullSyncedAt: new Date(now - 8 * DAY) }]);
        p.stravaSyncEvent.findMany.mockResolvedValue([]);
        expect(await enqueueDueResync(now)).toBe('3');
    });

    it('checks at most once a minute', async () => {
        const now = clock += 10 * 60 * 1000;
        p.account.findMany.mockResolvedValue([]);
        await enqueueDueResync(now);
        await enqueueDueResync(now + 1000);
        expect(p.account.findMany).toHaveBeenCalledTimes(1);
    });
});

describe('tickAthleteSyncWorker metrics (#117)', () => {
    it('times a finished batch and counts a failed one', async () => {
        const recorded = jest.spyOn(metrics, 'recordJobRun');
        queue(event({ aspect: 'recompute', mode: 'cycling' }));
        await tick();
        expect(recorded).toHaveBeenLastCalledWith('athlete_sync', expect.any(Number), true);

        queue(event({ aspect: 'create', activityId: '2' }));
        (getStravaAccessToken as jest.Mock).mockRejectedValue(new Error('strava down'));
        await tick();
        expect(recorded).toHaveBeenLastCalledWith('athlete_sync', expect.any(Number), false);
    });
});

describe('lost and unconfirmed sync work (#117)', () => {
    const counted = () => (jest.spyOn(metrics, 'incrementMetric'));

    it('counts a confirmed revocation as a deauthorized account', async () => {
        const spy = counted();
        queue(event({ aspect: 'deauthorize' }));
        (getStravaAccessToken as jest.Mock).mockRejectedValue(new StravaTokenRejectedError());
        await tick();
        expect(spy).toHaveBeenCalledWith('account.strava_deauthorized');
    });

    it('counts a revocation it could not confirm', async () => {
        const spy = counted();
        queue(event({ aspect: 'deauthorize' }));
        await tick();
        expect(spy).toHaveBeenCalledWith('webhook.deauth_unconfirmed');
        expect(spy).not.toHaveBeenCalledWith('account.strava_deauthorized');
    });

    it('counts events dropped for lack of credentials', async () => {
        const spy = counted();
        queue(event({ aspect: 'create', activityId: '2' }));
        p.account.findFirst.mockResolvedValue(null);
        await tick();
        expect(spy).toHaveBeenCalledWith('worker.athlete_sync.no_creds');
    });

    it('counts a batch it gave up on after its last attempt', async () => {
        const spy = counted();
        queue(event({ aspect: 'create', activityId: '2', attempts: 4 }));
        (getStravaAccessToken as jest.Mock).mockRejectedValue(new Error('strava down'));
        await tick();
        expect(spy).toHaveBeenCalledWith('worker.athlete_sync.given_up');
    });

    it('counts a batch whose earlier runs never finished', async () => {
        const spy = counted();
        queue(event({ aspect: 'create', activityId: '2', attempts: 5 }));
        await tick();
        expect(spy).toHaveBeenCalledWith('worker.athlete_sync.given_up');
    });
});
