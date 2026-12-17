'use client';

import React, { useState, useEffect } from 'react';
import { X, Loader2, Save } from 'lucide-react';
import { useInventoryUIStore } from '@/features/inventory/store/inventory-ui.store';
import toast from 'react-hot-toast';
import { InventoryProduct } from '@/features/inventory/types';
import { DynamicMasterSelect } from '@/features/inventory/components/master-data/DynamicMasterSelect';
import { useProducts } from '@/features/inventory/hooks/useProducts';
import { productService } from '@/features/inventory/services/product.service';
import { categoryService } from '@/features/inventory/services/category.service';
import type { AccessoryCategory } from '@/lib/tauri/tauriClient';

export interface ProductEditModalProps {
  product: InventoryProduct;
  onClose: () => void;
  onSuccess?: () => void;
}

export function ProductEditModal({ product, onClose, onSuccess }: ProductEditModalProps) {
  const { updateProduct, isUpdating } = useProducts({ page: 1, limit: 10 }, { enabled: false });
  const [accessoryCategories, setAccessoryCategories] = useState<AccessoryCategory[]>([]);
  const [accTypeIds, setAccTypeIds] = useState<Set<string>>(new Set());
  const [accessoryCategoryDirty, setAccessoryCategoryDirty] = useState(false);

  const [formData, setFormData] = useState({
    name: product.name || '',
    sku: product.sku || '',
    barcode: product.barcode || '',
    description: product.description || '',

    categoryId: product.categoryId || '',
    brandId: product.brandId || '',
    companyId: product.companyId || '',
    colorId: product.colorId || '',
    qualityId: product.qualityId || '',
    accessoryCategoryId: (product as any).accessoryCategoryId || (product as any).accessory_category_id || '',

    // NOTE: quantity is intentionally NOT submitted — use Intake/Adjust for stock changes.
    minStockThreshold: product.minStockThreshold !== undefined ? String(product.minStockThreshold) : '2',

    purchasePrice: product.purchasePrice !== undefined ? String(product.purchasePrice) : '0',
    price: product.price !== undefined ? String(product.price) : '0',

    // Compatible models — loaded from existing product data
    compatibleModels: Array.isArray(product.compatibleModels) ? product.compatibleModels : [],
  });

  const [compatibleModelsInput, setCompatibleModelsInput] = useState(
    Array.isArray(product.compatibleModels) ? product.compatibleModels.join(', ') : ''
  );

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      categoryService.getCategories().catch(() => []),
      productService.getAccessoryCategories(false).catch(() => []),
    ]).then(([cats, accCats]) => {
      if (cancelled) return;
      const accIds = new Set<string>();
      for (const c of cats as any[]) {
        const code = String(c.code || '').toUpperCase();
        const name = String(c.name || '').toLowerCase();
        if (code === 'ACC' || name.includes('accessor')) {
          accIds.add(c.id);
        }
      }
      setAccTypeIds(accIds);
      setAccessoryCategories(accCats);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const isAccessoryType =
    accTypeIds.has(formData.categoryId) ||
    (formData.categoryId === product.categoryId &&
      String(product.category || '').toLowerCase().includes('accessor'));

  // Gate 2 — F-01: Derived price-floor validation.
  // Sale price must be >= purchase price. Equal-to-cost (zero-margin) is valid.
  const parsedPurchasePrice = Number(formData.purchasePrice) || 0;
  const parsedSalePrice = Number(formData.price) || 0;
  const salePriceError =
    parsedSalePrice < parsedPurchasePrice
      ? `Sale price (Rs. ${parsedSalePrice.toLocaleString()}) cannot be less than purchase price (Rs. ${parsedPurchasePrice.toLocaleString()}).`
      : null;

  const handleChange = (field: string, value: any) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.name.trim()) {
      toast.error('Product name is required');
      return;
    }

    // Gate 2 — F-01: Reject below-cost sale price before attempting the API call.
    if (salePriceError) {
      toast.error(salePriceError);
      return;
    }

    // Parse compatible models from comma/newline-separated input
    const parsedModels = compatibleModelsInput
      .split(/[,\n]+/)
      .map((m) => m.trim())
      .filter((m) => m.length > 0);

    try {
      await updateProduct({
        id: product.id,
        data: {
          name: formData.name.trim(),
          sku: formData.sku.trim(),
          barcode: formData.barcode.trim(),
          description: formData.description.trim(),
          categoryId: formData.categoryId,
          brandId: formData.brandId,
          companyId: formData.companyId,
          colorId: formData.colorId,
          qualityId: formData.qualityId,
          // quantity intentionally omitted: stock changes must go through Intake/Adjust
          minStockThreshold: Number(formData.minStockThreshold) || 2,
          purchasePrice: Number(formData.purchasePrice) || 0,
          price: Number(formData.price) || 0,
          compatible_models: parsedModels,
          ...(isAccessoryType && accessoryCategoryDirty
            ? { accessoryCategoryId: formData.accessoryCategoryId || null }
            : {}),
        },
      });

      useInventoryUIStore.getState().clearVoucherProductPending(product.id);
      toast.success(`${formData.name} updated successfully!`);
      onSuccess?.();
      onClose();
    } catch (err) {
      console.error('Failed to update product', err);
      toast.error('Failed to update product');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-gray-900 rounded-2xl shadow-xl w-full max-w-[900px] max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-800/50">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-white">Edit Product: {product.name}</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">Correct mistakes or update company, brand, color, quality, price & stock.</p>
          </div>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-500 dark:hover:text-gray-300 transition-colors p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-6 space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* LEFT COLUMN: Basic Info & Pricing */}
            <div className="space-y-4">
              <h3 className="text-xs font-bold text-gray-900 dark:text-white uppercase tracking-wider border-b border-gray-200 dark:border-gray-800 pb-2">
                1. Basic Information
              </h3>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Product Name *</label>
                <input
                  type="text"
                  value={formData.name}
                  onChange={(e) => handleChange('name', e.target.value)}
                  className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Purchase Price (PKR)</label>
                  <input
                    type="number"
                    value={formData.purchasePrice}
                    onChange={(e) => handleChange('purchasePrice', e.target.value)}
                    className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Sale Price (PKR) *</label>
                  <input
                    type="number"
                    value={formData.price}
                    onChange={(e) => handleChange('price', e.target.value)}
                    className={`block w-full px-3 py-2 border rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm ${
                      salePriceError
                        ? 'border-red-400 dark:border-red-500'
                        : 'border-gray-300 dark:border-gray-600'
                    }`}
                    required
                  />
                  {salePriceError && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">{salePriceError}</p>
                  )}
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Min Stock Alert</label>
                <input
                  type="number"
                  value={formData.minStockThreshold}
                  onChange={(e) => handleChange('minStockThreshold', e.target.value)}
                  className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm"
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">To adjust stock levels use the Intake / Adjust workflow.</p>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">SKU</label>
                  <input
                    type="text"
                    value={formData.sku}
                    onChange={(e) => handleChange('sku', e.target.value)}
                    className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Barcode</label>
                  <input
                    type="text"
                    value={formData.barcode}
                    onChange={(e) => handleChange('barcode', e.target.value)}
                    className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Description</label>
                <textarea
                  value={formData.description}
                  onChange={(e) => handleChange('description', e.target.value)}
                  rows={3}
                  className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm resize-none"
                />
              </div>
            </div>

            {/* RIGHT COLUMN: Product Classification */}
            <div className="space-y-4">
              <h3 className="text-xs font-bold text-gray-900 dark:text-white uppercase tracking-wider border-b border-gray-200 dark:border-gray-800 pb-2">
                2. Product Classification
              </h3>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Type *</label>
                <DynamicMasterSelect
                  showAddButton
                  hideAllOption
                  entity="category"
                  value={formData.categoryId}
                  onChange={(v) => handleChange('categoryId', v)}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Brand</label>
                <DynamicMasterSelect
                  showAddButton
                  hideAllOption
                  entity="brand"
                  value={formData.brandId}
                  onChange={(v) => handleChange('brandId', v)}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Company</label>
                <DynamicMasterSelect
                  showAddButton
                  hideAllOption
                  entity="company"
                  value={formData.companyId}
                  onChange={(v) => handleChange('companyId', v)}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Color</label>
                <DynamicMasterSelect
                  showAddButton
                  hideAllOption
                  entity="color"
                  value={formData.colorId}
                  onChange={(v) => handleChange('colorId', v)}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Quality</label>
                <DynamicMasterSelect
                  showAddButton
                  hideAllOption
                  entity="quality"
                  value={formData.qualityId}
                  onChange={(v) => handleChange('qualityId', v)}
                />
              </div>

              {isAccessoryType && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    Accessory Subcategory
                  </label>
                  <select
                    value={formData.accessoryCategoryId}
                    onChange={(e) => {
                      setAccessoryCategoryDirty(true);
                      handleChange('accessoryCategoryId', e.target.value);
                    }}
                    className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm"
                  >
                    <option value="">Uncategorized / Clear</option>
                    {accessoryCategories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Compatible Models
                </label>
                <textarea
                  value={compatibleModelsInput}
                  onChange={(e) => setCompatibleModelsInput(e.target.value)}
                  placeholder="e.g. Samsung Galaxy A54, iPhone 15, Redmi Note 12"
                  rows={3}
                  className="block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm focus:ring-[#006970] focus:border-[#006970] dark:bg-gray-800 dark:text-white sm:text-sm resize-none"
                />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Separate multiple models with commas or new lines.</p>
              </div>
            </div>
          </div>

          {/* Footer Actions */}
          <div className="flex justify-end gap-3 pt-4 border-t border-gray-100 dark:border-gray-800">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isUpdating || !!salePriceError}
              className="px-6 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-[#006970] hover:bg-[#005a60] focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#006970] disabled:opacity-50 transition-colors flex items-center gap-2"
            >
              {isUpdating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              {isUpdating ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default ProductEditModal;
