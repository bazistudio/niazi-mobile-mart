/**
 * NMM-VOUCHER-EXCHANGE-CREDIT-DIGITAL-PG-COVERAGE-001
 * Isolated PostgreSQL Integration Test — niazi_local_test ONLY
 *
 * Covers higher-price Voucher replacement payment inheritance & enforcement:
 *   Test A — Higher-price Voucher replacement settled through CREDIT (+idempotent replay)
 *   Test B — Higher-price Voucher replacement settled through EASYPAISA (+idempotent replay)
 *   Test C — Higher-price Voucher replacement settled through JAZZCASH
 *   Test D — Missing positive-difference payment method (400, zero partial rows)
 *   Test E — Missing digital account_id (400, zero partial rows)
 *   Test F — Atomic rollback on mixed settlement (valid CASH + invalid inactive EASYPAISA)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import type { RequestIdentity } from '../auth';
import { NIAZI_ORGANIZATION_ID } from '../auth';
import { createVoucher, replaceVoucher } from '../services/voucher.service';

const DB_URL = process.env['TEST_DATABASE_URL'] || process.env['DATABASE_URL'] || '';

test('NMM-VOUCHER-EXCHANGE-CREDIT-DIGITAL-PG-COVERAGE-001 (niazi_local_test)', async (t) => {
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

  const tag = `VEX-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const now = new Date().toISOString();

  const orgId = NIAZI_ORGANIZATION_ID;
  const branchId = randomUUID();
  const userId = randomUUID();
  const customerId = randomUUID();
  const cashSessionId = randomUUID();
  const epAcctId = randomUUID();
  const jcAcctId = randomUUID();
  const inactiveAcctId = randomUUID();
  const prodId = randomUUID();

  const createdVoucherIds: string[] = [];
  const createdSaleIds: string[] = [];

  const identity: RequestIdentity = {
    user_id: userId,
    organization_id: orgId,
    branch_id: branchId,
    role: 'ADMIN',
    username: `admin_${tag}`,
    access_profile: { scope: 'ORGANIZATION', allowed_branch_ids: [branchId] } as any,
    authenticated_at_ms: Date.now(),
  };

  try {
    // Seed isolated synthetic fixtures under seeded orgId
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, $5, $5)`,
      [branchId, orgId, `Vch Branch ${tag}`, `VB${tag.slice(-4)}`, now]
    );
    await pool.query(
      `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'test-hash', 'ADMIN', 1, $5, $5)`,
      [userId, branchId, `Vch Admin ${tag}`, `vadmin_${tag}`, now]
    );
    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03000000099', 200000, 1, $4, $4)`,
      [customerId, `VCUST-${tag}`, `Vch Cust ${tag}`, now]
    );
    await pool.query(
      `INSERT INTO cash_sessions (id, branch_id, business_date, opening_cash, status, opened_at, opened_by)
       VALUES ($1, $2, CURRENT_DATE, 10000, 'OPEN', $3, $4)`,
      [cashSessionId, branchId, now, userId]
    );
    await pool.query(
      `INSERT INTO business_accounts (id, organization_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
       VALUES
         ($1, $2, $5, 'EASYPAISA', 'NMM', '03001111111', 5000, 'PKR', TRUE, $8),
         ($3, $2, $6, 'JAZZCASH',  'NMM', '03002222222', 3000, 'PKR', TRUE, $8),
         ($4, $2, $7, 'EASYPAISA', 'NMM', '03003333333', 0,    'PKR', FALSE, $8)`,
      [epAcctId, orgId, jcAcctId, inactiveAcctId, `EP ${tag}`, `JC ${tag}`, `Inactive EP ${tag}`, userId]
    );
    await pool.query(
      `INSERT INTO account_ledger_entries
         (organization_id, account_id, branch_id, entry_type, direction, amount, balance_after, reference_type, reference_number, description, performed_by)
       VALUES
         ($1, $2, $3, 'OPENING_BALANCE', 'IN', 5000, 5000, 'OPENING', $5, 'EP Opening', $7),
         ($1, $4, $3, 'OPENING_BALANCE', 'IN', 3000, 3000, 'OPENING', $6, 'JC Opening', $7)`,
      [orgId, epAcctId, branchId, jcAcctId, `OB-EP-${tag}`, `OB-JC-${tag}`, userId]
    );

    const ptRes = await pool.query<{ id: string }>('SELECT id FROM product_types LIMIT 1');
    const typeId = ptRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO products (id, name, normalized_name, sku, type_id, purchase_price, average_cost, sale_price, is_active, created_at, updated_at)
       VALUES ($1, $2, LOWER($2), $3, $4, 2100, 2100, 2700, 1, $5, $5)`,
      [prodId, `ReplPhone ${tag}`, `SKU-VR-${tag}`, typeId, now]
    );
    await pool.query(
      `INSERT INTO stock (branch_id, product_id, quantity, updated_at) VALUES ($1, $2, 30, $3)`,
      [branchId, prodId, now]
    );

    const seedDeliveredVoucher = async (suffix: string) => {
      const created = await createVoucher(
        pool,
        identity,
        {
          branch_id: branchId,
          customer_id: customerId,
          voucher_type: 'DIRECT_ADVANCE',
          product_name: `OrigVoucherItem ${tag}-${suffix}`,
          voucher_qty: 1,
          locked_purchase_price: 2000,
          voucher_sale_price: 2600,
          payments: [{ method: 'CASH', amount: 2600 }],
          idempotency_key: `vch-create-${tag}-${suffix}`,
        }
      );
      createdVoucherIds.push(created.voucher.id);
      return created.voucher;
    };

    const getCustomerBalance = async () => {
      const r = await pool.query<{ bal: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1`,
        [customerId]
      );
      return Number(r.rows[0]?.bal ?? 0);
    };

    // ── Test A: Higher-price Voucher replacement settled through CREDIT (+ idempotent replay) ──
    await t.test('A. Higher-price Voucher replacement (2600 -> 2700, +100 CREDIT) posts +100 debit, zero cash, idempotent', async () => {
      const vch = await seedDeliveredVoucher('A');
      const balBefore = await getCustomerBalance();
      const idemKey = `vch-idem-a-${tag}`;

      const res = await replaceVoucher(
        pool,
        identity,
        vch.id,
        {
          branch_id: branchId,
          returned_qty: 1,
          replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CREDIT', amount: 100 }],
          idempotency_key: idemKey,
        }
      );
      const repSaleId = res.replacementSale.sale.id;
      createdSaleIds.push(repSaleId);

      assert.equal(await getCustomerBalance(), balBefore + 100);
      const cashRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [repSaleId]);
      assert.equal(cashRes.rows.length, 0, 'Zero cash movement for CREDIT settlement');
      const payCashRes = await pool.query(
        `SELECT id FROM sale_payments WHERE sale_id = $1 AND payment_method = 'CASH'`,
        [repSaleId]
      );
      assert.equal(payCashRes.rows.length, 0, 'Zero synthetic CASH payment');

      // Idempotent replay must not duplicate customer debit
      const replay = await replaceVoucher(
        pool,
        identity,
        vch.id,
        {
          branch_id: branchId,
          returned_qty: 1,
          replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'CREDIT', amount: 100 }],
          idempotency_key: idemKey,
        }
      );
      assert.equal(replay.idempotentReplay, true);
      assert.equal(await getCustomerBalance(), balBefore + 100);
    });

    // ── Test B: Higher-price Voucher replacement settled through EASYPAISA (+ idempotent replay) ──
    await t.test('B. Higher-price Voucher replacement (2600 -> 2700, +100 EASYPAISA) posts account_id & POS_INFLOW IN', async () => {
      const vch = await seedDeliveredVoucher('B');
      const balBefore = await getCustomerBalance();
      const idemKey = `vch-idem-b-${tag}`;

      const res = await replaceVoucher(
        pool,
        identity,
        vch.id,
        {
          branch_id: branchId,
          returned_qty: 1,
          replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'EASYPAISA', amount: 100, account_id: epAcctId }],
          idempotency_key: idemKey,
        }
      );
      const repSaleId = res.replacementSale.sale.id;
      const repInvNo = res.replacementSale.sale.invoice_number;
      createdSaleIds.push(repSaleId);

      const payRes = await pool.query<{ amount: string; account_id: string | null }>(
        `SELECT amount::text, account_id FROM sale_payments WHERE sale_id = $1 AND payment_method = 'EASYPAISA'`,
        [repSaleId]
      );
      assert.equal(payRes.rows.length, 1);
      assert.equal(Number(payRes.rows[0]!.amount), 100);
      assert.equal(payRes.rows[0]!.account_id, epAcctId);

      const aleRes = await pool.query<{ entry_type: string; direction: string; amount: string; balance_after: string; reference_type: string }>(
        `SELECT entry_type, direction, amount::text, balance_after::text, reference_type
         FROM account_ledger_entries WHERE account_id = $1 AND reference_number = $2`,
        [epAcctId, repInvNo]
      );
      assert.equal(aleRes.rows.length, 1);
      assert.equal(aleRes.rows[0]!.entry_type, 'POS_INFLOW');
      assert.equal(aleRes.rows[0]!.direction, 'IN');
      assert.equal(aleRes.rows[0]!.reference_type, 'SALE_PAYMENT');
      assert.equal(Number(aleRes.rows[0]!.amount), 100);
      assert.equal(Number(aleRes.rows[0]!.balance_after), 5100);

      assert.equal(await getCustomerBalance(), balBefore, 'No customer debit for EASYPAISA settlement');
      const cmRes = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [repSaleId]);
      assert.equal(cmRes.rows.length, 0);

      // Idempotent replay creates zero duplicate inflow
      await replaceVoucher(
        pool,
        identity,
        vch.id,
        {
          branch_id: branchId,
          returned_qty: 1,
          replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'EASYPAISA', amount: 100, account_id: epAcctId }],
          idempotency_key: idemKey,
        }
      );
      const aleAfter = await pool.query(
        `SELECT id FROM account_ledger_entries WHERE account_id = $1 AND reference_number = $2`,
        [epAcctId, repInvNo]
      );
      assert.equal(aleAfter.rows.length, 1);
    });

    // ── Test C: Higher-price Voucher replacement settled through JAZZCASH ──
    await t.test('C. Higher-price Voucher replacement (2600 -> 2700, +100 JAZZCASH) posts account_id & POS_INFLOW IN', async () => {
      const vch = await seedDeliveredVoucher('C');
      const res = await replaceVoucher(
        pool,
        identity,
        vch.id,
        {
          branch_id: branchId,
          returned_qty: 1,
          replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
          payments: [{ method: 'JAZZCASH', amount: 100, account_id: jcAcctId }],
          idempotency_key: `vch-idem-c-${tag}`,
        }
      );
      const repSaleId = res.replacementSale.sale.id;
      createdSaleIds.push(repSaleId);

      const aleRes = await pool.query<{ amount: string; balance_after: string }>(
        `SELECT amount::text, balance_after::text FROM account_ledger_entries WHERE account_id = $1 AND reference_number = $2`,
        [jcAcctId, res.replacementSale.sale.invoice_number]
      );
      assert.equal(aleRes.rows.length, 1);
      assert.equal(Number(aleRes.rows[0]!.amount), 100);
      assert.equal(Number(aleRes.rows[0]!.balance_after), 3100);
    });

    // ── Test D: Missing positive-difference payment method ──
    await t.test('D. Missing positive-difference payment method rejects 400 with zero partial rows', async () => {
      const vch = await seedDeliveredVoucher('D');
      await assert.rejects(
        () =>
          replaceVoucher(
            pool,
            identity,
            vch.id,
            {
              branch_id: branchId,
              returned_qty: 1,
              replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
              payments: [],
              idempotency_key: `vch-idem-d-${tag}`,
            }
          ),
        (err: any) => err?.statusCode === 400
      );
      const retRes = await pool.query(`SELECT id FROM pos_voucher_returns WHERE voucher_id = $1`, [vch.id]);
      assert.equal(retRes.rows.length, 0);
    });

    // ── Test E: Missing digital account_id ──
    await t.test('E. Missing digital account_id rejects 400 with zero partial rows', async () => {
      const vch = await seedDeliveredVoucher('E');
      await assert.rejects(
        () =>
          replaceVoucher(
            pool,
            identity,
            vch.id,
            {
              branch_id: branchId,
              returned_qty: 1,
              replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
              payments: [{ method: 'EASYPAISA', amount: 100, account_id: null }],
              idempotency_key: `vch-idem-e-${tag}`,
            }
          ),
        (err: any) => err?.statusCode === 400
      );
      const retRes = await pool.query(`SELECT id FROM pos_voucher_returns WHERE voucher_id = $1`, [vch.id]);
      assert.equal(retRes.rows.length, 0);
    });

    // ── Test F: Atomic rollback on mixed settlement (valid CASH + invalid inactive EASYPAISA) ──
    await t.test('F. Atomic rollback leaves zero partial rows when 2nd digital leg fails', async () => {
      const vch = await seedDeliveredVoucher('F');
      const cmBefore = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE branch_id = $1`, [branchId]);

      await assert.rejects(
        () =>
          replaceVoucher(
            pool,
            identity,
            vch.id,
            {
              branch_id: branchId,
              returned_qty: 1,
              replacement_items: [{ product_id: prodId, quantity: 1, unit_price: 2700, discount: 0 }],
              payments: [
                { method: 'CASH', amount: 50 },
                { method: 'EASYPAISA', amount: 50, account_id: inactiveAcctId },
              ],
              idempotency_key: `vch-idem-f-${tag}`,
            }
          ),
        (err: any) => err?.statusCode === 400
      );

      const cmAfter = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE branch_id = $1`, [branchId]);
      assert.equal(cmAfter.rows[0]!.cnt, cmBefore.rows[0]!.cnt, 'CASH leg must roll back');
      const retRes = await pool.query(`SELECT id FROM pos_voucher_returns WHERE voucher_id = $1`, [vch.id]);
      assert.equal(retRes.rows.length, 0);
    });
  } finally {
    // Clean up ONLY synthetic records created by this test
    await pool.query(`DELETE FROM account_ledger_entries WHERE account_id IN ($1, $2, $3)`, [epAcctId, jcAcctId, inactiveAcctId]);
    await pool.query(`DELETE FROM pos_voucher_returns WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM pos_voucher_payments WHERE voucher_id IN (SELECT id FROM pos_direct_vouchers WHERE branch_id = $1)`, [branchId]);
    await pool.query(`DELETE FROM pos_direct_vouchers WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM customer_ledger_entries WHERE customer_id = $1`, [customerId]);
    await pool.query(`DELETE FROM cash_movements WHERE branch_id = $1`, [branchId]);
    if (createdSaleIds.length > 0) {
      await pool.query(`DELETE FROM sale_idempotency_keys WHERE sale_id = ANY($1::text[])`, [createdSaleIds]);
    }
    await pool.query(`DELETE FROM stock_movements WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM sale_payments WHERE sale_id IN (SELECT id FROM sales WHERE branch_id = $1)`, [branchId]);
    await pool.query(`DELETE FROM sale_lines WHERE sale_id IN (SELECT id FROM sales WHERE branch_id = $1)`, [branchId]);
    await pool.query(`DELETE FROM sales WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM stock WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM products WHERE id = $1`, [prodId]);
    await pool.query(`DELETE FROM business_accounts WHERE id IN ($1, $2, $3)`, [epAcctId, jcAcctId, inactiveAcctId]);
    await pool.query(`DELETE FROM cash_sessions WHERE id = $1`, [cashSessionId]);
    await pool.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM change_log WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM voucher_counters WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM branches WHERE id = $1`, [branchId]);
    await pool.end();
  }
});
