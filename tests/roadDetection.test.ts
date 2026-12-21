import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createSampleDataset } from '../src/data/samplePoints';
import {
  getPeruRoadCenterToEdgeM,
  isConcreteSurface,
  isUnpavedSurface,
} from '../src/data/peruRoadsGeometry';
import * as XLSX from 'xlsx';
import type { OsmWay, PointRow, RoadColor, RoadGroup } from '../src/types/geo';
import {
  buildReportRow,
  buildReportWorkbookBytes,
  DIAG_HEADERS,
  extractPlateKeys,
  getPointPopupSummary,
  parseCoord,
  parsePlateAssignmentsWorkbook,
  parseWorkbook,
  REPORT_HEADERS,
  resolveReportColumns,
  summarizeAssignmentMatches,
} from '../src/utils/excel';
import { classifyPoints, isEffectiveInside, mpp, proj, ZMAX, ZMAX_SAT } from '../src/utils/geoMath';
import { computeOsmDistances, toOsmWay } from '../src/utils/overpassAnalysis';
import {
  clearSatelliteCache,
  computeSatDistances,
  computeSatDistancesAsync,
  registerRawSatTileForTest,
  satTileData,
} from '../src/utils/satelliteAnalysis';

const ALL_GROUPS: Record<RoadGroup, boolean> = { main: true, sec: true, local: true, svc: true };
const MAIN_ONLY: Record<RoadGroup, boolean> = { main: true, sec: false, local: false, svc: false };
const ALL_COLORS: Record<RoadColor, boolean> = { Azul: true, Verde: true, Rojo: true, Amarillo: true };

function makePoint(id: number, lat: number, lon: number, plate = 'TEST-01'): PointRow {
  return {
    id,
    src: id,
    d: [plate, '2026-10-14 10:00:00', lat, lon, '90 km/h'],
    lat,
    lon,
    valid: true,
    plate,
    speed: '90 km/h',
    speedKmh: 90,
    timestamp: '2026-10-14 10:00:00',
    x: 0,
    y: 0,
    mpp: mpp(lat, ZMAX_SAT),
    R: 0,
    dist: null,
    excess: null,
    half: 0,
    wayId: null,
    wayObj: null,
    road: '',
    roadColor: null,
    roadType: null,
    inside: false,
    rescued: false,
    confidence: 'alta',
    manualOverride: null,
  };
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

/**
 * Renders a synthetic 256x256 tile neighborhood (covering all tiles touched within ±35m of lat/lon)
 * using an exact perpendicular distance callback (uM = across road in meters, vM = along road in meters).
 */
function populateSatNeighborhood(
  lat: number,
  lon: number,
  z: number,
  bearingDeg: number,
  pixelColor: (uM: number, vM: number) => [number, number, number]
): void {
  const [rx, ry] = proj(lat, lon, z);
  const scale = mpp(lat, z);
  const radPx = Math.ceil(28 / scale);
  const x0 = Math.floor((rx - radPx) / 256);
  const x1 = Math.floor((rx + radPx) / 256);
  const y0 = Math.floor((ry - radPx) / 256);
  const y1 = Math.floor((ry + radPx) / 256);

  const th = (bearingDeg * Math.PI) / 180;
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

test('Regression image_d7b8b83e: dry cool-grey riverbed near cliff shadow is rejected WITH and WITHOUT OSM', () => {
  clearSatelliteCache();
  const lat = -16.405;
  const lon = -71.535;

  // Simulate dry pale riverbed wash (lum ~178, r-b = -8) with dark cliff wall shadow along u in [-3.4, -2.5] and pale silt bands
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM) => {
    if (uM >= -3.6 && uM <= -2.6) return [42, 46, 52]; // cliff shadow seam
    if (Math.abs(uM - 3.6) <= 0.18) return [205, 210, 216]; // bright pale gravel ridge
    if (Math.abs(uM) <= 0.15) return [198, 203, 210]; // pale alluvial streak
    return [174, 178, 184]; // cool-grey riverbed sand (lum ~177, r-b = -10)
  });

  // Case A: PE-34A highway exists >115m north -> strict OSM corridor gate must reject immediately
  const farWay = makeStraightWay(3401, lat + 0.0011, lon - 0.003, lat + 0.0011, lon + 0.003, {
    highway: 'trunk',
    name: 'Carretera Interoceánica Sur',
    ref: 'PE-34A',
  });
  const ptWithOsm = makePoint(1, lat, lon, 'PE34-FAR');
  computeOsmDistances([ptWithOsm], [farWay], MAIN_ONLY, ALL_COLORS);
  computeSatDistances([ptWithOsm], ZMAX_SAT, true, [farWay], MAIN_ONLY, ALL_COLORS);
  classifyPoints([ptWithOsm], 0, 'sat', false);

  assert.equal(ptWithOsm.satCorridorOk, false);
  assert.equal(ptWithOsm.satInside, false);
  assert.equal(ptWithOsm.inside, false);

  // Case B: Standalone satellite radar WITHOUT OSM -> bright cool-grey riverbed & cliff shadow must NOT match asphalt lines
  const ptNoOsm = makePoint(2, lat, lon, 'RIVERBED-NO-OSM');
  computeSatDistances([ptNoOsm], ZMAX_SAT, false);
  classifyPoints([ptNoOsm], 0, 'sat', false);

  assert.equal(ptNoOsm.satInside, false);
  assert.equal(ptNoOsm.inside, false);
});

test('3-line paved Panamericana Sur road: inside center accepted vs off-road shoulder rejected', () => {
  clearSatelliteCache();
  const lat = -12.11124;
  const lon = -76.97942;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  // Straight north-south trunk road passing right through (lat, lon)
  const panamWay = makeStraightWay(1001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Panamericana Sur',
    ref: 'PE-1S',
  });

  // Render asphalt carriageway from u = -3.7m to +3.7m with 3 painted lines (-3.45m, 0m, +3.45m) and warm desert sand outside
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.16 || Math.abs(uM - 3.45) <= 0.16) return [228, 230, 232]; // white edge lines
      if (Math.abs(uM) <= 0.16 && Math.abs(((vM % 8) + 8) % 8) <= 3.2) return [230, 200, 45]; // yellow dashed centerline
      return [62, 64, 68]; // dark asphalt
    }
    return [184, 166, 134]; // warm desert shoulder
  });

  const ptCenter = makePoint(10, lat, lon, 'IN-ROAD');
  const ptOffShoulder = makePoint(11, lat, lon + 7.2 / mPerDegLon, 'OFF-SHOULDER');

  computeOsmDistances([ptCenter, ptOffShoulder], [panamWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptCenter, ptOffShoulder], ZMAX_SAT, true, [panamWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptCenter, ptOffShoulder], 0, 'sat', false);

  assert.equal(ptCenter.satCorridorOk, true);
  assert.equal(ptCenter.satInside, true);
  assert.equal(ptCenter.inside, true);
  assert.equal(ptCenter.satRadar?.pattern, '3_lines');
  assert.equal(ptCenter.satRadar?.junctionType, undefined);
  assert.equal(ptCenter.satRadar?.extraPolygons, undefined);

  assert.equal(ptOffShoulder.satCorridorOk, true);
  assert.equal(ptOffShoulder.satInside, false);
  assert.equal(ptOffShoulder.inside, false);
  assert.ok((ptOffShoulder.excess ?? 0) * ptOffShoulder.mpp > 2.5);
});

test('Dashed yellow centerline highway (image_983bc605 style) detects dashed_center correctly', () => {
  clearSatelliteCache();
  const lat = -13.52;
  const lon = -71.96;

  const way = makeStraightWay(2001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'primary',
    name: 'Carretera Longitudinal de la Sierra',
  });

  // 2-lane dark asphalt without painted edge lines, only a central yellow dashed line
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.5) {
      if (Math.abs(uM) <= 0.18 && ((Math.floor(vM / 2.2) % 2) + 2) % 2 === 0) {
        return [232, 198, 42]; // dashed yellow middle line
      }
      return [68, 70, 74];
    }
    return [178, 152, 118]; // warm highland earth
  });

  // Drop tip sits 1.2m into the right lane
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const ptLane = makePoint(20, lat, lon + 1.2 / mPerDegLon, 'DASHED-IN');
  computeOsmDistances([ptLane], [way], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptLane], ZMAX_SAT, true, [way], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptLane], 0, 'sat', false);

  assert.equal(ptLane.satInside, true);
  assert.equal(ptLane.inside, true);
  assert.equal(ptLane.satRadar?.pattern, 'dashed_center');
  assert.ok(ptLane.satRadar?.lineColors?.includes('amarilla'));
});

test('Concrete road surface (surface=concrete) allows bright pavement up to CONCRETE_MAX_LUM', () => {
  clearSatelliteCache();
  const lat = -12.09;
  const lon = -77.02;

  const concreteWay = makeStraightWay(3001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Vía Expresa Concreto',
    surface: 'concrete',
  });

  // Bright concrete pavement lum ~164 with 3 crisp lines and vegetated verge
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.16 || Math.abs(uM - 3.45) <= 0.16) return [242, 244, 245];
      if (Math.abs(uM) <= 0.16 && Math.abs(((vM % 7) + 7) % 7) <= 3.0) return [242, 244, 245];
      return [162, 164, 166]; // light concrete
    }
    return [55, 110, 48]; // green grass median
  });

  const pt = makePoint(30, lat, lon, 'CONCRETE-OK');
  computeOsmDistances([pt], [concreteWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([pt], ZMAX_SAT, true, [concreteWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satInside, true);
  assert.equal(pt.inside, true);
  assert.equal(isConcreteSurface(concreteWay.surface), true);
  assert.equal(isUnpavedSurface('gravel'), true);
});

test('Priority Step 5 contingency: unmarked dark asphalt with OSM guide uses osm_guide fallback', async () => {
  clearSatelliteCache();
  const lat = -11.95;
  const lon = -76.82;

  const unmarkedWay = makeStraightWay(4001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'secondary',
    name: 'Carretera Secundaria Sin Pintura',
  });

  // Clean uniform dark asphalt without any road markings + warm brown outer shoulder
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM) => {
    if (Math.abs(uM) <= 3.3) return [64, 66, 70];
    return [176, 146, 108];
  });

  const pt = makePoint(40, lat, lon, 'STEP5-OK');
  computeOsmDistances([pt], [unmarkedWay], ALL_GROUPS, ALL_COLORS);
  await computeSatDistancesAsync([pt], ZMAX_SAT, true, [unmarkedWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt], 0, 'sat', false);

  assert.equal(pt.satInside, true);
  assert.equal(pt.inside, true);
  assert.equal(pt.satRadar?.pattern, 'osm_guide');
});

test('Real Lima sample dataset routes (Vía Expresa, Javier Prado, Panamericana Sur vs off-road) & Peru geometry', () => {
  const sample = createSampleDataset();

  // Construct synthetic OSM network matching the sample corridors in Lima
  const ways: OsmWay[] = [
    makeStraightWay(5001, -12.0915, -77.02203, -12.1005, -77.02299, {
      highway: 'motorway',
      name: 'Vía Expresa Paseo de la República',
      lanes: '3',
    }),
    makeStraightWay(5002, -12.0897, -77.0070, -12.0879, -76.9970, {
      highway: 'trunk',
      name: 'Av. Javier Prado Este',
      lanes: '3',
    }),
    toOsmWay({
      type: 'way',
      id: 5003,
      geometry: [
        { lat: -12.10455, lon: -76.98120 },
        { lat: -12.10620, lon: -76.97995 },
        { lat: -12.11124, lon: -76.97942 },
        { lat: -12.11861, lon: -76.97931 },
        { lat: -12.12680, lon: -76.97885 },
      ],
      tags: {
        highway: 'motorway',
        name: 'Panamericana Sur',
        ref: 'PE-1S',
        lanes: '3',
      },
    })!,
  ];

  computeOsmDistances(sample.rows, ways, MAIN_ONLY, ALL_COLORS);
  classifyPoints(sample.rows, 0, 'osm', false);

  const byPlateAndId = (id: number) => sample.rows.find((r) => r.id === id)!;

  // On-road sample points (ABC-123, DEF-456, GHI-789, PQR-987)
  assert.equal(isEffectiveInside(byPlateAndId(1)), true); // ABC-123 Via Expresa
  assert.equal(isEffectiveInside(byPlateAndId(4)), true); // DEF-456 Javier Prado
  assert.equal(isEffectiveInside(byPlateAndId(7)), true); // GHI-789 Panamericana Sur
  assert.equal(isEffectiveInside(byPlateAndId(15)), true); // PQR-987 Panamericana Sur

  // Off-road points (JKL-321 estacionamiento/manzana & STU-112 parque)
  assert.equal(isEffectiveInside(byPlateAndId(10)), false);
  assert.equal(isEffectiveInside(byPlateAndId(11)), false);
  assert.equal(isEffectiveInside(byPlateAndId(16)), false);

  // Verify Peru road geometry table & Excel diagnostic columns + coordinate parsing
  assert.ok(getPeruRoadCenterToEdgeM('trunk', undefined, false) >= 3.3);
  assert.ok(DIAG_HEADERS.includes('Exceso_Borde_m'));
  assert.ok(DIAG_HEADERS.includes('Modo_Analisis'));
  assert.equal(Number(parseCoord(`12°02'47.5"S`).toFixed(5)), -12.04653);
});

test('Excel export maps "Vel. Máx Cerco" and "Limite Vel." from uploaded Excel into VEL. LIMITE column', () => {
  const ws = XLSX.utils.aoa_to_sheet([
    ['Tracto', 'Latitud', 'Longitud', 'Velocidad', 'Vel. Máx Cerco'],
    ['ABC-123', -12.09284, -77.02218, '94 km/h', 80],
    ['DEF-456', -12.08941, -77.00523, '72 km/h', '60 km/h'],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Reporte');
  const bytes = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));

  const parsed = parseWorkbook(bytes, 'test.xlsx', 0);
  const cols = resolveReportColumns(parsed);
  assert.equal(cols.velLimite, 4);

  const row0 = buildReportRow(parsed, cols, parsed.rows[0]);
  const row1 = buildReportRow(parsed, cols, parsed.rows[1]);
  // Index 12 is VEL. UNIDAD, index 13 is VEL. LIMITE
  assert.equal(row0[12], 94);
  assert.equal(row0[13], 80);
  assert.equal(row1[12], 72);
  assert.equal(row1[13], 60);

  // Sheet with "Limite Vel." placed BEFORE "Velocidad" must not shadow vehicle speed and must populate VEL. LIMITE
  const ws2 = XLSX.utils.aoa_to_sheet([
    ['Tracto', 'Latitud', 'Longitud', 'Limite Vel.', 'Velocidad', 'Vel. Máx Cerco'],
    ['GHI-789', -12.11124, -76.97942, '90 km/h', '105 km/h', ''],
    ['JKL-321', -12.09382, -77.02415, 70, 88, 65],
  ]);
  const wb2 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb2, ws2, 'Reporte2');
  const bytes2 = new Uint8Array(XLSX.write(wb2, { type: 'array', bookType: 'xlsx' }));

  const parsed2 = parseWorkbook(bytes2, 'test2.xlsx', 0);
  const cols2 = resolveReportColumns(parsed2);
  assert.equal(parsed2.idx.speed, 4);
  const r2_0 = buildReportRow(parsed2, cols2, parsed2.rows[0]);
  const r2_1 = buildReportRow(parsed2, cols2, parsed2.rows[1]);
  assert.equal(r2_0[12], 105);
  assert.equal(r2_0[13], 90);
  assert.equal(r2_1[12], 88);
  assert.equal(r2_1[13], 65);

  // Sheet with "Vel. Max." as unit speed and "Limite Vel." as speed limit
  const ws3 = XLSX.utils.aoa_to_sheet([
    ['Tracto', 'Latitud', 'Longitud', 'Vel. Max.', 'Limite Vel.'],
    ['MNO-654', -12.10455, -76.98120, '112 km/h', 90],
    ['PQR-987', -12.12340, -76.97910, 98, '80 km/h'],
  ]);
  const wb3 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb3, ws3, 'Reporte3');
  const bytes3 = new Uint8Array(XLSX.write(wb3, { type: 'array', bookType: 'xlsx' }));

  const parsed3 = parseWorkbook(bytes3, 'test3.xlsx', 0);
  const cols3 = resolveReportColumns(parsed3);
  assert.equal(parsed3.idx.speed, 3);
  assert.equal(cols3.velUnidad, 3);
  assert.equal(cols3.velLimite, 4);
  const r3_0 = buildReportRow(parsed3, cols3, parsed3.rows[0]);
  const r3_1 = buildReportRow(parsed3, cols3, parsed3.rows[1]);
  assert.equal(r3_0[12], 112);
  assert.equal(r3_0[13], 90);
  assert.equal(r3_1[12], 98);
  assert.equal(r3_1[13], 80);

  // Sheet with "Cerco" feeding UBICACIÓN 1 (both standalone and fallback) without leaking into VEL. LIMITE
  const ws4 = XLSX.utils.aoa_to_sheet([
    ['Tracto', 'Latitud', 'Longitud', 'Cerco', 'Ubicación 2', 'Vel. Max.', 'Vel. Máx Cerco'],
    ['STU-111', -12.10455, -76.98120, 'CERCO KM 45 SUR', 'PEAJE CHILCA', 95, 80],
    ['VWX-222', -12.12340, -76.97910, 'ZONA PISCO 120', '', 88, ''],
  ]);
  const wb4 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb4, ws4, 'Reporte4');
  const bytes4 = new Uint8Array(XLSX.write(wb4, { type: 'array', bookType: 'xlsx' }));

  const parsed4 = parseWorkbook(bytes4, 'test4.xlsx', 0);
  const cols4 = resolveReportColumns(parsed4);
  assert.equal(cols4.cerco, 3);
  assert.equal(cols4.velLimite, 6);
  const r4_0 = buildReportRow(parsed4, cols4, parsed4.rows[0]);
  const r4_1 = buildReportRow(parsed4, cols4, parsed4.rows[1]);
  // Index 10 is UBICACIÓN 1, Index 11 is UBICACIÓN 2, Index 12 is VEL. UNIDAD, Index 13 is VEL. LIMITE
  assert.equal(r4_0[10], 'CERCO KM 45 SUR');
  assert.equal(r4_0[11], 'PEAJE CHILCA');
  assert.equal(r4_0[12], 95);
  assert.equal(r4_0[13], 80);
  assert.equal(r4_1[10], 'ZONA PISCO 120');
  assert.equal(r4_1[13], '');
});

test('Excel export includes D/F and SEVERIDAD between VEL. LIMITE and LATITUD with formulas and Excel Table', () => {
  const idxVelLimite = REPORT_HEADERS.indexOf('VEL. LIMITE');
  const idxDf = REPORT_HEADERS.indexOf('D/F');
  const idxSev = REPORT_HEADERS.indexOf('SEVERIDAD');
  const idxLat = REPORT_HEADERS.indexOf('LATITUD');
  assert.equal(idxVelLimite, 13);
  assert.equal(idxDf, 14);
  assert.equal(idxSev, 15);
  assert.equal(idxLat, 16);

  const ws = XLSX.utils.aoa_to_sheet([
    ['Fecha y Hora', 'Tracto', 'Latitud', 'Longitud', 'Velocidad', 'Vel. Máx Cerco'],
    ['14/12/2026 15:16:00', 'AAA-101', -15.702518, -74.51234, 71, 70], // >70 => Grave even when D/F=1
    ['14/12/2026 15:16:30', 'BBB-102', -15.710000, -74.52000, 62, 60], // <=70 and D/F=2 (<3) => Leve
    ['14/12/2026 15:22:00', 'CCC-103', -15.720000, -74.53000, 64, 60], // <=70 and D/F=4 (<6) => Moderado
    ['14/12/2026 15:23:00', 'DDD-104', -15.730000, -74.54000, 68, 50], // <=70 and D/F=18 (<50) => Grave
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Excesos');
  const parsed = parseWorkbook(
    new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'excesos.xlsx',
    0
  );
  parsed.rows.forEach((r) => {
    r.inside = true;
  });

  const cols = resolveReportColumns(parsed);
  const row0 = buildReportRow(parsed, cols, parsed.rows[0]);
  const row1 = buildReportRow(parsed, cols, parsed.rows[1]);
  const row2 = buildReportRow(parsed, cols, parsed.rows[2]);
  const row3 = buildReportRow(parsed, cols, parsed.rows[3]);

  assert.equal(row0[0], '14/12/2026');
  assert.equal(row0[1], '15:16:00');
  assert.equal(row0[14], 1);
  assert.equal(row0[15], 'Grave');
  assert.equal(row1[14], 2);
  assert.equal(row1[15], 'Leve');
  assert.equal(row2[14], 4);
  assert.equal(row2[15], 'Moderado');
  assert.equal(row3[14], 18);
  assert.equal(row3[15], 'Grave');

  const built = buildReportWorkbookBytes(parsed, false);
  assert.ok(built);
  assert.equal(built.count, 4);

  const outWb = XLSX.read(built.bytes, { type: 'array', cellFormula: true, cellNF: true, cellStyles: true });
  const outWs = outWb.Sheets[outWb.SheetNames[0]];
  assert.equal(outWs['A1']?.v, 'DIA');
  assert.equal(outWs['A1']?.t, 's');
  assert.equal(outWs['A2']?.t, 'n');
  assert.equal(outWs['A2']?.v, 46370);
  const ssfApi = XLSX.SSF ?? (XLSX as unknown as { default: { SSF: typeof XLSX.SSF } }).default.SSF;
  const parsedDateA2 = ssfApi.parse_date_code(Number(outWs['A2']?.v));
  assert.deepEqual({ y: parsedDateA2.y, m: parsedDateA2.m, d: parsedDateA2.d }, { y: 2026, m: 12, d: 14 });
  assert.equal(outWs['B2']?.v, '15:16:00');
  assert.equal(outWs['N1']?.v, 'VEL. LIMITE');
  assert.equal(outWs['O1']?.v, 'D/F');
  assert.equal(outWs['P1']?.v, 'SEVERIDAD');
  assert.equal(outWs['Q1']?.v, 'LATITUD');
  assert.equal(outWs['R1']?.v, 'LONGITUD');

  assert.equal(outWs['O2']?.f, 'Tabla1[[#This Row],[VEL. UNIDAD]]-Tabla1[[#This Row],[VEL. LIMITE]]');
  assert.equal(outWs['O2']?.v, 1);
  assert.equal(outWs['O3']?.f, 'Tabla1[[#This Row],[VEL. UNIDAD]]-Tabla1[[#This Row],[VEL. LIMITE]]');
  assert.equal(outWs['O3']?.v, 2);
  assert.equal(outWs['O5']?.v, 18);

  assert.equal(
    outWs['P2']?.f,
    'IF(M2>70,"Grave",IF(O2<3,"Leve",IF(O2<6,"Moderado",IF(O2<50,"Grave"))))'
  );
  assert.equal(outWs['P2']?.v, 'Grave');
  assert.equal(
    outWs['P3']?.f,
    'IF(M3>70,"Grave",IF(O3<3,"Leve",IF(O3<6,"Moderado",IF(O3<50,"Grave"))))'
  );
  assert.equal(outWs['P3']?.v, 'Leve');
  assert.equal(outWs['P4']?.v, 'Moderado');
  assert.equal(outWs['P5']?.v, 'Grave');

  // Verify formal OOXML Excel Table, conditional formatting, and built-in Fecha (*14/03/2012, numFmtId=14)
  const cfbApi = XLSX.CFB ?? (XLSX as unknown as { default: { CFB: typeof XLSX.CFB } }).default.CFB;
  const cfb = cfbApi.read(built.bytes, { type: 'array' });
  const decoder = new TextDecoder('utf-8');
  const getEntryText = (p: string) => {
    const e = cfbApi.find(cfb, p.startsWith('/') ? p : `/${p}`);
    assert.ok(e && e.content, `Missing zip entry ${p}`);
    return decoder.decode(e.content instanceof Uint8Array ? e.content : new Uint8Array(e.content as number[]));
  };
  const tableXml = getEntryText('xl/tables/table1.xml');
  assert.ok(tableXml.includes('ref="A1:R5"'));
  assert.ok(tableXml.includes('<calculatedColumnFormula>Tabla1[[#This Row],[VEL. UNIDAD]]-Tabla1[[#This Row],[VEL. LIMITE]]</calculatedColumnFormula>'));
  const relsXml = getEntryText('xl/worksheets/_rels/sheet1.xml.rels');
  assert.ok(relsXml.includes('Id="rId1"'));
  assert.ok(relsXml.includes('Target="../tables/table1.xml"'));
  const ctXml = getEntryText('[Content_Types].xml');
  assert.ok(ctXml.includes('/xl/tables/table1.xml'));
  const stylesXml = getEntryText('xl/styles.xml');
  assert.ok(stylesXml.includes('<dxfs count="3">'));
  assert.ok(stylesXml.includes('numFmtId="14"'));
  const sheetXml = getEntryText('xl/worksheets/sheet1.xml');
  assert.ok(/<col\b[^>]*\bmin="1"\s+max="1"[^>]*\bstyle="1"/.test(sheetXml));
  assert.ok(sheetXml.includes('<c r="A2" s="1"><v>46370</v></c>'));
  assert.ok(sheetXml.includes('<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'));
  assert.ok(sheetXml.includes('<conditionalFormatting sqref="P2:P5">'));

  // Also ensure Column A gets numFmtId=14 default Fecha format even when no row contains a date
  const wsNoDate = XLSX.utils.aoa_to_sheet([
    ['Tracto', 'Latitud', 'Longitud', 'Velocidad', 'Vel. Máx Cerco'],
    ['AAA-101', -15.702518, -74.51234, 71, 70],
  ]);
  const wbNoDate = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wbNoDate, wsNoDate, 'Excesos');
  const parsedNoDate = parseWorkbook(
    new Uint8Array(XLSX.write(wbNoDate, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'nodate.xlsx',
    0
  );
  parsedNoDate.rows.forEach((r) => {
    r.inside = true;
  });
  const builtNoDate = buildReportWorkbookBytes(parsedNoDate, true);
  assert.ok(builtNoDate);
  const cfbNoDate = cfbApi.read(builtNoDate.bytes, { type: 'array' });
  const stylesNoDate = decoder.decode(
    new Uint8Array(cfbApi.find(cfbNoDate, '/xl/styles.xml')!.content as number[])
  );
  const sheetNoDate = decoder.decode(
    new Uint8Array(cfbApi.find(cfbNoDate, '/xl/worksheets/sheet1.xml')!.content as number[])
  );
  assert.ok(stylesNoDate.includes('numFmtId="14"'));
  assert.ok(/<col\b[^>]*\bmin="1"\s+max="1"[^>]*\bstyle="\d+"/.test(sheetNoDate));
});

test('Map popup summary returns Fecha, Placa, Alias, Conductor (from daily report) and Velocidad', () => {
  const ws = XLSX.utils.aoa_to_sheet([
    ['Fecha', 'Placa', 'Alias', 'Grupo', 'Conductor', 'Velocidad', 'Latitud', 'Longitud'],
    ['15/12/2026 11:59:41', 'V0T-715', 'VCD-991', 'TRANSMDICAS', '-----', 61, -13.995323, -75.769821],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Puntos');
  const parsed = parseWorkbook(
    new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'ubicaciones.xlsx',
    0
  );

  // Without daily report, "-----" placeholder becomes "—"
  const withoutDaily = getPointPopupSummary(parsed, parsed.rows[0], null);
  assert.deepEqual(withoutDaily, {
    fecha: '15/12/2026 11:59:41',
    placa: 'V0T-715',
    alias: 'VCD-991',
    conductor: '—',
    velocidad: '61 km/h',
  });

  // With daily report uploaded, Conductor comes from the daily report matching plate/date
  const dailyWs = XLSX.utils.aoa_to_sheet([
    ['Fecha de Carga', 'Cliente', 'Tracto', 'Cisterna', 'Conductor'],
    ['15/12/2026', 'PRIMAX', 'V0T-715', 'VCD-991', 'JUAN PEREZ QUISPE'],
  ]);
  const dailyWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(dailyWb, dailyWs, 'Diario');
  const assignments = parsePlateAssignmentsWorkbook(
    new Uint8Array(XLSX.write(dailyWb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'reporte_diario.xlsx'
  );

  const withDaily = getPointPopupSummary(parsed, parsed.rows[0], assignments);
  assert.deepEqual(withDaily, {
    fecha: '15/12/2026 11:59:41',
    placa: 'V0T-715',
    alias: 'VCD-991',
    conductor: 'JUAN PEREZ QUISPE',
    velocidad: '61 km/h',
  });
});

test('Regression image_714ec244: Y-junction draws dots on both branches and accepts GPS point on diverging Y-arm', () => {
  clearSatelliteCache();
  const originLat = -13.75;
  const originLon = -76.19;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((originLat * Math.PI) / 180);

  // PE-1SF vertical stem (0°) through origin, branch 614 diverging SE at ~26° from vertical
  const stemWay = makeStraightWay(
    6001,
    originLat - 25 / mPerDegLat,
    originLon,
    originLat + 25 / mPerDegLat,
    originLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: 'PE-1SF' }
  );
  const branchDeg = 26;
  const thB = (branchDeg * Math.PI) / 180;
  // Branch 614 starts near (0, +10m N) and goes SE (cos/sin in local cross/along coords: bearing 154°)
  const branchStartLat = originLat + 10 / mPerDegLat;
  const branchStartLon = originLon;
  const branchEndLat = originLat - 25 / mPerDegLat;
  const branchEndLon = originLon + (35 * Math.tan(thB)) / mPerDegLon;
  const forkWay = makeStraightWay(
    6002,
    branchStartLat,
    branchStartLon,
    branchEndLat,
    branchEndLon,
    { highway: 'secondary', name: 'Ruta 614', ref: '614' }
  );

  // Drop pin sits on branch 614 (~5.5m east of PE-1SF centerline, at y = -1.3m S of branch vertex)
  const pinLat = originLat - 1.3 / mPerDegLat;
  const pinLon = originLon + 5.5 / mPerDegLon;
  const [pinX, pinY] = proj(pinLat, pinLon, ZMAX_SAT);
  const sc = mpp(pinLat, ZMAX_SAT);
  const [stemMidX] = proj(originLat, originLon, ZMAX_SAT);
  const [axB, ayB] = proj(branchStartLat, branchStartLon, ZMAX_SAT);
  const [bxB, byB] = proj(branchEndLat, branchEndLon, ZMAX_SAT);
  const vxB = bxB - axB;
  const vyB = byB - ayB;
  const lenB = Math.hypot(vxB, vyB);
  const uxB = -vyB / lenB;
  const uyB = vxB / lenB;

  // Render dark asphalt + painted white/yellow markings along BOTH PE-1SF stem and branch 614, surrounded by warm sand
  const radPx = Math.ceil(28 / sc);
  const x0 = Math.floor((pinX - radPx) / 256);
  const x1 = Math.floor((pinX + radPx) / 256);
  const y0 = Math.floor((pinY - radPx) / 256);
  const y1 = Math.floor((pinY + radPx) / 256);
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const rgba = new Uint8ClampedArray(256 * 256 * 4);
      for (let py = 0; py < 256; py++) {
        const wy = ty * 256 + py + 0.5;
        for (let px = 0; px < 256; px++) {
          const wx = tx * 256 + px + 0.5;
          // Signed perp distance in meters to PE-1SF stem
          const uStem = (wx - stemMidX) * sc;
          const onStem = Math.abs(uStem) <= 3.6;
          // Signed perp distance in meters to branch 614
          const uFork = ((wx - axB) * uxB + (wy - ayB) * uyB) * sc;
          const vFork = ((wx - axB) * (vxB / lenB) + (wy - ayB) * (vyB / lenB)) * sc;
          const onFork = vFork >= -2 && Math.abs(uFork) <= 3.5;

          let rgb: [number, number, number] = [184, 166, 134]; // warm sand outside
          if (onStem || onFork) {
            rgb = [62, 64, 68]; // asphalt base
            const stemEdge = Math.abs(Math.abs(uStem) - 3.35) <= 0.17;
            const stemCenter = Math.abs(uStem) <= 0.17;
            const forkEdge = onFork && Math.abs(Math.abs(uFork) - 3.25) <= 0.17;
            const forkCenter = onFork && Math.abs(uFork) <= 0.17;
            if ((onStem && stemEdge) || forkEdge) {
              rgb = [232, 234, 236]; // white lines on both branches
            } else if ((onStem && stemCenter) || forkCenter) {
              rgb = [230, 198, 44]; // yellow centerlines on both branches
            }
          }
          const off = (py * 256 + px) * 4;
          rgba[off] = rgb[0];
          rgba[off + 1] = rgb[1];
          rgba[off + 2] = rgb[2];
          rgba[off + 3] = 255;
        }
      }
      registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, rgba);
    }
  }

  const ptOnFork = makePoint(601, pinLat, pinLon, 'Y-FORK-IN');
  const ptOutsideBoth = makePoint(602, pinLat, originLon + 14.0 / mPerDegLon, 'Y-FORK-OUT');

  computeOsmDistances([ptOnFork, ptOutsideBoth], [stemWay, forkWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptOnFork, ptOutsideBoth], ZMAX_SAT, true, [stemWay, forkWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptOnFork, ptOutsideBoth], 0, 'sat', false);

  assert.equal(ptOnFork.satCorridorOk, true);
  assert.equal(ptOnFork.satRadar?.junctionType, 'y');
  assert.ok((ptOnFork.satRadar?.extraPolygons?.length ?? 0) >= 1, 'Expected secondary branch polygon on Y-junction');
  assert.ok((ptOnFork.satRadar?.centerlinePts.length ?? 0) >= 12, 'Expected detection dots across both Y branches');

  // Verify yellow dots span BOTH PE-1SF stem (lon <= originLon + 3.8m) AND branch 614 (lon >= originLon + 4.5m)
  const hasStemDots = ptOnFork.satRadar!.centerlinePts.some((pt) => (pt[1] - originLon) * mPerDegLon <= 3.6);
  const hasForkDots = ptOnFork.satRadar!.centerlinePts.some((pt) => (pt[1] - originLon) * mPerDegLon >= 4.5);
  assert.equal(hasStemDots, true, 'Expected detection dots on PE-1SF stem');
  assert.equal(hasForkDots, true, 'Expected detection dots on 614 Y-branch');

  assert.equal(ptOnFork.satInside, true);
  assert.equal(ptOnFork.inside, true);

  assert.equal(ptOutsideBoth.satInside, false);
  assert.equal(ptOutsideBoth.inside, false);
});

test('Roundabout / Óvalo (junction=roundabout): draws dots across curve/approaches and validates points on ring', () => {
  clearSatelliteCache();
  const centerLat = -12.065;
  const centerLon = -77.035;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((centerLat * Math.PI) / 180);
  const R_RING = 16.0; // 16m roundabout centerline radius

  const ringPts: Array<{ lat: number; lon: number }> = [];
  for (let a = 0; a <= 360; a += 20) {
    const rad = (a * Math.PI) / 180;
    ringPts.push({
      lat: centerLat + (R_RING * Math.sin(rad)) / mPerDegLat,
      lon: centerLon + (R_RING * Math.cos(rad)) / mPerDegLon,
    });
  }
  const ovalWay = toOsmWay({
    type: 'way',
    id: 7001,
    geometry: ringPts,
    tags: {
      highway: 'primary',
      junction: 'roundabout',
      name: 'Óvalo Principal',
    },
  })!;

  const ptLat = centerLat;
  const ptLon = centerLon + R_RING / mPerDegLon; // point sits directly on east arc of the óvalo
  const [centerX, centerY] = proj(centerLat, centerLon, ZMAX_SAT);
  const sc = mpp(ptLat, ZMAX_SAT);
  const [rx, ry] = proj(ptLat, ptLon, ZMAX_SAT);
  const radPx = Math.ceil(28 / sc);
  const x0 = Math.floor((rx - radPx) / 256);
  const x1 = Math.floor((rx + radPx) / 256);
  const y0 = Math.floor((ry - radPx) / 256);
  const y1 = Math.floor((ry + radPx) / 256);

  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const rgba = new Uint8ClampedArray(256 * 256 * 4);
      for (let py = 0; py < 256; py++) {
        const wy = ty * 256 + py + 0.5;
        for (let px = 0; px < 256; px++) {
          const wx = tx * 256 + px + 0.5;
          const distCenterM = Math.hypot(wx - centerX, wy - centerY) * sc;
          const dr = distCenterM - R_RING;
          let rgb: [number, number, number] = distCenterM < R_RING - 3.6 ? [55, 110, 48] : [184, 166, 134];
          if (Math.abs(dr) <= 3.6) {
            if (Math.abs(Math.abs(dr) - 3.35) <= 0.18) {
              rgb = [235, 237, 240];
            } else if (Math.abs(dr) <= 0.18) {
              rgb = [232, 198, 42];
            } else {
              rgb = [64, 66, 70];
            }
          }
          const off = (py * 256 + px) * 4;
          rgba[off] = rgb[0];
          rgba[off + 1] = rgb[1];
          rgba[off + 2] = rgb[2];
          rgba[off + 3] = 255;
        }
      }
      registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, rgba);
    }
  }

  const ptOnOvalo = makePoint(701, ptLat, ptLon, 'OVALO-IN');
  const ptInGarden = makePoint(702, centerLat, centerLon, 'OVALO-GARDEN-OUT');

  computeOsmDistances([ptOnOvalo, ptInGarden], [ovalWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptOnOvalo, ptInGarden], ZMAX_SAT, true, [ovalWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptOnOvalo, ptInGarden], 0, 'sat', false);

  assert.equal(ptOnOvalo.satRadar?.junctionType, 'ovalo');
  assert.ok((ptOnOvalo.satRadar?.extraPolygons?.length ?? 0) >= 1);
  assert.ok((ptOnOvalo.satRadar?.centerlinePts.length ?? 0) >= 10);
  assert.equal(ptOnOvalo.satInside, true);
  assert.equal(ptOnOvalo.inside, true);

  assert.equal(ptInGarden.satInside, false);
  assert.equal(ptInGarden.inside, false);
});

