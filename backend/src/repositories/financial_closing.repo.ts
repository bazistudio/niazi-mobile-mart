/**
 * PKT-Aware Financial Closing & Reporting Repository (Phase 1.1)
 *
 * Reuses existing authoritative accounting tables and profit.repo.ts::getProfitSummary()
 * without creating a competing accounting engine.
 *
 * Accounting Invariants:
 *  - All date boundaries are computed strictly in Pakistan Standard Time (Asia/Karachi, UTC+05:00)
 *    using half-open ranges [startIso, nextStartIso) so Cloud Run UTC servers never shift day/year cutoffs.
 *  - Flow metrics (sales, returns, COGS, gross profit, expenses, purchases, collections, supplier payments)
 *    sum across days/months.
 *  - Balance-sheet metrics (receivables, payables, cash, bank/digital, inventory valuation) are point-in-time
 *    positions that carry forward (Opening -> Closing) and are NEVER summed across months.
 *  - Purchases are reported separately from Operating Expenses and NEVER double-counted with COGS.
 *  - Historical inventory valuation is NEVER fabricated from live stock tables; pre-snapshot historical
 *    periods explicitly report valuation_basis = 'HISTORICAL_UNAVAILABLE' (or 'LIVE_CURRENT' only for today).
 */

import crypto from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { getProfitSummary } from './profit.repo';

export const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
export const PKT_TIMEZONE = 'Asia/Karachi';

export type FinancialPeriodType = 'DAILY' | 'MONTHLY' | 'ANNUAL';
export type InventoryValuationBasis = 'VERIFIED_SNAPSHOT' | 'LIVE_CURRENT' | 'HISTORICAL_UNAVAILABLE';

export interface PktPeriodBounds {
  period_type: FinancialPeriodType;
  period_key: string;
  start_date_pkt: string;
  end_date_pkt: string;
  /** Inclusive PKT 00:00:00.000 expressed in UTC ISO */
  start_iso: string;
  /** Inclusive PKT 23:59:59.999 expressed in UTC ISO (for legacy <= helpers like getProfitSummary) */
  end_iso_inclusive: string;
  /** Exclusive next-period PKT 00:00:00.000 expressed in UTC ISO (canonical half-open upper bound) */
  next_start_iso: string;
}

export interface FinancialReconciliationException {
  code: string;
  severity: 'WARNING' | 'ERROR';
  message: string;
  count: number;
}

export interface PeriodFlowMetrics {
  invoiced_sales: number;
  discounts: number;
  sales_returns: number;
  returns_count: number;
  invoice_count: number;
  net_sales_revenue: number;
  total_cogs: number;
  gross_profit: number;
  gross_margin_pct: number;
  operating_expenses: number;
  expense_count: number;
  /** Gross Profit - Operating Expenses (Purchases are NOT subtracted here; cost is in COGS) */
  net_operating_result: number;
  purchases_total: number;
  purchases_paid_at_receipt: number;
  purchases_credit_created: number;
  purchases_count: number;
  customer_collections: number;
  customer_collections_count: number;
  supplier_payments: number;
  supplier_payments_count: number;
  cash_inflow: number;
  cash_outflow: number;
  digital_inflow: number;
  digital_outflow: number;
}

export interface BalanceSheetSnapshot {
  customer_receivables_dr: number;
  customer_advances_cr: number;
  customer_net_balance: number;
  supplier_payables: number;
  cash_in_drawers: number;
  bank_and_digital_balance: number;
  inventory_valuation_wac: number | null;
  inventory_catalog_wac: number | null;
  inventory_mobile_cost: number | null;
  inventory_valuation_basis: InventoryValuationBasis;
  inventory_valuation_note: string;
}

export interface ClosingRecordSummary {
  id: string;
  organization_id: string;
  branch_id: string | null;
  branch_name?: string;
  period_type: FinancialPeriodType;
  period_key: string;
  status: 'CLOSED' | 'REOPENED';
  snapshot_hash: string;
  exception_count: number;
  approved_by: string;
  approved_by_name?: string;
  approved_at: string;
  reopened_by: string | null;
  reopened_by_name?: string | null;
  reopened_at: string | null;
  reopen_reason: string | null;
  notes: string | null;
}

export interface ClosingEventDto {
  id: string;
  closing_id: string;
  action: 'APPROVED' | 'REOPENED';
  actor_user_id: string;
  actor_name: string;
  reason: string | null;
  snapshot_hash: string;
  created_at: string;
}

export interface ClosingRecordDetailDto extends ClosingRecordSummary {
  snapshot_json: DailyClosingReportDto | MonthlyLedgerReportDto | AnnualClosingReportDto | Record<string, unknown>;
  carry_forward_json: BalanceSheetSnapshot | Record<string, unknown>;
  events: ClosingEventDto[];
}

export interface DailyClosingReportDto {
  period: PktPeriodBounds;
  organization_id: string;
  branch_id: string | null;
  scope: 'BRANCH' | 'ORGANIZATION';
  cash_session_status: 'OPEN' | 'CLOSED';
  opening_balances: BalanceSheetSnapshot;
  flows: PeriodFlowMetrics;
  closing_balances: BalanceSheetSnapshot;
  exceptions: FinancialReconciliationException[];
  closing_record: ClosingRecordSummary | null;
}

export interface MonthlyDayRowDto {
  date_pkt: string;
  invoiced_sales: number;
  discounts: number;
  sales_returns: number;
  net_sales: number;
  operating_expenses: number;
  purchases_total: number;
  customer_collections: number;
  supplier_payments: number;
}

export interface MonthlyLedgerReportDto {
  period: PktPeriodBounds;
  year: number;
  month: number;
  organization_id: string;
  branch_id: string | null;
  scope: 'BRANCH' | 'ORGANIZATION';
  opening_balances: BalanceSheetSnapshot;
  flows: PeriodFlowMetrics;
  closing_balances: BalanceSheetSnapshot;
  daily_breakdown: MonthlyDayRowDto[];
  exceptions: FinancialReconciliationException[];
  closing_record: ClosingRecordSummary | null;
}

export interface AnnualMonthSummaryDto {
  month: number;
  period_key: string;
  label: string;
  flows: PeriodFlowMetrics;
  closing_balances: BalanceSheetSnapshot;
  closing_status: 'CLOSED' | 'OPEN';
}

export interface AnnualClosingReportDto {
  period: PktPeriodBounds;
  year: number;
  organization_id: string;
  branch_id: string | null;
  scope: 'BRANCH' | 'ORGANIZATION';
  months: AnnualMonthSummaryDto[];
  annual_flows: PeriodFlowMetrics;
  opening_balances: BalanceSheetSnapshot;
  closing_balances: BalanceSheetSnapshot;
  next_year_carry_forward: {
    target_year: number;
    effective_date_pkt: string;
    opening_balances: BalanceSheetSnapshot;
  };
  exceptions: FinancialReconciliationException[];
  closing_record: ClosingRecordSummary | null;
}

