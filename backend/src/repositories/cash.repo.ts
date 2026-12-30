/**
 * Cash Sessions & Movements PostgreSQL Repository
 * Direct TypeScript port of src-tauri/src/services/cash_service.rs.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';

export type CashSessionStatus = 'OPEN' | 'CLOSED';
export type CashMovementDirection = 'IN' | 'OUT';

export interface CashSession {
  id: string;
  branch_id: string;
  business_date: string;
  opened_by: string;
  closed_by: string | null;
  opening_cash: number;
  opening_float: number; // backward compatibility
  expected_closing_cash: number | null;
  expected_amount: number | null; // backward compatibility
  actual_closing_cash: number | null;
  closing_float: number | null; // backward compatibility
  cash_variance: number | null;
  status: CashSessionStatus;
  notes: string | null;
  opened_at: string;
  closed_at: string | null;
}

export interface CashMovement {
  id: string;
  session_id: string | null;
  branch_id: string;
  movement_type: string;
  direction: CashMovementDirection;
  amount: number;
  reference_id: string | null;
  reference_number: string | null;
  payment_method: string;
  description: string | null;
  performed_by: string | null;
  created_at: string;
}

export interface OpenCashSessionDto {
  branch_id: string;
  opening_cash?: number;
  opening_float?: number;
  business_date?: string | null;
  notes?: string | null;
}

export interface CloseCashSessionDto {
  session_id: string;
  actual_closing_cash?: number;
  closing_float?: number;
  notes?: string | null;
}

export interface CashInBreakdownDto {
  sale_payments: number;
  customer_payments: number;
  repair_advances: number;
  repair_settlements: number;
  cash_adjustments: number;
  reversals_in: number;
  other_in: number;
}

export interface CashOutBreakdownDto {
  supplier_payments: number;
  cash_expenses: number;
  mobile_purchases: number;
  return_refunds: number;
  exchange_refunds: number;
  cash_adjustments: number;
  reversals_out: number;
  other_out: number;
}

export interface DailyCashSummaryDto {
  session_id: string | null;
  session_status: string;
  business_date: string;
  opening_cash: number;
  cash_sales: number;
  customer_payments: number;
  supplier_payments: number;
  cash_expenses: number;
  cash_in_adjustments: number;
  cash_out_adjustments: number;
  total_cash_in: number;
  total_cash_out: number;
  expected_closing_cash: number;
  actual_closing_cash: number | null;
  cash_variance: number | null;
  cash_in_breakdown: CashInBreakdownDto;
  cash_out_breakdown: CashOutBreakdownDto;
}

export interface RecordCashMovementDto {
  branch_id: string;
  movement_type: string;
  direction: 'IN' | 'OUT';
  amount: number;
  reference_id?: string | null;
  reference_number?: string | null;
  payment_method?: string | null;
  description?: string | null;
}

export class CashRepoError extends Error {
  constructor(message: string, public readonly statusCode: number = 400) {
    super(message);
    this.name = 'CashRepoError';
  }
}

function mapCashSessionRow(row: Record<string, unknown>): CashSession {
  const openingCash = Number(row['opening_cash'] ?? row['opening_float'] ?? 0);
  const actualClosing = row['actual_closing_cash'] != null
    ? Number(row['actual_closing_cash'])
    : (row['closing_float'] != null ? Number(row['closing_float']) : null);
  const expectedClosing = row['expected_closing_cash'] != null
    ? Number(row['expected_closing_cash'])
    : (row['expected_amount'] != null ? Number(row['expected_amount']) : null);
  const variance = row['cash_variance'] != null ? Number(row['cash_variance']) : null;

  return {
    id: row['id'] as string,
    branch_id: row['branch_id'] as string,
    business_date: (row['business_date'] as string) || ((row['opened_at'] as string) || '').slice(0, 10),
    opened_by: row['opened_by'] as string,
    closed_by: (row['closed_by'] as string | null) ?? null,
    opening_cash: openingCash,
    opening_float: openingCash,
    actual_closing_cash: actualClosing,
    closing_float: actualClosing,
    expected_closing_cash: expectedClosing,
    expected_amount: expectedClosing,
    cash_variance: variance,
    status: row['status'] as CashSessionStatus,
    notes: (row['notes'] as string | null) ?? null,
    opened_at: row['opened_at'] as string,
    closed_at: (row['closed_at'] as string | null) ?? null,
  };
}

export async function getCurrentCashSession(pool: Pool, branchId: string): Promise<CashSession | null> {
  const res = await pool.query(
    "SELECT * FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1",
    [branchId]
  );
  if (res.rows.length === 0) return null;
  return mapCashSessionRow(res.rows[0] as Record<string, unknown>);
}

export async function getCashSessionById(pool: Pool, sessionId: string): Promise<CashSession | null> {
  const res = await pool.query(
    'SELECT * FROM cash_sessions WHERE id = $1',
    [sessionId]
  );
  if (res.rows.length === 0) return null;
  return mapCashSessionRow(res.rows[0] as Record<string, unknown>);
}

export async function listCashSessions(
  pool: Pool,
  branchId?: string | null,
  limit: number = 20,
  offset: number = 0
): Promise<CashSession[]> {
  let query = 'SELECT * FROM cash_sessions WHERE 1=1';
  const params: unknown[] = [];

  if (branchId) {
    query += ' AND branch_id = $1';
    params.push(branchId);
  }

  query += ` ORDER BY opened_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  params.push(limit, offset);

  const res = await pool.query(query, params);
  return res.rows.map((r) => mapCashSessionRow(r as Record<string, unknown>));
}

export async function openCashSession(
  pool: Pool,
  dto: OpenCashSessionDto,
  userId: string
): Promise<CashSession> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // Gate 3 (G3-CASH-01): Acquire transaction-scoped advisory lock keyed to branch_id
    // to prevent concurrent race condition where two POS terminals open duplicate sessions.
    const lockHashRes = await client.query<{ h: string }>(
      'SELECT hashtext($1)::BIGINT AS h',
      [`cash_session_open:${dto.branch_id}`]
    );
    const lockKey = Number(lockHashRes.rows[0]?.h ?? 0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

    // Check for existing OPEN session inside the locked transaction
    const existingRes = await client.query<{ id: string }>(
      "SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1 FOR UPDATE",
      [dto.branch_id]
    );

    if (existingRes.rows.length > 0) {
      throw new CashRepoError(
        `An open cash register session already exists for this branch (Session ID: ${existingRes.rows[0].id})`,
        400
      );
    }

    const id = uuidv4();
    const now = new Date().toISOString();
    const businessDate = dto.business_date || now.slice(0, 10);
    const openingCash = dto.opening_cash ?? dto.opening_float ?? 0;

    await client.query(
      `INSERT INTO cash_sessions (
         id, branch_id, business_date, opened_by, opening_cash, status, notes, opened_at
       ) VALUES ($1, $2, $3, $4, $5, 'OPEN', $6, $7)`,
      [id, dto.branch_id, businessDate, userId, openingCash, dto.notes ?? null, now]
    );

    await client.query('COMMIT');

    return {
      id,
      branch_id: dto.branch_id,
      business_date: businessDate,
      opened_by: userId,
      closed_by: null,
      opening_cash: openingCash,
      opening_float: openingCash,
      actual_closing_cash: null,
      closing_float: null,
      expected_closing_cash: null,
      expected_amount: null,
      cash_variance: null,
      status: 'OPEN',
      notes: dto.notes ?? null,
      opened_at: now,
      closed_at: null,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function closeCashSession(
  pool: Pool,
  dto: CloseCashSessionDto,
  userId: string
): Promise<CashSession> {
  // Gate 4 (G4-FIX-01 / M-CASH-01): Wrap entire close operation in a BEGIN/COMMIT
  // transaction with a pg_advisory_xact_lock keyed on session_id to prevent the
  // concurrent double-close TOCTOU race condition. The FOR UPDATE re-read inside
  // the lock is the authoritative status check — not the pre-lock read.
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // Acquire advisory lock keyed on session_id to serialise concurrent close requests
    const lockHashRes = await client.query<{ h: string }>(
      'SELECT hashtext($1)::BIGINT AS h',
      [`cash_session_close:${dto.session_id}`]
    );
    const lockKey = Number(lockHashRes.rows[0]?.h ?? 0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

    // FOR UPDATE: re-read session status inside lock to prevent TOCTOU race
    const res = await client.query(
      'SELECT * FROM cash_sessions WHERE id = $1 FOR UPDATE',
      [dto.session_id]
    );
    if (res.rows.length === 0) {
      throw new CashRepoError(`Cash session '${dto.session_id}' not found`, 404);
    }
    const session = res.rows[0] as Record<string, unknown>;
    if (session['status'] === 'CLOSED') {
      throw new CashRepoError('Cash session is already closed', 400);
    }

    const branchId = session['branch_id'] as string;
    const openingCash = Number(session['opening_cash'] ?? session['opening_float'] ?? 0);

    // Sum cash movements inside the same transaction for a consistent snapshot
    const mvRes = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE 0 END), 0)::BIGINT AS total_in,
         COALESCE(SUM(CASE WHEN direction = 'OUT' THEN amount ELSE 0 END), 0)::BIGINT AS total_out
       FROM cash_movements WHERE session_id = $1 AND payment_method = 'CASH'`,
      [dto.session_id]
    );
    const totalIn = Number(mvRes.rows[0]?.['total_in'] ?? 0);
    const totalOut = Number(mvRes.rows[0]?.['total_out'] ?? 0);
    const expectedClosingCash = openingCash + totalIn - totalOut;

    const actualClosingCash = dto.actual_closing_cash ?? dto.closing_float ?? 0;
    const variance = actualClosingCash - expectedClosingCash;
    const now = new Date().toISOString();

    await client.query(
      `UPDATE cash_sessions
       SET actual_closing_cash = $1, expected_closing_cash = $2, cash_variance = $3,
           closed_by = $4, status = 'CLOSED', closed_at = $5, notes = COALESCE($6, notes)
       WHERE id = $7`,
      [actualClosingCash, expectedClosingCash, variance, userId, now, dto.notes ?? null, dto.session_id]
    );

    await client.query('COMMIT');

    return {
      id: dto.session_id,
      branch_id: branchId,
      business_date: (session['business_date'] as string) || ((session['opened_at'] as string) || '').slice(0, 10),
      opened_by: session['opened_by'] as string,
      closed_by: userId,
      opening_cash: openingCash,
      opening_float: openingCash,
      actual_closing_cash: actualClosingCash,
      closing_float: actualClosingCash,
      expected_closing_cash: expectedClosingCash,
      expected_amount: expectedClosingCash,
      cash_variance: variance,
      status: 'CLOSED',
      notes: (dto.notes as string | null) ?? (session['notes'] as string | null) ?? null,
      opened_at: session['opened_at'] as string,
      closed_at: now,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Returns the current calendar date (YYYY-MM-DD) in Pakistan Standard Time
 * (Asia/Karachi, UTC+05:00). Never relies on server-local timezone.
 */
