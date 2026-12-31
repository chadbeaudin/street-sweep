'use client';

import { Timer } from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useUnits } from './UnitsContext';
import { useThemedHex } from './ThemeContext';
import { ActivityLink } from './ActivityLink';
import { MetricInfoTip, METRIC_HELP } from './MetricInfoTip';
import { RACE_DISTANCES, formatPace, formatPaceMinutes, formatRaceTime, paceFromMph, paceUnit, predictRaceSeconds, type RunInsights } from '@/lib/running';

const METERS_PER_MILE = 1609.344;

function monthLabel(ym: string): string {
    const [y, m] = ym.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1)).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

// Where cycling has power and FTP, running has pace, race times and threshold pace (#389).
export function RunningPaceCard({ running }: { running: RunInsights }) {
    const { units } = useUnits();
    const hex = useThemedHex();
    const { fitness, peakThresholdMph, monthlyThreshold } = running;
    const unit = paceUnit(units);
    const tiles = [
        ...(fitness ? [
            { label: 'Threshold Pace', value: formatPace(fitness.thresholdMph, units), unit, sub: 'Estimate, last 90 days', help: true, activity: fitness.activity },
            { label: 'Est. VO2 Max', value: fitness.vo2Max.toFixed(1), unit: '', sub: 'From your best recent run', activity: fitness.activity },
        ] : []),
        ...(peakThresholdMph ? [{ label: 'Peak Threshold', value: formatPace(peakThresholdMph, units), unit, sub: 'Best of any month' }] : []),
    ];
    const races = RACE_DISTANCES.map(race => ({
        ...race,
        best: running.bests.find(b => b.key === race.key),
        predicted: fitness ? predictRaceSeconds(fitness.vo2Max, race.meters) : null,
    })).filter(r => r.best || r.predicted !== null);
    const chartData = monthlyThreshold.map(p => ({ label: monthLabel(p.month), pace: paceFromMph(p.mph, units) }));

    return (
        <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 space-y-3">
            <div className="flex items-center gap-2">
                <Timer className="w-4 h-4 text-violet-500" />
                <h4 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Pace &amp; Race Times</h4>
                <span className="text-[11px] text-gray-400">· {running.runs.toLocaleString()} {running.runs === 1 ? 'run' : 'runs'}</span>
            </div>

            {tiles.length > 0 && <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {tiles.map(t => (
                    <div key={t.label} className="bg-white border border-gray-100 rounded-xl p-3">
                        <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                            <span>{t.label}</span>
                            {'help' in t && <MetricInfoTip label="What is Threshold Pace?" text={METRIC_HELP.thresholdPace} />}
                        </div>
                        <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                            <ActivityLink activity={'activity' in t ? t.activity : undefined}>
                                {t.value}{t.unit && <span className="text-xs font-semibold text-gray-400 ml-1">{t.unit}</span>}
                            </ActivityLink>
                        </div>
                        <div className="text-[10px] text-gray-400 tabular-nums">{t.sub}</div>
                    </div>
                ))}
            </div>}

            {races.length > 0 && (
                <div className="bg-white border border-gray-100 rounded-xl overflow-x-auto">
                    <table className="w-full text-xs tabular-nums">
                        <thead className="border-b border-gray-100 text-[10px] font-semibold text-gray-500 uppercase tracking-wider">
                            <tr>
                                <th scope="col" className="text-left px-3 py-2">
                                    <span className="inline-flex items-center gap-1">Distance <MetricInfoTip label="How are race times worked out?" text={METRIC_HELP.raceBests} align="left" /></span>
                                </th>
                                <th scope="col" className="text-right px-3 py-2">Your best</th>
                                <th scope="col" className="hidden sm:table-cell text-right px-3 py-2">Pace</th>
                                {fitness && <th scope="col" className="text-right px-3 py-2">Predicted now</th>}
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50">
                            {races.map(({ key, label, meters, best, predicted }) => (
                                <tr key={key}>
                                    <th scope="row" className="text-left px-3 py-2 font-semibold text-gray-800 whitespace-nowrap">{label}</th>
                                    <td className="text-right px-3 py-2 font-bold text-gray-900">
                                        {best ? <ActivityLink activity={best.activity}>{formatRaceTime(best.seconds)}</ActivityLink> : <span className="text-gray-300">—</span>}
                                    </td>
                                    <td className="hidden sm:table-cell text-right px-3 py-2 text-gray-600 whitespace-nowrap">
                                        {best ? `${formatPace(meters / METERS_PER_MILE / (best.seconds / 3600), units)} ${unit}` : <span className="text-gray-300">—</span>}
                                    </td>
                                    {fitness && <td className="text-right px-3 py-2 text-gray-600">{formatRaceTime(predicted!)}</td>}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {chartData.length >= 2 && (
                <div className="pt-2 border-t border-gray-200/70">
                    <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="text-[11px] font-semibold text-gray-700">Threshold Pace Progression ({unit})</span>
                        <span className="text-[10px] text-gray-400">higher = faster</span>
                    </div>
                    <div className="h-36">
                        <ResponsiveContainer width="100%" height="100%">
                            <LineChart data={chartData} margin={{ top: 6, right: 12, left: 0, bottom: 0 }}>
                                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={hex('border', 'gray-200')} />
                                <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} />
                                <YAxis reversed tick={{ fontSize: 10, fill: '#9CA3AF' }} tickFormatter={v => formatPaceMinutes(Number(v))} axisLine={false} tickLine={false} width={38} domain={['dataMin - 0.25', 'dataMax + 0.25']} />
                                <Tooltip
                                    formatter={value => [`${formatPaceMinutes(Number(value ?? 0))} ${unit}`, 'Threshold pace']}
                                    contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #E5E7EB' }}
                                />
                                <Line type="monotone" dataKey="pace" stroke={hex('text', 'violet-600')} strokeWidth={2.5} dot={{ r: 3, fill: hex('text', 'violet-600'), strokeWidth: 0 }} activeDot={{ r: 5 }} />
                            </LineChart>
                        </ResponsiveContainer>
                    </div>
                </div>
            )}
        </div>
    );
}
