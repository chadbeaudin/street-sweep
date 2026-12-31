import { computeRunInsights, metersPerBeat, type RunInsights, type RunKind } from './running';
import type { ActivityMode } from './stats';

const METERS_PER_MILE = 1609.344;
const METERS_PER_KM = 1000;
const METERS_TO_FEET = 3.28084;
const SECONDS_PER_HOUR = 3600;
const EVEREST_FEET = 29029;
const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;

export interface ActivityRef {
    id: string;
    name?: string;
    date?: string;
}

export interface EddingtonStat {
    value: number;
    nextTarget: number;
    daysNeeded: number;
}

export interface DurationBucket {
    key: 'short' | 'standard' | 'endurance' | 'epic';
    label: string;
    rides: number;
    hours: number;
}

export interface YtdComparison {
    year: number;
    hours: number;
    prevHours: number;
    miles: number;
    prevMiles: number;
    elevationFeet: number;
    prevElevationFeet: number;
    rides: number;
    prevRides: number;
}

export interface DayOfWeekStat {
    day: string;
    rides: number;
    hours: number;
    miles: number;
}

export interface SeasonalityStat {
    month: string;
    avgHours: number;
    avgMiles: number;
    totalHours: number;
    rides: number;
}

export interface PeakMonthStat {
    month: string; // YYYY-MM
    hours: number;
    miles: number;
    rides: number;
}

export interface StreakRange {
    startDate: string; // YYYY-MM-DD (inclusive)
    endDate: string;   // YYYY-MM-DD (inclusive)
}

export interface MonthlyEfficiencyPoint {
    month: string; // YYYY-MM
    ef: number; // weighted watts / avg HR
    avgWeightedWatts: number;
    avgHr: number;
    rides: number;
}

export interface PowerInsights {
    ridesWithPower: number;
    totalKj: number;
    avgKjPerHour: number;
    avgWatts: number;
    avgWeightedWatts: number;
    peakWeightedWatts: number;
    peakWeightedWattsActivity?: ActivityRef;
    maxWatts: number;
    maxWattsActivity?: ActivityRef;
    avgVariabilityIndex: number | null;
    monthlyEfficiency: MonthlyEfficiencyPoint[];
}

export interface HrIntensityBucket {
    key: 'easy' | 'tempo' | 'hard';
    label: string;
    rides: number;
    hours: number;
}

export interface HeartRateInsights {
    ridesWithHr: number;
    avgHr: number;
    observedMaxHr: number;
    observedMaxHrActivity?: ActivityRef;
    recentMaxHr: number;
    recentMaxHrActivity?: ActivityRef;
    avgAerobicEfficiency: number | null;
    intensityBuckets: HrIntensityBucket[];
}

export type MomentumStatus = 'steady' | 'ramping' | 'tapering' | 'returning' | 'quiet';

export interface RollingWindowStat {
    days: 7 | 14 | 28;
    hours: number;
    prevHours: number;
    miles: number;
    prevMiles: number;
    elevationFeet: number;
    prevElevationFeet: number;
    rides: number;
    prevRides: number;
    activeDays: number;
    prevActiveDays: number;
    avgWeightedWatts: number | null;
    prevAvgWeightedWatts: number | null;
    // Watts per heartbeat when cycling, meters per heartbeat when running.
    avgEfficiency: number | null;
    prevAvgEfficiency: number | null;
    // Runs only, so walks don't slow it down. Absent when cycling.
    avgRunMph?: number | null;
    prevAvgRunMph?: number | null;
    status: MomentumStatus;
}

export interface WeeklyTrendPoint {
    weekStart: string; // YYYY-MM-DD (Monday UTC)
    hours: number;
    miles: number;
    elevationFeet: number;
    rides: number;
    rolling4wkHours: number;
    rolling4wkMiles: number;
    avgWeightedWatts: number | null;
    avgEfficiency: number | null;
    avgRunMph?: number | null;
}

export interface RecentTrends {
    windows: {
        d7: RollingWindowStat;
        d14: RollingWindowStat;
        d28: RollingWindowStat;
    };
    weekly12: WeeklyTrendPoint[];
}

