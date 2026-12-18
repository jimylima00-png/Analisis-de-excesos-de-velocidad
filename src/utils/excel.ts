import * as XLSX from 'xlsx';
import type {
  ColumnMapping,
  DatasetState,
  PlateAssignmentDataset,
  PlateAssignmentEntry,
  PointRow,
} from '../types/geo';
import { getConfidenceLabel, isEffectiveInside } from './geoMath';

export function normHeader(s: unknown): string {
  return String(s == null ? '' : s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseCoord(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const s = v.trim();
  if (!s) return NaN;

  // Standard or comma decimal
  const simple = parseFloat(s.replace(',', '.'));
  if (/^-?\d+([.,]\d+)?$/.test(s)) return simple;

  // DMS format e.g. 12°02'47.5"S or 12 02 47 S
  const dms = s.match(/^(-?\d+(?:[.,]\d+)?)\s*[°º]\s*(\d+(?:[.,]\d+)?)?\s*['′]?\s*(\d+(?:[.,]\d+)?)?\s*["″]?\s*([NSEWO])?$/i);
  if (dms) {
    const deg = parseFloat(dms[1].replace(',', '.')) || 0;
    const min = parseFloat((dms[2] || '0').replace(',', '.')) || 0;
    const sec = parseFloat((dms[3] || '0').replace(',', '.')) || 0;
    const hemi = (dms[4] || '').toUpperCase();
    let dec = Math.abs(deg) + min / 60 + sec / 3600;
    if (deg < 0 || hemi === 'S' || hemi === 'W' || hemi === 'O') dec = -dec;
    return dec;
  }

  return simple;
}

const LAT_ALIASES = ['latitud', 'lat', 'latitude', 'y', 'coord y', 'coordenada y'];
const LON_ALIASES = ['longitud', 'lon', 'lng', 'long', 'longitude', 'x', 'coord x', 'coordenada x'];
const MAT_ALIASES = ['matricula', 'placa', 'vehiculo', 'unidad', 'patente', 'dominio', 'plate'];
const SPD_ALIASES = ['velocidad', 'speed', 'vel', 'vel max', 'velocidad max', 'vel unidad', 'velocidad unidad', 'kmh', 'km/h', 'velocidad (km/h)'];
const TIME_ALIASES = ['fecha', 'hora', 'fecha y hora', 'fecha_hora', 'timestamp', 'date', 'time', 'datetime'];

function parseSpeedKmh(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = v.replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = parseFloat(m[0]);
  return Number.isFinite(n) ? n : null;
}

function matchAlias(n: string, aliases: string[]): boolean {
  if (aliases.includes(n)) return true;
  return aliases.some((a) => n.startsWith(a + ' ') || n.endsWith(' ' + a));
}

export function readHeaderRow(ws: XLSX.WorkSheet, range: XLSX.Range, R: number): { header: string[]; idx: ColumnMapping } {
  const C0 = range.s.c;
  const C1 = range.e.c;
  const header: string[] = [];
  const idx: ColumnMapping = { lat: -1, lon: -1, mat: -1, speed: -1, time: -1 };

  for (let c = C0; c <= C1; c++) {
    const h = ws[XLSX.utils.encode_cell({ r: R, c })];
    const t = String(h ? (h.w != null ? h.w : h.v ?? '') : '').trim();
    header.push(t || `Col ${c - C0 + 1}`);
    const n = normHeader(t);
    const nSpace = n.replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
    const isLimitCol = /\b(limite|lim|cerco|maxima|maximo|maxspeed)\b/.test(nSpace);
    if (idx.lat < 0 && matchAlias(nSpace, LAT_ALIASES)) idx.lat = c - C0;
    if (idx.lon < 0 && matchAlias(nSpace, LON_ALIASES)) idx.lon = c - C0;
    if (idx.mat < 0 && matchAlias(nSpace, MAT_ALIASES)) idx.mat = c - C0;
    if (idx.speed < 0 && !isLimitCol && matchAlias(nSpace, SPD_ALIASES)) idx.speed = c - C0;
    if (idx.time < 0 && matchAlias(nSpace, TIME_ALIASES)) idx.time = c - C0;
  }

  return { header, idx };
}

export function parseWorkbook(
  data: Uint8Array,
  fileName: string,
  skipRows: number,
  customMapping?: Partial<ColumnMapping>
): DatasetState {
  const wb = XLSX.read(data, { type: 'array', cellNF: true, cellStyles: true });
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  if (!ws || !ws['!ref']) {
    throw new Error('La hoja de cálculo está vacía.');
  }
  const range = XLSX.utils.decode_range(ws['!ref']);
  const C0 = range.s.c;
  const C1 = range.e.c;
  const skip = Math.max(0, skipRows);

  let R0 = Math.min(range.s.r + skip, range.e.r);
  let hd = readHeaderRow(ws, range, R0);
  let auto = false;

  if (!customMapping && (hd.idx.lat < 0 || hd.idx.lon < 0)) {
    for (let R = range.s.r; R <= Math.min(range.e.r, range.s.r + 60); R++) {
      const candidate = readHeaderRow(ws, range, R);
      if (candidate.idx.lat >= 0 && candidate.idx.lon >= 0) {
        hd = candidate;
        R0 = R;
        auto = true;
        break;
      }
    }
  }

  const idx: ColumnMapping = {
    lat: customMapping?.lat !== undefined ? customMapping.lat : hd.idx.lat,
    lon: customMapping?.lon !== undefined ? customMapping.lon : hd.idx.lon,
    mat: customMapping?.mat !== undefined ? customMapping.mat : hd.idx.mat,
    speed: customMapping?.speed !== undefined ? customMapping.speed : hd.idx.speed,
    time: customMapping?.time !== undefined ? customMapping.time : hd.idx.time,
  };

  if (idx.lat < 0 || idx.lon < 0) {
    throw new Error('No se encontraron las columnas "Latitud" y "Longitud" en las primeras filas del archivo.');
  }

  const removedRows = R0 - range.s.r;
  const rows: PointRow[] = [];
  let idCounter = 1;

  for (let r = R0 + 1; r <= range.e.r; r++) {
    const d: (string | number)[] = [];
    const raw: unknown[] = [];
    let any = false;

    for (let cc = C0; cc <= C1; cc++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c: cc })];
      if (cell) any = true;
      d.push(cell ? (cell.w != null ? cell.w : cell.v == null ? '' : cell.v) : '');
      raw.push(cell ? cell.v : null);
    }

    if (!any) continue;

    const la = parseCoord(raw[idx.lat] ?? d[idx.lat]);
    const lo = parseCoord(raw[idx.lon] ?? d[idx.lon]);
    const valid =
      Number.isFinite(la) &&
      Number.isFinite(lo) &&
      Math.abs(la) <= 90 &&
      Math.abs(lo) <= 180 &&
      !(la === 0 && lo === 0);

    const plate = idx.mat >= 0 ? String(d[idx.mat] ?? '').trim() : '';
    const speed = idx.speed >= 0 ? String(d[idx.speed] ?? '').trim() : '';
    const speedKmh = idx.speed >= 0 ? parseSpeedKmh(raw[idx.speed] ?? d[idx.speed]) : null;
    const timestamp = idx.time >= 0 ? String(d[idx.time] ?? '').trim() : '';

    rows.push({
      id: idCounter++,
      src: r,
      d,
      lat: la,
      lon: lo,
      valid,
      plate,
      speed,
      speedKmh,
      timestamp,
      x: 0,
      y: 0,
      mpp: 1,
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
    });
  }

  return {
    ws,
    range,
    hdr: R0,
    sheetName,
    header: hd.header,
    idx,
    rows,
    ways: [],
    wayIds: {},
    done: {},
    analyzed: false,
    mode: 'esri',
    zA: 19,
    base: fileName.replace(/\.[^.]+$/, '') + '_en_carretera',
    removedRows,
    autoDetected: auto,
  };
}

export const REPORT_HEADERS = [
  'DIA',
  'HORA',
  'CLIENTE',
  'OPERACIÓN',
  'TRACTO',
  'CISTERNA',
  'OPERADOR',
  'ESTADO',
  'SUP. ESCOLTA',
  'CURVAS SOLGAS',
  'UBICACIÓN 1',
  'UBICACIÓN 2',
  'VEL. UNIDAD',
  'VEL. LIMITE',
  'D/F',
  'SEVERIDAD',
  'LATITUD',
  'LONGITUD',
] as const;

const REPORT_COL_WIDTHS: XLSX.ColInfo[] = [
  { wch: 12 }, // DIA
  { wch: 10 }, // HORA
  { wch: 16 }, // CLIENTE
  { wch: 16 }, // OPERACIÓN
  { wch: 13 }, // TRACTO
  { wch: 15 }, // CISTERNA
  { wch: 24 }, // OPERADOR
  { wch: 20 }, // ESTADO
  { wch: 18 }, // SUP. ESCOLTA
  { wch: 20 }, // CURVAS SOLGAS
  { wch: 30 }, // UBICACIÓN 1
  { wch: 30 }, // UBICACIÓN 2
  { wch: 13 }, // VEL. UNIDAD
  { wch: 13 }, // VEL. LIMITE
  { wch: 10 }, // D/F
  { wch: 14 }, // SEVERIDAD
  { wch: 14 }, // LATITUD
  { wch: 14 }, // LONGITUD
];

const VEL_UNIDAD_COL_IDX = REPORT_HEADERS.indexOf('VEL. UNIDAD');
const VEL_LIMITE_COL_IDX = REPORT_HEADERS.indexOf('VEL. LIMITE');
const DF_COL_IDX = REPORT_HEADERS.indexOf('D/F');
const SEVERIDAD_COL_IDX = REPORT_HEADERS.indexOf('SEVERIDAD');

function toFiniteSpeedNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) return parseSpeedKmh(v);
  return null;
}

