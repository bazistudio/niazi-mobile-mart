-- Migration 074: Add optional installed desktop app_version to offline_authorized_devices
-- Additive & backward-compatible: existing rows default to NULL.

ALTER TABLE offline_authorized_devices
  ADD COLUMN IF NOT EXISTS app_version TEXT NULL;
