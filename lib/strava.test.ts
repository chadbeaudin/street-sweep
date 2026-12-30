jest.mock('./prisma', () => ({
    prisma: {
        stravaActivityCache: {
            findUnique: jest.fn().mockResolvedValue(null),
            upsert: jest.fn().mockResolvedValue({}),
        },
        stravaActivityDetail: {
            findMany: jest.fn().mockResolvedValue([]),
            upsert: jest.fn().mockResolvedValue({}),
        },
        stravaActivityStream: {
            findMany: jest.fn().mockResolvedValue([]),
            upsert: jest.fn().mockResolvedValue({}),
        },
        riddenRoadsTile: {
            deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        account: { findFirst: jest.fn(), updateMany: jest.fn() },
    },
}));

jest.mock('./athleteSyncQueue', () => ({ enqueueAthleteSync: jest.fn() }));

import { fetchActivitiesForYear, fetchRideTracks, resolveAthleteId, fetchCyclingRiddenRoads, forceSyncStravaActivities, fetchStravaActivity, fetchFtpReadings, fetchGearFrameTypes, getStravaAccessToken, getStravaAthleteId, fetchAllStravaActivities, StravaTokenRejectedError } from './strava';
import { prisma } from './prisma';
import { enqueueAthleteSync } from './athleteSyncQueue';
import * as metrics from './metrics';
import { fetchActivitiesForRange, syncActivities, riderUtcOffsetMs } from './strava';
import { decryptToken, encryptToken } from './tokenCrypto';

const creds = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' };

// A real-world 3-point square, well over the 250m stationary-track floor.
const REAL_POLYLINE = 'gyxwF~qhbMcqDcqD';
// A different real-world track (also well over the 250m floor), used to prove
// detail polyline took precedence over summary_polyline when both are available.
const DETAIL_POLYLINE = require('@mapbox/polyline').encode([
    [47.65, -117.42], [47.6520, -117.4220], [47.6540, -117.4240],
]);

function mockActivity(overrides: any) {
    return {
        id: overrides.id ?? 1,
        name: 'ride',
        map: { summary_polyline: REAL_POLYLINE },
        start_date: '2024-01-01T00:00:00Z',
        distance: 10000,
        total_elevation_gain: 100,
        type: 'Ride',
        ...overrides,
    };
}

// Strava's detail endpoint is `/activities/{id}` (path segment, no query
// string); the list endpoint is `/athlete/activities?page=...` (query string,
// no trailing path segment) -- these patterns never overlap, so tests can
// distinguish them reliably.
function isDetailUrl(url: string): boolean {
    return /\/activities\/\d+$/.test(url);
}

describe('fetchCyclingRiddenRoads', () => {
    beforeEach(() => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue(null);
        (prisma.stravaActivityCache.upsert as jest.Mock).mockResolvedValue({});
        (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.stravaActivityDetail.upsert as jest.Mock).mockResolvedValue({});
        (prisma.stravaActivityStream.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.stravaActivityStream.upsert as jest.Mock).mockResolvedValue({});
        (prisma.riddenRoadsTile.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
        global.fetch = jest.fn((url: string) => {
            if (url.includes('oauth/token')) {
                return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            }
            if (isDetailUrl(url)) {
                return Promise.resolve({ ok: true, json: async () => ({ map: {} }) }); // no full-res track -- keep summary
            }
            if (url.includes('/athlete') && !url.includes('activities')) {
                return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            }
            throw new Error('unexpected fetch: ' + url);
        }) as any;
    });

    it('counts VirtualRide toward totalCyclingActivities/Elevation but not riddenRoads', async () => {
        const activities = [
            mockActivity({ id: 1, name: 'Outdoor Ride', type: 'Ride', total_elevation_gain: 100, moving_time: 3600 }),
            mockActivity({ id: 2, name: 'Zwift Ride', type: 'VirtualRide', total_elevation_gain: 50, moving_time: 1800, map: { summary_polyline: REAL_POLYLINE } }),
        ];
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            if (url.includes('/activities')) {
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        const result = await fetchCyclingRiddenRoads(creds);
        expect(result.activityMovingTimes).toEqual([3600]); // seconds, for hours in stats (#230)
        expect(result.virtualMovingTimes).toEqual([1800]);
        expect(result.activityIds).toEqual(['1']);
        expect(result.activityNames).toEqual(['Outdoor Ride']);
        expect(result.virtualIds).toEqual(['2']);
        expect(result.virtualNames).toEqual(['Zwift Ride']);

        expect(result.riddenRoads.length).toBe(1); // VirtualRide excluded from real-world roads
        expect(result.totalCyclingActivities).toBe(2); // but counted in the broader total
        expect(result.totalCyclingElevationGainMeters).toBe(150); // 100 + 50
        expect(result.virtualElevations).toEqual([50]);
        expect(result.virtualDistances).toHaveLength(1);
    });

    it('excludes non-cycling activities (Run/Hike) from both real and cycling totals', async () => {
        const activities = [
            mockActivity({ id: 1, type: 'Ride', total_elevation_gain: 100 }),
            mockActivity({ id: 2, type: 'Hike', total_elevation_gain: 500 }),
        ];
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            if (url.includes('/activities')) {
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        const result = await fetchCyclingRiddenRoads(creds);

        expect(result.totalCyclingActivities).toBe(1);
        expect(result.totalCyclingElevationGainMeters).toBe(100);
    });

    it('forceSync followed by fetchCyclingRiddenRoads refreshes the token once for the list pull, plus once more for detail backfill', async () => {
        const activities = [mockActivity({ id: 1 })];
        let tokenCalls = 0;
        let activitiesCalls = 0;
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) {
                tokenCalls++;
                return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            }
            if (isDetailUrl(url)) {
                return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
            }
            if (url.includes('/athlete') && !url.includes('activities')) {
                return Promise.resolve({ ok: true, json: async () => ({ id: 12345 }) });
            }
            if (url.includes('/activities')) {
                activitiesCalls++;
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        // Simulate the /api/strava/activities route: forceSync writes a fresh
        // Postgres cache row, then fetchCyclingRiddenRoads should read that
        // row back instead of re-hitting Strava's list endpoint.
        const now = new Date();
        (prisma.stravaActivityCache.upsert as jest.Mock).mockImplementation(async ({ create }: any) => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: create.athleteId, activities: create.activities, syncedAt: now });
            return {};
        });

        await forceSyncStravaActivities({ ...creds, refreshToken: 'force-sync-refresh' });
        await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'force-sync-refresh' });

        expect(tokenCalls).toBe(2); // forceSync's own refresh, plus one more for detail backfill (id 1 isn't cached yet)
        expect(activitiesCalls).toBe(2); // one full pagination sweep (page 1 + empty page 2), not two
    });

    it("backfills a not-yet-cached real ride\'s detail polyline into StravaActivityDetail", async () => {
        const activities = [mockActivity({ id: 42 })];
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: { polyline: DETAIL_POLYLINE } }) });
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            if (url.includes('/activities')) {
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        await fetchCyclingRiddenRoads(creds);

        expect(prisma.stravaActivityDetail.upsert).toHaveBeenCalledWith(expect.objectContaining({
            where: { activityId: '42' },
            create: expect.objectContaining({ activityId: '42', athleteId: '999', polyline: DETAIL_POLYLINE }),
        }));
    });

    describe('detail backfill misses (#148)', () => {
        const run = async (detailResponse: () => object, ids = [42]) => {
            const activities = ids.map(id => mockActivity({ id }));
            (global.fetch as jest.Mock).mockImplementation((url: string) => {
                if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
                if (isDetailUrl(url)) return Promise.resolve(detailResponse());
                if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
                if (url.includes('/activities')) return Promise.resolve({ ok: true, json: async () => (url.includes('page=1&') ? activities : []) });
                throw new Error('unexpected fetch: ' + url);
            });
            return fetchCyclingRiddenRoads(creds);
        };
        const detailCalls = () => (global.fetch as jest.Mock).mock.calls.filter(([url]) => isDetailUrl(url)).length;

        it('records a ride with no full-res track so it is never re-fetched, and keeps its summary line', async () => {
            const result = await run(() => ({ ok: true, status: 200, json: async () => ({ map: { summary_polyline: REAL_POLYLINE } }) }));
            expect(prisma.stravaActivityDetail.upsert).toHaveBeenCalledWith(expect.objectContaining({
                where: { activityId: '42' },
                create: expect.objectContaining({ activityId: '42', polyline: '' }),
            }));
            expect(result.riddenRoads[0]).toEqual(require('@mapbox/polyline').decode(REAL_POLYLINE));
        });

        it.each([404, 403])('records a %d (gone or private) as a miss', async status => {
            await run(() => ({ ok: false, status, json: async () => ({}) }));
            expect(prisma.stravaActivityDetail.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ polyline: '' }) }));
        });

        it('leaves a transient failure to retry next sync', async () => {
            await run(() => ({ ok: false, status: 502, json: async () => ({}) }));
            expect(prisma.stravaActivityDetail.upsert).not.toHaveBeenCalled();
        });

        it('stops the batch on a 429 without recording anything', async () => {
            await run(() => ({ ok: false, status: 429, json: async () => ({}) }), [42, 43, 44]);
            expect(detailCalls()).toBe(1);
            expect(prisma.stravaActivityDetail.upsert).not.toHaveBeenCalled();
        });

        it('does not ask again for a ride already recorded as a miss', async () => {
            (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([{ activityId: '42', polyline: '' }]);
            const result = await run(() => { throw new Error('should not re-fetch a recorded miss'); });
            expect(detailCalls()).toBe(0);
            expect(result.riddenRoads[0]).toEqual(require('@mapbox/polyline').decode(REAL_POLYLINE));
        });
    });

    it('prefers a cached detail polyline over summary_polyline for the ridden-road trace', async () => {
        const activities = [mockActivity({ id: 7 })];
        (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([
            { activityId: '7', polyline: DETAIL_POLYLINE },
        ]);
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (isDetailUrl(url)) throw new Error('should not re-fetch detail for an already-cached activity');
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            if (url.includes('/activities')) {
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        const result = await fetchCyclingRiddenRoads(creds);

        const summaryDecoded = require('@mapbox/polyline').decode(REAL_POLYLINE);
        const detailDecoded = require('@mapbox/polyline').decode(DETAIL_POLYLINE);
        expect(result.riddenRoads[0]).toEqual(detailDecoded);
        expect(result.riddenRoads[0]).not.toEqual(summaryDecoded);
        expect(prisma.stravaActivityDetail.upsert).not.toHaveBeenCalled(); // already cached -- no backfill needed
    });

    it('running mode keeps only Run/TrailRun activities and excludes rides', async () => {
        const activities = [
            mockActivity({ id: 1, type: 'Ride', total_elevation_gain: 100 }),
            mockActivity({ id: 2, type: 'Run', total_elevation_gain: 50 }),
            mockActivity({ id: 3, type: 'TrailRun', total_elevation_gain: 75 }),
        ];
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            if (url.includes('/activities')) {
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        const result = await fetchCyclingRiddenRoads(creds, 'running');

        expect(result.riddenRoads.length).toBe(2); // Run + TrailRun, Ride excluded
        expect(result.totalCyclingActivities).toBe(2);
        expect(result.totalCyclingElevationGainMeters).toBe(125); // 50 + 75
    });

    it('cycling mode (default) excludes running activities', async () => {
        const activities = [
            mockActivity({ id: 1, type: 'Ride', total_elevation_gain: 100 }),
            mockActivity({ id: 2, type: 'Run', total_elevation_gain: 50 }),
        ];
        (global.fetch as jest.Mock).mockImplementation((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            if (url.includes('/activities')) {
                const isPage1 = url.includes('page=1&');
                return Promise.resolve({ ok: true, json: async () => (isPage1 ? activities : []) });
            }
            throw new Error('unexpected fetch: ' + url);
        });

        const result = await fetchCyclingRiddenRoads(creds);

        expect(result.riddenRoads.length).toBe(1);
        expect(result.totalCyclingActivities).toBe(1);
    });

    describe('expired activity cache', () => {
        const old = mockActivity({ id: 1, start_date: '2024-01-01T00:00:00Z' });
        const expired = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        let listUrls: string[];

        beforeEach(() => {
            listUrls = [];
            (global.fetch as jest.Mock).mockImplementation((url: string) => {
                if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
                if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
                if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 777 }) });
                if (url.includes('/activities')) {
                    listUrls.push(url);
                    const page1 = url.includes('page=1&');
                    return Promise.resolve({ ok: true, json: async () => (page1 ? [mockActivity({ id: 2, start_date: '2024-02-01T00:00:00Z' })] : []) });
                }
                throw new Error('unexpected fetch: ' + url);
            });
        });

        it('only fetches rides newer than the newest cached one and merges them in', async () => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '777', activities: [old], syncedAt: expired });
            const result = await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'incremental-refresh' });
            expect(listUrls.every(u => u.includes(`after=${Date.parse('2024-01-01T00:00:00Z') / 1000}`))).toBe(true);
            expect(result.riddenRoads).toHaveLength(2);
            const saved = (prisma.stravaActivityCache.upsert as jest.Mock).mock.calls[0][0].update.activities;
            expect(saved.map((a: any) => a.id)).toEqual(['2', '1']);
        });

        it('queues a stats recompute when the sync found new rides (#118)', async () => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '777', activities: [old], syncedAt: expired });
            const c = { ...creds, refreshToken: 'enqueue-refresh' };
            await fetchCyclingRiddenRoads(c);
            expect(enqueueAthleteSync).toHaveBeenCalledWith('777', 'recompute', { creds: c });
        });

        it('does not queue a recompute when nothing new came back', async () => {
            const newest = mockActivity({ id: 2, start_date: '2024-02-01T00:00:00Z' });
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '777', activities: [newest, old], syncedAt: expired });
            (global.fetch as jest.Mock).mockImplementation((url: string) => {
                if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
                if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
                if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 777 }) });
                return Promise.resolve({ ok: true, json: async () => [] });
            });
            await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'no-change-refresh' });
            expect(enqueueAthleteSync).not.toHaveBeenCalled();
        });

        it('does a full fetch when there is no cached history to build on', async () => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue(null);
            await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'full-refresh' });
            expect(listUrls.length).toBeGreaterThan(0);
            expect(listUrls.some(u => u.includes('after='))).toBe(false);
        });
    });

    describe('full-resolution tracks for recent rides', () => {
        const recentStart = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        // A tight curve: a quarter circle of ~60m radius sampled every degree.
        const curve: [number, number][] = Array.from({ length: 91 }, (_, i) => {
            const a = (i * Math.PI) / 180;
            return [47.632 + (60 * Math.sin(a)) / 111320, -117.392 + (60 * (1 - Math.cos(a))) / (111320 * Math.cos(47.632 * Math.PI / 180))];
        });
        let streamUrls: string[];

        beforeEach(() => {
            streamUrls = [];
            (global.fetch as jest.Mock).mockImplementation((url: string) => {
                if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
                if (url.includes('/streams')) {
                    streamUrls.push(url);
                    if (url.includes('/activities/404/')) return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
                    return Promise.resolve({ ok: true, status: 200, json: async () => ({ latlng: { data: curve } }) });
                }
                if (isDetailUrl(url)) return Promise.resolve({ ok: true, json: async () => ({ map: {} }) });
                if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 555 }) });
                throw new Error('unexpected fetch: ' + url);
            });
        });

        it('fetches and stores the full track for a recent ride, and invalidates the tiles it crosses', async () => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '555', activities: [mockActivity({ id: 10, start_date: recentStart })], syncedAt: new Date() });
            await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'streams-refresh' });
            expect(streamUrls).toEqual([expect.stringContaining('/activities/10/streams?keys=latlng')]);
            const saved = (prisma.stravaActivityStream.upsert as jest.Mock).mock.calls[0][0].create;
            const decoded = require('@mapbox/polyline').decode(saved.polyline);
            expect(decoded).toHaveLength(curve.length);
            expect(prisma.riddenRoadsTile.deleteMany).toHaveBeenCalledWith({
                where: { athleteKey: { in: ['555', '555__running'] }, tile: { in: expect.arrayContaining(['2381,-5870']) } },
            });
        });

        it('never fetches tracks for historical rides', async () => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '555', activities: [mockActivity({ id: 11, start_date: '2024-01-01T00:00:00Z' })], syncedAt: new Date() });
            await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'streams-refresh' });
            expect(streamUrls).toEqual([]);
        });

        it('records a ride with no GPS stream as empty so it is not refetched', async () => {
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '555', activities: [mockActivity({ id: 404, start_date: recentStart })], syncedAt: new Date() });
            await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'streams-refresh' });
            expect((prisma.stravaActivityStream.upsert as jest.Mock).mock.calls[0][0].create.polyline).toBe('');
            expect(prisma.riddenRoadsTile.deleteMany).not.toHaveBeenCalled();
        });

        it('matches with the stored track only when fullResolution is requested', async () => {
            // Wide enough (300m radius) to clear the 250m stationary-ride filter.
            const wide: [number, number][] = curve.map(([lat, lon]) => [47.632 + (lat - 47.632) * 5, -117.392 + (lon + 117.392) * 5]);
            const stored = require('@mapbox/polyline').encode(wide);
            (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '555', activities: [mockActivity({ id: 12, start_date: recentStart })], syncedAt: new Date() });
            (prisma.stravaActivityStream.findMany as jest.Mock).mockImplementation(async (args: any) =>
                args.select ? [{ activityId: '12' }] : [{ activityId: '12', polyline: stored }]);
            const browser = await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'streams-refresh' });
            const worker = await fetchCyclingRiddenRoads({ ...creds, refreshToken: 'streams-refresh' }, 'cycling', { fullResolution: true });
            expect(browser.riddenRoads[0]).toEqual(require('@mapbox/polyline').decode(REAL_POLYLINE)); // the summary route line
            expect(worker.riddenRoads[0]).toHaveLength(wide.length);
        });
    });
});

