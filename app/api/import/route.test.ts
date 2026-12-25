// Security-review finding: no file-size limit existed on this upload/parse
// endpoint before this test's subject change (app/api/import/route.ts).

import { POST } from './route';
import * as metrics from '@/lib/metrics';

function makeFileRequest(file: File): Request {
    const formData = new FormData();
    formData.append('file', file);
    return new Request('http://localhost:3888/api/import', { method: 'POST', body: formData });
}

describe('POST /api/import', () => {
    it('rejects a file larger than the configured max with 413', async () => {
        const oversized = new File([new Uint8Array(21 * 1024 * 1024)], 'huge.gpx', { type: 'application/gpx+xml' });
        const res = await POST(makeFileRequest(oversized));
        expect(res.status).toBe(413);
        const body = await res.json();
        expect(body.error).toMatch(/too large/i);
    });

    it('accepts a file at exactly the size limit and proceeds to type/content checks', async () => {
        // Exactly at the limit -- shouldn't be rejected for size; it's still an
        // unsupported extension, so it should reach the 400 (not 413) branch.
        const atLimit = new File([new Uint8Array(20 * 1024 * 1024)], 'atlimit.xyz');
        const res = await POST(makeFileRequest(atLimit));
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toMatch(/unsupported file type/i);
    });

    it('stops reading an oversized upload that sends no Content-Length (#304)', async () => {
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) { sent++; controller.enqueue(new Uint8Array(1024 * 1024)); },
        });
        const res = await POST(new Request('http://localhost:3888/api/import', {
            method: 'POST', body, duplex: 'half', headers: { 'Content-Type': 'multipart/form-data; boundary=x' },
        } as RequestInit));
        expect(res.status).toBe(413);
        expect(sent).toBeLessThan(30);
    });

    it('returns 400 when no file is provided', async () => {
        const res = await POST(new Request('http://localhost:3888/api/import', { method: 'POST', body: new FormData() }));
        expect(res.status).toBe(400);
    });

    it('returns 400 for an unsupported file extension', async () => {
        const file = new File(['not a route'], 'notes.txt', { type: 'text/plain' });
        const res = await POST(makeFileRequest(file));
        expect(res.status).toBe(400);
    });

    it('rejects oversized Content-Length before buffering formData (#252)', async () => {
        const req = new Request('http://localhost:3888/api/import', {
            method: 'POST',
            headers: { 'content-length': String(50 * 1024 * 1024) },
        });
        const res = await POST(req);
        expect(res.status).toBe(413);
    });

    it('parses valid TCX and handles adversarial unclosed Trackpoint tags in linear time (#252)', async () => {
        const tcx = '<TrainingCenterDatabase><Track><Trackpoint><Position><LatitudeDegrees>47.65</LatitudeDegrees><LongitudeDegrees>-117.42</LongitudeDegrees></Position><AltitudeMeters>600</AltitudeMeters></Trackpoint><Trackpoint><Position><LatitudeDegrees>47.66</LatitudeDegrees><LongitudeDegrees>-117.43</LongitudeDegrees></Position></Trackpoint></Track></TrainingCenterDatabase>';
        const okRes = await POST(makeFileRequest(new File([tcx], 'ride.tcx')));
        expect(okRes.status).toBe(200);

        const adversarial = '<Trackpoint>'.repeat(50_000);
        const start = Date.now();
        const badRes = await POST(makeFileRequest(new File([adversarial], 'bad.tcx')));
        expect(badRes.status).toBe(422);
        expect(Date.now() - start).toBeLessThan(200);
    });
});

describe('POST /api/import metrics (#117)', () => {
    it('counts a successful import by file type', async () => {
        const counted = jest.spyOn(metrics, 'incrementMetric');
        const gpx = '<gpx><trk><trkseg><trkpt lat="47.65" lon="-117.42"></trkpt><trkpt lat="47.66" lon="-117.43"></trkpt></trkseg></trk></gpx>';
        const res = await POST(makeFileRequest(new File([gpx], 'Ride.GPX', { type: 'application/gpx+xml' })));
        expect(res.status).toBe(200);
        expect(counted).toHaveBeenCalledWith('usage.import.gpx');
    });

    it('does not count a failed import', async () => {
        const counted = jest.spyOn(metrics, 'incrementMetric');
        await POST(makeFileRequest(new File(['not a route'], 'notes.txt', { type: 'text/plain' })));
        expect(counted.mock.calls.some(([name]) => String(name).startsWith('usage.import'))).toBe(false);
    });
});