export function computeDiffAndSeverity(
  velUnidad: string | number,
  velLimite: string | number
): { df: number | ''; severidad: string } {
  const u = toFiniteSpeedNum(velUnidad);
  const l = toFiniteSpeedNum(velLimite);
  const dfNum = u != null && l != null ? Number((u - l).toFixed(2)) : null;

  let severidad = '';
  if (u != null && u > 70) {
    severidad = 'Grave';
  } else if (dfNum != null) {
    if (dfNum < 3) severidad = 'Leve';
    else if (dfNum < 6) severidad = 'Moderado';
    else if (dfNum < 50) severidad = 'Grave';
  }

  return {
    df: dfNum != null ? dfNum : '',
    severidad,
  };
}

export const DIAG_HEADERS = [
  'Estado_Via',
  'Distancia_m',
  'Exceso_Borde_m',
  'Modo_Analisis',
  'Nombre_Via',
  'Tipo_Carretera',
  'Color_Carretera',
  'Confianza',
  'Revision_Manual',
] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function splitDateTime(rawVal: unknown, displayVal: unknown): { dia: string; hora: string } {
  // 1) Native Excel serial date/time
  if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 10000 && rawVal < 120000) {
    const ssf = XLSX.SSF ?? (XLSX as unknown as { default?: { SSF?: typeof XLSX.SSF } }).default?.SSF;
    const dc = ssf?.parse_date_code(rawVal);
    if (dc && dc.y && dc.m && dc.d) {
      return {
        dia: `${pad2(dc.d)}/${pad2(dc.m)}/${dc.y}`,
        hora: `${pad2(dc.H ?? 0)}:${pad2(dc.M ?? 0)}:${pad2(dc.S ?? 0)}`,
      };
    }
  }

  // 2) JS Date object
  if (rawVal instanceof Date && !Number.isNaN(rawVal.getTime())) {
    return {
      dia: `${pad2(rawVal.getDate())}/${pad2(rawVal.getMonth() + 1)}/${rawVal.getFullYear()}`,
      hora: `${pad2(rawVal.getHours())}:${pad2(rawVal.getMinutes())}:${pad2(rawVal.getSeconds())}`,
    };
  }

  // 3) Text parsing (handles "YYYY-MM-DD HH:MM:SS", "DD/MM/YYYY HH:MM:SS a. m.", ISO "T", etc.)
  const text = String(displayVal ?? rawVal ?? '').trim();
  if (!text) return { dia: '', hora: '' };

  let dia = '';
  let hora = '';

  const isoMatch = text.match(/\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/);
  const dmyMatch = text.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/);
  if (isoMatch) {
    dia = `${pad2(Number(isoMatch[3]))}/${pad2(Number(isoMatch[2]))}/${isoMatch[1]}`;
  } else if (dmyMatch) {
    const yr = dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3];
    dia = `${pad2(Number(dmyMatch[1]))}/${pad2(Number(dmyMatch[2]))}/${yr}`;
  }

  const timeMatch = text.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?/i);
  if (timeMatch) {
    let hh = Number(timeMatch[1]);
    const ampm = timeMatch[4].toLowerCase();
    if (ampm === 'p' && hh < 12) hh += 12;
    if (ampm === 'a' && hh === 12) hh = 0;
    hora = `${pad2(hh)}:${timeMatch[2]}:${pad2(Number(timeMatch[3] ?? 0))}`;
  } else {
    const plainTime = text.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
    if (plainTime) {
      hora = `${pad2(Number(plainTime[1]))}:${plainTime[2]}:${plainTime[3] ? pad2(Number(plainTime[3])) : '00'}`;
    }
  }

  if (!dia && !hora) {
    return { dia: text, hora: '' };
  }
  return { dia, hora };
}

function dmyStringToExcelDateSerial(dia: string): number | null {
  const m = dia.trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2999) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  const excelEpochUtc = Date.UTC(1899, 11, 30);
  const serial = Math.round((dt.getTime() - excelEpochUtc) / 86400000);
  // Excel 1900 date system includes fictitious 1900-02-29 (serial 60)
  return serial <= 60 ? serial - 1 : serial;
}

export interface ReportColumnMap {
  dia: number;
  hora: number;
  fechaHora: number;
  cliente: number;
  operacion: number;
  tracto: number;
  cisterna: number;
  operador: number;
  estado: number;
  supEscolta: number;
  curvasSolgas: number;
  referencia: number;
  ref1: number;
  ref2: number;
  cerco: number;
  velUnidad: number;
  velUnidadFallbacks: number[];
  velLimite: number;
  velLimiteFallbacks: number[];
  latitud: number;
  longitud: number;
}

function findHeaderCol(normHeaders: string[], exactFirst: string[], partialAliases: string[] = []): number {
  for (const alias of exactFirst) {
    const idx = normHeaders.findIndex((h) => h === alias);
    if (idx >= 0) return idx;
  }
  for (const alias of partialAliases) {
    const idx = normHeaders.findIndex(
      (h) => h === alias || h.startsWith(alias + ' ') || h.endsWith(' ' + alias) || h.includes(alias)
    );
    if (idx >= 0) return idx;
  }
  return -1;
}

