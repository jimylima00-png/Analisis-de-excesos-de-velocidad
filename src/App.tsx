import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Upload,
  Download,
  RefreshCw,
  Columns,
  Sun,
  Moon,
  FileSpreadsheet,
  AlertCircle,
  CheckCircle2,
  Info,
  RotateCcw,
  Users,
  X,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type {
  AnalysisMode,
  ColumnMapping,
  DatasetState,
  FilterStatus,
  ManualOverride,
  MapStyle,
  PlateAssignmentDataset,
  RoadColor,
  RoadGroup,
} from './types/geo';
import { classifyPoints, isEffectiveInside, mpp, ZMAX } from './utils/geoMath';
import {
  exportCsv,
  exportFilteredXlsx,
  parsePlateAssignmentsWorkbook,
  parseWorkbook,
  summarizeAssignmentMatches,
} from './utils/excel';
import { clearRasterCache, runRasterAnalysis } from './utils/rasterAnalysis';
import { computeOsmDistances, runOsmAnalysis } from './utils/overpassAnalysis';
import { clearSatelliteCache, recomputeSatWithCorridor, runSatelliteAnalysis } from './utils/satelliteAnalysis';
import { createSampleDataset } from './data/samplePoints';
import { MapPanel } from './components/MapPanel';
import { DataTablePanel } from './components/DataTablePanel';
import { ColumnMapperModal } from './components/ColumnMapperModal';
import { DailyReportPromptModal } from './components/DailyReportPromptModal';

interface StatusNotice {
  type: 'info' | 'ok' | 'err';
  text: string;
}

