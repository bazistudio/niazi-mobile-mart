/**
 * Accessories Shared-Backend Repository (Patch 1 — Stage 3A)
 *
 * Provides:
 * 1. Organization-scoped Accessories Subcategory CRUD & idempotent 7-category starter seeding.
 * 2. Authoritative ACC-only + organization ownership validation for product subcategory assignment.
 * 3. Organization Admin & branch-scoped Accessories Analytics (separating current stock valuation
 *    from period-filtered sales, gross profit, and returns using immutable sale_lines snapshots).
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';

export interface AccessoryCategory {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export const STARTER_ACCESSORY_CATEGORIES: ReadonlyArray<{ name: string; slug: string }> = [
  { name: 'Cases', slug: 'cases' },
  { name: 'Chargers', slug: 'chargers' },
  { name: 'Cables', slug: 'cables' },
  { name: 'Handsfree', slug: 'handsfree' },
  { name: 'Protectors', slug: 'protectors' },
  { name: 'Power Banks', slug: 'power-banks' },
  { name: 'Other Accessories', slug: 'other-accessories' },
];

export const LEGACY_UNVERIFIED_LABEL = 'Legacy / Classification Unverified';

export class AccessoriesRepoError extends Error {
  constructor(message: string, public readonly statusCode: number = 400) {
    super(message);
    this.name = 'AccessoriesRepoError';
  }
}

export function slugifyCategoryName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Idempotently seeds the 7 starter Accessories categories for a specific organization.
 * Uses ON CONFLICT (organization_id, slug) DO NOTHING so repeated calls never duplicate.
 */
export async function ensureStarterAccessoryCategories(
  db: Pool | PoolClient,
  organizationId: string
): Promise<void> {
  if (!organizationId || !organizationId.trim()) {
    throw new AccessoriesRepoError('organization_id is required to seed accessory categories', 400);
  }
  const now = new Date().toISOString();
  for (const item of STARTER_ACCESSORY_CATEGORIES) {
    await db.query(
      `INSERT INTO accessory_categories (id, organization_id, name, slug, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, TRUE, $5, $5)
       ON CONFLICT (organization_id, slug) DO NOTHING`,
      [uuidv4(), organizationId, item.name, item.slug, now]
    );
  }
}

export async function listAccessoryCategories(
  pool: Pool,
  organizationId: string,
  includeInactive = false
): Promise<AccessoryCategory[]> {
  if (!organizationId || !organizationId.trim()) {
    throw new AccessoriesRepoError('organization_id is required', 400);
  }
  await ensureStarterAccessoryCategories(pool, organizationId);
  const res = await pool.query<AccessoryCategory>(
    `SELECT id, organization_id, name, slug, is_active, created_at, updated_at
     FROM accessory_categories
     WHERE organization_id = $1
       AND ($2::boolean = TRUE OR is_active = TRUE)
     ORDER BY name ASC`,
    [organizationId, includeInactive]
  );
  return res.rows;
}

export async function createAccessoryCategory(
  pool: Pool,
  organizationId: string,
  name: string
): Promise<AccessoryCategory> {
  const trimmed = (name || '').trim();
  if (!trimmed) {
    throw new AccessoriesRepoError('Category name is required', 400);
  }
  const slug = slugifyCategoryName(trimmed);
  if (!slug) {
    throw new AccessoriesRepoError('Category name must contain alphanumeric characters', 400);
  }
  const now = new Date().toISOString();
  const id = uuidv4();
  try {
    const res = await pool.query<AccessoryCategory>(
      `INSERT INTO accessory_categories (id, organization_id, name, slug, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, TRUE, $5, $5)
       RETURNING id, organization_id, name, slug, is_active, created_at, updated_at`,
      [id, organizationId, trimmed, slug, now]
    );
    return res.rows[0];
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new AccessoriesRepoError(`Accessory category "${trimmed}" already exists in this organization`, 409);
    }
    throw err;
  }
}

