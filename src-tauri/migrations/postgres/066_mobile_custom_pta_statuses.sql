-- Migration 066: Reusable Organization-Scoped Custom PTA Approval Statuses
-- Replaces hardcoded 4-value CHECK constraint on mobile_devices.pta_status
-- with a non-empty text check, and creates mobile_pta_statuses for custom org statuses.
-- Existing records and their pta_status snapshots remain 100% intact.

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'mobile_devices'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%pta_status%'
  LOOP
    EXECUTE format('ALTER TABLE mobile_devices DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE mobile_devices
  ADD CONSTRAINT mobile_devices_pta_status_nonempty_check
  CHECK (length(trim(pta_status)) > 0);

CREATE TABLE IF NOT EXISTS mobile_pta_statuses (
  id              TEXT PRIMARY KEY CHECK(length(id) = 36),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  code            TEXT NOT NULL CHECK(length(trim(code)) > 0),
  label           TEXT NOT NULL CHECK(length(trim(label)) > 0),
  is_system       BOOLEAN NOT NULL DEFAULT FALSE,
  created_by      TEXT NOT NULL REFERENCES users(id),
  created_at      TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_pta_statuses_org_label
  ON mobile_pta_statuses (organization_id, lower(trim(label)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_pta_statuses_org_code
  ON mobile_pta_statuses (organization_id, lower(trim(code)));

CREATE INDEX IF NOT EXISTS idx_mobile_pta_statuses_org
  ON mobile_pta_statuses (organization_id, created_at);
