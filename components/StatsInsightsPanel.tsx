'use client';

import { useState } from 'react';
import {
    Clock, Route, Mountain, Award, Flame, Compass, TrendingUp, TrendingDown,
    Zap, Calendar, Globe, Map as MapIcon, Landmark, Building2, MapPin,
    ChevronDown, ChevronRight, X, Loader2, Gauge, Timer, Bike, Heart, Activity, Scale, Info, Trophy, Footprints,
} from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useUnits } from './UnitsContext';
import { useThemedHex } from './ThemeContext';
import { StatsBarChart } from './StatsBarChart';
import { StatsTimelinePanel, type RangeStep } from './StatsTimelinePanel';
import { formatShortRange, monthRange } from '@/lib/statsTimeline';
import { RecentTrendCard } from './RecentTrendCard';
import { LeaderboardPanel } from './LeaderboardPanel';
import { TrainingLoadCard } from './TrainingLoadCard';
import { ActivityLink } from './ActivityLink';
import { RunningPaceCard } from './RunningPaceCard';
import { MetricInfoTip, METRIC_HELP } from './MetricInfoTip';
import { distanceFromMiles, distanceUnit, elevationFromFeet, elevationUnit } from '@/lib/units';
import { formatDuration, formatHours } from '@/lib/stats';
import { formatPace, paceUnit, strideFromMeters, strideUnit, type RunTypeBreakdown } from '@/lib/running';
import type { ActivityRef, RiderInsights } from '@/lib/statsInsights';
import { computeWattsPerKg, kgToLbs, resolveEffectiveFtp, type ClientBiometrics } from '@/lib/garminBiometrics';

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
interface BikingGeographies {
    countries: string[];
    states: { name: string; country: string }[];
    counties: { name: string; state: string; country: string }[];
    cities: { name: string; county: string | null; state: string; country: string }[];
}

export interface InsightsStatsData {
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
    rideTypeBreakdown?: Record<'mountain' | 'roadGravel', RideTypeTotals> & {
        perYear?: { year: number; mountainMiles: number; roadGravelMiles: number; mountainHours?: number; roadGravelHours?: number }[];
    };
    runTypeBreakdown?: RunTypeBreakdown;
    split?: { irl: ActivityTotals; virtual: ActivityTotals };
    cities?: CityStats[];
    bikingStats?: BikingGeographies;
    insights?: RiderInsights;
    refreshing?: boolean;
}

export interface InsightsFtpReading {
    value: number;
    date: string;
    activityId: string;
}

interface StatsInsightsPanelProps {
    stats: InsightsStatsData;
    ftpReadings: InsightsFtpReading[] | null;
    biometrics?: ClientBiometrics | null;
    canEditBiometrics?: boolean;
    onOpenBiometrics?: () => void;
    activityMode: 'cycling' | 'running';
    onSelectYear: (year: number) => void;
}

type InsightsTab = 'overview' | 'effort' | 'timeline' | 'exploration' | 'leaderboard';
type GeoKey = 'countries' | 'states' | 'counties' | 'cities';
interface DrillStep { level: GeoKey; label: string; country?: string; state?: string; county?: string }

const CHILD_LEVEL: Record<GeoKey, GeoKey | null> = { countries: 'states', states: 'counties', counties: 'cities', cities: null };

const GEO_TILES: { key: GeoKey; label: string; Icon: typeof Globe; accent: string; ring: string; text: string; iconColor: string }[] = [
    { key: 'countries', label: 'Countries', Icon: Globe, accent: 'bg-emerald-50 border-emerald-100 hover:bg-emerald-100/70', ring: 'ring-emerald-400 bg-emerald-100/70', text: 'text-emerald-900', iconColor: 'text-emerald-500' },
    { key: 'states', label: 'States', Icon: MapIcon, accent: 'bg-teal-50 border-teal-100 hover:bg-teal-100/70', ring: 'ring-teal-400 bg-teal-100/70', text: 'text-teal-900', iconColor: 'text-teal-500' },
    { key: 'counties', label: 'Counties', Icon: Landmark, accent: 'bg-cyan-50 border-cyan-100 hover:bg-cyan-100/70', ring: 'ring-cyan-400 bg-cyan-100/70', text: 'text-cyan-900', iconColor: 'text-cyan-500' },
    { key: 'cities', label: 'Cities', Icon: Building2, accent: 'bg-sky-50 border-sky-100 hover:bg-sky-100/70', ring: 'ring-sky-400 bg-sky-100/70', text: 'text-sky-900', iconColor: 'text-sky-500' },
];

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

