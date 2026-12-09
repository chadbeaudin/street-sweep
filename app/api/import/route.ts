import { withApiMetrics, incrementMetric } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/apiErrors';
import { calculateElevationProfile } from '@/lib/elevation';
import { parseGpxTrack, GpxCoord as Coord } from '@/lib/gpx';

const SEMICIRCLES_TO_DEG = 180 / Math.pow(2, 31);

// A real GPX/TCX/FIT route file -- even a multi-day, fully-elevation-annotated
// one -- is realistically a few hundred KB to a few MB. No limit existed
// before this, so an arbitrarily large upload could be parsed in full
// (buffered into memory, regex-scanned or FIT-decoded) before any of the
// coordinate-count/shape checks below ever ran -- a straightforward
// resource-exhaustion vector, worse on a memory-constrained machine (see the
// prod OOM fixes elsewhere in this codebase).
const MAX_IMPORT_FILE_BYTES = 20 * 1024 * 1024; // 20MB
const MAX_MULTIPART_OVERHEAD_BYTES = 1024 * 1024; // 1MB multipart framing headroom

function extractTagText(body: string, openTag: string, closeTag: string): string | null {
    const start = body.indexOf(openTag);
    if (start === -1) return null;
    const valStart = start + openTag.length;
    const end = body.indexOf(closeTag, valStart);
    return end === -1 ? null : body.slice(valStart, end);
}

function parseFit(buffer: Buffer): Coord[] {
    const { Decoder, Stream } = require('@garmin/fitsdk'); // eslint-disable-line
    const stream = Stream.fromBuffer(buffer);
    const decoder = new Decoder(stream);
    const { messages } = decoder.read();

    const records: any[] = messages.recordMesgs ?? [];
    const coords: Coord[] = [];

    for (const r of records) {
        if (r.positionLat == null || r.positionLong == null) continue;
        const lat = r.positionLat * SEMICIRCLES_TO_DEG;
        const lon = r.positionLong * SEMICIRCLES_TO_DEG;
        if (r.altitude != null) {
            coords.push([lon, lat, r.altitude]);
        } else {
            coords.push([lon, lat]);
        }
    }
    return coords;
}

function parseTcx(text: string): Coord[] {
    const coords: Coord[] = [];
    const openTag = '<Trackpoint>';
    const closeTag = '</Trackpoint>';
    let pos = 0;
    while (pos < text.length) {
        const start = text.indexOf(openTag, pos);
        if (start === -1) break;
        const bodyStart = start + openTag.length;
        const end = text.indexOf(closeTag, bodyStart);
        if (end === -1) break;
        const body = text.slice(bodyStart, end);
        pos = end + closeTag.length;

        const latStr = extractTagText(body, '<LatitudeDegrees>', '</LatitudeDegrees>');
        const lonStr = extractTagText(body, '<LongitudeDegrees>', '</LongitudeDegrees>');
        if (!latStr || !lonStr) continue;
        const lat = parseFloat(latStr);
        const lon = parseFloat(lonStr);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;

        const eleStr = extractTagText(body, '<AltitudeMeters>', '</AltitudeMeters>');
        if (eleStr !== null) {
            const ele = parseFloat(eleStr);
            if (Number.isFinite(ele)) {
                coords.push([lon, lat, ele]);
                continue;
            }
        }
        coords.push([lon, lat]);
    }
    return coords;
}

async function handlePOST(request: Request) {
    try {
        const contentLengthHeader = request.headers.get('content-length');
        if (contentLengthHeader !== null) {
            const contentLength = Number(contentLengthHeader);
            if (Number.isFinite(contentLength) && contentLength > MAX_IMPORT_FILE_BYTES + MAX_MULTIPART_OVERHEAD_BYTES) {
                return NextResponse.json({ error: `File too large (max ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)}MB)` }, { status: 413 });
            }
        }
        const formData = await request.formData();
        const file = formData.get('file') as File | null;
        if (!file) {
            return NextResponse.json({ error: 'No file provided' }, { status: 400 });
        }
        if (file.size > MAX_IMPORT_FILE_BYTES) {
            return NextResponse.json({ error: `File too large (max ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)}MB)` }, { status: 413 });
        }

        const name = file.name.toLowerCase();
        let coords: Coord[] = [];

        if (name.endsWith('.fit')) {
            const arrayBuffer = await file.arrayBuffer();
            coords = parseFit(Buffer.from(arrayBuffer));
        } else if (name.endsWith('.gpx')) {
            coords = parseGpxTrack(await file.text());
        } else if (name.endsWith('.tcx')) {
            coords = parseTcx(await file.text());
        } else {
            return NextResponse.json({ error: 'Unsupported file type. Use .gpx, .tcx, or .fit' }, { status: 400 });
        }

        if (coords.length < 2) {
            return NextResponse.json({ error: 'Route file contains fewer than 2 valid coordinates' }, { status: 422 });
        }

        incrementMetric(`usage.import.${name.slice(name.lastIndexOf('.') + 1)}`);
        const lonLats = coords.map(c => [c[0], c[1]] as [number, number]);
        const elevations = coords.map(c => (c.length > 2 ? (c as [number, number, number])[2] : 0));
        const elevationProfile = calculateElevationProfile(lonLats, elevations);
        const totalDistance = elevationProfile[elevationProfile.length - 1]?.distance ?? 0;

        return NextResponse.json({ coordinates: coords, elevationProfile, totalDistance: totalDistance.toFixed(2) });
    } catch (err: any) {
        return errorResponse(err, 'Route import error:', "Couldn't read that route file. Check that it's a valid GPX, TCX or FIT file.");
    }
}

export const POST = withApiMetrics('POST', '/api/import', withRateLimit('import', handlePOST));
