/**
 * Stage IA-1 — Inventory Audit Repository Unit Tests (Mocked-Pool)
 *
 * NOTE: These are mocked-pool unit tests verifying repository logic, zero-lock inventory reads,
 * server-side variance/status derivation, append-only revisions, recount_required detection,
 * completed-session locking, and transaction rollback. Real PostgreSQL verification is in Stage IA-4.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';

import {
  startAuditSession,
  getAuditSessionWithItems,
  saveAuditItem,
  getAuditItemRevisions,
  completeAuditSession,
  InventoryAuditRepoError,
} from '../repositories/inventory_audit.repo';

const ORG_A = 'org-a-ia1';
const ORG_B = 'org-b-ia1';
const BRANCH_MAIN = 'branch-main-ia1';
const BRANCH_ALPHA = 'branch-alpha-ia1';
const USER_ADMIN = 'user-admin-ia1';
const PROD_1 = 'prod-x680';
const PROD_ZERO = 'prod-zero';
const SESS_1 = '11111111-1111-4111-8111-111111111111';
const ITEM_1 = '22222222-2222-4222-8222-222222222222';
const ITEM_ZERO = '33333333-3333-4333-8333-333333333333';

function createMockAuditDb(opts?: { failItemUpdate?: boolean }) {
  const executedSql: string[] = [];
  const liveStock: Record<string, number> = {
    [`${PROD_1}:${BRANCH_MAIN}`]: 10,
    [`${PROD_ZERO}:${BRANCH_MAIN}`]: 0,
  };
  const sessions: Array<Record<string, unknown>> = [];
  const items: Array<Record<string, unknown>> = [];
  const revisions: Array<Record<string, unknown>> = [];
  let rolledBack = false;
  let revCounter = 1;

  const queryFn = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();
    executedSql.push(sql);

    if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [], rowCount: 0 };
    if (sql === 'ROLLBACK') {
      rolledBack = true;
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes('FROM branches WHERE id = $1')) {
      if (params[0] === BRANCH_MAIN) return { rows: [{ id: BRANCH_MAIN, organization_id: ORG_A }], rowCount: 1 };
      if (params[0] === BRANCH_ALPHA) return { rows: [{ id: BRANCH_ALPHA, organization_id: ORG_B }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith('INSERT INTO inventory_audit_sessions')) {
      const row = {
        id: SESS_1,
        session_code: params[0],
        organization_id: params[1],
        branch_id: params[2],
        started_by: params[3],
        started_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
        status: 'IN_PROGRESS',
        completed_by: null,
        completed_at: null,
      };
      sessions.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO inventory_audit_items')) {
      items.push(
        {
          id: ITEM_1,
          session_id: SESS_1,
          product_id: PROD_1,
          product_name: 'X680',
          sku: 'PRD-0748',
          barcode: null,
          category: 'unit',
          brand: 'INFINIX',
          company: 'crown',
          color: 'Black',
          quality: 'HIGH',
          initial_system_qty: liveStock[`${PROD_1}:${BRANCH_MAIN}`],
          counted_system_qty: null,
          audit_quantity: null,
          variance: null,
          audit_status: 'UNCOUNTED',
          note: null,
          counted_by: null,
          counted_at: null,
        },
        {
          id: ITEM_ZERO,
          session_id: SESS_1,
          product_id: PROD_ZERO,
          product_name: 'A12 Zero',
          sku: 'PRD-3621',
          barcode: null,
          category: 'changiFLEX',
          brand: 'SAMSUNG',
          company: 'chrown',
          color: '-',
          quality: 'HIGH',
          initial_system_qty: 0,
          counted_system_qty: null,
          audit_quantity: null,
          variance: null,
          audit_status: 'UNCOUNTED',
          note: null,
          counted_by: null,
          counted_at: null,
        }
      );
      return { rows: [], rowCount: 2 };
    }

    if (sql.includes('FROM inventory_audit_sessions') && sql.includes('FOR UPDATE')) {
      const s = sessions.find((x) => x['id'] === params[0]);
      return { rows: s ? [s] : [], rowCount: s ? 1 : 0 };
    }

    if (sql.includes('FROM inventory_audit_sessions') && sql.includes('WHERE id = $1 AND organization_id = $2')) {
      const s = sessions.find(
        (x) => x['id'] === params[0] && x['organization_id'] === params[1] && x['branch_id'] === params[2]
      );
      return { rows: s ? [s] : [], rowCount: s ? 1 : 0 };
    }

    if (sql.includes('FROM inventory_audit_items i') && sql.includes('LEFT JOIN stock s')) {
      const branchId = String(params[1]);
      const rows = items
        .filter((i) => i['session_id'] === params[0])
        .map((i) => ({
          ...i,
          live_qty: liveStock[`${i['product_id']}:${branchId}`] ?? 0,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes('FROM inventory_audit_items') && sql.includes('FOR UPDATE')) {
      const it = items.find((i) => i['session_id'] === params[0] && i['product_id'] === params[1]);
      return { rows: it ? [{ id: it['id'] }] : [], rowCount: it ? 1 : 0 };
    }

    if (sql.includes('FROM stock') && sql.includes('WHERE product_id = $1 AND branch_id = $2')) {
      const qty = liveStock[`${params[0]}:${params[1]}`];
      return { rows: qty !== undefined ? [{ quantity: qty }] : [], rowCount: qty !== undefined ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO inventory_audit_item_revisions')) {
      const revId = `rev-${revCounter++}`;
      revisions.push({
        id: revId,
        audit_item_id: params[0],
        counted_system_qty: params[1],
        audit_quantity: params[2],
        variance: params[3],
        audit_status: params[4],
        note: params[5],
        counted_by: params[6],
        counted_at: `2026-12-17T10:0${revCounter}:00Z`,
      });
      return { rows: [{ id: revId }], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE inventory_audit_items')) {
      if (opts?.failItemUpdate) throw new Error('Simulated item update failure');
      const it = items.find((i) => i['id'] === params[0]);
      if (it) {
        it['counted_system_qty'] = params[1];
        it['audit_quantity'] = params[2];
        it['variance'] = params[3];
        it['audit_status'] = params[4];
        it['note'] = params[5];
        it['counted_by'] = params[6];
        it['counted_at'] = '2026-12-17T10:05:00Z';
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE inventory_audit_sessions') && sql.includes("status = 'COMPLETED'")) {
      const s = sessions.find(
        (x) =>
          x['id'] === params[0] &&
          x['organization_id'] === params[1] &&
          x['branch_id'] === params[2] &&
          x['status'] === 'IN_PROGRESS'
      );
      if (!s) return { rows: [], rowCount: 0 };
      s['status'] = 'COMPLETED';
      s['completed_by'] = params[3];
      s['completed_at'] = '2026-12-17T12:00:00Z';
      return { rows: [s], rowCount: 1 };
    }

    if (sql.includes('FROM inventory_audit_item_revisions r')) {
      const rows = revisions.filter((r) => r['audit_item_id'] === ITEM_1);
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const client = { query: queryFn, release: () => {} };
  const pool = { query: queryFn, connect: async () => client } as unknown as Pool;
  return { pool, liveStock, executedSql, revisions, getRolledBack: () => rolledBack };
}

describe('Stage IA-1 — Inventory Audit Repository (Mocked-Pool Unit Tests)', () => {
  it('starts audit session including 0-stock items and enforces org/branch isolation', async () => {
    const db = createMockAuditDb();

    // Cross-org branch rejected
    await assert.rejects(
      () => startAuditSession(db.pool, ORG_A, BRANCH_ALPHA, USER_ADMIN),
      (e: unknown) => e instanceof InventoryAuditRepoError && e.statusCode === 403
    );

    const session = await startAuditSession(db.pool, ORG_A, BRANCH_MAIN, USER_ADMIN);
    assert.equal(session.status, 'IN_PROGRESS');
    assert.equal(session.branch_id, BRANCH_MAIN);

    const view = await getAuditSessionWithItems(db.pool, ORG_A, BRANCH_MAIN, session.id);
    assert.equal(view.items.length, 2);
    assert.equal(view.items[1].initial_system_qty, 0);
    assert.equal(view.items[1].live_qty, 0);
  });

  it('reflects live stock on uncounted rows and flags recount_required after post-count sale while preserving history', async () => {
    const db = createMockAuditDb();
    const session = await startAuditSession(db.pool, ORG_A, BRANCH_MAIN, USER_ADMIN);

    // Sale reduces X680 from 10 -> 4 before count
    db.liveStock[`${PROD_1}:${BRANCH_MAIN}`] = 4;
    const beforeCount = await getAuditSessionWithItems(db.pool, ORG_A, BRANCH_MAIN, session.id);
    assert.equal(beforeCount.items[0].initial_system_qty, 10);
    assert.equal(beforeCount.items[0].live_qty, 4);
    assert.equal(beforeCount.items[0].recount_required, false);

    // First count: physical 4 vs live 4 => MATCHED
    const c1 = await saveAuditItem(db.pool, {
      organization_id: ORG_A,
      branch_id: BRANCH_MAIN,
      session_id: session.id,
      product_id: PROD_1,
      audit_quantity: 4,
      counted_by: USER_ADMIN,
    });
    assert.equal(c1.audit_status, 'MATCHED');
    assert.equal(c1.variance, 0);
    assert.equal(c1.counted_system_qty, 4);

    // Later sale reduces X680 from 4 -> 3
    db.liveStock[`${PROD_1}:${BRANCH_MAIN}`] = 3;
    const afterSale = await getAuditSessionWithItems(db.pool, ORG_A, BRANCH_MAIN, session.id);
    assert.equal(afterSale.items[0].live_qty, 3);
    assert.equal(afterSale.items[0].audit_quantity, 4); // Historical physical count preserved!
    assert.equal(afterSale.items[0].counted_system_qty, 4);
    assert.equal(afterSale.items[0].recount_required, true);

    // Recount: physical 5 vs live 3 => SURPLUS (+2), preserves both revisions
    const c2 = await saveAuditItem(db.pool, {
      organization_id: ORG_A,
      branch_id: BRANCH_MAIN,
      session_id: session.id,
      product_id: PROD_1,
      audit_quantity: 5,
      counted_by: USER_ADMIN,
    });
    assert.equal(c2.audit_status, 'SURPLUS');
    assert.equal(c2.variance, 2);

    const revs = await getAuditItemRevisions(db.pool, ORG_A, BRANCH_MAIN, session.id, PROD_1);
    assert.equal(revs.length, 2);
    assert.equal(revs[0].audit_quantity, 4);
    assert.equal(revs[1].audit_quantity, 5);
  });

  it('derives SHORTAGE, rejects edits on COMPLETED session, rolls back on failure, and never locks/mutates stock', async () => {
    const db = createMockAuditDb();
    const session = await startAuditSession(db.pool, ORG_A, BRANCH_MAIN, USER_ADMIN);

    // SHORTAGE check (physical 7 vs live 10 => -3)
    const shortRes = await saveAuditItem(db.pool, {
      organization_id: ORG_A,
      branch_id: BRANCH_MAIN,
      session_id: session.id,
      product_id: PROD_1,
      audit_quantity: 7,
      counted_by: USER_ADMIN,
    });
    assert.equal(shortRes.audit_status, 'SHORTAGE');
    assert.equal(shortRes.variance, -3);

    // Complete session
    const completed = await completeAuditSession(db.pool, ORG_A, BRANCH_MAIN, session.id, USER_ADMIN);
    assert.equal(completed.status, 'COMPLETED');

    // Subsequent count rejected with 409
    await assert.rejects(
      () =>
        saveAuditItem(db.pool, {
          organization_id: ORG_A,
          branch_id: BRANCH_MAIN,
          session_id: session.id,
          product_id: PROD_1,
          audit_quantity: 10,
          counted_by: USER_ADMIN,
        }),
      (e: unknown) => e instanceof InventoryAuditRepoError && e.statusCode === 409
    );

    // Verify ZERO mutations and ZERO FOR UPDATE locks on stock/products/stock_movements
    for (const sql of db.executedSql) {
      assert.equal(/UPDATE\s+stock|INSERT\s+INTO\s+stock|UPDATE\s+products/i.test(sql), false);
      if (sql.includes('FROM stock')) {
        assert.equal(sql.includes('FOR UPDATE'), false);
      }
    }

    // Rollback on failure
    const failDb = createMockAuditDb({ failItemUpdate: true });
    const s2 = await startAuditSession(failDb.pool, ORG_A, BRANCH_MAIN, USER_ADMIN);
    await assert.rejects(() =>
      saveAuditItem(failDb.pool, {
        organization_id: ORG_A,
        branch_id: BRANCH_MAIN,
        session_id: s2.id,
        product_id: PROD_1,
        audit_quantity: 10,
        counted_by: USER_ADMIN,
      })
    );
    assert.equal(failDb.getRolledBack(), true);
  });
});
