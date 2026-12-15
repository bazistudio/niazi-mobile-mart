-- ============================================================================
-- Migration 069: Persistent Organization-Wide Customer Recovery List
-- ============================================================================
-- Purpose:
--   1. Persist organization-wide customer recovery list memberships across
--      sessions, refreshes, days, and authorized roles (ADMIN, SHOP_ADMIN,
--      MANAGER, CASHIER, SALESMAN).
--   2. Automatically deactivate active memberships via a DEFERRABLE INITIALLY
--      DEFERRED constraint trigger on public.customer_ledger_entries whenever
--      a customer's authoritative balance (SUM(debit) - SUM(credit)) reaches
--      <= 0 at transaction commit time.
--   3. Prevent automatic reactivation: once deactivated (BALANCE_CLEARED or
--      MANUAL), a customer must be explicitly marked again to reappear.
--
-- Concurrency Note:
--   All recovery membership mutations (mark, unmark) and the deferred ledger
--   trigger acquire the same transaction-scoped advisory lock:
--     pg_advisory_xact_lock(hashtext('nmm_recovery'), hashtext(customer_id))
--   BEFORE checking membership or aggregating balance.
--   Future multi-customer batch transactions that write to
--   customer_ledger_entries must pre-acquire all affected customer advisory
--   locks in lexicographical customer_id order before writing ledger rows.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.customer_recovery_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id TEXT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  marked_by_user_id TEXT NOT NULL,
  marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unmarked_by_user_id TEXT,
  unmarked_at TIMESTAMPTZ,
  unmark_reason TEXT CHECK (unmark_reason IS NULL OR unmark_reason IN ('MANUAL', 'BALANCE_CLEARED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce at most one active recovery membership per customer while allowing
-- full historical audit rows (is_active = FALSE) for prior cycles.
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_recovery_active
  ON public.customer_recovery_memberships (customer_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_customer_recovery_customer_id
  ON public.customer_recovery_memberships (customer_id);

-- Deferred constraint trigger function: evaluates final authoritative balance
-- at COMMIT time using the shared advisory lock protocol.
CREATE OR REPLACE FUNCTION public.fn_deactivate_recovery_on_zero_balance()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_customer_ids TEXT[] := ARRAY[]::TEXT[];
  v_cid TEXT;
  v_balance BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.customer_id IS NOT NULL THEN
      v_customer_ids := ARRAY[NEW.customer_id];
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.customer_id IS NOT NULL THEN
      v_customer_ids := ARRAY[OLD.customer_id];
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.customer_id IS NOT NULL AND NEW.customer_id IS NOT NULL AND OLD.customer_id <> NEW.customer_id THEN
      -- Deterministic lexicographical lock order when customer_id changes
      IF OLD.customer_id < NEW.customer_id THEN
        v_customer_ids := ARRAY[OLD.customer_id, NEW.customer_id];
      ELSE
        v_customer_ids := ARRAY[NEW.customer_id, OLD.customer_id];
      END IF;
    ELSIF NEW.customer_id IS NOT NULL THEN
      v_customer_ids := ARRAY[NEW.customer_id];
    ELSIF OLD.customer_id IS NOT NULL THEN
      v_customer_ids := ARRAY[OLD.customer_id];
    END IF;
  END IF;

  FOREACH v_cid IN ARRAY v_customer_ids LOOP
    -- Lock FIRST to serialize with concurrent mark/unmark API transactions
    PERFORM pg_advisory_xact_lock(hashtext('nmm_recovery'), hashtext(v_cid));

    -- Fast path after lock: skip ledger aggregation if customer is not actively marked
    IF EXISTS (
      SELECT 1
      FROM public.customer_recovery_memberships
      WHERE customer_id = v_cid
        AND is_active = TRUE
    ) THEN
      SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT
        INTO v_balance
      FROM public.customer_ledger_entries
      WHERE customer_id = v_cid;

      IF v_balance <= 0 THEN
        UPDATE public.customer_recovery_memberships
        SET
          is_active = FALSE,
          unmarked_at = NOW(),
          unmark_reason = 'BALANCE_CLEARED',
          updated_at = NOW()
        WHERE customer_id = v_cid
          AND is_active = TRUE;
      END IF;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_recovery_zero_balance ON public.customer_ledger_entries;

CREATE CONSTRAINT TRIGGER trg_customer_recovery_zero_balance
  AFTER INSERT OR UPDATE OR DELETE
  ON public.customer_ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_deactivate_recovery_on_zero_balance();
