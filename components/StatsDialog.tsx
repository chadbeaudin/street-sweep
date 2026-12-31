'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, X, Loader2, RefreshCw } from 'lucide-react';
import { StatsYearDetail } from './StatsYearDetail';
import { StatsInsightsPanel, type InsightsFtpReading, type InsightsStatsData } from './StatsInsightsPanel';
import { BiometricsDialog } from './BiometricsDialog';
import type { ClientBiometrics } from '@/lib/garminBiometrics';
import { STATS_REFRESH_COOLDOWN_MS } from '@/lib/stats';
import { reportClientError } from '@/lib/clientErrors';
import { loadWithOfflineCopy } from '@/lib/offlineCopy';
import { SavedCopyNote, SavedCopyNoteShown } from './SavedCopyNote';

interface StatsResponse extends InsightsStatsData {
    refreshedAt?: string | null;
    stale?: boolean;
    computing?: boolean;
}

interface StatsDialogProps {
    isOpen: boolean;
    onClose: () => void;
    riddenRoads: [number, number][][] | null;
    activityElevations: number[];
    activityTypes: string[];
    stravaCredentials: any;
    activityMode: 'cycling' | 'running';
}

function formatAge(refreshedAt?: string): string | null {
    if (!refreshedAt) return null;
    const ms = Date.now() - new Date(refreshedAt).getTime();
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
}

