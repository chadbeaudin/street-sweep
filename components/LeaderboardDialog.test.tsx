/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { LeaderboardDialog, rankRows } from './LeaderboardDialog';
import type { LeaderboardRow } from '@/lib/leaderboard';

const rider = (name: string, values: Partial<LeaderboardRow> = {}): LeaderboardRow =>
    ({ name, isYou: false, eddingtonMiles: 0, eddingtonKm: 0, routesExported: 0, milesPlanned: 0, ...values });

const ada = rider('Ada L.', { eddingtonMiles: 50, eddingtonKm: 60, routesExported: 1, milesPlanned: 10 });
const grace = rider('Grace H.', { eddingtonMiles: 40, eddingtonKm: 70, routesExported: 9, milesPlanned: 1234.4 });

const ok = (data: unknown) => ({ ok: true, json: async () => data });
const riderNames = () => screen.getAllByRole('row').slice(1).map(r => within(r).getAllByRole('cell')[1].textContent);

describe('rankRows', () => {
    it('shares a rank between ties and leaves riders without a value unranked and last', () => {
        const rows = [rider('No stats', { eddingtonMiles: null }), rider('C', { eddingtonMiles: 10 }), rider('B', { eddingtonMiles: 30 }), rider('A', { eddingtonMiles: 30 })];
        expect(rankRows(rows, 'eddington', 'imperial').map(r => [r.row.name, r.rank])).toEqual([['A', 1], ['B', 1], ['C', 3], ['No stats', null]]);
    });

    it('ranks Eddington in the units shown', () => {
        expect(rankRows([ada, grace], 'eddington', 'imperial')[0].row).toBe(ada);
        expect(rankRows([ada, grace], 'eddington', 'metric')[0].row).toBe(grace);
    });
});

describe('LeaderboardDialog (#334)', () => {
    it('ranks by Eddington first and by any other metric when its heading is clicked', async () => {
        global.fetch = jest.fn().mockResolvedValue(ok({ rows: [grace, ada] })) as jest.Mock;
        render(<LeaderboardDialog isOpen onClose={() => {}} />);
        await screen.findByText('Ada L.');
        expect(riderNames()).toEqual(['Ada L.', 'Grace H.']);
        fireEvent.click(screen.getByText('Miles planned'));
        expect(riderNames()).toEqual(['Grace H.', 'Ada L.']);
        expect(screen.getByText('1,234')).toBeTruthy();
    });

    it('keeps a rider off until they turn the switch on, then shows them', async () => {
        let joined = false;
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
            if (init?.method === 'PATCH') joined = JSON.parse(init.body as string).showOnLeaderboard;
            return ok({ rows: joined ? [{ ...ada, isYou: true }] : [] });
        }) as unknown as jest.Mock;
        render(<LeaderboardDialog isOpen onClose={() => {}} />);
        const toggle = await screen.findByRole('switch');
        expect(toggle.getAttribute('aria-checked')).toBe('false');
        fireEvent.click(toggle);
        expect(await screen.findByText('Ada L. (you)')).toBeTruthy();
        expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    });

    it('says so when the setting could not be saved', async () => {
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => init?.method === 'PATCH' ? { ok: false } : ok({ rows: [] })) as unknown as jest.Mock;
        render(<LeaderboardDialog isOpen onClose={() => {}} />);
        fireEvent.click(await screen.findByRole('switch'));
        await waitFor(() => expect(screen.getByText(/Couldn't save that setting/)).toBeTruthy());
        expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    });
});