export interface DailyEffortEntry {
    date: string; // YYYY-MM-DD (local activity date)
    hours: number;
    powerWork: number; // sum(hours * wp^2); divide by ftp^2 * 100 for power load
    powerHours: number;
    hrWeightedSum: number; // non-power rides with HR: sum(hours * avgHr)
    hrHours: number;
    allHrWeightedSum: number; // all rides with HR: sum(hours * avgHr)
    allHrHours: number;
    fallbackHours: number; // rides with neither power nor HR
    // Runs with no HR, whose load comes from pace instead.
    paceWork?: number; // sum(hours * mph^2); divide by threshold mph^2 * 100
    paceHours?: number;
}

export interface RiderInsights {
    avgRideHours: number;
    longestRideHours: number;
    longestRideHoursActivity?: ActivityRef;
    longestRideDistanceActivity?: ActivityRef;
    biggestClimbActivity?: ActivityRef;
    avgSpeedMph: number;
    climbingRateFtPerMi: number;
    everests: number;
    eddington: {
        miles: EddingtonStat;
        km: EddingtonStat;
        minutes?: EddingtonStat;
        elevationFeet100?: EddingtonStat;
        elevationMeters100?: EddingtonStat;
    };
    durationBuckets: DurationBucket[];
    ytd: YtdComparison;
    streaks: {
        currentWeeks: number;
        currentRange?: StreakRange;
        longestWeeks: number;
        longestRange?: StreakRange;
        peakMonth: PeakMonthStat | null;
    };
    dayOfWeek: DayOfWeekStat[];
    seasonality: SeasonalityStat[];
    power?: PowerInsights;
    heartRate?: HeartRateInsights;
    recentTrends?: RecentTrends;
    dailyEffort?: DailyEffortEntry[];
    running?: RunInsights;
}

export interface InsightActivityInput {
    id?: string;
    name?: string;
    distanceM: number;
    elevationM: number;
    startDate: string;
    movingTimeS: number;
    deviceWatts?: boolean;
    avgWatts?: number;
    weightedWatts?: number;
    maxWatts?: number;
    kilojoules?: number;
    avgHr?: number;
    maxHr?: number;
    sufferScore?: number;
    kind?: RunKind; // running mode only
    isVirtual?: boolean;
}

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function computeEddington(dailyDistances: number[]): EddingtonStat {
    const sorted = dailyDistances.filter(d => d > 0).sort((a, b) => b - a);
    let e = 0;
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] >= i + 1) e = i + 1;
        else break;
    }
    const nextTarget = e + 1;
    const qualifying = sorted.filter(d => d >= nextTarget).length;
    return {
        value: e,
        nextTarget,
        daysNeeded: Math.max(1, nextTarget - qualifying),
    };
}

// Returns UTC Monday 00:00:00Z timestamp for the ISO week containing `date`.
function weekStartMs(date: Date): number {
    const utcDay = (date.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - utcDay);
}

