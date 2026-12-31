'use client';

import { useState } from 'react';
import { Activity, TrendingUp, TrendingDown, Minus } from 'lucide-react';
import { ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useUnits } from './UnitsContext';
import { useThemedHex } from './ThemeContext';
import { MetricInfoTip, METRIC_HELP } from './MetricInfoTip';
import { distanceFromMiles, distanceUnit, elevationFromFeet, elevationUnit } from '@/lib/units';
import { formatDuration } from '@/lib/stats';
import { formatPace, formatPaceMinutes, paceFromMph, paceUnit, strideFromMeters, strideUnit } from '@/lib/running';
import type { MomentumStatus, RecentTrends } from '@/lib/statsInsights';

interface RecentTrendCardProps {
    trends: RecentTrends;
    activityMode: 'cycling' | 'running';
}

type WindowKey = 'd7' | 'd14' | 'd28';
type ChartMode = 'hours' | 'miles' | 'np' | 'pace' | 'ef';

const STATUS_META: Record<MomentumStatus, { label: string; cls: string }> = {
    steady: { label: 'Steady', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
    ramping: { label: 'Ramping Up', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    tapering: { label: 'Tapering', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
    returning: { label: 'Returning', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
    quiet: { label: 'Quiet', cls: 'bg-gray-100 text-gray-500 border-gray-200' },
};

function TrendDeltaBadge({ current, previous }: { current: number; previous: number }) {
    if (previous <= 0) {
        return current > 0
            ? <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700">New</span>
            : <span className="text-[10px] text-gray-400">—</span>;
    }
    const pct = Math.round(((current - previous) / previous) * 100);
    if (Math.abs(pct) < 5) {
        return (
            <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 tabular-nums">
                <Minus className="w-2.5 h-2.5" />
                {pct >= 0 ? '+' : ''}{pct}%
            </span>
        );
    }
    const up = pct > 0;
    const Icon = up ? TrendingUp : TrendingDown;
    return (
        <span className={`inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full tabular-nums ${up ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
            <Icon className="w-2.5 h-2.5" />
            {up ? '+' : ''}{pct}%
        </span>
    );
}

function formatWeekLabel(ymd: string): string {
    const [y, m, d] = ymd.split('-').map(Number);
    if (!y || !m || !d) return ymd;
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export function RecentTrendCard({ trends, activityMode }: RecentTrendCardProps) {
    const { units } = useUnits();
    const hex = useThemedHex();
    const [windowKey, setWindowKey] = useState<WindowKey>('d14');
    const [chartMode, setChartMode] = useState<ChartMode>('hours');

    const isRunning = activityMode === 'running';
    const activityNounPlural = isRunning ? 'runs' : 'rides';
    const dUnit = distanceUnit(units);
    const eUnit = elevationUnit(units);
    const dist = (m: number) => distanceFromMiles(m, units);
    const elev = (ft: number) => elevationFromFeet(ft, units);

    const win = trends.windows[windowKey];
    const meta = STATUS_META[win.status];

    const hasWeeklyNp = !isRunning && trends.weekly12.some(w => w.avgWeightedWatts !== null);
    const hasWeeklyPace = isRunning && trends.weekly12.some(w => w.avgRunMph);
    const hasWeeklyEf = trends.weekly12.some(w => w.avgEfficiency !== null);
    const effectiveChartMode: ChartMode = (chartMode === 'np' && !hasWeeklyNp) || (chartMode === 'pace' && !hasWeeklyPace) || (chartMode === 'ef' && !hasWeeklyEf) ? 'hours' : chartMode;

    // Stored in meters per beat when running, watts per beat when cycling.
    const ef = (value: number) => isRunning ? strideFromMeters(value, units) : value;
    const efUnit = isRunning ? strideUnit(units) : 'W/bpm';
    const efHelp = isRunning ? METRIC_HELP.runEf : METRIC_HELP.ef;

    const chartData = trends.weekly12.map(w => ({
        label: formatWeekLabel(w.weekStart),
        hours: Number(w.hours.toFixed(2)),
        rollingHours: Number(w.rolling4wkHours.toFixed(2)),
        miles: Number(dist(w.miles).toFixed(1)),
        rollingMiles: Number(dist(w.rolling4wkMiles).toFixed(1)),
        np: w.avgWeightedWatts !== null ? Math.round(w.avgWeightedWatts) : null,
        ef: w.avgEfficiency !== null ? Number(ef(w.avgEfficiency).toFixed(2)) : null,
        pace: w.avgRunMph ? paceFromMph(w.avgRunMph, units) : null,
    }));

    const showNpCard = !isRunning && (win.avgWeightedWatts !== null || win.prevAvgWeightedWatts !== null);
    const showPaceCard = isRunning && !!(win.avgRunMph || win.prevAvgRunMph);
    const showEfCard = (win.avgEfficiency !== null || win.prevAvgEfficiency !== null);

    return (
        <div className="bg-gray-50 border border-gray-200/70 rounded-2xl p-4 space-y-3.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 text-indigo-600" />
                    <h3 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Recent Trend &amp; Momentum</h3>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${meta.cls}`}>
                        {meta.label}
                    </span>
                </div>
                <div className="inline-flex p-0.5 bg-gray-200/70 rounded-lg text-[11px]" role="group" aria-label="Trend window">
                    {([
                        { key: 'd7', label: '7d' },
                        { key: 'd14', label: '14d' },
                        { key: 'd28', label: '28d' },
                    ] as const).map(opt => (
                        <button
                            key={opt.key}
                            type="button"
                            onClick={() => setWindowKey(opt.key)}
                            className={`px-2 py-0.5 rounded-md font-semibold transition-colors ${
                                windowKey === opt.key ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>
            </div>

            {/* Rolling window comparison vs immediately prior window */}
            <div className={`grid grid-cols-2 ${showNpCard || showPaceCard || showEfCard ? 'sm:grid-cols-3' : 'sm:grid-cols-4'} gap-2.5`}>
                <div className="bg-white rounded-xl p-3 border border-gray-100">
                    <div className="flex items-center justify-between gap-1">
                        <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider truncate">
                            {isRunning ? 'Moving Time' : 'Saddle Time'}
                        </span>
                        <TrendDeltaBadge current={win.hours} previous={win.prevHours} />
                    </div>
                    <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                        {win.hours > 0 ? formatDuration(win.hours) : '0m'}
                    </div>
                    <div className="text-[10px] text-gray-400 tabular-nums">
                        vs {win.prevHours > 0 ? formatDuration(win.prevHours) : '0m'} prior {win.days}d
                    </div>
                </div>

                <div className="bg-white rounded-xl p-3 border border-gray-100">
                    <div className="flex items-center justify-between gap-1">
                        <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Distance</span>
                        <TrendDeltaBadge current={win.miles} previous={win.prevMiles} />
                    </div>
                    <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                        {dist(win.miles).toLocaleString(undefined, { maximumFractionDigits: win.miles < 100 ? 1 : 0 })} {dUnit}
                    </div>
                    <div className="text-[10px] text-gray-400 tabular-nums">
                        vs {dist(win.prevMiles).toLocaleString(undefined, { maximumFractionDigits: win.prevMiles < 100 ? 1 : 0 })} {dUnit}
                    </div>
                </div>

                <div className="bg-white rounded-xl p-3 border border-gray-100">
                    <div className="flex items-center justify-between gap-1">
                        <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Climbed</span>
                        <TrendDeltaBadge current={win.elevationFeet} previous={win.prevElevationFeet} />
                    </div>
                    <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                        {Math.round(elev(win.elevationFeet)).toLocaleString()} {eUnit}
                    </div>
                    <div className="text-[10px] text-gray-400 tabular-nums">
                        vs {Math.round(elev(win.prevElevationFeet)).toLocaleString()} {eUnit}
                    </div>
                </div>

                <div className="bg-white rounded-xl p-3 border border-gray-100">
                    <div className="flex items-center justify-between gap-1">
                        <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Consistency</span>
                        <TrendDeltaBadge current={win.activeDays} previous={win.prevActiveDays} />
                    </div>
                    <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                        {win.activeDays}/{win.days} <span className="text-xs font-medium text-gray-400">days</span>
                    </div>
                    <div className="text-[10px] text-gray-400 tabular-nums">
                        {win.rides} {activityNounPlural} (vs {win.prevActiveDays}d prior)
                    </div>
                </div>

                {showNpCard && (
                    <div className="bg-white rounded-xl p-3 border border-gray-100">
                        <div className="flex items-center justify-between gap-1">
                            <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                <span>Avg NP</span>
                                <MetricInfoTip label="What is Normalized Power?" text={METRIC_HELP.np} />
                            </span>
                            <TrendDeltaBadge current={win.avgWeightedWatts ?? 0} previous={win.prevAvgWeightedWatts ?? 0} />
                        </div>
                        <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                            {win.avgWeightedWatts !== null ? `${Math.round(win.avgWeightedWatts)} W` : '—'}
                        </div>
                        <div className="text-[10px] text-gray-400 tabular-nums">
                            {win.prevAvgWeightedWatts !== null ? `vs ${Math.round(win.prevAvgWeightedWatts)} W prior` : 'No prior PM data'}
                        </div>
                    </div>
                )}

                {showPaceCard && (
                    <div className="bg-white rounded-xl p-3 border border-gray-100">
                        <div className="flex items-center justify-between gap-1">
                            <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Run Pace</span>
                            {/* Compared as speed, so faster reads as up. */}
                            <TrendDeltaBadge current={win.avgRunMph ?? 0} previous={win.prevAvgRunMph ?? 0} />
                        </div>
                        <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                            {win.avgRunMph ? `${formatPace(win.avgRunMph, units)} ${paceUnit(units)}` : '—'}
                        </div>
                        <div className="text-[10px] text-gray-400 tabular-nums">
                            {win.prevAvgRunMph ? `vs ${formatPace(win.prevAvgRunMph, units)} prior` : 'No prior runs'}
                        </div>
                    </div>
                )}

                {showEfCard && (
                    <div className="bg-white rounded-xl p-3 border border-gray-100">
                        <div className="flex items-center justify-between gap-1">
                            <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                <span>Efficiency (EF)</span>
                                <MetricInfoTip label={isRunning ? 'What is Running Efficiency?' : 'What is Aerobic Efficiency?'} text={efHelp} align="right" />
                            </span>
                            <TrendDeltaBadge current={win.avgEfficiency ?? 0} previous={win.prevAvgEfficiency ?? 0} />
                        </div>
                        <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">
                            {win.avgEfficiency !== null ? `${ef(win.avgEfficiency).toFixed(2)}` : '—'}
                            {win.avgEfficiency !== null && <span className="text-xs font-medium text-gray-400 ml-1">{efUnit}</span>}
                        </div>
                        <div className="text-[10px] text-gray-400 tabular-nums">
                            {win.prevAvgEfficiency !== null ? `vs ${ef(win.prevAvgEfficiency).toFixed(2)} prior` : 'No prior EF data'}
                        </div>
                    </div>
                )}
            </div>

            {/* 12-week weekly bars + 4-week rolling average trendline */}
            {chartData.length > 0 && (
                <div className="bg-white border border-gray-100 rounded-xl p-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                        <div className="flex items-center gap-2">
                            <span className="text-[11px] font-semibold text-gray-700">12-Week Trend</span>
                            {(effectiveChartMode === 'hours' || effectiveChartMode === 'miles') && (
                                <span className="text-[10px] text-gray-400">bars = weekly · line = 4-wk avg</span>
                            )}
                        </div>
                        <div className="inline-flex p-0.5 bg-gray-100 rounded-lg text-[10px]" role="group" aria-label="12-week chart metric">
                            {([
                                { id: 'hours', label: 'Hours', show: true, tip: 'Weekly moving hours + 4-week rolling average' },
                                { id: 'miles', label: units === 'metric' ? 'km' : 'Miles', show: true, tip: 'Weekly distance + 4-week rolling average' },
                                { id: 'np', label: 'NP (W)', show: hasWeeklyNp, tip: METRIC_HELP.np },
                                { id: 'pace', label: 'Pace', show: hasWeeklyPace, tip: 'Weekly average pace of your runs. Higher on the chart is faster.' },
                                { id: 'ef', label: 'EF', show: hasWeeklyEf, tip: efHelp },
                            ] as const).filter(m => m.show).map(m => (
                                <button
                                    key={m.id}
                                    type="button"
                                    title={m.tip}
                                    onClick={() => setChartMode(m.id)}
                                    className={`px-2 py-0.5 rounded font-semibold transition-colors ${
                                        effectiveChartMode === m.id ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-500 hover:text-gray-800'
                                    }`}
                                >
                                    {m.label}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="h-36">
                        <ResponsiveContainer width="100%" height="100%">
                            <ComposedChart data={chartData} margin={{ top: 6, right: 10, left: 0, bottom: 0 }}>
                                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={hex('border', 'gray-200')} />
                                <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} interval={1} />
                                <YAxis
                                    tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} width={34}
                                    {...(effectiveChartMode === 'pace' ? { reversed: true, domain: ['dataMin - 0.25', 'dataMax + 0.25'], tickFormatter: (v: number) => formatPaceMinutes(v) } : {})}
                                />
                                <Tooltip
                                    contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #E5E7EB' }}
                                    formatter={(value, name) => {
                                        const v = Number(value ?? 0);
                                        if (effectiveChartMode === 'hours') return [`${v.toFixed(1)} h`, name === 'rollingHours' ? '4-wk avg' : 'Week'];
                                        if (effectiveChartMode === 'miles') return [`${v.toFixed(1)} ${dUnit}`, name === 'rollingMiles' ? '4-wk avg' : 'Week'];
                                        if (effectiveChartMode === 'np') return [`${Math.round(v)} W`, 'Avg NP'];
                                        if (effectiveChartMode === 'pace') return [`${formatPaceMinutes(v)} ${paceUnit(units)}`, 'Avg pace'];
                                        return [`${v.toFixed(2)} ${efUnit}`, 'Efficiency'];
                                    }}
                                />
                                {effectiveChartMode === 'hours' && (
                                    <>
                                        <Bar dataKey="hours" fill={hex('bg', 'indigo-300')} radius={[4, 4, 0, 0]} />
                                        <Line type="monotone" dataKey="rollingHours" stroke={hex('text', 'indigo-600')} strokeWidth={2.5} dot={{ r: 2.5, fill: hex('text', 'indigo-600'), strokeWidth: 0 }} />
                                    </>
                                )}
                                {effectiveChartMode === 'miles' && (
                                    <>
                                        <Bar dataKey="miles" fill={hex('bg', 'sky-300')} radius={[4, 4, 0, 0]} />
                                        <Line type="monotone" dataKey="rollingMiles" stroke={hex('text', 'sky-600')} strokeWidth={2.5} dot={{ r: 2.5, fill: hex('text', 'sky-600'), strokeWidth: 0 }} />
                                    </>
                                )}
                                {effectiveChartMode === 'np' && (
                                    <Line type="monotone" dataKey="np" stroke={hex('text', 'amber-600')} strokeWidth={2.5} connectNulls dot={{ r: 3, fill: hex('text', 'amber-600'), strokeWidth: 0 }} />
                                )}
                                {effectiveChartMode === 'pace' && (
                                    <Line type="monotone" dataKey="pace" stroke={hex('text', 'violet-600')} strokeWidth={2.5} connectNulls dot={{ r: 3, fill: hex('text', 'violet-600'), strokeWidth: 0 }} />
                                )}
                                {effectiveChartMode === 'ef' && (
                                    <Line type="monotone" dataKey="ef" stroke={hex('text', 'emerald-600')} strokeWidth={2.5} connectNulls dot={{ r: 3, fill: hex('text', 'emerald-600'), strokeWidth: 0 }} />
                                )}
                            </ComposedChart>
                        </ResponsiveContainer>
                    </div>
                </div>
            )}
        </div>
    );
}
