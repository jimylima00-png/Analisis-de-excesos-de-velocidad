import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import type {
  DatasetState,
  FilterStatus,
  ManualOverride,
  MapStyle,
  OsmWay,
  PlateAssignmentDataset,
  PointRow,
  RoadColor,
  RoadGroup,
} from '../types/geo';
import { getPointPopupSummary, resolveReportColumns, type ReportColumnMap } from '../utils/excel';
import { isEffectiveInside, mpp, ZMAX, ZMAX_SAT } from '../utils/geoMath';
import { fetchViewportWays, getWayHexColor } from '../utils/overpassAnalysis';
import { tileData } from '../utils/rasterAnalysis';
import { satTileData } from '../utils/satelliteAnalysis';

interface MapPanelProps {
  state: DatasetState;
  plateAssignments?: PlateAssignmentDataset | null;
  mapStyle: MapStyle;
  filterStatus: FilterStatus;
  searchQuery: string;
  showRoads: boolean;
  showMask: boolean;
  showLabels: boolean;
  clusterPoints: boolean;
  enabledGroups: Record<RoadGroup, boolean>;
  enabledColors?: Record<RoadColor, boolean>;
  selectedPointId: number | null;
  selectedPlate: string;
  selectedRoadColor: string;
  minSpeedKmh: number;
  showTrajectory: boolean;
  analyzing: boolean;
  progressMsg: string;
  progressPct: number;
  fitTrigger: number;
  onSelectPoint: (id: number) => void;
  onOverridePoint?: (id: number, override: ManualOverride) => void;
  onMapStyleChange?: (style: MapStyle) => void;
  onCancelAnalysis: () => void;
}

const iconCache: Record<string, L.DivIcon> = {};
function getPinIcon(color: string, isOverridden: boolean): L.DivIcon {
  const key = `${color}_${isOverridden ? '1' : '0'}`;
  if (!iconCache[key]) {
    const ring = isOverridden ? '<circle cx="14" cy="13.8" r="8.2" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-dasharray="2 2"/>' : '';
    iconCache[key] = L.divIcon({
      className: 'arrow-ic',
      iconSize: [22, 32],
      iconAnchor: [11, 32],
      popupAnchor: [0, -30],
      tooltipAnchor: [0, -30],
      html: `<svg width="22" height="32" viewBox="0 0 28 40"><path d="M14 .8C6.5.8.8 6.7.8 13.6c0 5 2.5 9 4.9 12.6C8.6 30.7 14 39.2 14 39.2s5.4-8.5 8.3-13c2.4-3.6 4.9-7.6 4.9-12.6C27.2 6.7 21.5.8 14 .8z" fill="${color}" stroke="rgba(0,0,0,.38)" stroke-width="1.4"/>${ring}<circle cx="14" cy="13.8" r="5" fill="#fff"/></svg>`,
    });
  }
  return iconCache[key];
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

function parseTimestampMs(ts: string): number {
  const s = ts.trim();
  if (!s) return Number.NaN;
  const iso = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (iso) {
    return Date.UTC(
      Number(iso[1]),
      Number(iso[2]) - 1,
      Number(iso[3]),
      Number(iso[4] ?? 0),
      Number(iso[5] ?? 0),
      Number(iso[6] ?? 0)
    );
  }
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])?\.?\s*m?\.?)?/i);
  if (dmy) {
    let yr = Number(dmy[3]);
    if (yr < 100) yr += 2000;
    let hh = Number(dmy[4] ?? 0);
    const ap = (dmy[7] || '').toLowerCase();
    if (ap === 'p' && hh < 12) hh += 12;
    if (ap === 'a' && hh === 12) hh = 0;
    return Date.UTC(yr, Number(dmy[2]) - 1, Number(dmy[1]), hh, Number(dmy[5] ?? 0), Number(dmy[6] ?? 0));
  }
  const direct = Date.parse(s);
  return Number.isFinite(direct) ? direct : Number.NaN;
}

