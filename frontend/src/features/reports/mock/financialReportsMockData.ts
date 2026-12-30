/**
 * Deterministic Fictional Demo Dataset — NMM Financial Reports Hub (Mock Preview Stage 1)
 *
 * DEMO DATA — NOT LIVE FINANCIAL RECORDS.
 * Enforces all NMM accounting invariants:
 *  - net_sales_revenue = invoiced_sales - discounts - sales_returns
 *  - gross_profit = net_sales_revenue - total_cogs
 *  - net_operating_result = gross_profit - operating_expenses (Purchases NEVER subtracted as OPEX)
 *  - purchases_total = purchases_paid_at_receipt + purchases_credit_created
 *  - annual_flows = exact sum of all 12 monthly flows
 *  - annual closing_balances = exact 31 December 2026 closing_balances (NEVER sum of 12 months)
 *  - Jan–Nov inventory_valuation_basis = 'HISTORICAL_UNAVAILABLE'
 *  - Dec 31 inventory_valuation_basis = 'LIVE_CURRENT' (explicitly labeled as demo current live valuation, NOT a verified historical snapshot)
 */

export type DemoBranchId = 'all' | 'branch-main-demo' | 'branch-city-demo';
export type InventoryConfidence = 'VERIFIED_SNAPSHOT' | 'LIVE_CURRENT' | 'HISTORICAL_UNAVAILABLE';
export type ClosingPeriodType = 'DAILY' | 'MONTHLY' | 'ANNUAL';

export interface DemoBranchOption {
  id: DemoBranchId;
  name: string;
  code: string;
  scale: number;
}

export const DEMO_ORGANIZATION_NAME = 'Niazi Mobile Mart (Demo)';
export const DEMO_BANNER_TEXT = 'DEMO DATA — NOT LIVE FINANCIAL RECORDS';

export const DEMO_BRANCHES: DemoBranchOption[] = [
  { id: 'all', name: 'All Branches (Consolidated Demo)', code: 'ORG', scale: 1.0 },
  { id: 'branch-main-demo', name: 'Main Branch (Demo)', code: 'MAIN', scale: 0.62 },
  { id: 'branch-city-demo', name: 'City Center Branch (Demo)', code: 'CITY', scale: 0.38 },
];

