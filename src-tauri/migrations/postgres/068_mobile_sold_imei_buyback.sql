-- Migration 068: Sold IMEI Buyback / Re-Purchase Lifecycle (Item #5)
-- 1. Adds is_active BOOLEAN NOT NULL DEFAULT TRUE to mobile_imei_identifiers.
-- 2. Replaces unconditional UNIQUE (organization_id, imei) with active-only partial unique index.
-- 3. Adds acquisition_type ('PURCHASE' | 'BUYBACK') and previous_device_id FK to mobile_devices.
-- Preserves all historical SOLD devices, IMEI records, sales, and paperwork untouched.

ALTER TABLE mobile_imei_identifiers
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'mobile_imei_identifiers'::regclass
      AND contype = 'u'
      AND pg_get_constraintdef(oid) ILIKE '%organization_id%'
      AND pg_get_constraintdef(oid) ILIKE '%imei%'
  LOOP
    EXECUTE format('ALTER TABLE mobile_imei_identifiers DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_imei_active_org
  ON mobile_imei_identifiers (organization_id, imei)
  WHERE is_active = TRUE;

ALTER TABLE mobile_devices
  ADD COLUMN IF NOT EXISTS acquisition_type TEXT NOT NULL DEFAULT 'PURCHASE'
    CHECK (acquisition_type IN ('PURCHASE', 'BUYBACK'));

ALTER TABLE mobile_devices
  ADD COLUMN IF NOT EXISTS previous_device_id TEXT REFERENCES mobile_devices(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_mobile_devices_previous_device
  ON mobile_devices (previous_device_id)
  WHERE previous_device_id IS NOT NULL;
