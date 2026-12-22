/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { StatsTimelinePanel } from './StatsTimelinePanel';
import { UnitsProvider } from './UnitsContext';
import type { TimelineActivity } from '@/lib/statsTimeline';

const sampleActivities: TimelineActivity[] = [
    {
        id: 'a1',
        name: 'Summer Century',
        date: '2026-06-10T14:00:00Z',
        miles: 100,
        elevationFeet: 5200,
        hours: 5.5,
        mountainBike: false,
        isVirtual: false,
        deviceWatts: true,
        avgWatts: 185,
        weightedWatts: 205,
        kilojoules: 3660,
        avgHr: 145,
    },
    {
        id: 'a2',
        name: 'Trainer Recovery',
        date: '2026-06-12T18:00:00Z',
        miles: 18,
        elevationFeet: 300,
        hours: 1,
        mountainBike: false,
        isVirtual: true,
        deviceWatts: true,
        avgWatts: 150,
        weightedWatts: 155,
        kilojoules: 540,
        avgHr: 128,
    },
    {
        id: 'a3',
        name: 'Spring Spin',
        date: '2026-04-05T15:00:00Z',
        miles: 25,
        elevationFeet: 1200,
        hours: 1.5,
        mountainBike: false,
        isVirtual: false,
        deviceWatts: false,
        avgHr: 138,
    },
];

describe('StatsTimelinePanel', () => {
    beforeEach(() => {
        localStorage.clear();
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}'));
            return {
                ok: true,
                json: async () => ({
                    startDate: body.startDate,
                    endDate: body.endDate,
                    activities: sampleActivities,
                }),
            };
        }) as unknown as typeof fetch;
    });

    it('drills Year -> Month -> Week -> Day in memory without extra fetches and filters Outdoor/Virtual', async () => {
        render(
            <UnitsProvider>
                <StatsTimelinePanel activityMode="cycling" initialYear={2026} availableYears={[2025, 2026]} />
            </UnitsProvider>,
        );

        // Initial Year view shows monthly buckets and all 3 activities with NP/kJ & HR columns
        expect(await screen.findByText('Summer Century')).toBeInTheDocument();
        expect(screen.getByText('Trainer Recovery')).toBeInTheDocument();
        expect(screen.getByText('Spring Spin')).toBeInTheDocument();
        expect(screen.getByText('205W')).toBeInTheDocument();
        expect(screen.getByText('3,660 kJ')).toBeInTheDocument();
        expect(global.fetch).toHaveBeenCalledTimes(1);

        // Click June bar -> drills into weekly buckets for June 2026
        fireEvent.click(screen.getByRole('button', { name: /Jun 2026:/ }));
        expect(screen.getByText('Hours by week')).toBeInTheDocument();
        expect(screen.getByText('Summer Century')).toBeInTheDocument();
        expect(screen.queryByText('Spring Spin')).not.toBeInTheDocument();
        // Zero extra fetches when zooming in
        expect(global.fetch).toHaveBeenCalledTimes(1);

        // Click week Jun 8-14 -> drills into daily buckets
        fireEvent.click(screen.getByRole('button', { name: /Jun 8–14, 2026:/ }));
        expect(screen.getByText('Hours by day')).toBeInTheDocument();
        expect(screen.getByText('Summer Century')).toBeInTheDocument();
        expect(screen.getByText('Trainer Recovery')).toBeInTheDocument();

        // Filter to Virtual only
        fireEvent.click(screen.getByRole('button', { name: 'virtual' }));
        expect(screen.queryByText('Summer Century')).not.toBeInTheDocument();
        expect(screen.getByText('Trainer Recovery')).toBeInTheDocument();

        // Reset zoom back to full year via breadcrumb
        fireEvent.click(screen.getByRole('button', { name: 'all' }));
        fireEvent.click(screen.getByRole('button', { name: '2026' }));
        expect(screen.getByText('Spring Spin')).toBeInTheDocument();
    });
});
