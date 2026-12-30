'use client';

import { DEFAULT_AVOID_STRENGTH, DEFAULT_PREFER_STRENGTH } from '@/lib/markedRoadStrength';
import { joinContiguousSegments } from '@/lib/joinContiguousSegments';
import dynamic from 'next/dynamic';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { signIn } from 'next-auth/react';
import { Loader2, Undo2, Redo2, Settings2, ChevronDown, Eraser, Settings, BarChart3, Home as HomeIcon, X, Menu, MoreVertical, Download, Sparkles, ThumbsUp, Bike, Footprints } from 'lucide-react';
import { AccountButton } from '@/components/AccountButton';
import { shouldShowStatsButton } from '@/lib/stats';
import { boundsOf, placeSuggestedRoute, suggestTargetMessage } from '@/lib/suggestRoute';
import { preloadAfter } from '@/lib/deferredPreload';
import { useDelayedFlag } from '@/lib/useDelayedFlag';
import { ROAD_ENCODING, decodeRoads, encodeRoadsInBbox } from '@/lib/roadEncoding';
import { ThemeToggle } from '@/components/ThemeToggle';
import { RwgpsHeaderButton } from '@/components/RwgpsHeaderButton';
import { SwitchRow } from '@/components/SwitchRow';
import { StravaCreditToggle } from '@/components/StravaCreditToggle';
import { MaintenanceNotice } from '@/components/MaintenanceNotice';

const ErrorDialog = dynamic(() => import('@/components/ErrorDialog').then(m => m.ErrorDialog), { ssr: false });
const AreaRiddenDialog = dynamic(() => import('@/components/AreaRiddenDialog').then(m => m.AreaRiddenDialog), { ssr: false });
const GarminSettingsDialog = dynamic(() => import('@/components/GarminSettingsDialog').then(m => m.GarminSettingsDialog), { ssr: false });
const RwgpsSettingsDialog = dynamic(() => import('@/components/RwgpsSettingsDialog').then(m => m.RwgpsSettingsDialog), { ssr: false });
const RouteNameDialog = dynamic(() => import('@/components/RouteNameDialog').then(m => m.RouteNameDialog), { ssr: false });
const RwgpsSuccessDialog = dynamic(() => import('@/components/RwgpsSuccessDialog').then(m => m.RwgpsSuccessDialog), { ssr: false });
const HowToDialog = dynamic(() => import('@/components/HowToDialog').then(m => m.HowToDialog), { ssr: false });
const ExportTipsDialog = dynamic(() => import('@/components/ExportTipsDialog').then(m => m.ExportTipsDialog), { ssr: false });
const RwgpsLibraryDialog = dynamic(() => import('@/components/RwgpsLibraryDialog').then(m => m.RwgpsLibraryDialog), { ssr: false });
const RwgpsSaveConfirmDialog = dynamic(() => import('@/components/RwgpsSaveConfirmDialog').then(m => m.RwgpsSaveConfirmDialog), { ssr: false });
const DeleteAccountDialog = dynamic(() => import('@/components/DeleteAccountDialog').then(m => m.DeleteAccountDialog), { ssr: false });
const DetourToleranceDialog = dynamic(() => import('@/components/DetourToleranceDialog').then(m => m.DetourToleranceDialog), { ssr: false });
import { useUnits } from '@/components/UnitsContext';
import { elevationFromFeet, elevationUnit } from '@/lib/units';
import { homeToPrepend, isCoordinateLabel } from '@/lib/startFromHome';
import { getCachedRoads, setCachedRoads, getCachedPrecomputedRoads, setCachedPrecomputedRoads, rideCacheKey } from '@/lib/stravaCache';
import { loadRides, type FreshRides, type Rides } from '@/lib/rideLoading';
import { useOfflineAwareSession } from '@/lib/useOfflineAwareSession';
import { ROUTING_OPTIONS_KEY, START_POINT_KEY, signOutAndClear } from '@/lib/accountData';
import { getAffectedSegmentIndices, applyMovedPoint, insertWaypointAtSegment, removeWaypoint, setSegment, Waypoint, loopTwinIndex } from '@/lib/pointMove';
import { RouteSnapshot, undo, redo, pushSnapshot, shouldAddComputedEndpoint, dropStaleComputedEndpoint } from '@/lib/routeHistory';
import { NO_ANCHORS, firstAnchor, lastAnchor, segmentCrossesArea, shiftAnchorsForDelete, shiftAnchorsForInsert, walk, type AreaAnchors } from '@/lib/areaLegs';
import { polylineSetFingerprint } from '@/lib/riddenRoads';

import type { MapProps } from '@/components/Map';

const Map = dynamic<MapProps>(() => import('@/components/Map'), {
    ssr: false,
    loading: () => <div className="flex-1 bg-gray-100 flex items-center justify-center">Loading map...</div>
});

// Both pull in the charting library, the largest chunk, so they load after the page instead of before it (#182).
const loadStatsDialog = () => import('@/components/StatsDialog');
const loadElevationProfile = () => import('@/components/ElevationProfile');
const StatsDialog = dynamic(() => loadStatsDialog().then(m => m.StatsDialog), { ssr: false });
const ElevationProfile = dynamic(() => loadElevationProfile().then(m => m.ElevationProfile), { ssr: false });
const CHART_PRELOAD_DELAY_MS = 5000;
const RIDDEN_MATCHING_NOTICE_DELAY_MS = 3000;

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? '';
import { haversineM, toSemicircles } from '@/lib/geometry';
import { shareOrDownloadGpx } from '@/lib/gpxShare';
import { buildGpxCourse } from '@/lib/gpx';
import { missingTiles as missingRoadTiles, bboxForTiles as roadBboxForTiles, tileKey as roadTileKey } from '@/lib/roadTiles';
import { missingTiles as missingRiddenTiles, bboxForTiles as riddenBboxForTiles, expandBBox, flattenRiddenTiles, type RiddenTileRoads } from '@/lib/roadTiles';
import { calculateElevationGainLoss, densifyElevationProfile } from '@/lib/elevation';
import { listKeyAction } from '@/lib/listNavigation';
import { useMarkedRoadsSync } from '@/lib/useMarkedRoadsSync';
import { reportClientError } from '@/lib/clientErrors';

const RIDDEN_PREFETCH_FRACTION = 0.5;

const mapCenter = (b: { south: number; north: number; west: number; east: number } | null) =>
    b ? { lat: (b.south + b.north) / 2, lon: (b.west + b.east) / 2 } : undefined;