export function getPktTodayYmd(nowMs: number = Date.now()): string {
  const pkt = new Date(nowMs + PKT_OFFSET_MS);
  return `${pkt.getUTCFullYear()}-${pad2(pkt.getUTCMonth() + 1)}-${pad2(pkt.getUTCDate())}`;
}

/**
 * Strictly validates a YYYY-MM-DD calendar date and computes its canonical
 * Asia/Karachi (UTC+05:00) half-open UTC ISO-8601 bounds [start_iso, next_start_iso).
 */
export function getPktDayBounds(ymd: string): {
  date: string;
  start_iso: string;
  next_start_iso: string;
} {
  const trimmed = String(ymd ?? '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new CashRepoError(`Invalid date '${ymd}'. Expected YYYY-MM-DD.`, 400);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) {
    throw new CashRepoError(`Calendar date '${ymd}' is out of range.`, 400);
  }

  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - PKT_OFFSET_MS;
  const nextStartMs = startMs + 86_400_000;
  return {
    date: trimmed,
    start_iso: new Date(startMs).toISOString(),
    next_start_iso: new Date(nextStartMs).toISOString(),
  };
}

export interface CashMovementAggregateRow {
  movement_type?: unknown;
  direction?: unknown;
  total?: unknown;
  amount?: unknown;
}

