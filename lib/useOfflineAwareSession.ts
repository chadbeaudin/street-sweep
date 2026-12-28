import { useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';
import type { Session } from 'next-auth';

// With no connection, next-auth can't load the session and reports the rider as signed
// out, which would clear their rides off the map. So the last signed-in rider is kept
// here and stands in while the server can't be reached (#352). Cleared on sign-out.
export const LAST_USER_KEY = 'streetsweep_last_user';

export interface RememberedUser {
    id?: string;
    name?: string | null;
    athleteId?: string;
    stravaConnected?: boolean;
}

export function rememberUser(user: RememberedUser): void {
    const { id, name, athleteId, stravaConnected } = user;
    try { localStorage.setItem(LAST_USER_KEY, JSON.stringify({ id, name, athleteId, stravaConnected })); } catch { /* storage unavailable */ }
}

function savedUserJson(): string | null {
    try { return localStorage.getItem(LAST_USER_KEY); } catch { return null; }
}

function parseUser(json: string | null): RememberedUser | null {
    try { return json ? JSON.parse(json) as RememberedUser : null; } catch { return null; }
}

export function rememberedUser(): RememberedUser | null {
    return parseUser(savedUserJson());
}

export function forgetUser(): void {
    try { localStorage.removeItem(LAST_USER_KEY); } catch { /* storage unavailable */ }
}

// Any answer at all means the server is up, so "signed out" is real.
async function serverReachable(): Promise<boolean> {
    try {
        await fetch('/api/auth/session', { cache: 'no-store' });
        return true;
    } catch {
        return false;
    }
}

export function useOfflineAwareSession(): { data: Session | null; status: 'loading' | 'authenticated' | 'unauthenticated'; offline: boolean } {
    const { data, status } = useSession();
    // Bumped once a "signed out" turns out to be real, so the remembered rider stops standing in.
    const [, setConfirmedSignOut] = useState(0);

    useEffect(() => {
        if (status === 'authenticated' && data?.user) {
            rememberUser(data.user as RememberedUser);
            return;
        }
        if (status !== 'unauthenticated' || !rememberedUser()) return;
        let cancelled = false;
        serverReachable().then(reachable => {
            if (cancelled || !reachable) return;
            forgetUser();
            setConfirmedSignOut(n => n + 1);
        });
        return () => { cancelled = true; };
    }, [status, data]);

    // Stands in while the check above runs too, so the map never blinks empty in between.
    // Memoized on the stored text, so pages that depend on the session don't rerun every render.
    const savedJson = status === 'unauthenticated' ? savedUserJson() : null;
    const savedSession = useMemo(() => {
        const user = parseUser(savedJson);
        return user ? { user, expires: '' } as Session : null;
    }, [savedJson]);
    if (savedSession) return { data: savedSession, status: 'authenticated', offline: true };
    return { data, status, offline: false };
}
