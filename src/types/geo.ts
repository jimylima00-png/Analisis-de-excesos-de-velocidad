import type * as XLSX from 'xlsx';

export type AnalysisMode = 'esri' | 'osm' | 'hybrid' | 'sat';
export type RoadGroup = 'main' | 'sec' | 'local' | 'svc';
export type ConfidenceLevel = 'alta' | 'media' | 'dudosa';
export type ManualOverride = 'in' | 'out' | null;
export type FilterStatus = 'all' | 'in' | 'out' | 'doubtful' | 'overridden';
export type MapStyle = 'sat_hybrid' | 'sat_esri' | 'osm';

export type RoadColor = 'Azul' | 'Verde' | 'Rojo' | 'Amarillo';

export interface OsmWay {
  id: number;
  pts: [number, number][];
  pp: [number, number][];
  lat: number;
  bb: [number, number, number, number];
  name: string;
  kind: string;
  grp: RoadGroup;
  half: number;
  maxspeed: number | null;
  roadColor: RoadColor | null;
  roadType: string;
  surface?: string;
  junction?: string;
  ref?: string;
}

export type RadarPattern = '3_lines' | '2_lines' | 'dashed_center' | 'osm_guide' | 'none';

export interface SatRadarInfo {
  polygon: [number, number][];
  centerlinePts: [number, number][];
  maxRadiusM: number;
  minEdgeM: number;
  crossWidthM: number;
  limitsHit: string[];
  hasCenterline: boolean;
  accepted: boolean;
  roadConfirmed?: boolean;
  pattern?: RadarPattern;
  lineCount?: number;
  lineColors?: Array<'blanca' | 'amarilla'>;
  junctionType?: 'y' | 'ovalo';
  extraPolygons?: [number, number][][];
  stepUsed?: 1 | 2 | 3;
  stepReason?: string;
  sources?: {
    google: boolean;
    esri: boolean | null;
    osm: boolean | null;
    summary: string;
  };
}

export interface PointRow {
  id: number;
  src: number;
  d: (string | number)[];
  lat: number;
  lon: number;
  valid: boolean;
  plate: string;
  speed: string;
  speedKmh: number | null;
  timestamp: string;
  x: number;
  y: number;
  mpp: number;
  R: number;
  dist: number | null;
  excess: number | null;
  half: number;
  wayId: number | null;
  wayObj: OsmWay | null;
  road: string;
  roadColor?: RoadColor | null;
  roadType?: string | null;
  inside: boolean;
  inToleranceOnly?: boolean;
  rescued: boolean;
  confidence: ConfidenceLevel;
  manualOverride: ManualOverride;
  rasterDist?: number | null;
  rasterExcessPx?: number | null;
  rasterInside?: boolean;
  osmDist?: number | null;
  osmExcessMeters?: number | null;
  osmInside?: boolean;
  satDistPx?: number | null;
  satExcessPx?: number | null;
  satInside?: boolean;
  satZoom?: number;
  satCorridorOk?: boolean;
  satRoadWidthM?: number;
  satConfidence?: ConfidenceLevel;
  satRadar?: SatRadarInfo;
}

export interface ColumnMapping {
  lat: number;
  lon: number;
  mat: number;
  speed: number;
  time: number;
}

export interface DatasetState {
  ws: XLSX.WorkSheet | null;
  range: XLSX.Range | null;
  hdr: number;
  sheetName: string;
  header: string[];
  idx: ColumnMapping;
  rows: PointRow[];
  ways: OsmWay[];
  wayIds: Record<number, number>;
  done: Record<number, boolean>;
  analyzed: boolean;
  mode: AnalysisMode;
  zA: number;
  base: string;
  removedRows: number;
  autoDetected: boolean;
  isSample?: boolean;
}

export interface TileMaskResult {
  bits?: Uint8Array;
  colorMap?: Uint8Array;
  placeholder?: boolean;
  err?: 'cors' | 'load';
}

export interface PlateAssignmentEntry {
  fechaCarga: string;
  cliente: string;
  tracto: string;
  cisterna: string;
  conductor: string;
  estado: string;
  tractoKeys: string[];
  cisternaKeys: string[];
}

export interface PlateAssignmentDataset {
  fileName: string;
  sheetName: string;
  formatLabel: string;
  hasEstadoCol?: boolean;
  entries: PlateAssignmentEntry[];
  byTracto: Record<string, PlateAssignmentEntry[]>;
  byCisterna: Record<string, PlateAssignmentEntry[]>;
}

