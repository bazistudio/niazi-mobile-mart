import React from 'react';
import { ArrowRight, Lock, ShieldCheck, CalendarCheck2 } from 'lucide-react';
import { NmmAlert, NmmBadge, NmmButton } from '@/components/nmm-ui';
import {
  formatPkr,
  type AnnualClosingReportDto,
} from '../types/financialReports.types';
import { InventoryConfidenceBadge } from './InventoryConfidenceBadge';
import { ReconciliationExceptionsPanel } from './ReconciliationExceptionsPanel';

interface AnnualClosingTabProps {
  data: AnnualClosingReportDto;
  scopeLabel: string;
  availableYears: number[];
  canApproveAnnual: boolean;
  onYearChange: (year: number) => void;
  onRequestApprove: () => void;
  onOpenMonth: (month: number) => void;
}

export const AnnualClosingTab: React.FC<AnnualClosingTabProps> = ({
  data,
  scopeLabel,
  availableYears,
  canApproveAnnual,
  onYearChange,
  onRequestApprove,
  onOpenMonth,
}) => {
  const { months, annual_flows, closing_balances, next_year_carry_forward, exceptions, closing_record } = data;
  const isClosed = closing_record?.status === 'CLOSED';
  const blockingCount = exceptions.filter((e) => e.severity === 'ERROR').length;

  return (
    <div className="space-y-5">
      {/* Formal Annual Statement Header Banner */}
      <div className="bg-surface rounded-xl border border-border p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-bold text-text-primary">
              FY {data.year} Annual Financial Statement &amp; Year-End Closing
            </h2>
            <select
              aria-label="Annual financial year"
              value={data.year}
              onChange={(e) => onYearChange(Number(e.target.value))}
              className="px-2 py-1 text-xs font-bold bg-surface border border-border rounded-md text-text-primary focus:outline-none focus:border-primary"
            >
              {availableYears.map((y) => (
                <option key={y} value={y}>
                  FY {y}
                </option>
              ))}
            </select>
            <NmmBadge status={isClosed ? 'success' : 'warning'} dot>
              FY {data.year}: {isClosed ? 'CLOSED' : 'OPEN — PENDING APPROVAL'}
            </NmmBadge>
          </div>
          <p className="text-xs text-text-secondary mt-1">
            Scope: <strong>{scopeLabel}</strong> • Period: <strong>01 Jan {data.year} 00:00 PKT – 31 Dec {data.year} 23:59 PKT</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NmmButton
            variant="primary"
            size="sm"
            disabled={!canApproveAnnual || isClosed || blockingCount > 0}
            onClick={onRequestApprove}
            leadingIcon={<Lock className="w-3.5 h-3.5" />}
          >
            {!canApproveAnnual
              ? 'Org Admin Required for Annual Close'
              : isClosed
                ? `FY ${data.year} Closed`
                : blockingCount > 0
                  ? `Blocked (${blockingCount} Error)`
                  : `Approve & Freeze ${data.year} Closing`}
          </NmmButton>
        </div>
      </div>

      {/* Section A: Annual Flow Summary (Reconciled Sum of 12 Months) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-3">
        {[
          { label: 'Annual Net Sales', value: formatPkr(annual_flows.net_sales_revenue), tone: 'text-primary' },
          { label: 'Annual Gross Profit', value: formatPkr(annual_flows.gross_profit), tone: 'text-info', sub: `${annual_flows.gross_margin_pct.toFixed(1)}% margin` },
          { label: 'Operating Expenses', value: formatPkr(annual_flows.operating_expenses), tone: 'text-danger' },
          { label: 'Net Operating Result', value: formatPkr(annual_flows.net_operating_result), tone: 'text-success', sub: 'Gross Profit − OPEX' },
          { label: 'Purchases (Separate)', value: formatPkr(annual_flows.purchases_total), tone: 'text-warning', sub: 'Excluded from OPEX' },
          { label: 'Customer Collections', value: formatPkr(annual_flows.customer_collections), tone: 'text-emerald-600 dark:text-emerald-400' },
          { label: 'Supplier Payments', value: formatPkr(annual_flows.supplier_payments), tone: 'text-text-primary' },
        ].map((item) => (
          <div key={item.label} className="bg-surface rounded-xl border border-border p-3">
            <div className="text-[11px] font-semibold text-text-muted">{item.label}</div>
            <div className={`text-sm font-extrabold tabular-nums mt-1 ${item.tone}`}>{item.value}</div>
            {item.sub && <div className="text-[10px] text-text-muted mt-0.5">{item.sub}</div>}
          </div>
        ))}
      </div>

      {/* Section B: Primary Priority — Complete 12-Month Statement Table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-text-primary">
              Twelve-Month Financial Flow Statement (January – December {data.year})
            </h3>
            <p className="text-[11px] text-text-muted">
              Click any month to open its full Monthly Ledger. Footer totals sum monthly flows only (balance-sheet positions are shown separately below).
            </p>
          </div>
          <NmmBadge status="primary">12 Months Reconciled</NmmBadge>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-hover/60 text-[11px] font-bold uppercase text-text-secondary">
                <th className="py-2.5 px-3">Month</th>
                <th className="py-2.5 px-3 text-right">Invoiced</th>
                <th className="py-2.5 px-3 text-right">Returns</th>
                <th className="py-2.5 px-3 text-right">Net Sales</th>
                <th className="py-2.5 px-3 text-right">COGS</th>
                <th className="py-2.5 px-3 text-right">Gross Profit</th>
                <th className="py-2.5 px-3 text-right">OPEX</th>
                <th className="py-2.5 px-3 text-right">Net Result</th>
                <th className="py-2.5 px-3 text-right">Purchases</th>
                <th className="py-2.5 px-3 text-center">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {months.map((m) => (
                <tr
                  key={m.period_key}
                  onClick={() => onOpenMonth(m.month)}
                  className="hover:bg-surface-hover/50 cursor-pointer transition-colors"
                >
                  <td className="py-2.5 px-3 font-bold text-primary whitespace-nowrap">{m.label}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums">{formatPkr(m.flows.invoiced_sales)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-danger">{formatPkr(m.flows.sales_returns)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums font-semibold">{formatPkr(m.flows.net_sales_revenue)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-text-secondary">{formatPkr(m.flows.total_cogs)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-info">{formatPkr(m.flows.gross_profit)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-danger">{formatPkr(m.flows.operating_expenses)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums font-bold text-success">{formatPkr(m.flows.net_operating_result)}</td>
                  <td className="py-2.5 px-3 text-right tabular-nums text-warning">{formatPkr(m.flows.purchases_total)}</td>
                  <td className="py-2.5 px-3 text-center">
                    <NmmBadge status={m.closing_status === 'CLOSED' ? 'success' : 'neutral'}>
                      {m.closing_status}
                    </NmmBadge>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-surface-hover border-t-2 border-border font-extrabold">
              <tr>
                <td className="py-3 px-3 text-text-primary">FY {data.year} Flow Total</td>
                <td className="py-3 px-3 text-right tabular-nums">{formatPkr(annual_flows.invoiced_sales)}</td>
                <td className="py-3 px-3 text-right tabular-nums text-danger">{formatPkr(annual_flows.sales_returns)}</td>
                <td className="py-3 px-3 text-right tabular-nums text-primary">{formatPkr(annual_flows.net_sales_revenue)}</td>
                <td className="py-3 px-3 text-right tabular-nums">{formatPkr(annual_flows.total_cogs)}</td>
                <td className="py-3 px-3 text-right tabular-nums text-info">{formatPkr(annual_flows.gross_profit)}</td>
                <td className="py-3 px-3 text-right tabular-nums text-danger">{formatPkr(annual_flows.operating_expenses)}</td>
                <td className="py-3 px-3 text-right tabular-nums text-success">{formatPkr(annual_flows.net_operating_result)}</td>
                <td className="py-3 px-3 text-right tabular-nums text-warning">{formatPkr(annual_flows.purchases_total)}</td>
                <td className="py-3 px-3 text-center text-[10px] text-text-muted">FLOWS ONLY</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {/* Section C & D: 31 Dec Financial Position + Next-Year Carry-Forward Preview */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* 31 December Financial Position */}
        <div className="xl:col-span-6 bg-surface rounded-xl border border-border p-4 space-y-3 text-xs">
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <div>
              <h3 className="text-sm font-bold text-text-primary">
                Year-End Financial Position (As of 31 Dec {data.year})
              </h3>
              <p className="text-[11px] text-text-muted">
                Point-in-time December closing balances — never summed across the 12 months.
              </p>
            </div>
            <NmmBadge status="info">Balance Sheet</NmmBadge>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between py-1 border-b border-border/60">
              <span className="text-text-secondary">Customer Receivables (DR)</span>
              <span className="font-bold tabular-nums">{formatPkr(closing_balances.customer_receivables_dr)}</span>
            </div>
            <div className="flex justify-between py-1 border-b border-border/60">
              <span className="text-text-secondary">Customer Advances (CR)</span>
              <span className="font-semibold tabular-nums">{formatPkr(closing_balances.customer_advances_cr)}</span>
            </div>
            <div className="flex justify-between py-1 border-b border-border/60">
              <span className="text-text-secondary">Supplier Payables</span>
              <span className="font-bold tabular-nums text-danger">{formatPkr(closing_balances.supplier_payables)}</span>
            </div>
            <div className="flex justify-between py-1 border-b border-border/60">
              <span className="text-text-secondary">Cash in Drawers</span>
              <span className="font-bold tabular-nums text-success">{formatPkr(closing_balances.cash_in_drawers)}</span>
            </div>
            <div className="flex justify-between py-1 border-b border-border/60">
              <span className="text-text-secondary">Business Bank &amp; Digital Accounts</span>
              <span className="font-bold tabular-nums text-success">{formatPkr(closing_balances.bank_and_digital_balance)}</span>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-text-secondary">Inventory Valuation (WAC)</span>
              <span className="font-bold tabular-nums">
                {closing_balances.inventory_valuation_wac !== null
                  ? formatPkr(closing_balances.inventory_valuation_wac)
                  : 'Unavailable'}
              </span>
            </div>
          </div>

          <div className="p-3 rounded-lg bg-surface-hover/50 border border-border space-y-1.5">
            <InventoryConfidenceBadge basis={closing_balances.inventory_valuation_basis} />
            <p className="text-[11px] text-text-secondary leading-relaxed">
              {closing_balances.inventory_valuation_note}
            </p>
          </div>
        </div>

        {/* Dedicated 1 January Next-Year Opening-Balance Carry-Forward Preview */}
        <div className="xl:col-span-6 bg-surface rounded-xl border-2 border-primary/30 p-4 space-y-3 text-xs">
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <div className="flex items-center gap-2">
              <CalendarCheck2 className="w-4 h-4 text-primary" />
              <div>
                <h3 className="text-sm font-bold text-text-primary">
                  1 January {next_year_carry_forward.target_year} Opening-Balance Preview
                </h3>
                <p className="text-[11px] text-text-muted">
                  Effective {next_year_carry_forward.effective_date_pkt} 00:00 PKT • Continuous Ledger Carry-Forward
                </p>
              </div>
            </div>
            <NmmBadge status={isClosed ? 'success' : 'warning'} dot>
              {isClosed ? 'CARRIED FORWARD' : 'PREVIEW — AWAITING APPROVAL'}
            </NmmBadge>
          </div>

          <NmmAlert severity="info" title="No Ledger Reset Policy">
            Approving FY {data.year} Closing freezes an immutable snapshot and records carry-forward balances into {next_year_carry_forward.target_year} without resetting, deleting, or rewriting any customer, supplier, cash, or inventory ledger.
          </NmmAlert>

          <div className="space-y-2">
            {[
              { label: 'Opening Customer Receivables (DR)', val: next_year_carry_forward.opening_balances.customer_receivables_dr },
              { label: 'Opening Customer Advances (CR)', val: next_year_carry_forward.opening_balances.customer_advances_cr },
              { label: 'Opening Supplier Payables', val: next_year_carry_forward.opening_balances.supplier_payables },
              { label: 'Opening Cash in Drawers', val: next_year_carry_forward.opening_balances.cash_in_drawers },
              { label: 'Opening Bank & Digital Balance', val: next_year_carry_forward.opening_balances.bank_and_digital_balance },
              { label: 'Opening Inventory Valuation (WAC)', val: next_year_carry_forward.opening_balances.inventory_valuation_wac },
            ].map((row) => (
              <div key={row.label} className="flex items-center justify-between py-1 border-b border-border/60 last:border-b-0">
                <span className="text-text-secondary flex items-center gap-1.5">
                  <ArrowRight className="w-3 h-3 text-primary" />
                  <span>{row.label}</span>
                </span>
                <span className="font-bold tabular-nums text-text-primary">
                  {row.val !== null ? formatPkr(row.val) : 'Unavailable'}
                </span>
              </div>
            ))}
          </div>

          <div className="pt-2 border-t border-border flex items-center justify-between text-[11px] text-text-muted">
            <span className="inline-flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-primary" />
              <span>Continuous Ledger Integrity Preserved</span>
            </span>
            <span>Org Admin Approval Required</span>
          </div>
        </div>
      </div>

      {/* Year-End Readiness & Exception Checklist */}
      <ReconciliationExceptionsPanel
        exceptions={exceptions}
        title={`FY ${data.year} Year-End Readiness & Exceptions`}
      />
    </div>
  );
};
