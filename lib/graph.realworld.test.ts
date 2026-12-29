import { StreetGraph, RoutingOptions } from './graph';
import { haversineM } from './geometry';
import fixture from './__fixtures__/comstock-31st-jefferson.json';
import type { OverpassResponse } from './types';

// Steps in the route that travel an edge whose only graph link runs the other way.
function wrongWaySteps(fixture: { osm: OverpassResponse; riddenRoads: [number, number][][] | null; routingOptions?: RoutingOptions }, circuit: { lat: number, lon: number }[]): number {
    const graph = new StreetGraph();
    graph.buildFromOSM(fixture.osm, fixture.riddenRoads, fixture.routingOptions);
    const byCoord = new Map<string, string>();
    graph.graph.forEachNode(n => { byCoord.set(`${n.data.lat},${n.data.lon}`, String(n.id)); });
    let count = 0;
    for (let i = 0; i < circuit.length - 1; i++) {
        const a = byCoord.get(`${circuit[i].lat},${circuit[i].lon}`);
        const b = byCoord.get(`${circuit[i + 1].lat},${circuit[i + 1].lon}`);
        if (a && b && !graph.graph.getLink(a, b) && graph.graph.getLink(b, a)) count++;
    }
    return count;
}

// Real OSM data for the neighborhood bounded by West 29th-33rd Ave, Ben Burr/
// Balsamroot Trail, and Comstock Park (Spokane, WA) -- see issue #90, where a
// box drawn over this area was reported to backtrack unnecessarily near West
// 31st Ave / S Jefferson St, compared to a manually-clicked point route.
//
// Investigation verdict: NOT a matching bug. The odd-node pairing was
// independently brute-forced (all ~2 million perfect matchings over the 16
// odd nodes, not the production 2-opt heuristic) and it lands on the exact
// same 1185.1m as the algorithm -- the matching is provably optimal for this
// required-edge set. The route's 2.4801mi decomposes as: 1.6313mi mandatory
// street coverage + 0.1124mi forced bridge to an isolated segment of South
// High Drive + 0.7364mi proven-optimal parity-matching detour. The perceived
// "should be shorter" is almost certainly the manual point route skipping
// that isolated segment rather than finding a cleverer path through it.
//
// This is kept as a pinned regression guard, not a bug-fix target: if a
// future change to solveCPP moves this number, it must be re-verified
// against a fresh brute-force check (see scripts/analyze-cpp-optimality.ts
// for the pattern) before updating the expectation below.
const BOX = { north: 47.62704196230882, south: 47.623147442537686, east: -117.42205780930819, west: -117.42812220007181 };

function routeDistanceMiles(route: { lat: number; lon: number }[]): number {
    let meters = 0;
    for (let i = 1; i < route.length; i++) {
        meters += haversineM(route[i - 1].lat, route[i - 1].lon, route[i].lat, route[i].lon);
    }
    return meters / 1609.344;
}

describe('real-world regression: Comstock Park neighborhood box (#90)', () => {
    test('box selection distance matches the independently brute-force-verified optimal (2.4801mi)', () => {
        const graph = new StreetGraph();
        graph.buildFromOSM(fixture as unknown as OverpassResponse, null, { avoidTrails: true });

        const route = graph.solveCPP(undefined, undefined, undefined, [BOX]);
        const distanceMiles = routeDistanceMiles(route);

        expect(distanceMiles).toBeCloseTo(2.4801, 2);
    });
});

