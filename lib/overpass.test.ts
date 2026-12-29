jest.mock('./prisma', () => ({
    prisma: {
        osmCache: {
            findUnique: jest.fn().mockResolvedValue(null),
            upsert: jest.fn().mockResolvedValue({}),
            delete: jest.fn().mockResolvedValue({}),
        }
    }
}));

jest.mock('./osmDiskCache', () => ({
    readDiskCache: jest.fn().mockResolvedValue(null),
    writeDiskCache: jest.fn().mockResolvedValue(undefined),
}));

import { fetchOSMData, resetCircuitBreakers, clearOSMCache, estimateElementBytes, osmCacheBytes } from './overpass';
import { readDiskCache } from './osmDiskCache';
import * as metrics from './metrics';

describe('fetchOSMData robustness', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        resetCircuitBreakers();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    // Small bbox snapping to a single 0.05×0.05 tile (0.0025 sq deg) so 2-element
    // mock responses aren't rejected by the sparse-data guard (threshold > 0.003 sq deg).
    const mockBBox = { south: 40.01, west: -105.04, north: 40.04, east: -105.01 };

    it('returns empty fallback when ALL mirrors fail with 504 Gateway Timeout', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: false,
            status: 504,
            statusText: 'Gateway Timeout',
            text: async () => 'Gateway Timeout'
        });

        const result = await fetchOSMData(mockBBox);
        expect(result.elements).toEqual([]);
        expect(result.generator).toBe('StreetSweep fallback');
    });

    it('returns empty fallback when ALL mirrors fail with 429 Too Many Requests', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text: async () => 'Too Many Requests'
        });

        const result = await fetchOSMData(mockBBox);
        expect(result.elements).toEqual([]);
        expect(result.generator).toBe('StreetSweep fallback');
    });

    it('parses successful response correctly', async () => {
        const mockResponse = {
            elements: [
                { type: 'node', id: 1, lat: 40.0, lon: -105.0 },
                { type: 'way', id: 2, nodes: [1] }
            ]
        };

        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => mockResponse
        });

        const data = await fetchOSMData(mockBBox);
        expect(data).toEqual(mockResponse);
    });
});

describe('fetchOSMData in-memory cache eviction', () => {
    beforeEach(() => {
        resetCircuitBreakers();
        clearOSMCache();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    // Real-world bug (prod OOM crash): the in-memory OSM_CACHE Map was
    // unbounded, so every distinct tile fetched over a process's lifetime
    // stayed cached forever -- a single ridden-roads overlay recompute alone
    // touches ~1750 tiles. Verifies the cache now evicts its oldest entries
    // past a fixed cap instead of growing forever: fetch one more distinct
    // tile than the cap allows, then confirm the very first tile requires a
    // fresh network fetch again (it was evicted) while a tile fetched more
    // recently is still served from cache (no new network call).
    it('evicts the oldest entries once the cache exceeds its size cap, without erroring', async () => {
        const OSM_CACHE_MAX_ENTRIES = 2000;
        let fetchCount = 0;
        global.fetch = jest.fn(async () => {
            fetchCount++;
            return {
                ok: true,
                json: async () => ({ elements: [{ type: 'node', id: fetchCount, lat: 40, lon: -105 }] }),
            };
        }) as any;

        // Small, tile-aligned bboxes (0.005° apart) so each gets a distinct
        // cache key, staying under the sparse-data guard (< 0.003 sq deg).
        const bboxAt = (i: number) => ({ south: 40 + i * 0.01, west: -105 - i * 0.01, north: 40.0025 + i * 0.01, east: -104.9975 - i * 0.01 });

        for (let i = 0; i < OSM_CACHE_MAX_ENTRIES + 1; i++) {
            await fetchOSMData(bboxAt(i));
        }
        expect(fetchCount).toBe(OSM_CACHE_MAX_ENTRIES + 1);

        // The very first tile should have been evicted -- refetching it hits
        // the network again (disk/DB cache is mocked empty in this file).
        await fetchOSMData(bboxAt(0));
        expect(fetchCount).toBe(OSM_CACHE_MAX_ENTRIES + 2);

        // The most recently fetched tile is still in cache -- no new network call.
        await fetchOSMData(bboxAt(OSM_CACHE_MAX_ENTRIES));
        expect(fetchCount).toBe(OSM_CACHE_MAX_ENTRIES + 2);
    });

    it('stays under its byte limits however large each area is (#304)', async () => {
        clearOSMCache();
        const geometry = Array.from({ length: 500_000 }, () => ({ lat: 40.001, lon: -105.001 }));
        let id = 0;
        global.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ elements: [{ type: 'way', id: ++id, nodes: [1, 2], geometry, tags: { highway: 'residential' } }] }),
        })) as any;
        const areaAt = (i: number) => ({ south: 40 + i * 0.01, west: -105, north: 40.0025 + i * 0.01, east: -104.9975 });

        for (let i = 0; i < 20; i++) await fetchOSMData(areaAt(i)); // 25MB each, 500MB in all
        expect(osmCacheBytes()).toBeGreaterThan(100e6);
        expect(osmCacheBytes()).toBeLessThanOrEqual(300e6);
        await fetchOSMData(areaAt(19));
        expect(global.fetch).toHaveBeenCalledTimes(20);
        clearOSMCache();
        expect(osmCacheBytes()).toBe(0);
    });

    it('estimates size from geometry, node ids and tags', () => {
        expect(estimateElementBytes([
            { type: 'node', id: 1, lat: 40, lon: -105 },
            { type: 'way', id: 2, nodes: [1, 3], geometry: [{ lat: 40, lon: -105 }, { lat: 41, lon: -105 }], tags: { highway: 'path' } },
        ])).toBe(300 + 300 + 2 * 50 + 2 * 8 + 80);
    });
});

