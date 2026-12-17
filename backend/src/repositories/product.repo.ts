/**
 * TypeScript translation of src-tauri/src/repositories/postgres_product_repo.rs
 *
 * Behavior-preserving port. No new logic. All SQL, error messages, field defaults,
 * is_active integer encoding, SKU algorithm, and transaction semantics are identical
 * to the Rust implementation.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { NIAZI_ORGANIZATION_ID, CENTRAL_WAREHOUSE_ID } from '../auth';
// Lazy import to avoid circular dependency — purchase.repo imports pool, not product.repo
let _completePurchase: typeof import('./purchase.repo').completePurchase | null = null;
async function getCompletePurchase() {
  if (!_completePurchase) {
    const mod = await import('./purchase.repo');
    _completePurchase = mod.completePurchase;
  }
  return _completePurchase;
}

// Well-known system branch IDs (mirrors seeded UUIDs in migration 001/030)
const MAIN_BRANCH_ID = '00000000-0000-0000-0000-000000000002';

// --- Domain Types ---

export interface Product {
  id: string;
  name: string;
  normalized_name: string;
  sku: string;
  barcode: string | null;
  category_id: string;
  type_id?: string;
  brand_id: string | null;
  company_id: string | null;
  quality_id: string | null;
  color_id: string | null;
  unit_id: string | null;
  purchase_price: number;
  average_cost: number;
  sale_price: number;
  low_stock_threshold: number;
  is_active: boolean;
  description: string | null;
  initial_quantity: number | null;
  stock?: number;
  stock_quantity?: number;
  total_stock?: number;
  quantity?: number;
  /** Stock currently held in the Central Warehouse (id=...0003). Populated on org-wide catalog queries. */
  warehouse_stock?: number;
  /** Stock currently held at Main Branch (id=...0002). Populated on org-wide catalog queries. */
  main_branch_stock?: number;
  /** Compatible phone/device model names. Populated when queried with compatible_models join. */
  compatible_models?: string[];
  brand_name?: string | null;
  company_name?: string | null;
  quality_name?: string | null;
  color_name?: string | null;
  unit_name?: string | null;
  category_name?: string | null;
  pending_admin_review?: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateProductDto {
  name: string;
  sku: string;
  barcode?: string | null;
  category_id: string;
  accessory_category_id?: string | null;
  brand_id?: string | null;
  company_id?: string | null;
  quality_id?: string | null;
  color_id?: string | null;
  unit_id?: string | null;
  purchase_price: number;
  average_cost?: number | null;
  sale_price: number;
  low_stock_threshold?: number | null;
  description?: string | null;
  initial_quantity?: number | null;
  branch_id?: string | null;
  compatible_models?: string[] | null;
}

export interface UpdateProductDto {
  name?: string | null;
  sku?: string | null;
  barcode?: string | null;
  category_id?: string | null;
  accessory_category_id?: string | null;
  brand_id?: string | null;
  company_id?: string | null;
  quality_id?: string | null;
  color_id?: string | null;
  unit_id?: string | null;
  purchase_price?: number | null;
  average_cost?: number | null;
  sale_price?: number | null;
  low_stock_threshold?: number | null;
  description?: string | null;
  is_active?: boolean | null;
  compatible_models?: string[] | null;
}

export interface ProductListFilter {
  search?: string | null;
  category_id?: string | null;
  brand_id?: string | null;
  company_id?: string | null;
  quality_id?: string | null;
  color_id?: string | null;
  is_active?: boolean | null;
  branch_id?: string | null;
  domain?: 'accessories' | 'products' | null;
  accessory_category_id?: string | null;
}

// --- Repository Errors ---

export class RepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'RepoError';
  }
}

// --- Utilities ---

export interface SchemaCaps {
  catCol: 'type_id' | 'category_id';
  catTable: 'product_types' | 'categories';
  isActiveBool: boolean;
}

let cachedCaps: SchemaCaps | null = null;

