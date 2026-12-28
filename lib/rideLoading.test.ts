import { loadRides, type FreshRides } from './rideLoading';

const rides = (name: string) => ({ roads: [[[47.6, -117.4], [47.61, -117.41]]] as [number, number][][], elevations: [1], types: [name] });
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

describe('loadRides (#352)', () => {
    it('shows fresh saved rides without asking the server', async () => {
        const show = jest.fn();
        const fetchFresh = jest.fn<Promise<FreshRides>, []>();
        expect(await loadRides({ ...rides('saved'), fresh: true }, false, fetchFresh, show)).toEqual({});
        expect(show).toHaveBeenCalledWith(expect.objectContaining({ types: ['saved'] }));
        expect(fetchFresh).not.toHaveBeenCalled();
    });

    it('shows old saved rides at once, then the fresh ones', async () => {
        const show = jest.fn();
        await loadRides({ ...rides('old'), fresh: false }, false, async () => ({ rides: rides('new') }), show);
        expect(show.mock.calls.map(([r]) => r.types[0])).toEqual(['old', 'new']);
    });

    it('keeps old saved rides, without an error, when the server cannot be reached', async () => {
        const show = jest.fn();
        expect(await loadRides({ ...rides('old'), fresh: false }, false, offline, show)).toEqual({});
        expect(await loadRides({ ...rides('old'), fresh: false }, false, async () => ({ error: 'Strava is down' }), show)).toEqual({});
        expect(show).toHaveBeenCalledTimes(2);
    });

    it('reports the failure when there is nothing saved to fall back on', async () => {
        expect(await loadRides(null, false, offline, jest.fn())).toEqual({ error: 'Failed to fetch', thrown: true });
        expect(await loadRides(null, false, async () => ({ error: 'Strava is down' }), jest.fn())).toEqual({ error: 'Strava is down' });
    });

    it('ignores saved rides on a forced resync', async () => {
        const show = jest.fn();
        await loadRides({ ...rides('old'), fresh: true }, true, async () => ({ rides: rides('new') }), show);
        expect(show.mock.calls.map(([r]) => r.types[0])).toEqual(['new']);
    });
});
