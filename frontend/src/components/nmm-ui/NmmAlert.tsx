import React from 'react';
import { AlertCircle, CheckCircle2, Info, AlertTriangle } from 'lucide-react';

export type NmmAlertSeverity = 'info' | 'success' | 'warning' | 'danger';

export interface NmmAlertProps {
  severity?: NmmAlertSeverity;
  title?: string;
  children: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}

const SEVERITY_STYLES: Record<NmmAlertSeverity, string> = {
  info: 'bg-[var(--color-info-subtle)] border-info/30 text-text-primary',
  success: 'bg-[var(--color-success-subtle)] border-success/30 text-text-primary',
  warning: 'bg-[var(--color-warning-subtle)] border-warning/30 text-text-primary',
  danger: 'bg-[var(--color-danger-subtle)] border-danger/30 text-text-primary',
};

const SEVERITY_ICONS: Record<NmmAlertSeverity, React.ReactNode> = {
  info: <Info className="w-4 h-4 text-info shrink-0 mt-0.5" />,
  success: <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />,
  warning: <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />,
  danger: <AlertCircle className="w-4 h-4 text-danger shrink-0 mt-0.5" />,
};

export const NmmAlert: React.FC<NmmAlertProps> = ({
  severity = 'info',
  title,
  children,
  action,
  className = '',
}) => (
  <div
    role="alert"
    className={[
      'flex items-start justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm',
      SEVERITY_STYLES[severity],
      className,
    ].join(' ')}
  >
    <div className="flex items-start gap-2.5 min-w-0">
      {SEVERITY_ICONS[severity]}
      <div className="min-w-0">
        {title && <div className="font-semibold text-xs mb-0.5">{title}</div>}
        <div className="text-xs text-text-secondary">{children}</div>
      </div>
    </div>
    {action && <div className="shrink-0">{action}</div>}
  </div>
);