export async function getSchemaCaps(pool: Pool): Promise<SchemaCaps> {
  if (cachedCaps) return cachedCaps;
  try {
    const colRes = await pool.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'products'`
    );
    let isActiveBool = false;
    let catCol: 'type_id' | 'category_id' = 'category_id';
    let catTable: 'product_types' | 'categories' = 'categories';
    for (const r of colRes.rows) {
      if (r.column_name === 'is_active' && r.data_type.toLowerCase().includes('bool')) {
        isActiveBool = true;
      }
      if (r.column_name === 'type_id') {
        catCol = 'type_id';
        catTable = 'product_types';
      }
    }
    cachedCaps = { catCol, catTable, isActiveBool };
  } catch {
    cachedCaps = { catCol: 'type_id', catTable: 'product_types', isActiveBool: false };
  }
  return cachedCaps;
}

function getSelectCols(caps: SchemaCaps): string {
  return `id, name, normalized_name, sku, barcode, ${caps.catCol} AS category_id, brand_id, company_id, quality_id, color_id, unit_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, pending_admin_review, description, created_at, updated_at`;
}

/**
 * Maps a raw pg row to Product.
 * Supports both integer (0/1) and boolean is_active.
 */
function mapProductRow(row: Record<string, unknown>): Product {
  const isActiveRaw = row['is_active'];
  const isActiveBool =
    typeof isActiveRaw === 'boolean'
      ? isActiveRaw
      : isActiveRaw === 1 || isActiveRaw === '1' || isActiveRaw === 'true' || String(isActiveRaw) === 'true';

  const rawQty = row['initial_quantity'] ?? row['stock_quantity'] ?? row['total_stock'] ?? row['stock'] ?? row['quantity'];
  const catId = ((row['category_id'] ?? row['type_id']) as string) ?? '';
  const numQty = rawQty !== undefined && rawQty !== null ? Number(rawQty) : 0;

  return {
    id: row['id'] as string,
    name: row['name'] as string,
    normalized_name: row['normalized_name'] as string,
    sku: row['sku'] as string,
    barcode: (row['barcode'] as string | null) ?? null,
    category_id: catId,
    type_id: catId,
    brand_id: (row['brand_id'] as string | null) ?? null,
    company_id: (row['company_id'] as string | null) ?? null,
    quality_id: (row['quality_id'] as string | null) ?? null,
    color_id: (row['color_id'] as string | null) ?? null,
    unit_id: (row['unit_id'] as string | null) ?? null,
    purchase_price: Number(row['purchase_price']),
    average_cost: Number(row['average_cost']),
    sale_price: Number(row['sale_price']),
    low_stock_threshold: Number(row['low_stock_threshold']),
    is_active: isActiveBool,
    description: (row['description'] as string | null) ?? null,
    initial_quantity: rawQty !== undefined && rawQty !== null ? numQty : null,
    stock: numQty,
    stock_quantity: numQty,
    total_stock: numQty,
    quantity: numQty,
    warehouse_stock: row['warehouse_stock'] !== undefined && row['warehouse_stock'] !== null
      ? Number(row['warehouse_stock'])
      : undefined,
    main_branch_stock: row['main_branch_stock'] !== undefined && row['main_branch_stock'] !== null
      ? Number(row['main_branch_stock'])
      : undefined,
    compatible_models: Array.isArray(row['compatible_models'])
      ? (row['compatible_models'] as string[])
      : row['compatible_models']
        ? String(row['compatible_models']).split(',').filter(Boolean)
        : [],
    brand_name: (row['brand_name'] as string | null) ?? null,
    company_name: (row['company_name'] as string | null) ?? null,
    quality_name: (row['quality_name'] as string | null) ?? null,
    color_name: (row['color_name'] as string | null) ?? null,
    unit_name: (row['unit_name'] as string | null) ?? null,
    category_name: (row['category_name'] as string | null) ?? null,
    pending_admin_review: Boolean(row['pending_admin_review'] ?? false),
    created_at: row['created_at'] as string,
    updated_at: row['updated_at'] as string,
  };
}

/**
 * Mirrors normalizeProductName() in frontend/src/core/domain/product.ts.
 */
export function normalizeProductName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeModelName(name: string): string {
  if (!name) return '';
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Sanitizes optional UUID foreign key parameters.
 * Converts empty strings, whitespace, null, undefined, or invalid UUIDs to null.
 * Preserves valid UUID strings unchanged.
 */
export function sanitizeOptionalUuid(val?: string | null): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

const NOW_ISO = () => new Date().toISOString();

export const DEFAULT_CATEGORIES = [
  { id: '00000000-0000-0000-0000-000000000010', name: 'General', code: 'GEN' },
  { id: '00000000-0000-0000-0000-000000000011', name: 'Mobiles', code: 'MOB' },
  { id: '00000000-0000-0000-0000-000000000012', name: 'Accessories', code: 'ACC' },
];

export const DEFAULT_UNITS = [
  { id: '00000000-0000-0000-0000-000000000020', name: 'Piece', symbol: 'PCS' },
  { id: '00000000-0000-0000-0000-000000000021', name: 'Box', symbol: 'BOX' },
  { id: '00000000-0000-0000-0000-000000000022', name: 'Set', symbol: 'SET' },
];

export async function ensureDefaultCategories(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  const caps = await getSchemaCaps(pool);
  const now = NOW_ISO();
  for (const cat of DEFAULT_CATEGORIES) {
    try {
      await pool.query(
        `INSERT INTO ${caps.catTable} (id, name, code, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, $4)
         ON CONFLICT (id) DO NOTHING`,
        [cat.id, cat.name, cat.code, now]
      );
    } catch {
      // ignore insert failure
    }
  }
  return DEFAULT_CATEGORIES;
}

export async function ensureDefaultUnits(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  const now = NOW_ISO();
  for (const u of DEFAULT_UNITS) {
    try {
      await pool.query(
        `INSERT INTO units (id, name, symbol, conversion_factor, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 1, $4, $4)
         ON CONFLICT (id) DO NOTHING`,
        [u.id, u.name, u.symbol, now]
      );
    } catch {
      // ignore
    }
  }
  return DEFAULT_UNITS.map(u => ({ id: u.id, name: u.name, code: u.symbol }));
}

export async function resolveEffectiveCategoryId(pool: Pool, inputCategoryId?: string | null): Promise<string> {
  const caps = await getSchemaCaps(pool);
  const trimmed = (inputCategoryId ?? '').trim();

  if (trimmed.length > 0) {
    try {
      const checkRes = await pool.query<{ id: string }>(
        `SELECT id FROM ${caps.catTable} WHERE id = $1 OR name ILIKE $1 OR code ILIKE $1`,
        [trimmed]
      );
      if (checkRes.rows.length > 0) {
        return checkRes.rows[0]!.id;
      }
    } catch {
      // ignore check error
    }
  }

  try {
    const existingRes = await pool.query<{ id: string }>(
      `SELECT id FROM ${caps.catTable} ORDER BY created_at ASC LIMIT 1`
    );
    if (existingRes.rows.length > 0) {
      return existingRes.rows[0]!.id;
    }
  } catch {
    // ignore
  }

  const seeded = await ensureDefaultCategories(pool);
  return seeded[0]!.id;
}

export async function resolveEffectiveUnitId(pool: Pool, inputUnitId?: string | null): Promise<string | null> {
  const trimmed = (inputUnitId ?? '').trim();

  if (trimmed.length > 0) {
    try {
      const checkRes = await pool.query<{ id: string }>(
        `SELECT id FROM units WHERE id = $1 OR name ILIKE $1 OR symbol ILIKE $1`,
        [trimmed]
      );
      if (checkRes.rows.length > 0) {
        return checkRes.rows[0]!.id;
      }
    } catch {
      // ignore
    }
  }

  try {
    const existingRes = await pool.query<{ id: string }>(
      `SELECT id FROM units ORDER BY name ASC LIMIT 1`
    );
    if (existingRes.rows.length > 0) {
      return existingRes.rows[0]!.id;
    }
  } catch {
    // ignore
  }

  const seeded = await ensureDefaultUnits(pool);
  return seeded[0]!.id;
}

export async function resolveEffectiveBrandId(pool: Pool, inputBrandId?: string | null): Promise<string | null> {
  const trimmed = (inputBrandId ?? '').trim();
  if (!trimmed) return null;
  try {
    const res = await pool.query<{ id: string }>(
      `SELECT id FROM brands WHERE id = $1 OR name ILIKE $1`,
      [trimmed]
    );
    if (res.rows.length > 0) return res.rows[0]!.id;
  } catch {
    // ignore
  }
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export async function resolveEffectiveCompanyId(pool: Pool, inputCompanyId?: string | null): Promise<string | null> {
  const trimmed = (inputCompanyId ?? '').trim();
  if (!trimmed) return null;
  try {
    const res = await pool.query<{ id: string }>(
      `SELECT id FROM companies WHERE id = $1 OR name ILIKE $1`,
      [trimmed]
    );
    if (res.rows.length > 0) return res.rows[0]!.id;
  } catch {
    // ignore
  }
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export async function resolveEffectiveQualityId(pool: Pool, inputQualityId?: string | null): Promise<string | null> {
  const trimmed = (inputQualityId ?? '').trim();
  if (!trimmed) return null;
  try {
    const res = await pool.query<{ id: string }>(
      `SELECT id FROM qualities WHERE id = $1 OR name ILIKE $1`,
      [trimmed]
    );
    if (res.rows.length > 0) return res.rows[0]!.id;
  } catch {
    // ignore
  }
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export async function resolveEffectiveColorId(pool: Pool, inputColorId?: string | null): Promise<string | null> {
  const trimmed = (inputColorId ?? '').trim();
  if (!trimmed) return null;
  try {
    const res = await pool.query<{ id: string }>(
      `SELECT id FROM colors WHERE id = $1 OR name ILIKE $1`,
      [trimmed]
    );
    if (res.rows.length > 0) return res.rows[0]!.id;
  } catch {
    // ignore
  }
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

// --- SKU Resolution ---

/**
 * Resolves the effective SKU for a new product.
 * Faithful translation of resolve_product_sku() in postgres_product_repo.rs.
 * Executes on Pool outside the product insertion transaction to prevent
 * query failures from poisoning the main transaction.
 */
export async function resolveProductSku(
  pool: Pool,
  categoryId: string,
  inputSku?: string | null
): Promise<string> {
  const trimmed = (inputSku ?? '').trim().toUpperCase();

  if (trimmed.length > 0 && !trimmed.startsWith('SKU-') && !trimmed.startsWith('AUTO-')) {
    return trimmed;
  }

  const caps = await getSchemaCaps(pool);
  let catName = '';
  let catCode = '';

  try {
    const ptRes = await pool.query<{ name: string; code: string }>(
      `SELECT name, code FROM ${caps.catTable} WHERE id = $1`,
      [categoryId]
    );

    if (ptRes.rows.length > 0) {
      catName = ptRes.rows[0]!.name;
      catCode = ptRes.rows[0]!.code ?? '';
    }
  } catch {
    // If lookup fails, default prefix resolution proceeds safely
  }

  const catUpper = `${catName} ${catCode}`.toUpperCase();

  let prefix: string;
  if (catUpper.includes('MOBILE') || catUpper.includes('PHONE') || catUpper.startsWith('M')) {
    prefix = 'M';
  } else if (
    catUpper.includes('ACC') ||
    catUpper.includes('ACCESSOR') ||
    catUpper.startsWith('A')
  ) {
    prefix = 'A';
  } else {
    prefix = 'P';
  }

  try {
    const counterRes = await pool.query<{ next_val: string; next_value: string }>(
      `INSERT INTO product_type_counters (prefix, next_value)
       VALUES ($1, 2)
       ON CONFLICT (prefix)
       DO UPDATE SET next_value = product_type_counters.next_value + 1
       RETURNING (next_value - 1) AS next_val`,
      [prefix]
    );

    const row = counterRes.rows[0]!;
    const seq = Number(row['next_val'] ?? row['next_value'] ?? 1);
    return `${prefix}${String(seq).padStart(6, '0')}`;
  } catch (err) {
    // P9 fix: Do NOT fall back to timestamp-based SKU — timestamps are not unique under concurrent
    // inserts and can produce colliding SKUs. Fail explicitly so the caller can retry or alert.
    throw new RepoError(
      `Failed to generate SKU: counter table unavailable. Original error: ${err instanceof Error ? err.message : String(err)}`,
      500
    );
  }
}

// --- Create Product ---

/**
 * Inserts a new product (no initial stock).
 * Mirrors create_product() in postgres_product_repo.rs.
 */
export async function createProduct(
  pool: Pool,
  id: string,
  dto: CreateProductDto
): Promise<Product> {
  const caps = await getSchemaCaps(pool);
  const categoryId = await resolveEffectiveCategoryId(pool, dto.category_id);
  const unitId = await resolveEffectiveUnitId(pool, dto.unit_id);
  const resolvedSku = await resolveProductSku(pool, categoryId, dto.sku);
  const activeVal = caps.isActiveBool ? true : 1;
  const selectCols = getSelectCols(caps);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const normalizedName = normalizeProductName(dto.name);
    const barcodeVal =
      dto.barcode && dto.barcode.trim().length > 0 ? dto.barcode.trim() : null;
    const threshold = dto.low_stock_threshold ?? 5;
    const avgCost = dto.average_cost ?? dto.purchase_price;
    const now = NOW_ISO();

    const res = await client.query(
      `INSERT INTO products (
         id, name, normalized_name, sku, barcode, ${caps.catCol}, brand_id,
         company_id, quality_id, color_id, unit_id, purchase_price, average_cost, sale_price,
         low_stock_threshold, is_active, description, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING ${selectCols}`,
      [
        id,
        dto.name.trim(),
        normalizedName,
        resolvedSku,
        barcodeVal,
        categoryId,
        sanitizeOptionalUuid(dto.brand_id),
        sanitizeOptionalUuid(dto.company_id),
        sanitizeOptionalUuid(dto.quality_id),
        sanitizeOptionalUuid(dto.color_id),
        unitId,
        dto.purchase_price,
        avgCost,
        dto.sale_price,
        threshold,
        activeVal,
        dto.description ?? null,
        now,
        now,
      ]
    );

    // Unassigned branch isolation: We no longer auto-insert 0-stock placeholder rows
    // across unrelated branches, preserving strict branch boundaries.

    // --- compatible_models persistence ---
    if (dto.compatible_models && dto.compatible_models.length > 0) {
      const now2 = NOW_ISO();
      for (const modelName of dto.compatible_models) {
        const trimmed = modelName.trim();
        if (!trimmed) continue;
        const modelId = uuidv4();
        const normalized = normalizeModelName(trimmed);
        await client.query(
          `INSERT INTO product_compatible_models (id, product_id, model_name, normalized_model, brand_id, notes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, NULL, $5, $5)
           ON CONFLICT DO NOTHING`,
          [modelId, id, trimmed, normalized, now2]
        );
      }
    }

    await client.query('COMMIT');
    client.release();
    const product = await getProductById(pool, id);
    return product || mapProductRow(res.rows[0]!);
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
      client.release();
    } catch (rollbackErr: unknown) {
      client.release(rollbackErr as Error);
    }
    throw mapPgError(err, dto.sku);
  }
}

// --- Create Product With Initial Stock ---

/**
 * Inserts a new product with opening stock in a single transaction.
 * Mirrors create_product_with_initial_stock() in postgres_product_repo.rs.
 *
 * Transaction:
 * 1. INSERT products (is_active = 1)
 * 2. If initial_quantity > 0 AND branch_id is Some:
 *    a. UPSERT stock
 *    b. INSERT stock_movements (reason='Opening Stock', reference_id='OPENING_BALANCE',
 *       movement_type='IN', previous_stock=0)
 */
export async function createProductWithInitialStock(
  pool: Pool,
  id: string,
  dto: CreateProductDto,
  userId: string
): Promise<Product> {
  const caps = await getSchemaCaps(pool);
  const categoryId = await resolveEffectiveCategoryId(pool, dto.category_id);
  const unitId = await resolveEffectiveUnitId(pool, dto.unit_id);
  const resolvedSku = await resolveProductSku(pool, categoryId, dto.sku);
  const activeVal = caps.isActiveBool ? true : 1;
  const selectCols = getSelectCols(caps);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const normalizedName = normalizeProductName(dto.name);
    const barcodeVal =
      dto.barcode && dto.barcode.trim().length > 0 ? dto.barcode.trim() : null;
    const threshold = dto.low_stock_threshold ?? 5;
    const avgCost = dto.average_cost ?? dto.purchase_price;
    const now = NOW_ISO();

    const insertRes = await client.query(
      `INSERT INTO products (
         id, name, normalized_name, sku, barcode, ${caps.catCol}, brand_id,
         company_id, quality_id, color_id, unit_id, purchase_price, average_cost, sale_price,
         low_stock_threshold, is_active, description, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING ${selectCols}`,
      [
        id,
        dto.name.trim(),
        normalizedName,
        resolvedSku,
        barcodeVal,
        categoryId,
        sanitizeOptionalUuid(dto.brand_id),
        sanitizeOptionalUuid(dto.company_id),
        sanitizeOptionalUuid(dto.quality_id),
        sanitizeOptionalUuid(dto.color_id),
        unitId,
        dto.purchase_price,
        avgCost,
        dto.sale_price,
        threshold,
        activeVal,
        dto.description ?? null,
        now,
        now,
      ]
    );

    const product = mapProductRow(insertRes.rows[0]!);
    const qty = dto.initial_quantity ?? 0;
    const branchId = dto.branch_id ?? null;

    if (branchId !== null) {
      // 1. Always initialize stock row for baseline if it doesn't exist yet.
      // ON CONFLICT DO NOTHING ensures that retried or delayed PRODUCT_CREATED events
      // never overwrite stock established by a subsequent inventory operation.
      await client.query(
        `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, branch_id) DO NOTHING`,
        [id, branchId, qty, now]
      );

      // Unassigned branch isolation: Other branches only gain stock and visibility
      // when stock is explicitly transferred to them.

      if (qty > 0) {
        // 2. Ensure opening_stock_entries table exists with TEXT entity ID column types
        await client.query(`
          CREATE TABLE IF NOT EXISTS opening_stock_entries (
            id TEXT PRIMARY KEY,
            organization_id TEXT NOT NULL,
            branch_id TEXT NOT NULL,
            product_id TEXT NOT NULL,
            quantity BIGINT NOT NULL,
            unit_cost BIGINT NOT NULL DEFAULT 0,
            reference_number VARCHAR(100),
            performed_by TEXT,
            notes TEXT,
            created_at TEXT NOT NULL
          )
        `);

        // 3. Resolve Organization ID for branch
        const orgRow = await client.query('SELECT organization_id FROM branches WHERE id = $1', [branchId]);
        const orgId = ((orgRow.rows[0] as Record<string, unknown>)?.['organization_id'] as string) ?? NIAZI_ORGANIZATION_ID;

        const entryId = uuidv4();
        const refNo = `OP-${Date.now()}`;
        const unitCost = Math.round(Number(dto.purchase_price || 0));

        // 4. INSERT opening_stock_entries audit row
        await client.query(
          `INSERT INTO opening_stock_entries (
             id, organization_id, branch_id, product_id, quantity, unit_cost, reference_number, performed_by, notes, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [entryId, orgId, branchId, id, qty, unitCost, refNo, userId ? String(userId) : null, 'Opening Stock during Product Add', now]
        );

        // 5. INSERT stock_movements
        const movementId = uuidv4();
        await client.query(
          `INSERT INTO stock_movements (
             id, product_id, branch_id, movement_type, quantity,
             previous_stock, resulting_stock, reason, performed_by, reference_id, created_at
           ) VALUES ($1, $2, $3, 'IN', $4, 0, $5, 'Opening Stock', $6, $7, $8)`,
          [movementId, id, branchId, qty, qty, userId ?? null, entryId, now]
        );
      }
    }

    // --- compatible_models persistence ---
    if (dto.compatible_models && dto.compatible_models.length > 0) {
      const now2 = NOW_ISO();
      for (const modelName of dto.compatible_models) {
        const trimmed = modelName.trim();
        if (!trimmed) continue;
        const modelId = uuidv4();
        const normalized = normalizeModelName(trimmed);
        await client.query(
          `INSERT INTO product_compatible_models (id, product_id, model_name, normalized_model, brand_id, notes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, NULL, $5, $5)
           ON CONFLICT DO NOTHING`,
          [modelId, id, trimmed, normalized, now2]
        );
      }
    }

    await client.query('COMMIT');
    client.release();
    const result = await getProductById(pool, id);
    return result || { ...product, initial_quantity: dto.initial_quantity ?? null };
  } catch (err: unknown) {
    // Attempt ROLLBACK. If ROLLBACK itself fails, pass the rollback error to
    // client.release() so the pg pool destroys and replaces this connection
    // instead of recycling a connection that is still in an aborted-transaction
    // state. Recycling a dirty connection is what causes subsequent callers to
    // receive "current transaction is aborted" on an unrelated query.
    try {
      await client.query('ROLLBACK');
      client.release();
    } catch (rollbackErr: unknown) {
      client.release(rollbackErr as Error);
    }
    throw mapPgError(err, dto.sku);
  }
}

