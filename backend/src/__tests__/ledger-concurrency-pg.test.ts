/**
 * Focused PostgreSQL Concurrency & Ledger Reconciliation Suite — Phase 4 Step 2
 * Operation: NMM-ACCOUNTING-PHASE-4-STEP-2-LEDGER-CONCURRENCY-PG-TESTS-IMPLEMENTATION-001
 *
 * Strictly targets isolated local test database: niazi_local_test (127.0.0.1:5432).
 * Uses unique synthetic organization/branch/user/customer/supplier/account fixtures.
 * Zero production code modifications.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { Pool } from 'pg';

import { recordCustomerPayment } from '../repositories/customer.repo';
import { SupplierRepo, SupplierRepoError } from '../repositories/supplier.repo';
import { getAccountStatement } from '../repositories/accounts.repo';

const TEST_DB_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

test('Phase 4 Step 2 — Ledger Concurrency & Reconciliation (niazi_local_test)', async (t) => {
  assert.ok(TEST_DB_URL, 'TEST_DATABASE_URL or DATABASE_URL must be set to niazi_local_test');
  const pool = new Pool({ connectionString: TEST_DB_URL, max: 10 });

  // Strict DB identity gate
  const idRes = await pool.query<{
    db: string;
    usr: string;
    host: string | null;
    port: number | null;
    schema: string;
  }>(
    `SELECT current_database() AS db,
            current_user AS usr,
            inet_server_addr()::text AS host,
            inet_server_port() AS port,
            current_schema() AS schema`,
  );
  const idRow = idRes.rows[0];
  assert.equal(
    idRow?.db,
    'niazi_local_test',
    `SAFETY ABORT: Refusing to run against "${idRow?.db}". Only "niazi_local_test" is permitted.`,
  );

  const now = new Date().toISOString();
  const tag = crypto.randomUUID().slice(0, 8);
  const orgId = crypto.randomUUID();
  const branchId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const customerId = crypto.randomUUID();
  const supplierIdA = crypto.randomUUID();
  const supplierIdB = crypto.randomUUID();
  const supplierIdC = crypto.randomUUID();
  const accountId = crypto.randomUUID();

  let seeded = false;
  await pool.query(
    `INSERT INTO organizations (id, name, created_at, updated_at)
     VALUES ($1, $2, $3, $3)`,
    [orgId, `P4S2 Org ${tag}`, now],
  );
  seeded = true;
  await pool.query(
    `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)`,
    [branchId, orgId, `P4S2 Branch ${tag}`, `P4S2_${tag}`, now],
  );
  await pool.query(
    `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
     VALUES ($1, $2, 'P4S2 Admin', $3, 'hash', 'ADMIN', 1, $4, $4)`,
    [userId, branchId, `p4s2_admin_${tag}`, now],
  );
  await pool.query(
    `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
     VALUES ($1, $2, 'P4S2 Customer', $3, 100000, 1, $4, $4)`,
    [customerId, `CUS-P4-${tag}`, `0300${tag.slice(0, 7)}`, now],
  );
  await pool.query(
    `INSERT INTO suppliers (id, supplier_code, name, phone, credit_limit, is_active, created_at, updated_at)
     VALUES ($1, $4, 'P4S2 Supplier A', $5, 100000, 1, $6, $6),
            ($2, $7, 'P4S2 Supplier B', $8, 100000, 1, $6, $6),
            ($3, $9, 'P4S2 Supplier C', $10, 100000, 1, $6, $6)`,
    [
      supplierIdA,
      supplierIdB,
      supplierIdC,
      `SUP-A-${tag}`,
      `0311${tag.slice(0, 7)}`,
      now,
      `SUP-B-${tag}`,
      `0312${tag.slice(0, 7)}`,
      `SUP-C-${tag}`,
      `0313${tag.slice(0, 7)}`,
    ],
  );
  await pool.query(
    `INSERT INTO business_accounts (id, organization_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
     VALUES ($1, $2, $3, 'EASYPAISA', 'NMM', $4, 10000, 'PKR', TRUE, $5)`,
    [accountId, orgId, `P4S2 EasyPaisa ${tag}`, `0345${tag.slice(0, 7)}`, userId],
  );
  await pool.query(
    `INSERT INTO account_ledger_entries (organization_id, account_id, entry_type, direction, amount, balance_after, description, performed_by)
     VALUES ($1, $2, 'OPENING_BALANCE', 'IN', 10000, 10000, 'P4S2 OB', $3)`,
    [orgId, accountId, userId],
  );

  const supplierRepo = new SupplierRepo(pool);

  try {
    await t.test('TEST A — Concurrent business_accounts inflows and outflows serialize & reconcile SUM(IN)-SUM(OUT)', async () => {
      // Fire 3 concurrent customer inflows (+1000, +2000, +3000 = +6000)
      // and 2 concurrent supplier outflows (-1500, -500 = -2000) against the same business_accounts row
      const ops = await Promise.all([
        recordCustomerPayment(
          pool,
          customerId,
          { amount: 1000, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
        recordCustomerPayment(
          pool,
          customerId,
          { amount: 2000, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
        recordCustomerPayment(
          pool,
          customerId,
          { amount: 3000, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
        supplierRepo.recordSupplierPayment(
          supplierIdA,
          { amount: 1500, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
        supplierRepo.recordSupplierPayment(
          supplierIdA,
          { amount: 500, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
      ]);
      assert.equal(ops.length, 5);

      // Expected final balance: 10000 + 6000 - 2000 = 14000
      const stmt = await getAccountStatement(pool, accountId, orgId, 1, 50);
      assert.equal(stmt.account.current_balance, 14000);
      assert.equal(stmt.entries.length, 6, '1 OB + 3 IN + 2 OUT = 6 ledger entries');

      const sumRes = await pool.query<{ net: string }>(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::BIGINT AS net
         FROM account_ledger_entries
         WHERE account_id = $1`,
        [accountId],
      );
      assert.equal(Number(sumRes.rows[0]?.net ?? 0), 14000);
    });

    await t.test('TEST B — Concurrent SupplierRepo.setSupplierOpeningBalance allows exactly 1 and rejects duplicate with 409', async () => {
      const results = await Promise.allSettled([
        supplierRepo.setSupplierOpeningBalance(
          supplierIdB,
          { amount: 5000, balance_type: 'PAYABLE', notes: 'Concurrent OB 1' },
          userId,
        ),
        supplierRepo.setSupplierOpeningBalance(
          supplierIdB,
          { amount: 5000, balance_type: 'PAYABLE', notes: 'Concurrent OB 2' },
          userId,
        ),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

      assert.equal(fulfilled.length, 1, 'Exactly 1 concurrent opening balance must succeed');
      assert.equal(rejected.length, 1, 'Exactly 1 concurrent opening balance must be rejected');
      assert.ok(rejected[0].reason instanceof SupplierRepoError);
      assert.equal((rejected[0].reason as SupplierRepoError).statusCode, 409);

      const obRows = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::TEXT AS count FROM supplier_ledger_entries WHERE supplier_id = $1 AND entry_type = 'OPENING_BALANCE'`,
        [supplierIdB],
      );
      assert.equal(Number(obRows.rows[0]?.count ?? 0), 1);
    });

    await t.test('TEST C — Concurrent SupplierRepo.recordSupplierPayment serializes balance_after & reconciles payable', async () => {
      // Seed 10,000 PAYABLE opening balance on supplierIdC
      await supplierRepo.setSupplierOpeningBalance(
        supplierIdC,
        { amount: 10000, balance_type: 'PAYABLE', notes: 'Seed OB for concurrent payments' },
        userId,
      );

      // Fire 3 concurrent EASYPAISA payments: 2000, 3000, 1000 (total 6000)
      const payResults = await Promise.all([
        supplierRepo.recordSupplierPayment(
          supplierIdC,
          { amount: 2000, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
        supplierRepo.recordSupplierPayment(
          supplierIdC,
          { amount: 3000, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
        supplierRepo.recordSupplierPayment(
          supplierIdC,
          { amount: 1000, payment_method: 'EASYPAISA', account_id: accountId, organization_id: orgId },
          userId,
          branchId,
        ),
      ]);
      assert.equal(payResults.length, 3);

      // Verify final supplier payable balance: 10000 - 6000 = 4000
      const balRes = await pool.query<{ bal: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal
         FROM supplier_ledger_entries
         WHERE supplier_id = $1`,
        [supplierIdC],
      );
      assert.equal(Number(balRes.rows[0]?.bal ?? 0), 4000);

      // Verify serialized balance_after values step down strictly from 10000 to 4000 with no lost updates
      const entriesRes = await pool.query<{ entry_type: string; debit: string; credit: string; balance_after_text: string }>(
        `SELECT entry_type, debit::TEXT, credit::TEXT, balance_after::TEXT AS balance_after_text
         FROM supplier_ledger_entries
         WHERE supplier_id = $1
         ORDER BY balance_after DESC, id ASC`,
        [supplierIdC],
      );
      assert.equal(entriesRes.rows.length, 4, '1 OB + 3 PAYMENT entries');
      assert.equal(entriesRes.rows[0]?.entry_type, 'OPENING_BALANCE');
      assert.equal(Number(entriesRes.rows[0]?.balance_after_text), 10000);

      let runningBalance = 10000;
      const paymentCredits: number[] = [];
      for (let i = 1; i < entriesRes.rows.length; i++) {
        const row = entriesRes.rows[i]!;
        assert.equal(row.entry_type, 'PAYMENT');
        const credit = Number(row.credit);
        const balAfter = Number(row.balance_after_text);
        assert.equal(Number(row.debit), 0, 'PAYMENT row must have debit = 0');
        assert.equal(
          balAfter,
          runningBalance - credit,
          `Intermediate balance_after (${balAfter}) must equal previous (${runningBalance}) - credit (${credit})`,
        );
        runningBalance = balAfter;
        paymentCredits.push(credit);
      }
      assert.equal(runningBalance, 4000, 'Final serialized balance_after must equal 4000');
      assert.deepEqual(paymentCredits.sort((a, b) => a - b), [1000, 2000, 3000]);
    });
  } finally {
    try {
      if (seeded) {
        await pool.query(`DELETE FROM account_ledger_entries WHERE account_id = $1`, [accountId]);
        await pool.query(`DELETE FROM business_accounts WHERE id = $1`, [accountId]);
        await pool.query(`DELETE FROM customer_ledger_entries WHERE customer_id = $1`, [customerId]);
        await pool.query(
          `DELETE FROM supplier_ledger_entries WHERE supplier_id = ANY($1::text[])`,
          [[supplierIdA, supplierIdB, supplierIdC]],
        );
        await pool.query(
          `DELETE FROM suppliers WHERE id = ANY($1::text[])`,
          [[supplierIdA, supplierIdB, supplierIdC]],
        );
        await pool.query(`DELETE FROM change_log WHERE branch_id = $1`, [branchId]);
        await pool.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
        await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
        await pool.query(`DELETE FROM branches WHERE id = $1`, [branchId]);
        await pool.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
      }
    } finally {
      await pool.end();
    }
  }
});
