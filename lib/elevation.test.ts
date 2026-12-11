import { calculateElevationProfile, calculateElevationGainLoss, densifyElevationProfile } from './elevation';
import { fetchElevationData, clearElevationCache } from './elevationFetch';
import * as metrics from './metrics';

describe('calculateElevationGainLoss', () => {
    it('ignores noise below the threshold', () => {
        // Every step is +/-1, which is smaller than a 3-unit threshold — a flat route.
        // The trailing unconfirmed excursion can leave at most `threshold` of jitter.
        const elevations = [100, 101, 100, 101, 100, 99, 100];
        const { gain, loss } = calculateElevationGainLoss(elevations, 3);
        expect(gain).toBeLessThan(3);
        expect(loss).toBeLessThan(3);
    });

    it('does not amplify gain across many noisy points on a real climb', () => {
        // 200 points climbing from 100 to 150, each with +/-1 jitter — the naive
        // per-point-delta sum would wildly overstate this; hysteresis should stay
        // close to the true net climb.
        const elevations: number[] = [];
        for (let i = 0; i <= 200; i++) {
            const trend = 100 + (50 * i) / 200;
            elevations.push(trend + (i % 2 === 0 ? 1 : -1));
        }
        const { gain } = calculateElevationGainLoss(elevations, 10);
        expect(gain).toBeLessThan(70); // naive summation of this jitter alone exceeds 200
        expect(gain).toBeGreaterThan(30);
    });

    it('anchors a confirmed reversal at the true peak, not the confirmation point', () => {
        // 280 -> 290 (climb) -> 278 (descend past the confirmation point)
        expect(calculateElevationGainLoss([280, 285, 290, 283, 278], 3)).toEqual({ gain: 10, loss: 12 });
    });

    it('counts a real climb still in progress at the end of the route', () => {
        expect(calculateElevationGainLoss([100, 110, 120], 3)).toEqual({ gain: 20, loss: 0 });
    });

    it('returns zero for fewer than two points', () => {
        expect(calculateElevationGainLoss([], 3)).toEqual({ gain: 0, loss: 0 });
        expect(calculateElevationGainLoss([100], 3)).toEqual({ gain: 0, loss: 0 });
    });
});

