'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, X, Loader2, MapPin, RefreshCw, ChevronDown, ChevronRight, Globe, Map as MapIcon, Landmark, Building2, Activity, Mountain, Route, Zap, Sparkles, LayoutList } from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useUnits } from './UnitsContext';
import { StatsBarChart } from './StatsBarChart';
import { StatsYearDetail } from './StatsYearDetail';
import { StatsInsightsPanel } from './StatsInsightsPanel';
import { distanceFromMiles, distanceUnit, elevationFromFeet, elevationUnit } from '@/lib/units';
import { STATS_REFRESH_COOLDOWN_MS, formatHours } from '@/lib/stats';
import type { RiderInsights } from '@/lib/statsInsights';
import { reportClientError } from '@/lib/clientErrors';

const STATS_VIEW_KEY = 'stats_view_mode';
type StatsViewMode = 'classic' | 'insights';

interface CityStats {
    name: string;
    state: string | null;
    activityCount: number;
    riddenMiles: number;
    totalMiles: number;
    percent: number;
}

interface RideTypeTotals { rides: number; miles: number; elevationFeet: number; hours?: number }
interface ActivityTotals { activities: number; distanceMiles: number; elevationFeet: number; longestRideMiles: number; biggestClimbFeet: number; activeDays: number; hours?: number }

interface StatsResponse {
    totalActivities?: number;
    totalUniqueMiles?: number;
    totalElevationFeet?: number;
    totalDistanceMiles?: number;
    explorationPct?: number;
    longestRideMiles?: number;
    biggestClimbFeet?: number;
    activeDays?: number;
    totalHours?: number;
    ridesPerYear?: { year: number; rides: number; miles: number; hours?: number }[];
    virtualPerYear?: { year: number; rides: number; miles: number; hours?: number }[];
    rideTypeBreakdown?: Record<'mountain' | 'roadGravel', RideTypeTotals> & { perYear?: { year: number; mountainMiles: number; roadGravelMiles: number; mountainHours?: number; roadGravelHours?: number }[] };
    split?: { irl: ActivityTotals; virtual: ActivityTotals };
    cities?: CityStats[];
    bikingStats?: BikingGeographies;
    insights?: RiderInsights;
    refreshedAt?: string | null;
    stale?: boolean;
    refreshing?: boolean;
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

interface StateItem { name: string; country: string }
interface CountyItem { name: string; state: string; country: string }
interface CityItem { name: string; county: string | null; state: string; country: string }
interface BikingGeographies {
    countries: string[];
    states: StateItem[];
    counties: CountyItem[];
    cities: CityItem[];
}

type GeoKey = 'countries' | 'states' | 'counties' | 'cities';

// Which level a click drills into next.
const CHILD_LEVEL: Record<GeoKey, GeoKey | null> = { countries: 'states', states: 'counties', counties: 'cities', cities: null };

// A drill step: the level being shown plus the parent selections that filter it.
interface DrillStep { level: GeoKey; label: string; country?: string; state?: string; county?: string }

const GEO_TILES: { key: GeoKey; label: string; Icon: typeof Globe; accent: string; ring: string; text: string; iconColor: string }[] = [
    { key: 'countries', label: 'Countries', Icon: Globe, accent: 'bg-emerald-50 border-emerald-100 hover:bg-emerald-100/70', ring: 'ring-emerald-400 bg-emerald-100/70', text: 'text-emerald-900', iconColor: 'text-emerald-500' },
    { key: 'states', label: 'States', Icon: MapIcon, accent: 'bg-teal-50 border-teal-100 hover:bg-teal-100/70', ring: 'ring-teal-400 bg-teal-100/70', text: 'text-teal-900', iconColor: 'text-teal-500' },
    { key: 'counties', label: 'Counties', Icon: Landmark, accent: 'bg-cyan-50 border-cyan-100 hover:bg-cyan-100/70', ring: 'ring-cyan-400 bg-cyan-100/70', text: 'text-cyan-900', iconColor: 'text-cyan-500' },
    { key: 'cities', label: 'Cities', Icon: Building2, accent: 'bg-sky-50 border-sky-100 hover:bg-sky-100/70', ring: 'ring-sky-400 bg-sky-100/70', text: 'text-sky-900', iconColor: 'text-sky-500' },
];

// Items to show at a drill step, filtered by the parent selections. Each item
// carries the filters needed to drill one level deeper.
function itemsForStep(bs: BikingGeographies, step: DrillStep): { name: string; country?: string; state?: string; county?: string }[] {
    if (step.level === 'countries') return bs.countries.map(name => ({ name, country: name }));
    if (step.level === 'states') return bs.states
        .filter(s => !step.country || s.country === step.country)
        .map(s => ({ name: s.name, country: s.country, state: s.name }));
    if (step.level === 'counties') return bs.counties
        .filter(c => (!step.country || c.country === step.country) && (!step.state || c.state === step.state))
        .map(c => ({ name: c.name, country: c.country, state: c.state, county: c.name }));
    return bs.cities
        .filter(ci => (!step.country || ci.country === step.country) && (!step.state || ci.state === step.state) && (!step.county || ci.county === step.county))
        .map(ci => ({ name: ci.name, country: ci.country, state: ci.state, county: ci.county ?? undefined }));
}

interface FtpReading {
    value: number;
    date: string;
    activityId: string;
}

function formatDaysAgo(dateIso: string): string {
    const days = Math.floor((Date.now() - new Date(dateIso).getTime()) / (24 * 60 * 60 * 1000));
    if (days <= 0) return 'today';
    if (days === 1) return '1 day ago';
    return `${days} days ago`;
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

export function StatsDialog({ isOpen, onClose, riddenRoads, activityElevations, activityTypes, stravaCredentials, activityMode }: StatsDialogProps) {
    const { units } = useUnits();
    const dist = (miles: number) => distanceFromMiles(miles, units);
    const elev = (feet: number) => elevationFromFeet(feet, units);
    const splitOf = (pick: (t: ActivityTotals) => number) =>
        stats?.split ? { irl: Math.round(pick(stats.split.irl)).toLocaleString(), virtual: Math.round(pick(stats.split.virtual)).toLocaleString() } : null;
    const splitLines = (split: { irl: string; virtual: string } | null, className: string) =>
        split ? (
            <div className={`text-[10px] tabular-nums leading-tight mt-1 ${className}`}>
                <div>IRL {split.irl}</div>
                <div>Virtual {split.virtual}</div>
            </div>
        ) : null;
    const activityNoun = activityMode === 'running' ? 'run' : 'ride';
    const activityNounPlural = activityMode === 'running' ? 'runs' : 'rides';
    const activityVerbPast = activityMode === 'running' ? 'run' : 'ridden';
    const categoryLabel = activityMode === 'running' ? 'Running' : 'Biking';
    const [stats, setStats] = useState<StatsResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [drill, setDrill] = useState<DrillStep[]>([]);
    const [selectedYear, setSelectedYear] = useState<number | null>(null);
    const [selectedMonth, setSelectedMonth] = useState<number | null>(null);
    const [refreshRequest, setRefreshRequest] = useState(0);
    const [viewMode, setViewMode] = useState<StatsViewMode>('classic');
    const panelRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        try {
            if (localStorage.getItem(STATS_VIEW_KEY) === 'insights') setViewMode('insights');
        } catch { /* storage unavailable */ }
    }, []);

