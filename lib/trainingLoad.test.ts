import { computeTrainingLoad, classifyFormZone } from './trainingLoad';
import type { DailyEffortEntry } from './statsInsights';

function entry(date: string, overrides: Partial<DailyEffortEntry> = {}): DailyEffortEntry {
    return {
        date,
        hours: 1,
        powerWork: 0,
        powerHours: 0,
        hrWeightedSum: 0,
        hrHours: 0,
        allHrWeightedSum: 0,
        allHrHours: 0,
        fallbackHours: 0,
        ...overrides,
    };
}

describe('trainingLoad', () => {
    const NOW = new Date('2026-06-15T12:00:00Z');

    it('returns null when there is no recent daily effort', () => {
        expect(computeTrainingLoad(undefined, { now: NOW })).toBeNull();
        expect(computeTrainingLoad([], { now: NOW })).toBeNull();
        expect(computeTrainingLoad([entry('2025-01-01', { fallbackHours: 1 })], { now: NOW })).toBeNull();
    });

    it('loads runs without heart rate by pace: 1 hour at threshold pace = 100 load (#389)', () => {
        const effort = [
            entry('2026-06-14', { hours: 1, paceWork: 1 * 8 ** 2, paceHours: 1, fallbackHours: 1 }),
            // Half the day's time was a walk, which has no pace load.
            entry('2026-06-15', { hours: 2, paceWork: 1 * 4 ** 2, paceHours: 1, fallbackHours: 2 }),
        ];
        const result = computeTrainingLoad(effort, { thresholdMph: 8, now: NOW })!;
        expect(result.primarySource).toBe('pace');
        expect(result.series.slice(-2).map(p => p.load)).toEqual([100, 25 + 45]);
        // With no threshold to compare against, it's time alone, as before.
        const byTime = computeTrainingLoad(effort, { now: NOW })!;
        expect(byTime.primarySource).toBe('duration');
        expect(byTime.series.slice(-2).map(p => p.load)).toEqual([45, 90]);
    });

    it('computes exact power-based load (1 hour at FTP = 100 load) and decays on rest days', () => {
        const ftp = 200;
        const result = computeTrainingLoad(
            [
                entry('2026-06-14', { hours: 1, powerWork: 1 * ftp * ftp, powerHours: 1 }),
                entry('2026-06-15', { hours: 0.5, powerWork: 0.5 * ftp * ftp, powerHours: 0.5 }),
            ],
            { ftpWatts: ftp, now: NOW, displayDays: 10 },
        );
        expect(result).not.toBeNull();
        expect(result!.primarySource).toBe('power');
        expect(result!.series).toHaveLength(10);
        const jun14 = result!.series.find(p => p.date === '2026-06-14')!;
        const jun15 = result!.series.find(p => p.date === '2026-06-15')!;
        expect(jun14.load).toBe(100);
        expect(jun15.load).toBe(50);
        expect(result!.load7d).toBe(150);
        expect(result!.fatigue).toBeGreaterThan(result!.fitness);
        expect(result!.form).toBeLessThan(0);
    });

    it('recalculates load when FTP changes without touching stored dailyEffort', () => {
        const e = [entry('2026-06-15', { hours: 1, powerWork: 1 * 200 * 200, powerHours: 1 })];
        const at200 = computeTrainingLoad(e, { ftpWatts: 200, now: NOW })!;
        const at250 = computeTrainingLoad(e, { ftpWatts: 250, now: NOW })!;
        expect(at200.load7d).toBe(100);
        expect(at250.load7d).toBe(64); // (200/250)^2 * 100
    });

    it('falls back to HR-reserve load when no FTP is available', () => {
        // restingHr=60, maxHr=180 => 85% HRR = 60 + 0.85*120 = 162 bpm => ~100 load/hr
        const result = computeTrainingLoad(
            [entry('2026-06-15', { hours: 1, allHrWeightedSum: 162, allHrHours: 1 })],
            { ftpWatts: null, maxHr: 180, restingHr: 60, now: NOW },
        )!;
        expect(result.primarySource).toBe('hr');
        expect(result.load7d).toBe(100);
    });

    it('combines power rides and HR-only rides on the same day when FTP is set', () => {
        const result = computeTrainingLoad(
            [entry('2026-06-15', {
                hours: 2,
                powerWork: 1 * 200 * 200,
                powerHours: 1,
                hrWeightedSum: 162,
                hrHours: 1,
                allHrWeightedSum: 324,
                allHrHours: 2,
            })],
            { ftpWatts: 200, maxHr: 180, restingHr: 60, now: NOW },
        )!;
        expect(result.primarySource).toBe('power');
        expect(result.hasHrFallback).toBe(true);
        expect(result.load7d).toBe(200);
    });

    it('converges Fitness and Fatigue toward steady daily load', () => {
        const entries: DailyEffortEntry[] = [];
        const base = Date.UTC(2026, 5, 15);
        for (let i = 0; i < 180; i++) {
            const d = new Date(base - i * 86400000).toISOString().slice(0, 10);
            entries.push(entry(d, { hours: 1, powerWork: 200 * 200, powerHours: 1 }));
        }
        const result = computeTrainingLoad(entries, { ftpWatts: 200, now: NOW })!;
        expect(result.fitness).toBeGreaterThan(97);
        expect(result.fatigue).toBeCloseTo(100, 0);
        expect(Math.abs(result.form)).toBeLessThan(3);
        expect(result.zone.key).toBe('neutral');
    });

    it('classifies Form zones cleanly', () => {
        expect(classifyFormZone(20).key).toBe('transition');
        expect(classifyFormZone(10).key).toBe('fresh');
        expect(classifyFormZone(0).key).toBe('neutral');
        expect(classifyFormZone(-18).key).toBe('optimal');
        expect(classifyFormZone(-35).key).toBe('overreaching');
    });
});
