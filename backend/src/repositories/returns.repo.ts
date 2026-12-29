/**
 * Sales Returns PostgreSQL Repository
 * Direct TypeScript port of src-tauri/src/services/sales_return_service.rs.
 * Handles atomic returns, stock restoration, customer ledger adjustments, and cash refunds.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { writeChangeLogEntry } from './change_log.repo';

export type RefundMethod = 'CASH' | 'CREDIT' | 'CUSTOMER_CREDIT' | 'ORIGINAL' | 'EXCHANGE';
export type ReturnStatus = 'COMPLETED' | 'VOIDED';

export interface SalesReturn {
  id: string;
  return_number: string;
  sale_id: string;
  branch_id: string;
  customer_id: string | null;
  customer_name_snapshot: string | null;
  total_amount: number;
  refund_method: RefundMethod;
  status: ReturnStatus;
  reason: string | null;
  notes: string | null;
  performed_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SalesReturnLine {
  id: string;
  return_id: string;
  sale_line_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string;
  unit_price: number;
  quantity: number;
  return_amount: number;
  created_at: string;
}

export interface CreateSalesReturnLineDto {
  sale_line_id: string;
  quantity: number;
}

export interface CreateSalesReturnDto {
  sale_id: string;
  lines: CreateSalesReturnLineDto[];
  refund_method: string;
  reason?: string | null;
  notes?: string | null;
}

export interface SalesReturnResultDto {
  sales_return: SalesReturn;
  lines: SalesReturnLine[];
  customer_balance_after: number | null;
  cash_refunded: number | null;
  unpaid_reversed?: number;
  advance_restored?: number;
  exchange_offset_restored?: number;
  tender_credit_issued?: number;
  funded_outflow?: number;
}

export interface ReturnableLineDto {
  sale_line_id: string;
  product_id: string;
  product_name: string;
  sku: string;
  original_quantity: number;
  returned_quantity: number;
  remaining_quantity: number;
  unit_price: number;
  already_returned_quantity?: number;
  returnable_quantity?: number;
  original_unit_price?: number;
}

export interface SaleReturnableInfoDto {
  sale_id: string;
  invoice_number: string;
  branch_id: string;
  customer_id: string | null;
  customer_name: string | null;
  total_amount: number;
  lines: ReturnableLineDto[];
}

export interface SalesReturnFilterDto {
  branch_id?: string | null;
  customer_id?: string | null;
  sale_id?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  status?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export class ReturnsRepoError extends Error {
  constructor(message: string, public readonly statusCode: number = 400) {
    super(message);
    this.name = 'ReturnsRepoError';
  }
}

/**
 * Phase 1 — Policy 1.5: Strict refund method validation.
 * Replaces the former normalizeRefundMethod() which silently mapped
 * ORIGINAL, EXCHANGE, and unknown values to CASH.
 *
 * CASH   → accepted (requires open cash session — enforced separately).
 * CREDIT → accepted (posts as customer ledger credit).
 * ORIGINAL → rejected until implemented.
 * EXCHANGE → rejected until implemented.
 * Unknown  → rejected explicitly.
 *
 * MUST be called at the very start of createSalesReturn(), before any DB writes,
 * so that an unsupported method fails fast — before stock restoration, ledger
 * entries, return header INSERT, or any cash movement.
 */
function validateRefundMethod(method: string): RefundMethod {
  const m = (method ?? '').trim().toUpperCase();
  if (m === 'CASH') return 'CASH';
  if (m === 'CREDIT') return 'CREDIT';
  if (m === 'ORIGINAL') {
    throw new ReturnsRepoError(
      "Refund method 'ORIGINAL' is not yet supported. Supported methods: CASH, CREDIT.",
      400
    );
  }
  if (m === 'EXCHANGE') {
    throw new ReturnsRepoError(
      "Refund method 'EXCHANGE' is not yet supported. Supported methods: CASH, CREDIT.",
      400
    );
  }
  throw new ReturnsRepoError(
    `Unknown refund method '${method}'. Supported methods: CASH, CREDIT.`,
    400
  );
}

function getPeriodYYYYMM(): string {
  const now = new Date();
  const pktMs = now.getTime() + 5 * 60 * 60 * 1000;
  const pkt = new Date(pktMs);
  const year = pkt.getUTCFullYear();
  const month = String(pkt.getUTCMonth() + 1).padStart(2, '0');
  return `${year}${month}`;
}

