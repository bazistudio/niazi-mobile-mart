-- Migration 064: HR Daily Payroll Accruals Foundation
--
-- Purpose:
--   Adds an additive, idempotent, historically immutable daily salary accrual
--   ledger (`staff_daily_payroll_accruals`) that preserves exact calculation
--   inputs and HR policy snapshots at accrual time.
--
-- Policy Compatibility:
--   - Preserves monthly_working_days = 26 and existing LEAVE/WEEKLY_OFF/HOLIDAY rules.
--   - Supports grace-based hourly pro-rata late deduction without double-deducting
--     via lates_for_absence.
--   - Enforces one active ACCRUED row per (user_id, accrual_date) via partial
--     unique index while allowing immutable REVERSED + replacement audit trails.
--
-- Safety:
--   - Strictly additive & idempotent (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS).
--   - Zero mutations to historical salary_records, salary_payments, or staff_attendance.

CREATE TABLE IF NOT EXISTS staff_daily_payroll_accruals (
    id                              TEXT PRIMARY KEY CHECK(length(id) = 36),
    organization_id                 TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    branch_id                       TEXT REFERENCES branches(id) ON DELETE SET NULL,
    user_id                         TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    accrual_date                    TEXT NOT NULL CHECK(accrual_date ~ '^\d{4}-\d{2}-\d{2}$'),

    -- Traceable source references
    attendance_id                   TEXT REFERENCES staff_attendance(id) ON DELETE SET NULL,
    salary_config_id                TEXT REFERENCES staff_salary_configs(id) ON DELETE SET NULL,
    policy_id                       TEXT REFERENCES hr_policy_settings(id) ON DELETE SET NULL,

    -- Immutable policy & input snapshots at calculation time
    salary_type_snapshot            TEXT NOT NULL CHECK(salary_type_snapshot IN ('MONTHLY', 'DAILY', 'HOURLY', 'COMMISSION_PERCENTAGE')),
    base_salary_snapshot            NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    working_days_divisor_snapshot   INTEGER NOT NULL DEFAULT 26 CHECK(working_days_divisor_snapshot > 0),
    standard_shift_minutes_snapshot INTEGER NOT NULL DEFAULT 660 CHECK(standard_shift_minutes_snapshot > 0),
    grace_threshold_minutes_snapshot INTEGER NOT NULL DEFAULT 20 CHECK(grace_threshold_minutes_snapshot >= 0),
    attendance_status_snapshot      TEXT NOT NULL,

    -- Late calculation breakdown (exact traceability)
    actual_late_minutes             INTEGER NOT NULL DEFAULT 0 CHECK(actual_late_minutes >= 0),
    deductible_late_minutes         INTEGER NOT NULL DEFAULT 0 CHECK(deductible_late_minutes >= 0),

    -- Financial amounts (PKR, 2 decimal places)
    gross_daily_amount              NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    late_deduction_amount           NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    net_daily_amount                NUMERIC(14,2) NOT NULL DEFAULT 0.00,

    -- Lifecycle & immutable correction/reversal trail
    status                          TEXT NOT NULL DEFAULT 'ACCRUED'
                                    CHECK(status IN ('ACCRUED', 'REVERSED', 'SKIPPED_UNSUPPORTED_CATEGORY')),
    reversal_of_id                  TEXT REFERENCES staff_daily_payroll_accruals(id) ON DELETE RESTRICT,
    correction_note                 TEXT,

    created_by                      TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at                      TEXT NOT NULL,
    updated_at                      TEXT NOT NULL
);

-- Enforce strict idempotency: at most ONE active ACCRUED row per (user_id, accrual_date)
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_daily_accruals_unique_active
    ON staff_daily_payroll_accruals(user_id, accrual_date)
    WHERE status = 'ACCRUED';

CREATE INDEX IF NOT EXISTS idx_staff_daily_accruals_org_date
    ON staff_daily_payroll_accruals(organization_id, accrual_date DESC);

CREATE INDEX IF NOT EXISTS idx_staff_daily_accruals_user_date
    ON staff_daily_payroll_accruals(user_id, accrual_date DESC);

CREATE INDEX IF NOT EXISTS idx_staff_daily_accruals_branch_date
    ON staff_daily_payroll_accruals(branch_id, accrual_date DESC);