export interface DemoFlowMetrics {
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

export interface DemoBalanceSheetPosition {
  customer_receivables_dr: number;
  customer_advances_cr: number;
  customer_net_balance: number;
  supplier_payables: number;
  cash_in_drawers: number;
  bank_and_digital_balance: number;
  inventory_valuation_wac: number | null;
  inventory_catalog_wac: number | null;
  inventory_mobile_cost: number | null;
  inventory_valuation_basis: InventoryConfidence;
  inventory_valuation_note: string;
}

export interface DemoReconciliationException {
  id: string;
  code: string;
  severity: 'WARNING' | 'ERROR';
  title: string;
  message: string;
  count: number;
  blocking: boolean;
}

export interface DemoDailyClosingData {
  date_pkt: string;
  period_label_pkt: string;
  branch: DemoBranchOption;
  status: 'OPEN' | 'CLOSED';
  opening_balances: DemoBalanceSheetPosition;
  flows: DemoFlowMetrics;
  closing_balances: DemoBalanceSheetPosition;
  exceptions: DemoReconciliationException[];
  prepared_by: string;
  verified_by: string | null;
  cash_session_status: 'OPEN' | 'CLOSED';
  deltas: {
    net_sales_pct: number;
    gross_profit_pct: number;
    expenses_pct: number;
    purchases_pct: number;
  };
}

export interface DemoMonthlyDayRow {
  date_pkt: string;
  invoiced_sales: number;
  sales_returns: number;
  net_sales: number;
  purchases_total: number;
  operating_expenses: number;
  customer_collections: number;
  supplier_payments: number;
}

export interface DemoMonthlyLedgerData {
  year: number;
  month: number;
  period_key: string;
  month_label: string;
  branch: DemoBranchOption;
  status: 'OPEN' | 'CLOSED';
  opening_balances: DemoBalanceSheetPosition;
  flows: DemoFlowMetrics;
  closing_balances: DemoBalanceSheetPosition;
  daily_breakdown: DemoMonthlyDayRow[];
  exceptions: DemoReconciliationException[];
}

export interface DemoAnnualMonthRow {
  month: number;
  period_key: string;
  short_label: string;
  full_label: string;
  flows: DemoFlowMetrics;
  opening_balances: DemoBalanceSheetPosition;
  closing_balances: DemoBalanceSheetPosition;
  closing_status: 'CLOSED' | 'OPEN';
}

export interface DemoAnnualClosingData {
  year: number;
  branch: DemoBranchOption;
  months: DemoAnnualMonthRow[];
  annual_flows: DemoFlowMetrics;
  opening_balances: DemoBalanceSheetPosition;
  closing_balances: DemoBalanceSheetPosition;
  carry_forward_2027: {
    target_year: number;
    effective_date_pkt: string;
    approval_status: 'PROPOSED_DEMO_PREVIEW';
    ledger_reset_note: string;
    opening_balances: DemoBalanceSheetPosition;
  };
  exceptions: DemoReconciliationException[];
  closing_status: 'OPEN' | 'CLOSED';
}

export interface DemoClosingHistoryRecord {
  id: string;
  period_key: string;
  period_type: ClosingPeriodType;
  branch_id: DemoBranchId;
  scope_label: string;
  status: 'CLOSED' | 'REOPENED';
  exception_count: number;
  approved_by: string;
  approved_at_pkt: string;
  reopened_by: string | null;
  reopened_at_pkt: string | null;
  reopen_reason: string | null;
  snapshot_hash: string;
  notes: string;
  snapshot_summary: {
    net_sales_revenue: number;
    gross_profit: number;
    net_operating_result: number;
    purchases_total: number;
    closing_cash_and_bank: number;
    closing_receivables_dr: number;
    closing_payables: number;
  };
}

export function formatPkr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return 'Unavailable';
  const abs = Math.abs(Math.round(amount)).toLocaleString('en-PK');
  return amount < 0 ? `-Rs ${abs}` : `Rs ${abs}`;
}

function buildReconciledFlow(raw: {
  invoiced_sales: number;
  discounts: number;
  sales_returns: number;
  returns_count: number;
  invoice_count: number;
  cogs_ratio: number;
  operating_expenses: number;
  expense_count: number;
  purchases_paid_at_receipt: number;
  purchases_credit_created: number;
  purchases_count: number;
  customer_collections: number;
  customer_collections_count: number;
  supplier_payments: number;
  supplier_payments_count: number;
  cash_share: number;
}): DemoFlowMetrics {
  const invoiced_sales = Math.round(raw.invoiced_sales);
  const discounts = Math.round(raw.discounts);
  const sales_returns = Math.round(raw.sales_returns);
  const net_sales_revenue = invoiced_sales - discounts - sales_returns;
  const total_cogs = Math.round(net_sales_revenue * raw.cogs_ratio);
  const gross_profit = net_sales_revenue - total_cogs;
  const gross_margin_pct =
    net_sales_revenue > 0 ? Number(((gross_profit / net_sales_revenue) * 100).toFixed(2)) : 0;
  const operating_expenses = Math.round(raw.operating_expenses);
  const net_operating_result = gross_profit - operating_expenses;
  const purchases_paid_at_receipt = Math.round(raw.purchases_paid_at_receipt);
  const purchases_credit_created = Math.round(raw.purchases_credit_created);
  const purchases_total = purchases_paid_at_receipt + purchases_credit_created;

  const totalIn = Math.round(net_sales_revenue * 0.72 + raw.customer_collections);
  const totalOut = Math.round(purchases_paid_at_receipt + operating_expenses + raw.supplier_payments);
  const cash_inflow = Math.round(totalIn * raw.cash_share);
  const digital_inflow = totalIn - cash_inflow;
  const cash_outflow = Math.round(totalOut * 0.58);
  const digital_outflow = totalOut - cash_outflow;

  return {
    invoiced_sales,
    discounts,
    sales_returns,
    returns_count: raw.returns_count,
    invoice_count: raw.invoice_count,
    net_sales_revenue,
    total_cogs,
    gross_profit,
    gross_margin_pct,
    operating_expenses,
    expense_count: raw.expense_count,
    net_operating_result,
    purchases_total,
    purchases_paid_at_receipt,
    purchases_credit_created,
    purchases_count: raw.purchases_count,
    customer_collections: Math.round(raw.customer_collections),
    customer_collections_count: raw.customer_collections_count,
    supplier_payments: Math.round(raw.supplier_payments),
    supplier_payments_count: raw.supplier_payments_count,
    cash_inflow,
    cash_outflow,
    digital_inflow,
    digital_outflow,
  };
}

