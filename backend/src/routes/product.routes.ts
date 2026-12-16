/**
 * Product HTTP route handlers.
 * Mirrors Axum product handlers in src-tauri/src/bin/server.rs.
 *
 * Registered routes (exact HTTP contract preserved):
 *   GET    /api/products          → listProducts       (auth: products page)
 *   GET    /api/products/:id      → getProductById     (auth: products page)
 *   POST   /api/products          → createProduct      (auth: products page + product:create action)
 *   PUT    /api/products/:id      → updateProduct      (auth: products OR inventory page)
 *   DELETE /api/products/:id      → deactivateProduct  (auth: products OR inventory page)
 *   POST   /api/v1/products       → same as POST /api/products
 *   PUT    /api/v1/products/:id   → same as PUT /api/products/:id
 *   DELETE /api/v1/products/:id   → same as DELETE /api/products/:id
 */

import express, { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { Pool } from 'pg';

import { buildAuthMiddleware, authorizePermission, authorizeProductMutation, isAdmin, isBranchAdmin, isOrgAdmin, canAccessBranch, RequestIdentity, CENTRAL_WAREHOUSE_ID } from '../auth';
import { AuthRepo } from '../repositories/auth.repo';
import { verifyArgon2 } from '../services/argon2.service';
import { writeChangeLogEntry } from '../repositories/change_log.repo';
import {
  listAccessoryCategories,
  createAccessoryCategory,
  updateAccessoryCategory,
  validateAccessoryCategoryAssignment,
  AccessoriesRepoError,
} from '../repositories/accessories.repo';
import {
  createProduct,
  createProductWithInitialStock,
  listProducts,
  getProductById,
  updateProduct,
  setProductAccessoryCategory,
  getProductTypeCodeByTypeId,
  deactivateProduct,
  RepoError,
  ProductListFilter,
  CreateProductDto,
  UpdateProductDto,
} from '../repositories/product.repo';
import { importOpeningStock, ImportOpeningStockDto } from '../repositories/opening_stock.repo';

// ─── Error Response Helper ────────────────────────────────────────────────────

function isDbConnectionError(err: unknown): boolean {
  if (!err) return false;
  const msg = (err as any).message || String(err);
  const code = (err as any).code;
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    msg.includes('ECONNRESET') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('Connection terminated')
  );
}

export { authorizePermission };

export function sendError(_req: Request, res: Response, err: unknown): void {
  console.error('[product.routes] Error handled by sendError:', err);
  if (isDbConnectionError(err)) {
    res.status(503).json({ error: 'Database service unavailable', message: (err as Error).message });
    return;
  }
  if (err instanceof RepoError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  if (err instanceof AccessoriesRepoError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message });
}

// ─── Product Cost / Valuation Protection Helper (REL-3) ─────────────────────

/**
 * Checks if identity is authorized to inspect product purchase cost, valuation, and margin.
 *
 * Policy (REL-3 updated 2026-11-03):
 * All authenticated internal staff may see purchase_price and average_cost.
 * Applicable roles: ADMIN, SHOP_ADMIN, MANAGER, ACCOUNTANT, SALESMAN, CASHIER,
 *   REPAIR_MECHANIC, STAFF, and any authenticated user with a recognised role.
 * Excluded: PUBLIC_USER and unauthenticated callers (identity is null/undefined).
 *
 * Backend is the authoritative enforcement layer — frontend visibility is secondary.
 */
export function canViewProductCost(identity: RequestIdentity | undefined | null): boolean {
  if (!identity) return false;
  const role = String(identity.role || '').toUpperCase();
  // Explicitly block PUBLIC_USER and blank/unknown role strings
  if (role === 'PUBLIC_USER' || role === '') return false;
  // All other authenticated identities are approved for internal cost visibility
  return true;
}

/**
 * Sanitizes product record by zeroing out proprietary supplier purchase price and average cost
 * when caller lacks purchase cost viewing authorization.
 */
export function sanitizeProductCost<T extends { purchase_price?: number; average_cost?: number }>(product: T, canViewCost: boolean): T {
  if (canViewCost) return product;
  return {
    ...product,
    purchase_price: 0,
    average_cost: 0,
  };
}

