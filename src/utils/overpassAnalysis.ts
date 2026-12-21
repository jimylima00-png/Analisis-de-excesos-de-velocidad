import type { DatasetState, OsmWay, PointRow, RoadColor, RoadGroup } from '../types/geo';
import { getPeruRoadCenterToEdgeM, PERU_HALF_WIDTH_DEFAULTS } from '../data/peruRoadsGeometry';
import { MAXTOL, mpp, proj, ZMAX } from './geoMath';

const CELL = 0.003;
const CHUNK = 12;
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];
const EXCL =
  'footway|path|steps|cycleway|pedestrian|bridleway|corridor|platform|proposed|construction|raceway|elevator';
const EXCL_RE = new RegExp(`^(${EXCL})$`);

export const GROUP_COLOR: Record<RoadGroup, string> = {
  main: '#2563eb',
  sec: '#ca8a04',
  local: '#0ea5e9',
  svc: '#6b7280',
};

export function getRoadColorAndType(kind: string): { roadColor: import('../types/geo').RoadColor | null; roadType: string } {
  if (kind.startsWith('motorway')) {
    return { roadColor: 'Azul', roadType: 'Autopista (Vía Rápida)' };
  }
  if (kind.startsWith('trunk')) {
    return { roadColor: 'Verde', roadType: 'Carretera Troncal' };
  }
  if (kind.startsWith('primary')) {
    return { roadColor: 'Rojo', roadType: 'Carretera Primaria' };
  }
  if (kind.startsWith('secondary') || kind.startsWith('tertiary')) {
    return { roadColor: 'Amarillo', roadType: 'Carretera Secundaria' };
  }
  return { roadColor: null, roadType: 'Vía Urbana / Local' };
}

export function getWayHexColor(kind: string): string {
  if (kind.startsWith('motorway')) return '#3b82f6'; // Azul
  if (kind.startsWith('trunk')) return '#16a34a'; // Verde
  if (kind.startsWith('primary')) return '#dc2626'; // Rojo
  if (kind.startsWith('secondary') || kind.startsWith('tertiary')) return '#eab308'; // Amarillo
  return '#94a3b8'; // Gris
}

const GROUPS: Record<Exclude<RoadGroup, 'svc'>, string[]> = {
  main: ['motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link'],
  sec: ['secondary', 'secondary_link', 'tertiary', 'tertiary_link'],
  local: ['unclassified', 'residential', 'living_street', 'road'],
};

const HALF: Record<string, number> = PERU_HALF_WIDTH_DEFAULTS;

function grpOf(kind: string): RoadGroup {
  if (GROUPS.main.includes(kind)) return 'main';
  if (GROUPS.sec.includes(kind)) return 'sec';
  if (GROUPS.local.includes(kind)) return 'local';
  return 'svc';
}

function halfWidth(tg: Record<string, string>): number {
  const kind = tg.highway || '';
  if (!tg.width && !tg.lanes && !tg.oneway && HALF[kind] != null) {
    return HALF[kind];
  }
  return getPeruRoadCenterToEdgeM(kind, tg, true);
}

interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

const osmMapBoxCache = new Map<string, OverpassElement[]>();
const OVERPASS_COOLDOWN_MS = 120_000;
let preferOsmMapApiUntil = 0;

function isPreferOsmMapApi(): boolean {
  return Date.now() < preferOsmMapApiUntil;
}

function activateOsmMapFallback(): void {
  preferOsmMapApiUntil = Date.now() + OVERPASS_COOLDOWN_MS;
}

