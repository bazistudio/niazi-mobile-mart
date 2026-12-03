-- 058_purchase_payment_method.sql
-- Additive, idempotent migration adding missing purchases.payment_method column.

ALTER TABLE purchases
  ADD COLUMN IF NOT EXISTS payment_method TEXT NULL DEFAULT 'CASH';
