/**
 * Isolated mocked unit tests for HR Step 1:
 *  1. Auto-attendance late-threshold fallback when user has no individual shift assignment
 *  2. Exact late-threshold boundary (diffMinutes === lateThreshold vs lateThreshold + 1)
 *     and verification that grace threshold is not deducted twice
 *  3. First-login-today welcome payload ("Welcome to Niazi Mobile Mart") vs repeat login
 *  4. Non-fatal attendance error during actual AuthService.login() (login succeeds, no false daily_welcome)
 *  5. Self-service daily check-out (POST /me/check-out service logic, 404/409 guards)
 *
 * Strictly mocked — zero database connections or writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  recordLoginAttendanceForUser,
  recordSelfCheckOut,
  computeDailyAccrualAmounts,
} from '../services/hr.service';
import { AuthService } from '../services/auth.service';
import { hashArgon2 } from '../services/argon2.service';
import type { AuthRepo, UserRow } from '../repositories/auth.repo';

function makeMockPool(handler: (sql: string, params?: unknown[]) => { rows: unknown[] }): Pool {
  return {
    query: async (sql: string, params?: unknown[]) => handler(sql, params),
  } as unknown as Pool;
}

test('HR-STEP1-T1: First login today falls back to org shift template and records exact LATE status and late_minutes', async (t) => {
  // Freeze clock at 2026-12-27 10:35:00 Asia/Karachi (05:35:00 UTC)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-27T05:35:00.000Z') });

  let insertedStatus = '';
  let insertedLateMinutes = -1;
  let insertedThreshold = -1;

  const pool = makeMockPool((sql, params) => {
    if (sql.includes('FROM users u JOIN branches b')) {
      return { rows: [{ organization_id: 'org-1', branch_id: 'br-1' }] };
    }
    if (sql.includes('FROM hr_policies')) {
      return { rows: [] };
    }
    if (sql.includes('FROM staff_shift_assignments')) {
      // No individual shift assignment
      return { rows: [] };
    }
    if (sql.includes('FROM staff_shift_templates')) {
      return {
        rows: [
          {
            id: 'shift-default',
            organization_id: 'org-1',
            name: 'Default Morning',
            shift_start_time: '10:00',
            shift_end_time: '21:00',
            shift_duration_minutes: 660,
            break_duration_minutes: 0,
            late_threshold_minutes: 15,
            working_days_json: '[1,2,3,4,5,6]',
            is_active: 1,
          },
        ],
      };
    }
    if (sql.includes('INSERT INTO staff_attendance')) {
      insertedThreshold = Number(params?.[6] ?? 0);
      insertedStatus = String(params?.[8] ?? '');
      insertedLateMinutes = Number(params?.[9] ?? 0);
      return {
        rows: [
          {
            id: params?.[0],
            user_id: params?.[1],
            organization_id: params?.[2],
            attendance_date: params?.[3],
            first_login_at: params?.[4],
            status: insertedStatus,
            late_minutes: insertedLateMinutes,
            late_threshold_minutes_snap: insertedThreshold,
          },
        ],
      };
    }
    return { rows: [] };
  });

  const res = await recordLoginAttendanceForUser(pool, 'user-1', 'org-1');
  assert.ok(res);
  assert.equal(res.is_first_login_today, true);
  assert.equal(res.message, 'Welcome to Niazi Mobile Mart');
  assert.equal(res.attendance_date, '2026-12-27');
  assert.equal(insertedThreshold, 15);
  assert.equal(res.late_threshold_minutes, 15);
  assert.equal(insertedLateMinutes, 35);
  assert.equal(res.late_minutes, 35);
  assert.equal(insertedStatus, 'LATE');
  assert.equal(res.status, 'LATE');
});

test('HR-STEP1-T1B: Exact late-threshold boundary (diff === threshold -> PRESENT/0, diff === threshold+1 -> LATE/21 with 1 deductible min)', async (t) => {
  const buildBoundaryPool = () =>
    makeMockPool((sql, params) => {
      if (sql.includes('FROM users u JOIN branches b')) {
        return { rows: [{ organization_id: 'org-1', branch_id: 'br-1' }] };
      }
      if (sql.includes('FROM hr_policies')) {
        return { rows: [] };
      }
      if (sql.includes('FROM staff_shift_assignments')) {
        return { rows: [] };
      }
      if (sql.includes('FROM staff_shift_templates')) {
        return {
          rows: [
            {
              id: 'shift-10am',
              organization_id: 'org-1',
              name: '10 AM Shift',
              shift_start_time: '10:00',
              shift_end_time: '21:00',
              shift_duration_minutes: 660,
              break_duration_minutes: 0,
              late_threshold_minutes: 20,
              working_days_json: '[1,2,3,4,5,6]',
              is_active: 1,
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO staff_attendance')) {
        return {
          rows: [
            {
              id: params?.[0],
              user_id: params?.[1],
              organization_id: params?.[2],
              attendance_date: params?.[3],
              first_login_at: params?.[4],
              status: String(params?.[8] ?? ''),
              late_minutes: Number(params?.[9] ?? 0),
              late_threshold_minutes_snap: Number(params?.[6] ?? 0),
            },
          ],
        };
      }
      return { rows: [] };
    });

  // Case A: diffMinutes === lateThreshold (10:20:00 Karachi = 05:20:00 UTC)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-27T05:20:00.000Z') });
  const atThreshold = await recordLoginAttendanceForUser(buildBoundaryPool(), 'user-1', 'org-1');
  assert.ok(atThreshold);
  assert.equal(atThreshold.status, 'PRESENT');
  assert.equal(atThreshold.late_minutes, 0);

  const atThresholdAccrual = computeDailyAccrualAmounts({
    salary_type: 'MONTHLY',
    base_salary: 37000,
    working_days_divisor: 26,
    standard_shift_minutes: 660,
    grace_threshold_minutes: 20,
    half_day_deduction_factor: 0.5,
    attendance_status: atThreshold.status,
    actual_late_minutes: atThreshold.late_minutes,
  });
  assert.equal(atThresholdAccrual.deductible_late_minutes, 0);
  assert.equal(atThresholdAccrual.late_deduction_amount, 0);

  // Case B: diffMinutes === lateThreshold + 1 (10:21:00 Karachi = 05:21:00 UTC)
  t.mock.timers.setTime(new Date('2026-12-27T05:21:00.000Z').getTime());
  const oneOverThreshold = await recordLoginAttendanceForUser(buildBoundaryPool(), 'user-1', 'org-1');
  assert.ok(oneOverThreshold);
  assert.equal(oneOverThreshold.status, 'LATE');
  assert.equal(oneOverThreshold.late_minutes, 21);

  const oneOverAccrual = computeDailyAccrualAmounts({
    salary_type: 'MONTHLY',
    base_salary: 37000,
    working_days_divisor: 26,
    standard_shift_minutes: 660,
    grace_threshold_minutes: 20,
    half_day_deduction_factor: 0.5,
    attendance_status: oneOverThreshold.status,
    actual_late_minutes: oneOverThreshold.late_minutes,
  });
  // Exactly 1 deductible minute (21 - 20 = 1), proving grace threshold is NOT subtracted twice
  assert.equal(oneOverAccrual.deductible_late_minutes, 1);
  const expectedOneMinDeduction = Math.round(((37000 / 26 / 11) * (1 / 60)) * 100) / 100;
  assert.equal(oneOverAccrual.late_deduction_amount, expectedOneMinDeduction);
  assert.equal(
    Math.round((oneOverAccrual.gross_daily_amount - oneOverAccrual.late_deduction_amount) * 100) / 100,
    oneOverAccrual.net_daily_amount
  );
});

test('HR-STEP1-T2: Repeat login same day returns is_first_login_today=false', async () => {
  const pool = makeMockPool((sql) => {
    if (sql.includes('FROM users u JOIN branches b')) {
      return { rows: [{ organization_id: 'org-1', branch_id: 'br-1' }] };
    }
    if (sql.includes('INSERT INTO staff_attendance')) {
      // ON CONFLICT DO NOTHING returns 0 rows
      return { rows: [] };
    }
    return { rows: [] };
  });

  const res = await recordLoginAttendanceForUser(pool, 'user-1', 'org-1');
  assert.ok(res);
  assert.equal(res.is_first_login_today, false);
});

test('HR-STEP1-T3: Daily salary accrual deducts only minutes beyond late_threshold_minutes', () => {
  // Monthly salary 37,000 / 26 days = 1423.0769/day; 11h shift (660 min) => 129.3706/hr
  // 50 min late with 20 min grace => 30 deductible minutes => 0.5 hr * 129.3706 = 64.69
  const lateCalc = computeDailyAccrualAmounts({
    salary_type: 'MONTHLY',
    base_salary: 37000,
    working_days_divisor: 26,
    standard_shift_minutes: 660,
    grace_threshold_minutes: 20,
    half_day_deduction_factor: 0.5,
    attendance_status: 'LATE',
    actual_late_minutes: 50,
  });
  assert.equal(lateCalc.deductible_late_minutes, 30);
  assert.equal(lateCalc.late_deduction_amount, 64.69);
  assert.equal(
    Math.round((lateCalc.gross_daily_amount - lateCalc.late_deduction_amount) * 100) / 100,
    lateCalc.net_daily_amount
  );

  // Within grace threshold (15 min <= 20 min) => 0 deduction
  const graceCalc = computeDailyAccrualAmounts({
    salary_type: 'MONTHLY',
    base_salary: 37000,
    working_days_divisor: 26,
    standard_shift_minutes: 660,
    grace_threshold_minutes: 20,
    half_day_deduction_factor: 0.5,
    attendance_status: 'PRESENT',
    actual_late_minutes: 15,
  });
  assert.equal(graceCalc.deductible_late_minutes, 0);
  assert.equal(graceCalc.late_deduction_amount, 0);
  assert.equal(graceCalc.net_daily_amount, graceCalc.gross_daily_amount);
});

test('HR-STEP1-T3B: Attendance failure during AuthService.login() is non-fatal and returns no false daily_welcome', async () => {
  const passwordHash = await hashArgon2('StrongPass123!');
  const fakeUser: UserRow = {
    id: 'user-auth-1',
    name: 'Test Cashier',
    username: 'cashier_test',
    login_key_hash: passwordHash,
    pin_hash: null,
    recovery_key_hash: null,
    role: 'CASHIER',
    status: 'ACTIVE',
    is_active: true,
    must_change_password: false,
    access_profile: {
      allowed_pages: [],
      allowed_actions: [],
      limits: {
        max_discount_percent: 0,
        can_price_override: false,
        can_refund: false,
        can_void_sale: false,
        can_view_profit: false,
      },
    },
    branch_id: 'br-1',
    failed_login_attempts: 0,
    login_locked_until_ms: null,
    failed_pin_attempts: 0,
    pin_locked_until_ms: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  const mockRepo = {
    findByUsername: async () => fakeUser,
    resetLoginLockout: async () => {},
    resetPinLockout: async () => {},
  } as unknown as AuthRepo;

  // Pool that rejects on every query so recordLoginAttendanceForUser() throws
  const failingPool = {
    query: async () => {
      throw new Error('Simulated attendance DB outage');
    },
  } as unknown as Pool;

  const authService = new AuthService(mockRepo, failingPool);
  const loginRes = await authService.login('cashier_test', 'StrongPass123!');

  assert.ok(loginRes.token && loginRes.token.length > 10, 'JWT token must still be issued');
  assert.equal(loginRes.user.username, 'cashier_test');
  assert.equal(loginRes.daily_welcome, undefined, 'No false daily_welcome may be returned on attendance failure');
});

test('HR-STEP1-T4: Self-service check-out succeeds once and rejects duplicate with 409', async () => {
  const checkInIso = new Date(Date.now() - 120 * 60_000).toISOString(); // 2 hours ago
  let checkedOutAt: string | null = null;

  const pool = makeMockPool((sql, params) => {
    if (sql.includes('SELECT *') && sql.includes('FROM staff_attendance')) {
      return {
        rows: [
          {
            id: 'att-1',
            user_id: 'user-1',
            organization_id: 'org-1',
            attendance_date: '2026-12-27',
            first_login_at: checkInIso,
            checked_out_at: checkedOutAt,
            worked_minutes: checkedOutAt ? 120 : null,
            status: 'PRESENT',
            late_minutes: 0,
            late_threshold_minutes_snap: 20,
            notes: null,
          },
        ],
      };
    }
    if (sql.includes('UPDATE staff_attendance') && sql.includes('checked_out_at IS NULL')) {
      if (checkedOutAt) return { rows: [] };
      checkedOutAt = String(params?.[3]);
      return {
        rows: [
          {
            id: 'att-1',
            user_id: 'user-1',
            organization_id: 'org-1',
            attendance_date: '2026-12-27',
            first_login_at: checkInIso,
            checked_out_at: checkedOutAt,
            worked_minutes: Number(params?.[4]),
            status: 'PRESENT',
            late_minutes: 0,
            late_threshold_minutes_snap: 20,
            notes: params?.[5] ?? null,
          },
        ],
      };
    }
    return { rows: [] };
  });

  const first = await recordSelfCheckOut(pool, {
    user_id: 'user-1',
    organization_id: 'org-1',
    notes: 'Closing shop counter',
  });
  assert.equal(first.id, 'att-1');
  assert.ok(first.worked_minutes >= 119);
  assert.equal(first.notes, 'Closing shop counter');

  // Second check-out same day must fail with 409
  await assert.rejects(
    () =>
      recordSelfCheckOut(pool, {
        user_id: 'user-1',
        organization_id: 'org-1',
      }),
    (err: Error & { status?: number }) => err.status === 409
  );
});

test('HR-STEP1-T5: Self-service check-out returns 404 when user has no check-in today', async () => {
  const pool = makeMockPool(() => ({ rows: [] }));
  await assert.rejects(
    () =>
      recordSelfCheckOut(pool, {
        user_id: 'user-2',
        organization_id: 'org-1',
      }),
    (err: Error & { status?: number }) => err.status === 404
  );
});
