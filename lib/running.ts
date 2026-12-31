import { distanceFromMiles, distanceUnit, type UnitSystem } from './units';
import type { ActivityRef } from './statsInsights';

const METERS_PER_MILE = 1609.344;
const METERS_TO_FEET = 3.28084;
const SECONDS_PER_HOUR = 3600;
const DAY_MS = 24 * 60 * 60 * 1000;
const MPH_PER_METER_PER_MINUTE = 60 / METERS_PER_MILE;

export type RunKind = 'run' | 'trail' | 'walk';

// Running mode covers everything on foot (#88), but pace only means something for actual runs.
export function runKind(type: string | undefined): RunKind {
    const t = type?.toLowerCase();
    if (t === 'trailrun') return 'trail';
    return t === 'run' || t === 'virtualrun' ? 'run' : 'walk';
}

export interface RunTypeTotals { rides: number; miles: number; elevationFeet: number; hours: number }

export interface RunTypeSplit {
    runMiles: number; trailMiles: number; walkMiles: number;
    runHours: number; trailHours: number; walkHours: number;
}

export interface RunTypeBreakdown extends Record<RunKind, RunTypeTotals> {
    perYear: ({ year: number } & RunTypeSplit)[];
}

export const emptyRunSplit = (): RunTypeSplit => ({ runMiles: 0, trailMiles: 0, walkMiles: 0, runHours: 0, trailHours: 0, walkHours: 0 });

export function addToRunSplit(split: RunTypeSplit, kind: RunKind, miles: number, hours: number): void {
    split[`${kind}Miles`] += miles;
    split[`${kind}Hours`] += hours;
}

// Arrays are parallel, distances/elevations in meters, as in computeRideTypeBreakdown.
export function computeRunTypeBreakdown(types: string[], distancesM: number[], elevationsM: number[], startDates: string[], movingTimesS: number[]): RunTypeBreakdown {
    const empty = (): RunTypeTotals => ({ rides: 0, miles: 0, elevationFeet: 0, hours: 0 });
    const breakdown: RunTypeBreakdown = { run: empty(), trail: empty(), walk: empty(), perYear: [] };
    const perYear = new Map<number, RunTypeBreakdown['perYear'][number]>();
    types.forEach((type, i) => {
        const kind = runKind(type);
        const miles = (distancesM[i] || 0) / METERS_PER_MILE;
        const hours = (movingTimesS[i] || 0) / SECONDS_PER_HOUR;
        const totals = breakdown[kind];
        totals.rides += 1;
        totals.miles += miles;
        totals.hours += hours;
        totals.elevationFeet += (elevationsM[i] || 0) * METERS_TO_FEET;
        const year = Number(startDates[i]?.slice(0, 4));
        if (!year) return;
        const y = perYear.get(year) ?? { year, ...emptyRunSplit() };
        addToRunSplit(y, kind, miles, hours);
        perYear.set(year, y);
    });
    breakdown.perYear = [...perYear.values()].sort((a, b) => a.year - b.year);
    return breakdown;
}

// Minutes per mile or kilometer.
export function paceFromMph(mph: number, units: UnitSystem): number {
    return 60 / distanceFromMiles(mph, units);
}

