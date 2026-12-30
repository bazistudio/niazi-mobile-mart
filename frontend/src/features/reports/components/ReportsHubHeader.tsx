import React from 'react';
import { Printer, Download, Building2, Clock, RefreshCw } from 'lucide-react';
import { NmmBadge, NmmButton } from '@/components/nmm-ui';
import type { ReportBranchOption } from '../types/financialReports.types';

interface ReportsHubHeaderProps {
  selectedBranchId: string;
  branches: ReportBranchOption[];
  onBranchChange: (branchId: string) => void;
  canSelectAllBranches: boolean;
  periodSummaryLabel: string;
  onRefresh: () => void;
  isRefreshing: boolean;
  onPrintA4: () => void;
  onDownloadPdf: () => void;
  isExportingPdf: boolean;
  canExport: boolean;
  printButtonLabel?: string;
}

export const ReportsHubHeader: React.FC<ReportsHubHeaderProps> = ({
  selectedBranchId,
  branches,
  onBranchChange,
  canSelectAllBranches,
  periodSummaryLabel,
  onRefresh,
  isRefreshing,
  onPrintA4,
  onDownloadPdf,
  isExportingPdf,
  canExport,
  printButtonLabel = 'Print A4',
}) => {
  return (
    <div className="space-y-3">
      {/* Main Title + Scope + Actions Strip */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-text-primary tracking-tight">
              Financial Reports
            </h1>
            <NmmBadge status="success" dot>Live Accounting</NmmBadge>
            <NmmBadge status="neutral">
              <Clock className="w-3 h-3" />
              <span>Asia/Karachi (PKT)</span>
            </NmmBadge>
          </div>
          <p className="text-xs text-text-secondary mt-1">
            Daily branch closing, 12-month ledger reconciliation, and controlled year-end closing workspace •{' '}
            <span className="font-semibold text-text-primary">{periodSummaryLabel}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Branch Scope Selector */}
          <div className="inline-flex items-center gap-1.5 bg-surface border border-border rounded-lg px-2.5 py-1.5">
            <Building2 className="w-3.5 h-3.5 text-text-muted shrink-0" />
            <label htmlFor="reports-branch-scope" className="sr-only">
              Branch Scope
            </label>
            <select
              id="reports-branch-scope"
              value={selectedBranchId}
              onChange={(e) => onBranchChange(e.target.value)}
              disabled={!canSelectAllBranches}
              className="bg-transparent text-xs font-semibold text-text-primary focus:outline-none cursor-pointer disabled:cursor-not-allowed"
            >
              {canSelectAllBranches && (
                <option value="all">All Branches (Consolidated)</option>
              )}
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>

          <NmmButton
            variant="outline"
            size="sm"
            onClick={onRefresh}
            disabled={isRefreshing}
            leadingIcon={<RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />}
          >
            Refresh
          </NmmButton>

          <NmmButton
            variant="outline"
            size="sm"
            onClick={onDownloadPdf}
            disabled={!canExport || isExportingPdf}
            leadingIcon={<Download className="w-3.5 h-3.5" />}
          >
            {isExportingPdf ? 'Exporting...' : 'Download PDF'}
          </NmmButton>

          <NmmButton
            variant="primary"
            size="sm"
            onClick={onPrintA4}
            disabled={!canExport}
            leadingIcon={<Printer className="w-3.5 h-3.5" />}
          >
            {printButtonLabel}
          </NmmButton>
        </div>
      </div>
    </div>
  );
};
