jest.mock('./prisma', () => ({ prisma: { $queryRaw: jest.fn(), exportedRoute: { findMany: jest.fn() } } }));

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
    const north = 'north-route';
    const south = 'south-route';

    beforeEach(() => {
        queryRaw.mockResolvedValue([
            { id: 'u1', name: 'Ada Lovelace', eddingtonMiles: 50, eddingtonKm: 70, eddingtonMinutes: 120, eddingtonFeet100: 30, eddingtonMeters100: 12 },
            { id: 'u2', name: 'Grace Hopper', eddingtonMiles: null, eddingtonKm: null, eddingtonMinutes: null, eddingtonFeet100: null, eddingtonMeters100: null },
        ]);
        findRoutes.mockResolvedValue([
            { userId: 'u1', polyline: north }, { userId: 'u1', polyline: north }, { userId: 'u1', polyline: south },
        ]);
    });

    it('counts a route exported in several formats once', async () => {
        const [ada, grace] = await getLeaderboard('u2');
        expect(ada).toEqual({ name: 'Ada L.', isYou: false, eddingtonMiles: 50, eddingtonKm: 70, eddingtonMinutes: 120, eddingtonFeet100: 30, eddingtonMeters100: 12, routesExported: 2 });
        expect(grace).toEqual({ name: 'Grace H.', isYou: true, eddingtonMiles: null, eddingtonKm: null, eddingtonMinutes: null, eddingtonFeet100: null, eddingtonMeters100: null, routesExported: 0 });
    });

    it('reads the running stats for the running board, for anyone who opted in (#389)', async () => {
        queryRaw.mockResolvedValue([
            { id: 'u1', name: 'Ada Lovelace', eddingtonMiles: 9, eddingtonKm: 14, eddingtonMinutes: 60, eddingtonFeet100: 5, eddingtonMeters100: 2 },
            { id: 'u2', name: 'Grace Hopper', eddingtonMiles: null, eddingtonKm: null, eddingtonMinutes: null, eddingtonFeet100: null, eddingtonMeters100: null },
            { id: 'u3', name: 'Alan Turing', eddingtonMiles: null, eddingtonKm: null, eddingtonMinutes: null, eddingtonFeet100: null, eddingtonMeters100: null },
        ]);
        const rows = await getLeaderboard('u2', 'running');
        // Alan has never run; Grace hasn't either, but it's her own board.
        expect(rows.map(r => r.name)).toEqual(['Ada L.', 'Grace H.']);
        expect(queryRaw.mock.calls[0]).toContain('__running');
        expect(queryRaw.mock.calls[0][0].join('')).toContain('WHERE u."showOnLeaderboard"');
        expect(findRoutes).not.toHaveBeenCalled();
    });

    it('reads the minutes and elevation Eddingtons from the cached stats (#337)', async () => {
        await getLeaderboard('u1');
        const sql = queryRaw.mock.calls[0][0].join('');
        for (const key of ['minutes', 'elevationFeet100', 'elevationMeters100']) expect(sql).toContain(`'{insights,eddington,${key},value}'`);
    });

    it('reads only riders who opted in, and never returns their ids', async () => {
        const rows = await getLeaderboard('u1');
        expect(queryRaw.mock.calls[0][0].join('')).toContain('WHERE u."showOnLeaderboard"');
        expect(findRoutes).toHaveBeenCalledWith(expect.objectContaining({ where: { user: { showOnLeaderboard: true } } }));
        expect(JSON.stringify(rows)).not.toMatch(/"id"|u1|Lovelace/);
    });
});
