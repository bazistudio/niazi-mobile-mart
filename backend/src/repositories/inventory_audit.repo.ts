/**
 * Inventory Audit Repository (Stage IA-1)
 *
 * Observational, zero-lock, multi-day, branch-isolated inventory audit persistence.
 *
 * Critical Invariants:
 *  - NEVER locks `stock`, `stock_movements`, or `products` (zero `FOR UPDATE` on inventory tables).
 *  - NEVER mutates `stock`, `stock_movements`, or `products`.
 *  - Distinguishes `initial_system_qty` (at session start), `live_qty` (live JOIN to `stock`),
 *    `counted_system_qty` (observed at count time), and `audit_quantity` (auditor physical count).
 *  - Server-side derives `variance` and `audit_status` (`MATCHED` / `SURPLUS` / `SHORTAGE`).
 *  - Appends an immutable row to `inventory_audit_item_revisions` on every count/recount.
 *  - Computes `recount_required = (audit_quantity IS NOT NULL AND live_qty !== counted_system_qty)`
 *    on read without overwriting historical physical counts.
 */

import crypto from 'node:crypto';
import { Pool, PoolClient } from 'pg';

export type AuditSessionStatus = 'IN_PROGRESS' | 'COMPLETED';
export type AuditItemStatus = 'UNCOUNTED' | 'MATCHED' | 'SURPLUS' | 'SHORTAGE';

export interface InventoryAuditSession {
  id: string;
  session_code: string;
  organization_id: string;
  branch_id: string;
  started_by: string;
  started_at: string;
  updated_at: string;
  status: AuditSessionStatus;
  completed_by: string | null;
  completed_at: string | null;
}

export interface InventoryAuditItemView {
  id: string;
  session_id: string;
  product_id: string;
  product_name: string;
  sku: string;
  barcode: string | null;
  category: string | null;
  brand: string | null;
  company: string | null;
  color: string | null;
  quality: string | null;
  initial_system_qty: number;
  live_qty: number;
  counted_system_qty: number | null;
  audit_quantity: number | null;
  variance: number | null;
  audit_status: AuditItemStatus;
  recount_required: boolean;
  note: string | null;
  counted_by: string | null;
  counted_at: string | null;
}

export interface InventoryAuditSessionWithItems {
  session: InventoryAuditSession;
  items: InventoryAuditItemView[];
}

export interface InventoryAuditItemRevision {
  id: string;
  audit_item_id: string;
  counted_system_qty: number;
  audit_quantity: number;
  variance: number;
  audit_status: Exclude<AuditItemStatus, 'UNCOUNTED'>;
  note: string | null;
  counted_by: string;
  counted_at: string;
}

export interface SaveAuditItemInput {
  organization_id: string;
  branch_id: string;
  session_id: string;
  product_id: string;
  audit_quantity: number;
  note?: string | null;
  counted_by: string;
}

export class InventoryAuditRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'InventoryAuditRepoError';
  }
}

function generateSessionCode(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `AUD-${datePart}-${randPart}`;
}

function deriveAuditStatus(variance: number): Exclude<AuditItemStatus, 'UNCOUNTED'> {
  if (variance === 0) return 'MATCHED';
  return variance > 0 ? 'SURPLUS' : 'SHORTAGE';
}

function mapSessionRow(row: Record<string, unknown>): InventoryAuditSession {
  return {
    id: String(row['id']),
    session_code: String(row['session_code']),
    organization_id: String(row['organization_id']),
    branch_id: String(row['branch_id']),
    started_by: String(row['started_by']),
    started_at: String(row['started_at']),
    updated_at: String(row['updated_at']),
    status: String(row['status']) as AuditSessionStatus,
    completed_by: row['completed_by'] != null ? String(row['completed_by']) : null,
    completed_at: row['completed_at'] != null ? String(row['completed_at']) : null,
  };
}

/**
 * Start a new IN_PROGRESS inventory audit session for one branch and snapshot all active
 * products (including 0-stock items) without locking `stock` or `products`.
 */