export default function Home() {
    const { data: session, status: sessionStatus } = useOfflineAwareSession();
    const [bbox, setBbox] = useState<{ south: number; west: number; north: number; east: number } | null>(null);
    const [route, setRoute] = useState<[number, number, number?, number?][] | null>(null);
    const [elevationData, setElevationData] = useState<any[] | null>(null);
    const [totalDistance, setTotalDistance] = useState<string | null>(null);
    const [hoveredPoint, setHoveredPoint] = useState<{ lat: number; lon: number } | null>(null);
    const [routeHoverPoint, setRouteHoverPoint] = useState<{ lat: number; lon: number } | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<{ message: string; trace?: string } | null>(null);
    const [serviceWarning, setServiceWarning] = useState(false);
    const [stravaRoads, setStravaRoads] = useState<[number, number][][] | null>(null);
    const [precomputedRidden, setPrecomputedRidden] = useState<[number, number][][] | null>(null);
    const [matchedRiddenTiles, setMatchedRiddenTiles] = useState<Set<string>>(() => new Set());
    const [stravaElevations, setStravaElevations] = useState<number[]>([]);
    const [stravaTypes, setStravaTypes] = useState<string[]>([]);
    const [isStravaLoading, setIsStravaLoading] = useState(false);
    // Tracks the *separate*, slower server-side "ridden roads" precomputation
    // (below) that actually draws the ridden-road overlay -- distinct from
    // isStravaLoading, which only covers the quick raw-activity-list fetch and
    // clears well before this finishes on a first connect with real history.
    const [isRiddenComputing, setIsRiddenComputing] = useState(false);
    // Small pans match in well under a second; only announce matching that's actually taking a while (#183).
    const showRiddenMatchingNotice = useDelayedFlag(isRiddenComputing, RIDDEN_MATCHING_NOTICE_DELAY_MS);
    const [selectedPoints, setSelectedPoints] = useState<{ lat: number; lon: number; id: string }[]>([]);
    const [manualRoute, setManualRoute] = useState<[number, number][][]>([]);
    const [history, setHistory] = useState<RouteSnapshot[]>([]);
    const [historyIndex, setHistoryIndex] = useState(-1);
    const [routingOptions, setRoutingOptions] = useState<{
        avoidGravel: boolean;
        avoidHighways: boolean;
        avoidTrails: boolean;
        riddenPenalty: number;
        boxElasticity: number;
        pointRoutePenalty: number;
        startFromHome: boolean;
        avoidedRoads: [number, number][][];
        preferredRoads: [number, number][][];
        avoidStrength: number;
        preferStrength: number;
    }>({
        avoidGravel: false,
        avoidHighways: false,
        avoidTrails: false,
        riddenPenalty: 15,
        boxElasticity: 0,
        pointRoutePenalty: 4,
        startFromHome: false,
        // User-marked "avoid" roads (#45): raw coordinate polylines of roads the
        // user has clicked to mark, persisted per-browser and sent alongside the
        // other routing options so the server can heavily penalize them.
        avoidedRoads: [],
        // User-marked preferred roads (#46): routing favours them.
        preferredRoads: [],
        avoidStrength: DEFAULT_AVOID_STRENGTH,
        preferStrength: DEFAULT_PREFER_STRENGTH
    });
    // Persist routing options (avoid gravel/highways/trails, penalties) across
    // reloads -- these previously silently reset to defaults on every page load
    // (this component server-renders once, so localStorage can't be read in the
    // initial useState — read it here, client-only, after mount instead), so a
    // toggle a user believed was still on (e.g. "avoid gravel") could silently be
    // off for a later route generation without any indication.
    // Guards a real bug (not just a StrictMode artifact): on mount, this effect
    // and the load effect below both fire in the same pass, but this one runs
    // with the *default* state (the load effect's setState hasn't landed yet),
    // so without this guard it immediately overwrites localStorage with defaults
    // -- clobbering anything genuinely persisted (e.g. avoidedRoads) a split
    // second before the load effect could apply it. Skip exactly the first run;
    // the load effect's setState (if any) triggers the next run, which then
    // saves the correct merged value.
    const routingOptionsFirstSaveRef = useRef(true);
    useEffect(() => {
        try {
            const saved = localStorage.getItem(ROUTING_OPTIONS_KEY);
            if (saved) setRoutingOptions(prev => ({ ...prev, ...JSON.parse(saved) }));
        } catch { /* ignore malformed storage */ }
    }, []);
    useEffect(() => {
        if (routingOptionsFirstSaveRef.current) { routingOptionsFirstSaveRef.current = false; return; }
        try { localStorage.setItem(ROUTING_OPTIONS_KEY, JSON.stringify(routingOptions)); } catch { /* ignore */ }
    }, [routingOptions]);
    const setAvoidedRoads = useCallback((avoidedRoads: [number, number][][]) => setRoutingOptions(ro => ({ ...ro, avoidedRoads })), []);
    useMarkedRoadsSync('/api/avoided-roads', sessionStatus, routingOptions.avoidedRoads, setAvoidedRoads);
    const setPreferredRoads = useCallback((preferredRoads: [number, number][][]) => setRoutingOptions(ro => ({ ...ro, preferredRoads })), []);
    useMarkedRoadsSync('/api/preferred-roads', sessionStatus, routingOptions.preferredRoads, setPreferredRoads);
    const [showOptions, setShowOptions] = useState(false);
    const [showMobileMenu, setShowMobileMenu] = useState(false);
    const [showMobileExport, setShowMobileExport] = useState(false);
    const [allRoads, setAllRoads] = useState<[number, number][][]>([]);
    const [isSelectionMode, setIsSelectionMode] = useState(false);
    const [isLassoMode, setIsLassoMode] = useState(false);
    const [modeHint, setModeHint] = useState<string | null>(null);
    const [selectionBoxes, setSelectionBoxes] = useState<{ north: number; south: number; east: number; west: number }[]>([]);
    const [selectionPolygons, setSelectionPolygons] = useState<[number, number][][]>([]);
    const [startPoint, setStartPoint] = useState<{ lat: number; lon: number; label: string } | null>(null);
    const startPointRef = useRef<{ lat: number; lon: number } | null>(null);
    const [addressInput, setAddressInput] = useState('');
    const [addressLoading, setAddressLoading] = useState(false);
    const [addressResults, setAddressResults] = useState<{ lat: number; lon: number; label: string }[]>([]);
    const [addressActiveIndex, setAddressActiveIndex] = useState(-1);
    const [pickingStart, setPickingStart] = useState(false);
    const pickingStartRef = useRef(false);
    const [showHowTo, setShowHowTo] = useState(false);

    // First-run walkthrough (#20): auto-open once, then remember it was seen.
    useEffect(() => {
        try { if (!localStorage.getItem('streetsweep_seen_tutorial')) setShowHowTo(true); } catch { /* ignore */ }
    }, []);
    const closeHowTo = useCallback(() => {
        setShowHowTo(false);
        try { localStorage.setItem('streetsweep_seen_tutorial', '1'); } catch { /* ignore */ }
    }, []);
    const [isEraserMode, setIsEraserMode] = useState(false);
    // Marking roads on the map to avoid (#45) or prefer (#46); both share the draft below.
    const [markMode, setMarkMode] = useState<'avoid' | 'prefer' | null>(null);
    const isMarkingRoads = markMode !== null;
    const [isAvoidEraserMode, setIsAvoidEraserMode] = useState(false);

    // Cycling vs running (#88): filters which Strava activity types count as
    // "ridden" everywhere (map overlay, coverage stats, routing penalty).
    // Prompted once on first run, then persisted; changeable later from
    // Preferences.
    const { units, setUnits } = useUnits();

    const [chartsPreloaded, setChartsPreloaded] = useState(false);
    useEffect(() => preloadAfter(CHART_PRELOAD_DELAY_MS, [loadStatsDialog, loadElevationProfile], () => setChartsPreloaded(true)), []);
    const ACTIVITY_MODE_KEY = 'activity_mode';
    const [activityMode, setActivityMode] = useState<'cycling' | 'running'>('cycling');
    const [showActivityModePrompt, setShowActivityModePrompt] = useState(false);
    useEffect(() => {
        try {
            const saved = localStorage.getItem(ACTIVITY_MODE_KEY);
            if (saved === 'cycling' || saved === 'running') {
                setActivityMode(saved);
            } else {
                setShowActivityModePrompt(true);
            }
        } catch { /* ignore */ }
    }, []);
    const chooseActivityMode = useCallback((mode: 'cycling' | 'running') => {
        setActivityMode(mode);
        setShowActivityModePrompt(false);
        try { localStorage.setItem(ACTIVITY_MODE_KEY, mode); } catch { /* ignore */ }
    }, []);

    const [stravaCredentials, setStravaCredentials] = useState<any>(undefined);
    // Session-signed-in users have no refreshToken on the client at all (it
    // never leaves the server, see lib/serverStravaCredentials.ts) -- their
    // "connected" state is marked by this sentinel instead.
    const hasStravaCreds = (c: any) => !!(c?.refreshToken || c?.sessionLinked);
    const [stravaError, setStravaError] = useState<string | null>(null);
    const [stravaRefreshKey, setStravaRefreshKey] = useState(0);
    const [showStats, setShowStats] = useState(false);
    const [showGarminSettings, setShowGarminSettings] = useState(false);
    const [garminCredentials, setGarminCredentials] = useState<any>(undefined);
    const [isGarminUploading, setIsGarminUploading] = useState(false);
    const [showRwgpsSettings, setShowRwgpsSettings] = useState(false);
    const [rwgpsConnected, setRwgpsConnected] = useState(false);
    const pendingRwgpsPromptRef = useRef(false);
    const [isRwgpsUploading, setIsRwgpsUploading] = useState(false);
    const [showRouteNameDialog, setShowRouteNameDialog] = useState(false);
    const [rwgpsUploadResult, setRwgpsUploadResult] = useState<{ routeUrl: string } | null>(null);
    const [showExportTips, setShowExportTips] = useState(false);
    const pendingExportTargetRef = useRef<'garmin' | 'rwgps' | null>(null);
    const pendingRwgpsSaveNameRef = useRef<string | null>(null);
    const [showRwgpsLibrary, setShowRwgpsLibrary] = useState(false);
    const [isLoadingRwgpsRoute, setIsLoadingRwgpsRoute] = useState(false);
    const [rwgpsSourceRouteId, setRwgpsSourceRouteId] = useState<number | null>(null);
    const [showRwgpsSaveConfirm, setShowRwgpsSaveConfirm] = useState(false);
    const [showDeleteAccount, setShowDeleteAccount] = useState(false);
    const RWGPS_HIDE_RECREATE_WARNING_KEY = 'rwgps_hide_recreate_warning';
    const [routeName, setRouteName] = useState('StreetSweep Route');
    const [isImporting, setIsImporting] = useState(false);
    const [isSuggesting, setIsSuggesting] = useState(false);
    const [pickingSuggestStart, setPickingSuggestStart] = useState(false);
    const [suggestNote, setSuggestNote] = useState<string | null>(null);
    const [suggestTarget, setSuggestTarget] = useState<{ distanceM: number; elevationGainM: number } | null>(null);
    const [suggestStart, setSuggestStart] = useState<{ lat: number; lon: number } | null>(null);
    const [fitBoundsRequest, setFitBoundsRequest] = useState<{ south: number; west: number; north: number; east: number } | null>(null);
    const [isImportedRoute, setIsImportedRoute] = useState(false);
    const importFileRef = useRef<HTMLInputElement>(null);
    const isImportedRouteRef = useRef(false);
    // The imported route's full track (#35): what Regenerate optimizes, and the faint
    // overlay once it has.
    const importedTrackRef = useRef<[number, number][] | null>(null);
    const [importedOverlay, setImportedOverlay] = useState<[number, number][] | null>(null);
    const [showDetourDialog, setShowDetourDialog] = useState(false);
    const [detourToleranceM, setDetourToleranceM] = useState(100);
    const [activeSteps, setActiveSteps] = useState(0);
    const [isAutoGenerating, setIsAutoGenerating] = useState(false);
    const clickChainRef = useRef<Promise<void>>(Promise.resolve());
    // True while the route is a suggestion as placed: moving its start/finish then plans a
    // new loop from there (#236). Any other edit makes it an ordinary route again.
    const suggestionActiveRef = useRef(false);
    const suggestRouteRef = useRef<(start: { lat: number; lon: number }) => void>(() => {});
    const generateAbortControllerRef = useRef<AbortController | null>(null);
    // Bumped when undo, Start Over or an import replaces the whole route, so answers still
    // on their way for the old one are dropped instead of writing into the new one.
    const editEpochRef = useRef(0);
    const activeStepsRef = useRef(0);
    useEffect(() => { activeStepsRef.current = activeSteps; }, [activeSteps]);
    const cancelPendingEdits = useCallback(() => {
        editEpochRef.current++;
        clickChainRef.current = Promise.resolve();
        activeStepsRef.current = 0;
        setActiveSteps(0);
        generateAbortControllerRef.current?.abort();
        generateAbortControllerRef.current = null;
        setLoading(false);
        setIsAutoGenerating(false);
    }, []);
    // One point and no area is nothing to ride, so the last route must not stay on screen.
    const clearRouteIfNothingToRide = useCallback(() => {
        if (pointsRef.current.length >= 2 || selectionBoxesRef.current.length > 0 || selectionPolygonsRef.current.length > 0) return;
        setRoute(null);
        setElevationData(null);
        setTotalDistance(null);
    }, []);
    const roadsAbortControllerRef = useRef<AbortController | null>(null);
    const fetchedRoadTilesRef = useRef<Set<string>>(new Set());
    const roadTileCacheRef = useRef<[number, number][][]>([]);
    const fetchedRiddenTilesRef = useRef<Set<string>>(new Set());
    const riddenTileCacheRef = useRef<RiddenTileRoads>({});
    const riddenAbortControllerRef = useRef<AbortController | null>(null);
    const pointsRef = useRef<{ lat: number; lon: number; id: string; status?: 'pending' | 'snapped'; computed?: boolean }[]>([]);
    const manualRouteRef = useRef<[number, number][][]>([]);
    const historyRef = useRef<RouteSnapshot[]>([]);
    const selectionBoxesRef = useRef<{ north: number; south: number; east: number; west: number }[]>([]);
    const selectionPolygonsRef = useRef<[number, number][][]>([]);
    // How many waypoints existed when each area was drawn, which fixes the order
    // points and areas are ridden in (#52). preAreaPointCount is the first of them.
    const areaAnchorsRef = useRef<AreaAnchors>(NO_ANCHORS);
    const [preAreaPointCount, setPreAreaPointCount] = useState<number | null>(null);
    const setAreaAnchors = useCallback((anchors: AreaAnchors) => {
        areaAnchorsRef.current = anchors;
        setPreAreaPointCount(firstAnchor(anchors));
    }, []);
    const historyIndexRef = useRef(-1);
    const bboxRef = useRef<{ south: number; west: number; north: number; east: number } | null>(null);
    const stravaRoadsRef = useRef<[number, number][][] | null>(null);
    const riddenFingerprintRef = useRef(polylineSetFingerprint(null));
    const routingOptionsRef = useRef(routingOptions);

    // Keep refs in sync with state for use in stable callbacks
    useEffect(() => {
        bboxRef.current = bbox;
    }, [bbox]);

    // stravaRoadsRef feeds every server request's "riddenRoads" -- the raw
    // per-activity polylines the server matches against street edges at request
    // time (checkIfRidden). The map's own visual "ridden" overlay is actually a
    // combination of that same raw data AND precomputedRidden, a server-side,
    // already-snapped-to-street-graph dataset that's more accurate (it's matched
    // once, server-side, against the full graph, not per-request against
    // whatever's in the current viewport's bbox). Without precomputedRidden here
    // too, a street the overlay correctly shows as ridden could still fail the
    // request-time proximity check and get treated as unridden -- routing (and
    // required-edge selection for a lasso/box) would then cover streets the user
    // has actually already ridden.
    useEffect(() => {
        stravaRoadsRef.current = precomputedRidden && precomputedRidden.length > 0
            ? [...(stravaRoads ?? []), ...precomputedRidden]
            : stravaRoads;
        // Fingerprint only the Strava activities: precomputedRidden is loaded per map
        // tile as the user pans, so including it would change the fingerprint (and
        // defeat the server's step-graph reuse) on nearly every pan.
        riddenFingerprintRef.current = polylineSetFingerprint(stravaRoads);
    }, [stravaRoads, precomputedRidden]);

    useEffect(() => {
        selectionBoxesRef.current = selectionBoxes;
    }, [selectionBoxes]);

    useEffect(() => {
        selectionPolygonsRef.current = selectionPolygons;
    }, [selectionPolygons]);

    // Persistent start point (#30): load once, keep a ref in sync. Deliberately does NOT
    // set bbox here — geolocation (see GeolocateOnMount in Map.tsx) is the initial-view
    // source of truth and always takes priority, falling back to this saved point only if
    // geolocation itself fails. Setting bbox here too would race geolocation and briefly
    // paint (and fetch ridden-roads data for) the saved point's area regardless.
    useEffect(() => {
        try {
            const saved = localStorage.getItem(START_POINT_KEY);
            if (saved) {
                const p = JSON.parse(saved);
                if (typeof p?.lat === 'number' && typeof p?.lon === 'number') {
                    setStartPoint(p);
                }
            }
        } catch { /* ignore malformed storage */ }
    }, []);
    useEffect(() => {
        startPointRef.current = startPoint ? { lat: startPoint.lat, lon: startPoint.lon } : null;
    }, [startPoint]);

    useEffect(() => {
        if (!startPoint || !isCoordinateLabel(startPoint.label)) return;
        let cancelled = false;
        fetch('/api/geocode', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lat: startPoint.lat, lon: startPoint.lon }),
        })
            .then(r => r.json())
            .then(({ label }: { label?: string | null }) => {
                if (cancelled || !label) return;
                const named = { ...startPoint, label };
                setStartPoint(named);
                try { localStorage.setItem(START_POINT_KEY, JSON.stringify(named)); } catch { /* ignore */ }
            })
            .catch(() => { /* keep the coordinates as the label */ });
        return () => { cancelled = true; };
    }, [startPoint]);

    const chooseStart = useCallback((p: { lat: number; lon: number; label: string }) => {
        setStartPoint(p);
        localStorage.setItem(START_POINT_KEY, JSON.stringify(p));
        setBbox({ south: p.lat - 0.008, north: p.lat + 0.008, west: p.lon - 0.008, east: p.lon + 0.008 });
        setAddressInput('');
        setAddressResults([]);
    }, []);

    // Debounced address autocomplete (#53): fetch candidate matches as the user types,
    // nearest the map's centre first. Superseded keystrokes abort their request so
    // the server doesn't spend Nominatim slots on them.
    useEffect(() => {
        const q = addressInput.trim();
        if (q.length < 3) { setAddressResults([]); return; }
        let cancelled = false;
        const controller = new AbortController();
        setAddressLoading(true);
        const t = setTimeout(async () => {
            try {
                const res = await fetch('/api/geocode', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ address: q, limit: 5, near: mapCenter(bboxRef.current) }),
                    signal: controller.signal,
                });
                const data = await res.json();
                if (!cancelled) {
                    setAddressResults(Array.isArray(data.results) ? data.results : []);
                    setAddressActiveIndex(-1);
                }
            } catch {
                if (!cancelled) setAddressResults([]);
            } finally {
                if (!cancelled) setAddressLoading(false);
            }
        }, 350);
        return () => { cancelled = true; controller.abort(); clearTimeout(t); setAddressLoading(false); };
    }, [addressInput]);

    // "Pick on map": the next map click sets the start point instead of a waypoint.
    const handleStartPick = useCallback((lat: number, lon: number) => {
        chooseStart({ lat, lon, label: `${lat.toFixed(5)}, ${lon.toFixed(5)}` });
        setPickingStart(false);
    }, [chooseStart]);

    useEffect(() => { pickingStartRef.current = pickingStart; }, [pickingStart]);

    const clearStartPoint = useCallback(() => {
        setStartPoint(null);
        localStorage.removeItem(START_POINT_KEY);
    }, []);

    useEffect(() => {
        routingOptionsRef.current = routingOptions;
    }, [routingOptions]);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const tag = (e.target as HTMLElement)?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return;
            if (e.key === 'p') { setIsSelectionMode(false); setIsLassoMode(false); }
            if (e.key === 'a') { setIsSelectionMode(true); setIsLassoMode(false); }
            if (e.key === 'l') { setIsLassoMode(true); setIsSelectionMode(false); }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, []);

    useEffect(() => {
        // Strava is connected by signing in (#126); drop any token an earlier
        // "Connect Strava" left in this browser.
        localStorage.removeItem('strava_settings');
        setStravaCredentials({});

        const savedGarminEmail = localStorage.getItem('garmin_email');
        setGarminCredentials(savedGarminEmail ? { email: savedGarminEmail } : {});

        // The token now lives server-side (#194); drop any copy an older version left here.
        localStorage.removeItem('rwgps_settings');

        const pendingRwgpsRoute = sessionStorage.getItem('rwgps_pending_route');
        if (pendingRwgpsRoute) {
            sessionStorage.removeItem('rwgps_pending_route');
            const { route: pendingRoute, name: pendingName } = JSON.parse(pendingRwgpsRoute);
            setRoute(pendingRoute);
            if (pendingName) setRouteName(pendingName);
            pendingRwgpsPromptRef.current = true;
        }
    }, []);

    // Signing in with Strava is how Strava gets connected (#126): the sign-in
    // granted activity access (lib/auth.ts), and the server resolves the token
    // from the session, so the client only carries a `sessionLinked` marker.
    // Runs once per distinct athleteId and reverses itself on sign-out.
    useEffect(() => {
        if (sessionStatus !== 'authenticated') {
            setRwgpsConnected(false);
            return;
        }
        fetch('/api/rwgps/status')
            .then(res => res.json())
            .then(({ connected }) => {
                setRwgpsConnected(!!connected);
                if (connected && pendingRwgpsPromptRef.current) setShowRouteNameDialog(true);
                pendingRwgpsPromptRef.current = false;
            })
            .catch(() => setRwgpsConnected(false));
    }, [sessionStatus]);

    const syncedAthleteIdRef = useRef<string | null>(null);
    useEffect(() => {
        const user = session?.user as { athleteId?: string; stravaConnected?: boolean } | undefined;
        const athleteId = user?.athleteId;
        if (athleteId) {
            if (syncedAthleteIdRef.current === athleteId) return;
            syncedAthleteIdRef.current = athleteId;
            if (typeof user?.stravaConnected === 'boolean') {
                if (user.stravaConnected) setStravaCredentials({ sessionLinked: true, athleteId });
                return;
            }
            (async () => {
                try {
                    const res = await fetch('/api/auth/strava-credentials');
                    if (!res.ok) return;
                    const { connected } = await res.json();
                    if (!connected) return;
                    setStravaCredentials({ sessionLinked: true, athleteId });
                } catch { /* ignore -- falls back to whatever stravaCredentials already had */ }
            })();
        } else if (syncedAthleteIdRef.current) {
            syncedAthleteIdRef.current = null;
            setStravaCredentials({});
            setStravaRoads(null);
            setStravaElevations([]);
            setStravaTypes([]);
        }
    }, [session]);

    useEffect(() => {
        // Don't fetch until we've at least tried to load from localStorage
        if (stravaCredentials === undefined) return;

        // If we have no refreshToken in UI, we haven't connected yet.
        const hasRequired = hasStravaCreds(stravaCredentials);

        if (!hasRequired) {
            console.log('[Strava] No UI credentials configured, skipping initial fetch.');
            return;
        }

        const credentialsKey = rideCacheKey(stravaCredentials.athleteId, activityMode);

        setStravaError(null);
        setIsStravaLoading(true);

        const skipCache = stravaRefreshKey > 0;

        const show = (rides: Rides) => {
            setStravaRoads(rides.roads);
            setStravaElevations(rides.elevations);
            setStravaTypes(rides.types);
            setIsStravaLoading(false);
        };
        const fetchFresh = async (): Promise<FreshRides> => {
            const res = await fetch('/api/strava/activities', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stravaCredentials, forceSync: skipCache, activityMode, encoding: ROAD_ENCODING })
            });
            const data = await res.json();
            // An answer with neither rides nor an error leaves things as they are, as before.
            if (!data.riddenRoads) return { error: data.error ?? '', trace: data.trace };
            const roads: [number, number][][] = data.encoding === ROAD_ENCODING ? decodeRoads(data.riddenRoads) : data.riddenRoads;
            const rides = { roads, elevations: data.activityElevations ?? [], types: data.activityTypes ?? [] };
            setCachedRoads(rides.roads, rides.elevations, rides.types, credentialsKey);
            return { rides };
        };

        getCachedRoads(credentialsKey)
            .then(cached => loadRides(cached, skipCache, fetchFresh, show))
            .then(({ error: message, trace, thrown }) => {
                if (!message) return;
                if (thrown) {
                    console.error('Failed to fetch Strava roads:', message);
                    setStravaError(message);
                    reportClientError('strava_connect');
                    setError({ message: `Strava Connection Failed: ${message}` });
                    return;
                }
                // Only show the main ErrorDialog if this isn't just a "missing credentials" case
                // which can happen if someone hasn't configured anything yet.
                setStravaError(message);
                if (!message.includes('Missing Strava credentials')) {
                    reportClientError('strava_connect');
                    setError({ message, trace });
                }
            })
            .finally(() => setIsStravaLoading(false));
    }, [stravaCredentials, stravaRefreshKey, activityMode]);

    // Reset the ridden-road tile accumulator on credential/mode/resync changes
    // -- a different rider (or a forced resync) invalidates everything we'd
    // gathered so far, and paint whatever IndexedDB has from last session
    // instantly while the viewport-scoped effect below fetches fresh tiles.
    useEffect(() => {
        fetchedRiddenTilesRef.current = new Set();
        riddenTileCacheRef.current = {};
        setMatchedRiddenTiles(new Set());
        if (!hasStravaCreds(stravaCredentials)) { setPrecomputedRidden(null); setIsRiddenComputing(false); return; }
        if (stravaRefreshKey > 0) { setPrecomputedRidden(null); return; } // forced resync: don't paint stale cache
        const credentialsKey = rideCacheKey(stravaCredentials.athleteId, activityMode);
        let cancelled = false;
        getCachedPrecomputedRoads(credentialsKey).then(cachedTiles => {
            if (cancelled || !cachedTiles) return;
            riddenTileCacheRef.current = cachedTiles;
            setPrecomputedRidden(flattenRiddenTiles(cachedTiles));
            setMatchedRiddenTiles(new Set(Object.keys(cachedTiles)));
        });
        return () => { cancelled = true; };
    }, [stravaCredentials, stravaRefreshKey, activityMode]);

    // Fetch the server's matched (OSM-snapped) ridden-road overlay, scoped to
    // whatever's actually in view -- not a rider's entire ride history. A ride
    // in Europe shouldn't cost matching work (or memory, server-side) while
    // routing in Colorado; it's still shown via the raw stravaRoads overlay
    // regardless, just never snapped to streets outside where someone's
    // actually looking. Mirrors the /api/roads viewport-tiling effect above.
    useEffect(() => {
        if (!bbox || !hasStravaCreds(stravaCredentials)) return;
        // Prefetch half a viewport beyond each edge so short pans land on
        // already-matched tiles instead of waiting on the worker.
        const missing = missingRiddenTiles(expandBBox(bbox, RIDDEN_PREFETCH_FRACTION), fetchedRiddenTilesRef.current);
        if (missing.length === 0) return;

        riddenAbortControllerRef.current?.abort();
        riddenAbortControllerRef.current = new AbortController();
        const signal = riddenAbortControllerRef.current.signal;
        const fetchBbox = riddenBboxForTiles(missing);
        const credentialsKey = rideCacheKey(stravaCredentials.athleteId, activityMode);
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const fetchFresh = async () => {
            try {
                const res = await fetch('/api/ridden-roads', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ stravaCredentials, activityMode, bbox: fetchBbox, encoding: ROAD_ENCODING }),
                    signal,
                });
                const data = await res.json();
                if (cancelled || data.error) { setIsRiddenComputing(false); return; }
                if (data.tiles && Object.keys(data.tiles).length > 0) {
                    const decodedTiles: RiddenTileRoads = data.encoding === ROAD_ENCODING
                        ? Object.fromEntries(Object.entries(data.tiles).map(([k, v]) => [k, decodeRoads(v as string[])]))
                        : data.tiles;
                    riddenTileCacheRef.current = { ...riddenTileCacheRef.current, ...decodedTiles };
                    setPrecomputedRidden(flattenRiddenTiles(riddenTileCacheRef.current));
                    setMatchedRiddenTiles(new Set(Object.keys(riddenTileCacheRef.current)));
                    setCachedPrecomputedRoads(riddenTileCacheRef.current, data.refreshedAt ?? null, credentialsKey);
                }
                const stillComputing = !!(data.computing || data.refreshing);
                setIsRiddenComputing(stillComputing);
                if (stillComputing) {
                    if (!cancelled) timer = setTimeout(fetchFresh, 2000);
                } else {
                    // Only mark these tiles done once the server confirms nothing's
                    // still pending for them -- otherwise a pan away and back would
                    // treat a still-computing area as finished. A truncated response
                    // skipped tiles at the edges, so leave them all for the next pan.
                    if (!data.truncated) for (const t of missing) fetchedRiddenTilesRef.current.add(roadTileKey(t));
                }
            } catch (err: any) { if (err.name !== 'AbortError' && !cancelled) setIsRiddenComputing(false); }
        };

        setIsRiddenComputing(true);
        fetchFresh();
        return () => { cancelled = true; if (timer) clearTimeout(timer); riddenAbortControllerRef.current?.abort(); };
    }, [bbox, stravaCredentials, stravaRefreshKey, activityMode]);

    const handleBBoxChange = useCallback((newBbox: { south: number; west: number; north: number; east: number }) => {
        setBbox(prev => {
            if (prev &&
                Math.abs(prev.south - newBbox.south) < 0.000001 &&
                Math.abs(prev.north - newBbox.north) < 0.000001 &&
                Math.abs(prev.west - newBbox.west) < 0.000001 &&
                Math.abs(prev.east - newBbox.east) < 0.000001) {
                return prev;
            }
            return newBbox;
        });
    }, []);

    useEffect(() => {
        if (!bbox) return;

        // Tile the viewport (plus a small buffer) at a coarse grid so panning only
        // fetches the newly-revealed tiles instead of re-downloading the whole
        // viewport's road geometry every time — /api/roads fires on every
        // pan/zoom (moveend), so this is the single biggest source of outbound
        // bandwidth.
        const missing = missingRoadTiles(bbox, fetchedRoadTilesRef.current);

        if (missing.length === 0) {
            // Every tile in view has already been fetched — reuse the accumulated
            // cache, no network request needed.
            if (roadTileCacheRef.current.length > 0) setAllRoads(roadTileCacheRef.current);
            return;
        }

        roadsAbortControllerRef.current?.abort();
        roadsAbortControllerRef.current = new AbortController();
        const signal = roadsAbortControllerRef.current.signal;

        // Fetch only the bounding box covering the missing tiles, not the full viewport.
        const fetchBbox = roadBboxForTiles(missing);

        const timer = setTimeout(() => {
            fetch('/api/roads', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ bbox: fetchBbox, encoding: ROAD_ENCODING }),
                signal
            })
                .then(res => res.json())
                .then(data => {
                    if (data.roads) {
                        const roads: [number, number][][] = data.encoding === ROAD_ENCODING ? decodeRoads(data.roads) : data.roads;
                        console.log(`[StreetSweep] Received ${roads.length} roadmap segments for ${missing.length} new tiles.`);
                        // Keep the previous road set if this fetch came back empty
                        // (transient Overpass hiccup) so ridden-road snapping doesn't
                        // fall back to raw GPS traces.
                        if (roads.length > 0) {
                            for (const t of missing) fetchedRoadTilesRef.current.add(roadTileKey(t));
                            roadTileCacheRef.current = roadTileCacheRef.current.concat(roads);
                            setAllRoads(roadTileCacheRef.current);
                        }
                        setServiceWarning(!!data.degraded);
                    }
                })
                .catch(err => {
                    if (err.name === 'AbortError') return;
                    console.error('Failed to fetch roads:', err);
                    reportClientError('roads_load');
                });
        }, 300);

        return () => {
            clearTimeout(timer);
            roadsAbortControllerRef.current?.abort();
        };
    }, [bbox]);

    // Said once for the areas drawn, not every time the route is worked out again.
    const [isAreaRiddenOpen, setIsAreaRiddenOpen] = useState(false);
    const riddenAreaToldRef = useRef('');
    const tellAreaIsRidden = useCallback(() => {
        const areas = JSON.stringify([selectionBoxesRef.current, selectionPolygonsRef.current]);
        if (riddenAreaToldRef.current === areas) return;
        riddenAreaToldRef.current = areas;
        setIsAreaRiddenOpen(true);
    }, []);
    const closeAreaRidden = useCallback(() => setIsAreaRiddenOpen(false), []);

    const handleGenerate = useCallback(async (isSilent = false, detourM?: number) => {
        // Don't auto-regenerate while the imported route is the active display
        if (isSilent && isImportedRouteRef.current) return;
        const importedTrack = detourM !== undefined ? importedTrackRef.current : null;

        const currentBbox = bboxRef.current;
        if (!currentBbox) {
            if (!isSilent) setError({ message: "Please move the map to set an area." });
            return;
        }
        if (isSilent) setIsAutoGenerating(true);
        else setLoading(true);
        setError(null);

        // Abort previous request if in progress
        generateAbortControllerRef.current?.abort();
        const controller = new AbortController();
        generateAbortControllerRef.current = controller;

        try {
            const currentPoints = pointsRef.current;
            // A leg can be missing: its area was cleared, or it couldn't be routed when it was placed.
            const hasAreas = selectionBoxesRef.current.length > 0 || selectionPolygonsRef.current.length > 0;
            const flatManualRoute = hasAreas ? manualRouteRef.current.flat() : walk(currentPoints, manualRouteRef.current, 0, currentPoints.length - 1);

            // The server's own bbox for this request (app/api/generate/route.ts) is
            // currentBbox unioned with every selected point, manual-route point,
            // selection box, and polygon -- not just the viewport. Filtering
            // riddenRoads by currentBbox alone would drop ridden data for a
            // selection/route that extends beyond what's currently panned into
            // view, wrongly re-marking already-ridden streets as required. Mirror
            // that same union here before filtering.
            let riddenFilterBbox = { ...currentBbox };
            const expandRiddenBbox = (lat: number, lon: number) => {
                riddenFilterBbox = {
                    south: Math.min(riddenFilterBbox.south, lat),
                    north: Math.max(riddenFilterBbox.north, lat),
                    west: Math.min(riddenFilterBbox.west, lon),
                    east: Math.max(riddenFilterBbox.east, lon),
                };
            };
            currentPoints.forEach(p => expandRiddenBbox(p.lat, p.lon));
            flatManualRoute.forEach(([lon, lat]) => expandRiddenBbox(lat, lon));
            (selectionBoxesRef.current || []).forEach(box => {
                expandRiddenBbox(box.south, box.west);
                expandRiddenBbox(box.north, box.east);
            });
            (selectionPolygonsRef.current || []).forEach(polygon => {
                polygon.forEach(([lat, lon]) => expandRiddenBbox(lat, lon));
            });

            const firstArea = firstAnchor(areaAnchorsRef.current);
            const payload = {
                bbox: currentBbox,
                riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, riddenFilterBbox),
                riddenFingerprint: riddenFingerprintRef.current,
                selectedPoints: currentPoints,
                startPoint: routingOptionsRef.current.startFromHome ? startPointRef.current : null,
                selectionBoxes: selectionBoxesRef.current,
                selectionPolygons: selectionPolygonsRef.current,
                routingOptions: routingOptionsRef.current,
                // Fail-safe: If we don't have at least 2 points (start/end), we shouldn't have a manual route.
                // This prevents "ghost" segments from previous sessions or undo states from polluting area-only requests.
                manualRoute: (currentPoints.length >= 2) ? flatManualRoute : [],
                preAreaPointCount: firstArea,
                // Road segments between post-area points (C→D, D→E, ...) so the exit bridge
                // honours all intermediate post-area waypoints, not just the final one.
                exitRoute: (firstArea !== null && manualRouteRef.current.length > firstArea)
                    ? manualRouteRef.current.slice(firstArea).flat()
                    : [],
                // Road segments between pre-area waypoints (A→B, B→C, ...) so the entry bridge
                // walks through intermediate approach points before bridging to the area.
                approachRoute: (firstArea !== null && firstArea > 1)
                    ? manualRouteRef.current.slice(0, firstArea - 1).flat()
                    : [],
                // Draw order (#52): with these the server rides areas and the points
                // between them in the order they were drawn.
                manualSegments: manualRouteRef.current,
                areaAnchors: areaAnchorsRef.current,
                // Re-route an imported track onto nearby unridden streets (#35).
                importedRoute: importedTrack,
                detourToleranceM: importedTrack ? detourM : undefined,
            };

            console.log('[handleGenerate] Sending request to build route...');

            const res = await fetch('/api/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: controller.signal
            });

            const data = await res.json();
            if (!res.ok) {
                if (res.statusText !== 'AbortError') {
                    throw new Error(JSON.stringify(data));
                }
                return;
            }

            if (data.degraded) setServiceWarning(true);
            if (data.nothingToRide) {
                setRoute(null);
                setElevationData(null);
                setTotalDistance(null);
                tellAreaIsRidden();
            } else if (data.features && data.features.length > 0) {
                const feature = data.features[0];
                setRoute(feature.geometry.coordinates);
                setElevationData(feature.properties.elevationProfile);
                setTotalDistance(feature.properties.totalDistance);
                if (importedTrack) setImportedOverlay(importedTrack);

                // When an area/lasso sweep has no real waypoint placed after it yet,
                // the coverage trail's end is a server-computed point the user has
                // never seen or been able to touch. Materialize it as a real,
                // draggable waypoint (same as any clicked point) so it's visible and
                // the user can drag it to redirect where the sweep ends.
                const hasArea = selectionBoxesRef.current.length > 0 || selectionPolygonsRef.current.length > 0;
                if (shouldAddComputedEndpoint(lastAnchor(areaAnchorsRef.current), pointsRef.current.length, hasArea)) {
                    const coords = feature.geometry.coordinates;
                    const [lon, lat] = coords[coords.length - 1];
                    if (data.lastAreaRidden) {
                        tellAreaIsRidden();
                    } else {
                        const newPoint = { lat, lon, id: Math.random().toString(36).substr(2, 9), status: 'snapped' as const, computed: true };
                        // The sweep lies between this point and the one before it, so their segment stays empty.
                        if (pointsRef.current.length > 0) {
                            manualRouteRef.current = setSegment(manualRouteRef.current, pointsRef.current.length - 1, []);
                            setManualRoute(manualRouteRef.current);
                        }
                        pointsRef.current = [...pointsRef.current, newPoint];
                        setSelectedPoints([...pointsRef.current]);
                        const snapshot = { points: [...pointsRef.current], route: [...manualRouteRef.current], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
                        const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
                        historyRef.current = [...newHistory, snapshot];
                        historyIndexRef.current = historyRef.current.length - 1;
                        setHistory(historyRef.current);
                        setHistoryIndex(historyIndexRef.current);
                    }
                }
            } else {
                if (!isSilent) {
                    reportClientError('generate');
                    setError({ message: "No route generated." });
                }
            }
        } catch (e: any) {
            if (e.name === 'AbortError') return;
            
            console.error("API Error:", e);
            let message = e.message;
            let trace = undefined;
            try {
                // Try to parse JSON error from API
                const jsonError = JSON.parse(e.message);
                if (jsonError.error) {
                    message = typeof jsonError.error === 'string'
                        ? jsonError.error
                        : jsonError.error.message ?? JSON.stringify(jsonError.error);
                    trace = jsonError.trace;
                }
                if (jsonError.degraded) setServiceWarning(true);
            } catch {
                // Not JSON, just use message
            }
            reportClientError('generate');
            setError({ message, trace });
        } finally {
            // Replaced by a newer request, which now owns the loading state.
            if (generateAbortControllerRef.current !== controller) return;
            setLoading(false);
            setIsAutoGenerating(false);
            generateAbortControllerRef.current = null;
        }
    }, [tellAreaIsRidden]);

    // Real-time route generation (Issue #12)
    useEffect(() => {
        const hasManualRoute = selectedPoints.length >= 2;
        const hasSelectionBoxes = selectionBoxes.length > 0;
        const hasSelectionPolygons = selectionPolygons.length > 0;

        if (!hasManualRoute && !hasSelectionBoxes && !hasSelectionPolygons) {
            return;
        }

        if (activeSteps > 0) {
            console.log(`[RealTime] Skipping auto-generation: ${activeSteps} steps in progress...`);
            return;
        }

        const timer = setTimeout(() => {
            console.log('[RealTime] Triggering auto-generation...');
            handleGenerate(true);
        }, 1500); // 1.5s debounce to allow for multiple rapid clicks/box draws

        return () => clearTimeout(timer);
    }, [manualRoute, selectionBoxes, selectionPolygons, routingOptions, handleGenerate, selectedPoints.length, activeSteps]);

    const recordExport = (format: 'gpx' | 'fit' | 'garmin' | 'library') => {
        if (!route) return;
        fetch('/api/exported-routes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ route, format }),
        }).catch(() => { /* best effort: credits a later Strava ride and counts exports for /admin */ });
    };

    const downloadGPX = async () => {
        if (!route) return;
        recordExport('gpx');
        const gpx = buildGpxCourse(route, routeName);
        await shareOrDownloadGpx(gpx, 'route.gpx');
    };

    const [isFitDownloading, setIsFitDownloading] = useState(false);

    const downloadFIT = async () => {
        if (!route) return;
        setIsFitDownloading(true);
        try {
            const res = await fetch('/api/export/fit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ route, name: routeName }),
            });
            if (!res.ok) throw new Error('FIT export failed');
            recordExport('fit');
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${routeName.toLowerCase().replace(/\s+/g, '_')}.fit`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (err) {
            reportClientError('fit_download');
            console.error('FIT download error:', err);
            setError({ message: "Couldn't create the FIT file. Check your connection and try again." });
        } finally {
            setIsFitDownloading(false);
        }
    };

    const doSendToGarmin = () => {
        if (!route) return;
        setShowGarminSettings(true);
    };

    const handleGarminSend = async (name: string, email: string, password: string) => {
        setRouteName(name);
        setIsGarminUploading(true);
        try {
            const res = await fetch('/api/export/garmin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ route, name, email, password }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Garmin upload failed');
            recordExport('garmin');
            setShowGarminSettings(false);
            alert('Route uploaded successfully! It will now appear in your Garmin Courses.');
        } catch (err: any) {
            console.error('Garmin upload error:', err);
            reportClientError('garmin_export');
            setError({ message: `Garmin Upload Failed: ${err.message}` });
        } finally {
            setIsGarminUploading(false);
        }
    };

    const doSendToRwgps = () => {
        if (!rwgpsConnected) {
            if (route) {
                sessionStorage.setItem('rwgps_pending_route', JSON.stringify({ route, name: routeName }));
            }
            setShowRwgpsSettings(true);
            return;
        }
        if (!route) return;
        setShowRouteNameDialog(true);
    };

    const EXPORT_TIPS_DISMISSED_KEY = 'streetsweep_hide_export_tips';

    const runExportOrShowTips = (target: 'garmin' | 'rwgps') => {
        let dismissed = false;
        try { dismissed = localStorage.getItem(EXPORT_TIPS_DISMISSED_KEY) === '1'; } catch { /* ignore */ }
        // The only tip today is bike-computer specific (drink/feed reminders),
        // so there's nothing to show in running mode -- skip straight to export.
        if (dismissed || activityMode !== 'cycling') {
            target === 'garmin' ? doSendToGarmin() : doSendToRwgps();
            return;
        }
        pendingExportTargetRef.current = target;
        setShowExportTips(true);
    };

    const sendToGarmin = () => runExportOrShowTips('garmin');
    const sendToRwgps = () => runExportOrShowTips('rwgps');

    const handleExportTipsContinue = (dontShowAgain: boolean) => {
        if (dontShowAgain) {
            try { localStorage.setItem(EXPORT_TIPS_DISMISSED_KEY, '1'); } catch { /* ignore */ }
        }
        setShowExportTips(false);
        const target = pendingExportTargetRef.current;
        pendingExportTargetRef.current = null;
        if (target === 'garmin') doSendToGarmin();
        else if (target === 'rwgps') doSendToRwgps();
    };

    const doSaveToRwgps = async (name: string) => {
        setIsRwgpsUploading(true);
        try {
            const res = await fetch('/api/rwgps/save-route', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ route, name, oldRouteId: rwgpsSourceRouteId }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'RideWithGPS update failed');
            recordExport('library');
            setRwgpsSourceRouteId(data.routeId);
            setRwgpsUploadResult({ routeUrl: data.routeUrl });
        } catch (err: any) {
            console.error('RideWithGPS update error:', err);
            reportClientError('library_save');
            setError({ message: `RideWithGPS Update Failed: ${err.message}` });
        } finally {
            setIsRwgpsUploading(false);
        }
    };

    const handleRwgpsSaveConfirm = (dontShowAgain: boolean) => {
        if (dontShowAgain) {
            try { localStorage.setItem(RWGPS_HIDE_RECREATE_WARNING_KEY, '1'); } catch { /* ignore */ }
        }
        setShowRwgpsSaveConfirm(false);
        const name = pendingRwgpsSaveNameRef.current;
        pendingRwgpsSaveNameRef.current = null;
        if (name) doSaveToRwgps(name);
    };

    const handleRouteNameConfirm = async (name: string) => {
        setRouteName(name);
        setShowRouteNameDialog(false);

        if (rwgpsSourceRouteId) {
            let dismissed = false;
            try { dismissed = localStorage.getItem(RWGPS_HIDE_RECREATE_WARNING_KEY) === '1'; } catch { /* ignore */ }
            if (dismissed) {
                doSaveToRwgps(name);
            } else {
                pendingRwgpsSaveNameRef.current = name;
                setShowRwgpsSaveConfirm(true);
            }
            return;
        }

        setIsRwgpsUploading(true);
        try {
            const res = await fetch('/api/export/rwgps', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ route, name }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'RideWithGPS upload failed');
            recordExport('library');
            setRwgpsUploadResult({ routeUrl: data.routeUrl });
        } catch (err: any) {
            console.error('RideWithGPS upload error:', err);
            reportClientError('library_upload');
            setError({ message: `RideWithGPS Upload Failed: ${err.message}` });
        } finally {
            setIsRwgpsUploading(false);
        }
    };

    // Shared by file import and RWGPS route loading — both produce the same
    // {coordinates, elevationProfile, totalDistance} shape (RWGPS routes are
    // parsed via the same GPX pipeline /api/import uses).
    const applyParsedRoute = useCallback((data: { coordinates: [number, number, number?][]; elevationProfile: any[]; totalDistance: string }) => {
        const coords = data.coordinates;
        cancelPendingEdits();
        suggestionActiveRef.current = false;

        // Build start/end selectedPoints
        const startId = Math.random().toString(36).substr(2, 9);
        const endId = Math.random().toString(36).substr(2, 9);
        const firstCoord = coords[0];
        const lastCoord = coords[coords.length - 1];
        const startPt = { lat: firstCoord[1], lon: firstCoord[0], id: startId, status: 'snapped' as const };
        const endPt   = { lat: lastCoord[1],  lon: lastCoord[0],  id: endId,   status: 'snapped' as const };
        const newPoints = [startPt, endPt];

        // Downsample to ~150 pts for the hitbox — full coords stay in `route` for display.
        // A smaller polyline is much faster to hit-test and avoids interactivity issues.
        const MAX_HITBOX_PTS = 150;
        const step = Math.max(1, Math.floor(coords.length / MAX_HITBOX_PTS));
        const sampledCoords: [number, number][] = [];
        for (let i = 0; i < coords.length; i += step) sampledCoords.push([coords[i][0], coords[i][1]]);
        const lastOrig = coords[coords.length - 1];
        const lastSamp = sampledCoords[sampledCoords.length - 1];
        if (lastSamp[0] !== lastOrig[0] || lastSamp[1] !== lastOrig[1])
            sampledCoords.push([lastOrig[0], lastOrig[1]]);
        const newManualRoute = [sampledCoords];

        // Set route as full coordinate array for display, chevrons, eraser
        const routeCoords: [number, number, number?, number?][] = coords.map(c =>
            c.length === 3 ? [c[0], c[1], c[2]] : [c[0], c[1]]
        );

        // Update refs (source of truth for async callbacks)
        pointsRef.current = newPoints;
        manualRouteRef.current = newManualRoute;
        selectionBoxesRef.current = [];
        selectionPolygonsRef.current = [];
        setAreaAnchors(NO_ANCHORS);
        historyIndexRef.current = 0;
        const snapshot = { points: newPoints, route: newManualRoute, selectionBoxes: [], selectionPolygons: [], areaAnchors: NO_ANCHORS };
        historyRef.current = [snapshot];

        // Mark as imported so auto-generation is suppressed
        isImportedRouteRef.current = true;
        setIsImportedRoute(true);
        importedTrackRef.current = coords.map(c => [c[0], c[1]]);
        setImportedOverlay(null);

        // Update all state
        setSelectedPoints(newPoints);
        setManualRoute(newManualRoute);
        setSelectionBoxes([]);
        setSelectionPolygons([]);
        setRoute(routeCoords);
        setElevationData(data.elevationProfile);
        setTotalDistance(data.totalDistance);
        setHistory([snapshot]);
        setHistoryIndex(0);
    }, [cancelPendingEdits, setAreaAnchors]);

    const handleImportFile = useCallback(async (file: File) => {
        setIsImporting(true);
        setError(null);
        try {
            const form = new FormData();
            form.append('file', file);
            const res = await fetch('/api/import', { method: 'POST', body: form });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Import failed');
            setRwgpsSourceRouteId(null);
            applyParsedRoute(data);
        } catch (err: any) {
            reportClientError('import');
            setError({ message: `Import failed: ${err.message}` });
        } finally {
            setIsImporting(false);
        }
    }, [applyParsedRoute]);

    const handleSelectRwgpsRoute = useCallback(async (routeId: number, routeNameFromLibrary: string) => {
        if (!rwgpsConnected) return;
        setIsLoadingRwgpsRoute(true);
        setError(null);
        try {
            const res = await fetch('/api/rwgps/load-route', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ routeId }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to load route from RideWithGPS');
            applyParsedRoute(data);
            setRwgpsSourceRouteId(routeId);
            setRouteName(data.routeName || routeNameFromLibrary);
            setShowRwgpsLibrary(false);
        } catch (err: any) {
            reportClientError('library_load');
            setError({ message: `RideWithGPS load failed: ${err.message}` });
        } finally {
            setIsLoadingRwgpsRoute(false);
        }
    }, [applyParsedRoute, rwgpsConnected]);

    const isDraggingRef = useRef(false);

    // Safety net: if a drag ends outside the component (blur, touch cancel, etc.),
    // the ref can get stuck at true. Reset it on any document pointerup.
    useEffect(() => {
        const reset = () => { if (isDraggingRef.current) setTimeout(() => { isDraggingRef.current = false; }, 500); };
        document.addEventListener('pointerup', reset);
        return () => document.removeEventListener('pointerup', reset);
    }, []);

    // Mark-as-avoided/preferred drawing (#45, #46): while marking roads, each click drops a
    // point and (from the second point on) snaps a path along the street network
    // from the previous point, mirroring how normal Point mode builds manualRoute
    // via /api/step. The accumulated path is a *draft* until the user toggles
    // marking back off, at which point it's committed as one entry in
    // routingOptions.avoidedRoads or preferredRoads.
    const avoidDraftPathRef = useRef<[number, number][][]>([]);
    const avoidLastPointRef = useRef<{ lat: number; lon: number } | null>(null);
    // Bumped on undo (and on entering/leaving Avoid mode) so an /api/step response
    // for a point the user already undid can't land after the fact and silently
    // re-add the segment it belonged to -- previously that stray segment stuck
    // around until a second Undo click cleared it.
    const avoidEpochRef = useRef(0);
    const [avoidDraftPath, setAvoidDraftPath] = useState<[number, number][][]>([]);
    // Dropped immediately per click, independent of the async /api/step snap, so
    // a click always gives instant visual feedback even before (or if) the snap
    // request resolves.
    const [avoidDraftPoints, setAvoidDraftPoints] = useState<{ lat: number; lon: number }[]>([]);

    const handleAvoidPointAdd = useCallback((point: { lat: number; lon: number }) => {
        const lastPoint = avoidLastPointRef.current;
        // De-duplicate: the road hitbox's click bubbles up to the map's own click
        // handler (bubblingMouseEvents, same as handlePointAdd's road clicks), so a
        // single click on a road fires this twice. Without this guard each click
        // silently dropped two points, and Undo/Ctrl+Z had to be pressed twice to
        // remove what looked like one point.
        if (lastPoint) {
            const dist = Math.sqrt(Math.pow(lastPoint.lat - point.lat, 2) + Math.pow(lastPoint.lon - point.lon, 2));
            if (dist < 0.0001) return; // Roughly 10 meters
        }
        setAvoidDraftPoints(prev => [...prev, point]);
        const currentBbox = bboxRef.current;
        avoidLastPointRef.current = point;
        if (!currentBbox || !lastPoint) return; // first click just anchors the start

        const epoch = avoidEpochRef.current;
        (async () => {
            try {
                const stepRes = await fetch('/api/step', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ point, lastPoint, bbox: currentBbox, routingOptions: routingOptionsRef.current })
                });
                const stepData = await stepRes.json();
                if (avoidEpochRef.current !== epoch) return; // undone (or draft reset) before this resolved
                // stepData.path comes back as [lon, lat] pairs (same as manualRoute) — swap to [lat, lon].
                const segment: [number, number][] = (stepData.path && stepData.path.length > 0)
                    ? stepData.path.map((p: [number, number]) => [p[1], p[0]] as [number, number])
                    : [[lastPoint.lat, lastPoint.lon], [point.lat, point.lon]];
                avoidDraftPathRef.current = [...avoidDraftPathRef.current, segment];
                setAvoidDraftPath(avoidDraftPathRef.current);
            } catch (err) {
                reportClientError('avoid_snap');
                console.error('Failed to snap avoid segment:', err);
            }
        })();
    }, []);

    // Clicking the active kind's button finishes; clicking the other kind finishes and switches.
    const toggleMarkMode = useCallback((kind: 'avoid' | 'prefer') => {
        setMarkMode(prev => {
            const next = prev === kind ? null : kind;
            if (prev !== null && avoidDraftPathRef.current.length > 0) {
                // Finishing: commit the drawn draft as one marked-road entry.
                const joined = joinContiguousSegments(avoidDraftPathRef.current);
                const list = prev === 'avoid' ? 'avoidedRoads' : 'preferredRoads';
                setRoutingOptions(ro => ({ ...ro, [list]: [...ro[list], ...joined] }));
            }
            avoidEpochRef.current++;
            avoidDraftPathRef.current = [];
            setAvoidDraftPath([]);
            setAvoidDraftPoints([]);
            avoidLastPointRef.current = null;
            return next;
        });
    }, []);

    // Whatever comes next supersedes the auto-added end of the last sweep (see
    // dropStaleComputedEndpoint); its empty incoming segment goes with it.
    const dropComputedEndpoint = useCallback(() => {
        const trimmed = dropStaleComputedEndpoint(pointsRef.current);
        if (trimmed === pointsRef.current) return;
        pointsRef.current = trimmed;
        manualRouteRef.current = manualRouteRef.current.slice(0, Math.max(0, trimmed.length - 1));
        setSelectedPoints([...trimmed]);
        setManualRoute(manualRouteRef.current);
    }, []);

    const addPoint = useCallback((point: { lat: number; lon: number }, routingBbox?: { south: number; west: number; north: number; east: number }) => {
        if (isDraggingRef.current) return;
        suggestionActiveRef.current = false;
        isImportedRouteRef.current = false;
        setIsImportedRoute(false);

        const currentBbox = routingBbox ?? bboxRef.current;
        if (!currentBbox) return;

        // De-duplicate: don't add point if it's too close to the last one (prevents drag-ghosting)
        if (pointsRef.current.length > 0) {
            const last = pointsRef.current[pointsRef.current.length - 1];
            const dist = Math.sqrt(Math.pow(last.lat - point.lat, 2) + Math.pow(last.lon - point.lon, 2));
            if (dist < 0.0001) return; // Roughly 10 meters
        }
        // Where the last sweep happened to end is not somewhere the rider asked to go; the sweep
        // now ends wherever suits the way to this point best.
        dropComputedEndpoint();

        // 1. Optimistic Update: Add raw point immediately for "insta-drop" feel
        const newPoint = { ...point, id: Math.random().toString(36).substr(2, 9), status: 'pending' as const };
        const tempIdx = pointsRef.current.length;
        pointsRef.current.push(newPoint);
        setSelectedPoints([...pointsRef.current]);
        setActiveSteps(prev => prev + 1);

        const epoch = editEpochRef.current;
        clickChainRef.current = clickChainRef.current.then(async () => {
            if (editEpochRef.current !== epoch) return;
            try {
                // IMPORTANT: Read from ref to get the correct "last point" in the async sequence.
                // The first point clicked after an area must not be stepped to from the point
                // before that area: that path would bypass the area. The server bridges from
                // the sweep's end to this point instead, and their segment stays empty.
                const skipLastPoint = tempIdx > 0 && segmentCrossesArea(areaAnchorsRef.current, tempIdx - 1);
                const lastPoint = (tempIdx > 0 && !skipLastPoint) ? pointsRef.current[tempIdx - 1] : null;

                const stepRes = await fetch('/api/step', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        point,
                        lastPoint,
                        bbox: currentBbox,
                        // Pass context so the step pathfinder avoids already-traversed streets
                        manualRoute: manualRouteRef.current,
                        riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                        riddenFingerprint: riddenFingerprintRef.current,
                        routingOptions: routingOptionsRef.current
                    })
                });
                const stepData = await stepRes.json();
                if (editEpochRef.current !== epoch) return;

                if (stepData.error) {
                    console.warn('Step failed, keeping point at click position:', stepData.error);
                    // Keep the point at its raw click position rather than rolling back.
                    // The generate API uses selectedPoints[last] as endPoint and will still
                    // route to this location even without a road-following path segment.
                    pointsRef.current[tempIdx] = { ...newPoint, status: 'snapped' as const };
                    setSelectedPoints([...pointsRef.current]);
                    if (tempIdx > 0) manualRouteRef.current = setSegment(manualRouteRef.current, tempIdx - 1, []);
                    const snapshot = { points: [...pointsRef.current], route: [...manualRouteRef.current], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
                    historyRef.current = [...historyRef.current.slice(0, historyIndexRef.current + 1), snapshot];
                    historyIndexRef.current = historyRef.current.length - 1;
                    setHistory(historyRef.current);
                    setHistoryIndex(historyIndexRef.current);
                    setManualRoute([...manualRouteRef.current]);
                    return;
                }

                const snappedPoint = { ...stepData.snappedPoint, id: newPoint.id, status: 'snapped' as const };

                // 2. Correct Update: Replace raw point with snapped point in ref and state
                pointsRef.current[tempIdx] = snappedPoint;
                setSelectedPoints([...pointsRef.current]);

                // One segment per pair of neighbouring points, even an empty one, so
                // segment i always joins point i to point i + 1.
                const currentSegments = tempIdx > 0
                    ? setSegment(manualRouteRef.current, tempIdx - 1, stepData.path ?? [])
                    : [...manualRouteRef.current];

                // Update refs (source of truth for subsequent clicks)
                manualRouteRef.current = currentSegments;

                const snapshot = { points: [...pointsRef.current], route: [...currentSegments], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
                // Truncate history based on current index (for redo safety)
                const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
                historyRef.current = [...newHistory, snapshot];
                historyIndexRef.current = historyRef.current.length - 1;

                // Sync to React state for rendering
                setManualRoute(currentSegments);
                setHistory(historyRef.current);
                setHistoryIndex(historyIndexRef.current);

            } catch (err) {
                if (editEpochRef.current !== epoch) return;
                reportClientError('step');
                console.error('Failed to process click step:', err);
                // Rollback optimistic update on network error
                pointsRef.current.splice(tempIdx, 1);
                setSelectedPoints([...pointsRef.current]);
            } finally {
                if (editEpochRef.current === epoch) setActiveSteps(prev => Math.max(0, prev - 1));
            }
        });
    }, [dropComputedEndpoint]);

    const handlePointAdd = useCallback((point: { lat: number; lon: number }) => {
        const home = homeToPrepend(
            routingOptionsRef.current.startFromHome,
            startPointRef.current,
            pointsRef.current.length,
            selectionBoxesRef.current.length > 0 || selectionPolygonsRef.current.length > 0,
        );
        if (home) addPoint(home);
        addPoint(point);
    }, [addPoint]);

    const handlePointMove = useCallback((idx: number, newLatLng: { lat: number; lon: number }) => {
        const currentBbox = bboxRef.current;
        if (!currentBbox) return;

        const twinIdx = loopTwinIndex(pointsRef.current, idx);
        if (twinIdx !== null && suggestionActiveRef.current) {
            suggestRouteRef.current(newLatLng);
            return;
        }
        suggestionActiveRef.current = false;
        isImportedRouteRef.current = false;
        setIsImportedRoute(false);

        // 1. Optimistic Update: Update the waypoint immediately
        const newPoints = [...pointsRef.current];
        const pointId = newPoints[idx].id;
        const twinId = twinIdx === null ? null : newPoints[twinIdx].id;
        newPoints[idx] = { ...newLatLng, id: pointId, status: 'pending' };
        if (twinIdx !== null) newPoints[twinIdx] = { ...newLatLng, id: twinId!, status: 'pending' };
        pointsRef.current = newPoints;
        setSelectedPoints([...newPoints]);
        setActiveSteps(prev => prev + 1);

        const epoch = editEpochRef.current;
        clickChainRef.current = clickChainRef.current.then(async () => {
            if (editEpochRef.current !== epoch) return;
            try {
                // Determine affected segments based on the current state of points
                const affectedIndices = [...new Set([
                    ...getAffectedSegmentIndices(idx, pointsRef.current.length),
                    ...(twinIdx === null ? [] : getAffectedSegmentIndices(twinIdx, pointsRef.current.length)),
                ])];

                const updatedSegments = [...manualRouteRef.current];

                // Snap the moved point (no lastPoint needed — just for snapping, not routing)
                const moveRes = await fetch('/api/step', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        point: newLatLng,
                        bbox: currentBbox,
                        riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                        riddenFingerprint: riddenFingerprintRef.current,
                        routingOptions: routingOptionsRef.current
                    })
                });
                const moveData = await moveRes.json();
                if (moveData.error || editEpochRef.current !== epoch) return;

                const snappedMovedPoint = { ...moveData.snappedPoint, id: pointId, status: 'snapped' as const };

                // Use the latest points from the ref to avoid race conditions with point additions
                const movedPoints = applyMovedPoint(pointsRef.current, pointId, snappedMovedPoint);
                const newestPoints = movedPoints && twinId ? applyMovedPoint(movedPoints, twinId, { ...snappedMovedPoint, id: twinId }) ?? movedPoints : movedPoints;
                if (!newestPoints) return; // Point was removed while waiting
                pointsRef.current = newestPoints;
                setSelectedPoints([...newestPoints]);

                // Fetch new paths for affected segments
                for (const segmentIdx of affectedIndices) {
                    const p1 = newestPoints[segmentIdx];
                    const p2 = newestPoints[segmentIdx + 1];

                    if (!p1 || !p2) continue;
                    if (segmentCrossesArea(areaAnchorsRef.current, segmentIdx)) continue;

                    const stepRes = await fetch('/api/step', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            point: p2,
                            lastPoint: p1,
                            bbox: currentBbox,
                            // When moving a point, only penalize segments that aren't being recalculated
                            manualRoute: updatedSegments.filter((_, i) => !affectedIndices.includes(i)),
                            riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                            riddenFingerprint: riddenFingerprintRef.current,
                            routingOptions: routingOptionsRef.current
                        })
                    });
                    const stepData = await stepRes.json();
                    if (editEpochRef.current !== epoch) return;
                    if (stepData.path) {
                        updatedSegments[segmentIdx] = stepData.path;
                    }
                }

                manualRouteRef.current = updatedSegments;

                const snapshot = { points: [...pointsRef.current], route: [...updatedSegments], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
                const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
                historyRef.current = [...newHistory, snapshot];
                historyIndexRef.current = historyRef.current.length - 1;

                setManualRoute(updatedSegments);
                setHistory(historyRef.current);
                setHistoryIndex(historyIndexRef.current);

            } catch (err) {
                reportClientError('point_move');
                console.error('Failed to move point:', err);
            } finally {
                if (editEpochRef.current === epoch) setActiveSteps(prev => Math.max(0, prev - 1));
            }
        });
    }, []);

    const handlePointMoveStart = useCallback(() => {
        isDraggingRef.current = true;
    }, []);

    const handlePointMoveEnd = useCallback(() => {
        // Delay resetting the flag to ensure any following click events are ignored
        setTimeout(() => {
            isDraggingRef.current = false;
        }, 500); // Increased timeout to be safer
    }, []);

    const handlePointDelete = useCallback((idx: number) => {
        const currentBbox = bboxRef.current;
        if (!currentBbox) return;
        if (idx < 0 || idx >= pointsRef.current.length) return;
        suggestionActiveRef.current = false;
        isImportedRouteRef.current = false;
        setIsImportedRoute(false);

        const { newPoints, newRoute, segmentToRoute } = removeWaypoint(pointsRef.current, manualRouteRef.current, idx);
        pointsRef.current = newPoints;
        manualRouteRef.current = newRoute;
        setAreaAnchors(shiftAnchorsForDelete(areaAnchorsRef.current, idx));
        setSelectedPoints([...newPoints]);
        setManualRoute([...newRoute]);
        clearRouteIfNothingToRide();

        const commitSnapshot = () => {
            const snapshot = { points: [...pointsRef.current], route: [...manualRouteRef.current], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
            const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
            historyRef.current = [...newHistory, snapshot];
            historyIndexRef.current = historyRef.current.length - 1;
            setHistory(historyRef.current);
            setHistoryIndex(historyIndexRef.current);
        };

        // Neighbours with an area between them are joined by the sweep, not a direct path.
        if (segmentToRoute === null || segmentCrossesArea(areaAnchorsRef.current, segmentToRoute)) {
            commitSnapshot();
            return;
        }

        setActiveSteps(prev => prev + 1);
        const epoch = editEpochRef.current;
        clickChainRef.current = clickChainRef.current.then(async () => {
            if (editEpochRef.current !== epoch) return;
            try {
                const p1 = newPoints[segmentToRoute];
                const p2 = newPoints[segmentToRoute + 1];
                const stepRes = await fetch('/api/step', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        point: p2,
                        lastPoint: p1,
                        bbox: currentBbox,
                        manualRoute: newRoute.filter((_, i) => i !== segmentToRoute),
                        riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                        riddenFingerprint: riddenFingerprintRef.current,
                        routingOptions: routingOptionsRef.current
                    })
                });
                const stepData = await stepRes.json();
                if (editEpochRef.current !== epoch) return;
                const updatedSegments = [...manualRouteRef.current];
                if (stepData.path) updatedSegments[segmentToRoute] = stepData.path;
                manualRouteRef.current = updatedSegments;
                setManualRoute(updatedSegments);
                commitSnapshot();
            } catch (err) {
                reportClientError('point_delete');
                console.error('Failed to delete point:', err);
            } finally {
                if (editEpochRef.current === epoch) setActiveSteps(prev => Math.max(0, prev - 1));
            }
        });
    }, [clearRouteIfNothingToRide, setAreaAnchors]);

    const handleRouteSegmentInsert = useCallback((segmentIdx: number, rawPoint: { lat: number; lon: number }) => {
        const wasImported = isImportedRouteRef.current;
        isImportedRouteRef.current = false;
        setIsImportedRoute(false);
        const currentBbox = bboxRef.current;
        if (!currentBbox) return;

        // Clear the imported route display immediately so the old solid line doesn't linger
        if (wasImported) setRoute(null);

        const newId = Math.random().toString(36).substr(2, 9);
        const pendingPoint: Waypoint = { ...rawPoint, id: newId, status: 'pending' };

        // Optimistic insert: split segment into two empty placeholders
        const { newPoints, newRoute } = insertWaypointAtSegment(
            pointsRef.current,
            manualRouteRef.current,
            segmentIdx,
            pendingPoint
        );
        pointsRef.current = newPoints;
        manualRouteRef.current = newRoute;
        setAreaAnchors(shiftAnchorsForInsert(areaAnchorsRef.current, segmentIdx + 1));
        setSelectedPoints([...newPoints]);
        setManualRoute([...newRoute]);
        setActiveSteps(prev => prev + 2);

        const epoch = editEpochRef.current;
        clickChainRef.current = clickChainRef.current.then(async () => {
            if (editEpochRef.current !== epoch) return;
            try {
                // Snap the inserted point to the road network
                const snapRes = await fetch('/api/step', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        point: rawPoint,
                        bbox: currentBbox,
                        riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                        riddenFingerprint: riddenFingerprintRef.current,
                        routingOptions: routingOptionsRef.current,
                    }),
                });
                const snapData = await snapRes.json();
                if (snapData.error || editEpochRef.current !== epoch) return;

                const snappedPoint: Waypoint = { ...snapData.snappedPoint, id: newId, status: 'snapped' };
                const latestPoints = applyMovedPoint(pointsRef.current, newId, snappedPoint);
                if (!latestPoints) return; // point was removed while snap was in flight
                pointsRef.current = latestPoints;
                setSelectedPoints([...latestPoints]);

                const insertedIdx = latestPoints.findIndex(p => p.id === newId);
                if (insertedIdx === -1) return;

                const updatedSegments = [...manualRouteRef.current];
                const excludeForPenalty = updatedSegments.filter((_, i) => i !== insertedIdx - 1 && i !== insertedIdx);

                // Re-route: points[insertedIdx-1] → snappedPoint
                const pBefore = latestPoints[insertedIdx - 1];
                if (pBefore && !segmentCrossesArea(areaAnchorsRef.current, insertedIdx - 1)) {
                    const res = await fetch('/api/step', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            point: snappedPoint,
                            lastPoint: pBefore,
                            bbox: currentBbox,
                            manualRoute: excludeForPenalty,
                            riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                            riddenFingerprint: riddenFingerprintRef.current,
                            routingOptions: routingOptionsRef.current,
                        }),
                    });
                    const data = await res.json();
                    if (data.path) updatedSegments[insertedIdx - 1] = data.path;
                }

                // Re-route: snappedPoint → points[insertedIdx+1]
                const pAfter = latestPoints[insertedIdx + 1];
                if (pAfter && !segmentCrossesArea(areaAnchorsRef.current, insertedIdx)) {
                    const res = await fetch('/api/step', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            point: pAfter,
                            lastPoint: snappedPoint,
                            bbox: currentBbox,
                            manualRoute: excludeForPenalty,
                            riddenRoads: encodeRoadsInBbox(stravaRoadsRef.current, currentBbox),
                            riddenFingerprint: riddenFingerprintRef.current,
                            routingOptions: routingOptionsRef.current,
                        }),
                    });
                    const data = await res.json();
                    if (data.path) updatedSegments[insertedIdx] = data.path;
                }

                if (editEpochRef.current !== epoch) return;
                manualRouteRef.current = updatedSegments;
                const snapshot = { points: [...pointsRef.current], route: [...updatedSegments], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
                const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
                historyRef.current = [...newHistory, snapshot];
                historyIndexRef.current = historyRef.current.length - 1;
                setManualRoute(updatedSegments);
                setHistory(historyRef.current);
                setHistoryIndex(historyIndexRef.current);
            } catch (err) {
                reportClientError('segment_insert');
                console.error('Failed to insert route segment point:', err);
            } finally {
                if (editEpochRef.current === epoch) setActiveSteps(prev => Math.max(0, prev - 2));
            }
        });
    }, [setAreaAnchors]);

    const clearPoints = useCallback(() => {
        cancelPendingEdits();
        // Reset refs
        suggestionActiveRef.current = false;
        pointsRef.current = [];
        manualRouteRef.current = [];
        historyRef.current = [];
        historyIndexRef.current = -1;
        setAreaAnchors(NO_ANCHORS);
        isImportedRouteRef.current = false;
        selectionBoxesRef.current = [];
        selectionPolygonsRef.current = [];

        // Reset state
        setIsImportedRoute(false);
        importedTrackRef.current = null;
        setImportedOverlay(null);
        setSelectedPoints([]);
        setManualRoute([]);
        setHistory([]);
        setHistoryIndex(-1);
        setRoute(null);
        setElevationData(null);
        setTotalDistance(null);
        setSelectionBoxes([]);
        setSelectionPolygons([]);
        setRwgpsSourceRouteId(null);
    }, [cancelPendingEdits, setAreaAnchors]);

    const hasWork = selectedPoints.length > 0 || manualRoute.length > 0 || !!route || selectionBoxes.length > 0 || selectionPolygons.length > 0;
    const canSuggest = hasStravaCreds(stravaCredentials) && !hasWork;
    const generateLabel = route ? 'Regenerate Route' : 'Generate Route';

    // Drawing an area or lasso drops back to Point mode (components/Map.tsx); say so, or the switch goes unnoticed.
    const modeHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const showModeHint = useCallback((message: string) => {
        if (modeHintTimerRef.current) clearTimeout(modeHintTimerRef.current);
        setModeHint(message);
        modeHintTimerRef.current = setTimeout(() => setModeHint(null), 3000);
    }, []);

    // "Suggest a Route" (#80): the planned loop arrives as waypoints with the routed path
    // between them, and is placed as ordinary points the rider can then move or delete.
    const handleSuggestRoute = useCallback(async (start: { lat: number; lon: number }) => {
        setPickingSuggestStart(false);
        setSuggestStart(start);
        setIsSuggesting(true);
        setSuggestNote(null);
        setSuggestTarget(null);
        setError(null);
        try {
            // Quick, so the progress message can say what's being planned; the plan itself doesn't need it.
            fetch('/api/suggest/target', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ activityMode }),
            }).then(r => (r.ok ? r.json() : null)).then(target => { if (target) setSuggestTarget(target); }).catch(() => { /* keep the generic message */ });

            const res = await fetch('/api/suggest', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ start, activityMode, routingOptions: routingOptionsRef.current }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not suggest a route');

            setFitBoundsRequest(boundsOf(data.waypoints));
            clearPoints();
            // Placed as planned, without stepping point to point: routing the waypoints again
            // gave a different, longer route than the one the suggestion was scored on (#224).
            const { points, route: legs } = placeSuggestedRoute(data.waypoints, data.legs);
            pointsRef.current = points;
            manualRouteRef.current = legs;
            historyRef.current = [{ points: [...points], route: [...legs], selectionBoxes: [], selectionPolygons: [], areaAnchors: NO_ANCHORS }];
            historyIndexRef.current = 0;
            setSelectedPoints([...points]);
            setManualRoute(legs);
            setHistory(historyRef.current);
            setHistoryIndex(0);
            suggestionActiveRef.current = true;
            setSuggestNote(data.note ?? null);
        } catch (err: any) {
            setError({ message: err.message });
        } finally {
            setIsSuggesting(false);
            setSuggestStart(null);
            setSuggestTarget(null);
        }
    }, [activityMode, clearPoints]);
    useEffect(() => { suggestRouteRef.current = handleSuggestRoute; }, [handleSuggestRoute]);
    // Drawing an area on a suggestion makes it an ordinary route too.
    useEffect(() => {
        if (selectionBoxes.length > 0 || selectionPolygons.length > 0) suggestionActiveRef.current = false;
    }, [selectionBoxes.length, selectionPolygons.length]);

    const handleClearAreas = () => {
        cancelPendingEdits();
        dropComputedEndpoint();
        selectionBoxesRef.current = [];
        selectionPolygonsRef.current = [];
        setSelectionBoxes([]);
        setSelectionPolygons([]);
        setAreaAnchors(NO_ANCHORS);
        const next = pushSnapshot(historyRef.current, historyIndexRef.current, { points: [...pointsRef.current], route: [...manualRouteRef.current], selectionBoxes: [], selectionPolygons: [], areaAnchors: NO_ANCHORS });
        historyRef.current = next.history;
        historyIndexRef.current = next.index;
        setHistory(next.history);
        setHistoryIndex(next.index);
        clearRouteIfNothingToRide();
    };

    const applySnapshot = useCallback((snapshot: RouteSnapshot, index: number) => {
        cancelPendingEdits();
        pointsRef.current = [...snapshot.points];
        manualRouteRef.current = [...snapshot.route];
        selectionBoxesRef.current = [...snapshot.selectionBoxes];
        selectionPolygonsRef.current = [...(snapshot.selectionPolygons ?? [])];
        setAreaAnchors(snapshot.areaAnchors ?? NO_ANCHORS);
        historyIndexRef.current = index;

        setSelectedPoints(pointsRef.current);
        setManualRoute(manualRouteRef.current);
        setSelectionBoxes(selectionBoxesRef.current);
        setSelectionPolygons(selectionPolygonsRef.current);
        setHistoryIndex(index);
        clearRouteIfNothingToRide();
    }, [setAreaAnchors, cancelPendingEdits, clearRouteIfNothingToRide]);

    // Undo/redo while drawing an avoid segment (#45) must act on that in-progress
    // draft, not the main route history underneath it -- otherwise undoing here
    // silently discarded a point from whatever route the user was building before
    // switching into Avoid mode.
    const handleUndoAvoidPoint = useCallback(() => {
        avoidEpochRef.current++;
        if (avoidDraftPathRef.current.length > 0) {
            avoidDraftPathRef.current = avoidDraftPathRef.current.slice(0, -1);
            setAvoidDraftPath(avoidDraftPathRef.current);
        }
        setAvoidDraftPoints(prev => {
            if (prev.length === 0) return prev;
            const next = prev.slice(0, -1);
            avoidLastPointRef.current = next.length > 0 ? next[next.length - 1] : null;
            return next;
        });
    }, []);

    const handleUndo = useCallback(() => {
        if (isMarkingRoads) { handleUndoAvoidPoint(); return; }
        // An edit still being routed isn't in the history yet: undoing it means going back to the last one that is.
        if (activeStepsRef.current > 0) {
            const last = historyRef.current[historyIndexRef.current];
            if (last) applySnapshot(last, historyIndexRef.current);
            else clearPoints();
            return;
        }
        const { snapshot, index } = undo(historyRef.current, historyIndexRef.current);
        if (snapshot) applySnapshot(snapshot, index);
        else if (historyIndexRef.current === 0) clearPoints();
    }, [clearPoints, applySnapshot, isMarkingRoads, handleUndoAvoidPoint]);

    const handleRedo = useCallback(() => {
        if (isMarkingRoads) return; // no redo stack for the marked-road draft
        const { snapshot, index } = redo(historyRef.current, historyIndexRef.current);
        if (snapshot) applySnapshot(snapshot, index);
    }, [applySnapshot, isMarkingRoads]);

    useEffect(() => {
        const handleUndoShortcut = (e: KeyboardEvent) => {
            const tag = (e.target as HTMLElement)?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA') return;
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
                e.preventDefault();
                handleUndo();
            }
        };
        document.addEventListener('keydown', handleUndoShortcut);
        return () => document.removeEventListener('keydown', handleUndoShortcut);
    }, [handleUndo]);

    const totalElevationGain = useMemo(() => {
        if (!elevationData || elevationData.length < 2) return 0;
        // 15ft hysteresis threshold, calibrated against RWGPS's numbers for a real
        // route — see lib/elevation.ts for why naive per-point summation wildly
        // overstates gain on routes with hundreds of points.
        return calculateElevationGainLoss(elevationData.map(p => p.elevation), 15).gain;
    }, [elevationData]);

    // The fetched elevation samples are deliberately sparse (bounded external
    // API cost), which made the elevation-profile hover marker jump in big
    // steps on the map. Rebuild a much denser profile from the full-res route
    // geometry already in memory, interpolating elevation — no extra fetches.
    const denseElevationData = useMemo(() => {
        if (!elevationData || elevationData.length < 2 || !route || route.length < 2) return elevationData;
        const routeCoords: [number, number][] = route.map(p => [p[0], p[1]]);
        return densifyElevationProfile(routeCoords, elevationData);
    }, [elevationData, route]);

    return (
        <main className="flex flex-col h-app bg-gray-50 overflow-hidden">
            <header className="relative bg-white border-b border-gray-200 px-6 py-4 flex items-center justify-between shadow-sm shrink-0 z-[1050]">
                {/* A full reload is intended: it resets the map. <Link> to the current page would do nothing. */}
                {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                <a href="/" title={`v${APP_VERSION}`} className="flex items-center gap-2 hover:opacity-80 transition-opacity cursor-pointer group">
                    <div className="w-8 h-8 bg-indigo-600 rounded-lg flex items-center justify-center group-hover:bg-indigo-700 transition-colors">
                        <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 20l-5.447-2.724A2 2 0 013 15.414V5.586a2 2 0 012.316-1.97l5.447 1.258a2 2 0 001.374 0l5.447-1.258A2 2 0 0121 5.586v9.828a2 2 0 01-1.236 1.861L15 20l-6-2.586L9 20z" />
                        </svg>
                    </div>
                    <h1 className="text-xl font-bold text-gray-900 tracking-tight">StreetSweep</h1>
                </a>


                {/* Fixed buttons sit right after the logo; mr-auto keeps them from shifting
                    when the route-dependent group on the right grows. */}
                <div className="hidden md:flex items-center gap-2 min-[1440px]:gap-3 ml-4 min-[1440px]:ml-6 mr-auto">
                    <RwgpsHeaderButton
                        isConnected={rwgpsConnected}
                        isLoading={isRwgpsUploading}
                        onClick={() => setShowRwgpsSettings(true)}
                    />

                    <input
                        ref={importFileRef}
                        type="file"
                        accept=".gpx,.tcx,.fit"
                        className="hidden"
                        onChange={e => {
                            const file = e.target.files?.[0];
                            if (file) handleImportFile(file);
                            e.target.value = '';
                        }}
                    />
                    <button
                        onClick={() => importFileRef.current?.click()}
                        disabled={isImporting}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 transition-all hover:border-gray-400 shadow-sm disabled:opacity-60"
                        title="Import a GPX, TCX, or FIT route file"
                    >
                        {isImporting ? <Loader2 className="w-4 h-4 animate-spin" /> : (
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                            </svg>
                        )}
                        <span className="hidden min-[1440px]:inline">Import</span>
                    </button>
                    <div className="flex items-center gap-1">
                        <button
                            onClick={() => setShowOptions(true)}
                            className={`flex items-center gap-1 px-2 py-1.5 rounded-md text-sm font-medium transition-colors border shadow-sm ${showOptions
                                ? 'bg-indigo-50 text-indigo-700 border-indigo-300'
                                : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                                }`}
                            title="Preferences"
                        >
                            <Settings2 className="w-4 h-4" />
                        </button>

                        {showOptions && (
                            <div
                                className="fixed inset-0 z-[2000] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
                                onClick={() => setShowOptions(false)}
                            >
                                <div
                                    className="bg-white rounded-xl shadow-2xl w-full max-w-md max-h-[85vh] overflow-y-auto"
                                    onClick={(e) => e.stopPropagation()}
                                >
                                    <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-gray-50/50 sticky top-0">
                                        <h2 className="text-lg font-bold text-gray-900">Preferences</h2>
                                        <button
                                            onClick={() => setShowOptions(false)}
                                            className="p-2 hover:bg-gray-100 rounded-full transition-colors text-gray-500"
                                        >
                                            <X className="w-5 h-5" />
                                        </button>
                                    </div>
                                    <div className="p-3 space-y-1">
                                            <div className="px-2 pt-1 pb-2 mb-1 border-b border-gray-100">
                                                <div className="text-[11px] font-semibold text-gray-500 mb-1 flex items-center gap-1.5">
                                                    <HomeIcon className="w-3.5 h-3.5 text-indigo-500" /> Start Address
                                                </div>
                                                {startPoint ? (
                                                    <div className="flex items-center gap-1">
                                                        <span className="flex-1 min-w-0 text-xs text-gray-700 truncate" title={startPoint.label}>
                                                            {startPoint.label.split(',').slice(0, 2).join(',')}
                                                        </span>
                                                        <button onClick={clearStartPoint} title="Clear" className="p-0.5 text-gray-400 hover:text-gray-600">
                                                            <X className="w-3.5 h-3.5" />
                                                        </button>
                                                    </div>
                                                ) : (
                                                    <div className="relative">
                                                        <div className="flex items-center gap-1">
                                                            <input
                                                                value={addressInput}
                                                                onChange={e => setAddressInput(e.target.value)}
                                                                onKeyDown={e => {
                                                                    const action = listKeyAction(e.key, addressActiveIndex, addressResults.length);
                                                                    if (!action) return;
                                                                    e.preventDefault();
                                                                    if (action.type === 'move') setAddressActiveIndex(action.index);
                                                                    else if (action.type === 'select') chooseStart(addressResults[action.index]);
                                                                    else setAddressResults([]);
                                                                }}
                                                                placeholder="Search address…"
                                                                className="flex-1 min-w-0 px-2 py-1 text-xs border border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-indigo-400"
                                                            />
                                                            {addressLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" />}
                                                        </div>
                                                        {addressResults.length > 0 && (
                                                            <ul className="mt-1 max-h-40 overflow-y-auto border border-gray-200 rounded bg-white shadow-sm">
                                                                {addressResults.map((r, i) => (
                                                                    <li key={i}>
                                                                        <button
                                                                            onClick={() => chooseStart(r)}
                                                                            ref={el => { if (i === addressActiveIndex) el?.scrollIntoView({ block: 'nearest' }); }}
                                                                            onMouseEnter={() => setAddressActiveIndex(i)}
                                                                            className={`w-full text-left px-2 py-1.5 text-xs text-gray-700 hover:bg-indigo-50 truncate ${i === addressActiveIndex ? 'bg-indigo-50' : ''}`}
                                                                            title={r.label}
                                                                        >
                                                                            {r.label}
                                                                        </button>
                                                                    </li>
                                                                ))}
                                                            </ul>
                                                        )}
                                                        <button
                                                            onClick={() => { setPickingStart(true); setShowOptions(false); }}
                                                            className="mt-1.5 w-full px-2 py-1 rounded border border-dashed border-gray-300 text-xs text-gray-600 hover:bg-gray-50"
                                                        >
                                                            Or select a point on the map
                                                        </button>
                                                    </div>
                                                )}
                                                <label className={`mt-2 flex items-center gap-2 text-xs ${startPoint ? 'text-gray-700 cursor-pointer' : 'text-gray-400'}`}>
                                                    <input
                                                        type="checkbox"
                                                        checked={routingOptions.startFromHome}
                                                        disabled={!startPoint}
                                                        onChange={() => setRoutingOptions({ ...routingOptions, startFromHome: !routingOptions.startFromHome })}
                                                        className="accent-indigo-600"
                                                    />
                                                    Start routes from this address
                                                </label>
                                            </div>
                                            <SwitchRow label="Avoid Gravel" checked={routingOptions.avoidGravel} onChange={avoidGravel => setRoutingOptions({ ...routingOptions, avoidGravel })} />
                                            <SwitchRow label="Avoid Highways" checked={routingOptions.avoidHighways} onChange={avoidHighways => setRoutingOptions({ ...routingOptions, avoidHighways })} />
                                            <SwitchRow label="Avoid Trails" checked={routingOptions.avoidTrails} onChange={avoidTrails => setRoutingOptions({ ...routingOptions, avoidTrails })} />
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    New Road Preference: {routingOptions.riddenPenalty}x
                                                </label>
                                                <input
                                                    type="range"
                                                    min="1"
                                                    max="100"
                                                    value={routingOptions.riddenPenalty}
                                                    onChange={(e) => setRoutingOptions({ ...routingOptions, riddenPenalty: parseInt(e.target.value) })}
                                                    className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer accent-blue-500"
                                                />
                                                <p className="text-xs text-gray-500 mt-2">Higher values strongly prefer roads you haven&apos;t {activityMode === 'running' ? 'run' : 'ridden'} yet (less backtracking)</p>
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Activity Type
                                                </label>
                                                <div className="flex items-center rounded-md border border-gray-300 overflow-hidden text-sm font-medium bg-white">
                                                    <button
                                                        onClick={() => chooseActivityMode('cycling')}
                                                        className={`flex-1 px-3 py-1.5 transition-colors ${activityMode === 'cycling' ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-50'}`}
                                                    >
                                                        Cycling
                                                    </button>
                                                    <button
                                                        onClick={() => chooseActivityMode('running')}
                                                        className={`flex-1 px-3 py-1.5 transition-colors border-l border-gray-300 ${activityMode === 'running' ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-50'}`}
                                                    >
                                                        Running
                                                    </button>
                                                </div>
                                                <p className="text-xs text-gray-500 mt-2">Filters which Strava activities count toward covered roads and coverage stats</p>
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Units
                                                </label>
                                                <div className="flex rounded-md border border-gray-300 overflow-hidden text-sm">
                                                    <button
                                                        onClick={() => setUnits('imperial')}
                                                        className={`flex-1 px-3 py-1.5 transition-colors ${units === 'imperial' ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-50'}`}
                                                    >
                                                        Imperial (mi, ft)
                                                    </button>
                                                    <button
                                                        onClick={() => setUnits('metric')}
                                                        className={`flex-1 px-3 py-1.5 transition-colors border-l border-gray-300 ${units === 'metric' ? 'bg-indigo-600 text-white' : 'text-gray-700 hover:bg-gray-50'}`}
                                                    >
                                                        Metric (km, m)
                                                    </button>
                                                </div>
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Theme
                                                </label>
                                                <ThemeToggle />
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Point Route Detour Preference: {routingOptions.pointRoutePenalty}x
                                                </label>
                                                <input
                                                    type="range"
                                                    min="1"
                                                    max="20"
                                                    value={routingOptions.pointRoutePenalty}
                                                    onChange={(e) => setRoutingOptions({ ...routingOptions, pointRoutePenalty: parseInt(e.target.value) })}
                                                    className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer accent-blue-500"
                                                />
                                                <p className="text-xs text-gray-500 mt-2">How far out of your way to go for new streets when routing point-to-point (not area/lasso). Higher values detour more.</p>
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Preferred Road Strength: {routingOptions.preferStrength}x
                                                </label>
                                                <input
                                                    type="range"
                                                    min="1"
                                                    max="5"
                                                    step="0.5"
                                                    value={routingOptions.preferStrength}
                                                    onChange={(e) => setRoutingOptions({ ...routingOptions, preferStrength: parseFloat(e.target.value) })}
                                                    className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer accent-green-600"
                                                />
                                                <p className="text-xs text-gray-500 mt-2">How much shorter a road you marked Prefer counts, so routes detour onto it. 1x ignores the marking.</p>
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Avoided Road Strength: {routingOptions.avoidStrength}x
                                                </label>
                                                <input
                                                    type="range"
                                                    min="1"
                                                    max="100"
                                                    value={routingOptions.avoidStrength}
                                                    onChange={(e) => setRoutingOptions({ ...routingOptions, avoidStrength: parseInt(e.target.value) })}
                                                    className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer accent-red-600"
                                                />
                                                <p className="text-xs text-gray-500 mt-2">How much longer a road you marked Avoid counts. At 100x it is a last resort; lower values let routes use it to save distance.</p>
                                            </div>
                                            <div className="w-full px-3 py-3 border-t border-gray-200">
                                                <label className="text-sm font-medium text-gray-700 mb-2 block">
                                                    Bounding Box Elasticity: {Math.round(elevationFromFeet(routingOptions.boxElasticity, units))} {elevationUnit(units)}
                                                </label>
                                                <input
                                                    type="range"
                                                    min="0"
                                                    max="500"
                                                    step="10"
                                                    value={routingOptions.boxElasticity}
                                                    onChange={(e) => setRoutingOptions({ ...routingOptions, boxElasticity: parseInt(e.target.value) })}
                                                    className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer accent-blue-500"
                                                />
                                                <p className="text-xs text-gray-500 mt-2">Sweeps streets up to this far past a drawn Area/Lasso box, not just what&apos;s inside it — can add distance to the route</p>
                                            </div>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Buttons that come and go sit last, so the fixed ones before them never move (#249). */}
                    {shouldShowStatsButton(hasStravaCreds(stravaCredentials), !!(session?.user as { athleteId?: string } | undefined)?.athleteId, stravaRoads) && (
                        <button
                            onClick={() => setShowStats(true)}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 transition-all hover:border-gray-400 shadow-sm"
                            title="View coverage stats"
                        >
                            <BarChart3 className="w-4 h-4" />
                            <span className="hidden min-[1440px]:inline">Stats</span>
                        </button>
                    )}
                    {rwgpsConnected && (
                        <button
                            onClick={() => setShowRwgpsLibrary(true)}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 transition-all hover:border-gray-400 shadow-sm"
                            title="Browse your RideWithGPS library"
                        >
                            Library
                        </button>
                    )}
                    {canSuggest && (
                        <button
                            onClick={() => setPickingSuggestStart(true)}
                            disabled={isSuggesting}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 transition-all hover:border-gray-400 shadow-sm disabled:opacity-60"
                            title="Pick a start point and get a route like the ride you do most, taking unridden streets where it can"
                        >
                            {isSuggesting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                            Suggest
                        </button>
                    )}
                    {isImportedRoute && route && (
                        <button
                            onClick={clearPoints}
                            className="flex items-center gap-1 px-2 py-1.5 bg-purple-50 text-purple-700 border border-purple-200 rounded-md text-sm font-medium hover:bg-purple-100 transition-colors"
                            title="Clear imported route"
                        >
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                            </svg>
                            Imported
                        </button>
                    )}
                </div>

                <div className="hidden md:flex items-center gap-2 min-[1440px]:gap-3">
                    {route && (
                        <>
                            <button
                                onClick={downloadGPX}
                                className="flex items-center gap-2 px-3 min-[1440px]:px-4 py-2 max-md:min-h-[44px] bg-white border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 transition-all hover:border-gray-400"
                            >
                                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                                </svg>
                                GPX
                            </button>
                            <button
                                onClick={downloadFIT}
                                disabled={isFitDownloading}
                                title="Download FIT (Garmin native format)"
                                className="hidden min-[1440px]:flex items-center gap-2 px-3 min-[1440px]:px-4 py-2 max-md:min-h-[44px] bg-white border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 transition-all hover:border-gray-400 disabled:opacity-60"
                            >
                                {isFitDownloading ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                                    </svg>
                                )}
                                FIT
                            </button>
                            <button
                                onClick={sendToGarmin}
                                disabled={isGarminUploading}
                                title="Send to Garmin"
                                className="hidden min-[1440px]:flex items-center gap-1.5 px-3 py-2 max-md:min-h-[44px] bg-blue-600 text-white rounded-md text-sm font-semibold hover:bg-blue-700 transition-all shadow-sm disabled:opacity-60"
                            >
                                {isGarminUploading ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                    <span>&rarr;</span>
                                )}
                                Garmin
                            </button>
                            <button
                                onClick={sendToRwgps}
                                disabled={isRwgpsUploading}
                                title={rwgpsSourceRouteId ? 'Update on RideWithGPS' : 'Send to RideWithGPS'}
                                className="hidden min-[1440px]:flex items-center gap-1.5 px-3 py-2 max-md:min-h-[44px] bg-[#FC4C02] text-white rounded-md text-sm font-semibold hover:bg-[#e34402] transition-all shadow-sm disabled:opacity-60"
                            >
                                {isRwgpsUploading ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                    <span>&rarr;</span>
                                )}
                                {rwgpsSourceRouteId ? 'Update RWGPS' : 'RWGPS'}
                            </button>
                            {/* Below 1440px the full export row doesn't fit beside the other actions (#249). */}
                            <div className="relative min-[1440px]:hidden">
                                <button
                                    onClick={() => setShowMobileExport(!showMobileExport)}
                                    title="More export options"
                                    className="flex items-center justify-center px-2 py-2 bg-white border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 transition-all"
                                >
                                    <MoreVertical className="w-4 h-4" />
                                </button>
                                {showMobileExport && (
                                    <>
                                        <div className="fixed inset-0 z-[1001]" onClick={() => setShowMobileExport(false)}></div>
                                        <div className="absolute right-0 top-full mt-2 w-48 bg-white border border-gray-200 rounded-lg shadow-xl z-[1002] py-1 overflow-hidden ring-1 ring-black ring-opacity-5">
                                            <button
                                                onClick={() => { downloadFIT(); setShowMobileExport(false); }}
                                                disabled={isFitDownloading}
                                                className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
                                            >
                                                {isFitDownloading ? 'Downloading…' : 'FIT'}
                                            </button>
                                            <button
                                                onClick={() => { sendToGarmin(); setShowMobileExport(false); }}
                                                disabled={isGarminUploading}
                                                className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
                                            >
                                                {isGarminUploading ? 'Uploading…' : 'Send to Garmin'}
                                            </button>
                                            <button
                                                onClick={() => { sendToRwgps(); setShowMobileExport(false); }}
                                                disabled={isRwgpsUploading}
                                                className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
                                            >
                                                {isRwgpsUploading ? 'Uploading…' : rwgpsSourceRouteId ? 'Update on RideWithGPS' : 'Send to RideWithGPS'}
                                            </button>
                                        </div>
                                    </>
                                )}
                            </div>
                        </>
                    )}
                    <div className="flex items-center gap-1 border-x border-gray-100 px-2">
                        <button
                            onClick={handleUndo}
                            disabled={isMarkingRoads ? avoidDraftPoints.length === 0 : historyIndex < 0}
                            className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-md disabled:text-gray-200 transition-colors"
                            title={isMarkingRoads ? 'Undo last marked point' : 'Undo last point'}
                        >
                            <Undo2 className="w-5 h-5" />
                        </button>
                        <button
                            onClick={handleRedo}
                            disabled={isMarkingRoads ? true : historyIndex >= history.length - 1}
                            className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-md disabled:text-gray-200 transition-colors"
                            title="Redo point"
                        >
                            <Redo2 className="w-5 h-5" />
                        </button>
                    </div>
                    {/* Always rendered (disabled when idle) so the header doesn't reflow as work starts (#249). */}
                    <button
                        onClick={clearPoints}
                        disabled={!hasWork}
                        className="flex items-center gap-2 px-3 min-[1440px]:px-4 py-2 whitespace-nowrap bg-white border border-red-200 rounded-md text-sm font-medium text-red-600 hover:bg-red-50 transition-all disabled:border-gray-200 disabled:text-gray-300 disabled:hover:bg-white"
                    >
                        Start Over
                    </button>
                    <button
                        onClick={() => isImportedRouteRef.current ? setShowDetourDialog(true) : handleGenerate()}
                        disabled={loading || !hasWork}
                        title={hasWork ? undefined : 'Add points or draw an area first'}
                        className="flex items-center justify-center gap-2 min-[1440px]:min-w-[10rem] whitespace-nowrap px-3 min-[1440px]:px-4 py-2 max-md:min-h-[44px] bg-indigo-600 text-white rounded-md text-sm font-semibold hover:bg-indigo-700 disabled:bg-indigo-300 transition-colors shadow-sm"
                    >
                        {loading ? (
                            <>
                                <Loader2 className="w-4 h-4 animate-spin" />
                                Generating...
                            </>
                        ) : generateLabel}
                    </button>

                    <AccountButton />
                </div>

                <div className="flex md:hidden items-center gap-2">
                    <div className="relative">
                        <button
                            onClick={() => setShowMobileMenu(!showMobileMenu)}
                            className={`flex items-center justify-center min-h-[44px] min-w-[44px] p-2 rounded-md border shadow-sm transition-colors ${showMobileMenu
                                ? 'bg-indigo-50 text-indigo-700 border-indigo-300'
                                : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                                }`}
                            title="More"
                        >
                            <Menu className="w-5 h-5" />
                        </button>

                        {showMobileMenu && (
                            <>
                                <div
                                    className="fixed inset-0 z-[1001]"
                                    onClick={() => setShowMobileMenu(false)}
                                ></div>
                                <div className="absolute right-0 mt-2 w-60 bg-white border border-gray-200 rounded-lg shadow-xl z-[1002] py-1 origin-top-right overflow-hidden ring-1 ring-black ring-opacity-5">
                                    {session?.user ? (
                                        <>
                                            <StravaCreditToggle className="border-b border-gray-100" />
                                            <button
                                                onClick={() => { signOutAndClear(); setShowMobileMenu(false); }}
                                                className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center border-b border-gray-100"
                                            >
                                                {`Sign out (${session.user.name ?? 'account'})`}
                                            </button>
                                        </>
                                    ) : (
                                        <button
                                            onClick={() => { signIn('strava'); setShowMobileMenu(false); }}
                                            className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center border-b border-gray-100"
                                        >
                                            Sign in with Strava
                                        </button>
                                    )}
                                    <button
                                        onClick={() => { setShowRwgpsSettings(true); setShowMobileMenu(false); }}
                                        className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center"
                                    >
                                        {rwgpsConnected ? 'RideWithGPS' : 'Connect RideWithGPS'}
                                    </button>
                                    {rwgpsConnected && (
                                        <button
                                            onClick={() => { setShowRwgpsLibrary(true); setShowMobileMenu(false); }}
                                            className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center"
                                        >
                                            RideWithGPS Library
                                        </button>
                                    )}
                                    {stravaRoads && stravaRoads.length > 0 && (
                                        <button
                                            onClick={() => { setShowStats(true); setShowMobileMenu(false); }}
                                            className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center"
                                        >
                                            Stats
                                        </button>
                                    )}
                                    <button
                                        onClick={() => { importFileRef.current?.click(); setShowMobileMenu(false); }}
                                        disabled={isImporting}
                                        className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center disabled:opacity-60"
                                    >
                                        {isImporting ? 'Importing…' : 'Import Route'}
                                    </button>
                                    {canSuggest && (
                                        <button
                                            onClick={() => { setPickingSuggestStart(true); setShowMobileMenu(false); }}
                                            disabled={isSuggesting}
                                            className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center disabled:opacity-60"
                                        >
                                            {isSuggesting ? 'Suggesting…' : 'Suggest a Route'}
                                        </button>
                                    )}
                                    {isImportedRoute && route && (
                                        <button
                                            onClick={() => { clearPoints(); setShowMobileMenu(false); }}
                                            className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-purple-700 hover:bg-purple-50 flex items-center"
                                        >
                                            Clear Imported Route
                                        </button>
                                    )}
                                    <button
                                        onClick={() => { setShowHowTo(true); setShowMobileMenu(false); }}
                                        className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 flex items-center"
                                    >
                                        How To / About
                                    </button>
                                    {session?.user && (
                                        <button
                                            onClick={() => { setShowDeleteAccount(true); setShowMobileMenu(false); }}
                                            className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-red-600 hover:bg-red-50 flex items-center border-t border-gray-200 mt-1"
                                        >
                                            Delete account
                                        </button>
                                    )}
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </header>

            <div className="flex-1 flex flex-col relative min-h-0">
                {/* Mobile bottom action bar: last in the column so it sits below the elevation panel, not over it (#251). */}
                <div className="md:hidden order-last shrink-0 relative z-[1010] flex items-center gap-1.5 px-3 pt-2 pb-2 safe-b bg-white border-t border-gray-200">
                    {history.length > 0 && (
                        <>
                            <button
                                onClick={handleUndo}
                                disabled={historyIndex < 0}
                                aria-label="Undo"
                                className="flex items-center justify-center min-h-[44px] min-w-[44px] bg-white border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 disabled:text-gray-300 shrink-0"
                            >
                                <Undo2 className="w-4 h-4" />
                            </button>
                            <button
                                onClick={handleRedo}
                                disabled={historyIndex >= history.length - 1}
                                aria-label="Redo"
                                className="flex items-center justify-center min-h-[44px] min-w-[44px] bg-white border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 disabled:text-gray-300 shrink-0"
                            >
                                <Redo2 className="w-4 h-4" />
                            </button>
                        </>
                    )}
                    <button
                        onClick={() => isImportedRouteRef.current ? setShowDetourDialog(true) : handleGenerate()}
                        disabled={loading || !hasWork}
                        className="flex-1 min-w-0 flex items-center justify-center gap-2 px-3 py-2 min-h-[44px] bg-indigo-600 text-white rounded-md text-sm font-semibold whitespace-nowrap hover:bg-indigo-700 disabled:bg-indigo-300 transition-colors shadow-sm"
                    >
                        {loading ? (
                            <>
                                <Loader2 className="w-4 h-4 animate-spin" />
                                Generating...
                            </>
                        ) : generateLabel}
                    </button>

                    {route && (
                        <>
                            <div className="relative shrink-0">
                                <button
                                    onClick={() => setShowMobileExport(!showMobileExport)}
                                    aria-label="Export"
                                    className="flex items-center justify-center min-h-[44px] min-w-[44px] px-2 py-2 bg-white border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 transition-all"
                                >
                                    <Download className="w-4 h-4" />
                                </button>

                                {showMobileExport && (
                                    <>
                                        <div
                                            className="fixed inset-0 z-[1001]"
                                            onClick={() => setShowMobileExport(false)}
                                        ></div>
                                        <div className="absolute right-0 bottom-full mb-2 w-48 bg-white border border-gray-200 rounded-lg shadow-xl z-[1002] py-1 overflow-hidden ring-1 ring-black ring-opacity-5">
                                            <button
                                                onClick={() => { downloadGPX(); setShowMobileExport(false); }}
                                                className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100"
                                            >
                                                GPX
                                            </button>
                                            <button
                                                onClick={() => { downloadFIT(); setShowMobileExport(false); }}
                                                disabled={isFitDownloading}
                                                className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
                                            >
                                                {isFitDownloading ? 'Downloading…' : 'FIT'}
                                            </button>
                                            <button
                                                onClick={() => { sendToGarmin(); setShowMobileExport(false); }}
                                                disabled={isGarminUploading}
                                                className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
                                            >
                                                {isGarminUploading ? 'Uploading…' : 'Send to Garmin'}
                                            </button>
                                            <button
                                                onClick={() => { sendToRwgps(); setShowMobileExport(false); }}
                                                disabled={isRwgpsUploading}
                                                className="w-full text-left px-4 py-2.5 min-h-[44px] text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-60"
                                            >
                                                {isRwgpsUploading ? 'Uploading…' : rwgpsSourceRouteId ? 'Update on RideWithGPS' : 'Send to RideWithGPS'}
                                            </button>
                                        </div>
                                    </>
                                )}
                            </div>
                        </>
                    )}

                    {hasWork && (
                        <button
                            onClick={clearPoints}
                            title="Start Over"
                            aria-label="Start Over"
                            className="flex items-center justify-center min-h-[44px] min-w-[44px] px-2 py-2 bg-white border border-red-200 rounded-md text-red-600 hover:bg-red-50 transition-all shrink-0"
                        >
                            <Eraser className="w-4 h-4" />
                        </button>
                    )}
                </div>

                {/* Routing Status Pill */}
                {((activeSteps > 0 && selectedPoints.length >= 2) || isAutoGenerating) && (
                    <div className="absolute top-16 max-md:top-[7.5rem] left-1/2 -translate-x-1/2 z-[1000] bg-white/90 backdrop-blur px-5 py-2.5 rounded-full shadow-2xl border border-indigo-100 flex items-center gap-3 animate-in fade-in slide-in-from-top-4 duration-300">
                        <div className="relative flex items-center justify-center">
                            <div className="w-3 h-3 bg-indigo-600 rounded-full animate-ping absolute"></div>
                            <Loader2 className="w-4 h-4 animate-spin text-indigo-600 relative z-10" />
                        </div>
                        <span className="text-sm font-bold text-indigo-900 tracking-tight">
                            {isAutoGenerating ? 'Updating route...' : 'Calculating route...'}
                        </span>
                    </div>
                )}
                {isSuggesting && (
                    <div className="absolute top-16 max-md:top-[7.5rem] left-1/2 -translate-x-1/2 z-[1000] bg-white/90 backdrop-blur px-5 py-2.5 rounded-full shadow-2xl border border-indigo-100 flex items-center gap-3 max-w-[calc(100%-32px)]">
                        <Loader2 className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
                        <span className="text-sm font-bold text-indigo-900 tracking-tight">
                            {suggestTarget ? suggestTargetMessage(suggestTarget, units) : 'Finding your typical ride'}&hellip;
                        </span>
                    </div>
                )}
                {/* Ridden-Roads Sync Pill: non-blocking, unlike the Strava Loading Overlay
                    below -- the map and routing already work while this runs. Without it, a
                    first-time connect (isStravaLoading clears once the raw activity list is
                    fetched) landed the user on what looked like a plain, empty map for up to
                    several minutes while the server-side ridden-road overlay was still computing. */}
                {showRiddenMatchingNotice && !isStravaLoading && !isSuggesting && (
                    <div className="absolute top-16 max-md:top-[7.5rem] left-1/2 -translate-x-1/2 z-[1000] w-[min(26rem,calc(100%-32px))] bg-white/90 backdrop-blur px-4 py-2.5 rounded-xl shadow-2xl border border-orange-100 flex items-center gap-3 animate-in fade-in slide-in-from-top-4 duration-300">
                        <div className="relative flex items-center justify-center shrink-0">
                            <div className="w-3 h-3 bg-[#FC4C02] rounded-full animate-ping absolute"></div>
                            <Loader2 className="w-4 h-4 animate-spin text-[#FC4C02] relative z-10" />
                        </div>
                        <span className="text-sm font-semibold text-gray-900">
                            Matching your rides to streets here, usually under a minute. You can start routing now.
                        </span>
                    </div>
                )}
                {/* First-Time User Welcome: prompt to connect Strava.
                    Suppressed while the walkthrough is open -- it renders behind the tour's
                    dim/spotlight overlay at a lower z-index, so a first-time visitor saw the
                    tour's spotlighted buttons sitting on top of this gate's own opaque
                    backdrop-blur instead of the live map. Showing the tour first (it already
                    auto-opens for first-time visitors) means it closes into this gate, not
                    the other way around. Also suppressed for a Strava-signed-in user whose
                    stravaCredentials hasn't finished syncing from the session yet (#87) --
                    they're already connected, just waiting a beat on the bridge fetch, so
                    flashing "connect Strava" at them would be wrong and confusing. */}
                {stravaCredentials !== undefined && sessionStatus !== 'loading' && !hasStravaCreds(stravaCredentials) && !showHowTo && !(session?.user as any)?.athleteId && (
                    <div className="absolute inset-0 z-[1100] backdrop-blur-md bg-white/40 flex flex-col items-center justify-center p-4">
                        <div className="bg-white p-8 rounded-2xl shadow-2xl w-full max-w-lg text-center border border-gray-100 animate-in fade-in zoom-in duration-300 relative">
                            <div className="w-16 h-16 bg-indigo-600 rounded-2xl flex items-center justify-center shadow-lg shadow-indigo-100 mx-auto mb-6">
                                <svg className="w-8 h-8 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 20l-5.447-2.724A2 2 0 013 15.414V5.586a2 2 0 012.316-1.97l5.447 1.258a2 2 0 001.374 0l5.447-1.258A2 2 0 0121 5.586v9.828a2 2 0 01-1.236 1.861L15 20l-6-2.586L9 20z" />
                                </svg>
                            </div>
                            <h2 className="text-2xl font-bold text-gray-900 mb-4 tracking-tight">Welcome to StreetSweep</h2>
                            <div className="text-gray-600 mb-8 font-medium leading-relaxed space-y-4 text-left">
                                <p>
                                    <strong>Street Sweep</strong> helps cyclists, runners, and hikers explore new areas they have not previously traveled.
                                    Sign in with Strava to import all your activities, which will be displayed on a single map.
                                    StreetSweep will then help you generate optimized routes, previously untraveled by you, with minimal backtracking.
                                </p>
                                <p className="text-indigo-600 text-sm italic">
                                    To get started, sign in with Strava. Your account keeps your rides synced on every device.
                                </p>
                            </div>
                            <button
                                onClick={() => signIn('strava')}
                                className="w-full flex items-center justify-center gap-2 px-6 py-3.5 bg-[#FC4C02] text-white rounded-xl text-sm font-bold hover:bg-[#e34402] transition-colors shadow-md shadow-orange-200"
                            >
                                <Settings className="w-4 h-4" />
                                Sign in with Strava
                            </button>
                        </div>
                    </div>
                )}

                {/* Strava Loading Overlay */}
                {isStravaLoading && (
                    <div className="absolute inset-0 z-[500] backdrop-blur-sm bg-white/30 flex flex-col items-center justify-center p-4">
                        <div className="bg-white p-6 rounded-2xl shadow-xl w-full max-w-xs text-center border border-gray-100 animate-in fade-in zoom-in duration-300">
                            <div className="w-12 h-12 border-4 border-orange-200 border-t-[#FC4C02] rounded-full animate-spin mx-auto mb-4"></div>
                            <h3 className="text-lg font-bold text-gray-900 tracking-tight">Syncing Strava...</h3>
                            <p className="text-sm text-gray-500 font-medium mt-1">Downloading activities</p>
                        </div>
                    </div>
                )}

                {/* External Service Degradation Warning */}
                {serviceWarning && (
                    <div className="relative z-[1200] bg-orange-50 border-l-4 border-orange-400 px-6 py-3 flex items-center gap-3 shadow-sm">
                        <svg className="w-5 h-5 text-orange-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                        </svg>
                        <span className="text-sm font-medium text-orange-800 flex-1">
                            The OpenStreetMap data service is currently experiencing difficulty. Road display and route generation may be impacted.
                        </span>
                        <button onClick={() => setServiceWarning(false)} className="text-orange-400 hover:text-orange-600 ml-2">
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                            </svg>
                        </button>
                    </div>
                )}

                <MaintenanceNotice />

                {/* Construction Warning */}
                {route && route.some(p => p.length > 3 && p[3] === 1) && (
                    <div className="relative z-[1200] bg-amber-50 border-l-4 border-amber-400 px-6 py-3 flex items-center gap-3 shadow-sm">
                        <svg className="w-5 h-5 text-amber-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                        </svg>
                        <span className="text-sm font-medium text-amber-800">
                            This route may have construction happening
                        </span>
                    </div>
                )}
                {suggestNote && (
                    <div className="absolute top-28 max-md:top-[10.5rem] left-1/2 -translate-x-1/2 z-[1000] w-[min(28rem,calc(100%-32px))] bg-amber-50 border border-amber-200 rounded-xl shadow-lg px-4 py-3 flex items-start gap-2">
                        <span className="text-sm font-medium text-amber-800 flex-1">{suggestNote}</span>
                        <button onClick={() => setSuggestNote(null)} className="text-amber-600 hover:text-amber-800 shrink-0 mt-0.5" title="Dismiss"><X className="w-4 h-4" /></button>
                    </div>
                )}
                {pickingSuggestStart && (
                    <div className="absolute top-16 max-md:top-[7.5rem] left-1/2 -translate-x-1/2 z-[1000] flex items-center gap-2 bg-indigo-600 text-white rounded-full shadow-lg px-4 py-1.5 text-sm font-medium max-w-[calc(100%-32px)]">
                        <Sparkles className="w-4 h-4 shrink-0" /> Click the map where your ride should start
                        <button onClick={() => setPickingSuggestStart(false)} className="ml-1 text-white/80 hover:text-white"><X className="w-4 h-4" /></button>
                    </div>
                )}
                {pickingStart && (
                    <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[1000] flex items-center gap-2 bg-indigo-600 text-white rounded-full shadow-lg px-4 py-1.5 text-sm font-medium">
                        <HomeIcon className="w-4 h-4" /> Click the map to set your start point
                        <button onClick={() => setPickingStart(false)} className="ml-1 text-white/80 hover:text-white"><X className="w-4 h-4" /></button>
                    </div>
                )}

                {/* Edit Mode Controls - overlay top-right of map */}
                <div className="absolute top-4 right-4 z-[1000] flex items-center gap-1 max-md:flex-col max-md:items-end">
                    <div className="flex items-center rounded-md border border-gray-300 overflow-hidden text-sm font-medium bg-white shadow-md">
                        <button
                            data-tour="mode-point"
                            onClick={() => { setIsSelectionMode(false); setIsLassoMode(false); setIsAvoidEraserMode(false); }}
                            className={`flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] max-md:flex-col max-md:gap-0.5 max-md:px-2.5 max-md:py-1 max-md:text-[10px] transition-colors ${!isSelectionMode && !isLassoMode ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                            title="Point Mode (P)"
                        >
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 15l-2 5L9 9l11 4-5 2zm0 0l5 5" />
                            </svg>
                            Point
                        </button>
                        <div data-tour="mode-area-lasso" className="flex">
                            <button
                                onClick={() => { setIsSelectionMode(true); setIsLassoMode(false); setIsAvoidEraserMode(false); }}
                                className={`flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] max-md:flex-col max-md:gap-0.5 max-md:px-2.5 max-md:py-1 max-md:text-[10px] border-l border-gray-300 transition-colors ${isSelectionMode && !isLassoMode ? 'bg-amber-500 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                                title="Area Selection (A)"
                            >
                                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 5a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM14 5a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1V5zM4 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1v-4zM14 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z" />
                                </svg>
                                Area
                            </button>
                            <button
                                onClick={() => { setIsLassoMode(true); setIsSelectionMode(false); setIsAvoidEraserMode(false); }}
                                className={`flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] max-md:flex-col max-md:gap-0.5 max-md:px-2.5 max-md:py-1 max-md:text-[10px] border-l border-gray-300 transition-colors ${isLassoMode ? 'bg-blue-500 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                                title="Lasso Selection (L)"
                            >
                                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                                </svg>
                                Lasso
                            </button>
                        </div>
                        <button
                            data-tour="mode-avoid"
                            onClick={() => { setIsAvoidEraserMode(false); toggleMarkMode('avoid'); }}
                            className={`flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] max-md:flex-col max-md:gap-0.5 max-md:px-2.5 max-md:py-1 max-md:text-[10px] border-l border-gray-300 transition-colors ${markMode === 'avoid' ? 'bg-red-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                            title="Click roads to mark them as avoided. Right-click a marked section to remove just that one."
                        >
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 105.636 5.636a9 9 0 0012.728 12.728zM5.636 5.636l12.728 12.728" />
                            </svg>
                            Avoid
                        </button>
                        <button
                            onClick={() => { setIsAvoidEraserMode(false); toggleMarkMode('prefer'); }}
                            className={`flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] max-md:flex-col max-md:gap-0.5 max-md:px-2.5 max-md:py-1 max-md:text-[10px] border-l border-gray-300 transition-colors ${markMode === 'prefer' ? 'bg-green-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                            title="Click roads you like riding so routes favour them. Right-click a marked section to remove it."
                        >
                            <ThumbsUp className="w-4 h-4" />
                            Prefer
                        </button>
                    </div>
                    {/* On desktop these sit to the left of the mode selector, so it doesn't jump when they appear (#249). */}
                    <div className="flex items-center gap-1 md:absolute md:right-full md:top-0 md:mr-1">
                    {(routingOptions.avoidedRoads.length > 0 || isAvoidEraserMode) && (
                        <button
                            onClick={() => {
                                if (!isAvoidEraserMode) {
                                    if (markMode) toggleMarkMode(markMode);
                                    setIsSelectionMode(false);
                                    setIsLassoMode(false);
                                }
                                setIsAvoidEraserMode(!isAvoidEraserMode);
                            }}
                            className={`flex items-center gap-1.5 px-2 py-1.5 max-md:min-h-[44px] border rounded-md text-sm font-medium transition-colors shadow-md ${isAvoidEraserMode ? 'bg-red-600 text-white border-red-600' : 'bg-red-50 text-red-600 border-red-200 hover:bg-red-100'}`}
                            title="Erase avoided roads: drag over a marked section to remove just that part"
                        >
                            <Eraser className="w-4 h-4" />
                        </button>
                    )}
                    {(selectionBoxes.length > 0 || selectionPolygons.length > 0) && (
                        <button
                            onClick={handleClearAreas}
                            className="flex items-center gap-1.5 px-2 py-1.5 bg-red-50 text-red-600 border border-red-200 rounded-md text-sm font-medium hover:bg-red-100 transition-colors shadow-md"
                            title="Clear selection area"
                        >
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                            </svg>
                        </button>
                    )}
                    </div>
                </div>
                {modeHint && (
                    <div className={`absolute top-16 right-4 max-md:top-auto ${elevationData ? 'max-md:bottom-[13rem]' : 'max-md:bottom-12'} max-md:right-auto max-md:left-1/2 max-md:-translate-x-1/2 max-md:whitespace-nowrap z-[1000] bg-gray-900/85 text-white text-sm font-medium px-3 py-1.5 rounded-md shadow-md pointer-events-none`}>
                        {modeHint}
                    </div>
                )}

                <Map
                    bbox={bbox}
                    onBBoxChange={handleBBoxChange}
                    route={route}
                    hoveredPoint={hoveredPoint}
                    stravaRoads={stravaRoads}
                    precomputedRidden={precomputedRidden}
                    matchedRiddenTiles={matchedRiddenTiles}
                    startPoint={startPoint}
                    isPickingStart={pickingStart || pickingSuggestStart}
                    onStartPick={pickingSuggestStart ? (lat: number, lon: number) => handleSuggestRoute({ lat, lon }) : handleStartPick}
                    selectedPoints={selectedPoints}
                    onPointAdd={handlePointAdd}
                    onPointMove={handlePointMove}
                    onPointMoveStart={handlePointMoveStart}
                    onPointMoveEnd={handlePointMoveEnd}
                    onPointDelete={handlePointDelete}
                    onRouteSegmentInsert={handleRouteSegmentInsert}
                    manualRoute={manualRoute}
                    allRoads={allRoads}
                    isSelectionMode={isSelectionMode}
                    isLassoMode={isLassoMode}
                    selectionBoxes={selectionBoxes}
                    selectionPolygons={selectionPolygons}
                    preAreaPointCount={preAreaPointCount}
                    onSelectionChange={(box: { north: number; south: number; east: number; west: number } | null) => {
                        if (box) {
                            const newBoxes = [...selectionBoxesRef.current, box];
                            selectionBoxesRef.current = newBoxes;
                            setSelectionBoxes(newBoxes);
                            // See the lasso handler: a prior sweep's auto-computed endpoint
                            // is superseded by this new area rather than backtracked to.
                            dropComputedEndpoint();
                            showModeHint('Area added — back to Point mode');
                            // Remember where in the point sequence this area was drawn (#52).
                            setAreaAnchors({ ...areaAnchorsRef.current, boxes: [...areaAnchorsRef.current.boxes, pointsRef.current.length] });
                            const snapshot = { points: [...pointsRef.current], route: [...manualRouteRef.current], selectionBoxes: newBoxes, selectionPolygons: [...selectionPolygonsRef.current], areaAnchors: areaAnchorsRef.current };
                            const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
                            historyRef.current = [...newHistory, snapshot];
                            historyIndexRef.current = historyRef.current.length - 1;
                            setHistory(historyRef.current);
                            setHistoryIndex(historyIndexRef.current);
                        } else {
                            selectionBoxesRef.current = [];
                            setSelectionBoxes([]);
                            setAreaAnchors({ ...areaAnchorsRef.current, boxes: [] });
                            clearRouteIfNothingToRide();
                        }
                    }}
                    onSelectionPolygonChange={(polygon: [number, number][] | null) => {
                        if (polygon) {
                            const newPolygons = [...selectionPolygonsRef.current, polygon];
                            selectionPolygonsRef.current = newPolygons;
                            setSelectionPolygons(newPolygons);
                            // A previous sweep's auto-computed endpoint isn't a destination
                            // the user picked — this new area supersedes it, so the route
                            // ends here instead of backtracking to where the last one did.
                            dropComputedEndpoint();
                            showModeHint('Lasso added — back to Point mode');
                            // Remember where in the point sequence this area was drawn (#52).
                            setAreaAnchors({ ...areaAnchorsRef.current, polygons: [...areaAnchorsRef.current.polygons, pointsRef.current.length] });
                            const snapshot = { points: [...pointsRef.current], route: [...manualRouteRef.current], selectionBoxes: [...selectionBoxesRef.current], selectionPolygons: newPolygons, areaAnchors: areaAnchorsRef.current };
                            const newHistory = historyRef.current.slice(0, historyIndexRef.current + 1);
                            historyRef.current = [...newHistory, snapshot];
                            historyIndexRef.current = historyRef.current.length - 1;
                            setHistory(historyRef.current);
                            setHistoryIndex(historyIndexRef.current);
                        } else {
                            setSelectionPolygons([]);
                            setAreaAnchors({ ...areaAnchorsRef.current, polygons: [] });
                        }
                    }}
                    onSelectionModeChange={setIsSelectionMode}
                    onLassoModeChange={setIsLassoMode}
                    isEraserMode={isEraserMode}
                    isMarkingRoads={isMarkingRoads}
                    markKind={markMode}
                    preferredRoads={routingOptions.preferredRoads}
                    onPreferredRoadDelete={(idx: number) => setRoutingOptions(ro => ({ ...ro, preferredRoads: ro.preferredRoads.filter((_, i) => i !== idx) }))}
                    onAvoidPointAdd={handleAvoidPointAdd}
                    avoidedRoads={routingOptions.avoidedRoads}
                    avoidDraftPath={avoidDraftPath}
                    avoidDraftPoints={avoidDraftPoints}
                    onAvoidRoadDelete={(idx: number) => setRoutingOptions(ro => ({ ...ro, avoidedRoads: ro.avoidedRoads.filter((_, i) => i !== idx) }))}
                    isAvoidEraserMode={isAvoidEraserMode}
                    onAvoidedRoadsChange={setAvoidedRoads}
                    onRouteUpdate={setRoute}
                    isImportedRoute={isImportedRoute}
                    importedOverlay={importedOverlay}
                    fitBoundsRequest={fitBoundsRequest}
                    suggestStart={suggestStart}
                    onRouteHover={setRouteHoverPoint}
                />

                {elevationData && (
                    <ElevationProfile
                        data={denseElevationData ?? elevationData}
                        onHover={setHoveredPoint}
                        totalDistance={totalDistance}
                        totalElevationGain={totalElevationGain}
                        highlightPoint={routeHoverPoint}
                    />
                )}


                <GarminSettingsDialog
                    isOpen={showGarminSettings}
                    initialName={routeName}
                    onClose={() => setShowGarminSettings(false)}
                    onSend={handleGarminSend}
                    isSending={isGarminUploading}
                />

                <RwgpsSettingsDialog
                    isOpen={showRwgpsSettings}
                    onClose={() => setShowRwgpsSettings(false)}
                    isConnected={rwgpsConnected}
                />

                {rwgpsConnected && (
                    <RwgpsLibraryDialog
                        isOpen={showRwgpsLibrary}
                        onClose={() => setShowRwgpsLibrary(false)}
                        isLoadingRoute={isLoadingRwgpsRoute}
                        onSelectRoute={handleSelectRwgpsRoute}
                    />
                )}

                <DeleteAccountDialog isOpen={showDeleteAccount} onClose={() => setShowDeleteAccount(false)} />

                <RwgpsSaveConfirmDialog
                    isOpen={showRwgpsSaveConfirm}
                    onClose={() => { setShowRwgpsSaveConfirm(false); pendingRwgpsSaveNameRef.current = null; }}
                    onContinue={handleRwgpsSaveConfirm}
                />

                <DetourToleranceDialog
                    isOpen={showDetourDialog}
                    initialMeters={detourToleranceM}
                    onClose={() => setShowDetourDialog(false)}
                    onConfirm={(m) => { setDetourToleranceM(m); setShowDetourDialog(false); handleGenerate(false, m); }}
                />
                <RouteNameDialog
                    isOpen={showRouteNameDialog}
                    initialName={routeName}
                    onClose={() => setShowRouteNameDialog(false)}
                    onConfirm={handleRouteNameConfirm}
                />

                <ExportTipsDialog
                    isOpen={showExportTips}
                    onClose={() => { setShowExportTips(false); pendingExportTargetRef.current = null; }}
                    onContinue={handleExportTipsContinue}
                    activityMode={activityMode}
                />

                {rwgpsUploadResult && (
                    <RwgpsSuccessDialog
                        routeUrl={rwgpsUploadResult.routeUrl}
                        onClose={() => setRwgpsUploadResult(null)}
                    />
                )}

                {/* Not mounted until preloaded or opened: rendering it closed any earlier would download its chunk
                    right away. Once mounted it stays, so reopening shows the last numbers while they refresh. */}
                {(chartsPreloaded || showStats) && (
                    <StatsDialog
                        isOpen={showStats}
                        onClose={() => setShowStats(false)}
                        riddenRoads={stravaRoads}
                        activityElevations={stravaElevations}
                        activityTypes={stravaTypes}
                        stravaCredentials={stravaCredentials}
                        activityMode={activityMode}
                    />
                )}

                {error && (
                    <ErrorDialog
                        message={error.message}
                        trace={error.trace}
                        onClose={() => setError(null)}
                    />
                )}

                {isAreaRiddenOpen && <AreaRiddenDialog onClose={closeAreaRidden} />}

                <HowToDialog isOpen={showHowTo} onClose={closeHowTo} activityMode={activityMode} />

                {/* Suppressed while the how-to tour is open -- this gate's own
                    backdrop-blur otherwise sits between the tour's spotlight
                    overlay and the page, blurring whatever the tour is
                    highlighting (see the Strava-connect gate above for the
                    same pattern). It reappears once the tour closes if the
                    user still hasn't chosen a mode. */}
                {showActivityModePrompt && !showHowTo && (
                    <div className="fixed inset-0 z-[2100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
                        <div className="bg-white rounded-xl shadow-2xl w-full max-w-sm p-6 text-center">
                            <h2 className="text-lg font-bold text-gray-900 mb-2">What are you using StreetSweep for?</h2>
                            <p className="text-sm text-gray-500 mb-5">This decides which Strava activities count as roads you&apos;ve covered. You can change it later in Preferences.</p>
                            <div className="flex gap-3">
                                <button
                                    onClick={() => chooseActivityMode('cycling')}
                                    className="flex-1 flex flex-col items-center gap-1.5 px-4 py-3 rounded-lg border border-gray-300 text-sm font-semibold text-gray-800 hover:bg-indigo-50 hover:border-indigo-300"
                                >
                                    <Bike className="w-5 h-5" />
                                    Cycling
                                </button>
                                <button
                                    onClick={() => chooseActivityMode('running')}
                                    className="flex-1 flex flex-col items-center gap-1.5 px-4 py-3 rounded-lg border border-gray-300 text-sm font-semibold text-gray-800 hover:bg-indigo-50 hover:border-indigo-300"
                                >
                                    <Footprints className="w-5 h-5" />
                                    Running
                                </button>
                            </div>
                        </div>
                    </div>
                )}
                <button
                    onClick={() => setShowHowTo(true)}
                    title="How to use StreetSweep"
                    className={`fixed ${elevationData ? 'bottom-[13rem] max-md:bottom-[calc(13rem+61px)]' : 'bottom-12 max-md:bottom-[calc(3rem+61px)]'} left-4 z-[1100] w-9 h-9 rounded-full bg-white border border-gray-200 shadow-lg text-indigo-600 font-bold hover:bg-gray-50 flex items-center justify-center transition-[bottom]`}
                >
                    ?
                </button>
            </div>
        </main>
    );
}