function parseOsmMapJson(data: { elements?: OverpassElement[] }): OverpassElement[] {
  const els = data.elements || [];
  const nodeMap = new Map<number, { lat: number; lon: number }>();
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    if (el.type === 'node' && el.lat != null && el.lon != null) {
      nodeMap.set(el.id, { lat: el.lat, lon: el.lon });
    }
  }
  const ways: OverpassElement[] = [];
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    if (el.type !== 'way' || !el.nodes || !el.tags?.highway) continue;
    if (EXCL_RE.test(el.tags.highway)) continue;
    const geom: Array<{ lat: number; lon: number }> = [];
    for (let j = 0; j < el.nodes.length; j++) {
      const pt = nodeMap.get(el.nodes[j]);
      if (pt) geom.push(pt);
    }
    if (geom.length >= 2) {
      ways.push({ type: 'way', id: el.id, geometry: geom, tags: el.tags });
    }
  }
  return ways;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(to);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchOsmMapBox(
  south: number,
  west: number,
  north: number,
  east: number,
  signal?: AbortSignal,
  depth: number = 0
): Promise<OverpassElement[]> {
  const bboxStr = `${west.toFixed(5)},${south.toFixed(5)},${east.toFixed(5)},${north.toFixed(5)}`;
  const cached = osmMapBoxCache.get(bboxStr);
  if (cached) return cached;

  const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';
  const urls = isFileProtocol
    ? [`https://api.openstreetmap.org/api/0.6/map?bbox=${encodeURIComponent(bboxStr)}`]
    : [
        `/api/osm-map?bbox=${encodeURIComponent(bboxStr)}`,
        `https://api.openstreetmap.org/api/0.6/map?bbox=${encodeURIComponent(bboxStr)}`,
      ];

  let lastErr: unknown = null;
  let sawTooManyNodes = false;
  for (const url of urls) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const res = await fetchWithTimeout(
          url,
          { headers: { Accept: 'application/json' } },
          10000,
          signal
        );
        if (res.status === 400) {
          sawTooManyNodes = true;
          throw new Error('HTTP 400 (bbox demasiado densa)');
        }
        if (res.status === 429 || res.status === 503) {
          lastErr = new Error(`HTTP ${res.status}`);
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 350 * (attempt + 1) + Math.floor(Math.random() * 150)));
            continue;
          }
          throw lastErr;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { elements?: OverpassElement[] };
        const parsed = parseOsmMapJson(json);
        osmMapBoxCache.set(bboxStr, parsed);
        return parsed;
      } catch (e) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        lastErr = e;
        break;
      }
    }
  }

  // Dense urban cells (e.g. Lima) may exceed OSM v0.6 50k node cap; split into 4 quadrants once
  if (sawTooManyNodes && depth < 1) {
    const midLat = (south + north) / 2;
    const midLon = (west + east) / 2;
    const sub = await Promise.all([
      fetchOsmMapBox(south, west, midLat, midLon, signal, depth + 1),
      fetchOsmMapBox(south, midLon, midLat, east, signal, depth + 1),
      fetchOsmMapBox(midLat, west, north, midLon, signal, depth + 1),
      fetchOsmMapBox(midLat, midLon, north, east, signal, depth + 1),
    ]);
    const combined = sub.flat();
    osmMapBoxCache.set(bboxStr, combined);
    return combined;
  }

  throw lastErr instanceof Error ? lastErr : new Error('Sin respuesta de OpenStreetMap');
}

async function overpassQuery(query: string, signal?: AbortSignal): Promise<OverpassElement[]> {
  const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';

  // When hosted, try proxy first with a strict 4.5s timeout so we never stall
  if (!isFileProtocol) {
    try {
      const res = await fetchWithTimeout(
        '/api/overpass',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: query }),
        },
        4500,
        signal
      );
      if (res.ok) {
        const js = await res.json();
        return (js.elements as OverpassElement[]) || [];
      }
    } catch {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
  }

  // Race healthy Overpass mirrors concurrently (5s timeout max)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  try {
    return await Promise.any(
      ENDPOINTS.map(async (endpoint) => {
        const res = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: 'data=' + encodeURIComponent(query),
          },
          5000,
          signal
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const js = await res.json();
        return (js.elements as OverpassElement[]) || [];
      })
    );
  } catch (e) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    throw e instanceof Error ? e : new Error('Sin respuesta de Overpass');
  }
}

