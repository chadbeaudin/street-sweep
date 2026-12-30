// The actual recompute pipeline, run only by the separate worker container
// (see app/api/internal/ridden-roads-tick/route.ts and
// scripts/worker-tick-loop.js) -- never inline in a web-serving request. This used to run
// fire-and-forget inside the same process as web traffic and could OOM-crash
// or block the whole app's event loop for 10+ minutes (a real prod incident);
// see lib/riddenRoadsRefresh.ts's own comment for the full story.
import { prisma } from './prisma';
import { incrementMetric, recordJobRun } from './metrics';
import { fetchOSMData } from './overpass';
import { roadsFromOSM } from './roadsFromOSM';
import { dedupeRiddenRoads, filterRiddenRoadsToBbox } from './riddenRoads';
import { fetchCyclingRiddenRoads } from './strava';
import { RIDDEN_VERSION, tileBbox, decryptJobCreds, ActivityMode } from './riddenRoadsRefresh';

const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;
const STALE_RUNNING_MS = 5 * 60 * 1000;

// Jobs whose last run finished no tiles, usually because map data was unavailable.
// Each run reloads the rider's whole history, so they wait longer every time (#309).
const FIRST_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 5 * 60 * 1000;
const stalledJobs = new Map<string, { runs: number; retryAt: number }>();

function recordProgress(key: string, madeProgress: boolean, now = Date.now()) {
    if (madeProgress) { stalledJobs.delete(key); return; }
    const runs = (stalledJobs.get(key)?.runs ?? 0) + 1;
    stalledJobs.set(key, { runs, retryAt: now + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (runs - 1)) });
}

type Job = NonNullable<Awaited<ReturnType<typeof claimNextJob>>>;

export async function claimNextJob() {
    const staleThreshold = new Date(Date.now() - STALE_RUNNING_MS);
    const candidate = await prisma.riddenRoadsJob.findFirst({
        where: {
            OR: [{ status: 'queued' }, { status: 'running', updatedAt: { lt: staleThreshold } }],
            key: { notIn: [...stalledJobs].filter(([, s]) => s.retryAt > Date.now()).map(([key]) => key) },
        },
        orderBy: { updatedAt: 'asc' },
    });
    if (!candidate) return null;

    // Optimistic claim: only succeeds if another worker tick hasn't already
    // picked it up between the find and this update.
    const claimed = await prisma.riddenRoadsJob.updateMany({
        where: { key: candidate.key, status: candidate.status },
        data: { status: 'running' },
    });
    if (claimed.count === 0) return null;
    return prisma.riddenRoadsJob.findUnique({ where: { key: candidate.key } });
}

// Padding beyond a tile's own edges to pull in GPS points/OSM ways that cross
// the boundary -- matches dedupeRiddenRoads's own 50m proximity tolerance so a
// ridden road right at a tile edge doesn't lose the samples that would prove
// it was ridden.
const TILE_MATCH_PADDING_M = 50;

// Rides only pass through a small fraction of tiles, so those are the only
// ones that cost an Overpass fetch; use higher concurrency against a self-hosted
// NAS Overpass instance while staying polite to public mirrors (#265).
function fetchConcurrency(): number {
    const explicit = Number(process.env.RIDDEN_FETCH_CONCURRENCY);
    if (Number.isFinite(explicit) && explicit >= 1) return Math.floor(explicit);
    return process.env.OVERPASS_URL ? 12 : 4;
}
const DB_FLUSH_BATCH = 10;

async function forEachConcurrent<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) await fn(items[next++]);
    }));
}

// Removes finished tiles in SQL rather than writing back a snapshot, so
// concurrent completions and the API route extending the job with newly
// requested tiles never overwrite each other.
async function markTilesDone(key: string, tiles: string[]) {
    await prisma.$executeRaw`
        UPDATE ridden_roads_jobs
        SET tiles = COALESCE((SELECT jsonb_agg(t) FROM jsonb_array_elements(tiles) t WHERE NOT (t #>> '{}') = ANY(${tiles}::text[])), '[]'::jsonb),
            "updatedAt" = now()
        WHERE key = ${key}`;
}

