import crypto from 'crypto';

const mockJson = jest.fn((body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }));
jest.mock('next/server', () => ({
    NextResponse: { json: (body: unknown, init?: { status?: number }) => mockJson(body, init) },
}));
jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth', () => ({ authOptions: {} }));
jest.mock('@/lib/prisma', () => ({
    prisma: {
        userBiometrics: {
            findUnique: jest.fn(),
            upsert: jest.fn(),
            update: jest.fn(),
        },
    },
}));

const mockGarminInstance = {
    login: jest.fn(),
    exportToken: jest.fn(),
    loadToken: jest.fn(),
    getUserSettings: jest.fn(),
    getDailyWeightData: jest.fn(),
    getHeartRate: jest.fn(),
    client: { get: jest.fn() },
};

jest.mock('garmin-connect', () => ({
    GarminConnect: jest.fn(),
}));

import { getServerSession } from 'next-auth';
import { GarminConnect } from 'garmin-connect';
import { prisma } from '@/lib/prisma';
import { resetRateLimits } from '@/lib/rateLimit';
import { encryptGarminTokens } from '@/lib/garminBiometrics';
import { GET, PATCH, POST } from './route';

function req(method: string, body?: unknown): Request {
    return new Request('http://localhost/api/biometrics', { method, body: body === undefined ? undefined : JSON.stringify(body) });
}

