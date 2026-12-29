/**
 * Customer HTTP route handlers.
 * Mirrors Axum customer handlers in src-tauri/src/bin/server.rs.
 *
 * Registered routes (exact HTTP contract preserved):
 *   GET    /api/customers            → listCustomers      (auth: customers page)
 *   POST   /api/customers            → createCustomer     (auth: customers page)
 *   GET    /api/v1/customers/:id     → getCustomerDetail  (auth: customers page)
 *   GET    /api/v1/customers/:id/ledger → getCustomerStatement (auth: customers page)
 *
 *   POST   /api/v1/customers/:id/payments → recordCustomerPayment (auth: customers page)
 *
 * Error response shape mirrors Axum handlers:
 *   403: { error: "FORBIDDEN",      message: "..." }
 *   404: { error: "NOT_FOUND",      message: "..." }
 *   400: { error: "CREATE_FAILED",  message: "..." } (on create)
 *   500: { error: "SERVER_ERROR",   message: "..." }
 */

import express, { Router, Request, Response } from 'express';
import { Pool } from 'pg';

import { buildAuthMiddleware, authorizePermission, isOrgAdmin, canAccessBranch, RequestIdentity } from '../auth';
import { AuthRepo } from '../repositories/auth.repo';
import { verifyArgon2 } from '../services/argon2.service';
import { writeChangeLogEntry } from '../repositories/change_log.repo';
import {
  CustomerRepoError,
  CustomerFilter,
  CreateCustomerDto,
  UpdateCustomerDto,
  createCustomer,
  getCustomerById,
  getCustomerDetail,
  listCustomers,
  searchCustomers,
  updateCustomer,
  deactivateCustomer,
  blockCustomer,
  unblockCustomer,
  blockCustomerTx,
  unblockCustomerTx,
  getCustomerStatement,
  validateCreateCustomer,
  validateUpdateCustomer,
  recordCustomerPayment,
  recordBatchRecoveryPayments,
  RecordCustomerPaymentDto,
  BatchRecoveryPaymentDto,
  setCustomerOpeningBalance,
  SetOpeningBalanceDto,
  listRecoveryCustomers,
  markCustomerForRecovery,
  unmarkCustomerForRecovery,
} from '../repositories/customer.repo';

// ─── Error Response Helper ────────────────────────────────────────────────────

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
  console.error('[customer.routes] Error handled by sendError:', err);
  if (isDbConnectionError(err)) {
    res.status(503).json({ error: 'Database service unavailable', message: (err as Error).message });
    return;
  }
  if (err instanceof CustomerRepoError) {
    // Map HTTP status to Rust error response shape
    if (err.statusCode === 404) {
      res.status(404).json({ error: 'NOT_FOUND', message: err.message });
      return;
    }
    if (err.statusCode === 409) {
      res.status(400).json({ error: 'CREATE_FAILED', message: err.message });
      return;
    }
    if (err.statusCode === 400) {
      res.status(400).json({ error: 'CREATE_FAILED', message: err.message });
      return;
    }
    res.status(err.statusCode).json({ error: 'SERVER_ERROR', message: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: 'SERVER_ERROR', message });
}

// ─── Admin Credential Verification Helper ────────────────────────────────────

interface AdminVerifyResult {
  valid: boolean;
  statusCode?: number;
  error?: string;
  message?: string;
}

