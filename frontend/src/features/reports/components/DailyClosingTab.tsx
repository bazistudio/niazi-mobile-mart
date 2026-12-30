import React from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Calendar,
  DollarSign,
  RotateCcw,
  TrendingUp,
  BarChart3,
  ReceiptText,
  ShoppingBag,
  ArrowDownToLine,
  ArrowUpFromLine,
  Wallet,
  Boxes,
  Lock,
  CheckCircle2,
} from 'lucide-react';
import { ExecutiveKpiCard } from '@/features/organization/components/dashboard/ExecutiveKpiCard';
import { NmmBadge, NmmButton } from '@/components/nmm-ui';
import {
  formatPkr,
  formatPktTimestamp,
  type DailyClosingReportDto,
} from '../types/financialReports.types';
import { InventoryConfidenceBadge } from './InventoryConfidenceBadge';
import { ReconciliationExceptionsPanel } from './ReconciliationExceptionsPanel';

interface DailyClosingTabProps {
  data: DailyClosingReportDto;
  scopeLabel: string;
  canApprove: boolean;
  onDateChange: (nextDateYmd: string) => void;
  onRequestApprove: () => void;
}

function shiftDateYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export const DailyClosingTab: React.FC<DailyClosingTabProps> = ({
  data,
  scopeLabel,
  canApprove,
  onDateChange,
  onRequestApprove,
}) => {
  const { period, flows, opening_balances, closing_balances, exceptions, closing_record } = data;
  const isClosed = closing_record?.status === 'CLOSED';
  const blockingCount = exceptions.filter((e) => e.severity === 'ERROR').length;
  const totalLiquidFunds = closing_balances.cash_in_drawers + closing_balances.bank_and_digital_balance;

  return (
    <div className="space-y-5">
      {/* Period Controls & Closing Status Bar */}
      <div className="bg-surface rounded-xl border border-border px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <NmmButton
            variant="outline"
            size="sm"
            onClick={() => onDateChange(shiftDateYmd(period.start_date_pkt, -1))}
            aria-label="Previous business day"
            leadingIcon={<ChevronLeft className="w-3.5 h-3.5" />}
          >
            Prev Day
          </NmmButton>

          <div className="inline-flex items-center gap-2 bg-surface-hover/60 border border-border rounded-lg px-2.5 py-1.5">
            <Calendar className="w-3.5 h-3.5 text-primary" />
            <label htmlFor="daily-closing-date" className="sr-only">
              Business date (PKT)
            </label>
            <input
              id="daily-closing-date"
              type="date"
              value={period.start_date_pkt}
              onChange={(e) => e.target.value && onDateChange(e.target.value)}
              className="bg-transparent text-xs font-bold text-text-primary focus:outline-none tabular-nums"
            />
          </div>

          <NmmButton
            variant="outline"
            size="sm"
            onClick={() => onDateChange(shiftDateYmd(period.start_date_pkt, 1))}
            aria-label="Next business day"
            trailingIcon={<ChevronRight className="w-3.5 h-3.5" />}
          >
            Next Day
          </NmmButton>

          <span className="text-xs text-text-muted hidden sm:inline">
            {period.start_date_pkt} (00:00–23:59 PKT)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <NmmBadge status={data.cash_session_status === 'CLOSED' ? 'success' : 'warning'} dot>
            Cash Register: {data.cash_session_status}
          </NmmBadge>
          <NmmBadge status={isClosed ? 'success' : 'info'} dot>
            Daily Status: {isClosed ? 'CLOSED' : 'OPEN'}
          </NmmBadge>
        </div>
      </div>

      {/* Category 1: Daily Performance Flows (Row 1 — 5 KPI Cards) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-[11px] font-bold uppercase tracking-wider text-text-secondary">
            1. Daily Performance Flows (P&amp;L Activity)
          </h2>
          <span className="text-[11px] text-text-muted">
            Net Operating Result:{' '}
            <strong className={flows.net_operating_result >= 0 ? 'text-success tabular-nums' : 'text-danger tabular-nums'}>
              {formatPkr(flows.net_operating_result)}
            </strong>
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          <ExecutiveKpiCard
            title="Invoiced Sales"
            value={formatPkr(flows.invoiced_sales)}
            subtitle={`${flows.invoice_count} invoices • Disc ${formatPkr(flows.discounts)}`}
            icon={<DollarSign className="w-4 h-4" />}
            accentColor="teal"
          />
          <ExecutiveKpiCard
            title="Sales Returns"
            value={formatPkr(flows.sales_returns)}
            subtitle={`${flows.returns_count} completed return(s)`}
            icon={<RotateCcw className="w-4 h-4" />}
            accentColor="amber"
          />
          <ExecutiveKpiCard
            title="Net Sales Revenue"
            value={formatPkr(flows.net_sales_revenue)}
            subtitle="Invoiced − Discounts − Returns"
            icon={<TrendingUp className="w-4 h-4" />}
            accentColor="emerald"
          />
          <ExecutiveKpiCard
            title="Gross Profit"
            value={formatPkr(flows.gross_profit)}
            subtitle={`Margin ${flows.gross_margin_pct.toFixed(1)}% (Net − COGS)`}
            icon={<BarChart3 className="w-4 h-4" />}
            accentColor="blue"
          />
          <ExecutiveKpiCard
            title="Operating Expenses"
            value={formatPkr(flows.operating_expenses)}
            subtitle={`${flows.expense_count} completed OPEX entries`}
            icon={<ReceiptText className="w-4 h-4" />}
            accentColor="rose"
          />
        </div>
      </div>

      {/* Category 2: Procurement & End-of-Day Financial Positions (Row 2 — 5 KPI Cards) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-[11px] font-bold uppercase tracking-wider text-text-secondary">
            2. Procurement &amp; Closing Financial Positions (Balance Sheet)
          </h2>
          <InventoryConfidenceBadge basis={closing_balances.inventory_valuation_basis} compact />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          <ExecutiveKpiCard
            title="Purchases (Separate)"
            value={formatPkr(flows.purchases_total)}
            subtitle={`Paid ${formatPkr(flows.purchases_paid_at_receipt)} • Credit ${formatPkr(flows.purchases_credit_created)}`}
            icon={<ShoppingBag className="w-4 h-4" />}
            accentColor="amber"
          />
          <ExecutiveKpiCard
            title="Customer Receivables"
            value={formatPkr(closing_balances.customer_receivables_dr)}
            subtitle={`Advances (CR): ${formatPkr(closing_balances.customer_advances_cr)}`}
            icon={<ArrowDownToLine className="w-4 h-4" />}
            accentColor="blue"
          />
          <ExecutiveKpiCard
            title="Supplier Payables"
            value={formatPkr(closing_balances.supplier_payables)}
            subtitle={`Paid today: ${formatPkr(flows.supplier_payments)}`}
            icon={<ArrowUpFromLine className="w-4 h-4" />}
            accentColor="rose"
          />
          <ExecutiveKpiCard
            title="Cash & Bank / Digital"
            value={formatPkr(totalLiquidFunds)}
            subtitle={`Drawer ${formatPkr(closing_balances.cash_in_drawers)} • Bank ${formatPkr(closing_balances.bank_and_digital_balance)}`}
            icon={<Wallet className="w-4 h-4" />}
            accentColor="emerald"
          />
          <ExecutiveKpiCard
            title="Inventory Valuation"
            value={
              closing_balances.inventory_valuation_wac !== null
                ? formatPkr(closing_balances.inventory_valuation_wac)
                : 'Unavailable'
            }
            subtitle={
              closing_balances.inventory_valuation_basis === 'LIVE_CURRENT'
                ? 'Live Current WAC (Not Historical)'
                : closing_balances.inventory_valuation_basis === 'VERIFIED_SNAPSHOT'
                  ? 'Verified Closing Snapshot'
                  : 'No historical snapshot for date'
            }
            icon={<Boxes className="w-4 h-4" />}
            accentColor="slate"
          />
        </div>
      </div>

      {/* Main 7/5 Operational Grid: Activity Statement (Left) + Cash/Exceptions/Approval (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left 7 Columns: Structured Daily Financial Activity Statement */}
        <div className="xl:col-span-7 bg-surface rounded-xl border border-border overflow-hidden">
          <div className="px-4 py-3 border-b border-border flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-text-primary">Daily Financial Activity Statement</h3>
              <p className="text-[11px] text-text-muted">
                P&amp;L revenue flows separated strictly from purchases, collections, and supplier disbursements
              </p>
            </div>
            <NmmBadge status="neutral">{scopeLabel}</NmmBadge>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-border bg-surface-hover/60 text-[11px] font-bold uppercase text-text-secondary">
                  <th className="py-2.5 px-4">Accounting Line</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-4 text-right">Amount (PKR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                <tr>
                  <td className="py-2.5 px-4 font-medium text-text-primary">
                    Invoiced Sales ({flows.invoice_count} invoices)
                  </td>
                  <td className="py-2.5 px-3 text-text-muted">Gross Revenue</td>
                  <td className="py-2.5 px-4 text-right font-semibold tabular-nums">{formatPkr(flows.invoiced_sales)}</td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 text-text-secondary pl-6">Less: Invoice Discounts</td>
                  <td className="py-2.5 px-3 text-text-muted">Deduction</td>
                  <td className="py-2.5 px-4 text-right tabular-nums text-danger">-{formatPkr(flows.discounts)}</td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 text-text-secondary pl-6">
                    Less: Completed Returns ({flows.returns_count})
                  </td>
                  <td className="py-2.5 px-3 text-text-muted">Deduction</td>
                  <td className="py-2.5 px-4 text-right tabular-nums text-danger">-{formatPkr(flows.sales_returns)}</td>
                </tr>
                <tr className="bg-surface-hover/40 font-bold">
                  <td className="py-2.5 px-4 text-text-primary">Net Sales Revenue</td>
                  <td className="py-2.5 px-3 text-primary">Net Revenue</td>
                  <td className="py-2.5 px-4 text-right tabular-nums text-text-primary">{formatPkr(flows.net_sales_revenue)}</td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 text-text-secondary pl-6">Less: Cost of Goods Sold (COGS)</td>
                  <td className="py-2.5 px-3 text-text-muted">Attributed Cost</td>
                  <td className="py-2.5 px-4 text-right tabular-nums text-danger">-{formatPkr(flows.total_cogs)}</td>
                </tr>
                <tr className="bg-surface-hover/40 font-bold">
                  <td className="py-2.5 px-4 text-text-primary">
                    Gross Profit ({flows.gross_margin_pct.toFixed(1)}% margin)
                  </td>
                  <td className="py-2.5 px-3 text-info">Profitability</td>
                  <td className="py-2.5 px-4 text-right tabular-nums text-info">{formatPkr(flows.gross_profit)}</td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 text-text-secondary pl-6">
                    Less: Operating Expenses ({flows.expense_count} entries)
                  </td>
                  <td className="py-2.5 px-3 text-text-muted">OPEX</td>
                  <td className="py-2.5 px-4 text-right tabular-nums text-danger">-{formatPkr(flows.operating_expenses)}</td>
                </tr>
                <tr className="bg-success-light/30 font-extrabold">
                  <td className="py-3 px-4 text-text-primary">Net Operating Result (Daily P&amp;L)</td>
                  <td className="py-3 px-3 text-success">Gross Profit − OPEX</td>
                  <td className="py-3 px-4 text-right tabular-nums text-success">{formatPkr(flows.net_operating_result)}</td>
                </tr>

                {/* Separate Non-OPEX Cash & Procurement Flows */}
                <tr className="bg-surface-hover/60">
                  <td colSpan={3} className="py-2 px-4 text-[11px] font-bold uppercase tracking-wider text-text-secondary">
                    Non-OPEX Procurement &amp; Settlement Flows (Tracked Separately)
                  </td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 font-medium text-text-primary">
                    Inventory Purchases ({flows.purchases_count} bills)
                  </td>
                  <td className="py-2.5 px-3 text-text-muted">
                    Paid {formatPkr(flows.purchases_paid_at_receipt)} / Credit {formatPkr(flows.purchases_credit_created)}
                  </td>
                  <td className="py-2.5 px-4 text-right font-semibold tabular-nums text-warning">
                    {formatPkr(flows.purchases_total)}
                  </td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 font-medium text-text-primary">
                    Customer Collections ({flows.customer_collections_count} receipts)
                  </td>
                  <td className="py-2.5 px-3 text-text-muted">Receivable Settlement</td>
                  <td className="py-2.5 px-4 text-right font-semibold tabular-nums text-success">
                    {formatPkr(flows.customer_collections)}
                  </td>
                </tr>
                <tr>
                  <td className="py-2.5 px-4 font-medium text-text-primary">
                    Supplier Payments ({flows.supplier_payments_count} disbursements)
                  </td>
                  <td className="py-2.5 px-3 text-text-muted">Payable Settlement</td>
                  <td className="py-2.5 px-4 text-right font-semibold tabular-nums text-text-primary">
                    {formatPkr(flows.supplier_payments)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        {/* Right 5 Columns: Cash/Digital Reconciliation + Exceptions + Approval Card */}
        <div className="xl:col-span-5 space-y-4">
          {/* Cash & Digital Reconciliation */}
          <div className="bg-surface rounded-xl border border-border p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-text-primary">Cash &amp; Bank / Digital Reconciliation</h3>
              <NmmBadge status="neutral">PKT Cutoff</NmmBadge>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-surface-hover/50 border border-border space-y-1.5">
                <div className="font-bold text-text-primary">Cash Drawer</div>
                <div className="flex justify-between">
                  <span className="text-text-muted">Opening</span>
                  <span className="tabular-nums font-medium">{formatPkr(opening_balances.cash_in_drawers)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-text-muted">Cash In</span>
                  <span className="tabular-nums text-success">+{formatPkr(flows.cash_inflow)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-text-muted">Cash Out</span>
                  <span className="tabular-nums text-danger">-{formatPkr(flows.cash_outflow)}</span>
                </div>
                <div className="flex justify-between pt-1.5 border-t border-border font-bold">
                  <span className="text-text-primary">Closing</span>
                  <span className="tabular-nums text-text-primary">{formatPkr(closing_balances.cash_in_drawers)}</span>
                </div>
              </div>

              <div className="p-3 rounded-lg bg-surface-hover/50 border border-border space-y-1.5">
                <div className="font-bold text-text-primary">Bank &amp; Digital</div>
                <div className="flex justify-between">
                  <span className="text-text-muted">Opening</span>
                  <span className="tabular-nums font-medium">{formatPkr(opening_balances.bank_and_digital_balance)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-text-muted">Digital In</span>
                  <span className="tabular-nums text-success">+{formatPkr(flows.digital_inflow)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-text-muted">Digital Out</span>
                  <span className="tabular-nums text-danger">-{formatPkr(flows.digital_outflow)}</span>
                </div>
                <div className="flex justify-between pt-1.5 border-t border-border font-bold">
                  <span className="text-text-primary">Closing</span>
                  <span className="tabular-nums text-text-primary">{formatPkr(closing_balances.bank_and_digital_balance)}</span>
                </div>
              </div>
            </div>

            <div className="text-[11px] text-text-secondary bg-surface-hover/40 border border-border rounded-lg px-3 py-2">
              <strong>Inventory Basis:</strong> {closing_balances.inventory_valuation_note}
            </div>
          </div>

          {/* Reconciliation Exceptions */}
          <ReconciliationExceptionsPanel exceptions={exceptions} />

          {/* Closing Approval Action Card */}
          <div className="bg-surface rounded-xl border border-border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-xs">
              <div className="font-bold text-text-primary flex items-center gap-1.5">
                {isClosed ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-success" />
                    <span>Daily Closing Approved &amp; Frozen</span>
                  </>
                ) : (
                  <>
                    <Lock className="w-4 h-4 text-primary" />
                    <span>End-of-Day Closing Approval</span>
                  </>
                )}
              </div>
              <p className="text-text-muted mt-0.5">
                {isClosed && closing_record
                  ? `Approved by ${closing_record.approved_by_name || closing_record.approved_by} on ${formatPktTimestamp(closing_record.approved_at)}`
                  : `Freezes an immutable SHA-256 closing snapshot for ${period.start_date_pkt}.`}
              </p>
            </div>
            <NmmButton
              variant="primary"
              size="sm"
              disabled={!canApprove || isClosed || blockingCount > 0}
              onClick={onRequestApprove}
              leadingIcon={<Lock className="w-3.5 h-3.5" />}
            >
              {isClosed
                ? 'Closed'
                : !canApprove
                  ? 'Admin Only'
                  : blockingCount > 0
                    ? `Blocked (${blockingCount})`
                    : 'Approve Daily Closing'}
            </NmmButton>
          </div>
        </div>
      </div>
    </div>
  );
};
