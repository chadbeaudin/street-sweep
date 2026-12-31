/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { StatsInsightsPanel, type InsightsStatsData } from './StatsInsightsPanel';
import { StatsTimelinePanel } from './StatsTimelinePanel';
import { StatsYearDetail } from './StatsYearDetail';
import { UnitsProvider } from './UnitsContext';
import { computeRiderInsights } from '@/lib/statsInsights';
import { computeRunTypeBreakdown } from '@/lib/running';
import { computeYearDetail } from '@/lib/stats';
import { toDateOnly } from '@/lib/statsTimeline';

jest.mock('recharts', () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
    return { ComposedChart: Pass, Bar: Pass, Area: Pass, ReferenceLine: Pass, LineChart: Pass, Line: Pass, XAxis: Pass, YAxis: Pass, CartesianGrid: Pass, Tooltip: Pass, ResponsiveContainer: Pass };
});

const MI = 1609.344;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const activities = [
    { id: '1', name: 'Parkrun', kind: 'run' as const, distanceM: 5000, elevationM: 10, startDate: daysAgo(2), movingTimeS: 1200, avgHr: 175 },
    { id: '2', name: 'Easy', kind: 'trail' as const, distanceM: 6 * MI, elevationM: 100, startDate: daysAgo(4), movingTimeS: 3600, avgHr: 145 },
    { id: '3', name: 'Stroll', kind: 'walk' as const, distanceM: 3 * MI, elevationM: 0, startDate: daysAgo(5), movingTimeS: 3600 },
];
const year = new Date().getUTCFullYear();

const stats = (withPower = false): InsightsStatsData => ({
    totalActivities: 3, totalHours: 2.33, totalDistanceMiles: 12.1, totalElevationFeet: 360,
    ridesPerYear: [{ year: year - 1, rides: 1, miles: 5, hours: 1 }, { year, rides: 3, miles: 12, hours: 2 }],
    runTypeBreakdown: computeRunTypeBreakdown(['Run', 'TrailRun', 'Walk'], activities.map(a => a.distanceM), activities.map(a => a.elevationM), activities.map(a => a.startDate), activities.map(a => a.movingTimeS)),
    insights: computeRiderInsights(activities.map(a => ({ ...a, ...(withPower ? { deviceWatts: true, avgWatts: 250, weightedWatts: 260 } : {}) })), new Date(), 'running'),
});
const panel = (data = stats()) => render(<UnitsProvider><StatsInsightsPanel stats={data} ftpReadings={[{ value: 280, date: '2026-01-01', activityId: '9' }]} activityMode="running" onSelectYear={() => {}} /></UnitsProvider>);

describe('running stats (#389)', () => {
    it('splits the overview into road, trail and walking, in a runner\'s words', () => {
        const { container } = panel();
        expect(screen.getByText('Activity Mix')).toBeInTheDocument();
        for (const label of ['Road Run', 'Trail Run', 'Walk / Hike']) expect(screen.getAllByText(label).length).toBeGreaterThan(0);
        expect(screen.getByTestId(`trail-bar-${new Date(activities[1].startDate).getUTCFullYear()}`)).toBeInTheDocument();
        expect(container.textContent).not.toMatch(/saddle|mountain bike/i);
    });

    it('shows pace, race times and efficiency where cycling has speed, FTP and power', () => {
        const { container } = panel();
        fireEvent.click(screen.getByRole('tab', { name: 'Time & Effort' }));
        const row = screen.getByRole('row', { name: /^5K/ });
        expect(within(row).getByRole('link')).toHaveAttribute('href', 'https://www.strava.com/activities/1');
        expect(row).toHaveTextContent('20:00');
        expect(row).toHaveTextContent('6:26 /mi');
        // Never run, but predicted.
        expect(screen.getByRole('row', { name: /^Marathon/ })).toHaveTextContent(/—.*3:1\d:\d\d/);
        expect(screen.getByText('Running Efficiency')).toBeInTheDocument();
        expect(screen.getByText('Run Pace')).toBeInTheDocument();
        expect(container.textContent).not.toMatch(/FTP|W\/bpm|saddle|mph|Power/i);
    });

    it('shows running power, but never compares it with a cycling FTP', () => {
        const { container } = panel(stats(true));
        fireEvent.click(screen.getByRole('tab', { name: 'Time & Effort' }));
        expect(screen.getByText(/3 runs with power/)).toBeInTheDocument();
        expect(screen.getByText('Avg Norm Power')).toBeInTheDocument();
        expect(container.textContent).not.toMatch(/FTP|280|Variability|Total Work/);
    });

    it('shows pace instead of power in the timeline, and marks walks and trails', async () => {
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => ({
            ok: true,
            json: async () => ({
                ...JSON.parse(String(init?.body)),
                activities: activities.map(a => ({ id: a.id, name: a.name, date: a.startDate, miles: a.distanceM / MI, elevationFeet: 0, hours: a.movingTimeS / 3600, mountainBike: false, isVirtual: false, kind: a.kind, deviceWatts: true, weightedWatts: 260 })),
            }),
        })) as unknown as typeof fetch;
        render(<UnitsProvider><StatsTimelinePanel activityMode="running" initialRange={{ startDate: toDateOnly(new Date(Date.now() - 20 * 86_400_000)), endDate: toDateOnly(new Date()), label: 'Recent' }} /></UnitsProvider>);
        expect((await screen.findByText('Stroll')).closest('tr')).toHaveTextContent('Walk / Hike');
        expect(screen.getByText('Easy').closest('tr')).toHaveTextContent('10:00 /mi');
        expect(screen.getByText('Easy').closest('tr')).toHaveTextContent('Trail');
        // Both runs, not the walk: 9.1 miles in 1h 20m.
        expect(screen.getByText(/avg run/)).toHaveTextContent('8:47 /mi avg run');
        expect(screen.queryByText('260W')).not.toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Sort activities'), { target: { value: 'pace' } });
        expect(screen.getAllByTitle('View on Strava').map(a => a.textContent)).toEqual(['Parkrun', 'Easy', 'Stroll']);
    });

    it('shows the average pace of the runs in a year', async () => {
        const detail = computeYearDetail(2026, [
            { id: '1', name: 'Run', start_date: '2026-03-01T08:00:00Z', distance: 6 * MI, moving_time: 3600, type: 'Run' },
            { id: '2', name: 'Walk', start_date: '2026-03-02T08:00:00Z', distance: 3 * MI, moving_time: 3600, type: 'Walk' },
        ], new Map(), 'running');
        global.fetch = jest.fn(async () => ({ json: async () => detail })) as unknown as typeof fetch;
        render(<UnitsProvider><StatsYearDetail year={2026} month={null} onSelectMonth={() => {}} stravaCredentials={{}} activityMode="running" activityNounPlural="runs" /></UnitsProvider>);
        expect((await screen.findByText('Avg Run Pace')).parentElement).toHaveTextContent('10:00');
        expect(screen.getByTestId('walk-bar-3')).toBeInTheDocument();
    });
});