export function resolveReportColumns(state: DatasetState): ReportColumnMap {
  const nh = state.header.map((h) => normHeader(h).replace(/\./g, ' ').replace(/\s+/g, ' ').trim());

  const dia = findHeaderCol(nh, ['dia', 'fecha', 'fecha evento', 'fecha gps', 'date']);
  const hora = findHeaderCol(nh, ['hora', 'time', 'hora evento', 'hora gps']);
  const fechaHora =
    state.idx.time >= 0
      ? state.idx.time
      : findHeaderCol(nh, ['fecha y hora', 'fecha/hora', 'fecha hora', 'fecha_hora', 'timestamp', 'datetime']);

  const cliente = findHeaderCol(nh, ['cliente', 'client', 'cuenta', 'empresa'], ['razon social']);
  const operacion = findHeaderCol(nh, ['operacion', 'operation', 'ruta', 'servicio', 'proyecto', 'flota']);

  const tractoExact = findHeaderCol(nh, ['tracto', 'tractocamion', 'tracto camion']);
  const tracto =
    tractoExact >= 0
      ? tractoExact
      : state.idx.mat >= 0
      ? state.idx.mat
      : findHeaderCol(nh, ['matricula', 'placa', 'vehiculo', 'unidad', 'patente', 'dominio', 'plate']);

  const cisterna = findHeaderCol(
    nh,
    [
      'alias',
      'cisterna',
      'semirremolque',
      'semiremolque',
      'remolque',
      'carreta',
      'tanque',
      'acoplado',
      'trailer',
    ],
    ['alias', 'cisterna']
  );
  const operador = findHeaderCol(nh, ['operador', 'conductor', 'chofer', 'driver', 'piloto'], ['conductor', 'operador']);
  const estado = findHeaderCol(nh, ['estado', 'status', 'situacion']);
  const supEscolta = findHeaderCol(
    nh,
    ['sup escolta', 'supervisor escolta', 'supervisor', 'escolta'],
    ['escolta', 'supervisor']
  );
  const curvasSolgas = findHeaderCol(nh, ['curvas solgas', 'curvas', 'geocerca', 'geofence', 'sector', 'tramo']);

  // Distinct matching for Referencia vs Ref 1 vs Ref 2 vs Cerco
  const ref1 = findHeaderCol(nh, ['ref 1', 'ref1', 'referencia 1', 'ubicacion 1']);
  const ref2 = findHeaderCol(nh, ['ref 2', 'ref2', 'referencia 2', 'ubicacion 2']);
  let cerco = -1;
  const cercoExactAliases = ['cerco', 'nombre cerco', 'nombre del cerco', 'cerco virtual', 'zona cerco'];
  for (const alias of cercoExactAliases) {
    const idx = nh.findIndex((h) => h === alias);
    if (idx >= 0) {
      cerco = idx;
      break;
    }
  }
  if (cerco < 0) {
    cerco = nh.findIndex(
      (h) =>
        h.includes('cerco') &&
        !/\b(vel|velocidad|max|maxima|maximo|lim|limite|maxspeed)\b/.test(h)
    );
  }
  let referencia = -1;
  for (let i = 0; i < nh.length; i++) {
    if (i === ref1 || i === ref2 || i === cerco) continue;
    if (
      nh[i] === 'referencia' ||
      nh[i] === 'ref' ||
      nh[i] === 'direccion' ||
      nh[i] === 'ubicacion' ||
      nh[i] === 'lugar' ||
      nh[i].startsWith('referencia ')
    ) {
      referencia = i;
      break;
    }
  }

  const velUnidadExactAliases = [
    'vel unidad',
    'velocidad unidad',
    'vel max unidad',
    'velocidad max unidad',
    'velocidad maxima unidad',
    'vel max',
    'velocidad max',
    'velocidad',
    'speed',
    'velocidad (km/h)',
    'km/h',
    'kmh',
    'vel',
  ];
  const velUnidadAll: number[] = [];
  for (const alias of velUnidadExactAliases) {
    nh.forEach((h, i) => {
      if (h === alias && !velUnidadAll.includes(i)) velUnidadAll.push(i);
    });
  }
  if (state.idx.speed >= 0 && !velUnidadAll.includes(state.idx.speed)) {
    velUnidadAll.push(state.idx.speed);
  }
  const velUnidad = velUnidadAll.length > 0 ? velUnidadAll[0] : -1;
  const velUnidadFallbacks = velUnidadAll.slice(1);

  const velLimiteExactAliases = [
    'vel max cerco',
    'vel maxima cerco',
    'velocidad maxima cerco',
    'velocidad max cerco',
    'vel max de cerco',
    'limite vel',
    'lim vel',
    'limite de vel',
    'limite de velocidad',
    'vel limite',
    'velocidad limite',
    'limite velocidad',
    'limite',
    'velocidad maxima',
    'maxspeed',
  ];
  const velLimitePartialAliases = ['max cerco', 'limite vel', 'lim vel', 'cerco vel', 'limite cerco', 'limite'];
  const velLimiteAll: number[] = [];
  for (const alias of velLimiteExactAliases) {
    nh.forEach((h, i) => {
      if (i !== cerco && h === alias && !velLimiteAll.includes(i)) velLimiteAll.push(i);
    });
  }
  for (const alias of velLimitePartialAliases) {
    nh.forEach((h, i) => {
      if (
        i !== cerco &&
        (h === alias || h.startsWith(alias + ' ') || h.endsWith(' ' + alias) || h.includes(alias)) &&
        !velLimiteAll.includes(i)
      ) {
        velLimiteAll.push(i);
      }
    });
  }
  const velLimite = velLimiteAll.length > 0 ? velLimiteAll[0] : -1;
  const velLimiteFallbacks = velLimiteAll.slice(1);

  const latitud =
    state.idx.lat >= 0
      ? state.idx.lat
      : findHeaderCol(nh, ['latitud', 'lat', 'latitude', 'coord y', 'coordenada y']);
  const longitud =
    state.idx.lon >= 0
      ? state.idx.lon
      : findHeaderCol(nh, ['longitud', 'lon', 'lng', 'long', 'longitude', 'coord x', 'coordenada x']);

  return {
    dia,
    hora,
    fechaHora,
    cliente,
    operacion,
    tracto,
    cisterna,
    operador,
    estado,
    supEscolta,
    curvasSolgas,
    referencia,
    ref1,
    ref2,
    cerco,
    velUnidad,
    velUnidadFallbacks,
    velLimite,
    velLimiteFallbacks,
    latitud,
    longitud,
  };
}

function getSourceCellVal(state: DatasetState, r: PointRow, colIdx: number): { raw: unknown; display: string } {
  if (colIdx < 0) return { raw: '', display: '' };
  const display = String(r.d[colIdx] ?? '').trim();
  if (state.ws && state.range) {
    const cell = state.ws[XLSX.utils.encode_cell({ r: r.src, c: state.range.s.c + colIdx })];
    if (cell) {
      return {
        raw: cell.v ?? display,
        display: String(cell.w ?? cell.v ?? display).trim(),
      };
    }
  }
  return { raw: r.d[colIdx] ?? '', display };
}

export function extractPlateKeys(raw: unknown): string[] {
  const s = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
  if (!s || s === '-' || s === '--') return [];

  const keys: string[] = [];
  const pushKey = (cand: string) => {
    const clean = cand.replace(/[^A-Z0-9]/g, '');
    if (clean.length >= 4 && clean.length <= 9 && /[A-Z]/.test(clean) && /\d/.test(clean)) {
      if (!keys.includes(clean)) keys.push(clean);
    }
  };

  const segments = s.split(/[/,;|()[\]\n\r]+/);
  for (const seg of segments) {
    const t = seg.trim();
    if (!t) continue;
    pushKey(t.replace(/[\s\-_.]+/g, ''));

    const hyphenMatches = t.match(/[A-Z0-9]{1,4}\s*[-–—]\s*[A-Z0-9]{2,5}/g);
    if (hyphenMatches) {
      for (const hm of hyphenMatches) pushKey(hm);
    }

    const wordTokens = t.match(/[A-Z0-9]{5,8}/g);
    if (wordTokens) {
      for (const wt of wordTokens) pushKey(wt);
    }
  }

  return keys;
}

function normHeaderClean(s: unknown): string {
  return normHeader(s).replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
}

