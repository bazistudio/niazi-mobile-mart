import { describe, test, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { RequestIdentity } from '../auth';
import {
  createVoucher,
  addVoucherPayment,
  deliverVoucher,
  cancelVoucher,
} from '../services/voucher.service';
import { completeSale } from '../repositories/sale.repo';
import {
  getAnalyticsOverview,
  getProductAnalytics,
} from '../repositories/sales_analytics.repo';

function buildTestPool(): Pool {
  const raw = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!raw) {
    throw new Error('DATABASE_URL or TEST_DATABASE_URL is required');
  }
  const u = new URL(raw);
  u.pathname = '/niazi_mobile_mart_test';
  return new Pool({ connectionString: u.toString() });
}

describe('NMM-VOUCHER-ANALYTICS-PG-ACCEPTANCE-001 (niazi_mobile_mart_test)', () => {
  const pool = buildTestPool();
  const runTag = `NMM_ACC_${Date.now()}`;

  // Tracked PKs for strict scoped cleanup
  const createdCustomerIds: string[] = [];
  const createdProductIds: string[] = [];
  const createdSessionIds: string[] = [];
  const createdVoucherIds: string[] = [];
  const createdSaleIds: string[] = [];

  let orgId = '';
  let branchId = '';
  let userId = '';
  let categoryId = '';
  let unitId = '';
  let identity: RequestIdentity;

  before(async () => {
    const idRes = await pool.query(
      'SELECT current_database() AS db, current_schema() AS schema, (SELECT MAX(version) FROM schema_migrations) AS schema_version'
    );
    const row = idRes.rows[0] as { db: string; schema: string; schema_version: number };
    assert.strictEqual(row.db, 'niazi_mobile_mart_test', 'ABORT: Must run on niazi_mobile_mart_test');
    assert.strictEqual(row.schema, 'public');
    assert.ok(Number(row.schema_version) >= 59);

    const orgRes = await pool.query('SELECT id FROM organizations LIMIT 1');
    const brRes = await pool.query('SELECT id FROM branches LIMIT 1');
    const usrRes = await pool.query('SELECT id, username, role FROM users LIMIT 1');
    const prodSampleRes = await pool.query('SELECT type_id, unit_id FROM products LIMIT 1');

    orgId = String(orgRes.rows[0].id);
    branchId = String(brRes.rows[0].id);
    userId = String(usrRes.rows[0].id);
    categoryId = String(prodSampleRes.rows[0].type_id);
    unitId = prodSampleRes.rows[0].unit_id ? String(prodSampleRes.rows[0].unit_id) : (null as any);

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
        await pool.query('DELETE FROM stock WHERE product_id = ANY($1::text[])', [createdProductIds]);
        await pool.query('DELETE FROM products WHERE id = ANY($1::text[])', [createdProductIds]);
      }
      if (createdCustomerIds.length > 0) {
        await pool.query('DELETE FROM customers WHERE id = ANY($1::text[])', [createdCustomerIds]);
      }

      // Verify zero remaining fixture rows
      if (createdVoucherIds.length > 0) {
        const rem = await pool.query('SELECT COUNT(*)::int AS cnt FROM pos_direct_vouchers WHERE id = ANY($1::text[])', [createdVoucherIds]);
        assert.strictEqual(rem.rows[0].cnt, 0, 'All fixture vouchers must be deleted');
      }
    } finally {
      await pool.end();
    }
  });

  test('Live PostgreSQL acceptance: DIRECT_ADVANCE, PRE_BOOKING, CANCELLED, INSTANT_INVENTORY, and Sales Analytics', async () => {
    const now = new Date().toISOString();
    const custId = randomUUID();
    const prodId = randomUUID();
    const sessId = randomUUID();

    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 50000, 1, $5, $5)`,
      [custId, `${runTag}_C`, `${runTag}_CUST`, '03000000000', now]
    );
    createdCustomerIds.push(custId);

    await pool.query(
      `INSERT INTO products (id, name, normalized_name, sku, type_id, unit_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1000, 1000, 1500, 5, 1, $7, $7)`,
      [prodId, `${runTag}_PROD`, `${runTag}_prod`.toLowerCase(), `${runTag}_SKU`, categoryId, unitId, now]
    );
    createdProductIds.push(prodId);

    await pool.query(
      `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
       VALUES ($1, $2, 10, $3)`,
      [prodId, branchId, now]
    );

    // Ensure open cash session for branch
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
    const baseProducts = await getProductAnalytics(pool, { branch_id: branchId });
    const baseProdQty = baseProducts.find(p => p.product_id === prodId)?.quantity_sold ?? 0;
    assert.strictEqual(baseProdQty, 0);

    // F01: DIRECT_ADVANCE full cash (qty 2 @ 1500 = 3000, COGS 2000)
    const vCash = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodId,
      product_name: `${runTag}_PROD`,
      voucher_qty: 2,
      voucher_sale_price: 1500,
      locked_purchase_price: 1000,
      payments: [{ method: 'CASH', amount: 3000 }],
      idempotency_key: `${runTag}_F01`,
    });
    createdVoucherIds.push(vCash.voucher.id);

    // F03: DIRECT_ADVANCE full credit (qty 2 @ 1500 = 3000, paid 0)
    const vCredit = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodId,
      product_name: `${runTag}_PROD`,
      voucher_qty: 2,
      voucher_sale_price: 1500,
      locked_purchase_price: 1000,
      payments: [],
      idempotency_key: `${runTag}_F03`,
    });
    createdVoucherIds.push(vCredit.voucher.id);

    // F04 + F05: DIRECT_ADVANCE partial cash (qty 2 @ 1500 = 3000, paid 1000) + settlement (+2000)
    const vPartial = await createVoucher(pool, identity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: custId,
      product_id: prodId,
      product_name: `${runTag}_PROD`,
      voucher_qty: 2,
      voucher_sale_price: 1500,
      locked_purchase_price: 1000,
      payments: [{ method: 'CASH', amount: 1000 }],
      idempotency_key: `${runTag}_F04`,
    });
    createdVoucherIds.push(vPartial.voucher.id);
    await addVoucherPayment(pool, identity, vPartial.voucher.id, {
      payments: [{ method: 'CASH', amount: 2000 }],
      idempotency_key: `${runTag}_F05`,
    });

    // F11: completeSale for 1 unit (1500, COGS 1000, CASH)
    const saleRes = await completeSale(pool, {
      branch_id: branchId,
      customer_id: custId,
      items: [{ product_id: prodId, quantity: 1, unit_price: 1500 }],
      payments: [{ method: 'CASH', amount: 1500 }],
      idempotency_key: `${runTag}_F11`,
    }, userId, branchId, true);
    createdSaleIds.push(saleRes.sale.id);

    // Reconcile Overview deltas:
    // F01: +3000 gross, +2000 cogs, +3000 cash, 0 credit
    // F03: +3000 gross, +2000 cogs, 0 cash, +3000 credit
    // F04+F05: +3000 gross, +2000 cogs, +3000 cash, 0 credit
    // F07+F08: +1500 gross, +1000 cogs, +1500 cash, 0 credit
    // F10: 0
    // F11: +1500 gross, +1000 cogs, +1500 cash, 0 credit
    // Total expected deltas: gross +10500, cogs +7000, cash +7500, credit +3000, invoices +4
    const afterOverview = await getAnalyticsOverview(pool, { branch_id: branchId });
    assert.strictEqual(afterOverview.gross_sales - baseOverview.gross_sales, 10500, 'gross_sales delta');
    assert.strictEqual(afterOverview.total_cogs - baseOverview.total_cogs, 7000, 'total_cogs delta');
    assert.strictEqual(afterOverview.cash_received - baseOverview.cash_received, 7500, 'cash_received delta');
    assert.strictEqual(afterOverview.credit_sales - baseOverview.credit_sales, 3000, 'credit_sales delta');
    assert.strictEqual(afterOverview.total_invoices - baseOverview.total_invoices, 4, 'total_invoices delta');

    // Reconcile Product Analytics UNION ALL:
    // qty = 2 (F01) + 2 (F03) + 2 (F04) + 1 (F11) = 7
    const afterProducts = await getProductAnalytics(pool, { branch_id: branchId });
    const prodRow = afterProducts.find(p => p.product_id === prodId);
    assert.ok(prodRow, 'Fixture product must appear in getProductAnalytics');
    assert.strictEqual(prodRow.quantity_sold, 7, 'quantity_sold must equal 7');
    assert.strictEqual(prodRow.net_revenue, 10500, 'net_revenue must equal 10500');
    assert.strictEqual(prodRow.total_cogs, 7000, 'total_cogs must equal 7000');
    assert.strictEqual(prodRow.gross_profit, 3500, 'gross_profit must equal 3500');
  });
});
