/**
 * NMM-P1-POS-DIGITAL-EXCHANGE-POSTING-FIX-001
 * Isolated PostgreSQL Integration Test — niazi_local_test ONLY
 *
 * Verifies:
 *   1. POS digital positive-difference settlement (sale_payments.account_id + account_ledger_entries POS_INFLOW IN)
 *   2. Digital account validation (missing, nonexistent, inactive, different-org) with zero partial rows
 *   3. Mixed tender (CASH + CREDIT + EASYPAISA) on positive exchange difference
 *   4. Atomic rollback when a subsequent leg fails after first digital leg posts
 *   5. Duplicate confirmation / idempotency protection (no duplicate POS_INFLOW)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { processAtomicExchange } from '../repositories/exchange.repo';

const DB_URL = process.env['TEST_DATABASE_URL'] || process.env['DATABASE_URL'] || '';

test('NMM-P1-POS-DIGITAL-EXCHANGE-POSTING-FIX-001 (niazi_local_test)', async (t) => {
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

  const tag = `EXDIG-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const now = new Date().toISOString();

  const orgId = uuidv4();
  const otherOrgId = uuidv4();
  const branchId = uuidv4();
  const userId = uuidv4();
  const customerId = uuidv4();
  const cashSessionId = uuidv4();
  const activeAcctId = uuidv4();
  const inactiveAcctId = uuidv4();
  const otherOrgAcctId = uuidv4();
  const prodOldId = uuidv4();
  const prodNewId = uuidv4();

  const createdSaleIds: string[] = [];

  try {
    // Seed isolated synthetic orgs, branch, user, customer, open cash session, accounts, products, stock
    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3), ($4, $5, $3, $3)`,
      [orgId, `Test Org ${tag}`, now, otherOrgId, `Other Org ${tag}`]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, $5, $5)`,
      [branchId, orgId, `Test Branch ${tag}`, `TB${tag.slice(-4)}`, now]
    );
    await pool.query(
      `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'test-hash', 'ADMIN', 1, $5, $5)`,
      [userId, branchId, `Admin ${tag}`, `admin_${tag}`, now]
    );
    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03000000001', 100000, 1, $4, $4)`,
      [customerId, `CUST-${tag}`, `Cust ${tag}`, now]
    );
    await pool.query(
      `INSERT INTO cash_sessions (id, branch_id, business_date, opening_cash, status, opened_at, opened_by)
       VALUES ($1, $2, CURRENT_DATE, 0, 'OPEN', $3, $4)`,
      [cashSessionId, branchId, now, userId]
    );
    await pool.query(
      `INSERT INTO business_accounts (id, organization_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
       VALUES
         ($1, $2, $5, 'EASYPAISA', 'NMM', '03001111111', 5000, 'PKR', TRUE, $9),
         ($3, $2, $6, 'EASYPAISA', 'NMM', '03002222222', 0, 'PKR', FALSE, $9),
         ($4, $7, $8, 'EASYPAISA', 'NMM', '03003333333', 0, 'PKR', TRUE, $9)`,
      [activeAcctId, orgId, inactiveAcctId, otherOrgAcctId, `Active EP ${tag}`, `Inactive EP ${tag}`, otherOrgId, `Other EP ${tag}`, userId]
    );
    // Seed opening balance entry in account_ledger_entries so derived balance starts at 5000
    await pool.query(
      `INSERT INTO account_ledger_entries
         (organization_id, account_id, branch_id, entry_type, direction, amount, balance_after, reference_type, reference_number, description, performed_by)
       VALUES ($1, $2, $3, 'OPENING_BALANCE', 'IN', 5000, 5000, 'OPENING', $4, 'Opening balance', $5)`,
      [orgId, activeAcctId, branchId, `OB-${tag}`, userId]
    );

    const ptRes = await pool.query<{ id: string }>('SELECT id FROM product_types LIMIT 1');
    const typeId = ptRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO products (id, name, normalized_name, sku, type_id, purchase_price, average_cost, sale_price, is_active, created_at, updated_at)
       VALUES ($1, $3, LOWER($3), $4, $7, 2000, 2000, 2600, 1, $8, $8),
              ($2, $5, LOWER($5), $6, $7, 2100, 2100, 2700, 1, $8, $8)`,
      [prodOldId, prodNewId, `OldPhone ${tag}`, `SKU-O-${tag}`, `NewPhone ${tag}`, `SKU-N-${tag}`, typeId, now]
    );
    await pool.query(
      `INSERT INTO stock (branch_id, product_id, quantity, updated_at)
       VALUES ($1, $2, 20, $4), ($1, $3, 20, $4)`,
      [branchId, prodOldId, prodNewId, now]
    );

    const seedOriginalSale = async (suffix: string) => {
      const sId = uuidv4();
      const lId = uuidv4();
      const invNo = `ORIG-${tag}-${suffix}`;
      await pool.query(
        `INSERT INTO sales (id, invoice_number, branch_id, customer_id, customer_name_snapshot, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, performed_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 2600, 0, 0, 2600, 2600, 0, 'PAID', 'COMPLETED', $6, $7, $7)`,
        [sId, invNo, branchId, customerId, `Cust ${tag}`, userId, now]
      );
      await pool.query(
        `INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, unit_price, cost_price_snapshot, quantity, discount, line_total, created_at)
         VALUES ($1, $2, $3, $4, $5, 2600, 2000, 1, 0, 2600, $6)`,
        [lId, sId, prodOldId, `OldPhone ${tag}`, `SKU-O-${tag}`, now]
      );
      createdSaleIds.push(sId);
      return { sId, lId };
    };

    // ── Test 1: POS digital positive-difference settlement ──
    let test1IdemKey = `idem-t1-${tag}`;
    let test1SaleId = '';
    let test1OrigLineId = '';
    await t.test('1. POS digital positive-difference settlement posts sale_payments.account_id and POS_INFLOW IN', async () => {
      const orig = await seedOriginalSale('T1');
      test1OrigLineId = orig.lId;
      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: orig.sId,
          return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'EASYPAISA', amount: 100, account_id: activeAcctId } as any],
          idempotency_key: test1IdemKey,
        },
        userId,
        branchId
      );
      test1SaleId = res.replacement_sale.sale.id;
      createdSaleIds.push(test1SaleId);

      // Verify sale_payments.account_id
      const payRes = await pool.query<{ payment_method: string; amount: string; account_id: string | null }>(
        `SELECT payment_method, amount::text, account_id FROM sale_payments WHERE sale_id = $1 AND payment_method = 'EASYPAISA'`,
        [test1SaleId]
      );
      assert.equal(payRes.rows.length, 1);
      assert.equal(Number(payRes.rows[0]!.amount), 100);
      assert.equal(payRes.rows[0]!.account_id, activeAcctId);

      // Verify account_ledger_entries POS_INFLOW IN
      const aleRes = await pool.query<{ entry_type: string; direction: string; amount: string; balance_after: string; reference_type: string }>(
        `SELECT entry_type, direction, amount::text, balance_after::text, reference_type
         FROM account_ledger_entries WHERE account_id = $1 AND reference_number = $2`,
        [activeAcctId, res.replacement_sale.sale.invoice_number]
      );
      assert.equal(aleRes.rows.length, 1);
      assert.equal(aleRes.rows[0]!.entry_type, 'POS_INFLOW');
      assert.equal(aleRes.rows[0]!.direction, 'IN');
      assert.equal(aleRes.rows[0]!.reference_type, 'SALE_PAYMENT');
      assert.equal(Number(aleRes.rows[0]!.amount), 100);
      assert.equal(Number(aleRes.rows[0]!.balance_after), 5100);

      // Verify zero synthetic cash movement
      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [test1SaleId]);
      assert.equal(cmRes.rows.length, 0);
    });

    // ── Test 2: Digital account validation (missing, nonexistent, inactive, other-org) ──
    await t.test('2. Digital account validation rejects missing/nonexistent/inactive/other-org with zero partial rows', async () => {
      const orig = await seedOriginalSale('T2');
      const cases = [
        { name: 'missing', acct: null, status: 400 },
        { name: 'nonexistent', acct: uuidv4(), status: 404 },
        { name: 'inactive', acct: inactiveAcctId, status: 400 },
        { name: 'other-org', acct: otherOrgAcctId, status: 403 },
      ];
      for (const c of cases) {
        await assert.rejects(
          () =>
            processAtomicExchange(
              pool,
              {
                original_sale_id: orig.sId,
                return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
                replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
                payments: [{ method: 'EASYPAISA', amount: 100, account_id: c.acct } as any],
                idempotency_key: `idem-t2-${c.name}-${tag}`,
              },
              userId,
              branchId
            ),
          (err: any) => err?.statusCode === c.status || (c.name === 'nonexistent' && err?.code === '23503'),
          `Expected HTTP ${c.status} (or FK 23503) for ${c.name} account`
        );
      }
      // Verify no return was persisted against orig.sId
      const retRes = await pool.query(`SELECT id FROM sales_returns WHERE sale_id = $1`, [orig.sId]);
      assert.equal(retRes.rows.length, 0);
    });

    // ── Test 3: Mixed tender (CASH + CREDIT + EASYPAISA) on +300 difference ──
    await t.test('3. Mixed tender (100 CASH + 100 CREDIT + 100 EASYPAISA) posts each leg accurately', async () => {
      const orig = await seedOriginalSale('T3');
      const res = await processAtomicExchange(
        pool,
        {
          original_sale_id: orig.sId,
          return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2900, discount: 0 }],
          payments: [
            { method: 'CASH', amount: 100 },
            { method: 'CREDIT', amount: 100 },
            { method: 'EASYPAISA', amount: 100, account_id: activeAcctId } as any,
          ],
          idempotency_key: `idem-t3-${tag}`,
        },
        userId,
        branchId
      );
      const repSaleId = res.replacement_sale.sale.id;
      createdSaleIds.push(repSaleId);

      // Cash movement: +100 IN
      const cmRes = await pool.query<{ amount: string; direction: string }>(
        `SELECT amount::text, direction FROM cash_movements WHERE reference_id = $1`,
        [repSaleId]
      );
      assert.equal(cmRes.rows.length, 1);
      assert.equal(Number(cmRes.rows[0]!.amount), 100);
      assert.equal(cmRes.rows[0]!.direction, 'IN');

      // Customer ledger: +100 debit
      const cleRes = await pool.query<{ debit: string; balance_after: string }>(
        `SELECT debit::text, balance_after::text FROM customer_ledger_entries WHERE reference_id = $1 AND entry_type = 'SALE'`,
        [repSaleId]
      );
      assert.equal(cleRes.rows.length, 1);
      assert.equal(Number(cleRes.rows[0]!.debit), 100);
      assert.equal(Number(cleRes.rows[0]!.balance_after), 100);

      // Digital account ledger: +100 POS_INFLOW IN (5100 -> 5200)
      const aleRes = await pool.query<{ amount: string; balance_after: string }>(
        `SELECT amount::text, balance_after::text FROM account_ledger_entries WHERE account_id = $1 AND reference_number = $2`,
        [activeAcctId, res.replacement_sale.sale.invoice_number]
      );
      assert.equal(aleRes.rows.length, 1);
      assert.equal(Number(aleRes.rows[0]!.amount), 100);
      assert.equal(Number(aleRes.rows[0]!.balance_after), 5200);
    });

    // ── Test 4: Atomic rollback when 2nd digital leg fails after 1st leg posts ──
    await t.test('4. Atomic rollback leaves zero partial account_ledger_entries when 2nd digital leg fails', async () => {
      const orig = await seedOriginalSale('T4');
      const beforeCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM account_ledger_entries WHERE account_id = $1`,
        [activeAcctId]
      );

      await assert.rejects(
        () =>
          processAtomicExchange(
            pool,
            {
              original_sale_id: orig.sId,
              return_lines: [{ sale_line_id: orig.lId, quantity: 1 }],
              replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2800, discount: 0 }],
              payments: [
                { method: 'EASYPAISA', amount: 100, account_id: activeAcctId } as any,
                { method: 'JAZZCASH', amount: 100, account_id: inactiveAcctId } as any, // fails 400 after 1st leg posts account_ledger_entries
              ],
              idempotency_key: `idem-t4-${tag}`,
            },
            userId,
            branchId
          ),
        (err: any) => err?.statusCode === 400
      );

      const afterCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM account_ledger_entries WHERE account_id = $1`,
        [activeAcctId]
      );
      assert.equal(afterCount.rows[0]!.cnt, beforeCount.rows[0]!.cnt, 'First digital leg must roll back');
    });

    // ── Test 5: Duplicate confirmation / idempotency protection ──
    await t.test('5. Duplicate confirmation with same idempotency_key creates zero duplicate POS_INFLOW', async () => {
      const beforeCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM account_ledger_entries WHERE account_id = $1`,
        [activeAcctId]
      );
      // Replay Test 1 idempotency key
      const replay = await processAtomicExchange(
        pool,
        {
          original_sale_id: createdSaleIds[0]!,
          return_lines: [{ sale_line_id: test1OrigLineId, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'EASYPAISA', amount: 100, account_id: activeAcctId } as any],
          idempotency_key: test1IdemKey,
        },
        userId,
        branchId
      );
      assert.equal(replay.replacement_sale.sale.id, test1SaleId);
      const afterCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM account_ledger_entries WHERE account_id = $1`,
        [activeAcctId]
      );
      assert.equal(afterCount.rows[0]!.cnt, beforeCount.rows[0]!.cnt);
    });
  } finally {
    // Clean up ONLY synthetic records created by this test
    await pool.query(`DELETE FROM account_ledger_entries WHERE organization_id IN ($1, $2)`, [orgId, otherOrgId]);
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
    await pool.query(`DELETE FROM business_accounts WHERE organization_id IN ($1, $2)`, [orgId, otherOrgId]);
    await pool.query(`DELETE FROM cash_sessions WHERE id = $1`, [cashSessionId]);
    await pool.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM branches WHERE id = $1`, [branchId]);
    await pool.query(`DELETE FROM organizations WHERE id IN ($1, $2)`, [orgId, otherOrgId]);
    await pool.end();
  }
});
