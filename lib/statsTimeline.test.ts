import {
    buildTimelineBuckets,
    chooseGranularity,
    filterTimelineActivities,
    formatShortRange,
    localToday,
    monthRange,
    presetRange,
    sortTimelineActivities,
    summarizeTimeline,
    type TimelineActivity,
} from './statsTimeline';

const sample: TimelineActivity[] = [
    {
        id: '1',
        name: 'Morning Climb',
        date: '2026-06-02T14:00:00Z',
        miles: 30,
        elevationFeet: 2500,
        hours: 2,
        mountainBike: false,
        isVirtual: false,
        deviceWatts: true,
        avgWatts: 190,
        weightedWatts: 210,
        kilojoules: 1368,
        avgHr: 148,
        maxHr: 178,
    },
    {
        id: '2',
        name: 'Zwift Tempo',
        date: '2026-06-10T18:00:00Z',
        miles: 20,
        elevationFeet: 800,
        hours: 1,
        mountainBike: false,
        isVirtual: true,
        deviceWatts: true,
        avgWatts: 200,
        weightedWatts: 205,
        kilojoules: 720,
        avgHr: 152,
        maxHr: 170,
    },
    {
        id: '3',
        name: 'MTB Loop (no PM)',
        date: '2026-06-10T22:00:00Z',
        miles: 12,
        elevationFeet: 1500,
        hours: 1.5,
        mountainBike: true,
        isVirtual: false,
        deviceWatts: false,
        avgWatts: 240, // estimated — must not count in power stats
        avgHr: 160,
    },
];

describe('statsTimeline', () => {
    it('picks granularity based on date span', () => {
        expect(chooseGranularity('2026-06-08', '2026-06-14')).toBe('day');
        expect(chooseGranularity('2026-06-01', '2026-06-30')).toBe('week');
        expect(chooseGranularity('2025-07-01', '2026-06-30')).toBe('month');
        expect(chooseGranularity('2024-01-01', '2026-12-31')).toBe('year');
    });

    it('builds weekly buckets inside a month with outdoor/virtual split and empty weeks preserved', () => {
        const buckets = buildTimelineBuckets(sample, '2026-06-01', '2026-06-30', 'week');
        expect(buckets.length).toBe(5);
        // Week 1 (Jun 1–7): Morning Climb (2h outdoor)
        expect(buckets[0].startDate).toBe('2026-06-01');
        expect(buckets[0].endDate).toBe('2026-06-07');
        expect(buckets[0].outdoorHours).toBe(2);
        expect(buckets[0].virtualHours).toBe(0);
        // Week 2 (Jun 8–14): Zwift Tempo (1h virtual) + MTB Loop (1.5h outdoor)
        expect(buckets[1].startDate).toBe('2026-06-08');
        expect(buckets[1].endDate).toBe('2026-06-14');
        expect(buckets[1].outdoorHours).toBe(1.5);
        expect(buckets[1].virtualHours).toBe(1);
        expect(buckets[1].rides).toBe(2);
        // Week 3 (Jun 15–21): empty
        expect(buckets[2].rides).toBe(0);
    });

    it('builds daily buckets for a single week', () => {
        const buckets = buildTimelineBuckets(sample, '2026-06-08', '2026-06-14', 'day');
        expect(buckets).toHaveLength(7);
        const jun10 = buckets.find(b => b.startDate === '2026-06-10');
        expect(jun10?.rides).toBe(2);
        expect(jun10?.hours).toBeCloseTo(2.5, 5);
    });

    it('filters by outdoor/virtual and summarizes power (deviceWatts only) and HR', () => {
        const outdoor = filterTimelineActivities(sample, '2026-06-01', '2026-06-30', 'outdoor');
        expect(outdoor.map(a => a.id)).toEqual(['1', '3']);
        const virtual = filterTimelineActivities(sample, '2026-06-01', '2026-06-30', 'virtual');
        expect(virtual.map(a => a.id)).toEqual(['2']);

        const sum = summarizeTimeline(sample);
        expect(sum.rides).toBe(3);
        expect(sum.hours).toBeCloseTo(4.5, 5);
        expect(sum.activeDays).toBe(2);
        expect(sum.totalKj).toBe(2088);
        // Time-weighted NP across real PM rides only: (210*2 + 205*1) / 3 = 208.33
        expect(sum.avgWeightedWatts).toBeCloseTo(625 / 3, 4);
        // Time-weighted HR across all 3 rides: (148*2 + 152*1 + 160*1.5) / 4.5
        expect(sum.avgHr).toBeCloseTo((296 + 152 + 240) / 4.5, 4);
    });

    it('leaves rides with no distance out of the average speed (#371)', () => {
        const ridden = { ...sample[0], miles: 30, hours: 2 };
        const trainer = { ...sample[1], miles: 0, hours: 1 };
        expect(summarizeTimeline([ridden, trainer])).toMatchObject({ hours: 3, avgSpeedMph: 15 });
        expect(summarizeTimeline([trainer]).avgSpeedMph).toBe(0);
    });

    it('leaves walks out of the average pace, and sorts by pace (#389)', () => {
        const run = { ...sample[0], id: 'run', kind: 'run' as const, miles: 7, hours: 1 };
        const walk = { ...sample[0], id: 'walk', kind: 'walk' as const, miles: 3, hours: 1 };
        expect(summarizeTimeline([run, walk])).toMatchObject({ miles: 10, hours: 2, avgSpeedMph: 7 });
        expect(sortTimelineActivities([walk, run], 'pace').map(a => a.id)).toEqual(['run', 'walk']);
    });

    it('sorts by power, hours, and date', () => {
        expect(sortTimelineActivities(sample, 'power').map(a => a.id)).toEqual(['1', '2', '3']);
        expect(sortTimelineActivities(sample, 'hours').map(a => a.id)).toEqual(['1', '3', '2']);
    });

    it('computes presets and concise range labels', () => {
        const now = new Date('2026-06-15T12:00:00Z');
        expect(presetRange('30d', now)).toEqual({ startDate: '2026-05-17', endDate: '2026-06-15', label: 'Last 30 Days' });
        expect(presetRange('ytd', now)).toEqual({ startDate: '2026-01-01', endDate: '2026-06-15', label: '2026 YTD' });
        expect(formatShortRange('2026-01-01', '2026-12-31')).toBe('2026');
        expect(formatShortRange('2026-06-01', '2026-06-30')).toBe('Jun 2026');
        expect(formatShortRange('2026-06-08', '2026-06-14')).toBe('Jun 8–14, 2026');
        expect(monthRange('2020-06')).toEqual({ startDate: '2020-06-01', endDate: '2020-06-30', label: 'Jun 2020' });
        expect(monthRange('2024-02')).toEqual({ startDate: '2024-02-01', endDate: '2024-02-29', label: 'Feb 2024' });
        expect(monthRange('invalid')).toBeNull();
    });
});

describe('localToday', () => {
    it("is the viewer's own day, not UTC's", () => {
        const evening = new Date(2026, 11, 31, 23, 30);
        expect(localToday(evening).toISOString()).toBe('2026-12-31T00:00:00.000Z');
        expect(presetRange('ytd', localToday(evening)).startDate).toBe('2026-01-01');
    });
});