// --- List Products ---

/**
 * Lists products with optional filters.
 * Mirrors list_products() in postgres_product_repo.rs.
 *
 * is_active: if filter.is_active is None -> default active-only (is_active = 1)
 *            if Some(true)  -> is_active = 1
 *            if Some(false) -> is_active = 0
 */
export async function listProducts(pool: Pool, filter: ProductListFilter): Promise<Product[]> {
  const caps = await getSchemaCaps(pool);
  const conditions: string[] = ['1=1'];
  const params: unknown[] = [];
  let idx = 1;

  if (filter.search) {
    const term = `%${filter.search}%`;
    conditions.push(`(
      p.name ILIKE $${idx}
      OR p.sku ILIKE $${idx}
      OR p.barcode ILIKE $${idx}
      OR b.name ILIKE $${idx}
      OR cmp.name ILIKE $${idx}
      OR q.name ILIKE $${idx}
      OR c.name ILIKE $${idx}
      OR EXISTS (
        SELECT 1 FROM product_compatible_models pcm_sub
        WHERE pcm_sub.product_id = p.id AND (pcm_sub.model_name ILIKE $${idx} OR pcm_sub.normalized_model ILIKE $${idx})
      )
    )`);
    params.push(term);
    idx++;
  }

  if (filter.category_id != null) {
    conditions.push(`p.${caps.catCol} = $${idx}`);
    params.push(filter.category_id);
    idx++;
  }

  if (filter.brand_id != null) {
    conditions.push(`p.brand_id = $${idx}`);
    params.push(filter.brand_id);
    idx++;
  }

  if (filter.company_id != null) {
    conditions.push(`p.company_id = $${idx}`);
    params.push(filter.company_id);
    idx++;
  }

  if (filter.quality_id != null) {
    conditions.push(`p.quality_id = $${idx}`);
    params.push(filter.quality_id);
    idx++;
  }

  if (filter.domain === 'accessories') {
    conditions.push(`UPPER(COALESCE(ct.code, '')) = 'ACC'`);
  } else if (filter.domain === 'products') {
    conditions.push(`UPPER(COALESCE(ct.code, '')) <> 'ACC'`);
  }

  if (filter.accessory_category_id != null) {
    conditions.push(`p.accessory_category_id = $${idx}`);
    params.push(filter.accessory_category_id);
    idx++;
  }

  if (filter.color_id != null) {
    conditions.push(`p.color_id = $${idx}`);
    params.push(filter.color_id);
    idx++;
  }

  if (filter.is_active !== null && filter.is_active !== undefined) {
    if (filter.is_active) {
      conditions.push(`(p.is_active::text = '1' OR p.is_active::text = 'true')`);
    } else {
      conditions.push(`(p.is_active::text = '0' OR p.is_active::text = 'false')`);
    }
  } else {
    conditions.push(`(p.is_active::text = '1' OR p.is_active::text = 'true')`);
  }

  const selectCols = getSelectCols(caps);

  // Branch-scoped visibility vs Shared Organization Catalog
  if (filter.branch_id != null && filter.branch_id.trim()) {
    const branchParam = filter.branch_id.trim();
    params.push(branchParam);
    const branchIdx = idx++;

    // Assignment & Zero-Stock Rule:
    // A product is visible to a branch if and only if it has an explicit branch stock row
    // (including 0-stock voucher-created or depleted products), holds positive stock,
    // OR has historical stock movements (e.g. transfers, receipts, sales) at that branch.
    // Unassigned products with no stock row and no movements remain hidden.
    conditions.push(
      `(s.product_id IS NOT NULL OR COALESCE(s.quantity, 0) > 0 OR EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id AND sm.branch_id = $${branchIdx}))`
    );

    const sql = `
      SELECT ${selectCols.split(', ').map(c => `p.${c}`).join(', ')},
             COALESCE(s.quantity, 0)::bigint AS initial_quantity,
             b.name AS brand_name,
             cmp.name AS company_name,
             q.name AS quality_name,
             c.name AS color_name,
             u.name AS unit_name,
             ct.name AS category_name,
             COALESCE(
               ARRAY(SELECT pcm.model_name FROM product_compatible_models pcm WHERE pcm.product_id = p.id ORDER BY pcm.model_name),
               ARRAY[]::text[]
             ) AS compatible_models
      FROM products p
      LEFT JOIN stock s ON p.id = s.product_id AND s.branch_id = $${branchIdx}
      LEFT JOIN brands b ON p.brand_id = b.id
      LEFT JOIN companies cmp ON p.company_id = cmp.id
      LEFT JOIN qualities q ON p.quality_id = q.id
      LEFT JOIN colors c ON p.color_id = c.id
      LEFT JOIN units u ON p.unit_id = u.id
      LEFT JOIN ${caps.catTable} ct ON p.${caps.catCol} = ct.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY p.name ASC
    `;

    const res = await pool.query(sql, params);
    return res.rows.map(mapProductRow);
  }

  // Organization-wide catalog view (all products, total summed stock + warehouse/main breakdown)
  // warehouse_stock: stock at Central Warehouse (CENTRAL_WAREHOUSE_ID, migration 030)
  // main_branch_stock: stock at Main Branch (MAIN_BRANCH_ID, migration 001)
  // initial_quantity: total stock across ALL locations (warehouse + all retail branches)
  const warehouseId = CENTRAL_WAREHOUSE_ID;
  const mainBranchId = MAIN_BRANCH_ID;
  params.push(warehouseId);
  const warehouseIdx = idx++;
  params.push(mainBranchId);
  const mainBranchIdx = idx++;

  const sql = `
    SELECT ${selectCols.split(', ').map(c => `p.${c}`).join(', ')},
           COALESCE(SUM(s.quantity), 0)::bigint AS initial_quantity,
           COALESCE(SUM(CASE WHEN s.branch_id = $${warehouseIdx} THEN s.quantity ELSE 0 END), 0)::bigint AS warehouse_stock,
           COALESCE(SUM(CASE WHEN s.branch_id = $${mainBranchIdx} THEN s.quantity ELSE 0 END), 0)::bigint AS main_branch_stock,
           b.name AS brand_name,
           cmp.name AS company_name,
           q.name AS quality_name,
           c.name AS color_name,
           u.name AS unit_name,
           ct.name AS category_name,
           COALESCE(
             ARRAY(SELECT pcm.model_name FROM product_compatible_models pcm WHERE pcm.product_id = p.id ORDER BY pcm.model_name),
             ARRAY[]::text[]
           ) AS compatible_models
    FROM products p
    LEFT JOIN stock s ON p.id = s.product_id
    LEFT JOIN brands b ON p.brand_id = b.id
    LEFT JOIN companies cmp ON p.company_id = cmp.id
    LEFT JOIN qualities q ON p.quality_id = q.id
    LEFT JOIN colors c ON p.color_id = c.id
    LEFT JOIN units u ON p.unit_id = u.id
    LEFT JOIN ${caps.catTable} ct ON p.${caps.catCol} = ct.id
    WHERE ${conditions.join(' AND ')}
    GROUP BY p.id, p.name, p.normalized_name, p.sku, p.barcode, p.${caps.catCol}, p.brand_id, p.company_id, p.quality_id, p.color_id, p.unit_id, p.purchase_price, p.average_cost, p.sale_price, p.low_stock_threshold, p.is_active, p.description, p.created_at, p.updated_at, b.name, cmp.name, q.name, c.name, u.name, ct.name
    ORDER BY p.name ASC
  `;

  const res = await pool.query(sql, params);
  return res.rows.map(mapProductRow);
}

