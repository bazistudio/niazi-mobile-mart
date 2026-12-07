import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { SupplierRepo } from '../repositories/supplier.repo';
import { recordCustomerPayment } from '../repositories/customer.repo';
import { listAccounts } from '../repositories/accounts.repo';

const DB_URL = process.env['TEST_DATABASE_URL'] || '';
const APPROVED_TEST_DBS = new Set(['niazi_local_test', 'niazi_mobile_mart_test', 'niazi_test']);

describe('NMM-CASH-DIGITAL-PAYMENT-CORE-FIX-001 (isolated local test DB)', () => {
  let pool: Pool;
  let orgId: string;
  let branchId: string;
  let userId: string;
  let supplierId: string | null = null;
  let customerId: string | null = null;
  const createdAccountIds: string[] = [];

  before(async () => {
    if (!DB_URL) {
      throw new Error('Refusing to run PG acceptance test: TEST_DATABASE_URL is required');
    }
    pool = new Pool({ connectionString: DB_URL });
    const dbCheck = await pool.query<{ db: string }>('SELECT current_database() AS db');
    const actualDb = dbCheck.rows[0]?.db ?? '';
    if (!APPROVED_TEST_DBS.has(actualDb)) {
      await pool.end();
      throw new Error(`Refusing to run PG acceptance test against unapproved database "${actualDb}"`);
    }
    const orgRes = await pool.query('SELECT id FROM organizations LIMIT 1');
    const brRes = await pool.query('SELECT id FROM branches LIMIT 1');
    const usrRes = await pool.query('SELECT id FROM users LIMIT 1');
    orgId = orgRes.rows[0].id;
    branchId = brRes.rows[0].id;
    userId = usrRes.rows[0].id;
  });

  after(async () => {
    if (!pool) return;
    if (supplierId) {
      await pool.query('DELETE FROM supplier_ledger_entries WHERE supplier_id = $1', [supplierId]);
      await pool.query('DELETE FROM suppliers WHERE id = $1', [supplierId]);
    }
    if (customerId) {
      await pool.query('DELETE FROM change_log WHERE entity_id = $1', [customerId]);
      await pool.query('DELETE FROM customer_ledger_entries WHERE customer_id = $1', [customerId]);
      await pool.query('DELETE FROM customers WHERE id = $1', [customerId]);
    }
    for (const id of createdAccountIds) {
      await pool.query('DELETE FROM account_ledger_entries WHERE account_id = $1', [id]);
      await pool.query('DELETE FROM business_accounts WHERE id = $1', [id]);
    }
    await pool.end();
  });

  it('A & B: Supplier digital payouts (OUT) and Customer digital receipts (IN) reconcile atomically and reject invalid/inactive/missing accounts', async () => {
    const supRepo = new SupplierRepo(pool);
    const sup = await supRepo.createSupplier({ name: 'DIG_TEST_SUP', phone: '03001112233' });
    supplierId = sup.id;
    await supRepo.setSupplierOpeningBalance(supplierId, { amount: 30000, balance_type: 'PAYABLE' }, userId);

    const custRes = await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES (gen_random_uuid()::TEXT, 'CUST-DIG-01', 'DIG_TEST_CUST', '03004445566', 100000, 1, NOW()::TEXT, NOW()::TEXT)
       RETURNING id`
    );
    customerId = custRes.rows[0].id;

    // Create 3 active accounts (BANK, JAZZCASH, EASYPAISA) + 1 inactive account
    const types = ['BANK', 'JAZZCASH', 'EASYPAISA'] as const;
    const acctIds: Record<string, string> = {};
    for (const t of types) {
      const r = await pool.query(
        `INSERT INTO business_accounts (organization_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
         VALUES ($1, $2, $3, 'NMM', $4, 50000, 'PKR', TRUE, $5) RETURNING id`,
        [orgId, `TEST_${t}`, t, `0300${t.length}998877`, userId]
      );
      acctIds[t] = r.rows[0].id;
      createdAccountIds.push(acctIds[t]);
      await pool.query(
        `INSERT INTO account_ledger_entries (organization_id, account_id, entry_type, direction, amount, balance_after, description, performed_by)
         VALUES ($1, $2, 'OPENING_BALANCE', 'IN', 50000, 50000, 'test ob', $3)`,
        [orgId, acctIds[t], userId]
      );
    }
    const inactRes = await pool.query(
      `INSERT INTO business_accounts (organization_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
       VALUES ($1, 'TEST_INACTIVE', 'BANK', 'NMM', '999000111', 0, 'PKR', FALSE, $2) RETURNING id`,
      [orgId, userId]
    );
    const inactiveId = inactRes.rows[0].id as string;
    createdAccountIds.push(inactiveId);

    // 1. Supplier payouts across BANK, JAZZCASH, EASYPAISA (10,000 each -> payable 30,000 -> 0)
    for (const t of types) {
      await supRepo.recordSupplierPayment(
        supplierId,
        { amount: 10000, payment_method: t, account_id: acctIds[t], organization_id: orgId },
        userId,
        branchId
      );
    }
    const supBal = await supRepo.calculateOutstandingBalance(supplierId);
    assert.strictEqual(supBal, 0, 'Supplier payable must drop to 0 after 3x 10,000 payouts');

    // Invalid & inactive account rejected for supplier
    await assert.rejects(
      () => supRepo.recordSupplierPayment(supplierId!, { amount: 500, payment_method: 'BANK', account_id: inactiveId, organization_id: orgId }, userId, branchId),
      /inactive/i
    );

    // 2. Customer digital receipts across BANK, JAZZCASH, EASYPAISA (5,000 each -> acct 40,000 -> 45,000)
    for (const t of types) {
      await recordCustomerPayment(
        pool,
        customerId!,
        { amount: 5000, payment_method: t, account_id: acctIds[t], organization_id: orgId },
        userId,
        branchId
      );
    }

    // Missing & inactive account rejected for customer digital receipt (and rolls back customer ledger!)
    await assert.rejects(
      () => recordCustomerPayment(pool, customerId!, { amount: 1000, payment_method: 'BANK', account_id: null, organization_id: orgId }, userId, branchId),
      /account_id/i
    );
    await assert.rejects(
      () => recordCustomerPayment(pool, customerId!, { amount: 1000, payment_method: 'EASYPAISA', account_id: inactiveId, organization_id: orgId }, userId, branchId),
      /inactive/i
    );

    // 3. Reconcile all 3 business account balances: 50,000 - 10,000 + 5,000 = 45,000
    const accts = await listAccounts(pool, orgId);
    for (const t of types) {
      const a = accts.find((x) => x.id === acctIds[t]);
      assert.strictEqual(a?.current_balance, 45000, `${t} account must reconcile to 45,000`);
    }

    // Verify customer ledger has exactly 3 PAYMENT entries (failed attempts rolled back!)
    const custEntries = await pool.query(
      `SELECT COUNT(*)::INT AS cnt FROM customer_ledger_entries WHERE customer_id = $1`,
      [customerId]
    );
    assert.strictEqual(custEntries.rows[0].cnt, 3, 'Failed digital receipts must roll back customer_ledger_entries');
  });
});