describe('forceSyncStravaActivities (#118)', () => {
    const listed = [mockActivity({ id: 1 })];
    beforeEach(() => {
        (prisma.stravaActivityCache.upsert as jest.Mock).mockResolvedValue({});
        global.fetch = jest.fn((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token' }) });
            if (url.includes('/athlete/activities')) return Promise.resolve({ ok: true, json: async () => (url.includes('page=1&') ? listed : []) });
            if (url.includes('/athlete')) return Promise.resolve({ ok: true, json: async () => ({ id: 321 }) });
            throw new Error('unexpected fetch: ' + url);
        }) as any;
    });

    it('records a full sync and queues a recompute when the list changed', async () => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '321', activities: [], syncedAt: new Date() });
        await forceSyncStravaActivities(creds);
        const { update } = (prisma.stravaActivityCache.upsert as jest.Mock).mock.calls[0][0];
        expect(update.fullSyncedAt).toBeInstanceOf(Date);
        expect(enqueueAthleteSync).toHaveBeenCalledWith('321', 'recompute', { creds });
    });

    it('skips the recompute when the full pull matches the cache', async () => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '321', activities: listed, syncedAt: new Date() });
        await forceSyncStravaActivities(creds);
        expect(enqueueAthleteSync).not.toHaveBeenCalled();
    });
});

