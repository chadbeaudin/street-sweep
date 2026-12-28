import polyline from '@mapbox/polyline';
import { prisma } from './prisma';
import { haversineM } from './geometry';
import { distanceFromMeters } from './units';

export interface LeaderboardRow {
    name: string;
    isYou: boolean;
    eddingtonMiles: number | null;
    eddingtonKm: number | null;
    routesExported: number;
    milesPlanned: number;
}

interface RiderRow {
    id: string;
    name: string | null;
    eddingtonMiles: number | null;
    eddingtonKm: number | null;
}

// First name and last initial: other riders never see a full name.
export function publicName(name: string | null): string {
    const parts = name?.trim().split(/\s+/).filter(Boolean) ?? [];
    if (parts.length === 0) return 'Rider';
    if (parts.length === 1) return parts[0];
    return `${parts[0]} ${[...parts[parts.length - 1]][0]}.`;
}

function routeMiles(encoded: string): number {
    const line = polyline.decode(encoded);
    let meters = 0;
    for (let i = 1; i < line.length; i++) meters += haversineM(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
    return distanceFromMeters(meters, 'imperial');
}

// Only riders who opted in. Eddington comes from the cycling stats row, which is keyed by the bare athlete id.
export async function getLeaderboard(viewerId: string): Promise<LeaderboardRow[]> {
    const [riders, exports] = await Promise.all([
        prisma.$queryRaw<RiderRow[]>`
            SELECT u.id, u.name,
                (s.stats #>> '{insights,eddington,miles,value}')::int AS "eddingtonMiles",
                (s.stats #>> '{insights,eddington,km,value}')::int AS "eddingtonKm"
            FROM users u
            LEFT JOIN stats_cache s ON s."athleteId" = u."athleteId"
            WHERE u."showOnLeaderboard"
        `,
        prisma.exportedRoute.findMany({ where: { user: { showOnLeaderboard: true } }, select: { userId: true, polyline: true } }),
    ]);

    // One route sent out as GPX, FIT and Garmin is stored three times but counts once.
    const routesByUser = new Map<string, Set<string>>();
    for (const { userId, polyline: encoded } of exports) {
        const routes = routesByUser.get(userId) ?? new Set();
        routesByUser.set(userId, routes.add(encoded));
    }

    return riders.map(({ id, name, eddingtonMiles, eddingtonKm }) => {
        const routes = [...(routesByUser.get(id) ?? [])];
        return {
            name: publicName(name),
            isYou: id === viewerId,
            eddingtonMiles,
            eddingtonKm,
            routesExported: routes.length,
            milesPlanned: routes.reduce((sum, r) => sum + routeMiles(r), 0),
        };
    });
}
