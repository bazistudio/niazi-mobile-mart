-- Migration 072: Persistent Multi-Day Live Inventory Audit Foundation (Stage IA-1)
--
-- PURPOSE:
--   1. Establishes persistent, branch-isolated, multi-day inventory audit sessions
--      (`inventory_audit_sessions`), per-product audit items (`inventory_audit_items`),
--      and immutable append-only count history (`inventory_audit_item_revisions`).
--   2. Strictly observational: never locks or mutates `stock`, `stock_movements`, or `products`.
--   3. Distinguishes:
--        - `initial_system_qty`: stock snapshot when the audit draft was created.
--        - `live_qty`: read-only live stock from `stock` (joined at read time).
--        - `counted_system_qty`: live stock observed at the moment a physical count was saved.
--        - `audit_quantity`: physical quantity entered by the auditor.
--
-- SAFE AND IDEMPOTENT:
--   - Additive only: zero changes to existing inventory/accounting tables.
--   - Zero explicit transaction control (BEGIN / COMMIT / ROLLBACK) — transaction owned by migration runner.

CREATE TABLE IF NOT EXISTS inventory_audit_sessions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_code        TEXT NOT NULL CHECK (length(trim(session_code)) > 0),
    organization_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    branch_id           TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    started_by          TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status              VARCHAR(20) NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
    completed_by        TEXT REFERENCES users(id) ON DELETE RESTRICT,
    completed_at        TIMESTAMPTZ,
    CONSTRAINT uq_inventory_audit_sessions_org_code UNIQUE (organization_id, session_code),
    CONSTRAINT chk_inventory_audit_sessions_completion CHECK (
        (status = 'IN_PROGRESS' AND completed_by IS NULL AND completed_at IS NULL)
        OR
        (status = 'COMPLETED' AND completed_by IS NOT NULL AND completed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_inventory_audit_sessions_org_branch_started
    ON inventory_audit_sessions (organization_id, branch_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_audit_sessions_org_status_started
    ON inventory_audit_sessions (organization_id, status, started_at DESC);

CREATE TABLE IF NOT EXISTS inventory_audit_items (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id          UUID NOT NULL REFERENCES inventory_audit_sessions(id) ON DELETE CASCADE,
    product_id          TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    initial_system_qty  BIGINT NOT NULL DEFAULT 0 CHECK (initial_system_qty >= 0),
    counted_system_qty  BIGINT CHECK (counted_system_qty IS NULL OR counted_system_qty >= 0),
    audit_quantity      BIGINT CHECK (audit_quantity IS NULL OR audit_quantity >= 0),
    variance            BIGINT,
    audit_status        VARCHAR(20) NOT NULL DEFAULT 'UNCOUNTED'
                            CHECK (audit_status IN ('UNCOUNTED', 'MATCHED', 'SURPLUS', 'SHORTAGE')),
    note                TEXT,
    counted_by          TEXT REFERENCES users(id) ON DELETE RESTRICT,
    counted_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_inventory_audit_items_session_product UNIQUE (session_id, product_id),
    CONSTRAINT chk_inventory_audit_items_state CHECK (
        (
            audit_status = 'UNCOUNTED'
            AND audit_quantity IS NULL
            AND counted_system_qty IS NULL
            AND variance IS NULL
            AND counted_by IS NULL
            AND counted_at IS NULL
        )
        OR
        (
            audit_status IN ('MATCHED', 'SURPLUS', 'SHORTAGE')
            AND audit_quantity IS NOT NULL
            AND counted_system_qty IS NOT NULL
            AND variance IS NOT NULL
            AND variance = (audit_quantity - counted_system_qty)
            AND counted_by IS NOT NULL
            AND counted_at IS NOT NULL
            AND (
                (audit_status = 'MATCHED' AND variance = 0)
                OR (audit_status = 'SURPLUS' AND variance > 0)
                OR (audit_status = 'SHORTAGE' AND variance < 0)
            )
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_inventory_audit_items_session_status
    ON inventory_audit_items (session_id, audit_status);

CREATE INDEX IF NOT EXISTS idx_inventory_audit_items_product
    ON inventory_audit_items (product_id);

CREATE TABLE IF NOT EXISTS inventory_audit_item_revisions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    audit_item_id       UUID NOT NULL REFERENCES inventory_audit_items(id) ON DELETE CASCADE,
    counted_system_qty  BIGINT NOT NULL CHECK (counted_system_qty >= 0),
    audit_quantity      BIGINT NOT NULL CHECK (audit_quantity >= 0),
    variance            BIGINT NOT NULL,
    audit_status        VARCHAR(20) NOT NULL CHECK (audit_status IN ('MATCHED', 'SURPLUS', 'SHORTAGE')),
    note                TEXT,
    counted_by          TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    counted_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_inventory_audit_revisions_math CHECK (
        variance = (audit_quantity - counted_system_qty)
        AND (
            (audit_status = 'MATCHED' AND variance = 0)
            OR (audit_status = 'SURPLUS' AND variance > 0)
            OR (audit_status = 'SHORTAGE' AND variance < 0)
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_inventory_audit_revisions_item_counted
    ON inventory_audit_item_revisions (audit_item_id, counted_at ASC);
