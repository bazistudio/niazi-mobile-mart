import { tauriClient, AccessoryCategory, UpdateAccessoryCategoryDto } from '@/lib/tauri/tauriClient';
import { shopApi } from '@/services/shop.api';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { platformAdapter } from '@/lib/platformAdapter';
import { InventoryProduct, PaginationParams, StockStatus } from '../types';
import { categoryService } from './category.service';
import { brandService } from './brand.service';
import { companyService } from './company.service';
import { colorService } from './color.service';
import { qualityService } from './quality.service';

function getActiveBranchId(): string | null {
  try {
    const authUser = useAuthStore.getState().user;
    const isOrgAdmin =
      authUser?.role === 'ADMIN' ||
      authUser?.role === 'OWNER' ||
      authUser?.role === 'SUPER_ADMIN' ||
      authUser?.role === 'MULTI_ADMIN';
    const userAssignedBranch = authUser?.branch_id || authUser?.branchId || authUser?.shopId || null;

    if (!isOrgAdmin && userAssignedBranch && userAssignedBranch.length === 36) {
      return userAssignedBranch;
    }

    const store = useOrganizationStore.getState();
    const branchId = store.activeShop?._id || store.activeShop?.id || store.activeShopId || userAssignedBranch;
    if (branchId && branchId.length === 36) {
      return branchId;
    }
  } catch {}
  return '00000000-0000-0000-0000-000000000002';
}

