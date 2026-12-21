import type {
  ConfidenceLevel,
  DatasetState,
  OsmWay,
  PointRow,
  RadarPattern,
  RoadColor,
  RoadGroup,
  SatRadarInfo,
  TileMaskResult,
} from '../types/geo';
import {
  getPeruRoadCenterToEdgeM,
  getPeruRoadGeometrySplit,
  isConcreteSurface,
  PERU_REFERENCE_MEASUREMENT,
  PERU_ROAD_CATALOG,
} from '../data/peruRoadsGeometry';
import { mpp, proj, ZMAX, ZMAX_SAT } from './geoMath';
import { computeOsmDistances, runOsmAnalysis } from './overpassAnalysis';

const PROXY_SAT_TILES = '/api/sat-tile/{z}/{x}/{y}';
const DIRECT_SAT_TILES = 'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}';
const ESRI_SAT_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

const CORRIDOR_METERS = 45;
const ESRI_ZOOM = 18;
const MAX_RAD_M = 12.0;
const NUM_RAYS = 72;
const ASPHALT_MAX_LUM = 168;
const CONCRETE_MAX_LUM = 184;

interface RawSatTile {
  rgba?: Uint8ClampedArray;
  placeholder?: boolean;
  err?: 'cors' | 'load';
}

const rawTileCache: Record<string, Promise<RawSatTile> | undefined> = {};
const rawTileData: Record<string, RawSatTile | undefined> = {};
const esriTileCache: Record<string, Promise<RawSatTile> | undefined> = {};
const esriTileData: Record<string, RawSatTile | undefined> = {};
export const satTileData: Record<string, TileMaskResult | undefined> = {};

let cv: HTMLCanvasElement | null = null;
const hist = new Uint32Array(262144);
const histTouched = new Uint32Array(65536);

export function clearSatelliteCache(): void {
  Object.keys(rawTileCache).forEach((k) => delete rawTileCache[k]);
  Object.keys(rawTileData).forEach((k) => delete rawTileData[k]);
  Object.keys(esriTileCache).forEach((k) => delete esriTileCache[k]);
  Object.keys(esriTileData).forEach((k) => delete esriTileData[k]);
  Object.keys(satTileData).forEach((k) => delete satTileData[k]);
}

function tileCoordToLatLon(tx: number, ty: number, z: number): [number, number] {
  const n = Math.pow(2, z);
  const lon = (tx / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n)));
  const lat = (latRad * 180) / Math.PI;
  return [lat, lon];
}

function pxToLatLon(px: number, py: number, z: number): [number, number] {
  return tileCoordToLatLon(px / 256, py / 256, z);
}

function isGreenFoliage(r: number, g: number, b: number): boolean {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const chr = mx - mn;
  const gb = g - Math.max(r, b);
  if (lum < 145 && (gb >= 12 || (gb >= 10 && g >= r * 1.18 && chr >= 11))) return true;
  // Dark shaded Andean canopies (eucalyptus/pine shadows) where g clearly leads r & b without matching neutral-olive asphalt
  return lum <= 98 && gb >= 8 && g >= Math.max(r + 9, r * 1.15);
}

function isMurkyRiverWater(r: number, g: number, b: number): boolean {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  // Murky green-cyan river water (e.g., Río Ocoña): green clearly exceeds red while blue stays near green (unlike cool-blue asphalt where b > g)
  return lum >= 26 && lum <= 114 && g - r >= 7 && b - g <= 2 && r - b <= -5;
}

function isRoadMarkingPixel(r: number, g: number, b: number): boolean {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const chr = Math.max(r, g, b) - Math.min(r, g, b);
  const rb = r - b;
  const isCoolWhite = rb <= -4 && chr <= 46 && r <= g + 6 && g <= b + 8;
  return (lum >= 165 && (chr <= 42 || isCoolWhite) && rb <= 20) || (rb >= 24 && g - b >= 18 && lum >= 82);
}

function isCoolBlueCastWhite(r: number, g: number, b: number): boolean {
  const chr = Math.max(r, g, b) - Math.min(r, g, b);
  const rb = r - b;
  return rb <= -4 && chr <= 46 && r <= g + 6 && g <= b + 8;
}

function isCoolSunlitAsphaltColor(lum: number, rb: number): boolean {
  return lum >= 120 && lum <= 187 && rb <= -13;
}

function isDarkSepiaAsphaltColor(lum: number, rb: number): boolean {
  return (
    lum >= 16 &&
    rb >= 8 &&
    ((lum <= 76 && rb <= 64 && (lum >= 25 || (rb >= 17 && rb <= 28))) ||
      (lum <= 86 && rb >= 28 && rb <= 60) ||
      (lum <= 84 && rb <= 27 && lum >= 25) ||
      (lum <= 86 && rb <= 21 && lum >= 25))
  );
}

function isWarmSunlitPavementColor(lum: number, rb: number, chr: number): boolean {
  const maxRb = lum <= 118 ? 30.5 : lum <= 122 ? 29.5 : lum <= 132 ? 25.5 : 23.5;
  const maxChr = lum <= 122 ? 36 : 38;
  return lum >= 82 && lum <= 145 && rb > 6.5 && rb <= maxRb && chr <= maxChr;
}

// Isolated PE-1S (Panamericana Sur) desert-olive-grey tolerance — strictly disjoint from all existing tolerances
function isPe1sRouteHint(osmHint?: OsmGuideHint): boolean {
  if (!osmHint) return false;
  const refNorm = (osmHint.ref ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (refNorm === '1S' || refNorm === 'PE1S' || /^PE1S[A-Z0-9]*$/.test(refNorm)) {
    return true;
  }
  const nameNorm = (osmHint.name ?? '').toUpperCase();
  return nameNorm.includes('PANAMERICANA SUR') || /\b(?:PE[-\s]?1S|1S)\b/.test(nameNorm);
}

function isPe1sDesertAsphaltColor(lum: number, rb: number, chr: number): boolean {
  if (
    isDarkSepiaAsphaltColor(lum, rb) ||
    isWarmSunlitPavementColor(lum, rb, chr) ||
    isCoolSunlitAsphaltColor(lum, rb)
  ) {
    return false;
  }
  return lum >= 90 && lum <= 132 && rb >= 24 && rb <= 38 && chr <= 40;
}

function isPe1sDesertMarkingColor(r: number, g: number, b: number): boolean {
  if (isRoadMarkingPixel(r, g, b)) return false;
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const chr = Math.max(r, g, b) - Math.min(r, g, b);
  const rb = r - b;
  if (r - g > (g - b) * 1.2 + 8) return false;
  const isWarmEdgeWhite = lum >= 162 && lum <= 212 && rb >= 33 && rb <= 42 && chr <= 44;
  const isFaintWarmDash = lum >= 130 && lum <= 155 && rb >= 25 && rb <= 38 && chr <= 40;
  return isWarmEdgeWhite || isFaintWarmDash;
}

function buildRawTileFromRgba(d: Uint8ClampedArray): RawSatTile {
  let best = 0;
  let tLen = 0;
  for (let i = 0; i < 65536; i++) {
    const o = i * 4;
    const k = ((d[o] >> 2) << 12) | ((d[o + 1] >> 2) << 6) | (d[o + 2] >> 2);
    const c = ++hist[k];
    if (c === 1) histTouched[tLen++] = k;
    if (c > best) best = c;
  }
  for (let i = 0; i < tLen; i++) hist[histTouched[i]] = 0;
  if (best / 65536 > 0.94) {
    return { placeholder: true };
  }
  return { rgba: d, placeholder: false };
}

export function registerRawSatTileForTest(key: string, rgba: Uint8ClampedArray): void {
  rawTileData[key] = { rgba, placeholder: false };
}

export function registerRawEsriTileForTest(key: string, rgba: Uint8ClampedArray): void {
  esriTileData[key] = { rgba, placeholder: false };
}

function extractRawTileFromImage(img: HTMLImageElement): RawSatTile {
  if (!cv) {
    cv = document.createElement('canvas');
    cv.width = 256;
    cv.height = 256;
  }
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { err: 'cors' };

  ctx.clearRect(0, 0, 256, 256);
  ctx.drawImage(img, 0, 0, 256, 256);
  const d = ctx.getImageData(0, 0, 256, 256).data;
  return buildRawTileFromRgba(d);
}

function loadTileIntoCache(
  z: number,
  x: number,
  y: number,
  cacheMap: Record<string, Promise<RawSatTile> | undefined>,
  dataMap: Record<string, RawSatTile | undefined>,
  urls: string[]
): Promise<RawSatTile> {
  const key = `${z}/${x}/${y}`;
  if (cacheMap[key]) return cacheMap[key]!;

  cacheMap[key] = new Promise((resolve) => {
    const done = (v: RawSatTile) => {
      dataMap[key] = v;
      resolve(v);
    };

    const tryIndex = (idx: number) => {
      if (idx >= urls.length) {
        done({ err: 'load' });
        return;
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const res = extractRawTileFromImage(img);
          if (res.placeholder && idx + 1 < urls.length) {
            tryIndex(idx + 1);
            return;
          }
          done(res);
        } catch {
          if (idx + 1 < urls.length) tryIndex(idx + 1);
          else done({ err: 'cors' });
        }
      };
      img.onerror = () => {
        if (idx + 1 < urls.length) tryIndex(idx + 1);
        else done({ err: 'load' });
      };
      img.src = urls[idx];
    };

    tryIndex(0);
  });

  return cacheMap[key]!;
}

function formatTileUrl(tpl: string, z: number, x: number, y: number): string {
  return tpl
    .replace('{s}', String(Math.abs(x + y) % 4))
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
}

function loadRawSatTile(z: number, x: number, y: number): Promise<RawSatTile> {
  const isFileProtocol = typeof window !== 'undefined' && window.location.protocol === 'file:';
  const urls = isFileProtocol
    ? [formatTileUrl(DIRECT_SAT_TILES, z, x, y), formatTileUrl(ESRI_SAT_TILES, z, x, y)]
    : [
        formatTileUrl(PROXY_SAT_TILES, z, x, y),
        formatTileUrl(DIRECT_SAT_TILES, z, x, y),
        formatTileUrl(ESRI_SAT_TILES, z, x, y),
      ];
  return loadTileIntoCache(z, x, y, rawTileCache, rawTileData, urls);
}

function loadRawEsriTile(z: number, x: number, y: number): Promise<RawSatTile> {
  return loadTileIntoCache(z, x, y, esriTileCache, esriTileData, [
    formatTileUrl(ESRI_SAT_TILES, z, x, y),
  ]);
}

function roadColorCode(rc: RoadColor | null | undefined): number {
  if (rc === 'Azul') return 1;
  if (rc === 'Verde') return 2;
  if (rc === 'Rojo') return 3;
  if (rc === 'Amarillo') return 4;
  return 0;
}

function sampleFromStore(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  px: number,
  py: number
): [number, number, number] | null {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const tx = ix >> 8;
  const ty = iy >> 8;
  const raw = store[`${z}/${tx}/${ty}`];
  const rgba = raw?.rgba;
  if (!rgba) return null;
  const off = (((iy & 255) << 8) | (ix & 255)) * 4;
  return [rgba[off], rgba[off + 1], rgba[off + 2]];
}

function sampleLumBilinear(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  px: number,
  py: number
): number | null {
  const sx = px - 0.5;
  const sy = py - 0.5;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = sx - x0;
  const fy = sy - y0;
  const c00 = sampleFromStore(store, z, x0 + 0.5, y0 + 0.5);
  const c10 = sampleFromStore(store, z, x0 + 1.5, y0 + 0.5);
  const c01 = sampleFromStore(store, z, x0 + 0.5, y0 + 1.5);
  const c11 = sampleFromStore(store, z, x0 + 1.5, y0 + 1.5);
  if (!c00 || !c10 || !c01 || !c11) {
    if (!c00) return null;
    return 0.299 * c00[0] + 0.587 * c00[1] + 0.114 * c00[2];
  }
  const l00 = 0.299 * c00[0] + 0.587 * c00[1] + 0.114 * c00[2];
  const l10 = 0.299 * c10[0] + 0.587 * c10[1] + 0.114 * c10[2];
  const l01 = 0.299 * c01[0] + 0.587 * c01[1] + 0.114 * c01[2];
  const l11 = 0.299 * c11[0] + 0.587 * c11[1] + 0.114 * c11[2];
  const top = l00 + (l10 - l00) * fx;
  const bot = l01 + (l11 - l01) * fx;
  return top + (bot - top) * fy;
}

const FLAG_FOLIAGE = 1;
const FLAG_MARKING = 2;
const FLAG_COOL_WHITE = 4;
const FLAG_DARK_SEPIA = 8;
const FLAG_WARM_SUNLIT = 16;
const FLAG_COOL_SUNLIT = 32;
const FLAG_PE1S_DESERT = 64;
const FLAG_PE1S_MARKING = 128;

interface SatPatchCache {
  store: Record<string, RawSatTile | undefined>;
  z: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  tx0: number;
  ty0: number;
  tw: number;
  tiles: Array<Uint8ClampedArray | undefined>;
  state: Uint8Array;
  rArr: Uint8Array;
  gArr: Uint8Array;
  bArr: Uint8Array;
  lum: Float64Array;
  rb: Int16Array;
  chr: Uint8Array;
  flags: Uint8Array;
}

function createSatPatchCache(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  rx: number,
  ry: number,
  radPx: number
): SatPatchCache {
  const cx = Math.floor(rx);
  const cy = Math.floor(ry);
  const x0 = cx - radPx;
  const y0 = cy - radPx;
  const x1 = cx + radPx + 1;
  const y1 = cy + radPx + 1;
  const w = x1 - x0;
  const h = y1 - y0;
  const size = w * h;
  const tx0 = x0 >> 8;
  const ty0 = y0 >> 8;
  const tx1 = (x1 - 1) >> 8;
  const ty1 = (y1 - 1) >> 8;
  const tw = tx1 - tx0 + 1;
  const th = ty1 - ty0 + 1;
  const tiles = new Array<Uint8ClampedArray | undefined>(tw * th);
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      tiles[(ty - ty0) * tw + (tx - tx0)] = store[`${z}/${tx}/${ty}`]?.rgba;
    }
  }
  return {
    store,
    z,
    x0,
    y0,
    x1,
    y1,
    w,
    tx0,
    ty0,
    tw,
    tiles,
    state: new Uint8Array(size),
    rArr: new Uint8Array(size),
    gArr: new Uint8Array(size),
    bArr: new Uint8Array(size),
    lum: new Float64Array(size),
    rb: new Int16Array(size),
    chr: new Uint8Array(size),
    flags: new Uint8Array(size),
  };
}

function ensurePatchPixel(p: SatPatchCache, fx: number, fy: number): number {
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  if (ix < p.x0 || ix >= p.x1 || iy < p.y0 || iy >= p.y1) return -2;
  const idx = (iy - p.y0) * p.w + (ix - p.x0);
  const st = p.state[idx];
  if (st === 2) return idx;
  if (st === 1) return -1;
  const rgba = p.tiles[((iy >> 8) - p.ty0) * p.tw + ((ix >> 8) - p.tx0)];
  if (!rgba) {
    p.state[idx] = 1;
    return -1;
  }
  const off = (((iy & 255) << 8) | (ix & 255)) * 4;
  const r = rgba[off];
  const g = rgba[off + 1];
  const b = rgba[off + 2];
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const rb = r - b;
  const mx = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
  const mn = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
  const chr = mx - mn;
  let fl = 0;
  if (isGreenFoliage(r, g, b) || isMurkyRiverWater(r, g, b)) fl |= FLAG_FOLIAGE;
  if (isRoadMarkingPixel(r, g, b)) fl |= FLAG_MARKING;
  if (isCoolBlueCastWhite(r, g, b)) fl |= FLAG_COOL_WHITE;
  if (isDarkSepiaAsphaltColor(lum, rb)) fl |= FLAG_DARK_SEPIA;
  if (isWarmSunlitPavementColor(lum, rb, chr)) fl |= FLAG_WARM_SUNLIT;
  if (isCoolSunlitAsphaltColor(lum, rb)) fl |= FLAG_COOL_SUNLIT;
  if (isPe1sDesertAsphaltColor(lum, rb, chr)) fl |= FLAG_PE1S_DESERT;
  if (isPe1sDesertMarkingColor(r, g, b)) fl |= FLAG_PE1S_MARKING;
  p.rArr[idx] = r;
  p.gArr[idx] = g;
  p.bArr[idx] = b;
  p.lum[idx] = lum;
  p.rb[idx] = rb;
  p.chr[idx] = chr;
  p.flags[idx] = fl;
  p.state[idx] = 2;
  return idx;
}

function patchSampleLum(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  patch: SatPatchCache | undefined,
  fx: number,
  fy: number
): number {
  if (patch) {
    const idx = ensurePatchPixel(patch, fx, fy);
    if (idx >= 0) return patch.lum[idx];
    if (idx === -1) return -1;
  }
  const rgb = sampleFromStore(store, z, fx, fy);
  return rgb ? 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] : -1;
}

function patchSampleLumBilinear(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  patch: SatPatchCache | undefined,
  px: number,
  py: number
): number | null {
  if (!patch) return sampleLumBilinear(store, z, px, py);
  const sx = px - 0.5;
  const sy = py - 0.5;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = sx - x0;
  const fy = sy - y0;
  const l00 = patchSampleLum(store, z, patch, x0 + 0.5, y0 + 0.5);
  if (l00 < 0) return null;
  const l10 = patchSampleLum(store, z, patch, x0 + 1.5, y0 + 0.5);
  const l01 = patchSampleLum(store, z, patch, x0 + 0.5, y0 + 1.5);
  const l11 = patchSampleLum(store, z, patch, x0 + 1.5, y0 + 1.5);
  if (l10 < 0 || l01 < 0 || l11 < 0) return l00;
  const top = l00 + (l10 - l00) * fx;
  const bot = l01 + (l11 - l01) * fx;
  return top + (bot - top) * fy;
}

function sortSmallFloat64(arr: Float64Array, n: number): void {
  for (let i = 1; i < n; i++) {
    const x = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > x) {
      arr[j + 1] = arr[j];
      j--;
    }
    arr[j + 1] = x;
  }
}

interface OsmGuideHint {
  ux: number;
  uy: number;
  halfM: number;
  signedOffM: number;
  distM: number;
  kind?: string;
  surface?: string;
  junction?: string;
  wayId?: number;
  branchLocked?: boolean;
  curveQuadU?: number;
  name?: string;
  ref?: string;
}

interface LinePeak {
  i: number;
  u: number;
  cov: number;
  whiteHits: number;
  yellowHits: number;
  stripeHits: number;
  runs: number;
  maxRunM: number;
  gaps: number;
  pavedGaps: number;
  pav: number;
  widthM: number;
  stripeLum: number;
  color: 'blanca' | 'amarilla';
}

interface CircularRadarOutput {
  accepted: boolean;
  excessM: number;
  pattern: RadarPattern;
  hasRoadMarkings: boolean;
  roadConfirmed: boolean;
  lineCount: number;
  lineColors: Array<'blanca' | 'amarilla'>;
  radar?: SatRadarInfo;
  corridorPolygon?: [number, number][];
  secondaryVisualOutput?: CircularRadarOutput;
  tipRejectedOffRoad?: boolean;
  tipRejectedVehicle?: boolean;
  stepUsed?: 1 | 2 | 3;
  paintMaskFn?: (pZ?: number, pRx?: number, pRy?: number, pSc?: number) => void;
}

function evalCurveOffset(curveQuadU: number, v: number): number {
  const k2 = Math.max(-0.055, Math.min(0.055, curveQuadU));
  const absK = Math.abs(k2);
  if (absK < 1e-5) return 0;
  const R = 1 / (2 * absK);
  const sgn = k2 >= 0 ? 1 : -1;
  const vMax = R * 0.94;
  const absV = Math.abs(v);
  if (absV <= vMax) {
    return sgn * (R - Math.sqrt(Math.max(0, R * R - v * v)));
  }
  const base = R - Math.sqrt(Math.max(0, R * R - vMax * vMax));
  const slope = vMax / Math.sqrt(Math.max(1e-6, R * R - vMax * vMax));
  return sgn * (base + (absV - vMax) * slope);
}

function evalConcentricCurveU(curveQuadU: number, uBase: number, v: number): number {
  const k2 = Math.max(-0.055, Math.min(0.055, curveQuadU));
  if (Math.abs(k2) < 1e-5) return uBase;
  const uCenter = 1 / (2 * k2);
  const diff = uBase - uCenter;
  const r0 = Math.abs(diff);
  if (r0 <= Math.abs(v) + 0.5) {
    return uBase + evalCurveOffset(k2, v);
  }
  return uCenter + (diff >= 0 ? 1 : -1) * Math.sqrt(r0 * r0 - v * v);
}

function invertConcentricCurveUBase(curveQuadU: number, u: number, v: number): number {
  const k2 = Math.max(-0.055, Math.min(0.055, curveQuadU));
  if (Math.abs(k2) < 1e-5) return u;
  const uCenter = 1 / (2 * k2);
  const du = u - uCenter;
  if (Math.abs(du) < 0.5) return u - evalCurveOffset(k2, v);
  return uCenter + (du >= 0 ? 1 : -1) * Math.hypot(du, v);
}

function buildClampedPolarPolygon(
  rx: number,
  ry: number,
  z: number,
  sc: number,
  ux: number,
  uy: number,
  leftBoundU: number,
  rightBoundU: number,
  maxRadiusM: number,
  accepted: boolean,
  store?: Record<string, RawSatTile | undefined>,
  curveQuadU: number = 0,
  patch?: SatPatchCache
): { polygon: [number, number][]; smoothR: Float64Array; minEdgeM: number; effectiveMaxR: number } {
  const cosA = new Float64Array(NUM_RAYS);
  const sinA = new Float64Array(NUM_RAYS);
  const rawR = new Float64Array(NUM_RAYS);
  const stepM = Math.max(0.24, sc * 0.9);
  const rejRadius = 4.5;
  const vx = -uy;
  const vy = ux;
  const clampedCurve = Math.max(-0.055, Math.min(0.055, curveQuadU));

  for (let ai = 0; ai < NUM_RAYS; ai++) {
    const ang = (ai / NUM_RAYS) * Math.PI * 2;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    cosA[ai] = ca;
    sinA[ai] = sa;

    if (!accepted) {
      // Show a clean 4.5m circular radar probe around a rejected point
      rawR[ai] = rejRadius;
      continue;
    }

    const cross = ca * ux + sa * uy;
    const along = ca * vx + sa * vy;
    let boundM = maxRadiusM;
    if (Math.abs(clampedCurve) < 1e-5) {
      if (cross > 0.04) {
        boundM = Math.min(boundM, Math.max(0.25, rightBoundU / cross));
      } else if (cross < -0.04) {
        boundM = Math.min(boundM, Math.max(0.25, leftBoundU / cross));
      }
    }

    let rEnd = stepM;
    for (let dm = stepM; dm <= boundM + 1e-6; dm += stepM) {
      if (Math.abs(clampedCurve) >= 1e-5) {
        const uCur = dm * cross;
        const vCur = dm * along;
        const uMin = evalConcentricCurveU(clampedCurve, leftBoundU, vCur);
        const uMax = evalConcentricCurveU(clampedCurve, rightBoundU, vCur);
        if (uCur < uMin || uCur > uMax) break;
      }
      if (store) {
        const px = rx + ca * (dm / sc);
        const py = ry + sa * (dm / sc);
        if (patch) {
          const idx = ensurePatchPixel(patch, px, py);
          if (idx === -1 || (idx === -2 && !sampleFromStore(store, z, px, py))) break;
        } else if (!sampleFromStore(store, z, px, py)) {
          break;
        }
      }
      rEnd = Math.min(dm, boundM);
    }
    rawR[ai] = rEnd;
  }

  const smoothR = new Float64Array(NUM_RAYS);
  const polygon: [number, number][] = [];
  let minEdgeM = Infinity;
  let effectiveMaxR = 0;

  for (let ai = 0; ai < NUM_RAYS; ai++) {
    const r0 = rawR[(ai + NUM_RAYS - 1) % NUM_RAYS];
    const r1 = rawR[ai];
    const r2 = rawR[(ai + 1) % NUM_RAYS];
    const sr = r0 < r1 ? (r1 < r2 ? r1 : r0 < r2 ? r2 : r0) : (r0 < r2 ? r0 : r1 < r2 ? r2 : r1);
    smoothR[ai] = sr;
    if (sr < minEdgeM) minEdgeM = sr;
    if (sr > effectiveMaxR) effectiveMaxR = sr;
    polygon.push(pxToLatLon(rx + cosA[ai] * (sr / sc), ry + sinA[ai] * (sr / sc), z));
  }

  return {
    polygon,
    smoothR,
    minEdgeM: Number.isFinite(minEdgeM) ? minEdgeM : 0,
    effectiveMaxR,
  };
}

const scrubSeqLums = new Float64Array(32);
const scrubSeqMarks = new Uint8Array(32);

function isMottledScrubTerrain(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  rx: number,
  ry: number,
  sc: number,
  ux: number,
  uy: number,
  leftU: number,
  rightU: number,
  curveQuadU: number = 0,
  patch?: SatPatchCache
): boolean {
  const vx = -uy;
  const vy = ux;
  const width = rightU - leftU;
  if (width < 2.2) return false;
  const inset = Math.min(0.4, width * 0.1);
  const uA = leftU + inset;
  const uB = rightU - inset;
  const spanU = uB - uA;
  if (spanU < 1.2) return false;

  const midU = (uA + uB) * 0.5;
  const nCols = Math.max(4, Math.min(10, Math.round(spanU / 0.55) + 1));
  const du = spanU / (nCols - 1);

  interface HalfAccum {
    cols: number;
    tot: number;
    dark: number;
    deepDark: number;
    bright: number;
    bright44: number;
    jumpPairs: number;
    jumpHits: number;
    swingsSum: number;
    swingsDeepSum: number;
    swings42Sum: number;
  }
  const makeAcc = (): HalfAccum => ({
    cols: 0,
    tot: 0,
    dark: 0,
    deepDark: 0,
    bright: 0,
    bright44: 0,
    jumpPairs: 0,
    jumpHits: 0,
    swingsSum: 0,
    swingsDeepSum: 0,
    swings42Sum: 0,
  });
  const hL = makeAcc();
  const hR = makeAcc();
  const hAll = makeAcc();

  for (let ci = 0; ci < nCols; ci++) {
    const u = uA + ci * du;
    const targetHalf = u <= midU + 1e-6 ? hL : hR;
    let seqLen = 0;

    for (let v = -10.8; v <= 10.8 + 1e-6; v += 0.9) {
      const uCur = Math.abs(curveQuadU) >= 1e-5 ? evalConcentricCurveU(curveQuadU, u, v) : u;
      const fx = rx + (ux * uCur + vx * v) / sc;
      const fy = ry + (uy * uCur + vy * v) / sc;
      let l = -1;
      let rb = 0;
      let isMark = 1;
      let ok = false;
      if (patch) {
        const idx = ensurePatchPixel(patch, fx, fy);
        if (idx >= 0) {
          l = patch.lum[idx];
          rb = patch.rb[idx];
          isMark = (patch.flags[idx] & FLAG_MARKING) !== 0 ? 1 : 0;
          ok = true;
        } else if (idx === -2) {
          const rgb = sampleFromStore(store, z, fx, fy);
          if (rgb) {
            l = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
            rb = rgb[0] - rgb[2];
            isMark = isRoadMarkingPixel(rgb[0], rgb[1], rgb[2]) ? 1 : 0;
            ok = true;
          }
        }
      } else {
        const rgb = sampleFromStore(store, z, fx, fy);
        if (rgb) {
          l = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
          rb = rgb[0] - rgb[2];
          isMark = isRoadMarkingPixel(rgb[0], rgb[1], rgb[2]) ? 1 : 0;
          ok = true;
        }
      }
      if (!ok) {
        scrubSeqLums[seqLen] = -1;
        scrubSeqMarks[seqLen] = 1;
        seqLen++;
        continue;
      }
      scrubSeqLums[seqLen] = l;
      scrubSeqMarks[seqLen] = isMark;
      seqLen++;
      if (!isMark) {
        targetHalf.tot++;
        hAll.tot++;
        if (l <= 34 && rb <= 12) {
          targetHalf.dark++;
          hAll.dark++;
        }
        if (l <= 16 && rb <= 12) {
          targetHalf.deepDark++;
          hAll.deepDark++;
        }
        if (l >= 52) {
          targetHalf.bright++;
          hAll.bright++;
        }
        if (l >= 44) {
          targetHalf.bright44++;
          hAll.bright44++;
        }
      }
    }

    let state = 0;
    let sw = 0;
    let stateDeep = 0;
    let swDeep = 0;
    let state42 = 0;
    let sw42 = 0;
    let jp = 0;
    let jh = 0;
    for (let i = 0; i < seqLen; i++) {
      const l = scrubSeqLums[i];
      if (l >= 0 && !scrubSeqMarks[i]) {
        if (l <= 32) {
          if (state === 1) sw++;
          state = -1;
          if (state42 === 1) sw42++;
          state42 = -1;
        } else {
          if (l >= 52) {
            if (state === -1) sw++;
            state = 1;
          }
          if (l >= 42) {
            if (state42 === -1) sw42++;
            state42 = 1;
          }
        }
        if (l <= 18) {
          if (stateDeep === 1) swDeep++;
          stateDeep = -1;
        } else if (l >= 44) {
          if (stateDeep === -1) swDeep++;
          stateDeep = 1;
        }
      }
      if (i + 2 < seqLen && l >= 0 && scrubSeqLums[i + 2] >= 0 && !scrubSeqMarks[i] && !scrubSeqMarks[i + 2]) {
        jp++;
        if (Math.abs(l - scrubSeqLums[i + 2]) >= 20) jh++;
      }
    }
    targetHalf.cols++;
    targetHalf.swingsSum += sw;
    targetHalf.swingsDeepSum += swDeep;
    targetHalf.swings42Sum += sw42;
    targetHalf.jumpPairs += jp;
    targetHalf.jumpHits += jh;

    hAll.cols++;
    hAll.swingsSum += sw;
    hAll.swingsDeepSum += swDeep;
    hAll.swings42Sum += sw42;
    hAll.jumpPairs += jp;
    hAll.jumpHits += jh;
  }

  if (hAll.cols < 2 || hAll.tot < 20) return false;
  const swAll = hAll.swingsSum / hAll.cols;
  const swDeepAll = hAll.swingsDeepSum / hAll.cols;
  const jpAll = hAll.jumpPairs > 0 ? hAll.jumpHits / hAll.jumpPairs : 0;
  const dFracAll = hAll.dark / hAll.tot;
  const ddFracAll = hAll.deepDark / hAll.tot;
  const bFracAll = hAll.bright / hAll.tot;
  const b44FracAll = hAll.bright44 / hAll.tot;

  if (hL.cols < 2 || hR.cols < 2 || hL.tot < 20 || hR.tot < 20) {
    return (
      (dFracAll >= 0.14 && bFracAll >= 0.16 && swAll >= 2.2 && jpAll >= 0.36) ||
      (ddFracAll >= 0.12 && b44FracAll >= 0.24 && swDeepAll >= 1.5)
    );
  }

  const swL = hL.swingsSum / hL.cols;
  const swR = hR.swingsSum / hR.cols;
  const sw42L = hL.swings42Sum / hL.cols;
  const sw42R = hR.swings42Sum / hR.cols;
  const jpL = hL.jumpPairs > 0 ? hL.jumpHits / hL.jumpPairs : 0;
  const jpR = hR.jumpPairs > 0 ? hR.jumpHits / hR.jumpPairs : 0;
  const dFracL = hL.dark / hL.tot;
  const dFracR = hR.dark / hR.tot;
  const ddFracL = hL.deepDark / hL.tot;
  const ddFracR = hR.deepDark / hR.tot;
  const bFracL = hL.bright / hL.tot;
  const bFracR = hR.bright / hR.tot;

  const stdMottled =
    dFracAll >= 0.14 &&
    bFracAll >= 0.12 &&
    Math.min(dFracL, dFracR) >= 0.10 &&
    Math.min(bFracL, bFracR) >= 0.08 &&
    swAll >= 1.75 &&
    Math.min(swL, swR) >= 1.15 &&
    jpAll >= 0.26 &&
    Math.min(jpL, jpR) >= 0.22;

  const deepBushMottled =
    ddFracAll >= 0.12 &&
    b44FracAll >= 0.20 &&
    swDeepAll >= 1.4 &&
    (Math.min(ddFracL, ddFracR) >= 0.08 || (Math.min(dFracL, dFracR) >= 0.22 && Math.min(sw42L, sw42R) >= 2.0));

  return stdMottled || deepBushMottled;
}

/**
 * Rejects fractured grey-blue/neutral rocky cliffs and loose talus slopes that bypass warm-earth
 * and deep-shadow scrub guards. Real roads (paved or compacted unpaved) are anisotropic and
 * longitudinally smooth along the lane axis v; fractured rock is choppy in every direction.
 */
function isIsotropicCoolRockyTerrain(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  rx: number,
  ry: number,
  sc: number,
  ux: number,
  uy: number,
  halfU: number = 2.6,
  curveQuadU: number = 0,
  patch?: SatPatchCache
): boolean {
  const vx = -uy;
  const vy = ux;
  const stepM = 0.6;
  const stepPx = stepM / sc;
  const sampleLumRb = (fx: number, fy: number): [number, number, boolean] | null => {
    if (patch) {
      const idx = ensurePatchPixel(patch, fx, fy);
      if (idx >= 0) {
        return [patch.lum[idx], patch.rb[idx], (patch.flags[idx] & FLAG_FOLIAGE) !== 0];
      }
      if (idx === -1) return null;
    }
    const rgb = sampleFromStore(store, z, fx, fy);
    if (!rgb) return null;
    const l = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
    const rb = rgb[0] - rgb[2];
    return [l, rb, isGreenFoliage(rgb[0], rgb[1], rgb[2]) || isMurkyRiverWater(rgb[0], rgb[1], rgb[2])];
  };

  let tot = 0;
  let weakCool = 0;
  let dvSum = 0;
  let duSum = 0;
  let v18 = 0;
  const clampedCurve = Math.max(-0.055, Math.min(0.055, curveQuadU));

  for (let vM = -6.0; vM <= 6.0 + 1e-6; vM += 0.6) {
    for (let uM = -halfU; uM <= halfU + 1e-6; uM += 0.65) {
      const uCur = Math.abs(clampedCurve) >= 1e-5 ? evalConcentricCurveU(clampedCurve, uM, vM) : uM;
      const fx = rx + (ux * uCur + vx * vM) / sc;
      const fy = ry + (uy * uCur + vy * vM) / sc;
      const c = sampleLumRb(fx, fy);
      if (!c || c[2]) continue;
      let lvx = vx;
      let lvy = vy;
      let lux = ux;
      let luy = uy;
      if (Math.abs(clampedCurve) >= 1e-5) {
        const uCurNext = evalConcentricCurveU(clampedCurve, uM, vM + stepM);
        const dxV = ux * (uCurNext - uCur) + vx * stepM;
        const dyV = uy * (uCurNext - uCur) + vy * stepM;
        const vLen = Math.hypot(dxV, dyV) || 1;
        lvx = dxV / vLen;
        lvy = dyV / vLen;
        lux = lvy;
        luy = -lvx;
      }
      const cv = sampleLumRb(fx + lvx * stepPx, fy + lvy * stepPx);
      const cu = sampleLumRb(fx + lux * stepPx, fy + luy * stepPx);
      if (!cv || !cu) continue;
      const dv = Math.abs(c[0] - cv[0]);
      const du = Math.abs(c[0] - cu[0]);
      tot++;
      dvSum += dv;
      duSum += du;
      if (dv > 18) v18++;
      if (c[1] > -24 && c[1] < 13) weakCool++;
    }
  }

  if (tot < 48) return false;
  const meanDv = dvSum / tot;
  const meanDu = duSum / tot;
  return (
    weakCool / tot >= 0.55 &&
    meanDv >= 11.8 &&
    v18 / tot >= 0.20 &&
    meanDu <= meanDv * 1.65
  );
}

/**
 * Route-independent detector for fractured rocky cliffs and coastal talus (including warm brown/ochre
 * sunlit strata mixed with deep shadows) that bypass cool-only and high-luminance warm-earth guards.
 * Real paved/unpaved roads are longitudinally smooth along v; fractured rock is isotropically choppy.
 */
function isIsotropicFracturedRockyCliff(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  rx: number,
  ry: number,
  sc: number,
  ux: number,
  uy: number,
  halfU: number = 2.6,
  curveQuadU: number = 0,
  patch?: SatPatchCache
): boolean {
  const vx = -uy;
  const vy = ux;
  const stepM = 0.6;
  const stepPx = stepM / sc;
  const sampleLumRb = (fx: number, fy: number): [number, number, boolean] | null => {
    if (patch) {
      const idx = ensurePatchPixel(patch, fx, fy);
      if (idx >= 0) {
        return [patch.lum[idx], patch.rb[idx], (patch.flags[idx] & FLAG_FOLIAGE) !== 0];
      }
      if (idx === -1) return null;
    }
    const rgb = sampleFromStore(store, z, fx, fy);
    if (!rgb) return null;
    const l = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
    const rb = rgb[0] - rgb[2];
    return [l, rb, isGreenFoliage(rgb[0], rgb[1], rgb[2]) || isMurkyRiverWater(rgb[0], rgb[1], rgb[2])];
  };

  let tot = 0;
  let rockColorCnt = 0;
  let dvSum = 0;
  let duSum = 0;
  let v18 = 0;
  let u18 = 0;
  const clampedCurve = Math.max(-0.055, Math.min(0.055, curveQuadU));

  for (let vM = -6.0; vM <= 6.0 + 1e-6; vM += 0.6) {
    for (let uM = -halfU; uM <= halfU + 1e-6; uM += 0.65) {
      const uCur = Math.abs(clampedCurve) >= 1e-5 ? evalConcentricCurveU(clampedCurve, uM, vM) : uM;
      const fx = rx + (ux * uCur + vx * vM) / sc;
      const fy = ry + (uy * uCur + vy * vM) / sc;
      const c = sampleLumRb(fx, fy);
      if (!c || c[2]) continue;
      let lvx = vx;
      let lvy = vy;
      let lux = ux;
      let luy = uy;
      if (Math.abs(clampedCurve) >= 1e-5) {
        const uCurNext = evalConcentricCurveU(clampedCurve, uM, vM + stepM);
        const dxV = ux * (uCurNext - uCur) + vx * stepM;
        const dyV = uy * (uCurNext - uCur) + vy * stepM;
        const vLen = Math.hypot(dxV, dyV) || 1;
        lvx = dxV / vLen;
        lvy = dyV / vLen;
        lux = lvy;
        luy = -lvx;
      }
      const cv = sampleLumRb(fx + lvx * stepPx, fy + lvy * stepPx);
      const cu = sampleLumRb(fx + lux * stepPx, fy + luy * stepPx);
      if (!cv || !cu) continue;
      const dv = Math.abs(c[0] - cv[0]);
      const du = Math.abs(c[0] - cu[0]);
      tot++;
      dvSum += dv;
      duSum += du;
      if (dv > 18) v18++;
      if (du > 18) u18++;
      const isWhiteLine = c[0] >= 165 && Math.abs(c[1]) <= 18;
      if (!isWhiteLine && (c[0] < 95 || c[1] >= 12)) rockColorCnt++;
    }
  }

  if (tot < 48) return false;
  const meanDv = dvSum / tot;
  const meanDu = duSum / tot;
  return (
    rockColorCnt / tot >= 0.60 &&
    meanDv >= 13.5 &&
    v18 / tot >= 0.28 &&
    u18 / tot >= 0.25 &&
    meanDu <= meanDv * 1.65
  );
}

function confirmPolygonOnRoad(
  store: Record<string, RawSatTile | undefined>,
  z: number,
  rx: number,
  ry: number,
  sc: number,
  smoothR: Float64Array,
  isConcrete: boolean = false,
  roadAxis?: { ux: number; uy: number; curveQuadU?: number; linePeaksU?: number[] },
  allowWarmSunlitBand: boolean = false,
  patch?: SatPatchCache,
  allowPe1sDesertBand: boolean = false
): { confirmed: boolean; roadFrac: number } {
  let ok = 0;
  let tot = 0;
  let earth = 0;
  let foliage = 0;
  let brightSand = 0;
  let outerSand = 0;
  let outerTot = 0;
  let outerOk = 0;
  let outerEarth = 0;
  let outerRingTot = 0;
  let coolSunlitCnt = 0;
  let rough = 0;
  let lumSum = 0;
  let lumCnt = 0;
  const stepM = Math.max(0.55, sc * 2.0);
  const vx = roadAxis ? -roadAxis.uy : 0;
  const vy = roadAxis ? roadAxis.ux : 0;
  const axisCurve = Math.max(-0.055, Math.min(0.055, roadAxis?.curveQuadU ?? 0));

  for (let ai = 0; ai < NUM_RAYS; ai += 3) {
    const ang = (ai / NUM_RAYS) * Math.PI * 2;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const maxR = Math.min(smoothR[ai], 9.5);
    for (let dm = 0.5; dm <= maxR; dm += stepM) {
      const fx = rx + ca * (dm / sc);
      const fy = ry + sa * (dm / sc);
      let r = 0, g = 0, b = 0, lum = 0, rb = 0, chr = 0, fl = 0;
      if (patch) {
        const pIdx = ensurePatchPixel(patch, fx, fy);
        if (pIdx === -1) continue;
        if (pIdx >= 0) {
          r = patch.rArr[pIdx];
          g = patch.gArr[pIdx];
          b = patch.bArr[pIdx];
          lum = patch.lum[pIdx];
          rb = patch.rb[pIdx];
          chr = patch.chr[pIdx];
          fl = patch.flags[pIdx];
        } else {
          const rgb = sampleFromStore(store, z, fx, fy);
          if (!rgb) continue;
          r = rgb[0]; g = rgb[1]; b = rgb[2];
          rb = r - b;
          lum = 0.299 * r + 0.587 * g + 0.114 * b;
          chr = Math.max(r, g, b) - Math.min(r, g, b);
          if (isGreenFoliage(r, g, b) || isMurkyRiverWater(r, g, b)) fl |= FLAG_FOLIAGE;
          if (isRoadMarkingPixel(r, g, b)) fl |= FLAG_MARKING;
          if (isDarkSepiaAsphaltColor(lum, rb)) fl |= FLAG_DARK_SEPIA;
          if (isWarmSunlitPavementColor(lum, rb, chr)) fl |= FLAG_WARM_SUNLIT;
          if (isCoolSunlitAsphaltColor(lum, rb)) fl |= FLAG_COOL_SUNLIT;
          if (isPe1sDesertAsphaltColor(lum, rb, chr)) fl |= FLAG_PE1S_DESERT;
          if (isPe1sDesertMarkingColor(r, g, b)) fl |= FLAG_PE1S_MARKING;
        }
      } else {
        const rgb = sampleFromStore(store, z, fx, fy);
        if (!rgb) continue;
        r = rgb[0]; g = rgb[1]; b = rgb[2];
        rb = r - b;
        lum = 0.299 * r + 0.587 * g + 0.114 * b;
        chr = Math.max(r, g, b) - Math.min(r, g, b);
        if (isGreenFoliage(r, g, b) || isMurkyRiverWater(r, g, b)) fl |= FLAG_FOLIAGE;
        if (isRoadMarkingPixel(r, g, b)) fl |= FLAG_MARKING;
        if (isDarkSepiaAsphaltColor(lum, rb)) fl |= FLAG_DARK_SEPIA;
        if (isWarmSunlitPavementColor(lum, rb, chr)) fl |= FLAG_WARM_SUNLIT;
        if (isCoolSunlitAsphaltColor(lum, rb)) fl |= FLAG_COOL_SUNLIT;
        if (isPe1sDesertAsphaltColor(lum, rb, chr)) fl |= FLAG_PE1S_DESERT;
        if (isPe1sDesertMarkingColor(r, g, b)) fl |= FLAG_PE1S_MARKING;
      }

      tot++;
      lumSum += lum;
      lumCnt++;
      if ((fl & FLAG_FOLIAGE) !== 0) {
        foliage++;
        continue;
      }
      const isDarkSepiaRoad = (fl & FLAG_DARK_SEPIA) !== 0;
      const isCoolSunlit = (fl & FLAG_COOL_SUNLIT) !== 0;
      const isWarmSunlit =
        allowWarmSunlitBand &&
        ((fl & FLAG_WARM_SUNLIT) !== 0 ||
          (lum >= 82 && lum <= 145 && rb <= (lum <= 122 ? 29.5 : 25.5) && chr <= 38));
      const isPe1sDesert = allowPe1sDesertBand && (fl & FLAG_PE1S_DESERT) !== 0;
      const isPe1sMark = allowPe1sDesertBand && (fl & FLAG_PE1S_MARKING) !== 0;
      if (isCoolSunlit) coolSunlitCnt++;
      const inOuterRing = dm >= 6.8;
      if (inOuterRing) outerRingTot++;
      const isSoftWhiteStripe = (sr: number, sg: number, sb: number): boolean => {
        const sLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
        const sChr = Math.max(sr, sg, sb) - Math.min(sr, sg, sb);
        const sRb = sr - sb;
        return sLum >= 105 && (sChr <= 36 || isCoolBlueCastWhite(sr, sg, sb)) && sRb <= 14;
      };
      const isSepiaPeakStripe = (sr: number, sg: number, sb: number): boolean => {
        const sLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
        const sChr = Math.max(sr, sg, sb) - Math.min(sr, sg, sb);
        const sRb = sr - sb;
        return sLum >= 105 && sChr <= 38 && sRb >= 18 && sRb <= 30 && sr - sg <= (sg - sb) * 1.15 + 6;
      };
      const isNearPeakPos = (pxX: number, pxY: number, tolM: number): boolean => {
        if (!roadAxis?.linePeaksU?.length) return false;
        const dxM = (pxX - rx) * sc;
        const dyM = (pxY - ry) * sc;
        const vPosM = dxM * vx + dyM * vy;
        const uRawM = dxM * roadAxis.ux + dyM * roadAxis.uy;
        const uPosM = axisCurve !== 0 ? invertConcentricCurveUBase(axisCurve, uRawM, vPosM) : uRawM;
        for (let k = 0; k < roadAxis.linePeaksU.length; k++) {
          if (Math.abs(uPosM - roadAxis.linePeaksU[k]) <= tolM) return true;
        }
        return false;
      };
      if (
        !isDarkSepiaRoad &&
        !(isConcrete && rb <= 30 && lum <= 148) &&
        !isWarmSunlit &&
        !isPe1sDesert &&
        !isPe1sMark &&
        (rb >= 12 || (!isConcrete && lum >= 96 && rb >= 7.0)) &&
        !(chr <= 46 && lum >= 122)
      ) {
        earth++;
        if (inOuterRing) outerEarth++;
        continue;
      }
      // Reject bright cool-grey riverbed silt/sand (lum >= 171, r-b >= -12) unless concrete or cool blue sunlit 30A asphalt
      if (!isConcrete && !isCoolSunlit && lum >= 171 && rb <= 12) {
        brightSand++;
        if (dm >= 8.0) {
          outerTot++;
          outerSand++;
        }
        continue;
      }
      if (dm >= 8.0) outerTot++;
      const n1Raw = patchSampleLum(store, z, patch, fx + ca * 1.4, fy + sa * 1.4);
      const n2Raw = patchSampleLum(store, z, patch, fx - sa * 1.4, fy + ca * 1.4);
      const n1Lum = n1Raw >= 0 ? n1Raw : lum;
      const n2Lum = n2Raw >= 0 ? n2Raw : lum;
      const maxJump = Math.max(Math.abs(lum - n1Lum), Math.abs(lum - n2Lum));
      let alongSmoothNeutral = false;
      if (roadAxis) {
        let lvx = vx;
        let lvy = vy;
        if (Math.abs(axisCurve) >= 1e-5) {
          const vProj = (ca * vx + sa * vy) * dm;
          const rCur = 1 / (2 * Math.abs(axisCurve));
          const duDv = Math.sign(axisCurve) * (vProj / Math.sqrt(Math.max(4, rCur * rCur - vProj * vProj)));
          const slope = Math.max(-1.3, Math.min(1.3, duDv));
          const tLen = Math.hypot(vx + roadAxis.ux * slope, vy + roadAxis.uy * slope) || 1;
          lvx = (vx + roadAxis.ux * slope) / tLen;
          lvy = (vy + roadAxis.uy * slope) / tLen;
        }
        const lCenter = patchSampleLumBilinear(store, z, patch, fx + 0.5, fy + 0.5) ?? lum;
        const lv1 = patchSampleLumBilinear(store, z, patch, fx + 0.5 + lvx * 1.4, fy + 0.5 + lvy * 1.4) ?? lCenter;
        const lv2 = patchSampleLumBilinear(store, z, patch, fx + 0.5 - lvx * 1.4, fy + 0.5 - lvy * 1.4) ?? lCenter;
        const alongJump = Math.max(Math.abs(lCenter - lv1), Math.abs(lCenter - lv2));
        const maxAlongJump = isDarkSepiaRoad && rb >= 17 && lum <= 85 ? 8.5 : 6.5;
        if (
          alongJump <= maxAlongJump &&
          (rb <= 8 || isDarkSepiaRoad || isWarmSunlit || isPe1sDesert || (isConcrete && rb <= 30)) &&
          (lum <= 148 || isCoolSunlit || isSoftWhiteStripe(r, g, b))
        ) {
          alongSmoothNeutral = true;
        }
      }
      const isSelfSepiaStripeOnPeak =
        Boolean(roadAxis?.linePeaksU?.length) &&
        isSepiaPeakStripe(r, g, b) &&
        isNearPeakPos(fx, fy, 0.72);
      const pavedOrStripeForPeak = (isDarkSepiaRoad && rb >= 17) || isSelfSepiaStripeOnPeak;
      const checkNeighborMark = (nx: number, ny: number): boolean => {
        const allowPeakStripe = pavedOrStripeForPeak && isNearPeakPos(nx, ny, 0.72);
        if (patch) {
          const pIdx = ensurePatchPixel(patch, nx, ny);
          if (pIdx >= 0) {
            if ((patch.flags[pIdx] & FLAG_MARKING) !== 0) return true;
            if (allowPe1sDesertBand && (patch.flags[pIdx] & FLAG_PE1S_MARKING) !== 0) return true;
            return (
              (alongSmoothNeutral && isSoftWhiteStripe(patch.rArr[pIdx], patch.gArr[pIdx], patch.bArr[pIdx])) ||
              (allowPeakStripe && isSepiaPeakStripe(patch.rArr[pIdx], patch.gArr[pIdx], patch.bArr[pIdx]))
            );
          }
          if (pIdx === -1) return false;
        }
        const nRgb = sampleFromStore(store, z, nx, ny);
        if (!nRgb) return false;
        return (
          isRoadMarkingPixel(nRgb[0], nRgb[1], nRgb[2]) ||
          (allowPe1sDesertBand && isPe1sDesertMarkingColor(nRgb[0], nRgb[1], nRgb[2])) ||
          (alongSmoothNeutral && isSoftWhiteStripe(nRgb[0], nRgb[1], nRgb[2])) ||
          (allowPeakStripe && isSepiaPeakStripe(nRgb[0], nRgb[1], nRgb[2]))
        );
      };
      const hasMarkingSample =
        (fl & FLAG_MARKING) !== 0 ||
        isPe1sMark ||
        isSelfSepiaStripeOnPeak ||
        (alongSmoothNeutral && (isSoftWhiteStripe(r, g, b) || lum <= 78 || isDarkSepiaRoad || isWarmSunlit || isPe1sDesert)) ||
        checkNeighborMark(fx + ca * 1.4, fy + sa * 1.4) ||
        checkNeighborMark(fx - sa * 1.4, fy + ca * 1.4);
      if (!hasMarkingSample && !alongSmoothNeutral && maxJump > 11.8) {
        rough++;
        continue;
      }
      const isPaint = hasMarkingSample || alongSmoothNeutral || (chr <= 46 && rb <= 18 && lum >= 64);
      if (maxJump <= 13.5 || isPaint) {
        ok++;
        if (dm >= 6.8) outerOk++;
      }
    }
  }

  if (tot < 12) return { confirmed: true, roadFrac: 1 };
  const roadFrac = ok / tot;
  const meanLum = lumCnt > 0 ? lumSum / lumCnt : 0;
  const maxRoadLum = isConcrete ? CONCRETE_MAX_LUM : coolSunlitCnt / tot >= 0.35 ? 186 : ASPHALT_MAX_LUM;
  const sandOk =
    brightSand / tot <= 0.28 ||
    (outerTot >= 10 && outerSand / outerTot <= 0.26 && roadFrac >= 0.46 && meanLum <= 145);
  const localizedVehicleOuterOk =
    !isConcrete &&
    Boolean(roadAxis) &&
    outerRingTot >= 8 &&
    outerEarth / outerRingTot <= 0.16 &&
    outerOk / outerRingTot >= 0.65 &&
    roadFrac >= 0.36;
  const mottledScrub =
    !isConcrete &&
    Boolean(roadAxis) &&
    isMottledScrubTerrain(store, z, rx, ry, sc, roadAxis!.ux, roadAxis!.uy, -3.4, 3.4, axisCurve, patch);
  const rockyCoolCliff =
    !isConcrete &&
    Boolean(roadAxis) &&
    isIsotropicCoolRockyTerrain(store, z, rx, ry, sc, roadAxis!.ux, roadAxis!.uy, 2.6, axisCurve, patch);
  const confirmed =
    !mottledScrub &&
    !rockyCoolCliff &&
    (((roadFrac >= 0.54 || (sandOk && brightSand / tot > 0.28 && (ok + brightSand) / tot >= 0.72)) &&
      earth / tot <= 0.30 &&
      rough / tot <= 0.28) ||
      (localizedVehicleOuterOk && rough / tot <= 0.34)) &&
    foliage / tot <= 0.25 &&
    sandOk &&
    meanLum <= maxRoadLum;
  return { confirmed, roadFrac };
}

function paintCircularRadarMask(
  pZ: number,
  pRx: number,
  pRy: number,
  pSc: number,
  maxRadiusM: number,
  smoothR: Float64Array,
  ux: number,
  uy: number,
  leftBoundU: number,
  rightBoundU: number,
  colorCode: number,
  rawCheckStore?: Record<string, RawSatTile | undefined>,
  isConcrete: boolean = false,
  allowWarmSunlitMask: boolean = false,
  curveQuadU: number = 0,
  allowPe1sDesertMask: boolean = false
): void {
  const paintRadPx = Math.min(110, Math.ceil(maxRadiusM / pSc));
  const cRx = Math.floor(pRx);
  const cRy = Math.floor(pRy);
  const twoPi = Math.PI * 2;
  const clampedCurve = Math.max(-0.055, Math.min(0.055, curveQuadU));

  const patch = rawCheckStore ? createSatPatchCache(rawCheckStore, pZ, pRx, pRy, paintRadPx + 10) : undefined;
  const tx0 = (cRx - paintRadPx - 8) >> 8;
  const ty0 = (cRy - paintRadPx - 8) >> 8;
  const tx1 = (cRx + paintRadPx + 8) >> 8;
  const ty1 = (cRy + paintRadPx + 8) >> 8;
  const tw = tx1 - tx0 + 1;
  const th = ty1 - ty0 + 1;
  const outTiles = new Array<TileMaskResult | undefined>(tw * th);
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      outTiles[(ty - ty0) * tw + (tx - tx0)] = satTileData[`${pZ}/${tx}/${ty}`];
    }
  }

  const paintBit = (wx: number, wy: number) => {
    const gx = (wx >> 8) - tx0;
    const gy = (wy >> 8) - ty0;
    const tile =
      gx >= 0 && gx < tw && gy >= 0 && gy < th
        ? outTiles[gy * tw + gx]
        : satTileData[`${pZ}/${wx >> 8}/${wy >> 8}`];
    if (!tile?.bits) return;
    const tidx = ((wy & 255) << 8) | (wx & 255);
    tile.bits[tidx >> 3] |= 1 << (tidx & 7);
    if (tile.colorMap && colorCode > 0) {
      tile.colorMap[tidx] = colorCode;
    }
  };

  const shouldSkipMaskPixel = (wx: number, wy: number): boolean => {
    if (!rawCheckStore || !patch) return false;
    const pIdx = ensurePatchPixel(patch, wx, wy);
    let r = 0, g = 0, b = 0, lum = 0, rb = 0, fl = 0;
    if (pIdx === -1) return false;
    if (pIdx >= 0) {
      fl = patch.flags[pIdx];
      if ((fl & FLAG_FOLIAGE) !== 0) return true;
      r = patch.rArr[pIdx];
      g = patch.gArr[pIdx];
      b = patch.bArr[pIdx];
      lum = patch.lum[pIdx];
      rb = patch.rb[pIdx];
    } else {
      const rgb = sampleFromStore(rawCheckStore, pZ, wx, wy);
      if (!rgb) return false;
      r = rgb[0]; g = rgb[1]; b = rgb[2];
      if (isGreenFoliage(r, g, b) || isMurkyRiverWater(r, g, b)) return true;
      lum = 0.299 * r + 0.587 * g + 0.114 * b;
      rb = r - b;
      if (isRoadMarkingPixel(r, g, b)) fl |= FLAG_MARKING;
      if (isDarkSepiaAsphaltColor(lum, rb)) fl |= FLAG_DARK_SEPIA;
      if (isCoolSunlitAsphaltColor(lum, rb)) fl |= FLAG_COOL_SUNLIT;
      if (isPe1sDesertAsphaltColor(lum, rb, Math.max(r, g, b) - Math.min(r, g, b))) fl |= FLAG_PE1S_DESERT;
      if (isPe1sDesertMarkingColor(r, g, b)) fl |= FLAG_PE1S_MARKING;
    }
    const isYellowPaint = rb >= 26 && g - b >= 20 && lum >= 85;
    const isSepiaAsphalt = (fl & FLAG_DARK_SEPIA) !== 0;
    const isMark = (fl & FLAG_MARKING) !== 0 || (allowPe1sDesertMask && (fl & FLAG_PE1S_MARKING) !== 0);
    const isPe1sAsphalt = allowPe1sDesertMask && (fl & FLAG_PE1S_DESERT) !== 0;
    const isCoolSunlit = (fl & FLAG_COOL_SUNLIT) !== 0;
    const rbLimit = isConcrete || allowWarmSunlitMask ? (lum <= 122 ? 29.5 : 24.5) : 14;
    if (!isYellowPaint && !isSepiaAsphalt && !isPe1sAsphalt && !isMark && rb >= rbLimit && lum > 88) return true;
    if (!isConcrete && !allowWarmSunlitMask && !isYellowPaint && !isSepiaAsphalt && !isPe1sAsphalt && !isMark && lum >= 92 && rb >= 10.0) {
      return true;
    }
    if (!isConcrete && !isCoolSunlit && lum > 170 && rb < 14) return true;
    if (!isMark) {
      const p1 = ensurePatchPixel(patch, wx + 2, wy);
      let l1 = lum;
      let n1Mark = false;
      if (p1 >= 0) {
        l1 = patch.lum[p1];
        n1Mark = (patch.flags[p1] & FLAG_MARKING) !== 0;
      } else if (p1 === -2) {
        const n1 = sampleFromStore(rawCheckStore, pZ, wx + 2, wy);
        if (n1) {
          l1 = 0.299 * n1[0] + 0.587 * n1[1] + 0.114 * n1[2];
          n1Mark = isRoadMarkingPixel(n1[0], n1[1], n1[2]);
        }
      }
      if (!n1Mark && Math.abs(lum - l1) >= 18) return true;

      const p2 = ensurePatchPixel(patch, wx, wy + 2);
      let l2 = lum;
      let n2Mark = false;
      if (p2 >= 0) {
        l2 = patch.lum[p2];
        n2Mark = (patch.flags[p2] & FLAG_MARKING) !== 0;
      } else if (p2 === -2) {
        const n2 = sampleFromStore(rawCheckStore, pZ, wx, wy + 2);
        if (n2) {
          l2 = 0.299 * n2[0] + 0.587 * n2[1] + 0.114 * n2[2];
          n2Mark = isRoadMarkingPixel(n2[0], n2[1], n2[2]);
        }
      }
      if (!n2Mark && Math.abs(lum - l2) >= 18) return true;
    }
    return false;
  };

  const vx = -uy;
  const vy = ux;
  const hasCurve = Math.abs(clampedCurve) >= 1e-5;
  for (let dy = -paintRadPx; dy <= paintRadPx; dy++) {
    for (let dx = -paintRadPx; dx <= paintRadPx; dx++) {
      const distM = Math.hypot(dx, dy) * pSc;
      if (distM > maxRadiusM) continue;

      const uProj = dx * pSc * ux + dy * pSc * uy;
      const vProj = dx * pSc * vx + dy * pSc * vy;
      const uMin = hasCurve ? evalConcentricCurveU(clampedCurve, leftBoundU, vProj) : leftBoundU;
      const uMax = hasCurve ? evalConcentricCurveU(clampedCurve, rightBoundU, vProj) : rightBoundU;
      if (uProj < uMin || uProj > uMax) continue;

      let ang = Math.atan2(dy, dx);
      if (ang < 0) ang += twoPi;
      const binF = (ang / twoPi) * NUM_RAYS;
      const b0 = Math.floor(binF) % NUM_RAYS;
      const b1 = (b0 + 1) % NUM_RAYS;
      const frac = binF - Math.floor(binF);
      const allowedM = smoothR[b0] + (smoothR[b1] - smoothR[b0]) * frac;
      if (distM > allowedM) continue;

      const wx = cRx + dx;
      const wy = cRy + dy;
      if (shouldSkipMaskPixel(wx, wy)) continue;
      paintBit(wx, wy);
    }
  }

  // Fill bounded longitudinal corridor along (vx, vy) = (-uy, ux), clipped smoothly inside the circular radar footprint
  const clipR = Math.min(maxRadiusM + 0.15, 12.15);
  const clipRSq = clipR * clipR;
  const stepM = Math.max(0.08, pSc * 0.65);
  for (let v = -clipR; v <= clipR; v += stepM) {
    for (let uBase = leftBoundU; uBase <= rightBoundU; uBase += stepM) {
      const u = hasCurve ? evalConcentricCurveU(clampedCurve, uBase, v) : uBase;
      if (u * u + v * v > clipRSq) continue;
      const wx = Math.floor(pRx + (ux * u + vx * v) / pSc);
      const wy = Math.floor(pRy + (uy * u + vy * v) / pSc);
      if (shouldSkipMaskPixel(wx, wy)) continue;
      paintBit(wx, wy);
    }
  }
}

function formatThreeLineRadarDots(
  rx: number,
  ry: number,
  z: number,
  sc: number,
  ux: number,
  uy: number,
  leftBoundU: number,
  midU: number,
  rightBoundU: number,
  midCoords?: Array<{ fx: number; fy: number; v: number }>,
  store?: Record<string, RawSatTile | undefined>,
  clipRadiusM: number = 11.15,
  curveQuadU: number = 0,
  patch?: SatPatchCache
): [number, number][] {
  const vx = -uy;
  const vy = ux;
  const R_CLIP = clipRadiusM;
  const pts: [number, number][] = [];
  const ptPxX: number[] = [];
  const ptPxY: number[] = [];
  const minSepPx = Math.max(4.0, 1.35 / sc);
  const minSepPxSq = minSepPx * minSepPx;
  const clampedCurve = Math.max(-0.055, Math.min(0.055, curveQuadU));

  const pushUnique = (fx: number, fy: number) => {
    if (store) {
      if (patch) {
        const idx = ensurePatchPixel(patch, fx, fy);
        if (idx === -1 || (idx === -2 && !sampleFromStore(store, z, fx, fy))) return;
      } else if (!sampleFromStore(store, z, fx, fy)) {
        return;
      }
    }
    if (pts.length >= 44) return;
    for (let i = 0; i < pts.length; i++) {
      const dx = ptPxX[i] - fx;
      const dy = ptPxY[i] - fy;
      if (dx * dx + dy * dy < minSepPxSq) return;
    }
    const ll = pxToLatLon(fx, fy, z);
    const pr = proj(ll[0], ll[1], z);
    pts.push(ll);
    ptPxX.push(pr[0]);
    ptPxY.push(pr[1]);
  };

  const sampleEdgeDots = (uEdge: number, stepM: number) => {
    let vMin = 0;
    let vMax = 0;
    let foundValid = false;
    const scanLim = R_CLIP - 0.35;
    for (let v = -scanLim; v <= scanLim + 1e-6; v += 0.25) {
      const uAtV = Math.abs(clampedCurve) >= 1e-5 ? evalConcentricCurveU(clampedCurve, uEdge, v) : uEdge;
      if (uAtV * uAtV + v * v <= R_CLIP * R_CLIP) {
        if (!foundValid) {
          vMin = v;
          vMax = v;
          foundValid = true;
        } else {
          vMax = v;
        }
      }
    }
    if (!foundValid || vMax - vMin < 2.2) return;
    const span = vMax - vMin;
    const count = Math.max(3, Math.min(13, Math.floor(span / stepM) + 1));
    const actualStep = span / Math.max(1, count - 1);
    for (let k = 0; k < count; k++) {
      const v = vMin + k * actualStep;
      const uAtV = Math.abs(clampedCurve) >= 1e-5 ? evalConcentricCurveU(clampedCurve, uEdge, v) : uEdge;
      if (uAtV * uAtV + v * v > R_CLIP * R_CLIP) continue;
      const fx = rx + (ux * uAtV + vx * v) / sc;
      const fy = ry + (uy * uAtV + vy * v) / sc;
      pushUnique(fx, fy);
    }
  };

  // 1) Extremo superior y extremo inferior (siempre formato uniforme tipo imagen de referencia)
  sampleEdgeDots(leftBoundU, 1.75);
  sampleEdgeDots(rightBoundU, 1.75);

  // 2) Línea media: si se detectaron píxeles pintados, respetar tramos discontinuos; si no, trazar eje medio
  const midTolM = Math.abs(clampedCurve) >= 0.002 ? 0.70 : 0.90;
  const validMid = (midCoords || [])
    .filter((c) => {
      const du = (c.fx - rx) * sc * ux + (c.fy - ry) * sc * uy;
      const dv = (c.fx - rx) * sc * vx + (c.fy - ry) * sc * vy;
      const expectedMidU = Math.abs(clampedCurve) >= 1e-5 ? evalConcentricCurveU(clampedCurve, midU, dv) : midU;
      return Math.abs(du - expectedMidU) <= midTolM && du * du + dv * dv <= R_CLIP * R_CLIP;
    })
    .sort((a, b) => a.v - b.v);

  if (validMid.length >= 2) {
    const midStepM = 1.6;
    let lastV = -1e9;
    let addedMid = 0;
    for (let i = 0; i < validMid.length; i++) {
      const c = validMid[i];
      if (c.v - lastV >= midStepM) {
        pushUnique(c.fx, c.fy);
        lastV = c.v;
        addedMid++;
        if (addedMid >= 12) break;
      }
    }
  } else {
    sampleEdgeDots(midU, 2.2);
  }

  return pts;
}

/**
 * Pure 360° Concentric Circular Radar centered on the drop tip (rx, ry):
 * Evaluates road-line patterns inside a 12 m radar circle using Peru road geometry parameters:
 *  1) "3_lines": 3 consecutive longitudinal painted lines (white or yellow) on a paved road
 *  2) "2_lines": 2 white/yellow lane boundaries enclosing the paved carriageway
 *  3) "dashed_center": discontinuous middle line (white or yellow) flanked by paved lanes
 *  4) When lines are faint/not visible, delegates to satellite road-fill contingency in computeSatDistances
 */
function runCircularRadar(
  store: Record<string, RawSatTile | undefined>,
  rx: number,
  ry: number,
  z: number,
  sc: number,
  colorCode: number,
  paintMask: boolean,
  osmHint?: OsmGuideHint,
  paintZoom?: number,
  paintRx?: number,
  paintRy?: number,
  paintSc?: number,
  wideShiftedSearch: boolean = false
): CircularRadarOutput {
  const U_STEP = 0.25;
  const V_STEP = 0.45;
  const U_MAX = wideShiftedSearch ? 16.0 : 13.0;
  const V_MAX = 11.5;
  const DISC_R = wideShiftedSearch ? 16.6 : 13.4;

  const isConcreteRoad = isConcreteSurface(osmHint?.surface);
  const allowPe1sDesert = !isConcreteRoad && isPe1sRouteHint(osmHint);
  const peruSpec = (osmHint?.kind && PERU_ROAD_CATALOG[osmHint.kind]) || PERU_ROAD_CATALOG.trunk;
  const osmGeoSplit = osmHint?.kind
    ? getPeruRoadGeometrySplit(osmHint.kind, osmHint.surface ? { surface: osmHint.surface } : undefined)
    : null;
  const hasExplicitWideOsm = Boolean(osmHint && osmGeoSplit && osmHint.halfM > osmGeoSplit.platformHalfM + 0.35);
  const expectedHalfCarriagewayM = osmGeoSplit
    ? hasExplicitWideOsm
      ? Math.max(osmGeoSplit.carriagewayHalfM, Math.min(6.0, osmHint!.halfM - 0.5))
      : osmGeoSplit.carriagewayHalfM
    : PERU_REFERENCE_MEASUREMENT.carriagewayCenterToUpperM;
  const expectedHalfPlatformM = osmHint
    ? Math.max(expectedHalfCarriagewayM, Math.min(7.5, osmHint.halfM))
    : peruSpec.centerToEdgeWithShoulderM;
  const expectedTotalCarriagewayM = expectedHalfCarriagewayM * 2;
  const expectedTotalPlatformM = expectedHalfPlatformM * 2;
  const branchCenterTolM = osmHint?.branchLocked ? Math.max(4.8, osmHint.halfM + 1.8) : Math.max(8.5, osmHint ? osmHint.halfM + 4.5 : 8.5);
  const dotClipRadiusM = wideShiftedSearch ? 16.5 : osmHint?.branchLocked ? 12.6 : 11.15;
  const osmBaseDeg = osmHint ? (((Math.atan2(osmHint.uy, osmHint.ux) * 180) / Math.PI + 360) % 180) : null;
  const matchesOsmCorridor = (
    leftU: number,
    rightU: number,
    uxCur: number,
    uyCur: number,
    is3LinesNeutral: boolean = false
  ): boolean => {
    if (!osmHint) return true;
    const osmCenterU = uxCur * osmHint.ux + uyCur * osmHint.uy >= 0 ? -osmHint.signedOffM : osmHint.signedOffM;
    const bandCenterU = (leftU + rightU) * 0.5;
    const driftM = Math.abs(bandCenterU - osmCenterU);
    if (osmHint.branchLocked) {
      return driftM <= branchCenterTolM;
    }
    const tightLimitM = Math.max(8.5, osmHint.halfM + 4.5);
    const wideLimitM = wideShiftedSearch
      ? Math.max(15.5, osmHint.halfM + 11.0)
      : Math.max(12.0, osmHint.halfM + 7.5);
    if (driftM <= tightLimitM) return true;
    return is3LinesNeutral && driftM <= wideLimitM;
  };

  const uBins: number[] = [];
  for (let u = -U_MAX; u <= U_MAX + 1e-6; u += U_STEP) uBins.push(Number(u.toFixed(2)));
  const nu = uBins.length;

  const vVals: number[] = [];
  for (let v = -V_MAX; v <= V_MAX + 1e-6; v += V_STEP) vVals.push(Number(v.toFixed(2)));
  const nvStride = vVals.length;

  const radarPatch = createSatPatchCache(store, z, rx, ry, Math.ceil((wideShiftedSearch ? 20.5 : 17.5) / sc) + 4);
  const rowPIdx = new Int32Array(nu);
  const rowFx = new Float64Array(nu);
  const rowFy = new Float64Array(nu);
  const rowR = new Uint8Array(nu);
  const rowG = new Uint8Array(nu);
  const rowB = new Uint8Array(nu);
  const rowFlags = new Uint8Array(nu);
  const rowChr = new Uint8Array(nu);
  const lums = new Float64Array(nu);
  const rbs = new Float64Array(nu);
  const tmpLumL = new Float64Array(5);
  const tmpLumR = new Float64Array(5);
  const tmpRbL = new Float64Array(5);
  const tmpRbR = new Float64Array(5);
  const tmpNearL = new Float64Array(3);
  const tmpNearR = new Float64Array(3);
  const sliceSeqFlat = new Uint8Array(nu * nvStride);
  const slicePavedFlat = new Uint8Array(nu * nvStride);
  const sliceLen = new Uint8Array(nu);

  interface AngleEval {
    deg: number;
    ux: number;
    uy: number;
    vx: number;
    vy: number;
    curveQuadU: number;
    suggestedCurveQuadU: number;
    pattern: '3_lines' | '2_lines' | 'dashed_center' | 'none';
    leftBoundU: number;
    rightBoundU: number;
    crossWidthM: number;
    accepted: boolean;
    roadConfirmed: boolean;
    excessM: number;
    linePeaks: LinePeak[];
    lineColors: Array<'blanca' | 'amarilla'>;
    centerlinePts: [number, number][];
    peakCoords?: Array<{ fx: number; fy: number }>;
    hasLitRoadHalf?: boolean;
    hasAdjacentLitRoad?: boolean;
    hasWarmSunlitRoad?: boolean;
    hasPe1sDesertRoad?: boolean;
    residualTiltDeg?: number;
    diagIntrusion?: boolean;
    badCornersCount?: number;
    negFarPavFrac?: number;
    posFarPavFrac?: number;
    negFarStripeFrac?: number;
    posFarStripeFrac?: number;
    score: number;
  }

  const evaluateAngle = (deg: number, curveQuadU: number = 0): AngleEval => {
    const k2 = Math.max(-0.055, Math.min(0.055, curveQuadU));
    const discLimitSq = (k2 !== 0 ? Math.max(14.2, DISC_R) : DISC_R) * (k2 !== 0 ? Math.max(14.2, DISC_R) : DISC_R);
    const th = (deg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    const osmAngleDiffDeg =
      osmBaseDeg !== null
        ? Math.min(Math.abs(deg - osmBaseDeg), 180 - Math.abs(deg - osmBaseDeg))
        : 0;
    const osmAnglePenalty =
      osmBaseDeg !== null
        ? Math.min(0.48, Math.max(0, osmAngleDiffDeg - 11) * 0.12) +
          Math.max(0, osmAngleDiffDeg - 19) * 0.08
        : 0;

    const whiteH = new Float64Array(nu);
    const yellowH = new Float64Array(nu);
    const stripeLumSum = new Float64Array(nu);
    const smoothH = new Float64Array(nu);
    const warmSunlitH = new Float64Array(nu);
    const pe1sDesertH = new Float64Array(nu);
    const foliageH = new Float64Array(nu);
    const lumSum = new Float64Array(nu);
    const rbSum = new Float64Array(nu);
    const totS = new Float64Array(nu);
    const farSmoothH = new Float64Array(nu);
    const farTotS = new Float64Array(nu);
    const farLumSum = new Float64Array(nu);
    const farRbSum = new Float64Array(nu);
    const farStripeH = new Float64Array(nu);
    const endFarStripeH = new Float64Array(nu);
    const negFarSmoothH = new Float64Array(nu);
    const negFarTotS = new Float64Array(nu);
    const negFarLumSum = new Float64Array(nu);
    const negFarRbSum = new Float64Array(nu);
    const posFarSmoothH = new Float64Array(nu);
    const posFarTotS = new Float64Array(nu);
    const posFarLumSum = new Float64Array(nu);
    const posFarRbSum = new Float64Array(nu);
    const negCurveStripeH = new Float64Array(nu);
    const posCurveStripeH = new Float64Array(nu);
    const negCurveSmoothH = new Float64Array(nu);
    const negCurveTotS = new Float64Array(nu);
    const posCurveSmoothH = new Float64Array(nu);
    const posCurveTotS = new Float64Array(nu);
    const nearCurveStripeH = new Float64Array(nu);
    const nearCurveSmoothH = new Float64Array(nu);
    const nearCurveTotS = new Float64Array(nu);
    const endFarSmoothH = new Float64Array(nu);
    const endFarTotS = new Float64Array(nu);
    const endFarLumSum = new Float64Array(nu);
    const endFarRbSum = new Float64Array(nu);
    sliceLen.fill(0);
    const sliceHitCoords: Array<Array<{ fx: number; fy: number; v: number }> | null> = new Array(nu).fill(null);

    for (let vi = 0; vi < vVals.length; vi++) {
      const v = vVals[vi];
      for (let ui = 0; ui < nu; ui++) {
        const u = k2 !== 0 ? evalConcentricCurveU(k2, uBins[ui], v) : uBins[ui];
        if (u * u + v * v > discLimitSq || Math.abs(u) > 15.5) {
          rowPIdx[ui] = -1;
          lums[ui] = -1;
          rbs[ui] = 0;
          continue;
        }
        const fx = rx + (ux * u + vx * v) / sc;
        const fy = ry + (uy * u + vy * v) / sc;
        rowFx[ui] = fx;
        rowFy[ui] = fy;
        const pIdx = ensurePatchPixel(radarPatch, fx, fy);
        rowPIdx[ui] = pIdx;
        if (pIdx >= 0) {
          rowR[ui] = radarPatch.rArr[pIdx];
          rowG[ui] = radarPatch.gArr[pIdx];
          rowB[ui] = radarPatch.bArr[pIdx];
          rowFlags[ui] = radarPatch.flags[pIdx];
          rowChr[ui] = radarPatch.chr[pIdx];
          lums[ui] = radarPatch.lum[pIdx];
          rbs[ui] = radarPatch.rb[pIdx];
        } else if (pIdx === -2) {
          const rgb = sampleFromStore(store, z, fx, fy);
          if (rgb) {
            rowPIdx[ui] = -3;
            const rr = rgb[0];
            const gg = rgb[1];
            const bb = rgb[2];
            const lumV = 0.299 * rr + 0.587 * gg + 0.114 * bb;
            const rbV = rr - bb;
            const mx = Math.max(rr, gg, bb);
            const mn = Math.min(rr, gg, bb);
            const chrV = mx - mn;
            let fl = 0;
            if (isGreenFoliage(rr, gg, bb) || isMurkyRiverWater(rr, gg, bb)) fl |= FLAG_FOLIAGE;
            if (isCoolBlueCastWhite(rr, gg, bb)) fl |= FLAG_COOL_WHITE;
            if (isDarkSepiaAsphaltColor(lumV, rbV)) fl |= FLAG_DARK_SEPIA;
            if (isWarmSunlitPavementColor(lumV, rbV, chrV)) fl |= FLAG_WARM_SUNLIT;
            if (isCoolSunlitAsphaltColor(lumV, rbV)) fl |= FLAG_COOL_SUNLIT;
            if (isPe1sDesertAsphaltColor(lumV, rbV, chrV)) fl |= FLAG_PE1S_DESERT;
            if (isPe1sDesertMarkingColor(rr, gg, bb)) fl |= FLAG_PE1S_MARKING;
            rowR[ui] = rr;
            rowG[ui] = gg;
            rowB[ui] = bb;
            rowFlags[ui] = fl;
            rowChr[ui] = chrV;
            lums[ui] = lumV;
            rbs[ui] = rbV;
          } else {
            rowPIdx[ui] = -1;
            lums[ui] = -1;
            rbs[ui] = 0;
          }
        } else {
          lums[ui] = -1;
          rbs[ui] = 0;
        }
      }

      for (let ui = 0; ui < nu; ui++) {
        if (lums[ui] < 0) continue;
        const uBase = uBins[ui];
        const fx = rowFx[ui];
        const fy = rowFy[ui];
        const r = rowR[ui];
        const g = rowG[ui];
        const b = rowB[ui];
        const lum = lums[ui];
        const rb = rbs[ui];
        const chr = rowChr[ui];
        const fl = rowFlags[ui];

        const foliage = (fl & FLAG_FOLIAGE) !== 0;
        const uPrev = k2 !== 0 ? evalConcentricCurveU(k2, uBase, v - 0.35) : uBase;
        const uNext = k2 !== 0 ? evalConcentricCurveU(k2, uBase, v + 0.35) : uBase;
        const lPrevRaw = patchSampleLum(store, z, radarPatch, rx + (ux * uPrev + vx * (v - 0.35)) / sc, ry + (uy * uPrev + vy * (v - 0.35)) / sc);
        const lNextRaw = patchSampleLum(store, z, radarPatch, rx + (ux * uNext + vx * (v + 0.35)) / sc, ry + (uy * uNext + vy * (v + 0.35)) / sc);
        const lP = lPrevRaw >= 0 ? lPrevRaw : lum;
        const lN = lNextRaw >= 0 ? lNextRaw : lum;
        const vRough = (Math.abs(lum - lP) + Math.abs(lum - lN)) * 0.5;
        const lUL = ui > 0 && lums[ui - 1] >= 0 ? lums[ui - 1] : lum;
        const lUR = ui + 1 < nu && lums[ui + 1] >= 0 ? lums[ui + 1] : lum;
        const uRough = (Math.abs(lum - lUL) + Math.abs(lum - lUR)) * 0.5;
        const isDarkSepiaAsphalt =
          (fl & FLAG_DARK_SEPIA) !== 0 &&
          ((vRough <= 9.6 && uRough <= 12.2) ||
            (vRough <= 5.8 &&
              lum <= 72 &&
              rb >= 12 &&
              rb <= 28 &&
              uRough <= 46 &&
              (uRough <= 24 || Math.min(lUL, lUR) <= 68)));
        const isSmoothWarmSunlit =
          (fl & FLAG_WARM_SUNLIT) !== 0 &&
          vRough <= 6.2 &&
          (uRough <= 10.5 ||
            (vRough <= 5.0 && Math.min(lUL, lUR) <= 122 && Math.max(lUL, lUR) >= lum + 12));
        const lUW3 = ui >= 3 && lums[ui - 3] >= 0 ? lums[ui - 3] : lum;
        const lUW3R = ui + 3 < nu && lums[ui + 3] >= 0 ? lums[ui + 3] : lum;
        const isSmoothPe1sDesert =
          allowPe1sDesert &&
          (fl & FLAG_PE1S_DESERT) !== 0 &&
          vRough <= 4.5 &&
          Math.abs(lP - lum) <= 4.5 &&
          Math.abs(lN - lum) <= 4.5 &&
          Math.abs(lP + lN - 2 * lum) <= 5.5 &&
          uRough <= 5.0 &&
          Math.abs(lUL - lum) <= 6.0 &&
          Math.abs(lUR - lum) <= 6.0 &&
          Math.abs(lUW3 - lum) <= 10.0 &&
          Math.abs(lUW3R - lum) <= 10.0;
        const isCleanSepiaStripeShoulder =
          !isConcreteRoad &&
          vRough <= 5.5 &&
          chr <= 38 &&
          rb >= 12 &&
          rb <= 28 &&
          lum >= 62 &&
          lum <= 142 &&
          uRough <= 65 &&
          Math.min(lUL, lUR) <= 68 &&
          Math.max(lUL, lUR) >= lum + 6;
        const isWarmEarth =
          ((!isConcreteRoad && !isSmoothWarmSunlit && !isSmoothPe1sDesert && (rb >= 12 || (lum >= 95 && rb >= 7.0))) ||
            (isConcreteRoad && (rb >= 30 || (rb >= 23 && lum > 125)))) &&
          !isDarkSepiaAsphalt &&
          !isCleanSepiaStripeShoulder;
        const isCoolSunlit = (fl & FLAG_COOL_SUNLIT) !== 0;
        const isBrightColdSand = !isConcreteRoad && !isCoolSunlit && lum > 170 && rb <= 12;
        const isCleanLongitudinalDarkOrStripe =
          vRough <= 5.8 &&
          ((lum <= 72 && (rb <= 8 || (isDarkSepiaAsphalt && rb >= 12 && rb <= 28)) && uRough <= 46) ||
            isCleanSepiaStripeShoulder ||
            (chr <= 40 && rb <= 16 && lum >= 62 && lum <= 168 && uRough <= 65 && (lUL < 95 || lUR < 95)));
        const isGrainyNeutralAsphalt =
          !isWarmEarth && !isBrightColdSand && lum >= 54 && lum <= 98 && rb <= 10 && vRough <= 13.5 && uRough <= 14.5;
        const pavedSlice =
          !foliage &&
          !isWarmEarth &&
          !isBrightColdSand &&
          ((vRough <= 11.2 && (uRough <= 14.0 || isCleanLongitudinalDarkOrStripe)) || isGrainyNeutralAsphalt)
            ? 1
            : 0;

        totS[ui]++;
        lumSum[ui] += lum;
        rbSum[ui] += rb;
        if (foliage) foliageH[ui]++;
        if (pavedSlice) {
          smoothH[ui]++;
          if (isSmoothWarmSunlit) warmSunlitH[ui]++;
          if (isSmoothPe1sDesert) pe1sDesertH[ui]++;
        }
        if (Math.abs(v) >= 5.8) {
          farTotS[ui]++;
          farLumSum[ui] += lum;
          farRbSum[ui] += rb;
          if (pavedSlice) farSmoothH[ui]++;
        }
        if (v <= -6.2) {
          negFarTotS[ui]++;
          negFarLumSum[ui] += lum;
          negFarRbSum[ui] += rb;
          if (pavedSlice) negFarSmoothH[ui]++;
        }
        if (v >= 6.2) {
          posFarTotS[ui]++;
          posFarLumSum[ui] += lum;
          posFarRbSum[ui] += rb;
          if (pavedSlice) posFarSmoothH[ui]++;
        }
        if (Math.abs(v) <= 4.0) {
          nearCurveTotS[ui]++;
          if (pavedSlice) nearCurveSmoothH[ui]++;
        } else if (v <= -5.5) {
          negCurveTotS[ui]++;
          if (pavedSlice) negCurveSmoothH[ui]++;
        } else if (v >= 5.5) {
          posCurveTotS[ui]++;
          if (pavedSlice) posCurveSmoothH[ui]++;
        }
        if (Math.abs(v) >= 8.2) {
          endFarTotS[ui]++;
          endFarLumSum[ui] += lum;
          endFarRbSum[ui] += rb;
          if (pavedSlice) endFarSmoothH[ui]++;
        }
        const slPos = ui * nvStride + sliceLen[ui]++;
        slicePavedFlat[slPos] = pavedSlice;

        if (foliage) {
          sliceSeqFlat[slPos] = 0;
          continue;
        }

        let nL = 0;
        const kL0 = ui - 7 > 0 ? ui - 7 : 0;
        const kL1 = ui - 3;
        for (let k = kL0; k <= kL1; k++) {
          if (lums[k] >= 0) {
            tmpLumL[nL] = lums[k];
            tmpRbL[nL] = rbs[k];
            nL++;
          }
        }
        let nR = 0;
        const kR0 = ui + 3;
        const kR1 = ui + 7 < nu - 1 ? ui + 7 : nu - 1;
        for (let k = kR0; k <= kR1; k++) {
          if (lums[k] >= 0) {
            tmpLumR[nR] = lums[k];
            tmpRbR[nR] = rbs[k];
            nR++;
          }
        }
        if (nL < 2 || nR < 2) {
          sliceSeqFlat[slPos] = 0;
          continue;
        }

        sortSmallFloat64(tmpLumL, nL);
        sortSmallFloat64(tmpLumR, nR);
        sortSmallFloat64(tmpRbL, nL);
        sortSmallFloat64(tmpRbR, nR);

        const lMed = tmpLumL[Math.floor(nL * 0.45)];
        const rMed = tmpLumR[Math.floor(nR * 0.45)];
        const fMin = Math.min(lMed, rMed);
        const fMax = Math.max(lMed, rMed);
        const lMedRb = tmpRbL[Math.floor(nL * 0.5)];
        const rMedRb = tmpRbR[Math.floor(nR * 0.5)];
        const fMaxRb = Math.max(lMedRb, rMedRb);
        const isCoolWhitePx = (fl & FLAG_COOL_WHITE) !== 0;

        const isWarmDesertBorderWhite =
          (fMin <= 88 &&
            fMax >= 140 &&
            fMaxRb >= 22 &&
            ((chr <= 38 && rb <= 24) ||
              (chr <= 72 && rb <= Math.min(72, fMaxRb - 10) && r - g <= (g - b) * 1.15 + 6)) &&
            lum >= Math.max(152, fMin + 55) &&
            lum >= fMax - 12) ||
          (fMin >= 55 &&
            fMin <= 85 &&
            fMax >= 115 &&
            Math.min(lMedRb, rMedRb) >= 24 &&
            fMaxRb >= 24 &&
            chr <= 58 &&
            rb <= Math.min(64, fMaxRb + 4) &&
            r - g <= (g - b) * 1.15 + 6 &&
            lum >= Math.max(126, fMin + 45) &&
            lum >= fMax - 4);
        const isSepiaCastRoadWhite =
          (fMin <= 84 || (fMin <= 96 && fMaxRb >= 28)) &&
          fMaxRb >= 24 &&
          rb <= Math.min(72, fMaxRb + 8) &&
          chr <= Math.min(74, fMaxRb + 10) &&
          r - g <= (g - b) * 1.15 + 6 &&
          lum >= Math.max(105, fMin + 42) &&
          lum >= fMax + 18;
        const isCoolBlueRoadFlank = fMax > 148 && fMax <= 186 && Math.min(lMedRb, rMedRb) <= -13;
        const isCoolWhiteStripe =
          isCoolWhitePx &&
          lum >= Math.max(176, fMax + 10) &&
          lum >= fMin + 16;
        const isCrispBorderWhite =
          isWarmDesertBorderWhite ||
          isSepiaCastRoadWhite ||
          (fMin <= 88 &&
            fMax >= 120 &&
            ((chr <= 30 && rb <= 16) || isCoolWhitePx) &&
            lum >= Math.max(186, fMax + 14)) ||
          (fMin <= 125 &&
            fMax >= 126 &&
            fMax <= 186 &&
            Math.min(lMedRb, rMedRb) <= -13 &&
            (isCoolWhitePx || (chr <= 32 && rb <= 4)) &&
            lum >= Math.max(178, fMax + 14) &&
            lum >= fMin + 40);
        const isCliffShadowSeam =
          !isCrispBorderWhite &&
          ((fMin <= 58 && fMax >= 162 && fMax - fMin >= 85 && fMaxRb <= 13) ||
            (fMin <= 44 && fMax >= 72 && fMax - fMin >= 36 && fMaxRb <= 18 && lum < fMax + 6));
        const flankTooBrightForAsphalt =
          !isConcreteRoad &&
          !isCrispBorderWhite &&
          (isCoolBlueRoadFlank
            ? !(isCoolWhiteStripe || (fMax <= 168 && lum >= Math.max(176, fMax + 16) && chr <= 46 && rb <= 14))
            : fMax > 168 || (fMax > 148 && !(lum >= Math.max(196, fMax + 18) && chr <= 28 && rb <= 14)));
        const isInteriorWhite =
          !isCliffShadowSeam &&
          !flankTooBrightForAsphalt &&
          chr <= 46 &&
          rb <= Math.min(fMax < 95 ? 34 : 30, Math.max(18, fMaxRb + 7)) &&
          (fMax < 36
            ? lum >= Math.max(36, fMin + 22) && lum >= fMax + 16
            : fMax < 105
            ? lum >= Math.max(60, fMin + 17) && lum >= fMax + (fMaxRb <= 14 ? 9.5 : 11)
            : fMin >= 88 && fMax <= 130 && Math.min(lMedRb, rMedRb) > -12
            ? lum >= Math.max(122, fMin + 18) && lum >= fMax + 10.5
            : fMin >= 102 && Math.min(lMedRb, rMedRb) > -12
            ? lum >= Math.max(170, fMin + 24) && lum >= fMax + 14
            : fMax >= 122 && fMaxRb < 20 && Math.min(lMedRb, rMedRb) > -12
            ? lum >= Math.max(168, fMin + 24) && lum >= fMax + 16
            : lum >= Math.max(122, fMin + 24) && lum >= fMax + 10);
        const desertEdgeAsphaltOk = (medLum: number, medRb: number): boolean =>
          (medLum <= 102 && (medRb <= 16 || isDarkSepiaAsphaltColor(medLum, medRb))) ||
          (medLum <= 122 && medRb <= 21);
        const desertEdgePixelOk = (otherMedLum: number, otherMedRb: number, roadMedLum: number, roadMedRb: number): boolean =>
          ((otherMedRb >= Math.max(14, rb + 4) &&
            roadMedLum <= 102 &&
            chr <= 38 &&
            rb <= 24 &&
            lum >= 112 &&
            lum >= roadMedLum + 26 &&
            (otherMedRb >= 22
              ? lum >= otherMedLum - 22 || lum >= otherMedLum + 8
              : (rb <= 12 && chr <= 24 && otherMedRb >= Math.max(15, rb + 7))
              ? lum >= otherMedLum - 18 || lum >= otherMedLum + 8
              : lum >= otherMedLum + 4)) ||
            (otherMedRb >= Math.max(24, roadMedRb + 4) &&
              roadMedLum > 85 &&
              roadMedLum <= 122 &&
              otherMedLum >= roadMedLum + 16 &&
              chr <= 36 &&
              rb <= Math.min(28, otherMedRb - 3) &&
              lum >= Math.max(122, roadMedLum + 14) &&
              lum >= otherMedLum - 25) ||
            (otherMedRb >= Math.max(26, rb + 1) &&
              roadMedLum <= 68 &&
              chr <= 44 &&
              rb <= 39 &&
              r - g <= (g - b) * 1.15 + 6 &&
              lum >= Math.max(115, roadMedLum + 55) &&
              lum >= otherMedLum + 3) ||
            (otherMedRb >= Math.max(14, rb + 4) &&
              roadMedLum <= 102 &&
              chr <= 72 &&
              rb <= Math.min(68, otherMedRb - 24) &&
              r - g <= (g - b) * 1.15 + 6 &&
              lum >= 135 &&
              lum >= roadMedLum + 45 &&
              lum >= otherMedLum - 24) ||
            (otherMedRb >= Math.max(36, rb + 10) &&
              roadMedLum <= 105 &&
              chr <= 40 &&
              rb <= 28 &&
              lum >= 122 &&
              lum >= roadMedLum + 26 &&
              lum >= otherMedLum - 12) ||
            (otherMedRb >= Math.max(16, rb + 1) &&
              roadMedLum <= 64 &&
              chr <= 30 &&
              rb <= 21 &&
              lum >= 103 &&
              lum >= roadMedLum + 38 &&
              lum >= otherMedLum + 6) ||
            (otherMedRb >= Math.max(20, rb + 2) &&
              roadMedLum <= 64 &&
              chr <= 32 &&
              rb <= 28 &&
              lum >= 104 &&
              lum >= roadMedLum + 42 &&
              lum >= otherMedLum + 8));
        const isDesertBorderEdgeWhite =
          !isCliffShadowSeam &&
          ((desertEdgeAsphaltOk(lMed, lMedRb) && desertEdgePixelOk(rMed, rMedRb, lMed, lMedRb)) ||
            (desertEdgeAsphaltOk(rMed, rMedRb) && desertEdgePixelOk(lMed, lMedRb, rMed, rMedRb)));
        let isDarkAsphaltLocalPeakWhite = false;
        if (chr <= 42 && rb <= 16 && lum >= 44) {
          let nLN = 0;
          const kNL0 = ui - 4 > 0 ? ui - 4 : 0;
          const kNL1 = ui - 2;
          for (let k = kNL0; k <= kNL1; k++) {
            if (lums[k] >= 0) tmpNearL[nLN++] = lums[k];
          }
          if (nLN >= 1) {
            let nRN = 0;
            const kNR0 = ui + 2;
            const kNR1 = ui + 4 < nu - 1 ? ui + 4 : nu - 1;
            for (let k = kNR0; k <= kNR1; k++) {
              if (lums[k] >= 0) tmpNearR[nRN++] = lums[k];
            }
            if (nRN >= 1) {
              if (nLN > 1) sortSmallFloat64(tmpNearL, nLN);
              if (nRN > 1) sortSmallFloat64(tmpNearR, nRN);
              const lNearMed = tmpNearL[Math.floor(nLN * 0.5)];
              const rNearMed = tmpNearR[Math.floor(nRN * 0.5)];
              const nearMin = Math.min(lNearMed, rNearMed);
              const nearMax = Math.max(lNearMed, rNearMed);
              isDarkAsphaltLocalPeakWhite =
                (fMin <= 36 || nearMin <= 36) &&
                lum >= nearMin + 20 &&
                lum >= nearMax + 12;
            }
          }
        }
        const isPe1sEdgeFlank = (roadLum: number, roadRb: number, otherLum: number, otherRb: number): boolean =>
          roadLum >= 90 &&
          roadLum <= 134 &&
          roadRb >= 22 &&
          roadRb <= 40 &&
          otherRb >= 40 &&
          otherLum >= roadLum + 22 &&
          lum >= Math.max(158, roadLum + 42) &&
          lum >= otherLum - 22 &&
          chr <= 44 &&
          rb >= 30 &&
          rb <= 43 &&
          r - g <= (g - b) * 1.2 + 8;
        const isPe1sDesertEdgeWhite =
          allowPe1sDesert &&
          !isCliffShadowSeam &&
          (isPe1sEdgeFlank(lMed, lMedRb, rMed, rMedRb) || isPe1sEdgeFlank(rMed, rMedRb, lMed, lMedRb));
        const isPe1sDesertCenterDash =
          allowPe1sDesert &&
          !isCliffShadowSeam &&
          (fl & FLAG_PE1S_MARKING) !== 0 &&
          vRough <= 4.5 &&
          Math.abs(lP + lN - 2 * lum) <= 6.0 &&
          tmpLumL[nL - 1] - tmpLumL[0] <= 12 &&
          tmpLumR[nR - 1] - tmpLumR[0] <= 12 &&
          fMin >= 88 &&
          fMax <= 132 &&
          fMax - fMin <= 18 &&
          Math.min(lMedRb, rMedRb) >= 22 &&
          fMaxRb <= 40 &&
          lum >= fMax + 8.5 &&
          lum >= fMin + 12;
        const isWhite =
          isInteriorWhite ||
          isDesertBorderEdgeWhite ||
          isSepiaCastRoadWhite ||
          isWarmDesertBorderWhite ||
          isDarkAsphaltLocalPeakWhite ||
          isPe1sDesertEdgeWhite ||
          isPe1sDesertCenterDash;

        const isYellow =
          rb >= (fMax < 115 ? 28 : 34) &&
          r >= (fMax < 115 ? 108 : 130) &&
          g >= (fMax < 115 ? 88 : 108) &&
          g - b >= Math.max(22, (r - g) * 1.8) &&
          lum >= (fMax < 115 ? 86 : 105) &&
          ((lum >= fMax + 6 && lum >= fMin + 14) || rb >= Math.max(fMaxRb + 16, 30));

        if (isWhite) {
          whiteH[ui]++;
          if (Math.abs(v) >= 5.8) farStripeH[ui]++;
          if (Math.abs(v) >= 8.2) endFarStripeH[ui]++;
          if (v <= -5.5) negCurveStripeH[ui]++;
          else if (v >= 5.5) posCurveStripeH[ui]++;
          else if (Math.abs(v) <= 4.0) nearCurveStripeH[ui]++;
          stripeLumSum[ui] += lum;
          sliceSeqFlat[slPos] = 1;
          let hc = sliceHitCoords[ui];
          if (!hc) {
            hc = [];
            sliceHitCoords[ui] = hc;
          }
          hc.push({ fx, fy, v });
        } else if (isYellow) {
          yellowH[ui]++;
          if (Math.abs(v) >= 5.8) farStripeH[ui]++;
          if (Math.abs(v) >= 8.2) endFarStripeH[ui]++;
          if (v <= -5.5) negCurveStripeH[ui]++;
          else if (v >= 5.5) posCurveStripeH[ui]++;
          else if (Math.abs(v) <= 4.0) nearCurveStripeH[ui]++;
          stripeLumSum[ui] += lum;
          sliceSeqFlat[slPos] = 1;
          let hc = sliceHitCoords[ui];
          if (!hc) {
            hc = [];
            sliceHitCoords[ui] = hc;
          }
          hc.push({ fx, fy, v });
        } else {
          sliceSeqFlat[slPos] = 0;
        }
      }
    }

    const cov = new Float64Array(nu);
    const pav = new Float64Array(nu);
    const farPav = new Float64Array(nu);
    const negFarPav = new Float64Array(nu);
    const posFarPav = new Float64Array(nu);
    const endFarPav = new Float64Array(nu);
    for (let i = 0; i < nu; i++) {
      if (totS[i] >= 14) {
        cov[i] = (whiteH[i] + yellowH[i]) / totS[i];
        pav[i] = smoothH[i] / totS[i];
      }
      if (farTotS[i] >= 10) {
        farPav[i] = farSmoothH[i] / farTotS[i];
      }
      if (negFarTotS[i] >= 5) {
        negFarPav[i] = negFarSmoothH[i] / negFarTotS[i];
      }
      if (posFarTotS[i] >= 5) {
        posFarPav[i] = posFarSmoothH[i] / posFarTotS[i];
      }
      if (endFarTotS[i] >= 6) {
        endFarPav[i] = endFarSmoothH[i] / endFarTotS[i];
      }
    }

    let suggestedCurveQuadU = 0;
    if (k2 === 0) {
      const sigNear = new Float64Array(nu);
      const sigNeg = new Float64Array(nu);
      const sigPos = new Float64Array(nu);
      for (let i = 0; i < nu; i++) {
        if (nearCurveTotS[i] >= 3) {
          sigNear[i] = nearCurveSmoothH[i] / nearCurveTotS[i] + (nearCurveStripeH[i] / nearCurveTotS[i]) * 2.5;
        }
        if (negCurveTotS[i] >= 3) {
          sigNeg[i] = negCurveSmoothH[i] / negCurveTotS[i] + (negCurveStripeH[i] / negCurveTotS[i]) * 2.5;
        }
        if (posCurveTotS[i] >= 3) {
          sigPos[i] = posCurveSmoothH[i] / posCurveTotS[i] + (posCurveStripeH[i] / posCurveTotS[i]) * 2.5;
        }
      }
      const bestSideShift = (sideSig: Float64Array, sideTot: Float64Array): number => {
        let bestSh = 0;
        let bestOv = -1;
        for (let sh = -18; sh <= 18; sh++) {
          let ov = 0;
          for (let ui = 8; ui < nu - 8; ui++) {
            const sui = ui + sh;
            if (sui < 0 || sui >= nu || sideTot[sui] < 3) continue;
            ov += sigNear[ui] * sideSig[sui];
          }
          const adjOv = ov - Math.abs(sh) * 0.04;
          if (adjOv > bestOv) {
            bestOv = adjOv;
            bestSh = sh;
          }
        }
        return bestSh;
      };
      const shNeg = bestSideShift(sigNeg, negCurveTotS);
      const shPos = bestSideShift(sigPos, posCurveTotS);
      if (
        shNeg !== 0 &&
        shPos !== 0 &&
        Math.sign(shNeg) === Math.sign(shPos) &&
        Math.min(Math.abs(shNeg), Math.abs(shPos)) >= 2 &&
        Math.abs(shNeg - shPos) <= Math.max(5, Math.max(Math.abs(shNeg), Math.abs(shPos)))
      ) {
        const meanShiftM = (shNeg + shPos) * 0.5 * U_STEP;
        suggestedCurveQuadU =
          Math.sign(meanShiftM) * Math.min(0.052, Math.abs(meanShiftM) / (8.4 * 8.4 + meanShiftM * meanShiftM));
      }
    }

    const rawPeaks: LinePeak[] = [];
    for (let i = 2; i < nu - 2; i++) {
      const adjPav = ((i >= 4 ? pav[i - 4] : 0) + (i + 4 < nu ? pav[i + 4] : 0)) * 0.5;
      const minCov = pav[i] >= 0.65 ? 0.055 : pav[i] >= 0.60 || adjPav >= 0.65 ? 0.085 : 0.12;
      if (cov[i] < minCov) continue;
      if (cov[i] >= cov[i - 1] && cov[i] >= cov[i + 1] && cov[i] >= cov[i - 2] && cov[i] >= cov[i + 2]) {
        let widthBins = 1;
        const halfPeak = Math.max(0.1, cov[i] * 0.5);
        for (let l = i - 1; l >= Math.max(0, i - 5); l--) {
          if (cov[l] >= halfPeak) widthBins++;
          else break;
        }
        for (let rIdx = i + 1; rIdx <= Math.min(nu - 1, i + 5); rIdx++) {
          if (cov[rIdx] >= halfPeak) widthBins++;
          else break;
        }
        const widthM = widthBins * U_STEP;
        if (widthM > 1.8) continue;

        const baseOff = i * nvStride;
        const sLen = sliceLen[i];
        let runs = 0;
        let cur = 0;
        let maxRunSlices = 0;
        let gaps = 0;
        let pavedGaps = 0;
        for (let k = 0; k < sLen; k++) {
          if (sliceSeqFlat[baseOff + k]) {
            if (cur === 0) runs++;
            cur++;
            if (cur > maxRunSlices) maxRunSlices = cur;
          } else {
            cur = 0;
            gaps++;
            if (slicePavedFlat[baseOff + k]) pavedGaps++;
          }
        }

        if (
          endFarTotS[i] >= 6 &&
          endFarStripeH[i] === 0 &&
          endFarPav[i] >= 0.78 &&
          pav[i] <= Math.min(0.64, endFarPav[i] - 0.16)
        ) {
          continue;
        }
        const wCnt = whiteH[i];
        const yCnt = yellowH[i];
        const pk: LinePeak = {
          i,
          u: uBins[i],
          cov: cov[i],
          whiteHits: wCnt,
          yellowHits: yCnt,
          stripeHits: wCnt + yCnt,
          runs,
          maxRunM: maxRunSlices * V_STEP,
          gaps,
          pavedGaps,
          pav: pav[i],
          widthM,
          stripeLum: wCnt + yCnt > 0 ? stripeLumSum[i] / (wCnt + yCnt) : 0,
          color: wCnt >= yCnt ? 'blanca' : 'amarilla',
        };

        const adjPavOfIdx = (idx: number): number =>
          ((idx >= 4 ? pav[idx - 4] : 0) + (idx + 4 < nu ? pav[idx + 4] : 0)) * 0.5;
        if (!rawPeaks.length || pk.u - rawPeaks[rawPeaks.length - 1].u >= 1.5) {
          rawPeaks.push(pk);
        } else {
          const prevPk = rawPeaks[rawPeaks.length - 1];
          const prevOffRoad = prevPk.pav < 0.15 && adjPavOfIdx(prevPk.i) < 0.45;
          const curOnRoadEdge =
            pk.pav >= 0.25 ||
            adjPavOfIdx(pk.i) >= 0.44 ||
            (pk.i + 4 < nu && pav[pk.i + 4] >= 0.72) ||
            (pk.i >= 4 && pav[pk.i - 4] >= 0.72) ||
            (pk.u - prevPk.u >= 1.2 &&
              ((pk.i + 5 < nu && pav[pk.i + 5] >= 0.48) ||
                (pk.i + 6 < nu && pav[pk.i + 6] >= 0.48)));
          if (pk.u - prevPk.u >= 1.0 && prevOffRoad && curOnRoadEdge) {
            rawPeaks.push(pk);
          } else if (
            pk.cov > prevPk.cov + 0.08 ||
            (Math.abs(pk.cov - prevPk.cov) <= 0.08 && pk.stripeLum > prevPk.stripeLum)
          ) {
            rawPeaks[rawPeaks.length - 1] = pk;
          }
        }
      }
    }

    const spanPavIdx = (i0: number, i1: number): number => {
      let s = 0;
      let n = 0;
      for (let k = Math.max(0, i0 + 1); k <= Math.min(nu - 1, i1 - 1); k++) {
        if (totS[k] >= 10) {
          s += pav[k];
          n++;
        }
      }
      return n > 0 ? s / n : 0;
    };

    const spanColorIdx = (i0: number, i1: number): { meanLum: number; meanRb: number } => {
      let ls = 0;
      let rs = 0;
      let tc = 0;
      for (let k = Math.max(0, i0 + 1); k <= Math.min(nu - 1, i1 - 1); k++) {
        if (totS[k] >= 10) {
          ls += lumSum[k];
          rs += rbSum[k];
          tc += totS[k];
        }
      }
      return tc > 0 ? { meanLum: ls / tc, meanRb: rs / tc } : { meanLum: 0, meanRb: 99 };
    };

    const spanWindowPavAndColor = (
      i0: number,
      i1: number,
      wPav: Float64Array,
      wTotS: Float64Array,
      wLumSum: Float64Array,
      wRbSum: Float64Array,
      minTot: number,
      trimmed: boolean
    ): { pav: number; meanLum: number; meanRb: number; medLum: number; darkFrac: number; bins: number } => {
      const trim = trimmed && i1 - i0 >= 8 ? 2 : 1;
      const from = Math.max(0, i0 + trim);
      const to = Math.min(nu - 1, i1 - trim);
      let s = 0;
      let n = 0;
      let ls = 0;
      let rs = 0;
      let tc = 0;
      let darkCnt = 0;
      const binLums: number[] = [];
      for (let k = from; k <= to; k++) {
        if (wTotS[k] >= minTot) {
          s += wPav[k];
          n++;
          const bLum = wLumSum[k] / wTotS[k];
          const bRb = wRbSum[k] / wTotS[k];
          binLums.push(bLum);
          ls += wLumSum[k];
          rs += wRbSum[k];
          tc += wTotS[k];
          if (bLum <= 48 && bRb <= 12 && foliageH[k] / totS[k] < 0.35) darkCnt++;
        }
      }
      if (n === 0 || tc === 0) {
        return { pav: 0, meanLum: 0, meanRb: 99, medLum: 0, darkFrac: 0, bins: 0 };
      }
      binLums.sort((a, b) => a - b);
      return {
        pav: s / n,
        meanLum: ls / tc,
        meanRb: rs / tc,
        medLum: binLums[Math.floor(binLums.length * 0.5)],
        darkFrac: darkCnt / binLums.length,
        bins: n,
      };
    };

    const spanFarPavIdx = (i0: number, i1: number): number =>
      spanWindowPavAndColor(i0, i1, farPav, farTotS, farLumSum, farRbSum, 10, false).pav;

    const spanFarColorIdx = (i0: number, i1: number): { meanLum: number; meanRb: number } => {
      const r = spanWindowPavAndColor(i0, i1, farPav, farTotS, farLumSum, farRbSum, 10, false);
      return { meanLum: r.meanLum, meanRb: r.meanRb };
    };

    const spanFarInteriorStats = (
      i0: number,
      i1: number
    ): { medLum: number; meanLum: number; meanRb: number; darkFrac: number } => {
      const r = spanWindowPavAndColor(i0, i1, farPav, farTotS, farLumSum, farRbSum, 10, true);
      return { medLum: r.medLum, meanLum: r.meanLum, meanRb: r.meanRb, darkFrac: r.darkFrac };
    };

    const spanPavRange = (uFrom: number, uTo: number): number => {
      let s = 0;
      let n = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && totS[i] >= 10) {
          s += pav[i];
          n++;
        }
      }
      return n > 0 ? s / n : 0;
    };

    const spanColorRange = (uFrom: number, uTo: number): { meanLum: number; meanRb: number; bins: number } => {
      let ls = 0;
      let rs = 0;
      let tc = 0;
      let bins = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && totS[i] >= 10) {
          ls += lumSum[i];
          rs += rbSum[i];
          tc += totS[i];
          bins++;
        }
      }
      return tc > 0 ? { meanLum: ls / tc, meanRb: rs / tc, bins } : { meanLum: 0, meanRb: 99, bins: 0 };
    };

    const spanInteriorStats = (
      i0: number,
      i1: number
    ): { medLum: number; meanLum: number; meanRb: number; darkFrac: number } => {
      const trim = i1 - i0 >= 6 ? 2 : 1;
      const from = Math.max(0, i0 + trim);
      const to = Math.min(nu - 1, i1 - trim);
      const binLums: number[] = [];
      let ls = 0;
      let rs = 0;
      let tc = 0;
      let darkCnt = 0;
      for (let k = from; k <= to; k++) {
        if (totS[k] >= 10) {
          const bLum = lumSum[k] / totS[k];
          const bRb = rbSum[k] / totS[k];
          binLums.push(bLum);
          ls += lumSum[k];
          rs += rbSum[k];
          tc += totS[k];
          if (bLum <= 48 && bRb <= 12 && foliageH[k] / totS[k] < 0.35) darkCnt++;
        }
      }
      if (binLums.length === 0) return { medLum: 0, meanLum: 0, meanRb: 99, darkFrac: 0 };
      binLums.sort((a, b) => a - b);
      return {
        medLum: binLums[Math.floor(binLums.length * 0.5)],
        meanLum: ls / tc,
        meanRb: rs / tc,
        darkFrac: darkCnt / binLums.length,
      };
    };

    const spanDarkAsphaltRange = (
      uFrom: number,
      uTo: number
    ): { bins: number; foliageFrac: number; darkFrac: number; darkMean: number; meanLum: number; meanRb: number } => {
      let bins = 0;
      let folBins = 0;
      let darkBins = 0;
      let darkLumSum = 0;
      let ls = 0;
      let rs = 0;
      let tc = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && totS[i] >= 10) {
          bins++;
          const bLum = lumSum[i] / totS[i];
          const bRb = rbSum[i] / totS[i];
          const bFol = foliageH[i] / totS[i];
          if (bFol >= 0.35) folBins++;
          if (bFol < 0.35 && bLum <= 48 && bRb <= 12) {
            darkBins++;
            darkLumSum += bLum;
          }
          ls += lumSum[i];
          rs += rbSum[i];
          tc += totS[i];
        }
      }
      if (bins === 0 || tc === 0) {
        return { bins: 0, foliageFrac: 0, darkFrac: 0, darkMean: 999, meanLum: 0, meanRb: 99 };
      }
      return {
        bins,
        foliageFrac: folBins / bins,
        darkFrac: darkBins / bins,
        darkMean: darkBins > 0 ? darkLumSum / darkBins : 999,
        meanLum: ls / tc,
        meanRb: rs / tc,
      };
    };

    const slabRoadRatio = (uFrom: number, uTo: number): number => {
      let ok = 0;
      let n = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && totS[i] >= 10) {
          ok += Math.min(1, pav[i] + cov[i]);
          n++;
        }
      }
      return n > 0 ? ok / n : 0;
    };

    const isPlausibleAsphaltSpan = (col: { meanLum: number; meanRb: number }): boolean => {
      const maxLum = isConcreteRoad
        ? CONCRETE_MAX_LUM
        : col.meanRb <= -13
        ? 186
        : ASPHALT_MAX_LUM;
      if (col.meanLum > maxLum) return false;
      const sepiaSpan = isDarkSepiaAsphaltColor(col.meanLum, col.meanRb);
      if (!isConcreteRoad && col.meanLum >= 106 && col.meanRb > 12.0) return false;
      if (!isConcreteRoad && col.meanLum >= 95 && col.meanRb > 12.0 && !sepiaSpan) return false;
      return col.meanRb <= 12.0 || sepiaSpan;
    };

    const spanSepiaAsphaltOk = (i0: number, i1: number): boolean => {
      if (isConcreteRoad) return false;
      let nonStripeBins = 0;
      let sepiaOkBins = 0;
      let lSum = 0;
      let rSum = 0;
      let tSum = 0;
      for (let k = Math.max(0, i0 + 1); k <= Math.min(nu - 1, i1 - 1); k++) {
        if (totS[k] >= 10 && cov[k] < 0.25) {
          nonStripeBins++;
          const mLum = lumSum[k] / totS[k];
          const mRb = rbSum[k] / totS[k];
          lSum += lumSum[k];
          rSum += rbSum[k];
          tSum += totS[k];
          if (pav[k] >= 0.50 && isDarkSepiaAsphaltColor(mLum, mRb)) {
            sepiaOkBins++;
          }
        }
      }
      if (nonStripeBins < 3 || tSum <= 0) return false;
      const meanNonStripeLum = lSum / tSum;
      const meanNonStripeRb = rSum / tSum;
      return (
        sepiaOkBins / nonStripeBins >= 0.60 &&
        meanNonStripeLum <= 88 &&
        meanNonStripeRb <= 54 &&
        spanPavIdx(i0, i1) >= 0.55
      );
    };

    const spanWarmSunlitFrac = (i0: number, i1: number): number => {
      let ws = 0;
      let tc = 0;
      for (let k = Math.max(0, i0 + 1); k <= Math.min(nu - 1, i1 - 1); k++) {
        if (totS[k] >= 10) {
          ws += warmSunlitH[k];
          tc += totS[k];
        }
      }
      return tc > 0 ? ws / tc : 0;
    };

    const spanPe1sDesertFrac = (i0: number, i1: number): number => {
      if (!allowPe1sDesert) return 0;
      let ps = 0;
      let tc = 0;
      for (let k = Math.max(0, i0 + 1); k <= Math.min(nu - 1, i1 - 1); k++) {
        if (totS[k] >= 10) {
          ps += pe1sDesertH[k];
          tc += totS[k];
        }
      }
      return tc > 0 ? ps / tc : 0;
    };

    const spanPe1sDesertAsphaltOk = (col: { meanLum: number; meanRb: number }, i0: number, i1: number): boolean => {
      if (!allowPe1sDesert || col.meanLum < 90 || col.meanLum > 134 || col.meanRb < 22 || col.meanRb > 40) {
        return false;
      }
      const pFrac = spanPe1sDesertFrac(i0, i1);
      return pFrac >= 0.15 && pFrac + spanWarmSunlitFrac(i0, i1) >= 0.55;
    };

    const isPlausibleTripletSpan = (col: { meanLum: number; meanRb: number }, i0: number, i1: number): boolean => {
      if (isPlausibleAsphaltSpan(col) || spanSepiaAsphaltOk(i0, i1) || spanPe1sDesertAsphaltOk(col, i0, i1)) return true;
      const maxRb = col.meanLum <= 122 ? 29.5 : 25.5;
      return (
        col.meanLum >= 82 &&
        col.meanLum <= 145 &&
        col.meanRb >= -2 &&
        col.meanRb <= maxRb &&
        spanWarmSunlitFrac(i0, i1) >= 0.35
      );
    };

    const isWarmSunlitBandFrac = (uFrom: number, uTo: number): boolean => {
      let ws = 0;
      let tot = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && totS[i] >= 10) {
          ws += warmSunlitH[i];
          tot += totS[i];
        }
      }
      return tot > 0 && ws / tot >= 0.40;
    };

    const isPe1sDesertBandFrac = (uFrom: number, uTo: number): boolean => {
      if (!allowPe1sDesert) return false;
      let ps = 0;
      let ws = 0;
      let tot = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && totS[i] >= 10) {
          ps += pe1sDesertH[i];
          ws += warmSunlitH[i];
          tot += totS[i];
        }
      }
      return tot > 0 && ps / tot >= 0.15 && (ps + ws) / tot >= 0.55;
    };

    const bandHasLitRoadHalf = (uFrom: number, uTo: number): boolean => {
      let n = 0;
      let lit = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= uFrom + 0.5 - 1e-6 && uBins[i] <= uTo - 0.5 + 1e-6 && totS[i] >= 10) {
          const fCov = farTotS[i] >= 10 ? farStripeH[i] / farTotS[i] : cov[i];
          if (fCov >= 0.25) continue;
          n++;
          const bLum =
            endFarTotS[i] >= 6 && farTotS[i] >= 10 && farPav[i] < 0.65 && endFarPav[i] >= 0.70
              ? endFarLumSum[i] / endFarTotS[i]
              : farTotS[i] >= 10
              ? farLumSum[i] / farTotS[i]
              : lumSum[i] / totS[i];
          if (bLum >= 65 && bLum <= 185) lit++;
        }
      }
      return n > 0 && lit / n >= 0.28;
    };

    const isAdjacentLitLaneSide = (u0: number, u1: number): boolean => {
      const col = spanColorRange(u0, u1);
      const p = spanPavRange(u0, u1);
      return (
        col.bins >= 3 &&
        p >= 0.52 &&
        col.meanLum >= 65 &&
        col.meanLum <= 140 &&
        (col.meanRb <= 18 || isDarkSepiaAsphaltColor(col.meanLum, col.meanRb))
      );
    };

    const bandHasAdjacentLitRoad = (leftU: number, rightU: number): boolean => {
      const checkSide = (u0: number, u1: number): boolean => {
        const col = spanColorRange(u0, u1);
        const p = spanPavRange(u0, u1);
        return col.bins >= 3 && p >= 0.55 && col.meanLum >= 65 && col.meanLum <= 135 && col.meanRb <= 14;
      };
      return checkSide(leftU - 4.2, leftU - 0.6) || checkSide(rightU + 0.6, rightU + 4.2);
    };

    // Guard against bright cool-grey washes/dry riverbeds & extreme dark canyon shadows lacking visual road contrast
    const hasDistinctRoadSurface = (
      leftU: number,
      rightU: number,
      meanSpanLum: number,
      meanSpanRb: number,
      isSymmetric3Lines: boolean = false
    ): boolean => {
      if (isConcreteRoad) return true;
      if (meanSpanLum < 38) {
        const extL = spanColorRange(leftU - 4.2, leftU - 1.3);
        const extR = spanColorRange(rightU + 1.3, rightU + 4.2);
        const minExtLum = Math.min(
          extL.bins >= 3 ? extL.meanLum : 999,
          extR.bins >= 3 ? extR.meanLum : 999
        );
        if (
          (meanSpanLum < 25 && (minExtLum >= 900 || minExtLum < 50 || minExtLum - meanSpanLum < 28)) ||
          (minExtLum < 50 && Math.abs(meanSpanLum - minExtLum) < 16)
        ) {
          return false;
        }
        return true;
      }
      if (meanSpanRb > 23) {
        const extL = spanColorRange(leftU - 4.5, leftU - 1.3);
        const extR = spanColorRange(rightU + 1.3, rightU + 4.5);
        const maxExtLum = Math.max(
          extL.bins >= 3 ? extL.meanLum : 0,
          extR.bins >= 3 ? extR.meanLum : 0
        );
        return maxExtLum >= meanSpanLum + 20;
      }
      if (meanSpanLum >= 68 && meanSpanRb > -12) {
        const flankL = spanDarkAsphaltRange(leftU - 3.8, leftU - 0.6);
        const flankR = spanDarkAsphaltRange(rightU + 0.6, rightU + 3.8);
        const wideFlankL = spanDarkAsphaltRange(leftU - 4.8, leftU - 0.6);
        const wideFlankR = spanDarkAsphaltRange(rightU + 0.6, rightU + 4.8);
        const hasLineInRange = (u0: number, u1: number): boolean =>
          rawPeaks.some((pk) => pk.u >= u0 && pk.u <= u1 && pk.cov >= 0.14);
        const candidateIsCleanPaved =
          spanPavRange(leftU, rightU) >= 0.62 && meanSpanLum <= 112 && meanSpanRb <= 12;
        const outerLCol = spanColorRange(leftU - 7.2, leftU - 3.8);
        const outerRCol = spanColorRange(rightU + 3.8, rightU + 7.2);
        const outerLPav = spanPavRange(leftU - 7.2, leftU - 3.8);
        const outerRPav = spanPavRange(rightU + 3.8, rightU + 7.2);
        const leftFlankIsNarrowCliffShadow =
          candidateIsCleanPaved &&
          !hasLineInRange(leftU - 7.2, leftU - 0.8) &&
          (outerLCol.bins < 3 || outerLPav < 0.55 || outerLCol.meanRb >= 13 || outerLCol.meanLum >= 92);
        const rightFlankIsNarrowCliffShadow =
          candidateIsCleanPaved &&
          !hasLineInRange(rightU + 0.8, rightU + 7.2) &&
          (outerRCol.bins < 3 || outerRPav < 0.55 || outerRCol.meanRb >= 13 || outerRCol.meanLum >= 92);
        const leftIsDarkRoad =
          !leftFlankIsNarrowCliffShadow &&
          flankL.bins >= 3 &&
          flankL.foliageFrac < 0.35 &&
          flankL.darkFrac >= 0.42 &&
          flankL.darkMean <= 42 &&
          (!isSymmetric3Lines || meanSpanLum >= 92 || meanSpanRb >= 12 || hasLineInRange(leftU - 4.8, leftU - 0.8));
        const rightIsDarkRoad =
          !rightFlankIsNarrowCliffShadow &&
          flankR.bins >= 3 &&
          flankR.foliageFrac < 0.35 &&
          flankR.darkFrac >= 0.42 &&
          flankR.darkMean <= 42 &&
          (!isSymmetric3Lines || meanSpanLum >= 92 || meanSpanRb >= 12 || hasLineInRange(rightU + 0.8, rightU + 4.8));
        const leftIsNearbyHighway =
          !leftFlankIsNarrowCliffShadow &&
          wideFlankL.bins >= 4 &&
          wideFlankL.foliageFrac < 0.35 &&
          wideFlankL.darkFrac >= 0.22 &&
          wideFlankL.darkMean <= 38 &&
          (!isSymmetric3Lines || meanSpanLum >= 92 || meanSpanRb >= 12 || hasLineInRange(leftU - 5.2, leftU - 0.8));
        const rightIsNearbyHighway =
          !rightFlankIsNarrowCliffShadow &&
          wideFlankR.bins >= 4 &&
          wideFlankR.foliageFrac < 0.35 &&
          wideFlankR.darkFrac >= 0.22 &&
          wideFlankR.darkMean <= 38 &&
          (!isSymmetric3Lines || meanSpanLum >= 92 || meanSpanRb >= 12 || hasLineInRange(rightU + 0.8, rightU + 5.2));
        if (
          leftIsDarkRoad &&
          !rightIsDarkRoad &&
          meanSpanLum >= flankL.darkMean + 42 &&
          (flankR.bins < 3 || (flankR.foliageFrac < 0.35 && flankR.darkFrac < 0.22 && flankR.meanLum >= 65))
        ) {
          return false;
        }
        if (
          rightIsDarkRoad &&
          !leftIsDarkRoad &&
          meanSpanLum >= flankR.darkMean + 42 &&
          (flankL.bins < 3 || (flankL.foliageFrac < 0.35 && flankL.darkFrac < 0.22 && flankL.meanLum >= 65))
        ) {
          return false;
        }
        if (
          leftIsNearbyHighway &&
          !rightIsNearbyHighway &&
          meanSpanLum >= wideFlankL.darkMean + 52 &&
          (wideFlankR.bins < 3 || (wideFlankR.foliageFrac < 0.35 && wideFlankR.darkFrac < 0.15 && wideFlankR.meanLum >= 95))
        ) {
          return false;
        }
        if (
          rightIsNearbyHighway &&
          !leftIsNearbyHighway &&
          meanSpanLum >= wideFlankR.darkMean + 52 &&
          (wideFlankL.bins < 3 || (wideFlankL.foliageFrac < 0.35 && wideFlankL.darkFrac < 0.15 && wideFlankL.meanLum >= 95))
        ) {
          return false;
        }
      }
      if (meanSpanLum < 96) return true;
      const extL = spanColorRange(leftU - 4.2, leftU - 1.3);
      const extR = spanColorRange(rightU + 1.3, rightU + 4.2);
      const pavExtL = spanPavRange(leftU - 4.2, leftU - 1.3);
      const pavExtR = spanPavRange(rightU + 1.3, rightU + 4.2);
      const hasExtL = extL.bins >= 3 && pavExtL >= 0.45;
      const hasExtR = extR.bins >= 3 && pavExtR >= 0.45;
      if (!hasExtL && !hasExtR) return true;
      const extLum =
        hasExtL && hasExtR ? (extL.meanLum + extR.meanLum) * 0.5 : hasExtL ? extL.meanLum : extR.meanLum;
      const extRb =
        hasExtL && hasExtR ? (extL.meanRb + extR.meanRb) * 0.5 : hasExtL ? extL.meanRb : extR.meanRb;
      // Reject bright cool-grey gravel shoulder sitting beside a darker cool-blue paved highway
      if (!isConcreteRoad && meanSpanLum >= 120 && meanSpanRb <= -10 && meanSpanRb > -26) {
        const chkAdjRoad = (u0: number, u1: number): boolean => {
          const adj = spanColorRange(u0, u1);
          const hasLine = rawPeaks.some((pk) => pk.u >= u0 - 0.5 && pk.u <= u1 + 0.5 && pk.cov >= 0.22);
          return (
            hasLine &&
            adj.bins >= 3 &&
            adj.meanLum >= 65 &&
            adj.meanLum <= meanSpanLum - 18 &&
            adj.meanRb <= -20 &&
            adj.meanRb <= meanSpanRb - 7
          );
        };
        if (chkAdjRoad(leftU - 5.2, leftU - 0.6) || chkAdjRoad(rightU + 0.6, rightU + 5.2)) {
          return false;
        }
      }
      if (Math.abs(meanSpanLum - extLum) <= 13 && Math.abs(meanSpanRb - extRb) <= 6.5 && extLum >= 102) {
        return false;
      }
      return true;
    };

    const isDashedPeak = (pk: LinePeak): boolean =>
      pk.cov >= (pk.pav >= 0.55 ? 0.12 : 0.17) &&
      pk.cov <= 0.78 &&
      pk.stripeHits >= (pk.pav >= 0.55 ? 4 : 6) &&
      ((pk.runs >= 2 && pk.maxRunM >= 0.9 && pk.pavedGaps >= 4) ||
        (pk.runs === 1 && pk.maxRunM >= 1.35 && pk.maxRunM <= 6.5 && pk.pavedGaps >= 6));

    const sampleLineMarkerPts = (peaksToMark: LinePeak[]): [number, number][] => {
      const pts: [number, number][] = [];
      const ptPxX: number[] = [];
      const ptPxY: number[] = [];
      const minSpacingPx = 1.3 / sc;
      const minSpacingPxSq = minSpacingPx * minSpacingPx;
      for (const pk of peaksToMark) {
        const coords = sliceHitCoords[pk.i];
        if (!coords) continue;
        const step = Math.max(1, Math.floor(coords.length / 10));
        for (let ci = 0; ci < coords.length; ci += step) {
          if (pts.length >= 32) break;
          const cand = coords[ci];
          let dup = false;
          for (let j = 0; j < pts.length; j++) {
            const dx = ptPxX[j] - cand.fx;
            const dy = ptPxY[j] - cand.fy;
            if (dx * dx + dy * dy < minSpacingPxSq) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            const ll = pxToLatLon(cand.fx, cand.fy, z);
            const pr = proj(ll[0], ll[1], z);
            pts.push(ll);
            ptPxX.push(pr[0]);
            ptPxY.push(pr[1]);
          }
        }
      }
      return pts;
    };

    const scrubMemo = new Map<string, boolean>();
    const checkScrub = (uMin: number, uMax: number): boolean => {
      const key = `${uMin.toFixed(2)},${uMax.toFixed(2)}`;
      let res = scrubMemo.get(key);
      if (res === undefined) {
        res = isMottledScrubTerrain(store, z, rx, ry, sc, ux, uy, uMin, uMax, k2, radarPatch);
        scrubMemo.set(key, res);
      }
      return res;
    };

    const uniqueColors = (pks: LinePeak[]): Array<'blanca' | 'amarilla'> => {
      const set = new Set<'blanca' | 'amarilla'>();
      pks.forEach((p) => set.add(p.color));
      return Array.from(set);
    };

    const spanHasHeterogeneousBermSplit = (iA: number, iB: number, oppMedLum: number): boolean => {
      if (isConcreteRoad || iB - iA < 6) return false;
      const midI = Math.floor((iA + iB) * 0.5);
      const cA = spanInteriorStats(iA, midI);
      const cB = spanInteriorStats(midI, iB);
      if (
        (Math.abs(cA.medLum - cB.medLum) >= 34 &&
          Math.max(cA.medLum, cB.medLum) >= Math.max(68, oppMedLum + 30) &&
          Math.min(cA.medLum, cB.medLum) <= 48 &&
          Math.min(cA.darkFrac, cB.darkFrac) <= 0.15) ||
        (Math.abs(cA.medLum - cB.medLum) >= 38 &&
          Math.min(cA.medLum, cB.medLum) <= 34 &&
          Math.max(cA.medLum, cB.medLum) >= 65 &&
          Math.max(cA.darkFrac, cB.darkFrac) >= 0.45 &&
          Math.min(cA.darkFrac, cB.darkFrac) <= 0.15) ||
        (Math.abs(cA.medLum - cB.medLum) >= 42 &&
          Math.max(cA.medLum, cB.medLum) >= Math.max(104, oppMedLum + 32) &&
          Math.min(cA.medLum, cB.medLum) <= 72)
      ) {
        return true;
      }
      const uA = uBins[iA];
      const uB = uBins[iB];
      for (const op of rawPeaks) {
        if (
          op.u >= uA + 1.5 &&
          op.u <= uB - 1.5 &&
          op.cov >= 0.25 &&
          op.runs >= 1 &&
          op.stripeHits >= 4
        ) {
          const subA = spanInteriorStats(iA, op.i);
          const subB = spanInteriorStats(op.i, iB);
          if (
            (Math.abs(subA.medLum - subB.medLum) >= 32 &&
              Math.max(subA.medLum, subB.medLum) >= 68 &&
              Math.min(subA.medLum, subB.medLum) <= 48 &&
              Math.max(subA.darkFrac, subB.darkFrac) >= 0.45 &&
              Math.min(subA.darkFrac, subB.darkFrac) <= 0.15) ||
            (Math.abs(subA.medLum - subB.medLum) >= 38 &&
              Math.min(subA.medLum, subB.medLum) <= 34 &&
              Math.max(subA.medLum, subB.medLum) >= 65 &&
              Math.max(subA.darkFrac, subB.darkFrac) >= 0.45 &&
              Math.min(subA.darkFrac, subB.darkFrac) <= 0.15) ||
            (Math.abs(subA.medLum - subB.medLum) >= 42 &&
              Math.max(subA.medLum, subB.medLum) >= 104 &&
              Math.min(subA.medLum, subB.medLum) <= 72)
          ) {
            return true;
          }
        }
      }
      return false;
    };

    // Separar calzada vs. plataforma: verifica si una banda exterior más allá de calzada es asfalto idéntico o berma/cuneta
    const evaluateOuterAsphaltHomogeneity = (
      innerI: number,
      outerI: number,
      refCol: { meanLum: number; meanRb: number },
      refInt: { medLum: number; darkFrac: number },
      oppSpanM: number
    ): { isBerm: boolean; clippedBoundU: number } => {
      const outerU = uBins[outerI];
      if (isConcreteRoad) return { isBerm: false, clippedBoundU: outerU };
      const innerU = uBins[innerI];
      const isLeft = outerI < innerI;
      const spanM = Math.abs(outerU - innerU);
      const refCapM = Math.max(3.15, expectedHalfCarriagewayM);
      if (spanM <= refCapM + 0.55 && (oppSpanM <= 0 || spanM <= oppSpanM + 0.85)) {
        return { isBerm: false, clippedBoundU: outerU };
      }

      const splitDist = Math.min(
        refCapM - 0.15,
        Math.max(2.35, oppSpanM > 0 ? oppSpanM + 0.25 : refCapM - 0.15)
      );
      let extBins = 0;
      let extPavSum = 0;
      let extLs = 0;
      let extRs = 0;
      let extTc = 0;
      let badBins = 0;
      let strongShoulderBins = 0;
      const step = isLeft ? -1 : 1;
      for (let k = innerI + step * 2; isLeft ? k > outerI : k < outerI; k += step) {
        const dFromInner = Math.abs(uBins[k] - innerU);
        if (dFromInner < splitDist || dFromInner > spanM - 0.22) continue;
        if (totS[k] < 6) continue;
        const bLum = lumSum[k] / totS[k];
        const bRb = rbSum[k] / totS[k];
        extBins++;
        extPavSum += pav[k];
        extLs += lumSum[k];
        extRs += rbSum[k];
        extTc += totS[k];
        const isBrightOrWarm =
          bLum >= Math.max(82, refCol.meanLum + 18) ||
          bRb >= Math.max(10.5, refCol.meanRb + 4.5) ||
          Math.abs(bLum - refInt.medLum) >= 24;
        if (pav[k] < 0.56 || (isBrightOrWarm && cov[k] < 0.35)) {
          badBins++;
        }
        if (cov[k] < 0.28 && (bLum >= Math.max(86, refCol.meanLum + 22) || bRb >= Math.max(11.5, refCol.meanRb + 5.0))) {
          strongShoulderBins++;
        }
      }

      if (extBins === 0 || extTc === 0) {
        return { isBerm: false, clippedBoundU: outerU };
      }
      const extPav = extPavSum / extBins;
      const extLum = extLs / extTc;
      const extRb = extRs / extTc;
      const sameSmoothAsphalt =
        extPav >= 0.72 &&
        extRb <= refCol.meanRb + 3.2 &&
        extLum <= refCol.meanLum + 22 &&
        (oppSpanM <= 0 || Math.abs(spanM - oppSpanM) <= 1.05);
      const isBerm =
        !sameSmoothAsphalt &&
        (extPav < 0.60 ||
          badBins / extBins >= 0.42 ||
          strongShoulderBins >= 2 ||
          (refCol.meanLum <= 76 && extLum >= refCol.meanLum + 16) ||
          extLum >= refCol.meanLum + 24 ||
          (refCol.meanLum >= 125 && extLum <= refCol.meanLum - 48) ||
          (extRb >= refCol.meanRb + 4.8 && extRb >= 9.0) ||
          (refCol.meanRb <= -22 && extRb >= refCol.meanRb + 8.5) ||
          (extLum >= 92 && refInt.medLum <= 72));

      if (!isBerm) {
        return { isBerm: false, clippedBoundU: outerU };
      }

      // Recortar al borde real del asfalto (máximo calzada estándar)
      const capU = isLeft ? innerU - refCapM : innerU + refCapM;
      let clipIdx = innerI + step * 2;
      let badStreak = 0;
      for (let k = innerI + step * 2; isLeft ? k >= outerI : k <= outerI; k += step) {
        const dFromInner = Math.abs(uBins[k] - innerU);
        if (dFromInner > refCapM) break;
        const bLum = totS[k] >= 6 ? lumSum[k] / totS[k] : 0;
        const bRb = totS[k] >= 6 ? rbSum[k] / totS[k] : 0;
        const binBad =
          totS[k] >= 6 &&
          (pav[k] < 0.50 ||
            (dFromInner >= 2.0 &&
              cov[k] < 0.28 &&
              (bLum >= Math.max(84, refCol.meanLum + 20) || bRb >= Math.max(11.0, refCol.meanRb + 4.5))));
        if (binBad) {
          badStreak++;
          if (badStreak >= 2) break;
        } else {
          badStreak = 0;
          clipIdx = k;
        }
      }
      const clippedU = uBins[clipIdx];
      const minClipU = isLeft ? Math.min(innerU - 2.4, Math.max(capU, clippedU)) : Math.max(innerU + 2.4, Math.min(capU, clippedU));
      return { isBerm: true, clippedBoundU: minClipU };
    };

    // Guardia de 4 extremos longitudinales (v <= -6.2 y v >= +6.2) para detectar franjas inclinadas en diagonal
    const evaluateFourCorners = (
      leftU: number,
      rightU: number
    ): { diagIntrusion: boolean; severeDiagIntrusion: boolean; badCornersCount: number; cornerPenalty: number } => {
      const midSpan = spanColorRange(leftU + 1.1, rightU - 1.1);
      const midLum = midSpan.bins >= 2 ? midSpan.meanLum : 70;
      const midRb = midSpan.bins >= 2 ? midSpan.meanRb : 4;
      const checkCorner = (
        uFrom: number,
        uTo: number,
        farPavArr: Float64Array,
        farTotArr: Float64Array,
        farLumArr: Float64Array,
        farRbArr: Float64Array
      ): { bins: number; offRoad: boolean; severe: boolean } => {
        let bins = 0;
        let pavSum = 0;
        let lumSumC = 0;
        let rbSumC = 0;
        let tcC = 0;
        let badBins = 0;
        for (let k = 0; k < nu; k++) {
          if (uBins[k] < uFrom - 1e-6 || uBins[k] > uTo + 1e-6 || farTotArr[k] < 4) continue;
          bins++;
          const p = farPavArr[k];
          const bLum = farLumArr[k] / farTotArr[k];
          const bRb = farRbArr[k] / farTotArr[k];
          pavSum += p;
          lumSumC += farLumArr[k];
          rbSumC += farRbArr[k];
          tcC += farTotArr[k];
          if (
            p < 0.36 ||
            (!isConcreteRoad &&
              p < 0.58 &&
              bRb >= Math.max(13.5, midRb + 6.5) &&
              bLum >= Math.max(92, midLum + 22))
          ) {
            badBins++;
          }
        }
        if (bins < 2 || tcC === 0) return { bins, offRoad: false, severe: false };
        const meanPav = pavSum / bins;
        const meanLumC = lumSumC / tcC;
        const meanRbC = rbSumC / tcC;
        const earthCorner =
          !isConcreteRoad &&
          meanPav < 0.55 &&
          ((meanRbC >= Math.max(13.5, midRb + 6.5) && meanLumC >= Math.max(92, midLum + 22)) ||
            meanPav < 0.34);
        const offRoad = meanPav < 0.34 || (badBins / bins >= 0.55 && meanPav < 0.55) || earthCorner;
        const severe = meanPav < 0.24 && (!isConcreteRoad && (meanRbC >= Math.max(13.0, midRb + 5.5) || meanLumC >= Math.max(115, midLum + 42)));
        return { bins, offRoad, severe };
      };
      const inset = 0.45;
      const cornerSpan = Math.min(0.95, Math.max(0.55, (rightU - leftU) * 0.14));
      if (rightU - leftU < 2.6) {
        return { diagIntrusion: false, severeDiagIntrusion: false, badCornersCount: 0, cornerPenalty: 0 };
      }
      const negL = checkCorner(leftU + inset, leftU + inset + cornerSpan, negFarPav, negFarTotS, negFarLumSum, negFarRbSum);
      const negR = checkCorner(rightU - inset - cornerSpan, rightU - inset, negFarPav, negFarTotS, negFarLumSum, negFarRbSum);
      const posL = checkCorner(leftU + inset, leftU + inset + cornerSpan, posFarPav, posFarTotS, posFarLumSum, posFarRbSum);
      const posR = checkCorner(rightU - inset - cornerSpan, rightU - inset, posFarPav, posFarTotS, posFarLumSum, posFarRbSum);
      const badCornersCount =
        (negL.offRoad ? 1 : 0) + (negR.offRoad ? 1 : 0) + (posL.offRoad ? 1 : 0) + (posR.offRoad ? 1 : 0);
      const diagIntrusion = (negL.offRoad && posR.offRoad) || (posL.offRoad && negR.offRoad);
      const severeDiagIntrusion = (negL.severe && posR.severe) || (posL.severe && negR.severe);
      const cornerPenalty = diagIntrusion ? 2.1 : badCornersCount >= 2 ? 0.95 : badCornersCount === 1 ? 0.25 : 0;
      return { diagIntrusion, severeDiagIntrusion, badCornersCount, cornerPenalty };
    };

    // Estima inclinación angular residual (du/dv -> grados) usando las coordenadas reales de línea detectadas
    const estimatePeaksResidualTiltDeg = (peaks: LinePeak[]): number => {
      const tilts: number[] = [];
      for (const pk of peaks) {
        const negUs: number[] = [];
        const posUs: number[] = [];
        const negVs: number[] = [];
        const posVs: number[] = [];
        const loIdx = Math.max(0, pk.i - 5);
        const hiIdx = Math.min(nu - 1, pk.i + 5);
        for (let k = loIdx; k <= hiIdx; k++) {
          if (cov[k] < 0.05) continue;
          const hits = sliceHitCoords[k];
          if (!hits) continue;
          for (let h = 0; h < hits.length; h++) {
            const c = hits[h];
            const uRaw = (c.fx - rx) * sc * ux + (c.fy - ry) * sc * uy;
            const du = k2 !== 0 ? invertConcentricCurveUBase(k2, uRaw, c.v) : uRaw;
            if (Math.abs(du - pk.u) > 1.35) continue;
            if (c.v <= -2.0) {
              negUs.push(du);
              negVs.push(c.v);
            } else if (c.v >= 2.0) {
              posUs.push(du);
              posVs.push(c.v);
            }
          }
        }
        if (negUs.length >= 2 && posUs.length >= 2) {
          negUs.sort((a, b) => a - b);
          posUs.sort((a, b) => a - b);
          negVs.sort((a, b) => a - b);
          posVs.sort((a, b) => a - b);
          const medNegU = negUs[Math.floor(negUs.length * 0.5)];
          const medPosU = posUs[Math.floor(posUs.length * 0.5)];
          const medNegV = negVs[Math.floor(negVs.length * 0.5)];
          const medPosV = posVs[Math.floor(posVs.length * 0.5)];
          const dv = medPosV - medNegV;
          if (dv >= 5.5) {
            const tilt = -(Math.atan2(medPosU - medNegU, dv) * 180) / Math.PI;
            if (Math.abs(tilt) <= 14) tilts.push(tilt);
          }
        }
      }
      if (tilts.length === 0) return 0;
      tilts.sort((a, b) => a - b);
      return Number(tilts[Math.floor(tilts.length * 0.5)].toFixed(2));
    };

    const computeFarEndMetrics = (
      leftU: number,
      rightU: number,
      peaks: LinePeak[]
    ): { negFarPavFrac: number; posFarPavFrac: number; negFarStripeFrac: number; posFarStripeFrac: number } => {
      let negPSum = 0;
      let negPCnt = 0;
      let posPSum = 0;
      let posPCnt = 0;
      for (let i = 0; i < nu; i++) {
        if (uBins[i] >= leftU + 0.35 - 1e-6 && uBins[i] <= rightU - 0.35 + 1e-6) {
          if (negCurveTotS[i] >= 3) {
            negPSum += negCurveSmoothH[i] / negCurveTotS[i];
            negPCnt++;
          }
          if (posCurveTotS[i] >= 3) {
            posPSum += posCurveSmoothH[i] / posCurveTotS[i];
            posPCnt++;
          }
        }
      }
      let negHits = 0;
      let posHits = 0;
      for (const pk of peaks) {
        let hitNeg = false;
        let hitPos = false;
        for (let k = Math.max(0, pk.i - 1); k <= Math.min(nu - 1, pk.i + 1); k++) {
          if (negCurveStripeH[k] >= 1) hitNeg = true;
          if (posCurveStripeH[k] >= 1) hitPos = true;
        }
        if (hitNeg) negHits++;
        if (hitPos) posHits++;
      }
      const pCount = Math.max(1, peaks.length);
      return {
        negFarPavFrac: negPCnt > 0 ? negPSum / negPCnt : 0,
        posFarPavFrac: posPCnt > 0 ? posPSum / posPCnt : 0,
        negFarStripeFrac: negHits / pCount,
        posFarStripeFrac: posHits / pCount,
      };
    };

    // Pattern 1: 3 consecutive longitudinal lines [p1, p2, p3] (including discontinuous middle line)
    let bestTriplet: { p1: LinePeak; p2: LinePeak; p3: LinePeak; score: number } | null = null;
    for (let a = 0; a < rawPeaks.length; a++) {
      for (let b = a + 1; b < rawPeaks.length; b++) {
        for (let c = b + 1; c < rawPeaks.length; c++) {
          const p1 = rawPeaks[a];
          const p2 = rawPeaks[b];
          const p3 = rawPeaks[c];
          const d12 = p2.u - p1.u;
          const d23 = p3.u - p2.u;
          const totalW = p3.u - p1.u;

          if (d12 < 1.8 || d12 > 7.5 || d23 < 1.8 || d23 > 7.5) continue;
          if (totalW < 4.2 || totalW > 14.8) continue;
          if (Math.max(d12, d23) > Math.min(d12, d23) * 1.55 + 0.45) continue;

          const rawPL1 = spanPavIdx(p1.i, p2.i);
          const rawPL2 = spanPavIdx(p2.i, p3.i);
          const rawCol1 = spanColorIdx(p1.i, p2.i);
          const rawCol2 = spanColorIdx(p2.i, p3.i);

          const isCleanFarLaneForVehicle = (
            iA: number,
            iB: number,
            rawPav: number,
            otherPav: number,
            otherCol: { meanLum: number; meanRb: number }
          ): {
            ok: boolean;
            fPav: number;
            fCol: { meanLum: number; meanRb: number };
            intStats: { medLum: number; meanLum: number; meanRb: number; darkFrac: number };
            pavBinsArr: ArrayLike<number>;
            totBinsArr: ArrayLike<number>;
          } => {
            const emptyRes: {
              ok: boolean;
              fPav: number;
              fCol: { meanLum: number; meanRb: number };
              intStats: { medLum: number; meanLum: number; meanRb: number; darkFrac: number };
              pavBinsArr: ArrayLike<number>;
              totBinsArr: ArrayLike<number>;
            } = {
              ok: false,
              fPav: 0,
              fCol: { meanLum: 0, meanRb: 99 },
              intStats: { medLum: 0, meanLum: 0, meanRb: 99, darkFrac: 0 },
              pavBinsArr: farPav,
              totBinsArr: farTotS,
            };
            if (
              rawPav >= 0.70 ||
              otherPav < 0.62 ||
              !isPlausibleAsphaltSpan(otherCol) ||
              Math.min(p1.cov, p3.cov) < 0.35 ||
              p2.cov < 0.08 ||
              p2.runs < 1 ||
              p2.stripeHits < 3 ||
              Math.max(d12, d23) > Math.min(d12, d23) * 1.45 + 0.4
            ) {
              return emptyRes;
            }
            const candidates: Array<{
              wPav: Float64Array;
              wTot: Float64Array;
              wLum: Float64Array;
              wRb: Float64Array;
              minTot: number;
              trimmed: boolean;
            }> = [
              { wPav: farPav, wTot: farTotS, wLum: farLumSum, wRb: farRbSum, minTot: 10, trimmed: false },
              { wPav: farPav, wTot: farTotS, wLum: farLumSum, wRb: farRbSum, minTot: 10, trimmed: true },
              { wPav: endFarPav, wTot: endFarTotS, wLum: endFarLumSum, wRb: endFarRbSum, minTot: 6, trimmed: true },
              { wPav: negFarPav, wTot: negFarTotS, wLum: negFarLumSum, wRb: negFarRbSum, minTot: 5, trimmed: true },
              { wPav: posFarPav, wTot: posFarTotS, wLum: posFarLumSum, wRb: posFarRbSum, minTot: 5, trimmed: true },
            ];
            let bestCand: typeof emptyRes | null = null;
            for (const c of candidates) {
              const st = spanWindowPavAndColor(iA, iB, c.wPav, c.wTot, c.wLum, c.wRb, c.minTot, c.trimmed);
              if (st.bins < 4) continue;
              const candCol = { meanLum: st.meanLum, meanRb: st.meanRb };
              const ok =
                st.pav >= 0.62 &&
                st.pav >= rawPav + 0.08 &&
                (isPlausibleAsphaltSpan(candCol) || isDarkSepiaAsphaltColor(candCol.meanLum, candCol.meanRb)) &&
                Math.abs(candCol.meanLum - otherCol.meanLum) <= 32 &&
                Math.abs(candCol.meanRb - otherCol.meanRb) <= 10.5;
              if (ok && (!bestCand || st.pav > bestCand.fPav)) {
                bestCand = {
                  ok: true,
                  fPav: st.pav,
                  fCol: candCol,
                  intStats: { medLum: st.medLum, meanLum: st.meanLum, meanRb: st.meanRb, darkFrac: st.darkFrac },
                  pavBinsArr: c.wPav,
                  totBinsArr: c.wTot,
                };
              }
            }
            return bestCand ?? emptyRes;
          };

          const veh1 = isCleanFarLaneForVehicle(p1.i, p2.i, rawPL1, rawPL2, rawCol2);
          const veh2 = !veh1.ok
            ? isCleanFarLaneForVehicle(p2.i, p3.i, rawPL2, rawPL1, rawCol1)
            : {
                ok: false,
                fPav: 0,
                fCol: { meanLum: 0, meanRb: 99 },
                intStats: { medLum: 0, meanLum: 0, meanRb: 99, darkFrac: 0 },
                pavBinsArr: farPav,
                totBinsArr: farTotS,
              };

          const pL1 = veh1.ok ? veh1.fPav : rawPL1;
          const pL2 = veh2.ok ? veh2.fPav : rawPL2;
          if (pL1 < 0.55 || pL2 < 0.55) continue;

          const col1 = veh1.ok ? veh1.fCol : rawCol1;
          const col2 = veh2.ok ? veh2.fCol : rawCol2;
          if (!isPlausibleTripletSpan(col1, p1.i, p2.i) || !isPlausibleTripletSpan(col2, p2.i, p3.i)) {
            continue;
          }
          if (Math.abs(col1.meanLum - col2.meanLum) > 36) continue;
          const skipsSolidCenter = rawPeaks.some(
            (op) =>
              op.cov >= 0.45 &&
              op.runs >= 1 &&
              ((op.u >= p1.u + 1.5 &&
                op.u <= p2.u - 1.5 &&
                !(veh1.ok && farTotS[op.i] >= 10 && farStripeH[op.i] / farTotS[op.i] < 0.18) &&
                (pL2 < 0.68 ||
                  (totalW > 8.6 &&
                    ((spanPavIdx(p1.i, op.i) >= 0.58 &&
                      spanPavIdx(op.i, p2.i) >= 0.58 &&
                      (Math.abs(col1.meanRb - col2.meanRb) >= 9.0 || col2.meanLum >= col1.meanLum + 18 || col2.meanLum >= 102)) ||
                      (op.cov >= 0.55 &&
                        op.stripeLum >= 145 &&
                        p2.u - op.u >= 2.6 &&
                        p2.u - op.u <= 4.8 &&
                        spanPavIdx(op.i, p2.i) >= 0.58 &&
                        !isConcreteRoad))))) ||
                (op.u >= p2.u + 1.5 &&
                  op.u <= p3.u - 1.5 &&
                  !(veh2.ok && farTotS[op.i] >= 10 && farStripeH[op.i] / farTotS[op.i] < 0.18) &&
                  (pL1 < 0.68 ||
                    (totalW > 8.6 &&
                      ((spanPavIdx(p2.i, op.i) >= 0.58 &&
                        spanPavIdx(op.i, p3.i) >= 0.58 &&
                        (Math.abs(col1.meanRb - col2.meanRb) >= 9.0 || col1.meanLum >= col2.meanLum + 18 || col1.meanLum >= 102)) ||
                        (op.cov >= 0.55 &&
                          op.stripeLum >= 145 &&
                          op.u - p2.u >= 2.6 &&
                          op.u - p2.u <= 4.8 &&
                          spanPavIdx(p2.i, op.i) >= 0.58 &&
                          !isConcreteRoad))))))
          );
          if (skipsSolidCenter) continue;
          const int1 = veh1.ok ? veh1.intStats : spanInteriorStats(p1.i, p2.i);
          const int2 = veh2.ok ? veh2.intStats : spanInteriorStats(p2.i, p3.i);
          if (
            !isConcreteRoad &&
            Math.min(int1.medLum, int2.medLum) <= 32 &&
            Math.max(int1.darkFrac, int2.darkFrac) >= 0.48 &&
            Math.abs(int1.medLum - int2.medLum) >= 28 &&
            (Math.max(int1.medLum, int2.medLum) >= 62 || totalW > 8.0 || bandHasAdjacentLitRoad(p1.u, p3.u))
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            totalW >= 9.0 &&
            Math.min(int1.medLum, int2.medLum) <= 52 &&
            Math.max(int1.medLum, int2.medLum) >= 85 &&
            Math.abs(int1.medLum - int2.medLum) >= 34 &&
            Math.max(int1.darkFrac, int2.darkFrac) >= 0.28 &&
            Math.min(int1.darkFrac, int2.darkFrac) <= 0.12
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            totalW >= 9.5 &&
            Math.min(int1.medLum, int2.medLum) <= 58 &&
            Math.max(int1.medLum, int2.medLum) >= 80 &&
            Math.abs(int1.medLum - int2.medLum) >= 24 &&
            Math.max(int1.darkFrac, int2.darkFrac) >= 0.18 &&
            Math.min(int1.darkFrac, int2.darkFrac) <= 0.08
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            !veh1.ok &&
            !veh2.ok &&
            Math.max(pL1, pL2) < 0.58 &&
            Math.abs(int1.medLum - int2.medLum) >= 28 &&
            Math.abs(d12 - d23) >= 0.75 &&
            Math.max(col1.meanRb, col2.meanRb) >= 15.0
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            Math.min(int1.medLum, int2.medLum) <= 44 &&
            Math.max(int1.medLum, int2.medLum) >= 72 &&
            Math.abs(int1.medLum - int2.medLum) >= 34 &&
            Math.max(int1.darkFrac, int2.darkFrac) >= 0.5 &&
            Math.min(int1.darkFrac, int2.darkFrac) <= 0.15
          ) {
            if (Math.min(int1.medLum, int2.medLum) <= 35 && Math.max(int1.darkFrac, int2.darkFrac) >= 0.55) {
              continue;
            }
            const darkOnLeft = int1.medLum < int2.medLum;
            const darkSideExt = darkOnLeft
              ? spanDarkAsphaltRange(p1.u - 3.8, p1.u - 0.6)
              : spanDarkAsphaltRange(p3.u + 0.6, p3.u + 3.8);
            const brightSideExt = darkOnLeft
              ? spanDarkAsphaltRange(p3.u + 0.6, p3.u + 3.8)
              : spanDarkAsphaltRange(p1.u - 3.8, p1.u - 0.6);
            if (
              (darkSideExt.bins >= 3 && darkSideExt.darkFrac >= 0.4 && darkSideExt.darkMean <= 44) ||
              (brightSideExt.bins >= 3 && brightSideExt.darkFrac <= 0.15 && brightSideExt.meanLum >= 80)
            ) {
              continue;
            }
          }
          if (
            (!veh1.ok && spanHasHeterogeneousBermSplit(p1.i, p2.i, int2.medLum)) ||
            (!veh2.ok && spanHasHeterogeneousBermSplit(p2.i, p3.i, int1.medLum))
          ) {
            continue;
          }
          const bothDarkSepia =
            (isDarkSepiaAsphaltColor(col1.meanLum, col1.meanRb) || (!veh1.ok && spanSepiaAsphaltOk(p1.i, p2.i))) &&
            (isDarkSepiaAsphaltColor(col2.meanLum, col2.meanRb) || (!veh2.ok && spanSepiaAsphaltOk(p2.i, p3.i)));
          const bothSmoothSunlitOrConcrete =
            Math.min(col1.meanLum, col2.meanLum) >= 82 &&
            Math.max(col1.meanLum, col2.meanLum) <= 145 &&
            Math.max(col1.meanRb, col2.meanRb) <= 30.5 &&
            (Math.max(col1.meanRb, col2.meanRb) <= 8.5 || Math.min(col1.meanRb, col2.meanRb) >= 2.0);
          const twoCrispSunlitBridgeBorders =
            bothSmoothSunlitOrConcrete &&
            Math.min(p1.cov, p3.cov) >= 0.45 &&
            Math.min(p1.stripeLum, p3.stripeLum) >= 165 &&
            pL1 >= 0.62 &&
            pL2 >= 0.62;
          if (
            !isConcreteRoad &&
            Math.max(col1.meanRb, col2.meanRb) > 12.0 &&
            !bothDarkSepia &&
            totalW > 11.8
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            Math.max(col1.meanLum, col2.meanLum) >= 120 &&
            !veh1.ok &&
            !veh2.ok &&
            spanDarkAsphaltRange(p1.u, p3.u).darkFrac >= 0.12
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            Math.abs(col1.meanRb - col2.meanRb) >
              (bothDarkSepia ? 18.0 : twoCrispSunlitBridgeBorders ? 23.0 : bothSmoothSunlitOrConcrete ? 16.0 : 10.5) &&
            Math.max(col1.meanRb, col2.meanRb) > 8.5
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            col1.meanRb <= -8 &&
            col2.meanRb <= -8 &&
            Math.abs(col1.meanRb - col2.meanRb) > 10.5 &&
            (Math.abs(col1.meanLum - col2.meanLum) >= 22 ||
              totalW > 11.5 ||
              (totalW > 10.5 && Math.max(d12, d23) > Math.min(d12, d23) + 2.2))
          ) {
            continue;
          }
          const meanSpanLum = (col1.meanLum + col2.meanLum) * 0.5;
          const meanSpanRb = (col1.meanRb + col2.meanRb) * 0.5;
          if (
            !isConcreteRoad &&
            !bothDarkSepia &&
            totalW > 11.5 &&
            meanSpanLum >= 115 &&
            meanSpanRb > -24 &&
            meanSpanRb <= -10
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            totalW > 8.6 &&
            !bothDarkSepia &&
            (meanSpanLum < 32 ||
              (Math.min(int1.medLum, int2.medLum) < 28 &&
                meanSpanLum < 62 &&
                Math.max(int1.darkFrac, int2.darkFrac) >= 0.42) ||
              (Math.max(int1.darkFrac, int2.darkFrac) >= 0.55 &&
                Math.min(int1.medLum, int2.medLum) <= 54 &&
                p2.stripeLum < 96))
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            Math.max(int1.darkFrac, int2.darkFrac) >= 0.65 &&
            Math.min(int1.medLum, int2.medLum) <= 54 &&
            p2.stripeLum < 88 &&
            p2.cov < 0.35
          ) {
            continue;
          }
          if (
            !isConcreteRoad &&
            totalW > 8.2 &&
            !bothDarkSepia &&
            Math.min(int1.medLum, int2.medLum) <= 52 &&
            Math.max(int1.darkFrac, int2.darkFrac) >= 0.45 &&
            bandHasAdjacentLitRoad(p1.u, p3.u)
          ) {
            continue;
          }
          if (!isConcreteRoad) {
            const leftDarker = int1.medLum < int2.medLum;
            const darkInt = leftDarker ? int1 : int2;
            const litInt = leftDarker ? int2 : int1;
            const darkCol = leftDarker ? col1 : col2;
            const adjLitOtherSide = leftDarker
              ? isAdjacentLitLaneSide(p3.u + 0.5, p3.u + 2.8)
              : isAdjacentLitLaneSide(p1.u - 2.8, p1.u - 0.5);
            const farDarkSideExt = leftDarker
              ? spanColorRange(p1.u - 4.2, p1.u - 0.6)
              : spanColorRange(p3.u + 0.6, p3.u + 4.2);
            const farDarkSidePav = leftDarker
              ? spanPavRange(p1.u - 4.2, p1.u - 0.6)
              : spanPavRange(p3.u + 0.6, p3.u + 4.2);
            const outerBeyondShadowIsSlopeOrDirt =
              farDarkSideExt.bins < 3 ||
              farDarkSidePav < 0.50 ||
              farDarkSideExt.meanRb >= 13 ||
              farDarkSideExt.meanLum >= Math.max(92, darkInt.medLum + 32);
            if (
              darkInt.medLum <= 64 &&
              darkCol.meanRb <= 14 &&
              litInt.medLum >= Math.max(66, darkInt.medLum + 22) &&
              adjLitOtherSide &&
              outerBeyondShadowIsSlopeOrDirt
            ) {
              continue;
            }
          }
          const isNeutralAsphaltTriplet =
            (meanSpanRb <= 7.0 && meanSpanLum <= 168) ||
            isCoolSunlitAsphaltColor(meanSpanLum, meanSpanRb) ||
            isDarkSepiaAsphaltColor(meanSpanLum, meanSpanRb) ||
            bothDarkSepia ||
            (bothSmoothSunlitOrConcrete && pL1 >= 0.58 && pL2 >= 0.58);
          if (!matchesOsmCorridor(p1.u, p3.u, ux, uy, isNeutralAsphaltTriplet)) continue;
          if (!veh1.ok && !veh2.ok && !hasDistinctRoadSurface(p1.u, p3.u, meanSpanLum, meanSpanRb, true)) {
            continue;
          }
          if (!isConcreteRoad && !veh1.ok && !veh2.ok && checkScrub(p1.u, p3.u)) {
            continue;
          }
          const twoWideSymmetricWarmBridgeLanes =
            Math.min(d12, d23) >= 4.5 &&
            Math.abs(d12 - d23) <= 1.05 &&
            pL1 >= 0.60 &&
            pL2 >= 0.60 &&
            Math.min(col1.meanLum, col2.meanLum) >= 70 &&
            Math.max(col1.meanLum, col2.meanLum) <= 145 &&
            Math.min(col1.meanRb, col2.meanRb) >= 5.5 &&
            Math.max(col1.meanRb, col2.meanRb) <= 22.0 &&
            Math.min(p1.cov, p3.cov) >= 0.18 &&
            Math.min(p1.stripeLum, p3.stripeLum) >= 112;
          // Separar calzada vs. plataforma: rechazar falsos bordes exteriores sobre bermas o cunetas
          if (!veh1.ok && !twoCrispSunlitBridgeBorders && !twoWideSymmetricWarmBridgeLanes && d12 > expectedHalfCarriagewayM + 0.50 && totalW > expectedTotalCarriagewayM + 0.75) {
            const useOtherLaneL =
              d23 <= d12 ||
              col2.meanLum < col1.meanLum - 18 ||
              (col1.meanRb <= -8 && col2.meanRb <= -8 && Math.abs(col1.meanRb - col2.meanRb) >= 9);
            const refColL =
              useOtherLaneL ? col2 : spanColorRange(Math.max(p1.u + 0.4, p2.u - 2.4), p2.u - 0.4);
            const refIntL =
              useOtherLaneL ? int2 : spanInteriorStats(Math.max(p1.i, p2.i - 10), p2.i);
            if (evaluateOuterAsphaltHomogeneity(p2.i, p1.i, refColL, refIntL, d23).isBerm) {
              continue;
            }
          }
          if (!veh2.ok && !twoCrispSunlitBridgeBorders && !twoWideSymmetricWarmBridgeLanes && d23 > expectedHalfCarriagewayM + 0.50 && totalW > expectedTotalCarriagewayM + 0.75) {
            const useOtherLaneR =
              d12 <= d23 ||
              col1.meanLum < col2.meanLum - 18 ||
              (col1.meanRb <= -8 && col2.meanRb <= -8 && Math.abs(col1.meanRb - col2.meanRb) >= 9);
            const refColR =
              useOtherLaneR ? col1 : spanColorRange(p2.u + 0.4, Math.min(p3.u - 0.4, p2.u + 2.4));
            const refIntR =
              useOtherLaneR ? int1 : spanInteriorStats(p2.i, Math.min(p3.i, p2.i + 10));
            if (evaluateOuterAsphaltHomogeneity(p2.i, p3.i, refColR, refIntR, d12).isBerm) {
              continue;
            }
          }

          const weakCoolGreyGravelPeaks =
            !isConcreteRoad &&
            meanSpanLum >= 120 &&
            meanSpanRb <= -12 &&
            (Math.min(p1.stripeLum - int1.medLum, p3.stripeLum - int2.medLum) < 18 ||
              p2.stripeLum - Math.max(int1.medLum, int2.medLum) < 18 ||
              (Math.min(p1.cov, p3.cov) < 0.25 && (p1.cov < 0.30 || p3.cov < 0.30)));
          const strongAsphalt = pL1 >= 0.62 && pL2 >= 0.62 && !weakCoolGreyGravelPeaks;
          const reqMaxOuter = strongAsphalt ? 0.22 : 0.35;
          const reqMinOuter = strongAsphalt ? 0.10 : 0.20;
          const reqSum = strongAsphalt ? 0.48 : 0.90;
          if (Math.max(p1.cov, p3.cov) < reqMaxOuter || Math.min(p1.cov, p3.cov) < reqMinOuter) continue;
          if (p1.cov + p2.cov + p3.cov < reqSum) continue;
          if (p2.runs < 1 || p2.stripeHits < 3 || (p1.runs < 1 && p3.runs < 1)) continue;

          const narrowCnt = (p1.widthM <= 1.5 ? 1 : 0) + (p2.widthM <= 1.5 ? 1 : 0) + (p3.widthM <= 1.5 ? 1 : 0);
          if (narrowCnt < 2) continue;

          const effSlabRatio = (() => {
            if (!veh1.ok && !veh2.ok) return slabRoadRatio(p1.u, p3.u);
            let ok = 0;
            let n = 0;
            for (let i = 0; i < nu; i++) {
              if (uBins[i] >= p1.u - 1e-6 && uBins[i] <= p3.u + 1e-6 && totS[i] >= 10) {
                let effP = pav[i];
                if (veh1.ok && i > p1.i && i < p2.i && veh1.totBinsArr[i] >= 5) {
                  effP = Math.max(pav[i], veh1.pavBinsArr[i]);
                } else if (veh2.ok && i > p2.i && i < p3.i && veh2.totBinsArr[i] >= 5) {
                  effP = Math.max(pav[i], veh2.pavBinsArr[i]);
                }
                ok += Math.min(1, effP + cov[i]);
                n++;
              }
            }
            return n > 0 ? ok / n : 0;
          })();
          if (effSlabRatio < 0.58) continue;

          const sym = 1 - Math.abs(d12 - d23) / Math.max(d12, d23);
          const strongOuter = (p1.cov >= 0.45 ? 1 : 0) + (p3.cov >= 0.45 ? 1 : 0);
          const doubleSolidBonus = strongOuter === 2 ? 0.45 : 0;
          const containsTip =
            p1.u - 0.35 <= 0 && 0 <= p3.u + 0.35 ? (Math.min(p1.cov, p3.cov) >= 0.4 ? 0.65 : 0.35) : 0;
          const peruWidthDist = Math.min(
            Math.abs(totalW - expectedTotalCarriagewayM),
            Math.abs(totalW - expectedTotalPlatformM)
          );
          const peruFitBonus =
            totalW >= expectedTotalCarriagewayM * 0.72 && totalW <= expectedTotalPlatformM * 1.25
              ? Math.max(0, 0.38 - peruWidthDist * 0.08)
              : -0.15;
          const corners = !veh1.ok && !veh2.ok ? evaluateFourCorners(p1.u, p3.u) : { diagIntrusion: false, badCornersCount: 0, cornerPenalty: 0 };
          const avgPeakW = (p1.widthM + p2.widthM + p3.widthM) / 3;
          const sharpBonus = avgPeakW <= 0.65 ? 0.16 : 0;
          const tScore =
            p1.cov +
            p2.cov +
            p3.cov +
            sym * 0.8 +
            (pL1 + pL2) * 0.5 +
            strongOuter * 0.3 +
            doubleSolidBonus +
            containsTip +
            peruFitBonus +
            sharpBonus -
            corners.cornerPenalty -
            osmAnglePenalty;

          if (!bestTriplet || tScore > bestTriplet.score) {
            bestTriplet = { p1, p2, p3, score: tScore };
          }
        }
      }
    }

    if (bestTriplet) {
      const { p1, p2, p3, score } = bestTriplet;
      const accepted = p1.u - 0.35 <= 0 && 0 <= p3.u + 0.35;
      const excessM = accepted ? 0 : 0 < p1.u ? Math.max(0.25, p1.u) : Math.max(0.25, -p3.u);
      const selectedPeaks = [p1, p2, p3];
      const corners = evaluateFourCorners(p1.u, p3.u);
      const residualTiltDeg = estimatePeaksResidualTiltDeg(selectedPeaks);
      const formattedPts = formatThreeLineRadarDots(
        rx,
        ry,
        z,
        sc,
        ux,
        uy,
        p1.u,
        p2.u,
        p3.u,
        sliceHitCoords[p2.i] ?? undefined,
        store,
        dotClipRadiusM,
        k2,
        radarPatch
      );
      const farEnd = computeFarEndMetrics(p1.u, p3.u, selectedPeaks);
      return {
        deg,
        ux,
        uy,
        vx,
        vy,
        curveQuadU: k2,
        suggestedCurveQuadU,
        pattern: '3_lines',
        leftBoundU: p1.u,
        rightBoundU: p3.u,
        crossWidthM: p3.u - p1.u,
        accepted,
        roadConfirmed: true,
        excessM,
        linePeaks: selectedPeaks,
        lineColors: uniqueColors(selectedPeaks),
        centerlinePts: formattedPts.length >= 3 ? formattedPts : sampleLineMarkerPts(selectedPeaks),
        peakCoords: selectedPeaks.flatMap((pk) => sliceHitCoords[pk.i] ?? []),
        hasLitRoadHalf: bandHasLitRoadHalf(p1.u, p3.u),
        hasAdjacentLitRoad: bandHasAdjacentLitRoad(p1.u, p3.u),
        hasWarmSunlitRoad: isWarmSunlitBandFrac(p1.u, p3.u),
        hasPe1sDesertRoad: isPe1sDesertBandFrac(p1.u, p3.u),
        residualTiltDeg,
        diagIntrusion: corners.severeDiagIntrusion,
        badCornersCount: corners.badCornersCount,
        ...farEnd,
        score: score + 20,
      };
    }

    // Pattern 2: 2 white or yellow road lines [p1, p2] enclosing the carriageway / lane
    let bestPair: { p1: LinePeak; p2: LinePeak; score: number } | null = null;
    for (let a = 0; a < rawPeaks.length; a++) {
      for (let b = a + 1; b < rawPeaks.length; b++) {
        const p1 = rawPeaks[a];
        const p2 = rawPeaks[b];
        const d12 = p2.u - p1.u;
        if (d12 < 2.2 || d12 > 12.8) continue;
        if (!matchesOsmCorridor(p1.u, p2.u, ux, uy, false)) continue;
        if (p1.widthM > 1.5 || p2.widthM > 1.5) continue;
        if (p1.runs < 1 || p2.runs < 1 || Math.max(p1.maxRunM, p2.maxRunM) < 1.2) continue;

        const spanPav = spanPavIdx(p1.i, p2.i);
        if (spanPav < (d12 > 5.5 ? 0.65 : 0.60)) continue;
        const colSpan = spanColorIdx(p1.i, p2.i);
        const spanSepia = spanSepiaAsphaltOk(p1.i, p2.i);
        const spanPe1s = spanPe1sDesertAsphaltOk(colSpan, p1.i, p2.i);
        if (!isPlausibleAsphaltSpan(colSpan) && !spanSepia && !spanPe1s) continue;
        if (
          !isConcreteRoad &&
          colSpan.meanRb > 12.0 &&
          colSpan.meanLum > 78 &&
          !isDarkSepiaAsphaltColor(colSpan.meanLum, colSpan.meanRb) &&
          !spanSepia &&
          !spanPe1s
        ) {
          continue;
        }
        // Reject dark cliff shadow bands (< 44 lum or dark interior medLum <= 38) sitting outside an adjacent lit paved lane or framed only by non-paint ridges
        const pairInt = !isConcreteRoad ? spanInteriorStats(p1.i, p2.i) : null;
        if (
          !isConcreteRoad &&
          ((colSpan.meanLum <= 56 && colSpan.meanRb <= 12) ||
            (pairInt !== null && pairInt.medLum <= 46 && pairInt.darkFrac >= 0.40 && colSpan.meanRb <= 12))
        ) {
          const flL = spanColorRange(p1.u - 3.6, p1.u - 0.6);
          const flR = spanColorRange(p2.u + 0.6, p2.u + 3.6);
          const dkL = spanDarkAsphaltRange(p1.u - 3.6, p1.u - 0.6);
          const dkR = spanDarkAsphaltRange(p2.u + 0.6, p2.u + 3.6);
          const pavL = spanPavRange(p1.u - 3.6, p1.u - 0.6);
          const pavR = spanPavRange(p2.u + 0.6, p2.u + 3.6);
          const litRoadOnLeft =
            flL.bins >= 3 && (pavL >= 0.35 || dkL.darkFrac <= 0.15) && flL.meanLum >= Math.max(65, colSpan.meanLum + 18) && flL.meanLum <= 130 && flL.meanRb <= 15;
          const litRoadOnRight =
            flR.bins >= 3 && (pavR >= 0.35 || dkR.darkFrac <= 0.15) && flR.meanLum >= Math.max(65, colSpan.meanLum + 18) && flR.meanLum <= 130 && flR.meanRb <= 15;
          const earthOnLeft = flL.bins >= 3 && (flL.meanRb >= 14 || (pavL < 0.35 && flL.meanLum >= 85));
          const earthOnRight = flR.bins >= 3 && (flR.meanRb >= 14 || (pavR < 0.35 && flR.meanLum >= 85));
          const slopeOnLeft = flL.bins >= 3 && dkL.darkFrac <= 0.20 && flL.meanLum >= 78 && (flL.meanRb >= 6.5 || pavL < 0.55);
          const slopeOnRight = flR.bins >= 3 && dkR.darkFrac <= 0.20 && flR.meanLum >= 78 && (flR.meanRb >= 6.5 || pavR < 0.55);
          if (
            (((litRoadOnLeft && earthOnRight) || (litRoadOnRight && earthOnLeft)) &&
              Math.min(p1.stripeLum, p2.stripeLum) < 135) ||
            ((litRoadOnLeft && slopeOnRight) || (litRoadOnRight && slopeOnLeft))
          ) {
            continue;
          }
          if (colSpan.meanLum <= 44 && Math.min(p1.stripeLum, p2.stripeLum) < 76) continue;
        }
        if (!hasDistinctRoadSurface(p1.u, p2.u, colSpan.meanLum, colSpan.meanRb)) continue;
        if (!isConcreteRoad && checkScrub(p1.u, p2.u)) continue;
        if (!isConcreteRoad && d12 >= 3.2) {
          const midI = Math.floor((p1.i + p2.i) * 0.5);
          const leftHalfInt = spanInteriorStats(p1.i, midI);
          const rightHalfInt = spanInteriorStats(midI, p2.i);
          const oppMedLum = Math.min(leftHalfInt.medLum, rightHalfInt.medLum);
          if (spanHasHeterogeneousBermSplit(p1.i, p2.i, oppMedLum)) {
            continue;
          }
          if (d12 >= 4.2) {
            const leftDarker2 = leftHalfInt.medLum < rightHalfInt.medLum;
            const darkHalf = leftDarker2 ? leftHalfInt : rightHalfInt;
            const litHalf = leftDarker2 ? rightHalfInt : leftHalfInt;
            const adjLitExt = leftDarker2
              ? isAdjacentLitLaneSide(p2.u + 0.5, p2.u + 2.8)
              : isAdjacentLitLaneSide(p1.u - 2.8, p1.u - 0.5);
            const darkExtCol = leftDarker2
              ? spanColorRange(p1.u - 4.2, p1.u - 0.6)
              : spanColorRange(p2.u + 0.6, p2.u + 4.2);
            const darkExtPav = leftDarker2
              ? spanPavRange(p1.u - 4.2, p1.u - 0.6)
              : spanPavRange(p2.u + 0.6, p2.u + 4.2);
            const outerDarkIsSlopeOrDirt =
              darkExtCol.bins < 3 ||
              darkExtPav < 0.50 ||
              darkExtCol.meanRb >= 13 ||
              darkExtCol.meanLum >= Math.max(92, darkHalf.medLum + 32);
            if (
              darkHalf.medLum <= 62 &&
              darkHalf.meanRb <= 14 &&
              litHalf.medLum >= Math.max(66, darkHalf.medLum + 22) &&
              adjLitExt &&
              outerDarkIsSlopeOrDirt
            ) {
              continue;
            }
          }
        }
        if (!isConcreteRoad && d12 > expectedTotalCarriagewayM + 0.90) {
          const midI = Math.floor((p1.i + p2.i) * 0.5);
          const midCol = spanColorIdx(Math.max(p1.i, midI - 6), Math.min(p2.i, midI + 6));
          const midInt = spanInteriorStats(Math.max(p1.i, midI - 6), Math.min(p2.i, midI + 6));
          const chk1 = evaluateOuterAsphaltHomogeneity(midI, p1.i, midCol, midInt, d12 * 0.5);
          const chk2 = evaluateOuterAsphaltHomogeneity(midI, p2.i, midCol, midInt, d12 * 0.5);
          if (midCol.meanRb < 99 && (chk1.isBerm || chk2.isBerm)) {
            continue;
          }
        }
        if (slabRoadRatio(p1.u, p2.u) < 0.58) continue;
        if (Math.max(p1.cov, p2.cov) < 0.22 || Math.min(p1.cov, p2.cov) < 0.14 || p1.cov + p2.cov < 0.44) {
          continue;
        }

        // If p1 or p2 is actually a dashed centerline with another paved lane beside it, let dashed_center handle both lanes
        if (
          isDashedPeak(p1) &&
          spanPavRange(p1.u - 2.6, p1.u - 0.5) >= 0.60 &&
          isPlausibleAsphaltSpan(spanColorRange(p1.u - 2.6, p1.u - 0.5))
        ) {
          continue;
        }
        if (
          isDashedPeak(p2) &&
          spanPavRange(p2.u + 0.5, p2.u + 2.6) >= 0.60 &&
          isPlausibleAsphaltSpan(spanColorRange(p2.u + 0.5, p2.u + 2.6))
        ) {
          continue;
        }

        const containsTip = p1.u - 0.35 <= 0 && 0 <= p2.u + 0.35 ? 0.25 : 0;
        const cornersPair = evaluateFourCorners(p1.u, p2.u);
        const pScore = p1.cov + p2.cov + spanPav * 0.9 + containsTip - cornersPair.cornerPenalty - osmAnglePenalty;
        if (!bestPair || pScore > bestPair.score) {
          bestPair = { p1, p2, score: pScore };
        }
      }
    }

    if (bestPair) {
      const { p1, p2, score } = bestPair;
      const d12 = p2.u - p1.u;
      const colSpan = spanColorIdx(p1.i, p2.i);
      let leftBoundU = p1.u;
      let rightBoundU = p2.u;
      const selectedPeaks: LinePeak[] = [p1, p2];

      // Prevent 1-lane trap: if [p1, p2] has single-lane width and p2/p1 borders an adjacent paved lane, expand to cover the full carriageway
      if (d12 <= 5.8) {
        const adjR = spanPavRange(p2.u + 0.5, p2.u + 2.6);
        const colAdjR = spanColorRange(p2.u + 0.5, p2.u + 2.6);
        const rightPeakCand = rawPeaks.find(
          (op) =>
            op.u >= p2.u + 1.8 &&
            op.u <= p2.u + 6.4 &&
            op.cov >= 0.12 &&
            !spanHasHeterogeneousBermSplit(p2.i, op.i, colSpan.meanLum)
        );
        const warmBridgeAdjROk = Boolean(
          rightPeakCand &&
            rightPeakCand.cov >= 0.45 &&
            rightPeakCand.stripeLum >= 165 &&
            p2.stripeLum >= 122 &&
            colAdjR.meanLum >= 82 &&
            colAdjR.meanLum <= 125 &&
            colAdjR.meanRb <= 30.5 &&
            (isWarmSunlitBandFrac(p2.u + 0.5, rightPeakCand.u - 0.4) ||
              (adjR >= 0.36 &&
                p1.cov >= 0.60 &&
                p1.stripeLum >= 165 &&
                rightPeakCand.cov >= 0.75 &&
                rightPeakCand.stripeLum >= 185 &&
                rightPeakCand.u - p2.u <= d12 * 1.35 + 0.4 &&
                spanColorIdx(p2.i, rightPeakCand.i).meanRb <= 30.5))
        );
        const adjRIsDarkCliffShadow =
          !isConcreteRoad &&
          colAdjR.meanLum <= 56 &&
          colAdjR.meanRb <= 14 &&
          colSpan.meanLum >= Math.max(66, colAdjR.meanLum + 20);
        if (
          !adjRIsDarkCliffShadow &&
          (adjR >= 0.58 || (warmBridgeAdjROk && adjR >= 0.36)) &&
          colAdjR.bins >= 4 &&
          (isPlausibleAsphaltSpan(colAdjR) || warmBridgeAdjROk) &&
          Math.abs(colAdjR.meanLum - colSpan.meanLum) <= 38
        ) {
          const maxExtend = Math.min(
            expectedHalfCarriagewayM + 0.45,
            Math.max(3.2, d12 + 0.3)
          );
          let extR = p2.u + maxExtend;
          let hitPaleDirtR = false;
          let lowCnt = 0;
          for (let i = p2.i + 2; i < nu; i++) {
            const distR = uBins[i] - p2.u;
            if (distR > maxExtend) break;
            const bLum = totS[i] >= 6 ? lumSum[i] / totS[i] : 0;
            const isPaleDirtEdge =
              !isConcreteRoad &&
              distR >= 1.8 &&
              colSpan.meanLum <= 82 &&
              bLum >= Math.max(colSpan.meanLum <= 76 ? 88 : 104, colSpan.meanLum + 24) &&
              cov[i] < 0.25;
            if (totS[i] >= 6 && (pav[i] < 0.42 || isPaleDirtEdge)) {
              lowCnt++;
              if (lowCnt >= 2) {
                extR = uBins[isPaleDirtEdge ? Math.max(p2.i + 2, i - 2) : i - 1];
                if (isPaleDirtEdge) hitPaleDirtR = true;
                break;
              }
            } else {
              lowCnt = 0;
            }
          }
          if (rightPeakCand && !hitPaleDirtR) {
            const bermChkR = warmBridgeAdjROk
              ? { isBerm: false, clippedBoundU: rightPeakCand.u }
              : evaluateOuterAsphaltHomogeneity(
                  p2.i,
                  rightPeakCand.i,
                  colSpan,
                  spanInteriorStats(p1.i, p2.i),
                  d12
                );
            if (!bermChkR.isBerm) {
              extR = warmBridgeAdjROk ? rightPeakCand.u : Math.max(extR, rightPeakCand.u);
              selectedPeaks.push(rightPeakCand);
            } else {
              extR = Math.min(extR, bermChkR.clippedBoundU);
            }
          }
          if (extR - p2.u >= 2.0 && slabRoadRatio(p1.u, extR) >= (warmBridgeAdjROk ? 0.50 : 0.56)) {
            rightBoundU = extR;
          }
        }

        const adjL = spanPavRange(p1.u - 2.6, p1.u - 0.5);
        const colAdjL = spanColorRange(p1.u - 2.6, p1.u - 0.5);
        const leftPeakCand = rawPeaks.find(
          (op) =>
            op.u <= p1.u - 1.8 &&
            op.u >= p1.u - 6.4 &&
            op.cov >= 0.12 &&
            !spanHasHeterogeneousBermSplit(op.i, p1.i, colSpan.meanLum)
        );
        const warmBridgeAdjLOk = Boolean(
          leftPeakCand &&
            leftPeakCand.cov >= 0.45 &&
            leftPeakCand.stripeLum >= 165 &&
            p1.stripeLum >= 122 &&
            colAdjL.meanLum >= 82 &&
            colAdjL.meanLum <= 125 &&
            colAdjL.meanRb <= 30.5 &&
            (isWarmSunlitBandFrac(leftPeakCand.u + 0.4, p1.u - 0.5) ||
              (adjL >= 0.36 &&
                p2.cov >= 0.60 &&
                p2.stripeLum >= 165 &&
                leftPeakCand.cov >= 0.75 &&
                leftPeakCand.stripeLum >= 185 &&
                p1.u - leftPeakCand.u <= d12 * 1.35 + 0.4 &&
                spanColorIdx(leftPeakCand.i, p1.i).meanRb <= 30.5))
        );
        const adjLIsDarkCliffShadow =
          !isConcreteRoad &&
          colAdjL.meanLum <= 56 &&
          colAdjL.meanRb <= 14 &&
          colSpan.meanLum >= Math.max(66, colAdjL.meanLum + 20);
        if (
          !adjLIsDarkCliffShadow &&
          (adjL >= 0.58 || (warmBridgeAdjLOk && adjL >= 0.36)) &&
          colAdjL.bins >= 4 &&
          (isPlausibleAsphaltSpan(colAdjL) || warmBridgeAdjLOk) &&
          Math.abs(colAdjL.meanLum - colSpan.meanLum) <= 38
        ) {
          const maxExtend = Math.min(
            expectedHalfCarriagewayM + 0.45,
            Math.max(3.2, d12 + 0.3)
          );
          let extL = p1.u - maxExtend;
          let hitPaleDirtL = false;
          let lowCnt = 0;
          for (let i = p1.i - 2; i >= 0; i--) {
            const distL = p1.u - uBins[i];
            if (distL > maxExtend) break;
            const bLum = totS[i] >= 6 ? lumSum[i] / totS[i] : 0;
            const isPaleDirtEdge =
              !isConcreteRoad &&
              distL >= 1.8 &&
              colSpan.meanLum <= 82 &&
              bLum >= Math.max(colSpan.meanLum <= 76 ? 88 : 104, colSpan.meanLum + 24) &&
              cov[i] < 0.25;
            if (totS[i] >= 6 && (pav[i] < 0.42 || isPaleDirtEdge)) {
              lowCnt++;
              if (lowCnt >= 2) {
                extL = uBins[isPaleDirtEdge ? Math.min(p1.i - 2, i + 2) : i + 1];
                if (isPaleDirtEdge) hitPaleDirtL = true;
                break;
              }
            } else {
              lowCnt = 0;
            }
          }
          if (leftPeakCand && !hitPaleDirtL) {
            const bermChkL = warmBridgeAdjLOk
              ? { isBerm: false, clippedBoundU: leftPeakCand.u }
              : evaluateOuterAsphaltHomogeneity(
                  p1.i,
                  leftPeakCand.i,
                  colSpan,
                  spanInteriorStats(p1.i, p2.i),
                  d12
                );
            if (!bermChkL.isBerm) {
              extL = warmBridgeAdjLOk ? leftPeakCand.u : Math.min(extL, leftPeakCand.u);
              selectedPeaks.unshift(leftPeakCand);
            } else {
              extL = Math.max(extL, bermChkL.clippedBoundU);
            }
          }
          if (p1.u - extL >= 2.0 && slabRoadRatio(extL, rightBoundU) >= (warmBridgeAdjLOk ? 0.50 : 0.56)) {
            leftBoundU = extL;
          }
        }
      }

      const accepted = leftBoundU - 0.35 <= 0 && 0 <= rightBoundU + 0.35;
      const excessM = accepted ? 0 : 0 < leftBoundU ? Math.max(0.25, leftBoundU) : Math.max(0.25, -rightBoundU);
      const outPattern = selectedPeaks.length >= 3 ? '3_lines' : '2_lines';
      let midPeak: LinePeak | null = null;
      for (const op of rawPeaks) {
        if (op.u >= leftBoundU + 1.4 && op.u <= rightBoundU - 1.4 && (!midPeak || op.cov > midPeak.cov)) {
          midPeak = op;
        }
      }
      const midU = midPeak ? midPeak.u : (leftBoundU + rightBoundU) * 0.5;
      const midCoords = midPeak ? sliceHitCoords[midPeak.i] ?? undefined : undefined;
      const cornersFinal = evaluateFourCorners(leftBoundU, rightBoundU);
      const residualTiltDeg = estimatePeaksResidualTiltDeg(selectedPeaks);
      const formattedPts = formatThreeLineRadarDots(
        rx,
        ry,
        z,
        sc,
        ux,
        uy,
        leftBoundU,
        midU,
        rightBoundU,
        midCoords,
        store,
        dotClipRadiusM,
        k2,
        radarPatch
      );
      const farEnd = computeFarEndMetrics(leftBoundU, rightBoundU, selectedPeaks);
      return {
        deg,
        ux,
        uy,
        vx,
        vy,
        curveQuadU: k2,
        suggestedCurveQuadU,
        pattern: outPattern,
        leftBoundU,
        rightBoundU,
        crossWidthM: rightBoundU - leftBoundU,
        accepted,
        roadConfirmed: true,
        excessM,
        linePeaks: selectedPeaks,
        lineColors: uniqueColors(selectedPeaks),
        centerlinePts: formattedPts.length >= 3 ? formattedPts : sampleLineMarkerPts(selectedPeaks),
        peakCoords: selectedPeaks.flatMap((pk) => sliceHitCoords[pk.i] ?? []),
        hasLitRoadHalf: bandHasLitRoadHalf(leftBoundU, rightBoundU),
        hasAdjacentLitRoad: bandHasAdjacentLitRoad(leftBoundU, rightBoundU),
        hasWarmSunlitRoad: isWarmSunlitBandFrac(leftBoundU, rightBoundU),
        hasPe1sDesertRoad: isPe1sDesertBandFrac(leftBoundU, rightBoundU),
        residualTiltDeg,
        diagIntrusion: cornersFinal.severeDiagIntrusion,
        badCornersCount: cornersFinal.badCornersCount,
        ...farEnd,
        score: score + (selectedPeaks.length >= 3 ? 18 : 15),
      };
    }

    // Pattern 3: Middle line (discontinuous or continuous centerline) flanked by two paved lanes
    let bestDashed: {
      pMid: LinePeak;
      leftPeak: LinePeak | null;
      rightPeak: LinePeak | null;
      leftBoundU: number;
      rightBoundU: number;
      score: number;
    } | null = null;

    for (const pMid of rawPeaks) {
      if (osmHint?.branchLocked) {
        if (!matchesOsmCorridor(pMid.u - 3.2, pMid.u + 3.2, ux, uy, false)) continue;
      } else if (osmHint) {
        if (!matchesOsmCorridor(pMid.u - 3.2, pMid.u + 3.2, ux, uy, false)) continue;
      } else if (Math.abs(pMid.u) > 6.5) {
        continue;
      }
      if (pMid.widthM > 1.55) continue;
      if (pMid.stripeLum < 68) continue;
      const isDashed = isDashedPeak(pMid);
      const isSolidCenter = pMid.cov >= 0.22 && pMid.stripeHits >= 8 && pMid.maxRunM >= 1.5;
      if (!isDashed && !isSolidCenter) continue;

      const rawPavL = spanPavRange(pMid.u - 2.6, pMid.u - 0.5);
      const rawPavR = spanPavRange(pMid.u + 0.5, pMid.u + 2.6);
      const rawColL = spanColorRange(pMid.u - 2.6, pMid.u - 0.5);
      const rawColR = spanColorRange(pMid.u + 0.5, pMid.u + 2.6);
      if (rawColL.bins < 4 || rawColR.bins < 4) continue;
      const bestSideFar = (
        uFrom: number,
        uTo: number
      ): { pav: number; col: { meanLum: number; meanRb: number; bins: number }; pavArr: ArrayLike<number>; totArr: ArrayLike<number> } => {
        const sets: Array<{ wPav: Float64Array; wTot: Float64Array; wLum: Float64Array; wRb: Float64Array; minTot: number }> = [
          { wPav: farPav, wTot: farTotS, wLum: farLumSum, wRb: farRbSum, minTot: 10 },
          { wPav: endFarPav, wTot: endFarTotS, wLum: endFarLumSum, wRb: endFarRbSum, minTot: 6 },
          { wPav: negFarPav, wTot: negFarTotS, wLum: negFarLumSum, wRb: negFarRbSum, minTot: 5 },
          { wPav: posFarPav, wTot: posFarTotS, wLum: posFarLumSum, wRb: posFarRbSum, minTot: 5 },
        ];
        let best: { pav: number; col: { meanLum: number; meanRb: number; bins: number }; pavArr: ArrayLike<number>; totArr: ArrayLike<number> } = {
          pav: 0,
          col: { meanLum: 0, meanRb: 99, bins: 0 },
          pavArr: farPav,
          totArr: farTotS,
        };
        for (const wt of sets) {
          let s = 0, n = 0, ls = 0, rs = 0, tc = 0;
          for (let i = 0; i < nu; i++) {
            if (uBins[i] >= uFrom - 1e-6 && uBins[i] <= uTo + 1e-6 && wt.wTot[i] >= wt.minTot) {
              s += wt.wPav[i];
              n++;
              ls += wt.wLum[i];
              rs += wt.wRb[i];
              tc += wt.wTot[i];
            }
          }
          const avgP = n >= 3 ? s / n : 0;
          if (avgP > best.pav && tc > 0) {
            best = {
              pav: avgP,
              col: { meanLum: ls / tc, meanRb: rs / tc, bins: n },
              pavArr: wt.wPav,
              totArr: wt.wTot,
            };
          }
        }
        return best;
      };
      const bestFarSideL = bestSideFar(pMid.u - 2.6, pMid.u - 0.5);
      const bestFarSideR = bestSideFar(pMid.u + 0.5, pMid.u + 2.6);
      const farPavL = bestFarSideL.pav;
      const farPavR = bestFarSideR.pav;
      const farColL = bestFarSideL.col;
      const farColR = bestFarSideR.col;
      const vehDashedL =
        rawPavL < 0.70 &&
        isDashed &&
        rawPavR >= 0.64 &&
        isPlausibleAsphaltSpan(rawColR) &&
        farPavL >= 0.64 &&
        farPavL >= rawPavL + 0.08 &&
        isPlausibleAsphaltSpan(farColL) &&
        Math.abs(farColL.meanLum - rawColR.meanLum) <= 32;
      const vehDashedR =
        rawPavR < 0.70 &&
        !vehDashedL &&
        isDashed &&
        rawPavL >= 0.64 &&
        isPlausibleAsphaltSpan(rawColL) &&
        farPavR >= 0.64 &&
        farPavR >= rawPavR + 0.08 &&
        isPlausibleAsphaltSpan(farColR) &&
        Math.abs(farColR.meanLum - rawColL.meanLum) <= 32;

      const pavL = vehDashedL ? farPavL : rawPavL;
      const pavR = vehDashedR ? farPavR : rawPavR;
      const reqPav = isDashed ? 0.60 : 0.64;
      if (pavL < reqPav || pavR < reqPav || (pavL + pavR) * 0.5 < 0.62) continue;
      const colL = vehDashedL ? farColL : rawColL;
      const colR = vehDashedR ? farColR : rawColR;
      const warmPaintOk =
        pMid.stripeLum >= 122 &&
        pMid.yellowHits >= Math.max(2, pMid.whiteHits) &&
        !(colL.meanRb >= 19 && colR.meanRb >= 19 && Math.min(colL.meanLum, colR.meanLum) < 92);
      const warmL =
        warmPaintOk && isWarmSunlitBandFrac(pMid.u - 2.6, pMid.u - 0.5) && colL.meanLum <= 135 && colL.meanRb <= 25.5;
      const warmR =
        warmPaintOk && isWarmSunlitBandFrac(pMid.u + 0.5, pMid.u + 2.6) && colR.meanLum <= 135 && colR.meanRb <= 25.5;
      const pe1sL =
        allowPe1sDesert &&
        isPe1sDesertBandFrac(pMid.u - 2.6, pMid.u - 0.5) &&
        colL.meanLum >= 90 &&
        colL.meanLum <= 134 &&
        colL.meanRb >= 22 &&
        colL.meanRb <= 40;
      const pe1sR =
        allowPe1sDesert &&
        isPe1sDesertBandFrac(pMid.u + 0.5, pMid.u + 2.6) &&
        colR.meanLum >= 90 &&
        colR.meanLum <= 134 &&
        colR.meanRb >= 22 &&
        colR.meanRb <= 40;
      if ((!isPlausibleAsphaltSpan(colL) && !warmL && !pe1sL) || (!isPlausibleAsphaltSpan(colR) && !warmR && !pe1sR)) continue;
      if (!vehDashedL && !vehDashedR && !hasDistinctRoadSurface(pMid.u - 3.2, pMid.u + 3.2, (colL.meanLum + colR.meanLum) * 0.5, (colL.meanRb + colR.meanRb) * 0.5)) {
        continue;
      }
      if (!isConcreteRoad && !vehDashedL && !vehDashedR && checkScrub(pMid.u - 3.2, pMid.u + 3.2)) {
        continue;
      }
      const lumDiff = Math.abs(colL.meanLum - colR.meanLum);
      const halfShadedHighwayOk =
        pMid.stripeLum >= 122 &&
        pavL >= 0.65 &&
        pavR >= 0.65 &&
        colL.meanRb <= 19 &&
        colR.meanRb <= 22 &&
        !(Math.max(colL.meanRb, colR.meanRb) >= 14 && Math.abs(colL.meanRb - colR.meanRb) >= 12) &&
        lumDiff <= 52;
      const darkVsBrightEdge =
        !halfShadedHighwayOk &&
        Math.min(colL.meanLum, colR.meanLum) <= 68 &&
        lumDiff >= 28 &&
        Math.max(colL.meanRb, colR.meanRb) >= 4.5;
      const desertVsAsphaltJump =
        (!isDashed && !halfShadedHighwayOk && lumDiff > 32) ||
        lumDiff > (halfShadedHighwayOk ? 52 : 48) ||
        (!halfShadedHighwayOk && lumDiff > 34 && Math.max(colL.meanRb, colR.meanRb) > 5.5) ||
        darkVsBrightEdge;
      if (desertVsAsphaltJump) continue;

      const maxOuterSearchM = Math.max(6.8, expectedHalfPlatformM + 1.4);
      let leftPeak: LinePeak | null = null;
      let rightPeak: LinePeak | null = null;
      for (const op of rawPeaks) {
        if (op === pMid) continue;
        const dL = pMid.u - op.u;
        const dR = op.u - pMid.u;
        const pavSpanL = Math.max(spanPavIdx(op.i, pMid.i), vehDashedL ? spanFarPavIdx(op.i, pMid.i) : 0);
        const pavSpanR = Math.max(spanPavIdx(pMid.i, op.i), vehDashedR ? spanFarPavIdx(pMid.i, op.i) : 0);
        if (dL >= 1.9 && dL <= maxOuterSearchM && op.cov >= 0.16 && pavSpanL >= 0.52 && (!leftPeak || op.cov > leftPeak.cov)) {
          leftPeak = op;
        }
        if (dR >= 1.9 && dR <= maxOuterSearchM && op.cov >= 0.16 && pavSpanR >= 0.52 && (!rightPeak || op.cov > rightPeak.cov)) {
          rightPeak = op;
        }
      }

      // Guard: do not allow a solid outer road edge line (!isDashed) to pose as centerline extending onto an unpainted brighter/warmer berm
      if (!isDashed && (!leftPeak || !rightPeak)) {
        const lAsphalt = colL.meanLum <= 62 && colL.meanRb <= 12;
        const rAsphalt = colR.meanLum <= 62 && colR.meanRb <= 12;
        if (
          (lAsphalt && !rightPeak && colR.meanLum >= colL.meanLum + 24 && (colR.meanRb >= colL.meanRb + 3.5 || colR.meanLum >= 78)) ||
          (rAsphalt && !leftPeak && colL.meanLum >= colR.meanLum + 24 && (colL.meanRb >= colR.meanRb + 3.5 || colL.meanLum >= 78))
        ) {
          continue;
        }
      }

      const defaultHalf = hasExplicitWideOsm
        ? Math.min(5.5, osmHint!.halfM - 0.5)
        : expectedHalfCarriagewayM;
      const halfSpanL = leftPeak ? pMid.u - leftPeak.u : defaultHalf;
      const halfSpanR = rightPeak ? rightPeak.u - pMid.u : defaultHalf;

      let usedLeftPeak = leftPeak;
      let paveLeftU = pMid.u - halfSpanL;
      if (usedLeftPeak) {
        const oppSpan = rightPeak ? rightPeak.u - pMid.u : defaultHalf;
        const bermL = evaluateOuterAsphaltHomogeneity(
          pMid.i,
          usedLeftPeak.i,
          colL,
          spanInteriorStats(Math.max(0, pMid.i - 10), pMid.i),
          oppSpan
        );
        if (bermL.isBerm) {
          paveLeftU = bermL.clippedBoundU;
          usedLeftPeak = null;
        }
      }
      if (!usedLeftPeak) {
        let lowCnt = 0;
        for (let i = pMid.i - 2; i >= 0; i--) {
          const distFromMid = pMid.u - uBins[i];
          if (distFromMid > defaultHalf) {
            paveLeftU = pMid.u - defaultHalf;
            break;
          }
          const bLum = totS[i] >= 6 ? lumSum[i] / totS[i] : 0;
          const effPavI = vehDashedL && farTotS[i] >= 10 ? Math.max(pav[i], farPav[i]) : pav[i];
          const isPaleDirtEdge =
            !isConcreteRoad &&
            distFromMid >= 1.8 &&
            colL.meanLum <= 82 &&
            bLum >= Math.max(colL.meanLum <= 76 ? 86 : 102, colL.meanLum + 24) &&
            cov[i] < 0.25;
          if (totS[i] >= 6 && (effPavI < 0.45 || (isPaleDirtEdge && !(vehDashedL && farPav[i] >= 0.62)))) {
            lowCnt++;
            if (lowCnt >= 2) {
              paveLeftU = uBins[isPaleDirtEdge ? Math.min(pMid.i - 2, i + 2) : i + 1];
              break;
            }
          } else {
            lowCnt = 0;
          }
        }
      } else if (!isConcreteRoad && colL.meanLum <= 68 && pMid.u - usedLeftPeak.u >= 3.4) {
        let shoulderCnt = 0;
        for (let i = pMid.i - 2; i > usedLeftPeak.i; i--) {
          const distFromMid = pMid.u - uBins[i];
          if (distFromMid < 1.8) continue;
          const bLum = totS[i] >= 6 ? lumSum[i] / totS[i] : 0;
          if (totS[i] >= 6 && bLum >= Math.max(90, colL.meanLum + 42) && cov[i] < 0.20) {
            shoulderCnt++;
            if (shoulderCnt >= 4) {
              paveLeftU = uBins[Math.min(pMid.i - 2, i + 4)];
              usedLeftPeak = null;
              break;
            }
          } else {
            shoulderCnt = 0;
          }
        }
      }
      let usedRightPeak = rightPeak;
      let paveRightU = pMid.u + halfSpanR;
      if (usedRightPeak) {
        const oppSpan = usedLeftPeak ? pMid.u - usedLeftPeak.u : defaultHalf;
        const bermR = evaluateOuterAsphaltHomogeneity(
          pMid.i,
          usedRightPeak.i,
          colR,
          spanInteriorStats(pMid.i, Math.min(nu - 1, pMid.i + 10)),
          oppSpan
        );
        if (bermR.isBerm) {
          paveRightU = bermR.clippedBoundU;
          usedRightPeak = null;
        }
      }
      if (!usedRightPeak) {
        let lowCnt = 0;
        for (let i = pMid.i + 2; i < nu; i++) {
          const distFromMid = uBins[i] - pMid.u;
          if (distFromMid > defaultHalf) {
            paveRightU = pMid.u + defaultHalf;
            break;
          }
          const bLum = totS[i] >= 6 ? lumSum[i] / totS[i] : 0;
          const effPavI = vehDashedR && farTotS[i] >= 10 ? Math.max(pav[i], farPav[i]) : pav[i];
          const isPaleDirtEdge =
            !isConcreteRoad &&
            distFromMid >= 1.8 &&
            colR.meanLum <= 82 &&
            bLum >= Math.max(colR.meanLum <= 76 ? 86 : 102, colR.meanLum + 24) &&
            cov[i] < 0.25;
          if (totS[i] >= 6 && (effPavI < 0.45 || (isPaleDirtEdge && !(vehDashedR && farPav[i] >= 0.62)))) {
            lowCnt++;
            if (lowCnt >= 2) {
              paveRightU = uBins[isPaleDirtEdge ? Math.max(pMid.i + 2, i - 2) : i - 1];
              break;
            }
          } else {
            lowCnt = 0;
          }
        }
      } else if (!isConcreteRoad && colR.meanLum <= 68 && usedRightPeak.u - pMid.u >= 3.4) {
        let shoulderCnt = 0;
        for (let i = pMid.i + 2; i < usedRightPeak.i; i++) {
          const distFromMid = uBins[i] - pMid.u;
          if (distFromMid < 1.8) continue;
          const bLum = totS[i] >= 6 ? lumSum[i] / totS[i] : 0;
          if (totS[i] >= 6 && bLum >= Math.max(90, colR.meanLum + 42) && cov[i] < 0.20) {
            shoulderCnt++;
            if (shoulderCnt >= 4) {
              paveRightU = uBins[Math.max(pMid.i + 2, i - 4)];
              usedRightPeak = null;
              break;
            }
          } else {
            shoulderCnt = 0;
          }
        }
      }

      const lb = Math.min(pMid.u - 2.0, paveLeftU);
      const rb = Math.max(pMid.u + 2.0, paveRightU);
      if (!matchesOsmCorridor(lb, rb, ux, uy, false)) continue;
      const effDashedSlab = (() => {
        if (!vehDashedL && !vehDashedR) return slabRoadRatio(lb, rb);
        let ok = 0, n = 0;
        for (let i = 0; i < nu; i++) {
          if (uBins[i] >= lb - 1e-6 && uBins[i] <= rb + 1e-6 && totS[i] >= 10) {
            let effP = pav[i];
            if (vehDashedL && uBins[i] < pMid.u && bestFarSideL.totArr[i] >= 5) {
              effP = Math.max(pav[i], bestFarSideL.pavArr[i]);
            } else if (vehDashedR && uBins[i] > pMid.u && bestFarSideR.totArr[i] >= 5) {
              effP = Math.max(pav[i], bestFarSideR.pavArr[i]);
            }
            ok += Math.min(1, effP + cov[i]);
            n++;
          }
        }
        return n > 0 ? ok / n : 0;
      })();
      if (effDashedSlab < 0.56) continue;

      const cornersDashed = !vehDashedL && !vehDashedR ? evaluateFourCorners(lb, rb) : { diagIntrusion: false, badCornersCount: 0, cornerPenalty: 0 };
      const sharpMidBonus = pMid.widthM <= 0.65 ? 0.12 : 0;
      const solidCenterBonus = !isDashed && pMid.cov >= 0.45 && pMid.runs === 1 ? 0.80 : 0;
      const dScore =
        pMid.cov * 1.4 +
        (isDashed ? 0.35 : 0) +
        solidCenterBonus +
        Math.min(2, pMid.runs) * 0.45 +
        (pavL + pavR) * 0.6 +
        (usedLeftPeak ? 0.2 : 0) +
        (usedRightPeak ? 0.2 : 0) +
        sharpMidBonus -
        cornersDashed.cornerPenalty -
        osmAnglePenalty;

      if (!bestDashed || dScore > bestDashed.score) {
        bestDashed = {
          pMid,
          leftPeak: usedLeftPeak,
          rightPeak: usedRightPeak,
          leftBoundU: lb,
          rightBoundU: rb,
          score: dScore,
        };
      }
    }

    if (bestDashed) {
      const { pMid, leftPeak, rightPeak, leftBoundU, rightBoundU, score } = bestDashed;
      const accepted = leftBoundU - 0.35 <= 0 && 0 <= rightBoundU + 0.35;
      const excessM = accepted ? 0 : 0 < leftBoundU ? Math.max(0.25, leftBoundU) : Math.max(0.25, -rightBoundU);
      const selectedPeaks = [leftPeak, pMid, rightPeak].filter((x): x is LinePeak => x !== null);
      const cornersDashedFinal = evaluateFourCorners(leftBoundU, rightBoundU);
      const residualTiltDeg = estimatePeaksResidualTiltDeg(selectedPeaks);
      const formattedPts = formatThreeLineRadarDots(
        rx,
        ry,
        z,
        sc,
        ux,
        uy,
        leftBoundU,
        pMid.u,
        rightBoundU,
        sliceHitCoords[pMid.i] ?? undefined,
        store,
        dotClipRadiusM,
        k2,
        radarPatch
      );
      const farEnd = computeFarEndMetrics(leftBoundU, rightBoundU, selectedPeaks);
      return {
        deg,
        ux,
        uy,
        vx,
        vy,
        curveQuadU: k2,
        suggestedCurveQuadU,
        pattern: 'dashed_center',
        leftBoundU,
        rightBoundU,
        crossWidthM: rightBoundU - leftBoundU,
        accepted,
        roadConfirmed: true,
        excessM,
        linePeaks: selectedPeaks,
        lineColors: uniqueColors(selectedPeaks),
        centerlinePts: formattedPts.length >= 3 ? formattedPts : sampleLineMarkerPts(selectedPeaks),
        peakCoords: selectedPeaks.flatMap((pk) => sliceHitCoords[pk.i] ?? []),
        hasLitRoadHalf: bandHasLitRoadHalf(leftBoundU, rightBoundU),
        hasAdjacentLitRoad: bandHasAdjacentLitRoad(leftBoundU, rightBoundU),
        hasWarmSunlitRoad: isWarmSunlitBandFrac(leftBoundU, rightBoundU),
        hasPe1sDesertRoad: isPe1sDesertBandFrac(leftBoundU, rightBoundU),
        residualTiltDeg,
        diagIntrusion: cornersDashedFinal.severeDiagIntrusion,
        badCornersCount: cornersDashedFinal.badCornersCount,
        ...farEnd,
        score: score + 10,
      };
    }

    const peakSum = rawPeaks.reduce((acc, pk) => acc + pk.cov, 0);
    return {
      deg,
      ux,
      uy,
      vx,
      vy,
      curveQuadU: k2,
      suggestedCurveQuadU,
      pattern: 'none',
      leftBoundU: -3.2,
      rightBoundU: 3.2,
      crossWidthM: 0,
      accepted: false,
      roadConfirmed: false,
      excessM: 3.5,
      linePeaks: rawPeaks,
      lineColors: uniqueColors(rawPeaks),
      centerlinePts: sampleLineMarkerPts(rawPeaks.slice(0, 3)),
      negFarPavFrac: 0,
      posFarPavFrac: 0,
      negFarStripeFrac: 0,
      posFarStripeFrac: 0,
      score: peakSum,
    };
  };

  const straightCache = new Map<number, AngleEval>();
  const evalStraightCached = (deg: number): AngleEval => {
    const normDeg = Number((((deg % 180) + 180) % 180).toFixed(2));
    const hit = straightCache.get(normDeg);
    if (hit) return hit;
    const ev = evaluateAngle(normDeg, 0);
    straightCache.set(normDeg, ev);
    return ev;
  };

  let bestEval: AngleEval | null = null;
  let secondaryCoarseCandidate: AngleEval | null = null;
  const evalPool: AngleEval[] = [];
  const runFinePolish05 = () => {
    if (!bestEval || bestEval.pattern === 'none') return;
    const tested = new Set<number>([Number(bestEval.deg.toFixed(2))]);
    const evalFine = (targetDeg: number) => {
      const normDeg = Number((((targetDeg % 180) + 180) % 180).toFixed(2));
      if (tested.has(normDeg)) return;
      tested.add(normDeg);
      const ev = evalStraightCached(normDeg);
      if (ev.pattern !== 'none' && ev.roadConfirmed) evalPool.push(ev);
      if (!bestEval || ev.score > bestEval.score) bestEval = ev;
    };
    const tilt = bestEval.residualTiltDeg ?? 0;
    if (Math.abs(tilt) >= 0.7 && Math.abs(tilt) <= 13) {
      const slopeDeg = bestEval.deg + tilt;
      for (const d of [-1, -0.5, 0, 0.5, 1]) {
        evalFine(slopeDeg + d);
      }
    }
    const anchorAfterSlope = bestEval.deg;
    for (const d of [-1.5, -1, -0.5, 0.5, 1, 1.5]) {
      evalFine(anchorAfterSlope + d);
    }
  };

  let coarseCandidatesForCurve: AngleEval[] = [];
  if (osmHint) {
    const baseDeg = ((Math.atan2(osmHint.uy, osmHint.ux) * 180) / Math.PI + 360) % 180;
    const offsets = osmHint.branchLocked
      ? [-10, -5, 0, 5, 10]
      : [-22, -15, -10, -5, 0, 5, 10, 15, 22];
    for (const d of offsets) {
      const ev = evalStraightCached(baseDeg + d);
      if (ev.pattern !== 'none' && ev.roadConfirmed) evalPool.push(ev);
      if (!bestEval || ev.score > bestEval.score) bestEval = ev;
    }
    const anchorDeg = bestEval ? bestEval.deg : baseDeg;
    const fineOffsets = !bestEval || bestEval.pattern === 'none' ? [-4, -3, -2, -1.5, -1, -0.5, 0.5, 1, 1.5, 2, 3, 4] : [-2, 2];
    const fineBase = !bestEval || bestEval.pattern === 'none' ? baseDeg : anchorDeg;
    for (const d of fineOffsets) {
      const ev = evalStraightCached(fineBase + d);
      if (ev.pattern !== 'none' && ev.roadConfirmed) evalPool.push(ev);
      if (!bestEval || ev.score > bestEval.score) bestEval = ev;
    }
    runFinePolish05();
    if (bestEval) coarseCandidatesForCurve = [bestEval];
  } else {
    // Only run full 180° scan when no OSM reference road orientation exists
    const coarse: AngleEval[] = [];
    for (let deg = 0; deg < 180; deg += 10) {
      const ev = evalStraightCached(deg);
      coarse.push(ev);
      if (ev.pattern !== 'none' && ev.roadConfirmed) evalPool.push(ev);
    }
    coarse.sort((a, b) => b.score - a.score);
    bestEval = coarse[0];
    coarseCandidatesForCurve = coarse.slice(0, 3);
    const topCoarse = coarse.slice(0, 4);
    for (const c of topCoarse) {
      for (const d of [-4, 4]) {
        const ev = evalStraightCached(c.deg + d);
        if (ev.pattern !== 'none' && ev.roadConfirmed) evalPool.push(ev);
        if (!bestEval || ev.score > bestEval.score) bestEval = ev;
      }
    }
    const anchorDeg = bestEval.deg;
    for (const d of [-2, 2]) {
      const ev = evalStraightCached(anchorDeg + d);
      if (ev.pattern !== 'none' && ev.roadConfirmed) evalPool.push(ev);
      if (!bestEval || ev.score > bestEval.score) bestEval = ev;
    }
    runFinePolish05();
    // Check if an unmapped visual Y-fork / roundabout arm (>= 28° away) also confirmed real markings outside primary corridor
    const bestDeg = bestEval.deg;
    for (const c of coarse) {
      const diff = Math.min(Math.abs(c.deg - bestDeg), 180 - Math.abs(c.deg - bestDeg));
      if (diff >= 28 && c.roadConfirmed && c.pattern !== 'none') {
        let refined = c;
        for (const d of [-4, 4]) {
          const ev = evalStraightCached(c.deg + d);
          if (ev.roadConfirmed && ev.score > refined.score) refined = ev;
        }
        if (refined.pattern === '2_lines' || refined.crossWidthM > 8.5) continue;
        const strongMarkPeaks = refined.linePeaks.filter(
          (pk) => pk.cov >= 0.30 && pk.pav >= 0.56 && pk.stripeLum >= 136
        );
        if (strongMarkPeaks.length < 2) continue;
        const hits = refined.peakCoords ?? [];
        let outsideHits = 0;
        let outsidePaintHits = 0;
        for (let i = 0; i < hits.length; i++) {
          const uPrim = (hits[i].fx - rx) * sc * bestEval.ux + (hits[i].fy - ry) * sc * bestEval.uy;
          if (uPrim < bestEval.leftBoundU - 0.9 || uPrim > bestEval.rightBoundU + 0.9) {
            outsideHits++;
            const pIdx = ensurePatchPixel(radarPatch, hits[i].fx, hits[i].fy);
            if (pIdx >= 0) {
              if ((radarPatch.flags[pIdx] & FLAG_MARKING) !== 0 || (radarPatch.lum[pIdx] >= 138 && radarPatch.rb[pIdx] <= 16)) {
                outsidePaintHits++;
              }
            } else if (pIdx === -2) {
              const rgb = sampleFromStore(store, z, hits[i].fx, hits[i].fy);
              if (rgb) {
                const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
                const rb = rgb[0] - rgb[2];
                if (isRoadMarkingPixel(rgb[0], rgb[1], rgb[2]) || (lum >= 138 && rb <= 16)) {
                  outsidePaintHits++;
                }
              }
            }
          }
        }
        if (
          hits.length >= 8 &&
          outsideHits >= 4 &&
          outsidePaintHits >= 4 &&
          outsideHits / hits.length >= 0.30 &&
          refined.linePeaks.some((pk) => pk.cov >= 0.35)
        ) {
          secondaryCoarseCandidate = refined;
          break;
        }
      }
    }
  }

  // Curved road detection & bilateral confirmation gate: follow curved lines without overshooting straight roads
  const bestStraightEval = bestEval!;
  const isCurvedConfirmed = (ev: AngleEval): boolean => {
    if (Math.abs(ev.curveQuadU) < 0.002 || ev.pattern === 'none' || !ev.roadConfirmed) return false;
    if (osmHint && Math.abs(osmHint.curveQuadU ?? 0) < 0.0025 && !ev.accepted) return false;
    const negP = ev.negFarPavFrac ?? 0;
    const posP = ev.posFarPavFrac ?? 0;
    if (Math.min(negP, posP) < 0.50 || (negP + posP) * 0.5 < 0.58) return false;
    const baseSameDeg = evalStraightCached(ev.deg);
    const baseNegP = baseSameDeg.negFarPavFrac ?? 0;
    const basePosP = baseSameDeg.posFarPavFrac ?? 0;
    if (negP < baseNegP - 0.05 || posP < basePosP - 0.05) return false;
    if ((ev.badCornersCount ?? 0) > (baseSameDeg.badCornersCount ?? 0)) return false;

    const negS = ev.negFarStripeFrac ?? 0;
    const posS = ev.posFarStripeFrac ?? 0;
    const baseNegS = baseSameDeg.negFarStripeFrac ?? 0;
    const basePosS = baseSameDeg.posFarStripeFrac ?? 0;
    const pavGain = (negP + posP - baseNegP - basePosP) * 0.5;
    const stripeGain = negS + posS - (baseNegS + basePosS);
    const cornersImproved = (ev.badCornersCount ?? 0) < (baseSameDeg.badCornersCount ?? 0);
    const bothEndsStruck = negS >= 0.5 && posS >= 0.5 && negS + posS >= baseNegS + basePosS - 0.01;
    const clearlyImprovedVsSameDeg =
      baseSameDeg.pattern === 'none' ||
      pavGain >= 0.04 ||
      stripeGain >= 0.15 ||
      cornersImproved ||
      (ev.score >= baseSameDeg.score + 0.35 && bothEndsStruck);
    if (!clearlyImprovedVsSameDeg) return false;
    if (bestStraightEval.pattern === 'none' && !ev.accepted && !(negS >= 0.5 && posS >= 0.5 && Math.min(negP, posP) >= 0.60)) {
      return false;
    }

    if (bestStraightEval.pattern !== 'none' && bestStraightEval.roadConfirmed) {
      const sNegP = bestStraightEval.negFarPavFrac ?? 0;
      const sPosP = bestStraightEval.posFarPavFrac ?? 0;
      const sMeanP = (sNegP + sPosP) * 0.5;
      const sNegS = bestStraightEval.negFarStripeFrac ?? 0;
      const sPosS = bestStraightEval.posFarStripeFrac ?? 0;
      const sCorners = bestStraightEval.badCornersCount ?? 0;
      const curMeanP = (negP + posP) * 0.5;
      const cornersBetterThanStraight = (ev.badCornersCount ?? 0) < sCorners;
      const pavImprovedVsStraight =
        curMeanP >= sMeanP + 0.03 && Math.min(negP, posP) >= Math.min(sNegP, sPosP) - 0.03;
      const stripeImprovedVsStraight =
        negS + posS >= sNegS + sPosS + 0.15 &&
        Math.min(negS, posS) >= 0.5 &&
        curMeanP >= sMeanP - 0.02;
      if ((ev.badCornersCount ?? 0) > sCorners) return false;
      if (!cornersBetterThanStraight && !pavImprovedVsStraight && !stripeImprovedVsStraight) {
        return false;
      }
      if (bestStraightEval.accepted && !ev.accepted && ev.score <= bestStraightEval.score + 1.5) return false;
      if (ev.score <= bestStraightEval.score + 0.25) return false;
    }
    return true;
  };

  {
    const testedCurvePairs: Array<{ deg: number; k2: number }> = [];
    let bestCurvedEval: AngleEval | null = null;
    const evalCurvePair = (rawDeg: number, rawK2: number, wrapSignFromRef: boolean = false) => {
      const k2Adj = wrapSignFromRef && (rawDeg < 0 || rawDeg >= 180) ? -rawK2 : rawK2;
      const k2Clamped = Number(Math.max(-0.055, Math.min(0.055, k2Adj)).toFixed(4));
      if (Math.abs(k2Clamped) < 0.002) return;
      const normDeg = Number((((rawDeg % 180) + 180) % 180).toFixed(2));
      if (
        testedCurvePairs.some(
          (p) =>
            Math.min(Math.abs(p.deg - normDeg), 180 - Math.abs(p.deg - normDeg)) < 0.45 &&
            Math.abs(p.k2 - k2Clamped) < 0.0025
        )
      ) {
        return;
      }
      testedCurvePairs.push({ deg: normDeg, k2: k2Clamped });
      const ev = evaluateAngle(normDeg, k2Clamped);
      if (ev.pattern !== 'none' && ev.roadConfirmed && isCurvedConfirmed(ev)) {
        evalPool.push(ev);
        if (!bestCurvedEval || ev.score > bestCurvedEval.score) {
          bestCurvedEval = ev;
        }
      }
    };

    const alignOsmCurve = (deg: number, osmK2: number): number => {
      const th = (deg * Math.PI) / 180;
      const dot = Math.cos(th) * osmHint!.ux + Math.sin(th) * osmHint!.uy;
      return dot >= 0 ? osmK2 : -osmK2;
    };

    if (osmHint?.curveQuadU && Math.abs(osmHint.curveQuadU) >= 0.0025) {
      evalCurvePair(bestStraightEval.deg, alignOsmCurve(bestStraightEval.deg, osmHint.curveQuadU));
      const baseOsmDeg = ((Math.atan2(osmHint.uy, osmHint.ux) * 180) / Math.PI + 360) % 180;
      evalCurvePair(baseOsmDeg, alignOsmCurve(baseOsmDeg, osmHint.curveQuadU));
    }

    if (Math.abs(bestStraightEval.suggestedCurveQuadU) >= 0.0025) {
      evalCurvePair(bestStraightEval.deg, bestStraightEval.suggestedCurveQuadU);
    }

    const osmStraightNone =
      Boolean(osmHint && Math.abs(osmHint.curveQuadU ?? 0) < 0.0025 && bestStraightEval.pattern === 'none');
    const needVisualCurveSweep =
      !bestCurvedEval &&
      !osmStraightNone &&
      (bestStraightEval.pattern === 'none' ||
        (bestStraightEval.badCornersCount ?? 0) >= 1 ||
        Math.min(bestStraightEval.negFarPavFrac ?? 0, bestStraightEval.posFarPavFrac ?? 0) < 0.72 ||
        Math.abs(bestStraightEval.suggestedCurveQuadU) >= 0.0025 ||
        Boolean(osmHint?.curveQuadU && Math.abs(osmHint.curveQuadU) >= 0.0025));

    if (needVisualCurveSweep) {
      const k2ProbeGrid = [-0.036, -0.024, -0.015, 0.015, 0.024, 0.036];
      const probeRoots: number[] = [];
      const pushRoot = (d: number) => {
        const nd = Number((((d % 180) + 180) % 180).toFixed(2));
        if (!probeRoots.some((x) => Math.min(Math.abs(x - nd), 180 - Math.abs(x - nd)) < 3.5)) {
          probeRoots.push(nd);
        }
      };
      if (bestStraightEval.pattern !== 'none') {
        pushRoot(bestStraightEval.deg);
        for (const dOff of [-8, 8, -16, 16]) {
          pushRoot(bestStraightEval.deg + dOff);
        }
      } else {
        for (const c of coarseCandidatesForCurve) {
          pushRoot(c.deg);
        }
      }
      for (const rootDeg of probeRoots) {
        for (const k2Probe of k2ProbeGrid) {
          evalCurvePair(rootDeg, k2Probe);
        }
      }
    }

    if (bestCurvedEval) {
      const seed = bestCurvedEval as AngleEval;
      for (const d of [-3, -1.5, -0.5, 0.5, 1.5, 3]) {
        evalCurvePair(seed.deg + d, seed.curveQuadU, true);
      }
      const afterAngle = bestCurvedEval as AngleEval;
      if (afterAngle.residualTiltDeg && Math.abs(afterAngle.residualTiltDeg) >= 0.7 && Math.abs(afterAngle.residualTiltDeg) <= 13) {
        for (const d of [-1, 0, 1]) {
          evalCurvePair(afterAngle.deg + afterAngle.residualTiltDeg + d, afterAngle.curveQuadU, true);
        }
      }
      const afterTilt = bestCurvedEval as AngleEval;
      for (const dk of [-0.009, -0.005, 0.005, 0.009]) {
        evalCurvePair(afterTilt.deg, afterTilt.curveQuadU + dk);
      }
      if (isCurvedConfirmed(bestCurvedEval)) {
        bestEval = bestCurvedEval;
      }
    }
  }

  const finalizeAngleEval = (ev: AngleEval, allowPaint: boolean, primaryHasLitRoad: boolean = false): CircularRadarOutput => {
    const hasMarkings = ev.pattern === '3_lines' || ev.pattern === '2_lines' || ev.pattern === 'dashed_center';

    // Step 3: Confirm drawn radar polygon sits over paved road on the satellite imagery
    // If the drop tip is outside the detected lines, verify the detected road strip itself (centered between leftBoundU & rightBoundU)
    const roadCenterShiftU = ev.accepted ? 0 : (ev.leftBoundU + ev.rightBoundU) * 0.5;
    const checkRx = rx + (ev.ux * roadCenterShiftU) / sc;
    const checkRy = ry + (ev.uy * roadCenterShiftU) / sc;
    const roadPoly = buildClampedPolarPolygon(
      checkRx,
      checkRy,
      z,
      sc,
      ev.ux,
      ev.uy,
      ev.leftBoundU - roadCenterShiftU,
      ev.rightBoundU - roadCenterShiftU,
      MAX_RAD_M,
      true,
      store,
      ev.curveQuadU,
      radarPatch
    );
    const allowWarmSunlitBand =
      isConcreteRoad ||
      (ev.pattern === '3_lines' && ev.crossWidthM <= 11.5) ||
      (Boolean(ev.hasWarmSunlitRoad) && ev.crossWidthM <= 11.5);
    const allowPe1sDesertBand = allowPe1sDesert && Boolean(ev.hasPe1sDesertRoad) && ev.crossWidthM <= 11.5;
    const polyConfirm = hasMarkings
      ? confirmPolygonOnRoad(
          store,
          z,
          checkRx,
          checkRy,
          sc,
          roadPoly.smoothR,
          isConcreteRoad,
          {
            ux: ev.ux,
            uy: ev.uy,
            curveQuadU: ev.curveQuadU,
            linePeaksU: ev.linePeaks.map((pk) => pk.u - roadCenterShiftU),
          },
          allowWarmSunlitBand,
          radarPatch,
          allowPe1sDesertBand
        )
      : { confirmed: false, roadFrac: 0 };
    let tipEarthReject = false;
    if (hasMarkings && ev.accepted) {
      let tipSamples = 0;
      let tipEarth = 0;
      let tipBlackShadow = 0;
      let tipCliffShadow = 0;
      let tipRough = 0;
      let tipNonPaint = 0;
      const radPx = Math.max(2, Math.round(1.1 / sc));
      for (let dy = -radPx; dy <= radPx; dy += 2) {
        for (let dx = -radPx; dx <= radPx; dx += 2) {
          const pIdx = ensurePatchPixel(radarPatch, rx + dx, ry + dy);
          let tr: number, tg: number, tb: number, tLum: number, trb: number, tChr: number;
          let tFoliage: boolean, tDarkSepia: boolean, tCoolSunlit: boolean, tCoolWhite: boolean, tWarmSunlit: boolean, tMark: boolean;
          let tPe1sDesert: boolean, tPe1sMark: boolean;
          if (pIdx >= 0) {
            tr = radarPatch.rArr[pIdx];
            tg = radarPatch.gArr[pIdx];
            tb = radarPatch.bArr[pIdx];
            tLum = radarPatch.lum[pIdx];
            trb = radarPatch.rb[pIdx];
            tChr = radarPatch.chr[pIdx];
            const fl = radarPatch.flags[pIdx];
            tFoliage = (fl & FLAG_FOLIAGE) !== 0;
            tDarkSepia = (fl & FLAG_DARK_SEPIA) !== 0;
            tCoolSunlit = (fl & FLAG_COOL_SUNLIT) !== 0;
            tCoolWhite = (fl & FLAG_COOL_WHITE) !== 0;
            tWarmSunlit = (fl & FLAG_WARM_SUNLIT) !== 0;
            tMark = (fl & FLAG_MARKING) !== 0;
            tPe1sDesert = allowPe1sDesertBand && (fl & FLAG_PE1S_DESERT) !== 0;
            tPe1sMark = allowPe1sDesertBand && (fl & FLAG_PE1S_MARKING) !== 0;
          } else if (pIdx === -2) {
            const tRgb = sampleFromStore(store, z, rx + dx, ry + dy);
            if (!tRgb) continue;
            tr = tRgb[0]; tg = tRgb[1]; tb = tRgb[2];
            tLum = 0.299 * tr + 0.587 * tg + 0.114 * tb;
            trb = tr - tb;
            tChr = Math.max(tr, tg, tb) - Math.min(tr, tg, tb);
            tFoliage = isGreenFoliage(tr, tg, tb) || isMurkyRiverWater(tr, tg, tb);
            tDarkSepia = isDarkSepiaAsphaltColor(tLum, trb);
            tCoolSunlit = isCoolSunlitAsphaltColor(tLum, trb);
            tCoolWhite = isCoolBlueCastWhite(tr, tg, tb);
            tWarmSunlit = isWarmSunlitPavementColor(tLum, trb, tChr);
            tMark = isRoadMarkingPixel(tr, tg, tb);
            tPe1sDesert = allowPe1sDesertBand && isPe1sDesertAsphaltColor(tLum, trb, tChr);
            tPe1sMark = allowPe1sDesertBand && isPe1sDesertMarkingColor(tr, tg, tb);
          } else {
            continue;
          }
          const isYel = trb >= 26 && tg - tb >= 20 && tg - tb >= Math.max(20, (tr - tg) * 1.6);
          const isWhitePaint = (tChr <= 46 || tCoolWhite) && trb <= 18 && tLum >= 165;
          const isWarmSunlitTip =
            allowWarmSunlitBand &&
            (tWarmSunlit ||
              (tLum >= 82 && tLum <= 145 && trb <= (tLum <= 122 ? 29.5 : 25.5) && tChr <= 38));
          const isPaleSand = !isConcreteRoad && !isYel && !isWhitePaint && !tCoolSunlit && tLum >= 170 && trb <= 12;
          tipSamples++;
          if (tLum <= 42 && trb <= 12 && !isWhitePaint && !isYel && !tFoliage) {
            tipBlackShadow++;
          }
          if (tLum <= 54 && trb <= 12 && !isWhitePaint && !isYel && !tFoliage) {
            tipCliffShadow++;
          }
          if (
            tFoliage ||
            isPaleSand ||
            (!isYel &&
              !tDarkSepia &&
              !isWarmSunlitTip &&
              !tPe1sDesert &&
              !tPe1sMark &&
              !(isConcreteRoad && trb <= 22) &&
              !isWhitePaint &&
              (trb >= 12 || (tLum >= 95 && trb >= 7.0)))
          ) {
            tipEarth++;
          }
          if (!tMark && !tPe1sMark) {
            const isSepiaStripeRgb = (sr: number, sg: number, sb: number): boolean => {
              const sLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
              const sRb = sr - sb;
              const sChr = Math.max(sr, sg, sb) - Math.min(sr, sg, sb);
              return sLum >= 108 && sChr <= 38 && sRb >= 18 && sRb <= 30 && sr - sg <= (sg - sb) * 1.15 + 6;
            };
            const idxX = ensurePatchPixel(radarPatch, rx + dx + 2, ry + dy);
            let lX = tLum;
            let rbX = trb;
            let nXMark = false;
            let nXSepiaMark = false;
            if (idxX >= 0) {
              lX = radarPatch.lum[idxX];
              rbX = radarPatch.rb[idxX];
              nXMark = (radarPatch.flags[idxX] & FLAG_MARKING) !== 0;
              nXSepiaMark = isSepiaStripeRgb(radarPatch.rArr[idxX], radarPatch.gArr[idxX], radarPatch.bArr[idxX]);
            } else if (idxX === -2) {
              const nX = sampleFromStore(store, z, rx + dx + 2, ry + dy);
              if (nX) {
                lX = 0.299 * nX[0] + 0.587 * nX[1] + 0.114 * nX[2];
                rbX = nX[0] - nX[2];
                nXMark = isRoadMarkingPixel(nX[0], nX[1], nX[2]);
                nXSepiaMark = isSepiaStripeRgb(nX[0], nX[1], nX[2]);
              }
            }
            const idxY = ensurePatchPixel(radarPatch, rx + dx, ry + dy + 2);
            let lY = tLum;
            let rbY = trb;
            let nYMark = false;
            let nYSepiaMark = false;
            if (idxY >= 0) {
              lY = radarPatch.lum[idxY];
              rbY = radarPatch.rb[idxY];
              nYMark = (radarPatch.flags[idxY] & FLAG_MARKING) !== 0;
              nYSepiaMark = isSepiaStripeRgb(radarPatch.rArr[idxY], radarPatch.gArr[idxY], radarPatch.bArr[idxY]);
            } else if (idxY === -2) {
              const nY = sampleFromStore(store, z, rx + dx, ry + dy + 2);
              if (nY) {
                lY = 0.299 * nY[0] + 0.587 * nY[1] + 0.114 * nY[2];
                rbY = nY[0] - nY[2];
                nYMark = isRoadMarkingPixel(nY[0], nY[1], nY[2]);
                nYSepiaMark = isSepiaStripeRgb(nY[0], nY[1], nY[2]);
              }
            }
            const lBase = patchSampleLumBilinear(store, z, radarPatch, rx + dx + 0.5, ry + dy + 0.5) ?? tLum;
            const lV1 = patchSampleLumBilinear(store, z, radarPatch, rx + dx + 0.5 + ev.vx * 1.5, ry + dy + 0.5 + ev.vy * 1.5) ?? lBase;
            const lV2 = patchSampleLumBilinear(store, z, radarPatch, rx + dx + 0.5 - ev.vx * 1.5, ry + dy + 0.5 - ev.vy * 1.5) ?? lBase;
            const alongSmoothAsphalt =
              Math.max(Math.abs(lBase - lV1), Math.abs(lBase - lV2)) <= (tDarkSepia && trb >= 17 && tLum <= 85 ? 8.5 : 7.5) &&
              !isPaleSand &&
              (trb <= 14 || tDarkSepia || isWarmSunlitTip || tPe1sDesert || (isConcreteRoad && trb <= 22)) &&
              !tFoliage;
            const sepiaUniformChromaGrain =
              polyConfirm.confirmed &&
              ev.pattern === '3_lines' &&
              0 >= ev.leftBoundU + 0.8 &&
              0 <= ev.rightBoundU - 0.8 &&
              tDarkSepia &&
              trb >= 17 &&
              trb <= 27 &&
              tLum >= 25 &&
              tLum <= 85 &&
              !tFoliage &&
              !isPaleSand &&
              lX >= 25 &&
              lX <= 85 &&
              lY >= 25 &&
              lY <= 85 &&
              Math.abs(trb - rbX) <= 4.5 &&
              Math.abs(trb - rbY) <= 4.5;
            const uSampleM = (dx * ev.ux + dy * ev.uy) * sc;
            const uXSampleM = ((dx + 2) * ev.ux + dy * ev.uy) * sc;
            const uYSampleM = (dx * ev.ux + (dy + 2) * ev.uy) * sc;
            const nearConfirmedStripe =
              !isPaleSand &&
              !tFoliage &&
              ((tChr <= 46 && trb <= 34) ||
                (tLum >= 115 && trb <= 58 && tChr <= 58 && tr - tg <= (tg - tb) * 1.15 + 6)) &&
              ev.linePeaks.some((pk) => Math.abs(uSampleM - pk.u) <= 0.72);
            const xJumpOk =
              tDarkSepia &&
              trb >= 17 &&
              !tFoliage &&
              !isPaleSand &&
              nXSepiaMark &&
              ev.linePeaks.some((pk) => Math.abs(uXSampleM - pk.u) <= 0.72);
            const yJumpOk =
              tDarkSepia &&
              trb >= 17 &&
              !tFoliage &&
              !isPaleSand &&
              nYSepiaMark &&
              ev.linePeaks.some((pk) => Math.abs(uYSampleM - pk.u) <= 0.72);
            if (!nXMark && !nYMark && !nearConfirmedStripe) {
              tipNonPaint++;
              const xJump = xJumpOk ? 0 : Math.abs(tLum - lX);
              const yJump = yJumpOk ? 0 : Math.abs(tLum - lY);
              if (!alongSmoothAsphalt && !sepiaUniformChromaGrain && Math.max(xJump, yJump) > 11.8) {
                tipRough++;
              }
            }
          }
        }
      }
      const litFlankActive = Boolean(ev.hasLitRoadHalf) || primaryHasLitRoad;
      const adjLitOutside = Boolean(ev.hasAdjacentLitRoad);
      // Check if roughness/warm-cab at the tip comes from a localized vehicle sitting inside a longitudinally smooth paved lane
      let isVehicleOnPavedLane = false;
      const tipShadowAnomaly =
        (tipSamples >= 4 &&
          tipBlackShadow / tipSamples >= 0.60 &&
          (litFlankActive || 0 <= ev.leftBoundU + 0.25 || 0 >= ev.rightBoundU - 0.25)) ||
        (tipSamples >= 4 && tipBlackShadow / tipSamples >= 0.54 && litFlankActive) ||
        (tipSamples >= 4 &&
          tipCliffShadow / tipSamples >= 0.60 &&
          litFlankActive &&
          (0 <= ev.leftBoundU + 1.1 || 0 >= ev.rightBoundU - 1.1 || adjLitOutside)) ||
        (tipSamples >= 4 &&
          tipBlackShadow / tipSamples >= 0.45 &&
          tipCliffShadow / tipSamples >= 0.50 &&
          litFlankActive &&
          (ev.crossWidthM >= 9.5 || 0 <= ev.leftBoundU + 1.1 || 0 >= ev.rightBoundU - 1.1));
      if (
        polyConfirm.confirmed &&
        tipSamples >= 4 &&
        !tipShadowAnomaly &&
        0 >= ev.leftBoundU + 0.85 &&
        0 <= ev.rightBoundU - 0.85
      ) {
        let laneAheadBehindTot = 0;
        let laneAheadBehindSmooth = 0;
        let farEndTot = 0;
        let farEndSmooth = 0;
        let aheadTot = 0;
        let aheadSmooth = 0;
        let behindTot = 0;
        let behindSmooth = 0;
        const allowWarmTipBypass = tipEarth / tipSamples < 0.48;
        const wellInsideCarriageway = 0 >= ev.leftBoundU + 1.05 && 0 <= ev.rightBoundU - 1.05;
        const vList = wellInsideCarriageway
          ? [-16.0, -13.5, -11.0, -9.5, -8.2, -6.5, 6.5, 8.2, 9.5, 11.0, 13.5, 16.0]
          : [-11.0, -9.5, -8.2, -6.5, 6.5, 8.2, 9.5, 11.0];
        for (const vOff of vList) {
          const curveUOff = evalCurveOffset(ev.curveQuadU, vOff);
          for (const uOff of [-0.7, 0, 0.7]) {
            const uSample = uOff + curveUOff;
            const sx = rx + (ev.ux * uSample + ev.vx * vOff) / sc;
            const sy = ry + (ev.uy * uSample + ev.vy * vOff) / sc;
            const pIdx = ensurePatchPixel(radarPatch, sx, sy);
            let sLum: number, sRb: number, sChr: number, sFol: boolean, sDarkSepia: boolean, sWarmP: boolean, sCool: boolean, sMark: boolean;
            let sPe1sDesert: boolean, sPe1sMark: boolean;
            if (pIdx >= 0) {
              sLum = radarPatch.lum[pIdx];
              sRb = radarPatch.rb[pIdx];
              sChr = radarPatch.chr[pIdx];
              const fl = radarPatch.flags[pIdx];
              sFol = (fl & FLAG_FOLIAGE) !== 0;
              sDarkSepia = (fl & FLAG_DARK_SEPIA) !== 0;
              sWarmP = (fl & FLAG_WARM_SUNLIT) !== 0;
              sCool = (fl & FLAG_COOL_SUNLIT) !== 0;
              sMark = (fl & FLAG_MARKING) !== 0;
              sPe1sDesert = allowPe1sDesertBand && (fl & FLAG_PE1S_DESERT) !== 0;
              sPe1sMark = allowPe1sDesertBand && (fl & FLAG_PE1S_MARKING) !== 0;
            } else if (pIdx === -2) {
              const sRgb = sampleFromStore(store, z, sx, sy);
              if (!sRgb) continue;
              const [sr, sg, sb] = sRgb;
              sLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
              sRb = sr - sb;
              sChr = Math.max(sr, sg, sb) - Math.min(sr, sg, sb);
              sFol = isGreenFoliage(sr, sg, sb) || isMurkyRiverWater(sr, sg, sb);
              sDarkSepia = isDarkSepiaAsphaltColor(sLum, sRb);
              sWarmP = isWarmSunlitPavementColor(sLum, sRb, sChr);
              sCool = isCoolSunlitAsphaltColor(sLum, sRb);
              sMark = isRoadMarkingPixel(sr, sg, sb);
              sPe1sDesert = allowPe1sDesertBand && isPe1sDesertAsphaltColor(sLum, sRb, sChr);
              sPe1sMark = allowPe1sDesertBand && isPe1sDesertMarkingColor(sr, sg, sb);
            } else {
              continue;
            }
            if (sFol) {
              laneAheadBehindTot++;
              if (Math.abs(vOff) >= 8.2) farEndTot++;
              if (vOff > 0) aheadTot++;
              else behindTot++;
              continue;
            }
            const sWarm =
              allowWarmSunlitBand &&
              (sWarmP ||
                (sLum >= 82 && sLum <= 145 && sRb <= (sLum <= 122 ? 29.5 : 25.5) && sChr <= 38));
            const lNVRaw = patchSampleLum(store, z, radarPatch, sx + ev.vx * 1.4, sy + ev.vy * 1.4);
            const lNV = lNVRaw >= 0 ? lNVRaw : sLum;
            const isSmoothSample =
              sMark ||
              sPe1sMark ||
              (Math.abs(sLum - lNV) <= 8.5 &&
                (sDarkSepia || sWarm || sPe1sDesert || sCool || (isConcreteRoad && sRb <= 22) || (sRb < 12 && sLum <= 168)));
            laneAheadBehindTot++;
            if (isSmoothSample) laneAheadBehindSmooth++;
            if (Math.abs(vOff) >= 8.2) {
              farEndTot++;
              if (isSmoothSample) farEndSmooth++;
            }
            if (vOff > 0) {
              aheadTot++;
              if (isSmoothSample) aheadSmooth++;
            } else {
              behindTot++;
              if (isSmoothSample) behindSmooth++;
            }
          }
        }
        if (allowWarmTipBypass) {
          if (
            (laneAheadBehindTot >= 10 && laneAheadBehindSmooth / laneAheadBehindTot >= 0.62) ||
            (farEndTot >= 6 && farEndSmooth / farEndTot >= 0.67) ||
            (aheadTot >= 6 && aheadSmooth / aheadTot >= 0.78) ||
            (behindTot >= 6 && behindSmooth / behindTot >= 0.78)
          ) {
            isVehicleOnPavedLane = true;
          }
        } else if (
          wellInsideCarriageway &&
          aheadTot >= 6 &&
          behindTot >= 6 &&
          aheadSmooth / aheadTot >= 0.55 &&
          behindSmooth / behindTot >= 0.55 &&
          Math.max(aheadSmooth / aheadTot, behindSmooth / behindTot) >= 0.70
        ) {
          isVehicleOnPavedLane = true;
        }
      }
      if (
        (!isVehicleOnPavedLane && tipSamples >= 4 && tipEarth / tipSamples >= 0.75) ||
        tipShadowAnomaly ||
        (!isVehicleOnPavedLane && tipNonPaint >= 4 && tipRough / tipNonPaint >= 0.50)
      ) {
        tipEarthReject = true;
      }
    }
    const roadConfirmed =
      hasMarkings &&
      ev.roadConfirmed &&
      polyConfirm.confirmed &&
      !tipEarthReject &&
      !(hasMarkings && ev.diagIntrusion && !isConcreteRoad) &&
      ev.crossWidthM >= 2.2 &&
      ev.crossWidthM <= 15.0;
    const finalPattern: RadarPattern = roadConfirmed ? ev.pattern : 'none';
    const finalAccepted = roadConfirmed ? ev.accepted : false;
    const finalExcessM = roadConfirmed ? ev.excessM : 3.5;

    const limitsHit: string[] = [];
    if (finalPattern === '3_lines') limitsHit.push('3 líneas consecutivas');
    else if (finalPattern === '2_lines') limitsHit.push('2 líneas de vía');
    else if (finalPattern === 'dashed_center') limitsHit.push('línea media discontinua');

    const polyRes = finalAccepted
      ? roadPoly
      : buildClampedPolarPolygon(
          rx,
          ry,
          z,
          sc,
          ev.ux,
          ev.uy,
          ev.leftBoundU,
          ev.rightBoundU,
          MAX_RAD_M,
          false,
          store,
          ev.curveQuadU,
          radarPatch
        );

    let paintPrimaryFn: ((ovrZ?: number, ovrRx?: number, ovrRy?: number, ovrSc?: number) => void) | undefined;
    if (finalAccepted || (osmHint?.branchLocked && roadConfirmed)) {
      const effMaxR = roadPoly.effectiveMaxR;
      const smoothRArr = roadPoly.smoothR;
      const pUx = ev.ux;
      const pUy = ev.uy;
      const pLeftU = ev.leftBoundU - roadCenterShiftU;
      const pRightU = ev.rightBoundU - roadCenterShiftU;
      const warmFlag = Boolean(ev.hasWarmSunlitRoad) && ev.crossWidthM <= 11.5;
      const pe1sFlag = allowPe1sDesertBand;
      const pK2 = ev.curveQuadU;
      paintPrimaryFn = (ovrZ?: number, ovrRx?: number, ovrRy?: number, ovrSc?: number) => {
        const pZ = ovrZ ?? paintZoom ?? z;
        const pSc = ovrSc ?? paintSc ?? sc;
        const pRx = (ovrRx ?? paintRx ?? rx) + (pUx * roadCenterShiftU) / pSc;
        const pRy = (ovrRy ?? paintRy ?? ry) + (pUy * roadCenterShiftU) / pSc;
        paintCircularRadarMask(
          pZ,
          pRx,
          pRy,
          pSc,
          effMaxR,
          smoothRArr,
          pUx,
          pUy,
          pLeftU,
          pRightU,
          colorCode,
          rawTileData,
          isConcreteRoad,
          warmFlag,
          pK2,
          pe1sFlag
        );
      };
      if (allowPaint) {
        paintPrimaryFn();
      }
    }

    const radar: SatRadarInfo = {
      polygon: polyRes.polygon,
      centerlinePts: roadConfirmed ? ev.centerlinePts : [],
      maxRadiusM: polyRes.effectiveMaxR,
      minEdgeM: polyRes.minEdgeM,
      crossWidthM: roadConfirmed ? ev.crossWidthM : 0,
      limitsHit,
      hasCenterline: roadConfirmed,
      accepted: finalAccepted,
      roadConfirmed,
      pattern: finalPattern,
      stepUsed: roadConfirmed ? 1 : undefined,
      lineCount:
        finalPattern === '3_lines'
          ? 3
          : finalPattern === '2_lines'
          ? 2
          : finalPattern === 'dashed_center'
          ? ev.linePeaks.length
          : 0,
      lineColors: ev.lineColors,
    };

    return {
      accepted: finalAccepted,
      excessM: finalExcessM,
      pattern: finalPattern,
      hasRoadMarkings: roadConfirmed,
      roadConfirmed,
      lineCount: radar.lineCount ?? 0,
      lineColors: ev.lineColors,
      radar,
      corridorPolygon: roadConfirmed ? roadPoly.polygon : undefined,
      tipRejectedOffRoad: hasMarkings && ev.accepted && tipEarthReject,
      tipRejectedVehicle: hasMarkings && ev.accepted && tipEarthReject && polyConfirm.confirmed && 0 >= ev.leftBoundU + 1.0 && 0 <= ev.rightBoundU - 1.0,
      paintMaskFn: paintPrimaryFn,
    };
  };

  let chosenEval = bestEval!;
  let primaryOut = finalizeAngleEval(chosenEval, false, Boolean(chosenEval.hasLitRoadHalf));
  if (!primaryOut.roadConfirmed && !primaryOut.tipRejectedOffRoad && evalPool.length > 1) {
    const osmDeg = osmHint ? ((Math.atan2(osmHint.uy, osmHint.ux) * 180) / Math.PI + 360) % 180 : null;
    const sortedPool = [...evalPool].sort((a, b) => {
      const aAcc = a.accepted ? 1 : 0;
      const bAcc = b.accepted ? 1 : 0;
      if (aAcc !== bAcc) return bAcc - aAcc;
      return b.score - a.score;
    });
    const testedCands: Array<{ deg: number; k2: number }> = [{ deg: chosenEval.deg, k2: chosenEval.curveQuadU }];
    for (const cand of sortedPool) {
      if (
        testedCands.some(
          (t) =>
            Math.min(Math.abs(cand.deg - t.deg), 180 - Math.abs(cand.deg - t.deg)) < 2 &&
            Math.abs(cand.curveQuadU - t.k2) < 0.008
        )
      ) {
        continue;
      }
      if (osmDeg !== null && !cand.accepted) {
        const diffOsm = Math.min(Math.abs(cand.deg - osmDeg), 180 - Math.abs(cand.deg - osmDeg));
        if (diffOsm > 12) continue;
      }
      testedCands.push({ deg: cand.deg, k2: cand.curveQuadU });
      const candOut = finalizeAngleEval(cand, false, Boolean(cand.hasLitRoadHalf));
      if (candOut.roadConfirmed && !candOut.tipRejectedOffRoad) {
        chosenEval = cand;
        primaryOut = candOut;
        break;
      }
      if (testedCands.length >= 10) break;
    }
  }
  if (paintMask && (primaryOut.accepted || (osmHint?.branchLocked && primaryOut.roadConfirmed))) {
    primaryOut.paintMaskFn?.();
  }
  if (secondaryCoarseCandidate) {
    const secDiff = Math.min(
      Math.abs(secondaryCoarseCandidate.deg - chosenEval.deg),
      180 - Math.abs(secondaryCoarseCandidate.deg - chosenEval.deg)
    );
    if (secDiff >= 28) {
      const secOut = finalizeAngleEval(secondaryCoarseCandidate, paintMask, Boolean(chosenEval.hasLitRoadHalf));
      if (secOut.roadConfirmed) {
        primaryOut.secondaryVisualOutput = secOut;
        if (secOut.paintMaskFn) {
          const prevPaint = primaryOut.paintMaskFn;
          const secPaint = secOut.paintMaskFn;
          primaryOut.paintMaskFn = (ovrZ, ovrRx, ovrRy, ovrSc) => {
            prevPaint?.(ovrZ, ovrRx, ovrRy, ovrSc);
            secPaint(ovrZ, ovrRx, ovrRy, ovrSc);
          };
        }
      }
    }
  }
  return primaryOut;
}

interface SatRibbonResult {
  ux: number;
  uy: number;
  leftBoundU: number;
  rightBoundU: number;
  curveQuadU: number;
  allowWarmSunlit: boolean;
  allowPe1sDesert?: boolean;
  score: number;
}

function findSatelliteRibbonAtAngle(
  store: Record<string, RawSatTile | undefined>,
  rx: number,
  ry: number,
  z: number,
  sc: number,
  ux: number,
  uy: number,
  expectedWidthM: number,
  osmCenterU?: number,
  isConcrete: boolean = false,
  maxDriftM: number = 9.5,
  ribbonPatch?: SatPatchCache,
  allowPe1sDesert: boolean = false
): SatRibbonResult | null {
  const vx = -uy;
  const vy = ux;
  const uList: number[] = [];
  for (let u = -14.0; u <= 14.0 + 1e-6; u += 0.35) uList.push(Number(u.toFixed(2)));
  const nu = uList.length;

  const vList: number[] = [];
  for (let v = -15.0; v <= 15.0 + 1e-6; v += 0.75) vList.push(Number(v.toFixed(2)));
  const nv = vList.length;

  const gridOk = new Uint8Array(nu * nv);
  const gridValid = new Uint8Array(nu * nv);
  const gridFol = new Uint8Array(nu * nv);
  const gridWarm = new Uint8Array(nu * nv);
  const gridPe1s = new Uint8Array(nu * nv);
  const gridLum = new Float32Array(nu * nv);
  const gridRb = new Float32Array(nu * nv);
  const maxRoadLum = isConcrete ? CONCRETE_MAX_LUM : ASPHALT_MAX_LUM;
  const stepPx = sc > 0.22 ? Math.max(0.55, Math.min(1.4, 0.30 / sc)) : 1.4;
  const bilinear = sc > 0.22;

  for (let ui = 0; ui < nu; ui++) {
    const u = uList[ui];
    for (let vi = 0; vi < nv; vi++) {
      const v = vList[vi];
      const fx = rx + (ux * u + vx * v) / sc;
      const fy = ry + (uy * u + vy * v) / sc;
      let r: number, g: number, b: number, lum: number, rb: number, chr: number, fl: number;
      const pIdx = ribbonPatch ? ensurePatchPixel(ribbonPatch, fx, fy) : -2;
      if (pIdx >= 0 && ribbonPatch) {
        r = ribbonPatch.rArr[pIdx];
        g = ribbonPatch.gArr[pIdx];
        b = ribbonPatch.bArr[pIdx];
        lum = ribbonPatch.lum[pIdx];
        rb = ribbonPatch.rb[pIdx];
        chr = ribbonPatch.chr[pIdx];
        fl = ribbonPatch.flags[pIdx];
      } else if (pIdx === -2) {
        const rgb = sampleFromStore(store, z, fx, fy);
        if (!rgb) continue;
        r = rgb[0]; g = rgb[1]; b = rgb[2];
        lum = 0.299 * r + 0.587 * g + 0.114 * b;
        rb = r - b;
        chr = Math.max(r, g, b) - Math.min(r, g, b);
        fl = 0;
        if (isGreenFoliage(r, g, b) || isMurkyRiverWater(r, g, b)) fl |= FLAG_FOLIAGE;
        if (isRoadMarkingPixel(r, g, b)) fl |= FLAG_MARKING;
        if (isDarkSepiaAsphaltColor(lum, rb)) fl |= FLAG_DARK_SEPIA;
        if (isWarmSunlitPavementColor(lum, rb, chr)) fl |= FLAG_WARM_SUNLIT;
        if (isCoolSunlitAsphaltColor(lum, rb)) fl |= FLAG_COOL_SUNLIT;
        if (isPe1sDesertAsphaltColor(lum, rb, chr)) fl |= FLAG_PE1S_DESERT;
        if (isPe1sDesertMarkingColor(r, g, b)) fl |= FLAG_PE1S_MARKING;
      } else {
        continue;
      }
      const idx = ui * nv + vi;
      gridValid[idx] = 1;
      gridLum[idx] = lum;
      gridRb[idx] = rb;

      if ((fl & FLAG_FOLIAGE) !== 0) {
        gridFol[idx] = 1;
        continue;
      }

      const fxN = fx + ux * stepPx;
      const fyN = fy + uy * stepPx;
      let hasN = false, nLumRaw = lum, nChr = chr, nRb = rb, nMark = false;
      const nIdx = ribbonPatch ? ensurePatchPixel(ribbonPatch, fxN, fyN) : -2;
      if (nIdx >= 0 && ribbonPatch) {
        hasN = true;
        nLumRaw = ribbonPatch.lum[nIdx];
        nChr = ribbonPatch.chr[nIdx];
        nRb = ribbonPatch.rb[nIdx];
        nMark = (ribbonPatch.flags[nIdx] & FLAG_MARKING) !== 0;
      } else if (nIdx === -2) {
        const nRgb = sampleFromStore(store, z, fxN, fyN);
        if (nRgb) {
          hasN = true;
          nLumRaw = 0.299 * nRgb[0] + 0.587 * nRgb[1] + 0.114 * nRgb[2];
          nChr = Math.max(nRgb[0], nRgb[1], nRgb[2]) - Math.min(nRgb[0], nRgb[1], nRgb[2]);
          nRb = nRgb[0] - nRgb[2];
          nMark = isRoadMarkingPixel(nRgb[0], nRgb[1], nRgb[2]);
        }
      }

      const nnLumRaw = patchSampleLum(store, z, ribbonPatch, fx + ux * 6.5, fy + uy * 6.5);
      const nnLum = nnLumRaw >= 0 ? nnLumRaw : (bilinear ? (patchSampleLumBilinear(store, z, ribbonPatch, fxN, fyN) ?? lum) : nLumRaw);

      const fxN2 = fx + vx * stepPx;
      const fyN2 = fy + vy * stepPx;
      let hasN2 = false, n2LumRaw = lum, n2Mark = false;
      const n2Idx = ribbonPatch ? ensurePatchPixel(ribbonPatch, fxN2, fyN2) : -2;
      if (n2Idx >= 0 && ribbonPatch) {
        hasN2 = true;
        n2LumRaw = ribbonPatch.lum[n2Idx];
        n2Mark = (ribbonPatch.flags[n2Idx] & FLAG_MARKING) !== 0;
      } else if (n2Idx === -2) {
        const n2Rgb = sampleFromStore(store, z, fxN2, fyN2);
        if (n2Rgb) {
          hasN2 = true;
          n2LumRaw = 0.299 * n2Rgb[0] + 0.587 * n2Rgb[1] + 0.114 * n2Rgb[2];
          n2Mark = isRoadMarkingPixel(n2Rgb[0], n2Rgb[1], n2Rgb[2]);
        }
      }

      const bLum = bilinear ? (patchSampleLumBilinear(store, z, ribbonPatch, fx, fy) ?? lum) : lum;
      const nLum = bilinear ? (patchSampleLumBilinear(store, z, ribbonPatch, fxN, fyN) ?? lum) : (hasN ? nLumRaw : lum);
      const n2Lum = bilinear ? (patchSampleLumBilinear(store, z, ribbonPatch, fxN2, fyN2) ?? lum) : (hasN2 ? n2LumRaw : lum);

      const isAlongSmooth = Math.abs(bLum - n2Lum) <= 8.5 || (hasN2 && n2Mark);
      const returnsToDarkAsphalt = nnLum <= 76 || Math.abs(bLum - nLum) <= 9.5;
      const isBandStripeOrDarkEdge =
        isAlongSmooth &&
        ((lum <= 72 && (rb <= 8 || (lum >= 16 && rb >= 17 && rb <= 28)) && nLum <= 78 && Math.abs(lum - nLum) <= 45) ||
          (lum <= 65 && rb <= 8 && nLum <= 165 && nRb <= 12 && returnsToDarkAsphalt) ||
          (Math.abs(bLum - n2Lum) <= 7.2 && lum >= 58 && lum <= 122 && rb <= 10 && nLum >= 58 && nLum <= 125 && nRb <= 10 && Math.abs(bLum - nLum) <= 26) ||
          (chr <= 40 && rb <= 16 && lum >= 62 && lum <= 168 && nLum <= 80 && nRb <= 14));
      const smooth =
        (Math.abs(bLum - nLum) <= 9.5 ||
          isBandStripeOrDarkEdge ||
          (hasN &&
            (nMark ||
              (nLum >= 78 && nLum <= 165 && nChr <= 40 && nRb <= 14 && returnsToDarkAsphalt)))) &&
        (Math.abs(bLum - n2Lum) <= 10.5 || (hasN2 && n2Mark));
      if (!smooth) continue;

      const isDarkSepia = (fl & FLAG_DARK_SEPIA) !== 0;
      const isCoolSunlit = (fl & FLAG_COOL_SUNLIT) !== 0;
      const isSmoothWarmSunlit =
        !isConcrete &&
        (fl & FLAG_WARM_SUNLIT) !== 0 &&
        lum <= 130 &&
        rb <= 17.0 &&
        Math.abs(lum - n2Lum) <= 6.8 &&
        (Math.abs(lum - nLum) <= 10.5 || isBandStripeOrDarkEdge);
      const isSmoothPe1sDesert =
        !isConcrete &&
        allowPe1sDesert &&
        ((fl & FLAG_PE1S_DESERT) !== 0 || ((fl & FLAG_WARM_SUNLIT) !== 0 && rb >= 17.0)) &&
        Math.abs(lum - n2Lum) <= 5.0 &&
        (Math.abs(lum - nLum) <= 8.5 || isBandStripeOrDarkEdge);
      const isRoadMark = (fl & FLAG_MARKING) !== 0 || (allowPe1sDesert && (fl & FLAG_PE1S_MARKING) !== 0);
      const isBrightColdSand = !isConcrete && !isCoolSunlit && !isRoadMark && lum > 170 && rb <= 12;
      const isWarmTalusRock = !isConcrete && lum >= 95 && rb >= 7.0 && !isDarkSepia && !isSmoothWarmSunlit && !isSmoothPe1sDesert;
      if ((rb < 12 || isDarkSepia || isSmoothWarmSunlit || isSmoothPe1sDesert || isRoadMark) && !isWarmTalusRock && !isBrightColdSand) {
        gridOk[idx] = 1;
        if (isSmoothWarmSunlit) gridWarm[idx] = 1;
        if (isSmoothPe1sDesert) gridPe1s[idx] = 1;
      }
    }
  }

  // Build near (|v| <= 4.8m), mid (|v| <= 9.0m), ahead (v >= 5.8m), behind (v <= -5.8m) profiles
  const nearPav = new Float64Array(nu);
  const nearLum = new Float64Array(nu);
  const nearRb = new Float64Array(nu);
  const nearFol = new Float64Array(nu);

  const midPav = new Float64Array(nu);
  const midLum = new Float64Array(nu);
  const midRb = new Float64Array(nu);
  const midFol = new Float64Array(nu);

  const aheadPav = new Float64Array(nu);
  const aheadLum = new Float64Array(nu);
  const aheadRb = new Float64Array(nu);
  const aheadFol = new Float64Array(nu);
  const aheadTot = new Float64Array(nu);

  const behindPav = new Float64Array(nu);
  const behindLum = new Float64Array(nu);
  const behindRb = new Float64Array(nu);
  const behindFol = new Float64Array(nu);
  const behindTot = new Float64Array(nu);

  const effPav = new Float64Array(nu);
  const effLum = new Float64Array(nu);
  const effRb = new Float64Array(nu);
  const effFol = new Float64Array(nu);
  const effWarm = new Float64Array(nu);
  const effPe1s = new Float64Array(nu);

  for (let ui = 0; ui < nu; ui++) {
    let nOk = 0, nFol = 0, nTot = 0, nL = 0, nR = 0;
    let mOk = 0, mFol = 0, mTot = 0, mL = 0, mR = 0, mW = 0, mP = 0;
    let aOk = 0, aFol = 0, aTot = 0, aL = 0, aR = 0;
    let bOk = 0, bFol = 0, bTot = 0, bL = 0, bR = 0;

    for (let vi = 0; vi < nv; vi++) {
      const idx = ui * nv + vi;
      if (!gridValid[idx]) continue;
      const v = vList[vi];
      const ok = gridOk[idx];
      const fol = gridFol[idx];
      const lum = gridLum[idx];
      const rb = gridRb[idx];
      const w = gridWarm[idx];
      const ps = gridPe1s[idx];

      if (Math.abs(v) <= 4.8) {
        nTot++; nOk += ok; nFol += fol; nL += lum; nR += rb;
      }
      if (Math.abs(v) <= 9.0) {
        mTot++; mOk += ok; mFol += fol; mL += lum; mR += rb; mW += w; mP += ps;
      }
      if (v >= 5.8) {
        aTot++; aOk += ok; aFol += fol; aL += lum; aR += rb;
      } else if (v <= -5.8) {
        bTot++; bOk += ok; bFol += fol; bL += lum; bR += rb;
      }
    }

    if (nTot >= 5) {
      nearPav[ui] = nOk / nTot;
      nearFol[ui] = nFol / nTot;
      nearLum[ui] = nL / nTot;
      nearRb[ui] = nR / nTot;
    }
    if (mTot >= 8) {
      midPav[ui] = mOk / mTot;
      midFol[ui] = mFol / mTot;
      midLum[ui] = mL / mTot;
      midRb[ui] = mR / mTot;
      effWarm[ui] = mW / mTot;
      effPe1s[ui] = mP / mTot;
    }
    if (aTot >= 5) {
      aheadPav[ui] = aOk / aTot;
      aheadFol[ui] = aFol / aTot;
      aheadLum[ui] = aL / aTot;
      aheadRb[ui] = aR / aTot;
      aheadTot[ui] = aTot;
    }
    if (bTot >= 5) {
      behindPav[ui] = bOk / bTot;
      behindFol[ui] = bFol / bTot;
      behindLum[ui] = bL / bTot;
      behindRb[ui] = bR / bTot;
      behindTot[ui] = bTot;
    }
  }

  // Estimate gentle or tight circular curve quadratic drift using aligned ahead/behind asphalt bin match
  const curveShifts = [-10, -8, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 8, 10]; // in U_STEP (0.35m) bins -> up to ±3.5m at |v|~10.5m
  const bestShiftForSide = (sidePav: Float64Array, sideFol: Float64Array, sideTot: Float64Array): number => {
    let bestSh = 0;
    let bestOverlap = -1;
    for (const sh of curveShifts) {
      let ov = 0;
      for (let ui = 6; ui < nu - 6; ui++) {
        const sui = ui + sh;
        if (sui < 0 || sui >= nu || sideTot[sui] < 5 || sideFol[sui] > 0.3) continue;
        ov += nearPav[ui] * sidePav[sui];
      }
      const adjOv = ov - Math.abs(sh) * 0.03;
      if (adjOv > bestOverlap) {
        bestOverlap = adjOv;
        bestSh = sh;
      }
    }
    return bestSh;
  };
  const shAhead = bestShiftForSide(aheadPav, aheadFol, aheadTot);
  const shBehind = bestShiftForSide(behindPav, behindFol, behindTot);
  let ribbonCurveQuadU = 0;
  if (shAhead !== 0 && shBehind !== 0 && Math.sign(shAhead) === Math.sign(shBehind)) {
    const meanFarShiftM = ((shAhead + shBehind) * 0.5) * 0.35;
    ribbonCurveQuadU =
      Math.sign(meanFarShiftM) *
      Math.min(0.055, Math.abs(meanFarShiftM) / (10.5 * 10.5 + meanFarShiftM * meanFarShiftM));
  }

  // Combine near cross-section with curve-aligned ahead/behind continuity so localized vehicles & curves stay intact
  for (let ui = 0; ui < nu; ui++) {
    const aIdx = Math.min(nu - 1, Math.max(0, ui + shAhead));
    const bIdx = Math.min(nu - 1, Math.max(0, ui + shBehind));
    const aPav = aheadTot[aIdx] >= 5 && aheadFol[aIdx] < 0.35 ? aheadPav[aIdx] : 0;
    const bPav = behindTot[bIdx] >= 5 && behindFol[bIdx] < 0.35 ? behindPav[bIdx] : 0;
    const farBest = Math.max(aPav, bPav);
    const farBothAvg = aPav > 0 && bPav > 0 ? (aPav + bPav) * 0.5 : farBest;

    // Recover a bin occluded by a localized vehicle or curved tangent drift
    const nearIsValid = nearPav[ui] >= 0.52;
    const farRecoversVehicle =
      !nearIsValid &&
      nearFol[ui] < 0.35 &&
      farBest >= 0.65 &&
      (farBothAvg >= 0.52 || (midPav[ui] >= 0.42 && farBest >= 0.72));

    if (farRecoversVehicle) {
      const useAhead = aPav >= bPav;
      effPav[ui] = farBothAvg >= 0.62 ? Math.max(midPav[ui], farBothAvg) : Math.max(midPav[ui], farBest * 0.92);
      effLum[ui] = useAhead ? aheadLum[aIdx] : behindLum[bIdx];
      effRb[ui] = useAhead ? aheadRb[aIdx] : behindRb[bIdx];
      effFol[ui] = useAhead ? aheadFol[aIdx] : behindFol[bIdx];
    } else if (nearPav[ui] >= 0.55 && Math.abs(shAhead + shBehind) >= 2 && farBest >= 0.55) {
      // Curved road: trust sharp near cross-section rather than letting straight v=-9..+9 dilute the edge
      effPav[ui] = nearPav[ui] * 0.65 + farBothAvg * 0.35;
      effLum[ui] = nearLum[ui];
      effRb[ui] = nearRb[ui];
      effFol[ui] = nearFol[ui];
    } else {
      effPav[ui] = Math.max(midPav[ui], nearPav[ui] * 0.88);
      effLum[ui] = nearPav[ui] >= midPav[ui] ? nearLum[ui] : midLum[ui];
      effRb[ui] = nearPav[ui] >= midPav[ui] ? nearRb[ui] : midRb[ui];
      effFol[ui] = midFol[ui];
    }
  }

  const maxPlausibleWidthM = Math.min(13.2, Math.max(10.6, expectedWidthM + 3.2));
  let bestBand: { leftU: number; rightU: number; curveQuadU: number; allowWarmSunlit: boolean; allowPe1sDesert: boolean; score: number } | null = null;
  let start = -1;

  for (let ui = 0; ui <= nu; ui++) {
    const isPav = ui < nu && effPav[ui] >= 0.54;
    if (isPav && start < 0) start = ui;
    if (!isPav && start >= 0) {
      let sIdx = start;
      let eIdx = ui - 1;

      // Trim bright/grey roadside berms merged onto a dark asphalt carriageway (e.g., image_6b03a20e, image_bf30a0b1)
      if (!isConcrete && eIdx - sIdx >= 8) {
        const bandLums: number[] = [];
        for (let k = sIdx; k <= eIdx; k++) {
          if (effLum[k] > 0) bandLums.push(effLum[k]);
        }
        bandLums.sort((a, b) => a - b);
        const darkCoreLum = bandLums.length >= 4 ? bandLums[Math.floor(bandLums.length * 0.25)] : 999;
        if (darkCoreLum <= 78) {
          const edgeBrightCut = Math.max(84, darkCoreLum + 38);
          while (
            eIdx - sIdx >= 8 &&
            (effLum[sIdx] >= edgeBrightCut || (effLum[sIdx] >= 74 && effRb[sIdx] >= 10) || effLum[sIdx] >= 122)
          ) {
            sIdx++;
          }
          while (
            eIdx - sIdx >= 8 &&
            (effLum[eIdx] >= edgeBrightCut || (effLum[eIdx] >= 74 && effRb[eIdx] >= 10) || effLum[eIdx] >= 122)
          ) {
            eIdx--;
          }
        }
      }

      const lU = uList[sIdx];
      const rU = uList[eIdx];
      const width = rU - lU;
      if (width >= 3.2 && width <= maxPlausibleWidthM) {
        const bandCenter = (lU + rU) * 0.5;
        if (osmCenterU == null || Math.abs(bandCenter - osmCenterU) <= maxDriftM) {
          let sumPav = 0;
          let sumRb = 0;
          let sumLum = 0;
          let sumWarm = 0;
          let sumPe1s = 0;
          let darkBins = 0;
          let darkLumSum = 0;
          let litBins = 0;
          let litLumSum = 0;
          let sepiaBins = 0;
          let aheadSumPav = 0, aheadSumLum = 0, aheadBandCnt = 0;
          let behindSumPav = 0, behindSumLum = 0, behindBandCnt = 0;
          for (let k = sIdx; k <= eIdx; k++) {
            sumPav += effPav[k];
            sumRb += effRb[k];
            sumLum += effLum[k];
            sumWarm += effWarm[k];
            sumPe1s += effPe1s[k];
            if (isDarkSepiaAsphaltColor(effLum[k], effRb[k])) {
              sepiaBins++;
            }
            if (effLum[k] > 0 && effLum[k] < 38 && effRb[k] <= 12) {
              darkBins++;
              darkLumSum += effLum[k];
            }
            if (effLum[k] >= 72) {
              litBins++;
              litLumSum += effLum[k];
            }
            const aIdx = Math.min(nu - 1, Math.max(0, k + shAhead));
            const bIdx = Math.min(nu - 1, Math.max(0, k + shBehind));
            if (aheadTot[aIdx] >= 5 && aheadFol[aIdx] < 0.35) {
              aheadSumPav += aheadPav[aIdx];
              aheadSumLum += aheadLum[aIdx];
              aheadBandCnt++;
            }
            if (behindTot[bIdx] >= 5 && behindFol[bIdx] < 0.35) {
              behindSumPav += behindPav[bIdx];
              behindSumLum += behindLum[bIdx];
              behindBandCnt++;
            }
          }
          const nBins = eIdx - sIdx + 1;
          const avgPav = sumPav / nBins;
          const avgRb = sumRb / nBins;
          const avgLum = sumLum / nBins;
          const warmFrac = sumWarm / nBins;
          const pe1sFrac = sumPe1s / nBins;
          const sepiaFrac = sepiaBins / nBins;
          const darkBinFrac = darkBins / nBins;
          const darkBandMean = darkBins > 0 ? darkLumSum / darkBins : avgLum;
          const aheadBandOk = aheadBandCnt >= Math.max(3, Math.floor(nBins * 0.45)) && aheadSumPav / aheadBandCnt >= 0.48;
          const behindBandOk = behindBandCnt >= Math.max(3, Math.floor(nBins * 0.45)) && behindSumPav / behindBandCnt >= 0.48;
          const endLumSplit =
            aheadBandCnt >= 3 && behindBandCnt >= 3 && Math.abs(aheadSumLum / aheadBandCnt - behindSumLum / behindBandCnt) >= 36;
          // Also check aligned pixels inside [sIdx..eIdx] for genuine dark-shadow vs sunlit cliff/slope cuts (ignore thin boundary/dash grazing)
          let pixDark = 0, pixLit = 0, pixTot = 0, pixDarkLum = 0, pixLitLum = 0;
          const kInnerS = eIdx - sIdx >= 6 ? sIdx + 1 : sIdx;
          const kInnerE = eIdx - sIdx >= 6 ? eIdx - 1 : eIdx;
          for (let k = kInnerS; k <= kInnerE; k++) {
            for (let vi = 0; vi < nv; vi++) {
              const v = vList[vi];
              if (Math.abs(v) > 12.0) continue;
              const sh = v >= 5.8 ? shAhead : v <= -5.8 ? shBehind : 0;
              const kA = Math.min(nu - 1, Math.max(0, k + sh));
              const idx = kA * nv + vi;
              if (!gridValid[idx] || gridFol[idx]) continue;
              pixTot++;
              const pLum = gridLum[idx];
              const pRb = gridRb[idx];
              if (pLum > 0 && pLum < 38 && pRb <= 12) {
                pixDark++;
                pixDarkLum += pLum;
              } else if (pLum >= 82 && pLum < 175) {
                pixLit++;
                pixLitLum += pLum;
              }
            }
          }
          const bandHasShadowSplit =
            !isConcrete &&
            ((darkBins >= 2 && litBins >= 2 && litLumSum / litBins - darkBandMean >= 44) ||
              (pixTot >= 24 &&
                pixDark >= 8 &&
                pixLit >= 8 &&
                pixDark / pixTot >= 0.14 &&
                pixLit / pixTot >= 0.14 &&
                pixLitLum / pixLit - pixDarkLum / pixDark >= 48) ||
              endLumSplit);
          const bandMaxLum = isConcrete ? maxRoadLum : avgRb <= -13 ? 186 : maxRoadLum;
          const warmSunlitCandidate = !isConcrete && warmFrac >= 0.35 && avgLum >= 80 && avgLum <= 130 && avgRb <= 17.0;
          const pe1sDesertCandidate =
            !isConcrete &&
            allowPe1sDesert &&
            pe1sFrac >= 0.15 &&
            pe1sFrac + warmFrac >= 0.55 &&
            avgLum >= 90 &&
            avgLum <= 134 &&
            avgRb >= 22 &&
            avgRb <= 40;
          const sepiaBandOk = !isConcrete && sepiaFrac >= 0.45 && avgLum <= 116 && avgRb <= 54 && avgPav >= 0.64;
          const plausibleAvgRb =
            avgLum >= 95
              ? avgRb <= 6.5 || (avgLum <= 130 && avgRb <= 17.0 && avgPav >= 0.66) || sepiaBandOk || pe1sDesertCandidate
              : avgRb <= 12 || isDarkSepiaAsphaltColor(avgLum, avgRb) || warmSunlitCandidate || pe1sDesertCandidate;

          if (!bandHasShadowSplit && aheadBandOk && behindBandOk && avgPav >= 0.60 && plausibleAvgRb && avgLum <= bandMaxLum) {
            let contrastOk = true;
            // Warm sunlit asphalt must stand out clearly against surrounding desert/terrain
            if (!isConcrete && (avgRb > 23 || (warmSunlitCandidate && avgRb >= 7.5) || pe1sDesertCandidate)) {
              let maxExtLum = 0;
              let maxExtRb = -99;
              let minExtPav = 1;
              for (let k = 0; k < nu; k++) {
                if ((uList[k] >= lU - 4.5 && uList[k] <= lU - 1.0) || (uList[k] >= rU + 1.0 && uList[k] <= rU + 4.5)) {
                  if (effLum[k] > maxExtLum) maxExtLum = effLum[k];
                  if (effRb[k] > maxExtRb) maxExtRb = effRb[k];
                  if (effPav[k] < minExtPav) minExtPav = effPav[k];
                }
              }
              const lumContrast = maxExtLum >= avgLum + (sepiaBandOk ? 16 : 20);
              const rbContrast = maxExtRb >= avgRb + 8 && minExtPav <= 0.40;
              if (!lumContrast && !rbContrast) contrastOk = false;
            }
            if (contrastOk && !isConcrete && (avgLum < 42 || darkBinFrac >= 0.55 || (width <= 5.4 && avgLum <= 58 && avgRb <= 12))) {
              let minSideLum = 999;
              let lSum = 0;
              let lCnt = 0;
              let lPavSum = 0;
              let lRbSum = 0;
              let rSum = 0;
              let rCnt = 0;
              let rPavSum = 0;
              let rRbSum = 0;
              for (let k = 0; k < nu; k++) {
                if (uList[k] >= lU - 4.2 && uList[k] <= lU - 0.5 && effLum[k] > 0) {
                  lSum += effLum[k];
                  lPavSum += effPav[k];
                  lRbSum += effRb[k];
                  lCnt++;
                } else if (uList[k] >= rU + 0.5 && uList[k] <= rU + 4.2 && effLum[k] > 0) {
                  rSum += effLum[k];
                  rPavSum += effPav[k];
                  rRbSum += effRb[k];
                  rCnt++;
                }
              }
              if (avgLum < 42 || darkBinFrac >= 0.55) {
                if (lCnt === 0) {
                  for (let sv = -6; sv <= 6; sv += 3) {
                    const rgb = sampleFromStore(store, z, rx + (ux * (lU - 2.5) + vx * sv) / sc, ry + (uy * (lU - 2.5) + vy * sv) / sc);
                    if (rgb) {
                      lSum += 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
                      lRbSum += rgb[0] - rgb[2];
                      lCnt++;
                    }
                  }
                }
                if (rCnt === 0) {
                  for (let sv = -6; sv <= 6; sv += 3) {
                    const rgb = sampleFromStore(store, z, rx + (ux * (rU + 2.5) + vx * sv) / sc, ry + (uy * (rU + 2.5) + vy * sv) / sc);
                    if (rgb) {
                      rSum += 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
                      rRbSum += rgb[0] - rgb[2];
                      rCnt++;
                    }
                  }
                }
                if (lCnt >= 1) minSideLum = Math.min(minSideLum, lSum / lCnt);
                if (rCnt >= 1) minSideLum = Math.min(minSideLum, rSum / rCnt);
                if (
                  lCnt === 0 ||
                  rCnt === 0 ||
                  (darkBandMean < 36 && (minSideLum >= 900 || minSideLum < 50 || minSideLum - darkBandMean < 22)) ||
                  (minSideLum < 50 && Math.abs(darkBandMean - minSideLum) < 16)
                ) {
                  contrastOk = false;
                }
              }
              if (contrastOk && width <= 5.4 && avgLum <= 58 && avgRb <= 12) {
                const lMeanLum = lCnt > 0 ? lSum / lCnt : 0;
                const rMeanLum = rCnt > 0 ? rSum / rCnt : 0;
                const lMeanPav = lCnt > 0 ? lPavSum / lCnt : 0;
                const rMeanPav = rCnt > 0 ? rPavSum / rCnt : 0;
                const lMeanRb = lCnt > 0 ? lRbSum / lCnt : 0;
                const rMeanRb = rCnt > 0 ? rRbSum / rCnt : 0;
                const leftLitLane =
                  lCnt >= 3 &&
                  lMeanPav >= 0.55 &&
                  lMeanLum >= Math.max(65, avgLum + 22) &&
                  lMeanLum <= 135 &&
                  lMeanRb <= 18;
                const rightLitLane =
                  rCnt >= 3 &&
                  rMeanPav >= 0.55 &&
                  rMeanLum >= Math.max(65, avgLum + 22) &&
                  rMeanLum <= 135 &&
                  rMeanRb <= 18;
                const leftSlopeOrDirt =
                  lCnt < 3 || lMeanPav < 0.50 || lMeanRb >= 13 || lMeanLum >= Math.max(92, avgLum + 32);
                const rightSlopeOrDirt =
                  rCnt < 3 || rMeanPav < 0.50 || rMeanRb >= 13 || rMeanLum >= Math.max(92, avgLum + 32);
                if ((leftLitLane && rightSlopeOrDirt) || (rightLitLane && leftSlopeOrDirt)) {
                  contrastOk = false;
                }
              }
            }
            if (contrastOk && !isConcrete && avgLum >= 70) {
              // Reject grey roadside berms bordered by dark highway on one side and warm soil or brighter slope on the other
              let lDarkCnt = 0, lDarkSum = 0, lNonDark = 0;
              let rDarkCnt = 0, rDarkSum = 0, rNonDark = 0;
              let leftSlopeOrSoil = false;
              let rightSlopeOrSoil = false;
              const darkMaxLum = avgLum >= 108 ? 68 : 46;
              for (let k = 0; k < nu; k++) {
                if (uList[k] >= lU - 4.2 && uList[k] <= lU - 0.6) {
                  if (effLum[k] > 0 && effFol[k] < 0.35 && effLum[k] <= darkMaxLum && effRb[k] <= 12) {
                    lDarkCnt++;
                    lDarkSum += effLum[k];
                  } else if (effLum[k] >= 65) {
                    lNonDark++;
                  }
                  if (effRb[k] >= 9 || effLum[k] >= Math.max(92, avgLum - 10)) {
                    leftSlopeOrSoil = true;
                  }
                } else if (uList[k] >= rU + 0.6 && uList[k] <= rU + 4.2) {
                  if (effLum[k] > 0 && effFol[k] < 0.35 && effLum[k] <= darkMaxLum && effRb[k] <= 12) {
                    rDarkCnt++;
                    rDarkSum += effLum[k];
                  } else if (effLum[k] >= 65) {
                    rNonDark++;
                  }
                  if (effRb[k] >= 9 || effLum[k] >= Math.max(92, avgLum - 10)) {
                    rightSlopeOrSoil = true;
                  }
                }
              }
              const leftDarkAsphalt = lDarkCnt >= 2 && avgLum >= lDarkSum / lDarkCnt + 42 && rDarkCnt === 0 && (rNonDark >= 2 || rightSlopeOrSoil);
              const rightDarkAsphalt = rDarkCnt >= 2 && avgLum >= rDarkSum / rDarkCnt + 42 && lDarkCnt === 0 && (lNonDark >= 2 || leftSlopeOrSoil);
              if (leftDarkAsphalt || rightDarkAsphalt) {
                contrastOk = false;
              }
            }
            if (contrastOk && !isConcrete && eIdx - sIdx >= 8) {
              // Reject a Paso 2 band straddling a real lit road half + dark cliff shadow when another lit road lane sits adjacent outside
              const mBin = Math.floor((sIdx + eIdx) * 0.5);
              let lS = 0, lC = 0, lLumS = 0, lRbS = 0;
              let rS = 0, rC = 0, rLumS = 0, rRbS = 0;
              for (let k = sIdx + 1; k <= mBin; k++) {
                if (effLum[k] > 0) {
                  lS++;
                  lLumS += effLum[k];
                  lRbS += effRb[k];
                  if (effLum[k] <= 58 && effRb[k] <= 14) lC++;
                }
              }
              for (let k = mBin + 1; k <= eIdx - 1; k++) {
                if (effLum[k] > 0) {
                  rS++;
                  rLumS += effLum[k];
                  rRbS += effRb[k];
                  if (effLum[k] <= 58 && effRb[k] <= 14) rC++;
                }
              }
              if (lS >= 2 && rS >= 2) {
                const lMeanL = lLumS / lS;
                const rMeanL = rLumS / rS;
                const lMeanRb = lRbS / lS;
                const rMeanRb = rRbS / rS;
                const leftShadow = lMeanL <= 58 && lMeanRb <= 14 && rMeanL >= Math.max(66, lMeanL + 20) && lC / lS >= 0.45;
                const rightShadow = rMeanL <= 58 && rMeanRb <= 14 && lMeanL >= Math.max(66, rMeanL + 20) && rC / rS >= 0.45;
                if (leftShadow || rightShadow) {
                  let adjLitC = 0, adjLitLum = 0, adjLitPav = 0, adjLitRb = 0;
                  let darkExtC = 0, darkExtLum = 0, darkExtPav = 0, darkExtRb = 0;
                  for (let k = 0; k < nu; k++) {
                    const inLitExt = leftShadow
                      ? uList[k] >= rU + 0.6 && uList[k] <= rU + 4.2
                      : uList[k] >= lU - 4.2 && uList[k] <= lU - 0.6;
                    const inDarkExt = leftShadow
                      ? uList[k] >= lU - 4.2 && uList[k] <= lU - 0.6
                      : uList[k] >= rU + 0.6 && uList[k] <= rU + 4.2;
                    if (inLitExt && effLum[k] > 0) {
                      adjLitC++;
                      adjLitLum += effLum[k];
                      adjLitPav += effPav[k];
                      adjLitRb += effRb[k];
                    } else if (inDarkExt && effLum[k] > 0) {
                      darkExtC++;
                      darkExtLum += effLum[k];
                      darkExtPav += effPav[k];
                      darkExtRb += effRb[k];
                    }
                  }
                  const hasLitAdjLane =
                    adjLitC >= 3 &&
                    adjLitPav / adjLitC >= 0.50 &&
                    adjLitLum / adjLitC >= 65 &&
                    adjLitLum / adjLitC <= 140 &&
                    adjLitRb / adjLitC <= 15;
                  const darkExtNonRoad =
                    darkExtC < 3 ||
                    darkExtPav / darkExtC < 0.50 ||
                    darkExtRb / darkExtC >= 13 ||
                    darkExtLum / darkExtC >= Math.max(92, (leftShadow ? lMeanL : rMeanL) + 32);
                  if (hasLitAdjLane && darkExtNonRoad) {
                    contrastOk = false;
                  }
                }
              }
            }
            if (contrastOk && !isConcrete && avgLum >= 126) {
              let extLumSum = 0;
              let extCnt = 0;
              for (let k = 0; k < nu; k++) {
                if ((uList[k] >= lU - 4.0 && uList[k] <= lU - 1.2) || (uList[k] >= rU + 1.2 && uList[k] <= rU + 4.0)) {
                  if (effPav[k] >= 0.45) {
                    extLumSum += effLum[k];
                    extCnt++;
                  }
                }
              }
              if (extCnt >= 3) {
                const extAvgLum = extLumSum / extCnt;
                if (Math.abs(avgLum - extAvgLum) <= 13 && extAvgLum >= 122) contrastOk = false;
              }
            }
            if (contrastOk && !isConcrete && isMottledScrubTerrain(store, z, rx, ry, sc, ux, uy, lU, rU, ribbonCurveQuadU, ribbonPatch)) {
              contrastOk = false;
            }
            if (contrastOk) {
              // Edge sharpness reward: clear luminance/pavement drop at both borders proves true road alignment
              let flankDrop = 0;
              let flankCnt = 0;
              for (const kSide of [sIdx - 2, sIdx - 3, eIdx + 2, eIdx + 3]) {
                if (kSide >= 0 && kSide < nu && effLum[kSide] > 0) {
                  flankDrop += Math.min(1, Math.abs(effLum[kSide] - avgLum) / 45 + (0.6 - Math.min(0.6, effPav[kSide])));
                  flankCnt++;
                }
              }
              const edgeSharpnessBonus = flankCnt > 0 ? (flankDrop / flankCnt) * 1.2 : 0;

              const curveQuadU = ribbonCurveQuadU;

              const containsTipBonus = lU - 0.35 <= 0 && 0 <= rU + 0.35 ? 1.8 : 0;
              const widthDiff = Math.abs(width - expectedWidthM);
              const widthPenalty = width > expectedWidthM + 1.8 ? widthDiff * 0.55 : widthDiff * 0.25;
              const osmTieBreak =
                osmCenterU != null ? Math.abs(bandCenter - osmCenterU) * 0.08 : Math.abs(bandCenter) * 0.14;
              const oppSkew =
                shAhead !== 0 && shBehind !== 0 && Math.sign(shAhead) !== Math.sign(shBehind)
                  ? Math.abs(shAhead - shBehind)
                  : Math.abs(shAhead - shBehind) * 0.35;
              const skewPenalty = oppSkew * 0.55;
              const compactWidthBonus = Math.min(width, 6.2) * avgPav * 0.65 + avgPav * 3.8;
              const score =
                compactWidthBonus +
                containsTipBonus +
                edgeSharpnessBonus * 1.6 -
                widthPenalty -
                skewPenalty -
                osmTieBreak;
              if (!bestBand || score > bestBand.score) {
                bestBand = {
                  leftU: lU,
                  rightU: rU,
                  curveQuadU,
                  allowWarmSunlit: warmSunlitCandidate,
                  allowPe1sDesert: pe1sDesertCandidate,
                  score,
                };
              }
            }
          }
        }
      }
      start = -1;
    }
  }

  return bestBand
    ? {
        ux,
        uy,
        leftBoundU: bestBand.leftU,
        rightBoundU: bestBand.rightU,
        curveQuadU: bestBand.curveQuadU,
        allowWarmSunlit: bestBand.allowWarmSunlit,
        allowPe1sDesert: bestBand.allowPe1sDesert,
        score: bestBand.score,
      }
    : null;
}

function findSatelliteRibbonWithOsmHint(
  store: Record<string, RawSatTile | undefined>,
  rx: number,
  ry: number,
  z: number,
  sc: number,
  osmHint?: OsmGuideHint,
  ribbonPatch?: SatPatchCache
): SatRibbonResult | null {
  const isConcrete = isConcreteSurface(osmHint?.surface);
  const allowPe1sDesert = !isConcrete && isPe1sRouteHint(osmHint);
  const expectedWidthM = osmHint?.kind
    ? getPeruRoadCenterToEdgeM(osmHint.kind, osmHint.surface ? { surface: osmHint.surface } : undefined, false) * 2
    : PERU_REFERENCE_MEASUREMENT.carriagewayTotalWidthM;
  const sharedPatch = ribbonPatch ?? createSatPatchCache(store, z, rx, ry, Math.ceil(22 / sc) + 8);

  if (osmHint) {
    const baseDeg = ((Math.atan2(osmHint.uy, osmHint.ux) * 180) / Math.PI + 360) % 180;
    const offsets = osmHint.branchLocked ? [0, -5, 5, -10, 10] : [0, -4, 4, -8, 8, -12, 12];
    const maxDriftM = osmHint.branchLocked
      ? Math.max(5.5, osmHint.halfM + 2.0)
      : Math.max(9.5, osmHint.halfM + 5.5);
    let bestHint: SatRibbonResult | null = null;
    for (const d of offsets) {
      const th = (((baseDeg + d + 180) % 180) * Math.PI) / 180;
      const curUx = Math.cos(th);
      const curUy = Math.sin(th);
      const osmCenterU = curUx * osmHint.ux + curUy * osmHint.uy >= 0 ? -osmHint.signedOffM : osmHint.signedOffM;
      const cand = findSatelliteRibbonAtAngle(
        store,
        rx,
        ry,
        z,
        sc,
        curUx,
        curUy,
        expectedWidthM,
        osmCenterU,
        isConcrete,
        maxDriftM,
        sharedPatch,
        allowPe1sDesert
      );
      if (cand) {
        const adjScore = cand.score - Math.abs(d) * 0.22;
        if (!bestHint || adjScore > bestHint.score) bestHint = { ...cand, score: adjScore };
      }
    }
    if (bestHint) return bestHint;
    if (osmHint.branchLocked || osmHint.distM >= Math.max(13.5, osmHint.halfM + 8.0)) return null;
  }

  // Visual 180° sweep when OSM is unavailable or shifted away from visible asphalt
  let best: SatRibbonResult | null = null;
  for (let deg = 0; deg < 180; deg += 12) {
    const th = (deg * Math.PI) / 180;
    const cand = findSatelliteRibbonAtAngle(
      store,
      rx,
      ry,
      z,
      sc,
      Math.cos(th),
      Math.sin(th),
      expectedWidthM,
      undefined,
      isConcrete,
      9.5,
      sharedPatch
    );
    if (cand && (!best || cand.score > best.score)) best = cand;
  }
  if (best) {
    const baseDeg = (Math.atan2(best.uy, best.ux) * 180) / Math.PI;
    for (const d of [-6, -3, 3, 6]) {
      const th = ((baseDeg + d) * Math.PI) / 180;
      const cand = findSatelliteRibbonAtAngle(
        store,
        rx,
        ry,
        z,
        sc,
        Math.cos(th),
        Math.sin(th),
        expectedWidthM,
        undefined,
        isConcrete,
        9.5,
        sharedPatch
      );
      if (cand && cand.score > best.score) best = cand;
    }
    return best;
  }
  return null;
}

interface FallbackStepOutcome {
  accepted: boolean;
  excessM: number;
  confidence: ConfidenceLevel;
  radar: SatRadarInfo;
  corridorPolygon?: [number, number][];
  satRibbonConfirmed: boolean;
  paintMaskFn?: () => void;
}

function isTipDarkCliffShadowNextToRoad(
  r: PointRow,
  z: number,
  rUx: number,
  rUy: number,
  osmHint?: OsmGuideHint
): boolean {
  let tSamples = 0;
  let tBlackShadow = 0;
  let nearLitSamples = 0;
  const osmCenterU = osmHint
    ? rUx * osmHint.ux + rUy * osmHint.uy >= 0
      ? -osmHint.signedOffM
      : osmHint.signedOffM
    : 0;
  const radPx = Math.max(2, Math.round(1.1 / r.mpp));
  for (let dy = -radPx; dy <= radPx; dy += 2) {
    for (let dx = -radPx; dx <= radPx; dx += 2) {
      const rgb = sampleFromStore(rawTileData, z, r.x + dx, r.y + dy);
      if (!rgb) continue;
      const [tr, tg, tb] = rgb;
      const tLum = 0.299 * tr + 0.587 * tg + 0.114 * tb;
      const trb = tr - tb;
      tSamples++;
      if (tLum <= 54 && trb <= 12 && !isGreenFoliage(tr, tg, tb) && !isMurkyRiverWater(tr, tg, tb)) {
        tBlackShadow++;
      }
    }
  }
  if (tSamples >= 4 && tBlackShadow / tSamples >= 0.65) {
    for (let du = -6.5; du <= 6.5; du += 1.5) {
      if (Math.abs(du) < 1.5) continue;
      if (osmHint && osmCenterU !== 0 && Math.sign(du) !== Math.sign(osmCenterU)) continue;
      const sx = r.x + (rUx * du) / r.mpp;
      const sy = r.y + (rUy * du) / r.mpp;
      const rgb = sampleFromStore(rawTileData, z, sx, sy);
      if (!rgb) continue;
      const sLum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
      const sRb = rgb[0] - rgb[2];
      const rgbV = sampleFromStore(rawTileData, z, sx + -rUy * 1.4, sy + rUx * 1.4);
      const sLumV = rgbV ? 0.299 * rgbV[0] + 0.587 * rgbV[1] + 0.114 * rgbV[2] : sLum;
      if (sLum >= 68 && sLum <= 155 && sRb <= 22 && Math.abs(sLum - sLumV) <= 10) nearLitSamples++;
    }
    if (nearLitSamples >= 2) return true;
  }
  return false;
}

// PASO 2: Detectar y dibujar vía asfaltada (mayor prioridad que respaldo OSM; respeta tolerancia)
function detectViaAsfaltada(
  r: PointRow,
  z: number,
  osmHint: OsmGuideHint | undefined,
  colorCode: number,
  paintMask: boolean,
  paintBranchRibbon: boolean = false
): FallbackStepOutcome | null {
  const isConcrete = isConcreteSurface(osmHint?.surface);
  const step2Patch = createSatPatchCache(rawTileData, z, r.x, r.y, Math.ceil(22 / r.mpp) + 8);
  let satRibbon = findSatelliteRibbonWithOsmHint(rawTileData, r.x, r.y, z, r.mpp, osmHint, step2Patch);
  if (!satRibbon) {
    return null;
  }

  // Guard: when tip IS inside OSM road corridor, do not let a drifting off-corridor visual band replace Step 3 OSM
  // unless the tip itself sits on fractured rocky cliff terrain (shifted OSM corridor over cliff face).
  if (osmHint && osmHint.distM <= osmHint.halfM + 0.55) {
    const satCoversTip = satRibbon.leftBoundU - 0.35 <= 0 && 0 <= satRibbon.rightBoundU + 0.35;
    if (!satCoversTip) {
      const osmCenterU =
        satRibbon.ux * osmHint.ux + satRibbon.uy * osmHint.uy >= 0 ? -osmHint.signedOffM : osmHint.signedOffM;
      const satCenterU = (satRibbon.leftBoundU + satRibbon.rightBoundU) * 0.5;
      const tipOnRockyCliff =
        !isConcrete &&
        (isIsotropicFracturedRockyCliff(rawTileData, z, r.x, r.y, r.mpp, satRibbon.ux, satRibbon.uy, 2.6, 0, step2Patch) ||
          isIsotropicCoolRockyTerrain(rawTileData, z, r.x, r.y, r.mpp, satRibbon.ux, satRibbon.uy, 2.6, 0, step2Patch));
      if (!tipOnRockyCliff && Math.abs(satCenterU - osmCenterU) >= Math.max(2.6, osmHint.halfM * 0.6)) {
        return null;
      }
    }
  }

  const rUx = satRibbon.ux;
  const rUy = satRibbon.uy;
  const leftBoundU = satRibbon.leftBoundU;
  const rightBoundU = satRibbon.rightBoundU;
  const curveQuadU = satRibbon.curveQuadU;
  let accepted = leftBoundU - 0.35 <= 0 && 0 <= rightBoundU + 0.35;
  const allowPe1sStep2 = !isConcrete && isPe1sRouteHint(osmHint) && Boolean(satRibbon.allowPe1sDesert);
  if (accepted && !isConcrete) {
    // Reject drop pin sitting bare on sunlit hillside/dirt unless smooth asphalt appears ahead & behind along its lane
    const tipRgb = sampleFromStore(rawTileData, z, r.x, r.y);
    if (tipRgb) {
      const tipLum = 0.299 * tipRgb[0] + 0.587 * tipRgb[1] + 0.114 * tipRgb[2];
      const tipRb = tipRgb[0] - tipRgb[2];
      const tipChr = Math.max(tipRgb[0], tipRgb[1], tipRgb[2]) - Math.min(tipRgb[0], tipRgb[1], tipRgb[2]);
      const tipIsPe1s =
        allowPe1sStep2 &&
        (isPe1sDesertAsphaltColor(tipLum, tipRb, tipChr) ||
          (isWarmSunlitPavementColor(tipLum, tipRb, tipChr) && tipRb >= 17.0) ||
          isPe1sDesertMarkingColor(tipRgb[0], tipRgb[1], tipRgb[2]));
      if (!tipIsPe1s && ((tipLum >= 118 && tipRb >= 13) || (tipLum >= 132 && !isCoolSunlitAsphaltColor(tipLum, tipRb)))) {
        const rvX = -rUy;
        const rvY = rUx;
        let laneAheadOk = 0, laneBehindOk = 0, laneAheadN = 0, laneBehindN = 0;
        for (const vOff of [-13.5, -10.0, -7.0, 7.0, 10.0, 13.5]) {
          const uShift = evalCurveOffset(curveQuadU, vOff);
          const sx = r.x + (rUx * uShift + rvX * vOff) / r.mpp;
          const sy = r.y + (rUy * uShift + rvY * vOff) / r.mpp;
          const sRgb = sampleFromStore(rawTileData, z, sx, sy);
          if (!sRgb) continue;
          const sLum = 0.299 * sRgb[0] + 0.587 * sRgb[1] + 0.114 * sRgb[2];
          const sRb = sRgb[0] - sRgb[2];
          const sChr = Math.max(sRgb[0], sRgb[1], sRgb[2]) - Math.min(sRgb[0], sRgb[1], sRgb[2]);
          const isLaneAsph =
            !isGreenFoliage(sRgb[0], sRgb[1], sRgb[2]) &&
            (isDarkSepiaAsphaltColor(sLum, sRb) ||
              isCoolSunlitAsphaltColor(sLum, sRb) ||
              (allowPe1sStep2 &&
                (isPe1sDesertAsphaltColor(sLum, sRb, sChr) ||
                  (isWarmSunlitPavementColor(sLum, sRb, sChr) && sRb >= 17.0) ||
                  isPe1sDesertMarkingColor(sRgb[0], sRgb[1], sRgb[2]))) ||
              (sLum <= 118 && sRb <= 12) ||
              isRoadMarkingPixel(sRgb[0], sRgb[1], sRgb[2]));
          if (vOff > 0) {
            laneAheadN++;
            if (isLaneAsph) laneAheadOk++;
          } else {
            laneBehindN++;
            if (isLaneAsph) laneBehindOk++;
          }
        }
        if (laneAheadN < 2 || laneBehindN < 2 || laneAheadOk / laneAheadN < 0.65 || laneBehindOk / laneBehindN < 0.65) {
          accepted = false;
        }
      }
    }
  }
  const excessM = accepted
    ? 0
    : 0 < leftBoundU
    ? Math.max(0.25, leftBoundU)
    : Math.max(0.25, -rightBoundU);
  const shiftU = accepted ? 0 : (leftBoundU + rightBoundU) * 0.5;
  const ribbonRx = r.x + (rUx * shiftU) / r.mpp;
  const ribbonRy = r.y + (rUy * shiftU) / r.mpp;

  const ribbonPoly = buildClampedPolarPolygon(
    ribbonRx,
    ribbonRy,
    z,
    r.mpp,
    rUx,
    rUy,
    leftBoundU - shiftU,
    rightBoundU - shiftU,
    MAX_RAD_M,
    true,
    rawTileData,
    curveQuadU,
    step2Patch
  );

  const confirmSat = confirmPolygonOnRoad(
    rawTileData,
    z,
    ribbonRx,
    ribbonRy,
    r.mpp,
    ribbonPoly.smoothR,
    isConcrete,
    { ux: rUx, uy: rUy, curveQuadU },
    !isConcrete || satRibbon.allowWarmSunlit,
    step2Patch,
    allowPe1sStep2
  );
  if (!confirmSat.confirmed) return null;

  const interiorOfDarkRoad = 0 >= leftBoundU + 1.15 && 0 <= rightBoundU - 1.15;
  if (
    accepted &&
    !interiorOfDarkRoad &&
    (!osmHint || osmHint.distM >= Math.max(3.4, osmHint.halfM - 1.4)) &&
    isTipDarkCliffShadowNextToRoad(r, z, rUx, rUy, osmHint)
  ) {
    return null;
  }

  const polyRes = accepted
    ? ribbonPoly
    : buildClampedPolarPolygon(
        r.x,
        r.y,
        z,
        r.mpp,
        rUx,
        rUy,
        leftBoundU,
        rightBoundU,
        MAX_RAD_M,
        false,
        rawTileData,
        curveQuadU,
        step2Patch
      );

  let paintStep2Fn: (() => void) | undefined;
  if (accepted || (paintBranchRibbon && confirmSat.confirmed)) {
    const effMaxR = ribbonPoly.effectiveMaxR;
    const smoothRArr = ribbonPoly.smoothR;
    const pLeftU = leftBoundU - shiftU;
    const pRightU = rightBoundU - shiftU;
    const allowWarm = satRibbon.allowWarmSunlit;
    paintStep2Fn = () => {
      paintCircularRadarMask(
        z,
        ribbonRx,
        ribbonRy,
        r.mpp,
        effMaxR,
        smoothRArr,
        rUx,
        rUy,
        pLeftU,
        pRightU,
        colorCode,
        rawTileData,
        isConcrete,
        allowWarm,
        curveQuadU,
        allowPe1sStep2
      );
    };
    if (paintMask) {
      paintStep2Fn();
    }
  }

  const midU = (leftBoundU + rightBoundU) * 0.5;
  const borderDots = formatThreeLineRadarDots(
    r.x,
    r.y,
    z,
    r.mpp,
    rUx,
    rUy,
    leftBoundU,
    midU,
    rightBoundU,
    undefined,
    rawTileData,
    osmHint?.branchLocked ? 12.6 : 11.15,
    curveQuadU,
    step2Patch
  );

  const confidence: ConfidenceLevel = accepted ? 'media' : excessM <= 2.0 ? 'dudosa' : 'alta';
  const radar: SatRadarInfo = {
    polygon: polyRes.polygon,
    centerlinePts: borderDots,
    maxRadiusM: polyRes.effectiveMaxR,
    minEdgeM: polyRes.minEdgeM,
    crossWidthM: rightBoundU - leftBoundU,
    limitsHit: [
      osmHint
        ? 'Paso 2 · vía asfaltada detectada (guía OSM)'
        : 'Paso 2 · vía asfaltada detectada',
    ],
    hasCenterline: false,
    accepted,
    roadConfirmed: true,
    pattern: 'osm_guide',
    stepUsed: 2,
    lineCount: 0,
    lineColors: [],
  };

  return {
    accepted,
    excessM,
    confidence,
    radar,
    corridorPolygon: ribbonPoly.polygon,
    satRibbonConfirmed: true,
    paintMaskFn: paintStep2Fn,
  };
}

// PASO 3: Contingencia OSM pura (solo si fallan Paso 1 líneas y Paso 2 vía asfaltada)
function applyPureOsmFallback(
  r: PointRow,
  z: number,
  osmHint: OsmGuideHint,
  colorCode: number,
  paintMask: boolean
): FallbackStepOutcome {
  const isConcrete = isConcreteSurface(osmHint.surface);
  const rUx = osmHint.ux;
  const rUy = osmHint.uy;
  const leftBoundU = -osmHint.signedOffM - osmHint.halfM;
  const rightBoundU = -osmHint.signedOffM + osmHint.halfM;
  let accepted = osmHint.distM <= osmHint.halfM + 0.55;
  let excessM = accepted ? 0 : Math.max(0.5, osmHint.distM - osmHint.halfM);
  const shiftU = accepted ? 0 : (leftBoundU + rightBoundU) * 0.5;
  const ribbonRx = r.x + (rUx * shiftU) / r.mpp;
  const ribbonRy = r.y + (rUy * shiftU) / r.mpp;

  const ribbonPoly = buildClampedPolarPolygon(
    ribbonRx,
    ribbonRy,
    z,
    r.mpp,
    rUx,
    rUy,
    leftBoundU - shiftU,
    rightBoundU - shiftU,
    MAX_RAD_M,
    true,
    rawTileData
  );

  // Reject OSM contingency when tip sits on rough rocky warm hillside or dark cliff shadow / ditch near OSM margin
  if (accepted && !isConcrete) {
    const allowPe1sOsm = isPe1sRouteHint(osmHint);
    const rvX = -rUy;
    const rvY = rUx;
    let hillTot = 0;
    let hillWarm = 0;
    let hillWarmAnyLum = 0;
    let hillDarkShadow = 0;
    let hillWeakCool = 0;
    let hillRough = 0;
    let hillLongRough = 0;
    for (let du = -2.4; du <= 2.4 + 1e-6; du += 1.2) {
      for (let dv = -2.4; dv <= 2.4 + 1e-6; dv += 1.2) {
        const fx = r.x + (rUx * du + rvX * dv) / r.mpp;
        const fy = r.y + (rUy * du + rvY * dv) / r.mpp;
        const rgb = sampleFromStore(rawTileData, z, fx, fy);
        if (!rgb) continue;
        const [tr, tg, tb] = rgb;
        if (isGreenFoliage(tr, tg, tb) || isMurkyRiverWater(tr, tg, tb)) continue;
        const tLum = 0.299 * tr + 0.587 * tg + 0.114 * tb;
        const trb = tr - tb;
        const tChr = Math.max(tr, tg, tb) - Math.min(tr, tg, tb);
        const isWhiteLine = tLum >= 165 && trb <= 20 && (tChr <= 42 || isCoolBlueCastWhite(tr, tg, tb));
        hillTot++;
        if (
          tLum >= 95 &&
          trb >= 13 &&
          !isDarkSepiaAsphaltColor(tLum, trb) &&
          !isCoolSunlitAsphaltColor(tLum, trb) &&
          !(allowPe1sOsm &&
            (isPe1sDesertAsphaltColor(tLum, trb, tChr) ||
              (isWarmSunlitPavementColor(tLum, trb, tChr) && trb >= 17.0) ||
              isPe1sDesertMarkingColor(tr, tg, tb))) &&
          !isWhiteLine
        ) {
          hillWarm++;
        }
        if (!isWhiteLine && trb >= 13) {
          hillWarmAnyLum++;
        }
        if (!isWhiteLine && tLum < 65) {
          hillDarkShadow++;
        }
        if (!isWhiteLine && trb > -24 && trb < 13) {
          hillWeakCool++;
        }
        if (!isWhiteLine) {
          const nU1 = sampleFromStore(rawTileData, z, fx + rUx * (0.5 / r.mpp), fy + rUy * (0.5 / r.mpp));
          const nU2 = sampleFromStore(rawTileData, z, fx - rUx * (0.5 / r.mpp), fy - rUy * (0.5 / r.mpp));
          const nV1 = sampleFromStore(rawTileData, z, fx + rvX * (0.5 / r.mpp), fy + rvY * (0.5 / r.mpp));
          const lU1 = nU1 ? 0.299 * nU1[0] + 0.587 * nU1[1] + 0.114 * nU1[2] : tLum;
          const lU2 = nU2 ? 0.299 * nU2[0] + 0.587 * nU2[1] + 0.114 * nU2[2] : tLum;
          const lV1 = nV1 ? 0.299 * nV1[0] + 0.587 * nV1[1] + 0.114 * nV1[2] : tLum;
          const vJump = Math.abs(tLum - lV1);
          const maxJ = Math.max(Math.abs(tLum - lU1), Math.abs(tLum - lU2), vJump);
          if (maxJ > 11.8) hillRough++;
          if (vJump > 11.8) hillLongRough++;
        }
      }
    }
    const isRoughCoolCliff =
      hillRough / hillTot >= 0.65 &&
      hillLongRough / hillTot >= 0.40 &&
      hillWeakCool / hillTot >= 0.60;
    const isRoughFracturedRockCliff =
      hillRough / hillTot >= 0.72 &&
      hillLongRough / hillTot >= 0.48 &&
      (hillWarmAnyLum / hillTot >= 0.55 || hillDarkShadow / hillTot >= 0.20);
    if (
      hillTot >= 9 &&
      ((hillWarm / hillTot >= 0.60 && hillRough / hillTot >= 0.40) ||
        isRoughCoolCliff ||
        isRoughFracturedRockCliff)
    ) {
      accepted = false;
    }
    if (
      accepted &&
      (isMottledScrubTerrain(rawTileData, z, r.x, r.y, r.mpp, rUx, rUy, Math.max(-4.5, leftBoundU), Math.min(4.5, rightBoundU)) ||
        isIsotropicCoolRockyTerrain(rawTileData, z, r.x, r.y, r.mpp, rUx, rUy, 2.6, 0) ||
        isIsotropicFracturedRockyCliff(rawTileData, z, r.x, r.y, r.mpp, rUx, rUy, 2.6, 0))
    ) {
      accepted = false;
    }
  }
  if (accepted && osmHint.distM >= Math.max(3.4, osmHint.halfM - 1.4)) {
    if (isTipDarkCliffShadowNextToRoad(r, z, rUx, rUy, osmHint)) {
      accepted = false;
    }
    if (accepted && osmHint.distM >= Math.max(2.6, osmHint.halfM * 0.65)) {
      const rvX = -rUy;
      const rvY = rUx;
      let edgeTot = 0;
      let edgeRough = 0;
      let edgeNonRoad = 0;
      for (let dv = -4.5; dv <= 4.5 + 1e-6; dv += 0.6) {
        const fx = r.x + (rvX * dv) / r.mpp;
        const fy = r.y + (rvY * dv) / r.mpp;
        const rgb = sampleFromStore(rawTileData, z, fx, fy);
        if (!rgb) continue;
        const [tr, tg, tb] = rgb;
        if (isGreenFoliage(tr, tg, tb)) continue;
        const tLum = 0.299 * tr + 0.587 * tg + 0.114 * tb;
        const trb = tr - tb;
        const nU1 = sampleFromStore(rawTileData, z, fx + rUx * (0.5 / r.mpp), fy + rUy * (0.5 / r.mpp));
        const nU2 = sampleFromStore(rawTileData, z, fx - rUx * (0.5 / r.mpp), fy - rUy * (0.5 / r.mpp));
        const nV1 = sampleFromStore(rawTileData, z, fx + rvX * (0.5 / r.mpp), fy + rvY * (0.5 / r.mpp));
        const lU1 = nU1 ? 0.299 * nU1[0] + 0.587 * nU1[1] + 0.114 * nU1[2] : tLum;
        const lU2 = nU2 ? 0.299 * nU2[0] + 0.587 * nU2[1] + 0.114 * nU2[2] : tLum;
        const lV1 = nV1 ? 0.299 * nV1[0] + 0.587 * nV1[1] + 0.114 * nV1[2] : tLum;
        const maxJ = Math.max(Math.abs(tLum - lU1), Math.abs(tLum - lU2), Math.abs(tLum - lV1));
        edgeTot++;
        if (maxJ > 12 && !isRoadMarkingPixel(tr, tg, tb)) edgeRough++;
        if (
          (tLum <= 48 && trb <= 12) ||
          (trb >= 12 &&
            ((!isDarkSepiaAsphaltColor(tLum, trb) && !isConcrete) ||
              (maxJ > 12 && osmHint.distM >= Math.max(4.4, osmHint.halfM - 0.6))))
        ) {
          edgeNonRoad++;
        }
      }
      if (edgeTot >= 6 && edgeRough / edgeTot >= 0.45 && edgeNonRoad / edgeTot >= 0.40) {
        accepted = false;
      }
    }
  }

  if (!accepted && excessM <= 0) {
    excessM = Math.max(0.5, osmHint.distM - osmHint.halfM);
  }

  const polyRes = accepted
    ? ribbonPoly
    : buildClampedPolarPolygon(
        r.x,
        r.y,
        z,
        r.mpp,
        rUx,
        rUy,
        leftBoundU,
        rightBoundU,
        MAX_RAD_M,
        false,
        rawTileData
      );

  if (paintMask && accepted) {
    paintCircularRadarMask(
      z,
      ribbonRx,
      ribbonRy,
      r.mpp,
      ribbonPoly.effectiveMaxR,
      ribbonPoly.smoothR,
      rUx,
      rUy,
      leftBoundU - shiftU,
      rightBoundU - shiftU,
      colorCode,
      rawTileData,
      isConcrete
    );
  }

  const confidence: ConfidenceLevel = accepted ? 'media' : excessM <= 2.0 ? 'dudosa' : 'alta';
  const radar: SatRadarInfo = {
    polygon: polyRes.polygon,
    centerlinePts: [],
    maxRadiusM: polyRes.effectiveMaxR,
    minEdgeM: polyRes.minEdgeM,
    crossWidthM: rightBoundU - leftBoundU,
    limitsHit: ['Paso 3 · sin visibilidad satelital · respaldo OSM'],
    hasCenterline: false,
    accepted,
    roadConfirmed: accepted,
    pattern: 'osm_guide',
    stepUsed: 3,
    lineCount: 0,
    lineColors: [],
  };

  return {
    accepted,
    excessM,
    confidence,
    radar,
    corridorPolygon: accepted ? ribbonPoly.polygon : undefined,
    satRibbonConfirmed: false,
  };
}

async function pool<T>(
  items: T[],
  n: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await fn(items[i++]);
      }
    })
  );
}

async function probeSatZoom(rows: PointRow[], signal?: AbortSignal): Promise<number | null> {
  const v = rows.filter((r) => r.valid);
  if (!v.length) return null;
  const smp = [v[0], v[Math.floor(v.length / 2)], v[v.length - 1]];
  for (let z = ZMAX_SAT; z >= 17; z--) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const tiles = await Promise.all(
      smp.map((row) => {
        const P = proj(row.lat, row.lon, z);
        return loadRawSatTile(z, Math.floor(P[0] / 256), Math.floor(P[1] / 256));
      })
    );
    const ok = tiles.reduce((acc, res) => (!res.err && !res.placeholder ? acc + 1 : acc), 0);
    if (ok >= 2) return z;
  }
  return null;
}

interface SatWayGrid {
  cellDeg: number;
  cells: Map<number, number[]>;
  longIndices: number[];
  seenStamp: Uint32Array;
  stamp: number;
}

function satWayGridKey(cy: number, cx: number): number {
  return (cy + 20000) * 65536 + (cx + 40000);
}

function buildSatWayGrid(ways: OsmWay[], cellDeg: number = 0.01): SatWayGrid {
  const cells = new Map<number, number[]>();
  const longIndices: number[] = [];
  for (let w = 0; w < ways.length; w++) {
    const bb = ways[w].bb;
    const cy0 = Math.floor(bb[0] / cellDeg);
    const cy1 = Math.floor(bb[1] / cellDeg);
    const cx0 = Math.floor(bb[2] / cellDeg);
    const cx1 = Math.floor(bb[3] / cellDeg);
    if ((cy1 - cy0 + 1) * (cx1 - cx0 + 1) > 64) {
      longIndices.push(w);
      continue;
    }
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = satWayGridKey(cy, cx);
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push(w);
      }
    }
  }
  return {
    cellDeg,
    cells,
    longIndices,
    seenStamp: new Uint32Array(ways.length),
    stamp: 0,
  };
}

function initSatMasksAndCorridor(
  z: number,
  osmAvailable: boolean,
  ways?: OsmWay[],
  enabledGroups?: Record<RoadGroup, boolean>
) {
  Object.keys(rawTileData).forEach((key) => {
    if (!key.startsWith(`${z}/`)) return;
    const raw = rawTileData[key];
    if (!raw || raw.err || raw.placeholder || !raw.rgba) return;
    satTileData[key] = {
      bits: new Uint8Array(8192),
      colorMap: new Uint8Array(65536),
      placeholder: false,
    };
  });

  const useOsmFilter = Boolean(osmAvailable && ways && ways.length > 0 && enabledGroups);
  const padLat = CORRIDOR_METERS / 110574 + 1e-4;
  const hasEsriTiles = Object.keys(esriTileData).some((k) => {
    const t = esriTileData[k];
    return Boolean(t && !t.err && !t.placeholder && t.rgba);
  });
  const wayGrid = useOsmFilter && ways ? buildSatWayGrid(ways, 0.01) : undefined;
  return { useOsmFilter, padLat, hasEsriTiles, wayGrid };
}

function angDiffDeg180(a: number, b: number): number {
  const d = Math.abs(a - b) % 180;
  return d > 90 ? 180 - d : d;
}

interface BranchEvalOutcome {
  accepted: boolean;
  excessM: number;
  confidence: ConfidenceLevel;
  radar: SatRadarInfo;
  corridorPolygon?: [number, number][];
  googleOut: CircularRadarOutput;
  esriOut: CircularRadarOutput | null;
  gHasPattern: boolean;
  eHasPattern: boolean;
  osmClose: boolean | null;
}

function evaluateSingleBranch(
  r: PointRow,
  z: number,
  hasEsriTiles: boolean,
  cCode: number,
  osmHint: OsmGuideHint | undefined,
  paintMask: boolean,
  paintBranchRibbon: boolean
): BranchEvalOutcome {
  // PASO 1: Detectar líneas de vía (3_lines -> 2_lines -> dashed_center) y validar gota dentro de calzada
  const googleOut = runCircularRadar(rawTileData, r.x, r.y, z, r.mpp, cCode, false, osmHint);

  let esriOut: CircularRadarOutput | null = null;
  if (hasEsriTiles) {
    const eP = proj(r.lat, r.lon, ESRI_ZOOM);
    const eSc = mpp(r.lat, ESRI_ZOOM);
    if (sampleFromStore(esriTileData, ESRI_ZOOM, eP[0], eP[1])) {
      esriOut = runCircularRadar(esriTileData, eP[0], eP[1], ESRI_ZOOM, eSc, cCode, false, osmHint);
    }
  }

  const patternRank = (pat: RadarPattern): number =>
    pat === '3_lines' ? 3 : pat === '2_lines' ? 2 : pat === 'dashed_center' ? 1 : 0;

  const osmClose = osmHint ? osmHint.distM <= osmHint.halfM + 0.55 : null;
  const gRank = googleOut.roadConfirmed ? patternRank(googleOut.pattern) : 0;
  const esriTrustworthy = Boolean(
    esriOut &&
      esriOut.roadConfirmed &&
      (esriOut.pattern === 'dashed_center' || osmClose === true || (gRank > 0 && esriOut.accepted === googleOut.accepted))
  );
  const eRank = esriTrustworthy ? patternRank(esriOut!.pattern) : 0;
  const gHasPattern = gRank > 0;
  const eHasPattern = eRank > 0;

  let accepted = false;
  let radar = googleOut.radar!;
  let corridorPolygon = googleOut.corridorPolygon;
  let excessM = googleOut.excessM;
  let confidence: ConfidenceLevel = 'alta';

  const hasOsmGuide = Boolean(osmHint && osmHint.distM <= CORRIDOR_METERS);
  const activeOsmHint = hasOsmGuide ? osmHint : undefined;

  if (gHasPattern && gRank >= eRank && googleOut.accepted) {
    accepted = true;
    radar = googleOut.radar!;
    corridorPolygon = googleOut.corridorPolygon;
    excessM = googleOut.excessM;
    const farFromOsm = Boolean(osmHint && osmClose === false && osmHint.distM > osmHint.halfM + 2.5);
    const conflictWithEsri = Boolean(eHasPattern && !esriOut!.accepted);
    confidence = farFromOsm || conflictWithEsri ? 'dudosa' : (eHasPattern && esriOut!.accepted) || osmClose === true ? 'alta' : 'media';
    if (paintMask) {
      googleOut.paintMaskFn?.();
    }
  } else if (eHasPattern && esriOut?.radar && esriOut.accepted) {
    accepted = true;
    radar = esriOut.radar;
    corridorPolygon = esriOut.corridorPolygon;
    excessM = esriOut.excessM;
    confidence = osmClose === true ? 'alta' : 'dudosa';
    if (paintMask) {
      esriOut.paintMaskFn?.(z, r.x, r.y, r.mpp);
    }
  } else {
    // PASO 2: Vía asfaltada (respaldo prioritario sobre OSM cuando Paso 1 = 0 o fallo parcial en curva/vehículo)
    const allowStep2FromPartialPaso1 = Boolean(
      (gHasPattern || eHasPattern) &&
        !googleOut.accepted &&
        (!googleOut.tipRejectedOffRoad || googleOut.tipRejectedVehicle) &&
        !(
          ((googleOut.pattern === '3_lines' && (googleOut.radar?.crossWidthM ?? 0) >= 4.8) ||
            (googleOut.pattern === '2_lines' && (googleOut.radar?.crossWidthM ?? 0) >= 5.8)) &&
          !googleOut.tipRejectedVehicle
        )
    );
    const allowStep2FromZeroPaso1 = !gHasPattern && !eHasPattern;

    let step2Res: FallbackStepOutcome | null = null;
    if (allowStep2FromPartialPaso1 || allowStep2FromZeroPaso1) {
      step2Res = detectViaAsfaltada(r, z, activeOsmHint, cCode, false, paintBranchRibbon);
    }

    const tryWideShifted3LinesProbe = (): CircularRadarOutput | null => {
      if (
        !activeOsmHint ||
        isConcreteSurface(activeOsmHint.surface) ||
        activeOsmHint.branchLocked ||
        (!isIsotropicFracturedRockyCliff(rawTileData, z, r.x, r.y, r.mpp, activeOsmHint.ux, activeOsmHint.uy, 2.6, 0) &&
          !isIsotropicCoolRockyTerrain(rawTileData, z, r.x, r.y, r.mpp, activeOsmHint.ux, activeOsmHint.uy, 2.6, 0))
      ) {
        return null;
      }
      const probeOut = runCircularRadar(
        rawTileData,
        r.x,
        r.y,
        z,
        r.mpp,
        cCode,
        false,
        activeOsmHint,
        undefined,
        undefined,
        undefined,
        undefined,
        true
      );
      return probeOut.roadConfirmed && probeOut.pattern === '3_lines' && !probeOut.accepted ? probeOut : null;
    };

    if (step2Res && step2Res.satRibbonConfirmed && (allowStep2FromZeroPaso1 || step2Res.accepted)) {
      if (paintMask) {
        step2Res.paintMaskFn?.();
      }
      accepted = step2Res.accepted;
      radar = step2Res.radar;
      corridorPolygon = step2Res.corridorPolygon;
      excessM = step2Res.excessM;
      confidence = step2Res.confidence;
    } else if (gHasPattern && gRank >= eRank) {
      // If drop pin sits on fractured cliff rock and Paso 1 only saw a partial off-road band (e.g. 2_lines),
      // probe wider to recover the complete displaced 3_lines carriageway.
      const wideHit = !googleOut.accepted && gRank < 3 ? tryWideShifted3LinesProbe() : null;
      if (wideHit && wideHit.radar) {
        accepted = false;
        radar = wideHit.radar;
        corridorPolygon = wideHit.corridorPolygon;
        excessM = wideHit.excessM;
        confidence = 'alta';
      } else {
        // Mantener Paso 1 (p. ej. 3_lines claro con gota realmente en berma/tierra fuera de borde)
        accepted = googleOut.accepted;
        radar = googleOut.radar!;
        corridorPolygon = googleOut.corridorPolygon;
        excessM = googleOut.excessM;
        confidence =
          (eHasPattern && esriOut!.accepted === googleOut.accepted) || osmClose === googleOut.accepted ? 'alta' : 'media';
        if (paintMask) {
          googleOut.paintMaskFn?.();
        }
      }
    } else if (eHasPattern && esriOut?.radar) {
      accepted = esriOut.accepted;
      radar = esriOut.radar;
      corridorPolygon = esriOut.corridorPolygon;
      excessM = esriOut.excessM;
      confidence = osmClose === esriOut.accepted ? 'alta' : 'dudosa';
      if (paintMask) {
        esriOut.paintMaskFn?.(z, r.x, r.y, r.mpp);
      }
    } else if (!googleOut.tipRejectedOffRoad && activeOsmHint) {
      // Targeted wide shifted 3_lines probe when drop pin lands on fractured cliff rock beside a displaced OSM corridor
      const wideHit = tryWideShifted3LinesProbe();
      if (wideHit && wideHit.radar) {
        accepted = false;
        radar = wideHit.radar;
        corridorPolygon = wideHit.corridorPolygon;
        excessM = wideHit.excessM;
        confidence = 'alta';
      } else {
        // PASO 3: Contingencia OSM pura (último recurso cuando ni Paso 1 ni Paso 2 detectan la vía)
        const step3Res = applyPureOsmFallback(r, z, activeOsmHint, cCode, paintMask);
        accepted = step3Res.accepted;
        radar = step3Res.radar;
        corridorPolygon = step3Res.corridorPolygon;
        excessM = step3Res.excessM;
        confidence = step3Res.confidence;
      }
    } else {
      accepted = false;
      radar = googleOut.radar!;
      excessM = googleOut.excessM;
      confidence = 'alta';
    }
  }

  return {
    accepted,
    excessM,
    confidence,
    radar,
    corridorPolygon,
    googleOut,
    esriOut,
    gHasPattern,
    eHasPattern,
    osmClose,
  };
}

function mergeBranchCenterlineDots(
  branches: BranchEvalOutcome[],
  r: PointRow,
  z: number
): [number, number][] {
  const merged: [number, number][] = [];
  const mergedX: number[] = [];
  const mergedY: number[] = [];
  const minSepPx = Math.max(3.5, 1.15 / r.mpp);
  const minSepPxSq = minSepPx * minSepPx;
  for (const br of branches) {
    for (const pt of br.radar.centerlinePts) {
      if (merged.length >= 78) break;
      const pr = proj(pt[0], pt[1], z);
      let dup = false;
      for (let i = 0; i < merged.length; i++) {
        const dx = mergedX[i] - pr[0];
        const dy = mergedY[i] - pr[1];
        if (dx * dx + dy * dy < minSepPxSq) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        merged.push(pt);
        mergedX.push(pr[0]);
        mergedY.push(pr[1]);
      }
    }
  }
  return merged;
}

function processSatRow(
  r: PointRow,
  z: number,
  ctx: { useOsmFilter: boolean; padLat: number; hasEsriTiles: boolean; wayGrid?: SatWayGrid },
  ways?: OsmWay[],
  enabledGroups?: Record<RoadGroup, boolean>,
  enabledColors?: Record<RoadColor, boolean>
): void {
  const { useOsmFilter, padLat, hasEsriTiles, wayGrid } = ctx;
  r.satZoom = z;
  r.satDistPx = null;
  r.satExcessPx = null;
  r.satInside = false;
  r.satRoadWidthM = undefined;
  r.satConfidence = undefined;
  r.satRadar = undefined;
  r.dist = null;
  r.excess = null;
  if (!r.valid) return;

  const P = proj(r.lat, r.lon, z);
  r.x = P[0];
  r.y = P[1];
  r.mpp = mpp(r.lat, z);
  r.R = Math.min(130, Math.ceil(18 / r.mpp));

  let matchedWay = null as OsmWay | null;
  let bestOsmDistM = Infinity;
  let osmHint: OsmGuideHint | undefined;
  let junctionType: 'y' | 'ovalo' | undefined;
  let branchHints: OsmGuideHint[] = [];

  if (useOsmFilter) {
    const padLon = CORRIDOR_METERS / (111320 * Math.cos((r.lat * Math.PI) / 180)) + 1e-4;
    const pxScale = Math.pow(2, z - ZMAX);
    const nearbyCands: Array<{ hint: OsmGuideHint; deg: number; isOvalo: boolean; way: OsmWay; segIdx: number }> = [];
    let hasOvaloTag = false;

    const evalCandidateWay = (W: OsmWay) => {
      const isEnabled =
        enabledGroups![W.grp] && (!enabledColors || !W.roadColor || enabledColors[W.roadColor]);
      if (!isEnabled) return;
      const bb = W.bb;
      if (r.lat < bb[0] - padLat || r.lat > bb[1] + padLat || r.lon < bb[2] - padLon || r.lon > bb[3] + padLon) {
        return;
      }
      const isWayOvalo = W.junction === 'roundabout' || W.junction === 'circular';
      const pp = W.pp;
      for (let i = 0; i < pp.length - 1; i++) {
        const ax = pp[i][0] * pxScale;
        const ay = pp[i][1] * pxScale;
        const bx = pp[i + 1][0] * pxScale;
        const by = pp[i + 1][1] * pxScale;
        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) continue;
        let t = ((r.x - ax) * dx + (r.y - ay) * dy) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const px = ax + t * dx;
        const py = ay + t * dy;
        const distM = Math.hypot(r.x - px, r.y - py) * r.mpp;
        const len = Math.sqrt(lenSq);
        const vx = dx / len;
        const vy = dy / len;
        const ux = -vy;
        const uy = vx;
        const rawSigned = ((r.x - ax) * ux + (r.y - ay) * uy) * r.mpp;
        const signedOffM =
          Math.abs(rawSigned) <= distM + 0.05
            ? rawSigned
            : rawSigned >= 0
            ? distM
            : -distM;
        const hint: OsmGuideHint = {
          ux,
          uy,
          halfM: W.half,
          signedOffM,
          distM,
          kind: W.kind,
          surface: W.surface,
          junction: W.junction,
          wayId: W.id,
          name: W.name || undefined,
          ref: W.ref || undefined,
        };

        if (distM <= 36.0) {
          if (pp.length >= 3) {
            const walkM = 10.0 / r.mpp;
            let prevX = ax;
            let prevY = ay;
            let curBx = px;
            let curBy = py;
            let remBack = walkM;
            let dirBx = vx;
            let dirBy = vy;
            for (let k = i; k >= 0; k--) {
              const ex = pp[k][0] * pxScale;
              const ey = pp[k][1] * pxScale;
              const sdx = ex - curBx;
              const sdy = ey - curBy;
              const sLen = Math.hypot(sdx, sdy);
              if (sLen > 1e-3) {
                const fwdX = -sdx / sLen;
                const fwdY = -sdy / sLen;
                if (fwdX * dirBx + fwdY * dirBy < 0.64) break;
                if (sLen >= remBack) {
                  prevX = curBx + (sdx / sLen) * remBack;
                  prevY = curBy + (sdy / sLen) * remBack;
                  break;
                }
                remBack -= sLen;
                prevX = ex;
                prevY = ey;
                dirBx = fwdX;
                dirBy = fwdY;
              }
              curBx = ex;
              curBy = ey;
            }
            let nextX = bx;
            let nextY = by;
            let curFx = px;
            let curFy = py;
            let remFwd = walkM;
            let dirFx = vx;
            let dirFy = vy;
            for (let k = i + 1; k < pp.length; k++) {
              const ex = pp[k][0] * pxScale;
              const ey = pp[k][1] * pxScale;
              const sdx = ex - curFx;
              const sdy = ey - curFy;
              const sLen = Math.hypot(sdx, sdy);
              if (sLen > 1e-3) {
                const fwdX = sdx / sLen;
                const fwdY = sdy / sLen;
                if (fwdX * dirFx + fwdY * dirFy < 0.64) break;
                if (sLen >= remFwd) {
                  nextX = curFx + (sdx / sLen) * remFwd;
                  nextY = curFy + (sdy / sLen) * remFwd;
                  break;
                }
                remFwd -= sLen;
                nextX = ex;
                nextY = ey;
                dirFx = fwdX;
                dirFy = fwdY;
              }
              curFx = ex;
              curFy = ey;
            }
            const midX = (prevX + nextX) * 0.5;
            const midY = (prevY + nextY) * 0.5;
            const sagU = ((midX - px) * ux + (midY - py) * uy) * r.mpp;
            const halfChordM = Math.hypot(nextX - prevX, nextY - prevY) * 0.5 * r.mpp;
            if (halfChordM >= 3.0) {
              const rawK2 = sagU / (halfChordM * halfChordM + sagU * sagU);
              if (Math.abs(rawK2) >= 0.0025) {
                hint.curveQuadU = Math.sign(rawK2) * Math.min(0.052, Math.abs(rawK2));
              }
            }
          }

          if (isWayOvalo && distM <= 32.0) hasOvaloTag = true;
          const deg = ((Math.atan2(uy, ux) * 180) / Math.PI + 360) % 180;
          nearbyCands.push({ hint, deg, isOvalo: isWayOvalo, way: W, segIdx: i });
        }

        if (distM < bestOsmDistM) {
          bestOsmDistM = distM;
          matchedWay = W;
          osmHint = hint;
        }
      }
    };

    if (wayGrid) {
      const stamp = ++wayGrid.stamp;
      const cellDeg = wayGrid.cellDeg;
      const cy0 = Math.floor((r.lat - padLat) / cellDeg);
      const cy1 = Math.floor((r.lat + padLat) / cellDeg);
      const cx0 = Math.floor((r.lon - padLon) / cellDeg);
      const cx1 = Math.floor((r.lon + padLon) / cellDeg);
      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const bucket: number[] | undefined = wayGrid.cells.get(satWayGridKey(cy, cx));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const wIdx = bucket[b];
            if (wayGrid.seenStamp[wIdx] === stamp) continue;
            wayGrid.seenStamp[wIdx] = stamp;
            evalCandidateWay(ways![wIdx]);
          }
        }
      }
      for (let li = 0; li < wayGrid.longIndices.length; li++) {
        const wIdx = wayGrid.longIndices[li];
        if (wayGrid.seenStamp[wIdx] === stamp) continue;
        wayGrid.seenStamp[wIdx] = stamp;
        evalCandidateWay(ways![wIdx]);
      }
    } else {
      for (let w = 0; w < ways!.length; w++) {
        evalCandidateWay(ways![w]);
      }
    }

    // Strict OSM corridor gate when local OSM coverage exists: points beyond CORRIDOR_METERS cannot enter road,
    // while ALWAYS building a radar probe polygon centered on the drop tip so radar rings render cleanly.
    const localPadLat = 2000 / 110574;
    const localPadLon = 2000 / (111320 * Math.cos((r.lat * Math.PI) / 180));
    let hasLocalOsmWays = matchedWay !== null;
    if (!hasLocalOsmWays && wayGrid) {
      const stamp = ++wayGrid.stamp;
      const cellDeg = wayGrid.cellDeg;
      const cy0 = Math.floor((r.lat - localPadLat) / cellDeg);
      const cy1 = Math.floor((r.lat + localPadLat) / cellDeg);
      const cx0 = Math.floor((r.lon - localPadLon) / cellDeg);
      const cx1 = Math.floor((r.lon + localPadLon) / cellDeg);
      outerLocal: for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const bucket: number[] | undefined = wayGrid.cells.get(satWayGridKey(cy, cx));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const wIdx = bucket[b];
            if (wayGrid.seenStamp[wIdx] === stamp) continue;
            wayGrid.seenStamp[wIdx] = stamp;
            const W = ways![wIdx];
            if (!(r.lat < W.bb[0] - localPadLat || r.lat > W.bb[1] + localPadLat || r.lon < W.bb[2] - localPadLon || r.lon > W.bb[3] + localPadLon)) {
              hasLocalOsmWays = true;
              break outerLocal;
            }
          }
        }
      }
      if (!hasLocalOsmWays) {
        for (let li = 0; li < wayGrid.longIndices.length; li++) {
          const W = ways![wayGrid.longIndices[li]];
          if (!(r.lat < W.bb[0] - localPadLat || r.lat > W.bb[1] + localPadLat || r.lon < W.bb[2] - localPadLon || r.lon > W.bb[3] + localPadLon)) {
            hasLocalOsmWays = true;
            break;
          }
        }
      }
    } else if (!hasLocalOsmWays) {
      hasLocalOsmWays = ways!.some(
        (W) =>
          !(
            r.lat < W.bb[0] - localPadLat ||
            r.lat > W.bb[1] + localPadLat ||
            r.lon < W.bb[2] - localPadLon ||
            r.lon > W.bb[3] + localPadLon
          )
      );
    }

    if (hasLocalOsmWays && (!matchedWay || bestOsmDistM > CORRIDOR_METERS)) {
      r.satCorridorOk = false;
      r.dist = r.osmDist ?? null;
      r.excess = null;
      const outProbe = buildClampedPolarPolygon(
        r.x,
        r.y,
        z,
        r.mpp,
        1,
        0,
        -4.5,
        4.5,
        MAX_RAD_M,
        false,
        rawTileData
      );
      r.satRadar = {
        polygon: outProbe.polygon,
        centerlinePts: [],
        maxRadiusM: outProbe.effectiveMaxR,
        minEdgeM: outProbe.minEdgeM,
        crossWidthM: 0,
        limitsHit: [`fuera de corredor vial OSM (>${CORRIDOR_METERS} m)`],
        hasCenterline: false,
        accepted: false,
        roadConfirmed: false,
        pattern: 'none',
        lineCount: 0,
        lineColors: [],
        sources: {
          google: false,
          esri: null,
          osm: false,
          summary: `Google z${z} (✕) · Guía OSM (✕ >${CORRIDOR_METERS} m)`,
        },
      };
      return;
    }

    // Detect Y-junction (bifurcación/enlace) or Roundabout/Óvalo within the radar neighborhood
    const maxJunctionDistM = hasOvaloTag ? 32.0 : 22.0;
    const sortedCands = nearbyCands
      .filter((c) => c.hint.distM <= maxJunctionDistM)
      .sort((a, b) => a.hint.distM - b.hint.distM);

    const isSameWayContinuousCurve = (way: OsmWay, idxA: number, idxB: number): boolean => {
      const lo = Math.min(idxA, idxB);
      const hi = Math.max(idxA, idxB);
      if (lo === hi) return true;
      const pp = way.pp;
      let arcLenM = 0;
      for (let k = lo; k < hi; k++) {
        const d1x = (pp[k + 1][0] - pp[k][0]) * pxScale;
        const d1y = (pp[k + 1][1] - pp[k][1]) * pxScale;
        const l1 = Math.hypot(d1x, d1y);
        arcLenM += l1 * r.mpp;
        if (arcLenM > 95.0) return false;
        const d2x = (pp[k + 2]?.[0] - pp[k + 1][0]) * pxScale;
        const d2y = (pp[k + 2]?.[1] - pp[k + 1][1]) * pxScale;
        const l2 = Math.hypot(d2x, d2y);
        if (k < hi - 1 && l1 > 1e-3 && l2 > 1e-3) {
          const cosTurn = (d1x * d2x + d1y * d2y) / (l1 * l2);
          if (cosTurn < 0.72) return false;
        }
      }
      const spanEndM =
        Math.hypot((pp[hi][0] - pp[lo][0]) * pxScale, (pp[hi][1] - pp[lo][1]) * pxScale) * r.mpp;
      return spanEndM >= 4.0;
    };

    const pickedCands: typeof sortedCands = [];
    for (const c of sortedCands) {
      if (pickedCands.length >= 3) break;
      const distinctFromAll = pickedCands.every((p) => {
        if (!hasOvaloTag && !c.isOvalo && !p.isOvalo && p.way.id === c.way.id) {
          if (isSameWayContinuousCurve(c.way, p.segIdx, c.segIdx)) return false;
          return angDiffDeg180(p.deg, c.deg) >= 32;
        }
        const minSepDeg = hasOvaloTag || c.isOvalo || p.isOvalo ? 15 : 15;
        return angDiffDeg180(p.deg, c.deg) >= minSepDeg;
      });
      if (distinctFromAll) {
        pickedCands.push(c);
      }
    }

    if (hasOvaloTag || pickedCands.length >= 2) {
      junctionType = hasOvaloTag ? 'ovalo' : 'y';
      branchHints = pickedCands.map((c) => ({ ...c.hint, branchLocked: true }));
      // Ensure a simplified roundabout polyline still probes & draws across its curved arc
      if (hasOvaloTag && branchHints.length === 1) {
        const b0 = branchHints[0];
        const th2 = Math.atan2(b0.uy, b0.ux) + (28 * Math.PI) / 180;
        branchHints.push({
          ...b0,
          ux: Math.cos(th2),
          uy: Math.sin(th2),
          branchLocked: true,
        });
      }
    }

    if (matchedWay) {
      r.wayObj = matchedWay;
      r.wayId = matchedWay.id;
      r.road = matchedWay.name;
      r.roadColor = matchedWay.roadColor;
      r.roadType = matchedWay.roadType;
      r.half = matchedWay.half;
    }
  }

  r.satCorridorOk = true;
  const cCode = roadColorCode(matchedWay?.roadColor);

  let finalAccepted = false;
  let finalRadar: SatRadarInfo | undefined;
  let finalExcessM = 3.5;
  let finalConfidence: ConfidenceLevel = 'alta';
  let gHasPattern = false;
  let eHasPattern = false;
  let googleAccepted = false;
  let esriAccepted: boolean | null = null;
  let osmClose: boolean | null = matchedWay ? bestOsmDistM <= matchedWay.half + 0.55 : null;

  if (junctionType && branchHints.length >= 2) {
    // Y-junction or Roundabout/Óvalo mode: draw points on ALL diverging branches and analyze each with detection parameters
    const branches = branchHints.map((bh) =>
      evaluateSingleBranch(r, z, hasEsriTiles, cCode, bh, true, true)
    );
    const rankPat = (pat?: RadarPattern) =>
      pat === '3_lines' ? 3 : pat === '2_lines' ? 2 : pat === 'dashed_center' ? 1 : 0;

    finalAccepted = branches.some((b) => b.accepted);
    let primary = branches[0];
    if (finalAccepted) {
      const acceptedBranches = branches.filter((b) => b.accepted);
      acceptedBranches.sort((a, b) => rankPat(b.radar.pattern) - rankPat(a.radar.pattern));
      primary = acceptedBranches[0];
      finalExcessM = 0;
    } else {
      const sortedByDist = [...branches].sort((a, b) => a.excessM - b.excessM);
      primary = sortedByDist[0];
      finalExcessM = primary.excessM;
    }

    finalConfidence = primary.confidence;
    gHasPattern = branches.some((b) => b.gHasPattern);
    eHasPattern = branches.some((b) => b.eHasPattern);
    googleAccepted = branches.some((b) => b.googleOut.accepted);
    esriAccepted = branches.some((b) => b.esriOut != null)
      ? branches.some((b) => Boolean(b.esriOut?.accepted))
      : null;

    const mergedDots = mergeBranchCenterlineDots(branches, r, z);
    const extraPolygons: [number, number][][] = [];
    for (const br of branches) {
      if (br === primary) continue;
      const poly = br.corridorPolygon ?? br.radar.polygon;
      if (poly && poly.length >= 3) {
        extraPolygons.push(poly);
      }
    }

    finalRadar = {
      ...primary.radar,
      accepted: finalAccepted,
      centerlinePts: mergedDots.length > 0 ? mergedDots : primary.radar.centerlinePts,
      junctionType,
      extraPolygons: extraPolygons.length > 0 ? extraPolygons : undefined,
      limitsHit: [
        junctionType === 'ovalo' ? 'cruce en óvalo / rotonda (ambas vías)' : 'cruce en Y / bifurcación (ambas vías)',
        ...primary.radar.limitsHit,
      ],
    };
  } else {
    // Normal single-road analysis (1 pass with paintMask = true)
    const single = evaluateSingleBranch(r, z, hasEsriTiles, cCode, osmHint, true, false);
    finalAccepted = single.accepted;
    finalRadar = single.radar;
    finalExcessM = single.excessM;
    finalConfidence = single.confidence;
    gHasPattern = single.gHasPattern;
    eHasPattern = single.eHasPattern;
    googleAccepted = single.googleOut.accepted;
    esriAccepted = single.esriOut ? single.esriOut.accepted : null;
    osmClose = single.osmClose;

    const secVisual = !useOsmFilter ? single.googleOut.secondaryVisualOutput : undefined;
    if (secVisual && secVisual.roadConfirmed && secVisual.radar) {
      // Unmapped visual Y-fork detected in standalone satellite sweep (>= 24° separation)
      finalAccepted = single.accepted || secVisual.accepted;
      finalExcessM = finalAccepted ? 0 : Math.min(single.excessM, secVisual.excessM);
      const secBranch: BranchEvalOutcome = {
        accepted: secVisual.accepted,
        excessM: secVisual.excessM,
        confidence: finalAccepted ? 'media' : 'alta',
        radar: secVisual.radar,
        corridorPolygon: secVisual.corridorPolygon,
        googleOut: secVisual,
        esriOut: null,
        gHasPattern: true,
        eHasPattern: false,
        osmClose: null,
      };
      const primaryOutcome = single.accepted ? single : secVisual.accepted ? secBranch : single;
      const otherOutcome = primaryOutcome === single ? secBranch : single;
      const mergedDots = mergeBranchCenterlineDots([primaryOutcome, otherOutcome], r, z);
      const extraPoly = otherOutcome.corridorPolygon ?? otherOutcome.radar.polygon;

      finalRadar = {
        ...primaryOutcome.radar,
        accepted: finalAccepted,
        centerlinePts: mergedDots.length > 0 ? mergedDots : primaryOutcome.radar.centerlinePts,
        junctionType: 'y',
        extraPolygons: extraPoly && extraPoly.length >= 3 ? [extraPoly] : undefined,
        limitsHit: ['cruce en Y satelital (ambas vías)', ...primaryOutcome.radar.limitsHit],
      };
    }
  }

  if (finalRadar) {
    finalRadar.accepted = finalAccepted;
    const gTag = gHasPattern ? (googleAccepted ? '✓' : '✕') : 'sin líneas';
    const eTag = esriAccepted == null ? '—' : eHasPattern ? (esriAccepted ? '✓' : '✕') : 'sin líneas';
    const oTag = osmClose === null ? '—' : osmClose ? '✓' : '✕';
    finalRadar.sources = {
      google: googleAccepted,
      esri: esriAccepted,
      osm: osmClose,
      summary: `Google z${z} (${gTag}) · Esri z${ESRI_ZOOM} (${eTag}) · Guía OSM (${oTag})`,
    };
  }

  r.satRadar = finalRadar;
  r.satInside = finalAccepted;
  r.satRoadWidthM = finalRadar?.crossWidthM;
  r.satConfidence = finalConfidence;

  const exPx = finalAccepted ? 0 : finalExcessM / r.mpp;
  r.satDistPx = exPx;
  r.satExcessPx = exPx;
  r.dist = exPx;
  r.excess = exPx;

  if (!r.road && finalAccepted) {
    r.road = 'Vía detectada por radar satelital';
  }
}

export function computeSatDistances(
  rows: PointRow[],
  z: number,
  osmAvailable: boolean,
  ways?: OsmWay[],
  enabledGroups?: Record<RoadGroup, boolean>,
  enabledColors?: Record<RoadColor, boolean>
): void {
  const ctx = initSatMasksAndCorridor(z, osmAvailable, ways, enabledGroups);
  rows.forEach((r) => processSatRow(r, z, ctx, ways, enabledGroups, enabledColors));
}

export async function computeSatDistancesAsync(
  rows: PointRow[],
  z: number,
  osmAvailable: boolean,
  ways?: OsmWay[],
  enabledGroups?: Record<RoadGroup, boolean>,
  enabledColors?: Record<RoadColor, boolean>,
  onProgress?: (pct: number, msg: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const ctx = initSatMasksAndCorridor(z, osmAvailable, ways, enabledGroups);
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let lastYield = nowMs();
  for (let i = 0; i < rows.length; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    processSatRow(rows[i], z, ctx, ways, enabledGroups, enabledColors);
    const now = nowMs();
    if (now - lastYield >= 45 || i === rows.length - 1) {
      const pct = 93 + Math.round(((i + 1) / Math.max(1, rows.length)) * 6);
      onProgress?.(pct, `Procesando radar satelital… ${i + 1} de ${rows.length} puntos`);
      await new Promise((res) => setTimeout(res, 0));
      lastYield = nowMs();
    }
  }
}

export function recomputeSatWithCorridor(
  state: DatasetState,
  enabledGroups: Record<RoadGroup, boolean>,
  enabledColors?: Record<RoadColor, boolean>
): void {
  const z = state.zA || ZMAX_SAT;
  const osmAvailable = state.ways.length > 0;
  computeOsmDistances(state.rows, state.ways, enabledGroups, enabledColors);
  computeSatDistances(state.rows, z, osmAvailable, state.ways, enabledGroups, enabledColors);
}

export async function runSatelliteAnalysis(
  state: DatasetState,
  enabledGroups: Record<RoadGroup, boolean>,
  enabledColors: Record<RoadColor, boolean> | undefined,
  onProgress: (pct: number, msg: string) => void,
  signal?: AbortSignal
): Promise<{ usedZoom: number; osmAvailable: boolean }> {
  let osmAvailable = false;
  try {
    await runOsmAnalysis(
      state,
      enabledGroups,
      (pct, msg) => {
        onProgress(Math.round(pct * 0.30), `[1/3 Referencia OSM] ${msg}`);
      },
      signal,
      enabledColors
    );
    osmAvailable = state.ways.length > 0;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    osmAvailable = false;
  }

  onProgress(32, 'Buscando zoom máximo disponible en capa satelital…');
  const zProbe = await probeSatZoom(state.rows, signal);
  if (zProbe == null) {
    throw new Error('NO_SAT_TILES');
  }

  let used = zProbe;
  let bad = 0;
  let total = 0;
  let bestZ = zProbe;
  let bestBadFrac = Infinity;
  let bestBad = Infinity;
  let bestTotal = 0;

  for (let z = zProbe; z >= 17; z--) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const validRows = state.rows.filter((r) => r.valid);
    const need: Record<string, number> = {};
    const list: [number, number][] = [];
    const radarFetchMeters = 24;

    validRows.forEach((r) => {
      const P = proj(r.lat, r.lon, z);
      const rMpp = mpp(r.lat, z);
      const fetchR = Math.min(260, Math.ceil(radarFetchMeters / rMpp));
      r.x = P[0];
      r.y = P[1];
      r.mpp = rMpp;
      r.R = Math.min(130, Math.ceil(18 / rMpp));

      const x0 = Math.floor((r.x - fetchR) / 256);
      const x1 = Math.floor((r.x + fetchR) / 256);
      const y0 = Math.floor((r.y - fetchR) / 256);
      const y1 = Math.floor((r.y + fetchR) / 256);
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const k = `${z}/${tx}/${ty}`;
          if (!need[k]) {
            need[k] = 1;
            list.push([tx, ty]);
          }
        }
      }
    });

    if (list.length === 0) {
      bestZ = z;
      bestBad = 0;
      bestTotal = 0;
      bestBadFrac = 0;
      break;
    }

    let done = 0;
    bad = 0;
    total = list.length;

    await pool(
      list,
      12,
      async ([tx, ty]) => {
        const res = await loadRawSatTile(z, tx, ty);
        done++;
        if (res.err || res.placeholder) {
          bad++;
        }
        const pct = 32 + Math.round((done / total) * 42);
        onProgress(
          pct,
          `[2/3 Satelital Google z${z}] Cargando teselas… ${done} de ${total}`
        );
      },
      signal
    );

    const badFrac = total > 0 ? bad / total : 0;
    if (badFrac < bestBadFrac - 1e-6) {
      bestZ = z;
      bestBadFrac = badFrac;
      bestBad = bad;
      bestTotal = total;
    }
    if (bad === 0) break;
  }

  used = bestZ;
  bad = bestBad;
  total = bestTotal;

  if (total > 0 && bad > total * 0.5) {
    throw new Error('No se pudieron cargar imágenes satelitales en esta zona.');
  }

  const esriNeed: Record<string, number> = {};
  const esriList: [number, number][] = [];
  state.rows.forEach((r) => {
    if (!r.valid) return;
    const eP = proj(r.lat, r.lon, ESRI_ZOOM);
    const eMpp = mpp(r.lat, ESRI_ZOOM);
    const fetchR = Math.min(80, Math.ceil(18 / eMpp));
    const x0 = Math.floor((eP[0] - fetchR) / 256);
    const x1 = Math.floor((eP[0] + fetchR) / 256);
    const y0 = Math.floor((eP[1] - fetchR) / 256);
    const y1 = Math.floor((eP[1] + fetchR) / 256);
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const k = `${ESRI_ZOOM}/${tx}/${ty}`;
        if (!esriNeed[k]) {
          esriNeed[k] = 1;
          esriList.push([tx, ty]);
        }
      }
    }
  });

  if (esriList.length > 0) {
    let eDone = 0;
    await pool(
      esriList,
      12,
      async ([tx, ty]) => {
        await loadRawEsriTile(ESRI_ZOOM, tx, ty).catch(() => ({ err: 'load' as const }));
        eDone++;
        const pct = 74 + Math.round((eDone / esriList.length) * 18);
        onProgress(
          pct,
          `[3/3 Esri World Imagery z${ESRI_ZOOM}] Cruzando segunda fuente… ${eDone} de ${esriList.length}`
        );
      },
      signal
    );
  }

  onProgress(93, `Ejecutando radar circular de líneas viales (z${used} + Esri z${ESRI_ZOOM} + guía OSM)…`);
  await new Promise((r) => setTimeout(r, 0));
  await computeSatDistancesAsync(
    state.rows,
    used,
    osmAvailable,
    state.ways,
    enabledGroups,
    enabledColors,
    onProgress,
    signal
  );

  return { usedZoom: used, osmAvailable };
}
