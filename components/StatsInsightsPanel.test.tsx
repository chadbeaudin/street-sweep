/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { StatsDialog } from './StatsDialog';
import { UnitsProvider } from './UnitsContext';
import type { RiderInsights } from '@/lib/statsInsights';

jest.mock('recharts', () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
    return { LineChart: Pass, Line: Pass, XAxis: Pass, YAxis: Pass, CartesianGrid: Pass, Tooltip: Pass, ResponsiveContainer: Pass };
});

const sampleInsights: RiderInsights = {
    avgRideHours: 1.5,
    longestRideHours: 5.25,
    avgSpeedMph: 15.2,
    climbingRateFtPerMi: 58,
    everests: 12.4,
    eddington: {
        miles: { value: 52, nextTarget: 53, daysNeeded: 4 },
        km: { value: 84, nextTarget: 85, daysNeeded: 2 },
    },
    durationBuckets: [
        { key: 'short', label: '< 1h', rides: 40, hours: 28 },
        { key: 'standard', label: '1–2h', rides: 120, hours: 175 },
        { key: 'endurance', label: '2–4h', rides: 60, hours: 165 },
        { key: 'epic', label: '4h+', rides: 12, hours: 62 },
    ],
    ytd: {
        year: 2026,
        hours: 120,
        prevHours: 100,
        miles: 1800,
        prevMiles: 1500,
        elevationFeet: 95000,
        prevElevationFeet: 80000,
        rides: 72,
        prevRides: 60,
    },
    streaks: {
        currentWeeks: 9,
        longestWeeks: 24,
        peakMonth: { month: '2025-07', hours: 64, miles: 920, rides: 26 },
    },
    dayOfWeek: [
        { day: 'Mon', rides: 20, hours: 25, miles: 350 },
        { day: 'Tue', rides: 35, hours: 48, miles: 700 },
        { day: 'Wed', rides: 30, hours: 42, miles: 620 },
        { day: 'Thu', rides: 32, hours: 45, miles: 660 },
        { day: 'Fri', rides: 22, hours: 30, miles: 410 },
        { day: 'Sat', rides: 65, hours: 140, miles: 2100 },
        { day: 'Sun', rides: 58, hours: 118, miles: 1750 },
    ],
    seasonality: Array.from({ length: 12 }, (_, i) => ({
        month: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][i],
        avgHours: 10 + i * 2,
        avgMiles: 150 + i * 30,
        totalHours: (10 + i * 2) * 3,
        rides: 20 + i,
    })),
};

const sampleStats = {
    totalActivities: 232,
    totalUniqueMiles: 1240,
    totalElevationFeet: 360000,
    totalDistanceMiles: 6590,
    totalHours: 430,
    explorationPct: 24,
    longestRideMiles: 104,
    biggestClimbFeet: 7850,
    activeDays: 210,
    ridesPerYear: [
        { year: 2024, rides: 100, miles: 2800, hours: 185 },
        { year: 2025, rides: 132, miles: 3790, hours: 245 },
    ],
    split: {
        irl: { activities: 180, distanceMiles: 5200, elevationFeet: 290000, longestRideMiles: 104, biggestClimbFeet: 7850, activeDays: 165, hours: 350 },
        virtual: { activities: 52, distanceMiles: 1390, elevationFeet: 70000, longestRideMiles: 45, biggestClimbFeet: 2200, activeDays: 45, hours: 80 },
    },
    rideTypeBreakdown: {
        mountain: { rides: 60, miles: 1100, elevationFeet: 120000, hours: 110 },
        roadGravel: { rides: 120, miles: 4100, elevationFeet: 170000, hours: 240 },
    },
    cities: [{ name: 'Spokane', state: 'WA', activityCount: 150, riddenMiles: 320, totalMiles: 1100, percent: 29.1 }],
    bikingStats: {
        countries: ['United States'],
        states: [{ name: 'Washington', country: 'United States' }],
        counties: [{ name: 'Spokane County', state: 'Washington', country: 'United States' }],
        cities: [{ name: 'Spokane', county: 'Spokane County', state: 'Washington', country: 'United States' }],
    },
    insights: sampleInsights,
};

describe('StatsDialog Insights alternate panel', () => {
    beforeEach(() => {
        localStorage.clear();
        global.fetch = jest.fn((url: string) => Promise.resolve({
            json: async () => (url === '/api/stats' ? sampleStats : { readings: [{ value: 255, date: '2025-01-10', activityId: '1' }, { value: 278, date: '2026-04-01', activityId: '2' }] }),
        })) as unknown as typeof fetch;
    });

    it('switches to Insights view, persists choice, and navigates Overview -> Saddle & Effort -> Exploration', async () => {
        render(
            <UnitsProvider>
                <StatsDialog
                    isOpen={true}
                    onClose={jest.fn()}
                    riddenRoads={[[[47.65, -117.4], [47.66, -117.39]]]}
                    activityElevations={[]}
                    activityTypes={[]}
                    stravaCredentials={{ sessionLinked: true }}
                    activityMode="cycling"
                />
            </UnitsProvider>
        );

        expect(await screen.findByText('Your Coverage')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Insights' }));

        expect(screen.getByText('Rider Insights')).toBeInTheDocument();
        expect(localStorage.getItem('stats_view_mode')).toBe('insights');
        expect(screen.getAllByText('Time in the Saddle').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText('430')).toBeInTheDocument();
        expect(screen.getByText(/17\.9 full days/)).toBeInTheDocument();
        expect(screen.getByText(/E52/)).toBeInTheDocument();
        expect(screen.getByText('2026 Pace vs 2025 YTD')).toBeInTheDocument();
        expect(screen.getByText('Duration Breakdown')).toBeInTheDocument();

        // Switch to Saddle & Effort tab
        fireEvent.click(screen.getByRole('tab', { name: 'Saddle & Effort' }));
        expect(screen.getByText('Day of Week Rhythm')).toBeInTheDocument();
        expect(screen.getByText('Seasonal Curve')).toBeInTheDocument();
        expect(screen.getByText('9 wks')).toBeInTheDocument();
        expect(screen.getByText('FTP Progression')).toBeInTheDocument();

        // Switch to Exploration tab
        fireEvent.click(screen.getByRole('tab', { name: 'Exploration' }));
        expect(screen.getByText('Unique Roads Covered')).toBeInTheDocument();
        expect(screen.getByText('Spokane, WA')).toBeInTheDocument();
        expect(screen.getByText('29.1%')).toBeInTheDocument();
    });
});