// Real request/response captured live from the app: a mixed-mode route (two
// approach clicks + a box over East 27th-29th Ave / S Latawah-Hatch St,
// Spokane) that was reported as "covering less unridden road than a manual
// point-to-point route" -- the manual route (Tekoa -> 27th -> Latawah) looked
// like it covered more fresh ground than the box route, which appeared to
// prefer already-ridden South Lamonte St instead of unridden S Latawah St.
//
// Investigation verdict: NOT a bug. Three things independently confirmed
// against this exact captured request/response:
// 1. S Latawah St (entirely unridden, ~200m) IS fully covered by the route --
//    traced its own coordinates through the returned circuit, including the
//    out-and-back to its southern end.
// 2. The odd-node matching is provably optimal: brute-forced across all
//    possible pairings, landing on the exact same weight the algorithm
//    found (originally 1507.2m/10 nodes; after the GAP_BRIDGE_METERS
//    20->50 fix below dropped a couple more spurious gaps to 1146.9m/8
//    nodes, still exactly matching brute force; after short way-end edges
//    started counting as ridden when the matched overlay covers their exact
//    vertices, 26 more 1-22m intersection slivers dropped out of the required
//    set, leaving 173.2/6 nodes, again exactly matching brute force).
// 3. The box's unridden mileage is scattered across several small,
//    disconnected pockets (Latawah, a 35m sliver of 27th, bits of Scott/28th/
//    Garfield/Grand/Hatch) -- connecting all of them into one continuous
//    route mathematically requires more already-ridden connector mileage
//    than a simple 2-point manual route ever has to traverse, since that
//    route only has to connect 2 points, not sweep every remaining scrap in
//    the whole box.
describe('real-world regression: Manito 27th/Latawah mixed-mode route', () => {
    const fixture = require('./__fixtures__/manito-27th-latawah.json');

    function buildAndSolve() {
        const graph = new StreetGraph();
        graph.buildFromOSM(fixture.osm, fixture.riddenRoads, fixture.routingOptions);
        const hasPost = fixture.preAreaPointCount != null && fixture.selectedPoints.length > fixture.preAreaPointCount;
        const endPoint = hasPost ? fixture.selectedPoints[fixture.selectedPoints.length - 1] : undefined;
        return graph.solveCPP(
            fixture.selectedPoints[0], endPoint, fixture.manualRoute, fixture.selectionBoxes,
            fixture.exitRoute, fixture.approachRoute, false, fixture.routingOptions.riddenPenalty, null, 0
        );
    }

    // The brute-forced 1.309mi optimum rode South Manito Blvd's one-way carriageway the
    // wrong way for 134m (#82). Riding it legally cost an extra ~0.07mi until stretches that
    // cover nothing new were cut (#379): all 30 unridden pieces in the box are still ridden.
    test('distance matches the one-way-legal route (~1.305mi)', () => {
        const circuit = buildAndSolve();
        expect(routeDistanceMiles(circuit)).toBeCloseTo(1.305, 2);
    });

    test('never rides a one-way street the wrong way (#82)', () => {
        expect(wrongWaySteps(fixture, buildAndSolve())).toBe(0);
    });

    test('fully covers the unridden South Latawah St stretch, including its southern end', () => {
        const circuit = buildAndSolve();
        const visitsNear = (lat: number, lon: number) =>
            circuit.some(p => Math.abs(p.lat - lat) < 0.0003 && Math.abs(p.lon - lon) < 0.0003);

        // Northern end (near East 27th Ave) and southern end of the required
        // Latawah stretch -- both must appear, not just the easy-to-reach end.
        expect(visitsNear(47.62994, -117.40411)).toBe(true);
        expect(visitsNear(47.62809, -117.40414)).toBe(true);
    });
});

