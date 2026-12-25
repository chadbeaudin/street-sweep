import { ServerBusyError } from './apiErrors';
import type { BoundingBox, OverpassResponse } from './types';

// Widest box fetched in one go; larger ones time out on the Overpass mirrors.
export const MAX_FETCH_SPAN_DEG = 0.5;

// Loading a dense 0.14 sq deg of map and building its street graph takes about
// 830MB, over half of prod's heap, so the area being worked on at once is
// bounded rather than the number of requests. Ordinary requests cover about
// 0.01 sq deg and never wait.
const MAX_ACTIVE_SQ_DEG = 0.2;
const MAX_WAITING = 20;

// Way nodes in the view beyond which routing loads only the streets it needs.
// The densest zoomed-out view of Colorado Springs has 460,000.
const DENSE_VIEW_WAY_NODES = 500_000;

export function countWayNodes(data: OverpassResponse): number {
    let count = 0;
    for (const el of data.elements) if (el.type === 'way') count += el.nodes?.length ?? 0;
    return count;
}

export const isDenseView = (data: OverpassResponse): boolean => countWayNodes(data) > DENSE_VIEW_WAY_NODES;

let active = 0;
const waiting: { area: number; start: () => void }[] = [];

function startWaiting(): void {
    for (let i = 0; i < waiting.length;) {
        if (active + waiting[i].area > MAX_ACTIVE_SQ_DEG) { i++; continue; }
        const [next] = waiting.splice(i, 1);
        active += next.area;
        next.start();
    }
}

// Boxes too wide to fetch cost nothing: fetchOSMData turns them away.
export function bboxSqDeg({ south, west, north, east }: BoundingBox): number {
    const lat = north - south, lon = east - west;
    return lat > MAX_FETCH_SPAN_DEG || lon > MAX_FETCH_SPAN_DEG ? 0 : lat * lon;
}

// Waits until `sqDeg` fits, then returns the function that gives it back.
export async function acquireMapBudget(sqDeg: number): Promise<() => void> {
    const area = Math.min(sqDeg, MAX_ACTIVE_SQ_DEG);
    if (active + area <= MAX_ACTIVE_SQ_DEG) {
        active += area;
    } else {
        if (waiting.length >= MAX_WAITING) throw new ServerBusyError();
        await new Promise<void>(start => waiting.push({ area, start }));
    }
    let released = false;
    return () => {
        if (released) return;
        released = true;
        active -= area;
        startWaiting();
    };
}

export async function withMapBudget<T>(bbox: BoundingBox, work: () => Promise<T>): Promise<T> {
    const release = await acquireMapBudget(bboxSqDeg(bbox));
    try {
        return await work();
    } finally {
        release();
    }
}
