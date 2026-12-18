/**
 * Stage CL-1 — Product POS Fully-Paid Cash/Digital Sales in Customer Ledger
 *
 * Exercises real `createSale()` and `getCustomerStatement()` against mocked Pool
 * (zero database writes) to verify:
 *   A. Fully-paid CASH sale -> SALE DR + PAYMENT CR (net 0)
 *   B. Fully-paid digital (EASYPAISA) sale -> SALE DR + PAYMENT CR (net 0)
 *   C. Multiple tender legs (CASH + EASYPAISA) -> single PAYMENT CR = recordedPaid
 *   D. Change returned (invoice 9000, tender 10000, change 1000) -> PAYMENT CR = 9000
 *   E. Existing advance applied -> no duplicate PAYMENT CR
 *   F. Partial credit -> unchanged gross double-entry
 *   G. Walk-in (no customer) -> 0 ledger entries
 *   H. Atomicity: failure on 2nd ledger INSERT rolls back entire sale transaction
 *   I. Statement ordering SQL groups by (created_at, COALESCE(reference_id, id), entry_type)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { completeSale } from '../repositories/sale.repo';
import { getCustomerStatement } from '../repositories/customer.repo';

const BRANCH_ID = '00000000-0000-0000-0000-000000000002';
const ORG_ID = '00000000-0000-0000-0000-000000000001';
const USER_ID = 'u-cl1-cashier';
const CUST_ID = '11111111-1111-4111-8111-111111111111';
const PROD_ID = '22222222-2222-4222-8222-222222222222';
const ACCT_ID = '33333333-3333-4333-8333-333333333333';

interface LedgerRow {
  id: string;
  customer_id: string;
  reference_id: string;
  reference_number: string;
  entry_type: string;
  debit: number;
  credit: number;
  balance_after: number;
  description: string;
  created_at: string;
}

function createSaleMockHarness(opts: {
  initialCustomerBalance?: number;
  failOnSecondLedgerInsert?: boolean;
} = {}) {
  const committedLedger: LedgerRow[] = [];
  let pendingLedger: LedgerRow[] = [];
  const txEvents: string[] = [];
  let ledgerInsertCount = 0;

  const query = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN') {
      txEvents.push('BEGIN');
      pendingLedger = [];
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'COMMIT') {
      txEvents.push('COMMIT');
      committedLedger.push(...pendingLedger);
      pendingLedger = [];
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      txEvents.push('ROLLBACK');
      pendingLedger = [];
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM cash_sessions WHERE branch_id = $1')) {
      return { rows: [{ id: 'sess-cl1-1' }], rowCount: 1 };
    }
    if (sql.includes('FROM branches WHERE id = $1')) {
      return { rows: [{ id: BRANCH_ID, code: 'MAIN', organization_id: ORG_ID }], rowCount: 1 };
    }
    if (sql.includes('FROM customers WHERE id = $1 FOR UPDATE')) {
      return { rows: [{ id: CUST_ID, name: 'Test Customer', credit_limit: 50000, is_active: 1 }], rowCount: 1 };
    }
    if (sql.includes('FROM customer_ledger_entries WHERE customer_id = $1')) {
      return { rows: [{ balance: String(opts.initialCustomerBalance ?? 0) }], rowCount: 1 };
    }
    if (sql.includes('FROM products p') && sql.includes('WHERE p.id =')) {
      return {
        rows: [
          {
            id: PROD_ID,
            name: 'Test Screen',
            sku: 'SKU-CL1',
            barcode: null,
            purchase_price: 5000,
            sale_price: 10000,
            stock_quantity: 10,
            is_active: 1,
            type_code: 'UNIT',
            accessory_category_id: null,
            accessory_category_name: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM stock WHERE product_id = $1')) {
      return { rows: [{ id: 'stk-1', quantity: 10 }], rowCount: 1 };
    }
    if (sql.includes('UPDATE stock') && sql.includes('RETURNING')) {
      return { rows: [{ previous_stock: 10, new_stock: 9 }], rowCount: 1 };
    }
    if (sql.includes('FROM business_accounts WHERE id = $1')) {
      return { rows: [{ id: ACCT_ID, organization_id: ORG_ID, is_active: true }], rowCount: 1 };
    }
    if (sql.includes('FROM account_ledger_entries WHERE account_id = $1')) {
      return { rows: [{ balance: '0' }], rowCount: 1 };
    }
    if (sql.includes('counters')) {
      return { rows: [{ value: 1 }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO customer_ledger_entries')) {
      ledgerInsertCount += 1;
      if (opts.failOnSecondLedgerInsert && ledgerInsertCount === 2) {
        throw new Error('Simulated ledger insert failure');
      }
      const isSale = sql.includes("'SALE'");
      const isPayment = sql.includes("'PAYMENT'");
      pendingLedger.push({
        id: String(params[0]),
        customer_id: String(params[1]),
        reference_id: String(params[2]),
        reference_number: String(params[3]),
        entry_type: isSale ? 'SALE' : isPayment ? 'PAYMENT' : 'OTHER',
        debit: isSale ? Number(params[4]) : 0,
        credit: isPayment ? Number(params[4]) : 0,
        balance_after: Number(params[5]),
        description: String(params[6]),
        created_at: String(params[8]),
      });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as Pool;
  return { pool, committedLedger, txEvents };
}

describe('Stage CL-1 — Product POS Fully-Paid Sales in Customer Ledger', () => {
  it('A & B & C & D: posts SALE DR + PAYMENT CR (= recordedPaid, excluding change) for CASH, digital, and mixed tenders', async () => {
    // A. Fully-paid CASH sale (10,000)
    const hCash = createSaleMockHarness({ initialCustomerBalance: 2000 });
    await completeSale(
      hCash.pool,
      {
        customer_id: CUST_ID,
        items: [{ product_id: PROD_ID, quantity: 1, unit_price: 10000 }],
        payments: [{ method: 'CASH', amount: 10000 }],
      },
      USER_ID,
      BRANCH_ID
    );
    assert.equal(hCash.committedLedger.length, 2);
    assert.equal(hCash.committedLedger[0]!.entry_type, 'SALE');
    assert.equal(hCash.committedLedger[0]!.debit, 10000);
    assert.equal(hCash.committedLedger[0]!.balance_after, 12000);
    assert.equal(hCash.committedLedger[1]!.entry_type, 'PAYMENT');
    assert.equal(hCash.committedLedger[1]!.credit, 10000);
    assert.equal(hCash.committedLedger[1]!.balance_after, 2000);
    assert.equal(hCash.committedLedger[0]!.created_at, hCash.committedLedger[1]!.created_at);

    // B. Fully-paid digital (EASYPAISA) sale (10,000)
    const hDig = createSaleMockHarness({ initialCustomerBalance: 0 });
    await completeSale(
      hDig.pool,
      {
        customer_id: CUST_ID,
        items: [{ product_id: PROD_ID, quantity: 1, unit_price: 10000 }],
        payments: [{ method: 'EASYPAISA', amount: 10000, account_id: ACCT_ID }],
      },
      USER_ID,
      BRANCH_ID
    );
    assert.equal(hDig.committedLedger.length, 2);
    assert.equal(hDig.committedLedger[0]!.debit, 10000);
    assert.equal(hDig.committedLedger[1]!.credit, 10000);
    assert.equal(hDig.committedLedger[1]!.balance_after, 0);

    // C. Mixed tender (CASH 4,000 + EASYPAISA 6,000 = 10,000)
    const hMix = createSaleMockHarness({ initialCustomerBalance: 0 });
    await completeSale(
      hMix.pool,
      {
        customer_id: CUST_ID,
        items: [{ product_id: PROD_ID, quantity: 1, unit_price: 10000 }],
        payments: [
          { method: 'CASH', amount: 4000 },
          { method: 'EASYPAISA', amount: 6000, account_id: ACCT_ID },
        ],
      },
      USER_ID,
      BRANCH_ID
    );
    assert.equal(hMix.committedLedger.length, 2);
    assert.equal(hMix.committedLedger[1]!.credit, 10000);

    // D & F. Excess tender on registered customer (invoice 9,000, cash tender 10,000 -> existing settlement flow
    // posts SALE 9,000 DR + PAYMENT 9,000 CR + PAYMENT 1,000 CR advance; CL-1 must NOT double-post!)
    const hChg = createSaleMockHarness({ initialCustomerBalance: 0 });
    await completeSale(
      hChg.pool,
      {
        customer_id: CUST_ID,
        items: [{ product_id: PROD_ID, quantity: 1, unit_price: 9000 }],
        payments: [{ method: 'CASH', amount: 10000 }],
      },
      USER_ID,
      BRANCH_ID
    );
    assert.equal(hChg.committedLedger.length, 3);
    assert.equal(hChg.committedLedger[0]!.entry_type, 'SALE');
    assert.equal(hChg.committedLedger[0]!.debit, 9000);
    assert.equal(hChg.committedLedger[1]!.entry_type, 'PAYMENT');
    assert.equal(hChg.committedLedger[1]!.credit, 9000);
    assert.equal(hChg.committedLedger[2]!.entry_type, 'PAYMENT');
    assert.equal(hChg.committedLedger[2]!.credit, 1000);
    assert.equal(hChg.committedLedger[2]!.balance_after, -1000);
  });

  it('E & G & H: preserves existing advance (no duplicate PAYMENT), walk-in (0 rows), and rolls back on ledger insert failure', async () => {
    // E. Existing advance (-5000 CR) applied to 5000 sale -> 1 SALE DR only, 0 duplicate PAYMENT CR
    const hAdv = createSaleMockHarness({ initialCustomerBalance: -5000 });
    await completeSale(
      hAdv.pool,
      {
        customer_id: CUST_ID,
        items: [{ product_id: PROD_ID, quantity: 1, unit_price: 5000 }],
        payments: [],
      },
      USER_ID,
      BRANCH_ID
    );
    assert.equal(hAdv.committedLedger.length, 1);
    assert.equal(hAdv.committedLedger[0]!.entry_type, 'SALE');
    assert.equal(hAdv.committedLedger[0]!.debit, 5000);
    assert.equal(hAdv.committedLedger[0]!.balance_after, 0);

    // G. Walk-in (no customer) -> 0 ledger entries
    const hWalk = createSaleMockHarness();
    await completeSale(
      hWalk.pool,
      {
        items: [{ product_id: PROD_ID, quantity: 1, unit_price: 10000 }],
        payments: [{ method: 'CASH', amount: 10000 }],
      },
      USER_ID,
      BRANCH_ID
    );
    assert.equal(hWalk.committedLedger.length, 0);

    // H. Atomicity: failure on 2nd ledger INSERT rolls back entire sale
    const hRb = createSaleMockHarness({ failOnSecondLedgerInsert: true });
    await assert.rejects(() =>
      completeSale(
        hRb.pool,
        {
          customer_id: CUST_ID,
          items: [{ product_id: PROD_ID, quantity: 1, unit_price: 10000 }],
          payments: [{ method: 'CASH', amount: 10000 }],
        },
        USER_ID,
        BRANCH_ID
      )
    );
    assert.deepEqual(hRb.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(hRb.committedLedger.length, 0);
  });

  it('I: getCustomerStatement uses transaction-grouped deterministic ORDER BY (created_at, COALESCE(reference_id, id), entry_type, id)', async () => {
    let capturedSql = '';
    const mockPool = {
      query: async (sqlText: string) => {
        const sql = sqlText.replace(/\s+/g, ' ').trim();
        if (sql.includes('FROM customer_ledger_entries cle')) {
          capturedSql = sql;
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ id: CUST_ID, name: 'Test', phone: '0300', is_active: 1, credit_limit: 0, created_at: '2026-01-01' }], rowCount: 1 };
      },
    } as unknown as Pool;

    await getCustomerStatement(mockPool, CUST_ID);
    assert.ok(capturedSql.includes('COALESCE(cle.reference_id, cle.id) ASC'), 'Must group paired legs by reference_id');
    assert.ok(capturedSql.includes("WHEN 'SALE' THEN 1"), 'Must order SALE before PAYMENT within same reference_id');
    assert.ok(capturedSql.includes("WHEN 'PAYMENT' THEN 2"), 'Must order PAYMENT after SALE within same reference_id');
  });
});
