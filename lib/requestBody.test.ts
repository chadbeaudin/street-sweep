import { BodyTooLargeError, withRequestBody } from './requestBody';
import { ServerBusyError } from './apiErrors';

const MB = 1024 * 1024;
const post = (body: BodyInit, headers?: HeadersInit) => new Request('http://localhost/x', { method: 'POST', body, headers, duplex: 'half' } as RequestInit);

function endless() {
    const state = { sent: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) { state.sent++; controller.enqueue(new Uint8Array(MB)); },
        cancel() { state.cancelled = true; },
    });
    return { state, stream };
}

describe('withRequestBody (#304)', () => {
    it('hands over the whole body, including multi-byte characters', async () => {
        expect(await withRequestBody(post('{"name":"Ruta café 🚴"}'), MB, b => b.toString('utf8'))).toBe('{"name":"Ruta café 🚴"}');
        expect(await withRequestBody(new Request('http://localhost/x', { method: 'POST' }), MB, b => b.length)).toBe(0);
    });

    it('accepts a body of exactly the limit and rejects one byte more', async () => {
        expect(await withRequestBody(post(new Uint8Array(2 * MB)), 2 * MB, b => b.length)).toBe(2 * MB);
        await expect(withRequestBody(post(new Uint8Array(2 * MB + 1)), 2 * MB, b => b.length)).rejects.toBeInstanceOf(BodyTooLargeError);
    });

    it('stops reading an endless body at the limit', async () => {
        const { state, stream } = endless();
        await expect(withRequestBody(post(stream), 3 * MB, () => 0)).rejects.toBeInstanceOf(BodyTooLargeError);
        expect(state.cancelled).toBe(true);
        expect(state.sent).toBeLessThan(8);
    });

    it('rejects on Content-Length without reading', async () => {
        const use = jest.fn();
        await expect(withRequestBody(post('{}', { 'Content-Length': String(5 * MB) }), MB, use)).rejects.toBeInstanceOf(BodyTooLargeError);
        expect(use).not.toHaveBeenCalled();
    });

    it('limits what all large bodies hold together, lets small ones through, and recovers', async () => {
        let finish!: () => void;
        const gate = new Promise<void>(resolve => { finish = resolve; });
        const large = () => post(new Uint8Array(16 * MB));
        const held = Array.from({ length: 4 }, () => new Promise<void>(started => {
            void withRequestBody(large(), 16 * MB, async () => { started(); await gate; });
        }));
        await Promise.all(held);

        await expect(withRequestBody(large(), 16 * MB, () => 0)).rejects.toBeInstanceOf(ServerBusyError);
        expect(await withRequestBody(post('{}'), MB, b => b.length)).toBe(2);

        finish();
        await new Promise(resolve => setImmediate(resolve));
        expect(await withRequestBody(large(), 16 * MB, b => b.length)).toBe(16 * MB);
    });
});
