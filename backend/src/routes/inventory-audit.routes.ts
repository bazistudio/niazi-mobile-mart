/**
 * Inventory Audit HTTP Route Handlers (Stage IA-2)
 *
 * Exposes IA-1 persistent, multi-day, zero-lock inventory audit repository operations.
 *
 * Authorization Model:
 *  - Organization ADMIN (`isOrgAdmin`): permitted by default within authenticated `organization_id`.
 *  - Non-ADMIN (including SHOP_ADMIN, CASHIER, MANAGER, SALESMAN): denied by default (`403`)
 *    unless explicitly granted `inventory:audit` permission, and strictly locked to `identity.branch_id`.
 *
 * Critical Invariant:
 *  - Zero locks and zero mutations against `stock`, `stock_movements`, or `products`.
 */

import express, { Router, Request, Response } from 'express';
import { Pool } from 'pg';

import { buildAuthMiddleware, isOrgAdmin, RequestIdentity } from '../auth';
import {
  startAuditSession,
  listAuditSessions,
  getAuditSessionWithItems,
  saveAuditItem,
  getAuditItemRevisions,
  completeAuditSession,
  InventoryAuditRepoError,
  AuditSessionStatus,
} from '../repositories/inventory_audit.repo';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasExplicitInventoryAuditGrant(identity: RequestIdentity): boolean {
  const idAny = identity as unknown as Record<string, unknown>;
  const allowedActions = idAny['allowed_actions'];
  if (Array.isArray(allowedActions)) {
    if (allowedActions.some((a) => String(a).toLowerCase() === 'inventory:audit')) {
      return true;
    }
  }
  const perms = idAny['permissions'] as Record<string, unknown> | undefined;
  if (perms && Array.isArray(perms['actions'])) {
    if ((perms['actions'] as unknown[]).some((a) => String(a).toLowerCase() === 'inventory:audit')) {
      return true;
    }
  }
  const accessProfile = idAny['access_profile'] as Record<string, unknown> | undefined;
  if (accessProfile && Array.isArray(accessProfile['allowed_actions'])) {
    if ((accessProfile['allowed_actions'] as unknown[]).some((a) => String(a).toLowerCase() === 'inventory:audit')) {
      return true;
    }
  }
  return false;
}

function authorizeInventoryAudit(
  identity: RequestIdentity | undefined,
  requestedBranchId: string | undefined,
  res: Response
): { organizationId: string; branchId: string; userId: string } | null {
  if (!identity || !identity.organization_id?.trim()) {
    res.status(403).json({ error: 'Access denied: Missing organization scope.' });
    return null;
  }

  const orgId = identity.organization_id.trim();
  const userId = identity.user_id;

  if (isOrgAdmin(identity)) {
    const branchId = requestedBranchId?.trim() || identity.branch_id?.trim() || '';
    if (!branchId) {
      res.status(400).json({ error: 'branch_id is required.' });
      return null;
    }
    return { organizationId: orgId, branchId, userId };
  }

  // Non-ADMIN: denied by default unless explicit `inventory:audit` permission is granted
  if (!hasExplicitInventoryAuditGrant(identity)) {
    res.status(403).json({
      error: 'Access denied: inventory:audit permission is required.',
    });
    return null;
  }

  const assignedBranch = identity.branch_id?.trim() || '';
  if (!assignedBranch) {
    res.status(403).json({ error: 'Access denied: No branch assigned to your account.' });
    return null;
  }

  if (requestedBranchId?.trim() && requestedBranchId.trim() !== assignedBranch) {
    res.status(403).json({ error: 'Access denied: You cannot audit another branch.' });
    return null;
  }

  return { organizationId: orgId, branchId: assignedBranch, userId };
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof InventoryAuditRepoError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: 'Internal server error' });
}

