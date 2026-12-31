import fs from 'fs';
import path from 'path';
import polyline from '@mapbox/polyline';
import { Client } from 'pg';
import { encryptToken } from '../lib/tokenCrypto';
import { haversineM } from '../lib/geometry';
import { computeRiderInsights } from '../lib/statsInsights';
import { E2E_ATHLETE_ID, E2E_ENV, E2E_SESSION_TOKEN } from './env';

export interface Rider { userId: string; athleteId: string; sessionToken: string; name: string; firstActivityId: number }

// The rider the original smoke tests share. Other tests get one each from the `rider` fixture (e2e/app.ts).
const SHARED_RIDER: Rider = { userId: 'e2e-user', athleteId: E2E_ATHLETE_ID, sessionToken: E2E_SESSION_TOKEN, name: 'E2E Rider', firstActivityId: 1000 };

interface FixtureWay { id: number; tags?: { name?: string }; geometry: { lat: number; lon: number }[] }

// Two "rides" along the longest fixture streets, so the ridden overlay lands on real roads.
export function fixtureRides(): { id: number; name: string; poly: [number, number][] }[] {
    const { elements } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'osm.json'), 'utf8')) as { elements: FixtureWay[] };
    const length = (w: FixtureWay) => haversineM(w.geometry[0].lat, w.geometry[0].lon, w.geometry.at(-1)!.lat, w.geometry.at(-1)!.lon);
    return [...elements]
        .sort((a, b) => length(b) - length(a))
        .slice(0, 2)
        .map((w, i) => ({ id: 1000 + i, name: w.tags?.name ?? `E2E ride ${i + 1}`, poly: w.geometry.map(g => [g.lat, g.lon] as [number, number]) }));
}

// One ride along each unbroken stretch of the named streets.
export function ridesAlong(streets: string[]): ReturnType<typeof fixtureRides> {
    const { elements } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'osm.json'), 'utf8')) as { elements: FixtureWay[] };
    return streets.flatMap(name => {
        const left = elements.filter(w => w.tags?.name === name).map(w => w.geometry.map(g => [g.lat, g.lon] as [number, number]));
        const stretches: [number, number][][] = [];
        while (left.length > 0) {
            let line = left.pop()!;
            for (let i = 0; i < left.length; i++) {
                const same = (p: [number, number], q: [number, number]) => p[0] === q[0] && p[1] === q[1];
                const joins = [left[i], [...left[i]].reverse()].flatMap(part => same(line.at(-1)!, part[0]) ? [[...line, ...part.slice(1)]] : same(part.at(-1)!, line[0]) ? [[...part, ...line.slice(1)]] : []);
                if (joins.length === 0) continue;
                line = joins[0];
                left.splice(i, 1);
                i = -1; // the longer line may now reach one skipped before
            }
            stretches.push(line);
        }
        return stretches.map(poly => ({ name, poly }));
    }).map((ride, i) => ({ id: 1000 + i, ...ride }));
}

// Enough of a stats payload for the Stats panel to render; the Eddington numbers are what the leaderboard reads.
export function seededStats() {
    const e = (value: number) => ({ value, nextTarget: value + 1, daysNeeded: 1 });
    return {
        version: CURRENT_STATS,
        totalActivities: 2,
        insights: {
            ...computeRiderInsights([]),
            eddington: { miles: e(42), km: e(60), minutes: e(75), elevationFeet100: e(3), elevationMeters100: e(1) },
        },
    };
}

// Newer than any real version, so the worker leaves these numbers alone.
const CURRENT_STATS = 9999;

// Marks a rider's stats as calculated by an older version, which queues a fresh calculation when they are next opened.
export async function outdateStats({ athleteId }: Rider) {
    const db = new Client({ connectionString: E2E_ENV.DATABASE_URL });
    await db.connect();
    try {
        await db.query(`UPDATE stats_cache SET stats = jsonb_set(stats::jsonb, '{version}', '1') WHERE "athleteId" = $1`, [athleteId]);
    } finally {
        await db.end();
    }
}

// Gives a rider a token Strava replaces on every use (e2e/stub-server.mjs). The time keeps reruns from reusing one.
export async function giveReplacedToken({ athleteId }: Rider) {
    const db = new Client({ connectionString: E2E_ENV.DATABASE_URL });
    await db.connect();
    try {
        await db.query(`UPDATE accounts SET refresh_token = $1 WHERE provider = 'strava' AND "providerAccountId" = $2`, [encryptToken(`replaced-${athleteId}-${Date.now()}`), athleteId]);
    } finally {
        await db.end();
    }
}

const MILE = 1609.344;