export interface CashMovementAggregationResult {
  cash_sales: number;
  customer_payments: number;
  supplier_payments: number;
  cash_expenses: number;
  cash_in_adjustments: number;
  cash_out_adjustments: number;
  total_cash_in: number;
  total_cash_out: number;
  cash_in_breakdown: CashInBreakdownDto;
  cash_out_breakdown: CashOutBreakdownDto;
}

/**
 * Pure shared aggregation helper for both OPEN-session and historical/no-session
 * daily cash summary paths.
 *
 * - Strictly partitions valid IN and OUT rows into non-negative gross directional
 *   buckets (`cash_in_breakdown` / `cash_out_breakdown`) so:
 *     total_cash_in  === sum(cash_in_breakdown)
 *     total_cash_out === sum(cash_out_breakdown)
 * - Preserves all legacy top-level net/category fields separately without altering
 *   their established semantics.
 * - Rejects rows whose direction is neither 'IN' nor 'OUT' with a fail-closed
 *   CashRepoError(500) so malformed financial records can never be silently omitted
 *   or hidden behind apparently reconciled totals.
 */
export function aggregateCashMovements(
  rows: ReadonlyArray<CashMovementAggregateRow>
): CashMovementAggregationResult {
  let cashSales = 0;
  let customerPayments = 0;
  let supplierPayments = 0;
  let cashExpenses = 0;
  let cashInAdjustments = 0;
  let cashOutAdjustments = 0;

  const cashInBreakdown: CashInBreakdownDto = {
    sale_payments: 0,
    customer_payments: 0,
    repair_advances: 0,
    repair_settlements: 0,
    cash_adjustments: 0,
    reversals_in: 0,
    other_in: 0,
  };

  const cashOutBreakdown: CashOutBreakdownDto = {
    supplier_payments: 0,
    cash_expenses: 0,
    mobile_purchases: 0,
    return_refunds: 0,
    exchange_refunds: 0,
    cash_adjustments: 0,
    reversals_out: 0,
    other_out: 0,
  };

  for (const row of rows) {
    const mType = typeof row.movement_type === 'string' ? row.movement_type.trim() : '';
    const dir = typeof row.direction === 'string' ? row.direction.trim() : '';
    const amt = Number(row.total ?? row.amount ?? 0);

    if (dir !== 'IN' && dir !== 'OUT') {
      throw new CashRepoError(
        `Invalid cash movement direction '${String(row.direction)}' for movement_type '${mType || 'UNKNOWN'}'. Expected 'IN' or 'OUT'.`,
        500
      );
    }

    if (dir === 'IN') {
      switch (mType) {
        case 'SALE_PAYMENT':
          cashInBreakdown.sale_payments += amt;
          break;
        case 'CUSTOMER_PAYMENT':
          cashInBreakdown.customer_payments += amt;
          break;
        case 'REPAIR_ADVANCE':
          cashInBreakdown.repair_advances += amt;
          break;
        case 'REPAIR_SETTLEMENT':
          cashInBreakdown.repair_settlements += amt;
          break;
        case 'CASH_ADJUSTMENT':
          cashInBreakdown.cash_adjustments += amt;
          break;
        case 'EXPENSE':
        case 'SUPPLIER_PAYMENT':
        case 'MOBILE_PURCHASE':
        case 'RETURN_REFUND':
        case 'EXCHANGE_REFUND':
          cashInBreakdown.reversals_in += amt;
          break;
        default:
          cashInBreakdown.other_in += amt;
          break;
      }
    } else {
      switch (mType) {
        case 'SUPPLIER_PAYMENT':
          cashOutBreakdown.supplier_payments += amt;
          break;
        case 'EXPENSE':
          cashOutBreakdown.cash_expenses += amt;
          break;
        case 'MOBILE_PURCHASE':
          cashOutBreakdown.mobile_purchases += amt;
          break;
        case 'RETURN_REFUND':
          cashOutBreakdown.return_refunds += amt;
          break;
        case 'EXCHANGE_REFUND':
          cashOutBreakdown.exchange_refunds += amt;
          break;
        case 'CASH_ADJUSTMENT':
          cashOutBreakdown.cash_adjustments += amt;
          break;
        case 'SALE_PAYMENT':
        case 'CUSTOMER_PAYMENT':
        case 'REPAIR_ADVANCE':
        case 'REPAIR_SETTLEMENT':
          cashOutBreakdown.reversals_out += amt;
          break;
        default:
          cashOutBreakdown.other_out += amt;
          break;
      }
    }

    // Legacy top-level category fields (preserved separately from gross breakdowns)
    if (mType === 'SALE_PAYMENT') {
      if (dir === 'IN') cashSales += amt; else cashSales -= amt;
    } else if (mType === 'CUSTOMER_PAYMENT') {
      customerPayments += amt;
    } else if (mType === 'SUPPLIER_PAYMENT') {
      supplierPayments += amt;
    } else if (mType === 'EXPENSE') {
      // DEFECT-01 FIX: OUT = new expense (add), IN = compensating reversal (subtract).
      // Append-only cash movement ledger: cancellations and cash→non-cash edits
      // insert a direction=IN row to reverse the original OUT expense.
      if (dir === 'OUT') cashExpenses += amt; else cashExpenses -= amt;
    } else if (mType === 'CASH_ADJUSTMENT') {
      if (dir === 'IN') cashInAdjustments += amt; else cashOutAdjustments += amt;
    }
  }

  const totalCashIn =
    cashInBreakdown.sale_payments +
    cashInBreakdown.customer_payments +
    cashInBreakdown.repair_advances +
    cashInBreakdown.repair_settlements +
    cashInBreakdown.cash_adjustments +
    cashInBreakdown.reversals_in +
    cashInBreakdown.other_in;

  const totalCashOut =
    cashOutBreakdown.supplier_payments +
    cashOutBreakdown.cash_expenses +
    cashOutBreakdown.mobile_purchases +
    cashOutBreakdown.return_refunds +
    cashOutBreakdown.exchange_refunds +
    cashOutBreakdown.cash_adjustments +
    cashOutBreakdown.reversals_out +
    cashOutBreakdown.other_out;

  return {
    cash_sales: cashSales,
    customer_payments: customerPayments,
    supplier_payments: supplierPayments,
    cash_expenses: cashExpenses,
    cash_in_adjustments: cashInAdjustments,
    cash_out_adjustments: cashOutAdjustments,
    total_cash_in: totalCashIn,
    total_cash_out: totalCashOut,
    cash_in_breakdown: cashInBreakdown,
    cash_out_breakdown: cashOutBreakdown,
  };
}

