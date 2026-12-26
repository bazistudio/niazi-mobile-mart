/**
 * Direct Advance Voucher PostgreSQL Repository
 *
 * Implements atomic, concurrency-safe PostgreSQL persistence for:
 *   - INSTANT_INVENTORY (registration-only product + initial stock, no duplicate POS sale)
 *   - DIRECT_ADVANCE (immediate physical delivery + financial obligation + pending inventory match)
 *   - PRE_BOOKING (zero initial delivery + advance collection + deferred SALE debit on delivery)
 *
 * All financial mutations execute inside a single parent PoolClient transaction
 * using whole-PKR BIGINT arithmetic and row-level FOR UPDATE locking.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import {
  getSchemaCaps,
  resolveEffectiveCategoryId,
  resolveEffectiveUnitId,
  resolveProductSku,
} from './product.repo';
import { writeChangeLogEntry } from './change_log.repo';
import { NIAZI_ORGANIZATION_ID } from '../auth';

// ─── Domain Types ─────────────────────────────────────────────────────────────

export type VoucherType = 'INSTANT_INVENTORY' | 'DIRECT_ADVANCE' | 'PRE_BOOKING';
export type VoucherStatus = 'PENDING_RECEIPT' | 'PARTIALLY_MATCHED' | 'FULFILLED' | 'CANCELLED';

export interface VoucherRecord {
  id: string;
  voucher_number: string;
  voucher_type: VoucherType;
  organization_id: string;
  branch_id: string;
  customer_id: string | null;
  customer_name_snapshot: string;
  customer_phone_snapshot: string | null;
  product_id: string | null;
  product_name: string;
  spec_category: string | null;
  spec_quality: string | null;
  spec_color: string | null;
  spec_brand: string | null;
  spec_company: string | null;
  voucher_qty: number;
  delivered_qty: number;
  matched_qty: number;
  remaining_qty: number;
  locked_purchase_price: number;
  catalog_sale_price: number | null;
  voucher_sale_price: number;
  total_sale_amount: number;
  payment_method: string;
  payment_status: string;
  paid_amount: number;
  cash_movement_id: string | null;
  customer_ledger_id: string | null;
  sale_id: string | null;
  status: VoucherStatus;
  notes: string | null;
  performed_by: string;
  created_at: string;
  updated_at: string;
}

export interface VoucherPaymentRecord {
  id: string;
  organization_id: string;
  branch_id: string;
  voucher_id: string;
  payment_method: string;
  amount: number;
  reference_number: string | null;
  notes: string | null;
  cash_movement_id: string | null;
  customer_ledger_id: string | null;
  is_reversed: boolean;
  reversed_by_payment_id: string | null;
  performed_by: string;
  created_at: string;
  account_id: string | null; // Phase 1: FK to business_accounts for EASYPAISA/JAZZCASH/BANK_TRANSFER
}

export interface VoucherInventoryMatchRecord {
  id: string;
  organization_id: string;
  voucher_id: string;
  purchase_id: string | null;
  purchase_line_id: string | null;
  stock_movement_in_id: string | null;
  stock_movement_out_id: string | null;
  branch_id: string;
  product_id: string;
  quantity_matched: number;
  locked_unit_cost: number;
  actual_receiving_cost: number;
  unit_cost_discrepancy: number;
  total_cost_discrepancy: number;
  reconciliation_notes: string | null;
  matched_by: string;
  created_at: string;
}

export interface VoucherDeliveryRecord {
  id: string;
  voucher_id: string;
  quantity_delivered: number;
  customer_ledger_id: string | null;
  idempotency_key: string;
  request_fingerprint: string | null;
  performed_by: string;
  notes: string | null;
  created_at: string;
}

export function mapVoucherDeliveryRow(r: Record<string, unknown>): VoucherDeliveryRecord {
  return {
    id: String(r['id']),
    voucher_id: String(r['voucher_id']),
    quantity_delivered: Number(r['quantity_delivered']),
    customer_ledger_id: r['customer_ledger_id'] ? String(r['customer_ledger_id']) : null,
    idempotency_key: String(r['idempotency_key']),
    request_fingerprint: r['request_fingerprint'] ? String(r['request_fingerprint']) : null,
    performed_by: String(r['performed_by']),
    notes: r['notes'] ? String(r['notes']) : null,
    created_at: String(r['created_at']),
  };
}

export interface VoucherListFilter {
  organization_id: string;
  branch_id?: string | null;
  voucher_type?: VoucherType | null;
  status?: VoucherStatus | null;
  customer_id?: string | null;
  search?: string | null;
  limit?: number;
  offset?: number;
}

export interface VoucherPaymentInput {
  method: 'CASH' | 'CARD' | 'BANK_TRANSFER' | 'EASYPAISA' | 'JAZZCASH' | 'OTHER';
  amount: number;
  reference_number?: string | null;
  notes?: string | null;
  account_id?: string | null; // Phase 1: FK to business_accounts for EASYPAISA/JAZZCASH/BANK_TRANSFER
}

export interface CreateVoucherRepoInput {
  voucher_type: VoucherType;
  organization_id: string;
  branch_id: string;
  performed_by: string;
  customer_id: string | null;
  customer_name_snapshot: string;
  customer_phone_snapshot: string | null;
  product_id: string | null;
  product_name: string;
  spec_category: string | null;
  spec_quality: string | null;
  spec_color: string | null;
  spec_brand: string | null;
  spec_company: string | null;
  supplier_id?: string | null;
  supplier_invoice_number?: string | null;
  pending_admin_review?: boolean;
  new_product?: {
    name: string;
    category_id?: string | null;
    brand_id?: string | null;
    company_id?: string | null;
    color_id?: string | null;
    quality_id?: string | null;
    unit_id?: string | null;
    sku?: string | null;
    barcode?: string | null;
    description?: string | null;
    purchase_price: number;
    catalog_sale_price: number;
    open_stock: number;
    low_stock_threshold?: number;
  } | null;
  voucher_qty: number;
  delivered_qty: number;
  locked_purchase_price: number;
  catalog_sale_price: number | null;
  voucher_sale_price: number;
  payment_method: string;
  payment_status: string;
  paid_amount: number;
  payments: VoucherPaymentInput[];
  post_sale_debit: boolean;
  sale_debit_amount: number;
  post_payment_credit: boolean;
  payment_credit_amount: number;
  notes: string | null;
  idempotency_key: string | null;
  request_fingerprint: string | null;
}

export interface CreateVoucherResult {
  voucher: VoucherRecord;
  payments: VoucherPaymentRecord[];
  customer_balance_after: number | null;
  registered_product: Record<string, unknown> | null;
  idempotent_replay: boolean;
}

export class VoucherRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'VoucherRepoError';
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getPeriodYYYYMM(date = new Date()): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${yyyy}${mm}`;
}

function advisoryLockKey(branchId: string, key: string): [number, number] {
  const hash = createHash('sha256').update(`voucher:${branchId}:${key}`).digest();
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

function normalizeProductName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function sanitizeOptionalUuid(val?: string | null): string | null {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length >= 32 ? trimmed : null;
}

function mapVoucherRow(row: Record<string, unknown>): VoucherRecord {
  return {
    id: String(row['id']),
    voucher_number: String(row['voucher_number']),
    voucher_type: String(row['voucher_type']) as VoucherType,
    organization_id: String(row['organization_id']),
    branch_id: String(row['branch_id']),
    customer_id: row['customer_id'] ? String(row['customer_id']) : null,
    customer_name_snapshot: String(row['customer_name_snapshot']),
    customer_phone_snapshot: row['customer_phone_snapshot'] ? String(row['customer_phone_snapshot']) : null,
    product_id: row['product_id'] ? String(row['product_id']) : null,
    product_name: String(row['product_name']),
    spec_category: row['spec_category'] ? String(row['spec_category']) : null,
    spec_quality: row['spec_quality'] ? String(row['spec_quality']) : null,
    spec_color: row['spec_color'] ? String(row['spec_color']) : null,
    spec_brand: row['spec_brand'] ? String(row['spec_brand']) : null,
    spec_company: row['spec_company'] ? String(row['spec_company']) : null,
    voucher_qty: Number(row['voucher_qty']),
    delivered_qty: Number(row['delivered_qty']),
    matched_qty: Number(row['matched_qty']),
    remaining_qty: Number(row['remaining_qty']),
    locked_purchase_price: Number(row['locked_purchase_price']),
    catalog_sale_price: row['catalog_sale_price'] != null ? Number(row['catalog_sale_price']) : null,
    voucher_sale_price: Number(row['voucher_sale_price']),
    total_sale_amount: Number(row['total_sale_amount']),
    payment_method: String(row['payment_method']),
    payment_status: String(row['payment_status']),
    paid_amount: Number(row['paid_amount']),
    cash_movement_id: row['cash_movement_id'] ? String(row['cash_movement_id']) : null,
    customer_ledger_id: row['customer_ledger_id'] ? String(row['customer_ledger_id']) : null,
    sale_id: row['sale_id'] ? String(row['sale_id']) : null,
    status: String(row['status']) as VoucherStatus,
    notes: row['notes'] ? String(row['notes']) : null,
    performed_by: String(row['performed_by']),
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
  };
}

function mapVoucherPaymentRow(row: Record<string, unknown>): VoucherPaymentRecord {
  return {
    id: String(row['id']),
    organization_id: String(row['organization_id']),
    branch_id: String(row['branch_id']),
    voucher_id: String(row['voucher_id']),
    payment_method: String(row['payment_method']),
    amount: Number(row['amount']),
    reference_number: row['reference_number'] ? String(row['reference_number']) : null,
    notes: row['notes'] ? String(row['notes']) : null,
    cash_movement_id: row['cash_movement_id'] ? String(row['cash_movement_id']) : null,
    customer_ledger_id: row['customer_ledger_id'] ? String(row['customer_ledger_id']) : null,
    is_reversed: Boolean(row['is_reversed']),
    reversed_by_payment_id: row['reversed_by_payment_id'] ? String(row['reversed_by_payment_id']) : null,
    performed_by: String(row['performed_by']),
    created_at: String(row['created_at']),
    account_id: row['account_id'] ? String(row['account_id']) : null, // Phase 1
  };
}

function mapVoucherMatchRow(row: Record<string, unknown>): VoucherInventoryMatchRecord {
  return {
    id: String(row['id']),
    organization_id: String(row['organization_id']),
    voucher_id: String(row['voucher_id']),
    purchase_id: row['purchase_id'] ? String(row['purchase_id']) : null,
    purchase_line_id: row['purchase_line_id'] ? String(row['purchase_line_id']) : null,
    stock_movement_in_id: row['stock_movement_in_id'] ? String(row['stock_movement_in_id']) : null,
    stock_movement_out_id: row['stock_movement_out_id'] ? String(row['stock_movement_out_id']) : null,
    branch_id: String(row['branch_id']),
    product_id: String(row['product_id']),
    quantity_matched: Number(row['quantity_matched']),
    locked_unit_cost: Number(row['locked_unit_cost']),
    actual_receiving_cost: Number(row['actual_receiving_cost']),
    unit_cost_discrepancy: Number(row['unit_cost_discrepancy']),
    total_cost_discrepancy: Number(row['total_cost_discrepancy']),
    reconciliation_notes: row['reconciliation_notes'] ? String(row['reconciliation_notes']) : null,
    matched_by: String(row['matched_by']),
    created_at: String(row['created_at']),
  };
}

/**
 * Generates an atomic, branch-scoped monthly voucher number:
 * Format: <BRANCH_CODE>-VCH-<YYYYMM>-<000001>
 */
