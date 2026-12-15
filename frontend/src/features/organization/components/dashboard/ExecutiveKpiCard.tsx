import React from 'react';
import { ArrowUpRight, ArrowDownRight } from 'lucide-react';
import { NmmKpiCard, NmmBadge, type NmmKpiCardProps } from '@/components/nmm-ui';

export interface ExecutiveKpiCardProps {
  title: string;
  value: string;
  subtitle: string;
  icon: React.ReactNode;
  accentColor?: 'teal' | 'emerald' | 'rose' | 'amber' | 'blue' | 'slate';
  deltaPct?: number | null;
  /** True when increase is unfavorable (e.g., returns, expenses, payables) */
  invertDeltaColors?: boolean;
  deltaLabel?: string;
  isLoading?: boolean;
  onClick?: () => void;
}

const BORDER_TOP_MAP: Record<NonNullable<ExecutiveKpiCardProps['accentColor']>, string> = {
  teal: 'border-t-2 border-t-[#006970]',
  emerald: 'border-t-2 border-t-emerald-600',
  rose: 'border-t-2 border-t-rose-600',
  amber: 'border-t-2 border-t-amber-600',
  blue: 'border-t-2 border-t-blue-600',
  slate: 'border-t-2 border-t-slate-500',
};

const ACCENT_MAP: Record<NonNullable<ExecutiveKpiCardProps['accentColor']>, NonNullable<NmmKpiCardProps['accent']>> = {
  teal: 'primary',
  emerald: 'success',
  rose: 'danger',
  amber: 'warning',
  blue: 'info',
  slate: 'primary',
};

export const ExecutiveKpiCard: React.FC<ExecutiveKpiCardProps> = ({
  title,
  value,
  subtitle,
  icon,
  accentColor = 'teal',
  deltaPct = null,
  invertDeltaColors = false,
  deltaLabel,
  isLoading = false,
  onClick,
}) => {
  if (isLoading) {
    return (
      <div className={`bg-surface rounded-lg border border-border ${BORDER_TOP_MAP[accentColor]} p-3.5 shadow-xs animate-pulse`}>
        <div className="h-3.5 w-24 bg-surface-hover rounded mb-3" />
        <div className="h-6 w-32 bg-surface-hover rounded mb-2" />
        <div className="h-3 w-28 bg-surface-hover rounded" />
      </div>
    );
  }

  let deltaBadge: React.ReactNode = null;
  if (deltaPct !== null && deltaPct !== undefined && Number.isFinite(deltaPct)) {
    const isUp = deltaPct > 0;
    const isZero = deltaPct === 0;
    const isGood = isZero ? null : invertDeltaColors ? !isUp : isUp;
    const badgeStatus = isGood === null ? 'neutral' : isGood ? 'success' : 'danger';

    deltaBadge = (
      <NmmBadge status={badgeStatus} title={deltaLabel} className="text-[11px] px-1.5 py-0.5 tabular-nums">
        {!isZero && (isUp ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />)}
        {isUp ? `+${deltaPct}%` : `${deltaPct}%`}
      </NmmBadge>
    );
  }

  return (
    <NmmKpiCard
      title={title}
      value={value}
      subtitle={subtitle}
      icon={icon}
      trend={deltaBadge}
      accent={ACCENT_MAP[accentColor]}
      onClick={onClick}
      className={`${BORDER_TOP_MAP[accentColor]} shadow-xs hover:border-primary/50`}
    />
  );
};