describe('elevation library robustness', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        clearElevationCache();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const mockCoords: [number, number][] = [[-105.0, 40.0], [-105.1, 40.1]];

    it('handles successful batched GET elevation fetch', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ results: [{ elevation: 1500 }, { elevation: 1600 }] })
        });

        const result = await fetchElevationData(mockCoords);
        expect(result.elevations).toEqual([1500, 1600]);
        expect(result.sampledCoords).toEqual(mockCoords);
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('copernicus90'),
            expect.objectContaining({ signal: expect.anything() }),
        );
    });

    it('falls back to Open-Meteo when the self-hosted Open Topo Data instance fails, recording the failover (#117)', async () => {
        const calls = jest.spyOn(metrics, 'recordExternalCall');
        const breakers = jest.spyOn(metrics, 'recordExternalBreaker');
        // First call (self-hosted copernicus90) fails
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: false,
            status: 500,
            text: async () => 'Open Topo Data Down'
        });
        // Second call (Open-Meteo) succeeds
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ elevation: [1510, 1610] })
        });

        const result = await fetchElevationData(mockCoords);
        expect(result.elevations).toEqual([1510, 1610]);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain('copernicus90');
        expect((global.fetch as jest.Mock).mock.calls[1][0]).toContain('api.open-meteo.com');
        expect(calls.mock.calls).toEqual([['open_topo', 'error'], ['open_meteo', 'ok']]);
        expect(breakers).toHaveBeenCalledWith('open_topo');
    });

    it('throws error when all providers fail', async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: false,
            status: 500,
            text: async () => 'Total Failure'
        });

        await expect(fetchElevationData(mockCoords)).rejects.toThrow('All elevation providers failed');
    });

    it('samples up to 2000 points for a long route (hover granularity), not capped at 1000', async () => {
        // 20 batches with a 500ms inter-batch delay (~9.5s) exceeds jest's 5s default.
        // ~50mi route (1 deg latitude ≈ 69mi): plenty of raw points so the density
        // cap, not pointsPerMile or raw coordinate count, is what's under test.
        const longRoute: [number, number][] = [];
        for (let i = 0; i <= 3000; i++) {
            longRoute.push([-105.0, 40.0 + (i / 3000) * 0.725]);
        }

        const extractLocations = (url: string, init?: RequestInit) => {
            const fromQuery = new URL(url).searchParams.get('locations');
            if (fromQuery) return fromQuery.split('|');
            return String(JSON.parse(String(init?.body ?? '{}')).locations ?? '').split('|');
        };

        (global.fetch as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => ({
            ok: true,
            json: async () => {
                const locations = extractLocations(url, init);
                return { results: locations.map(() => ({ elevation: 1500 })) };
            }
        }));

        const result = await fetchElevationData(longRoute);
        expect(result.sampledCoords.length).toBeGreaterThan(1000);
        expect(result.sampledCoords.length).toBeLessThanOrEqual(2000);
    }, 15000);

    // Echoes each requested location's latitude back as its elevation, so tests can
    // check every returned value lines up with the coordinate it was asked for.
    const extractLocations = (url: string, init?: RequestInit) => {
        const fromQuery = new URL(url).searchParams.get('locations');
        if (fromQuery) return fromQuery.split('|');
        return String(JSON.parse(String(init?.body ?? '{}')).locations ?? '').split('|');
    };
    const echoLatitude = async (url: string, init?: RequestInit) => ({
        ok: true,
        json: async () => {
            const locations = extractLocations(url, init);
            return { results: locations.map(l => ({ elevation: Number(l.split(',')[0]) })) };
        }
    });

    it('only looks up points it has not already fetched when the route grows', async () => {
        (global.fetch as jest.Mock).mockImplementation(echoLatitude);
        const first: [number, number][] = [[-105.0, 40.0], [-105.0, 40.001], [-105.0, 40.002]];
        await fetchElevationData(first);
        (global.fetch as jest.Mock).mockClear();

        const grown: [number, number][] = [...first, [-105.0, 40.003], [-105.0, 40.004]];
        const result = await fetchElevationData(grown);

        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [callUrl, callInit] = (global.fetch as jest.Mock).mock.calls[0];
        const requested = extractLocations(callUrl, callInit);
        expect(requested).toEqual(['40.0030,-105.0000', '40.0040,-105.0000']);
        expect(result.elevations).toEqual([40, 40.001, 40.002, 40.003, 40.004]);
    });

    it('makes no requests at all for a route it has already fetched', async () => {
        (global.fetch as jest.Mock).mockImplementation(echoLatitude);
        await fetchElevationData(mockCoords);
        (global.fetch as jest.Mock).mockClear();

        const result = await fetchElevationData(mockCoords);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(result.elevations).toEqual([40, 40.1]);
    });

    it('runs self-hosted batches concurrently and keeps elevations in route order', async () => {
        let inFlight = 0, maxInFlight = 0;
        (global.fetch as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise(r => setTimeout(r, 10));
            inFlight--;
            return echoLatitude(url, init);
        });
        // 1000 distinct points over ~7mi -> ~700 samples -> 7 batches of 100.
        const route: [number, number][] = Array.from({ length: 1000 }, (_, i) => [-105.0, 40.0 + i * 0.0001]);
        const result = await fetchElevationData(route);

        expect(global.fetch).toHaveBeenCalledTimes(7);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(maxInFlight).toBeLessThanOrEqual(8);
        result.sampledCoords.forEach((c, i) => expect(result.elevations[i]).toBeCloseTo(Number(c[1].toFixed(6)), 6));
    });

    it('calculates profile correctly with unit conversion', () => {
        const coords: [number, number][] = [[-105.0, 40.0], [-105.001, 40.001]];
        const elevations = [1000, 1010]; // meters
        const profile = calculateElevationProfile(coords, elevations);

        expect(profile.length).toBe(2);
        expect(profile[0].elevation).toBe(3281); // 1000 * 3.28084 rounded
        expect(profile[1].elevation).toBe(3314); // 1010 * 3.28084 rounded
        expect(profile[1].distance).toBeGreaterThan(0);
    });
});

