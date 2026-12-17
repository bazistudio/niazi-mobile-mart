import React from 'react';
import { Route, Navigate } from 'react-router-dom';
import { RoleGuard } from '@/app/guards/RoleGuard';
import { OrganizationDashboardLayout } from '@/features/dashboard/components/organization/OrganizationDashboardLayout';
import { OrganizationDashboardPage } from '@/pages/dashboard/organization/OrganizationDashboardPage';
import { ShopsManagementPage } from '@/pages/dashboard/organization/ShopsManagementPage';
import { StaffManagementPage } from '@/pages/dashboard/organization/StaffManagementPage';
import { OrganizationRepairsPage } from '@/pages/dashboard/organization/OrganizationRepairsPage';
import { OrganizationRolesPage } from '@/pages/dashboard/organization/OrganizationRolesPage';
import { AuditLogsPage } from '@/pages/dashboard/organization/AuditLogsPage';
import { OrganizationReportsPage } from '@/pages/dashboard/organization/OrganizationReportsPage';
import { OrganizationHistoryPage } from '@/pages/dashboard/organization/OrganizationHistoryPage';
import { OrganizationBusinessPage } from '@/pages/dashboard/organization/OrganizationBusinessPage';
import { OrganizationLedgerPage } from '@/pages/dashboard/organization/OrganizationLedgerPage';
import { OrganizationSocialPage } from '@/pages/dashboard/organization/OrganizationSocialPage';
import { OrganizationProductsPage } from '@/pages/dashboard/organization/OrganizationProductsPage';
import { OrganizationMobileInventoryPage } from '@/pages/dashboard/organization/OrganizationMobileInventoryPage';
import { OrganizationAccessoriesPage } from '@/pages/dashboard/organization/OrganizationAccessoriesPage';
import { OrganizationCustomersPage } from '@/pages/dashboard/organization/OrganizationCustomersPage';
import { OrganizationSuppliersPage } from '@/pages/dashboard/organization/OrganizationSuppliersPage';
import { OrganizationProfilePage } from '@/pages/dashboard/organization/OrganizationProfilePage';
import { OrganizationSettingsPage } from '@/pages/dashboard/organization/OrganizationSettingsPage';
import { OrganizationHRPage } from '@/pages/dashboard/organization/OrganizationHRPage';
import { OrganizationProgressReportPage } from '@/pages/dashboard/organization/OrganizationProgressReportPage';
import { CashManagementPage } from '@/pages/dashboard/shop-admin/CashManagementPage';
import { SalesAnalyticsPage } from '@/pages/dashboard/organization/SalesAnalyticsPage';

export const organizationRoutes = (
  <Route element={<RoleGuard allowedRoles={['SUPER_ADMIN', 'MULTI_ADMIN', 'OWNER', 'ADMIN']} fallbackPath="/dashboard/shop-admin" />}>
    <Route path="organization" element={<OrganizationDashboardLayout />}>
      {/* 1. Dashboard */}
      <Route index element={<OrganizationDashboardPage />} />
      
      {/* 2. Shops (Moved to Settings) */}
      <Route path="shops" element={<Navigate to="/dashboard/organization/settings?tab=branches" replace />} />
      
      {/* 3. Employees (with legacy staff alias) */}
      <Route path="employees" element={<StaffManagementPage />} />
      <Route path="staff" element={<Navigate to="/dashboard/organization/employees" replace />} />

      {/* Repairs */}
      <Route path="repairs" element={<OrganizationRepairsPage />} />
      
      {/* 4. Audit Log */}
      <Route path="audit-logs" element={<AuditLogsPage />} />
      
      {/* Organization Profile (Moved to Settings) */}
      <Route path="profile" element={<Navigate to="/dashboard/organization/settings?tab=profile" replace />} />
      
      {/* Roles (Consolidated into Settings) */}
      <Route path="roles" element={<Navigate to="/dashboard/organization/settings?tab=roles" replace />} />
      
      {/* 7. Reports */}
      <Route path="reports" element={<OrganizationReportsPage />} />
      
      {/* 8. History */}
      <Route path="history" element={<OrganizationHistoryPage />} />
      
      {/* 9. Business */}
      <Route path="business" element={<OrganizationBusinessPage />} />
      
      {/* 10. Ledger */}
      <Route path="ledger" element={<OrganizationLedgerPage />} />
      
      {/* Cash Management — All Branches */}
      <Route path="cash" element={<CashManagementPage />} />

      {/* 11. Analytics — Legacy alias redirects to Sales Analytics */}
      <Route path="analytics" element={<Navigate to="/dashboard/organization/sales-analytics" replace />} />

      {/* Sales Analytics — Phase 1 frontend module */}
      <Route path="sales-analytics" element={<SalesAnalyticsPage />} />
      
      {/* 12. Social */}
      <Route path="social" element={<OrganizationSocialPage />} />
      
      {/* 13. Products */}
      <Route path="products" element={<OrganizationProductsPage />} />

      {/* Mobile Inventory */}
      <Route path="mobile-inventory" element={<OrganizationMobileInventoryPage />} />

      {/* Accessories */}
      <Route path="accessories" element={<OrganizationAccessoriesPage />} />
      
      {/* 14. Customers */}
      <Route path="customers" element={<OrganizationCustomersPage />} />
      
      {/* 15. Suppliers */}
      <Route path="suppliers" element={<OrganizationSuppliersPage />} />

      {/* 16. HR — Real staff data, preview-only salary/advances */}
      <Route path="hr" element={<OrganizationHRPage />} />

      {/* 17. Progress Report — Real mechanic data, other roles pending backend */}
      <Route path="progress-report" element={<OrganizationProgressReportPage />} />

      {/* 18. Settings */}
      <Route path="settings" element={<OrganizationSettingsPage />} />
    </Route>
  </Route>
);

export default organizationRoutes;
