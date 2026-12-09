import React, { useState, useEffect, useCallback } from 'react';
import { Link, useLocation, Outlet } from 'react-router-dom';
import toast from 'react-hot-toast';
import { salesApi } from '@/services/sales.api';
import { getQueryClient } from '@/components/providers/ReactQueryProvider';
import { platformAdapter } from '@/lib/platformAdapter';
import { InventoryFilterProvider, useInventoryFilters } from './InventoryFilterContext';
import { InventoryFilterBar } from './InventoryFilterBar';
import {
  useInventoryUIStore,
  STOCK_THRESHOLD_OPTIONS,
  StockThresholdFilter,
  matchesStockThreshold,
} from '@/features/inventory/store/inventory-ui.store';
import { useInventoryStore } from '@/features/inventory/core/inventory.store';
import { useDemandStore } from '@/features/inventory/store/demand.store';
import { usePermissions } from '@/lib/auth/usePermissions';
import { PERMISSIONS } from '@/constants/permissions';
import { useProducts } from '@/features/inventory/hooks/useProducts';

function WorkspaceHeaderActions({
  isOrgAdmin,
  canViewInvestVolume,
  canViewStock,
  isProducts,
  isStock,
  isLowStock,
  isDemand,
  isPurchases,
  isAudit,
}: {
  isOrgAdmin: boolean;
  canViewInvestVolume: boolean;
  canViewStock: boolean;
  isProducts: boolean;
  isStock: boolean;
  isLowStock: boolean;
  isDemand: boolean;
  isPurchases: boolean;
  isAudit: boolean;
}) {
  const [formatInMillions, setFormatInMillions] = useState(false);
  const { setAddProductOpen, stockThresholdFilter, setStockThresholdFilter } = useInventoryUIStore();
  const { filters } = useInventoryFilters();
  const demandCount = useDemandStore((s) => s.demandItems.length);

  // Query products reflecting active filters (Category, Brand, Company, Color, Quality, Search)
  const { products: filteredProducts } = useProducts({
    page: 1,
    limit: 50,
    search: filters.search,
    categoryId: filters.categoryId,
    brandId: filters.brandId,
    companyId: filters.companyId,
    colorId: filters.colorId,
    qualityId: filters.qualityId,
  });

  const thresholdFilteredProducts = (isProducts || isStock || isLowStock)
    ? filteredProducts.filter((p) => matchesStockThreshold(p.stock, stockThresholdFilter))
    : filteredProducts;

  // Calculate live volume of the currently filtered products
  const filteredVolume = thresholdFilteredProducts.reduce(
    (sum, p) => sum + ((p.stock || 0) * (p.purchasePrice || 0)),
    0
  );

  const hasActiveFilters = Boolean(
    filters.search ||
    filters.categoryId ||
    filters.brandId ||
    filters.companyId ||
    filters.colorId ||
    filters.qualityId ||
    ((isProducts || isStock || isLowStock) && stockThresholdFilter !== 'all')
  );

  const formatCurrency = (value: number) => {
    if (formatInMillions) {
      return `Rs. ${(value / 1000000).toFixed(3)}M`;
    }
    return `Rs. ${value.toLocaleString()}`;
  };

  return (
    <div className="px-4 flex items-end justify-between h-14 border-b border-gray-100 dark:border-gray-700/50">
      <nav className="flex space-x-1" aria-label="Tabs">
        <Link
          to="/dashboard/shop-admin/inventory"
          className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
            isProducts
              ? 'border-[#006970] text-[#006970] dark:border-[#00B4BB] dark:text-[#00B4BB]'
              : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
          }`}
        >
          Products
        </Link>

        {canViewStock && (
          <Link
            to="/dashboard/shop-admin/inventory/stock"
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
              isStock
                ? 'border-[#006970] text-[#006970] dark:border-[#00B4BB] dark:text-[#00B4BB]'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
            }`}
          >
            Stock
          </Link>
        )}

        {canViewStock && (
          <Link
            to="/dashboard/shop-admin/inventory/audit"
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
              isAudit
                ? 'border-[#006970] text-[#006970] dark:border-[#00B4BB] dark:text-[#00B4BB]'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
            }`}
          >
            Inventory Audit
          </Link>
        )}

        {isOrgAdmin && (
          <Link
            to="/dashboard/shop-admin/inventory/low-stock"
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              isLowStock
                ? 'border-[#006970] text-[#006970] dark:border-[#00B4BB] dark:text-[#00B4BB]'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
            }`}
          >
            <span>Low Stock</span>
          </Link>
        )}

        {isOrgAdmin && (
          <Link
            to="/dashboard/shop-admin/inventory/demand"
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              isDemand
                ? 'border-[#006970] text-[#006970] dark:border-[#00B4BB] dark:text-[#00B4BB]'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
            }`}
          >
            <span>Demand</span>
            {demandCount > 0 && (
              <span className="inline-flex items-center justify-center px-1.5 py-0.5 text-[10px] font-bold bg-[#006970] text-white rounded-full">
                {demandCount}
              </span>
            )}
          </Link>
        )}

        {isOrgAdmin && (
          <Link
            to="/dashboard/shop-admin/inventory/purchases"
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              isPurchases
                ? 'border-[#006970] text-[#006970] dark:border-[#00B4BB] dark:text-[#00B4BB]'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 dark:text-gray-400 dark:hover:text-gray-300'
            }`}
          >
            <span>Purchases</span>
          </Link>
        )}
      </nav>

      {/* Center Stock Threshold Filter Bar (Products, Stock & Low Stock tabs) */}
      {(isProducts || isStock || isLowStock) && (
        <div className="flex items-center pb-1.5">
          <select
            aria-label="Stock quantity threshold filter"
            value={stockThresholdFilter}
            onChange={(e) => setStockThresholdFilter(e.target.value as StockThresholdFilter)}
            className="px-3 py-1.5 text-sm font-semibold rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 hover:border-[#006970] focus:outline-none focus:ring-2 focus:ring-[#006970]/30 focus:border-[#006970] shadow-xs transition-colors cursor-pointer min-w-[140px]"
          >
            {STOCK_THRESHOLD_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Right Side Actions: Filtered Volume and Add Product */}
      <div className="flex items-center gap-3 pb-1.5">
        {isOrgAdmin && (
          <button
            onClick={() => setAddProductOpen(true)}
            className="px-3 py-1.5 bg-[#006970] hover:bg-[#005a60] text-white text-sm font-medium rounded shadow-sm transition-colors cursor-pointer"
          >
            + Add Product
          </button>
        )}

        {canViewInvestVolume && (
          <button
            onClick={() => setFormatInMillions(!formatInMillions)}
            className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 px-3 py-1.5 rounded shadow-sm flex items-center gap-2 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
            title="Click to toggle millions format"
          >
            <span className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
              {hasActiveFilters ? 'Filtered Invest Volume:' : 'Total Invest Volume:'}
            </span>
            <span className="text-sm font-bold text-[#006970] dark:text-[#00B4BB]">
              {formatCurrency(filteredVolume)}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

export function InventoryWorkspaceLayout({ children }: { children?: React.ReactNode }) {
  const location = useLocation();
  const pathname = location.pathname;
  const { role, hasPermission } = usePermissions();
  const isOrgAdmin = role === 'SUPER_ADMIN' || role === 'MULTI_ADMIN' || role === 'OWNER' || role === 'ADMIN';
  const canViewStock = hasPermission(PERMISSIONS.INVENTORY_VIEW);
  const normalizedRole = (role || '').toUpperCase();
  const canViewInvestVolume = normalizedRole !== '' && normalizedRole !== 'PUBLIC_USER';

  const isProducts = pathname === '/dashboard/shop-admin/inventory';
  const isStock = pathname.includes('/dashboard/shop-admin/inventory/stock');
  const isLowStock = pathname.includes('/dashboard/shop-admin/inventory/low-stock');
  const isDemand = pathname.includes('/dashboard/shop-admin/inventory/demand') || pathname.includes('/dashboard/shop-admin/inventory/import');
  const isPurchases = pathname.includes('/dashboard/shop-admin/inventory/purchases');
  const isAudit = pathname.includes('/dashboard/shop-admin/inventory/audit');

  const isAdminReviewer =
    isOrgAdmin || normalizedRole === 'ADMIN' || normalizedRole === 'SHOP_ADMIN' || normalizedRole === 'OWNER';
  const [pendingReturns, setPendingReturns] = useState<any[]>([]);
  const [reviewBusyId, setReviewBusyId] = useState<string | null>(null);
  const [reviewNotesById, setReviewNotesById] = useState<Record<string, string>>({});

  const loadPendingReturns = useCallback(async () => {
    if (!isAdminReviewer) return;
    try {
      const items = await salesApi.listPendingVoucherReturns();
      setPendingReturns(items);
    } catch {
      // Non-fatal: table or endpoint may be unavailable offline
    }
  }, [isAdminReviewer]);

  useEffect(() => {
    loadPendingReturns();
    if (!isAdminReviewer || typeof window === 'undefined') return;
    const handleRefresh = () => {
      void loadPendingReturns();
    };
    window.addEventListener('inventory-updated', handleRefresh);
    window.addEventListener('focus', handleRefresh);
    return () => {
      window.removeEventListener('inventory-updated', handleRefresh);
      window.removeEventListener('focus', handleRefresh);
    };
  }, [loadPendingReturns, isAdminReviewer, pathname]);

  const handleReviewReturn = async (returnId: string, action: 'APPROVE' | 'REJECT') => {
    if (reviewBusyId) return; // duplicate-action guard
    setReviewBusyId(returnId);
    const notes = reviewNotesById[returnId]?.trim() || undefined;
    try {
      if (action === 'APPROVE') {
        await salesApi.approveVoucherReturn(returnId, notes);
        try {
          const qc = getQueryClient();
          qc.invalidateQueries({ queryKey: ['products'] });
        } catch {
          // Non-fatal
        }
        try {
          void useInventoryStore.getState().fetchProducts();
        } catch {
          // Non-fatal
        }
        platformAdapter.emitEvent('inventory-updated');
        toast.success('Returned voucher stock approved and added to sellable inventory.');
      } else {
        await salesApi.rejectVoucherReturn(returnId, notes);
        toast.success('Returned voucher stock rejected (kept out of sellable inventory).');
      }
      setReviewNotesById((prev) => {
        const next = { ...prev };
        delete next[returnId];
        return next;
      });
      await loadPendingReturns();
    } catch (err: any) {
      toast.error(err?.message || `Failed to ${action.toLowerCase()} returned voucher stock.`);
    } finally {
      setReviewBusyId(null);
    }
  };

  return (
    <InventoryFilterProvider>
      <div className="flex flex-col h-full bg-gray-50 dark:bg-gray-900">
        {/* Compact Workspace Header */}
        <header className="flex-shrink-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 shadow-sm sticky top-0 z-20">
          <WorkspaceHeaderActions
            isOrgAdmin={isOrgAdmin}
            canViewInvestVolume={canViewInvestVolume}
            canViewStock={canViewStock}
            isProducts={isProducts}
            isStock={isStock}
            isLowStock={isLowStock}
            isDemand={isDemand}
            isPurchases={isPurchases}
            isAudit={isAudit}
          />

          {/* Bottom Row: Integrated Filter Bar */}
          {!isAudit && (
            <div className="px-4 h-12 flex items-center">
              <InventoryFilterBar />
            </div>
          )}
        </header>

        {/* Quarantined Returned Voucher Stock — Pending ADMIN Review Strip */}
        {isAdminReviewer && pendingReturns.length > 0 && (
          <div className="mx-4 mt-3 p-3 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wide text-amber-800 dark:text-amber-300">
                Pending Admin Review — Returned Voucher Stock ({pendingReturns.length})
              </span>
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                Quarantined until approved — not yet sellable in POS
              </span>
            </div>
            <div className="flex flex-col gap-1.5 max-h-52 overflow-y-auto">
              {pendingReturns.map((item) => {
                const specs = [item.spec_category, item.spec_brand, item.spec_company, item.spec_quality, item.spec_color]
                  .filter(Boolean)
                  .join(' • ');
                const voucherRef = item.voucher_number || item.voucher_id;
                return (
                  <div
                    key={item.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 rounded-lg bg-white dark:bg-gray-800 border border-amber-200 dark:border-amber-800 text-xs"
                  >
                    <div className="min-w-0 flex flex-col gap-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-gray-900 dark:text-white">{item.product_name_snapshot}</span>
                        {specs && <span className="text-gray-500 dark:text-gray-400">({specs})</span>}
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 text-[10px] font-bold uppercase">
                          {item.return_type || 'RETURN'} · {item.inventory_review_status || 'PENDING_ADMIN_REVIEW'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap text-[11px] text-gray-600 dark:text-gray-400">
                        <span className="font-mono font-semibold text-amber-700 dark:text-amber-300">
                          {item.return_number}
                        </span>
                        <span>·</span>
                        <span>Voucher: <span className="font-mono">{voucherRef}</span></span>
                        <span>·</span>
                        <span className="font-semibold text-gray-800 dark:text-gray-200">Qty: {item.returned_qty}</span>
                        <span>·</span>
                        <span className="font-semibold text-gray-800 dark:text-gray-200">
                          Amount: Rs. {Number(item.return_amount || 0).toLocaleString()}
                        </span>
                        {item.reason && (
                          <>
                            <span>·</span>
                            <span className="italic">Reason: {item.reason}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <input
                        type="text"
                        value={reviewNotesById[item.id] ?? ''}
                        onChange={(e) =>
                          setReviewNotesById((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder="Review note (optional)"
                        disabled={reviewBusyId === item.id}
                        className="h-7 w-36 px-2 rounded-md border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-900 text-[11px] text-gray-800 dark:text-gray-100"
                      />
                      <button
                        type="button"
                        disabled={reviewBusyId !== null}
                        onClick={() => handleReviewReturn(item.id, 'APPROVE')}
                        className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold disabled:opacity-50 cursor-pointer"
                      >
                        Approve Stock
                      </button>
                      <button
                        type="button"
                        disabled={reviewBusyId !== null}
                        onClick={() => handleReviewReturn(item.id, 'REJECT')}
                        className="px-2.5 py-1 rounded-md bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900/40 dark:text-red-300 font-semibold disabled:opacity-50 cursor-pointer"
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Main Content Area */}
        <main className="flex-1 overflow-hidden flex flex-col relative">
          {children || <Outlet />}
        </main>
      </div>
    </InventoryFilterProvider>
  );
}
