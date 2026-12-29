import crypto from 'crypto';
import {
    kgToLbs,
    lbsToKg,
    computeWattsPerKg,
    resolveEffectiveFtp,
    normalizeGarminWeightKg,
    resolveEffectiveWeight,
    serializeBiometrics,
    encryptGarminTokens,
    decryptGarminTokens,
    fetchGarminBiometrics,
    type StoredBiometrics,
} from './garminBiometrics';

describe('garminBiometrics helpers', () => {
    it('converts lbs <-> kg and computes W/kg', () => {
        expect(lbsToKg(kgToLbs(75))).toBeCloseTo(75, 5);
        expect(computeWattsPerKg(300, 75)).toBeCloseTo(4.0, 5);
        expect(computeWattsPerKg(null, 75)).toBeNull();
        expect(computeWattsPerKg(300, 0)).toBeNull();
    });

    it('resolves effective FTP according to user preference with fallback', () => {
        expect(resolveEffectiveFtp('strava', 222, 213)).toEqual({ watts: 213, source: 'strava' });
        expect(resolveEffectiveFtp('garmin', 222, 213)).toEqual({ watts: 222, source: 'garmin' });
        expect(resolveEffectiveFtp('strava', 222, null)).toEqual({ watts: 222, source: 'garmin' });
        expect(resolveEffectiveFtp('garmin', null, 213)).toEqual({ watts: 213, source: 'strava' });
        expect(resolveEffectiveFtp('strava', null, null)).toEqual({ watts: null, source: null });
    });

    it('normalizes Garmin weight from grams or kg and rejects out-of-range values', () => {
        expect(normalizeGarminWeightKg(76450)).toBe(76.5);
        expect(normalizeGarminWeightKg(76.45)).toBe(76.5);
        expect(normalizeGarminWeightKg(0)).toBeNull();
        expect(normalizeGarminWeightKg(10)).toBeNull();
        expect(normalizeGarminWeightKg('75')).toBeNull();
    });

    it('picks the most recently updated weight between Garmin and manual', () => {
        const older = new Date('2026-05-01T12:00:00Z');
        const newer = new Date('2026-06-01T12:00:00Z');

        expect(resolveEffectiveWeight({
            manualWeightKg: 80,
            manualWeightUpdatedAt: newer,
            garminWeightKg: 78,
            garminWeightDate: older,
            garminSyncedAt: older,
        })).toEqual({ weightKg: 80, source: 'manual', updatedAt: newer.toISOString() });

        expect(resolveEffectiveWeight({
            manualWeightKg: 80,
            manualWeightUpdatedAt: older,
            garminWeightKg: 78,
            garminWeightDate: newer,
            garminSyncedAt: newer,
        })).toEqual({ weightKg: 78, source: 'garmin', updatedAt: newer.toISOString() });
    });

    it('serializes biometrics without exposing encrypted tokens', () => {
        const stored: StoredBiometrics = {
            manualWeightKg: null,
            manualWeightUpdatedAt: null,
            garminTokensEncrypted: 'v1:secret:tag:cipher',
            garminEmail: 'rider@example.com',
            garminConnectedAt: new Date('2026-06-01T00:00:00Z'),
            garminSyncedAt: new Date('2026-06-02T00:00:00Z'),
            garminWeightKg: 74.2,
            garminWeightDate: new Date('2026-06-02T00:00:00Z'),
            garminVo2MaxCycling: 58,
            garminVo2MaxRunning: 54,
            garminRestingHr: 48,
            garminLactateHr: 172,
            garminFtpWatts: 285,
        };
        const out = serializeBiometrics(stored);
        expect(out.garminConnected).toBe(true);
        expect(out.weightKg).toBe(74.2);
        expect(out.weightSource).toBe('garmin');
        expect(out.vo2MaxCycling).toBe(58);
        expect(out.restingHr).toBe(48);
        expect(out.garminFtpWatts).toBe(285);
        expect(JSON.stringify(out)).not.toContain('v1:secret:tag:cipher');
    });

    it('encrypts and decrypts Garmin OAuth token bundles', () => {
        const prev = process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY;
        process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
        try {
            const tokens = {
                oauth1: { oauth_token: 't1', oauth_token_secret: 's1' },
                oauth2: {
                    scope: 'read',
                    jti: 'j',
                    token_type: 'Bearer',
                    access_token: 'at',
                    refresh_token: 'rt',
                    expires_in: 3600,
                    expires_at: 9999999999,
                    refresh_token_expires_in: 86400,
                    refresh_token_expires_at: 9999999999,
                    last_update_date: '2026-06-01',
                    expires_date: '2026-06-02',
                },
            };
            const enc = encryptGarminTokens(tokens);
            expect(enc).not.toContain('"access_token"');
            expect(decryptGarminTokens(enc)).toEqual(tokens);
        } finally {
            if (prev === undefined) delete process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY;
            else process.env.ACCOUNT_TOKEN_ENCRYPTION_KEY = prev;
        }
    });

    it('fetches and normalizes Garmin biometrics resiliently when optional calls fail', async () => {
        const mockClient = {
            getUserSettings: jest.fn().mockResolvedValue({
                userData: {
                    weight: 76000,
                    vo2MaxCycling: 57,
                    vo2MaxRunning: 53,
                    lactateThresholdHeartRate: 171,
                },
            }),
            getDailyWeightData: jest.fn().mockResolvedValue({
                dateWeightList: [{ weight: 75400, calendarDate: '2026-06-14' }],
                totalAverage: { weight: 75400 },
            }),
            getHeartRate: jest.fn().mockResolvedValue({
                lastSevenDaysAvgRestingHeartRate: 49,
                restingHeartRate: 51,
            }),
            client: {
                get: jest.fn().mockRejectedValue(new Error('404')),
            },
        };

        const snap = await fetchGarminBiometrics(mockClient as any, new Date('2026-06-15T12:00:00Z'));
        expect(snap.weightKg).toBe(75.4);
        expect(snap.vo2MaxCycling).toBe(57);
        expect(snap.vo2MaxRunning).toBe(53);
        expect(snap.restingHr).toBe(49);
        expect(snap.lactateHr).toBe(171);
        expect(snap.ftpWatts).toBeNull();
    });
});

describe('a dead Garmin session', () => {
    const reject = () => Promise.reject(new Error('HTTP 401'));
    it('fails instead of reporting an empty, successful sync', async () => {
        await expect(fetchGarminBiometrics({ getUserSettings: reject, getDailyWeightData: reject, getHeartRate: reject })).rejects.toThrow('401');
    });
    it('still returns what it can when only some of it fails', async () => {
        const result = await fetchGarminBiometrics({ getUserSettings: reject, getDailyWeightData: reject, getHeartRate: async () => ({ restingHeartRate: 52 }) } as never);
        expect(result.restingHr).toBe(52);
    });
});