export function StatsDialog({ isOpen, onClose, riddenRoads, stravaCredentials, activityMode }: StatsDialogProps) {
    const activityNounPlural = activityMode === 'running' ? 'runs' : 'rides';
    const title = activityMode === 'running' ? 'Runner Insights' : 'Rider Insights';
    const [stats, setStats] = useState<StatsResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [savedAt, setSavedAt] = useState<number | undefined>();
    const [selectedYear, setSelectedYear] = useState<number | null>(null);
    const [selectedMonth, setSelectedMonth] = useState<number | null>(null);
    const [refreshRequest, setRefreshRequest] = useState(0);
    const panelRef = useRef<HTMLDivElement>(null);
    const scrollStack = useRef<number[]>([]);
    const nextScrollTop = useRef(0);

    useEffect(() => {
        if (isOpen) return;
        setSelectedYear(null);
        setSelectedMonth(null);
        setRefreshRequest(0);
        scrollStack.current = [];
    }, [isOpen]);

    // Drilling in starts at the top; Back returns to the chart the rider clicked.
    useEffect(() => {
        if (panelRef.current) panelRef.current.scrollTop = nextScrollTop.current;
        nextScrollTop.current = 0;
    }, [selectedYear, selectedMonth]);

    const drillInto = (select: () => void) => {
        scrollStack.current.push(panelRef.current?.scrollTop ?? 0);
        select();
    };
    const goBack = () => {
        nextScrollTop.current = scrollStack.current.pop() ?? 0;
        if (selectedMonth !== null) setSelectedMonth(null); else setSelectedYear(null);
    };
    const selectedMonthName = selectedYear !== null && selectedMonth !== null
        ? new Date(Date.UTC(selectedYear, selectedMonth - 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })
        : null;

    // null means the rides are still loading, which shouldn't hold up (or restart) the fetch.
    const hasNoRides = riddenRoads?.length === 0;
    useEffect(() => {
        if (!isOpen) return;
        if (hasNoRides) {
            setStats({ totalActivities: 0, totalUniqueMiles: 0, totalElevationFeet: 0, cities: [] });
            return;
        }

        let cancelled = false;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;

        const fetchOnce = async (isInitial: boolean, refresh = false) => {
            if (isInitial) setLoading(true);
            try {
                // Only credentials are sent — the server fetches the ride set
                // itself, so we never ship the full decoded polylines (which a
                // proxy would reject as too large).
                const loaded = await loadWithOfflineCopy(`stats:${activityMode}`, async () => {
                    const res = await fetch('/api/stats', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ stravaCredentials, activityMode, ...(refresh && { refresh: true }), ...(isInitial && { opened: true }) })
                    });
                    return res.json();
                }, data => !data.error && !data.computing);
                const data = loaded.savedAt ? { ...loaded.data, refreshing: false } : loaded.data;
                if (cancelled) return;
                setSavedAt(loaded.savedAt);
                if (data.error) {
                    reportClientError('stats');
                    setError(data.error);
                } else {
                    setStats(data);
                    // Poll while a background compute is in progress so the UI
                    // shows fresh numbers as soon as they land.
                    if ((data.computing || data.refreshing) && !cancelled) {
                        pollTimer = setTimeout(() => fetchOnce(false), 5000);
                    }
                }
            } catch (err: unknown) {
                if (cancelled) return;
                reportClientError('stats');
                setError(err instanceof Error ? err.message : String(err));
            } finally {
                if (isInitial && !cancelled) setLoading(false);
            }
        };

        setError(null);
        fetchOnce(refreshRequest === 0, refreshRequest > 0);

        return () => {
            cancelled = true;
            if (pollTimer) clearTimeout(pollTimer);
        };
    }, [isOpen, hasNoRides, stravaCredentials, activityMode, refreshRequest]);

    const refreshFromStrava = () => {
        setStats(s => s && { ...s, refreshing: true });
        setRefreshRequest(n => n + 1);
    };

    const [ftpReadings, setFtpReadings] = useState<InsightsFtpReading[] | null>(null);
    const [biometrics, setBiometrics] = useState<ClientBiometrics | null>(null);
    const [canEditBiometrics, setCanEditBiometrics] = useState(false);
    const [showBiometrics, setShowBiometrics] = useState(false);

    useEffect(() => {
        if (!isOpen) {
            setShowBiometrics(false);
            return;
        }
        let cancelled = false;
        fetch('/api/biometrics')
            .then(async res => {
                if (cancelled) return;
                if (res.ok) {
                    const data = await res.json() as ClientBiometrics;
                    if (!cancelled) {
                        setBiometrics(data);
                        setCanEditBiometrics(true);
                    }
                } else {
                    setCanEditBiometrics(false);
                }
            })
            .catch(() => { /* non-critical */ });
        return () => { cancelled = true; };
    }, [isOpen]);

    useEffect(() => {
        // FTP (Functional Threshold Power) is a cycling-specific metric; there's
        // no running equivalent, so skip fetching it entirely in running mode.
        // Session-linked users have no refreshToken client-side (it never leaves
        // the server -- see lib/serverStravaCredentials.ts); sessionLinked is
        // their equivalent "connected" signal, same as elsewhere in the app.
        const hasStravaCreds = !!(stravaCredentials?.refreshToken || stravaCredentials?.sessionLinked);
        if (!isOpen || !hasStravaCreds || activityMode !== 'cycling') return;
        let cancelled = false;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;

        const fetchOnce = async () => {
            try {
                const { data, savedAt: ftpSavedAt } = await loadWithOfflineCopy('ftp', async () => {
                    const res = await fetch('/api/ftp', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ stravaCredentials })
                    });
                    return res.json();
                }, data => !data.error && !data.computing);
                if (cancelled || data.error) return;
                setFtpReadings(data.readings ?? []);
                if ((data.computing || data.refreshing) && !ftpSavedAt && !cancelled) {
                    pollTimer = setTimeout(fetchOnce, 5000);
                }
            } catch { /* non-critical, leave previous readings in place */ }
        };
        fetchOnce();

        return () => {
            cancelled = true;
            if (pollTimer) clearTimeout(pollTimer);
        };
    }, [isOpen, stravaCredentials, activityMode]);

    if (!isOpen) return null;

    return (
        // onMouseDown, not onClick, so dragging a text selection out of the panel doesn't close it.
        <div
            className="fixed inset-0 z-[2000] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div ref={panelRef} className={`bg-white rounded-xl shadow-2xl w-full max-h-[85vh] overflow-y-auto transition-all ${selectedYear === null ? 'max-w-3xl' : 'max-w-xl'}`}>
                <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-gray-200 sticky top-0 bg-white z-10">
                    {selectedYear !== null ? (
                        <div className="flex items-center gap-2">
                            <button onClick={goBack} aria-label={selectedMonthName ? `Back to ${selectedYear}` : `Back to ${title}`} className="text-gray-400 hover:text-gray-600 transition-colors">
                                <ArrowLeft className="w-5 h-5" />
                            </button>
                            <div>
                                <h2 className="text-lg font-semibold text-gray-900">{selectedMonthName ?? selectedYear}</h2>
                                <div className="text-xs text-gray-500 mt-0.5">Outdoor {activityNounPlural}</div>
                            </div>
                        </div>
                    ) : (
                        <div className="min-w-0">
                            <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
                            {stats?.refreshedAt && (
                                <div className="flex items-center gap-1.5 text-xs text-gray-500 mt-0.5">
                                    <span>Updated {formatAge(stats.refreshedAt)}</span>
                                    {(() => {
                                        const coolingDown = Date.now() - new Date(stats.refreshedAt).getTime() < STATS_REFRESH_COOLDOWN_MS;
                                        return (
                                            <button
                                                onClick={refreshFromStrava}
                                                disabled={stats.refreshing || coolingDown}
                                                aria-label="Refresh from Strava"
                                                title={stats.refreshing ? 'Refreshing from Strava' : coolingDown ? 'Updated in the last 15 minutes' : 'Refresh from Strava'}
                                                className={`inline-flex items-center gap-1 transition-colors disabled:cursor-default ${stats.refreshing ? 'text-indigo-600' : coolingDown ? 'text-gray-300' : 'text-gray-600 hover:text-indigo-600'}`}
                                            >
                                                <RefreshCw className={`w-3 h-3 ${stats.refreshing ? 'animate-spin' : ''}`} />
                                                {stats.refreshing && 'refreshing'}
                                            </button>
                                        );
                                    })()}
                                </div>
                            )}
                        </div>
                    )}
                    <button onClick={onClose} aria-label="Close stats" className="text-gray-400 hover:text-gray-600 transition-colors flex-shrink-0">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <div className="p-6 space-y-6">
                    {selectedYear !== null && (
                        <StatsYearDetail
                            year={selectedYear}
                            month={selectedMonth}
                            onSelectMonth={month => drillInto(() => setSelectedMonth(month))}
                            stravaCredentials={stravaCredentials}
                            activityMode={activityMode}
                            activityNounPlural={activityNounPlural}
                        />
                    )}

                    {selectedYear === null && loading && (
                        <div className="flex flex-col items-center gap-3 py-12 text-gray-500">
                            <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
                            <p className="text-sm">Crunching your {activityNounPlural}…</p>
                        </div>
                    )}

                    {selectedYear === null && <SavedCopyNote savedAt={savedAt} />}

                    {selectedYear === null && error && (
                        <div className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">
                            {error}
                        </div>
                    )}

                    {selectedYear === null && !loading && !error && stats && stats.computing && (
                        <div className="flex flex-col items-center gap-3 py-12 text-gray-500">
                            <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
                            <p className="text-sm font-medium">Computing your first stats…</p>
                            <p className="text-xs text-gray-400 text-center max-w-xs">
                                Big histories can take a few minutes. You can close this dialog — the
                                results will be cached and ready instantly next time you open it.
                            </p>
                        </div>
                    )}

                    {selectedYear === null && !loading && !error && stats && !stats.computing && stats.totalActivities !== undefined && (
                        <SavedCopyNoteShown.Provider value={!!savedAt}>
                            <StatsInsightsPanel
                                stats={stats}
                                ftpReadings={ftpReadings}
                                biometrics={biometrics}
                                canEditBiometrics={canEditBiometrics}
                                onOpenBiometrics={() => setShowBiometrics(true)}
                                activityMode={activityMode}
                                onSelectYear={year => drillInto(() => setSelectedYear(year))}
                            />
                        </SavedCopyNoteShown.Provider>
                    )}
                </div>
            </div>
            <BiometricsDialog
                isOpen={showBiometrics}
                onClose={() => setShowBiometrics(false)}
                biometrics={biometrics}
                onUpdated={setBiometrics}
            />
        </div>
    );
}
