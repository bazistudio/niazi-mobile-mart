import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEMO_BRANCHES,
  DEMO_CLOSING_HISTORY,
  getDemoAnnualClosing,
  getDemoDailyClosing,
  getDemoMonthlyLedger,
  sumDemoFlows,
  type DemoFlowMetrics,
} from '../src/features/reports/mock/financialReportsMockData.ts';

function assertFlowAccountingInvariants(flows: DemoFlowMetrics, label: string) {
  assert.equal(
    flows.net_sales_revenue,
    flows.invoiced_sales - flows.discounts - flows.sales_returns,
    `${label}: net_sales_revenue must equal invoiced_sales - discounts - sales_returns`
  );
  assert.equal(
    flows.gross_profit,
    flows.net_sales_revenue - flows.total_cogs,
    `${label}: gross_profit must equal net_sales_revenue - total_cogs`
  );
  assert.equal(
    flows.net_operating_result,
    flows.gross_profit - flows.operating_expenses,
    `${label}: net_operating_result must equal gross_profit - operating_expenses (Purchases NEVER subtracted as OPEX)`
  );
  assert.equal(
    flows.purchases_total,
    flows.purchases_paid_at_receipt + flows.purchases_credit_created,
    `${label}: purchases_total must equal paid_at_receipt + credit_created`
  );
}

test('Daily Closing demo flows satisfy all accounting invariants across all demo branches', () => {
  for (const branch of DEMO_BRANCHES) {
    for (const datePkt of ['2026-12-31', '2026-12-29', '2026-06-15']) {
      const daily = getDemoDailyClosing(branch.id, datePkt);
      assertFlowAccountingInvariants(daily.flows, `Daily ${datePkt} (${branch.id})`);
      if (datePkt === '2026-12-31') {
        assert.equal(daily.closing_balances.inventory_valuation_basis, 'LIVE_CURRENT');
        assert.ok(daily.closing_balances.inventory_valuation_wac !== null);
      } else {
        assert.equal(daily.closing_balances.inventory_valuation_basis, 'HISTORICAL_UNAVAILABLE');
        assert.equal(daily.closing_balances.inventory_valuation_wac, null);
      }
    }
  }
});

test('Monthly Ledger demo flows and daily breakdown sums reconcile exactly for all 12 months', () => {
  for (const branch of DEMO_BRANCHES) {
    for (let month = 1; month <= 12; month += 1) {
      const monthly = getDemoMonthlyLedger(branch.id, 2026, month);
      assertFlowAccountingInvariants(monthly.flows, `Month 2026-${month} (${branch.id})`);

      const sumInvoiced = monthly.daily_breakdown.reduce((a, d) => a + d.invoiced_sales, 0);
      const sumReturns = monthly.daily_breakdown.reduce((a, d) => a + d.sales_returns, 0);
      const sumNetSales = monthly.daily_breakdown.reduce((a, d) => a + d.net_sales, 0);
      const sumPurchases = monthly.daily_breakdown.reduce((a, d) => a + d.purchases_total, 0);
      const sumOpex = monthly.daily_breakdown.reduce((a, d) => a + d.operating_expenses, 0);
      const sumCollections = monthly.daily_breakdown.reduce((a, d) => a + d.customer_collections, 0);
      const sumSupplierPay = monthly.daily_breakdown.reduce((a, d) => a + d.supplier_payments, 0);

      assert.equal(sumInvoiced, monthly.flows.invoiced_sales, `Month ${month} invoiced daily sum`);
      assert.equal(sumReturns, monthly.flows.sales_returns, `Month ${month} returns daily sum`);
      assert.equal(sumNetSales, monthly.flows.net_sales_revenue, `Month ${month} net sales daily sum`);
      assert.equal(sumPurchases, monthly.flows.purchases_total, `Month ${month} purchases daily sum`);
      assert.equal(sumOpex, monthly.flows.operating_expenses, `Month ${month} opex daily sum`);
      assert.equal(sumCollections, monthly.flows.customer_collections, `Month ${month} collections daily sum`);
      assert.equal(sumSupplierPay, monthly.flows.supplier_payments, `Month ${month} supplier pay daily sum`);

      if (month < 12) {
        assert.equal(monthly.closing_balances.inventory_valuation_basis, 'HISTORICAL_UNAVAILABLE');
        assert.equal(monthly.closing_balances.inventory_valuation_wac, null);
      } else {
        assert.equal(monthly.closing_balances.inventory_valuation_basis, 'LIVE_CURRENT');
        assert.ok(monthly.closing_balances.inventory_valuation_wac !== null);
      }
    }
  }
});

test('Annual Closing flows equal sum of 12 months while closing balances equal Dec 31 (never summed)', () => {
  for (const branch of DEMO_BRANCHES) {
    const annual = getDemoAnnualClosing(branch.id, 2026);
    assert.equal(annual.months.length, 12);
    assertFlowAccountingInvariants(annual.annual_flows, `Annual 2026 (${branch.id})`);

    const expectedFlows = sumDemoFlows(annual.months.map((m) => m.flows));
    assert.deepEqual(annual.annual_flows, expectedFlows, `Annual flows must equal sum of 12 months (${branch.id})`);

    const dec = annual.months[11];
    assert.deepEqual(
      annual.closing_balances,
      dec.closing_balances,
      `Annual closing_balances must equal 31 December balances (${branch.id})`
    );
    assert.deepEqual(
      annual.carry_forward_2027.opening_balances,
      annual.closing_balances,
      `1 Jan 2027 opening preview must carry forward 31 Dec 2026 closing balances (${branch.id})`
    );

    const sumOf12MonthReceivables = annual.months.reduce(
      (a, m) => a + m.closing_balances.customer_receivables_dr,
      0
    );
    assert.notEqual(
      annual.closing_balances.customer_receivables_dr,
      sumOf12MonthReceivables,
      'Balance-sheet receivables must NEVER be summed across 12 months'
    );
  }
});

test('Demo closing history includes closed, reopened, and annual audit records', () => {
  assert.ok(DEMO_CLOSING_HISTORY.some((r) => r.status === 'CLOSED'));
  assert.ok(DEMO_CLOSING_HISTORY.some((r) => r.status === 'REOPENED' && Boolean(r.reopen_reason)));
  assert.ok(DEMO_CLOSING_HISTORY.some((r) => r.period_type === 'ANNUAL'));
});
