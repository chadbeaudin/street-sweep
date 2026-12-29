import type { CachedActivities } from './stravaCache';

export type Rides = Omit<CachedActivities, 'fresh'>;
export type FreshRides = { rides: Rides } | { error: string; trace?: string };

// Saved rides show at once. Old ones are refreshed, and kept if the refresh fails,
// so a rider without a connection still sees what they've ridden (#352).
export async function loadRides(
    cached: CachedActivities | null,
    skipCache: boolean,
    fetchFresh: () => Promise<FreshRides>,
    show: (rides: Rides) => void,
): Promise<{ error?: string; trace?: string; thrown?: boolean }> {
    const saved = skipCache ? null : cached;
    if (saved) {
        show(saved);
        if (saved.fresh) return {};
    }
    try {
        const result = await fetchFresh();
        if ('rides' in result) {
            show(result.rides);
            return {};
        }
        return saved ? {} : result;
    } catch (err) {
        return saved ? {} : { error: err instanceof Error ? err.message : String(err), thrown: true };
    }
}