export async function getSaleReturnableInfo(pool: Pool, saleId: string): Promise<SaleReturnableInfoDto> {
  const saleRes = await pool.query('SELECT * FROM sales WHERE id = $1', [saleId]);
  if (saleRes.rows.length === 0) {
    throw new ReturnsRepoError(`Sale '${saleId}' not found`, 404);
  }
  const sale = saleRes.rows[0] as Record<string, unknown>;

  const linesRes = await pool.query('SELECT * FROM sale_lines WHERE sale_id = $1 ORDER BY id ASC', [saleId]);
  
  const returnableLines: ReturnableLineDto[] = [];
  for (const lineRow of linesRes.rows) {
    const l = lineRow as Record<string, unknown>;
    const lineId = l['id'] as string;
    const origQty = Number(l['quantity'] ?? 0);

    const prevRetRes = await pool.query(
      'SELECT COALESCE(SUM(quantity), 0) AS ret_qty FROM sales_return_lines WHERE sale_line_id = $1',
      [lineId]
    );
    const retQty = Number(prevRetRes.rows[0]?.['ret_qty'] ?? 0);
    const remaining = Math.max(origQty - retQty, 0);

    returnableLines.push({
      sale_line_id: lineId,
      product_id: l['product_id'] as string,
      product_name: l['product_name_snapshot'] as string,
      sku: l['sku_snapshot'] as string,
      original_quantity: origQty,
      returned_quantity: retQty,
      remaining_quantity: remaining,
      unit_price: Number(l['unit_price'] ?? 0),
      already_returned_quantity: retQty,
      returnable_quantity: remaining,
      original_unit_price: Number(l['unit_price'] ?? 0),
    });
  }

  return {
    sale_id: sale['id'] as string,
    invoice_number: sale['invoice_number'] as string,
    branch_id: sale['branch_id'] as string,
    customer_id: (sale['customer_id'] as string | null) ?? null,
    customer_name: (sale['customer_name_snapshot'] as string | null) ?? null,
    total_amount: Number(sale['total_amount'] ?? 0),
    lines: returnableLines,
  };
}

