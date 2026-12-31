import { computeEddington, computeRiderInsights, classifyMomentum } from './statsInsights';

const MI = 1609.344;

describe('computeEddington', () => {
    it('computes Eddington number and days needed for E+1', () => {
        // 3 days >= 3 (10, 5, 3) -> E=3; next target is 4, already have 2 days >= 4 -> need 2 more
        expect(computeEddington([10, 5, 3, 2, 1])).toEqual({
            value: 3,
            nextTarget: 4,
            daysNeeded: 2,
        });
    });

    it('handles empty list cleanly', () => {
        expect(computeEddington([])).toEqual({ value: 0, nextTarget: 1, daysNeeded: 1 });
    });
});

describe('computeRiderInsights for running (#389)', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const run = { id: '1', name: 'Tempo', kind: 'run' as const, distanceM: 6 * MI, elevationM: 0, startDate: '2026-06-14T08:00:00Z', movingTimeS: 45 * 60, avgHr: 160 };
    const noHr = { ...run, id: '2', name: 'Easy', distanceM: 3 * MI, startDate: '2026-06-13T08:00:00Z', movingTimeS: 30 * 60, avgHr: undefined };
    const walk = { ...run, id: '3', name: 'Dog walk', kind: 'walk' as const, distanceM: 3 * MI, startDate: '2026-06-12T08:00:00Z', movingTimeS: 60 * 60, avgHr: 90 };

    it('works out pace and efficiency from runs only, while walks still count toward the totals', () => {
        const insights = computeRiderInsights([run, noHr, walk], now, 'running');
        const { d7 } = insights.recentTrends!.windows;
        expect(d7.rides).toBe(3);
        expect(d7.avgRunMph).toBeCloseTo(9 / 1.25, 5);
        expect(d7.avgEfficiency).toBeCloseTo(6 * MI / (45 * 160), 5);
        expect(insights.recentTrends!.weekly12.at(-2)!.avgRunMph).toBeCloseTo(9 / 1.25, 5);
        expect(insights.running!.runs).toBe(2);
    });

    it('records pace work only for runs with no heart rate', () => {
        const byDay = Object.fromEntries(computeRiderInsights([run, noHr, walk], now, 'running').dailyEffort!.map(d => [d.date, d]));
        expect(byDay['2026-06-13']).toMatchObject({ paceHours: 0.5, paceWork: expect.closeTo(0.5 * 36, 5) });
        expect(byDay['2026-06-14'].paceHours).toBeUndefined();
        expect(byDay['2026-06-12'].paceHours).toBeUndefined();
    });

    it('buckets durations to suit runs', () => {
        const { durationBuckets } = computeRiderInsights([run, noHr, walk], now, 'running');
        expect(durationBuckets.map(b => [b.label, b.rides])).toEqual([['< 30m', 0], ['30–60m', 2], ['1–1.5h', 1], ['1.5h+', 0]]);
    });

    it('adds nothing running-specific to cycling stats', () => {
        const insights = computeRiderInsights([{ ...run, kind: undefined }], now);
        expect(insights).not.toHaveProperty('running');
        expect(insights.recentTrends!.windows.d7).not.toHaveProperty('avgRunMph');
        expect(insights.durationBuckets.map(b => b.label)).toEqual(['< 1h', '1–2h', '2–4h', '4h+']);
    });
});

