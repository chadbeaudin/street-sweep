import { ServerBusyError } from './apiErrors';

const MB = 1024 * 1024;

export const DEFAULT_BODY_BYTES = MB;
// Up to 200,000 route points (lib/validation.ts) at about 45 bytes each.
export const ROUTE_BODY_BYTES = 10 * MB;
// Routing requests carry the rider's roads in view. 906 rides come to 5MB for
// the whole history, and 3MB for the densest view.
export const RIDES_BODY_BYTES = 16 * MB;

// Memory all large bodies together may hold while being read and parsed. Each
// body's first MB is free, so ordinary requests get through regardless.
const MAX_BUFFERED_BYTES = 64 * MB;
let buffered = 0;

export class BodyTooLargeError extends Error {
    constructor() { super('Request body too large'); }
}

// Reads the body, stopping as soon as it passes `maxBytes` whatever its
// Content-Length claims, and counts it as buffered until `consume` is done with it.
export async function withRequestBody<T>(request: Request, maxBytes: number, consume: (body: Buffer) => T | Promise<T>): Promise<T> {
    if (Number(request.headers.get('content-length')) > maxBytes) throw new BodyTooLargeError();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let counted = 0;
    const reader = request.body?.getReader();
    try {
        while (reader) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            const over = Math.max(0, total - DEFAULT_BODY_BYTES) - counted;
            if (total > maxBytes) throw new BodyTooLargeError();
            if (over > 0 && buffered + over > MAX_BUFFERED_BYTES) throw new ServerBusyError();
            buffered += over;
            counted += over;
            chunks.push(value);
        }
        return await consume(Buffer.concat(chunks));
    } catch (error) {
        if (error instanceof BodyTooLargeError || error instanceof ServerBusyError) await reader?.cancel().catch(() => {});
        throw error;
    } finally {
        buffered -= counted;
    }
}