describe('densifyElevationProfile', () => {
    // A straight line of 11 points, ~11m apart (0.0001 deg lon at the equator).
    const routeCoords: [number, number][] = Array.from({ length: 11 }, (_, i) => [i * 0.0001, 0]);

    it('produces one point per route coordinate when under the cap', () => {
        const sparse = calculateElevationProfile([routeCoords[0], routeCoords[5], routeCoords[10]], [100, 200, 100]);
        const dense = densifyElevationProfile(routeCoords, sparse, 6000);
        expect(dense.length).toBe(routeCoords.length);
    });

    it('interpolates elevation linearly between sparse samples', () => {
        // Sparse samples only at the two ends: 100m -> 200m over the whole route.
        const sparse = calculateElevationProfile([routeCoords[0], routeCoords[10]], [100, 200]);
        const dense = densifyElevationProfile(routeCoords, sparse, 6000);

        expect(dense[0].elevation).toBe(sparse[0].elevation);
        expect(dense[dense.length - 1].elevation).toBe(sparse[1].elevation);
        // Midpoint should sit roughly halfway between the two sparse elevations.
        const mid = dense[Math.floor(dense.length / 2)];
        expect(mid.elevation).toBeGreaterThan(sparse[0].elevation);
        expect(mid.elevation).toBeLessThan(sparse[1].elevation);
    });

    it('uses the route real lat/lon at each dense point, not the sparse sample positions', () => {
        const sparse = calculateElevationProfile([routeCoords[0], routeCoords[10]], [100, 200]);
        const dense = densifyElevationProfile(routeCoords, sparse, 6000);
        // A middle point's coordinates should match the actual route geometry,
        // not just interpolate between the two sparse endpoints' positions.
        const midRouteCoord = routeCoords[5];
        expect(dense[5].lon).toBeCloseTo(midRouteCoord[0], 9);
        expect(dense[5].lat).toBeCloseTo(midRouteCoord[1], 9);
    });

    it('strides down to stay within maxPoints for a huge route', () => {
        const bigRoute: [number, number][] = Array.from({ length: 20000 }, (_, i) => [i * 0.0001, 0]);
        const sparse = calculateElevationProfile([bigRoute[0], bigRoute[bigRoute.length - 1]], [100, 200]);
        const dense = densifyElevationProfile(bigRoute, sparse, 6000);
        // Integer-division striding can overshoot the target somewhat; the point is
        // that it stays in the same ballpark, not thousands of points over.
        expect(dense.length).toBeLessThanOrEqual(7000);
        expect(dense.length).toBeGreaterThan(1000);
    });

    it('subdivides long vertex-free segments so hover points stay close together', () => {
        // Two vertices ~0.24 mi apart, like a long straight street.
        const straight: [number, number][] = [[0, 0], [0.0056, 0]];
        const sparse = calculateElevationProfile(straight, [100, 200]);
        const dense = densifyElevationProfile(straight, sparse, 6000);
        for (let i = 1; i < dense.length; i++) {
            expect(dense[i].distance - dense[i - 1].distance).toBeLessThanOrEqual(0.026);
        }
        expect(dense[0].elevation).toBe(sparse[0].elevation);
        expect(dense[dense.length - 1].elevation).toBe(sparse[1].elevation);
        const mid = dense[Math.floor(dense.length / 2)];
        expect(mid.elevation).toBeGreaterThan(sparse[0].elevation);
        expect(mid.elevation).toBeLessThan(sparse[1].elevation);
        expect(mid.lat).toBe(0);
        expect(mid.lon).toBeGreaterThan(0);
        expect(mid.lon).toBeLessThan(0.0056);
    });

    it('falls back to the sparse profile when there is no route geometry', () => {
        const sparse = calculateElevationProfile([routeCoords[0], routeCoords[10]], [100, 200]);
        expect(densifyElevationProfile([], sparse)).toBe(sparse);
    });
});

describe('lib/elevation.ts (#117)', () => {
    it('imports nothing server-only, since the browser bundles it', () => {
        const source = require('fs').readFileSync(require('path').join(__dirname, 'elevation.ts'), 'utf8') as string;
        const imports = [...source.matchAll(/from '([^']+)'/g)].map(m => m[1]);
        expect(imports).toEqual(['./geometry']);
    });
});
