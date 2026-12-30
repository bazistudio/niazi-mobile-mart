/**
 * Stage 1C (P-4) Regression Tests — Cash Daily Summary Categorization & PKT Boundaries
 *
 * Pure helper + mocked-pool tests (ZERO database writes).
 * Covers:
 *   A. Normal categorization of all 10 recognized movement types
 *   B. Opposite-direction reversals (IN & OUT reversal buckets)
 *   C. Unknown movement types (other_in / other_out) & fail-closed invalid direction rejection (500)
 *   D. Reconciliation invariants & approved Rs 10,000 / 42,200 / 32,500 / 19,700 sample
 *   E. Shared aggregation parity across OPEN-session and historical/no-session paths
 *   F. Empty-day behavior (session_status: 'NONE', all zeroes)
 *   G. PKT (Asia/Karachi, UTC+05:00) half-open boundaries, midnight/month/leap/year rollovers,
 *      00:00–04:59 PKT fallback, and strict invalid/impossible date rejection (400)
 *   H. Legacy 15-field DTO compatibility (including net cash_sales & net cash_expenses)
 */

import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import type { Pool } from 'pg';
import {
  aggregateCashMovements,
  CashInBreakdownDto,
  CashMovementAggregateRow,
  CashOutBreakdownDto,
  CashRepoError,
  getDailySummary,
  getPktDayBounds,
  getPktTodayYmd,
} from '../repositories/cash.repo';

const BRANCH_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';

function sumCashInBreakdown(b: CashInBreakdownDto): number {
  return (
    b.sale_payments +
    b.customer_payments +
    b.repair_advances +
    b.repair_settlements +
    b.cash_adjustments +
    b.reversals_in +
    b.other_in
  );
}

function sumCashOutBreakdown(b: CashOutBreakdownDto): number {
  return (
    b.supplier_payments +
    b.cash_expenses +
    b.mobile_purchases +
    b.return_refunds +
    b.exchange_refunds +
    b.cash_adjustments +
    b.reversals_out +
    b.other_out
  );
}

function assertNonNegativeBreakdowns(
  inB: CashInBreakdownDto,
  outB: CashOutBreakdownDto
): void {
  for (const [k, v] of Object.entries(inB)) {
    assert.ok(v >= 0, `cash_in_breakdown.${k} must be non-negative, got ${v}`);
  }
  for (const [k, v] of Object.entries(outB)) {
    assert.ok(v >= 0, `cash_out_breakdown.${k} must be non-negative, got ${v}`);
  }
}

interface MockQueryCall {
  sql: string;
  params: unknown[];
}

function createMockPool(opts: {
  openSession?: Record<string, unknown> | null;
  historicalSession?: Record<string, unknown> | null;
  movements?: CashMovementAggregateRow[];
}): { pool: Pool; calls: MockQueryCall[] } {
  const calls: MockQueryCall[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("FROM cash_sessions") && sql.includes("status = 'OPEN'")) {
        return { rows: opts.openSession ? [opts.openSession] : [] };
      }
      if (sql.includes("FROM cash_sessions") && sql.includes("business_date = $2")) {
        return { rows: opts.historicalSession ? [opts.historicalSession] : [] };
      }
      if (sql.includes("FROM cash_movements")) {
        return { rows: opts.movements ?? [] };
      }
      throw new Error(`Unexpected SQL in mock pool: ${sql}`);
    },
  } as unknown as Pool;
  return { pool, calls };
}

