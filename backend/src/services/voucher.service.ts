/**
 * Direct Advance Voucher Service
 *
 * Orchestrates business rules, integer-safe financial validation, payment allocation,
 * idempotency fingerprinting, and transaction boundaries for all voucher operations.
 */

import { Pool } from 'pg';
import { createHash } from 'crypto';
import { RequestIdentity, canAccessBranch, isOrgAdmin } from '../auth';
import {
  calculatePaymentAllocation,
  assertSafeInteger,
  PaymentDomainError,
} from './payment/payment.engine';
import type { CanonicalPaymentMethod, TenderInputLine } from './payment/payment.types';
import {
  VoucherType,
  VoucherStatus,
  VoucherListFilter,
  VoucherPaymentInput,
  CreateVoucherRepoInput,
  CreateVoucherResult,
  VoucherRecord,
  VoucherPaymentRecord,
  VoucherInventoryMatchRecord,
  VoucherRepoError,
  createVoucherTx,
  getVoucherById,
  listVouchers,
  recordVoucherPaymentTx,
  deliverVoucherTx,
  matchVoucherInventoryTx,
  cancelVoucherTx,
  returnVoucherTx,
  lockVoucherForReplaceTx,
  listVoucherReturns,
  reviewVoucherReturnTx,
  VoucherReturnRecord,
  VoucherReturnType,
  VoucherRefundMethod,
  InventoryReviewStatus,
} from '../repositories/voucher.repo';
import {
  completeSaleTx,
  CompleteSaleDto,
  SaleResultDto,
  Sale,
  SaleLine,
  SalePayment,
} from '../repositories/sale.repo';

// ─── DTOs ─────────────────────────────────────────────────────────────────────

export interface CreateVoucherRequestDto {
  voucher_type?: VoucherType;
  branch_id?: string | null;
  customer_id?: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  product_id?: string | null;
  product_name?: string | null;
  spec_category?: string | null;
  spec_quality?: string | null;
  spec_color?: string | null;
  spec_brand?: string | null;
  spec_company?: string | null;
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
    open_stock?: number;
    low_stock_threshold?: number;
  } | null;
  voucher_qty?: number;
  locked_purchase_price: number;
  catalog_sale_price?: number | null;
  voucher_sale_price: number;
  payments?: Array<{
    method: string;
    amount: number;
    reference_number?: string | null;
    notes?: string | null;
  }>;
  supplier_id?: string | null;
  supplier_invoice_number?: string | null;
  notes?: string | null;
  idempotency_key?: string | null;
}

export interface RecordVoucherPaymentDto {
  branch_id?: string | null;
  payments: Array<{
    method: string;
    amount: number;
    reference_number?: string | null;
    notes?: string | null;
  }>;
  idempotency_key?: string | null;
}

export interface DeliverVoucherDto {
  branch_id?: string | null;
  quantity_delivered: number;
  idempotency_key: string;
  notes?: string | null;
}

export interface MatchVoucherInventoryDto {
  branch_id?: string | null;
  product_id: string;
  purchase_id?: string | null;
  purchase_line_id?: string | null;
  stock_movement_in_id?: string | null;
  quantity_matched: number;
  actual_receiving_cost?: number | null;
  reconciliation_notes?: string | null;
}

export interface CancelVoucherDto {
  branch_id?: string | null;
  reason?: string | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function normalizeMethod(raw: unknown): CanonicalPaymentMethod {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VoucherRepoError('Payment method is required (CASH, BANK_TRANSFER, JAZZCASH, EASYPAISA, CARD, or OTHER)', 400);
  }
  const m = raw.trim().toUpperCase();
  if (m === 'CASH') return 'CASH';
  if (m === 'CARD' || m === 'DEBIT_CARD' || m === 'CREDIT_CARD') return 'CARD';
  if (m === 'BANK' || m === 'BANK_TRANSFER' || m === 'BANK TRANSFER') return 'BANK_TRANSFER';
  if (m === 'EASYPAISA') return 'EASYPAISA';
  if (m === 'JAZZCASH') return 'JAZZCASH';
  if (m === 'OTHER') return 'OTHER';
  throw new VoucherRepoError(`Unsupported payment method '${raw}'`, 400);
}

function resolveBranchId(identity: RequestIdentity, requestedBranchId?: string | null): string {
  const cleanRequested = requestedBranchId?.trim() || null;
  if (cleanRequested) {
    if (!canAccessBranch(identity, cleanRequested)) {
      throw new VoucherRepoError('Access denied: you do not have access to the requested branch', 403);
    }
    return cleanRequested;
  }
  if (!identity.branch_id) {
    throw new VoucherRepoError('branch_id is required when caller has no assigned branch', 400);
  }
  return identity.branch_id;
}

function computeFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function parseWholeRupee(val: unknown, fieldName: string, allowZero: boolean): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new VoucherRepoError(`${fieldName} must be a valid number`, 400);
  }
  const rounded = Math.round(val);
  if (rounded !== val) {
    throw new VoucherRepoError(`${fieldName} must be a whole integer rupee amount`, 400);
  }
  try {
    assertSafeInteger(rounded, fieldName, allowZero, false);
  } catch (err) {
    if (err instanceof PaymentDomainError) {
      throw new VoucherRepoError(err.message, err.statusCode);
    }
    throw err;
  }
  return rounded;
}

