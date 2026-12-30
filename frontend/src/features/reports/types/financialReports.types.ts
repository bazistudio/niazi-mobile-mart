/**
 * Live Financial Reports & Closing Types — 1:1 Contract with backend/src/repositories/financial_closing.repo.ts
 *
 * ZERO demo or mock data. All numeric amounts are authoritative PKR values returned by PostgreSQL.
 */

export type FinancialPeriodType = 'DAILY' | 'MONTHLY' | 'ANNUAL';
export type InventoryValuationBasis = 'VERIFIED_SNAPSHOT' | 'LIVE_CURRENT' | 'HISTORICAL_UNAVAILABLE';

export interface PktPeriodBounds {
  period_type: FinancialPeriodType;
  period_key: string;
  start_date_pkt: string;
  end_date_pkt: string;
  start_iso: string;
  end_iso_inclusive: string;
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

export interface ReportBranchOption {
  id: string;
  name: string;
}

export function formatPkr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return 'Unavailable';
  }
  const rounded = Math.round(amount);
  const abs = Math.abs(rounded).toLocaleString('en-PK');
  return rounded < 0 ? `-Rs ${abs}` : `Rs ${abs}`;
}

export function getPktTodayYmd(nowMs: number = Date.now()): string {
  const pkt = new Date(nowMs + 5 * 60 * 60 * 1000);
  const y = pkt.getUTCFullYear();
  const m = String(pkt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(pkt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatPktTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const pkt = new Date(dt.getTime() + 5 * 60 * 60 * 1000);
  const y = pkt.getUTCFullYear();
  const m = String(pkt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(pkt.getUTCDate()).padStart(2, '0');
  const hh = String(pkt.getUTCHours()).padStart(2, '0');
  const mm = String(pkt.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm} PKT`;
}

export function getExceptionTitle(code: string): string {
  switch (code) {
    case 'OPEN_CASH_SESSIONS':
      return 'Open Cash Register Session(s)';
    case 'UNATTRIBUTED_BRANCH_SALES':
      return 'Unattributed Branch Sales (Blocking)';
    case 'NEGATIVE_INVENTORY_BALANCES':
      return 'Negative Inventory Balance(s)';
    case 'HISTORICAL_INVENTORY_SNAPSHOT_UNAVAILABLE':
      return 'Historical Inventory Snapshot Unavailable';
    default:
      return code.replace(/_/g, ' ');
  }
}

export const FULL_MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;
