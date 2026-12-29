import type { GarminConnect } from 'garmin-connect';
import type { IOauth1Token, IOauth2Token } from 'garmin-connect/dist/garmin/types';
import { encryptToken, decryptToken } from './tokenCrypto';

export const LBS_PER_KG = 2.20462262185;
export const MIN_WEIGHT_KG = 25;
export const MAX_WEIGHT_KG = 300;

export interface GarminBiometricsSnapshot {
    weightKg: number | null;
    weightDate: Date | null;
    vo2MaxCycling: number | null;
    vo2MaxRunning: number | null;
    restingHr: number | null;
    lactateHr: number | null;
    ftpWatts: number | null;
}

export type FtpSource = 'strava' | 'garmin';

export interface StoredBiometrics {
    manualWeightKg: number | null;
    manualWeightUpdatedAt: Date | null;
    garminTokensEncrypted: string | null;
    garminEmail: string | null;
    garminConnectedAt: Date | null;
    garminSyncedAt: Date | null;
    garminWeightKg: number | null;
    garminWeightDate: Date | null;
    garminVo2MaxCycling: number | null;
    garminVo2MaxRunning: number | null;
    garminRestingHr: number | null;
    garminLactateHr: number | null;
    garminFtpWatts: number | null;
    ftpSource?: string | null;
}

export interface ClientBiometrics {
    weightKg: number | null;
    weightSource: 'garmin' | 'manual' | null;
    weightUpdatedAt: string | null;
    manualWeightKg: number | null;
    manualWeightUpdatedAt: string | null;
    garminConnected: boolean;
    garminEmail: string | null;
    garminSyncedAt: string | null;
    garminWeightKg: number | null;
    vo2MaxCycling: number | null;
    vo2MaxRunning: number | null;
    restingHr: number | null;
    lactateHr: number | null;
    garminFtpWatts: number | null;
    ftpSource: FtpSource;
}

export function kgToLbs(kg: number): number {
    return kg * LBS_PER_KG;
}

export function lbsToKg(lbs: number): number {
    return lbs / LBS_PER_KG;
}

export function computeWattsPerKg(watts: number | null | undefined, weightKg: number | null | undefined): number | null {
    if (!watts || watts <= 0 || !weightKg || weightKg <= 0) return null;
    return watts / weightKg;
}

export function normalizeFtpSource(raw: unknown): FtpSource {
    return raw === 'garmin' ? 'garmin' : 'strava';
}

export function resolveEffectiveFtp(
    preferred: FtpSource | null | undefined,
    garminFtpWatts: number | null | undefined,
    stravaFtpWatts: number | null | undefined,
): { watts: number | null; source: FtpSource | null } {
    const hasGarmin = typeof garminFtpWatts === 'number' && garminFtpWatts > 0;
    const hasStrava = typeof stravaFtpWatts === 'number' && stravaFtpWatts > 0;
    if (preferred === 'garmin') {
        if (hasGarmin) return { watts: garminFtpWatts, source: 'garmin' };
        if (hasStrava) return { watts: stravaFtpWatts, source: 'strava' };
        return { watts: null, source: null };
    }
    if (hasStrava) return { watts: stravaFtpWatts, source: 'strava' };
    if (hasGarmin) return { watts: garminFtpWatts, source: 'garmin' };
    return { watts: null, source: null };
}

// Garmin Connect reports weight in grams (e.g. 75200 for 75.2 kg).
export function normalizeGarminWeightKg(raw: unknown): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
    const kg = raw > 500 ? raw / 1000 : raw;
    if (kg < MIN_WEIGHT_KG || kg > MAX_WEIGHT_KG) return null;
    return Math.round(kg * 10) / 10;
}

function positiveNumber(raw: unknown, min: number, max: number): number | null {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    if (raw < min || raw > max) return null;
    return raw;
}

export function resolveEffectiveWeight(record: Pick<StoredBiometrics, 'manualWeightKg' | 'manualWeightUpdatedAt' | 'garminWeightKg' | 'garminWeightDate' | 'garminSyncedAt'> | null | undefined): {
    weightKg: number | null;
    source: 'garmin' | 'manual' | null;
    updatedAt: string | null;
} {
    if (!record) return { weightKg: null, source: null, updatedAt: null };
    const hasManual = typeof record.manualWeightKg === 'number' && record.manualWeightKg > 0;
    const hasGarmin = typeof record.garminWeightKg === 'number' && record.garminWeightKg > 0;

    if (!hasManual && !hasGarmin) return { weightKg: null, source: null, updatedAt: null };
    if (hasGarmin && !hasManual) {
        const dt = record.garminWeightDate ?? record.garminSyncedAt;
        return { weightKg: record.garminWeightKg, source: 'garmin', updatedAt: dt ? dt.toISOString() : null };
    }
    if (hasManual && !hasGarmin) {
        return {
            weightKg: record.manualWeightKg,
            source: 'manual',
            updatedAt: record.manualWeightUpdatedAt ? record.manualWeightUpdatedAt.toISOString() : null,
        };
    }

    const garminTs = (record.garminWeightDate ?? record.garminSyncedAt)?.getTime() ?? 0;
    const manualTs = record.manualWeightUpdatedAt?.getTime() ?? 0;
    if (manualTs > garminTs) {
        return {
            weightKg: record.manualWeightKg,
            source: 'manual',
            updatedAt: record.manualWeightUpdatedAt ? record.manualWeightUpdatedAt.toISOString() : null,
        };
    }
    const dt = record.garminWeightDate ?? record.garminSyncedAt;
    return { weightKg: record.garminWeightKg, source: 'garmin', updatedAt: dt ? dt.toISOString() : null };
}