export default function App() {
  const [dark, setDark] = useState(false);
  const [skipRows, setSkipRows] = useState(3);
  const [rawFile, setRawFile] = useState<{ data: Uint8Array; name: string } | null>(null);
  const [dataset, setDataset] = useState<DatasetState | null>(null);
  const [notice, setNotice] = useState<StatusNotice | null>(null);
  const [downloadingAsset, setDownloadingAsset] = useState<'html' | 'docx' | null>(null);

  const [mode, setMode] = useState<AnalysisMode>('sat');
  const [mapStyle, setMapStyle] = useState<MapStyle>('sat_hybrid');
  const [tolMeters, setTolMeters] = useState(0);
  const [includeTolInInside, setIncludeTolInInside] = useState(false);
  const [filterStatus, setFilterStatus] = useState<FilterStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showRoads, setShowRoads] = useState(true);
  const [showMask, setShowMask] = useState(true);
  const [showLabels, setShowLabels] = useState(false);
  const [clusterPoints, setClusterPoints] = useState(true);
  const [enabledGroups, setEnabledGroups] = useState<Record<RoadGroup, boolean>>({
    main: true,
    sec: false,
    local: false,
    svc: false,
  });
  const [enabledColors, setEnabledColors] = useState<Record<RoadColor, boolean>>({
    Azul: true,
    Verde: true,
    Rojo: true,
    Amarillo: true,
  });

  const [analyzing, setAnalyzing] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressMsg, setProgressMsg] = useState('');
  const [selectedPointId, setSelectedPointId] = useState<number | null>(null);
  const [selectedPlate, setSelectedPlate] = useState<string>('');
  const [selectedRoadColor, setSelectedRoadColor] = useState<string>('');
  const [minSpeedKmh, setMinSpeedKmh] = useState<number>(0);
  const [showTrajectory, setShowTrajectory] = useState<boolean>(false);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [showMapper, setShowMapper] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [plateAssignments, setPlateAssignments] = useState<PlateAssignmentDataset | null>(null);
  const [pendingGpsUpload, setPendingGpsUpload] = useState<{ data: Uint8Array; name: string } | null>(null);
  const [dailyReportPromptError, setDailyReportPromptError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const assignmentInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  const runAnalysis = useCallback(
    async (
      targetState: DatasetState,
      targetMode: AnalysisMode,
      groups: Record<RoadGroup, boolean>,
      tol: number,
      colors: Record<RoadColor, boolean>,
      includeTol: boolean
    ) => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
      const ctl = new AbortController();
      abortRef.current = ctl;

      setAnalyzing(true);
      setProgressPct(2);
      setProgressMsg('Preparando análisis…');

      const next: DatasetState = {
        ...targetState,
        rows: targetState.rows.map((r) => ({ ...r })),
        analyzed: false,
        mode: targetMode,
      };
      setDataset(next);

      try {
        if (targetMode === 'sat') {
          const { usedZoom } = await runSatelliteAnalysis(
            next,
            groups,
            colors,
            (pct, msg) => {
              setProgressPct(pct);
              setProgressMsg(msg);
            },
            ctl.signal
          );
          next.zA = usedZoom;
          classifyPoints(next.rows, tol, 'sat', includeTol);
        } else if (targetMode === 'esri') {
          const { usedZoom } = await runRasterAnalysis(
            next.rows,
            (pct, msg) => {
              setProgressPct(pct);
              setProgressMsg(msg);
            },
            ctl.signal
          );
          next.zA = usedZoom;
          classifyPoints(next.rows, tol, 'esri', includeTol);
        } else if (targetMode === 'osm') {
          await runOsmAnalysis(
            next,
            groups,
            (pct, msg) => {
              setProgressPct(pct);
              setProgressMsg(msg);
            },
            ctl.signal,
            colors
          );
          next.zA = ZMAX;
          classifyPoints(next.rows, tol, 'osm', includeTol);
        } else {
          // Hybrid: run Raster + OSM and compare
          const { usedZoom } = await runRasterAnalysis(
            next.rows,
            (pct, msg) => {
              setProgressPct(Math.round(pct * 0.45));
              setProgressMsg(`[1/2 Mapa] ${msg}`);
            },
            ctl.signal
          );
          next.zA = usedZoom;
          classifyPoints(next.rows, tol, 'esri', includeTol);
          next.rows.forEach((r) => {
            r.rasterInside = r.inside;
          });

          await runOsmAnalysis(
            next,
            groups,
            (pct, msg) => {
              setProgressPct(45 + Math.round(pct * 0.55));
              setProgressMsg(`[2/2 Vectorial] ${msg}`);
            },
            ctl.signal,
            colors
          );
          classifyPoints(next.rows, tol, 'osm', includeTol);
          next.rows.forEach((r) => {
            r.osmInside = r.inside;
          });

          classifyPoints(next.rows, tol, 'hybrid', includeTol);
        }

        next.analyzed = true;
        setDataset({ ...next });

        const validCount = next.rows.filter((r) => r.valid).length;
        const inCount = next.rows.filter((r) => r.valid && isEffectiveInside(r)).length;
        const doubtfulCount = next.rows.filter((r) => r.valid && r.confidence === 'dudosa').length;
        const modeLabel =
          targetMode === 'sat'
            ? `Satelital z${next.zA} · gota en vía`
            : targetMode === 'esri'
            ? `Dibujo OSM z${next.zA}`
            : targetMode === 'osm'
            ? 'Vectorial OSM'
            : 'Doble verificación';

        setNotice({
          type: 'ok',
          text: `Análisis completado (${modeLabel}): ${inCount} de ${validCount} puntos dentro de carretera${doubtfulCount > 0 ? ` · ${doubtfulCount} dudosos para revisión` : ''}.`,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          setNotice({ type: 'info', text: 'Análisis cancelado por el usuario.' });
        } else if (err instanceof Error && (err.message === 'NO_TILES' || err.message === 'NO_SAT_TILES')) {
          setMode('osm');
          setNotice({
            type: 'err',
            text:
              err.message === 'NO_SAT_TILES'
                ? 'No se pudieron leer las imágenes satelitales en esta zona. Cambiando automáticamente a datos vectoriales OSM.'
                : 'No se pudo leer el dibujo del mapa OpenStreetMap. Cambiando automáticamente a datos vectoriales OSM.',
          });
          setTimeout(() => runAnalysis(next, 'osm', groups, tol, colors, includeTol), 100);
        } else {
          const msg = err instanceof Error ? err.message : 'Error desconocido';
          setNotice({
            type: 'err',
            text: `No se pudo completar el análisis (${msg}). Puedes reintentar con «Reanalizar» o cambiar de referencia.`,
          });
        }
      } finally {
        setAnalyzing(false);
        setProgressPct(0);
      }
    },
    []
  );

  const handleReset = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    clearRasterCache();
    clearSatelliteCache();
    setAnalyzing(false);
    setProgressPct(0);
    setProgressMsg('');
    setDataset(null);
    setRawFile(null);
    setNotice(null);
    setSelectedPointId(null);
    setSelectedPlate('');
    setSelectedRoadColor('');
    setMinSpeedKmh(0);
    setSearchQuery('');
    setFilterStatus('all');
    setShowTrajectory(false);
    setShowMapper(false);
    setPendingGpsUpload(null);
    setDailyReportPromptError(null);
  }, []);

  const loadRawWorkbook = useCallback(
    (data: Uint8Array, name: string, skip: number, customMapping?: Partial<ColumnMapping>) => {
      try {
        if (abortRef.current) {
          abortRef.current.abort();
        }
        clearRasterCache();
        clearSatelliteCache();
        const parsed = parseWorkbook(data, name, skip, customMapping);
        setDataset(parsed);
        setSelectedPointId(null);
        setSelectedPlate('');
        setSelectedRoadColor('');
        setMinSpeedKmh(0);
        setSearchQuery('');
        setFilterStatus('all');
        setFitTrigger((c) => c + 1);

        const validCount = parsed.rows.filter((r) => r.valid).length;
        setNotice({
          type: 'info',
          text: `Archivo cargado: se omitieron ${parsed.removedRows} filas${parsed.autoDetected ? ' (detectadas automáticamente)' : ''}; ${parsed.rows.length} filas de datos, ${validCount} con coordenadas válidas.`,
        });
        runAnalysis(parsed, mode, enabledGroups, tolMeters, enabledColors, includeTolInInside);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error al leer el archivo';
        setNotice({ type: 'err', text: msg });
      }
    },
    [enabledColors, enabledGroups, includeTolInInside, mode, runAnalysis, tolMeters]
  );

  const handleFile = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const buf = e.target?.result;
      if (!(buf instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(buf);
      if (!plateAssignments) {
        setNotice(null);
        setDailyReportPromptError(null);
        setPendingGpsUpload({ data: bytes, name: file.name });
        return;
      }
      setRawFile({ data: bytes, name: file.name });
      loadRawWorkbook(bytes, file.name, skipRows);
    };
    setNotice({ type: 'info', text: 'Leyendo archivo Excel…' });
    reader.readAsArrayBuffer(file);
  };

  const handleAssignmentFile = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const buf = e.target?.result;
      if (!(buf instanceof ArrayBuffer)) return;
      try {
        const parsed = parsePlateAssignmentsWorkbook(new Uint8Array(buf), file.name);
        setPlateAssignments(parsed);
        setDailyReportPromptError(null);
        if (pendingGpsUpload) {
          const pending = pendingGpsUpload;
          setPendingGpsUpload(null);
          setRawFile(pending);
          loadRawWorkbook(pending.data, pending.name, skipRows);
          return;
        }
        if (dataset) {
          const stats = summarizeAssignmentMatches(dataset, parsed);
          setNotice({
            type: 'ok',
            text: `${parsed.formatLabel} cargado (${parsed.entries.length} registros): ${stats.matchedRows} de ${stats.totalValidRows} puntos emparejados por placa para CLIENTE y OPERADOR.`,
          });
        } else {
          setNotice({
            type: 'ok',
            text: `${parsed.formatLabel} cargado (${parsed.entries.length} unidades). Se rellenarán CLIENTE y OPERADOR por placa al exportar.`,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'No se pudo leer el archivo de Clientes y Conductores.';
        if (pendingGpsUpload) {
          setDailyReportPromptError(msg);
        }
        setNotice({ type: 'err', text: msg });
      }
    };
    setNotice({ type: 'info', text: 'Leyendo Excel de Clientes y Conductores…' });
    reader.readAsArrayBuffer(file);
  };

  const handleLoadSample = () => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
    clearRasterCache();
    clearSatelliteCache();
    setRawFile(null);
    const sample = createSampleDataset();
    setDataset(sample);
    setSelectedPointId(null);
    setSelectedPlate('');
    setSelectedRoadColor('');
    setMinSpeedKmh(0);
    setSearchQuery('');
    setFilterStatus('all');
    setFitTrigger((c) => c + 1);
    setNotice({
      type: 'info',
      text: 'Muestra de 16 puntos GPS cargada (Lima: Vía Expresa, Av. Javier Prado y Panamericana Sur).',
    });
    runAnalysis(sample, mode, enabledGroups, tolMeters, enabledColors, includeTolInInside);
  };

  const reclassifyWithTol = (nextTol: number, includeTol: boolean) => {
    if (!dataset || !dataset.analyzed) return;
    const nextRows = dataset.rows.map((r) => {
      const copy = { ...r };
      if (dataset.mode === 'hybrid') {
        if (copy.rasterExcessPx != null) {
          copy.rasterInside = copy.rasterExcessPx <= nextTol / copy.mpp + 0.5;
        }
        if (copy.osmExcessMeters != null) {
          copy.osmInside = copy.osmExcessMeters <= 0 || (includeTol && copy.osmExcessMeters <= nextTol);
        }
      }
      return copy;
    });
    classifyPoints(nextRows, nextTol, dataset.mode, includeTol);
    setDataset({ ...dataset, rows: nextRows });
  };

  const handleTolChange = (nextTol: number) => {
    setTolMeters(nextTol);
    reclassifyWithTol(nextTol, includeTolInInside);
  };

  const handleIncludeTolToggle = (nextInclude: boolean) => {
    setIncludeTolInInside(nextInclude);
    reclassifyWithTol(tolMeters, nextInclude);
  };

  const handleGroupToggle = (grp: RoadGroup) => {
    const nextGroups = { ...enabledGroups, [grp]: !enabledGroups[grp] };
    setEnabledGroups(nextGroups);
    if (!dataset || !dataset.analyzed || dataset.mode === 'esri') return;

    if (dataset.mode === 'sat' && !enabledGroups[grp]) {
      runAnalysis(dataset, 'sat', nextGroups, tolMeters, enabledColors, includeTolInInside);
      return;
    }

    const nextRows = dataset.rows.map((r) => ({ ...r }));
    const nextState = { ...dataset, rows: nextRows };
    if (dataset.mode === 'sat') {
      recomputeSatWithCorridor(nextState, nextGroups, enabledColors);
    } else {
      computeOsmDistances(nextRows, dataset.ways, nextGroups, enabledColors);
    }
    classifyPoints(nextRows, tolMeters, dataset.mode, includeTolInInside);
    setDataset(nextState);
  };

  const handleColorToggle = (col: RoadColor) => {
    const nextColors = { ...enabledColors, [col]: !enabledColors[col] };
    setEnabledColors(nextColors);
    if (!dataset || !dataset.analyzed || dataset.mode === 'esri') return;

    const nextRows = dataset.rows.map((r) => ({ ...r }));
    const nextState = { ...dataset, rows: nextRows };
    if (dataset.mode === 'sat') {
      recomputeSatWithCorridor(nextState, enabledGroups, nextColors);
    } else {
      computeOsmDistances(nextRows, dataset.ways, enabledGroups, nextColors);
      if (dataset.mode === 'hybrid') {
        classifyPoints(nextRows, tolMeters, 'osm', includeTolInInside);
        nextRows.forEach((r) => {
          r.osmInside = r.inside;
        });
      }
    }
    classifyPoints(nextRows, tolMeters, dataset.mode, includeTolInInside);
    setDataset(nextState);
  };

  const handleOverridePoint = (id: number, override: ManualOverride) => {
    if (!dataset) return;
    const nextRows = dataset.rows.map((r) => (r.id === id ? { ...r, manualOverride: override } : r));
    setDataset({ ...dataset, rows: nextRows });
  };

  const handleExport = (type: 'inside_xlsx' | 'diag_xlsx' | 'csv') => {
    if (!dataset || !dataset.analyzed) return;
    let count = 0;
    if (type === 'inside_xlsx') {
      count = exportFilteredXlsx(dataset, false, plateAssignments);
    } else if (type === 'diag_xlsx') {
      count = exportFilteredXlsx(dataset, true, plateAssignments);
    } else {
      count = exportCsv(dataset, true, plateAssignments);
    }

    if (count === 0) {
      setNotice({ type: 'err', text: 'No hay puntos dentro de carretera para exportar.' });
    } else {
      const matchMsg = plateAssignments
        ? ` · CLIENTE, OPERADOR y ESTADO asignados por placa desde ${plateAssignments.fileName}`
        : '';
      setNotice({
        type: 'ok',
        text: `Archivo exportado con ${count} registros${matchMsg}.`,
      });
    }
  };

  const handleDownloadStaticAsset = async (kind: 'html' | 'docx') => {
    if (downloadingAsset) return;
    setDownloadingAsset(kind);
    const isDocx = kind === 'docx';
    const endpoint = isDocx ? '/api/manual-docx' : '/api/standalone-html';
    const fallbackUrl = isDocx
      ? '/Instructivo_Uso_Deteccion_Excesos_Velocidad.docx'
      : '/puntos_en_carretera.html';
    const filename = isDocx
      ? 'Instructivo_Uso_Deteccion_Excesos_Velocidad.docx'
      : 'puntos_en_carretera.html';

    try {
      let res = await fetch(endpoint, { credentials: 'include', cache: 'no-store' });
      if (!res.ok) {
        res = await fetch(fallbackUrl, { credentials: 'include', cache: 'no-store' });
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const buf = await res.arrayBuffer();
      const bytes = new Uint8Array(buf);

      if (isDocx) {
        if (bytes.length < 1024 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
          throw new Error(
            'El navegador bloqueó la descarga autenticada del documento. Abre la app en una pestaña nueva e inténtalo de nuevo.'
          );
        }
      } else {
        const head = new TextDecoder().decode(bytes.slice(0, 4096));
        if (
          head.includes('Action required to load your app') ||
          (!head.toLowerCase().includes('<!doctype html') && !head.toLowerCase().includes('<html'))
        ) {
          throw new Error(
            'El navegador bloqueó la descarga autenticada del HTML. Abre la app en una pestaña nueva e inténtalo de nuevo.'
          );
        }
      }

      const blob = new Blob([bytes], {
        type: isDocx
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'text/html;charset=utf-8',
      });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);

      setNotice({
        type: 'ok',
        text: isDocx
          ? 'Instructivo Word (.docx) descargado correctamente.'
          : 'Archivo HTML standalone descargado correctamente. Puedes abrirlo directamente en tu navegador.',
      });
    } catch (err) {
      setNotice({
        type: 'err',
        text: `No se pudo descargar ${filename}: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setDownloadingAsset(null);
    }
  };

  // Compute summary metrics
  const totalRows = dataset?.rows.length ?? 0;
  const validRows = dataset?.rows.filter((r) => r.valid) ?? [];
  const invalidCount = totalRows - validRows.length;
  const inCount = dataset?.analyzed ? validRows.filter((r) => isEffectiveInside(r)).length : 0;
  const outCount = dataset?.analyzed ? validRows.length - inCount : 0;
  const doubtfulCount = dataset?.analyzed ? validRows.filter((r) => r.confidence === 'dudosa').length : 0;
  const tolOnlyCount = dataset?.analyzed
    ? validRows.filter((r) => r.manualOverride === null && r.inToleranceOnly).length
    : 0;
  const pctIn = dataset?.analyzed && validRows.length ? ((inCount / validRows.length) * 100).toFixed(1) : '0.0';

  const refLat = validRows.length ? validRows[Math.floor(validRows.length / 2)].lat : -12;
  const activeZoom = dataset?.zA ?? ZMAX;
  const tolPx = Math.round(tolMeters / mpp(refLat, activeZoom));

  const plateCounts: Record<string, number> = {};
  const roadColorCounts: Record<string, number> = {
    Azul: 0,
    Verde: 0,
    Rojo: 0,
    Amarillo: 0,
  };
  validRows.forEach((r) => {
    if (r.plate) plateCounts[r.plate] = (plateCounts[r.plate] || 0) + 1;
    if (r.roadColor && roadColorCounts[r.roadColor] !== undefined) {
      roadColorCounts[r.roadColor] += 1;
    }
  });
  const uniquePlates = Object.keys(plateCounts).sort();
  const assignmentStats =
    dataset && plateAssignments ? summarizeAssignmentMatches(dataset, plateAssignments) : null;

  return (
    <div className="min-h-screen bg-[#f2f5f8] dark:bg-slate-950 text-[#0f172a] dark:text-slate-100 transition-colors">
      {/* Top Bar Contract: Brand wordmark — Nav/Summary — Primary Action */}
      <header className="sticky top-0 z-30 bg-white/95 dark:bg-slate-900/95 backdrop-blur border-t-[3px] border-t-[#084793] border-b border-[#b9c1c3]/80 dark:border-slate-800">
        <div className="max-w-[1380px] mx-auto px-6 h-16 flex items-center justify-between gap-4 lg:gap-8">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/assets/aistudio/transmdicasV2.df29f04d9a8960ee0ce3_de21b832.png"
              alt="Transmdicas S.R.L."
              className="h-8 w-auto object-contain shrink-0 dark:bg-white/95 dark:px-1.5 dark:py-0.5 dark:rounded"
            />
            <span className="text-sm sm:text-base font-bold tracking-tight text-[#052c5c] dark:text-slate-100 whitespace-nowrap truncate">
              Detección automática de excesos de velocidad
            </span>
          </div>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-[#5c666a] dark:text-slate-400">
            <a href="#mapa" className="hover:text-[#084793] dark:hover:text-slate-100 whitespace-nowrap shrink-0">
              Mapa
            </a>
            <a href="#tabla" className="hover:text-[#084793] dark:hover:text-slate-100 whitespace-nowrap shrink-0">
              Tabla de puntos
            </a>
            <button
              type="button"
              onClick={handleLoadSample}
              className="hover:text-[#084793] dark:hover:text-slate-100 whitespace-nowrap shrink-0"
            >
              Cargar muestra
            </button>
            {typeof window !== 'undefined' && window.location.protocol !== 'file:' && (
              <>
                <button
                  type="button"
                  onClick={() => handleDownloadStaticAsset('html')}
                  disabled={downloadingAsset !== null}
                  className="hover:text-[#084793] dark:hover:text-slate-100 whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {downloadingAsset === 'html' ? 'Descargando HTML...' : 'Descargar HTML'}
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadStaticAsset('docx')}
                  disabled={downloadingAsset !== null}
                  className="hover:text-[#084793] dark:hover:text-slate-100 whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {downloadingAsset === 'docx' ? 'Descargando (.docx)...' : 'Instructivo (.docx)'}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setDark((d) => !d)}
              className="inline-flex items-center gap-1.5 hover:text-[#084793] dark:hover:text-slate-100 whitespace-nowrap shrink-0"
              aria-label="Cambiar tema"
            >
              {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              <span>{dark ? 'Claro' : 'Oscuro'}</span>
            </button>
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".xls,.xlsx,.xlsm,.csv"
              className="hidden"
              onChange={(e) => {
                handleFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <input
              ref={assignmentInputRef}
              type="file"
              accept=".xls,.xlsx,.xlsm,.csv"
              className="hidden"
              onChange={(e) => {
                handleAssignmentFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            {dataset && (
              <button
                type="button"
                onClick={handleReset}
                title="Reiniciar búsqueda y cargar otro Excel"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-[#b9c1c3] dark:border-slate-700 text-[#052c5c] dark:text-slate-300 hover:bg-[#e4ebf4]/60 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reiniciar
              </button>
            )}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-[#084793] text-white hover:bg-[#063772] shadow-xs transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              {dataset ? 'Cargar otro Excel' : 'Subir Excel'}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-[1380px] mx-auto px-6 py-6 space-y-5">
        {notice && (
          <div
            className={`flex items-center gap-2.5 px-4 py-3 rounded-xl border text-sm ${
              notice.type === 'ok'
                ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-300'
                : notice.type === 'err'
                ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900 text-red-800 dark:text-red-300'
                : 'bg-[#e4ebf4]/70 dark:bg-[#084793]/20 border-[#b9c1c3] dark:border-[#084793]/50 text-[#052c5c] dark:text-slate-200'
            }`}
          >
            {notice.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : notice.type === 'err' ? (
              <AlertCircle className="w-4 h-4 shrink-0" />
            ) : (
              <Info className="w-4 h-4 shrink-0" />
            )}
            <span>{notice.text}</span>
          </div>
        )}

        {/* Upload / Config Strip */}
        {!dataset ? (
          <section className="bg-white dark:bg-slate-900 border border-[#b9c1c3]/80 dark:border-slate-800 border-t-4 border-t-[#084793] rounded-xl p-8 shadow-xs">
            <div className="max-w-2xl mx-auto text-center">
              <div className="flex justify-center mb-4">
                <img
                  src="/assets/aistudio/transmdicasV2.df29f04d9a8960ee0ce3_de21b832.png"
                  alt="Transmdicas S.R.L."
                  className="h-14 sm:h-16 w-auto object-contain dark:bg-white/95 dark:px-3 dark:py-1.5 dark:rounded-lg"
                />
              </div>
              <h1 className="text-2xl font-bold tracking-tight text-[#052c5c] dark:text-slate-100 mb-2">
                Detección automática de excesos de velocidad
              </h1>
              <p className="text-sm text-[#5c666a] dark:text-slate-400 mb-6 max-w-xl mx-auto">
                Valida en el mapa si cada exceso de velocidad ocurrió en carretera y exporta el reporte verificado.
              </p>

              <div
                onDragEnter={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  handleFile(e.dataTransfer.files?.[0]);
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl p-10 cursor-pointer transition-colors ${
                  dragOver
                    ? 'border-[#084793] bg-[#e4ebf4]/75 dark:bg-[#084793]/25'
                    : 'border-[#7c878b]/55 bg-[#f8fafc] dark:bg-slate-900/60 dark:border-slate-700 hover:border-[#084793] hover:bg-[#e4ebf4]/50 dark:hover:bg-[#084793]/15'
                }`}
              >
                <div className="w-12 h-12 rounded-xl bg-[#e4ebf4] dark:bg-[#084793]/30 flex items-center justify-center mx-auto mb-3">
                  <FileSpreadsheet className="w-7 h-7 text-[#084793] dark:text-[#6fa0d6]" />
                </div>
                <p className="text-sm font-semibold text-[#052c5c] dark:text-slate-100 mb-1">
                  Arrastra tu archivo .xls / .xlsx / .csv aquí o haz clic para seleccionarlo
                </p>
                <p className="text-xs text-[#646f73] dark:text-slate-400">
                  Detección automática de encabezados, coordenadas decimales o DMS y matrículas
                </p>
              </div>

              <div className="mt-5 flex flex-wrap items-center justify-center gap-4 text-xs text-[#5c666a] dark:text-slate-400">
                <label className="inline-flex items-center gap-2">
                  <span>Omitir primeras</span>
                  <input
                    type="number"
                    min={0}
                    max={50}
                    value={skipRows}
                    onChange={(e) => setSkipRows(Math.max(0, Number(e.target.value) || 0))}
                    className="w-14 px-2 py-1 text-center font-mono bg-[#f4f6f9] dark:bg-slate-800 border border-[#b9c1c3] dark:border-slate-700 rounded-md text-[#052c5c] dark:text-slate-100"
                  />
                  <span>filas de encabezado</span>
                </label>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={handleLoadSample}
                  className="font-semibold text-[#084793] dark:text-[#6fa0d6] hover:text-[#063772] hover:underline"
                >
                  Probar con datos de muestra (16 puntos)
                </button>
              </div>

              <div className="mt-6 pt-4 border-t border-[#b9c1c3]/60 dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 text-left bg-[#e4ebf4]/50 dark:bg-slate-800/40 border border-[#b9c1c3]/70 dark:border-slate-700/70 rounded-xl px-4 py-3">
                <div className="text-xs text-[#5c666a] dark:text-slate-300">
                  <div className="font-semibold text-[#052c5c] dark:text-slate-100">
                    Excel de Clientes y Conductores (Formato 1 / Formato 2)
                  </div>
                  <div className="text-[#646f73] dark:text-slate-400 mt-0.5">
                    {plateAssignments
                      ? `${plateAssignments.fileName} (${plateAssignments.formatLabel} · ${plateAssignments.entries.length} placas detectadas)`
                      : 'Opcional: sube el reporte diario para rellenar CLIENTE, OPERADOR y ESTADO haciendo match por placa al exportar.'}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => assignmentInputRef.current?.click()}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                      plateAssignments
                        ? 'border-[#084793] bg-[#084793] text-white hover:bg-[#063772]'
                        : 'border-[#7c878b]/50 dark:border-slate-700 bg-white dark:bg-slate-900 text-[#052c5c] dark:text-slate-200 hover:border-[#084793] hover:bg-white'
                    }`}
                  >
                    <Users className={`w-3.5 h-3.5 ${plateAssignments ? 'text-white' : 'text-[#084793] dark:text-[#6fa0d6]'}`} />
                    {plateAssignments ? 'Cambiar archivo' : 'Subir Clientes/Conductores'}
                  </button>
                  {plateAssignments && (
                    <button
                      type="button"
                      onClick={() => setPlateAssignments(null)}
                      title="Quitar archivo de Clientes y Conductores"
                      className="p-1.5 rounded-lg border border-[#b9c1c3] dark:border-slate-700 text-[#5c666a] hover:text-red-600 hover:bg-white dark:hover:bg-slate-900"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>
        ) : (
          <>
            {/* KPI Summary Strip */}
            <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {[
                { label: 'Filas totales', value: totalRows.toLocaleString('es-PE'), tone: 'neutral' },
                { label: 'Coordenadas válidas', value: validRows.length.toLocaleString('es-PE'), tone: 'neutral' },
                { label: 'Sin coordenadas', value: invalidCount.toLocaleString('es-PE'), tone: 'neutral' },
                { label: 'Dentro de carretera', value: dataset.analyzed ? inCount.toLocaleString('es-PE') : '…', tone: 'ok' },
                { label: 'Fuera de carretera', value: dataset.analyzed ? outCount.toLocaleString('es-PE') : '…', tone: 'bad' },
                {
                  label: doubtfulCount > 0 ? `Porcentaje (${doubtfulCount} dudosos)` : 'Porcentaje dentro',
                  value: dataset.analyzed ? `${pctIn} %` : '…',
                  tone: 'brand',
                },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="bg-white dark:bg-slate-900 border border-[#b9c1c3]/80 dark:border-slate-800 rounded-xl px-4 py-3 shadow-2xs"
                >
                  <div
                    className={`text-2xl font-bold font-mono tabular-nums leading-tight ${
                      stat.tone === 'ok'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : stat.tone === 'bad'
                        ? 'text-red-600 dark:text-red-400'
                        : stat.tone === 'brand'
                        ? 'text-[#084793] dark:text-[#6fa0d6]'
                        : 'text-[#052c5c] dark:text-slate-100'
                    }`}
                  >
                    {stat.value}
                  </div>
                  <div className="text-xs text-[#646f73] dark:text-slate-400 mt-0.5">{stat.label}</div>
                </div>
              ))}
            </section>

            {/* Highway classification & Cartography strip */}
            {dataset.analyzed && (
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-white dark:bg-slate-900 border border-[#b9c1c3]/80 dark:border-slate-800 rounded-xl text-xs">
                <div className="flex items-center gap-2 text-[#5c666a] dark:text-slate-300">
                  <span className="font-semibold text-[#052c5c] dark:text-slate-100">Cartografía OSM:</span>
                  <span className="text-[#646f73] dark:text-slate-400">Filtrado estricto en carreteras (excluye calles y pasajes urbanos)</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedRoadColor(selectedRoadColor === 'Azul' ? '' : 'Azul')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                      selectedRoadColor === 'Azul'
                        ? 'bg-blue-100 dark:bg-blue-950 border-blue-400 text-blue-800 dark:text-blue-200 ring-2 ring-blue-500'
                        : 'bg-slate-50 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full bg-blue-600 inline-block" />
                    <span>Autopista (Azul): <strong className="font-mono">{roadColorCounts.Azul || 0}</strong></span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedRoadColor(selectedRoadColor === 'Verde' ? '' : 'Verde')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                      selectedRoadColor === 'Verde'
                        ? 'bg-emerald-100 dark:bg-emerald-950 border-emerald-400 text-emerald-800 dark:text-emerald-200 ring-2 ring-emerald-500'
                        : 'bg-slate-50 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 inline-block" />
                    <span>Troncal (Verde): <strong className="font-mono">{roadColorCounts.Verde || 0}</strong></span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedRoadColor(selectedRoadColor === 'Rojo' ? '' : 'Rojo')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                      selectedRoadColor === 'Rojo'
                        ? 'bg-rose-100 dark:bg-rose-950 border-rose-400 text-rose-800 dark:text-rose-200 ring-2 ring-rose-500'
                        : 'bg-slate-50 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full bg-rose-600 inline-block" />
                    <span>Primaria (Rojo): <strong className="font-mono">{roadColorCounts.Rojo || 0}</strong></span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedRoadColor(selectedRoadColor === 'Amarillo' ? '' : 'Amarillo')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                      selectedRoadColor === 'Amarillo'
                        ? 'bg-amber-100 dark:bg-amber-950 border-amber-400 text-amber-800 dark:text-amber-200 ring-2 ring-amber-500'
                        : 'bg-slate-50 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-500 inline-block" />
                    <span>Secundaria (Amarillo): <strong className="font-mono">{roadColorCounts.Amarillo || 0}</strong></span>
                  </button>
                </div>
              </div>
            )}

            {/* Controls Bar */}
            <section className="bg-white dark:bg-slate-900 border border-[#b9c1c3]/80 dark:border-slate-800 rounded-xl p-3.5 space-y-3 shadow-2xs">
              {/* Compact Action Bar: Configuration & Reanalyze (left) separated from Download options (right) */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    aria-expanded={showOptions}
                    onClick={() => setShowOptions((v) => !v)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                      showOptions
                        ? 'bg-[#052c5c] text-white border-[#052c5c] dark:bg-[#5a84b7] dark:text-slate-950 dark:border-[#5a84b7]'
                        : 'bg-[#e4ebf4]/70 dark:bg-slate-800 border-[#b9c1c3] dark:border-slate-700 text-[#052c5c] dark:text-slate-200 hover:bg-[#e4ebf4] dark:hover:bg-slate-700'
                    }`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>{showOptions ? 'Ocultar opciones' : 'Mostrar opciones'}</span>
                    {showOptions ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    disabled={analyzing}
                    onClick={() => dataset && runAnalysis(dataset, mode, enabledGroups, tolMeters, enabledColors, includeTolInInside)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#b9c1c3] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#052c5c] dark:text-slate-200 hover:bg-[#e4ebf4]/50 dark:hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-[#084793] dark:text-[#6fa0d6]" />
                    Reanalizar
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!dataset.analyzed || inCount === 0}
                    onClick={() => handleExport('inside_xlsx')}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-[#084793] text-white hover:bg-[#063772] disabled:opacity-45 whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Solo dentro ({inCount})
                  </button>
                  <button
                    type="button"
                    disabled={!dataset.analyzed}
                    onClick={() => handleExport('diag_xlsx')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#b9c1c3] dark:border-slate-700 text-[#052c5c] dark:text-slate-300 hover:bg-[#e4ebf4]/50 dark:hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap shrink-0"
                  >
                    Diagnóstico (.xlsx)
                  </button>
                  <button
                    type="button"
                    disabled={!dataset.analyzed || inCount === 0}
                    onClick={() => handleExport('csv')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#b9c1c3] dark:border-slate-700 text-[#052c5c] dark:text-slate-300 hover:bg-[#e4ebf4]/50 dark:hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap shrink-0"
                  >
                    CSV
                  </button>
                </div>
              </div>

              {showOptions && (
                <div className="pt-3 border-t border-[#b9c1c3]/60 dark:border-slate-800 space-y-3">
                  <div className="flex flex-wrap items-center gap-4">
                    <label className="flex items-center gap-2 text-xs font-medium text-[#052c5c] dark:text-slate-300">
                      <span>Referencia:</span>
                      <select
                        value={mode}
                        disabled={analyzing}
                        onChange={(e) => {
                          const nextMode = e.target.value as AnalysisMode;
                          setMode(nextMode);
                          if (nextMode === 'sat' && mapStyle === 'osm') {
                            setMapStyle('sat_hybrid');
                          }
                          if (dataset) runAnalysis(dataset, nextMode, enabledGroups, tolMeters, enabledColors, includeTolInInside);
                        }}
                        className="px-2.5 py-1.5 text-xs bg-[#f4f6f9] dark:bg-slate-800 border border-[#b9c1c3] dark:border-slate-700 rounded-lg text-[#052c5c] dark:text-slate-100"
                      >
                        <option value="osm">Vectorial OpenStreetMap (Overpass)</option>
                        <option value="sat">Satelital z20 (guía OSM · validación en vía satelital)</option>
                        <option value="hybrid">Doble verificación (Vectorial + Mapa OSM)</option>
                        <option value="esri">Dibujo del mapa OpenStreetMap (z19)</option>
                      </select>
                    </label>

                    <label className="flex items-center gap-2 text-xs font-medium text-[#052c5c] dark:text-slate-300">
                      <span>Vista mapa:</span>
                      <select
                        value={mapStyle}
                        onChange={(e) => setMapStyle(e.target.value as MapStyle)}
                        className="px-2.5 py-1.5 text-xs bg-[#f4f6f9] dark:bg-slate-800 border border-[#b9c1c3] dark:border-slate-700 rounded-lg text-[#052c5c] dark:text-slate-100"
                      >
                        <option value="sat_hybrid">Satélite (con rótulos)</option>
                        <option value="sat_esri">Satélite puro (Esri)</option>
                        <option value="osm">OpenStreetMap (cartografía)</option>
                      </select>
                    </label>

                    <div className="flex flex-wrap items-center gap-2.5 text-xs font-medium text-[#052c5c] dark:text-slate-300">
                      <label className="inline-flex items-center gap-2">
                        <span>Tolerancia:</span>
                        <input
                          type="range"
                          min={0}
                          max={20}
                          step={0.5}
                          value={tolMeters}
                          onChange={(e) => handleTolChange(parseFloat(e.target.value))}
                          className="w-28 accent-[#084793]"
                        />
                        <span className="font-mono tabular-nums font-semibold text-[#052c5c] dark:text-slate-100 w-24">
                          {tolMeters} m (≈{tolPx} px)
                        </span>
                      </label>
                      {tolMeters > 0 && (
                        <select
                          value={includeTolInInside ? 'in' : 'review'}
                          onChange={(e) => handleIncludeTolToggle(e.target.value === 'in')}
                          title="Define si los puntos en el borde de tolerancia (ámbar) entran automáticamente o quedan pendientes para confirmar"
                          className="px-2 py-1 text-xs bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-lg text-amber-900 dark:text-amber-200 font-medium"
                        >
                          <option value="review">En margen: solo revisar (ámbar)</option>
                          <option value="in">En margen: auto-incluir (ámbar)</option>
                        </select>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-xs text-[#052c5c] dark:text-slate-300">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={showRoads}
                          onChange={(e) => setShowRoads(e.target.checked)}
                          className="accent-[#084793]"
                        />
                        Rellenar vía (OSM)
                      </label>
                      {(mode === 'esri' || mode === 'hybrid' || mode === 'sat') && (
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={showMask}
                            onChange={(e) => setShowMask(e.target.checked)}
                            className="accent-[#084793]"
                          />
                          {mode === 'sat' ? 'Ver franja satelital' : 'Ver franja raster'}
                        </label>
                      )}
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={showLabels}
                          onChange={(e) => setShowLabels(e.target.checked)}
                          className="accent-[#084793]"
                        />
                        Matrículas
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={clusterPoints}
                          onChange={(e) => setClusterPoints(e.target.checked)}
                          className="accent-[#084793]"
                        />
                        Agrupar
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={showTrajectory}
                          onChange={(e) => setShowTrajectory(e.target.checked)}
                          className="accent-[#084793]"
                        />
                        Trayectoria
                      </label>
                    </div>

                    {uniquePlates.length > 0 && (
                      <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                        <span>Matrícula:</span>
                        <select
                          value={selectedPlate}
                          onChange={(e) => {
                            setSelectedPlate(e.target.value);
                            setFitTrigger((c) => c + 1);
                          }}
                          className="px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                        >
                          <option value="">Todas ({uniquePlates.length})</option>
                          {uniquePlates.map((p) => (
                            <option key={p} value={p}>
                              {p} ({plateCounts[p]})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                      <span>Color / Vía:</span>
                      <select
                        value={selectedRoadColor}
                        onChange={(e) => {
                          setSelectedRoadColor(e.target.value);
                          setFitTrigger((c) => c + 1);
                        }}
                        className="px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                      >
                        <option value="">Todos los colores</option>
                        <option value="Azul">🔵 Azul · Autopista / Vía Rápida ({roadColorCounts.Azul})</option>
                        <option value="Verde">🟢 Verde · Troncal / Carretera ({roadColorCounts.Verde})</option>
                        <option value="Rojo">🔴 Rojo · Primaria ({roadColorCounts.Rojo})</option>
                        <option value="Amarillo">🟡 Amarillo · Secundaria ({roadColorCounts.Amarillo})</option>
                      </select>
                    </label>

                    <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                      <span>Vel. mín.:</span>
                      <input
                        type="number"
                        min={0}
                        max={250}
                        step={5}
                        value={minSpeedKmh}
                        onChange={(e) => setMinSpeedKmh(Math.max(0, Number(e.target.value) || 0))}
                        className="w-16 px-2 py-1 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                      />
                      <span className="text-slate-500">km/h</span>
                    </label>

                    <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center">
                    <button
                      type="button"
                      onClick={() => assignmentInputRef.current?.click()}
                      title={
                        plateAssignments
                          ? `${plateAssignments.fileName} (${plateAssignments.formatLabel} · ${plateAssignments.entries.length} unidades). Haz clic para reemplazar.`
                          : 'Sube el Excel de reporte diario (Formato 1 o Formato 2) para rellenar CLIENTE y OPERADOR por placa en el Excel descargable'
                      }
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border transition-colors whitespace-nowrap shrink-0 ${
                        plateAssignments
                          ? 'rounded-l-lg bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-100 dark:hover:bg-emerald-900/50'
                          : 'rounded-lg border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      <Users className="w-3.5 h-3.5" />
                      {plateAssignments
                        ? `Cliente/Operador (${assignmentStats?.matchedRows ?? 0}/${validRows.length})`
                        : 'Subir Cliente/Operador'}
                    </button>
                    {plateAssignments && (
                      <button
                        type="button"
                        onClick={() => {
                          setPlateAssignments(null);
                          setNotice({ type: 'info', text: 'Se quitó el archivo de Clientes y Conductores.' });
                        }}
                        title="Quitar archivo de Clientes y Conductores"
                        aria-label="Quitar archivo de Clientes y Conductores"
                        className="px-2 py-1.5 text-xs border border-l-0 border-emerald-300 dark:border-emerald-800 rounded-r-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 dark:hover:text-red-300"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                    {rawFile && (
                      <button
                        type="button"
                        onClick={() => setShowMapper(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                      >
                        <Columns className="w-3.5 h-3.5" />
                        Columnas
                      </button>
                    )}
                  </div>
                </div>

                {(mode === 'osm' || mode === 'hybrid' || mode === 'sat' || showRoads) && (
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-600 dark:text-slate-400">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">Tipos de vía:</span>
                      {[
                        { key: 'main' as RoadGroup, label: 'Principales', color: '#16a34a' },
                        { key: 'sec' as RoadGroup, label: 'Secundarias', color: '#eab308' },
                        { key: 'local' as RoadGroup, label: 'Locales', color: '#94a3b8' },
                        { key: 'svc' as RoadGroup, label: 'Servicio', color: '#6b7280' },
                      ].map((g) => (
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={enabledGroups[g.key]}
                          onChange={() => handleGroupToggle(g.key)}
                          className="accent-[#084793]"
                        />
                        <span className="w-3 h-1 rounded-full inline-block" style={{ background: g.color }} />
                        <span>{g.label}</span>
                      </label>
                      ))}

                      <span className="text-[#b9c1c3] dark:text-slate-700">|</span>
                      <span className="font-semibold text-[#052c5c] dark:text-slate-300">Colores activos:</span>
                      {[
                        { key: 'Azul' as RoadColor, label: 'Azul', hex: '#2563eb' },
                        { key: 'Verde' as RoadColor, label: 'Verde', hex: '#16a34a' },
                        { key: 'Rojo' as RoadColor, label: 'Rojo', hex: '#dc2626' },
                        { key: 'Amarillo' as RoadColor, label: 'Amarillo', hex: '#eab308' },
                      ].map((c) => (
                        <label key={c.key} className="inline-flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={enabledColors[c.key]}
                            onChange={() => handleColorToggle(c.key)}
                            className="accent-[#084793]"
                          />
                          <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: c.hex }} />
                          <span>{c.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              )}
            </section>

            {/* Map Focal Anchor */}
            <section id="mapa" className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5c666a] dark:text-slate-400">
                <div className="flex flex-wrap items-center gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 inline-block" />
                    Dentro de calzada
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-600 inline-block" />
                    En tolerancia{tolOnlyCount > 0 ? ` (${tolOnlyCount} · clic en pin para confirmar/excluir)` : ''}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-red-600 inline-block" />
                    Fuera de carretera
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#084793] inline-block" />
                    Pendiente
                  </span>
                </div>
                <span className="font-mono tabular-nums">
                  Zoom análisis: z{activeZoom} · 1 px ≈ {mpp(refLat, activeZoom).toFixed(2)} m
                </span>
              </div>

              <MapPanel
                state={dataset}
                plateAssignments={plateAssignments}
                mapStyle={mapStyle}
                filterStatus={filterStatus}
                searchQuery={searchQuery}
                showRoads={showRoads}
                showMask={showMask}
                showLabels={showLabels}
                clusterPoints={clusterPoints}
                enabledGroups={enabledGroups}
                enabledColors={enabledColors}
                selectedPointId={selectedPointId}
                selectedPlate={selectedPlate}
                selectedRoadColor={selectedRoadColor}
                minSpeedKmh={minSpeedKmh}
                showTrajectory={showTrajectory}
                analyzing={analyzing}
                progressMsg={progressMsg}
                progressPct={progressPct}
                fitTrigger={fitTrigger}
                onSelectPoint={setSelectedPointId}
                onOverridePoint={handleOverridePoint}
                onMapStyleChange={setMapStyle}
                onCancelAnalysis={() => abortRef.current?.abort()}
              />
            </section>

            {/* Synchronized Data Table */}
            <section id="tabla" className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Auditoría y revisión manual de puntos
                </h2>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Haz clic en una fila para ubicarla en el mapa
                </span>
              </div>
              <DataTablePanel
                dataset={dataset}
                rows={dataset.rows}
                analyzed={dataset.analyzed}
                mode={dataset.mode}
                plateAssignments={plateAssignments}
                filterStatus={filterStatus}
                searchQuery={searchQuery}
                selectedPointId={selectedPointId}
                selectedPlate={selectedPlate}
                selectedRoadColor={selectedRoadColor}
                minSpeedKmh={minSpeedKmh}
                onFilterChange={setFilterStatus}
                onSearchChange={setSearchQuery}
                onSelectPoint={setSelectedPointId}
                onOverridePoint={handleOverridePoint}
              />
            </section>
          </>
        )}
      </main>

      {showMapper && dataset && rawFile && (
        <ColumnMapperModal
          header={dataset.header}
          mapping={dataset.idx}
          onClose={() => setShowMapper(false)}
          onApply={(nextMapping) => {
            setShowMapper(false);
            loadRawWorkbook(rawFile.data, rawFile.name, skipRows, nextMapping);
          }}
        />
      )}

      {pendingGpsUpload && (
        <DailyReportPromptModal
          gpsFileName={pendingGpsUpload.name}
          errorText={dailyReportPromptError}
          onAttachDailyReport={() => assignmentInputRef.current?.click()}
          onContinueWithout={() => {
            const pending = pendingGpsUpload;
            setPendingGpsUpload(null);
            setDailyReportPromptError(null);
            setRawFile(pending);
            loadRawWorkbook(pending.data, pending.name, skipRows);
          }}
          onCancel={() => {
            setPendingGpsUpload(null);
            setDailyReportPromptError(null);
            setNotice(null);
          }}
        />
      )}
    </div>
  );
}
