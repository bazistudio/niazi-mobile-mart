/**
 * HR Service — Business logic for HR & Payroll domain.
 *
 * Owner-confirmed business rules applied here:
 *   - Standard shift: 660 minutes (11 hours)
 *   - Late threshold: 20 minutes
 *   - 3 qualifying lates = 1 absence-equivalent (floor(lates / 3))
 *   - Absence deduction = (absent_days + late_absence_equivalents) × (monthly_salary / 26)
 *   - Overtime multiplier default: 1.5×
 *   - Monthly salaried employees are overtime-eligible
 *   - Payroll is organization-wide (no branch scope)
 *
 * UNRESOLVED (kept configurable — no hardcoded policy):
 *   1. Break duration within 11-hour shift (break_duration_minutes_snap, default 0)
 *   2. Late accumulation reset period (late_reset_policy on payroll_periods)
 *   3. Staff advance borrowing limit (no cap enforced)
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import {
  getAttendanceForUserMonth,
  recordLoginAttendance,
  getTodayAttendanceForUser,
  recordSelfCheckOutRow,
  getDefaultOrgShiftTemplate,
  getAttendanceSummary,
  getActiveSalaryConfig,
  getSalaryConfigHistory,
  setSalaryConfig,
  getActiveShiftForUser,
  listShiftTemplates,
  createShiftTemplate,
  createPayrollPeriod,
  listPayrollPeriods,
  getPayrollPeriodById,
  approvePayrollPeriod,
  upsertSalaryRecord,
  getSalaryRecordsByPeriod,
  lockSalaryRecordForPayment,
  updateSalaryRecordPayment,
  createAdvanceRequest,
  getAdvancesForUser,
  getActiveOutstandingAdvances,
  approveAdvance,
  disburseAdvance,
  recordAdvanceTransaction,
  updateAdvanceBalance,
  listOrgActiveUsers,
  listAdvancesForOrg,
  insertDailyPayrollAccrualIdempotent,
  countUnaccruedLateAttendanceInPeriod,
  getDailyAccrualSummaryForPeriod,
  listDailyAccruals,
  reverseDailyAccrual,
  StaffSalaryConfigRow,
  SalaryRecordRow,
  StaffDailyPayrollAccrualRow,
} from '../repositories/hr.repo';
import { writeChangeLogEntry } from '../repositories/change_log.repo';
import { resolveEffectivePolicyForCalculation } from './hr.policy.service';

// ─── Constants (owner-confirmed) ──────────────────────────────────────────────

const DEFAULT_SHIFT_MINUTES = 660;
const DEFAULT_LATE_THRESHOLD_MINUTES = 20;
const LATES_PER_ABSENCE_EQUIVALENT = 3;
const MONTHLY_WORKING_DAYS = 26;   // Denominator for monthly salary deduction
const DEFAULT_OVERTIME_MULTIPLIER = 1.5;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function nowUtc(): string {
  return new Date().toISOString();
}

/**
 * Get Asia/Karachi local date string (YYYY-MM-DD) from a UTC timestamp.
 * Uses Intl.DateTimeFormat so there is no external dependency.
 */
export function getKarachiDate(utcDate: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(utcDate);
}

/**
 * Parse HH:MM time string to total minutes from midnight.
 */
function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * Calculate minutes late from shift start.
 * Returns 0 if on time or early.
 */
function calculateLateMinutes(
  loginAt: Date,
  shiftStartTime: string,
  lateThreshold: number,
  attendanceDate: string
): number {
  // Build shift start datetime in Asia/Karachi context
  const [h, m] = shiftStartTime.split(':').map(Number);
  const [year, month, day] = attendanceDate.split('-').map(Number);

  // Construct shift start in UTC by computing Karachi offset
  // Karachi is UTC+5 (no DST)
  const KARACHI_OFFSET_MINUTES = 5 * 60;
  const shiftStartUtcMs =
    Date.UTC(year!, month! - 1, day!, (h ?? 0), (m ?? 0), 0) -
    KARACHI_OFFSET_MINUTES * 60 * 1000;

  const loginMs = loginAt.getTime();
  const diffMinutes = Math.floor((loginMs - shiftStartUtcMs) / 60_000);

  if (diffMinutes <= lateThreshold) return 0;
  return diffMinutes;
}

// ─── Attendance Hook (called from auth.service.ts) ───────────────────────────

/**
 * Record attendance for a successful login.
 *
 * MUST be called fire-and-forget from auth.service.ts — wrapped in try/catch
 * so attendance failure never blocks login.
 *
 * Uses INSERT ... ON CONFLICT DO NOTHING for idempotency.
 * If a record already exists for today, the insert is silently skipped.
 */
export interface DailyLoginAttendanceResult {
  is_first_login_today: boolean;
  message: string;
  attendance_date: string;
  check_in_at: string;
  status: 'PRESENT' | 'LATE';
  late_minutes: number;
  late_threshold_minutes: number;
}

const DEFAULT_FALLBACK_SHIFT_START = '10:00';

