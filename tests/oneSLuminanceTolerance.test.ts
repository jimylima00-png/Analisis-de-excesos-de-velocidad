/**
 * Tolerancia de luminancia 1S — tests dedicados del módulo aparte
 * (src/utils/oneSLuminanceTolerance.ts).
 *
 * Cubre:
 *  1) unidad pura del módulo (compuertas de exceso, identidad 1S, gota,
 *     puente gota→banda y meseta) con muestreadores sintéticos;
 *  2) E2E sintético: gota sobre asfalto oscuro cuya banda confirmada es el
 *     hombro claro adyacente → el rescate la acepta y rotula el radar;
 *  3) E2E sintético negativo: gota sobre terreno NE oscuro fuera de la vía →
 *     sigue rechazada (el rescate no se dispara);
 *  4) compuerta de corredor OSM (>45 m) intacta: el rescate no la toca;
 *  5) punto real -16.182022095, -73.750938416 (captura del usuario) con
 *     tiles realistas: aceptado con y sin OSM, y el módulo directo sobre
 *     sus píxeles devuelve la meseta de asfalto.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { OsmWay, PointRow, RoadColor, RoadGroup } from '../src/types/geo';
import { classifyPoints, mpp, proj, ZMAX_SAT } from '../src/utils/geoMath';
import { computeOsmDistances, toOsmWay } from '../src/utils/overpassAnalysis';
import {
  clearSatelliteCache,
  computeSatDistances,
  registerRawSatTileForTest,
  satTileData,
} from '../src/utils/satelliteAnalysis';
import {
  evaluateOneSLuminanceRescue,
  LIMITS_HIT_LABEL,
  ONE_S_ROAD_NAME_RE,
  type OneSLuminanceContext,
} from '../src/utils/oneSLuminanceTolerance';

const ALL_GROUPS: Record<RoadGroup, boolean> = { main: true, sec: true, local: true, svc: true };
const ALL_COLORS: Record<RoadColor, boolean> = { Azul: true, Verde: true, Rojo: true, Amarillo: true };
const M_PER_DEG_LAT = 110574;

function mPerDegLon(lat: number): number {
  return 111320 * Math.cos((lat * Math.PI) / 180);
}

function makePoint(id: number, lat: number, lon: number, plate = 'LUM-01'): PointRow {
  return {
    id,
    src: id,
    d: [plate, '2026-12-21 10:00:00', lat, lon, '95 km/h'],
    lat,
    lon,
    valid: true,
    plate,
    speed: '95 km/h',
    speedKmh: 95,
    timestamp: '2026-12-21 10:00:00',
    x: 0,
    y: 0,
    mpp: mpp(lat, ZMAX_SAT),
    R: 0,
    dist: null,
    excess: null,
    half: 0,
    wayId: null,
    road: '',
    roadColor: 'Azul',
    roadType: '',
    roadGroup: 'main',
    osmDist: null,
    osmExcess: null,
    osmHalf: 0,
    osmWayId: null,
    wayObj: null,
    inToleranceOnly: false,
    toleranceKm: null,
    tolDistance: null,
    inside: false,
    confidence: 'baja',
    excessLabel: '',
    satInside: false,
    satCorridorOk: null,
    satRoadWidthM: undefined,
    satConfidence: undefined,
    satRadar: undefined,
    satZoom: null,
    satDistPx: null,
    satExcessPx: null,
    rescued: false,
    note: null,
  } as unknown as PointRow;
}

function makeStraightWay(
  id: number,
  latA: number,
  lonA: number,
  latB: number,
  lonB: number,
  tags: Record<string, string>
): OsmWay {
  const way = toOsmWay({
    type: 'way',
    id,
    geometry: [
      { lat: latA, lon: lonA },
      { lat: latB, lon: lonB },
    ],
    tags,
  });
  assert.ok(way, 'Expected valid OsmWay');
  return way;
}

/** Renderiza teselas sintéticas ±28 m alrededor de lat/lon con callback (uM = a lo ancho, vM = a lo largo). */
function populateSatNeighborhood(
  lat: number,
  lon: number,
  z: number,
  perpDeg: number,
  pixelColor: (uM: number, vM: number) => [number, number, number]
): void {
  const [rx, ry] = proj(lat, lon, z);
  const scale = mpp(lat, z);
  const radPx = Math.ceil(28 / scale);
  const x0 = Math.floor((rx - radPx) / 256);
  const x1 = Math.floor((rx + radPx) / 256);
  const y0 = Math.floor((ry - radPx) / 256);
  const y1 = Math.floor((ry + radPx) / 256);
  const th = (perpDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const rgba = new Uint8ClampedArray(256 * 256 * 4);
      for (let py = 0; py < 256; py++) {
        const wy = ty * 256 + py + 0.5;
        for (let px = 0; px < 256; px++) {
          const wx = tx * 256 + px + 0.5;
          const dxM = (wx - rx) * scale;
          const dyM = (wy - ry) * scale;
          const uM = dxM * ux + dyM * uy;
          const vM = dxM * vx + dyM * vy;
          const [r, g, b] = pixelColor(uM, vM);
          const off = (py * 256 + px) * 4;
          rgba[off] = r;
          rgba[off + 1] = g;
          rgba[off + 2] = b;
          rgba[off + 3] = 255;
        }
      }
      registerRawSatTileForTest(`${z}/${tx}/${ty}`, rgba);
    }
  }
}