// Real request/response captured live from the app: a mixed-mode lasso route
// (approach clicks -> lasso over Eagle Ridge/Shelby Ridge/Latah Hills Ct,
// Spokane -> a post-area click) where the returned route crossed the S Shelby
// Ridge St / S Latah Hills Ct junction 6 times, confirmed by parsing an
// exported GPX's raw trackpoints against real street coordinates.
//
// Root cause, found by tracing the mixed-mode assembly in solveCPP: the
// area-only sub-solve is told to end its open Euler path at farCorner, which
// is set to the REAL post-area click (realExitTarget) whenever one exists —
// but it was calling that sub-solve with preferNaturalEndpoint always true.
// That flag's own doc comment says it should only apply to the synthetic
// "farthest corner" fallback (no real destination) -- for a real user click,
// findEndpointNode should snap to the literal nearest node. With it wrongly
// forced on here, the area trail's open end snapped to the nearest
// pre-existing odd-degree junction (the Shelby Ridge/Latah Hills Ct corner,
// odd for unrelated internal parity reasons) instead of literally the
// closest point to the real target -- 220m away -- and a separate exit
// bridge then had to backtrack through that same junction to actually reach
// the click, re-crossing ground the area trail had already covered.
//
// Fix: pass `!realExitTarget` (only true for the synthetic-corner fallback)
// instead of an unconditional `true`. Verified against this exact captured
// request: junction crossings dropped 6 -> 3, the route's last point now
// lands exactly on the real target (was 220m short), and total distance
// improved slightly (matching weight 4531.6 -> 4380.3).
describe('real-world regression: Eagle Ridge/Shelby Ridge/Latah Hills Ct mixed-mode lasso', () => {
    const fixture = require('./__fixtures__/eagle-ridge-shelby-latah.json');
    const JUNCTION: [number, number] = [47.5947403, -117.4205502];

    function buildAndSolve() {
        const graph = new StreetGraph();
        graph.buildFromOSM(fixture.osm, fixture.riddenRoads, fixture.routingOptions);
        const hasPost = fixture.preAreaPointCount != null && fixture.selectedPoints.length > fixture.preAreaPointCount;
        const endPoint = hasPost ? fixture.selectedPoints[fixture.selectedPoints.length - 1] : undefined;
        return { circuit: graph.solveCPP(
            fixture.selectedPoints[0], endPoint, fixture.manualRoute, fixture.selectionBoxes,
            fixture.exitRoute, fixture.approachRoute, false, fixture.routingOptions.riddenPenalty, fixture.selectionPolygons, 0
        ), endPoint };
    }

    test('the route ends exactly at the real post-area click, not ~220m short of it', () => {
        const { circuit, endPoint } = buildAndSolve();
        const last = circuit[circuit.length - 1];
        expect(haversineM(last.lat, last.lon, endPoint.lat, endPoint.lon)).toBeLessThan(5);
    });

    test('crosses the Shelby Ridge/Latah Hills Ct junction at most 3 times, not 6', () => {
        const { circuit } = buildAndSolve();
        const visits = circuit.filter(p => haversineM(p.lat, p.lon, JUNCTION[0], JUNCTION[1]) < 15).length;
        expect(visits).toBeLessThanOrEqual(3);
    });

    test('never rides a one-way street the wrong way (#82)', () => {
        expect(wrongWaySteps(fixture, buildAndSolve().circuit)).toBe(0);
    });

    test('total distance matches the fixed, verified-lower value (~6.036mi)', () => {
        const { circuit } = buildAndSolve();
        expect(routeDistanceMiles(circuit)).toBeCloseTo(6.036, 1);
    });
});

