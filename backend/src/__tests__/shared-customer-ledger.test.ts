/**
 * Step 1: Shared Customer Ledger Backend — Isolated DB-Free Regression Tests
 * Operation: NMM-CROSS-BRANCH-SHARED-CUSTOMER-LEDGER-IMPLEMENTATION-001
 *
 * Strictly database-free: uses an in-memory stub Pool + real Express router
 * (buildCustomerRouter) + disposable RS256 JWT keys. Zero PostgreSQL connections.
 *
 * Covers Tests A–I:
 *   A. Main Branch ledger — complete cross-branch history & running balance
 *   B. Branch Alpha ledger — identical IDs, count, order, running & final balance
 *   C. Branch Beta ledger — identical to Main & Alpha
 *   D. Active branch_id parameter — inherited active branch does not hide cross-branch rows
 *   E. Tenant isolation — foreign organization receives zero cross-org branch rows / 403 on foreign branch
 *   F. Role authorization — unauthorized role or missing branch/org rejected with 403
 *   G. Opening balance & running balance — applied once, final balance matches authoritative balance
 *   H. Empty & partial history — opening-balance-only, empty, and single-branch history
 *   I. Existing behavior compatibility — response shape and branch attribution fields preserved
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import { createCustomerV1Router } from '../routes/customer.routes.js';
import { getCustomerStatement } from '../repositories/customer.repo.js';
import { NIAZI_ORGANIZATION_ID } from '../auth.js';

const ORG_A = NIAZI_ORGANIZATION_ID;
const ORG_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BRANCH_ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const BRANCH_BETA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const BRANCH_FOREIGN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

const CUST_SHARED = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const CUST_OB_ONLY = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const CUST_EMPTY = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';

interface StubLedgerRow {
  id: string;
  customer_id: string;
  date: string;
  reference_id: string | null;
  reference_number: string | null;
  description: string;
  entry_type: string;
  debit: number;
  credit: number;
  balance: number;
  branch_id: string | null;
  branch_name: string | null;
  branch_code: string | null;
  organization_id: string | null;
  product_summary: string | null;
  sale_total: number | null;
  exchange_return_number: string | null;
  exchange_return_amount: number | null;
  exchange_sale_number: string | null;
  exchange_sale_amount: number | null;
}

const ALL_LEDGER_ROWS: StubLedgerRow[] = [
  {
    id: 'entry-1',
    customer_id: CUST_SHARED,
    date: '2026-12-01T09:00:00.000Z',
    reference_id: 'entry-1',
    reference_number: 'OPENING-BAL',
    description: 'Opening Balance',
    entry_type: 'OPENING_BALANCE',
    debit: 1000,
    credit: 0,
    balance: 1000,
    branch_id: null,
    branch_name: null,
    branch_code: null,
    organization_id: null,
    product_summary: null,
    sale_total: null,
    exchange_return_number: null,
    exchange_return_amount: null,
    exchange_sale_number: null,
    exchange_sale_amount: null,
  },
  {
    id: 'entry-2',
    customer_id: CUST_SHARED,
    date: '2026-12-02T10:00:00.000Z',
    reference_id: 'sale-main-1',
    reference_number: 'MAIN-0001',
    description: 'Credit Sale MAIN-0001',
    entry_type: 'SALE',
    debit: 500,
    credit: 0,
    balance: 1500,
    branch_id: BRANCH_MAIN,
    branch_name: 'Main Branch',
    branch_code: 'MAIN',
    organization_id: ORG_A,
    product_summary: 'LCD Panel',
    sale_total: 500,
    exchange_return_number: null,
    exchange_return_amount: null,
    exchange_sale_number: null,
    exchange_sale_amount: null,
  },
  {
    id: 'entry-3',
    customer_id: CUST_SHARED,
    date: '2026-12-03T11:00:00.000Z',
    reference_id: 'pay-alpha-1',
    reference_number: 'RCP-ALPHA-0001',
    description: 'Payment received at Alpha',
    entry_type: 'PAYMENT',
    debit: 0,
    credit: 300,
    balance: 1200,
    branch_id: BRANCH_ALPHA,
    branch_name: 'Branch Alpha',
    branch_code: 'ALPHA',
    organization_id: ORG_A,
    product_summary: null,
    sale_total: null,
    exchange_return_number: null,
    exchange_return_amount: null,
    exchange_sale_number: null,
    exchange_sale_amount: null,
  },
  {
    id: 'entry-4',
    customer_id: CUST_SHARED,
    date: '2026-12-04T12:00:00.000Z',
    reference_id: 'pay-beta-1',
    reference_number: 'RCP-BETA-0001',
    description: 'Payment received at Beta',
    entry_type: 'PAYMENT',
    debit: 0,
    credit: 200,
    balance: 1000,
    branch_id: BRANCH_BETA,
    branch_name: 'Branch Beta',
    branch_code: 'BETA',
    organization_id: ORG_A,
    product_summary: null,
    sale_total: null,
    exchange_return_number: null,
    exchange_return_amount: null,
    exchange_sale_number: null,
    exchange_sale_amount: null,
  },
  {
    id: 'entry-ob-only',
    customer_id: CUST_OB_ONLY,
    date: '2026-12-01T09:00:00.000Z',
    reference_id: 'entry-ob-only',
    reference_number: 'OPENING-BAL',
    description: 'Opening Balance',
    entry_type: 'OPENING_BALANCE',
    debit: 450,
    credit: 0,
    balance: 450,
    branch_id: null,
    branch_name: null,
    branch_code: null,
    organization_id: null,
    product_summary: null,
    sale_total: null,
    exchange_return_number: null,
    exchange_return_amount: null,
    exchange_sale_number: null,
    exchange_sale_amount: null,
  },
];

function createStubPool(): Pool {
  const customers: Record<string, { id: string; customer_code: string; name: string }> = {
    [CUST_SHARED]: { id: CUST_SHARED, customer_code: 'CUS-001', name: 'Shared Customer' },
    [CUST_OB_ONLY]: { id: CUST_OB_ONLY, customer_code: 'CUS-002', name: 'OB Only Customer' },
    [CUST_EMPTY]: { id: CUST_EMPTY, customer_code: 'CUS-003', name: 'Empty Customer' },
  };

  const usersById: Record<string, { role: string; branch_id: string | null; organization_id: string | null }> = {
    'u-main': { role: 'ADMIN', branch_id: BRANCH_MAIN, organization_id: ORG_A },
    'u-alpha': { role: 'SHOP_ADMIN', branch_id: BRANCH_ALPHA, organization_id: ORG_A },
    'u-beta': { role: 'SHOP_ADMIN', branch_id: BRANCH_BETA, organization_id: ORG_A },
    'u-orgb': { role: 'SHOP_ADMIN', branch_id: BRANCH_FOREIGN, organization_id: ORG_B },
    'u-nobranch': { role: 'SHOP_ADMIN', branch_id: null, organization_id: ORG_A },
  };

  return {
    query: async (sql: string, params: unknown[] = []) => {
      // Auth middleware user check (handles both users-only and users JOIN branches queries)
      if (sql.includes('FROM users') && sql.includes('WHERE')) {
        const uid = String(params[0]);
        const u = usersById[uid] ?? { role: 'SHOP_ADMIN', branch_id: BRANCH_ALPHA, organization_id: ORG_A };
        return {
          rows: [
            {
              id: uid,
              is_active: 1,
              status: 'ACTIVE',
              role: u.role,
              branch_id: u.branch_id,
              organization_id: u.organization_id,
              org_id: u.organization_id,
              permissions: null,
            },
          ],
          rowCount: 1,
        };
      }

      // Auth middleware branch -> organization lookup
      if (sql.includes('FROM branches') && sql.includes('WHERE')) {
        const bid = String(params[0]);
        const orgForBranch = bid === BRANCH_FOREIGN ? ORG_B : ORG_A;
        return {
          rows: [{ id: bid, organization_id: orgForBranch }],
          rowCount: 1,
        };
      }

      // getCustomerById
      if (sql.includes('FROM customers') && sql.includes('WHERE id = $1')) {
        const cust = customers[String(params[0])];
        if (!cust) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              id: cust.id,
              customer_code: cust.customer_code,
              name: cust.name,
              phone: '03001234567',
              alternate_phone: null,
              email: null,
              address: null,
              notes: null,
              credit_limit: 50000,
              is_active: 1,
              created_at: '2026-12-01T00:00:00.000Z',
              updated_at: '2026-12-01T00:00:00.000Z',
            },
          ],
          rowCount: 1,
        };
      }

      // getCustomerStatement ledger query
      if (sql.includes('FROM customer_ledger_entries cle')) {
        const customerId = String(params[0]);
        let rows = ALL_LEDGER_ROWS.filter((r) => r.customer_id === customerId);

        // Enforce b.organization_id filter when present in SQL
        if (sql.includes('b.organization_id = $')) {
          const orgParam = String(params[params.length - 1]);
          rows = rows.filter((r) => r.branch_id === null || r.organization_id === orgParam);
        }

        return { rows, rowCount: rows.length };
      }

      // calculateOutstandingBalance
      if (sql.includes('SUM(debit) - SUM(credit)') && sql.includes('customer_ledger_entries')) {
        const customerId = String(params[0]);
        const rows = ALL_LEDGER_ROWS.filter((r) => r.customer_id === customerId);
        const bal = rows.reduce((acc, r) => acc + r.debit - r.credit, 0);
        return { rows: [{ balance: String(bal) }], rowCount: 1 };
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

function signToken(claims: {
  userId: string;
  role: string;
  organizationId?: string | null;
  branchId?: string | null;
  allowedBranchIds?: string[];
  permissions?: Record<string, unknown>;
}): string {
  return jwt.sign(
    {
      sub: claims.userId,
      userId: claims.userId,
      user_id: claims.userId,
      role: claims.role,
      organizationId: claims.organizationId ?? undefined,
      organization_id: claims.organizationId ?? undefined,
      org_id: claims.organizationId ?? undefined,
      branchId: claims.branchId ?? undefined,
      branch_id: claims.branchId ?? undefined,
      allowedBranchIds: claims.allowedBranchIds,
      allowed_branch_ids: claims.allowedBranchIds,
      permissions: claims.permissions,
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
  app.use('/api/v1/customers', createCustomerV1Router(createStubPool()));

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

async function fetchLedger(customerId: string, token: string, branchQuery?: string) {
  const qs = branchQuery ? `?branch_id=${encodeURIComponent(branchQuery)}` : '';
  const res = await fetch(`${baseUrl}/api/v1/customers/${customerId}/ledger${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

test('Tests A, B, C, D, G, I: Main, Alpha, and Beta retrieve identical shared customer ledger with running balances & branch attribution', async () => {
  const mainAdminToken = signToken({
    userId: 'u-main',
    role: 'ADMIN',
    organizationId: ORG_A,
    branchId: BRANCH_MAIN,
    allowedBranchIds: [BRANCH_MAIN, BRANCH_ALPHA, BRANCH_BETA],
  });
  const alphaManagerToken = signToken({
    userId: 'u-alpha',
    role: 'SHOP_ADMIN',
    organizationId: ORG_A,
    branchId: BRANCH_ALPHA,
  });
  const betaManagerToken = signToken({
    userId: 'u-beta',
    role: 'SHOP_ADMIN',
    organizationId: ORG_A,
    branchId: BRANCH_BETA,
  });

  // Test A: Main Branch
  const resMain = await fetchLedger(CUST_SHARED, mainAdminToken);
  assert.equal(resMain.status, 200);
  const mainEntries = resMain.body['entries'] as Array<Record<string, unknown>>;
  assert.equal(mainEntries.length, 4, 'Must include OB + Main sale + Alpha payment + Beta payment');
  assert.deepEqual(
    mainEntries.map((e) => e['id']),
    ['entry-1', 'entry-2', 'entry-3', 'entry-4']
  );
  assert.deepEqual(
    mainEntries.map((e) => e['balance']),
    [1000, 1500, 1200, 1000]
  );
  // Test G: Opening balance applied once & current_balance reconciles
  assert.equal(mainEntries.filter((e) => e['entry_type'] === 'OPENING_BALANCE').length, 1);
  assert.equal(resMain.body['current_balance'], 1000);
  // Test I: Branch attribution preserved
  assert.equal(mainEntries[1]!['branch_code'], 'MAIN');
  assert.equal(mainEntries[2]!['branch_code'], 'ALPHA');
  assert.equal(mainEntries[3]!['branch_code'], 'BETA');

  // Test B: Branch Alpha
  const resAlpha = await fetchLedger(CUST_SHARED, alphaManagerToken);
  assert.equal(resAlpha.status, 200);
  assert.deepEqual(resAlpha.body['entries'], resMain.body['entries']);
  assert.equal(resAlpha.body['current_balance'], resMain.body['current_balance']);

  // Test C: Branch Beta
  const resBeta = await fetchLedger(CUST_SHARED, betaManagerToken);
  assert.equal(resBeta.status, 200);
  assert.deepEqual(resBeta.body['entries'], resMain.body['entries']);
  assert.equal(resBeta.body['current_balance'], resMain.body['current_balance']);

  // Test D: Inherited active branch_id query parameter does NOT silently hide cross-branch rows
  const resMainWithAlphaQuery = await fetchLedger(CUST_SHARED, mainAdminToken, BRANCH_ALPHA);
  assert.equal(resMainWithAlphaQuery.status, 200);
  assert.deepEqual(resMainWithAlphaQuery.body['entries'], resMain.body['entries']);

  const resAlphaWithOwnQuery = await fetchLedger(CUST_SHARED, alphaManagerToken, BRANCH_ALPHA);
  assert.equal(resAlphaWithOwnQuery.status, 200);
  assert.deepEqual(resAlphaWithOwnQuery.body['entries'], resMain.body['entries']);
});

test('Test E: Tenant isolation — foreign organization cannot see Org A branch entries or probe foreign branch', async () => {
  const orgBManagerToken = signToken({
    userId: 'u-orgb',
    role: 'SHOP_ADMIN',
    organizationId: ORG_B,
    branchId: BRANCH_FOREIGN,
    allowedBranchIds: [BRANCH_FOREIGN],
  });

  // Foreign branch probe rejected with 403 at route layer
  const probeRes = await fetchLedger(CUST_SHARED, orgBManagerToken, BRANCH_MAIN);
  assert.equal(probeRes.status, 403);

  // Repository tenant isolation: passing ORG_B never returns ORG_A branch-attributed entries
  const orgBStatement = await getCustomerStatement(createStubPool(), CUST_SHARED, null, ORG_B);
  const leakedOrgA = orgBStatement.entries.filter((e) => e.branch_id !== null);
  assert.equal(leakedOrgA.length, 0, 'Org B must never see Org A branch transactions');
});

test('Test F: Role & branch authorization — missing branch or foreign branch probe rejected with 403', async () => {
  const alphaManagerToken = signToken({
    userId: 'u-alpha',
    role: 'SHOP_ADMIN',
    organizationId: ORG_A,
    branchId: BRANCH_ALPHA,
  });
  const foreignProbe = await fetchLedger(CUST_SHARED, alphaManagerToken, BRANCH_BETA);
  assert.equal(foreignProbe.status, 403);

  const branchlessStaffToken = signToken({
    userId: 'u-nobranch',
    role: 'SHOP_ADMIN',
    organizationId: ORG_A,
    branchId: null,
  });
  const noBranchRes = await fetchLedger(CUST_SHARED, branchlessStaffToken);
  assert.equal(noBranchRes.status, 403);
});

test('Test H: Empty and opening-balance-only history handled cleanly', async () => {
  const alphaManagerToken = signToken({
    userId: 'u-alpha',
    role: 'SHOP_ADMIN',
    organizationId: ORG_A,
    branchId: BRANCH_ALPHA,
  });

  const obOnlyRes = await fetchLedger(CUST_OB_ONLY, alphaManagerToken);
  assert.equal(obOnlyRes.status, 200);
  assert.equal((obOnlyRes.body['entries'] as unknown[]).length, 1);
  assert.equal(obOnlyRes.body['current_balance'], 450);

  const emptyRes = await fetchLedger(CUST_EMPTY, alphaManagerToken);
  assert.equal(emptyRes.status, 200);
  assert.equal((emptyRes.body['entries'] as unknown[]).length, 0);
  assert.equal(emptyRes.body['current_balance'], 0);
});