async function allocateVoucherNumber(client: PoolClient, branchId: string): Promise<string> {
  const branchRes = await client.query<{ code: string }>(
    'SELECT code FROM branches WHERE id = $1',
    [branchId]
  );
  const branchCode = (branchRes.rows[0]?.code || 'MAIN').trim().toUpperCase();
  const periodYYYYMM = getPeriodYYYYMM();

  const seqRes = await client.query<{ seq: string }>(
    `INSERT INTO voucher_counters (branch_id, period_yyyymm, next_value)
     VALUES ($1, $2, 2)
     ON CONFLICT (branch_id, period_yyyymm)
     DO UPDATE SET next_value = voucher_counters.next_value + 1
     RETURNING (next_value - 1)::TEXT AS seq`,
    [branchId, periodYYYYMM]
  );
  const seqNum = Number(seqRes.rows[0]?.seq ?? 1);
  return `${branchCode}-VCH-${periodYYYYMM}-${String(seqNum).padStart(6, '0')}`;
}

/**
 * Computes current customer balance (SUM(debit) - SUM(credit)) inside an active transaction.
 * Caller MUST hold FOR UPDATE on the customer row.
 */
async function getCustomerBalanceTx(client: PoolClient, customerId: string): Promise<number> {
  const res = await client.query<{ balance: string }>(
    `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
     FROM customer_ledger_entries
     WHERE customer_id = $1`,
    [customerId]
  );
  return Number(res.rows[0]?.balance ?? 0);
}

/**
 * Atomically validates branch/warehouse eligibility, locks the branch stock row
 * with FOR UPDATE, enforces available-stock sufficiency, deducts delivered quantity
 * using a relative UPDATE, and logs a matching stock_movements ('OUT') entry on the
 * caller's active PoolClient transaction.
 */
async function deductVoucherStockTx(
  client: PoolClient,
  params: {
    branch_id: string;
    product_id: string;
    product_name: string;
    quantity: number;
    reference_id: string;
    reason: string;
    performed_by: string;
    now: string;
  }
): Promise<void> {
  const bRes = await client.query<{
    id?: string;
    is_active?: number | boolean;
    is_warehouse?: number | boolean;
  }>('SELECT id, is_active, is_warehouse FROM branches WHERE id = $1', [params.branch_id]);
  if (bRes.rows.length > 0) {
    const bRow = bRes.rows[0]!;
    if (bRow.is_active === false || bRow.is_active === 0) {
      throw new VoucherRepoError(`Branch '${params.branch_id}' is inactive`, 400);
    }
    if (bRow.is_warehouse === true || bRow.is_warehouse === 1) {
      throw new VoucherRepoError(
        'Vouchers cannot deliver stock directly from the Central Warehouse. Transfer stock to a retail branch first.',
        400
      );
    }
  }

  const stockRes = await client.query<{ quantity: string | number }>(
    'SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2 FOR UPDATE',
    [params.product_id, params.branch_id]
  );
  if (stockRes.rows.length === 0) {
    throw new VoucherRepoError(
      `Stock record not found for product '${params.product_name}' at this branch. Please initialize stock before delivering.`,
      400
    );
  }

  const currentStock = Number(stockRes.rows[0]!.quantity ?? 0);
  if (currentStock < params.quantity) {
    throw new VoucherRepoError(
      `Insufficient stock for product '${params.product_name}': available ${currentStock}, requested ${params.quantity}`,
      400
    );
  }

  const updRes = await client.query<{ previous_stock: string | number; new_stock: string | number }>(
    `UPDATE stock
        SET quantity = quantity - $1, updated_at = $2
      WHERE product_id = $3 AND branch_id = $4
      RETURNING (quantity + $1) AS previous_stock, quantity AS new_stock`,
    [params.quantity, params.now, params.product_id, params.branch_id]
  );
  const prevStock =
    updRes.rows.length > 0 ? Number(updRes.rows[0]!.previous_stock) : currentStock;
  const newStock =
    updRes.rows.length > 0 ? Number(updRes.rows[0]!.new_stock) : currentStock - params.quantity;

  await client.query(
    `INSERT INTO stock_movements
       (id, product_id, branch_id, movement_type, quantity, previous_stock, resulting_stock,
        reason, performed_by, reference_id, created_at)
     VALUES ($1, $2, $3, 'OUT', $4, $5, $6, $7, $8, $9, $10)`,
    [
      uuidv4(),
      params.product_id,
      params.branch_id,
      params.quantity,
      prevStock,
      newStock,
      params.reason,
      params.performed_by,
      params.reference_id,
      params.now,
    ]
  );
}

/**
 * Records a physical cash IN movement against the active OPEN cash session for branchId.
 * Fails closed if no open cash session exists.
 */
async function recordOpenSessionCashInTx(
  client: PoolClient,
  branchId: string,
  amount: number,
  referenceId: string,
  referenceNumber: string,
  description: string,
  performedBy: string,
  now: string
): Promise<string> {
  const sessionRes = await client.query<{ id: string }>(
    `SELECT id FROM cash_sessions
     WHERE branch_id = $1 AND status = 'OPEN'
     ORDER BY opened_at DESC LIMIT 1`,
    [branchId]
  );
  if (!sessionRes.rows[0]) {
    throw new VoucherRepoError(
      'No open cash session found for this branch. Open a cash session before accepting cash voucher payments.',
      400
    );
  }
  const sessionId = sessionRes.rows[0].id;
  const movementId = uuidv4();
  await client.query(
    `INSERT INTO cash_movements
       (id, session_id, branch_id, movement_type, direction, amount,
        reference_id, reference_number, payment_method, description, performed_by, created_at)
     VALUES ($1, $2, $3, 'CUSTOMER_PAYMENT', 'IN', $4, $5, $6, 'CASH', $7, $8, $9)`,
    [movementId, sessionId, branchId, amount, referenceId, referenceNumber, description, performedBy, now]
  );
  return movementId;
}

// ─── Repository Operations ────────────────────────────────────────────────────

