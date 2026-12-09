import crypto from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import type { OverpassResponse } from './types';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const CACHE_DIR = process.env.OSM_CACHE_DIR || path.join(process.cwd(), '.cache', 'osm');
const TTL_MS = 1000 * 60 * 60 * 24 * 30;
const MAX_CACHE_FILES = 2_000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
let lastSweepAt = 0;

export async function sweepDiskCache(maxFiles = MAX_CACHE_FILES, now = Date.now()): Promise<number> {
    try {
        await ensureDir();
        const names = await fs.readdir(CACHE_DIR);
        const entries: { full: string; mtimeMs: number }[] = [];
        let removed = 0;
        for (const name of names) {
            if (!name.endsWith('.json.gz')) continue;
            const full = path.join(CACHE_DIR, name);
            const st = await fs.stat(full).catch(() => null);
            if (!st) continue;
            if (now - st.mtimeMs > TTL_MS) {
                await fs.unlink(full).catch(() => {});
                removed++;
            } else {
                entries.push({ full, mtimeMs: st.mtimeMs });
            }
        }
        if (entries.length > maxFiles) {
            entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
            const excess = entries.length - maxFiles;
            for (let i = 0; i < excess; i++) {
                await fs.unlink(entries[i].full).catch(() => {});
                removed++;
            }
        }
        return removed;
    } catch {
        return 0;
    }
}

let dirEnsured: Promise<void> | null = null;
function ensureDir(): Promise<void> {
    if (!dirEnsured) dirEnsured = fs.mkdir(CACHE_DIR, { recursive: true }).then(() => undefined);
    return dirEnsured;
}

function fileFor(key: string): string {
    // Cache keys (e.g. "v4_47.6150,-117.4850,47.6700,-117.3300") are filesystem-safe
    // but the commas are noisy — swap for underscores so listings stay readable.
    return path.join(CACHE_DIR, key.replace(/[,]/g, '_') + '.json.gz');
}

export async function readDiskCache(key: string): Promise<OverpassResponse | null> {
    try {
        await ensureDir();
        const file = fileFor(key);
        const stat = await fs.stat(file).catch(() => null);
        if (!stat) return null;
        if (Date.now() - stat.mtimeMs > TTL_MS) {
            await fs.unlink(file).catch(() => {});
            return null;
        }
        const gzipped = await fs.readFile(file);
        const json = (await gunzip(gzipped)).toString('utf8');
        return JSON.parse(json) as OverpassResponse;
    } catch (e: any) {
        // Corrupt file, IO error, etc. — treat as miss; the caller will refill.
        console.warn(`[osmDiskCache] read failed for ${key}: ${e?.message || e}`);
        return null;
    }
}

export async function writeDiskCache(key: string, data: OverpassResponse): Promise<void> {
    try {
        await ensureDir();
        const file = fileFor(key);
        const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        const gzipped = await gzip(Buffer.from(JSON.stringify(data), 'utf8'));
        await fs.writeFile(tmp, gzipped);
        await fs.rename(tmp, file);
        const now = Date.now();
        if (now - lastSweepAt >= SWEEP_INTERVAL_MS) {
            lastSweepAt = now;
            void sweepDiskCache();
        }
    } catch (e: any) {
        console.warn(`[osmDiskCache] write failed for ${key}: ${e?.message || e}`);
    }
}

export function getCacheDir(): string {
    return CACHE_DIR;
}
