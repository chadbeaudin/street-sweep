/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';

const mockUseSession = jest.fn();
jest.mock('next-auth/react', () => ({ useSession: () => mockUseSession() }));

import { LAST_USER_KEY, forgetUser, rememberedUser, useOfflineAwareSession } from './useOfflineAwareSession';

const rider = { id: 'u1', name: 'Ada Lovelace', athleteId: '111', stravaConnected: true, email: 'ada@example.com', image: 'https://x/y.png' };
const signedIn = { data: { user: rider, expires: '2099-01-01' }, status: 'authenticated' };
const signedOut = { data: null, status: 'unauthenticated' };

beforeEach(() => {
    localStorage.clear();
    mockUseSession.mockReset();
});

describe('useOfflineAwareSession (#352)', () => {
    it('remembers only what the map needs about the signed-in rider', () => {
        mockUseSession.mockReturnValue(signedIn);
        renderHook(() => useOfflineAwareSession());
        expect(JSON.parse(localStorage.getItem(LAST_USER_KEY)!)).toEqual({ id: 'u1', name: 'Ada Lovelace', athleteId: '111', stravaConnected: true });
    });

    it('keeps the last rider signed in while the server cannot be reached', async () => {
        mockUseSession.mockReturnValue(signedIn);
        const { result, rerender } = renderHook(() => useOfflineAwareSession());
        global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch')) as jest.Mock;
        mockUseSession.mockReturnValue(signedOut);
        rerender();
        await waitFor(() => expect(result.current.status).toBe('authenticated'));
        expect(result.current.offline).toBe(true);
        expect(result.current.data?.user).toMatchObject({ athleteId: '111', stravaConnected: true });
    });

    it('treats a real sign-out as one when the server answers, and forgets the rider', async () => {
        mockUseSession.mockReturnValue(signedIn);
        const { result, rerender } = renderHook(() => useOfflineAwareSession());
        global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as jest.Mock;
        mockUseSession.mockReturnValue(signedOut);
        rerender();
        await waitFor(() => expect(rememberedUser()).toBeNull());
        expect(result.current).toEqual({ data: null, status: 'unauthenticated', offline: false });
    });

    it('hands back the same session object while offline, so effects on it settle', async () => {
        mockUseSession.mockReturnValue(signedIn);
        const { result, rerender } = renderHook(() => useOfflineAwareSession());
        global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch')) as jest.Mock;
        mockUseSession.mockReturnValue(signedOut);
        rerender();
        const first = result.current.data;
        rerender();
        expect(result.current.data).toBe(first);
    });

    it('stays signed out offline when nobody signed in on this device', async () => {
        global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch')) as jest.Mock;
        mockUseSession.mockReturnValue(signedOut);
        const { result } = renderHook(() => useOfflineAwareSession());
        await act(async () => {});
        expect(result.current.status).toBe('unauthenticated');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('can be forgotten on sign-out', () => {
        mockUseSession.mockReturnValue(signedIn);
        renderHook(() => useOfflineAwareSession());
        forgetUser();
        expect(rememberedUser()).toBeNull();
    });
});
