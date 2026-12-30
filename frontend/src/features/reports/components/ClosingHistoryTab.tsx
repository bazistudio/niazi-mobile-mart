import React, { useState } from 'react';
import { Eye, Loader2, RotateCcw, Search, ShieldCheck, X } from 'lucide-react';
import { NmmAlert, NmmBadge, NmmButton, NmmEmptyState } from '@/components/nmm-ui';
import {
  formatPkr,
  formatPktTimestamp,
  type BalanceSheetSnapshot,
  type ClosingRecordDetailDto,
  type ClosingRecordSummary,
  type FinancialPeriodType,
  type PeriodFlowMetrics,
} from '../types/financialReports.types';
import { financialReportsApi } from '../services/financialReports.api';

interface ClosingHistoryTabProps {
  records: ClosingRecordSummary[];
  typeFilter: 'ALL' | FinancialPeriodType;
  statusFilter: 'ALL' | 'CLOSED' | 'REOPENED';
  search: string;
  onTypeFilterChange: (next: 'ALL' | FinancialPeriodType) => void;
  onStatusFilterChange: (next: 'ALL' | 'CLOSED' | 'REOPENED') => void;
  onSearchChange: (next: string) => void;
  canReopen: boolean;
  onRequestReopen: (record: ClosingRecordSummary) => void;
}

function extractSnapshotMetrics(detail: ClosingRecordDetailDto): {
  flows: Partial<PeriodFlowMetrics>;
  closingBalances: Partial<BalanceSheetSnapshot>;
} {
  const snap = (detail.snapshot_json || {}) as Record<string, any>;
  const flows = (snap.annual_flows || snap.flows || {}) as Partial<PeriodFlowMetrics>;
  const closingBalances = (snap.closing_balances || detail.carry_forward_json || {}) as Partial<BalanceSheetSnapshot>;
  return { flows, closingBalances };
}