// ─── Price Validation ─────────────────────────────────────────────────────────

/**
 * Validates product prices on create.
 * Mirrors validateProductPrices() in frontend/src/core/domain/product.ts and
 * the create-time price validation implied by the Rust service.
 */
function validateCreatePrices(salePrice: number, purchasePrice: number): string | null {
  if (salePrice < 0) return 'Sale price cannot be negative';
  if (purchasePrice < 0) return 'Purchase price cannot be negative';
  if (salePrice < purchasePrice) return 'Sale price cannot be less than purchase price';
  return null;
}

// ─── Router Factory ───────────────────────────────────────────────────────────

export function createProductRouter(pool: Pool): Router {
  const router = express.Router();

  // Apply authentication + active-account middleware to all product routes
  router.use(buildAuthMiddleware(pool));

  // ── GET /api/products ──────────────────────────────────────────────────────
  // Auth: products page permission
  // Returns: 200 + Product[] (JSON array)
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'products', null);
    if (denied) {
      res.status(403).json({ error: denied });
      return;
    }

    try {
      const callerIsOrgAdmin = isOrgAdmin(identity);
      let branchId: string | null = null;

      // Branch boundary enforcement:
      // Non-org-admins are strictly scoped to their assigned branch. Query parameter branch_id cannot override.
      // Org Admins may view branch-scoped inventory by supplying branch_id, or view global catalog if omitted.
      if (!callerIsOrgAdmin) {
        if (!identity.branch_id) {
          res.status(403).json({ error: 'Access denied: User has no assigned branch' });
          return;
        }
        branchId = identity.branch_id;
      } else {
        branchId = (req.query['branch_id'] as string) || (req.query['branchId'] as string) || null;
      }

      const rawDomain = (req.query['domain'] as string | undefined)?.toLowerCase();
      const domain: 'accessories' | 'products' | null =
        rawDomain === 'accessories' ? 'accessories' : rawDomain === 'products' ? 'products' : null;

      const filter: ProductListFilter = {
        search: (req.query['search'] as string) || null,
        category_id: (req.query['category_id'] as string) || null,
        brand_id: (req.query['brand_id'] as string) || null,
        company_id: (req.query['company_id'] as string) || null,
        quality_id: (req.query['quality_id'] as string) || null,
        color_id: (req.query['color_id'] as string) || null,
        is_active:
          req.query['is_active'] !== undefined
            ? req.query['is_active'] === 'true' || req.query['is_active'] === '1'
            : null,
        branch_id: branchId,
        domain,
        accessory_category_id: (req.query['accessory_category_id'] as string) || null,
      };

      const products = await listProducts(pool, filter);
      const callerCanViewCost = canViewProductCost(identity);
      const sanitizedProducts = callerCanViewCost ? products : products.map(p => sanitizeProductCost(p, false));
      res.status(200).json(sanitizedProducts);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── Accessories Subcategories CRUD (Organization-Scoped) ─────────────────
  router.get('/accessory-categories', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    const denied = authorizePermission(identity, 'products', null);
    if (denied) {
      res.status(403).json({ error: denied });
      return;
    }
    if (!identity.organization_id) {
      res.status(403).json({ error: 'Access denied: Missing organization scope' });
      return;
    }
    try {
      const includeInactive = req.query['include_inactive'] === 'true';
      const categories = await listAccessoryCategories(pool, identity.organization_id, includeInactive);
      res.status(200).json(categories);
    } catch (err) {
      if (err instanceof AccessoriesRepoError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  router.post('/accessory-categories', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!isAdmin(identity)) {
      res.status(403).json({ error: 'Access denied: Admin privileges required to manage accessory categories' });
      return;
    }
    if (!identity.organization_id) {
      res.status(403).json({ error: 'Access denied: Missing organization scope' });
      return;
    }
    try {
      const created = await createAccessoryCategory(pool, identity.organization_id, String(req.body?.name ?? ''));
      res.status(201).json(created);
    } catch (err) {
      if (err instanceof AccessoriesRepoError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  router.put('/accessory-categories/:catId', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;
    if (!isAdmin(identity)) {
      res.status(403).json({ error: 'Access denied: Admin privileges required to manage accessory categories' });
      return;
    }
    if (!identity.organization_id) {
      res.status(403).json({ error: 'Access denied: Missing organization scope' });
      return;
    }
    try {
      const updated = await updateAccessoryCategory(pool, identity.organization_id, String(req.params.catId), {
        name: req.body?.name !== undefined ? String(req.body.name) : undefined,
        is_active: req.body?.is_active !== undefined ? Boolean(req.body.is_active) : undefined,
      });
      res.status(200).json(updated);
    } catch (err) {
      if (err instanceof AccessoriesRepoError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      sendError(req, res, err);
    }
  });

  // ── GET /api/products/:id ─────────────────────────────────────────────────
  // Auth: products page permission
  // Returns: 200 + Product | 404 on not-found
  router.get('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizePermission(identity, 'products', null);
    if (denied) {
      res.status(403).json({ error: denied });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const callerIsOrgAdmin = isOrgAdmin(identity);
      let branchId: string | null = null;

      if (!callerIsOrgAdmin) {
        if (!identity.branch_id) {
          res.status(403).json({ error: 'Access denied: User has no assigned branch' });
          return;
        }
        branchId = identity.branch_id;
      } else {
        branchId = (req.query['branch_id'] as string) || (req.query['branchId'] as string) || null;
      }

      const product = await getProductById(pool, id, branchId);
      if (!product) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }
      const callerCanViewCost = canViewProductCost(identity);
      const sanitizedProduct = sanitizeProductCost(product, callerCanViewCost);
      res.status(200).json(sanitizedProduct);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  // ── POST /api/products ────────────────────────────────────────────────────
  // Auth: products page + product:create action
  // Returns: 201 + Product on success
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    const denied = authorizeProductMutation(identity, 'products', 'product:create');
    if (denied) {
      res.status(403).json({ error: denied });
      return;
    }

    try {
      const dto = req.body as CreateProductDto;

      // Price validation before hitting the DB
      const priceErr = validateCreatePrices(dto.sale_price ?? 0, dto.purchase_price ?? 0);
      if (priceErr) {
        res.status(400).json({ error: priceErr });
        return;
      }

      // GAP-3D-01: Validate Accessories subcategory assignment before persisting
      if (dto.accessory_category_id !== undefined && dto.accessory_category_id !== null) {
        if (!identity.organization_id) {
          res.status(403).json({ error: 'Access denied: Missing organization scope' });
          return;
        }
        const productTypeCode = await getProductTypeCodeByTypeId(pool, dto.category_id);
        await validateAccessoryCategoryAssignment(pool, {
          productTypeCode,
          accessoryCategoryId: dto.accessory_category_id,
          organizationId: identity.organization_id,
        });
      }

      const id = uuidv4();
      const initialQty = Number(
        dto.initial_quantity ??
        (dto as any).initialQuantity ??
        (dto as any).quantity ??
        0
      );
      // Stock destination rule:
      //   Org Admin adding a product → Can explicitly specify destination branch (dto.branch_id),
      //   falling back to Central Warehouse (CENTRAL_WAREHOUSE_ID) if unspecified.
      //   When an explicit branch_id is provided, validate that the caller has access to that branch
      //   and that the branch exists and is active in the database.
      //   Branch users adding shared catalog products remain strictly blocked by authorizeProductMutation above.
      const callerIsOrgAdmin = isOrgAdmin(identity);
      const rawBranchId = (dto.branch_id || (dto as any).branchId || (dto as any).initial_branch_id || null) as string | null;
      let branchId: string;

      if (rawBranchId && typeof rawBranchId === 'string' && rawBranchId.trim()) {
        const cleanBranchId = rawBranchId.trim();
        if (!canAccessBranch(identity, cleanBranchId)) {
          res.status(403).json({ error: 'Access denied: cannot allocate initial stock to a branch you do not manage' });
          return;
        }

        // Verify branch exists and is active in branches table
        const bCheck = await pool.query(
          'SELECT id, is_active FROM branches WHERE id = $1 LIMIT 1',
          [cleanBranchId]
        );
        if (bCheck.rows.length === 0) {
          res.status(400).json({ error: `Destination branch '${cleanBranchId}' does not exist` });
          return;
        }
        if (bCheck.rows[0].is_active === 0 || bCheck.rows[0].is_active === false) {
          res.status(400).json({ error: `Cannot allocate initial stock to deactivated branch '${cleanBranchId}'` });
          return;
        }

        branchId = cleanBranchId;
      } else {
        branchId = callerIsOrgAdmin
          ? CENTRAL_WAREHOUSE_ID
          : (identity.branch_id ?? CENTRAL_WAREHOUSE_ID);
      }

      // Always spread resolved branchId and initial_quantity so createProduct/createProductWithInitialStock receive normalized values.
      const dtoWithBranch = {
        ...dto,
        branch_id: branchId,
        initial_quantity: initialQty > 0 ? initialQty : null,
      };

      let product;
      if (initialQty > 0 && branchId) {
        product = await createProductWithInitialStock(
          pool,
          id,
          dtoWithBranch,
          identity.user_id
        );
      } else {
        product = await createProduct(pool, id, dtoWithBranch);
      }

      if (dto.accessory_category_id !== undefined) {
        await setProductAccessoryCategory(pool, (product as any).id ?? id, dto.accessory_category_id ?? null);
        (product as any).accessory_category_id = dto.accessory_category_id ?? null;
      }

      res.status(201).json(product);
      // Write change_log + pg_notify (best-effort, after commit)
      setImmediate(() => {
        const orgId = identity.organization_id;
        const bId = (product as any).branch_id ?? branchId;
        if (orgId && bId) {
          pool.connect().then(cl => {
            cl.query('BEGIN')
              .then(() => writeChangeLogEntry(cl, {
                organizationId: orgId,
                branchId: bId,
                eventType: 'PRODUCT_CREATED',
                entityType: 'product',
                entityId: (product as any).id ?? id,
                payloadStr: JSON.stringify(product),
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

  // ── PUT /api/products/:id ─────────────────────────────────────────────────
  // Auth: products OR inventory page permission
  // Returns: 200 + Product on success
  router.put('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // F-06: Use strict default-deny action check for product mutations.
    const productsOk = authorizeProductMutation(identity, 'products', 'products:edit');
    const inventoryOk = authorizeProductMutation(identity, 'inventory', 'products:edit');
    if (productsOk !== null && inventoryOk !== null) {
      res.status(403).json({ error: productsOk });
      return;
    }

    try {
      const id = req.params['id'] as string;
      const dto = req.body as UpdateProductDto;

      // GAP-3D-01 & FIX-B-02: Resolve authoritative resulting product type before persisting
      let effectiveTypeCode: string | null = null;
      const needsTypeCheck = dto.accessory_category_id !== undefined || dto.category_id !== undefined;
      if (needsTypeCheck) {
        const existingProd = await getProductById(pool, id);
        if (!existingProd) {
          res.status(404).json({ error: 'Product not found' });
          return;
        }
        const effectiveTypeId = dto.category_id ?? existingProd.category_id;
        effectiveTypeCode = (await getProductTypeCodeByTypeId(pool, effectiveTypeId))?.toUpperCase() ?? null;

        if (dto.accessory_category_id !== undefined && dto.accessory_category_id !== null) {
          if (!identity.organization_id) {
            res.status(403).json({ error: 'Access denied: Missing organization scope' });
            return;
          }
          await validateAccessoryCategoryAssignment(pool, {
            productTypeCode: effectiveTypeCode,
            accessoryCategoryId: dto.accessory_category_id,
            organizationId: identity.organization_id,
          });
        }
      }

      const shouldUpdateAccCat =
        (needsTypeCheck && effectiveTypeCode !== 'ACC') || dto.accessory_category_id !== undefined;
      const resolvedAccCatId =
        needsTypeCheck && effectiveTypeCode !== 'ACC' ? null : (dto.accessory_category_id ?? null);

      const product = await updateProduct(pool, id, dto, {
        clearPendingReview: isOrgAdmin(identity),
        updateAccessoryCategory: shouldUpdateAccCat,
        accessoryCategoryId: resolvedAccCatId,
      });

      if (shouldUpdateAccCat) {
        (product as any).accessory_category_id = resolvedAccCatId;
      }
      res.status(200).json(product);
      // Write change_log + pg_notify (best-effort, after commit)
      setImmediate(() => {
        const orgId = identity.organization_id;
        const bId = identity.branch_id;
        if (orgId && bId) {
          pool.connect().then(cl => {
            cl.query('BEGIN')
              .then(() => writeChangeLogEntry(cl, {
                organizationId: orgId,
                branchId: bId,
                eventType: 'PRODUCT_UPDATED',
                entityType: 'product',
                entityId: id,
                payloadStr: JSON.stringify(product),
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

  // ── DELETE /api/products/:id ──────────────────────────────────────────────
  // Auth: products OR inventory page permission
  // Returns: 200 + { message: "Product deactivated" } | 404
  router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    // F-06: Use strict default-deny action check for product mutations.
    const productsOk = authorizeProductMutation(identity, 'products', 'products:delete');
    const inventoryOk = authorizeProductMutation(identity, 'inventory', 'products:delete');
    if (productsOk !== null && inventoryOk !== null) {
      res.status(403).json({ error: productsOk });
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
      res.status(400).json({ error: 'PASSWORD_REQUIRED', message: 'Administrator password or PIN is required to delete a product' });
      return;
    }

    try {
      const authRepo = new AuthRepo(pool);
      const adminUser = await authRepo.findById(identity.user_id);
      if (!adminUser) {
        res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Administrator record not found' });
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
            res.status(429).json({ error: 'LOCKED_OUT', message: 'PIN entry is locked. Please try again later.' });
            return;
          }
          await authRepo.resetPinLockout(adminUser.id);
        }
        const pinMatches = await verifyArgon2(rawPin, adminUser.pin_hash);
        if (!pinMatches) {
          const { lockedUntilMs } = await authRepo.recordFailedPinAtomic(adminUser.id, 5, 300_000);
          if (lockedUntilMs !== null) {
            res.status(429).json({ error: 'LOCKED_OUT', message: 'Terminal PIN locked for 5 minutes.' });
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
        const passwordMatches = await verifyArgon2(rawPassword, adminUser.login_key_hash);
        if (!passwordMatches) {
          res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Incorrect administrator password' });
          return;
        }
      }

      const id = req.params['id'] as string;
      await deactivateProduct(pool, id);
      res.status(200).json({ message: 'Product deactivated' });
      // Write change_log + pg_notify (best-effort, after commit)
      setImmediate(() => {
        const orgId = identity.organization_id;
        const bId = identity.branch_id;
        if (orgId && bId) {
          pool.connect().then(cl => {
            cl.query('BEGIN')
              .then(() => writeChangeLogEntry(cl, {
                organizationId: orgId,
                branchId: bId,
                eventType: 'PRODUCT_DEACTIVATED',
                entityType: 'product',
                entityId: id,
                payloadStr: JSON.stringify({ product_id: id }),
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

  // ── POST /opening-stock ───────────────────────────────────────────────────
  router.post('/opening-stock', async (req: Request, res: Response): Promise<void> => {
    const identity = req.identity as RequestIdentity;

    if (!isAdmin(identity)) {
      res.status(403).json({ error: 'Access denied: Opening stock import requires Admin or ShopAdmin permissions' });
      return;
    }

    try {
      const dto = req.body as ImportOpeningStockDto;
      if (!isOrgAdmin(identity)) {
        dto.branch_id = identity.branch_id;
      } else if (!dto.branch_id) {
        dto.branch_id = identity.branch_id;
      }

      if (!dto.branch_id) {
        res.status(400).json({ error: 'branch_id is required for opening stock import' });
        return;
      }

      if (!canAccessBranch(identity, dto.branch_id)) {
        res.status(403).json({ error: 'Access denied: Cannot import opening stock for another branch' });
        return;
      }

      const result = await importOpeningStock(pool, dto, identity.user_id);
      res.status(201).json(result);
    } catch (err) {
      sendError(req, res, err);
    }
  });

  return router;
}
