/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { StatsInsightsPanel } from './StatsInsightsPanel';
import { UnitsProvider } from './UnitsContext';

jest.mock('recharts', () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
    return { ComposedChart: Pass, Bar: Pass, Area: Pass, ReferenceLine: Pass, LineChart: Pass, Line: Pass, XAxis: Pass, YAxis: Pass, CartesianGrid: Pass, Tooltip: Pass, ResponsiveContainer: Pass };
});
jest.mock('./LeaderboardPanel', () => ({ LeaderboardPanel: ({ activityMode }: { activityMode: string }) => <div>Leaderboard table: {activityMode}</div> }));

const renderPanel = (activityMode: 'cycling' | 'running') => render(
    <UnitsProvider>
        <StatsInsightsPanel stats={{ totalActivities: 3 }} ftpReadings={null} activityMode={activityMode} onSelectYear={() => {}} />
    </UnitsProvider>,
);

describe('Leaderboard tab in Stats (#337)', () => {
    it.each(['cycling', 'running'] as const)('shows the %s leaderboard when its tab is picked', mode => {
        renderPanel(mode);
        expect(screen.queryByText(/Leaderboard table/)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('tab', { name: 'Leaderboard' }));
        expect(screen.getByText(`Leaderboard table: ${mode}`)).toBeInTheDocument();
    });
});
