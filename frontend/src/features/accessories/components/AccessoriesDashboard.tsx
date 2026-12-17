import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Headphones,
  Plus,
  Search,
  RefreshCw,
  AlertCircle,
  Loader2,
  Boxes,
  AlertOctagon,
  ArrowRightLeft,
  PackageCheck,
  Edit3,
  CheckCircle2,
  ShoppingCart,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Button, Badge, Card } from '@/components/ui';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { productService } from '@/features/inventory/services/product.service';
import { salesApi, MappedSaleOrder } from '@/services/sales.api';
import { tauriClient, AccessoryCategory, Branch } from '@/lib/tauri/tauriClient';
import { httpClient } from '@/lib/http/httpClient';
import { InventoryProduct } from '@/features/inventory/types';
import { AddProductDrawer } from '@/features/inventory/components/AddProductDrawer';
import { ProductEditModal } from '@/features/inventory/product/components/ProductEditModal';

type AccessoriesTab = 'INSTOCK' | 'LOWSTOCK' | 'TRANSFER' | 'SOLD';

export const AccessoriesDashboard: React.FC = () => {
  const navigate = useNavigate();
  const activeShop = useOrganizationStore((s) => s.activeShop);
  const activeShopId = useOrganizationStore((s) => s.activeShopId);
  const branchId = activeShopId || activeShop?._id || activeShop?.id || undefined;

  const [activeTab, setActiveTab] = useState<AccessoriesTab>('INSTOCK');

  // Accessories inventory state (strictly domain: 'accessories')
  const [products, setProducts] = useState<InventoryProduct[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Subcategories & filters
  const [categories, setCategories] = useState<AccessoryCategory[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState('');

  // Shared Add/Edit modals
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<InventoryProduct | null>(null);

  // Transfer tab state (reuses existing /api/v1/inventory/transfer)
  const [branches, setBranches] = useState<Branch[]>([]);
  const [transferProductId, setTransferProductId] = useState('');
  const [fromBranchId, setFromBranchId] = useState('');
  const [toBranchId, setToBranchId] = useState('');
  const [transferQty, setTransferQty] = useState<number>(1);
  const [transferReason, setTransferReason] = useState('');
  const [sourceStock, setSourceStock] = useState<number>(0);
  const [loadingSourceStock, setLoadingSourceStock] = useState(false);
  const [isTransferring, setIsTransferring] = useState(false);

  // Sold tab state (strictly domain: 'accessories')
  const [soldOrders, setSoldOrders] = useState<MappedSaleOrder[]>([]);
  const [soldLoading, setSoldLoading] = useState(false);
  const [soldError, setSoldError] = useState<string | null>(null);

  const fetchAccessories = useCallback(async () => {
    setIsLoading(true);
    setFetchError(null);
    try {
      const [res, cats] = await Promise.all([
        productService.getProducts({
          page: 1,
          limit: 500,
          domain: 'accessories',
          accessoryCategoryId: selectedCategoryId || undefined,
          search: searchTerm.trim() || undefined,
        }),
        productService.getAccessoryCategories(false).catch(() => []),
      ]);
      setProducts(res.products);
      setCategories(cats);
    } catch (err: unknown) {
      setFetchError(err instanceof Error ? err.message : 'Failed to load accessories inventory');
    } finally {
      setIsLoading(false);
    }
  }, [selectedCategoryId, searchTerm, branchId]);

  const fetchSoldHistory = useCallback(async () => {
    setSoldLoading(true);
    setSoldError(null);
    try {
      const res = await salesApi.getOrders({
        branchId: branchId || null,
        domain: 'accessories',
        limit: 100,
      });
      setSoldOrders(res.data || []);
    } catch (err: unknown) {
      setSoldError(err instanceof Error ? err.message : 'Failed to load accessories sales history');
    } finally {
      setSoldLoading(false);
    }
  }, [branchId]);

  useEffect(() => {
    fetchAccessories();
  }, [fetchAccessories]);

  useEffect(() => {
    if (activeTab === 'SOLD') {
      fetchSoldHistory();
    }
  }, [activeTab, fetchSoldHistory]);

  useEffect(() => {
    if (activeTab !== 'TRANSFER') return;
    let cancelled = false;
    httpClient
      .get<Branch[]>('/api/v1/branches')
      .then((list) => {
        if (cancelled || !Array.isArray(list) || list.length === 0) return;
        setBranches(list);
        if (!fromBranchId) {
          const src =
            list.find((b) => b.id === branchId) ||
            list.find((b) => b.code === 'MAIN') ||
            list[0];
          setFromBranchId(src.id);
          const dest = list.find((b) => b.id !== src.id);
          if (dest) setToBranchId(dest.id);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeTab, branchId, fromBranchId]);

  useEffect(() => {
    if (activeTab !== 'TRANSFER' || !transferProductId || !fromBranchId) return;
    let cancelled = false;
    setLoadingSourceStock(true);
    tauriClient
      .inventoryGetStock(transferProductId, fromBranchId)
      .then((qty) => {
        if (!cancelled) setSourceStock(qty);
      })
      .catch(() => {
        if (!cancelled) setSourceStock(0);
      })
      .finally(() => {
        if (!cancelled) setLoadingSourceStock(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, transferProductId, fromBranchId]);

  const inStockItems = useMemo(() => products.filter((p) => (p.stock ?? 0) > 0), [products]);
  const lowStockItems = useMemo(
    () => products.filter((p) => (p.stock ?? 0) <= (p.minStockThreshold ?? 5)),
    [products]
  );

  const handleTransferSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferProductId || !fromBranchId || !toBranchId) {
      toast.error('Please select an accessory, source branch, and destination branch.');
      return;
    }
    if (fromBranchId === toBranchId) {
      toast.error('Source and destination branches must be different.');
      return;
    }
    if (!Number.isInteger(transferQty) || transferQty <= 0) {
      toast.error('Transfer quantity must be a positive whole number.');
      return;
    }
    if (transferQty > sourceStock) {
      toast.error(`Insufficient stock at source branch (available: ${sourceStock}).`);
      return;
    }
    setIsTransferring(true);
    try {
      await tauriClient.inventoryTransfer({
        transfer_id: crypto.randomUUID(),
        product_id: transferProductId,
        from_branch_id: fromBranchId,
        to_branch_id: toBranchId,
        quantity: transferQty,
        reason: transferReason.trim() || 'Accessories stock transfer',
        domain: 'accessories',
      });
      toast.success('Accessory stock transferred successfully!');
      setTransferQty(1);
      setTransferReason('');
      fetchAccessories();
      const updatedStock = await tauriClient.inventoryGetStock(transferProductId, fromBranchId).catch(() => 0);
      setSourceStock(updatedStock);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Stock transfer failed');
    } finally {
      setIsTransferring(false);
    }
  };

  const renderProductTable = (list: InventoryProduct[], emptyMessage: string) => {
    if (isLoading) {
      return (
        <div className="flex items-center justify-center py-16 text-gray-500 gap-2">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span>Loading accessories...</span>
        </div>
      );
    }
    if (fetchError) {
      return (
        <div className="flex flex-col items-center justify-center py-12 text-red-600 gap-2">
          <AlertCircle className="w-6 h-6" />
          <p className="text-sm font-medium">{fetchError}</p>
          <Button variant="outline" size="sm" onClick={fetchAccessories}>
            Retry
          </Button>
        </div>
      );
    }
    if (list.length === 0) {
      return (
        <div className="text-center py-14 text-gray-500 dark:text-gray-400">
          <Headphones className="w-10 h-10 mx-auto mb-2 opacity-40" />
          <p className="text-sm">{emptyMessage}</p>
        </div>
      );
    }

    return (
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800 text-sm">
          <thead className="bg-gray-50 dark:bg-gray-800/60">
            <tr>
              <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-300">Accessory</th>
              <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-300">SKU / Barcode</th>
              <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-300">Brand / Quality</th>
              <th className="px-4 py-3 text-right font-semibold text-gray-600 dark:text-gray-300">Stock</th>
              <th className="px-4 py-3 text-right font-semibold text-gray-600 dark:text-gray-300">Sale Price</th>
              <th className="px-4 py-3 text-right font-semibold text-gray-600 dark:text-gray-300">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800 bg-white dark:bg-gray-900">
            {list.map((item) => {
              const isLow = (item.stock ?? 0) <= (item.minStockThreshold ?? 5);
              return (
                <tr key={item.id} className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40">
                  <td className="px-4 py-3">
                    <div className="font-medium text-gray-900 dark:text-white">{item.name}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      {item.company && item.company !== '-' ? `${item.company} · ` : ''}
                      {item.color && item.color !== '-' ? item.color : item.category}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-600 dark:text-gray-300 font-mono text-xs">
                    <div>{item.sku || '—'}</div>
                    {item.barcode && <div className="text-gray-400">{item.barcode}</div>}
                  </td>
                  <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                    <div>{item.brand || '-'}</div>
                    <div className="text-xs text-gray-400">{item.quality || '-'}</div>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Badge variant={item.stock === 0 ? 'danger' : isLow ? 'warning' : 'success'}>
                      {item.stock} pcs
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-white">
                    Rs. {Number(item.price || 0).toLocaleString()}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEditingProduct(item)}
                      className="inline-flex items-center gap-1"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      Edit
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div className="space-y-6 p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/20">
            <Headphones className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Accessories</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Manage accessories inventory, low-stock alerts, branch transfers, and sold history
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              fetchAccessories();
              if (activeTab === 'SOLD') fetchSoldHistory();
            }}
            className="inline-flex items-center gap-1.5"
          >
            <RefreshCw className="w-4 h-4" />
            Refresh
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigate('/dashboard/shop-admin/accessories/pos')}
            className="inline-flex items-center gap-1.5 border-[#006970] text-[#006970] hover:bg-[#006970]/10"
          >
            <ShoppingCart className="w-4 h-4" />
            Accessories POS
          </Button>
          <Button
            size="sm"
            onClick={() => setIsAddOpen(true)}
            className="inline-flex items-center gap-1.5 bg-[#006970] hover:bg-[#005a60] text-white"
          >
            <Plus className="w-4 h-4" />
            Add Accessory
          </Button>
        </div>
      </div>

      {/* Four Tabs matching Mobile Inventory */}
      <div className="flex flex-wrap gap-2 border-b border-gray-200 dark:border-gray-800 pb-3">
        {(
          [
            { id: 'INSTOCK', label: 'In Stock', count: inStockItems.length, icon: Boxes },
            { id: 'LOWSTOCK', label: 'Low Stock', count: lowStockItems.length, icon: AlertOctagon },
            { id: 'TRANSFER', label: 'Transfer', count: null, icon: ArrowRightLeft },
            { id: 'SOLD', label: 'Sold', count: soldOrders.length || null, icon: PackageCheck },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                active
                  ? 'bg-[#006970] text-white shadow-sm'
                  : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
              {tab.count !== null && (
                <span
                  className={`px-1.5 py-0.5 rounded-full text-xs ${
                    active ? 'bg-white/20 text-white' : 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200'
                  }`}
                >
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Filters for INSTOCK / LOWSTOCK */}
      {(activeTab === 'INSTOCK' || activeTab === 'LOWSTOCK') && (
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search accessories by name, SKU, barcode, or brand..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#006970]"
            />
          </div>
          <select
            value={selectedCategoryId}
            onChange={(e) => setSelectedCategoryId(e.target.value)}
            className="px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#006970]"
          >
            <option value="">All Subcategories</option>
            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Tab Content */}
      {activeTab === 'INSTOCK' && (
        <Card className="p-0 overflow-hidden">
          {renderProductTable(inStockItems, 'No in-stock accessories found for the current filters.')}
        </Card>
      )}

      {activeTab === 'LOWSTOCK' && (
        <Card className="p-0 overflow-hidden">
          {renderProductTable(lowStockItems, 'No low-stock or out-of-stock accessories found.')}
        </Card>
      )}

      {activeTab === 'TRANSFER' && (
        <Card className="p-6 max-w-2xl">
          <h2 className="text-base font-bold text-gray-900 dark:text-white mb-1">Transfer Accessory Stock</h2>
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-5">
            Uses the shared branch stock transfer workflow. Only Accessories products are selectable.
          </p>
          <form onSubmit={handleTransferSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Accessory Product *
              </label>
              <select
                value={transferProductId}
                onChange={(e) => setTransferProductId(e.target.value)}
                required
                className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
              >
                <option value="">Select an accessory...</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.sku}) — Stock: {p.stock}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Source Branch *
                </label>
                <select
                  value={fromBranchId}
                  onChange={(e) => setFromBranchId(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                >
                  <option value="">Select source...</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Destination Branch *
                </label>
                <select
                  value={toBranchId}
                  onChange={(e) => setToBranchId(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                >
                  <option value="">Select destination...</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {transferProductId && fromBranchId && (
              <div className="text-xs text-gray-600 dark:text-gray-400">
                Available at source branch:{' '}
                <span className="font-semibold text-gray-900 dark:text-white">
                  {loadingSourceStock ? 'Checking...' : `${sourceStock} pcs`}
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Quantity *
                </label>
                <input
                  type="number"
                  min={1}
                  value={transferQty}
                  onChange={(e) => setTransferQty(Number(e.target.value))}
                  required
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Notes
                </label>
                <input
                  type="text"
                  value={transferReason}
                  onChange={(e) => setTransferReason(e.target.value)}
                  placeholder="Optional transfer note"
                  className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white"
                />
              </div>
            </div>

            <div className="pt-2">
              <Button
                type="submit"
                disabled={isTransferring}
                className="inline-flex items-center gap-2 bg-[#006970] hover:bg-[#005a60] text-white"
              >
                {isTransferring ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                Complete Transfer
              </Button>
            </div>
          </form>
        </Card>
      )}

      {activeTab === 'SOLD' && (
        <Card className="p-0 overflow-hidden">
          {soldLoading ? (
            <div className="flex items-center justify-center py-16 text-gray-500 gap-2">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span>Loading accessories sales history...</span>
            </div>
          ) : soldError ? (
            <div className="flex flex-col items-center justify-center py-12 text-red-600 gap-2">
              <AlertCircle className="w-6 h-6" />
              <p className="text-sm font-medium">{soldError}</p>
              <Button variant="outline" size="sm" onClick={fetchSoldHistory}>
                Retry
              </Button>
            </div>
          ) : soldOrders.length === 0 ? (
            <div className="text-center py-14 text-gray-500 dark:text-gray-400">
              <PackageCheck className="w-10 h-10 mx-auto mb-2 opacity-40" />
              <p className="text-sm">No accessories sales recorded yet.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800 text-sm">
                <thead className="bg-gray-50 dark:bg-gray-800/60">
                  <tr>
                    <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-300">Invoice</th>
                    <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-300">Customer</th>
                    <th className="px-4 py-3 text-left font-semibold text-gray-600 dark:text-gray-300">Date</th>
                    <th className="px-4 py-3 text-right font-semibold text-gray-600 dark:text-gray-300">Total</th>
                    <th className="px-4 py-3 text-right font-semibold text-gray-600 dark:text-gray-300">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800 bg-white dark:bg-gray-900">
                  {soldOrders.map((order) => (
                    <tr key={order.id} className="hover:bg-gray-50/70 dark:hover:bg-gray-800/40">
                      <td className="px-4 py-3 font-mono text-xs font-medium text-gray-900 dark:text-white">
                        {order.invoiceNumber}
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-300">
                        {order.customerName || 'Walk-in Customer'}
                      </td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400 text-xs">
                        {order.createdAt ? new Date(order.createdAt).toLocaleString() : '—'}
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-white">
                        Rs. {Number(order.totalAmount || 0).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Badge variant={order.paymentStatus === 'PAID' ? 'success' : 'warning'}>
                          {order.paymentStatus}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* Shared Product Add Form (all 5 specs + Accessories subcategory) */}
      <AddProductDrawer
        isOpen={isAddOpen}
        onClose={() => setIsAddOpen(false)}
        defaultDomain="accessories"
        onSuccess={fetchAccessories}
      />

      {/* Shared Product Edit Modal */}
      {editingProduct && (
        <ProductEditModal
          product={editingProduct}
          onClose={() => setEditingProduct(null)}
          onSuccess={fetchAccessories}
        />
      )}
    </div>
  );
};
