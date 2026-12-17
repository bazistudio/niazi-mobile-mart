/**
 * Stage IA-2 — Inventory Audit Route Security & Authorization Tests
 *
 * Exercises real Express router (`createInventoryAuditRouter`) with `buildAuthMiddleware`
 * and disposable RSA-2048 JWT keys.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';

import { issueToken } from '../services/jwt.service';
import { createInventoryAuditRouter } from '../routes/inventory-audit.routes';

const ORG_A = 'org-a-ia2';
const ORG_B = 'org-b-ia2';
const BRANCH_MAIN = 'branch-main-ia2';
const BRANCH_ALPHA = 'branch-alpha-ia2';
const BRANCH_B = 'branch-b-ia2';
const SESS_UUID = '11111111-1111-4111-8111-111111111111';
const ITEM_UUID = '22222222-2222-4222-8222-222222222222';
const PROD_1 = 'prod-ia2-1';

interface MockUser {
  id: string;
  role: string;
  branch_id: string;
  organization_id: string;
  allowed_actions: string[];
}

const USERS: Record<string, MockUser> = {
  'u-admin-a': { id: 'u-admin-a', role: 'ADMIN', branch_id: BRANCH_MAIN, organization_id: ORG_A, allowed_actions: [] },
  'u-admin-b': { id: 'u-admin-b', role: 'ADMIN', branch_id: BRANCH_B, organization_id: ORG_B, allowed_actions: [] },
  'u-perm-a': {
    id: 'u-perm-a',
    role: 'SHOP_ADMIN',
    branch_id: BRANCH_MAIN,
    organization_id: ORG_A,
    allowed_actions: ['inventory:audit'],
  },
  'u-noperm-a': {
    id: 'u-noperm-a',
    role: 'SHOP_ADMIN',
    branch_id: BRANCH_MAIN,
    organization_id: ORG_A,
    allowed_actions: [],
  },
  'u-cashier-a': {
    id: 'u-cashier-a',
    role: 'CASHIER',
    branch_id: BRANCH_MAIN,
    organization_id: ORG_A,
    allowed_actions: [],
  },
};

describe('Stage IA-2 — Inventory Audit Route Security & Authorization', () => {
  let server: http.Server;
  let baseUrl: string;
  let origPriv: string | undefined;
  let origPub: string | undefined;

  const executedSql: string[] = [];
  let sessionStatus: 'IN_PROGRESS' | 'COMPLETED' = 'IN_PROGRESS';

  before(async () => {
    origPriv = process.env['JWT_PRIVATE_KEY'];
    origPub = process.env['JWT_PUBLIC_KEY'];
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    process.env['JWT_PRIVATE_KEY'] = privateKey;
    process.env['JWT_PUBLIC_KEY'] = publicKey;

    const queryHandler = async (sqlText: string, params: unknown[] = []) => {
      const sql = sqlText.replace(/\s+/g, ' ').trim();
      executedSql.push(sql);

      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };

      // buildAuthMiddleware user lookup
      if (sql.includes('SELECT u.is_active, u.status, u.role, u.branch_id')) {
        const u = USERS[String(params[0])];
        if (!u) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              is_active: true,
              status: 'ACTIVE',
              role: u.role,
              branch_id: u.branch_id,
              resolved_branch_id: u.branch_id,
              branch_organization_id: u.organization_id,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM branches WHERE id = $1')) {
        if (params[0] === BRANCH_MAIN) return { rows: [{ id: BRANCH_MAIN, organization_id: ORG_A }], rowCount: 1 };
        if (params[0] === BRANCH_B) return { rows: [{ id: BRANCH_B, organization_id: ORG_B }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }

      if (sql.startsWith('INSERT INTO inventory_audit_sessions')) {
        return {
          rows: [
            {
              id: SESS_UUID,
              session_code: params[0],
              organization_id: params[1],
              branch_id: params[2],
              started_by: params[3],
              started_at: '2026-12-17T10:00:00Z',
              updated_at: '2026-12-17T10:00:00Z',
              status: 'IN_PROGRESS',
              completed_by: null,
              completed_at: null,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.startsWith('INSERT INTO inventory_audit_items')) return { rows: [], rowCount: 1 };

      if (sql.includes('FROM inventory_audit_sessions') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{ id: SESS_UUID, organization_id: ORG_A, branch_id: BRANCH_MAIN, status: sessionStatus }],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM inventory_audit_sessions') && sql.includes('WHERE id = $1 AND organization_id = $2')) {
        if (params[0] === SESS_UUID && params[1] === ORG_A && params[2] === BRANCH_MAIN) {
          return {
            rows: [
              {
                id: SESS_UUID,
                session_code: 'AUD-20261217-TEST',
                organization_id: ORG_A,
                branch_id: BRANCH_MAIN,
                started_by: 'u-admin-a',
                started_at: '2026-12-17T10:00:00Z',
                updated_at: '2026-12-17T10:00:00Z',
                status: sessionStatus,
                completed_by: null,
                completed_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM inventory_audit_sessions') && sql.includes('ORDER BY started_at DESC')) {
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM inventory_audit_items') && sql.includes('FOR UPDATE')) {
        if (params[0] === SESS_UUID && params[1] === PROD_1) {
          return { rows: [{ id: ITEM_UUID }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM stock') && sql.includes('WHERE product_id = $1 AND branch_id = $2')) {
        return { rows: [{ quantity: 4 }], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO inventory_audit_item_revisions')) {
        return { rows: [{ id: 'rev-1' }], rowCount: 1 };
      }

      if (sql.startsWith('UPDATE inventory_audit_items')) return { rows: [], rowCount: 1 };

      if (sql.startsWith('UPDATE inventory_audit_sessions') && sql.includes("status = 'COMPLETED'")) {
        if (sessionStatus !== 'IN_PROGRESS') return { rows: [], rowCount: 0 };
        sessionStatus = 'COMPLETED';
        return {
          rows: [
            {
              id: SESS_UUID,
              session_code: 'AUD-20261217-TEST',
              organization_id: ORG_A,
              branch_id: BRANCH_MAIN,
              started_by: 'u-admin-a',
              started_at: '2026-12-17T10:00:00Z',
              updated_at: '2026-12-17T12:00:00Z',
              status: 'COMPLETED',
              completed_by: params[3],
              completed_at: '2026-12-17T12:00:00Z',
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM inventory_audit_item_revisions r')) {
        return {
          rows: [
            {
              id: 'rev-1',
              audit_item_id: ITEM_UUID,
              counted_system_qty: 4,
              audit_quantity: 4,
              variance: 0,
              audit_status: 'MATCHED',
              note: null,
              counted_by: 'u-admin-a',
              counted_at: '2026-12-17T10:05:00Z',
            },
          ],
          rowCount: 1,
        };
      }

      return { rows: [], rowCount: 0 };
    };

    const mockClient = { query: queryHandler, release: () => {} };
    const mockPool = { query: queryHandler, connect: async () => mockClient } as unknown as Pool;

    const app = express();
    app.use(express.json());
    app.use('/api/v1/inventory/audits', createInventoryAuditRouter(mockPool));

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1/inventory/audits`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (origPriv !== undefined) process.env['JWT_PRIVATE_KEY'] = origPriv;
    else delete process.env['JWT_PRIVATE_KEY'];
    if (origPub !== undefined) process.env['JWT_PUBLIC_KEY'] = origPub;
    else delete process.env['JWT_PUBLIC_KEY'];
  });

  function tokenFor(uid: string): string {
    const u = USERS[uid]!;
    return issueToken({
      userId: u.id,
      username: u.id,
      role: u.role,
      branchId: u.branch_id,
      accessProfile: {
        allowed_pages: ['inventory', 'pos'],
        allowed_actions: u.allowed_actions,
        can_give_discount: false,
        can_edit_price: false,
        can_void_sale: false,
        can_view_profit: false,
      } as any,
    });
  }

  it('rejects unauthenticated requests with 401 and denies non-ADMIN without inventory:audit with 403', async () => {
    const rUnauth = await fetch(baseUrl, { method: 'POST' });
    assert.equal(rUnauth.status, 401);

    // SHOP_ADMIN without inventory:audit -> 403
    const rNoPerm = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-noperm-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch_id: BRANCH_MAIN }),
    });
    assert.equal(rNoPerm.status, 403);

    // CASHIER without inventory:audit -> 403
    const rCashier = await fetch(baseUrl, {
      headers: { Authorization: `Bearer ${tokenFor('u-cashier-a')}` },
    });
    assert.equal(rCashier.status, 403);
  });

  it('allows ADMIN by default and non-ADMIN with inventory:audit on own branch only (blocks cross-branch & cross-org IDOR)', async () => {
    // ADMIN creates audit in own org
    const rAdmin = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch_id: BRANCH_MAIN }),
    });
    assert.equal(rAdmin.status, 201);

    // ADMIN cannot create audit in another org's branch -> 403
    const rCrossOrg = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch_id: BRANCH_B }),
    });
    assert.equal(rCrossOrg.status, 403);

    // Non-ADMIN with inventory:audit succeeds on own branch
    const rPerm = await fetch(`${baseUrl}?branch_id=${BRANCH_MAIN}`, {
      headers: { Authorization: `Bearer ${tokenFor('u-perm-a')}` },
    });
    assert.equal(rPerm.status, 200);

    // Non-ADMIN with inventory:audit cannot access another branch -> 403
    const rCrossBranch = await fetch(`${baseUrl}?branch_id=${BRANCH_ALPHA}`, {
      headers: { Authorization: `Bearer ${tokenFor('u-perm-a')}` },
    });
    assert.equal(rCrossBranch.status, 403);

    // Cross-org session IDOR -> 404 (does not disclose existence)
    const rIdor = await fetch(`${baseUrl}/${SESS_UUID}?branch_id=${BRANCH_B}`, {
      headers: { Authorization: `Bearer ${tokenFor('u-admin-b')}` },
    });
    assert.equal(rIdor.status, 404);
  });

  it('derives variance/status server-side, validates input/IDs, rejects edits on completed session, and never locks/mutates stock', async () => {
    sessionStatus = 'IN_PROGRESS';

    // Invalid UUID -> 400
    const rBadUuid = await fetch(`${baseUrl}/not-a-uuid/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: 4 }),
    });
    assert.equal(rBadUuid.status, 400);

    // Fractional quantity -> 400
    const rFrac = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: 4.5 }),
    });
    assert.equal(rFrac.status, 400);

    // Negative quantity -> 400
    const rNeg = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: -1 }),
    });
    assert.equal(rNeg.status, 400);

    // Unsafe integer (MAX_SAFE_INTEGER + 1 = 9007199254740992) -> 400 BEFORE any DB transaction
    const sqlCountBeforeUnsafe = executedSql.length;
    const rUnsafe = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: Number.MAX_SAFE_INTEGER + 1 }),
    });
    assert.equal(rUnsafe.status, 400);
    const unsafeSql = executedSql.slice(sqlCountBeforeUnsafe);
    assert.equal(unsafeSql.some((s) => s === 'BEGIN' || s.includes('inventory_audit_items')), false);

    // Zero (0) and Number.MAX_SAFE_INTEGER are accepted (200)
    const rZero = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: 0 }),
    });
    assert.equal(rZero.status, 200);

    const rMaxSafe = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: Number.MAX_SAFE_INTEGER }),
    });
    assert.equal(rMaxSafe.status, 200);

    // Invalid product not in session -> 404
    const rMissingProd = await fetch(`${baseUrl}/${SESS_UUID}/items/unknown-prod`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: 4 }),
    });
    assert.equal(rMissingProd.status, 404);

    // Client tries to spoof status=SHORTAGE & variance=-99 when live=4 and audit_quantity=4 => server derives MATCHED & 0
    const rSave = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: 4, audit_status: 'SHORTAGE', variance: -99 }),
    });
    assert.equal(rSave.status, 200);
    const saveBody = (await rSave.json()) as { audit_status: string; variance: number };
    assert.equal(saveBody.audit_status, 'MATCHED');
    assert.equal(saveBody.variance, 0);

    // Revisions endpoint returns history
    const rRevs = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}/revisions?branch_id=${BRANCH_MAIN}`, {
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}` },
    });
    assert.equal(rRevs.status, 200);

    // Complete session -> 200, repeated complete -> 409, subsequent count -> 409
    const rComp1 = await fetch(`${baseUrl}/${SESS_UUID}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch_id: BRANCH_MAIN }),
    });
    assert.equal(rComp1.status, 200);

    const rComp2 = await fetch(`${baseUrl}/${SESS_UUID}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch_id: BRANCH_MAIN }),
    });
    assert.equal(rComp2.status, 409);

    const rPostComp = await fetch(`${baseUrl}/${SESS_UUID}/items/${PROD_1}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audit_quantity: 5 }),
    });
    assert.equal(rPostComp.status, 409);

    // Zero stock/product mutations or locks
    for (const sql of executedSql) {
      assert.equal(/UPDATE\s+stock|INSERT\s+INTO\s+stock|UPDATE\s+products/i.test(sql), false);
      if (sql.includes('FROM stock')) {
        assert.equal(sql.includes('FOR UPDATE'), false);
      }
    }
  });
});
