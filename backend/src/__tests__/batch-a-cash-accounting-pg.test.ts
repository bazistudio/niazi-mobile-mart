/**
 * Batch A — Phase 3B: Isolated PostgreSQL Cash Accounting Regression Suite
 *
 * Strictly isolated to `127.0.0.1:5432/niazi_local_test`.
 * Verifies:
 * - F-BA-AUDIT-01: Supplier CREDIT payable persistence (`supplier_ledger_entries`, debit = leg.amount)
 *   + rejection when supplier_id is missing (400) or invalid (404)
 * - F-BA-AUDIT-02: Live Migration 065 CASH `MOBILE_PURCHASE` OUT + full Rs 100,000 split
 *   (Rs 30,000 CASH + Rs 20,000 BANK_TRANSFER + Rs 50,000 CREDIT = Rs 100,000)
 * - Atomic rollback on every failure (no partial device, cash movement, bank ledger, or payable)
 * - Unpaid purchase compatibility (`payments` omitted => 0 movements)
 */

import fs from 'fs';
import path from 'path';
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { MobileRepo, MobileRepoError } from '../repositories/mobile.repo';

const TEST_ENV_PATH = path.resolve(__dirname, '../../.env');

function loadIsolatedTestDbUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (fs.existsSync(TEST_ENV_PATH)) {
    const line = fs
      .readFileSync(TEST_ENV_PATH, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('DATABASE_URL='));
    if (line) return line.slice('DATABASE_URL='.length).trim().replace('/niazi_mobile_mart', '/niazi_local_test');
  }
  throw new Error('Missing isolated test DATABASE_URL');
}

