import { signOut } from 'next-auth/react';
import { clearCachedRoads, clearCachedPrecomputedRoads, clearSavedResponses } from './stravaCache';
import { forgetUser } from './useOfflineAwareSession';

export const ROUTING_OPTIONS_KEY = 'streetsweep_routing_options';
export const START_POINT_KEY = 'streetsweep_start';

// Everything this browser keeps that belongs to the signed-in account. Marked
// roads are saved on the account, so they come back at the next sign-in.
export async function clearAccountData(): Promise<void> {
    try {
        localStorage.removeItem('strava_settings');
        localStorage.removeItem('garmin_email');
        localStorage.removeItem(START_POINT_KEY);
        forgetUser();
        const saved = localStorage.getItem(ROUTING_OPTIONS_KEY);
        if (saved) localStorage.setItem(ROUTING_OPTIONS_KEY, JSON.stringify({ ...JSON.parse(saved), avoidedRoads: [], preferredRoads: [] }));
    } catch { /* storage unavailable or malformed */ }
    await Promise.all([clearCachedRoads(), clearCachedPrecomputedRoads(), clearSavedResponses()]);
}

export async function signOutAndClear(options?: { callbackUrl: string }): Promise<void> {
    await clearAccountData();
    await signOut(options);
}
