'use client';
import { useEffect } from 'react';

// Files this page loaded before the worker took over never passed through it. Asking for
// them again saves them for offline use; the browser already has them, so it costs no download.
function saveLoadedFiles() {
    for (const { name } of performance.getEntriesByType('resource')) {
        if (name.startsWith(`${window.location.origin}/_next/static/`)) fetch(name).catch(() => { /* non-fatal */ });
    }
}

export default function ServiceWorkerRegister() {
    useEffect(() => {
        if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
        // sw.js serves build files cache-first. Dev chunk URLs never change between
        // builds, so a registered worker would keep serving stale app code forever.
        if (process.env.NODE_ENV !== 'production') {
            navigator.serviceWorker.getRegistrations()
                .then((regs) => Promise.all(regs.map((r) => r.unregister())))
                .catch(() => { /* non-fatal */ });
            return;
        }
        navigator.serviceWorker.addEventListener('controllerchange', saveLoadedFiles);
        const stopSaving = () => navigator.serviceWorker.removeEventListener('controllerchange', saveLoadedFiles);
        const register = () => navigator.serviceWorker.register(`/sw.js?v=${process.env.NEXT_PUBLIC_APP_VERSION}`).catch(() => { /* non-fatal */ });
        // React usually starts after the load event has fired, when a listener would never run (#314).
        if (document.readyState === 'complete') {
            register();
            return stopSaving;
        }
        window.addEventListener('load', register);
        return () => { stopSaving(); window.removeEventListener('load', register); };
    }, []);
    return null;
}
