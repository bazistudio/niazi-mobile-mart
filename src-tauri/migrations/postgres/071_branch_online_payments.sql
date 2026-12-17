-- Migration 071: Branch Online Payments / Remittances Foundation (Stage CM-1)
--
-- PURPOSE:
--   1. Establishes the branch-owned online payment/remittance table (`branch_online_payments`),
--      decoupled from Organization Admin's private `business_accounts` registry.
--   2. Represents Event B (branch-recorded online payments/remittances) — separate from
--      Event A (POS digital sale receipts in `sale_payments` / `POS_INFLOW`).
--   3. Records start in `PENDING` status and do not affect `business_accounts` balances until
--      an Organization ADMIN atomically reconciles them via a `TRANSFER_IN` ledger entry.
--
-- SAFE AND IDEMPOTENT:
--   - Additive only: zero changes to existing accounting tables or rows.
--   - Zero explicit transaction control (BEGIN / COMMIT / ROLLBACK) — transaction owned by migration runner.

CREATE TABLE IF NOT EXISTS branch_online_payments (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id             TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    branch_id                   TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    cash_session_id             TEXT NOT NULL REFERENCES cash_sessions(id) ON DELETE RESTRICT,
    recorded_by                 TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    payment_method              VARCHAR(30) NOT NULL CHECK (payment_method IN ('EASYPAISA', 'JAZZCASH', 'BANK_TRANSFER')),
    amount                      BIGINT NOT NULL CHECK (amount > 0),
    reference_number            TEXT,
    notes                       TEXT,
    idempotency_key             TEXT,
    status                      VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RECONCILED')),
    reconciled_by               TEXT REFERENCES users(id) ON DELETE RESTRICT,
    reconciled_at               TIMESTAMPTZ,
    reconciled_account_id       UUID REFERENCES business_accounts(id) ON DELETE RESTRICT,
    reconciled_ledger_entry_id  UUID REFERENCES account_ledger_entries(id) ON DELETE RESTRICT,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_branch_online_payments_reconciliation_state CHECK (
        (
            status = 'PENDING'
            AND reconciled_by IS NULL
            AND reconciled_at IS NULL
            AND reconciled_account_id IS NULL
            AND reconciled_ledger_entry_id IS NULL
        )
        OR
        (
            status = 'RECONCILED'
            AND reconciled_by IS NOT NULL
            AND reconciled_at IS NOT NULL
            AND reconciled_account_id IS NOT NULL
            AND reconciled_ledger_entry_id IS NOT NULL
        )
    )
);

-- Organization-scoped idempotency protection
CREATE UNIQUE INDEX IF NOT EXISTS uq_branch_online_payments_org_idempotency
    ON branch_online_payments (organization_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Branch-scoped history lookup
CREATE INDEX IF NOT EXISTS idx_branch_online_payments_org_branch_created
    ON branch_online_payments (organization_id, branch_id, created_at DESC);

-- Admin reconciliation queue lookup
CREATE INDEX IF NOT EXISTS idx_branch_online_payments_org_status_created
    ON branch_online_payments (organization_id, status, created_at DESC);

-- Cash session lookup
CREATE INDEX IF NOT EXISTS idx_branch_online_payments_session
    ON branch_online_payments (cash_session_id);

-- Reconciled account lookup
CREATE INDEX IF NOT EXISTS idx_branch_online_payments_reconciled_account
    ON branch_online_payments (reconciled_account_id)
    WHERE reconciled_account_id IS NOT NULL;
