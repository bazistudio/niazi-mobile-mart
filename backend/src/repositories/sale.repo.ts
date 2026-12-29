/**
 * Sales PostgreSQL Repository
 * Direct TypeScript port of src-tauri/src/repositories/postgres_sale_repo.rs.
 * DO NOT change business logic, calculations, or schema.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import { writeChangeLogEntry } from './change_log.repo';
import { getSchemaCaps } from './product.repo';
import { calculatePaymentAllocation, PaymentDomainError } from '../services/payment/payment.engine';
import type { TenderInputLine } from '../services/payment/payment.types';

// ─── Domain Types ─────────────────────────────────────────────────────────────

export type PaymentStatus = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
export type SaleStatus = 'COMPLETED' | 'VOIDED' | 'REFUNDED';

export interface Sale {
  id: string;
  invoice_number: string;
  branch_id: string;
  customer_id: string | null;
  customer_name_snapshot: string | null;
  subtotal: number;
  discount: number;
  tax_amount: number;
  total_amount: number;
  paid_amount: number;
  change_amount: number;
  payment_status: PaymentStatus;
  sale_status: SaleStatus;
  performed_by: string | null;
  cashier_name?: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  total_cogs?: number;
}

export interface SaleLine {
  id: string;
  sale_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string;
  unit_price: number;
  cost_price_snapshot: number;
  quantity: number;
  discount: number;
  line_total: number;
  created_at: string;
  // Optional enriched fields for serialized mobile device lines
  line_type?: 'PRODUCT' | 'MOBILE';
  device_id?: string;
  imei1?: string;
  imei2?: string | null;
  specs?: string;
}

export interface SalePayment {
  id: string;
  sale_id: string;
  amount: number;
  payment_method: string;
  reference_number: string | null;
  notes: string | null;
  created_at: string;
  account_id: string | null; // Phase 1: FK to business_accounts for EASYPAISA/JAZZCASH/BANK_TRANSFER
}

export interface SaleResultDto {
  sale: Sale;
  lines: SaleLine[];
  payments: SalePayment[];
  credit_amount: number;
  customer_balance_after: number | null;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
}

export interface SaleItemDto {
  product_id: string;
  quantity: number;
  unit_price?: number;
  price?: number;
  discount?: number;
}

export interface SalePaymentInputDto {
  method: string;
  amount: number;
  reference_number?: string | null;
  notes?: string | null;
  account_id?: string | null; // Phase 1: FK to business_accounts for digital payment methods
}

export interface CompleteSaleDto {
  branch_id?: string | null;
  terminal_id?: string | null;
  customer_id?: string | null;
  items: SaleItemDto[];
  discount?: number | null;
  paid_amount?: number | null;
  payment_method?: string | null;
  payments?: SalePaymentInputDto[] | null;
  notes?: string | null;
  // DEF-SALE-12: client-supplied idempotency key for duplicate submission protection
  idempotency_key?: string | null;
}

export interface SaleFilterDto {
  customer_id?: string | null;
  branch_id?: string | null;
  payment_status?: string | null;
  sale_status?: string | null;
  search?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  limit?: number | null;
  offset?: number | null;
  domain?: 'accessories' | null;
}

// ─── Error Class ──────────────────────────────────────────────────────────────

export class SaleRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'SaleRepoError';
  }
}

// ─── Constants ────────────────────────────────────────────────────────────────

// NOTE: This constant is intentionally removed. Branch resolution must use
// authenticated identity or database lookup. No hardcoded UUID fallback is safe.
// Kept as a named error for clarity if branch cannot be resolved.
// (P8 fix: was incorrectly pointing to org UUID 000...0001, not a branch UUID)

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Mirrors normalize_payment_method() in src-tauri/src/domain/sales.rs.
 */
function normalizePaymentMethod(method: string): string {
  if (!method) return 'CASH';
  const m = method.trim().toUpperCase();
  if (m === 'CASH') return 'CASH';
  if (m === 'CARD' || m === 'DEBIT_CARD' || m === 'CREDIT_CARD' || m === 'CARD_PAYMENT') return 'CARD';
  if (m === 'BANK' || m === 'BANK_TRANSFER' || m === 'BANK TRANSFER') return 'BANK_TRANSFER';
  if (m === 'EASYPAISA') return 'EASYPAISA';
  if (m === 'JAZZCASH') return 'JAZZCASH';
  if (
    m === 'CREDIT' ||
    m === 'DEBT' ||
    m === 'DEBIT' ||
    m === 'UDHAR' ||
    m === 'CUSTOMER_CREDIT' ||
    m === 'ON_ACCOUNT' ||
    m === 'DUE' ||
    m === 'CUSTOMER_LEDGER' ||
    m === 'RECEIVABLE'
  ) {
    return 'CREDIT';
  }
  return m || 'CASH';
}

/**
 * Returns current period as YYYYMM in PKT (UTC+5) timezone.
 * Mirrors chrono::FixedOffset::east_opt(5 * 3600) usage in postgres_sale_repo.rs.
 */
function getPeriodYYYYMM(): string {
  const now = new Date();
  const pktMs = now.getTime() + 5 * 60 * 60 * 1000;
  const pkt = new Date(pktMs);
  const year = pkt.getUTCFullYear();
  const month = String(pkt.getUTCMonth() + 1).padStart(2, '0');
  return `${year}${month}`;
}

/**
 * Maps a pg query row to Sale.
 */
function mapSaleRow(row: Record<string, unknown>): Sale {
  const paymentStatusRaw = String(row['payment_status'] ?? 'PAID');
  const saleStatusRaw = String(row['sale_status'] ?? 'COMPLETED');

  const validPaymentStatuses: PaymentStatus[] = ['PAID', 'PARTIALLY_PAID', 'UNPAID'];
  const validSaleStatuses: SaleStatus[] = ['COMPLETED', 'VOIDED', 'REFUNDED'];

  const payment_status: PaymentStatus = validPaymentStatuses.includes(paymentStatusRaw as PaymentStatus)
    ? (paymentStatusRaw as PaymentStatus)
    : 'PAID';
  const sale_status: SaleStatus = validSaleStatuses.includes(saleStatusRaw as SaleStatus)
    ? (saleStatusRaw as SaleStatus)
    : 'COMPLETED';

  return {
    id: row['id'] as string,
    invoice_number: row['invoice_number'] as string,
    branch_id: row['branch_id'] as string,
    customer_id: (row['customer_id'] as string | null) ?? null,
    customer_name_snapshot: (row['customer_name_snapshot'] as string | null) ?? null,
    subtotal: Number(row['subtotal'] ?? 0),
    discount: Number(row['discount'] ?? 0),
    tax_amount: Number(row['tax_amount'] ?? 0),
    total_amount: Number(row['total_amount'] ?? 0),
    paid_amount: Number(row['paid_amount'] ?? 0),
    change_amount: Number(row['change_amount'] ?? 0),
    payment_status,
    sale_status,
    performed_by: (row['performed_by'] as string | null) ?? null,
    cashier_name: (row['cashier_name'] as string | null) ?? null,
    notes: (row['notes'] as string | null) ?? null,
    created_at: row['created_at'] as string,
    updated_at: row['updated_at'] as string,
    total_cogs: row['total_cogs'] != null ? Number(row['total_cogs']) : undefined,
  };
}

// ─── Transaction Implementation ───────────────────────────────────────────────

/**
 * Core sale transaction logic.
 * Mirrors PostgresSaleRepository::complete_sale_tx() in postgres_sale_repo.rs exactly.
 * Uses an already-acquired PoolClient; caller manages BEGIN/COMMIT/ROLLBACK.
 *
 * P1 fix: identityBranchId is the branch from the server-verified JWT, NOT from the client DTO.
 * For non-admins this MUST be set and will override any client-supplied dto.branch_id.
 * For admins, dto.branch_id is accepted if present, otherwise identityBranchId is used.
 */
export interface SaleDomainOptions {
  requiredDomain?: 'accessories' | 'products';
}

