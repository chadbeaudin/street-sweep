import type { RunKind } from './running';

export type TimelineFilter = 'all' | 'outdoor' | 'virtual';
export type TimelineGranularity = 'year' | 'month' | 'week' | 'day';
export type TimelinePreset = '30d' | '90d' | '12m' | 'ytd' | 'all';
export type TimelineSort = 'date' | 'hours' | 'miles' | 'elevation' | 'power' | 'pace';

export interface TimelineActivity {
    id: string;
    name: string;
    date: string; // ISO
    miles: number;
    elevationFeet: number;
    hours: number;
    mountainBike: boolean;
    isVirtual: boolean;
    kind?: RunKind; // running mode only
    deviceWatts?: boolean;
    avgWatts?: number;
    weightedWatts?: number;
    kilojoules?: number;
    avgHr?: number;
    maxHr?: number;
}

export interface TimelineBucket {
    key: string;
    label: string;
    tooltipTitle: string;
    startDate: string; // YYYY-MM-DD (inclusive)
    endDate: string;   // YYYY-MM-DD (inclusive)
    hours: number;
    miles: number;
    elevationFeet: number;
    rides: number;
    outdoorHours: number;
    virtualHours: number;
    outdoorMiles: number;
    virtualMiles: number;
}

export interface TimelineSummary {
    rides: number;
    hours: number;
    miles: number;
    elevationFeet: number;
    activeDays: number;
    avgSpeedMph: number;
    avgWeightedWatts: number | null;
    totalKj: number;
    avgHr: number | null;
    outdoorHours: number;
    virtualHours: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function toDateOnly(d: Date): string {
    return d.toISOString().slice(0, 10);
}

// The viewer's calendar day at UTC midnight, which is how activity dates are compared. Plain
// `new Date()` is already tomorrow on a US evening.
export function localToday(now: Date = new Date()): Date {
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

export function parseDateOnly(ymd: string): Date {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
}

function addDaysUtc(d: Date, days: number): Date {
    return new Date(d.getTime() + days * MS_PER_DAY);
}

function lastDayOfMonthUtc(year: number, monthIdx0: number): Date {
    return new Date(Date.UTC(year, monthIdx0 + 1, 0));
}

export function formatShortRange(startYmd: string, endYmd: string): string {
    if (startYmd === endYmd) {
        const d = parseDateOnly(startYmd);
        return `${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
    }
    const s = parseDateOnly(startYmd);
    const e = parseDateOnly(endYmd);
    const sameYear = s.getUTCFullYear() === e.getUTCFullYear();
    const sameMonth = sameYear && s.getUTCMonth() === e.getUTCMonth();
    const isFullYear = sameYear && s.getUTCMonth() === 0 && s.getUTCDate() === 1 && e.getUTCMonth() === 11 && e.getUTCDate() === 31;
    if (isFullYear) return String(s.getUTCFullYear());
    const lastDay = lastDayOfMonthUtc(s.getUTCFullYear(), s.getUTCMonth()).getUTCDate();
    if (sameMonth && s.getUTCDate() === 1 && e.getUTCDate() === lastDay) {
        return `${SHORT_MONTHS[s.getUTCMonth()]} ${s.getUTCFullYear()}`;
    }
    if (sameMonth) {
        return `${SHORT_MONTHS[s.getUTCMonth()]} ${s.getUTCDate()}–${e.getUTCDate()}, ${s.getUTCFullYear()}`;
    }
    if (sameYear) {
        return `${SHORT_MONTHS[s.getUTCMonth()]} ${s.getUTCDate()} – ${SHORT_MONTHS[e.getUTCMonth()]} ${e.getUTCDate()}, ${s.getUTCFullYear()}`;
    }
    return `${SHORT_MONTHS[s.getUTCMonth()]} ${s.getUTCDate()}, ${s.getUTCFullYear()} – ${SHORT_MONTHS[e.getUTCMonth()]} ${e.getUTCDate()}, ${e.getUTCFullYear()}`;
}

export function presetRange(preset: Exclude<TimelinePreset, 'all'>, now: Date = localToday()): { startDate: string; endDate: string; label: string } {
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const endDate = toDateOnly(end);
    if (preset === '30d') {
        return { startDate: toDateOnly(addDaysUtc(end, -29)), endDate, label: 'Last 30 Days' };
    }
    if (preset === '90d') {
        return { startDate: toDateOnly(addDaysUtc(end, -89)), endDate, label: 'Last 90 Days' };
    }
    if (preset === 'ytd') {
        return { startDate: `${end.getUTCFullYear()}-01-01`, endDate, label: `${end.getUTCFullYear()} YTD` };
    }
    // 12m: rolling 12 months ending today
    const start12 = new Date(Date.UTC(end.getUTCFullYear() - 1, end.getUTCMonth(), end.getUTCDate()));
    return { startDate: toDateOnly(addDaysUtc(start12, 1)), endDate, label: 'Past 12 Months' };
}

export function yearRange(year: number): { startDate: string; endDate: string; label: string } {
    return { startDate: `${year}-01-01`, endDate: `${year}-12-31`, label: String(year) };
}

export function monthRange(ym: string): { startDate: string; endDate: string; label: string } | null {
    const match = /^(\d{4})-(\d{2})$/.exec(ym);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) return null;
    const startDate = `${match[1]}-${match[2]}-01`;
    const endDate = toDateOnly(lastDayOfMonthUtc(year, month - 1));
    return { startDate, endDate, label: formatShortRange(startDate, endDate) };
}

export function chooseGranularity(startDate: string, endDate: string): TimelineGranularity {
    const start = parseDateOnly(startDate);
    const end = parseDateOnly(endDate);
    const spanDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / MS_PER_DAY) + 1);
    if (spanDays <= 14) return 'day';
    if (spanDays <= 95) return 'week';
    if (spanDays <= 550) return 'month';
    return 'year';
}

export function filterTimelineActivities(
    activities: TimelineActivity[],
    startDate: string,
    endDate: string,
    filter: TimelineFilter,
): TimelineActivity[] {
    return activities.filter(a => {
        const ymd = a.date.slice(0, 10);
        if (ymd < startDate || ymd > endDate) return false;
        if (filter === 'outdoor' && a.isVirtual) return false;
        if (filter === 'virtual' && !a.isVirtual) return false;
        return true;
    });
}

export function sortTimelineActivities(activities: TimelineActivity[], sort: TimelineSort): TimelineActivity[] {
    const copy = [...activities];
    if (sort === 'hours') return copy.sort((a, b) => b.hours - a.hours || b.date.localeCompare(a.date));
    if (sort === 'miles') return copy.sort((a, b) => b.miles - a.miles || b.date.localeCompare(a.date));
    if (sort === 'elevation') return copy.sort((a, b) => b.elevationFeet - a.elevationFeet || b.date.localeCompare(a.date));
    if (sort === 'pace') {
        const mph = (x: TimelineActivity) => (x.hours > 0 ? x.miles / x.hours : 0);
        return copy.sort((a, b) => mph(b) - mph(a) || b.date.localeCompare(a.date));
    }
    if (sort === 'power') {
        const p = (x: TimelineActivity) => (x.deviceWatts ? (x.weightedWatts || x.avgWatts || 0) : 0);
        return copy.sort((a, b) => p(b) - p(a) || b.date.localeCompare(a.date));
    }
    return copy.sort((a, b) => b.date.localeCompare(a.date));
}

function emptyBucket(key: string, label: string, tooltipTitle: string, startDate: string, endDate: string): TimelineBucket {
    return {
        key,
        label,
        tooltipTitle,
        startDate,
        endDate,
        hours: 0,
        miles: 0,
        elevationFeet: 0,
        rides: 0,
        outdoorHours: 0,
        virtualHours: 0,
        outdoorMiles: 0,
        virtualMiles: 0,
    };
}

export function buildTimelineBuckets(
    activities: TimelineActivity[],
    startDate: string,
    endDate: string,
    granularity: TimelineGranularity = chooseGranularity(startDate, endDate),
): TimelineBucket[] {
    const start = parseDateOnly(startDate);
    const end = parseDateOnly(endDate);
    if (end.getTime() < start.getTime()) return [];

    const buckets: TimelineBucket[] = [];

    if (granularity === 'year') {
        for (let y = start.getUTCFullYear(); y <= end.getUTCFullYear(); y++) {
            const bStart = y === start.getUTCFullYear() ? startDate : `${y}-01-01`;
            const bEnd = y === end.getUTCFullYear() ? endDate : `${y}-12-31`;
            buckets.push(emptyBucket(String(y), `'${String(y).slice(2)}`, String(y), bStart, bEnd));
        }
    } else if (granularity === 'month') {
        let y = start.getUTCFullYear();
        let m = start.getUTCMonth();
        const endY = end.getUTCFullYear();
        const endM = end.getUTCMonth();
        while (y < endY || (y === endY && m <= endM)) {
            const mm = String(m + 1).padStart(2, '0');
            const first = `${y}-${mm}-01`;
            const last = toDateOnly(lastDayOfMonthUtc(y, m));
            const bStart = first < startDate ? startDate : first;
            const bEnd = last > endDate ? endDate : last;
            const key = `${y}-${mm}`;
            const label = SHORT_MONTHS[m];
            buckets.push(emptyBucket(key, label, `${SHORT_MONTHS[m]} ${y}`, bStart, bEnd));
            m++;
            if (m === 12) { m = 0; y++; }
        }
    } else if (granularity === 'week') {
        // Align weeks to Monday..Sunday clipped to [startDate, endDate].
        let cursor = new Date(start.getTime());
        let idx = 0;
        while (cursor.getTime() <= end.getTime()) {
            const dow = (cursor.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
            const weekEnd = addDaysUtc(cursor, 6 - dow);
            const clippedEnd = weekEnd.getTime() > end.getTime() ? end : weekEnd;
            const bStart = toDateOnly(cursor);
            const bEnd = toDateOnly(clippedEnd);
            const label = `${SHORT_MONTHS[cursor.getUTCMonth()]} ${cursor.getUTCDate()}`;
            const tooltip = formatShortRange(bStart, bEnd);
            buckets.push(emptyBucket(`${bStart}_${idx}`, label, tooltip, bStart, bEnd));
            cursor = addDaysUtc(clippedEnd, 1);
            idx++;
        }
    } else {
        let cursor = new Date(start.getTime());
        while (cursor.getTime() <= end.getTime()) {
            const ymd = toDateOnly(cursor);
            const label = `${SHORT_DAYS[cursor.getUTCDay()]} ${cursor.getUTCDate()}`;
            const tooltip = `${SHORT_DAYS[cursor.getUTCDay()]}, ${SHORT_MONTHS[cursor.getUTCMonth()]} ${cursor.getUTCDate()}, ${cursor.getUTCFullYear()}`;
            buckets.push(emptyBucket(ymd, label, tooltip, ymd, ymd));
            cursor = addDaysUtc(cursor, 1);
        }
    }

    for (const act of activities) {
        const ymd = act.date.slice(0, 10);
        if (ymd < startDate || ymd > endDate) continue;
        const bucket = buckets.find(b => ymd >= b.startDate && ymd <= b.endDate);
        if (!bucket) continue;
        bucket.rides += 1;
        bucket.hours += act.hours;
        bucket.miles += act.miles;
        bucket.elevationFeet += act.elevationFeet;
        if (act.isVirtual) {
            bucket.virtualHours += act.hours;
            bucket.virtualMiles += act.miles;
        } else {
            bucket.outdoorHours += act.hours;
            bucket.outdoorMiles += act.miles;
        }
    }

    return buckets;
}

export function summarizeTimeline(activities: TimelineActivity[]): TimelineSummary {
    let hours = 0;
    let miles = 0;
    // For the average speed: a trainer without a speed sensor records time but no miles, and a walk isn't running pace.
    let speedMiles = 0;
    let speedHours = 0;
    let elevationFeet = 0;
    let outdoorHours = 0;
    let virtualHours = 0;
    let totalKj = 0;
    let npWeighted = 0;
    let npWeight = 0;
    let hrWeighted = 0;
    let hrWeight = 0;
    const days = new Set<string>();

    for (const a of activities) {
        hours += a.hours;
        miles += a.miles;
        if (a.miles > 0 && a.kind !== 'walk') { speedMiles += a.miles; speedHours += a.hours; }
        elevationFeet += a.elevationFeet;
        if (a.isVirtual) virtualHours += a.hours;
        else outdoorHours += a.hours;
        if (a.date.length >= 10) days.add(a.date.slice(0, 10));

        const w = a.hours > 0 ? a.hours : 1;
        if (a.deviceWatts) {
            const watts = a.weightedWatts && a.weightedWatts > 0 ? a.weightedWatts : (a.avgWatts && a.avgWatts > 0 ? a.avgWatts : 0);
            if (watts > 0) {
                npWeighted += watts * w;
                npWeight += w;
            }
            if (a.kilojoules && a.kilojoules > 0) {
                totalKj += a.kilojoules;
            } else if (a.avgWatts && a.avgWatts > 0 && a.hours > 0) {
                totalKj += (a.avgWatts * a.hours * 3600) / 1000;
            }
        }
        if (a.avgHr && a.avgHr >= 40 && a.avgHr <= 230) {
            hrWeighted += a.avgHr * w;
            hrWeight += w;
        }
    }

    return {
        rides: activities.length,
        hours,
        miles,
        elevationFeet,
        activeDays: days.size,
        avgSpeedMph: speedHours > 0 ? speedMiles / speedHours : 0,
        avgWeightedWatts: npWeight > 0 ? npWeighted / npWeight : null,
        totalKj,
        avgHr: hrWeight > 0 ? hrWeighted / hrWeight : null,
        outdoorHours,
        virtualHours,
    };
}