async function verifyAdminCredentialInternal(
  pool: Pool,
  userId: string,
  rawPassword: string,
  rawPin: string
): Promise<AdminVerifyResult> {
  const hasPin = rawPin.length > 0;
  const hasPassword = rawPassword.length > 0;

  if (!hasPin && !hasPassword) {
    return {
      valid: false,
      statusCode: 400,
      error: 'PASSWORD_REQUIRED',
      message: 'Administrator password or PIN is required to authorize this action',
    };
  }

  const authRepo = new AuthRepo(pool);
  const adminUser = await authRepo.findById(userId);
  if (!adminUser) {
    return {
      valid: false,
      statusCode: 401,
      error: 'INVALID_CREDENTIALS',
      message: 'Administrator record or credentials not found',
    };
  }

  if (hasPin) {
    if (!/^\d{4}$/.test(rawPin)) {
      return {
        valid: false,
        statusCode: 400,
        error: 'INVALID_PIN_FORMAT',
        message: 'PIN must be exactly 4 numeric digits',
      };
    }
    if (!adminUser.pin_hash) {
      return {
        valid: false,
        statusCode: 400,
        error: 'NO_PIN_CONFIGURED',
        message: 'No PIN is configured for this administrator account.',
      };
    }
    const now = Date.now();
    if (adminUser.pin_locked_until_ms !== null) {
      const lockedUntil = parseInt(adminUser.pin_locked_until_ms, 10);
      if (!isNaN(lockedUntil) && lockedUntil > now) {
        return {
          valid: false,
          statusCode: 429,
          error: 'LOCKED_OUT',
          message: 'PIN entry is locked due to repeated failed attempts. Please try again later.',
        };
      }
      await authRepo.resetPinLockout(adminUser.id);
    }
    const pinMatches = await verifyArgon2(rawPin, adminUser.pin_hash);
    if (!pinMatches) {
      const { lockedUntilMs } = await authRepo.recordFailedPinAtomic(adminUser.id, 5, 300_000);
      if (lockedUntilMs !== null) {
        return {
          valid: false,
          statusCode: 429,
          error: 'LOCKED_OUT',
          message: 'Terminal PIN locked for 5 minutes due to repeated failed attempts.',
        };
      }
      return {
        valid: false,
        statusCode: 401,
        error: 'INVALID_CREDENTIALS',
        message: 'Incorrect administrator PIN',
      };
    }
    await authRepo.resetPinLockout(adminUser.id);
  } else {
    if (!adminUser.login_key_hash) {
      return {
        valid: false,
        statusCode: 401,
        error: 'INVALID_CREDENTIALS',
        message: 'Administrator credentials not configured',
      };
    }
    const isPasswordValid = await verifyArgon2(rawPassword, adminUser.login_key_hash);
    if (!isPasswordValid) {
      return {
        valid: false,
        statusCode: 401,
        error: 'INVALID_CREDENTIALS',
        message: 'Incorrect administrator password',
      };
    }
  }

  return { valid: true };
}

// ─── Router Factory ───────────────────────────────────────────────────────────

