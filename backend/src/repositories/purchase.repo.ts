/**
 * Purchase Repository — TypeScript/PostgreSQL
 *
 * Implements the full atomic purchase invoice engine for Niazi Mobile Mart.
 * Covers Phases 4, 5, and 6 of the Supplier & Procurement implementation:
 *
 *   Phase 4 — Purchase Invoice Engine
 *     POST /api/purchases  → completePurchase()
 *     GET  /api/purchases  → listPurchases()
 *     GET  /api/purchases/:id → getPurchase()
 *     GET  /api/purchases/:id/lines → getPurchaseLines()
 *
 *   Phase 5 — WAC Integration
 *     All WAC calculations are performed in this transaction (not delegated
 *     back to receiveStock) to ensure atomicity across multiple purchase lines.
 *
 *   Phase 6 — Demand Fulfillment
 *     saveDemand() / listDemands() / getDemand() / updateDemandStatus()
 *     fulfillDemand() calls completePurchase() and links demand items.
 *
 * ARCHITECTURAL RULES:
 *   - Single authoritative purchase path: completePurchase() is the only
 *     function that creates purchases, purchase_lines, WAC updates,
 *     supplier_ledger_entries DEBIT, and optional cash_movements CREDIT.
 *   - receiveStock() in product.repo.ts now delegates to completePurchase()
 *     when supplier_id is present. Direct call remains for non-supplier
 *     stock adjustments and opening inventory.
 *   - All PKR monetary values are BIGINT (whole rupees); Math.round() is used
 *     at every floating-point boundary.
 *   - No global pg type parsers are modified. BigInt fields are coerced via
 *     Math.round(Number(...)) at the read boundary.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import { normalizeProductName } from './product.repo';

// ─── Error ────────────────────────────────────────────────────────────────────

export class PurchaseRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'PurchaseRepoError';
  }
}

// ─── Idempotency fingerprint ────────────────────────────────────────────────

/**
 * Compute a canonical SHA-256 fingerprint for a purchase request.
 *
 * Fields included: supplier_id, branch_id, sorted product lines
 * (product_id, quantity, unit_cost, discount), total paid_amount,
 * payment_method, demand_id.  Transient UI fields (notes, references)
 * are intentionally excluded so minor annotation differences do not
 * cause a spurious 409.
 *
 * Returns the first 64 hex characters of the SHA-256 digest.
 */
