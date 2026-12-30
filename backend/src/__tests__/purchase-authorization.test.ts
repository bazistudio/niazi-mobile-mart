/**
 * Stage 1E-1D Regression Tests: Purchase Endpoint Organization & Branch Authorization
 *
 * Tests real buildPurchaseRouter(pool) Express handlers with ephemeral in-memory
 * RS256 JWTs and a mocked pg.Pool — zero real database writes.
 *
 * Authorized endpoints verified:
 *   1. GET /api/purchases/:id
 *   2. GET /api/purchases/:id/lines
 *   3. GET /api/purchases
 *   4. PUT /api/purchases/:id
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import { buildPurchaseRouter } from '../routes/purchase.routes';

const ORG_A = '00000000-0000-0000-0000-000000000001';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const BRANCH_A1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
const BRANCH_A2 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2';
const BRANCH_B1 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1';

const PURCHASE_A1 = '10000000-0000-4000-8000-000000000001';
const PURCHASE_A2 = '10000000-0000-4000-8000-000000000002';
const PURCHASE_B1 = '20000000-0000-4000-8000-000000000001';
const PURCHASE_MISSING = '99999999-9999-4999-8999-999999999999';

interface MockUser {
  id: string;
  username: string;
  role: string;
  organization_id: string;
  branch_id: string | null;
  allowed_pages: string[];
}

const USERS: Record<string, MockUser> = {
  'u-org-a-admin': {
    id: 'u-org-a-admin',
    username: 'org_a_admin',
    role: 'ADMIN',
    organization_id: ORG_A,
    branch_id: null,
    allowed_pages: ['*'],
  },
  'u-org-b-admin': {
    id: 'u-org-b-admin',
    username: 'org_b_admin',
    role: 'ADMIN',
    organization_id: ORG_B,
    branch_id: null,
    allowed_pages: ['*'],
  },
  'u-branch-a1-admin': {
    id: 'u-branch-a1-admin',
    username: 'shop_a1',
    role: 'SHOP_ADMIN',
    organization_id: ORG_A,
    branch_id: BRANCH_A1,
    allowed_pages: ['*'],
  },
  'u-branch-a2-admin': {
    id: 'u-branch-a2-admin',
    username: 'shop_a2',
    role: 'SHOP_ADMIN',
    organization_id: ORG_A,
    branch_id: BRANCH_A2,
    allowed_pages: ['*'],
  },
  'u-no-inv-perm': {
    id: 'u-no-inv-perm',
    username: 'cashier_only',
    role: 'CASHIER',
    organization_id: ORG_A,
    branch_id: BRANCH_A1,
    allowed_pages: ['pos'],
  },
  'u-unassigned-shop-admin': {
    id: 'u-unassigned-shop-admin',
    username: 'unassigned_shop',
    role: 'SHOP_ADMIN',
    organization_id: ORG_A,
    branch_id: null,
    allowed_pages: ['*'],
  },
};

interface MockPurchase {
  id: string;
  purchase_number: string;
  supplier_id: string;
  supplier_name: string;
  branch_id: string;
  organization_id: string;
  subtotal: number;
  discount: number;
  total_amount: number;
  paid_amount: number;
  credit_amount: number;
  payment_status: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
  status: 'COMPLETED' | 'DRAFT' | 'CANCELLED';
  invoice_stage: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY';
  created_at: string;
  updated_at: string;
}

const PURCHASES: MockPurchase[] = [
  {
    id: PURCHASE_A1,
    purchase_number: 'PUR-000001',
    supplier_id: 'sup-1',
    supplier_name: 'Supplier Alpha',
    branch_id: BRANCH_A1,
    organization_id: ORG_A,
    subtotal: 50000,
    discount: 0,
    total_amount: 50000,
    paid_amount: 20000,
    credit_amount: 30000,
    payment_status: 'PARTIALLY_PAID',
    status: 'DRAFT',
    invoice_stage: 'DEMAND_DRAFT',
    created_at: '2026-12-15T06:00:00.000Z',
    updated_at: '2026-12-15T06:00:00.000Z',
  },
  {
    id: PURCHASE_A2,
    purchase_number: 'PUR-000002',
    supplier_id: 'sup-1',
    supplier_name: 'Supplier Alpha',
    branch_id: BRANCH_A2,
    organization_id: ORG_A,
    subtotal: 30000,
    discount: 0,
    total_amount: 30000,
    paid_amount: 30000,
    credit_amount: 0,
    payment_status: 'PAID',
    status: 'COMPLETED',
    invoice_stage: 'RECEIVED_INVENTORY',
    created_at: '2026-12-15T07:00:00.000Z',
    updated_at: '2026-12-15T07:00:00.000Z',
  },
  {
    id: PURCHASE_B1,
    purchase_number: 'PUR-000003',
    supplier_id: 'sup-2',
    supplier_name: 'Supplier Beta',
    branch_id: BRANCH_B1,
    organization_id: ORG_B,
    subtotal: 90000,
    discount: 0,
    total_amount: 90000,
    paid_amount: 0,
    credit_amount: 90000,
    payment_status: 'UNPAID',
    status: 'DRAFT',
    invoice_stage: 'DEMAND_DRAFT',
    created_at: '2026-12-15T08:00:00.000Z',
    updated_at: '2026-12-15T08:00:00.000Z',
  },
];

describe('Stage 1E-1D: Purchase Endpoint Organization & Branch Authorization', () => {
  let privateKey: string;
  let prevJwtPub: string | undefined;
  let server: http.Server;
  let baseUrl: string;
  let connectCount = 0;
  let executedSql: string[] = [];

  function signToken(user: MockUser): string {
    return jwt.sign(
      {
        sub: user.id,
        user_id: user.id,
        username: user.username,
        role: user.role,
        organization_id: user.organization_id,
        branch_id: user.branch_id,
        access_profile: {
          allowed_pages: user.allowed_pages,
          allowed_actions: ['*'],
        },
      },
      privateKey,
      { algorithm: 'RS256', expiresIn: '1h' }
    );
  }

  async function requestJson(
    method: 'GET' | 'PUT',
    urlPath: string,
    token?: string,
    body?: Record<string, unknown>
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  before(async () => {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    privateKey = pair.privateKey;
    prevJwtPub = process.env['JWT_PUBLIC_KEY'];
    process.env['JWT_PUBLIC_KEY'] = pair.publicKey;

    const mockPool = {
      async connect() {
        connectCount += 1;
        throw new Error('Unexpected pool.connect() during unauthorized request');
      },
      async query(sql: string, params: unknown[] = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        executedSql.push(s);

        // Auth middleware user active check
        if (s.includes('FROM users u') && s.includes('WHERE u.id = $1')) {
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

        // getPurchaseAccessScope
        if (s.includes('SELECT p.id, p.branch_id, b.organization_id FROM purchases p JOIN branches b')) {
          const found = PURCHASES.find((p) => p.id === String(params[0]));
          return found
            ? {
                rows: [{ id: found.id, branch_id: found.branch_id, organization_id: found.organization_id }],
                rowCount: 1,
              }
            : { rows: [], rowCount: 0 };
        }

        // getPurchase header
        if (s.startsWith('SELECT p.*, s.name AS supplier_name FROM purchases p') && s.includes('WHERE p.id = $1')) {
          const found = PURCHASES.find((p) => p.id === String(params[0]));
          return found ? { rows: [found], rowCount: 1 } : { rows: [], rowCount: 0 };
        }

        // listPurchases
        if (s.startsWith('SELECT p.*, s.name AS supplier_name FROM purchases p') && !s.includes('WHERE p.id = $1')) {
          let filtered = [...PURCHASES];
          let idx = 0;
          if (s.includes('b.organization_id = $')) {
            const orgId = String(params[idx++]);
            filtered = filtered.filter((p) => p.organization_id === orgId);
          }
          if (s.includes('p.supplier_id = $')) {
            const supId = String(params[idx++]);
            filtered = filtered.filter((p) => p.supplier_id === supId);
          }
          if (s.includes('p.branch_id = $')) {
            const brId = String(params[idx++]);
            filtered = filtered.filter((p) => p.branch_id === brId);
          }
          return { rows: filtered, rowCount: filtered.length };
        }

        // getPurchaseLines (single or batch)
        if (s.includes('FROM purchase_lines')) {
          const pid = Array.isArray(params[0]) ? String(params[0][0]) : String(params[0]);
          return {
            rows: [
              {
                id: 'line-1',
                purchase_id: pid,
                product_id: 'prod-1',
                product_name_snapshot: 'Test Cable',
                sku_snapshot: 'SKU-1',
                quantity: 10,
                unit_cost: 5000,
                discount: 0,
                line_total: 50000,
                created_at: '2026-12-15T06:00:00.000Z',
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;

    const app = express();
    app.use(express.json());
    app.use('/api/purchases', buildPurchaseRouter(mockPool));

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (prevJwtPub === undefined) {
      delete process.env['JWT_PUBLIC_KEY'];
    } else {
      process.env['JWT_PUBLIC_KEY'] = prevJwtPub;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('rejects unauthenticated requests with 401 across all 4 endpoints', async () => {
    const r1 = await requestJson('GET', '/api/purchases');
    const r2 = await requestJson('GET', `/api/purchases/${PURCHASE_A1}`);
    const r3 = await requestJson('GET', `/api/purchases/${PURCHASE_A1}/lines`);
    const r4 = await requestJson('PUT', `/api/purchases/${PURCHASE_A1}`, undefined, {
      supplier_id: 'sup-1',
      branch_id: BRANCH_A1,
      lines: [{ product_id: 'prod-1', quantity: 1, unit_cost: 100 }],
    });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r3.status, 401);
    assert.equal(r4.status, 401);
  });

  it('rejects user lacking inventory permission with 403', async () => {
    const token = signToken(USERS['u-no-inv-perm']);
    const r1 = await requestJson('GET', `/api/purchases/${PURCHASE_A1}`, token);
    const r2 = await requestJson('GET', `/api/purchases/${PURCHASE_A1}/lines`, token);
    assert.equal(r1.status, 403);
    assert.equal(r2.status, 403);
  });

  it('GET /:id allows same-org Org Admin and same-branch SHOP_ADMIN, blocks foreign-branch & cross-org with 403, and returns 404 for unknown ID', async () => {
    const orgAAdmin = signToken(USERS['u-org-a-admin']);
    const orgBAdmin = signToken(USERS['u-org-b-admin']);
    const shopA1 = signToken(USERS['u-branch-a1-admin']);
    const shopA2 = signToken(USERS['u-branch-a2-admin']);

    // Allowed
    const okOrg = await requestJson('GET', `/api/purchases/${PURCHASE_A1}`, orgAAdmin);
    assert.equal(okOrg.status, 200);
    assert.equal(okOrg.body.id, PURCHASE_A1);

    const okBranch = await requestJson('GET', `/api/purchases/${PURCHASE_A1}`, shopA1);
    assert.equal(okBranch.status, 200);
    assert.equal(okBranch.body.id, PURCHASE_A1);

    // Forbidden: foreign branch (same org)
    executedSql = [];
    const denyBranch = await requestJson('GET', `/api/purchases/${PURCHASE_A1}`, shopA2);
    assert.equal(denyBranch.status, 403);
    assert.ok(!executedSql.some((s) => s.includes('FROM purchase_lines')), 'Must not fetch lines on 403');

    // Forbidden: cross-org purchase (Org A admin attempting to access Org B purchase)
    executedSql = [];
    const denyCrossOrg = await requestJson('GET', `/api/purchases/${PURCHASE_B1}`, orgAAdmin);
    assert.equal(denyCrossOrg.status, 403);
    assert.ok(!executedSql.some((s) => s.includes('FROM purchase_lines')), 'Must not fetch lines on cross-org 403');

    // Nonexistent
    const notFound = await requestJson('GET', `/api/purchases/${PURCHASE_MISSING}`, orgAAdmin);
    assert.equal(notFound.status, 404);
  });

  it('GET /:id/lines allows same-org Org Admin and same-branch SHOP_ADMIN, blocks foreign-branch & cross-org with 403, and returns 404 for unknown ID', async () => {
    const orgAAdmin = signToken(USERS['u-org-a-admin']);
    const orgBAdmin = signToken(USERS['u-org-b-admin']);
    const shopA1 = signToken(USERS['u-branch-a1-admin']);
    const shopA2 = signToken(USERS['u-branch-a2-admin']);

    const okOrg = await requestJson('GET', `/api/purchases/${PURCHASE_A1}/lines`, orgAAdmin);
    assert.equal(okOrg.status, 200);
    assert.equal(okOrg.body.length, 1);

    const okBranch = await requestJson('GET', `/api/purchases/${PURCHASE_A1}/lines`, shopA1);
    assert.equal(okBranch.status, 200);

    executedSql = [];
    const denyBranch = await requestJson('GET', `/api/purchases/${PURCHASE_A1}/lines`, shopA2);
    assert.equal(denyBranch.status, 403);
    assert.ok(!executedSql.some((s) => s.includes('FROM purchase_lines')));

    executedSql = [];
    const denyCrossOrg = await requestJson('GET', `/api/purchases/${PURCHASE_B1}/lines`, orgAAdmin);
    assert.equal(denyCrossOrg.status, 403);
    assert.ok(!executedSql.some((s) => s.includes('FROM purchase_lines')));

    const notFound = await requestJson('GET', `/api/purchases/${PURCHASE_MISSING}/lines`, orgAAdmin);
    assert.equal(notFound.status, 404);
  });

  it('GET / enforces organization filtering for Org Admin and branch locking for SHOP_ADMIN', async () => {
    const orgAAdmin = signToken(USERS['u-org-a-admin']);
    const shopA1 = signToken(USERS['u-branch-a1-admin']);

    // Org A Admin sees ONLY Org A purchases (PURCHASE_B1 in Org B is strictly excluded)
    const resOrgA = await requestJson('GET', '/api/purchases', orgAAdmin);
    assert.equal(resOrgA.status, 200);
    assert.deepEqual(
      resOrgA.body.map((p: any) => p.id).sort(),
      [PURCHASE_A1, PURCHASE_A2].sort()
    );

    // SHOP_ADMIN A1 requesting foreign branch A2 is locked to branch A1
    const resShopA1 = await requestJson('GET', `/api/purchases?branch_id=${BRANCH_A2}`, shopA1);
    assert.equal(resShopA1.status, 200);
    assert.deepEqual(
      resShopA1.body.map((p: any) => p.id),
      [PURCHASE_A1]
    );
  });

  it('PUT /:id blocks foreign-branch, cross-org, and nonexistent purchases BEFORE acquiring DB transaction client', async () => {
    const orgAAdmin = signToken(USERS['u-org-a-admin']);
    const shopA2 = signToken(USERS['u-branch-a2-admin']);

    connectCount = 0;
    const denyBranch = await requestJson('PUT', `/api/purchases/${PURCHASE_A1}`, shopA2, {
      supplier_id: 'sup-1',
      branch_id: BRANCH_A2,
      lines: [{ product_id: 'prod-1', quantity: 1, unit_cost: 5000 }],
    });
    assert.equal(denyBranch.status, 403);
    assert.equal(connectCount, 0, 'Unauthorized PUT must never start a DB transaction');

    // Cross-org: Org A Admin attempting to mutate Org B purchase
    const denyCrossOrg = await requestJson('PUT', `/api/purchases/${PURCHASE_B1}`, orgAAdmin, {
      supplier_id: 'sup-2',
      branch_id: BRANCH_A1,
      lines: [{ product_id: 'prod-1', quantity: 1, unit_cost: 5000 }],
    });
    assert.equal(denyCrossOrg.status, 403);
    assert.equal(connectCount, 0, 'Cross-org PUT must never start a DB transaction');

    const notFound = await requestJson('PUT', `/api/purchases/${PURCHASE_MISSING}`, orgAAdmin, {
      supplier_id: 'sup-1',
      branch_id: BRANCH_A1,
      lines: [{ product_id: 'prod-1', quantity: 1, unit_cost: 5000 }],
    });
    assert.equal(notFound.status, 404);
    assert.equal(connectCount, 0, 'Nonexistent PUT must never start a DB transaction');
  });

  it('PUT /:id rejects Org Admin branch reassignment to Branch A2 or foreign-org branch with 400 and zero DB transactions', async () => {
    const orgAAdmin = signToken(USERS['u-org-a-admin']);

    connectCount = 0;
    const reassignSameOrg = await requestJson('PUT', `/api/purchases/${PURCHASE_A1}`, orgAAdmin, {
      supplier_id: 'sup-1',
      branch_id: BRANCH_A2,
      lines: [{ product_id: 'prod-1', quantity: 1, unit_cost: 5000 }],
    });
    assert.equal(reassignSameOrg.status, 400);
    assert.equal(reassignSameOrg.body.error, 'Branch cannot be changed on an existing purchase draft');
    assert.equal(connectCount, 0, 'Branch reassignment must never start a DB transaction');

    const reassignForeignOrg = await requestJson('PUT', `/api/purchases/${PURCHASE_A1}`, orgAAdmin, {
      supplier_id: 'sup-1',
      branch_id: BRANCH_B1,
      lines: [{ product_id: 'prod-1', quantity: 1, unit_cost: 5000 }],
    });
    assert.equal(reassignForeignOrg.status, 400);
    assert.equal(reassignForeignOrg.body.error, 'Branch cannot be changed on an existing purchase draft');
    assert.equal(connectCount, 0, 'Cross-org branch reassignment must never start a DB transaction');
  });

  it('PUT /:id returns 403 (not 400) when foreign-branch SHOP_ADMIN submits empty lines: []', async () => {
    const shopA2 = signToken(USERS['u-branch-a2-admin']);

    connectCount = 0;
    const res = await requestJson('PUT', `/api/purchases/${PURCHASE_A1}`, shopA2, {
      supplier_id: 'sup-1',
      lines: [],
    });
    assert.equal(res.status, 403);
    assert.equal(connectCount, 0, 'Unauthorized PUT with empty lines must fail closed before DB transaction');
  });

  it('GET / fails closed (401 at auth middleware and 403 at route defense-in-depth) with no purchase data when non-org-admin has branch_id = null', async () => {
    // Layer 1: Full Express router (buildAuthMiddleware rejects branchless non-ADMIN with 401)
    const unassignedShopAdmin = signToken(USERS['u-unassigned-shop-admin']);
    executedSql = [];
    const res = await requestJson('GET', '/api/purchases', unassignedShopAdmin);
    assert.equal(res.status, 401);
    assert.ok(!Array.isArray(res.body), 'Must not return purchase list array on 401');
    assert.ok(!executedSql.some((s) => s.includes('FROM purchases p')), 'Must not query purchases table on 401');

    // Layer 2: Route-level defense-in-depth returns 403 when non-org-admin req.identity has branch_id = null
    const router = buildPurchaseRouter({
      async query() {
        throw new Error('Must not query purchases table when branch_id is null');
      },
    } as unknown as Pool);
    const getListLayer = router.stack.find(
      (layer: any) => layer.route && layer.route.path === '/' && layer.route.methods?.get
    );
    assert.ok(getListLayer?.route, 'GET / route layer must exist');
    const handler = getListLayer.route.stack[0].handle as (
      req: unknown,
      res: unknown,
      next: () => void
    ) => Promise<void>;

    let statusCode = 0;
    let payload: unknown = null;
    await handler(
      {
        identity: {
          user_id: 'u-unassigned-shop-admin',
          username: 'unassigned_shop',
          role: 'SHOP_ADMIN',
          organization_id: ORG_A,
          branch_id: null,
          access_profile: { allowed_pages: ['*'], allowed_actions: ['*'] },
        },
        query: {},
      },
      {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: unknown) {
          payload = body;
          return this;
        },
      },
      () => {}
    );
    assert.equal(statusCode, 403);
    assert.ok(!Array.isArray(payload), 'Must not return purchase list array on 403');
  });
});
