-- Migration 060: Voucher Returns, Replacements & Pending-Review Inventory Quarantine
-- Safe, additive, idempotent. Transaction owned by backend/src/migrate.ts.

-- 1. Track cumulative returned quantity on pos_direct_vouchers
ALTER TABLE pos_direct_vouchers
  ADD COLUMN IF NOT EXISTS returned_qty INT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_pos_direct_vouchers_returned_qty'
  ) THEN
    ALTER TABLE pos_direct_vouchers
      ADD CONSTRAINT chk_pos_direct_vouchers_returned_qty
      CHECK (returned_qty >= 0 AND returned_qty <= delivered_qty);
  END IF;
END $$;

-- 2. Dedicated voucher return / replacement & inventory review quarantine table
CREATE TABLE IF NOT EXISTS pos_voucher_returns (
  id                      TEXT PRIMARY KEY CHECK(length(id) = 36),
  return_number           VARCHAR(60) NOT NULL UNIQUE,
  organization_id         TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id               TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_id              TEXT NOT NULL REFERENCES pos_direct_vouchers(id) ON DELETE RESTRICT,
  return_type             VARCHAR(20) NOT NULL CHECK (return_type IN ('RETURN', 'REPLACEMENT')),
  replacement_sale_id     TEXT REFERENCES sales(id) ON DELETE SET NULL,
  replacement_voucher_id  TEXT REFERENCES pos_direct_vouchers(id) ON DELETE SET NULL,
  product_id              TEXT REFERENCES products(id) ON DELETE RESTRICT,
  product_name_snapshot   TEXT NOT NULL,
  spec_category           TEXT,
  spec_brand              TEXT,
  spec_company            TEXT,
  spec_quality            TEXT,
  spec_color              TEXT,
  returned_qty            INT NOT NULL CHECK (returned_qty > 0),
  unit_sale_price         BIGINT NOT NULL CHECK (unit_sale_price >= 0),
  unit_cost_snapshot      BIGINT NOT NULL CHECK (unit_cost_snapshot >= 0),
  return_amount           BIGINT NOT NULL CHECK (return_amount >= 0),
  refund_method           VARCHAR(20) NOT NULL CHECK (refund_method IN ('CASH', 'BANK', 'EASYPAISA', 'JAZZCASH', 'CUSTOMER_CREDIT', 'EXCHANGE_OFFSET')),
  refund_account_id       UUID REFERENCES business_accounts(id) ON DELETE SET NULL,
  cash_movement_id        TEXT REFERENCES cash_movements(id) ON DELETE SET NULL,
  customer_ledger_id      TEXT REFERENCES customer_ledger_entries(id) ON DELETE SET NULL,
  inventory_review_status VARCHAR(30) NOT NULL DEFAULT 'PENDING_ADMIN_REVIEW'
                          CHECK (inventory_review_status IN ('PENDING_ADMIN_REVIEW', 'APPROVED', 'REJECTED')),
  stock_movement_id       TEXT REFERENCES stock_movements(id) ON DELETE SET NULL,
  reviewed_by             TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at             TEXT,
  reason                  TEXT,
  notes                   TEXT,
  idempotency_key         TEXT NOT NULL,
  performed_by            TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  CONSTRAINT uq_pos_voucher_returns_branch_idemp UNIQUE (branch_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_pos_voucher_returns_voucher
  ON pos_voucher_returns (voucher_id);
CREATE INDEX IF NOT EXISTS idx_pos_voucher_returns_branch_review
  ON pos_voucher_returns (branch_id, inventory_review_status);
CREATE INDEX IF NOT EXISTS idx_pos_voucher_returns_created_at
  ON pos_voucher_returns (created_at);
