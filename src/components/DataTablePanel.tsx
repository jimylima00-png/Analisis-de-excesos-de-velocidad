import { useEffect, useMemo, useState } from 'react';
import { Search, MapPin, RotateCcw, ArrowUpDown, ChevronLeft, ChevronRight } from 'lucide-react';
import type {
  AnalysisMode,
  DatasetState,
  FilterStatus,
  ManualOverride,
  PlateAssignmentDataset,
  PointRow,
} from '../types/geo';
import { getConfidenceLabel, isEffectiveInside } from '../utils/geoMath';
import { matchPlateAssignment, resolveReportColumns } from '../utils/excel';

type SortKey = 'id' | 'plate' | 'speed' | 'status' | 'dist' | 'confidence';
type SortDir = 'asc' | 'desc';

interface DataTablePanelProps {
  dataset?: DatasetState;
  rows: PointRow[];
  analyzed: boolean;
  mode?: AnalysisMode;
  plateAssignments?: PlateAssignmentDataset | null;
  filterStatus: FilterStatus;
  searchQuery: string;
  selectedPointId: number | null;
  selectedPlate: string;
  selectedRoadColor: string;
  minSpeedKmh: number;
  onFilterChange: (f: FilterStatus) => void;
  onSearchChange: (q: string) => void;
  onSelectPoint: (id: number) => void;
  onOverridePoint: (id: number, override: ManualOverride) => void;
}