describe('fetchOSMData sparse-floor trust for self-hosted Overpass', () => {
    const selfHostedUrl = 'https://self-hosted.test/api/interpreter';
    // A large-enough bbox (> 0.003 sq deg) to trigger the sparse-floor guard.
    const largeBBox = { south: 44.05, west: -121.35, north: 44.15, east: -121.15 };

    beforeEach(() => {
        jest.resetModules();
        process.env.OVERPASS_URL = selfHostedUrl;
        global.fetch = jest.fn();
    });

    afterEach(() => {
        delete process.env.OVERPASS_URL;
        jest.restoreAllMocks();
    });

    it('trusts a low-element response from the self-hosted mirror instead of cascading to public mirrors', async () => {
        const { fetchOSMData: fetchWithSelfHosted, resetCircuitBreakers: reset } = require('./overpass');
        reset();

        const sparseButRealResponse = { elements: [{ type: 'way', id: 1, nodes: [] }] }; // 1 elem, well under any urban floor
        (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => sparseButRealResponse });

        const data = await fetchWithSelfHosted(largeBBox);
        expect(data).toEqual(sparseButRealResponse);
        expect(global.fetch).toHaveBeenCalledTimes(1); // no cascade to other mirrors
    });

    it('trusts a zero-element response from the self-hosted mirror without opening its circuit', async () => {
        const { fetchOSMData: fetchWithSelfHosted, resetCircuitBreakers: reset } = require('./overpass');
        reset();

        const roadless = { elements: [] };
        const nonEmpty = { elements: [{ type: 'way', id: 2, nodes: [] }] };
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({ ok: true, json: async () => roadless })
            .mockResolvedValueOnce({ ok: true, json: async () => nonEmpty });

        expect(await fetchWithSelfHosted(largeBBox)).toEqual(roadless);
        expect(global.fetch).toHaveBeenCalledTimes(1); // no cascade to public mirrors

        // The next request still goes to the self-hosted mirror rather than skipping it.
        const otherBBox = { south: 45.05, west: -121.35, north: 45.15, east: -121.15 };
        expect(await fetchWithSelfHosted(otherBBox)).toEqual(nonEmpty);
        expect((global.fetch as jest.Mock).mock.calls[1][0]).toBe(selfHostedUrl);
    });
});

describe('fetchOSMData metrics (#117)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        resetCircuitBreakers();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('records a network miss and Overpass call, then a memory hit for the same tile', async () => {
        const lookups = jest.spyOn(metrics, 'recordCacheLookup');
        const calls = jest.spyOn(metrics, 'recordExternalCall');
        (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [{ type: 'node', id: 1, lat: 41.0, lon: -106.0 }] }) });
        const bbox = { south: 41.001, west: -106.004, north: 41.003, east: -106.002 };

        await fetchOSMData(bbox);
        await fetchOSMData(bbox);

        expect(lookups.mock.calls).toEqual([['osm', 'miss'], ['osm', 'memory']]);
        expect(calls).toHaveBeenCalledWith('overpass', 'ok');
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('records a disk hit', async () => {
        const lookups = jest.spyOn(metrics, 'recordCacheLookup');
        (readDiskCache as jest.Mock).mockResolvedValueOnce({ elements: [{ type: 'node', id: 1, lat: 42.0, lon: -107.0 }] });
        await fetchOSMData({ south: 42.001, west: -107.004, north: 42.003, east: -107.002 });
        expect(lookups).toHaveBeenCalledWith('osm', 'disk');
    });

    it('records rate-limited mirrors and their circuits opening', async () => {
        const calls = jest.spyOn(metrics, 'recordExternalCall');
        const breakers = jest.spyOn(metrics, 'recordExternalBreaker');
        (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 429, text: async () => 'slow down' });
        await fetchOSMData({ south: 43.001, west: -108.004, north: 43.003, east: -108.002 });
        expect(calls).toHaveBeenCalledWith('overpass', 'rate_limited');
        expect(breakers).toHaveBeenCalledWith('overpass');
    });
});