function countPaintedBits(): number {
  let total = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < 65536; i++) {
      if ((tile.bits[i >> 3] >> (i & 7)) & 1) total++;
    }
  }
  return total;
}

function noNoise(): boolean {
  return false;
}

/** Escena positiva: asfalto oscuro + hombro claro (banda falsa) + terreno NE de luminancia media. */
const SYN_LAT = -16.3;
const SYN_LON = -73.6;
const SYN_PERP_DEG = 64;

function paintShoulderLockScene(): void {
  populateSatNeighborhood(SYN_LAT, SYN_LON, ZMAX_SAT, SYN_PERP_DEG, (uM, vM) => {
    const d = Math.round(Math.sin(uM * 2.1 + vM * 1.3) * 5);
    if (uM >= -3.2 && uM <= 3.2) return [70 + d, 66 + d, 62 + d]; // asfalto oscuro (p50 ~70)
    if (uM > 3.2 && uM <= 8.4) return [150, 146, 138]; // hombro claro: banda falsa (5.2 m)
    if (uM > 8.4 && uM <= 13) return [44, d + 47, 52]; // franja oscura exterior
    return [98 + d, 102 + d, 96 + d]; // terreno NE ~100 (borde débil)
  });
}

/** Escena negativa: terreno NE claramente distinguible (lum 102-114) para el guardián. */
function paintDarkTerrainScene(): void {
  populateSatNeighborhood(SYN_LAT, SYN_LON, ZMAX_SAT, SYN_PERP_DEG, (uM, vM) => {
    const d = Math.round(Math.sin(uM * 2.1 + vM * 1.3) * 5);
    if (uM >= -3.2 && uM <= 3.2) return [70 + d, 66 + d, 62 + d];
    if (uM > 3.2 && uM <= 8.4) return [150, 146, 138];
    if (uM > 8.4 && uM <= 13) return [44, d + 47, 52];
    return [106 + d, 110 + d, 104 + d]; // terreno NE 101-115 → fracción ≤100 muy baja
  });
}