test('Regression image_f9227067: excavated dark-brown slope ~28 m off PE-1S is discarded (WITH and WITHOUT OSM) and still builds radar rings', () => {
  clearSatelliteCache();
  const pinLat = -12.385;
  const pinLon = -76.785;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((pinLat * Math.PI) / 180);

  // PE-1S highway lies ~28 m NW of the drop pin (inside 45m corridor radius, well outside road width)
  const pe1sWay = makeStraightWay(
    8001,
    pinLat - 40 / mPerDegLat,
    pinLon - 28 / mPerDegLon,
    pinLat + 40 / mPerDegLat,
    pinLon - 28 / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', lanes: '2' }
  );

  // Excavated dark brownish-grey slope surface (lum ~84-96, rb ~19-22) flanked by a pale ridge (u=-3.6) and dark trench/shadow seam (u=+3.6)
  populateSatNeighborhood(pinLat, pinLon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM + 3.6) <= 0.22) return [178, 174, 168]; // pale slope crest
    if (Math.abs(uM - 3.6) <= 0.25) return [46, 40, 36]; // dark excavation shadow seam
    if (Math.abs(uM) <= 0.16 && Math.abs(vM) >= 3.2 && Math.abs(vM) <= 6.2) return [168, 160, 148]; // sparse dust streaks
    if (Math.abs(uM) < 3.6) return [96, 86, 75]; // shadowed brown earth cut (lum ~88, rb = 21)
    return [128, 114, 96]; // surrounding hillside soil
  });

  // Case A: Local OSM highway exists 28 m NW -> must discard off-road slope AND still create radar probe rings
  const ptWithOsm = makePoint(801, pinLat, pinLon, 'SLOPE-WITH-OSM');
  computeOsmDistances([ptWithOsm], [pe1sWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptWithOsm], ZMAX_SAT, true, [pe1sWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptWithOsm], 0, 'sat', false);

  assert.equal(ptWithOsm.satInside, false);
  assert.equal(ptWithOsm.inside, false);
  assert.ok((ptWithOsm.satRadar?.polygon.length ?? 0) >= 3, 'Expected radar probe polygon even when discarded');
  assert.ok((ptWithOsm.satRadar?.maxRadiusM ?? 0) >= 4.0, 'Expected >=4m horizon for radar rings');

  // Case B: Standalone satellite radar WITHOUT OSM -> warm shadowed brown cut-slope must NOT match 2_lines/3_lines asphalt
  const ptNoOsm = makePoint(802, pinLat, pinLon, 'SLOPE-NO-OSM');
  computeSatDistances([ptNoOsm], ZMAX_SAT, false);
  classifyPoints([ptNoOsm], 0, 'sat', false);

  assert.equal(ptNoOsm.satInside, false);
  assert.equal(ptNoOsm.inside, false);
  assert.ok((ptNoOsm.satRadar?.polygon.length ?? 0) >= 3);

  // Case C: Point beyond >45m OSM corridor (with local ways present) still receives radar probe polygon & rings
  const ptBeyond = makePoint(803, pinLat, pinLon + 60 / mPerDegLon, 'BEYOND-CORRIDOR-RINGS');
  computeOsmDistances([ptBeyond], [pe1sWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptBeyond], ZMAX_SAT, true, [pe1sWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptBeyond], 0, 'sat', false);

  assert.equal(ptBeyond.satCorridorOk, false);
  assert.equal(ptBeyond.satInside, false);
  assert.equal(ptBeyond.inside, false);
  assert.ok((ptBeyond.satRadar?.polygon.length ?? 0) >= 3, 'Expected radar polygon outside OSM corridor');
  assert.ok((ptBeyond.satRadar?.maxRadiusM ?? 0) >= 4.0, 'Expected radar rings radius outside OSM corridor');
});

test('Regression image_a3247db2: black 1S coastal highway with cool-grey sand and 3 white lines is accepted and always draws radar rings', () => {
  clearSatelliteCache();
  const lat = -13.95;
  const lon = -76.22;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const coastal1SWay = makeStraightWay(9001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Panamericana Sur 1S',
    ref: '1S',
  });
  // Unrelated distant OSM way 15 km away (simulates another Overpass cell succeeding while local cell missed)
  const distantWay = makeStraightWay(9002, lat + 0.14, lon, lat + 0.15, lon, {
    highway: 'trunk',
    name: 'Tramo Norte',
  });

  // Black asphalt (lum ~34) with 3 crisp white lines (-3.45m, 0m dashed, +3.45m) bordered by bright cool-grey coastal sand (lum ~162, rb = -10)
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [232, 235, 238]; // crisp white border lines
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 7) + 7) % 7) <= 3.0) return [234, 236, 239]; // crisp white dashed centerline
      return [32, 34, 38]; // dark black asphalt
    }
    return [158, 162, 168]; // bright cool-grey coastal sand (lum ~162, r-b = -10)
  });

  // Case A: With local OSM 1S way
  const ptOn1S = makePoint(901, lat, lon, '1S-BLACK-IN');
  computeOsmDistances([ptOn1S], [coastal1SWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptOn1S], ZMAX_SAT, true, [coastal1SWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptOn1S], 0, 'sat', false);

  assert.equal(ptOn1S.satCorridorOk, true);
  assert.equal(ptOn1S.satInside, true);
  assert.equal(ptOn1S.inside, true);
  assert.equal(ptOn1S.satRadar?.pattern, '3_lines');
  assert.ok((ptOn1S.satRadar?.maxRadiusM ?? 0) >= 4.0);

  // Case B: Regional Overpass miss (osmAvailable=true globally via distantWay, zero ways within 2 km) still detects 1S visually & draws radar
  const ptGap = makePoint(902, lat, lon, '1S-OSM-GAP');
  computeOsmDistances([ptGap], [distantWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptGap], ZMAX_SAT, true, [distantWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptGap], 0, 'sat', false);

  assert.equal(ptGap.satCorridorOk, true);
  assert.equal(ptGap.satInside, true);
  assert.equal(ptGap.inside, true);
  assert.equal(ptGap.satRadar?.pattern, '3_lines');

  // Case C: Off-road on cool-grey coastal sand (7.0 m east of 1S centerline) is rejected AND still keeps radar rings
  const ptSandOut = makePoint(903, lat, lon + 7.0 / mPerDegLon, '1S-SAND-OUT');
  computeOsmDistances([ptSandOut], [coastal1SWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptSandOut], ZMAX_SAT, true, [coastal1SWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptSandOut], 0, 'sat', false);

  assert.equal(ptSandOut.satInside, false);
  assert.equal(ptSandOut.inside, false);
  assert.ok((ptSandOut.satRadar?.polygon.length ?? 0) >= 3);
  assert.ok((ptSandOut.satRadar?.maxRadiusM ?? 0) >= 4.0);
});

test('Regression image_20cf1ce7 & image_f1bb124d: 1S drop near edge keeps painted green mask clipped cleanly inside 12m radar circle', () => {
  clearSatelliteCache();
  const lat = -12.65;
  const lon = -76.62;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const way = makeStraightWay(10001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Panamericana Sur',
    ref: '1S',
  });

  // Drop pin sits near the lower/east painted white border (+2.8m from center of road)
  const pinLon = lon + 2.8 / mPerDegLon;
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.16 || Math.abs(uM - 3.45) <= 0.16) return [228, 230, 232];
      if (Math.abs(uM) <= 0.16 && Math.abs(((vM % 7) + 7) % 7) <= 2.8) return [230, 232, 234];
      return [62, 60, 56];
    }
    return [184, 162, 128];
  });

  const ptEdge = makePoint(1001, lat, pinLon, '1S-EDGE-CLIP');
  computeOsmDistances([ptEdge], [way], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptEdge], ZMAX_SAT, true, [way], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptEdge], 0, 'sat', false);

  assert.equal(ptEdge.satInside, true);
  assert.equal(ptEdge.inside, true);
  assert.equal(ptEdge.satRadar?.pattern, '3_lines');

  // Verify every painted pixel in satTileData stays clipped inside <= 12.6 m of the drop tip (no boxy overhang)
  const [rx, ry] = proj(lat, pinLon, ZMAX_SAT);
  const sc = mpp(lat, ZMAX_SAT);
  let paintedCount = 0;
  let maxPaintedDistM = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    const [, txStr, tyStr] = key.split('/');
    const tx = Number(txStr);
    const ty = Number(tyStr);
    for (let i = 0; i < 65536; i++) {
      if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
        paintedCount++;
        const wx = tx * 256 + (i & 255) + 0.5;
        const wy = ty * 256 + (i >> 8) + 0.5;
        const distM = Math.hypot(wx - rx, wy - ry) * sc;
        if (distM > maxPaintedDistM) maxPaintedDistM = distM;
      }
    }
  }
  assert.ok(paintedCount > 50, 'Expected painted satellite road strip');
  assert.ok(maxPaintedDistM <= 12.6, `Expected painted mask clipped to radar disc, got ${maxPaintedDistM.toFixed(2)}m`);
});

test('Regression image_2bc0db74 & image_2fa0b3b2: dark sepia 1S in warm desert + 4.5m shifted OSM avoids slope shift false negative', () => {
  const lat = -14.25;
  const lon = -75.72;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  // Digitized OSM centerline is offset +4.5m east into the desert shoulder/slope
  const shiftedOsmWay = makeStraightWay(
    11001,
    lat - 0.002,
    lon + 4.5 / mPerDegLon,
    lat + 0.002,
    lon + 4.5 / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  // Case A: Warm sepia asphalt ([48,38,28]) + faded warm-white outer borders ([178,172,162]) + dashed centerline
  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [178, 172, 162];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 7) + 7) % 7) <= 2.9) return [175, 170, 160];
      return [48, 38, 28]; // warm dark sepia asphalt (lum ~40, r-b = 20)
    }
    return [185, 158, 118]; // warm tan desert sand (lum ~161, r-b = 67)
  });

  const ptCenter = makePoint(1101, lat, lon, 'SEPIA-3L-IN');
  const ptSlopeOut = makePoint(1102, lat, lon + 5.8 / mPerDegLon, 'SEPIA-SLOPE-OUT');
  computeOsmDistances([ptCenter, ptSlopeOut], [shiftedOsmWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptCenter, ptSlopeOut], ZMAX_SAT, true, [shiftedOsmWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptCenter, ptSlopeOut], 0, 'sat', false);

  assert.equal(ptCenter.satInside, true);
  assert.equal(ptCenter.inside, true);
  assert.equal(ptCenter.satRadar?.pattern, '3_lines');
  // Dots must anchor on visual road (within +/-3.8m of road center), NOT dragged east onto +4.5m..+8m desert slope
  const meanDotOffsetM =
    ptCenter.satRadar!.centerlinePts.reduce((acc, p) => acc + (p[1] - lon) * mPerDegLon, 0) /
    ptCenter.satRadar!.centerlinePts.length;
  assert.ok(Math.abs(meanDotOffsetM) <= 1.2, `Expected dots centered on visual road, got ${meanDotOffsetM.toFixed(2)}m`);

  assert.equal(ptSlopeOut.satInside, false);
  assert.equal(ptSlopeOut.inside, false);

  // Case B: No visible road markings -> Level 2 visual asphalt ribbon centers on real road despite +4.5m OSM offset
  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM) => {
    if (Math.abs(uM) <= 3.7) return [48, 38, 28];
    return [185, 158, 118];
  });

  const ptUnmarkedCenter = makePoint(1103, lat, lon, 'SEPIA-RIBBON-IN');
  computeOsmDistances([ptUnmarkedCenter], [shiftedOsmWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptUnmarkedCenter], ZMAX_SAT, true, [shiftedOsmWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptUnmarkedCenter], 0, 'sat', false);

  assert.equal(ptUnmarkedCenter.satInside, true);
  assert.equal(ptUnmarkedCenter.inside, true);
  assert.equal(ptUnmarkedCenter.satRadar?.pattern, 'osm_guide');
  const meanRibbonDotM =
    ptUnmarkedCenter.satRadar!.centerlinePts.reduce((acc, p) => acc + (p[1] - lon) * mPerDegLon, 0) /
    ptUnmarkedCenter.satRadar!.centerlinePts.length;
  assert.ok(Math.abs(meanRibbonDotM) <= 1.2, `Expected visual ribbon centered on asphalt, got ${meanRibbonDotM.toFixed(2)}m`);
});

test('Regression image_6f65e089: extreme dark canyon shadow suppresses false strip/dots and falls back to OSM road fill', () => {
  clearSatelliteCache();
  const lat = -16.12;
  const lon = -73.48;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const way = makeStraightWay(12001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Panamericana Sur',
    ref: '1S',
  });

  // Left rock wall & highway submerged in deep dark shadow (lum ~26-30), sunlit cliff far right (> +4.5m)
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM) => {
    if (uM >= 4.5) return [172, 162, 146]; // sunlit cliff highlight
    if (uM <= -5.5 && uM >= -6.2) return [52, 56, 66]; // noisy rock seam in shadow
    if (Math.abs(uM) <= 3.7) return [24, 28, 36]; // dark shadowed road
    return [26, 30, 40]; // dark shadowed rock cliff
  });

  const ptOnRoadOsm = makePoint(1201, lat, lon + 1.0 / mPerDegLon, 'SHADOW-OSM-IN');
  const ptOffRoadOsm = makePoint(1202, lat, lon + 6.5 / mPerDegLon, 'SHADOW-OSM-OUT');

  computeOsmDistances([ptOnRoadOsm, ptOffRoadOsm], [way], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptOnRoadOsm, ptOffRoadOsm], ZMAX_SAT, true, [way], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptOnRoadOsm, ptOffRoadOsm], 0, 'sat', false);

  // Neither 3_lines nor visual asphalt contrast is clear -> cleanly delegates to Level 3 OSM fallback with no fake offset dots
  assert.equal(ptOnRoadOsm.satRadar?.pattern, 'osm_guide');
  assert.equal(ptOnRoadOsm.satInside, true);
  assert.equal(ptOnRoadOsm.inside, true);
  assert.equal(ptOnRoadOsm.satRadar?.centerlinePts.length, 0);

  assert.equal(ptOffRoadOsm.satRadar?.pattern, 'osm_guide');
  assert.equal(ptOffRoadOsm.satInside, false);
  assert.equal(ptOffRoadOsm.inside, false);
  assert.equal(ptOffRoadOsm.satRadar?.centerlinePts.length, 0);
});

test('Regression image_c7afee68 & image_7b0bfe28: sunlit light-grey 30A/3S (lum ~156, no concrete tag) detects 3_lines cleanly', () => {
  clearSatelliteCache();
  const lat = -14.82;
  const lon = -74.65;

  const way30A = makeStraightWay(13001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Longitudinal de la Sierra Sur',
    ref: 'PE-30A',
  });

  // Sunlit light-grey asphalt (lum ~156, r-b = -4) with crisp white borders & dashed centerline, bordered by highland grass/soil
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [236, 238, 240];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 8) + 8) % 8) <= 2.6) return [236, 238, 240];
      return [154, 156, 158]; // sunlit light-grey asphalt (lum ~155.6)
    }
    return [168, 146, 114]; // warm highland shoulder
  });

  const ptCenter = makePoint(1301, lat, lon, '30A-SUNLIT-IN');
  computeOsmDistances([ptCenter], [way30A], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptCenter], ZMAX_SAT, true, [way30A], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptCenter], 0, 'sat', false);

  assert.equal(ptCenter.satCorridorOk, true);
  assert.equal(ptCenter.satInside, true);
  assert.equal(ptCenter.inside, true);
  assert.equal(ptCenter.satRadar?.pattern, '3_lines');
});

test('Regression image_b570fa5b: sunlit 3S inside dark trees accepts road lane and paints zero green mask when single-road pin is rejected', () => {
  clearSatelliteCache();
  const lat = -13.18;
  const lon = -74.22;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const way3S = makeStraightWay(14001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Longitudinal de la Sierra Sur',
    ref: '3S',
  });

  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [232, 234, 236];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 8) + 8) % 8) <= 2.8) return [232, 234, 236];
      return [150, 152, 155]; // sunlit light-grey 3S asphalt
    }
    // Dark mottled eucalyptus forest canopy outside road (lum ~39, slight green dominance + dappled shadows)
    const canopyHash = Math.abs(Math.sin(uM * 7.3 + vM * 5.1));
    return canopyHash > 0.5 ? [30, 42, 32] : [66, 78, 68];
  });

  // Case A: Pin off-road on dark trees (+5.6m east) -> rejected AND must paint ZERO green mask pixels
  const ptTrees = makePoint(1401, lat, lon + 5.6 / mPerDegLon, '3S-TREES-OUT');
  computeOsmDistances([ptTrees], [way3S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptTrees], ZMAX_SAT, true, [way3S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptTrees], 0, 'sat', false);

  assert.equal(ptTrees.satInside, false);
  assert.equal(ptTrees.inside, false);
  let paintedOffRoad = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) {
      if (tile.bits[i] !== 0) paintedOffRoad++;
    }
  }
  assert.equal(paintedOffRoad, 0, 'Rejected single-road point must not paint stray green strip');

  // Case B: Pin inside sunlit left lane (-1.6m) -> accepted
  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [232, 234, 236];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 8) + 8) % 8) <= 2.8) return [232, 234, 236];
      return [150, 152, 155];
    }
    const canopyHash = Math.abs(Math.sin(uM * 7.3 + vM * 5.1));
    return canopyHash > 0.5 ? [30, 42, 32] : [66, 78, 68];
  });
  const ptLeftLane = makePoint(1402, lat, lon - 1.6 / mPerDegLon, '3S-LEFT-LANE-IN');
  computeOsmDistances([ptLeftLane], [way3S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptLeftLane], ZMAX_SAT, true, [way3S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptLeftLane], 0, 'sat', false);

  assert.equal(ptLeftLane.satInside, true);
  assert.equal(ptLeftLane.inside, true);
});

test('Regression image_c2f6d815, image_1522b927, image_e1d45adc, image_29eda9b1: rough rocky/forest talus slope off 30A is rejected even with shifted OSM', () => {
  clearSatelliteCache();
  const lat = -14.75;
  const lon = -74.52;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  // Shifted OSM centerline lies +7m east over rocky/forested talus slope
  const shiftedWay = makeStraightWay(
    15001,
    lat - 0.002,
    lon + 7.0 / mPerDegLon,
    lat + 0.002,
    lon + 7.0 / mPerDegLon,
    { highway: 'trunk', name: '30A', ref: 'PE-30A' }
  );

  // True paved road sits at u in [-3.7, +3.7]; east slope (u > +4.0) is high-contrast rough talus/rock + dark shrubs
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [232, 234, 236];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 7) + 7) % 7) <= 2.8) return [232, 234, 236];
      return [142, 144, 146];
    }
    // Mottled rocky cliff/foliage slope with bright/dark outcrops aligned near +7m
    const rockNoise = Math.sin(uM * 9.5 + vM * 8.3);
    if (rockNoise > 0.45) return [132, 128, 122]; // sunlit scree rock
    if (rockNoise < -0.35) return [28, 38, 30]; // dark shaded shrub/crevice
    return [76, 82, 74];
  });

  const ptOnSlope = makePoint(1501, lat, lon + 7.0 / mPerDegLon, '30A-TALUS-OUT');
  computeOsmDistances([ptOnSlope], [shiftedWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptOnSlope], ZMAX_SAT, true, [shiftedWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptOnSlope], 0, 'sat', false);

  assert.equal(ptOnSlope.satInside, false);
  assert.equal(ptOnSlope.inside, false);
  // Any detected centerline dots must stay on the true paved 30A road (<= +3.8m), never on the +7m rocky talus slope
  for (const dp of ptOnSlope.satRadar?.centerlinePts ?? []) {
    assert.ok((dp[1] - lon) * mPerDegLon <= 3.8, 'Dots must never be placed onto the rocky talus slope');
  }
  let paintedSlopeBits = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) {
      if (tile.bits[i] !== 0) paintedSlopeBits++;
    }
  }
  assert.equal(paintedSlopeBits, 0, 'Rejected off-road pin on talus slope must not paint green mask');

  // Case B: Isolated rocky/forest slope (no true paved road within 12m) must not match 3_lines/2_lines or draw dots
  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    const rockNoise = Math.sin(uM * 9.5 + vM * 8.3);
    if (rockNoise > 0.45) return [132, 128, 122];
    if (rockNoise < -0.35) return [28, 38, 30];
    return [76, 82, 74];
  });
  const ptPureSlope = makePoint(1502, lat, lon + 7.0 / mPerDegLon, 'PURE-TALUS-NO-DOTS');
  computeOsmDistances([ptPureSlope], [shiftedWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptPureSlope], ZMAX_SAT, true, [shiftedWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptPureSlope], 0, 'sat', false);

  assert.equal(ptPureSlope.satRadar?.pattern === '3_lines' || ptPureSlope.satRadar?.pattern === '2_lines', false);
  assert.equal(ptPureSlope.satRadar?.centerlinePts.length, 0, 'Must not draw yellow dots on isolated rocky talus slope');
});

test('Regression image_da6c2b2e: symmetric 2-lane light 34A keeps 3_lines anchored on both asphalt lanes without drifting onto dirt berm', () => {
  clearSatelliteCache();
  const lat = -16.25;
  const lon = -71.68;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const way34A = makeStraightWay(16001, lat - 0.002, lon, lat + 0.002, lon, {
    highway: 'trunk',
    name: 'Carretera 34A',
    ref: 'PE-34A',
  });

  // Symmetrical 2-lane light blue-grey asphalt (lum ~152) + warm brownish lower dirt berm beyond +4.2m
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [236, 238, 240];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 7) + 7) % 7) <= 2.9) return [236, 238, 240];
      return [148, 152, 156];
    }
    if (uM > 3.7) {
      if (Math.abs(uM - 6.8) <= 0.22) return [192, 178, 156]; // bright pale berm crest
      return [142, 126, 102]; // brownish shoulder/berm
    }
    return [158, 140, 114];
  });

  // Drop sits in the lower/east lane (+1.9m)
  const ptLowerLane = makePoint(1601, lat, lon + 1.9 / mPerDegLon, '34A-LOWER-LANE');
  computeOsmDistances([ptLowerLane], [way34A], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptLowerLane], ZMAX_SAT, true, [way34A], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptLowerLane], 0, 'sat', false);

  assert.equal(ptLowerLane.satInside, true);
  assert.equal(ptLowerLane.inside, true);
  assert.equal(ptLowerLane.satRadar?.pattern, '3_lines');
  const meanDotOffsetM =
    ptLowerLane.satRadar!.centerlinePts.reduce((acc, p) => acc + (p[1] - lon) * mPerDegLon, 0) /
    ptLowerLane.satRadar!.centerlinePts.length;
  assert.ok(Math.abs(meanDotOffsetM) <= 0.9, `Expected dots centered symmetrically on 34A, got ${meanDotOffsetM.toFixed(2)}m`);
});