export async function recordLoginAttendanceForUser(
  pool: Pool,
  userId: string,
  explicitOrgId?: string | null
): Promise<DailyLoginAttendanceResult | null> {
  let organizationId = explicitOrgId;
  let userBranchId: string | null = null;
  try {
    const orgRes = await pool.query<{ organization_id: string; branch_id: string | null }>(
      'SELECT b.organization_id, u.branch_id FROM users u JOIN branches b ON u.branch_id = b.id WHERE u.id = $1 LIMIT 1',
      [userId]
    );
    if (orgRes.rows[0]?.organization_id) {
      if (!organizationId) organizationId = orgRes.rows[0].organization_id;
      userBranchId = orgRes.rows[0].branch_id ?? null;
    } else if (!organizationId) {
      const fallbackRes = await pool.query<{ id: string }>(
        'SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1'
      );
      organizationId = fallbackRes.rows[0]?.id || '00000000-0000-0000-0000-000000000001';
    }
  } catch {
    if (!organizationId) organizationId = '00000000-0000-0000-0000-000000000001';
  }
  const now = new Date();
  const attendanceDate = getKarachiDate(now);
  const nowIso = now.toISOString();

  // Resolve effective HR policy for grace threshold fallback
  let effectiveLateThreshold = DEFAULT_LATE_THRESHOLD_MINUTES;
  try {
    const effectivePolicy = await resolveEffectivePolicyForCalculation(
      pool,
      organizationId,
      userBranchId,
      attendanceDate
    );
    if (typeof effectivePolicy.late_threshold_minutes === 'number') {
      effectiveLateThreshold = effectivePolicy.late_threshold_minutes;
    }
  } catch {
    // Policy lookup failure must not block attendance recording
  }

  // Try to get the user's active shift for today; fall back to org default shift template
  // or default shop opening time so late threshold deduction works for every user.
  let shiftStartTime: string | null = null;
  let lateThresholdMinutes = effectiveLateThreshold;
  let breakDurationMinutes = 0;
  let lateMinutes = 0;
  let status: 'PRESENT' | 'LATE' = 'PRESENT';

  try {
    let shift = await getActiveShiftForUser(pool, userId, attendanceDate);
    if (!shift) {
      shift = await getDefaultOrgShiftTemplate(pool, organizationId);
    }
    if (shift) {
      shiftStartTime = shift.shift_start_time;
      lateThresholdMinutes =
        typeof shift.late_threshold_minutes === 'number'
          ? shift.late_threshold_minutes
          : effectiveLateThreshold;
      breakDurationMinutes = shift.break_duration_minutes ?? 0;
    } else {
      shiftStartTime = DEFAULT_FALLBACK_SHIFT_START;
      lateThresholdMinutes = effectiveLateThreshold;
    }

    if (shiftStartTime) {
      lateMinutes = calculateLateMinutes(now, shiftStartTime, lateThresholdMinutes, attendanceDate);
      status = lateMinutes > 0 ? 'LATE' : 'PRESENT';
    }
  } catch {
    // Shift lookup failure must not block attendance recording
  }

  const inserted = await recordLoginAttendance(pool, {
    id: uuidv4(),
    user_id: userId,
    organization_id: organizationId,
    attendance_date: attendanceDate,
    first_login_at: nowIso,
    shift_start_time_snapshot: shiftStartTime,
    late_threshold_minutes_snap: lateThresholdMinutes,
    break_duration_minutes_snap: breakDurationMinutes,
    status,
    late_minutes: lateMinutes,
    now_utc: nowIso,
  });

  if (inserted) {
    return {
      is_first_login_today: true,
      message: 'Welcome to Niazi Mobile Mart',
      attendance_date: attendanceDate,
      check_in_at: inserted.first_login_at,
      status: (inserted.status as 'PRESENT' | 'LATE') || status,
      late_minutes: inserted.late_minutes ?? lateMinutes,
      late_threshold_minutes: lateThresholdMinutes,
    };
  }

  return {
    is_first_login_today: false,
    message: 'Welcome to Niazi Mobile Mart',
    attendance_date: attendanceDate,
    check_in_at: nowIso,
    status,
    late_minutes: lateMinutes,
    late_threshold_minutes: lateThresholdMinutes,
  };
}

export interface SelfCheckOutResult {
  id: string;
  attendance_date: string;
  check_in_at: string;
  check_out_at: string;
  worked_minutes: number;
  status: string;
  late_minutes: number;
  late_threshold_minutes: number;
  notes: string | null;
}

/**
 * Strictly self-service daily check-out for an authenticated user.
 * Completely separate from logout — records end-of-shift time for payroll.
 */