describe('computeRiderInsights', () => {
    it('counts the time of a ride with no distance, but not in the average speed (#371)', () => {
        const insights = computeRiderInsights([
            { id: '1', name: 'Loop', distanceM: 30 * MI, elevationM: 0, startDate: '2026-06-10T08:00:00Z', movingTimeS: 7200 },
            { id: '2', name: 'Trainer', distanceM: 0, elevationM: 0, startDate: '2026-06-11T08:00:00Z', movingTimeS: 3600, avgHr: 140 },
        ], new Date('2026-06-15T12:00:00Z'));
        expect(insights.avgSpeedMph).toBeCloseTo(15, 5);
        expect(insights.avgRideHours).toBeCloseTo(1.5, 5);
        expect(insights.dailyEffort!.map(d => d.hours)).toEqual([2, 1]);
    });

    it('computes saddle time, Eddington by day, YTD pace, streaks, day-of-week, and seasonality', () => {
        const now = new Date('2026-06-15T12:00:00Z');
        const activities = [
            // Same calendar day (2026-06-14, Sunday): two 2-mile spins sum to 4 miles for Eddington
            { id: '1', name: 'Morning Spin', distanceM: 2 * MI, elevationM: 100, startDate: '2026-06-14T08:00:00Z', movingTimeS: 1800 }, // 0.5h (<1h)
            { id: '2', name: 'Afternoon Spin', distanceM: 2 * MI, elevationM: 100, startDate: '2026-06-14T16:00:00Z', movingTimeS: 3600 }, // 1.0h (1-2h)
            // Prior week (2026-06-06, Saturday): 50 miles, 3h (2-4h)
            { id: '3', name: 'Hill Repeat', distanceM: 50 * MI, elevationM: 3500, startDate: '2026-06-06T09:00:00Z', movingTimeS: 10800 },
            // Two weeks prior (2026-05-30, Saturday): 110 miles, 4.5h (4h+)
            { id: '4', name: 'Flat Century', distanceM: 110 * MI, elevationM: 500, startDate: '2026-05-30T09:00:00Z', movingTimeS: 16200 },
            // Previous year before June 15 (included in prevYTD)
            { id: '5', name: 'Spring Loop', distanceM: 30 * MI, elevationM: 500, startDate: '2025-05-10T10:00:00Z', movingTimeS: 7200 },
            // Previous year after June 15 (excluded from prevYTD)
            { id: '6', name: 'All-Day Epic', distanceM: 100 * MI, elevationM: 2000, startDate: '2025-09-01T10:00:00Z', movingTimeS: 21600 },
        ];

        const insights = computeRiderInsights(activities, now);

        expect(insights.longestRideHours).toBeCloseTo(6, 5);
        expect(insights.longestRideHoursActivity).toEqual({ id: '6', name: 'All-Day Epic', date: '2025-09-01T10:00:00Z' });
        expect(insights.longestRideDistanceActivity).toEqual({ id: '4', name: 'Flat Century', date: '2026-05-30T09:00:00Z' });
        expect(insights.biggestClimbActivity).toEqual({ id: '3', name: 'Hill Repeat', date: '2026-06-06T09:00:00Z' });
        expect(insights.avgRideHours).toBeCloseTo((0.5 + 1 + 3 + 4.5 + 2 + 6) / 6, 5);
        expect(insights.everests).toBeCloseTo((6700 * 3.28084) / 29029, 3);
        expect(insights.durationBuckets.map(b => b.rides)).toEqual([1, 1, 2, 2]);

        // Eddington miles: daily totals are [110, 100, 50, 30, 4] -> 4 days >= 4 -> E=4, need 1 more day >= 5 (already have 4 days >= 5)
        expect(insights.eddington.miles).toEqual({ value: 4, nextTarget: 5, daysNeeded: 1 });
        // Eddington minutes: daily totals are [360, 270, 180, 120, 90] -> 5 days >= 5 -> E=5, need 1 more day >= 6 (already have 5 days >= 6)
        expect(insights.eddington.minutes).toEqual({ value: 5, nextTarget: 6, daysNeeded: 1 });
        // Eddington elevation (100 ft units): [98.4, 65.6, 32.8, 16.4, 6.56] -> 5 days >= 5 (500 ft) -> E=5
        expect(insights.eddington.elevationFeet100).toEqual({ value: 5, nextTarget: 6, daysNeeded: 1 });
        // Eddington elevation (100 m units): [30, 20, 10, 5, 2] -> 4 days >= 4 (400 m) -> E=4, 4 days >= 5 -> need 1 more
        expect(insights.eddington.elevationMeters100).toEqual({ value: 4, nextTarget: 5, daysNeeded: 1 });

        // YTD 2026 (through Jun 15): 4 rides, 164 mi, 9h; prevYTD 2025 (through Jun 15): 1 ride, 30 mi, 2h
        expect(insights.ytd.year).toBe(2026);
        expect(insights.ytd.rides).toBe(4);
        expect(insights.ytd.miles).toBeCloseTo(164, 5);
        expect(insights.ytd.hours).toBeCloseTo(9, 5);
        expect(insights.ytd.prevRides).toBe(1);
        expect(insights.ytd.prevMiles).toBeCloseTo(30, 5);
        expect(insights.ytd.prevHours).toBeCloseTo(2, 5);

        // Streaks: 2026-05-30 (wk22: May 25..31), 2026-06-06 (wk23), 2026-06-14 (wk24: Jun 8..14, prev week from Mon Jun 15 wk25) -> 3 consecutive weeks!
        expect(insights.streaks.currentWeeks).toBe(3);
        expect(insights.streaks.currentRange).toEqual({ startDate: '2026-05-25', endDate: '2026-06-14' });
        expect(insights.streaks.longestWeeks).toBe(3);
        expect(insights.streaks.longestRange).toEqual({ startDate: '2026-05-25', endDate: '2026-06-14' });
        expect(insights.streaks.peakMonth?.month).toBe('2025-09');

        // Day of week: Saturday (index 5) has 3 rides, Sunday (index 6) has 2 rides, Monday (index 0) has 1 ride (2025-09-01)
        expect(insights.dayOfWeek[5].rides).toBe(3);
        expect(insights.dayOfWeek[6].rides).toBe(2);
        expect(insights.dayOfWeek[0].rides).toBe(1);
    });

    it('computes power-meter and heart-rate insights while ignoring estimated power', () => {
        const now = new Date('2026-06-15T12:00:00Z');
        const activities = [
            // Estimated power (deviceWatts: false) -> excluded from power metrics, HR still counted
            { id: '10', name: 'Estimated Power', distanceM: 20 * MI, elevationM: 300, startDate: '2026-06-10T08:00:00Z', movingTimeS: 3600, deviceWatts: false, avgWatts: 250, weightedWatts: 260, maxWatts: 1200, kilojoules: 900, avgHr: 130, maxHr: 165 },
            // Real power meter ride 1 (1h, NP 200, avg 180, sprint 920W, HR 140, max 175)
            { id: '11', name: 'Sprint Night', distanceM: 20 * MI, elevationM: 300, startDate: '2026-05-15T08:00:00Z', movingTimeS: 3600, deviceWatts: true, avgWatts: 180, weightedWatts: 200, maxWatts: 920, kilojoules: 648, avgHr: 140, maxHr: 175 },
            // Real power meter ride 2 (2h, NP 230, avg 210, sprint 820W, HR 155, max 190)
            { id: '12', name: 'Threshold Effort', distanceM: 40 * MI, elevationM: 800, startDate: '2026-06-01T08:00:00Z', movingTimeS: 7200, deviceWatts: true, avgWatts: 210, weightedWatts: 230, maxWatts: 820, kilojoules: 1512, avgHr: 155, maxHr: 190 },
            // Older ride (> 1 year ago) with higher all-time max HR (198)
            { id: '13', name: 'All-Out Race', distanceM: 15 * MI, elevationM: 200, startDate: '2024-07-01T08:00:00Z', movingTimeS: 3600, avgHr: 170, maxHr: 198 },
        ];

        const insights = computeRiderInsights(activities, now);

        expect(insights.power).toBeDefined();
        expect(insights.power!.ridesWithPower).toBe(2);
        expect(insights.power!.totalKj).toBeCloseTo(2160, 5);
        expect(insights.power!.avgKjPerHour).toBeCloseTo(720, 5);
        // Time-weighted avg watts: (180*1 + 210*2) / 3 = 200
        expect(insights.power!.avgWatts).toBeCloseTo(200, 5);
        // Time-weighted NP: (200*1 + 230*2) / 3 = 220
        expect(insights.power!.avgWeightedWatts).toBeCloseTo(220, 5);
        expect(insights.power!.peakWeightedWatts).toBe(230);
        expect(insights.power!.peakWeightedWattsActivity).toEqual({ id: '12', name: 'Threshold Effort', date: '2026-06-01T08:00:00Z' });
        expect(insights.power!.maxWatts).toBe(920);
        expect(insights.power!.maxWattsActivity).toEqual({ id: '11', name: 'Sprint Night', date: '2026-05-15T08:00:00Z' });
        expect(insights.power!.avgVariabilityIndex).toBeGreaterThan(1.09);
        expect(insights.power!.monthlyEfficiency.map(m => m.month)).toEqual(['2026-05', '2026-06']);
        expect(insights.power!.monthlyEfficiency[0].ef).toBeCloseTo(200 / 140, 4);
        expect(insights.power!.monthlyEfficiency[1].ef).toBeCloseTo(230 / 155, 4);

        expect(insights.heartRate).toBeDefined();
        expect(insights.heartRate!.ridesWithHr).toBe(4);
        expect(insights.heartRate!.observedMaxHr).toBe(198);
        expect(insights.heartRate!.observedMaxHrActivity).toEqual({ id: '13', name: 'All-Out Race', date: '2024-07-01T08:00:00Z' });
        expect(insights.heartRate!.recentMaxHr).toBe(190);
        expect(insights.heartRate!.recentMaxHrActivity).toEqual({ id: '12', name: 'Threshold Effort', date: '2026-06-01T08:00:00Z' });
        // refMaxHr = 190: 130/190=68.4% (easy), 140/190=73.7% (tempo), 155/190=81.6% (hard), 170/190=89.5% (hard)
        expect(insights.heartRate!.intensityBuckets.map(b => b.rides)).toEqual([1, 1, 2]);
        expect(insights.heartRate!.avgAerobicEfficiency).toBeCloseTo(((200 / 140) * 1 + (230 / 155) * 2) / 3, 4);
    });

    it('ignores a single HR strap glitch spike when computing max HR and intensity buckets', () => {
        const now = new Date('2026-06-15T12:00:00Z');
        const activities = [
            // 5 normal rides peaking at 180 bpm + 1 glitch ride peaking at 228 bpm
            { id: '21', name: 'Easy', distanceM: 20 * MI, elevationM: 200, startDate: '2026-06-01T08:00:00Z', movingTimeS: 3600, avgHr: 120, maxHr: 175 },
            { id: '22', name: 'Tempo', distanceM: 20 * MI, elevationM: 200, startDate: '2026-06-03T08:00:00Z', movingTimeS: 3600, avgHr: 135, maxHr: 178 },
            { id: '23', name: 'Intervals A', distanceM: 20 * MI, elevationM: 200, startDate: '2026-06-05T08:00:00Z', movingTimeS: 3600, avgHr: 138, maxHr: 180 },
            { id: '24', name: 'Intervals B', distanceM: 20 * MI, elevationM: 200, startDate: '2026-06-07T08:00:00Z', movingTimeS: 3600, avgHr: 150, maxHr: 180 },
            { id: '25', name: 'Glitch Strap', distanceM: 20 * MI, elevationM: 200, startDate: '2026-06-09T08:00:00Z', movingTimeS: 3600, avgHr: 152, maxHr: 228 },
        ];
        const insights = computeRiderInsights(activities, now);
        // 98th percentile ignores the single 228 bpm spike and anchors at 180 bpm
        expect(insights.heartRate!.recentMaxHr).toBe(180);
        expect(insights.heartRate!.recentMaxHrActivity?.id).toBe('24');
        expect(insights.heartRate!.observedMaxHrActivity?.id).toBe('24');
        // 120/180=67% (easy), 135/180=75% (tempo), 138/180=77% (tempo), 150/180=83% (hard), 152/180=84% (hard)
        expect(insights.heartRate!.intensityBuckets.map(b => b.rides)).toEqual([1, 2, 2]);
    });

    it('computes 7d/14d/28d rolling momentum and 12-week rolling averages with NP and EF', () => {
        expect(classifyMomentum(6, 6)).toBe('steady');
        expect(classifyMomentum(6.5, 6)).toBe('steady'); // +8.3%
        expect(classifyMomentum(8, 6)).toBe('ramping');  // +33%
        expect(classifyMomentum(4, 6)).toBe('tapering'); // -33%
        expect(classifyMomentum(3, 0)).toBe('returning');
        expect(classifyMomentum(0, 0)).toBe('quiet');

        const now = new Date('2026-06-15T12:00:00Z');
        const activities = [
            // Current 14d (Jun 2..Jun 15): 4h total, NP 210, HR 140 -> EF 1.50
            { distanceM: 30 * MI, elevationM: 500, startDate: '2026-06-14T09:00:00Z', movingTimeS: 7200, deviceWatts: true, weightedWatts: 210, avgHr: 140 },
            { distanceM: 30 * MI, elevationM: 500, startDate: '2026-06-05T09:00:00Z', movingTimeS: 7200, deviceWatts: true, weightedWatts: 210, avgHr: 140 },
            // Prior 14d (May 19..Jun 1): 4h total, NP 200, HR 140 -> EF 1.4286
            { distanceM: 30 * MI, elevationM: 500, startDate: '2026-05-30T09:00:00Z', movingTimeS: 7200, deviceWatts: true, weightedWatts: 200, avgHr: 140 },
            { distanceM: 30 * MI, elevationM: 500, startDate: '2026-05-22T09:00:00Z', movingTimeS: 7200, deviceWatts: true, weightedWatts: 200, avgHr: 140 },
        ];

        const insights = computeRiderInsights(activities, now);
        expect(insights.recentTrends).toBeDefined();
        const d14 = insights.recentTrends!.windows.d14;
        expect(d14.hours).toBeCloseTo(4, 5);
        expect(d14.prevHours).toBeCloseTo(4, 5);
        expect(d14.status).toBe('steady');
        expect(d14.activeDays).toBe(2);
        expect(d14.prevActiveDays).toBe(2);
        expect(d14.avgWeightedWatts).toBeCloseTo(210, 5);
        expect(d14.prevAvgWeightedWatts).toBeCloseTo(200, 5);
        expect(d14.avgEfficiency).toBeCloseTo(1.5, 4);
        expect(insights.recentTrends!.weekly12).toHaveLength(12);
        expect(insights.dailyEffort).toBeDefined();
        expect(insights.dailyEffort).toHaveLength(4);
        const jun14 = insights.dailyEffort!.find(d => d.date === '2026-06-14')!;
        expect(jun14.hours).toBeCloseTo(2, 5);
        expect(jun14.powerWork).toBeCloseTo(2 * 210 * 210, 2);
        expect(jun14.powerHours).toBeCloseTo(2, 5);
    });
});