export class FinancialClosingRepoError extends Error {
  constructor(message: string, public readonly statusCode: number = 400) {
    super(message);
    this.name = 'FinancialClosingRepoError';
  }
}

// ─── Strict PKT (Asia/Karachi, UTC+05:00) Date Boundary Helpers ──────────────

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function getDaysInCalendarMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

export function getPktTodayYmd(nowMs: number = Date.now()): string {
  const pkt = new Date(nowMs + PKT_OFFSET_MS);
  return `${pkt.getUTCFullYear()}-${pad2(pkt.getUTCMonth() + 1)}-${pad2(pkt.getUTCDate())}`;
}

function pktMidnightUtcMs(year: number, month1To12: number, day: number): number {
  return Date.UTC(year, month1To12 - 1, day, 0, 0, 0, 0) - PKT_OFFSET_MS;
}

/**
 * Computes strict Asia/Karachi (UTC+05:00) half-open bounds [start_iso, next_start_iso)
 * for a single YYYY-MM-DD business date. Never uses server-local timezone.
 */
export function pktDayBounds(ymd: string): PktPeriodBounds {
  const trimmed = String(ymd || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new FinancialClosingRepoError(`Invalid date '${ymd}'. Expected YYYY-MM-DD.`, 400);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > getDaysInCalendarMonth(year, month)) {
    throw new FinancialClosingRepoError(`Calendar date '${ymd}' is out of range.`, 400);
  }

  const startMs = pktMidnightUtcMs(year, month, day);
  const nextStartMs = startMs + 86_400_000;
  return {
    period_type: 'DAILY',
    period_key: trimmed,
    start_date_pkt: trimmed,
    end_date_pkt: trimmed,
    start_iso: new Date(startMs).toISOString(),
    end_iso_inclusive: new Date(nextStartMs - 1).toISOString(),
    next_start_iso: new Date(nextStartMs).toISOString(),
  };
}

/**
 * Computes strict Asia/Karachi (UTC+05:00) half-open bounds for YYYY-MM.
 */
export function pktMonthBounds(yyyyMm: string): PktPeriodBounds {
  const trimmed = String(yyyyMm || '').trim();
  const match = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new FinancialClosingRepoError(`Invalid month '${yyyyMm}'. Expected YYYY-MM.`, 400);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new FinancialClosingRepoError(`Month '${yyyyMm}' is out of range.`, 400);
  }

  const daysInMonth = getDaysInCalendarMonth(year, month);
  const startMs = pktMidnightUtcMs(year, month, 1);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextStartMs = pktMidnightUtcMs(nextYear, nextMonth, 1);

  return {
    period_type: 'MONTHLY',
    period_key: trimmed,
    start_date_pkt: `${year}-${pad2(month)}-01`,
    end_date_pkt: `${year}-${pad2(month)}-${pad2(daysInMonth)}`,
    start_iso: new Date(startMs).toISOString(),
    end_iso_inclusive: new Date(nextStartMs - 1).toISOString(),
    next_start_iso: new Date(nextStartMs).toISOString(),
  };
}

/**
 * Computes strict Asia/Karachi (UTC+05:00) half-open bounds for YYYY.
 */
export function pktYearBounds(yearInput: number | string): PktPeriodBounds {
  const trimmed = String(yearInput ?? '').trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new FinancialClosingRepoError(`Invalid year '${yearInput}'. Expected YYYY.`, 400);
  }
  const year = Number(trimmed);
  if (year < 2000 || year > 2100) {
    throw new FinancialClosingRepoError(`Year '${year}' is out of supported range (2000-2100).`, 400);
  }
  const startMs = pktMidnightUtcMs(year, 1, 1);
  const nextStartMs = pktMidnightUtcMs(year + 1, 1, 1);
  return {
    period_type: 'ANNUAL',
    period_key: trimmed,
    start_date_pkt: `${year}-01-01`,
    end_date_pkt: `${year}-12-31`,
    start_iso: new Date(startMs).toISOString(),
    end_iso_inclusive: new Date(nextStartMs - 1).toISOString(),
    next_start_iso: new Date(nextStartMs).toISOString(),
  };
}

/**
 * Pure reconciliation helper: sums monthly FLOW metrics into annual totals,
 * while taking balance-sheet positions strictly from 31 December (NEVER summing balances).
 */
export function reconcileAnnualFlowsFromMonths(months: AnnualMonthSummaryDto[]): PeriodFlowMetrics {
  const sum = (getter: (m: AnnualMonthSummaryDto) => number) =>
    months.reduce((acc, m) => acc + getter(m), 0);

  const invoiced_sales = sum((m) => m.flows.invoiced_sales);
  const discounts = sum((m) => m.flows.discounts);
  const sales_returns = sum((m) => m.flows.sales_returns);
  const returns_count = sum((m) => m.flows.returns_count);
  const invoice_count = sum((m) => m.flows.invoice_count);
  const net_sales_revenue = sum((m) => m.flows.net_sales_revenue);
  const total_cogs = sum((m) => m.flows.total_cogs);
  const gross_profit = net_sales_revenue - total_cogs;
  const gross_margin_pct =
    net_sales_revenue > 0 ? Number(((gross_profit / net_sales_revenue) * 100).toFixed(2)) : 0;
  const operating_expenses = sum((m) => m.flows.operating_expenses);
  const expense_count = sum((m) => m.flows.expense_count);
  const net_operating_result = gross_profit - operating_expenses;

  return {
    invoiced_sales,
    discounts,
    sales_returns,
    returns_count,
    invoice_count,
    net_sales_revenue,
    total_cogs,
    gross_profit,
    gross_margin_pct,
    operating_expenses,
    expense_count,
    net_operating_result,
    purchases_total: sum((m) => m.flows.purchases_total),
    purchases_paid_at_receipt: sum((m) => m.flows.purchases_paid_at_receipt),
    purchases_credit_created: sum((m) => m.flows.purchases_credit_created),
    purchases_count: sum((m) => m.flows.purchases_count),
    customer_collections: sum((m) => m.flows.customer_collections),
    customer_collections_count: sum((m) => m.flows.customer_collections_count),
    supplier_payments: sum((m) => m.flows.supplier_payments),
    supplier_payments_count: sum((m) => m.flows.supplier_payments_count),
    cash_inflow: sum((m) => m.flows.cash_inflow),
    cash_outflow: sum((m) => m.flows.cash_outflow),
    digital_inflow: sum((m) => m.flows.digital_inflow),
    digital_outflow: sum((m) => m.flows.digital_outflow),
  };
}

// ─── Internal PostgreSQL Aggregation Queries ─────────────────────────────────

