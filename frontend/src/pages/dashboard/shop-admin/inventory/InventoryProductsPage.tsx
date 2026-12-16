import React, { useState, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { InventoryTable, TableColumn } from '@/features/inventory/components/InventoryTable';
import { useInventoryFilters } from '@/features/inventory/components/InventoryFilterContext';
import { useProducts } from '@/features/inventory/hooks/useProducts';
import { productService } from '@/features/inventory/services/product.service';
import { InventoryProduct, StockStatus } from '@/features/inventory/types';
import { ProductEditModal } from '@/features/inventory/product/components/ProductEditModal';
import { ProductDeleteDialog } from '@/features/inventory/product/components/ProductDeleteDialog';
import { QuickStockAdjustModal } from '@/features/inventory/components/QuickStockAdjustModal';
import { Loader2, Edit, Trash2, Plus, Printer, Download } from 'lucide-react';
import { usePermissions } from '@/lib/auth/usePermissions';
import { PERMISSIONS } from '@/constants/permissions';
import { useQueryClient } from '@tanstack/react-query';
import { useInventoryStore } from '@/features/inventory/core/inventory.store';
import {
  useInventoryUIStore,
  matchesStockThreshold,
} from '@/features/inventory/store/inventory-ui.store';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { usePrintStore } from '@/lib/printer/print.store';
import { downloadHtmlAsPdf } from '@/lib/printer/pdfExport';
import {
  buildProductInventoryA4Html,
  buildProductInventoryPdfFilename,
} from '@/features/inventory/templates/productInventoryA4Template';
import { useMasterData } from '@/features/inventory/hooks/useMasterData';
import { usePosStore } from '@/features/pos/store/usePosStore';
import { DBInventory } from '@/types/db.types';
import toast from 'react-hot-toast';

interface InventoryProductsPageProps {
  mode?: 'products' | 'restock';
}

/**
 * Compute latest-cost profit and margin % from sale price and latest purchase cost.
 * Approved formula (2026-11-12):
 *   Latest Cost Profit = Sale Price − Latest Purchase Cost (products.purchase_price)
 *   Latest Cost Margin % = (Latest Cost Profit / Sale Price) × 100
 * Returns safe zero values when sale price is zero to avoid division-by-zero.
 * Preserves negative values (loss scenario) accurately.
 */
function computeLatestCostMargin(salePrice: number, purchasePrice: number): { profitAmount: number; marginPct: number } {
  const sp = salePrice || 0;
  const pp = purchasePrice || 0;
  if (sp === 0) return { profitAmount: 0, marginPct: 0 };
  const profitAmount = sp - pp;
  const marginPct = (profitAmount / sp) * 100;
  return { profitAmount, marginPct };
}


export function InventoryProductsPage({ mode = 'products' }: InventoryProductsPageProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const fetchProductsStore = useInventoryStore((state) => state.fetchProducts);
  const addToCart = usePosStore((state) => state.addToCart);

  const { role, hasPermission } = usePermissions();
  // isOrgAdmin: users with full product management authority
  const isOrgAdmin = role === 'SUPER_ADMIN' || role === 'MULTI_ADMIN' || role === 'OWNER' || role === 'ADMIN';
  const normalizedRole = (role || '').toUpperCase();
  // Universal cost visibility: all authenticated internal staff.
  // PUBLIC_USER is explicitly excluded. Backend is the enforcement layer; this
  // mirrors the updated canViewProductCost() policy in product.routes.ts.
  const canViewCost = normalizedRole !== '' && normalizedRole !== 'PUBLIC_USER';
  const canAdjustStock = hasPermission(PERMISSIONS.INVENTORY_EDIT);

  const { filters } = useInventoryFilters();
  const stockThresholdFilter = useInventoryUIStore((s) => s.stockThresholdFilter);
  const pendingVoucherProductIds = useInventoryUIStore((s) => s.pendingVoucherProductIds);
  const [editingProduct, setEditingProduct] = useState<InventoryProduct | null>(null);
  const [deletingProduct, setDeletingProduct] = useState<InventoryProduct | null>(null);
  const [restockProduct, setRestockProduct] = useState<InventoryProduct | null>(null);

  const isVoucherPending = useCallback(
    (p: InventoryProduct) =>
      Boolean(
        (p as any).pendingAdminReview ||
        (p as any).pending_admin_review ||
        (p.id && pendingVoucherProductIds.includes(p.id))
      ),
    [pendingVoucherProductIds]
  );

  const { products, isLoading, error } = useProducts({
    page: 1,
    limit: 50,
    search: filters.search,
    categoryId: filters.categoryId,
    brandId: filters.brandId,
    companyId: filters.companyId,
    colorId: filters.colorId,
    qualityId: filters.qualityId,
  });

  const visibleProducts = useMemo(() => {
    const matched = products.filter((p) => matchesStockThreshold(p.stock, stockThresholdFilter));
    // Pin cashier/manager voucher-added products (pending admin review) to the top
    return [...matched].sort((a, b) => Number(isVoucherPending(b)) - Number(isVoucherPending(a)));
  }, [products, stockThresholdFilter, isVoucherPending]);

  // Export state & context for A4 reporting
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const activeShop = useOrganizationStore((s) => s.activeShop);
  const currentUser = useAuthStore((s) => s.user);

  // Master data lookups for readable filter labels in report header
  const { options: categories } = useMasterData('category');
  const { options: brands } = useMasterData('brand');
  const { options: companies } = useMasterData('company');
  const { options: colors } = useMasterData('color');
  const { options: qualities } = useMasterData('quality');

  // Fetch complete filtered product dataset on demand (preserves active filters & branch context)
  const fetchCompleteFilteredProducts = useCallback(async (): Promise<{
    items: InventoryProduct[];
    categoryLabel?: string;
    brandLabel?: string;
    companyLabel?: string;
    colorLabel?: string;
    qualityLabel?: string;
    searchKeyword?: string;
  }> => {
    // Capture snapshot of current filters to prevent race conditions
    const filterSnapshot = {
      search: filters.search ? String(filters.search).trim() : undefined,
      categoryId: filters.categoryId || undefined,
      brandId: filters.brandId || undefined,
      companyId: filters.companyId || undefined,
      colorId: filters.colorId || undefined,
      qualityId: filters.qualityId || undefined,
    };

    const res = await productService.getProducts({
      page: 1,
      limit: 10000,
      search: filterSnapshot.search,
      categoryId: filterSnapshot.categoryId,
      brandId: filterSnapshot.brandId,
      companyId: filterSnapshot.companyId,
      colorId: filterSnapshot.colorId,
      qualityId: filterSnapshot.qualityId,
    });

    // Resolve human-readable filter names
    const categoryLabel = filterSnapshot.categoryId
      ? categories.find((c: any) => c.id === filterSnapshot.categoryId)?.name || filterSnapshot.categoryId
      : undefined;
    const brandLabel = filterSnapshot.brandId
      ? brands.find((b: any) => b.id === filterSnapshot.brandId)?.name || filterSnapshot.brandId
      : undefined;
    const companyLabel = filterSnapshot.companyId
      ? companies.find((c: any) => c.id === filterSnapshot.companyId)?.name || filterSnapshot.companyId
      : undefined;
    const colorLabel = filterSnapshot.colorId
      ? colors.find((c: any) => c.id === filterSnapshot.colorId)?.name || filterSnapshot.colorId
      : undefined;
    const qualityLabel = filterSnapshot.qualityId
      ? qualities.find((q: any) => q.id === filterSnapshot.qualityId)?.name || filterSnapshot.qualityId
      : undefined;

    return {
      items: res.products || [],
      categoryLabel,
      brandLabel,
      companyLabel,
      colorLabel,
      qualityLabel,
      searchKeyword: filterSnapshot.search,
    };
  }, [filters, categories, brands, companies, colors, qualities]);

  // Handle Print A4 action
  const handlePrintA4 = useCallback(async () => {
    if (isExporting) return;
    setIsExporting(true);
    setExportError(null);

    try {
      const { items, categoryLabel, brandLabel, companyLabel, colorLabel, qualityLabel, searchKeyword } =
        await fetchCompleteFilteredProducts();

      const branchName = activeShop?.branch_name || (activeShop?.code ? `Branch ${activeShop.code}` : undefined);
      const html = buildProductInventoryA4Html(items, {
        shopName: activeShop?.name || 'Niazi Mobile Mart',
        branchName,
        categoryFilter: categoryLabel,
        brandFilter: brandLabel,
        companyFilter: companyLabel,
        colorFilter: colorLabel,
        qualityFilter: qualityLabel,
        searchKeyword: searchKeyword,
        generatedBy: currentUser?.name || currentUser?.username || 'Authorized Staff',
        canViewCost: canViewCost,
      });

      usePrintStore.getState().openPreview({
        html,
        documentType: 'Generic',
        referenceId: `prod_inv_${Date.now()}`,
        title: `Product Inventory Report (${items.length} Records)`,
        paperSize: 'A4',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to generate A4 print preview';
      setExportError(msg);
    } finally {
      setIsExporting(false);
    }
  }, [isExporting, fetchCompleteFilteredProducts, activeShop, currentUser, canViewCost]);

  // Handle Export PDF action
  const handleExportPdf = useCallback(async () => {
    if (isExporting) return;
    setIsExporting(true);
    setExportError(null);

    try {
      const { items, categoryLabel, brandLabel, companyLabel, colorLabel, qualityLabel, searchKeyword } =
        await fetchCompleteFilteredProducts();

      const branchName = activeShop?.branch_name || (activeShop?.code ? `Branch ${activeShop.code}` : undefined);
      const html = buildProductInventoryA4Html(items, {
        shopName: activeShop?.name || 'Niazi Mobile Mart',
        branchName,
        categoryFilter: categoryLabel,
        brandFilter: brandLabel,
        companyFilter: companyLabel,
        colorFilter: colorLabel,
        qualityFilter: qualityLabel,
        searchKeyword: searchKeyword,
        generatedBy: currentUser?.name || currentUser?.username || 'Authorized Staff',
        canViewCost: canViewCost,
      });

      const filename = buildProductInventoryPdfFilename(activeShop?.name || 'product_inventory');
      await downloadHtmlAsPdf(html, filename);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to export A4 PDF document';
      setExportError(msg);
    } finally {
      setIsExporting(false);
    }
  }, [isExporting, fetchCompleteFilteredProducts, activeShop, currentUser, canViewCost]);

  const isRestockMode = mode === 'restock';

  const handleRestockSuccess = async () => {
    setRestockProduct(null);
    // Invalidate React Query caches for products, stock, and dashboard
    await queryClient.invalidateQueries({ queryKey: ['products'] });
    await queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    // Also sync the Zustand inventory store if active
    try {
      await fetchProductsStore();
    } catch {
      // Store sync failure non-blocking
    }
  };

  /**
   * Double-click handler: adds product to active POS cart and navigates directly to POS.
   */
  const handleRowDoubleClick = useCallback((product: InventoryProduct) => {
    const specParts = [
      product.category && product.category !== '-' && product.category.toLowerCase() !== 'uncategorized' ? product.category : '',
      product.quality && product.quality !== '-' ? product.quality : '',
      product.color && product.color !== '-' ? product.color : '',
      product.brand && product.brand !== '-' ? product.brand : '',
      product.company && product.company !== '-' ? product.company : '',
    ].filter(p => Boolean(p && String(p).trim().length > 0));
    const specsSnapshot = specParts.length > 0 ? specParts.join(' • ') : undefined;

    const dbItem: DBInventory = {
      id: product.id,
      sku: product.sku || '',
      barcode: product.barcode || '',
      name: product.name,
      costPrice: product.purchasePrice || product.averageCost || 0,
      salePrice: product.price || 0,
      stock: product.stock ?? 0,
      reservedStock: 0,
      lastUpdated: Date.now(),
      specs: specsSnapshot,
    };

    addToCart(dbItem, false);
    navigate('/dashboard/shop-admin/pos');
    // Ensure the newly added item's quantity input receives focus in POS Cart
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent('pos:focus-cart-item', { detail: { productId: dbItem.id } }));
    }, 150);
  }, [addToCart, navigate]);

  const columns: TableColumn<InventoryProduct>[] = [
    {
      key: 'name',
      label: 'Name',
      render: (row) => (
        <div>
          <div className="font-bold">{row.name}</div>
          {row.sku && <div className="text-xs text-gray-500 font-normal">{row.sku}</div>}
        </div>
      ),
    },
    { key: 'category', label: 'Category' },
    { key: 'brand', label: 'Brand' },
    { key: 'company', label: 'Company' },
    { key: 'color', label: 'Color' },
    { key: 'quality', label: 'Quality' },
    {
      key: 'stock',
      label: 'Stock',
      render: (row) => (
        <div className="flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full flex-shrink-0 ${
              row.status === StockStatus.HEALTHY
                ? 'bg-green-500'
                : row.status === StockStatus.LOW_STOCK
                ? 'bg-yellow-500'
                : 'bg-red-500'
            }`}
          />
          <span className="font-bold">{row.stock}</span>
        </div>
      ),
    },
    // ── Cost columns: visible to all authenticated internal users ──────────────
    ...(canViewCost
      ? [
          {
            key: 'purchasePrice',
            label: 'Purchase',
            render: (row: InventoryProduct) => (
              <span className="font-bold text-blue-600 dark:text-blue-400">
                Rs. {(row.purchasePrice || 0).toLocaleString()}
              </span>
            ),
          },
        ]
      : []),
    // ── Sale price: always visible ────────────────────────────────────────────
    {
      key: 'price',
      label: 'Sale',
      render: (row: InventoryProduct) => (
        <span className="font-bold text-green-600 dark:text-green-400">
          Rs. {(row.price || 0).toLocaleString()}
        </span>
      ),
    },
    // ── Average cost (WAC) + derived margin: visible to all internal users ────
    ...(canViewCost
      ? [
          {
            key: 'averageCost',
            label: 'Avg Cost',
            render: (row: InventoryProduct) => (
              <span className="font-bold text-slate-900 dark:text-slate-100">
                Rs. {(row.averageCost || 0).toLocaleString()}
              </span>
            ),
          },
          {
            // Margin uses latest purchase cost as approved in cost policy (2026-11-12)
            key: 'marginAmount',
            label: 'Margin (Rs.)',
            render: (row: InventoryProduct) => {
              const { profitAmount } = computeLatestCostMargin(row.price || 0, row.purchasePrice || 0);
              return (
                <span className="font-bold text-slate-900 dark:text-slate-100">
                  {(row.price || 0) === 0 ? '—' : `Rs. ${profitAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}`}
                </span>
              );
            },
          },
          {
            key: 'totalValue',
            label: 'Value',
            render: (row: InventoryProduct) => (
              <span className="font-bold text-[#006970] dark:text-[#00B4BB]">
                Rs. {((row.stock || 0) * (row.purchasePrice || 0)).toLocaleString()}
              </span>
            ),
          },
        ]
      : []),
    // ── Action column: strictly permission-controlled ─────────────────────────
    ...(isRestockMode
      ? canAdjustStock
        ? [
            {
              key: 'actions' as const,
              label: 'Action',
              render: (row: InventoryProduct) => (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setRestockProduct(row)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/20 dark:text-[#00B4BB] hover:bg-[#006970]/20 dark:hover:bg-[#006970]/30 transition-colors cursor-pointer"
                    title="Restock Product"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Restock</span>
                  </button>
                </div>
              ),
            },
          ]
        : []
      : isOrgAdmin
      ? [
          {
            key: 'actions' as const,
            label: 'Action',
            render: (row: InventoryProduct) => (
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setEditingProduct(row)}
                  className="inline-flex items-center gap-1 text-[#006970] dark:text-[#00B4BB] hover:underline font-semibold cursor-pointer"
                >
                  <Edit className="w-3.5 h-3.5" />
                  Edit
                </button>
                <button
                  type="button"
                  onClick={() => setDeletingProduct(row)}
                  className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 hover:underline font-semibold cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete
                </button>
              </div>
            ),
          },
        ]
      : []),
  ];

  if (error) {
    return <div className="p-4 text-red-500">Failed to load products.</div>;
  }

  return (
    <div className="flex flex-col h-full bg-white dark:bg-gray-900">
      {/* Action Toolbar */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-800/30">
        <div>
          <span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">
            {isRestockMode ? `Restock Directory (${visibleProducts.length})` : `Products Directory (${visibleProducts.length})`}
          </span>
        </div>

        {/* On-Demand Print & PDF Actions */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handlePrintA4}
            disabled={isExporting}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700/60 disabled:opacity-50 transition-colors shadow-xs cursor-pointer"
            title="Print A4 report of current filtered inventory"
          >
            {isExporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Printer className="w-3.5 h-3.5 text-gray-600 dark:text-gray-400" />}
            <span>Print A4</span>
          </button>

          <button
            type="button"
            onClick={handleExportPdf}
            disabled={isExporting}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700/60 disabled:opacity-50 transition-colors shadow-xs cursor-pointer"
            title="Download A4 PDF of current filtered inventory"
          >
            {isExporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />}
            <span>{isExporting ? 'Exporting...' : 'Export PDF'}</span>
          </button>
        </div>
      </div>

      {/* Export Error Banner */}
      {exportError && (
        <div className="mx-4 mt-2 px-3 py-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/40 rounded-lg text-xs text-red-600 dark:text-red-400 flex items-center justify-between" role="alert">
          <span>{exportError}</span>
          <button type="button" onClick={() => setExportError(null)} className="underline hover:no-underline cursor-pointer ml-3 font-semibold">
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 overflow-hidden relative p-4">
        {isLoading ? (
          <div className="absolute inset-0 flex items-center justify-center bg-white/50 dark:bg-gray-900/50 z-10">
            <Loader2 className="w-8 h-8 animate-spin text-[#006970]" />
          </div>
        ) : null}
        <InventoryTable
          columns={columns}
          data={visibleProducts}
          onRowDoubleClick={handleRowDoubleClick}
          getRowClassName={(row) =>
            isVoucherPending(row)
              ? 'text-emerald-600 dark:text-emerald-400 bg-emerald-50/40 dark:bg-emerald-950/20'
              : ''
          }
        />
      </div>

      {/* Product Edit Modal (Products Mode) */}
      {editingProduct && (
        <ProductEditModal
          product={editingProduct}
          onClose={() => setEditingProduct(null)}
        />
      )}

      {/* Row Hard Delete Dialog (Products Mode) */}
      {deletingProduct && (
        <ProductDeleteDialog
          product={deletingProduct}
          onClose={() => setDeletingProduct(null)}
        />
      )}

      {/* Quick Stock Adjust / Restock Modal (Restock Mode) */}
      {restockProduct && (
        <QuickStockAdjustModal
          product={restockProduct}
          isOpen={true}
          initialMode="RESTOCK"
          onClose={() => setRestockProduct(null)}
          onSuccess={handleRestockSuccess}
        />
      )}
    </div>
  );
}

export default InventoryProductsPage;
