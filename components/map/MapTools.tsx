'use client';

import React, { useEffect } from 'react';
import { Polyline, Marker, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';

const HOVER_ICON = L.divIcon({
    className: 'custom-hover-icon',
    html: `<div style="
        width: 18px;
        height: 18px;
        background: #F59E0B;
        border: 3px solid white;
        border-radius: 50%;
        box-shadow: 0 0 10px rgba(0,0,0,0.5);
        animation: pulseHover 1s infinite;
    "></div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10],
});

const GHOST_ICON = L.divIcon({
    className: '',
    html: '<div style="width:12px;height:12px;background:#3B82F6;border:2px solid white;border-radius:50%;box-shadow:0 0 4px rgba(0,0,0,0.4)"></div>',
    iconSize: [12, 12],
    iconAnchor: [6, 6],
});

export interface RouteDragLayerProps {
    manualRoute: [number, number][][];
    onRouteSegmentInsert?: (segmentIdx: number, point: { lat: number; lon: number }) => void;
    onDragStart?: () => void;
    onDragEnd?: () => void;
    isSelectionMode?: boolean;
    isEraserMode?: boolean;
    hideVisualLines?: boolean;
}

export function RouteDragLayer({
    manualRoute,
    onRouteSegmentInsert,
    onDragStart,
    onDragEnd,
    isSelectionMode,
    isEraserMode,
    hideVisualLines,
}: RouteDragLayerProps) {
    const map = useMap();
    const draggingRef = React.useRef<{ segmentIdx: number } | null>(null);
    const [draggingSegmentIdx, setDraggingSegmentIdx] = React.useState<number | null>(null);
    const [ghostPos, setGhostPos] = React.useState<{ lat: number; lon: number } | null>(null);

    React.useEffect(() => {
        const handleWindowMouseUp = () => {
            if (draggingRef.current) {
                draggingRef.current = null;
                map.dragging.enable();
                setDraggingSegmentIdx(null);
                setGhostPos(null);
                onDragEnd?.();
            }
        };
        window.addEventListener('mouseup', handleWindowMouseUp);
        return () => window.removeEventListener('mouseup', handleWindowMouseUp);
    }, [map, onDragEnd]);

    useMapEvents({
        mousemove(e) {
            if (draggingRef.current) setGhostPos({ lat: e.latlng.lat, lon: e.latlng.lng });
        },
        mouseup(e) {
            if (draggingRef.current) {
                const { segmentIdx } = draggingRef.current;
                draggingRef.current = null;
                map.dragging.enable();
                setDraggingSegmentIdx(null);
                setGhostPos(null);
                onDragEnd?.();
                onRouteSegmentInsert?.(segmentIdx, { lat: e.latlng.lat, lon: e.latlng.lng });
            }
        },
    });

    if (isSelectionMode || isEraserMode) return null;

    return (
        <>
            {manualRoute.map((seg, i) => {
                if (seg.length < 2) return null;
                const positions = seg.map(p => [p[1], p[0]] as [number, number]);
                const isBeingDragged = draggingSegmentIdx === i;
                return (
                    <React.Fragment key={`route-seg-${i}`}>
                        {!isBeingDragged && !hideVisualLines && (
                            <Polyline
                                positions={positions}
                                color="#EF4444"
                                weight={4}
                                dashArray="5, 10"
                                opacity={0.8}
                                interactive={false}
                            />
                        )}
                        <Polyline
                            positions={positions}
                            color="transparent"
                            weight={12}
                            opacity={0}
                            interactive={true}
                            className="route-segment-hitbox"
                            eventHandlers={{
                                mousedown: (e: L.LeafletMouseEvent) => {
                                    L.DomEvent.stopPropagation(e);
                                    draggingRef.current = { segmentIdx: i };
                                    map.dragging.disable();
                                    setDraggingSegmentIdx(i);
                                    setGhostPos({ lat: e.latlng.lat, lon: e.latlng.lng });
                                    onDragStart?.();
                                },
                            }}
                        />
                    </React.Fragment>
                );
            })}
            {ghostPos && (
                <Marker
                    position={[ghostPos.lat, ghostPos.lon]}
                    interactive={false}
                    icon={GHOST_ICON}
                />
            )}
        </>
    );
}

export function HoverMarker({ point }: { point: { lat: number; lon: number } | null }) {
    if (!point) return null;

    return (
        <Marker
            position={[point.lat, point.lon]}
            icon={HOVER_ICON}
            zIndexOffset={1000}
        />
    );
}

export const SelectionTool: React.FC<{
    onSelectionChange: (box: { north: number; south: number; east: number; west: number } | null) => void;
}> = ({ onSelectionChange }) => {
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onSelectionChange(null);
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [onSelectionChange]);

    return null;
};

function calculateBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const lat1Rad = lat1 * Math.PI / 180;
    const lat2Rad = lat2 * Math.PI / 180;

    const y = Math.sin(dLon) * Math.cos(lat2Rad);
    const x = Math.cos(lat1Rad) * Math.sin(lat2Rad) - Math.sin(lat1Rad) * Math.cos(lat2Rad) * Math.cos(dLon);

    const bearing = Math.atan2(y, x) * 180 / Math.PI;
    return (bearing + 360) % 360;
}

function findNearestJunctions(route: [number, number, number?, number?][], startIndex: number): [number, number] {
    const BEARING_THRESHOLD = 45;
    const MIN_SEGMENT_LENGTH = 3;

    let leftJunction = 0;
    let rightJunction = route.length - 1;

    for (let i = startIndex - 1; i >= MIN_SEGMENT_LENGTH; i--) {
        const prevBearing = calculateBearing(route[i - 1][1], route[i - 1][0], route[i][1], route[i][0]);
        const currBearing = calculateBearing(route[i][1], route[i][0], route[i + 1][1], route[i + 1][0]);
        const bearingChange = Math.abs(currBearing - prevBearing);
        const normalizedChange = Math.min(bearingChange, 360 - bearingChange);

        if (normalizedChange > BEARING_THRESHOLD) {
            leftJunction = i;
            break;
        }
    }

    for (let i = startIndex + 1; i < route.length - MIN_SEGMENT_LENGTH; i++) {
        const prevBearing = calculateBearing(route[i - 1][1], route[i - 1][0], route[i][1], route[i][0]);
        const currBearing = calculateBearing(route[i][1], route[i][0], route[i + 1][1], route[i + 1][0]);
        const bearingChange = Math.abs(currBearing - prevBearing);
        const normalizedChange = Math.min(bearingChange, 360 - bearingChange);

        if (normalizedChange > BEARING_THRESHOLD) {
            rightJunction = i;
            break;
        }
    }

    return [leftJunction, rightJunction];
}

export function RouteHoverTracker({
    route,
    onRouteHover,
}: {
    route: [number, number, number?, number?][];
    onRouteHover: (point: { lat: number; lon: number } | null) => void;
}) {
    const map = useMap();
    const lastRef = React.useRef<{ lat: number; lon: number } | null>(null);

    React.useEffect(() => {
        const clearHover = () => {
            if (lastRef.current !== null) {
                lastRef.current = null;
                onRouteHover(null);
            }
        };

        const handleMove = (e: L.LeafletMouseEvent) => {
            const cosLat = Math.cos(e.latlng.lat * Math.PI / 180);
            const cx = e.latlng.lng * cosLat;
            const cy = e.latlng.lat;
            let best: { lat: number; lon: number } | null = null;
            let bestD = Infinity;
            for (let i = 0; i < route.length - 1; i++) {
                const ax = route[i][0] * cosLat, ay = route[i][1];
                const bx = route[i + 1][0] * cosLat, by = route[i + 1][1];
                const dx = bx - ax, dy = by - ay;
                const lenSq = dx * dx + dy * dy;
                let t = lenSq === 0 ? 0 : ((cx - ax) * dx + (cy - ay) * dy) / lenSq;
                t = Math.max(0, Math.min(1, t));
                const px = ax + t * dx, py = ay + t * dy;
                const ddx = cx - px, ddy = cy - py;
                const d = ddx * ddx + ddy * ddy;
                if (d < bestD) { bestD = d; best = { lat: py, lon: px / cosLat }; }
            }
            if (!best) return;

            const routePx = map.latLngToContainerPoint(L.latLng(best.lat, best.lon));
            const cursorPx = map.latLngToContainerPoint(e.latlng);
            if (routePx.distanceTo(cursorPx) > 20) {
                clearHover();
                return;
            }
            const last = lastRef.current;
            if (!last || Math.abs(last.lat - best.lat) > 1e-6 || Math.abs(last.lon - best.lon) > 1e-6) {
                lastRef.current = best;
                onRouteHover(best);
            }
        };

        map.on('mousemove', handleMove);
        map.on('mouseout', clearHover);
        return () => {
            map.off('mousemove', handleMove);
            map.off('mouseout', clearHover);
            clearHover();
        };
    }, [map, route, onRouteHover]);

    return null;
}

export function EraserTool({
    route,
    onRouteUpdate,
}: {
    route: [number, number, number?, number?][];
    onRouteUpdate?: (route: [number, number, number?, number?][] | null) => void;
}) {
    const map = useMap();

    React.useEffect(() => {
        if (!route || !onRouteUpdate) return;

        const handleClick = (e: L.LeafletMouseEvent) => {
            const clickPoint = e.latlng;

            let closestIndex = 0;
            let minDistance = Infinity;

            route.forEach((p, idx) => {
                const pointLatLng = L.latLng(p[1], p[0]);
                const dist = clickPoint.distanceTo(pointLatLng);
                if (dist < minDistance) {
                    minDistance = dist;
                    closestIndex = idx;
                }
            });

            const clickPointPx = map.latLngToContainerPoint(clickPoint);
            const routePointPx = map.latLngToContainerPoint(L.latLng(route[closestIndex][1], route[closestIndex][0]));
            const pixelDist = clickPointPx.distanceTo(routePointPx);

            if (pixelDist > 50) return;

            const [leftJunction, rightJunction] = findNearestJunctions(route, closestIndex);

            const newRoute = [
                ...route.slice(0, leftJunction + 1),
                ...route.slice(rightJunction),
            ];

            onRouteUpdate(newRoute.length > 1 ? newRoute : null);
        };

        map.on('click', handleClick);

        const container = map.getContainer();
        container.style.cursor = 'url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'24\' height=\'24\' viewBox=\'0 0 24 24\'><path fill=\'%23dc2626\' stroke=\'white\' stroke-width=\'1\' d=\'M13 3l3.293 3.293-7 7 1.414 1.414 7-7L21 11V3z\'/><path fill=\'%23dc2626\' stroke=\'white\' stroke-width=\'1\' d=\'M19 14l-4.5 6.5-2.5-2.5-5.5 5.5H3l6.5-6.5-2.5-2.5L13 8z\'/></svg>") 12 12, auto';

        return () => {
            map.off('click', handleClick);
            container.style.cursor = '';
        };
    }, [map, route, onRouteUpdate]);

    return null;
}
