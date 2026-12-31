'use client';

import { useMemo } from 'react';
import { Activity, TrendingUp, TrendingDown } from 'lucide-react';
import {
    ComposedChart, Bar, Line, Area, XAxis, YAxis, CartesianGrid, Tooltip,
    ReferenceLine, ResponsiveContainer,
} from 'recharts';
import { MetricInfoTip, METRIC_HELP } from './MetricInfoTip';
import { useThemedHex } from './ThemeContext';
import type { DailyEffortEntry } from '@/lib/statsInsights';
import { computeTrainingLoad, type FormZoneKey } from '@/lib/trainingLoad';

interface TrainingLoadCardProps {
    dailyEffort: DailyEffortEntry[];
    ftpWatts: number | null;
    ftpSource: 'strava' | 'garmin' | null;
    maxHr: number | null;
    restingHr: number | null;
    thresholdMph?: number | null;
    activityMode?: 'cycling' | 'running';
}

const ZONE_STYLES: Record<FormZoneKey, { badge: string; value: string }> = {
    transition: { badge: 'bg-sky-100 text-sky-800', value: 'text-sky-700' },
    fresh: { badge: 'bg-emerald-100 text-emerald-800', value: 'text-emerald-700' },
    neutral: { badge: 'bg-blue-100 text-blue-800', value: 'text-blue-700' },
    optimal: { badge: 'bg-amber-100 text-amber-800', value: 'text-amber-700' },
    overreaching: { badge: 'bg-rose-100 text-rose-800', value: 'text-rose-700' },
};

function formatShortDate(ymd: string): string {
    const [y, m, d] = ymd.split('-').map(Number);
    if (!y || !m || !d) return ymd;
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    });
}

