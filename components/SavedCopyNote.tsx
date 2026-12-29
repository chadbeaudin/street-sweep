import { createContext, useContext } from 'react';

// Set where a note is already on screen, so the panels inside don't repeat it.
export const SavedCopyNoteShown = createContext(false);

export function SavedCopyNote({ savedAt }: { savedAt?: number }) {
    const alreadyShown = useContext(SavedCopyNoteShown);
    if (!savedAt || alreadyShown) return null;
    const when = new Date(savedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return (
        <p role="status" className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Offline. Showing what was saved {when}.
        </p>
    );
}
