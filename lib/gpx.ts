import type { ActivityMode } from './stats';

export type GpxCoord = [number, number] | [number, number, number]; // [lon, lat] | [lon, lat, ele]

function extractAttr(attrs: string, name: string): string | null {
    const doubleQ = `${name}="`;
    let idx = attrs.indexOf(doubleQ);
    let quote = '"';
    if (idx === -1) {
        const singleQ = `${name}='`;
        idx = attrs.indexOf(singleQ);
        quote = "'";
    }
    if (idx === -1) return null;
    if (idx > 0 && !/[\s<]/.test(attrs[idx - 1])) return null;
    const valStart = idx + name.length + 2;
    const valEnd = attrs.indexOf(quote, valStart);
    return valEnd === -1 ? null : attrs.slice(valStart, valEnd);
}

function parseGpxPoints(text: string, tagName: 'trkpt' | 'rtept'): GpxCoord[] {
    const coords: GpxCoord[] = [];
    const openPrefix = `<${tagName}`;
    const closeTag = `</${tagName}>`;
    let pos = 0;

    while (pos < text.length) {
        const openIdx = text.indexOf(openPrefix, pos);
        if (openIdx === -1) break;
        const afterName = text[openIdx + openPrefix.length];
        if (afterName !== undefined && !/[\s>/]/.test(afterName)) {
            pos = openIdx + openPrefix.length;
            continue;
        }
        const tagEnd = text.indexOf('>', openIdx + openPrefix.length);
        if (tagEnd === -1) break;

        const attrs = text.slice(openIdx + openPrefix.length, tagEnd);
        const selfClosing = attrs.endsWith('/');
        let body = '';
        if (selfClosing) {
            pos = tagEnd + 1;
        } else {
            const closeIdx = text.indexOf(closeTag, tagEnd + 1);
            if (closeIdx === -1) break;
            body = text.slice(tagEnd + 1, closeIdx);
            pos = closeIdx + closeTag.length;
        }

        const latStr = extractAttr(attrs, 'lat');
        const lonStr = extractAttr(attrs, 'lon');
        if (!latStr || !lonStr) continue;
        const lat = parseFloat(latStr);
        const lon = parseFloat(lonStr);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;

        const eleStart = body.indexOf('<ele>');
        if (eleStart !== -1) {
            const eleEnd = body.indexOf('</ele>', eleStart + 5);
            if (eleEnd !== -1) {
                const ele = parseFloat(body.slice(eleStart + 5, eleEnd));
                if (Number.isFinite(ele)) {
                    coords.push([lon, lat, ele]);
                    continue;
                }
            }
        }
        coords.push([lon, lat]);
    }
    return coords;
}

export function parseGpxTrack(text: string): GpxCoord[] {
    const trkpts = parseGpxPoints(text, 'trkpt');
    return trkpts.length > 0 ? trkpts : parseGpxPoints(text, 'rtept');
}

function escapeXml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function buildGpxCourse(
    route: [number, number, number?, number?][],
    name = 'StreetSweep Course',
    mode: ActivityMode = 'cycling'
): string {
    const safeName = escapeXml(name);
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="StreetSweep" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${safeName}</name>
  </metadata>
  <trk>
    <name>${safeName}</name>
    <type>${mode}</type>
    <trkseg>
${route.map(pt => `      <trkpt lat="${pt[1]}" lon="${pt[0]}">${pt[2] != null && Number.isFinite(pt[2]) ? `\n        <ele>${pt[2]}</ele>` : ''}
      </trkpt>`).join('\n')}
    </trkseg>
  </trk>
</gpx>`;
}
