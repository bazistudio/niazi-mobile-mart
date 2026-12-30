import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  pktDayBounds,
  pktMonthBounds,
  pktYearBounds,
  reconcileAnnualFlowsFromMonths,
  getDailyClosingReport,
  getMonthlyLedgerReport,
  getAnnualClosingReport,
  listFinancialPeriodClosings,
  getFinancialPeriodClosingDetail,
  approveFinancialPeriodClosing,
  reopenFinancialPeriodClosing,
  FinancialClosingRepoError,
  type AnnualMonthSummaryDto,
  type BalanceSheetSnapshot,
  type PeriodFlowMetrics,
} from '../repositories/financial_closing.repo';

function makeFlow(overrides: Partial<PeriodFlowMetrics> = {}): PeriodFlowMetrics {
  return {
    invoiced_sales: 100000,
    discounts: 5000,
    sales_returns: 10000,
    returns_count: 1,
    invoice_count: 10,
    net_sales_revenue: 85000,
    total_cogs: 60000,
    gross_profit: 25000,
    gross_margin_pct: 29.41,
    operating_expenses: 8000,
    expense_count: 2,
    net_operating_result: 17000,
    purchases_total: 70000,
    purchases_paid_at_receipt: 40000,
    purchases_credit_created: 30000,
    purchases_count: 3,
    customer_collections: 50000,
    customer_collections_count: 4,
    supplier_payments: 25000,
    supplier_payments_count: 2,
    cash_inflow: 50000,
    cash_outflow: 33000,
    digital_inflow: 10000,
    digital_outflow: 5000,
    ...overrides,
  };
}

function makeBalance(overrides: Partial<BalanceSheetSnapshot> = {}): BalanceSheetSnapshot {
  return {
    customer_receivables_dr: 40000,
    customer_advances_cr: 2000,
    customer_net_balance: 38000,
    supplier_payables: 30000,
    cash_in_drawers: 15000,
    bank_and_digital_balance: 90000,
    inventory_valuation_wac: null,
    inventory_catalog_wac: null,
    inventory_mobile_cost: null,
    inventory_valuation_basis: 'HISTORICAL_UNAVAILABLE',
    inventory_valuation_note: 'Historical inventory unavailable',
    ...overrides,
  };
}

function makeMockPool(queryImpl: (sql: string, params?: unknown[]) => Promise<any>) {
  const clientCalls: string[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      clientCalls.push(sql);
      return queryImpl(sql, params);
    },
    release: () => {},
  };
  const pool = {
    query: async (sql: string, params?: unknown[]) => queryImpl(sql, params),
    connect: async () => client,
  };
  return { pool: pool as any, clientCalls };
}