describe('Stage 1C (P-4) — Cash Daily Summary Categorization & PKT Boundaries', () => {
  test('A. Normal categorization of all 10 recognized movement types', () => {
    const rows: CashMovementAggregateRow[] = [
      { movement_type: 'SALE_PAYMENT', direction: 'IN', total: '20000' },
      { movement_type: 'CUSTOMER_PAYMENT', direction: 'IN', total: '5000' },
      { movement_type: 'REPAIR_ADVANCE', direction: 'IN', total: '1500' },
      { movement_type: 'REPAIR_SETTLEMENT', direction: 'IN', total: '3500' },
      { movement_type: 'CASH_ADJUSTMENT', direction: 'IN', total: '800' },
      { movement_type: 'SUPPLIER_PAYMENT', direction: 'OUT', total: '9000' },
      { movement_type: 'EXPENSE', direction: 'OUT', total: '1200' },
      { movement_type: 'MOBILE_PURCHASE', direction: 'OUT', total: '14000' },
      { movement_type: 'RETURN_REFUND', direction: 'OUT', total: '900' },
      { movement_type: 'EXCHANGE_REFUND', direction: 'OUT', total: '400' },
      { movement_type: 'CASH_ADJUSTMENT', direction: 'OUT', total: '250' },
    ];

    const agg = aggregateCashMovements(rows);

    assert.equal(agg.cash_in_breakdown.sale_payments, 20000);
    assert.equal(agg.cash_in_breakdown.customer_payments, 5000);
    assert.equal(agg.cash_in_breakdown.repair_advances, 1500);
    assert.equal(agg.cash_in_breakdown.repair_settlements, 3500);
    assert.equal(agg.cash_in_breakdown.cash_adjustments, 800);
    assert.equal(agg.cash_in_breakdown.reversals_in, 0);
    assert.equal(agg.cash_in_breakdown.other_in, 0);

    assert.equal(agg.cash_out_breakdown.supplier_payments, 9000);
    assert.equal(agg.cash_out_breakdown.cash_expenses, 1200);
    assert.equal(agg.cash_out_breakdown.mobile_purchases, 14000);
    assert.equal(agg.cash_out_breakdown.return_refunds, 900);
    assert.equal(agg.cash_out_breakdown.exchange_refunds, 400);
    assert.equal(agg.cash_out_breakdown.cash_adjustments, 250);
    assert.equal(agg.cash_out_breakdown.reversals_out, 0);
    assert.equal(agg.cash_out_breakdown.other_out, 0);

    assert.equal(agg.total_cash_in, 30800);
    assert.equal(agg.total_cash_out, 25750);
    assert.equal(sumCashInBreakdown(agg.cash_in_breakdown), agg.total_cash_in);
    assert.equal(sumCashOutBreakdown(agg.cash_out_breakdown), agg.total_cash_out);
    assertNonNegativeBreakdowns(agg.cash_in_breakdown, agg.cash_out_breakdown);
  });

  test('B. Opposite-direction reversals route exclusively to reversals_in / reversals_out', () => {
    const rows: CashMovementAggregateRow[] = [
      // OUT-primary types arriving as IN reversals -> reversals_in
      { movement_type: 'EXPENSE', direction: 'IN', total: '500' },
      { movement_type: 'SUPPLIER_PAYMENT', direction: 'IN', total: '600' },
      { movement_type: 'MOBILE_PURCHASE', direction: 'IN', total: '700' },
      { movement_type: 'RETURN_REFUND', direction: 'IN', total: '800' },
      { movement_type: 'EXCHANGE_REFUND', direction: 'IN', total: '900' },
      // IN-primary types arriving as OUT reversals -> reversals_out
      { movement_type: 'SALE_PAYMENT', direction: 'OUT', total: '100' },
      { movement_type: 'CUSTOMER_PAYMENT', direction: 'OUT', total: '200' },
      { movement_type: 'REPAIR_ADVANCE', direction: 'OUT', total: '300' },
      { movement_type: 'REPAIR_SETTLEMENT', direction: 'OUT', total: '400' },
    ];

    const agg = aggregateCashMovements(rows);

    assert.equal(agg.cash_in_breakdown.reversals_in, 3500);
    assert.equal(agg.cash_in_breakdown.other_in, 0);
    assert.equal(agg.cash_in_breakdown.sale_payments, 0);
    assert.equal(agg.cash_in_breakdown.customer_payments, 0);
    assert.equal(agg.cash_in_breakdown.repair_advances, 0);
    assert.equal(agg.cash_in_breakdown.repair_settlements, 0);

    assert.equal(agg.cash_out_breakdown.reversals_out, 1000);
    assert.equal(agg.cash_out_breakdown.other_out, 0);
    assert.equal(agg.cash_out_breakdown.supplier_payments, 0);
    assert.equal(agg.cash_out_breakdown.cash_expenses, 0);
    assert.equal(agg.cash_out_breakdown.mobile_purchases, 0);
    assert.equal(agg.cash_out_breakdown.return_refunds, 0);
    assert.equal(agg.cash_out_breakdown.exchange_refunds, 0);

    assert.equal(agg.total_cash_in, 3500);
    assert.equal(agg.total_cash_out, 1000);
    assert.equal(sumCashInBreakdown(agg.cash_in_breakdown), agg.total_cash_in);
    assert.equal(sumCashOutBreakdown(agg.cash_out_breakdown), agg.total_cash_out);
    assertNonNegativeBreakdowns(agg.cash_in_breakdown, agg.cash_out_breakdown);
  });

  test('C1. Unknown movement types with valid IN/OUT directions route to other_in / other_out without double-counting', () => {
    const rows: CashMovementAggregateRow[] = [
      { movement_type: 'STAFF_SALARY', direction: 'OUT', total: '4500' },
      { movement_type: 'LEGACY_CUSTOM_FEE', direction: 'IN', total: '200' },
      { movement_type: 'UNKNOWN_CREDIT', direction: 'IN', total: '350' },
    ];

    const agg = aggregateCashMovements(rows);

    assert.equal(agg.cash_in_breakdown.other_in, 550);
    assert.equal(agg.cash_out_breakdown.other_out, 4500);
    assert.equal(agg.total_cash_in, 550);
    assert.equal(agg.total_cash_out, 4500);
    assert.equal(agg.cash_sales, 0);
    assert.equal(agg.cash_expenses, 0);
    assert.equal(sumCashInBreakdown(agg.cash_in_breakdown), agg.total_cash_in);
    assert.equal(sumCashOutBreakdown(agg.cash_out_breakdown), agg.total_cash_out);
    assertNonNegativeBreakdowns(agg.cash_in_breakdown, agg.cash_out_breakdown);
  });

  test('C2. Invalid directions (INVALID_DIR, empty, null, undefined) throw fail-closed CashRepoError(500) in helper and getDailySummary', async () => {
    const invalidDirections: unknown[] = ['INVALID_DIR', '', null, undefined];

    for (const badDir of invalidDirections) {
      const badRows: CashMovementAggregateRow[] = [
        { movement_type: 'SALE_PAYMENT', direction: 'IN', total: '1000' },
        { movement_type: 'EXPENSE', direction: badDir, total: '500' },
      ];

      // 1. Direct aggregateCashMovements rejection
      assert.throws(
        () => aggregateCashMovements(badRows),
        (err: unknown) => err instanceof CashRepoError && err.statusCode === 500,
        `Expected CashRepoError(500) from aggregateCashMovements for direction=${String(badDir)}`
      );

      // 2. getDailySummary OPEN-session path rejection
      const openMock = createMockPool({
        openSession: {
          id: SESSION_ID,
          branch_id: BRANCH_ID,
          business_date: '2026-05-15',
          opening_cash: '1000',
          status: 'OPEN',
          opened_at: '2026-05-15T04:00:00.000Z',
        },
        movements: badRows,
      });
      await assert.rejects(
        () => getDailySummary(openMock.pool, BRANCH_ID),
        (err: unknown) => err instanceof CashRepoError && err.statusCode === 500,
        `Expected CashRepoError(500) from OPEN getDailySummary for direction=${String(badDir)}`
      );

      // 3. getDailySummary historical/no-session path rejection
      const histMock = createMockPool({
        openSession: null,
        historicalSession: null,
        movements: badRows,
      });
      await assert.rejects(
        () => getDailySummary(histMock.pool, BRANCH_ID, '2026-05-15'),
        (err: unknown) => err instanceof CashRepoError && err.statusCode === 500,
        `Expected CashRepoError(500) from historical getDailySummary for direction=${String(badDir)}`
      );
    }
  });

  test('D & H. Approved sample calculation (Opening 10,000 / IN 42,200 / OUT 32,500 / Closing 19,700) + legacy 15-field compatibility', async () => {
    const sampleRows: CashMovementAggregateRow[] = [
      { movement_type: 'SALE_PAYMENT', direction: 'IN', total: '25000' },
      { movement_type: 'CUSTOMER_PAYMENT', direction: 'IN', total: '8000' },
      { movement_type: 'REPAIR_ADVANCE', direction: 'IN', total: '3000' },
      { movement_type: 'REPAIR_SETTLEMENT', direction: 'IN', total: '4500' },
      { movement_type: 'CASH_ADJUSTMENT', direction: 'IN', total: '1000' },
      { movement_type: 'EXPENSE', direction: 'OUT', total: '2000' },
      { movement_type: 'EXPENSE', direction: 'IN', total: '500' },
      { movement_type: 'SUPPLIER_PAYMENT', direction: 'OUT', total: '12000' },
      { movement_type: 'MOBILE_PURCHASE', direction: 'OUT', total: '15000' },
      { movement_type: 'RETURN_REFUND', direction: 'OUT', total: '1500' },
      { movement_type: 'EXCHANGE_REFUND', direction: 'OUT', total: '700' },
      { movement_type: 'CASH_ADJUSTMENT', direction: 'OUT', total: '300' },
      { movement_type: 'SALE_PAYMENT', direction: 'OUT', total: '1000' },
      { movement_type: 'LEGACY_CUSTOM_FEE', direction: 'IN', total: '200' },
    ];

    const { pool } = createMockPool({
      openSession: {
        id: SESSION_ID,
        branch_id: BRANCH_ID,
        business_date: '2026-05-15',
        opening_cash: '10000',
        actual_closing_cash: null,
        cash_variance: null,
        status: 'OPEN',
        opened_at: '2026-05-15T04:00:00.000Z',
      },
      movements: sampleRows,
    });

    const summary = await getDailySummary(pool, BRANCH_ID);

    // Gross totals & expected closing cash
    assert.equal(summary.opening_cash, 10000);
    assert.equal(summary.total_cash_in, 42200);
    assert.equal(summary.total_cash_out, 32500);
    assert.equal(summary.expected_closing_cash, 19700);
    assert.equal(
      summary.expected_closing_cash,
      summary.opening_cash + summary.total_cash_in - summary.total_cash_out
    );

    // Exact gross directional breakdowns
    assert.deepEqual(summary.cash_in_breakdown, {
      sale_payments: 25000,
      customer_payments: 8000,
      repair_advances: 3000,
      repair_settlements: 4500,
      cash_adjustments: 1000,
      reversals_in: 500,
      other_in: 200,
    });
    assert.deepEqual(summary.cash_out_breakdown, {
      supplier_payments: 12000,
      cash_expenses: 2000,
      mobile_purchases: 15000,
      return_refunds: 1500,
      exchange_refunds: 700,
      cash_adjustments: 300,
      reversals_out: 1000,
      other_out: 0,
    });

    // Mathematical reconciliation invariants
    assert.equal(sumCashInBreakdown(summary.cash_in_breakdown), summary.total_cash_in);
    assert.equal(sumCashOutBreakdown(summary.cash_out_breakdown), summary.total_cash_out);
    assertNonNegativeBreakdowns(summary.cash_in_breakdown, summary.cash_out_breakdown);

    // Legacy 15-field compatibility (including net cash_sales & net cash_expenses)
    assert.equal(summary.session_id, SESSION_ID);
    assert.equal(summary.session_status, 'OPEN');
    assert.equal(summary.business_date, '2026-05-15');
    assert.equal(summary.cash_sales, 24000); // 25000 IN - 1000 OUT
    assert.equal(summary.customer_payments, 8000);
    assert.equal(summary.supplier_payments, 12000);
    assert.equal(summary.cash_expenses, 1500); // 2000 OUT - 500 IN (DEFECT-01 FIX preserved)
    assert.equal(summary.cash_in_adjustments, 1000);
    assert.equal(summary.cash_out_adjustments, 300);
    assert.equal(summary.actual_closing_cash, null);
    assert.equal(summary.cash_variance, null);
  });

  test('E. OPEN-session path and historical/no-session path produce identical aggregation output', async () => {
    const sharedRows: CashMovementAggregateRow[] = [
      { movement_type: 'SALE_PAYMENT', direction: 'IN', total: '12000' },
      { movement_type: 'REPAIR_ADVANCE', direction: 'IN', total: '2000' },
      { movement_type: 'REPAIR_SETTLEMENT', direction: 'IN', total: '3000' },
      { movement_type: 'MOBILE_PURCHASE', direction: 'OUT', total: '7000' },
      { movement_type: 'EXPENSE', direction: 'OUT', total: '1000' },
      { movement_type: 'EXPENSE', direction: 'IN', total: '250' },
      { movement_type: 'RETURN_REFUND', direction: 'OUT', total: '600' },
      { movement_type: 'EXCHANGE_REFUND', direction: 'OUT', total: '400' },
      { movement_type: 'CUSTOM_MISC', direction: 'OUT', total: '150' },
    ];

    const openMock = createMockPool({
      openSession: {
        id: SESSION_ID,
        branch_id: BRANCH_ID,
        business_date: '2026-05-15',
        opening_cash: '0',
        status: 'OPEN',
        opened_at: '2026-05-15T04:00:00.000Z',
      },
      movements: sharedRows,
    });

    const histMock = createMockPool({
      openSession: null,
      historicalSession: null,
      movements: sharedRows,
    });

    const openSummary = await getDailySummary(openMock.pool, BRANCH_ID);
    const histSummary = await getDailySummary(histMock.pool, BRANCH_ID, '2026-05-15');

    assert.deepEqual(histSummary.cash_in_breakdown, openSummary.cash_in_breakdown);
    assert.deepEqual(histSummary.cash_out_breakdown, openSummary.cash_out_breakdown);
    assert.equal(histSummary.total_cash_in, openSummary.total_cash_in);
    assert.equal(histSummary.total_cash_out, openSummary.total_cash_out);
    assert.equal(histSummary.cash_sales, openSummary.cash_sales);
    assert.equal(histSummary.cash_expenses, openSummary.cash_expenses);
    assert.equal(histSummary.expected_closing_cash, openSummary.expected_closing_cash);
  });

  test('F. Empty-day behavior returns session_status NONE and all zeroes', async () => {
    const { pool } = createMockPool({
      openSession: null,
      historicalSession: null,
      movements: [],
    });

    const summary = await getDailySummary(pool, BRANCH_ID, '2026-05-15');

    assert.equal(summary.session_id, null);
    assert.equal(summary.session_status, 'NONE');
    assert.equal(summary.business_date, '2026-05-15');
    assert.equal(summary.opening_cash, 0);
    assert.equal(summary.total_cash_in, 0);
    assert.equal(summary.total_cash_out, 0);
    assert.equal(summary.expected_closing_cash, 0);
    assert.equal(summary.actual_closing_cash, null);
    assert.equal(summary.cash_variance, null);
    assert.equal(sumCashInBreakdown(summary.cash_in_breakdown), 0);
    assert.equal(sumCashOutBreakdown(summary.cash_out_breakdown), 0);
  });

  test('G1. PKT day bounds: explicit date, exact midnight, +/-1s, next-day midnight, month-end, leap-day, year-end', () => {
    // Explicit date: 2026-05-15 PKT
    const may15 = getPktDayBounds('2026-05-15');
    assert.equal(may15.date, '2026-05-15');
    assert.equal(may15.start_iso, '2026-05-14T19:00:00.000Z');
    assert.equal(may15.next_start_iso, '2026-05-15T19:00:00.000Z');

    // Half-open lexical inclusion check: [start_iso, next_start_iso)
    const oneSecBeforeStart = '2026-05-14T18:59:59.000Z'; // 2026-05-14 23:59:59 PKT
    const exactStart = '2026-05-14T19:00:00.000Z';        // 2026-05-15 00:00:00 PKT
    const oneSecAfterStart = '2026-05-14T19:00:01.000Z';  // 2026-05-15 00:00:01 PKT
    const exactNextStart = '2026-05-15T19:00:00.000Z';    // 2026-05-16 00:00:00 PKT

    const inWindow = (ts: string) => ts >= may15.start_iso && ts < may15.next_start_iso;
    assert.equal(inWindow(oneSecBeforeStart), false);
    assert.equal(inWindow(exactStart), true);
    assert.equal(inWindow(oneSecAfterStart), true);
    assert.equal(inWindow(exactNextStart), false);

    // Month-end: 2026-01-31
    const jan31 = getPktDayBounds('2026-01-31');
    assert.equal(jan31.start_iso, '2026-01-30T19:00:00.000Z');
    assert.equal(jan31.next_start_iso, '2026-01-31T19:00:00.000Z');

    // Leap day: 2028-02-29
    const feb29 = getPktDayBounds('2028-02-29');
    assert.equal(feb29.start_iso, '2028-02-28T19:00:00.000Z');
    assert.equal(feb29.next_start_iso, '2028-02-29T19:00:00.000Z');

    // Year-end: 2026-12-31
    const dec31 = getPktDayBounds('2026-12-31');
    assert.equal(dec31.start_iso, '2026-12-30T19:00:00.000Z');
    assert.equal(dec31.next_start_iso, '2026-12-31T19:00:00.000Z');
  });

  test('G2. Missing targetDate between 00:00 and 04:59 PKT resolves to PKT today, not UTC yesterday', async () => {
    // 2026-05-14T21:30:00.000Z === 2026-05-15 02:30:00 PKT
    const nowMs = Date.parse('2026-05-14T21:30:00.000Z');
    assert.equal(getPktTodayYmd(nowMs), '2026-05-15');

    const { pool, calls } = createMockPool({
      openSession: null,
      historicalSession: null,
      movements: [],
    });

    const summary = await getDailySummary(pool, BRANCH_ID, null, nowMs);

    assert.equal(summary.business_date, '2026-05-15');
    const mvCall = calls.find((c) => c.sql.includes('FROM cash_movements'));
    assert.ok(mvCall, 'Expected cash_movements query');
    assert.ok(
      mvCall.sql.includes('created_at >= $2 AND created_at < $3'),
      `Expected strict half-open predicate, got: ${mvCall.sql}`
    );
    assert.ok(!mvCall.sql.includes('created_at <= $3'), 'Must not use inclusive <= upper bound');
    assert.deepEqual(mvCall.params, [
      BRANCH_ID,
      '2026-05-14T19:00:00.000Z',
      '2026-05-15T19:00:00.000Z',
    ]);
  });

  test('G3. Invalid date format and impossible calendar dates throw CashRepoError(400)', async () => {
    const badDates = [
      'invalid',
      '2026/05/15',
      '2026-5-15',
      '2026-13-01',
      '2026-00-10',
      '2026-02-29', // 2026 is not a leap year
      '2026-02-30',
      '2026-04-31',
    ];

    const { pool } = createMockPool({});

    for (const bad of badDates) {
      assert.throws(
        () => getPktDayBounds(bad),
        (err: unknown) => err instanceof CashRepoError && err.statusCode === 400,
        `Expected CashRepoError(400) from getPktDayBounds('${bad}')`
      );

      await assert.rejects(
        () => getDailySummary(pool, BRANCH_ID, bad),
        (err: unknown) => err instanceof CashRepoError && err.statusCode === 400,
        `Expected CashRepoError(400) from getDailySummary(..., '${bad}')`
      );
    }
  });
});
