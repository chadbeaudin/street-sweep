const METERS_PER_MILE = 1609.344;
const METERS_PER_KM = 1000;
const METERS_TO_FEET = 3.28084;
const SECONDS_PER_HOUR = 3600;
const EVEREST_FEET = 29029;
const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;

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
    maxWatts: number;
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
    recentMaxHr: number;
    avgAerobicEfficiency: number | null;
    intensityBuckets: HrIntensityBucket[];
}

export interface RiderInsights {
    avgRideHours: number;
    longestRideHours: number;
    avgSpeedMph: number;
    climbingRateFtPerMi: number;
    everests: number;
    eddington: {
        miles: EddingtonStat;
        km: EddingtonStat;
    };
    durationBuckets: DurationBucket[];
    ytd: YtdComparison;
    streaks: {
        currentWeeks: number;
        longestWeeks: number;
        peakMonth: PeakMonthStat | null;
    };
    dayOfWeek: DayOfWeekStat[];
    seasonality: SeasonalityStat[];
    power?: PowerInsights;
    heartRate?: HeartRateInsights;
}

export interface InsightActivityInput {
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

export function computeRiderInsights(
    activities: InsightActivityInput[],
    now: Date = new Date()
): RiderInsights {
    let totalMiles = 0;
    let totalHours = 0;
    let totalElevationFeet = 0;
    let timedRides = 0;
    let longestRideHours = 0;

    const dailyMiles = new Map<string, number>();
    const dailyKm = new Map<string, number>();
    const activeWeekStarts = new Set<number>();
    const activeYears = new Set<number>();
    const monthTotals = new Map<string, { hours: number; miles: number; rides: number }>();

    const durationBuckets: DurationBucket[] = [
        { key: 'short', label: '< 1h', rides: 0, hours: 0 },
        { key: 'standard', label: '1–2h', rides: 0, hours: 0 },
        { key: 'endurance', label: '2–4h', rides: 0, hours: 0 },
        { key: 'epic', label: '4h+', rides: 0, hours: 0 },
    ];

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
    let maxWatts = 0;
    let viWeightSum = 0;
    let viWeighted = 0;

    let ridesWithHr = 0;
    let hrWeightSum = 0;
    let hrWeighted = 0;
    let observedMaxHr = 0;
    let recentMaxHr = 0;
    let efWeightSum = 0;
    let efWeighted = 0;
    const hrSamples: { avgHr: number; hours: number }[] = [];
    const monthlyEf = new Map<string, { wSum: number; hrSum: number; weight: number; rides: number }>();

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

        if (hours > 0) {
            timedRides += 1;
            if (hours > longestRideHours) longestRideHours = hours;
            const bucket = hours < 1 ? durationBuckets[0]
                : hours < 2 ? durationBuckets[1]
                : hours < 4 ? durationBuckets[2]
                : durationBuckets[3];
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
            if (maxHr > observedMaxHr) observedMaxHr = maxHr;
            if (maxHr > recentMaxHr && parsedMs !== null && parsedMs >= oneYearAgoMs) recentMaxHr = maxHr;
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
                    if (np > peakWeightedWatts) peakWeightedWatts = np;
                }
                if (mw > maxWatts) maxWatts = mw;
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

        const parsed = new Date(iso);
        if (Number.isNaN(parsed.getTime())) continue;

        const year = parsed.getUTCFullYear();
        const monthIdx = parsed.getUTCMonth();
        const dayOfMonth = parsed.getUTCDate();
        activeYears.add(year);
        activeWeekStarts.add(weekStartMs(parsed));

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
    let run = 0;
    for (let i = 0; i < sortedWeeks.length; i++) {
        if (i === 0 || sortedWeeks[i] - sortedWeeks[i - 1] === MS_PER_WEEK) {
            run += 1;
        } else {
            run = 1;
        }
        if (run > longestWeeks) longestWeeks = run;
    }

    const thisWeek = weekStartMs(now);
    const lastWeek = thisWeek - MS_PER_WEEK;
    let currentWeeks = 0;
    let cursor = activeWeekStarts.has(thisWeek) ? thisWeek : (activeWeekStarts.has(lastWeek) ? lastWeek : null);
    while (cursor !== null && activeWeekStarts.has(cursor)) {
        currentWeeks += 1;
        cursor -= MS_PER_WEEK;
    }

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
        maxWatts,
        avgVariabilityIndex: viWeightSum > 0 ? viWeighted / viWeightSum : null,
        monthlyEfficiency,
    } : undefined;

    const refMaxHr = recentMaxHr || observedMaxHr;
    const intensityBuckets: HrIntensityBucket[] = [
        { key: 'easy', label: 'Easy (<75%)', rides: 0, hours: 0 },
        { key: 'tempo', label: 'Tempo (75–85%)', rides: 0, hours: 0 },
        { key: 'hard', label: 'Hard (85%+)', rides: 0, hours: 0 },
    ];
    if (refMaxHr > 0) {
        for (const s of hrSamples) {
            const ratio = s.avgHr / refMaxHr;
            const bucket = ratio < 0.75 ? intensityBuckets[0]
                : ratio < 0.85 ? intensityBuckets[1]
                : intensityBuckets[2];
            bucket.rides += 1;
            bucket.hours += s.hours;
        }
    }

    const heartRate: HeartRateInsights | undefined = ridesWithHr > 0 ? {
        ridesWithHr,
        avgHr: hrWeightSum > 0 ? hrWeighted / hrWeightSum : 0,
        observedMaxHr,
        recentMaxHr,
        avgAerobicEfficiency: efWeightSum > 0 ? efWeighted / efWeightSum : null,
        intensityBuckets,
    } : undefined;

    return {
        avgRideHours: timedRides > 0 ? totalHours / timedRides : 0,
        longestRideHours,
        avgSpeedMph: totalHours > 0 ? totalMiles / totalHours : 0,
        climbingRateFtPerMi: totalMiles > 0 ? totalElevationFeet / totalMiles : 0,
        everests: totalElevationFeet / EVEREST_FEET,
        eddington: {
            miles: computeEddington(Array.from(dailyMiles.values())),
            km: computeEddington(Array.from(dailyKm.values())),
        },
        durationBuckets,
        ytd,
        streaks: {
            currentWeeks,
            longestWeeks,
            peakMonth,
        },
        dayOfWeek,
        seasonality,
        ...(power ? { power } : {}),
        ...(heartRate ? { heartRate } : {}),
    };
}