export function parsePlateAssignmentsWorkbook(data: Uint8Array, fileName: string): PlateAssignmentDataset {
  const wb = XLSX.read(data, { type: 'array', cellNF: true });
  if (!wb.SheetNames.length) {
    throw new Error('El archivo Excel de asignación no contiene hojas.');
  }

  interface SheetHeaderCandidate {
    sheetName: string;
    ws: XLSX.WorkSheet;
    range: XLSX.Range;
    mergeMap: Map<string, XLSX.Range>;
    hdrRow: number;
    fechaCol: number;
    clienteCol: number;
    tractoCol: number;
    cisternaCol: number;
    conductorCols: number[];
    estadoCol: number;
    score: number;
  }

  const buildMergeMap = (ws: XLSX.WorkSheet): Map<string, XLSX.Range> => {
    const map = new Map<string, XLSX.Range>();
    for (const m of ws['!merges'] ?? []) {
      if (m.e.r - m.s.r > 500 || m.e.c - m.s.c > 100) continue;
      for (let r = m.s.r; r <= m.e.r; r++) {
        for (let c = m.s.c; c <= m.e.c; c++) {
          map.set(`${r},${c}`, m);
        }
      }
    }
    return map;
  };

  const readCell = (
    ws: XLSX.WorkSheet,
    mergeMap: Map<string, XLSX.Range>,
    r: number,
    c: number,
    resolveMerge = true
  ): { raw: unknown; text: string; merge?: XLSX.Range } => {
    const merge = mergeMap.get(`${r},${c}`);
    const cellTextOf = (cell: XLSX.CellObject | undefined) =>
      String(cell ? (cell.w != null ? cell.w : cell.v ?? '') : '')
        .replace(/\s+/g, ' ')
        .trim();
    let cell = ws[XLSX.utils.encode_cell({ r, c })];
    let text = cellTextOf(cell);
    if (!text && resolveMerge && merge) {
      const master = ws[XLSX.utils.encode_cell({ r: merge.s.r, c: merge.s.c })];
      if (master) {
        cell = master;
        text = cellTextOf(master);
      }
    }
    const raw = cell ? cell.v ?? '' : '';
    return { raw, text, merge };
  };

  const findExactOrAlias = (norms: string[], exact: string[], partial: string[] = []): number => {
    for (const a of exact) {
      const idx = norms.findIndex((h) => h === a);
      if (idx >= 0) return idx;
    }
    for (const a of partial) {
      const idx = norms.findIndex((h) => h === a || h.startsWith(a + ' ') || h.endsWith(' ' + a) || h.includes(a));
      if (idx >= 0) return idx;
    }
    return -1;
  };

  let best: SheetHeaderCandidate | null = null;

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    const mergeMap = buildMergeMap(ws);
    const C0 = range.s.c;
    const C1 = range.e.c;
    const maxScanR = Math.min(range.e.r, range.s.r + 300);

    for (let r = range.s.r; r <= maxScanR; r++) {
      const curTexts: string[] = [];
      const curNorms: string[] = [];
      const aboveNorms: string[] = [];

      for (let c = C0; c <= C1; c++) {
        const cur = readCell(ws, mergeMap, r, c, true);
        curTexts.push(cur.text);
        curNorms.push(normHeaderClean(cur.text));
        if (r > range.s.r) {
          const above = readCell(ws, mergeMap, r - 1, c, true);
          aboveNorms.push(normHeaderClean(above.text));
        } else {
          aboveNorms.push('');
        }
      }

      const relTracto = findExactOrAlias(
        curNorms,
        ['tracto', 'tractocamion', 'tracto camion', 'placa tracto'],
        ['placa', 'matricula', 'unidad', 'vehiculo', 'plate']
      );
      const relCisterna = findExactOrAlias(
        curNorms,
        ['cisterna', 'placa cisterna', 'semirremolque', 'semiremolque'],
        ['remolque', 'carreta', 'tanque']
      );
      if (relTracto < 0 && relCisterna < 0) continue;

      const relCliente = findExactOrAlias(curNorms, ['cliente', 'client'], ['razon social', 'empresa', 'cuenta']);
      const relFecha = findExactOrAlias(curNorms, ['fecha carga', 'fecha de carga', 'fecha', 'dia'], ['fecha carga']);

      let conductorCols: number[] = [];
      const relCondCur = findExactOrAlias(
        curNorms,
        ['conductor asignado', 'conductor', 'operador', 'chofer', 'nombre conductor', 'driver'],
        ['conductor asignado', 'conductor', 'operador']
      );
      if (relCondCur >= 0) {
        const absC = C0 + relCondCur;
        const merge = mergeMap.get(`${r},${absC}`);
        if (merge && merge.e.c > merge.s.c) {
          for (let mc = merge.s.c; mc <= merge.e.c; mc++) conductorCols.push(mc);
        } else {
          conductorCols = [absC];
        }
      } else if (r > range.s.r) {
        const relCondAbove = findExactOrAlias(
          aboveNorms,
          ['conductor asignado', 'conductor', 'operador', 'chofer', 'driver'],
          ['conductor asignado']
        );
        if (relCondAbove >= 0) {
          const absC = C0 + relCondAbove;
          const aboveMerge = mergeMap.get(`${r - 1},${absC}`);
          if (aboveMerge && aboveMerge.e.c > aboveMerge.s.c) {
            const subMatches: number[] = [];
            for (let mc = aboveMerge.s.c; mc <= aboveMerge.e.c; mc++) {
              const subN = curNorms[mc - C0] || '';
              if (/\b(nombre|nombres|apellidos|conductor|operador|chofer)\b/.test(subN)) {
                subMatches.push(mc);
              }
            }
            if (subMatches.length > 0) {
              conductorCols = subMatches;
            } else {
              for (let mc = aboveMerge.s.c; mc <= aboveMerge.e.c; mc++) conductorCols.push(mc);
            }
          } else {
            conductorCols = [absC];
          }
        }
      }

      if (relCliente < 0 && conductorCols.length === 0) continue;

      const relEstadoCur = findExactOrAlias(
        curNorms,
        ['estado', 'estado unidad', 'estado de unidad', 'estado carga', 'estado de carga'],
        ['estado unidad', 'estado carga']
      );
      let estadoCol = relEstadoCur >= 0 ? C0 + relEstadoCur : -1;
      if (estadoCol < 0 && r > range.s.r) {
        const relEstadoAbove = findExactOrAlias(
          aboveNorms,
          ['estado', 'estado unidad', 'estado de unidad', 'estado carga', 'estado de carga'],
          ['estado unidad', 'estado carga']
        );
        if (relEstadoAbove >= 0) {
          estadoCol = C0 + relEstadoAbove;
        }
      }

      const score =
        (relCliente >= 0 ? 3 : 0) +
        (relTracto >= 0 ? 3 : 0) +
        (relCisterna >= 0 ? 1 : 0) +
        (conductorCols.length > 0 ? 3 : 0) +
        (relFecha >= 0 ? 1 : 0) +
        (estadoCol >= 0 ? 1 : 0);

      if (!best || score > best.score) {
        best = {
          sheetName,
          ws,
          range,
          mergeMap,
          hdrRow: r,
          fechaCol: relFecha >= 0 ? C0 + relFecha : -1,
          clienteCol: relCliente >= 0 ? C0 + relCliente : -1,
          tractoCol: relTracto >= 0 ? C0 + relTracto : -1,
          cisternaCol: relCisterna >= 0 ? C0 + relCisterna : -1,
          conductorCols,
          estadoCol,
          score,
        };
      }
    }
  }

  if (!best) {
    throw new Error(
      'No se encontró una tabla con columnas de placa (TRACTO/CISTERNA), CLIENTE y CONDUCTOR ASIGNADO.'
    );
  }

  let formatLabel = 'Programación';
  let hasFormato1Cues = false;
  for (let r = best.range.s.r; r <= Math.min(best.hdrRow, best.range.s.r + 30); r++) {
    for (let c = best.range.s.c; c <= best.range.e.c; c++) {
      const txt = readCell(best.ws, best.mergeMap, r, c, false).text.toUpperCase();
      if (/FORMATO\s*1\b/.test(txt)) formatLabel = 'Formato 1';
      else if (/FORMATO\s*2\b/.test(txt)) formatLabel = 'Formato 2';
      if (
        txt.includes('ESTATUS UNIDADES') ||
        txt.includes('ESTATUS CONDUCTORES') ||
        txt.includes('ESTATUS SUP')
      ) {
        hasFormato1Cues = true;
      }
    }
  }
  if (formatLabel === 'Programación') {
    const metaText = `${fileName} ${best.sheetName}`.toUpperCase();
    if (/FORMATO\s*1\b/.test(metaText)) formatLabel = 'Formato 1';
    else if (/FORMATO\s*2\b/.test(metaText)) formatLabel = 'Formato 2';
    else if (hasFormato1Cues || best.hdrRow - best.range.s.r >= 8) formatLabel = 'Formato 1';
    else formatLabel = 'Formato 2';
  }

  const cleanText = (v: string): string => {
    const t = v.replace(/\s+/g, ' ').trim();
    if (!t || t === '-' || t === '--' || /^n\/?a$/i.test(t)) return '';
    return t;
  };

  const pickConductorText = (r: number): string => {
    if (!best!.conductorCols.length) return '';
    const candidates: string[] = [];
    for (const c of best!.conductorCols) {
      const val = cleanText(readCell(best!.ws, best!.mergeMap, r, c, true).text);
      if (val) candidates.push(val);
    }
    if (!candidates.length) return '';
    if (candidates.length === 1) return candidates[0];
    const nonNumeric = candidates.filter((v) => !/^\d{6,12}$/.test(v));
    if (nonNumeric.length > 0) return nonNumeric.join(' ');
    return candidates[0];
  };

  const entries: PlateAssignmentEntry[] = [];
  const byTracto: Record<string, PlateAssignmentEntry[]> = {};
  const byCisterna: Record<string, PlateAssignmentEntry[]> = {};

  for (let r = best.hdrRow + 1; r <= best.range.e.r; r++) {
    const clienteRaw = best.clienteCol >= 0 ? cleanText(readCell(best.ws, best.mergeMap, r, best.clienteCol, true).text) : '';
    const tractoRaw = best.tractoCol >= 0 ? cleanText(readCell(best.ws, best.mergeMap, r, best.tractoCol, true).text) : '';
    const cisternaRaw =
      best.cisternaCol >= 0 ? cleanText(readCell(best.ws, best.mergeMap, r, best.cisternaCol, true).text) : '';
    const conductorRaw = pickConductorText(r);

    const nTracto = normHeaderClean(tractoRaw);
    const nCliente = normHeaderClean(clienteRaw);
    if (
      (nTracto === 'tracto' && nCliente === 'cliente') ||
      /^total\b/i.test(tractoRaw) ||
      /^total\b/i.test(clienteRaw)
    ) {
      continue;
    }

    const tractoKeys = extractPlateKeys(tractoRaw);
    const cisternaKeys = extractPlateKeys(cisternaRaw);
    if (tractoKeys.length === 0 && cisternaKeys.length === 0) continue;

    const rawEstadoText =
      best.estadoCol >= 0 ? readCell(best.ws, best.mergeMap, r, best.estadoCol, true).text : '';
    const cleanedEstadoText = cleanText(rawEstadoText);
    if (!clienteRaw && !conductorRaw && !cleanedEstadoText && best.estadoCol < 0) continue;

    const estado = best.estadoCol >= 0 ? normalizeEstadoValue(rawEstadoText) : '';

    let fechaCarga = '';
    if (best.fechaCol >= 0) {
      const fCell = readCell(best.ws, best.mergeMap, r, best.fechaCol, true);
      fechaCarga = splitDateTime(fCell.raw, fCell.text).dia || fCell.text;
    }

    const entry: PlateAssignmentEntry = {
      fechaCarga,
      cliente: clienteRaw,
      tracto: tractoRaw,
      cisterna: cisternaRaw,
      conductor: conductorRaw,
      estado,
      tractoKeys,
      cisternaKeys,
    };
    entries.push(entry);

    for (const k of tractoKeys) {
      if (!byTracto[k]) byTracto[k] = [];
      byTracto[k].push(entry);
    }
    for (const k of cisternaKeys) {
      if (!byCisterna[k]) byCisterna[k] = [];
      byCisterna[k].push(entry);
    }
  }

  if (!entries.length) {
    throw new Error(
      'Se detectó el encabezado de programación, pero no se encontraron filas válidas con placa y Cliente o Conductor asignado.'
    );
  }

  return {
    fileName,
    sheetName: best.sheetName,
    formatLabel,
    hasEstadoCol: best.estadoCol >= 0,
    entries,
    byTracto,
    byCisterna,
  };
}

