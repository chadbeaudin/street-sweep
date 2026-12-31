'use client';

import { useState } from 'react';
import { Info } from 'lucide-react';

interface MetricInfoTipProps {
    label: string;
    text: string;
    align?: 'left' | 'right' | 'center';
    iconClassName?: string;
}

export const METRIC_HELP = {
    np: 'Normalized Power (NP): weights climbs and surges more heavily than coasting, estimating the steady wattage that would have felt equally hard.',
    ef: 'Aerobic Efficiency (EF = NP ÷ Avg HR, in W/bpm): watts produced per heartbeat. A rising trend over weeks or months shows improving aerobic fitness.',
    vi: 'Variability Index (VI = NP ÷ Avg Power): measures how steady vs. surgey a ride is (~1.03 for steady trainer/TT efforts, 1.15+ for hilly or MTB rides).',
    kj: 'Total Work in kilojoules (kJ): mechanical energy measured at the pedals. Because human cycling efficiency is ~24%, 1 kJ is roughly 1 kcal burned.',
    trainingLoad: 'Training Load: combines duration and intensity relative to your FTP (or heart-rate reserve when no power meter is present). One hour at FTP equals 100 load.',
    runTrainingLoad: 'Training Load: combines duration and intensity, from heart rate where a run has it and otherwise from pace compared with your threshold pace. One hour at threshold equals 100 load.',
    runEf: 'Running Efficiency: how far you travel per heartbeat on runs. A rising trend over weeks or months shows improving aerobic fitness. Hills, heat and trails lower it.',
    thresholdPace: 'Threshold Pace (estimated): the pace you could hold for about an hour, worked out from your best outdoor run of the last 90 days. If you only ran easy in that time, your true threshold is faster.',
    raceBests: 'Best times use the average pace of your fastest outdoor run of at least that distance, so a quick stretch inside a longer run isn\'t counted. Predictions come from your threshold pace, and longer races also need the training to match.',
    fitness: 'Fitness (42-day rolling load): exponentially weighted average of daily Training Load over ~6 weeks. Tracks your long-term aerobic conditioning.',
    fatigue: 'Fatigue (7-day rolling load): exponentially weighted average of daily Training Load over the past week. Reflects short-term strain.',
    form: 'Form (Fitness − Fatigue): positive means fresh and recovered (+5 to +15 is race-ready); −10 to −30 is the productive training zone; below −30 signals heavy fatigue.',
} as const;

export function MetricInfoTip({
    label,
    text,
    align = 'center',
    iconClassName = 'text-gray-400 hover:text-gray-600',
}: MetricInfoTipProps) {
    const [open, setOpen] = useState(false);
    const posCls = align === 'left'
        ? 'left-0'
        : align === 'right'
            ? 'right-0'
            : 'left-1/2 -translate-x-1/2';

    return (
        <span className="relative inline-flex items-center">
            <button
                type="button"
                aria-label={label}
                aria-expanded={open}
                onMouseEnter={() => setOpen(true)}
                onMouseLeave={() => setOpen(false)}
                onFocus={() => setOpen(true)}
                onBlur={() => setOpen(false)}
                onClick={e => { e.stopPropagation(); setOpen(v => !v); }}
                className={`transition-colors ${iconClassName}`}
            >
                <Info className="w-3 h-3" />
            </button>
            {open && (
                <span
                    role="tooltip"
                    className={`absolute top-full mt-1.5 z-30 ${posCls} w-56 rounded-lg bg-gray-900 text-white text-[11px] font-normal normal-case tracking-normal leading-relaxed px-3 py-2 shadow-xl text-left pointer-events-none`}
                >
                    {text}
                </span>
            )}
        </span>
    );
}
