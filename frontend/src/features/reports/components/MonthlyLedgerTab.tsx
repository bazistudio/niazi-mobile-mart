import React from 'react';
import { Lock } from 'lucide-react';
import { NmmAlert, NmmBadge, NmmButton, NmmEmptyState } from '@/components/nmm-ui';
import {
  FULL_MONTH_NAMES,
  formatPkr,
  type MonthlyLedgerReportDto,
} from '../types/financialReports.types';
import { InventoryConfidenceBadge } from './InventoryConfidenceBadge';
import { ReconciliationExceptionsPanel } from './ReconciliationExceptionsPanel';

const MONTHS = [
  { num: 1, short: 'Jan' },
  { num: 2, short: 'Feb' },
  { num: 3, short: 'Mar' },
  { num: 4, short: 'Apr' },
  { num: 5, short: 'May' },
  { num: 6, short: 'Jun' },
  { num: 7, short: 'Jul' },
  { num: 8, short: 'Aug' },
  { num: 9, short: 'Sep' },
  { num: 10, short: 'Oct' },
  { num: 11, short: 'Nov' },
  { num: 12, short: 'Dec' },
];

interface MonthlyLedgerTabProps {
  data: MonthlyLedgerReportDto;
  selectedYear: number;
  selectedMonth: number;
  availableYears: number[];
  canApprove: boolean;
  onYearChange: (year: number) => void;
  onMonthChange: (month: number) => void;
  onRequestApprove: () => void;
}