async function withTransaction<T>(
  pool: Pool,
  fn: (client: import('pg').PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

// ─── Service Operations ───────────────────────────────────────────────────────

export async function createVoucher(
  pool: Pool,
  identity: RequestIdentity,
  dto: CreateVoucherRequestDto
): Promise<CreateVoucherResult> {
  const voucherType: VoucherType = dto.voucher_type ?? 'INSTANT_INVENTORY';
  if (!['INSTANT_INVENTORY', 'DIRECT_ADVANCE', 'PRE_BOOKING'].includes(voucherType)) {
    throw new VoucherRepoError(`Invalid voucher_type '${voucherType}'`, 400);
  }

  const branchId = resolveBranchId(identity, dto.branch_id);
  const voucherQty = parseWholeRupee(dto.voucher_qty ?? 1, 'voucher_qty', false);
  const lockedPurchasePrice = parseWholeRupee(dto.locked_purchase_price, 'locked_purchase_price', true);
  const voucherSalePrice = parseWholeRupee(dto.voucher_sale_price, 'voucher_sale_price', false);
  if (lockedPurchasePrice > 0 && voucherSalePrice < lockedPurchasePrice) {
    throw new VoucherRepoError(
      `Voucher selling price (Rs. ${voucherSalePrice.toLocaleString()}) cannot be below locked purchase cost (Rs. ${lockedPurchasePrice.toLocaleString()}).`,
      400
    );
  }

  let catalogSalePrice: number | null = null;
  if (dto.catalog_sale_price !== undefined && dto.catalog_sale_price !== null) {
    catalogSalePrice = parseWholeRupee(dto.catalog_sale_price, 'catalog_sale_price', true);
  }

  const productName = (dto.new_product?.name ?? dto.product_name ?? '').trim();
  if (!productName) {
    throw new VoucherRepoError('product_name is required', 400);
  }

  const customerId = dto.customer_id?.trim() || null;
  if (voucherType === 'PRE_BOOKING' && !customerId) {
    throw new VoucherRepoError('PRE_BOOKING vouchers require a registered customer_id', 400);
  }

  // Validate new_product for INSTANT_INVENTORY and DIRECT_ADVANCE (atomic product + voucher creation)
  let newProductPayload: CreateVoucherRepoInput['new_product'] = null;
  if (dto.new_product) {
    if (voucherType !== 'INSTANT_INVENTORY' && voucherType !== 'DIRECT_ADVANCE') {
      throw new VoucherRepoError('new_product registration is only permitted for INSTANT_INVENTORY or DIRECT_ADVANCE vouchers', 400);
    }
    const npPurchase = parseWholeRupee(dto.new_product.purchase_price, 'new_product.purchase_price', true);
    const npCatalogSale = parseWholeRupee(dto.new_product.catalog_sale_price, 'new_product.catalog_sale_price', false);
    const npOpenStock = parseWholeRupee(dto.new_product.open_stock ?? 1, 'new_product.open_stock', true);
    if (npCatalogSale < npPurchase) {
      throw new VoucherRepoError('new_product.catalog_sale_price cannot be less than purchase_price', 400);
    }
    if (npPurchase > 0 && voucherSalePrice < npPurchase) {
      throw new VoucherRepoError(
        `Voucher selling price (Rs. ${voucherSalePrice.toLocaleString()}) cannot be below new_product purchase_price (Rs. ${npPurchase.toLocaleString()}).`,
        400
      );
    }
    newProductPayload = {
      ...dto.new_product,
      name: dto.new_product.name.trim(),
      purchase_price: npPurchase,
      catalog_sale_price: npCatalogSale,
      open_stock: npOpenStock,
    };
    if (catalogSalePrice === null) {
      catalogSalePrice = npCatalogSale;
    }
  }

  // VCH-04: Require non-empty idempotency_key on voucher creation
  const idempotencyKey = dto.idempotency_key?.trim() || null;
  if (!idempotencyKey) {
    throw new VoucherRepoError('idempotency_key is required for voucher creation', 400);
  }
  const fingerprint = computeFingerprint({ ...dto, idempotency_key: undefined });

  const totalSaleAmount = voucherQty * voucherSalePrice;
  const rawPayments = dto.payments ?? [];

  // Normalize tender lines
  const tenderLines: TenderInputLine[] = rawPayments.map((p, idx) => ({
    method: normalizeMethod(p.method),
    amount: parseWholeRupee(p.amount, `payments[${idx}].amount`, false),
    referenceNumber: p.reference_number ?? null,
    notes: p.notes ?? null,
  }));

  const voucherPayments: VoucherPaymentInput[] = tenderLines.map((t) => ({
    method: t.method,
    amount: t.amount,
    reference_number: t.referenceNumber,
    notes: t.notes,
  }));

  return withTransaction(pool, async (client) => {
    // Resolve customer snapshot
    let customerNameSnapshot = (dto.customer_name || 'Walk-In Customer').trim();
    let customerPhoneSnapshot = dto.customer_phone?.trim() || null;
    let previousBalance = 0;
    let customerCreditLimit = 0;

    if (customerId) {
      // WG4 (F-02): Lock customer row with FOR UPDATE to serialize concurrent voucher
      // balance reads & credit-limit checks, and reject blocked/inactive customers.
      const custRes = await client.query<{
        name: string;
        phone: string | null;
        credit_limit: string;
        is_active: number | boolean;
      }>('SELECT name, phone, credit_limit, is_active FROM customers WHERE id = $1 FOR UPDATE', [customerId]);
      if (custRes.rows.length === 0) {
        throw new VoucherRepoError(`Customer '${customerId}' not found`, 404);
      }
      const custRow = custRes.rows[0]!;
      const isActive =
        typeof custRow.is_active === 'boolean'
          ? custRow.is_active
          : Number(custRow.is_active ?? 1) === 1;
      if (!isActive) {
        throw new VoucherRepoError(
          `Customer '${custRow.name}' is blocked. New vouchers cannot be issued.`,
          400
        );
      }
      customerNameSnapshot = custRow.name;
      customerPhoneSnapshot = custRow.phone;
      customerCreditLimit = Number(custRow.credit_limit ?? 0);

      const balRes = await client.query<{ balance: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
         FROM customer_ledger_entries WHERE customer_id = $1`,
        [customerId]
      );
      previousBalance = Number(balRes.rows[0]?.balance ?? 0);
    }

    // Lifecycle & accounting policy by voucher_type
    let deliveredQty = 0;
    let paymentMethodSummary = 'NONE';
    let paymentStatusSummary = 'REGISTRATION_ONLY';
    let paidAmount = 0;
    let postSaleDebit = false;
    let saleDebitAmount = 0;
    let postPaymentCredit = false;
    let paymentCreditAmount = 0;

    if (voucherType === 'INSTANT_INVENTORY') {
      // Registration-only: POS completeSale handles the financial invoice, payment, and stock deduction.
      if (tenderLines.length > 0) {
        throw new VoucherRepoError(
          'INSTANT_INVENTORY vouchers are registration-only and must not carry initial payment tenders.',
          400
        );
      }
      deliveredQty = 0;
      paymentMethodSummary = 'NONE';
      paymentStatusSummary = 'REGISTRATION_ONLY';
      paidAmount = 0;
    } else if (voucherType === 'DIRECT_ADVANCE') {
      deliveredQty = voucherQty;

      try {
        const allocation = calculatePaymentAllocation({
          invoiceTotal: totalSaleAmount,
          tenders: tenderLines,
          customerId,
          previousCustomerBalance: previousBalance,
          customerCreditLimit,
        });

        // VCH-02: For DIRECT_ADVANCE:
        // paidAmount represents total payment credited against this voucher invoice,
        // which includes existingAdvanceApplied and tenderAppliedToInvoice (capped at totalSaleAmount).
        // Any tender applied to previousBalanceSettled settles prior debt and does NOT inflate voucher paid_amount.
        const voucherAllocatedPaid = allocation.existingAdvanceApplied + allocation.tenderAppliedToInvoice;
        paidAmount = Math.min(totalSaleAmount, voucherAllocatedPaid);

        if (tenderLines.length > 1) {
          paymentMethodSummary = 'SPLIT';
        } else if (tenderLines.length === 1) {
          paymentMethodSummary = tenderLines[0]!.method;
        } else {
          paymentMethodSummary = 'CREDIT';
        }

        if (allocation.creditAllocated === 0) {
          paymentStatusSummary = 'PAID';
        } else if (paidAmount > 0) {
          paymentStatusSummary = 'PARTIALLY_PAID';
        } else {
          paymentStatusSummary = 'ON_ACCOUNT';
        }

        postSaleDebit = Boolean(customerId);
        saleDebitAmount = totalSaleAmount;
        // The customer ledger payment credit for incoming tender (actual received minus change)
        const totalTenderReceived = allocation.actualTenderReceived - allocation.changeReturned;
        postPaymentCredit = Boolean(customerId && totalTenderReceived > 0);
        paymentCreditAmount = totalTenderReceived;
      } catch (err) {
        if (err instanceof PaymentDomainError) {
          throw new VoucherRepoError(err.message, err.statusCode);
        }
        throw err;
      }
    } else if (voucherType === 'PRE_BOOKING') {
      // Zero delivery initially; advance payments create customer credit until handover
      deliveredQty = 0;
      const totalTender = tenderLines.reduce((s, t) => s + t.amount, 0);
      if (totalTender > totalSaleAmount) {
        throw new VoucherRepoError(
          `Pre-booking advance (Rs ${totalTender.toLocaleString()}) cannot exceed total voucher price (Rs ${totalSaleAmount.toLocaleString()}).`,
          400
        );
      }
      paidAmount = totalTender;
      if (tenderLines.length > 1) {
        paymentMethodSummary = 'SPLIT';
      } else if (tenderLines.length === 1) {
        paymentMethodSummary = tenderLines[0]!.method;
      } else {
        paymentMethodSummary = 'CREDIT';
      }

      if (paidAmount >= totalSaleAmount) {
        paymentStatusSummary = 'PAID';
      } else if (paidAmount > 0) {
        paymentStatusSummary = 'PARTIALLY_PAID';
      } else {
        paymentStatusSummary = 'UNPAID';
      }

      postSaleDebit = false; // Deferred until deliverVoucher
      saleDebitAmount = 0;
      postPaymentCredit = paidAmount > 0;
      paymentCreditAmount = paidAmount;
    }

    const repoInput: CreateVoucherRepoInput = {
      voucher_type: voucherType,
      organization_id: identity.organization_id,
      branch_id: branchId,
      performed_by: identity.user_id,
      customer_id: customerId,
      customer_name_snapshot: customerNameSnapshot,
      customer_phone_snapshot: customerPhoneSnapshot,
      product_id: dto.product_id?.trim() || null,
      product_name: productName,
      spec_category: dto.spec_category?.trim() || null,
      spec_quality: dto.spec_quality?.trim() || null,
      spec_color: dto.spec_color?.trim() || null,
      spec_brand: dto.spec_brand?.trim() || null,
      spec_company: dto.spec_company?.trim() || null,
      supplier_id: dto.supplier_id?.trim() || null,
      supplier_invoice_number: dto.supplier_invoice_number?.trim() || null,
      pending_admin_review: !isOrgAdmin(identity),
      new_product: newProductPayload,
      voucher_qty: voucherQty,
      delivered_qty: deliveredQty,
      locked_purchase_price: lockedPurchasePrice,
      catalog_sale_price: catalogSalePrice,
      voucher_sale_price: voucherSalePrice,
      payment_method: paymentMethodSummary,
      payment_status: paymentStatusSummary,
      paid_amount: paidAmount,
      payments: voucherPayments,
      post_sale_debit: postSaleDebit,
      sale_debit_amount: saleDebitAmount,
      post_payment_credit: postPaymentCredit,
      payment_credit_amount: paymentCreditAmount,
      notes: dto.notes?.trim() || null,
      idempotency_key: idempotencyKey,
      request_fingerprint: fingerprint,
    };

    return createVoucherTx(pool, client, repoInput);
  });
}

export async function getVoucherDetail(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string
): Promise<{
  voucher: VoucherRecord;
  payments: VoucherPaymentRecord[];
  matches: VoucherInventoryMatchRecord[];
}> {
  const detail = await getVoucherById(pool, voucherId, identity.organization_id);
  if (!detail) {
    throw new VoucherRepoError(`Voucher '${voucherId}' not found`, 404);
  }
  if (!canAccessBranch(identity, detail.voucher.branch_id)) {
    throw new VoucherRepoError('Access denied: voucher belongs to another branch', 403);
  }
  return detail;
}

export async function listVouchersForIdentity(
  pool: Pool,
  identity: RequestIdentity,
  query: {
    branch_id?: string | null;
    voucher_type?: VoucherType | null;
    status?: VoucherStatus | null;
    customer_id?: string | null;
    search?: string | null;
    limit?: number;
    offset?: number;
  }
): Promise<VoucherRecord[]> {
  let effectiveBranchId: string | null = null;
  if (isOrgAdmin(identity)) {
    effectiveBranchId = query.branch_id?.trim() || null;
  } else {
    if (!identity.branch_id) {
      throw new VoucherRepoError('Access denied: no branch assigned', 403);
    }
    if (query.branch_id && query.branch_id.trim() !== identity.branch_id) {
      throw new VoucherRepoError('Access denied: cannot list vouchers from another branch', 403);
    }
    effectiveBranchId = identity.branch_id;
  }

  const filter: VoucherListFilter = {
    organization_id: identity.organization_id,
    branch_id: effectiveBranchId,
    voucher_type: query.voucher_type ?? null,
    status: query.status ?? null,
    customer_id: query.customer_id?.trim() || null,
    search: query.search?.trim() || null,
    limit: query.limit,
    offset: query.offset,
  };
  return listVouchers(pool, filter);
}

export async function addVoucherPayment(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string,
  dto: RecordVoucherPaymentDto
) {
  const branchId = resolveBranchId(identity, dto.branch_id);
  if (!Array.isArray(dto.payments) || dto.payments.length === 0) {
    throw new VoucherRepoError('At least one payment tender line is required', 400);
  }
  const normalizedPayments: VoucherPaymentInput[] = dto.payments.map((p, idx) => ({
    method: normalizeMethod(p.method),
    amount: parseWholeRupee(p.amount, `payments[${idx}].amount`, false),
    reference_number: p.reference_number ?? null,
    notes: p.notes ?? null,
  }));

  return withTransaction(pool, (client) =>
    recordVoucherPaymentTx(client, {
      voucher_id: voucherId,
      organization_id: identity.organization_id,
      branch_id: branchId,
      performed_by: identity.user_id,
      payments: normalizedPayments,
      idempotency_key: dto.idempotency_key?.trim() || null,
    })
  );
}

export async function deliverVoucher(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string,
  dto: DeliverVoucherDto
) {
  const branchId = resolveBranchId(identity, dto.branch_id);
  const qty = parseWholeRupee(dto.quantity_delivered, 'quantity_delivered', false);
  const idempotencyKey = dto.idempotency_key?.trim() || null;
  if (!idempotencyKey) {
    throw new VoucherRepoError('idempotency_key is required for voucher delivery', 400);
  }

  const fingerprint = computeFingerprint({
    voucher_id: voucherId,
    quantity_delivered: qty,
    notes: dto.notes ?? null,
  });

  return withTransaction(pool, (client) =>
    deliverVoucherTx(client, {
      voucher_id: voucherId,
      organization_id: identity.organization_id,
      branch_id: branchId,
      quantity_delivered: qty,
      performed_by: identity.user_id,
      idempotency_key: idempotencyKey,
      request_fingerprint: fingerprint,
      notes: dto.notes ?? null,
    })
  );
}

export async function matchVoucherInventory(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string,
  dto: MatchVoucherInventoryDto
) {
  const branchId = resolveBranchId(identity, dto.branch_id);
  if (!dto.product_id || dto.product_id.trim().length < 32) {
    throw new VoucherRepoError('Valid product_id is required for inventory matching', 400);
  }
  const qty = parseWholeRupee(dto.quantity_matched, 'quantity_matched', false);
  const actualCost =
    dto.actual_receiving_cost !== undefined && dto.actual_receiving_cost !== null
      ? parseWholeRupee(dto.actual_receiving_cost, 'actual_receiving_cost', true)
      : null;

  return withTransaction(pool, (client) =>
    matchVoucherInventoryTx(client, {
      voucher_id: voucherId,
      organization_id: identity.organization_id,
      branch_id: branchId,
      product_id: dto.product_id.trim(),
      purchase_id: dto.purchase_id?.trim() || null,
      purchase_line_id: dto.purchase_line_id?.trim() || null,
      stock_movement_in_id: dto.stock_movement_in_id?.trim() || null,
      quantity_matched: qty,
      actual_receiving_cost: actualCost,
      reconciliation_notes: dto.reconciliation_notes?.trim() || null,
      matched_by: identity.user_id,
    })
  );
}

export async function cancelVoucher(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string,
  dto: CancelVoucherDto
): Promise<VoucherRecord> {
  const branchId = resolveBranchId(identity, dto.branch_id);
  return withTransaction(pool, (client) =>
    cancelVoucherTx(client, {
      voucher_id: voucherId,
      organization_id: identity.organization_id,
      branch_id: branchId,
      reason: dto.reason ?? null,
    })
  );
}

export interface ReturnVoucherRequestDto {
  branch_id?: string | null;
  return_type?: VoucherReturnType;
  returned_qty: number;
  refund_method: VoucherRefundMethod;
  refund_account_id?: string | null;
  replacement_sale_id?: string | null;
  replacement_voucher_id?: string | null;
  reason?: string | null;
  notes?: string | null;
  idempotency_key: string;
}

export async function processVoucherReturn(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string,
  dto: ReturnVoucherRequestDto
): Promise<{ returnRecord: VoucherReturnRecord; voucher: VoucherRecord; idempotentReplay: boolean }> {
  const branchId = resolveBranchId(identity, dto.branch_id);
  const idempKey = dto.idempotency_key?.trim();
  if (!idempKey) {
    throw new VoucherRepoError('idempotency_key is required for voucher return/replacement', 400);
  }
  const returnType: VoucherReturnType = dto.return_type === 'REPLACEMENT' ? 'REPLACEMENT' : 'RETURN';
  const validRefundMethods: VoucherRefundMethod[] = [
    'CASH',
    'BANK',
    'EASYPAISA',
    'JAZZCASH',
    'CUSTOMER_CREDIT',
    'EXCHANGE_OFFSET',
  ];
  const method = String(dto.refund_method || '').toUpperCase() as VoucherRefundMethod;
  if (!validRefundMethods.includes(method)) {
    throw new VoucherRepoError(`Unsupported voucher refund_method '${dto.refund_method}'`, 400);
  }
  return withTransaction(pool, (client) =>
    returnVoucherTx(client, {
      organization_id: identity.organization_id,
      branch_id: branchId,
      voucher_id: voucherId,
      return_type: returnType,
      returned_qty: Number(dto.returned_qty),
      refund_method: method,
      refund_account_id: dto.refund_account_id ?? null,
      replacement_sale_id: dto.replacement_sale_id ?? null,
      replacement_voucher_id: dto.replacement_voucher_id ?? null,
      reason: dto.reason ?? null,
      notes: dto.notes ?? null,
      idempotency_key: idempKey,
      performed_by: identity.user_id,
    })
  );
}

export async function listVoucherReturnsForReview(
  pool: Pool,
  identity: RequestIdentity,
  branchId?: string | null,
  status?: InventoryReviewStatus | null
): Promise<VoucherReturnRecord[]> {
  const role = String(identity.role || '').toUpperCase();
  if (role !== 'ADMIN' && role !== 'SHOP_ADMIN' && role !== 'OWNER' && !isOrgAdmin(identity)) {
    throw new VoucherRepoError('Only ADMIN users can view quarantined returned stock', 403);
  }
  const effectiveBranch = isOrgAdmin(identity) ? (branchId || null) : identity.branch_id;
  return listVoucherReturns(pool, {
    organization_id: identity.organization_id,
    branch_id: effectiveBranch,
    status: status ?? 'PENDING_ADMIN_REVIEW',
  });
}

export async function reviewVoucherReturn(
  pool: Pool,
  identity: RequestIdentity,
  returnId: string,
  action: 'APPROVE' | 'REJECT',
  notes?: string | null
): Promise<VoucherReturnRecord> {
  const role = String(identity.role || '').toUpperCase();
  if (role !== 'ADMIN' && role !== 'SHOP_ADMIN' && role !== 'OWNER' && !isOrgAdmin(identity)) {
    throw new VoucherRepoError('Only ADMIN users can approve or reject quarantined returned stock', 403);
  }
  return withTransaction(pool, (client) =>
    reviewVoucherReturnTx(client, {
      organization_id: identity.organization_id,
      return_id: returnId,
      action,
      reviewed_by: identity.user_id,
      notes: notes ?? null,
    })
  );
}

export interface ReplaceVoucherRequestDto {
  branch_id?: string | null;
  returned_qty: number;
  replacement_items: {
    product_id: string;
    quantity: number;
    unit_price?: number;
    price?: number;
    discount?: number;
    specs?: string | null;
  }[];
  replacement_discount?: number | null;
  refund_method?: VoucherRefundMethod | null;
  refund_account_id?: string | null;
  payments?: {
    method: string;
    amount: number;
    reference_number?: string | null;
    notes?: string | null;
    account_id?: string | null;
  }[] | null;
  reason?: string | null;
  notes?: string | null;
  idempotency_key: string;
}

export interface ReplaceVoucherResult {
  returnRecord: VoucherReturnRecord;
  voucher: VoucherRecord;
  replacementSale: SaleResultDto;
  exchangeDifference: number;
  returnedValue: number;
  replacementValue: number;
  idempotentReplay: boolean;
}

export interface ReplaceVoucherTestHooks {
  beforeSale?: () => void | Promise<void>;
  afterSaleBeforeReturn?: () => void | Promise<void>;
  afterReturnBeforeCommit?: () => void | Promise<void>;
}

/**
 * Atomic single-transaction voucher replacement.
 * Executes voucher row locking, idempotency check, replacement sale creation
 * (completeSaleTx), and original voucher return (returnVoucherTx) on the SAME
 * PostgreSQL PoolClient inside one BEGIN ... COMMIT transaction.
 */
export async function replaceVoucher(
  pool: Pool,
  identity: RequestIdentity,
  voucherId: string,
  dto: ReplaceVoucherRequestDto,
  testHooks?: ReplaceVoucherTestHooks
): Promise<ReplaceVoucherResult> {
  const branchId = resolveBranchId(identity, dto.branch_id);
  const idempKey = dto.idempotency_key?.trim();
  if (!idempKey) {
    throw new VoucherRepoError('idempotency_key is required for atomic voucher replacement', 400);
  }
  const returnedQty = Number(dto.returned_qty);
  if (!Number.isInteger(returnedQty) || returnedQty <= 0) {
    throw new VoucherRepoError('returned_qty must be a positive integer', 400);
  }
  if (!Array.isArray(dto.replacement_items) || dto.replacement_items.length === 0) {
    throw new VoucherRepoError('At least one replacement item is required', 400);
  }

  const replacementDiscount = Math.max(0, Math.round(Number(dto.replacement_discount ?? 0)));

  return withTransaction(pool, async (client) => {
    // 1. Acquire advisory lock + FOR UPDATE on original voucher & check idempotency
    const { voucher, existingReturn } = await lockVoucherForReplaceTx(client, {
      organization_id: identity.organization_id,
      branch_id: branchId,
      voucher_id: voucherId,
      idempotency_key: idempKey,
    });

    // 2. Idempotent replay: return existing completed replacement without duplicating any write
    if (existingReturn) {
      if (!existingReturn.replacement_sale_id) {
        throw new VoucherRepoError(
          `Idempotency key '${idempKey}' already used by non-replacement return ${existingReturn.return_number}`,
          409
        );
      }
      const sRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM sales WHERE id = $1 LIMIT 1',
        [existingReturn.replacement_sale_id]
      );
      if (sRes.rows.length === 0) {
        throw new VoucherRepoError(
          `Linked replacement sale '${existingReturn.replacement_sale_id}' not found for replay`,
          500
        );
      }
      const lRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM sale_lines WHERE sale_id = $1 ORDER BY created_at ASC',
        [existingReturn.replacement_sale_id]
      );
      const pRes = await client.query<Record<string, unknown>>(
        'SELECT * FROM sale_payments WHERE sale_id = $1 ORDER BY created_at ASC',
        [existingReturn.replacement_sale_id]
      );
      const sRow = sRes.rows[0]!;
      const replaySale: Sale = {
        id: String(sRow['id']),
        invoice_number: String(sRow['invoice_number']),
        branch_id: String(sRow['branch_id']),
        customer_id: (sRow['customer_id'] as string | null) ?? null,
        customer_name_snapshot: (sRow['customer_name_snapshot'] as string | null) ?? null,
        subtotal: Number(sRow['subtotal'] ?? 0),
        discount: Number(sRow['discount'] ?? 0),
        tax_amount: Number(sRow['tax_amount'] ?? 0),
        total_amount: Number(sRow['total_amount'] ?? 0),
        paid_amount: Number(sRow['paid_amount'] ?? 0),
        change_amount: Number(sRow['change_amount'] ?? 0),
        payment_status: String(sRow['payment_status'] ?? 'PAID') as Sale['payment_status'],
        sale_status: String(sRow['sale_status'] ?? 'COMPLETED') as Sale['sale_status'],
        performed_by: (sRow['performed_by'] as string | null) ?? null,
        notes: (sRow['notes'] as string | null) ?? null,
        created_at: String(sRow['created_at']),
        updated_at: String(sRow['updated_at']),
      };
      const replayLines: SaleLine[] = lRes.rows.map((r) => ({
        id: String(r['id']),
        sale_id: String(r['sale_id']),
        product_id: String(r['product_id']),
        product_name_snapshot: String(r['product_name_snapshot'] ?? ''),
        sku_snapshot: String(r['sku_snapshot'] ?? ''),
        unit_price: Number(r['unit_price'] ?? 0),
        cost_price_snapshot: Number(r['cost_price_snapshot'] ?? 0),
        quantity: Number(r['quantity'] ?? 0),
        discount: Number(r['discount'] ?? 0),
        line_total: Number(r['line_total'] ?? 0),
        created_at: String(r['created_at']),
      }));
      const replayPayments: SalePayment[] = pRes.rows.map((r) => ({
        id: String(r['id']),
        sale_id: String(r['sale_id']),
        amount: Number(r['amount'] ?? 0),
        payment_method: String(r['payment_method'] ?? 'CASH'),
        reference_number: (r['reference_number'] as string | null) ?? null,
        notes: (r['notes'] as string | null) ?? null,
        created_at: String(r['created_at']),
        account_id: (r['account_id'] as string | null) ?? null,
      }));
      const replayCogs = replayLines.reduce((sum, l) => sum + l.cost_price_snapshot * l.quantity, 0);
      const replayGrossProfit = replaySale.total_amount - replayCogs;
      const replayGrossMargin =
        replaySale.total_amount > 0 ? Math.round((replayGrossProfit / replaySale.total_amount) * 10000) / 100 : 0;
      const replaySaleResult: SaleResultDto = {
        sale: replaySale,
        lines: replayLines,
        payments: replayPayments,
        credit_amount: Math.max(0, replaySale.total_amount - replaySale.paid_amount),
        customer_balance_after: null,
        cogs: replayCogs,
        gross_profit: replayGrossProfit,
        gross_margin: replayGrossMargin,
      };
      return {
        returnRecord: existingReturn,
        voucher,
        replacementSale: replaySaleResult,
        exchangeDifference: replaySale.total_amount - existingReturn.return_amount,
        returnedValue: existingReturn.return_amount,
        replacementValue: replaySale.total_amount,
        idempotentReplay: true,
      };
    }

    // 3. Validate remaining returnable quantity under the voucher lock
    const returnableQty = voucher.delivered_qty - voucher.returned_qty;
    if (returnedQty > returnableQty) {
      throw new VoucherRepoError(
        `Cannot replace ${returnedQty} unit(s): only ${returnableQty} delivered unit(s) remain returnable on voucher ${voucher.voucher_number}.`,
        409
      );
    }

    // 4. Authoritative valuation & settlement validation
    const returnedValue = voucher.voucher_sale_price * returnedQty;
    let replacementSubtotal = 0;
    const normalizedItems: CompleteSaleDto['items'] = [];

    for (const item of dto.replacement_items) {
      const qty = Number(item.quantity);
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new VoucherRepoError('Replacement item quantity must be a positive integer', 400);
      }
      let unitPrice =
        item.unit_price !== undefined && item.unit_price !== null
          ? Number(item.unit_price)
          : item.price !== undefined && item.price !== null
            ? Number(item.price)
            : NaN;
      if (!Number.isFinite(unitPrice)) {
        const pRow = await client.query<{ sale_price: string }>(
          'SELECT sale_price FROM products WHERE id = $1 LIMIT 1',
          [item.product_id]
        );
        if (pRow.rows.length === 0) {
          throw new VoucherRepoError(`Replacement product '${item.product_id}' not found`, 404);
        }
        unitPrice = Number(pRow.rows[0]!.sale_price);
      }
      const lineDisc = Math.max(0, Math.round(Number(item.discount ?? 0)));
      replacementSubtotal += Math.max(0, unitPrice * qty - lineDisc);
      normalizedItems.push({
        product_id: item.product_id,
        quantity: qty,
        unit_price: unitPrice,
        price: unitPrice,
        discount: lineDisc,
      });
    }

    const replacementValue = Math.max(0, replacementSubtotal - replacementDiscount);
    const diff = replacementValue - returnedValue;

    // Account for any existing customer advance that completeSaleTx will auto-apply
    // so non-cash OTHER exchange-offset tenders never trigger digital overpayment errors.
    let existingAdvanceForSale = 0;
    if (voucher.customer_id) {
      const balRes = await client.query<{ balance: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::TEXT AS balance
         FROM customer_ledger_entries WHERE customer_id = $1`,
        [voucher.customer_id]
      );
      const curBal = Number(balRes.rows[0]?.balance ?? 0);
      if (curBal < 0) {
        existingAdvanceForSale = Math.min(-curBal, replacementValue);
      }
    }

    let effectiveRefundMethod: VoucherRefundMethod = 'EXCHANGE_OFFSET';
    let effectiveRefundAccountId: string | null = null;
    let replPayments: NonNullable<CompleteSaleDto['payments']> = [];
    let replPaymentMethod = 'OTHER';

    if (diff > 0) {
      // Higher-value replacement: require explicit payment selection (never silently default to CASH).
      if (!dto.payments || dto.payments.length === 0) {
        throw new VoucherRepoError(
          'Explicit payment selection is required for higher-value voucher replacement',
          400
        );
      }
      const offsetCap = Math.max(0, Math.min(returnedValue, replacementValue - existingAdvanceForSale));
      const normalizedExtra = dto.payments.map((p) => ({
        method: String(p.method || '').trim().toUpperCase(),
        amount: Number(p.amount),
        reference_number: p.reference_number ?? null,
        notes: p.notes ?? null,
        account_id: p.account_id ?? null,
      }));
      const hasCreditLeg = normalizedExtra.some(
        (p) => p.method === 'CREDIT' || p.method === 'CUSTOMER_CREDIT'
      );
      if (hasCreditLeg && !voucher.customer_id) {
        throw new VoucherRepoError('CREDIT settlement requires a customer-linked voucher', 400);
      }
      const nonCreditExtra = normalizedExtra.filter(
        (p) => p.method !== 'CREDIT' && p.method !== 'CUSTOMER_CREDIT' && p.amount > 0
      );
      replPayments = [
        ...(offsetCap > 0
          ? [
              {
                method: 'OTHER',
                amount: offsetCap,
                notes: `Exchange Return Offset: ${voucher.voucher_number}`,
              },
            ]
          : []),
        ...nonCreditExtra,
      ];
      replPaymentMethod =
        nonCreditExtra.length > 0 ? nonCreditExtra[0].method : 'CREDIT';
      effectiveRefundMethod = 'EXCHANGE_OFFSET';
    } else if (diff === 0) {
      // Equal-value replacement: pure exchange offset, no cash movement or refund
      const offsetCap = Math.max(0, replacementValue - existingAdvanceForSale);
      replPayments =
        offsetCap > 0
          ? [
              {
                method: 'OTHER',
                amount: offsetCap,
                notes: `Exchange Return Offset: ${voucher.voucher_number}`,
              },
            ]
          : [];
      replPaymentMethod = 'OTHER';
      effectiveRefundMethod = 'EXCHANGE_OFFSET';
    } else {
      // Lower-value replacement: validate refund method & account
      const allowedLowerMethods: VoucherRefundMethod[] = [
        'CASH',
        'BANK',
        'EASYPAISA',
        'JAZZCASH',
        'CUSTOMER_CREDIT',
      ];
      const requestedMethod = String(dto.refund_method || 'CASH').toUpperCase() as VoucherRefundMethod;
      if (!allowedLowerMethods.includes(requestedMethod)) {
        throw new VoucherRepoError(
          `Unsupported lower-value replacement refund_method '${dto.refund_method}'`,
          400
        );
      }
      const isDigital =
        requestedMethod === 'BANK' ||
        requestedMethod === 'EASYPAISA' ||
        requestedMethod === 'JAZZCASH';
      if (requestedMethod === 'CUSTOMER_CREDIT' && !voucher.customer_id) {
        throw new VoucherRepoError('CUSTOMER_CREDIT refund requires a customer-linked voucher', 400);
      }
      if (isDigital) {
        const accId = dto.refund_account_id?.trim() || '';
        if (!accId) {
          throw new VoucherRepoError(`refund_account_id is required for ${requestedMethod} refund`, 400);
        }
        effectiveRefundAccountId = accId;
      }
      effectiveRefundMethod = requestedMethod;

      if (requestedMethod === 'CASH') {
        // completeSaleTx posts Cash IN (+replacementValue); returnVoucherTx posts Cash OUT (-returnedValue) -> net Cash OUT = |diff|
        replPayments = [{ method: 'CASH', amount: replacementValue }];
        replPaymentMethod = 'CASH';
      } else if (requestedMethod === 'CUSTOMER_CREDIT') {
        // completeSaleTx posts Credit Debit (+replacementValue); returnVoucherTx posts Return Credit (-returnedValue) -> net Ledger = -|diff|
        replPayments = [];
        replPaymentMethod = 'CREDIT';
      } else {
        // Digital refund: sale settled via Exchange Return Offset (0 physical cash); returnVoucherTx logs digital refund + account
        const offsetCap = Math.max(0, replacementValue - existingAdvanceForSale);
        replPayments =
          offsetCap > 0
            ? [
                {
                  method: 'OTHER',
                  amount: offsetCap,
                  notes: `Exchange Return Offset: ${voucher.voucher_number}`,
                },
              ]
            : [];
        replPaymentMethod = 'OTHER';
      }
    }

    if (testHooks?.beforeSale) {
      await testHooks.beforeSale();
    }

    // 5. Execute replacement sale on the SAME PoolClient
    const saleDto: CompleteSaleDto = {
      branch_id: branchId,
      customer_id: voucher.customer_id,
      items: normalizedItems,
      discount: replacementDiscount,
      payment_method: replPaymentMethod,
      paid_amount: replPayments.reduce((s, p) => s + p.amount, 0),
      payments: replPayments.length > 0 ? replPayments : null,
      notes: dto.notes?.trim() || `Replacement sale for voucher ${voucher.voucher_number}`,
      idempotency_key: `${idempKey}:sale`,
    };

    const saleResult = await completeSaleTx(
      client,
      saleDto,
      identity.user_id,
      null,
      branchId,
      isOrgAdmin(identity)
    );

    // Record sale_idempotency_keys inside the same transaction for cross-table consistency
    const salePayloadHash = computeFingerprint({
      voucher_id: voucher.id,
      returned_qty: returnedQty,
      items: normalizedItems,
      discount: replacementDiscount,
      refund_method: effectiveRefundMethod,
    });
    await client.query(
      `INSERT INTO sale_idempotency_keys (idempotency_key, branch_id, sale_id, payload_hash, created_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (idempotency_key, branch_id) DO NOTHING`,
      [`${idempKey}:sale`, branchId, saleResult.sale.id, salePayloadHash]
    );

    if (testHooks?.afterSaleBeforeReturn) {
      await testHooks.afterSaleBeforeReturn();
    }

    // 6. Record original voucher return on the SAME PoolClient
    const vRet = await returnVoucherTx(client, {
      organization_id: identity.organization_id,
      branch_id: branchId,
      voucher_id: voucher.id,
      return_type: 'REPLACEMENT',
      returned_qty: returnedQty,
      refund_method: effectiveRefundMethod,
      refund_account_id: effectiveRefundAccountId,
      replacement_sale_id: saleResult.sale.id,
      reason: dto.reason?.trim() || 'POS Voucher Replacement',
      notes:
        dto.notes?.trim() ||
        (diff < 0
          ? `Lower-value replacement against ${saleResult.sale.invoice_number}; net refund Rs. ${Math.abs(diff).toLocaleString()}`
          : diff > 0
            ? `Higher-value replacement against ${saleResult.sale.invoice_number}; extra collected Rs. ${diff.toLocaleString()}`
            : `Equal-value replacement against ${saleResult.sale.invoice_number}`),
      idempotency_key: idempKey,
      performed_by: identity.user_id,
    });

    if (testHooks?.afterReturnBeforeCommit) {
      await testHooks.afterReturnBeforeCommit();
    }

    // 7. Single COMMIT handled by withTransaction
    return {
      returnRecord: vRet.returnRecord,
      voucher: vRet.voucher,
      replacementSale: saleResult,
      exchangeDifference: diff,
      returnedValue,
      replacementValue,
      idempotentReplay: false,
    };
  });
}
