/**
 * Parámetros geométricos de carreteras del Perú calibrados a partir de:
 *  1) Imagen de referencia satelital `image_fe20bea3.png` (Panamericana Sur PE-1S, z20, ~7.02 px/m)
 *  2) Manual de Carreteras: Diseño Geométrico DG-2018 y Clasificador de Rutas SINAC (MTC Perú)
 *
 * Todos los semianchos representan la distancia perpendicular desde el punto/línea media
 * (eje central de la calzada donde cae la gota) hacia los extremos inferior y superior.
 */

export interface PeruReferenceMeasurement {
  referenceImage: string;
  roadName: string;
  zoom: number;
  scalePxPerMeter: number;
  metersPerPx: number;
  pinOffsetFromCenterPx: number;
  pinOffsetFromCenterM: number;
  /** Puntos amarillos dibujados por el radar (medio -> extremo inferior / extremo superior) */
  dotsCenterToLowerPx: number;
  dotsCenterToLowerM: number;
  dotsCenterToUpperPx: number;
  dotsCenterToUpperM: number;
  dotsTotalSpanPx: number;
  dotsTotalSpanM: number;
  /** Borde real de calzada asfaltada / polígono verde del radar en la imagen */
  carriagewayCenterToLowerPx: number;
  carriagewayCenterToLowerM: number;
  carriagewayCenterToUpperPx: number;
  carriagewayCenterToUpperM: number;
  carriagewayTotalWidthPx: number;
  carriagewayTotalWidthM: number;
}

export const PERU_REFERENCE_MEASUREMENT: PeruReferenceMeasurement = {
  referenceImage: 'image_fe20bea3.png',
  roadName: 'Panamericana Sur (PE-1S)',
  zoom: 20,
  scalePxPerMeter: 7.02,
  metersPerPx: 0.1424,
  pinOffsetFromCenterPx: 0.54,
  pinOffsetFromCenterM: 0.08,
  dotsCenterToLowerPx: 13.75,
  dotsCenterToLowerM: 1.96,
  dotsCenterToUpperPx: 24.51,
  dotsCenterToUpperM: 3.49,
  dotsTotalSpanPx: 38.26,
  dotsTotalSpanM: 5.45,
  carriagewayCenterToLowerPx: 22.0,
  carriagewayCenterToLowerM: 3.13,
  carriagewayCenterToUpperPx: 24.0,
  carriagewayCenterToUpperM: 3.42,
  carriagewayTotalWidthPx: 46.5,
  carriagewayTotalWidthM: 6.62,
};

/** Latitudes representativas del Perú: extremo norte (-0.04°), centro/Lima (-12.05°), sur/referencia PE-1S (-15.50°), extremo sur (-18.35°) */
export const PERU_AVG_LAT = -12.05;
export const PERU_REF_LAT = -15.5;

export function metersToPeruSatPx(meters: number, z: number = 20, lat: number = PERU_REF_LAT): number {
  const mPerPx = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, z);
  return Number((meters / mPerPx).toFixed(2));
}

export interface PeruRoadGeometrySpec {
  kind: string;
  mtcClass: string;
  networkLevel: 'Red Vial Nacional' | 'Red Vial Departamental' | 'Red Vial Vecinal' | 'Vía Urbana / Local' | 'Acceso / Trocha';
  typicalLanes: number;
  laneWidthM: number;
  shoulderEachSideM: number;
  /** Distancia estándar punto medio -> extremo inferior/superior (solo calzada pintada, sin bermas) */
  centerToEdgeM: number;
  /** Distancia punto medio -> extremo inferior/superior incluyendo berma lateral (operación radar/OSM) */
  centerToEdgeWithShoulderM: number;
  /** Ancho mínimo y máximo esperados de calzada pavimentada (m) según variabilidad costa/sierra/selva */
  minCarriagewayM: number;
  maxCarriagewayM: number;
  /** Ancho total de calzada (extremo inferior <-> extremo superior) */
  totalCarriagewayM: number;
  /** Ancho total de plataforma pavimentada con bermas */
  totalPlatformM: number;
  /** Equivalente en píxeles a z20 (escala de referencia ~7.02 px/m en Perú sur / ~6.85 px/m centro) */
  centerToEdgePxZ20: number;
  centerToEdgeWithShoulderPxZ20: number;
  /** Equivalente en píxeles a z19 */
  centerToEdgePxZ19: number;
  centerToEdgeWithShoulderPxZ19: number;
  examplesPeru: string;
}

export function isConcreteSurface(surface?: string): boolean {
  if (!surface) return false;
  return /concrete|cement|paving_stones|sett|cobblestone/i.test(surface);
}

export function isUnpavedSurface(surface?: string): boolean {
  if (!surface) return false;
  return /unpaved|gravel|fine_gravel|compacted|dirt|earth|ground|sand|mud|grass|rock|pebblestone/i.test(surface);
}

