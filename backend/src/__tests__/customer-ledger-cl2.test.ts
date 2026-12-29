/**
 * Stage CL-2 — Voucher Return Financial Integrity Tests (Mocked Pool — zero DB writes)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool, PoolClient } from 'pg';
import { returnVoucherTx, VoucherRepoError } from '../repositories/voucher.repo';
import { processVoucherReturn } from '../services/voucher.service';

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const BRANCH_ID = '00000000-0000-0000-0000-000000000002';
const CUST_ID = '11111111-1111-4111-8111-111111111111';
const VCH_ID = '22222222-2222-4222-8222-222222222222';

interface PersistedReturnRow {
  id: string;
  return_number: string;
  refund_method: string;
  return_amount: number;
  idempotency_key: string;
}

const PAID_REFUND_METHODS_SQL = new Set(['CASH', 'BANK', 'EASYPAISA', 'JAZZCASH']);

function createVoucherMockClient(opts: {
  customerId?: string | null;
  totalSaleAmount: number;
  paidAmount: number;
  deliveredQty?: number;
  returnedQty?: number;
  unitPrice?: number;
  seededReturnRows?: Array<{ refund_method: string; return_amount: number; idempotency_key?: string }>;
  initialCustomerBalance?: number;
  idempotentReplayRow?: Record<string, unknown> | null;
  failOnLedgerInsert?: boolean;
  failOnCashMovementInsert?: boolean;
  failAfterVoucherUpdate?: boolean;
}) {
  const events: string[] = [];
  const ledgerRows: Array<Record<string, unknown>> = [];
  const cashRows: Array<Record<string, unknown>> = [];
  const persistedReturnRows: PersistedReturnRow[] = (opts.seededReturnRows ?? []).map((r, idx) => ({
    id: `seed-ret-${idx + 1}`,
    return_number: `VRET-SEED-${idx + 1}`,
    refund_method: r.refund_method,
    return_amount: r.return_amount,
    idempotency_key: r.idempotency_key ?? `seed-ik-${idx + 1}`,
  }));
  const initialCustomerBalance = opts.initialCustomerBalance ?? 0;
  let capturedPriorRefundSql = '';
  const unitPrice = opts.unitPrice ?? opts.totalSaleAmount;

  const deriveCustomerBalance = (): number =>
    initialCustomerBalance +
    ledgerRows.reduce((sum, row) => sum + Number(row['debit'] ?? 0) - Number(row['credit'] ?? 0), 0);

  let txSnapshot: {
    ledgerRows: Array<Record<string, unknown>>;
    cashRows: Array<Record<string, unknown>>;
    persistedReturnRows: PersistedReturnRow[];
    returnedQty: number;
  } | null = null;

  const voucherRow = {
    id: VCH_ID,
    voucher_number: 'MAIN-VCH-202612-000054',
    organization_id: ORG_ID,
    branch_id: BRANCH_ID,
    voucher_type: 'DIRECT',
    customer_id: opts.customerId === undefined ? CUST_ID : opts.customerId,
    product_id: 'prod-1',
    product_name: 'SAMSUNG A02S',
    spec_category: 'BACK CAMERA',
    spec_brand: 'SAMSUNG',
    spec_company: 'NONE',
    spec_quality: 'A+',
    spec_color: 'NONE',
    voucher_qty: opts.deliveredQty ?? 1,
    delivered_qty: opts.deliveredQty ?? 1,
    returned_qty: opts.returnedQty ?? 0,
    voucher_sale_price: unitPrice,
    locked_purchase_price: 300,
    total_sale_amount: opts.totalSaleAmount,
    paid_amount: opts.paidAmount,
    status: 'DELIVERED',
    created_at: '2026-12-12T10:00:00Z',
    updated_at: '2026-12-12T10:00:00Z',
  };

  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN') {
      events.push('BEGIN');
      txSnapshot = {
        ledgerRows: ledgerRows.map((r) => ({ ...r })),
        cashRows: cashRows.map((r) => ({ ...r })),
        persistedReturnRows: persistedReturnRows.map((r) => ({ ...r })),
        returnedQty: voucherRow.returned_qty,
      };
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'COMMIT') {
      events.push('COMMIT');
      txSnapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      events.push('ROLLBACK');
      if (txSnapshot) {
        ledgerRows.length = 0;
        ledgerRows.push(...txSnapshot.ledgerRows);
        cashRows.length = 0;
        cashRows.push(...txSnapshot.cashRows);
        persistedReturnRows.length = 0;
        persistedReturnRows.push(...txSnapshot.persistedReturnRows);
        voucherRow.returned_qty = txSnapshot.returnedQty;
        txSnapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      events.push('ADVISORY_LOCK');
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM pos_voucher_returns WHERE branch_id = $1 AND idempotency_key = $2')) {
      if (opts.idempotentReplayRow) return { rows: [opts.idempotentReplayRow], rowCount: 1 };
      const existing = persistedReturnRows.find((r) => r.idempotency_key === String(params[1]));
      return existing ? { rows: [existing], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM pos_direct_vouchers WHERE id = $1 AND organization_id = $2 FOR UPDATE')) {
      events.push('LOCK_VOUCHER');
      return { rows: [{ ...voucherRow }], rowCount: 1 };
    }
    if (sql.includes('FROM pos_direct_vouchers WHERE id = $1')) {
      return { rows: [{ ...voucherRow }], rowCount: 1 };
    }
    if (sql.includes('FROM customers WHERE id = $1 FOR UPDATE')) {
      events.push('LOCK_CUSTOMER');
      return { rows: [{ id: CUST_ID }], rowCount: 1 };
    }
    if (sql.includes('FROM pos_voucher_returns') && sql.includes('prior_cash_digital_refunded')) {
      capturedPriorRefundSql = sql;
      // Compute aggregates strictly from persisted pos_voucher_returns rows using production SQL method rules.
      const priorCashDigitalRefunded = persistedReturnRows
        .filter((r) => PAID_REFUND_METHODS_SQL.has(r.refund_method))
        .reduce((sum, r) => sum + r.return_amount, 0);
      const priorCreditReturned = persistedReturnRows
        .filter((r) => r.refund_method === 'CUSTOMER_CREDIT')
        .reduce((sum, r) => sum + r.return_amount, 0);
      return {
        rows: [
          {
            prior_cash_digital_refunded: String(priorCashDigitalRefunded),
            prior_credit_returned: String(priorCreditReturned),
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM cash_sessions WHERE branch_id = $1')) {
      return { rows: [{ id: 'sess-1' }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO cash_movements')) {
      if (opts.failOnCashMovementInsert) throw new Error('Simulated cash_movements failure');
      events.push('INSERT_CASH');
      cashRows.push({ amount: Number(params[4]), direction: 'OUT' });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM customer_ledger_entries WHERE customer_id = $1')) {
      events.push('READ_LEDGER_BAL');
      return { rows: [{ balance: String(deriveCustomerBalance()) }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO customer_ledger_entries')) {
      if (opts.failOnLedgerInsert) throw new Error('Simulated ledger failure');
      const isReturn = sql.includes("'RETURN'");
      const isAdj = sql.includes("'ADJUSTMENT'");
      events.push(isReturn ? 'INSERT_LEDGER_RETURN' : 'INSERT_LEDGER_ADJUSTMENT');
      const debit = isAdj ? Number(params[4]) : 0;
      const credit = isReturn ? Number(params[4]) : 0;
      const prodBalanceAfter = Number(params[5]);
      ledgerRows.push({
        entry_type: isReturn ? 'RETURN' : isAdj ? 'ADJUSTMENT' : 'OTHER',
        debit,
        credit,
        balance_after: prodBalanceAfter,
        description: String(params[6]),
      });
      // Independently verify that production-supplied balance_after matches derived ledger sum
      assert.equal(prodBalanceAfter, deriveCustomerBalance());
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO pos_voucher_returns')) {
      events.push('INSERT_RETURN_ROW');
      const row: PersistedReturnRow = {
        id: String(params[0]),
        return_number: String(params[1]),
        return_amount: Number(params[18]),
        refund_method: String(params[19]),
        idempotency_key: String(params[25] ?? ''),
      };
      persistedReturnRows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE pos_direct_vouchers')) {
      events.push('UPDATE_VOUCHER_QTY');
      voucherRow.returned_qty += Number(params[0]);
      if (opts.failAfterVoucherUpdate) {
        throw new Error('Simulated post-voucher-update failure');
      }
      return { rows: [{ ...voucherRow }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    client: { query } as unknown as PoolClient,
    events,
    ledgerRows,
    cashRows,
    persistedReturnRows,
    getCustomerBalance: () => deriveCustomerBalance(),
    getReturnedQty: () => voucherRow.returned_qty,
    getCapturedPriorRefundSql: () => capturedPriorRefundSql,
  };
}

describe('Stage CL-2 — Voucher Return Financial Integrity', () => {
  it('1 & 2 & 9: fully paid voucher CASH & BANK refunds post paired RETURN CR + ADJUSTMENT DR under customer FOR UPDATE lock', async () => {
    const hCash = createVoucherMockClient({ totalSaleAmount: 600, paidAmount: 600, initialCustomerBalance: 499 });
    await returnVoucherTx(hCash.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CASH',
      idempotency_key: 'ik-1',
      performed_by: 'u-1',
    });
    assert.ok(hCash.events.indexOf('LOCK_VOUCHER') < hCash.events.indexOf('LOCK_CUSTOMER'));
    assert.ok(hCash.events.indexOf('LOCK_CUSTOMER') < hCash.events.indexOf('READ_LEDGER_BAL'));
    assert.equal(hCash.cashRows.length, 1);
    assert.equal(hCash.ledgerRows.length, 2);
    assert.equal(hCash.ledgerRows[0]!['entry_type'], 'RETURN');
    assert.equal(hCash.ledgerRows[0]!['credit'], 600);
    assert.equal(hCash.ledgerRows[0]!['balance_after'], -101);
    assert.equal(hCash.ledgerRows[1]!['entry_type'], 'ADJUSTMENT');
    assert.equal(hCash.ledgerRows[1]!['debit'], 600);
    assert.equal(hCash.ledgerRows[1]!['balance_after'], 499);

    // Digital (BANK) refund within cap -> 0 cash_movements, 2 paired ledger rows
    const hBank = createVoucherMockClient({ totalSaleAmount: 600, paidAmount: 600, initialCustomerBalance: 0 });
    await returnVoucherTx(hBank.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'BANK',
      idempotency_key: 'ik-2',
      performed_by: 'u-1',
    });
    assert.equal(hBank.cashRows.length, 0);
    assert.equal(hBank.ledgerRows.length, 2);
    assert.equal(hBank.ledgerRows[1]!['balance_after'], 0);
  });

  it('3 & 4 & 7: rejects CASH/digital refund when funded portion exceeds remaining paid cap (walk-in unpaid & prior refunds)', async () => {
    // Walk-in unpaid voucher (paidAmount = 0, no customer receivable) -> CASH rejected 422
    const hUnpaid = createVoucherMockClient({ customerId: null, totalSaleAmount: 600, paidAmount: 0 });
    await assert.rejects(
      () =>
        returnVoucherTx(hUnpaid.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-3',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
    assert.equal(hUnpaid.cashRows.length, 0);
    assert.equal(hUnpaid.ledgerRows.length, 0);

    // Fully-paid-minus-prior-refunds: paid 600, unpaid 0, prior cash refund 500 -> only 100 refundable; return 500 -> 422
    const hPrior = createVoucherMockClient({
      totalSaleAmount: 600,
      paidAmount: 600,
      deliveredQty: 2,
      unitPrice: 300,
      seededReturnRows: [{ refund_method: 'CASH', return_amount: 500 }],
    });
    await assert.rejects(
      () =>
        returnVoucherTx(hPrior.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-4',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
  });

  it('5 & 6: CUSTOMER_CREDIT reverses unpaid receivable and splits partially paid voucher without excess credit', async () => {
    // Unpaid voucher (600 unpaid, 0 paid) -> receivable reversal Rs 600
    const hUnpaidCr = createVoucherMockClient({ totalSaleAmount: 600, paidAmount: 0, initialCustomerBalance: 600 });
    await returnVoucherTx(hUnpaidCr.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-5',
      performed_by: 'u-1',
    });
    assert.equal(hUnpaidCr.ledgerRows.length, 1);
    assert.equal(hUnpaidCr.ledgerRows[0]!['credit'], 600);
    assert.equal(hUnpaidCr.ledgerRows[0]!['balance_after'], 0);
    assert.ok(String(hUnpaidCr.ledgerRows[0]!['description']).includes('receivable reversal'));

    // Partially paid voucher (10,000 total, 6,000 paid, 4,000 unpaid) -> split 4,000 reversal + 6,000 funded credit
    const hPart = createVoucherMockClient({ totalSaleAmount: 10000, paidAmount: 6000, initialCustomerBalance: 4000 });
    await returnVoucherTx(hPart.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-6',
      performed_by: 'u-1',
    });
    assert.equal(hPart.ledgerRows.length, 1);
    assert.equal(hPart.ledgerRows[0]!['credit'], 10000);
    assert.equal(hPart.ledgerRows[0]!['balance_after'], -6000);
    assert.ok(String(hPart.ledgerRows[0]!['description']).includes('receivable reversal Rs 4000 + funded credit Rs 6000'));
  });

  it('8 & 10 & 11 & 12: idempotent replay, walk-in (no customer lock/ledger), and error propagation on insert failure', async () => {
    // Idempotent replay -> no new ledger or cash rows
    const hReplay = createVoucherMockClient({
      totalSaleAmount: 600,
      paidAmount: 600,
      idempotentReplayRow: { id: 'ret-1', return_number: 'VRET-1', refund_method: 'CASH', return_amount: 600 },
    });
    const rep = await returnVoucherTx(hReplay.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CASH',
      idempotency_key: 'ik-rep',
      performed_by: 'u-1',
    });
    assert.equal(rep.idempotentReplay, true);
    assert.equal(hReplay.ledgerRows.length, 0);
    assert.equal(hReplay.cashRows.length, 0);

    // Walk-in customer (customerId = null) -> no customer lock, 0 ledger rows
    const hWalk = createVoucherMockClient({ customerId: null, totalSaleAmount: 600, paidAmount: 600 });
    await returnVoucherTx(hWalk.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CASH',
      idempotency_key: 'ik-walk',
      performed_by: 'u-1',
    });
    assert.equal(hWalk.events.includes('LOCK_CUSTOMER'), false);
    assert.equal(hWalk.ledgerRows.length, 0);
    assert.equal(hWalk.cashRows.length, 1);

    // Failure on ledger or cash insert throws (causing outer returnVoucher() transaction to ROLLBACK)
    const hFailLed = createVoucherMockClient({ totalSaleAmount: 600, paidAmount: 600, failOnLedgerInsert: true });
    await assert.rejects(() =>
      returnVoucherTx(hFailLed.client, {
        organization_id: ORG_ID,
        branch_id: BRANCH_ID,
        voucher_id: VCH_ID,
        return_type: 'RETURN',
        returned_qty: 1,
        refund_method: 'CASH',
        idempotency_key: 'ik-fail1',
        performed_by: 'u-1',
      })
    );
    const hFailCash = createVoucherMockClient({ totalSaleAmount: 600, paidAmount: 600, failOnCashMovementInsert: true });
    await assert.rejects(() =>
      returnVoucherTx(hFailCash.client, {
        organization_id: ORG_ID,
        branch_id: BRANCH_ID,
        voucher_id: VCH_ID,
        return_type: 'RETURN',
        returned_qty: 1,
        refund_method: 'CASH',
        idempotency_key: 'ik-fail2',
        performed_by: 'u-1',
      })
    );
  });

  it('CL2-AUD-01 multi-return matrix (10,000 total; 6,000 paid; 4,000 unpaid): enforces remaining paid & unpaid caps across all 5 cases', async () => {
    // Case 1: Prior Credit 6,000 -> Next Cash 5,000 -> REJECT 422 (only 4,000 paid capacity remains)
    const c1 = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      seededReturnRows: [{ refund_method: 'CUSTOMER_CREDIT', return_amount: 6000 }],
    });
    await assert.rejects(
      () =>
        returnVoucherTx(c1.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 5,
          refund_method: 'CASH',
          idempotency_key: 'ik-m1',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );

    // Case 2: Prior Credit 2,000 -> Next Credit 4,000 -> Reverse remaining unpaid 2,000 + issue 2,000 funded credit
    const c2 = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      seededReturnRows: [{ refund_method: 'CUSTOMER_CREDIT', return_amount: 2000 }],
      initialCustomerBalance: 2000,
    });
    await returnVoucherTx(c2.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-m2',
      performed_by: 'u-1',
    });
    assert.equal(c2.ledgerRows[0]!['credit'], 4000);
    assert.equal(c2.ledgerRows[0]!['balance_after'], -2000);
    assert.ok(String(c2.ledgerRows[0]!['description']).includes('receivable reversal Rs 2000 + funded credit Rs 2000'));

    // Case 3: Prior Cash 4,000 (already reversed 4,000 unpaid, 0 funded) -> Next Credit 6,000 -> 0 unpaid reversal + 6,000 funded credit
    const c3 = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      seededReturnRows: [{ refund_method: 'CASH', return_amount: 4000 }],
      initialCustomerBalance: 0,
    });
    await returnVoucherTx(c3.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 6,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-m3',
      performed_by: 'u-1',
    });
    assert.equal(c3.ledgerRows[0]!['credit'], 6000);
    assert.equal(c3.ledgerRows[0]!['balance_after'], -6000);
    assert.ok(String(c3.ledgerRows[0]!['description']).includes('Voucher return credit for'));

    // Case 4: Prior Credit 6,000 -> Next Cash 4,000 -> ACCEPT exactly 4,000
    const c4 = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      seededReturnRows: [{ refund_method: 'CUSTOMER_CREDIT', return_amount: 6000 }],
      initialCustomerBalance: -2000,
    });
    await returnVoucherTx(c4.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CASH',
      idempotency_key: 'ik-m4',
      performed_by: 'u-1',
    });
    assert.equal(c4.cashRows.length, 1);
    assert.equal(c4.cashRows[0]!['amount'], 4000);
    assert.equal(c4.ledgerRows.length, 2);
    assert.equal(c4.ledgerRows[1]!['balance_after'], -2000);

    // Case 5: Prior Cash 6,000 -> Next Cash 1 (unpaid 0) -> REJECT 422
    const c5 = createVoucherMockClient({
      totalSaleAmount: 6000,
      paidAmount: 6000,
      deliveredQty: 6000,
      unitPrice: 1,
      seededReturnRows: [{ refund_method: 'CASH', return_amount: 6000 }],
    });
    await assert.rejects(
      () =>
        returnVoucherTx(c5.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-m5',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
  });

  it('CL2-AUD-02 & CL2-AUD-03: unpaid-first allocation on CASH/digital refunds (Cases A & B) and explicit CUSTOMER_CREDIT SQL filter', async () => {
    // Case A: 10,000 total, 6,000 paid, 4,000 unpaid -> CASH return 2,000
    // Expected: unpaidReversal=2,000, fundedRefund=0, cash=0, RETURN CR 2,000, ADJUSTMENT=0, bal=2,000 DR
    const cA = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    await returnVoucherTx(cA.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: 'ik-ca',
      performed_by: 'u-1',
    });
    assert.equal(cA.cashRows.length, 0);
    assert.equal(cA.ledgerRows.length, 1);
    assert.equal(cA.ledgerRows[0]!['entry_type'], 'RETURN');
    assert.equal(cA.ledgerRows[0]!['credit'], 2000);
    assert.equal(cA.ledgerRows[0]!['balance_after'], 2000);
    // CL2-AUD-03: SQL must filter CUSTOMER_CREDIT explicitly (never lumping EXCHANGE_OFFSET)
    assert.ok(cA.getCapturedPriorRefundSql().includes("refund_method = 'CUSTOMER_CREDIT'"));

    // Case B: 10,000 total, 6,000 paid, 4,000 unpaid -> CASH return 6,000
    // Expected: unpaidReversal=4,000, fundedRefund=2,000, cash OUT=2,000, RETURN CR 6,000, ADJUSTMENT DR 2,000, bal=0
    const cB = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    await returnVoucherTx(cB.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 6,
      refund_method: 'CASH',
      idempotency_key: 'ik-cb',
      performed_by: 'u-1',
    });
    assert.equal(cB.cashRows.length, 1);
    assert.equal(cB.cashRows[0]!['amount'], 2000);
    assert.equal(cB.ledgerRows.length, 2);
    assert.equal(cB.ledgerRows[0]!['entry_type'], 'RETURN');
    assert.equal(cB.ledgerRows[0]!['credit'], 6000);
    assert.equal(cB.ledgerRows[1]!['entry_type'], 'ADJUSTMENT');
    assert.equal(cB.ledgerRows[1]!['debit'], 2000);
    assert.equal(cB.ledgerRows[1]!['balance_after'], 0);
  });

  it('CL2-AUD-05 & FIX-04-B: outer returnVoucher() wrapper executes BEGIN -> ROLLBACK (no COMMIT), releases client, and restores all transactional state', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 600,
      paidAmount: 600,
      initialCustomerBalance: 499,
      failOnLedgerInsert: true,
    });
    const txOps: string[] = [];
    let released = false;
    const wrappedClient = {
      query: async (sqlText: string, params?: unknown[]) => {
        const sql = sqlText.replace(/\s+/g, ' ').trim();
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          txOps.push(sql);
        }
        return (h.client as any).query(sqlText, params);
      },
      release: () => {
        released = true;
      },
    };
    const mockPool = { connect: async () => wrappedClient } as unknown as Pool;

    await assert.rejects(() =>
      processVoucherReturn(
        mockPool,
        {
          user_id: 'u-1',
          username: 'admin',
          role: 'ADMIN',
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          permissions: ['*'],
        } as any,
        VCH_ID,
        {
          branch_id: BRANCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-wrap-rb',
        }
      )
    );
    assert.deepEqual(txOps, ['BEGIN', 'ROLLBACK']);
    assert.equal(released, true);
    // Cash movement was inserted before ledger insert threw; ROLLBACK must restore all collections & balance
    assert.ok(h.events.includes('INSERT_CASH'));
    assert.equal(h.cashRows.length, 0);
    assert.equal(h.ledgerRows.length, 0);
    assert.equal(h.persistedReturnRows.length, 0);
    assert.equal(h.getReturnedQty(), 0);
    assert.equal(h.getCustomerBalance(), 499);
  });

  it('CL2-AUD-07 Scenario A (stateful): CASH 2,000 then CASH 5,000 on 10,000/6,000/4,000 voucher', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    // R1: CASH 2,000 -> unpaidReversal=2,000, fundedRefund=0, cash=0, RETURN CR 2,000, bal=2,000 DR
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: 'ik-sa-1',
      performed_by: 'u-1',
    });
    assert.equal(h.persistedReturnRows.length, 1);
    assert.equal(h.cashRows.length, 0);
    assert.equal(h.ledgerRows.length, 1);
    assert.equal(h.ledgerRows[0]!['entry_type'], 'RETURN');
    assert.equal(h.ledgerRows[0]!['credit'], 2000);
    assert.equal(h.getCustomerBalance(), 2000);

    // R2: CASH 5,000 -> unpaidReversal=2,000, fundedRefund=3,000, cash OUT=3,000, RETURN CR 5,000 + ADJ DR 3,000, bal=0
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 5,
      refund_method: 'CASH',
      idempotency_key: 'ik-sa-2',
      performed_by: 'u-1',
    });
    assert.equal(h.persistedReturnRows.length, 2);
    assert.equal(h.cashRows.length, 1);
    assert.equal(h.cashRows[0]!['amount'], 3000);
    assert.equal(h.ledgerRows.length, 3);
    assert.equal(h.ledgerRows[1]!['entry_type'], 'RETURN');
    assert.equal(h.ledgerRows[1]!['credit'], 5000);
    assert.equal(h.ledgerRows[2]!['entry_type'], 'ADJUSTMENT');
    assert.equal(h.ledgerRows[2]!['debit'], 3000);
    assert.equal(h.getCustomerBalance(), 0);
  });

  it('CL2-AUD-07 Scenario B (stateful): CASH 6,000 then CASH 4,000 caps cumulative funded refund at 6,000', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    // R1: CASH 6,000 -> unpaidReversal=4,000, fundedRefund=2,000, cash OUT=2,000, bal=0
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 6,
      refund_method: 'CASH',
      idempotency_key: 'ik-sb-1',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 1);
    assert.equal(h.cashRows[0]!['amount'], 2000);
    assert.equal(h.getCustomerBalance(), 0);

    // R2: CASH 4,000 -> unpaidReversal=0, fundedRefund=4,000, cash OUT=4,000, bal=0
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CASH',
      idempotency_key: 'ik-sb-2',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 2);
    assert.equal(h.cashRows[1]!['amount'], 4000);
    const totalCashOut = h.cashRows.reduce((s, r) => s + Number(r['amount']), 0);
    assert.equal(totalCashOut, 6000);
    assert.equal(h.getCustomerBalance(), 0);
  });

  it('CL2-AUD-07 Scenario C (stateful): CUSTOMER_CREDIT 6,000 then CASH 4,000 yields 2,000 CR final balance', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    // R1: CUSTOMER_CREDIT 6,000 -> unpaidReversal=4,000, fundedCredit=2,000, cash=0, bal=-2,000 CR
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 6,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-sc-1',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 0);
    assert.equal(h.ledgerRows.length, 1);
    assert.equal(h.ledgerRows[0]!['credit'], 6000);
    assert.equal(h.getCustomerBalance(), -2000);

    // R2: CASH 4,000 -> unpaidReversal=0, fundedRefund=4,000, cash OUT=4,000, bal=-2,000 CR
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CASH',
      idempotency_key: 'ik-sc-2',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 1);
    assert.equal(h.cashRows[0]!['amount'], 4000);
    assert.equal(h.ledgerRows.length, 3);
    assert.equal(h.ledgerRows[1]!['credit'], 4000);
    assert.equal(h.ledgerRows[2]!['debit'], 4000);
    assert.equal(h.getCustomerBalance(), -2000);
  });

  it('CL2-AUD-07 Scenario D (stateful): CASH 2,000 then CUSTOMER_CREDIT 5,000 allocates 4,000 unpaid + 3,000 funded credit', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    // R1: CASH 2,000 -> unpaidReversal=2,000, fundedRefund=0, cash=0, bal=2,000 DR
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: 'ik-sd-1',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 0);
    assert.equal(h.getCustomerBalance(), 2000);

    // R2: CUSTOMER_CREDIT 5,000 -> unpaidReversal=2,000, fundedCredit=3,000, cash=0, bal=-3,000 CR
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 5,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-sd-2',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 0);
    assert.equal(h.ledgerRows.length, 2);
    assert.equal(h.ledgerRows[1]!['credit'], 5000);
    assert.ok(String(h.ledgerRows[1]!['description']).includes('receivable reversal Rs 2000 + funded credit Rs 3000'));
    assert.equal(h.getCustomerBalance(), -3000);
  });

  it('CL2-AUD-07 Scenario E (stateful): EXCHANGE_OFFSET is excluded from cash/credit return-cap aggregates', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      returnedQty: 4,
      unitPrice: 1000,
      seededReturnRows: [{ refund_method: 'EXCHANGE_OFFSET', return_amount: 4000 }],
      initialCustomerBalance: 4000,
    });
    // CASH return of 6,000 should still see full remainingVoucherUnpaid=4,000 and remainingPaidRefundable=6,000
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 6,
      refund_method: 'CASH',
      idempotency_key: 'ik-se-1',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 1);
    assert.equal(h.cashRows[0]!['amount'], 2000);
    assert.equal(h.ledgerRows.length, 2);
    assert.equal(h.ledgerRows[0]!['credit'], 6000);
    assert.equal(h.ledgerRows[1]!['debit'], 2000);
    assert.equal(h.getCustomerBalance(), 0);
  });

  it('CL2-AUD-07 Scenario F (stateful): over-cap rejection after full funded consumption persists zero rows', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 12,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    // Consume all 4,000 unpaid + 6,000 paid via CASH 10,000
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 10,
      refund_method: 'CASH',
      idempotency_key: 'ik-sf-1',
      performed_by: 'u-1',
    });
    const rowsBefore = h.persistedReturnRows.length;
    const ledgerBefore = h.ledgerRows.length;
    const cashBefore = h.cashRows.length;
    const qtyBefore = h.getReturnedQty();

    // Next CASH 1,000 must reject 422 and persist nothing
    await assert.rejects(
      () =>
        returnVoucherTx(h.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-sf-2',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
    assert.equal(h.persistedReturnRows.length, rowsBefore);
    assert.equal(h.ledgerRows.length, ledgerBefore);
    assert.equal(h.cashRows.length, cashBefore);
    assert.equal(h.getReturnedQty(), qtyBefore);
  });

  it('CL2-AUD-07 Scenario G (stateful): mixed-method order independence preserves cumulative layers while differing in cash vs credit postings', async () => {
    // Order 1: CASH 2,000 then CUSTOMER_CREDIT 5,000 (total 7,000 -> 4,000 unpaid + 3,000 funded)
    const h1 = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    await returnVoucherTx(h1.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: 'ik-sg-1a',
      performed_by: 'u-1',
    });
    await returnVoucherTx(h1.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 5,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-sg-1b',
      performed_by: 'u-1',
    });

    // Order 2: CUSTOMER_CREDIT 5,000 then CASH 2,000 (total 7,000 -> 4,000 unpaid + 3,000 funded)
    const h2 = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    await returnVoucherTx(h2.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 5,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-sg-2a',
      performed_by: 'u-1',
    });
    await returnVoucherTx(h2.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: 'ik-sg-2b',
      performed_by: 'u-1',
    });

    // Both orders leave exactly 3,000 remaining paid capacity: a subsequent CASH 3,000 succeeds in both, CASH 4,000 would fail.
    await returnVoucherTx(h1.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 3,
      refund_method: 'CASH',
      idempotency_key: 'ik-sg-1c',
      performed_by: 'u-1',
    });
    await returnVoucherTx(h2.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 3,
      refund_method: 'CASH',
      idempotency_key: 'ik-sg-2c',
      performed_by: 'u-1',
    });

    // Individual final CASH transaction is 3,000 in BOTH orders
    assert.equal(h1.cashRows[h1.cashRows.length - 1]!['amount'], 3000);
    assert.equal(h2.cashRows[h2.cashRows.length - 1]!['amount'], 3000);

    // Order 1: cumulative cash OUT = 0 + 0 + 3,000 = 3,000; cumulative funded credit = 3,000; derived bal = -3,000 CR
    assert.equal(h1.cashRows.reduce((s, r) => s + Number(r['amount']), 0), 3000);
    assert.equal(h1.getCustomerBalance(), -3000);
    // Order 2: cumulative cash OUT = 0 + 2,000 + 3,000 = 5,000; cumulative funded credit = 1,000; derived bal = -1,000 CR
    assert.equal(h2.cashRows.reduce((s, r) => s + Number(r['amount']), 0), 5000);
    assert.equal(h2.getCustomerBalance(), -1000);
  });

  it('CL2-FIX-04 Walk-In Scenario W1 (stateful): partially paid walk-in (10,000/6,000) CASH 4,000 then CASH 3,000 rejects 422', async () => {
    const h = createVoucherMockClient({
      customerId: null,
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
    });
    // R1: CASH 4,000 -> cash OUT 4,000, remaining paid cap = 2,000, 0 ledger rows
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CASH',
      idempotency_key: 'ik-w1-1',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, 1);
    assert.equal(h.cashRows[0]!['amount'], 4000);
    assert.equal(h.ledgerRows.length, 0);
    assert.equal(h.persistedReturnRows.length, 1);
    assert.equal(h.getReturnedQty(), 4);

    // R2: CASH 3,000 -> exceeds remaining paid cap (2,000) -> REJECT 422, zero side effects
    await assert.rejects(
      () =>
        returnVoucherTx(h.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 3,
          refund_method: 'CASH',
          idempotency_key: 'ik-w1-2',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
    assert.equal(h.cashRows.length, 1);
    assert.equal(h.ledgerRows.length, 0);
    assert.equal(h.persistedReturnRows.length, 1);
    assert.equal(h.getReturnedQty(), 4);
  });

  it('CL2-FIX-04 Walk-In Scenario W2 (stateful): partially paid walk-in (10,000/6,000) CASH 2,000 + CASH 4,000 = 6,000 cap, then CASH 1,000 rejects 422', async () => {
    const h = createVoucherMockClient({
      customerId: null,
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 10,
      unitPrice: 1000,
    });
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: 'ik-w2-1',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows[0]!['amount'], 2000);

    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CASH',
      idempotency_key: 'ik-w2-2',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows[1]!['amount'], 4000);
    assert.equal(h.cashRows.reduce((s, r) => s + Number(r['amount']), 0), 6000);
    assert.equal(h.ledgerRows.length, 0);
    assert.equal(h.getReturnedQty(), 6);

    // R3: CASH 1,000 -> REJECT 422, zero side effects
    await assert.rejects(
      () =>
        returnVoucherTx(h.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-w2-3',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
    assert.equal(h.cashRows.length, 2);
    assert.equal(h.persistedReturnRows.length, 2);
    assert.equal(h.getReturnedQty(), 6);
  });

  it('CL2-FIX-04 Walk-In Scenario W3 (stateful): fully paid walk-in (10,000/10,000) CASH 4,000 + CASH 6,000 = 10,000, further funded return rejected', async () => {
    const h = createVoucherMockClient({
      customerId: null,
      totalSaleAmount: 10000,
      paidAmount: 10000,
      deliveredQty: 12,
      unitPrice: 1000,
    });
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 4,
      refund_method: 'CASH',
      idempotency_key: 'ik-w3-1',
      performed_by: 'u-1',
    });
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 6,
      refund_method: 'CASH',
      idempotency_key: 'ik-w3-2',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.reduce((s, r) => s + Number(r['amount']), 0), 10000);
    assert.equal(h.ledgerRows.length, 0);

    await assert.rejects(
      () =>
        returnVoucherTx(h.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 1,
          refund_method: 'CASH',
          idempotency_key: 'ik-w3-3',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
    assert.equal(h.cashRows.length, 2);
    assert.equal(h.ledgerRows.length, 0);
    assert.equal(h.getReturnedQty(), 10);
  });

  it('CL2-FIX-05A (stateful): rejects underfunded CUSTOMER_CREDIT (4,000 requested vs 2,000 available) with 422 and zero mutations, then accepts fully fundable 2,000', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 10000,
      paidAmount: 6000,
      deliveredQty: 12,
      unitPrice: 1000,
      initialCustomerBalance: 4000,
    });
    // Prior eligible return: CASH 8,000 -> consumes 4,000 unpaid + 4,000 paid -> remaining unpaid = 0, remaining paid = 2,000
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 8,
      refund_method: 'CASH',
      idempotency_key: 'ik-f05a-1',
      performed_by: 'u-1',
    });
    const cashBefore = h.cashRows.length;
    const ledgerBefore = h.ledgerRows.length;
    const returnsBefore = h.persistedReturnRows.length;
    const qtyBefore = h.getReturnedQty();
    const balBefore = h.getCustomerBalance();

    // Request CUSTOMER_CREDIT 4,000 when only 2,000 paid capacity remains -> REJECT 422, zero mutations
    await assert.rejects(
      () =>
        returnVoucherTx(h.client, {
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          voucher_id: VCH_ID,
          return_type: 'RETURN',
          returned_qty: 4,
          refund_method: 'CUSTOMER_CREDIT',
          idempotency_key: 'ik-f05a-2',
          performed_by: 'u-1',
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 422
    );
    assert.equal(h.cashRows.length, cashBefore);
    assert.equal(h.ledgerRows.length, ledgerBefore);
    assert.equal(h.persistedReturnRows.length, returnsBefore);
    assert.equal(h.getReturnedQty(), qtyBefore);
    assert.equal(h.getCustomerBalance(), balBefore);

    // Request CUSTOMER_CREDIT 2,000 (exact remaining capacity) -> SUCCEEDS
    await returnVoucherTx(h.client, {
      organization_id: ORG_ID,
      branch_id: BRANCH_ID,
      voucher_id: VCH_ID,
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: 'ik-f05a-3',
      performed_by: 'u-1',
    });
    assert.equal(h.cashRows.length, cashBefore);
    assert.equal(h.ledgerRows.length, ledgerBefore + 1);
    assert.equal(h.persistedReturnRows.length, returnsBefore + 1);
    assert.equal(h.getReturnedQty(), qtyBefore + 2);
    assert.equal(h.getCustomerBalance(), balBefore - 2000);
  });

  it('CL2-FIX-05B (stateful mock rollback): late failure after cash, ledger, return row, and voucher qty update restores all 4 state areas and derived balance', async () => {
    const h = createVoucherMockClient({
      totalSaleAmount: 600,
      paidAmount: 600,
      initialCustomerBalance: 499,
      failAfterVoucherUpdate: true,
    });
    const txOps: string[] = [];
    let released = false;
    const wrappedClient = {
      query: async (sqlText: string, params?: unknown[]) => {
        const sql = sqlText.replace(/\s+/g, ' ').trim();
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          txOps.push(sql);
        }
        return (h.client as any).query(sqlText, params);
      },
      release: () => {
        released = true;
      },
    };
    const mockPool = { connect: async () => wrappedClient } as unknown as Pool;

    await assert.rejects(
      () =>
        processVoucherReturn(
          mockPool,
          {
            user_id: 'u-1',
            username: 'admin',
            role: 'ADMIN',
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
            permissions: ['*'],
          } as any,
          VCH_ID,
          {
            branch_id: BRANCH_ID,
            return_type: 'RETURN',
            returned_qty: 1,
            refund_method: 'CASH',
            idempotency_key: 'ik-f05b-rb',
          }
        ),
      /Simulated post-voucher-update failure/
    );
    assert.deepEqual(txOps, ['BEGIN', 'ROLLBACK']);
    assert.equal(released, true);
    // Prove all 4 mutations actually occurred before ROLLBACK
    assert.ok(h.events.includes('INSERT_CASH'));
    assert.ok(h.events.includes('INSERT_LEDGER_RETURN'));
    assert.ok(h.events.includes('INSERT_LEDGER_ADJUSTMENT'));
    assert.ok(h.events.includes('INSERT_RETURN_ROW'));
    assert.ok(h.events.includes('UPDATE_VOUCHER_QTY'));
    // Prove ROLLBACK restored all 4 mutable state areas and derived customer balance
    assert.equal(h.cashRows.length, 0);
    assert.equal(h.ledgerRows.length, 0);
    assert.equal(h.persistedReturnRows.length, 0);
    assert.equal(h.getReturnedQty(), 0);
    assert.equal(h.getCustomerBalance(), 499);
  });
});