export async function updateAccessoryCategory(
  pool: Pool,
  organizationId: string,
  categoryId: string,
  updates: { name?: string; is_active?: boolean }
): Promise<AccessoryCategory> {
  const existing = await pool.query<AccessoryCategory>(
    `SELECT id, organization_id, name, slug, is_active, created_at, updated_at
     FROM accessory_categories
     WHERE id = $1 AND organization_id = $2`,
    [categoryId, organizationId]
  );
  if (existing.rows.length === 0) {
    throw new AccessoriesRepoError('Accessory category not found in this organization', 404);
  }
  const current = existing.rows[0];
  const nextName = updates.name !== undefined ? updates.name.trim() : current.name;
  if (!nextName) {
    throw new AccessoriesRepoError('Category name cannot be empty', 400);
  }
  const nextSlug = updates.name !== undefined ? slugifyCategoryName(nextName) : current.slug;
  if (!nextSlug) {
    throw new AccessoriesRepoError('Category name must contain alphanumeric characters', 400);
  }
  const nextActive = updates.is_active !== undefined ? Boolean(updates.is_active) : current.is_active;
  const now = new Date().toISOString();

  try {
    const res = await pool.query<AccessoryCategory>(
      `UPDATE accessory_categories
       SET name = $1, slug = $2, is_active = $3, updated_at = $4
       WHERE id = $5 AND organization_id = $6
       RETURNING id, organization_id, name, slug, is_active, created_at, updated_at`,
      [nextName, nextSlug, nextActive, now, categoryId, organizationId]
    );
    return res.rows[0];
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new AccessoriesRepoError(`Accessory category "${nextName}" already exists in this organization`, 409);
    }
    throw err;
  }
}

/**
 * Validates that an accessory_category_id assignment is allowed:
 * 1. Product must belong to the authoritative ACC product type.
 * 2. Category must exist in the caller's organization_id and be active (is_active = TRUE).
 */
export async function validateAccessoryCategoryAssignment(
  db: Pool | PoolClient,
  params: {
    productTypeCode: string | null | undefined;
    accessoryCategoryId: string | null | undefined;
    organizationId: string;
  }
): Promise<void> {
  if (!params.accessoryCategoryId) return;

  if ((params.productTypeCode || '').toUpperCase() !== 'ACC') {
    throw new AccessoriesRepoError(
      'Accessories subcategories can only be assigned to Accessories (ACC) products',
      400
    );
  }

  const res = await db.query<{ id: string; organization_id: string; is_active: boolean }>(
    `SELECT id, organization_id, is_active FROM accessory_categories WHERE id = $1`,
    [params.accessoryCategoryId]
  );

  if (res.rows.length === 0 || res.rows[0].organization_id !== params.organizationId) {
    throw new AccessoriesRepoError(
      'Accessory category not found in this organization',
      403
    );
  }

  if (!res.rows[0].is_active) {
    throw new AccessoriesRepoError(
      'Inactive accessory categories cannot be assigned to products',
      400
    );
  }
}

export interface AccessoriesAnalyticsFilters {
  organization_id: string;
  branch_id: string | null;
  start_date: string | null;
  end_date: string | null;
  brand_id: string | null;
  accessory_category_id: string | null;
  include_branch_comparison: boolean;
}

export interface AccessoriesAnalyticsReport {
  scope: {
    organization_id: string;
    branch_id: string | null;
    start_date: string | null;
    end_date: string | null;
  };
  current_inventory: {
    total_skus: number;
    total_stock_quantity: number;
    total_stock_valuation: number;
    low_stock_count: number;
  };
  period_sales: {
    total_revenue: number;
    total_cogs: number;
    gross_profit: number;
    gross_margin_percent: number;
    units_sold: number;
    legacy_unverified_revenue: number;
    legacy_unverified_units: number;
  };
  period_returns: {
    total_return_amount: number;
    units_returned: number;
  };
  subcategory_breakdown: Array<{
    category_label: string;
    units_sold: number;
    revenue: number;
    gross_profit: number;
  }>;
  branch_comparison: Array<{
    branch_id: string;
    branch_name: string;
    stock_quantity: number;
    stock_valuation: number;
    period_revenue: number;
    period_gross_profit: number;
  }>;
}

/**
 * Computes Accessories analytics with strict separation between:
 * - Current inventory valuation (live stock * average_cost for ACC products)
 * - Period sales, profit, and returns (using immutable sale_lines.product_type_code_snapshot;
 *   legacy rows without snapshots are bucketed under LEGACY_UNVERIFIED_LABEL and never reclassified
 *   from mutable current product data).
 */
