/**
 * Stage CL-3 — Mobile POS Customer Ledger Financial Integrity Tests (Mocked Pool — zero DB writes)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import {
  executeMobileSale,
  CompleteMobileSaleDto,
  MobileSaleRepoError,
} from '../repositories/mobile_sale.repo';

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const BRANCH_ID = '00000000-0000-0000-0000-000000000002';
const USER_ID = '00000000-0000-0000-0000-000000000003';
const CUST_ID = '11111111-1111-4111-8111-111111111111';
const DEV_ID = '33333333-3333-4333-8333-333333333333';

const IDENTITY = {
  userId: USER_ID,
  username: 'admin',
  role: 'ADMIN',
  organizationId: ORG_ID,
  branchId: BRANCH_ID,
};

function createMobileSaleMockPool(opts: {
  initialCustomerBalance?: number;
  creditLimit?: number;
  costPrice?: number;
  failOnSaleLedgerInsert?: boolean;
  failOnPaymentLedgerInsert?: boolean;
  failOnDeviceSoldUpdate?: boolean;
} = {}) {
  const initialCustomerBalance = opts.initialCustomerBalance ?? 0;
  const events: string[] = [];
  let seqCounter = 1;

  const state = {
    ledgerRows: [] as Array<Record<string, unknown>>,
    salesRows: [] as Array<Record<string, unknown>>,
    mobileSaleItems: [] as Array<Record<string, unknown>>,
    salePayments: [] as Array<Record<string, unknown>>,
    cashMovements: [] as Array<Record<string, unknown>>,
    idempotencyRows: [] as Array<Record<string, unknown>>,
    deviceStatus: 'IN_STOCK' as string,
  };

  let snapshot: typeof state | null = null;

  const deriveCustomerBalance = (): number =>
    initialCustomerBalance +
    state.ledgerRows.reduce((sum, r) => sum + Number(r['debit'] ?? 0) - Number(r['credit'] ?? 0), 0);

  const runQuery = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();

    if (sql === 'BEGIN') {
      events.push('BEGIN');
      snapshot = {
        ledgerRows: state.ledgerRows.map((r) => ({ ...r })),
        salesRows: state.salesRows.map((r) => ({ ...r })),
        mobileSaleItems: state.mobileSaleItems.map((r) => ({ ...r })),
        salePayments: state.salePayments.map((r) => ({ ...r })),
        cashMovements: state.cashMovements.map((r) => ({ ...r })),
        idempotencyRows: state.idempotencyRows.map((r) => ({ ...r })),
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
        state.salesRows = snapshot.salesRows;
        state.mobileSaleItems = snapshot.mobileSaleItems;
        state.salePayments = snapshot.salePayments;
        state.cashMovements = snapshot.cashMovements;
        state.idempotencyRows = snapshot.idempotencyRows;
        state.deviceStatus = snapshot.deviceStatus;
        snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      events.push('ADVISORY_LOCK');
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM sale_idempotency_keys')) {
      const key = String(params[0]);
      const branch = String(params[1]);
      const found = state.idempotencyRows.find((r) => r['idempotency_key'] === key && r['branch_id'] === branch);
      return found ? { rows: [found], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('INSERT INTO sale_idempotency_keys')) {
      state.idempotencyRows.push({
        idempotency_key: String(params[0]),
        branch_id: String(params[1]),
        sale_id: String(params[2]),
        payload_hash: String(params[3]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM customers') && sql.includes('FOR UPDATE')) {
      events.push('LOCK_CUSTOMER');
      return {
        rows: [
          {
            id: CUST_ID,
            name: 'Test Customer',
            credit_limit: opts.creditLimit ?? 50000,
            status: 'ACTIVE',
            is_active: 1,
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM mobile_devices') && sql.includes('FOR UPDATE')) {
      events.push('LOCK_DEVICE');
      return {
        rows: [
          {
            id: DEV_ID,
            brand: 'Samsung',
            model: 'A02S',
            color: 'Black',
            storage: '64GB',
            status: state.deviceStatus,
            cost_price: opts.costPrice ?? 5000,
            expected_sale_price: 10000,
            branch_id: BRANCH_ID,
            organization_id: ORG_ID,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM mobile_imei_identifiers')) {
      return { rows: [{ imei: '356789012345678', slot: 'IMEI1' }], rowCount: 1 };
    }
    if (sql.includes('FROM branches WHERE id = $1')) {
      return { rows: [{ code: 'MAIN' }], rowCount: 1 };
    }
    if (sql.includes('CREATE TABLE IF NOT EXISTS user_invoice_counters')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO user_invoice_counters')) {
      return { rows: [{ seq_value: seqCounter++ }], rowCount: 1 };
    }
    if (sql.includes('FROM customer_ledger_entries WHERE customer_id = $1')) {
      return { rows: [{ bal: String(deriveCustomerBalance()) }], rowCount: 1 };
    }
    if (sql.includes('FROM customer_ledger_entries WHERE reference_id = $1')) {
      const refId = String(params[0]);
      const rows = state.ledgerRows.filter((r) => r['reference_id'] === refId);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO customer_ledger_entries')) {
      const isSale = sql.includes("'SALE'");
      const isPay = sql.includes("'PAYMENT'");
      if (isSale && opts.failOnSaleLedgerInsert) {
        throw new Error('Simulated SALE ledger failure');
      }
      if (isPay && opts.failOnPaymentLedgerInsert) {
        throw new Error('Simulated PAYMENT ledger failure');
      }
      events.push(isSale ? 'INSERT_LEDGER_SALE' : 'INSERT_LEDGER_PAYMENT');
      const debit = isSale ? Number(params[4]) : 0;
      const credit = isPay ? Number(params[4]) : 0;
      const prodBalAfter = Number(params[5]);
      state.ledgerRows.push({
        id: String(params[0]),
        customer_id: String(params[1]),
        reference_id: String(params[2]),
        reference_number: String(params[3]),
        entry_type: isSale ? 'SALE' : 'PAYMENT',
        debit,
        credit,
        balance_after: prodBalAfter,
        description: String(params[6]),
      });
      assert.equal(prodBalAfter, deriveCustomerBalance());
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO sales')) {
      events.push('INSERT_SALE');
      state.salesRows.push({
        id: String(params[0]),
        invoice_number: String(params[1]),
        branch_id: String(params[2]),
        customer_id: params[3] ?? null,
        customer_name_snapshot: String(params[4]),
        subtotal: Number(params[5]),
        discount: Number(params[6]),
        total_amount: Number(params[8]),
        paid_amount: Number(params[9]),
        change_amount: Number(params[10]),
        payment_status: String(params[11]),
        performed_by: String(params[13]),
        created_at: String(params[15]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM sales WHERE id = $1')) {
      const row = state.salesRows.find((r) => r['id'] === String(params[0]));
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('INSERT INTO mobile_sale_items')) {
      events.push('INSERT_MOBILE_SALE_ITEM');
      state.mobileSaleItems.push({
        sale_id: String(params[1]),
        device_id: String(params[2]),
        brand_snapshot: String(params[3]),
        model_snapshot: String(params[4]),
        imei1_snapshot: String(params[5]),
        imei2_snapshot: params[6] ?? null,
        sale_price: Number(params[7]),
        cost_price_snapshot: Number(params[8]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM mobile_sale_items WHERE sale_id = $1')) {
      const rows = state.mobileSaleItems.filter((r) => r['sale_id'] === String(params[0]));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO sale_payments')) {
      events.push('INSERT_SALE_PAYMENT');
      state.salePayments.push({
        id: String(params[0]),
        sale_id: String(params[1]),
        amount: Number(params[2]),
        payment_method: String(params[3]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM sale_payments WHERE sale_id = $1')) {
      const rows = state.salePayments.filter((r) => r['sale_id'] === String(params[0]));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM cash_sessions WHERE branch_id = $1')) {
      return { rows: [{ id: 'sess-1' }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO cash_movements')) {
      events.push('INSERT_CASH_MOVEMENT');
      state.cashMovements.push({ amount: Number(params[4]) });
      if (opts.failOnDeviceSoldUpdate) {
        throw new Error('Simulated late cash-movement failure');
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE mobile_devices SET status =')) {
      events.push('UPDATE_DEVICE_SOLD');
      state.deviceStatus = 'SOLD';
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM users WHERE id = $1')) {
      return { rows: [{ id: USER_ID, username: 'admin', role: 'ADMIN' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  let released = false;
  const client = {
    query: runQuery,
    release: () => {
      released = true;
    },
  };

  const pool = {
    connect: async () => client,
    query: runQuery,
  } as unknown as Pool;

  return {
    pool,
    state,
    events,
    deriveCustomerBalance,
    isReleased: () => released,
  };
}

describe('Stage CL-3 — Mobile POS Customer Ledger Integrity', () => {
  it('CL3-T01: fully-paid registered CASH sale posts SALE DR 10,000 + PAYMENT CR 10,000 (net 0)', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: 500 });
    const dto: CompleteMobileSaleDto = {
      customerId: CUST_ID,
      items: [{ deviceId: DEV_ID, salePrice: 10000 }],
      payments: [{ method: 'CASH', amount: 10000 }],
    };
    const res = await executeMobileSale(m.pool, dto, IDENTITY, true);
    assert.equal(res.paymentStatus, 'PAID');
    assert.equal(res.customerBalanceAfter, 500);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.state.ledgerRows[0]!['entry_type'], 'SALE');
    assert.equal(m.state.ledgerRows[0]!['debit'], 10000);
    assert.equal(m.state.ledgerRows[1]!['entry_type'], 'PAYMENT');
    assert.equal(m.state.ledgerRows[1]!['credit'], 10000);
    assert.equal(m.deriveCustomerBalance(), 500);
    assert.equal(m.state.cashMovements.length, 1);
  });

  it('CL3-T02: fully-paid registered digital sales (CARD, BANK_TRANSFER, EASYPAISA, JAZZCASH, OTHER) post paired SALE DR + PAYMENT CR', async () => {
    const methods: Array<'CARD' | 'BANK_TRANSFER' | 'EASYPAISA' | 'JAZZCASH' | 'OTHER'> = [
      'CARD',
      'BANK_TRANSFER',
      'EASYPAISA',
      'JAZZCASH',
      'OTHER',
    ];
    for (const method of methods) {
      const m = createMobileSaleMockPool({ initialCustomerBalance: 0 });
      const res = await executeMobileSale(
        m.pool,
        {
          customerId: CUST_ID,
          items: [{ deviceId: DEV_ID, salePrice: 10000 }],
          payments: [{ method, amount: 10000 }],
        },
        IDENTITY,
        true
      );
      assert.equal(res.customerBalanceAfter, 0);
      assert.equal(m.state.ledgerRows.length, 2);
      assert.equal(m.state.ledgerRows[0]!['debit'], 10000);
      assert.equal(m.state.ledgerRows[1]!['credit'], 10000);
      assert.equal(m.deriveCustomerBalance(), 0);
      assert.equal(m.state.cashMovements.length, 0);
    }
  });

  it('CL3-T03: partial-payment registered sale (6,000 paid on 10,000) posts SALE DR 10,000 + PAYMENT CR 6,000 (net +4,000)', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: 0 });
    const res = await executeMobileSale(
      m.pool,
      {
        customerId: CUST_ID,
        items: [{ deviceId: DEV_ID, salePrice: 10000 }],
        payments: [{ method: 'CASH', amount: 6000 }],
      },
      IDENTITY,
      true
    );
    assert.equal(res.paymentStatus, 'PARTIALLY_PAID');
    assert.equal(res.creditAmount, 4000);
    assert.equal(res.customerBalanceAfter, 4000);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.state.ledgerRows[0]!['debit'], 10000);
    assert.equal(m.state.ledgerRows[1]!['credit'], 6000);
    assert.equal(m.deriveCustomerBalance(), 4000);
  });

  it('CL3-T04: advance (2,000) + new payment (5,000) on 10,000 sale posts SALE DR 10,000 + PAYMENT CR 5,000 without duplicating advance', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: -2000 });
    const res = await executeMobileSale(
      m.pool,
      {
        customerId: CUST_ID,
        advanceApplied: 2000,
        items: [{ deviceId: DEV_ID, salePrice: 10000 }],
        payments: [{ method: 'CASH', amount: 5000 }],
      },
      IDENTITY,
      true
    );
    assert.equal(res.advanceApplied, 2000);
    assert.equal(res.creditAmount, 3000);
    assert.equal(res.customerBalanceAfter, 3000);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.state.ledgerRows[0]!['entry_type'], 'SALE');
    assert.equal(m.state.ledgerRows[0]!['debit'], 10000);
    assert.equal(m.state.ledgerRows[1]!['entry_type'], 'PAYMENT');
    assert.equal(m.state.ledgerRows[1]!['credit'], 5000);
    assert.equal(m.deriveCustomerBalance(), 3000);
  });

  it('CL3-T05: advance only (2,000, no new payment) on 10,000 sale posts SALE DR 10,000 and zero PAYMENT rows', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: -2000 });
    const res = await executeMobileSale(
      m.pool,
      {
        customerId: CUST_ID,
        advanceApplied: 2000,
        items: [{ deviceId: DEV_ID, salePrice: 10000 }],
        payments: [],
      },
      IDENTITY,
      true
    );
    assert.equal(res.advanceApplied, 2000);
    assert.equal(res.creditAmount, 8000);
    assert.equal(res.customerBalanceAfter, 8000);
    assert.equal(m.state.ledgerRows.length, 1);
    assert.equal(m.state.ledgerRows[0]!['entry_type'], 'SALE');
    assert.equal(m.state.ledgerRows[0]!['debit'], 10000);
    assert.equal(m.deriveCustomerBalance(), 8000);
  });

  it('CL3-T06: walk-in sale posts zero customer ledger rows', async () => {
    const m = createMobileSaleMockPool();
    const res = await executeMobileSale(
      m.pool,
      {
        customerId: null,
        items: [{ deviceId: DEV_ID, salePrice: 10000 }],
        payments: [{ method: 'CASH', amount: 10000 }],
      },
      IDENTITY,
      true
    );
    assert.equal(res.customerId, null);
    assert.equal(res.customerBalanceAfter, null);
    assert.equal(m.state.ledgerRows.length, 0);
  });

  it('CL3-T07: CREDIT method is not credited as payment and enforces credit limit', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: 0, creditLimit: 0 });
    await assert.rejects(
      () =>
        executeMobileSale(
          m.pool,
          {
            customerId: CUST_ID,
            items: [{ deviceId: DEV_ID, salePrice: 10000 }],
            payments: [{ method: 'CREDIT', amount: 10000 }],
          },
          IDENTITY,
          true
        ),
      (err: unknown) => err instanceof MobileSaleRepoError && err.statusCode === 400
    );
    assert.equal(m.state.ledgerRows.length, 0);
    assert.equal(m.state.salesRows.length, 0);
  });

  it('CL3-T08: excess CASH tender (12,000 on 10,000 sale) excludes change (2,000) from PAYMENT credit', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: 0 });
    const res = await executeMobileSale(
      m.pool,
      {
        customerId: CUST_ID,
        items: [{ deviceId: DEV_ID, salePrice: 10000 }],
        payments: [{ method: 'CASH', amount: 12000 }],
      },
      IDENTITY,
      true
    );
    assert.equal(res.changeAmount, 2000);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.state.ledgerRows[0]!['debit'], 10000);
    assert.equal(m.state.ledgerRows[1]!['credit'], 10000);
    assert.equal(m.deriveCustomerBalance(), 0);
  });

  it('CL3-T09 & CL3-T10: idempotency replay reconstructs customerBalanceAfter & advanceApplied without duplicates; payload conflict throws 409', async () => {
    const m = createMobileSaleMockPool({ initialCustomerBalance: -2000 });
    const dto: CompleteMobileSaleDto = {
      customerId: CUST_ID,
      advanceApplied: 2000,
      idempotencyKey: 'ik-cl3-replay',
      items: [{ deviceId: DEV_ID, salePrice: 10000 }],
      payments: [{ method: 'CASH', amount: 5000 }],
    };
    const first = await executeMobileSale(m.pool, dto, IDENTITY, true);
    const second = await executeMobileSale(m.pool, dto, IDENTITY, true);
    assert.equal(second.saleId, first.saleId);
    assert.equal(second.customerBalanceAfter, 3000);
    assert.equal(second.advanceApplied, 2000);
    assert.equal(m.state.salesRows.length, 1);
    assert.equal(m.state.ledgerRows.length, 2);
    assert.equal(m.state.cashMovements.length, 1);

    // CL3-T10: Same idempotency key with different payload -> 409 conflict
    await assert.rejects(
      () =>
        executeMobileSale(
          m.pool,
          { ...dto, payments: [{ method: 'CASH', amount: 6000 }] },
          IDENTITY,
          true
        ),
      (err: unknown) => err instanceof MobileSaleRepoError && err.statusCode === 409
    );
  });

  it('CL3-T11, CL3-T12 & CL3-T13: rollback restores all state on SALE ledger, PAYMENT ledger, and late device-update failures', async () => {
    for (const mode of ['sale', 'payment', 'device'] as const) {
      const m = createMobileSaleMockPool({
        initialCustomerBalance: 500,
        failOnSaleLedgerInsert: mode === 'sale',
        failOnPaymentLedgerInsert: mode === 'payment',
        failOnDeviceSoldUpdate: mode === 'device',
      });
      await assert.rejects(() =>
        executeMobileSale(
          m.pool,
          {
            customerId: CUST_ID,
            idempotencyKey: `ik-rb-${mode}`,
            items: [{ deviceId: DEV_ID, salePrice: 10000 }],
            payments: [{ method: 'CASH', amount: 10000 }],
          },
          IDENTITY,
          true
        )
      );
      assert.ok(m.events.includes('BEGIN'));
      assert.ok(m.events.includes('ROLLBACK'));
      assert.equal(m.events.includes('COMMIT'), false);
      assert.equal(m.isReleased(), true);
      if (mode === 'payment') {
        assert.ok(m.events.includes('INSERT_LEDGER_SALE'));
      }
      if (mode === 'device') {
        assert.ok(m.events.includes('INSERT_LEDGER_SALE'));
        assert.ok(m.events.includes('INSERT_LEDGER_PAYMENT'));
        assert.ok(m.events.includes('INSERT_SALE'));
        assert.ok(m.events.includes('INSERT_CASH_MOVEMENT'));
        assert.ok(m.events.includes('UPDATE_DEVICE_SOLD'));
      }
      assert.equal(m.state.ledgerRows.length, 0);
      assert.equal(m.state.salesRows.length, 0);
      assert.equal(m.state.mobileSaleItems.length, 0);
      assert.equal(m.state.salePayments.length, 0);
      assert.equal(m.state.cashMovements.length, 0);
      assert.equal(m.state.idempotencyRows.length, 0);
      assert.equal(m.state.deviceStatus, 'IN_STOCK');
      assert.equal(m.deriveCustomerBalance(), 500);
    }
  });
});
