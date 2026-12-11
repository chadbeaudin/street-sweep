import { computeEddington, computeRiderInsights } from './statsInsights';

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

describe('computeRiderInsights', () => {
    it('computes saddle time, Eddington by day, YTD pace, streaks, day-of-week, and seasonality', () => {
        const now = new Date('2026-06-15T12:00:00Z');
        const activities = [
            // Same calendar day (2026-06-14, Sunday): two 2-mile spins sum to 4 miles for Eddington
            { distanceM: 2 * MI, elevationM: 100, startDate: '2026-06-14T08:00:00Z', movingTimeS: 1800 }, // 0.5h (<1h)
            { distanceM: 2 * MI, elevationM: 100, startDate: '2026-06-14T16:00:00Z', movingTimeS: 3600 }, // 1.0h (1-2h)
            // Prior week (2026-06-06, Saturday): 50 miles, 3h (2-4h)
            { distanceM: 50 * MI, elevationM: 1000, startDate: '2026-06-06T09:00:00Z', movingTimeS: 10800 },
            // Two weeks prior (2026-05-30, Saturday): 70 miles, 4.5h (4h+)
            { distanceM: 70 * MI, elevationM: 2000, startDate: '2026-05-30T09:00:00Z', movingTimeS: 16200 },
            // Previous year before June 15 (included in prevYTD)
            { distanceM: 30 * MI, elevationM: 500, startDate: '2025-05-10T10:00:00Z', movingTimeS: 7200 },
            // Previous year after June 15 (excluded from prevYTD)
            { distanceM: 100 * MI, elevationM: 3000, startDate: '2025-09-01T10:00:00Z', movingTimeS: 21600 },
        ];

        const insights = computeRiderInsights(activities, now);

        expect(insights.longestRideHours).toBeCloseTo(6, 5);
        expect(insights.avgRideHours).toBeCloseTo((0.5 + 1 + 3 + 4.5 + 2 + 6) / 6, 5);
        expect(insights.everests).toBeCloseTo((6700 * 3.28084) / 29029, 3);
        expect(insights.durationBuckets.map(b => b.rides)).toEqual([1, 1, 2, 2]);

        // Eddington miles: daily totals are [100, 70, 50, 30, 4] -> 4 days >= 4 -> E=4, need 1 more day >= 5 (already have 4 days >= 5)
        expect(insights.eddington.miles).toEqual({ value: 4, nextTarget: 5, daysNeeded: 1 });

        // YTD 2026 (through Jun 15): 4 rides, 124 mi, 9h; prevYTD 2025 (through Jun 15): 1 ride, 30 mi, 2h
        expect(insights.ytd.year).toBe(2026);
        expect(insights.ytd.rides).toBe(4);
        expect(insights.ytd.miles).toBeCloseTo(124, 5);
        expect(insights.ytd.hours).toBeCloseTo(9, 5);
        expect(insights.ytd.prevRides).toBe(1);
        expect(insights.ytd.prevMiles).toBeCloseTo(30, 5);
        expect(insights.ytd.prevHours).toBeCloseTo(2, 5);

        // Streaks: 2026-05-30 (wk22), 2026-06-06 (wk23), 2026-06-14 (wk24, prev week from Mon Jun 15 wk25) -> 3 consecutive weeks!
        expect(insights.streaks.currentWeeks).toBe(3);
        expect(insights.streaks.longestWeeks).toBe(3);
        expect(insights.streaks.peakMonth?.month).toBe('2025-09');

        // Day of week: Saturday (index 5) has 3 rides, Sunday (index 6) has 2 rides, Monday (index 0) has 1 ride (2025-09-01)
        expect(insights.dayOfWeek[5].rides).toBe(3);
        expect(insights.dayOfWeek[6].rides).toBe(2);
        expect(insights.dayOfWeek[0].rides).toBe(1);
    });
});
