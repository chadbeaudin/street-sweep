'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Loader2, RotateCcw, ArrowUpDown, Zap, Heart } from 'lucide-react';
import { useUnits } from './UnitsContext';
import { MetricInfoTip, METRIC_HELP } from './MetricInfoTip';
import { distanceFromMiles, distanceUnit, elevationFromFeet, elevationUnit } from '@/lib/units';
import { formatDuration, formatHours } from '@/lib/stats';
import { formatPace, paceUnit } from '@/lib/running';
import { loadWithOfflineCopy } from '@/lib/offlineCopy';
import { SavedCopyNote } from './SavedCopyNote';
import {
    buildTimelineBuckets,
    chooseGranularity,
    filterTimelineActivities,
    formatShortRange,
    localToday,
    toDateOnly,
    presetRange,
    sortTimelineActivities,
    summarizeTimeline,
    yearRange,
    type TimelineActivity,
    type TimelineFilter,
    type TimelinePreset,
    type TimelineSort,
} from '@/lib/statsTimeline';

export interface RangeStep {
    startDate: string;
    endDate: string;
    label: string;
}

interface StatsTimelinePanelProps {
    activityMode: 'cycling' | 'running';
    initialYear?: number | null;
    initialRange?: RangeStep | null;
    availableYears?: number[];
}

const PRESETS: { id: Exclude<TimelinePreset, 'all'>; label: string }[] = [
    { id: '30d', label: '30d' },
    { id: '90d', label: '90d' },
    { id: '12m', label: '12m' },
    { id: 'ytd', label: 'YTD' },
];

