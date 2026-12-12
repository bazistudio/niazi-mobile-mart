/**
 * NMM-POS-EXCHANGE-CASH-CREDIT-OVERRIDE-PG-001
 * Isolated PostgreSQL Integration Test — niazi_local_test ONLY
 *
 * Verifies POS exchange CASH/CREDIT operator overrides (2600 -> 2700, +100 diff):
 *   Test A — Original CREDIT, operator overrides to CASH
 *   Test B — Original CASH, operator overrides to CREDIT
 *   Test C — Original CREDIT, operator retains CREDIT
 *   Test D — Original CASH, operator retains CASH
 *   Test E — Idempotent replay (both CASH override & CREDIT override)
 *   Test F — Missing positive-difference settlement method (400, no silent CASH)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { processAtomicExchange } from '../repositories/exchange.repo';

const DB_URL = process.env['TEST_DATABASE_URL'] || process.env['DATABASE_URL'] || '';

test('NMM-POS-EXCHANGE-CASH-CREDIT-OVERRIDE-PG-001 (niazi_local_test)', async (t) => {
  assert.ok(DB_URL.includes('niazi_local_test'), 'Refusing to run: DATABASE_URL must target niazi_local_test');
  const pool = new Pool({ connectionString: DB_URL });

  // Strict DB identity gate
  const idRes = await pool.query<{ db: string; usr: string; host: string; port: number; schema: string }>(
    `SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS host, inet_server_port() AS port, current_schema() AS schema`
  );
  const idRow = idRes.rows[0]!;
  assert.equal(idRow.db, 'niazi_local_test', `Expected niazi_local_test, got ${idRow.db}`);
  assert.ok(idRow.host.startsWith('127.0.0.1'), `Expected 127.0.0.1, got ${idRow.host}`);
  assert.equal(Number(idRow.port), 5432, `Expected port 5432, got ${idRow.port}`);

  const tag = `EXCC-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const now = new Date().toISOString();

  const orgId = uuidv4();
  const branchId = uuidv4();
  const userId = uuidv4();
  const customerId = uuidv4();
  const cashSessionId = uuidv4();
  const prodOldId = uuidv4();
  const prodNewId = uuidv4();

  try {
    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3)`,
      [orgId, `CC Org ${tag}`, now]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, $5, $5)`,
      [branchId, orgId, `CC Branch ${tag}`, `CB${tag.slice(-4)}`, now]
    );
    await pool.query(
      `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'test-hash', 'ADMIN', 1, $5, $5)`,
      [userId, branchId, `CC Admin ${tag}`, `ccadmin_${tag}`, now]
    );
    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03000000077', 200000, 1, $4, $4)`,
      [customerId, `CCCUST-${tag}`, `CC Cust ${tag}`, now]
    );
    await pool.query(
      `INSERT INTO cash_sessions (id, branch_id, business_date, opening_cash, status, opened_at, opened_by)
       VALUES ($1, $2, CURRENT_DATE, 10000, 'OPEN', $3, $4)`,
      [cashSessionId, branchId, now, userId]
    );

    const ptRes = await pool.query<{ id: string }>('SELECT id FROM product_types LIMIT 1');
    const typeId = ptRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO products (id, name, normalized_name, sku, type_id, purchase_price, average_cost, sale_price, is_active, created_at, updated_at)
       VALUES ($1, $3, LOWER($3), $4, $7, 2000, 2000, 2600, 1, $8, $8),
              ($2, $5, LOWER($5), $6, $7, 2100, 2100, 2700, 1, $8, $8)`,
      [prodOldId, prodNewId, `CCOld ${tag}`, `SKU-CCO-${tag}`, `CCNew ${tag}`, `SKU-CCN-${tag}`, typeId, now]
    );
    await pool.query(
      `INSERT INTO stock (branch_id, product_id, quantity, updated_at)
       VALUES ($1, $2, 30, $4), ($1, $3, 30, $4)`,
      [branchId, prodOldId, prodNewId, now]
    );

    const getCustomerBalance = async () => {
      const r = await pool.query<{ bal: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1`,
        [customerId]
      );
      return Number(r.rows[0]?.bal ?? 0);
    };

    const seedOriginalSale = async (suffix: string, mode: 'CASH' | 'CREDIT') => {
      const sId = uuidv4();
      const lId = uuidv4();
      const invNo = `CCORIG-${tag}-${suffix}`;
      const isCredit = mode === 'CREDIT';
      await pool.query(
        `INSERT INTO sales (id, invoice_number, branch_id, customer_id, customer_name_snapshot, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, performed_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 2600, 0, 0, 2600, $6, 0, $7, 'COMPLETED', $8, $9, $9)`,
        [sId, invNo, branchId, customerId, `CC Cust ${tag}`, isCredit ? 0 : 2600, isCredit ? 'UNPAID' : 'PAID', userId, now]
      );
      await pool.query(
        `INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, unit_price, cost_price_snapshot, quantity, discount, line_total, created_at)
         VALUES ($1, $2, $3, $4, $5, 2600, 2000, 1, 0, 2600, $6)`,
        [lId, sId, prodOldId, `CCOld ${tag}`, `SKU-CCO-${tag}`, now]
      );
      if (isCredit) {
        const curBal = await getCustomerBalance();
        await pool.query(
          `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
           VALUES ($1, $2, $3, $4, 'SALE', 2600, 0, $5, $6, $7, $8)`,
          [uuidv4(), customerId, sId, invNo, curBal + 2600, `Credit Sale ${invNo}`, userId, now]
        );
      }
      return { sId, lId };
    };

    // Stored for Test E idempotent replay
    let testAOrig = { sId: '', lId: '' };
    let testAIdem = `cc-idem-a-${tag}`;
    let testASaleId = '';

    let testBOrig = { sId: '', lId: '' };
    let testBIdem = `cc-idem-b-${tag}`;
    let testBSaleId = '';

    // ── Test A: Original CREDIT, operator overrides to CASH ──
    await t.test('A. Original CREDIT -> operator overrides to CASH (+100 cash-in, zero customer debit)', async () => {
      testAOrig = await seedOriginalSale('A', 'CREDIT');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: testAOrig.sId,
          return_lines: [{ sale_line_id: testAOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CASH', amount: 100 }],
          idempotency_key: testAIdem,
        },
        userId,
        branchId
      );
      testASaleId = res.replacement_sale.sale.id;

      const cmRes = await pool.query<{ amount: string; direction: string }>(
        `SELECT amount::text, direction FROM cash_movements WHERE reference_id = $1`,
        [testASaleId]
      );
      assert.equal(cmRes.rows.length, 1);
      assert.equal(Number(cmRes.rows[0]!.amount), 100);
      assert.equal(cmRes.rows[0]!.direction, 'IN');

      const cleDebit = await pool.query(
        `SELECT id FROM customer_ledger_entries WHERE reference_id = $1 AND debit > 0`,
        [testASaleId]
      );
      assert.equal(cleDebit.rows.length, 0, 'Zero customer debit for CASH override');
      assert.equal(await getCustomerBalance(), balBefore, 'Customer balance unchanged');

      const aleRes = await pool.query(`SELECT id FROM account_ledger_entries WHERE branch_id = $1`, [branchId]);
      assert.equal(aleRes.rows.length, 0);
    });

    // ── Test B: Original CASH, operator overrides to CREDIT ──
    await t.test('B. Original CASH -> operator overrides to CREDIT (+100 customer debit, zero cash-in)', async () => {
      testBOrig = await seedOriginalSale('B', 'CASH');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: testBOrig.sId,
          return_lines: [{ sale_line_id: testBOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CREDIT', amount: 100 }],
          idempotency_key: testBIdem,
        },
        userId,
        branchId
      );
      testBSaleId = res.replacement_sale.sale.id;

      const cleDebit = await pool.query<{ debit: string; balance_after: string }>(
        `SELECT debit::text, balance_after::text FROM customer_ledger_entries WHERE reference_id = $1 AND entry_type = 'SALE'`,
        [testBSaleId]
      );
      assert.equal(cleDebit.rows.length, 1);
      assert.equal(Number(cleDebit.rows[0]!.debit), 100);
      assert.equal(Number(cleDebit.rows[0]!.balance_after), balBefore + 100);
      assert.equal(await getCustomerBalance(), balBefore + 100);

      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [testBSaleId]);
      assert.equal(cmRes.rows.length, 0, 'Zero cash movement for CREDIT override');
      const cashPay = await pool.query(
        `SELECT id FROM sale_payments WHERE sale_id = $1 AND payment_method = 'CASH'`,
        [testBSaleId]
      );
      assert.equal(cashPay.rows.length, 0, 'Zero synthetic CASH payment');
    });

    // ── Test C: Original CREDIT, operator retains CREDIT ──
    await t.test('C. Original CREDIT -> operator retains CREDIT (+100 debit, zero cash)', async () => {
      const orig = await seedOriginalSale('C', 'CREDIT');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: orig.sId,
          return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CREDIT', amount: 100 }],
          idempotency_key: `cc-idem-c-${tag}`,
        },
        userId,
        branchId
      );
      const repSaleId = res.replacement_sale.sale.id;
      assert.equal(await getCustomerBalance(), balBefore + 100);
      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [repSaleId]);
      assert.equal(cmRes.rows.length, 0);
      const cashPay = await pool.query(
        `SELECT id FROM sale_payments WHERE sale_id = $1 AND payment_method = 'CASH'`,
        [repSaleId]
      );
      assert.equal(cashPay.rows.length, 0);
    });

    // ── Test D: Original CASH, operator retains CASH ──
    await t.test('D. Original CASH -> operator retains CASH (+100 cash-in, zero debit)', async () => {
      const orig = await seedOriginalSale('D', 'CASH');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: orig.sId,
          return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CASH', amount: 100 }],
          idempotency_key: `cc-idem-d-${tag}`,
        },
        userId,
        branchId
      );
      const repSaleId = res.replacement_sale.sale.id;
      const cmRes = await pool.query<{ amount: string; direction: string }>(
        `SELECT amount::text, direction FROM cash_movements WHERE reference_id = $1`,
        [repSaleId]
      );
      assert.equal(cmRes.rows.length, 1);
      assert.equal(Number(cmRes.rows[0]!.amount), 100);
      assert.equal(cmRes.rows[0]!.direction, 'IN');
      assert.equal(await getCustomerBalance(), balBefore);
    });

    // ── Test E: Idempotent replay (both CASH override & CREDIT override) ──
    await t.test('E. Idempotent replay of CASH override and CREDIT override creates zero duplicate entries', async () => {
      const balBefore = await getCustomerBalance();
      const cmCountBefore = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE branch_id = $1`,
        [branchId]
      );

      const replayA = await processAtomicExchange(
        pool,
        {
          original_sale_id: testAOrig.sId,
          return_lines: [{ sale_line_id: testAOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CASH', amount: 100 }],
          idempotency_key: testAIdem,
        },
        userId,
        branchId
      );
      assert.equal(replayA.replacement_sale.sale.id, testASaleId);

      const replayB = await processAtomicExchange(
        pool,
        {
          original_sale_id: testBOrig.sId,
          return_lines: [{ sale_line_id: testBOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CREDIT', amount: 100 }],
          idempotency_key: testBIdem,
        },
        userId,
        branchId
      );
      assert.equal(replayB.replacement_sale.sale.id, testBSaleId);

      const cmCountAfter = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE branch_id = $1`,
        [branchId]
      );
      assert.equal(cmCountAfter.rows[0]!.cnt, cmCountBefore.rows[0]!.cnt);
      assert.equal(await getCustomerBalance(), balBefore);
    });

    // ── Test F: Missing positive-difference settlement method ──
    await t.test('F. Missing positive-difference settlement method rejects 400 with zero partial rows', async () => {
      const orig = await seedOriginalSale('F', 'CREDIT');
      await assert.rejects(
        () =>
          processAtomicExchange(
            pool,
            {
              original_sale_id: orig.sId,
              return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
              replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
              idempotency_key: `cc-idem-f-${tag}`,
            },
            userId,
            branchId
          ),
        (err: any) => err?.statusCode === 400
      );
      const retRes = await pool.query(`SELECT id FROM sales_returns WHERE sale_id = $1`, [orig.sId]);
      assert.equal(retRes.rows.length, 0);
    });
  } finally {
    await pool.query(`DELETE FROM account_ledger_entries WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM customer_ledger_entries WHERE customer_id = $1`, [customerId]);
    await pool.query(`DELETE FROM cash_movements WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM sales_return_lines WHERE return_id IN (SELECT id FROM sales_returns WHERE branch_id = $1)`, [branchId]);
    await pool.query(`DELETE FROM sales_returns WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM sale_payments WHERE sale_id IN (SELECT id FROM sales WHERE branch_id = $1)`, [branchId]);
    await pool.query(`DELETE FROM sale_lines WHERE sale_id IN (SELECT id FROM sales WHERE branch_id = $1)`, [branchId]);
    await pool.query(`DELETE FROM stock_movements WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM sales WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM stock WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM products WHERE id IN ($1, $2)`, [prodOldId, prodNewId]);
    await pool.query(`DELETE FROM cash_sessions WHERE id = $1`, [cashSessionId]);
    await pool.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM change_log WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM branches WHERE id = $1`, [branchId]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await pool.end();
  }
});
