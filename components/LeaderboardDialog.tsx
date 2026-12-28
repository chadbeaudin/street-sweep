'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowDown, Loader2, Trophy, X } from 'lucide-react';
import { SwitchRow } from './SwitchRow';
import { useUnits } from './UnitsContext';
import type { UnitSystem } from '@/lib/units';
import { reportClientError } from '@/lib/clientErrors';
import type { LeaderboardRow } from '@/lib/leaderboard';

type Metric = 'eddington' | 'eddingtonMinutes' | 'eddingtonElevation' | 'routes';

const EDDINGTON_METRICS: Metric[] = ['eddington', 'eddingtonMinutes', 'eddingtonElevation'];
const METRICS: Metric[] = [...EDDINGTON_METRICS, 'routes'];

// Eddington columns sit under one "Eddington" heading so the table fits a phone.
function metricLabel(metric: Metric, units: UnitSystem): string {
    if (metric === 'eddington') return units === 'metric' ? 'km' : 'mi';
    if (metric === 'eddingtonMinutes') return 'min';
    if (metric === 'eddingtonElevation') return units === 'metric' ? '×100\u00a0m' : '×100\u00a0ft';
    return 'Routes exported';
}

function metricValue(row: LeaderboardRow, metric: Metric, units: UnitSystem): number | null {
    if (metric === 'eddington') return units === 'metric' ? row.eddingtonKm : row.eddingtonMiles;
    if (metric === 'eddingtonMinutes') return row.eddingtonMinutes;
    if (metric === 'eddingtonElevation') return units === 'metric' ? row.eddingtonMeters100 : row.eddingtonFeet100;
    return row.routesExported;
}

// Ties share a rank; riders without a value go last, unranked.
export function rankRows(rows: LeaderboardRow[], metric: Metric, units: UnitSystem): { row: LeaderboardRow; rank: number | null }[] {
    const value = (row: LeaderboardRow) => metricValue(row, metric, units);
    const sorted = [...rows].sort((a, b) => (value(b) ?? -1) - (value(a) ?? -1) || a.name.localeCompare(b.name));
    return sorted.map(row => ({
        row,
        rank: value(row) === null ? null : sorted.findIndex(other => value(other) === value(row)) + 1,
    }));
}

export function LeaderboardDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
    const { units } = useUnits();
    const [rows, setRows] = useState<LeaderboardRow[] | null>(null);
    const [metric, setMetric] = useState<Metric>('eddington');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setError(null);
        try {
            const res = await fetch('/api/leaderboard');
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);
            setRows(data.rows);
        } catch {
            reportClientError('leaderboard');
            setError("Couldn't load the leaderboard. Try again in a moment.");
        }
    }, []);

    useEffect(() => {
        if (isOpen) load();
    }, [isOpen, load]);

    if (!isOpen) return null;

    const setVisible = async (showOnLeaderboard: boolean) => {
        setSaving(true);
        const res = await fetch('/api/account', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ showOnLeaderboard }),
        }).catch(() => null);
        if (res?.ok) await load();
        else setError("Couldn't save that setting. Try again in a moment.");
        setSaving(false);
    };

    const sortHeading = (m: Metric, rowSpan?: number) => (
        <th key={m} scope="col" rowSpan={rowSpan} aria-sort={m === metric ? 'descending' : undefined} className="py-2 pl-2 text-right align-bottom font-medium border-b border-gray-200">
            <button
                onClick={() => setMetric(m)}
                className={`inline-flex items-center gap-1 text-right transition-colors ${m === metric ? 'text-indigo-600 font-semibold' : 'hover:text-gray-700'}`}
            >
                {metricLabel(m, units)}
                {m === metric && <ArrowDown className="w-3 h-3 shrink-0" />}
            </button>
        </th>
    );

    return (
        <div
            className="fixed inset-0 z-[2000] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div role="dialog" aria-label="Leaderboard" className="bg-white rounded-xl shadow-2xl w-full max-w-xl max-h-[85vh] overflow-y-auto">
                <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-gray-200 sticky top-0 bg-white z-10">
                    <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                        <Trophy className="w-5 h-5 text-indigo-600" /> Leaderboard
                    </h2>
                    <button onClick={onClose} aria-label="Close leaderboard" className="text-gray-400 hover:text-gray-600 transition-colors">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <div className="p-4 sm:p-6 space-y-4">
                    {error && <div className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">{error}</div>}

                    {!rows && !error && (
                        <div className="flex justify-center py-12">
                            <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
                        </div>
                    )}

                    {rows?.length === 0 && <p className="py-8 text-center text-sm text-gray-500">No riders yet. Turn on the switch below to be the first.</p>}

                    {rows && rows.length > 0 && (
                        <table className="w-full text-sm">
                            <thead>
                                <tr className="text-xs text-gray-500">
                                    <th scope="col" rowSpan={2} className="py-2 pr-2 text-left align-bottom font-medium border-b border-gray-200">#</th>
                                    <th scope="col" rowSpan={2} className="py-2 pr-2 text-left align-bottom font-medium border-b border-gray-200">Rider</th>
                                    <th scope="colgroup" colSpan={EDDINGTON_METRICS.length} className="pt-2 pl-2 text-center font-medium">
                                        <span className="block border-b border-gray-200 pb-1">Eddington</span>
                                    </th>
                                    {sortHeading('routes', 2)}
                                </tr>
                                <tr className="border-b border-gray-200 text-xs text-gray-500">
                                    {EDDINGTON_METRICS.map(m => sortHeading(m))}
                                </tr>
                            </thead>
                            <tbody>
                                {rankRows(rows, metric, units).map(({ row, rank }, i) => (
                                    <tr key={i} className={`border-b border-gray-100 ${row.isYou ? 'bg-indigo-50 font-semibold' : ''}`}>
                                        <td className="py-2.5 pr-2 pl-1 text-gray-500 tabular-nums">{rank ?? '–'}</td>
                                        <td className="py-2.5 pr-2 text-gray-900 break-words">{row.name}{row.isYou && ' (you)'}</td>
                                        {METRICS.map(m => (
                                            <td key={m} className="py-2.5 pl-2 pr-1 text-right text-gray-900 tabular-nums">
                                                {metricValue(row, m, units)?.toLocaleString() ?? '–'}
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}

                    <p className="text-xs text-gray-500">
                        An Eddington number of 50 means 50 days of cycling at least 50 {units === 'metric' ? 'km' : 'miles'} each. The minutes column counts days with at least 50 minutes of moving time, and the elevation column days with at least 5,000 {units === 'metric' ? 'm' : 'ft'} of climbing.
                    </p>

                    {rows && (
                        <fieldset disabled={saving} className="border-t border-gray-200 pt-3 disabled:opacity-60">
                            <SwitchRow label="Show me on the leaderboard" checked={rows.some(r => r.isYou)} onChange={setVisible} />
                            <p className="px-3 text-xs text-gray-500">
                                Everyone signed in to StreetSweep will see your first name, last initial and these numbers. You can turn this off at any time.
                            </p>
                        </fieldset>
                    )}
                </div>
            </div>
        </div>
    );
}
