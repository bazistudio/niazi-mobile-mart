import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Headphones,
  RefreshCw,
  AlertCircle,
  AlertTriangle,
  Building2,
  Boxes,
  DollarSign,
  TrendingUp,
  RotateCcw,
  Plus,
  Loader2,
  Tag,
  Power,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { OrganizationPageShell } from '@/features/dashboard/components/organization/OrganizationPageShell';
import { Card, Badge, Button } from '@/components/ui';
import { httpClient } from '@/lib/http/httpClient';
import {
  salesAnalyticsApi,
  type SaAccessoriesAnalyticsReport,
} from '@/features/sales-analytics/services/salesAnalytics.api';
import { salesApi, type MappedSaleOrder } from '@/services/sales.api';
import { productService } from '@/features/inventory/services/product.service';
import type { Branch, AccessoryCategory } from '@/lib/tauri/tauriClient';

export function OrganizationAccessoriesPage() {
  // Dynamic organization branches (never hardcoded)
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(true);

  // Filters
  const [selectedBranchId, setSelectedBranchId] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');

  // Analytics & sales state
  const [report, setReport] = useState<SaAccessoriesAnalyticsReport | null>(null);
  const [reportLoading, setReportLoading] = useState(true);
  const [reportError, setReportError] = useState<string | null>(null);

  const [sales, setSales] = useState<MappedSaleOrder[]>([]);
  const [salesLoading, setSalesLoading] = useState(true);
  const [salesError, setSalesError] = useState<string | null>(null);

  // Organization-scoped Accessories subcategories
  const [categories, setCategories] = useState<AccessoryCategory[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState(true);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [isCreatingCategory, setIsCreatingCategory] = useState(false);
  const [togglingCategoryId, setTogglingCategoryId] = useState<string | null>(null);

  // Guard against stale async responses after filter changes
  const requestSeqRef = useRef(0);

  const loadBranchesAndCategories = useCallback(async () => {
    setBranchesLoading(true);
    setCategoriesLoading(true);
    try {
      const [branchList, catList] = await Promise.all([
        httpClient.get<Branch[]>('/api/v1/branches').catch(() => []),
        productService.getAccessoryCategories(true).catch(() => []),
      ]);
      setBranches(Array.isArray(branchList) ? branchList : []);
      setCategories(Array.isArray(catList) ? catList : []);
    } finally {
      setBranchesLoading(false);
      setCategoriesLoading(false);
    }
  }, []);

  const loadReportAndSales = useCallback(async () => {
    const seq = ++requestSeqRef.current;

    // Clear stale data immediately when scope/filters change so previous branch data is never shown as current
    setReport(null);
    setReportError(null);
    setReportLoading(true);

    setSales([]);
    setSalesError(null);
    setSalesLoading(true);

    const analyticsFilters = {
      branch_id: selectedBranchId || null,
      start_date: startDate || null,
      end_date: endDate || null,
      accessory_category_id: selectedCategoryId || null,
    };

    const [analyticsRes, salesRes] = await Promise.allSettled([
      salesAnalyticsApi.fetchAccessories(analyticsFilters),
      salesApi.getOrders({
        branchId: selectedBranchId || null,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        domain: 'accessories',
        limit: 100,
      }),
    ]);

    if (seq !== requestSeqRef.current) return;

    if (analyticsRes.status === 'fulfilled') {
      setReport(analyticsRes.value);
    } else {
      setReport(null);
      const msg =
        analyticsRes.reason instanceof Error
          ? analyticsRes.reason.message
          : 'Failed to load organization accessories analytics';
      setReportError(msg);
    }
    setReportLoading(false);

    if (salesRes.status === 'fulfilled') {
      setSales(salesRes.value.data || []);
    } else {
      setSales([]);
      const msg =
        salesRes.reason instanceof Error
          ? salesRes.reason.message
          : 'Failed to load accessories sales history';
      setSalesError(msg);
    }
    setSalesLoading(false);
  }, [selectedBranchId, startDate, endDate, selectedCategoryId]);

  useEffect(() => {
    loadBranchesAndCategories();
  }, [loadBranchesAndCategories]);

  useEffect(() => {
    loadReportAndSales();
  }, [loadReportAndSales]);

  const handleRefreshAll = () => {
    loadBranchesAndCategories();
    loadReportAndSales();
  };

  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newCategoryName.trim();
    if (!trimmed) return;
    setIsCreatingCategory(true);
    try {
      await productService.createAccessoryCategory(trimmed);
      toast.success(`Accessory category "${trimmed}" created`);
      setNewCategoryName('');
      const updated = await productService.getAccessoryCategories(true);
      setCategories(updated);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Failed to create category');
    } finally {
      setIsCreatingCategory(false);
    }
  };

  const handleToggleCategory = async (cat: AccessoryCategory) => {
    setTogglingCategoryId(cat.id);
    try {
      await productService.updateAccessoryCategory(cat.id, { is_active: !cat.is_active });
      toast.success(`${cat.name} ${cat.is_active ? 'deactivated' : 'activated'}`);
      const updated = await productService.getAccessoryCategories(true);
      setCategories(updated);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Failed to update category');
    } finally {
      setTogglingCategoryId(null);
    }
  };

  const branchNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const b of branches) {
      map.set(b.id, b.name);
    }
    return map;
  }, [branches]);

  return (
    <OrganizationPageShell
      title="Accessories"
      description="Organization-wide Accessories inventory valuation, branch comparison, sales history, and subcategory management"
      badge="All Shops"
      action={
        <Button
          variant="outline"
          size="sm"
          onClick={handleRefreshAll}
          className="inline-flex items-center gap-1.5"
        >
          <RefreshCw className="w-4 h-4" />
          Refresh
        </Button>
      }
    >
      {/* Filters Bar */}
      <Card className="p-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">
              Branch Scope
            </label>
            <select
              value={selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value)}
              disabled={branchesLoading}
              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            >
              <option value="">All Branches ({branches.length})</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">
              Accessory Subcategory
            </label>
            <select
              value={selectedCategoryId}
              onChange={(e) => setSelectedCategoryId(e.target.value)}
              disabled={categoriesLoading}
              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            >
              <option value="">All Subcategories</option>
              {categories
                .filter((c) => c.is_active)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">
              Start Date
            </label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">
              End Date
            </label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
          </div>
        </div>
      </Card>

      {/* Organization Overview KPIs */}
      {reportLoading ? (
        <Card className="p-10 flex items-center justify-center text-gray-500 gap-2">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span>Loading organization accessories report...</span>
        </Card>
      ) : reportError ? (
        <Card className="p-8 flex flex-col items-center justify-center text-red-600 gap-2">
          <AlertCircle className="w-6 h-6" />
          <p className="text-sm font-medium">{reportError}</p>
          <Button variant="outline" size="sm" onClick={loadReportAndSales}>
            Retry
          </Button>
        </Card>
      ) : report ? (
        <>
          {report.period_sales.legacy_unverified_units > 0 && (
            <div className="flex items-start gap-3 p-4 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 text-sm">
              <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">Legacy / Classification Unverified Sales Present</p>
                <p className="text-xs mt-0.5">
                  {report.period_sales.legacy_unverified_units} units (Rs.{' '}
                  {report.period_sales.legacy_unverified_revenue.toLocaleString()}) were recorded before
                  immutable Accessories snapshots existed and are intentionally excluded from verified
                  subcategory attribution.
                </p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card className="p-4">
              <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
                <span>Current Stock (SKUs / Qty)</span>
                <Boxes className="w-4 h-4 text-[#006970]" />
              </div>
              <div className="text-xl font-bold text-gray-900 dark:text-white">
                {report.current_inventory.total_stock_quantity.toLocaleString()} pcs
              </div>
              <div className="text-xs text-gray-500 mt-1">
                {report.current_inventory.total_skus} SKUs · {report.current_inventory.low_stock_count} low stock
              </div>
            </Card>

            <Card className="p-4">
              <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
                <span>Stock Valuation</span>
                <DollarSign className="w-4 h-4 text-[#006970]" />
              </div>
              <div className="text-xl font-bold text-gray-900 dark:text-white">
                Rs. {report.current_inventory.total_stock_valuation.toLocaleString()}
              </div>
              <div className="text-xs text-gray-500 mt-1">
                {selectedBranchId ? 'Selected branch' : `Across ${branches.length} branches`}
              </div>
            </Card>

            <Card className="p-4">
              <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
                <span>Period Sales &amp; Gross Profit</span>
                <TrendingUp className="w-4 h-4 text-green-600" />
              </div>
              <div className="text-xl font-bold text-gray-900 dark:text-white">
                Rs. {report.period_sales.total_revenue.toLocaleString()}
              </div>
              <div className="text-xs text-green-600 dark:text-green-400 mt-1">
                Profit: Rs. {report.period_sales.gross_profit.toLocaleString()} (
                {report.period_sales.gross_margin_percent}%) · {report.period_sales.units_sold} units
              </div>
            </Card>

            <Card className="p-4">
              <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
                <span>Period Returns</span>
                <RotateCcw className="w-4 h-4 text-amber-600" />
              </div>
              <div className="text-xl font-bold text-gray-900 dark:text-white">
                Rs. {report.period_returns.total_return_amount.toLocaleString()}
              </div>
              <div className="text-xs text-gray-500 mt-1">
                {report.period_returns.units_returned} units returned
              </div>
            </Card>
          </div>

          {/* Branch Comparison (shown when viewing All Branches) */}
          {report.branch_comparison.length > 0 && (
            <Card className="p-0 overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-800 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-[#006970]" />
                  <h2 className="text-sm font-bold text-gray-900 dark:text-white">
                    Branch Comparison ({report.branch_comparison.length} Branches)
                  </h2>
                </div>
                <span className="text-xs text-gray-500">Click a branch row to filter</span>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800 text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-800/60">
                    <tr>
                      <th className="px-4 py-2.5 text-left font-semibold text-gray-600 dark:text-gray-300">Branch</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Stock Qty</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Stock Valuation</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Period Revenue</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Period Gross Profit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-800 bg-white dark:bg-gray-900">
                    {report.branch_comparison.map((row) => (
                      <tr
                        key={row.branch_id}
                        onClick={() => setSelectedBranchId(row.branch_id)}
                        className="hover:bg-gray-50 dark:hover:bg-gray-800/50 cursor-pointer"
                      >
                        <td className="px-4 py-2.5 font-medium text-gray-900 dark:text-white">
                          {row.branch_name}
                        </td>
                        <td className="px-4 py-2.5 text-right text-gray-700 dark:text-gray-300">
                          {row.stock_quantity.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right text-gray-700 dark:text-gray-300">
                          Rs. {row.stock_valuation.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right font-medium text-gray-900 dark:text-white">
                          Rs. {row.period_revenue.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right text-green-600 dark:text-green-400 font-medium">
                          Rs. {row.period_gross_profit.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {/* Subcategory Breakdown */}
          {report.subcategory_breakdown.length > 0 && (
            <Card className="p-0 overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-800 flex items-center gap-2">
                <Tag className="w-4 h-4 text-[#006970]" />
                <h2 className="text-sm font-bold text-gray-900 dark:text-white">
                  Subcategory Sales Breakdown
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800 text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-800/60">
                    <tr>
                      <th className="px-4 py-2.5 text-left font-semibold text-gray-600 dark:text-gray-300">Subcategory</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Units Sold</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Revenue</th>
                      <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Gross Profit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-800 bg-white dark:bg-gray-900">
                    {report.subcategory_breakdown.map((sub) => (
                      <tr key={sub.category_label}>
                        <td className="px-4 py-2.5 font-medium text-gray-900 dark:text-white">
                          {sub.category_label}
                        </td>
                        <td className="px-4 py-2.5 text-right text-gray-700 dark:text-gray-300">
                          {sub.units_sold.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right text-gray-900 dark:text-white font-medium">
                          Rs. {sub.revenue.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right text-green-600 dark:text-green-400 font-medium">
                          Rs. {sub.gross_profit.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      ) : null}

      {/* Accessories Sales History (Sales only — transfers & adjustments are separate) */}
      <Card className="p-0 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Headphones className="w-4 h-4 text-[#006970]" />
            <h2 className="text-sm font-bold text-gray-900 dark:text-white">
              Accessories Sales History (Latest 100)
            </h2>
          </div>
          <span className="text-xs text-gray-500">Verified Accessories sales snapshots</span>
        </div>
        {salesLoading ? (
          <div className="p-10 flex items-center justify-center text-gray-500 gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading accessories sales...</span>
          </div>
        ) : salesError ? (
          <div className="p-8 text-center text-red-600 text-sm">{salesError}</div>
        ) : sales.length === 0 ? (
          <div className="p-10 text-center text-gray-500 text-sm">
            No accessories sales found for the selected scope and date range.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800 text-sm">
              <thead className="bg-gray-50 dark:bg-gray-800/60">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold text-gray-600 dark:text-gray-300">Invoice</th>
                  <th className="px-4 py-2.5 text-left font-semibold text-gray-600 dark:text-gray-300">Branch</th>
                  <th className="px-4 py-2.5 text-left font-semibold text-gray-600 dark:text-gray-300">Customer</th>
                  <th className="px-4 py-2.5 text-left font-semibold text-gray-600 dark:text-gray-300">Date</th>
                  <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Total</th>
                  <th className="px-4 py-2.5 text-right font-semibold text-gray-600 dark:text-gray-300">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800 bg-white dark:bg-gray-900">
                {sales.map((s) => (
                  <tr key={s.id} className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40">
                    <td className="px-4 py-2.5 font-mono text-xs font-medium text-gray-900 dark:text-white">
                      {s.invoiceNumber}
                    </td>
                    <td className="px-4 py-2.5 text-gray-700 dark:text-gray-300">
                      {branchNameById.get(s.branchId) || s.branchId}
                    </td>
                    <td className="px-4 py-2.5 text-gray-700 dark:text-gray-300">
                      {s.customerName || 'Walk-in Customer'}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-500">
                      {s.createdAt ? new Date(s.createdAt).toLocaleString() : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right font-semibold text-gray-900 dark:text-white">
                      Rs. {Number(s.totalAmount || 0).toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Badge variant={s.paymentStatus === 'PAID' ? 'success' : 'warning'}>
                        {s.paymentStatus}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Organization-Scoped Accessories Category Management */}
      <Card className="p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
          <div>
            <h2 className="text-sm font-bold text-gray-900 dark:text-white">
              Organization Accessories Subcategories
            </h2>
            <p className="text-xs text-gray-500">
              Manage organization-scoped subcategories available across all branches
            </p>
          </div>
          <form onSubmit={handleCreateCategory} className="flex items-center gap-2">
            <input
              type="text"
              value={newCategoryName}
              onChange={(e) => setNewCategoryName(e.target.value)}
              placeholder="New subcategory name..."
              className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
            />
            <Button
              type="submit"
              size="sm"
              disabled={isCreatingCategory || !newCategoryName.trim()}
              className="inline-flex items-center gap-1 bg-[#006970] hover:bg-[#005a60] text-white"
            >
              <Plus className="w-3.5 h-3.5" />
              Add
            </Button>
          </form>
        </div>

        <div className="flex flex-wrap gap-2">
          {categories.map((cat) => (
            <div
              key={cat.id}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 text-sm"
            >
              <span className={cat.is_active ? 'font-medium text-gray-900 dark:text-white' : 'line-through text-gray-400'}>
                {cat.name}
              </span>
              <Badge variant={cat.is_active ? 'success' : 'secondary'}>
                {cat.is_active ? 'Active' : 'Inactive'}
              </Badge>
              <button
                type="button"
                disabled={togglingCategoryId === cat.id}
                onClick={() => handleToggleCategory(cat)}
                title={cat.is_active ? 'Deactivate category' : 'Activate category'}
                className="p-1 rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-500 hover:text-gray-900 dark:hover:text-white"
              >
                <Power className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      </Card>
    </OrganizationPageShell>
  );
}

export default OrganizationAccessoriesPage;