function offsetPoint(id: number, lat: number, lon: number, perpDeg: number, uM: number, plate: string): PointRow {
  const th = (perpDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const pLat = lat - (uM * uy) / M_PER_DEG_LAT;
  const pLon = lon + (uM * ux) / mPerDegLon(lat);
  return makePoint(id, pLat, pLon, plate);
}

// ---------------------------------------------------------------------------
// 1) Unidad pura del módulo
// ---------------------------------------------------------------------------

/** Muestreador sintético: asfalto [aLum..bLum] en u∈[u0,u1], banda brillante más allá. */
function synthSampler(opts: {
  asphaltU: [number, number];
  asphaltLum: [number, number];
  brightU?: [number, number];
  brightLum?: number;
  outerLum?: number;
}): (uM: number, vM: number) => [number, number, number] {
  const { asphaltU, asphaltLum, brightU, brightLum = 150, outerLum = 50 } = opts;
  return (uM) => {
    const lum = (lo: number, hi: number, u: number) => lo + ((Math.round(u * 7) % 5) * (hi - lo)) / 4;
    if (uM >= asphaltU[0] && uM <= asphaltU[1]) {
      const l = lum(asphaltLum[0], asphaltLum[1], uM);
      return [l, l - 3, l - 6];
    }
    if (brightU && uM > brightU[0] && uM <= brightU[1]) return [brightLum, brightLum - 4, brightLum - 10];
    return [outerLum, outerLum + 3, outerLum + 1];
  };
}

function baseCtx(overrides: Partial<OneSLuminanceContext>): OneSLuminanceContext {
  return {
    sampleAt: synthSampler({ asphaltU: [-6, 5.25], asphaltLum: [64, 82] }),
    isNoise: noNoise,
    bandAxis: { ux: 1, uy: 0 },
    bandSide: 1,
    excessM: 5.25,
    wayName: null,
    osmDistM: null,
    osmHalfM: null,
    ...overrides,
  };
}

test('unidad: gota sobre asfalto oscuro con banda de hombro a 5.25 m → rescatada', () => {
  const res = evaluateOneSLuminanceRescue(
    baseCtx({ sampleAt: synthSampler({ asphaltU: [-6, 5.25], asphaltLum: [64, 82], brightU: [5.25, 9.5] }) })
  );
  assert.ok(res, 'debe rescatar la gota sobre asfalto oscuro');
  assert.ok(res.tipAsphaltFrac >= 0.75, `fracción de gota ${res.tipAsphaltFrac.toFixed(2)}`);
  assert.ok(res.bridgeAsphaltFrac >= 0.7, `fracción de puente ${res.bridgeAsphaltFrac.toFixed(2)}`);
  assert.ok(res.plateauRightU >= 4 && res.plateauRightU <= 7, `meseta derecha ${res.plateauRightU}`);
  assert.ok(res.plateauLeftU <= -5, `meseta izquierda ${res.plateauLeftU}`);
});

test('unidad: exceso fuera de rango [3,12] → sin rescate', () => {
  assert.equal(evaluateOneSLuminanceRescue(baseCtx({ excessM: 2.5 })), null, 'exceso corto');
  assert.equal(evaluateOneSLuminanceRescue(baseCtx({ excessM: 14 })), null, 'exceso lejano');
});

test('unidad: con guía OSM la gota debe ser vía 1S y estar claramente dentro del semiancho', () => {
  const goodRoad = synthSampler({ asphaltU: [-6, 5.25], asphaltLum: [64, 82], brightU: [5.25, 9.5] });
  assert.ok(
    evaluateOneSLuminanceRescue(
      baseCtx({ sampleAt: goodRoad, wayName: 'Panamericana Sur', osmDistM: 1.3, osmHalfM: 5.2 })
    ),
    '1S con gota a 1.3 m del eje → rescatada'
  );
  assert.equal(
    evaluateOneSLuminanceRescue(
      baseCtx({ sampleAt: goodRoad, wayName: 'Carretera 30A', osmDistM: 1.3, osmHalfM: 5.2 })
    ),
    null,
    'nombre no 1S → bloqueado'
  );
  assert.equal(
    evaluateOneSLuminanceRescue(
      baseCtx({ sampleAt: goodRoad, wayName: 'Panamericana Sur', osmDistM: 4.9, osmHalfM: 5.2 })
    ),
    null,
    'gotero a 4.9 m de un semiancho de 5.2 (banquina) → bloqueado'
  );
  assert.equal(
    evaluateOneSLuminanceRescue(
      baseCtx({ sampleAt: goodRoad, wayName: 'Panamericana Sur', osmDistM: null, osmHalfM: null })
    ),
    null,
    'identidad sin distancias → bloqueado'
  );
});

test('unidad: gota sobre hombro claro o material no asfáltico → sin rescate', () => {
  // Gota a mitad del hombro (el disco de 1.6 m cae en material lum 150)
  const onShoulder = synthSampler({ asphaltU: [-12, -6], asphaltLum: [64, 82], brightU: [-6, 12], brightLum: 150 });
  assert.equal(evaluateOneSLuminanceRescue(baseCtx({ sampleAt: onShoulder, excessM: 6 })), null, 'hombro claro');
  // Sombra profunda (lum < 40)
  const shadow = (): [number, number, number] => [22, 24, 27];
  assert.equal(evaluateOneSLuminanceRescue(baseCtx({ sampleAt: shadow })), null, 'sombra profunda');
  // Todo ruido (agua/vegetación) → sin píxeles válidos
  assert.equal(
    evaluateOneSLuminanceRescue(baseCtx({ isNoise: () => true })),
    null,
    'píxeles todos ruido'
  );
});

test('unidad: puente roto por hombro claro entre gota y banda → sin rescate', () => {
  // Asfalto solo hasta u=1.6 (disco de gota OK) y luego hombro claro hasta la banda
  const broken = synthSampler({ asphaltU: [-6, 1.6], asphaltLum: [64, 82], brightU: [1.6, 5.25], brightLum: 150 });
  assert.equal(evaluateOneSLuminanceRescue(baseCtx({ sampleAt: broken, excessM: 5.25 })), null);
});

test('unidad: regex de identidad 1S', () => {
  for (const name of ['Panamericana Sur', '1S', 'PE-1S', '1SF', 'Ruta 1S']) {
    assert.ok(ONE_S_ROAD_NAME_RE.test(name), `${name} debe ser 1S`);
  }
  for (const name of ['Carretera 30A', 'Vía Expresa', 'Carretera Longitudinal de la Sierra', '']) {
    assert.ok(!ONE_S_ROAD_NAME_RE.test(name), `${name} no debe ser 1S`);
  }
});

// ---------------------------------------------------------------------------
// 2) E2E sintético positivo: el rescate acepta la gota y rotula el radar
// ---------------------------------------------------------------------------

test('E2E: gota sobre asfalto oscuro con banda falsa en hombro claro → aceptada por Tolerancia luminancia 1S', () => {
  clearSatelliteCache();
  paintShoulderLockScene();
  const pt = makePoint(51001, SYN_LAT, SYN_LON, 'LUM-POS');
  computeSatDistances([pt], ZMAX_SAT, false);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satInside, true, `la gota debe quedar dentro (radar: ${JSON.stringify(pt.satRadar?.limitsHit)})`);
  assert.equal(pt.inside, true);
  assert.ok(
    pt.satRadar?.limitsHit?.some((l) => l.includes('Tolerancia luminancia 1S')),
    `limitsHit debe rotular el rescate, obtuvo: ${JSON.stringify(pt.satRadar?.limitsHit)}`
  );
  assert.equal(pt.satConfidence, 'dudosa', 'rescate automático → confianza dudosa (auditable)');
  assert.ok(countPaintedBits() > 0, 'debe pintar la máscara verde sobre la meseta de asfalto');
  assert.equal(pt.satRadar?.accepted, true);
  assert.equal(pt.satRadar?.roadConfirmed, true);
});

