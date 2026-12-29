import { withApiMetrics } from '@/lib/metrics';
import { withRateLimit } from '@/lib/rateLimit';
import { NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '@/lib/apiErrors';
import { fetchOSMData } from '@/lib/overpass';
import { StreetGraph, filterRiddenRoadsToBbox } from '@/lib/graph';
import { z } from 'zod';
import { LatLon, BBox, PolylineList, RiddenRoads, RoutingOptions, parseBody } from '@/lib/validation';
import { buildStepPathCoords, legalSnapEnds, sameEdgePath, stepFetchBbox } from '@/lib/stepPath';
import { RIDES_BODY_BYTES } from '@/lib/requestBody';
import { isDenseView, withMapBudget } from '@/lib/mapBudget';
import { polylineSetFingerprint } from '@/lib/riddenRoads';

const Body = z.object({
    point: LatLon,
    lastPoint: LatLon.optional().nullable(),
    bbox: BBox,
    manualRoute: PolylineList.optional().nullable(),
    riddenRoads: RiddenRoads.optional().nullable(),
    riddenFingerprint: z.string().max(64).optional(),
    routingOptions: RoutingOptions,
});

async function handlePOST(req: NextRequest) {
    try {
        const parsed = await parseBody(req, Body, RIDES_BODY_BYTES);
        if ('error' in parsed) return parsed.error;
        const { point, lastPoint, bbox, manualRoute, riddenRoads, riddenFingerprint, routingOptions } = parsed.data;

        const BUFFER = 0.01; // around the clicks when looking for an already-built graph
        const bufferedBbox = stepFetchBbox(point, lastPoint, bbox);

        // Use the cached graph for speed. We now apply penalties dynamically
        // during pathfinding instead of mutating the graph weights. A graph cached
        // for an earlier viewport is reused as long as it still spans both clicks.
        // Without the page's fingerprint, fall back to the (viewport-filtered) list itself.
        const reuseKey = StreetGraph.reuseKey(riddenFingerprint ?? polylineSetFingerprint(riddenRoads as [number, number][][] | undefined), routingOptions);
        const clicksArea = {
            south: Math.min(point.lat, lastPoint?.lat ?? point.lat) - BUFFER,
            west: Math.min(point.lon, lastPoint?.lon ?? point.lon) - BUFFER,
            north: Math.max(point.lat, lastPoint?.lat ?? point.lat) + BUFFER,
            east: Math.max(point.lon, lastPoint?.lon ?? point.lon) + BUFFER,
        };
        const loadGraph = async () => {
            // Checked again now there's room: an earlier click may have just built it.
            const built = StreetGraph.findCachedGraphCovering(clicksArea, reuseKey);
            if (built) return built;
            let area = bufferedBbox;
            let osmData = await fetchOSMData(area);
            if (isDenseView(osmData)) {
                area = stepFetchBbox(point, lastPoint, clicksArea);
                osmData = await fetchOSMData(area);
            }
            return StreetGraph.getCachedGraphAsync(area, osmData, filterRiddenRoadsToBbox(riddenRoads as [number, number][][] | undefined, area), routingOptions, reuseKey);
        };
        const graph = StreetGraph.findCachedGraphCovering(clicksArea, reuseKey) ?? await withMapBudget(bufferedBbox, loadGraph);

        // Get link IDs that should be penalized: already traversed in the current
        // session (avoid backtracking) and already ridden per Strava (prefer new
        // streets — point-to-point routing previously ignored ridden status entirely).
        // Deliberately separate from the area-mode riddenPenalty slider (default 15):
        // point-to-point has no bounded "required road" to fall back on like the CPP
        // solver does, so a strong penalty can drag the path into a large detour
        // chasing distant unridden streets instead of a sensible mostly-unridden route.
        let penalizedLinks: Map<string, number> | undefined;
        if (manualRoute && Array.isArray(manualRoute) && manualRoute.length > 0) {
            penalizedLinks = graph.getTraversalPenalties(manualRoute as [number, number][][], 5);
        }
        const pointRoutePenalty = routingOptions?.pointRoutePenalty || 4;
        const riddenPenalties = graph.buildRiddenPenaltyMap(pointRoutePenalty);
        if (riddenPenalties.size > 0) {
            penalizedLinks = penalizedLinks ?? new Map<string, number>();
            for (const [linkId, mult] of riddenPenalties) {
                penalizedLinks.set(linkId, (penalizedLinks.get(linkId) ?? 1) * mult);
            }
        }

        const snappedData = graph.findClosestPointOnEdge(point.lat, point.lon);
        if (!snappedData) {
            const nodeCount = graph.graph.getNodeCount();
            console.error(`[Step] Could not snap point (${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}). Graph has ${nodeCount} nodes — OSM data may be unavailable.`);
            return NextResponse.json({ error: `Could not snap point to road network (${nodeCount} nodes loaded). Overpass API may be unavailable — try again shortly.` }, { status: 404 });
        }

        let endSnap = snappedData;
        let pathCoords: [number, number][] = [];

        if (lastPoint) {
            const prevSnappedData = graph.findClosestPointOnEdge(lastPoint.lat, lastPoint.lon);
            if (prevSnappedData) {
                const hasLink = (a: string, b: string) => !!graph.graph.getLink(a, b);

                // Two clicks on the same block join directly instead of via its corners.
                const direct = sameEdgePath(prevSnappedData, snappedData, id => graph.graph.getNode(id)?.data, hasLink);
                if (direct) {
                    pathCoords = direct;
                } else {
                    let found = graph.findPathBetweenSnaps(prevSnappedData, snappedData, penalizedLinks);

                    // Fallback: the click's snap edge is disconnected from the start, so move
                    // the waypoint onto the closest street within ~550m that the start can reach.
                    if (!found) {
                        for (const startId of legalSnapEnds(prevSnappedData, hasLink).exits) {
                            const reachableSnap = graph.findClosestReachablePointOnEdge(startId, point.lat, point.lon, 10);
                            if (!reachableSnap) continue;
                            found = graph.findPathBetweenSnaps(prevSnappedData, reachableSnap, penalizedLinks);
                            if (found) { endSnap = reachableSnap; break; }
                        }
                    }

                    if (!found) {
                        console.warn(`[Step] No path found from edge ${prevSnappedData.u}-${prevSnappedData.v} to ${snappedData.u}-${snappedData.v} — graph may be disconnected here.`);
                    } else {
                        pathCoords = buildStepPathCoords(prevSnappedData, endSnap, found.startId, found.targetId, found.path, id => graph.graph.getNode(id)?.data);
                    }
                }
            }
        }

        return NextResponse.json({
            snappedPoint: { lat: endSnap.lat, lon: endSnap.lon },
            path: pathCoords
        });

    } catch (error: any) {
        return errorResponse(error, 'Step API error:', "Couldn't route to that point. Try again in a moment.");
    }
}

export const POST = withApiMetrics('POST', '/api/step', withRateLimit('step', handlePOST));
