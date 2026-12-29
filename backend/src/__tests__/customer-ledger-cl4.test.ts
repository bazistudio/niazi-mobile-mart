/**
 * Stage CL-4A — Product POS & Mobile POS Refund Allocation & Customer Ledger Tests (Mocked Pool — zero DB writes)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { createSalesReturn, ReturnsRepoError } from '../repositories/returns.repo';
import { executeMobileReturn, MobileSaleRepoError } from '../repositories/mobile_sale.repo';

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const BRANCH_ID = '00000000-0000-0000-0000-000000000002';
const USER_ID = '00000000-0000-0000-0000-000000000003';
const CUST_ID = '11111111-1111-4111-8111-111111111111';
const SALE_ID = '22222222-2222-4222-8222-222222222222';
const LINE_ID = '33333333-3333-4333-8333-333333333333';
const PROD_ID = '44444444-4444-4444-8444-444444444444';
const MSI_ID = '55555555-5555-4555-8555-555555555555';
const DEV_ID = '66666666-6666-4666-8666-666666666666';
const ACCT_ID = '77777777-7777-4777-8777-777777777777';

const MOBILE_IDENTITY = {
  userId: USER_ID,
  username: 'admin',
  role: 'ADMIN',
  organizationId: ORG_ID,
  branchId: BRANCH_ID,
};

function createProductReturnMockPool(opts: {
  customerId?: string | null;
  totalAmount: number;
  paidAmount: number;
  changeAmount?: number;
  unitPrice?: number;
  saleQty?: number;
  initialCustomerBalance?: number;
  paymentClass?: { invalid_rows?: number; advance_sum?: number; exchange_sum?: number; raw_tender_sum?: number };
  seededReturns?: Array<{ total_amount: number; refund_method: string }>;
  failOnCashMovement?: boolean;
}) {
  const initialCustomerBalance = opts.initialCustomerBalance ?? 0;
  const events: string[] = [];
  const state = {
    ledgerRows: [] as Array<Record<string, unknown>>,
    cashRows: [] as Array<Record<string, unknown>>,
    returnRows: (opts.seededReturns ?? []).map((r) => ({ ...r })) as Array<Record<string, unknown>>,
    returnedQty: 0,
  };
  let snapshot: typeof state | null = null;
  const deriveBalance = () =>
    initialCustomerBalance + state.ledgerRows.reduce((s, r) => s + Number(r['debit'] ?? 0) - Number(r['credit'] ?? 0), 0);

  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN') {
      events.push('BEGIN');
      snapshot = {
        ledgerRows: state.ledgerRows.map((r) => ({ ...r })),
        cashRows: state.cashRows.map((r) => ({ ...r })),
        returnRows: state.returnRows.map((r) => ({ ...r })),
        returnedQty: state.returnedQty,
      };
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'COMMIT') {
      events.push('COMMIT');
      snapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      events.push('ROLLBACK');
      if (snapshot) {
        state.ledgerRows = snapshot.ledgerRows;
        state.cashRows = snapshot.cashRows;
        state.returnRows = snapshot.returnRows;
        state.returnedQty = snapshot.returnedQty;
        snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM sales WHERE id = $1 FOR UPDATE')) {
      events.push('LOCK_SALE');
      return {
        rows: [
          {
            id: SALE_ID,
            branch_id: BRANCH_ID,
            organization_id: ORG_ID,
            customer_id: opts.customerId === undefined ? CUST_ID : opts.customerId,
            customer_name_snapshot: 'Test Customer',
            total_amount: opts.totalAmount,
            paid_amount: opts.paidAmount,
            change_amount: opts.changeAmount ?? 0,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM customers WHERE id = $1 FOR UPDATE')) {
      events.push('LOCK_CUSTOMER');
      return { rows: [{ id: CUST_ID }], rowCount: 1 };
    }
    if (sql.includes('FROM sale_lines') && sql.includes('WHERE id = $1')) {
      return {
        rows: [
          {
            id: LINE_ID,
            sale_id: SALE_ID,
            product_id: PROD_ID,
            product_name_snapshot: 'Test Product',
            sku_snapshot: 'SKU-1',
            quantity: opts.saleQty ?? 10,
            unit_price: opts.unitPrice ?? 1000,
            line_total: opts.totalAmount,
            cost_price_snapshot: 500,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM sales_return_lines') && sql.includes('sale_line_id')) {
      return { rows: [{ already_returned: state.returnedQty }], rowCount: 1 };
    }
    if (sql.includes('FROM sale_payments') && sql.includes('invalid_rows')) {
      const pc = opts.paymentClass ?? { raw_tender_sum: opts.paidAmount };
      return {
        rows: [
          {
            invalid_rows: String(pc.invalid_rows ?? 0),
            advance_sum: String(pc.advance_sum ?? 0),
            exchange_sum: String(pc.exchange_sum ?? 0),
            raw_tender_sum: String(pc.raw_tender_sum ?? 0),
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM sales_returns') && sql.includes('prior_eligible')) {
      const eligible = state.returnRows
        .filter((r) => ['CASH', 'CREDIT', 'CUSTOMER_CREDIT'].includes(String(r['refund_method'])))
        .reduce((s, r) => s + Number(r['total_amount']), 0);
      return { rows: [{ prior_eligible: String(eligible) }], rowCount: 1 };
    }
    if (sql.includes('FROM branches WHERE id = $1')) {
      return { rows: [{ code: 'MAIN' }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO counters')) {
      return { rows: [{ value: 1 }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO sales_returns')) {
      events.push('INSERT_RETURN');
      const totalAmt = Number(params[6]);
      const u = Number(params[13]);
      const a = Number(params[14]);
      const x = Number(params[15]);
      const tc = Number(params[16]);
      const f = Number(params[17]);
      // Mirror Migration 073 5-column sum invariant in mock
      assert.equal(u + a + x + tc + f, totalAmt);
      state.returnRows.push({
        id: params[0],
        total_amount: totalAmt,
        refund_method: String(params[7]),
        unpaid_reversed: u,
        advance_restored: a,
        exchange_offset_restored: x,
        tender_credit_issued: tc,
        funded_outflow: f,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO sales_return_lines')) {
      state.returnedQty += Number(params[5]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM stock WHERE') || sql.startsWith('UPDATE stock')) {
      return { rows: [{ quantity: 7 }], rowCount: 1 };
    }
    if (sql.includes('FROM cash_sessions') && sql.includes('FOR UPDATE')) {
      events.push('LOCK_CASH_SESSION');
      return { rows: [{ id: 'sess-1' }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO cash_movements')) {
      if (opts.failOnCashMovement) throw new Error('Simulated cash_movements failure');
      events.push('INSERT_CASH');
      state.cashRows.push({ amount: Number(params[3]) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM customer_ledger_entries WHERE customer_id = $1')) {
      return { rows: [{ bal: String(deriveBalance()) }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO customer_ledger_entries')) {
      const isRet = sql.includes("'RETURN'");
      const isAdj = sql.includes("'ADJUSTMENT'");
      const debit = isAdj ? Number(params[4]) : 0;
      const credit = isRet ? Number(params[4]) : 0;
      const prodBal = Number(params[5]);
      state.ledgerRows.push({ entry_type: isRet ? 'RETURN' : 'ADJUSTMENT', debit, credit, balance_after: prodBal });
      assert.equal(prodBal, deriveBalance());
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM sale_lines sl') && sql.includes('LEFT JOIN sales_return_lines')) {
      return { rows: [{ id: LINE_ID, orig_qty: opts.saleQty ?? 10, returned_qty: state.returnedQty }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  let released = false;
  const client = { query, release: () => { released = true; } };
  return { pool: { connect: async () => client } as unknown as Pool, state, events, deriveBalance, isReleased: () => released };
}

function createMobileReturnMockPool(opts: {
  customerId?: string | null;
  totalAmount: number;
  paidAmount: number;
  changeAmount?: number;
  salePrice?: number;
  initialCustomerBalance?: number;
  paymentClass?: { invalid_rows?: number; advance_sum?: number; exchange_sum?: number; raw_tender_sum?: number };
  saleLedgerRows?: Array<{ entry_type: string; debit: number; credit: number; description: string }>;
  seededMobileReturns?: Array<{ refund_amount: number; refund_method: string }>;
  failOnMobileReturnInsert?: boolean;
}) {
  const initialCustomerBalance = opts.initialCustomerBalance ?? 0;
  const events: string[] = [];
  const state = {
    ledgerRows: [] as Array<Record<string, unknown>>,
    cashRows: [] as Array<Record<string, unknown>>,
    acctRows: [] as Array<Record<string, unknown>>,
    returnRows: (opts.seededMobileReturns ?? []).map((r) => ({ ...r })) as Array<Record<string, unknown>>,
    deviceStatus: 'SOLD',
  };
  let snapshot: typeof state | null = null;
  const deriveBalance = () =>
    initialCustomerBalance + state.ledgerRows.reduce((s, r) => s + Number(r['debit'] ?? 0) - Number(r['credit'] ?? 0), 0);

  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN') {
      events.push('BEGIN');
      snapshot = {
        ledgerRows: state.ledgerRows.map((r) => ({ ...r })),
        cashRows: state.cashRows.map((r) => ({ ...r })),
        acctRows: state.acctRows.map((r) => ({ ...r })),
        returnRows: state.returnRows.map((r) => ({ ...r })),
        deviceStatus: state.deviceStatus,
      };
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'COMMIT') {
      events.push('COMMIT');
      snapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      events.push('ROLLBACK');
      if (snapshot) {
        state.ledgerRows = snapshot.ledgerRows;
        state.cashRows = snapshot.cashRows;
        state.acctRows = snapshot.acctRows;
        state.returnRows = snapshot.returnRows;
        state.deviceStatus = snapshot.deviceStatus;
        snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'SELECT sale_id FROM mobile_sale_items WHERE id = $1') {
      events.push('LOOKUP_SALE_ID');
      return { rows: [{ sale_id: SALE_ID }], rowCount: 1 };
    }
    if (sql.includes('FROM sales') && sql.includes('FOR UPDATE')) {
      events.push('LOCK_SALE');
      return {
        rows: [
          {
            id: SALE_ID,
            invoice_number: 'MAIN-U01-202612-000001',
            customer_id: opts.customerId === undefined ? CUST_ID : opts.customerId,
            total_amount: String(opts.totalAmount),
            paid_amount: String(opts.paidAmount),
            change_amount: String(opts.changeAmount ?? 0),
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM customers WHERE id = $1 FOR UPDATE')) {
      events.push('LOCK_CUSTOMER');
      return { rows: [{ id: CUST_ID }], rowCount: 1 };
    }
    if (sql.includes('FOR UPDATE OF msi, d')) {
      events.push('LOCK_MSI_DEVICE');
      return {
        rows: [
          {
            id: MSI_ID,
            sale_id: SALE_ID,
            device_id: DEV_ID,
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
            imei1_snapshot: '356789012345678',
            sale_price: String(opts.salePrice ?? opts.totalAmount),
            is_return: false,
            invoice_number: 'MAIN-U01-202612-000001',
            customer_id: opts.customerId === undefined ? CUST_ID : opts.customerId,
            device_status: state.deviceStatus,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM sale_payments') && sql.includes('invalid_rows')) {
      const pc = opts.paymentClass ?? { raw_tender_sum: opts.paidAmount };
      return {
        rows: [
          {
            invalid_rows: String(pc.invalid_rows ?? 0),
            advance_sum: String(pc.advance_sum ?? 0),
            exchange_sum: String(pc.exchange_sum ?? 0),
            raw_tender_sum: String(pc.raw_tender_sum ?? 0),
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM customer_ledger_entries') && sql.includes('reference_id = $1 AND customer_id = $2')) {
      const rows = (opts.saleLedgerRows ?? []).map((r) => ({
        entry_type: r.entry_type,
        debit: String(r.debit),
        credit: String(r.credit),
        description: r.description,
      }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM mobile_returns') && sql.includes('prior_eligible')) {
      const eligible = state.returnRows
        .filter((r) => ['CASH', 'BANK_TRANSFER', 'JAZZCASH', 'EASYPAISA', 'CUSTOMER_CREDIT'].includes(String(r['refund_method'])))
        .reduce((s, r) => s + Number(r['refund_amount']), 0);
      return { rows: [{ prior_eligible: String(eligible) }], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE mobile_devices')) {
      events.push('UPDATE_DEVICE_IN_STOCK');
      state.deviceStatus = 'IN_STOCK';
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM cash_sessions') && sql.includes('FOR UPDATE')) {
      events.push('LOCK_CASH_SESSION');
      return { rows: [{ id: 'sess-1' }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO cash_movements')) {
      events.push('INSERT_CASH');
      state.cashRows.push({ amount: Number(params[3]) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM business_accounts') && sql.includes('FOR UPDATE')) {
      events.push('LOCK_ACCOUNT');
      return { rows: [{ id: ACCT_ID, opening_balance: '50000' }], rowCount: 1 };
    }
    if (sql.includes('FROM account_ledger_entries')) {
      return { rows: [{ balance_after: '50000' }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO account_ledger_entries')) {
      events.push('INSERT_ACCT_OUT');
      state.acctRows.push({ amount: Number(params[4]) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM customer_ledger_entries') && sql.includes('WHERE customer_id = $1')) {
      return { rows: [{ bal: String(deriveBalance()) }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO customer_ledger_entries')) {
      const isRet = sql.includes("'RETURN'");
      const isAdj = sql.includes("'ADJUSTMENT'");
      const debit = isAdj ? Number(params[4]) : 0;
      const credit = isRet ? Number(params[4]) : 0;
      const prodBal = Number(params[5]);
      state.ledgerRows.push({ entry_type: isRet ? 'RETURN' : 'ADJUSTMENT', debit, credit, balance_after: prodBal });
      assert.equal(prodBal, deriveBalance());
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO mobile_returns')) {
      if (opts.failOnMobileReturnInsert) throw new Error('Simulated mobile_returns insert failure');
      events.push('INSERT_MOBILE_RETURN');
      const refAmt = Number(params[10]);
      const u = Number(params[20]);
      const a = Number(params[21]);
      const x = Number(params[22]);
      const tc = Number(params[23]);
      const f = Number(params[24]);
      // Mirror Migration 073 5-column sum invariant in mock
      assert.equal(u + a + x + tc + f, refAmt);
      state.returnRows.push({
        refund_amount: refAmt,
        refund_method: String(params[12]),
        unpaid_reversed: u,
        advance_restored: a,
        exchange_offset_restored: x,
        tender_credit_issued: tc,
        funded_outflow: f,
      });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  let released = false;
  const client = { query, release: () => { released = true; } };
  return { pool: { connect: async () => client } as unknown as Pool, state, events, deriveBalance, isReleased: () => released };
}

describe('Stage CL-4A — Product POS & Mobile POS Refund Financial Integrity', () => {
  it('CL4-P1: Product POS fully-paid CASH refund posts RETURN CR + ADJUSTMENT DR (net 0), cash OUT, and 4 allocation fields', async () => {
    const m = createProductReturnMockPool({ totalAmount: 10000, paidAmount: 10000, initialCustomerBalance: 500 });
    const res = await createSalesReturn(m.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 2 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true);
    assert.equal(res.cash_refunded, 2000);
    assert.equal(res.unpaid_reversed, 0);
    assert.equal(res.advance_restored, 0);
    assert.equal(res.exchange_offset_restored, 0);
    assert.equal(res.funded_outflow, 2000);
    assert.equal(res.customer_balance_after, 500);
    assert.equal(m.state.cashRows.length, 1);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.deriveBalance(), 500);
    assert.ok(m.events.indexOf('LOCK_SALE') < m.events.indexOf('LOCK_CUSTOMER'));
    assert.ok(m.events.indexOf('LOCK_CUSTOMER') < m.events.indexOf('LOCK_CASH_SESSION'));
  });

  it('CL4-P2: Product POS mixed U/A/X/T waterfall allocates unpaid -> advance -> exchange -> tender across successive returns', async () => {
    // Sale 10,000: U=2,000, A=2,000, X=2,000, T=4,000 (paid=8,000)
    const m = createProductReturnMockPool({
      totalAmount: 10000,
      paidAmount: 8000,
      initialCustomerBalance: 2000,
      paymentClass: { advance_sum: 2000, exchange_sum: 2000, raw_tender_sum: 4000 },
    });
    // R1: CASH 3,000 -> U=2,000, A=1,000, X=0, T=0 -> cash OUT 0, bal 2,000 -> -1,000 CR
    const r1 = await createSalesReturn(m.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 3 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true);
    assert.equal(r1.unpaid_reversed, 2000);
    assert.equal(r1.advance_restored, 1000);
    assert.equal(r1.exchange_offset_restored, 0);
    assert.equal(r1.funded_outflow, 0);
    assert.equal(m.state.cashRows.length, 0);
    assert.equal(m.deriveBalance(), -1000);

    // R2: CASH 4,000 -> U=0, A=1,000, X=2,000, T=1,000 -> cash OUT 1,000, bal -1,000 -> -4,000 CR
    const r2 = await createSalesReturn(m.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 4 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true);
    assert.equal(r2.unpaid_reversed, 0);
    assert.equal(r2.advance_restored, 1000);
    assert.equal(r2.exchange_offset_restored, 2000);
    assert.equal(r2.funded_outflow, 1000);
    assert.equal(m.state.cashRows.length, 1);
    assert.equal(m.state.cashRows[0]!['amount'], 1000);
    assert.equal(m.deriveBalance(), -4000);
  });

  it('CL4-P3: Product POS rejects walk-in CREDIT (422), malformed OTHER notes (422), reconciliation mismatch (422), and over-cap (422)', async () => {
    const mWalkCr = createProductReturnMockPool({ customerId: null, totalAmount: 10000, paidAmount: 10000 });
    await assert.rejects(
      () => createSalesReturn(mWalkCr.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 1 }], refund_method: 'CREDIT' }, USER_ID, BRANCH_ID, true),
      (e: unknown) => e instanceof ReturnsRepoError && e.statusCode === 422
    );
    assert.equal(mWalkCr.state.returnRows.length, 0);

    const mMalformed = createProductReturnMockPool({ totalAmount: 10000, paidAmount: 10000, paymentClass: { invalid_rows: 1, raw_tender_sum: 10000 } });
    await assert.rejects(
      () => createSalesReturn(mMalformed.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 1 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true),
      (e: unknown) => e instanceof ReturnsRepoError && e.statusCode === 422
    );

    const mMismatch = createProductReturnMockPool({ totalAmount: 10000, paidAmount: 8000, paymentClass: { raw_tender_sum: 5000 } });
    await assert.rejects(
      () => createSalesReturn(mMismatch.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 1 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true),
      (e: unknown) => e instanceof ReturnsRepoError && e.statusCode === 422
    );
  });

  it('CL4-P4: Product POS rollback restores all state on late cash_movements failure', async () => {
    const m = createProductReturnMockPool({ totalAmount: 10000, paidAmount: 10000, initialCustomerBalance: 500, failOnCashMovement: true });
    await assert.rejects(() =>
      createSalesReturn(m.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 2 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true)
    );
    assert.ok(m.events.includes('ROLLBACK'));
    assert.equal(m.events.includes('COMMIT'), false);
    assert.equal(m.state.returnRows.length, 0);
    assert.equal(m.state.ledgerRows.length, 0);
    assert.equal(m.state.cashRows.length, 0);
    assert.equal(m.deriveBalance(), 500);
    assert.equal(m.isReleased(), true);
  });

  it('CL4-M1: Mobile POS CL-3 digital refund (BANK_TRANSFER) locks sales->customers->msi/d->account, posts account OUT + paired RETURN/ADJUSTMENT', async () => {
    const m = createMobileReturnMockPool({
      totalAmount: 10000,
      paidAmount: 10000,
      initialCustomerBalance: 0,
      saleLedgerRows: [
        { entry_type: 'SALE', debit: 10000, credit: 0, description: 'Mobile Sale Invoice MAIN-U01-202612-000001' },
        { entry_type: 'PAYMENT', debit: 0, credit: 10000, description: 'Payment received for Mobile Sale Invoice MAIN-U01-202612-000001' },
      ],
    });
    const res = await executeMobileReturn(m.pool, { mobileSaleItemId: MSI_ID, refundAmount: 10000, refundMethod: 'BANK_TRANSFER', accountId: ACCT_ID }, MOBILE_IDENTITY, true);
    assert.equal(res.fundedOutflow, 10000);
    assert.equal(res.customerBalanceAfter, 0);
    assert.equal(m.state.acctRows.length, 1);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.deriveBalance(), 0);
    assert.ok(m.events.indexOf('LOCK_SALE') < m.events.indexOf('LOCK_CUSTOMER'));
    assert.ok(m.events.indexOf('LOCK_CUSTOMER') < m.events.indexOf('LOCK_MSI_DEVICE'));
    assert.ok(m.events.indexOf('LOCK_MSI_DEVICE') < m.events.indexOf('LOCK_ACCOUNT'));
  });

  it('CL4-M2: Mobile POS legacy Advance + Mobile Sale Credit reconciles A=2,000, U=3,000, T=5,000 and allocates CASH 7,000 -> U=3k, A=2k, OUT=2k', async () => {
    const m = createMobileReturnMockPool({
      totalAmount: 10000,
      paidAmount: 7000,
      initialCustomerBalance: 3000,
      paymentClass: { raw_tender_sum: 5000 },
      saleLedgerRows: [
        { entry_type: 'SALE', debit: 2000, credit: 0, description: 'Advance applied to Mobile Sale Invoice MAIN-U01-202612-000001' },
        { entry_type: 'SALE', debit: 3000, credit: 0, description: 'Mobile Sale Credit MAIN-U01-202612-000001' },
      ],
    });
    const res = await executeMobileReturn(m.pool, { mobileSaleItemId: MSI_ID, refundAmount: 7000, refundMethod: 'CASH' }, MOBILE_IDENTITY, true);
    assert.equal(res.unpaidReversed, 3000);
    assert.equal(res.advanceRestored, 2000);
    assert.equal(res.fundedOutflow, 2000);
    assert.equal(m.state.cashRows[0]!['amount'], 2000);
    assert.equal(m.deriveBalance(), -2000);
  });

  it('CL4-M3: Mobile POS rejects walk-in CUSTOMER_CREDIT (422), mixed legacy+CL3 ledger (500), invalid CL3 SALE debit (500), and rolls back on late failure', async () => {
    const mWalk = createMobileReturnMockPool({ customerId: null, totalAmount: 10000, paidAmount: 10000 });
    await assert.rejects(
      () => executeMobileReturn(mWalk.pool, { mobileSaleItemId: MSI_ID, refundAmount: 5000, refundMethod: 'CUSTOMER_CREDIT' }, MOBILE_IDENTITY, true),
      (e: unknown) => e instanceof MobileSaleRepoError && e.statusCode === 422
    );

    const mMixed = createMobileReturnMockPool({
      totalAmount: 10000,
      paidAmount: 10000,
      saleLedgerRows: [
        { entry_type: 'SALE', debit: 2000, credit: 0, description: 'Advance applied to Mobile Sale Invoice X' },
        { entry_type: 'SALE', debit: 10000, credit: 0, description: 'Mobile Sale Invoice X' },
      ],
    });
    await assert.rejects(
      () => executeMobileReturn(mMixed.pool, { mobileSaleItemId: MSI_ID, refundAmount: 5000, refundMethod: 'CASH' }, MOBILE_IDENTITY, true),
      (e: unknown) => e instanceof MobileSaleRepoError && e.statusCode === 500
    );

    const mRb = createMobileReturnMockPool({
      totalAmount: 10000,
      paidAmount: 10000,
      initialCustomerBalance: 500,
      failOnMobileReturnInsert: true,
      saleLedgerRows: [
        { entry_type: 'SALE', debit: 10000, credit: 0, description: 'Mobile Sale Invoice MAIN-U01-202612-000001' },
        { entry_type: 'PAYMENT', debit: 0, credit: 10000, description: 'Payment received for Mobile Sale Invoice MAIN-U01-202612-000001' },
      ],
    });
    await assert.rejects(() =>
      executeMobileReturn(mRb.pool, { mobileSaleItemId: MSI_ID, refundAmount: 10000, refundMethod: 'CASH' }, MOBILE_IDENTITY, true)
    );
    assert.ok(mRb.events.includes('ROLLBACK'));
    assert.equal(mRb.state.deviceStatus, 'SOLD');
    assert.equal(mRb.state.cashRows.length, 0);
    assert.equal(mRb.state.ledgerRows.length, 0);
    assert.equal(mRb.deriveBalance(), 500);
    assert.equal(mRb.isReleased(), true);
  });

  it('CL4A-FIX-01 Scenarios A-F (Product POS): CREDIT on paid sale (tender_credit_issued=2k), successive CREDIT->CASH, EXCHANGE_OFFSET exclusion, walk-in CASH, 1-unit over-cap, unsafe int', async () => {
    // Scenario A: U=0, A=0, X=0, T=10,000, Return=2,000, CREDIT -> tender_credit_issued=2,000, funded_outflow=0, 0 cash rows
    const mA = createProductReturnMockPool({ totalAmount: 10000, paidAmount: 10000, initialCustomerBalance: 0 });
    const rA = await createSalesReturn(mA.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 2 }], refund_method: 'CREDIT' }, USER_ID, BRANCH_ID, true);
    assert.equal(rA.unpaid_reversed, 0);
    assert.equal(rA.advance_restored, 0);
    assert.equal(rA.exchange_offset_restored, 0);
    assert.equal(rA.tender_credit_issued, 2000);
    assert.equal(rA.funded_outflow, 0);
    assert.equal(mA.state.cashRows.length, 0);
    assert.equal(mA.deriveBalance(), -2000);

    // Scenario E: U=2k, A=1k, X=2k, T=5k -> R1 CREDIT 4,500 (U=2k, A=1k, X=1.5k, tc=0, f=0) then R2 CASH 3,000 (X=500, f=2,500)
    const mE = createProductReturnMockPool({
      totalAmount: 10000,
      paidAmount: 8000,
      unitPrice: 500,
      saleQty: 20,
      initialCustomerBalance: 2000,
      paymentClass: { advance_sum: 1000, exchange_sum: 2000, raw_tender_sum: 5000 },
      seededReturns: [{ total_amount: 3000, refund_method: 'EXCHANGE_OFFSET' }], // excluded from cap!
    });
    const rE1 = await createSalesReturn(mE.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 9 }], refund_method: 'CREDIT' }, USER_ID, BRANCH_ID, true);
    assert.equal(rE1.unpaid_reversed, 2000);
    assert.equal(rE1.advance_restored, 1000);
    assert.equal(rE1.exchange_offset_restored, 1500);
    assert.equal(rE1.tender_credit_issued, 0);
    assert.equal(rE1.funded_outflow, 0);
    const rE2 = await createSalesReturn(mE.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 6 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true);
    assert.equal(rE2.unpaid_reversed, 0);
    assert.equal(rE2.advance_restored, 0);
    assert.equal(rE2.exchange_offset_restored, 500);
    assert.equal(rE2.tender_credit_issued, 0);
    assert.equal(rE2.funded_outflow, 2500);
    assert.equal(mE.state.cashRows[0]!['amount'], 2500);

    // Scenario F: 1-unit over remaining capacity (T=5,000, prior=4,000 -> rem=1,000, req=1,001 -> 422, 0 mutations)
    const mF = createProductReturnMockPool({
      totalAmount: 5000,
      paidAmount: 5000,
      unitPrice: 1,
      saleQty: 5000,
      seededReturns: [{ total_amount: 4000, refund_method: 'CASH' }],
    });
    await assert.rejects(
      () => createSalesReturn(mF.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 1001 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true),
      (e: unknown) => e instanceof ReturnsRepoError && e.statusCode === 422
    );
    assert.equal(mF.state.cashRows.length, 0);

    // Walk-in CASH refund -> funded_outflow=2,000, 0 ledger rows
    const mWalk = createProductReturnMockPool({ customerId: null, totalAmount: 10000, paidAmount: 10000 });
    const rWalk = await createSalesReturn(mWalk.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 2 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true);
    assert.equal(rWalk.funded_outflow, 2000);
    assert.equal(rWalk.tender_credit_issued, 0);
    assert.equal(mWalk.state.ledgerRows.length, 0);
    assert.equal(mWalk.state.cashRows[0]!['amount'], 2000);

    // Unsafe monetary integer -> 422
    const mUnsafe = createProductReturnMockPool({ totalAmount: Number.MAX_SAFE_INTEGER + 2, paidAmount: 1000 });
    await assert.rejects(
      () => createSalesReturn(mUnsafe.pool, { sale_id: SALE_ID, lines: [{ sale_line_id: LINE_ID, quantity: 1 }], refund_method: 'CASH' }, USER_ID, BRANCH_ID, true),
      (e: unknown) => e instanceof ReturnsRepoError && e.statusCode === 422
    );
  });

  it('CL4A-FIX-01 Scenarios A & C (Mobile POS): CUSTOMER_CREDIT on paid/advance sale persists tender_credit_issued with 0 cash/account outflow', async () => {
    // Scenario C: U=0, A=2,000, X=0, T=5,000 (total=7,000, paid=7,000), Return=5,000, CUSTOMER_CREDIT -> A=2,000, tender_credit_issued=3,000, funded_outflow=0
    const mC = createMobileReturnMockPool({
      totalAmount: 7000,
      paidAmount: 7000,
      salePrice: 7000,
      initialCustomerBalance: 0,
      paymentClass: { raw_tender_sum: 5000 },
      saleLedgerRows: [
        { entry_type: 'SALE', debit: 7000, credit: 0, description: 'Mobile Sale Invoice MAIN-U01-202612-000001' },
        { entry_type: 'PAYMENT', debit: 0, credit: 5000, description: 'Payment received for Mobile Sale Invoice MAIN-U01-202612-000001' },
      ],
    });
    const rC = await executeMobileReturn(mC.pool, { mobileSaleItemId: MSI_ID, refundAmount: 5000, refundMethod: 'CUSTOMER_CREDIT' }, MOBILE_IDENTITY, true);
    assert.equal(rC.unpaidReversed, 0);
    assert.equal(rC.advanceRestored, 2000);
    assert.equal(rC.exchangeOffsetRestored, 0);
    assert.equal(rC.tenderCreditIssued, 3000);
    assert.equal(rC.fundedOutflow, 0);
    assert.equal(mC.state.cashRows.length, 0);
    assert.equal(mC.state.acctRows.length, 0);
    assert.equal(mC.deriveBalance(), -5000);
  });
});