function buildSpec(
  kind: string,
  mtcClass: string,
  networkLevel: PeruRoadGeometrySpec['networkLevel'],
  typicalLanes: number,
  laneWidthM: number,
  shoulderEachSideM: number,
  centerToEdgeWithShoulderM: number,
  examplesPeru: string
): PeruRoadGeometrySpec {
  const centerToEdgeM = Number(((typicalLanes * laneWidthM) / 2).toFixed(2));
  const totalCarriagewayM = Number((centerToEdgeM * 2).toFixed(2));
  const totalPlatformM = Number((centerToEdgeWithShoulderM * 2).toFixed(2));
  const minCarriagewayM = Number(Math.max(2.6, totalCarriagewayM * 0.78).toFixed(2));
  const maxCarriagewayM = Number(Math.min(16.0, totalPlatformM * 1.18).toFixed(2));
  return {
    kind,
    mtcClass,
    networkLevel,
    typicalLanes,
    laneWidthM,
    shoulderEachSideM,
    centerToEdgeM,
    centerToEdgeWithShoulderM,
    minCarriagewayM,
    maxCarriagewayM,
    totalCarriagewayM,
    totalPlatformM,
    centerToEdgePxZ20: metersToPeruSatPx(centerToEdgeM, 20, PERU_REF_LAT),
    centerToEdgeWithShoulderPxZ20: metersToPeruSatPx(centerToEdgeWithShoulderM, 20, PERU_REF_LAT),
    centerToEdgePxZ19: metersToPeruSatPx(centerToEdgeM, 19, PERU_REF_LAT),
    centerToEdgeWithShoulderPxZ19: metersToPeruSatPx(centerToEdgeWithShoulderM, 19, PERU_REF_LAT),
    examplesPeru,
  };
}

/**
 * Catálogo completo de carreteras del Perú siguiendo el parámetro de distancia
 * desde el punto medio hasta sus extremos (inferior y superior).
 */
export const PERU_ROAD_CATALOG: Record<string, PeruRoadGeometrySpec> = {
  motorway: buildSpec(
    'motorway',
    'Autopista de Primera / Segunda Clase (DG-2018)',
    'Red Vial Nacional',
    2,
    3.6,
    2.4,
    6.0,
    'Panamericana Sur/Norte (tramos duplicados), Vía Expresa, Costa Verde, Ramiro Prialé'
  ),
  motorway_link: buildSpec(
    'motorway_link',
    'Ramal / Intercambio Vial de Autopista',
    'Red Vial Nacional',
    1,
    5.0,
    1.5,
    4.0,
    'Trébol de Javier Prado, Óvalo Santa Anita, accesos a Panamericana'
  ),
  trunk: buildSpec(
    'trunk',
    'Carretera Troncal Nacional de 1ra Clase (Ref. PE-1S)',
    'Red Vial Nacional',
    2,
    3.5,
    1.7,
    5.2,
    'Panamericana Sur (PE-1S), Panamericana Norte (PE-1N), Carretera Central (PE-22), Interoceánica (PE-34A)'
  ),
  trunk_link: buildSpec(
    'trunk_link',
    'Enlace / Desvío de Carretera Troncal',
    'Red Vial Nacional',
    2,
    3.3,
    0.7,
    4.0,
    'Desvíos y enlaces en rutas nacionales PE-*'
  ),
  primary: buildSpec(
    'primary',
    'Carretera Primaria Nacional de 2da–3ra Clase',
    'Red Vial Nacional',
    2,
    3.3,
    1.5,
    4.8,
    'Rutas transversales de sierra/selva (PE-20A, PE-24, PE-28B, PE-3N/3S)'
  ),
  primary_link: buildSpec(
    'primary_link',
    'Enlace de Carretera Primaria',
    'Red Vial Nacional',
    2,
    3.3,
    0.5,
    3.8,
    'Accesos y empalmes de vías primarias nacionales'
  ),
  secondary: buildSpec(
    'secondary',
    'Carretera Secundaria (Red Departamental / Regional)',
    'Red Vial Departamental',
    2,
    3.3,
    0.9,
    4.2,
    'Rutas departamentales (LM-*, AR-*, CU-*, PI-*, LI-*, JU-*)'
  ),
  secondary_link: buildSpec(
    'secondary_link',
    'Enlace de Carretera Secundaria',
    'Red Vial Departamental',
    2,
    3.0,
    0.5,
    3.5,
    'Empalmes de carreteras departamentales'
  ),
  tertiary: buildSpec(
    'tertiary',
    'Carretera Terciaria (Colectora Vecinal / Provincial)',
    'Red Vial Vecinal',
    2,
    3.0,
    0.8,
    3.8,
    'Vías colectoras distritales y provinciales asfaltadas o afirmadas'
  ),
  tertiary_link: buildSpec(
    'tertiary_link',
    'Enlace de Carretera Terciaria',
    'Red Vial Vecinal',
    2,
    3.0,
    0.5,
    3.5,
    'Empalmes de carreteras vecinales principales'
  ),
  unclassified: buildSpec(
    'unclassified',
    'Camino Vecinal / Vía Local Pavimentada o Afirmada',
    'Red Vial Vecinal',
    2,
    3.0,
    0.5,
    3.5,
    'Caminos vecinales rurales y vías locales sin jerarquía principal'
  ),
  residential: buildSpec(
    'residential',
    'Vía Urbana / Calle Residencial',
    'Vía Urbana / Local',
    2,
    3.0,
    0.5,
    3.5,
    'Calles y jirones urbanos en Lima y capitales de provincia'
  ),
  living_street: buildSpec(
    'living_street',
    'Pasaje / Vía Urbana de Tránsito Calmado',
    'Vía Urbana / Local',
    1,
    4.5,
    0.75,
    3.0,
    'Pasajes peatonales-vehiculares y zonas residenciales'
  ),
  road: buildSpec(
    'road',
    'Vía sin Clasificación Específica',
    'Vía Urbana / Local',
    2,
    3.0,
    0.5,
    3.5,
    'Tramos viales sin etiqueta de clase definida'
  ),
  service: buildSpec(
    'service',
    'Vía de Servicio / Auxiliar / Acceso Lateral',
    'Acceso / Trocha',
    1,
    3.5,
    0.75,
    2.5,
    'Vías auxiliares laterales, ingresos a peajes y estaciones'
  ),
  track: buildSpec(
    'track',
    'Trocha Carrozable (Red Vecinal No Pavimentada)',
    'Acceso / Trocha',
    1,
    3.5,
    0.25,
    2.0,
    'Trochas carrozables rurales en costa, sierra y selva'
  ),
};

