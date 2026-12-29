'use client';

import React, { ReactNode } from 'react';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { DailyAttendanceCardModal } from '@/features/hr/components/DailyAttendanceCardModal';

interface DashboardShellProps {
  children: ReactNode;
  variant?: 'default' | 'pos' | 'reports';
}

export const DashboardShell = ({ children, variant = 'default' }: DashboardShellProps) => {
  const user = useAuthStore((s) => s.user);
  const dailyWelcome = useAuthStore((s) => s.dailyWelcome);
  const dismissDailyWelcome = useAuthStore((s) => s.dismissDailyWelcome);

  const welcomeModal = dailyWelcome ? (
    <DailyAttendanceCardModal
      mode="welcome"
      isOpen={Boolean(dailyWelcome)}
      userName={user?.name || user?.username || 'Team Member'}
      welcomeData={dailyWelcome}
      onClose={dismissDailyWelcome}
    />
  ) : null;

  if (variant === 'pos') {
    return (
      <main className="flex-1 overflow-hidden bg-gray-50 dark:bg-gray-950 flex flex-col w-full min-h-0">
        {children}
        {welcomeModal}
      </main>
    );
  }

  return (
    <main className="flex-1 min-h-0 overflow-y-auto custom-scrollbar bg-gray-50 dark:bg-gray-950 transition-colors duration-200">
      <div className="w-full py-5 px-[20px]" style={{ zoom: 0.8 }}>
        {children}
      </div>
      {welcomeModal}
    </main>
  );
};

export default DashboardShell;
