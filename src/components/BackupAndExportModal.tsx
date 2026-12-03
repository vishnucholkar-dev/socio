import React, { useEffect, useState } from 'react';
import { ApartmentData } from '../types/apartment';
import { exportApartmentDataBackup, importApartmentDataBackup } from '../services/storage';
import { exportAnnualExcelClient } from '../services/excelExport';
import {
  getBackupExportFileName,
  listRecentBackupExports,
  saveBackupExport
} from '../services/backupHistory';
import type { BackupHistoryEntry } from '../services/backupHistory';

interface BackupAndExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  data: ApartmentData;
  onDataImported: (updated: ApartmentData) => void;
}

export const BackupAndExportModal: React.FC<BackupAndExportModalProps> = ({
  isOpen,
  onClose,
  data,
  onDataImported
}) => {
  const [selectedYear, setSelectedYear] = useState<number>(2026);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [recentExports, setRecentExports] = useState<BackupHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setHistoryLoading(true);
    setHistoryError(null);
    listRecentBackupExports()
      .then(entries => {
        if (active) setRecentExports(entries);
      })
      .catch(error => {
        if (active) {
          setRecentExports([]);
          setHistoryError(error instanceof Error ? error.message : 'Could not load recent JSON backups.');
        }
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => { active = false; };
  }, [isOpen]);

  if (!isOpen) return null;

  const triggerJsonDownload = (json: string, fileName: string) => {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleJsonExport = async () => {
    const createdAt = new Date();
    const fileName = getBackupExportFileName(createdAt);
    const jsonStr = exportApartmentDataBackup();
    setIsExporting(true);
    setHistoryError(null);
    setHistoryMessage(null);

    // Start saving history and download synchronously while the browser click gesture is active.
    const historySave = saveBackupExport(jsonStr, fileName, createdAt);
    triggerJsonDownload(jsonStr, fileName);

    try {
      await historySave;
      setRecentExports(await listRecentBackupExports());
      setHistoryMessage('Backup downloaded and saved to recent exports.');
    } catch (error) {
      setHistoryError(error instanceof Error
        ? `Backup downloaded, but could not be saved to recent exports: ${error.message}`
        : 'Backup downloaded, but could not be saved to recent exports.');
    } finally {
      setIsExporting(false);
    }
  };

  const handleRestoreExport = (entry: BackupHistoryEntry) => {
    const createdAt = new Date(entry.createdAt).toLocaleString();
    if (!window.confirm(`Restore the backup from ${createdAt}? This will replace the current apartment data.`)) return;
    try {
      const updated = importApartmentDataBackup(entry.json);
      onDataImported(updated);
      setImportStatus('Backup restored successfully! All data updated.');
      window.setTimeout(() => {
        setImportStatus(null);
        onClose();
      }, 1500);
    } catch (error) {
      setImportStatus(error instanceof Error ? error.message : 'Restore failed.');
    }
  };

  const handleExcelExport = () => {
    exportAnnualExcelClient(data, selectedYear);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
      <div className="bg-white rounded-3xl max-w-xl w-full p-6 sm:p-8 shadow-2xl border border-slate-200">
        <div className="flex items-center justify-between pb-4 border-b border-slate-100">
          <div className="flex items-center space-x-2.5">
            <span className="p-2.5 rounded-2xl bg-emerald-100 text-emerald-800 text-lg font-bold">💾</span>
            <div>
              <h2 className="text-lg font-black text-slate-900">Backup, Restore & Excel Exports</h2>
              <p className="text-xs text-slate-500">Cross-browser backups and multi-sheet annual Excel exports</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 text-xl font-bold"
          >
            ✕
          </button>
        </div>

        <div className="mt-6 space-y-6">
          {/* Section 1: Multi-Sheet Annual Excel Export */}
          <div className="p-5 rounded-2xl bg-emerald-50/50 border border-emerald-200">
            <div className="flex items-center space-x-1.5 mb-2">
              <span className="text-base">📊</span>
              <h3 className="text-xs font-bold text-emerald-950 uppercase tracking-wider">
                Annual Multi-Sheet Excel Export (.xlsx)
              </h3>
            </div>
            <p className="text-xs text-slate-600 mb-3">
              Export complete annual records for the chosen year with distinct sheets for:
              <br />
              • <strong>Expenses & Inflows</strong> (itemized outflows, categories, and payment channels)
              <br />
              • <strong>Water & Flat Collections</strong> (meter readings, consumed liters, and payment status)
              <br />
              • <strong>Monthly Financial Summaries</strong> (opening balances, collections, and closing funds)
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <div className="flex items-center space-x-2">
                <label className="text-xs font-bold text-slate-700">Select Year:</label>
                <select
                  value={selectedYear}
                  onChange={(e) => setSelectedYear(Number(e.target.value))}
                  className="px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer"
                >
                  <option value={2026}>Year 2026</option>
                  <option value={2025}>Year 2025</option>
                  <option value={2024}>Year 2024</option>
                </select>
              </div>

              <button
                type="button"
                onClick={handleExcelExport}
                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-md flex items-center space-x-1.5 transition-all active:scale-95"
              >
                <span>📊</span>
                <span>Download Annual Excel Workbook</span>
              </button>
            </div>
          </div>

          {/* Section 2: Cross-Browser JSON Backup & Migration */}
          <div className="p-5 rounded-2xl bg-slate-50 border border-slate-200">
            <div className="flex items-center space-x-1.5 mb-2">
              <span className="text-base">📦</span>
              <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                Cross-Browser Backup & Restore (JSON)
              </h3>
            </div>
            <p className="text-xs text-slate-500 mb-3">
              Export your society data to seamlessly migrate receipts, open cycles, and expenses across Chrome, Edge, and other devices.
            </p>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => { void handleJsonExport(); }}
                disabled={isExporting}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-900 disabled:opacity-60 disabled:cursor-wait text-white text-xs font-bold rounded-xl transition-all shadow-xs"
              >
                {isExporting ? 'Saving backup…' : '⬇️ Export Backup (JSON)'}
              </button>

              <label className="px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold rounded-xl transition-all cursor-pointer border border-blue-200 shadow-xs">
                <span>⬆️ Import Backup (JSON)</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => {
                    const input = e.currentTarget;
                    const file = input.files?.[0];
                    if (!file) return;
                    if (!window.confirm(`Import “${file.name}” and replace the current apartment data?`)) {
                      input.value = '';
                      return;
                    }
                    input.value = '';
                    setImportStatus(null);
                    const reader = new FileReader();
                    reader.onload = (event) => {
                      const content = event.target?.result as string;
                      if (!content) {
                        setImportStatus('The selected backup file is empty.');
                        return;
                      }
                      try {
                        const updated = importApartmentDataBackup(content);
                        onDataImported(updated);
                        setImportStatus('Backup restored successfully! All data updated.');
                        window.setTimeout(() => {
                          setImportStatus(null);
                          onClose();
                        }, 1500);
                      } catch (err) {
                        setImportStatus(err instanceof Error ? err.message : 'Import failed.');
                      }
                    };
                    reader.onerror = () => setImportStatus('Could not read the selected backup file.');
                    reader.readAsText(file);
                  }}
                />
              </label>

              {importStatus && (
                <span role="status" className={`text-xs font-bold px-3 py-1 rounded-lg ${
                  importStatus.includes('successfully') ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800'
                }`}>
                  {importStatus}
                </span>
              )}
            </div>

            <div className="mt-4 border-t border-slate-200 pt-4">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800">Recent JSON Exports (last 5)</h4>
                {historyLoading && <span className="text-[11px] text-slate-500">Loading…</span>}
              </div>

              {historyError && <p role="alert" className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-800">{historyError}</p>}
              {historyMessage && <p role="status" className="mb-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{historyMessage}</p>}

              {!historyLoading && !historyError && recentExports.length === 0 && (
                <p className="text-xs text-slate-500">No JSON exports in this browser yet. Export a backup to start your history.</p>
              )}

              {recentExports.length > 0 && (
                <ul className="space-y-2">
                  {recentExports.map(entry => (
                    <li key={entry.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-800">{new Date(entry.createdAt).toLocaleString()}</p>
                        <p className="max-w-full break-all text-[11px] text-slate-500">{entry.fileName}</p>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <button
                          type="button"
                          onClick={() => triggerJsonDownload(entry.json, entry.fileName)}
                          className="rounded-lg border border-slate-300 px-3 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
                        >
                          Download
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRestoreExport(entry)}
                          className="rounded-lg bg-blue-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-blue-800"
                        >
                          Restore
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-3 text-[10px] text-slate-500">Recent history is saved only in this browser. Keep downloaded files for a separate copy.</p>
            </div>
          </div>
        </div>

        <div className="mt-6 pt-4 border-t border-slate-100 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
