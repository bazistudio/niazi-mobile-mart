import React from 'react';

export type NmmBadgeStatus = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info';

export interface NmmBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  status?: NmmBadgeStatus;
  dot?: boolean;
}

const STATUS_CLASSES: Record<NmmBadgeStatus, string> = {
  neutral: 'bg-surface-hover text-text-secondary border-border',
  primary: 'bg-[var(--color-primary-subtle)] text-primary border-primary/20',
  success: 'bg-[var(--color-success-subtle)] text-success border-success/20',
  warning: 'bg-[var(--color-warning-subtle)] text-warning border-warning/20',
  danger: 'bg-[var(--color-danger-subtle)] text-danger border-danger/20',
  info: 'bg-[var(--color-info-subtle)] text-info border-info/20',
};

const DOT_CLASSES: Record<NmmBadgeStatus, string> = {
  neutral: 'bg-text-muted',
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
};

export const NmmBadge: React.FC<NmmBadgeProps> = ({
  status = 'neutral',
  dot = false,
  className = '',
  children,
  ...rest
}) => (
  <span
    className={[
      'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border',
      STATUS_CLASSES[status],
      className,
    ].join(' ')}
    {...rest}
  >
    {dot && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_CLASSES[status]}`} />}
    {children}
  </span>
);