export function serializeBiometrics(record: StoredBiometrics | null | undefined): ClientBiometrics {
    const eff = resolveEffectiveWeight(record);
    return {
        weightKg: eff.weightKg,
        weightSource: eff.source,
        weightUpdatedAt: eff.updatedAt,
        manualWeightKg: record?.manualWeightKg ?? null,
        manualWeightUpdatedAt: record?.manualWeightUpdatedAt ? record.manualWeightUpdatedAt.toISOString() : null,
        garminConnected: !!record?.garminTokensEncrypted,
        garminEmail: record?.garminEmail ?? null,
        garminSyncedAt: record?.garminSyncedAt ? record.garminSyncedAt.toISOString() : null,
        garminWeightKg: record?.garminWeightKg ?? null,
        vo2MaxCycling: record?.garminVo2MaxCycling ?? null,
        vo2MaxRunning: record?.garminVo2MaxRunning ?? null,
        restingHr: record?.garminRestingHr ?? null,
        lactateHr: record?.garminLactateHr ?? null,
        garminFtpWatts: record?.garminFtpWatts ?? null,
        ftpSource: normalizeFtpSource(record?.ftpSource),
    };
}

export function encryptGarminTokens(tokens: { oauth1: IOauth1Token; oauth2: IOauth2Token }): string {
    return encryptToken(JSON.stringify(tokens));
}

export function decryptGarminTokens(encrypted: string): { oauth1: IOauth1Token; oauth2: IOauth2Token } {
    const parsed = JSON.parse(decryptToken(encrypted)) as { oauth1?: IOauth1Token; oauth2?: IOauth2Token };
    if (!parsed.oauth1 || !parsed.oauth2) throw new Error('Invalid Garmin token payload');
    return { oauth1: parsed.oauth1, oauth2: parsed.oauth2 };
}

interface GarminBiometricsClient {
    getUserSettings: GarminConnect['getUserSettings'];
    getDailyWeightData: GarminConnect['getDailyWeightData'];
    getHeartRate: GarminConnect['getHeartRate'];
    client?: { get: (url: string) => Promise<unknown> };
}

export async function fetchGarminBiometrics(client: GarminBiometricsClient, now: Date = new Date()): Promise<GarminBiometricsSnapshot> {
    let weightKg: number | null = null;
    let weightDate: Date | null = null;
    let vo2MaxCycling: number | null = null;
    let vo2MaxRunning: number | null = null;
    let restingHr: number | null = null;
    let lactateHr: number | null = null;
    let ftpWatts: number | null = null;

    const [settingsRes, weightRes, hrRes, ftpRes] = await Promise.allSettled([
        client.getUserSettings(),
        client.getDailyWeightData(now),
        client.getHeartRate(now),
        client.client
            ? client.client.get('https://connectapi.garmin.com/biometric-service/biometric/latestFunctionalThresholdPower/CYCLING')
            : Promise.resolve(null),
    ]);

    // One missing metric is normal; all of them failing means the session is dead, not that there's no data.
    if (settingsRes.status === 'rejected' && weightRes.status === 'rejected' && hrRes.status === 'rejected') throw settingsRes.reason;

    if (settingsRes.status === 'fulfilled' && settingsRes.value?.userData) {
        const ud = settingsRes.value.userData;
        weightKg = normalizeGarminWeightKg(ud.weight);
        vo2MaxCycling = positiveNumber(ud.vo2MaxCycling, 15, 100);
        vo2MaxRunning = positiveNumber(ud.vo2MaxRunning, 15, 100);
        const lthr = positiveNumber(ud.lactateThresholdHeartRate, 90, 220);
        lactateHr = lthr !== null ? Math.round(lthr) : null;
    }

    if (weightRes.status === 'fulfilled' && weightRes.value) {
        const list = Array.isArray(weightRes.value.dateWeightList)
            ? (weightRes.value.dateWeightList as { weight?: unknown; calendarDate?: string }[])
            : [];
        const latest = list.find(entry => normalizeGarminWeightKg(entry?.weight) !== null);
        const dailyKg = latest
            ? normalizeGarminWeightKg(latest.weight)
            : normalizeGarminWeightKg(weightRes.value.totalAverage?.weight);
        if (dailyKg !== null) {
            weightKg = dailyKg;
            weightDate = latest?.calendarDate ? new Date(`${latest.calendarDate}T12:00:00Z`) : now;
        }
    }

    if (hrRes.status === 'fulfilled' && hrRes.value) {
        const rhr = positiveNumber(hrRes.value.lastSevenDaysAvgRestingHeartRate, 25, 120)
            ?? positiveNumber(hrRes.value.restingHeartRate, 25, 120);
        restingHr = rhr !== null ? Math.round(rhr) : null;
    }

    if (ftpRes.status === 'fulfilled' && ftpRes.value) {
        const raw = Array.isArray(ftpRes.value) ? ftpRes.value[0] : ftpRes.value;
        const ftp = positiveNumber((raw as { functionalThresholdPower?: unknown })?.functionalThresholdPower, 50, 600);
        ftpWatts = ftp !== null ? Math.round(ftp) : null;
    }

    return {
        weightKg,
        weightDate: weightKg !== null ? (weightDate ?? now) : null,
        vo2MaxCycling,
        vo2MaxRunning,
        restingHr,
        lactateHr,
        ftpWatts,
    };
}
