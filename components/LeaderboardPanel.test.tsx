/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { LeaderboardPanel, rankRows } from './LeaderboardPanel';
import type { LeaderboardRow } from '@/lib/leaderboard';

const rider = (name: string, values: Partial<LeaderboardRow> = {}): LeaderboardRow =>
    ({ name, isYou: false, eddingtonMiles: 0, eddingtonKm: 0, eddingtonMinutes: 0, eddingtonFeet100: 0, eddingtonMeters100: 0, routesExported: 0, ...values });

const ada = rider('Ada L.', { eddingtonMiles: 50, eddingtonKm: 60, eddingtonMinutes: 90, eddingtonFeet100: 25, eddingtonMeters100: 8, routesExported: 1 });
const grace = rider('Grace H.', { eddingtonMiles: 40, eddingtonKm: 70, eddingtonMinutes: 1234, eddingtonFeet100: 20, eddingtonMeters100: 9, routesExported: 9 });

const ok = (data: unknown) => ({ ok: true, json: async () => data });
const bodyRows = () => within(screen.getAllByRole('rowgroup')[1]).getAllByRole('row');
const riderNames = () => bodyRows().map(r => within(r).getAllByRole('cell')[1].textContent);

describe('rankRows', () => {
    it('shares a rank between ties and leaves riders without a value unranked and last', () => {
        const rows = [rider('No stats', { eddingtonMiles: null }), rider('C', { eddingtonMiles: 10 }), rider('B', { eddingtonMiles: 30 }), rider('A', { eddingtonMiles: 30 })];
        expect(rankRows(rows, 'eddington', 'imperial').map(r => [r.row.name, r.rank])).toEqual([['A', 1], ['B', 1], ['C', 3], ['No stats', null]]);
    });

    it('ranks Eddington in the units shown', () => {
        expect(rankRows([ada, grace], 'eddington', 'imperial')[0].row).toBe(ada);
        expect(rankRows([ada, grace], 'eddington', 'metric')[0].row).toBe(grace);
        expect(rankRows([ada, grace], 'eddingtonElevation', 'imperial')[0].row).toBe(ada);
        expect(rankRows([ada, grace], 'eddingtonElevation', 'metric')[0].row).toBe(grace);
    });
});

describe('LeaderboardPanel (#334)', () => {
    it('ranks by Eddington first and by any other metric when its heading is clicked', async () => {
        global.fetch = jest.fn().mockResolvedValue(ok({ rows: [grace, ada] })) as jest.Mock;
        render(<LeaderboardPanel />);
        await screen.findByText('Ada L.');
        expect(riderNames()).toEqual(['Ada L.', 'Grace H.']);
        fireEvent.click(screen.getByText('min'));
        expect(riderNames()).toEqual(['Grace H.', 'Ada L.']);
        expect(screen.getByText('1,234')).toBeTruthy();
        fireEvent.click(screen.getByText('Routes exported'));
        expect(riderNames()).toEqual(['Grace H.', 'Ada L.']);
    });

    it('shows separate distance, minutes and elevation Eddington columns and no miles planned (#337)', async () => {
        global.fetch = jest.fn().mockResolvedValue(ok({ rows: [ada] })) as jest.Mock;
        render(<LeaderboardPanel />);
        await screen.findByText('Ada L.');
        const headings = screen.getAllByRole('columnheader').map(h => h.textContent);
        expect(headings).toEqual(['#', 'Rider', 'Eddington', 'Routes exported', 'mi', 'min', '×100\u00a0ft']);
        expect(screen.getByRole('columnheader', { name: 'Eddington' }).getAttribute('colspan')).toBe('3');
        expect(within(bodyRows()[0]).getAllByRole('cell').map(c => c.textContent)).toEqual(['1', 'Ada L.', '50', '90', '25', '1']);
        expect(screen.queryByText(/planned/i)).toBeNull();
    });

    it('shows running numbers, without routes exported, in running mode (#389)', async () => {
        global.fetch = jest.fn().mockResolvedValue(ok({ rows: [ada] })) as jest.Mock;
        render(<LeaderboardPanel activityMode="running" />);
        await screen.findByText('Ada L.');
        expect(global.fetch).toHaveBeenCalledWith('/api/leaderboard?activityMode=running');
        expect(screen.getAllByRole('columnheader').map(h => h.textContent)).toEqual(['#', 'Runner', 'Eddington', 'mi', 'min', '×100\u00a0ft']);
        expect(within(bodyRows()[0]).getAllByRole('cell').map(c => c.textContent)).toEqual(['1', 'Ada L.', '50', '90', '25']);
        expect(screen.getByText(/for both cycling and running/)).toBeTruthy();
    });

    it('keeps a rider off until they turn the switch on, then shows them', async () => {
        let joined = false;
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
            if (init?.method === 'PATCH') joined = JSON.parse(init.body as string).showOnLeaderboard;
            return ok({ rows: joined ? [{ ...ada, isYou: true }] : [] });
        }) as unknown as jest.Mock;
        render(<LeaderboardPanel />);
        const toggle = await screen.findByRole('switch');
        expect(toggle.getAttribute('aria-checked')).toBe('false');
        fireEvent.click(toggle);
        expect(await screen.findByText('Ada L. (you)')).toBeTruthy();
        expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    });

    it('says so when the setting could not be saved', async () => {
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => init?.method === 'PATCH' ? { ok: false } : ok({ rows: [] })) as unknown as jest.Mock;
        render(<LeaderboardPanel />);
        fireEvent.click(await screen.findByRole('switch'));
        await waitFor(() => expect(screen.getByText(/Couldn't save that setting/)).toBeTruthy());
        expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    });
});