// --- Get Product By ID ---

export async function getProductById(
  pool: Pool,
  id: string,
  branchId?: string | null
): Promise<Product | null> {
  const caps = await getSchemaCaps(pool);
  const selectCols = getSelectCols(caps);

  if (branchId != null && branchId.trim()) {
    const res = await pool.query(
      `SELECT ${selectCols.split(', ').map(c => c.includes(' AS ') ? `p.${c}` : `p.${c}`).join(', ')},
              COALESCE(s.quantity, 0)::bigint AS initial_quantity,
              b.name AS brand_name,
              cmp.name AS company_name,
              q.name AS quality_name,
              c.name AS color_name,
              u.name AS unit_name,
              ct.name AS category_name,
              COALESCE(
                ARRAY(SELECT pcm.model_name FROM product_compatible_models pcm WHERE pcm.product_id = p.id ORDER BY pcm.model_name),
                ARRAY[]::text[]
              ) AS compatible_models
       FROM products p
       LEFT JOIN stock s ON p.id = s.product_id AND s.branch_id = $2
       LEFT JOIN brands b ON p.brand_id = b.id
       LEFT JOIN companies cmp ON p.company_id = cmp.id
       LEFT JOIN qualities q ON p.quality_id = q.id
       LEFT JOIN colors c ON p.color_id = c.id
       LEFT JOIN units u ON p.unit_id = u.id
       LEFT JOIN ${caps.catTable} ct ON p.${caps.catCol} = ct.id
       WHERE p.id = $1
         AND (COALESCE(s.quantity, 0) > 0 OR EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id AND sm.branch_id = $2))`,
      [id, branchId.trim()]
    );
    if (res.rows.length === 0) {
      return null;
    }
    return mapProductRow(res.rows[0]!);
  }

  // F-06: Include warehouse_stock, main_branch_stock, and compatible_models to match listProducts() org-wide contract
  const res = await pool.query(
    `SELECT ${selectCols.split(', ').map(c => c.includes(' AS ') ? `p.${c}` : `p.${c}`).join(', ')},
            COALESCE(SUM(s.quantity), 0)::bigint AS initial_quantity,
            COALESCE(SUM(CASE WHEN s.branch_id = $2 THEN s.quantity ELSE 0 END), 0)::bigint AS warehouse_stock,
            COALESCE(SUM(CASE WHEN s.branch_id = $3 THEN s.quantity ELSE 0 END), 0)::bigint AS main_branch_stock,
            b.name AS brand_name,
            cmp.name AS company_name,
            q.name AS quality_name,
            c.name AS color_name,
            u.name AS unit_name,
            ct.name AS category_name,
            COALESCE(
              ARRAY(SELECT pcm.model_name FROM product_compatible_models pcm WHERE pcm.product_id = p.id ORDER BY pcm.model_name),
              ARRAY[]::text[]
            ) AS compatible_models
     FROM products p
     LEFT JOIN stock s ON p.id = s.product_id
     LEFT JOIN brands b ON p.brand_id = b.id
     LEFT JOIN companies cmp ON p.company_id = cmp.id
     LEFT JOIN qualities q ON p.quality_id = q.id
     LEFT JOIN colors c ON p.color_id = c.id
     LEFT JOIN units u ON p.unit_id = u.id
     LEFT JOIN ${caps.catTable} ct ON p.${caps.catCol} = ct.id
     WHERE p.id = $1
     GROUP BY p.id, p.name, p.normalized_name, p.sku, p.barcode, p.${caps.catCol}, p.brand_id, p.company_id, p.quality_id, p.color_id, p.unit_id, p.purchase_price, p.average_cost, p.sale_price, p.low_stock_threshold, p.is_active, p.description, p.created_at, p.updated_at, b.name, cmp.name, q.name, c.name, u.name, ct.name`,
    [id, CENTRAL_WAREHOUSE_ID, MAIN_BRANCH_ID]
  );
  if (res.rows.length === 0) {
    return null;
  }
  return mapProductRow(res.rows[0]!);
}

// --- Update Product ---

/**
 * Updates an existing product.
 * Mirrors update_product() in postgres_product_repo.rs.
 *
 * Steps:
 * 1. Fetch current product (404 if missing)
 * 2. Merge DTO fields over current values
 * 3. Validate: all prices/threshold >= 0
 * 4. UPDATE products
 *
 * Returns product with current.sku (pre-update) -- matches Rust behavior.
 */