test('Regression image_dd6a5578: dark warm sepia Panamericana Sur with spaced dashes & shifted OSM anchors strip + dots on true road', () => {
  clearSatelliteCache();
  const lat = -15.42;
  const lon = -74.98;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  // Shifted OSM centerline displaced +4.0m east toward desert margin
  const shiftedWay = makeStraightWay(
    17001,
    lat - 0.002,
    lon + 4.0 / mPerDegLon,
    lat + 0.002,
    lon + 4.0 / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  // Warm dark sepia asphalt ([56, 44, 33], lum ~46, rb = 23) with faint/thin edge borders & widely spaced dashes (2m paint / 12m cycle)
  populateSatNeighborhood(lat, lon, ZMAX_SAT, 0, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.16 || Math.abs(uM - 3.45) <= 0.16) return [180, 174, 164];
      if (Math.abs(uM) <= 0.16 && Math.abs(((vM % 12) + 12) % 12) <= 1.8) return [182, 176, 166];
      return [56, 44, 33];
    }
    return [186, 158, 120];
  });

  const ptCenter = makePoint(1701, lat, lon, 'SEPIA-SPARSE-IN');
  computeOsmDistances([ptCenter], [shiftedWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptCenter], ZMAX_SAT, true, [shiftedWay], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptCenter], 0, 'sat', false);

  assert.equal(ptCenter.satInside, true);
  assert.equal(ptCenter.inside, true);
  assert.ok((ptCenter.satRadar?.centerlinePts.length ?? 0) >= 6, 'Expected radar dots on dark sepia road');
  const meanDotOffsetM =
    ptCenter.satRadar!.centerlinePts.reduce((acc, p) => acc + (p[1] - lon) * mPerDegLon, 0) /
    ptCenter.satRadar!.centerlinePts.length;
  assert.ok(Math.abs(meanDotOffsetM) <= 1.2, `Expected dots centered on sepia road, got ${meanDotOffsetM.toFixed(2)}m`);
});

test('Regression v1.8 image_a3345a1d: warm deep-sepia 1S (rb ~36) with bright desert flanks & sparse grey dashes passes with and without OSM', () => {
  clearSatelliteCache();
  const lat = -15.68;
  const lon = -74.45;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const bearingDeg = 64; // highway running ~26 deg above horizontal; perpendicular axis u is 64 deg
  const th = (bearingDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  const way1S = makeStraightWay(
    18001,
    lat + (35 * vy) / mPerDegLat,
    lon - (35 * vx) / mPerDegLon,
    lat - (35 * vy) / mPerDegLat,
    lon + (35 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  // Deep warm chocolate-sepia asphalt ([68, 49, 32], lum ~53, rb = 36), warm-blended white edge borders ([190, 180, 168]),
  // sparse muted grey center dashes (2.1m dash / 12m cycle), and bright warm desert sand ([202, 178, 140], lum ~181, rb = 62)
  populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingDeg, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [190, 180, 168];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM - 1.0) % 12 + 12) % 12) <= 2.1) return [142, 132, 118];
      return [68, 49, 32];
    }
    return [202, 178, 140];
  });

  // Case A: Point in center with OSM 1S corridor
  const ptWithOsm = makePoint(1801, lat, lon, '1S-DEEP-SEPIA-OSM');
  computeOsmDistances([ptWithOsm], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptWithOsm], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptWithOsm], 0, 'sat', false);

  assert.equal(ptWithOsm.satInside, true);
  assert.equal(ptWithOsm.inside, true);
  assert.equal(ptWithOsm.satRadar?.pattern, '3_lines');
  assert.ok((ptWithOsm.satRadar?.centerlinePts.length ?? 0) >= 6);

  // Case B: Regional Overpass miss (no OSM ways) still detects 1S visually in standalone satellite sweep
  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingDeg, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [190, 180, 168];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM - 1.0) % 12 + 12) % 12) <= 2.1) return [142, 132, 118];
      return [68, 49, 32];
    }
    return [202, 178, 140];
  });
  const ptNoOsm = makePoint(1802, lat, lon, '1S-DEEP-SEPIA-NO-OSM');
  computeSatDistances([ptNoOsm], ZMAX_SAT, false);
  classifyPoints([ptNoOsm], 0, 'sat', false);

  assert.equal(ptNoOsm.satInside, true);
  assert.equal(ptNoOsm.inside, true);
  assert.equal(ptNoOsm.satRadar?.pattern, '3_lines');

  // Case C: Off-road point on bright desert shoulder (+6.5m perpendicular) is rejected with 0 green mask paint
  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingDeg, (uM, vM) => {
    if (Math.abs(uM) <= 3.7) {
      if (Math.abs(uM + 3.45) <= 0.18 || Math.abs(uM - 3.45) <= 0.18) return [190, 180, 168];
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM - 1.0) % 12 + 12) % 12) <= 2.1) return [142, 132, 118];
      return [68, 49, 32];
    }
    return [202, 178, 140];
  });
  const ptDesertOut = makePoint(
    1803,
    lat - (6.5 * uy) / mPerDegLat,
    lon + (6.5 * ux) / mPerDegLon,
    '1S-DESERT-OUT'
  );
  computeOsmDistances([ptDesertOut], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptDesertOut], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptDesertOut], 0, 'sat', false);

  assert.equal(ptDesertOut.satInside, false);
  assert.equal(ptDesertOut.inside, false);
  let paintedOut = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) {
      if (tile.bits[i] !== 0) paintedOut++;
    }
  }
  assert.equal(paintedOut, 0, 'Rejected desert pin must not paint green mask');
});

test('Regression v1.8.1 image_a9973ece & image_d956faf6: warm sepia 1S (rb 48..62, warm-cast lines chr 33..69) with +5.8m shifted OSM anchors green strip & dots on real road', () => {
  const lat = -15.72;
  const lon = -74.38;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const bearingDeg = 64;
  const th = (bearingDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  // OSM centerline is shifted +5.8m perpendicular onto the lower sandy shoulder (as in image_d956faf6.png)
  const osmShiftM = 5.8;
  const shiftedWay1S = makeStraightWay(
    19001,
    lat - (osmShiftM * uy) / mPerDegLat + (35 * vy) / mPerDegLat,
    lon + (osmShiftM * ux) / mPerDegLon - (35 * vx) / mPerDegLon,
    lat - (osmShiftM * uy) / mPerDegLat - (35 * vy) / mPerDegLat,
    lon + (osmShiftM * ux) / mPerDegLon + (35 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  const paintExactScene = (includeBerm: boolean) => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingDeg, (uM, vM) => {
      if (Math.abs(uM) <= 3.7) {
        if (Math.abs(uM + 3.45) <= 0.18) return [166, 151, 133]; // top white edge (lum 153, rb 33)
        if (Math.abs(uM - 3.45) <= 0.18) return [197, 172, 129]; // bottom white edge (lum 175, rb 68)
        if (Math.abs(uM) <= 0.18 && Math.abs((((vM - 1.5) % 11) + 11) % 11) <= 2.1) {
          return [138, 119, 90]; // warm-cast dashed centerline (lum 121, rb 48)
        }
        return uM < 0 ? [75, 55, 27] : [81, 56, 22]; // real sepia asphalt (lum ~57..60, rb 48..59)
      }
      if (includeBerm) {
        if (uM < -3.7 && uM >= -5.5) return [134, 118, 91]; // upper berm (lum 119, rb 43)
        if (uM > 3.7 && uM <= 5.5) return [156, 129, 84]; // lower shaded berm (lum 132, rb 72)
      }
      return [208, 167, 123]; // sunlit desert sand (lum 174, rb 85)
    });
  };

  // Case A: Pin on real 1S asphalt with +5.8m shifted OSM -> must detect 3_lines, turn green, and paint mask on real road
  paintExactScene(true);
  const ptRealRoad = makePoint(1901, lat, lon, '1S-REAL-A997-IN');
  computeOsmDistances([ptRealRoad], [shiftedWay1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptRealRoad], ZMAX_SAT, true, [shiftedWay1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptRealRoad], 0, 'sat', false);

  assert.equal(ptRealRoad.satInside, true);
  assert.equal(ptRealRoad.inside, true);
  assert.equal(ptRealRoad.satRadar?.pattern, '3_lines');
  assert.ok((ptRealRoad.satRadar?.centerlinePts.length ?? 0) >= 6);

  // Verify yellow dots AND green painted pixels stay centered on real road (u ~ 0), NOT dragged to +5.8m OSM shoulder
  const meanDotU =
    ptRealRoad.satRadar!.centerlinePts.reduce((acc, p) => {
      const dxM = (p[1] - lon) * mPerDegLon;
      const dyM = -(p[0] - lat) * mPerDegLat;
      return acc + dxM * ux + dyM * uy;
    }, 0) / ptRealRoad.satRadar!.centerlinePts.length;
  assert.ok(Math.abs(meanDotU) <= 1.2, `Expected dots centered on visual 1S, got u=${meanDotU.toFixed(2)}m`);

  const [rx, ry] = proj(lat, lon, ZMAX_SAT);
  const sc = mpp(lat, ZMAX_SAT);
  let paintedSumU = 0;
  let paintedCnt = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    const [, txStr, tyStr] = key.split('/');
    const tx = Number(txStr);
    const ty = Number(tyStr);
    for (let i = 0; i < 65536; i++) {
      if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
        const dxM = (tx * 256 + (i & 255) + 0.5 - rx) * sc;
        const dyM = (ty * 256 + (i >> 8) + 0.5 - ry) * sc;
        paintedSumU += dxM * ux + dyM * uy;
        paintedCnt++;
      }
    }
  }
  assert.ok(paintedCnt > 80, 'Expected green satellite strip painted over 1S');
  const meanMaskU = paintedSumU / paintedCnt;
  assert.ok(Math.abs(meanMaskU) <= 1.2, `Expected green mask centered on visual 1S, got u=${meanMaskU.toFixed(2)}m`);

  // Case B: Pin placed directly on the +5.8m shifted OSM line (desert shoulder) -> rejected with 0 green mask
  paintExactScene(true);
  const ptShiftedOsm = makePoint(
    1902,
    lat - (osmShiftM * uy) / mPerDegLat,
    lon + (osmShiftM * ux) / mPerDegLon,
    '1S-SHIFTED-OSM-OUT'
  );
  computeOsmDistances([ptShiftedOsm], [shiftedWay1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptShiftedOsm], ZMAX_SAT, true, [shiftedWay1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptShiftedOsm], 0, 'sat', false);

  assert.equal(ptShiftedOsm.satInside, false);
  assert.equal(ptShiftedOsm.inside, false);
  let paintedOnSand = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) {
      if (tile.bits[i] !== 0) paintedOnSand++;
    }
  }
  assert.equal(paintedOnSand, 0, 'Shifted OSM shoulder pin must not paint green mask');

  // Case C: Without shaded berm (sunny desert sand directly adjacent to bottom border) + standalone No-OSM sweep
  paintExactScene(false);
  const ptNoBermNoOsm = makePoint(1903, lat, lon, '1S-DIRECT-SAND-NO-OSM');
  computeSatDistances([ptNoBermNoOsm], ZMAX_SAT, false);
  classifyPoints([ptNoBermNoOsm], 0, 'sat', false);

  assert.equal(ptNoBermNoOsm.satInside, true);
  assert.equal(ptNoBermNoOsm.inside, true);
  assert.equal(ptNoBermNoOsm.satRadar?.pattern, '3_lines');
});

test('Regression v1.8.2 image_a1875b42 (34A) & dark 1S: ultra-black asphalt (lum < 25) with faint cool-blue lines & cool-grey berm detects 3_lines cleanly on road', () => {
  const lat = -16.45;
  const lon = -71.82;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  // Case A: Exact measured pixel profile from image_a1875b42.png (34A bearing ~28 deg East of North => u at 118 deg)
  const bearing34A = 118;
  const thA = (bearing34A * Math.PI) / 180;
  const uxA = Math.cos(thA);
  const uyA = Math.sin(thA);
  const vxA = -uyA;
  const vyA = uxA;

  const way34A = makeStraightWay(
    20001,
    lat - (35 * vyA) / mPerDegLat,
    lon + (35 * vxA) / mPerDegLon,
    lat + (35 * vyA) / mPerDegLat,
    lon - (35 * vxA) / mPerDegLon,
    { highway: 'trunk', name: 'Carretera 34A', ref: 'PE-34A' }
  );

  const paint34AScene = () => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearing34A, (uM) => {
      if (Math.abs(uM) <= 3.65) {
        if (Math.abs(uM + 3.45) <= 0.18) return [101, 115, 133]; // left edge (lum 113, rb -32)
        if (Math.abs(uM - 3.45) <= 0.18) return [64, 68, 71]; // muted right edge (lum 67, rb -7)
        if (Math.abs(uM) <= 0.18) return [31, 40, 57]; // faint cool-blue centerline (lum 39, rb -26)
        return [4, 10, 24]; // ultra-black asphalt (lum 9.8, rb -20)
      }
      if (uM < -3.65 && uM >= -4.3) return [31, 47, 63]; // left gutter shadow
      if (uM > 3.65 && uM <= 4.35) return [21, 26, 31]; // right gutter shadow
      if (uM > 4.35 && uM <= 7.8) return [102, 116, 119]; // right cool-grey smooth berm shoulder (lum 112, rb -17)
      return [153, 169, 184]; // exterior cool-grey terrain
    });
  };

  paint34AScene();
  const pt34AIn = makePoint(2001, lat, lon, '34A-ULTRA-BLACK-IN');
  computeOsmDistances([pt34AIn], [way34A], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([pt34AIn], ZMAX_SAT, true, [way34A], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt34AIn], 0, 'sat', false);

  assert.equal(pt34AIn.satInside, true);
  assert.equal(pt34AIn.inside, true);
  assert.equal(pt34AIn.satRadar?.pattern, '3_lines');
  const meanDotU34A =
    pt34AIn.satRadar!.centerlinePts.reduce((acc, p) => {
      const dxM = (p[1] - lon) * mPerDegLon;
      const dyM = -(p[0] - lat) * mPerDegLat;
      return acc + dxM * uxA + dyM * uyA;
    }, 0) / pt34AIn.satRadar!.centerlinePts.length;
  assert.ok(Math.abs(meanDotU34A) <= 1.2, `Expected 34A dots centered on black asphalt, got u=${meanDotU34A.toFixed(2)}m`);

  // Verify off-road point on right cool-grey berm (+5.6m) is rejected and does NOT paint green mask on berm
  paint34AScene();
  const pt34ABermOut = makePoint(
    2002,
    lat - (5.6 * uyA) / mPerDegLat,
    lon + (5.6 * uxA) / mPerDegLon,
    '34A-BERM-OUT'
  );
  computeOsmDistances([pt34ABermOut], [way34A], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([pt34ABermOut], ZMAX_SAT, true, [way34A], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt34ABermOut], 0, 'sat', false);

  assert.equal(pt34ABermOut.satInside, false);
  assert.equal(pt34ABermOut.inside, false);
  let paintedBerm = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) {
      if (tile.bits[i] !== 0) paintedBerm++;
    }
  }
  assert.equal(paintedBerm, 0, 'Rejected off-road berm pin must not paint green mask');

  // Case B: Ultra-black diagonal 1S (Panamericana Sur) with dashed faint centerline & grey rock ridge outside right edge
  const bearing1S = 58;
  const th1S = (bearing1S * Math.PI) / 180;
  const ux1S = Math.cos(th1S);
  const uy1S = Math.sin(th1S);
  const vx1S = -uy1S;
  const vy1S = ux1S;

  const way1S = makeStraightWay(
    20002,
    lat - (35 * vy1S) / mPerDegLat,
    lon + (35 * vx1S) / mPerDegLon,
    lat + (35 * vy1S) / mPerDegLat,
    lon - (35 * vx1S) / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  clearSatelliteCache();
  populateSatNeighborhood(lat, lon, ZMAX_SAT, bearing1S, (uM, vM) => {
    if (Math.abs(uM) <= 3.65) {
      if (Math.abs(uM + 3.45) <= 0.18) return [168, 174, 182]; // crisp cool-white left edge above grey sand
      if (Math.abs(uM - 3.45) <= 0.18) return [68, 72, 78]; // muted right edge beside berm margin
      if (Math.abs(uM) <= 0.18 && Math.abs(((vM % 8) + 8) % 8) <= 3.0) return [42, 48, 62]; // faint dashed center
      return [3, 7, 16]; // ultra-black asphalt (lum ~7)
    }
    if (uM > 3.65 && uM <= 4.3) return [24, 28, 34]; // shoulder edge shadow
    if (uM > 4.3 && uM <= 8.2) return [110, 114, 116]; // grey shoulder berm
    return [148, 152, 156];
  });

  const pt1SIn = makePoint(2003, lat, lon, '1S-ULTRA-BLACK-IN');
  computeOsmDistances([pt1SIn], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([pt1SIn], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([pt1SIn], 0, 'sat', false);

  assert.equal(pt1SIn.satInside, true);
  assert.equal(pt1SIn.inside, true);
  assert.equal(pt1SIn.satRadar?.pattern, '3_lines');
});

test('Regression v1.8.3 image_acbe5ffc & image_eaa02b6d: diagonal 1S dark asphalt with medium-lum white lines & smooth grey right berm detects 3_lines and honors OSM contingency', () => {
  const lat = -15.68;
  const lon = -74.45;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const bearing1S = 148.9;
  const th = (bearing1S * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  const way1S = makeStraightWay(
    21001,
    lat - (35 * vy) / mPerDegLat,
    lon + (35 * vx) / mPerDegLon,
    lat + (35 * vy) / mPerDegLat,
    lon - (35 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  // Measured cross-sectional profile from image_acbe5ffc & image_eaa02b6d:
  // - Dark diagonal asphalt (lum 20..56, rb -5..+9)
  // - 3 medium-luminance white/cool-blue lines at u = -3.5m, 0m, +3.5m (lum 114..143, below 165)
  // - Dark warm/neutral outer gutters (u = -5.65..-3.9m and +3.8..+5.9m, lum 12..39, rb +10..+21)
  // - Smooth cool-grey right berm beyond +6.1m (lum 129..149, rb 0..+7)
  const paint1SScene = (showLines: boolean) => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearing1S, (uM) => {
      if (showLines) {
        if (Math.abs(uM + 3.5) <= 0.19) return [139, 143, 152];
        if (Math.abs(uM) <= 0.19) return [124, 129, 140];
        if (Math.abs(uM - 3.5) <= 0.19) return [114, 121, 130];
      }
      if (uM >= -3.65 && uM < -0.2) return [33, 35, 34];
      if (uM > 0.2 && uM <= 3.3) return [47, 51, 52];
      if (uM >= -5.7 && uM < -3.65) return [24, 24, 18];
      if (uM > 3.65 && uM <= 5.9) return [22, 18, 9];
      if (uM < -5.7 || uM > 5.9) return [142, 142, 141];
      return [38, 42, 41];
    });
  };

  for (const tipU of [0, 1.5, 2.5]) {
    for (const useOsm of [true, false]) {
      paint1SScene(true);
      const pt = makePoint(
        21010 + Math.round(tipU * 10) + (useOsm ? 1 : 0),
        lat - (tipU * uy) / mPerDegLat,
        lon + (tipU * ux) / mPerDegLon,
        `1S-DARK-IN-${tipU}-${useOsm ? 'OSM' : 'VIS'}`
      );
      if (useOsm) computeOsmDistances([pt], [way1S], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, true, useOsm ? [way1S] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(pt.satInside, true, `Expected inside at u=${tipU}m (osm=${useOsm})`);
      assert.equal(pt.inside, true);
      assert.equal(pt.satRadar?.pattern, '3_lines');
      const dots = pt.satRadar?.centerlinePts ?? [];
      assert.ok(dots.length >= 12, `Expected >=12 radar dots at u=${tipU}m`);
      const meanDotU =
        dots.reduce((acc, p) => {
          const dxM = (p[1] - lon) * mPerDegLon;
          const dyM = -(p[0] - lat) * mPerDegLat;
          return acc + dxM * ux + dyM * uy;
        }, 0) / dots.length;
      assert.ok(Math.abs(meanDotU) <= 1.0, `Expected dots centered on road at u=${tipU}m, got ${meanDotU.toFixed(2)}m`);

      let painted = 0;
      for (const [key, tile] of Object.entries(satTileData)) {
        if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
        for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) painted++;
      }
      assert.ok(painted > 0, `Expected green mask painted at u=${tipU}m`);
    }
  }

  // Drop tip on smooth cool-grey right berm (+6.5m) must be rejected with 0 green mask
  paint1SScene(true);
  const ptBerm = makePoint(
    21050,
    lat - (6.5 * uy) / mPerDegLat,
    lon + (6.5 * ux) / mPerDegLon,
    '1S-GREY-BERM-OUT'
  );
  computeOsmDistances([ptBerm], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptBerm], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptBerm], 0, 'sat', false);

  assert.equal(ptBerm.satInside, false);
  assert.equal(ptBerm.inside, false);
  let paintedBerm = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) paintedBerm++;
  }
  assert.equal(paintedBerm, 0, 'Smooth cool-grey right berm point must not paint green mask');

  // Unmarked dark asphalt (no visible white lines): Level-3 OSM contingency must accept inside road without drifting onto grey berm
  for (const tipU of [1.5, 2.66]) {
    paint1SScene(false);
    const ptUnmarked = makePoint(
      21060 + Math.round(tipU * 10),
      lat - (tipU * uy) / mPerDegLat,
      lon + (tipU * ux) / mPerDegLon,
      `1S-UNMARKED-OSM-${tipU}`
    );
    computeOsmDistances([ptUnmarked], [way1S], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptUnmarked], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptUnmarked], 0, 'sat', false);

    assert.equal(ptUnmarked.satInside, true, `Expected OSM contingency inside at u=${tipU}m`);
    assert.equal(ptUnmarked.inside, true);
    assert.equal(ptUnmarked.satRadar?.pattern, 'osm_guide');
    const dots = ptUnmarked.satRadar?.centerlinePts ?? [];
    if (dots.length > 0) {
      const meanDotU =
        dots.reduce((acc, p) => {
          const dxM = (p[1] - lon) * mPerDegLon;
          const dyM = -(p[0] - lat) * mPerDegLat;
          return acc + dxM * ux + dyM * uy;
        }, 0) / dots.length;
      assert.ok(Math.abs(meanDotU) <= 1.2, `Unmarked fallback dots drifted onto grey berm: ${meanDotU.toFixed(2)}m`);
    }
  }
});

test('Regression v1.8.4 image_0bf376ee: sunlit warm-sepia 1S lower lane (lum 70..85, rb 38..53) & sepia border detects full 6.2m 3_lines without trapping on upper lane', () => {
  const lat = -15.68;
  const lon = -74.45;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const bearing1S = 70.96;
  const th = (bearing1S * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  const way1S = makeStraightWay(
    22001,
    lat + (35 * vy) / mPerDegLat,
    lon - (35 * vx) / mPerDegLon,
    lat - (35 * vy) / mPerDegLat,
    lon + (35 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  // Measured profile from image_0bf376ee:
  // - Upper lane shaded sepia: lum 68..76, rb 35..40 ([90, 72, 52])
  // - Lower lane sunlit warm-sepia: lum 79..85, rb 43..50 ([100, 78, 54])
  // - Dashed center line (4.3m / 12.5m cycle, ~4.5px wide): [140, 126, 110] (lum ~129, rb 30)
  // - Upper border: [148, 134, 118] (lum ~136, rb 30), Lower border median: [187, 166, 137] (lum ~169, rb 50)
  // - Upper & lower desert flanks: [145, 132, 110] and [154, 135, 96]
  const paintScene = (lowerEdgeRgb: [number, number, number] = [187, 166, 137]) => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearing1S, (uM, vM) => {
      if (Math.abs(uM + 3.1) <= 0.22) return [148, 134, 118];
      if (Math.abs(uM - 3.0) <= 0.22) return lowerEdgeRgb;
      if (Math.abs(uM) <= 0.22 && Math.abs((((vM % 12.5) + 12.5) % 12.5) - 2.15) <= 2.15) {
        return [140, 126, 110];
      }
      if (uM > -3.1 && uM < 0) return [90, 72, 52];
      if (uM >= 0 && uM < 3.0) return [100, 78, 54];
      if (uM < -3.1 && uM >= -3.9) return [125, 114, 97];
      if (uM < -3.9) return [145, 132, 110];
      return [154, 135, 96];
    });
  };

  for (const tipU of [-1.6, 1.6, 2.5]) {
    for (const useOsm of [true, false]) {
      paintScene([187, 166, 137]);
      const pt = makePoint(
        22010 + Math.round((tipU + 3) * 10) + (useOsm ? 1 : 0),
        lat - (tipU * uy) / mPerDegLat,
        lon + (tipU * ux) / mPerDegLon,
        `1S-SUNLIT-SEPIA-${tipU}-${useOsm ? 'OSM' : 'VIS'}`
      );
      if (useOsm) computeOsmDistances([pt], [way1S], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, true, useOsm ? [way1S] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(pt.satInside, true, `Expected inside lower/upper sepia lane at u=${tipU}m (osm=${useOsm})`);
      assert.equal(pt.inside, true);
      assert.ok(
        pt.satRadar?.pattern === '3_lines' || pt.satRadar?.pattern === '2_lines',
        `Expected full-road 3_lines/2_lines at u=${tipU}m, got ${pt.satRadar?.pattern}`
      );
      assert.ok((pt.satRadar?.crossWidthM ?? 0) >= 5.2, `Expected full ~6m carriageway width, got ${pt.satRadar?.crossWidthM}`);
      const dots = pt.satRadar?.centerlinePts ?? [];
      const meanDotU =
        dots.reduce((acc, p) => {
          const dxM = (p[1] - lon) * mPerDegLon;
          const dyM = -(p[0] - lat) * mPerDegLat;
          return acc + dxM * ux + dyM * uy;
        }, 0) / dots.length;
      assert.ok(Math.abs(meanDotU) <= 1.0, `Expected dots centered across full 2-lane carriageway, got ${meanDotU.toFixed(2)}m`);

      let painted = 0;
      for (const [key, tile] of Object.entries(satTileData)) {
        if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
        for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) painted++;
      }
      assert.ok(painted > 0, `Expected green corridor mask at u=${tipU}m`);
    }
  }

  // Also verify muted sepia border variant ([151, 130, 101], lum 133, rb 50) accepts full 2-lane road at tipU=+1.6m
  paintScene([151, 130, 101]);
  const ptMuted = makePoint(22090, lat - (1.6 * uy) / mPerDegLat, lon + (1.6 * ux) / mPerDegLon, '1S-MUTED-SEPIA-IN');
  computeOsmDistances([ptMuted], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptMuted], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptMuted], 0, 'sat', false);
  assert.equal(ptMuted.satInside, true);
  assert.equal(ptMuted.inside, true);
  assert.ok((ptMuted.satRadar?.crossWidthM ?? 0) >= 5.2);

  // Off-road desert point (+5.5m) is rejected cleanly with 0 painted mask
  paintScene([187, 166, 137]);
  const ptDesertOut = makePoint(
    22099,
    lat - (5.5 * uy) / mPerDegLat,
    lon + (5.5 * ux) / mPerDegLon,
    '1S-SUNLIT-SEPIA-DESERT-OUT'
  );
  computeOsmDistances([ptDesertOut], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptDesertOut], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptDesertOut], 0, 'sat', false);

  assert.equal(ptDesertOut.satInside, false);
  assert.equal(ptDesertOut.inside, false);
  let paintedOut = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) paintedOut++;
  }
  assert.equal(paintedOut, 0, 'Desert point must not paint green mask');
});