// ---------------------------------------------------------------------------
// 3) E2E sintético negativo: terreno NE fuera de la vía → sigue rechazada
// ---------------------------------------------------------------------------

test('E2E: gota sobre terreno NE oscuro fuera de la vía → NO se rescatada', () => {
  clearSatelliteCache();
  paintDarkTerrainScene();
  const pt = offsetPoint(51002, SYN_LAT, SYN_LON, SYN_PERP_DEG, -7, 'LUM-NEG');
  computeSatDistances([pt], ZMAX_SAT, false);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satInside, false, `terreno a 7 m fuera debe seguir rechazado (radar: ${JSON.stringify(pt.satRadar?.limitsHit)})`);
  assert.equal(pt.inside, false);
  assert.ok(
    !pt.satRadar?.limitsHit?.some((l) => l.includes('Tolerancia luminancia 1S')),
    'el rescate no debe dispararse'
  );
  assert.equal(countPaintedBits(), 0, 'sin máscara verde en punto rechazado');
});

// ---------------------------------------------------------------------------
// 4) Compuesta de corredor OSM: el rescate no toca la compuerta >45 m
// ---------------------------------------------------------------------------

test('E2E: vía 1S a 60 m dispara la compuerta de corredor y el rescate queda fuera', () => {
  clearSatelliteCache();
  paintShoulderLockScene();
  const mLon = mPerDegLon(SYN_LAT);
  const th = (SYN_PERP_DEG * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const shift = 60;
  const cLat = SYN_LAT - (uy * shift) / M_PER_DEG_LAT;
  const cLon = SYN_LON + (ux * shift) / mLon;
  const L = 45;
  // Conversión correcta screen→geo: lat invierte y, lon no (patrón de la suite).
  const way = makeStraightWay(
    51050,
    cLat + (vy * L) / M_PER_DEG_LAT,
    cLon - (vx * L) / mLon,
    cLat - (vy * L) / M_PER_DEG_LAT,
    cLon + (vx * L) / mLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', lanes: '2' }
  );
  const pt = makePoint(51003, SYN_LAT, SYN_LON, 'LUM-CORR');
  computeOsmDistances([pt], [way], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([pt], ZMAX_SAT, true, [way], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satCorridorOk, false, 'la vía a 60 m debe quedar fuera del corredor');
  assert.equal(pt.satInside, false);
  assert.equal(pt.inside, false);
  assert.ok(
    pt.satRadar?.limitsHit?.some((l) => l.includes('fuera de corredor')),
    `limitsHit de corredor, obtuvo: ${JSON.stringify(pt.satRadar?.limitsHit)}`
  );
  assert.equal(countPaintedBits(), 0, 'la compuerta de corredor no pinta máscara');
});

// ---------------------------------------------------------------------------
// 5) Punto real del usuario (captura road1s_edge_point.png)
// ---------------------------------------------------------------------------

const REAL_LAT = -16.182022095;
const REAL_LON = -73.750938416;
const REAL_CX = 371;
const REAL_CY = 290;
const REAL_PERP_DEG = 122.64;

function readFixturePng(): { w: number; h: number; rgba: Uint8ClampedArray } {
  const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'road1s_edge_point.png');
  const buf = fs.readFileSync(filePath);
  let off = 8;
  let w = 0;
  let h = 0;
  let colType = 6;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = colType === 6 ? 4 : colType === 2 ? 3 : 1;
  const stride = w * ch;
  const out = new Uint8ClampedArray(h * w * 4);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = new Uint8Array(stride);
    const prev = y > 0 ? undefined : undefined; // se resuelve abajo con out
    void prev;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = y > 0 ? out[(y - 1) * w * 4 + x] : 0;
      const c = x >= ch && y > 0 ? out[(y - 1) * w * 4 + x - ch] : 0;
      let v = line[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[x] = v;
    }
    for (let x = 0; x < w; x++) {
      const si = x * ch;
      const di = (y * w + x) * 4;
      out[di] = cur[si];
      out[di + 1] = ch >= 3 ? cur[si + 1] : cur[si];
      out[di + 2] = ch >= 3 ? cur[si + 2] : cur[si];
      out[di + 3] = 255;
    }
  }
  return { w, h, rgba: out };
}

