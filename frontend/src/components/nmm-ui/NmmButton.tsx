import React from 'react';
import { Loader2 } from 'lucide-react';

export type NmmButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
export type NmmButtonSize = 'sm' | 'md' | 'lg';

export interface NmmButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: NmmButtonVariant;
  size?: NmmButtonSize;
  loading?: boolean;
  leadingIcon?: React.ReactNode;
  trailingIcon?: React.ReactNode;
}

const VARIANT_CLASSES: Record<NmmButtonVariant, string> = {
  primary:
    'bg-primary text-white hover:bg-primary-hover active:bg-primary-active border border-transparent shadow-xs',
  secondary:
    'bg-secondary text-white hover:opacity-90 active:opacity-80 border border-transparent',
  outline:
    'bg-surface text-text-primary border border-border hover:bg-surface-hover',
  ghost:
    'bg-transparent text-text-secondary hover:bg-surface-hover hover:text-text-primary border border-transparent',
  danger:
    'bg-danger text-white hover:opacity-90 active:opacity-80 border border-transparent',
};

const SIZE_CLASSES: Record<NmmButtonSize, string> = {
  sm: 'h-8 px-3 text-xs gap-1.5 rounded-md',
  md: 'h-9 px-4 text-sm gap-2 rounded-lg',
  lg: 'h-11 px-5 text-sm gap-2 rounded-lg',
};

export const NmmButton = React.forwardRef<HTMLButtonElement, NmmButtonProps>(
  (
    {
      variant = 'primary',
      size = 'md',
      loading = false,
      disabled,
      leadingIcon,
      trailingIcon,
      className = '',
      children,
      type = 'button',
      ...rest
    },
    ref
  ) => {
    const isDisabled = disabled || loading;
    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        className={[
          'inline-flex items-center justify-center font-semibold transition-colors cursor-pointer',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary/50',
          'disabled:opacity-50 disabled:cursor-not-allowed',
          VARIANT_CLASSES[variant],
          SIZE_CLASSES[size],
          className,
        ].join(' ')}
        {...rest}
      >
        {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" /> : leadingIcon}
        {children && <span>{children}</span>}
        {!loading && trailingIcon}
      </button>
    );
  }
);

NmmButton.displayName = 'NmmButton';
