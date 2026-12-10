/**
 * History HTTP route handlers.
 * Exposes GET /api/history and GET /api/history/stats.
 */

import express, { Router, Request, Response } from 'express';
import { Pool } from 'pg';

import { buildAuthMiddleware, authorizePermission, isOrgAdmin, RequestIdentity } from '../auth';
import {
  getHistoryStats,
  listHistoryItems,
  HistoryFilterParams,
  HistoryRepoError,
} from '../repositories/history.repo';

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

function sendError(_req: Request, res: Response, err: unknown): void {
  console.error('[history.routes] Error handled by sendError:', err);
  if (isDbConnectionError(err)) {
    res.status(503).json({ error: 'Database service unavailable', message: (err as Error).message });
    return;
  }
  if (err instanceof HistoryRepoError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message });
}

export function createHistoryRouter(pool: Pool): Router {
  const router = express.Router();

  router.use(buildAuthMiddleware(pool));

  // ── GET /api/history ──────────────────────────────────────────────────────
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'pos', null);
    if (denied) {
      res.status(403).json({ error: denied });
      return;
    }

    try {
      const callerIsOrgAdmin = isOrgAdmin(identity);

      // F-04: Fail closed — non-org-admin without a branch assignment must be denied.
      if (!callerIsOrgAdmin && !identity.branch_id) {
        res.status(403).json({ error: 'Access denied: No branch assigned to your account' });
        return;
      }

      const filter: HistoryFilterParams = {
        page: req.query['page'] ? parseInt(req.query['page'] as string, 10) : 1,
        limit: req.query['limit'] ? parseInt(req.query['limit'] as string, 10) : 50,
        type: (req.query['type'] as string) || undefined,
        startDate: (req.query['startDate'] as string) || undefined,
        endDate: (req.query['endDate'] as string) || undefined,
        status: (req.query['status'] as string) || undefined,
        search: (req.query['search'] as string) || undefined,
        // F-04: Non-org-admins locked to assigned branch; cannot override via query param.
        branch_id: callerIsOrgAdmin ? (req.query['branch_id'] as string) || null : identity.branch_id,
        // Step 2: Authenticated organization identity (never client-supplied) for shared customer payment visibility.
        organization_id: identity.organization_id,
      };

      const result = await listHistoryItems(pool, filter);
      res.status(200).json(result);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── GET /api/history/stats ────────────────────────────────────────────────
  router.get('/stats', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'pos', null);
    if (denied) {
      res.status(403).json({ error: denied });
      return;
    }

    try {
      const callerIsOrgAdmin = isOrgAdmin(identity);

      // F-04: Fail closed — non-org-admin without a branch assignment must be denied.
      if (!callerIsOrgAdmin && !identity.branch_id) {
        res.status(403).json({ error: 'Access denied: No branch assigned to your account' });
        return;
      }

      // Non-org-admins locked to their assigned branch; cannot override via query param.
      const branchId = callerIsOrgAdmin ? (req.query['branch_id'] as string) || null : identity.branch_id;
      const stats = await getHistoryStats(pool, branchId);
      res.status(200).json(stats);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  return router;
}
