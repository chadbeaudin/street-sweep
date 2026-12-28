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
jest.mock('./LeaderboardPanel', () => ({ LeaderboardPanel: () => <div>Leaderboard table</div> }));

const renderPanel = (activityMode: 'cycling' | 'running') => render(
    <UnitsProvider>
        <StatsInsightsPanel stats={{ totalActivities: 3 }} ftpReadings={null} activityMode={activityMode} onSelectYear={() => {}} />
    </UnitsProvider>,
);

describe('Leaderboard tab in Stats (#337)', () => {
    it('shows the leaderboard when its tab is picked', () => {
        renderPanel('cycling');
        expect(screen.queryByText('Leaderboard table')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('tab', { name: 'Leaderboard' }));
        expect(screen.getByText('Leaderboard table')).toBeInTheDocument();
    });

    it('has no leaderboard tab for running, since it compares cycling Eddington numbers', () => {
        renderPanel('running');
        expect(screen.queryByRole('tab', { name: 'Leaderboard' })).not.toBeInTheDocument();
    });
});