test('Regression v1.8.5 image_0eab4371: ultra-dark sepia 1S (lum 17..35, rb 19..27) with sepia-washed upper edge detects 3_lines & keeps mask off upper shoulder', () => {
  const lat = -15.62;
  const lon = -74.55;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const bearingPerpDeg = 107.32; // road runs ~17.3 deg downward-right; perp axis u is 107.32 deg
  const th = (bearingPerpDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  // Shifted OSM centerline displaced -1.2m toward upper shoulder (as seen in image_0eab4371.png)
  const osmShiftM = -1.2;
  const way1S = makeStraightWay(
    23001,
    lat - (osmShiftM * uy) / mPerDegLat + (35 * vy) / mPerDegLat,
    lon + (osmShiftM * ux) / mPerDegLon - (35 * vx) / mPerDegLon,
    lat - (osmShiftM * uy) / mPerDegLat - (35 * vy) / mPerDegLat,
    lon + (osmShiftM * ux) / mPerDegLon + (35 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
  );

  // Exact tonal cross-section from image_0eab4371.png:
  // - Upper border ridge (-3.65m): [140, 122, 104] (lum 125.4, rb 36) beside upper desert shoulder [130, 112, 91] (lum 115, rb 39)
  // - Crisp continuous center line (0m): [156, 146, 136] (lum 147.8, rb 20)
  // - Muted lower white border (+3.65m): [120, 108, 94] (lum 110.0, rb 26)
  // - Ultra-dark sepia asphalt lanes (-3.4..-0.35m and +0.35..+3.4m): lum 17.9..33.9, rb 19..27
  const paint0eabScene = () => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingPerpDeg, (uM) => {
      if (Math.abs(uM + 3.65) <= 0.22) return [140, 122, 104];
      if (Math.abs(uM) <= 0.22) return [156, 146, 136];
      if (Math.abs(uM - 3.65) <= 0.22) return [120, 108, 94];
      if (uM > -3.45 && uM < -0.25) return Math.abs(uM + 2.65) <= 0.45 ? [33, 19, 6] : [41, 31, 21];
      if (uM > 0.25 && uM < 3.45) return Math.abs(uM - 2.2) <= 0.8 ? [27, 17, 7] : [45, 35, 25];
      if (uM < -3.85) return [130, 112, 91];
      if (uM > 3.85 && uM <= 5.2) return [88, 71, 58];
      return [144, 120, 90];
    });
  };

  for (const tipU of [-3.3, -1.7, 0, 1.7]) {
    for (const useOsm of [true, false]) {
      paint0eabScene();
      const pt = makePoint(
        23010 + Math.round((tipU + 4) * 10) + (useOsm ? 1 : 0),
        lat - (tipU * uy) / mPerDegLat,
        lon + (tipU * ux) / mPerDegLon,
        `1S-0EAB-IN-${tipU}-${useOsm ? 'OSM' : 'VIS'}`
      );
      if (useOsm) computeOsmDistances([pt], [way1S], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, true, useOsm ? [way1S] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(pt.satInside, true, `Expected inside at u=${tipU}m (osm=${useOsm})`);
      assert.equal(pt.inside, true);
      assert.equal(pt.satRadar?.pattern, '3_lines', `Expected 3_lines at u=${tipU}m (osm=${useOsm})`);
      assert.equal(pt.satRadar?.lineCount, 3);
      const dots = pt.satRadar?.centerlinePts ?? [];
      assert.ok(dots.length >= 12, `Expected >=12 radar dots across 3 lines at u=${tipU}m`);
      const meanDotU =
        dots.reduce((acc, p) => {
          const dxM = (p[1] - lon) * mPerDegLon;
          const dyM = -(p[0] - lat) * mPerDegLat;
          return acc + dxM * ux + dyM * uy;
        }, 0) / dots.length;
      assert.ok(Math.abs(meanDotU) <= 1.0, `Expected dots centered on 1S carriageway, got u=${meanDotU.toFixed(2)}m`);

      const [rx, ry] = proj(pt.lat, pt.lon, ZMAX_SAT);
      const sc = mpp(pt.lat, ZMAX_SAT);
      let painted = 0;
      for (const [key, tile] of Object.entries(satTileData)) {
        if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
        const [, txs, tys] = key.split('/');
        const tx = Number(txs);
        const ty = Number(tys);
        for (let i = 0; i < 65536; i++) {
          if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
            painted++;
            const dxM = (tx * 256 + (i & 255) + 0.5 - rx) * sc;
            const dyM = (ty * 256 + (i >> 8) + 0.5 - ry) * sc;
            const uPx = tipU + dxM * ux + dyM * uy;
            assert.ok(uPx >= -4.1 && uPx <= 4.1, `Painted pixel spilled onto shoulder at u=${uPx.toFixed(2)}m`);
          }
        }
      }
      assert.ok(painted > 0, `Expected green mask painted on 1S at u=${tipU}m`);
    }
  }

  // Off-road point on upper compacted dirt beside roadside building (-6.0m) must be rejected with 0 painted mask
  paint0eabScene();
  const ptUpperDirt = makePoint(
    23099,
    lat - (-6.0 * uy) / mPerDegLat,
    lon + (-6.0 * ux) / mPerDegLon,
    '1S-0EAB-UPPER-OUT'
  );
  computeOsmDistances([ptUpperDirt], [way1S], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([ptUpperDirt], ZMAX_SAT, true, [way1S], ALL_GROUPS, ALL_COLORS);
  classifyPoints([ptUpperDirt], 0, 'sat', false);

  assert.equal(ptUpperDirt.satInside, false);
  assert.equal(ptUpperDirt.inside, false);
  let paintedUpperOut = 0;
  for (const [key, tile] of Object.entries(satTileData)) {
    if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
    for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) paintedUpperOut++;
  }
  assert.equal(paintedUpperOut, 0, 'Off-road upper shoulder pin must not paint green mask');
});

test('Regression v1.8.6 image_33d20b4e: ultra-dark 1S asphalt rejects cool-grey embankment berm ridges & anchors 3_lines on real borders', () => {
  const lat = -16.12;
  const lon = -73.45;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const bearingPerpDeg = -20.76; // highway downward-right at ~20.76° from vertical
  const th = (bearingPerpDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  const mkWay = (shiftM: number) => {
    const cLat = lat - (shiftM * uy) / mPerDegLat;
    const cLon = lon + (shiftM * ux) / mPerDegLon;
    return makeStraightWay(
      24001 + Math.round(shiftM * 10),
      cLat - (40 * vy) / mPerDegLat,
      cLon + (40 * vx) / mPerDegLon,
      cLat + (40 * vy) / mPerDegLat,
      cLon - (40 * vx) / mPerDegLon,
      { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
    );
  };
  const wayAligned = mkWay(0);
  const wayShiftedRight = mkWay(3.7); // Shifted OSM onto right cool-grey berm

  // Exact tonal cross-section from image_33d20b4e.png:
  // - Left crisp white border (-3.45m): [170, 174, 185] / [200, 204, 215]
  // - Left ultra-dark asphalt lane (-3.2..-0.35m) with subtle tire glare at -1.75m [66, 74, 86]
  // - Crisp white centerline (+0.2m): [245, 246, 248]
  // - Right ultra-dark asphalt lane (+0.5..+3.1m): [12, 15, 24]..[31, 34, 41]
  // - Muted real right white border (+3.4m): [111, 114, 121] (lum 113.9, rb -10)
  // - Cool-grey embankment berm trough (+3.8..+5.1m): [47..99, 50..98, 55..103] (rb -10..-4)
  // - False embankment crest ridges (+5.7m lum ~141, +9.0m lum ~164) & cool-grey desert terrain
  const paint33dScene = () => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingPerpDeg, (uM, vM) => {
      if (Math.abs(uM + 3.45) <= 0.22) return [184, 188, 199];
      if (Math.abs(uM - 0.15) <= 0.28) return [242, 243, 245];
      if (Math.abs(uM - 3.4) <= 0.22) return [111, 114, 121];
      if (uM > -3.2 && uM < -0.2) return Math.abs(uM + 1.75) <= 0.25 ? [66, 74, 86] : [18, 22, 33];
      if (uM > 0.45 && uM < 3.15) return [16, 19, 29];
      if (uM >= 3.65 && uM <= 5.1) return uM < 4.3 ? [56, 58, 64] : [86, 85, 91];
      if (Math.abs(uM - 5.75) <= 0.35) return [138, 138, 140];
      if (Math.abs(uM - 9.0) <= 0.35) return [164, 164, 164];
      if (uM < -3.7) return [114, 114, 117];
      const grain = Math.round(Math.sin(uM * 3.1 + vM * 2.4) * 14);
      return [122 + grain, 120 + grain, 120 + grain];
    });
  };

  // 1) Off-road pin at u=+4.95m (exact bug position in image_33d20b4e.png) must ALWAYS be rejected
  for (const [label, wayOpt] of [
    ['OSM', wayAligned],
    ['SHIFTED-OSM', wayShiftedRight],
    ['VIS', null],
  ] as const) {
    paint33dScene();
    const ptOff = makePoint(
      24010 + label.length,
      lat - (4.95 * uy) / mPerDegLat,
      lon + (4.95 * ux) / mPerDegLon,
      `1S-33D-BERM-OUT-${label}`
    );
    if (wayOpt) computeOsmDistances([ptOff], [wayOpt], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptOff], ZMAX_SAT, true, wayOpt ? [wayOpt] : [], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptOff], 0, 'sat', false);

    assert.equal(ptOff.satInside, false, `Off-road berm pin (+4.95m) must be rejected (${label})`);
    assert.equal(ptOff.inside, false);
    for (const dp of ptOff.satRadar?.centerlinePts ?? []) {
      const dxM = (dp[1] - lon) * mPerDegLon;
      const dyM = -(dp[0] - lat) * mPerDegLat;
      const uDot = dxM * ux + dyM * uy;
      assert.ok(uDot <= 4.0, `Radar dot spilled onto embankment berm at u=${uDot.toFixed(2)}m (${label})`);
    }
    let paintedOut = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) paintedOut++;
    }
    assert.equal(paintedOut, 0, `Off-road berm pin must paint 0 green mask (${label})`);
  }

  // 2) On-road pins inside ultra-dark 1S lanes must validate 3_lines and paint mask strictly inside [-4.0m .. +4.0m]
  for (const tipU of [-1.8, 0, 1.8, 2.7]) {
    for (const useOsm of [true, false]) {
      paint33dScene();
      const ptIn = makePoint(
        24050 + Math.round((tipU + 3) * 10) + (useOsm ? 1 : 0),
        lat - (tipU * uy) / mPerDegLat,
        lon + (tipU * ux) / mPerDegLon,
        `1S-33D-IN-${tipU}-${useOsm ? 'OSM' : 'VIS'}`
      );
      if (useOsm) computeOsmDistances([ptIn], [wayAligned], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([ptIn], ZMAX_SAT, true, useOsm ? [wayAligned] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([ptIn], 0, 'sat', false);

      assert.equal(ptIn.satInside, true, `Expected inside at u=${tipU}m (osm=${useOsm})`);
      assert.equal(ptIn.inside, true);
      assert.equal(ptIn.satRadar?.pattern, '3_lines', `Expected 3_lines at u=${tipU}m (osm=${useOsm})`);
      assert.equal(ptIn.satRadar?.lineCount, 3);
      for (const dp of ptIn.satRadar?.centerlinePts ?? []) {
        const dxM = (dp[1] - lon) * mPerDegLon;
        const dyM = -(dp[0] - lat) * mPerDegLat;
        const uDot = dxM * ux + dyM * uy;
        assert.ok(uDot >= -4.0 && uDot <= 4.0, `On-road dot strayed to berm at u=${uDot.toFixed(2)}m`);
      }

      const [rx, ry] = proj(ptIn.lat, ptIn.lon, ZMAX_SAT);
      const sc = mpp(ptIn.lat, ZMAX_SAT);
      let paintedIn = 0;
      for (const [key, tile] of Object.entries(satTileData)) {
        if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
        const [, txs, tys] = key.split('/');
        const tx = Number(txs);
        const ty = Number(tys);
        for (let i = 0; i < 65536; i++) {
          if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
            paintedIn++;
            const dxM = (tx * 256 + (i & 255) + 0.5 - rx) * sc;
            const dyM = (ty * 256 + (i >> 8) + 0.5 - ry) * sc;
            const uPx = tipU + dxM * ux + dyM * uy;
            assert.ok(uPx >= -4.1 && uPx <= 4.1, `Painted pixel spilled onto shoulder at u=${uPx.toFixed(2)}m`);
          }
        }
      }
      assert.ok(paintedIn > 0, `Expected green mask painted on 1S at u=${tipU}m`);
    }
  }
});

test('Regression v1.8.7 Carretera 30A (9 screenshots): sunlit cool-blue 30A detects 3_lines & rejects adjacent talus slopes/berms', () => {
  const lat = -14.68;
  const lon = -74.92;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const mkSceneHelpers = (bearingPerpDeg: number, idBase: number, shiftOsmM: number) => {
    const th = (bearingPerpDeg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    const wayAligned = makeStraightWay(
      idBase,
      lat - (35 * vy) / mPerDegLat,
      lon + (35 * vx) / mPerDegLon,
      lat + (35 * vy) / mPerDegLat,
      lon - (35 * vx) / mPerDegLon,
      { highway: 'primary', name: 'Carretera 30A', ref: '30A' }
    );
    const wayShifted = makeStraightWay(
      idBase + 1,
      lat - (shiftOsmM * uy + 35 * vy) / mPerDegLat,
      lon + (shiftOsmM * ux + 35 * vx) / mPerDegLon,
      lat - (shiftOsmM * uy - 35 * vy) / mPerDegLat,
      lon + (shiftOsmM * ux - 35 * vx) / mPerDegLon,
      { highway: 'primary', name: 'Carretera 30A', ref: '30A' }
    );
    return { ux, uy, wayAligned, wayShifted };
  };

  const countPaintedPixels = (): number => {
    let n = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < tile.bits.length; i++) if (tile.bits[i] !== 0) n++;
    }
    return n;
  };

  const assertMaskAndDotsInside = (
    pt: PointRow,
    tipU: number,
    ux: number,
    uy: number,
    minU: number,
    maxU: number,
    label: string
  ) => {
    for (const dp of pt.satRadar?.centerlinePts ?? []) {
      const dxM = (dp[1] - lon) * mPerDegLon;
      const dyM = -(dp[0] - lat) * mPerDegLat;
      const uDot = dxM * ux + dyM * uy;
      assert.ok(uDot >= minU && uDot <= maxU, `Dot strayed outside real 30A at u=${uDot.toFixed(2)}m (${label})`);
    }
    const [rx, ry] = proj(pt.lat, pt.lon, ZMAX_SAT);
    const sc = mpp(pt.lat, ZMAX_SAT);
    let painted = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      const [, txs, tys] = key.split('/');
      const tx = Number(txs);
      const ty = Number(tys);
      for (let i = 0; i < 65536; i++) {
        if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
          painted++;
          const dxM = (tx * 256 + (i & 255) + 0.5 - rx) * sc;
          const dyM = (ty * 256 + (i >> 8) + 0.5 - ry) * sc;
          const uPx = tipU + dxM * ux + dyM * uy;
          assert.ok(uPx >= minU - 0.15 && uPx <= maxU + 0.15, `Mask pixel leaked outside 30A at u=${uPx.toFixed(2)}m (${label})`);
        }
      }
    }
    assert.ok(painted > 0, `Expected green mask painted on 30A (${label})`);
  };

  // Subcase A (image_50198729 / fc2015c5 / 5463b18e): high-lum sunlit cool-blue 30A (lum 160..183, rb -33..-20)
  // + blue-cast 3_lines (chr 26..33, rb -33..-15) next to dark cliff shadows (lum 12..45)
  {
    const { ux, uy, wayAligned } = mkSceneHelpers(96, 25000, -5.0);
    const paintA = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 96, (uM, vM) => {
        if (Math.abs(uM + 3.4) <= 0.24) return [218, 229, 246]; // upper blue-tinted white border (chr 28)
        if (Math.abs(uM - 3.4) <= 0.24) return [205, 221, 236]; // lower blue-tinted white border (chr 31)
        if (Math.abs(uM) <= 0.22 && ((Math.floor((vM + 50) / 7.5) % 7.5) >= 0) && (((vM + 50) % 7.5) < 3.0)) {
          return [200, 214, 229]; // dashed blue-cast centerline (lum 211, rb -29)
        }
        if (uM > -3.15 && uM < -0.22) return [164, 177, 192]; // bright cool-blue upper lane (lum 175, rb -28)
        if (uM > 0.22 && uM < 3.15) return [158, 171, 187]; // bright cool-blue lower lane (lum 169, rb -29)
        if (uM >= -4.8 && uM <= -3.65) return [42, 43, 47]; // dark upper ditch shadow
        if (uM >= 3.65 && uM <= 5.2) return [68, 70, 74]; // lower shadow
        const g = Math.round(Math.sin(uM * 2.7 + vM * 2.1) * 14);
        return [110 + g, 102 + g, 95 + g];
      });
    };

    for (const tipU of [-1.7, 0, 1.8]) {
      for (const useOsm of [true, false]) {
        paintA();
        const pt = makePoint(
          25010 + Math.round((tipU + 3) * 10) + (useOsm ? 1 : 0),
          lat - (tipU * uy) / mPerDegLat,
          lon + (tipU * ux) / mPerDegLon,
          `30A-SUBA-${tipU}`
        );
        if (useOsm) computeOsmDistances([pt], [wayAligned], ALL_GROUPS, ALL_COLORS);
        computeSatDistances([pt], ZMAX_SAT, true, useOsm ? [wayAligned] : [], ALL_GROUPS, ALL_COLORS);
        classifyPoints([pt], 0, 'sat', false);
        assert.equal(pt.satInside, true, `Subcase A expected inside at u=${tipU}m (osm=${useOsm})`);
        assert.equal(pt.satRadar?.pattern, '3_lines', `Subcase A expected 3_lines at u=${tipU}m (osm=${useOsm})`);
        assertMaskAndDotsInside(pt, tipU, ux, uy, -4.0, 4.0, `SubA-${tipU}`);
      }
    }
  }

  // Subcase B (image_c7c81b31 / 25c91137): diagonal sunlit 30A (lum 146..170, rb -25..-14) with shifted OSM (+6m on upper slope)
  {
    const { ux, uy, wayShifted } = mkSceneHelpers(112, 25100, -6.0);
    const paintB = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 112, (uM, vM) => {
        if (Math.abs(uM + 3.5) <= 0.24) return [192, 201, 208]; // left border
        if (Math.abs(uM - 3.5) <= 0.24) return [195, 202, 213]; // right border
        if (Math.abs(uM) <= 0.22 && ((vM + 50) % 7.5) < 3.0) return [214, 224, 232]; // dashed center
        if (uM > -3.25 && uM < 3.25) return uM < 0 ? [150, 159, 165] : [155, 165, 173]; // sunlit cool 30A
        if (uM < -3.8 && uM > -6.5) {
          const rock = Math.round(Math.sin(uM * 4.2 + vM * 3.1) * 20);
          return [102 + rock, 100 + rock, 96 + rock]; // upper shoulder/slope rock
        }
        const talus = Math.round(Math.sin(uM * 3.6 + vM * 2.9) * 18);
        return [135 + talus, 125 + talus, 115 + talus];
      });
    };

    paintB();
    const ptRoad = makePoint(25110, lat - (-2.2 * uy) / mPerDegLat, lon + (-2.2 * ux) / mPerDegLon, '30A-SUBB-IN');
    computeOsmDistances([ptRoad], [wayShifted], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptRoad], ZMAX_SAT, true, [wayShifted], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptRoad], 0, 'sat', false);
    assert.equal(ptRoad.satInside, true, 'Subcase B upper-lane pin must pass with shifted OSM');
    assert.equal(ptRoad.satRadar?.pattern, '3_lines', 'Subcase B must detect 3_lines');
    assertMaskAndDotsInside(ptRoad, -2.2, ux, uy, -4.1, 4.1, 'SubB-In');

    paintB();
    const ptSlope = makePoint(25111, lat - (-6.0 * uy) / mPerDegLat, lon + (-6.0 * ux) / mPerDegLon, '30A-SUBB-OUT');
    computeOsmDistances([ptSlope], [wayShifted], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptSlope], ZMAX_SAT, true, [wayShifted], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptSlope], 0, 'sat', false);
    assert.equal(ptSlope.satInside, false, 'Subcase B pin on shifted OSM (-6.0m) over slope must be rejected');
    assert.equal(countPaintedPixels(), 0, 'Subcase B off-road slope pin must paint 0 green mask');
  }

  // Subcase C (image_12363f42 / ec178322): diagonal 30A beside rough warm-grey talus slope (lum 110..151, rb +7..+11) + shifted OSM
  {
    const { ux, uy, wayShifted } = mkSceneHelpers(116, 25200, -5.8);
    const paintC = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 116, (uM, vM) => {
        if (Math.abs(uM + 3.45) <= 0.24) return [208, 212, 218];
        if (Math.abs(uM - 3.45) <= 0.24) return [206, 209, 215];
        if (Math.abs(uM) <= 0.22 && ((vM + 50) % 7.5) < 3.0) return [218, 222, 228];
        if (uM > -3.2 && uM < 3.2) return [142, 149, 160]; // smooth cool-blue 30A (rb -18)
        // Upper-left & outer rough brownish-grey Andean talus (lum ~115..152, rb +8..+28)
        const rough = Math.round(Math.sin(uM * 3.8 + vM * 3.4) * 20);
        return uM < -3.7 && uM > -8.5 ? [136 + rough, 128 + rough, 127 + rough] : [152 + rough, 130 + rough, 118 + rough];
      });
    };

    paintC();
    const ptTalus = makePoint(25210, lat - (-5.8 * uy) / mPerDegLat, lon + (-5.8 * ux) / mPerDegLon, '30A-SUBC-TALUS-OUT');
    computeOsmDistances([ptTalus], [wayShifted], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptTalus], ZMAX_SAT, true, [wayShifted], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptTalus], 0, 'sat', false);
    assert.equal(ptTalus.satInside, false, 'Subcase C off-road talus pin with shifted OSM must be rejected');
    for (const dp of ptTalus.satRadar?.centerlinePts ?? []) {
      const dxM = (dp[1] - lon) * mPerDegLon;
      const dyM = -(dp[0] - lat) * mPerDegLat;
      const uDot = dxM * ux + dyM * uy;
      assert.ok(uDot >= -4.1 && uDot <= 4.1, `Subcase C rejected talus pin drew dot on talus slope at u=${uDot.toFixed(2)}m`);
    }
    assert.equal(countPaintedPixels(), 0, 'Subcase C rejected talus pin must paint 0 green mask');

    paintC();
    const ptRoadC = makePoint(25211, lat - (-1.4 * uy) / mPerDegLat, lon + (-1.4 * ux) / mPerDegLon, '30A-SUBC-ROAD-IN');
    computeOsmDistances([ptRoadC], [wayShifted], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptRoadC], ZMAX_SAT, true, [wayShifted], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptRoadC], 0, 'sat', false);
    assert.equal(ptRoadC.satInside, true, 'Subcase C on-road pin must pass even when OSM is shifted onto talus');
    assert.equal(ptRoadC.satRadar?.pattern, '3_lines');
    assertMaskAndDotsInside(ptRoadC, -1.4, ux, uy, -4.0, 4.0, 'SubC-In');
  }

  // Subcase D (image_c2cdfa0a): crisp-border 30A (lum 178..185) + uneven lane wear (118..160) beside rocky left shoulder (lum 118..145, rb +7)
  {
    const { ux, uy, wayAligned } = mkSceneHelpers(18, 25300, -4.2);
    const paintD = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 18, (uM, vM) => {
        if (Math.abs(uM + 3.45) <= 0.24) return [180, 187, 189]; // crisp left white border (lum 185)
        if (Math.abs(uM - 3.45) <= 0.24) return [174, 181, 189]; // crisp right white border (lum 180)
        if (Math.abs(uM) <= 0.22 && ((vM + 50) % 7.5) < 3.0) return [188, 195, 200]; // dashed centerline
        if (uM > -3.2 && uM < -0.22) return [124, 132, 136]; // worn left lane
        if (uM > 0.22 && uM < 3.2) return Math.abs(uM - 1.65) <= 0.4 ? [152, 163, 165] : [134, 144, 152]; // worn wheeltrack inside right lane
        // Left rocky shoulder (-6.8..-3.7m): warm-grey rb +7..+15
        if (uM >= -7.2 && uM <= -3.7) {
          const rk = Math.round(Math.sin(uM * 3.1 + vM * 2.5) * 14);
          return [136 + rk, 131 + rk, 125 + rk];
        }
        return [112, 104, 98];
      });
    };

    paintD();
    const ptLeftLane = makePoint(25310, lat - (-2.1 * uy) / mPerDegLat, lon + (-2.1 * ux) / mPerDegLon, '30A-SUBD-IN');
    computeOsmDistances([ptLeftLane], [wayAligned], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptLeftLane], ZMAX_SAT, true, [wayAligned], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptLeftLane], 0, 'sat', false);
    assert.equal(ptLeftLane.satInside, true, 'Subcase D left-lane pin must validate 30A');
    assert.equal(ptLeftLane.satRadar?.pattern, '3_lines', 'Subcase D must pick symmetric 3_lines');
    assertMaskAndDotsInside(ptLeftLane, -2.1, ux, uy, -4.0, 4.0, 'SubD-In');

    paintD();
    const ptShoulder = makePoint(25311, lat - (-5.3 * uy) / mPerDegLat, lon + (-5.3 * ux) / mPerDegLon, '30A-SUBD-OUT');
    computeSatDistances([ptShoulder], ZMAX_SAT, true, [], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptShoulder], 0, 'sat', false);
    assert.equal(ptShoulder.satInside, false, 'Subcase D off-road rocky shoulder pin (-5.3m) must be rejected');
    assert.equal(countPaintedPixels(), 0, 'Subcase D off-road shoulder must paint 0 green mask');
  }

  // Subcase E (image_7f1d87fc): sunlit 30A (lum 152..173, rb -32..-22, chr 32..42 borders) next to flat upper berm (-6.5..-3.7m)
  // bounded by cliff shadow (-8.5m). Off-road pin just outside upper border (-4.6m) must be rejected with 0 mask.
  {
    const { ux, uy, wayAligned } = mkSceneHelpers(103, 25400, 0);
    const paintE = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 103, (uM, vM) => {
        if (Math.abs(uM + 3.45) <= 0.25) return [211, 230, 253]; // high-chr upper white border (rb -42, chr 42)
        if (Math.abs(uM - 3.45) <= 0.25) return [192, 205, 225]; // lower white border (rb -33, chr 33)
        if (Math.abs(uM) <= 0.22 && ((vM + 50) % 7.5) < 3.0) return [184, 197, 216]; // dashed centerline
        if (uM > -3.15 && uM < -0.22) return [148, 161, 170]; // upper cool-blue sunlit lane
        if (uM > 0.22 && uM < 3.15) return [158, 172, 186]; // lower cool-blue sunlit lane
        if (uM <= -3.7 && uM >= -7.8) return [140, 146, 158]; // flat upper berm
        if (uM < -7.8 && uM >= -9.0) return [16, 12, 9]; // black cliff shadow edge above berm
        if (uM >= 3.7 && uM <= 7.2) return [138, 142, 138]; // lower shoulder
        if (uM > 7.2 && uM <= 8.5) return [32, 33, 24]; // lower cliff shadow
        return [120, 118, 112];
      });
    };

    for (const [useOsm, label] of [[true, 'OSM'], [false, 'VIS']] as const) {
      paintE();
      const ptOffUpper = makePoint(
        25410 + (useOsm ? 1 : 0),
        lat - (-4.65 * uy) / mPerDegLat,
        lon + (-4.65 * ux) / mPerDegLon,
        `30A-SUBE-OUT-${label}`
      );
      if (useOsm) computeOsmDistances([ptOffUpper], [wayAligned], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([ptOffUpper], ZMAX_SAT, true, useOsm ? [wayAligned] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([ptOffUpper], 0, 'sat', false);
      assert.equal(ptOffUpper.satInside, false, `Subcase E off-road berm pin (-4.65m) must be rejected (${label})`);
      assert.equal(ptOffUpper.inside, false);
      assert.equal(countPaintedPixels(), 0, `Subcase E off-road berm pin must paint 0 green mask (${label})`);
    }

    for (const tipU of [-1.6, 0, 1.6]) {
      paintE();
      const ptOnRoad = makePoint(
        25420 + Math.round((tipU + 2) * 10),
        lat - (tipU * uy) / mPerDegLat,
        lon + (tipU * ux) / mPerDegLon,
        `30A-SUBE-IN-${tipU}`
      );
      computeOsmDistances([ptOnRoad], [wayAligned], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([ptOnRoad], ZMAX_SAT, true, [wayAligned], ALL_GROUPS, ALL_COLORS);
      classifyPoints([ptOnRoad], 0, 'sat', false);
      assert.equal(ptOnRoad.satInside, true, `Subcase E expected inside at u=${tipU}m`);
      assert.equal(ptOnRoad.satRadar?.pattern, '3_lines', `Subcase E expected 3_lines at u=${tipU}m`);
      assertMaskAndDotsInside(ptOnRoad, tipU, ux, uy, -4.0, 4.0, `SubE-${tipU}`);
    }
  }

  // Subcase F (image_dac01fc7 / image_7487893c / image_1c5f6184 / image_b75b09ef):
  // High-lum cool-blue sunlit 30A (lum 162..177, rb -36..-22, dashed center lum 189..211 chr 30..40)
  // directly bordered by a narrow 1m pitch-black cliff shadow pit (lum 5..19) on the upper shoulder.
  {
    const { ux, uy, wayAligned } = mkSceneHelpers(99, 25500, 0);
    const paintF = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 99, (uM, vM) => {
        if (Math.abs(uM + 3.45) <= 0.25) return [196, 212, 232]; // upper white border (rb -36, chr 36)
        if (Math.abs(uM - 3.45) <= 0.25) return [192, 206, 224]; // lower white border (rb -32, chr 32)
        if (Math.abs(uM) <= 0.22 && ((vM + 50) % 7.5) < 3.0) return [186, 198, 216]; // dashed center (lum 197, rb -30)
        if (uM > -3.15 && uM < -0.22) return [161, 174, 191]; // sunlit cool-blue upper lane (lum 173, rb -30)
        if (uM > 0.22 && uM < 3.15) return [160, 173, 189]; // sunlit cool-blue lower lane (lum 172, rb -29)
        if (uM <= -3.7 && uM >= -4.8) return [8, 3, 10]; // pitch-black cliff shadow directly beside upper border (lum 5.3)
        if (uM < -4.8) {
          const rock = Math.round(Math.sin(uM * 3.2 + vM * 2.4) * 14);
          return [112 + rock, 108 + rock, 106 + rock];
        }
        const talus = Math.round(Math.sin(uM * 2.9 + vM * 2.3) * 12);
        return [122 + talus, 118 + talus, 112 + talus];
      });
    };

    for (const tipU of [-1.7, 0.2, 1.8]) {
      for (const useOsm of [true, false]) {
        paintF();
        const ptRoadF = makePoint(
          25510 + Math.round((tipU + 3) * 10) + (useOsm ? 1 : 0),
          lat - (tipU * uy) / mPerDegLat,
          lon + (tipU * ux) / mPerDegLon,
          `30A-SUBF-IN-${tipU}-${useOsm ? 'OSM' : 'VIS'}`
        );
        if (useOsm) computeOsmDistances([ptRoadF], [wayAligned], ALL_GROUPS, ALL_COLORS);
        computeSatDistances([ptRoadF], ZMAX_SAT, true, useOsm ? [wayAligned] : [], ALL_GROUPS, ALL_COLORS);
        classifyPoints([ptRoadF], 0, 'sat', false);
        assert.equal(ptRoadF.satInside, true, `Subcase F expected inside at u=${tipU}m (osm=${useOsm})`);
        assert.equal(ptRoadF.satRadar?.pattern, '3_lines', `Subcase F expected 3_lines next to cliff shadow (osm=${useOsm})`);
        assertMaskAndDotsInside(ptRoadF, tipU, ux, uy, -4.0, 4.0, `SubF-${tipU}`);
      }
    }

    paintF();
    const ptCliffShadow = makePoint(25550, lat - (-4.25 * uy) / mPerDegLat, lon + (-4.25 * ux) / mPerDegLon, '30A-SUBF-SHADOW-OUT');
    computeSatDistances([ptCliffShadow], ZMAX_SAT, true, [], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptCliffShadow], 0, 'sat', false);
    assert.equal(ptCliffShadow.satInside, false, 'Subcase F pin on black cliff shadow beside road (-4.25m) must be rejected');
    assert.equal(countPaintedPixels(), 0, 'Subcase F cliff shadow pin must paint 0 green mask');
  }

  // Subcase G (image_47a415de / image_9bbcbef9 / image_b4d48950 / image_843b46f5 / image_a88c87e5):
  // Sunlit 30A (lum 143..175, rb -29..-14) with warm reddish-brown outer talus slope (rb +8..+23)
  // and shifted OSM corridor placed over the upper rocky shoulder/slope (-5.5m).
  {
    const { ux, uy, wayShifted } = mkSceneHelpers(105, 25600, -5.5);
    const paintG = () => {
      clearSatelliteCache();
      populateSatNeighborhood(lat, lon, ZMAX_SAT, 105, (uM, vM) => {
        if (Math.abs(uM + 3.45) <= 0.24) return [196, 206, 218]; // upper white border (rb -22)
        if (Math.abs(uM - 3.45) <= 0.24) return [202, 211, 224]; // lower white border (rb -22)
        if (Math.abs(uM) <= 0.22 && ((vM + 50) % 7.5) < 3.0) return [198, 208, 220]; // dashed center
        if (uM > -3.2 && uM < 3.2) return [152, 162, 174]; // sunlit cool-blue 30A carriageway (lum 161, rb -22)
        // Upper & outer reddish-brown rocky Andean talus (rb +14..+22, lum 108..178)
        const grain = Math.round(Math.sin(uM * 3.4 + vM * 2.8) * 16);
        return uM < -3.7 && uM > -5.2
          ? [96 + grain, 90 + grain, 86 + grain]
          : [164 + grain, 148 + grain, 142 + grain];
      });
    };

    for (const uOut of [-4.6, -5.8]) {
      paintG();
      const ptSlopeG = makePoint(
        25610 + Math.round(Math.abs(uOut) * 10),
        lat - (uOut * uy) / mPerDegLat,
        lon + (uOut * ux) / mPerDegLon,
        `30A-SUBG-OUT-${uOut}`
      );
      computeOsmDistances([ptSlopeG], [wayShifted], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([ptSlopeG], ZMAX_SAT, true, [wayShifted], ALL_GROUPS, ALL_COLORS);
      classifyPoints([ptSlopeG], 0, 'sat', false);
      assert.equal(ptSlopeG.satInside, false, `Subcase G off-road pin at u=${uOut}m with shifted OSM must be rejected`);
      assert.equal(countPaintedPixels(), 0, `Subcase G off-road pin at u=${uOut}m must paint 0 green mask`);
    }

    paintG();
    const ptRoadG = makePoint(25650, lat - (0 * uy) / mPerDegLat, lon + (0 * ux) / mPerDegLon, '30A-SUBG-IN');
    computeOsmDistances([ptRoadG], [wayShifted], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([ptRoadG], ZMAX_SAT, true, [wayShifted], ALL_GROUPS, ALL_COLORS);
    classifyPoints([ptRoadG], 0, 'sat', false);
    assert.equal(ptRoadG.satInside, true, 'Subcase G center-lane pin must pass with shifted OSM');
    assert.equal(ptRoadG.satRadar?.pattern, '3_lines', 'Subcase G must detect 3_lines');
    assertMaskAndDotsInside(ptRoadG, 0, ux, uy, -4.0, 4.0, 'SubG-In');
  }
});

