-- Migration 075: Durable Idempotency Table for Customer Recovery Batch Payments
-- Safe, additive, idempotent. Transaction owned by backend/src/migrate.ts.

CREATE TABLE IF NOT EXISTS customer_recovery_batch_idempotency (
  idempotency_key  TEXT        PRIMARY KEY,
  organization_id  TEXT        NOT NULL,
  branch_id        TEXT        NOT NULL,
  performed_by     TEXT        NULL,
  payload_hash     TEXT        NOT NULL,
  response_json    JSONB       NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recovery_batch_idemp_created_at
  ON customer_recovery_batch_idempotency (created_at);
