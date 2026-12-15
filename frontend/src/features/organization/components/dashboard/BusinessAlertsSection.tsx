import React from 'react';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import { NmmAlert, NmmBadge } from '@/components/nmm-ui';
import type { BusinessAlertItem } from '../../utils/dashboardCalculations';

interface BusinessAlertsSectionProps {
  alerts: BusinessAlertItem[];
  onNavigate: (href: string) => void;
}

export const BusinessAlertsSection: React.FC<BusinessAlertsSectionProps> = ({
  alerts,
  onNavigate,
}) => {
  if (alerts.length === 0) {
    return (
      <NmmAlert severity="success" title="Operational Health Nominal">
        No critical stockouts, overdue repairs, or elevated return warnings triggered.
      </NmmAlert>
    );
  }

  return (
    <section
      aria-label="Business Alerts and Action Center"
      className="bg-surface rounded-lg border border-border shadow-xs p-3.5"
    >
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-600" />
          <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">
            Action Center ({alerts.length} Active {alerts.length === 1 ? 'Notice' : 'Notices'})
          </h2>
        </div>
        <span className="text-[11px] text-text-muted">
          Deterministic threshold alerts from live ERP tables
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
        {alerts.map((alert) => {
          const sev =
            alert.severity === 'danger'
              ? 'danger'
              : alert.severity === 'warning'
              ? 'warning'
              : 'info';

          return (
            <NmmAlert
              key={alert.id}
              severity={sev}
              title={alert.title}
              className="h-full transition-shadow hover:shadow-xs"
              action={
                <div className="flex flex-col items-end gap-1 shrink-0">
                  <NmmBadge status={sev} className="text-[10px] px-1.5 py-0.5 tabular-nums">
                    {alert.metric}
                  </NmmBadge>
                  <button
                    type="button"
                    onClick={() => onNavigate(alert.href)}
                    aria-label={`View ${alert.title}`}
                    className="inline-flex items-center text-[11px] font-semibold text-primary hover:underline cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary/50"
                  >
                    View <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
              }
            >
              <span className="line-clamp-2">{alert.description}</span>
            </NmmAlert>
          );
        })}
      </div>
    </section>
  );
};
