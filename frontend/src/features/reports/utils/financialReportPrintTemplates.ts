/**
 * Standalone A4 Print & PDF HTML Templates — Live NMM Financial Reports
 *
 * Renders authoritative backend financial data with exact PKT period boundaries,
 * branch/organization scope, and closing status.
 */

import {
  FULL_MONTH_NAMES,
  formatPkr,
  formatPktTimestamp,
  type AnnualClosingReportDto,
  type DailyClosingReportDto,
  type MonthlyLedgerReportDto,
} from '../types/financialReports.types';

function esc(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const BASE_A4_STYLES = `
  @page { size: A4 portrait; margin: 12mm; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; color: #0f172a; background: #ffffff; font-size: 10px; line-height: 1.35; }
  .hdr { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #006970; padding-bottom: 6px; margin-bottom: 10px; }
  .hdr-title { font-size: 15px; font-weight: 800; color: #006970; }
  .hdr-sub { font-size: 9.5px; color: #475569; margin-top: 2px; }
  .sec-title { font-size: 10.5px; font-weight: 800; text-transform: uppercase; color: #006970; border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; margin: 10px 0 6px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin-bottom: 10px; }
  .kpi-box { border: 1px solid #cbd5e1; border-radius: 4px; padding: 5px 6px; background: #f8fafc; }
  .kpi-lbl { font-size: 8px; color: #64748b; text-transform: uppercase; font-weight: 700; }
  .kpi-val { font-size: 11px; font-weight: 800; color: #0f172a; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
  thead { display: table-header-group; }
  th { background: #f1f5f9; border: 1px solid #cbd5e1; padding: 4px 6px; font-size: 8.5px; text-transform: uppercase; text-align: left; }
  td { border: 1px solid #cbd5e1; padding: 4px 6px; font-size: 9px; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bold { font-weight: 700; }
  .sig-row { margin-top: 16px; padding-top: 10px; border-top: 1px solid #94a3b8; display: flex; justify-content: space-between; font-size: 9.5px; }
  .page-break { page-break-after: always; break-after: page; }
`;

export function buildDailyClosingA4Html(
  data: DailyClosingReportDto,
  meta: { organizationName: string; scopeLabel: string; preparedBy: string }
): string {
  const { period, flows, opening_balances, closing_balances, exceptions, closing_record } = data;
  const statusLabel = closing_record?.status === 'CLOSED' ? 'CLOSED' : 'OPEN';
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>Daily Branch Closing — ${esc(period.start_date_pkt)}</title><style>${BASE_A4_STYLES}</style></head>
<body>
  <div class="hdr">
    <div>
      <div class="hdr-title">${esc(meta.organizationName)} — Daily Closing Statement</div>
      <div class="hdr-sub">Scope: <strong>${esc(meta.scopeLabel)}</strong> | Date: <strong>${esc(period.start_date_pkt)} (00:00–23:59 PKT)</strong></div>
    </div>
    <div style="text-align:right;font-size:9px;">
      <div>Status: <strong>${esc(statusLabel)}</strong></div>
      <div>Cash Register: <strong>${esc(data.cash_session_status)}</strong></div>
    </div>
  </div>

  <div class="kpi-grid">
    <div class="kpi-box"><div class="kpi-lbl">Net Sales</div><div class="kpi-val">${esc(formatPkr(flows.net_sales_revenue))}</div></div>
    <div class="kpi-box"><div class="kpi-lbl">Gross Profit</div><div class="kpi-val">${esc(formatPkr(flows.gross_profit))}</div></div>
    <div class="kpi-box"><div class="kpi-lbl">Operating Exp.</div><div class="kpi-val">${esc(formatPkr(flows.operating_expenses))}</div></div>
    <div class="kpi-box"><div class="kpi-lbl">Net Operating</div><div class="kpi-val">${esc(formatPkr(flows.net_operating_result))}</div></div>
    <div class="kpi-box"><div class="kpi-lbl">Purchases (Sep.)</div><div class="kpi-val">${esc(formatPkr(flows.purchases_total))}</div></div>
  </div>

  <div class="sec-title">Daily Financial Activity</div>
  <table>
    <thead><tr><th>Accounting Line</th><th>Category</th><th class="num">Amount (PKR)</th></tr></thead>
    <tbody>
      <tr><td>Invoiced Sales (${flows.invoice_count} invoices)</td><td>Revenue Flow</td><td class="num">${esc(formatPkr(flows.invoiced_sales))}</td></tr>
      <tr><td>Less: Discounts &amp; Returns (${flows.returns_count})</td><td>Deductions</td><td class="num">-${esc(formatPkr(flows.discounts + flows.sales_returns))}</td></tr>
      <tr class="bold"><td>Net Sales Revenue</td><td>Net Revenue</td><td class="num">${esc(formatPkr(flows.net_sales_revenue))}</td></tr>
      <tr><td>Less: Cost of Goods Sold (COGS)</td><td>Attributed Cost</td><td class="num">-${esc(formatPkr(flows.total_cogs))}</td></tr>
      <tr class="bold"><td>Gross Profit (${flows.gross_margin_pct.toFixed(1)}%)</td><td>Profitability</td><td class="num">${esc(formatPkr(flows.gross_profit))}</td></tr>
      <tr><td>Less: Operating Expenses (${flows.expense_count})</td><td>OPEX</td><td class="num">-${esc(formatPkr(flows.operating_expenses))}</td></tr>
      <tr class="bold"><td>Net Operating Result</td><td>Daily P&amp;L</td><td class="num">${esc(formatPkr(flows.net_operating_result))}</td></tr>
      <tr><td>Purchases (Paid ${esc(formatPkr(flows.purchases_paid_at_receipt))} / Credit ${esc(formatPkr(flows.purchases_credit_created))})</td><td>Inventory Asset (Not OPEX)</td><td class="num">${esc(formatPkr(flows.purchases_total))}</td></tr>
      <tr><td>Customer Collections (${flows.customer_collections_count})</td><td>Receivable Settlement</td><td class="num">${esc(formatPkr(flows.customer_collections))}</td></tr>
      <tr><td>Supplier Payments (${flows.supplier_payments_count})</td><td>Payable Settlement</td><td class="num">${esc(formatPkr(flows.supplier_payments))}</td></tr>
    </tbody>
  </table>

  <div class="sec-title">Cash, Bank &amp; Balance Sheet Positions</div>
  <table>
    <thead><tr><th>Position</th><th class="num">Opening</th><th class="num">Closing</th></tr></thead>
    <tbody>
      <tr><td>Cash in Drawers</td><td class="num">${esc(formatPkr(opening_balances.cash_in_drawers))}</td><td class="num bold">${esc(formatPkr(closing_balances.cash_in_drawers))}</td></tr>
      <tr><td>Bank / JazzCash / EasyPaisa</td><td class="num">${esc(formatPkr(opening_balances.bank_and_digital_balance))}</td><td class="num bold">${esc(formatPkr(closing_balances.bank_and_digital_balance))}</td></tr>
      <tr><td>Customer Receivables (DR)</td><td class="num">${esc(formatPkr(opening_balances.customer_receivables_dr))}</td><td class="num bold">${esc(formatPkr(closing_balances.customer_receivables_dr))}</td></tr>
      <tr><td>Supplier Payables</td><td class="num">${esc(formatPkr(opening_balances.supplier_payables))}</td><td class="num bold">${esc(formatPkr(closing_balances.supplier_payables))}</td></tr>
      <tr><td>Inventory Valuation (${esc(closing_balances.inventory_valuation_basis)})</td><td class="num">Unavailable</td><td class="num bold">${esc(formatPkr(closing_balances.inventory_valuation_wac))}</td></tr>
    </tbody>
  </table>

  <div class="sec-title">Reconciliation Exceptions (${exceptions.length})</div>
  <p style="margin:0 0 8px;">${
    exceptions.length === 0
      ? 'No open reconciliation exceptions.'
      : exceptions.map((e) => `• [${esc(e.severity)}] ${esc(e.code)}: ${esc(e.message)}`).join('<br/>')
  }</p>

  <div class="sig-row">
    <span>Prepared By: ${esc(meta.preparedBy)} _______________</span>
    <span>Admin Verified: ${esc(closing_record?.approved_by_name || '________________________')}</span>
    <span>Date (PKT): ${esc(period.start_date_pkt)}</span>
  </div>
</body>
</html>`;
}

export function buildMonthlyLedgerA4Html(
  data: MonthlyLedgerReportDto,
  meta: { organizationName: string; scopeLabel: string }
): string {
  const { opening_balances, flows, closing_balances, daily_breakdown, closing_record } = data;
  const monthLabel = `${FULL_MONTH_NAMES[(data.month || 1) - 1] || 'Month'} ${data.year}`;
  const statusLabel = closing_record?.status === 'CLOSED' ? 'CLOSED' : 'OPEN';

  const rowsHtml = daily_breakdown
    .map(
      (d) => `<tr>
        <td>${esc(d.date_pkt)}</td>
        <td class="num">${esc(formatPkr(d.invoiced_sales))}</td>
        <td class="num">${esc(formatPkr(d.discounts))}</td>
        <td class="num">${esc(formatPkr(d.sales_returns))}</td>
        <td class="num bold">${esc(formatPkr(d.net_sales))}</td>
        <td class="num">${esc(formatPkr(d.purchases_total))}</td>
        <td class="num">${esc(formatPkr(d.operating_expenses))}</td>
        <td class="num">${esc(formatPkr(d.customer_collections))}</td>
        <td class="num">${esc(formatPkr(d.supplier_payments))}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>Monthly Ledger — ${esc(monthLabel)}</title><style>${BASE_A4_STYLES}</style></head>
<body>
  <div class="hdr">
    <div>
      <div class="hdr-title">${esc(meta.organizationName)} — Monthly Financial Ledger</div>
      <div class="hdr-sub">Period: <strong>${esc(monthLabel)} (PKT)</strong> | Scope: <strong>${esc(meta.scopeLabel)}</strong></div>
    </div>
    <div style="text-align:right;font-size:9px;">Status: <strong>${esc(statusLabel)}</strong></div>
  </div>

  <table>
    <thead><tr><th>Position (Carry-Forward — Never Summed Across Months)</th><th class="num">Opening (Day 1)</th><th class="num">Closing (Month End)</th></tr></thead>
    <tbody>
      <tr><td>Customer Receivables (DR)</td><td class="num">${esc(formatPkr(opening_balances.customer_receivables_dr))}</td><td class="num bold">${esc(formatPkr(closing_balances.customer_receivables_dr))}</td></tr>
      <tr><td>Supplier Payables</td><td class="num">${esc(formatPkr(opening_balances.supplier_payables))}</td><td class="num bold">${esc(formatPkr(closing_balances.supplier_payables))}</td></tr>
      <tr><td>Cash &amp; Bank / Digital Combined</td><td class="num">${esc(formatPkr(opening_balances.cash_in_drawers + opening_balances.bank_and_digital_balance))}</td><td class="num bold">${esc(formatPkr(closing_balances.cash_in_drawers + closing_balances.bank_and_digital_balance))}</td></tr>
    </tbody>
  </table>

  <div class="sec-title">Day-by-Day Activity (${daily_breakdown.length} Active Days)</div>
  <table>
    <thead>
      <tr>
        <th>Date (PKT)</th><th class="num">Invoiced</th><th class="num">Disc.</th><th class="num">Returns</th>
        <th class="num">Net Sales</th><th class="num">Purchases</th><th class="num">OPEX</th>
        <th class="num">Collections</th><th class="num">Supp. Pay</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml || '<tr><td colspan="9" style="text-align:center;color:#64748b;">No transactions recorded in this month.</td></tr>'}
      <tr class="bold" style="background:#f1f5f9;">
        <td>Monthly Total</td>
        <td class="num">${esc(formatPkr(flows.invoiced_sales))}</td>
        <td class="num">${esc(formatPkr(flows.discounts))}</td>
        <td class="num">${esc(formatPkr(flows.sales_returns))}</td>
        <td class="num">${esc(formatPkr(flows.net_sales_revenue))}</td>
        <td class="num">${esc(formatPkr(flows.purchases_total))}</td>
        <td class="num">${esc(formatPkr(flows.operating_expenses))}</td>
        <td class="num">${esc(formatPkr(flows.customer_collections))}</td>
        <td class="num">${esc(formatPkr(flows.supplier_payments))}</td>
      </tr>
    </tbody>
  </table>

  <div class="sig-row">
    <span>Prepared By: ________________________</span>
    <span>Admin Approved: ${esc(closing_record?.approved_by_name || '________________________')}</span>
  </div>
</body>
</html>`;
}

export function buildAnnualClosingBookA4Html(
  data: AnnualClosingReportDto,
  meta: { organizationName: string; scopeLabel: string }
): string {
  const { months, annual_flows, closing_balances, next_year_carry_forward, exceptions, closing_record } = data;
  const monthRows = months
    .map(
      (m) => `<tr>
        <td class="bold">${esc(m.label)}</td>
        <td class="num">${esc(formatPkr(m.flows.invoiced_sales))}</td>
        <td class="num">${esc(formatPkr(m.flows.sales_returns))}</td>
        <td class="num bold">${esc(formatPkr(m.flows.net_sales_revenue))}</td>
        <td class="num">${esc(formatPkr(m.flows.total_cogs))}</td>
        <td class="num">${esc(formatPkr(m.flows.gross_profit))}</td>
        <td class="num">${esc(formatPkr(m.flows.operating_expenses))}</td>
        <td class="num bold">${esc(formatPkr(m.flows.net_operating_result))}</td>
        <td class="num">${esc(formatPkr(m.flows.purchases_total))}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>FY ${data.year} Annual Financial Book</title><style>${BASE_A4_STYLES}</style></head>
<body>
  <div class="page-break">
    <div class="hdr">
      <div>
        <div class="hdr-title">${esc(meta.organizationName)} — FY ${data.year} Annual Financial Closing Book</div>
        <div class="hdr-sub">Scope: <strong>${esc(meta.scopeLabel)}</strong> | Period: <strong>01 Jan ${data.year} – 31 Dec ${data.year} (PKT)</strong></div>
      </div>
      <div style="text-align:right;font-size:9px;">Page <strong>1 of 2</strong></div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-box"><div class="kpi-lbl">Annual Net Sales</div><div class="kpi-val">${esc(formatPkr(annual_flows.net_sales_revenue))}</div></div>
      <div class="kpi-box"><div class="kpi-lbl">Annual Gross Profit</div><div class="kpi-val">${esc(formatPkr(annual_flows.gross_profit))}</div></div>
      <div class="kpi-box"><div class="kpi-lbl">Annual OPEX</div><div class="kpi-val">${esc(formatPkr(annual_flows.operating_expenses))}</div></div>
      <div class="kpi-box"><div class="kpi-lbl">Annual Net Result</div><div class="kpi-val">${esc(formatPkr(annual_flows.net_operating_result))}</div></div>
      <div class="kpi-box"><div class="kpi-lbl">Annual Purchases</div><div class="kpi-val">${esc(formatPkr(annual_flows.purchases_total))}</div></div>
    </div>

    <div class="sec-title">Twelve-Month Financial Flow Statement (Jan – Dec ${data.year})</div>
    <table>
      <thead>
        <tr>
          <th>Month</th><th class="num">Invoiced</th><th class="num">Returns</th><th class="num">Net Sales</th>
          <th class="num">COGS</th><th class="num">Gross Profit</th><th class="num">OPEX</th>
          <th class="num">Net Result</th><th class="num">Purchases</th>
        </tr>
      </thead>
      <tbody>
        ${monthRows}
        <tr class="bold" style="background:#f1f5f9;">
          <td>FY ${data.year} Flow Total</td>
          <td class="num">${esc(formatPkr(annual_flows.invoiced_sales))}</td>
          <td class="num">${esc(formatPkr(annual_flows.sales_returns))}</td>
          <td class="num">${esc(formatPkr(annual_flows.net_sales_revenue))}</td>
          <td class="num">${esc(formatPkr(annual_flows.total_cogs))}</td>
          <td class="num">${esc(formatPkr(annual_flows.gross_profit))}</td>
          <td class="num">${esc(formatPkr(annual_flows.operating_expenses))}</td>
          <td class="num">${esc(formatPkr(annual_flows.net_operating_result))}</td>
          <td class="num">${esc(formatPkr(annual_flows.purchases_total))}</td>
        </tr>
      </tbody>
    </table>
  </div>

  <div>
    <div class="hdr">
      <div>
        <div class="hdr-title">Year-End Financial Position &amp; ${next_year_carry_forward.target_year} Carry-Forward Preview</div>
        <div class="hdr-sub">Scope: <strong>${esc(meta.scopeLabel)}</strong> | Closing Date: <strong>31 Dec ${data.year} 23:59 PKT</strong></div>
      </div>
      <div style="text-align:right;font-size:9px;">Page <strong>2 of 2</strong></div>
    </div>

    <div class="sec-title">31 December ${data.year} Closing Balance Sheet (Point-in-Time — Not Summed Across Months)</div>
    <table>
      <thead><tr><th>Account / Position</th><th>Basis</th><th class="num">31 Dec ${data.year} Closing</th><th class="num">1 Jan ${next_year_carry_forward.target_year} Opening</th></tr></thead>
      <tbody>
        <tr><td>Customer Receivables (DR)</td><td>Ledger Balance</td><td class="num bold">${esc(formatPkr(closing_balances.customer_receivables_dr))}</td><td class="num bold">${esc(formatPkr(next_year_carry_forward.opening_balances.customer_receivables_dr))}</td></tr>
        <tr><td>Customer Advances (CR)</td><td>Ledger Balance</td><td class="num">${esc(formatPkr(closing_balances.customer_advances_cr))}</td><td class="num">${esc(formatPkr(next_year_carry_forward.opening_balances.customer_advances_cr))}</td></tr>
        <tr><td>Supplier Payables</td><td>Ledger Balance</td><td class="num bold">${esc(formatPkr(closing_balances.supplier_payables))}</td><td class="num bold">${esc(formatPkr(next_year_carry_forward.opening_balances.supplier_payables))}</td></tr>
        <tr><td>Cash in Drawers</td><td>Register Balance</td><td class="num bold">${esc(formatPkr(closing_balances.cash_in_drawers))}</td><td class="num bold">${esc(formatPkr(next_year_carry_forward.opening_balances.cash_in_drawers))}</td></tr>
        <tr><td>Bank &amp; Digital Accounts</td><td>Account Ledger</td><td class="num bold">${esc(formatPkr(closing_balances.bank_and_digital_balance))}</td><td class="num bold">${esc(formatPkr(next_year_carry_forward.opening_balances.bank_and_digital_balance))}</td></tr>
        <tr><td>Inventory Valuation (WAC)</td><td>${esc(closing_balances.inventory_valuation_basis)}</td><td class="num bold">${esc(formatPkr(closing_balances.inventory_valuation_wac))}</td><td class="num bold">${esc(formatPkr(next_year_carry_forward.opening_balances.inventory_valuation_wac))}</td></tr>
      </tbody>
    </table>

    <div class="sec-title">Reconciliation Exceptions (${exceptions.length})</div>
    <p>${
      exceptions.length === 0
        ? 'No open exceptions.'
        : exceptions.map((e) => `• [${esc(e.severity)}] ${esc(e.code)}: ${esc(e.message)}`).join('<br/>')
    }</p>

    <div class="sec-title">Carry-Forward Policy &amp; Sign-Off</div>
    <p>Approving FY ${data.year} Closing freezes an immutable snapshot and carries closing positions into ${next_year_carry_forward.target_year} without resetting or rewriting existing customer, supplier, cash, or inventory ledgers.</p>

    <div class="sig-row">
      <span>Prepared By: _____________________</span>
      <span>Organization Admin: ${esc(closing_record?.approved_by_name || '_____________________')}</span>
      <span>Approved: ${esc(closing_record ? formatPktTimestamp(closing_record.approved_at) : 'Pending')}</span>
    </div>
  </div>
</body>
</html>`;
}