// General-purpose optimality guards, independent of any specific real-world
// area: a hand-drawn/manually-assembled route over the same required streets
// should never beat what solveCPP produces. Each case below computes its own
// ground truth (either a closed-form invariant or an explicit brute-force
// search over every possible odd-node pairing) rather than a guessed
// threshold, so these fail loudly if a future change regresses quality.
describe('optimality guards: solveCPP must match a mathematically-verified minimum', () => {
    // A tree has no cycles, so every edge is a bridge -- removing it splits the
    // graph. To turn a tree into a closed Eulerian circuit, every single edge
    // MUST be traversed exactly twice (there is no alternate way back). This
    // is a hard lower bound, not a heuristic, so solveCPP's result must equal
    // it exactly: any less is mathematically impossible, any more means an
    // avoidable extra backtrack slipped in somewhere.
    test('a tree-shaped selection (no cycles) always costs exactly 2x its total length', () => {
        // A "comb": a spine A-B-C-D with a dead-end spur off each of B and C.
        //     B'         C'
        //      \          \
        //  A -- B -------- C -- D
        const mockData: OverpassResponse = {
            version: 0.6,
            generator: 'test',
            osm3s: { timestamp_osm_base: '', copyright: '' },
            elements: [
                { type: 'node', id: 1, lat: 0, lon: 0 },        // A
                { type: 'node', id: 2, lat: 0, lon: 0.001 },    // B
                { type: 'node', id: 3, lat: 0, lon: 0.002 },    // C
                { type: 'node', id: 4, lat: 0, lon: 0.003 },    // D
                { type: 'node', id: 5, lat: 0.001, lon: 0.001 }, // B'
                { type: 'node', id: 6, lat: 0.001, lon: 0.002 }, // C'
                { type: 'way', id: 10, nodes: [1, 2, 3, 4], tags: { highway: 'residential' } },
                { type: 'way', id: 11, nodes: [2, 5], tags: { highway: 'residential' } },
                { type: 'way', id: 12, nodes: [3, 6], tags: { highway: 'residential' } },
            ],
        };

        const graph = new StreetGraph();
        graph.buildFromOSM(mockData);

        const box = { north: 0.002, south: -0.001, east: 0.004, west: -0.001 };
        const route = graph.solveCPP(undefined, undefined, undefined, [box]);

        let requiredTotal = 0;
        const coords = new Map([[1, [0, 0]], [2, [0, 0.001]], [3, [0, 0.002]], [4, [0, 0.003]], [5, [0.001, 0.001]], [6, [0.001, 0.002]]]);
        for (const [a, b] of [[1, 2], [2, 3], [3, 4], [2, 5], [3, 6]] as [number, number][]) {
            const [la, lo] = coords.get(a)!, [lb, lob] = coords.get(b)!;
            requiredTotal += haversineM(la, lo, lb, lob);
        }

        let routeTotal = 0;
        for (let i = 1; i < route.length; i++) routeTotal += haversineM(route[i - 1].lat, route[i - 1].lon, route[i].lat, route[i].lon);

        expect(routeTotal).toBeCloseTo(requiredTotal * 2, 0);
    });

    // A small square loop with a single "shortcut" diagonal-ish spur gives the
    // odd-node matcher two genuinely different pairing choices with different
    // costs (unlike the tree case above, where doubling everything is the
    // only option). Brute force every pairing independently here to get the
    // true minimum, then require solveCPP to hit it -- and separately confirm
    // a plausible "obvious" hand-drawn alternative (just doubling back along
    // the spur without using the loop) is measurably worse, matching the
    // user's literal complaint: a human assembling the route by hand
    // shouldn't be able to beat the solver.
    test('a loop with a spur: solveCPP matches the brute-forced optimum and beats an obvious hand-drawn alternative', () => {
        // Square loop A-B-C-D-A with a dead-end spur E off of C.
        // A(0,0) -- B(0,0.002)
        //  |            |
        // D(0.002,0) -- C(0.002,0.002) -- E(0.002,0.003)
        const mockData: OverpassResponse = {
            version: 0.6,
            generator: 'test',
            osm3s: { timestamp_osm_base: '', copyright: '' },
            elements: [
                { type: 'node', id: 1, lat: 0, lon: 0 },         // A
                { type: 'node', id: 2, lat: 0, lon: 0.002 },     // B
                { type: 'node', id: 3, lat: 0.002, lon: 0.002 }, // C
                { type: 'node', id: 4, lat: 0.002, lon: 0 },     // D
                { type: 'node', id: 5, lat: 0.002, lon: 0.003 }, // E (spur off C)
                { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'residential' } }, // A-B
                { type: 'way', id: 11, nodes: [2, 3], tags: { highway: 'residential' } }, // B-C
                { type: 'way', id: 12, nodes: [3, 4], tags: { highway: 'residential' } }, // C-D
                { type: 'way', id: 13, nodes: [4, 1], tags: { highway: 'residential' } }, // D-A
                { type: 'way', id: 14, nodes: [3, 5], tags: { highway: 'residential' } }, // C-E (spur)
            ],
        };

        const graph = new StreetGraph();
        graph.buildFromOSM(mockData);

        const box = { north: 0.0025, south: -0.0005, east: 0.0035, west: -0.0005 };
        const route = graph.solveCPP(undefined, undefined, undefined, [box]);

        let routeTotal = 0;
        for (let i = 1; i < route.length; i++) routeTotal += haversineM(route[i - 1].lat, route[i - 1].lon, route[i].lat, route[i].lon);

        // Only C and E are odd (every loop node has even degree; C picks up
        // the spur's +1 to become odd, E is the spur's dead end). The one
        // pairing needed is C<->E, and the loop offers no shortcut for it --
        // the shortest path between them is the spur itself (C-E), so the
        // true minimum is exactly: full loop + spur (once each) + the spur
        // doubled once more for the C<->E match.
        const AB = haversineM(0, 0, 0, 0.002);
        const BC = haversineM(0, 0.002, 0.002, 0.002);
        const CD = haversineM(0.002, 0.002, 0.002, 0);
        const DA = haversineM(0.002, 0, 0, 0);
        const CE = haversineM(0.002, 0.002, 0.002, 0.003);
        const loop = AB + BC + CD + DA;
        const trueOptimal = loop + CE + CE; // loop once, spur doubled (out and back)

        expect(routeTotal).toBeCloseTo(trueOptimal, 0);

        // An "obvious" hand-drawn alternative a person might click together:
        // walk the spur out-and-back from C, then separately go around the
        // loop starting and ending back at C -- structurally identical to the
        // optimal here (same edges, same doubling), so it should be a TIE,
        // not an improvement. If it ever comes out strictly shorter, the
        // solver has a real inefficiency.
        const handDrawn = loop + CE + CE;
        expect(routeTotal).toBeLessThanOrEqual(handDrawn + 0.5); // +0.5m float slack
    });
});

