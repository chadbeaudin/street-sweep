import { computeRunInsights, computeRunTypeBreakdown, estimateVo2Max, formatPace, formatRaceTime, metersPerBeat, predictRaceSeconds, runKind, strideFromMeters, thresholdMph, type RunInput } from './running';
import { computeYearDetail, summarizeRides } from './stats';

const MI = 1609.344;
const NOW = new Date('2026-06-15T12:00:00Z');
const run = (over: Partial<RunInput> = {}): RunInput => ({ id: '1', name: 'Run', kind: 'run', distanceM: 5000, movingTimeS: 1500, startDate: '2026-06-01T08:00:00Z', ...over });

describe('runKind', () => {
    it.each([['Run', 'run'], ['VirtualRun', 'run'], ['TrailRun', 'trail'], ['Walk', 'walk'], ['Hike', 'walk'], ['Snowshoe', 'walk']])('treats %s as %s', (type, kind) => {
        expect(runKind(type)).toBe(kind);
    });
});

describe('formatting', () => {
    it('shows pace in the units chosen, carrying seconds over', () => {
        expect(formatPace(7.5, 'imperial')).toBe('8:00');
        expect(formatPace(7.5, 'metric')).toBe('4:58');
        expect(formatPace(60 / 7.9999, 'imperial')).toBe('8:00'); // never 7:60
        expect(formatPace(0, 'imperial')).toBe('—');
    });

    it('shows race times with hours only when needed', () => {
        expect(formatRaceTime(1199.6)).toBe('20:00');
        expect(formatRaceTime(3 * 3600 + 65)).toBe('3:01:05');
    });

    it('shows distance per heartbeat in feet or meters', () => {
        expect(metersPerBeat(6000, 1800, 150)).toBeCloseTo(6000 / 4500, 6);
        expect(metersPerBeat(6000, 1800, 0)).toBe(0);
        expect(strideFromMeters(1, 'imperial')).toBeCloseTo(3.28084, 5);
        expect(strideFromMeters(1, 'metric')).toBe(1);
    });
});

describe('fitness estimate', () => {
    // From Daniels' published tables: a 20:00 5K is about 49.8, worth 41:21 for 10K and 3:10:49 for a marathon at 50.
    it('matches the published tables', () => {
        expect(estimateVo2Max(5000, 20 * 60)).toBeCloseTo(49.8, 0);
        expect(predictRaceSeconds(50, 5000)).toBeCloseTo(19 * 60 + 57, -1);
        expect(predictRaceSeconds(50, 10_000) / 60).toBeCloseTo(41.35, 0);
        expect(predictRaceSeconds(50, 42_195) / 60).toBeCloseTo(190.8, 0);
        expect(60 / thresholdMph(50)).toBeCloseTo(6.85, 0); // about 6:51 a mile
    });
});

