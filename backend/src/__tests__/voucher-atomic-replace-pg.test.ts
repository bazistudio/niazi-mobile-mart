/**
 * NMM-VOUCHER-LIFECYCLE-ATOMIC-REPLACEMENT-IMPLEMENTATION-001
 * Live PostgreSQL Failure-Injection & Concurrency Acceptance Suite
 *
 * Strictly isolated to local `niazi_mobile_mart_test` with deterministic PK-scoped cleanup.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import type { RequestIdentity } from '../auth';
import { createVoucher, replaceVoucher } from '../services/voucher.service';

function resolveIsolatedTestUrl(): string {
  const raw = process.env.DATABASE_URL || '';
  if (!raw) throw new Error('DATABASE_URL is not set');
  const u = new URL(raw);
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Refusing to run test against non-local host: ${host}`);
  }
  u.pathname = '/niazi_mobile_mart_test';
  return u.toString();
}

describe('NMM-VOUCHER-ATOMIC-REPLACEMENT-PG-ACCEPTANCE (niazi_mobile_mart_test)', () => {
  let pool: Pool;
  let orgId = '';
  let branchId = '';
  let userId = '';
  let typeId = '';
  let unitId: string | null = null;
  let identity: RequestIdentity;

  const runTag = `NMM_AR_${Date.now().toString().slice(-6)}`;
  const createdCustomerIds: string[] = [];
  const createdProductIds: string[] = [];
  const createdVoucherIds: string[] = [];
  const createdSaleIds: string[] = [];
  const createdSessionIds: string[] = [];
  const createdAccountIds: string[] = [];

  before(async () => {
    pool = new Pool({ connectionString: resolveIsolatedTestUrl() });

    const oRes = await pool.query<{ id: string }>('SELECT id FROM organizations LIMIT 1');
    const bRes = await pool.query<{ id: string }>(
      `SELECT id FROM branches WHERE is_active = 1 AND COALESCE(is_warehouse, 0) = 0 LIMIT 1`
    );
    const uRes = await pool.query<{ id: string }>(
      `SELECT id FROM users WHERE role IN ('ADMIN', 'SHOP_ADMIN', 'OWNER') LIMIT 1`
    );
    assert.ok(oRes.rows.length > 0 && bRes.rows.length > 0 && uRes.rows.length > 0, 'Need org, active retail branch, and ADMIN user in niazi_mobile_mart_test');
    orgId = oRes.rows[0]!.id;
    branchId = bRes.rows[0]!.id;
    userId = uRes.rows[0]!.id;

    const prodRes = await pool.query<{ type_id: string; unit_id: string | null }>('SELECT type_id, unit_id FROM products LIMIT 1');
    assert.ok(prodRes.rows.length > 0, 'Need a product row for type_id/unit_id');
    typeId = String(prodRes.rows[0]!.type_id);
    unitId = prodRes.rows[0]!.unit_id ? String(prodRes.rows[0]!.unit_id) : null;

    identity = {
      user_id: userId,
      organization_id: orgId,
      branch_id: branchId,
      role: 'ADMIN',
      username: 'test_admin',
      access_profile: {} as any,
      authenticated_at_ms: Date.now(),
    };

    const existingSess = await pool.query(
      `SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' LIMIT 1`,
      [branchId]
    );
    if (existingSess.rows.length === 0) {
      const sessId = randomUUID();
      const now = new Date().toISOString();
      await pool.query(
        `INSERT INTO cash_sessions (id, branch_id, opened_by, opening_cash, status, business_date, opened_at)
         VALUES ($1, $2, $3, 50000, 'OPEN', $4, $5)`,
        [sessId, branchId, userId, now.slice(0, 10), now]
      );
      createdSessionIds.push(sessId);
    }
  });

  after(async () => {
    if (!pool) return;
    try {
      if (createdVoucherIds.length > 0) {
        const retRes = await pool.query<{ id: string; replacement_sale_id: string | null }>(
          'SELECT id, replacement_sale_id FROM pos_voucher_returns WHERE voucher_id = ANY($1::text[])',
          [createdVoucherIds]
        );
        for (const r of retRes.rows) {
          if (r.replacement_sale_id && !createdSaleIds.includes(r.replacement_sale_id)) {
            createdSaleIds.push(r.replacement_sale_id);
          }
        }
        const retIds = retRes.rows.map((r) => r.id);
        if (retIds.length > 0) {
          await pool.query('DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])', [retIds]);
          await pool.query('DELETE FROM customer_ledger_entries WHERE reference_id = ANY($1::text[])', [retIds]);
          await pool.query('DELETE FROM pos_voucher_returns WHERE id = ANY($1::text[])', [retIds]);
        }
        await pool.query('DELETE FROM pos_voucher_payments WHERE voucher_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM customer_ledger_entries WHERE reference_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM pos_direct_vouchers WHERE id = ANY($1::text[])', [createdVoucherIds]);
      }
      if (createdSaleIds.length > 0) {
        await pool.query('DELETE FROM sale_idempotency_keys WHERE sale_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM customer_ledger_entries WHERE reference_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM stock_movements WHERE reference_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM sale_payments WHERE sale_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM sale_lines WHERE sale_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM sales WHERE id = ANY($1::text[])', [createdSaleIds]);
      }
      if (createdProductIds.length > 0) {
        await pool.query('DELETE FROM stock_movements WHERE product_id = ANY($1::text[])', [createdProductIds]);
        await pool.query('DELETE FROM stock WHERE product_id = ANY($1::text[])', [createdProductIds]);
        await pool.query('DELETE FROM products WHERE id = ANY($1::text[])', [createdProductIds]);
      }
      if (createdCustomerIds.length > 0) {
        await pool.query('DELETE FROM customer_ledger_entries WHERE customer_id = ANY($1::text[])', [createdCustomerIds]);
        await pool.query('DELETE FROM customers WHERE id = ANY($1::text[])', [createdCustomerIds]);
      }
      if (createdSessionIds.length > 0) {
        await pool.query('DELETE FROM cash_movements WHERE session_id = ANY($1::text[])', [createdSessionIds]);
        await pool.query('DELETE FROM cash_sessions WHERE id = ANY($1::text[])', [createdSessionIds]);
      }
      if (createdAccountIds.length > 0) {
        await pool.query('DELETE FROM business_accounts WHERE id = ANY($1::uuid[])', [createdAccountIds]);
      }
    } finally {
      await pool.end();
    }
  });

  async function seedFixtures() {
    const now = new Date().toISOString();
    const custId = randomUUID();
    const prodA = randomUUID(); // Rs. 2000 sale, Rs. 1200 cost (original voucher product)
    const prodHigh = randomUUID(); // Rs. 2600 sale, Rs. 1500 cost
    const prodLow = randomUUID(); // Rs. 1400 sale, Rs. 900 cost

    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03009998888', 100000, 1, $4, $4)`,
      [custId, `${runTag}_C_${custId.slice(0, 4)}`, `${runTag}_CUST`, now]
    );
    createdCustomerIds.push(custId);

    for (const [id, suffix, cost, price] of [
      [prodA, 'A', 1200, 2000],
      [prodHigh, 'H', 1500, 2600],
      [prodLow, 'L', 900, 1400],
    ] as const) {
      const uniqName = `${runTag}_${suffix}_${id.slice(0, 4)}`;
      await pool.query(
        `INSERT INTO products (id, name, normalized_name, sku, type_id, unit_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 5, 1, $9, $9)`,
        [id, uniqName, uniqName.toLowerCase(), `${runTag}_SKU_${suffix}_${id.slice(0, 4)}`, typeId, unitId, cost, price, now]
      );
      await pool.query(
        `INSERT INTO stock (product_id, branch_id, quantity, updated_at) VALUES ($1, $2, 20, $3)`,
        [id, branchId, now]
      );
      createdProductIds.push(id);
    }

    return { custId, prodA, prodHigh, prodLow };
  }

  test('1-5. Higher, Equal, Lower-Cash, Lower-Credit, Lower-Digital replacements commit atomically with exact accounting', async () => {
    const { custId, prodA, prodHigh, prodLow } = await seedFixtures();

    // Create 5-unit voucher (Rs. 2000 each = 10,000, cost 1200 each)
    const vRes = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodA,
      product_name: `${runTag}_A`,
      voucher_qty: 5,
      voucher_sale_price: 2000,
      locked_purchase_price: 1200,
      payments: [{ method: 'CASH', amount: 10000 }],
      idempotency_key: `${runTag}_V_MAIN`,
    });
    createdVoucherIds.push(vRes.voucher.id);

    // 1. Higher-value replacement (2000 -> 2600, diff +600 CASH)
    const rHigh = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
      payments: [{ method: 'CASH', amount: 600 }],
      idempotency_key: `${runTag}_HIGH`,
    });
    createdSaleIds.push(rHigh.replacementSale.sale.id);
    assert.strictEqual(rHigh.idempotentReplay, false);
    assert.strictEqual(rHigh.exchangeDifference, 600);
    assert.strictEqual(rHigh.returnRecord.return_type, 'REPLACEMENT');
    assert.strictEqual(rHigh.returnRecord.refund_method, 'EXCHANGE_OFFSET');
    assert.strictEqual(rHigh.returnRecord.replacement_sale_id, rHigh.replacementSale.sale.id);
    const highCash = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0)::int AS net
       FROM cash_movements WHERE reference_id IN ($1, $2)`,
      [rHigh.replacementSale.sale.id, rHigh.returnRecord.id]
    );
    assert.strictEqual(highCash.rows[0].net, 600, 'Higher-value net cash must be +600');

    // 2. Equal-value replacement (2000 -> 2000, diff 0)
    const rEq = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodA, quantity: 1, unit_price: 2000 }],
      idempotency_key: `${runTag}_EQ`,
    });
    createdSaleIds.push(rEq.replacementSale.sale.id);
    assert.strictEqual(rEq.exchangeDifference, 0);
    assert.strictEqual(rEq.returnRecord.refund_method, 'EXCHANGE_OFFSET');
    const eqCash = await pool.query(
      `SELECT COUNT(*)::int AS c FROM cash_movements WHERE reference_id IN ($1, $2)`,
      [rEq.replacementSale.sale.id, rEq.returnRecord.id]
    );
    assert.strictEqual(eqCash.rows[0].c, 0, 'Equal-value replacement must create 0 cash movements');

    // 3. Lower-value CASH refund (2000 -> 1400, diff -600 CASH)
    const rLowCash = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodLow, quantity: 1, unit_price: 1400 }],
      refund_method: 'CASH',
      idempotency_key: `${runTag}_LOW_CASH`,
    });
    createdSaleIds.push(rLowCash.replacementSale.sale.id);
    assert.strictEqual(rLowCash.exchangeDifference, -600);
    assert.strictEqual(rLowCash.returnRecord.refund_method, 'CASH');
    const lowCashNet = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0)::int AS net
       FROM cash_movements WHERE reference_id IN ($1, $2)`,
      [rLowCash.replacementSale.sale.id, rLowCash.returnRecord.id]
    );
    assert.strictEqual(lowCashNet.rows[0].net, -600, 'Lower-value CASH net cash must be -600');

    // 4. Lower-value CUSTOMER_CREDIT refund (2000 -> 1400, diff -600 CREDIT)
    const rLowCred = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodLow, quantity: 1, unit_price: 1400 }],
      refund_method: 'CUSTOMER_CREDIT',
      idempotency_key: `${runTag}_LOW_CRED`,
    });
    createdSaleIds.push(rLowCred.replacementSale.sale.id);
    assert.strictEqual(rLowCred.returnRecord.refund_method, 'CUSTOMER_CREDIT');
    const lowCredCash = await pool.query(
      `SELECT COUNT(*)::int AS c FROM cash_movements WHERE reference_id IN ($1, $2)`,
      [rLowCred.replacementSale.sale.id, rLowCred.returnRecord.id]
    );
    assert.strictEqual(lowCredCash.rows[0].c, 0, 'CUSTOMER_CREDIT replacement must create 0 cash movements');
    const lowCredLedger = await pool.query(
      `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::int AS net
       FROM customer_ledger_entries WHERE reference_id IN ($1, $2)`,
      [rLowCred.replacementSale.sale.id, rLowCred.returnRecord.id]
    );
    assert.strictEqual(lowCredLedger.rows[0].net, -600, 'Lower-value CUSTOMER_CREDIT net ledger delta must be -600');

    // 5. Lower-value Digital refund (EASYPAISA, requires refund_account_id, 0 physical cash)
    await assert.rejects(
      () =>
        replaceVoucher(pool, identity, vRes.voucher.id, {
          returned_qty: 1,
          replacement_items: [{ product_id: prodLow, quantity: 1, unit_price: 1400 }],
          refund_method: 'EASYPAISA',
          idempotency_key: `${runTag}_LOW_DIG_NOACC`,
        }),
      /refund_account_id is required/i
    );
    const epAccId = randomUUID();
    await pool.query(
      `INSERT INTO business_accounts (id, organization_id, branch_id, name, account_type, account_holder_name, account_number, created_by)
       VALUES ($1, $2, $3, $4, 'EASYPAISA', 'Test Holder', '03001234567', $5)`,
      [epAccId, orgId, branchId, `${runTag}_EP`, userId]
    );
    createdAccountIds.push(epAccId);
    const rLowDig = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodLow, quantity: 1, unit_price: 1400 }],
      refund_method: 'EASYPAISA',
      refund_account_id: epAccId,
      idempotency_key: `${runTag}_LOW_DIG`,
    });
    createdSaleIds.push(rLowDig.replacementSale.sale.id);
    assert.strictEqual(rLowDig.returnRecord.refund_method, 'EASYPAISA');
    assert.strictEqual(rLowDig.returnRecord.refund_account_id, epAccId);
    const lowDigCash = await pool.query(
      `SELECT COUNT(*)::int AS c FROM cash_movements WHERE reference_id IN ($1, $2)`,
      [rLowDig.replacementSale.sale.id, rLowDig.returnRecord.id]
    );
    assert.strictEqual(lowDigCash.rows[0].c, 0, 'Digital refund replacement must create 0 physical cash movements');
  });

  test('6-11. Failure injection rollback, retry after failure, replay after commit, and lost-response recovery', async () => {
    const { custId, prodA, prodHigh } = await seedFixtures();

    const vRes = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodA,
      product_name: `${runTag}_A`,
      voucher_qty: 2,
      voucher_sale_price: 2000,
      locked_purchase_price: 1200,
      payments: [{ method: 'CASH', amount: 4000 }],
      idempotency_key: `${runTag}_V_FAIL`,
    });
    createdVoucherIds.push(vRes.voucher.id);

    const stockBefore = Number(
      (await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodHigh, branchId])).rows[0].quantity
    );
    const salesBefore = Number(
      (await pool.query('SELECT COUNT(*)::int AS c FROM sales WHERE customer_id = $1', [custId])).rows[0].c
    );

    // 6. Failure BEFORE sale creation -> zero effects
    await assert.rejects(
      () =>
        replaceVoucher(
          pool,
          identity,
          vRes.voucher.id,
          {
            returned_qty: 1,
            replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
            payments: [{ method: 'CASH', amount: 600 }],
            idempotency_key: `${runTag}_F_BEFORE`,
          },
          { beforeSale: () => { throw new Error('INJECTED_BEFORE_SALE'); } }
        ),
      /INJECTED_BEFORE_SALE/
    );

    // 7. Failure AFTER completeSaleTx but BEFORE returnVoucherTx -> ENTIRE replacement sale rolled back!
    await assert.rejects(
      () =>
        replaceVoucher(
          pool,
          identity,
          vRes.voucher.id,
          {
            returned_qty: 1,
            replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
            payments: [{ method: 'CASH', amount: 600 }],
            idempotency_key: `${runTag}_F_MID`,
          },
          { afterSaleBeforeReturn: () => { throw new Error('INJECTED_AFTER_SALE_BEFORE_RETURN'); } }
        ),
      /INJECTED_AFTER_SALE_BEFORE_RETURN/
    );

    // 8. Failure AFTER returnVoucherTx BEFORE commit -> BOTH sale and voucher return rolled back!
    await assert.rejects(
      () =>
        replaceVoucher(
          pool,
          identity,
          vRes.voucher.id,
          {
            returned_qty: 1,
            replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
            payments: [{ method: 'CASH', amount: 600 }],
            idempotency_key: `${runTag}_F_COMMIT`,
          },
          { afterReturnBeforeCommit: () => { throw new Error('INJECTED_BEFORE_COMMIT'); } }
        ),
      /INJECTED_BEFORE_COMMIT/
    );

    // Verify ZERO DB side effects from all 3 injected failures!
    const stockAfterFails = Number(
      (await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodHigh, branchId])).rows[0].quantity
    );
    const salesAfterFails = Number(
      (await pool.query('SELECT COUNT(*)::int AS c FROM sales WHERE customer_id = $1', [custId])).rows[0].c
    );
    const vRetAfterFails = Number(
      (await pool.query('SELECT returned_qty FROM pos_direct_vouchers WHERE id = $1', [vRes.voucher.id])).rows[0].returned_qty
    );
    assert.strictEqual(stockAfterFails, stockBefore, 'Stock must be completely unchanged after rolled-back replacements');
    assert.strictEqual(salesAfterFails, salesBefore, 'Sales count must be completely unchanged after rolled-back replacements');
    assert.strictEqual(vRetAfterFails, 0, 'Voucher returned_qty must remain 0 after rolled-back replacements');

    // 9. Retry AFTER failed transaction using the exact same idempotency_key succeeds cleanly!
    const rRecovered = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
      payments: [{ method: 'CASH', amount: 600 }],
      idempotency_key: `${runTag}_F_COMMIT`,
    });
    createdSaleIds.push(rRecovered.replacementSale.sale.id);
    assert.strictEqual(rRecovered.idempotentReplay, false);

    // 10 & 11. Retry after successful commit / simulated lost HTTP response returns original result with ZERO duplicates
    const rReplay = await replaceVoucher(pool, identity, vRes.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
      payments: [{ method: 'CASH', amount: 600 }],
      idempotency_key: `${runTag}_F_COMMIT`,
    });
    assert.strictEqual(rReplay.idempotentReplay, true);
    assert.strictEqual(rReplay.returnRecord.id, rRecovered.returnRecord.id);
    assert.strictEqual(rReplay.replacementSale.sale.id, rRecovered.replacementSale.sale.id);

    const salesAfterReplay = Number(
      (await pool.query('SELECT COUNT(*)::int AS c FROM sales WHERE customer_id = $1', [custId])).rows[0].c
    );
    assert.strictEqual(salesAfterReplay, salesBefore + 1, 'Replay must NOT create a second replacement sale');
  });

  test('12-13. Concurrent replacement requests serialize via voucher lock; loser creates ZERO sales/payments/stock moves', async () => {
    const { custId, prodA, prodHigh } = await seedFixtures();

    // 1-unit voucher: only ONE replacement can ever succeed
    const vRes = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodA,
      product_name: `${runTag}_A`,
      voucher_qty: 1,
      voucher_sale_price: 2000,
      locked_purchase_price: 1200,
      payments: [{ method: 'CASH', amount: 2000 }],
      idempotency_key: `${runTag}_V_CONC`,
    });
    createdVoucherIds.push(vRes.voucher.id);

    const stockBefore = Number(
      (await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodHigh, branchId])).rows[0].quantity
    );

    const [res1, res2] = await Promise.allSettled([
      replaceVoucher(pool, identity, vRes.voucher.id, {
        returned_qty: 1,
        replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
        payments: [{ method: 'CASH', amount: 600 }],
        idempotency_key: `${runTag}_CONC_1`,
      }),
      replaceVoucher(pool, identity, vRes.voucher.id, {
        returned_qty: 1,
        replacement_items: [{ product_id: prodHigh, quantity: 1, unit_price: 2600 }],
        payments: [{ method: 'CASH', amount: 600 }],
        idempotency_key: `${runTag}_CONC_2`,
      }),
    ]);

    const fulfilled = [res1, res2].filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled');
    const rejected = [res1, res2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    assert.strictEqual(fulfilled.length, 1, 'Exactly one concurrent replacement must succeed');
    assert.strictEqual(rejected.length, 1, 'Exactly one concurrent replacement must be rejected');
    assert.match(String(rejected[0]!.reason?.message || rejected[0]!.reason), /0 delivered unit/i);

    createdSaleIds.push(fulfilled[0]!.value.replacementSale.sale.id);

    // Verify ONLY ONE sale, ONE stock deduction, and returned_qty = 1 exist
    const salesCount = Number(
      (await pool.query('SELECT COUNT(*)::int AS c FROM sales WHERE customer_id = $1', [custId])).rows[0].c
    );
    const stockAfter = Number(
      (await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodHigh, branchId])).rows[0].quantity
    );
    const vRetCount = Number(
      (await pool.query('SELECT COUNT(*)::int AS c FROM pos_voucher_returns WHERE voucher_id = $1', [vRes.voucher.id])).rows[0].c
    );

    assert.strictEqual(salesCount, 1, 'Losing concurrent request must NOT create any replacement sale');
    assert.strictEqual(stockAfter, stockBefore - 1, 'Stock must be deducted exactly once');
    assert.strictEqual(vRetCount, 1, 'Exactly one voucher return record must exist');
  });
});
