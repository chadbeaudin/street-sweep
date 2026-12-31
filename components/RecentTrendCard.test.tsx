/**
 * @jest-environment jsdom
 */

import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import { RecentTrendCard } from './RecentTrendCard';
import { UnitsProvider } from './UnitsContext';
import type { RecentTrends, RollingWindowStat } from '@/lib/statsInsights';

jest.mock('recharts', () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
    const Line = ({ dataKey, stroke, dot }: { dataKey: string; stroke: string; dot: { fill: string } }) => <i data-testid={`line-${dataKey}`} data-stroke={stroke} data-dot={dot.fill} />;
    const Bar = ({ dataKey, fill }: { dataKey: string; fill: string }) => <i data-testid={`bar-${dataKey}`} data-fill={fill} />;
    const CartesianGrid = ({ stroke }: { stroke: string }) => <i data-testid="grid" data-stroke={stroke} />;
    return { ComposedChart: Pass, Bar, Line, XAxis: Pass, YAxis: Pass, CartesianGrid, Tooltip: Pass, ResponsiveContainer: Pass };
});

const window14: RollingWindowStat = {
    days: 14, hours: 10, prevHours: 8, miles: 150, prevMiles: 120, elevationFeet: 5000, prevElevationFeet: 4000,
    rides: 5, prevRides: 4, activeDays: 5, prevActiveDays: 4, avgWeightedWatts: null, prevAvgWeightedWatts: null,
    avgEfficiency: null, prevAvgEfficiency: null, status: 'ramping',
};
const trends: RecentTrends = {
    windows: { d7: { ...window14, days: 7 }, d14: window14, d28: { ...window14, days: 28 } },
    weekly12: Array.from({ length: 12 }, (_, i) => ({
        weekStart: `2026-0${1 + Math.floor(i / 4)}-0${1 + (i % 4)}`, hours: 5, miles: 80, elevationFeet: 2000, rides: 3,
        rolling4wkHours: 5, rolling4wkMiles: 80, avgWeightedWatts: null, avgEfficiency: null,
    })),
};

beforeEach(() => { document.documentElement.className = ''; });

describe('RecentTrendCard chart colors (#385)', () => {
    it('lightens the trend line and darkens its bars and grid in dark mode', async () => {
        render(<UnitsProvider><RecentTrendCard trends={trends} activityMode="cycling" /></UnitsProvider>);
        expect(screen.getByTestId('line-rollingHours')).toHaveAttribute('data-stroke', '#4f46e5');
        expect(screen.getByTestId('bar-hours')).toHaveAttribute('data-fill', '#a5b4fc');

        await act(async () => { document.documentElement.classList.add('dark'); });
        expect(screen.getByTestId('line-rollingHours')).toHaveAttribute('data-stroke', '#818cf8');
        expect(screen.getByTestId('line-rollingHours')).toHaveAttribute('data-dot', '#818cf8');
        expect(screen.getByTestId('bar-hours')).toHaveAttribute('data-fill', '#4338ca');
        expect(screen.getByTestId('grid')).toHaveAttribute('data-stroke', '#374151');
    });
});