export function createInventoryAuditRouter(pool: Pool): Router {
  const router = express.Router();

  router.use(buildAuthMiddleware(pool));

  // ── POST / — Start a new branch audit session ────────────────────────────
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    const body = (req.body || {}) as Record<string, unknown>;
    const requestedBranchId = typeof body['branch_id'] === 'string' ? body['branch_id'] : undefined;
    const ctx = authorizeInventoryAudit(req.identity, requestedBranchId, res);
    if (!ctx) return;

    try {
      const session = await startAuditSession(pool, ctx.organizationId, ctx.branchId, ctx.userId);
      res.status(201).json({ session });
    } catch (err) {
      sendError(res, err);
    }
  });

  // ── GET / — List audit sessions for authorized org + branch ──────────────
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    const requestedBranchId = req.query['branch_id'] ? String(req.query['branch_id']) : undefined;
    const ctx = authorizeInventoryAudit(req.identity, requestedBranchId, res);
    if (!ctx) return;

    const statusParam = req.query['status'] ? String(req.query['status']).toUpperCase() : undefined;
    if (statusParam && statusParam !== 'IN_PROGRESS' && statusParam !== 'COMPLETED') {
      res.status(400).json({ error: 'Invalid status filter. Must be IN_PROGRESS or COMPLETED.' });
      return;
    }

    try {
      const sessions = await listAuditSessions(
        pool,
        ctx.organizationId,
        ctx.branchId,
        statusParam as AuditSessionStatus | undefined
      );
      res.status(200).json({ sessions });
    } catch (err) {
      sendError(res, err);
    }
  });

  // ── GET /:sessionId — Load audit session with live stock items ───────────
  router.get('/:sessionId', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params['sessionId'] || '').trim();
    if (!UUID_RE.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId format.' });
      return;
    }

    const requestedBranchId = req.query['branch_id'] ? String(req.query['branch_id']) : undefined;
    const ctx = authorizeInventoryAudit(req.identity, requestedBranchId, res);
    if (!ctx) return;

    try {
      const data = await getAuditSessionWithItems(pool, ctx.organizationId, ctx.branchId, sessionId);
      res.status(200).json(data);
    } catch (err) {
      sendError(res, err);
    }
  });

  // ── PATCH /:sessionId/items/:productId — Save or recount one product ─────
  router.patch('/:sessionId/items/:productId', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params['sessionId'] || '').trim();
    const productId = String(req.params['productId'] || '').trim();
    if (!UUID_RE.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId format.' });
      return;
    }
    if (!productId) {
      res.status(400).json({ error: 'productId is required.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const requestedBranchId = typeof body['branch_id'] === 'string' ? body['branch_id'] : undefined;
    const ctx = authorizeInventoryAudit(req.identity, requestedBranchId, res);
    if (!ctx) return;

    const auditQuantity = body['audit_quantity'];
    if (
      typeof auditQuantity !== 'number' ||
      !Number.isFinite(auditQuantity) ||
      !Number.isSafeInteger(auditQuantity) ||
      auditQuantity < 0
    ) {
      res.status(400).json({ error: 'audit_quantity must be a non-negative integer.' });
      return;
    }

    const note = typeof body['note'] === 'string' ? body['note'] : null;

    try {
      // Server-side derives variance, audit_status, and counted_system_qty (ignores any client-supplied values)
      const result = await saveAuditItem(pool, {
        organization_id: ctx.organizationId,
        branch_id: ctx.branchId,
        session_id: sessionId,
        product_id: productId,
        audit_quantity: auditQuantity,
        note,
        counted_by: ctx.userId,
      });
      res.status(200).json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  // ── GET /:sessionId/items/:productId/revisions — Immutable count history ─
  router.get('/:sessionId/items/:productId/revisions', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params['sessionId'] || '').trim();
    const productId = String(req.params['productId'] || '').trim();
    if (!UUID_RE.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId format.' });
      return;
    }
    if (!productId) {
      res.status(400).json({ error: 'productId is required.' });
      return;
    }

    const requestedBranchId = req.query['branch_id'] ? String(req.query['branch_id']) : undefined;
    const ctx = authorizeInventoryAudit(req.identity, requestedBranchId, res);
    if (!ctx) return;

    try {
      const revisions = await getAuditItemRevisions(
        pool,
        ctx.organizationId,
        ctx.branchId,
        sessionId,
        productId
      );
      res.status(200).json({ revisions });
    } catch (err) {
      sendError(res, err);
    }
  });

  // ── POST /:sessionId/complete — Mark audit session COMPLETED ─────────────
  router.post('/:sessionId/complete', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params['sessionId'] || '').trim();
    if (!UUID_RE.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId format.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const requestedBranchId = typeof body['branch_id'] === 'string' ? body['branch_id'] : undefined;
    const ctx = authorizeInventoryAudit(req.identity, requestedBranchId, res);
    if (!ctx) return;

    try {
      const session = await completeAuditSession(
        pool,
        ctx.organizationId,
        ctx.branchId,
        sessionId,
        ctx.userId
      );
      res.status(200).json({ session });
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
}
