const mockJson = jest.fn((body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }));
jest.mock('next/server', () => ({
    NextResponse: { json: (body: unknown, init?: { status?: number }) => mockJson(body, init) },
}));
jest.mock('@/lib/serverStravaCredentials', () => ({ resolveRequestStravaCredentials: jest.fn() }));
jest.mock('@/lib/strava', () => ({
    activityLocalDate: (a: { start_date: string; start_date_local?: string }) => a.start_date_local || a.start_date || '',
    fetchActivitiesForRange: jest.fn(),
    fetchGearFrameTypes: jest.fn(),
}));

import { resolveRequestStravaCredentials } from '@/lib/serverStravaCredentials';
import { fetchActivitiesForRange, fetchGearFrameTypes } from '@/lib/strava';
import { resetRateLimits } from '@/lib/rateLimit';
import { POST } from './route';

function req(body: unknown): Request {
    return {
        method: 'POST',
        headers: { get: () => null },
        json: async () => body,
    } as unknown as Request;
}

describe('POST /api/stats/range', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        resetRateLimits();
    });

    it('returns 401 when unauthenticated', async () => {
        (resolveRequestStravaCredentials as jest.Mock).mockResolvedValue(null);
        await POST(req({ startDate: '2026-06-01', endDate: '2026-06-30' }));
        expect(mockJson).toHaveBeenLastCalledWith({ error: 'Sign in with Strava first' }, { status: 401 });
    });

    it('rejects inverted date ranges with 400', async () => {
        (resolveRequestStravaCredentials as jest.Mock).mockResolvedValue({ refreshToken: 'r' });
        await POST(req({ startDate: '2026-06-30', endDate: '2026-06-01' }));
        expect(mockJson).toHaveBeenLastCalledWith(expect.objectContaining({ error: 'Invalid request body' }), { status: 400 });
    });

    it('returns outdoor and virtual activities with power and HR fields', async () => {
        (resolveRequestStravaCredentials as jest.Mock).mockResolvedValue({ refreshToken: 'r' });
        (fetchActivitiesForRange as jest.Mock).mockResolvedValue([
            {
                isVirtual: false,
                activity: {
                    id: '101',
                    name: 'River Road',
                    start_date: '2026-06-12T15:00:00Z',
                    distance: 32186.88,
                    total_elevation_gain: 304.8,
                    moving_time: 5400,
                    type: 'Ride',
                    sport_type: 'Ride',
                    gear_id: 'b1',
                    device_watts: true,
                    average_watts: 195,
                    weighted_average_watts: 215,
                    kilojoules: 1053,
                    has_heartrate: true,
                    average_heartrate: 146,
                    max_heartrate: 179,
                },
            },
            {
                isVirtual: true,
                activity: {
                    id: '102',
                    name: 'Zwift Intervals',
                    start_date: '2026-06-15T01:00:00Z',
                    start_date_local: '2026-06-14T18:00:00Z',
                    distance: 16093.44,
                    total_elevation_gain: 100,
                    moving_time: 3600,
                    type: 'VirtualRide',
                    sport_type: 'VirtualRide',
                    device_watts: true,
                    weighted_average_watts: 230,
                    kilojoules: 800,
                    has_heartrate: true,
                    average_heartrate: 158,
                },
            },
        ]);
        (fetchGearFrameTypes as jest.Mock).mockResolvedValue(new Map([['b1', 3]]));

        await POST(req({ startDate: '2026-06-01', endDate: '2026-06-30', activityMode: 'cycling' }));
        const [rawBody, init] = mockJson.mock.calls[mockJson.mock.calls.length - 1];
        const body = rawBody as { activities: Record<string, unknown>[] };
        expect(init).toBeUndefined();
        expect(body.activities).toHaveLength(2);
        // Sorted newest first
        expect(body.activities[0]).toMatchObject({
            id: '102',
            date: '2026-06-14T18:00:00Z',
            isVirtual: true,
            weightedWatts: 230,
            kilojoules: 800,
            avgHr: 158,
        });
        expect(body.activities[1]).toMatchObject({
            id: '101',
            isVirtual: false,
            miles: 20,
            hours: 1.5,
            weightedWatts: 215,
            avgHr: 146,
        });
    });
});
