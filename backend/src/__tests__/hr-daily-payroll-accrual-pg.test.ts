/**
 * Phase D-1: Isolated PostgreSQL Regression Suite — HR Daily Salary Accrual
 *
 * Strictly isolated to `niazi_local_test` (refuses any non-test database).
 * Verifies all 24 Phase D-1 acceptance criteria with exact paisa-level assertions.
 */

import fs from 'fs';
import path from 'path';
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import {
  computeDailyAccrualAmounts,
  accrueDailySalariesForDate,
  generatePayroll,
  reverseDailySalaryAccrual,
  getDailyAccrualsForOrg,
} from '../services/hr.service';

const TEST_ENV_PATH = path.resolve(__dirname, '../../.env.test.local');

function loadIsolatedTestDbUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (fs.existsSync(TEST_ENV_PATH)) {
    const line = fs
      .readFileSync(TEST_ENV_PATH, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('DATABASE_URL='));
    if (line) return line.slice('DATABASE_URL='.length).trim();
  }
  throw new Error('Missing isolated test DATABASE_URL in backend/.env.test.local');
}

describe('Phase D-1: HR Daily Salary Accrual & Monthly Reconciliation (Isolated PG)', () => {
  let pool: Pool;
  const orgId = uuidv4();
  const branchId = uuidv4();
  const adminUserId = uuidv4();
  const monthlyUserId = uuidv4();
  const dailyUserId = uuidv4();
  const hourlyUserId = uuidv4();
  const commissionUserId = uuidv4();
  const periodId = uuidv4();
  const policyId = uuidv4();

  before(async () => {
    const dbUrl = loadIsolatedTestDbUrl();
    const parsed = new URL(dbUrl);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error(`REFUSED: Non-local DB host ${parsed.hostname}`);
    }
    if (!parsed.pathname.includes('test')) {
      throw new Error(`REFUSED: Non-test DB name ${parsed.pathname}`);
    }

    pool = new Pool({ connectionString: dbUrl });
    const idCheck = await pool.query<{ db: string }>('SELECT current_database() AS db');
    if (!idCheck.rows[0].db.includes('test')) {
      throw new Error(`REFUSED: Connected to non-test DB ${idCheck.rows[0].db}`);
    }

    // Apply additive migration 064 idempotently
    const migSql = fs.readFileSync(
      path.resolve(__dirname, '../../../src-tauri/migrations/postgres/064_hr_daily_payroll_accruals.sql'),
      'utf8'
    );
    await pool.query(migSql);

    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3)`,
      [orgId, 'Phase D1 Test Org', now]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [branchId, orgId, 'Phase D1 Branch', 'PD1', now]
    );

    const users = [
      { id: adminUserId, u: `d1_admin_${orgId.slice(0, 6)}`, role: 'ADMIN' },
      { id: monthlyUserId, u: `d1_monthly_${orgId.slice(0, 6)}`, role: 'CASHIER' },
      { id: dailyUserId, u: `d1_daily_${orgId.slice(0, 6)}`, role: 'STAFF' },
      { id: hourlyUserId, u: `d1_hourly_${orgId.slice(0, 6)}`, role: 'STAFF' },
      { id: commissionUserId, u: `d1_comm_${orgId.slice(0, 6)}`, role: 'SALESMAN' },
    ];
    for (const u of users) {
      await pool.query(
        `INSERT INTO users (id, username, name, login_key_hash, role, branch_id, is_active, status, created_at, updated_at)
         VALUES ($1, $2, $2, 'hash', $3, $4, 1, 'ACTIVE', $5, $5)`,
        [u.id, u.u, u.role, branchId, now]
      );
    }

    // Central HR Policy: 26 working days, 660 min shift (11h), 20 min grace threshold, 3 lates/absence
    await pool.query(
      `INSERT INTO hr_policy_settings (
         id, organization_id, branch_id, standard_shift_minutes, late_threshold_minutes,
         lates_for_absence, monthly_working_days, overtime_multiplier, overtime_eligible_monthly,
         half_day_deduction_factor, effective_from, effective_to, created_by, created_at, updated_at
       ) VALUES ($1, $2, NULL, 660, 20, 3, 26, 1.50, TRUE, 0.50, '2026-01-01', NULL, $3, $4, $4)`,
      [policyId, orgId, adminUserId, now]
    );

    // Salary configs for all 4 categories
    await pool.query(
      `INSERT INTO staff_salary_configs (id, user_id, organization_id, salary_type, monthly_salary, effective_from, created_at, updated_at)
       VALUES ($1, $2, $3, 'MONTHLY', 26000.00, '2026-01-01', $4, $4)`,
      [uuidv4(), monthlyUserId, orgId, now]
    );
    await pool.query(
      `INSERT INTO staff_salary_configs (id, user_id, organization_id, salary_type, daily_rate, effective_from, created_at, updated_at)
       VALUES ($1, $2, $3, 'DAILY', 1000.00, '2026-01-01', $4, $4)`,
      [uuidv4(), dailyUserId, orgId, now]
    );
    await pool.query(
      `INSERT INTO staff_salary_configs (id, user_id, organization_id, salary_type, hourly_rate, effective_from, created_at, updated_at)
       VALUES ($1, $2, $3, 'HOURLY', 100.00, '2026-01-01', $4, $4)`,
      [uuidv4(), hourlyUserId, orgId, now]
    );
    await pool.query(
      `INSERT INTO staff_salary_configs (id, user_id, organization_id, salary_type, commission_percentage, effective_from, created_at, updated_at)
       VALUES ($1, $2, $3, 'COMMISSION_PERCENTAGE', 5.00, '2026-01-01', $4, $4)`,
      [uuidv4(), commissionUserId, orgId, now]
    );

    await pool.query(
      `INSERT INTO payroll_periods (id, organization_id, label, period_start, period_end, status, created_by, created_at, updated_at)
       VALUES ($1, $2, 'Dec 2026 D1 Test', '2026-12-01', '2026-12-31', 'DRAFT', $3, $4, $4)`,
      [periodId, orgId, adminUserId, now]
    );
  });

  after(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM staff_daily_payroll_accruals WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM salary_records WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM payroll_periods WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM staff_attendance WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM staff_salary_configs WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM hr_policy_audit_log WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM hr_policy_settings WHERE organization_id = $1`, [orgId]);
    await pool.query(`DELETE FROM users WHERE branch_id = $1`, [branchId]);
    await pool.query(`DELETE FROM branches WHERE id = $1`, [branchId]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await pool.end();
  });

  it('1-11: Pure formula — 26-day divisor, grace threshold boundaries, leave/weekly-off/holiday, all 4 categories', () => {
    const base = {
      salary_type: 'MONTHLY' as const,
      base_salary: 26000,
      working_days_divisor: 26,
      standard_shift_minutes: 660,
      grace_threshold_minutes: 20,
      half_day_deduction_factor: 0.5,
      attendance_status: 'LATE',
    };

    // Within grace (5m) and exact boundary (20m) => 0 deduction
    const r5 = computeDailyAccrualAmounts({ ...base, actual_late_minutes: 5 });
    assert.equal(r5.deductible_late_minutes, 0);
    assert.equal(r5.late_deduction_amount, 0);
    assert.equal(r5.net_daily_amount, 1000);

    const r20 = computeDailyAccrualAmounts({ ...base, actual_late_minutes: 20 });
    assert.equal(r20.deductible_late_minutes, 0);
    assert.equal(r20.late_deduction_amount, 0);
    assert.equal(r20.net_daily_amount, 1000);

    // 25m => 5m deductible => 7.58
    const r25 = computeDailyAccrualAmounts({ ...base, actual_late_minutes: 25 });
    assert.equal(r25.deductible_late_minutes, 5);
    assert.equal(r25.late_deduction_amount, 7.58);
    assert.equal(r25.net_daily_amount, 992.42);

    // 30m => 10m deductible => 15.15
    const r30 = computeDailyAccrualAmounts({ ...base, actual_late_minutes: 30 });
    assert.equal(r30.deductible_late_minutes, 10);
    assert.equal(r30.late_deduction_amount, 15.15);
    assert.equal(r30.net_daily_amount, 984.85);

    // 45m => 25m deductible => 37.88
    const r45 = computeDailyAccrualAmounts({ ...base, actual_late_minutes: 45 });
    assert.equal(r45.deductible_late_minutes, 25);
    assert.equal(r45.late_deduction_amount, 37.88);
    assert.equal(r45.net_daily_amount, 962.12);

    // 60m => 40m deductible => 60.61
    const r60 = computeDailyAccrualAmounts({ ...base, actual_late_minutes: 60 });
    assert.equal(r60.deductible_late_minutes, 40);
    assert.equal(r60.late_deduction_amount, 60.61);
    assert.equal(r60.net_daily_amount, 939.39);

    // LEAVE / WEEKLY_OFF / HOLIDAY => 0 deduction
    for (const st of ['LEAVE', 'WEEKLY_OFF', 'HOLIDAY']) {
      const rNonWork = computeDailyAccrualAmounts({ ...base, attendance_status: st, actual_late_minutes: 0 });
      assert.equal(rNonWork.late_deduction_amount, 0);
      assert.equal(rNonWork.gross_daily_amount, 0);
      assert.equal(rNonWork.net_daily_amount, 0);
    }

    // DAILY => dailyRate, zero invented late deduction
    const rDaily = computeDailyAccrualAmounts({
      ...base, salary_type: 'DAILY', base_salary: 1000, actual_late_minutes: 60,
    });
    assert.equal(rDaily.gross_daily_amount, 1000);
    assert.equal(rDaily.late_deduction_amount, 0);
    assert.equal(rDaily.net_daily_amount, 1000);
    assert.equal(rDaily.status, 'ACCRUED');

    // HOURLY & COMMISSION_PERCENTAGE => preserved stub (0, SKIPPED_UNSUPPORTED_CATEGORY)
    assert.equal(
      computeDailyAccrualAmounts({ ...base, salary_type: 'HOURLY', base_salary: 100, actual_late_minutes: 0 }).status,
      'SKIPPED_UNSUPPORTED_CATEGORY'
    );
    assert.equal(
      computeDailyAccrualAmounts({ ...base, salary_type: 'COMMISSION_PERCENTAGE', base_salary: 5, actual_late_minutes: 0 }).status,
      'SKIPPED_UNSUPPORTED_CATEGORY'
    );
  });

  it('12-24: DB idempotency, no double deduction via lates_for_absence=3, leave preservation, policy immutability, reversal, reconciliation', async () => {
    const now = new Date().toISOString();
    // Insert 3 LATE days (30m, 45m, 60m), 5 LEAVE days (proving NO 4-leave cap), 1 ABSENT day for monthlyUserId
    const days = [
      { d: '2026-12-01', s: 'LATE', late: 30 },
      { d: '2026-12-02', s: 'LATE', late: 45 },
      { d: '2026-12-03', s: 'LATE', late: 60 },
      { d: '2026-12-04', s: 'LEAVE', late: 0 },
      { d: '2026-12-05', s: 'LEAVE', late: 0 },
      { d: '2026-12-06', s: 'LEAVE', late: 0 },
      { d: '2026-12-07', s: 'LEAVE', late: 0 },
      { d: '2026-12-08', s: 'LEAVE', late: 0 },
      { d: '2026-12-09', s: 'ABSENT', late: 0 },
    ];
    for (const day of days) {
      await pool.query(
        `INSERT INTO staff_attendance (id, user_id, organization_id, branch_id, attendance_date, first_login_at, status, late_minutes, source, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $8, $6, $7, 'MANUAL', $8, $8)`,
        [uuidv4(), monthlyUserId, orgId, branchId, day.d, day.s, day.late, now]
      );
      // Run accrual TWICE per day to prove strict idempotency (retry / server restart)
      const r1 = await accrueDailySalariesForDate(pool, orgId, day.d, adminUserId);
      const r2 = await accrueDailySalariesForDate(pool, orgId, day.d, adminUserId);
      assert.equal(r1.inserted, 1);
      assert.equal(r2.inserted, 0);
    }

    // Mutate central policy threshold AFTER historical accruals -> snapshots must remain immutable
    await pool.query(
      `UPDATE hr_policy_settings SET late_threshold_minutes = 5 WHERE id = $1`,
      [policyId]
    );
    const accruals = await getDailyAccrualsForOrg(pool, { organization_id: orgId, user_id: monthlyUserId });
    assert.equal(accruals.length, 9);
    const dec01 = accruals.find((a) => a.accrual_date === '2026-12-01')!;
    assert.equal(dec01.grace_threshold_minutes_snapshot, 20);
    assert.equal(parseFloat(dec01.late_deduction_amount), 15.15);

    // Reconcile monthly payroll:
    // - 1 ABSENT = 1,000.00
    // - 5 LEAVE = 0.00 (no 4-leave cap!)
    // - 3 LATE = 15.15 + 37.88 + 60.61 = 113.64 (NO extra 1,000.00 from lates_for_absence = 3!)
    // - Total deduction = 1,113.64 => Net Payable = 26,000 - 1,113.64 = 24,886.36
    const records = await generatePayroll(pool, periodId, orgId, adminUserId);
    const monthlyRec = records.find((r) => r.user_id === monthlyUserId)!;
    assert.equal(monthlyRec.late_absence_equivalents, 0);
    assert.equal(parseFloat(monthlyRec.absence_deduction), 1113.64);
    assert.equal(parseFloat(monthlyRec.net_payable), 24886.36);

    // Reversal preserves audit trail (row marked REVERSED, never deleted)
    const rev = await reverseDailySalaryAccrual(pool, dec01.id, orgId, 'Test reversal audit', adminUserId);
    assert.equal(rev?.status, 'REVERSED');
    assert.equal(rev?.correction_note, 'Test reversal audit');

    // F-D1-02: Duplicate reversal returns null
    const dupRev = await reverseDailySalaryAccrual(pool, dec01.id, orgId, 'Duplicate attempt', adminUserId);
    assert.equal(dupRev, null);

    // F-D1-02: Cross-organization reversal returns null (other row remains ACCRUED)
    const dec02 = accruals.find((a) => a.accrual_date === '2026-12-02')!;
    const crossOrgRev = await reverseDailySalaryAccrual(pool, dec02.id, uuidv4(), 'Cross-org attack', adminUserId);
    assert.equal(crossOrgRev, null);

    // F-D1-02: Re-running automatic accrual for reversed date (dec01) must NOT create a new active row
    const rerunAfterRev = await accrueDailySalariesForDate(pool, orgId, '2026-12-01', adminUserId);
    assert.equal(rerunAfterRev.inserted, 0);

    // F-D1-02: Concurrent accrual attempts on a fresh date produce at most 1 active row
    await pool.query(
      `INSERT INTO staff_attendance (id, user_id, organization_id, branch_id, attendance_date, first_login_at, status, late_minutes, source, created_at, updated_at)
       VALUES ($1, $2, $3, $4, '2026-12-10', $5, 'PRESENT', 0, 'MANUAL', $5, $5)`,
      [uuidv4(), monthlyUserId, orgId, branchId, now]
    );
    const [c1, c2] = await Promise.all([
      accrueDailySalariesForDate(pool, orgId, '2026-12-10', adminUserId),
      accrueDailySalariesForDate(pool, orgId, '2026-12-10', adminUserId),
    ]);
    assert.equal(c1.inserted + c2.inserted, 1);

    // F-D1-04: Pagination limit/offset bounds
    const page1 = await getDailyAccrualsForOrg(pool, { organization_id: orgId, user_id: monthlyUserId, limit: 3, offset: 0 });
    const page2 = await getDailyAccrualsForOrg(pool, { organization_id: orgId, user_id: monthlyUserId, limit: 3, offset: 3 });
    assert.equal(page1.length, 3);
    assert.equal(page2.length, 3);
    assert.notEqual(page1[0].id, page2[0].id);
  });

  it('F-D1-01: Mixed-period reconciliation retains PKR 1,000 legacy deduction for 3 unaccrued lates + 1 on-time accrued day', async () => {
    const now = new Date().toISOString();
    const mixedUserId = uuidv4();
    const mixedPeriodId = uuidv4();
    try {
      await pool.query(
        `INSERT INTO users (id, username, name, login_key_hash, role, branch_id, is_active, status, created_at, updated_at)
         VALUES ($1, $2, $2, 'hash', 'CASHIER', $3, 1, 'ACTIVE', $4, $4)`,
        [mixedUserId, `d1b_mixed_${orgId.slice(0, 6)}`, branchId, now]
      );
      await pool.query(
        `INSERT INTO staff_salary_configs (id, user_id, organization_id, salary_type, monthly_salary, effective_from, created_at, updated_at)
         VALUES ($1, $2, $3, 'MONTHLY', 26000.00, '2026-01-01', $4, $4)`,
        [uuidv4(), mixedUserId, orgId, now]
      );
      await pool.query(
        `INSERT INTO payroll_periods (id, organization_id, label, period_start, period_end, status, created_by, created_at, updated_at)
         VALUES ($1, $2, 'Nov 2026 Mixed Test', '2026-11-01', '2026-11-30', 'DRAFT', $3, $4, $4)`,
        [mixedPeriodId, orgId, adminUserId, now]
      );

      // Nov 1-3: 3 unaccrued LATE attendance rows (no daily accrual rows created)
      for (const d of ['2026-11-01', '2026-11-02', '2026-11-03']) {
        await pool.query(
          `INSERT INTO staff_attendance (id, user_id, organization_id, branch_id, attendance_date, first_login_at, status, late_minutes, source, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'LATE', 35, 'MANUAL', $6, $6)`,
          [uuidv4(), mixedUserId, orgId, branchId, d, now]
        );
      }
      // Nov 15: 1 on-time PRESENT day WITH daily accrual
      await pool.query(
        `INSERT INTO staff_attendance (id, user_id, organization_id, branch_id, attendance_date, first_login_at, status, late_minutes, source, created_at, updated_at)
         VALUES ($1, $2, $3, $4, '2026-11-15', $5, 'PRESENT', 0, 'MANUAL', $5, $5)`,
        [uuidv4(), mixedUserId, orgId, branchId, now]
      );
      const accRes = await accrueDailySalariesForDate(pool, orgId, '2026-11-15', adminUserId);
      assert.equal(accRes.inserted, 1);

      // Generate payroll: must retain 1 legacy late-absence equivalent (PKR 1,000.00) + PKR 0.00 from Nov 15
      const recs = await generatePayroll(pool, mixedPeriodId, orgId, adminUserId);
      const mixedRec = recs.find((r) => r.user_id === mixedUserId)!;
      assert.equal(mixedRec.late_absence_equivalents, 1);
      assert.equal(parseFloat(mixedRec.absence_deduction), 1000.0);
      assert.equal(parseFloat(mixedRec.net_payable), 25000.0);
    } finally {
      await pool.query(`DELETE FROM staff_daily_payroll_accruals WHERE user_id = $1`, [mixedUserId]);
      await pool.query(`DELETE FROM salary_records WHERE payroll_period_id = $1`, [mixedPeriodId]);
      await pool.query(`DELETE FROM payroll_periods WHERE id = $1`, [mixedPeriodId]);
      await pool.query(`DELETE FROM staff_attendance WHERE user_id = $1`, [mixedUserId]);
      await pool.query(`DELETE FROM staff_salary_configs WHERE user_id = $1`, [mixedUserId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [mixedUserId]);
    }
  });
});