test('Regression v1.8.8 image_bf30a0b1: 1S Panamericana Sur rejects pale dirt ("tierra clara") ridges as road borders and anchors mask on dark asphalt', () => {
  const lat = -16.65;
  const lon = -71.85;
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  // Diagonal Panamericana Sur (~19.5 deg down-right -> perp 109.5 deg) matching image_bf30a0b1.png:
  // - Dark asphalt carriageway in [-2.75m .. +2.75m] (upper lane ~lum 64 with tire glare 87, lower lane ~lum 56)
  // - Continuous cool-white center line at u = 0m (lum 149..155, rb -20)
  // - Pale compacted dirt embankments ("tierra clara", lum 135..162, rb -6..+10) outside both edges
  const bearingPerpDeg = 109.5;
  const th = (bearingPerpDeg * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const wayAligned = makeStraightWay(
    28001,
    lat - (-45 * vy) / mPerDegLat,
    lon + (-45 * vx) / mPerDegLon,
    lat - (45 * vy) / mPerDegLat,
    lon + (45 * vx) / mPerDegLon,
    { highway: 'trunk', ref: 'PE-1S', name: 'Panamericana Sur' }
  );

  const paint1SBf = () => {
    clearSatelliteCache();
    populateSatNeighborhood(lat, lon, ZMAX_SAT, bearingPerpDeg, (uM, vM) => {
      if (Math.abs(uM) <= 0.22) return [139, 149, 159]; // continuous cool-white center line (lum ~147, rb -20)
      if (uM >= -2.75 && uM < -0.22) {
        // Upper dark asphalt lane with gradual tire-glare sheen peaking around -1.5m (48 -> 84 -> 52)
        const glare = Math.round(32 * Math.exp(-Math.pow((uM + 1.5) / 0.65, 2)));
        return [50 + glare, 52 + glare, 50 + glare];
      }
      if (uM > 0.22 && uM <= 2.75) return [56, 54, 48]; // lower dark asphalt lane (lum ~54, rb +8)
      // Upper pale "tierra clara" embankment & compacted earth slope (sharp ~0.35m edge transition)
      if (uM < -2.75 && uM >= -3.1) {
        const t = Math.min(1, Math.max(0, (-2.75 - uM) / 0.35));
        const base = Math.round(70 + t * 65);
        return [base - 1, base + 1, base + 2];
      }
      if (uM < -3.1 && uM >= -7.2) {
        const tex = Math.round(Math.sin(uM * 2.1 + vM * 1.4) * 5);
        return [146 + tex, 146 + tex, 141 + tex];
      }
      // Lower pale dirt embankment & ridge around +4.25m (lum 154..162, rb +9)
      if (uM > 2.75 && uM <= 3.1) {
        const t = Math.min(1, Math.max(0, (uM - 2.75) / 0.35));
        const r = Math.round(70 + t * 65);
        const g = Math.round(67 + t * 63);
        const b = Math.round(60 + t * 60);
        return [r, g, b];
      }
      if (uM > 3.1 && uM <= 4.75) return [158, 154, 145];
      const d = Math.round(Math.sin(uM * 1.9 + vM * 1.3) * 6);
      return [152 + d, 149 + d, 140 + d];
    });
  };

  const countPaintedBits = () => {
    let total = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < 65536; i++) {
        if ((tile.bits[i >> 3] >> (i & 7)) & 1) total++;
      }
    }
    return total;
  };

  // 1) Off-road pins in pale dirt embankments (-4.8m exact pin in image_bf30a0b1, -3.65m near berm, +4.25m lower berm)
  for (const offU of [-4.8, -3.65, 4.25]) {
    for (const useOsm of [true, false]) {
      paint1SBf();
      const ptOff = makePoint(
        28100 + Math.round((offU + 6) * 10) + (useOsm ? 1 : 0),
        lat - (offU * uy) / mPerDegLat,
        lon + (offU * ux) / mPerDegLon,
        `1S-BF-OUT-${offU}-${useOsm ? 'OSM' : 'VIS'}`
      );
      if (useOsm) computeOsmDistances([ptOff], [wayAligned], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([ptOff], ZMAX_SAT, true, useOsm ? [wayAligned] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([ptOff], 0, 'sat', false);

      assert.equal(ptOff.satInside, false, `Off-road pale dirt pin (u=${offU}m, osm=${useOsm}) must be rejected`);
      assert.equal(ptOff.inside, false);
      assert.equal(countPaintedBits(), 0, `Off-road pale dirt pin (u=${offU}m, osm=${useOsm}) must paint 0 green mask`);
    }
  }

  // 2) On-road pins inside dark 1S asphalt lanes must validate and anchor mask/dots strictly on real 1S [-3.2m .. +3.2m]
  for (const tipU of [-1.35, 0, 1.35]) {
    for (const useOsm of [true, false]) {
      paint1SBf();
      const ptIn = makePoint(
        28200 + Math.round((tipU + 3) * 10) + (useOsm ? 1 : 0),
        lat - (tipU * uy) / mPerDegLat,
        lon + (tipU * ux) / mPerDegLon,
        `1S-BF-IN-${tipU}-${useOsm ? 'OSM' : 'VIS'}`
      );
      if (useOsm) computeOsmDistances([ptIn], [wayAligned], ALL_GROUPS, ALL_COLORS);
      computeSatDistances([ptIn], ZMAX_SAT, true, useOsm ? [wayAligned] : [], ALL_GROUPS, ALL_COLORS);
      classifyPoints([ptIn], 0, 'sat', false);

      assert.equal(ptIn.satInside, true, `On-road 1S pin (u=${tipU}m, osm=${useOsm}) must be accepted`);
      assert.equal(ptIn.inside, true);
      assert.ok(
        (ptIn.satRadar?.crossWidthM ?? 0) <= 6.4,
        `1S width must stay anchored on real asphalt (~5.5m), got ${ptIn.satRadar?.crossWidthM}`
      );
      for (const dp of ptIn.satRadar?.centerlinePts ?? []) {
        const dxM = (dp[1] - lon) * mPerDegLon;
        const dyM = -(dp[0] - lat) * mPerDegLat;
        const uDot = dxM * ux + dyM * uy;
        assert.ok(
          uDot >= -3.25 && uDot <= 3.25,
          `1S radar dot spilled onto pale dirt at u=${uDot.toFixed(2)}m (osm=${useOsm})`
        );
      }
      const [rx, ry] = proj(ptIn.lat, ptIn.lon, ZMAX_SAT);
      const sc = mpp(ptIn.lat, ZMAX_SAT);
      let painted = 0;
      for (const [key, tile] of Object.entries(satTileData)) {
        if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
        const [, txS, tyS] = key.split('/');
        const tx = Number(txS);
        const ty = Number(tyS);
        for (let i = 0; i < 65536; i++) {
          if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
            painted++;
            const dxM = (tx * 256 + (i & 255) + 0.5 - rx) * sc;
            const dyM = (ty * 256 + (i >> 8) + 0.5 - ry) * sc;
            const uPx = tipU + dxM * ux + dyM * uy;
            assert.ok(
              uPx >= -3.35 && uPx <= 3.35,
              `1S mask leaked into pale dirt at u=${uPx.toFixed(2)}m (osm=${useOsm})`
            );
          }
        }
      }
      assert.ok(painted > 0, `Expected green mask painted on 1S road (u=${tipU}m, osm=${useOsm})`);
    }
  }
});

