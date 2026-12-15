'use client';

import { useEffect, useState } from 'react';
import { X, Scale, Activity, Lock, User, RefreshCw, Unlink, CheckCircle2, Info, Loader2, Zap } from 'lucide-react';
import { useUnits } from './UnitsContext';
import { kgToLbs, lbsToKg, MIN_WEIGHT_KG, MAX_WEIGHT_KG, type ClientBiometrics, type FtpSource } from '@/lib/garminBiometrics';

interface BiometricsDialogProps {
    isOpen: boolean;
    onClose: () => void;
    biometrics: ClientBiometrics | null;
    onUpdated: (next: ClientBiometrics) => void;
}

function formatWeight(kg: number, units: 'imperial' | 'metric'): string {
    return units === 'metric' ? `${kg.toFixed(1)} kg` : `${kgToLbs(kg).toFixed(1)} lbs`;
}

export function BiometricsDialog({ isOpen, onClose, biometrics, onUpdated }: BiometricsDialogProps) {
    const { units } = useUnits();
    const weightUnit = units === 'metric' ? 'kg' : 'lbs';

    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [manualInput, setManualInput] = useState('');
    const [garminBusy, setGarminBusy] = useState<'connect' | 'sync' | 'disconnect' | null>(null);
    const [weightBusy, setWeightBusy] = useState(false);
    const [ftpSourceBusy, setFtpSourceBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    useEffect(() => {
        if (!isOpen) return;
        setError(null);
        setNotice(null);
        setPassword('');
        const savedEmail = biometrics?.garminEmail || (typeof localStorage !== 'undefined' ? localStorage.getItem('garmin_email') : null) || '';
        setEmail(savedEmail);
        const existingKg = biometrics?.manualWeightKg ?? biometrics?.weightKg ?? null;
        if (existingKg !== null) {
            const val = units === 'metric' ? existingKg : kgToLbs(existingKg);
            setManualInput(val.toFixed(1));
        } else {
            setManualInput('');
        }
    }, [isOpen, biometrics, units]);

    if (!isOpen) return null;

    const handleConnectGarmin = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!email.trim() || !password || garminBusy) return;
        setError(null);
        setNotice(null);
        setGarminBusy('connect');
        try {
            if (typeof localStorage !== 'undefined') localStorage.setItem('garmin_email', email.trim());
            const res = await fetch('/api/biometrics', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'connect', email: email.trim(), password }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Garmin connection failed');
            onUpdated(data);
            setPassword('');
            setNotice('Garmin connected and biometrics synced.');
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Garmin connection failed');
        } finally {
            setGarminBusy(null);
        }
    };

    const handleSyncGarmin = async () => {
        if (garminBusy) return;
        setError(null);
        setNotice(null);
        setGarminBusy('sync');
        try {
            const res = await fetch('/api/biometrics', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'sync' }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Garmin sync failed');
            onUpdated(data);
            setNotice('Garmin biometrics updated.');
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Garmin sync failed');
        } finally {
            setGarminBusy(null);
        }
    };

    const handleDisconnectGarmin = async () => {
        if (garminBusy) return;
        setError(null);
        setNotice(null);
        setGarminBusy('disconnect');
        try {
            const res = await fetch('/api/biometrics', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'disconnect' }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Could not disconnect Garmin');
            onUpdated(data);
            setNotice('Garmin disconnected.');
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Could not disconnect Garmin');
        } finally {
            setGarminBusy(null);
        }
    };

    const handleSaveWeight = async (e: React.FormEvent) => {
        e.preventDefault();
        if (weightBusy) return;
        setError(null);
        setNotice(null);
        const trimmed = manualInput.trim();
        let weightKg: number | null = null;
        if (trimmed !== '') {
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed) || parsed <= 0) {
                setError(`Enter a valid weight in ${weightUnit}.`);
                return;
            }
            weightKg = units === 'metric' ? parsed : lbsToKg(parsed);
            if (weightKg < MIN_WEIGHT_KG || weightKg > MAX_WEIGHT_KG) {
                const minDisplay = units === 'metric' ? `${MIN_WEIGHT_KG} kg` : `${Math.round(kgToLbs(MIN_WEIGHT_KG))} lbs`;
                const maxDisplay = units === 'metric' ? `${MAX_WEIGHT_KG} kg` : `${Math.round(kgToLbs(MAX_WEIGHT_KG))} lbs`;
                setError(`Weight must be between ${minDisplay} and ${maxDisplay}.`);
                return;
            }
        }
        setWeightBusy(true);
        try {
            const res = await fetch('/api/biometrics', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weightKg }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Could not save weight');
            onUpdated(data);
            setNotice(weightKg === null ? 'Manual weight cleared.' : 'Weight saved.');
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Could not save weight');
        } finally {
            setWeightBusy(false);
        }
    };

    const handleFtpSourceChange = async (ftpSource: FtpSource) => {
        if (ftpSourceBusy || (biometrics?.ftpSource ?? 'strava') === ftpSource) return;
        setError(null);
        setNotice(null);
        setFtpSourceBusy(true);
        try {
            const res = await fetch('/api/biometrics', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ftpSource }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Could not update FTP source');
            onUpdated(data);
            setNotice(`FTP source set to ${ftpSource === 'garmin' ? 'Garmin' : 'Strava'}.`);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Could not update FTP source');
        } finally {
            setFtpSourceBusy(false);
        }
    };

    const handleClearWeight = async () => {
        if (weightBusy) return;
        setError(null);
        setNotice(null);
        setWeightBusy(true);
        try {
            const res = await fetch('/api/biometrics', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ weightKg: null }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Could not clear weight');
            onUpdated(data);
            setManualInput('');
            setNotice('Manual weight cleared.');
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Could not clear weight');
        } finally {
            setWeightBusy(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-[2100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onMouseDown={e => { if (e.target === e.currentTarget && !garminBusy && !weightBusy) onClose(); }}
        >
            <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[88vh] overflow-y-auto flex flex-col">
                <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between sticky top-0 bg-white z-10">
                    <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-indigo-100 flex items-center justify-center">
                            <Activity className="w-4 h-4 text-indigo-600" />
                        </div>
                        <div>
                            <h2 className="text-base font-bold text-gray-900">Biometrics &amp; Weight</h2>
                            <p className="text-xs text-gray-500">Power-to-weight (W/kg) &amp; fitness thresholds</p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Close biometrics dialog"
                        className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <div className="p-6 space-y-5">
                    {/* Why Garmin explainer */}
                    <div className="bg-indigo-50/70 border border-indigo-100 rounded-xl p-4 flex gap-3">
                        <Info className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                        <div className="text-xs text-indigo-950 space-y-1.5 leading-relaxed">
                            <p className="font-semibold">Why connect Garmin for biometrics?</p>
                            <p className="text-indigo-900/90">
                                Most riders rarely update their weight, VO2 max, or heart-rate thresholds in Strava.
                                Connecting Garmin pulls current weight, resting HR, VO2 max, lactate threshold HR, and
                                auto-detected FTP directly from your watch, head unit, or smart scale—or you can enter
                                your weight manually below instead.
                            </p>
                        </div>
                    </div>

                    {error && (
                        <div role="alert" className="rounded-lg bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs text-red-700">
                            {error}
                        </div>
                    )}
                    {notice && (
                        <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3.5 py-2.5 text-xs text-emerald-800 flex items-center gap-2">
                            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                            <span>{notice}</span>
                        </div>
                    )}

                    {/* Garmin Connect section */}
                    <div className="rounded-xl border border-gray-200 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                            <div>
                                <h3 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Garmin Connect (Automatic)</h3>
                                <p className="text-[11px] text-gray-500 mt-0.5">
                                    Password is used once to sign in and never stored. Only an encrypted session token is kept.
                                </p>
                            </div>
                            {biometrics?.garminConnected && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                                    <CheckCircle2 className="w-3 h-3" /> Connected
                                </span>
                            )}
                        </div>

                        {biometrics?.garminConnected ? (
                            <div className="space-y-3">
                                <div className="text-xs text-gray-600 flex flex-wrap items-center justify-between gap-2 bg-gray-50 rounded-lg px-3 py-2">
                                    <span className="truncate font-medium text-gray-800">{biometrics.garminEmail ?? 'Garmin account'}</span>
                                    {biometrics.garminSyncedAt && (
                                        <span className="text-[11px] text-gray-400">
                                            Synced {new Date(biometrics.garminSyncedAt).toLocaleDateString()}
                                        </span>
                                    )}
                                </div>
                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                                    {biometrics.garminWeightKg !== null && (
                                        <div className="bg-gray-50 rounded-lg px-2.5 py-2">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">Weight</div>
                                            <div className="font-bold text-gray-900 tabular-nums">{formatWeight(biometrics.garminWeightKg, units)}</div>
                                        </div>
                                    )}
                                    {biometrics.vo2MaxCycling !== null && (
                                        <div className="bg-gray-50 rounded-lg px-2.5 py-2">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">VO2 Max (Bike)</div>
                                            <div className="font-bold text-gray-900 tabular-nums">{biometrics.vo2MaxCycling}</div>
                                        </div>
                                    )}
                                    {biometrics.vo2MaxRunning !== null && (
                                        <div className="bg-gray-50 rounded-lg px-2.5 py-2">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">VO2 Max (Run)</div>
                                            <div className="font-bold text-gray-900 tabular-nums">{biometrics.vo2MaxRunning}</div>
                                        </div>
                                    )}
                                    {biometrics.restingHr !== null && (
                                        <div className="bg-gray-50 rounded-lg px-2.5 py-2">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">Resting HR</div>
                                            <div className="font-bold text-gray-900 tabular-nums">{biometrics.restingHr} bpm</div>
                                        </div>
                                    )}
                                    {biometrics.lactateHr !== null && (
                                        <div className="bg-gray-50 rounded-lg px-2.5 py-2">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">Lactate HR</div>
                                            <div className="font-bold text-gray-900 tabular-nums">{biometrics.lactateHr} bpm</div>
                                        </div>
                                    )}
                                    {biometrics.garminFtpWatts !== null && (
                                        <div className="bg-gray-50 rounded-lg px-2.5 py-2">
                                            <div className="text-[10px] text-gray-400 uppercase font-semibold">Garmin FTP</div>
                                            <div className="font-bold text-gray-900 tabular-nums">{biometrics.garminFtpWatts} W</div>
                                        </div>
                                    )}
                                </div>
                                <div className="flex items-center gap-2 pt-1">
                                    <button
                                        type="button"
                                        onClick={handleSyncGarmin}
                                        disabled={!!garminBusy}
                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                                    >
                                        <RefreshCw className={`w-3.5 h-3.5 ${garminBusy === 'sync' ? 'animate-spin' : ''}`} />
                                        {garminBusy === 'sync' ? 'Syncing…' : 'Sync Now'}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleDisconnectGarmin}
                                        disabled={!!garminBusy}
                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-gray-600 hover:text-red-600 hover:bg-red-50 border border-gray-200 disabled:opacity-50"
                                    >
                                        <Unlink className="w-3.5 h-3.5" />
                                        Disconnect
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <form onSubmit={handleConnectGarmin} className="space-y-3">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                    <div>
                                        <label htmlFor="garmin-bio-email" className="text-[11px] font-semibold text-gray-700 flex items-center gap-1 mb-1">
                                            <User className="w-3 h-3" /> Garmin Email
                                        </label>
                                        <input
                                            id="garmin-bio-email"
                                            type="email"
                                            value={email}
                                            onChange={e => setEmail(e.target.value)}
                                            placeholder="you@example.com"
                                            className="w-full px-3 py-1.5 text-sm bg-gray-50 border border-gray-200 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent outline-none text-gray-900"
                                        />
                                    </div>
                                    <div>
                                        <label htmlFor="garmin-bio-password" className="text-[11px] font-semibold text-gray-700 flex items-center gap-1 mb-1">
                                            <Lock className="w-3 h-3" /> Garmin Password
                                        </label>
                                        <input
                                            id="garmin-bio-password"
                                            type="password"
                                            value={password}
                                            onChange={e => setPassword(e.target.value)}
                                            placeholder="••••••••"
                                            className="w-full px-3 py-1.5 text-sm bg-gray-50 border border-gray-200 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent outline-none text-gray-900"
                                        />
                                    </div>
                                </div>
                                <button
                                    type="submit"
                                    disabled={!email.trim() || !password || !!garminBusy}
                                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                                >
                                    {garminBusy === 'connect' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                    {garminBusy === 'connect' ? 'Connecting…' : 'Connect Garmin'}
                                </button>
                            </form>
                        )}
                    </div>

                    {/* Manual Weight section */}
                    <form onSubmit={handleSaveWeight} className="rounded-xl border border-gray-200 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                            <div>
                                <h3 className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
                                    <Scale className="w-3.5 h-3.5 text-indigo-500" />
                                    Manual Weight
                                </h3>
                                <p className="text-[11px] text-gray-500 mt-0.5">
                                    Enter or update your weight directly if you don&apos;t use Garmin—used to calculate W/kg.
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            <div className="relative flex-1 max-w-[180px]">
                                <input
                                    aria-label={`Weight (${weightUnit})`}
                                    type="number"
                                    step="0.1"
                                    min="1"
                                    value={manualInput}
                                    onChange={e => setManualInput(e.target.value)}
                                    placeholder={units === 'metric' ? '75.0' : '165.0'}
                                    className="w-full pl-3 pr-10 py-1.5 text-sm bg-gray-50 border border-gray-200 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent outline-none text-gray-900 tabular-nums"
                                />
                                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-gray-400">
                                    {weightUnit}
                                </span>
                            </div>
                            <button
                                type="submit"
                                disabled={weightBusy}
                                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-gray-900 text-white hover:bg-gray-800 disabled:opacity-50"
                            >
                                {weightBusy ? 'Saving…' : 'Save Weight'}
                            </button>
                            {biometrics?.manualWeightKg !== null && biometrics?.manualWeightKg !== undefined && (
                                <button
                                    type="button"
                                    onClick={handleClearWeight}
                                    disabled={weightBusy}
                                    className="px-2.5 py-1.5 rounded-lg text-xs font-medium text-gray-500 hover:text-gray-800 hover:bg-gray-100 disabled:opacity-50"
                                >
                                    Clear
                                </button>
                            )}
                        </div>
                    </form>

                    {/* FTP Source preference */}
                    <div className="rounded-xl border border-gray-200 p-4 space-y-2.5">
                        <div>
                            <h3 className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
                                <Zap className="w-3.5 h-3.5 text-amber-500" />
                                FTP Source
                            </h3>
                            <p className="text-[11px] text-gray-500 mt-0.5">
                                Choose which FTP reading powers FTP W/kg. Falls back to the other source if unavailable.
                            </p>
                        </div>
                        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Preferred FTP source">
                            {([
                                { id: 'strava', label: 'Latest from Strava', desc: 'From Strava FTP tests' },
                                { id: 'garmin', label: 'Latest from Garmin', desc: 'From Garmin Connect' },
                            ] as const).map(opt => {
                                const active = (biometrics?.ftpSource ?? 'strava') === opt.id;
                                return (
                                    <button
                                        key={opt.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        disabled={ftpSourceBusy}
                                        onClick={() => handleFtpSourceChange(opt.id)}
                                        className={`text-left rounded-lg border px-3 py-2 transition-all disabled:opacity-50 ${
                                            active
                                                ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                                                : 'border-gray-200 bg-gray-50 hover:bg-white'
                                        }`}
                                    >
                                        <div className={`text-xs font-semibold ${active ? 'text-indigo-900' : 'text-gray-800'}`}>{opt.label}</div>
                                        <div className="text-[10px] text-gray-500 mt-0.5">{opt.desc}</div>
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    <p className="text-[11px] text-gray-400 text-center">
                        Apple Health and Google Health Connect sync are planned for a future update.
                    </p>
                </div>
            </div>
        </div>
    );
}