export async function completeSaleTx(
  client: PoolClient,
  dto: CompleteSaleDto,
  userId: string | null,
  saleIdOverride?: string | null,
  identityBranchId?: string | null,
  callerIsAdmin?: boolean,
  options?: SaleDomainOptions
): Promise<SaleResultDto> {
  // Step 1: Empty cart check
  if (!dto.items || dto.items.length === 0) {
    throw new SaleRepoError('Cannot complete sale with empty cart', 400);
  }

  // Step 2: Resolve Branch ID — P1 security fix
  // Non-admins: always use identity branch from JWT; ignore client dto.branch_id.
  // Admins: may use dto.branch_id if provided, otherwise fall back to identity branch.
  // No hardcoded UUID fallback is ever allowed.
  let branchId: string;
  if (!callerIsAdmin) {
    // Non-admin: enforce identity branch from server-side JWT
    if (!identityBranchId || !identityBranchId.trim()) {
      throw new SaleRepoError(
        'Branch assignment is required. Your account is not assigned to a branch. Contact your administrator.',
        403
      );
    }
    branchId = identityBranchId.trim();
  } else {
    // Admin: prefer explicit dto.branch_id selection, fall back to identity branch
    const rawBranchId = dto.branch_id?.trim();
    if (rawBranchId && rawBranchId.length > 0) {
      branchId = rawBranchId;
    } else if (identityBranchId && identityBranchId.trim().length > 0) {
      branchId = identityBranchId.trim();
    } else {
      // Admin with no branch context: resolve MAIN from DB (no hardcoded UUID)
      const branchRow = await client.query(
        "SELECT id FROM branches WHERE code = 'MAIN' AND is_active = 1 LIMIT 1"
      );
      if (branchRow.rows.length === 0) {
        throw new SaleRepoError(
          'Cannot resolve MAIN branch. Please select a branch explicitly.',
          400
        );
      }
      branchId = branchRow.rows[0].id as string;
    }
  }

  // P1 fix: Validate the resolved branch exists and is active
  const branchValidRow = await client.query(
    'SELECT id, is_active, is_warehouse FROM branches WHERE id = $1',
    [branchId]
  );
  if (branchValidRow.rows.length === 0) {
    throw new SaleRepoError(`Branch '${branchId}' not found`, 400);
  }
  const branchActive = branchValidRow.rows[0]?.['is_active'];
  if (branchActive === false || branchActive === 0) {
    throw new SaleRepoError(`Branch '${branchId}' is inactive`, 400);
  }
  // F-01: Reject direct sales against the Central Warehouse
  const branchIsWarehouse = branchValidRow.rows[0]?.['is_warehouse'];
  if (branchIsWarehouse === 1 || branchIsWarehouse === true) {
    throw new SaleRepoError(
      'Sales cannot be completed directly from the Central Warehouse. Transfer stock to a retail branch first.',
      400
    );
  }

  // Step 3: Validate Customer if provided
  let customerOpt: { id: string; name: string; credit_limit: number; balance: number } | null = null;
  const rawCustomerId = dto.customer_id?.trim();
  if (rawCustomerId && rawCustomerId.length > 0 && rawCustomerId !== 'walk-in') {
    // DEF-SALE-03 fix: lock the customer row with FOR UPDATE so that concurrent
    // credit sales and customer payments cannot read the same pre-sale balance
    // and breach the credit limit, or corrupt the chronological balance_after sequence.
    const custRow = await client.query(
      'SELECT id, name, credit_limit, is_active FROM customers WHERE id = $1 FOR UPDATE',
      [rawCustomerId]
    );
    if (custRow.rows.length === 0) {
      throw new SaleRepoError(`Customer '${rawCustomerId}' not found`, 404);
    }
    const cust = custRow.rows[0] as Record<string, unknown>;
    const isActive = Number(cust['is_active'] ?? 1);
    if (isActive !== 1) {
      throw new SaleRepoError(
        `Customer '${cust['name']}' is inactive. Cannot complete sale.`,
        400
      );
    }
    // Read live customer balance under FOR UPDATE lock
    const balRow = await client.query(
      'SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance FROM customer_ledger_entries WHERE customer_id = $1',
      [rawCustomerId]
    );
    const liveBalance = Number(balRow.rows[0]?.balance ?? 0);

    customerOpt = {
      id: cust['id'] as string,
      name: cust['name'] as string,
      credit_limit: Number(cust['credit_limit'] ?? 0),
      balance: liveBalance,
    };
  }

  // Step 4: Resolve Product details & Authoritative Pricing
  interface PreparedLine {
    product_id: string;
    product_name: string;
    sku: string;
    unit_price: number;
    cost_price: number;
    quantity: number;
    discount: number;
    line_total: number;
    product_type_code_snapshot: string | null;
    accessory_category_id_snapshot: string | null;
    accessory_category_name_snapshot: string | null;
  }

  const preparedLines: PreparedLine[] = [];

  for (const item of dto.items) {
    if (item.quantity <= 0) {
      throw new SaleRepoError('Item quantity must be greater than 0', 400);
    }

    const prodRow = await client.query(
      `SELECT p.id, p.name, p.sku, p.purchase_price, p.average_cost, p.sale_price, p.is_active,
              UPPER(COALESCE(pt.code, '')) AS product_type_code,
              p.accessory_category_id,
              ac.name AS accessory_category_name
       FROM products p
       LEFT JOIN product_types pt ON pt.id = p.type_id
       LEFT JOIN accessory_categories ac ON ac.id = p.accessory_category_id
       WHERE p.id = $1`,
      [item.product_id]
    );

    if (prodRow.rows.length === 0) {
      throw new SaleRepoError(`Product '${item.product_id}' not found`, 404);
    }

    const prod = prodRow.rows[0] as Record<string, unknown>;
    const isActive = Number(prod['is_active'] ?? 1);
    if (isActive !== 1) {
      throw new SaleRepoError(
        `Product '${prod['name']}' is inactive. Cannot complete sale.`,
        400
      );
    }

    const productTypeCode = String(prod['product_type_code'] || '').toUpperCase() || null;
    if (options?.requiredDomain === 'accessories' && productTypeCode !== 'ACC') {
      throw new SaleRepoError(
        `Product '${prod['name']}' is not an Accessories (ACC) product and cannot be sold in Accessories POS.`,
        400
      );
    }
    if (options?.requiredDomain === 'products' && productTypeCode === 'ACC') {
      throw new SaleRepoError(
        `Product '${prod['name']}' is an Accessories (ACC) product and must be sold in Accessories POS.`,
        400
      );
    }
    const accCatId = (prod['accessory_category_id'] as string | null) ?? null;
    const accCatName =
      productTypeCode === 'ACC'
        ? ((prod['accessory_category_name'] as string | null) || 'Uncategorized')
        : null;

    const salePrice = Number(prod['sale_price'] ?? 0);
    const purchasePrice = Number(prod['purchase_price'] ?? 0);
    const avgCost = Number(prod['average_cost'] ?? 0);
    // COST-POLICY (approved 2026-11-12): two distinct cost roles, kept separate:
    //
    // 1. minPriceBasis — Minimum selling-price floor (approved policy: latest purchase cost).
    //    Uses products.purchase_price, which is overwritten on every restock to the new unit cost.
    //    Safe fallback: average_cost (WAC) for legacy records where purchase_price is absent.
    //    Never silently treat zero cost as a valid floor.
    //
    // 2. costPriceSnapshot — COGS cost recorded in sale_lines.cost_price_snapshot.
    //    Continues to use WAC (average_cost) when available, else purchase_price.
    //    This preserves historical WAC-based COGS accounting unchanged.
    const minPriceBasis = purchasePrice > 0 ? purchasePrice : (avgCost > 0 ? avgCost : 0);
    const costPriceSnapshot = avgCost > 0 ? avgCost : purchasePrice;

    const lineDisc = Math.max(Number(item.discount ?? 0), 0);
    // Custom sale price override: item.unit_price or item.price takes precedence if provided and valid.
    const customUnitPrice = item.unit_price !== undefined && item.unit_price !== null && !isNaN(Number(item.unit_price))
      ? Number(item.unit_price)
      : (item.price !== undefined && item.price !== null && !isNaN(Number(item.price))
        ? Number(item.price)
        : null);

    const effectiveUnitPrice = customUnitPrice !== null ? customUnitPrice : salePrice;

    // Minimum Selling Price Protection:
    // No user (including Organization ADMIN) may sell a product at or below its applicable cost price.
    // Price must be strictly greater than costPrice.
    // If costPrice <= 0 or unavailable, fail closed.
    if (minPriceBasis <= 0 || isNaN(minPriceBasis)) {
      throw new SaleRepoError(
        `Purchase cost for product "${prod['name']}" is not configured or invalid (Rs. ${minPriceBasis}). Cannot verify minimum selling price security.`,
        400
      );
    }

    if (effectiveUnitPrice < minPriceBasis) {
      const minAllowed = minPriceBasis;
      throw new SaleRepoError(
        `Selling price (Rs. ${effectiveUnitPrice.toLocaleString()}) cannot be below the latest purchase cost (Rs. ${minPriceBasis.toLocaleString()}) for product "${prod['name']}". Minimum allowed selling price is Rs. ${minAllowed.toLocaleString()}.`,
        400
      );
    }

    const subtotalLine = effectiveUnitPrice * item.quantity;
    const lineTotal = Math.max(subtotalLine - lineDisc, 0);

    preparedLines.push({
      product_id: prod['id'] as string,
      product_name: prod['name'] as string,
      sku: prod['sku'] as string,
      unit_price: effectiveUnitPrice,
      cost_price: costPriceSnapshot,  // WAC for COGS accounting (approved policy §1E)
      quantity: item.quantity,
      discount: lineDisc,
      line_total: lineTotal,
      product_type_code_snapshot: productTypeCode,
      accessory_category_id_snapshot: accCatId,
      accessory_category_name_snapshot: accCatName,
    });
  }

  // Step 5: Calculate Authoritative Totals
  const subtotal = preparedLines.reduce((sum, l) => sum + l.line_total, 0);
  const invoiceDiscount = Math.max(Number(dto.discount ?? 0), 0);
  const totalAmount = Math.max(subtotal - invoiceDiscount, 0);

  // Step 6: Normalize Payment inputs
  interface TenderInput {
    method: string;
    amount: number;
    reference_number: string | null;
    notes: string | null;
    account_id: string | null; // Phase 1: passed through from SalePaymentInputDto
  }

  const tenderInputs: TenderInput[] = [];

  if (dto.payments && dto.payments.length > 0) {
    for (const p of dto.payments) {
      const normalized = normalizePaymentMethod(p.method);
      if (normalized !== 'CREDIT' && p.amount > 0) {
        tenderInputs.push({
          method: normalized,
          amount: p.amount,
          reference_number: p.reference_number ?? null,
          notes: p.notes ?? null,
          account_id: p.account_id ?? null, // Phase 1
        });
      }
    }
  }

  // Legacy fallback: single paid_amount + payment_method
  if (tenderInputs.length === 0) {
    const legacyMethod = normalizePaymentMethod(dto.payment_method ?? 'CASH');
    let rawPaid: number;
    if (dto.paid_amount !== undefined && dto.paid_amount !== null && !isNaN(Number(dto.paid_amount))) {
      const val = Number(dto.paid_amount);
      if (val === 0 && legacyMethod !== 'CREDIT' && customerOpt === null) {
        // Walk-in customer non-credit sale defaults to full payment
        rawPaid = totalAmount;
      } else {
        rawPaid = val;
      }
    } else {
      rawPaid = legacyMethod === 'CREDIT' ? 0 : totalAmount;
    }
    const legacyAmount = Math.max(rawPaid, 0);
    if (legacyMethod !== 'CREDIT' && legacyAmount > 0) {
      tenderInputs.push({
        method: legacyMethod,
        amount: legacyAmount,
        reference_number: null,
        notes: dto.notes ?? null,
        account_id: null, // legacy path: no account
      });
    }
  }

  const totalTendered = tenderInputs.reduce((sum, t) => sum + t.amount, 0);

  // R-02 Defence-in-depth (repository boundary guard) — preserved before engine invocation.
  // This check runs BEFORE any database connection, transaction start, stock mutation,
  // ledger write, or cash movement. The shared payment engine also enforces this invariant
  // (Stage B2 hardening), so this acts as an additional safety boundary at the repo layer.
  //
  // Only actual CASH method tender can become change or customer advance.
  // Digital tender (CARD, BANK_TRANSFER, EASYPAISA, JAZZCASH) must never
  // be added to the physical cash drawer or credited as a cash advance.
  const cashTenderTotal = tenderInputs
    .filter((t) => t.method === 'CASH')
    .reduce((sum, t) => sum + t.amount, 0);
  const nonCashTenderTotal = totalTendered - cashTenderTotal;

  // R-02: Determine cash-only excess for settlement/advance (cash-only; digital never enters).
  // cashCoveredAmount = max(0, totalAmount - nonCashTenderTotal)
  //   = the portion of the invoice that cash actually needed to cover.
  // cashExcessForSettlement = cashTenderTotal - cashCoveredAmount
  //   = actual physical cash received beyond the invoice.
  const cashCoveredAmount = Math.max(0, totalAmount - nonCashTenderTotal);
  const cashExcessForSettlement = Math.max(0, cashTenderTotal - cashCoveredAmount);
  const nonCashExcess = Math.max(0, nonCashTenderTotal - totalAmount);

  if (nonCashExcess > 0) {
    // R-02: Digital tender exceeds the invoice. No mechanism exists to refund
    // digital excess as a cash advance. Reject before any financial writes.
    throw new SaleRepoError(
      `Digital tender exceeds invoice amount by Rs ${nonCashExcess}. ` +
      'Exact amounts are required for card, bank transfer and online payments. ' +
      'Please adjust the payment amount to match the invoice total.',
      400
    );
  }

  // Step 7: Invoke shared payment engine for authoritative payment allocation.
  //
  // The engine is a pure domain calculation layer (no DB I/O, no side effects).
  // It enforces all approved accounting policies including:
  //   - Universal digital overpayment rejection (Stage B2 hardening)
  //   - Registered customer: advance application → invoice → debt settlement → new advance
  //   - Walk-in customer: invoice first, digital capped at invoice, cash excess = change
  //
  // Credit-limit reconciliation:
  //   The repo treats customerCreditLimit = 0 / null as UNLIMITED (established behaviour).
  //   The engine treats customerCreditLimit = 0 as "no credit allowed".
  //   To prevent false CREDIT_LIMIT_ZERO_EXCEEDED errors for unlimited customers,
  //   we pass Number.MAX_SAFE_INTEGER to the engine when the repo limit is 0 or null.
  //   The repo's own authoritative credit-limit SQL check (Step 11) remains the binding
  //   enforcement; the engine's check acts as a secondary guard only for finite limits.
  // customerOpt is the locked row from Step 3; customerId and customerCreditLimit
  // are declared after Step 8 as const from customerOpt. We use customerOpt directly
  // here to avoid a temporal dead zone reference error.
  const engineCustomerId: string | null = customerOpt?.id ?? null;
  const engineCustomerCreditLimitRaw: number = customerOpt?.credit_limit ?? 0;
  const engineCreditLimit: number =
    engineCustomerCreditLimitRaw > 0
      ? engineCustomerCreditLimitRaw
      : Number.MAX_SAFE_INTEGER;

  // Build engine tender input lines (method must be CanonicalPaymentMethod).
  // normalizePaymentMethod above already maps inputs to canonical values, and
  // CREDIT method lines are excluded from tenderInputs, so the cast is safe.
  const engineTenders: TenderInputLine[] = tenderInputs.map((t) => ({
    method: t.method as TenderInputLine['method'],
    amount: t.amount,
    referenceNumber: t.reference_number ?? null,
    notes: t.notes ?? null,
  }));

  let recordedPaid: number;
  let changeAmount: number;
  let creditAmount: number;
  let paymentStatus: PaymentStatus;
  let excessTenderedForSettlement = 0;
  let existingAdvanceApplied = 0;

  try {
    const engineResult = calculatePaymentAllocation({
      invoiceTotal: totalAmount,
      tenders: engineTenders,
      customerId: engineCustomerId,
      previousCustomerBalance: customerOpt?.balance ?? 0,
      customerCreditLimit: engineCreditLimit,
    });

    // Map engine allocation results to repo variables.
    recordedPaid    = engineResult.invoiceAllocated > totalAmount
                        ? totalAmount
                        : engineResult.invoiceAllocated;
    changeAmount    = engineResult.changeReturned;
    creditAmount    = engineResult.creditAllocated;
    paymentStatus   = engineResult.paymentStatus;
    existingAdvanceApplied = engineResult.existingAdvanceApplied;
    // Cash excess for debt settlement / advance (cash-only, validated by engine + R-02 guard above).
    // For walk-in customers changeReturned is already set; excessTenderedForSettlement stays 0.
    excessTenderedForSettlement = customerOpt !== null ? cashExcessForSettlement : 0;
  } catch (err) {
    if (err instanceof PaymentDomainError) {
      // Re-throw engine domain errors as SaleRepoError with the same HTTP status
      throw new SaleRepoError(err.message, err.statusCode);
    }
    throw err;
  }

  // Step 8: Enforce credit sale constraint
  if (creditAmount > 0 && customerOpt === null) {
    throw new SaleRepoError(
      'Credit sales require a registered active customer. Walk-in customers cannot make credit purchases.',
      400
    );
  }

  const customerId = customerOpt?.id ?? null;
  const customerNameSnapshot = customerOpt?.name ?? null;
  const customerCreditLimit = customerOpt?.credit_limit ?? 0;

  const now = new Date().toISOString();
  const uid = userId ?? null;

  // Step 9: Validate stock availability for all lines (FOR UPDATE lock)
  // P1 fix: if no stock row exists for (product, branch), fail explicitly — do NOT treat as zero.
  // A missing stock row means inventory was never initialized for this branch; silently proceeding
  // would allow phantom sales with no real stock deduction.
  //
  // DEF-SALE-02 fix: aggregate requested quantities by product_id BEFORE checking stock.
  // Without aggregation, two lines for the same product each pass individually even when their
  // combined quantity exceeds available stock, and Step 13's atomic decrement then crashes
  // the database CHECK(quantity >= 0) constraint with an unhandled 500 error instead of a
  // clean 400 validation response.
  const aggregatedQty = new Map<string, number>();
  for (const line of preparedLines) {
    aggregatedQty.set(line.product_id, (aggregatedQty.get(line.product_id) ?? 0) + line.quantity);
  }

  // Lock and validate each distinct product row exactly once.
  // FINDING-01: Sort product IDs deterministically before acquiring row locks.
  // Without a fixed order, two concurrent transactions acquiring locks in opposite
  // cart-insertion order produce a classic deadlock (PostgreSQL 40P01). Sorting by
  // product ID string guarantees every transaction acquires locks in the same order.
  const sortedProductIds = Array.from(aggregatedQty.keys()).sort();
  for (const productId of sortedProductIds) {
    const totalQtyRequested = aggregatedQty.get(productId)!;
    const matchingLine = preparedLines.find(l => l.product_id === productId)!;
    const stockRow = await client.query(
      'SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2 FOR UPDATE',
      [productId, branchId]
    );

    if (stockRow.rows.length === 0) {
      throw new SaleRepoError(
        `Stock record not found for product '${matchingLine.product_name}' at this branch. ` +
        `Please initialize stock before selling.`,
        400
      );
    }

    const currentStock = Number((stockRow.rows[0] as Record<string, unknown>)?.['quantity'] ?? 0);

    if (currentStock < totalQtyRequested) {
      throw new SaleRepoError(
        `Insufficient stock for product '${matchingLine.product_name}': available ${currentStock}, requested ${totalQtyRequested}`,
        400
      );
    }
  }

  // Step 10: Generate User-Scoped Invoice Number (Requirement 11 & 12)
  const branchCodeRow = await client.query(
    'SELECT code FROM branches WHERE id = $1',
    [branchId]
  );
  const branchCode: string = (branchCodeRow.rows[0] as Record<string, unknown>)?.['code'] as string ?? 'MAIN';

  // Ensure user_invoice_counters table exists
  await client.query(`
    CREATE TABLE IF NOT EXISTS user_invoice_counters (
      branch_id UUID NOT NULL,
      user_id UUID NOT NULL,
      period_yyyymm VARCHAR(10) NOT NULL,
      next_value BIGINT NOT NULL DEFAULT 1,
      PRIMARY KEY (branch_id, user_id, period_yyyymm)
    )
  `);

  const effectiveUserId = userId || '00000000-0000-0000-0000-000000000001';
  
  // Resolve User Short Code (e.g. U01, U17)
  let userCode = 'U01';
  if (userId && userId !== '00000000-0000-0000-0000-000000000001') {
    try {
      const userRow = await client.query(
        'SELECT username FROM users WHERE id = $1',
        [userId]
      );
      if (userRow.rows.length > 0) {
        const shortHex = userId.replace(/-/g, '').slice(-2).toUpperCase();
        userCode = `U${shortHex}`;
      }
    } catch {
      const shortHex = userId.replace(/-/g, '').slice(-2).toUpperCase();
      userCode = `U${shortHex}`;
    }
  }

  const periodYYYYMM = getPeriodYYYYMM();

  const seqRow = await client.query(
    `INSERT INTO user_invoice_counters (branch_id, user_id, period_yyyymm, next_value)
     VALUES ($1, $2, $3, 2)
     ON CONFLICT (branch_id, user_id, period_yyyymm)
     DO UPDATE SET next_value = user_invoice_counters.next_value + 1
     RETURNING next_value - 1`,
    [branchId, effectiveUserId, periodYYYYMM]
  );
  const seqRowData = seqRow.rows[0] as Record<string, unknown>;
  const seqValue = Number(Object.values(seqRowData)[0]);
  const invoiceNumber = `${branchCode}-${userCode}-${periodYYYYMM}-${String(seqValue).padStart(6, '0')}`;

  const saleId =
    saleIdOverride?.trim()
      ? saleIdOverride.trim()
      : uuidv4();

  // Step 11: Handle Customer Advance, Credit & Ledger Entry / Excess Settlement
  let customerBalanceAfter: number | null = null;
  if (customerId && (existingAdvanceApplied > 0 || creditAmount > 0 || excessTenderedForSettlement > 0)) {
    const cid = customerId;
    let currentOutstanding = customerOpt?.balance ?? 0;

    // 11a: Automatically apply available customer advance
    if (existingAdvanceApplied > 0) {
      const balanceAfterAdvance = currentOutstanding + existingAdvanceApplied;
      customerBalanceAfter = balanceAfterAdvance;
      currentOutstanding = balanceAfterAdvance;
      const advLedgerId = uuidv4();
      const advDesc = `Customer advance applied to Invoice ${invoiceNumber}`;
      await client.query(
        `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
        [advLedgerId, cid, saleId, invoiceNumber, existingAdvanceApplied, balanceAfterAdvance, advDesc, uid, now]
      );
    }

    // 11b: Record credit sale if invoice not fully paid
    if (creditAmount > 0) {
      if (customerCreditLimit > 0) {
        const potentialOutstanding = currentOutstanding + creditAmount;
        if (potentialOutstanding > customerCreditLimit) {
          throw new SaleRepoError(
            `Credit limit exceeded: current outstanding Rs ${currentOutstanding}, new credit Rs ${creditAmount}, credit limit Rs ${customerCreditLimit}`,
            400
          );
        }
      }
      const newBalance = currentOutstanding + creditAmount;
      customerBalanceAfter = newBalance;

      if (paymentStatus === 'PARTIALLY_PAID' && recordedPaid > 0) {
        // Gross double-entry posting for partial payments so customer & admin see
        // both the full invoice debit and the immediate partial payment credit.
        const grossAmount = creditAmount + recordedPaid;
        const balanceAfterSale = currentOutstanding + grossAmount;
        const saleLedgerId = uuidv4();
        const payLedgerId = uuidv4();
        const payTimestamp = new Date(Date.parse(now) + 1).toISOString();

        await client.query(
          `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
           VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
          [saleLedgerId, cid, saleId, invoiceNumber, grossAmount, balanceAfterSale, `Sale ${invoiceNumber}`, uid, now]
        );

        // Phase B (GAP-2): Post one individual PAYMENT credit per payment leg for full traceability
        let runningBal = balanceAfterSale;
        let remainingToCredit = recordedPaid;
        let legIdx = 0;
        for (const tender of tenderInputs) {
          if (remainingToCredit <= 0) break;
          const legAmt = Math.min(tender.amount, remainingToCredit);
          if (legAmt <= 0) continue;
          legIdx += 1;
          runningBal = runningBal - legAmt;
          remainingToCredit -= legAmt;
          const legTs = new Date(Date.parse(now) + legIdx).toISOString();
          const legDesc = tender.reference_number
            ? `Payment on Sale ${invoiceNumber} (${tender.method} - ${tender.reference_number})`
            : `Payment on Sale ${invoiceNumber} (${tender.method})`;
          await client.query(
            `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
             VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
            [uuidv4(), cid, saleId, invoiceNumber, legAmt, runningBal, legDesc, uid, legTs]
          );
        }
        if (remainingToCredit > 0) {
          runningBal = runningBal - remainingToCredit;
          await client.query(
            `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
             VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
            [payLedgerId, cid, saleId, invoiceNumber, remainingToCredit, runningBal, `Partial Payment on Sale ${invoiceNumber}`, uid, payTimestamp]
          );
        }
      } else {
        const ledgerId = uuidv4();
        const desc = `Credit Sale ${invoiceNumber}`;

        await client.query(
          `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
           VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
          [ledgerId, cid, saleId, invoiceNumber, creditAmount, newBalance, desc, uid, now]
        );
      }
    } else if (excessTenderedForSettlement > 0) {
    // Phase 3 — Policy 1.2: Split cash excess tendered into two separate ledger entries:
    //   1. PAYMENT: settles as much existing debt as possible (never below zero).
    //   2. PAYMENT (advance): any remaining cash excess becomes a negative-balance advance.
    //
    // R-01 fix: Use entry_type = 'PAYMENT' for BOTH entries (not 'CUSTOMER_ADVANCE').
    // The database CHECK constraint (migration 040) only permits:
    //   ('SALE', 'PAYMENT', 'ADJUSTMENT', 'RETURN', 'OPENING_BALANCE')
    // 'CUSTOMER_ADVANCE' is NOT a valid entry_type. The established convention
    // (confirmed by migration 027 comment) represents advances as PAYMENT entries
    // with negative balance_after, distinguished by their description field.
    //
    // R-02 fix: excessTenderedForSettlement is now cash-only (computed in Step 7).
    // 'Payment received (CASH)' label removed from desc1 — method is in the tender record.
      //
    // Owner example: prior debt Rs 10,000 + invoice Rs 5,000 + cash Rs 18,000
    //   excessTenderedForSettlement = 18,000 - 5,000 = 13,000  (cash-only)
    //   debtSettled    = min(13,000, max(10,000, 0)) = 10,000  → PAYMENT entry  → balance 0
    //   advanceCreated = 13,000 - 10,000 = 3,000               → PAYMENT entry  → balance -3,000
    //
    // If customer has NO prior debt (currentOutstanding <= 0):
    //   debtSettled = 0, advanceCreated = full excess → one PAYMENT (advance) entry.
    const debtSettled    = Math.min(excessTenderedForSettlement, Math.max(currentOutstanding, 0));
    const advanceCreated = excessTenderedForSettlement - debtSettled;
    const baseInvoiceAmt = Math.max(totalAmount - existingAdvanceApplied, 0);
    const payTs1 = new Date(Date.parse(now) + 1).toISOString();
    const payTs2 = new Date(Date.parse(now) + 2).toISOString();

    if (baseInvoiceAmt > 0) {
      const balanceAfterSale = currentOutstanding + baseInvoiceAmt;
      await client.query(
        `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
        [uuidv4(), cid, saleId, invoiceNumber, baseInvoiceAmt, balanceAfterSale, `Sale ${invoiceNumber}`, uid, now]
      );
    }

    const totalSettlementPayment = baseInvoiceAmt + debtSettled;
    if (totalSettlementPayment > 0) {
      const balanceAfterSettlement = currentOutstanding - debtSettled;
      const ledgerId1 = uuidv4();
      const desc1 = debtSettled > 0
        ? `Payment received - Sale & Debt settlement (${invoiceNumber})`
        : `Payment received on Sale ${invoiceNumber}`;
      await client.query(
        `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
        [ledgerId1, cid, saleId, invoiceNumber, totalSettlementPayment, balanceAfterSettlement, desc1, uid, payTs1]
      );
      customerBalanceAfter = balanceAfterSettlement;
    }

    if (advanceCreated > 0) {
      const balanceBeforeAdvance = debtSettled > 0 ? currentOutstanding - debtSettled : currentOutstanding;
      const balanceAfterAdvance  = balanceBeforeAdvance - advanceCreated;
      const ledgerId2 = uuidv4();
      // R-01 fix: 'PAYMENT' (not 'CUSTOMER_ADVANCE') — see comment block above.
      const desc2 = `Customer advance received with Invoice ${invoiceNumber}`;
      await client.query(
        `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
         VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
        [ledgerId2, cid, saleId, invoiceNumber, advanceCreated, balanceAfterAdvance, desc2, uid, payTs2]
      );
        customerBalanceAfter = balanceAfterAdvance;
      }

      if (debtSettled === 0 && advanceCreated === 0) {
        // excessTenderedForSettlement was 0 — should not reach here, but guard defensively.
        customerBalanceAfter = currentOutstanding;
      }
    }
  } else if (
    customerId &&
    totalAmount > 0 &&
    creditAmount === 0 &&
    existingAdvanceApplied === 0 &&
    excessTenderedForSettlement === 0 &&
    recordedPaid > 0
  ) {
    // CL-1: Gross double-entry for fully-paid CASH/digital registered-customer sales.
    // Both legs share the exact transaction timestamp `now` (ordered deterministically by
    // (created_at, reference_id, entry_type) in getCustomerStatement) and commit atomically
    // inside the same sale transaction. Uses `recordedPaid` (invoice-allocated, excluding change).
    const cid = customerId;
    const currentOutstanding = customerOpt?.balance ?? 0;
    const balanceAfterSale = currentOutstanding + totalAmount;
    const balanceAfterPayment = balanceAfterSale - recordedPaid;

    await client.query(
      `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
      [uuidv4(), cid, saleId, invoiceNumber, totalAmount, balanceAfterSale, `Sale ${invoiceNumber}`, uid, now]
    );
    await client.query(
      `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
      [uuidv4(), cid, saleId, invoiceNumber, recordedPaid, balanceAfterPayment, `Payment received on Sale ${invoiceNumber}`, uid, now]
    );
    customerBalanceAfter = balanceAfterPayment;
  }

  // Step 12: Insert Sale Header
  await client.query(
    `INSERT INTO sales (
       id, invoice_number, branch_id, customer_id, customer_name_snapshot,
       subtotal, discount, tax_amount, total_amount, paid_amount, change_amount,
       payment_status, sale_status, performed_by, notes, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      saleId, invoiceNumber, branchId, customerId, customerNameSnapshot,
      subtotal, invoiceDiscount, 0, totalAmount, recordedPaid, changeAmount,
      paymentStatus, 'COMPLETED', uid, dto.notes ?? null, now, now,
    ]
  );

  const sale: Sale = {
    id: saleId,
    invoice_number: invoiceNumber,
    branch_id: branchId,
    customer_id: customerId,
    customer_name_snapshot: customerNameSnapshot,
    subtotal,
    discount: invoiceDiscount,
    tax_amount: 0,
    total_amount: totalAmount,
    paid_amount: recordedPaid,
    change_amount: changeAmount,
    payment_status: paymentStatus,
    sale_status: 'COMPLETED',
    performed_by: uid,
    notes: dto.notes ?? null,
    created_at: now,
    updated_at: now,
  };

  // Step 13: Insert Sale Lines & Deduct Stock
  const insertedLines: SaleLine[] = [];

  for (const line of preparedLines) {
    const lineId = uuidv4();

    await client.query(
      `INSERT INTO sale_lines (
         id, sale_id, product_id, product_name_snapshot, sku_snapshot,
         unit_price, cost_price_snapshot, quantity, discount, line_total, created_at,
         product_type_code_snapshot, accessory_category_id_snapshot, accessory_category_name_snapshot
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [lineId, saleId, line.product_id, line.product_name, line.sku,
       line.unit_price, line.cost_price, line.quantity, line.discount, line.line_total, now,
       line.product_type_code_snapshot, line.accessory_category_id_snapshot, line.accessory_category_name_snapshot]
    );

    // P1 fix: Use atomic relative UPDATE (quantity = quantity - $1) instead of read-then-write.
    // This eliminates the race condition where a second concurrent sale could read the same
    // pre-deduction quantity and both succeed. RETURNING gives us the before/after for movement record.
    const stockUpdateRes = await client.query(
      `UPDATE stock
         SET quantity = quantity - $1, updated_at = $2
         WHERE product_id = $3 AND branch_id = $4
         RETURNING (quantity + $1) AS previous_stock, quantity AS new_stock`,
      [line.quantity, now, line.product_id, branchId]
    );

    if (stockUpdateRes.rowCount === 0) {
      // Should not happen since Step 9 already checked, but guard against TOCTOU
      throw new SaleRepoError(
        `Stock deduction failed for product '${line.product_name}': row disappeared unexpectedly`,
        500
      );
    }

    const stockUpdateRow = stockUpdateRes.rows[0] as Record<string, unknown>;
    const currentStock = Number(stockUpdateRow['previous_stock'] ?? 0);
    const newStock = Number(stockUpdateRow['new_stock'] ?? 0);

    const movementId = uuidv4();
    const reason = `Sale Checkout ${invoiceNumber}`;

    await client.query(
      `INSERT INTO stock_movements (id, product_id, branch_id, movement_type, quantity, previous_stock, resulting_stock, reason, performed_by, reference_id, created_at)
       VALUES ($1, $2, $3, 'OUT', $4, $5, $6, $7, $8, $9, $10)`,
      [movementId, line.product_id, branchId, line.quantity, currentStock, newStock, reason, uid, saleId, now]
    );

    insertedLines.push({
      id: lineId,
      sale_id: saleId,
      product_id: line.product_id,
      product_name_snapshot: line.product_name,
      sku_snapshot: line.sku,
      unit_price: line.unit_price,
      cost_price_snapshot: line.cost_price,
      quantity: line.quantity,
      discount: line.discount,
      line_total: line.line_total,
      created_at: now,
    });
  }

  // Step 14: Insert Sale Payments (Clamped to total_amount)
  const salePayments: SalePayment[] = [];
  let remainingAllocation = totalAmount;

  if (existingAdvanceApplied > 0) {
    const advPaymentId = uuidv4();
    await client.query(
      `INSERT INTO sale_payments (id, sale_id, amount, payment_method, reference_number, notes, created_at, account_id)
       VALUES ($1, $2, $3, 'OTHER', $4, $5, $6, NULL)`,
      [advPaymentId, saleId, existingAdvanceApplied, invoiceNumber, `Customer Advance Applied: Rs ${existingAdvanceApplied}`, now]
    );
    salePayments.push({
      id: advPaymentId,
      sale_id: saleId,
      amount: existingAdvanceApplied,
      payment_method: 'OTHER',
      reference_number: invoiceNumber,
      notes: `Customer Advance Applied: Rs ${existingAdvanceApplied}`,
      created_at: now,
      account_id: null, // advance-applied: no digital account
    });
    remainingAllocation -= existingAdvanceApplied;
  }

  for (const tender of tenderInputs) {
    if (remainingAllocation <= 0) break;
    if (remainingAllocation === 0) break;
    const allocated = Math.min(tender.amount, remainingAllocation);
    if (allocated > 0) {
      const paymentId = uuidv4();
      await client.query(
        `INSERT INTO sale_payments (id, sale_id, amount, payment_method, reference_number, notes, created_at, account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [paymentId, saleId, allocated, tender.method, tender.reference_number, tender.notes, now, tender.account_id ?? null]
      );
      salePayments.push({
        id: paymentId,
        sale_id: saleId,
        amount: allocated,
        payment_method: tender.method,
        reference_number: tender.reference_number,
        notes: tender.notes,
        created_at: now,
        account_id: tender.account_id ?? null,
      });
      remainingAllocation -= allocated;
    }
  }

  // Step 15: Record Cash Movement for CASH portion
  // F-07 Fix: Reject the entire sale if a CASH payment is tendered but no cash session is open.
  // Previously openSessionId was silently set to null, creating orphaned cash_movements rows
  // that could never be reconciled against a cash session.
  const allocatedCash = salePayments
    .filter((p) => p.payment_method === 'CASH')
    .reduce((sum, p) => sum + p.amount, 0);

  // R-02 fix: Cash movement must include genuine cash excess (customer advance),
  // but must NEVER include digital tender allocated to the invoice.
  // After R-02 fix, excessTenderedForSettlement is strictly cash-only, so:
  //   totalCashMovement = allocatedCash + excessTenderedForSettlement
  //   = (cash portion of invoice) + (genuine cash advance)
  //   = total physical cash received and retained by the drawer.
  //
  // Guard: also trigger when allocatedCash = 0 but cash excess exists
  // (edge case: invoice fully covered by digital, but customer also tendered cash advance).
  if (allocatedCash > 0 || excessTenderedForSettlement > 0) {
    const openSessionRow = await client.query(
      "SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' LIMIT 1",
      [branchId]
    );
    const openSessionId: string | null = ((openSessionRow.rows[0] as Record<string, unknown>)?.['id'] as string) ?? null;

    // Enforce: a CASH payment or cash advance requires an open cash session.
    // Without one, the cash movement cannot be tied to a session for reconciliation.
    if (!openSessionId) {
      throw new SaleRepoError(
        'No open cash session found for this branch. Please open a cash session before accepting cash payments.',
        400
      );
    }

    const cashMvId = uuidv4();
    const totalCashMovement = allocatedCash + excessTenderedForSettlement;
    const desc = excessTenderedForSettlement > 0
      ? `Retail Sale Payment & Customer Settlement ${invoiceNumber}`
      : `Retail Sale Payment ${invoiceNumber}`;

    await client.query(
      `INSERT INTO cash_movements (id, session_id, branch_id, movement_type, direction, amount, reference_id, reference_number, payment_method, description, performed_by, created_at)
       VALUES ($1, $2, $3, 'SALE_PAYMENT', 'IN', $4, $5, $6, 'CASH', $7, $8, $9)`,
      [cashMvId, openSessionId, branchId, totalCashMovement, saleId, invoiceNumber, desc, uid, now]
    );
  }

  // Step 15b (GAP-1): Record Digital Account Ledger Entries (POS_INFLOW, IN) for each digital payment leg
  const digitalMethods = new Set(['EASYPAISA', 'JAZZCASH', 'BANK_TRANSFER', 'BANK']);
  const digitalLegs = salePayments.filter((p) => digitalMethods.has(String(p.payment_method).toUpperCase()) && p.amount > 0);
  if (digitalLegs.length > 0) {
    const branchOrgRes = await client.query<{ organization_id: string }>(
      `SELECT organization_id FROM branches WHERE id = $1`,
      [branchId]
    );
    const branchOrgId = branchOrgRes.rows[0]?.organization_id ?? null;

    for (const leg of digitalLegs) {
      const acctId = leg.account_id?.trim();
      if (!acctId) {
        throw new SaleRepoError(
          `A valid business account (account_id) is required for ${leg.payment_method} POS payments.`,
          400
        );
      }
      const acctRes = await client.query<{ id: string; organization_id: string; is_active: boolean }>(
        `SELECT id, organization_id, is_active FROM business_accounts WHERE id = $1 FOR UPDATE`,
        [acctId]
      );
      if (!acctRes.rowCount || acctRes.rowCount === 0) {
        throw new SaleRepoError('Selected business account not found', 404);
      }
      const acct = acctRes.rows[0]!;
      if (!acct.is_active) {
        throw new SaleRepoError('Selected business account is inactive', 400);
      }
      if (branchOrgId && acct.organization_id !== branchOrgId) {
        throw new SaleRepoError('Selected business account belongs to a different organization', 403);
      }
      const acctBalRes = await client.query<{ balance: string }>(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::BIGINT AS balance
         FROM account_ledger_entries WHERE account_id = $1`,
        [acct.id]
      );
      const acctBalAfter = Number(acctBalRes.rows[0]?.balance ?? 0) + leg.amount;
      await client.query(
        `INSERT INTO account_ledger_entries
           (organization_id, account_id, branch_id, entry_type, direction,
            amount, balance_after, reference_type, reference_number, description, performed_by)
         VALUES ($1, $2, $3, 'POS_INFLOW', 'IN', $4, $5, 'SALE_PAYMENT', $6, $7, $8)`,
        [
          acct.organization_id,
          acct.id,
          branchId,
          leg.amount,
          acctBalAfter,
          invoiceNumber,
          `POS Sale Payment ${invoiceNumber} (${leg.payment_method})`,
          uid,
        ]
      );
    }
  }

  const finalCreditAmount = Math.max(sale.total_amount - sale.paid_amount, 0);

  return {
    sale,
    lines: insertedLines,
    payments: salePayments,
    credit_amount: finalCreditAmount,
    customer_balance_after: customerBalanceAfter,
    cogs: 0,
    gross_profit: 0,
    gross_margin: 0,
  };
}