function isPostgresUndefinedTableError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '42P01');
}

async function fetchActiveClosingRecord(
  pool: Pool | PoolClient,
  organizationId: string,
  branchId: string | null,
  periodType: FinancialPeriodType,
  periodKey: string
): Promise<ClosingRecordSummary | null> {
  try {
    const res = await pool.query<ClosingRecordSummary>(
      `SELECT c.id, c.organization_id, c.branch_id,
              COALESCE(b.name, 'All Branches (Consolidated)') AS branch_name,
              c.period_type, c.period_key, c.status,
              c.snapshot_hash, c.exception_count,
              c.approved_by,
              COALESCE(NULLIF(u_app.name, ''), u_app.username, c.approved_by) AS approved_by_name,
              c.approved_at,
              c.reopened_by,
              CASE WHEN c.reopened_by IS NOT NULL
                   THEN COALESCE(NULLIF(u_reo.name, ''), u_reo.username, c.reopened_by)
                   ELSE NULL END AS reopened_by_name,
              c.reopened_at, c.reopen_reason, c.notes
       FROM financial_period_closings c
       LEFT JOIN branches b ON b.id = c.branch_id
       LEFT JOIN users u_app ON u_app.id = c.approved_by
       LEFT JOIN users u_reo ON u_reo.id = c.reopened_by
       WHERE c.organization_id = $1
         AND COALESCE(c.branch_id, '__ORG_WIDE__') = COALESCE($2::text, '__ORG_WIDE__')
         AND c.period_type = $3
         AND c.period_key = $4
         AND c.status = 'CLOSED'
       LIMIT 1`,
      [organizationId, branchId, periodType, periodKey]
    );
    return res.rows[0] ?? null;
  } catch (err: unknown) {
    // Pre-Migration-076 deployment compatibility: financial_period_closings is optional for read-only reports
    if (isPostgresUndefinedTableError(err)) return null;
    throw err;
  }
}

