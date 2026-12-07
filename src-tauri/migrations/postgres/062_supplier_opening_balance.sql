-- Migration 062: Allow OPENING_BALANCE in supplier_ledger_entries
-- Safe, additive, idempotent. Transaction owned by backend/src/migrate.ts.

-- 1. Relax entry_type CHECK constraint on supplier_ledger_entries to include OPENING_BALANCE
ALTER TABLE supplier_ledger_entries
  DROP CONSTRAINT IF EXISTS supplier_ledger_entries_entry_type_check;

ALTER TABLE supplier_ledger_entries
  ADD CONSTRAINT supplier_ledger_entries_entry_type_check
  CHECK (entry_type IN ('PURCHASE', 'PAYMENT', 'ADJUSTMENT', 'OPENING_BALANCE'));

-- 2. Enforce at most one OPENING_BALANCE entry per supplier
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_ledger_opening_balance
  ON supplier_ledger_entries (supplier_id)
  WHERE entry_type = 'OPENING_BALANCE';