function monthDayKey(month: number, day: number): number {
    return month * 100 + day;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface TrendSample {
    dayMs: number;
    dayKey: string;
    weekStart: number;
    hours: number;
    miles: number;
    elevFt: number;
    npWatts: number;
    ef: number;
    runMiles: number;
    runHours: number;
}

export function classifyMomentum(hours: number, prevHours: number): MomentumStatus {
    if (hours <= 0 && prevHours <= 0) return 'quiet';
    if (prevHours <= 0 && hours > 0) return 'returning';
    const ratio = (hours - prevHours) / prevHours;
    if (ratio >= 0.15) return 'ramping';
    if (ratio <= -0.15) return 'tapering';
    return 'steady';
}

function summarizeWindow(samples: TrendSample[], startMs: number, endMs: number) {
    let hours = 0;
    let miles = 0;
    let elevationFeet = 0;
    let rides = 0;
    let npSum = 0;
    let npWeight = 0;
    let efSum = 0;
    let efWeight = 0;
    let runMiles = 0;
    let runHours = 0;
    const days = new Set<string>();

    for (const s of samples) {
        if (s.dayMs < startMs || s.dayMs > endMs) continue;
        hours += s.hours;
        miles += s.miles;
        elevationFeet += s.elevFt;
        rides += 1;
        days.add(s.dayKey);
        const w = s.hours > 0 ? s.hours : 1;
        if (s.npWatts > 0) { npSum += s.npWatts * w; npWeight += w; }
        if (s.ef > 0) { efSum += s.ef * w; efWeight += w; }
        runMiles += s.runMiles;
        runHours += s.runHours;
    }

    return {
        hours,
        miles,
        elevationFeet,
        rides,
        activeDays: days.size,
        avgWeightedWatts: npWeight > 0 ? npSum / npWeight : null,
        avgEfficiency: efWeight > 0 ? efSum / efWeight : null,
        avgRunMph: runHours > 0 ? runMiles / runHours : null,
    };
}

function buildRollingWindow(samples: TrendSample[], todayMs: number, days: 7 | 14 | 28, mode: ActivityMode): RollingWindowStat {
    const currStart = todayMs - (days - 1) * MS_PER_DAY;
    const prevEnd = currStart - MS_PER_DAY;
    const prevStart = prevEnd - (days - 1) * MS_PER_DAY;
    const curr = summarizeWindow(samples, currStart, todayMs);
    const prev = summarizeWindow(samples, prevStart, prevEnd);
    return {
        days,
        hours: curr.hours,
        prevHours: prev.hours,
        miles: curr.miles,
        prevMiles: prev.miles,
        elevationFeet: curr.elevationFeet,
        prevElevationFeet: prev.elevationFeet,
        rides: curr.rides,
        prevRides: prev.rides,
        activeDays: curr.activeDays,
        prevActiveDays: prev.activeDays,
        avgWeightedWatts: curr.avgWeightedWatts,
        prevAvgWeightedWatts: prev.avgWeightedWatts,
        avgEfficiency: curr.avgEfficiency,
        prevAvgEfficiency: prev.avgEfficiency,
        ...(mode === 'running' ? { avgRunMph: curr.avgRunMph, prevAvgRunMph: prev.avgRunMph } : {}),
        status: classifyMomentum(curr.hours, prev.hours),
    };
}

function computeRecentTrends(samples: TrendSample[], now: Date, mode: ActivityMode): RecentTrends {
    const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const thisWeek = weekStartMs(now);

    // Compute 15 weeks so the oldest of the 12 displayed weeks has a full 4-week rolling average.
    const rawWeeks: {
        weekStartMs: number;
        weekStart: string;
        hours: number;
        miles: number;
        elevationFeet: number;
        rides: number;
        npSum: number;
        npWeight: number;
        efSum: number;
        efWeight: number;
        runMiles: number;
        runHours: number;
    }[] = [];
    const byWeek = new Map<number, typeof rawWeeks[number]>();

    for (let i = 14; i >= 0; i--) {
        const ws = thisWeek - i * MS_PER_WEEK;
        const entry = {
            weekStartMs: ws,
            weekStart: new Date(ws).toISOString().slice(0, 10),
            hours: 0,
            miles: 0,
            elevationFeet: 0,
            rides: 0,
            npSum: 0,
            npWeight: 0,
            efSum: 0,
            efWeight: 0,
            runMiles: 0,
            runHours: 0,
        };
        rawWeeks.push(entry);
        byWeek.set(ws, entry);
    }

    for (const s of samples) {
        const wk = byWeek.get(s.weekStart);
        if (!wk) continue;
        wk.hours += s.hours;
        wk.miles += s.miles;
        wk.elevationFeet += s.elevFt;
        wk.rides += 1;
        const w = s.hours > 0 ? s.hours : 1;
        if (s.npWatts > 0) { wk.npSum += s.npWatts * w; wk.npWeight += w; }
        if (s.ef > 0) { wk.efSum += s.ef * w; wk.efWeight += w; }
        wk.runMiles += s.runMiles;
        wk.runHours += s.runHours;
    }

    const weekly12: WeeklyTrendPoint[] = [];
    for (let i = 3; i < rawWeeks.length; i++) {
        const w = rawWeeks[i];
        let sumH = 0;
        let sumM = 0;
        for (let k = i - 3; k <= i; k++) {
            sumH += rawWeeks[k].hours;
            sumM += rawWeeks[k].miles;
        }
        weekly12.push({
            weekStart: w.weekStart,
            hours: w.hours,
            miles: w.miles,
            elevationFeet: w.elevationFeet,
            rides: w.rides,
            rolling4wkHours: sumH / 4,
            rolling4wkMiles: sumM / 4,
            avgWeightedWatts: w.npWeight > 0 ? w.npSum / w.npWeight : null,
            avgEfficiency: w.efWeight > 0 ? w.efSum / w.efWeight : null,
            ...(mode === 'running' ? { avgRunMph: w.runHours > 0 ? w.runMiles / w.runHours : null } : {}),
        });
    }

    return {
        windows: {
            d7: buildRollingWindow(samples, todayMs, 7, mode),
            d14: buildRollingWindow(samples, todayMs, 14, mode),
            d28: buildRollingWindow(samples, todayMs, 28, mode),
        },
        weekly12,
    };
}

export function computeRiderInsights(
    activities: InsightActivityInput[],
    now: Date = new Date(),
    mode: ActivityMode = 'cycling',
): RiderInsights {
    let totalMiles = 0;
    let totalHours = 0;
    let hoursWithDistance = 0; // a trainer without a speed sensor records time but no miles
    let totalElevationFeet = 0;
    let timedRides = 0;
    let longestRideHours = 0;
    let longestRideHoursActivity: ActivityRef | undefined;
    let longestRideMiles = 0;
    let longestRideDistanceActivity: ActivityRef | undefined;
    let biggestClimbFeet = 0;
    let biggestClimbActivity: ActivityRef | undefined;

    const toActivityRef = (act: InsightActivityInput): ActivityRef | undefined => {
        if (!act.id) return undefined;
        return {
            id: act.id,
            ...(act.name ? { name: act.name } : {}),
            ...(act.startDate ? { date: act.startDate } : {}),
        };
    };

    const dailyMiles = new Map<string, number>();
    const dailyKm = new Map<string, number>();
    const dailyMinutes = new Map<string, number>();
    const dailyElevFeet100 = new Map<string, number>();
    const dailyElevMeters100 = new Map<string, number>();
    const activeWeekStarts = new Set<number>();
    const activeYears = new Set<number>();
    const monthTotals = new Map<string, { hours: number; miles: number; rides: number }>();

    // Runs are far shorter than rides, so cycling's buckets would put nearly all of them in the first.
    const [bucketLimits, bucketLabels] = mode === 'running'
        ? [[0.5, 1, 1.5], ['< 30m', '30–60m', '1–1.5h', '1.5h+']]
        : [[1, 2, 4], ['< 1h', '1–2h', '2–4h', '4h+']];
    const durationBuckets: DurationBucket[] = (['short', 'standard', 'endurance', 'epic'] as const)
        .map((key, i) => ({ key, label: bucketLabels[i], rides: 0, hours: 0 }));

    const dayOfWeek: DayOfWeekStat[] = DAY_LABELS.map(day => ({ day, rides: 0, hours: 0, miles: 0 }));
    const seasonalRaw = MONTH_LABELS.map(month => ({ month, totalHours: 0, totalMiles: 0, rides: 0 }));

    const currentYear = now.getUTCFullYear();
    const todayMd = monthDayKey(now.getUTCMonth() + 1, now.getUTCDate());
    const oneYearAgoMs = now.getTime() - 365 * 24 * 60 * 60 * 1000;

    let ridesWithPower = 0;
    let totalKj = 0;
    let kjHours = 0;
    let avgWattsWeightSum = 0;
    let avgWattsWeighted = 0;
    let npWeightSum = 0;
    let npWeighted = 0;
    let peakWeightedWatts = 0;
    let peakWeightedWattsActivity: ActivityRef | undefined;
    let maxWatts = 0;
    let maxWattsActivity: ActivityRef | undefined;
    let viWeightSum = 0;
    let viWeighted = 0;

    let ridesWithHr = 0;
    let hrWeightSum = 0;
    let hrWeighted = 0;
    let efWeightSum = 0;
    let efWeighted = 0;
    const hrSamples: { avgHr: number; hours: number }[] = [];
    const allMaxHrs: { val: number; ref?: ActivityRef }[] = [];
    const recentMaxHrs: { val: number; ref?: ActivityRef }[] = [];
    const monthlyEf = new Map<string, { wSum: number; hrSum: number; weight: number; rides: number }>();
    const trendSamples: TrendSample[] = [];
    const dailyEffortMap = new Map<string, DailyEffortEntry>();
    const effortCutoffMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 180 * 24 * 60 * 60 * 1000;

    const ytd: YtdComparison = {
        year: currentYear,
        hours: 0,
        prevHours: 0,
        miles: 0,
        prevMiles: 0,
        elevationFeet: 0,
        prevElevationFeet: 0,
        rides: 0,
        prevRides: 0,
    };

    for (const act of activities) {
        const distM = Math.max(0, act.distanceM || 0);
        const elevM = Math.max(0, act.elevationM || 0);
        const secs = Math.max(0, act.movingTimeS || 0);
        const miles = distM / METERS_PER_MILE;
        const km = distM / METERS_PER_KM;
        const elevFt = elevM * METERS_TO_FEET;
        const hours = secs / SECONDS_PER_HOUR;

        totalMiles += miles;
        totalElevationFeet += elevFt;
        totalHours += hours;
        if (miles > 0) hoursWithDistance += hours;

        if (miles > longestRideMiles) {
            longestRideMiles = miles;
            longestRideDistanceActivity = toActivityRef(act);
        }
        if (elevFt > biggestClimbFeet) {
            biggestClimbFeet = elevFt;
            biggestClimbActivity = toActivityRef(act);
        }

        if (hours > 0) {
            timedRides += 1;
            if (hours > longestRideHours) {
                longestRideHours = hours;
                longestRideHoursActivity = toActivityRef(act);
            }
            const limit = bucketLimits.findIndex(max => hours < max);
            const bucket = durationBuckets[limit === -1 ? 3 : limit];
            bucket.rides += 1;
            bucket.hours += hours;
        }

        const timeWeight = hours > 0 ? hours : 1;
        const avgHr = act.avgHr && act.avgHr >= 40 && act.avgHr <= 230 ? act.avgHr : 0;
        const maxHr = act.maxHr && act.maxHr >= 60 && act.maxHr <= 230 ? act.maxHr : 0;
        const parsedForHr = act.startDate && act.startDate.length >= 10 ? new Date(act.startDate) : null;
        const parsedMs = parsedForHr && !Number.isNaN(parsedForHr.getTime()) ? parsedForHr.getTime() : null;

        if (avgHr > 0 || maxHr > 0) {
            ridesWithHr += 1;
            if (avgHr > 0) {
                hrWeighted += avgHr * timeWeight;
                hrWeightSum += timeWeight;
                hrSamples.push({ avgHr, hours });
            }
            if (maxHr > 0) {
                const ref = toActivityRef(act);
                allMaxHrs.push({ val: maxHr, ref });
                if (parsedMs !== null && parsedMs >= oneYearAgoMs) recentMaxHrs.push({ val: maxHr, ref });
            }
        }

        if (act.deviceWatts) {
            const aw = act.avgWatts && act.avgWatts > 0 ? act.avgWatts : 0;
            const np = act.weightedWatts && act.weightedWatts > 0 ? act.weightedWatts : 0;
            const mw = act.maxWatts && act.maxWatts > 0 ? act.maxWatts : 0;
            const kj = act.kilojoules && act.kilojoules > 0 ? act.kilojoules : (aw > 0 && secs > 0 ? (aw * secs) / 1000 : 0);
            if (aw > 0 || np > 0 || kj > 0) {
                ridesWithPower += 1;
                if (kj > 0) {
                    totalKj += kj;
                    if (hours > 0) kjHours += hours;
                }
                if (aw > 0) {
                    avgWattsWeighted += aw * timeWeight;
                    avgWattsWeightSum += timeWeight;
                }
                if (np > 0) {
                    npWeighted += np * timeWeight;
                    npWeightSum += timeWeight;
                    if (np > peakWeightedWatts) {
                        peakWeightedWatts = np;
                        peakWeightedWattsActivity = toActivityRef(act);
                    }
                }
                if (mw > maxWatts) {
                    maxWatts = mw;
                    maxWattsActivity = toActivityRef(act);
                }
                if (np > 0 && aw > 0) {
                    const vi = np / aw;
                    if (vi >= 0.9 && vi <= 2.5) {
                        viWeighted += vi * timeWeight;
                        viWeightSum += timeWeight;
                    }
                }
                const efWatts = np > 0 ? np : aw;
                if (efWatts > 0 && avgHr > 0) {
                    efWeighted += (efWatts / avgHr) * timeWeight;
                    efWeightSum += timeWeight;
                    if (act.startDate && act.startDate.length >= 7) {
                        const ym = act.startDate.slice(0, 7);
                        const cur = monthlyEf.get(ym) ?? { wSum: 0, hrSum: 0, weight: 0, rides: 0 };
                        cur.wSum += efWatts * timeWeight;
                        cur.hrSum += avgHr * timeWeight;
                        cur.weight += timeWeight;
                        cur.rides += 1;
                        monthlyEf.set(ym, cur);
                    }
                }
            }
        }

        const iso = act.startDate;
        if (!iso || iso.length < 10) continue;
        const dayKey = iso.slice(0, 10);
        dailyMiles.set(dayKey, (dailyMiles.get(dayKey) ?? 0) + miles);
        dailyKm.set(dayKey, (dailyKm.get(dayKey) ?? 0) + km);
        dailyMinutes.set(dayKey, (dailyMinutes.get(dayKey) ?? 0) + secs / 60);
        dailyElevFeet100.set(dayKey, (dailyElevFeet100.get(dayKey) ?? 0) + elevFt / 100);
        dailyElevMeters100.set(dayKey, (dailyElevMeters100.get(dayKey) ?? 0) + (act.elevationM || 0) / 100);

        const parsed = new Date(iso);
        if (Number.isNaN(parsed.getTime())) continue;

        const year = parsed.getUTCFullYear();
        const monthIdx = parsed.getUTCMonth();
        const dayOfMonth = parsed.getUTCDate();
        activeYears.add(year);
        const ws = weekStartMs(parsed);
        activeWeekStarts.add(ws);

        const trendNp = act.deviceWatts
            ? ((act.weightedWatts && act.weightedWatts > 0) ? act.weightedWatts : (act.avgWatts && act.avgWatts > 0 ? act.avgWatts : 0))
            : 0;
        const isRun = act.kind !== undefined && act.kind !== 'walk' && distM > 0 && secs > 0;
        const trendEf = mode === 'running'
            ? (isRun ? metersPerBeat(distM, secs, avgHr) : 0)
            : (trendNp > 0 && avgHr > 0 ? trendNp / avgHr : 0);
        const dayMs = Date.UTC(year, monthIdx, dayOfMonth);
        trendSamples.push({
            dayMs,
            dayKey,
            weekStart: ws,
            hours,
            miles,
            elevFt,
            npWatts: trendNp,
            ef: trendEf,
            runMiles: isRun ? miles : 0,
            runHours: isRun ? hours : 0,
        });

        if (hours > 0 && dayMs >= effortCutoffMs) {
            const entry = dailyEffortMap.get(dayKey) ?? {
                date: dayKey,
                hours: 0,
                powerWork: 0,
                powerHours: 0,
                hrWeightedSum: 0,
                hrHours: 0,
                allHrWeightedSum: 0,
                allHrHours: 0,
                fallbackHours: 0,
            };
            entry.hours += hours;
            if (avgHr > 0) {
                entry.allHrWeightedSum += hours * avgHr;
                entry.allHrHours += hours;
            }
            if (trendNp > 0) {
                entry.powerWork += hours * trendNp * trendNp;
                entry.powerHours += hours;
            } else if (avgHr > 0) {
                entry.hrWeightedSum += hours * avgHr;
                entry.hrHours += hours;
            } else {
                entry.fallbackHours += hours;
            }
            if (isRun && avgHr === 0) {
                entry.paceWork = (entry.paceWork ?? 0) + hours * (miles / hours) ** 2;
                entry.paceHours = (entry.paceHours ?? 0) + hours;
            }
            dailyEffortMap.set(dayKey, entry);
        }

        const dowIdx = (parsed.getUTCDay() + 6) % 7;
        dayOfWeek[dowIdx].rides += 1;
        dayOfWeek[dowIdx].hours += hours;
        dayOfWeek[dowIdx].miles += miles;

        seasonalRaw[monthIdx].totalHours += hours;
        seasonalRaw[monthIdx].totalMiles += miles;
        seasonalRaw[monthIdx].rides += 1;

        const ym = iso.slice(0, 7);
        const mt = monthTotals.get(ym) ?? { hours: 0, miles: 0, rides: 0 };
        mt.hours += hours;
        mt.miles += miles;
        mt.rides += 1;
        monthTotals.set(ym, mt);

        const md = monthDayKey(monthIdx + 1, dayOfMonth);
        if (year === currentYear && md <= todayMd) {
            ytd.hours += hours;
            ytd.miles += miles;
            ytd.elevationFeet += elevFt;
            ytd.rides += 1;
        } else if (year === currentYear - 1 && md <= todayMd) {
            ytd.prevHours += hours;
            ytd.prevMiles += miles;
            ytd.prevElevationFeet += elevFt;
            ytd.prevRides += 1;
        }
    }

    const sortedWeeks = Array.from(activeWeekStarts).sort((a, b) => a - b);
    let longestWeeks = 0;
    let longestStartMs: number | null = null;
    let longestEndMs: number | null = null;
    let run = 0;
    let runStartMs: number | null = null;
    for (let i = 0; i < sortedWeeks.length; i++) {
        if (i === 0 || sortedWeeks[i] - sortedWeeks[i - 1] !== MS_PER_WEEK) {
            run = 1;
            runStartMs = sortedWeeks[i];
        } else {
            run += 1;
        }
        if (run > longestWeeks) {
            longestWeeks = run;
            longestStartMs = runStartMs;
            longestEndMs = sortedWeeks[i];
        }
    }
    const longestRange: StreakRange | undefined = longestWeeks > 0 && longestStartMs !== null && longestEndMs !== null
        ? {
            startDate: new Date(longestStartMs).toISOString().slice(0, 10),
            endDate: new Date(longestEndMs + 6 * MS_PER_DAY).toISOString().slice(0, 10),
        }
        : undefined;

    const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const thisWeek = weekStartMs(now);
    const lastWeek = thisWeek - MS_PER_WEEK;
    let currentWeeks = 0;
    const currentEndWeekMs = activeWeekStarts.has(thisWeek) ? thisWeek : (activeWeekStarts.has(lastWeek) ? lastWeek : null);
    let currentStartWeekMs: number | null = null;
    let cursor = currentEndWeekMs;
    while (cursor !== null && activeWeekStarts.has(cursor)) {
        currentWeeks += 1;
        currentStartWeekMs = cursor;
        cursor -= MS_PER_WEEK;
    }
    const currentRange: StreakRange | undefined = currentWeeks > 0 && currentStartWeekMs !== null && currentEndWeekMs !== null
        ? {
            startDate: new Date(currentStartWeekMs).toISOString().slice(0, 10),
            endDate: new Date(Math.min(currentEndWeekMs + 6 * MS_PER_DAY, todayMs)).toISOString().slice(0, 10),
        }
        : undefined;

    let peakMonth: PeakMonthStat | null = null;
    for (const [month, vals] of monthTotals) {
        if (!peakMonth || vals.hours > peakMonth.hours || (vals.hours === peakMonth.hours && vals.miles > peakMonth.miles)) {
            peakMonth = { month, ...vals };
        }
    }

    const yearSpan = Math.max(1, activeYears.size);
    const seasonality: SeasonalityStat[] = seasonalRaw.map(m => ({
        month: m.month,
        avgHours: m.totalHours / yearSpan,
        avgMiles: m.totalMiles / yearSpan,
        totalHours: m.totalHours,
        rides: m.rides,
    }));

    const monthlyEfficiency: MonthlyEfficiencyPoint[] = Array.from(monthlyEf.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(-18)
        .map(([month, v]) => {
            const avgWeightedWatts = v.wSum / v.weight;
            const avgHrVal = v.hrSum / v.weight;
            return {
                month,
                ef: avgWeightedWatts / avgHrVal,
                avgWeightedWatts,
                avgHr: avgHrVal,
                rides: v.rides,
            };
        });

    const power: PowerInsights | undefined = ridesWithPower > 0 ? {
        ridesWithPower,
        totalKj,
        avgKjPerHour: kjHours > 0 ? totalKj / kjHours : 0,
        avgWatts: avgWattsWeightSum > 0 ? avgWattsWeighted / avgWattsWeightSum : 0,
        avgWeightedWatts: npWeightSum > 0 ? npWeighted / npWeightSum : 0,
        peakWeightedWatts,
        ...(peakWeightedWattsActivity ? { peakWeightedWattsActivity } : {}),
        maxWatts,
        ...(maxWattsActivity ? { maxWattsActivity } : {}),
        avgVariabilityIndex: viWeightSum > 0 ? viWeighted / viWeightSum : null,
        monthlyEfficiency,
    } : undefined;

    // Use the 98th percentile when enough HR rides exist so a single dry-strap spike (e.g. 225 bpm)
    // doesn't distort max HR or push every ride into Easy.
    const robustMax = (vals: { val: number; ref?: ActivityRef }[]): { val: number; ref?: ActivityRef } => {
        if (vals.length === 0) return { val: 0 };
        if (vals.length < 5) {
            return vals.reduce((best, cur) => (cur.val > best.val ? cur : best));
        }
        const sorted = [...vals].sort((a, b) => a.val - b.val);
        const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.98));
        return sorted[idx];
    };
    const observedMaxHrPick = robustMax(allMaxHrs);
    const recentMaxHrPick = robustMax(recentMaxHrs);
    const cleanObservedMaxHr = observedMaxHrPick.val;
    const cleanRecentMaxHr = recentMaxHrPick.val;
    const refMaxHr = cleanRecentMaxHr || cleanObservedMaxHr;
    const intensityBuckets: HrIntensityBucket[] = [
        { key: 'easy', label: 'Easy (<70%)', rides: 0, hours: 0 },
        { key: 'tempo', label: 'Tempo (70–80%)', rides: 0, hours: 0 },
        { key: 'hard', label: 'Hard (80%+)', rides: 0, hours: 0 },
    ];
    if (refMaxHr > 0) {
        for (const s of hrSamples) {
            const ratio = s.avgHr / refMaxHr;
            const bucket = ratio < 0.70 ? intensityBuckets[0]
                : ratio < 0.80 ? intensityBuckets[1]
                : intensityBuckets[2];
            bucket.rides += 1;
            bucket.hours += s.hours;
        }
    }

    const heartRate: HeartRateInsights | undefined = ridesWithHr > 0 ? {
        ridesWithHr,
        avgHr: hrWeightSum > 0 ? hrWeighted / hrWeightSum : 0,
        observedMaxHr: cleanObservedMaxHr,
        ...(observedMaxHrPick.ref ? { observedMaxHrActivity: observedMaxHrPick.ref } : {}),
        recentMaxHr: cleanRecentMaxHr,
        ...(recentMaxHrPick.ref ? { recentMaxHrActivity: recentMaxHrPick.ref } : {}),
        avgAerobicEfficiency: efWeightSum > 0 ? efWeighted / efWeightSum : null,
        intensityBuckets,
    } : undefined;

    const recentTrends = computeRecentTrends(trendSamples, now, mode);
    const running = mode === 'running' ? computeRunInsights(activities, now) : undefined;
    const dailyEffort = Array.from(dailyEffortMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return {
        avgRideHours: timedRides > 0 ? totalHours / timedRides : 0,
        longestRideHours,
        ...(longestRideHoursActivity ? { longestRideHoursActivity } : {}),
        ...(longestRideDistanceActivity ? { longestRideDistanceActivity } : {}),
        ...(biggestClimbActivity ? { biggestClimbActivity } : {}),
        avgSpeedMph: hoursWithDistance > 0 ? totalMiles / hoursWithDistance : 0,
        climbingRateFtPerMi: totalMiles > 0 ? totalElevationFeet / totalMiles : 0,
        everests: totalElevationFeet / EVEREST_FEET,
        eddington: {
            miles: computeEddington(Array.from(dailyMiles.values())),
            km: computeEddington(Array.from(dailyKm.values())),
            minutes: computeEddington(Array.from(dailyMinutes.values())),
            elevationFeet100: computeEddington(Array.from(dailyElevFeet100.values())),
            elevationMeters100: computeEddington(Array.from(dailyElevMeters100.values())),
        },
        durationBuckets,
        ytd,
        streaks: {
            currentWeeks,
            ...(currentRange ? { currentRange } : {}),
            longestWeeks,
            ...(longestRange ? { longestRange } : {}),
            peakMonth,
        },
        dayOfWeek,
        seasonality,
        ...(power ? { power } : {}),
        ...(heartRate ? { heartRate } : {}),
        recentTrends,
        ...(dailyEffort.length > 0 ? { dailyEffort } : {}),
        ...(running ? { running } : {}),
    };
}