describe('activity cache contents (#308)', () => {
    // As Postgres jsonb hands an object back: shorter keys first, then alphabetical.
    const asStored = (value: any): any => (value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map(k => [k, asStored(value[k])]))
        : value);
    const fromStrava = (extra: object = {}) => ({
        resource_state: 2, name: 'Lunch', distance: 1000, moving_time: 600, type: 'Ride', sport_type: 'Ride', id: 5, id_str: '5',
        start_date: '2026-10-01T00:00:00Z', kudos_count: 3, gear_id: null, comment_count: 0, location_city: 'Spokane',
        map: { id: 'a5', summary_polyline: 'abc', resource_state: 2 }, ...extra,
    });
    const syncWith = (activity: object, cached: any[] | null) => {
        global.fetch = jest.fn((url: string) => Promise.resolve({ ok: true, json: async () => (url.includes('page=1&') ? [activity] : []) })) as any;
        (prisma.stravaActivityCache.upsert as jest.Mock).mockResolvedValue({});
        return syncActivities('42', 'token', cached, { full: true });
    };

    it('stores only the fields the app reads', async () => {
        const { activities } = await syncWith(fromStrava(), null);
        expect(activities).toEqual([{
            id: '5', map: { summary_polyline: 'abc' }, name: 'Lunch', distance: 1000, moving_time: 600, type: 'Ride', sport_type: 'Ride',
            start_date: '2026-10-01T00:00:00Z', gear_id: null, comment_count: 0,
        }]);
    });

    it('sees no change when Postgres reordered the keys', async () => {
        const { activities } = await syncWith(fromStrava(), null);
        expect((await syncWith(fromStrava(), [asStored(activities[0])])).changed).toBe(false);
    });

    it('sees no change against a list cached before fields were trimmed, or when only kudos changed', async () => {
        expect((await syncWith(fromStrava({ kudos_count: 9 }), [asStored(fromStrava())])).changed).toBe(false);
    });

    it('still sees an edited, added or removed activity', async () => {
        const cached = asStored(fromStrava());
        expect((await syncWith(fromStrava({ name: 'Renamed' }), [cached])).changed).toBe(true);
        expect((await syncWith(fromStrava({ id: 6, id_str: '6' }), [cached])).changed).toBe(true);
        expect((await syncWith(fromStrava(), [cached, { ...cached, id: 7, id_str: '7' }])).changed).toBe(true);
        expect((await syncWith(fromStrava(), null)).changed).toBe(true);
    });

    it.each([
        ['a trainer ride', 'Ride', { id: 'a5', summary_polyline: '' }],
        ['a virtual ride', 'VirtualRide', null],
        ['a treadmill run', 'Run', { summary_polyline: null }],
    ])('keeps %s with no GPS track, and sees no change when it is synced again (#371)', async (_, type, map) => {
        const indoor = fromStrava({ type, sport_type: type, map });
        const { activities } = await syncWith(indoor, null);
        expect(activities).toMatchObject([{ id: '5', moving_time: 600, map: { summary_polyline: '' } }]);
        expect((await syncWith(indoor, [asStored(activities[0])])).changed).toBe(false);
    });

    it('still leaves out workouts that are neither a ride nor a run', async () => {
        expect((await syncWith(fromStrava({ type: 'WeightTraining', sport_type: 'WeightTraining', map: { summary_polyline: '' } }), null)).activities).toEqual([]);
    });
});

