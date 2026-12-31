// Stands in for Strava (STRAVA_URL), Overpass (OVERPASS_URL), Open Topo Data (OPEN_TOPO_URL) and Nominatim (NOMINATIM_URL) so the
// e2e run never touches the network: every street query gets the fixture area.
import http from 'http';
import fs from 'fs';
import polyline from '@mapbox/polyline';

const PORT = Number(process.env.E2E_STUB_PORT || 3898);
const osm = fs.readFileSync(new URL('./fixtures/osm.json', import.meta.url));

// Strava writes the rider's own clock time with a Z on the end.
const localIso = d => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString();

// Tokens good for one exchange, already used.
const spent = new Set();

http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname === '/api/interpreter') {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(osm);
        });
        return;
    }
    if (url.pathname.startsWith('/v1/')) {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            let locations = url.searchParams.get('locations') || '';
            if (!locations && chunks.length > 0) {
                try { locations = JSON.parse(Buffer.concat(chunks).toString('utf8')).locations || ''; } catch { /* ignore */ }
            }
            const count = String(locations).split('|').filter(Boolean).length;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ results: Array.from({ length: count }, () => ({ elevation: 600 })) }));
        });
        return;
    }
    // Strava. Any activity asked for by id is a ride along South Napa Street, uploaded just now,
    // except that ids starting with 8 are an hour on a trainer, with no GPS and no distance.
    // Tokens carry the athlete id: refresh-<id> is exchanged for access-<id>. replaced-<id>-<n> is too, but only
    // once: it comes back as replaced-<id>-<n+1> and is refused from then on, as Strava does when it replaces one.
    if (url.pathname === '/oauth/token') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const refresh = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('refresh_token') ?? '';
            const once = /^replaced-(\d+)-(\d+)$/.exec(refresh);
            if (once) {
                const refused = spent.has(refresh);
                spent.add(refresh);
                res.writeHead(refused ? 400 : 200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(refused ? { message: 'Bad Request' } : { access_token: `access-${once[1]}`, refresh_token: `replaced-${once[1]}-${Number(once[2]) + 1}` }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: refresh.replace('refresh-', 'access-'), refresh_token: refresh }));
        });
        return;
    }
    if (url.pathname === '/api/v3/athlete') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: Number((req.headers.authorization ?? '').replace('Bearer access-', '')) }));
        return;
    }
    const activity = /^\/api\/v3\/activities\/(\d+)$/.exec(url.pathname);
    if (activity) {
        const trainer = activity[1].startsWith('8');
        const line = trainer ? '' : polyline.encode([[47.65725, -117.38122], [47.65421, -117.38120]]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            id_str: activity[1], name: trainer ? 'Trainer hour' : 'Fresh ride', type: 'Ride', sport_type: 'Ride',
            distance: trainer ? 0 : 5000, moving_time: trainer ? 3600 : 1200, total_elevation_gain: trainer ? 0 : 20,
            start_date: new Date().toISOString(), start_date_local: localIso(new Date()), map: { summary_polyline: line, polyline: line },
        }));
        return;
    }
    if (url.pathname.startsWith('/api/v3/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(url.pathname.endsWith('/activities') ? '[]' : '{}');
        return;
    }
    if (url.pathname === '/reverse' || url.pathname === '/search') {
        // The whole fixture area is one town.
        const place = {
            lat: '47.655', lon: '-117.385', display_name: 'Fixture Street, Spokane, Washington',
            address: { city: 'Spokane', county: 'Spokane County', state: 'Washington', country: 'United States' },
            boundingbox: ['47.645', '47.666', '-117.412', '-117.352'],
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(url.pathname === '/search' ? [place] : place));
        return;
    }
    res.writeHead(url.pathname === '/api/status' ? 200 : 404);
    res.end();
}).listen(PORT, () => console.log(`e2e stub listening on ${PORT}`));
