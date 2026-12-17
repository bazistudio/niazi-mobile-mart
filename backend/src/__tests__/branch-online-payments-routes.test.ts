/**
 * Stage CM-2 — Branch Online Payments & Accounts Routes Security Tests
 *
 * Exercises real Express routers (`createCashRouter` + `buildAccountsRouter`) with
 * `buildAuthMiddleware` and disposable RSA-2048 JWT keys.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';

import { issueToken } from '../services/jwt.service';
import { createCashRouter } from '../routes/cash.routes';
import { buildAccountsRouter } from '../routes/accounts.routes';

const ORG_A = 'org-a-cm2';
const ORG_B = 'org-b-cm2';
const BRANCH_MAIN = 'branch-main-cm2';
const BRANCH_ALPHA = 'branch-alpha-cm2';
const SESSION_MAIN = 'session-main-cm2';
const PAY_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCT_UUID = '11111111-1111-4111-8111-111111111111';
const LEDGER_UUID = '22222222-2222-4222-8222-222222222222';

interface MockUser {
  id: string;
  role: string;
  branch_id: string | null;
  organization_id: string;
}

const USERS: Record<string, MockUser> = {
  'u-admin-a': { id: 'u-admin-a', role: 'ADMIN', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-admin-b': { id: 'u-admin-b', role: 'ADMIN', branch_id: 'branch-b-cm2', organization_id: ORG_B },
  'u-shop-a': { id: 'u-shop-a', role: 'SHOP_ADMIN', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-cashier-a': { id: 'u-cashier-a', role: 'CASHIER', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-salesman-a': { id: 'u-salesman-a', role: 'SALESMAN', branch_id: BRANCH_MAIN, organization_id: ORG_A },
};

describe('Stage CM-2 — Cash Online Payments & Accounts Route Security', () => {
  let server: http.Server;
  let baseUrl: string;
  let origPriv: string | undefined;
  let origPub: string | undefined;

  const capturedAccountOrgIds: string[] = [];
  let paymentStatus: 'PENDING' | 'RECONCILED' = 'PENDING';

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

      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }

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
              branch_organization_id: u.branch_id ? u.organization_id : null,
            },
          ],
          rowCount: 1,
        };
      }

      // cash_sessions ownership check
      if (sql.includes('FROM cash_sessions cs')) {
        return {
          rows: [{ id: SESSION_MAIN, branch_id: BRANCH_MAIN, status: 'OPEN', organization_id: ORG_A }],
          rowCount: 1,
        };
      }

      // INSERT branch_online_payments
      if (sql.startsWith('INSERT INTO branch_online_payments')) {
        return {
          rows: [
            {
              id: PAY_UUID,
              branch_id: params[1],
              cash_session_id: params[2],
              recorded_by: params[3],
              payment_method: params[4],
              amount: params[5],
              reference_number: params[6],
              notes: params[7],
              status: 'PENDING',
              created_at: '2026-12-17T10:00:00Z',
            },
          ],
          rowCount: 1,
        };
      }

      // SELECT branch_online_payments FOR UPDATE (reconcile)
      if (sql.includes('FROM branch_online_payments') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: PAY_UUID,
              organization_id: ORG_A,
              branch_id: BRANCH_MAIN,
              cash_session_id: SESSION_MAIN,
              recorded_by: 'u-cashier-a',
              payment_method: 'EASYPAISA',
              amount: 6500,
              reference_number: 'EP-1',
              notes: null,
              status: paymentStatus,
              reconciled_by: null,
              reconciled_at: null,
              reconciled_account_id: null,
              reconciled_ledger_entry_id: null,
              created_at: '2026-12-17T10:00:00Z',
              updated_at: '2026-12-17T10:00:00Z',
            },
          ],
          rowCount: 1,
        };
      }

      // SELECT business_accounts FOR UPDATE (reconcile)
      if (sql.includes('FROM business_accounts') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{ id: ACCT_UUID, organization_id: ORG_A, account_type: 'EASYPAISA', is_active: true }],
          rowCount: 1,
        };
      }

      // accounts.repo listAccounts (must precede SUM(account_ledger_entries) check because listAccounts has a SUM subquery)
      if (sql.includes('FROM business_accounts ba')) {
        capturedAccountOrgIds.push(String(params[0]));
        return { rows: [], rowCount: 0 };
      }

      // SUM account_ledger_entries
      if (sql.includes('FROM account_ledger_entries') && sql.includes('SUM(')) {
        return { rows: [{ balance: '10000' }], rowCount: 1 };
      }

      // INSERT account_ledger_entries
      if (sql.startsWith('INSERT INTO account_ledger_entries')) {
        return { rows: [{ id: LEDGER_UUID }], rowCount: 1 };
      }

      // UPDATE branch_online_payments
      if (sql.startsWith('UPDATE branch_online_payments')) {
        paymentStatus = 'RECONCILED';
        return {
          rows: [
            {
              id: PAY_UUID,
              organization_id: ORG_A,
              branch_id: BRANCH_MAIN,
              cash_session_id: SESSION_MAIN,
              recorded_by: 'u-cashier-a',
              payment_method: 'EASYPAISA',
              amount: 6500,
              reference_number: 'EP-1',
              notes: null,
              status: 'RECONCILED',
              reconciled_by: params[1],
              reconciled_at: '2026-12-17T11:00:00Z',
              reconciled_account_id: params[2],
              reconciled_ledger_entry_id: params[3],
              created_at: '2026-12-17T10:00:00Z',
              updated_at: '2026-12-17T11:00:00Z',
            },
          ],
          rowCount: 1,
        };
      }

      // LIST branch_online_payments
      if (sql.includes('FROM branch_online_payments') && sql.includes('ORDER BY created_at DESC')) {
        return {
          rows: [
            {
              id: PAY_UUID,
              organization_id: params[0],
              branch_id: BRANCH_MAIN,
              cash_session_id: SESSION_MAIN,
              recorded_by: 'u-cashier-a',
              payment_method: 'EASYPAISA',
              amount: 6500,
              reference_number: 'EP-1',
              notes: null,
              status: 'PENDING',
              created_at: '2026-12-17T10:00:00Z',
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
    app.use('/api/cash', createCashRouter(mockPool));
    app.use('/api/accounts', buildAccountsRouter(mockPool));

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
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
        allowed_pages: ['pos', 'cash'],
        can_give_discount: false,
        can_edit_price: false,
        can_void_sale: false,
        can_view_profit: false,
      } as any,
    });
  }

  it('rejects unauthenticated requests with 401', async () => {
    const r1 = await fetch(`${baseUrl}/api/cash/online-payments`);
    assert.equal(r1.status, 401);
    const r2 = await fetch(`${baseUrl}/api/cash/online-payments`, { method: 'POST' });
    assert.equal(r2.status, 401);
    const r3 = await fetch(`${baseUrl}/api/cash/online-payments/${PAY_UUID}/reconcile`, { method: 'POST' });
    assert.equal(r3.status, 401);
  });

  it('enforces branch isolation, cross-branch IDOR 403, and response secrecy on GET /online-payments', async () => {
    const cashierToken = tokenFor('u-cashier-a');

    // Own branch succeeds with branch-safe projection (zero account/reconciliation fields)
    const okRes = await fetch(`${baseUrl}/api/cash/online-payments`, {
      headers: { Authorization: `Bearer ${cashierToken}` },
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { payments: Array<Record<string, unknown>> };
    assert.equal(okBody.payments.length, 1);
    assert.equal('reconciled_account_id' in okBody.payments[0], false);
    assert.equal('account_number' in okBody.payments[0], false);

    // Cross-branch query param rejected with 403
    const idorRes = await fetch(`${baseUrl}/api/cash/online-payments?branch_id=${BRANCH_ALPHA}`, {
      headers: { Authorization: `Bearer ${cashierToken}` },
    });
    assert.equal(idorRes.status, 403);
  });

  it('enforces role policy, strict body validation, and PENDING creation on POST /online-payments', async () => {
    // SALESMAN rejected with 403
    const salesRes = await fetch(`${baseUrl}/api/cash/online-payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-salesman-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payment_method: 'EASYPAISA', amount: 1000, cash_session_id: SESSION_MAIN }),
    });
    assert.equal(salesRes.status, 403);

    // Client attempting to inject status=RECONCILED rejected with 400
    const injectRes = await fetch(`${baseUrl}/api/cash/online-payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-cashier-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payment_method: 'EASYPAISA',
        amount: 6500,
        cash_session_id: SESSION_MAIN,
        status: 'RECONCILED',
      }),
    });
    assert.equal(injectRes.status, 400);

    // Valid CASHIER record succeeds with 201 and PENDING
    const okRes = await fetch(`${baseUrl}/api/cash/online-payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-cashier-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payment_method: 'EASYPAISA', amount: 6500, cash_session_id: SESSION_MAIN }),
    });
    assert.equal(okRes.status, 201);
    const okBody = (await okRes.json()) as { payment: { status: string; branch_id: string } };
    assert.equal(okBody.payment.status, 'PENDING');
    assert.equal(okBody.payment.branch_id, BRANCH_MAIN);
  });

  it('restricts POST /reconcile to Org ADMIN only and returns 409 on duplicate reconciliation', async () => {
    // SHOP_ADMIN, CASHIER, SALESMAN all receive 403
    for (const uid of ['u-shop-a', 'u-cashier-a', 'u-salesman-a']) {
      const r = await fetch(`${baseUrl}/api/cash/online-payments/${PAY_UUID}/reconcile`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenFor(uid)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_id: ACCT_UUID }),
      });
      assert.equal(r.status, 403);
    }

    // Invalid UUID rejected with 400
    const badUuid = await fetch(`${baseUrl}/api/cash/online-payments/not-a-uuid/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: ACCT_UUID }),
    });
    assert.equal(badUuid.status, 400);

    // Org ADMIN reconciles successfully (200)
    paymentStatus = 'PENDING';
    const recOk = await fetch(`${baseUrl}/api/cash/online-payments/${PAY_UUID}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: ACCT_UUID }),
    });
    assert.equal(recOk.status, 200);

    // Second reconciliation returns 409 Conflict
    const recDup = await fetch(`${baseUrl}/api/cash/online-payments/${PAY_UUID}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin-a')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: ACCT_UUID }),
    });
    assert.equal(recDup.status, 409);
  });

  it('uses authenticated identity.organization_id in GET /api/accounts (no hardcoded NIAZI_ORGANIZATION_ID)', async () => {
    capturedAccountOrgIds.length = 0;

    // Non-admin still receives 403
    const nonAdmin = await fetch(`${baseUrl}/api/accounts`, {
      headers: { Authorization: `Bearer ${tokenFor('u-cashier-a')}` },
    });
    assert.equal(nonAdmin.status, 403);

    // Org B ADMIN queries Org B (not hardcoded Org A / Niazi)
    const orgBAdmin = await fetch(`${baseUrl}/api/accounts`, {
      headers: { Authorization: `Bearer ${tokenFor('u-admin-b')}` },
    });
    assert.equal(orgBAdmin.status, 200);
    assert.deepEqual(capturedAccountOrgIds, [ORG_B]);
  });
});