export async function startAuditSession(
  pool: Pool,
  organizationId: string,
  branchId: string,
  userId: string
): Promise<InventoryAuditSession> {
  if (!organizationId?.trim() || !branchId?.trim() || !userId?.trim()) {
    throw new InventoryAuditRepoError('organization_id, branch_id, and user_id are required.', 400);
  }

  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify branch belongs to the trusted organization
    const branchRes = await client.query(
      `SELECT id, organization_id FROM branches WHERE id = $1`,
      [branchId]
    );
    if (branchRes.rows.length === 0) {
      throw new InventoryAuditRepoError('Branch not found.', 404);
    }
    const branchRow = branchRes.rows[0] as Record<string, unknown>;
    if (String(branchRow['organization_id']) !== organizationId) {
      throw new InventoryAuditRepoError('Access denied: Branch belongs to another organization.', 403);
    }

    const sessionCode = generateSessionCode();
    const sessionRes = await client.query(
      `INSERT INTO inventory_audit_sessions
         (session_code, organization_id, branch_id, started_by, status)
       VALUES ($1, $2, $3, $4, 'IN_PROGRESS')
       RETURNING id, session_code, organization_id, branch_id, started_by,
                 started_at, updated_at, status, completed_by, completed_at`,
      [sessionCode, organizationId, branchId, userId]
    );
    const session = mapSessionRow(sessionRes.rows[0] as Record<string, unknown>);

    // Snapshot all active products for this branch (including 0-stock items) — read-only against stock/products
    await client.query(
      `INSERT INTO inventory_audit_items (session_id, product_id, initial_system_qty, audit_status)
       SELECT $1, p.id, COALESCE(s.quantity, 0)::BIGINT, 'UNCOUNTED'
       FROM products p
       LEFT JOIN stock s ON s.product_id = p.id AND s.branch_id = $2
       WHERE p.is_active = 1`,
      [session.id, branchId]
    );

    await client.query('COMMIT');
    return session;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore secondary rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

/** List audit sessions scoped strictly to one organization and branch. */
export async function listAuditSessions(
  pool: Pool,
  organizationId: string,
  branchId: string,
  status?: AuditSessionStatus
): Promise<InventoryAuditSession[]> {
  if (!organizationId?.trim() || !branchId?.trim()) {
    throw new InventoryAuditRepoError('organization_id and branch_id are required.', 400);
  }

  const params: unknown[] = [organizationId, branchId];
  let where = 'WHERE organization_id = $1 AND branch_id = $2';
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }

  const res = await pool.query(
    `SELECT id, session_code, organization_id, branch_id, started_by,
            started_at, updated_at, status, completed_by, completed_at
     FROM inventory_audit_sessions
     ${where}
     ORDER BY started_at DESC`,
    params
  );
  return res.rows.map((r) => mapSessionRow(r as Record<string, unknown>));
}

/**
 * Load an audit session and all its items joined read-only with live `stock.quantity`.
 * Computes `recount_required = (audit_quantity IS NOT NULL && live_qty !== counted_system_qty)`.
 */
