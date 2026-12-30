import React, { useState } from 'react';
import { Lock, RotateCcw, ShieldAlert, X } from 'lucide-react';
import { NmmAlert, NmmBadge, NmmButton } from '@/components/nmm-ui';
import { formatPkr } from '../types/financialReports.types';

interface ClosingApprovalPreviewModalProps {
  isOpen: boolean;
  mode: 'approve' | 'reopen';
  periodLabel: string;
  scopeLabel: string;
  blockingExceptionCount: number;
  isSubmitting?: boolean;
  errorMessage?: string | null;
  summary?: {
    net_sales_revenue: number;
    gross_profit: number;
    net_operating_result: number;
    closing_cash_and_bank: number;
  };
  onClose: () => void;
  onConfirm: (notesOrReason: string) => void;
}

export const ClosingApprovalPreviewModal: React.FC<ClosingApprovalPreviewModalProps> = ({
  isOpen,
  mode,
  periodLabel,
  scopeLabel,
  blockingExceptionCount,
  isSubmitting = false,
  errorMessage = null,
  summary,
  onClose,
  onConfirm,
}) => {
  const [text, setText] = useState('');

  if (!isOpen) return null;

  const isApprove = mode === 'approve';
  const isBlocked = isApprove && blockingExceptionCount > 0;
  const isReasonTooShort = !isApprove && text.trim().length < 5;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="closing-modal-title"
    >
      <div className="bg-surface border border-border rounded-xl shadow-lg w-full max-w-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isApprove ? (
              <Lock className="w-4 h-4 text-primary" />
            ) : (
              <RotateCcw className="w-4 h-4 text-warning" />
            )}
            <h3 id="closing-modal-title" className="text-sm font-bold text-text-primary">
              {isApprove ? 'Approve & Freeze Financial Closing' : 'Reopen Closed Financial Period'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close modal"
            className="p-1 rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <NmmAlert severity={isApprove ? 'info' : 'warning'}>
            {isApprove
              ? 'Approving creates an immutable SHA-256 closing snapshot and audit event in PostgreSQL without resetting or modifying any customer, supplier, cash, or inventory ledger.'
              : 'Reopening marks this closing REOPENED and appends a permanent audit event. The original frozen snapshot and approval history remain preserved.'}
          </NmmAlert>

          {errorMessage && (
            <NmmAlert severity="danger" title="Action Failed">
              {errorMessage}
            </NmmAlert>
          )}

          <div className="grid grid-cols-2 gap-2.5 p-3 rounded-lg bg-surface-hover/50 border border-border">
            <div>
              <div className="text-[11px] text-text-muted">Period</div>
              <div className="font-bold text-text-primary mt-0.5">{periodLabel}</div>
            </div>
            <div>
              <div className="text-[11px] text-text-muted">Scope</div>
              <div className="font-bold text-text-primary mt-0.5">{scopeLabel}</div>
            </div>
          </div>

          {summary && isApprove && (
            <div className="grid grid-cols-2 gap-2 p-3 rounded-lg border border-border">
              <div>
                <span className="text-text-muted">Net Sales Revenue</span>
                <div className="font-bold tabular-nums text-text-primary">{formatPkr(summary.net_sales_revenue)}</div>
              </div>
              <div>
                <span className="text-text-muted">Gross Profit</span>
                <div className="font-bold tabular-nums text-info">{formatPkr(summary.gross_profit)}</div>
              </div>
              <div>
                <span className="text-text-muted">Net Operating Result</span>
                <div className="font-bold tabular-nums text-success">{formatPkr(summary.net_operating_result)}</div>
              </div>
              <div>
                <span className="text-text-muted">Closing Cash &amp; Bank</span>
                <div className="font-bold tabular-nums text-text-primary">{formatPkr(summary.closing_cash_and_bank)}</div>
              </div>
            </div>
          )}

          {isBlocked && (
            <div className="flex items-start gap-2 p-3 rounded-lg bg-danger-light/30 border border-danger/30 text-danger">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <strong>Approval Blocked:</strong> {blockingExceptionCount} unresolved blocking reconciliation error(s) must be resolved before this period can be closed.
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="closing-modal-input" className="block font-semibold text-text-primary">
              {isApprove ? 'Closing Notes (Optional)' : 'Mandatory Reopen Reason (Min. 5 characters)'}
            </label>
            <textarea
              id="closing-modal-input"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={isSubmitting}
              placeholder={
                isApprove
                  ? 'e.g., Cash drawer counted and reconciled; supplier bills verified...'
                  : 'e.g., Late supplier credit note received after initial monthly lock...'
              }
              className="w-full px-3 py-2 rounded-lg border border-border bg-surface text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary"
            />
            {isReasonTooShort && (
              <div className="text-[11px] text-warning">
                Enter at least 5 characters explaining why this closed period is being reopened.
              </div>
            )}
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-border flex items-center justify-between gap-2 bg-surface-hover/30">
          <NmmBadge status={isApprove ? 'primary' : 'warning'}>
            {isApprove ? 'Immutable Snapshot' : 'Audited Reopen'}
          </NmmBadge>
          <div className="flex items-center gap-2">
            <NmmButton variant="outline" size="sm" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </NmmButton>
            <NmmButton
              variant={isApprove ? 'primary' : 'danger'}
              size="sm"
              disabled={isSubmitting || isBlocked || isReasonTooShort}
              onClick={() => onConfirm(text)}
            >
              {isSubmitting
                ? 'Saving...'
                : isApprove
                  ? 'Confirm & Freeze Closing'
                  : 'Confirm Reopen Period'}
            </NmmButton>
          </div>
        </div>
      </div>
    </div>
  );
};