export async function updateProduct(
  pool: Pool,
  id: string,
  dto: UpdateProductDto,
  opts?: {
    clearPendingReview?: boolean;
    updateAccessoryCategory?: boolean;
    accessoryCategoryId?: string | null;
  }
): Promise<Product> {
  const caps = await getSchemaCaps(pool);
  const selectCols = getSelectCols(caps);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const currentRes = await client.query(
      `SELECT ${selectCols} FROM products WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (currentRes.rows.length === 0) {
      throw new RepoError('Product not found', 404);
    }
    const current = mapProductRow(currentRes.rows[0]!);

    const newName =
      dto.name !== undefined && dto.name !== null && dto.name.trim().length > 0
        ? dto.name.trim()
        : current.name;
    const newNormalizedName = normalizeProductName(newName);

    const rawSku =
      dto.sku !== undefined && dto.sku !== null ? dto.sku.trim().toUpperCase() : '';
    const newSku = rawSku.length > 0 ? rawSku : current.sku;

    const newBarcode =
      dto.barcode !== undefined
        ? dto.barcode && dto.barcode.trim().length > 0
          ? dto.barcode.trim()
          : null
        : current.barcode;

    const newCategoryId =
      dto.category_id !== undefined && dto.category_id !== null && dto.category_id.trim().length > 0
        ? await resolveEffectiveCategoryId(pool, dto.category_id)
        : current.category_id;
    const newBrandId =
      dto.brand_id !== undefined
        ? (dto.brand_id ? await resolveEffectiveBrandId(pool, dto.brand_id) : null)
        : current.brand_id;
    const newCompanyId =
      dto.company_id !== undefined
        ? (dto.company_id ? await resolveEffectiveCompanyId(pool, dto.company_id) : null)
        : current.company_id;
    const newQualityId =
      dto.quality_id !== undefined
        ? (dto.quality_id ? await resolveEffectiveQualityId(pool, dto.quality_id) : null)
        : current.quality_id;
    const newColorId =
      dto.color_id !== undefined
        ? (dto.color_id ? await resolveEffectiveColorId(pool, dto.color_id) : null)
        : current.color_id;
    const newUnitId =
      dto.unit_id !== undefined
        ? (dto.unit_id ? await resolveEffectiveUnitId(pool, dto.unit_id) : null)
        : current.unit_id;

    const newPurchasePrice =
      dto.purchase_price !== undefined && dto.purchase_price !== null
        ? dto.purchase_price
        : current.purchase_price;
    // Manual cost revaluation (approved rule, 2026-11-13):
    // Priority: explicit dto.average_cost > explicit dto.purchase_price > existing average_cost.
    //
    // When a product's purchase price is explicitly edited, the inventory cost basis is
    // manually revalued to the new purchase price. This is NOT a WAC restock receipt —
    // no stock movement is created and the WAC formula is not applied.
    // A subsequent restock will correctly blend C_old (now = newPurchasePrice) via WAC.
    const newAvgCost =
      dto.average_cost !== undefined && dto.average_cost !== null
        ? dto.average_cost                // explicit avg_cost override takes highest priority
        : dto.purchase_price !== undefined && dto.purchase_price !== null
          ? dto.purchase_price            // manual price edit → revalue average_cost to match
          : current.average_cost;         // no cost field in payload → preserve existing WAC
    const newSalePrice =
      dto.sale_price !== undefined && dto.sale_price !== null
        ? dto.sale_price
        : current.sale_price;
    const newThreshold =
      dto.low_stock_threshold !== undefined && dto.low_stock_threshold !== null
        ? dto.low_stock_threshold
        : current.low_stock_threshold;
    const newDescription =
      dto.description !== undefined ? dto.description ?? null : current.description;
    const newIsActive =
      dto.is_active !== undefined && dto.is_active !== null
        ? dto.is_active
        : current.is_active;

    if (newPurchasePrice < 0 || newAvgCost < 0 || newSalePrice < 0 || newThreshold < 0) {
      throw new RepoError('Price or threshold values cannot be negative', 400);
    }

    // Gate 2 Round 2 — ADV-01: Effective cost-basis enforcement, consistent with checkout.
    // sale.repo.ts checkout policy: minPriceBasis = purchasePrice > 0 ? purchasePrice : avgCost
    // updateProduct() must use the same effective cost basis so catalog prices are always
    // valid at POS. When purchase_price is 0 or absent, WAC (average_cost) governs the floor.
    // Equal-to-cost is a valid zero-margin sale. ADMIN has no bypass.
    // When both are 0, the floor is 0 (follows checkout's unavailable-cost handling — a product
    // with no cost basis can be updated but checkout will reject sales of it separately).
    const effectiveCostBasis = newPurchasePrice > 0 ? newPurchasePrice : (newAvgCost > 0 ? newAvgCost : 0);
    if (effectiveCostBasis > 0 && newSalePrice < effectiveCostBasis) {
      throw new RepoError(
        `Sale price (Rs. ${newSalePrice.toLocaleString()}) cannot be less than the authoritative cost basis (Rs. ${effectiveCostBasis.toLocaleString()}). ` +
        `Minimum allowed sale price is Rs. ${effectiveCostBasis.toLocaleString()}.`,
        400
      );
    }

    const now = NOW_ISO();
    const activeVal = caps.isActiveBool ? newIsActive : (newIsActive ? 1 : 0);

    const updateRes = await client.query(
      `UPDATE products SET
         name = $1,
         normalized_name = $2,
         sku = $3,
         barcode = $4,
         ${caps.catCol} = $5,
         brand_id = $6,
         company_id = $7,
         quality_id = $8,
         color_id = $9,
         unit_id = $10,
         purchase_price = $11,
         average_cost = $12,
         sale_price = $13,
         low_stock_threshold = $14,
         description = $15,
         is_active = $16,
         pending_admin_review = CASE WHEN $18::boolean THEN FALSE ELSE pending_admin_review END,
         accessory_category_id = CASE WHEN $20::boolean THEN $21 ELSE accessory_category_id END,
         updated_at = $17
       WHERE id = $19
       RETURNING ${selectCols}`,
      [
        newName,
        newNormalizedName,
        newSku,
        newBarcode,
        newCategoryId,
        newBrandId,
        newCompanyId,
        newQualityId,
        newColorId,
        newUnitId,
        newPurchasePrice,
        newAvgCost,
        newSalePrice,
        newThreshold,
        newDescription,
        activeVal,
        now,
        Boolean(opts?.clearPendingReview),
        id,
        Boolean(opts?.updateAccessoryCategory),
        opts?.accessoryCategoryId ?? null,
      ]
    );

    // --- compatible_models sync (only when supplied; omitting preserves existing records) ---
    if (dto.compatible_models !== undefined && dto.compatible_models !== null) {
      // DELETE all existing records then INSERT the new set atomically
      await client.query(
        `DELETE FROM product_compatible_models WHERE product_id = $1`,
        [id]
      );
      const now2 = NOW_ISO();
      for (const modelName of dto.compatible_models) {
        const trimmed = modelName.trim();
        if (!trimmed) continue;
        const modelId = uuidv4();
        const normalized = normalizeModelName(trimmed);
        await client.query(
          `INSERT INTO product_compatible_models (id, product_id, model_name, normalized_model, brand_id, notes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, NULL, $5, $5)
           ON CONFLICT DO NOTHING`,
          [modelId, id, trimmed, normalized, now2]
        );
      }
    }

    await client.query('COMMIT');
    client.release();
    const updated = await getProductById(pool, id);
    return updated || mapProductRow(updateRes.rows[0]!);
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
      client.release();
    } catch (rollbackErr: unknown) {
      client.release(rollbackErr as Error);
    }
    if (err instanceof RepoError) throw err;
    throw mapPgError(err, dto.sku ?? '');
  }
}

// --- Deactivate Product ---

/**
 * Soft-deactivates a product by setting is_active = 0 or false.
 * Mirrors deactivate_product() in postgres_product_repo.rs.
 * Returns 404 if product does not exist (rows_affected == 0).
 */
export async function setProductAccessoryCategory(
  pool: Pool,
  productId: string,
  accessoryCategoryId: string | null
): Promise<void> {
  await pool.query(
    `UPDATE products SET accessory_category_id = $1, updated_at = $2 WHERE id = $3`,
    [accessoryCategoryId, new Date().toISOString(), productId]
  );
}

export async function getProductTypeCodeByTypeId(
  pool: Pool,
  typeId: string | null | undefined
): Promise<string | null> {
  if (!typeId) return null;
  const caps = await getSchemaCaps(pool);
  const res = await pool.query<{ code: string | null }>(
    `SELECT code FROM ${caps.catTable} WHERE id = $1 LIMIT 1`,
    [typeId]
  );
  return res.rows[0]?.code ?? null;
}

export async function deactivateProduct(pool: Pool, id: string): Promise<void> {
  const caps = await getSchemaCaps(pool);
  const activeVal = caps.isActiveBool ? false : 0;
  const now = NOW_ISO();
  const res = await pool.query(
    'UPDATE products SET is_active = $1, updated_at = $2 WHERE id = $3',
    [activeVal, now, id]
  );

  if (res.rowCount === 0) {
    throw new RepoError('Product not found', 404);
  }
}

// --- PostgreSQL Error Mapping ---

interface PgError {
  code?: string;
  constraint?: string;
  message?: string;
}

/**
 * Maps PostgreSQL constraint violations to application-level errors.
 * Mirrors the error mapping in postgres_product_repo.rs.
 */
function mapPgError(err: unknown, sku: string): RepoError {
  if (err instanceof RepoError) return err;

  const pgErr = err as PgError;

  if (pgErr.code === '23505') {
    const constraint = pgErr.constraint ?? '';

    if (constraint === 'products_composite_identity_key') {
      return new RepoError('An equivalent product already exists.', 409);
    }
    if (constraint === 'products_sku_key') {
      const skuDisplay = sku.trim().toUpperCase();
      return new RepoError(`Product with SKU '${skuDisplay}' already exists`, 409);
    }
    if (constraint === 'products_barcode_key') {
      return new RepoError('A product with this barcode already exists', 409);
    }
    return new RepoError('A product with this identifier already exists', 409);
  }

  const message = pgErr.message ?? 'Unknown database error';
  return new RepoError(`Internal database error: ${message}`, 500);
}

export const DEFAULT_BRANDS = [
  { id: 'brd_samsung', name: 'Samsung' },
  { id: 'brd_apple', name: 'Apple (iPhone)' },
  { id: 'brd_infinix', name: 'Infinix' },
  { id: 'brd_tecno', name: 'Tecno' },
  { id: 'brd_vivo', name: 'Vivo' },
  { id: 'brd_oppo', name: 'Oppo' },
  { id: 'brd_realme', name: 'Realme' },
  { id: 'brd_xiaomi', name: 'Xiaomi / Redmi' },
  { id: 'brd_nokia', name: 'Nokia' },
  { id: 'brd_itel', name: 'Itel' },
  { id: 'brd_ronin', name: 'Ronin' },
  { id: 'brd_audionic', name: 'Audionic' },
  { id: 'brd_faster', name: 'Faster' },
  { id: 'brd_anker', name: 'Anker' },
];

export async function listBrands(pool: Pool): Promise<Array<{ id: string; name: string }>> {
  try {
    const res = await pool.query('SELECT id, name FROM brands ORDER BY name ASC');
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({ id: String(r.id), name: String(r.name) }));
    }
  } catch {
    // Return fallback list on database query error
  }
  return DEFAULT_BRANDS;
}

export async function listCategories(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  const caps = await getSchemaCaps(pool);
  try {
    const res = await pool.query(`SELECT id, name, code FROM ${caps.catTable} ORDER BY name ASC`);
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({ id: String(r.id), name: String(r.name), code: r.code ? String(r.code) : undefined }));
    }
  } catch (err) {
    console.warn('[product.repo] listCategories query failed:', err);
  }
  return [];
}

export async function listCompanies(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  try {
    const res = await pool.query('SELECT id, name, code FROM companies ORDER BY name ASC');
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({ id: String(r.id), name: String(r.name), code: r.code ? String(r.code) : undefined }));
    }
  } catch (err) {
    console.warn('[product.repo] listCompanies query failed:', err);
  }
  return [];
}

export async function listQualities(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  try {
    const res = await pool.query('SELECT id, name, code FROM qualities ORDER BY name ASC');
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({ id: String(r.id), name: String(r.name), code: r.code ? String(r.code) : undefined }));
    }
  } catch (err) {
    console.warn('[product.repo] listQualities query failed:', err);
  }
  return [];
}

export async function listColors(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  try {
    const res = await pool.query('SELECT id, name, code FROM colors ORDER BY name ASC');
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({ id: String(r.id), name: String(r.name), code: r.code ? String(r.code) : undefined }));
    }
  } catch (err) {
    console.warn('[product.repo] listColors query failed:', err);
  }
  return [];
}

export async function listUnits(pool: Pool): Promise<Array<{ id: string; name: string; code?: string }>> {
  try {
    const res = await pool.query('SELECT id, name, abbreviation FROM units ORDER BY name ASC');
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({ id: String(r.id), name: String(r.name), code: r.abbreviation ? String(r.abbreviation) : undefined }));
    }
  } catch (err) {
    console.warn('[product.repo] listUnits query failed:', err);
  }
  return [];
}

export async function listBranches(pool: Pool): Promise<Array<{ id: string; organization_id: string; name: string; code: string; is_active: boolean }>> {
  try {
    const res = await pool.query('SELECT id, organization_id, name, code, is_active FROM branches ORDER BY name ASC');
    if (res.rows && res.rows.length > 0) {
      return res.rows.map((r) => ({
        id: String(r.id),
        organization_id: String(r.organization_id || NIAZI_ORGANIZATION_ID),
        name: String(r.name),
        code: String(r.code || 'MAIN'),
        is_active: Boolean(r.is_active === 1 || r.is_active === true || String(r.is_active) === 'true'),
      }));
    }
  } catch (err) {
    console.warn('[product.repo] listBranches query failed:', err);
  }
  return [
    { id: '00000000-0000-0000-0000-000000000002', organization_id: NIAZI_ORGANIZATION_ID, name: 'Main Branch', code: 'MAIN', is_active: true }
  ];
}

export async function getStockMapForBranch(pool: Pool, branchId?: string): Promise<Record<string, number>> {
  try {
    const map: Record<string, number> = {};
    if (branchId && branchId.trim()) {
      const res = await pool.query(
        'SELECT product_id, quantity FROM stock WHERE branch_id = $1',
        [branchId.trim()]
      );
      for (const row of res.rows) {
        map[String(row['product_id'])] = Number(row['quantity']) || 0;
      }
    } else {
      const res = await pool.query(
        'SELECT product_id, SUM(quantity)::bigint AS total_qty FROM stock GROUP BY product_id'
      );
      for (const row of res.rows) {
        map[String(row['product_id'])] = Number(row['total_qty']) || 0;
      }
    }
    return map;
  } catch (err) {
    console.warn('[product.repo] getStockMapForBranch query failed:', err);
    return {};
  }
}

// --- Classification Creation Functions ---

export async function createCategory(
  pool: Pool,
  dto: { name: string; code?: string; description?: string }
): Promise<{ id: string; name: string; code: string; description?: string | null }> {
  const caps = await getSchemaCaps(pool);
  const id = uuidv4();
  const name = dto.name.trim();
  const code = (dto.code || name.substring(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(3, 'X');
  const description = dto.description ?? null;
  const now = NOW_ISO();

  const res = await pool.query(
    `INSERT INTO ${caps.catTable} (id, name, code, description, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)
     RETURNING id, name, code, description`,
    [id, name, code, description, now]
  );
  return res.rows[0]!;
}

export async function createBrand(
  pool: Pool,
  dto: { name: string; code?: string; description?: string }
): Promise<{ id: string; name: string; code: string; description?: string | null }> {
  const id = uuidv4();
  const name = dto.name.trim();
  const code = (dto.code || name.substring(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(3, 'X');
  const description = dto.description ?? null;
  const now = NOW_ISO();

  const res = await pool.query(
    `INSERT INTO brands (id, name, code, description, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)
     RETURNING id, name, code, description`,
    [id, name, code, description, now]
  );
  return res.rows[0]!;
}

export async function createCompany(
  pool: Pool,
  dto: { name: string; code?: string; description?: string }
): Promise<{ id: string; name: string; code: string; description?: string | null }> {
  const id = uuidv4();
  const name = dto.name.trim();
  const code = (dto.code || name.substring(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(3, 'X');
  const description = dto.description ?? null;
  const now = NOW_ISO();

  const res = await pool.query(
    `INSERT INTO companies (id, name, code, description, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)
     RETURNING id, name, code, description`,
    [id, name, code, description, now]
  );
  return res.rows[0]!;
}

export async function createQuality(
  pool: Pool,
  dto: { name: string; code?: string; description?: string }
): Promise<{ id: string; name: string; code: string; description?: string | null }> {
  const id = uuidv4();
  const name = dto.name.trim();
  const code = (dto.code || name.substring(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(3, 'X');
  const description = dto.description ?? null;
  const now = NOW_ISO();

  const res = await pool.query(
    `INSERT INTO qualities (id, name, code, description, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)
     RETURNING id, name, code, description`,
    [id, name, code, description, now]
  );
  return res.rows[0]!;
}

export async function createColor(
  pool: Pool,
  dto: { name: string; code?: string; description?: string }
): Promise<{ id: string; name: string; code: string; description?: string | null }> {
  const id = uuidv4();
  const name = dto.name.trim();
  const code = (dto.code || name.substring(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(3, 'X');
  const description = dto.description ?? null;
  const now = NOW_ISO();

  const res = await pool.query(
    `INSERT INTO colors (id, name, code, description, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)
     RETURNING id, name, code, description`,
    [id, name, code, description, now]
  );
  return res.rows[0]!;
}

export async function createUnit(
  pool: Pool,
  dto: { name: string; symbol?: string; code?: string }
): Promise<{ id: string; name: string; code: string }> {
  const id = uuidv4();
  const name = dto.name.trim();
  const symbol = (dto.symbol || dto.code || name.substring(0, 3)).toUpperCase();
  const now = NOW_ISO();

  const res = await pool.query(
    `INSERT INTO units (id, name, symbol, conversion_factor, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, 1, 1, $4, $4)
     RETURNING id, name, symbol AS code`,
    [id, name, symbol, now]
  );
  return res.rows[0]!;
}

// --- Classification Update Functions ---

export async function updateCategory(
  pool: Pool,
  id: string,
  dto: { name: string }
): Promise<{ id: string; name: string; code: string }> {
  const caps = await getSchemaCaps(pool);
  const name = dto.name.trim();
  const now = NOW_ISO();
  const res = await pool.query(
    `UPDATE ${caps.catTable} SET name = $1, updated_at = $2 WHERE id = $3 RETURNING id, name, code`,
    [name, now, id]
  );
  if (res.rows.length === 0) {
    throw new RepoError('Category not found', 404);
  }
  return res.rows[0]!;
}

export async function updateBrand(
  pool: Pool,
  id: string,
  dto: { name: string }
): Promise<{ id: string; name: string; code: string }> {
  const name = dto.name.trim();
  const now = NOW_ISO();
  const res = await pool.query(
    `UPDATE brands SET name = $1, updated_at = $2 WHERE id = $3 RETURNING id, name, code`,
    [name, now, id]
  );
  if (res.rows.length === 0) {
    throw new RepoError('Brand not found', 404);
  }
  return res.rows[0]!;
}

export async function updateCompany(
  pool: Pool,
  id: string,
  dto: { name: string }
): Promise<{ id: string; name: string; code: string }> {
  const name = dto.name.trim();
  const now = NOW_ISO();
  const res = await pool.query(
    `UPDATE companies SET name = $1, updated_at = $2 WHERE id = $3 RETURNING id, name, code`,
    [name, now, id]
  );
  if (res.rows.length === 0) {
    throw new RepoError('Company not found', 404);
  }
  return res.rows[0]!;
}

export async function updateQuality(
  pool: Pool,
  id: string,
  dto: { name: string }
): Promise<{ id: string; name: string; code: string }> {
  const name = dto.name.trim();
  const now = NOW_ISO();
  const res = await pool.query(
    `UPDATE qualities SET name = $1, updated_at = $2 WHERE id = $3 RETURNING id, name, code`,
    [name, now, id]
  );
  if (res.rows.length === 0) {
    throw new RepoError('Quality not found', 404);
  }
  return res.rows[0]!;
}

export async function updateColor(
  pool: Pool,
  id: string,
  dto: { name: string }
): Promise<{ id: string; name: string; code: string }> {
  const name = dto.name.trim();
  const now = NOW_ISO();
  const res = await pool.query(
    `UPDATE colors SET name = $1, updated_at = $2 WHERE id = $3 RETURNING id, name, code`,
    [name, now, id]
  );
  if (res.rows.length === 0) {
    throw new RepoError('Color not found', 404);
  }
  return res.rows[0]!;
}

export async function updateUnit(
  pool: Pool,
  id: string,
  dto: { name: string; symbol?: string; code?: string }
): Promise<{ id: string; name: string; code: string }> {
  const name = dto.name.trim();
  const now = NOW_ISO();
  const res = await pool.query(
    `UPDATE units SET name = $1, updated_at = $2 WHERE id = $3 RETURNING id, name, symbol AS code`,
    [name, now, id]
  );
  if (res.rows.length === 0) {
    throw new RepoError('Unit not found', 404);
  }
  return res.rows[0]!;
}

export async function adjustStock(
  pool: Pool,
  dto: {
    product_id: string;
    branch_id?: string | null;
    target_quantity: number;
    reason?: string | null;
    reference_id?: string | null;
  }
): Promise<number> {
  // P3/P8 fix: Require explicit branch_id. No hardcoded UUID fallback is safe here —
  // a missing branch_id would silently mutate the wrong branch's stock.
  if (!dto.branch_id || dto.branch_id.trim().length < 32) {
    throw new RepoError('branch_id is required for stock adjustment', 400);
  }
  const branchId = dto.branch_id.trim();
  const productId = dto.product_id;
  const targetQuantity = Math.max(0, Math.round(Number(dto.target_quantity ?? 0)));
  const now = NOW_ISO();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stockRes = await client.query(
      'SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2',
      [productId, branchId]
    );
    const prevStock = Number(stockRes.rows[0]?.['quantity'] ?? 0);
    const diff = targetQuantity - prevStock;

    await client.query(
      `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (product_id, branch_id)
       DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = EXCLUDED.updated_at`,
      [productId, branchId, targetQuantity, now]
    );

    if (diff !== 0) {
      const movementId = uuidv4();
      const movementType = diff > 0 ? 'IN' : 'OUT';
      const absQty = Math.abs(diff);
      const reason = dto.reason || 'Manual Adjustment';
      const refId = dto.reference_id || 'STOCK_ADJUST';

      await client.query(
        `INSERT INTO stock_movements (
           id, product_id, branch_id, movement_type, quantity,
           previous_stock, resulting_stock, reason, reference_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [movementId, productId, branchId, movementType, absQty, prevStock, targetQuantity, reason, refId, now]
      );
    }

    await client.query('COMMIT');
    client.release();
    return targetQuantity;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    throw err;
  }
}

