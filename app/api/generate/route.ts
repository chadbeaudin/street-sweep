import { withApiMetrics, incrementMetric, recordGeneratedRoute, routeKind } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/apiErrors';
import { RIDES_BODY_BYTES } from '@/lib/requestBody';
import { acquireMapBudget, isDenseView } from '@/lib/mapBudget';
import { fetchOSMData, fetchOSMDataForRegions } from '@/lib/overpass';
import { buildFetchRegions, bboxArea, FetchRegionTooLargeError } from '@/lib/fetchRegions';
import type { BoundingBox, OverpassResponse } from '@/lib/types';
import { StreetGraph, filterRiddenRoadsToBbox } from '@/lib/graph';
import { haversineM } from '@/lib/geometry';
import { calculateElevationProfile } from '@/lib/elevation';
import { fetchElevationData } from '@/lib/elevationFetch';
import { z } from 'zod';
import { BBox, Polyline, PolylineList, RiddenRoads, LatLon, RoutingOptions, parseBody } from '@/lib/validation';
import { buildAreaLegs, distinctAnchors, type AreaAnchors, type AreaLeg } from '@/lib/areaLegs';
import { polylineSetFingerprint } from '@/lib/riddenRoads';

const ts = () => `[${new Date().toTimeString().slice(0, 8)}]`;

const PolygonPoint = z.tuple([
    z.number().finite().min(-90).max(90),
    z.number().finite().min(-180).max(180),
]);

const GenerateBody = z.object({
    bbox: BBox,
    riddenRoads: RiddenRoads.optional().nullable(),
    riddenFingerprint: z.string().max(64).optional(),
    selectedPoints: z.array(LatLon).max(2_000).optional().nullable(),
    startPoint: LatLon.optional().nullable(),
    manualRoute: Polyline.optional().nullable(),
    selectionBox: BBox.optional().nullable(),
    selectionBoxes: z.array(BBox).max(500).optional().nullable(),
    selectionPolygons: z.array(z.array(PolygonPoint).min(3).max(20_000)).max(500).optional().nullable(),
    manualSegments: PolylineList.optional().nullable(),
    importedRoute: Polyline.optional().nullable(),
    detourToleranceM: z.number().finite().min(0).max(500).optional(),
    routingOptions: RoutingOptions,
    preAreaPointCount: z.number().int().min(0).optional().nullable(),
    exitRoute: Polyline.optional().nullable(),
    approachRoute: Polyline.optional().nullable(),
    areaAnchors: z.object({
        boxes: z.array(z.number().int().min(0)).max(500),
        polygons: z.array(z.number().int().min(0)).max(500),
    }).optional().nullable(),
});