function normalizeEstadoValue(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || /^[-–—]+$/.test(cleaned) || /^n\/?a$/i.test(cleaned)) {
    return 'VACIO';
  }
  const norm = normHeader(cleaned).toUpperCase();
  if (norm === 'VACIA' || norm === 'VACIO') {
    return 'VACIO';
  }
  return cleaned;
}

function getRowDateDia(state: DatasetState, cols: ReportColumnMap, r: PointRow): string {
  let dia = '';
  const combinedIdx = cols.fechaHora >= 0 ? cols.fechaHora : cols.dia >= 0 ? cols.dia : -1;
  if (combinedIdx >= 0) {
    const dtCell = getSourceCellVal(state, r, combinedIdx);
    dia = splitDateTime(dtCell.raw, dtCell.display).dia;
  }
  if (!dia && cols.dia >= 0 && cols.dia !== combinedIdx) {
    const dCell = getSourceCellVal(state, r, cols.dia);
    dia = splitDateTime(dCell.raw, dCell.display).dia;
  }
  return dia;
}

function normClientKey(rawCliente: string): string {
  return rawCliente
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function resolveClientAndOperation(
  rawCliente: string,
  formatLabel?: string,
  sourceOperacion = ''
): { cliente: string; operacion: string } {
  const norm = normClientKey(rawCliente);
  if (norm === 'CORPORACIONPRIMAXSA') {
    return { cliente: 'Primax', operacion: 'GLP' };
  }
  if (norm === 'SOLGASSA') {
    return { cliente: 'Solgas', operacion: 'GLP' };
  }
  if (norm === 'TRANSPORTESAUSTRALGROUPSA') {
    return { cliente: 'Austral', operacion: 'Cargas Diversas' };
  }
  if (norm === 'ESTACIONDESERVICIOSSANJOSEESPINARCUSCOSRL') {
    const operacion =
      formatLabel === 'Formato 1'
        ? 'Industria'
        : formatLabel === 'Formato 2'
        ? 'GLP'
        : sourceOperacion;
    return { cliente: 'San Jose', operacion };
  }
  return { cliente: rawCliente, operacion: sourceOperacion };
}

export function matchPlateAssignment(
  state: DatasetState,
  cols: ReportColumnMap,
  r: PointRow,
  assignments?: PlateAssignmentDataset | null,
  knownDia?: string
): { cliente: string; operacion: string; conductor: string; estado: string; matchedPlate: string } | null {
  if (!assignments) return null;
  const tractoStr = (cols.tracto >= 0 ? getSourceCellVal(state, r, cols.tracto).display : '') || r.plate;
  const cisternaStr = cols.cisterna >= 0 ? getSourceCellVal(state, r, cols.cisterna).display : '';
  const tractoKeys = extractPlateKeys(tractoStr);
  const cisternaKeys = extractPlateKeys(cisternaStr);
  if (!tractoKeys.length && !cisternaKeys.length) return null;

  const rowDia = knownDia !== undefined ? knownDia : getRowDateDia(state, cols, r);

  const pickFromList = (list: PlateAssignmentEntry[] | undefined, key: string) => {
    if (!list || !list.length) return null;
    const dated = rowDia ? list.filter((e) => e.fechaCarga === rowDia) : [];
    const pool = dated.length > 0 ? [...dated, ...list] : list;
    let cliente = '';
    let conductor = '';
    let estado = '';
    for (const item of pool) {
      if (!cliente && item.cliente) cliente = item.cliente;
      if (!conductor && item.conductor) conductor = item.conductor;
      if (!estado && item.estado) estado = item.estado;
      if (cliente && conductor && (!assignments.hasEstadoCol || estado)) break;
    }
    if (!cliente && !conductor && !estado) return null;
    const resolved = resolveClientAndOperation(cliente, assignments.formatLabel, '');
    return {
      cliente: resolved.cliente,
      operacion: resolved.operacion,
      conductor,
      estado,
      matchedPlate: key,
    };
  };

  for (const k of tractoKeys) {
    const hit = pickFromList(assignments.byTracto[k], k);
    if (hit) return hit;
  }
  for (const k of tractoKeys) {
    const hit = pickFromList(assignments.byCisterna[k], k);
    if (hit) return hit;
  }
  for (const k of cisternaKeys) {
    const hit = pickFromList(assignments.byCisterna[k], k);
    if (hit) return hit;
  }
  for (const k of cisternaKeys) {
    const hit = pickFromList(assignments.byTracto[k], k);
    if (hit) return hit;
  }
  return null;
}

export function summarizeAssignmentMatches(
  state: DatasetState,
  assignments: PlateAssignmentDataset | null
): { matchedRows: number; totalValidRows: number; matchedPlates: number } {
  const validRows = state.rows.filter((r) => r.valid);
  if (!assignments) {
    return { matchedRows: 0, totalValidRows: validRows.length, matchedPlates: 0 };
  }
  const cols = resolveReportColumns(state);
  let matchedRows = 0;
  const plates = new Set<string>();
  for (const r of validRows) {
    const hit = matchPlateAssignment(state, cols, r, assignments);
    if (hit) {
      matchedRows++;
      plates.add(hit.matchedPlate);
    }
  }
  return {
    matchedRows,
    totalValidRows: validRows.length,
    matchedPlates: plates.size,
  };
}

export function buildReportRow(
  state: DatasetState,
  cols: ReportColumnMap,
  r: PointRow,
  assignments?: PlateAssignmentDataset | null
): (string | number)[] {
  // Date & Time separation
  let dia = '';
  let hora = '';
  const combinedIdx = cols.fechaHora >= 0 ? cols.fechaHora : cols.dia >= 0 ? cols.dia : -1;
  if (combinedIdx >= 0) {
    const dtCell = getSourceCellVal(state, r, combinedIdx);
    const parsed = splitDateTime(dtCell.raw, dtCell.display);
    dia = parsed.dia;
    hora = parsed.hora;
  }
  if (!dia && cols.dia >= 0 && cols.dia !== combinedIdx) {
    const dCell = getSourceCellVal(state, r, cols.dia);
    dia = splitDateTime(dCell.raw, dCell.display).dia || dCell.display;
  }
  if (!hora && cols.hora >= 0 && cols.hora !== combinedIdx) {
    const hCell = getSourceCellVal(state, r, cols.hora);
    hora = splitDateTime(hCell.raw, hCell.display).hora || hCell.display;
  }

  const textAt = (c: number) => (c >= 0 ? getSourceCellVal(state, r, c).display : '');
  const matched = assignments ? matchPlateAssignment(state, cols, r, assignments, dia) : null;

  const rawCliente = matched?.cliente || textAt(cols.cliente);
  const resolved = resolveClientAndOperation(rawCliente, assignments?.formatLabel, textAt(cols.operacion));
  const cliente = resolved.cliente;
  const operacion = matched?.operacion || resolved.operacion;
  const tracto = textAt(cols.tracto) || r.plate;
  const cisterna = textAt(cols.cisterna);
  const operador = matched?.conductor || textAt(cols.operador);
  const rawGpsEstado = cols.estado >= 0 ? textAt(cols.estado) : '';
  const estado = matched?.estado
    ? normalizeEstadoValue(matched.estado)
    : cols.estado >= 0
    ? normalizeEstadoValue(rawGpsEstado)
    : assignments?.hasEstadoCol
    ? 'VACIO'
    : isEffectiveInside(r)
    ? 'Dentro de carretera'
    : 'Fuera de carretera';
  const supEscolta = textAt(cols.supEscolta);
  const curvasSolgas = textAt(cols.curvasSolgas);

  // UBICACIÓN 1 & UBICACIÓN 2 from Referencia, Ref 1, Cerco and Ref 2
  const refMainVals = [textAt(cols.referencia), textAt(cols.ref1), textAt(cols.ref2)].filter(Boolean);
  const uniqueMainRefs: string[] = [];
  for (const val of refMainVals) {
    const low = val.toLowerCase();
    if (!uniqueMainRefs.some((u) => u.toLowerCase() === low)) {
      uniqueMainRefs.push(val);
    }
  }
  const cercoVal = textAt(cols.cerco);
  const ubi1Candidates = [textAt(cols.referencia), textAt(cols.ref1), cercoVal].filter(Boolean);
  let ubicacion1 = ubi1Candidates[0] || '';
  let ubicacion2 = '';
  if (!ubicacion1 && uniqueMainRefs.length > 0) {
    ubicacion1 = uniqueMainRefs[0];
  }
  const restRefs = uniqueMainRefs.filter((u) => u.toLowerCase() !== ubicacion1.toLowerCase());
  if (restRefs.length === 1) {
    ubicacion2 = restRefs[0];
  } else if (restRefs.length >= 2) {
    ubicacion2 = `${restRefs[0]} - ${restRefs[1]}`;
  }

  let velUnidad: string | number = '';
  const unitCols = [cols.velUnidad, ...cols.velUnidadFallbacks].filter((c) => c >= 0);
  for (const colIdx of unitCols) {
    const cell = getSourceCellVal(state, r, colIdx);
    const num =
      typeof cell.raw === 'number' && Number.isFinite(cell.raw)
        ? cell.raw
        : cell.display
        ? parseSpeedKmh(cell.display)
        : null;
    if (num != null) {
      velUnidad = num;
      break;
    }
    if (cell.display) {
      velUnidad = cell.display;
      break;
    }
  }
  if (velUnidad === '') {
    velUnidad = r.speedKmh != null ? r.speedKmh : r.speed || '';
  }

  let velLimite: string | number = '';
  const limitCols = [cols.velLimite, ...cols.velLimiteFallbacks].filter((c) => c >= 0);
  for (const colIdx of limitCols) {
    const cell = getSourceCellVal(state, r, colIdx);
    const num =
      typeof cell.raw === 'number' && Number.isFinite(cell.raw)
        ? cell.raw
        : cell.display
        ? parseSpeedKmh(cell.display)
        : null;
    if (num != null) {
      velLimite = num;
      break;
    }
    if (cell.display) {
      velLimite = cell.display;
      break;
    }
  }
  if (velLimite === '' && r.wayObj?.maxspeed != null) {
    velLimite = r.wayObj.maxspeed;
  }

  const coordAt = (colIdx: number, fallback: number): string | number => {
    if (colIdx >= 0) {
      const cell = getSourceCellVal(state, r, colIdx);
      if (typeof cell.raw === 'number' && Number.isFinite(cell.raw)) return cell.raw;
      if (cell.display) return cell.display;
    }
    return Number(fallback.toFixed(6));
  };

  const latitud = coordAt(cols.latitud, r.lat);
  const longitud = coordAt(cols.longitud, r.lon);
  const { df, severidad } = computeDiffAndSeverity(velUnidad, velLimite);

  return [
    dia,
    hora,
    cliente,
    operacion,
    tracto,
    cisterna,
    operador,
    estado,
    supEscolta,
    curvasSolgas,
    ubicacion1,
    ubicacion2,
    velUnidad,
    velLimite,
    df,
    severidad,
    latitud,
    longitud,
  ];
}

export interface PointPopupSummary {
  fecha: string;
  placa: string;
  alias: string;
  conductor: string;
  velocidad: string;
}

function cleanDisplayValue(v: string): string {
  const s = v.trim();
  if (!s || /^[-–—]+$/.test(s)) return '';
  return s;
}

export function getPointPopupSummary(
  state: DatasetState,
  r: PointRow,
  plateAssignments?: PlateAssignmentDataset | null,
  precomputedCols?: ReportColumnMap
): PointPopupSummary {
  const cols = precomputedCols ?? resolveReportColumns(state);

  let dia = '';
  let hora = '';
  const combinedIdx = cols.fechaHora >= 0 ? cols.fechaHora : cols.dia >= 0 ? cols.dia : -1;
  if (combinedIdx >= 0) {
    const dtCell = getSourceCellVal(state, r, combinedIdx);
    const parsed = splitDateTime(dtCell.raw, dtCell.display);
    dia = parsed.dia;
    hora = parsed.hora;
  }
  if (!dia && cols.dia >= 0 && cols.dia !== combinedIdx) {
    const dCell = getSourceCellVal(state, r, cols.dia);
    dia = splitDateTime(dCell.raw, dCell.display).dia || dCell.display;
  }
  if (!hora && cols.hora >= 0 && cols.hora !== combinedIdx) {
    const hCell = getSourceCellVal(state, r, cols.hora);
    hora = splitDateTime(hCell.raw, hCell.display).hora || hCell.display;
  }

  let fecha = cleanDisplayValue([dia, hora].filter(Boolean).join(' '));
  if (!fecha && r.timestamp) {
    const parsedTs = splitDateTime(r.timestamp, r.timestamp);
    fecha =
      cleanDisplayValue([parsedTs.dia, parsedTs.hora].filter(Boolean).join(' ')) ||
      cleanDisplayValue(r.timestamp);
  }
  if (!fecha) fecha = '—';

  const placa =
    cleanDisplayValue(cols.tracto >= 0 ? getSourceCellVal(state, r, cols.tracto).display : '') ||
    cleanDisplayValue(r.plate) ||
    '—';

  const alias =
    cleanDisplayValue(cols.cisterna >= 0 ? getSourceCellVal(state, r, cols.cisterna).display : '') ||
    '—';

  const matched = plateAssignments
    ? matchPlateAssignment(state, cols, r, plateAssignments, dia)
    : null;
  const rowConductor = cleanDisplayValue(
    cols.operador >= 0 ? getSourceCellVal(state, r, cols.operador).display : ''
  );
  const conductor = cleanDisplayValue(matched?.conductor ?? '') || rowConductor || '—';

  let velRaw = '';
  const unitCols = [cols.velUnidad, ...cols.velUnidadFallbacks].filter((c) => c >= 0);
  for (const colIdx of unitCols) {
    const cell = getSourceCellVal(state, r, colIdx);
    const num =
      typeof cell.raw === 'number' && Number.isFinite(cell.raw)
        ? cell.raw
        : cell.display
        ? parseSpeedKmh(cell.display)
        : null;
    if (num != null) {
      velRaw = `${num} km/h`;
      break;
    }
    if (cleanDisplayValue(cell.display)) {
      velRaw = cleanDisplayValue(cell.display);
      break;
    }
  }
  if (!velRaw) {
    if (r.speedKmh != null && Number.isFinite(r.speedKmh)) {
      velRaw = `${r.speedKmh} km/h`;
    } else if (cleanDisplayValue(r.speed)) {
      velRaw = cleanDisplayValue(r.speed);
    }
  }
  const velocidad = velRaw || '—';

  return { fecha, placa, alias, conductor, velocidad };
}

function getAnalysisModeLabel(state: DatasetState): string {
  if (state.mode === 'sat') return `Satelital z${state.zA}`;
  if (state.mode === 'osm') return 'Vectorial OSM';
  if (state.mode === 'esri') return `Dibujo OSM z${state.zA}`;
  return 'Doble verificación';
}

function buildDiagCols(state: DatasetState, r: PointRow): (string | number)[] {
  const isPixelMode = state.mode === 'sat' || state.mode === 'esri';
  const excessM = isPixelMode
    ? r.excess != null
      ? Number(Math.max(0, r.excess * r.mpp).toFixed(2))
      : ''
    : r.osmExcessMeters != null
    ? Number(Math.max(0, r.osmExcessMeters).toFixed(2))
    : r.excess != null
    ? Number(Math.max(0, r.excess * r.mpp).toFixed(2))
    : '';

  return [
    isEffectiveInside(r) ? 'Dentro de carretera' : 'Fuera de carretera',
    r.dist != null ? Number((r.dist * r.mpp).toFixed(2)) : '',
    excessM,
    getAnalysisModeLabel(state),
    r.wayObj?.name || r.road || '',
    r.roadType || r.wayObj?.roadType || '',
    r.roadColor || r.wayObj?.roadColor || '',
    getConfidenceLabel(r.confidence),
    r.manualOverride ? (r.manualOverride === 'in' ? 'Forzado dentro' : 'Forzado fuera') : 'Automático',
  ];
}

function escapeXmlAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getCfb(): typeof XLSX.CFB {
  const cfb = XLSX.CFB ?? (XLSX as unknown as { default?: { CFB?: typeof XLSX.CFB } }).default?.CFB;
  if (!cfb) throw new Error('CFB utility is not available in XLSX bundle');
  return cfb;
}

function injectExcelTableAndFormatting(
  rawBytes: Uint8Array,
  headers: readonly (string | number)[],
  lastRowNum: number,
  severityColLetter: string
): Uint8Array {
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();
  const CFB = getCfb();
  const cfb = CFB.read(rawBytes, { type: 'array' });

  const readXml = (entryPath: string): string | null => {
    const clean = entryPath.replace(/^\/+/, '');
    const entry = CFB.find(cfb, `/${clean}`);
    if (!entry || !entry.content) return null;
    const raw = entry.content;
    const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw as number[]);
    return decoder.decode(u8);
  };

  const writeXml = (entryPath: string, xml: string) => {
    const clean = entryPath.replace(/^\/+/, '');
    const bytes = encoder.encode(xml);
    CFB.utils.cfb_add(cfb, `/${clean}`, bytes);
  };

  const lastColLetter = XLSX.utils.encode_col(headers.length - 1);
  const tableRef = `A1:${lastColLetter}${lastRowNum}`;

  const dfTableFormula = 'Tabla1[[#This Row],[VEL. UNIDAD]]-Tabla1[[#This Row],[VEL. LIMITE]]';

  // 1) Create xl/tables/table1.xml using ECMA-376 structured reference syntax (Excel displays it as =[@[VEL. UNIDAD]]-[@[VEL. LIMITE]])
  const tableColumnsXml = headers
    .map((h, i) => {
      const name = escapeXmlAttr(String(h));
      if (i === DF_COL_IDX) {
        return `<tableColumn id="${i + 1}" name="${name}"><calculatedColumnFormula>${escapeXmlAttr(dfTableFormula)}</calculatedColumnFormula></tableColumn>`;
      }
      return `<tableColumn id="${i + 1}" name="${name}"/>`;
    })
    .join('');

  const tableXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n` +
    `<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Tabla1" displayName="Tabla1" ref="${tableRef}" totalsRowShown="0">` +
    `<autoFilter ref="${tableRef}"/>` +
    `<tableColumns count="${headers.length}">${tableColumnsXml}</tableColumns>` +
    `<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/>` +
    `</table>`;
  writeXml('xl/tables/table1.xml', tableXml);

  // 2) Link sheet1.xml -> ../tables/table1.xml via xl/worksheets/_rels/sheet1.xml.rels
  const sheetRelsPath = 'xl/worksheets/_rels/sheet1.xml.rels';
  const existingRels = readXml(sheetRelsPath);
  let tableRelId = 'rId1';
  if (existingRels) {
    const ids = Array.from(existingRels.matchAll(/Id="rId(\d+)"/g)).map((m) => Number(m[1]));
    const nextId = ids.length ? Math.max(...ids) + 1 : 1;
    tableRelId = `rId${nextId}`;
    const relTag = `<Relationship Id="${tableRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>`;
    writeXml(sheetRelsPath, existingRels.replace('</Relationships>', `${relTag}</Relationships>`));
  } else {
    const relsXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="${tableRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>` +
      `</Relationships>`;
    writeXml(sheetRelsPath, relsXml);
  }

  // 3) Register xl/tables/table1.xml in [Content_Types].xml
  const ctXml = readXml('[Content_Types].xml');
  if (ctXml && !ctXml.includes('/xl/tables/table1.xml')) {
    const overrideTag = `<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`;
    writeXml('[Content_Types].xml', ctXml.replace('</Types>', `${overrideTag}</Types>`));
  }

  // 4) Add conditional formatting dxfs and ensure built-in Fecha (*14/03/2012, numFmtId="14") cellXf exists in xl/styles.xml
  const stylesXml = readXml('xl/styles.xml');
  let hasDxfs = false;
  let dateXfIdx = 1;
  if (stylesXml) {
    let nextStylesXml = stylesXml;
    if (nextStylesXml.includes('<dxfs count="0"/>')) {
      hasDxfs = true;
      const dxfsXml =
        `<dxfs count="3">` +
        `<dxf><font><color rgb="FF000000"/></font><fill><patternFill patternType="solid"><fgColor rgb="FFFF0000"/><bgColor rgb="FFFF0000"/></patternFill></fill></dxf>` +
        `<dxf><font><color rgb="FF9C6500"/></font><fill><patternFill patternType="solid"><fgColor rgb="FFFFEB9C"/><bgColor rgb="FFFFEB9C"/></patternFill></fill></dxf>` +
        `<dxf><font><color rgb="FF006100"/></font><fill><patternFill patternType="solid"><fgColor rgb="FFC6EFCE"/><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf>` +
        `</dxfs>`;
      nextStylesXml = nextStylesXml.replace('<dxfs count="0"/>', dxfsXml);
    }

    const cellXfsMatch = nextStylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
    if (cellXfsMatch) {
      const innerXfs = cellXfsMatch[1];
      const xfNodes = innerXfs.match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g) ?? [];
      const existingDateIdx = xfNodes.findIndex((node) => /\bnumFmtId="14"/.test(node));
      if (existingDateIdx >= 0) {
        dateXfIdx = existingDateIdx;
      } else {
        dateXfIdx = xfNodes.length;
        const dateXfTag = `<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`;
        const updatedBlock = `<cellXfs count="${xfNodes.length + 1}">${innerXfs}${dateXfTag}</cellXfs>`;
        nextStylesXml = nextStylesXml.replace(cellXfsMatch[0], updatedBlock);
      }
    }
    writeXml('xl/styles.xml', nextStylesXml);
  }

  // 5) Set default Fecha format on Column A (DIA), insert <conditionalFormatting> after </sheetData>, and add <tableParts> before </worksheet> in xl/worksheets/sheet1.xml
  let sheetXml = readXml('xl/worksheets/sheet1.xml');
  if (sheetXml) {
    if (!sheetXml.includes('xmlns:r=')) {
      sheetXml = sheetXml.replace(
        '<worksheet ',
        '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
      );
    }
    // Apply built-in Fecha (numFmtId=14 -> *14/03/2012) as default column style on Column A (DIA)
    sheetXml = sheetXml.replace(/<col\b([^>]*?)\bmin="1"\s+max="(\d+)"([^>]*?)\/>/, (_full, pre, maxStr, post) => {
      const maxCol = Number(maxStr);
      const attrsA = `${pre}min="1" max="1"${post}`.replace(/\s+\bstyle="\d+"/, '');
      const colAXml = `<col${attrsA} style="${dateXfIdx}"/>`;
      if (maxCol > 1) {
        return `${colAXml}<col${pre}min="2" max="${maxCol}"${post}/>`;
      }
      return colAXml;
    });
    // Ensure all numeric data cells in Column A (A2..AN) carry the Fecha style index
    sheetXml = sheetXml.replace(/<c r="A(\d+)"([^>]*)>/g, (full, rowStr, attrs) => {
      const rowNum = Number(rowStr);
      if (rowNum < 2 || /\bt="(?:str|s|inlineStr|b|e)"/.test(attrs) || /\bs="\d+"/.test(attrs)) {
        return full;
      }
      return `<c r="A${rowStr}"${attrs} s="${dateXfIdx}">`;
    });

    if (lastRowNum >= 2 && hasDxfs) {
      const cfSqref = `${severityColLetter}2:${severityColLetter}${lastRowNum}`;
      const cfXml =
        `<conditionalFormatting sqref="${cfSqref}">` +
        `<cfRule type="cellIs" dxfId="0" priority="1" operator="equal"><formula>"Grave"</formula></cfRule>` +
        `<cfRule type="cellIs" dxfId="1" priority="2" operator="equal"><formula>"Moderado"</formula></cfRule>` +
        `<cfRule type="cellIs" dxfId="2" priority="3" operator="equal"><formula>"Leve"</formula></cfRule>` +
        `</conditionalFormatting>`;
      const sdIdx = sheetXml.lastIndexOf('</sheetData>');
      if (sdIdx >= 0) {
        sheetXml = sheetXml.slice(0, sdIdx) + `</sheetData>${cfXml}` + sheetXml.slice(sdIdx + '</sheetData>'.length);
      }
    }
    const tablePartsXml = `<tableParts count="1"><tablePart r:id="${tableRelId}"/></tableParts>`;
    const wsEndIdx = sheetXml.lastIndexOf('</worksheet>');
    if (wsEndIdx >= 0) {
      sheetXml = sheetXml.slice(0, wsEndIdx) + `${tablePartsXml}</worksheet>` + sheetXml.slice(wsEndIdx + '</worksheet>'.length);
    }
    writeXml('xl/worksheets/sheet1.xml', sheetXml);
  }

  const out = CFB.write(cfb, { fileType: 'zip', type: 'array', compression: true });
  return out instanceof Uint8Array ? out : new Uint8Array(out as number[]);
}

