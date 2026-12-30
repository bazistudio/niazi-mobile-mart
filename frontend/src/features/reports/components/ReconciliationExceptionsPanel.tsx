import React from 'react';
import { AlertTriangle, CheckCircle2, OctagonAlert } from 'lucide-react';
import { NmmBadge } from '@/components/nmm-ui';
import {
  getExceptionTitle,
  type FinancialReconciliationException,
} from '../types/financialReports.types';

interface ReconciliationExceptionsPanelProps {
  exceptions: FinancialReconciliationException[];
  title?: string;
}

export const ReconciliationExceptionsPanel: React.FC<ReconciliationExceptionsPanelProps> = ({
  exceptions,
  title = 'Reconciliation & Readiness Checks',
}) => {
  const blockingCount = exceptions.filter((e) => e.severity === 'ERROR').length;
  const warningCount = exceptions.filter((e) => e.severity === 'WARNING').length;

  return (
    <div className="bg-surface rounded-xl border border-border p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-bold text-text-primary">{title}</h3>
          {blockingCount > 0 ? (
            <NmmBadge status="danger" dot>
              {blockingCount} Blocking Error{blockingCount === 1 ? '' : 's'}
            </NmmBadge>
          ) : warningCount > 0 ? (
            <NmmBadge status="warning" dot>
              {warningCount} Warning{warningCount === 1 ? '' : 's'}
            </NmmBadge>
          ) : (
            <NmmBadge status="success" dot>
              All Checks Clear
            </NmmBadge>
          )}
        </div>
        <span className="text-[11px] text-text-muted">
          Blocking errors prevent period closing approval
        </span>
      </div>

      {exceptions.length === 0 ? (
        <div className="flex items-center gap-2.5 p-3 rounded-lg bg-success-light/40 border border-success/20 text-xs text-text-primary">
          <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
          <span>No open cash register, unattributed branch, or inventory exceptions detected for this period.</span>
        </div>
      ) : (
        <div className="space-y-2">
          {exceptions.map((exc, idx) => {
            const isError = exc.severity === 'ERROR';
            return (
              <div
                key={`${exc.code}-${idx}`}
                className={`flex items-start gap-2.5 p-3 rounded-lg border text-xs ${
                  isError
                    ? 'bg-danger-light/30 border-danger/30'
                    : 'bg-warning-light/30 border-warning/30'
                }`}
              >
                {isError ? (
                  <OctagonAlert className="w-4 h-4 text-danger shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-text-primary">{getExceptionTitle(exc.code)}</span>
                    <NmmBadge status={isError ? 'danger' : 'warning'}>
                      {isError ? 'BLOCKING' : 'WARNING'} ({exc.count})
                    </NmmBadge>
                  </div>
                  <p className="text-text-secondary mt-0.5 leading-relaxed">{exc.message}</p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
