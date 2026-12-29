-- Migration 076: Financial Period Closings & Audit Trail
-- Safe, additive, idempotent. Transaction owned by backend/src/migrate.ts.
-- Supports Daily, Monthly, and Annual (e.g., 2026) immutable closing snapshots,
-- 2027 carry-forward opening balances, NULL-safe organization-wide uniqueness,
-- and controlled auditable reopening without resetting or rewriting ledgers.

CREATE TABLE IF NOT EXISTS financial_period_closings (
  id                 TEXT        PRIMARY KEY,
  organization_id    TEXT        NOT NULL,
  branch_id          TEXT        NULL,
  period_type        TEXT        NOT NULL CHECK (period_type IN ('DAILY', 'MONTHLY', 'ANNUAL')),
  period_key         TEXT        NOT NULL,
  status             TEXT        NOT NULL DEFAULT 'CLOSED' CHECK (status IN ('CLOSED', 'REOPENED')),
  snapshot_json      JSONB       NOT NULL,
  carry_forward_json JSONB       NOT NULL DEFAULT '{}'::jsonb,
  snapshot_hash      TEXT        NOT NULL,
  exception_count    INT         NOT NULL DEFAULT 0 CHECK (exception_count >= 0),
  approved_by        TEXT        NOT NULL,
  approved_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reopened_by        TEXT        NULL,
  reopened_at        TIMESTAMPTZ NULL,
  reopen_reason      TEXT        NULL,
  notes              TEXT        NULL,
  CONSTRAINT chk_financial_closing_reopen_state CHECK (
    (status = 'CLOSED' AND reopened_by IS NULL AND reopened_at IS NULL)
    OR (status = 'REOPENED' AND reopened_by IS NOT NULL AND reopened_at IS NOT NULL)
  )
);

-- NULL-safe uniqueness: guarantees at most ONE active CLOSED snapshot per
-- (organization, branch-or-ORG-WIDE, period_type, period_key), preventing
-- duplicate organization-wide closings where branch_id IS NULL.
CREATE UNIQUE INDEX IF NOT EXISTS uq_financial_period_closings_active
  ON financial_period_closings (
    organization_id,
    COALESCE(branch_id, '__ORG_WIDE__'),
    period_type,
    period_key
  )
  WHERE status = 'CLOSED';

CREATE INDEX IF NOT EXISTS idx_financial_closings_org_period
  ON financial_period_closings (organization_id, period_type, period_key DESC);

CREATE TABLE IF NOT EXISTS financial_period_closing_events (
  id              TEXT        PRIMARY KEY,
  closing_id      TEXT        NOT NULL REFERENCES financial_period_closings(id) ON DELETE RESTRICT,
  organization_id TEXT        NOT NULL,
  branch_id       TEXT        NULL,
  period_type     TEXT        NOT NULL CHECK (period_type IN ('DAILY', 'MONTHLY', 'ANNUAL')),
  period_key      TEXT        NOT NULL,
  action          TEXT        NOT NULL CHECK (action IN ('APPROVED', 'REOPENED')),
  actor_user_id   TEXT        NOT NULL,
  reason          TEXT        NULL,
  snapshot_hash   TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_financial_closing_events_org_created
  ON financial_period_closing_events (organization_id, created_at DESC);