export async function getAuditSessionWithItems(
  pool: Pool,
  organizationId: string,
  branchId: string,
  sessionId: string
): Promise<InventoryAuditSessionWithItems> {
  const sessRes = await pool.query(
    `SELECT id, session_code, organization_id, branch_id, started_by,
            started_at, updated_at, status, completed_by, completed_at
     FROM inventory_audit_sessions
     WHERE id = $1 AND organization_id = $2 AND branch_id = $3`,
    [sessionId, organizationId, branchId]
  );

  if (sessRes.rows.length === 0) {
    throw new InventoryAuditRepoError('Inventory audit session not found.', 404);
  }
  const session = mapSessionRow(sessRes.rows[0] as Record<string, unknown>);

  const itemsRes = await pool.query(
    `SELECT
       i.id, i.session_id, i.product_id,
       p.name AS product_name, p.sku, p.barcode,
       cat.name AS category, br.name AS brand,
       comp.name AS company, col.name AS color, qual.name AS quality,
       i.initial_system_qty::BIGINT AS initial_system_qty,
       COALESCE(s.quantity, 0)::BIGINT AS live_qty,
       i.counted_system_qty::BIGINT AS counted_system_qty,
       i.audit_quantity::BIGINT AS audit_quantity,
       i.variance::BIGINT AS variance,
       i.audit_status, i.note, i.counted_by, i.counted_at
     FROM inventory_audit_items i
     JOIN products p ON p.id = i.product_id
     LEFT JOIN stock s ON s.product_id = i.product_id AND s.branch_id = $2
     LEFT JOIN categories cat ON cat.id = p.category_id
     LEFT JOIN brands br ON br.id = p.brand_id
     LEFT JOIN companies comp ON comp.id = p.company_id
     LEFT JOIN colors col ON col.id = p.color_id
     LEFT JOIN qualities qual ON qual.id = p.quality_id
     WHERE i.session_id = $1
     ORDER BY p.name ASC`,
    [sessionId, branchId]
  );

  const items: InventoryAuditItemView[] = itemsRes.rows.map((r) => {
    const row = r as Record<string, unknown>;
    const liveQty = Number(row['live_qty'] ?? 0);
    const countedSystemQty = row['counted_system_qty'] != null ? Number(row['counted_system_qty']) : null;
    const auditQty = row['audit_quantity'] != null ? Number(row['audit_quantity']) : null;
    const recountRequired = auditQty !== null && countedSystemQty !== null && liveQty !== countedSystemQty;

    return {
      id: String(row['id']),
      session_id: String(row['session_id']),
      product_id: String(row['product_id']),
      product_name: String(row['product_name'] || ''),
      sku: String(row['sku'] || ''),
      barcode: row['barcode'] != null ? String(row['barcode']) : null,
      category: row['category'] != null ? String(row['category']) : null,
      brand: row['brand'] != null ? String(row['brand']) : null,
      company: row['company'] != null ? String(row['company']) : null,
      color: row['color'] != null ? String(row['color']) : null,
      quality: row['quality'] != null ? String(row['quality']) : null,
      initial_system_qty: Number(row['initial_system_qty'] ?? 0),
      live_qty: liveQty,
      counted_system_qty: countedSystemQty,
      audit_quantity: auditQty,
      variance: row['variance'] != null ? Number(row['variance']) : null,
      audit_status: String(row['audit_status']) as AuditItemStatus,
      recount_required: recountRequired,
      note: row['note'] != null ? String(row['note']) : null,
      counted_by: row['counted_by'] != null ? String(row['counted_by']) : null,
      counted_at: row['counted_at'] != null ? String(row['counted_at']) : null,
    };
  });

  return { session, items };
}

/**
 * Atomically save or recount one audit item row.
 * Locks ONLY the audit item row (never `stock` or `products`), reads current `stock.quantity`
 * read-only, derives variance & status server-side, appends an immutable revision, and updates the item.
 */