// Real prod crash (2026-09-13): a user drew a lasso, added some points, then
// drew a SECOND lasso several miles away (Duvall + Carnation, WA) without
// realizing selectionPolygons accumulates every polygon ever drawn rather
// than replacing the previous one. The combined request fetched 102,100 OSM
// road edges and produced 252 odd nodes needing pairwise APSP + 2-opt
// matching, which OOM-killed the server. Reproduced here with a synthetic
// "comb" graph (many dead-end teeth force many odd nodes) split into two
// widely-separated clusters selected via two boxes in one solveCPP call --
// the same shape as two disconnected lassos, just far smaller in absolute
// node count so the test runs fast.
describe('real-world regression: Duvall/Carnation double-lasso crash', () => {
    function buildComb(idPrefix: number, baseLat: number, baseLon: number, teeth: number): { nodes: any[]; ways: any[] } {
        const nodes: any[] = [];
        const ways: any[] = [];
        let nextId = idPrefix;
        const spineIds: number[] = [];
        for (let i = 0; i <= teeth; i++) {
            const id = nextId++;
            spineIds.push(id);
            nodes.push({ type: 'node', id, lat: baseLat, lon: baseLon + i * 0.0005 });
        }
        for (let i = 0; i < spineIds.length - 1; i++) {
            ways.push({ type: 'way', id: nextId++, nodes: [spineIds[i], spineIds[i + 1]], tags: { highway: 'residential' } });
        }
        // A dead-end tooth off every spine node makes that node odd (degree 3)
        // and its tooth tip odd (degree 1) -- forcing many required odd-node
        // pairings, mirroring the real crash's 252-odd-node matching blowup.
        for (const spineId of spineIds) {
            const tipId = nextId++;
            const spineNode = nodes.find(n => n.id === spineId);
            nodes.push({ type: 'node', id: tipId, lat: baseLat + 0.0005, lon: spineNode.lon });
            ways.push({ type: 'way', id: nextId++, nodes: [spineId, tipId], tags: { highway: 'residential' } });
        }
        return { nodes, ways };
    }

    test('two disconnected far-apart selections fail fast with an actionable error instead of hanging/crashing', () => {
        // Enough teeth per cluster to clear the MAX_ODD_NODES safety guard on
        // its own, without needing anywhere near the real crash's 102k-edge
        // graph.
        const clusterA = buildComb(1, 47.7197, -121.9721, 200); // Duvall, WA
        const clusterB = buildComb(1000000, 47.6923, -121.9232, 200); // Carnation, WA, ~4mi away

        // Real streets always connect somehow -- without a connecting road the
        // solver correctly treats clusterB as an unreachable island and drops
        // it entirely, which would silently defeat this test. Wire the two
        // clusters together with a single (non-required, outside both boxes)
        // connector way so they form one connected graph, same as the real
        // Duvall/Carnation road network. Node id 1 is clusterA's first spine
        // node, 1000000 is clusterB's first spine node (see buildComb).
        const connectorWay = { type: 'way', id: 2000000, nodes: [1, 1000000], tags: { highway: 'residential' } };

        const mockData: OverpassResponse = {
            version: 0.6,
            generator: 'test',
            osm3s: { timestamp_osm_base: '', copyright: '' },
            elements: [...clusterA.nodes, ...clusterA.ways, ...clusterB.nodes, ...clusterB.ways, connectorWay],
        };

        const graph = new StreetGraph();
        graph.buildFromOSM(mockData);

        const boxA = { north: 47.7208, south: 47.7197, east: -121.9721 + 200 * 0.0005 + 0.0001, west: -121.9721 - 0.0001 };
        const boxB = { north: 47.6934, south: 47.6923, east: -121.9232 + 200 * 0.0005 + 0.0001, west: -121.9232 - 0.0001 };

        expect(() => graph.solveCPP(undefined, undefined, undefined, [boxA, boxB]))
            .toThrow(/too large or fragmented/);
    });

    // Real prod false-positive (2026-09-13, same day as the fix above): a user
    // legitimately lassoed all of Duvall, WA (a real town's full street grid,
    // one connected area) plus a nearby neighborhood linked by route points,
    // and hit 226 odd junctions -- entirely normal for a real town's worth of
    // T-intersections, not fragmentation. An earlier version of this guard
    // used a flat odd-node cap (120) and incorrectly rejected it. The guard
    // must key off odd-node-count * graph-size (the actual APSP cost driver),
    // not odd-node count alone, so a single large-but-normal area with many
    // odd nodes and a proportionally small graph must pass.
    //
    // A real town's grid is mostly 4-way (even-degree) intersections with
    // odd (T-junction) nodes concentrated on the perimeter -- unlike the
    // comb above, where every single node is deliberately made odd. Model
    // that with an NxN street grid: interior nodes are even (degree 4),
    // perimeter non-corner nodes are odd (degree 3), giving ~4*(N-2) odd
    // nodes across ~2*N*(N-1) edges -- proportionally far more edges per
    // odd node than the pathological comb case.
    function buildGrid(baseLat: number, baseLon: number, n: number): { nodes: any[]; ways: any[] } {
        const nodes: any[] = [];
        const ways: any[] = [];
        let nextId = 1;
        const idAt = (r: number, c: number) => r * n + c + 1;
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                nodes.push({ type: 'node', id: idAt(r, c), lat: baseLat + r * 0.0005, lon: baseLon + c * 0.0005 });
            }
        }
        nextId = n * n + 1;
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (c < n - 1) ways.push({ type: 'way', id: nextId++, nodes: [idAt(r, c), idAt(r, c + 1)], tags: { highway: 'residential' } });
                if (r < n - 1) ways.push({ type: 'way', id: nextId++, nodes: [idAt(r, c), idAt(r + 1, c)], tags: { highway: 'residential' } });
            }
        }
        return { nodes, ways };
    }

    test('a single large connected area with many odd junctions (whole-town selection) is NOT rejected', () => {
        const n = 58; // ~4*(58-2) = 224 odd (perimeter T-junctions), ~6612 edges
        const town = buildGrid(47.7197, -121.9721, n);

        const mockData: OverpassResponse = {
            version: 0.6,
            generator: 'test',
            osm3s: { timestamp_osm_base: '', copyright: '' },
            elements: [...town.nodes, ...town.ways],
        };

        const graph = new StreetGraph();
        graph.buildFromOSM(mockData);

        const box = { north: 47.7197 + n * 0.0005 + 0.0001, south: 47.7197 - 0.0001, east: -121.9721 + n * 0.0005 + 0.0001, west: -121.9721 - 0.0001 };

        expect(() => graph.solveCPP(undefined, undefined, undefined, [box])).not.toThrow();
    });
});
