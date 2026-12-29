import { getSavedResponse, saveResponse } from './stravaCache';

export interface Loaded<T> {
    data: T;
    // Set when the server couldn't be reached and this is the copy saved then.
    savedAt?: number;
}

// Only what was already loaded is shown offline; nothing is worked out on the device (#352).
export async function loadWithOfflineCopy<T>(key: string, load: () => Promise<T>, worthSaving: (data: T) => boolean): Promise<Loaded<T>> {
    let data: T;
    try {
        data = await load();
    } catch (err) {
        const saved = await getSavedResponse<T>(key);
        if (saved) return saved;
        throw err;
    }
    if (worthSaving(data)) await saveResponse(key, data);
    return { data };
}
