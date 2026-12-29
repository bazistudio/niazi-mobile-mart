import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { AppearancePage } from '@/pages/dashboard/shop-admin/settings/AppearancePage';
import { PrinterSettingsPage } from '@/features/settings/printer/PrinterSettingsPage';
import { RoleAccessPage } from '@/features/settings/components/RoleAccessPage';
import { BackupRestorePage } from '@/pages/dashboard/shop-admin/settings/BackupRestorePage';
import { ShopsManagementPage } from '@/pages/dashboard/organization/ShopsManagementPage';
import { OfflineManagementPanel } from '@/features/offline/components/OfflineManagementPanel';
import {
  Building2,
  ShieldCheck,
  Mail,
  Phone,
  MapPin,
} from 'lucide-react';

const SETTINGS_TABS = [
  { id: 'profile', label: 'Organization Profile' },
  { id: 'branches', label: 'Shops & Branches' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'printer', label: 'Printer' },
  { id: 'roles', label: 'Roles & Access' },
  { id: 'backup', label: 'Backup & Restore' },
  { id: 'offline', label: 'Offline Management' },
] as const;

type SettingsTabId = (typeof SETTINGS_TABS)[number]['id'];

export function OrganizationSettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') || 'profile';
  const activeTab: SettingsTabId = SETTINGS_TABS.some((t) => t.id === rawTab)
    ? (rawTab as SettingsTabId)
    : 'profile';
  const { user } = useAuthStore();

  return (
    <div className="flex flex-col w-full min-w-0">
      {/* Horizontal Top Tab Strip — Matches Products & Stock Page Style */}
      <div className="w-full border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900/80 px-4 sm:px-6 overflow-x-auto">
        <nav aria-label="Settings tabs" className="flex items-center gap-6 min-w-max">
          {SETTINGS_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSearchParams({ tab: tab.id })}
                className={`py-3.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  isActive
                    ? 'border-[#006970] text-[#006970] dark:border-[#33c9cf] dark:text-[#33c9cf] font-semibold'
                    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Full-Width Tab Content Area */}
      <div className="w-full p-4 sm:p-6 min-w-0">
        {activeTab === 'profile' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Summary Card */}
            <div className="bg-white dark:bg-gray-800/90 rounded-xl p-6 border border-gray-200/80 dark:border-gray-700/80 shadow-sm flex flex-col items-center text-center">
              <div className="w-20 h-20 rounded-full bg-primary/10 flex items-center justify-center mb-4 border border-primary/20 shadow-sm overflow-hidden">
                <img src="/logo-circle.png" alt="Niazi Mobile Mart" className="w-full h-full object-cover" />
              </div>
              <h3 className="text-xl font-bold text-gray-900 dark:text-white">
                Niazi Mobile Mart
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                Enterprise Code: <span className="font-mono font-medium text-gray-700 dark:text-gray-300">MAIN</span>
              </p>
              <div className="mt-3 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Verified Organization</span>
              </div>

              <div className="w-full mt-6 pt-6 border-t border-gray-100 dark:border-gray-700/60 space-y-3 text-left text-xs">
                <div className="flex items-center justify-between text-gray-600 dark:text-gray-300">
                  <span className="text-gray-400">Owner</span>
                  <span className="font-medium">{user?.name || 'Administrator'}</span>
                </div>
                <div className="flex items-center justify-between text-gray-600 dark:text-gray-300">
                  <span className="text-gray-400">Account Role</span>
                  <span className="font-medium">{user?.role || 'ADMIN'}</span>
                </div>
                <div className="flex items-center justify-between text-gray-600 dark:text-gray-300">
                  <span className="text-gray-400">Base Currency</span>
                  <span className="font-medium">PKR (Rs)</span>
                </div>
              </div>
            </div>

            {/* Profile Form Columns */}
            <div className="lg:col-span-2 space-y-6">
              <div className="bg-white dark:bg-gray-800/90 rounded-xl p-6 border border-gray-200/80 dark:border-gray-700/80 shadow-sm">
                <div className="flex items-center gap-2 mb-4">
                  <Building2 className="w-5 h-5 text-primary" />
                  <h4 className="text-sm font-semibold text-gray-900 dark:text-white">
                    Organization Information
                  </h4>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div>
                    <label className="block text-gray-500 dark:text-gray-400 mb-1">Organization Name</label>
                    <input
                      type="text"
                      defaultValue="Niazi Mobile Mart"
                      disabled
                      className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-700 dark:text-gray-300 font-medium cursor-not-allowed"
                    />
                  </div>
                  <div>
                    <label className="block text-gray-500 dark:text-gray-400 mb-1">Trading Code</label>
                    <input
                      type="text"
                      defaultValue="NMM-ENTERPRISE-01"
                      disabled
                      className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-700 dark:text-gray-300 font-mono cursor-not-allowed"
                    />
                  </div>
                  <div>
                    <label className="block text-gray-500 dark:text-gray-400 mb-1 flex items-center gap-1">
                      <Mail className="w-3.5 h-3.5" /> Support Email
                    </label>
                    <input
                      type="email"
                      defaultValue="admin@niazimobilemart.com"
                      disabled
                      className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-700 dark:text-gray-300 cursor-not-allowed"
                    />
                  </div>
                  <div>
                    <label className="block text-gray-500 dark:text-gray-400 mb-1 flex items-center gap-1">
                      <Phone className="w-3.5 h-3.5" /> Contact Phone
                    </label>
                    <input
                      type="text"
                      defaultValue="+92 300 0000000"
                      disabled
                      className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-700 dark:text-gray-300 cursor-not-allowed"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-gray-500 dark:text-gray-400 mb-1 flex items-center gap-1">
                      <MapPin className="w-3.5 h-3.5" /> Headquarters Address
                    </label>
                    <input
                      type="text"
                      defaultValue="Main Mobile Market, Pakistan"
                      disabled
                      className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-gray-700 dark:text-gray-300 cursor-not-allowed"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'branches' && <ShopsManagementPage embedded />}
        {activeTab === 'appearance' && <AppearancePage />}
        {activeTab === 'printer' && <PrinterSettingsPage />}
        {activeTab === 'roles' && <RoleAccessPage />}
        {activeTab === 'backup' && <BackupRestorePage />}
        {activeTab === 'offline' && <OfflineManagementPanel />}
      </div>
    </div>
  );
}

export default OrganizationSettingsPage;