// ─── Public Repository Functions ──────────────────────────────────────────────

// ─── Idempotency Helpers ─────────────────────────────────────────────────────

/**
 * Builds a canonical SHA-256 hash of the financially meaningful fields.
 * Fields are sorted deterministically so key order cannot affect the hash.
 * Non-semantic fields (notes, terminal_id, idempotency_key itself) are excluded.
 */
function computePayloadHash(dto: CompleteSaleDto): string {
  const canonical = {
    branch_id: dto.branch_id ?? null,
    customer_id: dto.customer_id ?? null,
    discount: dto.discount ?? 0,
    items: [...(dto.items ?? [])]
      .sort((a, b) => a.product_id < b.product_id ? -1 : a.product_id > b.product_id ? 1 : 0)
      .map(i => ({
        product_id: i.product_id,
        quantity: i.quantity,
        unit_price: i.unit_price ?? i.price ?? null,
        discount: i.discount ?? 0,
      })),
    payments: dto.payments
      ? [...dto.payments]
          .sort((a, b) => a.method < b.method ? -1 : a.method > b.method ? 1 : 0)
          .map(p => ({ method: p.method, amount: p.amount }))
      : null,
    paid_amount: dto.paid_amount ?? null,
    payment_method: dto.payment_method ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Computes deterministic 32-bit signed integer pair for PostgreSQL pg_advisory_xact_lock.
 * Scoped to branch_id and idempotency_key to ensure branch isolation.
 */
function computeAdvisoryLockKeys(branchId: string, idempotencyKey: string): [number, number] {
  const hash = createHash('sha256').update(`${branchId}:${idempotencyKey}`).digest();
  const k1 = hash.readInt32BE(0);
  const k2 = hash.readInt32BE(4);
  return [k1, k2];
}

/**
 * P0 Atomic Idempotency: completeSale() wraps completeSaleTx() in a BEGIN/COMMIT block
 * with a transaction-level PostgreSQL advisory lock and atomic re-check.
 *
 * Concurrency guarantees:
 *   1. pg_advisory_xact_lock(k1, k2) serializes concurrent requests with the same (branch_id, key).
 *   2. Only the first transaction proceeds to execute completeSaleTx().
 *   3. Any concurrent identical request blocks on the advisory lock. Once unblocked,
 *      it re-queries sale_idempotency_keys, finds the committed winner's row, verifies
 *      the payload hash, issues ROLLBACK (performing zero financial side effects),
 *      and returns the original committed sale result.
 *   4. A mismatched payload with the same key is rejected with HTTP 409 Conflict.
 *   5. If a winning transaction fails, it rolls back, releasing the lock without writing
 *      an idempotency row, allowing the waiting request to execute safely.
 *   6. Fail-closed: if the sale_idempotency_keys table is missing (migration 033 unapplied),
 *      it raises a 500 error and aborts checkout immediately.
 */
export async function completeSale(
  pool: Pool,
  dto: CompleteSaleDto,
  userId: string | null,
  identityBranchId?: string | null,
  callerIsAdmin?: boolean,
  options?: SaleDomainOptions
): Promise<SaleResultDto> {
  const rawIdempotencyKey = dto.idempotency_key?.trim() ?? null;

  // Resolve the branch ID for lookup and lock scoping
  let lookupBranchId: string | null = null;
  if (!callerIsAdmin && identityBranchId?.trim()) {
    lookupBranchId = identityBranchId.trim();
  } else if (dto.branch_id?.trim()) {
    lookupBranchId = dto.branch_id.trim();
  } else if (identityBranchId?.trim()) {
    lookupBranchId = identityBranchId.trim();
  }

  // ── Fast-path (read-only): if already committed, return cached sale immediately.
  // This avoids acquiring a client or holding a transaction if the key was already processed.
  if (rawIdempotencyKey && lookupBranchId) {
    let existingRow: Record<string, unknown> | null = null;
    try {
      const existing = await pool.query(
        'SELECT sale_id, payload_hash FROM sale_idempotency_keys WHERE idempotency_key = $1 AND branch_id = $2',
        [rawIdempotencyKey, lookupBranchId]
      );
      if (existing.rows.length > 0) {
        existingRow = existing.rows[0] as Record<string, unknown>;
      }
    } catch (lookupErr: unknown) {
      const msg = (lookupErr as Error).message || String(lookupErr);
      if (
        msg.includes('sale_idempotency_keys') ||
        msg.includes('does not exist') ||
        msg.includes('relation') ||
        (lookupErr as { code?: string }).code === '42P01'
      ) {
        console.error('[sale.repo] sale_idempotency_keys table missing — idempotency schema not applied. Failing closed.');
        throw new SaleRepoError(
          'Sale service is temporarily unavailable: required idempotency schema has not been applied. Contact your system administrator.',
          500
        );
      }
      throw lookupErr;
    }

    if (existingRow) {
      const storedHash = existingRow['payload_hash'] as string | null;
      const incomingHash = computePayloadHash(dto);

      if (storedHash !== null && storedHash !== incomingHash) {
        throw new SaleRepoError(
          `Idempotency key '${rawIdempotencyKey}' was already used for a different payload. ` +
          'Submit a new request with a unique idempotency key.',
          409
        );
      }

      const existingSaleId = existingRow['sale_id'] as string;
      const originalSale = await getSaleById(pool, existingSaleId);
      if (originalSale) {
        const originalLines = await getSaleLines(pool, existingSaleId);
        const originalPayments = await getSalePayments(pool, existingSaleId);
        const creditAmt = Math.max(originalSale.total_amount - originalSale.paid_amount, 0);
        return {
          sale: originalSale,
          lines: originalLines,
          payments: originalPayments,
          credit_amount: creditAmt,
          customer_balance_after: null,
          cogs: 0,
          gross_profit: 0,
          gross_margin: 0,
        };
      }
    }
  }

  // ── Atomic checkout transaction with advisory lock and re-check
  let client: PoolClient | null = null;
  let result: SaleResultDto;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    // P0: Acquire exclusive transaction-level advisory lock on (branch_id, idempotency_key)
    // BEFORE executing completeSaleTx. If a concurrent identical request is running,
    // this client blocks until the in-flight transaction completes.
    if (rawIdempotencyKey && lookupBranchId) {
      const [k1, k2] = computeAdvisoryLockKeys(lookupBranchId, rawIdempotencyKey);
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

      // Under the exclusive lock, re-check whether another transaction committed while we waited.
      const recheck = await client.query(
        'SELECT sale_id, payload_hash FROM sale_idempotency_keys WHERE idempotency_key = $1 AND branch_id = $2',
        [rawIdempotencyKey, lookupBranchId]
      );

      if (recheck.rows.length > 0) {
        // A concurrent transaction committed while we were waiting!
        const row = recheck.rows[0] as Record<string, unknown>;
        const storedHash = row['payload_hash'] as string | null;
        const incomingHash = computePayloadHash(dto);

        // Roll back this transaction immediately — NO sale is created, NO stock deducted.
        await client.query('ROLLBACK');

        if (storedHash !== null && storedHash !== incomingHash) {
          throw new SaleRepoError(
            `Idempotency key '${rawIdempotencyKey}' was already used for a different payload. ` +
            'Submit a new request with a unique idempotency key.',
            409
          );
        }

        const existingSaleId = row['sale_id'] as string;
        const originalSale = await getSaleById(pool, existingSaleId);
        if (originalSale) {
          const originalLines = await getSaleLines(pool, existingSaleId);
          const originalPayments = await getSalePayments(pool, existingSaleId);
          const creditAmt = Math.max(originalSale.total_amount - originalSale.paid_amount, 0);
          return {
            sale: originalSale,
            lines: originalLines,
            payments: originalPayments,
            credit_amount: creditAmt,
            customer_balance_after: null,
            cogs: 0,
            gross_profit: 0,
            gross_margin: 0,
          };
        }
      }
    }

    // Only the winning transaction executes completeSaleTx() — writes sale, decrements stock, etc.
    result = await completeSaleTx(client, dto, userId, null, identityBranchId, callerIsAdmin, options);

    // Step 16: Durable change_log record + pg_notify atomic with sale transaction
    const targetBranchId = result.sale.branch_id;
    try {
      const orgRow = await client.query<{ organization_id: string }>(
        'SELECT organization_id FROM branches WHERE id = $1',
        [targetBranchId]
      );
      const orgId = orgRow.rows[0]?.organization_id;
      if (orgId) {
        await writeChangeLogEntry(client, {
          organizationId: orgId,
          branchId: targetBranchId,
          eventType: 'SALE_CREATED',
          entityType: 'sale',
          entityId: result.sale.id,
          payloadStr: JSON.stringify({ sale_id: result.sale.id, branch_id: targetBranchId }),
        });
      }
    } catch (logErr) {
      console.error('[sale.repo] Failed to write atomic change_log entry for sale:', logErr);
    }

    // Step 17: Persist idempotency key atomically within the sale transaction
    if (rawIdempotencyKey && lookupBranchId) {
      const payloadHash = computePayloadHash(dto);
      await client.query(
        `INSERT INTO sale_idempotency_keys (idempotency_key, branch_id, sale_id, payload_hash, created_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (idempotency_key, branch_id) DO NOTHING`,
        [rawIdempotencyKey, lookupBranchId, result.sale.id, payloadHash]
      );
    }

    await client.query('COMMIT');
  } catch (err: unknown) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Non-fatal: rollback may fail if client connection was aborted
      }
    }

    const msg = (err as Error).message || String(err);
    if (
      msg.includes('sale_idempotency_keys') ||
      (msg.includes('relation') && msg.includes('does not exist')) ||
      (err as { code?: string }).code === '42P01'
    ) {
      console.error('[sale.repo] sale_idempotency_keys table missing — idempotency schema not applied. Failing closed.', err);
      throw new SaleRepoError(
        'Sale service is temporarily unavailable: required idempotency schema has not been applied. Contact your system administrator.',
        500
      );
    }

    throw err;
  } finally {
    if (client) {
      client.release();
    }
  }

  return result;
}