export async function getAccessoriesAnalytics(
  pool: Pool,
  filters: AccessoriesAnalyticsFilters
): Promise<AccessoriesAnalyticsReport> {
  const startDate = filters.start_date || '1970-01-01T00:00:00.000Z';
  const endDate = filters.end_date || '2999-12-31T23:59:59.999Z';

  // 1. Current Inventory Valuation (ACC products across authorized org branches)
  const invRes = await pool.query<{
    total_skus: string;
    total_qty: string;
    total_val: string;
    low_stock: string;
  }>(
    `SELECT
       COUNT(DISTINCT p.id)::text AS total_skus,
       COALESCE(SUM(st.quantity), 0)::text AS total_qty,
       COALESCE(SUM(st.quantity * p.average_cost), 0)::text AS total_val,
       COUNT(DISTINCT CASE WHEN st.quantity <= p.low_stock_threshold THEN p.id END)::text AS low_stock
     FROM products p
     JOIN product_types pt ON pt.id = p.type_id
     JOIN stock st ON st.product_id = p.id
     JOIN branches br ON br.id = st.branch_id
     WHERE UPPER(pt.code) = 'ACC'
       AND br.organization_id = $1
       AND ($2::text IS NULL OR st.branch_id = $2)
       AND ($3::text IS NULL OR p.brand_id = $3)
       AND ($4::text IS NULL OR p.accessory_category_id = $4)`,
    [filters.organization_id, filters.branch_id, filters.brand_id, filters.accessory_category_id]
  );

  // 2. Period Sales & Subcategory Breakdown (strictly using immutable sale_lines snapshots)
  const salesRes = await pool.query<{
    category_label: string;
    is_legacy: boolean;
    units_sold: string;
    revenue: string;
    cogs: string;
  }>(
    `SELECT
       CASE
         WHEN sl.product_type_code_snapshot IS NULL THEN $7
         ELSE COALESCE(sl.accessory_category_name_snapshot, 'Uncategorized')
       END AS category_label,
       (sl.product_type_code_snapshot IS NULL) AS is_legacy,
       COALESCE(SUM(sl.quantity), 0)::text AS units_sold,
       COALESCE(SUM(sl.line_total), 0)::text AS revenue,
       COALESCE(SUM(sl.quantity * sl.cost_price_snapshot), 0)::text AS cogs
     FROM sale_lines sl
     JOIN sales s ON s.id = sl.sale_id
     JOIN branches br ON br.id = s.branch_id
     LEFT JOIN products p ON p.id = sl.product_id
     WHERE br.organization_id = $1
       AND ($2::text IS NULL OR s.branch_id = $2)
       AND s.created_at >= $3
       AND s.created_at <= $4
       AND (sl.product_type_code_snapshot = 'ACC' OR sl.product_type_code_snapshot IS NULL)
       AND ($5::text IS NULL OR p.brand_id = $5)
       AND ($6::text IS NULL OR sl.accessory_category_id_snapshot = $6)
     GROUP BY 1, 2
     ORDER BY revenue DESC`,
    [
      filters.organization_id,
      filters.branch_id,
      startDate,
      endDate,
      filters.brand_id,
      filters.accessory_category_id,
      LEGACY_UNVERIFIED_LABEL,
    ]
  );

  let totalRevenue = 0;
  let totalCogs = 0;
  let unitsSold = 0;
  let legacyRevenue = 0;
  let legacyUnits = 0;
  const subcategoryBreakdown: AccessoriesAnalyticsReport['subcategory_breakdown'] = [];

  for (const row of salesRes.rows) {
    const rev = Number(row.revenue || 0);
    const cogs = Number(row.cogs || 0);
    const qty = Number(row.units_sold || 0);
    if (row.is_legacy) {
      legacyRevenue += rev;
      legacyUnits += qty;
    } else {
      totalRevenue += rev;
      totalCogs += cogs;
      unitsSold += qty;
    }
    subcategoryBreakdown.push({
      category_label: row.category_label,
      units_sold: qty,
      revenue: rev,
      gross_profit: rev - cogs,
    });
  }

  // 3. Period Returns (using immutable sale_lines.product_type_code_snapshot = 'ACC')
  const retRes = await pool.query<{ total_ret: string; units_ret: string }>(
    `SELECT
       COALESCE(SUM(srl.return_amount), 0)::text AS total_ret,
       COALESCE(SUM(srl.quantity), 0)::text AS units_ret
     FROM sales_return_lines srl
     JOIN sales_returns sr ON sr.id = srl.return_id
     JOIN sale_lines sl ON sl.id = srl.sale_line_id
     JOIN branches br ON br.id = sr.branch_id
     WHERE br.organization_id = $1
       AND ($2::text IS NULL OR sr.branch_id = $2)
       AND sr.created_at >= $3
       AND sr.created_at <= $4
       AND sl.product_type_code_snapshot = 'ACC'`,
    [filters.organization_id, filters.branch_id, startDate, endDate]
  );

  // 4. Branch Comparison (Org Admin only)
  let branchComparison: AccessoriesAnalyticsReport['branch_comparison'] = [];
  if (filters.include_branch_comparison) {
    const brRes = await pool.query<{
      branch_id: string;
      branch_name: string;
      stock_quantity: string;
      stock_valuation: string;
      period_revenue: string;
      period_cogs: string;
    }>(
      `SELECT
         br.id AS branch_id,
         br.name AS branch_name,
         COALESCE(inv.stock_qty, 0)::text AS stock_quantity,
         COALESCE(inv.stock_val, 0)::text AS stock_valuation,
         COALESCE(sls.rev, 0)::text AS period_revenue,
         COALESCE(sls.cogs, 0)::text AS period_cogs
       FROM branches br
       LEFT JOIN (
         SELECT st.branch_id,
                SUM(st.quantity) AS stock_qty,
                SUM(st.quantity * p.average_cost) AS stock_val
         FROM stock st
         JOIN products p ON p.id = st.product_id
         JOIN product_types pt ON pt.id = p.type_id
         WHERE UPPER(pt.code) = 'ACC'
         GROUP BY st.branch_id
       ) inv ON inv.branch_id = br.id
       LEFT JOIN (
         SELECT s.branch_id,
                SUM(sl.line_total) AS rev,
                SUM(sl.quantity * sl.cost_price_snapshot) AS cogs
         FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
         WHERE sl.product_type_code_snapshot = 'ACC'
           AND s.created_at >= $2
           AND s.created_at <= $3
         GROUP BY s.branch_id
       ) sls ON sls.branch_id = br.id
       WHERE br.organization_id = $1
       ORDER BY br.name ASC`,
      [filters.organization_id, startDate, endDate]
    );
    branchComparison = brRes.rows.map((r) => ({
      branch_id: r.branch_id,
      branch_name: r.branch_name,
      stock_quantity: Number(r.stock_quantity || 0),
      stock_valuation: Number(r.stock_valuation || 0),
      period_revenue: Number(r.period_revenue || 0),
      period_gross_profit: Number(r.period_revenue || 0) - Number(r.period_cogs || 0),
    }));
  }

  const invRow = invRes.rows[0] || { total_skus: '0', total_qty: '0', total_val: '0', low_stock: '0' };
  const retRow = retRes.rows[0] || { total_ret: '0', units_ret: '0' };
  const grossProfit = totalRevenue - totalCogs;

  return {
    scope: {
      organization_id: filters.organization_id,
      branch_id: filters.branch_id,
      start_date: filters.start_date,
      end_date: filters.end_date,
    },
    current_inventory: {
      total_skus: Number(invRow.total_skus || 0),
      total_stock_quantity: Number(invRow.total_qty || 0),
      total_stock_valuation: Number(invRow.total_val || 0),
      low_stock_count: Number(invRow.low_stock || 0),
    },
    period_sales: {
      total_revenue: totalRevenue,
      total_cogs: totalCogs,
      gross_profit: grossProfit,
      gross_margin_percent: totalRevenue > 0 ? Math.round((grossProfit / totalRevenue) * 10000) / 100 : 0,
      units_sold: unitsSold,
      legacy_unverified_revenue: legacyRevenue,
      legacy_unverified_units: legacyUnits,
    },
    period_returns: {
      total_return_amount: Number(retRow.total_ret || 0),
      units_returned: Number(retRow.units_ret || 0),
    },
    subcategory_breakdown: subcategoryBreakdown,
    branch_comparison: branchComparison,
  };
}
