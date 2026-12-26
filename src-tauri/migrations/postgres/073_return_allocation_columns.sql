-- Migration 073: Add durable 5-component refund allocation columns to sales_returns and mobile_returns
-- Additive & backward-compatible: historical rows keep all 5 columns NULL; new CL-4 rows populate all 5 non-NULL.

ALTER TABLE sales_returns
  ADD COLUMN IF NOT EXISTS unpaid_reversed BIGINT NULL,
  ADD COLUMN IF NOT EXISTS advance_restored BIGINT NULL,
  ADD COLUMN IF NOT EXISTS exchange_offset_restored BIGINT NULL,
  ADD COLUMN IF NOT EXISTS tender_credit_issued BIGINT NULL,
  ADD COLUMN IF NOT EXISTS funded_outflow BIGINT NULL;

ALTER TABLE sales_returns
  DROP CONSTRAINT IF EXISTS chk_sales_returns_alloc_integrity,
  ADD CONSTRAINT chk_sales_returns_alloc_integrity CHECK (
    (
      unpaid_reversed IS NULL
      AND advance_restored IS NULL
      AND exchange_offset_restored IS NULL
      AND tender_credit_issued IS NULL
      AND funded_outflow IS NULL
    ) OR (
      unpaid_reversed IS NOT NULL
      AND advance_restored IS NOT NULL
      AND exchange_offset_restored IS NOT NULL
      AND tender_credit_issued IS NOT NULL
      AND funded_outflow IS NOT NULL
      AND unpaid_reversed >= 0
      AND advance_restored >= 0
      AND exchange_offset_restored >= 0
      AND tender_credit_issued >= 0
      AND funded_outflow >= 0
      AND (unpaid_reversed + advance_restored + exchange_offset_restored + tender_credit_issued + funded_outflow = total_amount)
    )
  );

ALTER TABLE mobile_returns
  ADD COLUMN IF NOT EXISTS unpaid_reversed BIGINT NULL,
  ADD COLUMN IF NOT EXISTS advance_restored BIGINT NULL,
  ADD COLUMN IF NOT EXISTS exchange_offset_restored BIGINT NULL,
  ADD COLUMN IF NOT EXISTS tender_credit_issued BIGINT NULL,
  ADD COLUMN IF NOT EXISTS funded_outflow BIGINT NULL;

ALTER TABLE mobile_returns
  DROP CONSTRAINT IF EXISTS chk_mobile_returns_alloc_integrity,
  ADD CONSTRAINT chk_mobile_returns_alloc_integrity CHECK (
    (
      unpaid_reversed IS NULL
      AND advance_restored IS NULL
      AND exchange_offset_restored IS NULL
      AND tender_credit_issued IS NULL
      AND funded_outflow IS NULL
    ) OR (
      unpaid_reversed IS NOT NULL
      AND advance_restored IS NOT NULL
      AND exchange_offset_restored IS NOT NULL
      AND tender_credit_issued IS NOT NULL
      AND funded_outflow IS NOT NULL
      AND unpaid_reversed >= 0
      AND advance_restored >= 0
      AND exchange_offset_restored >= 0
      AND tender_credit_issued >= 0
      AND funded_outflow >= 0
      AND (unpaid_reversed + advance_restored + exchange_offset_restored + tender_credit_issued + funded_outflow = refund_amount)
    )
  );