describe('computeRunInsights', () => {
    it('finds the best time at each distance from the fastest run at least that long', () => {
        const { bests } = computeRunInsights([
            run({ id: 'race', distanceM: 4960, movingTimeS: 1240 }), // a 5K that GPS measured short
            run({ id: 'ten', distanceM: 10_000, movingTimeS: 2700 }),
            run({ id: 'mile', distanceM: MI, movingTimeS: 330 }),
        ], NOW)!;
        expect(bests.map(b => [b.key, b.activity!.id, Math.round(b.seconds)])).toEqual([['5k', 'race', 1250], ['10k', 'ten', 2700]]);
    });

    it('ignores walks, treadmill distances and impossible speeds when looking for bests', () => {
        const insights = computeRunInsights([
            run({ id: 'real' }),
            run({ id: 'walk', kind: 'walk', movingTimeS: 900 }),
            run({ id: 'treadmill', isVirtual: true, movingTimeS: 900 }),
            run({ id: 'car', distanceM: 20_000, movingTimeS: 1200 }),
        ], NOW)!;
        expect(insights.bests).toEqual([expect.objectContaining({ key: '5k', seconds: 1500 })]);
        expect(insights.fitness!.activity!.id).toBe('real');
        expect(insights.runs).toBe(3);
    });

    it('bases current fitness on the last 90 days, and keeps the peak', () => {
        const insights = computeRunInsights([
            run({ id: 'old', startDate: '2025-06-01T08:00:00Z', movingTimeS: 1200 }),
            run({ id: 'new', startDate: '2026-06-01T08:00:00Z', movingTimeS: 1500 }),
        ], NOW)!;
        expect(insights.fitness!.activity!.id).toBe('new');
        expect(insights.monthlyThreshold.map(p => p.month)).toEqual(['2025-06', '2026-06']);
        expect(insights.peakThresholdMph).toBeCloseTo(thresholdMph(estimateVo2Max(5000, 1200)), 6);
        expect(computeRunInsights([run({ startDate: '2025-06-01T08:00:00Z' })], NOW)!.fitness).toBeNull();
    });

    it("carries a hard run's threshold through the easy months after it", () => {
        const [april, may] = computeRunInsights([
            run({ startDate: '2026-04-20T08:00:00Z', movingTimeS: 1200 }),
            run({ startDate: '2026-05-20T08:00:00Z', movingTimeS: 1800 }),
        ], NOW)!.monthlyThreshold;
        expect(may.mph).toBeCloseTo(april.mph, 6);
    });

    it('averages pace by total time, and efficiency over runs with a heart rate', () => {
        const insights = computeRunInsights([run({ distanceM: 6 * MI, movingTimeS: 3600, avgHr: 150 }), run({ distanceM: 2 * MI, movingTimeS: 1800 })], NOW)!;
        expect(insights.avgMph).toBeCloseTo(8 / 1.5, 6);
        expect(insights.metersPerBeat).toBeCloseTo(6 * MI / 9000, 6);
        expect(insights.monthlyEfficiency).toHaveLength(1);
    });

    it('has nothing to say about someone who only walks', () => {
        expect(computeRunInsights([run({ kind: 'walk' })], NOW)).toBeUndefined();
    });
});

describe('breakdown by type', () => {
    it('splits totals and years into road, trail and walking', () => {
        const b = computeRunTypeBreakdown(['Run', 'TrailRun', 'Hike', 'Run'], [MI, 2 * MI, 3 * MI, 4 * MI], [0, 100, 0, 0], ['2025-01-01', '2026-01-01', '2026-02-01', '2026-03-01'], [600, 1200, 3600, 2400]);
        expect([b.run.miles, b.trail.miles, b.walk.miles]).toEqual([5, 2, 3]);
        expect(b.perYear).toEqual([
            expect.objectContaining({ year: 2025, runMiles: 1, trailMiles: 0, walkMiles: 0 }),
            expect.objectContaining({ year: 2026, runMiles: 4, trailMiles: 2, walkMiles: 3, walkHours: 1 }),
        ]);
    });

    it('splits a year by month, with the pace of its runs, in running mode only', () => {
        const activities = [
            { id: '1', name: 'Run', start_date: '2026-03-01T08:00:00Z', distance: 6 * MI, moving_time: 3600, type: 'Run' },
            { id: '2', name: 'Walk', start_date: '2026-03-02T08:00:00Z', distance: 3 * MI, moving_time: 3600, type: 'Walk' },
        ];
        const detail = computeYearDetail(2026, activities, new Map(), 'running');
        expect(detail.months[2].onFoot).toMatchObject({ runMiles: 6, walkMiles: 3 });
        expect(detail.rides.map(r => r.kind)).toEqual(['walk', 'run']);
        expect(summarizeRides(detail.rides)).toMatchObject({ miles: 9, avgRunMph: 6 });
        expect(computeYearDetail(2026, activities).months[2]).not.toHaveProperty('onFoot');
    });
});
