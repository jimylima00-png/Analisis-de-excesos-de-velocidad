/**
 * Tolerancia de luminancia 1S — módulo aparte.
 *
 * Contexto: en tramos de la Panamericana Sur (1S) el asfalto real es oscuro
 * (luminancia p50 ≈ 70-82, p10 ≈ 57, p90 ≈ 99-112) y el terreno aledaño puede
 * ser de luminancia similar, por lo que los detectores de banda del motor
 * principal (Paso 1/Paso 2) pueden anclarse en el hombro claro adyacente
 * (luminancia ≈ 140-160, todavía por debajo de ASPHALT_MAX_LUM) y la gota
 * queda "fuera de carretera" aunque esté sobre asfalto. Punto de referencia:
 * -16.182022095, -73.750938416 (gotero rojo de la captura
 * `public/assets/aistudio/road1s_edge_point.png`).
 *
 * Este módulo NO modifica umbrales globales ni lógica del motor principal.
 * Se invoca únicamente como último recurso, cuando el punto ya fue
 * rechazado, y su decisión se aplica de forma aislada:
 *   · la gota debe estar claramente desplazada de la banda confirmada
 *     (exceso ≥ 3 m: la banda detectada NO es la que contiene la gota);
 *   · si hay vía OSM emparejada, debe ser 1S (nombre/ref Panamericana Sur) y
 *     la gota debe estar claramente dentro de su semiancho (margen 1.5 m);
 *   · la gota debe apoyar mayoritariamente sobre asfalto oscuro (ventana de
 *     luminancia [40, 100], excluyendo vegetación y agua);
 *   · los píxeles que unen la gota con la banda vial confirmada deben ser
 *     asfalto oscuro continuo (el hombro claro, una berma o una zanja lo
 *     rompen);
 *   · se escanea la meseta de asfalto contigua a la gota para reconstruir el
 *     polígono de respaldo.
 *
 * Toda la toma de muestras se inyecta (`sampleAt`), por lo que el módulo es
 * puro y testeable sin teselas reales.
 */

export const LIMITS_HIT_LABEL = 'Tolerancia luminancia 1S · gota sobre asfalto oscuro contiguo a la vía';

/** Identidad 1S: nombre Panamericana Sur o ref/ruta 1S, 1SF, PE-1S… */
export const ONE_S_ROAD_NAME_RE = /panamericana sur|(^|[^0-9a-z])1s[a-z]?([^0-9a-z]|$)/i;

/** Ventana de luminancia del asfalto oscuro (tramo de referencia: puente p50 70 · p90 99; asfalto fresco p90 112). */
export const TIP_LUM_MIN = 40;
export const TIP_LUM_MAX = 100;
/** Fracción mínima de píxeles de asfalto oscuro en el disco de la gota. */
export const TIP_ASPHALT_MIN_FRAC = 0.75;
/** Mínimo desplazamiento de la gota respecto de la banda detectada (m). */
export const MIN_EXCESS_M = 3;
/** Exceso máximo rescatable: la banda debe quedar dentro del horizonte del radar (m). */
export const MAX_EXCESS_M = 12;
/** Ventana de luminancia del puente gota→banda (asfalto oscuro continuo). */
export const BRIDGE_LUM_MIN = 40;
export const BRIDGE_LUM_MAX = 100;
export const BRIDGE_MIN_FRAC = 0.7;
export const BRIDGE_STEP_M = 0.4;
/** Disco de muestreo alrededor de la gota. */
export const TIP_SAMPLE_RADIUS_M = 1.6;
/** Meseta de asfalto: se detiene tras 3 muestres > BRIDGE_LUM_MAX o al tope. */
export const PLATEAU_MAX_M = 12;
export const PLATEAU_STEP_M = 0.4;
export const PLATEAU_STOP_RUN = 3;
export const PLATEAU_MIN_WIDTH_M = 2;
/** Margen exigido dentro del semiancho OSM cuando hay guía (excluye gotas en el borde/banquina). */
export const OSM_EDGE_MARGIN_M = 1.5;

export interface OneSLuminanceContext {
  /** Muestreador en metros, desplazamiento desde la gota a lo largo del eje perpendicular a la banda (u) y su paralelo (v). */
  sampleAt(uM: number, vM: number): [number, number, number] | null;
  /** Píxel a excluir del recuento (vegetación, agua, etc.). */
  isNoise(r: number, g: number, b: number): boolean;
  /** Eje unitario PERPENDICULAR a la banda confirmada (espacio de píxeles de tesela; signo arbitrario). */
  bandAxis: { ux: number; uy: number };
  /** Lado de la banda respecto de la gota (+1/-1 en el marco de bandAxis). */
  bandSide: 1 | -1;
  /** Distancia gota→borde de la banda confirmada, en metros. */
  excessM: number;
  /** Nombre de la vía OSM emparejada, o null si no hay guía (modo independiente). */
  wayName: string | null;
  /** Distancia de la gota al eje OSM y semiancho de la vía (si hay guía). */
  osmDistM: number | null;
  osmHalfM: number | null;
}

export interface OneSLuminanceRescue {
  /** Meseta de asfalto contigua: límites en metros relativos a la gota, en el marco de bandAxis. */
  plateauLeftU: number;
  plateauRightU: number;
  /** Diagnóstico: fracción de asfalto oscuro en el disco de la gota. */
  tipAsphaltFrac: number;
  /** Diagnóstico: fracción de asfalto oscuro en el puente gota→banda. */
  bridgeAsphaltFrac: number;
}