export async function getDailySummary(
  pool: Pool,
  branchId: string,
  targetDate?: string | null,
  nowMs?: number
): Promise<DailyCashSummaryDto> {
  // CASH-2 FIX (P1): When no explicit historical date is requested, prioritise the
  // branch's current OPEN session regardless of its business_date.  The prior
  // implementation keyed the session lookup on today's UTC date, which caused the
  // cash display to reset to zero after midnight for any session opened on a
  // previous calendar day.
  if (!targetDate) {
    const openSessRes = await pool.query(
      "SELECT * FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1",
      [branchId]
    );
    if (openSessRes.rows.length > 0) {
      const s = openSessRes.rows[0] as Record<string, unknown>;
      const sessionId = s['id'] as string;
      const sessionStatus = s['status'] as string;
      const openingCash = Number(s['opening_cash'] ?? s['opening_float'] ?? 0);
      const actualClosingCash = s['actual_closing_cash'] != null ? Number(s['actual_closing_cash']) : null;
      const variance = s['cash_variance'] != null ? Number(s['cash_variance']) : null;
      const businessDate = (s['business_date'] as string) || ((s['opened_at'] as string) || '').slice(0, 10);

      const mvRes = await pool.query(
        'SELECT movement_type, direction, COALESCE(SUM(amount), 0)::BIGINT AS total FROM cash_movements WHERE session_id = $1 GROUP BY movement_type, direction',
        [sessionId]
      );

      const agg = aggregateCashMovements(mvRes.rows as CashMovementAggregateRow[]);
      const expectedClosingCash = openingCash + agg.total_cash_in - agg.total_cash_out;

      return {
        session_id: sessionId,
        session_status: sessionStatus,
        business_date: businessDate,
        opening_cash: openingCash,
        cash_sales: agg.cash_sales,
        customer_payments: agg.customer_payments,
        supplier_payments: agg.supplier_payments,
        cash_expenses: agg.cash_expenses,
        cash_in_adjustments: agg.cash_in_adjustments,
        cash_out_adjustments: agg.cash_out_adjustments,
        total_cash_in: agg.total_cash_in,
        total_cash_out: agg.total_cash_out,
        expected_closing_cash: expectedClosingCash,
        actual_closing_cash: actualClosingCash,
        cash_variance: variance != null ? variance : (actualClosingCash != null ? actualClosingCash - expectedClosingCash : null),
        cash_in_breakdown: agg.cash_in_breakdown,
        cash_out_breakdown: agg.cash_out_breakdown,
      };
    }
  }

  // Historical / no-session path: uses strict Asia/Karachi (PKT, UTC+05:00)
  // calendar dates and half-open [start_iso, next_start_iso) UTC ISO-8601 bounds.
  const rawDate = targetDate ?? getPktTodayYmd(nowMs);
  const { date, start_iso: startIso, next_start_iso: nextStartIso } = getPktDayBounds(rawDate);

  const sessRes = await pool.query(
    'SELECT * FROM cash_sessions WHERE branch_id = $1 AND business_date = $2 ORDER BY opened_at DESC LIMIT 1',
    [branchId, date]
  );

  let sessionId: string | null = null;
  let sessionStatus = 'NONE';
  let openingCash = 0;
  let actualClosingCash: number | null = null;
  let variance: number | null = null;

  if (sessRes.rows.length > 0) {
    const s = sessRes.rows[0] as Record<string, unknown>;
    sessionId = s['id'] as string;
    sessionStatus = s['status'] as string;
    openingCash = Number(s['opening_cash'] ?? s['opening_float'] ?? 0);
    actualClosingCash = s['actual_closing_cash'] != null ? Number(s['actual_closing_cash']) : null;
    variance = s['cash_variance'] != null ? Number(s['cash_variance']) : null;
  }

  const mvQuery = sessionId
    ? 'SELECT movement_type, direction, COALESCE(SUM(amount), 0)::BIGINT AS total FROM cash_movements WHERE session_id = $1 GROUP BY movement_type, direction'
    : 'SELECT movement_type, direction, COALESCE(SUM(amount), 0)::BIGINT AS total FROM cash_movements WHERE branch_id = $1 AND created_at >= $2 AND created_at < $3 GROUP BY movement_type, direction';

  const mvParams = sessionId ? [sessionId] : [branchId, startIso, nextStartIso];
  const mvRes = await pool.query(mvQuery, mvParams);

  const agg = aggregateCashMovements(mvRes.rows as CashMovementAggregateRow[]);
  const expectedClosingCash = openingCash + agg.total_cash_in - agg.total_cash_out;

  return {
    session_id: sessionId,
    session_status: sessionStatus,
    business_date: date,
    opening_cash: openingCash,
    cash_sales: agg.cash_sales,
    customer_payments: agg.customer_payments,
    supplier_payments: agg.supplier_payments,
    cash_expenses: agg.cash_expenses,
    cash_in_adjustments: agg.cash_in_adjustments,
    cash_out_adjustments: agg.cash_out_adjustments,
    total_cash_in: agg.total_cash_in,
    total_cash_out: agg.total_cash_out,
    expected_closing_cash: expectedClosingCash,
    actual_closing_cash: actualClosingCash,
    cash_variance: variance != null ? variance : (actualClosingCash != null ? actualClosingCash - expectedClosingCash : null),
    cash_in_breakdown: agg.cash_in_breakdown,
    cash_out_breakdown: agg.cash_out_breakdown,
  };
}