export function formatPaceMinutes(minutes: number): string {
    const seconds = Math.round(minutes * 60);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function formatPace(mph: number, units: UnitSystem): string {
    return mph > 0 ? formatPaceMinutes(paceFromMph(mph, units)) : '—';
}

export const paceUnit = (units: UnitSystem) => `/${distanceUnit(units)}`;

export function formatRaceTime(seconds: number): string {
    const s = Math.round(seconds);
    const mm = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

// Distance covered per heartbeat: the running counterpart of watts per beat.
export function metersPerBeat(distanceM: number, movingTimeS: number, avgHr: number): number {
    return distanceM > 0 && movingTimeS > 0 && avgHr > 0 ? distanceM / ((movingTimeS / 60) * avgHr) : 0;
}

export function strideFromMeters(meters: number, units: UnitSystem): number {
    return units === 'metric' ? meters : meters * METERS_TO_FEET;
}

export const strideUnit = (units: UnitSystem) => `${units === 'metric' ? 'm' : 'ft'}/beat`;

// Daniels and Gilbert's formulas: the oxygen a speed costs, and the share of VO2 max that can be held for a time.
const oxygenCost = (metersPerMinute: number) => -4.6 + 0.182258 * metersPerMinute + 0.000104 * metersPerMinute ** 2;
const sustainableShare = (minutes: number) => 0.8 + 0.1894393 * Math.exp(-0.012778 * minutes) + 0.2989558 * Math.exp(-0.1932605 * minutes);

export function estimateVo2Max(distanceM: number, seconds: number): number {
    const minutes = seconds / 60;
    return oxygenCost(distanceM / minutes) / sustainableShare(minutes);
}

const speedForOxygen = (vo2: number) => (-0.182258 + Math.sqrt(0.182258 ** 2 + 4 * 0.000104 * (vo2 + 4.6))) / (2 * 0.000104);

// Threshold is the pace a runner can hold for about an hour, near 88% of VO2 max.
const THRESHOLD_SHARE = 0.88;
export const thresholdMph = (vo2Max: number) => speedForOxygen(vo2Max * THRESHOLD_SHARE) * MPH_PER_METER_PER_MINUTE;

export function predictRaceSeconds(vo2Max: number, distanceM: number): number {
    let fast = distanceM / 10, slow = distanceM / 0.5; // 10 m/s down to 0.5 m/s
    for (let i = 0; i < 50; i++) {
        const mid = (fast + slow) / 2;
        if (estimateVo2Max(distanceM, mid) > vo2Max) fast = mid; else slow = mid;
    }
    return slow;
}

export const RACE_DISTANCES = [
    { key: '5k', label: '5K', meters: 5000 },
    { key: '10k', label: '10K', meters: 10_000 },
    { key: 'half', label: 'Half Marathon', meters: 21_097.5 },
    { key: 'marathon', label: 'Marathon', meters: 42_195 },
] as const;

export interface RaceBest {
    key: typeof RACE_DISTANCES[number]['key'];
    seconds: number;
    activity?: ActivityRef;
}

export interface RunEfficiencyPoint { month: string; metersPerBeat: number }
export interface ThresholdPoint { month: string; mph: number }

export interface RunInsights {
    runs: number;
    avgMph: number;
    bests: RaceBest[];
    // From the best run of the last 90 days.
    fitness: { vo2Max: number; thresholdMph: number; activity?: ActivityRef } | null;
    peakThresholdMph: number | null;
    monthlyThreshold: ThresholdPoint[];
    metersPerBeat: number | null;
    monthlyEfficiency: RunEfficiencyPoint[];
}

export interface RunInput {
    id?: string;
    name?: string;
    distanceM: number;
    movingTimeS: number;
    startDate: string;
    avgHr?: number;
    kind?: RunKind;
    isVirtual?: boolean;
}

// A race measured by GPS often reads a little short.
const SHORT_BY = 0.985;
// Faster than any world record: a drive home with the watch still running, or bad GPS.
const MAX_BELIEVABLE_VO2 = 85;
const MIN_FITNESS_METERS = 3000;
const MIN_FITNESS_SECONDS = 12 * 60;
const FITNESS_WINDOW_DAYS = 90;
const MAX_MONTHS = 18;

export function computeRunInsights(activities: RunInput[], now: Date = new Date()): RunInsights | undefined {
    const runs = activities.filter(a => a.kind && a.kind !== 'walk' && a.distanceM > 0 && a.movingTimeS > 0);
    if (runs.length === 0) return undefined;

    const refOf = (a: RunInput): ActivityRef | undefined => a.id ? { id: a.id, ...(a.name ? { name: a.name } : {}), ...(a.startDate ? { date: a.startDate } : {}) } : undefined;
    const withRef = (a: RunInput) => { const activity = refOf(a); return activity ? { activity } : {}; };
    // Treadmill distance is a guess, so it can't set a best or a threshold.
    const measured = runs.filter(a => !a.isVirtual && estimateVo2Max(a.distanceM, a.movingTimeS) <= MAX_BELIEVABLE_VO2);

    // A run's average pace is a time it surely beat over some stretch, so this never flatters.
    const bests: RaceBest[] = [];
    for (const { key, meters } of RACE_DISTANCES) {
        let best: RunInput | null = null;
        for (const a of measured) {
            if (a.distanceM < meters * SHORT_BY) continue;
            if (!best || a.distanceM / a.movingTimeS > best.distanceM / best.movingTimeS) best = a;
        }
        if (best) bests.push({ key, seconds: meters / (best.distanceM / best.movingTimeS), ...withRef(best) });
    }

    const efforts = measured
        .filter(a => a.distanceM >= MIN_FITNESS_METERS && a.movingTimeS >= MIN_FITNESS_SECONDS)
        .map(a => ({ a, at: Date.parse(a.startDate), vo2Max: estimateVo2Max(a.distanceM, a.movingTimeS) }))
        .filter(e => !Number.isNaN(e.at));
    const bestIn = (untilMs: number) => efforts
        .filter(e => e.at < untilMs && e.at >= untilMs - FITNESS_WINDOW_DAYS * DAY_MS)
        .reduce<(typeof efforts)[number] | null>((best, e) => (!best || e.vo2Max > best.vo2Max ? e : best), null);

    const current = bestIn(now.getTime() + DAY_MS);
    // One point per month with a run, from the best run of the 90 days before it ended.
    const months = [...new Set(efforts.map(e => e.a.startDate.slice(0, 7)))].sort();
    const thresholds = months.map(month => {
        const [y, m] = month.split('-').map(Number);
        return { month, mph: thresholdMph(bestIn(Date.UTC(y, m, 1))!.vo2Max) };
    });

    let meters = 0, seconds = 0;
    let beatMeters = 0, beats = 0;
    const byMonth = new Map<string, { meters: number; beats: number }>();
    for (const a of runs) {
        meters += a.distanceM;
        seconds += a.movingTimeS;
        if (!a.avgHr || a.avgHr < 40 || a.avgHr > 230) continue;
        const runBeats = (a.movingTimeS / 60) * a.avgHr;
        beatMeters += a.distanceM;
        beats += runBeats;
        const month = a.startDate.slice(0, 7);
        if (month.length < 7) continue;
        const total = byMonth.get(month) ?? { meters: 0, beats: 0 };
        total.meters += a.distanceM;
        total.beats += runBeats;
        byMonth.set(month, total);
    }

    return {
        runs: runs.length,
        avgMph: meters / METERS_PER_MILE / (seconds / SECONDS_PER_HOUR),
        bests,
        fitness: current ? { vo2Max: current.vo2Max, thresholdMph: thresholdMph(current.vo2Max), ...withRef(current.a) } : null,
        peakThresholdMph: thresholds.length > 0 ? Math.max(...thresholds.map(t => t.mph)) : null,
        monthlyThreshold: thresholds.slice(-MAX_MONTHS),
        metersPerBeat: beats > 0 ? beatMeters / beats : null,
        monthlyEfficiency: [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-MAX_MONTHS)
            .map(([month, t]) => ({ month, metersPerBeat: t.meters / t.beats })),
    };
}