async function handlePOST(request: Request) {
    let releaseMap: (() => void) | undefined;
    try {
        const parsed = await parseBody(request, GenerateBody, RIDES_BODY_BYTES);
        if ('error' in parsed) return parsed.error;

        const {
            bbox,
            riddenRoads,
            riddenFingerprint,
            selectedPoints,
            startPoint: persistentStart,
            manualRoute,
            selectionBox,
            selectionBoxes: selectionBoxesRaw,
            selectionPolygons: selectionPolygonsRaw,
            routingOptions,
            preAreaPointCount,
            exitRoute,
            approachRoute,
            importedRoute: importedRouteRaw,
            detourToleranceM,
            manualSegments,
            areaAnchors,
        } = parsed.data;

        const selectionBoxes = selectionBoxesRaw || (selectionBox ? [selectionBox] : null);
        const selectionPolygons: [number, number][][] = selectionPolygonsRaw || [];

        console.log(`${ts()} API received: boxes=${selectionBoxes?.length || 0}, polygons=${selectionPolygons.length}`);

        if (selectionPolygons.length > 0) {
            for (let i = 0; i < selectionPolygons.length; i++) {
                const poly = selectionPolygons[i];
                const minLat = Math.min(...poly.map(p => p[0]));
                const maxLat = Math.max(...poly.map(p => p[0]));
                const minLon = Math.min(...poly.map(p => p[1]));
                const maxLon = Math.max(...poly.map(p => p[1]));
                console.log(`${ts()}   API Polygon ${i}: bounds=[${minLat.toFixed(4)},${minLon.toFixed(4)} to ${maxLat.toFixed(4)},${maxLon.toFixed(4)}], ${poly.length} points, first=[${poly[0][0].toFixed(4)},${poly[0][1].toFixed(4)}]`);
            }
        }

        const BUFFER = 0.005; // ~500m buffer

        let minLat = bbox.south;
        let maxLat = bbox.north;
        let minLon = bbox.west;
        let maxLon = bbox.east;

        // Expand to include all selected waypoints
        if (selectedPoints && selectedPoints.length > 0) {
            selectedPoints.forEach((p: any) => {
                minLat = Math.min(minLat, p.lat);
                maxLat = Math.max(maxLat, p.lat);
                minLon = Math.min(minLon, p.lon);
                maxLon = Math.max(maxLon, p.lon);
            });
        }

        if (manualRoute && manualRoute.length > 0) {
            manualRoute.forEach((p) => {
                minLat = Math.min(minLat, p[1]);
                maxLat = Math.max(maxLat, p[1]);
                minLon = Math.min(minLon, p[0]);
                maxLon = Math.max(maxLon, p[0]);
            });
        }

        const importedRoute = importedRouteRaw ?? null;
        if (importedRoute) {
            importedRoute.forEach(([lon, lat]) => {
                minLat = Math.min(minLat, lat);
                maxLat = Math.max(maxLat, lat);
                minLon = Math.min(minLon, lon);
                maxLon = Math.max(maxLon, lon);
            });
        }

        // Expand to include all selection boxes
        if (selectionBoxes && selectionBoxes.length > 0) {
            selectionBoxes.forEach((box: any) => {
                minLat = Math.min(minLat, box.south);
                maxLat = Math.max(maxLat, box.north);
                minLon = Math.min(minLon, box.west);
                maxLon = Math.max(maxLon, box.east);
            });
        }

        // Expand to include all selection polygons
        if (selectionPolygons && selectionPolygons.length > 0) {
            selectionPolygons.forEach((polygon: [number, number][]) => {
                polygon.forEach(([lat, lon]) => {
                    minLat = Math.min(minLat, lat);
                    maxLat = Math.max(maxLat, lat);
                    minLon = Math.min(minLon, lon);
                    maxLon = Math.max(maxLon, lon);
                });
            });
        }

        const bufferedBbox = {
            south: minLat - BUFFER,
            west: minLon - BUFFER,
            north: maxLat + BUFFER,
            east: maxLon + BUFFER
        };

        // Pure point-to-point routing (no drawn area) fetches the ENTIRE bounding
        // rectangle between the points, not just a corridor along the route — so two
        // points a long distance apart create a bbox that can overwhelm Overpass
        // (times out on every mirror). Fail fast with a specific, accurate message
        // instead of a multi-minute mirror-timeout cascade ending in a vague one.
        //
        // This must be based on the points/manualRoute extent alone, NOT bufferedBbox
        // (which also folds in the client's current map-viewport bbox) -- otherwise a
        // routing request between two nearby points fails just because the user
        // happened to be zoomed out, even though the actual OSM fetch below only
        // needs the small area around the points. Real-world distance (haversine),
        // not raw degree spans, since a degree of longitude shrinks with latitude --
        // comparing raw degrees on both axes made the cap effectively tighter than
        // intended (and than lib/overpass.ts's own ~55km bbox ceiling) anywhere away
        // from the equator.
        const hasDrawnArea = (selectionBoxes && selectionBoxes.length > 0) || (selectionPolygons && selectionPolygons.length > 0);
        if (!hasDrawnArea) {
            let pointsMinLat = Infinity, pointsMaxLat = -Infinity, pointsMinLon = Infinity, pointsMaxLon = -Infinity;
            (selectedPoints || []).forEach((p: any) => {
                pointsMinLat = Math.min(pointsMinLat, p.lat); pointsMaxLat = Math.max(pointsMaxLat, p.lat);
                pointsMinLon = Math.min(pointsMinLon, p.lon); pointsMaxLon = Math.max(pointsMaxLon, p.lon);
            });
            (manualRoute || []).forEach((p) => {
                pointsMinLat = Math.min(pointsMinLat, p[1]); pointsMaxLat = Math.max(pointsMaxLat, p[1]);
                pointsMinLon = Math.min(pointsMinLon, p[0]); pointsMaxLon = Math.max(pointsMaxLon, p[0]);
            });
            (importedRoute || []).forEach((p) => {
                pointsMinLat = Math.min(pointsMinLat, p[1]); pointsMaxLat = Math.max(pointsMaxLat, p[1]);
                pointsMinLon = Math.min(pointsMinLon, p[0]); pointsMaxLon = Math.max(pointsMaxLon, p[0]);
            });
            const MAX_POINT_ROUTE_SPAN_M = 55_000; // ~55km — matches lib/overpass.ts's bbox ceiling
            if (Number.isFinite(pointsMinLat)) {
                const spanM = haversineM(pointsMinLat, pointsMinLon, pointsMaxLat, pointsMaxLon);
                if (spanM > MAX_POINT_ROUTE_SPAN_M) {
                    console.warn(`${ts()} Point-to-point span too large (${(spanM / 1000).toFixed(1)}km), failing fast.`);
                    incrementMetric('cpp.too_large.span');
                    return NextResponse.json({ error: 'Those points are too far apart to route directly — try breaking the route into shorter segments.' }, { status: 400 });
                }
            }
        }

        // Fetching the whole enclosing rectangle is wasteful — and dangerous —
        // when the route's pieces are far apart: a lasso over Duvall, WA joined
        // to a second area several miles southeast dragged in the entire empty
        // rural gap between them, producing a 148,022-edge graph that pushed the
        // odd-node matching step into OOM territory. Decompose into the corridor
        // the route actually travels and fetch only that, falling back to the
        // single bbox when the corridor wouldn't save enough to be worth the
        // extra requests (the common case: one compact selection).
        const regionPaths: [number, number][][] = [];
        // manualRoute/exitRoute/approachRoute are [lon, lat]; regions want [lat, lon].
        for (const path of [manualRoute, exitRoute, approachRoute, importedRoute]) {
            if (path && path.length > 0) regionPaths.push(path.map(p => [p[1], p[0]] as [number, number]));
        }
        const areaBboxes: BoundingBox[] = [];
        for (const box of selectionBoxes || []) {
            areaBboxes.push({ south: box.south - BUFFER, north: box.north + BUFFER, west: box.west - BUFFER, east: box.east + BUFFER });
        }
        for (const polygon of selectionPolygons) {
            const lats = polygon.map(p => p[0]);
            const lons = polygon.map(p => p[1]);
            areaBboxes.push({ south: Math.min(...lats) - BUFFER, north: Math.max(...lats) + BUFFER, west: Math.min(...lons) - BUFFER, east: Math.max(...lons) + BUFFER });
        }
        const regionPoints: [number, number][] = (selectedPoints || []).map((p: any) => [p.lat, p.lon] as [number, number]);
        // A point route starts at its first point, so a saved home start far away is never
        // visited; fetching a corridor out to it made a distant suggested route "too large".
        const homeIsUsed = hasDrawnArea || regionPoints.length === 0;
        if (homeIsUsed && persistentStart && typeof persistentStart.lat === 'number') regionPoints.push([persistentStart.lat, persistentStart.lon]);

        let regions: BoundingBox[];
        try {
            regions = buildFetchRegions({ areaBboxes, paths: regionPaths, points: regionPoints });
        } catch (err) {
            if (err instanceof FetchRegionTooLargeError) {
                console.warn(`${ts()} Selected area too large to rasterize:`, bufferedBbox);
                incrementMetric('cpp.too_large.area');
                return NextResponse.json({ error: 'Selected area is too large — zoom in or draw a smaller area and try again.' }, { status: 400 });
            }
            throw err;
        }
        const fullArea = bboxArea(bufferedBbox);
        const regionsArea = regions.reduce((sum, r) => sum + bboxArea(r), 0);
        // Only worth splitting when the corridor is meaningfully smaller than the
        // full rectangle; buildFetchRegions already caps the request count itself.
        let useRegions = regions.length > 1 && regionsArea < fullArea * 0.8;

        const reuseKey = StreetGraph.reuseKey
            ? StreetGraph.reuseKey(riddenFingerprint ?? polylineSetFingerprint(riddenRoads as [number, number][][] | undefined), routingOptions)
            : undefined;
        let graph = !useRegions && reuseKey && StreetGraph.findCachedGraphCovering
            ? StreetGraph.findCachedGraphCovering(bufferedBbox, reuseKey)
            : null;

        let osmData: OverpassResponse | null = null;
        if (!graph) {
            releaseMap = await acquireMapBudget(useRegions ? regionsArea : fullArea);
            try {
                if (useRegions) {
                    console.log(`${ts()} Fetching OSM data as ${regions.length} corridor regions (${regionsArea.toFixed(4)} sq deg vs ${fullArea.toFixed(4)} full rect).`);
                    osmData = await fetchOSMDataForRegions(regions);
                } else {
                    console.log(`${ts()} Fetching OSM data for buffered bbox:`, bufferedBbox);
                    osmData = await fetchOSMData(bufferedBbox);
                    if (isDenseView(osmData) && regions.length > 0 && regionsArea < fullArea) {
                        useRegions = true;
                        osmData = await fetchOSMDataForRegions(regions);
                    }
                }
            } catch (osmError: any) {
                return errorResponse(osmError, `${ts()} OSM fetch failed:`, 'Map data unavailable for this area. The routing servers may be temporarily overloaded — please try again in a moment.', 500, { degraded: true });
            }
            console.log(`${ts()} Fetched ${osmData.elements.length} elements.`);

            if (osmData.skippedTooLarge || isDenseView(osmData)) {
                console.warn(`${ts()} Selected area too large for a single request:`, bufferedBbox);
                incrementMetric('cpp.too_large.area');
                return NextResponse.json({ error: 'Selected area is too large — zoom in or draw a smaller area and try again.' }, { status: 400 });
            }

            if (osmData.elements.length === 0) {
                console.warn(`${ts()} OSM data is empty for bbox:`, bufferedBbox);
                return NextResponse.json({ error: 'Map data unavailable for this area. The routing servers may be temporarily overloaded — please try again in a moment.', degraded: true }, { status: 503 });
            }

            graph = await StreetGraph.getCachedGraphAsync(
                bufferedBbox,
                osmData,
                filterRiddenRoadsToBbox(riddenRoads as [number, number][][] | null | undefined, bufferedBbox),
                routingOptions,
                useRegions ? undefined : reuseKey,
            );
        }

        console.log(`${ts()} Solving Routing Problem...`);
        // Prefer an explicit clicked start; otherwise use the persistent start
        // point (a saved address, #30) so area/lasso routes begin at home.
        const startPoint = (selectedPoints && selectedPoints.length > 0)
            ? selectedPoints[0]
            : (persistentStart && typeof persistentStart.lat === 'number' ? persistentStart : undefined);

        // Use both rectangular boxes and polygons for routing
        const combinedSelections: Array<{ north: number; south: number; east: number; west: number }> = [...(selectionBoxes || [])];
        // combinedSelections only holds boxes — a lasso-only selection (polygons,
        // no boxes) must still count as "has an area" here, or hasPostAreaPoints
        // and the endPoint fallback below silently treat it as point-only routing.
        // That previously made endPoint default to the last REAL waypoint (the
        // point just before the lasso) whenever no post-area point existed yet,
        // sending the area's own coverage trail right back at its own entry point.
        const hasAreaSelection = combinedSelections.length > 0 || selectionPolygons.length > 0;

        // In mixed mode (manualRoute + selections), only pass endPoint when there are
        // genuine post-area waypoints. Approach-only waypoints must not trigger an exit bridge.
        const hasPostAreaPoints = hasAreaSelection
            && preAreaPointCount != null
            && (selectedPoints?.length ?? 0) > preAreaPointCount;
        const endPoint = hasPostAreaPoints
            ? selectedPoints![selectedPoints!.length - 1]
            : (hasAreaSelection ? undefined : selectedPoints?.[selectedPoints.length - 1]);
        const riddenPenalty = routingOptions?.riddenPenalty || 15; // Default to 15 if not specified
        // Bounding box elasticity (feet, from settings) lets required-edge inclusion reach
        // slightly beyond a drawn Area/Lasso box instead of stopping mid-edge at an
        // artificial boundary dead-end. 0 = previous behavior (no change).
        const boxElasticityFeet = routingOptions?.boxElasticity || 0;
        const boxElasticityMeters = boxElasticityFeet * 0.3048;
        const solveStart = Date.now();
        // Areas drawn at different times, with waypoints placed between them, are
        // ridden in that order. So is one area with somewhere to come from or go to: a single
        // point, or home, before it has no manual route to walk, and was left out (#377).
        // Areas on their own, or from a browser tab that predates draw order, are only swept.
        const anchors = areaAnchors as AreaAnchors | null | undefined;
        const ordered = !!anchors
            && anchors.boxes.length === (selectionBoxes?.length ?? 0)
            && anchors.polygons.length === selectionPolygons.length
            && (distinctAnchors(anchors).length > 1 || (hasAreaSelection && !!startPoint));
        let legs: AreaLeg[] = [];
        const riddenLegs = new Set<AreaLeg>();
        const circuit = importedRoute
            ? await graph.optimizeAlongPathAsync(importedRoute as [number, number][], detourToleranceM ?? 100, riddenPenalty)
            : ordered
            ? await graph.solveOrderedLegsAsync(
                legs = buildAreaLegs(selectedPoints ?? [], (manualSegments ?? []) as [number, number][][], selectionBoxes ?? [], selectionPolygons, anchors!, persistentStart && typeof persistentStart.lat === 'number' ? persistentStart : null),
                riddenPenalty, boxElasticityMeters, routingOptions?.pointRoutePenalty || undefined, riddenLegs,
            )
            : await (graph.solveCPPAsync
                ? graph.solveCPPAsync(startPoint, endPoint, manualRoute as [number, number][] | undefined, combinedSelections.length > 0 ? combinedSelections : null, exitRoute as [number, number][] | undefined, approachRoute as [number, number][] | undefined, false, riddenPenalty, selectionPolygons.length > 0 ? selectionPolygons : null, boxElasticityMeters)
                : graph.solveCPP(startPoint, endPoint, manualRoute as [number, number][] | undefined, combinedSelections.length > 0 ? combinedSelections : null, exitRoute as [number, number][] | undefined, approachRoute as [number, number][] | undefined, false, riddenPenalty, selectionPolygons.length > 0 ? selectionPolygons : null, boxElasticityMeters));
        const solveMs = Date.now() - solveStart;
        releaseMap?.();
        console.log(`${ts()} Generated circuit with ${circuit.length} points.`);

        // Every street in the area is ridden already (or it has none), and there is no point to ride to.
        if (circuit.length < 2 && hasAreaSelection && !importedRoute) {
            return NextResponse.json({ type: 'FeatureCollection', features: [], nothingToRide: true, degraded: false });
        }
        if (circuit.length === 0) {
            return NextResponse.json({ error: 'Failed to generate a valid route. The area might be disconnected or too complex.' }, { status: 500 });
        }

        const coords: [number, number][] = circuit.map(p => [p.lon, p.lat]);

        // Fetch elevation
        console.log(`${ts()} Fetching elevation data...`);
        let elevations: number[] = [];
        let sampledCoords: [number, number][] = coords;
        try {
            const result = await fetchElevationData(coords);
            elevations = result.elevations;
            sampledCoords = result.sampledCoords;
        } catch (e) {
            console.warn(`${ts()} Elevation fetch failed, using zero elevation:`, e);
            elevations = new Array(coords.length).fill(0);
        }

        const profile = calculateElevationProfile(sampledCoords, elevations);
        const lastPoint = profile[profile.length - 1];
        const totalDistance = lastPoint ? lastPoint.distance : 0;
        recordGeneratedRoute(
            routeKind(selectedPoints?.length ?? 0, selectionBoxes?.length ?? 0, selectionPolygons.length),
            (bufferedBbox.south + bufferedBbox.north) / 2, (bufferedBbox.west + bufferedBbox.east) / 2,
            totalDistance, solveMs,
        );

        // Interpolate sampled elevations back to full-resolution coords so that
        // the rendered polyline exactly matches the CPP circuit geometry
        // (which is what the dashed manualRoute line is also drawn from).
        // Previously we used sampledCoords as the rendered geometry, which
        // dropped shape points and caused the solid line to drift from the
        // dashed line on routes long enough to trigger downsampling.
        const fullElevations: number[] = (() => {
            if (sampledCoords.length === coords.length) return elevations;
            if (sampledCoords.length < 2) {
                return new Array(coords.length).fill(elevations[0] ?? 0);
            }
            const step = (coords.length - 1) / (sampledCoords.length - 1);
            const out = new Array<number>(coords.length);
            for (let i = 0; i < coords.length; i++) {
                const sIdx = i / step;
                const lo = Math.floor(sIdx);
                const hi = Math.min(lo + 1, sampledCoords.length - 1);
                const t = sIdx - lo;
                out[i] = elevations[lo] * (1 - t) + elevations[hi] * t;
            }
            return out;
        })();

        // Convert full-resolution circuit to GeoJSON LineString
        const geoJson = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    properties: {
                        totalDistance: totalDistance.toFixed(2),
                        elevationProfile: profile
                    },
                    geometry: {
                        type: 'LineString',
                        coordinates: coords.map((c, i) => {
                            // circuit and coords are 1:1 by index
                            const construction = circuit[i]?.hasConstruction ? 1 : 0;
                            const ele = fullElevations[i];
                            return [c[0], c[1], typeof ele === 'number' && Number.isFinite(ele) ? ele : 0, construction];
                        })
                    }
                }
            ]
        };

        const degraded = osmData ? osmData.elements.length === 0 : false;
        const lastAreaRidden = legs.length > 0 && riddenLegs.has(legs[legs.length - 1]);
        return NextResponse.json({ ...geoJson, degraded, ...(lastAreaRidden && { lastAreaRidden }) });
    } catch (error: any) {
        console.error('Error in generate route:', error);
        // Not flagged degraded — this catches routing/elevation/graph failures
        // downstream of the OSM fetch, which already handles its own errors above.
        // A generic crash here isn't an OSM outage and shouldn't be reported as one.
        return errorResponse(error, `${ts()} Generate failed:`, "Couldn't build a route here. Try again in a moment.");
    } finally {
        releaseMap?.();
    }
}

export const POST = withApiMetrics('POST', '/api/generate', withRateLimit('generate', handlePOST));
