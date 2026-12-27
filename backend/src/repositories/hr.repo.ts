/**
 * HR Repository — PostgreSQL data access for HR & Payroll domain.
 *
 * All queries reference the tables created in migration 042_hr_payroll_foundation.sql.
 * This file is the single SQL authority for the HR domain; no SQL lives in routes or service.
 *
 * Monetary type: NUMERIC(12,2) — stored as string from pg, parsed to number in service.
 * IDs: UUID v4 strings, 36 chars.
 * Timestamps: ISO 8601 UTC strings (TEXT columns in DB).
 */

import { Pool, PoolClient } from 'pg';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface StaffSalaryConfigRow {
  id: string;
  user_id: string;
  organization_id: string;
  salary_type: 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE';
  commission_percentage: string | null;
  monthly_salary: string | null;
  daily_rate: string | null;
  hourly_rate: string | null;
  overtime_multiplier: string;
  effective_from: string;
  effective_to: string | null;
  configured_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShiftTemplateRow {
  id: string;
  organization_id: string;
  name: string;
  shift_start_time: string;
  shift_end_time: string;
  shift_duration_minutes: number;
  break_duration_minutes: number;
  late_threshold_minutes: number;
  working_days_json: string;
  is_active: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface StaffAttendanceRow {
  id: string;
  user_id: string;
  organization_id: string;
  attendance_date: string;
  first_login_at: string;
  checked_out_at: string | null;
  shift_start_time_snapshot: string | null;
  shift_duration_minutes_snap: number | null;
  late_threshold_minutes_snap: number | null;
  break_duration_minutes_snap: number;
  status: string;
  late_minutes: number;
  worked_minutes: number | null;
  approved_overtime_minutes: number | null;
  source: string;
  recorded_by: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface PayrollPeriodRow {
  id: string;
  organization_id: string;
  label: string;
  period_start: string;
  period_end: string;
  /** Added by migration 043 — may be NULL for rows created before the migration */
  period_month: number | null;
  /** Added by migration 043 — may be NULL for rows created before the migration */
  period_year: number | null;
  status: string;
  late_reset_policy: string;
  created_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SalaryRecordRow {
  id: string;
  payroll_period_id: string;
  user_id: string;
  organization_id: string;
  salary_config_id: string | null;
  salary_type_snapshot: string;
  base_salary_snapshot: string;
  total_working_days: number;
  present_days: number;
  absent_days: number;
  late_count: number;
  late_absence_equivalents: number;
  absence_deduction: string;
  overtime_minutes: number;
  overtime_amount: string;
  bonus_amount: string;
  advance_recovery_amount: string;
  manual_adjustment_amount: string;
  manual_adjustment_note: string | null;
  gross_salary: string;
  total_deductions: string;
  net_payable: string;
  total_paid: string;
  remaining_payable: string;
  status: string;
  approved_by: string | null;
  approved_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface StaffAdvanceRow {
  id: string;
  user_id: string;
  organization_id: string;
  requested_amount: string;
  disbursed_amount: string | null;
  reason: string;
  status: string;
  requested_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  disbursed_by: string | null;
  disbursed_at: string | null;
  cash_movement_id: string | null;
  outstanding_balance: string;
  requested_date: string | null;
  disbursement_method: string | null;
  created_at: string;
  updated_at: string;
}

export interface StaffAdvanceTransactionRow {
  id: string;
  advance_id: string;
  user_id: string;
  organization_id: string;
  transaction_type: string;
  amount: string;
  balance_after: string;
  salary_record_id: string | null;
  cash_movement_id: string | null;
  reversal_of: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
}

// ─── Attendance ───────────────────────────────────────────────────────────────

/**
 * Record first-login attendance for today (Asia/Karachi date).
 * Uses INSERT ... ON CONFLICT DO NOTHING for idempotency.
 * Returns the inserted row, or null if already exists for today.
 */
export async function recordLoginAttendance(
  pool: Pool,
  params: {
    id: string;
    user_id: string;
    organization_id: string;
    attendance_date: string;      // YYYY-MM-DD in Asia/Karachi
    first_login_at: string;       // ISO 8601 UTC
    shift_start_time_snapshot: string | null;
    late_threshold_minutes_snap: number;
    break_duration_minutes_snap: number;
    status: 'PRESENT' | 'LATE';
    late_minutes: number;
    now_utc: string;
  }
): Promise<StaffAttendanceRow | null> {
  const result = await pool.query<StaffAttendanceRow>(
    `INSERT INTO staff_attendance (
       id, user_id, organization_id, attendance_date, first_login_at,
       shift_start_time_snapshot, late_threshold_minutes_snap, break_duration_minutes_snap,
       status, late_minutes, source, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'LOGIN',$11,$11)
     ON CONFLICT (user_id, attendance_date) DO NOTHING
     RETURNING *`,
    [
      params.id,
      params.user_id,
      params.organization_id,
      params.attendance_date,
      params.first_login_at,
      params.shift_start_time_snapshot,
      params.late_threshold_minutes_snap,
      params.break_duration_minutes_snap,
      params.status,
      params.late_minutes,
      params.now_utc,
    ]
  );
  return result.rows[0] ?? null;
}

/**
 * Fetch today's attendance row for a specific user in an organization.
 */
export async function getTodayAttendanceForUser(
  pool: Pool,
  user_id: string,
  organization_id: string,
  attendance_date: string
): Promise<StaffAttendanceRow | null> {
  const result = await pool.query<StaffAttendanceRow>(
    `SELECT *
     FROM staff_attendance
     WHERE user_id = $1
       AND organization_id = $2
       AND attendance_date = $3
     LIMIT 1`,
    [user_id, organization_id, attendance_date]
  );
  return result.rows[0] ?? null;
}

/**
 * Atomically record self-service daily check-out for a user.
 * Only updates if checked_out_at IS NULL (prevents double check-out).
 */
export async function recordSelfCheckOutRow(
  pool: Pool,
  params: {
    user_id: string;
    organization_id: string;
    attendance_date: string;
    checked_out_at: string;
    worked_minutes: number;
    notes: string | null;
    now_utc: string;
  }
): Promise<StaffAttendanceRow | null> {
  const result = await pool.query<StaffAttendanceRow>(
    `UPDATE staff_attendance
     SET checked_out_at = $4,
         worked_minutes = $5,
         notes = CASE
           WHEN $6::text IS NULL OR TRIM($6::text) = '' THEN notes
           WHEN notes IS NULL OR TRIM(notes) = '' THEN $6::text
           ELSE notes || ' | Check-out: ' || $6::text
         END,
         updated_at = $7
     WHERE user_id = $1
       AND organization_id = $2
       AND attendance_date = $3
       AND checked_out_at IS NULL
     RETURNING *`,
    [
      params.user_id,
      params.organization_id,
      params.attendance_date,
      params.checked_out_at,
      params.worked_minutes,
      params.notes,
      params.now_utc,
    ]
  );
  return result.rows[0] ?? null;
}

/**
 * Get the default active shift template for an organization (used as fallback
 * when a user has no individual shift assignment).
 */
export async function getDefaultOrgShiftTemplate(
  pool: Pool,
  organization_id: string
): Promise<ShiftTemplateRow | null> {
  const result = await pool.query<ShiftTemplateRow>(
    `SELECT * FROM staff_shift_templates
     WHERE organization_id = $1 AND is_active = 1
     ORDER BY created_at ASC
     LIMIT 1`,
    [organization_id]
  );
  return result.rows[0] ?? null;
}

/**
 * Get attendance records for a user in a given month.
 */
export async function getAttendanceForUserMonth(
  pool: Pool,
  user_id: string,
  year: number,
  month: number,
  organization_id?: string
): Promise<StaffAttendanceRow[]> {
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const endDate = `${year}-${String(month).padStart(2, '0')}-31`;
  const whereOrg = organization_id ? ' AND organization_id = $4' : '';
  const params: unknown[] = [user_id, startDate, endDate];
  if (organization_id) params.push(organization_id);

  const result = await pool.query<StaffAttendanceRow>(
    `SELECT *,
            CASE
              WHEN status IN ('ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'OFF')
                   AND first_login_at = (attendance_date || 'T00:00:00Z')
                   AND checked_out_at IS NULL
                   AND worked_minutes IS NULL
              THEN NULL
              ELSE first_login_at
            END                           AS check_in_at,
            checked_out_at               AS check_out_at,
            shift_duration_minutes_snap  AS shift_duration_minutes
     FROM staff_attendance
     WHERE user_id = $1
       AND attendance_date >= $2
       AND attendance_date <= $3${whereOrg}
     ORDER BY attendance_date ASC`,
    params
  );
  return result.rows;
}

/**
 * Get attendance summary (counts) for a user in a given period.
 */
export async function getAttendanceSummary(
  pool: Pool,
  user_id: string,
  period_start: string,
  period_end: string
): Promise<{
  total_days: number;
  present_days: number;
  absent_days: number;
  half_day_count: number;
  leave_days: number;
  late_count: number;
  approved_overtime_minutes: number;
}> {
  const result = await pool.query<{
    present_days: string;
    absent_days: string;
    half_day_count: string;
    leave_days: string;
    late_count: string;
    total_days: string;
    approved_overtime_minutes: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('PRESENT','LATE')) AS present_days,
       COUNT(*) FILTER (WHERE status = 'ABSENT') AS absent_days,
       COUNT(*) FILTER (WHERE status = 'HALF_DAY') AS half_day_count,
       COUNT(*) FILTER (WHERE status = 'LEAVE') AS leave_days,
       COUNT(*) FILTER (WHERE status = 'LATE') AS late_count,
       COUNT(*) AS total_days,
       COALESCE(SUM(approved_overtime_minutes) FILTER (WHERE approved_overtime_minutes IS NOT NULL AND approved_overtime_minutes > 0), 0) AS approved_overtime_minutes
     FROM staff_attendance
     WHERE user_id = $1
       AND attendance_date >= $2
       AND attendance_date <= $3`,
    [user_id, period_start, period_end]
  );
  const row = result.rows[0];
  return {
    total_days: parseInt(row?.total_days ?? '0', 10),
    present_days: parseInt(row?.present_days ?? '0', 10),
    absent_days: parseInt(row?.absent_days ?? '0', 10),
    half_day_count: parseInt(row?.half_day_count ?? '0', 10),
    leave_days: parseInt(row?.leave_days ?? '0', 10),
    late_count: parseInt(row?.late_count ?? '0', 10),
    approved_overtime_minutes: parseInt(row?.approved_overtime_minutes ?? '0', 10),
  };
}

// ─── Salary Config ────────────────────────────────────────────────────────────


function normalizeSalaryConfigRow(row: StaffSalaryConfigRow): StaffSalaryConfigRow {
  return {
    ...row,
    monthly_salary: row.monthly_salary !== null && row.monthly_salary !== undefined ? Number(row.monthly_salary) as any : null,
    daily_rate: row.daily_rate !== null && row.daily_rate !== undefined ? Number(row.daily_rate) as any : null,
    hourly_rate: row.hourly_rate !== null && row.hourly_rate !== undefined ? Number(row.hourly_rate) as any : null,
    overtime_multiplier: row.overtime_multiplier !== null && row.overtime_multiplier !== undefined ? Number(row.overtime_multiplier) as any : (1.5 as any),
    commission_percentage: row.commission_percentage !== null && row.commission_percentage !== undefined ? Number(row.commission_percentage) as any : null,
  };
}

/**
 * Get active (open-ended) salary config for a user.
 */
export async function getActiveSalaryConfig(
  pool: Pool,
  user_id: string
): Promise<StaffSalaryConfigRow | null> {
  const result = await pool.query<StaffSalaryConfigRow>(
    `SELECT * FROM staff_salary_configs
     WHERE user_id = $1 AND effective_to IS NULL
     LIMIT 1`,
    [user_id]
  );
  return result.rows[0] ? normalizeSalaryConfigRow(result.rows[0]) : null;
}

/**
 * Get salary config history for a user (all versions, newest first).
 */
export async function getSalaryConfigHistory(
  pool: Pool,
  user_id: string
): Promise<StaffSalaryConfigRow[]> {
  const result = await pool.query<StaffSalaryConfigRow>(
    `SELECT * FROM staff_salary_configs
     WHERE user_id = $1
     ORDER BY effective_from DESC`,
    [user_id]
  );
  return result.rows.map(normalizeSalaryConfigRow);
}

/**
 * Close the current active salary config (set effective_to = today) and
 * insert a new one — all in one transaction.
 */
export async function setSalaryConfig(
  client: PoolClient,
  params: {
    new_id: string;
    user_id: string;
    organization_id: string;
    salary_type: 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE';
    monthly_salary: number | null;
    daily_rate: number | null;
    hourly_rate: number | null;
    overtime_multiplier: number;
    commission_percentage: number | null;
    effective_from: string;   // YYYY-MM-DD
    configured_by: string;
    now_utc: string;
  }
): Promise<StaffSalaryConfigRow> {
  // Verify configured_by exists in users to avoid FK constraint error
  let safeConfiguredBy: string | null = params.configured_by || null;
  if (safeConfiguredBy) {
    const userCheck = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE id = $1 LIMIT 1`,
      [safeConfiguredBy]
    );
    if (!userCheck.rows[0]) {
      safeConfiguredBy = null;
    }
  }

  // For MONTHLY and COMMISSION_PERCENTAGE, coerce null/undefined monthly_salary to 0 to satisfy
  // chk_salary_rate_present (042 form requires monthly_salary/daily_rate/hourly_rate to be non-null).
  // For COMMISSION_PERCENTAGE, monthly_salary acts as the optional guaranteed base retainer (default 0).
  const safeMonthlySalary =
    params.salary_type === 'COMMISSION_PERCENTAGE'
      ? (params.monthly_salary ?? 0)
      : (params.salary_type === 'MONTHLY' ? (params.monthly_salary ?? 0) : params.monthly_salary);

  // For COMMISSION_PERCENTAGE, commission_percentage is required (must not be null/undefined).
  // Callers must validate this before invoking setSalaryConfig.
  if (params.salary_type === 'COMMISSION_PERCENTAGE' && (params.commission_percentage === null || params.commission_percentage === undefined)) {
    throw new Error('commission_percentage is required when salary_type is COMMISSION_PERCENTAGE');
  }
  const safeCommissionPercentage = params.commission_percentage;

  // Close previous active config (set effective_to = day before effective_from)
  await client.query(
    `UPDATE staff_salary_configs
     SET effective_to = ($1::date - INTERVAL '1 day')::text, updated_at = $2
     WHERE user_id = $3 AND effective_to IS NULL`,
    [params.effective_from, params.now_utc, params.user_id]
  );

  const result = await client.query<StaffSalaryConfigRow>(
    `INSERT INTO staff_salary_configs (
       id, user_id, organization_id, salary_type,
       monthly_salary, daily_rate, hourly_rate, overtime_multiplier,
       commission_percentage,
       effective_from, effective_to, configured_by, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,$12,$12)
     RETURNING *`,
    [
      params.new_id,
      params.user_id,
      params.organization_id,
      params.salary_type,
      safeMonthlySalary,
      params.daily_rate,
      params.hourly_rate,
      params.overtime_multiplier,
      safeCommissionPercentage,
      params.effective_from,
      safeConfiguredBy,
      params.now_utc,
    ]
  );
  return normalizeSalaryConfigRow(result.rows[0]);
}

// ─── Shift Templates ──────────────────────────────────────────────────────────

export async function listShiftTemplates(
  pool: Pool,
  organization_id: string
): Promise<ShiftTemplateRow[]> {
  const result = await pool.query<ShiftTemplateRow>(
    `SELECT * FROM staff_shift_templates
     WHERE organization_id = $1 AND is_active = 1
     ORDER BY name ASC`,
    [organization_id]
  );
  return result.rows;
}

export async function createShiftTemplate(
  pool: Pool,
  params: {
    id: string;
    organization_id: string;
    name: string;
    shift_start_time: string;
    shift_end_time: string;
    shift_duration_minutes: number;
    break_duration_minutes: number;
    late_threshold_minutes: number;
    working_days_json: string;
    created_by: string;
    now_utc: string;
  }
): Promise<ShiftTemplateRow> {
  const result = await pool.query<ShiftTemplateRow>(
    `INSERT INTO staff_shift_templates (
       id, organization_id, name, shift_start_time, shift_end_time,
       shift_duration_minutes, break_duration_minutes, late_threshold_minutes,
       working_days_json, is_active, created_by, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,$11)
     RETURNING *`,
    [
      params.id,
      params.organization_id,
      params.name,
      params.shift_start_time,
      params.shift_end_time,
      params.shift_duration_minutes,
      params.break_duration_minutes,
      params.late_threshold_minutes,
      params.working_days_json,
      params.created_by,
      params.now_utc,
    ]
  );
  return result.rows[0];
}

/**
 * Get the active shift template for a user on a given date.
 * Returns null if no shift assignment exists.
 */
export async function getActiveShiftForUser(
  pool: Pool,
  user_id: string,
  date: string
): Promise<ShiftTemplateRow | null> {
  const result = await pool.query<ShiftTemplateRow>(
    `SELECT t.* FROM staff_shift_templates t
     INNER JOIN staff_shift_assignments a ON a.shift_template_id = t.id
     WHERE a.user_id = $1
       AND a.effective_from <= $2
       AND (a.effective_to IS NULL OR a.effective_to >= $2)
     LIMIT 1`,
    [user_id, date]
  );
  return result.rows[0] ?? null;
}

// ─── Payroll Periods ──────────────────────────────────────────────────────────

export async function createPayrollPeriod(
  pool: Pool,
  params: {
    id: string;
    organization_id: string;
    label: string;
    period_start: string;
    period_end: string;
    late_reset_policy: string;
    created_by: string;
    now_utc: string;
  }
): Promise<PayrollPeriodRow> {
  const result = await pool.query<PayrollPeriodRow>(
    `INSERT INTO payroll_periods (
       id, organization_id, label, period_start, period_end,
       status, late_reset_policy, created_by, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,'DRAFT',$6,$7,$8,$8)
     RETURNING *`,
    [
      params.id,
      params.organization_id,
      params.label,
      params.period_start,
      params.period_end,
      params.late_reset_policy,
      params.created_by,
      params.now_utc,
    ]
  );
  return result.rows[0];
}

export async function listPayrollPeriods(
  pool: Pool,
  organization_id: string
): Promise<PayrollPeriodRow[]> {
  const result = await pool.query<PayrollPeriodRow>(
    `SELECT * FROM payroll_periods
     WHERE organization_id = $1
     ORDER BY period_start DESC`,
    [organization_id]
  );
  return result.rows;
}

export async function getPayrollPeriodById(
  pool: Pool,
  id: string
): Promise<PayrollPeriodRow | null> {
  const result = await pool.query<PayrollPeriodRow>(
    `SELECT * FROM payroll_periods WHERE id = $1 LIMIT 1`,
    [id]
  );
  return result.rows[0] ?? null;
}

export async function approvePayrollPeriod(
  pool: Pool,
  id: string,
  approved_by: string,
  now_utc: string
): Promise<PayrollPeriodRow | null> {
  const result = await pool.query<PayrollPeriodRow>(
    `UPDATE payroll_periods
     SET status = 'APPROVED', approved_by = $2, approved_at = $3, updated_at = $3
     WHERE id = $1 AND status = 'DRAFT'
     RETURNING *`,
    [id, approved_by, now_utc]
  );
  return result.rows[0] ?? null;
}

// ─── Salary Records ───────────────────────────────────────────────────────────

export async function upsertSalaryRecord(
  client: PoolClient,
  params: {
    id: string;
    payroll_period_id: string;
    user_id: string;
    organization_id: string;
    salary_config_id: string | null;
    salary_type_snapshot: string;
    base_salary_snapshot: number;
    total_working_days: number;
    present_days: number;
    absent_days: number;
    late_count: number;
    late_absence_equivalents: number;
    absence_deduction: number;
    overtime_minutes: number;
    overtime_amount: number;
    bonus_amount: number;
    advance_recovery_amount: number;
    manual_adjustment_amount: number;
    manual_adjustment_note: string | null;
    gross_salary: number;
    total_deductions: number;
    net_payable: number;
    created_by: string;
    now_utc: string;
  }
): Promise<SalaryRecordRow> {
  const result = await client.query<SalaryRecordRow>(
    `INSERT INTO salary_records (
       id, payroll_period_id, user_id, organization_id, salary_config_id,
       salary_type_snapshot, base_salary_snapshot,
       total_working_days, present_days, absent_days, late_count, late_absence_equivalents,
       absence_deduction, overtime_minutes, overtime_amount,
       bonus_amount, advance_recovery_amount,
       manual_adjustment_amount, manual_adjustment_note,
       gross_salary, total_deductions, net_payable,
       total_paid, remaining_payable, status,
       created_by, created_at, updated_at
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
       $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
       0,$22,'DRAFT',$23,$24,$24
     )
     ON CONFLICT (payroll_period_id, user_id) DO UPDATE SET
       salary_type_snapshot   = EXCLUDED.salary_type_snapshot,
       base_salary_snapshot   = EXCLUDED.base_salary_snapshot,
       total_working_days     = EXCLUDED.total_working_days,
       present_days           = EXCLUDED.present_days,
       absent_days            = EXCLUDED.absent_days,
       late_count             = EXCLUDED.late_count,
       late_absence_equivalents = EXCLUDED.late_absence_equivalents,
       absence_deduction      = EXCLUDED.absence_deduction,
       overtime_minutes       = EXCLUDED.overtime_minutes,
       overtime_amount        = EXCLUDED.overtime_amount,
       bonus_amount           = EXCLUDED.bonus_amount,
       advance_recovery_amount = EXCLUDED.advance_recovery_amount,
       manual_adjustment_amount = EXCLUDED.manual_adjustment_amount,
       manual_adjustment_note = EXCLUDED.manual_adjustment_note,
       gross_salary           = EXCLUDED.gross_salary,
       total_deductions       = EXCLUDED.total_deductions,
       net_payable            = EXCLUDED.net_payable,
       remaining_payable      = EXCLUDED.net_payable,
       updated_at             = EXCLUDED.updated_at
     WHERE salary_records.status = 'DRAFT'
     RETURNING *`,
    [
      params.id,
      params.payroll_period_id,
      params.user_id,
      params.organization_id,
      params.salary_config_id,
      params.salary_type_snapshot,
      params.base_salary_snapshot,
      params.total_working_days,
      params.present_days,
      params.absent_days,
      params.late_count,
      params.late_absence_equivalents,
      params.absence_deduction,
      params.overtime_minutes,
      params.overtime_amount,
      params.bonus_amount,
      params.advance_recovery_amount,
      params.manual_adjustment_amount,
      params.manual_adjustment_note,
      params.gross_salary,
      params.total_deductions,
      params.net_payable,
      params.created_by,
      params.now_utc,
    ]
  );
  return result.rows[0];
}

export async function getSalaryRecordsByPeriod(
  pool: Pool,
  payroll_period_id: string,
  organization_id?: string,
  branch_id?: string | null
): Promise<SalaryRecordRow[]> {
  const conditions: string[] = ['sr.payroll_period_id = $1'];
  const params: unknown[] = [payroll_period_id];

  if (organization_id) {
    params.push(organization_id);
    conditions.push(`sr.organization_id = $${params.length}`);
  }
  if (branch_id) {
    params.push(branch_id);
    conditions.push(`u.branch_id = $${params.length}`);
  }

  const result = await pool.query<SalaryRecordRow>(
    `SELECT
       sr.*,
       sr.payroll_period_id              AS period_id,
       u.name                            AS full_name,
       u.username                        AS username,
       u.branch_id,
       b.name                            AS branch_name,
       sr.salary_type_snapshot           AS salary_type,
       sr.base_salary_snapshot           AS base_salary,
       sr.advance_recovery_amount        AS advance_deduction,
       sr.manual_adjustment_amount       AS manual_adjustment,
       sr.manual_adjustment_note         AS adjustment_note,
       sr.gross_salary                   AS gross_payable,
       sr.total_paid                     AS paid_amount,
       sr.remaining_payable              AS remaining_amount
     FROM salary_records sr
     JOIN users u ON u.id = sr.user_id
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.name ASC`,
    params
  );
  return result.rows;
}

/**
 * Lock the salary record for payment processing.
 * Uses SELECT ... FOR UPDATE to prevent concurrent modifications.
 */
export async function lockSalaryRecordForPayment(
  client: PoolClient,
  id: string
): Promise<SalaryRecordRow | null> {
  const result = await client.query<SalaryRecordRow>(
    `SELECT * FROM salary_records WHERE id = $1 FOR UPDATE`,
    [id]
  );
  return result.rows[0] ?? null;
}

export async function updateSalaryRecordPayment(
  client: PoolClient,
  id: string,
  payment_amount: number,
  now_utc: string
): Promise<SalaryRecordRow | null> {
  const result = await client.query<SalaryRecordRow>(
    `UPDATE salary_records SET
       total_paid         = total_paid + $2,
       remaining_payable  = remaining_payable - $2,
       status = CASE
         WHEN (remaining_payable - $2) <= 0 THEN 'PAID'
         ELSE 'PARTIALLY_PAID'
       END,
       updated_at = $3
     WHERE id = $1
     RETURNING *`,
    [id, payment_amount, now_utc]
  );
  return result.rows[0] ?? null;
}

// ─── Staff Advances ───────────────────────────────────────────────────────────

export async function createAdvanceRequest(
  pool: Pool,
  params: {
    id: string;
    user_id: string;
    organization_id: string;
    requested_amount: number;
    reason: string;
    requested_by: string;
    requested_date: string | null;
    now_utc: string;
  }
): Promise<StaffAdvanceRow> {
  const result = await pool.query<StaffAdvanceRow>(
    `INSERT INTO staff_advances (
       id, user_id, organization_id, requested_amount, reason,
       status, requested_by, outstanding_balance,
       requested_date, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,'PENDING',$6,0,$7,$8,$8)
     RETURNING *`,
    [
      params.id,
      params.user_id,
      params.organization_id,
      params.requested_amount,
      params.reason,
      params.requested_by,
      params.requested_date ?? params.now_utc.slice(0, 10),
      params.now_utc,
    ]
  );
  return result.rows[0];
}

export async function getAdvancesForUser(
  pool: Pool,
  user_id: string,
  organization_id: string
): Promise<StaffAdvanceRow[]> {
  const result = await pool.query<StaffAdvanceRow>(
    `SELECT *,
            requested_amount                              AS amount,
            outstanding_balance                           AS outstanding_amount,
            COALESCE(disbursed_amount, '0') ::numeric
              - outstanding_balance::numeric              AS recovered_amount
     FROM staff_advances
     WHERE user_id = $1 AND organization_id = $2
     ORDER BY created_at DESC`,
    [user_id, organization_id]
  );
  return result.rows;
}

export interface OrgAdvanceRow extends StaffAdvanceRow {
  user_name: string;
  username: string;
  user_role: string;
  branch_id: string | null;
  branch_name: string | null;
}

/**
 * List advances across the organization (or filtered to a specific branch / status).
 * Joins users and branches so the UI can display employee name, role, and branch.
 */
export async function listAdvancesForOrg(
  pool: Pool,
  params: {
    organization_id: string;
    branch_id?: string | null;
    status?: string | null;
  }
): Promise<OrgAdvanceRow[]> {
  const conditions: string[] = ['sa.organization_id = $1'];
  const values: unknown[] = [params.organization_id];

  if (params.branch_id) {
    values.push(params.branch_id);
    conditions.push(`u.branch_id = $${values.length}`);
  }
  if (params.status) {
    values.push(params.status);
    conditions.push(`sa.status = $${values.length}`);
  }

  const result = await pool.query<OrgAdvanceRow>(
    `SELECT sa.*,
            sa.requested_amount                           AS amount,
            sa.outstanding_balance                        AS outstanding_amount,
            COALESCE(sa.disbursed_amount, '0')::numeric
              - sa.outstanding_balance::numeric           AS recovered_amount,
            u.name                                        AS user_name,
            u.username                                    AS username,
            u.role                                        AS user_role,
            u.branch_id                                   AS branch_id,
            b.name                                        AS branch_name
     FROM staff_advances sa
     INNER JOIN users u ON u.id = sa.user_id
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY sa.created_at DESC`,
    values
  );
  return result.rows;
}

export async function getActiveOutstandingAdvances(
  pool: Pool,
  user_id: string
): Promise<StaffAdvanceRow[]> {
  const result = await pool.query<StaffAdvanceRow>(
    `SELECT * FROM staff_advances
     WHERE user_id = $1
       AND status IN ('DISBURSED')
       AND outstanding_balance > 0
     ORDER BY created_at ASC`,
    [user_id]
  );
  return result.rows;
}

export async function approveAdvance(
  pool: Pool,
  id: string,
  approved_by: string,
  now_utc: string
): Promise<StaffAdvanceRow | null> {
  const result = await pool.query<StaffAdvanceRow>(
    `UPDATE staff_advances
     SET status = 'APPROVED', approved_by = $2, approved_at = $3, updated_at = $3
     WHERE id = $1 AND status = 'PENDING'
     RETURNING *`,
    [id, approved_by, now_utc]
  );
  return result.rows[0] ?? null;
}

export async function disburseAdvance(
  client: PoolClient,
  id: string,
  disbursed_amount: number,
  disbursed_by: string,
  cash_movement_id: string | null,
  now_utc: string
): Promise<StaffAdvanceRow | null> {
  const result = await client.query<StaffAdvanceRow>(
    `UPDATE staff_advances
     SET status = 'DISBURSED',
         disbursed_amount = $2,
         outstanding_balance = $2,
         disbursed_by = $3,
         disbursed_at = $4,
         cash_movement_id = $5,
         updated_at = $4
     WHERE id = $1 AND status = 'APPROVED'
     RETURNING *`,
    [id, disbursed_amount, disbursed_by, now_utc, cash_movement_id]
  );
  return result.rows[0] ?? null;
}

export async function recordAdvanceTransaction(
  client: PoolClient,
  params: {
    id: string;
    advance_id: string;
    user_id: string;
    organization_id: string;
    transaction_type: string;
    amount: number;
    balance_after: number;
    salary_record_id: string | null;
    cash_movement_id: string | null;
    reversal_of: string | null;
    notes: string | null;
    created_by: string;
    now_utc: string;
  }
): Promise<StaffAdvanceTransactionRow> {
  const result = await client.query<StaffAdvanceTransactionRow>(
    `INSERT INTO staff_advance_transactions (
       id, advance_id, user_id, organization_id,
       transaction_type, amount, balance_after,
       salary_record_id, cash_movement_id, reversal_of,
       notes, created_by, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING *`,
    [
      params.id,
      params.advance_id,
      params.user_id,
      params.organization_id,
      params.transaction_type,
      params.amount,
      params.balance_after,
      params.salary_record_id,
      params.cash_movement_id,
      params.reversal_of,
      params.notes,
      params.created_by,
      params.now_utc,
    ]
  );
  return result.rows[0];
}

export async function updateAdvanceBalance(
  client: PoolClient,
  id: string,
  new_balance: number,
  now_utc: string
): Promise<void> {
  await client.query(
    `UPDATE staff_advances
     SET outstanding_balance = $2,
         status = CASE WHEN $2 <= 0 THEN 'FULLY_RECOVERED' ELSE status END,
         updated_at = $3
     WHERE id = $1`,
    [id, new_balance, now_utc]
  );
}

// ─── Users for HR ─────────────────────────────────────────────────────────────

/**
 * List active users belonging to an organization.
 * Uses branch→organization join since users don't have direct org FK.
 */
export interface OrgActiveUserRow {
  user_id: string;
  username: string;
  full_name: string;
  email: string | null;
  role: string;
  branch_id: string | null;
  branch_name: string | null;
  is_active: boolean;
  created_at: string;
}

export async function listOrgActiveUsers(
  pool: Pool,
  organization_id: string,
  branch_id?: string | null
): Promise<OrgActiveUserRow[]> {
  const params: unknown[] = [organization_id];
  let branchClause = '';
  if (branch_id) {
    params.push(branch_id);
    branchClause = ` AND u.branch_id = $${params.length}`;
  }

  const result = await pool.query<OrgActiveUserRow>(
    `SELECT
       u.id          AS user_id,
       u.username,
       u.name        AS full_name,
       NULL::text    AS email,
       u.role,
       u.branch_id,
       b.name        AS branch_name,
       (u.is_active = 1) AS is_active,
       u.created_at
     FROM users u
     LEFT JOIN branches b ON b.id = u.branch_id
     WHERE (b.organization_id = $1 OR (u.branch_id IS NULL AND u.role = 'ADMIN'))
       AND u.is_active = 1
       AND u.status NOT IN ('DISABLED','PENDING','REJECTED')
       AND u.role NOT IN (
         'SUPER_ADMIN','OWNER','MULTI_ADMIN','SHOPADMIN','BRANCH_ADMIN','PUBLIC_USER'
       )${branchClause}
     ORDER BY u.name ASC`,
    params
  );
  return result.rows;
}

// ─── Daily Payroll Accruals (Phase D-1) ──────────────────────────────────────

export interface StaffDailyPayrollAccrualRow {
  id: string;
  organization_id: string;
  branch_id: string | null;
  user_id: string;
  accrual_date: string;
  attendance_id: string | null;
  salary_config_id: string | null;
  policy_id: string | null;
  salary_type_snapshot: 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE';
  base_salary_snapshot: string;
  working_days_divisor_snapshot: number;
  standard_shift_minutes_snapshot: number;
  grace_threshold_minutes_snapshot: number;
  attendance_status_snapshot: string;
  actual_late_minutes: number;
  deductible_late_minutes: number;
  gross_daily_amount: string;
  late_deduction_amount: string;
  net_daily_amount: string;
  status: 'ACCRUED' | 'REVERSED' | 'SKIPPED_UNSUPPORTED_CATEGORY';
  reversal_of_id: string | null;
  correction_note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface InsertDailyPayrollAccrualParams {
  id: string;
  organization_id: string;
  branch_id: string | null;
  user_id: string;
  accrual_date: string;
  attendance_id: string | null;
  salary_config_id: string | null;
  policy_id: string | null;
  salary_type_snapshot: 'MONTHLY' | 'DAILY' | 'HOURLY' | 'COMMISSION_PERCENTAGE';
  base_salary_snapshot: number;
  working_days_divisor_snapshot: number;
  standard_shift_minutes_snapshot: number;
  grace_threshold_minutes_snapshot: number;
  attendance_status_snapshot: string;
  actual_late_minutes: number;
  deductible_late_minutes: number;
  gross_daily_amount: number;
  late_deduction_amount: number;
  net_daily_amount: number;
  status: 'ACCRUED' | 'REVERSED' | 'SKIPPED_UNSUPPORTED_CATEGORY';
  reversal_of_id: string | null;
  correction_note: string | null;
  created_by: string | null;
  now_utc: string;
}

/**
 * Atomically & idempotently inserts a daily payroll accrual row.
 * - Rejects automatic re-accrual if a REVERSED row already exists for (user_id, accrual_date)
 *   (unless `allowAfterReversal` is explicitly true for an admin correction).
 * - Uses `ON CONFLICT (user_id, accrual_date) WHERE status = 'ACCRUED' DO NOTHING`
 *   to guarantee at most ONE active ACCRUED row under concurrent multi-instance execution.
 */
export async function insertDailyPayrollAccrualIdempotent(
  db: Pool | PoolClient,
  params: InsertDailyPayrollAccrualParams & { allowAfterReversal?: boolean }
): Promise<StaffDailyPayrollAccrualRow | null> {
  const reversalGuard = params.allowAfterReversal
    ? ''
    : `WHERE NOT EXISTS (
         SELECT 1 FROM staff_daily_payroll_accruals existing
         WHERE existing.user_id = $4
           AND existing.accrual_date = $5
           AND existing.status = 'REVERSED'
       )`;

  const result = await db.query<StaffDailyPayrollAccrualRow>(
    `INSERT INTO staff_daily_payroll_accruals (
       id, organization_id, branch_id, user_id, accrual_date,
       attendance_id, salary_config_id, policy_id,
       salary_type_snapshot, base_salary_snapshot,
       working_days_divisor_snapshot, standard_shift_minutes_snapshot,
       grace_threshold_minutes_snapshot, attendance_status_snapshot,
       actual_late_minutes, deductible_late_minutes,
       gross_daily_amount, late_deduction_amount, net_daily_amount,
       status, reversal_of_id, correction_note,
       created_by, created_at, updated_at
     )
     SELECT
       $1,$2,$3,$4,$5,
       $6,$7,$8,
       $9,$10,
       $11,$12,
       $13,$14,
       $15,$16,
       $17,$18,$19,
       $20,$21,$22,
       $23,$24,$24
     ${reversalGuard}
     ON CONFLICT (user_id, accrual_date) WHERE status = 'ACCRUED' DO NOTHING
     RETURNING *`,
    [
      params.id,
      params.organization_id,
      params.branch_id,
      params.user_id,
      params.accrual_date,
      params.attendance_id,
      params.salary_config_id,
      params.policy_id,
      params.salary_type_snapshot,
      params.base_salary_snapshot,
      params.working_days_divisor_snapshot,
      params.standard_shift_minutes_snapshot,
      params.grace_threshold_minutes_snapshot,
      params.attendance_status_snapshot,
      params.actual_late_minutes,
      params.deductible_late_minutes,
      params.gross_daily_amount,
      params.late_deduction_amount,
      params.net_daily_amount,
      params.status,
      params.reversal_of_id,
      params.correction_note,
      params.created_by,
      params.now_utc,
    ]
  );
  return result.rows[0] ?? null;
}

/**
 * Counts LATE attendance rows in a payroll period that do NOT have an active
 * ACCRUED daily payroll record (F-D1-01 mixed-period reconciliation).
 */
export async function countUnaccruedLateAttendanceInPeriod(
  db: Pool | PoolClient,
  user_id: string,
  period_start: string,
  period_end: string
): Promise<number> {
  const result = await db.query<{ cnt: string }>(
    `SELECT COUNT(*) AS cnt
     FROM staff_attendance sa
     WHERE sa.user_id = $1
       AND sa.attendance_date >= $2
       AND sa.attendance_date <= $3
       AND sa.status = 'LATE'
       AND NOT EXISTS (
         SELECT 1 FROM staff_daily_payroll_accruals d
         WHERE d.user_id = sa.user_id
           AND d.accrual_date = sa.attendance_date
           AND d.status = 'ACCRUED'
       )`,
    [user_id, period_start, period_end]
  );
  return parseInt(result.rows[0]?.cnt ?? '0', 10);
}

export interface DailyAccrualPeriodSummary {
  accrual_count: number;
  total_gross_daily: number;
  total_late_deduction: number;
  total_net_daily: number;
  total_deductible_late_minutes: number;
}

export async function getDailyAccrualSummaryForPeriod(
  db: Pool | PoolClient,
  user_id: string,
  period_start: string,
  period_end: string
): Promise<DailyAccrualPeriodSummary> {
  const result = await db.query<{
    accrual_count: string;
    total_gross_daily: string;
    total_late_deduction: string;
    total_net_daily: string;
    total_deductible_late_minutes: string;
  }>(
    `SELECT
       COUNT(*)                                       AS accrual_count,
       COALESCE(SUM(gross_daily_amount), 0)           AS total_gross_daily,
       COALESCE(SUM(late_deduction_amount), 0)        AS total_late_deduction,
       COALESCE(SUM(net_daily_amount), 0)             AS total_net_daily,
       COALESCE(SUM(deductible_late_minutes), 0)      AS total_deductible_late_minutes
     FROM staff_daily_payroll_accruals
     WHERE user_id = $1
       AND accrual_date >= $2
       AND accrual_date <= $3
       AND status = 'ACCRUED'`,
    [user_id, period_start, period_end]
  );
  const row = result.rows[0];
  return {
    accrual_count: parseInt(row?.accrual_count ?? '0', 10),
    total_gross_daily: parseFloat(row?.total_gross_daily ?? '0'),
    total_late_deduction: parseFloat(row?.total_late_deduction ?? '0'),
    total_net_daily: parseFloat(row?.total_net_daily ?? '0'),
    total_deductible_late_minutes: parseInt(row?.total_deductible_late_minutes ?? '0', 10),
  };
}

export async function listDailyAccruals(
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
  const conditions: string[] = ['organization_id = $1'];
  const values: unknown[] = [params.organization_id];

  if (params.branch_id) {
    values.push(params.branch_id);
    conditions.push(`branch_id = $${values.length}`);
  }
  if (params.user_id) {
    values.push(params.user_id);
    conditions.push(`user_id = $${values.length}`);
  }
  if (params.start_date) {
    values.push(params.start_date);
    conditions.push(`accrual_date >= $${values.length}`);
  }
  if (params.end_date) {
    values.push(params.end_date);
    conditions.push(`accrual_date <= $${values.length}`);
  }

  const limit = Math.min(500, Math.max(1, params.limit ?? 100));
  const offset = Math.max(0, params.offset ?? 0);
  values.push(limit, offset);

  const result = await pool.query<StaffDailyPayrollAccrualRow>(
    `SELECT * FROM staff_daily_payroll_accruals
     WHERE ${conditions.join(' AND ')}
     ORDER BY accrual_date DESC, created_at DESC, id ASC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return result.rows;
}

export async function reverseDailyAccrual(
  client: PoolClient,
  id: string,
  organization_id: string,
  correction_note: string,
  now_utc: string
): Promise<StaffDailyPayrollAccrualRow | null> {
  const result = await client.query<StaffDailyPayrollAccrualRow>(
    `UPDATE staff_daily_payroll_accruals
     SET status = 'REVERSED',
         correction_note = $3,
         updated_at = $4
     WHERE id = $1
       AND organization_id = $2
       AND status = 'ACCRUED'
     RETURNING *`,
    [id, organization_id, correction_note, now_utc]
  );
  return result.rows[0] ?? null;
}