// Turns a rider into a runner: two years of runs, with a race, trails, a hike and an hour on a treadmill. `daysAgo` keeps them in the recent trend.
export async function seedRuns({ athleteId, firstActivityId }: Rider) {
    const [track] = fixtureRides();
    const activity = (i: number, name: string, type: string, daysAgo: number, miles: number, minutes: number, extra: object = {}) => {
        const start = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
        return {
            id: String(firstActivityId + 50 + i), name, type, sport_type: type, start_date: start, start_date_local: start,
            distance: miles * MILE, moving_time: minutes * 60, total_elevation_gain: 30, has_heartrate: true, average_heartrate: 150, max_heartrate: 172,
            map: { summary_polyline: polyline.encode(track.poly) }, ...extra,
        };
    };
    const activities = [
        activity(0, 'Easy five', 'Run', 1, 5, 45),
        activity(1, 'Parkrun', 'Run', 4, 5000 / MILE, 20, { average_heartrate: 178, max_heartrate: 190 }),
        activity(2, 'Ridge trail', 'TrailRun', 6, 6, 72),
        activity(3, 'Dog walk', 'Walk', 8, 3, 60, { average_heartrate: 95, max_heartrate: 110 }),
        activity(4, 'Treadmill', 'Run', 10, 6, 50, { map: { summary_polyline: '' } }),
        activity(5, 'Long run', 'Run', 40, 13.2, 118),
        ...Array.from({ length: 12 }, (_, i) => activity(6 + i, `Month run ${i + 1}`, 'Run', 60 + i * 30, 4 + (i % 3), 36 + (i % 3) * 8)),
    ];
    const db = new Client({ connectionString: E2E_ENV.DATABASE_URL });
    await db.connect();
    try {
        await db.query('DELETE FROM stats_cache WHERE "athleteId" = $1', [`${athleteId}__running`]);
        await db.query('UPDATE strava_activity_cache SET activities = $1, "syncedAt" = now(), "fullSyncedAt" = now() WHERE "athleteId" = $2', [JSON.stringify(activities), athleteId]);
    } finally {
        await db.end();
    }
}

export const seed = () => seedRider(SHARED_RIDER);

export async function seedRider(rider: Rider, rides = fixtureRides()) {
    const { userId, athleteId, sessionToken, name, firstActivityId } = rider;
    // Rides older than the 14-day stream window and with detail rows already stored, so no Strava call is made.
    const activities = rides.map((r, i) => ({
        id: firstActivityId + i,
        name: r.name,
        map: { summary_polyline: polyline.encode(r.poly) },
        start_date: '2026-01-15T16:00:00Z',
        distance: 1000,
        total_elevation_gain: 10,
        moving_time: 300,
        type: 'Ride',
        sport_type: 'Ride',
    }));

    // Plain SQL: the generated Prisma client is ESM-only and won't load in Playwright's runner.
    const db = new Client({ connectionString: E2E_ENV.DATABASE_URL });
    await db.connect();
    try {
        await db.query('DELETE FROM users WHERE id = $1', [userId]);
        // A local database keeps what the last run left behind.
        await db.query('DELETE FROM ridden_roads_tiles WHERE "athleteKey" = $1', [athleteId]);
        await db.query('DELETE FROM ridden_roads_jobs WHERE "athleteId" = $1', [athleteId]);
        await db.query('DELETE FROM strava_sync_events WHERE "athleteId" = $1', [athleteId]);
        await db.query('INSERT INTO users (id, name, "athleteId") VALUES ($1, $2, $3)', [userId, name, athleteId]);
        await db.query(
            'INSERT INTO accounts (id, "userId", type, provider, "providerAccountId", refresh_token, scope) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [`${userId}-account`, userId, 'oauth', 'strava', athleteId, encryptToken(`refresh-${athleteId}`), 'read,activity:read'],
        );
        await db.query(
            'INSERT INTO sessions (id, "sessionToken", "userId", expires) VALUES ($1, $2, $3, $4)',
            [`${userId}-session`, sessionToken, userId, new Date(Date.now() + 24 * 60 * 60 * 1000)],
        );
        await db.query(
            `INSERT INTO strava_activity_cache ("athleteId", activities, "syncedAt", "fullSyncedAt") VALUES ($1, $2, now(), now())
             ON CONFLICT ("athleteId") DO UPDATE SET activities = EXCLUDED.activities, "syncedAt" = now(), "fullSyncedAt" = now()`,
            [athleteId, JSON.stringify(activities)],
        );
        await db.query(
            `INSERT INTO stats_cache ("athleteId", stats) VALUES ($1, $2)
             ON CONFLICT ("athleteId") DO UPDATE SET stats = EXCLUDED.stats`,
            [athleteId, JSON.stringify(seededStats())],
        );
        for (const a of activities) {
            await db.query(
                `INSERT INTO strava_activity_detail ("activityId", "athleteId", polyline) VALUES ($1, $2, '')
                 ON CONFLICT ("activityId") DO UPDATE SET "athleteId" = EXCLUDED."athleteId", polyline = ''`,
                [String(a.id), athleteId],
            );
        }
    } finally {
        await db.end();
    }
}