export function TrainingLoadCard({
    dailyEffort,
    ftpWatts,
    ftpSource,
    maxHr,
    restingHr,
    thresholdMph = null,
    activityMode = 'cycling',
}: TrainingLoadCardProps) {
    const hex = useThemedHex();
    const summary = useMemo(
        () => computeTrainingLoad(dailyEffort, { ftpWatts, maxHr, restingHr, thresholdMph }),
        [dailyEffort, ftpWatts, maxHr, restingHr, thresholdMph],
    );

    if (!summary) return null;

    const zoneStyle = ZONE_STYLES[summary.zone.key];
    const loadDeltaPct = summary.prevLoad7d > 0
        ? Math.round(((summary.load7d - summary.prevLoad7d) / summary.prevLoad7d) * 100)
        : null;

    const sourceLabel = summary.primarySource === 'power' && ftpWatts
        ? `${ftpWatts} W FTP${ftpSource === 'garmin' ? ' (Garmin)' : ftpSource === 'strava' ? ' (Strava)' : ''}${summary.hasHrFallback ? ' + HR fallback' : ''}`
        : summary.primarySource === 'hr'
            ? 'Heart rate load'
            : summary.primarySource === 'pace'
                ? 'Pace load'
                : 'Duration estimate';

    return (
        <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                    <Activity className="w-4 h-4 text-indigo-600" />
                    <h4 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Training Load &amp; Fitness</h4>
                    <span className="text-[11px] text-gray-400">· 90 days</span>
                </div>
                <span className="text-[11px] text-gray-400">{sourceLabel}</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="bg-white border border-gray-100 rounded-xl p-3">
                    <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                        <span>7d Load</span>
                        <MetricInfoTip label="What is Training Load?" text={activityMode === 'running' ? METRIC_HELP.runTrainingLoad : METRIC_HELP.trainingLoad} align="left" />
                    </div>
                    <div className="flex items-baseline gap-1.5 mt-0.5">
                        <span className="text-lg font-black text-gray-900 tabular-nums">{summary.load7d}</span>
                        {loadDeltaPct !== null && (
                            <span className={`inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full tabular-nums ${loadDeltaPct >= 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                                {loadDeltaPct >= 0 ? <TrendingUp className="w-2.5 h-2.5" /> : <TrendingDown className="w-2.5 h-2.5" />}
                                {loadDeltaPct >= 0 ? '+' : ''}{loadDeltaPct}%
                            </span>
                        )}
                    </div>
                    <div className="text-[10px] text-gray-400 tabular-nums">
                        {summary.load28d.toLocaleString()} last 28d
                    </div>
                </div>

                <div className="bg-white border border-gray-100 rounded-xl p-3">
                    <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                        <span>Fitness (42d)</span>
                        <MetricInfoTip label="What is Fitness?" text={METRIC_HELP.fitness} />
                    </div>
                    <div className="text-lg font-black text-indigo-700 mt-0.5 tabular-nums">
                        {Math.round(summary.fitness)}
                    </div>
                    <div className="text-[10px] text-gray-400 tabular-nums">
                        {summary.rampRate7d >= 0 ? '+' : ''}{summary.rampRate7d.toFixed(1)}/wk ramp
                    </div>
                </div>

                <div className="bg-white border border-gray-100 rounded-xl p-3">
                    <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                        <span>Fatigue (7d)</span>
                        <MetricInfoTip label="What is Fatigue?" text={METRIC_HELP.fatigue} />
                    </div>
                    <div className="text-lg font-black text-rose-600 mt-0.5 tabular-nums">
                        {Math.round(summary.fatigue)}
                    </div>
                    <div className="text-[10px] text-gray-400">Short-term strain</div>
                </div>

                <div className="bg-white border border-gray-100 rounded-xl p-3">
                    <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                        <span>Form</span>
                        <MetricInfoTip label="What is Form?" text={METRIC_HELP.form} align="right" />
                    </div>
                    <div className={`text-lg font-black mt-0.5 tabular-nums ${zoneStyle.value}`}>
                        {summary.form > 0 ? '+' : ''}{Math.round(summary.form)}
                    </div>
                    <span
                        title={summary.zone.description}
                        className={`inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded-full mt-0.5 ${zoneStyle.badge}`}
                    >
                        {summary.zone.label}
                    </span>
                </div>
            </div>

            <div className="bg-white border border-gray-100 rounded-xl p-3">
                <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                    <span className="text-[11px] font-semibold text-gray-600">Fitness · Fatigue · Form</span>
                    <div className="flex items-center gap-3 text-[10px] text-gray-500">
                        <span className="inline-flex items-center gap-1"><span className="w-2.5 h-0.5 bg-current text-indigo-600 rounded" />Fitness</span>
                        <span className="inline-flex items-center gap-1"><span className="w-2.5 h-0.5 bg-rose-500 rounded" />Fatigue</span>
                        <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2 bg-emerald-400/50 border border-emerald-500 rounded-sm" />Form</span>
                        <span className="inline-flex items-center gap-1"><span className="w-2 h-2 bg-indigo-200 rounded-sm" />Daily Load</span>
                    </div>
                </div>
                <div className="h-48 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                        <ComposedChart data={summary.series} margin={{ top: 6, right: 6, left: -18, bottom: 0 }}>
                            <CartesianGrid strokeDasharray="3 3" stroke={hex('border', 'gray-100')} />
                            <XAxis
                                dataKey="date"
                                tickFormatter={formatShortDate}
                                tick={{ fontSize: 10, fill: '#9ca3af' }}
                                minTickGap={24}
                            />
                            <YAxis
                                yAxisId="load"
                                tick={{ fontSize: 10, fill: '#9ca3af' }}
                                width={42}
                            />
                            <YAxis
                                yAxisId="form"
                                orientation="right"
                                tick={{ fontSize: 10, fill: '#9ca3af' }}
                                width={34}
                            />
                            <Tooltip
                                labelFormatter={v => formatShortDate(String(v))}
                                formatter={(value: unknown, name: unknown) => {
                                    const num = typeof value === 'number' ? value : Number(value);
                                    const label = String(name);
                                    if (label === 'Form') return [`${num > 0 ? '+' : ''}${num.toFixed(1)}`, label];
                                    return [num.toFixed(1), label];
                                }}
                                contentStyle={{
                                    borderRadius: '0.75rem',
                                    border: '1px solid #e5e7eb',
                                    fontSize: '11px',
                                }}
                            />
                            <ReferenceLine yAxisId="form" y={0} stroke={hex('border', 'gray-300')} strokeDasharray="3 3" />
                            <Bar
                                yAxisId="load"
                                dataKey="load"
                                name="Daily Load"
                                fill={hex('bg', 'indigo-200')}
                                opacity={0.6}
                                radius={[2, 2, 0, 0]}
                                barSize={4}
                            />
                            <Area
                                yAxisId="form"
                                type="monotone"
                                dataKey="form"
                                name="Form"
                                stroke="#10b981"
                                fill="#10b981"
                                fillOpacity={0.12}
                                strokeWidth={1.5}
                                dot={false}
                            />
                            <Line
                                yAxisId="load"
                                type="monotone"
                                dataKey="fitness"
                                name="Fitness"
                                stroke={hex('text', 'indigo-600')}
                                strokeWidth={2}
                                dot={false}
                            />
                            <Line
                                yAxisId="load"
                                type="monotone"
                                dataKey="fatigue"
                                name="Fatigue"
                                stroke="#f43f5e"
                                strokeWidth={1.5}
                                strokeDasharray="4 2"
                                dot={false}
                            />
                        </ComposedChart>
                    </ResponsiveContainer>
                </div>
            </div>
        </div>
    );
}
