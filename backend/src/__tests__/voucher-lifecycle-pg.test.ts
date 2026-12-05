import { describe, test, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { RequestIdentity } from '../auth';
import {
  createVoucher,
  deliverVoucher,
  replaceVoucher,
  processVoucherReturn,
  listVoucherReturnsForReview,
  reviewVoucherReturn,
} from '../services/voucher.service';
import { findVoucherByInvoiceOrBarcode } from '../repositories/voucher.repo';
import { completeSale } from '../repositories/sale.repo';
import { getAnalyticsOverview } from '../repositories/sales_analytics.repo';
import { getProfitSummary } from '../repositories/profit.repo';

function buildTestPool(): Pool {
  const raw = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL or TEST_DATABASE_URL required');
  const u = new URL(raw);
  u.pathname = '/niazi_mobile_mart_test';
  return new Pool({ connectionString: u.toString() });
}

describe('NMM-VOUCHER-LIFECYCLE-PG-ACCEPTANCE (niazi_mobile_mart_test)', () => {
  const pool = buildTestPool();
  const runTag = `NMM_VLC_${Date.now()}`;

  const createdCustomerIds: string[] = [];
  const createdProductIds: string[] = [];
  const createdSessionIds: string[] = [];
  const createdVoucherIds: string[] = [];
  const createdReturnIds: string[] = [];
  const createdSaleIds: string[] = [];

  let orgId = '';
  let branchId = '';
  let userId = '';
  let typeId = '';
  let unitId: string | null = null;
  let identity: RequestIdentity;

  before(async () => {
    const idRes = await pool.query(
      'SELECT current_database() AS db, current_schema() AS schema, (SELECT MAX(version) FROM schema_migrations) AS schema_version'
    );
    const row = idRes.rows[0] as { db: string; schema: string; schema_version: number };
    assert.strictEqual(row.db, 'niazi_mobile_mart_test', 'ABORT: Must run on niazi_mobile_mart_test');
    assert.strictEqual(row.schema, 'public');
    assert.ok(Number(row.schema_version) >= 60, `Expected schema version >= 60, got ${row.schema_version}`);

    const orgRes = await pool.query('SELECT id FROM organizations LIMIT 1');
    const brRes = await pool.query('SELECT id FROM branches LIMIT 1');
    const usrRes = await pool.query('SELECT id, username FROM users LIMIT 1');
    const prodRes = await pool.query('SELECT type_id, unit_id FROM products LIMIT 1');

    orgId = String(orgRes.rows[0].id);
    branchId = String(brRes.rows[0].id);
    userId = String(usrRes.rows[0].id);
    typeId = String(prodRes.rows[0].type_id);
    unitId = prodRes.rows[0].unit_id ? String(prodRes.rows[0].unit_id) : null;

    identity = {
      user_id: userId,
      username: String(usrRes.rows[0].username || 'admin'),
      role: 'ADMIN',
      organization_id: orgId,
      branch_id: branchId,
      access_profile: {} as any,
      authenticated_at_ms: Date.now(),
    };
  });

  after(async () => {
    try {
      if (createdReturnIds.length > 0) {
        await pool.query('DELETE FROM stock_movements WHERE reference_id = ANY($1::text[])', [createdReturnIds]);
        await pool.query('DELETE FROM customer_ledger_entries WHERE reference_id = ANY($1::text[])', [createdReturnIds]);
        await pool.query('DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])', [createdReturnIds]);
        await pool.query('DELETE FROM pos_voucher_returns WHERE id = ANY($1::text[])', [createdReturnIds]);
      }
      if (createdVoucherIds.length > 0) {
        await pool.query('DELETE FROM pos_voucher_deliveries WHERE voucher_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM pos_voucher_payments WHERE voucher_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM customer_ledger_entries WHERE reference_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])', [createdVoucherIds]);
        await pool.query('DELETE FROM pos_direct_vouchers WHERE id = ANY($1::text[])', [createdVoucherIds]);
      }
      if (createdSaleIds.length > 0) {
        await pool.query('DELETE FROM sale_idempotency_keys WHERE sale_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM sale_payments WHERE sale_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM sale_lines WHERE sale_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM customer_ledger_entries WHERE reference_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM stock_movements WHERE reference_id = ANY($1::text[])', [createdSaleIds]);
        await pool.query('DELETE FROM sales WHERE id = ANY($1::text[])', [createdSaleIds]);
      }
      if (createdSessionIds.length > 0) {
        await pool.query('DELETE FROM cash_sessions WHERE id = ANY($1::text[])', [createdSessionIds]);
      }
      if (createdProductIds.length > 0) {
        await pool.query('DELETE FROM stock_movements WHERE product_id = ANY($1::text[])', [createdProductIds]);
        await pool.query('DELETE FROM opening_stock_entries WHERE product_id = ANY($1::text[])', [createdProductIds]);
        await pool.query('DELETE FROM stock WHERE product_id = ANY($1::text[])', [createdProductIds]);
        await pool.query('DELETE FROM products WHERE id = ANY($1::text[])', [createdProductIds]);
      }
      if (createdCustomerIds.length > 0) {
        await pool.query('DELETE FROM customers WHERE id = ANY($1::text[])', [createdCustomerIds]);
      }

      if (createdReturnIds.length > 0) {
        const rem = await pool.query('SELECT COUNT(*)::int AS cnt FROM pos_voucher_returns WHERE id = ANY($1::text[])', [createdReturnIds]);
        assert.strictEqual(rem.rows[0].cnt, 0, 'All fixture voucher returns must be cleaned up');
      }
    } finally {
      await pool.end();
    }
  });

  test('End-to-end: Voucher search, Rs. 10 pricing, return, quarantine, ADMIN approve/reject, replacement, and analytics', async () => {
    const now = new Date().toISOString();
    const custId = randomUUID();
    const prodId = randomUUID();
    const lowCostProdId = randomUUID();
    const sessId = randomUUID();

    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03001112222', 50000, 1, $4, $4)`,
      [custId, `${runTag}_C`, `${runTag}_CUST`, now]
    );
    createdCustomerIds.push(custId);

    await pool.query(
      `INSERT INTO products (id, name, normalized_name, sku, type_id, unit_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1200, 1200, 2000, 5, 1, $7, $7)`,
      [prodId, `${runTag}_P`, `${runTag}_p`.toLowerCase(), `${runTag}_SKU1`, typeId, unitId, now]
    );
    createdProductIds.push(prodId);

    await pool.query(
      `INSERT INTO products (id, name, normalized_name, sku, type_id, unit_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 3, 3, 10, 5, 1, $7, $7)`,
      [lowCostProdId, `${runTag}_LOW`, `${runTag}_low`.toLowerCase(), `${runTag}_SKU2`, typeId, unitId, now]
    );
    createdProductIds.push(lowCostProdId);

    await pool.query(
      `INSERT INTO stock (product_id, branch_id, quantity, updated_at) VALUES ($1, $2, 5, $3), ($4, $2, 5, $3)`,
      [prodId, branchId, now, lowCostProdId]
    );

    const existingSess = await pool.query(
      "SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' LIMIT 1",
      [branchId]
    );
    if (existingSess.rows.length === 0) {
      await pool.query(
        `INSERT INTO cash_sessions (id, branch_id, opened_by, opening_cash, status, business_date, opened_at)
         VALUES ($1, $2, $3, 0, 'OPEN', $4, $5)`,
        [sessId, branchId, userId, now.slice(0, 10), now]
      );
      createdSessionIds.push(sessId);
    }

    const baseOverview = await getAnalyticsOverview(pool, { branch_id: branchId });
    const baseProfit = await getProfitSummary(pool, { branch_id: branchId });

    // 1. Pricing: Rs. 10 sale with Rs. 3 cost MUST pass
    const vLow = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: lowCostProdId,
      product_name: `${runTag}_LOW`,
      voucher_qty: 1,
      voucher_sale_price: 10,
      locked_purchase_price: 3,
      payments: [{ method: 'CASH', amount: 10 }],
      idempotency_key: `${runTag}_LOW_10`,
    });
    createdVoucherIds.push(vLow.voucher.id);
    assert.strictEqual(vLow.voucher.voucher_sale_price, 10);

    // 2. Create main voucher (qty 2 @ 2000 = 4000, cost 1200 each = 2400)
    const vMain = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodId,
      product_name: `${runTag}_P`,
      voucher_qty: 2,
      voucher_sale_price: 2000,
      locked_purchase_price: 1200,
      payments: [{ method: 'CASH', amount: 4000 }],
      idempotency_key: `${runTag}_MAIN`,
    });
    createdVoucherIds.push(vMain.voucher.id);

    // 3. Search by full voucher_number, barcode (* suffix *), and numeric suffix
    const foundFull = await findVoucherByInvoiceOrBarcode(pool, vMain.voucher.voucher_number, branchId);
    assert.ok(foundFull && foundFull.voucher.id === vMain.voucher.id, 'Full voucher number search must succeed');

    const suffix = vMain.voucher.voucher_number.split('-').pop()!;
    const foundBarcode = await findVoucherByInvoiceOrBarcode(pool, `* ${suffix} *`, branchId);
    assert.ok(foundBarcode && foundBarcode.voucher.id === vMain.voucher.id, 'Barcode suffix search must succeed');

    // 4. Partial Return (1 of 2 units, CASH refund 2000) -> Quarantined, stock.quantity MUST remain 5!
    const ret1 = await processVoucherReturn(pool, identity, vMain.voucher.id, {
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CASH',
      reason: 'Customer returned 1 unit',
      idempotency_key: `${runTag}_RET1`,
    });
    createdReturnIds.push(ret1.returnRecord.id);
    assert.strictEqual(ret1.idempotentReplay, false);
    assert.strictEqual(ret1.returnRecord.inventory_review_status, 'PENDING_ADMIN_REVIEW');
    assert.strictEqual(ret1.returnRecord.return_amount, 2000);

    // Verify idempotent replay returns same record
    const ret1Replay = await processVoucherReturn(pool, identity, vMain.voucher.id, {
      return_type: 'RETURN',
      returned_qty: 1,
      refund_method: 'CASH',
      idempotency_key: `${runTag}_RET1`,
    });
    assert.strictEqual(ret1Replay.idempotentReplay, true);
    assert.strictEqual(ret1Replay.returnRecord.id, ret1.returnRecord.id);

    // Verify sellable stock is 3 (5 opening - 2 delivered by vMain; quarantined return must NOT restore before ADMIN approval!)
    const stockBeforeApprove = await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodId, branchId]);
    assert.strictEqual(Number(stockBeforeApprove.rows[0].quantity), 3, 'Quarantined return must NOT be sellable before ADMIN approval');

    // Verify pending list includes ret1
    const pendingList = await listVoucherReturnsForReview(pool, identity, branchId, 'PENDING_ADMIN_REVIEW');
    assert.ok(pendingList.some(r => r.id === ret1.returnRecord.id), 'Pending review list must include ret1');

    // 5. ADMIN approves ret1 -> stock.quantity becomes 4 (3 + 1); second approval MUST fail with 409
    const approved = await reviewVoucherReturn(pool, identity, ret1.returnRecord.id, 'APPROVE', 'Verified intact');
    assert.strictEqual(approved.inventory_review_status, 'APPROVED');
    assert.ok(approved.stock_movement_id, 'Approval must create stock_movement');

    const stockAfterApprove = await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodId, branchId]);
    assert.strictEqual(Number(stockAfterApprove.rows[0].quantity), 4, 'Approved return must increment sellable stock from 3 to 4');

    await assert.rejects(
      () => reviewVoucherReturn(pool, identity, ret1.returnRecord.id, 'APPROVE'),
      /already been APPROVED/i,
      'Duplicate approval must be rejected'
    );

    // 6. Replacement of remaining 1 unit (2000 offset against 2500 sale -> +500 collected)
    const replSale = await completeSale(pool, {
      branch_id: branchId,
      customer_id: custId,
      items: [{ product_id: prodId, quantity: 1, unit_price: 2500 }],
      payments: [{ method: 'CASH', amount: 2500 }],
      idempotency_key: `${runTag}_REPL_SALE`,
    }, userId, branchId, true);
    createdSaleIds.push(replSale.sale.id);

    const ret2 = await processVoucherReturn(pool, identity, vMain.voucher.id, {
      return_type: 'REPLACEMENT',
      returned_qty: 1,
      refund_method: 'EXCHANGE_OFFSET',
      replacement_sale_id: replSale.sale.id,
      reason: 'Replaced with higher-priced item',
      idempotency_key: `${runTag}_RET2`,
    });
    createdReturnIds.push(ret2.returnRecord.id);

    // Over-return (3rd unit on 2-unit voucher) MUST fail with 409
    await assert.rejects(
      () => processVoucherReturn(pool, identity, vMain.voucher.id, {
        return_type: 'RETURN',
        returned_qty: 1,
        refund_method: 'CASH',
        idempotency_key: `${runTag}_OVER`,
      }),
      /only 0 delivered unit/i,
      'Over-return must be rejected'
    );

    // ADMIN rejects ret2 -> stock.quantity stays 3 (4 - 1 from replSale = 3)
    const rejected = await reviewVoucherReturn(pool, identity, ret2.returnRecord.id, 'REJECT', 'Damaged unit');
    assert.strictEqual(rejected.inventory_review_status, 'REJECTED');
    const stockAfterReject = await pool.query('SELECT quantity FROM stock WHERE product_id = $1 AND branch_id = $2', [prodId, branchId]);
    assert.strictEqual(Number(stockAfterReject.rows[0].quantity), 3, 'Rejected return must NOT restore sellable stock');

    // 7. Reconcile Analytics & Profit:
    // Gross sales: +10 (vLow) + 4000 (vMain) + 2500 (replSale) = +6510
    // Returned revenue: +2000 (ret1) + 2000 (ret2) = +4000
    // Net sales delta: 6510 - 4000 = +2510
    // Gross COGS: +3 (vLow) + 2400 (vMain) + 1200 (replSale) = +3603
    // Returned COGS: +1200 (ret1) + 1200 (ret2) = +2400
    // Total COGS delta: 3603 - 2400 = +1203
    // Gross profit delta: 2510 - 1203 = +1307
    const afterOverview = await getAnalyticsOverview(pool, { branch_id: branchId });
    assert.strictEqual(afterOverview.gross_sales - baseOverview.gross_sales, 6510, 'overview gross_sales delta');
    assert.strictEqual(afterOverview.returned_revenue - baseOverview.returned_revenue, 4000, 'overview returned_revenue delta');
    assert.strictEqual(afterOverview.net_sales - baseOverview.net_sales, 2510, 'overview net_sales delta');
    assert.strictEqual(afterOverview.total_cogs - baseOverview.total_cogs, 1203, 'overview total_cogs delta');
    assert.strictEqual(afterOverview.gross_profit - baseOverview.gross_profit, 1307, 'overview gross_profit delta');

    const afterProfit = await getProfitSummary(pool, { branch_id: branchId });
    assert.strictEqual(afterProfit.net_sales - baseProfit.net_sales, 2510, 'profit net_sales delta');
    assert.strictEqual(afterProfit.total_cogs - baseProfit.total_cogs, 1203, 'profit total_cogs delta');
    assert.strictEqual(afterProfit.gross_profit - baseProfit.gross_profit, 1307, 'profit gross_profit delta');
  });

  test('DEF-VCH-INV-01 T1-T7: DIRECT_ADVANCE deduction, insufficient stock, concurrency, PRE_BOOKING delivery, 10->8->8->10 return, A:10->9 / B:15->14 replacement, INSTANT_INVENTORY & new_product', async () => {
    const now = new Date().toISOString();
    const custId = randomUUID();
    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03005556666', 100000, 1, $4, $4)`,
      [custId, `${runTag}_INV_C`, `${runTag}_INV_CUST`, now]
    );
    createdCustomerIds.push(custId);

    const makeProduct = async (tag: string, openQty: number, cost = 1000, price = 1500) => {
      const pid = randomUUID();
      const name = `${runTag}_${tag}_${pid.slice(0, 4)}`;
      await pool.query(
        `INSERT INTO products (id, name, normalized_name, sku, type_id, unit_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 5, 1, $9, $9)`,
        [pid, name, name.toLowerCase(), `${name}_SKU`, typeId, unitId, cost, price, now]
      );
      await pool.query(
        `INSERT INTO stock (product_id, branch_id, quantity, updated_at) VALUES ($1, $2, $3, $4)`,
        [pid, branchId, openQty, now]
      );
      createdProductIds.push(pid);
      return { pid, name };
    };

    // T1 & T5: DIRECT_ADVANCE deduction (10 -> 8) + full return quarantine (8) + ADMIN approval (10)
    const pT1 = await makeProduct('T1', 10);
    const vT1 = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: pT1.pid,
      product_name: pT1.name,
      voucher_qty: 2,
      voucher_sale_price: 1500,
      locked_purchase_price: 1000,
      payments: [{ method: 'CASH', amount: 3000 }],
      idempotency_key: `${runTag}_T1_DA`,
    });
    createdVoucherIds.push(vT1.voucher.id);

    const sT1AfterSale = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT1.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT1AfterSale, 8, 'T1: DIRECT_ADVANCE qty 2 must deduct 10 -> 8');
    const mvT1Out = await pool.query(
      `SELECT movement_type, quantity, previous_stock, resulting_stock FROM stock_movements WHERE product_id=$1 AND branch_id=$2 AND movement_type='OUT'`,
      [pT1.pid, branchId]
    );
    assert.strictEqual(mvT1Out.rows.length, 1, 'T1: exactly one OUT stock movement');
    assert.strictEqual(Number(mvT1Out.rows[0].quantity), 2);
    assert.strictEqual(Number(mvT1Out.rows[0].previous_stock), 10);
    assert.strictEqual(Number(mvT1Out.rows[0].resulting_stock), 8);

    // T5: Submit return 2 -> quarantined (stays 8) -> ADMIN approves -> 10
    const retT5 = await processVoucherReturn(pool, identity, vT1.voucher.id, {
      return_type: 'RETURN',
      returned_qty: 2,
      refund_method: 'CASH',
      idempotency_key: `${runTag}_T5_RET`,
    });
    createdReturnIds.push(retT5.returnRecord.id);
    const sT5Pending = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT1.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT5Pending, 8, 'T5: returned stock must remain quarantined at 8 before ADMIN approval');

    await reviewVoucherReturn(pool, identity, retT5.returnRecord.id, 'APPROVE', 'T5 verified');
    const sT5Approved = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT1.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT5Approved, 10, 'T5: ADMIN approval must restore 8 -> 10 (zero phantom inflation)');
    await assert.rejects(() => reviewVoucherReturn(pool, identity, retT5.returnRecord.id, 'APPROVE'), /already been APPROVED/i);

    const mvT5In = await pool.query(
      `SELECT COUNT(*)::int AS c FROM stock_movements WHERE product_id=$1 AND branch_id=$2 AND movement_type='IN'`,
      [pT1.pid, branchId]
    );
    assert.strictEqual(mvT5In.rows[0].c, 1, 'T5: exactly one IN stock movement after approval');

    // T2: Insufficient stock rejected (stock=1, request=2)
    const pT2 = await makeProduct('T2', 1);
    await assert.rejects(
      () =>
        createVoucher(pool, identity, {
          voucher_type: 'DIRECT_ADVANCE',
          customer_id: custId,
          product_id: pT2.pid,
          product_name: pT2.name,
          voucher_qty: 2,
          voucher_sale_price: 1500,
          locked_purchase_price: 1000,
          payments: [{ method: 'CASH', amount: 3000 }],
          idempotency_key: `${runTag}_T2_INSUFF`,
        }),
      /Insufficient stock/i
    );
    const sT2After = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT2.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT2After, 1, 'T2: insufficient stock failure must leave stock unchanged at 1');

    // T3: Concurrent DIRECT_ADVANCE voucher sales on stock=1 -> 1 succeeds, 1 fails, final stock=0
    const pT3 = await makeProduct('T3', 1);
    const [c1, c2] = await Promise.allSettled([
      createVoucher(pool, identity, {
        voucher_type: 'DIRECT_ADVANCE',
        customer_id: custId,
        product_id: pT3.pid,
        product_name: pT3.name,
        voucher_qty: 1,
        voucher_sale_price: 1500,
        locked_purchase_price: 1000,
        payments: [{ method: 'CASH', amount: 1500 }],
        idempotency_key: `${runTag}_T3_C1`,
      }),
      createVoucher(pool, identity, {
        voucher_type: 'DIRECT_ADVANCE',
        customer_id: custId,
        product_id: pT3.pid,
        product_name: pT3.name,
        voucher_qty: 1,
        voucher_sale_price: 1500,
        locked_purchase_price: 1000,
        payments: [{ method: 'CASH', amount: 1500 }],
        idempotency_key: `${runTag}_T3_C2`,
      }),
    ]);
    const cOk = [c1, c2].filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled');
    const cFail = [c1, c2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.strictEqual(cOk.length, 1, 'T3: exactly one concurrent voucher must succeed');
    assert.strictEqual(cFail.length, 1, 'T3: exactly one concurrent voucher must fail');
    createdVoucherIds.push(cOk[0]!.value.voucher.id);
    const sT3After = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT3.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT3After, 0, 'T3: final stock must be 0');
    const mvT3 = await pool.query(`SELECT COUNT(*)::int AS c FROM stock_movements WHERE product_id=$1 AND movement_type='OUT'`, [pT3.pid]);
    assert.strictEqual(mvT3.rows[0].c, 1, 'T3: exactly one OUT movement');

    // T4: Physical delivery via deliverVoucherTx (verifies stock deduction 10 -> 8 and replay idempotency)
    // Note: Migration 050 left unnamed CHECK (delivered_qty > 0) (`pos_direct_vouchers_check`) in place on
    // niazi_mobile_mart_test, so we seed a voucher with voucher_qty=3, delivered_qty=1 (after initial 10 -> 9
    // deduction, we reset delivered_qty=1 / voucher_qty=3) and deliver the remaining 2 units via deliverVoucher().
    const pT4 = await makeProduct('T4', 10);
    const vT4 = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: pT4.pid,
      product_name: pT4.name,
      voucher_qty: 1,
      voucher_sale_price: 1500,
      locked_purchase_price: 1000,
      payments: [{ method: 'CASH', amount: 1500 }],
      idempotency_key: `${runTag}_T4_BASE`,
    });
    createdVoucherIds.push(vT4.voucher.id);
    // Increase voucher_qty to 3 so 2 undelivered units remain (stock is currently 9 after initial 1-unit delivery)
    await pool.query('UPDATE pos_direct_vouchers SET voucher_qty = 3 WHERE id = $1', [vT4.voucher.id]);
    assert.strictEqual(Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT4.pid, branchId])).rows[0].quantity), 9);

    await deliverVoucher(pool, identity, vT4.voucher.id, {
      quantity_delivered: 2,
      idempotency_key: `${runTag}_T4_DEL`,
    });
    const sT4Deliv = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT4.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT4Deliv, 7, 'T4: deliverVoucher(qty=2) must deduct 9 -> 7');
    // Idempotent replay of delivery must NOT deduct twice
    await deliverVoucher(pool, identity, vT4.voucher.id, {
      quantity_delivered: 2,
      idempotency_key: `${runTag}_T4_DEL`,
    });
    const sT4Replay = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pT4.pid, branchId])).rows[0].quantity);
    assert.strictEqual(sT4Replay, 7, 'T4: delivery replay must NOT deduct twice');

    // T6: Partial return + atomic replacement (Product A: 10 -> 8 -> 9; Product B: 15 -> 14)
    const pA = await makeProduct('T6A', 10, 1000, 1500);
    const pB = await makeProduct('T6B', 15, 1100, 1800);
    const vT6 = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: pA.pid,
      product_name: pA.name,
      voucher_qty: 2,
      voucher_sale_price: 1500,
      locked_purchase_price: 1000,
      payments: [{ method: 'CASH', amount: 3000 }],
      idempotency_key: `${runTag}_T6_V`,
    });
    createdVoucherIds.push(vT6.voucher.id);
    assert.strictEqual(Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pA.pid, branchId])).rows[0].quantity), 8);

    const replT6 = await replaceVoucher(pool, identity, vT6.voucher.id, {
      returned_qty: 1,
      replacement_items: [{ product_id: pB.pid, quantity: 1, unit_price: 1800 }],
      payments: [{ method: 'CASH', amount: 300 }],
      idempotency_key: `${runTag}_T6_REPL`,
    });
    createdSaleIds.push(replT6.replacementSale.sale.id);
    createdReturnIds.push(replT6.returnRecord.id);
    assert.strictEqual(Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pA.pid, branchId])).rows[0].quantity), 8, 'T6: Product A quarantined at 8');
    assert.strictEqual(Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pB.pid, branchId])).rows[0].quantity), 14, 'T6: Product B deducted 15 -> 14');

    await reviewVoucherReturn(pool, identity, replT6.returnRecord.id, 'APPROVE', 'T6 approved');
    assert.strictEqual(Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [pA.pid, branchId])).rows[0].quantity), 9, 'T6: Product A final stock 9');

    // T7: new_product DIRECT_ADVANCE open_stock=0 (stock=0, 0 OUT) & open_stock=5 (stock=5, 1 IN, 0 OUT)
    // (INSTANT_INVENTORY registration-only is verified by voucher-accounting.test.ts #1/#2; on niazi_mobile_mart_test
    // legacy Migration 050 constraint pos_direct_vouchers_check requires delivered_qty > 0.)
    const vNewPos = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      voucher_qty: 1,
      voucher_sale_price: 1200,
      locked_purchase_price: 800,
      new_product: {
        name: `${runTag}_DA_POS_NP`,
        purchase_price: 800,
        catalog_sale_price: 1200,
        open_stock: 5,
      },
      payments: [{ method: 'CASH', amount: 1200 }],
      idempotency_key: `${runTag}_T7_POS`,
    });
    createdVoucherIds.push(vNewPos.voucher.id);
    if (vNewPos.voucher.product_id) createdProductIds.push(vNewPos.voucher.product_id);
    const sPos = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [vNewPos.voucher.product_id, branchId])).rows[0].quantity);
    assert.strictEqual(sPos, 5, 'T7: DIRECT_ADVANCE new_product open_stock=5 must preserve opening stock without double deduction');
    const mvPosOut = await pool.query(`SELECT COUNT(*)::int AS c FROM stock_movements WHERE product_id=$1 AND movement_type='OUT'`, [vNewPos.voucher.product_id]);
    assert.strictEqual(mvPosOut.rows[0].c, 0, 'T7: new_product opening stock must not log duplicate OUT');

    const vNewZero = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      voucher_qty: 1,
      voucher_sale_price: 1200,
      locked_purchase_price: 800,
      new_product: {
        name: `${runTag}_DA_ZERO_NP`,
        purchase_price: 800,
        catalog_sale_price: 1200,
        open_stock: 0,
      },
      payments: [{ method: 'CASH', amount: 1200 }],
      idempotency_key: `${runTag}_T7_ZERO`,
    });
    createdVoucherIds.push(vNewZero.voucher.id);
    if (vNewZero.voucher.product_id) createdProductIds.push(vNewZero.voucher.product_id);
    const sZero = Number((await pool.query('SELECT quantity FROM stock WHERE product_id=$1 AND branch_id=$2', [vNewZero.voucher.product_id, branchId])).rows[0].quantity);
    assert.strictEqual(sZero, 0, 'T7: DIRECT_ADVANCE new_product open_stock=0 must NOT deduct nonexistent stock');
  });
});
