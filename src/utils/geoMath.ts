import type { AnalysisMode, ConfidenceLevel, PointRow } from '../types/geo';

export const ZMAX = 19;
export const ZMAX_SAT = 20;
export const MAXTOL = 60;

export function mpp(lat: number, z: number): number {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, z);
}

export function proj(lat: number, lon: number, z: number = ZMAX): [number, number] {
  const sc = 256 * Math.pow(2, z);
  const f = Math.min(Math.max(Math.sin((lat * Math.PI) / 180), -0.9999), 0.9999);
  return [((lon + 180) / 360) * sc, (0.5 - Math.log((1 + f) / (1 - f)) / (4 * Math.PI)) * sc];
}

export function isEffectiveInside(r: PointRow): boolean {
  if (!r.valid) return false;
  if (r.manualOverride === 'in') return true;
  if (r.manualOverride === 'out') return false;
  return r.inside;
}

export function classifyPoints(
  rows: PointRow[],
  tolMeters: number,
  mode: AnalysisMode,
  includeToleranceMargin: boolean = true
): void {
  const isRasterLike = mode === 'esri' || mode === 'sat';

  rows.forEach((r) => {
    r.rescued = false;
    r.inToleranceOnly = false;
    if (!r.valid) {
      r.inside = false;
      r.confidence = 'alta';
      return;
    }

    if (mode === 'sat' && r.satCorridorOk === false) {
      r.inside = false;
      r.inToleranceOnly = false;
      r.confidence = 'alta';
      return;
    }

    if (r.excess == null) {
      r.inside = false;
      r.confidence = 'alta';
      return;
    }

    const halfPxSlack = isRasterLike ? 0.5 : 0;
    const excessMeters = !isRasterLike && r.osmExcessMeters != null ? r.osmExcessMeters : r.excess * r.mpp;
    const coreInside = isRasterLike ? r.excess <= halfPxSlack : excessMeters <= 0;

    if (coreInside) {
      r.inside = true;
      r.inToleranceOnly = false;
      r.confidence = mode === 'sat' && r.satConfidence ? r.satConfidence : 'alta';
    } else if (tolMeters > 0 && (isRasterLike ? r.excess <= tolMeters / r.mpp + halfPxSlack : excessMeters <= tolMeters)) {
      r.inToleranceOnly = true;
      r.inside = includeToleranceMargin;
      r.confidence = 'dudosa';
    } else {
      r.inside = false;
      r.inToleranceOnly = false;
      r.confidence =
        mode === 'sat' && r.satConfidence
          ? r.satConfidence
          : excessMeters <= tolMeters + 3
          ? 'dudosa'
          : 'alta';
    }
  });

  if (mode === 'hybrid') {
    rows.forEach((r) => {
      if (!r.valid) return;
      if (r.rasterInside !== undefined && r.osmInside !== undefined) {
        if (r.rasterInside && r.osmInside) {
          r.inside = true;
          r.confidence = r.inToleranceOnly ? 'dudosa' : 'alta';
        } else if (!r.rasterInside && !r.osmInside) {
          r.inside = false;
          r.confidence = 'alta';
        } else {
          const osmEx = r.osmExcessMeters;
          if (r.rasterInside && osmEx != null && osmEx <= tolMeters + 2.0) {
            r.inToleranceOnly = osmEx > 0;
            r.inside = osmEx <= 0 ? true : includeToleranceMargin;
            r.confidence = osmEx <= 0 ? 'media' : 'dudosa';
          } else if (osmEx == null || osmEx > tolMeters + 10) {
            r.inside = false;
            r.confidence = 'dudosa';
          } else {
            r.inside = r.osmInside;
            r.confidence = 'dudosa';
          }
        }
      }
    });
  }
}

export function getConfidenceLabel(c: ConfidenceLevel): string {
  if (c === 'alta') return 'Alta';
  if (c === 'media') return 'Media';
  return 'Dudosa';
}