/** Tabla rápida semiancho (m) por etiqueta OSM `highway` usada por el motor vectorial/guía OSM */
export const PERU_HALF_WIDTH_DEFAULTS: Record<string, number> = Object.fromEntries(
  Object.entries(PERU_ROAD_CATALOG).map(([k, spec]) => [k, spec.centerToEdgeWithShoulderM])
);

/**
 * Calcula la distancia esperada (m y px) desde el punto medio hasta cada extremo
 * para cualquier carretera del Perú usando las etiquetas OSM disponibles.
 */
export function getPeruRoadCenterToEdgeM(
  kind: string,
  tags?: Record<string, string>,
  includeShoulder: boolean = true
): number {
  const spec = PERU_ROAD_CATALOG[kind] ?? PERU_ROAD_CATALOG.unclassified;
  if (tags) {
    const w = parseFloat(String(tags.width || '').replace(',', '.'));
    if (Number.isFinite(w) && w > 0 && w < 60) {
      return Math.min(w / 2, 12);
    }
    const lanes = parseInt(tags.lanes || '', 10);
    if (Number.isFinite(lanes) && lanes > 0 && lanes < 12) {
      const laneW = spec.laneWidthM || 3.5;
      const byLanes = (lanes * laneW) / 2;
      if (includeShoulder && lanes >= 2 && (kind === 'trunk' || kind === 'motorway' || kind === 'primary')) {
        return Math.max(byLanes, 4.3);
      }
      return byLanes;
    }
    if (tags.oneway === 'yes' && (kind === 'primary' || kind === 'secondary' || kind === 'trunk')) {
      const base = includeShoulder ? spec.centerToEdgeWithShoulderM : spec.centerToEdgeM;
      return Number((base * 0.85).toFixed(2));
    }
  }
  return includeShoulder ? spec.centerToEdgeWithShoulderM : spec.centerToEdgeM;
}

export interface PeruRoadGeometrySplit {
  carriagewayHalfM: number;
  platformHalfM: number;
  carriagewayTotalM: number;
  platformTotalM: number;
}

/**
 * Devuelve por separado el semiancho/ancho total de la calzada pintada (sin berma)
 * y de la plataforma completa (con berma lateral) para el tipo de vía dado.
 */
export function getPeruRoadGeometrySplit(
  kind: string,
  tags?: Record<string, string>
): PeruRoadGeometrySplit {
  const carriagewayHalfM = getPeruRoadCenterToEdgeM(kind, tags, false);
  const platformHalfM = getPeruRoadCenterToEdgeM(kind, tags, true);
  return {
    carriagewayHalfM,
    platformHalfM,
    carriagewayTotalM: Number((carriagewayHalfM * 2).toFixed(2)),
    platformTotalM: Number((platformHalfM * 2).toFixed(2)),
  };
}
