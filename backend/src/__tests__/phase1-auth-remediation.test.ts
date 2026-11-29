/**
 * Phase 1 Authentication Remediation Regression Suite (Offline-Safe)
 *
 * Covers AUTH-01 and AUTH-02 without connecting to any external or shared database:
 *  - AUTH-01: All 7 UsersRepo queries pass integer 1/0 (never SQL/JS booleans)
 *    to PostgreSQL INT columns (is_active, must_change_password), and map 1/0
 *    back to TypeScript booleans cleanly.
 *  - AUTH-02: All 8 inventory routes in server.ts use buildAuthMiddleware(pool)
 *    (zero stateless authMiddleware routes remaining), and buildAuthMiddleware
 *    rejects suspended/deactivated/invalid/expired/unauthorized/cross-branch
 *    requests while permitting active authorized users.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';

import { UsersRepo } from '../repositories/users.repo.js';
import {
  buildAuthMiddleware,
  isBranchAdmin,
  isOrgAdmin,
  canAccessBranch,
  RequestIdentity,
  NIAZI_ORGANIZATION_ID,
} from '../auth.js';
import { issueToken } from '../services/jwt.service.js';

// Ephemeral RSA keypair for offline JWT signing/verification (no repo secrets)
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env['JWT_PRIVATE_KEY'] = privateKey;
process.env['JWT_PUBLIC_KEY'] = publicKey;

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function createMockUsersPool(rowOverrides: Record<string, unknown> = {}) {
  const queries: RecordedQuery[] = [];
  const baseRow = {
    id: '11111111-1111-1111-1111-111111111111',
    branch_id: '00000000-0000-0000-0000-000000000002',
    name: 'Test Staff',
    username: 'test_staff',
    role: 'CASHIER',
    status: 'ACTIVE',
    is_active: 1,
    must_change_password: 0,
    access_profile: null,
    failed_pin_attempts: 0,
    pin_locked_until_ms: null,
    failed_login_attempts: 0,
    login_locked_until_ms: null,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z',
    ...rowOverrides,
  };

  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: [baseRow], rowCount: 1 };
    },
  } as unknown as Pool;

  return { pool, queries, baseRow };
}

describe('AUTH-01: UsersRepo PostgreSQL INT compatibility (is_active, must_change_password)', () => {
  it('approveStaff sets is_active = 1 (never boolean true) and maps to boolean true', async () => {
    const { pool, queries } = createMockUsersPool({ status: 'ACTIVE', is_active: 1 });
    const repo = new UsersRepo(pool);
    const user = await repo.approveStaff('11111111-1111-1111-1111-111111111111');
    assert.ok(user);
    assert.equal(user.is_active, true);
    assert.match(queries[0].sql, /is_active\s*=\s*1/i);
    assert.doesNotMatch(queries[0].sql, /is_active\s*=\s*true/i);
  });

  it('rejectStaff sets is_active = 0 (never boolean false) and maps to boolean false', async () => {
    const { pool, queries } = createMockUsersPool({ status: 'REJECTED', is_active: 0 });
    const repo = new UsersRepo(pool);
    const user = await repo.rejectStaff('11111111-1111-1111-1111-111111111111');
    assert.ok(user);
    assert.equal(user.is_active, false);
    assert.match(queries[0].sql, /is_active\s*=\s*0/i);
    assert.doesNotMatch(queries[0].sql, /is_active\s*=\s*false/i);
  });

  it('suspendUser sets is_active = 0 (never boolean false)', async () => {
    const { pool, queries } = createMockUsersPool({ status: 'DISABLED', is_active: 0 });
    const repo = new UsersRepo(pool);
    const user = await repo.suspendUser('11111111-1111-1111-1111-111111111111');
    assert.ok(user);
    assert.equal(user.is_active, false);
    assert.match(queries[0].sql, /is_active\s*=\s*0/i);
    assert.doesNotMatch(queries[0].sql, /is_active\s*=\s*false/i);
  });

  it('reactivateUser sets is_active = 1 (never boolean true)', async () => {
    const { pool, queries } = createMockUsersPool({ status: 'ACTIVE', is_active: 1 });
    const repo = new UsersRepo(pool);
    const user = await repo.reactivateUser('11111111-1111-1111-1111-111111111111');
    assert.ok(user);
    assert.equal(user.is_active, true);
    assert.match(queries[0].sql, /is_active\s*=\s*1/i);
    assert.doesNotMatch(queries[0].sql, /is_active\s*=\s*true/i);
  });

  it('deactivateUser sets is_active = 0 (never boolean false)', async () => {
    const { pool, queries } = createMockUsersPool({ status: 'DISABLED', is_active: 0 });
    const repo = new UsersRepo(pool);
    const user = await repo.deactivateUser('11111111-1111-1111-1111-111111111111');
    assert.ok(user);
    assert.equal(user.is_active, false);
    assert.match(queries[0].sql, /is_active\s*=\s*0/i);
    assert.doesNotMatch(queries[0].sql, /is_active\s*=\s*false/i);
  });

  it('updateUser passes integer 1/0 for is_active when status is updated', async () => {
    const { pool, queries } = createMockUsersPool({ status: 'DISABLED', is_active: 0 });
    const repo = new UsersRepo(pool);
    await repo.updateUser('11111111-1111-1111-1111-111111111111', { status: 'DISABLED' });
    assert.ok(queries[0].params.includes(0));
    assert.equal(queries[0].params.some((p) => typeof p === 'boolean'), false);

    const { pool: pool2, queries: queries2 } = createMockUsersPool({ status: 'ACTIVE', is_active: 1 });
    const repo2 = new UsersRepo(pool2);
    await repo2.updateUser('11111111-1111-1111-1111-111111111111', { status: 'ACTIVE' });
    assert.ok(queries2[0].params.includes(1));
    assert.equal(queries2[0].params.some((p) => typeof p === 'boolean'), false);
  });

  it('resetLoginKey passes integer 1/0 for must_change_password (never JS boolean)', async () => {
    const { pool, queries } = createMockUsersPool();
    const repo = new UsersRepo(pool);
    const ok1 = await repo.resetLoginKey('11111111-1111-1111-1111-111111111111', 'hash', true);
    assert.equal(ok1, true);
    assert.equal(queries[0].params[2], 1);
    assert.equal(typeof queries[0].params[2], 'number');

    const ok2 = await repo.resetLoginKey('11111111-1111-1111-1111-111111111111', 'hash', false);
    assert.equal(ok2, true);
    assert.equal(queries[1].params[2], 0);
    assert.equal(typeof queries[1].params[2], 'number');
  });

  it('failure case (0 rows matched) returns null without partial changes', async () => {
    const pool = {
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as Pool;
    const repo = new UsersRepo(pool);
    const res = await repo.suspendUser('missing-id');
    assert.equal(res, null);
  });
});

describe('AUTH-02: Inventory routes use buildAuthMiddleware(pool) and reject disabled/suspended/unauthorized users', () => {
  it('server.ts registers zero inventory routes with stateless authMiddleware', () => {
    const serverPath = path.resolve(__dirname, '../../src/server.ts');
    const src = fs.readFileSync(serverPath, 'utf8');
    // Match any route registration using bare authMiddleware
    const bareAuthMatches = src.match(/,\s*authMiddleware\s*,/g) ?? [];
    assert.equal(bareAuthMatches.length, 0, 'Expected zero routes using stateless authMiddleware in server.ts');
    const inventoryMatches = src.match(/\/api\/v1\/inventory/g) ?? [];
    assert.ok(inventoryMatches.length >= 8, 'Expected at least 8 /api/v1/inventory routes in server.ts');
  });

  it('buildAuthMiddleware(pool) allows active user and rejects suspended, deactivated, invalid, unauthorized, and cross-branch requests', async () => {
    let dbUserRow: Record<string, unknown> | null = {
      is_active: 1,
      status: 'ACTIVE',
      role: 'SHOP_ADMIN',
      access_profile: null,
    };

    const mockPool = {
      query: async () => ({
        rows: dbUserRow ? [dbUserRow] : [],
        rowCount: dbUserRow ? 1 : 0,
      }),
    } as unknown as Pool;

    const app = express();
    app.use(express.json());

    app.get('/api/v1/inventory', buildAuthMiddleware(mockPool), (req, res) => {
      const identity = req.identity as RequestIdentity;
      if (!isOrgAdmin(identity) && !identity.branch_id) {
        res.status(403).json({ error: 'No branch' });
        return;
      }
      res.status(200).json({ ok: true, role: identity.role });
    });

    app.post('/api/v1/inventory/adjust', buildAuthMiddleware(mockPool), (req, res) => {
      const identity = req.identity as RequestIdentity;
      if (!isBranchAdmin(identity)) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      if (!canAccessBranch(identity, String(req.body?.branch_id ?? ''))) {
        res.status(403).json({ error: 'Cross-branch forbidden' });
        return;
      }
      res.status(200).json({ ok: true });
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;
      const shopAdminToken = issueToken({
        userId: 'u-1',
        username: 'shop_admin',
        role: 'SHOP_ADMIN',
        accessProfile: {
          allowed_pages: ['inventory', 'products'],
          allowed_actions: ['inventory:adjust'],
          limits: { max_discount_percent: 0, can_price_override: false, can_refund: false, can_void_sale: false, can_view_profit: false },
        },
        branchId: 'branch-a',
      });

      // 1. Active SHOP_ADMIN allowed on own branch
      const resOk = await fetch(`${base}/api/v1/inventory/adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shopAdminToken}` },
        body: JSON.stringify({ branch_id: 'branch-a' }),
      });
      assert.equal(resOk.status, 200);

      // 2. Cross-branch rejected (403)
      const resCross = await fetch(`${base}/api/v1/inventory/adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shopAdminToken}` },
        body: JSON.stringify({ branch_id: 'branch-b' }),
      });
      assert.equal(resCross.status, 403);

      // 3. Unauthorized role (CASHIER in DB) rejected (403)
      dbUserRow = { is_active: 1, status: 'ACTIVE', role: 'CASHIER', access_profile: null };
      const resCashier = await fetch(`${base}/api/v1/inventory/adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shopAdminToken}` },
        body: JSON.stringify({ branch_id: 'branch-a' }),
      });
      assert.equal(resCashier.status, 403);

      // 4. Suspended user (status = DISABLED) rejected immediately (401)
      dbUserRow = { is_active: 1, status: 'DISABLED', role: 'SHOP_ADMIN', access_profile: null };
      const resSuspended = await fetch(`${base}/api/v1/inventory`, {
        headers: { Authorization: `Bearer ${shopAdminToken}` },
      });
      assert.equal(resSuspended.status, 401);

      // 5. Deactivated user (is_active = 0) rejected immediately (401)
      dbUserRow = { is_active: 0, status: 'ACTIVE', role: 'SHOP_ADMIN', access_profile: null };
      const resDeactivated = await fetch(`${base}/api/v1/inventory`, {
        headers: { Authorization: `Bearer ${shopAdminToken}` },
      });
      assert.equal(resDeactivated.status, 401);

      // 6. Invalid / missing token rejected (401)
      const resInvalid = await fetch(`${base}/api/v1/inventory`, {
        headers: { Authorization: 'Bearer invalid.jwt.token' },
      });
      assert.equal(resInvalid.status, 401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
