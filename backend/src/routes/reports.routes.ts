
/**
 * Reports HTTP Route Handlers
 */

import express, { Router, Request, Response } from 'express';
import { Pool } from 'pg';

import { buildAuthMiddleware, authorizePermission, isBranchAdmin, isOrgAdmin, canAccessBranch, RequestIdentity } from '../auth';
import { getProfitSummary, getDashboardProfitSummary, ProfitRepoError } from '../repositories/profit.repo';
import {
  getDailyClosingReport,
  getMonthlyLedgerReport,
  getAnnualClosingReport,
  approveFinancialPeriodClosing,
  reopenFinancialPeriodClosing,
  listFinancialPeriodClosings,
  getFinancialPeriodClosingDetail,
  getPktTodayYmd,
  FinancialClosingRepoError,
  type FinancialPeriodType,
} from '../repositories/financial_closing.repo';

function isDbConnectionError(err: unknown): boolean {
  if (!err) return false;
  const msg = (err as { message?: string }).message || String(err);
  const code = (err as { code?: string }).code;
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    msg.includes('ECONNRESET') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('Connection terminated')
  );
}

function canAccessProfitReports(identity: RequestIdentity): boolean {
  if (!identity) return false;
  if (isOrgAdmin(identity)) return true;
  const r = String(identity.role || '').toUpperCase();
  return r === 'SHOP_ADMIN' || r === 'MANAGER';
}

function sendError(_req: Request, res: Response, err: unknown): void {
  console.error('[reports.routes] Error handled by sendError:', err);
  if (isDbConnectionError(err)) {
    res.status(503).json({ error: 'Database service unavailable', message: (err as Error).message });
    return;
  }
  if (err instanceof ProfitRepoError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  if (err instanceof FinancialClosingRepoError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message });
}