test('Regression v1.9 1S Panamericana Sur & Puente Ocona (8 screenshots): shadow/ditch rejection & on-road sunlit/shaded detection', () => {
  const readPngRgba = (fileName: string): { w: number; h: number; rgba: Uint8ClampedArray } => {
    const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', fileName);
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
      } else if (type === 'IDAT') {
        idat.push(data);
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
    const stride = w * bpp;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    let p = 0;
    for (let y = 0; y < h; y++) {
      const filter = raw[p++];
      for (let i = 0; i < stride; i++) {
        const x = raw[p++];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 255;
        else if (filter === 2) val = (x + b) & 255;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pr = a + b - c;
          const pa = Math.abs(pr - a);
          const pb = Math.abs(pr - b);
          const pc = Math.abs(pr - c);
          val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        cur[i] = val;
      }
      for (let x = 0; x < w; x++) {
        rgba[(y * w + x) * 4] = cur[x * bpp];
        rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
        rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
        rgba[(y * w + x) * 4 + 3] = 255;
      }
      prev.set(cur);
    }
    return { w, h, rgba };
  };

  interface V19Case {
    name: string;
    file: string;
    expectInside: boolean;
    cx: number;
    cy: number;
    uxDeg: number;
    vSpanPx: number;
    pinOffsetU: number;
    scalePxPerM: number;
  }

  const cases: V19Case[] = [
    { name: '1_eaf_shadow_fp', file: 'image_eaf48e86.png', expectInside: false, cx: 145, cy: 55, uxDeg: -40, vSpanPx: 45, pinOffsetU: 6.2, scalePxPerM: 9.78 },
    { name: '2_8f0_shadow_fp', file: 'image_8f0bda7a.png', expectInside: false, cx: 560, cy: 346, uxDeg: -71, vSpanPx: 38, pinOffsetU: 6.8, scalePxPerM: 9.78 },
    { name: '3_7dc_ditch_fp', file: 'image_7dc232fb.png', expectInside: false, cx: 382, cy: 345, uxDeg: -34, vSpanPx: 38, pinOffsetU: 5.0, scalePxPerM: 9.78 },
    { name: '4_007_shadow_fp', file: 'image_007690eb.png', expectInside: false, cx: 502, cy: 100, uxDeg: 41, vSpanPx: 38, pinOffsetU: -5.0, scalePxPerM: 9.78 },
    { name: '5_17b_sunlit_fn', file: 'image_17b5dede.png', expectInside: true, cx: 110, cy: 252, uxDeg: 72, vSpanPx: 45, pinOffsetU: 0.0, scalePxPerM: 9.78 },
    { name: '6_e5e_lane_fn', file: 'image_e5e531c5.png', expectInside: true, cx: 480, cy: 295, uxDeg: 122, vSpanPx: 45, pinOffsetU: 1.8, scalePxPerM: 9.78 },
    { name: '7_faf_bridge_fn', file: 'image_faf08058.png', expectInside: true, cx: 208, cy: 360, uxDeg: 178, vSpanPx: 32, pinOffsetU: -1.8, scalePxPerM: 9.78 },
    { name: '8_8f7_top_fn', file: 'image_8f70bccf.png', expectInside: true, cx: 192, cy: 55, uxDeg: -32, vSpanPx: 25, pinOffsetU: 1.4, scalePxPerM: 9.33 },
    { name: '8_8f7_bot_fn', file: 'image_8f70bccf.png', expectInside: true, cx: 372, cy: 325, uxDeg: -32, vSpanPx: 25, pinOffsetU: 1.6, scalePxPerM: 9.33 },
  ];

  const lat = -16.2;
  const lon = -73.1;
  const sc = mpp(lat, ZMAX_SAT);
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const [crx, cry] = proj(lat, lon, ZMAX_SAT);

  for (let ci = 0; ci < cases.length; ci++) {
    const c = cases[ci];
    const png = readPngRgba(c.file);
    const th = (c.uxDeg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    const pinLat = lat - (c.pinOffsetU * uy) / mPerDegLat;
    const pinLon = lon + (c.pinOffsetU * ux) / mPerDegLon;

    for (const useOsm of [false, true]) {
      clearSatelliteCache();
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
              const uPx = uM * c.scalePxPerM;
              const S = c.vSpanPx;
              const per = 4 * S;
              let m = (((vM * c.scalePxPerM + S) % per) + per) % per;
              if (m > 2 * S) m = per - m;
              const vPx = m - S;
              const sx = Math.max(0, Math.min(png.w - 1, Math.round(c.cx + ux * uPx + vx * vPx)));
              const sy = Math.max(0, Math.min(png.h - 1, Math.round(c.cy + uy * uPx + vy * vPx)));
              const si = (sy * png.w + sx) * 4;
              const di = (py * 256 + px) * 4;
              tile[di] = png.rgba[si];
              tile[di + 1] = png.rgba[si + 1];
              tile[di + 2] = png.rgba[si + 2];
              tile[di + 3] = 255;
            }
          }
          registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
        }
      }

      const pt = makePoint(
        29000 + ci * 10 + (useOsm ? 1 : 0),
        pinLat,
        pinLon,
        `1S-V19-${c.name}-${useOsm ? 'OSM' : 'VIS'}`
      );
      const way = makeStraightWay(
        29500 + ci,
        lat - (-40 * vy) / mPerDegLat,
        lon + (-40 * vx) / mPerDegLon,
        lat - (40 * vy) / mPerDegLat,
        lon + (40 * vx) / mPerDegLon,
        { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', half: '5.2' }
      );
      const ways = useOsm ? [way] : [];
      if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, useOsm, ways, ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(pt.satInside, c.expectInside, `Expected satInside=${c.expectInside} for ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      assert.equal(pt.inside, c.expectInside, `Expected inside=${c.expectInside} for ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      if (c.expectInside) {
        assert.ok(
          pt.satRadar?.pattern === '3_lines' || pt.satRadar?.pattern === 'dashed_center',
          `Expected valid road marking pattern for ${c.name} (${useOsm ? 'OSM' : 'VIS'}), got ${pt.satRadar?.pattern}`
        );
        assert.ok((pt.satRadar?.centerlinePts.length ?? 0) >= 12, `Expected >=12 dots for ${c.name}`);
      } else {
        let paintedOut = 0;
        for (const [key, tile] of Object.entries(satTileData)) {
          if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
          for (let i = 0; i < tile.bits.length; i++) {
            if (tile.bits[i] !== 0) paintedOut++;
          }
        }
        assert.equal(paintedOut, 0, `Rejected off-road pin must paint 0 green mask for ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      }
    }
  }
});

test('Regression v1.10 1S Panamericana Sur & Puente Ocona (5 screenshots): calibrated luminance, shadow/water rejection & warm bridge 3_lines', () => {
  const readPngRgba = (fileName: string): { w: number; h: number; rgba: Uint8ClampedArray } => {
    const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', fileName);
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
      } else if (type === 'IDAT') {
        idat.push(data);
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
    const stride = w * bpp;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    let p = 0;
    for (let y = 0; y < h; y++) {
      const filter = raw[p++];
      for (let i = 0; i < stride; i++) {
        const x = raw[p++];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 255;
        else if (filter === 2) val = (x + b) & 255;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pr = a + b - c;
          const pa = Math.abs(pr - a);
          const pb = Math.abs(pr - b);
          const pc = Math.abs(pr - c);
          val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        cur[i] = val;
      }
      for (let x = 0; x < w; x++) {
        rgba[(y * w + x) * 4] = cur[x * bpp];
        rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
        rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
        rgba[(y * w + x) * 4 + 3] = 255;
      }
      prev.set(cur);
    }
    return { w, h, rgba };
  };

  interface V110Case {
    name: string;
    file: string;
    expectInside: boolean;
    cx: number;
    cy: number;
    uxDeg: number;
    vSpanPx: number;
    pinOffsetU: number;
    scalePxPerM: number;
  }

  const cases: V110Case[] = [
    { name: '2d6_road_-2', file: 'image_2d6ba093.png', expectInside: true, cx: 155, cy: 145, uxDeg: -51, vSpanPx: 14, pinOffsetU: -2.0, scalePxPerM: 9.7 },
    { name: '2d6_road_0', file: 'image_2d6ba093.png', expectInside: true, cx: 155, cy: 145, uxDeg: -51, vSpanPx: 14, pinOffsetU: 0.0, scalePxPerM: 9.7 },
    { name: '2d6_road_+2.5', file: 'image_2d6ba093.png', expectInside: true, cx: 155, cy: 145, uxDeg: -51, vSpanPx: 14, pinOffsetU: 2.5, scalePxPerM: 9.7 },
    { name: '2d6_sh_+4.7', file: 'image_2d6ba093.png', expectInside: false, cx: 155, cy: 145, uxDeg: -51, vSpanPx: 14, pinOffsetU: 4.7, scalePxPerM: 9.7 },
    { name: '2d6_sh_+5.5', file: 'image_2d6ba093.png', expectInside: false, cx: 155, cy: 145, uxDeg: -51, vSpanPx: 14, pinOffsetU: 5.5, scalePxPerM: 9.7 },
    { name: 'fdb435_road_0', file: 'image_fdb761e6.png', expectInside: true, cx: 435, cy: 300, uxDeg: -58, vSpanPx: 12, pinOffsetU: 0.0, scalePxPerM: 9.7 },
    { name: 'fdb435_sh_+6.2', file: 'image_fdb761e6.png', expectInside: false, cx: 435, cy: 300, uxDeg: -58, vSpanPx: 12, pinOffsetU: 6.2, scalePxPerM: 9.7 },
    { name: 'fdb465_road_0', file: 'image_fdb761e6.png', expectInside: true, cx: 465, cy: 320, uxDeg: -61, vSpanPx: 10, pinOffsetU: 0.0, scalePxPerM: 9.7 },
    { name: 'fdb465_sh_+6.2', file: 'image_fdb761e6.png', expectInside: false, cx: 465, cy: 320, uxDeg: -61, vSpanPx: 10, pinOffsetU: 6.2, scalePxPerM: 9.7 },
    { name: 'fdb465_sh_+6.8', file: 'image_fdb761e6.png', expectInside: false, cx: 465, cy: 320, uxDeg: -61, vSpanPx: 10, pinOffsetU: 6.8, scalePxPerM: 9.7 },
    { name: 'd21_road_-1.5', file: 'image_d2186b8e.png', expectInside: true, cx: 450, cy: 185, uxDeg: 51, vSpanPx: 25, pinOffsetU: -1.5, scalePxPerM: 10.5 },
    { name: 'd21_road_0', file: 'image_d2186b8e.png', expectInside: true, cx: 450, cy: 185, uxDeg: 51, vSpanPx: 25, pinOffsetU: 0.0, scalePxPerM: 10.5 },
    { name: 'd21_slope_-5.8', file: 'image_d2186b8e.png', expectInside: false, cx: 450, cy: 185, uxDeg: 51, vSpanPx: 25, pinOffsetU: -5.8, scalePxPerM: 10.5 },
    { name: '126_top_0', file: 'image_12684bfa.png', expectInside: true, cx: 280, cy: 157, uxDeg: 106, vSpanPx: 25, pinOffsetU: 0.0, scalePxPerM: 9.33 },
    { name: '126_top_+1.2', file: 'image_12684bfa.png', expectInside: true, cx: 280, cy: 157, uxDeg: 106, vSpanPx: 25, pinOffsetU: 1.2, scalePxPerM: 9.33 },
    { name: '126_x74_0', file: 'image_12684bfa.png', expectInside: true, cx: 74, cy: 215, uxDeg: 72, vSpanPx: 22, pinOffsetU: 0.0, scalePxPerM: 9.33 },
    { name: '126_x74_sh_-5.8', file: 'image_12684bfa.png', expectInside: false, cx: 74, cy: 215, uxDeg: 72, vSpanPx: 22, pinOffsetU: -5.8, scalePxPerM: 9.33 },
    { name: '1a0_left_0', file: 'image_1a063a1e.png', expectInside: true, cx: 388, cy: 74, uxDeg: 27, vSpanPx: 8, pinOffsetU: 0.0, scalePxPerM: 9.8 },
    { name: '1a0_right_+1.5', file: 'image_1a063a1e.png', expectInside: true, cx: 388, cy: 74, uxDeg: 27, vSpanPx: 8, pinOffsetU: 1.5, scalePxPerM: 9.8 },
    { name: '1a0_right_+2.5', file: 'image_1a063a1e.png', expectInside: true, cx: 388, cy: 74, uxDeg: 27, vSpanPx: 8, pinOffsetU: 2.5, scalePxPerM: 9.8 },
    { name: '1a0_water_-6.5', file: 'image_1a063a1e.png', expectInside: false, cx: 388, cy: 74, uxDeg: 27, vSpanPx: 8, pinOffsetU: -6.5, scalePxPerM: 9.8 },
    { name: '1a0_water_+6.8', file: 'image_1a063a1e.png', expectInside: false, cx: 388, cy: 74, uxDeg: 27, vSpanPx: 8, pinOffsetU: 6.8, scalePxPerM: 9.8 },
  ];

  const lat = -16.6;
  const lon = -73.1;
  const sc = mpp(lat, ZMAX_SAT);
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const [crx, cry] = proj(lat, lon, ZMAX_SAT);

  for (let ci = 0; ci < cases.length; ci++) {
    const c = cases[ci];
    const png = readPngRgba(c.file);
    const th = (c.uxDeg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    const pinLat = lat - (c.pinOffsetU * uy) / mPerDegLat;
    const pinLon = lon + (c.pinOffsetU * ux) / mPerDegLon;

    for (const useOsm of [false, true]) {
      clearSatelliteCache();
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
              const uPx = uM * c.scalePxPerM;
              const S = c.vSpanPx;
              const per = 4 * S;
              let m = (((vM * c.scalePxPerM + S) % per) + per) % per;
              if (m > 2 * S) m = per - m;
              const vPx = m - S;
              const sx = Math.max(0, Math.min(png.w - 1, Math.round(c.cx + ux * uPx + vx * vPx)));
              const sy = Math.max(0, Math.min(png.h - 1, Math.round(c.cy + uy * uPx + vy * vPx)));
              const si = (sy * png.w + sx) * 4;
              const di = (py * 256 + px) * 4;
              tile[di] = png.rgba[si];
              tile[di + 1] = png.rgba[si + 1];
              tile[di + 2] = png.rgba[si + 2];
              tile[di + 3] = 255;
            }
          }
          registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
        }
      }

      const pt = makePoint(
        30000 + ci * 10 + (useOsm ? 1 : 0),
        pinLat,
        pinLon,
        `1S-V110-${c.name}-${useOsm ? 'OSM' : 'VIS'}`
      );
      const way = makeStraightWay(
        30500 + ci,
        lat - (-40 * vy) / mPerDegLat,
        lon + (-40 * vx) / mPerDegLon,
        lat - (40 * vy) / mPerDegLat,
        lon + (40 * vx) / mPerDegLon,
        { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', half: '5.2' }
      );
      const ways = useOsm ? [way] : [];
      if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, useOsm, ways, ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(pt.satInside, c.expectInside, `Expected satInside=${c.expectInside} for ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      assert.equal(pt.inside, c.expectInside, `Expected inside=${c.expectInside} for ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      if (c.expectInside) {
        assert.equal(
          pt.satRadar?.pattern,
          '3_lines',
          `Expected 3_lines pattern for ${c.name} (${useOsm ? 'OSM' : 'VIS'}), got ${pt.satRadar?.pattern}`
        );
        assert.ok((pt.satRadar?.centerlinePts.length ?? 0) >= 12, `Expected >=12 dots for ${c.name}`);
      } else {
        let paintedOut = 0;
        for (const [key, tile] of Object.entries(satTileData)) {
          if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
          for (let i = 0; i < tile.bits.length; i++) {
            if (tile.bits[i] !== 0) paintedOut++;
          }
        }
        assert.equal(paintedOut, 0, `Rejected off-road pin must paint 0 green mask for ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      }
    }
  }
});

test('Parse Formato 1 & Formato 2 dispatch Excel and fill CLIENTE & OPERADOR by plate match', () => {
  assert.deepEqual(extractPlateKeys('B7F-988'), ['B7F988']);
  assert.deepEqual(extractPlateKeys('b7f 988'), ['B7F988']);
  assert.deepEqual(extractPlateKeys('T4L-847 / F5G-912'), ['T4L847', 'F5G912']);
  assert.deepEqual(extractPlateKeys('44556677'), []);

  // Formato 1 mirroring image_b84a6843.png: 5 summary tables with "CLIENTE" above PROGRAMACIÓN + CONDUCTOR ASIGNADO
  const f1Rows: (string | number)[][] = [
    ['REPORTE DIARIO FORMATO 1'],
    ['Fecha:', '7/12/2026 09:59'],
    ['', '', 'LUNES', 'MARTES', 'MIERCOLES'],
    ['SEMANA', 'CLIENTE', '7/12/2026', '8/12/2026', '9/12/2026'],
    ['', 'ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL', 0, 0, 0],
    ['', 'TRANSPORTES AUSTRAL GROUP SA', 0, 0, 0],
    ['', 'CLIENTE', '7/12/2026', '8/12/2026', '9/12/2026'],
    ['PROGRAMA', 'ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL', 0, 0, 0],
    ['', 'CLIENTE', 'EN SERVICIO', 'EVENTO EN RUTA', 'STAND BY'],
    ['ESTATUS UNIDADES', 'TRANSPORTES AUSTRAL GROUP SA', 9, 1, 0],
    ['', 'CLIENTE', 'EN SERVICIO', 'BAJADA', 'VACACIONES'],
    ['ESTATUS CONDUCTORES', 'TRANSPORTES AUSTRAL GROUP SA', 8, 3, 1],
    ['', 'CLIENTE', 'EN SERVICIO', 'BAJADA', 'VACACIONES'],
    ['ESTATUS SUP. ESCOLTA', 'TRANSPORTES AUSTRAL GROUP SA', 0, 0, 0],
    ['PROGRAMACIÓN', '', '', '', '', 'CONDUCTOR ASIGNADO', 'ROSTER', 'ESTADO'],
    ['ITEM', 'FECHA CARGA', 'CLIENTE', 'TRACTO', 'CISTERNA', '', 'D/N', ''],
    [1, '07/12/2026', 'TRANSPORTES AUSTRAL GROUP SA', 'B7F-988', 'F5G-912', 'JUAN PEREZ QUISPE', 'DIA', 'CARGADA'],
    [2, '07/12/2026', '', 'C3X-987', 'A1B-999', 'CARLOS MAMANI LOPEZ', 'DIA', 'VACIA'],
    [3, '08/12/2026', 'INVERSIONES Y ASOCIADOS RHL S.R.L.', 'B7F-988', 'F5G-912', 'PEDRO RAMOS VARGAS', 'DIA', ''],
    [4, '07/12/2026', 'ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL', 'S1J-101', 'C1J-102', 'HUGO QUISPE HUAMAN', 'DIA', 'VACÍA'],
    [5, '07/12/2026', 'SOLGAS S.A.', 'S2G-201', 'C2G-202', 'RAUL CONDORI CRUZ', 'DIA', 'CARGADA'],
  ];
  const ws1 = XLSX.utils.aoa_to_sheet(f1Rows);
  ws1['!merges'] = [
    { s: { r: 14, c: 0 }, e: { r: 14, c: 4 } },
    { s: { r: 14, c: 5 }, e: { r: 15, c: 5 } },
    { s: { r: 14, c: 7 }, e: { r: 15, c: 7 } },
    { s: { r: 16, c: 2 }, e: { r: 17, c: 2 } },
  ];
  const wb1 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb1, ws1, 'Reporte');
  const buf1 = XLSX.write(wb1, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const parsedF1 = parsePlateAssignmentsWorkbook(new Uint8Array(buf1), 'formato1.xlsx');
  assert.equal(parsedF1.formatLabel, 'Formato 1');
  assert.equal(parsedF1.hasEstadoCol, true);
  assert.equal(parsedF1.entries.length, 5);
  assert.equal(parsedF1.entries[1].cliente, 'TRANSPORTES AUSTRAL GROUP SA');
  assert.equal(parsedF1.entries[1].conductor, 'CARLOS MAMANI LOPEZ');
  assert.equal(parsedF1.entries[0].estado, 'CARGADA');
  assert.equal(parsedF1.entries[1].estado, 'VACIO');
  assert.equal(parsedF1.entries[2].estado, 'VACIO');

  const gpsRows: (string | number)[][] = [
    ['Fecha y Hora', 'Matrícula', 'Velocidad', 'Latitud', 'Longitud'],
    ['07/12/2026 10:15:00', 'b7f988', '95 km/h', -16.12, -73.45],
    ['08/12/2026 11:20:00', 'B7F 988', '98 km/h', -16.13, -73.46],
    ['07/12/2026 14:00:00', 'A1B999', '92 km/h', -16.14, -73.47],
    ['07/12/2026 15:00:00', 'ZZZ-000', '88 km/h', -16.15, -73.48],
    ['07/12/2026 16:00:00', 'S1J-101', '90 km/h', -16.16, -73.49],
    ['07/12/2026 17:00:00', 'S2G201', '91 km/h', -16.17, -73.50],
  ];
  const gpsWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(gpsWb, XLSX.utils.aoa_to_sheet(gpsRows), 'Exceso');
  const gpsState = parseWorkbook(
    new Uint8Array(XLSX.write(gpsWb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'exceso.xlsx',
    0
  );
  const cols = resolveReportColumns(gpsState);

  const summary1 = summarizeAssignmentMatches(gpsState, parsedF1);
  assert.equal(summary1.matchedRows, 5);
  assert.equal(summary1.totalValidRows, 6);

  const r0 = buildReportRow(gpsState, cols, gpsState.rows[0], parsedF1);
  assert.equal(r0[2], 'Austral');
  assert.equal(r0[3], 'Cargas Diversas');
  assert.equal(r0[6], 'JUAN PEREZ QUISPE');
  assert.equal(r0[7], 'CARGADA');

  const r1 = buildReportRow(gpsState, cols, gpsState.rows[1], parsedF1);
  assert.equal(r1[2], 'INVERSIONES Y ASOCIADOS RHL S.R.L.');
  assert.equal(r1[6], 'PEDRO RAMOS VARGAS');
  assert.equal(r1[7], 'VACIO');

  const r2 = buildReportRow(gpsState, cols, gpsState.rows[2], parsedF1);
  assert.equal(r2[2], 'Austral');
  assert.equal(r2[3], 'Cargas Diversas');
  assert.equal(r2[6], 'CARLOS MAMANI LOPEZ');
  assert.equal(r2[7], 'VACIO');

  const r3 = buildReportRow(gpsState, cols, gpsState.rows[3], parsedF1);
  assert.equal(r3[2], '');
  assert.equal(r3[6], '');
  assert.equal(r3[7], 'VACIO');

  // Formato 1: ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL -> San Jose / Industria
  const r4 = buildReportRow(gpsState, cols, gpsState.rows[4], parsedF1);
  assert.equal(r4[2], 'San Jose');
  assert.equal(r4[3], 'Industria');
  assert.equal(r4[6], 'HUGO QUISPE HUAMAN');
  assert.equal(r4[7], 'VACIO');

  // Formato 1: SOLGAS S.A. -> Solgas / GLP
  const r5 = buildReportRow(gpsState, cols, gpsState.rows[5], parsedF1);
  assert.equal(r5[2], 'Solgas');
  assert.equal(r5[3], 'GLP');
  assert.equal(r5[6], 'RAUL CONDORI CRUZ');
  assert.equal(r5[7], 'CARGADA');

  // Formato 2 mirroring image_bb3f9dae.png / image_6100275c.png: CONDUCTOR ASIGNADO and ESTADO on group header row without vertical merge
  const f2Rows: (string | number)[][] = [
    ['REPORTE DIARIO'],
    ['Fecha:', '10/12/2026 08:14'],
    [],
    ['PROGRAMACIÓN', '', '', '', '', 'CONDUCTOR ASIGNADO', 'ROSTER', 'ESTADO'],
    ['ITEM', 'FECHA CARGA', 'CLIENTE', 'TRACTO', 'CISTERNA', '', '', ''],
    [1, '10/12/2026', 'ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL', 'V9W-981', 'D2K-440', 'LUIS TORRES CONDORI', 'D', ''],
    [2, '10/12/2026', 'CORPORACION PRIMAX S.A.', 'T4L-847', 'C8Z-120', 'MARCO APAZA TICONA', 'D', 'CARGADA'],
    [3, '10/12/2026', 'CORPORACIÓN PRIMAX S.A', 'M1P-222', 'K9R-333', 'JORGE FLORES MAMANI', 'D', 'VACIA'],
    [4, '10/12/2026', 'SOLGAS S.A.', 'G4S-555', 'C4S-666', 'MIGUEL VILCA FLORES', 'D', 'CARGADA'],
  ];
  const ws2 = XLSX.utils.aoa_to_sheet(f2Rows);
  ws2['!merges'] = [{ s: { r: 3, c: 0 }, e: { r: 3, c: 4 } }];
  const wb2 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb2, ws2, 'Programacion');

  const parsedF2 = parsePlateAssignmentsWorkbook(
    new Uint8Array(XLSX.write(wb2, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'programacion_diaria.xlsx'
  );
  assert.equal(parsedF2.formatLabel, 'Formato 2');
  assert.equal(parsedF2.hasEstadoCol, true);
  assert.equal(parsedF2.entries.length, 4);
  assert.equal(parsedF2.entries[0].cliente, 'ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL');
  assert.equal(parsedF2.entries[0].conductor, 'LUIS TORRES CONDORI');
  assert.equal(parsedF2.entries[0].estado, 'VACIO');
  assert.equal(parsedF2.entries[1].estado, 'CARGADA');
  assert.equal(parsedF2.entries[2].estado, 'VACIO');

  const gpsF2Rows: (string | number)[][] = [
    ['Fecha y Hora', 'Cliente', 'Operacion', 'Placa', 'Velocidad', 'Latitud', 'Longitud'],
    ['10/12/2026 09:30:00', '', 'OTRO', 'V9W981', '90 km/h', -15.68, -74.45],
    ['10/12/2026 09:45:00', '', 'COMBUSTIBLE', 'T4L-847', '92 km/h', -15.69, -74.46],
    ['10/12/2026 10:00:00', '', '', 'M1P222', '91 km/h', -15.70, -74.47],
    ['10/12/2026 10:15:00', 'CORPORACION PRIMAX S.A.', 'OTRO', 'X9X-999', '93 km/h', -15.71, -74.48],
    ['10/12/2026 10:30:00', '', 'COMBUSTIBLE', 'G4S-555', '94 km/h', -15.72, -74.49],
    ['10/12/2026 10:45:00', 'SOLGAS S.A.', 'OTRO', 'Y1Y-111', '95 km/h', -15.73, -74.50],
  ];
  const gpsF2Wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(gpsF2Wb, XLSX.utils.aoa_to_sheet(gpsF2Rows), 'GPS');
  const gpsF2State = parseWorkbook(
    new Uint8Array(XLSX.write(gpsF2Wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    'gps_f2.xlsx',
    0
  );
  const f2Cols = resolveReportColumns(gpsF2State);

  // Formato 2: ESTACION DE SERVICIOS SAN JOSE ESPINAR-CUSCO SRL -> San Jose / GLP & blank ESTADO -> VACIO
  const f2Out0 = buildReportRow(gpsF2State, f2Cols, gpsF2State.rows[0], parsedF2);
  assert.equal(f2Out0[2], 'San Jose');
  assert.equal(f2Out0[3], 'GLP');
  assert.equal(f2Out0[6], 'LUIS TORRES CONDORI');
  assert.equal(f2Out0[7], 'VACIO');

  // CORPORACION PRIMAX S.A. -> CLIENTE = 'Primax' and OPERACIÓN = 'GLP' & ESTADO = 'CARGADA'
  const f2Out1 = buildReportRow(gpsF2State, f2Cols, gpsF2State.rows[1], parsedF2);
  assert.equal(f2Out1[2], 'Primax');
  assert.equal(f2Out1[3], 'GLP');
  assert.equal(f2Out1[6], 'MARCO APAZA TICONA');
  assert.equal(f2Out1[7], 'CARGADA');

  // VACIA -> VACIO
  const f2Out2 = buildReportRow(gpsF2State, f2Cols, gpsF2State.rows[2], parsedF2);
  assert.equal(f2Out2[2], 'Primax');
  assert.equal(f2Out2[3], 'GLP');
  assert.equal(f2Out2[6], 'JORGE FLORES MAMANI');
  assert.equal(f2Out2[7], 'VACIO');

  // Also works when CORPORACION PRIMAX S.A. is already in the GPS source CLIENTE column
  const f2Out3 = buildReportRow(gpsF2State, f2Cols, gpsF2State.rows[3], parsedF2);
  assert.equal(f2Out3[2], 'Primax');
  assert.equal(f2Out3[3], 'GLP');
  assert.equal(f2Out3[7], 'VACIO');

  // SOLGAS S.A. -> CLIENTE = 'Solgas' and OPERACIÓN = 'GLP' (from uploaded Excel and source column)
  const f2Out4 = buildReportRow(gpsF2State, f2Cols, gpsF2State.rows[4], parsedF2);
  assert.equal(f2Out4[2], 'Solgas');
  assert.equal(f2Out4[3], 'GLP');
  assert.equal(f2Out4[6], 'MIGUEL VILCA FLORES');
  assert.equal(f2Out4[7], 'CARGADA');

  const f2Out5 = buildReportRow(gpsF2State, f2Cols, gpsF2State.rows[5], parsedF2);
  assert.equal(f2Out5[2], 'Solgas');
  assert.equal(f2Out5[3], 'GLP');
  assert.equal(f2Out5[7], 'VACIO');

  // Exported downloadable Excel populates ESTADO column H with VACIO/CARGADA
  gpsF2State.rows.forEach((r) => {
    r.inside = true;
  });
  const exportedF2 = buildReportWorkbookBytes(gpsF2State, false, parsedF2);
  assert.ok(exportedF2);
  const outF2Wb = XLSX.read(exportedF2.bytes, { type: 'array' });
  const outF2Ws = outF2Wb.Sheets[outF2Wb.SheetNames[0]];
  assert.equal(outF2Ws['H1']?.v, 'ESTADO');
  assert.equal(outF2Ws['H2']?.v, 'VACIO');
  assert.equal(outF2Ws['H3']?.v, 'CARGADA');
  assert.equal(outF2Ws['H4']?.v, 'VACIO');
  assert.equal(outF2Ws['H6']?.v, 'CARGADA');
});

test('Regression v1.11 Caso 1 (image_dafba969 curved 1S) & Caso 2 (cisterna/semi-truck 6m-16m + black shadow on dark 1S)', () => {
  const readPngRgba = (fileName: string): { w: number; h: number; rgba: Uint8ClampedArray } => {
    const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', fileName);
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
      } else if (type === 'IDAT') {
        idat.push(data);
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
    const stride = w * bpp;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    let p = 0;
    for (let y = 0; y < h; y++) {
      const filter = raw[p++];
      for (let i = 0; i < stride; i++) {
        const x = raw[p++];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 255;
        else if (filter === 2) val = (x + b) & 255;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pr = a + b - c;
          const pa = Math.abs(pr - a);
          const pb = Math.abs(pr - b);
          const pc = Math.abs(pr - c);
          val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        cur[i] = val;
      }
      for (let x = 0; x < w; x++) {
        rgba[(y * w + x) * 4] = cur[x * bpp];
        rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
        rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
        rgba[(y * w + x) * 4 + 3] = 255;
      }
      prev.set(cur);
    }
    return { w, h, rgba };
  };

  // Part A: Caso 1 — curved Panamericana Sur (image_dafba969.png at tip (241, 131)) with & without upper-lane truck
  {
    const png = readPngRgba('image_dafba969.png');
    const lat = -16.25;
    const lon = -73.25;
    const sc = mpp(lat, ZMAX_SAT);
    const [crx, cry] = proj(lat, lon, ZMAX_SAT);
    const th = (64 * Math.PI) / 180; // perpendicular to -26 deg road tangent
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    const mPerDegLat = 110574;
    const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

    for (const truckLen of [0, 11, 13.6]) {
      for (const useOsm of [false, true]) {
        clearSatelliteCache();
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
                const sx = Math.max(0, Math.min(png.w - 1, Math.round(241 + (wx - crx) * sc * 8.2)));
                const sy = Math.max(0, Math.min(png.h - 1, Math.round(131 + (wy - cry) * sc * 8.2)));
                const si = (sy * png.w + sx) * 4;
                let r = png.rgba[si];
                let g = png.rgba[si + 1];
                let b = png.rgba[si + 2];
                if (r > g + 30 && r > b + 30) {
                  r = 42;
                  g = 42;
                  b = 45;
                }
                if (truckLen > 0 && uM >= -1.4 && uM <= 0.7 && Math.abs(vM) <= truckLen * 0.5) {
                  if (uM <= -0.8) {
                    r = 10;
                    g = 10;
                    b = 12;
                  } else {
                    r = 228;
                    g = 226;
                    b = 224;
                  }
                }
                const di = (py * 256 + px) * 4;
                tile[di] = r;
                tile[di + 1] = g;
                tile[di + 2] = b;
                tile[di + 3] = 255;
              }
            }
            registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
          }
        }
        const pt = makePoint(31001, lat, lon, `CASO1-tl${truckLen}-${useOsm ? 'OSM' : 'VIS'}`);
        const way = makeStraightWay(
          31050,
          lat - (-40 * vy) / mPerDegLat,
          lon + (-40 * vx) / mPerDegLon,
          lat - (40 * vy) / mPerDegLat,
          lon + (40 * vx) / mPerDegLon,
          { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
        );
        const ways = useOsm ? [way] : [];
        if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
        computeSatDistances([pt], ZMAX_SAT, true, ways, ALL_GROUPS, ALL_COLORS);
        classifyPoints([pt], 0, 'sat', false);
        assert.equal(pt.satInside, true, `Caso 1 must validate inside road (tl=${truckLen}, osm=${useOsm})`);
        assert.equal(pt.inside, true);
        assert.equal(pt.satRadar?.pattern, '3_lines');
        assert.ok((pt.satRadar?.centerlinePts.length ?? 0) >= 12);
      }
    }
  }

  // Part B: Caso 2 — White cisterna/semi-truck (6m..16m) + black shadow on dark 1S across lane, centerline, opposite lane & off-road berm
  {
    const lat = -16.45;
    const lon = -73.15;
    const mPerDegLat = 110574;
    const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
    const th = (-28 * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    const sc = mpp(lat, ZMAX_SAT);
    const [crx, cry] = proj(lat, lon, ZMAX_SAT);

    for (const tl of [6, 9, 13.6, 16]) {
      for (const tipU of [-4.8, -1.8, -1.5, 0, 1.5, 4.8]) {
        for (const useOsm of [false, true]) {
          clearSatelliteCache();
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
                  let col: [number, number, number] = [148, 134, 114];
                  if (Math.abs(uM + 3.45) <= 0.22 || Math.abs(uM - 3.45) <= 0.22) col = [212, 212, 214];
                  else if (Math.abs(uM) <= 0.20 && (((vM % 9) + 9) % 9) <= 3.5) col = [222, 222, 224];
                  else if (Math.abs(uM) < 3.45) col = [26, 27, 30];
                  if (uM >= -2.9 && uM <= -0.5 && Math.abs(vM) <= tl * 0.5) {
                    col = uM <= -2.1 ? [8, 8, 9] : [228, 228, 230];
                  }
                  const di = (py * 256 + px) * 4;
                  tile[di] = col[0];
                  tile[di + 1] = col[1];
                  tile[di + 2] = col[2];
                  tile[di + 3] = 255;
                }
              }
              registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
            }
          }
          const pinLat = lat - (tipU * uy) / mPerDegLat;
          const pinLon = lon + (tipU * ux) / mPerDegLon;
          const pt = makePoint(31200, pinLat, pinLon, `CASO2-tl${tl}-u${tipU}-${useOsm ? 'OSM' : 'VIS'}`);
          const way = makeStraightWay(
            31250,
            lat - (-40 * vy) / mPerDegLat,
            lon + (-40 * vx) / mPerDegLon,
            lat - (40 * vy) / mPerDegLat,
            lon + (40 * vx) / mPerDegLon,
            { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
          );
          const ways = useOsm ? [way] : [];
          if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
          computeSatDistances([pt], ZMAX_SAT, true, ways, ALL_GROUPS, ALL_COLORS);
          classifyPoints([pt], 0, 'sat', false);
          const expectInside = Math.abs(tipU) <= 3.45;
          assert.equal(
            pt.satInside,
            expectInside,
            `Caso 2 expected satInside=${expectInside} for tl=${tl}, tipU=${tipU}, osm=${useOsm} (got pat=${pt.satRadar?.pattern})`
          );
          assert.equal(pt.inside, expectInside);
          if (!expectInside) {
            let paintedOut = 0;
            for (const [key, tile] of Object.entries(satTileData)) {
              if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
              for (let i = 0; i < tile.bits.length; i++) {
                if (tile.bits[i] !== 0) paintedOut++;
              }
            }
            assert.equal(paintedOut, 0, `Off-road berm pin must paint 0 mask (tl=${tl}, u=${tipU})`);
          }
        }
      }
    }
  }
});

test('Regression v1.12 Paso 2 (vía asfaltada prioritaria sobre OSM y tolerancia) + 8 eventos de captura', () => {
  const lat = -16.5;
  const lon = -73.0;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const sc = mpp(lat, ZMAX_SAT);
  const [crx, cry] = proj(lat, lon, ZMAX_SAT);

  const countPaintedBits = (): number => {
    let total = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < tile.bits.length; i++) {
        if (tile.bits[i] !== 0) total++;
      }
    }
    return total;
  };

  const evalSynthetic = (
    name: string,
    deg: number,
    tipU: number,
    useOsm: boolean,
    tolM: number,
    pixelFn: (uM: number, vM: number) => [number, number, number]
  ) => {
    clearSatelliteCache();
    const th = (deg * Math.PI) / 180;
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
            const [r, g, b] = pixelFn(uM, vM);
            const i = (py * 256 + px) * 4;
            tile[i] = r;
            tile[i + 1] = g;
            tile[i + 2] = b;
            tile[i + 3] = 255;
          }
        }
        registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
      }
    }

    const pt = makePoint(
      32000,
      lat - (tipU * uy) / mPerDegLat,
      lon + (tipU * ux) / mPerDegLon,
      name
    );
    const way = makeStraightWay(
      32500,
      lat - (-40 * vy) / mPerDegLat,
      lon + (-40 * vx) / mPerDegLon,
      lat - (40 * vy) / mPerDegLat,
      lon + (40 * vx) / mPerDegLon,
      { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' }
    );
    const ways = useOsm ? [way] : [];
    if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
    computeSatDistances([pt], ZMAX_SAT, true, ways, ALL_GROUPS, ALL_COLORS);
    classifyPoints([pt], tolM, 'sat', tolM > 0);
    return { pt, ux, uy };
  };

  // 1) image_f021b890: truck on narrow dark 1S + desert flanks
  const fn1 = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u) <= 0.2 && (((v + 50) % 7.5) < 2.8)) return [205, 204, 200];
    if (Math.abs(u + 3.0) <= 0.22 || Math.abs(u - 3.0) <= 0.22) return [192, 188, 180];
    if (Math.abs(u) <= 0.9 && Math.abs(v) <= 2.4) return [135, 92, 82]; // dark red cab/car
    if (Math.abs(u) <= 3.1) return [24, 24, 26];
    const g = Math.round(Math.sin(u * 2.9 + v * 2.1) * 14);
    return [148 + g, 136 + g, 114 + g];
  };
  for (const useOsm of [false, true]) {
    const { pt } = evalSynthetic(`F021-IN-${useOsm}`, 124, 0, useOsm, 0, fn1);
    assert.equal(pt.satInside, true, `Case 1 f021b890 must validate on truck (osm=${useOsm})`);
    const { pt: ptOut } = evalSynthetic(`F021-OUT-${useOsm}`, 124, 5.0, useOsm, 0, fn1);
    assert.equal(ptOut.satInside, false);
    assert.equal(countPaintedBits(), 0);
  }

  // 2) image_53695b16: narrow SW-NE 1S with pinkish/white vehicles & warm sunlit desert
  const fn2 = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u) <= 0.2 && (((v + 50) % 7.5) < 2.4)) return [196, 194, 188];
    if (Math.abs(u + 2.9) <= 0.2 || Math.abs(u - 2.9) <= 0.2) return [202, 198, 190];
    if (u >= 0.4 && u <= 2.0 && Math.abs(v + 1.8) <= 2.2) return [188, 148, 146]; // pinkish car
    if (u >= -2.0 && u <= -0.4 && Math.abs(v - 3.6) <= 2.2) return [218, 218, 220]; // white car
    if (Math.abs(u) <= 3.0) return [32, 32, 36];
    const g = Math.round(Math.sin(u * 3.1 + v * 2.5) * 16);
    return [154 + g, 138 + g, 116 + g];
  };
  for (const useOsm of [false, true]) {
    const { pt } = evalSynthetic(`5369-IN-${useOsm}`, 138, 1.1, useOsm, 0, fn2);
    assert.equal(pt.satInside, true, `Case 2 53695b16 must validate inside lane (osm=${useOsm})`);
    const { pt: ptOut } = evalSynthetic(`5369-OUT-${useOsm}`, 138, -5.0, useOsm, 0, fn2);
    assert.equal(ptOut.satInside, false);
  }

  // 3) image_944e2bac & 4) image_dbdfaf8f: curved 1S carriageways where Paso 2 or Paso 1 locks onto curved asphalt
  const fnCurve = (R: number) => (u: number, v: number): [number, number, number] => {
    const uC = u - (v * v) / (2 * R);
    if (Math.abs(uC) <= 0.2 && (((v + 50) % 8) < 2.4)) return [168, 170, 174];
    if (Math.abs(uC + 2.9) <= 0.2 || Math.abs(uC - 2.9) <= 0.2) return [164, 166, 170];
    if (Math.abs(uC) <= 2.9) return [34, 36, 40];
    const g = Math.round(Math.sin(u * 3 + v * 2.2) * 14);
    return [144 + g, 132 + g, 116 + g];
  };
  {
    const { pt: p3 } = evalSynthetic('944E-CURVE', 102, 1.2, true, 0, fnCurve(110));
    assert.equal(p3.satInside, true, 'Case 3 curved 1S (R=110m) outer lane must validate');
    const { pt: p3Out } = evalSynthetic('944E-OUT', 102, 5.2, true, 0, fnCurve(110));
    assert.equal(p3Out.satInside, false, 'Case 3 curved off-road desert must be rejected');
    const { pt: p4 } = evalSynthetic('DBDF-CURVE', 12, 1.1, true, 0, fnCurve(-115));
    assert.equal(p4.satInside, true, 'Case 4 curved E-W 1S lower lane must validate');
  }

  // 5) image_13f5c157 & 6) image_b8d09ed7: 12.4m brown container & red cab + tan semi-trailer on dark 1S
  const fnSemiBrown = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u + 3.1) <= 0.22 || Math.abs(u - 3.1) <= 0.22) return [198, 198, 200];
    if (Math.abs(u) <= 0.22 && (((v + 50) % 7.5) < 2.6)) return [205, 204, 202];
    if (u >= 0.4 && u <= 2.4 && Math.abs(v) <= 6.2) return [124, 92, 68]; // brown 12.4m container
    if (Math.abs(u) <= 3.1) return [24, 25, 28];
    const g = Math.round(Math.sin(u * 3.1 + v * 2.3) * 15);
    return [146 + g, 134 + g, 114 + g];
  };
  const fnSemiTan = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u + 3.0) <= 0.22 || Math.abs(u - 3.0) <= 0.22) return [204, 202, 198];
    if (Math.abs(u) <= 0.22) return [206, 204, 198];
    if (u >= -2.1 && u <= -0.3 && Math.abs(v) <= 6.5) {
      return v < -3.8 ? [156, 76, 68] : [132, 122, 110]; // red cab + tan trailer
    }
    if (Math.abs(u) <= 3.0) return [30, 30, 34];
    const g = Math.round(Math.sin(u * 3.2 + v * 2.4) * 14);
    return [148 + g, 136 + g, 118 + g];
  };
  for (const useOsm of [false, true]) {
    const { pt: p5 } = evalSynthetic(`13F5-IN-${useOsm}`, 24, 1.3, useOsm, 0, fnSemiBrown);
    assert.equal(p5.satInside, true, `Case 5 semi-truck brown container must validate (osm=${useOsm})`);
    const { pt: p6 } = evalSynthetic(`B8D0-IN-${useOsm}`, 74, -1.2, useOsm, 0, fnSemiTan);
    assert.equal(p6.satInside, true, `Case 6 red cab + tan semi-trailer must validate (osm=${useOsm})`);
  }

  // 7) image_558b8d41: ultra-black 1S with faint dash & smooth grey shoulders (in/out/tolerance=2m)
  const fn7 = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u) <= 0.22 && (((v + 50) % 7.5) < 2.2)) return [92, 95, 100];
    if (Math.abs(u) <= 2.9) return [20, 22, 24];
    if (Math.abs(u) <= 5.2) return [92, 93, 95];
    const g = Math.round(Math.sin(u * 3 + v * 2.5) * 14);
    return [142 + g, 128 + g, 112 + g];
  };
  for (const useOsm of [false, true]) {
    const { pt: p7In } = evalSynthetic(`558B-IN-${useOsm}`, 118, 1.2, useOsm, 0, fn7);
    assert.equal(p7In.satInside, true, `Case 7 black road + grey shoulders must validate (osm=${useOsm})`);
    const { pt: p7Sh } = evalSynthetic(`558B-SH-${useOsm}`, 118, 4.5, useOsm, 0, fn7);
    assert.equal(p7Sh.satInside, false, `Case 7 grey shoulder u=4.5m must be rejected (osm=${useOsm})`);
    const { pt: p7Tol } = evalSynthetic(`558B-TOL-${useOsm}`, 118, 4.1, useOsm, 2.0, fn7);
    assert.equal(p7Tol.satInside, false);
    assert.equal(p7Tol.inToleranceOnly, true, `Case 7 shoulder edge u=4.1m within tol=2m must be en tolerancia (osm=${useOsm})`);
    assert.equal(p7Tol.inside, true);
  }

  // 8) image_6b03a20e: unmarked ultra-black 1S flanked by bright light-grey shoulders -> Paso 2 (stepUsed=2) without OSM, with OSM, and with tolerance
  const fn8 = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u) <= 3.1) return [18, 20, 22];
    if (Math.abs(u) <= 6.2) return [146, 141, 132];
    const g = Math.round(Math.sin(u * 3 + v * 2.5) * 14);
    return [135 + g, 124 + g, 112 + g];
  };
  for (const deg of [118, 126, 132]) {
    const { pt: p8Vis, ux, uy } = evalSynthetic(`6B03-VIS-${deg}`, deg, 0, false, 0, fn8);
    assert.equal(p8Vis.satInside, true, `Case 8 unmarked black road must validate without OSM at deg=${deg}`);
    assert.equal(p8Vis.satRadar?.stepUsed, 2, `Case 8 must use Paso 2 (vía asfaltada), got stepUsed=${p8Vis.satRadar?.stepUsed}`);
    assert.ok((p8Vis.satRadar?.centerlinePts.length ?? 0) >= 8, 'Paso 2 must draw border dots');
    assert.ok((p8Vis.satRadar?.crossWidthM ?? 0) <= 6.4, `Paso 2 must stay anchored on black asphalt, got w=${p8Vis.satRadar?.crossWidthM}`);
    for (const dp of p8Vis.satRadar?.centerlinePts ?? []) {
      const dxM = (dp[1] - lon) * mPerDegLon;
      const dyM = -(dp[0] - lat) * mPerDegLat;
      const uDot = dxM * ux + dyM * uy;
      assert.ok(uDot >= -3.6 && uDot <= 3.6, `Paso 2 dot spilled onto light-grey shoulder at u=${uDot.toFixed(2)}m`);
    }
  }
  for (const useOsm of [false, true]) {
    const { pt: p8Sh } = evalSynthetic(`6B03-SH-${useOsm}`, 118, -4.5, useOsm, 0, fn8);
    assert.equal(p8Sh.satInside, false, `Case 8 light-grey shoulder u=-4.5m must be rejected (osm=${useOsm})`);
    assert.equal(countPaintedBits(), 0);
    const { pt: p8Tol } = evalSynthetic(`6B03-TOL-${useOsm}`, 118, 4.1, useOsm, 2.0, fn8);
    assert.equal(p8Tol.satInside, false);
    assert.equal(p8Tol.inToleranceOnly, true, `Case 8 u=4.1m with tol=2m must validate in Paso 2 tolerance (osm=${useOsm})`);
    assert.equal(p8Tol.satRadar?.stepUsed, 2);
    assert.equal(p8Tol.inside, true);
  }

  // 9) Paso 3 (respaldo OSM) ONLY when neither Paso 1 (lines) nor Paso 2 (via asfaltada) sees the road (e.g. uniform deep dark canyon shadow)
  const fnCanyonShadow = (u: number): [number, number, number] => {
    if (u >= 5.0) return [172, 162, 146];
    return [24, 28, 36]; // uniform dark shadow on road AND left cliff
  };
  {
    const { pt: p3Only } = evalSynthetic('PASO3-SHADOW', 0, 1.0, true, 0, fnCanyonShadow);
    assert.equal(p3Only.satInside, true);
    assert.equal(p3Only.satRadar?.stepUsed, 3, 'Deep shadow with zero visual road contrast must fall back to Paso 3 OSM');
    assert.equal(p3Only.satRadar?.centerlinePts.length, 0);
  }
});