function buildPopupHtml(
  r: PointRow,
  state: DatasetState,
  plateAssignments: PlateAssignmentDataset | null | undefined,
  reportCols: ReportColumnMap,
  canAudit: boolean
): string {
  const summary = getPointPopupSummary(state, r, plateAssignments, reportCols);
  const lab = (a: string, b: string) =>
    `<tr><td style="padding:3px 12px 3px 0;color:#64748b;white-space:nowrap">${a}</td><td style="padding:3px 0;font-weight:600;color:#0f172a">${esc(b)}</td></tr>`;

  const rows =
    lab('Fecha', summary.fecha) +
    lab('Placa', summary.placa) +
    lab('Alias', summary.alias) +
    lab('Conductor', summary.conductor) +
    lab('Velocidad', summary.velocidad);

  let auditBtns = '';
  if (state.analyzed && canAudit) {
    auditBtns = `<div style="display:flex;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid #e2e8f0">
      <button type="button" data-audit="in" style="flex:1;padding:4px 8px;border-radius:6px;border:1px solid #16a34a;background:${r.manualOverride === 'in' ? '#16a34a' : '#f0fdf4'};color:${r.manualOverride === 'in' ? '#fff' : '#15803d'};font-size:11px;font-weight:600;cursor:pointer">✓ Confirmar Dentro</button>
      <button type="button" data-audit="out" style="flex:1;padding:4px 8px;border-radius:6px;border:1px solid #dc2626;background:${r.manualOverride === 'out' ? '#dc2626' : '#fef2f2'};color:${r.manualOverride === 'out' ? '#fff' : '#b91c1c'};font-size:11px;font-weight:600;cursor:pointer">✕ Marcar Fuera</button>
      ${r.manualOverride !== null ? `<button type="button" data-audit="auto" style="padding:4px 8px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;color:#475569;font-size:11px;cursor:pointer" title="Restaurar automático">↺</button>` : ''}
    </div>`;
  }

  return `<div style="font-family:'Plus Jakarta Sans',sans-serif;min-width:210px"><table style="font-size:12px;border-collapse:collapse;width:100%">${rows}</table>${auditBtns}</div>`;
}

function buildPopupElement(
  r: PointRow,
  state: DatasetState,
  plateAssignments: PlateAssignmentDataset | null | undefined,
  reportCols: ReportColumnMap,
  canAudit: boolean,
  onAudit: (action: 'in' | 'out' | 'auto') => void
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = buildPopupHtml(r, state, plateAssignments, reportCols, canAudit);
  L.DomEvent.disableClickPropagation(wrapper);
  if (canAudit) {
    wrapper.querySelectorAll<HTMLButtonElement>('[data-audit]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        L.DomEvent.preventDefault(ev);
        const action = btn.getAttribute('data-audit');
        if (action === 'in' || action === 'out' || action === 'auto') {
          onAudit(action);
        }
      });
    });
  }
  return wrapper;
}