export async function createVoucherTx(
  pool: Pool,
  client: PoolClient,
  input: CreateVoucherRepoInput
): Promise<CreateVoucherResult> {
  const now = new Date().toISOString();

  // 1. Idempotency serialization & replay check
  if (input.idempotency_key) {
    const [k1, k2] = advisoryLockKey(input.branch_id, input.idempotency_key);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

    const existingRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM pos_direct_vouchers
       WHERE branch_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.branch_id, input.idempotency_key]
    );
    if (existingRes.rows.length > 0) {
      const existing = mapVoucherRow(existingRes.rows[0]!);
      const storedFingerprint = existingRes.rows[0]!['request_fingerprint'] as string | null;
      if (storedFingerprint && input.request_fingerprint && storedFingerprint !== input.request_fingerprint) {
        throw new VoucherRepoError(
          `Idempotency key '${input.idempotency_key}' was already used for a different voucher payload.`,
          409
        );
      }
      const payRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM pos_voucher_payments WHERE voucher_id = $1 ORDER BY created_at ASC',
        [existing.id]
      );
      let prodRow: Record<string, unknown> | null = null;
      if (existing.product_id) {
        const pRes = await client.query<Record<string, unknown>>(
          'SELECT * FROM products WHERE id = $1 LIMIT 1',
          [existing.product_id]
        );
        prodRow = pRes.rows[0] ?? null;
      }
      let balAfter: number | null = null;
      if (existing.customer_id) {
        balAfter = await getCustomerBalanceTx(client, existing.customer_id);
      }
      return {
        voucher: existing,
        payments: payRes.rows.map(mapVoucherPaymentRow),
        customer_balance_after: balAfter,
        registered_product: prodRow,
        idempotent_replay: true,
      };
    }
  }

  // 2. Lock customer row if registered customer is specified
  let customerBalanceAfter: number | null = null;
  let runningCustomerBalance = 0;
  if (input.customer_id) {
    const custRes = await client.query<{ id: string }>(
      'SELECT id FROM customers WHERE id = $1 FOR UPDATE',
      [input.customer_id]
    );
    if (custRes.rows.length === 0) {
      throw new VoucherRepoError(`Customer '${input.customer_id}' not found`, 404);
    }
    runningCustomerBalance = await getCustomerBalanceTx(client, input.customer_id);
    customerBalanceAfter = runningCustomerBalance;
  }

  // 3. For INSTANT_INVENTORY with new_product: create catalog product + initial stock atomically
  let resolvedProductId = input.product_id;
  let registeredProduct: Record<string, unknown> | null = null;

  if ((input.voucher_type === 'INSTANT_INVENTORY' || input.voucher_type === 'DIRECT_ADVANCE') && input.new_product) {
    const np = input.new_product;
    const caps = await getSchemaCaps(pool);
    const categoryId = await resolveEffectiveCategoryId(pool, np.category_id);
    const unitId = await resolveEffectiveUnitId(pool, np.unit_id);
    const resolvedSku = await resolveProductSku(pool, categoryId, np.sku);
    const activeVal = caps.isActiveBool ? true : 1;
    const newProductId = uuidv4();
    const normalizedName = normalizeProductName(np.name);
    const barcodeVal = np.barcode && np.barcode.trim().length > 0 ? np.barcode.trim() : null;
    const threshold = np.low_stock_threshold ?? 2;

    const prodInsertRes = await client.query<Record<string, unknown>>(
      `INSERT INTO products (
         id, name, normalized_name, sku, barcode, ${caps.catCol}, brand_id,
         company_id, quality_id, color_id, unit_id, purchase_price, average_cost, sale_price,
         low_stock_threshold, is_active, pending_admin_review, description, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       RETURNING *`,
      [
        newProductId,
        np.name.trim(),
        normalizedName,
        resolvedSku,
        barcodeVal,
        categoryId,
        sanitizeOptionalUuid(np.brand_id),
        sanitizeOptionalUuid(np.company_id),
        sanitizeOptionalUuid(np.quality_id),
        sanitizeOptionalUuid(np.color_id),
        unitId,
        np.purchase_price,
        np.purchase_price,
        np.catalog_sale_price,
        threshold,
        activeVal,
        Boolean(input.pending_admin_review),
        np.description ?? 'Created via POS Product Advance Voucher',
        now,
        now,
      ]
    );
    registeredProduct = prodInsertRes.rows[0] ?? null;
    resolvedProductId = newProductId;

    const openQty = Math.max(0, Math.round(np.open_stock));
    const deliveredNewQty =
      input.voucher_type === 'DIRECT_ADVANCE'
        ? Math.max(0, Math.round(input.delivered_qty))
        : 0;
    const grossOpenQty = openQty + deliveredNewQty;

    await client.query(
      `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (product_id, branch_id)
       DO UPDATE SET quantity = stock.quantity + $3, updated_at = $4`,
      [newProductId, input.branch_id, openQty, now]
    );

    if (grossOpenQty > 0) {
      const entryId = uuidv4();
      const refNo = `OP-VCH-${Date.now()}`;
      await client.query(
        `INSERT INTO opening_stock_entries (
           id, organization_id, branch_id, product_id, quantity, unit_cost,
           reference_number, performed_by, notes, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          entryId,
          input.organization_id || NIAZI_ORGANIZATION_ID,
          input.branch_id,
          newProductId,
          grossOpenQty,
          np.purchase_price,
          refNo,
          input.performed_by,
          'Opening Stock via POS Voucher Registration',
          now,
        ]
      );

      await client.query(
        `INSERT INTO stock_movements (
           id, product_id, branch_id, movement_type, quantity,
           previous_stock, resulting_stock, reason, performed_by, reference_id, created_at
         ) VALUES ($1, $2, $3, 'IN', $4, 0, $5, 'Opening Stock (Voucher Registration)', $6, $7, $8)`,
        [uuidv4(), newProductId, input.branch_id, grossOpenQty, grossOpenQty, input.performed_by, entryId, now]
      );
    }
  } else if (resolvedProductId) {
    const pRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM products WHERE id = $1 LIMIT 1',
      [resolvedProductId]
    );
    if (pRes.rows.length === 0) {
      throw new VoucherRepoError(`Product '${resolvedProductId}' not found`, 404);
    }
    registeredProduct = pRes.rows[0] ?? null;
    if (registeredProduct) {
      const dbPurchase = Math.round(Number(registeredProduct['purchase_price'] ?? 0));
      const dbAvg = Math.round(Number(registeredProduct['average_cost'] ?? 0));
      const dbCostBasis = dbPurchase > 0 ? dbPurchase : (dbAvg > 0 ? dbAvg : 0);
      const authoritativeCost = Math.max(input.locked_purchase_price, dbCostBasis);
      if (authoritativeCost > 0 && input.voucher_sale_price < authoritativeCost) {
        throw new VoucherRepoError(
          `Voucher selling price (Rs. ${input.voucher_sale_price.toLocaleString()}) cannot be below authoritative product cost (Rs. ${authoritativeCost.toLocaleString()}).`,
          400
        );
      }
    }
  }

  // 4. Allocate atomic branch-scoped voucher number
  const voucherId = uuidv4();
  const voucherNumber = await allocateVoucherNumber(client, input.branch_id);

  // 5. Financial ledger entries (DIRECT_ADVANCE / PRE_BOOKING only; NEVER for INSTANT_INVENTORY)
  let primaryLedgerId: string | null = null;
  let primaryCashMovementId: string | null = null;

  if (input.post_sale_debit && input.sale_debit_amount > 0 && input.customer_id) {
    runningCustomerBalance += input.sale_debit_amount;
    customerBalanceAfter = runningCustomerBalance;
    primaryLedgerId = uuidv4();
    await client.query(
      `INSERT INTO customer_ledger_entries
         (id, customer_id, reference_id, reference_number, entry_type,
          debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
      [
        primaryLedgerId,
        input.customer_id,
        voucherId,
        voucherNumber,
        input.sale_debit_amount,
        runningCustomerBalance,
        `Direct Advance Voucher ${voucherNumber} (${input.product_name} x${input.voucher_qty})`,
        input.performed_by,
        now,
      ]
    );
  }

  // 6. Determine initial voucher status
  const initialStatus: VoucherStatus =
    input.voucher_type === 'INSTANT_INVENTORY' ? 'FULFILLED' : 'PENDING_RECEIPT';

  // 7. Insert pos_direct_vouchers header
  const insertVoucherRes = await client.query<Record<string, unknown>>(
    `INSERT INTO pos_direct_vouchers (
       id, voucher_number, voucher_type, organization_id, branch_id,
       customer_id, customer_name_snapshot, customer_phone_snapshot,
       product_id, product_name, spec_category, spec_quality, spec_color, spec_brand, spec_company,
       voucher_qty, delivered_qty, matched_qty,
       locked_purchase_price, catalog_sale_price, voucher_sale_price,
       payment_method, payment_status, paid_amount,
       cash_movement_id, customer_ledger_id, status, notes,
       performed_by, created_at, updated_at, idempotency_key, request_fingerprint,
       supplier_id, supplier_invoice_number
     ) VALUES (
       $1,$2,$3,$4,$5,
       $6,$7,$8,
       $9,$10,$11,$12,$13,$14,$15,
       $16,$17,0,
       $18,$19,$20,
       $21,$22,$23,
       NULL,$24,$25,$26,
       $27,$28,$28,$29,$30,
       $31,$32
     )
     RETURNING *`,
    [
      voucherId,
      voucherNumber,
      input.voucher_type,
      input.organization_id,
      input.branch_id,
      input.customer_id,
      input.customer_name_snapshot,
      input.customer_phone_snapshot,
      resolvedProductId,
      input.product_name,
      input.spec_category,
      input.spec_quality,
      input.spec_color,
      input.spec_brand,
      input.spec_company,
      input.voucher_qty,
      input.delivered_qty,
      input.locked_purchase_price,
      input.catalog_sale_price,
      input.voucher_sale_price,
      input.payment_method,
      input.payment_status,
      input.paid_amount,
      primaryLedgerId,
      initialStatus,
      input.notes,
      input.performed_by,
      now,
      input.idempotency_key,
      input.request_fingerprint,
      input.supplier_id ?? null,
      input.supplier_invoice_number ?? null,
    ]
  );

  // 7b. DEF-VCH-INV-01: Deduct physical branch stock for DIRECT_ADVANCE deliveries of existing products.
  // - Existing product (!input.new_product && resolvedProductId): lock stock FOR UPDATE, fail closed if missing/insufficient, deduct & log OUT.
  // - New product (input.new_product): open_stock IN movement already records shelf stock; do not double-deduct or deduct nonexistent stock.
  // - INSTANT_INVENTORY and PRE_BOOKING (delivered_qty = 0): no stock deduction at creation.
  if (
    input.voucher_type === 'DIRECT_ADVANCE' &&
    input.delivered_qty > 0 &&
    resolvedProductId &&
    !input.new_product
  ) {
    await deductVoucherStockTx(client, {
      branch_id: input.branch_id,
      product_id: resolvedProductId,
      product_name: input.product_name,
      quantity: input.delivered_qty,
      reference_id: voucherId,
      reason: `Direct Advance Voucher ${voucherNumber}`,
      performed_by: input.performed_by,
      now,
    });
  } else if (
    input.voucher_type === 'DIRECT_ADVANCE' &&
    input.delivered_qty > 0 &&
    resolvedProductId &&
    input.new_product
  ) {
    // VCP-2: Branch stock row is already initialized to remaining shelf stock (openQty).
    // Record the matching OUT movement (grossOpenQty -> openQty) without deducting stock twice.
    const deliveredQty = Math.max(0, Math.round(input.delivered_qty));
    const remainingQty = Math.max(0, Math.round(input.new_product.open_stock));
    const previousQty = remainingQty + deliveredQty;
    await client.query(
      `INSERT INTO stock_movements (
         id, product_id, branch_id, movement_type, quantity,
         previous_stock, resulting_stock, reason, performed_by, reference_id, created_at
       ) VALUES ($1, $2, $3, 'OUT', $4, $5, $6, $7, $8, $9, $10)`,
      [
        uuidv4(),
        resolvedProductId,
        input.branch_id,
        deliveredQty,
        previousQty,
        remainingQty,
        `Direct Advance Voucher ${voucherNumber}`,
        input.performed_by,
        voucherId,
        now,
      ]
    );
  }

  // 8. Insert multi-tender payments + cash movements + payment ledger credit
  const insertedPayments: VoucherPaymentRecord[] = [];
  if (input.payments.length > 0 && input.voucher_type !== 'INSTANT_INVENTORY') {
    let paymentLedgerId: string | null = null;
    if (input.post_payment_credit && input.payment_credit_amount > 0 && input.customer_id) {
      runningCustomerBalance -= input.payment_credit_amount;
      customerBalanceAfter = runningCustomerBalance;
      paymentLedgerId = uuidv4();
      await client.query(
        `INSERT INTO customer_ledger_entries
           (id, customer_id, reference_id, reference_number, entry_type,
            debit, credit, balance_after, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
        [
          paymentLedgerId,
          input.customer_id,
          voucherId,
          voucherNumber,
          input.payment_credit_amount,
          runningCustomerBalance,
          `Voucher ${input.voucher_type === 'PRE_BOOKING' ? 'Advance' : 'Payment'} ${voucherNumber}`,
          input.performed_by,
          now,
        ]
      );
      if (!primaryLedgerId) {
        primaryLedgerId = paymentLedgerId;
      }
    }

    for (const tender of input.payments) {
      const paymentId = uuidv4();
      let cashMovementId: string | null = null;

      if (tender.method === 'CASH') {
        cashMovementId = await recordOpenSessionCashInTx(
          client,
          input.branch_id,
          tender.amount,
          voucherId,
          voucherNumber,
          `Voucher payment (${voucherNumber}) - ${input.customer_name_snapshot}`,
          input.performed_by,
          now
        );
        if (!primaryCashMovementId) {
          primaryCashMovementId = cashMovementId;
        }
      }

      const pRes = await client.query<Record<string, unknown>>(
        `INSERT INTO pos_voucher_payments (
           id, organization_id, branch_id, voucher_id, payment_method, amount,
           reference_number, notes, cash_movement_id, customer_ledger_id,
           is_reversed, performed_by, created_at, account_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,FALSE,$11,$12,$13)
         RETURNING *`,
        [
          paymentId,
          input.organization_id,
          input.branch_id,
          voucherId,
          tender.method,
          tender.amount,
          tender.reference_number ?? null,
          tender.notes ?? null,
          cashMovementId,
          paymentLedgerId,
          input.performed_by,
          now,
          tender.account_id ?? null,
        ]
      );
      insertedPayments.push(mapVoucherPaymentRow(pRes.rows[0]!));
    }

    if (primaryCashMovementId || primaryLedgerId) {
      await client.query(
        `UPDATE pos_direct_vouchers
         SET cash_movement_id = COALESCE($1, cash_movement_id),
             customer_ledger_id = COALESCE($2, customer_ledger_id)
         WHERE id = $3`,
        [primaryCashMovementId, primaryLedgerId, voucherId]
      );
    }
  }

  // Re-fetch header to reflect updated cash_movement_id / customer_ledger_id
  const finalHeaderRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1',
    [voucherId]
  );
  const voucher = mapVoucherRow(finalHeaderRes.rows[0] ?? insertVoucherRes.rows[0]!);

  try {
    await writeChangeLogEntry(client, {
      organizationId: input.organization_id,
      branchId: input.branch_id,
      eventType: 'VOUCHER_CREATED',
      entityType: 'pos_direct_voucher',
      entityId: voucherId,
      payloadStr: JSON.stringify({
        voucher_number: voucherNumber,
        voucher_type: input.voucher_type,
        total_sale_amount: voucher.total_sale_amount,
        paid_amount: voucher.paid_amount,
      }),
    });
  } catch (logErr) {
    console.error('[voucher.repo] change_log write warning:', logErr);
  }

  return {
    voucher,
    payments: insertedPayments,
    customer_balance_after: customerBalanceAfter,
    registered_product: registeredProduct,
    idempotent_replay: false,
  };
}

export async function getVoucherById(
  pool: Pool,
  voucherId: string,
  organizationId: string
): Promise<{
  voucher: VoucherRecord;
  payments: VoucherPaymentRecord[];
  matches: VoucherInventoryMatchRecord[];
} | null> {
  const res = await pool.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 LIMIT 1',
    [voucherId, organizationId]
  );
  if (res.rows.length === 0) return null;

  const [payRes, matchRes] = await Promise.all([
    pool.query<Record<string, unknown>>(
      'SELECT * FROM pos_voucher_payments WHERE voucher_id = $1 ORDER BY created_at ASC',
      [voucherId]
    ),
    pool.query<Record<string, unknown>>(
      'SELECT * FROM pos_voucher_inventory_matches WHERE voucher_id = $1 ORDER BY created_at ASC',
      [voucherId]
    ),
  ]);

  return {
    voucher: mapVoucherRow(res.rows[0]!),
    payments: payRes.rows.map(mapVoucherPaymentRow),
    matches: matchRes.rows.map(mapVoucherMatchRow),
  };
}

export async function listVouchers(pool: Pool, filter: VoucherListFilter): Promise<VoucherRecord[]> {
  const conditions: string[] = ['organization_id = $1'];
  const params: unknown[] = [filter.organization_id];

  if (filter.branch_id) {
    params.push(filter.branch_id);
    conditions.push(`branch_id = $${params.length}`);
  }
  if (filter.voucher_type) {
    params.push(filter.voucher_type);
    conditions.push(`voucher_type = $${params.length}`);
  }
  if (filter.status) {
    params.push(filter.status);
    conditions.push(`status = $${params.length}`);
  }
  if (filter.customer_id) {
    params.push(filter.customer_id);
    conditions.push(`customer_id = $${params.length}`);
  }
  if (filter.search && filter.search.trim()) {
    params.push(`%${filter.search.trim()}%`);
    const idx = params.length;
    conditions.push(`(voucher_number ILIKE $${idx} OR product_name ILIKE $${idx} OR customer_name_snapshot ILIKE $${idx})`);
  }

  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const offset = Math.max(filter.offset ?? 0, 0);
  params.push(limit, offset);

  const sql = `
    SELECT * FROM pos_direct_vouchers
    WHERE ${conditions.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT $${params.length - 1} OFFSET $${params.length}
  `;
  const res = await pool.query<Record<string, unknown>>(sql, params);
  return res.rows.map(mapVoucherRow);
}

export async function recordVoucherPaymentTx(
  client: PoolClient,
  params: {
    voucher_id: string;
    organization_id: string;
    branch_id: string;
    performed_by: string;
    payments: VoucherPaymentInput[];
    idempotency_key?: string | null;
  }
): Promise<{
  voucher: VoucherRecord;
  payments_added: VoucherPaymentRecord[];
  customer_balance_after: number | null;
  idempotent_replay: boolean;
}> {
  const now = new Date().toISOString();

  // Lock voucher row first
  const vRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [params.voucher_id, params.organization_id]
  );
  if (vRes.rows.length === 0) {
    throw new VoucherRepoError(`Voucher '${params.voucher_id}' not found`, 404);
  }
  const voucher = mapVoucherRow(vRes.rows[0]!);

  if (voucher.branch_id !== params.branch_id) {
    throw new VoucherRepoError('Branch mismatch: cannot record payment from another branch', 403);
  }
  if (voucher.status === 'CANCELLED') {
    throw new VoucherRepoError('Cannot record payment on a cancelled voucher', 400);
  }
  if (voucher.voucher_type === 'INSTANT_INVENTORY') {
    throw new VoucherRepoError('INSTANT_INVENTORY registration vouchers do not accept separate payments; collect payment via POS checkout.', 400);
  }

  // Idempotency check on payment key
  if (params.idempotency_key) {
    const dupRes = await client.query<Record<string, unknown>>(
      'SELECT * FROM pos_voucher_payments WHERE voucher_id = $1 AND idempotency_key = $2',
      [voucher.id, params.idempotency_key]
    );
    if (dupRes.rows.length > 0) {
      let balAfter: number | null = null;
      if (voucher.customer_id) balAfter = await getCustomerBalanceTx(client, voucher.customer_id);
      return {
        voucher,
        payments_added: dupRes.rows.map(mapVoucherPaymentRow),
        customer_balance_after: balAfter,
        idempotent_replay: true,
      };
    }
  }

  const totalIncoming = params.payments.reduce((sum, p) => sum + p.amount, 0);
  const outstandingBefore = Math.max(0, voucher.total_sale_amount - voucher.paid_amount);
  if (totalIncoming <= 0) {
    throw new VoucherRepoError('Total payment amount must be greater than zero', 400);
  }
  if (totalIncoming > outstandingBefore) {
    throw new VoucherRepoError(
      `Payment total (Rs ${totalIncoming.toLocaleString()}) exceeds remaining voucher balance (Rs ${outstandingBefore.toLocaleString()}).`,
      400
    );
  }

  let customerBalanceAfter: number | null = null;
  let paymentLedgerId: string | null = null;
  if (voucher.customer_id) {
    await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [voucher.customer_id]);
    const currentBal = await getCustomerBalanceTx(client, voucher.customer_id);
    customerBalanceAfter = currentBal - totalIncoming;
    paymentLedgerId = uuidv4();
    await client.query(
      `INSERT INTO customer_ledger_entries
         (id, customer_id, reference_id, reference_number, entry_type,
          debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
      [
        paymentLedgerId,
        voucher.customer_id,
        voucher.id,
        voucher.voucher_number,
        totalIncoming,
        customerBalanceAfter,
        `Additional payment for Voucher ${voucher.voucher_number}`,
        params.performed_by,
        now,
      ]
    );
  }

  const addedPayments: VoucherPaymentRecord[] = [];
  for (let i = 0; i < params.payments.length; i++) {
    const tender = params.payments[i]!;
    let cashMovementId: string | null = null;
    if (tender.method === 'CASH') {
      cashMovementId = await recordOpenSessionCashInTx(
        client,
        voucher.branch_id,
        tender.amount,
        voucher.id,
        voucher.voucher_number,
        `Voucher additional payment (${voucher.voucher_number})`,
        params.performed_by,
        now
      );
    }

    const rowKey = params.idempotency_key && i === 0 ? params.idempotency_key : null;
    const pRes = await client.query<Record<string, unknown>>(
      `INSERT INTO pos_voucher_payments (
         id, organization_id, branch_id, voucher_id, payment_method, amount,
         reference_number, notes, cash_movement_id, customer_ledger_id,
         is_reversed, idempotency_key, performed_by, created_at, account_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,FALSE,$11,$12,$13,$14)
       RETURNING *`,
      [
        uuidv4(),
        voucher.organization_id,
        voucher.branch_id,
        voucher.id,
        tender.method,
        tender.amount,
        tender.reference_number ?? null,
        tender.notes ?? null,
        cashMovementId,
        paymentLedgerId,
        rowKey,
        params.performed_by,
        now,
        tender.account_id ?? null,
      ]
    );
    addedPayments.push(mapVoucherPaymentRow(pRes.rows[0]!));
  }

  const newPaidAmount = voucher.paid_amount + totalIncoming;
  const newPaymentStatus =
    newPaidAmount >= voucher.total_sale_amount ? 'PAID' : 'PARTIALLY_PAID';

  const updatedRes = await client.query<Record<string, unknown>>(
    `UPDATE pos_direct_vouchers
     SET paid_amount = $1,
         payment_status = $2,
         updated_at = $3
     WHERE id = $4
     RETURNING *`,
    [newPaidAmount, newPaymentStatus, now, voucher.id]
  );

  return {
    voucher: mapVoucherRow(updatedRes.rows[0]!),
    payments_added: addedPayments,
    customer_balance_after: customerBalanceAfter,
    idempotent_replay: false,
  };
}

export async function deliverVoucherTx(
  client: PoolClient,
  params: {
    voucher_id: string;
    organization_id: string;
    branch_id: string;
    quantity_delivered: number;
    performed_by: string;
    idempotency_key: string;
    request_fingerprint?: string | null;
    notes?: string | null;
  }
): Promise<{
  voucher: VoucherRecord;
  customer_balance_after: number | null;
  idempotent_replay: boolean;
}> {
  const now = new Date().toISOString();

  // 1. Idempotency serialization via transaction advisory lock
  const [k1, k2] = advisoryLockKey(params.branch_id, `del:${params.voucher_id}:${params.idempotency_key}`);
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

  // 2. Idempotency replay and fingerprint check (DEF-03)
  const existingDelivery = await client.query<Record<string, unknown>>(
    `SELECT * FROM pos_voucher_deliveries
     WHERE voucher_id = $1 AND idempotency_key = $2`,
    [params.voucher_id, params.idempotency_key]
  );
  if (existingDelivery.rows.length > 0) {
    const existing = existingDelivery.rows[0]!;
    const storedFingerprint = existing['request_fingerprint'] as string | null;
    if (storedFingerprint && params.request_fingerprint && storedFingerprint !== params.request_fingerprint) {
      throw new VoucherRepoError(
        `Idempotency key '${params.idempotency_key}' was already used for a different delivery payload.`,
        409
      );
    }
    const vCurrent = await client.query<Record<string, unknown>>(
      'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2',
      [params.voucher_id, params.organization_id]
    );
    let balAfter: number | null = null;
    if (vCurrent.rows.length > 0 && vCurrent.rows[0]!['customer_id']) {
      balAfter = await getCustomerBalanceTx(client, String(vCurrent.rows[0]!['customer_id']));
    }
    return {
      voucher: mapVoucherRow(vCurrent.rows[0]!),
      customer_balance_after: balAfter,
      idempotent_replay: true,
    };
  }

  const vRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [params.voucher_id, params.organization_id]
  );
  if (vRes.rows.length === 0) {
    throw new VoucherRepoError(`Voucher '${params.voucher_id}' not found`, 404);
  }
  const voucher = mapVoucherRow(vRes.rows[0]!);

  if (voucher.branch_id !== params.branch_id) {
    throw new VoucherRepoError('Branch mismatch: cannot deliver voucher from another branch', 403);
  }
  if (voucher.status === 'CANCELLED') {
    throw new VoucherRepoError('Cannot record delivery on a cancelled voucher', 400);
  }

  const qtyToDeliver = Math.round(params.quantity_delivered);
  if (qtyToDeliver <= 0) {
    throw new VoucherRepoError('Delivered quantity must be greater than zero', 400);
  }
  if (voucher.delivered_qty + qtyToDeliver > voucher.voucher_qty) {
    throw new VoucherRepoError(
      `Cannot deliver ${qtyToDeliver} units: only ${voucher.voucher_qty - voucher.delivered_qty} undelivered units remain.`,
      400
    );
  }

  // Price-floor enforcement at delivery: trusted product DB cost takes precedence over locked_purchase_price if higher.
  let deliveryCostFloor = voucher.locked_purchase_price;
  if (voucher.product_id) {
    const pCostRes = await client.query<{ purchase_price: unknown; average_cost: unknown }>(
      'SELECT purchase_price, average_cost FROM products WHERE id = $1 LIMIT 1',
      [voucher.product_id]
    );
    if (pCostRes.rows.length > 0) {
      const dbPurchase = Math.round(Number(pCostRes.rows[0]!['purchase_price'] ?? 0));
      const dbAvg = Math.round(Number(pCostRes.rows[0]!['average_cost'] ?? 0));
      const dbCostBasis = dbPurchase > 0 ? dbPurchase : (dbAvg > 0 ? dbAvg : 0);
      deliveryCostFloor = Math.max(deliveryCostFloor, dbCostBasis);
    }
  }
  if (deliveryCostFloor > 0 && voucher.voucher_sale_price < deliveryCostFloor) {
    throw new VoucherRepoError(
      `Cannot deliver voucher: selling price (Rs. ${voucher.voucher_sale_price.toLocaleString()}) is below authoritative cost (Rs. ${deliveryCostFloor.toLocaleString()}).`,
      400
    );
  }

  // For PRE_BOOKING (where SALE debit was deferred until delivery), post SALE debit now
  let customerBalanceAfter: number | null = null;
  let deliveryLedgerId: string | null = null;
  if (voucher.voucher_type === 'PRE_BOOKING' && voucher.customer_id) {
    await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [voucher.customer_id]);
    const currentBal = await getCustomerBalanceTx(client, voucher.customer_id);
    const debitAmount = qtyToDeliver * voucher.voucher_sale_price;
    customerBalanceAfter = currentBal + debitAmount;
    deliveryLedgerId = uuidv4();
    await client.query(
      `INSERT INTO customer_ledger_entries
         (id, customer_id, reference_id, reference_number, entry_type,
          debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
      [
        deliveryLedgerId,
        voucher.customer_id,
        voucher.id,
        voucher.voucher_number,
        debitAmount,
        customerBalanceAfter,
        `Delivery recognized for Pre-Booking Voucher ${voucher.voucher_number} (Qty: ${qtyToDeliver})`,
        params.performed_by,
        now,
      ]
    );
  } else if (voucher.customer_id) {
    customerBalanceAfter = await getCustomerBalanceTx(client, voucher.customer_id);
  }

  // Record delivery event in pos_voucher_deliveries for idempotency, payload fingerprinting and audit trail.
  // Migration 051 created `notes`, whereas 052/053 IF NOT EXISTS DDL referenced `delivery_notes`.
  // Resolve the active column dynamically so both schema variants succeed (defaults to `notes` for mocks).
  const delivColRes = await client.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'pos_voucher_deliveries'
       AND column_name IN ('notes', 'delivery_notes')`
  );
  const delivCols = new Set(delivColRes.rows.map((r) => r.column_name));
  const deliveryNotesColumn = delivCols.has('notes')
    ? 'notes'
    : delivCols.has('delivery_notes')
      ? 'delivery_notes'
      : 'notes';

  await client.query(
    `INSERT INTO pos_voucher_deliveries
       (id, voucher_id, quantity_delivered, customer_ledger_id, idempotency_key, request_fingerprint, performed_by, ${deliveryNotesColumn}, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      uuidv4(),
      voucher.id,
      qtyToDeliver,
      deliveryLedgerId,
      params.idempotency_key,
      params.request_fingerprint ?? null,
      params.performed_by,
      params.notes ?? null,
      now,
    ]
  );

  // DEF-VCH-INV-01: Deduct physical branch stock when delivering a linked product
  if (voucher.product_id && qtyToDeliver > 0) {
    await deductVoucherStockTx(client, {
      branch_id: voucher.branch_id,
      product_id: voucher.product_id,
      product_name: voucher.product_name,
      quantity: qtyToDeliver,
      reference_id: voucher.id,
      reason: `Voucher Delivery ${voucher.voucher_number}`,
      performed_by: params.performed_by,
      now,
    });
  }

  const newDeliveredQty = voucher.delivered_qty + qtyToDeliver;
  const updatedRes = await client.query<Record<string, unknown>>(
    `UPDATE pos_direct_vouchers
     SET delivered_qty = $1,
         updated_at = $2
     WHERE id = $3
     RETURNING *`,
    [newDeliveredQty, now, voucher.id]
  );

  return {
    voucher: mapVoucherRow(updatedRes.rows[0]!),
    customer_balance_after: customerBalanceAfter,
    idempotent_replay: false,
  };
}

export async function matchVoucherInventoryTx(
  client: PoolClient,
  params: {
    voucher_id: string;
    organization_id: string;
    branch_id: string;
    product_id: string;
    purchase_id?: string | null;
    purchase_line_id?: string | null;
    stock_movement_in_id?: string | null;
    quantity_matched: number;
    actual_receiving_cost?: number | null;
    reconciliation_notes?: string | null;
    matched_by: string;
  }
): Promise<{
  voucher: VoucherRecord;
  match: VoucherInventoryMatchRecord;
}> {
  const now = new Date().toISOString();

  // 1. Lock voucher row
  const vRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [params.voucher_id, params.organization_id]
  );
  if (vRes.rows.length === 0) {
    throw new VoucherRepoError(`Voucher '${params.voucher_id}' not found`, 404);
  }
  const voucher = mapVoucherRow(vRes.rows[0]!);

  if (voucher.branch_id !== params.branch_id) {
    throw new VoucherRepoError('Branch mismatch: voucher belongs to a different branch', 403);
  }
  if (voucher.status === 'CANCELLED' || voucher.status === 'FULFILLED') {
    throw new VoucherRepoError(`Voucher is already ${voucher.status} and cannot be matched`, 400);
  }

  const qtyToMatch = Math.round(params.quantity_matched);
  if (qtyToMatch <= 0) {
    throw new VoucherRepoError('Matched quantity must be greater than zero', 400);
  }
  if (voucher.matched_qty + qtyToMatch > voucher.voucher_qty) {
    throw new VoucherRepoError(
      `Cannot match ${qtyToMatch} units: only ${voucher.voucher_qty - voucher.matched_qty} unmatched units remain for this voucher.`,
      400
    );
  }
  if (voucher.product_id && voucher.product_id !== params.product_id) {
    throw new VoucherRepoError('Product identity mismatch against voucher product', 400);
  }

  let resolvedPurchaseId = params.purchase_id ?? null;
  let actualCost = params.actual_receiving_cost ?? voucher.locked_purchase_price;

  // 2. If purchase_line_id is provided, lock purchase_line and prevent over-matching / cross-branch matching
  if (params.purchase_line_id) {
    const plRes = await client.query<Record<string, unknown>>(
      `SELECT pl.id, pl.purchase_id, pl.product_id, pl.quantity, pl.unit_cost, p.branch_id
       FROM purchase_lines pl
       JOIN purchases p ON p.id = pl.purchase_id
       WHERE pl.id = $1
       FOR UPDATE OF pl`,
      [params.purchase_line_id]
    );
    if (plRes.rows.length === 0) {
      throw new VoucherRepoError(`Purchase line '${params.purchase_line_id}' not found`, 404);
    }
    const pl = plRes.rows[0]!;
    if (String(pl['branch_id']) !== params.branch_id) {
      throw new VoucherRepoError('Purchase line belongs to a different branch', 403);
    }
    if (String(pl['product_id']) !== params.product_id) {
      throw new VoucherRepoError('Purchase line product does not match requested product_id', 400);
    }
    const purchasedQty = Number(pl['quantity']);
    const matchedSoFarRes = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(quantity_matched), 0)::BIGINT AS total
       FROM pos_voucher_inventory_matches
       WHERE purchase_line_id = $1`,
      [params.purchase_line_id]
    );
    const matchedSoFar = Number(matchedSoFarRes.rows[0]?.total ?? 0);
    if (matchedSoFar + qtyToMatch > purchasedQty) {
      throw new VoucherRepoError(
        `Purchase line quantity exceeded: purchased ${purchasedQty}, already matched ${matchedSoFar}, requested ${qtyToMatch}`,
        400
      );
    }
    resolvedPurchaseId = String(pl['purchase_id']);
    actualCost = Number(pl['unit_cost']);
  } else if (params.stock_movement_in_id) {
    // VCH-05: Guard against over-matching when matching via stock_movement_in_id directly
    const smRes = await client.query<Record<string, unknown>>(
      `SELECT id, product_id, branch_id, quantity, movement_type
       FROM stock_movements
       WHERE id = $1`,
      [params.stock_movement_in_id]
    );
    if (smRes.rows.length === 0) {
      throw new VoucherRepoError(`Stock movement '${params.stock_movement_in_id}' not found`, 404);
    }
    const sm = smRes.rows[0]!;
    if (String(sm['branch_id']) !== params.branch_id) {
      throw new VoucherRepoError('Stock movement belongs to a different branch', 403);
    }
    if (String(sm['product_id']) !== params.product_id) {
      throw new VoucherRepoError('Stock movement product does not match requested product_id', 400);
    }
    if (String(sm['movement_type']) !== 'IN' && String(sm['movement_type']) !== 'TRANSFER_IN' && String(sm['movement_type']) !== 'ADJUSTMENT') {
      throw new VoucherRepoError(`Cannot match against ${sm['movement_type']} movement type; must be incoming stock`, 400);
    }
    const movementQty = Number(sm['quantity']);
    const matchedSoFarRes = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(quantity_matched), 0)::BIGINT AS total
       FROM pos_voucher_inventory_matches
       WHERE stock_movement_in_id = $1`,
      [params.stock_movement_in_id]
    );
    const matchedSoFar = Number(matchedSoFarRes.rows[0]?.total ?? 0);
    if (matchedSoFar + qtyToMatch > movementQty) {
      throw new VoucherRepoError(
        `Stock movement quantity exceeded: available ${movementQty}, already matched ${matchedSoFar}, requested ${qtyToMatch}`,
        400
      );
    }
  }

  // 3. Insert immutable reconciliation audit row
  const matchId = uuidv4();
  const matchRes = await client.query<Record<string, unknown>>(
    `INSERT INTO pos_voucher_inventory_matches (
       id, organization_id, voucher_id, purchase_id, purchase_line_id,
       stock_movement_in_id, stock_movement_out_id, branch_id, product_id,
       quantity_matched, locked_unit_cost, actual_receiving_cost,
       reconciliation_notes, matched_by, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING *`,
    [
      matchId,
      voucher.organization_id,
      voucher.id,
      resolvedPurchaseId,
      params.purchase_line_id ?? null,
      params.stock_movement_in_id ?? null,
      voucher.branch_id,
      params.product_id,
      qtyToMatch,
      voucher.locked_purchase_price,
      Math.round(actualCost),
      params.reconciliation_notes ?? null,
      params.matched_by,
      now,
    ]
  );

  const newMatchedQty = voucher.matched_qty + qtyToMatch;
  const newStatus: VoucherStatus =
    newMatchedQty >= voucher.voucher_qty ? 'FULFILLED' : 'PARTIALLY_MATCHED';

  const updatedVoucherRes = await client.query<Record<string, unknown>>(
    `UPDATE pos_direct_vouchers
     SET product_id = COALESCE(product_id, $1),
         matched_qty = $2,
         status = $3,
         updated_at = $4
     WHERE id = $5
     RETURNING *`,
    [params.product_id, newMatchedQty, newStatus, now, voucher.id]
  );

  return {
    voucher: mapVoucherRow(updatedVoucherRes.rows[0]!),
    match: mapVoucherMatchRow(matchRes.rows[0]!),
  };
}

export async function cancelVoucherTx(
  client: PoolClient,
  params: {
    voucher_id: string;
    organization_id: string;
    branch_id: string;
    reason?: string | null;
  }
): Promise<VoucherRecord> {
  const now = new Date().toISOString();

  const vRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [params.voucher_id, params.organization_id]
  );
  if (vRes.rows.length === 0) {
    throw new VoucherRepoError(`Voucher '${params.voucher_id}' not found`, 404);
  }
  const voucher = mapVoucherRow(vRes.rows[0]!);

  if (voucher.branch_id !== params.branch_id) {
    throw new VoucherRepoError('Branch mismatch: cannot cancel voucher from another branch', 403);
  }
  if (voucher.status === 'CANCELLED') {
    throw new VoucherRepoError('Voucher is already cancelled', 400);
  }
  if (voucher.status === 'FULFILLED' || voucher.matched_qty > 0) {
    throw new VoucherRepoError('Cannot cancel a voucher that has already been fulfilled or matched against inventory', 400);
  }
  if (voucher.paid_amount > 0 || voucher.delivered_qty > 0) {
    throw new VoucherRepoError(
      'Cannot cancel a voucher with recorded payments or physical deliveries. Refund/return reversal workflow is required.',
      400
    );
  }

  const updatedNotes = params.reason?.trim()
    ? `${voucher.notes ? voucher.notes + ' | ' : ''}Cancelled: ${params.reason.trim()}`
    : voucher.notes;

  const updatedRes = await client.query<Record<string, unknown>>(
    `UPDATE pos_direct_vouchers
     SET status = 'CANCELLED',
         notes = $1,
         updated_at = $2
     WHERE id = $3
     RETURNING *`,
    [updatedNotes, now, voucher.id]
  );

  return mapVoucherRow(updatedRes.rows[0]!);
}

// =============================================================================
// VOUCHER LIFECYCLE COMPLETION (Migration 060): SEARCH, RETURN, QUARANTINE
// =============================================================================

export type VoucherReturnType = 'RETURN' | 'REPLACEMENT';
export type VoucherRefundMethod =
  | 'CASH'
  | 'BANK'
  | 'EASYPAISA'
  | 'JAZZCASH'
  | 'CUSTOMER_CREDIT'
  | 'EXCHANGE_OFFSET';
export type InventoryReviewStatus = 'PENDING_ADMIN_REVIEW' | 'APPROVED' | 'REJECTED';

export interface VoucherReturnRecord {
  id: string;
  return_number: string;
  organization_id: string;
  branch_id: string;
  voucher_id: string;
  voucher_number?: string | null;
  return_type: VoucherReturnType;
  replacement_sale_id: string | null;
  replacement_voucher_id: string | null;
  product_id: string | null;
  product_name_snapshot: string;
  spec_category: string | null;
  spec_brand: string | null;
  spec_company: string | null;
  spec_quality: string | null;
  spec_color: string | null;
  returned_qty: number;
  unit_sale_price: number;
  unit_cost_snapshot: number;
  return_amount: number;
  refund_method: VoucherRefundMethod;
  refund_account_id: string | null;
  cash_movement_id: string | null;
  customer_ledger_id: string | null;
  inventory_review_status: InventoryReviewStatus;
  stock_movement_id: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  reason: string | null;
  notes: string | null;
  idempotency_key: string;
  performed_by: string;
  created_at: string;
  updated_at: string;
}

function mapVoucherReturnRow(row: Record<string, unknown>): VoucherReturnRecord {
  return {
    id: String(row['id']),
    return_number: String(row['return_number']),
    organization_id: String(row['organization_id']),
    branch_id: String(row['branch_id']),
    voucher_id: String(row['voucher_id']),
    voucher_number: row['voucher_number'] ? String(row['voucher_number']) : null,
    return_type: String(row['return_type']) as VoucherReturnType,
    replacement_sale_id: row['replacement_sale_id'] ? String(row['replacement_sale_id']) : null,
    replacement_voucher_id: row['replacement_voucher_id'] ? String(row['replacement_voucher_id']) : null,
    product_id: row['product_id'] ? String(row['product_id']) : null,
    product_name_snapshot: String(row['product_name_snapshot'] ?? ''),
    spec_category: row['spec_category'] ? String(row['spec_category']) : null,
    spec_brand: row['spec_brand'] ? String(row['spec_brand']) : null,
    spec_company: row['spec_company'] ? String(row['spec_company']) : null,
    spec_quality: row['spec_quality'] ? String(row['spec_quality']) : null,
    spec_color: row['spec_color'] ? String(row['spec_color']) : null,
    returned_qty: Number(row['returned_qty'] ?? 0),
    unit_sale_price: Number(row['unit_sale_price'] ?? 0),
    unit_cost_snapshot: Number(row['unit_cost_snapshot'] ?? 0),
    return_amount: Number(row['return_amount'] ?? 0),
    refund_method: String(row['refund_method']) as VoucherRefundMethod,
    refund_account_id: row['refund_account_id'] ? String(row['refund_account_id']) : null,
    cash_movement_id: row['cash_movement_id'] ? String(row['cash_movement_id']) : null,
    customer_ledger_id: row['customer_ledger_id'] ? String(row['customer_ledger_id']) : null,
    inventory_review_status: String(row['inventory_review_status']) as InventoryReviewStatus,
    stock_movement_id: row['stock_movement_id'] ? String(row['stock_movement_id']) : null,
    reviewed_by: row['reviewed_by'] ? String(row['reviewed_by']) : null,
    reviewed_at: row['reviewed_at'] ? String(row['reviewed_at']) : null,
    reason: row['reason'] ? String(row['reason']) : null,
    notes: row['notes'] ? String(row['notes']) : null,
    idempotency_key: String(row['idempotency_key']),
    performed_by: String(row['performed_by']),
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
  };
}

/**
 * Look up a customer voucher by full voucher_number (e.g. MAIN-VCH-202612-000002),
 * scanned barcode (* 000002 *), or unambiguous numeric suffix (000002).
 * Rejects ambiguous numeric suffixes with HTTP 409.
 */
export async function findVoucherByInvoiceOrBarcode(
  pool: Pool,
  rawQuery: string,
  branchId?: string | null
): Promise<{ voucher: VoucherRecord & { returned_qty: number }; payments: VoucherPaymentRecord[] } | null> {
  const cleaned = rawQuery.replace(/^\*+|\*+$/g, '').trim();
  if (!cleaned) return null;

  // 1. Exact voucher_number match (case-insensitive)
  const exactRes = await pool.query<Record<string, unknown>>(
    `SELECT * FROM pos_direct_vouchers WHERE UPPER(voucher_number) = UPPER($1) LIMIT 1`,
    [cleaned]
  );

  let row: Record<string, unknown> | null = exactRes.rows[0] ?? null;

  // 2. Numeric suffix match (e.g. "000002" matching "...-000002")
  if (!row && /^\d{1,12}$/.test(cleaned)) {
    const padded = cleaned.padStart(6, '0');
    const params: unknown[] = [`%-${padded}`];
    let sql = `SELECT * FROM pos_direct_vouchers WHERE voucher_number LIKE $1`;
    if (branchId) {
      sql += ` AND branch_id = $2`;
      params.push(branchId);
    }
    sql += ` ORDER BY created_at DESC LIMIT 2`;
    const suffixRes = await pool.query<Record<string, unknown>>(sql, params);
    if (suffixRes.rows.length > 1) {
      throw new VoucherRepoError(
        `Ambiguous voucher barcode suffix '${cleaned}'. Please enter the full voucher invoice number.`,
        409
      );
    }
    row = suffixRes.rows[0] ?? null;
  }

  if (!row) return null;

  const voucher = {
    ...mapVoucherRow(row),
    returned_qty: Number(row['returned_qty'] ?? 0),
  };

  const payRes = await pool.query<Record<string, unknown>>(
    'SELECT * FROM pos_voucher_payments WHERE voucher_id = $1 ORDER BY created_at ASC',
    [voucher.id]
  );
  const payments = payRes.rows.map(mapVoucherPaymentRow);

  return { voucher, payments };
}

export interface ReturnVoucherParams {
  organization_id: string;
  branch_id: string;
  voucher_id: string;
  voucher_number?: string | null;
  return_type: VoucherReturnType;
  returned_qty: number;
  refund_method: VoucherRefundMethod;
  refund_account_id?: string | null;
  replacement_sale_id?: string | null;
  replacement_voucher_id?: string | null;
  reason?: string | null;
  notes?: string | null;
  idempotency_key: string;
  performed_by: string;
}

/**
 * Atomically records a voucher return or replacement inside a transaction.
 * - Enforces advisory lock + FOR UPDATE + unique (branch_id, idempotency_key).
 * - Prevents over-return (returned_qty <= delivered_qty - existing_returned_qty).
 * - Quarantines returned stock in pos_voucher_returns (PENDING_ADMIN_REVIEW) without
 *   touching sellable stock.quantity until ADMIN explicitly approves.
 */
export async function returnVoucherTx(
  client: PoolClient,
  params: ReturnVoucherParams
): Promise<{ returnRecord: VoucherReturnRecord; voucher: VoucherRecord; idempotentReplay: boolean }> {
  const now = new Date().toISOString();

  // Serialize concurrent returns for this voucher
  const [k1, k2] = advisoryLockKey(params.branch_id, `vret:${params.voucher_id}`);
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

  // 1. Idempotency check
  const existingRes = await client.query<Record<string, unknown>>(
    `SELECT * FROM pos_voucher_returns WHERE branch_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [params.branch_id, params.idempotency_key]
  );
  if (existingRes.rows.length > 0) {
    const vNow = await client.query<Record<string, unknown>>(
      'SELECT * FROM pos_direct_vouchers WHERE id = $1',
      [params.voucher_id]
    );
    return {
      returnRecord: mapVoucherReturnRow(existingRes.rows[0]!),
      voucher: mapVoucherRow(vNow.rows[0]!),
      idempotentReplay: true,
    };
  }

  // 2. Lock original voucher
  const vRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [params.voucher_id, params.organization_id]
  );
  if (vRes.rows.length === 0) {
    throw new VoucherRepoError(`Voucher '${params.voucher_id}' not found`, 404);
  }
  const vRaw = vRes.rows[0]!;
  const voucher = mapVoucherRow(vRaw);
  const existingReturnedQty = Number(vRaw['returned_qty'] ?? 0);

  if (voucher.branch_id !== params.branch_id) {
    throw new VoucherRepoError('Branch mismatch: cannot return voucher from another branch', 403);
  }
  if (voucher.status === 'CANCELLED') {
    throw new VoucherRepoError('Cannot return a cancelled voucher', 409);
  }
  if (voucher.voucher_type === 'INSTANT_INVENTORY') {
    throw new VoucherRepoError('INSTANT_INVENTORY vouchers must be returned via ordinary POS sales return', 400);
  }
  if (!Number.isInteger(params.returned_qty) || params.returned_qty <= 0) {
    throw new VoucherRepoError('returned_qty must be a positive integer', 400);
  }
  const returnableQty = voucher.delivered_qty - existingReturnedQty;
  if (params.returned_qty > returnableQty) {
    throw new VoucherRepoError(
      `Cannot return ${params.returned_qty} unit(s): only ${returnableQty} delivered unit(s) remain returnable on voucher ${voucher.voucher_number}.`,
      409
    );
  }

  const returnAmount = voucher.voucher_sale_price * params.returned_qty;
  const returnId = uuidv4();
  const returnNumber = `VRET-${Date.now().toString().slice(-8)}-${returnId.slice(0, 4).toUpperCase()}`;

  // 3. Financial postings based on refund_method (CL-2: paid-cap guard + customer FOR UPDATE lock + ledger visibility)
  let cashMovementId: string | null = null;
  let customerLedgerId: string | null = null;

  // CL-2 (CL2-03): Lock registered customer row FOR UPDATE immediately after voucher lock
  // and before any balance/ledger reads or writes to serialize concurrent customer ledger mutations.
  if (voucher.customer_id) {
    await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [voucher.customer_id]);
  }

  // CL-2 (CL2-01 / CL2-AUD-03): Compute authoritative remaining paid-refundable & unpaid-receivable caps
  // inside the transaction under the voucher advisory + FOR UPDATE lock.
  // Explicitly filter CUSTOMER_CREDIT so EXCHANGE_OFFSET is never misclassified as CUSTOMER_CREDIT.
  const PAID_REFUND_METHODS = new Set(['CASH', 'BANK', 'EASYPAISA', 'JAZZCASH']);
  const priorRefundsRes = await client.query<{
    prior_cash_digital_refunded: string;
    prior_credit_returned: string;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN refund_method IN ('CASH', 'BANK', 'EASYPAISA', 'JAZZCASH') THEN return_amount ELSE 0 END), 0)::BIGINT AS prior_cash_digital_refunded,
       COALESCE(SUM(CASE WHEN refund_method = 'CUSTOMER_CREDIT' THEN return_amount ELSE 0 END), 0)::BIGINT AS prior_credit_returned
     FROM pos_voucher_returns
     WHERE voucher_id = $1`,
    [voucher.id]
  );
  const priorCashDigitalRefunded = Number(priorRefundsRes.rows[0]?.prior_cash_digital_refunded ?? 0);
  const priorCreditReturns = Number(priorRefundsRes.rows[0]?.prior_credit_returned ?? 0);
  // CL2-FIX-04: Walk-in vouchers (customer_id IS NULL) have no customer-ledger unpaid receivable layer,
  // so every prior CASH/digital return consumes paid-refund capacity from the first rupee.
  const voucherOriginalUnpaid = voucher.customer_id
    ? Math.max(0, voucher.total_sale_amount - voucher.paid_amount)
    : 0;
  // CL2-AUD-07: Unified cumulative unpaid-first allocation across CASH/digital and CUSTOMER_CREDIT
  // (excluding EXCHANGE_OFFSET). First voucherOriginalUnpaid of cumulative eligible returns reverses
  // unpaid receivable; only cumulative returns exceeding voucherOriginalUnpaid consume paid capacity.
  const eligiblePriorReturns = priorCashDigitalRefunded + priorCreditReturns;
  const remainingVoucherUnpaid = Math.max(0, voucherOriginalUnpaid - eligiblePriorReturns);
  const previouslyConsumedFundedCapacity = Math.max(0, eligiblePriorReturns - voucherOriginalUnpaid);
  const remainingPaidRefundable = Math.max(0, voucher.paid_amount - previouslyConsumedFundedCapacity);

  if (PAID_REFUND_METHODS.has(params.refund_method) && returnAmount > 0) {
    // CL2-AUD-02: Unpaid-first allocation for CASH and digital refunds.
    // Reverse unpaid customer receivable first; only the remaining funded portion may be refunded in cash/digital.
    const unpaidReversal = voucher.customer_id ? Math.min(returnAmount, remainingVoucherUnpaid) : 0;
    const fundedRefund = returnAmount - unpaidReversal;

    if (fundedRefund > remainingPaidRefundable) {
      throw new VoucherRepoError(
        `Cannot refund Rs ${fundedRefund} via ${params.refund_method}: only Rs ${remainingPaidRefundable} of paid amount remains refundable on voucher ${voucher.voucher_number}. Use CUSTOMER_CREDIT for unpaid receivable reversal.`,
        422
      );
    }

    if (params.refund_method === 'CASH' && fundedRefund > 0) {
      const sessRes = await client.query<{ id: string }>(
        `SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`,
        [params.branch_id]
      );
      if (sessRes.rows.length === 0) {
        throw new VoucherRepoError('Cannot process CASH voucher refund: no open cash session for this branch.', 400);
      }
      cashMovementId = uuidv4();
      const moveType = params.return_type === 'REPLACEMENT' ? 'EXCHANGE_REFUND' : 'RETURN_REFUND';
      await client.query(
        `INSERT INTO cash_movements
           (id, session_id, branch_id, movement_type, direction, amount,
            reference_id, reference_number, payment_method, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'OUT', $5, $6, $7, 'CASH', $8, $9, $10)`,
        [
          cashMovementId,
          sessRes.rows[0]!.id,
          params.branch_id,
          moveType,
          fundedRefund,
          returnId,
          returnNumber,
          `Voucher ${params.return_type.toLowerCase()} refund for ${voucher.voucher_number}`,
          params.performed_by,
          now,
        ]
      );
    }

    // CL-2 (CL2-02 / CL2-AUD-02): Transparent ledger entries for registered-customer cash/digital refunds:
    // - RETURN credit = full returnAmount (reverses unpaid receivable + original charge)
    // - ADJUSTMENT debit = fundedRefund ONLY (when fundedRefund > 0), so net customer debt drops by unpaidReversal.
    if (voucher.customer_id) {
      const balRes = await client.query<{ balance: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::TEXT AS balance
         FROM customer_ledger_entries WHERE customer_id = $1`,
        [voucher.customer_id]
      );
      const currentBal = Number(balRes.rows[0]?.balance ?? 0);
      const balAfterReturn = currentBal - returnAmount;
      customerLedgerId = uuidv4();
      await client.query(
        `INSERT INTO customer_ledger_entries
           (id, customer_id, reference_id, reference_number, entry_type,
            debit, credit, balance_after, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'RETURN', 0, $5, $6, $7, $8, $9)`,
        [
          customerLedgerId,
          voucher.customer_id,
          returnId,
          returnNumber,
          returnAmount,
          balAfterReturn,
          `Voucher return for ${voucher.voucher_number} (${voucher.product_name} x${params.returned_qty})`,
          params.performed_by,
          now,
        ]
      );
      if (fundedRefund > 0) {
        const balAfterRefund = balAfterReturn + fundedRefund;
        await client.query(
          `INSERT INTO customer_ledger_entries
             (id, customer_id, reference_id, reference_number, entry_type,
              debit, credit, balance_after, description, performed_by, created_at)
           VALUES ($1, $2, $3, $4, 'ADJUSTMENT', $5, 0, $6, $7, $8, $9)`,
          [
            uuidv4(),
            voucher.customer_id,
            returnId,
            returnNumber,
            fundedRefund,
            balAfterRefund,
            `${params.refund_method} refund paid for voucher return ${returnNumber} (${voucher.voucher_number})`,
            params.performed_by,
            now,
          ]
        );
      }
    }
  } else if (params.refund_method === 'CUSTOMER_CREDIT' && returnAmount > 0) {
    if (!voucher.customer_id) {
      throw new VoucherRepoError('CUSTOMER_CREDIT refund requires a customer-linked voucher', 400);
    }
    // CL-2 policy (FIX-05A): reverse unpaid receivable first, then issue funded credit only up to remainingPaidRefundable.
    // Reject with HTTP 422 if the full requested returnAmount cannot be allocated (never silently accept partial credit).
    const unpaidReversal = Math.min(returnAmount, remainingVoucherUnpaid);
    const fundedCredit = Math.min(returnAmount - unpaidReversal, remainingPaidRefundable);
    const effectiveCredit = unpaidReversal + fundedCredit;
    if (effectiveCredit !== returnAmount) {
      throw new VoucherRepoError(
        `Cannot issue CUSTOMER_CREDIT of Rs ${returnAmount} for voucher ${voucher.voucher_number}: only Rs ${effectiveCredit} of unpaid receivable + paid amount remains available.`,
        422
      );
    }
    const balRes = await client.query<{ balance: string }>(
      `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::TEXT AS balance
       FROM customer_ledger_entries WHERE customer_id = $1`,
      [voucher.customer_id]
    );
    const currentBal = Number(balRes.rows[0]?.balance ?? 0);
    const nextBal = currentBal - effectiveCredit;
    customerLedgerId = uuidv4();
    const creditDesc =
      unpaidReversal > 0 && fundedCredit > 0
        ? `Voucher return for ${voucher.voucher_number} (receivable reversal Rs ${unpaidReversal} + funded credit Rs ${fundedCredit})`
        : unpaidReversal > 0
          ? `Voucher return receivable reversal for ${voucher.voucher_number} (${voucher.product_name} x${params.returned_qty})`
          : `Voucher return credit for ${voucher.voucher_number} (${voucher.product_name} x${params.returned_qty})`;
    await client.query(
      `INSERT INTO customer_ledger_entries
         (id, customer_id, reference_id, reference_number, entry_type,
          debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, $4, 'RETURN', 0, $5, $6, $7, $8, $9)`,
      [
        customerLedgerId,
        voucher.customer_id,
        returnId,
        returnNumber,
        effectiveCredit,
        nextBal,
        creditDesc,
        params.performed_by,
        now,
      ]
    );
  }

  // 4. Insert quarantined return record (stock.quantity is NOT touched until ADMIN approves)
  const insRes = await client.query<Record<string, unknown>>(
    `INSERT INTO pos_voucher_returns (
       id, return_number, organization_id, branch_id, voucher_id,
       return_type, replacement_sale_id, replacement_voucher_id,
       product_id, product_name_snapshot,
       spec_category, spec_brand, spec_company, spec_quality, spec_color,
       returned_qty, unit_sale_price, unit_cost_snapshot, return_amount,
       refund_method, refund_account_id, cash_movement_id, customer_ledger_id,
       inventory_review_status, reason, notes, idempotency_key, performed_by,
       created_at, updated_at
     ) VALUES (
       $1,$2,$3,$4,$5,
       $6,$7,$8,
       $9,$10,
       $11,$12,$13,$14,$15,
       $16,$17,$18,$19,
       $20,$21,$22,$23,
       'PENDING_ADMIN_REVIEW',$24,$25,$26,$27,
       $28,$28
     ) RETURNING *`,
    [
      returnId,
      returnNumber,
      params.organization_id,
      params.branch_id,
      voucher.id,
      params.return_type,
      params.replacement_sale_id ?? null,
      params.replacement_voucher_id ?? null,
      voucher.product_id,
      voucher.product_name,
      voucher.spec_category,
      voucher.spec_brand,
      voucher.spec_company,
      voucher.spec_quality,
      voucher.spec_color,
      params.returned_qty,
      voucher.voucher_sale_price,
      voucher.locked_purchase_price,
      returnAmount,
      params.refund_method,
      params.refund_account_id ?? null,
      cashMovementId,
      customerLedgerId,
      params.reason?.trim() || null,
      params.notes?.trim() || null,
      params.idempotency_key,
      params.performed_by,
      now,
    ]
  );

  // 5. Increment returned_qty on original voucher (preserving original voucher history intact)
  const updV = await client.query<Record<string, unknown>>(
    `UPDATE pos_direct_vouchers
     SET returned_qty = returned_qty + $1,
         updated_at = $2
     WHERE id = $3
     RETURNING *`,
    [params.returned_qty, now, voucher.id]
  );

  return {
    returnRecord: mapVoucherReturnRow(insRes.rows[0]!),
    voucher: mapVoucherRow(updV.rows[0]!),
    idempotentReplay: false,
  };
}

