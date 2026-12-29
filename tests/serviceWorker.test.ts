import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { MAP_STYLES } from '../lib/mapStyles';

const source = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
const ORIGIN = 'https://app.test';
type Handler = (event: unknown) => void;

const urlOf = (r: string | { url: string }) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;

class FakeCache {
    entries = new Map<string, Response>();
    constructor(private fetchFn: (r: string) => Promise<Response>) {}
    async match(r: string | { url: string }) { return this.entries.get(urlOf(r))?.clone(); }
    async put(r: string | { url: string }, res: Response) { this.entries.delete(urlOf(r)); this.entries.set(urlOf(r), res); }
    async keys() { return [...this.entries.keys()].map(url => ({ url })); }
    async delete(r: string | { url: string }) { return this.entries.delete(urlOf(r)); }
    async add(r: string) {
        const res = await this.fetchFn(r);
        if (!res.ok) throw new TypeError('bad response');
        await this.put(r, res);
    }
}

// A browser with one origin: its caches outlive each worker, as they do across releases.
function browser() {
    const stores = new Map<string, FakeCache>();
    const network = jest.fn<Promise<Response>, [string]>();
    // Same-origin requests reach the fake network by path, others by full URL.
    const fetchFn = (r: string | { url: string }) => {
        const url = new URL(urlOf(r));
        return network(url.origin === ORIGIN ? url.pathname : url.href);
    };
    const caches = {
        open: async (name: string) => {
            if (!stores.has(name)) stores.set(name, new FakeCache(fetchFn));
            return stores.get(name)!;
        },
        keys: async () => [...stores.keys()],
        delete: async (name: string) => stores.delete(name),
        match: async (r: string | { url: string }) => {
            for (const store of stores.values()) if (await store.match(r)) return store.match(r);
        },
    };
    async function start(version: string) {
        const handlers: Record<string, Handler> = {};
        const self = {
            location: new URL(`${ORIGIN}/sw.js?v=${version}`),
            addEventListener: (type: string, fn: Handler) => { handlers[type] = fn; },
            skipWaiting: async () => {},
            clients: { claim: async () => {} },
        };
        // Looked up on each call, so a test's fake timers apply even to a worker started before them.
        const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) };
        vm.runInNewContext(source, { self, caches, fetch: fetchFn, URL, Set, Promise, ...timers });
        // Returns the answer as soon as there is one; background work is in `settled`.
        const dispatch = (type: string, extra: object = {}) => {
            const waits: Promise<unknown>[] = [];
            let answer: Promise<Response> | undefined;
            handlers[type]({ ...extra, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => { answer = p; } });
            return { answer, settled: () => Promise.all(waits) };
        };
        const run = async (type: string, extra: object = {}) => {
            const { answer, settled } = dispatch(type, extra);
            const res = answer && await answer;
            await settled();
            return res;
        };
        await run('install');
        await run('activate');
        const request = (url: string, init: { mode?: string; method?: string }) => ({ request: { url: new URL(url, ORIGIN).href, method: 'GET', mode: 'no-cors', ...init } });
        const get = (url: string, init: { mode?: string; method?: string } = {}) => run('fetch', request(url, init));
        get.dispatch = (url: string, init: { mode?: string; method?: string } = {}) => dispatch('fetch', request(url, init));
        return get;
    }
    return { stores, network, start };
}

const site = (build: string) => async (p: string) => {
    if (p === '/') return new Response(`<script src="/_next/static/chunks/main-${build}.js"></script><script>self.x=["\\"/_next/static/css/${build}.css\\""]</script>`);
    return p.includes('_next/static') && !p.includes(build) ? new Response('gone', { status: 404 }) : new Response(`${p} ${build}`);
};
const offline = async () => { throw new TypeError('offline'); };

describe('service worker (#314)', () => {
    it('serves a build file from its cache after the first good response', async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        const get = await b.start('1');
        await get('/_next/static/chunks/map-one.js');
        b.network.mockImplementation(offline);
        expect(await (await get('/_next/static/chunks/map-one.js'))!.text()).toBe('/_next/static/chunks/map-one.js one');
    });

    it('does not keep an error response', async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        const get = await b.start('1');
        b.network.mockResolvedValueOnce(new Response('busy', { status: 503 }));
        expect((await get('/_next/static/chunks/map-one.js'))!.status).toBe(503);
        expect((await get('/_next/static/chunks/map-one.js'))!.status).toBe(200);
    });

    it('drops every older cache, including the old fixed-name one, but nothing it does not own', async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        b.stores.set('streetsweep-shell-v1', new FakeCache(async () => new Response('')));
        b.stores.set('something-else', new FakeCache(async () => new Response('')));
        await b.start('1');
        expect([...b.stores.keys()].sort()).toEqual(['something-else', 'streetsweep-shell-1']);
        b.network.mockImplementation(site('two'));
        await b.start('2');
        expect([...b.stores.keys()].sort()).toEqual(['something-else', 'streetsweep-shell-2']);
    });

    it("opens the newest release offline with that release's own files", async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        await b.start('1');
        b.network.mockImplementation(site('two'));
        const get = await b.start('2');
        b.network.mockImplementation(offline);
        expect(await (await get('/', { mode: 'navigate' }))!.text()).toContain('main-two.js');
        expect((await get('/_next/static/chunks/main-two.js'))!.status).toBe(200);
        expect((await get('/_next/static/css/two.css'))!.status).toBe(200);
        expect((await get('/icon.svg'))!.status).toBe(200);
    });

    it('does not save an error page as the offline home page', async () => {
        const b = browser();
        b.network.mockImplementation(async () => new Response('bad gateway', { status: 502 }));
        const get = await b.start('1');
        b.network.mockImplementation(offline);
        await expect(get('/', { mode: 'navigate' })).rejects.toThrow('offline');
    });

    it('leaves API calls, uploads, page data and other sites to the network', async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        const get = await b.start('1');
        expect(await get('/api/health')).toBeUndefined();
        expect(await get('/_next/static/x.js', { method: 'POST' })).toBeUndefined();
        expect(await get('/privacy?_rsc=abc')).toBeUndefined();
        expect(await get('https://tiles.test/1/2/3.png')).toBeUndefined();
    });
});