export function MapPanel({
  state,
  plateAssignments = null,
  mapStyle,
  filterStatus,
  searchQuery,
  showRoads,
  showMask,
  showLabels,
  clusterPoints,
  enabledGroups,
  enabledColors,
  selectedPointId,
  selectedPlate,
  selectedRoadColor,
  minSpeedKmh,
  showTrajectory,
  analyzing,
  progressMsg,
  progressPct,
  fitTrigger,
  onSelectPoint,
  onOverridePoint,
  onMapStyleChange,
  onCancelAnalysis,
}: MapPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const baseLayersRef = useRef<Record<MapStyle, L.TileLayer> | null>(null);
  const currentStyleRef = useRef<MapStyle>(mapStyle);
  const onMapStyleChangeRef = useRef(onMapStyleChange);
  onMapStyleChangeRef.current = onMapStyleChange;
  const onSelectPointRef = useRef(onSelectPoint);
  onSelectPointRef.current = onSelectPoint;
  const onOverridePointRef = useRef(onOverridePoint);
  onOverridePointRef.current = onOverridePoint;
  const popupOpenedIdRef = useRef<number | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | L.MarkerClusterGroup | null>(null);
  const trajectoryLayerRef = useRef<L.LayerGroup | null>(null);
  const roadsLayerRef = useRef<L.LayerGroup | null>(null);
  const maskLayerRef = useRef<L.GridLayer | null>(null);
  const radarLayerRef = useRef<L.LayerGroup | null>(null);
  const highlightLayerRef = useRef<L.Polyline | null>(null);
  const markerByIdRef = useRef<Record<number, L.Marker>>({});
  const roadLinesRef = useRef<Array<{ way: OsmWay; pl: L.Polyline; casing: L.Polyline }>>([]);
  const viewportWaysRef = useRef<OsmWay[]>([]);
  const viewportWayIdsRef = useRef<Record<number, number>>({});
  const fetchedCellsRef = useRef<Set<string>>(new Set());
  const [roadVersion, setRoadVersion] = useState(0);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, { maxZoom: ZMAX_SAT });
    const satHybrid = L.tileLayer('https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
      subdomains: '0123',
      maxZoom: ZMAX_SAT,
      maxNativeZoom: ZMAX_SAT,
      attribution: '&copy; Google Satélite',
    });
    const satEsri = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: ZMAX_SAT, maxNativeZoom: 18, attribution: 'Tiles &copy; Esri' }
    );
    const osm = L.tileLayer('https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png', {
      subdomains: 'abc',
      maxZoom: ZMAX_SAT,
      maxNativeZoom: ZMAX,
      attribution: '&copy; OpenStreetMap contributors · OSM France',
    });

    const layers: Record<MapStyle, L.TileLayer> = {
      sat_hybrid: satHybrid,
      sat_esri: satEsri,
      osm,
    };
    baseLayersRef.current = layers;

    layers[currentStyleRef.current].addTo(map);
    L.control.layers(
      {
        'Satélite (con rótulos)': satHybrid,
        'Satélite puro (Esri)': satEsri,
        'OpenStreetMap (cartografía)': osm,
      },
      undefined,
      { position: 'topright' }
    ).addTo(map);

    map.on('baselayerchange', (e: L.LayersControlEvent) => {
      const next: MapStyle =
        e.layer === satHybrid ? 'sat_hybrid' : e.layer === satEsri ? 'sat_esri' : 'osm';
      if (currentStyleRef.current !== next) {
        currentStyleRef.current = next;
        onMapStyleChangeRef.current?.(next);
      }
    });

    map.setView([-12.05, -77.04], 8);

    map.on('zoomend', () => {
      const z = map.getZoom();
      roadLinesRef.current.forEach(({ way, pl, casing }) => {
        const wPx = Math.max(4, (2 * way.half) / mpp(way.lat, z));
        pl.setStyle({ weight: wPx });
        casing.setStyle({ weight: wPx + 3 });
      });
    });

    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
      baseLayersRef.current = null;
    };
  }, []);

  // Sync base tile layer when mapStyle prop changes from controls
  useEffect(() => {
    const map = mapRef.current;
    const layers = baseLayersRef.current;
    if (!map || !layers || currentStyleRef.current === mapStyle) return;
    Object.values(layers).forEach((layer) => {
      if (map.hasLayer(layer)) map.removeLayer(layer);
    });
    layers[mapStyle].addTo(map);
    currentStyleRef.current = mapStyle;
  }, [mapStyle]);

  // Draw markers whenever data/filters/options change
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (markersLayerRef.current) {
      map.removeLayer(markersLayerRef.current);
      markersLayerRef.current = null;
    }
    markerByIdRef.current = {};

    const clearHighlight = () => {
      if (highlightLayerRef.current) {
        map.removeLayer(highlightLayerRef.current);
        highlightLayerRef.current = null;
      }
    };

    const group = clusterPoints
      ? L.markerClusterGroup({
          maxClusterRadius: 30,
          spiderfyOnMaxZoom: true,
          showCoverageOnHover: false,
          chunkedLoading: true,
          spiderLegPolylineOptions: { weight: 1.5, color: '#64748b', opacity: 0.7 },
        })
      : L.layerGroup();

    const q = searchQuery.trim().toLowerCase();
    const reportCols = resolveReportColumns(state);
    const bounds: [number, number][] = [];
    const markers: L.Marker[] = [];
    const byPlate: Record<string, Array<{ id: number; tsMs: number; coords: [number, number] }>> = {};

    state.rows.forEach((r) => {
      if (!r.valid) return;
      if (selectedPlate && r.plate !== selectedPlate) return;
      if (selectedRoadColor && r.roadColor !== selectedRoadColor) return;
      if (minSpeedKmh > 0 && (r.speedKmh == null || r.speedKmh < minSpeedKmh)) return;

      const effIn = isEffectiveInside(r);

      if (state.analyzed) {
        if (filterStatus === 'in' && !effIn) return;
        if (filterStatus === 'out' && effIn) return;
        if (filterStatus === 'doubtful' && r.confidence !== 'dudosa') return;
        if (filterStatus === 'overridden' && r.manualOverride === null) return;
      }

      if (q) {
        const hay = `${r.plate} ${r.road} ${r.id} ${r.roadColor || ''} ${r.roadType || ''}`.toLowerCase();
        if (!hay.includes(q)) return;
      }

      if (r.plate) {
        if (!byPlate[r.plate]) byPlate[r.plate] = [];
        byPlate[r.plate].push({
          id: r.id,
          tsMs: parseTimestampMs(r.timestamp),
          coords: [r.lat, r.lon],
        });
      }

      const isTolOnly = state.analyzed && r.manualOverride === null && Boolean(r.inToleranceOnly);
      const color = !state.analyzed
        ? '#2563eb'
        : isTolOnly
        ? '#d97706'
        : effIn
        ? '#16a34a'
        : '#dc2626';
      const marker = L.marker([r.lat, r.lon], {
        icon: getPinIcon(color, r.manualOverride !== null),
        riseOnHover: true,
      });

      marker.bindPopup(
        () =>
          buildPopupElement(r, state, plateAssignments, reportCols, Boolean(onOverridePointRef.current), (action) => {
            marker.closePopup();
            if (action === 'in') onOverridePointRef.current?.(r.id, 'in');
            else if (action === 'out') onOverridePointRef.current?.(r.id, 'out');
            else onOverridePointRef.current?.(r.id, null);
          }),
        { maxWidth: 320 }
      );
      marker.on('popupopen', () => {
        popupOpenedIdRef.current = r.id;
        onSelectPointRef.current(r.id);
        clearHighlight();
        if (r.wayObj) {
          highlightLayerRef.current = L.polyline(r.wayObj.pts, {
            color: '#d946ef',
            weight: 5,
            opacity: 0.9,
            interactive: false,
          }).addTo(map);
        }
      });
      marker.on('popupclose', clearHighlight);

      if (r.plate) {
        marker.bindTooltip(esc(r.plate), {
          permanent: showLabels,
          direction: 'top',
          offset: [0, 0],
          className: 'mat-tooltip',
        });
      }

      markerByIdRef.current[r.id] = marker;
      markers.push(marker);
      bounds.push([r.lat, r.lon]);
    });

    if ('addLayers' in group && typeof group.addLayers === 'function') {
      group.addLayers(markers);
    } else {
      markers.forEach((m) => group.addLayer(m));
    }

    group.addTo(map);
    markersLayerRef.current = group;

    if (trajectoryLayerRef.current) {
      map.removeLayer(trajectoryLayerRef.current);
      trajectoryLayerRef.current = null;
    }
    if (showTrajectory) {
      const tg = L.layerGroup();
      Object.values(byPlate).forEach((items) => {
        if (items.length >= 2) {
          const sortedPts = [...items]
            .sort((a, b) => {
              const aOk = Number.isFinite(a.tsMs);
              const bOk = Number.isFinite(b.tsMs);
              if (aOk && bOk && a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
              return a.id - b.id;
            })
            .map((it) => it.coords);
          L.polyline(sortedPts, {
            color: '#2563eb',
            weight: 2.5,
            opacity: 0.7,
            dashArray: '6 5',
            interactive: false,
          }).addTo(tg);
        }
      });
      tg.addTo(map);
      trajectoryLayerRef.current = tg;
    }

    if (fitTrigger > 0 && bounds.length) {
      map.fitBounds(bounds, { padding: [44, 44], maxZoom: 17 });
    }
  }, [
    state,
    plateAssignments,
    filterStatus,
    searchQuery,
    selectedPlate,
    selectedRoadColor,
    minSpeedKmh,
    showTrajectory,
    showLabels,
    clusterPoints,
    fitTrigger,
  ]);

  // Fetch adjoining viewport OSM highway ways so the full visible road is filled over satellite
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !showRoads || !state.analyzed || analyzing) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let ctl: AbortController | null = null;

    const loadVisibleWays = () => {
      if (map.getZoom() < 12) return;
      const b = map.getBounds();
      if (ctl) ctl.abort();
      ctl = new AbortController();

      // Seed knownIds with both state.wayIds and viewportWayIds
      const knownIds: Record<number, number> = { ...state.wayIds, ...viewportWayIdsRef.current };
      fetchViewportWays(
        {
          south: b.getSouth(),
          west: b.getWest(),
          north: b.getNorth(),
          east: b.getEast(),
        },
        enabledGroups,
        fetchedCellsRef.current,
        knownIds,
        ctl.signal
      )
        .then((added) => {
          if (added.length > 0) {
            added.forEach((w) => {
              if (!viewportWayIdsRef.current[w.id]) {
                viewportWayIdsRef.current[w.id] = 1;
                viewportWaysRef.current.push(w);
              }
            });
            setRoadVersion((v) => v + 1);
          }
        })
        .catch(() => {
          // Ignore silent viewport fetch errors or aborts
        });
    };

    const scheduleLoad = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(loadVisibleWays, 350);
    };

    scheduleLoad();
    map.on('moveend', scheduleLoad);

    return () => {
      if (timer) clearTimeout(timer);
      if (ctl) ctl.abort();
      map.off('moveend', scheduleLoad);
    };
  }, [showRoads, state.analyzed, state.wayIds, analyzing, enabledGroups, fitTrigger]);

  // Draw OSM road ribbons over the map/satellite layer
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (roadsLayerRef.current) {
      map.removeLayer(roadsLayerRef.current);
      roadsLayerRef.current = null;
    }
    roadLinesRef.current = [];

    if (!showRoads) return;

    const seenIds = new Set<number>();
    const combinedWays: OsmWay[] = [];
    for (const w of state.ways) {
      if (!seenIds.has(w.id)) {
        seenIds.add(w.id);
        combinedWays.push(w);
      }
    }
    for (const w of viewportWaysRef.current) {
      if (!seenIds.has(w.id)) {
        seenIds.add(w.id);
        combinedWays.push(w);
      }
    }

    if (!combinedWays.length) return;

    const rg = L.layerGroup();
    const z = map.getZoom();

    combinedWays.forEach((w) => {
      if (!enabledGroups[w.grp]) return;
      if (enabledColors && w.roadColor && !enabledColors[w.roadColor]) return;
      const color = getWayHexColor(w.kind);
      const wPx = Math.max(4, (2 * w.half) / mpp(w.lat, z));
      const casing = L.polyline(w.pts, {
        color: '#0f172a',
        weight: wPx + 3,
        opacity: 0.4,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(rg);
      const pl = L.polyline(w.pts, {
        color,
        weight: wPx,
        opacity: 0.65,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(rg);
      roadLinesRef.current.push({ way: w, pl, casing });
    });

    rg.addTo(map);
    roadsLayerRef.current = rg;
  }, [showRoads, state.ways, enabledGroups, enabledColors, roadVersion]);

  // Draw raster mask overlay
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (maskLayerRef.current) {
      map.removeLayer(maskLayerRef.current);
      maskLayerRef.current = null;
    }

    if (!showMask || (state.mode !== 'esri' && state.mode !== 'hybrid' && state.mode !== 'sat') || !state.analyzed) return;

    const activeTileMap = state.mode === 'sat' ? satTileData : tileData;
    const z = state.zA;
    const prefix = `${z}/`;
    const maskCanvasCache: Record<string, HTMLCanvasElement> = {};

    // Pre-index non-empty analyzed tiles at zoom z so zooming out never triggers thousands of tiles
    const analyzedTiles: Array<{ key: string; x: number; y: number }> = [];
    for (const key of Object.keys(activeTileMap)) {
      if (!key.startsWith(prefix)) continue;
      const d = activeTileMap[key];
      if (!d?.bits) continue;
      let hasAny = false;
      for (let b = 0; b < 8192; b++) {
        if (d.bits[b] !== 0) {
          hasAny = true;
          break;
        }
      }
      if (!hasAny) continue;
      const parts = key.split('/');
      const tx = Number(parts[1]);
      const ty = Number(parts[2]);
      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        analyzedTiles.push({ key, x: tx, y: ty });
      }
    }

    const renderTileCanvas = (key: string): HTMLCanvasElement | null => {
      if (maskCanvasCache[key]) return maskCanvasCache[key];
      const d = activeTileMap[key];
      if (!d?.bits) return null;

      const c = document.createElement('canvas');
      c.width = 256;
      c.height = 256;
      const ctx = c.getContext('2d');
      if (!ctx) return c;

      const im = ctx.createImageData(256, 256);
      const px = im.data;
      const bits = d.bits;
      const cmap = d.colorMap;
      for (let i = 0; i < 65536; i++) {
        if ((bits[i >> 3] >> (i & 7)) & 1) {
          const cCode = cmap ? cmap[i] : 0;
          const off = i * 4;
          if (cCode === 1) {
            px[off] = 59;
            px[off + 1] = 130;
            px[off + 2] = 246;
            px[off + 3] = 190;
          } else if (cCode === 2) {
            px[off] = 22;
            px[off + 1] = 163;
            px[off + 2] = 74;
            px[off + 3] = 190;
          } else if (cCode === 3) {
            px[off] = 220;
            px[off + 1] = 38;
            px[off + 2] = 38;
            px[off + 3] = 190;
          } else if (cCode === 4) {
            px[off] = 234;
            px[off + 1] = 179;
            px[off + 2] = 8;
            px[off + 3] = 190;
          } else {
            px[off] = 217;
            px[off + 1] = 70;
            px[off + 2] = 239;
            px[off + 3] = 160;
          }
        }
      }
      ctx.putImageData(im, 0, 0);
      maskCanvasCache[key] = c;
      return c;
    };

    const MaskLayer = L.GridLayer.extend({
      createTile: (coords: L.Coords) => {
        const t = document.createElement('canvas');
        t.width = 256;
        t.height = 256;

        if (coords.z === z) {
          const src = renderTileCanvas(`${z}/${coords.x}/${coords.y}`);
          if (src) {
            const ctx = t.getContext('2d');
            ctx?.drawImage(src, 0, 0);
          }
          return t;
        }

        const dz = z - coords.z;
        if (dz > 0 && dz <= 12) {
          const scale = Math.pow(2, dz);
          const baseX = coords.x * scale;
          const baseY = coords.y * scale;
          const subSize = 256 / scale;
          const drawSize = Math.max(1.5, subSize);
          let ctx: CanvasRenderingContext2D | null = null;

          for (let k = 0; k < analyzedTiles.length; k++) {
            const tile = analyzedTiles[k];
            if (
              tile.x >= baseX &&
              tile.x < baseX + scale &&
              tile.y >= baseY &&
              tile.y < baseY + scale
            ) {
              const src = renderTileCanvas(tile.key);
              if (src) {
                if (!ctx) ctx = t.getContext('2d');
                if (ctx) {
                  const dx = (tile.x - baseX) * subSize;
                  const dy = (tile.y - baseY) * subSize;
                  ctx.drawImage(src, dx, dy, drawSize, drawSize);
                }
              }
            }
          }
        }

        return t;
      },
    });

    const ml = new (MaskLayer as unknown as new (opts: L.GridLayerOptions) => L.GridLayer)({
      minZoom: 7,
      maxNativeZoom: z,
      maxZoom: ZMAX_SAT,
      zIndex: 5,
    });
    ml.addTo(map);
    maskLayerRef.current = ml;

    return () => {
      if (maskLayerRef.current && mapRef.current) {
        mapRef.current.removeLayer(maskLayerRef.current);
        maskLayerRef.current = null;
      }
    };
  }, [showMask, state.mode, state.zA, state.analyzed, state.ways, state.rows, enabledGroups, enabledColors]);

  // Draw circular radial radar directly under drop tips (3 consecutive lines, dashed centerline, or OSM ribbon guide)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (radarLayerRef.current) {
      map.removeLayer(radarLayerRef.current);
      radarLayerRef.current = null;
    }

    if (state.mode !== 'sat' || !state.analyzed) return;

    const rg = L.layerGroup().addTo(map);
    radarLayerRef.current = rg;
    let rafId = 0;
    let pulseCircle: L.Circle | null = null;
    let pulseTargetMax = 0;

    const drawRadars = () => {
      rg.clearLayers();
      pulseCircle = null;
      pulseTargetMax = 0;

      const zoom = map.getZoom();
      const mapBounds = map.getBounds().pad(0.15);
      const q = searchQuery.trim().toLowerCase();

      state.rows.forEach((r) => {
        if (!r.valid || !r.satRadar || r.satRadar.polygon.length < 3) return;
        const isSel = r.id === selectedPointId;
        if (!isSel && zoom < 15) return;
        if (!isSel && !mapBounds.contains([r.lat, r.lon])) return;

        if (!isSel) {
          if (selectedPlate && r.plate !== selectedPlate) return;
          if (selectedRoadColor && r.roadColor !== selectedRoadColor) return;
          if (minSpeedKmh > 0 && (r.speedKmh == null || r.speedKmh < minSpeedKmh)) return;
          const effIn = isEffectiveInside(r);
          if (filterStatus === 'in' && !effIn) return;
          if (filterStatus === 'out' && effIn) return;
          if (filterStatus === 'doubtful' && r.confidence !== 'dudosa') return;
          if (filterStatus === 'overridden' && r.manualOverride === null) return;
          if (q) {
            const hay = `${r.plate} ${r.road} ${r.id} ${r.roadColor || ''} ${r.roadType || ''}`.toLowerCase();
            if (!hay.includes(q)) return;
          }
        }

        const radar = r.satRadar;
        const strokeColor = radar.accepted ? '#16a34a' : '#dc2626';
        const fillColor = radar.accepted ? '#22c55e' : '#ef4444';

        // Outer circular radar horizon (12 m scan envelope) centered right under the drop tip
        L.circle([r.lat, r.lon], {
          radius: 12,
          color: strokeColor,
          weight: 1,
          opacity: isSel ? 0.28 : 0.14,
          dashArray: '3 5',
          fill: false,
          interactive: false,
        }).addTo(rg);

        // Radar footprint polygon(s) clamped at detected boundaries (bordes de vía, tierra, rocas)
        L.polygon(radar.polygon, {
          color: strokeColor,
          weight: isSel ? 2 : 1.3,
          opacity: isSel ? 0.9 : 0.7,
          dashArray: '4 3',
          fillColor,
          fillOpacity: isSel ? 0.24 : 0.16,
          interactive: false,
        }).addTo(rg);
        if (radar.extraPolygons?.length) {
          radar.extraPolygons.forEach((extraPoly) => {
            if (extraPoly.length < 3) return;
            L.polygon(extraPoly, {
              color: strokeColor,
              weight: isSel ? 2 : 1.3,
              opacity: isSel ? 0.85 : 0.65,
              dashArray: '4 3',
              fillColor,
              fillOpacity: isSel ? 0.2 : 0.14,
              interactive: false,
            }).addTo(rg);
          });
        }

        // Concentric radar range rings centered right under the drop tip
        const ringHorizonM = Math.max(radar.maxRadiusM, 4.5);
        for (const ringM of [2.0, 4.0, 6.0, 8.0]) {
          if (ringM <= ringHorizonM - 0.3) {
            L.circle([r.lat, r.lon], {
              radius: ringM,
              color: strokeColor,
              weight: 1,
              opacity: isSel ? 0.45 : 0.3,
              dashArray: '2 4',
              fill: false,
              interactive: false,
            }).addTo(rg);
          }
        }

        // Detected interior centerline ("línea media de la vía") markers
        if (radar.centerlinePts.length > 0) {
          radar.centerlinePts.forEach((pt) => {
            L.circleMarker(pt, {
              radius: isSel ? 3.2 : 2.2,
              color: '#0f172a',
              weight: 1,
              fillColor: '#facc15',
              fillOpacity: 0.95,
              interactive: false,
            }).addTo(rg);
          });
        }

        // Growing concentric radar sweep ring on the selected drop
        if (isSel && radar.maxRadiusM > 0.5) {
          pulseTargetMax = radar.maxRadiusM;
          pulseCircle = L.circle([r.lat, r.lon], {
            radius: 0.4,
            color: radar.accepted ? '#22c55e' : '#ef4444',
            weight: 2,
            opacity: 0.85,
            fill: false,
            interactive: false,
          }).addTo(rg);
        }
      });
    };

    drawRadars();
    map.on('zoomend moveend', drawRadars);

    const startTs = performance.now();
    const tick = (now: number) => {
      if (pulseCircle && pulseTargetMax > 0.5) {
        const phase = ((now - startTs) % 1800) / 1800;
        const rad = 0.4 + phase * (pulseTargetMax - 0.4);
        pulseCircle.setRadius(rad);
        pulseCircle.setStyle({ opacity: Math.max(0.15, (1 - phase) * 0.85) });
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      map.off('zoomend moveend', drawRadars);
      if (radarLayerRef.current && mapRef.current) {
        mapRef.current.removeLayer(radarLayerRef.current);
        radarLayerRef.current = null;
      }
    };
  }, [
    state,
    showMask,
    selectedPointId,
    filterStatus,
    searchQuery,
    selectedPlate,
    selectedRoadColor,
    minSpeedKmh,
  ]);

  // Pan to selected point when selected from table (without re-opening/shifting a popup clicked directly on map)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || selectedPointId == null) return;
    if (popupOpenedIdRef.current === selectedPointId) {
      popupOpenedIdRef.current = null;
      return;
    }
    const marker = markerByIdRef.current[selectedPointId];
    if (!marker) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const targetZoom = Math.max(map.getZoom(), state.mode === 'sat' ? ZMAX_SAT : 18);
    const group = markersLayerRef.current as
      | (L.MarkerClusterGroup & { zoomToShowLayer?: (layer: L.Layer, cb: () => void) => void })
      | null;

    if (group && typeof group.zoomToShowLayer === 'function') {
      group.zoomToShowLayer(marker, () => {
        map.setView(marker.getLatLng(), Math.max(map.getZoom(), targetZoom), { animate: true });
        timer = setTimeout(() => {
          if (mapRef.current && !marker.isPopupOpen()) marker.openPopup();
        }, 200);
      });
    } else {
      map.setView(marker.getLatLng(), targetZoom, { animate: true });
      timer = setTimeout(() => {
        if (mapRef.current && !marker.isPopupOpen()) marker.openPopup();
      }, 200);
    }

    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [selectedPointId, state.mode]);

  return (
    <div className="relative rounded-xl border border-[#b9c1c3]/80 dark:border-slate-800 overflow-hidden bg-[#e4ebf4]/40 dark:bg-slate-900">
      <div ref={containerRef} className="w-full h-[540px] z-0" />

      {analyzing && (
        <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-[#052c5c]/30 backdrop-blur-[1px]">
          <div className="bg-white dark:bg-slate-900 border border-[#b9c1c3] dark:border-slate-700 border-t-4 border-t-[#084793] rounded-xl p-5 shadow-xl max-w-sm w-full mx-4">
            <div className="flex items-center gap-3 mb-3">
              <div className="w-5 h-5 border-2 border-[#b9c1c3] dark:border-slate-700 border-t-[#084793] rounded-full animate-spin shrink-0" />
              <span className="text-sm font-semibold text-[#052c5c] dark:text-slate-100">Analizando coordenadas</span>
            </div>
            <p className="text-xs text-[#5c666a] dark:text-slate-400 mb-3">{progressMsg}</p>
            <div className="w-full h-1.5 bg-[#e4ebf4] dark:bg-slate-800 rounded-full overflow-hidden mb-3">
              <div
                className="h-full bg-[#084793] transition-all duration-200"
                style={{ width: `${Math.max(4, progressPct)}%` }}
              />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs font-mono tabular-nums text-[#5c666a] dark:text-slate-400">{progressPct}%</span>
              <button
                type="button"
                onClick={onCancelAnalysis}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-[#b9c1c3] dark:border-slate-700 text-[#052c5c] dark:text-slate-200 hover:bg-[#e4ebf4]/60 dark:hover:bg-slate-800 transition-colors"
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
