-- Migration 067: Serialized Mobile Returns (Item #4)
-- Records authoritative mobile returns with original_sale_price, adjustable refund_amount
-- (strictly 0 < refund_amount <= original_sale_price), deduction_amount, damage_notes,
-- refund_method (CASH | BANK_TRANSFER | JAZZCASH | EASYPAISA | CUSTOMER_CREDIT),
-- and UNIQUE (mobile_sale_item_id) for database-level duplicate-return prevention.
-- Returned devices always transition directly to mobile_devices.status = 'IN_STOCK'.

CREATE TABLE IF NOT EXISTS mobile_returns (
  id                       TEXT PRIMARY KEY CHECK(length(id) = 36),
  organization_id          TEXT NOT NULL REFERENCES organizations(id),
  branch_id                TEXT NOT NULL REFERENCES branches(id),
  sale_id                  TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  mobile_sale_item_id      TEXT NOT NULL UNIQUE REFERENCES mobile_sale_items(id) ON DELETE RESTRICT,
  device_id                TEXT NOT NULL REFERENCES mobile_devices(id) ON DELETE RESTRICT,
  customer_id              TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  invoice_number_snapshot  TEXT NOT NULL,
  imei1_snapshot           TEXT NOT NULL,
  original_sale_price      NUMERIC(12,2) NOT NULL CHECK(original_sale_price > 0),
  refund_amount            NUMERIC(12,2) NOT NULL CHECK(refund_amount > 0 AND refund_amount <= original_sale_price),
  deduction_amount         NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK(deduction_amount >= 0),
  refund_method            TEXT NOT NULL
                             CHECK(refund_method IN (
                               'CASH',
                               'BANK_TRANSFER',
                               'JAZZCASH',
                               'EASYPAISA',
                               'CUSTOMER_CREDIT'
                             )),
  account_id               UUID REFERENCES business_accounts(id) ON DELETE RESTRICT,
  cash_movement_id         TEXT,
  account_ledger_entry_id  TEXT,
  customer_ledger_entry_id TEXT,
  damage_notes             TEXT,
  performed_by             TEXT NOT NULL REFERENCES users(id),
  created_at               TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mobile_returns_org_branch
  ON mobile_returns (organization_id, branch_id, created_at);

CREATE INDEX IF NOT EXISTS idx_mobile_returns_device
  ON mobile_returns (device_id, created_at);

CREATE INDEX IF NOT EXISTS idx_mobile_returns_sale
  ON mobile_returns (sale_id);