function segDistPx(px: number, py: number, pp: [number, number][]): number {
  let minSq = Infinity;
  for (let i = 0; i < pp.length - 1; i++) {
    const ax = pp[i][0];
    const ay = pp[i][1];
    const bx = pp[i + 1][0];
    const by = pp[i + 1][1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 0 ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const cx = ax + t * dx - px;
    const cy = ay + t * dy - py;
    const dSq = cx * cx + cy * cy;
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

interface OsmSpatialIndex {
  ways: OsmWay[];
  gridStep: number;
  cells: Map<string, number[]>;
  longIndices: number[];
}

function buildOsmSpatialIndex(ways: OsmWay[], gridStep: number = 0.01): OsmSpatialIndex {
  const cells = new Map<string, number[]>();
  const longIndices: number[] = [];
  for (let w = 0; w < ways.length; w++) {
    const bb = ways[w].bb;
    const a0 = Math.floor(bb[0] / gridStep);
    const a1 = Math.floor(bb[1] / gridStep);
    const b0 = Math.floor(bb[2] / gridStep);
    const b1 = Math.floor(bb[3] / gridStep);
    if ((a1 - a0 + 1) * (b1 - b0 + 1) > 64) {
      longIndices.push(w);
      continue;
    }
    for (let a = a0; a <= a1; a++) {
      for (let b = b0; b <= b1; b++) {
        const key = `${a}_${b}`;
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(w);
      }
    }
  }
  return { ways, gridStep, cells, longIndices };
}

export function computeOsmDistances(
  rows: PointRow[],
  ways: OsmWay[],
  enabledGroups: Record<RoadGroup, boolean>,
  enabledColors?: Record<RoadColor, boolean>
): void {
  const spatial = buildOsmSpatialIndex(ways);
  const seenStamp = new Uint32Array(ways.length);
  let stamp = 0;

  rows.forEach((r) => {
    r.dist = null;
    r.excess = null;
    r.road = '';
    r.wayId = null;
    r.half = 0;
    r.wayObj = null;
    if (!r.valid) return;

    const P = proj(r.lat, r.lon, ZMAX);
    const m = mpp(r.lat, ZMAX);
    r.x = P[0];
    r.y = P[1];
    r.mpp = m;

    const kx = 111320 * Math.cos((r.lat * Math.PI) / 180);
    const ky = 110574;
    const padLat = (MAXTOL + 5) / ky;
    const padLon = (MAXTOL + 5) / kx;

    let bestExMeters = Infinity;
    let bestDistMeters = Infinity;
    let bestWay: OsmWay | null = null;

    stamp++;
    const checkWayIdx = (w: number) => {
      if (seenStamp[w] === stamp) return;
      seenStamp[w] = stamp;
      const W = ways[w];
      if (!enabledGroups[W.grp]) return;
      if (enabledColors && W.roadColor && !enabledColors[W.roadColor]) return;
      const bb = W.bb;
      if (r.lat < bb[0] - padLat || r.lat > bb[1] + padLat || r.lon < bb[2] - padLon || r.lon > bb[3] + padLon) {
        return;
      }

      const distMeters = segDistPx(P[0], P[1], W.pp) * m;
      if (distMeters > MAXTOL) return;

      const exMeters = distMeters - W.half;
      if (exMeters < bestExMeters) {
        bestExMeters = exMeters;
        bestDistMeters = distMeters;
        bestWay = W;
      }
    };

    const a0 = Math.floor((r.lat - padLat) / spatial.gridStep);
    const a1 = Math.floor((r.lat + padLat) / spatial.gridStep);
    const b0 = Math.floor((r.lon - padLon) / spatial.gridStep);
    const b1 = Math.floor((r.lon + padLon) / spatial.gridStep);
    for (let a = a0; a <= a1; a++) {
      for (let b = b0; b <= b1; b++) {
        const bucket = spatial.cells.get(`${a}_${b}`);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          checkWayIdx(bucket[k]);
        }
      }
    }
    for (let k = 0; k < spatial.longIndices.length; k++) {
      checkWayIdx(spatial.longIndices[k]);
    }

    if (bestWay) {
      const bw: OsmWay = bestWay;
      r.dist = bestDistMeters / m;
      r.excess = bestExMeters / m;
      r.wayId = bw.id;
      r.half = bw.half;
      r.wayObj = bw;
      r.road = bw.name || bw.kind;
      r.roadColor = bw.roadColor;
      r.roadType = bw.roadType;
      r.osmDist = r.dist;
      r.osmExcessMeters = bestExMeters;
    } else {
      r.osmDist = null;
      r.osmExcessMeters = null;
      r.roadColor = null;
      r.roadType = null;
    }
  });
}

export function toOsmWay(el: OverpassElement): OsmWay | null {
  if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) return null;
  const pts: [number, number][] = el.geometry.map((g) => [g.lat, g.lon]);
  let mnLa = 90;
  let mxLa = -90;
  let mnLo = 180;
  let mxLo = -180;
  pts.forEach((p) => {
    if (p[0] < mnLa) mnLa = p[0];
    if (p[0] > mxLa) mxLa = p[0];
    if (p[1] < mnLo) mnLo = p[1];
    if (p[1] > mxLo) mxLo = p[1];
  });
  const tg = el.tags || {};
  const kind = tg.highway || '';
  const msMatch = String(tg.maxspeed || '').match(/\d+/);
  const maxspeed = msMatch ? parseInt(msMatch[0], 10) : null;
  const { roadColor, roadType } = getRoadColorAndType(kind);
  return {
    id: el.id,
    pts,
    pp: pts.map((pt) => proj(pt[0], pt[1], ZMAX)),
    lat: (mnLa + mxLa) / 2,
    bb: [mnLa, mxLa, mnLo, mxLo],
    name: tg.name || tg.ref || '',
    kind,
    grp: grpOf(kind),
    half: halfWidth(tg),
    maxspeed: maxspeed && maxspeed > 0 && maxspeed <= 200 ? maxspeed : null,
    roadColor,
    roadType,
    surface: tg.surface || undefined,
    junction: tg.junction || undefined,
    ref: tg.ref || undefined,
  };
}

function buildHighwayTagFilter(enabledGroups: Record<RoadGroup, boolean>): string | null {
  const tags: string[] = [];
  if (enabledGroups.main) tags.push(...GROUPS.main);
  if (enabledGroups.sec) tags.push(...GROUPS.sec);
  if (enabledGroups.local) tags.push(...GROUPS.local);
  if (enabledGroups.svc) tags.push('service', 'track');
  if (tags.length === 0) return null;
  return `way["highway"~"^(${tags.join('|')})$"]`;
}

export async function fetchViewportWays(
  bounds: { south: number; west: number; north: number; east: number },
  enabledGroups: Record<RoadGroup, boolean>,
  fetchedCells: Set<string>,
  knownIds: Record<number, number>,
  signal?: AbortSignal
): Promise<OsmWay[]> {
  const tagFilter = buildHighwayTagFilter(enabledGroups);
  if (!tagFilter) return [];

  const VCELL = 0.015;
  const groupSig = `${enabledGroups.main ? 1 : 0}${enabledGroups.sec ? 1 : 0}${enabledGroups.local ? 1 : 0}${enabledGroups.svc ? 1 : 0}`;
  const a0 = Math.floor(bounds.south / VCELL);
  const a1 = Math.floor(bounds.north / VCELL);
  const b0 = Math.floor(bounds.west / VCELL);
  const b1 = Math.floor(bounds.east / VCELL);

  const missingCoords: Array<{ s: number; w: number; n: number; e: number; key: string }> = [];
  for (let a = a0; a <= a1; a++) {
    for (let b = b0; b <= b1; b++) {
      const cellKey = `${groupSig}:${a}_${b}`;
      if (fetchedCells.has(cellKey)) continue;
      missingCoords.push({
        s: a * VCELL,
        w: b * VCELL,
        n: (a + 1) * VCELL,
        e: (b + 1) * VCELL,
        key: cellKey,
      });
      if (missingCoords.length >= 9) break;
    }
    if (missingCoords.length >= 9) break;
  }

  if (missingCoords.length === 0) return [];

  let els: OverpassElement[] = [];
  if (!isPreferOsmMapApi()) {
    try {
      const boxes = missingCoords.map((c) => `${tagFilter}(${c.s.toFixed(5)},${c.w.toFixed(5)},${c.n.toFixed(5)},${c.e.toFixed(5)});`);
      const q = `[out:json][timeout:15];(${boxes.join('')});out geom;`;
      els = await overpassQuery(q, signal);
      missingCoords.forEach((c) => fetchedCells.add(c.key));
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      activateOsmMapFallback();
    }
  }

  if (isPreferOsmMapApi()) {
    const batch = missingCoords.slice(0, 4);
    const results = await Promise.all(
      batch.map(async (c) => {
        const res = await fetchOsmMapBox(c.s, c.w, c.n, c.e, signal);
        fetchedCells.add(c.key);
        return res;
      })
    );
    els = results.flat();
  }

  const added: OsmWay[] = [];
  els.forEach((el) => {
    if (el.type !== 'way' || knownIds[el.id]) return;
    const way = toOsmWay(el);
    if (!way) return;
    knownIds[el.id] = 1;
    added.push(way);
  });
  return added;
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const current = items[idx++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

export async function runOsmAnalysis(
  state: DatasetState,
  enabledGroups: Record<RoadGroup, boolean>,
  onProgress: (pct: number, msg: string) => void,
  signal?: AbortSignal,
  enabledColors?: Record<RoadColor, boolean>
): Promise<void> {
  const cells: Record<string, [number, number]> = {};
  state.rows.forEach((r) => {
    if (!r.valid) return;
    const a = Math.floor(r.lat / CELL);
    const b = Math.floor(r.lon / CELL);
    cells[`${a}_${b}`] = [a, b];
  });

  const keys = Object.keys(cells);
  const chunks: string[][] = [];
  for (let i = 0; i < keys.length; i += CHUNK) chunks.push(keys.slice(i, i + CHUNK));

  const addElements = (els: OverpassElement[]) => {
    els.forEach((el) => {
      if (el.type !== 'way' || state.wayIds[el.id]) return;
      const way = toOsmWay(el);
      if (!way) return;
      state.wayIds[el.id] = 1;
      state.ways.push(way);
    });
  };

  let completedCells = 0;
  const totalCells = Math.max(1, keys.length);
  const pendingChunkIndices: number[] = [];

  for (let ci = 0; ci < chunks.length; ci++) {
    if (state.done[ci]) {
      completedCells += chunks[ci].length;
    } else {
      pendingChunkIndices.push(ci);
    }
  }

  let finishedChunks = chunks.length - pendingChunkIndices.length;

  await runPool(
    pendingChunkIndices,
    2,
    async (ci) => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const cellBoxes = chunks[ci].map((k) => {
        const [a, b] = cells[k];
        const midLat = (a + 0.5) * CELL;
        const dLat = MAXTOL / 110574 + 1e-5;
        const dLon = MAXTOL / (111320 * Math.cos((midLat * Math.PI) / 180)) + 1e-5;
        return {
          s: a * CELL - dLat,
          w: b * CELL - dLon,
          n: (a + 1) * CELL + dLat,
          e: (b + 1) * CELL + dLon,
        };
      });

      if (!isPreferOsmMapApi()) {
        const pct = Math.max(4, Math.round((completedCells / totalCells) * 90));
        onProgress(pct, `Consultando carreteras OpenStreetMap… lote ${Math.min(chunks.length, finishedChunks + 1)} de ${chunks.length}`);
        const parts = cellBoxes.map(
          (b) => `way["highway"]["highway"!~"^(${EXCL})$"](${b.s.toFixed(6)},${b.w.toFixed(6)},${b.n.toFixed(6)},${b.e.toFixed(6)});`
        );
        const q = `[out:json][timeout:15];(${parts.join('')});out geom;`;
        try {
          const els = await overpassQuery(q, signal);
          addElements(els);
          completedCells += chunks[ci].length;
          finishedChunks++;
          state.done[ci] = true;
          return;
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') throw e;
          // Overpass unavailable or slow: temporarily fall back to official OSM v0.6 Map API
          activateOsmMapFallback();
        }
      }

      // Fallback path: polite parallel queries to official OpenStreetMap v0.6 Map API
      await runPool(
        cellBoxes,
        5,
        async (box) => {
          const els = await fetchOsmMapBox(box.s, box.w, box.n, box.e, signal);
          addElements(els);
          completedCells++;
          const pct = Math.max(5, Math.round((completedCells / totalCells) * 90));
          onProgress(pct, `Consultando vías OpenStreetMap… ${completedCells} de ${totalCells} zonas`);
        },
        signal
      );

      finishedChunks++;
      state.done[ci] = true;
    },
    signal
  );

  onProgress(95, 'Calculando distancia a las vías…');
  await new Promise((r) => setTimeout(r, 20));
  computeOsmDistances(state.rows, state.ways, enabledGroups, enabledColors);
}