/**
 * Elimina SOLO los overlays de la app (pin #dc2626, trazo del polígono,
 * cajas pin/escudo) conservando la etiqueta de Google: así quedan los tiles
 * tal cual los sirve Google en un análisis real.
 */
function removeAppOverlays(img: { w: number; h: number; rgba: Uint8ClampedArray }): void {
  const { w, h, rgba } = img;
  const idx = (x: number, y: number) => (y * w + x) * 4;
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = idx(x, y);
      const r = rgba[i];
      const g = rgba[i + 1];
      const lum = 0.299 * r + 0.587 * g + 0.114 * rgba[i + 2];
      const redOverlay = r - g >= 35 && r >= 100 && lum <= 175;
      const inPinBox = x >= 350 && x <= 392 && y >= 246 && y <= 298;
      const inShieldBox = x >= 384 && x <= 422 && y >= 289 && y <= 321;
      if (redOverlay || inPinBox || inShieldBox) mask[y * w + x] = 1;
    }
  }
  for (let iter = 0; iter < 90; iter++) {
    let pending = 0;
    const next = Uint8Array.from(mask);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!mask[y * w + x]) continue;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let n = 0;
        for (const [nx, ny] of [
          [x + 1, y],
          [x - 1, y],
          [x, y + 1],
          [x, y - 1],
        ]) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h || mask[ny * w + nx]) continue;
          const j = idx(nx, ny);
          sr += rgba[j];
          sg += rgba[j + 1];
          sb += rgba[j + 2];
          n++;
        }
        if (n >= 2) {
          const i = idx(x, y);
          rgba[i] = sr / n;
          rgba[i + 1] = sg / n;
          rgba[i + 2] = sb / n;
          next[y * w + x] = 0;
        } else {
          pending++;
        }
      }
    }
    mask.set(next);
    if (pending === 0) break;
  }
}