export function buildReportWorkbookBytes(
  state: DatasetState,
  includeDiagnostics: boolean,
  assignments?: PlateAssignmentDataset | null
): { bytes: Uint8Array; count: number; fileName: string } | null {
  const rowsToKeep = includeDiagnostics
    ? state.rows.filter((r) => r.valid)
    : state.rows.filter((r) => r.valid && isEffectiveInside(r));

  if (!rowsToKeep.length) return null;

  const cols = resolveReportColumns(state);
  const header: (string | number)[] = includeDiagnostics
    ? [...REPORT_HEADERS, ...DIAG_HEADERS]
    : [...REPORT_HEADERS];

  const velUnidadCol = XLSX.utils.encode_col(VEL_UNIDAD_COL_IDX);
  const dfCol = XLSX.utils.encode_col(DF_COL_IDX);
  const severityCol = XLSX.utils.encode_col(SEVERIDAD_COL_IDX);

  const aoa: (string | number | null | XLSX.CellObject)[][] = [header];
  let maxClienteLen = 16;
  let maxOperadorLen = 24;
  rowsToKeep.forEach((r, idx) => {
    const excelRow = idx + 2;
    const base = buildReportRow(state, cols, r, assignments);
    maxClienteLen = Math.max(maxClienteLen, String(base[2] ?? '').length + 2);
    maxOperadorLen = Math.max(maxOperadorLen, String(base[6] ?? '').length + 2);

    const rowCells: (string | number | null | XLSX.CellObject)[] = [...base];
    // Write DIA as a real numeric Excel date with built-in short date format (*14/03/2012, numFmtId=14)
    if (typeof rowCells[0] === 'string' && rowCells[0].trim()) {
      const diaSerial = dmyStringToExcelDateSerial(rowCells[0]);
      if (diaSerial != null) {
        rowCells[0] = { t: 'n', v: diaSerial, z: 'm/d/yy' };
      }
    } else if (rowCells[0] === '') {
      rowCells[0] = null;
    }
    // Leave blank numeric speed inputs as null (blank cell) so Excel subtraction does not return #VALUE!
    if (rowCells[VEL_UNIDAD_COL_IDX] === '') rowCells[VEL_UNIDAD_COL_IDX] = null;
    if (rowCells[VEL_LIMITE_COL_IDX] === '') rowCells[VEL_LIMITE_COL_IDX] = null;

    const dfCached = rowCells[DF_COL_IDX];
    const dfCell: XLSX.CellObject = {
      t: 'n',
      f: 'Tabla1[[#This Row],[VEL. UNIDAD]]-Tabla1[[#This Row],[VEL. LIMITE]]',
    };
    if (typeof dfCached === 'number' && Number.isFinite(dfCached)) {
      dfCell.v = dfCached;
    }
    rowCells[DF_COL_IDX] = dfCell;

    const sevCached = rowCells[SEVERIDAD_COL_IDX];
    const sevCell: XLSX.CellObject = {
      t: 's',
      f: `IF(${velUnidadCol}${excelRow}>70,"Grave",IF(${dfCol}${excelRow}<3,"Leve",IF(${dfCol}${excelRow}<6,"Moderado",IF(${dfCol}${excelRow}<50,"Grave"))))`,
    };
    if (typeof sevCached === 'string' && sevCached !== '') {
      sevCell.v = sevCached;
    }
    rowCells[SEVERIDAD_COL_IDX] = sevCell;

    aoa.push(includeDiagnostics ? [...rowCells, ...buildDiagCols(state, r)] : rowCells);
  });

  const outWs = XLSX.utils.aoa_to_sheet(aoa);
  const baseWidths = REPORT_COL_WIDTHS.map((col, idx) => {
    if (idx === 2) return { wch: Math.min(50, maxClienteLen) };
    if (idx === 6) return { wch: Math.min(42, maxOperadorLen) };
    return col;
  });
  outWs['!cols'] = includeDiagnostics
    ? [
        ...baseWidths,
        { wch: 20 },
        { wch: 13 },
        { wch: 15 },
        { wch: 18 },
        { wch: 26 },
        { wch: 20 },
        { wch: 14 },
        { wch: 12 },
        { wch: 16 },
      ]
    : baseWidths;

  const safeSheetName = (state.sheetName || 'Excesos').replace(/[:\\/?*[\]]/g, '_').slice(0, 31) || 'Excesos';
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, outWs, safeSheetName);
  const rawXlsx = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
  const finalBytes = injectExcelTableAndFormatting(rawXlsx, header, aoa.length, severityCol);
  const suffix = includeDiagnostics ? '_diagnostico.xlsx' : '.xlsx';
  return {
    bytes: finalBytes,
    count: rowsToKeep.length,
    fileName: state.base + suffix,
  };
}

export function exportFilteredXlsx(
  state: DatasetState,
  includeDiagnostics: boolean,
  assignments?: PlateAssignmentDataset | null
): number {
  const built = buildReportWorkbookBytes(state, includeDiagnostics, assignments);
  if (!built) return 0;

  const blob = new Blob([new Uint8Array(built.bytes)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = built.fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return built.count;
}

export function exportCsv(
  state: DatasetState,
  onlyInside: boolean,
  assignments?: PlateAssignmentDataset | null
): number {
  const rowsToKeep = state.rows.filter((r) => r.valid && (!onlyInside || isEffectiveInside(r)));
  if (!rowsToKeep.length) return 0;

  const escCsv = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const cols = resolveReportColumns(state);
  const headers = [...REPORT_HEADERS, ...DIAG_HEADERS];
  const lines = [headers.map(escCsv).join(',')];

  rowsToKeep.forEach((r) => {
    const rowVals = [...buildReportRow(state, cols, r, assignments), ...buildDiagCols(state, r)];
    lines.push(rowVals.map(escCsv).join(','));
  });

  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${state.base}${onlyInside ? '' : '_completo'}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return rowsToKeep.length;
}
