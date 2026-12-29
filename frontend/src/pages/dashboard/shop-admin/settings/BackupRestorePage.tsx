import React from 'react';
import {
  Database,
  HardDrive,
  Clock,
  RotateCcw,
  ShieldCheck,
  AlertTriangle,
  Archive,
  Lock,
  Info,
} from 'lucide-react';

export function BackupRestorePage() {
  return (
    <div className="space-y-6">
      {/* A. Backup Overview & Honest Integration Notice */}
      <div className="bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/60 rounded-xl p-4 flex items-start gap-3">
        <Info className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div>
          <div className="text-sm font-semibold text-amber-900 dark:text-amber-200">
            Backup &amp; Restore Integration Pending (Phase 2)
          </div>
          <p className="text-xs text-amber-800 dark:text-amber-300 mt-1">
            Automated and manual local database backup/restore operations are not yet connected to this frontend.
            Production Cloud SQL data continues to be managed centrally on Google Cloud.
          </p>
        </div>
      </div>

      {/* B. Backup Configuration (Read-Only Future Structure) */}
      <div className="bg-white dark:bg-gray-800/90 rounded-xl border border-gray-200/80 dark:border-gray-700/80 shadow-sm p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-3 border-b border-gray-100 dark:border-gray-700/60">
          <div className="flex items-center gap-2.5">
            <Database className="w-4 h-4 text-[#006970] dark:text-[#33c9cf]" />
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                Backup Configuration
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Planned local branch-server backup policy controls.
              </p>
            </div>
          </div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 self-start sm:self-auto">
            Not Yet Connected
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div className="p-3.5 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200/70 dark:border-gray-700/70 space-y-1">
            <div className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400 font-medium">
              <HardDrive className="w-3.5 h-3.5" />
              Backup Destination
            </div>
            <div className="font-semibold text-gray-800 dark:text-gray-200">Unavailable</div>
            <div className="text-[11px] text-gray-400">Requires local-server bridge</div>
          </div>

          <div className="p-3.5 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200/70 dark:border-gray-700/70 space-y-1">
            <div className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400 font-medium">
              <Clock className="w-3.5 h-3.5" />
              Backup Frequency
            </div>
            <div className="font-semibold text-gray-800 dark:text-gray-200">Unavailable</div>
            <div className="text-[11px] text-gray-400">Scheduler not connected</div>
          </div>

          <div className="p-3.5 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200/70 dark:border-gray-700/70 space-y-1">
            <div className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400 font-medium">
              <Archive className="w-3.5 h-3.5" />
              Retention Policy
            </div>
            <div className="font-semibold text-gray-800 dark:text-gray-200">Unavailable</div>
            <div className="text-[11px] text-gray-400">Configured in Phase 2</div>
          </div>

          <div className="p-3.5 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200/70 dark:border-gray-700/70 space-y-1">
            <div className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400 font-medium">
              <Lock className="w-3.5 h-3.5" />
              Encryption Status
            </div>
            <div className="font-semibold text-gray-800 dark:text-gray-200">Unavailable</div>
            <div className="text-[11px] text-gray-400">Key management pending</div>
          </div>
        </div>
      </div>

      {/* C. Backup History (Genuine Empty State) */}
      <div className="bg-white dark:bg-gray-800/90 rounded-xl border border-gray-200/80 dark:border-gray-700/80 shadow-sm overflow-hidden">
        <div className="p-5 border-b border-gray-100 dark:border-gray-700/60 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
              Backup History
            </h3>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Verified snapshot history will appear here once backup integration is connected.
            </p>
          </div>
        </div>
        <div className="p-10 text-center space-y-2">
          <Archive className="w-8 h-8 text-gray-300 dark:text-gray-600 mx-auto" />
          <div className="text-sm font-semibold text-gray-700 dark:text-gray-300">
            No Backup History Available
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400 max-w-md mx-auto">
            No local backup snapshots have been recorded from this frontend. Real backup records and integrity hashes will appear here after Phase 2 integration.
          </p>
        </div>
      </div>

      {/* D. Restore & Recovery + E. System Readiness */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white dark:bg-gray-800/90 rounded-xl border border-gray-200/80 dark:border-gray-700/80 shadow-sm p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <RotateCcw className="w-4 h-4 text-gray-500" />
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                Restore &amp; Recovery
              </h3>
            </div>
            <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300">
              Unavailable
            </span>
          </div>
          <p className="text-xs text-gray-600 dark:text-gray-400 leading-relaxed">
            Database restore replaces local business records and requires strict pre-restore verification,
            checksum validation, and administrator confirmation. Restore controls are intentionally disabled
            until the Phase 2 Tauri/backend bridge is connected.
          </p>
          <div className="p-3 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-gray-200/70 dark:border-gray-700/70 flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
            <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            <span>Never overwrite an active branch database without a verified pre-restore snapshot.</span>
          </div>
        </div>

        <div className="bg-white dark:bg-gray-800/90 rounded-xl border border-gray-200/80 dark:border-gray-700/80 shadow-sm p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-[#006970] dark:text-[#33c9cf]" />
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                System Readiness
              </h3>
            </div>
          </div>
          <div className="space-y-2.5 text-xs">
            <div className="flex items-center justify-between py-1.5 border-b border-gray-100 dark:border-gray-700/60">
              <span className="text-gray-600 dark:text-gray-300">Rust Desktop Backup/Restore Modules</span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">Present in Backend</span>
            </div>
            <div className="flex items-center justify-between py-1.5 border-b border-gray-100 dark:border-gray-700/60">
              <span className="text-gray-600 dark:text-gray-300">Frontend IPC / HTTP Bridge</span>
              <span className="font-semibold text-amber-700 dark:text-amber-400">Not Connected</span>
            </div>
            <div className="flex items-center justify-between py-1.5">
              <span className="text-gray-600 dark:text-gray-300">Administrator Backup/Restore Actions</span>
              <span className="font-semibold text-gray-500 dark:text-gray-400">Disabled (Phase 2)</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default BackupRestorePage;