function luminance(rgb: [number, number, number]): number {
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
}

function isTipAsphaltLum(lum: number): boolean {
  return lum >= TIP_LUM_MIN && lum <= TIP_LUM_MAX;
}

function isBridgeAsphaltLum(lum: number): boolean {
  return lum >= BRIDGE_LUM_MIN && lum <= BRIDGE_LUM_MAX;
}

/**
 * Evalúa el rescate de tolerancia de luminancia 1S.
 * Devuelve la meseta detectada, o null si no se cumplen las condiciones
 * (la gota sigue rechazada y no se toca nada).
 */
export function evaluateOneSLuminanceRescue(ctx: OneSLuminanceContext): OneSLuminanceRescue | null {
  // 1) Exceso mínimo: si la gota rozaba la banda (exceso < 3 m), la banda
  //    detectada sí es la que la contiene y el rechazo es de borde real.
  if (ctx.excessM < MIN_EXCESS_M || ctx.excessM > MAX_EXCESS_M) {
    return null;
  }

  // 2) Identidad: con guía OSM debe tratarse de una vía 1S y la gota debe
  //    estar claramente dentro del semiancho (no en la banquina ni fuera).
  if (ctx.wayName !== null) {
    if (!ONE_S_ROAD_NAME_RE.test(ctx.wayName)) {
      return null;
    }
    if (ctx.osmDistM == null || ctx.osmHalfM == null) {
      return null;
    }
    if (ctx.osmDistM > ctx.osmHalfM - OSM_EDGE_MARGIN_M) {
      return null;
    }
  }

  // 3) Gota: debe apoyar mayoritariamente sobre asfalto oscuro.
  const step = 0.55;
  let tipTotal = 0;
  let tipAsphalt = 0;
  for (let du = -TIP_SAMPLE_RADIUS_M; du <= TIP_SAMPLE_RADIUS_M + 1e-9; du += step) {
    for (let dv = -TIP_SAMPLE_RADIUS_M; dv <= TIP_SAMPLE_RADIUS_M + 1e-9; dv += step) {
      if (du * du + dv * dv > TIP_SAMPLE_RADIUS_M * TIP_SAMPLE_RADIUS_M) continue;
      const rgb = ctx.sampleAt(du, dv);
      if (!rgb) continue;
      if (ctx.isNoise(rgb[0], rgb[1], rgb[2])) continue;
      tipTotal++;
      if (isTipAsphaltLum(luminance(rgb))) tipAsphalt++;
    }
  }
  if (tipTotal < 16) return null;
  const tipAsphaltFrac = tipAsphalt / tipTotal;
  if (tipAsphaltFrac < TIP_ASPHALT_MIN_FRAC) return null;

  // 4) Puente gota→banda: los píxeles intermedios deben ser asfalto oscuro
  //    continuo. Un hombro claro, una berma o una zanja lo rompen.
  const bridgeEnd = Math.min(ctx.excessM, MAX_EXCESS_M);
  if (bridgeEnd <= BRIDGE_STEP_M) return null;
  let bridgeTotal = 0;
  let bridgeAsphalt = 0;
  for (let t = BRIDGE_STEP_M; t <= bridgeEnd + 1e-9; t += BRIDGE_STEP_M) {
    const rgb = ctx.sampleAt(ctx.bandSide * t, 0);
    if (!rgb) continue;
    bridgeTotal++;
    if (!ctx.isNoise(rgb[0], rgb[1], rgb[2]) && isBridgeAsphaltLum(luminance(rgb))) bridgeAsphalt++;
  }
  if (bridgeTotal < 3) return null;
  const bridgeAsphaltFrac = bridgeAsphalt / bridgeTotal;
  if (bridgeAsphaltFrac < BRIDGE_MIN_FRAC) return null;

  // 5) Meseta contigua: se escanea desde la gota en ambos sentidos del eje
  //    (u>0 y u<0 en el marco de bandAxis) hasta tropezar con material no
  //    asfáltico (o el tope de 12 m). El lado de la banda solo importa en el
  //    puente del paso 4.
  const scanAxis = (dir: 1 | -1): number => {
    let lastGood = 0;
    let stopRun = 0;
    for (let t = PLATEAU_STEP_M; t <= PLATEAU_MAX_M + 1e-9; t += PLATEAU_STEP_M) {
      const rgb = ctx.sampleAt(dir * t, 0);
      if (!rgb) break;
      const noisy = ctx.isNoise(rgb[0], rgb[1], rgb[2]);
      if (!noisy && luminance(rgb) <= BRIDGE_LUM_MAX) {
        lastGood = t;
        stopRun = 0;
      } else if (++stopRun >= PLATEAU_STOP_RUN) {
        break;
      }
    }
    return lastGood;
  };
  const plateauRightU = scanAxis(1);
  const plateauLeftU = -scanAxis(-1);
  if (plateauRightU <= 0 && plateauLeftU >= 0) return null;
  if (plateauRightU - plateauLeftU < PLATEAU_MIN_WIDTH_M) return null;

  return {
    plateauLeftU: Math.max(plateauLeftU, -PLATEAU_MAX_M),
    plateauRightU: Math.min(plateauRightU, PLATEAU_MAX_M),
    tipAsphaltFrac,
    bridgeAsphaltFrac,
  };
}