const TILE = 'https://a.tile.openstreetmap.org/15/5263/11658.png';
const png = (body: string) => new Response(body, { headers: { 'Content-Type': 'image/png' } });
const never = () => new Promise<Response>(() => {});

describe('offline map and slow connections (#351)', () => {
    afterEach(() => jest.useRealTimers());

    it('saves viewed map tiles and serves them offline', async () => {
        const b = browser();
        b.network.mockImplementation(async p => (p === TILE ? png('tile') : site('one')(p)));
        const get = await b.start('1');
        expect(await (await get(TILE, { mode: 'cors' }))!.text()).toBe('tile');
        b.network.mockImplementation(offline);
        expect(await (await get(TILE, { mode: 'cors' }))!.text()).toBe('tile');
    });

    it('keeps saved tiles across releases, but not error tiles', async () => {
        const b = browser();
        const bad = 'https://b.tile.openstreetmap.org/15/1/1.png';
        b.network.mockImplementation(async p => (p === TILE ? png('tile') : p === bad ? new Response('slow down', { status: 429 }) : site('one')(p)));
        const get = await b.start('1');
        await get(TILE, { mode: 'cors' });
        await get(bad, { mode: 'cors' });
        b.network.mockImplementation(site('two'));
        await b.start('2');
        expect(b.stores.get('streetsweep-tiles-v1')!.entries.has(TILE)).toBe(true);
        expect(b.stores.get('streetsweep-tiles-v1')!.entries.has(bad)).toBe(false);
    });

    it('uses a saved tile when the network is slow, and still saves the fresh one', async () => {
        const b = browser();
        b.network.mockImplementation(async p => (p === TILE ? png('old') : site('one')(p)));
        const get = await b.start('1');
        await get(TILE, { mode: 'cors' });
        jest.useFakeTimers();
        let arrive!: (r: Response) => void;
        b.network.mockImplementation(() => new Promise(resolve => { arrive = resolve; }));
        const { answer, settled } = get.dispatch(TILE, { mode: 'cors' });
        await jest.advanceTimersByTimeAsync(4000);
        expect(await (await answer!).text()).toBe('old');
        arrive(png('new'));
        await settled();
        expect(await b.stores.get('streetsweep-tiles-v1')!.entries.get(TILE)!.clone().text()).toBe('new');
    });

    it('keeps at most 3,000 tiles, dropping the oldest', async () => {
        const b = browser();
        b.network.mockImplementation(async p => (p.includes('tile.openstreetmap') ? png(p) : site('one')(p)));
        const get = await b.start('1');
        for (let i = 0; i < 3050; i++) await get(`https://a.tile.openstreetmap.org/15/${i}/1.png`, { mode: 'cors' });
        const saved = [...b.stores.get('streetsweep-tiles-v1')!.entries.keys()];
        expect(saved).toHaveLength(3000);
        expect(saved[0]).toBe('https://a.tile.openstreetmap.org/15/50/1.png');
    });

    it('opens the saved home page after 3 seconds on a slow connection', async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        const get = await b.start('1');
        jest.useFakeTimers();
        b.network.mockImplementation(never);
        const { answer } = get.dispatch('/', { mode: 'navigate' });
        let done = false;
        answer!.then(() => { done = true; });
        await jest.advanceTimersByTimeAsync(2900);
        expect(done).toBe(false);
        await jest.advanceTimersByTimeAsync(100);
        expect(await (await answer!).text()).toContain('main-one.js');
    });

    it('waits for the network on other pages, so sign-in pages never turn into the home page', async () => {
        const b = browser();
        b.network.mockImplementation(site('one'));
        const get = await b.start('1');
        jest.useFakeTimers();
        let arrive!: (r: Response) => void;
        b.network.mockImplementation(() => new Promise(resolve => { arrive = resolve; }));
        const { answer } = get.dispatch('/mobile-auth?challenge=x', { mode: 'navigate' });
        let done = false;
        answer!.then(() => { done = true; });
        await jest.advanceTimersByTimeAsync(10_000);
        expect(done).toBe(false);
        arrive(new Response('sign in'));
        expect(await (await answer!).text()).toBe('sign in');
    });

    it('covers the tile server of every map style', () => {
        const hosts = JSON.parse(source.match(/const TILE_HOSTS = (\[[^\]]*\])/)![1].replace(/'/g, '"')) as string[];
        for (const style of MAP_STYLES) {
            const host = new URL(style.url.replace('{s}', 'a')).hostname;
            expect(hosts.some(h => host === h || host.endsWith(`.${h}`))).toBe(true);
        }
    });
});