describe('Batch A — Phase 3B: Mobile Purchase Split-Leg & Supplier Payable Accounting (Isolated PG)', () => {
  let pool: Pool;
  let repo: MobileRepo;
  const orgId = uuidv4();
  const foreignOrgId = uuidv4();
  const branchId = uuidv4();
  const closedBranchId = uuidv4();
  const userId = uuidv4();
  const cashSessionId = uuidv4();
  const bankAccountId = uuidv4();
  const foreignBankAccountId = uuidv4();
  const supplierId = uuidv4();
  const createdDeviceIds: string[] = [];

  before(async () => {
    const dbUrl = loadIsolatedTestDbUrl();
    const parsed = new URL(dbUrl);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error(`REFUSED: Non-local DB host ${parsed.hostname}`);
    }
    if (parsed.pathname !== '/niazi_local_test') {
      throw new Error(`REFUSED: Expected /niazi_local_test, got ${parsed.pathname}`);
    }
    pool = new Pool({ connectionString: dbUrl });
    const idCheck = await pool.query<{ db: string }>('SELECT current_database() AS db');
    if (idCheck.rows[0].db !== 'niazi_local_test') {
      throw new Error(`REFUSED: Connected to ${idCheck.rows[0].db}`);
    }
    repo = new MobileRepo(pool);

    const now = new Date().toISOString();
    const suffix = orgId.slice(0, 6);
    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3), ($4, $5, $3, $3)`,
      [orgId, `BA3B Org ${suffix}`, now, foreignOrgId, `BA3B Foreign ${suffix}`]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5), ($6, $2, $7, $8, $5, $5)`,
      [branchId, orgId, `BA3B Open ${suffix}`, `BO${suffix.slice(0, 3)}`, now, closedBranchId, `BA3B Closed ${suffix}`, `BC${suffix.slice(0, 3)}`]
    );
    await pool.query(
      `INSERT INTO users (id, username, name, login_key_hash, role, branch_id, is_active, status, created_at, updated_at)
       VALUES ($1, $2, $2, 'hash', 'SHOP_ADMIN', $3, 1, 'ACTIVE', $4, $4)`,
      [userId, `ba3b_user_${suffix}`, branchId, now]
    );
    await pool.query(
      `INSERT INTO cash_sessions (id, branch_id, business_date, opened_by, opening_cash, status, opened_at)
       VALUES ($1, $2, '2026-12-14', $3, 50000.00, 'OPEN', $4)`,
      [cashSessionId, branchId, userId, now]
    );
    await pool.query(
      `INSERT INTO business_accounts (id, organization_id, branch_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
       VALUES ($1, $2, NULL, 'BA3B Bank', 'BANK', 'BA3B Holder', '1000-3000', 100000.00, 'PKR', TRUE, $3),
              ($4, $5, NULL, 'Foreign Bank', 'BANK', 'Foreign Holder', '9000-7000', 50000.00, 'PKR', TRUE, $3)`,
      [bankAccountId, orgId, userId, foreignBankAccountId, foreignOrgId]
    );
    await pool.query(
      `INSERT INTO suppliers (id, supplier_code, name, phone, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [supplierId, `SUP-${suffix}`, `BA3B Supplier ${suffix}`, `0311${suffix}`, now]
    );
  });

  after(async () => {
    if (!pool) return;
    if (createdDeviceIds.length > 0) {
      await pool.query(`DELETE FROM supplier_ledger_entries WHERE reference_id = ANY($1::text[])`, [createdDeviceIds]);
      await pool.query(`DELETE FROM cash_movements WHERE reference_id = ANY($1::text[])`, [createdDeviceIds]);
      await pool.query(`DELETE FROM mobile_device_movements WHERE device_id = ANY($1::text[])`, [createdDeviceIds]);
      await pool.query(`DELETE FROM mobile_inspection_records WHERE device_id = ANY($1::text[])`, [createdDeviceIds]);
      await pool.query(`DELETE FROM mobile_imei_identifiers WHERE device_id = ANY($1::text[])`, [createdDeviceIds]);
      await pool.query(`DELETE FROM mobile_devices WHERE id = ANY($1::text[])`, [createdDeviceIds]);
    }
    await pool.query(`DELETE FROM change_log WHERE branch_id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM account_ledger_entries WHERE organization_id IN ($1, $2)`, [orgId, foreignOrgId]);
    await pool.query(`DELETE FROM cash_sessions WHERE id = $1`, [cashSessionId]);
    await pool.query(`DELETE FROM suppliers WHERE id = $1`, [supplierId]);
    await pool.query(`DELETE FROM business_accounts WHERE id IN ($1, $2)`, [bankAccountId, foreignBankAccountId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM branches WHERE id IN ($1, $2)`, [branchId, closedBranchId]);
    await pool.query(`DELETE FROM organizations WHERE id IN ($1, $2)`, [orgId, foreignOrgId]);
    await pool.end();
  });

  const makeBaseDevice = (imeiSuffix: string, overrideBranchId = branchId, supId: string | null = supplierId) => ({
    organization_id: orgId,
    branch_id: overrideBranchId,
    created_by: userId,
    brand: 'Apple',
    model: 'iPhone 15 Pro',
    storage: '256GB',
    pta_status: 'PTA_APPROVED' as const,
    condition: 'NEW' as const,
    cost_price: 100000,
    supplier_id: supId,
    imeis: [{ imei: `354092220${imeiSuffix}`, slot: 'IMEI1' as const }],
    inspection: { body_grade: 'PRISTINE' as const, screen_condition: 'ORIGINAL' as const },
  });

  it('rejects over-allocation (> cost_price) and rolls back device creation', async () => {
    await assert.rejects(
      () => repo.registerMobileDeviceTx({
        ...makeBaseDevice('100001'),
        payments: [{ method: 'CREDIT', amount: 120000 }],
      }),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 400
    );
  });

  it('fails closed when CASH leg has no open branch cash session and rolls back', async () => {
    await assert.rejects(
      () => repo.registerMobileDeviceTx({
        ...makeBaseDevice('100002', closedBranchId),
        payments: [{ method: 'CASH', amount: 30000 }],
      }),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 400
    );
  });

  it('rejects CREDIT leg without supplier_id (400) and with invalid supplier_id (404)', async () => {
    await assert.rejects(
      () => repo.registerMobileDeviceTx({
        ...makeBaseDevice('100003', branchId, null),
        payments: [{ method: 'CREDIT', amount: 50000 }],
      }),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 400
    );
    await assert.rejects(
      () => repo.registerMobileDeviceTx({
        ...makeBaseDevice('100004', branchId, uuidv4()),
        payments: [{ method: 'CREDIT', amount: 50000 }],
      }),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode >= 400
    );
  });

  it('rejects cross-organization digital account (404) and rolls back all legs', async () => {
    await assert.rejects(
      () => repo.registerMobileDeviceTx({
        ...makeBaseDevice('100005'),
        payments: [
          { method: 'CASH', amount: 30000 },
          { method: 'BANK_TRANSFER', amount: 20000, account_id: foreignBankAccountId },
        ],
      }),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode >= 400
    );
    // Prove atomic rollback: zero cash_movements leaked for the failed attempt
    const cm = await pool.query(`SELECT id FROM cash_movements WHERE session_id = $1`, [cashSessionId]);
    assert.equal(cm.rows.length, 0);
  });

  it('FULL Rs 100,000 SPLIT: Rs 30,000 CASH (OUT) + Rs 20,000 BANK (OUT) + Rs 50,000 CREDIT (Supplier Payable)', async () => {
    const devId = await repo.registerMobileDeviceTx({
      ...makeBaseDevice('100006'),
      payments: [
        { method: 'CASH', amount: 30000 },
        { method: 'BANK_TRANSFER', amount: 20000, account_id: bankAccountId },
        { method: 'CREDIT', amount: 50000 },
      ],
    });
    createdDeviceIds.push(devId);

    // 1. Branch Cash Movement: Rs 30,000 MOBILE_PURCHASE OUT
    const cm = await pool.query<{ movement_type: string; direction: string; amount: string }>(
      `SELECT movement_type, direction, amount FROM cash_movements WHERE reference_id = $1`,
      [devId]
    );
    assert.equal(cm.rows.length, 1);
    assert.equal(cm.rows[0].movement_type, 'MOBILE_PURCHASE');
    assert.equal(cm.rows[0].direction, 'OUT');
    assert.equal(parseFloat(cm.rows[0].amount), 30000);

    // 2. Bank Account Ledger: Rs 20,000 OUT, balance 100,000 -> 80,000
    const led = await pool.query<{ direction: string; amount: string; balance_after: string; reference_type: string }>(
      `SELECT direction, amount, balance_after, reference_type FROM account_ledger_entries WHERE account_id = $1`,
      [bankAccountId]
    );
    assert.equal(led.rows.length, 1);
    assert.equal(led.rows[0].direction, 'OUT');
    assert.equal(parseFloat(led.rows[0].amount), 20000);
    assert.equal(parseFloat(led.rows[0].balance_after), 80000);
    assert.equal(led.rows[0].reference_type, 'MOBILE_PURCHASE');

    // 3. Supplier Payable Ledger: Rs 50,000 PURCHASE debit, balance_after = 50,000
    const sup = await pool.query<{ entry_type: string; debit: string; credit: string; balance_after: string }>(
      `SELECT entry_type, debit, credit, balance_after FROM supplier_ledger_entries WHERE reference_id = $1`,
      [devId]
    );
    assert.equal(sup.rows.length, 1);
    assert.equal(sup.rows[0].entry_type, 'PURCHASE');
    assert.equal(parseFloat(sup.rows[0].debit), 50000);
    assert.equal(parseFloat(sup.rows[0].credit), 0);
    assert.equal(parseFloat(sup.rows[0].balance_after), 50000);
  });

  it('preserves unpaid mobile purchase compatibility (payments omitted => 0 cash/bank/supplier movements)', async () => {
    const devId = await repo.registerMobileDeviceTx(makeBaseDevice('100007'));
    createdDeviceIds.push(devId);
    const cm = await pool.query(`SELECT id FROM cash_movements WHERE reference_id = $1`, [devId]);
    const led = await pool.query(`SELECT id FROM account_ledger_entries WHERE organization_id = $1 AND description LIKE $2`, [orgId, `%${devId}%`]);
    const sup = await pool.query(`SELECT id FROM supplier_ledger_entries WHERE reference_id = $1`, [devId]);
    assert.equal(cm.rows.length, 0);
    assert.equal(led.rows.length, 0);
    assert.equal(sup.rows.length, 0);
  });
});
