/**
 * NMM-POS-LOWER-PRICE-EXCHANGE-REFUND-PG-001
 * Isolated PostgreSQL Integration Test — niazi_local_test ONLY
 *
 * Verifies POS lower-price exchange/refund accounting (2700 -> 2600, -100 refund):
 *   Test A — Original CASH, refund settled as CASH (+100 cash-out, zero credit)
 *   Test B — Original CREDIT, refund settled as CREDIT (-100 customer credit, zero cash-out)
 *   Test C — Original CASH, operator overrides refund to CREDIT (-100 credit, zero cash-out)
 *   Test D — Original CREDIT, operator overrides refund to CASH (+100 cash-out, balance unchanged)
 *   Test F — Idempotent replay (both CASH refund & CREDIT refund)
 *   Test G — Atomic rollback when CASH refund fails (no open cash session)
 *
 * Note on Test E: Digital POS refunds (EASYPAISA/JAZZCASH/BANK) are intentionally unsupported
 * in backend/src/repositories/exchange.repo.ts (CASH and CREDIT only).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { processAtomicExchange } from '../repositories/exchange.repo';

const DB_URL = process.env['TEST_DATABASE_URL'] || process.env['DATABASE_URL'] || '';

test('NMM-POS-LOWER-PRICE-EXCHANGE-REFUND-PG-001 (niazi_local_test)', async (t) => {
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

  const tag = `EXLP-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const now = new Date().toISOString();

  const orgId = uuidv4();
  const branchId = uuidv4();
  const closedBranchId = uuidv4();
  const userId = uuidv4();
  const customerId = uuidv4();
  const cashSessionId = uuidv4();
  const prodHighId = uuidv4();
  const prodLowId = uuidv4();

  try {
    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3)`,
      [orgId, `LP Org ${tag}`, now]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
       VALUES ($1, $3, $4, $5, 1, $8, $8), ($2, $3, $6, $7, 1, $8, $8)`,
      [branchId, closedBranchId, orgId, `LP Branch ${tag}`, `LB${tag.slice(-4)}`, `LP Closed ${tag}`, `LC${tag.slice(-4)}`, now]
    );
    await pool.query(
      `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'test-hash', 'ADMIN', 1, $5, $5)`,
      [userId, branchId, `LP Admin ${tag}`, `lpadmin_${tag}`, now]
    );
    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03000000088', 200000, 1, $4, $4)`,
      [customerId, `LPCUST-${tag}`, `LP Cust ${tag}`, now]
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
       VALUES ($1, $3, LOWER($3), $4, $7, 2100, 2100, 2700, 1, $8, $8),
              ($2, $5, LOWER($5), $6, $7, 2000, 2000, 2600, 1, $8, $8)`,
      [prodHighId, prodLowId, `LPHigh ${tag}`, `SKU-LPH-${tag}`, `LPLow ${tag}`, `SKU-LPL-${tag}`, typeId, now]
    );
    await pool.query(
      `INSERT INTO stock (branch_id, product_id, quantity, updated_at)
       VALUES ($1, $3, 30, $5), ($1, $4, 30, $5), ($2, $3, 30, $5), ($2, $4, 30, $5)`,
      [branchId, closedBranchId, prodHighId, prodLowId, now]
    );

    const getCustomerBalance = async () => {
      const r = await pool.query<{ bal: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1`,
        [customerId]
      );
      return Number(r.rows[0]?.bal ?? 0);
    };

    const seedOriginalSale = async (suffix: string, mode: 'CASH' | 'CREDIT', targetBranch = branchId) => {
      const sId = uuidv4();
      const lId = uuidv4();
      const invNo = `LPORIG-${tag}-${suffix}`;
      const isCredit = mode === 'CREDIT';
      await pool.query(
        `INSERT INTO sales (id, invoice_number, branch_id, customer_id, customer_name_snapshot, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, performed_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 2700, 0, 0, 2700, $6, 0, $7, 'COMPLETED', $8, $9, $9)`,
        [sId, invNo, targetBranch, customerId, `LP Cust ${tag}`, isCredit ? 0 : 2700, isCredit ? 'UNPAID' : 'PAID', userId, now]
      );
      await pool.query(
        `INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, unit_price, cost_price_snapshot, quantity, discount, line_total, created_at)
         VALUES ($1, $2, $3, $4, $5, 2700, 2100, 1, 0, 2700, $6)`,
        [lId, sId, prodHighId, `LPHigh ${tag}`, `SKU-LPH-${tag}`, now]
      );
      if (isCredit) {
        const curBal = await getCustomerBalance();
        await pool.query(
          `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
           VALUES ($1, $2, $3, $4, 'SALE', 2700, 0, $5, $6, $7, $8)`,
          [uuidv4(), customerId, sId, invNo, curBal + 2700, `Credit Sale ${invNo}`, userId, now]
        );
      }
      return { sId, lId };
    };

    let testAOrig = { sId: '', lId: '' };
    const testAIdem = `lp-idem-a-${tag}`;
    let testASaleId = '';

    let testBOrig = { sId: '', lId: '' };
    const testBIdem = `lp-idem-b-${tag}`;
    let testBSaleId = '';

    // ── Test A: Original CASH, refund settled as CASH ──
    await t.test('A. Original CASH -> refund settled as CASH (+100 cash-out, zero customer credit)', async () => {
      testAOrig = await seedOriginalSale('A', 'CASH');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: testAOrig.sId,
          return_lines: [{ sale_line_id: testAOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
          refund_method: 'CASH',
          idempotency_key: testAIdem,
        },
        userId,
        branchId
      );
      testASaleId = res.replacement_sale.sale.id;

      const retRow = await pool.query<{ id: string }>(`SELECT id FROM sales_returns WHERE sale_id = $1`, [testAOrig.sId]);
      assert.equal(retRow.rows.length, 1);
      const returnId = retRow.rows[0]!.id;

      const cmRes = await pool.query<{ amount: string; direction: string; movement_type: string }>(
        `SELECT amount::text, direction, movement_type FROM cash_movements WHERE reference_id = $1`,
        [returnId]
      );
      assert.equal(cmRes.rows.length, 1);
      assert.equal(Number(cmRes.rows[0]!.amount), 100);
      assert.equal(cmRes.rows[0]!.direction, 'OUT');
      assert.equal(cmRes.rows[0]!.movement_type, 'RETURN_REFUND');
      assert.equal(await getCustomerBalance(), balBefore);
    });

    // ── Test B: Original CREDIT, refund settled as CREDIT ──
    await t.test('B. Original CREDIT -> refund settled as CREDIT (-100 customer credit, zero cash-out)', async () => {
      testBOrig = await seedOriginalSale('B', 'CREDIT');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: testBOrig.sId,
          return_lines: [{ sale_line_id: testBOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
          refund_method: 'CREDIT',
          idempotency_key: testBIdem,
        },
        userId,
        branchId
      );
      testBSaleId = res.replacement_sale.sale.id;

      const retRow = await pool.query<{ id: string }>(`SELECT id FROM sales_returns WHERE sale_id = $1`, [testBOrig.sId]);
      assert.equal(retRow.rows.length, 1);
      const returnId = retRow.rows[0]!.id;

      const cleRes = await pool.query<{ credit: string; balance_after: string }>(
        `SELECT credit::text, balance_after::text FROM customer_ledger_entries WHERE reference_id = $1 AND entry_type = 'RETURN'`,
        [returnId]
      );
      assert.equal(cleRes.rows.length, 1);
      assert.equal(Number(cleRes.rows[0]!.credit), 100);
      assert.equal(Number(cleRes.rows[0]!.balance_after), balBefore - 100);
      assert.equal(await getCustomerBalance(), balBefore - 100);

      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [returnId]);
      assert.equal(cmRes.rows.length, 0);
    });

    // ── Test C: Original CASH, operator overrides refund to CREDIT ──
    await t.test('C. Original CASH -> operator overrides refund to CREDIT (-100 credit, zero cash-out)', async () => {
      const orig = await seedOriginalSale('C', 'CASH');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: orig.sId,
          return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
          refund_method: 'CREDIT',
          idempotency_key: `lp-idem-c-${tag}`,
        },
        userId,
        branchId
      );
      const retRow = await pool.query<{ id: string }>(`SELECT id FROM sales_returns WHERE sale_id = $1`, [orig.sId]);
      assert.equal(retRow.rows.length, 1);
      assert.equal(await getCustomerBalance(), balBefore - 100);
      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [retRow.rows[0]!.id]);
      assert.equal(cmRes.rows.length, 0);
    });

    // ── Test D: Original CREDIT, operator overrides refund to CASH ──
    await t.test('D. Original CREDIT -> operator overrides refund to CASH (+100 cash-out, balance unchanged)', async () => {
      const orig = await seedOriginalSale('D', 'CREDIT');
      const balBefore = await getCustomerBalance();

      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: orig.sId,
          return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
          refund_method: 'CASH',
          idempotency_key: `lp-idem-d-${tag}`,
        },
        userId,
        branchId
      );
      const retRow = await pool.query<{ id: string }>(`SELECT id FROM sales_returns WHERE sale_id = $1`, [orig.sId]);
      assert.equal(retRow.rows.length, 1);
      const cmRes = await pool.query<{ amount: string; direction: string }>(
        `SELECT amount::text, direction FROM cash_movements WHERE reference_id = $1`,
        [retRow.rows[0]!.id]
      );
      assert.equal(cmRes.rows.length, 1);
      assert.equal(Number(cmRes.rows[0]!.amount), 100);
      assert.equal(cmRes.rows[0]!.direction, 'OUT');
      assert.equal(await getCustomerBalance(), balBefore);
    });

    // ── Test F: Idempotent replay (both CASH refund & CREDIT refund) ──
    await t.test('F. Idempotent replay of CASH refund and CREDIT refund creates zero duplicate entries', async () => {
      const balBefore = await getCustomerBalance();
      const cmBefore = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE branch_id = $1`,
        [branchId]
      );

      const replayA = await processAtomicExchange(
        pool,
        {
          original_sale_id: testAOrig.sId,
          return_lines: [{ sale_line_id: testAOrig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
          refund_method: 'CASH',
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
          replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
          refund_method: 'CREDIT',
          idempotency_key: testBIdem,
        },
        userId,
        branchId
      );
      assert.equal(replayB.replacement_sale.sale.id, testBSaleId);

      const cmAfter = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE branch_id = $1`,
        [branchId]
      );
      assert.equal(cmAfter.rows[0]!.cnt, cmBefore.rows[0]!.cnt);
      assert.equal(await getCustomerBalance(), balBefore);
    });

    // ── Test G: Atomic rollback when CASH refund fails (no open cash session on closedBranchId) ──
    await t.test('G. Atomic rollback leaves zero partial rows when CASH refund fails without open cash session', async () => {
      const orig = await seedOriginalSale('G', 'CASH', closedBranchId);
      await assert.rejects(
        () =>
          processAtomicExchange(
            pool,
            {
              original_sale_id: orig.sId,
              return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
              replacement_items: [{ product_id: prodLowId, quantity: 1, unit_price: 2600, discount: 0 }],
              refund_method: 'CASH',
              idempotency_key: `lp-idem-g-${tag}`,
            },
            userId,
            closedBranchId
          ),
        (err: any) => err?.statusCode === 400
      );
      const retRes = await pool.query(`SELECT id FROM sales_returns WHERE sale_id = $1`, [orig.sId]);
      assert.equal(retRes.rows.length, 0);
      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE branch_id = $1`, [closedBranchId]);
      assert.equal(cmRes.rows.length, 0);
    });
  } finally {
    await pool.query(`DELETE FROM customer_ledger_entries WHERE customer_id = $1`, [customerId]);
    await pool.query(`DELETE FROM cash_movements WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM sales_return_lines WHERE return_id IN (SELECT id FROM sales_returns WHERE branch_id IN ($1, $2))`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM sales_returns WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM sale_payments WHERE sale_id IN (SELECT id FROM sales WHERE branch_id IN ($1, $2))`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM sale_lines WHERE sale_id IN (SELECT id FROM sales WHERE branch_id IN ($1, $2))`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM stock_movements WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM sales WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM stock WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM products WHERE id IN ($1, $2)`, [prodHighId, prodLowId]);
    await pool.query(`DELETE FROM cash_sessions WHERE id = $1`, [cashSessionId]);
    await pool.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM change_log WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM branches WHERE id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await pool.end();
  }
});