describe('rides with no GPS track (#371)', () => {
    const known = { ...creds, athleteId: '42' };
    const today = new Date().toISOString();
    const trainer = mockActivity({ id: 2, name: 'Trainer', start_date: today, distance: 0, total_elevation_gain: 0, moving_time: 3600, map: { summary_polyline: '' }, average_heartrate: 140 });

    beforeEach(() => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '42', syncedAt: new Date(), activities: [trainer] });
        (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.stravaActivityStream.findMany as jest.Mock).mockResolvedValue([]);
        global.fetch = jest.fn() as any;
    });

    it('count toward time and effort, but not the map, and cost no calls to look for a track', async () => {
        const rides = await fetchCyclingRiddenRoads(known);
        expect(rides).toMatchObject({ riddenRoads: [], totalCyclingActivities: 1, virtualIds: ['2'], virtualMovingTimes: [3600], virtualDistances: [0] });
        expect(rides.virtualEffort![0].avgHr).toBe(140);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('show up in the timeline as virtual, and are never offered as a typical route', async () => {
        const day = today.slice(0, 10);
        expect(await fetchActivitiesForRange(known, 'cycling', day, day)).toMatchObject([{ activity: { id: '2' }, isVirtual: true }]);
        expect(await fetchRideTracks(known, 'cycling')).toEqual([]);
    });
});