export function createCustomerRouter(pool: Pool): Router {
  const router = express.Router();

  // Apply authentication + active-account middleware to all customer routes
  router.use(buildAuthMiddleware(pool));

  // Canonical roles authorized for organization-wide Customer Recovery List
  const RECOVERY_ALLOWED_ROLES = new Set<string>([
    'ADMIN',
    'SHOP_ADMIN',
    'MANAGER',
    'CASHIER',
    'SALESMAN',
    'Admin',
    'ShopAdmin',
    'Cashier',
    'Salesman',
  ]);

  function requireRecoveryAccess(identity: RequestIdentity, res: Response): boolean {
    const denied = authorizePermission(identity, 'customers', null);
    if (denied) {
      res.status(403).json({ error: 'FORBIDDEN', message: denied });
      return false;
    }
    if (!RECOVERY_ALLOWED_ROLES.has(identity.role)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Your role is not authorized to access the Customer Recovery List',
      });
      return false;
    }
    return true;
  }

  // ── GET /api/customers/recovery-list (BEFORE /:id) ─────────────────────────
  // Pure read-only: returns active recovery members with authoritative balance > 0.
  router.get('/recovery-list', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!requireRecoveryAccess(identity, res)) return;

    try {
      const data = await listRecoveryCustomers(pool);
      res.status(200).json({ success: true, data });
    } catch (err: unknown) {
      if (err instanceof CustomerRepoError) {
        res.status(err.statusCode).json({ error: 'RECOVERY_ERROR', message: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: msg });
    }
  });

  // ── POST /api/customers/recovery-list/batch-payments ───────────────────────
  // Atomically records payments for multiple recovery customers in one transaction
  // with durable idempotency protection.
  router.post('/recovery-list/batch-payments', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!requireRecoveryAccess(identity, res)) return;

    try {
      const body = (req.body ?? {}) as BatchRecoveryPaymentDto & { branch_id?: string };

      const requestedBranchId =
        (req.query['branch_id'] as string | undefined)?.trim() ||
        (typeof body.branch_id === 'string' ? body.branch_id.trim() : '') ||
        (req.headers['x-branch-id'] as string | undefined)?.trim() ||
        undefined;

      let effectiveBranchId = identity.branch_id ?? null;
      if (isOrgAdmin(identity)) {
        if (requestedBranchId) {
          if (!canAccessBranch(identity, requestedBranchId)) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Access to this branch is not authorized' });
            return;
          }
          effectiveBranchId = requestedBranchId;
        }
      } else if (requestedBranchId && requestedBranchId !== identity.branch_id) {
        res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot record batch recovery payments for a foreign branch' });
        return;
      }

      if (!effectiveBranchId) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'branch_id is required for batch recovery payments' });
        return;
      }

      const result = await recordBatchRecoveryPayments(
        pool,
        {
          idempotency_key: body.idempotency_key,
          payment_method: body.payment_method,
          notes: body.notes ?? null,
          account_id: typeof body.account_id === 'string' && body.account_id.trim() ? body.account_id.trim() : null,
          items: body.items,
        },
        identity.user_id ?? null,
        effectiveBranchId,
        identity.organization_id ?? null
      );

      res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) {
      if (err instanceof CustomerRepoError) {
        const code =
          err.statusCode === 404
            ? 'NOT_FOUND'
            : err.statusCode === 409
              ? 'IDEMPOTENCY_CONFLICT'
              : err.statusCode === 403
                ? 'FORBIDDEN'
                : 'VALIDATION_ERROR';
        res.status(err.statusCode).json({ error: code, message: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  // ── POST /api/customers/recovery-list/:customerId ──────────────────────────
  router.post('/recovery-list/:customerId', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!requireRecoveryAccess(identity, res)) return;

    const customerId = String(req.params['customerId'] ?? '').trim();
    if (!customerId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'customerId is required' });
      return;
    }

    try {
      const result = await markCustomerForRecovery(pool, customerId, identity.user_id);
      res.status(200).json({ success: true, data: result });
    } catch (err: unknown) {
      if (err instanceof CustomerRepoError) {
        res.status(err.statusCode).json({ error: 'RECOVERY_ERROR', message: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: msg });
    }
  });

  // ── DELETE /api/customers/recovery-list/:customerId ────────────────────────
  router.delete('/recovery-list/:customerId', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!requireRecoveryAccess(identity, res)) return;

    const customerId = String(req.params['customerId'] ?? '').trim();
    if (!customerId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'customerId is required' });
      return;
    }

    try {
      const result = await unmarkCustomerForRecovery(pool, customerId, identity.user_id);
      res.status(200).json({ success: true, data: result });
    } catch (err: unknown) {
      if (err instanceof CustomerRepoError) {
        res.status(err.statusCode).json({ error: 'RECOVERY_ERROR', message: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: msg });
    }
  });

  // ── GET /api/customers ─────────────────────────────────────────────────────
  // Mirrors list_customers_handler in server.rs.
  // Auth: customers page permission.
  // Query params: search, is_active, limit, offset (CustomerFilter shape).
  // Returns: 200 + CustomerSummaryDto[]
  // Error: 500 SERVER_ERROR on internal failure.
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // Rust: auth.0.authorize_permission(Some("customers"), None)
    const denied = authorizePermission(identity, 'customers', null);
    if (denied) {
      res.status(403).json({ error: 'FORBIDDEN', message: denied });
      return;
    }

    try {
      // Parse CustomerFilter from query params (mirrors Axum Query<CustomerFilter> extractor)
      // WG3: support explicit include_inactive=true|1 for POS search so blocked customers
      // remain discoverable alongside active customers without changing non-POS callers.
      const includeInactiveRaw = req.query['include_inactive'];
      const includeInactive = includeInactiveRaw === 'true' || includeInactiveRaw === '1';

      const parsedLimit = req.query['limit'] !== undefined
        ? parseInt(req.query['limit'] as string, 10)
        : null;
      const parsedOffset = req.query['offset'] !== undefined
        ? parseInt(req.query['offset'] as string, 10)
        : null;

      const filter: CustomerFilter = {
        search: (req.query['search'] as string) || null,
        is_active: includeInactive
          ? null
          : req.query['is_active'] !== undefined
            ? req.query['is_active'] === 'true' || req.query['is_active'] === '1'
            : null,
        limit: parsedLimit !== null && Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : null,
        offset: parsedOffset !== null && Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : null,
      };

      const customers = await listCustomers(pool, filter);
      res.status(200).json(customers);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/customers ────────────────────────────────────────────────────
  // Mirrors create_customer_handler in server.rs.
  // Auth: customers page permission.
  // Body: CreateCustomerDto
  // Returns: 201 + Customer on success.
  // Error: 400 CREATE_FAILED on validation or conflict; 500 SERVER_ERROR.
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'customers', null);
    if (denied) {
      res.status(403).json({ error: 'FORBIDDEN', message: denied });
      return;
    }

    try {
      const dto = req.body as CreateCustomerDto;

      // Service-layer validation (mirrors customer_service.rs create_customer validation)
      const validationErr = validateCreateCustomer(dto);
      if (validationErr) {
        res.status(400).json({ error: 'CREATE_FAILED', message: validationErr });
        return;
      }

      const customer = await createCustomer(pool, dto);
      res.status(201).json(customer);

      setImmediate(() => {
        const orgId = identity.organization_id;
        const branchId = identity.branch_id;
        if (orgId && branchId) {
          pool.connect().then(cl => {
            cl.query('BEGIN')
              .then(() => writeChangeLogEntry(cl, {
                organizationId: orgId,
                branchId,
                eventType: 'CUSTOMER_CREATED',
                entityType: 'customer',
                entityId: customer.id,
                payloadStr: JSON.stringify({ customer_id: customer.id, name: customer.name }),
              }))
              .then(() => cl.query('COMMIT'))
              .catch(() => cl.query('ROLLBACK').catch(() => {}))
              .finally(() => cl.release());
          }).catch(() => {});
        }
      });
    } catch (err) {
      // Rust: Err(e) => (StatusCode::BAD_REQUEST, Json(json!({"error": "CREATE_FAILED", "message": e})))
      if (err instanceof CustomerRepoError) {
        res.status(400).json({ error: 'CREATE_FAILED', message: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  // ── PUT /api/customers/:id ──────────────────────────────────────────────────
  router.put('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // Strict Security Gate: Only Organization Administrators (ADMIN) may edit customer records/configurations
    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may edit customer details or configuration' });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const dto = req.body as UpdateCustomerDto;

      // WG4 (F-01): Reject lifecycle status mutations via ordinary PUT so callers cannot
      // bypass the authenticated Block/Unblock password/PIN gate.
      if (dto.is_active !== undefined && dto.is_active !== null) {
        res.status(400).json({
          error: 'LIFECYCLE_ENDPOINT_REQUIRED',
          message:
            'Customer active/blocked status cannot be modified via PUT. Use POST /api/v1/customers/:id/block or /unblock with administrator credentials.',
        });
        return;
      }

      const validationErr = validateUpdateCustomer(dto);
      if (validationErr) {
        res.status(400).json({ error: 'UPDATE_FAILED', message: validationErr });
        return;
      }

      const updated = await updateCustomer(pool, id, dto);
      res.status(200).json(updated);

      setImmediate(() => {
        const orgId = identity.organization_id;
        const branchId = identity.branch_id;
        if (orgId && branchId) {
          pool.connect().then(cl => {
            cl.query('BEGIN')
              .then(() => writeChangeLogEntry(cl, {
                organizationId: orgId,
                branchId,
                eventType: 'CUSTOMER_UPDATED',
                entityType: 'customer',
                entityId: updated.id,
                payloadStr: JSON.stringify({ customer_id: updated.id, name: updated.name }),
              }))
              .then(() => cl.query('COMMIT'))
              .catch(() => cl.query('ROLLBACK').catch(() => {}))
              .finally(() => cl.release());
          }).catch(() => {});
        }
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── DELETE /api/customers/:id ───────────────────────────────────────────────
  router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // Strict Security Gate: Only Organization Administrators (ADMIN) may deactivate customers
    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may deactivate customer records' });
      return;
    }

    const { admin_password, admin_pin, password: legacyPassword } = (req.body || {}) as {
      admin_password?: string; admin_pin?: string; password?: string;
    };
    const rawPassword = (admin_password || legacyPassword || '').trim();
    const rawPin = (admin_pin || '').trim();
    const hasPin = rawPin.length > 0;
    const hasPassword = rawPassword.length > 0;

    if (!hasPin && !hasPassword) {
      res.status(400).json({ error: 'PASSWORD_REQUIRED', message: 'Administrator password or PIN is required to deactivate a customer' });
      return;
    }

    try {
      const authRepo = new AuthRepo(pool);
      const adminUser = await authRepo.findById(identity.user_id);
      if (!adminUser) {
        res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Administrator record or credentials not found' });
        return;
      }

      if (hasPin) {
        if (!/^\d{4}$/.test(rawPin)) {
          res.status(400).json({ error: 'INVALID_PIN_FORMAT', message: 'PIN must be exactly 4 numeric digits' });
          return;
        }
        if (!adminUser.pin_hash) {
          res.status(400).json({ error: 'NO_PIN_CONFIGURED', message: 'No PIN is configured for this administrator account.' });
          return;
        }
        const now = Date.now();
        if (adminUser.pin_locked_until_ms !== null) {
          const lockedUntil = parseInt(adminUser.pin_locked_until_ms, 10);
          if (!isNaN(lockedUntil) && lockedUntil > now) {
            res.status(429).json({ error: 'LOCKED_OUT', message: 'PIN entry is locked due to repeated failed attempts. Please try again later.' });
            return;
          }
          await authRepo.resetPinLockout(adminUser.id);
        }
        const pinMatches = await verifyArgon2(rawPin, adminUser.pin_hash);
        if (!pinMatches) {
          const { lockedUntilMs } = await authRepo.recordFailedPinAtomic(adminUser.id, 5, 300_000);
          if (lockedUntilMs !== null) {
            res.status(429).json({ error: 'LOCKED_OUT', message: 'Terminal PIN locked for 5 minutes due to repeated failed attempts.' });
            return;
          }
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Incorrect administrator PIN' });
          return;
        }
        await authRepo.resetPinLockout(adminUser.id);
      } else {
        if (!adminUser.login_key_hash) {
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Administrator credentials not configured' });
          return;
        }
        const isPasswordValid = await verifyArgon2(rawPassword, adminUser.login_key_hash);
        if (!isPasswordValid) {
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Incorrect administrator password' });
          return;
        }
      }

      const id = req.params['id'] as string;
      await deactivateCustomer(pool, id);
      res.status(200).json({ success: true, message: 'Customer deactivated successfully' });

      setImmediate(() => {
        const orgId = identity.organization_id;
        const branchId = identity.branch_id;
        if (orgId && branchId) {
          pool.connect().then(cl => {
            cl.query('BEGIN')
              .then(() => writeChangeLogEntry(cl, {
                organizationId: orgId,
                branchId,
                eventType: 'CUSTOMER_UPDATED',
                entityType: 'customer',
                entityId: id,
                payloadStr: JSON.stringify({ customer_id: id, is_active: false }),
              }))
              .then(() => cl.query('COMMIT'))
              .catch(() => cl.query('ROLLBACK').catch(() => {}))
              .finally(() => cl.release());
          }).catch(() => {});
        }
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/customers/:id/block ──────────────────────────────────────────
  router.post('/:id/block', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may block customers' });
      return;
    }

    const { admin_password, admin_pin, password: legacyPassword, reason } = (req.body || {}) as {
      admin_password?: string; admin_pin?: string; password?: string; reason?: string;
    };
    const rawPassword = (admin_password || legacyPassword || '').trim();
    const rawPin = (admin_pin || '').trim();

    const authCheck = await verifyAdminCredentialInternal(pool, identity.user_id, rawPassword, rawPin);
    if (!authCheck.valid) {
      res.status(authCheck.statusCode ?? 401).json({ error: authCheck.error, message: authCheck.message });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const { customer: updated, changed } = await blockCustomerTx(pool, id, {
        organizationId: identity.organization_id,
        branchId: identity.branch_id,
        userId: identity.user_id,
        reason: reason ?? null,
      });
      res.status(200).json({
        success: true,
        changed,
        message: changed
          ? 'Customer blocked successfully. Ledger and balances preserved.'
          : 'Customer is already blocked.',
        customer: updated,
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/customers/:id/unblock ────────────────────────────────────────
  router.post('/:id/unblock', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may unblock customers' });
      return;
    }

    const { admin_password, admin_pin, password: legacyPassword, reason } = (req.body || {}) as {
      admin_password?: string; admin_pin?: string; password?: string; reason?: string;
    };
    const rawPassword = (admin_password || legacyPassword || '').trim();
    const rawPin = (admin_pin || '').trim();

    const authCheck = await verifyAdminCredentialInternal(pool, identity.user_id, rawPassword, rawPin);
    if (!authCheck.valid) {
      res.status(authCheck.statusCode ?? 401).json({ error: authCheck.error, message: authCheck.message });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const { customer: updated, changed } = await unblockCustomerTx(pool, id, {
        organizationId: identity.organization_id,
        branchId: identity.branch_id,
        userId: identity.user_id,
        reason: reason ?? null,
      });
      res.status(200).json({
        success: true,
        changed,
        message: changed
          ? 'Customer unblocked and reactivated successfully.'
          : 'Customer is already active.',
        customer: updated,
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  return router;
}

/**
 * Creates the v1 customer detail router.
 * Routes mounted at /api/v1/customers in server.ts.
 *
 * Mirrors:
 *   GET /api/v1/customers/:id         → get_customer_detail_handler
 *   GET /api/v1/customers/:id/ledger  → get_customer_ledger_handler
 */
export function createCustomerV1Router(pool: Pool): Router {
  const router = express.Router();

  router.use(buildAuthMiddleware(pool));

  // ── GET /api/v1/customers/:id ─────────────────────────────────────────────
  // Mirrors get_customer_detail_handler in server.rs.
  // Auth: customers page permission.
  // Returns: 200 + CustomerDetailDto
  // Error: 404 NOT_FOUND if customer missing; 500 SERVER_ERROR.
  router.get('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'customers', null);
    if (denied) {
      res.status(403).json({ error: 'FORBIDDEN', message: denied });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const detail = await getCustomerDetail(pool, id);
      res.status(200).json(detail);
    } catch (err) {
      if (err instanceof CustomerRepoError && err.statusCode === 404) {
        res.status(404).json({ error: 'NOT_FOUND', message: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  // ── GET /api/v1/customers/:id/ledger ─────────────────────────────────────
  // Mirrors get_customer_ledger_handler in server.rs.
  // Note: despite the route name "ledger", Rust calls customer_service.get_statement()
  //       which returns CustomerStatementDto (chronological, all entries).
  // Auth: customers page permission.
  // Returns: 200 + CustomerStatementDto
  // Error: 404 NOT_FOUND if customer missing; 500 SERVER_ERROR.
  router.get('/:id/ledger', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'customers', null);
    if (denied) {
      res.status(403).json({ error: 'FORBIDDEN', message: denied });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const callerIsOrgAdmin = isOrgAdmin(identity);
      const requestedBranchId = (req.query['branch_id'] as string)?.trim() || undefined;
      const organizationId = identity.organization_id?.trim() || null;

      if (!organizationId) {
        res.status(403).json({ error: 'FORBIDDEN', message: 'No organization assigned to your account' });
        return;
      }

      if (callerIsOrgAdmin) {
        if (requestedBranchId && !canAccessBranch(identity, requestedBranchId)) {
          res.status(403).json({ error: 'FORBIDDEN', message: 'Access to this branch is not authorized' });
          return;
        }
      } else {
        // Non-org-admin users must belong to an assigned branch and cannot probe foreign branches.
        if (requestedBranchId && requestedBranchId !== identity.branch_id) {
          res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot access ledger data for a foreign branch' });
          return;
        }
        if (!identity.branch_id) {
          res.status(403).json({ error: 'FORBIDDEN', message: 'No branch assigned to your account' });
          return;
        }
      }

      // Shared customer ledger: all authorized users in the organization retrieve the complete
      // organization-wide customer statement (with per-row branch attribution preserved).
      // An inherited active branch_id query param does not silently hide cross-branch history.
      const statement = await getCustomerStatement(pool, id, null, organizationId);
      res.status(200).json(statement);
    } catch (err) {
      if (err instanceof CustomerRepoError && err.statusCode === 404) {
        res.status(404).json({ error: 'NOT_FOUND', message: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  // ── PUT /api/v1/customers/:id ───────────────────────────────────────────────
  router.put('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // Strict Security Gate: Only Organization Administrators (ADMIN) may edit customer records/configurations
    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may edit customer details or configuration' });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const dto = req.body as UpdateCustomerDto;

      // WG4 (F-01): Reject lifecycle status mutations via ordinary PUT so callers cannot
      // bypass the authenticated Block/Unblock password/PIN gate.
      if (dto.is_active !== undefined && dto.is_active !== null) {
        res.status(400).json({
          error: 'LIFECYCLE_ENDPOINT_REQUIRED',
          message:
            'Customer active/blocked status cannot be modified via PUT. Use POST /api/v1/customers/:id/block or /unblock with administrator credentials.',
        });
        return;
      }

      const validationErr = validateUpdateCustomer(dto);
      if (validationErr) {
        res.status(400).json({ error: 'UPDATE_FAILED', message: validationErr });
        return;
      }

      const updated = await updateCustomer(pool, id, dto);
      res.status(200).json(updated);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── DELETE /api/v1/customers/:id ────────────────────────────────────────────
  router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // Strict Security Gate: Only Organization Administrators (ADMIN) may deactivate customers
    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may deactivate customer records' });
      return;
    }

    const { admin_password, admin_pin, password: legacyPassword } = (req.body || {}) as {
      admin_password?: string; admin_pin?: string; password?: string;
    };
    const rawPassword = (admin_password || legacyPassword || '').trim();
    const rawPin = (admin_pin || '').trim();
    const hasPin = rawPin.length > 0;
    const hasPassword = rawPassword.length > 0;

    if (!hasPin && !hasPassword) {
      res.status(400).json({ error: 'PASSWORD_REQUIRED', message: 'Administrator password or PIN is required to deactivate a customer' });
      return;
    }

    try {
      const authRepo = new AuthRepo(pool);
      const adminUser = await authRepo.findById(identity.user_id);
      if (!adminUser) {
        res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Administrator record or credentials not found' });
        return;
      }

      if (hasPin) {
        if (!/^\d{4}$/.test(rawPin)) {
          res.status(400).json({ error: 'INVALID_PIN_FORMAT', message: 'PIN must be exactly 4 numeric digits' });
          return;
        }
        if (!adminUser.pin_hash) {
          res.status(400).json({ error: 'NO_PIN_CONFIGURED', message: 'No PIN is configured for this administrator account.' });
          return;
        }
        const now = Date.now();
        if (adminUser.pin_locked_until_ms !== null) {
          const lockedUntil = parseInt(adminUser.pin_locked_until_ms, 10);
          if (!isNaN(lockedUntil) && lockedUntil > now) {
            res.status(429).json({ error: 'LOCKED_OUT', message: 'PIN entry is locked due to repeated failed attempts. Please try again later.' });
            return;
          }
          await authRepo.resetPinLockout(adminUser.id);
        }
        const pinMatches = await verifyArgon2(rawPin, adminUser.pin_hash);
        if (!pinMatches) {
          const { lockedUntilMs } = await authRepo.recordFailedPinAtomic(adminUser.id, 5, 300_000);
          if (lockedUntilMs !== null) {
            res.status(429).json({ error: 'LOCKED_OUT', message: 'Terminal PIN locked for 5 minutes due to repeated failed attempts.' });
            return;
          }
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Incorrect administrator PIN' });
          return;
        }
        await authRepo.resetPinLockout(adminUser.id);
      } else {
        if (!adminUser.login_key_hash) {
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Administrator credentials not configured' });
          return;
        }
        const isPasswordValid = await verifyArgon2(rawPassword, adminUser.login_key_hash);
        if (!isPasswordValid) {
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Incorrect administrator password' });
          return;
        }
      }

      const id = req.params['id'] as string;
      await deactivateCustomer(pool, id);
      res.status(200).json({ success: true, message: 'Customer deactivated successfully' });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/v1/customers/:id/block ───────────────────────────────────────
  router.post('/:id/block', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may block customers' });
      return;
    }

    const { admin_password, admin_pin, password: legacyPassword, reason } = (req.body || {}) as {
      admin_password?: string; admin_pin?: string; password?: string; reason?: string;
    };
    const rawPassword = (admin_password || legacyPassword || '').trim();
    const rawPin = (admin_pin || '').trim();

    const authCheck = await verifyAdminCredentialInternal(pool, identity.user_id, rawPassword, rawPin);
    if (!authCheck.valid) {
      res.status(authCheck.statusCode ?? 401).json({ error: authCheck.error, message: authCheck.message });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const { customer: updated, changed } = await blockCustomerTx(pool, id, {
        organizationId: identity.organization_id,
        branchId: identity.branch_id,
        userId: identity.user_id,
        reason: reason ?? null,
      });
      res.status(200).json({
        success: true,
        changed,
        message: changed
          ? 'Customer blocked successfully. Ledger and balances preserved.'
          : 'Customer is already blocked.',
        customer: updated,
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/v1/customers/:id/unblock ─────────────────────────────────────
  router.post('/:id/unblock', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    if (!isOrgAdmin(identity)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Only Organization Administrators may unblock customers' });
      return;
    }

    const { admin_password, admin_pin, password: legacyPassword, reason } = (req.body || {}) as {
      admin_password?: string; admin_pin?: string; password?: string; reason?: string;
    };
    const rawPassword = (admin_password || legacyPassword || '').trim();
    const rawPin = (admin_pin || '').trim();

    const authCheck = await verifyAdminCredentialInternal(pool, identity.user_id, rawPassword, rawPin);
    if (!authCheck.valid) {
      res.status(authCheck.statusCode ?? 401).json({ error: authCheck.error, message: authCheck.message });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const { customer: updated, changed } = await unblockCustomerTx(pool, id, {
        organizationId: identity.organization_id,
        branchId: identity.branch_id,
        userId: identity.user_id,
        reason: reason ?? null,
      });
      res.status(200).json({
        success: true,
        changed,
        message: changed
          ? 'Customer unblocked and reactivated successfully.'
          : 'Customer is already active.',
        customer: updated,
      });
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/v1/customers/:id/payments ──────────────────────────────────
  // Records a customer receivable payment.
  // Auth: customers page permission.
  // Body: { amount: number, payment_method: string, notes?: string, reference_number?: string }
  // Returns: 201 + CustomerPaymentResult { payment_id, reference_number, new_balance }
  // Error: 400 on invalid amount; 404 NOT_FOUND if customer missing; 500 SERVER_ERROR.
  router.post('/:id/payments', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'customers', null);
    if (denied) {
      res.status(403).json({ error: 'FORBIDDEN', message: denied });
      return;
    }

    try {
      const customerId = req.params['id'] as string;
      const body = req.body as RecordCustomerPaymentDto;

      // Validate required fields
      if (typeof body.amount !== 'number' || body.amount <= 0) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'amount must be a positive number' });
        return;
      }
      const rawPm = typeof body.payment_method === 'string' ? body.payment_method.trim().toUpperCase() : '';
      const rawMethod = typeof (body as any).method === 'string' ? String((body as any).method).trim().toUpperCase() : '';
      if (rawPm && rawMethod && rawPm !== rawMethod) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Conflicting payment_method and method values' });
        return;
      }
      const resolvedPaymentMethod = rawPm || rawMethod;
      if (!resolvedPaymentMethod) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'payment_method is required' });
        return;
      }
      body.payment_method = resolvedPaymentMethod;

      // Resolve branch: Org Admin can target a specified branch (validated with canAccessBranch);
      // Non-org-admin is locked to identity.branch_id.
      const requestedBranchId =
        (req.query['branch_id'] as string | undefined)?.trim() ||
        (body as any)?.branch_id?.trim() ||
        (req.headers['x-branch-id'] as string | undefined)?.trim() ||
        undefined;

      let effectiveBranchId = identity.branch_id ?? null;
      if (isOrgAdmin(identity)) {
        if (requestedBranchId) {
          if (!canAccessBranch(identity, requestedBranchId)) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Access to this branch is not authorized' });
            return;
          }
          effectiveBranchId = requestedBranchId;
        }
      } else if (requestedBranchId && requestedBranchId !== identity.branch_id) {
        res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot record payment for a foreign branch' });
        return;
      }

      const result = await recordCustomerPayment(
        pool,
        customerId,
        {
          amount: Math.round(body.amount),
          payment_method: body.payment_method.toUpperCase(),
          notes: body.notes ?? null,
          reference_number: body.reference_number ?? null,
          account_id: typeof (body as any)?.account_id === 'string' && (body as any).account_id.trim()
            ? (body as any).account_id.trim()
            : null,
          organization_id: identity.organization_id ?? null,
        },
        identity.user_id ?? null,
        effectiveBranchId
      );

      res.status(201).json(result);
    } catch (err) {
      if (err instanceof CustomerRepoError) {
        res.status(err.statusCode).json({ error: err.statusCode === 404 ? 'NOT_FOUND' : 'PAYMENT_ERROR', message: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  // ── POST /api/v1/customers/:id/opening-balance ────────────────────────────
  // Records the single opening-balance ledger entry for a customer with no
  // prior ledger activity.  Organization-admin only.
  //
  // Authorization:
  //   - Authenticated (buildAuthMiddleware above).
  //   - isOrgAdmin() enforced server-side; non-admins receive HTTP 403.
  //
  // Body: SetOpeningBalanceDto
  //   { amount: number, direction: 'debit'|'credit',
  //     balance_as_of: string, notes: string, reference_number?: string }
  //
  // Returns: 201 + SetOpeningBalanceResult on success.
  // Errors:
  //   400 – validation failure (amount, direction, date format, missing notes)
  //   403 – caller is not an org-admin
  //   404 – customer not found
  //   409 – customer already has ledger entries or opening balance already posted
  //   500 – unexpected server error
  router.post('/:id/opening-balance', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as import('../auth').RequestIdentity;

    // ── Authorization: org-admin only ────────────────────────────────────
    if (!isOrgAdmin(identity)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only organization administrators may set a customer opening balance',
      });
      return;
    }

    try {
      const customerId = req.params['id'] as string;
      const body = req.body as Partial<SetOpeningBalanceDto>;

      // ── Request-level validation ────────────────────────────────────────
      if (typeof body.amount !== 'number' || !Number.isFinite(body.amount)) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'amount must be a number' });
        return;
      }
      if (body.amount <= 0 || !Number.isInteger(body.amount)) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'amount must be a positive integer (whole rupees; no decimals or zero)',
        });
        return;
      }
      if (body.direction !== 'debit' && body.direction !== 'credit') {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: "direction must be 'debit' (customer owes shop) or 'credit' (shop owes customer)",
        });
        return;
      }
      if (!body.balance_as_of || typeof body.balance_as_of !== 'string') {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'balance_as_of is required' });
        return;
      }
      if (!body.notes || typeof body.notes !== 'string' || !body.notes.trim()) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'notes is required and must not be empty' });
        return;
      }

      const dto: SetOpeningBalanceDto = {
        amount:           Math.round(body.amount),
        direction:        body.direction,
        balance_as_of:    body.balance_as_of.trim(),
        notes:            body.notes.trim(),
        reference_number: typeof body.reference_number === 'string' ? body.reference_number.trim() || null : null,
      };

      const result = await setCustomerOpeningBalance(
        pool,
        customerId,
        dto,
        identity.user_id ?? null,
        identity.branch_id ?? null
      );

      res.status(201).json(result);
    } catch (err) {
      // 409 must be returned as HTTP 409 (not 400 like sendError maps it).
      // Check explicitly before delegating to sendError.
      if (err instanceof CustomerRepoError) {
        if (err.statusCode === 404) {
          res.status(404).json({ error: 'NOT_FOUND', message: err.message });
          return;
        }
        if (err.statusCode === 409) {
          res.status(409).json({ error: 'DUPLICATE_OPENING_BALANCE', message: err.message });
          return;
        }
        if (err.statusCode === 400) {
          res.status(400).json({ error: 'VALIDATION_ERROR', message: err.message });
          return;
        }
      }
      sendError(req, res, err);
    }
  });

  return router;
}
