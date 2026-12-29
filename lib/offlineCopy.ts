import { getSavedResponse, saveResponse } from './stravaCache';
import { rememberedUser } from './useOfflineAwareSession';

export interface Loaded<T> {
    data: T;
    // Set when the server couldn't be reached and this is the copy saved then.
    savedAt?: number;
}

// Only what was already loaded is shown offline; nothing is worked out on the device (#352).
export async function loadWithOfflineCopy<T>(key: string, load: () => Promise<T>, worthSaving: (data: T) => boolean): Promise<Loaded<T>> {
    // A session can end without a sign-out to clear these, so each copy says whose it is.
    const ownKey = `${rememberedUser()?.athleteId ?? ''}:${key}`;
    let data: T;
    try {
        data = await load();
    } catch (err) {
        const saved = await getSavedResponse<T>(ownKey);
        if (saved) return saved;
        throw err;
    }
    if (worthSaving(data)) await saveResponse(ownKey, data);
    return { data };
}
