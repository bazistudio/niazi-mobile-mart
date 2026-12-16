-- Migration 070: Accessories Subcategory & Sale-Line Historical Snapshot Foundation
-- Additive, idempotent PostgreSQL migration for Patch 1 Stage 3A.
-- Preserves existing product_types (code = 'ACC') and all historical sales/returns.

-- 1. Organization-scoped Accessories Subcategories
CREATE TABLE IF NOT EXISTS accessory_categories (
    id TEXT PRIMARY KEY CHECK (length(id) = 36),
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT uq_accessory_categories_org_slug UNIQUE (organization_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_accessory_categories_org_active
    ON accessory_categories (organization_id, is_active);

-- 2. Nullable Accessories Subcategory Reference on products
-- Existing products remain valid with NULL; repository enforces ACC-only & org match.
ALTER TABLE products
    ADD COLUMN IF NOT EXISTS accessory_category_id TEXT REFERENCES accessory_categories(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_products_accessory_category_id
    ON products (accessory_category_id)
    WHERE accessory_category_id IS NOT NULL;

-- 3. Immutable Historical Classification Snapshots on sale_lines
-- Legacy rows remain NULL (never backfilled from mutable current product classification).
ALTER TABLE sale_lines
    ADD COLUMN IF NOT EXISTS product_type_code_snapshot TEXT,
    ADD COLUMN IF NOT EXISTS accessory_category_id_snapshot TEXT,
    ADD COLUMN IF NOT EXISTS accessory_category_name_snapshot TEXT;

CREATE INDEX IF NOT EXISTS idx_sale_lines_type_code_snapshot
    ON sale_lines (product_type_code_snapshot)
    WHERE product_type_code_snapshot IS NOT NULL;
