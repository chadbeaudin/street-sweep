const mockSaved = new Map<string, { data: unknown; savedAt: number }>();
jest.mock('./stravaCache', () => ({
    getSavedResponse: async (key: string) => mockSaved.get(key) ?? null,
    saveResponse: async (key: string, data: unknown) => { mockSaved.set(key, { data, savedAt: 123 }); },
}));

let mockUser: { athleteId: string } | null = { athleteId: '42' };
jest.mock('./useOfflineAwareSession', () => ({ rememberedUser: () => mockUser }));

import { loadWithOfflineCopy } from './offlineCopy';

const always = () => true;
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

beforeEach(() => mockSaved.clear());

describe('loadWithOfflineCopy (#352)', () => {
    it('returns and saves a fresh answer', async () => {
        expect(await loadWithOfflineCopy('k', async () => ({ n: 1 }), always)).toEqual({ data: { n: 1 } });
        expect(mockSaved.get('42:k')?.data).toEqual({ n: 1 });
    });

    it('returns the saved copy with when it was saved once the server is out of reach', async () => {
        await loadWithOfflineCopy('k', async () => ({ n: 1 }), always);
        expect(await loadWithOfflineCopy('k', offline, always)).toEqual({ data: { n: 1 }, savedAt: 123 });
    });

    it('keeps the saved copy when the new answer is not worth saving', async () => {
        await loadWithOfflineCopy('k', async () => ({ n: 1 }), always);
        expect(await loadWithOfflineCopy('k', async () => ({ n: 0 }), d => d.n > 0)).toEqual({ data: { n: 0 } });
        expect(mockSaved.get('42:k')?.data).toEqual({ n: 1 });
    });

    it('throws the original error when nothing was saved', async () => {
        await expect(loadWithOfflineCopy('k', offline, always)).rejects.toThrow('Failed to fetch');
    });

    it("never shows one rider another's copy", async () => {
        await loadWithOfflineCopy('k', async () => 'mine', always);
        mockUser = { athleteId: '43' };
        try {
            await expect(loadWithOfflineCopy('k', offline, always)).rejects.toThrow('Failed to fetch');
        } finally { mockUser = { athleteId: '42' }; }
    });

    it('keeps each key apart', async () => {
        await loadWithOfflineCopy('stats:cycling', async () => 'bike', always);
        await expect(loadWithOfflineCopy('stats:running', offline, always)).rejects.toThrow();
    });
});