export function sumDemoFlows(list: DemoFlowMetrics[]): DemoFlowMetrics {
  const s = (fn: (f: DemoFlowMetrics) => number) => list.reduce((acc, item) => acc + fn(item), 0);
  const invoiced_sales = s((f) => f.invoiced_sales);
  const discounts = s((f) => f.discounts);
  const sales_returns = s((f) => f.sales_returns);
  const net_sales_revenue = invoiced_sales - discounts - sales_returns;
  const total_cogs = s((f) => f.total_cogs);
  const gross_profit = net_sales_revenue - total_cogs;
  const gross_margin_pct =
    net_sales_revenue > 0 ? Number(((gross_profit / net_sales_revenue) * 100).toFixed(2)) : 0;
  const operating_expenses = s((f) => f.operating_expenses);
  const net_operating_result = gross_profit - operating_expenses;

  return {
    invoiced_sales,
    discounts,
    sales_returns,
    returns_count: s((f) => f.returns_count),
    invoice_count: s((f) => f.invoice_count),
    net_sales_revenue,
    total_cogs,
    gross_profit,
    gross_margin_pct,
    operating_expenses,
    expense_count: s((f) => f.expense_count),
    net_operating_result,
    purchases_total: s((f) => f.purchases_total),
    purchases_paid_at_receipt: s((f) => f.purchases_paid_at_receipt),
    purchases_credit_created: s((f) => f.purchases_credit_created),
    purchases_count: s((f) => f.purchases_count),
    customer_collections: s((f) => f.customer_collections),
    customer_collections_count: s((f) => f.customer_collections_count),
    supplier_payments: s((f) => f.supplier_payments),
    supplier_payments_count: s((f) => f.supplier_payments_count),
    cash_inflow: s((f) => f.cash_inflow),
    cash_outflow: s((f) => f.cash_outflow),
    digital_inflow: s((f) => f.digital_inflow),
    digital_outflow: s((f) => f.digital_outflow),
  };
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Deterministic monthly multipliers reflecting retail mobile market seasonality in 2026
const MONTHLY_FACTORS = [0.88, 0.84, 1.06, 1.18, 0.96, 1.02, 0.94, 0.99, 1.04, 1.08, 1.14, 1.26];

function getBranchOption(branchId: DemoBranchId): DemoBranchOption {
  return DEMO_BRANCHES.find((b) => b.id === branchId) ?? DEMO_BRANCHES[0];
}

function buildBalancePosition(
  scale: number,
  monthIndex0: number,
  isCurrentLiveDemo: boolean
): DemoBalanceSheetPosition {
  const growth = 1 + monthIndex0 * 0.025;
  const customer_receivables_dr = Math.round(1_240_000 * scale * growth);
  const customer_advances_cr = Math.round(68_000 * scale * (1 + (monthIndex0 % 3) * 0.08));
  const customer_net_balance = customer_receivables_dr - customer_advances_cr;
  const supplier_payables = Math.round(980_000 * scale * (1.04 - monthIndex0 * 0.01));
  const cash_in_drawers = Math.round(285_000 * scale * (0.95 + (monthIndex0 % 4) * 0.06));
  const bank_and_digital_balance = Math.round(1_840_000 * scale * growth);

  if (isCurrentLiveDemo) {
    const inventory_catalog_wac = Math.round(2_420_000 * scale);
    const inventory_mobile_cost = Math.round(4_180_000 * scale);
    return {
      customer_receivables_dr,
      customer_advances_cr,
      customer_net_balance,
      supplier_payables,
      cash_in_drawers,
      bank_and_digital_balance,
      inventory_valuation_wac: inventory_catalog_wac + inventory_mobile_cost,
      inventory_catalog_wac,
      inventory_mobile_cost,
      inventory_valuation_basis: 'LIVE_CURRENT',
      inventory_valuation_note:
        'Demo Live Current WAC valuation (NOT a verified historical 31 Dec 2026 closing snapshot until formally approved).',
    };
  }

  return {
    customer_receivables_dr,
    customer_advances_cr,
    customer_net_balance,
    supplier_payables,
    cash_in_drawers,
    bank_and_digital_balance,
    inventory_valuation_wac: null,
    inventory_catalog_wac: null,
    inventory_mobile_cost: null,
    inventory_valuation_basis: 'HISTORICAL_UNAVAILABLE',
    inventory_valuation_note:
      'No verified historical closing snapshot exists for this past month; current live stock is never substituted for historical inventory.',
  };
}

export function getDemoAnnualClosing(branchId: DemoBranchId = 'all', year = 2026): DemoAnnualClosingData {
  const branch = getBranchOption(branchId);
  const scale = branch.scale;

  const opening_balances = buildBalancePosition(scale, 0, false);

  const months: DemoAnnualMonthRow[] = MONTHLY_FACTORS.map((factor, idx) => {
    const mNum = idx + 1;
    const key = `${year}-${String(mNum).padStart(2, '0')}`;
    const flows = buildReconciledFlow({
      invoiced_sales: 8_400_000 * scale * factor,
      discounts: 210_000 * scale * factor,
      sales_returns: 290_000 * scale * factor,
      returns_count: Math.max(2, Math.round(14 * scale * factor)),
      invoice_count: Math.max(40, Math.round(310 * scale * factor)),
      cogs_ratio: 0.812,
      operating_expenses: 415_000 * scale * (0.96 + (idx % 3) * 0.04),
      expense_count: Math.max(8, Math.round(28 * scale)),
      purchases_paid_at_receipt: 3_950_000 * scale * factor,
      purchases_credit_created: 2_350_000 * scale * factor,
      purchases_count: Math.max(6, Math.round(24 * scale * factor)),
      customer_collections: 1_120_000 * scale * factor,
      customer_collections_count: Math.max(10, Math.round(42 * scale * factor)),
      supplier_payments: 1_890_000 * scale * factor,
      supplier_payments_count: Math.max(4, Math.round(14 * scale)),
      cash_share: 0.64,
    });

    const isDecember = mNum === 12;
    const prevClosing = idx === 0 ? opening_balances : buildBalancePosition(scale, idx, false);
    const closing_balances = buildBalancePosition(scale, idx + 1, isDecember);

    return {
      month: mNum,
      period_key: key,
      short_label: SHORT_MONTHS[idx],
      full_label: `${FULL_MONTHS[idx]} ${year}`,
      flows,
      opening_balances: prevClosing,
      closing_balances,
      closing_status: mNum <= 11 ? 'CLOSED' : 'OPEN',
    };
  });

  const annual_flows = sumDemoFlows(months.map((m) => m.flows));
  const closing_balances = months[11].closing_balances;

  const exceptions: DemoReconciliationException[] = [
    {
      id: 'exc-open-sess',
      code: 'OPEN_CASH_SESSIONS',
      severity: 'WARNING',
      title: '1 Open Cash Register Session',
      message: 'Main Branch Evening Drawer session opened 31 Dec 2026 09:05 PKT is still OPEN.',
      count: 1,
      blocking: false,
    },
    {
      id: 'exc-hist-inv',
      code: 'HISTORICAL_INVENTORY_SNAPSHOT_UNAVAILABLE',
      severity: 'WARNING',
      title: 'Jan–Nov Historical Inventory Snapshots Unavailable',
      message: 'Months Jan–Nov 2026 do not have historical stock snapshots. Live current inventory is shown only for 31 Dec 2026 demo preview.',
      count: 11,
      blocking: false,
    },
    ...(branchId === 'branch-city-demo'
      ? [
          {
            id: 'exc-null-branch',
            code: 'UNATTRIBUTED_BRANCH_SALES',
            severity: 'ERROR' as const,
            title: '2 Unattributed Sales (NULL branch_id)',
            message: 'Two legacy invoices have NULL branch_id. Blocking approval until attributed in audit review.',
            count: 2,
            blocking: true,
          },
        ]
      : []),
  ];

  return {
    year,
    branch,
    months,
    annual_flows,
    opening_balances,
    closing_balances,
    carry_forward_2027: {
      target_year: year + 1,
      effective_date_pkt: `${year + 1}-01-01`,
      approval_status: 'PROPOSED_DEMO_PREVIEW',
      ledger_reset_note:
        'Demo Preview Only: Approving 2026 Closing freezes an immutable snapshot and carries balances into 2027 without resetting or rewriting customer, supplier, cash, or inventory ledgers.',
      opening_balances: closing_balances,
    },
    exceptions,
    closing_status: 'OPEN',
  };
}

export function getDemoMonthlyLedger(
  branchId: DemoBranchId = 'all',
  year = 2026,
  month = 12
): DemoMonthlyLedgerData {
  const annual = getDemoAnnualClosing(branchId, year);
  const clampedMonth = Math.min(12, Math.max(1, month));
  const row = annual.months[clampedMonth - 1];
  const daysInMonth = new Date(Date.UTC(year, clampedMonth, 0)).getUTCDate();

  // Generate deterministic daily breakdown rows that sum cleanly to the month's flow metrics
  const weights = Array.from({ length: daysInMonth }, (_, i) => 0.75 + ((i * 7 + clampedMonth * 3) % 10) * 0.05);
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  let remSales = row.flows.invoiced_sales;
  let remRet = row.flows.sales_returns;
  let remNet = row.flows.net_sales_revenue;
  let remPurch = row.flows.purchases_total;
  let remExp = row.flows.operating_expenses;
  let remCol = row.flows.customer_collections;
  let remSup = row.flows.supplier_payments;

  const daily_breakdown: DemoMonthlyDayRow[] = weights.map((w, idx) => {
    const isLast = idx === daysInMonth - 1;
    const share = w / totalWeight;
    const invoiced_sales = isLast ? remSales : Math.round(row.flows.invoiced_sales * share);
    const sales_returns = isLast ? remRet : Math.round(row.flows.sales_returns * share);
    const net_sales = isLast ? remNet : Math.round(row.flows.net_sales_revenue * share);
    const purchases_total = isLast ? remPurch : Math.round(row.flows.purchases_total * share);
    const operating_expenses = isLast ? remExp : Math.round(row.flows.operating_expenses * share);
    const customer_collections = isLast ? remCol : Math.round(row.flows.customer_collections * share);
    const supplier_payments = isLast ? remSup : Math.round(row.flows.supplier_payments * share);

    remSales -= invoiced_sales;
    remRet -= sales_returns;
    remNet -= net_sales;
    remPurch -= purchases_total;
    remExp -= operating_expenses;
    remCol -= customer_collections;
    remSup -= supplier_payments;

    return {
      date_pkt: `${year}-${String(clampedMonth).padStart(2, '0')}-${String(idx + 1).padStart(2, '0')}`,
      invoiced_sales,
      sales_returns,
      net_sales,
      purchases_total,
      operating_expenses,
      customer_collections,
      supplier_payments,
    };
  });

  return {
    year,
    month: clampedMonth,
    period_key: row.period_key,
    month_label: row.full_label,
    branch: annual.branch,
    status: row.closing_status,
    opening_balances: row.opening_balances,
    flows: row.flows,
    closing_balances: row.closing_balances,
    daily_breakdown,
    exceptions: clampedMonth === 12 ? annual.exceptions : annual.exceptions.filter((e) => e.code !== 'OPEN_CASH_SESSIONS'),
  };
}

export function getDemoDailyClosing(branchId: DemoBranchId = 'all', datePkt = '2026-12-31'): DemoDailyClosingData {
  const branch = getBranchOption(branchId);
  const scale = branch.scale;
  const daySeed = Number(datePkt.slice(-2)) || 31;
  const dayFactor = 0.88 + (daySeed % 7) * 0.04;

  const flows = buildReconciledFlow({
    invoiced_sales: 495_000 * scale * dayFactor,
    discounts: 12_000 * scale * dayFactor,
    sales_returns: 33_000 * scale * dayFactor,
    returns_count: Math.max(1, Math.round(3 * scale)),
    invoice_count: Math.max(6, Math.round(24 * scale * dayFactor)),
    cogs_ratio: 0.811,
    operating_expenses: 20_000 * scale * (0.9 + (daySeed % 4) * 0.06),
    expense_count: Math.max(2, Math.round(5 * scale)),
    purchases_paid_at_receipt: 85_000 * scale * dayFactor,
    purchases_credit_created: 40_000 * scale * dayFactor,
    purchases_count: Math.max(1, Math.round(3 * scale)),
    customer_collections: 64_000 * scale * dayFactor,
    customer_collections_count: Math.max(2, Math.round(6 * scale)),
    supplier_payments: 55_000 * scale * dayFactor,
    supplier_payments_count: Math.max(1, Math.round(2 * scale)),
    cash_share: 0.66,
  });

  const isLatestDay = datePkt === '2026-12-31';
  const closing_balances = buildBalancePosition(scale, 12, isLatestDay);
  const opening_balances: DemoBalanceSheetPosition = {
    ...closing_balances,
    cash_in_drawers: Math.max(0, closing_balances.cash_in_drawers - (flows.cash_inflow - flows.cash_outflow)),
    bank_and_digital_balance: Math.max(
      0,
      closing_balances.bank_and_digital_balance - (flows.digital_inflow - flows.digital_outflow)
    ),
    customer_receivables_dr: Math.max(0, closing_balances.customer_receivables_dr + flows.customer_collections - Math.round(flows.net_sales_revenue * 0.28)),
    supplier_payables: Math.max(0, closing_balances.supplier_payables + flows.supplier_payments - flows.purchases_credit_created),
    inventory_valuation_basis: 'HISTORICAL_UNAVAILABLE',
    inventory_valuation_wac: null,
    inventory_catalog_wac: null,
    inventory_mobile_cost: null,
    inventory_valuation_note: 'Opening inventory snapshot unavailable for prior day in demo preview.',
  };

  const exceptions: DemoReconciliationException[] = [
    ...(isLatestDay
      ? [
          {
            id: 'daily-open-sess',
            code: 'OPEN_CASH_SESSIONS',
            severity: 'WARNING' as const,
            title: 'Active Register Session Still Open',
            message: 'Close all active cash register sessions before finalising end-of-day cash count.',
            count: 1,
            blocking: false,
          },
        ]
      : [
          {
            id: 'daily-hist-inv',
            code: 'HISTORICAL_INVENTORY_SNAPSHOT_UNAVAILABLE',
            severity: 'WARNING' as const,
            title: 'Historical Inventory Snapshot Unavailable',
            message: 'No verified historical closing snapshot exists for this past date.',
            count: 1,
            blocking: false,
          },
        ]),
    ...(branchId === 'branch-city-demo'
      ? [
          {
            id: 'daily-null-branch',
            code: 'UNATTRIBUTED_BRANCH_SALES',
            severity: 'ERROR' as const,
            title: 'Unattributed Branch Transaction Detected',
            message: '1 sale record has NULL branch_id and blocks closing approval until resolved.',
            count: 1,
            blocking: true,
          },
        ]
      : []),
  ];

  return {
    date_pkt: datePkt,
    period_label_pkt: `${datePkt} (00:00–23:59 PKT)`,
    branch,
    status: datePkt < '2026-12-30' ? 'CLOSED' : 'OPEN',
    opening_balances,
    flows,
    closing_balances,
    exceptions,
    prepared_by: 'Imran Khan (Demo Admin)',
    verified_by: datePkt < '2026-12-30' ? 'Muhammad Tariq (Demo Owner)' : null,
    cash_session_status: isLatestDay ? 'OPEN' : 'CLOSED',
    deltas: {
      net_sales_pct: 6.4,
      gross_profit_pct: 4.8,
      expenses_pct: -3.1,
      purchases_pct: 11.2,
    },
  };
}

export const DEMO_CLOSING_HISTORY: DemoClosingHistoryRecord[] = [
  {
    id: 'demo-close-2026-11-org',
    period_key: '2026-11',
    period_type: 'MONTHLY',
    branch_id: 'all',
    scope_label: 'All Branches (Consolidated Demo)',
    status: 'CLOSED',
    exception_count: 1,
    approved_by: 'Imran Khan (Demo Admin)',
    approved_at_pkt: '2026-12-01 10:14 PKT',
    reopened_by: null,
    reopened_at_pkt: null,
    reopen_reason: null,
    snapshot_hash: 'sha256:9f3a8c12e74d5b01a9e47c2b33d8f901',
    notes: 'November 2026 monthly ledger approved after cash & supplier check.',
    snapshot_summary: {
      net_sales_revenue: 9_006_000,
      gross_profit: 1_693_128,
      net_operating_result: 1_261_528,
      purchases_total: 7_182_000,
      closing_cash_and_bank: 2_693_000,
      closing_receivables_dr: 1_550_000,
      closing_payables: 921_200,
    },
  },
  {
    id: 'demo-close-2026-12-29-main',
    period_key: '2026-12-29',
    period_type: 'DAILY',
    branch_id: 'branch-main-demo',
    scope_label: 'Main Branch (Demo)',
    status: 'CLOSED',
    exception_count: 0,
    approved_by: 'Abdullah (Demo Branch Admin)',
    approved_at_pkt: '2026-12-29 22:45 PKT',
    reopened_by: null,
    reopened_at_pkt: null,
    reopen_reason: null,
    snapshot_hash: 'sha256:4b1e77d09c88fa2210b4c1a9f0e2d611',
    notes: 'Drawer reconciled to Rs 0 variance.',
    snapshot_summary: {
      net_sales_revenue: 298_400,
      gross_profit: 56_398,
      net_operating_result: 43_100,
      purchases_total: 81_200,
      closing_cash_and_bank: 1_575_000,
      closing_receivables_dr: 998_000,
      closing_payables: 558_000,
    },
  },
  {
    id: 'demo-close-2026-10-org-reopened',
    period_key: '2026-10',
    period_type: 'MONTHLY',
    branch_id: 'all',
    scope_label: 'All Branches (Consolidated Demo)',
    status: 'REOPENED',
    exception_count: 2,
    approved_by: 'Imran Khan (Demo Admin)',
    approved_at_pkt: '2026-11-01 11:05 PKT',
    reopened_by: 'Muhammad Tariq (Demo Owner)',
    reopened_at_pkt: '2026-11-03 15:22 PKT',
    reopen_reason: 'Late supplier credit note (#SCN-104) received after initial monthly lock.',
    snapshot_hash: 'sha256:e20c451ab8f109dc73a551e409d12ab8',
    notes: 'Reopened under owner audit control; superseded by revised October closing.',
    snapshot_summary: {
      net_sales_revenue: 8_532_000,
      gross_profit: 1_604_016,
      net_operating_result: 1_189_016,
      purchases_total: 6_804_000,
      closing_cash_and_bank: 2_580_000,
      closing_receivables_dr: 1_519_000,
      closing_payables: 931_000,
    },
  },
  {
    id: 'demo-close-2025-annual',
    period_key: '2025',
    period_type: 'ANNUAL',
    branch_id: 'all',
    scope_label: 'All Branches (Consolidated Demo)',
    status: 'CLOSED',
    exception_count: 0,
    approved_by: 'Muhammad Tariq (Demo Owner)',
    approved_at_pkt: '2026-01-01 14:30 PKT',
    reopened_by: null,
    reopened_at_pkt: null,
    reopen_reason: null,
    snapshot_hash: 'sha256:7d91fe20aa448bc1209f7731cd0045ae',
    notes: 'FY 2025 annual closing locked and carried forward to 1 Jan 2026 opening balances.',
    snapshot_summary: {
      net_sales_revenue: 84_600_000,
      gross_profit: 15_904_800,
      net_operating_result: 11_420_000,
      purchases_total: 66_400_000,
      closing_cash_and_bank: 2_125_000,
      closing_receivables_dr: 1_240_000,
      closing_payables: 980_000,
    },
  },
];