export const MonthlyLedgerTab: React.FC<MonthlyLedgerTabProps> = ({
  data,
  selectedYear,
  selectedMonth,
  availableYears,
  canApprove,
  onYearChange,
  onMonthChange,
  onRequestApprove,
}) => {
  const { opening_balances, flows, closing_balances, daily_breakdown, exceptions, closing_record } = data;
  const isClosed = closing_record?.status === 'CLOSED';
  const blockingCount = exceptions.filter((e) => e.severity === 'ERROR').length;
  const monthLabel = `${FULL_MONTH_NAMES[(data.month || 1) - 1] || 'Month'} ${data.year}`;

  return (
    <div className="space-y-5">
      {/* Year & 12-Month Navigation Strip */}
      <div className="bg-surface rounded-xl border border-border p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <label htmlFor="monthly-ledger-year" className="text-xs font-semibold text-text-secondary">
              Financial Year:
            </label>
            <select
              id="monthly-ledger-year"
              value={selectedYear}
              onChange={(e) => onYearChange(Number(e.target.value))}
              className="px-2.5 py-1.5 text-xs font-bold bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:border-primary"
            >
              {availableYears.map((y) => (
                <option key={y} value={y}>
                  FY {y}
                </option>
              ))}
            </select>
            <NmmBadge status={isClosed ? 'success' : 'info'} dot>
              {monthLabel}: {isClosed ? 'CLOSED' : 'OPEN'}
            </NmmBadge>
          </div>

          <NmmButton
            variant="primary"
            size="sm"
            disabled={!canApprove || isClosed || blockingCount > 0}
            onClick={onRequestApprove}
            leadingIcon={<Lock className="w-3.5 h-3.5" />}
          >
            {isClosed
              ? 'Month Closed'
              : !canApprove
                ? 'Admin Required'
                : blockingCount > 0
                  ? `Blocked (${blockingCount})`
                  : 'Approve Monthly Closing'}
          </NmmButton>
        </div>

        <nav
          aria-label="12-month ledger navigation"
          className="grid grid-cols-4 sm:grid-cols-6 lg:grid-cols-12 gap-1.5"
        >
          {MONTHS.map((m) => {
            const active = m.num === selectedMonth;
            return (
              <button
                key={m.num}
                type="button"
                onClick={() => onMonthChange(m.num)}
                className={`py-1.5 px-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                  active
                    ? 'bg-primary text-white border-primary shadow-xs'
                    : 'bg-surface-hover/50 text-text-secondary border-border hover:text-text-primary hover:border-primary/40'
                }`}
              >
                {m.short}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Explicit Balance-Sheet Non-Summation Accounting Rule */}
      <NmmAlert severity="warning" title="Balance-Sheet Carry-Forward Rule">
        <span className="text-xs text-text-secondary">
          <strong>Balance-sheet positions carry forward. They must not be summed across months.</strong> Monthly flows (Sales, Returns, COGS, OPEX, Purchases, Collections, Supplier Payments) aggregate within the month; Opening &amp; Closing Balances are point-in-time snapshots.
        </span>
      </NmmAlert>

      {/* 3-Band Financial Summary: Opening | Monthly Flows | Closing */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Band 1: Opening Balances */}
        <div className="bg-surface rounded-xl border border-border p-4 space-y-2.5 text-xs">
          <div className="flex items-center justify-between border-b border-border pb-2">
            <h3 className="font-bold text-text-primary uppercase tracking-wider text-[11px]">
              1. Opening Balances (Day 1)
            </h3>
            <NmmBadge status="neutral">Position</NmmBadge>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Customer Receivables (DR)</span>
            <span className="font-semibold tabular-nums">{formatPkr(opening_balances.customer_receivables_dr)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Customer Advances (CR)</span>
            <span className="font-semibold tabular-nums">{formatPkr(opening_balances.customer_advances_cr)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Supplier Payables</span>
            <span className="font-semibold tabular-nums">{formatPkr(opening_balances.supplier_payables)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Cash in Drawers</span>
            <span className="font-semibold tabular-nums">{formatPkr(opening_balances.cash_in_drawers)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Bank &amp; Digital Accounts</span>
            <span className="font-semibold tabular-nums">{formatPkr(opening_balances.bank_and_digital_balance)}</span>
          </div>
          <div className="pt-2 border-t border-border flex items-center justify-between">
            <span className="text-text-secondary">Inventory (WAC)</span>
            <InventoryConfidenceBadge basis={opening_balances.inventory_valuation_basis} compact />
          </div>
        </div>

        {/* Band 2: Monthly Activity Flows */}
        <div className="bg-surface rounded-xl border-2 border-primary/25 p-4 space-y-2.5 text-xs">
          <div className="flex items-center justify-between border-b border-border pb-2">
            <h3 className="font-bold text-primary uppercase tracking-wider text-[11px]">
              2. Monthly Flows ({monthLabel})
            </h3>
            <NmmBadge status="primary">Activity</NmmBadge>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Net Sales Revenue ({flows.invoice_count} inv)</span>
            <span className="font-bold tabular-nums text-text-primary">{formatPkr(flows.net_sales_revenue)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Gross Profit ({flows.gross_margin_pct.toFixed(1)}%)</span>
            <span className="font-bold tabular-nums text-info">{formatPkr(flows.gross_profit)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Operating Expenses (OPEX)</span>
            <span className="font-semibold tabular-nums text-danger">-{formatPkr(flows.operating_expenses)}</span>
          </div>
          <div className="flex justify-between pt-1 border-t border-border">
            <span className="font-bold text-text-primary">Net Operating Result</span>
            <span className="font-extrabold tabular-nums text-success">{formatPkr(flows.net_operating_result)}</span>
          </div>
          <div className="pt-1.5 border-t border-border space-y-1">
            <div className="flex justify-between">
              <span className="text-text-secondary">Purchases (Separate from OPEX)</span>
              <span className="font-semibold tabular-nums text-warning">{formatPkr(flows.purchases_total)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-text-secondary">Customer Collections</span>
              <span className="font-semibold tabular-nums">{formatPkr(flows.customer_collections)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-text-secondary">Supplier Payments</span>
              <span className="font-semibold tabular-nums">{formatPkr(flows.supplier_payments)}</span>
            </div>
          </div>
        </div>

        {/* Band 3: Closing Balances */}
        <div className="bg-surface rounded-xl border border-border p-4 space-y-2.5 text-xs">
          <div className="flex items-center justify-between border-b border-border pb-2">
            <h3 className="font-bold text-text-primary uppercase tracking-wider text-[11px]">
              3. Closing Balances (Month End)
            </h3>
            <NmmBadge status="success">Carry-Forward</NmmBadge>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Customer Receivables (DR)</span>
            <span className="font-semibold tabular-nums">{formatPkr(closing_balances.customer_receivables_dr)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Customer Advances (CR)</span>
            <span className="font-semibold tabular-nums">{formatPkr(closing_balances.customer_advances_cr)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Supplier Payables</span>
            <span className="font-semibold tabular-nums">{formatPkr(closing_balances.supplier_payables)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Cash in Drawers</span>
            <span className="font-semibold tabular-nums">{formatPkr(closing_balances.cash_in_drawers)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-text-secondary">Bank &amp; Digital Accounts</span>
            <span className="font-semibold tabular-nums">{formatPkr(closing_balances.bank_and_digital_balance)}</span>
          </div>
          <div className="pt-2 border-t border-border space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-text-secondary">Inventory (WAC)</span>
              <span className="font-bold tabular-nums">
                {closing_balances.inventory_valuation_wac !== null
                  ? formatPkr(closing_balances.inventory_valuation_wac)
                  : 'Unavailable'}
              </span>
            </div>
            <InventoryConfidenceBadge basis={closing_balances.inventory_valuation_basis} compact />
          </div>
        </div>
      </div>

      {/* Day-by-Day Activity Breakdown Table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-text-primary">
              Day-by-Day Ledger Breakdown — {monthLabel}
            </h3>
            <p className="text-[11px] text-text-muted">
              Active PKT business days ({daily_breakdown.length} day{daily_breakdown.length === 1 ? '' : 's'} with recorded transactions); footer reconciles against monthly totals
            </p>
          </div>
          <NmmBadge status="neutral">{daily_breakdown.length} Active Day{daily_breakdown.length === 1 ? '' : 's'}</NmmBadge>
        </div>

        {daily_breakdown.length === 0 ? (
          <div className="p-6">
            <NmmEmptyState
              title={`No Transactions Recorded in ${monthLabel}`}
              description="No sales, returns, purchases, expenses, collections, or supplier payments occurred during this PKT month."
            />
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 z-10 bg-surface-hover border-b border-border text-[11px] font-bold uppercase text-text-secondary">
                <tr>
                  <th className="py-2.5 px-3">Date (PKT)</th>
                  <th className="py-2.5 px-3 text-right">Invoiced</th>
                  <th className="py-2.5 px-3 text-right">Discounts</th>
                  <th className="py-2.5 px-3 text-right">Returns</th>
                  <th className="py-2.5 px-3 text-right">Net Sales</th>
                  <th className="py-2.5 px-3 text-right">Purchases</th>
                  <th className="py-2.5 px-3 text-right">OPEX</th>
                  <th className="py-2.5 px-3 text-right">Collections</th>
                  <th className="py-2.5 px-3 text-right">Supplier Pay</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {daily_breakdown.map((row) => (
                  <tr key={row.date_pkt} className="hover:bg-surface-hover/40">
                    <td className="py-2 px-3 font-mono font-semibold text-text-primary whitespace-nowrap">
                      {row.date_pkt}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums">{formatPkr(row.invoiced_sales)}</td>
                    <td className="py-2 px-3 text-right tabular-nums text-text-muted">{formatPkr(row.discounts)}</td>
                    <td className="py-2 px-3 text-right tabular-nums text-danger">{formatPkr(row.sales_returns)}</td>
                    <td className="py-2 px-3 text-right tabular-nums font-semibold text-text-primary">
                      {formatPkr(row.net_sales)}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums text-warning">{formatPkr(row.purchases_total)}</td>
                    <td className="py-2 px-3 text-right tabular-nums text-danger">{formatPkr(row.operating_expenses)}</td>
                    <td className="py-2 px-3 text-right tabular-nums text-success">{formatPkr(row.customer_collections)}</td>
                    <td className="py-2 px-3 text-right tabular-nums">{formatPkr(row.supplier_payments)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="sticky bottom-0 bg-surface-hover border-t-2 border-border font-bold">
                <tr>
                  <td className="py-2.5 px-3 text-text-primary">Monthly Total</td>
                  <td className="py-2.5 px-3 text-right tabular-nums">{formatPkr(flows.invoiced_sales)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-text-muted">{formatPkr(flows.discounts)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-danger">{formatPkr(flows.sales_returns)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-primary">{formatPkr(flows.net_sales_revenue)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-warning">{formatPkr(flows.purchases_total)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-danger">{formatPkr(flows.operating_expenses)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-success">{formatPkr(flows.customer_collections)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums">{formatPkr(flows.supplier_payments)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* Month-End Reconciliation Checks */}
      <ReconciliationExceptionsPanel
        exceptions={exceptions}
        title={`Month-End Reconciliation Exceptions (${monthLabel})`}
      />
    </div>
  );
};
