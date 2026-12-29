export function SavedCopyNote({ savedAt }: { savedAt?: number }) {
    if (!savedAt) return null;
    const when = new Date(savedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return (
        <p role="status" className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Offline. Showing what was saved {when}.
        </p>
    );
}