// Phase 9 F-02 Fix: Fully atomic delta stock adjustment (increase or decrease by quantity delta).
// Uses a single SQL statement (SELECT FOR UPDATE + GREATEST(0, quantity + delta)) to eliminate
// the TOCTOU race condition where two concurrent reads could both get the same prevStock value
// and one would silently overwrite the other's update with an incorrect absolute quantity.
//
// The SELECT FOR UPDATE acquires an exclusive row-level lock before computing the delta,
// guaranteeing that the prevStock used for both the UPDATE and the stock_movements audit row
// reflects the committed state at the time the lock is held — not a stale pre-lock snapshot.
export async function deltaStock(
  pool: Pool,
  dto: {
    product_id: string;
    branch_id: string;
    delta: number;            // positive = increase, negative = decrease
    reason?: string | null;
    reference_id?: string | null;
  }
): Promise<number> {
  if (!dto.branch_id || dto.branch_id.trim().length < 32) {
    throw new RepoError('branch_id is required for stock delta adjustment', 400);
  }
  const branchId = dto.branch_id.trim();
  const productId = dto.product_id;
  const delta = Math.round(Number(dto.delta ?? 0));
  const now = NOW_ISO();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Step 1: Lock the stock row exclusively (or read 0 if it doesn't exist yet).
    // FOR UPDATE prevents any concurrent transaction from reading or writing this row
    // until we COMMIT or ROLLBACK, closing the TOCTOU window.
    const lockRes = await client.query(
      'SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2 FOR UPDATE',
      [productId, branchId]
    );
    const prevStock = Number(lockRes.rows[0]?.['quantity'] ?? 0);
    // Apply floor of 0: stock cannot go negative.
    const resultingStock = Math.max(0, prevStock + delta);

    // Step 2: Atomic upsert using the locked prevStock value.
    // DO UPDATE references the already-locked row, so no second SELECT is needed.
    // This is now safe because the FOR UPDATE above serializes concurrent callers.
    await client.query(
      `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (product_id, branch_id)
       DO UPDATE SET
         quantity   = GREATEST(0, stock.quantity + $5::BIGINT),
         updated_at = $4`,
      [productId, branchId, resultingStock, now, delta]
    );

    if (delta !== 0) {
      const movementId = uuidv4();
      const movementType = delta > 0 ? 'IN' : 'OUT';
      const absQty = Math.abs(delta);
      const reason = dto.reason || (delta > 0 ? 'Stock Increase' : 'Stock Decrease');
      const refId = dto.reference_id || 'STOCK_DELTA';

      await client.query(
        `INSERT INTO stock_movements (
           id, product_id, branch_id, movement_type, quantity,
           previous_stock, resulting_stock, reason, reference_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [movementId, productId, branchId, movementType, absQty,
         prevStock, resultingStock, reason, refId, now]
      );
    }

    await client.query('COMMIT');
    client.release();
    return resultingStock;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    throw err;
  }
}

// ─── F-08: Stock Movement History ─────────────────────────────────────────────

export interface StockMovementRow {
  id: string;
  product_id: string;
  branch_id: string;
  movement_type: string;
  quantity: number;
  previous_stock: number;
  resulting_stock: number;
  reason: string | null;
  performed_by: string | null;
  reference_id: string | null;
  created_at: string;
}

/**
 * Returns stock movements from the PostgreSQL stock_movements table.
 * Replaces the SQLite `storage_inventory_get_movements` Rust command (F-08).
 */
export async function getStockMovements(
  pool: Pool,
  filter: {
    product_id?: string | null;
    branch_id?: string | null;
    limit?: number | null;
  }
): Promise<StockMovementRow[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filter.product_id) {
    params.push(filter.product_id);
    conditions.push(`sm.product_id = $${params.length}`);
  }
  if (filter.branch_id) {
    params.push(filter.branch_id);
    conditions.push(`sm.branch_id = $${params.length}`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitClause = filter.limit && filter.limit > 0 ? `LIMIT ${Math.min(Number(filter.limit), 1000)}` : 'LIMIT 200';

  const sql = `
    SELECT
      sm.id,
      sm.product_id,
      sm.branch_id,
      sm.movement_type,
      sm.quantity::BIGINT        AS quantity,
      sm.previous_stock::BIGINT  AS previous_stock,
      sm.resulting_stock::BIGINT AS resulting_stock,
      sm.reason,
      sm.performed_by,
      sm.reference_id,
      sm.created_at
    FROM stock_movements sm
    ${where}
    ORDER BY sm.created_at DESC
    ${limitClause}
  `;

  const res = await pool.query(sql, params);
  return res.rows.map((r: Record<string, unknown>) => ({
    id: String(r['id']),
    product_id: String(r['product_id']),
    branch_id: String(r['branch_id']),
    movement_type: String(r['movement_type']),
    quantity: Number(r['quantity']),
    previous_stock: Number(r['previous_stock']),
    resulting_stock: Number(r['resulting_stock']),
    reason: r['reason'] != null ? String(r['reason']) : null,
    performed_by: r['performed_by'] != null ? String(r['performed_by']) : null,
    reference_id: r['reference_id'] != null ? String(r['reference_id']) : null,
    created_at: String(r['created_at']),
  }));
}

// ─── F-08: Low Stock Report ────────────────────────────────────────────────────

export interface LowStockRow {
  product_id: string;
  product_name: string;
  sku: string;
  branch_id: string;
  branch_name: string;
  current_quantity: number;
  low_stock_threshold: number;
}

/**
 * Returns products with stock at or below their low_stock_threshold for a branch.
 * Replaces the SQLite `storage_inventory_get_low_stock` Rust command (F-08).
 */
export async function getLowStockItems(
  pool: Pool,
  branchId: string
): Promise<LowStockRow[]> {
  const caps = await getSchemaCaps(pool);
  const activePredicate = caps.isActiveBool ? 'TRUE' : '1';
  const sql = `
    SELECT
      p.id          AS product_id,
      p.name        AS product_name,
      p.sku,
      b.id          AS branch_id,
      b.name        AS branch_name,
      COALESCE(s.quantity, 0)::BIGINT   AS current_quantity,
      COALESCE(p.low_stock_threshold, 5)::BIGINT AS low_stock_threshold
    FROM products p
    JOIN branches b ON b.id = $1
    LEFT JOIN stock s ON s.product_id = p.id AND s.branch_id = $1
    WHERE p.is_active = ${activePredicate}
      AND COALESCE(s.quantity, 0) <= COALESCE(p.low_stock_threshold, 5)
    ORDER BY COALESCE(s.quantity, 0) ASC, p.name ASC
    LIMIT 500
  `;

  const res = await pool.query(sql, [branchId]);
  return res.rows.map((r: Record<string, unknown>) => ({
    product_id: String(r['product_id']),
    product_name: String(r['product_name']),
    sku: String(r['sku']),
    branch_id: String(r['branch_id']),
    branch_name: String(r['branch_name']),
    current_quantity: Number(r['current_quantity']),
    low_stock_threshold: Number(r['low_stock_threshold']),
  }));
}

// ─── receiveStock: WAC Engine ─────────────────────────────────────────────────
//
// Implements Phase 1 of the audit-report gap register (RESTOCK-01 / COST-01).
//
// Accepts stock received from a supplier at a given unit_cost, then:
//   1. Locks products row (FOR UPDATE) — prevents concurrent WAC races.
//   2. Locks stock row (FOR UPDATE) — prevents concurrent stock races.
//   3. Reads Q_old (global total across all branches) and C_old (products.average_cost).
//   4. Computes new WAC:
//        C_WAC = ROUND( (Q_old * C_old + Q_rec * C_new) / (Q_old + Q_rec) )
//      If Q_old + Q_rec = 0 (edge case) C_WAC = C_new to avoid division by zero.
//   5. UPDATE products SET average_cost = C_WAC.
//   6. Upsert stock.quantity += quantity_received for the target branch.
//   7. INSERT stock_movements (movement_type='IN', reason='Supplier Restock').
//   8. COMMIT.
//
// All monetary fields are BIGINT (whole PKR rupees); Math.round() eliminates
// floating-point drift as required by the audit report §7 key finding.

export interface ReceiveStockDto {
  product_id: string;
  branch_id: string;        // target branch
  quantity_received: number; // must be > 0
  unit_cost: number;         // must be >= 0 (whole PKR rupees)
  new_sale_price?: number | null; // optional updated sale_price (must be >= 0)
  supplier_id?: string | null;
  notes?: string | null;
}

export interface ReceiveStockResult {
  new_quantity: number;       // resulting stock at the branch
  new_average_cost: number;   // updated products.average_cost
  new_purchase_price: number; // updated products.purchase_price (latest batch cost)
  new_sale_price?: number;    // updated products.sale_price if provided
  movement_id: string;        // stock_movements.id of the IN row
}

export async function receiveStock(
  pool: Pool,
  dto: ReceiveStockDto,
  performedBy?: string | null
): Promise<ReceiveStockResult> {
  // ── Input validation ────────────────────────────────────────────────────────
  if (!dto.product_id || dto.product_id.trim().length < 32) {
    throw new RepoError('product_id is required', 400);
  }
  if (!dto.branch_id || dto.branch_id.trim().length < 32) {
    throw new RepoError('branch_id is required', 400);
  }
  const qRec = Math.round(Number(dto.quantity_received ?? 0));
  if (qRec <= 0) {
    throw new RepoError('quantity_received must be greater than 0', 400);
  }
  const cNew = Math.round(Number(dto.unit_cost ?? 0));
  if (cNew < 0) {
    throw new RepoError('unit_cost cannot be negative', 400);
  }

  const productId = dto.product_id.trim();
  const branchId  = dto.branch_id.trim();
  const now       = new Date().toISOString();

  // ── Supplier purchase delegation ───────────────────────────────────────────
  // When a supplier is specified and unit_cost > 0, this represents a priced
  // supplier purchase. Delegate to completePurchase() so the full supplier
  // accounting path runs (purchase invoice, supplier DEBIT, optional payment).
  // This ensures there is exactly one authoritative purchase creation path.
  if (dto.supplier_id && cNew > 0) {
    const completePurchaseFn = await getCompletePurchase();
    const purchaseResult = await completePurchaseFn(pool, {
      supplier_id:  dto.supplier_id,
      branch_id:    branchId,
      lines: [{
        product_id: productId,
        quantity:   qRec,
        unit_cost:  cNew,
        new_sale_price: dto.new_sale_price ?? null,
      }],
      paid_amount:   0,     // No cash payment at stock receive time; pay separately
      payment_method: null,
      notes: dto.notes ?? null,
    }, performedBy ?? null);

    // Query the resulting stock and WAC after completePurchase committed
    const [stockRow, productRow] = await Promise.all([
      pool.query<{ quantity: number }>(
        'SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2',
        [productId, branchId]
      ),
      pool.query<{ average_cost: number; purchase_price: number; sale_price: number }>(
        'SELECT average_cost, purchase_price, sale_price FROM products WHERE id = $1',
        [productId]
      ),
    ]);
    const newQty2  = Number(stockRow.rows[0]?.quantity ?? qRec);
    const newWAC   = Math.round(Number(productRow.rows[0]?.average_cost ?? cNew));
    const newPurch = Math.round(Number(productRow.rows[0]?.purchase_price ?? cNew));

    // FIX: Return the actual stock_movements.id for the IN row created by
    // completePurchase(), not the purchase invoice UUID. Callers that store
    // movement_id expect a stock_movements primary key (UUID).
    const movementRow = await pool.query<{ id: string }>(
      `SELECT id FROM stock_movements
       WHERE reference_id = $1
         AND product_id   = $2
         AND branch_id    = $3
         AND movement_type = 'IN'
       ORDER BY created_at DESC
       LIMIT 1`,
      [purchaseResult.purchase_id, productId, branchId]
    );
    const actualMovementId = movementRow.rows[0]?.id ?? purchaseResult.purchase_id;

    return {
      new_quantity:       newQty2,
      new_average_cost:   newWAC,
      new_purchase_price: newPurch,
      new_sale_price:     Math.round(Number(productRow.rows[0]?.sale_price ?? 0)),
      movement_id:        actualMovementId, // actual stock_movements.id (IN row)
    };
  }

  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── Step 1: Lock products row ─────────────────────────────────────────────
    const productRes = await client.query(
      `SELECT average_cost, purchase_price, sale_price FROM products WHERE id = $1 FOR UPDATE`,
      [productId]
    );
    if (productRes.rowCount === 0) {
      throw new RepoError(`Product ${productId} not found`, 404);
    }
    const cOld = Math.round(Number(productRes.rows[0]['average_cost'] ?? 0));
    const currentSalePrice = Math.round(Number(productRes.rows[0]['sale_price'] ?? 0));

    let updatedSalePrice = currentSalePrice;
    if (dto.new_sale_price !== undefined && dto.new_sale_price !== null) {
      const parsedSalePrice = Math.round(Number(dto.new_sale_price));
      if (parsedSalePrice < 0) {
        throw new RepoError('Sale price cannot be negative', 400);
      }
      // Gate 2 — F-01 / receiveStock path: sale price cannot be set below the incoming
      // unit_cost (new purchase price) even during a restock operation.
      if (parsedSalePrice < cNew) {
        throw new RepoError(
          `Sale price (Rs. ${parsedSalePrice.toLocaleString()}) cannot be less than the restocked unit cost (Rs. ${cNew.toLocaleString()}). ` +
          `Minimum allowed sale price is Rs. ${cNew.toLocaleString()}.`,
          400
        );
      }
      updatedSalePrice = parsedSalePrice;
    }

    // ── Step 2: Lock branch stock row (create if absent) ──────────────────────
    // We lock with FOR UPDATE; if no row exists yet we treat prevStock=0
    // and the ON CONFLICT upsert below will INSERT.
    const stockLockRes = await client.query(
      `SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2 FOR UPDATE`,
      [productId, branchId]
    );
    const qBranch = Number(stockLockRes.rows[0]?.['quantity'] ?? 0);

    // ── Step 3: Global quantity total across all branches (for WAC base) ─────
    // We read the sum of all branch stocks for this product. Because the
    // products table has one global average_cost column, WAC must be computed
    // on total global stock, not only this branch's stock.
    const globalRes = await client.query(
      `SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM stock WHERE product_id = $1`,
      [productId]
    );
    const qOld = Number(globalRes.rows[0]['total_qty'] ?? 0);

    // ── Step 4: Compute WAC ───────────────────────────────────────────────────
    // C_WAC = ROUND( (Q_old * C_old + Q_rec * C_new) / (Q_old + Q_rec) )
    const denominator = qOld + qRec;
    const cWac: number = denominator > 0
      ? Math.round(((qOld * cOld) + (qRec * cNew)) / denominator)
      : cNew; // fallback when warehouse was empty

    // ── Step 5: UPDATE products.average_cost, purchase_price, sale_price ──────
    await client.query(
      `UPDATE products
       SET average_cost = $1,
           purchase_price = $2,
           sale_price = $3,
           updated_at = $4
       WHERE id = $5`,
      [cWac, cNew, updatedSalePrice, now, productId]
    );

    // ── Step 6: Upsert stock.quantity += quantity_received ────────────────────
    const newQty = qBranch + qRec;
    await client.query(
      `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (product_id, branch_id)
       DO UPDATE SET
         quantity   = stock.quantity + $5::BIGINT,
         updated_at = $4`,
      [productId, branchId, newQty, now, qRec]
    );

    // ── Step 7: INSERT stock_movements ────────────────────────────────────────
    const movementId = uuidv4();
    const refId = dto.supplier_id ?? 'SUPPLIER_RESTOCK';
    const reason = dto.notes
      ? `Supplier Restock — ${dto.notes}`
      : 'Supplier Restock';

    await client.query(
      `INSERT INTO stock_movements (
         id, product_id, branch_id, movement_type, quantity,
         previous_stock, resulting_stock, reason, reference_id,
         performed_by, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        movementId, productId, branchId,
        'IN',        // movement_type
        qRec,        // quantity received
        qBranch,     // previous_stock at this branch
        newQty,      // resulting_stock at this branch
        reason,
        refId,
        performedBy ?? null,
        now,
      ]
    );

    await client.query('COMMIT');
    client.release();

    return {
      new_quantity:       newQty,
      new_average_cost:   cWac,
      new_purchase_price: cNew,
      new_sale_price:     updatedSalePrice,
      movement_id:        movementId,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    throw err;
  }
}