export function DataTablePanel({
  dataset,
  rows,
  analyzed,
  mode = 'sat',
  plateAssignments = null,
  filterStatus,
  searchQuery,
  selectedPointId,
  selectedPlate,
  selectedRoadColor,
  minSpeedKmh,
  onFilterChange,
  onSearchChange,
  onSelectPoint,
  onOverridePoint,
}: DataTablePanelProps) {
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);

  const q = searchQuery.trim().toLowerCase();

  const matchById = useMemo(() => {
    const map = new Map<number, { cliente: string; conductor: string }>();
    if (!dataset || !plateAssignments) return map;
    const cols = resolveReportColumns(dataset);
    for (const r of rows) {
      if (!r.valid) continue;
      const hit = matchPlateAssignment(dataset, cols, r, plateAssignments);
      if (hit) map.set(r.id, { cliente: hit.cliente, conductor: hit.conductor });
    }
    return map;
  }, [dataset, rows, plateAssignments]);

  const filtered = useMemo(() => {
    const out = rows.filter((r) => {
      if (!r.valid) return false;
      if (selectedPlate && r.plate !== selectedPlate) return false;
      if (selectedRoadColor && r.roadColor !== selectedRoadColor) return false;
      if (minSpeedKmh > 0 && (r.speedKmh == null || r.speedKmh < minSpeedKmh)) return false;

      const effIn = isEffectiveInside(r);
      if (analyzed) {
        if (filterStatus === 'in' && !effIn) return false;
        if (filterStatus === 'out' && effIn) return false;
        if (filterStatus === 'doubtful' && r.confidence !== 'dudosa') return false;
        if (filterStatus === 'overridden' && r.manualOverride === null) return false;
      }
      if (q) {
        const m = matchById.get(r.id);
        const hay = `${r.plate} ${m?.cliente ?? ''} ${m?.conductor ?? ''} ${r.road} ${r.id} ${r.lat.toFixed(5)} ${r.lon.toFixed(5)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!sortKey) return out;

    const dir = sortDir === 'asc' ? 1 : -1;
    const confRank = (c: PointRow['confidence']) => (c === 'alta' ? 3 : c === 'media' ? 2 : 1);

    return [...out].sort((a, b) => {
      switch (sortKey) {
        case 'id':
          return (a.id - b.id) * dir;
        case 'plate':
          return a.plate.localeCompare(b.plate, 'es') * dir;
        case 'speed':
          return ((a.speedKmh ?? -1) - (b.speedKmh ?? -1)) * dir;
        case 'status':
          return (Number(isEffectiveInside(a)) - Number(isEffectiveInside(b))) * dir;
        case 'dist': {
          const da = a.dist != null ? a.dist * a.mpp : Number.POSITIVE_INFINITY;
          const db = b.dist != null ? b.dist * b.mpp : Number.POSITIVE_INFINITY;
          return (da - db) * dir;
        }
        case 'confidence':
          return (confRank(a.confidence) - confRank(b.confidence)) * dir;
      }
    });
  }, [rows, analyzed, filterStatus, q, selectedPlate, selectedRoadColor, minSpeedKmh, sortKey, sortDir, matchById]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    setPage(1);
  }, [filterStatus, q, selectedPlate, selectedRoadColor, minSpeedKmh, pageSize, rows.length]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      if (sortDir === 'asc') {
        setSortDir('desc');
      } else {
        setSortKey(null);
      }
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const pageStart = (safePage - 1) * pageSize;
  const pageRows = filtered.slice(pageStart, pageStart + pageSize);

  const distHeader = mode === 'sat' || mode === 'esri' ? 'Dist. borde' : 'Dist. eje';
  const distTitle =
    mode === 'sat'
      ? 'Distancia al borde pavimentado detectado en imagen satelital (0 m = gota dentro)'
      : mode === 'esri'
      ? 'Distancia al borde de la franja raster OSM'
      : 'Distancia perpendicular al eje central OSM';

  const tabs: Array<{ id: FilterStatus; label: string }> = [
    { id: 'all', label: 'Todos' },
    { id: 'in', label: 'Dentro' },
    { id: 'out', label: 'Fuera' },
    { id: 'doubtful', label: 'Dudosos / Tolerancia' },
    { id: 'overridden', label: 'Revisados' },
  ];

  const SortHeader = ({ label, k, alignRight = false, title }: { label: string; k: SortKey; alignRight?: boolean; title?: string }) => (
    <button
      type="button"
      onClick={() => toggleSort(k)}
      title={title}
      className={`inline-flex items-center gap-1 hover:text-[#084793] dark:hover:text-white ${
        alignRight ? 'justify-end ml-auto' : ''
      } ${sortKey === k ? 'text-[#084793] dark:text-[#6fa0d6]' : ''}`}
    >
      <span>{label}</span>
      <ArrowUpDown className="w-3 h-3 opacity-60" />
    </button>
  );

  return (
    <div className="bg-white dark:bg-slate-900 border border-[#b9c1c3]/80 dark:border-slate-800 rounded-xl overflow-hidden shadow-2xs">
      <div className="px-4 py-3 border-b border-[#b9c1c3]/70 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 bg-[#e4ebf4]/70 dark:bg-slate-800 rounded-lg">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={!analyzed && t.id !== 'all'}
              onClick={() => onFilterChange(t.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 ${
                filterStatus === t.id
                  ? 'bg-[#084793] text-white shadow-xs'
                  : 'text-[#052c5c]/80 dark:text-slate-400 hover:text-[#052c5c] dark:hover:text-slate-100'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="relative flex-1 min-w-[220px] max-w-xs">
          <Search className="w-4 h-4 text-[#7c878b] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Buscar matrícula, vía o fila…"
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-[#f4f6f9] dark:bg-slate-800 border border-[#b9c1c3] dark:border-slate-700 rounded-lg text-[#052c5c] dark:text-slate-100 placeholder:text-[#7c878b] focus:outline-none focus:ring-2 focus:ring-[#084793]/30 focus:border-[#084793]"
          />
        </div>
      </div>

      <div className="overflow-x-auto max-h-[380px] overflow-y-auto">
        <table className="w-full text-left border-collapse text-sm">
          <thead className="sticky top-0 bg-[#e4ebf4]/80 dark:bg-slate-800/95 border-b border-[#b9c1c3]/80 dark:border-slate-700 text-xs font-semibold text-[#052c5c] dark:text-slate-300 z-10">
            <tr>
              <th className="py-2.5 px-3 w-12 text-right">
                <SortHeader label="#" k="id" alignRight />
              </th>
              <th className="py-2.5 px-3">
                <SortHeader label="Matrícula" k="plate" />
              </th>
              <th className="py-2.5 px-3">Coordenadas</th>
              <th className="py-2.5 px-3">
                <SortHeader label="Velocidad" k="speed" />
              </th>
              <th className="py-2.5 px-3">
                <SortHeader label="Estado" k="status" />
              </th>
              <th className="py-2.5 px-3 text-right">
                <SortHeader label={distHeader} k="dist" alignRight title={distTitle} />
              </th>
              <th className="py-2.5 px-3">Vía detectada</th>
              <th className="py-2.5 px-3">Tipo y Color</th>
              <th className="py-2.5 px-3">
                <SortHeader label="Confianza" k="confidence" />
              </th>
              <th className="py-2.5 px-3 text-right">Revisión manual</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {pageRows.length === 0 ? (
              <tr>
                <td colSpan={10} className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">
                  No hay puntos que coincidan con el filtro actual.
                </td>
              </tr>
            ) : (
              pageRows.map((r) => {
                const effIn = isEffectiveInside(r);
                const isSelected = selectedPointId === r.id;
                const distMeters = r.dist != null ? (r.dist * r.mpp).toFixed(1) : null;
                const roadColor = r.roadColor || r.wayObj?.roadColor;
                const roadType = r.roadType || r.wayObj?.roadType;

                return (
                  <tr
                    key={r.id}
                    onClick={() => onSelectPoint(r.id)}
                    className={`cursor-pointer transition-colors h-10 ${
                      isSelected
                        ? 'bg-[#e4ebf4]/80 dark:bg-[#084793]/25'
                        : 'hover:bg-[#f4f6f9] dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-xs text-slate-500">
                      {r.id}
                    </td>
                    <td className="py-2 px-3 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span>{r.plate || '—'}</span>
                      </div>
                      {(() => {
                        const match = matchById.get(r.id);
                        if (!match) return null;
                        return (
                          <div
                            className="text-[11px] font-normal text-slate-500 dark:text-slate-400 max-w-[220px] truncate"
                            title={`${match.cliente || 'Sin cliente'} · ${match.conductor || 'Sin operador'}`}
                          >
                            {[match.cliente, match.conductor].filter(Boolean).join(' · ')}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {r.lat.toFixed(5)}, {r.lon.toFixed(5)}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      <span>{r.speed || '—'}</span>
                      {r.wayObj?.maxspeed != null && r.speedKmh != null && r.speedKmh > r.wayObj.maxspeed && (
                        <span className="ml-1.5 text-amber-700 dark:text-amber-400 font-semibold">
                          (Lím. {r.wayObj.maxspeed})
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      {!analyzed ? (
                        <span className="text-xs text-slate-500">Pendiente</span>
                      ) : r.manualOverride === null && r.inToleranceOnly ? (
                        <span className="text-xs font-semibold text-amber-600 dark:text-amber-400">
                          {effIn ? 'Dentro (tolerancia)' : 'Revisar (tolerancia)'}
                        </span>
                      ) : effIn ? (
                        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                          Dentro
                        </span>
                      ) : (
                        <span className="text-xs font-semibold text-red-700 dark:text-red-400">
                          Fuera
                        </span>
                      )}
                    </td>
                    <td
                      className="py-2 px-3 text-right font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap"
                      title={distTitle}
                    >
                      {distMeters != null ? `${distMeters} m` : '—'}
                    </td>
                    <td className="py-2 px-3 text-xs text-slate-600 dark:text-slate-400 max-w-[180px] truncate">
                      {r.road || (analyzed ? '—' : 'Sin analizar')}
                    </td>
                    <td className="py-2 px-3 text-xs whitespace-nowrap">
                      {roadColor ? (
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <span
                            className="w-2.5 h-2.5 rounded-full inline-block shrink-0"
                            style={{
                              background:
                                roadColor === 'Azul'
                                  ? '#2563eb'
                                  : roadColor === 'Verde'
                                  ? '#16a34a'
                                  : roadColor === 'Rojo'
                                  ? '#dc2626'
                                  : '#ca8a04',
                            }}
                          />
                          <span className="text-slate-800 dark:text-slate-200">
                            {roadType || 'Carretera'} ({roadColor})
                          </span>
                        </span>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-xs whitespace-nowrap">
                      {!analyzed ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <span
                          className={
                            r.confidence === 'dudosa'
                              ? 'text-amber-700 dark:text-amber-400 font-medium'
                              : 'text-slate-600 dark:text-slate-400'
                          }
                        >
                          {getConfidenceLabel(r.confidence)}
                          {r.inToleranceOnly
                            ? (() => {
                                const ex =
                                  r.satExcessPx != null
                                    ? r.satExcessPx * r.mpp
                                    : r.osmExcessMeters ?? (r.excess != null ? r.excess * r.mpp : null);
                                return ex != null ? ` (+${Math.max(0, ex).toFixed(1)} m)` : '';
                              })()
                            : ''}
                        </span>
                      )}
                    </td>
                    <td
                      className="py-2 px-3 text-right whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          disabled={!analyzed}
                          onClick={() => onOverridePoint(r.id, r.manualOverride === 'in' ? null : 'in')}
                          className={`px-2 py-1 text-xs rounded border transition-colors disabled:opacity-40 ${
                            r.manualOverride === 'in'
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          Dentro
                        </button>
                        <button
                          type="button"
                          disabled={!analyzed}
                          onClick={() => onOverridePoint(r.id, r.manualOverride === 'out' ? null : 'out')}
                          className={`px-2 py-1 text-xs rounded border transition-colors disabled:opacity-40 ${
                            r.manualOverride === 'out'
                              ? 'bg-red-600 text-white border-red-600'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          Fuera
                        </button>
                        {r.manualOverride !== null && (
                          <button
                            type="button"
                            title="Restaurar cálculo automático"
                            onClick={() => onOverridePoint(r.id, null)}
                            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {filtered.length > 0 && (
        <div className="px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
          <span>
            Mostrando {(pageStart + 1).toLocaleString('es-PE')}–
            {Math.min(pageStart + pageRows.length, filtered.length).toLocaleString('es-PE')} de{' '}
            {filtered.length.toLocaleString('es-PE')} puntos
          </span>
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-1.5">
              <span>Por página:</span>
              <select
                value={pageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                className="px-2 py-1 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded text-slate-700 dark:text-slate-200"
              >
                <option value={50}>50</option>
                <option value={100}>100</option>
                <option value={250}>250</option>
              </select>
            </label>
            {totalPages > 1 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="p-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40 hover:bg-slate-100 dark:hover:bg-slate-800"
                  aria-label="Página anterior"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-2 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="p-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40 hover:bg-slate-100 dark:hover:bg-slate-800"
                  aria-label="Página siguiente"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
