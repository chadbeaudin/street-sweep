jest.mock('./prisma', () => ({ prisma: { $queryRaw: jest.fn(), exportedRoute: { findMany: jest.fn() } } }));

import polyline from '@mapbox/polyline';
import { getLeaderboard, publicName } from './leaderboard';
import { prisma } from './prisma';

const queryRaw = prisma.$queryRaw as unknown as jest.Mock;
const findRoutes = prisma.exportedRoute.findMany as jest.Mock;

describe('publicName', () => {
    it.each([
        ['Ada Lovelace', 'Ada L.'],
        ['  Ada  King Lovelace ', 'Ada L.'],
        ['Ada', 'Ada'],
        ['', 'Rider'],
        [null, 'Rider'],
    ])('shows %p as %p', (name, expected) => expect(publicName(name)).toBe(expected));
});

describe('getLeaderboard (#334)', () => {
    // 0.1 degrees of latitude is about 6.9 miles.
    const north = polyline.encode([[47.6, -117.4], [47.7, -117.4]]);
    const south = polyline.encode([[47.6, -117.4], [47.5, -117.4]]);

    beforeEach(() => {
        queryRaw.mockResolvedValue([
            { id: 'u1', name: 'Ada Lovelace', eddingtonMiles: 50, eddingtonKm: 70 },
            { id: 'u2', name: 'Grace Hopper', eddingtonMiles: null, eddingtonKm: null },
        ]);
        findRoutes.mockResolvedValue([
            { userId: 'u1', polyline: north }, { userId: 'u1', polyline: north }, { userId: 'u1', polyline: south },
        ]);
    });

    it('counts a route exported in several formats once', async () => {
        const [ada, grace] = await getLeaderboard('u2');
        expect(ada).toMatchObject({ name: 'Ada L.', isYou: false, eddingtonMiles: 50, eddingtonKm: 70, routesExported: 2 });
        expect(ada.milesPlanned).toBeCloseTo(13.8, 1);
        expect(grace).toEqual({ name: 'Grace H.', isYou: true, eddingtonMiles: null, eddingtonKm: null, routesExported: 0, milesPlanned: 0 });
    });

    it('reads only riders who opted in, and never returns their ids', async () => {
        const rows = await getLeaderboard('u1');
        expect(queryRaw.mock.calls[0][0].join('')).toContain('WHERE u."showOnLeaderboard"');
        expect(findRoutes).toHaveBeenCalledWith(expect.objectContaining({ where: { user: { showOnLeaderboard: true } } }));
        expect(JSON.stringify(rows)).not.toMatch(/"id"|u1|Lovelace/);
    });
});