describe('fetchStravaActivity (#118)', () => {
    const respond = (status: number, body: unknown = {}) => {
        global.fetch = jest.fn().mockResolvedValue({ ok: status < 300, status, json: async () => body }) as any;
    };

    it('maps a detailed activity onto the cached list shape and returns its full track', async () => {
        respond(200, { id: 5, name: 'Lunch', start_date: '2026-10-01T00:00:00Z', start_date_local: '2026-09-30T17:00:00Z', distance: 1000, total_elevation_gain: 10, moving_time: 600, type: 'Ride', sport_type: 'Ride', gear_id: 'b1', comment_count: 0, kudos_count: 3, map: { summary_polyline: 'abc', polyline: 'full' } });
        expect(await fetchStravaActivity('token', '5')).toEqual({
            activity: { id: '5', name: 'Lunch', map: { summary_polyline: 'abc' }, start_date: '2026-10-01T00:00:00Z', start_date_local: '2026-09-30T17:00:00Z', distance: 1000, total_elevation_gain: 10, moving_time: 600, type: 'Ride', sport_type: 'Ride', gear_id: 'b1', comment_count: 0 },
            fullPolyline: 'full',
        });
    });

    it('treats a missing or no-longer-visible activity, or a workout that is not kept, as gone', async () => {
        respond(404);
        expect(await fetchStravaActivity('token', '5')).toBeNull();
        respond(403);
        expect(await fetchStravaActivity('token', '5')).toBeNull();
        respond(200, { id: 5, type: 'Yoga', sport_type: 'Yoga', map: { summary_polyline: '' } });
        expect(await fetchStravaActivity('token', '5')).toBeNull();
    });

    it('returns a ride with no GPS track (#371)', async () => {
        for (const map of [{ id: 'a5', summary_polyline: '', polyline: '' }, null]) {
            respond(200, { id: 5, name: 'Trainer', start_date: '2026-10-01T00:00:00Z', moving_time: 3600, type: 'Ride', sport_type: 'Ride', map });
            const found = await fetchStravaActivity('token', '5');
            expect(found).toMatchObject({ activity: { id: '5', moving_time: 3600, map: { summary_polyline: '' } } });
            expect(found!.fullPolyline).toBeUndefined();
        }
    });

    it('throws on rate limits and server errors so the event is retried', async () => {
        respond(429);
        await expect(fetchStravaActivity('token', '5')).rejects.toThrow('429');
    });
});

describe('fetchFtpReadings incremental scan (#148)', () => {
    const activities = [
        mockActivity({ id: 1, comment_count: 1, start_date: '2024-01-01T00:00:00Z' }),
        mockActivity({ id: 2, comment_count: 0, start_date: '2024-02-01T00:00:00Z' }),
        mockActivity({ id: 3, comment_count: 2, start_date: '2024-03-01T00:00:00Z' }),
    ];
    let commentCalls: string[];

    beforeEach(() => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue(null);
        (prisma.stravaActivityCache.upsert as jest.Mock).mockResolvedValue({});
        commentCalls = [];
        global.fetch = jest.fn((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (url.includes('/athlete') && !url.includes('activities')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            const comments = url.match(/\/activities\/(\d+)\/comments$/);
            if (comments) {
                commentCalls.push(comments[1]);
                return Promise.resolve({ ok: true, json: async () => [{ text: comments[1] === '1' ? 'new FTP 250' : 'FTP is 260 now' }] });
            }
            if (url.includes('/activities')) return Promise.resolve({ ok: true, json: async () => (url.includes('page=1&') ? activities : []) });
            throw new Error('unexpected fetch: ' + url);
        }) as any;
    });

    it('scans every commented activity on the first run and records comment counts', async () => {
        const result = await fetchFtpReadings({ ...creds, refreshToken: 'ftp-full' });
        expect(commentCalls.sort()).toEqual(['1', '3']);
        expect(result.scanned).toEqual({ '1': 1, '2': 0, '3': 2 });
        expect(result.readings.map(r => r.activityId)).toEqual(['1', '3']);
    });

    it('skips activities whose comment count is unchanged, keeping their readings', async () => {
        const previous = {
            readings: [{ value: 240, date: '2024-01-01T00:00:00Z', activityId: '1' }, { value: 999, date: '2024-03-01T00:00:00Z', activityId: '3' }],
            scanned: { '1': 1, '2': 0, '3': 1 }, // activity 3 got a new comment since
        };
        const result = await fetchFtpReadings({ ...creds, refreshToken: 'ftp-incremental' }, previous);
        expect(commentCalls).toEqual(['3']);
        expect(result.readings).toEqual([
            { value: 240, date: '2024-01-01T00:00:00Z', activityId: '1' },
            { value: 260, date: '2024-03-01T00:00:00Z', activityId: '3' },
        ]);
        expect(result.scanned['3']).toBe(2);
    });

    it('drops readings for activities that no longer exist', async () => {
        const previous = { readings: [{ value: 200, date: '2023-01-01T00:00:00Z', activityId: '42' }], scanned: { '1': 1, '2': 0, '3': 2, '42': 1 } };
        const result = await fetchFtpReadings({ ...creds, refreshToken: 'ftp-deleted' }, previous);
        expect(commentCalls).toEqual([]);
        expect(result.readings).toEqual([]);
        expect(result.scanned['42']).toBeUndefined();
    });
});

describe('fetchGearFrameTypes (#136)', () => {
    const frameTypes: Record<string, number> = { mtb1: 1, road1: 3, gravel1: 5 };
    beforeEach(() => {
        global.fetch = jest.fn((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token' }) });
            const id = url.split('/gear/')[1];
            if (id === 'gone1') return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
            return Promise.resolve({ ok: true, json: async () => ({ id, frame_type: frameTypes[id] }) });
        }) as any;
    });

    it('returns the frame type of each bike Strava could look up', async () => {
        const frames = await fetchGearFrameTypes(creds, ['mtb1', 'road1', 'gravel1', 'mtb1', '', 'gone1']);
        expect(Object.fromEntries(frames)).toEqual({ mtb1: 1, road1: 3, gravel1: 5 });
    });

    it('looks each bike up only once', async () => {
        await fetchGearFrameTypes(creds, ['mtb1', 'road1']);
        const gearCalls = () => (global.fetch as jest.Mock).mock.calls.filter(([u]) => u.includes('/gear/'));
        expect(gearCalls()).toHaveLength(0);
        expect(Object.fromEntries(await fetchGearFrameTypes(creds, ['mtb1', 'gone1']))).toEqual({ mtb1: 1 });
        expect(gearCalls().map(([u]) => u)).toEqual(['https://www.strava.com/api/v3/gear/gone1']);
    });
});