export async function recordCashMovement(
  pool: Pool,
  dto: RecordCashMovementDto,
  userId: string | null
): Promise<CashMovement> {
  const paymentMethod = (dto.payment_method ?? 'CASH').toUpperCase();
  const currentSess = await getCurrentCashSession(pool, dto.branch_id);
  const sessionId = currentSess ? currentSess.id : null;

  // Gate 3 (G3-CASH-03): Prevent orphaned ghost cash movements.
  // Any movement with payment_method === 'CASH' must be tied to an active OPEN cash session.
  // Fail-closed matches sale.repo.ts, repair.repo.ts, and returns.repo.ts policy.
  if (paymentMethod === 'CASH' && !sessionId) {
    throw new CashRepoError(
      'Cannot record cash movement: No open cash register session exists for this branch. Please open a cash session first.',
      400
    );
  }

  const id = uuidv4();
  const now = new Date().toISOString();

  await pool.query(
    `INSERT INTO cash_movements (
       id, session_id, branch_id, movement_type, direction, amount,
       reference_id, reference_number, payment_method, description, performed_by, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      sessionId,
      dto.branch_id,
      dto.movement_type,
      dto.direction,
      dto.amount,
      dto.reference_id ?? null,
      dto.reference_number ?? null,
      paymentMethod,
      dto.description ?? null,
      userId ?? null,
      now,
    ]
  );

  return {
    id,
    session_id: sessionId,
    branch_id: dto.branch_id,
    movement_type: dto.movement_type,
    direction: dto.direction,
    amount: dto.amount,
    reference_id: dto.reference_id ?? null,
    reference_number: dto.reference_number ?? null,
    payment_method: paymentMethod,
    description: dto.description ?? null,
    performed_by: userId ?? null,
    created_at: now,
  };
}

export async function listCashMovements(
  pool: Pool,
  branchId?: string | null,
  limit: number = 50
): Promise<CashMovement[]> {
  let query = 'SELECT * FROM cash_movements WHERE 1=1';
  const params: unknown[] = [];

  if (branchId) {
    query += ' AND branch_id = $1';
    params.push(branchId);
  }

  query += ` ORDER BY created_at DESC LIMIT ${limit}`;

  const res = await pool.query(query, params);
  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      id: row['id'] as string,
      session_id: (row['session_id'] as string | null) ?? null,
      branch_id: row['branch_id'] as string,
      movement_type: row['movement_type'] as string,
      direction: row['direction'] as CashMovementDirection,
      amount: Number(row['amount'] ?? 0),
      reference_id: (row['reference_id'] as string | null) ?? null,
      reference_number: (row['reference_number'] as string | null) ?? null,
      payment_method: row['payment_method'] as string,
      description: (row['description'] as string | null) ?? null,
      performed_by: (row['performed_by'] as string | null) ?? null,
      created_at: row['created_at'] as string,
    };
  });
}
