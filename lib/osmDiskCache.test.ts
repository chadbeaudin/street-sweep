import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';

describe('osmDiskCache (#253)', () => {
    let dir: string;
    const origEnv = process.env.OSM_CACHE_DIR;

    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'osm-disk-cache-'));
        process.env.OSM_CACHE_DIR = dir;
        jest.resetModules();
    });

    afterEach(async () => {
        process.env.OSM_CACHE_DIR = origEnv;
        await fs.rm(dir, { recursive: true, force: true });
    });

    it('handles concurrent writes to the same key without racing on a shared .tmp file', async () => {
        const { writeDiskCache, readDiskCache } = require('./osmDiskCache');
        const payload = { elements: [{ type: 'node', id: 1, lat: 47.6, lon: -117.4 }] };
        await Promise.all(Array.from({ length: 6 }, () => writeDiskCache('v4_1,2,3,4', payload)));
        expect(await readDiskCache('v4_1,2,3,4')).toEqual(payload);
    });

    it('evicts oldest files beyond maxFiles during sweepDiskCache', async () => {
        const { writeDiskCache, sweepDiskCache } = require('./osmDiskCache');
        const payload = { elements: [] };
        await writeDiskCache('k1', payload);
        await new Promise(r => setTimeout(r, 15));
        await writeDiskCache('k2', payload);
        await new Promise(r => setTimeout(r, 15));
        await writeDiskCache('k3', payload);

        const removed = await sweepDiskCache(2);
        expect(removed).toBe(1);
        const remaining = (await fs.readdir(dir)).sort();
        expect(remaining).toEqual(['k2.json.gz', 'k3.json.gz']);
    });
});