export async function getSaleById(pool: Pool, id: string): Promise<Sale | null> {
  const sql = `SELECT s.id, s.invoice_number, s.branch_id, s.customer_id, s.customer_name_snapshot,
                      s.subtotal, s.discount, s.tax_amount, s.total_amount, s.paid_amount, s.change_amount,
                      s.payment_status, s.sale_status, s.performed_by, s.notes, s.created_at, s.updated_at,
                      COALESCE(u.name, u.username) AS cashier_name
               FROM sales s
               LEFT JOIN users u ON u.id = s.performed_by
               WHERE s.id = $1`;
  const result = await pool.query(sql, [id]);
  if (result.rows.length === 0) return null;
  return mapSaleRow(result.rows[0] as Record<string, unknown>);
}

export async function getSaleByInvoice(
  pool: Pool,
  invoiceNumber: string,
  branchId?: string | null
): Promise<Sale | null> {
  const cleaned = invoiceNumber.trim().replace(/^\*+\s*|\s*\*+$/g, '').trim();
  if (!cleaned) return null;

  const baseSelect = `SELECT s.id, s.invoice_number, s.branch_id, s.customer_id, s.customer_name_snapshot,
                      s.subtotal, s.discount, s.tax_amount, s.total_amount, s.paid_amount, s.change_amount,
                      s.payment_status, s.sale_status, s.performed_by, s.notes, s.created_at, s.updated_at,
                      COALESCE(u.name, u.username) AS cashier_name
               FROM sales s
               LEFT JOIN users u ON u.id = s.performed_by`;

  // 1. Exact invoice_number match (case-insensitive) across all dates
  const exactRes = await pool.query(
    `${baseSelect} WHERE UPPER(s.invoice_number) = UPPER($1) LIMIT 1`,
    [cleaned]
  );
  if (exactRes.rows.length > 0) {
    return mapSaleRow(exactRes.rows[0] as Record<string, unknown>);
  }

  // 2. Numeric suffix match (e.g. 6-digit 80mm receipt barcode "000161" -> "...-000161")
  // Scoped to caller's branch when provided; rejects ambiguous suffixes with HTTP 409.
  if (/^\d{1,12}$/.test(cleaned)) {
    const padded = cleaned.padStart(6, '0');
    const params: unknown[] = [`%-${padded}`];
    let suffixSql = `${baseSelect} WHERE s.invoice_number LIKE $1`;
    if (branchId) {
      suffixSql += ` AND s.branch_id = $2`;
      params.push(branchId);
    }
    suffixSql += ` ORDER BY s.created_at DESC LIMIT 2`;

    const suffixRes = await pool.query(suffixSql, params);
    if (suffixRes.rows.length > 1) {
      throw new SaleRepoError(
        `Ambiguous invoice barcode suffix '${cleaned}'. Please enter the full invoice number.`,
        409
      );
    }
    if (suffixRes.rows.length === 1) {
      return mapSaleRow(suffixRes.rows[0] as Record<string, unknown>);
    }
  }

  return null;
}