export function createReportsRouter(pool: Pool): Router {
  const router = express.Router();

  router.use(buildAuthMiddleware(pool));

  // ── GET /api/reports/profit ───────────────────────────────────────────────
  router.get(['/profit', '/profit/dashboard'], async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    const callerIsOrgAdmin = isOrgAdmin(identity);

    // Branch admins (SHOP_ADMIN, MANAGER) may view their own branch reports.
    // Org admins may view any branch or unscoped org-wide reports.
    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Profit reporting requires Admin, ShopAdmin, or Manager role' });
      return;
    }

    try {
      const startDate = (req.query['start_date'] as string) || undefined;
      const endDate = (req.query['end_date'] as string) || undefined;
      const requestedBranchId = (req.query['branch_id'] as string) || undefined;
      // Normalise the 'all' sentinel to undefined (org-wide unscoped) for org admins.
      // 'all' is not a real branch UUID; leaving it through would produce a literal
      // SQL WHERE branch_id = 'all' that matches nothing.
      const normalizedBranchId = requestedBranchId === 'all' ? undefined : requestedBranchId;

      let branchId: string | undefined;

      if (callerIsOrgAdmin) {
        // Org admin: validate the requested branch belongs to this org, then allow.
        // If no branch requested (or 'all' normalised to undefined), org-wide is permitted.
        if (normalizedBranchId && !canAccessBranch(identity, normalizedBranchId)) {
          res.status(403).json({ error: 'Access denied: You do not have permission to view reports for this branch' });
          return;
        }
        branchId = normalizedBranchId;
      } else {
        // Branch-scoped admin: must have a branch assignment; cannot override via query param.
        if (!identity.branch_id) {
          res.status(403).json({ error: 'Access denied: No branch assigned to your account' });
          return;
        }
        branchId = identity.branch_id;
      }

      if (startDate || endDate) {
        const summary = await getProfitSummary(pool, {
          branch_id: branchId,
          start_date: startDate,
          end_date: endDate,
        });
        res.status(200).json(summary);
      } else {
        const dashboardSummary = await getDashboardProfitSummary(pool, branchId);
        res.status(200).json(dashboardSummary);
      }
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/reports/profit/summary ───────────────────────────────────────
  router.get('/profit/summary', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    const callerIsOrgAdmin = isOrgAdmin(identity);

    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Profit reporting requires Admin, ShopAdmin, or Manager role' });
      return;
    }

    try {
      const requestedBranchId = (req.query['branch_id'] as string) || undefined;
      // Normalise the 'all' sentinel to undefined (org-wide unscoped) for org admins.
      const normalizedBranchId = requestedBranchId === 'all' ? undefined : requestedBranchId;

      let branchId: string | undefined;

      if (callerIsOrgAdmin) {
        if (normalizedBranchId && !canAccessBranch(identity, normalizedBranchId)) {
          res.status(403).json({ error: 'Access denied: You do not have permission to view reports for this branch' });
          return;
        }
        branchId = normalizedBranchId;
      } else {
        if (!identity.branch_id) {
          res.status(403).json({ error: 'Access denied: No branch assigned to your account' });
          return;
        }
        branchId = identity.branch_id;
      }

      const summary = await getProfitSummary(pool, {
        branch_id: branchId,
        start_date: (req.query['start_date'] as string) || undefined,
        end_date: (req.query['end_date'] as string) || undefined,
      });
      res.status(200).json(summary);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/reports/progress ─────────────────────────────────────────────
  // Employee activity progress report.
  // Query params: user_id (required), start_date, end_date, branch_id
  // Access: org admin or branch admin. Org admin may pass any user_id.
  // Branch admin may only view users in their own branch.
  router.get('/progress', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    if (!isBranchAdmin(identity)) {
      res.status(403).json({ error: 'Access denied: Progress reporting requires Admin or ShopAdmin role' });
      return;
    }

    const userId = (req.query['user_id'] as string) || undefined;
    const startDate = (req.query['start_date'] as string) || undefined;
    const endDate = (req.query['end_date'] as string) || undefined;
    const requestedBranchId = (req.query['branch_id'] as string) || undefined;

    if (!userId || userId.trim().length < 32) {
      res.status(400).json({ error: 'user_id is required' });
      return;
    }

    // Branch-scoped admin can only view their own branch
    const callerIsOrgAdmin = isOrgAdmin(identity);
    let effectiveBranchId: string | undefined;
    if (callerIsOrgAdmin) {
      const normalizedBranchId = requestedBranchId === 'all' ? undefined : requestedBranchId;
      if (normalizedBranchId && !canAccessBranch(identity, normalizedBranchId)) {
        res.status(403).json({ error: 'Access denied: You do not have permission to view reports for this branch' });
        return;
      }
      effectiveBranchId = normalizedBranchId;
    } else {
      if (!identity.branch_id) {
        res.status(403).json({ error: 'Access denied: No branch assigned to your account' });
        return;
      }
      effectiveBranchId = identity.branch_id;
    }

    try {
      // Build positional query params and param index helpers.
      // Param layout: $1 = user_id, $2 = branch_id (if any), $N = start_date (if any), $N+1 = end_date (if any)
      const cleanParams: unknown[] = [userId.trim()];
      if (effectiveBranchId) cleanParams.push(effectiveBranchId);
      const startIdx = cleanParams.length + 1;
      if (startDate) cleanParams.push(startDate);
      const endIdx = cleanParams.length + 1;
      if (endDate) cleanParams.push(endDate);

      // Independent CTEs — each aggregates independently to prevent row multiplication.
      // startIdx / endIdx are computed from cleanParams.length so they always reflect
      // the actual $N positions regardless of which optional params are present.
      const sql = `
        WITH
        -- Product POS sales by this user
        sales_agg AS (
          SELECT
            COUNT(DISTINCT s.id)                  AS sale_count,
            COALESCE(SUM(s.total_amount),    0)   AS gross_sales,
            COALESCE(SUM(s.discount), 0)           AS total_discounts,
            COALESCE(SUM(s.paid_amount),     0)   AS total_collected
          FROM sales s
          WHERE s.performed_by = $1
            ${effectiveBranchId ? `AND s.branch_id = $2` : ''}
            ${startDate ? `AND s.created_at >= $${startIdx}` : ''}
            ${endDate ? `AND s.created_at <= $${endIdx}` : ''}
        ),
        -- Handset sales attributed via mobile_sale_items (sold_by)
        mobile_agg AS (
          SELECT
            COUNT(*)                              AS mobile_count,
            COALESCE(SUM(msi.sale_price), 0)      AS mobile_gross_sales
          FROM mobile_sale_items msi
          WHERE msi.sold_by = $1
            AND msi.is_return = FALSE
            ${effectiveBranchId ? `AND msi.branch_id = $2` : ''}
            ${startDate ? `AND msi.created_at >= $${startIdx}` : ''}
            ${endDate ? `AND msi.created_at <= $${endIdx}` : ''}
        ),
        -- Sales returns attributed to this user (as return processor)
        returns_agg AS (
          SELECT
            COUNT(*)                              AS return_count,
            COALESCE(SUM(sr.total_amount), 0)     AS total_refunds
          FROM sales_returns sr
          WHERE sr.performed_by = $1
            ${effectiveBranchId ? `AND sr.branch_id = $2` : ''}
            ${startDate ? `AND sr.created_at >= $${startIdx}` : ''}
            ${endDate ? `AND sr.created_at <= $${endIdx}` : ''}
        ),
        -- Cash movements attributed to this user
        cash_agg AS (
          SELECT
            COALESCE(SUM(CASE WHEN cm.movement_type = 'SALE_PAYMENT' THEN cm.amount ELSE 0 END), 0) AS cash_collected,
            COALESCE(SUM(CASE WHEN cm.movement_type IN ('RETURN_REFUND', 'EXCHANGE_REFUND') THEN cm.amount ELSE 0 END), 0) AS cash_refunded
          FROM cash_movements cm
          WHERE cm.performed_by = $1
            ${effectiveBranchId ? `AND cm.branch_id = $2` : ''}
            ${startDate ? `AND cm.created_at >= $${startIdx}` : ''}
            ${endDate ? `AND cm.created_at <= $${endIdx}` : ''}
        ),
        -- Repair jobs attributed to this user (as technician / assigned_to)
        repair_agg AS (
          SELECT
            COUNT(*)                              AS repair_count,
            COUNT(*) FILTER (WHERE rj.status = 'Delivered') AS repair_completed,
            COALESCE(SUM(rj.estimated_cost), 0)   AS repair_quoted_total
          FROM repair_jobs rj
          WHERE rj.technician_id = $1
            ${effectiveBranchId ? `AND rj.branch_id = $2` : ''}
            ${startDate ? `AND rj.created_at >= $${startIdx}` : ''}
            ${endDate ? `AND rj.created_at <= $${endIdx}` : ''}
        )
        SELECT
          sa.sale_count,
          sa.gross_sales,
          sa.total_discounts,
          sa.gross_sales - sa.total_discounts AS net_sales,
          sa.total_collected,
          ra.return_count,
          ra.total_refunds,
          ca.cash_collected,
          ca.cash_refunded,
          rpa.repair_count,
          rpa.repair_completed,
          rpa.repair_quoted_total,
          ma.mobile_count,
          ma.mobile_gross_sales
        FROM sales_agg sa
        CROSS JOIN returns_agg ra
        CROSS JOIN cash_agg ca
        CROSS JOIN repair_agg rpa
        CROSS JOIN mobile_agg ma
      `;

      const result = await pool.query(sql, cleanParams);
      const row = result.rows[0] || {};

      res.status(200).json({
        user_id: userId.trim(),
        branch_id: effectiveBranchId || null,
        period: { start_date: startDate || null, end_date: endDate || null },
        sales: {
          count: parseInt(row.sale_count || '0', 10),
          gross: parseFloat(row.gross_sales || '0'),
          discounts: parseFloat(row.total_discounts || '0'),
          net: parseFloat(row.net_sales || '0'),
          collected: parseFloat(row.total_collected || '0'),
        },
        returns: {
          count: parseInt(row.return_count || '0', 10),
          refunds: parseFloat(row.total_refunds || '0'),
        },
        cash: {
          collected: parseFloat(row.cash_collected || '0'),
          refunded: parseFloat(row.cash_refunded || '0'),
        },
        mobiles: {
          count: parseInt(row.mobile_count || '0', 10),
          gross: parseFloat(row.mobile_gross_sales || '0'),
        },
        repairs: {
          count: parseInt(row.repair_count || '0', 10),
          completed: parseInt(row.repair_completed || '0', 10),
          quoted_total: parseFloat(row.repair_quoted_total || '0'),
        },
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/v1/reports/me/activity — Staff/Cashier own daily activity (Phase D-2B) ─
  const SELF_REPORT_ALLOWED_ROLES = new Set<string>([
    'STAFF',
    'CASHIER',
    'SALESMAN',
    'REPAIR_MECHANIC',
    'ACCOUNTANT',
    'MANAGER',
    'SHOP_ADMIN',
    'ADMIN',
    'Cashier',
    'Salesman',
    'ShopAdmin',
    'Admin',
  ]);

  const isValidCalendarDate = (s: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };

  const getTodayKarachi = (): string => {
    const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;
    return new Date(Date.now() + KARACHI_OFFSET_MS).toISOString().slice(0, 10);
  };

  router.get('/me/activity', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!identity || !SELF_REPORT_ALLOWED_ROLES.has(String(identity.role || ''))) {
      res.status(403).json({ error: 'Access denied: Self-service activity report requires an authorized staff role' });
      return;
    }

    try {
      const todayKarachi = getTodayKarachi();
      const startDate = typeof req.query['start_date'] === 'string' && req.query['start_date'].trim()
        ? req.query['start_date'].trim()
        : todayKarachi;
      const endDate = typeof req.query['end_date'] === 'string' && req.query['end_date'].trim()
        ? req.query['end_date'].trim()
        : todayKarachi;

      if (!isValidCalendarDate(startDate)) {
        res.status(400).json({ error: 'Invalid start_date: must be a valid YYYY-MM-DD calendar date' });
        return;
      }
      if (!isValidCalendarDate(endDate)) {
        res.status(400).json({ error: 'Invalid end_date: must be a valid YYYY-MM-DD calendar date' });
        return;
      }
      if (startDate > endDate) {
        res.status(400).json({ error: 'Invalid date range: start_date cannot exceed end_date' });
        return;
      }
      const diffDays = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000;
      if (diffDays > 90) {
        res.status(400).json({ error: 'Invalid date range: maximum allowed span is 90 days' });
        return;
      }

      const rawLimit = req.query['limit'] !== undefined ? Number(req.query['limit']) : 50;
      const rawOffset = req.query['offset'] !== undefined ? Number(req.query['offset']) : 0;
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
        res.status(400).json({ error: 'Invalid limit: must be an integer between 1 and 100' });
        return;
      }
      if (!Number.isInteger(rawOffset) || rawOffset < 0) {
        res.status(400).json({ error: 'Invalid offset: must be a non-negative integer' });
        return;
      }

      // Compute Asia/Karachi UTC bounds for timestamp comparisons
      const startIso = new Date(`${startDate}T00:00:00+05:00`).toISOString();
      const endIso = new Date(`${endDate}T23:59:59.999+05:00`).toISOString();

      // Strictly bind to server-side req.identity.user_id, organization_id, and branch_id (if assigned)
      const userId = identity.user_id;
      const orgId = identity.organization_id;
      const branchId = identity.branch_id;

      const salesSummaryRes = await pool.query<{ cnt: string; total: string }>(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(s.total_amount), 0) AS total
         FROM sales s
         INNER JOIN branches b ON b.id = s.branch_id
         WHERE s.performed_by = $1
           AND b.organization_id = $2
           AND ($3::text IS NULL OR s.branch_id = $3)
           AND s.created_at >= $4 AND s.created_at <= $5`,
        [userId, orgId, branchId, startIso, endIso]
      );

      const returnsSummaryRes = await pool.query<{ cnt: string; total: string }>(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(sr.total_amount), 0) AS total
         FROM sales_returns sr
         INNER JOIN branches b ON b.id = sr.branch_id
         WHERE sr.performed_by = $1
           AND b.organization_id = $2
           AND ($3::text IS NULL OR sr.branch_id = $3)
           AND sr.created_at >= $4 AND sr.created_at <= $5`,
        [userId, orgId, branchId, startIso, endIso]
      );

      const vouchersSummaryRes = await pool.query<{ cnt: string; total: string }>(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(v.voucher_sale_price * v.voucher_qty), 0) AS total
         FROM pos_direct_vouchers v
         INNER JOIN branches b ON b.id = v.branch_id
         WHERE v.performed_by = $1
           AND b.organization_id = $2
           AND ($3::text IS NULL OR v.branch_id = $3)
           AND v.created_at >= $4 AND v.created_at <= $5`,
        [userId, orgId, branchId, startIso, endIso]
      );

      const paymentsSummaryRes = await pool.query<{ cnt: string; total: string }>(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(cle.credit), 0) AS total
         FROM customer_ledger_entries cle
         INNER JOIN users u ON u.id = cle.performed_by
         LEFT JOIN branches b ON b.id = u.branch_id
         WHERE cle.performed_by = $1
           AND (b.organization_id = $2 OR u.branch_id IS NULL)
           AND ($3::text IS NULL OR u.branch_id = $3)
           AND cle.entry_type = 'PAYMENT'
           AND cle.created_at >= $4 AND cle.created_at <= $5`,
        [userId, orgId, branchId, startIso, endIso]
      );

      const activitiesRes = await pool.query<{
        id: string;
        type: string;
        reference: string;
        amount: string;
        created_at: string;
      }>(
        `SELECT * FROM (
           SELECT s.id, 'SALE' AS type, COALESCE(s.invoice_number, s.id) AS reference,
                  COALESCE(s.total_amount, 0)::numeric(14,2) AS amount, s.created_at
           FROM sales s
           INNER JOIN branches b ON b.id = s.branch_id
           WHERE s.performed_by = $1 AND b.organization_id = $2
             AND ($3::text IS NULL OR s.branch_id = $3)
             AND s.created_at >= $4 AND s.created_at <= $5
           UNION ALL
           SELECT sr.id, 'RETURN' AS type, COALESCE(sr.return_number, sr.id) AS reference,
                  COALESCE(sr.total_amount, 0)::numeric(14,2) AS amount, sr.created_at
           FROM sales_returns sr
           INNER JOIN branches b ON b.id = sr.branch_id
           WHERE sr.performed_by = $1 AND b.organization_id = $2
             AND ($3::text IS NULL OR sr.branch_id = $3)
             AND sr.created_at >= $4 AND sr.created_at <= $5
           UNION ALL
           SELECT v.id, 'VOUCHER' AS type, COALESCE(v.voucher_number, v.id) AS reference,
                  COALESCE(v.voucher_sale_price * v.voucher_qty, 0)::numeric(14,2) AS amount, v.created_at
           FROM pos_direct_vouchers v
           INNER JOIN branches b ON b.id = v.branch_id
           WHERE v.performed_by = $1 AND b.organization_id = $2
             AND ($3::text IS NULL OR v.branch_id = $3)
             AND v.created_at >= $4 AND v.created_at <= $5
           UNION ALL
           SELECT cle.id, 'PAYMENT' AS type, COALESCE(cle.reference_number, cle.id) AS reference,
                  COALESCE(cle.credit, 0)::numeric(14,2) AS amount, cle.created_at
           FROM customer_ledger_entries cle
           INNER JOIN users u ON u.id = cle.performed_by
           LEFT JOIN branches b ON b.id = u.branch_id
           WHERE cle.performed_by = $1 AND (b.organization_id = $2 OR u.branch_id IS NULL)
             AND ($3::text IS NULL OR u.branch_id = $3)
             AND cle.entry_type = 'PAYMENT'
             AND cle.created_at >= $4 AND cle.created_at <= $5
         ) combined
         ORDER BY created_at DESC, id ASC
         LIMIT $6 OFFSET $7`,
        [userId, orgId, branchId, startIso, endIso, rawLimit, rawOffset]
      );

      res.status(200).json({
        date_range: { start_date: startDate, end_date: endDate },
        summary: {
          sales_count: parseInt(salesSummaryRes.rows[0]?.cnt ?? '0', 10),
          sales_total: Math.round(parseFloat(salesSummaryRes.rows[0]?.total ?? '0') * 100) / 100,
          returns_count: parseInt(returnsSummaryRes.rows[0]?.cnt ?? '0', 10),
          returns_total: Math.round(parseFloat(returnsSummaryRes.rows[0]?.total ?? '0') * 100) / 100,
          vouchers_count: parseInt(vouchersSummaryRes.rows[0]?.cnt ?? '0', 10),
          vouchers_total: Math.round(parseFloat(vouchersSummaryRes.rows[0]?.total ?? '0') * 100) / 100,
          payments_collected_count: parseInt(paymentsSummaryRes.rows[0]?.cnt ?? '0', 10),
          payments_collected_total: Math.round(parseFloat(paymentsSummaryRes.rows[0]?.total ?? '0') * 100) / 100,
        },
        activities: activitiesRes.rows.map((r) => ({
          id: r.id,
          type: r.type,
          reference: r.reference,
          amount: parseFloat(r.amount),
          created_at: r.created_at,
        })),
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── Helper: resolve authorized branch scope for financial closing reports ──
  function resolveFinancialReportBranch(
    identity: RequestIdentity,
    requestedRaw: unknown,
    res: Response
  ): { ok: true; branchId: string | null } | { ok: false } {
    const raw = typeof requestedRaw === 'string' ? requestedRaw.trim() : '';
    const normalized = raw === 'all' || raw === '' ? null : raw;
    if (isOrgAdmin(identity)) {
      if (normalized && !canAccessBranch(identity, normalized)) {
        res.status(403).json({ error: 'Access denied: You do not have permission to view reports for this branch' });
        return { ok: false };
      }
      return { ok: true, branchId: normalized };
    }
    if (!identity.branch_id) {
      res.status(403).json({ error: 'Access denied: No branch assigned to your account' });
      return { ok: false };
    }
    if (normalized && normalized !== identity.branch_id) {
      res.status(403).json({ error: 'Access denied: Branch users cannot access foreign branch reports' });
      return { ok: false };
    }
    return { ok: true, branchId: identity.branch_id };
  }

  // ── GET /api/reports/daily-closing ────────────────────────────────────────
  router.get('/daily-closing', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Financial closing reports require Admin, ShopAdmin, or Manager role' });
      return;
    }
    const scope = resolveFinancialReportBranch(identity, req.query['branch_id'], res);
    if (!scope.ok) return;

    try {
      const date = (typeof req.query['date'] === 'string' && req.query['date'].trim()) || getPktTodayYmd();
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const report = await getDailyClosingReport(pool, {
        organizationId: orgId,
        branchId: scope.branchId,
        date,
      });
      res.status(200).json(report);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/reports/monthly-ledger ───────────────────────────────────────
  router.get('/monthly-ledger', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Monthly ledger reports require Admin, ShopAdmin, or Manager role' });
      return;
    }
    const scope = resolveFinancialReportBranch(identity, req.query['branch_id'], res);
    if (!scope.ok) return;

    try {
      const todayParts = getPktTodayYmd().split('-').map(Number);
      const year = req.query['year'] !== undefined ? Number(req.query['year']) : todayParts[0];
      const month = req.query['month'] !== undefined ? Number(req.query['month']) : todayParts[1];
      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        res.status(400).json({ error: 'Invalid year or month parameter' });
        return;
      }
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const report = await getMonthlyLedgerReport(pool, {
        organizationId: orgId,
        branchId: scope.branchId,
        year,
        month,
      });
      res.status(200).json(report);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/reports/annual-summary ───────────────────────────────────────
  router.get('/annual-summary', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Annual financial summaries require Admin, ShopAdmin, or Manager role' });
      return;
    }
    const scope = resolveFinancialReportBranch(identity, req.query['branch_id'], res);
    if (!scope.ok) return;

    try {
      const todayYear = Number(getPktTodayYmd().slice(0, 4));
      const year = req.query['year'] !== undefined ? Number(req.query['year']) : todayYear;
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        res.status(400).json({ error: 'Invalid year parameter (expected 2000-2100)' });
        return;
      }
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const report = await getAnnualClosingReport(pool, {
        organizationId: orgId,
        branchId: scope.branchId,
        year,
      });
      res.status(200).json(report);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/reports/closings/approve ────────────────────────────────────
  router.post('/closings/approve', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!isBranchAdmin(identity)) {
      res.status(403).json({ error: 'Access denied: Period closing approval requires Admin or ShopAdmin role' });
      return;
    }

    const body = (req.body ?? {}) as {
      period_type?: string;
      period_key?: string;
      branch_id?: string | null;
      notes?: string | null;
    };
    const periodType = String(body.period_type || '').trim().toUpperCase() as FinancialPeriodType;
    const periodKey = String(body.period_key || '').trim();
    if (!['DAILY', 'MONTHLY', 'ANNUAL'].includes(periodType)) {
      res.status(400).json({ error: 'period_type must be DAILY, MONTHLY, or ANNUAL' });
      return;
    }
    if (!periodKey) {
      res.status(400).json({ error: 'period_key is required' });
      return;
    }

    const scope = resolveFinancialReportBranch(identity, body.branch_id, res);
    if (!scope.ok) return;

    // Organization-wide closings (branch_id IS NULL) and ANNUAL closings strictly require Org Admin
    if ((scope.branchId === null || periodType === 'ANNUAL') && !isOrgAdmin(identity)) {
      res.status(403).json({
        error: 'Access denied: Annual and organization-wide financial closings require Organization Admin role',
      });
      return;
    }

    try {
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const record = await approveFinancialPeriodClosing(pool, {
        organizationId: orgId,
        branchId: scope.branchId,
        periodType,
        periodKey,
        approvedBy: identity.user_id,
        notes: body.notes ?? null,
      });
      res.status(201).json(record);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/reports/closings/reopen (Org Admin only, audited) ───────────
  router.post('/closings/reopen', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'Access denied: Reopening a closed financial period requires Organization Admin role' });
      return;
    }

    const body = (req.body ?? {}) as { closing_id?: string; reason?: string };
    const closingId = String(body.closing_id || '').trim();
    const reason = String(body.reason || '').trim();
    if (!closingId) {
      res.status(400).json({ error: 'closing_id is required' });
      return;
    }

    try {
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const updated = await reopenFinancialPeriodClosing(pool, {
        organizationId: orgId,
        closingId,
        reopenedBy: identity.user_id,
        reason,
      });
      res.status(200).json(updated);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/reports/closings/history ─────────────────────────────────────
  router.get('/closings/history', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Closing history requires Admin, ShopAdmin, or Manager role' });
      return;
    }
    const scope = resolveFinancialReportBranch(identity, req.query['branch_id'], res);
    if (!scope.ok) return;

    try {
      const ptRaw = typeof req.query['period_type'] === 'string' ? req.query['period_type'].trim().toUpperCase() : '';
      const periodType = ['DAILY', 'MONTHLY', 'ANNUAL'].includes(ptRaw)
        ? (ptRaw as FinancialPeriodType)
        : undefined;
      const stRaw = typeof req.query['status'] === 'string' ? req.query['status'].trim().toUpperCase() : '';
      const status = stRaw === 'CLOSED' || stRaw === 'REOPENED' ? stRaw : undefined;
      const search = typeof req.query['search'] === 'string' ? req.query['search'].trim() : undefined;
      const limit = req.query['limit'] !== undefined ? Number(req.query['limit']) : 50;
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const rows = await listFinancialPeriodClosings(pool, {
        organizationId: orgId,
        branchId: scope.branchId,
        periodType,
        status,
        search,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      res.status(200).json({ closings: rows });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/reports/closings/:id (Immutable Frozen Snapshot + Audit Events)
  router.get('/closings/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!canAccessProfitReports(identity)) {
      res.status(403).json({ error: 'Access denied: Closing snapshot detail requires Admin, ShopAdmin, or Manager role' });
      return;
    }

    const closingId = String(req.params['id'] || '').trim();
    if (!closingId) {
      res.status(400).json({ error: 'closing_id is required' });
      return;
    }

    try {
      const orgId = identity.organization_id || '00000000-0000-0000-0000-000000000001';
      const detail = await getFinancialPeriodClosingDetail(pool, {
        organizationId: orgId,
        closingId,
        callerIsOrgAdmin: isOrgAdmin(identity),
        callerBranchId: identity.branch_id ?? null,
      });
      res.status(200).json(detail);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  return router;
}