describe('fetchRideTracks (#80)', () => {
    const STATIONARY_POLYLINE = require('@mapbox/polyline').encode([[47.65, -117.42], [47.65001, -117.42001]]);

    beforeEach(() => {
        global.fetch = jest.fn((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (url.includes('/athlete')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            throw new Error('unexpected fetch: ' + url);
        }) as any;
    });

    it('returns real rides of the mode as tracks, using the detail polyline when stored', async () => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '999', syncedAt: new Date(), activities: [
            mockActivity({ id: 1, name: 'Loop', start_date: '2025-06-01T00:00:00Z', distance: 1000 }),
            mockActivity({ id: 2, type: 'Run' }),
            mockActivity({ id: 3, map: { summary_polyline: STATIONARY_POLYLINE } }),
            mockActivity({ id: 4, map: { summary_polyline: STATIONARY_POLYLINE } }),
        ] });
        (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([{ activityId: '4', polyline: DETAIL_POLYLINE }]);
        const tracks = await fetchRideTracks(creds, 'cycling');
        expect(tracks.map(t => t.id)).toEqual(['1', '4']);
        expect(tracks[0]).toMatchObject({ name: 'Loop', startDate: '2025-06-01T00:00:00Z', distanceM: 1000 });
        expect(tracks[1].poly).toEqual(require('@mapbox/polyline').decode(DETAIL_POLYLINE));
    });
});

describe('fetchActivitiesForYear', () => {
    const STATIONARY_POLYLINE = require('@mapbox/polyline').encode([[47.65, -117.42], [47.65001, -117.42001]]);
    const mockCache = (activities: unknown[]) => (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '999', activities, syncedAt: new Date() });

    beforeEach(() => {
        (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([]);
        global.fetch = jest.fn((url: string) => {
            if (url.includes('oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) });
            if (url.includes('/athlete')) return Promise.resolve({ ok: true, json: async () => ({ id: 999 }) });
            throw new Error('unexpected fetch: ' + url);
        }) as any;
    });

    it("keeps only that year\'s real-world rides", async () => {
        mockCache([
            mockActivity({ id: 1, start_date: '2025-06-01T00:00:00Z' }),
            mockActivity({ id: 2, start_date: '2024-12-31T23:00:00Z' }),
            mockActivity({ id: 3, start_date: '2025-06-02T00:00:00Z', type: 'VirtualRide' }),
            mockActivity({ id: 4, start_date: '2025-06-03T00:00:00Z', type: 'Run' }),
            mockActivity({ id: 5, start_date: '2025-06-04T00:00:00Z', map: { summary_polyline: STATIONARY_POLYLINE } }),
        ]);
        const activities = await fetchActivitiesForYear(creds, 'cycling', 2025);
        expect(activities.map(a => a.id)).toEqual(['1']);
    });

    it('judges a track by its detail polyline when it has one, as the stats do', async () => {
        mockCache([mockActivity({ id: 6, start_date: '2025-06-01T00:00:00Z', map: { summary_polyline: STATIONARY_POLYLINE } })]);
        (prisma.stravaActivityDetail.findMany as jest.Mock).mockResolvedValue([{ activityId: '6', polyline: DETAIL_POLYLINE }]);
        const activities = await fetchActivitiesForYear(creds, 'cycling', 2025);
        expect(activities.map(a => a.id)).toEqual(['6']);
    });

    it('serves a stale cache when Strava is rate limited (#165)', async () => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue({ athleteId: '999', activities: [mockActivity({ id: 9, start_date: '2025-06-01T00:00:00Z' })], syncedAt: new Date(0) });
        global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '{"message":"Rate Limit Exceeded"}' })) as any;
        const activities = await fetchActivitiesForYear({ ...creds, athleteId: '999' }, 'cycling', 2025);
        expect(activities.map(a => a.id)).toEqual(['9']);
    });

    it('still fails when there is no cache to fall back on', async () => {
        (prisma.stravaActivityCache.findUnique as jest.Mock).mockResolvedValue(null);
        global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '{"message":"Rate Limit Exceeded"}' })) as any;
        await expect(fetchActivitiesForYear({ ...creds, athleteId: '999' }, 'cycling', 2025)).rejects.toThrow('429');
    });

    it('selects by mode', async () => {
        mockCache([mockActivity({ id: 7, start_date: '2025-06-01T00:00:00Z', type: 'Run' }), mockActivity({ id: 8, start_date: '2025-06-01T00:00:00Z' })]);
        const activities = await fetchActivitiesForYear(creds, 'running', 2025);
        expect(activities.map(a => a.id)).toEqual(['7']);
    });

    it('uses start_date_local when a late-day ride crosses midnight UTC (#296)', async () => {
        mockCache([
            mockActivity({ id: 10, start_date: '2026-01-01T01:30:00Z', start_date_local: '2025-12-31T17:30:00Z' }),
            mockActivity({ id: 11, start_date: '2025-01-01T01:30:00Z', start_date_local: '2024-12-31T17:30:00Z' }),
        ]);
        const activities = await fetchActivitiesForYear(creds, 'cycling', 2025);
        expect(activities.map(a => a.id)).toEqual(['10']);
    });
});

describe('resolveAthleteId (#165)', () => {
    it('uses a known athlete id without calling Strava', async () => {
        global.fetch = jest.fn() as any;
        expect(await resolveAthleteId({ refreshToken: 'never-seen', athleteId: '4242' })).toBe('4242');
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('shares one lookup between concurrent callers on a cold cache', async () => {
        global.fetch = jest.fn((url: string) => Promise.resolve(url.includes('oauth/token')
            ? { ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) }
            : { ok: true, json: async () => ({ id: 777 }) })) as any;
        const cold = { clientId: 'id', clientSecret: 'secret', refreshToken: 'concurrent-148' };
        const ids = await Promise.all([resolveAthleteId(cold), resolveAthleteId(cold), resolveAthleteId(cold)]);
        expect(ids).toEqual(['777', '777', '777']);
        expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => /\/athlete$/.test(url))).toHaveLength(1);
        expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => url.includes('oauth/token'))).toHaveLength(1);
    });

    it('lets a failed lookup be retried', async () => {
        global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '{}' })) as any;
        const cold = { clientId: 'id', clientSecret: 'secret', refreshToken: 'retry-148' };
        await expect(resolveAthleteId(cold)).rejects.toThrow('429');
        global.fetch = jest.fn((url: string) => Promise.resolve(url.includes('oauth/token')
            ? { ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) }
            : { ok: true, json: async () => ({ id: 888 }) })) as any;
        expect(await resolveAthleteId(cold)).toBe('888');
    });

    it('looks the athlete up on Strava when the id is unknown', async () => {
        global.fetch = jest.fn((url: string) => Promise.resolve(url.includes('oauth/token')
            ? { ok: true, json: async () => ({ access_token: 'token', scope: 'activity:read' }) }
            : { ok: true, json: async () => ({ id: 31337 }) })) as any;
        expect(await resolveAthleteId({ clientId: 'id', clientSecret: 'secret', refreshToken: 'fresh-token-165' })).toBe('31337');
    });
});