describe('fetchOSMData cell-level cache reuse (#263)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        resetCircuitBreakers();
        clearOSMCache();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('serves an overlapping sub-bbox from the cell cache without another network call', async () => {
        const wayInCenter = {
            type: 'way',
            id: 101,
            nodes: [1, 2],
            geometry: [{ lat: 47.652, lon: -117.388 }, { lat: 47.653, lon: -117.387 }],
            tags: { highway: 'residential' },
        };
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({ elements: [wayInCenter] }),
        });

        await fetchOSMData({ south: 47.641, west: -117.409, north: 47.669, east: -117.361 });
        expect(global.fetch).toHaveBeenCalledTimes(1);

        // Smaller bbox inside the viewport (e.g. /api/step or /api/generate) hits RAM cell cache
        const sub = await fetchOSMData({ south: 47.650, west: -117.390, north: 47.655, east: -117.385 });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(sub.elements.map(e => e.id)).toContain(101);
    });

    it('fetches only the missing strip on a small pan and merges with cached cells', async () => {
        const southWay = {
            type: 'way',
            id: 201,
            nodes: [1, 2],
            geometry: [{ lat: 47.656, lon: -117.389 }, { lat: 47.657, lon: -117.388 }],
            tags: { highway: 'residential' },
        };
        const northWay = {
            type: 'way',
            id: 202,
            nodes: [3, 4],
            geometry: [{ lat: 47.662, lon: -117.389 }, { lat: 47.663, lon: -117.388 }],
            tags: { highway: 'residential' },
        };
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [southWay] }) })
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [northWay] }) });

        await fetchOSMData({ south: 47.650, west: -117.390, north: 47.660, east: -117.380 });
        const panned = await fetchOSMData({ south: 47.655, west: -117.390, north: 47.665, east: -117.380 });

        expect(global.fetch).toHaveBeenCalledTimes(2);
        // Second Overpass request should only ask for the new northern 0.005° strip (47.660..47.665)
        const secondBody = decodeURIComponent(String((global.fetch as jest.Mock).mock.calls[1][1].body));
        expect(secondBody).toMatch(/\(47\.66\d*,-117\.39\d*,47\.665\d*,-117\.38\d*\)/);
        expect(panned.elements.map(e => e.id)).toEqual(expect.arrayContaining([201, 202]));
    });

    it('does not remember an area whose new strip could not be fetched (#309)', async () => {
        const way = (id: number, lat: number) => ({ type: 'way', id, nodes: [1, 2], geometry: [{ lat, lon: -117.289 }, { lat: lat + 0.001, lon: -117.288 }], tags: { highway: 'residential' } });
        const before = { south: 47.750, west: -117.290, north: 47.760, east: -117.280 };
        const panned = { south: 47.755, west: -117.290, north: 47.765, east: -117.280 };
        (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [way(301, 47.756)] }) });
        await fetchOSMData(before);

        (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 504, text: async () => 'down' });
        const partial = await fetchOSMData(panned);
        expect(partial.unavailable).toBe(true);
        expect(partial.elements.map(e => e.id)).toEqual([301]);

        resetCircuitBreakers();
        (global.fetch as jest.Mock).mockResolvedValue({ ok: true, status: 200, json: async () => ({ elements: [way(302, 47.762)] }) });
        const recovered = await fetchOSMData(panned);
        expect(recovered.unavailable).toBeUndefined();
        expect(recovered.elements.map(e => e.id)).toEqual(expect.arrayContaining([301, 302]));
    });
});

describe('streets that must not go missing', () => {
    beforeEach(() => { global.fetch = jest.fn(); resetCircuitBreakers(); clearOSMCache(); });
    afterEach(() => jest.restoreAllMocks());

    it('finds a long straight road in a small area it only passes through', async () => {
        const straight = { type: 'way', id: 701, nodes: [1, 2], geometry: [{ lat: 46.0525, lon: -118.0499 }, { lat: 46.0525, lon: -118.0001 }], tags: { highway: 'tertiary' } };
        const other = { type: 'way', id: 702, nodes: [3, 4], geometry: [{ lat: 46.0512, lon: -118.0262 }, { lat: 46.0514, lon: -118.0268 }], tags: { highway: 'residential' } };
        (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [straight, other] }) });
        await fetchOSMData({ south: 46.051, west: -118.049, north: 46.054, east: -118.001 });
        const middle = await fetchOSMData({ south: 46.051, west: -118.029, north: 46.054, east: -118.026 });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(middle.elements.map(e => e.id).sort()).toEqual([701, 702]);
    });

    it('asks again after an answer that covered only part of the area', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const xml = '<osm><node id="1" lat="45.001" lon="-118.001"/><node id="2" lat="45.002" lon="-118.001"/><way id="801"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/></way></osm>';
        let osmApiCalls = 0;
        (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
            if (!String(url).includes('api.openstreetmap.org')) return { ok: false, status: 504, text: async () => '' };
            osmApiCalls++;
            // Whole area refused, first quarter answered, then rate limited.
            if (osmApiCalls === 2) return { ok: true, status: 200, text: async () => xml };
            return { ok: false, status: osmApiCalls === 1 ? 400 : 509, text: async () => '' };
        });
        const bbox = { south: 45.001, west: -118.004, north: 45.004, east: -118.001 };
        const first = await fetchOSMData(bbox);
        expect(first.partial).toBe(true);
        const before = (global.fetch as jest.Mock).mock.calls.length;
        await fetchOSMData(bbox);
        expect((global.fetch as jest.Mock).mock.calls.length).toBeGreaterThan(before);
    });
});
