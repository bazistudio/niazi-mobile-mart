import React from 'react';

export interface NmmInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  helperText?: string;
  error?: string;
  leadingIcon?: React.ReactNode;
}

export const NmmInput = React.forwardRef<HTMLInputElement, NmmInputProps>(
  ({ label, helperText, error, leadingIcon, className = '', id, ...rest }, ref) => {
    const inputId = id || (label ? `nmm-input-${label.toLowerCase().replace(/\s+/g, '-')}` : undefined);
    return (
      <div className="flex flex-col gap-1.5 w-full">
        {label && (
          <label htmlFor={inputId} className="text-xs font-semibold text-text-secondary">
            {label}
          </label>
        )}
        <div className="relative flex items-center">
          {leadingIcon && (
            <span className="absolute left-3 text-text-muted pointer-events-none">{leadingIcon}</span>
          )}
          <input
            ref={ref}
            id={inputId}
            aria-invalid={Boolean(error)}
            className={[
              'w-full h-9 rounded-lg border bg-surface text-sm text-text-primary placeholder:text-text-muted transition-colors',
              leadingIcon ? 'pl-9 pr-3' : 'px-3',
              error
                ? 'border-danger focus:outline-none focus:ring-2 focus:ring-danger/30'
                : 'border-border focus:outline-none focus:border-primary focus:ring-2 focus:ring-secondary/30',
              'disabled:bg-[var(--color-disabled-bg)] disabled:text-[var(--color-disabled-text)] disabled:cursor-not-allowed',
              className,
            ].join(' ')}
            {...rest}
          />
        </div>
        {error ? (
          <span className="text-xs font-medium text-danger">{error}</span>
        ) : helperText ? (
          <span className="text-xs text-text-muted">{helperText}</span>
        ) : null}
      </div>
    );
  }
);

NmmInput.displayName = 'NmmInput';