describe('getStravaAccessToken (#189)', () => {
    const refuse = (status: number, body: string) => {
        global.fetch = jest.fn(() => Promise.resolve({ ok: false, status, statusText: 'x', text: async () => body })) as any;
    };

    it('reports a refresh token Strava refuses as rejected, and counts it for /admin', async () => {
        const counted = jest.spyOn(metrics, 'incrementMetric');
        for (const status of [400, 401]) {
            refuse(status, '{"message":"Bad Request"}');
            await expect(getStravaAccessToken(creds)).rejects.toBeInstanceOf(StravaTokenRejectedError);
        }
        expect(counted.mock.calls.filter(([name]) => name === 'account.strava_token_rejected')).toHaveLength(2);
    });

    it('does not report an outage or rate limit as a rejected token', async () => {
        for (const [status, body] of [[429, '{}'], [500, '{}'], [400, '<html>down</html>']] as const) {
            refuse(status, body);
            const error = await getStravaAccessToken(creds).catch(e => e);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(StravaTokenRejectedError);
        }
    });

    it('never logs any part of the refresh token (#197)', async () => {
        const logged = jest.spyOn(console, 'log').mockImplementation(() => {});
        refuse(500, '{}');
        await getStravaAccessToken({ ...creds, refreshToken: 'zq9xk2tokenvalue' }).catch(() => {});
        expect(logged.mock.calls.flat().join(' ')).not.toContain('zq9x');
    });
});

describe('64-bit Strava IDs via id_str (#244)', () => {
    const BIG_ID = '9007199254740993'; // Number.MAX_SAFE_INTEGER + 2 (rounds to ...992 as number)

    it('prefers id_str for getStravaAthleteId', async () => {
        global.fetch = jest.fn().mockResolvedValueOnce({
            ok: true,
            json: async () => ({ id: 9007199254740992, id_str: BIG_ID }),
        }) as any;
        expect(await getStravaAthleteId('tok')).toBe(BIG_ID);
    });

    it('prefers id_str for fetchAllStravaActivities and fetchStravaActivity', async () => {
        const raw = { id: 9007199254740992, id_str: BIG_ID, name: 'Big Ride', map: { summary_polyline: 'abc' }, start_date: '2027-06-02T00:00:00Z', type: 'Ride' };
        global.fetch = jest.fn((url: string) => {
            if (url.includes('/oauth/token')) return Promise.resolve({ ok: true, json: async () => ({ access_token: 'tok' }) });
            if (url.includes('page=1&')) return Promise.resolve({ ok: true, json: async () => [raw] });
            if (url.includes('page=2&')) return Promise.resolve({ ok: true, json: async () => [] });
            return Promise.resolve({ ok: true, json: async () => raw });
        }) as any;

        const list = await fetchAllStravaActivities(creds);
        expect(list[0].id).toBe(BIG_ID);

        const single = await fetchStravaActivity('tok', BIG_ID);
        expect(single?.activity.id).toBe(BIG_ID);
    });
});

describe('activity history length (#323)', () => {
    const pageOf = (url: string) => Number(new URL(url).searchParams.get('page'));
    const activityPage = (page: number) => Array.from({ length: 200 }, (_, i) => ({ id: page * 1000 + i, name: 'Ride', map: { summary_polyline: 'abc' }, start_date: '2027-06-02T00:00:00Z', type: 'Ride' }));
    const strava = (lastPage: number) => jest.fn(async (url: string) => ({
        ok: true, status: 200, headers: new Headers(),
        json: async () => url.includes('/oauth/token') ? { access_token: 'tok' } : pageOf(url) <= lastPage ? activityPage(pageOf(url)) : [],
    })) as unknown as typeof fetch;

    it('fetches every activity of a rider with more than 2,000', async () => {
        global.fetch = strava(13);
        expect(await fetchAllStravaActivities(creds)).toHaveLength(2600);
    });

    it('stops, and says so, if Strava never sends an empty page', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        global.fetch = strava(Infinity);
        expect(await fetchAllStravaActivities(creds)).toHaveLength(20_000);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('older ones are missing'));
    });
});

describe('syncActivities metrics (#117)', () => {
    it('counts a first pull as a full sync and later pulls as incremental', async () => {
        const counted = jest.spyOn(metrics, 'incrementMetric');
        (prisma.stravaActivityCache.upsert as jest.Mock).mockResolvedValue({});
        global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: async () => [] })) as any;

        await syncActivities('42', 'token', null);
        await syncActivities('42', 'token', [mockActivity({ id: 1 })]);

        expect(counted.mock.calls.filter(([name]) => String(name).startsWith('usage.strava_sync')).map(([name]) => name))
            .toEqual(['usage.strava_sync.full', 'usage.strava_sync.incremental']);
    });
});

describe('rejected Strava tokens (#196)', () => {
    it("tells the user to sign in again instead of showing Strava's response", async () => {
        global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 400, statusText: 'x', text: async () => '{"message":"Bad Request","errors":[{"field":"refresh_token","code":"invalid"}]}' })) as any;
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const error = await getStravaAccessToken(creds).catch(e => e);
        expect(error.message).toBe('Strava no longer accepts this sign-in. Sign in with Strava again.');
        expect(warn.mock.calls.flat().join(' ')).toContain('refresh_token');
        warn.mockRestore();
    });
});