export async function recordSelfCheckOut(
  pool: Pool,
  params: {
    user_id: string;
    organization_id: string;
    notes?: string | null;
  }
): Promise<SelfCheckOutResult> {
  const now = new Date();
  const attendanceDate = getKarachiDate(now);
  const nowIso = now.toISOString();

  const existing = await getTodayAttendanceForUser(
    pool,
    params.user_id,
    params.organization_id,
    attendanceDate
  );

  if (!existing || !existing.first_login_at) {
    const err = new Error('No active check-in found for today. Please sign in first.') as Error & { status?: number };
    err.status = 404;
    throw err;
  }

  if (['ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'OFF'].includes(String(existing.status))) {
    const err = new Error(`Cannot check out when today's attendance status is ${existing.status}.`) as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  if (existing.checked_out_at) {
    const err = new Error('You have already checked out for today.') as Error & { status?: number };
    err.status = 409;
    throw err;
  }

  const checkInMs = new Date(existing.first_login_at).getTime();
  const workedMinutes = !isNaN(checkInMs) && now.getTime() > checkInMs
    ? Math.floor((now.getTime() - checkInMs) / 60_000)
    : 0;

  const updated = await recordSelfCheckOutRow(pool, {
    user_id: params.user_id,
    organization_id: params.organization_id,
    attendance_date: attendanceDate,
    checked_out_at: nowIso,
    worked_minutes: workedMinutes,
    notes: params.notes?.trim() || null,
    now_utc: nowIso,
  });

  if (!updated) {
    const err = new Error('You have already checked out for today.') as Error & { status?: number };
    err.status = 409;
    throw err;
  }

  return {
    id: updated.id,
    attendance_date: updated.attendance_date,
    check_in_at: updated.first_login_at,
    check_out_at: updated.checked_out_at ?? nowIso,
    worked_minutes: updated.worked_minutes ?? workedMinutes,
    status: updated.status,
    late_minutes: updated.late_minutes ?? 0,
    late_threshold_minutes: updated.late_threshold_minutes_snap ?? DEFAULT_LATE_THRESHOLD_MINUTES,
    notes: updated.notes ?? null,
  };
}

// ─── Salary Config ────────────────────────────────────────────────────────────

export async function getStaffSalaryConfig(
  pool: Pool,
  userId: string
): Promise<StaffSalaryConfigRow | null> {
  return getActiveSalaryConfig(pool, userId);
}

export async function getStaffSalaryConfigHistory(
  pool: Pool,
  userId: string
): Promise<StaffSalaryConfigRow[]> {
  return getSalaryConfigHistory(pool, userId);
}

export async function setStaffSalaryConfig(
  pool: Pool,
  params: {
    user_id: string;
    organization_id: string;
    salary_type: 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE';
    monthly_salary?: number;
    daily_rate?: number;
    hourly_rate?: number;
    overtime_multiplier?: number;
    commission_percentage?: number;
    effective_from: string;
    configured_by: string;
  }
): Promise<StaffSalaryConfigRow> {
  // Look up the target user's branch_id before opening the transaction.
  // change_log.branch_id is NOT NULL, so we must supply a valid branch.
  // Fall back to the organization's first branch when the user has no branch assignment.
  let salaryBranchId: string | null = null;
  try {
    const branchRes = await pool.query<{ branch_id: string | null }>(
      'SELECT branch_id FROM users WHERE id = $1 LIMIT 1',
      [params.user_id]
    );
    salaryBranchId = branchRes.rows[0]?.branch_id ?? null;
    if (!salaryBranchId) {
      const orgBranchRes = await pool.query<{ id: string }>(
        `SELECT id FROM branches WHERE organization_id = $1
           AND is_active = 1
           AND name NOT ILIKE '%central%'
           AND name NOT ILIKE '%warehouse%'
         ORDER BY created_at ASC LIMIT 1`,
        [params.organization_id]
      );
      salaryBranchId = orgBranchRes.rows[0]?.id ?? null;
    }
  } catch {
    // salaryBranchId stays null; transaction will fail if DB enforces NOT NULL,
    // which is the correct behavior — avoids a silent bad write.
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await setSalaryConfig(client, {
      new_id: uuidv4(),
      user_id: params.user_id,
      organization_id: params.organization_id,
      salary_type: params.salary_type,
      monthly_salary: params.monthly_salary ?? null,
      daily_rate: params.daily_rate ?? null,
      hourly_rate: params.hourly_rate ?? null,
      overtime_multiplier: params.overtime_multiplier ?? DEFAULT_OVERTIME_MULTIPLIER,
      commission_percentage: params.commission_percentage ?? null,
      effective_from: params.effective_from,
      configured_by: params.configured_by,
      now_utc: nowUtc(),
    });
    await writeChangeLogEntry(client, {
      event_type: 'HR_SALARY_CONFIG_SET',
      entity_type: 'staff_salary_configs',
      entity_id: result.id,
      changed_by: params.configured_by,
      organization_id: params.organization_id,
      branch_id: salaryBranchId,
      metadata: { user_id: params.user_id, salary_type: params.salary_type },
    });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Shift Templates ──────────────────────────────────────────────────────────

export async function listOrgShiftTemplates(pool: Pool, organizationId: string) {
  return listShiftTemplates(pool, organizationId);
}

export async function createOrgShiftTemplate(
  pool: Pool,
  params: {
    organization_id: string;
    name: string;
    shift_start_time: string;
    shift_end_time: string;
    shift_duration_minutes?: number;
    break_duration_minutes?: number;
    late_threshold_minutes?: number;
    working_days_json?: string;
    created_by: string;
  }
) {
  return createShiftTemplate(pool, {
    id: uuidv4(),
    organization_id: params.organization_id,
    name: params.name,
    shift_start_time: params.shift_start_time,
    shift_end_time: params.shift_end_time,
    shift_duration_minutes: params.shift_duration_minutes ?? DEFAULT_SHIFT_MINUTES,
    break_duration_minutes: params.break_duration_minutes ?? 0,
    late_threshold_minutes: params.late_threshold_minutes ?? DEFAULT_LATE_THRESHOLD_MINUTES,
    working_days_json: params.working_days_json ?? '[1,2,3,4,5,6]',
    created_by: params.created_by,
    now_utc: nowUtc(),
  });
}

// ─── Payroll Periods ──────────────────────────────────────────────────────────

export async function createOrgPayrollPeriod(
  pool: Pool,
  params: {
    organization_id: string;
    // Frontend sends period_month + period_year + start_date + end_date.
    // Legacy callers may still send label + period_start + period_end.
    // Both shapes are accepted.
    period_month?: number;
    period_year?: number;
    start_date?: string;
    end_date?: string;
    label?: string;
    period_start?: string;
    period_end?: string;
    late_reset_policy?: string;
    created_by: string;
  }
) {
  // Resolve period start/end — prefer new-shape fields, fall back to legacy.
  const periodStart = params.start_date ?? params.period_start ?? '';
  const periodEnd   = params.end_date   ?? params.period_end   ?? '';

  // Build a human-readable label if one was not supplied.
  // Uses period_month/year when present, otherwise derives from periodStart.
  let label = params.label;
  if (!label) {
    if (params.period_month != null && params.period_year != null) {
      const MONTH_NAMES = [
        'Jan','Feb','Mar','Apr','May','Jun',
        'Jul','Aug','Sep','Oct','Nov','Dec',
      ];
      label = `${MONTH_NAMES[params.period_month - 1] ?? String(params.period_month)} ${params.period_year}`;
    } else if (periodStart) {
      label = periodStart.slice(0, 7); // 'YYYY-MM'
    } else {
      label = 'Payroll Period';
    }
  }

  return createPayrollPeriod(pool, {
    id: uuidv4(),
    organization_id: params.organization_id,
    label,
    period_start: periodStart,
    period_end: periodEnd,
    late_reset_policy: params.late_reset_policy ?? 'MONTHLY',
    created_by: params.created_by,
    now_utc: nowUtc(),
  });
}

export async function listOrgPayrollPeriods(pool: Pool, organizationId: string) {
  return listPayrollPeriods(pool, organizationId);
}

export async function approveOrgPayrollPeriod(
  pool: Pool,
  periodId: string,
  approvedBy: string,
  organizationId: string
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const period = await approvePayrollPeriod(client as unknown as Pool, periodId, approvedBy, nowUtc());
    if (!period) return null;
    await writeChangeLogEntry(client, {
      event_type: 'HR_PAYROLL_APPROVED',
      entity_type: 'payroll_periods',
      entity_id: periodId,
      changed_by: approvedBy,
      organization_id: organizationId,
      branch_id: null,
      metadata: { period_start: period.period_start, period_end: period.period_end },
    });
    await client.query('COMMIT');
    return period;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Payroll Calculation Engine ───────────────────────────────────────────────

/**
 * Calculate and upsert salary records for all active employees in a payroll period.
 *
 * Monthly salary formula (owner-confirmed):
 *   gross = base_salary
 *   absence_deduction = (absent_days + floor(late_count / 3)) × (base_salary / 26)
 *   net_payable = gross + overtime_amount + bonus - absence_deduction - advance_recovery + adjustments
 *
 * Returns list of computed salary records.
 */
export async function generatePayroll(
  pool: Pool,
  periodId: string,
  organizationId: string,
  generatedBy: string
): Promise<SalaryRecordRow[]> {
  const period = await getPayrollPeriodById(pool, periodId);
  if (!period) throw new Error('Payroll period not found');
  if (period.status !== 'DRAFT') throw new Error('Can only generate payroll for DRAFT periods');
  if (period.organization_id !== organizationId) throw new Error('Period belongs to another organization');

  const users = await listOrgActiveUsers(pool, organizationId);
  const results: SalaryRecordRow[] = [];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const user of users) {
      // Get active salary config
      const config = await getActiveSalaryConfig(pool, user.user_id);
      if (!config) continue;  // Skip users without salary config

      // Get attendance summary for the period
      const attendance = await getAttendanceSummary(
        pool, user.user_id, period.period_start, period.period_end
      );

      // Calculate working days in period
      const periodStart = new Date(period.period_start);
      const periodEnd = new Date(period.period_end);
      const totalDays = Math.round((periodEnd.getTime() - periodStart.getTime()) / 86_400_000) + 1;

      const baseSalary = parseFloat(config.monthly_salary ?? config.daily_rate ?? config.hourly_rate ?? '0');

      // Resolve effective HR policy for this user's branch as of period_end (DEF-HR-05 fix)
      const effectivePolicy = await resolveEffectivePolicyForCalculation(
        pool,
        organizationId,
        user.branch_id,
        period.period_end
      );

      let absenceDeduction = 0;
      let lateAbsenceEquivalents = 0;
      let grossSalary = 0;
      let overtimeMinutes = 0;
      let overtimeAmount = 0;

      if (config.salary_type === 'MONTHLY') {
        const latesForAbsence = effectivePolicy.lates_for_absence || LATES_PER_ABSENCE_EQUIVALENT;
        const workingDaysDivisor = effectivePolicy.monthly_working_days || MONTHLY_WORKING_DAYS;
        const halfDayFactor = effectivePolicy.half_day_deduction_factor ?? 0.5;
        const standardShiftMins = effectivePolicy.standard_shift_minutes || DEFAULT_SHIFT_MINUTES;

        // F-D1-01: Date-aware mixed-period reconciliation.
        // - Unaccrued LATE days retain legacy `floor(unaccrued_late_count / latesForAbsence)`.
        // - Accrued days contribute their snapshotted grace-based hourly `total_late_deduction`.
        // - Preserves 26-day divisor and existing LEAVE / WEEKLY_OFF / HOLIDAY entitlements.
        const dailySummary = await getDailyAccrualSummaryForPeriod(
          client,
          user.user_id,
          period.period_start,
          period.period_end
        );
        const unaccruedLateCount = await countUnaccruedLateAttendanceInPeriod(
          client,
          user.user_id,
          period.period_start,
          period.period_end
        );

        const halfDayAbsenceEquivalents = (attendance.half_day_count ?? 0) * halfDayFactor;
        lateAbsenceEquivalents = Math.floor(unaccruedLateCount / latesForAbsence);
        const absenceAndLegacyLateDeduction =
          (attendance.absent_days + lateAbsenceEquivalents + halfDayAbsenceEquivalents) *
          (baseSalary / workingDaysDivisor);
        absenceDeduction =
          Math.round((absenceAndLegacyLateDeduction + dailySummary.total_late_deduction) * 100) / 100;
        grossSalary = baseSalary;

        if (effectivePolicy.overtime_eligible_monthly) {
          overtimeMinutes = attendance.approved_overtime_minutes ?? 0;
          const overtimeMultiplier = parseFloat(
            config.overtime_multiplier ?? String(effectivePolicy.overtime_multiplier || DEFAULT_OVERTIME_MULTIPLIER)
          );
          const standardShiftHours = standardShiftMins / 60;
          const perHourRate = baseSalary / workingDaysDivisor / standardShiftHours;
          overtimeAmount = Math.round(((overtimeMinutes / 60) * perHourRate * overtimeMultiplier) * 100) / 100;
        }
      } else if (config.salary_type === 'DAILY') {
        const dailyRate = parseFloat(config.daily_rate ?? '0');
        grossSalary = attendance.present_days * dailyRate;
        overtimeAmount = 0;
      } else if (config.salary_type === 'HOURLY') {
        // Hourly requires verified worked_minutes — leaving as stub pending checkout impl
        grossSalary = 0;
        overtimeAmount = 0;
      }

      // Outstanding advance balance = sum of active outstanding advances
      const advances = await getActiveOutstandingAdvances(pool, user.user_id);
      const totalOutstanding = advances.reduce((sum, a) => sum + parseFloat(a.outstanding_balance), 0);
      // For now, recover nothing automatically — advance recovery is explicitly set
      const advanceRecovery = 0;

      const totalDeductions = absenceDeduction + advanceRecovery;
      const netPayable = Math.max(0, grossSalary + overtimeAmount - totalDeductions);

      const record = await upsertSalaryRecord(client, {
        id: uuidv4(),
        payroll_period_id: periodId,
        user_id: user.user_id,
        organization_id: organizationId,
        salary_config_id: config.id,
        salary_type_snapshot: config.salary_type,
        base_salary_snapshot: baseSalary,
        total_working_days: totalDays,
        present_days: attendance.present_days,
        absent_days: attendance.absent_days,
        late_count: attendance.late_count,
        late_absence_equivalents: lateAbsenceEquivalents,
        absence_deduction: absenceDeduction,
        overtime_minutes: overtimeMinutes,
        overtime_amount: overtimeAmount,
        bonus_amount: 0,
        advance_recovery_amount: advanceRecovery,
        manual_adjustment_amount: 0,
        manual_adjustment_note: null,
        gross_salary: grossSalary,
        total_deductions: totalDeductions,
        net_payable: netPayable,
        created_by: generatedBy,
        now_utc: nowUtc(),
      });

      results.push(record);
    }

    await client.query('COMMIT');
    return results;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getPayrollRecordsForPeriod(
  pool: Pool,
  periodId: string,
  organizationId?: string,
  branchId?: string | null
) {
  if (organizationId) {
    const period = await getPayrollPeriodById(pool, periodId);
    if (!period) {
      throw new Error('Payroll period not found');
    }
    if (period.organization_id !== organizationId) {
      throw new Error('Access denied: Payroll period belongs to another organization');
    }
  }
  return getSalaryRecordsByPeriod(pool, periodId, organizationId, branchId);
}

// ─── Salary Payment ───────────────────────────────────────────────────────────

export async function processSalaryPayment(
  pool: Pool,
  params: {
    salary_record_id: string;
    payment_amount: number;
    payment_method: string;
    payment_date: string;
    reference_number?: string;
    notes?: string;
    processed_by: string;
    organization_id: string;
  }
): Promise<SalaryRecordRow> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the record for concurrent payment prevention
    const record = await lockSalaryRecordForPayment(client, params.salary_record_id);
    if (!record) throw new Error('Salary record not found');
    if (record.status === 'CANCELLED') throw new Error('Cannot pay a cancelled salary record');

    const remaining = parseFloat(record.remaining_payable);
    if (params.payment_amount > remaining) {
      throw new Error(`Payment amount ${params.payment_amount} exceeds remaining payable ${remaining}`);
    }

    // Insert salary_payment row
    const paymentId = uuidv4();
    const now = nowUtc();
    await client.query(
      `INSERT INTO salary_payments (
         id, salary_record_id, user_id, organization_id,
         payment_amount, payment_method, payment_date,
         reference_number, notes, processed_by, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        paymentId,
        params.salary_record_id,
        record.user_id,
        params.organization_id,
        params.payment_amount,
        params.payment_method,
        params.payment_date,
        params.reference_number ?? null,
        params.notes ?? null,
        params.processed_by,
        now,
      ]
    );

    // Update the salary record totals
    const updated = await updateSalaryRecordPayment(
      client, params.salary_record_id, params.payment_amount, now
    );

    await writeChangeLogEntry(client, {
      event_type: 'HR_SALARY_PAID',
      entity_type: 'salary_payments',
      entity_id: paymentId,
      changed_by: params.processed_by,
      organization_id: params.organization_id,
      branch_id: null,
      metadata: {
        salary_record_id: params.salary_record_id,
        amount: params.payment_amount,
        method: params.payment_method,
      },
    });

    await client.query('COMMIT');
    return updated!;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Advances ─────────────────────────────────────────────────────────────────

export async function requestAdvance(
  pool: Pool,
  params: {
    user_id: string;
    organization_id: string;
    // Frontend sends `amount`; legacy callers may send `requested_amount`.
    amount?: number;
    requested_amount?: number;
    reason: string;
    requested_date?: string | null;
    requested_by: string;
  }
) {
  const resolvedAmount = params.amount ?? params.requested_amount ?? 0;
  const now = nowUtc();
  return createAdvanceRequest(pool, {
    id: uuidv4(),
    user_id: params.user_id,
    organization_id: params.organization_id,
    requested_amount: resolvedAmount,
    reason: params.reason,
    requested_by: params.requested_by,
    requested_date: params.requested_date ?? null,
    now_utc: now,
  });
}

export async function approveStaffAdvance(
  pool: Pool,
  advanceId: string,
  approvedBy: string,
  organizationId: string
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const advance = await approveAdvance(client as unknown as Pool, advanceId, approvedBy, nowUtc());
    if (!advance) return null;
    await writeChangeLogEntry(client, {
      event_type: 'HR_ADVANCE_DISBURSED',
      entity_type: 'staff_advances',
      entity_id: advanceId,
      changed_by: approvedBy,
      organization_id: organizationId,
      branch_id: null,
      metadata: { status: 'APPROVED' },
    });
    await client.query('COMMIT');
    return advance;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function disburseStaffAdvance(
  pool: Pool,
  params: {
    advance_id: string;
    // Legacy callers may pass disbursed_amount directly.
    // New frontend shape: payment_method + disbursement_date + reference_number.
    // When disbursed_amount is absent the advance's own requested_amount is used.
    disbursed_amount?: number;
    payment_method?: string;
    disbursement_date?: string | null;
    reference_number?: string | null;
    disbursed_by: string;
    organization_id: string;
    cash_movement_id?: string;
  }
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const now = nowUtc();

    // Fetch the advance so we can resolve the disbursement amount and store method.
    const advanceRow = await client.query<{ requested_amount: string; status: string }>(
      `SELECT requested_amount, status FROM staff_advances WHERE id = $1 FOR UPDATE`,
      [params.advance_id]
    );
    if (!advanceRow.rows[0]) throw new Error('Advance not found');
    if (advanceRow.rows[0].status !== 'APPROVED') {
      throw new Error('Advance not found or not in APPROVED status');
    }

    // Use supplied amount, or fall back to the full requested_amount.
    const disbursedAmount =
      params.disbursed_amount ?? parseFloat(advanceRow.rows[0].requested_amount);

    // Persist disbursement_method before updating main status.
    if (params.payment_method) {
      await client.query(
        `UPDATE staff_advances SET disbursement_method = $2 WHERE id = $1`,
        [params.advance_id, params.payment_method]
      );
    }

    const advance = await disburseAdvance(
      client, params.advance_id, disbursedAmount,
      params.disbursed_by, params.cash_movement_id ?? null, now
    );
    if (!advance) throw new Error('Advance not found or not in APPROVED status');

    // Record disbursement transaction
    await recordAdvanceTransaction(client, {
      id: uuidv4(),
      advance_id: params.advance_id,
      user_id: advance.user_id,
      organization_id: params.organization_id,
      transaction_type: 'DISBURSEMENT',
      amount: disbursedAmount,
      balance_after: disbursedAmount,
      salary_record_id: null,
      cash_movement_id: params.cash_movement_id ?? null,
      reversal_of: null,
      notes: params.reference_number ? `ref: ${params.reference_number}` : null,
      created_by: params.disbursed_by,
      now_utc: now,
    });

    await client.query('COMMIT');
    return advance;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getStaffAdvances(pool: Pool, userId: string, organizationId: string) {
  return getAdvancesForUser(pool, userId, organizationId);
}

export async function listOrgAdvances(
  pool: Pool,
  params: {
    organization_id: string;
    branch_id?: string | null;
    status?: string | null;
  }
) {
  return listAdvancesForOrg(pool, params);
}

// ─── Staff List ───────────────────────────────────────────────────────────────

export async function listStaffForOrg(
  pool: Pool,
  organizationId: string,
  branchId?: string | null
) {
  return listOrgActiveUsers(pool, organizationId, branchId);
}

// ─── Attendance Query ─────────────────────────────────────────────────────────

export async function getStaffAttendanceForMonth(
  pool: Pool,
  userId: string,
  year: number,
  month: number,
  organizationId?: string
) {
  return getAttendanceForUserMonth(pool, userId, year, month, organizationId);
}

// ─── Phase D-1: Daily Salary Accrual Engine ──────────────────────────────────

export interface DailyAccrualCalculationResult {
  deductible_late_minutes: number;
  gross_daily_amount: number;
  late_deduction_amount: number;
  net_daily_amount: number;
  status: 'ACCRUED' | 'SKIPPED_UNSUPPORTED_CATEGORY';
}

/**
 * Pure, deterministic daily accrual calculator.
 *
 * Owner-approved rules (Phase D-1):
 * - MONTHLY:
 *   - Preserves monthly_working_days = 26 (Daily Rate = Monthly Salary / 26).
 *   - Hourly Rate = Daily Rate / (standardShiftMinutes / 60)  [default 11h].
 *   - Deductible Late Minutes = MAX(0, actualLateMinutes - graceThresholdMinutes).
 *   - Late Deduction = round2(Hourly Rate * Deductible Late Minutes / 60).
 *   - Preserves existing LEAVE / WEEKLY_OFF / HOLIDAY entitlements (no deduction,
 *     no 4-leave cap).
 * - DAILY:
 *   - Preserves existing daily_rate on PRESENT / LATE (no invented late deduction).
 * - HOURLY & COMMISSION_PERCENTAGE:
 *   - Preserves existing stub behavior (0, SKIPPED_UNSUPPORTED_CATEGORY).
 */
export function computeDailyAccrualAmounts(input: {
  salary_type: 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE';
  base_salary: number;
  working_days_divisor: number;
  standard_shift_minutes: number;
  grace_threshold_minutes: number;
  half_day_deduction_factor: number;
  attendance_status: string;
  actual_late_minutes: number;
}): DailyAccrualCalculationResult {
  const {
    salary_type,
    base_salary,
    working_days_divisor,
    standard_shift_minutes,
    grace_threshold_minutes,
    half_day_deduction_factor,
    attendance_status,
    actual_late_minutes,
  } = input;

  if (salary_type === 'HOURLY' || salary_type === 'COMMISSION_PERCENTAGE') {
    return {
      deductible_late_minutes: 0,
      gross_daily_amount: 0,
      late_deduction_amount: 0,
      net_daily_amount: 0,
      status: 'SKIPPED_UNSUPPORTED_CATEGORY',
    };
  }

  const normalizedStatus = (attendance_status || '').toUpperCase();

  if (salary_type === 'DAILY') {
    if (normalizedStatus === 'PRESENT' || normalizedStatus === 'LATE') {
      const gross = Math.round(base_salary * 100) / 100;
      return {
        deductible_late_minutes: 0,
        gross_daily_amount: gross,
        late_deduction_amount: 0,
        net_daily_amount: gross,
        status: 'ACCRUED',
      };
    }
    return {
      deductible_late_minutes: 0,
      gross_daily_amount: 0,
      late_deduction_amount: 0,
      net_daily_amount: 0,
      status: 'ACCRUED',
    };
  }

  // MONTHLY salary category
  const divisor = working_days_divisor > 0 ? working_days_divisor : MONTHLY_WORKING_DAYS;
  const shiftHours = (standard_shift_minutes > 0 ? standard_shift_minutes : DEFAULT_SHIFT_MINUTES) / 60;
  const dailyRateRaw = base_salary / divisor;
  const hourlyRateRaw = dailyRateRaw / shiftHours;
  const grossDaily = Math.round(dailyRateRaw * 100) / 100;

  if (normalizedStatus === 'ABSENT') {
    return {
      deductible_late_minutes: 0,
      gross_daily_amount: 0,
      late_deduction_amount: 0,
      net_daily_amount: 0,
      status: 'ACCRUED',
    };
  }

  if (normalizedStatus === 'HALF_DAY') {
    const earned = Math.round(dailyRateRaw * (1 - half_day_deduction_factor) * 100) / 100;
    return {
      deductible_late_minutes: 0,
      gross_daily_amount: earned,
      late_deduction_amount: 0,
      net_daily_amount: earned,
      status: 'ACCRUED',
    };
  }

  if (normalizedStatus === 'LEAVE' || normalizedStatus === 'WEEKLY_OFF' || normalizedStatus === 'HOLIDAY') {
    // Existing leave/weekly-off/holiday entitlement is preserved: zero absence deduction
    // and zero late deduction. Gross/net daily recorded as 0 so 26 working days reconcile
    // cleanly with baseSalary without over-crediting.
    return {
      deductible_late_minutes: 0,
      gross_daily_amount: 0,
      late_deduction_amount: 0,
      net_daily_amount: 0,
      status: 'ACCRUED',
    };
  }

  // PRESENT or LATE
  const rawLate = Math.max(0, Math.floor(actual_late_minutes || 0));
  const threshold = Math.max(0, Math.floor(grace_threshold_minutes || 0));
  const deductibleLate = Math.max(0, rawLate - threshold);
  const lateDeduction =
    deductibleLate > 0 ? Math.round((hourlyRateRaw * (deductibleLate / 60)) * 100) / 100 : 0;
  const netDaily = Math.max(0, Math.round((grossDaily - lateDeduction) * 100) / 100);

  return {
    deductible_late_minutes: deductibleLate,
    gross_daily_amount: grossDaily,
    late_deduction_amount: lateDeduction,
    net_daily_amount: netDaily,
    status: 'ACCRUED',
  };
}

/**
 * Returns yesterday's calendar date (YYYY-MM-DD) in Asia/Karachi (UTC+5).
 */
export function getYesterdayKarachiDate(now: Date = new Date()): string {
  const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;
  const karachiNow = new Date(now.getTime() + KARACHI_OFFSET_MS);
  karachiNow.setUTCDate(karachiNow.getUTCDate() - 1);
  return karachiNow.toISOString().slice(0, 10);
}

/**
 * Idempotently accrues daily salary records for all active users in an organization
 * for a given YYYY-MM-DD attendance date.
 */
export async function accrueDailySalariesForDate(
  pool: Pool,
  organizationId: string,
  accrualDate: string,
  triggeredBy: string | null = null
): Promise<{ processed: number; inserted: number; skipped: number }> {
  const users = await listOrgActiveUsers(pool, organizationId);
  let processed = 0;
  let inserted = 0;
  let skipped = 0;

  for (const user of users) {
    processed++;
    try {
      const config = await getActiveSalaryConfig(pool, user.user_id);
      if (!config) {
        skipped++;
        continue;
      }

      const attRes = await pool.query<{
        id: string;
        status: string;
        late_minutes: number | null;
      }>(
        `SELECT id, status, late_minutes
         FROM staff_attendance
         WHERE user_id = $1 AND attendance_date = $2
         LIMIT 1`,
        [user.user_id, accrualDate]
      );
      const att = attRes.rows[0];
      if (!att) {
        skipped++;
        continue;
      }

      const effectivePolicy = await resolveEffectivePolicyForCalculation(
        pool,
        organizationId,
        user.branch_id,
        accrualDate
      );

      const baseSalary = parseFloat(config.monthly_salary ?? config.daily_rate ?? config.hourly_rate ?? '0');
      const divisor = effectivePolicy.monthly_working_days || MONTHLY_WORKING_DAYS;
      const shiftMinutes = effectivePolicy.standard_shift_minutes || DEFAULT_SHIFT_MINUTES;
      const graceThreshold = effectivePolicy.late_threshold_minutes ?? 20;
      const halfDayFactor = effectivePolicy.half_day_deduction_factor ?? 0.5;
      const actualLateMinutes = att.late_minutes ?? 0;

      const calc = computeDailyAccrualAmounts({
        salary_type: config.salary_type as 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE',
        base_salary: baseSalary,
        working_days_divisor: divisor,
        standard_shift_minutes: shiftMinutes,
        grace_threshold_minutes: graceThreshold,
        half_day_deduction_factor: halfDayFactor,
        attendance_status: att.status,
        actual_late_minutes: actualLateMinutes,
      });

      const created = await insertDailyPayrollAccrualIdempotent(pool, {
        id: uuidv4(),
        organization_id: organizationId,
        branch_id: user.branch_id,
        user_id: user.user_id,
        accrual_date: accrualDate,
        attendance_id: att.id,
        salary_config_id: config.id,
        policy_id: (effectivePolicy as { id?: string | null }).id ?? null,
        salary_type_snapshot: config.salary_type as 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE',
        base_salary_snapshot: baseSalary,
        working_days_divisor_snapshot: divisor,
        standard_shift_minutes_snapshot: shiftMinutes,
        grace_threshold_minutes_snapshot: graceThreshold,
        attendance_status_snapshot: att.status,
        actual_late_minutes: actualLateMinutes,
        deductible_late_minutes: calc.deductible_late_minutes,
        gross_daily_amount: calc.gross_daily_amount,
        late_deduction_amount: calc.late_deduction_amount,
        net_daily_amount: calc.net_daily_amount,
        status: calc.status,
        reversal_of_id: null,
        correction_note: null,
        created_by: triggeredBy,
        now_utc: nowUtc(),
      });

      if (created) inserted++;
      else skipped++;
    } catch (err) {
      console.error(`[hr.daily-accrual] Failed for user=${user.user_id} date=${accrualDate}:`, err);
      skipped++;
    }
  }

  return { processed, inserted, skipped };
}

/**
 * Background next-day runner: accrues yesterday's (Asia/Karachi) daily salaries
 * across all active organizations with per-organization failure isolation (F-D1-03).
 * Idempotent across retries and multiple server instances.
 */
export async function accruePreviousDaySalariesForAllOrgs(
  pool: Pool
): Promise<{ accrualDate: string; orgsProcessed: number; orgsFailed: number; totalInserted: number }> {
  const accrualDate = getYesterdayKarachiDate();
  const orgRes = await pool.query<{ id: string }>(`SELECT id FROM organizations`);
  let totalInserted = 0;
  let orgsFailed = 0;

  for (const org of orgRes.rows) {
    try {
      const res = await accrueDailySalariesForDate(pool, org.id, accrualDate, null);
      totalInserted += res.inserted;
    } catch (err) {
      orgsFailed++;
      console.error(`[hr.daily-accrual] Org isolation failure org=${org.id} date=${accrualDate}:`, err);
    }
  }

  return { accrualDate, orgsProcessed: orgRes.rows.length, orgsFailed, totalInserted };
}

/**
 * Immutable correction/reversal: marks an existing ACCRUED row REVERSED and
 * optionally inserts a replacement ACCRUED row referencing `reversal_of_id`.
 */
export async function reverseDailySalaryAccrual(
  pool: Pool,
  accrualId: string,
  organizationId: string,
  correctionNote: string,
  performedBy: string
): Promise<StaffDailyPayrollAccrualRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const reversed = await reverseDailyAccrual(client, accrualId, organizationId, correctionNote, nowUtc());
    await client.query('COMMIT');
    return reversed;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getDailyAccrualsForOrg(
  pool: Pool,
  params: {
    organization_id: string;
    branch_id?: string | null;
    user_id?: string | null;
    start_date?: string | null;
    end_date?: string | null;
    limit?: number;
    offset?: number;
  }
): Promise<StaffDailyPayrollAccrualRow[]> {
  return listDailyAccruals(pool, params);
}

// ─── Phase D-2B: Staff/Cashier Self-Service HR Summary ───────────────────────

export interface SelfHrSummaryResult {
  date_range: { start_date: string; end_date: string };
  profile: {
    user_id: string;
    username: string;
    full_name: string;
    role: string;
    branch_id: string | null;
    branch_name: string | null;
  } | null;
  salary_config: {
    salary_type: string;
    monthly_salary: string | null;
    daily_rate: string | null;
    hourly_rate: string | null;
    commission_percentage: string | null;
    effective_from: string;
  } | null;
  attendance_summary: {
    present_days: number;
    absent_days: number;
    late_days: number;
    leave_days: number;
    half_days: number;
    weekly_off_days: number;
  };
  attendance_records: Array<{
    id: string;
    attendance_date: string;
    first_login_at: string | null;
    checked_out_at: string | null;
    status: string;
    late_minutes: number;
    worked_minutes: number | null;
  }>;
  daily_accruals: StaffDailyPayrollAccrualRow[];
  running_net_accrued: number;
  today_attendance?: {
    id: string;
    attendance_date: string;
    check_in_at: string | null;
    check_out_at: string | null;
    worked_minutes: number | null;
    status: string;
    late_minutes: number;
    late_threshold_minutes: number;
    can_check_out: boolean;
  } | null;
}

/**
 * Strictly server-side self-service HR summary for `authenticatedUserId`.
 * Never exposes password/login hashes, internal flags, or any other employee's records.
 */
export async function getSelfHrSummary(
  pool: Pool,
  params: {
    user_id: string;
    organization_id: string;
    start_date: string;
    end_date: string;
    limit: number;
    offset: number;
  }
): Promise<SelfHrSummaryResult> {
  const { user_id, organization_id, start_date, end_date, limit, offset } = params;

  const profileRes = await pool.query<{
    user_id: string;
    username: string;
    full_name: string;
    role: string;
    branch_id: string | null;
    branch_name: string | null;
  }>(
    `SELECT u.id AS user_id, u.username, u.name AS full_name, u.role, u.branch_id, b.name AS branch_name
     FROM users u
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE u.id = $1
       AND (b.organization_id = $2 OR u.branch_id IS NULL)
     LIMIT 1`,
    [user_id, organization_id]
  );

  const salaryCfg = await getActiveSalaryConfig(pool, user_id);
  const safeSalaryConfig = salaryCfg
    ? {
        salary_type: salaryCfg.salary_type,
        monthly_salary: salaryCfg.monthly_salary,
        daily_rate: salaryCfg.daily_rate,
        hourly_rate: salaryCfg.hourly_rate,
        commission_percentage: (salaryCfg as { commission_percentage?: string | null }).commission_percentage ?? null,
        effective_from: salaryCfg.effective_from,
      }
    : null;

  const attSummaryRes = await pool.query<{
    present_days: string;
    absent_days: string;
    late_days: string;
    leave_days: string;
    half_days: string;
    weekly_off_days: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('PRESENT', 'LATE')) AS present_days,
       COUNT(*) FILTER (WHERE status = 'ABSENT')             AS absent_days,
       COUNT(*) FILTER (WHERE status = 'LATE')               AS late_days,
       COUNT(*) FILTER (WHERE status = 'LEAVE')              AS leave_days,
       COUNT(*) FILTER (WHERE status = 'HALF_DAY')           AS half_days,
       COUNT(*) FILTER (WHERE status = 'WEEKLY_OFF')         AS weekly_off_days
     FROM staff_attendance
     WHERE user_id = $1
       AND organization_id = $2
       AND attendance_date >= $3
       AND attendance_date <= $4`,
    [user_id, organization_id, start_date, end_date]
  );
  const sRow = attSummaryRes.rows[0];

  const attRowsRes = await pool.query<{
    id: string;
    attendance_date: string;
    first_login_at: string | null;
    checked_out_at: string | null;
    status: string;
    late_minutes: number;
    worked_minutes: number | null;
  }>(
    `SELECT id, attendance_date, first_login_at, checked_out_at, status,
            COALESCE(late_minutes, 0) AS late_minutes, worked_minutes
     FROM staff_attendance
     WHERE user_id = $1
       AND organization_id = $2
       AND attendance_date >= $3
       AND attendance_date <= $4
     ORDER BY attendance_date DESC, id ASC
     LIMIT $5 OFFSET $6`,
    [user_id, organization_id, start_date, end_date, limit, offset]
  );

  const dailyAccruals = await listDailyAccruals(pool, {
    organization_id,
    user_id,
    start_date,
    end_date,
    limit,
    offset,
  });

  const periodSummary = await getDailyAccrualSummaryForPeriod(pool, user_id, start_date, end_date);

  const todayKarachi = getKarachiDate();
  const todayRow = await getTodayAttendanceForUser(pool, user_id, organization_id, todayKarachi);
  const isWorkingToday =
    todayRow !== null &&
    !['ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'OFF'].includes(String(todayRow.status));
  const today_attendance = todayRow
    ? {
        id: todayRow.id,
        attendance_date: todayRow.attendance_date,
        check_in_at: isWorkingToday ? todayRow.first_login_at : null,
        check_out_at: todayRow.checked_out_at ?? null,
        worked_minutes: todayRow.worked_minutes ?? null,
        status: todayRow.status,
        late_minutes: todayRow.late_minutes ?? 0,
        late_threshold_minutes: todayRow.late_threshold_minutes_snap ?? DEFAULT_LATE_THRESHOLD_MINUTES,
        can_check_out: isWorkingToday && Boolean(todayRow.first_login_at) && !todayRow.checked_out_at,
      }
    : null;

  return {
    date_range: { start_date, end_date },
    profile: profileRes.rows[0] ?? null,
    salary_config: safeSalaryConfig,
    attendance_summary: {
      present_days: parseInt(sRow?.present_days ?? '0', 10),
      absent_days: parseInt(sRow?.absent_days ?? '0', 10),
      late_days: parseInt(sRow?.late_days ?? '0', 10),
      leave_days: parseInt(sRow?.leave_days ?? '0', 10),
      half_days: parseInt(sRow?.half_days ?? '0', 10),
      weekly_off_days: parseInt(sRow?.weekly_off_days ?? '0', 10),
    },
    attendance_records: attRowsRes.rows,
    daily_accruals: dailyAccruals,
    running_net_accrued: Math.round(periodSummary.total_net_daily * 100) / 100,
    today_attendance,
  };
}
