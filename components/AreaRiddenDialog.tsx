'use client';

import { useEffect } from 'react';
import { Check } from 'lucide-react';

export function AreaRiddenDialog({ onClose }: { onClose: () => void }) {
    useEffect(() => {
        const close = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            e.stopPropagation(); // on the map, Escape clears the area
            onClose();
        };
        window.addEventListener('keydown', close, true);
        return () => window.removeEventListener('keydown', close, true);
    }, [onClose]);

    return (
        <div className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
            <div role="alertdialog" aria-labelledby="area-ridden-title" aria-describedby="area-ridden-text" className="w-full max-w-sm bg-white rounded-xl shadow-2xl p-6 text-center">
                <Check className="w-10 h-10 p-2 mx-auto mb-3 rounded-full bg-green-100 text-green-600" />
                <h3 id="area-ridden-title" className="text-lg font-bold text-gray-900">Nothing left to ride here</h3>
                <p id="area-ridden-text" className="text-sm text-gray-600 mt-2">All trails and roads in this area have already been ridden. To go there anyway, add a point.</p>
                <button autoFocus onClick={onClose} className="mt-5 w-full px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-semibold">OK</button>
            </div>
        </div>
    );
}
