/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { StatsDialog } from './StatsDialog';
import { LeaderboardPanel } from './LeaderboardPanel';
import { StatsTimelinePanel } from './StatsTimelinePanel';
import { UnitsProvider } from './UnitsContext';

const mockSaved = new Map<string, { data: unknown; savedAt: number }>();
jest.mock('@/lib/stravaCache', () => ({
    ...jest.requireActual('@/lib/stravaCache'),
    getSavedResponse: async (key: string) => mockSaved.get(key) ?? null,
    saveResponse: async (key: string, data: unknown) => { mockSaved.set(key, { data, savedAt: SAVED_AT }); },
}));

jest.mock('recharts', () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
    return { LineChart: Pass, Line: Pass, XAxis: Pass, YAxis: Pass, CartesianGrid: Pass, Tooltip: Pass, ResponsiveContainer: Pass };
});

const SAVED_AT = new Date(2026, 11, 20, 15, 4).getTime();
const stats = {
    totalActivities: 3, totalUniqueMiles: 100, totalElevationFeet: 10000, totalDistanceMiles: 200, explorationPct: 50,
    longestRideMiles: 50, biggestClimbFeet: 3000, activeDays: 3,
    cities: [{ name: 'Bend', state: 'OR', activityCount: 3, riddenMiles: 10, totalMiles: 100, percent: 10 }],
    ridesPerYear: [{ year: 2016, rides: 1, miles: 50 }, { year: 2026, rides: 2, miles: 50 }],
};
const yearDetail = {
    year: 2016,
    months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, rides: i === 5 ? 1 : 0, mountainMiles: 0, roadGravelMiles: i === 5 ? 50 : 0, mountainHours: 0, roadGravelHours: i === 5 ? 5 : 0 })),
    rides: [{ id: 1, name: 'Epic Day', date: '2016-06-15T17:00:00Z', miles: 50, elevationFeet: 1000, hours: 5, mountainBike: false }],
};
const timelineRide = { id: 'a1', name: 'Summer Century', date: '2026-06-10T14:00:00Z', miles: 100, elevationFeet: 5200, hours: 5.5, mountainBike: false, isVirtual: false, deviceWatts: false };

const offline = () => { global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch')) as jest.Mock; };
const offlineNote = () => screen.queryByText(/^Offline\. Showing what was saved/);

const statsDialog = () => render(
    <UnitsProvider>
        <StatsDialog isOpen onClose={jest.fn()} riddenRoads={[[[44, -121], [44.1, -121]]]} activityElevations={[]} activityTypes={[]} stravaCredentials={{ sessionLinked: true }} activityMode="cycling" />
    </UnitsProvider>,
);

beforeEach(() => {
    mockSaved.clear();
    localStorage.clear();
});

describe('Stats offline (#352)', () => {
    it('saves the stats and the year it loads, and shows them with their age once offline', async () => {
        global.fetch = jest.fn((url: string) => Promise.resolve({
            ok: true,
            json: async () => (url === '/api/stats' ? stats : url === '/api/stats/year' ? yearDetail : { readings: [] }),
        })) as unknown as typeof fetch;
        const online = statsDialog();
        fireEvent.click(await screen.findByRole('button', { name: 'View 2016 details' }));
        await screen.findAllByText('Epic Day');
        expect(offlineNote()).toBeNull();
        online.unmount();

        offline();
        statsDialog();
        expect(await screen.findByText('Distance')).toBeInTheDocument();
        expect(offlineNote()).toHaveTextContent('Dec 20');
        fireEvent.click(screen.getByRole('button', { name: 'View 2016 details' }));
        expect((await screen.findAllByText('Epic Day')).length).toBeGreaterThan(0);
        expect(offlineNote()).toBeInTheDocument();
    });

    it("doesn't save stats that are still being worked out", async () => {
        global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: async () => ({ computing: true }) })) as unknown as typeof fetch;
        statsDialog();
        await screen.findByText('Computing your first stats…');
        expect(mockSaved.has(':stats:cycling')).toBe(false);
    });

    it('still shows the error when offline with nothing saved', async () => {
        offline();
        statsDialog();
        expect(await screen.findByText('Failed to fetch')).toBeInTheDocument();
        expect(offlineNote()).toBeNull();
    });

    it('shows the offline note once when the stats and a tab inside are both saved copies', async () => {
        mockSaved.set(':stats:cycling', { data: stats, savedAt: SAVED_AT });
        mockSaved.set(':leaderboard', { data: { ok: true, body: { rows: [] } }, savedAt: SAVED_AT });
        offline();
        statsDialog();
        await screen.findByText('Distance');
        fireEvent.click(screen.getByRole('tab', { name: 'Leaderboard' }));
        await screen.findByText(/No riders yet/);
        expect(screen.getAllByText(/^Offline\. Showing what was saved/)).toHaveLength(1);
    });

    it('shows the saved leaderboard offline', async () => {
        mockSaved.set(':leaderboard', { data: { ok: true, body: { rows: [{ name: 'Ada L.', isYou: true, eddingtonMiles: 50, eddingtonKm: 60, eddingtonMinutes: 90, eddingtonFeet100: 25, eddingtonMeters100: 8, routesExported: 1 }] } }, savedAt: SAVED_AT });
        offline();
        render(<UnitsProvider><LeaderboardPanel /></UnitsProvider>);
        expect(await screen.findByText(/Ada L./)).toBeInTheDocument();
        expect(offlineNote()).toBeInTheDocument();
        expect(screen.queryByText(/Couldn't load the leaderboard/)).toBeNull();
    });

    it("doesn't save a leaderboard error", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'nope' }) }) as jest.Mock;
        render(<UnitsProvider><LeaderboardPanel /></UnitsProvider>);
        await screen.findByText(/Couldn't load the leaderboard/);
        expect(mockSaved.has(':leaderboard')).toBe(false);
    });

    it('shows the saved timeline offline without asking again for the window', async () => {
        mockSaved.set(':stats_range:cycling', { data: { ok: true, data: { startDate: '2026-01-01', endDate: '2026-06-30', activities: [timelineRide] } }, savedAt: SAVED_AT });
        offline();
        render(<UnitsProvider><StatsTimelinePanel activityMode="cycling" initialYear={2026} availableYears={[2026]} /></UnitsProvider>);
        expect(await screen.findByText('Summer Century')).toBeInTheDocument();
        expect(offlineNote()).toBeInTheDocument();
        await new Promise(r => setTimeout(r, 50));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    });

    it('says when a window goes back further than what is saved, instead of showing part of it', async () => {
        mockSaved.set(':stats_range:cycling', { data: { ok: true, data: { startDate: '2026-06-01', endDate: '2026-12-29', activities: [timelineRide] } }, savedAt: SAVED_AT });
        offline();
        render(<UnitsProvider><StatsTimelinePanel activityMode="cycling" initialYear={2026} availableYears={[2026]} /></UnitsProvider>);
        expect(await screen.findByText('Offline, only rides since Jun 1, 2026 are saved.')).toBeInTheDocument();
        expect(screen.queryByText('Summer Century')).toBeNull();
    });

    it("doesn't replace the saved timeline with a window that ended long ago", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ startDate: '2016-01-01', endDate: '2016-12-31', activities: [] }) }) as jest.Mock;
        render(<UnitsProvider><StatsTimelinePanel activityMode="cycling" initialYear={2016} availableYears={[2016]} /></UnitsProvider>);
        await waitFor(() => expect(global.fetch).toHaveBeenCalled());
        await new Promise(r => setTimeout(r, 50));
        expect(mockSaved.has(':stats_range:cycling')).toBe(false);
    });
});
