-- 057_supplier_purchase_and_voucher_review.sql
-- Additive, idempotent schema extensions for:
--   1. Role-aware pending admin review flag on voucher-created products
--   2. Optional supplier attribution on POS direct vouchers
--   3. Supplier purchase invoice stage (DEMAND_DRAFT vs RECEIVED_INVENTORY)

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS pending_admin_review BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_products_pending_admin_review
  ON products (pending_admin_review)
  WHERE pending_admin_review = TRUE;

ALTER TABLE pos_direct_vouchers
  ADD COLUMN IF NOT EXISTS supplier_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS supplier_invoice_number TEXT NULL;

ALTER TABLE purchases
  ADD COLUMN IF NOT EXISTS invoice_stage TEXT NOT NULL DEFAULT 'RECEIVED_INVENTORY',
  ADD COLUMN IF NOT EXISTS supplier_invoice_number TEXT NULL;

ALTER TABLE purchases
  DROP CONSTRAINT IF EXISTS purchases_status_check;

ALTER TABLE purchases
  ADD CONSTRAINT purchases_status_check
  CHECK (status IN ('DRAFT', 'COMPLETED', 'CANCELLED'));

ALTER TABLE purchases
  DROP CONSTRAINT IF EXISTS purchases_invoice_stage_check;

ALTER TABLE purchases
  ADD CONSTRAINT purchases_invoice_stage_check
  CHECK (invoice_stage IN ('DEMAND_DRAFT', 'RECEIVED_INVENTORY'));

CREATE INDEX IF NOT EXISTS idx_purchases_invoice_stage
  ON purchases (invoice_stage);