export async function getSaleLines(pool: Pool, saleId: string): Promise<SaleLine[]> {
  const caps = await getSchemaCaps(pool);
  const sql = `
    SELECT sl.id, sl.sale_id, sl.product_id, sl.product_name_snapshot, sl.sku_snapshot,
           sl.unit_price, sl.cost_price_snapshot, sl.quantity, sl.discount, sl.line_total, sl.created_at,
           b.name AS brand_name,
           cmp.name AS company_name,
           q.name AS quality_name,
           c.name AS color_name,
           cat.name AS category_name
    FROM sale_lines sl
    LEFT JOIN products p ON sl.product_id = p.id
    LEFT JOIN brands b ON p.brand_id = b.id
    LEFT JOIN companies cmp ON p.company_id = cmp.id
    LEFT JOIN qualities q ON p.quality_id = q.id
    LEFT JOIN colors c ON p.color_id = c.id
    LEFT JOIN ${caps.catTable} cat ON p.${caps.catCol} = cat.id
    WHERE sl.sale_id = $1
    ORDER BY sl.created_at ASC, sl.id ASC
  `;
  const result = await pool.query(sql, [saleId]);
  const productLines: SaleLine[] = result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    const categoryName = (r['category_name'] as string | null) || '';
    const qualityName = (r['quality_name'] as string | null) || '';
    const colorName = (r['color_name'] as string | null) || '';
    const brandName = (r['brand_name'] as string | null) || '';
    const companyName = (r['company_name'] as string | null) || '';

    const specParts = [categoryName, qualityName, colorName, brandName, companyName].filter(
      (p) => p && p.trim().length > 0
    );
    const specs = specParts.length > 0 ? specParts.join(' • ') : undefined;

    return {
      id: r['id'] as string,
      sale_id: r['sale_id'] as string,
      product_id: r['product_id'] as string,
      product_name_snapshot: r['product_name_snapshot'] as string,
      sku_snapshot: r['sku_snapshot'] as string,
      unit_price: Number(r['unit_price']),
      cost_price_snapshot: Number(r['cost_price_snapshot']),
      quantity: Number(r['quantity']),
      discount: Number(r['discount']),
      line_total: Number(r['line_total']),
      created_at: r['created_at'] as string,
      line_type: 'PRODUCT',
      specs,
    };
  });

  // Query mobile_sale_items to seamlessly retrieve serialized mobile lines if present
  try {
    const mobileSql = `
      SELECT msi.id, msi.sale_id, msi.device_id, msi.brand_snapshot, msi.model_snapshot,
             msi.imei1_snapshot, msi.imei2_snapshot, msi.cost_price_snapshot, msi.sale_price,
             msi.created_at, md.storage, md.ram, md.color, md.condition, md.pta_status
      FROM mobile_sale_items msi
      LEFT JOIN mobile_devices md ON md.id = msi.device_id
      WHERE msi.sale_id = $1
      ORDER BY msi.created_at ASC, msi.id ASC
    `;
    const mobileResult = await pool.query(mobileSql, [saleId]);
    for (const row of mobileResult.rows) {
      const r = row as Record<string, unknown>;
      const brand = (r['brand_snapshot'] as string) || '';
      const model = (r['model_snapshot'] as string) || '';
      const storage = (r['storage'] as string | null) || '';
      const ram = (r['ram'] as string | null) || '';
      const color = (r['color'] as string | null) || '';
      const condition = (r['condition'] as string | null) || '';
      const ptaStatus = (r['pta_status'] as string | null) || '';

      const specParts = [storage, ram, color, condition, ptaStatus].filter((p) => p && p.trim().length > 0);
      const specs = specParts.length > 0 ? specParts.join(' • ') : undefined;
      const imei1 = (r['imei1_snapshot'] as string) || '';
      const imei2 = (r['imei2_snapshot'] as string | null) || null;

      productLines.push({
        id: r['id'] as string,
        sale_id: r['sale_id'] as string,
        product_id: r['device_id'] as string,
        product_name_snapshot: `${brand} ${model}`.trim() || 'Mobile Handset',
        sku_snapshot: imei1 || 'MOBILE',
        unit_price: Number(r['sale_price']),
        cost_price_snapshot: Number(r['cost_price_snapshot']),
        quantity: 1,
        discount: 0,
        line_total: Number(r['sale_price']),
        created_at: r['created_at'] as string,
        line_type: 'MOBILE',
        device_id: r['device_id'] as string,
        imei1,
        imei2,
        specs,
      });
    }
  } catch (_mobileQueryErr) {
    // If mobile_sale_items table does not exist or fails, return productLines without throwing
  }

  return productLines;
}