/**
 * List quarantined / reviewed voucher return items for ADMIN inventory review.
 */
export async function listVoucherReturns(
  pool: Pool,
  filter: { organization_id: string; branch_id?: string | null; status?: InventoryReviewStatus | null }
): Promise<VoucherReturnRecord[]> {
  const params: unknown[] = [filter.organization_id];
  let idx = 2;
  let where = 'WHERE vr.organization_id = $1';
  if (filter.branch_id) {
    where += ` AND vr.branch_id = $${idx++}`;
    params.push(filter.branch_id);
  }
  if (filter.status) {
    where += ` AND vr.inventory_review_status = $${idx++}`;
    params.push(filter.status);
  }
  const res = await pool.query<Record<string, unknown>>(
    `SELECT vr.*,
            v.voucher_number,
            COALESCE(pt.name, vr.spec_category) AS spec_category,
            COALESCE(br.name, vr.spec_brand)    AS spec_brand,
            COALESCE(co.name, vr.spec_company)  AS spec_company,
            COALESCE(qu.name, vr.spec_quality)  AS spec_quality,
            COALESCE(cl.name, vr.spec_color)    AS spec_color
     FROM pos_voucher_returns vr
     LEFT JOIN pos_direct_vouchers v ON v.id = vr.voucher_id
     LEFT JOIN product_types pt ON pt.id = vr.spec_category
     LEFT JOIN brands br        ON br.id = vr.spec_brand
     LEFT JOIN companies co     ON co.id = vr.spec_company
     LEFT JOIN qualities qu     ON qu.id = vr.spec_quality
     LEFT JOIN colors cl        ON cl.id = vr.spec_color
     ${where}
     ORDER BY vr.created_at DESC
     LIMIT 200`,
    params
  );
  return res.rows.map(mapVoucherReturnRow);
}

