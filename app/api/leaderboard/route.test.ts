const mockJson = jest.fn();

jest.mock('next/server', () => ({ NextResponse: { json: mockJson } }));
jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth', () => ({ authOptions: {} }));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/leaderboard', () => ({ getLeaderboard: jest.fn() }));

import { GET } from './route';
import { getServerSession } from 'next-auth';
import { getLeaderboard } from '@/lib/leaderboard';

const get = (query = '') => GET(new Request(`http://localhost/api/leaderboard${query}`)) as unknown as Promise<{ status: number; _data: unknown }>;

beforeEach(() => {
    jest.clearAllMocks();
    mockJson.mockImplementation((data: unknown, init?: { status?: number }) => ({ status: init?.status ?? 200, _data: data }));
});

describe('GET /api/leaderboard', () => {
    it('rejects requests without a session', async () => {
        (getServerSession as jest.Mock).mockResolvedValue(null);
        expect((await get()).status).toBe(401);
        expect(getLeaderboard).not.toHaveBeenCalled();
    });

    it('returns the leaderboard to any signed-in user', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } });
        (getLeaderboard as jest.Mock).mockResolvedValue([]);
        const res = await get();
        expect(getLeaderboard).toHaveBeenCalledWith('user-1', 'cycling');
        expect(res).toEqual({ status: 200, _data: { rows: [] } });
        await get('?activityMode=running');
        expect(getLeaderboard).toHaveBeenLastCalledWith('user-1', 'running');
    });

    it('hides internal details when loading fails', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'user-1' } });
        (getLeaderboard as jest.Mock).mockRejectedValue(new Error('db down'));
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const res = await get();
        expect(res.status).toBe(500);
        expect(JSON.stringify(res._data)).not.toContain('db down');
    });
});