test('Regression v1.13 calzada vs plataforma (image_bd253ed5 PE-34), alineación angular 0.5° (image_cd5e6931 PE-1S) y calzada homogénea de 3 carriles', () => {
  const readPngRgba = (fileName: string): { w: number; h: number; rgba: Uint8ClampedArray } => {
    const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', fileName);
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
      } else if (type === 'IDAT') {
        idat.push(data);
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
    const stride = w * bpp;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    let p = 0;
    for (let y = 0; y < h; y++) {
      const filter = raw[p++];
      for (let i = 0; i < stride; i++) {
        const x = raw[p++];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 255;
        else if (filter === 2) val = (x + b) & 255;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pr = a + b - c;
          val = (x + (paPbPc(a, b, c))) & 255;
          function paPbPc(pa0: number, pb0: number, pc0: number): number {
            const pa = Math.abs(pr - pa0);
            const pb = Math.abs(pr - pb0);
            const pc = Math.abs(pr - pc0);
            return pa <= pb && pa <= pc ? pa0 : pb <= pc ? pb0 : pc0;
          }
        }
        cur[i] = val;
      }
      for (let x = 0; x < w; x++) {
        rgba[(y * w + x) * 4] = cur[x * bpp];
        rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
        rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
        rgba[(y * w + x) * 4 + 3] = 255;
      }
      prev.set(cur);
    }
    return { w, h, rgba };
  };

  const countPaintedBits = (): number => {
    let total = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < tile.bits.length; i++) {
        if (tile.bits[i] !== 0) total++;
      }
    }
    return total;
  };

  const lat = -16.6;
  const lon = -73.1;
  const sc = mpp(lat, ZMAX_SAT);
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const [crx, cry] = proj(lat, lon, ZMAX_SAT);

  const runPngCase = (
    file: string,
    cx: number,
    cy: number,
    uxDeg: number,
    vSpanPx: number,
    scalePxPerM: number,
    pinOffsetU: number,
    useOsm: boolean,
    osmTiltDeg: number,
    refTag: string,
    id: number
  ) => {
    const png = readPngRgba(file);
    const th = (uxDeg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    clearSatelliteCache();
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
            const S = vSpanPx;
            const per = 4 * S;
            let m = (((vM * scalePxPerM + S) % per) + per) % per;
            if (m > 2 * S) m = per - m;
            const vPx = m - S;
            const sx = Math.max(0, Math.min(png.w - 1, Math.round(cx + ux * uPx + vx * vPx)));
            const sy = Math.max(0, Math.min(png.h - 1, Math.round(cy + uy * uPx + vy * vPx)));
            const si = (sy * png.w + sx) * 4;
            const di = (py * 256 + px) * 4;
            tile[di] = png.rgba[si];
            tile[di + 1] = png.rgba[si + 1];
            tile[di + 2] = png.rgba[si + 2];
            tile[di + 3] = 255;
          }
        }
        registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
      }
    }
    const oth = ((uxDeg + osmTiltDeg) * Math.PI) / 180;
    const ovx = -Math.sin(oth);
    const ovy = Math.cos(oth);
    const way = makeStraightWay(
      33500 + id,
      lat - (-40 * ovy) / mPerDegLat,
      lon + (-40 * ovx) / mPerDegLon,
      lat - (40 * ovy) / mPerDegLat,
      lon + (40 * ovx) / mPerDegLon,
      { highway: 'trunk', ref: refTag }
    );
    const pt = makePoint(
      33000 + id,
      lat - (pinOffsetU * uy) / mPerDegLat,
      lon + (pinOffsetU * ux) / mPerDegLon,
      `V113-${refTag}-${pinOffsetU}-${useOsm ? 'OSM' : 'VIS'}`
    );
    const ways = useOsm ? [way] : [];
    if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
    computeSatDistances([pt], ZMAX_SAT, true, ways, ALL_GROUPS, ALL_COLORS);
    classifyPoints([pt], 0, 'sat', false);
    return { pt, ux, uy, vx, vy };
  };

  // 1) image_bd253ed5 (PE-34J): no longer paints the 12.2m full platform across both berms; right berm/ditch (+5.0m) is rejected with 0 bits
  for (const [label, cx, cy, S] of [
    ['TOP', 247, 48, 24],
    ['BOT', 362, 380, 26],
  ] as const) {
    for (const useOsm of [false, true]) {
      const { pt: ptIn, ux, uy } = runPngCase('image_bd253ed5.png', cx, cy, -18.4, S, 9.33, 0, useOsm, 0, 'PE-34J', useOsm ? 1 : 2);
      assert.equal(ptIn.satInside, true, `image_bd253ed5 ${label} center pin must validate (osm=${useOsm})`);
      assert.ok(
        (ptIn.satRadar?.crossWidthM ?? 99) <= 7.8,
        `image_bd253ed5 ${label} width must clip platform overspill (<7.8m), got ${ptIn.satRadar?.crossWidthM}`
      );
      for (const dp of ptIn.satRadar?.centerlinePts ?? []) {
        const dxM = (dp[1] - lon) * mPerDegLon;
        const dyM = -(dp[0] - lat) * mPerDegLat;
        const uDot = dxM * ux + dyM * uy;
        assert.ok(uDot <= 1.25, `image_bd253ed5 ${label} dots must not spill onto right pale berm/ditch (u=${uDot.toFixed(2)}m)`);
      }

      const { pt: ptRightDitch } = runPngCase('image_bd253ed5.png', cx, cy, -18.4, S, 9.33, 5.0, useOsm, 0, 'PE-34J', useOsm ? 3 : 4);
      assert.equal(ptRightDitch.satInside, false, `image_bd253ed5 ${label} off-road right berm/ditch (+5.0m) must be rejected (osm=${useOsm})`);
      assert.equal(countPaintedBits(), 0, `image_bd253ed5 ${label} rejected right berm must paint 0 green mask`);
    }
  }

  // 2) image_cd5e6931 (PE-1S divided highway): +6 deg tilted OSM must still snap cleanly onto carriageway (<= 2 deg error, dots inside [-3.5..+3.5])
  for (const [useOsm, tilt] of [
    [true, 6],
    [false, 0],
  ] as const) {
    const { pt, ux, uy, vx, vy } = runPngCase('image_cd5e6931.png', 445, 255, 116.6, 18, 9.8, 0, useOsm, tilt, 'PE-1S', useOsm ? 10 : 11);
    assert.equal(pt.satInside, true, `image_cd5e6931 center must validate (osm=${useOsm}, tilt=${tilt})`);
    assert.equal(pt.satRadar?.pattern, '3_lines');
    assert.ok((pt.satRadar?.crossWidthM ?? 99) <= 7.0, `image_cd5e6931 width must stay <=7.0m, got ${pt.satRadar?.crossWidthM}`);

    const dotUV = (pt.satRadar?.centerlinePts ?? []).map((dp) => {
      const dxM = (dp[1] - lon) * mPerDegLon;
      const dyM = -(dp[0] - lat) * mPerDegLat;
      return { u: dxM * ux + dyM * uy, v: dxM * vx + dyM * vy };
    });
    assert.ok(dotUV.length >= 12);
    for (const d of dotUV) {
      assert.ok(d.u >= -3.5 && d.u <= 3.5, `image_cd5e6931 dot spilled outside carriageway at u=${d.u.toFixed(2)}m`);
    }
    // Check angular alignment of detected rows against true 116.6 deg road axis
    const rightRow = dotUV.filter((d) => d.u >= 1.5).sort((a, b) => a.v - b.v);
    assert.ok(rightRow.length >= 4, 'Expected right edge dot row on image_cd5e6931');
    const dv = rightRow[rightRow.length - 1].v - rightRow[0].v;
    const du = rightRow[rightRow.length - 1].u - rightRow[0].u;
    const tiltDeg = Math.abs((Math.atan2(du, dv) * 180) / Math.PI);
    assert.ok(tiltDeg <= 2.0, `Expected 0.5-deg polish to align PE-1S within <=2 deg even with +6 deg tilted OSM, got ${tiltDeg.toFixed(2)} deg`);
  }
  for (const offU of [5.5, -5.5]) {
    const { pt: ptOff } = runPngCase('image_cd5e6931.png', 445, 255, 116.6, 18, 9.8, offU, true, 0, 'PE-1S', 15);
    assert.equal(ptOff.satInside, false, `image_cd5e6931 off-road u=${offU}m must be rejected`);
    assert.equal(countPaintedBits(), 0, `image_cd5e6931 off-road u=${offU}m must paint 0 green mask`);
  }

  // 3) Synthetic PE-34 carriageway vs platform clipping & 10.2m homogeneous 3-lane preservation
  const runSynth = (name: string, deg: number, tipU: number, refTag: string, pixelFn: (u: number, v: number) => [number, number, number]) => {
    clearSatelliteCache();
    const th = (deg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    populateSatNeighborhood(lat, lon, ZMAX_SAT, deg, pixelFn);
    const way = makeStraightWay(
      33800,
      lat - (-40 * vy) / mPerDegLat,
      lon + (-40 * vx) / mPerDegLon,
      lat - (40 * vy) / mPerDegLat,
      lon + (40 * vx) / mPerDegLon,
      { highway: 'trunk', ref: refTag }
    );
    const pt = makePoint(33810, lat - (tipU * uy) / mPerDegLat, lon + (tipU * ux) / mPerDegLon, name);
    computeOsmDistances([pt], [way], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([pt], ZMAX_SAT, true, [way], ALL_GROUPS, ALL_COLORS);
    classifyPoints([pt], 0, 'sat', false);
    return { pt, ux, uy };
  };

  // PE-34 with compacted earth berm between +-3.1m carriageway lines and +-6.4m platform concrete curbs
  const pe34BermFn = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u) <= 0.22) return [198, 192, 168];
    if (Math.abs(u + 3.1) <= 0.22 || Math.abs(u - 3.1) <= 0.22) return [186, 190, 196];
    if (Math.abs(u + 6.4) <= 0.24 || Math.abs(u - 6.4) <= 0.24) return [205, 200, 192];
    if (Math.abs(u) < 3.1) return [54, 56, 62];
    if (Math.abs(u) < 6.4) {
      const n = Math.round(Math.sin(u * 4 + v * 3) * 8);
      return [116 + n, 108 + n, 98 + n];
    }
    return [42, 40, 38];
  };
  {
    const { pt: pCarriage, ux, uy } = runSynth('PE34-CARRIAGE', -18.4, 0, 'PE-34', pe34BermFn);
    assert.equal(pCarriage.satInside, true);
    assert.ok((pCarriage.satRadar?.crossWidthM ?? 99) <= 6.6, `PE-34 carriageway width must clip berms, got ${pCarriage.satRadar?.crossWidthM}`);
    for (const dp of pCarriage.satRadar?.centerlinePts ?? []) {
      const uDot = (dp[1] - lon) * mPerDegLon * ux - (dp[0] - lat) * mPerDegLat * uy;
      assert.ok(uDot >= -3.5 && uDot <= 3.5, `PE-34 dot spilled onto berm at u=${uDot.toFixed(2)}m`);
    }
    for (const bermU of [-4.6, 4.6]) {
      const { pt: pBerm } = runSynth(`PE34-BERM-${bermU}`, -18.4, bermU, 'PE-34', pe34BermFn);
      assert.equal(pBerm.satInside, false, `PE-34 outer berm pin u=${bermU}m must be excluded`);
      assert.equal(countPaintedBits(), 0);
    }
  }

  // Homogeneous 3-lane ~10.2m uniform dark highway: must NOT falsely clip multi-lane asphalt
  const hwy3LaneFn = (u: number, v: number): [number, number, number] => {
    if (Math.abs(u + 5.1) <= 0.24 || Math.abs(u - 5.1) <= 0.24) return [205, 208, 212];
    if (Math.abs(u) <= 0.22 && ((v + 50) % 7.5) < 2.8) return [202, 205, 210];
    if (Math.abs(u) <= 5.1) return [36, 38, 42];
    const g = Math.round(Math.sin(u * 3.2 + v * 2.4) * 14);
    return [148 + g, 134 + g, 118 + g];
  };
  for (const laneU of [0, 3.4]) {
    const { pt: p3L } = runSynth(`HWY3-${laneU}`, 116.6, laneU, 'PE-1S', hwy3LaneFn);
    assert.equal(p3L.satInside, true, `Homogeneous 3-lane highway must validate at u=${laneU}m`);
    assert.ok((p3L.satRadar?.crossWidthM ?? 0) >= 9.2, `Expected full >=9.2m 3-lane width preserved, got ${p3L.satRadar?.crossWidthM}`);
  }
});

test('Regression v1.14 1S Panamericana Sur (image_375c1cf9 sepia, asfalto gris/sombra acantilado y curva sepia/ladera)', () => {
  const readPngRgba = (filePath: string): { w: number; h: number; rgba: Uint8ClampedArray } => {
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
      } else if (type === 'IDAT') {
        idat.push(data);
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
    const stride = w * bpp;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    let p = 0;
    for (let y = 0; y < h; y++) {
      const filter = raw[p++];
      for (let i = 0; i < stride; i++) {
        const x = raw[p++];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 255;
        else if (filter === 2) val = (x + b) & 255;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pr = a + b - c;
          const pa = Math.abs(pr - a);
          const pb = Math.abs(pr - b);
          const pc = Math.abs(pr - c);
          val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        cur[i] = val;
      }
      for (let x = 0; x < w; x++) {
        rgba[(y * w + x) * 4] = cur[x * bpp];
        rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
        rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
        rgba[(y * w + x) * 4 + 3] = 255;
      }
      prev.set(cur);
    }
    return { w, h, rgba };
  };

  const countPaintedBits = (): number => {
    let total = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < tile.bits.length; i++) {
        if (tile.bits[i] !== 0) total++;
      }
    }
    return total;
  };

  const lat = -16.6;
  const lon = -73.1;
  const sc = mpp(lat, ZMAX_SAT);
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const [crx, cry] = proj(lat, lon, ZMAX_SAT);

  const runPngCase = (
    filePath: string,
    cx: number,
    cy: number,
    uxDeg: number,
    vSpanPx: number,
    scalePxPerM: number,
    pinOffsetU: number,
    useOsm: boolean,
    id: number
  ) => {
    const png = readPngRgba(filePath);
    const th = (uxDeg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    clearSatelliteCache();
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
            const S = vSpanPx;
            const per = 4 * S;
            let m = (((vM * scalePxPerM + S) % per) + per) % per;
            if (m > 2 * S) m = per - m;
            const vPx = m - S;
            const sx = Math.max(0, Math.min(png.w - 1, Math.round(cx + ux * uPx + vx * vPx)));
            const sy = Math.max(0, Math.min(png.h - 1, Math.round(cy + uy * uPx + vy * vPx)));
            const si = (sy * png.w + sx) * 4;
            const di = (py * 256 + px) * 4;
            tile[di] = png.rgba[si];
            tile[di + 1] = png.rgba[si + 1];
            tile[di + 2] = png.rgba[si + 2];
            tile[di + 3] = 255;
          }
        }
        registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
      }
    }
    const way = makeStraightWay(
      34000 + id,
      lat - (-40 * vy) / mPerDegLat,
      lon + (-40 * vx) / mPerDegLon,
      lat - (40 * vy) / mPerDegLat,
      lon + (40 * vx) / mPerDegLon,
      { highway: 'trunk', ref: 'PE-1S' }
    );
    const pt = makePoint(
      34100 + id,
      lat - (pinOffsetU * uy) / mPerDegLat,
      lon + (pinOffsetU * ux) / mPerDegLon,
      `V114-${id}-${pinOffsetU}-${useOsm ? 'OSM' : 'VIS'}`
    );
    const ways = useOsm ? [way] : [];
    if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
    computeSatDistances([pt], ZMAX_SAT, true, ways, ALL_GROUPS, ALL_COLORS);
    classifyPoints([pt], 0, 'sat', false);
    return { pt };
  };

  // 1) image_375c1cf9.png: Panamericana Sur (1S) tono sepia cálido -> Paso 1 3_lines en centro y rechazo en berma (+5.0m)
  const img375c = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'image_375c1cf9.png');
  {
    const { pt: ptTL } = runPngCase(img375c, 115, 68, -61.5, 45, 9.8, 0, false, 1);
    assert.equal(ptTL.satInside, true, 'image_375c1cf9 TL (115,68) must validate visually');
    assert.equal(ptTL.satRadar?.pattern, '3_lines');
    assert.ok((ptTL.satRadar?.centerlinePts.length ?? 0) >= 12);
    assert.ok(countPaintedBits() > 0);

    const { pt: ptBR } = runPngCase(img375c, 475, 286, -61.5, 45, 9.8, 0, true, 2);
    assert.equal(ptBR.satInside, true, 'image_375c1cf9 BR (475,286) must validate with OSM');
    assert.equal(ptBR.satRadar?.pattern, '3_lines');
    assert.ok((ptBR.satRadar?.crossWidthM ?? 99) <= 7.5);

    const { pt: ptOff } = runPngCase(img375c, 475, 286, -61.5, 45, 9.8, 5.0, true, 3);
    assert.equal(ptOff.satInside, false, 'image_375c1cf9 off-road +5.0m must be rejected');
    assert.equal(countPaintedBits(), 0);
  }

  // 2) Captura real step_695_media_0.png (1S asfalto gris-oliva soleado + sombra derecha) si está disponible en logs
  const img695 = path.join(
    process.cwd(),
    '.aistudio',
    'artifacts',
    'brain',
    '53a969a9-76d3-4587-8bde-127968dfbe60',
    '.system_generated',
    'logs',
    'media',
    'step_695_media_0.png'
  );
  if (fs.existsSync(img695)) {
    for (const [uOff, useOsm, id] of [
      [0, false, 10],
      [1.5, false, 11],
      [0, true, 12],
    ] as const) {
      const { pt } = runPngCase(img695, 415, 400, -34.7, 30, 11.08, uOff, useOsm, id);
      assert.equal(pt.satInside, true, `step_695_media_0 u=${uOff} (osm=${useOsm}) must detect real road`);
      assert.equal(pt.satRadar?.pattern, '3_lines');
      assert.ok((pt.satRadar?.centerlinePts.length ?? 0) >= 12);
    }
    const { pt: ptCliff } = runPngCase(img695, 415, 400, -34.7, 30, 11.08, 5.4, true, 13);
    assert.equal(ptCliff.satInside, false, 'step_695_media_0 cliff shadow +5.4m must be rejected with 0 bits');
    assert.equal(countPaintedBits(), 0);
  }

  // 3) Captura real step_784_media_0.png (1S curva sepia cálida + rechazo ladera rocosa con OSM desplazado) si está disponible
  const img784 = path.join(
    process.cwd(),
    '.aistudio',
    'artifacts',
    'brain',
    '53a969a9-76d3-4587-8bde-127968dfbe60',
    '.system_generated',
    'logs',
    'media',
    'step_784_media_0.png'
  );
  if (fs.existsSync(img784)) {
    const { pt: ptL } = runPngCase(img784, 546, 348, -51.3, 18, 11.4, -1.5, false, 20);
    assert.equal(ptL.satInside, true, 'step_784_media_0 curve u=-1.5m must validate visually');
    assert.equal(ptL.satRadar?.pattern, '3_lines');

    const { pt: ptR } = runPngCase(img784, 546, 348, -51.3, 18, 11.4, 1.5, true, 21);
    assert.equal(ptR.satInside, true, 'step_784_media_0 curve u=+1.5m must validate with OSM');
    assert.equal(ptR.satRadar?.pattern, '3_lines');

    const { pt: ptOff } = runPngCase(img784, 546, 348, -51.3, 18, 11.4, 8.5, true, 22);
    assert.equal(ptOff.satInside, false, 'step_784_media_0 off-road +8.5m must be rejected');
    assert.equal(countPaintedBits(), 0);

    const { pt: ptHill } = runPngCase(img784, 650, 140, 35, 30, 11.4, 0, true, 23);
    assert.equal(ptHill.satInside, false, 'step_784_media_0 rocky hillside under shifted OSM must be rejected');
    assert.equal(countPaintedBits(), 0);
  }

  // 4) Pruebas sintéticas herméticas equivalentes para 1S:
  const runSynth = (
    name: string,
    deg: number,
    pinOffsetU: number,
    useOsm: boolean,
    pixelFn: (u: number, v: number) => [number, number, number]
  ) => {
    clearSatelliteCache();
    const th = (deg * Math.PI) / 180;
    const ux = Math.cos(th);
    const uy = Math.sin(th);
    const vx = -uy;
    const vy = ux;
    populateSatNeighborhood(lat, lon, ZMAX_SAT, deg, pixelFn);
    const way = makeStraightWay(
      34500,
      lat - (-40 * vy) / mPerDegLat,
      lon + (-40 * vx) / mPerDegLon,
      lat - (40 * vy) / mPerDegLat,
      lon + (40 * vx) / mPerDegLon,
      { highway: 'trunk', ref: 'PE-1S' }
    );
    const pt = makePoint(34510, lat - (pinOffsetU * uy) / mPerDegLat, lon + (pinOffsetU * ux) / mPerDegLon, name);
    const ways = useOsm ? [way] : [];
    if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
    computeSatDistances([pt], ZMAX_SAT, true, ways, ALL_GROUPS, ALL_COLORS);
    classifyPoints([pt], 0, 'sat', false);
    return pt;
  };

  // 4a) Asfalto gris-oliva (r=73..82, g=80..90, b=68..77) no confundido con follaje + rechazo sombra derecha de acantilado
  const greyOliveCliffFn = (u: number): [number, number, number] => {
    if (Math.abs(u + 3.4) <= 0.22 || Math.abs(u - 3.4) <= 0.22) return [176, 180, 178];
    if (Math.abs(u) <= 0.20) return [182, 180, 168];
    if (Math.abs(u) < 3.4) return [76, 84, 71];
    if (u >= 4.2 && u <= 9.0) return [22, 24, 26]; // sombra derecha oscura del acantilado
    return [148, 134, 112];
  };
  {
    const pRoad = runSynth('GREY-OLIVE-1S', -34.7, 0, true, greyOliveCliffFn);
    assert.equal(pRoad.satInside, true, 'Neutral-olive 1S asphalt must not be skipped as foliage');
    assert.equal(pRoad.satRadar?.pattern, '3_lines');
    const pCliff = runSynth('CLIFF-SHADOW-1S', -34.7, 5.4, true, greyOliveCliffFn);
    assert.equal(pCliff.satInside, false, 'Cliff shadow adjacent to 1S road must be rejected');
    assert.equal(countPaintedBits(), 0);
  }

  // 4b) Curva sepia cálida 1S + rechazo en ladera rocosa bajo OSM desplazado
  const sepiaCurveFn = (u: number, v: number): [number, number, number] => {
    const center = 0.014 * v * v;
    const du = u - center;
    if (Math.abs(du + 3.2) <= 0.24 || Math.abs(du - 3.2) <= 0.24) return [178, 162, 138];
    if (Math.abs(du) <= 0.22) return [184, 168, 140];
    if (Math.abs(du) < 3.2) return [64, 52, 34]; // asfalto sepia cálido (lum ~53, rb=30)
    return [146, 128, 98];
  };
  {
    const pCurve = runSynth('SEPIA-CURVE-1S', -51.3, 0.5, true, sepiaCurveFn);
    assert.equal(pCurve.satInside, true, 'Curved warm sepia 1S must validate');
    assert.equal(pCurve.satRadar?.pattern, '3_lines');
  }
  const rockyHillsideFn = (u: number, v: number): [number, number, number] => {
    const rock = Math.round(Math.sin(u * 4.5 + v * 3.8) * 28);
    return [138 + rock, 120 + rock, 92 + rock]; // ladera rocosa áspera (rb=46, lum >= 100)
  };
  {
    const pHill = runSynth('ROCKY-SHIFTED-OSM', 35, 0, true, rockyHillsideFn);
    assert.equal(pHill.satInside, false, 'Rough rocky desert hillside under shifted OSM must be rejected');
    assert.equal(countPaintedBits(), 0);
  }
});

test('Regression v1.15 image_e7f9c9c3: mottled grass and scrub terrain rejects satellite road and strip across all regions (VIS and OSM)', () => {
  const readPngRgba = (filePath: string): { w: number; h: number; rgba: Uint8ClampedArray } => {
    const buf = fs.readFileSync(filePath);
    let off = 8, w = 0, h = 0, colType = 6;
    const idat: Buffer[] = [];
    while (off < buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      const data = buf.subarray(off + 8, off + 8 + len);
      if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); colType = data[9]; }
      else if (type === 'IDAT') idat.push(data);
      else if (type === 'IEND') break;
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
    const stride = w * bpp;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const prev = new Uint8Array(stride);
    const cur = new Uint8Array(stride);
    let p = 0;
    for (let y = 0; y < h; y++) {
      const filter = raw[p++];
      for (let i = 0; i < stride; i++) {
        const x = raw[p++];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 255;
        else if (filter === 2) val = (x + b) & 255;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
        else if (filter === 4) {
          const pr = a + b - c;
          const pa = Math.abs(pr - a), pb = Math.abs(pr - b), pc = Math.abs(pr - c);
          val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        cur[i] = val;
      }
      for (let x = 0; x < w; x++) {
        rgba[(y * w + x) * 4] = cur[x * bpp];
        rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
        rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
        rgba[(y * w + x) * 4 + 3] = 255;
      }
      prev.set(cur);
    }
    return { w, h, rgba };
  };
  const lat = -16.6;
  const lon = -73.1;
  const mPerDegLat = 110574;
  const [crx, cry] = proj(lat, lon, ZMAX_SAT);
  const pngPath = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'image_e7f9c9c3.png');
  const png = readPngRgba(pngPath);
  assert.ok(fs.existsSync(pngPath));

  const crops: Array<{ name: string; ox: number; oy: number }> = [
    { name: 'leftTop', ox: 0, oy: 0 },
    { name: 'leftBot', ox: 0, oy: 220 },
    { name: 'rightTop', ox: 400, oy: 0 },
    { name: 'farRight', ox: 620, oy: 0 },
    { name: 'midBot', ox: 150, oy: 220 },
    { name: 'rightBot', ox: 450, oy: 220 },
  ];

  const countPaintedBits = (): number => {
    let total = 0;
    for (const [k, t] of Object.entries(satTileData)) {
      if (!t?.bits || !k.startsWith(`${ZMAX_SAT}/`)) continue;
      for (let i = 0; i < t.bits.length; i++) {
        if (t.bits[i] !== 0) total++;
      }
    }
    return total;
  };

  for (let ci = 0; ci < crops.length; ci++) {
    const c = crops[ci];
    for (const useOsm of [false, true]) {
      clearSatelliteCache();
      const tx0 = Math.floor(crx / 256);
      const ty0 = Math.floor(cry / 256);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const tx = tx0 + dx;
          const ty = ty0 + dy;
          const tile = new Uint8ClampedArray(256 * 256 * 4);
          for (let py = 0; py < 256; py++) {
            for (let px = 0; px < 256; px++) {
              const wx = tx * 256 + px + 0.5;
              const wy = ty * 256 + py + 0.5;
              const sx = Math.max(0, Math.min(png.w - 1, Math.round(c.ox + 128 + (wx - crx))));
              const sy = Math.max(0, Math.min(png.h - 1, Math.round(c.oy + 128 + (wy - cry))));
              const si = (sy * png.w + sx) * 4;
              const di = (py * 256 + px) * 4;
              tile[di] = png.rgba[si];
              tile[di + 1] = png.rgba[si + 1];
              tile[di + 2] = png.rgba[si + 2];
              tile[di + 3] = 255;
            }
          }
          registerRawSatTileForTest(`${ZMAX_SAT}/${tx}/${ty}`, tile);
        }
      }

      const pt = makePoint(35000 + ci * 10 + (useOsm ? 1 : 0), lat, lon, `SCRUB-${c.name}`);
      const way = makeStraightWay(
        35500 + ci,
        lat + 40 / mPerDegLat,
        lon,
        lat - 40 / mPerDegLat,
        lon,
        { highway: 'trunk', name: 'Mottled Scrub Test', half: '3.6' }
      );
      const ways = useOsm ? [way] : [];
      if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, useOsm, ways, ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(pt.satInside, false, `Expected satInside=false on scrub ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      assert.equal(pt.inside, false, `Expected inside=false on scrub ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      assert.equal(countPaintedBits(), 0, `Expected 0 painted bits on scrub ${c.name} (${useOsm ? 'OSM' : 'VIS'})`);
      assert.equal(
        pt.satRadar?.centerlinePts.length ?? 0,
        0,
        `Expected 0 centerline dots on scrub ${c.name} (${useOsm ? 'OSM' : 'VIS'})`
      );
      if (!useOsm) {
        assert.equal(pt.satRadar?.pattern, 'none', `Expected pattern=none on scrub ${c.name} (VIS)`);
      }
    }
  }
});