async function computePeriodFlows(
  pool: Pool,
  organizationId: string,
  branchId: string | null,
  bounds: PktPeriodBounds
): Promise<PeriodFlowMetrics> {
  // Reuse authoritative profit.repo.ts (handles sales, sale_lines, mobile_sale_items,
  // pos_direct_vouchers, sales_returns, pos_voucher_returns, and mobile_returns).
  // Passing full UTC ISO timestamps bypasses profit.repo.ts's length-10 server-local parser.
  const profit = await getProfitSummary(pool, {
    branch_id: branchId,
    start_date: bounds.start_iso,
    end_date: bounds.end_iso_inclusive,
  });

  const [expRes, purchRes, custPayRes, supPayRes, cashMoveRes, acctMoveRes] = await Promise.all([
    pool.query<{ total: string; cnt: string }>(
      `SELECT COALESCE(SUM(e.amount), 0)::BIGINT AS total, COUNT(*)::BIGINT AS cnt
       FROM expenses e
       JOIN branches b ON b.id = e.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR e.branch_id = $2)
         AND e.status = 'COMPLETED'
         AND e.created_at >= $3 AND e.created_at < $4`,
      [organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ total: string; paid: string; credit: string; cnt: string }>(
      `SELECT COALESCE(SUM(p.total_amount), 0)::BIGINT AS total,
              COALESCE(SUM(p.paid_amount), 0)::BIGINT AS paid,
              COALESCE(SUM(GREATEST(p.total_amount - p.paid_amount, 0)), 0)::BIGINT AS credit,
              COUNT(*)::BIGINT AS cnt
       FROM purchases p
       JOIN branches b ON b.id = p.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR p.branch_id = $2)
         AND p.status = 'COMPLETED'
         AND COALESCE(p.invoice_stage, 'RECEIVED_INVENTORY') != 'DEMAND_DRAFT'
         AND p.created_at >= $3 AND p.created_at < $4`,
      [organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ total: string; cnt: string }>(
      `SELECT COALESCE(SUM(cle.credit), 0)::BIGINT AS total, COUNT(*)::BIGINT AS cnt
       FROM customer_ledger_entries cle
       LEFT JOIN users u ON u.id = cle.performed_by
       LEFT JOIN branches b ON b.id = u.branch_id
       WHERE cle.entry_type = 'PAYMENT'
         AND (b.organization_id = $1 OR u.branch_id IS NULL)
         AND ($2::text IS NULL OR u.branch_id = $2)
         AND cle.created_at >= $3 AND cle.created_at < $4`,
      [organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ total: string; cnt: string }>(
      `SELECT COALESCE(SUM(sle.credit), 0)::BIGINT AS total, COUNT(*)::BIGINT AS cnt
       FROM supplier_ledger_entries sle
       LEFT JOIN users u ON u.id = sle.performed_by
       LEFT JOIN branches b ON b.id = u.branch_id
       WHERE sle.entry_type = 'PAYMENT'
         AND (b.organization_id = $1 OR u.branch_id IS NULL)
         AND ($2::text IS NULL OR u.branch_id = $2)
         AND sle.created_at >= $3 AND sle.created_at < $4`,
      [organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ inflow: string; outflow: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN cm.direction = 'IN' THEN cm.amount ELSE 0 END), 0)::BIGINT AS inflow,
         COALESCE(SUM(CASE WHEN cm.direction = 'OUT' THEN cm.amount ELSE 0 END), 0)::BIGINT AS outflow
       FROM cash_movements cm
       JOIN branches b ON b.id = cm.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR cm.branch_id = $2)
         AND cm.created_at >= $3 AND cm.created_at < $4`,
      [organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ inflow: string; outflow: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN ale.direction = 'IN' THEN ale.amount ELSE 0 END), 0)::BIGINT AS inflow,
         COALESCE(SUM(CASE WHEN ale.direction = 'OUT' THEN ale.amount ELSE 0 END), 0)::BIGINT AS outflow
       FROM account_ledger_entries ale
       WHERE ale.organization_id = $1
         AND ($2::text IS NULL OR ale.branch_id = $2)
         AND ale.created_at >= $3 AND ale.created_at < $4`,
      [organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
  ]);

  const operating_expenses = Number(expRes.rows[0]?.total ?? 0);
  const expense_count = Number(expRes.rows[0]?.cnt ?? 0);

  return {
    invoiced_sales: profit.gross_sales,
    discounts: profit.total_discounts,
    sales_returns: profit.returned_revenue,
    returns_count: profit.returns_count,
    invoice_count: profit.total_invoices,
    net_sales_revenue: profit.net_sales,
    total_cogs: profit.total_cogs,
    gross_profit: profit.gross_profit,
    gross_margin_pct: profit.gross_margin,
    operating_expenses,
    expense_count,
    net_operating_result: profit.gross_profit - operating_expenses,
    purchases_total: Number(purchRes.rows[0]?.total ?? 0),
    purchases_paid_at_receipt: Number(purchRes.rows[0]?.paid ?? 0),
    purchases_credit_created: Number(purchRes.rows[0]?.credit ?? 0),
    purchases_count: Number(purchRes.rows[0]?.cnt ?? 0),
    customer_collections: Number(custPayRes.rows[0]?.total ?? 0),
    customer_collections_count: Number(custPayRes.rows[0]?.cnt ?? 0),
    supplier_payments: Number(supPayRes.rows[0]?.total ?? 0),
    supplier_payments_count: Number(supPayRes.rows[0]?.cnt ?? 0),
    cash_inflow: Number(cashMoveRes.rows[0]?.inflow ?? 0),
    cash_outflow: Number(cashMoveRes.rows[0]?.outflow ?? 0),
    digital_inflow: Number(acctMoveRes.rows[0]?.inflow ?? 0),
    digital_outflow: Number(acctMoveRes.rows[0]?.outflow ?? 0),
  };
}

/**
 * Reconstructs point-in-time balance-sheet positions strictly before `asOfExclusiveIso`.
 * Historical inventory valuation is honestly marked `HISTORICAL_UNAVAILABLE` unless
 * `asOfDatePkt` equals today in PKT (where live current WAC is explicitly labeled `LIVE_CURRENT`).
 */
async function computeBalanceSheetAsOf(
  pool: Pool,
  organizationId: string,
  branchId: string | null,
  asOfExclusiveIso: string,
  asOfDatePkt: string,
  verifiedInventorySnapshot?: {
    total: number;
    catalog: number;
    mobile: number;
  } | null
): Promise<BalanceSheetSnapshot> {
  const [custBalRes, supBalRes, cashBalRes, digitalBalRes] = await Promise.all([
    pool.query<{ receivables: string; advances: string; net: string }>(
      `WITH per_customer AS (
         SELECT cle.customer_id, COALESCE(SUM(cle.debit) - SUM(cle.credit), 0)::BIGINT AS bal
         FROM customer_ledger_entries cle
         LEFT JOIN users u ON u.id = cle.performed_by
         LEFT JOIN branches b ON b.id = u.branch_id
         WHERE (b.organization_id = $1 OR u.branch_id IS NULL)
           AND ($2::text IS NULL OR u.branch_id = $2)
           AND cle.created_at < $3
         GROUP BY cle.customer_id
       )
       SELECT
         COALESCE(SUM(CASE WHEN bal > 0 THEN bal ELSE 0 END), 0)::BIGINT AS receivables,
         COALESCE(SUM(CASE WHEN bal < 0 THEN ABS(bal) ELSE 0 END), 0)::BIGINT AS advances,
         COALESCE(SUM(bal), 0)::BIGINT AS net
       FROM per_customer`,
      [organizationId, branchId, asOfExclusiveIso]
    ),
    pool.query<{ payables: string }>(
      `WITH per_supplier AS (
         SELECT sle.supplier_id, COALESCE(SUM(sle.debit) - SUM(sle.credit), 0)::BIGINT AS bal
         FROM supplier_ledger_entries sle
         LEFT JOIN users u ON u.id = sle.performed_by
         LEFT JOIN branches b ON b.id = u.branch_id
         WHERE (b.organization_id = $1 OR u.branch_id IS NULL)
           AND ($2::text IS NULL OR u.branch_id = $2)
           AND sle.created_at < $3
         GROUP BY sle.supplier_id
       )
       SELECT COALESCE(SUM(CASE WHEN bal > 0 THEN bal ELSE 0 END), 0)::BIGINT AS payables
       FROM per_supplier`,
      [organizationId, branchId, asOfExclusiveIso]
    ),
    pool.query<{ cash_balance: string }>(
      `SELECT (
         COALESCE((
           SELECT SUM(cs.opening_cash) FROM cash_sessions cs
           JOIN branches b ON b.id = cs.branch_id
           WHERE b.organization_id = $1 AND ($2::text IS NULL OR cs.branch_id = $2)
             AND cs.opened_at < $3
         ), 0)
         + COALESCE((
           SELECT SUM(CASE WHEN cm.direction = 'IN' THEN cm.amount ELSE -cm.amount END)
           FROM cash_movements cm
           JOIN branches b ON b.id = cm.branch_id
           WHERE b.organization_id = $1 AND ($2::text IS NULL OR cm.branch_id = $2)
             AND cm.created_at < $3
         ), 0)
       )::BIGINT AS cash_balance`,
      [organizationId, branchId, asOfExclusiveIso]
    ),
    pool.query<{ digital_balance: string }>(
      `SELECT COALESCE(SUM(CASE WHEN ale.direction = 'IN' THEN ale.amount ELSE -ale.amount END), 0)::BIGINT AS digital_balance
       FROM account_ledger_entries ale
       WHERE ale.organization_id = $1
         AND ($2::text IS NULL OR ale.branch_id = $2)
         AND ale.created_at < $3`,
      [organizationId, branchId, asOfExclusiveIso]
    ),
  ]);

  let inventory_valuation_wac: number | null = null;
  let inventory_catalog_wac: number | null = null;
  let inventory_mobile_cost: number | null = null;
  let inventory_valuation_basis: InventoryValuationBasis = 'HISTORICAL_UNAVAILABLE';
  let inventory_valuation_note =
    'No verified historical closing snapshot exists for this date; live stock tables are not substituted for historical inventory.';

  if (verifiedInventorySnapshot) {
    inventory_valuation_wac = verifiedInventorySnapshot.total;
    inventory_catalog_wac = verifiedInventorySnapshot.catalog;
    inventory_mobile_cost = verifiedInventorySnapshot.mobile;
    inventory_valuation_basis = 'VERIFIED_SNAPSHOT';
    inventory_valuation_note = 'Verified inventory WAC preserved in approved period closing snapshot.';
  } else if (asOfDatePkt === getPktTodayYmd()) {
    const [catRes, mobRes] = await Promise.all([
      pool.query<{ total: string }>(
        `SELECT COALESCE(SUM(st.quantity * COALESCE(NULLIF(p.average_cost, 0), p.purchase_price, 0)), 0)::BIGINT AS total
         FROM stock st
         JOIN products p ON p.id = st.product_id
         JOIN branches b ON b.id = st.branch_id
         WHERE b.organization_id = $1
           AND ($2::text IS NULL OR st.branch_id = $2)
           AND st.quantity > 0`,
        [organizationId, branchId]
      ),
      pool.query<{ total: string }>(
        `SELECT COALESCE(SUM(md.cost_price), 0)::BIGINT AS total
         FROM mobile_devices md
         WHERE md.organization_id = $1
           AND ($2::text IS NULL OR md.branch_id = $2)
           AND md.status IN ('IN_STOCK', 'AVAILABLE')`,
        [organizationId, branchId]
      ),
    ]);
    inventory_catalog_wac = Number(catRes.rows[0]?.total ?? 0);
    inventory_mobile_cost = Number(mobRes.rows[0]?.total ?? 0);
    inventory_valuation_wac = inventory_catalog_wac + inventory_mobile_cost;
    inventory_valuation_basis = 'LIVE_CURRENT';
    inventory_valuation_note = 'Live current WAC inventory valuation (will freeze as VERIFIED_SNAPSHOT upon period closing approval).';
  }

  return {
    customer_receivables_dr: Number(custBalRes.rows[0]?.receivables ?? 0),
    customer_advances_cr: Number(custBalRes.rows[0]?.advances ?? 0),
    customer_net_balance: Number(custBalRes.rows[0]?.net ?? 0),
    supplier_payables: Number(supBalRes.rows[0]?.payables ?? 0),
    cash_in_drawers: Number(cashBalRes.rows[0]?.cash_balance ?? 0),
    bank_and_digital_balance: Number(digitalBalRes.rows[0]?.digital_balance ?? 0),
    inventory_valuation_wac,
    inventory_catalog_wac,
    inventory_mobile_cost,
    inventory_valuation_basis,
    inventory_valuation_note,
  };
}

async function computeReconciliationExceptions(
  pool: Pool,
  organizationId: string,
  branchId: string | null,
  bounds: PktPeriodBounds,
  closingBalances: BalanceSheetSnapshot
): Promise<FinancialReconciliationException[]> {
  const exceptions: FinancialReconciliationException[] = [];

  const [openSessRes, unattrSalesRes, negStockRes] = await Promise.all([
    pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::BIGINT AS cnt
       FROM cash_sessions cs
       JOIN branches b ON b.id = cs.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR cs.branch_id = $2)
         AND cs.status = 'OPEN'
         AND cs.opened_at < $3`,
      [organizationId, branchId, bounds.next_start_iso]
    ),
    pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::BIGINT AS cnt
       FROM sales
       WHERE branch_id IS NULL
         AND sale_status != 'VOIDED'
         AND created_at >= $1 AND created_at < $2`,
      [bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::BIGINT AS cnt
       FROM stock st
       JOIN branches b ON b.id = st.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR st.branch_id = $2)
         AND st.quantity < 0`,
      [organizationId, branchId]
    ),
  ]);

  const openSessions = Number(openSessRes.rows[0]?.cnt ?? 0);
  if (openSessions > 0) {
    exceptions.push({
      code: 'OPEN_CASH_SESSIONS',
      severity: 'WARNING',
      message: `${openSessions} cash register session(s) remain OPEN during/before this period.`,
      count: openSessions,
    });
  }

  const unattributedSales = Number(unattrSalesRes.rows[0]?.cnt ?? 0);
  if (unattributedSales > 0) {
    exceptions.push({
      code: 'UNATTRIBUTED_BRANCH_SALES',
      severity: 'ERROR',
      message: `${unattributedSales} sale(s) in this period have NULL branch_id and cannot be cleanly attributed to a branch.`,
      count: unattributedSales,
    });
  }

  const negativeStock = Number(negStockRes.rows[0]?.cnt ?? 0);
  if (negativeStock > 0) {
    exceptions.push({
      code: 'NEGATIVE_INVENTORY_BALANCES',
      severity: 'WARNING',
      message: `${negativeStock} inventory balance row(s) currently have negative quantity.`,
      count: negativeStock,
    });
  }

  if (closingBalances.inventory_valuation_basis === 'HISTORICAL_UNAVAILABLE') {
    exceptions.push({
      code: 'HISTORICAL_INVENTORY_SNAPSHOT_UNAVAILABLE',
      severity: 'WARNING',
      message: 'Verified historical closing inventory snapshot is unavailable for this date.',
      count: 1,
    });
  }

  return exceptions;
}

// ─── Public Reporting & Closing Functions ────────────────────────────────────

export async function getDailyClosingReport(
  pool: Pool,
  params: { organizationId: string; branchId?: string | null; date: string }
): Promise<DailyClosingReportDto> {
  const bounds = pktDayBounds(params.date);
  const branchId = params.branchId?.trim() || null;

  const [flows, opening_balances, closing_balances, closing_record] = await Promise.all([
    computePeriodFlows(pool, params.organizationId, branchId, bounds),
    computeBalanceSheetAsOf(pool, params.organizationId, branchId, bounds.start_iso, ''),
    computeBalanceSheetAsOf(pool, params.organizationId, branchId, bounds.next_start_iso, bounds.end_date_pkt),
    fetchActiveClosingRecord(pool, params.organizationId, branchId, 'DAILY', bounds.period_key),
  ]);

  const exceptions = await computeReconciliationExceptions(
    pool,
    params.organizationId,
    branchId,
    bounds,
    closing_balances
  );

  const cash_session_status: 'OPEN' | 'CLOSED' = exceptions.some((e) => e.code === 'OPEN_CASH_SESSIONS')
    ? 'OPEN'
    : 'CLOSED';

  return {
    period: bounds,
    organization_id: params.organizationId,
    branch_id: branchId,
    scope: branchId ? 'BRANCH' : 'ORGANIZATION',
    cash_session_status,
    opening_balances,
    flows,
    closing_balances,
    exceptions,
    closing_record,
  };
}

export async function getMonthlyLedgerReport(
  pool: Pool,
  params: { organizationId: string; branchId?: string | null; year: number; month: number }
): Promise<MonthlyLedgerReportDto> {
  const yyyyMm = `${params.year}-${pad2(params.month)}`;
  const bounds = pktMonthBounds(yyyyMm);
  const branchId = params.branchId?.trim() || null;

  const [
    flows,
    opening_balances,
    closing_balances,
    closing_record,
    dailySalesRes,
    dailyVoucherSalesRes,
    dailyReturnsRes,
    dailyVoucherRetRes,
    dailyMobileRetRes,
    dailyExpRes,
    dailyPurchRes,
    dailyCustPayRes,
    dailySupPayRes,
  ] = await Promise.all([
    computePeriodFlows(pool, params.organizationId, branchId, bounds),
    computeBalanceSheetAsOf(pool, params.organizationId, branchId, bounds.start_iso, ''),
    computeBalanceSheetAsOf(pool, params.organizationId, branchId, bounds.next_start_iso, bounds.end_date_pkt),
    fetchActiveClosingRecord(pool, params.organizationId, branchId, 'MONTHLY', bounds.period_key),
    pool.query<{ day: string; gross_sales: string; discounts: string }>(
      `SELECT to_char((s.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(s.subtotal), 0)::BIGINT AS gross_sales,
              COALESCE(SUM(s.discount), 0)::BIGINT AS discounts
       FROM sales s
       JOIN branches b ON b.id = s.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR s.branch_id = $2)
         AND s.sale_status != 'VOIDED'
         AND s.created_at >= $3 AND s.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; voucher_sales: string }>(
      `SELECT to_char((v.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(v.voucher_sale_price * v.delivered_qty), 0)::BIGINT AS voucher_sales
       FROM pos_direct_vouchers v
       JOIN branches b ON b.id = v.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR v.branch_id = $2)
         AND v.voucher_type != 'INSTANT_INVENTORY'
         AND v.status != 'CANCELLED'
         AND (v.voucher_type = 'DIRECT_ADVANCE' OR (v.voucher_type = 'PRE_BOOKING' AND v.delivered_qty > 0))
         AND v.created_at >= $3 AND v.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; returns: string }>(
      `SELECT to_char((sr.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(sr.total_amount), 0)::BIGINT AS returns
       FROM sales_returns sr
       JOIN branches b ON b.id = sr.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR sr.branch_id = $2)
         AND sr.status = 'COMPLETED'
         AND sr.created_at >= $3 AND sr.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; returns: string }>(
      `SELECT to_char((vr.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(vr.return_amount), 0)::BIGINT AS returns
       FROM pos_voucher_returns vr
       JOIN branches b ON b.id = vr.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR vr.branch_id = $2)
         AND vr.created_at >= $3 AND vr.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; returns: string }>(
      `SELECT to_char((mr.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(mr.refund_amount), 0)::BIGINT AS returns
       FROM mobile_returns mr
       JOIN branches b ON b.id = mr.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR mr.branch_id = $2)
         AND mr.created_at >= $3 AND mr.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; expenses: string }>(
      `SELECT to_char((e.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(e.amount), 0)::BIGINT AS expenses
       FROM expenses e
       JOIN branches b ON b.id = e.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR e.branch_id = $2)
         AND e.status = 'COMPLETED'
         AND e.created_at >= $3 AND e.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; purchases: string }>(
      `SELECT to_char((p.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(p.total_amount), 0)::BIGINT AS purchases
       FROM purchases p
       JOIN branches b ON b.id = p.branch_id
       WHERE b.organization_id = $1
         AND ($2::text IS NULL OR p.branch_id = $2)
         AND p.status = 'COMPLETED'
         AND COALESCE(p.invoice_stage, 'RECEIVED_INVENTORY') != 'DEMAND_DRAFT'
         AND p.created_at >= $3 AND p.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; collections: string }>(
      `SELECT to_char((cle.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(cle.credit), 0)::BIGINT AS collections
       FROM customer_ledger_entries cle
       LEFT JOIN users u ON u.id = cle.performed_by
       LEFT JOIN branches b ON b.id = u.branch_id
       WHERE cle.entry_type = 'PAYMENT'
         AND (b.organization_id = $1 OR u.branch_id IS NULL)
         AND ($2::text IS NULL OR u.branch_id = $2)
         AND cle.created_at >= $3 AND cle.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
    pool.query<{ day: string; payments: string }>(
      `SELECT to_char((sle.created_at::timestamptz AT TIME ZONE 'Asia/Karachi'), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(sle.credit), 0)::BIGINT AS payments
       FROM supplier_ledger_entries sle
       LEFT JOIN users u ON u.id = sle.performed_by
       LEFT JOIN branches b ON b.id = u.branch_id
       WHERE sle.entry_type = 'PAYMENT'
         AND (b.organization_id = $1 OR u.branch_id IS NULL)
         AND ($2::text IS NULL OR u.branch_id = $2)
         AND sle.created_at >= $3 AND sle.created_at < $4
       GROUP BY 1 ORDER BY 1`,
      [params.organizationId, branchId, bounds.start_iso, bounds.next_start_iso]
    ),
  ]);

  const dayMap = new Map<string, MonthlyDayRowDto>();
  const ensureDay = (day: string) => {
    let row = dayMap.get(day);
    if (!row) {
      row = {
        date_pkt: day,
        invoiced_sales: 0,
        discounts: 0,
        sales_returns: 0,
        net_sales: 0,
        operating_expenses: 0,
        purchases_total: 0,
        customer_collections: 0,
        supplier_payments: 0,
      };
      dayMap.set(day, row);
    }
    return row;
  };
  for (const r of dailySalesRes.rows) {
    if (!r.day) continue;
    const d = ensureDay(r.day);
    d.invoiced_sales += Number(r.gross_sales ?? 0);
    d.discounts += Number(r.discounts ?? 0);
  }
  for (const r of dailyVoucherSalesRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).invoiced_sales += Number(r.voucher_sales ?? 0);
  }
  for (const r of dailyReturnsRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).sales_returns += Number(r.returns ?? 0);
  }
  for (const r of dailyVoucherRetRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).sales_returns += Number(r.returns ?? 0);
  }
  for (const r of dailyMobileRetRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).sales_returns += Number(r.returns ?? 0);
  }
  for (const r of dailyExpRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).operating_expenses += Number(r.expenses ?? 0);
  }
  for (const r of dailyPurchRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).purchases_total += Number(r.purchases ?? 0);
  }
  for (const r of dailyCustPayRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).customer_collections += Number(r.collections ?? 0);
  }
  for (const r of dailySupPayRes.rows) {
    if (!r.day) continue;
    ensureDay(r.day).supplier_payments += Number(r.payments ?? 0);
  }

  for (const d of dayMap.values()) {
    d.net_sales = d.invoiced_sales - d.discounts - d.sales_returns;
  }

  const daily_breakdown = Array.from(dayMap.values()).sort((a, b) => a.date_pkt.localeCompare(b.date_pkt));
  const exceptions = await computeReconciliationExceptions(
    pool,
    params.organizationId,
    branchId,
    bounds,
    closing_balances
  );

  return {
    period: bounds,
    year: params.year,
    month: params.month,
    organization_id: params.organizationId,
    branch_id: branchId,
    scope: branchId ? 'BRANCH' : 'ORGANIZATION',
    opening_balances,
    flows,
    closing_balances,
    daily_breakdown,
    exceptions,
    closing_record,
  };
}

export async function getAnnualClosingReport(
  pool: Pool,
  params: { organizationId: string; branchId?: string | null; year: number }
): Promise<AnnualClosingReportDto> {
  const yearBounds = pktYearBounds(params.year);
  const branchId = params.branchId?.trim() || null;

  const months: AnnualMonthSummaryDto[] = [];
  for (let m = 1; m <= 12; m++) {
    const key = `${params.year}-${pad2(m)}`;
    const mBounds = pktMonthBounds(key);
    const [flows, closing_balances, rec] = await Promise.all([
      computePeriodFlows(pool, params.organizationId, branchId, mBounds),
      computeBalanceSheetAsOf(pool, params.organizationId, branchId, mBounds.next_start_iso, mBounds.end_date_pkt),
      fetchActiveClosingRecord(pool, params.organizationId, branchId, 'MONTHLY', key),
    ]);
    months.push({
      month: m,
      period_key: key,
      label: `${MONTH_LABELS[m - 1]} ${params.year}`,
      flows,
      closing_balances,
      closing_status: rec ? 'CLOSED' : 'OPEN',
    });
  }

  const annual_flows = reconcileAnnualFlowsFromMonths(months);
  const [opening_balances, closing_record] = await Promise.all([
    computeBalanceSheetAsOf(pool, params.organizationId, branchId, yearBounds.start_iso, ''),
    fetchActiveClosingRecord(pool, params.organizationId, branchId, 'ANNUAL', yearBounds.period_key),
  ]);

  // Annual closing balance-sheet position is strictly December 31 closing (NEVER sum of 12 months)
  const closing_balances = months[11].closing_balances;
  const exceptions = await computeReconciliationExceptions(
    pool,
    params.organizationId,
    branchId,
    yearBounds,
    closing_balances
  );

  return {
    period: yearBounds,
    year: params.year,
    organization_id: params.organizationId,
    branch_id: branchId,
    scope: branchId ? 'BRANCH' : 'ORGANIZATION',
    months,
    annual_flows,
    opening_balances,
    closing_balances,
    next_year_carry_forward: {
      target_year: params.year + 1,
      effective_date_pkt: `${params.year + 1}-01-01`,
      opening_balances: closing_balances,
    },
    exceptions,
    closing_record,
  };
}

export async function approveFinancialPeriodClosing(
  pool: Pool,
  params: {
    organizationId: string;
    branchId?: string | null;
    periodType: FinancialPeriodType;
    periodKey: string;
    approvedBy: string;
    notes?: string | null;
  }
): Promise<ClosingRecordSummary> {
  const branchId = params.branchId?.trim() || null;

  let snapshot: DailyClosingReportDto | MonthlyLedgerReportDto | AnnualClosingReportDto;
  let carryForward: BalanceSheetSnapshot;

  if (params.periodType === 'DAILY') {
    snapshot = await getDailyClosingReport(pool, {
      organizationId: params.organizationId,
      branchId,
      date: params.periodKey,
    });
    carryForward = snapshot.closing_balances;
  } else if (params.periodType === 'MONTHLY') {
    const match = /^(\d{4})-(\d{2})$/.exec(params.periodKey);
    if (!match) throw new FinancialClosingRepoError('Invalid period_key for MONTHLY. Expected YYYY-MM.', 400);
    snapshot = await getMonthlyLedgerReport(pool, {
      organizationId: params.organizationId,
      branchId,
      year: Number(match[1]),
      month: Number(match[2]),
    });
    carryForward = snapshot.closing_balances;
  } else {
    if (!/^\d{4}$/.test(params.periodKey)) {
      throw new FinancialClosingRepoError('Invalid period_key for ANNUAL. Expected YYYY.', 400);
    }
    snapshot = await getAnnualClosingReport(pool, {
      organizationId: params.organizationId,
      branchId,
      year: Number(params.periodKey),
    });
    carryForward = snapshot.closing_balances;
  }

  const blockingErrors = snapshot.exceptions.filter((e) => e.severity === 'ERROR');
  if (blockingErrors.length > 0) {
    throw new FinancialClosingRepoError(
      `Cannot approve closing while ${blockingErrors.length} blocking reconciliation error(s) remain unresolved: ${blockingErrors[0].message}`,
      409
    );
  }

  const { v4: uuidv4 } = await import('uuid');
  const closingId = uuidv4();
  const eventId = uuidv4();
  const snapshotStr = JSON.stringify(snapshot);
  const snapshotHash = crypto.createHash('sha256').update(snapshotStr).digest('hex');

  const lockKey = `nmm_fin_close:${params.organizationId}:${branchId ?? '__ORG_WIDE__'}:${params.periodType}:${params.periodKey}`;
  const client: PoolClient = await pool.connect();
  let rollbackErr: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);

    const insertRes = await client.query<ClosingRecordSummary>(
      `INSERT INTO financial_period_closings
         (id, organization_id, branch_id, period_type, period_key, status,
          snapshot_json, carry_forward_json, snapshot_hash, exception_count,
          approved_by, approved_at, notes)
       VALUES ($1, $2, $3, $4, $5, 'CLOSED', $6::jsonb, $7::jsonb, $8, $9, $10, NOW(), $11)
       RETURNING id, organization_id, branch_id, period_type, period_key, status,
                 snapshot_hash, exception_count, approved_by, approved_at,
                 reopened_by, reopened_at, reopen_reason, notes`,
      [
        closingId,
        params.organizationId,
        branchId,
        params.periodType,
        params.periodKey,
        snapshotStr,
        JSON.stringify(carryForward),
        snapshotHash,
        snapshot.exceptions.length,
        params.approvedBy,
        params.notes?.trim() || null,
      ]
    );

    await client.query(
      `INSERT INTO financial_period_closing_events
         (id, closing_id, organization_id, branch_id, period_type, period_key,
          action, actor_user_id, reason, snapshot_hash)
       VALUES ($1, $2, $3, $4, $5, $6, 'APPROVED', $7, $8, $9)`,
      [
        eventId,
        closingId,
        params.organizationId,
        branchId,
        params.periodType,
        params.periodKey,
        params.approvedBy,
        params.notes?.trim() || null,
        snapshotHash,
      ]
    );

    await client.query('COMMIT');
    return insertRes.rows[0];
  } catch (err: any) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    if (err?.code === '23505') {
      throw new FinancialClosingRepoError(
        `Financial period ${params.periodType} ${params.periodKey} is already CLOSED for this scope.`,
        409
      );
    }
    if (err instanceof FinancialClosingRepoError) throw err;
    throw new FinancialClosingRepoError(`Failed to approve financial closing: ${err?.message || err}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}

export async function reopenFinancialPeriodClosing(
  pool: Pool,
  params: {
    organizationId: string;
    closingId: string;
    reopenedBy: string;
    reason: string;
  }
): Promise<ClosingRecordSummary> {
  const cleanReason = params.reason.trim();
  if (cleanReason.length < 5) {
    throw new FinancialClosingRepoError('A reopening reason of at least 5 characters is required.', 400);
  }

  const { v4: uuidv4 } = await import('uuid');
  const eventId = uuidv4();
  const client: PoolClient = await pool.connect();
  let rollbackErr: Error | undefined;

  try {
    await client.query('BEGIN');

    const upd = await client.query<ClosingRecordSummary>(
      `UPDATE financial_period_closings
       SET status = 'REOPENED',
           reopened_by = $3,
           reopened_at = NOW(),
           reopen_reason = $4
       WHERE id = $1
         AND organization_id = $2
         AND status = 'CLOSED'
       RETURNING id, organization_id, branch_id, period_type, period_key, status,
                 snapshot_hash, exception_count, approved_by, approved_at,
                 reopened_by, reopened_at, reopen_reason, notes`,
      [params.closingId, params.organizationId, params.reopenedBy, cleanReason]
    );

    const row = upd.rows[0];
    if (!row) {
      throw new FinancialClosingRepoError('Active CLOSED financial period record not found for this organization.', 404);
    }

    await client.query(
      `INSERT INTO financial_period_closing_events
         (id, closing_id, organization_id, branch_id, period_type, period_key,
          action, actor_user_id, reason, snapshot_hash)
       VALUES ($1, $2, $3, $4, $5, $6, 'REOPENED', $7, $8, $9)`,
      [
        eventId,
        row.id,
        row.organization_id,
        row.branch_id,
        row.period_type,
        row.period_key,
        params.reopenedBy,
        cleanReason,
        row.snapshot_hash,
      ]
    );

    await client.query('COMMIT');
    return row;
  } catch (err: any) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    if (err instanceof FinancialClosingRepoError) throw err;
    throw new FinancialClosingRepoError(`Failed to reopen financial closing: ${err?.message || err}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}

export async function listFinancialPeriodClosings(
  pool: Pool,
  params: {
    organizationId: string;
    branchId?: string | null;
    periodType?: FinancialPeriodType;
    status?: 'CLOSED' | 'REOPENED';
    search?: string;
    limit?: number;
  }
): Promise<ClosingRecordSummary[]> {
  const limit = Math.min(200, Math.max(1, params.limit ?? 50));
  const searchPattern = params.search?.trim() ? `%${params.search.trim()}%` : null;
  try {
    const res = await pool.query<ClosingRecordSummary>(
      `SELECT c.id, c.organization_id, c.branch_id,
              COALESCE(b.name, 'All Branches (Consolidated)') AS branch_name,
              c.period_type, c.period_key, c.status,
              c.snapshot_hash, c.exception_count,
              c.approved_by,
              COALESCE(NULLIF(u_app.name, ''), u_app.username, c.approved_by) AS approved_by_name,
              c.approved_at,
              c.reopened_by,
              CASE WHEN c.reopened_by IS NOT NULL
                   THEN COALESCE(NULLIF(u_reo.name, ''), u_reo.username, c.reopened_by)
                   ELSE NULL END AS reopened_by_name,
              c.reopened_at, c.reopen_reason, c.notes
       FROM financial_period_closings c
       LEFT JOIN branches b ON b.id = c.branch_id
       LEFT JOIN users u_app ON u_app.id = c.approved_by
       LEFT JOIN users u_reo ON u_reo.id = c.reopened_by
       WHERE c.organization_id = $1
         AND ($2::text IS NULL OR c.branch_id = $2)
         AND ($3::text IS NULL OR c.period_type = $3)
         AND ($4::text IS NULL OR c.status = $4)
         AND ($5::text IS NULL OR (
              c.period_key ILIKE $5
              OR c.snapshot_hash ILIKE $5
              OR COALESCE(b.name, 'All Branches (Consolidated)') ILIKE $5
              OR COALESCE(u_app.name, u_app.username, c.approved_by) ILIKE $5
              OR COALESCE(c.notes, '') ILIKE $5
              OR COALESCE(c.reopen_reason, '') ILIKE $5
         ))
       ORDER BY c.approved_at DESC
       LIMIT $6`,
      [
        params.organizationId,
        params.branchId ?? null,
        params.periodType ?? null,
        params.status ?? null,
        searchPattern,
        limit,
      ]
    );
    return res.rows;
  } catch (err: unknown) {
    // Pre-Migration-076 deployment compatibility: history table may not exist prior to DDL
    if (isPostgresUndefinedTableError(err)) return [];
    throw err;
  }
}

export async function getFinancialPeriodClosingDetail(
  pool: Pool,
  params: {
    organizationId: string;
    closingId: string;
    callerIsOrgAdmin: boolean;
    callerBranchId: string | null;
  }
): Promise<ClosingRecordDetailDto> {
  const cleanId = params.closingId.trim();
  if (!cleanId) {
    throw new FinancialClosingRepoError('closing_id is required', 400);
  }

  let row: (ClosingRecordSummary & { snapshot_json: any; carry_forward_json: any }) | undefined;
  try {
    const res = await pool.query<ClosingRecordSummary & { snapshot_json: any; carry_forward_json: any }>(
      `SELECT c.id, c.organization_id, c.branch_id,
              COALESCE(b.name, 'All Branches (Consolidated)') AS branch_name,
              c.period_type, c.period_key, c.status,
              c.snapshot_json, c.carry_forward_json,
              c.snapshot_hash, c.exception_count,
              c.approved_by,
              COALESCE(NULLIF(u_app.name, ''), u_app.username, c.approved_by) AS approved_by_name,
              c.approved_at,
              c.reopened_by,
              CASE WHEN c.reopened_by IS NOT NULL
                   THEN COALESCE(NULLIF(u_reo.name, ''), u_reo.username, c.reopened_by)
                   ELSE NULL END AS reopened_by_name,
              c.reopened_at, c.reopen_reason, c.notes
       FROM financial_period_closings c
       LEFT JOIN branches b ON b.id = c.branch_id
       LEFT JOIN users u_app ON u_app.id = c.approved_by
       LEFT JOIN users u_reo ON u_reo.id = c.reopened_by
       WHERE c.id = $1 AND c.organization_id = $2
       LIMIT 1`,
      [cleanId, params.organizationId]
    );
    row = res.rows[0];
  } catch (err: unknown) {
    if (isPostgresUndefinedTableError(err)) {
      throw new FinancialClosingRepoError('Financial period closing tables are not yet initialized.', 404);
    }
    throw err;
  }

  if (!row) {
    throw new FinancialClosingRepoError('Financial period closing record not found.', 404);
  }

  // Enforce branch scope strictly for non-org-admins: cannot view org-wide or foreign-branch snapshots
  if (!params.callerIsOrgAdmin) {
    if (!params.callerBranchId || row.branch_id !== params.callerBranchId) {
      throw new FinancialClosingRepoError(
        'Access denied: You do not have permission to view this financial closing snapshot.',
        403
      );
    }
  }

  const eventsRes = await pool.query<ClosingEventDto>(
    `SELECT e.id, e.closing_id, e.action, e.actor_user_id,
            COALESCE(NULLIF(u.name, ''), u.username, e.actor_user_id) AS actor_name,
            e.reason, e.snapshot_hash, e.created_at
     FROM financial_period_closing_events e
     LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.closing_id = $1 AND e.organization_id = $2
     ORDER BY e.created_at ASC`,
    [row.id, params.organizationId]
  );

  return {
    ...row,
    events: eventsRes.rows,
  };
}