function computeRequestFingerprint(dto: {
  supplier_id: string;
  branch_id: string;
  lines: Array<{ product_id?: string; product_name?: string; quantity: number; unit_cost?: number; purchase_price?: number; discount?: number | null }>;
  paid_amount?: number | null;
  payment_method?: string | null;
  demand_id?: string | null;
}): string {
  const sortedLines = [...dto.lines]
    .map(l => ({
      p: (l.product_id || l.product_name || '').trim(),
      q: Math.round(Number(l.quantity)),
      c: Math.round(Number(l.unit_cost ?? l.purchase_price ?? 0)),
      d: Math.round(Number(l.discount ?? 0)),
    }))
    .sort((a, b) => a.p < b.p ? -1 : a.p > b.p ? 1 : 0);
  const canonical = JSON.stringify({
    s: dto.supplier_id.trim(),
    b: dto.branch_id.trim(),
    l: sortedLines,
    p: Math.round(Number(dto.paid_amount ?? 0)),
    m: (dto.payment_method ?? '').trim().toUpperCase(),
    d: (dto.demand_id ?? '').trim(),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 64);
}

// ─── DTOs — Purchase Invoice ──────────────────────────────────────────────────

export interface PurchaseLineInputDto {
  product_id?: string;          // existing product UUID (optional if product_name provided)
  product_name?: string;        // for atomic new-product creation with 5 specs
  quantity: number;             // must be > 0
  unit_cost?: number;           // whole PKR rupees, >= 0 (alias: purchase_price)
  purchase_price?: number;      // frontend alias for unit_cost
  discount?: number | null;     // whole PKR rupees discount off this line
  new_sale_price?: number | null; // optional: update product sale_price (alias: sale_price)
  sale_price?: number | null;   // frontend alias for new_sale_price
  category_id?: string | null;
  brand_id?: string | null;
  company_id?: string | null;
  color_id?: string | null;
  quality_id?: string | null;
  demand_item_id?: string | null; // optional: link to supplier_demand_items.id
}

export interface CompletePurchaseDto {
  supplier_id: string;
  branch_id: string;
  lines: PurchaseLineInputDto[];        // at least 1 line
  discount?: number | null;             // optional: top-level invoice discount in whole PKR
  paid_amount?: number | null;          // immediate payment (0 = on credit)
  payment_method?: string | null;       // CASH | BANK | EASYPAISA | JAZZCASH | OTHER
  payment_reference?: string | null;
  notes?: string | null;
  demand_id?: string | null;            // optional: fulfill a saved demand order
  supplier_invoice_ref?: string | null; // supplier's own invoice number
  invoice_stage?: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY' | null;
  idempotency_key?: string | null;      // optional: client UUID to prevent duplicate-submit on retry
  account_id?: string | null;           // Phase 1: FK to business_accounts for BANK/EASYPAISA/JAZZCASH payments
  payments?: Array<{
    method?: string | null;
    payment_method?: string | null;
    amount: number;
    account_id?: string | null;
    reference_number?: string | null;
  }> | null;
}

export interface PurchaseLine {
  id: string;
  purchase_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string | null;
  quantity: number;
  unit_cost: number;
  discount: number;
  line_total: number;
  created_at: string;
}

export interface Purchase {
  id: string;
  purchase_number: string;
  supplier_id: string;
  supplier_name?: string;
  branch_id: string;
  subtotal: number;
  discount: number;
  total_amount: number;
  paid_amount: number;
  credit_amount: number;
  payment_status: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
  status: 'COMPLETED' | 'CANCELLED' | 'DRAFT';
  invoice_stage?: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY';
  notes: string | null;
  performed_by: string | null;
  created_at: string;
  updated_at: string;
  payment_method: string | null; // Phase 1: persisted from migration 057
  account_id: string | null;    // Phase 1: FK to business_accounts for digital payments
  supplier_invoice_number?: string | null;
  lines?: PurchaseLine[];
  items?: PurchaseLine[];
}

export interface PurchaseResult {
  purchase_id: string;
  purchase_number: string;
  total_amount: number;
  paid_amount: number;
  credit_amount: number;
  payment_status: string;
  supplier_new_balance: number;
  lines_processed: number;
}

// ─── DTOs — Demand Orders ─────────────────────────────────────────────────────

export interface SaveDemandDto {
  supplier_id?: string | null;
  customer_id?: string | null;
  branch_id: string;
  items: DemandItemInputDto[];
  notes?: string | null;
  status?: 'DRAFT' | 'ORDERED';
}

export interface DemandItemInputDto {
  product_id: string;
  requested_quantity: number;
  estimated_unit_cost: number;
}

export interface DemandItem {
  id: string;
  demand_id: string;
  product_id: string;
  product_name?: string;
  product_sku?: string;
  requested_quantity: number;
  received_quantity: number;
  estimated_unit_cost: number;
  actual_unit_cost: number | null;
  estimated_line_total: number;
  actual_line_total: number | null;
  fulfilled_purchase_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface Demand {
  id: string;
  demand_number: string;
  supplier_id: string | null;
  supplier_name?: string | null;
  customer_id: string | null;
  customer_name?: string | null;
  branch_id: string;
  status: 'DRAFT' | 'ORDERED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CANCELLED';
  total_estimated_amount: number;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  items?: DemandItem[];
}

export interface DemandListFilters {
  supplier_id?: string | null;
  branch_id?: string | null;
  status?: string | null;
  limit?: number;
  offset?: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function bigint(val: unknown): number {
  return Math.round(Number(val ?? 0));
}

function safeStr(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return String(val);
}

// ─── completePurchase ─────────────────────────────────────────────────────────
//
// 17-step atomic transaction:
//  1.  Validate supplier (exists + locked FOR UPDATE)
//  2.  Validate branch (exists, optionally check authorization upstream)
//  3.  Validate products (each line's product_id must exist)
//  4.  Validate quantities and unit costs (> 0 / >= 0)
//  5.  Validate demand fulfillment quantities (if demand_id provided)
//  6.  Generate sequential purchase number (PUR-000001) from counters table
//  7.  Create purchases header row
//  8.  Create purchase_lines rows (product_name_snapshot, sku_snapshot stored)
//  9.  Update products.average_cost (WAC) per line, plus purchase_price / sale_price
// 10.  Increase stock.quantity at branch (upsert)
// 11.  Insert stock_movements rows (movement_type = 'IN')
// 12.  Compute new supplier running balance
// 13.  Insert supplier_ledger_entries DEBIT (entry_type = 'PURCHASE')
// 14.  If paid_amount > 0: insert supplier_ledger_entries CREDIT (entry_type = 'PAYMENT')
// 15.  If paid_amount > 0 and payment_method == 'CASH': insert cash_movements OUT row
// 16.  If demand_id provided: update demand_items received_quantity + demand status
// 17.  COMMIT

export async function completePurchase(
  pool: Pool,
  dto: CompletePurchaseDto,
  performedBy?: string | null
): Promise<PurchaseResult> {
  // ── Input validation ────────────────────────────────────────────────────────
  if (!dto.supplier_id?.trim()) {
    throw new PurchaseRepoError('supplier_id is required', 400);
  }
  if (!dto.branch_id?.trim()) {
    throw new PurchaseRepoError('branch_id is required', 400);
  }
  if (!dto.lines || dto.lines.length === 0) {
    throw new PurchaseRepoError('At least one purchase line is required', 400);
  }
  for (const line of dto.lines) {
    if (!line.product_id?.trim() && !line.product_name?.trim()) {
      throw new PurchaseRepoError('Each line must have a product_id or product_name', 400);
    }
    const qty = Math.round(Number(line.quantity ?? 0));
    if (qty <= 0) {
      throw new PurchaseRepoError(`quantity must be > 0 for product ${line.product_id || line.product_name}`, 400);
    }
    const cost = Math.round(Number(line.unit_cost ?? line.purchase_price ?? 0));
    if (cost < 0) {
      throw new PurchaseRepoError(`unit_cost cannot be negative for product ${line.product_id || line.product_name}`, 400);
    }
  }

  const paidAmount = Math.round(Number(dto.paid_amount ?? 0));
  if (paidAmount < 0) {
    throw new PurchaseRepoError('paid_amount cannot be negative', 400);
  }

  const supplierId = dto.supplier_id.trim();
  const branchId = dto.branch_id.trim();
  const now = new Date().toISOString();

  // ── Global idempotency pre-flight (before any row lock) ───────────────────
  // Check outside any transaction to avoid holding supplier row locks while
  // scanning the idempotency index.  Concurrent requests with the same key
  // race only on the unique-index INSERT; the loser catches error code 23505
  // and re-fetches the winning row.
  const requestFingerprint = dto.idempotency_key?.trim()
    ? computeRequestFingerprint(dto)
    : null;

  if (dto.idempotency_key?.trim()) {
    const idemKey = dto.idempotency_key.trim();
    const preCheck = await pool.query<{
      id: string; purchase_number: string;
      total_amount: number; paid_amount: number; credit_amount: number;
      payment_status: string; supplier_id: string; lines_count: number;
      request_fingerprint: string | null;
    }>(
      `SELECT p.id, p.purchase_number, p.total_amount, p.paid_amount,
              p.credit_amount, p.payment_status, p.supplier_id,
              COUNT(pl.id)::int AS lines_count,
              p.request_fingerprint
         FROM purchases p
         LEFT JOIN purchase_lines pl ON pl.purchase_id = p.id
        WHERE p.idempotency_key = $1
        GROUP BY p.id
        LIMIT 1`,
      [idemKey]
    );
    if (preCheck.rowCount && preCheck.rowCount > 0) {
      const ex = preCheck.rows[0];
      // If stored fingerprint exists and differs → payload conflict (409)
      if (
        ex.request_fingerprint !== null &&
        requestFingerprint !== null &&
        ex.request_fingerprint !== requestFingerprint
      ) {
        throw new PurchaseRepoError(
          `Idempotency key conflict: same key was used with a different purchase payload (supplier, products, quantities or payment differ). Use a new idempotency_key for a genuinely new purchase.`,
          409
        );
      }
      // Same key + same (or unknown) payload → return original result
      const balRes = await pool.query<{ balance_after: number }>(
        `SELECT balance_after FROM supplier_ledger_entries
          WHERE supplier_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [ex.supplier_id]
      );
      const supplierBalance = Math.round(Number(balRes.rows[0]?.balance_after ?? 0));
      return {
        purchase_id: ex.id,
        purchase_number: ex.purchase_number,
        total_amount: Math.round(Number(ex.total_amount)),
        paid_amount: Math.round(Number(ex.paid_amount)),
        credit_amount: Math.round(Number(ex.credit_amount)),
        payment_status: ex.payment_status as 'PAID' | 'PARTIALLY_PAID' | 'UNPAID',
        supplier_new_balance: supplierBalance,
        lines_processed: Number(ex.lines_count),
      };
    }
  }

  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── Step 1: Validate & lock supplier ────────────────────────────────────
    const supplierRes = await client.query(
      `SELECT id, name FROM suppliers WHERE id = $1 FOR UPDATE`,
      [supplierId]
    );
    if (supplierRes.rowCount === 0) {
      throw new PurchaseRepoError(`Supplier '${supplierId}' not found`, 404);
    }
    const supplierName = supplierRes.rows[0].name as string;

    // ── Step 2: Validate branch ──────────────────────────────────────────────
    const branchRes = await client.query(
      `SELECT id FROM branches WHERE id = $1`,
      [branchId]
    );
    if (branchRes.rowCount === 0) {
      throw new PurchaseRepoError(`Branch '${branchId}' not found`, 404);
    }

    // ── Step 3 & 4: Validate or atomically create products and collect snapshots ──
    const existingProductIds = dto.lines
      .map(l => l.product_id?.trim())
      .filter((id): id is string => Boolean(id));

    const productMap = new Map<string, {
      id: string; name: string; sku: string | null;
      average_cost: number; sale_price: number;
    }>();

    if (existingProductIds.length > 0) {
      const productRes = await client.query(
        `SELECT id, name, sku, average_cost, sale_price
         FROM products WHERE id = ANY($1::text[])`,
        [existingProductIds]
      );
      for (const row of productRes.rows) {
        productMap.set(String(row.id), {
          id: String(row.id),
          name: String(row.name),
          sku: safeStr(row.sku),
          average_cost: bigint(row.average_cost),
          sale_price: bigint(row.sale_price),
        });
      }
    }

    const invoiceStage: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY' =
      dto.invoice_stage === 'DEMAND_DRAFT' ? 'DEMAND_DRAFT' : 'RECEIVED_INVENTORY';

    // Normalize line costs and validate/resolve products.
    // Finding 3A: DEMAND_DRAFT MUST NEVER insert new products into catalog.
    // Finding 3D: RECEIVED_INVENTORY matches existing active product by 5 specs before inserting.
    for (const line of dto.lines) {
      const unitCost = Math.round(Number(line.unit_cost ?? line.purchase_price ?? 0));
      line.unit_cost = unitCost;
      const validatedSalePrice = resolveValidatedLineSalePrice(line, unitCost);
      if (validatedSalePrice !== undefined) {
        line.new_sale_price = validatedSalePrice;
      }

      if (line.product_id?.trim()) {
        if (!productMap.has(line.product_id.trim())) {
          throw new PurchaseRepoError(`Product '${line.product_id}' not found`, 404);
        }
      } else if (line.product_name?.trim() && invoiceStage === 'RECEIVED_INVENTORY') {
        const matchedRes = await client.query(
          `SELECT id, name, sku, average_cost, sale_price
           FROM products
           WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
             AND COALESCE(type_id::text, '') = COALESCE($2, '')
             AND COALESCE(brand_id::text, '') = COALESCE($3, '')
             AND COALESCE(company_id::text, '') = COALESCE($4, '')
             AND COALESCE(color_id::text, '') = COALESCE($5, '')
             AND COALESCE(quality_id::text, '') = COALESCE($6, '')
             AND is_active = 1
           LIMIT 1
           FOR UPDATE`,
          [
            line.product_name.trim(),
            line.category_id || null,
            line.brand_id || null,
            line.company_id || null,
            line.color_id || null,
            line.quality_id || null,
          ]
        );
        if (matchedRes.rows.length > 0) {
          const existing = matchedRes.rows[0]!;
          const existingId = String(existing.id);
          line.product_id = existingId;
          productMap.set(existingId, {
            id: existingId,
            name: String(existing.name),
            sku: safeStr(existing.sku),
            average_cost: bigint(existing.average_cost),
            sale_price: bigint(existing.sale_price),
          });
        } else {
          const resolvedTypeId = line.category_id?.trim() || '';
          if (!resolvedTypeId) {
            throw new PurchaseRepoError('Product category (type_id) is required when creating a new product', 400);
          }
          const newProdId = uuidv4();
          const autoSku = `SUP-${Date.now().toString().slice(-6)}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
          const salePriceVal = Math.max(unitCost, Math.round(Number(line.new_sale_price ?? line.sale_price ?? unitCost)));
          const normName = normalizeProductName(line.product_name);
          await client.query(
            `INSERT INTO products (
               id, name, normalized_name, sku, type_id, brand_id, company_id, color_id, quality_id,
               purchase_price, average_cost, sale_price, is_active, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13,$13)`,
            [
              newProdId,
              line.product_name.trim(),
              normName,
              autoSku,
              resolvedTypeId,
              line.brand_id || null,
              line.company_id || null,
              line.color_id || null,
              line.quality_id || null,
              unitCost,
              unitCost,
              salePriceVal,
              now,
            ]
          );
          line.product_id = newProdId;
          productMap.set(newProdId, {
            id: newProdId,
            name: line.product_name.trim(),
            sku: autoSku,
            average_cost: unitCost,
            sale_price: salePriceVal,
          });
        }
      }
    }

    // ── Step 5: Validate demand if provided ──────────────────────────────────
    if (dto.demand_id) {
      const demandRes = await client.query(
        `SELECT id, status FROM supplier_demands WHERE id = $1 FOR UPDATE`,
        [dto.demand_id]
      );
      if (demandRes.rowCount === 0) {
        throw new PurchaseRepoError(`Demand order '${dto.demand_id}' not found`, 404);
      }
      const demStatus = String(demandRes.rows[0].status);
      if (demStatus === 'CANCELLED' || demStatus === 'RECEIVED') {
        throw new PurchaseRepoError(
          `Demand order '${dto.demand_id}' is already ${demStatus} and cannot be fulfilled again`, 400
        );
      }
    }

    // ── Step 6: Generate sequential purchase number ──────────────────────────
    // Pattern: PUR-000001, PUR-000002, ...
    // Uses counters table with SELECT FOR UPDATE to prevent races.
    const ctrRes = await client.query(
      `UPDATE counters SET value = value + 1 WHERE name = 'purchase_number' RETURNING value`
    );
    if (!ctrRes.rowCount || ctrRes.rowCount === 0) {
      // Counter row missing — insert it and use 1
      await client.query(
        `INSERT INTO counters (name, value) VALUES ('purchase_number', 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1`
      );
      const ctrRes2 = await client.query(
        `SELECT value FROM counters WHERE name = 'purchase_number'`
      );
      const num2 = Number(ctrRes2.rows[0].value);
      var purchaseNumber = 'PUR-' + String(num2).padStart(6, '0');
    } else {
      const num = Number(ctrRes.rows[0].value);
      var purchaseNumber = 'PUR-' + String(num).padStart(6, '0');
    }

    // ── Compute totals ───────────────────────────────────────────────────────
    let subtotal = 0;
    let totalDiscount = 0;
    for (const line of dto.lines) {
      const qty = Math.round(Number(line.quantity));
      const cost = Math.round(Number(line.unit_cost));
      const disc = Math.round(Number(line.discount ?? 0));
      subtotal += qty * cost;
      totalDiscount += disc;
    }
    let headerDiscount = 0;
    if (dto.discount !== undefined && dto.discount !== null) {
      const parsedDiscount = Number(dto.discount);
      if (!Number.isFinite(parsedDiscount) || parsedDiscount < 0) {
        throw new PurchaseRepoError('discount must be a non-negative finite number', 400);
      }
      headerDiscount = Math.round(parsedDiscount);
    }
    totalDiscount += headerDiscount;
    const totalAmount = Math.max(0, subtotal - totalDiscount);
    const cappedPaid = Math.min(paidAmount, totalAmount);
    const creditAmount = totalAmount - cappedPaid;
    const paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' =
      cappedPaid >= totalAmount ? 'PAID'
        : cappedPaid > 0 ? 'PARTIALLY_PAID'
          : 'UNPAID';

    // ── Step 7: Create purchases header ─────────────────────────────────────
    const purchaseId = uuidv4();
    const effectivePaid = invoiceStage === 'DEMAND_DRAFT' ? 0 : cappedPaid;
    const effectiveCredit = invoiceStage === 'DEMAND_DRAFT' ? totalAmount : creditAmount;
    const effectivePayStatus = invoiceStage === 'DEMAND_DRAFT' ? 'UNPAID' : paymentStatus;
    const effectiveStatus = invoiceStage === 'DEMAND_DRAFT' ? 'DRAFT' : 'COMPLETED';

    await client.query(
      `INSERT INTO purchases (
         id, purchase_number, supplier_id, branch_id,
         subtotal, discount, total_amount, paid_amount, credit_amount,
         payment_status, status, invoice_stage, notes, performed_by, created_at, updated_at,
         idempotency_key, request_fingerprint, payment_method, account_id, supplier_invoice_number
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16,$17,$18,$19,$20)`,
      [
        purchaseId, purchaseNumber, supplierId, branchId,
        subtotal, totalDiscount, totalAmount, effectivePaid, effectiveCredit,
        effectivePayStatus,
        effectiveStatus,
        invoiceStage,
        dto.notes ?? null,
        performedBy ?? null,
        now,
        dto.idempotency_key?.trim() || null,  // store key for future duplicate checks
        requestFingerprint,                   // payload hash for conflict detection
        (dto.payment_method ?? 'CASH').toUpperCase(),  // Phase 1: persist payment method
        dto.account_id ?? null,                        // Phase 1: FK to business_accounts
        dto.supplier_invoice_ref?.trim() || null,      // migration 057: supplier invoice reference
      ]
    );

    // ── Steps 8–11: Per-line processing ─────────────────────────────────────
    for (const line of dto.lines) {
      const pid = line.product_id?.trim() || '';
      const qRec = Math.round(Number(line.quantity));
      const cNew = Math.round(Number(line.unit_cost ?? 0));
      const disc = Math.round(Number(line.discount ?? 0));
      const lineTotal = Math.max(0, qRec * cNew - disc);

      const prod = pid ? productMap.get(pid) : undefined;
      const lineNameSnapshot = prod ? prod.name : (line.product_name?.trim() || 'Draft Item');
      const lineSkuSnapshot = prod ? (prod.sku ?? '') : '';

      // Step 8: Create purchase_lines row (historical snapshot; DEMAND_DRAFT without product_id uses SQL NULL)
      await client.query(
        `INSERT INTO purchase_lines (
           id, purchase_id, product_id, product_name_snapshot,
           sku_snapshot, quantity, unit_cost, discount, line_total, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          uuidv4(), purchaseId, pid || null,
          lineNameSnapshot,     // snapshot — immutable for history
          lineSkuSnapshot,
          qRec, cNew, disc, lineTotal, now,
        ]
      );

      // For DEMAND_DRAFT: skip inventory stock, WAC, and stock_movements until parcel is received
      if (invoiceStage === 'DEMAND_DRAFT') {
        continue;
      }

      // Step 9: Compute WAC and update products
      // Lock products row for WAC computation
      const pLockRes = await client.query(
        `SELECT average_cost FROM products WHERE id = $1 FOR UPDATE`,
        [pid]
      );
      const cOld = bigint(pLockRes.rows[0]?.average_cost ?? 0);

      // Global stock quantity across all branches (WAC denominator)
      const gRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM stock WHERE product_id = $1`,
        [pid]
      );
      const qOld = bigint(gRes.rows[0].total_qty);

      const denom = qOld + qRec;
      const cWac = denom > 0
        ? Math.round(((qOld * cOld) + (qRec * cNew)) / denom)
        : cNew;

      // Determine updated sale_price
      let updatedSalePrice: number | null = null;
      if (line.new_sale_price !== undefined && line.new_sale_price !== null) {
        const sp = Math.round(Number(line.new_sale_price));
        if (!Number.isFinite(sp) || sp < 0) throw new PurchaseRepoError('sale_price cannot be negative or invalid', 400);
        if (sp < cNew) {
          throw new PurchaseRepoError(
            `Sale price (Rs. ${sp.toLocaleString()}) cannot be below purchase unit cost (Rs. ${cNew.toLocaleString()}).`,
            400
          );
        }
        updatedSalePrice = sp;
      }

      await client.query(
        `UPDATE products
         SET average_cost   = $1,
             purchase_price = $2,
             sale_price     = COALESCE($3, sale_price),
             updated_at     = $4
         WHERE id = $5`,
        [cWac, cNew, updatedSalePrice, now, pid]
      );

      // Step 10: Upsert branch stock
      await client.query(
        `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, branch_id)
         DO UPDATE SET
           quantity   = stock.quantity + $5::BIGINT,
           updated_at = $4`,
        [pid, branchId, qRec, now, qRec]
      );

      // Step 11: Insert stock_movements row
      const stockLockRes = await client.query(
        `SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2`,
        [pid, branchId]
      );
      const newQty = bigint(stockLockRes.rows[0]?.quantity ?? qRec);
      const prevQty = newQty - qRec;

      await client.query(
        `INSERT INTO stock_movements (
           id, product_id, branch_id, movement_type, quantity,
           previous_stock, resulting_stock, reason, reference_id,
           performed_by, created_at
         ) VALUES ($1,$2,$3,'IN',$4,$5,$6,$7,$8,$9,$10)`,
        [
          uuidv4(), pid, branchId,
          qRec, Math.max(0, prevQty), newQty,
          dto.notes ? `Purchase Invoice — ${dto.notes}` : `Purchase Invoice ${purchaseNumber}`,
          purchaseId,          // reference_id = purchase
          performedBy ?? null,
          now,
        ]
      );

      // Step 16 (demand items): update received_quantity on demand_item if linked
      if (line.demand_item_id) {
        await client.query(
          `UPDATE supplier_demand_items
           SET received_quantity   = received_quantity + $1,
               actual_unit_cost    = $2,
               actual_line_total   = (received_quantity + $1) * $2,
               fulfilled_purchase_id = $3,
               updated_at          = $4
           WHERE id = $5 AND demand_id = $6`,
          [qRec, cNew, purchaseId, now, line.demand_item_id, dto.demand_id ?? null]
        );
      }
    }

    if (invoiceStage === 'DEMAND_DRAFT') {
      await client.query('COMMIT');
      return {
        purchase_id: purchaseId,
        purchase_number: purchaseNumber,
        total_amount: totalAmount,
        paid_amount: 0,
        credit_amount: totalAmount,
        payment_status: 'UNPAID',
        lines_processed: dto.lines.length,
        supplier_new_balance: 0,
      };
    }

    // ── Steps 12–13: Supplier DEBIT ledger entry ─────────────────────────────
    const balResult = await client.query(
      `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
       FROM supplier_ledger_entries WHERE supplier_id = $1`,
      [supplierId]
    );
    const currentBalance = bigint(balResult.rows[0].balance);
    const balanceAfterDebit = currentBalance + totalAmount;

    const debitEntryId = uuidv4();
    await client.query(
      `INSERT INTO supplier_ledger_entries (
         id, supplier_id, reference_id, reference_number, entry_type,
         debit, credit, balance_after, description, performed_by, created_at
       ) VALUES ($1,$2,$3,$4,'PURCHASE',$5,0,$6,$7,$8,$9)`,
      [
        debitEntryId, supplierId,
        purchaseId, purchaseNumber,
        totalAmount,  // debit increases payable
        balanceAfterDebit,
        dto.notes
          ? `Purchase invoice ${purchaseNumber} — ${dto.notes}`
          : `Purchase invoice ${purchaseNumber}`,
        performedBy ?? null,
        now,
      ]
    );

    let finalBalance = balanceAfterDebit;

    // ── Step 14: Supplier CREDIT ledger entry if immediate payment ────────────
    if (cappedPaid > 0) {
      const balanceAfterCredit = balanceAfterDebit - cappedPaid;
      const creditEntryId = uuidv4();

      // ── Step 14 & 15 (GAP-2): Multi-method payment legs → per-leg supplier ledger + cash/digital account OUT ──
      const rawLegs = Array.isArray(dto.payments) && dto.payments.length > 0
        ? dto.payments.map((p) => ({
            method: String(p.payment_method || p.method || 'CASH').trim().toUpperCase(),
            amount: Math.round(Number(p.amount || 0)),
            account_id: p.account_id?.trim() || null,
            reference_number: p.reference_number?.trim() || null,
          })).filter((p) => p.amount > 0)
        : [{
            method: String(dto.payment_method ?? 'CASH').trim().toUpperCase(),
            amount: cappedPaid,
            account_id: dto.account_id?.trim() || null,
            reference_number: dto.payment_reference?.trim() || null,
          }];

      const branchOrgRes = await client.query<{ organization_id: string }>(
        `SELECT organization_id FROM branches WHERE id = $1`,
        [branchId]
      );
      const branchOrgId = branchOrgRes.rows[0]?.organization_id ?? null;
      const digitalPurchaseMethods = new Set(['BANK', 'BANK_TRANSFER', 'EASYPAISA', 'JAZZCASH']);
      let runningBal = balanceAfterDebit;

      for (const leg of rawLegs) {
        const legCreditEntryId = uuidv4();
        runningBal = runningBal - leg.amount;

        let receiptNumber: string;
        if (leg.reference_number) {
          receiptNumber = leg.reference_number;
        } else {
          const prCtrRes = await client.query(
            `UPDATE counters SET value = value + 1 WHERE name = 'supplier_payment_number' RETURNING value`
          );
          if (!prCtrRes.rowCount || prCtrRes.rowCount === 0) {
            await client.query(
              `INSERT INTO counters (name, value) VALUES ('supplier_payment_number', 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1`
            );
            const prCtrRes2 = await client.query(`SELECT value FROM counters WHERE name = 'supplier_payment_number'`);
            receiptNumber = 'PAY-' + String(Number(prCtrRes2.rows[0].value)).padStart(6, '0');
          } else {
            receiptNumber = 'PAY-' + String(Number(prCtrRes.rows[0].value)).padStart(6, '0');
          }
        }

        await client.query(
          `INSERT INTO supplier_ledger_entries (
             id, supplier_id, reference_id, reference_number, entry_type,
             debit, credit, balance_after, description, performed_by, created_at
           ) VALUES ($1,$2,$3,$4,'PAYMENT',0,$5,$6,$7,$8,$9)`,
          [
            legCreditEntryId, supplierId,
            purchaseId, receiptNumber,
            leg.amount,    // credit decreases payable
            runningBal,
            `Payment for ${purchaseNumber} (${leg.method})`,
            performedBy ?? null,
            now,
          ]
        );

        if (leg.method === 'CASH') {
          const sessionRes = await client.query(
            `SELECT id FROM cash_sessions WHERE status = 'OPEN' AND branch_id = $1 LIMIT 1`,
            [branchId]
          );
          if (!sessionRes.rowCount || sessionRes.rowCount === 0) {
            throw new PurchaseRepoError(
              'No open cash session found for this branch. Please open a cash session before recording cash payments.',
              400
            );
          }
          const sessionId = String(sessionRes.rows[0].id);

          await client.query(
            `INSERT INTO cash_movements (
               id, session_id, branch_id, reference_id, movement_type,
               direction, amount, description, performed_by, created_at
             ) VALUES ($1,$2,$3,$4,'SUPPLIER_PAYMENT','OUT',$5,$6,$7,$8)`,
            [
              uuidv4(), sessionId, branchId,
              purchaseId,
              leg.amount,
              `Purchase payment ${purchaseNumber}`,
              performedBy ?? null,
              now,
            ]
          );
        } else if (digitalPurchaseMethods.has(leg.method)) {
          if (!leg.account_id) {
            throw new PurchaseRepoError(
              `A valid business account (account_id) is required for ${leg.method} supplier purchase payments.`,
              400
            );
          }
          const acctRes = await client.query<{ id: string; organization_id: string; is_active: boolean }>(
            `SELECT id, organization_id, is_active FROM business_accounts WHERE id = $1 FOR UPDATE`,
            [leg.account_id]
          );
          if (!acctRes.rowCount || acctRes.rowCount === 0) {
            throw new PurchaseRepoError('Selected business account not found', 404);
          }
          const acct = acctRes.rows[0]!;
          if (!acct.is_active) {
            throw new PurchaseRepoError('Selected business account is inactive', 400);
          }
          if (branchOrgId && acct.organization_id !== branchOrgId) {
            throw new PurchaseRepoError('Selected business account belongs to a different organization', 403);
          }
          const acctBalRes = await client.query<{ balance: string }>(
            `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::BIGINT AS balance
             FROM account_ledger_entries WHERE account_id = $1`,
            [acct.id]
          );
          const acctBalAfter = Number(acctBalRes.rows[0]?.balance ?? 0) - leg.amount;
          await client.query(
            `INSERT INTO account_ledger_entries
               (organization_id, account_id, branch_id, entry_type, direction,
                amount, balance_after, reference_type, reference_number, description, performed_by)
             VALUES ($1, $2, $3, 'PURCHASE_PAYMENT', 'OUT', $4, $5, 'SUPPLIER_PAYMENT', $6, $7, $8)`,
            [
              acct.organization_id,
              acct.id,
              branchId,
              leg.amount,
              acctBalAfter,
              receiptNumber,
              `Purchase payment ${purchaseNumber} (${leg.method})`,
              performedBy ?? null,
            ]
          );
        }
      }

      finalBalance = runningBal;
    }

    // ── Step 16 (demand header): update demand status if demand_id provided ──
    if (dto.demand_id) {
      // Check if all items are fully received
      const demItemsRes = await client.query(
        `SELECT requested_quantity, received_quantity FROM supplier_demand_items WHERE demand_id = $1`,
        [dto.demand_id]
      );
      const allReceived = demItemsRes.rows.every(
        (r: { requested_quantity: unknown; received_quantity: unknown }) =>
          bigint(r.received_quantity) >= bigint(r.requested_quantity)
      );
      const anyReceived = demItemsRes.rows.some(
        (r: { received_quantity: unknown }) => bigint(r.received_quantity) > 0
      );
      const newDemandStatus = allReceived ? 'RECEIVED'
        : anyReceived ? 'PARTIALLY_RECEIVED'
          : 'ORDERED';

      await client.query(
        `UPDATE supplier_demands SET status = $1, updated_at = $2 WHERE id = $3`,
        [newDemandStatus, now, dto.demand_id]
      );
    }

    // ── Step 17: Commit ───────────────────────────────────────────────────────
    await client.query('COMMIT');

    return {
      purchase_id: purchaseId,
      purchase_number: purchaseNumber,
      total_amount: totalAmount,
      paid_amount: cappedPaid,
      credit_amount: creditAmount,
      payment_status: paymentStatus,
      supplier_new_balance: finalBalance,
      lines_processed: dto.lines.length,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    if (err instanceof PurchaseRepoError) throw err;
    // ── Unique-index race: concurrent request won the idempotency_key INSERT ──────
    // PostgreSQL error code 23505 = unique_violation.
    // The parallel request committed before this one; re-fetch and return it.
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505' && dto.idempotency_key?.trim()) {
      const idemKey = dto.idempotency_key.trim();
      try {
        const raceRes = await pool.query<{
          id: string; purchase_number: string;
          total_amount: number; paid_amount: number; credit_amount: number;
          payment_status: string; supplier_id: string; lines_count: number;
        }>(
          `SELECT p.id, p.purchase_number, p.total_amount, p.paid_amount,
                  p.credit_amount, p.payment_status, p.supplier_id,
                  COUNT(pl.id)::int AS lines_count
             FROM purchases p
             LEFT JOIN purchase_lines pl ON pl.purchase_id = p.id
            WHERE p.idempotency_key = $1
            GROUP BY p.id LIMIT 1`,
          [idemKey]
        );
        if (raceRes.rowCount && raceRes.rowCount > 0) {
          const ex = raceRes.rows[0];
          const balRes = await pool.query<{ balance_after: number }>(
            `SELECT balance_after FROM supplier_ledger_entries
              WHERE supplier_id = $1
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [ex.supplier_id]
          );
          return {
            purchase_id: ex.id,
            purchase_number: ex.purchase_number,
            total_amount: Math.round(Number(ex.total_amount)),
            paid_amount: Math.round(Number(ex.paid_amount)),
            credit_amount: Math.round(Number(ex.credit_amount)),
            payment_status: ex.payment_status as 'PAID' | 'PARTIALLY_PAID' | 'UNPAID',
            supplier_new_balance: Math.round(Number(balRes.rows[0]?.balance_after ?? 0)),
            lines_processed: Number(ex.lines_count),
          };
        }
      } catch {
        // fall through to generic error below
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[PurchaseRepo.completePurchase] Error:', err);
    throw new PurchaseRepoError(`Purchase transaction failed: ${msg}`, 500);
  } finally {
    client.release();
  }
}

// ─── listPurchases ────────────────────────────────────────────────────────────

export interface PurchaseListFilters {
  organization_id?: string | null;
  supplier_id?: string | null;
  branch_id?: string | null;
  payment_status?: string | null;
  limit?: number;
  offset?: number;
}

export async function listPurchases(
  pool: Pool,
  filters: PurchaseListFilters = {}
): Promise<Purchase[]> {
  const params: unknown[] = [];
  const clauses: string[] = [];
  let branchJoin = '';

  if (filters.organization_id) {
    branchJoin = 'JOIN branches b ON b.id = p.branch_id';
    params.push(filters.organization_id);
    clauses.push(`b.organization_id = $${params.length}`);
  }
  if (filters.supplier_id) {
    params.push(filters.supplier_id);
    clauses.push(`p.supplier_id = $${params.length}`);
  }
  if (filters.branch_id) {
    params.push(filters.branch_id);
    clauses.push(`p.branch_id = $${params.length}`);
  }
  if (filters.payment_status) {
    params.push(filters.payment_status);
    clauses.push(`p.payment_status = $${params.length}`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(filters.limit ?? 50, 200);
  const offset = filters.offset ?? 0;

  const result = await pool.query(
    `SELECT p.*, s.name AS supplier_name
     FROM purchases p
     ${branchJoin}
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     ${where}
     ORDER BY p.created_at DESC
     LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  const purchases = result.rows.map(rowToPurchase);
  if (purchases.length === 0) {
    return purchases;
  }

  // Batch-load purchase_lines for all returned purchases (TEXT[] cast — avoids text = uuid 500)
  const purchaseIds = purchases.map((p) => p.id);
  const linesRes = await pool.query(
    `SELECT id, purchase_id, product_id, product_name_snapshot, sku_snapshot,
            quantity, unit_cost, discount, line_total, created_at
     FROM purchase_lines
     WHERE purchase_id = ANY($1::text[])
     ORDER BY created_at ASC`,
    [purchaseIds]
  );

  const linesByPurchase = new Map<string, PurchaseLine[]>();
  for (const r of linesRes.rows) {
    const pid = String(r['purchase_id']);
    if (!linesByPurchase.has(pid)) linesByPurchase.set(pid, []);
    linesByPurchase.get(pid)!.push({
      id: String(r['id']),
      purchase_id: pid,
      product_id: safeStr(r['product_id']) ?? '',
      product_name_snapshot: String(r['product_name_snapshot']),
      sku_snapshot: safeStr(r['sku_snapshot']),
      quantity: bigint(r['quantity']),
      unit_cost: bigint(r['unit_cost']),
      discount: bigint(r['discount']),
      line_total: bigint(r['line_total']),
      created_at: String(r['created_at']),
    });
  }

  return purchases.map((p) => {
    const pLines = linesByPurchase.get(p.id) ?? [];
    return {
      ...p,
      lines: pLines,
      items: pLines,
    };
  });
}

// ─── getPurchaseAccessScope (Stage 1E-1D) ─────────────────────────────────────

export interface PurchaseAccessScope {
  id: string;
  branch_id: string;
  organization_id: string;
}

export async function getPurchaseAccessScope(
  pool: Pool,
  purchaseId: string
): Promise<PurchaseAccessScope | null> {
  const result = await pool.query<{
    id: string;
    branch_id: string;
    organization_id: string;
  }>(
    `SELECT p.id, p.branch_id, b.organization_id
     FROM purchases p
     JOIN branches b ON b.id = p.branch_id
     WHERE p.id = $1`,
    [purchaseId]
  );
  if (result.rowCount === 0 || !result.rows[0]) {
    return null;
  }
  const row = result.rows[0];
  return {
    id: String(row.id),
    branch_id: String(row.branch_id),
    organization_id: String(row.organization_id),
  };
}

// ─── getPurchase ──────────────────────────────────────────────────────────────

export async function getPurchase(pool: Pool, purchaseId: string): Promise<Purchase> {
  const result = await pool.query(
    `SELECT p.*, s.name AS supplier_name
     FROM purchases p
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE p.id = $1`,
    [purchaseId]
  );
  if (result.rowCount === 0) {
    throw new PurchaseRepoError(`Purchase '${purchaseId}' not found`, 404);
  }
  const purchase = rowToPurchase(result.rows[0]);
  purchase.lines = await getPurchaseLines(pool, purchaseId);
  return purchase;
}

// ─── getPurchaseLines ─────────────────────────────────────────────────────────

export async function getPurchaseLines(pool: Pool, purchaseId: string): Promise<PurchaseLine[]> {
  const result = await pool.query(
    `SELECT * FROM purchase_lines WHERE purchase_id = $1 ORDER BY created_at`,
    [purchaseId]
  );
  return result.rows.map((r): PurchaseLine => ({
    id: String(r.id),
    purchase_id: String(r.purchase_id),
    product_id: safeStr(r.product_id) ?? '',
    product_name_snapshot: String(r.product_name_snapshot),
    sku_snapshot: safeStr(r.sku_snapshot),
    quantity: bigint(r.quantity),
    unit_cost: bigint(r.unit_cost),
    discount: bigint(r.discount ?? 0),
    line_total: bigint(r.line_total),
    created_at: String(r.created_at),
  }));
}

// ─── saveDemand ───────────────────────────────────────────────────────────────

export async function saveDemand(
  pool: Pool,
  dto: SaveDemandDto,
  performedBy?: string | null
): Promise<Demand> {
  if (!dto.branch_id?.trim()) {
    throw new PurchaseRepoError('branch_id is required', 400);
  }
  if (!dto.items || dto.items.length === 0) {
    throw new PurchaseRepoError('At least one demand item is required', 400);
  }

  const now = new Date().toISOString();
  const client: PoolClient = await pool.connect();

  try {
    await client.query('BEGIN');

    // Generate sequential demand number (DEM-000001)
    const demCtrRes = await client.query(
      `UPDATE counters SET value = value + 1 WHERE name = 'demand_number' RETURNING value`
    );
    let demandNumber: string;
    if (!demCtrRes.rowCount || demCtrRes.rowCount === 0) {
      await client.query(
        `INSERT INTO counters (name, value) VALUES ('demand_number', 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1`
      );
      const r2 = await client.query(`SELECT value FROM counters WHERE name = 'demand_number'`);
      demandNumber = 'DEM-' + String(Number(r2.rows[0].value)).padStart(6, '0');
    } else {
      demandNumber = 'DEM-' + String(Number(demCtrRes.rows[0].value)).padStart(6, '0');
    }

    // Compute total estimated amount
    const totalEstimated = dto.items.reduce((sum, item) => {
      return sum + Math.round(Number(item.requested_quantity)) * Math.round(Number(item.estimated_unit_cost));
    }, 0);

    const demandId = uuidv4();
    const status = dto.status ?? 'DRAFT';

    await client.query(
      `INSERT INTO supplier_demands (
         id, demand_number, supplier_id, customer_id, branch_id,
         status, total_estimated_amount, notes, created_by, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)`,
      [
        demandId, demandNumber,
        dto.supplier_id ?? null,
        dto.customer_id ?? null,
        dto.branch_id.trim(),
        status,
        totalEstimated,
        dto.notes ?? null,
        performedBy ?? null,
        now,
      ]
    );

    // Insert demand items
    for (const item of dto.items) {
      await client.query(
        `INSERT INTO supplier_demand_items (
           id, demand_id, product_id, requested_quantity,
           received_quantity, estimated_unit_cost, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,0,$5,$6,$6)
         ON CONFLICT (demand_id, product_id) DO UPDATE SET
           requested_quantity  = EXCLUDED.requested_quantity,
           estimated_unit_cost = EXCLUDED.estimated_unit_cost,
           updated_at          = EXCLUDED.updated_at`,
        [
          uuidv4(), demandId,
          item.product_id.trim(),
          Math.round(Number(item.requested_quantity)),
          Math.round(Number(item.estimated_unit_cost)),
          now,
        ]
      );
    }

    await client.query('COMMIT');
    return getDemand(pool, demandId);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    if (err instanceof PurchaseRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new PurchaseRepoError(`Failed to save demand: ${msg}`, 500);
  } finally {
    client.release();
  }
}

// ─── listDemands ──────────────────────────────────────────────────────────────

export async function listDemands(
  pool: Pool,
  filters: DemandListFilters = {}
): Promise<Demand[]> {
  const params: unknown[] = [];
  const clauses: string[] = [];

  if (filters.supplier_id) {
    params.push(filters.supplier_id);
    clauses.push(`sd.supplier_id = $${params.length}`);
  }
  if (filters.branch_id) {
    params.push(filters.branch_id);
    clauses.push(`sd.branch_id = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    clauses.push(`sd.status = $${params.length}`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(filters.limit ?? 50, 200);
  const offset = filters.offset ?? 0;

  const result = await pool.query(
    `SELECT sd.*,
            s.name AS supplier_name,
            c.name AS customer_name
     FROM supplier_demands sd
     LEFT JOIN suppliers s ON s.id = sd.supplier_id
     LEFT JOIN customers c ON c.id = sd.customer_id
     ${where}
     ORDER BY sd.created_at DESC
     LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  return result.rows.map(rowToDemand);
}

// ─── getDemand ────────────────────────────────────────────────────────────────

export async function getDemand(pool: Pool, demandId: string): Promise<Demand> {
  const result = await pool.query(
    `SELECT sd.*,
            s.name AS supplier_name,
            c.name AS customer_name
     FROM supplier_demands sd
     LEFT JOIN suppliers s ON s.id = sd.supplier_id
     LEFT JOIN customers c ON c.id = sd.customer_id
     WHERE sd.id = $1`,
    [demandId]
  );
  if (result.rowCount === 0) {
    throw new PurchaseRepoError(`Demand '${demandId}' not found`, 404);
  }
  const demand = rowToDemand(result.rows[0]);

  // Load demand items with product info
  const itemsRes = await pool.query(
    `SELECT sdi.*, p.name AS product_name, p.sku AS product_sku
     FROM supplier_demand_items sdi
     JOIN products p ON p.id = sdi.product_id
     WHERE sdi.demand_id = $1
     ORDER BY sdi.created_at`,
    [demandId]
  );
  demand.items = itemsRes.rows.map((r): DemandItem => ({
    id: String(r.id),
    demand_id: String(r.demand_id),
    product_id: String(r.product_id),
    product_name: safeStr(r.product_name) ?? undefined,
    product_sku: safeStr(r.product_sku) ?? undefined,
    requested_quantity: bigint(r.requested_quantity),
    received_quantity: bigint(r.received_quantity),
    estimated_unit_cost: bigint(r.estimated_unit_cost),
    actual_unit_cost: r.actual_unit_cost !== null ? bigint(r.actual_unit_cost) : null,
    estimated_line_total: bigint(r.estimated_line_total),
    actual_line_total: r.actual_line_total !== null ? bigint(r.actual_line_total) : null,
    fulfilled_purchase_id: safeStr(r.fulfilled_purchase_id),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  }));

  return demand;
}

// ─── updateDemandStatus ───────────────────────────────────────────────────────

export async function updateDemandStatus(
  pool: Pool,
  demandId: string,
  status: 'ORDERED' | 'CANCELLED',
  performedBy?: string | null
): Promise<Demand> {
  const result = await pool.query(
    `UPDATE supplier_demands
     SET status = $1, updated_at = NOW()
     WHERE id = $2
       AND status NOT IN ('RECEIVED', 'CANCELLED')
     RETURNING id`,
    [status, demandId]
  );
  if (!result.rowCount || result.rowCount === 0) {
    throw new PurchaseRepoError(
      `Demand '${demandId}' not found or cannot be updated (already received or cancelled)`, 404
    );
  }
  return getDemand(pool, demandId);
}

function resolveValidatedLineSalePrice(
  line: PurchaseLineInputDto,
  unitCost: number
): number | undefined {
  const raw: unknown = line.new_sale_price !== undefined ? line.new_sale_price : line.sale_price;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    throw new PurchaseRepoError('new_sale_price must be a valid non-negative number', 400);
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new PurchaseRepoError('new_sale_price cannot be negative or invalid', 400);
  }
  const salePriceVal = Math.round(parsed);
  if (salePriceVal < unitCost) {
    throw new PurchaseRepoError(
      `Sale price (Rs. ${salePriceVal.toLocaleString()}) cannot be below purchase unit cost (Rs. ${unitCost.toLocaleString()}).`,
      400
    );
  }
  return salePriceVal;
}

// ─── Row mappers ──────────────────────────────────────────────────────────────

function rowToPurchase(r: Record<string, unknown>): Purchase {
  return {
    id: String(r['id']),
    purchase_number: String(r['purchase_number']),
    supplier_id: String(r['supplier_id']),
    supplier_name: safeStr(r['supplier_name']) ?? undefined,
    branch_id: String(r['branch_id']),
    subtotal: bigint(r['subtotal']),
    discount: bigint(r['discount'] ?? 0),
    total_amount: bigint(r['total_amount']),
    paid_amount: bigint(r['paid_amount']),
    credit_amount: bigint(r['credit_amount']),
    payment_status: (String(r['payment_status']) as 'PAID' | 'PARTIALLY_PAID' | 'UNPAID'),
    status: (String(r['status']) as 'COMPLETED' | 'CANCELLED' | 'DRAFT'),
    invoice_stage: (r['invoice_stage']
      ? String(r['invoice_stage'])
      : String(r['status']) === 'DRAFT'
        ? 'DEMAND_DRAFT'
        : 'RECEIVED_INVENTORY') as 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY',
    notes: safeStr(r['notes']),
    performed_by: safeStr(r['performed_by']),
    created_at: String(r['created_at']),
    updated_at: String(r['updated_at']),
    payment_method: safeStr(r['payment_method']),  // Phase 1: null for pre-057 rows
    account_id: safeStr(r['account_id']),      // Phase 1: null for cash/card/other
    supplier_invoice_number: safeStr(r['supplier_invoice_number']),
  };
}

function rowToDemand(r: Record<string, unknown>): Demand {
  return {
    id: String(r['id']),
    demand_number: String(r['demand_number']),
    supplier_id: safeStr(r['supplier_id']),
    supplier_name: safeStr(r['supplier_name']),
    customer_id: safeStr(r['customer_id']),
    customer_name: safeStr(r['customer_name']),
    branch_id: String(r['branch_id']),
    status: (String(r['status']) as Demand['status']),
    total_estimated_amount: bigint(r['total_estimated_amount']),
    notes: safeStr(r['notes']),
    created_by: safeStr(r['created_by']),
    created_at: String(r['created_at']),
    updated_at: String(r['updated_at']),
  };
}

// ─── updateOrReceivePurchaseDraft (Finding 3C) ────────────────────────────────
// Atomically updates an existing DEMAND_DRAFT purchase or converts it in-place
// to RECEIVED_INVENTORY without creating a duplicate purchase header.
// Uses SELECT ... FOR UPDATE to block concurrent or repeated receiving (409).

export async function updateOrReceivePurchaseDraft(
  pool: Pool,
  purchaseId: string,
  dto: CompletePurchaseDto,
  performedBy?: string | null
): Promise<PurchaseResult> {
  if (!purchaseId?.trim()) {
    throw new PurchaseRepoError('purchaseId is required', 400);
  }
  if (!dto.lines || dto.lines.length === 0) {
    throw new PurchaseRepoError('At least one purchase line is required', 400);
  }

  const targetStage: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY' =
    dto.invoice_stage === 'DEMAND_DRAFT' ? 'DEMAND_DRAFT' : 'RECEIVED_INVENTORY';
  const paidAmount = Math.round(Number(dto.paid_amount ?? 0));
  if (paidAmount < 0) {
    throw new PurchaseRepoError('paid_amount cannot be negative', 400);
  }

  const now = new Date().toISOString();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Lock existing purchase row FOR UPDATE to prevent concurrent/duplicate receiving
    const lockRes = await client.query<{
      id: string;
      purchase_number: string;
      supplier_id: string;
      branch_id: string;
      status: string;
      invoice_stage: string | null;
    }>(
      `SELECT id, purchase_number, supplier_id, branch_id, status, invoice_stage
       FROM purchases WHERE id = $1 FOR UPDATE`,
      [purchaseId.trim()]
    );
    if (lockRes.rowCount === 0) {
      throw new PurchaseRepoError(`Purchase '${purchaseId}' not found`, 404);
    }

    const existing = lockRes.rows[0]!;
    const isEligibleDraft =
      existing.invoice_stage === 'DEMAND_DRAFT' || existing.status === 'DRAFT';
    if (!isEligibleDraft) {
      throw new PurchaseRepoError(
        `Purchase '${existing.purchase_number}' is already finalized (${existing.status}) and cannot be received again.`,
        409
      );
    }

    if (dto.supplier_id?.trim() && dto.supplier_id.trim() !== existing.supplier_id) {
      throw new PurchaseRepoError(
        'Supplier identity cannot be changed on an existing draft purchase invoice.',
        400
      );
    }

    const supplierId = existing.supplier_id;
    const branchId = dto.branch_id?.trim() || existing.branch_id;
    const purchaseNumber = existing.purchase_number;

    // Lock supplier row FOR UPDATE
    const supplierRes = await client.query(
      `SELECT id, name FROM suppliers WHERE id = $1 FOR UPDATE`,
      [supplierId]
    );
    if (supplierRes.rowCount === 0) {
      throw new PurchaseRepoError(`Supplier '${supplierId}' not found`, 404);
    }

    // Resolve existing or new products (5-spec match only when RECEIVED_INVENTORY)
    const existingProductIds = dto.lines
      .map((l) => l.product_id?.trim())
      .filter((id): id is string => Boolean(id));
    const productMap = new Map<string, { id: string; name: string; sku: string | null }>();

    if (existingProductIds.length > 0) {
      const prodRes = await client.query(
        `SELECT id, name, sku FROM products WHERE id = ANY($1::text[])`,
        [existingProductIds]
      );
      for (const row of prodRes.rows) {
        productMap.set(String(row.id), {
          id: String(row.id),
          name: String(row.name),
          sku: safeStr(row.sku),
        });
      }
    }

    for (const line of dto.lines) {
      if (!line.product_id?.trim() && !line.product_name?.trim()) {
        throw new PurchaseRepoError('Each purchase line must specify product_id or product_name', 400);
      }
      const qty = Math.round(Number(line.quantity ?? 0));
      if (qty <= 0) {
        throw new PurchaseRepoError(`quantity must be > 0 for product ${line.product_id || line.product_name}`, 400);
      }
      const unitCost = Math.round(Number(line.unit_cost ?? line.purchase_price ?? 0));
      if (unitCost < 0) {
        throw new PurchaseRepoError(`unit_cost cannot be negative`, 400);
      }
      line.unit_cost = unitCost;
      const validatedSalePrice = resolveValidatedLineSalePrice(line, unitCost);
      if (validatedSalePrice !== undefined) {
        line.new_sale_price = validatedSalePrice;
      }

      if (line.product_id?.trim()) {
        if (!productMap.has(line.product_id.trim())) {
          throw new PurchaseRepoError(`Product '${line.product_id}' not found`, 404);
        }
      } else if (line.product_name?.trim() && targetStage === 'RECEIVED_INVENTORY') {
        const matchedRes = await client.query(
          `SELECT id, name, sku FROM products
           WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
             AND COALESCE(type_id::text, '') = COALESCE($2, '')
             AND COALESCE(brand_id::text, '') = COALESCE($3, '')
             AND COALESCE(company_id::text, '') = COALESCE($4, '')
             AND COALESCE(color_id::text, '') = COALESCE($5, '')
             AND COALESCE(quality_id::text, '') = COALESCE($6, '')
             AND is_active = 1
           LIMIT 1 FOR UPDATE`,
          [
            line.product_name.trim(),
            line.category_id || null,
            line.brand_id || null,
            line.company_id || null,
            line.color_id || null,
            line.quality_id || null,
          ]
        );
        if (matchedRes.rows.length > 0) {
          const m = matchedRes.rows[0]!;
          const mId = String(m.id);
          line.product_id = mId;
          productMap.set(mId, { id: mId, name: String(m.name), sku: safeStr(m.sku) });
        } else {
          const resolvedTypeId = line.category_id?.trim() || '';
          if (!resolvedTypeId) {
            throw new PurchaseRepoError('Product category (type_id) is required when creating a new product', 400);
          }
          const newProdId = uuidv4();
          const autoSku = `SUP-${Date.now().toString().slice(-6)}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
          const salePriceVal = Math.max(unitCost, Math.round(Number(line.new_sale_price ?? line.sale_price ?? unitCost)));
          const normName = normalizeProductName(line.product_name);
          await client.query(
            `INSERT INTO products (
               id, name, normalized_name, sku, type_id, brand_id, company_id, color_id, quality_id,
               purchase_price, average_cost, sale_price, is_active, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13,$13)`,
            [
              newProdId, line.product_name.trim(), normName, autoSku,
              resolvedTypeId, line.brand_id || null, line.company_id || null,
              line.color_id || null, line.quality_id || null,
              unitCost, unitCost, salePriceVal, now,
            ]
          );
          line.product_id = newProdId;
          productMap.set(newProdId, { id: newProdId, name: line.product_name.trim(), sku: autoSku });
        }
      }
    }

    // Compute revised totals (for partial receiving, e.g., 88 received of 100 demanded)
    let subtotal = 0;
    let totalDiscount = Math.max(0, Math.round(Number(dto.discount ?? 0)));
    for (const line of dto.lines) {
      subtotal += Math.round(Number(line.quantity)) * Math.round(Number(line.unit_cost ?? 0));
      totalDiscount += Math.round(Number(line.discount ?? 0));
    }
    const totalAmount = Math.max(0, subtotal - totalDiscount);
    const digitalPurchaseMethods = new Set(['BANK', 'BANK_TRANSFER', 'EASYPAISA', 'JAZZCASH']);
    const methodToExpectedAccountType: Record<string, string> = {
      BANK: 'BANK',
      BANK_TRANSFER: 'BANK',
      EASYPAISA: 'EASYPAISA',
      JAZZCASH: 'JAZZCASH',
    };

    // Resolve single-method or multi-leg payment breakdown when receiving inventory
    const normalizedInputLegs =
      targetStage === 'RECEIVED_INVENTORY' && Array.isArray(dto.payments) && dto.payments.length > 0
        ? dto.payments
            .map((p) => ({
              method: String(p.payment_method || p.method || 'CASH').trim().toUpperCase(),
              amount: Math.round(Number(p.amount || 0)),
              account_id: p.account_id?.trim() || null,
              reference_number: p.reference_number?.trim() || null,
            }))
            .filter((p) => p.amount > 0)
        : [];

    const rawEffectivePaid =
      targetStage === 'DEMAND_DRAFT'
        ? 0
        : normalizedInputLegs.length > 0
          ? normalizedInputLegs.reduce((sum, leg) => sum + leg.amount, 0)
          : paidAmount;
    const effectivePaid = Math.min(rawEffectivePaid, totalAmount);
    const effectiveCredit = totalAmount - effectivePaid;
    const paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID' =
      targetStage === 'DEMAND_DRAFT'
        ? 'UNPAID'
        : effectivePaid >= totalAmount
          ? 'PAID'
          : effectivePaid > 0
            ? 'PARTIALLY_PAID'
            : 'UNPAID';

    const resolvedHeaderPaymentMethod =
      normalizedInputLegs.length > 0
        ? normalizedInputLegs[0].method
        : String(dto.payment_method ?? 'CASH').trim().toUpperCase();
    const resolvedHeaderAccountId =
      normalizedInputLegs.length > 0
        ? normalizedInputLegs[0].account_id
        : dto.account_id?.trim() || null;

    // Update the SAME purchase header (no duplicate header!)
    await client.query(
      `UPDATE purchases
       SET subtotal = $1, discount = $2, total_amount = $3,
           paid_amount = $4, credit_amount = $5, payment_status = $6,
           status = $7, invoice_stage = $8, notes = COALESCE($9, notes),
           payment_method = $10, account_id = $11,
           supplier_invoice_number = COALESCE($12, supplier_invoice_number),
           updated_at = $13
       WHERE id = $14`,
      [
        subtotal, totalDiscount, totalAmount,
        effectivePaid, effectiveCredit, paymentStatus,
        targetStage === 'DEMAND_DRAFT' ? 'DRAFT' : 'COMPLETED',
        targetStage,
        dto.notes ?? null,
        resolvedHeaderPaymentMethod,
        resolvedHeaderPaymentMethod === 'CASH' ? null : resolvedHeaderAccountId,
        dto.supplier_invoice_ref?.trim() || null,
        now,
        purchaseId.trim(),
      ]
    );

    // Replace draft lines cleanly
    await client.query(`DELETE FROM purchase_lines WHERE purchase_id = $1`, [purchaseId.trim()]);

    for (const line of dto.lines) {
      const pid = line.product_id?.trim() || '';
      const qRec = Math.round(Number(line.quantity));
      const cNew = Math.round(Number(line.unit_cost ?? 0));
      const disc = Math.round(Number(line.discount ?? 0));
      const lineTotal = Math.max(0, qRec * cNew - disc);

      const prod = pid ? productMap.get(pid) : undefined;
      const lineNameSnapshot = prod ? prod.name : (line.product_name?.trim() || 'Draft Item');
      const lineSkuSnapshot = prod ? (prod.sku ?? null) : null;

      await client.query(
        `INSERT INTO purchase_lines (
           id, purchase_id, product_id, product_name_snapshot,
           sku_snapshot, quantity, unit_cost, discount, line_total, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [uuidv4(), purchaseId.trim(), pid || null, lineNameSnapshot, lineSkuSnapshot, qRec, cNew, disc, lineTotal, now]
      );

      if (targetStage === 'DEMAND_DRAFT') {
        continue;
      }

      // WAC + stock + stock_movements (only for RECEIVED_INVENTORY)
      const pLockRes = await client.query(`SELECT average_cost FROM products WHERE id = $1 FOR UPDATE`, [pid]);
      const cOld = bigint(pLockRes.rows[0]?.average_cost ?? 0);
      const gRes = await client.query(`SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM stock WHERE product_id = $1`, [pid]);
      const qOld = bigint(gRes.rows[0]?.total_qty ?? 0);
      const denom = qOld + qRec;
      const cWac = denom > 0 ? Math.round(((qOld * cOld) + (qRec * cNew)) / denom) : cNew;
      const updatedSalePrice = line.new_sale_price !== undefined && line.new_sale_price !== null
        ? Math.round(Number(line.new_sale_price))
        : null;

      await client.query(
        `UPDATE products SET average_cost = $1, purchase_price = $2, sale_price = COALESCE($3, sale_price), updated_at = $4 WHERE id = $5`,
        [cWac, cNew, updatedSalePrice, now, pid]
      );

      await client.query(
        `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, branch_id)
         DO UPDATE SET quantity = stock.quantity + $5::BIGINT, updated_at = $4`,
        [pid, branchId, qRec, now, qRec]
      );

      const stockRes = await client.query(`SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2`, [pid, branchId]);
      const newQty = bigint(stockRes.rows[0]?.quantity ?? qRec);
      const prevQty = Math.max(0, newQty - qRec);

      await client.query(
        `INSERT INTO stock_movements (
           id, product_id, branch_id, movement_type, quantity,
           previous_stock, resulting_stock, reason, reference_id, performed_by, created_at
         ) VALUES ($1,$2,$3,'IN',$4,$5,$6,$7,$8,$9,$10)`,
        [uuidv4(), pid, branchId, qRec, prevQty, newQty, `Purchase Invoice ${purchaseNumber}`, purchaseId.trim(), performedBy ?? null, now]
      );
    }

    if (targetStage === 'DEMAND_DRAFT') {
      await client.query('COMMIT');
      return {
        purchase_id: purchaseId.trim(),
        purchase_number: purchaseNumber,
        total_amount: totalAmount,
        paid_amount: 0,
        credit_amount: totalAmount,
        payment_status: 'UNPAID',
        lines_processed: dto.lines.length,
        supplier_new_balance: 0,
      };
    }

    // Supplier ledger DEBIT for received totalAmount
    const balResult = await client.query(
      `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance FROM supplier_ledger_entries WHERE supplier_id = $1`,
      [supplierId]
    );
    const currentBalance = bigint(balResult.rows[0]?.balance ?? 0);
    const balanceAfterDebit = currentBalance + totalAmount;
    await client.query(
      `INSERT INTO supplier_ledger_entries (
         id, supplier_id, reference_id, reference_number, entry_type,
         debit, credit, balance_after, description, performed_by, created_at
       ) VALUES ($1,$2,$3,$4,'PURCHASE',$5,0,$6,$7,$8,$9)`,
      [uuidv4(), supplierId, purchaseId.trim(), purchaseNumber, totalAmount, balanceAfterDebit, `Purchase Invoice ${purchaseNumber}`, performedBy ?? null, now]
    );

    let finalBalance = balanceAfterDebit;
    if (effectivePaid > 0) {
      const paymentLegs =
        normalizedInputLegs.length > 0
          ? normalizedInputLegs
          : [
              {
                method: resolvedHeaderPaymentMethod,
                amount: effectivePaid,
                account_id: resolvedHeaderAccountId,
                reference_number: dto.payment_reference?.trim() || null,
              },
            ];

      const branchOrgRes = await client.query<{ organization_id: string }>(
        `SELECT organization_id FROM branches WHERE id = $1`,
        [branchId]
      );
      const branchOrgId = branchOrgRes.rows[0]?.organization_id ?? null;

      let remainingToAllocate = effectivePaid;
      let runningBal = balanceAfterDebit;

      for (const leg of paymentLegs) {
        if (remainingToAllocate <= 0) break;
        const legAmount = Math.min(leg.amount, remainingToAllocate);
        if (legAmount <= 0) continue;
        remainingToAllocate -= legAmount;
        runningBal -= legAmount;

        const receiptRef = leg.reference_number || purchaseNumber;

        await client.query(
          `INSERT INTO supplier_ledger_entries (
             id, supplier_id, reference_id, reference_number, entry_type,
             debit, credit, balance_after, description, performed_by, created_at
           ) VALUES ($1,$2,$3,$4,'PAYMENT',0,$5,$6,$7,$8,$9)`,
          [
            uuidv4(),
            supplierId,
            purchaseId.trim(),
            receiptRef,
            legAmount,
            runningBal,
            `Purchase payment ${purchaseNumber} (${leg.method})`,
            performedBy ?? null,
            now,
          ]
        );

        if (leg.method === 'CASH') {
          const sessionRes = await client.query(
            `SELECT id FROM cash_sessions WHERE status = 'OPEN' AND branch_id = $1 LIMIT 1`,
            [branchId]
          );
          if (!sessionRes.rowCount || sessionRes.rowCount === 0) {
            throw new PurchaseRepoError('No open cash session found for this branch.', 400);
          }
          await client.query(
            `INSERT INTO cash_movements (
               id, session_id, branch_id, reference_id, movement_type,
               direction, amount, description, performed_by, created_at
             ) VALUES ($1,$2,$3,$4,'SUPPLIER_PAYMENT','OUT',$5,$6,$7,$8)`,
            [
              uuidv4(),
              String(sessionRes.rows[0].id),
              branchId,
              purchaseId.trim(),
              legAmount,
              `Purchase payment ${purchaseNumber}`,
              performedBy ?? null,
              now,
            ]
          );
        } else if (digitalPurchaseMethods.has(leg.method)) {
          if (!leg.account_id) {
            throw new PurchaseRepoError(
              `A valid business account (account_id) is required for ${leg.method} supplier purchase payments.`,
              400
            );
          }
          const acctRes = await client.query<{
            id: string;
            organization_id: string;
            branch_id: string | null;
            account_type: string | null;
            is_active: boolean;
          }>(
            `SELECT id, organization_id, branch_id, account_type, is_active
             FROM business_accounts
             WHERE id = $1
             FOR UPDATE`,
            [leg.account_id]
          );
          if (!acctRes.rowCount || acctRes.rowCount === 0) {
            throw new PurchaseRepoError('Selected business account not found', 404);
          }
          const acct = acctRes.rows[0]!;
          if (!acct.is_active) {
            throw new PurchaseRepoError('Selected business account is inactive', 400);
          }
          if (branchOrgId && acct.organization_id !== branchOrgId) {
            throw new PurchaseRepoError('Selected business account belongs to a different organization', 403);
          }
          if (acct.branch_id && acct.branch_id !== branchId) {
            throw new PurchaseRepoError('Selected business account is scoped to a different branch', 403);
          }
          const expectedType = methodToExpectedAccountType[leg.method];
          const actualType = String(acct.account_type || '').trim().toUpperCase();
          if (expectedType && actualType && actualType !== expectedType) {
            throw new PurchaseRepoError(
              `Selected business account type '${actualType}' does not match payment method '${leg.method}' (expected '${expectedType}').`,
              400
            );
          }

          const acctBalRes = await client.query<{ balance: string }>(
            `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::BIGINT AS balance
             FROM account_ledger_entries WHERE account_id = $1`,
            [acct.id]
          );
          const acctBalAfter = Number(acctBalRes.rows[0]?.balance ?? 0) - legAmount;
          await client.query(
            `INSERT INTO account_ledger_entries
               (organization_id, account_id, branch_id, entry_type, direction,
                amount, balance_after, reference_type, reference_number, description, performed_by)
             VALUES ($1, $2, $3, 'PURCHASE_PAYMENT', 'OUT', $4, $5, 'SUPPLIER_PAYMENT', $6, $7, $8)`,
            [
              acct.organization_id,
              acct.id,
              branchId,
              legAmount,
              acctBalAfter,
              receiptRef,
              `Purchase payment ${purchaseNumber} (${leg.method})`,
              performedBy ?? null,
            ]
          );
        } else {
          throw new PurchaseRepoError(`Unsupported payment method '${leg.method}' for purchase receiving.`, 400);
        }
      }

      finalBalance = runningBal;
    }

    await client.query('COMMIT');
    return {
      purchase_id: purchaseId.trim(),
      purchase_number: purchaseNumber,
      total_amount: totalAmount,
      paid_amount: effectivePaid,
      credit_amount: effectiveCredit,
      payment_status: paymentStatus,
      lines_processed: dto.lines.length,
      supplier_new_balance: finalBalance,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    throw err;
  } finally {
    client.release();
  }
}
