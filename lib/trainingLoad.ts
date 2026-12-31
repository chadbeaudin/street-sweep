import type { DailyEffortEntry } from './statsInsights';
import { localToday } from './statsTimeline';

const FITNESS_TAU = 42;
const FATIGUE_TAU = 7;
const FALLBACK_LOAD_PER_HOUR = 45;
const DEFAULT_RESTING_HR = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export type FormZoneKey = 'transition' | 'fresh' | 'neutral' | 'optimal' | 'overreaching';

export interface FormZone {
    key: FormZoneKey;
    label: string;
    description: string;
}

export interface TrainingLoadPoint {
    date: string; // YYYY-MM-DD
    load: number;
    fitness: number;
    fatigue: number;
    form: number;
}

export interface TrainingLoadSummary {
    fitness: number;
    fatigue: number;
    form: number;
    rampRate7d: number;
    load7d: number;
    prevLoad7d: number;
    load28d: number;
    zone: FormZone;
    primarySource: 'power' | 'hr' | 'pace' | 'duration';
    hasHrFallback: boolean;
    series: TrainingLoadPoint[];
}

export interface TrainingLoadOptions {
    ftpWatts?: number | null;
    maxHr?: number | null;
    restingHr?: number | null;
    thresholdMph?: number | null; // running: loads runs without HR by pace
    now?: Date;
    displayDays?: number;
}

export function classifyFormZone(form: number): FormZone {
    if (form > 15) return { key: 'transition', label: 'Very Fresh', description: 'Well rested — prolonged time here can lose fitness' };
    if (form >= 5) return { key: 'fresh', label: 'Fresh', description: 'Recovered and ready for a hard effort or event' };
    if (form >= -10) return { key: 'neutral', label: 'Neutral', description: 'Balanced load — steady maintenance zone' };
    if (form >= -30) return { key: 'optimal', label: 'Optimal Training', description: 'Productive overload — building fitness steadily' };
    return { key: 'overreaching', label: 'High Fatigue', description: 'Heavy fatigue debt — consider a recovery day' };
}

function computeHrLoad(hrWeightedSum: number, hrHours: number, maxHr: number | null, restingHr: number): number {
    if (hrHours <= 0) return 0;
    if (!maxHr || maxHr <= restingHr + 20) return hrHours * FALLBACK_LOAD_PER_HOUR;
    const avgHr = hrWeightedSum / hrHours;
    const rawHrr = (avgHr - restingHr) / (maxHr - restingHr);
    const hrr = Math.min(1.05, Math.max(0.15, rawHrr));
    const intensity = hrr / 0.85;
    return hrHours * intensity * intensity * 100;
}

function toYmdUtc(ms: number): string {
    const d = new Date(ms);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

export function computeTrainingLoad(
    dailyEffort: DailyEffortEntry[] | undefined,
    options: TrainingLoadOptions = {},
): TrainingLoadSummary | null {
    if (!dailyEffort || dailyEffort.length === 0) return null;

    const ftp = options.ftpWatts && options.ftpWatts > 0 ? options.ftpWatts : null;
    const maxHr = options.maxHr && options.maxHr > 0 ? options.maxHr : null;
    const restHr = options.restingHr && options.restingHr >= 30 && options.restingHr <= 100
        ? options.restingHr
        : DEFAULT_RESTING_HR;
    const threshold = options.thresholdMph && options.thresholdMph > 0 ? options.thresholdMph : null;
    const displayDays = options.displayDays ?? 90;
    const now = options.now ?? localToday();

    const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const byDate = new Map(dailyEffort.map(e => [e.date, e]));

    // Start 180 days back so the 42-day Fitness EMA converges before the 90-day display window.
    const historyDays = Math.max(180, displayDays + 90);
    const startMs = todayUtcMs - (historyDays - 1) * DAY_MS;

    let fitness = 0;
    let fatigue = 0;
    const allPoints: TrainingLoadPoint[] = [];

    let recentPowerHours = 0;
    let recentHrHours = 0;
    let recentPaceHours = 0;
    let recentFallbackHours = 0;
    const recentWindowStartMs = todayUtcMs - (displayDays - 1) * DAY_MS;

    for (let ms = startMs; ms <= todayUtcMs; ms += DAY_MS) {
        const date = toYmdUtc(ms);
        const entry = byDate.get(date);
        let load = 0;

        if (entry && entry.hours > 0) {
            if (ftp !== null) {
                const powerLoad = entry.powerWork > 0 ? (entry.powerWork / (ftp * ftp)) * 100 : 0;
                const hrLoad = computeHrLoad(entry.hrWeightedSum, entry.hrHours, maxHr, restHr);
                const fbLoad = entry.fallbackHours * FALLBACK_LOAD_PER_HOUR;
                load = powerLoad + hrLoad + fbLoad;
                if (ms >= recentWindowStartMs) {
                    recentPowerHours += entry.powerHours;
                    recentHrHours += entry.hrHours;
                    recentFallbackHours += entry.fallbackHours;
                }
            } else {
                const hrLoad = computeHrLoad(entry.allHrWeightedSum, entry.allHrHours, maxHr, restHr);
                const paceHours = threshold !== null ? entry.paceHours ?? 0 : 0;
                const paceLoad = threshold !== null ? ((entry.paceWork ?? 0) / (threshold * threshold)) * 100 : 0;
                const fbHours = Math.max(0, entry.hours - entry.allHrHours - paceHours);
                load = hrLoad + paceLoad + fbHours * FALLBACK_LOAD_PER_HOUR;
                if (ms >= recentWindowStartMs) {
                    recentPaceHours += paceHours;
                    recentHrHours += entry.allHrHours;
                    recentFallbackHours += fbHours;
                }
            }
        }

        fitness = fitness + (load - fitness) / FITNESS_TAU;
        fatigue = fatigue + (load - fatigue) / FATIGUE_TAU;
        const form = fitness - fatigue;

        allPoints.push({
            date,
            load: Math.round(load * 10) / 10,
            fitness: Math.round(fitness * 10) / 10,
            fatigue: Math.round(fatigue * 10) / 10,
            form: Math.round(form * 10) / 10,
        });
    }

    const series = allPoints.slice(-displayDays);
    const totalRecentHours = recentPowerHours + recentHrHours + recentPaceHours + recentFallbackHours;
    if (totalRecentHours <= 0) return null;

    const latest = allPoints[allPoints.length - 1];
    const sevenDaysAgo = allPoints[Math.max(0, allPoints.length - 8)];
    const load7d = allPoints.slice(-7).reduce((s, p) => s + p.load, 0);
    const prevLoad7d = allPoints.slice(-14, -7).reduce((s, p) => s + p.load, 0);
    const load28d = allPoints.slice(-28).reduce((s, p) => s + p.load, 0);

    const primarySource: TrainingLoadSummary['primarySource'] =
        ftp !== null && recentPowerHours >= recentHrHours && recentPowerHours > 0
            ? 'power'
            : recentHrHours > 0 && maxHr !== null && recentHrHours >= recentPaceHours
                ? 'hr'
                : recentPaceHours > 0
                    ? 'pace'
                    : 'duration';

    return {
        fitness: latest.fitness,
        fatigue: latest.fatigue,
        form: latest.form,
        rampRate7d: Math.round((latest.fitness - sevenDaysAgo.fitness) * 10) / 10,
        load7d: Math.round(load7d),
        prevLoad7d: Math.round(prevLoad7d),
        load28d: Math.round(load28d),
        zone: classifyFormZone(latest.form),
        primarySource,
        hasHrFallback: primarySource === 'power' && recentHrHours > 0,
        series,
    };
}