/** Proyecta los píxeles de la captura a teselas z20 con el pliegue v (±60 px) ya calibrado. */
function populateFromFixture(img: { w: number; h: number; rgba: Uint8ClampedArray }): void {
  const [crx, cry] = proj(REAL_LAT, REAL_LON, ZMAX_SAT);
  const sc = mpp(REAL_LAT, ZMAX_SAT);
  const scalePxPerM = 1 / sc;
  const th = (REAL_PERP_DEG * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const tx0 = Math.floor(crx / 256) - 1;
  const ty0 = Math.floor(cry / 256) - 1;
  for (let dy = 0; dy < 3; dy++) {
    for (let dx = 0; dx < 3; dx++) {
      const tx = tx0 + dx;
      const ty = ty0 + dy;
      const tile = new Uint8ClampedArray(256 * 256 * 4);
      for (let py = 0; py < 256; py++) {
        for (let px = 0; px < 256; px++) {
          const wx = tx * 256 + px + 0.5;
          const wy = ty * 256 + py + 0.5;
          const uM = (wx - crx) * sc * ux + (wy - cry) * sc * uy;
          const vM = (wx - crx) * sc * vx + (wy - cry) * sc * vy;
          const uPx = uM * scalePxPerM;
          const S = 60;
          const per = 4 * S;
          let m = (((vM * scalePxPerM + S) % per) + per) % per;
          if (m > 2 * S) m = per - m;
          const vPx = m - S;
          const sx = Math.max(0, Math.min(img.w - 1, Math.round(REAL_CX + ux * uPx + vx * vPx)));
          const sy = Math.max(0, Math.min(img.h - 1, Math.round(REAL_CY + uy * uPx + vy * vPx)));
          const si = (sy * img.w + sx) * 4;
          const di = (py * 256 + px) * 4;
          tile[di] = img.rgba[si];
          tile[di + 1] = img.rgba[si + 1];
          tile[di + 2] = img.rgba[si + 2];
          tile[di + 3] = 255;
        }
      }
      registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
    }
  }
}

function realFixtureImage(): { w: number; h: number; rgba: Uint8ClampedArray } {
  const img = readFixturePng();
  removeAppOverlays(img);
  return img;
}

test('punto real (captura): aceptado en modo independiente con tiles realistas', () => {
  clearSatelliteCache();
  const img = realFixtureImage();
  populateFromFixture(img);
  const pt = makePoint(52001, REAL_LAT, REAL_LON, 'REAL-VIS');
  computeSatDistances([pt], ZMAX_SAT, false);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satCorridorOk, true);
  assert.equal(pt.satInside, true, `debe quedar dentro (radar: ${JSON.stringify(pt.satRadar?.limitsHit)})`);
  assert.equal(pt.inside, true);
  assert.ok(countPaintedBits() > 0, 'máscara verde sobre la calzada');
});

test('punto real (captura): aceptado con guía OSM 1S alineada', () => {
  clearSatelliteCache();
  const img = realFixtureImage();
  populateFromFixture(img);
  const mLon = mPerDegLon(REAL_LAT);
  const th = (REAL_PERP_DEG * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const L = 45;
  const way = makeStraightWay(
    52050,
    REAL_LAT + (vy * L) / M_PER_DEG_LAT,
    REAL_LON - (vx * L) / mLon,
    REAL_LAT - (vy * L) / M_PER_DEG_LAT,
    REAL_LON + (vx * L) / mLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', lanes: '2' }
  );
  const pt = makePoint(52002, REAL_LAT, REAL_LON, 'REAL-OSM');
  computeOsmDistances([pt], [way], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([pt], ZMAX_SAT, true, [way], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satCorridorOk, true);
  assert.equal(pt.satInside, true, `debe quedar dentro (radar: ${JSON.stringify(pt.satRadar?.limitsHit)})`);
  assert.equal(pt.inside, true);
});

test('punto real (captura): el módulo sobre sus píxeles devuelve la meseta de asfalto', () => {
  const img = realFixtureImage();
  const th = (REAL_PERP_DEG * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const sc = mpp(REAL_LAT, ZMAX_SAT);
  const ppm = 1 / sc;
  const sampleAt = (uM: number, vM: number): [number, number, number] => {
    const sx = Math.round(REAL_CX + (ux * uM + vx * vM) * ppm);
    const sy = Math.round(REAL_CY + (uy * uM + vy * vM) * ppm);
    if (sx < 0 || sy < 0 || sx >= img.w || sy >= img.h) return [0, 0, 0];
    const i = (sy * img.w + sx) * 4;
    return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
  };
  const res = evaluateOneSLuminanceRescue({
    sampleAt,
    isNoise: noNoise,
    bandAxis: { ux, uy },
    bandSide: 1,
    excessM: 5.25,
    wayName: null,
    osmDistM: null,
    osmHalfM: null,
  });
  assert.ok(res, 'los píxeles reales deben satisfacer el rescate');
  assert.ok(res.tipAsphaltFrac >= 0.75, `gotero fracción ${res.tipAsphaltFrac.toFixed(2)}`);
  assert.ok(res.bridgeAsphaltFrac >= 0.7, `puente fracción ${res.bridgeAsphaltFrac.toFixed(2)}`);
  assert.ok(res.plateauRightU >= 4, `meseta hacia el hombro ${res.plateauRightU}`);
  assert.equal(LIMITS_HIT_LABEL.includes('1S'), true);
});
