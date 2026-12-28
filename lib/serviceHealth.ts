import { readPostgresCertExpiry } from './postgresCert';
import { prisma } from './prisma';
import { findMissingFromDatabase } from './schemaCheck';
import { sendTelegramMessage } from './telegram';

// The self-hosted backends (#129). The database is required; without Overpass
// or Open Topo Data the app falls back to slower public mirrors.
export type ServiceName = 'database' | 'overpass' | 'elevation';
export type ServiceStatus = Record<ServiceName, boolean>;

const PROBE_TIMEOUT_MS = 4000;
const CACHE_MS = 30 * 1000;
const LABELS: Record<ServiceName, string> = { database: 'Postgres', overpass: 'Overpass', elevation: 'Open Topo Data' };
const CERT_CHECK_MS = 60 * 60 * 1000;
const CERT_WARN_DAYS = 14;
const SCHEMA_CHECK_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function withTimeout<T>(p: Promise<T>): Promise<T> {
    return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timed out')), PROBE_TIMEOUT_MS))]);
}

async function probeHttp(url: string): Promise<void> {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

const PROBES: Record<ServiceName, () => Promise<unknown>> = {
    database: () => withTimeout(prisma.$queryRawUnsafe('SELECT 1')),
    overpass: () => process.env.OVERPASS_URL ? probeHttp(process.env.OVERPASS_URL.replace(/interpreter$/, 'status')) : Promise.resolve(),
    elevation: () => probeHttp(`${process.env.OPEN_TOPO_URL || 'https://opentopodata.bigtimber.cloud'}/v1/copernicus90?locations=0,0`),
};

const downSince = new Map<ServiceName, number>();

// Alerts on transitions only, so an outage sends one message per process, not one per page load.
async function alertTransitions(results: Record<ServiceName, string | null>, now: number): Promise<void> {
    const messages: string[] = [];
    for (const name of Object.keys(results) as ServiceName[]) {
        const error = results[name];
        const since = downSince.get(name);
        if (error && since === undefined) {
            downSince.set(name, now);
            messages.push(`StreetSweep: ${LABELS[name]} is DOWN (${error})`);
        } else if (!error && since !== undefined) {
            downSince.delete(name);
            messages.push(`StreetSweep: ${LABELS[name]} is back up after ${Math.max(1, Math.round((now - since) / 60000))} min`);
        }
    }
    if (messages.length > 0) await sendTelegramMessage(messages.join('\n'));
}

let certCheckedAt: number | null = null;
let certWarned = false;

// Catches a broken cert sync job before it becomes an outage (#155). Expired certs already alert as DOWN.
async function warnIfPostgresCertExpiring(now: number): Promise<void> {
    if (certCheckedAt !== null && now - certCheckedAt < CERT_CHECK_MS) return;
    certCheckedAt = now;
    const expiry = await readPostgresCertExpiry(process.env.DATABASE_URL!).catch(() => null);
    if (!expiry) return;
    const daysLeft = Math.ceil((expiry.getTime() - now) / DAY_MS);
    if (daysLeft > CERT_WARN_DAYS) {
        certWarned = false;
    } else if (daysLeft > 0 && !certWarned) {
        certWarned = true;
        await sendTelegramMessage(`StreetSweep: Postgres TLS certificate expires in ${daysLeft} days`);
    }
}

let schemaCheckedAt: number | null = null;
let schemaAlert: string | null = null;

// Schema changes are pushed to each database by hand, so a release can go live before
// its tables or columns exist (#316).
async function warnIfDatabaseBehindSchema(now: number): Promise<void> {
    if (schemaCheckedAt !== null && now - schemaCheckedAt < SCHEMA_CHECK_MS) return;
    schemaCheckedAt = now;
    let missing: string[];
    try {
        missing = await withTimeout(findMissingFromDatabase());
    } catch (e) {
        console.warn(`Schema check failed: ${e instanceof Error ? e.message : e}`);
        return;
    }
    const alert = missing.length > 0 ? `StreetSweep: the database is missing ${missing.join(', ')}` : null;
    if (alert && alert !== schemaAlert) {
        console.error(alert);
        await sendTelegramMessage(alert);
    }
    schemaAlert = alert;
}

let cached: { at: number; status: ServiceStatus } | null = null;
let inFlight: Promise<ServiceStatus> | null = null;

export async function checkServices(now = Date.now()): Promise<ServiceStatus> {
    if (cached && now - cached.at < CACHE_MS) return cached.status;
    inFlight ??= (async () => {
        const names = Object.keys(PROBES) as ServiceName[];
        const first = await Promise.allSettled(names.map(n => PROBES[n]()));
        // A busy server (e.g. building a large street graph) can fire a probe's timeout
        // late, ahead of a response that had already arrived. A real outage still fails
        // a second try; that false one doesn't, so it no longer shows the maintenance
        // banner or sends an alert (#216).
        const settled = await Promise.all(first.map((r, i) =>
            r.status === 'fulfilled' ? r : Promise.allSettled([PROBES[names[i]]()]).then(([retry]) => retry)));
        const results = Object.fromEntries(names.map((n, i) => {
            const r = settled[i];
            return [n, r.status === 'rejected' ? (r.reason?.message ?? String(r.reason)) : null];
        })) as Record<ServiceName, string | null>;
        await alertTransitions(results, now);
        await warnIfPostgresCertExpiring(now);
        if (results.database === null) await warnIfDatabaseBehindSchema(now);
        const status = Object.fromEntries(names.map(n => [n, results[n] === null])) as ServiceStatus;
        cached = { at: now, status };
        return status;
    })().finally(() => { inFlight = null; });
    return inFlight;
}