/**
 * ADMIN approval or rejection of a quarantined voucher return item.
 * - Prevents duplicate approval / duplicate stock restoration via FOR UPDATE + status guard.
 * - On APPROVE: atomically restores returned_qty to sellable stock.quantity and logs stock_movements ('IN').
 * - On REJECT: marks REJECTED with zero stock restoration.
 */
export async function reviewVoucherReturnTx(
  client: PoolClient,
  params: {
    organization_id: string;
    return_id: string;
    action: 'APPROVE' | 'REJECT';
    reviewed_by: string;
    notes?: string | null;
  }
): Promise<VoucherReturnRecord> {
  const now = new Date().toISOString();

  const res = await client.query<Record<string, unknown>>(
    `SELECT * FROM pos_voucher_returns WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
    [params.return_id, params.organization_id]
  );
  if (res.rows.length === 0) {
    throw new VoucherRepoError(`Voucher return '${params.return_id}' not found`, 404);
  }
  const rec = mapVoucherReturnRow(res.rows[0]!);
  if (rec.inventory_review_status !== 'PENDING_ADMIN_REVIEW') {
    throw new VoucherRepoError(
      `Voucher return '${rec.return_number}' has already been ${rec.inventory_review_status} and cannot be reviewed again.`,
      409
    );
  }

  let stockMovementId: string | null = null;
  if (params.action === 'APPROVE' && rec.product_id) {
    const stockRes = await client.query<{ quantity: string }>(
      `SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2 FOR UPDATE`,
      [rec.product_id, rec.branch_id]
    );
    const prevQty = stockRes.rows.length > 0 ? Number(stockRes.rows[0]!.quantity) : 0;
    const nextQty = prevQty + rec.returned_qty;

    if (stockRes.rows.length > 0) {
      await client.query(
        `UPDATE stock SET quantity = $1, updated_at = $2 WHERE product_id = $3 AND branch_id = $4`,
        [nextQty, now, rec.product_id, rec.branch_id]
      );
    } else {
      await client.query(
        `INSERT INTO stock (product_id, branch_id, quantity, updated_at) VALUES ($1, $2, $3, $4)`,
        [rec.product_id, rec.branch_id, nextQty, now]
      );
    }

    stockMovementId = uuidv4();
    await client.query(
      `INSERT INTO stock_movements
         (id, product_id, branch_id, movement_type, quantity, previous_stock, resulting_stock,
          reference_id, reason, performed_by, created_at)
       VALUES ($1, $2, $3, 'IN', $4, $5, $6, $7, $8, $9, $10)`,
      [
        stockMovementId,
        rec.product_id,
        rec.branch_id,
        rec.returned_qty,
        prevQty,
        nextQty,
        rec.id,
        `ADMIN approved voucher return ${rec.return_number}`,
        params.reviewed_by,
        now,
      ]
    );
  }

  const nextStatus: InventoryReviewStatus = params.action === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  const mergedNotes = params.notes?.trim()
    ? `${rec.notes ? rec.notes + ' | ' : ''}${params.action}: ${params.notes.trim()}`
    : rec.notes;

  const updRes = await client.query<Record<string, unknown>>(
    `UPDATE pos_voucher_returns
     SET inventory_review_status = $1,
         stock_movement_id = $2,
         reviewed_by = $3,
         reviewed_at = $4,
         notes = $5,
         updated_at = $4
     WHERE id = $6
     RETURNING *`,
    [nextStatus, stockMovementId, params.reviewed_by, now, mergedNotes, rec.id]
  );

  return mapVoucherReturnRow(updRes.rows[0]!);
}

/**
 * Locks a voucher row inside an active transaction using the same advisory lock
 * and FOR UPDATE lock as returnVoucherTx, and checks for an existing idempotent
 * return/replacement record. Used by replaceVoucher() so replacement sale creation
 * and voucher return execute atomically on one PoolClient.
 */
export async function lockVoucherForReplaceTx(
  client: PoolClient,
  params: {
    organization_id: string;
    branch_id: string;
    voucher_id: string;
    idempotency_key: string;
  }
): Promise<{
  voucher: VoucherRecord & { returned_qty: number };
  existingReturn: VoucherReturnRecord | null;
}> {
  // Re-entrant transaction-level advisory lock shared with returnVoucherTx
  const [k1, k2] = advisoryLockKey(params.branch_id, `vret:${params.voucher_id}`);
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

  // Lock original voucher row first to serialize all concurrent replacements/returns
  const vRes = await client.query<Record<string, unknown>>(
    'SELECT * FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [params.voucher_id, params.organization_id]
  );
  if (vRes.rows.length === 0) {
    throw new VoucherRepoError(`Voucher '${params.voucher_id}' not found`, 404);
  }
  const vRaw = vRes.rows[0]!;
  const voucher = {
    ...mapVoucherRow(vRaw),
    returned_qty: Number(vRaw['returned_qty'] ?? 0),
  };

  if (voucher.branch_id !== params.branch_id) {
    throw new VoucherRepoError('Branch mismatch: cannot replace voucher from another branch', 403);
  }
  if (voucher.status === 'CANCELLED') {
    throw new VoucherRepoError('Cannot replace a cancelled voucher', 409);
  }
  if (voucher.voucher_type === 'INSTANT_INVENTORY') {
    throw new VoucherRepoError('INSTANT_INVENTORY vouchers must be exchanged via ordinary POS sales exchange', 400);
  }

  const existingRes = await client.query<Record<string, unknown>>(
    `SELECT * FROM pos_voucher_returns WHERE branch_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [params.branch_id, params.idempotency_key]
  );

  return {
    voucher,
    existingReturn: existingRes.rows.length > 0 ? mapVoucherReturnRow(existingRes.rows[0]!) : null,
  };
}