export function StatsTimelinePanel({ activityMode, initialYear = null, initialRange = null, availableYears = [] }: StatsTimelinePanelProps) {
    const { units } = useUnits();
    const isRunning = activityMode === 'running';
    const activityNoun = isRunning ? 'run' : 'ride';
    const activityNounPlural = isRunning ? 'runs' : 'rides';
    const dUnit = distanceUnit(units);
    const eUnit = elevationUnit(units);

    const initialStep = useMemo<RangeStep>(
        () => initialRange ?? (initialYear ? yearRange(initialYear) : presetRange('12m')),
        [initialRange, initialYear],
    );

    const [stack, setStack] = useState<RangeStep[]>([initialStep]);
    const [activePreset, setActivePreset] = useState<string>(initialRange ? 'custom' : initialYear ? String(initialYear) : '12m');
    const [filter, setFilter] = useState<TimelineFilter>('all');
    const [metric, setMetric] = useState<'hours' | 'miles'>('hours');
    const [sort, setSort] = useState<TimelineSort>('date');

    const [loadedSpan, setLoadedSpan] = useState<{ startDate: string; endDate: string; activities: TimelineActivity[] } | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [savedAt, setSavedAt] = useState<number | undefined>();

    const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
    const [dragStartIdx, setDragStartIdx] = useState<number | null>(null);
    const [dragCurrIdx, setDragCurrIdx] = useState<number | null>(null);
    const didDragRef = useRef(false);

    // Sync when parent jumps to a specific range or year (e.g. clicking Peak Month Ever or a year bar).
    useEffect(() => {
        if (initialRange) {
            setStack([initialRange]);
            setActivePreset('custom');
        } else if (initialYear !== null && initialYear !== undefined) {
            const yr = yearRange(initialYear);
            setStack([yr]);
            setActivePreset(String(initialYear));
        }
    }, [initialRange, initialYear]);

    // Reset cache when activity mode switches.
    useEffect(() => {
        setLoadedSpan(null);
    }, [activityMode]);

    const current = stack[stack.length - 1];

    // Fetch only when the active range extends outside what's already cached in memory.
    useEffect(() => {
        if (loadedSpan && current.startDate >= loadedSpan.startDate && current.endDate <= loadedSpan.endDate) {
            return;
        }
        let cancelled = false;
        setLoading(true);
        setError(null);
        // One saved span per mode, the latest that reaches today, so looking at an old month doesn't replace it.
        loadWithOfflineCopy(`stats_range:${activityMode}`, async () => {
            const res = await fetch('/api/stats/range', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    activityMode,
                    startDate: current.startDate,
                    endDate: current.endDate,
                }),
            });
            return { ok: res.ok, data: await res.json().catch(() => ({})) };
        }, r => r.ok && !r.data.error && r.data.endDate >= toDateOnly(localToday()))
            .then(({ data: { ok, data }, savedAt: saved }) => {
                if (cancelled) return;
                setSavedAt(saved);
                if (!ok || data.error) {
                    setError(data.error || "Couldn't load that timeframe.");
                } else if (saved && current.startDate < data.startDate) {
                    // Showing only the saved part would look like months without a ride.
                    setError(`Offline, only ${activityNounPlural} since ${formatShortRange(data.startDate, data.startDate)} are saved.`);
                } else {
                    // A saved span stands in for the whole window asked for, so it isn't asked for again.
                    setLoadedSpan({
                        startDate: data.startDate,
                        endDate: saved && current.endDate > data.endDate ? current.endDate : data.endDate,
                        activities: data.activities ?? [],
                    });
                }
            })
            .catch(err => {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : "Couldn't load that timeframe.");
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [activityMode, activityNounPlural, current.startDate, current.endDate, loadedSpan]);

    const allInWindow = useMemo(
        () => filterTimelineActivities(loadedSpan?.activities ?? [], current.startDate, current.endDate, 'all'),
        [loadedSpan, current.startDate, current.endDate],
    );
    const hasVirtual = useMemo(() => allInWindow.some(a => a.isVirtual), [allInWindow]);
    const filtered = useMemo(
        () => filterTimelineActivities(loadedSpan?.activities ?? [], current.startDate, current.endDate, filter),
        [loadedSpan, current.startDate, current.endDate, filter],
    );
    const sorted = useMemo(() => sortTimelineActivities(filtered, sort), [filtered, sort]);
    // Watts are a cycling measure here; running shows pace and heart rate.
    const summary = useMemo(() => {
        const all = summarizeTimeline(filtered);
        return isRunning ? { ...all, avgWeightedWatts: null, totalKj: 0 } : all;
    }, [filtered, isRunning]);
    const granularity = useMemo(() => chooseGranularity(current.startDate, current.endDate), [current.startDate, current.endDate]);
    const buckets = useMemo(
        () => buildTimelineBuckets(filtered, current.startDate, current.endDate, granularity),
        [filtered, current.startDate, current.endDate, granularity],
    );

    const canDrillBucket = granularity !== 'day' || buckets.length > 1;
    const maxVal = useMemo(
        () => Math.max(...buckets.map(b => (metric === 'hours' ? b.hours : b.miles)), 0.001),
        [buckets, metric],
    );

    const applyPreset = (id: Exclude<TimelinePreset, 'all'>) => {
        setActivePreset(id);
        setStack([presetRange(id)]);
    };

    const applyYear = (y: number) => {
        setActivePreset(String(y));
        setStack([yearRange(y)]);
    };

    const applyCustomDate = (which: 'start' | 'end', value: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
        const nextStart = which === 'start' ? value : current.startDate;
        const nextEnd = which === 'end' ? value : current.endDate;
        if (nextStart > nextEnd) return;
        setActivePreset('custom');
        setStack([{ startDate: nextStart, endDate: nextEnd, label: formatShortRange(nextStart, nextEnd) }]);
    };

    const zoomTo = (startDate: string, endDate: string, label?: string) => {
        if (startDate === current.startDate && endDate === current.endDate) return;
        setStack(prev => [...prev, { startDate, endDate, label: label ?? formatShortRange(startDate, endDate) }]);
    };

    const finishDrag = () => {
        if (dragStartIdx !== null && dragCurrIdx !== null && dragStartIdx !== dragCurrIdx) {
            const lo = Math.min(dragStartIdx, dragCurrIdx);
            const hi = Math.max(dragStartIdx, dragCurrIdx);
            const first = buckets[lo];
            const last = buckets[hi];
            if (first && last) {
                didDragRef.current = true;
                zoomTo(first.startDate, last.endDate, formatShortRange(first.startDate, last.endDate));
            }
        }
        setDragStartIdx(null);
        setDragCurrIdx(null);
    };

    const hasPowerCol = !isRunning && filtered.some(a => a.deviceWatts && ((a.weightedWatts ?? 0) > 0 || (a.avgWatts ?? 0) > 0 || (a.kilojoules ?? 0) > 0));
    const hasHrCol = filtered.some(a => (a.avgHr ?? 0) > 0);

    const dragLo = dragStartIdx !== null && dragCurrIdx !== null ? Math.min(dragStartIdx, dragCurrIdx) : null;
    const dragHi = dragStartIdx !== null && dragCurrIdx !== null ? Math.max(dragStartIdx, dragCurrIdx) : null;

    const drillHint = granularity === 'year'
        ? 'click a year or drag to zoom'
        : granularity === 'month'
            ? 'click a month for weeks · drag to zoom'
            : granularity === 'week'
                ? 'click a week for days · drag to zoom'
                : buckets.length > 1
                    ? 'click a day to focus · drag to zoom'
                    : 'single day view';

    return (
        <div className="space-y-4">
            {/* Controls bar: Presets + Custom dates + Filter */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 bg-gray-50 border border-gray-200/70 rounded-xl p-2.5">
                <div className="flex flex-wrap items-center gap-1">
                    {PRESETS.map(p => (
                        <button
                            key={p.id}
                            type="button"
                            onClick={() => applyPreset(p.id)}
                            className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors ${
                                activePreset === p.id && stack.length === 1
                                    ? 'bg-indigo-600 text-white shadow-sm'
                                    : 'bg-white text-gray-600 hover:text-gray-900 border border-gray-200/80'
                            }`}
                        >
                            {p.label}
                        </button>
                    ))}
                    {availableYears.length > 0 && (
                        <select
                            aria-label="Jump to year"
                            value={availableYears.includes(Number(activePreset)) ? activePreset : ''}
                            onChange={e => { if (e.target.value) applyYear(Number(e.target.value)); }}
                            className="px-2 py-1 rounded-lg text-xs font-semibold bg-white text-gray-700 border border-gray-200/80 outline-none focus:ring-2 focus:ring-indigo-500"
                        >
                            <option value="">Year…</option>
                            {[...availableYears].sort((a, b) => b - a).map(y => (
                                <option key={y} value={y}>{y}</option>
                            ))}
                        </select>
                    )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <input
                        type="date"
                        aria-label="Start date"
                        value={current.startDate}
                        max={current.endDate}
                        onChange={e => applyCustomDate('start', e.target.value)}
                        className="px-2 py-1 rounded-lg bg-white border border-gray-200 text-gray-700 text-[11px] tabular-nums"
                    />
                    <span className="text-gray-400">–</span>
                    <input
                        type="date"
                        aria-label="End date"
                        value={current.endDate}
                        min={current.startDate}
                        onChange={e => applyCustomDate('end', e.target.value)}
                        className="px-2 py-1 rounded-lg bg-white border border-gray-200 text-gray-700 text-[11px] tabular-nums"
                    />
                </div>
            </div>

            {/* Breadcrumbs + All/Outdoor/Virtual + Metric toggle */}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1 text-xs flex-wrap min-w-0">
                    {stack.map((step, i) => {
                        const isLast = i === stack.length - 1;
                        return (
                            <span key={`${step.startDate}-${step.endDate}-${i}`} className="inline-flex items-center gap-1">
                                {i > 0 && <ChevronRight className="w-3.5 h-3.5 text-gray-300" />}
                                <button
                                    type="button"
                                    disabled={isLast}
                                    onClick={() => setStack(stack.slice(0, i + 1))}
                                    className={`px-1.5 py-0.5 rounded-md ${
                                        isLast
                                            ? 'font-bold text-gray-900 cursor-default'
                                            : 'text-indigo-600 hover:bg-indigo-50 font-medium'
                                    }`}
                                >
                                    {step.label}
                                </button>
                            </span>
                        );
                    })}
                    {stack.length > 1 && (
                        <button
                            type="button"
                            onClick={() => setStack([stack[0]])}
                            className="inline-flex items-center gap-1 ml-1 text-[11px] text-gray-500 hover:text-gray-800 px-1.5 py-0.5 rounded hover:bg-gray-100"
                        >
                            <RotateCcw className="w-3 h-3" /> Reset zoom
                        </button>
                    )}
                </div>

                <div className="flex items-center gap-2">
                    {(hasVirtual || filter !== 'all') && (
                        <div className="inline-flex p-0.5 bg-gray-100 rounded-lg border border-gray-200/80 text-[11px]" role="group" aria-label="Activity environment filter">
                            {(['all', 'outdoor', 'virtual'] as const).map(f => (
                                <button
                                    key={f}
                                    type="button"
                                    onClick={() => setFilter(f)}
                                    className={`px-2 py-0.5 rounded-md font-semibold capitalize transition-colors ${
                                        filter === f ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-600 hover:text-gray-900'
                                    }`}
                                >
                                    {f}
                                </button>
                            ))}
                        </div>
                    )}
                    <div className="inline-flex p-0.5 bg-gray-100 rounded-lg border border-gray-200/80 text-[11px]" role="group" aria-label="Chart metric">
                        <button
                            type="button"
                            onClick={() => setMetric('hours')}
                            className={`px-2 py-0.5 rounded-md font-semibold transition-colors ${metric === 'hours' ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}
                        >
                            Hours
                        </button>
                        <button
                            type="button"
                            onClick={() => setMetric('miles')}
                            className={`px-2 py-0.5 rounded-md font-semibold transition-colors ${metric === 'miles' ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}
                        >
                            {units === 'metric' ? 'km' : 'Miles'}
                        </button>
                    </div>
                </div>
            </div>

            <SavedCopyNote savedAt={savedAt} />

            {error && (
                <div className="rounded-lg bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs text-red-700">
                    {error}
                </div>
            )}

            {loading && !loadedSpan ? (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-gray-500">
                    <Loader2 className="w-7 h-7 animate-spin text-indigo-600" />
                    <span className="text-xs">Loading timeframe…</span>
                </div>
            ) : (
                <>
                    {/* Dynamic KPI Strip */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="bg-indigo-50/70 border border-indigo-100 rounded-xl p-3">
                            <div className="text-[10px] font-bold text-indigo-700 uppercase tracking-wider">Moving Time</div>
                            <div className="text-xl font-black text-indigo-950 mt-0.5 tabular-nums">
                                {summary.hours >= 10 ? formatHours(summary.hours) : formatDuration(summary.hours)}
                            </div>
                            <div className="text-[10px] text-indigo-700/80 tabular-nums">
                                {summary.rides.toLocaleString()} {summary.rides === 1 ? activityNoun : activityNounPlural} · {summary.activeDays} active {summary.activeDays === 1 ? 'day' : 'days'}
                            </div>
                        </div>

                        <div className="bg-gray-50 border border-gray-100 rounded-xl p-3">
                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Distance</div>
                            <div className="text-xl font-black text-gray-900 mt-0.5 tabular-nums">
                                {distanceFromMiles(summary.miles, units).toLocaleString(undefined, { maximumFractionDigits: summary.miles < 100 ? 1 : 0 })}
                                <span className="text-xs font-semibold text-gray-400 ml-1">{dUnit}</span>
                            </div>
                            <div className="text-[10px] text-gray-400 tabular-nums">
                                {summary.avgSpeedMph > 0 ? isRunning ? `${formatPace(summary.avgSpeedMph, units)} ${paceUnit(units)} avg run` : `${distanceFromMiles(summary.avgSpeedMph, units).toFixed(1)} ${units === 'metric' ? 'km/h' : 'mph'} avg` : '—'}
                            </div>
                        </div>

                        <div className="bg-gray-50 border border-gray-100 rounded-xl p-3">
                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Climbed</div>
                            <div className="text-xl font-black text-gray-900 mt-0.5 tabular-nums">
                                {Math.round(elevationFromFeet(summary.elevationFeet, units)).toLocaleString()}
                                <span className="text-xs font-semibold text-gray-400 ml-1">{eUnit}</span>
                            </div>
                            <div className="text-[10px] text-gray-400 tabular-nums">
                                {summary.miles > 0 ? `${Math.round(elevationFromFeet(summary.elevationFeet, units) / distanceFromMiles(summary.miles, units))} ${eUnit}/${dUnit}` : '—'}
                            </div>
                        </div>

                        <div className="bg-gray-50 border border-gray-100 rounded-xl p-3">
                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                <span>{summary.avgWeightedWatts !== null ? 'Avg NP / HR' : summary.avgHr !== null ? 'Avg Heart Rate' : 'Outdoor / Virtual'}</span>
                                {summary.avgWeightedWatts !== null && <MetricInfoTip label="What is Normalized Power?" text={METRIC_HELP.np} align="right" />}
                            </div>
                            <div className="text-xl font-black text-gray-900 mt-0.5 tabular-nums">
                                {summary.avgWeightedWatts !== null ? (
                                    <>
                                        {Math.round(summary.avgWeightedWatts)}<span className="text-xs font-semibold text-gray-400 ml-0.5">W</span>
                                        {summary.avgHr !== null && <span className="text-xs font-semibold text-rose-500 ml-1.5">{Math.round(summary.avgHr)} bpm</span>}
                                    </>
                                ) : summary.avgHr !== null ? (
                                    <>{Math.round(summary.avgHr)}<span className="text-xs font-semibold text-gray-400 ml-1">bpm</span></>
                                ) : (
                                    <>{formatHours(summary.outdoorHours)}</>
                                )}
                            </div>
                            <div className="text-[10px] text-gray-400 tabular-nums">
                                {summary.totalKj > 0
                                    ? `${Math.round(summary.totalKj).toLocaleString()} kJ total`
                                    : summary.virtualHours > 0
                                        ? `Virtual ${formatHours(summary.virtualHours)}`
                                        : 'Outdoor only'}
                            </div>
                        </div>
                    </div>

                    {/* Interactive Bar Chart (click to drill down, drag to zoom) */}
                    {buckets.length > 0 && (
                        <div
                            className="bg-gray-50 border border-gray-100 rounded-xl p-4 select-none"
                            onMouseUp={finishDrag}
                            onMouseLeave={() => { setHoveredIdx(null); if (dragStartIdx !== null) finishDrag(); }}
                        >
                            <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                                <div className="flex items-center gap-2">
                                    <h4 className="text-xs font-bold text-gray-700 uppercase tracking-wider">
                                        {metric === 'hours' ? 'Hours' : units === 'metric' ? 'Kilometers' : 'Miles'} by {granularity}
                                    </h4>
                                    {loading && <Loader2 className="w-3 h-3 animate-spin text-indigo-500" />}
                                </div>
                                <div className="flex items-center gap-3 text-[10px] text-gray-400">
                                    {hasVirtual && filter === 'all' && (
                                        <span className="inline-flex items-center gap-2">
                                            <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-indigo-500" /> Outdoor</span>
                                            <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-orange-400" /> Virtual</span>
                                        </span>
                                    )}
                                    <span>{drillHint}</span>
                                </div>
                            </div>

                            <div className="flex items-end gap-1 h-36">
                                {buckets.map((b, idx) => {
                                    const total = metric === 'hours' ? b.hours : b.miles;
                                    const outVal = metric === 'hours' ? b.outdoorHours : b.outdoorMiles;
                                    const virtVal = metric === 'hours' ? b.virtualHours : b.virtualMiles;
                                    const pct = total > 0 ? Math.max(5, (total / maxVal) * 100) : 0;
                                    const outPct = total > 0 ? (outVal / total) * 100 : 0;
                                    const virtPct = total > 0 ? (virtVal / total) * 100 : 0;
                                    const inDrag = dragLo !== null && dragHi !== null && idx >= dragLo && idx <= dragHi;
                                    const align = idx < 2 ? 'left-0' : idx > buckets.length - 3 ? 'right-0' : 'left-1/2 -translate-x-1/2';
                                    const showLabel = buckets.length <= 14 || idx % Math.ceil(buckets.length / 10) === 0 || idx === buckets.length - 1;

                                    return (
                                        <div
                                            key={b.key}
                                            role="button"
                                            tabIndex={canDrillBucket ? 0 : -1}
                                            aria-label={`${b.tooltipTitle}: ${formatDuration(b.hours)}, ${distanceFromMiles(b.miles, units).toFixed(1)} ${dUnit}, ${b.rides} ${b.rides === 1 ? activityNoun : activityNounPlural}`}
                                            onMouseDown={() => { didDragRef.current = false; setDragStartIdx(idx); setDragCurrIdx(idx); }}
                                            onMouseEnter={() => { setHoveredIdx(idx); if (dragStartIdx !== null) setDragCurrIdx(idx); }}
                                            onClick={() => {
                                                if (didDragRef.current) { didDragRef.current = false; return; }
                                                if (canDrillBucket) zoomTo(b.startDate, b.endDate, b.tooltipTitle);
                                            }}
                                            onKeyDown={e => {
                                                if ((e.key === 'Enter' || e.key === ' ') && canDrillBucket) {
                                                    e.preventDefault();
                                                    zoomTo(b.startDate, b.endDate, b.tooltipTitle);
                                                }
                                            }}
                                            className={`relative flex-1 flex flex-col items-center gap-1 h-full justify-end min-w-0 rounded-md px-0.5 transition-colors ${
                                                inDrag ? 'bg-indigo-100/80' : hoveredIdx === idx ? 'bg-gray-200/50' : ''
                                            } ${canDrillBucket ? 'cursor-pointer' : 'cursor-default'}`}
                                        >
                                            {hoveredIdx === idx && dragStartIdx === null && (
                                                <div role="tooltip" className={`absolute bottom-full mb-1.5 z-20 ${align} whitespace-nowrap rounded-lg bg-gray-900 text-white text-[11px] px-2.5 py-1.5 shadow-lg pointer-events-none`}>
                                                    <div className="font-semibold">{b.tooltipTitle}</div>
                                                    <div className="tabular-nums text-gray-200">
                                                        {b.hours > 0 ? formatDuration(b.hours) : '0m'} · {distanceFromMiles(b.miles, units).toFixed(1)} {dUnit}
                                                    </div>
                                                    <div className="tabular-nums text-gray-400 text-[10px]">
                                                        {b.rides} {b.rides === 1 ? activityNoun : activityNounPlural}
                                                        {b.virtualHours > 0 && b.outdoorHours > 0 && ` (IRL ${formatDuration(b.outdoorHours)} · Virt ${formatDuration(b.virtualHours)})`}
                                                    </div>
                                                </div>
                                            )}
                                            <div className="w-full flex-1 flex items-end">
                                                {pct > 0 && (
                                                    <div className="w-full rounded-t-md overflow-hidden flex flex-col justify-end" style={{ height: `${pct}%` }}>
                                                        {virtPct > 0 && <div className="w-full bg-orange-400" style={{ height: `${virtPct}%` }} />}
                                                        {outPct > 0 && <div className="w-full bg-indigo-500" style={{ height: `${outPct}%` }} />}
                                                    </div>
                                                )}
                                            </div>
                                            <span className="text-[10px] text-gray-500 tabular-nums leading-none truncate max-w-full h-3">
                                                {showLabel ? b.label : ''}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {/* Activities table for the active zoomed range */}
                    <div>
                        <div className="flex items-center justify-between gap-2 mb-2">
                            <h4 className="text-xs font-bold text-gray-700 uppercase tracking-wider">
                                {sorted.length.toLocaleString()} {sorted.length === 1 ? activityNoun : activityNounPlural} in {current.label}
                            </h4>
                            {sorted.length > 1 && (
                                <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-500">
                                    <ArrowUpDown className="w-3 h-3" />
                                    <select
                                        aria-label="Sort activities"
                                        value={sort}
                                        onChange={e => setSort(e.target.value as TimelineSort)}
                                        className="bg-white border border-gray-200 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-gray-700 outline-none"
                                    >
                                        <option value="date">Newest</option>
                                        <option value="hours">Longest</option>
                                        <option value="miles">Distance</option>
                                        <option value="elevation">Climbing</option>
                                        {isRunning && <option value="pace">Pace</option>}
                                        {hasPowerCol && <option value="power">Power (NP)</option>}
                                    </select>
                                </label>
                            )}
                        </div>

                        {sorted.length === 0 ? (
                            <p className="text-sm text-gray-500 py-6 text-center bg-gray-50 rounded-xl border border-gray-100">
                                No {activityNounPlural} in this timeframe.
                            </p>
                        ) : (
                            <div className="border border-gray-200 rounded-xl overflow-hidden overflow-x-auto">
                                <table className="w-full text-xs">
                                    <thead className="bg-gray-50 border-b border-gray-200 text-[10px] font-semibold text-gray-500 uppercase tracking-wider">
                                        <tr>
                                            <th className="text-left px-3 py-2">Activity</th>
                                            <th className="text-right px-2.5 py-2 whitespace-nowrap">Time</th>
                                            <th className="text-right px-2.5 py-2 whitespace-nowrap">Dist</th>
                                            {isRunning && <th className="text-right px-2.5 py-2 whitespace-nowrap">Pace</th>}
                                            <th className="text-right px-2.5 py-2 whitespace-nowrap">Climb</th>
                                            {hasPowerCol && (
                                                <th className="text-right px-2.5 py-2 whitespace-nowrap" title={`${METRIC_HELP.np} ${METRIC_HELP.kj}`}>
                                                    <span className="inline-flex items-center gap-0.5"><Zap className="w-3 h-3 text-amber-500" /> NP / kJ</span>
                                                </th>
                                            )}
                                            {hasHrCol && (
                                                <th className="text-right px-3 py-2 whitespace-nowrap">
                                                    <span className="inline-flex items-center gap-0.5"><Heart className="w-3 h-3 text-rose-500" /> HR</span>
                                                </th>
                                            )}
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-100">
                                        {sorted.map(a => {
                                            const np = a.deviceWatts ? (a.weightedWatts || a.avgWatts || null) : null;
                                            const kj = a.deviceWatts && a.kilojoules && a.kilojoules > 0 ? Math.round(a.kilojoules) : null;
                                            return (
                                                <tr key={a.id} className="hover:bg-gray-50 transition-colors">
                                                    <td className="px-3 py-2 max-w-[220px]">
                                                        <a
                                                            href={`https://www.strava.com/activities/${a.id}`}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="font-medium text-gray-900 hover:text-indigo-600 block truncate"
                                                            title="View on Strava"
                                                        >
                                                            {a.name}
                                                        </a>
                                                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 whitespace-nowrap text-[10px] text-gray-400 mt-0.5">
                                                            <span>{new Date(a.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
                                                            {a.isVirtual && <span className="px-1 py-px rounded bg-orange-50 text-orange-700 font-semibold">Virtual</span>}
                                                            {!a.isVirtual && a.mountainBike && <span className="px-1 py-px rounded bg-emerald-50 text-emerald-700 font-semibold">MTB</span>}
                                                            {a.kind === 'trail' && <span className="px-1 py-px rounded bg-emerald-50 text-emerald-700 font-semibold">Trail</span>}
                                                            {a.kind === 'walk' && <span className="px-1 py-px rounded bg-sky-50 text-sky-700 font-semibold">Walk / Hike</span>}
                                                        </div>
                                                    </td>
                                                    <td className="px-2.5 py-2 text-right font-semibold text-gray-900 tabular-nums whitespace-nowrap">
                                                        {formatDuration(a.hours)}
                                                    </td>
                                                    <td className="px-2.5 py-2 text-right text-gray-700 tabular-nums whitespace-nowrap">
                                                        {distanceFromMiles(a.miles, units).toFixed(1)} {dUnit}
                                                    </td>
                                                    {isRunning && (
                                                        <td className="px-2.5 py-2 text-right text-gray-700 tabular-nums whitespace-nowrap">
                                                            {a.miles > 0 && a.hours > 0 ? `${formatPace(a.miles / a.hours, units)} ${paceUnit(units)}` : <span className="text-gray-300">—</span>}
                                                        </td>
                                                    )}
                                                    <td className="px-2.5 py-2 text-right text-gray-600 tabular-nums whitespace-nowrap">
                                                        {Math.round(elevationFromFeet(a.elevationFeet, units)).toLocaleString()} {eUnit}
                                                    </td>
                                                    {hasPowerCol && (
                                                        <td className="px-2.5 py-2 text-right tabular-nums whitespace-nowrap">
                                                            {np ? (
                                                                <div>
                                                                    <div className="font-semibold text-gray-900">{Math.round(np)}W</div>
                                                                    {kj !== null && <div className="text-[10px] text-gray-400">{kj.toLocaleString()} kJ</div>}
                                                                </div>
                                                            ) : (
                                                                <span className="text-gray-300">—</span>
                                                            )}
                                                        </td>
                                                    )}
                                                    {hasHrCol && (
                                                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                                                            {a.avgHr && a.avgHr > 0 ? (
                                                                <span className="text-gray-700 font-medium">{Math.round(a.avgHr)} <span className="text-[10px] text-gray-400">bpm</span></span>
                                                            ) : (
                                                                <span className="text-gray-300">—</span>
                                                            )}
                                                        </td>
                                                    )}
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
