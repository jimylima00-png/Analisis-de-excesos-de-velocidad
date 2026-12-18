import { AlertTriangle, FileSpreadsheet, Users, X } from 'lucide-react';

interface DailyReportPromptModalProps {
  gpsFileName: string;
  errorText?: string | null;
  onAttachDailyReport: () => void;
  onContinueWithout: () => void;
  onCancel: () => void;
}

export function DailyReportPromptModal({
  gpsFileName,
  errorText,
  onAttachDailyReport,
  onContinueWithout,
  onCancel,
}: DailyReportPromptModalProps) {
  return (
    <div
      className="fixed inset-0 z-[2000] flex items-center justify-center bg-slate-950/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="daily-report-prompt-title"
    >
      <div className="bg-white dark:bg-slate-900 border border-[#b9c1c3] dark:border-slate-800 border-t-4 border-t-[#084793] rounded-xl max-w-md w-full p-5 shadow-xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-[#e4ebf4] dark:bg-[#084793]/30 border border-[#b9c1c3] dark:border-[#084793]/50 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-4.5 h-4.5 text-[#084793] dark:text-[#6fa0d6]" />
            </div>
            <div>
              <h3
                id="daily-report-prompt-title"
                className="text-base font-semibold text-[#052c5c] dark:text-slate-100 leading-snug"
              >
                Añade también el reporte diario
              </h3>
              <p className="text-xs text-[#646f73] dark:text-slate-400 flex items-center gap-1 mt-0.5">
                <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate max-w-[260px]" title={gpsFileName}>
                  {gpsFileName}
                </span>
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onCancel}
            aria-label="Cerrar aviso"
            className="p-1 rounded-lg text-[#7c878b] hover:text-[#052c5c] dark:hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-2.5 text-xs leading-relaxed text-[#5c666a] dark:text-slate-300">
          <p>
            Has subido el reporte de ubicaciones con <strong className="text-[#052c5c] dark:text-slate-100">Latitud y Longitud</strong>, pero todavía no se ha cargado el <strong className="text-[#052c5c] dark:text-slate-100">reporte diario de Clientes y Conductores</strong>.
          </p>
          <p>
            Adjuntarlo permite completar automáticamente las columnas <strong className="text-[#052c5c] dark:text-slate-100">CLIENTE</strong>, <strong className="text-[#052c5c] dark:text-slate-100">OPERACIÓN</strong> y <strong className="text-[#052c5c] dark:text-slate-100">OPERADOR</strong> por placa al exportar el Excel.
          </p>
          <p className="font-semibold text-[#052c5c] dark:text-slate-100 bg-[#e4ebf4]/70 dark:bg-[#084793]/25 border border-[#b9c1c3] dark:border-[#084793]/50 rounded-lg px-3 py-2">
            ¿Estás seguro de continuar con el análisis sin el reporte diario?
          </p>
        </div>

        {errorText && (
          <div className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
            {errorText}
          </div>
        )}

        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-[#b9c1c3] dark:border-slate-700 text-[#5c666a] dark:text-slate-300 hover:bg-[#f4f6f9] dark:hover:bg-slate-800"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onContinueWithout}
            className="px-3.5 py-2 text-xs font-semibold rounded-lg border border-[#7c878b]/60 dark:border-slate-600 bg-[#f4f6f9] dark:bg-slate-800 text-[#052c5c] dark:text-slate-200 hover:bg-[#e4ebf4] dark:hover:bg-slate-700"
          >
            Continuar sin reporte diario
          </button>
          <button
            type="button"
            onClick={onAttachDailyReport}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-[#084793] text-white hover:bg-[#063772]"
          >
            <Users className="w-3.5 h-3.5" />
            Subir reporte diario
          </button>
        </div>
      </div>
    </div>
  );
}
