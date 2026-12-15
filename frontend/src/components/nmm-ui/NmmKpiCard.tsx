import React from 'react';

export interface NmmKpiCardProps {
  title: string;
  value: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  trend?: React.ReactNode;
  accent?: 'primary' | 'success' | 'warning' | 'danger' | 'info';
  onClick?: () => void;
  className?: string;
}

const ACCENT_ICON_BG: Record<NonNullable<NmmKpiCardProps['accent']>, string> = {
  primary: 'bg-[var(--color-primary-subtle)] text-primary',
  success: 'bg-[var(--color-success-subtle)] text-success',
  warning: 'bg-[var(--color-warning-subtle)] text-warning',
  danger: 'bg-[var(--color-danger-subtle)] text-danger',
  info: 'bg-[var(--color-info-subtle)] text-info',
};

export const NmmKpiCard: React.FC<NmmKpiCardProps> = ({
  title,
  value,
  subtitle,
  icon,
  trend,
  accent = 'primary',
  onClick,
  className = '',
}) => {
  const innerContent = (
    <>
      <span className="flex items-start justify-between gap-3 w-full">
        <span className="min-w-0 block">
          <span className="block text-xs font-semibold uppercase tracking-wide text-text-secondary truncate">
            {title}
          </span>
          <span className="block mt-1.5 text-xl font-bold text-text-primary tabular-nums">
            {value}
          </span>
        </span>
        {icon && (
          <span className={`inline-flex items-center justify-center p-2 rounded-lg shrink-0 ${ACCENT_ICON_BG[accent]}`}>
            {icon}
          </span>
        )}
      </span>
      {(subtitle || trend) && (
        <span className="mt-3 pt-2.5 border-t border-border flex items-center justify-between gap-2 text-xs text-text-muted w-full">
          <span className="truncate">{subtitle}</span>
          {trend && <span className="shrink-0 font-semibold">{trend}</span>}
        </span>
      )}
    </>
  );

  const baseClassName = [
    'rounded-xl border border-border bg-surface p-4 transition-colors',
    onClick
      ? 'w-full text-left cursor-pointer hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary/50'
      : '',
    className,
  ].join(' ');

  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={baseClassName}>
        {innerContent}
      </button>
    );
  }

  return <div className={baseClassName}>{innerContent}</div>;
};
