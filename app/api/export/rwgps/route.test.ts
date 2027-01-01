const mockJson = jest.fn();
jest.mock('next/server', () => ({ NextResponse: { json: mockJson } }));
jest.mock('@/lib/rwgpsToken', () => ({ sessionUserId: jest.fn(), getRwgpsToken: jest.fn() }));
jest.mock('@/lib/rwgps', () => ({
    ...jest.requireActual('@/lib/rwgps'),
    uploadRouteToRwgps: jest.fn(),
}));

import { POST } from './route';
import { sessionUserId, getRwgpsToken } from '@/lib/rwgpsToken';
import { uploadRouteToRwgps } from '@/lib/rwgps';

const mockedSession = sessionUserId as jest.Mock;
// Shaped like a generated route: [lon, lat, elevation, construction] (#201).
const ROUTE = [[-117.42, 47.65, 600, 0], [-117.43, 47.66, 610, 1]];
const post = (body: unknown) => POST(new Request('http://localhost/api/test', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
    // resetMocks clears the implementation between tests.
    mockJson.mockImplementation((data: any, init?: { status?: number }) => ({ status: init?.status ?? 200, _data: data }));
    mockedSession.mockResolvedValue('user-1');
    (getRwgpsToken as jest.Mock).mockResolvedValue('tok');
});

describe('POST /api/export/rwgps (#190)', () => {
    const body = { route: ROUTE, name: 'Loop' };

    it('rejects a caller with no session before touching the upstream API', async () => {
        mockedSession.mockResolvedValue(null);
        expect((await post(body)).status).toBe(401);
        expect(uploadRouteToRwgps).not.toHaveBeenCalled();
    });

    it('rejects a signed-in caller with no stored token (#194)', async () => {
        (getRwgpsToken as jest.Mock).mockResolvedValue(null);
        expect((await post(body)).status).toBe(401);
        expect(uploadRouteToRwgps).not.toHaveBeenCalled();
    });

    it('rejects a malformed or oversized route', async () => {
        expect((await post({ ...body, route: 'nope' })).status).toBe(400);
        expect((await post({ ...body, route: Array(200_001).fill([0, 0]) })).status).toBe(400);
        expect(uploadRouteToRwgps).not.toHaveBeenCalled();
    });

    it('accepts routes with null elevation entries from DEM gaps', async () => {
        const res = await post({
            name: 'Coastal Loop',
            route: [[-117.4, 47.6, null, 0], [-117.41, 47.61, 100, 0]],
        });
        expect(res.status).toBe(200);
        expect(uploadRouteToRwgps).toHaveBeenCalled();
    });

    it('uploads the route as GPX for a signed-in caller', async () => {
        (uploadRouteToRwgps as jest.Mock).mockResolvedValue({ routeId: 7, routeUrl: 'u' });
        const res = await post(body) as any;
        expect(res._data).toEqual({ routeId: 7, routeUrl: 'u' });
        expect(uploadRouteToRwgps).toHaveBeenCalledWith('tok', expect.stringContaining('<name>Loop</name>'), 'Loop');
    });

    it('marks the uploaded route with the chosen activity (#370)', async () => {
        (uploadRouteToRwgps as jest.Mock).mockResolvedValue({ routeId: 7, routeUrl: 'u' });
        await post({ ...body, activityMode: 'running' });
        await post(body);
        const types = (uploadRouteToRwgps as jest.Mock).mock.calls.map(([, gpx]) => /<type>(.*)<\/type>/.exec(gpx)![1]);
        expect(types).toEqual(['running', 'cycling']);
    });
});