export const ClosingHistoryTab: React.FC<ClosingHistoryTabProps> = ({
  records,
  typeFilter,
  statusFilter,
  search,
  onTypeFilterChange,
  onStatusFilterChange,
  onSearchChange,
  canReopen,
  onRequestReopen,
}) => {
  const [viewingId, setViewingId] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<ClosingRecordDetailDto | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const handleOpenSnapshot = async (record: ClosingRecordSummary) => {
    setViewingId(record.id);
    setDetailData(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await financialReportsApi.getClosingDetail(record.id);
      setDetailData(res);
    } catch (err: any) {
      setDetailError(err?.message || 'Failed to load frozen closing snapshot.');
    } finally {
      setDetailLoading(false);
    }
  };

  const handleCloseSnapshot = () => {
    setViewingId(null);
    setDetailData(null);
    setDetailError(null);
  };

  return (
    <div className="space-y-4">
      {/* Audit Filters Bar */}
      <div className="bg-surface rounded-xl border border-border p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div className="relative min-w-[210px] max-w-xs flex-1">
            <Search className="w-3.5 h-3.5 text-text-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search period, approver, hash, reason..."
              aria-label="Search closing history"
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-surface border border-border rounded-lg text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary"
            />
          </div>

          <div className="flex items-center bg-surface-hover p-0.5 rounded-lg border border-border text-xs">
            {(['ALL', 'DAILY', 'MONTHLY', 'ANNUAL'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => onTypeFilterChange(t)}
                className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer ${
                  typeFilter === t ? 'bg-surface text-primary shadow-xs' : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          <select
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as 'ALL' | 'CLOSED' | 'REOPENED')}
            aria-label="Filter by closing status"
            className="px-2.5 py-1.5 text-xs font-semibold bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:border-primary"
          >
            <option value="ALL">Status: All</option>
            <option value="CLOSED">Closed</option>
            <option value="REOPENED">Reopened</option>
          </select>
        </div>

        <NmmBadge status="neutral">
          {records.length} Audit Record{records.length === 1 ? '' : 's'}
        </NmmBadge>
      </div>

      {/* Audit Trail Table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        {records.length === 0 ? (
          <div className="p-6">
            <NmmEmptyState
              icon={<ShieldCheck className="w-8 h-8" />}
              title="No Closing Records Found"
              description="Approved daily, monthly, and annual closing snapshots will appear here with immutable SHA-256 hashes and audit trails."
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border bg-surface-hover/60 text-[11px] font-bold uppercase text-text-secondary">
                  <th className="py-2.5 px-3">Period</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-3">Scope</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-center">Exceptions</th>
                  <th className="py-2.5 px-3">Approved By &amp; Timestamp (PKT)</th>
                  <th className="py-2.5 px-3">Snapshot Hash</th>
                  <th className="py-2.5 px-3">Reopen Audit Trail</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {records.map((rec) => (
                  <tr key={rec.id} className="hover:bg-surface-hover/40 align-top">
                    <td className="py-2.5 px-3 font-mono font-bold text-text-primary whitespace-nowrap">
                      {rec.period_key}
                    </td>
                    <td className="py-2.5 px-3">
                      <NmmBadge status="primary">{rec.period_type}</NmmBadge>
                    </td>
                    <td className="py-2.5 px-3 text-text-primary font-medium">
                      {rec.branch_name || (rec.branch_id ? rec.branch_id : 'All Branches (Consolidated)')}
                    </td>
                    <td className="py-2.5 px-3">
                      <NmmBadge status={rec.status === 'CLOSED' ? 'success' : 'warning'} dot>
                        {rec.status}
                      </NmmBadge>
                    </td>
                    <td className="py-2.5 px-3 text-center tabular-nums font-semibold">
                      {rec.exception_count}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-text-primary">
                        {rec.approved_by_name || rec.approved_by}
                      </div>
                      <div className="text-[11px] text-text-muted tabular-nums">
                        {formatPktTimestamp(rec.approved_at)}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] text-text-secondary whitespace-nowrap">
                      {rec.snapshot_hash.slice(0, 16)}…
                    </td>
                    <td className="py-2.5 px-3 max-w-xs">
                      {rec.status === 'REOPENED' ? (
                        <div className="text-[11px]">
                          <div className="font-semibold text-warning">
                            {rec.reopened_by_name || rec.reopened_by} • {formatPktTimestamp(rec.reopened_at)}
                          </div>
                          <div className="text-text-secondary mt-0.5">{rec.reopen_reason}</div>
                        </div>
                      ) : (
                        <span className="text-[11px] text-text-muted">{rec.notes || '—'}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <NmmButton
                          variant="outline"
                          size="sm"
                          onClick={() => handleOpenSnapshot(rec)}
                          leadingIcon={<Eye className="w-3 h-3" />}
                        >
                          View
                        </NmmButton>
                        {canReopen && rec.status === 'CLOSED' && (
                          <NmmButton
                            variant="ghost"
                            size="sm"
                            onClick={() => onRequestReopen(rec)}
                            leadingIcon={<RotateCcw className="w-3 h-3" />}
                          >
                            Reopen
                          </NmmButton>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Immutable Frozen Snapshot Detail Modal (GET /api/v1/reports/closings/:id) */}
      {viewingId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="frozen-snapshot-viewer-title"
        >
          <div className="bg-surface border border-border rounded-xl shadow-lg w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-center justify-between shrink-0">
              <div>
                <h3 id="frozen-snapshot-viewer-title" className="text-sm font-bold text-text-primary">
                  {detailData
                    ? `Frozen Closing Snapshot — ${detailData.period_type} ${detailData.period_key}`
                    : 'Loading Frozen Closing Snapshot...'}
                </h3>
                {detailData && (
                  <p className="text-[11px] text-text-muted font-mono mt-0.5 break-all">
                    SHA-256: {detailData.snapshot_hash}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={handleCloseSnapshot}
                aria-label="Close snapshot viewer"
                className="p-1 rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs overflow-y-auto flex-1">
              {detailLoading && (
                <div className="flex items-center justify-center gap-2 py-10 text-text-muted">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Retrieving immutable frozen snapshot from database...</span>
                </div>
              )}

              {detailError && (
                <NmmAlert severity="danger" title="Failed to Load Snapshot">
                  {detailError}
                </NmmAlert>
              )}

              {detailData && (() => {
                const { flows, closingBalances } = extractSnapshotMetrics(detailData);
                const liquidFunds =
                  (closingBalances.cash_in_drawers ?? 0) + (closingBalances.bank_and_digital_balance ?? 0);
                return (
                  <>
                    <NmmAlert severity="success" title="Immutable Stored Snapshot">
                      Retrieved directly from <code>financial_period_closings.snapshot_json</code> (scope:{' '}
                      <strong>{detailData.branch_name || 'All Branches (Consolidated)'}</strong>). Not recalculated from live tables.
                    </NmmAlert>

                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                      {[
                        { label: 'Net Sales Revenue', val: formatPkr(flows.net_sales_revenue) },
                        { label: 'Gross Profit', val: formatPkr(flows.gross_profit) },
                        { label: 'Operating Expenses', val: formatPkr(flows.operating_expenses) },
                        { label: 'Net Operating Result', val: formatPkr(flows.net_operating_result) },
                        { label: 'Purchases (Separate)', val: formatPkr(flows.purchases_total) },
                        { label: 'Customer Collections', val: formatPkr(flows.customer_collections) },
                        { label: 'Closing Cash & Bank', val: formatPkr(liquidFunds) },
                        { label: 'Closing Receivables (DR)', val: formatPkr(closingBalances.customer_receivables_dr) },
                        { label: 'Closing Payables', val: formatPkr(closingBalances.supplier_payables) },
                      ].map((row) => (
                        <div key={row.label} className="p-2.5 rounded-lg bg-surface-hover/50 border border-border">
                          <div className="text-[11px] text-text-muted">{row.label}</div>
                          <div className="font-bold tabular-nums text-text-primary mt-0.5">{row.val}</div>
                        </div>
                      ))}
                    </div>

                    {/* Append-Only Audit Event History */}
                    <div className="space-y-2">
                      <h4 className="font-bold text-text-primary uppercase tracking-wider text-[11px]">
                        Append-Only Audit Trail ({detailData.events.length} Event{detailData.events.length === 1 ? '' : 's'})
                      </h4>
                      <div className="divide-y divide-border rounded-lg border border-border overflow-hidden">
                        {detailData.events.map((evt) => (
                          <div key={evt.id} className="p-3 bg-surface-hover/30 flex flex-wrap items-start justify-between gap-2">
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-2">
                                <NmmBadge status={evt.action === 'APPROVED' ? 'success' : 'warning'}>
                                  {evt.action}
                                </NmmBadge>
                                <span className="font-semibold text-text-primary">{evt.actor_name}</span>
                              </div>
                              {evt.reason && (
                                <p className="text-text-secondary mt-1">{evt.reason}</p>
                              )}
                            </div>
                            <span className="text-[11px] text-text-muted tabular-nums">
                              {formatPktTimestamp(evt.created_at)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>

            <div className="px-5 py-3 border-t border-border flex justify-end bg-surface-hover/30 shrink-0">
              <NmmButton variant="primary" size="sm" onClick={handleCloseSnapshot}>
                Close
              </NmmButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
