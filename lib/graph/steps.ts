// Longest a piece of routing work runs before letting other requests in (#216).
const SLICE_MS = 50;

export function runToEnd<T>(steps: Generator<void, T, void>): T {
    while (true) {
        const step = steps.next();
        if (step.done) return step.value;
    }
}

// Same result as runToEnd, but pauses at a step boundary every few milliseconds
// so the server keeps answering other requests, health checks included.
export async function runInSlices<T>(steps: Generator<void, T, void>): Promise<T> {
    let sliceStart = Date.now();
    while (true) {
        const step = steps.next();
        if (step.done) return step.value;
        if (Date.now() - sliceStart >= SLICE_MS) {
            await new Promise<void>(resolve => setImmediate(resolve));
            sliceStart = Date.now();
        }
    }
}
