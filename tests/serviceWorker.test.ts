import fs from 'fs';
import path from 'path';
import vm from 'vm';

const source = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
const ORIGIN = 'https://app.test';
type Handler = (event: unknown) => void;

const urlOf = (r: string | { url: string }) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;

class FakeCache {
    entries = new Map<string, Response>();
    constructor(private fetchFn: (r: string) => Promise<Response>) {}
    async match(r: string | { url: string }) { return this.entries.get(urlOf(r))?.clone(); }
    async put(r: string | { url: string }, res: Response) { this.entries.set(urlOf(r), res); }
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
    const fetchFn = (r: string | { url: string }) => network(new URL(urlOf(r)).pathname);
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
        vm.runInNewContext(source, { self, caches, fetch: fetchFn, URL, Set, Promise });
        const run = async (type: string, extra: object = {}) => {
            const waits: Promise<unknown>[] = [];
            let answer: Promise<Response> | undefined;
            handlers[type]({ ...extra, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => { answer = p; } });
            const res = answer && await answer;
            await Promise.all(waits);
            return res;
        };
        await run('install');
        await run('activate');
        return (url: string, init: { mode?: string; method?: string } = {}) =>
            run('fetch', { request: { url: new URL(url, ORIGIN).href, method: 'GET', mode: 'no-cors', ...init } });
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