function formatMonthLabel(ym: string): string {
    const [y, m] = ym.split('-').map(Number);
    if (!y || !m) return ym;
    return new Date(Date.UTC(y, m - 1)).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function formatDaysAgo(dateIso: string): string {
    const days = Math.floor((Date.now() - new Date(dateIso).getTime()) / (24 * 60 * 60 * 1000));
    if (days <= 0) return 'today';
    if (days === 1) return '1 day ago';
    return `${days} days ago`;
}

function DeltaBadge({ current, previous }: { current: number; previous: number }) {
    if (previous <= 0) {
        return current > 0
            ? <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700">New</span>
            : <span className="text-[10px] text-gray-400">—</span>;
    }
    const pct = Math.round(((current - previous) / previous) * 100);
    const up = pct >= 0;
    const Icon = up ? TrendingUp : TrendingDown;
    return (
        <span className={`inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full tabular-nums ${up ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
            <Icon className="w-2.5 h-2.5" />
            {up ? '+' : ''}{pct}%
        </span>
    );
}

function MiniBarChart({
    title,
    subtitle,
    items,
    barColor,
    peakColor,
    formatValue,
}: {
    title: string;
    subtitle: string;
    items: { label: string; value: number; detail: string }[];
    barColor: string;
    peakColor: string;
    formatValue: (v: number) => string;
}) {
    const [hovered, setHovered] = useState<number | null>(null);
    const maxVal = Math.max(...items.map(i => i.value), 0.001);
    const peakIdx = items.reduce((best, it, idx) => (it.value > items[best].value ? idx : best), 0);

    return (
        <div className="bg-gray-50 border border-gray-100 rounded-xl p-4">
            <div className="flex items-baseline justify-between gap-2 mb-3">
                <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wider">{title}</h4>
                <span className="text-[11px] text-gray-400">{subtitle}</span>
            </div>
            <div className="flex items-end gap-1.5 h-28">
                {items.map((item, idx) => {
                    const pct = item.value > 0 ? Math.max(6, (item.value / maxVal) * 100) : 0;
                    const isPeak = idx === peakIdx && item.value > 0;
                    const align = idx < 2 ? 'left-0' : idx > items.length - 3 ? 'right-0' : 'left-1/2 -translate-x-1/2';
                    return (
                        <div
                            key={`${item.label}-${idx}`}
                            className="relative flex-1 flex flex-col items-center gap-1.5 h-full justify-end min-w-0"
                            onMouseEnter={() => setHovered(idx)}
                            onMouseLeave={() => setHovered(null)}
                        >
                            {hovered === idx && (
                                <div role="tooltip" className={`absolute bottom-full mb-1 z-20 ${align} whitespace-nowrap rounded-lg bg-gray-900 text-white text-[11px] px-2.5 py-1.5 shadow-lg pointer-events-none`}>
                                    <div className="font-semibold">{item.label}</div>
                                    <div className="tabular-nums text-gray-200">{formatValue(item.value)}</div>
                                    <div className="tabular-nums text-gray-400 text-[10px]">{item.detail}</div>
                                </div>
                            )}
                            <div className="w-full flex-1 flex items-end">
                                {pct > 0 && (
                                    <div
                                        className={`w-full rounded-t-md transition-all ${isPeak ? peakColor : barColor}`}
                                        style={{ height: `${pct}%` }}
                                    />
                                )}
                            </div>
                            <span className={`text-[10px] tabular-nums leading-none ${isPeak ? 'font-bold text-gray-900' : 'text-gray-500'}`}>
                                {item.label}
                            </span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export function StatsInsightsPanel({ stats, ftpReadings, biometrics, canEditBiometrics, onOpenBiometrics, activityMode, onSelectYear }: StatsInsightsPanelProps) {
    const { units } = useUnits();
    const hex = useThemedHex();
    const [tab, setTab] = useState<InsightsTab>('overview');
    const [timelineRange, setTimelineRange] = useState<RangeStep | null>(null);
    const [drill, setDrill] = useState<DrillStep[]>([]);
    const [showEddingtonHelp, setShowEddingtonHelp] = useState(false);
    const [eddingtonBasis, setEddingtonBasis] = useState<'distance' | 'minutes' | 'elevation'>('distance');

    const isRunning = activityMode === 'running';
    const activityNoun = isRunning ? 'run' : 'ride';
    const activityNounPlural = isRunning ? 'runs' : 'rides';
    const saddleLabel = isRunning ? 'Time Moving' : 'Time in the Saddle';

    const dist = (miles: number) => distanceFromMiles(miles, units);
    const elev = (feet: number) => elevationFromFeet(feet, units);
    const dUnit = distanceUnit(units);
    const eUnit = elevationUnit(units);
    const speedUnit = units === 'metric' ? 'km/h' : 'mph';

    const insights = stats.insights;
    const totalHours = stats.totalHours ?? 0;
    const totalMiles = stats.totalDistanceMiles ?? 0;
    const totalElevFeet = stats.totalElevationFeet ?? 0;
    const irlHours = stats.split?.irl.hours ?? totalHours;
    const virtualHours = stats.split?.virtual.hours ?? 0;
    const irlHourPct = totalHours > 0 ? Math.min(100, (irlHours / totalHours) * 100) : 100;
    const irlMiles = stats.split?.irl.distanceMiles ?? totalMiles;
    const virtualMiles = stats.split?.virtual.distanceMiles ?? 0;
    const irlMilePct = totalMiles > 0 ? Math.min(100, (irlMiles / totalMiles) * 100) : 100;
    const irlElevFeet = stats.split?.irl.elevationFeet ?? totalElevFeet;
    const virtualElevFeet = stats.split?.virtual.elevationFeet ?? 0;
    const irlElevPct = totalElevFeet > 0 ? Math.min(100, (irlElevFeet / totalElevFeet) * 100) : 100;
    const formatCompact = (n: number) => n >= 1_000_000
        ? `${(n / 1_000_000).toFixed(2)}M`
        : n >= 10_000
            ? `${Math.round(n / 1_000)}k`
            : Math.round(n).toLocaleString();
    const saddleDays = totalHours / 24;
    // Runs are short enough that whole hours would round some away.
    const shareHours = (hours: number) => isRunning && hours < 10 ? formatDuration(hours) : formatHours(hours);

    const hasMinutesEddington = !!insights?.eddington.minutes;
    const elevationEddington = insights
        ? (units === 'metric' ? insights.eddington.elevationMeters100 : insights.eddington.elevationFeet100)
        : undefined;
    const hasElevationEddington = !!elevationEddington;
    const effectiveEddingtonBasis: 'distance' | 'minutes' | 'elevation' =
        eddingtonBasis === 'minutes' && hasMinutesEddington
            ? 'minutes'
            : eddingtonBasis === 'elevation' && hasElevationEddington
                ? 'elevation'
                : 'distance';
    const eddington = insights
        ? (effectiveEddingtonBasis === 'minutes'
            ? insights.eddington.minutes!
            : effectiveEddingtonBasis === 'elevation'
                ? elevationEddington!
                : (units === 'metric' ? insights.eddington.km : insights.eddington.miles))
        : null;
    const eddingtonUnit = effectiveEddingtonBasis === 'minutes'
        ? 'min'
        : effectiveEddingtonBasis === 'elevation'
            ? `×100 ${eUnit}`
            : dUnit;
    const eddingtonThreshold = (n: number, plus = false) => effectiveEddingtonBasis === 'elevation'
        ? `${(n * 100).toLocaleString()}${plus ? '+' : ''} ${eUnit}`
        : `${n}${plus ? '+' : ''} ${eddingtonUnit}`;
    const everests = insights?.everests ?? (totalElevFeet / 29029);
    const avgSpeedDisplay = insights
        ? dist(insights.avgSpeedMph)
        : (totalHours > 0 ? dist(totalMiles / totalHours) : 0);
    const avgRunMph = insights?.running?.avgMph ?? 0;
    const climbRateDisplay = insights
        ? (units === 'metric' ? elev(insights.climbingRateFtPerMi) / 1.609344 : insights.climbingRateFtPerMi)
        : (totalMiles > 0 ? elev(totalElevFeet) / dist(totalMiles) : 0);

    const tabs: { id: InsightsTab; label: string; Icon: typeof Clock }[] = [
        { id: 'overview', label: 'Overview', Icon: Flame },
        { id: 'effort', label: isRunning ? 'Time & Effort' : 'Saddle & Effort', Icon: Clock },
        { id: 'timeline', label: 'Timeline', Icon: Calendar },
        { id: 'exploration', label: 'Exploration', Icon: Compass },
        { id: 'leaderboard', label: 'Leaderboard', Icon: Trophy },
    ];

    const years = (() => {
        if (!stats.ridesPerYear) return [];
        const outdoorByYear = new Map(stats.ridesPerYear.map(y => [y.year, y]));
        const virtualByYear = new Map((stats.virtualPerYear ?? []).map(y => [y.year, y]));
        return [...new Set([...outdoorByYear.keys(), ...virtualByYear.keys()])].sort((a, b) => a - b);
    })();

    return (
        <div className="space-y-5">
            {/* Tab Navigation */}
            <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="inline-flex max-w-full overflow-x-auto p-1 bg-gray-100 rounded-xl border border-gray-200/80" role="tablist" aria-label="Stats sections">
                    {tabs.map(({ id, label, Icon }) => {
                        const active = tab === id;
                        return (
                            <button
                                key={id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => { if (id === 'timeline') setTimelineRange(null); setTab(id); }}
                                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                                    active
                                        ? 'bg-white text-indigo-700 shadow-sm'
                                        : 'text-gray-600 hover:text-gray-900'
                                }`}
                            >
                                <Icon className="w-3.5 h-3.5" />
                                {label}
                            </button>
                        );
                    })}
                </div>
                {!insights && stats.refreshing && (
                    <span className="inline-flex items-center gap-1.5 text-xs text-indigo-600">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Calculating deep insights…
                    </span>
                )}
                {canEditBiometrics && onOpenBiometrics && (
                    <button
                        type="button"
                        onClick={onOpenBiometrics}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-gray-200 bg-white text-gray-700 hover:border-indigo-300 hover:text-indigo-700 transition-colors"
                    >
                        <Scale className="w-3.5 h-3.5 text-indigo-500" />
                        {biometrics?.weightKg
                            ? `${units === 'metric' ? `${biometrics.weightKg.toFixed(1)} kg` : `${kgToLbs(biometrics.weightKg).toFixed(0)} lbs`}${biometrics.garminConnected ? ' · Garmin' : ''}`
                            : 'Biometrics & Weight'}
                    </button>
                )}
            </div>

            {/* ================= OVERVIEW TAB ================= */}
            {tab === 'overview' && (
                <div className="space-y-5">
                    {/* Hero 4-Card KPI Strip — Time in the Saddle leads */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <div className="bg-gradient-to-br from-indigo-50 to-violet-100/70 rounded-2xl p-4 border border-indigo-200/70 flex flex-col justify-between">
                            <div>
                                <div className="flex items-center justify-between">
                                    <span className="text-[10px] font-bold text-indigo-700 uppercase tracking-wider">{saddleLabel}</span>
                                    <Clock className="w-4 h-4 text-indigo-500" />
                                </div>
                                <div className="text-2xl sm:text-3xl font-black text-indigo-950 mt-1.5 tabular-nums leading-none">
                                    {stats.totalHours !== undefined ? (
                                        <>
                                            {Math.round(totalHours).toLocaleString()}
                                            <span className="text-sm font-semibold text-indigo-500 ml-1">h</span>
                                        </>
                                    ) : '—'}
                                </div>
                                <div className="text-[11px] text-indigo-700/80 mt-1 tabular-nums">
                                    {stats.totalHours === undefined
                                        ? (stats.refreshing ? 'Updating moving time…' : 'Refresh to compute')
                                        : (saddleDays >= 1 ? `${saddleDays.toFixed(1)} full days` : `${Math.round(totalHours * 60)} min`)}
                                </div>
                            </div>
                            {stats.split && totalHours > 0 && (
                                <div className="mt-3">
                                    <div className="flex h-1.5 rounded-full overflow-hidden bg-indigo-200/60">
                                        <div className="bg-indigo-600" style={{ width: `${irlHourPct}%` }} />
                                        <div className="bg-orange-400" style={{ width: `${100 - irlHourPct}%` }} />
                                    </div>
                                    <div className="flex justify-between text-[10px] text-indigo-700/80 mt-1 tabular-nums">
                                        <span>IRL {formatHours(irlHours)}</span>
                                        {virtualHours > 0 && <span>Virt {formatHours(virtualHours)}</span>}
                                    </div>
                                </div>
                            )}
                        </div>

                        <div className="bg-gradient-to-br from-sky-50 to-blue-100/60 rounded-2xl p-4 border border-sky-200/70 flex flex-col justify-between min-w-0">
                            <div>
                                <div className="flex items-center justify-between">
                                    <span className="text-[10px] font-bold text-sky-700 uppercase tracking-wider">Distance</span>
                                    <Route className="w-4 h-4 text-sky-500" />
                                </div>
                                <div className="text-2xl sm:text-3xl font-black text-sky-950 mt-1.5 tabular-nums leading-none">
                                    {Math.round(dist(totalMiles)).toLocaleString()}
                                    <span className="text-sm font-semibold text-sky-600 ml-1">{dUnit}</span>
                                </div>
                                <div className="text-[11px] text-sky-700/80 mt-1 tabular-nums">
                                    {(stats.totalActivities ?? 0).toLocaleString()} {activityNounPlural} · {Math.round(stats.explorationPct ?? 0)}% new
                                </div>
                            </div>
                            {stats.split && totalMiles > 0 ? (
                                <div className="mt-3">
                                    <div className="flex h-1.5 rounded-full overflow-hidden bg-sky-200/60">
                                        <div className="bg-sky-600" style={{ width: `${irlMilePct}%` }} />
                                        <div className="bg-orange-400" style={{ width: `${100 - irlMilePct}%` }} />
                                    </div>
                                    <div className="flex justify-between gap-1 text-[10px] text-sky-800/80 mt-1 tabular-nums">
                                        <span>IRL {Math.round(dist(irlMiles)).toLocaleString()} {dUnit}</span>
                                        {virtualMiles > 0 && <span>Virt {Math.round(dist(virtualMiles)).toLocaleString()} {dUnit}</span>}
                                    </div>
                                </div>
                            ) : (
                                <div className="mt-3 pt-2 border-t border-sky-200/60 text-[10px] text-sky-800 font-medium tabular-nums">
                                    {dist(stats.totalUniqueMiles ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} unique {dUnit} · {Math.round(stats.explorationPct ?? 0)}% new
                                </div>
                            )}
                        </div>

                        <div className="bg-gradient-to-br from-amber-50 to-orange-100/60 rounded-2xl p-4 border border-amber-200/70 flex flex-col justify-between min-w-0">
                            <div>
                                <div className="flex items-center justify-between">
                                    <span className="text-[10px] font-bold text-amber-800 uppercase tracking-wider">Climbed</span>
                                    <Mountain className="w-4 h-4 text-amber-500" />
                                </div>
                                {(() => {
                                    const elevVal = Math.round(elev(totalElevFeet));
                                    const compact = elevVal >= 1_000_000;
                                    const display = compact ? `${(elevVal / 1_000_000).toFixed(2)}M` : elevVal.toLocaleString();
                                    const sizeCls = !compact && elevVal >= 100_000 ? 'text-xl sm:text-2xl' : 'text-2xl sm:text-3xl';
                                    return (
                                        <div
                                            title={`${elevVal.toLocaleString()} ${eUnit}`}
                                            className={`${sizeCls} font-black text-amber-950 mt-1.5 tabular-nums leading-none whitespace-nowrap`}
                                        >
                                            {display}
                                            <span className="text-sm font-semibold text-amber-600 ml-1">{eUnit}</span>
                                        </div>
                                    );
                                })()}
                                <div className="text-[11px] text-amber-800/80 mt-1 tabular-nums">
                                    {everests.toFixed(1)}× Everest · {Math.round(climbRateDisplay)} {eUnit}/{dUnit}
                                </div>
                            </div>
                            {stats.split && totalElevFeet > 0 ? (
                                <div className="mt-3">
                                    <div className="flex h-1.5 rounded-full overflow-hidden bg-amber-200/60">
                                        <div className="bg-amber-600" style={{ width: `${irlElevPct}%` }} />
                                        <div className="bg-orange-400" style={{ width: `${100 - irlElevPct}%` }} />
                                    </div>
                                    <div className="flex justify-between gap-1 text-[10px] text-amber-900/80 mt-1 tabular-nums">
                                        <span title={`${Math.round(elev(irlElevFeet)).toLocaleString()} ${eUnit}`}>IRL {formatCompact(elev(irlElevFeet))} {eUnit}</span>
                                        {virtualElevFeet > 0 && <span title={`${Math.round(elev(virtualElevFeet)).toLocaleString()} ${eUnit}`}>Virt {formatCompact(elev(virtualElevFeet))} {eUnit}</span>}
                                    </div>
                                </div>
                            ) : (
                                <div className="mt-3 pt-2 border-t border-amber-200/60 text-[10px] text-amber-900 font-medium tabular-nums">
                                    {Math.round(climbRateDisplay)} {eUnit}/{dUnit} avg grade
                                </div>
                            )}
                        </div>

                        <div className="relative bg-gradient-to-br from-emerald-50 to-teal-100/60 rounded-2xl p-4 border border-emerald-200/70 flex flex-col justify-between min-w-0">
                            {eddington ? (
                                <>
                                    <div>
                                        <div className="flex items-center justify-between gap-1 flex-wrap gap-y-1">
                                            <span className="inline-flex items-center gap-1">
                                                <span className="text-[10px] font-bold text-emerald-800 uppercase tracking-wider">Eddington</span>
                                                <button
                                                    type="button"
                                                    aria-label="What is the Eddington number?"
                                                    aria-expanded={showEddingtonHelp}
                                                    onMouseEnter={() => setShowEddingtonHelp(true)}
                                                    onMouseLeave={() => setShowEddingtonHelp(false)}
                                                    onFocus={() => setShowEddingtonHelp(true)}
                                                    onBlur={() => setShowEddingtonHelp(false)}
                                                    onClick={() => setShowEddingtonHelp(v => !v)}
                                                    className="text-emerald-600/80 hover:text-emerald-800 transition-colors"
                                                >
                                                    <Info className="w-3 h-3" />
                                                </button>
                                            </span>
                                            {(hasMinutesEddington || hasElevationEddington) ? (
                                                <div className="inline-flex p-0.5 bg-emerald-200/60 rounded-md text-[9px] font-bold" role="group" aria-label="Eddington basis">
                                                    <button
                                                        type="button"
                                                        onClick={() => setEddingtonBasis('distance')}
                                                        className={`px-1.5 py-0.5 rounded transition-colors ${effectiveEddingtonBasis === 'distance' ? 'bg-white text-emerald-800 shadow-sm' : 'text-emerald-700/80 hover:text-emerald-900'}`}
                                                    >
                                                        {dUnit}
                                                    </button>
                                                    {hasMinutesEddington && (
                                                        <button
                                                            type="button"
                                                            onClick={() => setEddingtonBasis('minutes')}
                                                            className={`px-1.5 py-0.5 rounded transition-colors ${effectiveEddingtonBasis === 'minutes' ? 'bg-white text-emerald-800 shadow-sm' : 'text-emerald-700/80 hover:text-emerald-900'}`}
                                                        >
                                                            min
                                                        </button>
                                                    )}
                                                    {hasElevationEddington && (
                                                        <button
                                                            type="button"
                                                            onClick={() => setEddingtonBasis('elevation')}
                                                            className={`px-1.5 py-0.5 rounded transition-colors ${effectiveEddingtonBasis === 'elevation' ? 'bg-white text-emerald-800 shadow-sm' : 'text-emerald-700/80 hover:text-emerald-900'}`}
                                                        >
                                                            {eUnit}
                                                        </button>
                                                    )}
                                                </div>
                                            ) : (
                                                <Award className="w-4 h-4 text-emerald-600 shrink-0" />
                                            )}
                                        </div>
                                        {showEddingtonHelp && (
                                            <div
                                                role="tooltip"
                                                className="absolute right-3 top-10 z-30 w-56 rounded-lg bg-gray-900 text-white text-[11px] leading-relaxed px-3 py-2 shadow-xl"
                                            >
                                                {effectiveEddingtonBasis === 'minutes'
                                                    ? `Your time Eddington number (E) is the largest number where you've ${isRunning ? 'run' : 'ridden'} at least E moving minutes in a single day on E different days. Each new level takes more long days to reach.`
                                                    : effectiveEddingtonBasis === 'elevation'
                                                        ? `Your climbing Eddington number (E) is the largest number where you've gained at least E × 100 ${eUnit} of elevation in a single day on E different days. Each new level takes more big climbing days.`
                                                        : `Your Eddington number (E) is the largest number where you've ${isRunning ? 'run' : 'ridden'} at least E ${units === 'metric' ? 'km' : 'miles'} in a single day on E different days. Each new level takes more long days to reach.`}
                                            </div>
                                        )}
                                        <div className="text-2xl sm:text-3xl font-black text-emerald-950 mt-1.5 tabular-nums leading-none">
                                            E{eddington.value}
                                            <span className="text-xs font-semibold text-emerald-700 ml-1">{eddingtonUnit}</span>
                                        </div>
                                        <div className="text-[11px] text-emerald-800/80 mt-1 tabular-nums">
                                            {eddington.value} days ≥ {eddingtonThreshold(eddington.value)}
                                        </div>
                                    </div>
                                    <div className="mt-3">
                                        <div className="h-1.5 rounded-full overflow-hidden bg-emerald-200/70">
                                            <div
                                                className="h-full bg-emerald-600 rounded-full"
                                                style={{ width: `${Math.max(8, ((eddington.nextTarget - eddington.daysNeeded) / eddington.nextTarget) * 100)}%` }}
                                            />
                                        </div>
                                        <div className="text-[10px] text-emerald-800 mt-1 tabular-nums">
                                            {eddington.daysNeeded} more {eddington.daysNeeded === 1 ? 'day' : 'days'} of {eddingtonThreshold(eddington.nextTarget, true)} → E{eddington.nextTarget}
                                        </div>
                                    </div>
                                </>
                            ) : (
                                <>
                                    <div>
                                        <div className="flex items-center justify-between">
                                            <span className="text-[10px] font-bold text-emerald-800 uppercase tracking-wider">Active Days</span>
                                            <Calendar className="w-4 h-4 text-emerald-600" />
                                        </div>
                                        <div className="text-2xl sm:text-3xl font-black text-emerald-950 mt-1.5 tabular-nums leading-none">
                                            {(stats.activeDays ?? 0).toLocaleString()}
                                        </div>
                                        <div className="text-[11px] text-emerald-800/80 mt-1">days active</div>
                                    </div>
                                    <div className="mt-3 pt-2 border-t border-emerald-200/60 text-[10px] text-emerald-800 font-medium tabular-nums">
                                        {isRunning ? `${formatPace(avgRunMph, units)} ${paceUnit(units)}` : `${avgSpeedDisplay.toFixed(1)} ${speedUnit}`} avg
                                    </div>
                                </>
                            )}
                        </div>
                    </div>

                    {/* YTD Pace vs Previous Year */}
                    {insights && (insights.ytd.rides > 0 || insights.ytd.prevRides > 0) && (
                        <div className="bg-gray-50 border border-gray-200/70 rounded-2xl p-4">
                            <div className="flex items-center justify-between gap-2 mb-3">
                                <div className="flex items-center gap-2">
                                    <Flame className="w-4 h-4 text-orange-500" />
                                    <h3 className="text-xs font-bold text-gray-800 uppercase tracking-wider">
                                        {insights.ytd.year} Pace vs {insights.ytd.year - 1} YTD
                                    </h3>
                                </div>
                                <span className="text-[11px] text-gray-400">Same calendar day</span>
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                {[
                                    { label: saddleLabel, curr: formatHours(insights.ytd.hours), prev: formatHours(insights.ytd.prevHours), cNum: insights.ytd.hours, pNum: insights.ytd.prevHours },
                                    { label: 'Distance', curr: `${Math.round(dist(insights.ytd.miles)).toLocaleString()} ${dUnit}`, prev: `${Math.round(dist(insights.ytd.prevMiles)).toLocaleString()} ${dUnit}`, cNum: insights.ytd.miles, pNum: insights.ytd.prevMiles },
                                    { label: 'Climbing', curr: `${Math.round(elev(insights.ytd.elevationFeet)).toLocaleString()} ${eUnit}`, prev: `${Math.round(elev(insights.ytd.prevElevationFeet)).toLocaleString()} ${eUnit}`, cNum: insights.ytd.elevationFeet, pNum: insights.ytd.prevElevationFeet },
                                    { label: isRunning ? 'Runs' : 'Rides', curr: insights.ytd.rides.toLocaleString(), prev: insights.ytd.prevRides.toLocaleString(), cNum: insights.ytd.rides, pNum: insights.ytd.prevRides },
                                ].map(m => (
                                    <div key={m.label} className="bg-white rounded-xl p-3 border border-gray-100">
                                        <div className="flex items-center justify-between gap-1">
                                            <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider truncate">{m.label}</span>
                                            <DeltaBadge current={m.cNum} previous={m.pNum} />
                                        </div>
                                        <div className="text-lg font-bold text-gray-900 mt-1 tabular-nums">{m.curr}</div>
                                        <div className="text-[10px] text-gray-400 tabular-nums">vs {m.prev}</div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Distilled 14-day Trend summary — clicks through to the full trend in Saddle & Effort */}
                    {insights?.recentTrends && (() => {
                        const d14 = insights.recentTrends.windows.d14;
                        const statusLabel = d14.status === 'steady' ? 'Steady'
                            : d14.status === 'ramping' ? 'Ramping Up'
                            : d14.status === 'tapering' ? 'Tapering'
                            : d14.status === 'returning' ? 'Returning'
                            : 'Quiet';
                        const badgeCls = d14.status === 'steady' ? 'bg-indigo-100 text-indigo-700'
                            : d14.status === 'ramping' ? 'bg-emerald-100 text-emerald-700'
                            : d14.status === 'tapering' ? 'bg-amber-100 text-amber-800'
                            : 'bg-gray-200 text-gray-600';
                        return (
                            <button
                                type="button"
                                onClick={() => setTab('effort')}
                                className="w-full text-left bg-gray-50 hover:bg-indigo-50/50 border border-gray-200/70 hover:border-indigo-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3 flex-wrap transition-colors group"
                            >
                                <div className="flex items-center gap-2.5 flex-wrap text-xs">
                                    <Activity className="w-4 h-4 text-indigo-600 shrink-0" />
                                    <span className="font-bold text-gray-800 uppercase tracking-wider text-[11px]">Last 14 Days</span>
                                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${badgeCls}`}>{statusLabel}</span>
                                    <span className="text-gray-600 tabular-nums">
                                        <strong className="text-gray-900">{d14.hours > 0 ? formatDuration(d14.hours) : '0m'}</strong>
                                        {' · '}
                                        {dist(d14.miles).toLocaleString(undefined, { maximumFractionDigits: d14.miles < 100 ? 1 : 0 })} {dUnit}
                                        {' · '}
                                        {d14.activeDays}/14 days
                                    </span>
                                </div>
                                <span className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 group-hover:text-indigo-800 shrink-0">
                                    View 12-week trend
                                    <ChevronRight className="w-3.5 h-3.5" />
                                </span>
                            </button>
                        );
                    })()}

                    {/* Yearly Volume & Saddle Time Chart */}
                    {years.length >= 2 && stats.ridesPerYear && (() => {
                        const typeByYear = new Map((!isRunning ? stats.rideTypeBreakdown?.perYear ?? [] : []).map(t => [t.year, t]));
                        const onFootByYear = new Map((stats.runTypeBreakdown?.perYear ?? []).map(t => [t.year, t]));
                        const outdoorByYear = new Map(stats.ridesPerYear.map(y => [y.year, y]));
                        const virtualByYear = new Map((stats.virtualPerYear ?? []).map(y => [y.year, y]));
                        return (
                            <StatsBarChart
                                title={`${units === 'metric' ? 'Kilometers' : 'Miles'}${stats.totalHours !== undefined ? (isRunning ? ' & Hours' : ' & Saddle Hours') : ''} per Year · click any year`}
                                activityNounPlural={activityNounPlural}
                                onSelect={onSelectYear}
                                bars={years.map(year => ({
                                    key: year,
                                    label: `'${String(year).slice(2)}`,
                                    tooltipTitle: String(year),
                                    miles: outdoorByYear.get(year)?.miles ?? 0,
                                    rides: outdoorByYear.get(year)?.rides ?? 0,
                                    hours: stats.totalHours !== undefined ? outdoorByYear.get(year)?.hours ?? 0 : undefined,
                                    type: typeByYear.get(year),
                                    onFoot: onFootByYear.get(year),
                                    virtual: virtualByYear.get(year),
                                }))}
                            />
                        );
                    })()}

                    {/* Bottom 2-Col: Duration Distribution + Discipline Mix */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {insights && insights.durationBuckets.some(b => b.rides > 0) && (() => {
                            const maxHours = Math.max(...insights.durationBuckets.map(b => b.hours), 1);
                            const colors = ['bg-sky-400', 'bg-indigo-500', 'bg-violet-500', 'bg-purple-600'];
                            return (
                                <div className="bg-gray-50 border border-gray-100 rounded-xl p-4">
                                    <div className="flex items-center justify-between mb-3">
                                        <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wider">Duration Breakdown</h4>
                                        <span className="text-[11px] text-gray-400">by {isRunning ? '' : 'saddle '}hours</span>
                                    </div>
                                    <div className="space-y-2.5">
                                        {insights.durationBuckets.map((b, i) => (
                                            <div key={b.key}>
                                                <div className="flex items-center justify-between text-xs mb-1">
                                                    <span className="font-semibold text-gray-700">{b.label}</span>
                                                    <span className="text-gray-500 tabular-nums">
                                                        <strong className="text-gray-900">{shareHours(b.hours)}</strong> · {b.rides.toLocaleString()} {b.rides === 1 ? activityNoun : activityNounPlural}
                                                    </span>
                                                </div>
                                                <div className="h-2 bg-gray-200/80 rounded-full overflow-hidden">
                                                    <div className={`h-full rounded-full ${colors[i]}`} style={{ width: `${b.hours > 0 ? Math.max(3, (b.hours / maxHours) * 100) : 0}%` }} />
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            );
                        })()}

                        {(isRunning ? stats.runTypeBreakdown : stats.rideTypeBreakdown) && (() => {
                            const row = (label: string, t: RideTypeTotals, swatch: string) => ({ label, rides: t.rides, miles: t.miles, hours: t.hours ?? 0, elev: t.elevationFeet, swatch });
                            const virt = stats.split?.virtual;
                            const rows = [
                                ...(isRunning
                                    ? [
                                        row('Road Run', stats.runTypeBreakdown!.run, 'bg-indigo-500'),
                                        row('Trail Run', stats.runTypeBreakdown!.trail, 'bg-emerald-500'),
                                        row('Walk / Hike', stats.runTypeBreakdown!.walk, 'bg-sky-400'),
                                    ]
                                    : [
                                        row('Road / Gravel', stats.rideTypeBreakdown!.roadGravel, 'bg-indigo-500'),
                                        row('Mountain Bike', stats.rideTypeBreakdown!.mountain, 'bg-emerald-500'),
                                    ]),
                                ...(virt && virt.activities > 0 ? [{ label: isRunning ? 'Treadmill / Indoor' : 'Virtual / Indoor', rides: virt.activities, miles: virt.distanceMiles, hours: virt.hours ?? 0, elev: virt.elevationFeet, swatch: 'bg-orange-400' }] : []),
                            ].filter(r => r.rides > 0);
                            const sumHours = rows.reduce((s, r) => s + r.hours, 0);
                            const sumMiles = rows.reduce((s, r) => s + r.miles, 0);
                            if (rows.length === 0) return null;
                            return (
                                <div className="bg-gray-50 border border-gray-100 rounded-xl p-4">
                                    <div className="flex items-center justify-between mb-3">
                                        <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wider">{isRunning ? 'Activity Mix' : 'Discipline Mix'}</h4>
                                        {isRunning ? <Footprints className="w-3.5 h-3.5 text-gray-400" /> : <Bike className="w-3.5 h-3.5 text-gray-400" />}
                                    </div>
                                    <div className="flex h-2.5 rounded-full overflow-hidden bg-gray-200 mb-3">
                                        {rows.map(r => {
                                            const share = sumHours > 0 ? (r.hours / sumHours) * 100 : (sumMiles > 0 ? (r.miles / sumMiles) * 100 : 0);
                                            return <div key={r.label} className={r.swatch} style={{ width: `${share}%` }} />;
                                        })}
                                    </div>
                                    <div className="space-y-2">
                                        {rows.map(r => {
                                            const share = sumHours > 0 ? (r.hours / sumHours) * 100 : (sumMiles > 0 ? (r.miles / sumMiles) * 100 : 0);
                                            return (
                                                <div key={r.label} className="flex items-center justify-between gap-2 text-xs">
                                                    <span className="inline-flex items-center gap-2 font-medium text-gray-800 min-w-0">
                                                        <span className={`w-2.5 h-2.5 rounded-sm flex-shrink-0 ${r.swatch}`} />
                                                        <span className="truncate">{r.label}</span>
                                                    </span>
                                                    <span className="tabular-nums text-gray-600 flex-shrink-0">
                                                        {r.hours > 0 && <strong className="text-gray-900 mr-1.5">{shareHours(r.hours)}</strong>}
                                                        {Math.round(dist(r.miles)).toLocaleString()} {dUnit}
                                                        <span className="text-gray-400 ml-1.5">{Math.round(share)}%</span>
                                                    </span>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })()}
                    </div>
                </div>
            )}

            {/* ================= TIME & EFFORT TAB ================= */}
            {tab === 'effort' && (
                <div className="space-y-5">
                    {insights?.recentTrends && (
                        <RecentTrendCard trends={insights.recentTrends} activityMode={activityMode} />
                    )}

                    {/* Training Load & Fitness / Fatigue / Form */}
                    {insights?.dailyEffort && insights.dailyEffort.length > 0 && (() => {
                        const latestStravaFtp = !isRunning && ftpReadings && ftpReadings.length > 0
                            ? ftpReadings[ftpReadings.length - 1].value
                            : null;
                        const resolvedFtp = !isRunning
                            ? resolveEffectiveFtp(biometrics?.ftpSource, biometrics?.garminFtpWatts, latestStravaFtp)
                            : { watts: null, source: null };
                        const maxHr = insights.heartRate?.recentMaxHr || insights.heartRate?.observedMaxHr || null;
                        return (
                            <TrainingLoadCard
                                dailyEffort={insights.dailyEffort}
                                ftpWatts={resolvedFtp.watts}
                                ftpSource={resolvedFtp.source}
                                maxHr={maxHr}
                                restingHr={biometrics?.restingHr ?? null}
                                thresholdMph={insights.running?.fitness?.thresholdMph ?? null}
                                activityMode={activityMode}
                            />
                        );
                    })()}

                    {/* Saddle Time & Consistency Spotlight */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        {[
                            {
                                label: `Avg ${activityNoun} duration`,
                                value: insights && insights.avgRideHours > 0 ? formatDuration(insights.avgRideHours) : (stats.totalActivities ? formatDuration(totalHours / stats.totalActivities) : '—'),
                                sub: `${Math.round(totalHours).toLocaleString()} h total`,
                                Icon: Timer,
                                tint: 'text-indigo-500',
                            },
                            {
                                label: `Longest ${activityNoun} (time)`,
                                value: insights && insights.longestRideHours > 0 ? (
                                    <ActivityLink activity={insights.longestRideHoursActivity}>
                                        {formatDuration(insights.longestRideHours)}
                                    </ActivityLink>
                                ) : '—',
                                sub: (
                                    <ActivityLink
                                        activity={stats.longestRideMiles ? insights?.longestRideDistanceActivity : undefined}
                                        iconClassName="w-2.5 h-2.5 opacity-60 group-hover/link:opacity-100 shrink-0"
                                    >
                                        {`${Math.round(dist(stats.longestRideMiles ?? 0))} ${dUnit} longest dist`}
                                    </ActivityLink>
                                ),
                                Icon: Clock,
                                tint: 'text-violet-500',
                            },
                            {
                                label: isRunning ? 'Avg Run Pace' : 'Avg Moving Speed',
                                value: isRunning ? formatPace(avgRunMph, units) : avgSpeedDisplay > 0 ? `${avgSpeedDisplay.toFixed(1)}` : '—',
                                sub: isRunning ? `${paceUnit(units)}, runs only` : speedUnit,
                                Icon: Gauge,
                                tint: 'text-sky-500',
                            },
                            {
                                label: 'Weekly Streak',
                                value: insights ? (() => {
                                    const text = `${insights.streaks.currentWeeks} wk${insights.streaks.currentWeeks === 1 ? '' : 's'}`;
                                    const range = insights.streaks.currentRange;
                                    if (!range) return text;
                                    const label = formatShortRange(range.startDate, range.endDate);
                                    return (
                                        <button
                                            type="button"
                                            onClick={() => { setTimelineRange({ ...range, label }); setTab('timeline'); }}
                                            title={`View current streak (${label}) in Timeline`}
                                            className="group/link inline-flex items-baseline gap-1 hover:text-indigo-600 hover:underline decoration-indigo-400/70 underline-offset-2 transition-colors text-left"
                                        >
                                            {text}
                                            <ChevronRight className="w-3.5 h-3.5 self-center opacity-60 group-hover/link:opacity-100 shrink-0" aria-hidden="true" />
                                        </button>
                                    );
                                })() : '—',
                                sub: insights ? (() => {
                                    const text = `Best: ${insights.streaks.longestWeeks} wks`;
                                    const range = insights.streaks.longestRange;
                                    if (!range) return text;
                                    const label = formatShortRange(range.startDate, range.endDate);
                                    return (
                                        <button
                                            type="button"
                                            onClick={() => { setTimelineRange({ ...range, label }); setTab('timeline'); }}
                                            title={`View best streak (${label}) in Timeline`}
                                            className="group/link inline-flex items-baseline gap-1 hover:text-indigo-600 hover:underline decoration-indigo-400/70 underline-offset-2 transition-colors text-left"
                                        >
                                            {text}
                                            <ChevronRight className="w-2.5 h-2.5 self-center opacity-60 group-hover/link:opacity-100 shrink-0" aria-hidden="true" />
                                        </button>
                                    );
                                })() : `${(stats.activeDays ?? 0).toLocaleString()} active days`,
                                Icon: Flame,
                                tint: 'text-orange-500',
                            },
                            {
                                label: 'Peak Month Ever',
                                value: insights?.streaks.peakMonth ? (() => {
                                    const range = monthRange(insights.streaks.peakMonth.month);
                                    const label = formatMonthLabel(insights.streaks.peakMonth.month);
                                    if (!range) return label;
                                    return (
                                        <button
                                            type="button"
                                            onClick={() => { setTimelineRange(range); setTab('timeline'); }}
                                            title={`View ${label} in Timeline`}
                                            className="group/link inline-flex items-baseline gap-1 hover:text-indigo-600 hover:underline decoration-indigo-400/70 underline-offset-2 transition-colors text-left"
                                        >
                                            {label}
                                            <ChevronRight className="w-3.5 h-3.5 self-center opacity-60 group-hover/link:opacity-100 shrink-0" aria-hidden="true" />
                                        </button>
                                    );
                                })() : '—',
                                sub: insights?.streaks.peakMonth ? `${formatHours(insights.streaks.peakMonth.hours)} · ${Math.round(dist(insights.streaks.peakMonth.miles)).toLocaleString()} ${dUnit}` : 'Refreshing…',
                                Icon: Award,
                                tint: 'text-emerald-500',
                            },
                            {
                                label: 'Biggest Climb',
                                value: (
                                    <ActivityLink activity={stats.biggestClimbFeet ? insights?.biggestClimbActivity : undefined}>
                                        {`${Math.round(elev(stats.biggestClimbFeet ?? 0)).toLocaleString()}`}
                                    </ActivityLink>
                                ),
                                sub: `${eUnit} single ${activityNoun}`,
                                Icon: Mountain,
                                tint: 'text-amber-500',
                            },
                        ].map(card => (
                            <div key={card.label} className="bg-gray-50 border border-gray-100 rounded-xl p-3.5">
                                <div className="flex items-center justify-between gap-1">
                                    <span className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">{card.label}</span>
                                    <card.Icon className={`w-3.5 h-3.5 ${card.tint}`} />
                                </div>
                                <div className="text-xl font-bold text-gray-900 mt-1 tabular-nums">{card.value}</div>
                                <div className="text-[11px] text-gray-500 mt-0.5 tabular-nums truncate">{card.sub}</div>
                            </div>
                        ))}
                    </div>

                    {/* Riding Rhythm: Day of Week + Seasonality */}
                    {insights && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <MiniBarChart
                                title="Day of Week Rhythm"
                                subtitle={isRunning ? 'total hours' : 'total saddle hours'}
                                barColor="bg-indigo-300 hover:bg-indigo-400"
                                peakColor="bg-indigo-600"
                                formatValue={v => `${formatHours(v)}`}
                                items={insights.dayOfWeek.map(d => ({
                                    label: d.day,
                                    value: d.hours,
                                    detail: `${d.rides.toLocaleString()} ${activityNounPlural} · ${Math.round(dist(d.miles)).toLocaleString()} ${dUnit}`,
                                }))}
                            />
                            <MiniBarChart
                                title="Seasonal Curve"
                                subtitle="avg hours / month"
                                barColor="bg-teal-300 hover:bg-teal-400"
                                peakColor="bg-teal-600"
                                formatValue={v => `${v.toFixed(1)} h avg`}
                                items={insights.seasonality.map(m => ({
                                    label: m.month.charAt(0),
                                    value: m.avgHours,
                                    detail: `${m.month}: ${Math.round(dist(m.avgMiles)).toLocaleString()} ${dUnit} avg · ${m.rides} ${activityNounPlural}`,
                                }))}
                            />
                        </div>
                    )}

                    {/* Power & W/kg */}
                    {isRunning && insights?.running && <RunningPaceCard running={insights.running} />}

                    {(insights?.power || (!isRunning && (biometrics?.garminFtpWatts || (ftpReadings && ftpReadings.length > 0)))) && (() => {
                        const power = insights?.power;
                        const weightKg = biometrics?.weightKg ?? null;
                        const latestStravaReading = ftpReadings && ftpReadings.length > 0 ? ftpReadings[ftpReadings.length - 1] : null;
                        const latestStravaFtp = latestStravaReading ? latestStravaReading.value : null;
                        // FTP is measured on a bike, so it says nothing about running power.
                        const resolvedFtp = isRunning
                            ? { watts: null, source: null }
                            : resolveEffectiveFtp(biometrics?.ftpSource, biometrics?.garminFtpWatts, latestStravaFtp);
                        const effectiveFtp = resolvedFtp.watts;
                        const effectiveFtpActivity: ActivityRef | undefined = resolvedFtp.source === 'strava' && latestStravaReading?.activityId
                            ? { id: String(latestStravaReading.activityId), date: latestStravaReading.date }
                            : undefined;
                        const ftpWkg = computeWattsPerKg(effectiveFtp, weightKg);
                        const npWkg = computeWattsPerKg(power?.avgWeightedWatts || power?.avgWatts, weightKg);
                        const peakNpWkg = computeWattsPerKg(power?.peakWeightedWatts, weightKg);
                        return (
                            <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 space-y-3">
                                <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-2">
                                        <Zap className="w-4 h-4 text-amber-500" />
                                        <h4 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Power &amp; W/kg</h4>
                                        {power && (
                                            <span className="text-[11px] text-gray-400">
                                                · {power.ridesWithPower.toLocaleString()} {isRunning ? '' : 'power-meter '}{power.ridesWithPower === 1 ? activityNoun : activityNounPlural}{isRunning && ' with power'}
                                            </span>
                                        )}
                                    </div>
                                    {canEditBiometrics && onOpenBiometrics && (
                                        <button
                                            type="button"
                                            onClick={onOpenBiometrics}
                                            className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800"
                                        >
                                            {weightKg ? 'Update weight / Garmin' : 'Set weight or connect Garmin for W/kg'}
                                        </button>
                                    )}
                                </div>
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                                    {effectiveFtp !== null && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">
                                                {ftpWkg !== null ? 'FTP W/kg' : 'Current FTP'}
                                            </div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                <ActivityLink activity={effectiveFtpActivity}>
                                                    {ftpWkg !== null ? `${ftpWkg.toFixed(2)}` : `${effectiveFtp}W`}
                                                    {ftpWkg !== null && <span className="text-xs font-semibold text-gray-400 ml-1">W/kg</span>}
                                                </ActivityLink>
                                            </div>
                                            <div className="text-[10px] text-gray-400 tabular-nums">
                                                {ftpWkg !== null ? `${effectiveFtp} W` : 'Set weight for W/kg'}
                                                {resolvedFtp.source === 'garmin' ? ' · Garmin' : resolvedFtp.source === 'strava' ? ' · Strava' : ''}
                                            </div>
                                        </div>
                                    )}
                                    {power && (power.avgWeightedWatts > 0 || power.avgWatts > 0) && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                                <span>{power.avgWeightedWatts > 0 ? 'Avg Norm Power' : 'Avg Power'}</span>
                                                {power.avgWeightedWatts > 0 && <MetricInfoTip label="What is Normalized Power?" text={METRIC_HELP.np} />}
                                            </div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {Math.round(power.avgWeightedWatts > 0 ? power.avgWeightedWatts : power.avgWatts)}
                                                <span className="text-xs font-semibold text-gray-400 ml-0.5">W</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400 tabular-nums">
                                                {npWkg !== null ? `${npWkg.toFixed(2)} W/kg` : `Avg ${Math.round(power.avgWatts)} W`}
                                            </div>
                                        </div>
                                    )}
                                    {!isRunning && power && power.totalKj > 0 && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                                <span>Total Work</span>
                                                <MetricInfoTip label="What is Total Work (kJ)?" text={METRIC_HELP.kj} />
                                            </div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {Math.round(power.totalKj).toLocaleString()}
                                                <span className="text-xs font-semibold text-gray-400 ml-1">kJ</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400 tabular-nums">
                                                {power.avgKjPerHour > 0 ? `${Math.round(power.avgKjPerHour)} kJ/hr avg` : 'Mechanical work'}
                                            </div>
                                        </div>
                                    )}
                                    {power && (power.peakWeightedWatts > 0 || power.maxWatts > 0) && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Peak Output</div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                <ActivityLink activity={power.peakWeightedWatts > 0 ? power.peakWeightedWattsActivity : power.maxWattsActivity}>
                                                    {Math.round(power.peakWeightedWatts > 0 ? power.peakWeightedWatts : power.maxWatts)}
                                                    <span className="text-xs font-semibold text-gray-400 ml-0.5">W</span>
                                                </ActivityLink>
                                            </div>
                                            <div className="text-[10px] text-gray-400 tabular-nums">
                                                {power.peakWeightedWatts > 0 ? (
                                                    <>
                                                        {`Best NP${peakNpWkg !== null ? ` (${peakNpWkg.toFixed(2)} W/kg)` : ''}`}
                                                        {power.maxWatts > 0 && (
                                                            <>
                                                                {' · '}
                                                                <ActivityLink
                                                                    activity={power.maxWattsActivity}
                                                                    iconClassName="w-2.5 h-2.5 opacity-60 group-hover/link:opacity-100 shrink-0"
                                                                >
                                                                    {`${Math.round(power.maxWatts)}W max`}
                                                                </ActivityLink>
                                                            </>
                                                        )}
                                                    </>
                                                ) : 'All-time sprint peak'}
                                            </div>
                                        </div>
                                    )}
                                    {!isRunning && power && power.avgVariabilityIndex !== null && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                                <span>Variability (VI)</span>
                                                <MetricInfoTip label="What is Variability Index?" text={METRIC_HELP.vi} align="left" />
                                            </div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {power.avgVariabilityIndex.toFixed(2)}
                                            </div>
                                            <div className="text-[10px] text-gray-400">
                                                {power.avgVariabilityIndex < 1.08 ? 'Steady pacing' : power.avgVariabilityIndex < 1.16 ? 'Mixed terrain' : 'Surgey efforts'}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                        );
                    })()}

                    {/* Heart Rate & Biometrics */}
                    {(insights?.heartRate || biometrics?.restingHr || biometrics?.vo2MaxCycling || biometrics?.vo2MaxRunning || biometrics?.lactateHr) && (() => {
                        const hr = insights?.heartRate;
                        const vo2 = isRunning ? biometrics?.vo2MaxRunning : biometrics?.vo2MaxCycling;
                        const totalHrRides = hr ? hr.intensityBuckets.reduce((s, b) => s + b.rides, 0) : 0;
                        const bucketColors = ['bg-emerald-400', 'bg-amber-400', 'bg-rose-500'];
                        const runEf = isRunning ? insights?.running?.metersPerBeat ?? null : null;
                        const efUnit = isRunning ? strideUnit(units) : 'W/bpm';
                        const efSeries: { month: string; ef: number }[] = isRunning
                            ? (insights?.running?.monthlyEfficiency ?? []).map(p => ({ month: p.month, ef: strideFromMeters(p.metersPerBeat, units) }))
                            : insights?.power?.monthlyEfficiency ?? [];
                        return (
                            <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 space-y-3">
                                <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-2">
                                        <Heart className="w-4 h-4 text-rose-500" />
                                        <h4 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Heart Rate &amp; Fitness</h4>
                                        {hr && (
                                            <span className="text-[11px] text-gray-400">
                                                · {hr.ridesWithHr.toLocaleString()} {hr.ridesWithHr === 1 ? activityNoun : activityNounPlural} with HR
                                            </span>
                                        )}
                                    </div>
                                    {canEditBiometrics && onOpenBiometrics && !biometrics?.garminConnected && (
                                        <button
                                            type="button"
                                            onClick={onOpenBiometrics}
                                            className="text-[11px] font-semibold text-indigo-600 hover:text-indigo-800"
                                        >
                                            Connect Garmin for VO2 max &amp; resting HR
                                        </button>
                                    )}
                                </div>

                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                                    {hr && hr.avgHr > 0 && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Avg Heart Rate</div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {Math.round(hr.avgHr)}<span className="text-xs font-semibold text-gray-400 ml-1">bpm</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400">Time-weighted avg</div>
                                        </div>
                                    )}
                                    {hr && hr.observedMaxHr > 0 && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Observed Max HR</div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                <ActivityLink activity={hr.observedMaxHrActivity}>
                                                    {Math.round(hr.observedMaxHr)}
                                                    <span className="text-xs font-semibold text-gray-400 ml-1">bpm</span>
                                                </ActivityLink>
                                            </div>
                                            <div className="text-[10px] text-gray-400 tabular-nums">
                                                {hr.recentMaxHr > 0 ? (
                                                    <ActivityLink
                                                        activity={hr.recentMaxHrActivity}
                                                        iconClassName="w-2.5 h-2.5 opacity-60 group-hover/link:opacity-100 shrink-0"
                                                    >
                                                        {`${Math.round(hr.recentMaxHr)} bpm (12 mo)`}
                                                    </ActivityLink>
                                                ) : 'All-time peak'}
                                            </div>
                                        </div>
                                    )}
                                    {runEf !== null && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                                <span>Running Efficiency</span>
                                                <MetricInfoTip label="What is Running Efficiency?" text={METRIC_HELP.runEf} />
                                            </div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {strideFromMeters(runEf, units).toFixed(2)}<span className="text-xs font-semibold text-gray-400 ml-1">{efUnit}</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400">Higher = fitter</div>
                                        </div>
                                    )}
                                    {!isRunning && hr && hr.avgAerobicEfficiency !== null && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider inline-flex items-center gap-1">
                                                <span>Aerobic Efficiency</span>
                                                <MetricInfoTip label="What is Aerobic Efficiency?" text={METRIC_HELP.ef} />
                                            </div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {hr.avgAerobicEfficiency.toFixed(2)}<span className="text-xs font-semibold text-gray-400 ml-1">W/bpm</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400">Higher = fitter</div>
                                        </div>
                                    )}
                                    {vo2 !== null && vo2 !== undefined && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">VO2 Max</div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">{vo2}</div>
                                            <div className="text-[10px] text-gray-400">Garmin</div>
                                        </div>
                                    )}
                                    {biometrics?.restingHr !== null && biometrics?.restingHr !== undefined && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Resting HR</div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {biometrics.restingHr}<span className="text-xs font-semibold text-gray-400 ml-1">bpm</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400">Garmin 7-day avg</div>
                                        </div>
                                    )}
                                    {biometrics?.lactateHr !== null && biometrics?.lactateHr !== undefined && (
                                        <div className="bg-white border border-gray-100 rounded-xl p-3">
                                            <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">Lactate HR</div>
                                            <div className="text-lg font-black text-gray-900 mt-0.5 tabular-nums">
                                                {biometrics.lactateHr}<span className="text-xs font-semibold text-gray-400 ml-1">bpm</span>
                                            </div>
                                            <div className="text-[10px] text-gray-400">Garmin threshold</div>
                                        </div>
                                    )}
                                </div>

                                {hr && totalHrRides > 0 && (
                                    <div className="pt-1">
                                        <div className="flex items-center justify-between text-[11px] text-gray-500 mb-1.5">
                                            <span className="font-semibold text-gray-700">HR Intensity Mix</span>
                                            <span>of observed max HR</span>
                                        </div>
                                        <div className="flex h-2 rounded-full overflow-hidden bg-gray-200 mb-2">
                                            {hr.intensityBuckets.map((b, i) => (
                                                <div
                                                    key={b.key}
                                                    className={bucketColors[i]}
                                                    style={{ width: `${(b.rides / totalHrRides) * 100}%` }}
                                                />
                                            ))}
                                        </div>
                                        <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-gray-600 tabular-nums">
                                            {hr.intensityBuckets.map((b, i) => (
                                                <span key={b.key} className="inline-flex items-center gap-1.5">
                                                    <span className={`w-2 h-2 rounded-sm ${bucketColors[i]}`} />
                                                    <span>{b.label}:</span>
                                                    <strong className="text-gray-900">{Math.round((b.rides / totalHrRides) * 100)}%</strong>
                                                </span>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {efSeries.length >= 2 && (
                                    <div className="pt-2 border-t border-gray-200/70">
                                        <div className="flex items-center justify-between mb-2">
                                            <div className="flex items-center gap-1.5">
                                                <Activity className="w-3.5 h-3.5 text-emerald-600" />
                                                <span className="text-[11px] font-semibold text-gray-700">{isRunning ? 'Running' : 'Aerobic'} Efficiency Trend ({efUnit})</span>
                                            </div>
                                            <span className="text-[10px] text-gray-400">{isRunning ? 'Monthly distance ÷ heartbeats' : 'Monthly avg NP ÷ avg HR'}</span>
                                        </div>
                                        <div className="h-32">
                                            <ResponsiveContainer width="100%" height="100%">
                                                <LineChart data={efSeries.map(p => ({ ...p, label: formatMonthLabel(p.month), efRounded: Number(p.ef.toFixed(2)) }))} margin={{ top: 6, right: 12, left: 0, bottom: 0 }}>
                                                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={hex('border', 'gray-200')} />
                                                    <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} />
                                                    <YAxis tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} width={34} domain={['dataMin - 0.1', 'dataMax + 0.1']} />
                                                    <Tooltip
                                                        formatter={value => [`${Number(value ?? 0).toFixed(2)} ${efUnit}`, 'Efficiency']}
                                                        contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #E5E7EB' }}
                                                    />
                                                    <Line type="monotone" dataKey="efRounded" stroke={hex('text', 'emerald-600')} strokeWidth={2.5} dot={{ r: 3, fill: hex('text', 'emerald-600'), strokeWidth: 0 }} activeDot={{ r: 5 }} />
                                                </LineChart>
                                            </ResponsiveContainer>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })()}

                    {/* FTP Progression (Always expanded in Time & Effort tab) */}
                    {!isRunning && ftpReadings && ftpReadings.length > 0 && (() => {
                        const latest = ftpReadings[ftpReadings.length - 1];
                        const first = ftpReadings[0];
                        const peakReading = ftpReadings.reduce((best, r) => (r.value >= best.value ? r : best), ftpReadings[0]);
                        const peak = peakReading.value;
                        const delta = latest.value - first.value;
                        const latestActivity: ActivityRef | undefined = latest.activityId ? { id: String(latest.activityId), date: latest.date } : undefined;
                        const peakActivity: ActivityRef | undefined = peakReading.activityId ? { id: String(peakReading.activityId), date: peakReading.date } : undefined;
                        const chartData = ftpReadings.map(r => ({
                            ...r,
                            label: new Date(r.date).toLocaleDateString(undefined, { month: 'short', year: '2-digit' }),
                        }));
                        return (
                            <div className="bg-gray-50 border border-gray-100 rounded-xl p-4">
                                <div className="flex items-center justify-between flex-wrap gap-3 mb-3">
                                    <div className="flex items-center gap-2.5">
                                        <div className="w-8 h-8 rounded-lg bg-indigo-100 flex items-center justify-center">
                                            <Zap className="w-4 h-4 text-indigo-600" />
                                        </div>
                                        <div>
                                            <div className="text-xs font-bold text-gray-800 uppercase tracking-wider">FTP Progression</div>
                                            <div className="text-[11px] text-gray-500">
                                                <ActivityLink
                                                    activity={latestActivity}
                                                    iconClassName="w-2.5 h-2.5 opacity-60 group-hover/link:opacity-100 shrink-0"
                                                >
                                                    {`Latest ${new Date(latest.date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })} · ${formatDaysAgo(latest.date)}`}
                                                </ActivityLink>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-4 tabular-nums">
                                        <div className="text-right">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">Current</div>
                                            <div className="text-lg font-black text-gray-900">
                                                <ActivityLink activity={latestActivity}>
                                                    {latest.value}<span className="text-xs font-medium text-gray-400 ml-0.5">W</span>
                                                </ActivityLink>
                                                {computeWattsPerKg(latest.value, biometrics?.weightKg) !== null && (
                                                    <span className="text-xs font-semibold text-indigo-600 ml-1.5">
                                                        {computeWattsPerKg(latest.value, biometrics?.weightKg)!.toFixed(2)} W/kg
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        <div className="text-right">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">Peak</div>
                                            <div className="text-lg font-bold text-indigo-700">
                                                <ActivityLink activity={peakActivity}>
                                                    {peak}<span className="text-xs font-medium text-indigo-400 ml-0.5">W</span>
                                                </ActivityLink>
                                            </div>
                                        </div>
                                        {ftpReadings.length > 1 && (
                                            <div className="text-right">
                                                <div className="text-[10px] text-gray-400 uppercase font-semibold">Change</div>
                                                <div className={`text-sm font-bold ${delta >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                                                    {delta >= 0 ? '+' : ''}{delta}W
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                                {chartData.length > 1 && (
                                    <div className="h-36">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <LineChart data={chartData} margin={{ top: 6, right: 12, left: 0, bottom: 0 }}>
                                                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={hex('border', 'gray-200')} />
                                                <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} />
                                                <YAxis tick={{ fontSize: 10, fill: '#9CA3AF' }} axisLine={false} tickLine={false} width={34} domain={['dataMin - 10', 'dataMax + 10']} />
                                                <Tooltip
                                                    formatter={value => [`${value ?? 0} W`, 'FTP']}
                                                    contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #E5E7EB' }}
                                                />
                                                <Line type="monotone" dataKey="value" stroke={hex('text', 'indigo-600')} strokeWidth={2.5} dot={{ r: 3.5, fill: hex('text', 'indigo-600'), strokeWidth: 0 }} activeDot={{ r: 5 }} />
                                            </LineChart>
                                        </ResponsiveContainer>
                                    </div>
                                )}
                            </div>
                        );
                    })()}
                </div>
            )}

            {/* ================= TIMELINE TAB ================= */}
            {tab === 'timeline' && (
                <StatsTimelinePanel
                    activityMode={activityMode}
                    initialRange={timelineRange}
                    availableYears={years}
                />
            )}

            {tab === 'leaderboard' && <LeaderboardPanel activityMode={activityMode} />}

            {/* ================= EXPLORATION TAB ================= */}
            {tab === 'exploration' && (
                <div className="space-y-5">
                    {/* New Ground Ring Gauge + Summary */}
                    {(() => {
                        const pct = Math.max(0, Math.min(100, stats.explorationPct ?? 0));
                        const r = 34;
                        const circ = 2 * Math.PI * r;
                        const offset = circ * (1 - pct / 100);
                        return (
                            <div className="bg-gradient-to-br from-indigo-50 to-sky-50 border border-indigo-100 rounded-2xl p-4 flex items-center gap-5 flex-wrap sm:flex-nowrap">
                                <div className="relative w-20 h-20 flex-shrink-0">
                                    <svg className="w-20 h-20 -rotate-90" viewBox="0 0 80 80">
                                        <circle cx="40" cy="40" r={r} fill="none" stroke="currentColor" strokeWidth="7" className="text-indigo-200/70" />
                                        <circle cx="40" cy="40" r={r} fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeDasharray={circ} strokeDashoffset={offset} className="text-indigo-600" />
                                    </svg>
                                    <div className="absolute inset-0 flex flex-col items-center justify-center">
                                        <span className="text-base font-black text-indigo-950 tabular-nums leading-none">{Math.round(pct)}%</span>
                                        <span className="text-[9px] font-semibold text-indigo-600 uppercase">new</span>
                                    </div>
                                </div>
                                <div className="flex-1 min-w-0">
                                    <div className="text-xs font-bold text-indigo-700 uppercase tracking-wider">Unique Roads Covered</div>
                                    <div className="text-2xl font-black text-indigo-950 tabular-nums mt-0.5">
                                        {dist(stats.totalUniqueMiles ?? 0).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} {dUnit}
                                    </div>
                                    <p className="text-xs text-indigo-800/80 mt-1">
                                        Deduplicated outdoor coverage across {stats.bikingStats?.cities.length ?? 0} cities in {stats.bikingStats?.countries.length ?? 0} {stats.bikingStats?.countries.length === 1 ? 'country' : 'countries'}.
                                    </p>
                                </div>
                            </div>
                        );
                    })()}

                    {/* Geography Drill-Down */}
                    <div>
                        <div className="flex items-center justify-between mb-2.5">
                            <h3 className="text-xs font-bold text-gray-700 uppercase tracking-wider">Locations Covered</h3>
                            <span className="text-[11px] text-gray-400">tap to drill down</span>
                        </div>
                        <div className="grid grid-cols-4 gap-2.5">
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
                                        className={`rounded-xl border p-3 text-center transition-all ${active ? `ring-2 ${ring}` : accent}`}
                                    >
                                        <Icon className={`w-4 h-4 mx-auto mb-1 ${iconColor}`} />
                                        <div className={`text-[10px] font-bold uppercase tracking-wider ${text} opacity-80`}>{label}</div>
                                        <div className={`text-2xl font-black ${text} leading-tight tabular-nums`}>{count}</div>
                                        <ChevronDown className={`w-3 h-3 mx-auto mt-0.5 ${text} opacity-60 transition-transform ${active ? 'rotate-180' : ''}`} />
                                    </button>
                                );
                            })}
                        </div>

                        {drill.length > 0 && stats.bikingStats && (() => {
                            const step = drill[drill.length - 1];
                            const tile = GEO_TILES.find(t => t.key === step.level)!;
                            const legacyShape = stats.bikingStats!.states.length > 0 && typeof (stats.bikingStats!.states[0] as unknown) === 'string';
                            const items = legacyShape ? [] : itemsForStep(stats.bikingStats!, step);
                            const child = CHILD_LEVEL[step.level];
                            return (
                                <div className="mt-2.5 rounded-xl border border-gray-200 bg-gray-50/70 overflow-hidden">
                                    <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-gray-200 bg-white">
                                        <div className="flex items-center gap-1 text-xs min-w-0 flex-wrap">
                                            {drill.map((s, i) => (
                                                <span key={i} className="flex items-center gap-1">
                                                    {i > 0 && <ChevronRight className="w-3 h-3 text-gray-300 flex-shrink-0" />}
                                                    <button
                                                        type="button"
                                                        onClick={() => setDrill(drill.slice(0, i + 1))}
                                                        className={`truncate ${i === drill.length - 1 ? 'font-semibold text-gray-900' : 'text-gray-500 hover:text-gray-700'}`}
                                                    >
                                                        {s.label}
                                                    </button>
                                                </span>
                                            ))}
                                            <span className="text-gray-400">· {items.length}</span>
                                        </div>
                                        <button type="button" onClick={() => setDrill([])} className="text-gray-400 hover:text-gray-600 flex-shrink-0">
                                            <X className="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                    {items.length === 0 ? (
                                        <p className="px-3 py-4 text-sm text-gray-500 text-center flex items-center justify-center gap-2">
                                            {(legacyShape || stats.refreshing) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                            {legacyShape || stats.refreshing ? 'Updating your locations…' : 'None detected yet.'}
                                        </p>
                                    ) : (
                                        <ul className="max-h-56 overflow-y-auto p-1.5 grid grid-cols-1 sm:grid-cols-2 gap-1">
                                            {items.map((it, idx) => (
                                                <li key={`${it.name}-${idx}`}>
                                                    <button
                                                        type="button"
                                                        disabled={!child}
                                                        onClick={child ? () => setDrill([...drill, { level: child, label: it.name, country: it.country, state: it.state, county: it.county }]) : undefined}
                                                        className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-sm text-left text-gray-700 ${child ? 'hover:bg-white cursor-pointer' : 'cursor-default'}`}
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

                    {/* Top Cities */}
                    <div>
                        <div className="flex items-center justify-between mb-2.5">
                            <h3 className="text-xs font-bold text-gray-700 uppercase tracking-wider">Top Cities by Road Coverage</h3>
                            <span className="text-[11px] text-gray-400">covered ÷ total roads</span>
                        </div>
                        {!stats.cities || stats.cities.length === 0 ? (
                            <p className="text-sm text-gray-500">No cities detected yet.</p>
                        ) : (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                {[...stats.cities].sort((a, b) => b.percent - a.percent).map((c, i) => {
                                    const pct = Math.min(100, c.percent);
                                    const barColor = c.percent >= 25 ? 'bg-emerald-500' : c.percent >= 5 ? 'bg-teal-500' : 'bg-sky-400';
                                    return (
                                        <div key={`${c.name}-${c.state ?? ''}`} className="bg-gray-50 border border-gray-200/80 rounded-xl p-3">
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="flex items-center gap-2 min-w-0">
                                                    <span className="flex-shrink-0 w-5 h-5 rounded-full bg-white border border-gray-200 text-gray-600 text-[11px] font-bold flex items-center justify-center">{i + 1}</span>
                                                    <div className="min-w-0">
                                                        <div className="font-semibold text-sm text-gray-900 truncate">{c.name}{c.state ? `, ${c.state}` : ''}</div>
                                                        <div className="text-[11px] text-gray-500">{c.activityCount} {c.activityCount === 1 ? activityNoun : activityNounPlural}</div>
                                                    </div>
                                                </div>
                                                <div className="text-right flex-shrink-0">
                                                    <div className="text-base font-black text-gray-900 tabular-nums">{c.percent.toFixed(1)}%</div>
                                                    <div className="text-[10px] text-gray-500 tabular-nums">{dist(c.riddenMiles).toFixed(0)} / {dist(c.totalMiles).toFixed(0)} {dUnit}</div>
                                                </div>
                                            </div>
                                            {c.totalMiles > 0 && (
                                                <div className="mt-2 h-1.5 bg-gray-200/80 rounded-full overflow-hidden">
                                                    <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
