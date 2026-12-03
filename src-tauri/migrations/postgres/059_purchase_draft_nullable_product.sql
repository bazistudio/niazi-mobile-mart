-- Migration 059: Allow NULL product_id on purchase_lines for DEMAND_DRAFT items
-- that have not yet been received into the products catalog.

ALTER TABLE purchase_lines
ALTER COLUMN product_id DROP NOT NULL;
