import React from 'react';
import { ShieldCheck, Activity, AlertCircle } from 'lucide-react';
import { NmmBadge } from '@/components/nmm-ui';
import type { InventoryValuationBasis } from '../types/financialReports.types';

interface InventoryConfidenceBadgeProps {
  basis: InventoryValuationBasis;
  compact?: boolean;
}

export const InventoryConfidenceBadge: React.FC<InventoryConfidenceBadgeProps> = ({
  basis,
  compact = false,
}) => {
  if (basis === 'VERIFIED_SNAPSHOT') {
    return (
      <NmmBadge status="success" dot>
        <ShieldCheck className="w-3 h-3" />
        <span>{compact ? 'Verified Snapshot' : 'Verified Closing Snapshot'}</span>
      </NmmBadge>
    );
  }

  if (basis === 'LIVE_CURRENT') {
    return (
      <NmmBadge status="info" dot>
        <Activity className="w-3 h-3" />
        <span>{compact ? 'Live Current WAC' : 'Live Current Valuation (Not Historical)'}</span>
      </NmmBadge>
    );
  }

  return (
    <NmmBadge status="warning" dot>
      <AlertCircle className="w-3 h-3" />
      <span>{compact ? 'Historical Unavailable' : 'Historical Inventory Unavailable'}</span>
    </NmmBadge>
  );
};