describe('Phase 1.1 — PKT Financial Closing Backend', () => {
  it('computes strict Asia/Karachi (UTC+05:00) half-open bounds for Dec 31 2026 vs Jan 1 2027', () => {
    const dec31 = pktDayBounds('2026-12-31');
    const jan01 = pktDayBounds('2027-01-01');
    const dec2026 = pktMonthBounds('2026-12');
    const year2026 = pktYearBounds(2026);

    // 2026-12-31 00:00:00 PKT = 2026-12-30T19:00:00.000Z
    assert.equal(dec31.start_iso, '2026-12-30T19:00:00.000Z');
    // 2027-01-01 00:00:00 PKT = 2026-12-31T19:00:00.000Z
    assert.equal(dec31.next_start_iso, '2026-12-31T19:00:00.000Z');
    assert.equal(jan01.start_iso, '2026-12-31T19:00:00.000Z');

    // Transaction at 23:59 PKT on 31 Dec 2026 (= 18:59 UTC) belongs to 2026, NOT 2027
    const tx2359Pkt = '2026-12-31T18:59:00.000Z';
    assert.ok(tx2359Pkt >= dec31.start_iso && tx2359Pkt < dec31.next_start_iso);
    assert.ok(!(tx2359Pkt >= jan01.start_iso && tx2359Pkt < jan01.next_start_iso));

    // Transaction at 00:01 PKT on 1 Jan 2027 (= 19:01 UTC on Dec 31) belongs to 2027, NOT 2026
    const tx0001Pkt = '2026-12-31T19:01:00.000Z';
    assert.ok(tx0001Pkt >= jan01.start_iso && tx0001Pkt < jan01.next_start_iso);
    assert.ok(!(tx0001Pkt >= year2026.start_iso && tx0001Pkt < year2026.next_start_iso));

    // Dec 2026 month end equals 2026 year end exactly
    assert.equal(dec2026.next_start_iso, year2026.next_start_iso);
    assert.equal(year2026.start_iso, '2025-12-31T19:00:00.000Z');
  });

  it('reconciles 12-month flows to annual totals without double-counting purchases as OPEX or summing balances', () => {
    const months: AnnualMonthSummaryDto[] = Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      period_key: `2026-${String(idx + 1).padStart(2, '0')}`,
      label: `M${idx + 1} 2026`,
      flows: makeFlow({
        net_sales_revenue: 100000,
        total_cogs: 70000,
        gross_profit: 30000,
        operating_expenses: 10000,
        net_operating_result: 20000,
        purchases_total: 80000,
        customer_collections: 90000,
        supplier_payments: 60000,
      }),
      closing_balances: makeBalance({
        customer_receivables_dr: (idx + 1) * 5000,
      }),
      closing_status: 'OPEN',
    }));

    const annual = reconcileAnnualFlowsFromMonths(months);
    assert.equal(annual.net_sales_revenue, 1_200_000);
    assert.equal(annual.total_cogs, 840_000);
    assert.equal(annual.gross_profit, 360_000);
    assert.equal(annual.operating_expenses, 120_000);
    // Net Operating Result = Gross Profit - OPEX (NOT Gross Profit - OPEX - Purchases!)
    assert.equal(annual.net_operating_result, 240_000);
    assert.equal(annual.purchases_total, 960_000);
    assert.equal(annual.customer_collections, 1_080_000);
    assert.equal(annual.supplier_payments, 720_000);

    // December closing balance is 60,000 — NOT the sum of 12 months (390,000)
    assert.equal(months[11].closing_balances.customer_receivables_dr, 60_000);
  });

  it('honestly marks historical inventory as HISTORICAL_UNAVAILABLE rather than fabricating live stock', async () => {
    const { pool } = makeMockPool(async () => ({ rows: [{}], rowCount: 0 }));
    const report = await getDailyClosingReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-06-15',
    });

    assert.equal(report.scope, 'BRANCH');
    assert.equal(report.closing_balances.inventory_valuation_wac, null);
    assert.equal(report.closing_balances.inventory_valuation_basis, 'HISTORICAL_UNAVAILABLE');
    assert.ok(
      report.exceptions.some((e) => e.code === 'HISTORICAL_INVENTORY_SNAPSHOT_UNAVAILABLE')
    );
  });

  it('prevents duplicate closing via 409 conflict on PostgreSQL 23505 (including NULL-branch org-wide closings)', async () => {
    const { pool, clientCalls } = makeMockPool(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO financial_period_closings')) {
        const err: any = new Error('duplicate key value violates unique constraint "uq_financial_period_closings_active"');
        err.code = '23505';
        throw err;
      }
      return { rows: [{}], rowCount: 0 };
    });

    await assert.rejects(
      () =>
        approveFinancialPeriodClosing(pool, {
          organizationId: 'org-1',
          branchId: null,
          periodType: 'DAILY',
          periodKey: '2026-12-20',
          approvedBy: 'admin-1',
          notes: 'Org-wide daily close',
        }),
      (err: unknown) => err instanceof FinancialClosingRepoError && err.statusCode === 409
    );

    assert.ok(clientCalls.includes('ROLLBACK'));
    assert.ok(!clientCalls.includes('COMMIT'));
  });

  it('reopens a closed period with mandatory reason and writes an audit event in one transaction', async () => {
    const { pool, clientCalls } = makeMockPool(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('UPDATE financial_period_closings')) {
        return {
          rows: [
            {
              id: 'close-1',
              organization_id: 'org-1',
              branch_id: null,
              period_type: 'ANNUAL',
              period_key: '2026',
              status: 'REOPENED',
              snapshot_hash: 'abc123',
              exception_count: 0,
              approved_by: 'admin-1',
              approved_at: '2027-01-01T00:00:00Z',
              reopened_by: 'admin-2',
              reopened_at: '2027-01-02T00:00:00Z',
              reopen_reason: 'Late supplier credit note adjustment',
              notes: null,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });

    await assert.rejects(
      () =>
        reopenFinancialPeriodClosing(pool, {
          organizationId: 'org-1',
          closingId: 'close-1',
          reopenedBy: 'admin-2',
          reason: 'no',
        }),
      /at least 5 characters/
    );

    const reopened = await reopenFinancialPeriodClosing(pool, {
      organizationId: 'org-1',
      closingId: 'close-1',
      reopenedBy: 'admin-2',
      reason: 'Late supplier credit note adjustment',
    });

    assert.equal(reopened.status, 'REOPENED');
    assert.equal(reopened.reopened_by, 'admin-2');
    assert.ok(clientCalls.some((q) => q.includes('INSERT INTO financial_period_closing_events')));
    assert.ok(clientCalls.includes('COMMIT'));
  });

  it('verifies Migration 076 defines NULL-safe partial unique index for organization-wide closings', () => {
    const migPath = path.resolve(__dirname, '../../../src-tauri/migrations/postgres/076_financial_period_closings.sql');
    const sql = fs.readFileSync(migPath, 'utf8');
    assert.ok(sql.includes('uq_financial_period_closings_active'));
    assert.ok(sql.includes("COALESCE(branch_id, '__ORG_WIDE__')"));
    assert.ok(sql.includes("WHERE status = 'CLOSED'"));
    assert.ok(sql.includes('financial_period_closing_events'));
  });

  it('reconciles monthly daily_breakdown returns, discounts, collections and supplier payments without placeholder zeros', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM sales s') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', gross_sales: '50000', discounts: '2000' }], rowCount: 1 };
      }
      if (sql.includes('FROM pos_direct_vouchers v') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', voucher_sales: '5000' }], rowCount: 1 };
      }
      if (sql.includes('FROM sales_returns sr') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', returns: '3000' }], rowCount: 1 };
      }
      if (sql.includes('FROM mobile_returns mr') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', returns: '1000' }], rowCount: 1 };
      }
      if (sql.includes('FROM customer_ledger_entries cle') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', collections: '18000' }], rowCount: 1 };
      }
      if (sql.includes('FROM supplier_ledger_entries sle') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', payments: '12000' }], rowCount: 1 };
      }
      if (sql.includes('FROM expenses e') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', expenses: '2500' }], rowCount: 1 };
      }
      if (sql.includes('FROM purchases p') && sql.includes('GROUP BY 1')) {
        return { rows: [{ day: '2026-12-05', purchases: '20000' }], rowCount: 1 };
      }
      return { rows: [{}], rowCount: 0 };
    });

    const monthly = await getMonthlyLedgerReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      year: 2026,
      month: 12,
    });

    assert.equal(monthly.daily_breakdown.length, 1);
    const day = monthly.daily_breakdown[0];
    assert.equal(day.date_pkt, '2026-12-05');
    assert.equal(day.invoiced_sales, 55000);
    assert.equal(day.discounts, 2000);
    assert.equal(day.sales_returns, 4000);
    assert.equal(day.net_sales, 49000);
    assert.equal(day.customer_collections, 18000);
    assert.equal(day.supplier_payments, 12000);
    assert.equal(day.operating_expenses, 2500);
    assert.equal(day.purchases_total, 20000);
  });

  it('rejects approval with 409 when blocking ERROR reconciliation exception exists', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('WHERE branch_id IS NULL')) {
        return { rows: [{ cnt: '2' }], rowCount: 1 };
      }
      return { rows: [{}], rowCount: 0 };
    });

    await assert.rejects(
      () =>
        approveFinancialPeriodClosing(pool, {
          organizationId: 'org-1',
          branchId: 'branch-1',
          periodType: 'DAILY',
          periodKey: '2026-12-20',
          approvedBy: 'admin-1',
        }),
      (err: unknown) => err instanceof FinancialClosingRepoError && err.statusCode === 409
    );
  });

  it('enforces branch isolation on frozen snapshot detail retrieval (GET /closings/:id)', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM financial_period_closings c')) {
        return {
          rows: [
            {
              id: 'close-org-1',
              organization_id: 'org-1',
              branch_id: null,
              branch_name: 'All Branches (Consolidated)',
              period_type: 'ANNUAL',
              period_key: '2026',
              status: 'CLOSED',
              snapshot_json: { year: 2026, annual_flows: { net_sales_revenue: 999000 } },
              carry_forward_json: { customer_receivables_dr: 50000 },
              snapshot_hash: 'deadbeef',
              exception_count: 0,
              approved_by: 'admin-1',
              approved_by_name: 'Imran Khan',
              approved_at: '2027-01-01T00:00:00Z',
              reopened_by: null,
              reopened_by_name: null,
              reopened_at: null,
              reopen_reason: null,
              notes: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM financial_period_closing_events e')) {
        return {
          rows: [
            {
              id: 'evt-1',
              closing_id: 'close-org-1',
              action: 'APPROVED',
              actor_user_id: 'admin-1',
              actor_name: 'Imran Khan',
              reason: null,
              snapshot_hash: 'deadbeef',
              created_at: '2027-01-01T00:00:00Z',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    // Branch user cannot access org-wide snapshot
    await assert.rejects(
      () =>
        getFinancialPeriodClosingDetail(pool, {
          organizationId: 'org-1',
          closingId: 'close-org-1',
          callerIsOrgAdmin: false,
          callerBranchId: 'branch-1',
        }),
      (err: unknown) => err instanceof FinancialClosingRepoError && err.statusCode === 403
    );

    // Org Admin retrieves frozen snapshot + append-only event trail
    const detail = await getFinancialPeriodClosingDetail(pool, {
      organizationId: 'org-1',
      closingId: 'close-org-1',
      callerIsOrgAdmin: true,
      callerBranchId: null,
    });
    assert.equal(detail.snapshot_hash, 'deadbeef');
    assert.equal(detail.events.length, 1);
    assert.equal(detail.events[0].action, 'APPROVED');
  });

  it('Test A: propagates unexpected PostgreSQL errors from authoritative financial queries instead of returning zero', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM account_ledger_entries ale')) {
        const err: any = new Error('canceling statement due to statement timeout');
        err.code = '57014';
        throw err;
      }
      return { rows: [{}], rowCount: 0 };
    });

    await assert.rejects(
      () =>
        getDailyClosingReport(pool, {
          organizationId: 'org-1',
          branchId: 'branch-1',
          date: '2026-06-15',
        }),
      (err: any) => err?.code === '57014'
    );
  });

  it('Test B: propagates 42P01 when an authoritative financial table is missing (no silent fallback)', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM cash_sessions cs') && sql.includes("cs.status = 'OPEN'")) {
        const err: any = new Error('relation "cash_sessions" does not exist');
        err.code = '42P01';
        throw err;
      }
      return { rows: [{}], rowCount: 0 };
    });

    await assert.rejects(
      () =>
        getDailyClosingReport(pool, {
          organizationId: 'org-1',
          branchId: 'branch-1',
          date: '2026-06-15',
        }),
      (err: any) => err?.code === '42P01'
    );
  });

  it('Test C: supports pre-Migration-076 42P01 fallback strictly on optional financial_period_closings', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM financial_period_closings')) {
        const err: any = new Error('relation "financial_period_closings" does not exist');
        err.code = '42P01';
        throw err;
      }
      return { rows: [{}], rowCount: 0 };
    });

    const daily = await getDailyClosingReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-06-15',
    });
    assert.equal(daily.closing_record, null);

    const history = await listFinancialPeriodClosings(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
    });
    assert.deepEqual(history, []);
  });

  it('Test D: propagates non-42P01 errors from optional financial_period_closings table', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM financial_period_closings')) {
        const err: any = new Error('permission denied for table financial_period_closings');
        err.code = '42501';
        throw err;
      }
      return { rows: [{}], rowCount: 0 };
    });

    await assert.rejects(
      () =>
        listFinancialPeriodClosings(pool, {
          organizationId: 'org-1',
          branchId: 'branch-1',
        }),
      (err: any) => err?.code === '42501'
    );
  });

  it('Test E: rejects monthly ledger report when an authoritative daily_breakdown query fails', async () => {
    const { pool } = makeMockPool(async (sql: string) => {
      if (sql.includes('FROM sales_returns sr') && sql.includes('GROUP BY 1')) {
        const err: any = new Error('permission denied for table sales_returns');
        err.code = '42501';
        throw err;
      }
      return { rows: [{}], rowCount: 0 };
    });

    await assert.rejects(
      () =>
        getMonthlyLedgerReport(pool, {
          organizationId: 'org-1',
          branchId: 'branch-1',
          year: 2026,
          month: 12,
        }),
      (err: any) => err?.code === '42501'
    );
  });

  // ── Sub-Stage 1A (P-2): Supplier Ledger Sign Convention Regression Suite ───
  // Authoritative NMM supplier convention:
  //   PURCHASE = DEBIT (increases payable)
  //   PAYMENT  = CREDIT (reduces payable)
  //   PAYABLE  = SUM(debit) - SUM(credit)

  it('Sub-Stage 1A: computes supplier payable (SUM(debit)-SUM(credit)) and supplier payments (SUM(credit)) accurately across all scenarios', async () => {
    interface LedgerRow {
      supplier_id: string;
      branch_id: string;
      entry_type: 'PURCHASE' | 'PAYMENT';
      debit: number;
      credit: number;
      created_at: string;
    }

    function buildSupplierLedgerPool(rows: LedgerRow[]) {
      const capturedSql: string[] = [];
      const { pool } = makeMockPool(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM supplier_ledger_entries sle')) {
          capturedSql.push(sql);

          // Assert exact corrected SQL expressions (never reversed debit/credit)
          if (sql.includes('WITH per_supplier')) {
            assert.ok(
              sql.includes('SUM(sle.debit) - SUM(sle.credit)'),
              'Supplier payables query must compute SUM(sle.debit) - SUM(sle.credit)'
            );
            const branchFilter = (params?.[1] as string | null) ?? null;
            const asOfIso = String(params?.[2] ?? '');
            const bySupplier = new Map<string, number>();
            for (const r of rows) {
              if (branchFilter && r.branch_id !== branchFilter) continue;
              if (r.created_at >= asOfIso) continue;
              bySupplier.set(r.supplier_id, (bySupplier.get(r.supplier_id) ?? 0) + (r.debit - r.credit));
            }
            let payables = 0;
            for (const bal of bySupplier.values()) {
              if (bal > 0) payables += bal;
            }
            return { rows: [{ payables: String(payables) }], rowCount: 1 };
          }

          if (sql.includes("sle.entry_type = 'PAYMENT'") && sql.includes('GROUP BY 1')) {
            assert.ok(
              sql.includes('SUM(sle.credit)'),
              'Monthly daily_breakdown supplier payments must sum sle.credit'
            );
            const branchFilter = (params?.[1] as string | null) ?? null;
            const startIso = String(params?.[2] ?? '');
            const nextStartIso = String(params?.[3] ?? '');
            const byDay = new Map<string, number>();
            for (const r of rows) {
              if (r.entry_type !== 'PAYMENT') continue;
              if (branchFilter && r.branch_id !== branchFilter) continue;
              if (r.created_at < startIso || r.created_at >= nextStartIso) continue;
              const pktDay = new Date(Date.parse(r.created_at) + 5 * 3600 * 1000).toISOString().slice(0, 10);
              byDay.set(pktDay, (byDay.get(pktDay) ?? 0) + r.credit);
            }
            return {
              rows: Array.from(byDay.entries()).map(([day, payments]) => ({ day, payments: String(payments) })),
              rowCount: byDay.size,
            };
          }

          if (sql.includes("sle.entry_type = 'PAYMENT'")) {
            assert.ok(
              sql.includes('SUM(sle.credit)'),
              'Period flow supplier payments must sum sle.credit'
            );
            const branchFilter = (params?.[1] as string | null) ?? null;
            const startIso = String(params?.[2] ?? '');
            const nextStartIso = String(params?.[3] ?? '');
            let total = 0;
            let cnt = 0;
            for (const r of rows) {
              if (r.entry_type !== 'PAYMENT') continue;
              if (branchFilter && r.branch_id !== branchFilter) continue;
              if (r.created_at < startIso || r.created_at >= nextStartIso) continue;
              total += r.credit;
              cnt += 1;
            }
            return { rows: [{ total: String(total), cnt: String(cnt) }], rowCount: 1 };
          }
        }
        return { rows: [{}], rowCount: 0 };
      });
      return { pool, capturedSql };
    }

    // 1. Canonical example: Purchase debit Rs 12,000 - Payment credit Rs 3,200 = Rs 8,800 payable
    //    Plus branch isolation (branch-2 entry excluded) & date filtering (2026-12-20 excluded from 2026-12-15)
    const rows: LedgerRow[] = [
      { supplier_id: 'sup-1', branch_id: 'branch-1', entry_type: 'PURCHASE', debit: 12000, credit: 0, created_at: '2026-12-15T06:00:00.000Z' },
      { supplier_id: 'sup-1', branch_id: 'branch-1', entry_type: 'PAYMENT', debit: 0, credit: 3200, created_at: '2026-12-15T08:00:00.000Z' },
      // Different branch (must be excluded when branchId = 'branch-1')
      { supplier_id: 'sup-2', branch_id: 'branch-2', entry_type: 'PURCHASE', debit: 50000, credit: 0, created_at: '2026-12-15T07:00:00.000Z' },
      { supplier_id: 'sup-2', branch_id: 'branch-2', entry_type: 'PAYMENT', debit: 0, credit: 10000, created_at: '2026-12-15T09:00:00.000Z' },
      // Future date relative to 2026-12-15 (must be excluded from 2026-12-15, included in Dec 2026 monthly)
      { supplier_id: 'sup-1', branch_id: 'branch-1', entry_type: 'PAYMENT', debit: 0, credit: 2000, created_at: '2026-12-20T08:00:00.000Z' },
    ];

    const { pool } = buildSupplierLedgerPool(rows);
    const daily = await getDailyClosingReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-12-15',
    });
    assert.equal(daily.flows.supplier_payments, 3200);
    assert.equal(daily.flows.supplier_payments_count, 1);
    assert.equal(daily.closing_balances.supplier_payables, 8800);

    const monthly = await getMonthlyLedgerReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      year: 2026,
      month: 12,
    });
    assert.equal(monthly.flows.supplier_payments, 5200);
    assert.equal(monthly.closing_balances.supplier_payables, 6800);
    const dec15Row = monthly.daily_breakdown.find((d) => d.date_pkt === '2026-12-15');
    const dec20Row = monthly.daily_breakdown.find((d) => d.date_pkt === '2026-12-20');
    assert.equal(dec15Row?.supplier_payments, 3200);
    assert.equal(dec20Row?.supplier_payments, 2000);

    // 2. No supplier payments: payable equals total purchase debit
    const { pool: noPayPool } = buildSupplierLedgerPool([
      { supplier_id: 'sup-1', branch_id: 'branch-1', entry_type: 'PURCHASE', debit: 15000, credit: 0, created_at: '2026-12-15T06:00:00.000Z' },
    ]);
    const noPayDaily = await getDailyClosingReport(noPayPool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-12-15',
    });
    assert.equal(noPayDaily.flows.supplier_payments, 0);
    assert.equal(noPayDaily.closing_balances.supplier_payables, 15000);

    // 3. Fully paid supplier: payable equals 0
    const { pool: paidPool } = buildSupplierLedgerPool([
      { supplier_id: 'sup-1', branch_id: 'branch-1', entry_type: 'PURCHASE', debit: 9000, credit: 0, created_at: '2026-12-15T06:00:00.000Z' },
      { supplier_id: 'sup-1', branch_id: 'branch-1', entry_type: 'PAYMENT', debit: 0, credit: 9000, created_at: '2026-12-15T07:00:00.000Z' },
    ]);
    const paidDaily = await getDailyClosingReport(paidPool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-12-15',
    });
    assert.equal(paidDaily.flows.supplier_payments, 9000);
    assert.equal(paidDaily.closing_balances.supplier_payables, 0);

    // 4. Zero-entry supplier: payable equals 0
    const { pool: emptyPool } = buildSupplierLedgerPool([]);
    const emptyDaily = await getDailyClosingReport(emptyPool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-12-15',
    });
    assert.equal(emptyDaily.flows.supplier_payments, 0);
    assert.equal(emptyDaily.closing_balances.supplier_payables, 0);
  });

  // ── Stage 1E-1C Regression Tests: Financial Closing DRAFT Purchase Exclusion ──
  it('Stage 1E-1C: excludes DRAFT, CANCELLED, and DEMAND_DRAFT purchases while including COMPLETED and legacy NULL-stage purchases across daily, monthly, and annual closing', async () => {
    interface MockPurchaseRow {
      id: string;
      organization_id: string;
      branch_id: string;
      status: 'DRAFT' | 'COMPLETED' | 'CANCELLED';
      invoice_stage: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY' | null;
      total_amount: number;
      paid_amount: number;
      created_at: string;
    }

    const purchaseRows: MockPurchaseRow[] = [
      // Dec 15 — valid COMPLETED + RECEIVED_INVENTORY (INCLUDED)
      { id: 'p-1', organization_id: 'org-1', branch_id: 'branch-1', status: 'COMPLETED', invoice_stage: 'RECEIVED_INVENTORY', total_amount: 50000, paid_amount: 20000, created_at: '2026-12-15T06:00:00.000Z' },
      // Dec 15 — DRAFT + DEMAND_DRAFT (EXCLUDED)
      { id: 'p-2', organization_id: 'org-1', branch_id: 'branch-1', status: 'DRAFT', invoice_stage: 'DEMAND_DRAFT', total_amount: 120000, paid_amount: 0, created_at: '2026-12-15T07:00:00.000Z' },
      // Dec 15 — CANCELLED (EXCLUDED)
      { id: 'p-3', organization_id: 'org-1', branch_id: 'branch-1', status: 'CANCELLED', invoice_stage: 'RECEIVED_INVENTORY', total_amount: 40000, paid_amount: 0, created_at: '2026-12-15T08:00:00.000Z' },
      // Dec 15 — defensive guard: COMPLETED carrying DEMAND_DRAFT stage (EXCLUDED)
      { id: 'p-4', organization_id: 'org-1', branch_id: 'branch-1', status: 'COMPLETED', invoice_stage: 'DEMAND_DRAFT', total_amount: 35000, paid_amount: 0, created_at: '2026-12-15T09:00:00.000Z' },
      // Dec 20 — legacy pre-057 COMPLETED row with NULL invoice_stage (INCLUDED)
      { id: 'p-5', organization_id: 'org-1', branch_id: 'branch-1', status: 'COMPLETED', invoice_stage: null, total_amount: 25000, paid_amount: 25000, created_at: '2026-12-20T06:00:00.000Z' },
      // Mar 10 — valid COMPLETED + RECEIVED_INVENTORY for Annual reconciliation (INCLUDED)
      { id: 'p-6', organization_id: 'org-1', branch_id: 'branch-1', status: 'COMPLETED', invoice_stage: 'RECEIVED_INVENTORY', total_amount: 80000, paid_amount: 50000, created_at: '2026-03-10T06:00:00.000Z' },
      // Mar 10 — DRAFT + DEMAND_DRAFT (EXCLUDED from March & Annual)
      { id: 'p-7', organization_id: 'org-1', branch_id: 'branch-1', status: 'DRAFT', invoice_stage: 'DEMAND_DRAFT', total_amount: 90000, paid_amount: 0, created_at: '2026-03-10T07:00:00.000Z' },
      // Dec 15 — different branch (EXCLUDED when branchId = 'branch-1')
      { id: 'p-8', organization_id: 'org-1', branch_id: 'branch-2', status: 'COMPLETED', invoice_stage: 'RECEIVED_INVENTORY', total_amount: 70000, paid_amount: 70000, created_at: '2026-12-15T10:00:00.000Z' },
    ];

    function filterByEmittedSql(sql: string, params: unknown[]): MockPurchaseRow[] {
      const orgId = String(params[0] ?? '');
      const branchId = (params[1] as string | null) ?? null;
      const startIso = String(params[2] ?? '');
      const nextStartIso = String(params[3] ?? '');
      const requiresCompleted = sql.includes("p.status = 'COMPLETED'");
      const excludesCancelledOnly = sql.includes("p.status != 'CANCELLED'");
      const excludesDemandDraftStage = sql.includes("COALESCE(p.invoice_stage, 'RECEIVED_INVENTORY') != 'DEMAND_DRAFT'");

      return purchaseRows.filter((r) => {
        if (r.organization_id !== orgId) return false;
        if (branchId && r.branch_id !== branchId) return false;
        if (r.created_at < startIso || r.created_at >= nextStartIso) return false;
        if (requiresCompleted && r.status !== 'COMPLETED') return false;
        if (excludesCancelledOnly && r.status === 'CANCELLED') return false;
        if (excludesDemandDraftStage && (r.invoice_stage ?? 'RECEIVED_INVENTORY') === 'DEMAND_DRAFT') return false;
        return true;
      });
    }

    const { pool } = makeMockPool(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM purchases p')) {
        const matched = filterByEmittedSql(sql, params);
        if (sql.includes('GROUP BY 1')) {
          const byDay = new Map<string, number>();
          for (const r of matched) {
            const pktDay = new Date(Date.parse(r.created_at) + 5 * 3600 * 1000).toISOString().slice(0, 10);
            byDay.set(pktDay, (byDay.get(pktDay) ?? 0) + r.total_amount);
          }
          return {
            rows: Array.from(byDay.entries()).map(([day, purchases]) => ({ day, purchases: String(purchases) })),
            rowCount: byDay.size,
          };
        }
        const total = matched.reduce((acc, r) => acc + r.total_amount, 0);
        const paid = matched.reduce((acc, r) => acc + r.paid_amount, 0);
        const credit = matched.reduce((acc, r) => acc + Math.max(r.total_amount - r.paid_amount, 0), 0);
        return {
          rows: [{ total: String(total), paid: String(paid), credit: String(credit), cnt: String(matched.length) }],
          rowCount: 1,
        };
      }
      return { rows: [{}], rowCount: 0 };
    });

    // 1. Daily Closing (2026-12-15, branch-1): ONLY p-1 (50k total, 20k paid, 30k credit, count 1)
    const daily = await getDailyClosingReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      date: '2026-12-15',
    });
    assert.equal(daily.flows.purchases_total, 50000);
    assert.equal(daily.flows.purchases_paid_at_receipt, 20000);
    assert.equal(daily.flows.purchases_credit_created, 30000);
    assert.equal(daily.flows.purchases_count, 1);

    // 2. Monthly Ledger (2026-12, branch-1): p-1 (50k) + legacy NULL-stage p-5 (25k) = 75k total, 45k paid, 30k credit, count 2
    const monthly = await getMonthlyLedgerReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      year: 2026,
      month: 12,
    });
    assert.equal(monthly.flows.purchases_total, 75000);
    assert.equal(monthly.flows.purchases_paid_at_receipt, 45000);
    assert.equal(monthly.flows.purchases_credit_created, 30000);
    assert.equal(monthly.flows.purchases_count, 2);
    assert.equal(monthly.daily_breakdown.find((d) => d.date_pkt === '2026-12-15')?.purchases_total, 50000);
    assert.equal(monthly.daily_breakdown.find((d) => d.date_pkt === '2026-12-20')?.purchases_total, 25000);

    // 3. Annual Summary (2026, branch-1): Mar p-6 (80k) + Dec p-1 (50k) + Dec p-5 (25k) = 155k total, 95k paid, 60k credit, count 3
    const annual = await getAnnualClosingReport(pool, {
      organizationId: 'org-1',
      branchId: 'branch-1',
      year: 2026,
    });
    assert.equal(annual.months[2].flows.purchases_total, 80000);
    assert.equal(annual.months[2].flows.purchases_count, 1);
    assert.equal(annual.months[11].flows.purchases_total, 75000);
    assert.equal(annual.months[11].flows.purchases_count, 2);
    assert.equal(annual.annual_flows.purchases_total, 155000);
    assert.equal(annual.annual_flows.purchases_paid_at_receipt, 95000);
    assert.equal(annual.annual_flows.purchases_credit_created, 60000);
    assert.equal(annual.annual_flows.purchases_count, 3);
  });
});