export async function saveAuditItem(
  pool: Pool,
  input: SaveAuditItemInput
): Promise<{
  item_id: string;
  counted_system_qty: number;
  audit_quantity: number;
  variance: number;
  audit_status: Exclude<AuditItemStatus, 'UNCOUNTED'>;
  revision_id: string;
}> {
  if (
    typeof input.audit_quantity !== 'number' ||
    !Number.isFinite(input.audit_quantity) ||
    !Number.isInteger(input.audit_quantity) ||
    input.audit_quantity < 0
  ) {
    throw new InventoryAuditRepoError('audit_quantity must be a non-negative integer.', 400);
  }

  const note = input.note && String(input.note).trim() ? String(input.note).trim() : null;

  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Validate session ownership & IN_PROGRESS status (lock audit session row only)
    const sessRes = await client.query(
      `SELECT id, organization_id, branch_id, status
       FROM inventory_audit_sessions
       WHERE id = $1
       FOR UPDATE`,
      [input.session_id]
    );
    if (sessRes.rows.length === 0) {
      throw new InventoryAuditRepoError('Inventory audit session not found.', 404);
    }
    const sess = sessRes.rows[0] as Record<string, unknown>;
    if (String(sess['organization_id']) !== input.organization_id || String(sess['branch_id']) !== input.branch_id) {
      throw new InventoryAuditRepoError('Access denied: Audit session belongs to another organization or branch.', 403);
    }
    if (String(sess['status']) !== 'IN_PROGRESS') {
      throw new InventoryAuditRepoError('Cannot modify counts on a completed audit session.', 409);
    }

    // 2. Lock the audit item row only (never stock/products)
    const itemRes = await client.query(
      `SELECT id FROM inventory_audit_items
       WHERE session_id = $1 AND product_id = $2
       FOR UPDATE`,
      [input.session_id, input.product_id]
    );
    if (itemRes.rows.length === 0) {
      throw new InventoryAuditRepoError('Product is not part of this audit session.', 404);
    }
    const auditItemId = String((itemRes.rows[0] as Record<string, unknown>)['id']);

    // 3. Read current live stock WITHOUT FOR UPDATE (zero lock on live inventory)
    const stockRes = await client.query(
      `SELECT COALESCE(quantity, 0)::BIGINT AS quantity
       FROM stock
       WHERE product_id = $1 AND branch_id = $2`,
      [input.product_id, input.branch_id]
    );
    const countedSystemQty = stockRes.rows.length > 0 ? Number((stockRes.rows[0] as Record<string, unknown>)['quantity']) : 0;

    // 4. Derive variance and status strictly on the server
    const variance = input.audit_quantity - countedSystemQty;
    const auditStatus = deriveAuditStatus(variance);

    // 5. Append immutable revision
    const revRes = await client.query(
      `INSERT INTO inventory_audit_item_revisions
         (audit_item_id, counted_system_qty, audit_quantity, variance, audit_status, note, counted_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [auditItemId, countedSystemQty, input.audit_quantity, variance, auditStatus, note, input.counted_by]
    );
    const revisionId = String((revRes.rows[0] as Record<string, unknown>)['id']);

    // 6. Update current audit item
    await client.query(
      `UPDATE inventory_audit_items
       SET counted_system_qty = $2,
           audit_quantity = $3,
           variance = $4,
           audit_status = $5,
           note = $6,
           counted_by = $7,
           counted_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [auditItemId, countedSystemQty, input.audit_quantity, variance, auditStatus, note, input.counted_by]
    );

    // 7. Touch session updated_at
    await client.query(
      `UPDATE inventory_audit_sessions SET updated_at = NOW() WHERE id = $1`,
      [input.session_id]
    );

    await client.query('COMMIT');

    return {
      item_id: auditItemId,
      counted_system_qty: countedSystemQty,
      audit_quantity: input.audit_quantity,
      variance,
      audit_status: auditStatus,
      revision_id: revisionId,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore secondary rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Retrieve immutable chronological revision history for one audit item. */
export async function getAuditItemRevisions(
  pool: Pool,
  organizationId: string,
  branchId: string,
  sessionId: string,
  productId: string
): Promise<InventoryAuditItemRevision[]> {
  const res = await pool.query(
    `SELECT r.id, r.audit_item_id, r.counted_system_qty::BIGINT AS counted_system_qty,
            r.audit_quantity::BIGINT AS audit_quantity, r.variance::BIGINT AS variance,
            r.audit_status, r.note, r.counted_by, r.counted_at
     FROM inventory_audit_item_revisions r
     JOIN inventory_audit_items i ON i.id = r.audit_item_id
     JOIN inventory_audit_sessions s ON s.id = i.session_id
     WHERE s.id = $1 AND s.organization_id = $2 AND s.branch_id = $3 AND i.product_id = $4
     ORDER BY r.counted_at ASC`,
    [sessionId, organizationId, branchId, productId]
  );

  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      id: String(row['id']),
      audit_item_id: String(row['audit_item_id']),
      counted_system_qty: Number(row['counted_system_qty']),
      audit_quantity: Number(row['audit_quantity']),
      variance: Number(row['variance']),
      audit_status: String(row['audit_status']) as Exclude<AuditItemStatus, 'UNCOUNTED'>,
      note: row['note'] != null ? String(row['note']) : null,
      counted_by: String(row['counted_by']),
      counted_at: String(row['counted_at']),
    };
  });
}

/** Complete an IN_PROGRESS audit session. Never mutates live inventory. */
export async function completeAuditSession(
  pool: Pool,
  organizationId: string,
  branchId: string,
  sessionId: string,
  completedBy: string
): Promise<InventoryAuditSession> {
  const res = await pool.query(
    `UPDATE inventory_audit_sessions
     SET status = 'COMPLETED',
         completed_by = $4,
         completed_at = NOW(),
         updated_at = NOW()
     WHERE id = $1 AND organization_id = $2 AND branch_id = $3 AND status = 'IN_PROGRESS'
     RETURNING id, session_code, organization_id, branch_id, started_by,
               started_at, updated_at, status, completed_by, completed_at`,
    [sessionId, organizationId, branchId, completedBy]
  );

  if (res.rows.length === 0) {
    throw new InventoryAuditRepoError('Audit session not found or already completed.', 409);
  }
  return mapSessionRow(res.rows[0] as Record<string, unknown>);
}
