/**
 * Step 2: Cross-Branch Customer Payment History — Isolated DB-Free Regression Tests
 * Operation: NMM-ACCOUNTING-STEP-2-CROSS-BRANCH-CUSTOMER-PAYMENT-HISTORY-IMPLEMENTATION-001
 *
 * Strictly database-free: uses an in-memory stub Pool + real Express router
 * (createHistoryRouter) + real listHistoryItems + disposable RS256 JWT keys.
 * Zero PostgreSQL connections.
 *
 * Covers Scenarios A–G:
 *   A. Main Branch / Org Admin sees Alpha & Beta customer payments with attribution & no duplicates
 *   B. Alpha Branch Admin sees Alpha & Beta customer payments with original receiving branch
 *   C. Beta Branch Admin sees identical customer payments & attribution
 *   D. Operational history isolation — Alpha request excludes Beta sales & vice versa; non-customer-payment arms remain branch-scoped
 *   E. Authorization — missing auth rejected (401/403), missing branch for non-org-admin rejected (403)
 *   F. Organization isolation — foreign org customer payment excluded
 *   G. Statistics — userCounts.paymentsCount reflects shared customer payments while salesCount remains branch-scoped
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import { createHistoryRouter } from '../routes/history.routes.js';
import { listHistoryItems } from '../repositories/history.repo.js';
import { NIAZI_ORGANIZATION_ID } from '../auth.js';

const ORG_A = NIAZI_ORGANIZATION_ID;
const ORG_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BRANCH_ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const BRANCH_BETA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const BRANCH_FOREIGN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

interface StubHistoryRow {
  id: string;
  type: 'sale' | 'payment';
  referenceId: string;
  party_id: string;
  party_name: string;
  party_type: 'customer';
  amount: number;
  status: 'paid';
  source: 'pos' | 'manual';
  createdAt: string;
  created_by_id: string;
  created_by_name: string;
  product_summary: string | null;
  product_count: number;
  branch_id: string | null;
  branch_name: string | null;
  branch_code: string | null;
  organization_id: string | null;
}

const STUB_ROWS: StubHistoryRow[] = [
  {
    id: 'sale-alpha-1',
    type: 'sale',
    referenceId: 'ALPHA-0001',
    party_id: 'cust-1',
    party_name: 'Customer One',
    party_type: 'customer',
    amount: 1200,
    status: 'paid',
    source: 'pos',
    createdAt: '2026-12-10T10:00:00.000Z',
    created_by_id: 'u-alpha',
    created_by_name: 'Alpha Admin',
    product_summary: 'LCD',
    product_count: 1,
    branch_id: BRANCH_ALPHA,
    branch_name: 'Branch Alpha',
    branch_code: 'ALPHA',
    organization_id: ORG_A,
  },
  {
    id: 'sale-beta-1',
    type: 'sale',
    referenceId: 'BETA-0001',
    party_id: 'cust-1',
    party_name: 'Customer One',
    party_type: 'customer',
    amount: 900,
    status: 'paid',
    source: 'pos',
    createdAt: '2026-12-10T10:05:00.000Z',
    created_by_id: 'u-beta',
    created_by_name: 'Beta Admin',
    product_summary: 'Battery',
    product_count: 1,
    branch_id: BRANCH_BETA,
    branch_name: 'Branch Beta',
    branch_code: 'BETA',
    organization_id: ORG_A,
  },
  {
    id: 'pay-alpha-1',
    type: 'payment',
    referenceId: 'RCP-ALPHA-001',
    party_id: 'cust-1',
    party_name: 'Customer One',
    party_type: 'customer',
    amount: 300,
    status: 'paid',
    source: 'manual',
    createdAt: '2026-12-10T11:00:00.000Z',
    created_by_id: 'u-alpha',
    created_by_name: 'Alpha Admin',
    product_summary: null,
    product_count: 0,
    branch_id: BRANCH_ALPHA,
    branch_name: 'Branch Alpha',
    branch_code: 'ALPHA',
    organization_id: ORG_A,
  },
  {
    id: 'pay-beta-1',
    type: 'payment',
    referenceId: 'RCP-BETA-001',
    party_id: 'cust-1',
    party_name: 'Customer One',
    party_type: 'customer',
    amount: 200,
    status: 'paid',
    source: 'manual',
    createdAt: '2026-12-10T11:30:00.000Z',
    created_by_id: 'u-beta',
    created_by_name: 'Beta Admin',
    product_summary: null,
    product_count: 0,
    branch_id: BRANCH_BETA,
    branch_name: 'Branch Beta',
    branch_code: 'BETA',
    organization_id: ORG_A,
  },
  {
    id: 'pay-orgb-1',
    type: 'payment',
    referenceId: 'RCP-ORGB-001',
    party_id: 'cust-99',
    party_name: 'Foreign Org Customer',
    party_type: 'customer',
    amount: 500,
    status: 'paid',
    source: 'manual',
    createdAt: '2026-12-10T11:45:00.000Z',
    created_by_id: 'u-orgb',
    created_by_name: 'Org B Admin',
    product_summary: null,
    product_count: 0,
    branch_id: BRANCH_FOREIGN,
    branch_name: 'Foreign Branch',
    branch_code: 'FGN',
    organization_id: ORG_B,
  },
];

function createStubPool(): Pool {
  const usersById: Record<string, { role: string; branch_id: string | null }> = {
    'u-main': { role: 'ADMIN', branch_id: BRANCH_MAIN },
    'u-alpha': { role: 'SHOP_ADMIN', branch_id: BRANCH_ALPHA },
    'u-beta': { role: 'SHOP_ADMIN', branch_id: BRANCH_BETA },
    'u-nobranch': { role: 'SHOP_ADMIN', branch_id: null },
  };

  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM users') && sql.includes('WHERE')) {
        const uid = String(params[0]);
        const u = usersById[uid] ?? { role: 'SHOP_ADMIN', branch_id: BRANCH_ALPHA };
        return {
          rows: [{ id: uid, is_active: 1, status: 'ACTIVE', role: u.role, branch_id: u.branch_id, permissions: null }],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM customer_ledger_entries cle')) {
        // Parse active branch filter (from sales arm) and org filter (from customer payments arm)
        const hasSalesBranchFilter = sql.includes('s.branch_id = $');
        const salesBranchMatch = sql.match(/s\.branch_id = \$(\d+)/);
        const salesBranchVal = salesBranchMatch ? String(params[Number(salesBranchMatch[1]) - 1]) : null;

        const orgMatch = sql.match(/b\.organization_id = \$(\d+)/);
        const orgVal = orgMatch ? String(params[Number(orgMatch[1]) - 1]) : null;

        const filtered = STUB_ROWS.filter((r) => {
          if (r.type === 'sale') {
            return !hasSalesBranchFilter || r.branch_id === salesBranchVal;
          }
          // Customer payments: scoped by organization_id (not branch_id)
          if (orgVal) {
            return r.branch_id === null || r.organization_id === orgVal;
          }
          return true;
        });

        if (sql.includes('COUNT(*)::BIGINT AS total')) {
          return { rows: [{ total: String(filtered.length) }], rowCount: 1 };
        }

        if (sql.includes('GROUP BY created_by_id, created_by_name')) {
          const map = new Map<string, { id: string; name: string; sales: number; payments: number; total: number }>();
          for (const r of filtered) {
            const cur = map.get(r.created_by_id) ?? { id: r.created_by_id, name: r.created_by_name, sales: 0, payments: 0, total: 0 };
            if (r.type === 'sale') cur.sales++;
            if (r.type === 'payment') cur.payments++;
            cur.total++;
            map.set(r.created_by_id, cur);
          }
          return {
            rows: Array.from(map.values()).map((v) => ({
              created_by_id: v.id,
              created_by_name: v.name,
              sales_count: v.sales,
              vouchers_count: 0,
              returns_count: 0,
              purchases_count: 0,
              payments_count: v.payments,
              expenses_count: 0,
              total_count: v.total,
            })),
            rowCount: map.size,
          };
        }

        return { rows: filtered, rowCount: filtered.length };
      }

      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;
}

let server: http.Server;
let baseUrl = '';
let privateKeyPem = '';
let savedJwtPublicKey: string | undefined;
let savedJwtPrivateKey: string | undefined;

function signToken(claims: { userId: string; role: string; branchId?: string | null }): string {
  return jwt.sign(
    {
      sub: claims.userId,
      userId: claims.userId,
      role: claims.role,
      branchId: claims.branchId ?? undefined,
      branch_id: claims.branchId ?? undefined,
      type: 'access',
    },
    privateKeyPem,
    { algorithm: 'RS256', expiresIn: '15m' }
  );
}

before(async () => {
  savedJwtPublicKey = process.env.JWT_PUBLIC_KEY;
  savedJwtPrivateKey = process.env.JWT_PRIVATE_KEY;

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  privateKeyPem = privateKey;
  process.env.JWT_PUBLIC_KEY = publicKey;
  process.env.JWT_PRIVATE_KEY = privateKey;

  const app = express();
  app.use(express.json());
  app.use('/api/history', createHistoryRouter(createStubPool()));

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
  if (savedJwtPublicKey === undefined) delete process.env.JWT_PUBLIC_KEY;
  else process.env.JWT_PUBLIC_KEY = savedJwtPublicKey;
  if (savedJwtPrivateKey === undefined) delete process.env.JWT_PRIVATE_KEY;
  else process.env.JWT_PRIVATE_KEY = savedJwtPrivateKey;
});

async function fetchHistory(token?: string, query = '') {
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/api/history${query}`, { headers });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

test('Scenarios A, B, C, D, G: Main, Alpha, and Beta see shared customer payments with attribution while sales remain branch-scoped', async () => {
  const mainToken = signToken({ userId: 'u-main', role: 'ADMIN', branchId: BRANCH_MAIN });
  const alphaToken = signToken({ userId: 'u-alpha', role: 'SHOP_ADMIN', branchId: BRANCH_ALPHA });
  const betaToken = signToken({ userId: 'u-beta', role: 'SHOP_ADMIN', branchId: BRANCH_BETA });

  // Scenario A: Org Admin viewing Main Branch History sees Alpha & Beta customer payments
  const mainRes = await fetchHistory(mainToken, `?branch_id=${BRANCH_MAIN}`);
  assert.equal(mainRes.status, 200);
  const mainPayments = (mainRes.body['data'] as Array<Record<string, unknown>>).filter((r) => r['type'] === 'payment');
  assert.deepEqual(
    mainPayments.map((p) => p['id']),
    ['pay-alpha-1', 'pay-beta-1'],
    'Main Admin must see both Alpha and Beta customer payments without duplicates'
  );
  assert.equal(mainPayments[0]!['branchCode'], 'ALPHA');
  assert.equal(mainPayments[1]!['branchCode'], 'BETA');

  // Scenario B & D: Alpha Admin sees Alpha & Beta customer payments, but ONLY Alpha sales (no Beta sales)
  const alphaRes = await fetchHistory(alphaToken);
  assert.equal(alphaRes.status, 200);
  const alphaData = alphaRes.body['data'] as Array<Record<string, unknown>>;
  const alphaPayments = alphaData.filter((r) => r['type'] === 'payment');
  const alphaSales = alphaData.filter((r) => r['type'] === 'sale');
  assert.deepEqual(alphaPayments.map((p) => p['id']), ['pay-alpha-1', 'pay-beta-1']);
  assert.deepEqual(alphaSales.map((s) => s['id']), ['sale-alpha-1'], 'Alpha must NOT see Beta sales');

  // Scenario C & D: Beta Admin sees identical customer payments, but ONLY Beta sales (no Alpha sales)
  const betaRes = await fetchHistory(betaToken);
  assert.equal(betaRes.status, 200);
  const betaData = betaRes.body['data'] as Array<Record<string, unknown>>;
  const betaPayments = betaData.filter((r) => r['type'] === 'payment');
  const betaSales = betaData.filter((r) => r['type'] === 'sale');
  assert.deepEqual(betaPayments, alphaPayments, 'Beta customer payments & attribution must match Alpha');
  assert.deepEqual(betaSales.map((s) => s['id']), ['sale-beta-1'], 'Beta must NOT see Alpha sales');

  // Scenario G: userCounts.paymentsCount reflects shared payments while salesCount stays branch-scoped
  const alphaCounts = alphaRes.body['userCounts'] as Array<Record<string, unknown>>;
  const totalAlphaPaymentsCount = alphaCounts.reduce((acc, u) => acc + Number(u['paymentsCount']), 0);
  const totalAlphaSalesCount = alphaCounts.reduce((acc, u) => acc + Number(u['salesCount']), 0);
  assert.equal(totalAlphaPaymentsCount, 2, 'paymentsCount must count both Alpha and Beta customer payments');
  assert.equal(totalAlphaSalesCount, 1, 'salesCount must remain scoped to Alpha only');
});

test('Scenario E: Authorization — unauthenticated and branchless non-org-admin rejected', async () => {
  const unauthRes = await fetchHistory(undefined);
  assert.ok(unauthRes.status === 401 || unauthRes.status === 403);

  const noBranchToken = signToken({ userId: 'u-nobranch', role: 'SHOP_ADMIN', branchId: null });
  const noBranchRes = await fetchHistory(noBranchToken);
  assert.equal(noBranchRes.status, 403);
});

test('Scenario F: Organization isolation — foreign organization customer payment excluded', async () => {
  const orgAResult = await listHistoryItems(createStubPool(), {
    branch_id: BRANCH_ALPHA,
    organization_id: ORG_A,
  });
  const orgAPaymentIds = orgAResult.data.filter((r) => r.type === 'payment').map((r) => r.id);
  assert.ok(!orgAPaymentIds.includes('pay-orgb-1'), 'Org A must never see Org B customer payments');

  const orgBResult = await listHistoryItems(createStubPool(), {
    branch_id: BRANCH_FOREIGN,
    organization_id: ORG_B,
  });
  const orgBPaymentIds = orgBResult.data.filter((r) => r.type === 'payment').map((r) => r.id);
  assert.deepEqual(orgBPaymentIds, ['pay-orgb-1'], 'Org B must only see Org B customer payments');
});