describe('/api/biometrics', () => {
    const prevKey = process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY;

    beforeEach(() => {
        jest.clearAllMocks();
        resetRateLimits();
        (GarminConnect as jest.Mock).mockImplementation(() => mockGarminInstance);
        process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    });

    afterAll(() => {
        if (prevKey === undefined) delete process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY;
        else process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY = prevKey;
    });

    it('rejects unauthenticated requests with 401', async () => {
        (getServerSession as jest.Mock).mockResolvedValue(null);
        await GET(req('GET'));
        expect(mockJson).toHaveBeenLastCalledWith({ error: 'Not signed in' }, { status: 401 });
    });

    it('PATCH saves manual weight and returns serialized biometrics', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'u1' } });
        const now = new Date('2026-06-15T12:00:00Z');
        (prisma.userBiometrics.upsert as jest.Mock).mockResolvedValue({
            manualWeightKg: 76.5,
            manualWeightUpdatedAt: now,
            garminTokensEncrypted: null,
            garminEmail: null,
            garminConnectedAt: null,
            garminSyncedAt: null,
            garminWeightKg: null,
            garminWeightDate: null,
            garminVo2MaxCycling: null,
            garminVo2MaxRunning: null,
            garminRestingHr: null,
            garminLactateHr: null,
            garminFtpWatts: null,
        });

        await PATCH(req('PATCH', { weightKg: 76.54 }));
        expect(prisma.userBiometrics.upsert).toHaveBeenCalledWith(expect.objectContaining({
            where: { userId: 'u1' },
            update: expect.objectContaining({ manualWeightKg: 76.5 }),
        }));
        const [body, init] = mockJson.mock.calls[mockJson.mock.calls.length - 1];
        expect(init).toBeUndefined();
        expect(body).toMatchObject({ weightKg: 76.5, weightSource: 'manual', garminConnected: false, ftpSource: 'strava' });
    });

    it('PATCH updates preferred FTP source without modifying weight', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'u1' } });
        (prisma.userBiometrics.upsert as jest.Mock).mockResolvedValue({
            manualWeightKg: null,
            manualWeightUpdatedAt: null,
            garminTokensEncrypted: null,
            garminEmail: null,
            garminConnectedAt: null,
            garminSyncedAt: null,
            garminWeightKg: null,
            garminWeightDate: null,
            garminVo2MaxCycling: null,
            garminVo2MaxRunning: null,
            garminRestingHr: null,
            garminLactateHr: null,
            garminFtpWatts: 222,
            ftpSource: 'garmin',
        });

        await PATCH(req('PATCH', { ftpSource: 'garmin' }));
        expect(prisma.userBiometrics.upsert).toHaveBeenCalledWith(expect.objectContaining({
            where: { userId: 'u1' },
            update: { ftpSource: 'garmin' },
        }));
        const [body] = mockJson.mock.calls[mockJson.mock.calls.length - 1];
        expect(body).toMatchObject({ ftpSource: 'garmin', garminFtpWatts: 222 });
    });

    it('POST connect logs into Garmin, stores encrypted tokens (never password), and returns biometrics', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'u1' } });
        mockGarminInstance.login.mockResolvedValue(undefined);
        mockGarminInstance.exportToken.mockReturnValue({
            oauth1: { oauth_token: 'tok1', oauth_token_secret: 'sec1' },
            oauth2: { access_token: 'acc1', refresh_token: 'ref1' },
        });
        mockGarminInstance.getUserSettings.mockResolvedValue({
            userData: { weight: 75000, vo2MaxCycling: 59, lactateThresholdHeartRate: 170 },
        });
        mockGarminInstance.getDailyWeightData.mockResolvedValue({ dateWeightList: [] });
        mockGarminInstance.getHeartRate.mockResolvedValue({ lastSevenDaysAvgRestingHeartRate: 47 });
        mockGarminInstance.client.get.mockResolvedValue({ functionalThresholdPower: 290 });
        (prisma.userBiometrics.upsert as jest.Mock).mockImplementation(async ({ create }) => create);

        await POST(req('POST', { action: 'connect', email: 'rider@example.com', password: 'super-secret-password' }));

        const upsertArg = (prisma.userBiometrics.upsert as jest.Mock).mock.calls[0][0];
        expect(upsertArg.create.garminTokensEncrypted).toMatch(/^v1:/);
        expect(JSON.stringify(upsertArg)).not.toContain('super-secret-password');

        const [body] = mockJson.mock.calls[mockJson.mock.calls.length - 1];
        expect(body).toMatchObject({
            garminConnected: true,
            weightKg: 75,
            weightSource: 'garmin',
            vo2MaxCycling: 59,
            restingHr: 47,
            lactateHr: 170,
            garminFtpWatts: 290,
        });
        expect(JSON.stringify(body)).not.toContain('tok1');
    });

    it('POST disconnect clears Garmin tokens while preserving manual weight', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'u1' } });
        (prisma.userBiometrics.findUnique as jest.Mock).mockResolvedValue({ userId: 'u1', manualWeightKg: 77 });
        (prisma.userBiometrics.update as jest.Mock).mockResolvedValue({
            manualWeightKg: 77,
            manualWeightUpdatedAt: new Date('2026-06-10T00:00:00Z'),
            garminTokensEncrypted: null,
            garminEmail: null,
            garminConnectedAt: null,
            garminSyncedAt: null,
            garminWeightKg: null,
            garminWeightDate: null,
            garminVo2MaxCycling: null,
            garminVo2MaxRunning: null,
            garminRestingHr: null,
            garminLactateHr: null,
            garminFtpWatts: null,
        });

        await POST(req('POST', { action: 'disconnect' }));
        const [body] = mockJson.mock.calls[mockJson.mock.calls.length - 1];
        expect(body).toMatchObject({ garminConnected: false, weightKg: 77, weightSource: 'manual' });
    });

    it('POST sync constructs GarminConnect with a credentials object and loads saved tokens', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'u1' } });
        const oauth1 = { oauth_token: 'tok1', oauth_token_secret: 'sec1' };
        const oauth2 = { access_token: 'acc1', refresh_token: 'ref1' } as any;
        const encrypted = encryptGarminTokens({ oauth1, oauth2 });
        (prisma.userBiometrics.findUnique as jest.Mock).mockResolvedValue({
            userId: 'u1',
            garminEmail: 'rider@example.com',
            garminTokensEncrypted: encrypted,
        });
        mockGarminInstance.exportToken.mockReturnValue({ oauth1, oauth2 });
        mockGarminInstance.getUserSettings.mockResolvedValue({ userData: { weight: 74500, vo2MaxCycling: 60 } });
        mockGarminInstance.getDailyWeightData.mockResolvedValue({ dateWeightList: [] });
        mockGarminInstance.getHeartRate.mockResolvedValue({ lastSevenDaysAvgRestingHeartRate: 46 });
        mockGarminInstance.client.get.mockResolvedValue({ functionalThresholdPower: 295 });
        (prisma.userBiometrics.update as jest.Mock).mockImplementation(async ({ data }) => ({
            manualWeightKg: null,
            manualWeightUpdatedAt: null,
            garminEmail: 'rider@example.com',
            garminConnectedAt: new Date('2026-06-01T00:00:00Z'),
            garminVo2MaxRunning: null,
            garminLactateHr: null,
            ...data,
        }));

        await POST(req('POST', { action: 'sync' }));
        expect(GarminConnect).toHaveBeenCalledWith({ username: 'rider@example.com', password: '' });
        expect(mockGarminInstance.loadToken).toHaveBeenCalledWith(oauth1, oauth2);
        const [body] = mockJson.mock.calls[mockJson.mock.calls.length - 1];
        expect(body).toMatchObject({
            garminConnected: true,
            weightKg: 74.5,
            vo2MaxCycling: 60,
            restingHr: 46,
            garminFtpWatts: 295,
        });
    });
});
