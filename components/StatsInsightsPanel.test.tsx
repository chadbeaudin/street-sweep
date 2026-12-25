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
    return { ComposedChart: Pass, Bar: Pass, Area: Pass, ReferenceLine: Pass, LineChart: Pass, Line: Pass, XAxis: Pass, YAxis: Pass, CartesianGrid: Pass, Tooltip: Pass, ResponsiveContainer: Pass };
});

const sampleInsights: RiderInsights = {
    avgRideHours: 1.5,
    longestRideHours: 5.25,
    longestRideHoursActivity: { id: '1001', name: 'Endurance MTB Loop', date: '2025-08-14T08:00:00Z' },
    longestRideDistanceActivity: { id: '1002', name: 'Spokane Century', date: '2025-07-04T07:00:00Z' },
    biggestClimbActivity: { id: '1003', name: 'Mt. Spokane Summit', date: '2025-09-20T09:00:00Z' },
    avgSpeedMph: 15.2,
    climbingRateFtPerMi: 58,
    everests: 12.4,
    eddington: {
        miles: { value: 52, nextTarget: 53, daysNeeded: 4 },
        km: { value: 84, nextTarget: 85, daysNeeded: 2 },
        minutes: { value: 112, nextTarget: 113, daysNeeded: 3 },
        elevationFeet100: { value: 33, nextTarget: 34, daysNeeded: 3 },
        elevationMeters100: { value: 14, nextTarget: 15, daysNeeded: 5 },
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
        currentRange: { startDate: '2026-04-13', endDate: '2026-06-14' },
        longestWeeks: 24,
        longestRange: { startDate: '2024-03-04', endDate: '2024-08-18' },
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
    power: {
        ridesWithPower: 140,
        totalKj: 185000,
        avgKjPerHour: 710,
        avgWatts: 195,
        avgWeightedWatts: 215,
        peakWeightedWatts: 268,
        peakWeightedWattsActivity: { id: '1004', name: 'Threshold Crits', date: '2026-03-15T10:00:00Z' },
        maxWatts: 940,
        maxWattsActivity: { id: '1005', name: 'Town Line Sprint', date: '2026-04-02T17:00:00Z' },
        avgVariabilityIndex: 1.1,
        monthlyEfficiency: [
            { month: '2026-03', ef: 1.42, avgWeightedWatts: 210, avgHr: 148, rides: 14 },
            { month: '2026-04', ef: 1.48, avgWeightedWatts: 216, avgHr: 146, rides: 16 },
        ],
    },
    heartRate: {
        ridesWithHr: 210,
        avgHr: 144,
        observedMaxHr: 192,
        observedMaxHrActivity: { id: '1006', name: 'Hill Climb Race', date: '2024-06-22T09:00:00Z' },
        recentMaxHr: 188,
        recentMaxHrActivity: { id: '1007', name: 'VO2 Intervals', date: '2026-05-10T08:00:00Z' },
        avgAerobicEfficiency: 1.46,
        intensityBuckets: [
            { key: 'easy', label: 'Easy (<75%)', rides: 90, hours: 160 },
            { key: 'tempo', label: 'Tempo (75–85%)', rides: 85, hours: 150 },
            { key: 'hard', label: 'Hard (85%+)', rides: 35, hours: 45 },
        ],
    },
    recentTrends: {
        windows: {
            d7: { days: 7, hours: 5, prevHours: 5, miles: 75, prevMiles: 72, elevationFeet: 3500, prevElevationFeet: 3400, rides: 3, prevRides: 3, activeDays: 3, prevActiveDays: 3, avgWeightedWatts: 212, prevAvgWeightedWatts: 210, avgEfficiency: 1.48, prevAvgEfficiency: 1.46, status: 'steady' },
            d14: { days: 14, hours: 10, prevHours: 9.8, miles: 147, prevMiles: 142, elevationFeet: 6900, prevElevationFeet: 6600, rides: 6, prevRides: 6, activeDays: 6, prevActiveDays: 6, avgWeightedWatts: 211, prevAvgWeightedWatts: 206, avgEfficiency: 1.47, prevAvgEfficiency: 1.44, status: 'steady' },
            d28: { days: 28, hours: 19.8, prevHours: 16, miles: 289, prevMiles: 240, elevationFeet: 13500, prevElevationFeet: 11000, rides: 12, prevRides: 10, activeDays: 12, prevActiveDays: 10, avgWeightedWatts: 209, prevAvgWeightedWatts: 202, avgEfficiency: 1.46, prevAvgEfficiency: 1.41, status: 'ramping' },
        },
        weekly12: Array.from({ length: 12 }, (_, i) => ({
            weekStart: `2026-04-${String((i % 28) + 1).padStart(2, '0')}`,
            hours: 4.5 + (i % 3) * 0.5,
            miles: 70 + (i % 3) * 8,
            elevationFeet: 3200,
            rides: 3,
            rolling4wkHours: 5.0,
            rolling4wkMiles: 75,
            avgWeightedWatts: 205 + i,
            avgEfficiency: 1.42 + i * 0.005,
        })),
    },
    dailyEffort: Array.from({ length: 14 }, (_, i) => ({
        date: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10),
        hours: 1.5,
        powerWork: 1.5 * 220 * 220,
        powerHours: 1.5,
        hrWeightedSum: 0,
        hrHours: 0,
        allHrWeightedSum: 1.5 * 145,
        allHrHours: 1.5,
        fallbackHours: 0,
    })),
};

