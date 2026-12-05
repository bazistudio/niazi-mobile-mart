-- Migration 061: Drop Legacy Unnamed Voucher Quantity CHECK Constraints
-- Safe, additive, idempotent. Transaction owned by backend/src/migrate.ts.
--
-- Historical context:
--   Migration 050_direct_advance_voucher_foundation.sql defined inline multi-column
--   CHECK constraints on pos_direct_vouchers without explicit names:
--     1. CHECK (delivered_qty > 0 AND delivered_qty <= voucher_qty)
--        -> PostgreSQL auto-named this: pos_direct_vouchers_check
--     2. CHECK (matched_qty >= 0 AND matched_qty <= delivered_qty)
--        -> PostgreSQL auto-named this: pos_direct_vouchers_check1
--   Migrations 051 and 052 attempted `DROP CONSTRAINT IF EXISTS
--   pos_direct_vouchers_delivered_qty_check` and `_matched_qty_check` before adding
--   the relaxed named constraints, leaving the stricter legacy unnamed constraints
--   active on both fresh and upgraded databases. Those legacy constraints blocked
--   PRE_BOOKING and INSTANT_INVENTORY rows (delivered_qty = 0) and pre-delivery
--   inventory matching (matched_qty > delivered_qty).
--
-- This migration:
--   1. Drops only the two legacy unnamed constraints (pos_direct_vouchers_check,
--      pos_direct_vouchers_check1) if present.
--   2. Verifies the actual definitions of pos_direct_vouchers_delivered_qty_check
--      and pos_direct_vouchers_matched_qty_check, retaining them if already exact
--      and validated, or creating/replacing them cleanly otherwise.
--   3. Preserves chk_pos_direct_vouchers_returned_qty (Migration 060) and all
--      other existing constraints and data untouched.

-- 1. Drop surviving legacy unnamed constraints from Migration 050
ALTER TABLE pos_direct_vouchers
  DROP CONSTRAINT IF EXISTS pos_direct_vouchers_check,
  DROP CONSTRAINT IF EXISTS pos_direct_vouchers_check1;

-- 2. Verify and enforce intended named constraints with exact business invariants
DO $$
DECLARE
  v_deliv_def   TEXT;
  v_deliv_valid BOOLEAN;
  v_match_def   TEXT;
  v_match_valid BOOLEAN;
BEGIN
  -- A. pos_direct_vouchers_delivered_qty_check:
  --    CHECK (delivered_qty >= 0 AND delivered_qty <= voucher_qty)
  SELECT pg_get_constraintdef(c.oid), c.convalidated
    INTO v_deliv_def, v_deliv_valid
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = current_schema()
     AND t.relname = 'pos_direct_vouchers'
     AND c.conname = 'pos_direct_vouchers_delivered_qty_check'
     AND c.contype = 'c';

  IF v_deliv_def IS NULL THEN
    ALTER TABLE pos_direct_vouchers
      ADD CONSTRAINT pos_direct_vouchers_delivered_qty_check
      CHECK (delivered_qty >= 0 AND delivered_qty <= voucher_qty);
  ELSIF NOT (
    v_deliv_def ~* 'delivered_qty\s*>=\s*0'
    AND v_deliv_def ~* 'delivered_qty\s*<=\s*voucher_qty'
  ) THEN
    ALTER TABLE pos_direct_vouchers
      DROP CONSTRAINT pos_direct_vouchers_delivered_qty_check;
    ALTER TABLE pos_direct_vouchers
      ADD CONSTRAINT pos_direct_vouchers_delivered_qty_check
      CHECK (delivered_qty >= 0 AND delivered_qty <= voucher_qty);
  ELSIF NOT v_deliv_valid THEN
    ALTER TABLE pos_direct_vouchers
      VALIDATE CONSTRAINT pos_direct_vouchers_delivered_qty_check;
  END IF;

  -- B. pos_direct_vouchers_matched_qty_check:
  --    CHECK (matched_qty >= 0 AND matched_qty <= voucher_qty)
  SELECT pg_get_constraintdef(c.oid), c.convalidated
    INTO v_match_def, v_match_valid
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = current_schema()
     AND t.relname = 'pos_direct_vouchers'
     AND c.conname = 'pos_direct_vouchers_matched_qty_check'
     AND c.contype = 'c';

  IF v_match_def IS NULL THEN
    ALTER TABLE pos_direct_vouchers
      ADD CONSTRAINT pos_direct_vouchers_matched_qty_check
      CHECK (matched_qty >= 0 AND matched_qty <= voucher_qty);
  ELSIF NOT (
    v_match_def ~* 'matched_qty\s*>=\s*0'
    AND v_match_def ~* 'matched_qty\s*<=\s*voucher_qty'
  ) THEN
    ALTER TABLE pos_direct_vouchers
      DROP CONSTRAINT pos_direct_vouchers_matched_qty_check;
    ALTER TABLE pos_direct_vouchers
      ADD CONSTRAINT pos_direct_vouchers_matched_qty_check
      CHECK (matched_qty >= 0 AND matched_qty <= voucher_qty);
  ELSIF NOT v_match_valid THEN
    ALTER TABLE pos_direct_vouchers
      VALIDATE CONSTRAINT pos_direct_vouchers_matched_qty_check;
  END IF;
END $$;