export async function getSalePayments(pool: Pool, saleId: string): Promise<SalePayment[]> {
  const sql = `SELECT id, sale_id, amount, payment_method, reference_number, notes, created_at, account_id
               FROM sale_payments WHERE sale_id = $1 ORDER BY created_at ASC, id ASC`;
  const result = await pool.query(sql, [saleId]);
  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      id: r['id'] as string,
      sale_id: r['sale_id'] as string,
      amount: Number(r['amount']),
      payment_method: r['payment_method'] as string,
      reference_number: (r['reference_number'] as string | null) ?? null,
      notes: (r['notes'] as string | null) ?? null,
      created_at: r['created_at'] as string,
      account_id: (r['account_id'] as string | null) ?? null, // Phase 1
    };
  });
}

function parseLocalDateStart(dateStr: string): string {
  const parts = dateStr.split('-').map(Number);
  if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
    return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0).toISOString();
  }
  return dateStr;
}

function parseLocalDateEnd(dateStr: string): string {
  const parts = dateStr.split('-').map(Number);
  if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
    return new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999).toISOString();
  }
  return dateStr;
}

export async function listSales(pool: Pool, filter?: SaleFilterDto | null): Promise<Sale[]> {
  let query = `SELECT s.id, s.invoice_number, s.branch_id, s.customer_id, s.customer_name_snapshot,
                      s.subtotal, s.discount, s.tax_amount, s.total_amount, s.paid_amount, s.change_amount,
                      s.payment_status, s.sale_status, s.performed_by, s.notes, s.created_at, s.updated_at,
                      COALESCE(cogs_summary.total_cogs, 0)::BIGINT AS total_cogs
               FROM sales s
               LEFT JOIN (
                 SELECT sale_id, COALESCE(SUM(quantity * cost_price_snapshot), 0)::BIGINT AS total_cogs
                 FROM sale_lines
                 GROUP BY sale_id
               ) cogs_summary ON cogs_summary.sale_id = s.id
               WHERE 1=1`;

  const params: unknown[] = [];
  let paramIndex = 1;

  if (filter?.customer_id) {
    query += ` AND s.customer_id = $${paramIndex++}`;
    params.push(filter.customer_id);
  }
  if (filter?.branch_id) {
    query += ` AND s.branch_id = $${paramIndex++}`;
    params.push(filter.branch_id);
  }
  if (filter?.payment_status) {
    query += ` AND s.payment_status = $${paramIndex++}`;
    params.push(filter.payment_status);
  }
  if (filter?.sale_status) {
    query += ` AND s.sale_status = $${paramIndex++}`;
    params.push(filter.sale_status);
  }
  if (filter?.search && filter.search.trim()) {
    const term = `%${filter.search.trim()}%`;
    query += ` AND (s.invoice_number ILIKE $${paramIndex} OR s.customer_name_snapshot ILIKE $${paramIndex} OR s.notes ILIKE $${paramIndex})`;
    paramIndex++;
    params.push(term);
  }
  if (filter?.start_date) {
    const sDate = filter.start_date.length === 10 ? parseLocalDateStart(filter.start_date) : filter.start_date;
    query += ` AND s.created_at >= $${paramIndex++}`;
    params.push(sDate);
  }
  if (filter?.end_date) {
    const eDate = filter.end_date.length === 10 ? parseLocalDateEnd(filter.end_date) : filter.end_date;
    query += ` AND s.created_at <= $${paramIndex++}`;
    params.push(eDate);
  }
  if (filter?.domain === 'accessories') {
    query += ` AND EXISTS (
      SELECT 1 FROM sale_lines sl_dom
      WHERE sl_dom.sale_id = s.id
        AND sl_dom.product_type_code_snapshot = 'ACC'
    )`;
  }

  query += ' ORDER BY s.created_at DESC, s.id DESC';

  const lim = filter?.limit ?? 50;
  query += ` LIMIT ${lim}`;

  if (filter?.offset != null) {
    query += ` OFFSET ${filter.offset}`;
  }

  const result = await pool.query(query, params);
  return result.rows.map((row) => mapSaleRow(row as Record<string, unknown>));
}