const sampleStats = {
    totalActivities: 232,
    totalUniqueMiles: 1240,
    totalElevationFeet: 1209886,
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

const sampleBiometrics = {
    weightKg: 75,
    weightSource: 'garmin' as const,
    weightUpdatedAt: '2026-06-14T12:00:00Z',
    manualWeightKg: null,
    manualWeightUpdatedAt: null,
    garminConnected: true,
    garminEmail: 'rider@example.com',
    garminSyncedAt: '2026-06-14T12:00:00Z',
    garminWeightKg: 75,
    vo2MaxCycling: 58,
    vo2MaxRunning: 54,
    restingHr: 48,
    lactateHr: 171,
    garminFtpWatts: 285,
    ftpSource: 'strava' as const,
};

describe('StatsDialog Rider Insights view', () => {
    beforeEach(() => {
        localStorage.clear();
        global.fetch = jest.fn((url: string) => Promise.resolve({
            ok: true,
            json: async () => (
                url === '/api/stats'
                    ? sampleStats
                    : url === '/api/biometrics'
                        ? sampleBiometrics
                        : { readings: [{ value: 255, date: '2025-01-10', activityId: '1' }, { value: 278, date: '2026-04-01', activityId: '2' }] }
            ),
        })) as unknown as typeof fetch;
    });

    it('opens directly into Rider Insights without a Classic toggle and navigates Overview -> Saddle & Effort -> Exploration', async () => {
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

        expect(await screen.findByText('430')).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Rider Insights' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Classic' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Insights' })).not.toBeInTheDocument();
        expect(screen.getAllByText('Time in the Saddle').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText(/17\.9 full days/)).toBeInTheDocument();
        // IRL vs Virtual splits on Time, Distance, and Climbed cards
        expect(screen.getByText('IRL 5,200 mi')).toBeInTheDocument();
        expect(screen.getByText('Virt 1,390 mi')).toBeInTheDocument();
        expect(screen.getByText('IRL 290k ft')).toBeInTheDocument();
        expect(screen.getByText('Virt 70k ft')).toBeInTheDocument();
        // Million+ climbing formats compactly (1.21M) without overflowing, keeping exact value in title
        expect(screen.getByTitle('1,209,886 ft')).toHaveTextContent('1.21Mft');
        expect(screen.getByText(/E52/)).toBeInTheDocument();
        // Eddington explanation tooltip opens on click/hover and toggles between mi and min
        fireEvent.click(screen.getByRole('button', { name: 'What is the Eddington number?' }));
        expect(screen.getByRole('tooltip')).toHaveTextContent(/largest number where you've ridden at least E miles/i);
        fireEvent.click(screen.getByRole('button', { name: 'min' }));
        expect(screen.getByText(/E112/)).toBeInTheDocument();
        expect(screen.getByRole('tooltip')).toHaveTextContent(/at least E moving minutes/i);
        fireEvent.click(screen.getByRole('button', { name: 'ft' }));
        expect(screen.getByText(/E33/)).toBeInTheDocument();
        expect(screen.getByText(/33 days ≥ 3,300 ft/)).toBeInTheDocument();
        expect(screen.getByText(/3 more days of 3,400\+ ft → E34/)).toBeInTheDocument();
        expect(screen.getByRole('tooltip')).toHaveTextContent(/at least E × 100 ft/i);
        fireEvent.click(screen.getByRole('button', { name: 'What is the Eddington number?' }));
        expect(screen.getByText('2026 Pace vs 2025 YTD')).toBeInTheDocument();
        // Distilled 14-day Trend summary on Overview clicks through to full trend on Saddle & Effort
        expect(screen.getByText('Last 14 Days')).toBeInTheDocument();
        expect(screen.getByText('Steady')).toBeInTheDocument();
        expect(screen.getByText('Duration Breakdown')).toBeInTheDocument();

        // Click distilled 14-day trend banner -> jumps straight to Saddle & Effort with full 12-week trend
        fireEvent.click(screen.getByRole('button', { name: /Last 14 Days.*View 12-week trend/i }));
        expect(screen.getByText('Recent Trend & Momentum')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '28d' }));
        expect(screen.getByText('Ramping Up')).toBeInTheDocument();
        expect(screen.getByText('Day of Week Rhythm')).toBeInTheDocument();
        expect(screen.getByText('Seasonal Curve')).toBeInTheDocument();
        expect(screen.getByText('9 wks')).toBeInTheDocument();
        expect(screen.getByText('Training Load & Fitness')).toBeInTheDocument();
        expect(screen.getByText('7d Load')).toBeInTheDocument();
        expect(screen.getByText('Fitness (42d)')).toBeInTheDocument();
        expect(screen.getByText('Fatigue (7d)')).toBeInTheDocument();
        expect(screen.getAllByText('Form').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText('Power & W/kg')).toBeInTheDocument();
        // Prefers latest Strava FTP (278W / 75kg = 3.71) when ftpSource is 'strava'
        expect(screen.getByText('3.71')).toBeInTheDocument();
        expect(screen.getByText('Heart Rate & Fitness')).toBeInTheDocument();
        expect(screen.getByText('Aerobic Efficiency Trend (W/bpm)')).toBeInTheDocument();
        expect(screen.getByText('FTP Progression')).toBeInTheDocument();

        // Info tooltips for NP, EF, VI, and kJ open on click/hover
        const npButtons = screen.getAllByRole('button', { name: 'What is Normalized Power?' });
        fireEvent.click(npButtons[0]);
        expect(screen.getByRole('tooltip')).toHaveTextContent(/Normalized Power \(NP\)/i);
        fireEvent.click(npButtons[0]);

        const efButtons = screen.getAllByRole('button', { name: 'What is Aerobic Efficiency?' });
        fireEvent.click(efButtons[0]);
        expect(screen.getByRole('tooltip')).toHaveTextContent(/Aerobic Efficiency \(EF/i);
        fireEvent.click(efButtons[0]);

        fireEvent.click(screen.getByRole('button', { name: 'What is Variability Index?' }));
        expect(screen.getByRole('tooltip')).toHaveTextContent(/Variability Index \(VI/i);
        fireEvent.click(screen.getByRole('button', { name: 'What is Variability Index?' }));

        fireEvent.click(screen.getByRole('button', { name: 'What is Total Work (kJ)?' }));
        expect(screen.getByRole('tooltip')).toHaveTextContent(/kilojoules \(kJ\)/i);
        fireEvent.click(screen.getByRole('button', { name: 'What is Total Work (kJ)?' }));

        // Open Biometrics & Weight dialog and verify Garmin explainer + manual weight + FTP source toggle
        fireEvent.click(screen.getByRole('button', { name: /Update weight \/ Garmin/i }));
        expect(screen.getByText('Why connect Garmin for biometrics?')).toBeInTheDocument();
        expect(screen.getByText('Manual Weight')).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: /Latest from Strava/i })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('radio', { name: /Latest from Garmin/i })).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(screen.getByRole('button', { name: 'Close biometrics dialog' }));

        // Switch to Exploration tab
        fireEvent.click(screen.getByRole('tab', { name: 'Exploration' }));
        expect(screen.getByText('Unique Roads Covered')).toBeInTheDocument();
        expect(screen.getByText('Spokane, WA')).toBeInTheDocument();
        expect(screen.getByText('29.1%')).toBeInTheDocument();
    });

    it('links every single-activity stat to its Strava activity and omits link for Garmin FTP', async () => {
        global.fetch = jest.fn((url: string) => Promise.resolve({
            ok: true,
            json: async () => (
                url === '/api/stats'
                    ? sampleStats
                    : url === '/api/biometrics'
                        ? sampleBiometrics
                        : { readings: [{ value: 290, date: '2025-01-10', activityId: '2001' }, { value: 278, date: '2026-04-01', activityId: '2002' }] }
            ),
        })) as unknown as typeof fetch;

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

        await screen.findByText('430');
        fireEvent.click(screen.getByRole('tab', { name: 'Saddle & Effort' }));

        const linkFor = (text: string | RegExp) => screen.getByRole('link', { name: text });

        // Spotlight records
        const longestTime = linkFor('5h 15m');
        expect(longestTime).toHaveAttribute('href', 'https://www.strava.com/activities/1001');
        expect(longestTime).toHaveAttribute('target', '_blank');
        expect(longestTime).toHaveAttribute('rel', 'noopener noreferrer');
        expect(longestTime.getAttribute('title')).toContain('Endurance MTB Loop');

        expect(linkFor('104 mi longest dist')).toHaveAttribute('href', 'https://www.strava.com/activities/1002');
        expect(linkFor('7,850')).toHaveAttribute('href', 'https://www.strava.com/activities/1003');

        // Power & W/kg records
        expect(linkFor(/3\.71\s*W\/kg/)).toHaveAttribute('href', 'https://www.strava.com/activities/2002');
        expect(linkFor(/268\s*W/)).toHaveAttribute('href', 'https://www.strava.com/activities/1004');
        expect(linkFor('940W max')).toHaveAttribute('href', 'https://www.strava.com/activities/1005');

        // Heart rate records
        expect(linkFor(/192\s*bpm/)).toHaveAttribute('href', 'https://www.strava.com/activities/1006');
        expect(linkFor('188 bpm (12 mo)')).toHaveAttribute('href', 'https://www.strava.com/activities/1007');

        // FTP Progression (Current != Peak)
        expect(linkFor(/Latest.*2026/)).toHaveAttribute('href', 'https://www.strava.com/activities/2002');
        expect(linkFor(/278\s*W/)).toHaveAttribute('href', 'https://www.strava.com/activities/2002');
        expect(linkFor(/290\s*W/)).toHaveAttribute('href', 'https://www.strava.com/activities/2001');
    });

    it('does not link FTP W/kg card when Garmin is the active FTP source', async () => {
        global.fetch = jest.fn((url: string) => Promise.resolve({
            ok: true,
            json: async () => (
                url === '/api/stats'
                    ? sampleStats
                    : url === '/api/biometrics'
                        ? { ...sampleBiometrics, ftpSource: 'garmin' }
                        : { readings: [{ value: 278, date: '2026-04-01', activityId: '2002' }] }
            ),
        })) as unknown as typeof fetch;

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

        await screen.findByText('430');
        fireEvent.click(screen.getByRole('tab', { name: 'Saddle & Effort' }));

        // Garmin FTP 285W / 75kg = 3.80 W/kg, not tied to a Strava activity
        expect(screen.getByText('3.80')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: /3\.80/ })).not.toBeInTheDocument();
    });

    it('opens the Timeline tab scoped to that month when clicking Peak Month Ever', async () => {
        const fetchMock = jest.fn((url: string, init?: RequestInit) => {
            if (url === '/api/stats') return Promise.resolve({ ok: true, json: async () => sampleStats });
            if (url === '/api/biometrics') return Promise.resolve({ ok: true, json: async () => sampleBiometrics });
            if (url === '/api/stats/range') {
                const body = JSON.parse(String(init?.body ?? '{}'));
                return Promise.resolve({
                    ok: true,
                    json: async () => ({
                        startDate: body.startDate,
                        endDate: body.endDate,
                        activities: [
                            { id: '3001', name: 'July Peak Ride', date: '2025-07-12T08:00:00Z', miles: 55, elevationFeet: 4200, hours: 3.5, mountainBike: false, isVirtual: false },
                        ],
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: async () => ({ readings: [] }) });
        });
        global.fetch = fetchMock as unknown as typeof fetch;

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

        await screen.findByText('430');
        fireEvent.click(screen.getByRole('tab', { name: 'Saddle & Effort' }));

        const peakBtn = screen.getByRole('button', { name: /Jul 2025/i });
        fireEvent.click(peakBtn);

        expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true');
        const rideLink = await screen.findByRole('link', { name: 'July Peak Ride' });
        expect(rideLink).toHaveAttribute('href', 'https://www.strava.com/activities/3001');
        expect(screen.getByLabelText('Start date')).toHaveValue('2025-07-01');
        expect(screen.getByLabelText('End date')).toHaveValue('2025-07-31');

        // Go back to Saddle & Effort and click Best streak -> jumps to longest streak range
        fireEvent.click(screen.getByRole('tab', { name: 'Saddle & Effort' }));
        fireEvent.click(screen.getByRole('button', { name: /Best: 24 wks/i }));
        expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByLabelText('Start date')).toHaveValue('2024-03-04');
        expect(screen.getByLabelText('End date')).toHaveValue('2024-08-18');

        // Go back and click Current streak -> jumps to current streak range
        fireEvent.click(screen.getByRole('tab', { name: 'Saddle & Effort' }));
        fireEvent.click(screen.getByRole('button', { name: /9 wks/i }));
        expect(screen.getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByLabelText('Start date')).toHaveValue('2026-04-13');
        expect(screen.getByLabelText('End date')).toHaveValue('2026-06-14');
    });
});