export async function createSalesReturn(
  pool: Pool,
  dto: CreateSalesReturnDto,
  userId: string | null,
  callerBranchId?: string | null,
  isOrgAdmin: boolean = false
): Promise<SalesReturnResultDto> {
  if (!dto.lines || dto.lines.length === 0) {
    throw new ReturnsRepoError('Cannot process return with no items selected', 400);
  }

  // Phase 1 — Policy 1.5: Validate refund method BEFORE acquiring a DB connection
  // or executing any write. An unsupported method (ORIGINAL, EXCHANGE, unknown) must
  // fail-fast here so that NO return header, return line, stock movement, ledger entry,
  // or cash movement is committed.
  const refundMethod = validateRefundMethod(dto.refund_method);

  const client = await pool.connect();
  let rollbackErr: Error | undefined;
  try {
    await client.query('BEGIN');

    // 1. Fetch & lock original sale
    const saleRes = await client.query('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [dto.sale_id]);
    if (saleRes.rows.length === 0) {
      throw new ReturnsRepoError(`Sale '${dto.sale_id}' not found`, 404);
    }
    const sale = saleRes.rows[0] as Record<string, unknown>;
    const branchId = sale['branch_id'] as string;
    const organizationId = (sale['organization_id'] as string) || '00000000-0000-0000-0000-000000000001';

    // F-11 / Phase 13 Security Fix: Ensure non-org-admins are assigned a branch and it matches the original sale branch
    if (!isOrgAdmin) {
      if (!callerBranchId || !callerBranchId.trim()) {
        throw new ReturnsRepoError('Access denied: User has no assigned branch', 403);
      }
      if (callerBranchId.trim() !== branchId) {
        throw new ReturnsRepoError('Access denied: Cannot process return for sale belonging to another branch', 403);
      }
    }

    const customerId = (sale['customer_id'] as string | null) ?? null;
    const customerName = (sale['customer_name_snapshot'] as string | null) ?? null;

    // Phase C3: Lock customer row before any stock writes to serialize concurrent ledger mutations.
    // Placed here (immediately after extracting customerId from the locked sale) so the lock order is:
    // Advisory lock → Sale row (FOR UPDATE above) → Customer row → Stock/inventory writes.
    if (customerId) {
      const custLockRes = await client.query(
        'SELECT id FROM customers WHERE id = $1 FOR UPDATE',
        [customerId]
      );
      if (custLockRes.rows.length === 0) {
        throw new ReturnsRepoError(`Customer '${customerId}' not found`, 404);
      }
    }

    // 2. Validate return lines against returnable quantities
    let totalReturnAmount = 0;
    const preparedReturnLines: Array<{
      sale_line_id: string;
      product_id: string;
      product_name: string;
      sku: string;
      unit_price: number;
      cost_price: number;
      quantity: number;
      line_total: number;
    }> = [];

    for (const lineDto of dto.lines) {
      if (lineDto.quantity <= 0) {
        throw new ReturnsRepoError('Return quantity must be greater than 0', 400);
      }

      const origLineRes = await client.query('SELECT * FROM sale_lines WHERE id = $1 AND sale_id = $2', [
        lineDto.sale_line_id,
        dto.sale_id,
      ]);
      if (origLineRes.rows.length === 0) {
        throw new ReturnsRepoError(`Sale line '${lineDto.sale_line_id}' not found on sale '${dto.sale_id}'`, 404);
      }
      const origLine = origLineRes.rows[0] as Record<string, unknown>;
      const origQty = Number(origLine['quantity'] ?? 0);
      const unitPrice = Number(origLine['unit_price'] ?? 0);
      const costPrice = Number(origLine['cost_price_snapshot'] ?? 0);

      const prevRetRes = await client.query(
        'SELECT COALESCE(SUM(quantity), 0) AS ret_qty FROM sales_return_lines WHERE sale_line_id = $1',
        [lineDto.sale_line_id]
      );
      const prevRetQty = Number(prevRetRes.rows[0]?.['ret_qty'] ?? 0);
      const maxAvailable = origQty - prevRetQty;

      if (lineDto.quantity > maxAvailable) {
        throw new ReturnsRepoError(
          `Cannot return ${lineDto.quantity} units of '${origLine['product_name_snapshot']}': max returnable is ${maxAvailable}`,
          400
        );
      }

      const lineTotal = unitPrice * lineDto.quantity;
      totalReturnAmount += lineTotal;

      preparedReturnLines.push({
        sale_line_id: lineDto.sale_line_id,
        product_id: origLine['product_id'] as string,
        product_name: origLine['product_name_snapshot'] as string,
        sku: origLine['sku_snapshot'] as string,
        unit_price: unitPrice,
        cost_price: costPrice,
        quantity: lineDto.quantity,
        line_total: lineTotal,
      });
    }

    // CL-4A: Fail-fast walk-in CREDIT rejection before any mutation
    if (refundMethod === 'CREDIT' && !customerId) {
      throw new ReturnsRepoError(
        'CREDIT refund requires a registered customer on the original sale',
        422
      );
    }

    // CL-4A: Validate original sale monetary values & classify sale_payments into 5 mutually exclusive buckets
    const saleTotalAmount = Number(sale['total_amount'] ?? 0);
    const salePaidAmount = Number(sale['paid_amount'] ?? 0);
    const saleChangeAmount = Number(sale['change_amount'] ?? 0);
    if (
      !Number.isSafeInteger(saleTotalAmount) || saleTotalAmount < 0 ||
      !Number.isSafeInteger(salePaidAmount) || salePaidAmount < 0 ||
      !Number.isSafeInteger(saleChangeAmount) || saleChangeAmount < 0 ||
      salePaidAmount > saleTotalAmount
    ) {
      throw new ReturnsRepoError('Original sale monetary fields are invalid or exceed safe integer bounds', 422);
    }

    const payClassRes = await client.query<{
      invalid_rows: string;
      advance_sum: string;
      exchange_sum: string;
      raw_tender_sum: string;
    }>(
      `SELECT
         COUNT(*) FILTER (
           WHERE payment_method IS NULL
              OR amount IS NULL
              OR payment_method NOT IN ('CASH','CARD','BANK_TRANSFER','EASYPAISA','JAZZCASH','OTHER','CREDIT')
              OR (payment_method = 'CREDIT' AND amount < 0)
              OR (payment_method <> 'CREDIT' AND amount <= 0)
              OR (payment_method = 'OTHER' AND notes IS NOT NULL AND btrim(notes) <> ''
                  AND notes NOT LIKE 'Customer Advance Applied:%'
                  AND notes NOT LIKE 'Exchange Return Offset:%')
         )::INT AS invalid_rows,
         COALESCE(SUM(amount) FILTER (
           WHERE payment_method = 'OTHER' AND notes LIKE 'Customer Advance Applied:%' AND amount > 0
         ), 0)::BIGINT AS advance_sum,
         COALESCE(SUM(amount) FILTER (
           WHERE payment_method = 'OTHER' AND notes LIKE 'Exchange Return Offset:%' AND amount > 0
         ), 0)::BIGINT AS exchange_sum,
         COALESCE(SUM(amount) FILTER (
           WHERE (payment_method IN ('CASH','CARD','BANK_TRANSFER','EASYPAISA','JAZZCASH') AND amount > 0)
              OR (payment_method = 'OTHER' AND (notes IS NULL OR btrim(notes) = '') AND amount > 0)
         ), 0)::BIGINT AS raw_tender_sum
       FROM sale_payments
       WHERE sale_id = $1`,
      [dto.sale_id]
    );
    const pRow = payClassRes.rows[0];
    const invalidPayRows = Number(pRow?.invalid_rows ?? 0);
    const saleA = Number(pRow?.advance_sum ?? 0);
    const saleX = Number(pRow?.exchange_sum ?? 0);
    const rawTender = Number(pRow?.raw_tender_sum ?? 0);

    if (
      invalidPayRows > 0 ||
      !Number.isSafeInteger(saleA) || saleA < 0 ||
      !Number.isSafeInteger(saleX) || saleX < 0 ||
      !Number.isSafeInteger(rawTender) || rawTender < 0 ||
      saleChangeAmount > rawTender
    ) {
      throw new ReturnsRepoError('Original sale payment records are malformed or ambiguous; refund blocked', 422);
    }

    const saleT = rawTender - saleChangeAmount;
    if (saleA + saleX + saleT !== salePaidAmount) {
      throw new ReturnsRepoError(
        `Original sale payment reconciliation failed (A=${saleA} + X=${saleX} + T=${saleT} != paid=${salePaidAmount}); refund blocked`,
        422
      );
    }

    const saleU = customerId ? saleTotalAmount - salePaidAmount : 0;

    // CL-4A: Compute cumulative prior eligible returns (excluding EXCHANGE_OFFSET) under locked sales row
    const priorRetRes = await client.query<{ prior_eligible: string }>(
      `SELECT COALESCE(SUM(total_amount), 0)::BIGINT AS prior_eligible
       FROM sales_returns
       WHERE sale_id = $1
         AND refund_method IN ('CASH', 'CREDIT', 'CUSTOMER_CREDIT')`,
      [dto.sale_id]
    );
    const priorEligible = Number(priorRetRes.rows[0]?.prior_eligible ?? 0);
    const remU = Math.max(0, saleU - priorEligible);
    const remA = customerId ? Math.max(0, saleA - Math.max(0, priorEligible - saleU)) : 0;
    const remX = customerId ? Math.max(0, saleX - Math.max(0, priorEligible - saleU - saleA)) : 0;
    const remT = Math.max(0, saleT - Math.max(0, priorEligible - saleU - saleA - saleX));
    const totalRemainingCap = remU + remA + remX + remT;

    if (totalReturnAmount > totalRemainingCap) {
      throw new ReturnsRepoError(
        `Cannot process return of Rs ${totalReturnAmount}: only Rs ${totalRemainingCap} of eligible sale capacity remains`,
        422
      );
    }

    const unpaidReversed = customerId ? Math.min(totalReturnAmount, remU) : 0;
    const afterU = totalReturnAmount - unpaidReversed;
    const advanceRestored = customerId ? Math.min(afterU, remA) : 0;
    const afterA = afterU - advanceRestored;
    const exchangeOffsetRestored = customerId ? Math.min(afterA, remX) : 0;
    const tenderPortion = afterA - exchangeOffsetRestored;
    const tenderCreditIssued = refundMethod === 'CREDIT' ? tenderPortion : 0;
    const fundedOutflow = refundMethod === 'CASH' ? tenderPortion : 0;

    if (refundMethod === 'CASH' && fundedOutflow > remT) {
      throw new ReturnsRepoError(
        `Cannot refund Rs ${fundedOutflow} in CASH: only Rs ${remT} of retained tender remains refundable`,
        422
      );
    }

    // 3. Generate Return Number (RET-BRANCH-YYYYMM-SEQ)
    const branchCodeRes = await client.query('SELECT code FROM branches WHERE id = $1', [branchId]);
    const branchCode = (branchCodeRes.rows[0]?.['code'] as string) || 'MAIN';
    const period = getPeriodYYYYMM();

    const seqRes = await client.query(
      `INSERT INTO counters (name, value) VALUES ($1, 2)
       ON CONFLICT (name) DO UPDATE SET value = counters.value + 1
       RETURNING value - 1`,
      [`return_seq_${branchId}_${period}`]
    );
    const seqVal = Number(Object.values((seqRes.rows[0] as Record<string, unknown>) ?? {})[0] ?? 1);
    const returnNumber = `RET-${branchCode}-${period}-${String(seqVal).padStart(6, '0')}`;

    const returnId = uuidv4();
    const now = new Date().toISOString();
    // Note: refundMethod is resolved at the top of createSalesReturn() via validateRefundMethod()
    // (Phase 1 fix — moved before any DB writes to ensure fail-fast on unsupported methods)

    // 4. Insert sales_returns header (with durable CL-4A 5-component allocation)
    await client.query(
      `INSERT INTO sales_returns (
         id, return_number, sale_id, branch_id, customer_id, customer_name_snapshot,
         total_amount, refund_method, status, reason, notes, performed_by, created_at, updated_at,
         unpaid_reversed, advance_restored, exchange_offset_restored, tender_credit_issued, funded_outflow
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'COMPLETED', $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        returnId,
        returnNumber,
        dto.sale_id,
        branchId,
        customerId,
        customerName,
        totalReturnAmount,
        refundMethod,
        dto.reason ?? null,
        dto.notes ?? null,
        userId ?? null,
        now,
        now,
        unpaidReversed,
        advanceRestored,
        exchangeOffsetRestored,
        tenderCreditIssued,
        fundedOutflow,
      ]
    );

    // 5. Insert sales_return_lines & Restore Stock
    const insertedReturnLines: SalesReturnLine[] = [];
    // Collect domain stock movements for sync event
    const syncStockMovements: Array<{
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
    }> = [];

    for (const rLine of preparedReturnLines) {
      const returnLineId = uuidv4();

      await client.query(
        `INSERT INTO sales_return_lines (
           id, return_id, sale_line_id, product_id, product_name_snapshot, sku_snapshot,
           unit_price, quantity, return_amount, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          returnLineId,
          returnId,
          rLine.sale_line_id,
          rLine.product_id,
          rLine.product_name,
          rLine.sku,
          rLine.unit_price,
          rLine.quantity,
          rLine.line_total,
          now,
        ]
      );

      // Restore Stock (IN)
      // P5 fix: Use atomic relative UPDATE (quantity = quantity + $1) instead of read-then-write.
      // Eliminates the race condition where concurrent operations could read the same
      // pre-restoration quantity. RETURNING gives us before/after for the movement record.
      const stockRestoreRes = await client.query(
        `UPDATE stock
           SET quantity = quantity + $1, updated_at = $2
           WHERE product_id = $3 AND branch_id = $4
           RETURNING (quantity - $1) AS previous_stock, quantity AS new_stock`,
        [rLine.quantity, now, rLine.product_id, branchId]
      );

      if (stockRestoreRes.rowCount === 0) {
        throw new ReturnsRepoError(
          `Stock record not found for product '${rLine.product_name}' at branch '${branchId}'. ` +
          `Cannot restore stock without an existing stock row.`,
          400
        );
      }

      const restoreRow = stockRestoreRes.rows[0] as Record<string, unknown>;
      const currentStock = Number(restoreRow['previous_stock'] ?? 0);
      const newStock = Number(restoreRow['new_stock'] ?? 0);

      // Insert stock_movements (IN)
      const mvId = uuidv4();
      const reasonStr = `Sales Return ${returnNumber}`;
      await client.query(
        `INSERT INTO stock_movements (
           id, product_id, branch_id, movement_type, quantity, previous_stock, resulting_stock,
           reason, performed_by, reference_id, created_at
         ) VALUES ($1, $2, $3, 'IN', $4, $5, $6, $7, $8, $9, $10)`,
        [mvId, rLine.product_id, branchId, rLine.quantity, currentStock, newStock, reasonStr, userId ?? null, returnId, now]
      );

      syncStockMovements.push({
        id: mvId,
        product_id: rLine.product_id,
        branch_id: branchId,
        movement_type: 'IN',
        quantity: rLine.quantity,
        previous_stock: currentStock,
        resulting_stock: newStock,
        reason: reasonStr,
        performed_by: userId ?? null,
        reference_id: returnId,
        created_at: now,
      });

      insertedReturnLines.push({
        id: returnLineId,
        return_id: returnId,
        sale_line_id: rLine.sale_line_id,
        product_id: rLine.product_id,
        product_name_snapshot: rLine.product_name,
        sku_snapshot: rLine.sku,
        unit_price: rLine.unit_price,
        quantity: rLine.quantity,
        return_amount: rLine.line_total,
        created_at: now,
      });
    }

    // 6. Handle Customer Balance & Cash Refunds
    let customerBalanceAfter: number | null = null;
    let cashRefunded: number | null = null;
    let syncCashMovement: Record<string, unknown> | null = null;
    let syncCustomerLedgerEntry: Record<string, unknown> | null = null;

    if (refundMethod === 'CREDIT' && customerId) {
      // Customer row is already locked FOR UPDATE above (Phase C3).
      const outRes = await client.query(
        'SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1',
        [customerId]
      );
      const currentBal = Number((outRes.rows[0] as Record<string, unknown>)?.['bal'] ?? 0);
      const newBal = currentBal - totalReturnAmount;
      customerBalanceAfter = newBal;

      const ledgerId = uuidv4();
      const desc = `Sales Return Refund ${returnNumber}`;
      await client.query(
        `INSERT INTO customer_ledger_entries (
           id, customer_id, reference_id, reference_number, entry_type, debit, credit,
           balance_after, description, performed_by, created_at
         ) VALUES ($1, $2, $3, $4, 'RETURN', 0, $5, $6, $7, $8, $9)`,
        [ledgerId, customerId, returnId, returnNumber, totalReturnAmount, newBal, desc, userId ?? null, now]
      );

      syncCustomerLedgerEntry = {
        id: ledgerId,
        customer_id: customerId,
        reference_id: returnId,
        reference_number: returnNumber,
        entry_type: 'ADJUSTMENT',
        debit: 0,
        credit: totalReturnAmount,
        balance_after: newBal,
        description: desc,
        performed_by: userId ?? null,
        created_at: now,
      };
    } else if (refundMethod === 'CASH') {
      cashRefunded = fundedOutflow;
      if (fundedOutflow > 0) {
        const openSessRes = await client.query(
          "SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1 FOR UPDATE",
          [branchId]
        );
        const sessionId = ((openSessRes.rows[0] as Record<string, unknown>)?.['id'] as string) ?? null;

        if (!sessionId) {
          throw new ReturnsRepoError(
            'No open cash session found for this branch. Please open a cash session before processing cash refunds.',
            400
          );
        }

        const cashMvId = uuidv4();
        const desc = `Sales Return Cash Refund ${returnNumber}`;
        await client.query(
          `INSERT INTO cash_movements (
             id, session_id, branch_id, movement_type, direction, amount, reference_id, reference_number,
             payment_method, description, performed_by, created_at
           ) VALUES ($1, $2, $3, 'RETURN_REFUND', 'OUT', $4, $5, $6, 'CASH', $7, $8, $9)`,
          [cashMvId, sessionId, branchId, fundedOutflow, returnId, returnNumber, desc, userId ?? null, now]
        );

        syncCashMovement = {
          id: cashMvId,
          session_id: sessionId,
          branch_id: branchId,
          movement_type: 'SALE_PAYMENT',
          direction: 'OUT',
          amount: fundedOutflow,
          reference_id: returnId,
          reference_number: returnNumber,
          payment_method: 'CASH',
          description: desc,
          performed_by: userId ?? null,
          performed_by_name: null,
          created_at: now,
        };
      }

      // CL-4A: Registered-customer CASH return posts RETURN CR = totalReturnAmount
      // and (when fundedOutflow > 0) ADJUSTMENT DR = fundedOutflow so net debt drops by unpaidReversed + advanceRestored + exchangeOffsetRestored.
      if (customerId) {
        const outRes = await client.query(
          'SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1',
          [customerId]
        );
        const currentBal = Number((outRes.rows[0] as Record<string, unknown>)?.['bal'] ?? 0);
        const balAfterReturn = currentBal - totalReturnAmount;
        const retLedgerId = uuidv4();
        await client.query(
          `INSERT INTO customer_ledger_entries (
             id, customer_id, reference_id, reference_number, entry_type, debit, credit,
             balance_after, description, performed_by, created_at
           ) VALUES ($1, $2, $3, $4, 'RETURN', 0, $5, $6, $7, $8, $9)`,
          [retLedgerId, customerId, returnId, returnNumber, totalReturnAmount, balAfterReturn, `Sales Return ${returnNumber}`, userId ?? null, now]
        );
        if (fundedOutflow > 0) {
          const balAfterAdj = balAfterReturn + fundedOutflow;
          await client.query(
            `INSERT INTO customer_ledger_entries (
               id, customer_id, reference_id, reference_number, entry_type, debit, credit,
               balance_after, description, performed_by, created_at
             ) VALUES ($1, $2, $3, $4, 'ADJUSTMENT', $5, 0, $6, $7, $8, $9)`,
            [uuidv4(), customerId, returnId, returnNumber, fundedOutflow, balAfterAdj, `CASH refund paid for Sales Return ${returnNumber}`, userId ?? null, now]
          );
          customerBalanceAfter = balAfterAdj;
        } else {
          customerBalanceAfter = balAfterReturn;
        }
      }
    }

    // Check whether the entire sale is fully refunded across all sale_lines
    const allLinesRes = await client.query<{
      id: string;
      orig_qty: string | number;
      returned_qty: string | number;
    }>(
      `SELECT sl.id, sl.quantity AS orig_qty, COALESCE(SUM(srl.quantity), 0)::BIGINT AS returned_qty
       FROM sale_lines sl
       LEFT JOIN sales_return_lines srl ON srl.sale_line_id = sl.id
       WHERE sl.sale_id = $1
       GROUP BY sl.id, sl.quantity`,
      [dto.sale_id]
    );
    const isFullyRefunded = allLinesRes.rows.length > 0 && allLinesRes.rows.every(
      (r) => Number(r.returned_qty) >= Number(r.orig_qty)
    );

    const salesReturn: SalesReturn = {
      id: returnId,
      return_number: returnNumber,
      sale_id: dto.sale_id,
      branch_id: branchId,
      customer_id: customerId,
      customer_name_snapshot: customerName,
      total_amount: totalReturnAmount,
      refund_method: refundMethod === 'CREDIT' ? 'CUSTOMER_CREDIT' : refundMethod,
      status: 'COMPLETED',
      reason: dto.reason ?? null,
      notes: dto.notes ?? null,
      performed_by: userId ?? null,
      created_at: now,
      updated_at: now,
    };

    // Gate 3 (G3-RET-02 / G3-SYNC-01 / Phase 1.2 P1-SYNC-PAYLOAD-MISMATCH):
    // Emit canonical SalesReturnSyncEventDto matching desktop ChangeApplier contract exactly:
    // { sales_return, lines, stock_movements, cash_movement, customer_ledger_entry, is_fully_refunded }
    await writeChangeLogEntry(client, {
      organizationId,
      branchId,
      eventType: 'SALES_RETURN_CREATED',
      entityType: 'sales_return',
      entityId: returnId,
      payloadStr: JSON.stringify({
        sales_return: salesReturn,
        lines: insertedReturnLines,
        stock_movements: syncStockMovements,
        cash_movement: syncCashMovement,
        customer_ledger_entry: syncCustomerLedgerEntry,
        is_fully_refunded: isFullyRefunded,
      }),
    });

    await client.query('COMMIT');

    return {
      sales_return: salesReturn,
      lines: insertedReturnLines,
      customer_balance_after: customerBalanceAfter,
      cash_refunded: cashRefunded,
      unpaid_reversed: unpaidReversed,
      advance_restored: advanceRestored,
      exchange_offset_restored: exchangeOffsetRestored,
      tender_credit_issued: tenderCreditIssued,
      funded_outflow: fundedOutflow,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    throw err;
  } finally {
    client.release(rollbackErr);
  }
}

export async function listSalesReturns(
  pool: Pool,
  filter?: SalesReturnFilterDto
): Promise<SalesReturn[]> {
  let query = `
    SELECT * FROM (
      SELECT
        sr.id::TEXT                                     AS id,
        sr.return_number::TEXT                          AS return_number,
        sr.sale_id::TEXT                                AS sale_id,
        sr.branch_id::TEXT                              AS branch_id,
        sr.customer_id::TEXT                            AS customer_id,
        sr.customer_name_snapshot::TEXT                 AS customer_name_snapshot,
        sr.total_amount::BIGINT                         AS total_amount,
        sr.refund_method::TEXT                          AS refund_method,
        sr.status::TEXT                                 AS status,
        sr.reason::TEXT                                 AS reason,
        sr.notes::TEXT                                  AS notes,
        sr.performed_by::TEXT                           AS performed_by,
        sr.created_at::TEXT                             AS created_at,
        sr.updated_at::TEXT                             AS updated_at
      FROM sales_returns sr

      UNION ALL

      SELECT
        vr.id::TEXT                                     AS id,
        vr.return_number::TEXT                          AS return_number,
        vr.voucher_id::TEXT                             AS sale_id,
        vr.branch_id::TEXT                              AS branch_id,
        v.customer_id::TEXT                             AS customer_id,
        COALESCE(v.customer_name_snapshot, 'Walk-in Customer')::TEXT AS customer_name_snapshot,
        vr.return_amount::BIGINT                        AS total_amount,
        vr.refund_method::TEXT                          AS refund_method,
        'COMPLETED'::TEXT                               AS status,
        vr.reason::TEXT                                 AS reason,
        COALESCE(NULLIF(vr.notes, ''), 'Voucher Return (' || vr.inventory_review_status || ')')::TEXT AS notes,
        vr.performed_by::TEXT                           AS performed_by,
        vr.created_at::TEXT                             AS created_at,
        vr.updated_at::TEXT                             AS updated_at
      FROM pos_voucher_returns vr
      LEFT JOIN pos_direct_vouchers v ON v.id = vr.voucher_id
    ) combined_returns
    WHERE 1=1
  `;
  const params: unknown[] = [];
  let pIdx = 1;

  if (filter?.branch_id) {
    query += ` AND branch_id = $${pIdx++}`;
    params.push(filter.branch_id);
  }
  if (filter?.customer_id) {
    query += ` AND customer_id = $${pIdx++}`;
    params.push(filter.customer_id);
  }
  if (filter?.sale_id) {
    query += ` AND sale_id = $${pIdx++}`;
    params.push(filter.sale_id);
  }
  if (filter?.start_date) {
    query += ` AND created_at >= $${pIdx++}`;
    params.push(filter.start_date);
  }
  if (filter?.end_date) {
    query += ` AND created_at <= $${pIdx++}`;
    params.push(filter.end_date);
  }

  const limit = Math.min(Math.max(Number(filter?.limit ?? 50) || 50, 1), 500);
  query += ` ORDER BY created_at DESC LIMIT ${limit}`;

  const res = await pool.query(query, params);
  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      id: row['id'] as string,
      return_number: row['return_number'] as string,
      sale_id: row['sale_id'] as string,
      branch_id: row['branch_id'] as string,
      customer_id: (row['customer_id'] as string | null) ?? null,
      customer_name_snapshot: (row['customer_name_snapshot'] as string | null) ?? null,
      total_amount: Number(row['total_amount'] ?? 0),
      refund_method: (row['refund_method'] as RefundMethod) ?? 'CASH',
      status: (row['status'] as ReturnStatus) ?? 'COMPLETED',
      reason: (row['reason'] as string | null) ?? null,
      notes: (row['notes'] as string | null) ?? null,
      performed_by: (row['performed_by'] as string | null) ?? null,
      created_at: row['created_at'] as string,
      updated_at: row['updated_at'] as string,
    };
  });
}