    const chooseViewMode = (mode: StatsViewMode) => {
        setViewMode(mode);
        try { localStorage.setItem(STATS_VIEW_KEY, mode); } catch { /* storage unavailable */ }
    };
    const scrollStack = useRef<number[]>([]);
    const nextScrollTop = useRef(0);

    useEffect(() => {
        if (isOpen) return;
        setDrill([]);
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
                const res = await fetch('/api/stats', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ stravaCredentials, activityMode, ...(refresh && { refresh: true }), ...(isInitial && { opened: true }) })
                });
                const data = await res.json();
                if (cancelled) return;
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
            } catch (err: any) {
                if (cancelled) return;
                reportClientError('stats');
                setError(err.message);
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

    const [ftpReadings, setFtpReadings] = useState<FtpReading[] | null>(null);
    const [showFtpDetail, setShowFtpDetail] = useState(false);
    useEffect(() => { if (!isOpen) setShowFtpDetail(false); }, [isOpen]);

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
                const res = await fetch('/api/ftp', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ stravaCredentials })
                });
                const data = await res.json();
                if (cancelled || data.error) return;
                setFtpReadings(data.readings ?? []);
                if ((data.computing || data.refreshing) && !cancelled) {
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
            <div ref={panelRef} className={`bg-white rounded-xl shadow-2xl w-full max-h-[85vh] overflow-y-auto transition-all ${viewMode === 'insights' && selectedYear === null ? 'max-w-3xl' : 'max-w-xl'}`}>
                <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-gray-200 sticky top-0 bg-white z-10">
                    {selectedYear !== null ? (
                        <div className="flex items-center gap-2">
                            <button onClick={goBack} aria-label={selectedMonthName ? `Back to ${selectedYear}` : 'Back to Your Coverage'} className="text-gray-400 hover:text-gray-600 transition-colors">
                                <ArrowLeft className="w-5 h-5" />
                            </button>
                            <div>
                                <h2 className="text-lg font-semibold text-gray-900">{selectedMonthName ?? selectedYear}</h2>
                                <div className="text-xs text-gray-500 mt-0.5">Outdoor {activityNounPlural}</div>
                            </div>
                        </div>
                    ) : (
                        <div className="min-w-0">
                            <h2 className="text-lg font-semibold text-gray-900">{viewMode === 'insights' ? 'Rider Insights' : 'Your Coverage'}</h2>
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
                    <div className="flex items-center gap-2.5 flex-shrink-0">
                        {selectedYear === null && (
                            <div className="inline-flex p-0.5 bg-gray-100 rounded-lg border border-gray-200" role="group" aria-label="Stats view mode">
                                <button
                                    type="button"
                                    aria-pressed={viewMode === 'classic'}
                                    onClick={() => chooseViewMode('classic')}
                                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${viewMode === 'classic' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}
                                >
                                    <LayoutList className="w-3.5 h-3.5" />
                                    Classic
                                </button>
                                <button
                                    type="button"
                                    aria-pressed={viewMode === 'insights'}
                                    onClick={() => chooseViewMode('insights')}
                                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${viewMode === 'insights' ? 'bg-indigo-600 text-white shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}
                                >
                                    <Sparkles className="w-3.5 h-3.5" />
                                    Insights
                                </button>
                            </div>
                        )}
                        <button onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors">
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                </div>

                <div className="p-6 space-y-6">
                    {selectedYear !== null && <StatsYearDetail year={selectedYear} month={selectedMonth} onSelectMonth={month => drillInto(() => setSelectedMonth(month))} stravaCredentials={stravaCredentials} activityMode={activityMode} activityNounPlural={activityNounPlural} />}

                    {selectedYear === null && loading && (
                        <div className="flex flex-col items-center gap-3 py-12 text-gray-500">
                            <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
                            <p className="text-sm">Crunching your {activityNounPlural}…</p>
                        </div>
                    )}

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

                    {selectedYear === null && !loading && !error && stats && !stats.computing && stats.totalActivities !== undefined && viewMode === 'insights' && (
                        <StatsInsightsPanel
                            stats={stats}
                            ftpReadings={ftpReadings}
                            activityMode={activityMode}
                            onSelectYear={year => drillInto(() => setSelectedYear(year))}
                        />
                    )}

                    {selectedYear === null && !loading && !error && stats && !stats.computing && stats.totalActivities !== undefined && viewMode === 'classic' && (
                        <>
                            <div className="grid grid-cols-3 gap-3">
                                <div className="bg-gradient-to-br from-gray-50 to-gray-100 rounded-xl p-4 border border-gray-100">
                                    <Activity className="w-4 h-4 text-gray-400 mb-1.5" />
                                    <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Activities</div>
                                    <div className="text-2xl font-bold text-gray-900 mt-0.5 tabular-nums whitespace-nowrap">{stats.totalActivities?.toLocaleString()}</div>
                                    {splitLines(splitOf(t => t.activities), 'text-gray-500')}
                                </div>
                                <div className="bg-gradient-to-br from-indigo-50 to-indigo-100/60 rounded-xl p-4 border border-indigo-100">
                                    <Route className="w-4 h-4 text-indigo-400 mb-1.5" />
                                    <div className="text-[11px] font-semibold text-indigo-700 uppercase tracking-wider">Unique {units === 'metric' ? 'Kilometers' : 'Miles'}</div>
                                    <div className="text-2xl font-bold text-indigo-900 mt-0.5 tabular-nums whitespace-nowrap">{dist(stats.totalUniqueMiles ?? 0).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</div>
                                    <div className="text-[11px] text-indigo-500 mt-0.5">deduplicated</div>
                                </div>
                                <div className="bg-gradient-to-br from-amber-50 to-amber-100/60 rounded-xl p-4 border border-amber-100">
                                    <Mountain className="w-4 h-4 text-amber-400 mb-1.5" />
                                    <div className="text-[11px] font-semibold text-amber-700 uppercase tracking-wider">Climbed</div>
                                    <div className="text-2xl font-bold text-amber-900 mt-0.5 tabular-nums whitespace-nowrap">{Math.round(elev(stats.totalElevationFeet ?? 0)).toLocaleString()}</div>
                                    <div className="text-[11px] text-amber-500 mt-0.5">{elevationUnit(units)} total</div>
                                    {splitLines(splitOf(t => elev(t.elevationFeet)), 'text-amber-600')}
                                </div>
                            </div>

                            <div>
                                <div className="flex items-center justify-between mb-3">
                                    <h3 className="text-sm font-semibold text-gray-700">{categoryLabel} Locations {activityMode === 'running' ? 'Run' : 'Ridden'}</h3>
                                    <span className="text-xs text-gray-400">tap to drill down</span>
                                </div>
                                <div className="grid grid-cols-4 gap-2">
                                    {GEO_TILES.map(({ key, label, Icon, accent, ring, text, iconColor }) => {
                                        const raw = stats.bikingStats?.[key];
                                        const count = Array.isArray(raw) ? raw.length : 0;
                                        const active = drill[drill.length - 1]?.level === key;
                                        return (
                                            <button
                                                key={key}
                                                type="button"
                                                onClick={() => setDrill([{ level: key, label }])}
                                                aria-expanded={active}
                                                className={`rounded-lg border p-3 text-center transition-all ${active ? `ring-2 ${ring}` : accent}`}
                                            >
                                                <Icon className={`w-4 h-4 mx-auto mb-1 ${iconColor}`} />
                                                <div className={`text-[10px] font-bold uppercase tracking-wider ${text} opacity-80`}>{label}</div>
                                                <div className={`text-2xl font-black ${text} leading-tight`}>{count}</div>
                                                <ChevronDown className={`w-3 h-3 mx-auto mt-0.5 ${text} opacity-60 transition-transform ${active ? 'rotate-180' : ''}`} />
                                            </button>
                                        );
                                    })}
                                </div>
                                {drill.length > 0 && stats.bikingStats && (() => {
                                    const step = drill[drill.length - 1];
                                    const tile = GEO_TILES.find(t => t.key === step.level)!;
                                    // Older cached payloads stored levels as flat strings without the
                                    // parent chain — they can't be drilled. Detect and show an updating
                                    // note until the recompute lands the new shape.
                                    const legacyShape = stats.bikingStats!.states.length > 0 && typeof (stats.bikingStats!.states[0] as any) === 'string';
                                    const items = legacyShape ? [] : itemsForStep(stats.bikingStats!, step);
                                    const child = CHILD_LEVEL[step.level];
                                    return (
                                        <div className="mt-2 rounded-lg border border-gray-200 bg-gray-50/70 overflow-hidden">
                                            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-gray-200 bg-white">
                                                <div className="flex items-center gap-1 text-xs min-w-0 flex-wrap">
                                                    {drill.map((s, i) => (
                                                        <span key={i} className="flex items-center gap-1">
                                                            {i > 0 && <ChevronRight className="w-3 h-3 text-gray-300 flex-shrink-0" />}
                                                            <button
                                                                onClick={() => setDrill(drill.slice(0, i + 1))}
                                                                className={`truncate ${i === drill.length - 1 ? 'font-semibold text-gray-900' : 'text-gray-500 hover:text-gray-700'}`}
                                                            >
                                                                {s.label}
                                                            </button>
                                                        </span>
                                                    ))}
                                                    <span className="text-gray-400">· {items.length}</span>
                                                </div>
                                                <button onClick={() => setDrill([])} className="text-gray-400 hover:text-gray-600 flex-shrink-0"><X className="w-3.5 h-3.5" /></button>
                                            </div>
                                            {items.length === 0 ? (
                                                <p className="px-3 py-4 text-sm text-gray-500 text-center flex items-center justify-center gap-2">
                                                    {(legacyShape || stats.refreshing) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                                    {legacyShape || stats.refreshing ? 'Updating your locations…' : 'None detected yet.'}
                                                </p>
                                            ) : (
                                                <ul className="max-h-56 overflow-y-auto py-1">
                                                    {items.map((it, idx) => (
                                                        <li key={`${it.name}-${idx}`}>
                                                            <button
                                                                type="button"
                                                                disabled={!child}
                                                                onClick={child ? () => setDrill([...drill, { level: child, label: it.name, country: it.country, state: it.state, county: it.county }]) : undefined}
                                                                className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left text-gray-700 ${child ? 'hover:bg-white cursor-pointer' : 'cursor-default'}`}
                                                            >
                                                                <MapPin className={`w-3.5 h-3.5 flex-shrink-0 ${tile.iconColor}`} />
                                                                <span className="truncate flex-1">{it.name}</span>
                                                                {child && <ChevronRight className="w-3.5 h-3.5 text-gray-300 flex-shrink-0" />}
                                                            </button>
                                                        </li>
                                                    ))}
                                                </ul>
                                            )}
                                        </div>
                                    );
                                })()}
                            </div>

                            {stats.totalDistanceMiles !== undefined && (
                                <div>
                                    <h3 className="text-sm font-semibold text-gray-700 mb-3">Records</h3>
                                    <div className="grid grid-cols-3 gap-2">
                                        {[
                                            { label: 'Total Distance', value: `${Math.round(dist(stats.totalDistanceMiles)).toLocaleString()}`, unit: distanceUnit(units), split: splitOf(t => dist(t.distanceMiles)) },
                                            { label: 'New Ground', value: `${Math.round(stats.explorationPct ?? 0)}%`, unit: `of IRL ${distanceUnit(units, true)} were new`, split: null },
                                            { label: activityMode === 'running' ? 'Longest Run' : 'Longest Ride', value: `${Math.round(dist(stats.longestRideMiles ?? 0))}`, unit: distanceUnit(units), split: splitOf(t => dist(t.longestRideMiles)) },
                                            { label: 'Biggest Climb', value: `${Math.round(elev(stats.biggestClimbFeet ?? 0)).toLocaleString()}`, unit: elevationUnit(units), split: splitOf(t => elev(t.biggestClimbFeet)) },
                                            { label: 'Active Days', value: `${(stats.activeDays ?? 0).toLocaleString()}`, unit: 'days', split: splitOf(t => t.activeDays) },
                                            // Absent until stats computed before moving time was tracked are refreshed (#230).
                                            ...(stats.totalHours !== undefined ? [{ label: activityMode === 'running' ? 'Time Moving' : 'Time in the Saddle', value: Math.round(stats.totalHours).toLocaleString(), unit: 'hours', split: splitOf(t => t.hours ?? 0) }] : []),
                                        ].map(r => (
                                            <div key={r.label} className="bg-gray-50 border border-gray-100 rounded-xl p-3">
                                                <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">{r.label}</div>
                                                <div className="text-xl font-bold text-gray-900 mt-0.5 tabular-nums whitespace-nowrap">{r.value}</div>
                                                <div className="text-[10px] text-gray-400">{r.unit}</div>
                                                {splitLines(r.split, 'text-gray-500')}
                                            </div>
                                        ))}
                                    </div>

                                    {stats.ridesPerYear && (() => {
                                        const typeByYear = new Map((activityMode === 'cycling' ? stats.rideTypeBreakdown?.perYear ?? [] : []).map(t => [t.year, t]));
                                        const outdoorByYear = new Map(stats.ridesPerYear!.map(y => [y.year, y]));
                                        const virtualByYear = new Map((stats.virtualPerYear ?? []).map(y => [y.year, y]));
                                        const years = [...new Set([...outdoorByYear.keys(), ...virtualByYear.keys()])].sort((a, b) => a - b);
                                        if (years.length < 2) return null;
                                        return (
                                            <div className="mt-3">
                                                <StatsBarChart
                                                    title={`${units === 'metric' ? 'Kilometers' : 'Miles'}${stats.totalHours !== undefined ? ' and Hours' : ''} per Year`}
                                                    activityNounPlural={activityNounPlural}
                                                    onSelect={year => drillInto(() => setSelectedYear(year))}
                                                    bars={years.map(year => ({
                                                        key: year,
                                                        label: `'${String(year).slice(2)}`,
                                                        tooltipTitle: String(year),
                                                        miles: outdoorByYear.get(year)?.miles ?? 0,
                                                        rides: outdoorByYear.get(year)?.rides ?? 0,
                                                        // Absent until stats computed before moving time was tracked are refreshed (#230).
                                                        hours: stats.totalHours !== undefined ? outdoorByYear.get(year)?.hours ?? 0 : undefined,
                                                        type: typeByYear.get(year),
                                                        virtual: virtualByYear.get(year),
                                                    }))}
                                                />
                                            </div>
                                        );
                                    })()}

                                    {activityMode === 'cycling' && stats.rideTypeBreakdown && (() => {
                                        const { mountain, roadGravel } = stats.rideTypeBreakdown;
                                        const totalMiles = mountain.miles + roadGravel.miles;
                                        if (mountain.rides + roadGravel.rides === 0) return null;
                                        const mtbPct = totalMiles > 0 ? (mountain.miles / totalMiles) * 100 : 0;
                                        const rows = [
                                            { label: 'Mountain Bike', totals: mountain, pct: mtbPct, swatch: 'bg-emerald-500' },
                                            { label: 'Road / Gravel', totals: roadGravel, pct: totalMiles > 0 ? 100 - mtbPct : 0, swatch: 'bg-indigo-400' },
                                        ];
                                        return (
                                            <div className="mt-3 bg-gray-50 border border-gray-100 rounded-xl p-3">
                                                <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider mb-2">Ride Types</div>
                                                <div className="flex h-2 rounded-full overflow-hidden bg-gray-200 mb-3">
                                                    {rows.map(r => <div key={r.label} className={r.swatch} style={{ width: `${r.pct}%` }} />)}
                                                </div>
                                                <div className="space-y-2">
                                                    {rows.map(r => (
                                                        <div key={r.label} className="flex items-center gap-2 text-sm">
                                                            <span className={`w-2.5 h-2.5 rounded-sm flex-shrink-0 ${r.swatch}`} />
                                                            <span className="font-medium text-gray-700 flex-1 whitespace-nowrap">{r.label}</span>
                                                            <span className="text-gray-500 tabular-nums">{r.totals.rides.toLocaleString()} rides</span>
                                                            <span className="text-gray-900 font-semibold tabular-nums w-20 text-right">{Math.round(dist(r.totals.miles)).toLocaleString()} {distanceUnit(units)}</span>
                                                            {r.totals.hours !== undefined && <span className="text-gray-900 font-semibold tabular-nums w-14 text-right">{formatHours(r.totals.hours)}</span>}
                                                            <span className="text-gray-500 tabular-nums w-20 text-right">{Math.round(elev(r.totals.elevationFeet)).toLocaleString()} {elevationUnit(units)}</span>
                                                            <span className="text-gray-400 tabular-nums w-10 text-right">{Math.round(r.pct)}%</span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        );
                                    })()}
                                </div>
                            )}

                            {activityMode === 'cycling' && ftpReadings && ftpReadings.length > 0 && (() => {
                                const latest = ftpReadings[ftpReadings.length - 1];
                                const chartData = ftpReadings.map(r => ({ ...r, label: new Date(r.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }));

                                if (!showFtpDetail) {
                                    return (
                                        <button
                                            onClick={() => setShowFtpDetail(true)}
                                            className="w-full flex items-center gap-4 bg-gray-50 border border-gray-100 rounded-xl p-3 hover:bg-gray-100 transition-colors text-left"
                                        >
                                            <div className="w-9 h-9 rounded-lg bg-indigo-100 flex items-center justify-center flex-shrink-0">
                                                <Zap className="w-4.5 h-4.5 text-indigo-600" />
                                            </div>
                                            <div className="flex-1 min-w-0">
                                                <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">FTP</div>
                                                <div className="text-xl font-bold text-gray-900 tabular-nums leading-none mt-0.5">{latest.value}<span className="text-sm font-medium text-gray-400 ml-1">w</span></div>
                                            </div>
                                            <div className="text-right text-xs tabular-nums flex-shrink-0">
                                                <div className="font-medium text-gray-700">{new Date(latest.date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}</div>
                                                <div className="text-gray-400">{formatDaysAgo(latest.date)}</div>
                                            </div>
                                            <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                                        </button>
                                    );
                                }

                                return (
                                    <div>
                                        <div className="flex items-center gap-2 mb-3">
                                            <button onClick={() => setShowFtpDetail(false)} className="text-gray-400 hover:text-gray-600 flex-shrink-0">
                                                <X className="w-3.5 h-3.5" />
                                            </button>
                                            <h3 className="text-sm font-semibold text-gray-700">FTP</h3>
                                        </div>
                                        <div className="bg-gray-50 border border-gray-100 rounded-xl p-3">
                                            <div className="flex items-center gap-4 mb-3">
                                                <div className="w-9 h-9 rounded-lg bg-indigo-100 flex items-center justify-center flex-shrink-0">
                                                    <Zap className="w-4.5 h-4.5 text-indigo-600" />
                                                </div>
                                                <div>
                                                    <div className="text-2xl font-bold text-gray-900 tabular-nums leading-none">{latest.value}<span className="text-sm font-medium text-gray-400 ml-1">w</span></div>
                                                    <div className="text-xs text-gray-500 mt-1">{new Date(latest.date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })} · {formatDaysAgo(latest.date)}</div>
                                                </div>
                                            </div>
                                            {chartData.length > 1 && (
                                                <>
                                                    <div className="h-32">
                                                        <ResponsiveContainer width="100%" height="100%">
                                                            <LineChart data={chartData} margin={{ top: 4, right: 8, left: 4, bottom: 0 }}>
                                                                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E5E7EB" />
                                                                <XAxis dataKey="label" tick={false} axisLine={false} tickLine={false} />
                                                                <YAxis tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} width={32} domain={['dataMin - 10', 'dataMax + 10']} />
                                                                <Tooltip
                                                                    formatter={(value?: number) => [`${value ?? 0}w`, 'FTP']}
                                                                    contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #E5E7EB' }}
                                                                />
                                                                <Line type="monotone" dataKey="value" stroke="#4F46E5" strokeWidth={2} dot={{ r: 3, fill: '#4F46E5', strokeWidth: 0 }} activeDot={{ r: 5 }} />
                                                            </LineChart>
                                                        </ResponsiveContainer>
                                                    </div>
                                                    <div className="flex justify-between px-1 mt-1">
                                                        {chartData.map((r, i) => (
                                                            <span key={i} className="text-[10px] text-gray-400">{r.label}</span>
                                                        ))}
                                                    </div>
                                                </>
                                            )}
                                        </div>
                                    </div>
                                );
                            })()}

                            <div>
                                <div className="flex items-center justify-between mb-3">
                                    <h3 className="text-sm font-semibold text-gray-700">Top Cities by Coverage</h3>
                                    <span className="text-xs text-gray-400">{activityVerbPast} ÷ total roads</span>
                                </div>
                                {!stats.cities || stats.cities.length === 0 ? (
                                    <p className="text-sm text-gray-500">No cities detected yet.</p>
                                ) : (
                                    <div className="space-y-2">
                                        {[...stats.cities].sort((a, b) => b.percent - a.percent).map((c, i) => {
                                            const pct = Math.min(100, c.percent);
                                            const barColor = c.percent >= 25 ? 'bg-emerald-500' : c.percent >= 5 ? 'bg-teal-500' : 'bg-sky-400';
                                            return (
                                                <div key={`${c.name}-${c.state ?? ''}`} className="bg-white border border-gray-200 rounded-xl p-3 hover:border-gray-300 transition-colors">
                                                    <div className="flex items-center justify-between gap-2">
                                                        <div className="flex items-center gap-2.5 min-w-0">
                                                            <span className="flex-shrink-0 w-5 h-5 rounded-full bg-gray-100 text-gray-500 text-[11px] font-bold flex items-center justify-center">{i + 1}</span>
                                                            <div className="min-w-0">
                                                                <div className="font-medium text-gray-900 truncate">{c.name}{c.state ? `, ${c.state}` : ''}</div>
                                                                <div className="text-xs text-gray-500">{c.activityCount} {c.activityCount === 1 ? activityNoun : activityNounPlural}</div>
                                                            </div>
                                                        </div>
                                                        <div className="text-right flex-shrink-0">
                                                            <div className="text-lg font-bold text-gray-900 tabular-nums">{c.percent.toFixed(1)}%</div>
                                                            <div className="text-xs text-gray-500 tabular-nums">{dist(c.riddenMiles).toFixed(0)} / {dist(c.totalMiles).toFixed(0)} {distanceUnit(units)}</div>
                                                        </div>
                                                    </div>
                                                    {c.totalMiles > 0 && (
                                                        <div className="mt-2 h-2 bg-gray-100 rounded-full overflow-hidden">
                                                            <div className={`h-full rounded-full ${barColor} transition-all`} style={{ width: `${pct}%` }} />
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
