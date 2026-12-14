-- Migration 065: Add MOBILE_PURCHASE to cash_movements movement_type CHECK constraint
--
-- Purpose:
--   Allows mobile device purchase cash payouts (direction = 'OUT') to be recorded
--   in `cash_movements` with canonical movement_type = 'MOBILE_PURCHASE', while
--   preserving all 11 existing movement types from Migration 056.
--
-- Safety:
--   - Idempotent (DROP CONSTRAINT IF EXISTS before ADD CONSTRAINT).
--   - Strictly additive metadata update; zero data loss.

ALTER TABLE cash_movements
  DROP CONSTRAINT IF EXISTS cash_movements_movement_type_check;

ALTER TABLE cash_movements
  ADD CONSTRAINT cash_movements_movement_type_check
    CHECK (movement_type IN (
      'SALE_PAYMENT',
      'CUSTOMER_PAYMENT',
      'SUPPLIER_PAYMENT',
      'EXPENSE',
      'CASH_ADJUSTMENT',
      'RETURN_REFUND',
      'EXCHANGE_REFUND',
      'STAFF_ADVANCE',
      'STAFF_SALARY',
      'REPAIR_ADVANCE',
      'REPAIR_SETTLEMENT',
      'MOBILE_PURCHASE'
    ));