async function processJob(job: Job) {
    const { key, athleteId, mode } = job;
    const pending: string[] = Array.isArray(job.tiles) ? (job.tiles as any) : [];
    console.log(`${ts()} RiddenRoads worker: starting ${key} (${pending.length} tiles pending)`);
    if (pending.length > 0) {
        const creds = { ...decryptJobCreds(job.credsEncrypted), athleteId };

        // Fetched once per tick, not per tile -- this is proportional to one
        // rider's own ride count, which is bounded regardless of how many tiles
        // are being (re)computed this tick.
        const { riddenRoads } = await fetchCyclingRiddenRoads(creds, mode as ActivityMode, { fullResolution: true });

        const empty: string[] = [];
        const withRides: { tile: string; localRidden: [number, number][][] }[] = [];
        for (const tile of pending) {
            const localRidden = filterRiddenRoadsToBbox(riddenRoads, tileBbox(tile), TILE_MATCH_PADDING_M) ?? [];
            if (localRidden.length > 0) withRides.push({ tile, localRidden });
            else empty.push(tile);
        }

        // Nothing this rider has ever done passes through these tiles -- an
        // empty (but present) cache row still avoids re-checking them on every
        // future viewport visit. Written in one batch since they're most tiles.
        if (empty.length > 0) {
            const refreshedAt = new Date();
            await prisma.$transaction([
                prisma.riddenRoadsTile.deleteMany({ where: { athleteKey: key, tile: { in: empty } } }),
                prisma.riddenRoadsTile.createMany({ data: empty.map(tile => ({ athleteKey: key, tile, roads: [], version: RIDDEN_VERSION, refreshedAt })) }),
            ]);
            await markTilesDone(key, empty);
        }

        let done = empty.length;
        const completedBatch: { tile: string; roads: [number, number][][] }[] = [];
        let flushChain: Promise<void> = Promise.resolve();

        const flushCompleted = () => {
            if (completedBatch.length === 0) return flushChain;
            const batch = completedBatch.splice(0, completedBatch.length);
            flushChain = flushChain.then(async () => {
                const refreshedAt = new Date();
                const tileNames = batch.map(b => b.tile);
                if (batch.length === 1) {
                    const b = batch[0];
                    await prisma.riddenRoadsTile.upsert({
                        where: { athleteKey_tile: { athleteKey: key, tile: b.tile } },
                        create: { athleteKey: key, tile: b.tile, roads: b.roads as any, version: RIDDEN_VERSION, refreshedAt },
                        update: { roads: b.roads as any, version: RIDDEN_VERSION, refreshedAt },
                    });
                } else {
                    await prisma.$transaction([
                        prisma.riddenRoadsTile.deleteMany({ where: { athleteKey: key, tile: { in: tileNames } } }),
                        prisma.riddenRoadsTile.createMany({
                            data: batch.map(b => ({ athleteKey: key, tile: b.tile, roads: b.roads as any, version: RIDDEN_VERSION, refreshedAt })),
                        }),
                    ]);
                }
                await markTilesDone(key, tileNames);
                done += batch.length;
            });
            return flushChain;
        };

        await forEachConcurrent(withRides, fetchConcurrency(), async ({ tile, localRidden }) => {
            try {
                const osm = await fetchOSMData(tileBbox(tile));
                if (osm.unavailable) throw new Error('map data unavailable');
                const deduped = dedupeRiddenRoads(localRidden, roadsFromOSM(osm), tileBbox(tile));
                completedBatch.push({ tile, roads: deduped });
                if (completedBatch.length >= DB_FLUSH_BATCH) {
                    await flushCompleted();
                }
            } catch (e: any) {
                console.warn(`${ts()} RiddenRoads worker: tile ${tile} failed, will retry next tick: ${e.message}`);
                incrementMetric('worker.ridden_roads.tile_failed');
            }
        });
        await flushCompleted();
        console.log(`${ts()} RiddenRoads worker: ${done}/${pending.length} tiles done for ${key}`);
        recordProgress(key, done > 0);
    }

    // Anything still pending -- failed tiles, or tiles the API route added
    // while this tick ran -- goes back to the queue for the next tick.
    await prisma.$executeRaw`DELETE FROM ridden_roads_jobs WHERE key = ${key} AND jsonb_array_length(tiles) = 0`;
    await prisma.$executeRaw`UPDATE ridden_roads_jobs SET status = 'queued' WHERE key = ${key} AND status = 'running'`;
}

// Claims and fully processes at most one job, then returns. Called
// repeatedly by the worker machine's self-ticking loop (see
// app/api/internal/ridden-roads-tick/route.ts) -- intentionally does not loop
// internally, so each tick is one bounded, checkpointed unit of work.
export async function tickRiddenRoadsWorker(): Promise<{ processed: boolean; key?: string }> {
    const job = await claimNextJob();
    if (!job) return { processed: false };
    const start = Date.now();
    try {
        await processJob(job);
        recordJobRun('ridden_roads', Date.now() - start, true);
        return { processed: true, key: job.key };
    } catch (e: any) {
        recordJobRun('ridden_roads', Date.now() - start, false);
        console.warn(`${ts()} RiddenRoads worker: job ${job.key} failed: ${e.message}`);
        await prisma.riddenRoadsJob.update({ where: { key: job.key }, data: { status: 'failed', error: e.message } }).catch(() => {});
        return { processed: true, key: job.key };
    }
}