test('Regression v1.16 image_8d61cde8: tight curved Panamericana Sur (1S) detects curvature and keeps dots/mask inside road without false Y-junctions', () => {
  const lat = -14.68;
  const lon = -74.92;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);

  const renderCurveTiles = (R: number, sign: 1 | -1) => {
    const cacheTiles: Array<{ key: string; rgba: Uint8ClampedArray }> = [];
    const [rx0, ry0] = proj(lat, lon, ZMAX_SAT);
    const sc = mpp(lat, ZMAX_SAT);
    const radPx = Math.ceil(36 / sc);
    const x0 = Math.floor((rx0 - radPx) / 256);
    const x1 = Math.floor((rx0 + radPx) / 256);
    const y0 = Math.floor((ry0 - radPx) / 256);
    const y1 = Math.floor((ry0 + radPx) / 256);
    const cyM = sign * R;

    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const rgba = new Uint8ClampedArray(256 * 256 * 4);
        for (let py = 0; py < 256; py++) {
          const pyM = -(ty * 256 + py + 0.5 - ry0) * sc;
          for (let px = 0; px < 256; px++) {
            const pxM = (tx * 256 + px + 0.5 - rx0) * sc;
            const dx = pxM;
            const dy = pyM - cyM;
            const rDist = Math.hypot(dx, dy);
            const offM = sign > 0 ? R - rDist : rDist - R;
            const arcM = Math.atan2(dx, sign > 0 ? -dy : dy) * R;
            let rgb: [number, number, number];
            if (Math.abs(offM + 3.4) <= 0.24 || Math.abs(offM - 3.4) <= 0.24) {
              rgb = [196, 198, 200];
            } else if (Math.abs(offM) <= 0.22 && (arcM + 200) % 7.5 < 3.0) {
              rgb = [208, 210, 214];
            } else if (offM > -3.15 && offM < 3.15) {
              rgb = [88, 92, 98];
            } else {
              const g = Math.round(Math.sin(pxM * 2.1 + pyM * 2.5) * 14);
              rgb = [138 + g, 122 + g, 102 + g];
            }
            const idx = (py * 256 + px) * 4;
            rgba[idx] = rgb[0];
            rgba[idx + 1] = rgb[1];
            rgba[idx + 2] = rgb[2];
            rgba[idx + 3] = 255;
          }
        }
        cacheTiles.push({ key: `${ZMAX_SAT}/${tx}/${ty}`, rgba });
      }
    }
    return () => {
      clearSatelliteCache();
      for (const t of cacheTiles) registerRawSatTileForTest(t.key, t.rgba);
    };
  };

  const buildCurveWay = (R: number, sign: 1 | -1, id: number): OsmWay => {
    const pts: Array<{ lat: number; lon: number }> = [];
    const cyM = sign * R;
    for (let i = -12; i <= 12; i++) {
      const a = (i * 5 * Math.PI) / 180;
      const xM = Math.sin(a) * R;
      const yM = cyM - sign * Math.cos(a) * R;
      pts.push({ lat: lat + yM / mPerDegLat, lon: lon + xM / mPerDegLon });
    }
    const way = toOsmWay({
      type: 'way',
      id,
      geometry: pts,
      tags: { highway: 'trunk', name: 'Panamericana Sur', ref: '1S' },
    });
    assert.ok(way, 'Expected valid curved OsmWay');
    return way;
  };

  let nextId = 36000;
  for (const [R, sign] of [
    [24, 1],
    [18, 1],
    [24, -1],
    [18, -1],
  ] as const) {
    const loadTiles = renderCurveTiles(R, sign);
    const way = buildCurveWay(R, sign, 36500 + R * (sign > 0 ? 1 : 2));
    const cases: Array<{ name: string; ang: number; off: number; osm: boolean; expectInside: boolean }> = [
      { name: 'APEX-IN-OSM', ang: 0, off: -1.4, osm: true, expectInside: true },
      { name: 'APEX-IN-VIS', ang: 0, off: -1.4, osm: false, expectInside: true },
      { name: 'LEFT-ARC-OSM', ang: -24, off: 1.5, osm: true, expectInside: true },
      { name: 'LEFT-ARC-VIS', ang: -24, off: 1.5, osm: false, expectInside: true },
      { name: 'RIGHT-ARC-OSM', ang: 24, off: -1.3, osm: true, expectInside: true },
      { name: 'RIGHT-ARC-VIS', ang: 24, off: -1.3, osm: false, expectInside: true },
      { name: 'RIGHT-OUT-OSM', ang: 22, off: 5.2, osm: true, expectInside: false },
      { name: 'INNER-OUT-OSM', ang: 0, off: -5.2, osm: true, expectInside: false },
      { name: 'INNER-OUT-VIS', ang: 0, off: -5.2, osm: false, expectInside: false },
    ];

    for (const c of cases) {
      loadTiles();
      const cyM = sign * R;
      const rad = (c.ang * Math.PI) / 180;
      const rPos = R + (sign > 0 ? -c.off : c.off);
      const xM = Math.sin(rad) * rPos;
      const yM = cyM - sign * Math.cos(rad) * rPos;
      const pt = makePoint(
        nextId++,
        lat + yM / mPerDegLat,
        lon + xM / mPerDegLon,
        `CURVE-R${R}S${sign}-${c.name}`
      );
      const ways = c.osm ? [way] : [];
      if (c.osm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
      computeSatDistances([pt], ZMAX_SAT, c.osm, ways, ALL_GROUPS, ALL_COLORS);
      classifyPoints([pt], 0, 'sat', false);

      assert.equal(
        pt.satInside,
        c.expectInside,
        `Expected satInside=${c.expectInside} on R=${R} s=${sign} ${c.name}`
      );
      assert.equal(pt.inside, c.expectInside);
      assert.equal(
        pt.satRadar?.junctionType,
        undefined,
        `Continuous curve must not trigger false Y-junction on R=${R} s=${sign} ${c.name}`
      );

      const dotTol = R === 24 ? 3.95 : 4.35;
      const pxTol = R === 24 ? 4.05 : 4.35;
      let dotsOutside = 0;
      for (const dp of pt.satRadar?.centerlinePts ?? []) {
        const dx = (dp[1] - lon) * mPerDegLon;
        const dy = (dp[0] - lat) * mPerDegLat - cyM;
        const off = sign > 0 ? R - Math.hypot(dx, dy) : Math.hypot(dx, dy) - R;
        if (Math.abs(off) > dotTol) dotsOutside++;
      }

      const [rx, ry] = proj(pt.lat, pt.lon, ZMAX_SAT);
      const sc = mpp(pt.lat, ZMAX_SAT);
      let pxTotal = 0;
      let pxOutside = 0;
      for (const [key, tile] of Object.entries(satTileData)) {
        if (!tile?.bits || !key.startsWith(`${ZMAX_SAT}/`)) continue;
        const [, txs, tys] = key.split('/');
        const tx = Number(txs);
        const ty = Number(tys);
        for (let i = 0; i < 65536; i++) {
          if ((tile.bits[i >> 3] >> (i & 7)) & 1) {
            pxTotal++;
            const pxM = xM + (tx * 256 + (i & 255) + 0.5 - rx) * sc;
            const pyM = yM - (ty * 256 + (i >> 8) + 0.5 - ry) * sc;
            const off = sign > 0 ? R - Math.hypot(pxM, pyM - cyM) : Math.hypot(pxM, pyM - cyM) - R;
            if (Math.abs(off) > pxTol) pxOutside++;
          }
        }
      }

      if (c.expectInside) {
        assert.equal(pt.satRadar?.pattern, '3_lines', `Expected 3_lines on R=${R} s=${sign} ${c.name}`);
        assert.ok(pxTotal > 5000, `Expected full curved mask painted on R=${R} s=${sign} ${c.name}`);
        assert.equal(dotsOutside, 0, `Expected 0 off-road dots on R=${R} s=${sign} ${c.name}`);
        assert.ok(
          pxOutside <= (R === 24 ? 0 : 8),
          `Expected <=${R === 24 ? 0 : 8} off-road mask pixels on R=${R} s=${sign} ${c.name}, got ${pxOutside}`
        );
      } else {
        assert.equal(pxTotal, 0, `Expected 0 painted pixels on off-road R=${R} s=${sign} ${c.name}`);
        assert.equal(dotsOutside, 0, `Expected 0 off-road dots on rejected R=${R} s=${sign} ${c.name}`);
      }
    }
  }
});

test('Regression v1.17 image_fe8a5ed6: 1S Panamericana Sur continuous centerline in dark sepia detects 3_lines across z19/z20 and rejects shoulders', () => {
  const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'image_fe8a5ed6.png');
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
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
  const stride = w * bpp;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    for (let i = 0; i < stride; i++) {
      const x = raw[p++];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 255;
      else if (filter === 2) val = (x + b) & 255;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const pr = a + b - c;
        const pa = Math.abs(pr - a);
        const pb = Math.abs(pr - b);
        const pc = Math.abs(pr - c);
        val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[i] = val;
    }
    for (let x = 0; x < w; x++) {
      rgba[(y * w + x) * 4] = cur[x * bpp];
      rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
      rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
      rgba[(y * w + x) * 4 + 3] = 255;
    }
    prev.set(cur);
  }

  const lat = -14.0;
  const lon = -75.77;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const srcMpp = 0.116;
  const scalePxPerM = 1 / srcMpp;
  const th = (121.58 * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const anchors = [
    { name: 'x450', cx: 450, cy: 302.5 },
    { name: 'x480', cx: 480, cy: 320.5 },
  ];
  const offsets = [-5.5, -2.0, 0, 0.9, 1.8, 2.5, 5.5];

  for (const anchor of anchors) {
    for (const z of [19, 20]) {
      const sc = mpp(lat, z);
      const [crx, cry] = proj(lat, lon, z);
      for (const uOff of offsets) {
        const expectInside = Math.abs(uOff) <= 3.0;
        const pinLat = lat - (uOff * uy) / mPerDegLat;
        const pinLon = lon + (uOff * ux) / mPerDegLon;
        for (const useOsm of [false, true]) {
          clearSatelliteCache();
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
                  const S = 32;
                  const per = 4 * S;
                  let m = (((vM * scalePxPerM + S) % per) + per) % per;
                  if (m > 2 * S) m = per - m;
                  const vPx = m - S;
                  const sx = Math.max(0, Math.min(w - 1, Math.round(anchor.cx + ux * uPx + vx * vPx)));
                  const sy = Math.max(0, Math.min(h - 1, Math.round(anchor.cy + uy * uPx + vy * vPx)));
                  const si = (sy * w + sx) * 4;
                  const di = (py * 256 + px) * 4;
                  tile[di] = rgba[si];
                  tile[di + 1] = rgba[si + 1];
                  tile[di + 2] = rgba[si + 2];
                  tile[di + 3] = 255;
                }
              }
              registerRawSatTileForTest(`${z}/${tx}/${ty}`, tile);
            }
          }

          const label = `${anchor.name} z=${z} u=${uOff} ${useOsm ? 'OSM' : 'VIS'}`;
          const pt = makePoint(31000, pinLat, pinLon, label);
          const way = makeStraightWay(
            31001,
            lat - (-40 * vy) / mPerDegLat,
            lon + (-40 * vx) / mPerDegLon,
            lat - (40 * vy) / mPerDegLat,
            lon + (40 * vx) / mPerDegLon,
            { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', half: '5.2' }
          );
          const ways = useOsm ? [way] : [];
          if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
          computeSatDistances([pt], z, useOsm, ways, ALL_GROUPS, ALL_COLORS);
          classifyPoints([pt], 0, 'sat', false);

          assert.equal(pt.satInside, expectInside, `Expected satInside=${expectInside} for ${label}`);
          assert.equal(pt.inside, expectInside, `Expected inside=${expectInside} for ${label}`);

          let painted = 0;
          for (const [key, tile] of Object.entries(satTileData)) {
            if (!tile?.bits || !key.startsWith(`${z}/`)) continue;
            for (let i = 0; i < tile.bits.length; i++) {
              if (tile.bits[i] !== 0) painted++;
            }
          }

          let maxAbsDotU = 0;
          let dotsOutside = 0;
          for (const dp of pt.satRadar?.centerlinePts ?? []) {
            const dotU = (dp[1] - lon) * mPerDegLon * ux - (dp[0] - lat) * mPerDegLat * uy;
            if (Math.abs(dotU) > maxAbsDotU) maxAbsDotU = Math.abs(dotU);
            if (Math.abs(dotU) > 4.15) dotsOutside++;
          }

          if (expectInside) {
            assert.equal(pt.satRadar?.pattern, '3_lines', `Expected 3_lines for ${label}, got ${pt.satRadar?.pattern}`);
            assert.ok(painted > 0, `Expected painted mask on ${label}`);
            assert.ok((pt.satRadar?.centerlinePts.length ?? 0) >= 12, `Expected >=12 dots for ${label}`);
            assert.ok(maxAbsDotU <= 4.15, `Expected dots centered on road for ${label}, got max |u|=${maxAbsDotU.toFixed(2)}`);
          } else {
            assert.equal(painted, 0, `Expected 0 painted pixels on off-road ${label}`);
            assert.equal(dotsOutside, 0, `Expected 0 off-road dots on rejected ${label}, got ${dotsOutside} (max |u|=${maxAbsDotU.toFixed(2)})`);
          }
        }
      }
    }
  }
});

test('Regression v1.18 image_b1f083c5: cool-blue PE-1S detects 3_lines cleanly (<=8.6m) and rejects fractured grey-blue rocky cliff & gravel berm across z19/z20', () => {
  const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'image_b1f083c5.png');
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
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = colType === 6 ? 4 : colType === 2 ? 3 : 4;
  const stride = w * bpp;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    for (let i = 0; i < stride; i++) {
      const x = raw[p++];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 255;
      else if (filter === 2) val = (x + b) & 255;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const pr = a + b - c;
        const pa = Math.abs(pr - a);
        const pb = Math.abs(pr - b);
        const pc = Math.abs(pr - c);
        val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[i] = val;
    }
    for (let x = 0; x < w; x++) {
      rgba[(y * w + x) * 4] = cur[x * bpp];
      rgba[(y * w + x) * 4 + 1] = cur[x * bpp + 1];
      rgba[(y * w + x) * 4 + 2] = cur[x * bpp + 2];
      rgba[(y * w + x) * 4 + 3] = 255;
    }
    prev.set(cur);
  }

  const lat = -16.5;
  const lon = -71.5;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const srcMpp = 0.106;
  const scalePxPerM = 1 / srcMpp;
  const th = (126.71 * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;

  const cases = [
    { name: 'road_220_u0', cx: 220, cy: 153.5, uOff: 0, expectInside: true },
    { name: 'road_220_u-5.5', cx: 220, cy: 153.5, uOff: -5.5, expectInside: false },
    { name: 'road_220_u-7.5', cx: 220, cy: 153.5, uOff: -7.5, expectInside: false },
    { name: 'CLIFF_500_y150', cx: 500, cy: 150, uOff: 0, expectInside: false },
    { name: 'CLIFF_500_y175', cx: 500, cy: 175, uOff: 0, expectInside: false },
    { name: 'CLIFF_500_y195', cx: 500, cy: 195, uOff: 0, expectInside: false },
    { name: 'CLIFF_500_y215', cx: 500, cy: 215, uOff: 0, expectInside: false },
  ];

  for (const c of cases) {
    for (const z of [19, 20]) {
      const sc = mpp(lat, z);
      const [crx, cry] = proj(lat, lon, z);
      const pinLat = lat - (c.uOff * uy) / mPerDegLat;
      const pinLon = lon + (c.uOff * ux) / mPerDegLon;
      for (const useOsm of [false, true]) {
        clearSatelliteCache();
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
                const S = 45;
                const per = 4 * S;
                let m = (((vM * scalePxPerM + S) % per) + per) % per;
                if (m > 2 * S) m = per - m;
                const vPx = m - S;
                const sx = Math.max(0, Math.min(w - 1, Math.round(c.cx + ux * uPx + vx * vPx)));
                const sy = Math.max(0, Math.min(h - 1, Math.round(c.cy + uy * uPx + vy * vPx)));
                const si = (sy * w + sx) * 4;
                const di = (py * 256 + px) * 4;
                tile[di] = rgba[si];
                tile[di + 1] = rgba[si + 1];
                tile[di + 2] = rgba[si + 2];
                tile[di + 3] = 255;
              }
            }
            registerRawSatTileForTest(`${z}/${tx}/${ty}`, tile);
          }
        }

        const label = `${c.name} z=${z} ${useOsm ? 'OSM' : 'VIS'}`;
        const pt = makePoint(32000, pinLat, pinLon, label);
        const way = makeStraightWay(
          32001,
          lat - (-40 * vy) / mPerDegLat,
          lon + (-40 * vx) / mPerDegLon,
          lat - (40 * vy) / mPerDegLat,
          lon + (40 * vx) / mPerDegLon,
          { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', half: '5.2' }
        );
        const ways = useOsm ? [way] : [];
        if (useOsm) computeOsmDistances([pt], ways, ALL_GROUPS, ALL_COLORS);
        computeSatDistances([pt], z, useOsm, ways, ALL_GROUPS, ALL_COLORS);
        classifyPoints([pt], 0, 'sat', false);

        assert.equal(pt.satInside, c.expectInside, `Expected satInside=${c.expectInside} for ${label}`);
        assert.equal(pt.inside, c.expectInside, `Expected inside=${c.expectInside} for ${label}`);

        let painted = 0;
        for (const [key, tile] of Object.entries(satTileData)) {
          if (!tile?.bits || !key.startsWith(`${z}/`)) continue;
          for (let i = 0; i < tile.bits.length; i++) {
            if (tile.bits[i] !== 0) painted++;
          }
        }

        if (c.expectInside) {
          assert.equal(pt.satRadar?.pattern, '3_lines', `Expected 3_lines for ${label}, got ${pt.satRadar?.pattern}`);
          assert.ok((pt.satRadar?.crossWidthM ?? 99) <= 8.6, `Expected width <= 8.6m for ${label}, got ${pt.satRadar?.crossWidthM}`);
          assert.ok(painted > 0, `Expected painted mask on ${label}`);
        } else {
          assert.equal(painted, 0, `Expected 0 painted pixels on rejected ${label}`);
        }
      }
    }
  }
});

test('Regression v1.19 image_9ec78793: isolated PE-1S desert-olive-grey tolerance detects sunlit 1S across z19/z20, rejects desert sand, and leaves non-1S/VIS untouched', () => {
  const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'image_9ec78793.png');
  const buf = fs.readFileSync(filePath);
  let off = 8;
  let w = 0;
  let h = 0;
  let colType = 6;
  const idatChunks: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const chunk = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = chunk.readUInt32BE(0);
      h = chunk.readUInt32BE(4);
      colType = chunk[9];
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colType === 6 ? 4 : 3;
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const rgba = new Uint8ClampedArray(w * h * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const xByte = raw[y * (stride + 1) + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = xByte;
      if (f === 1) val = (xByte + a) & 255;
      else if (f === 2) val = (xByte + b) & 255;
      else if (f === 3) val = (xByte + ((a + b) >> 1)) & 255;
      else if (f === 4) val = (xByte + paeth(a, b, c)) & 255;
      cur[i] = val;
    }
    for (let x = 0; x < w; x++) {
      const si = x * bpp;
      const di = (y * w + x) * 4;
      rgba[di] = cur[si];
      rgba[di + 1] = cur[si + 1];
      rgba[di + 2] = cur[si + 2];
      rgba[di + 3] = 255;
    }
    prev.set(cur);
  }

  const lat = -16.25;
  const lon = -73.4;
  const mPerDegLat = 110574;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const srcMpp = 0.115;
  const scalePxPerM = 1 / srcMpp;
  const th = (112.67 * Math.PI) / 180;
  const ux = Math.cos(th);
  const uy = Math.sin(th);
  const vx = -uy;
  const vy = ux;
  const anchors = [
    { name: 'road_480', cx: 480, cy: 230.5 },
    { name: 'road_660', cx: 660, cy: 304.5 },
  ];

  const loadTilesForAnchor = (z: number, cx: number, cy: number) => {
    clearSatelliteCache();
    const sc = mpp(lat, z);
    const [crx, cry] = proj(lat, lon, z);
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
            const S = 32;
            const per = 4 * S;
            let m = (((vM * scalePxPerM + S) % per) + per) % per;
            if (m > 2 * S) m = per - m;
            const vPx = m - S;
            const sx = Math.max(0, Math.min(w - 1, Math.round(cx + ux * uPx + vx * vPx)));
            const sy = Math.max(0, Math.min(h - 1, Math.round(cy + uy * uPx + vy * vPx)));
            const si = (sy * w + sx) * 4;
            const di = (py * 256 + px) * 4;
            tile[di] = rgba[si];
            tile[di + 1] = rgba[si + 1];
            tile[di + 2] = rgba[si + 2];
            tile[di + 3] = 255;
          }
        }
        registerRawSatTileForTest(`${z}/${tx}/${ty}`, tile);
      }
    }
  };

  const countPainted = (z: number): number => {
    let painted = 0;
    for (const [key, tile] of Object.entries(satTileData)) {
      if (!tile?.bits || !key.startsWith(`${z}/`)) continue;
      for (let i = 0; i < tile.bits.length; i++) {
        if (tile.bits[i] !== 0) painted++;
      }
    }
    return painted;
  };

  // 1) PE-1S OSM mode: detect on-road points via Step 1 or Step 2 and reject desert sand flanks
  for (const anchor of anchors) {
    for (const z of [19, 20]) {
      for (const uOff of [-6.0, -2.5, 0, 2.5, 6.0]) {
        const expectInside = Math.abs(uOff) <= 3.0;
        loadTilesForAnchor(z, anchor.cx, anchor.cy);
        const pinLat = lat - (uOff * uy) / mPerDegLat;
        const pinLon = lon + (uOff * ux) / mPerDegLon;
        const pt = makePoint(33000, pinLat, pinLon, `${anchor.name} z=${z} u=${uOff} 1S`);
        const way = makeStraightWay(
          33001,
          lat - (-60 * vy) / mPerDegLat,
          lon + (-60 * vx) / mPerDegLon,
          lat - (60 * vy) / mPerDegLat,
          lon + (60 * vx) / mPerDegLon,
          { highway: 'trunk', name: 'Panamericana Sur', ref: '1S', half: '5.2' }
        );
        computeOsmDistances([pt], [way], ALL_GROUPS, ALL_COLORS);
        computeSatDistances([pt], z, true, [way], ALL_GROUPS, ALL_COLORS);
        classifyPoints([pt], 0, 'sat', false);
        const label = `${anchor.name} z=${z} u=${uOff} 1S`;
        assert.equal(pt.satInside, expectInside, `Expected satInside=${expectInside} for ${label}`);
        assert.equal(pt.inside, expectInside, `Expected inside=${expectInside} for ${label}`);
        const painted = countPainted(z);
        if (expectInside) {
          assert.ok(
            pt.satRadar?.stepUsed === 1 || pt.satRadar?.stepUsed === 2,
            `Expected Step 1 or 2 real detection on ${label}, got step=${pt.satRadar?.stepUsed}`
          );
          assert.ok(painted > 0, `Expected painted mask on ${label}`);
        } else {
          assert.equal(painted, 0, `Expected 0 painted pixels on desert sand ${label}`);
        }
      }
    }
  }

  // 2) Isolation check: non-1S route must NOT activate the separate PE-1S tolerance
  loadTilesForAnchor(19, 480, 230.5);
  const non1sPt = makePoint(33010, lat, lon, 'road_480 z=19 NON-1S');
  const non1sWay = makeStraightWay(
    33011,
    lat - (-60 * vy) / mPerDegLat,
    lon + (-60 * vx) / mPerDegLon,
    lat - (60 * vy) / mPerDegLat,
    lon + (60 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Carretera Central', ref: '22', half: '5.2' }
  );
  computeOsmDistances([non1sPt], [non1sWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([non1sPt], 19, true, [non1sWay], ALL_GROUPS, ALL_COLORS);
  assert.equal(
    non1sPt.satRadar?.stepUsed,
    3,
    'Non-1S route must not use isolated PE-1S tolerance in Step 1/2'
  );

  // 3) Isolation check: VIS (no OSM hint) must remain untouched
  loadTilesForAnchor(19, 480, 230.5);
  const visPt = makePoint(33012, lat, lon, 'road_480 z=19 VIS');
  computeSatDistances([visPt], 19, false, [], ALL_GROUPS, ALL_COLORS);
  assert.equal(visPt.satInside, false, 'VIS mode without 1S hint must stay untouched');
  assert.equal(countPainted(19), 0, 'VIS mode without 1S hint must paint 0 pixels');
});

test('Regression v1.20 image_02ea9b7c: fractured brown/shadowed coastal cliff is rejected in Step 3 (1S and non-1S) and shifted 3_lines road (~7.6..14.6m) is detected', () => {
  const filePath = path.join(process.cwd(), 'public', 'assets', 'aistudio', 'image_02ea9b7c.png');
  const buf = fs.readFileSync(filePath);
  let off = 8;
  let w = 0;
  let h = 0;
  let colType = 6;
  const idatChunks: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const chunk = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = chunk.readUInt32BE(0);
      h = chunk.readUInt32BE(4);
      colType = chunk[9];
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colType === 6 ? 4 : 3;
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const rgba = new Uint8ClampedArray(w * h * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const xByte = raw[y * (stride + 1) + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = xByte;
      if (f === 1) val = (xByte + a) & 255;
      else if (f === 2) val = (xByte + b) & 255;
      else if (f === 3) val = (xByte + ((a + b) >> 1)) & 255;
      else if (f === 4) val = (xByte + paeth(a, b, c)) & 255;
      cur[i] = val;
    }
    for (let x = 0; x < w; x++) {
      const si = x * bpp;
      const di = (y * w + x) * 4;
      rgba[di] = cur[si];
      rgba[di + 1] = cur[si + 1];
      rgba[di + 2] = cur[si + 2];
      rgba[di + 3] = 255;
    }
    prev.set(cur);
  }

  const lat = -17.0;
  const lon = -72.0;
  const mPerDegLat = 110668;
  const mPerDegLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const countPainted = (z: number): number => {
    let total = 0;
    for (const key of Object.keys(satTileData)) {
      if (!key.startsWith(`${z}/`)) continue;
      const bits = satTileData[key]?.bits;
      if (!bits) continue;
      for (let i = 0; i < bits.length; i++) {
        let v = bits[i];
        while (v) {
          total += v & 1;
          v >>= 1;
        }
      }
    }
    return total;
  };

  // Sample real clean fractured coastal cliff pixels directly from image_02ea9b7c.png (x=280..480, y=10..86)
  const cropX0 = 280;
  const cropY0 = 10;
  const cropW = 200;
  const cropH = 76;
  const sampleCliff = (sxPx: number, syPx: number): [number, number, number] => {
    const cx = cropX0 + (((Math.round(sxPx) % cropW) + cropW) % cropW);
    const cy = cropY0 + (((Math.round(syPx) % cropH) + cropH) % cropH);
    const i = (cy * w + cx) * 4;
    return [rgba[i], rgba[i + 1], rgba[i + 2]];
  };

  const imgPxPerM = 9.4;
  const roadAngRad = (13.8 * Math.PI) / 180;
  const vx = Math.cos(roadAngRad);
  const vy = Math.sin(roadAngRad);
  const ux = -vy;
  const uy = vx;

  const loadSceneTiles = (z: number, includeShiftedRoad: boolean) => {
    clearSatelliteCache();
    const centerP = proj(lat, lon, z);
    const scaleMpp = mpp(lat, z);
    const tx0 = Math.floor(centerP[0] / 256) - 1;
    const ty0 = Math.floor(centerP[1] / 256) - 1;
    for (let ty = ty0; ty <= ty0 + 2; ty++) {
      for (let tx = tx0; tx <= tx0 + 2; tx++) {
        const bufTile = new Uint8ClampedArray(256 * 256 * 4);
        for (let py = 0; py < 256; py++) {
          for (let px = 0; px < 256; px++) {
            const wx = tx * 256 + px + 0.5;
            const wy = ty * 256 + py + 0.5;
            const dxM = (wx - centerP[0]) * scaleMpp;
            const dyM = (wy - centerP[1]) * scaleMpp;
            const uM = dxM * ux + dyM * uy;
            const vM = dxM * vx + dyM * vy;
            let rgb: [number, number, number] = sampleCliff(
              vM * imgPxPerM,
              uM * imgPxPerM
            );
            if (includeShiftedRoad) {
              if (uM >= 4.4 && uM < 7.3) {
                rgb = [163, 153, 144];
              } else if (uM >= 7.3 && uM <= 14.9) {
                const isNorthEdge = Math.abs(uM - 7.6) <= 0.22;
                const isSouthEdge = Math.abs(uM - 14.6) <= 0.22;
                const vMod = ((vM % 6.0) + 6.0) % 6.0;
                const isCenterDash = Math.abs(uM - 11.1) <= 0.22 && vMod < 2.2;
                if (isNorthEdge || isSouthEdge || isCenterDash) {
                  rgb = [184, 181, 179];
                } else {
                  rgb = [92, 83, 77];
                }
              }
            }
            const di = (py * 256 + px) * 4;
            bufTile[di] = rgb[0];
            bufTile[di + 1] = rgb[1];
            bufTile[di + 2] = rgb[2];
            bufTile[di + 3] = 255;
          }
        }
        registerRawSatTileForTest(`${z}/${tx}/${ty}`, bufTile);
      }
    }
  };

  // 1) Pure fractured cliff rock directly under shifted OSM (both 1S and non-1S) must be rejected
  for (const routeCfg of [
    { id: 34001, name: 'Au. Costanera Nte.', ref: '1S' },
    { id: 34002, name: 'Carretera Central', ref: '22' },
  ]) {
    loadSceneTiles(19, false);
    const pt = makePoint(routeCfg.id, lat, lon, `cliff_only ${routeCfg.ref}`);
    const way = makeStraightWay(
      routeCfg.id + 100,
      lat - (-60 * vy) / mPerDegLat,
      lon + (-60 * vx) / mPerDegLon,
      lat - (60 * vy) / mPerDegLat,
      lon + (60 * vx) / mPerDegLon,
      { highway: 'trunk', name: routeCfg.name, ref: routeCfg.ref, half: '4.0' }
    );
    computeOsmDistances([pt], [way], ALL_GROUPS, ALL_COLORS);
    computeSatDistances([pt], 19, true, [way], ALL_GROUPS, ALL_COLORS);
    assert.equal(pt.satInside, false, `Cliff rock (${routeCfg.ref}) must be rejected`);
    assert.equal(countPainted(19), 0, `Cliff rock (${routeCfg.ref}) must paint 0 pixels`);
  }

  // 2) Pin on fractured cliff rock with displaced OSM + real 3_lines carriageway at +7.6..+14.6m
  loadSceneTiles(19, true);
  const cliffWithRoadPt = makePoint(34010, lat, lon, 'cliff_plus_shifted_3lines');
  const shiftedWay = makeStraightWay(
    34110,
    lat - (-60 * vy) / mPerDegLat,
    lon + (-60 * vx) / mPerDegLon,
    lat - (60 * vy) / mPerDegLat,
    lon + (60 * vx) / mPerDegLon,
    { highway: 'trunk', name: 'Au. Costanera Nte.', ref: '1S', half: '4.0' }
  );
  computeOsmDistances([cliffWithRoadPt], [shiftedWay], ALL_GROUPS, ALL_COLORS);
  computeSatDistances([cliffWithRoadPt], 19, true, [shiftedWay], ALL_GROUPS, ALL_COLORS);
  assert.equal(cliffWithRoadPt.satInside, false, 'Pin on cliff beside shifted 3_lines road must be rejected');
  assert.equal(countPainted(19), 0, 'Must not paint green mask over fractured cliff rock');
  assert.equal(
    cliffWithRoadPt.satRadar?.pattern,
    '3_lines',
    `Expected displaced 3_lines detection, got step=${cliffWithRoadPt.satRadar?.stepUsed} pat=${cliffWithRoadPt.satRadar?.pattern}`
  );
  assert.equal(cliffWithRoadPt.satRadar?.stepUsed, 1, 'Expected Paso 1 wide shifted 3_lines detection');
  assert.ok(
    (cliffWithRoadPt.satRadar?.centerlinePts.length ?? 0) >= 6,
    'Expected yellow dots plotted along the displaced 3_lines road'
  );
});


