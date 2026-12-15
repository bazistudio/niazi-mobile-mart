import React from 'react';

export interface NmmEmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}

export const NmmEmptyState: React.FC<NmmEmptyStateProps> = ({
  icon,
  title,
  description,
  action,
  className = '',
}) => (
  <div
    className={[
      'flex flex-col items-center justify-center text-center rounded-xl border border-dashed border-border bg-surface p-8',
      className,
    ].join(' ')}
  >
    {icon && <div className="mb-3 text-text-muted">{icon}</div>}
    <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
    {description && <p className="mt-1 text-xs text-text-secondary max-w-sm">{description}</p>}
    {action && <div className="mt-4">{action}</div>}
  </div>
);
