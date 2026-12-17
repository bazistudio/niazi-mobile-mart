/**
 * Stage EXP-FIX-1 — Expense Financial Integration & Authorization Tests
 *
 * Exercises real Express router (`createExpenseRouter`) + `ExpenseService` + `ExpenseRepository`
 * with `buildAuthMiddleware` and mocked Pool.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';

import { issueToken } from '../services/jwt.service';
import { buildExpenseRouter } from '../routes/expense.routes';

const ORG_A = 'org-a-exp1';
const ORG_B = 'org-b-exp1';
const BRANCH_MAIN = 'branch-main-exp1';
const BRANCH_ALPHA = 'branch-alpha-exp1';
const CAT_1 = 'cat-exp-1';
const ACCT_OK = '11111111-1111-4111-8111-111111111111';
const ACCT_OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const ACCT_INACTIVE = '33333333-3333-4333-8333-333333333333';

interface MockUser {
  id: string;
  role: string;
  branch_id: string | null;
  organization_id: string;
}

const USERS: Record<string, MockUser> = {
  'u-admin': { id: 'u-admin', role: 'ADMIN', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-cashier': { id: 'u-cashier', role: 'CASHIER', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-salesman': { id: 'u-salesman', role: 'SALESMAN', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-staff': { id: 'u-staff', role: 'STAFF', branch_id: BRANCH_MAIN, organization_id: ORG_A },
  'u-nobranch': { id: 'u-nobranch', role: 'CASHIER', branch_id: null, organization_id: ORG_A },
};

describe('Stage EXP-FIX-1 — Expense Financial Integration & Authorization', () => {
  let server: http.Server;
  let baseUrl: string;
  let origPriv: string | undefined;
  let origPub: string | undefined;

  const cashMovements: Array<Record<string, unknown>> = [];
  const ledgerEntries: Array<Record<string, unknown>> = [];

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
              branch_organization_id: u.branch_id ? u.organization_id : null,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM expense_categories WHERE id = $1')) {
        return { rows: [{ id: CAT_1, name: 'Utility', is_active: 1 }], rowCount: 1 };
      }

      if (sql.includes('counters')) {
        return { rows: [{ value: 1 }], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO expenses')) {
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM cash_sessions WHERE branch_id = $1')) {
        return { rows: [{ id: 'sess-open-1' }], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO cash_movements')) {
        cashMovements.push({ direction: 'OUT', amount: params[3], branch_id: params[2] });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM business_accounts WHERE id = $1 FOR UPDATE')) {
        if (params[0] === ACCT_OK) return { rows: [{ id: ACCT_OK, organization_id: ORG_A, is_active: true }], rowCount: 1 };
        if (params[0] === ACCT_OTHER_ORG) return { rows: [{ id: ACCT_OTHER_ORG, organization_id: ORG_B, is_active: true }], rowCount: 1 };
        if (params[0] === ACCT_INACTIVE) return { rows: [{ id: ACCT_INACTIVE, organization_id: ORG_A, is_active: false }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM account_ledger_entries WHERE account_id = $1')) {
        return { rows: [{ balance: '20000' }], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO account_ledger_entries')) {
        ledgerEntries.push({
          organization_id: params[0],
          account_id: params[1],
          amount: params[3],
          balance_after: params[4],
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM expenses e')) {
        return {
          rows: [
            {
              id: params[0],
              expense_number: 'EXP-000001',
              category_id: CAT_1,
              category_name: 'Utility',
              branch_id: BRANCH_MAIN,
              amount: 500,
              quantity: 1,
              unit_price: 500,
              payment_method: 'CASH',
              description: 'Test',
              notes: null,
              expense_date: '2026-12-17',
              status: 'COMPLETED',
              performed_by: 'u-cashier',
              performed_by_name: 'Cashier',
              performed_by_role: 'CASHIER',
              created_at: '2026-12-17T10:00:00Z',
              updated_at: '2026-12-17T10:00:00Z',
              account_id: null,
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
    app.use('/api/expenses', buildExpenseRouter(mockPool));

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}/api/expenses`;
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
        allowed_pages: ['pos'],
        can_give_discount: false,
        can_edit_price: false,
        can_void_sale: false,
        can_view_profit: false,
      } as any,
    });
  }

  it('allows CASHIER, SALESMAN, and STAFF to create CASH expenses in own branch (cash_movements OUT only) and blocks cross-branch', async () => {
    cashMovements.length = 0;
    ledgerEntries.length = 0;

    for (const uid of ['u-cashier', 'u-salesman', 'u-staff']) {
      const r = await fetch(baseUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenFor(uid)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ category_id: CAT_1, amount: 500, payment_method: 'CASH', description: 'Tea' }),
      });
      assert.equal(r.status, 201, `Expected 201 for ${uid}`);
    }
    assert.equal(cashMovements.length, 3);
    assert.equal(ledgerEntries.length, 0);

    // Cross-branch blocked with 403
    const rCross = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-salesman')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ category_id: CAT_1, amount: 500, payment_method: 'CASH', branch_id: BRANCH_ALPHA }),
    });
    assert.equal(rCross.status, 403);
  });

  it('blocks non-ADMIN from digital expenses (403) and allows ADMIN digital expense with EXPENSE_PAYMENT OUT ledger entry only', async () => {
    cashMovements.length = 0;
    ledgerEntries.length = 0;

    // Non-ADMIN digital expense -> 403 even with account_id
    const rNonAdmin = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-cashier')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category_id: CAT_1,
        amount: 1500,
        payment_method: 'EASYPAISA',
        account_id: ACCT_OK,
      }),
    });
    assert.equal(rNonAdmin.status, 403);

    // ADMIN without account_id -> 400
    const rNoAcct = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ category_id: CAT_1, amount: 1500, payment_method: 'EASYPAISA' }),
    });
    assert.equal(rNoAcct.status, 400);

    // ADMIN with foreign-org account -> 403
    const rForeign = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category_id: CAT_1,
        amount: 1500,
        payment_method: 'EASYPAISA',
        account_id: ACCT_OTHER_ORG,
      }),
    });
    assert.equal(rForeign.status, 403);

    // ADMIN with inactive account -> 400
    const rInactive = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category_id: CAT_1,
        amount: 1500,
        payment_method: 'EASYPAISA',
        account_id: ACCT_INACTIVE,
      }),
    });
    assert.equal(rInactive.status, 400);

    // ADMIN with valid active account -> 201 + 1 EXPENSE_PAYMENT OUT ledger entry + 0 cash_movements
    const rOk = await fetch(baseUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFor('u-admin')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category_id: CAT_1,
        amount: 1500,
        payment_method: 'EASYPAISA',
        account_id: ACCT_OK,
        description: 'Internet Bill',
      }),
    });
    assert.equal(rOk.status, 201);
    assert.equal(ledgerEntries.length, 1);
    assert.equal(ledgerEntries[0]!['balance_after'], 18500); // 20000 - 1500
    assert.equal(cashMovements.length, 0);
  });
});
