import { buildGpxCourse, parseGpxTrack } from './gpx';

const sampleRoute: [number, number, number?, number?][] = [
    [-104.7, 39.02, 100],
    [-104.71, 39.03, 110],
];

describe('buildGpxCourse', () => {
    it('produces valid XML for a normal route name', () => {
        const gpx = buildGpxCourse(sampleRoute, 'My Route');
        expect(gpx).toContain('<name>My Route</name>');
    });

    it('tags the track as cycling so importers (RWGPS, Garmin) classify it correctly', () => {
        // Without this, RWGPS in particular has been observed misclassifying
        // uploaded routes as running instead of cycling.
        const gpx = buildGpxCourse(sampleRoute, 'My Route');
        expect(gpx).toContain('<type>cycling</type>');
    });

    it('tags the track as running in running mode (#370)', () => {
        expect(buildGpxCourse(sampleRoute, 'My Route', 'running')).toContain('<type>running</type>');
    });

    it('escapes < and > in route name', () => {
        const gpx = buildGpxCourse(sampleRoute, 'Route <1>');
        expect(gpx).not.toContain('<name>Route <1></name>');
        expect(gpx).toContain('&lt;');
        expect(gpx).toContain('&gt;');
    });

    it('escapes & in route name', () => {
        const gpx = buildGpxCourse(sampleRoute, 'North & South');
        expect(gpx).not.toContain('North & South');
        expect(gpx).toContain('North &amp; South');
    });

    it('escapes XML injection attempt in route name', () => {
        const gpx = buildGpxCourse(sampleRoute, '</name><name>Injected');
        expect(gpx).not.toContain('<name>Injected');
        expect(gpx).toContain('&lt;/name&gt;');
    });

    it('produces well-formed XML with special characters', () => {
        const gpx = buildGpxCourse(sampleRoute, 'Route & "Test" <1>');
        // Verify the XML declaration and structure is intact
        expect(gpx).toContain('<?xml version="1.0"');
        expect(gpx).toContain('</gpx>');
        // Should not contain unescaped special chars inside element content
        const nameContent = gpx.match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? '';
        expect(nameContent).not.toContain('<');
        expect(nameContent).not.toContain('>');
        expect(nameContent).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
    });

    it('uses default name when none provided', () => {
        const gpx = buildGpxCourse(sampleRoute);
        expect(gpx).toContain('StreetSweep Course');
    });

    it('includes route coordinates', () => {
        const gpx = buildGpxCourse(sampleRoute, 'Test');
        expect(gpx).toContain('lat="39.02"');
        expect(gpx).toContain('lon="-104.7"');
    });

    // #28: elevation must be emitted verbatim in meters (GPX <ele> is meters),
    // not converted to feet.
    it('emits elevation verbatim in meters, not feet', () => {
        const gpx = buildGpxCourse(sampleRoute, 'Test');
        expect(gpx).toContain('<ele>100</ele>');
        expect(gpx).toContain('<ele>110</ele>');
        // 100 m in feet would be ~328 — must not appear
        expect(gpx).not.toContain('328');
    });

    it('omits <ele> when a point has no elevation or null elevation', () => {
        const noEle: [number, number, number?, number?][] = [
            [-104.7, 39.02],
            [-104.71, 39.03, null as unknown as number, 0],
        ];
        const gpx = buildGpxCourse(noEle, 'Test');
        expect(gpx).not.toContain('<ele>');
    });
});

describe('parseGpxTrack (#252)', () => {
    it('parses trkpt, reversed attributes, self-closing tags, and rtept fallback', () => {
        const gpx = '<gpx><trk><trkseg><trkpt lon="-104.7" lat="39.02"><ele>100</ele></trkpt><trkpt lat="39.03" lon="-104.71"/></trkseg></trk></gpx>';
        expect(parseGpxTrack(gpx)).toEqual([[-104.7, 39.02, 100], [-104.71, 39.03]]);
        const rte = '<gpx><rte><rtept lat="47.6" lon="-117.4"></rtept></rte></gpx>';
        expect(parseGpxTrack(rte)).toEqual([[-117.4, 47.6]]);
    });

    it('drops out-of-range or NaN coordinates and handles adversarial unclosed tags in linear time', () => {
        const bad = '<gpx><trkpt lat="999" lon="0"></trkpt><trkpt lat="abc" lon="0"></trkpt><trkpt lat="40" lon="-105"></trkpt></gpx>';
        expect(parseGpxTrack(bad)).toEqual([[-105, 40]]);
        const adversarial = '<trkpt lat="1" '.repeat(50_000);
        const start = Date.now();
        expect(parseGpxTrack(adversarial)).toEqual([]);
        expect(Date.now() - start).toBeLessThan(200);
    });
});