export const productService = {
  getProducts: async (
    params: PaginationParams & {
      domain?: 'accessories' | 'products';
      accessoryCategoryId?: string;
    }
  ): Promise<{ products: InventoryProduct[], total: number }> => {
    const isOrgScope = params.scope === 'organization';
    const branchId = isOrgScope ? null : getActiveBranchId();

    const [items, stockMap, categories, brands, companies, colors, qualities] = await Promise.all([
      tauriClient.productList({
        search: params.search,
        category_id: params.categoryId,
        brand_id: params.brandId,
        company_id: params.companyId,
        color_id: params.colorId,
        quality_id: params.qualityId,
        domain: params.domain,
        accessory_category_id: params.accessoryCategoryId,
        is_active: true,
        branch_id: branchId || undefined,
      }).catch(() => []),
      (!isOrgScope && branchId) ? tauriClient.inventoryGetStockMap(branchId).catch(() => ({}) as Record<string, number>) : Promise.resolve({} as Record<string, number>),
      categoryService.getCategories().catch(() => []),
      brandService.getBrands().catch(() => []),
      companyService.getCompanies().catch(() => []),
      colorService.getColors().catch(() => []),
      qualityService.getQualities().catch(() => []),
    ]);

    const categoryMap = new Map(categories.map(c => [c.id, c.name]));
    const brandMap = new Map(brands.map(b => [b.id, b.name]));
    const companyMap = new Map(companies.map(c => [c.id, c.name]));
    const colorMap = new Map(colors.map(c => [c.id, c.name]));
    const qualityMap = new Map(qualities.map(q => [q.id, q.name]));

    const mapped: InventoryProduct[] = items.map((p) => {
      const minStock = p.low_stock_threshold ?? 5;
      const currentStock = isOrgScope ? (p.quantity ?? 0) : (stockMap[p.id] ?? 0);

      let status = StockStatus.HEALTHY;
      if (currentStock === 0) {
        status = StockStatus.OUT_OF_STOCK;
      } else if (currentStock <= minStock) {
        status = StockStatus.LOW_STOCK;
      }

      const catName = p.category_name || (p.category_id ? (categoryMap.get(p.category_id) || p.category_id) : 'General');
      const brandName = p.brand_name || (p.brand_id ? (brandMap.get(p.brand_id) || p.brand_id) : '-');
      const compName = p.company_name || (p.company_id ? (companyMap.get(p.company_id) || p.company_id) : '-');
      const colorName = p.color_name || (p.color_id ? (colorMap.get(p.color_id) || p.color_id) : '-');
      const qualityName = p.quality_name || (p.quality_id ? (qualityMap.get(p.quality_id) || p.quality_id) : '-');

      return {
        id: p.id,
        name: p.name,
        sku: p.sku || '',
        barcode: p.barcode || undefined,
        category: catName,
        categoryId: p.category_id,
        brand: brandName,
        brandId: p.brand_id || undefined,
        company: compName,
        companyId: p.company_id || undefined,
        color: colorName,
        colorId: p.color_id || undefined,
        quality: qualityName,
        qualityId: p.quality_id || undefined,
        accessoryCategoryId: p.accessory_category_id ?? null,
        accessoryCategoryName: p.accessory_category_name ?? null,
        compatibleModels: p.compatible_models || [],
        stock: currentStock,
        minStockThreshold: minStock,
        price: p.sale_price,
        purchasePrice: p.purchase_price,
        averageCost: p.average_cost,
        status,
        updatedAt: p.updated_at,
      } as InventoryProduct;
    });

    let filtered = mapped;
    if (params.companyId) {
      filtered = filtered.filter(p => p.companyId === params.companyId);
    }
    if (params.colorId) {
      filtered = filtered.filter(p => p.colorId === params.colorId);
    }
    if (params.qualityId) {
      filtered = filtered.filter(p => p.qualityId === params.qualityId);
    }

    return {
      products: filtered,
      total: filtered.length,
    };
  },

  createProduct: async (productData: any): Promise<InventoryProduct> => {
    const initialQty = Number(productData.initial_quantity ?? productData.initialQuantity ?? productData.quantity ?? 0);

    let branchId = productData.branch_id || productData.branchId || null;
    if (!branchId) {
      branchId = getActiveBranchId();
    }

    const rawCatId = productData.categoryId || productData.category_id;
    if (!rawCatId || typeof rawCatId !== 'string' || rawCatId.trim().length === 0) {
      throw new Error("Invalid or missing Type (Category) ID. Please select a valid Type from the dropdown.");
    }
    const categoryId = rawCatId.trim();

    const parseValueOrNull = (val: any) => (typeof val === 'string' && val.trim().length > 0) ? val.trim() : null;

    const brandId = parseValueOrNull(productData.brandId || productData.brand_id);
    const companyId = parseValueOrNull(productData.companyId || productData.company_id);
    const colorId = parseValueOrNull(productData.colorId || productData.color_id);
    const qualityId = parseValueOrNull(productData.qualityId || productData.quality_id);
    const unitId = parseValueOrNull(productData.unitId || productData.unit_id);
    const accessoryCategoryId = parseValueOrNull(productData.accessoryCategoryId || productData.accessory_category_id);

    const created = await tauriClient.productCreate({
      name: productData.name,
      sku: productData.sku || `SKU-${Date.now()}`,
      barcode: productData.barcode || null,
      category_id: categoryId,
      brand_id: brandId,
      company_id: companyId,
      color_id: colorId,
      quality_id: qualityId,
      unit_id: unitId,
      accessory_category_id: accessoryCategoryId,
      purchase_price: Math.round(Number(productData.purchasePrice || productData.purchase_price || 0)),
      sale_price: Math.round(Number(productData.price || productData.sale_price || 0)),
      low_stock_threshold: Number(productData.lowStockThreshold || productData.minStock || 5),
      description: productData.description || null,
      initial_quantity: initialQty > 0 ? initialQty : 0,
      branch_id: branchId,
      initial_branch_id: branchId,
      compatible_models: Array.isArray(productData.compatible_models)
        ? productData.compatible_models
        : Array.isArray(productData.compatibleModels)
          ? productData.compatibleModels
          : [],
    });

    const [categories, brands, companies, colors, qualities] = await Promise.all([
      categoryService.getCategories().catch(() => []),
      brandService.getBrands().catch(() => []),
      companyService.getCompanies().catch(() => []),
      colorService.getColors().catch(() => []),
      qualityService.getQualities().catch(() => []),
    ]);

    const catName = categories.find(c => c.id === created.category_id)?.name || 'General';
    const brandName = created.brand_id ? (brands.find(b => b.id === created.brand_id)?.name || created.brand_id) : '-';
    const compName = created.company_id ? (companies.find(c => c.id === created.company_id)?.name || created.company_id) : '-';
    const colorName = created.color_id ? (colors.find(c => c.id === created.color_id)?.name || created.color_id) : '-';
    const qualityName = created.quality_id ? (qualities.find(q => q.id === created.quality_id)?.name || created.quality_id) : '-';

    platformAdapter.emitEvent('inventory-updated');

    return {
      id: created.id,
      name: created.name,
      sku: created.sku,
      category: catName,
      categoryId: created.category_id,
      brand: brandName,
      brandId: created.brand_id || undefined,
      company: compName,
      companyId: created.company_id || undefined,
      color: colorName,
      colorId: created.color_id || undefined,
      quality: qualityName,
      qualityId: created.quality_id || undefined,
      stock: initialQty > 0 ? initialQty : 0,
      minStockThreshold: created.low_stock_threshold,
      price: created.sale_price,
      purchasePrice: created.purchase_price,
      status: initialQty > 0 ? StockStatus.HEALTHY : StockStatus.OUT_OF_STOCK,
    };
  },

  updateProduct: async (id: string, productData: any): Promise<InventoryProduct> => {
    const parseValueOrUndefined = (val: any) => (typeof val === 'string' && val.trim().length > 0) ? val.trim() : undefined;

    const rawCatId = productData.categoryId || productData.category_id;
    const categoryId = parseValueOrUndefined(rawCatId);

    const rawBrandId = productData.brandId || productData.brand_id;
    const brandId = parseValueOrUndefined(rawBrandId);

    const rawCompId = productData.companyId || productData.company_id;
    const companyId = parseValueOrUndefined(rawCompId);

    const rawColorId = productData.colorId || productData.color_id;
    const colorId = parseValueOrUndefined(rawColorId);

    const rawQualityId = productData.qualityId || productData.quality_id;
    const qualityId = parseValueOrUndefined(rawQualityId);

    const rawUnitId = productData.unitId || productData.unit_id;
    const unitId = parseValueOrUndefined(rawUnitId);

    const hasAccessoryCategoryField =
      'accessoryCategoryId' in productData || 'accessory_category_id' in productData;
    const rawAccessoryCategoryId = productData.accessoryCategoryId ?? productData.accessory_category_id;
    const accessoryCategoryId = hasAccessoryCategoryField
      ? (typeof rawAccessoryCategoryId === 'string' && rawAccessoryCategoryId.trim().length > 0
          ? rawAccessoryCategoryId.trim()
          : null)
      : undefined;

    // NOTE: Stock quantity adjustments are intentionally NOT performed here.
    // Master product editing (name, price, category, compatible models) must never
    // cause stock changes. Use explicit Intake / Adjust workflows for stock changes.

    const updated = await tauriClient.productUpdate(id, {
      name: productData.name,
      sku: productData.sku,
      barcode: productData.barcode || null,
      category_id: categoryId,
      brand_id: brandId,
      company_id: companyId,
      color_id: colorId,
      quality_id: qualityId,
      unit_id: unitId,
      ...(hasAccessoryCategoryField ? { accessory_category_id: accessoryCategoryId } : {}),
      purchase_price: productData.purchasePrice !== undefined ? Math.round(Number(productData.purchasePrice)) : undefined,
      sale_price: productData.price !== undefined ? Math.round(Number(productData.price)) : undefined,
      low_stock_threshold: productData.minStockThreshold !== undefined ? Number(productData.minStockThreshold) : productData.lowStockThreshold !== undefined ? Number(productData.lowStockThreshold) : undefined,
      description: productData.description || null,
      compatible_models: productData.compatible_models !== undefined
        ? (Array.isArray(productData.compatible_models) ? productData.compatible_models : [])
        : productData.compatibleModels !== undefined
          ? (Array.isArray(productData.compatibleModels) ? productData.compatibleModels : [])
          : undefined,
    });

    const [categories, brands, companies, colors, qualities, stockMap] = await Promise.all([
      categoryService.getCategories().catch(() => []),
      brandService.getBrands().catch(() => []),
      companyService.getCompanies().catch(() => []),
      colorService.getColors().catch(() => []),
      qualityService.getQualities().catch(() => []),
      (getActiveBranchId() ? tauriClient.inventoryGetStockMap(getActiveBranchId()!).catch(() => ({}) as Record<string, number>) : Promise.resolve({} as Record<string, number>)),
    ]);

    const catName = categories.find(c => c.id === updated.category_id)?.name || 'General';
    const brandName = updated.brand_id ? (brands.find(b => b.id === updated.brand_id)?.name || updated.brand_id) : '-';
    const compName = updated.company_id ? (companies.find(c => c.id === updated.company_id)?.name || updated.company_id) : '-';
    const colorName = updated.color_id ? (colors.find(c => c.id === updated.color_id)?.name || updated.color_id) : '-';
    const qualityName = updated.quality_id ? (qualities.find(q => q.id === updated.quality_id)?.name || updated.quality_id) : '-';
    const currentStock = productData.quantity !== undefined ? Number(productData.quantity) : (stockMap[updated.id] ?? 0);

    platformAdapter.emitEvent('inventory-updated');

    return {
      id: updated.id,
      name: updated.name,
      sku: updated.sku,
      category: catName,
      categoryId: updated.category_id,
      brand: brandName,
      brandId: updated.brand_id || undefined,
      company: compName,
      companyId: updated.company_id || undefined,
      color: colorName,
      colorId: updated.color_id || undefined,
      quality: qualityName,
      qualityId: updated.quality_id || undefined,
      stock: currentStock,
      minStockThreshold: updated.low_stock_threshold,
      price: updated.sale_price,
      purchasePrice: updated.purchase_price,
      status: currentStock > 0 ? StockStatus.HEALTHY : StockStatus.OUT_OF_STOCK,
    };
  },

  getAccessoryCategories: async (includeInactive = false): Promise<AccessoryCategory[]> => {
    return tauriClient.accessoryCategoriesList(includeInactive);
  },

  createAccessoryCategory: async (name: string): Promise<AccessoryCategory> => {
    return tauriClient.accessoryCategoryCreate(name);
  },

  updateAccessoryCategory: async (
    catId: string,
    dto: UpdateAccessoryCategoryDto
  ): Promise<AccessoryCategory> => {
    return tauriClient.accessoryCategoryUpdate(catId, dto);
  },

  deleteProduct: async (id: string, credential?: { admin_password?: string; admin_pin?: string }): Promise<void> => {
    await tauriClient.productDeactivate(id, credential);
  }
};