describe('refresh tokens Strava replaces (#372)', () => {
    const rider = { clientId: 'id', clientSecret: 'secret', athleteId: '42' };
    const savedKey = process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY;
    let stored: string | null;
    let accepted: string;
    let issued: number;

    const exchanged = () => (global.fetch as jest.Mock).mock.calls.map(([, init]) => new URLSearchParams(init.body).get('refresh_token'));

    beforeEach(() => {
        process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
        accepted = 'secret-0';
        issued = 0;
        stored = encryptToken(accepted);
        (prisma.account.findFirst as jest.Mock).mockImplementation(async () => ({ refresh_token: stored }));
        (prisma.account.updateMany as jest.Mock).mockImplementation(async ({ where, data }) => {
            if (where.providerAccountId !== '42' || where.refresh_token !== stored) return { count: 0 };
            stored = data.refresh_token;
            return { count: 1 };
        });
        // Every refresh replaces the token, and only the newest one is accepted.
        global.fetch = jest.fn(async (_url: string, init: RequestInit) => {
            if (new URLSearchParams(init.body as string).get('refresh_token') !== accepted) {
                return { ok: false, status: 400, statusText: 'Bad Request', text: async () => '{"message":"Bad Request"}' };
            }
            accepted = `secret-${++issued}`;
            return { ok: true, status: 200, json: async () => ({ access_token: `access-${issued}`, refresh_token: accepted }) };
        }) as any;
    });

    afterEach(() => {
        if (savedKey === undefined) delete process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY;
        else process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY = savedKey;
        (prisma.account.findFirst as jest.Mock).mockReset();
        (prisma.account.updateMany as jest.Mock).mockReset();
    });

    it('saves the new token, encrypted', async () => {
        expect(await getStravaAccessToken({ ...rider, refreshToken: 'secret-0' })).toBe('access-1');
        expect(stored).not.toContain('secret-1');
        expect(decryptToken(stored!)).toBe('secret-1');
    });

    it('writes nothing when Strava sends the same token back', async () => {
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'a', refresh_token: 'secret-0' }) })) as any;
        await getStravaAccessToken({ ...rider, refreshToken: 'secret-0' });
        expect(prisma.account.updateMany).not.toHaveBeenCalled();
    });

    it('uses the saved token when handed a copy that has since been replaced', async () => {
        const copy = { ...rider, refreshToken: 'secret-0' };
        await getStravaAccessToken(copy);
        expect(await getStravaAccessToken(copy)).toBe('access-2');
        expect(await getStravaAccessToken(copy)).toBe('access-3');
        expect(decryptToken(stored!)).toBe('secret-3');
    });

    it('shares one refresh between callers that ask at the same time', async () => {
        const copy = { ...rider, refreshToken: 'secret-0' };
        expect(await Promise.all([getStravaAccessToken(copy), getStravaAccessToken(copy), getStravaAccessToken(copy)])).toEqual(['access-1', 'access-1', 'access-1']);
        expect(exchanged()).toEqual(['secret-0']);
    });

    it('still asks the rider to sign in again when the saved token is refused too', async () => {
        accepted = 'revoked';
        await expect(getStravaAccessToken({ ...rider, refreshToken: 'secret-0' })).rejects.toBeInstanceOf(StravaTokenRejectedError);
        expect(exchanged()).toEqual(['secret-0']);
        await expect(getStravaAccessToken({ ...rider, refreshToken: 'older' })).rejects.toBeInstanceOf(StravaTokenRejectedError);
        expect(exchanged()).toEqual(['secret-0', 'older', 'secret-0']);
    });

    it('does not call a token refused when the saved one cannot be read', async () => {
        accepted = 'secret-1';
        (prisma.account.findFirst as jest.Mock).mockRejectedValue(new Error('database down'));
        await expect(getStravaAccessToken({ ...rider, refreshToken: 'secret-0' })).rejects.toThrow('database down');
    });

    it('leaves a newer sign-in alone', async () => {
        const exchange = global.fetch as jest.Mock;
        global.fetch = jest.fn(async (...args: unknown[]) => {
            stored = encryptToken('from-sign-in');
            return exchange(...args);
        }) as any;
        await getStravaAccessToken({ ...rider, refreshToken: 'secret-0' });
        expect(decryptToken(stored!)).toBe('from-sign-in');
    });

    it('carries on, without logging the token, when the new one cannot be saved', async () => {
        const logged = (['log', 'warn', 'error'] as const).map(level => jest.spyOn(console, level).mockImplementation(() => {}));
        (prisma.account.updateMany as jest.Mock).mockRejectedValue(new Error('database down'));
        expect(await getStravaAccessToken({ ...rider, refreshToken: 'secret-0' })).toBe('access-1');
        const lines = logged.flatMap(spy => spy.mock.calls.flat()).join(' ');
        expect(lines).toContain("Couldn't save a new refresh token");
        expect(lines).not.toContain('secret-');
        logged.forEach(spy => spy.mockRestore());
    });

    it("says the server's own token needs updating, and touches no rider's account", async () => {
        const saved = process.env.STRAVA_REFRESH_TOKEN;
        process.env.STRAVA_REFRESH_TOKEN = 'secret-0';
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        await getStravaAccessToken({ clientId: 'id', clientSecret: 'secret' });
        expect(warn.mock.calls.flat().join(' ')).toContain('update STRAVA_REFRESH_TOKEN');
        expect(prisma.account.updateMany).not.toHaveBeenCalled();
        warn.mockRestore();
        if (saved === undefined) delete process.env.STRAVA_REFRESH_TOKEN;
        else process.env.STRAVA_REFRESH_TOKEN = saved;
    });
});

describe('riderUtcOffsetMs', () => {
    it("reads the rider's time zone from their latest activity", () => {
        expect(riderUtcOffsetMs([
            { start_date: '2026-12-20T18:00:00Z', start_date_local: '2026-12-20T10:00:00Z' },
            { start_date: '2026-06-01T17:00:00Z', start_date_local: '2026-06-01T19:00:00Z' },
        ])).toBe(-8 * 60 * 60 * 1000);
    });
    it('falls back to UTC without a usable local date', () => {
        expect(riderUtcOffsetMs([])).toBe(0);
        expect(riderUtcOffsetMs([{ start_date: '2026-06-01T17:00:00Z' }])).toBe(0);
        expect(riderUtcOffsetMs([{ start_date: '2026-06-01T17:00:00Z', start_date_local: 'nonsense' }])).toBe(0);
    });
});
