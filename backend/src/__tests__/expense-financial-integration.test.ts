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
import { ExpenseRepo, ExpenseRepoError } from '../repositories/expense.repo';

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
              branch_organization_id: ORG_A,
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

  it('BE-FIX-2 (DEF-EXP-RT1-01): rejects explicit account_id (UUID, null, empty, or combined) on PUT /:id with 422 DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE and allows description-only update', async () => {
    const adminHeaders = { Authorization: `Bearer ${tokenFor('u-admin')}`, 'Content-Type': 'application/json' };
    for (const payload of [
      { account_id: ACCT_OK },
      { account_id: null },
      { account_id: '' },
      { account_id: ACCT_OK, description: 'Attempted combined update' },
    ]) {
      const r = await fetch(`${baseUrl}/exp-put-1`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 422, `Expected 422 for ${JSON.stringify(payload)}, got ${r.status}`);
      const body = (await r.json()) as { error?: string };
      assert.equal(body.error, 'DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE');
    }

    // Permitted description-only update without account_id still succeeds
    const rOk = await fetch(`${baseUrl}/exp-put-1`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ description: 'Permitted nonfinancial edit' }),
    });
    assert.equal(rOk.status, 200);
  });
});

describe('Stage EXP-FIX-2 — Digital Expense Cancellation & Edit Protection', () => {
  interface StoredExpense {
    id: string;
    expense_number: string;
    category_id: string;
    branch_id: string;
    branch_organization_id: string;
    amount: number;
    quantity: number | null;
    unit_price: number | null;
    payment_method: string;
    description: string | null;
    notes: string | null;
    expense_date: string;
    status: string;
    performed_by: string | null;
    account_id: string | null;
  }

  function createStatefulHarness(initialExpense: StoredExpense, initialLedgerBalance = 18500) {
    let expense: StoredExpense = { ...initialExpense };
    let pendingExpense: StoredExpense | null = null;
    const committedLedger: Array<Record<string, unknown>> = [
      {
        account_id: initialExpense.account_id,
        entry_type: 'EXPENSE_PAYMENT',
        direction: 'OUT',
        amount: initialExpense.amount,
        balance_after: initialLedgerBalance,
      },
    ];
    let pendingLedger: Array<Record<string, unknown>> = [];
    const committedCash: Array<Record<string, unknown>> = [];
    let pendingCash: Array<Record<string, unknown>> = [];
    const txEvents: string[] = [];
    let updateExecutions = 0;
    let failOnLedgerInsert = false;
    let failOnExpenseStatusUpdate = false;

    const query = async (sqlText: string, params: unknown[] = []) => {
      const sql = sqlText.replace(/\s+/g, ' ').trim();
      if (sql === 'BEGIN') {
        txEvents.push('BEGIN');
        pendingExpense = { ...expense };
        pendingLedger = [];
        pendingCash = [];
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'COMMIT') {
        txEvents.push('COMMIT');
        if (pendingExpense) expense = pendingExpense;
        committedLedger.push(...pendingLedger);
        committedCash.push(...pendingCash);
        pendingExpense = null;
        pendingLedger = [];
        pendingCash = [];
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'ROLLBACK') {
        txEvents.push('ROLLBACK');
        pendingExpense = null;
        pendingLedger = [];
        pendingCash = [];
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM expenses e') && sql.includes('WHERE e.id = $1')) {
        const cur = pendingExpense ?? expense;
        if (params[0] !== cur.id) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              ...cur,
              category_name: 'Utility',
              branch_name: 'Main Branch',
              performed_by_name: 'Admin',
              performed_by_role: 'ADMIN',
              created_at: '2026-12-17T10:00:00Z',
              updated_at: '2026-12-17T10:00:00Z',
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.startsWith("UPDATE expenses SET status = 'CANCELLED'")) {
        updateExecutions += 1;
        if (failOnExpenseStatusUpdate) throw new Error('Simulated status update failure');
        if (!pendingExpense || pendingExpense.status === 'CANCELLED') {
          return { rows: [], rowCount: 0 };
        }
        pendingExpense.status = 'CANCELLED';
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith('UPDATE expenses SET')) {
        updateExecutions += 1;
        if (pendingExpense) {
          if (sql.includes('description =')) pendingExpense.description = String(params[0]);
          if (sql.includes('amount =')) pendingExpense.amount = Number(params[0]);
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM cash_sessions WHERE branch_id = $1')) {
        return { rows: [{ id: 'sess-open-1' }], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO cash_movements')) {
        pendingCash.push({
          direction: sql.includes("'IN'") ? 'IN' : 'OUT',
          amount: params[3],
          branch_id: params[2],
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('FROM business_accounts WHERE id = $1 FOR UPDATE')) {
        if (params[0] === ACCT_OK) {
          return { rows: [{ id: ACCT_OK, organization_id: ORG_A, is_active: true }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM account_ledger_entries WHERE account_id = $1')) {
        return { rows: [{ balance: String(initialLedgerBalance) }], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO account_ledger_entries')) {
        if (failOnLedgerInsert) throw new Error('Simulated ledger insert failure');
        pendingLedger.push({
          organization_id: params[0],
          account_id: params[1],
          branch_id: params[2],
          entry_type: 'EXPENSE_PAYMENT',
          direction: sql.includes("'IN'") ? 'IN' : 'OUT',
          amount: params[3],
          balance_after: params[4],
          reference_type: sql.includes("'EXPENSE_CANCELLATION'") ? 'EXPENSE_CANCELLATION' : 'EXPENSE',
          reference_number: params[5],
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    };

    const client = { query, release: () => {} };
    const pool = { query, connect: async () => client } as unknown as Pool;
    return {
      repo: new ExpenseRepo(pool),
      getExpense: () => expense,
      committedLedger,
      committedCash,
      txEvents,
      getUpdateExecutions: () => updateExecutions,
      setFailOnLedgerInsert: (v: boolean) => { failOnLedgerInsert = v; },
      setFailOnExpenseStatusUpdate: (v: boolean) => { failOnExpenseStatusUpdate = v; },
    };
  }

  it('cancels a digital expense atomically with 1 compensating EXPENSE_PAYMENT IN entry, preserves original OUT, and blocks duplicate cancellation', async () => {
    const h = createStatefulHarness({
      id: 'exp-dig-1',
      expense_number: 'EXP-000101',
      category_id: CAT_1,
      branch_id: BRANCH_MAIN,
      branch_organization_id: ORG_A,
      amount: 1500,
      quantity: 1,
      unit_price: 1500,
      payment_method: 'EASYPAISA',
      description: 'Internet Bill',
      notes: null,
      expense_date: '2026-12-17',
      status: 'COMPLETED',
      performed_by: 'u-admin',
      account_id: ACCT_OK,
    }, 18500);

    const cancelled = await h.repo.cancelExpense('exp-dig-1', 'u-admin', ORG_A, 'Duplicate entry');
    assert.equal(cancelled.status, 'CANCELLED');
    assert.deepEqual(h.txEvents, ['BEGIN', 'COMMIT']);
    assert.equal(h.committedCash.length, 0);
    // Original OUT preserved + exactly 1 compensating IN added
    assert.equal(h.committedLedger.length, 2);
    assert.equal(h.committedLedger[0]!['direction'], 'OUT');
    assert.equal(h.committedLedger[1]!['direction'], 'IN');
    assert.equal(h.committedLedger[1]!['entry_type'], 'EXPENSE_PAYMENT');
    assert.equal(h.committedLedger[1]!['account_id'], ACCT_OK);
    assert.equal(h.committedLedger[1]!['amount'], 1500);
    assert.equal(h.committedLedger[1]!['balance_after'], 20000); // 18500 + 1500 restored

    // Repeated cancellation must fail with 409 ALREADY_CANCELLED and insert NO second reversal
    await assert.rejects(
      () => h.repo.cancelExpense('exp-dig-1', 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 409 && err.code === 'ALREADY_CANCELLED'
    );
    assert.equal(h.committedLedger.length, 2);
  });

  it('rolls back digital cancellation if ledger reversal insert fails or status update fails', async () => {
    const h1 = createStatefulHarness({
      id: 'exp-dig-rb1',
      expense_number: 'EXP-000102',
      category_id: CAT_1,
      branch_id: BRANCH_MAIN,
      branch_organization_id: ORG_A,
      amount: 1500,
      quantity: 1,
      unit_price: 1500,
      payment_method: 'BANK_TRANSFER',
      description: 'Rent',
      notes: null,
      expense_date: '2026-12-17',
      status: 'COMPLETED',
      performed_by: 'u-admin',
      account_id: ACCT_OK,
    }, 18500);
    h1.setFailOnLedgerInsert(true);

    await assert.rejects(() => h1.repo.cancelExpense('exp-dig-rb1', 'u-admin', ORG_A));
    assert.deepEqual(h1.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(h1.getExpense().status, 'COMPLETED');
    assert.equal(h1.committedLedger.length, 1);

    const h2 = createStatefulHarness({
      id: 'exp-dig-rb2',
      expense_number: 'EXP-000103',
      category_id: CAT_1,
      branch_id: BRANCH_MAIN,
      branch_organization_id: ORG_A,
      amount: 1500,
      quantity: 1,
      unit_price: 1500,
      payment_method: 'JAZZCASH',
      description: 'Bills',
      notes: null,
      expense_date: '2026-12-17',
      status: 'COMPLETED',
      performed_by: 'u-admin',
      account_id: ACCT_OK,
    }, 18500);
    h2.setFailOnExpenseStatusUpdate(true);

    await assert.rejects(() => h2.repo.cancelExpense('exp-dig-rb2', 'u-admin', ORG_A));
    assert.deepEqual(h2.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(h2.getExpense().status, 'COMPLETED');
    assert.equal(h2.committedLedger.length, 1);
  });

  it('preserves CASH cancellation regression (1 cash_movements IN, 0 account_ledger_entries, duplicate blocked)', async () => {
    const h = createStatefulHarness({
      id: 'exp-cash-1',
      expense_number: 'EXP-000104',
      category_id: CAT_1,
      branch_id: BRANCH_MAIN,
      branch_organization_id: ORG_A,
      amount: 500,
      quantity: 1,
      unit_price: 500,
      payment_method: 'CASH',
      description: 'Tea',
      notes: null,
      expense_date: '2026-12-17',
      status: 'COMPLETED',
      performed_by: 'u-cashier',
      account_id: null,
    }, 20000);

    const cancelled = await h.repo.cancelExpense('exp-cash-1', 'u-admin', ORG_A);
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(h.committedCash.length, 1);
    assert.equal(h.committedCash[0]!['direction'], 'IN');
    assert.equal(h.committedCash[0]!['amount'], 500);
    assert.equal(h.committedLedger.length, 1); // unchanged initial mock entry

    await assert.rejects(
      () => h.repo.cancelExpense('exp-cash-1', 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 409
    );
    assert.equal(h.committedCash.length, 1);
  });

  it('rejects digital financial edits and CASH<->digital transitions before any UPDATE, while allowing non-financial digital edits and CASH amount edits', async () => {
    const digitalBase: StoredExpense = {
      id: 'exp-dig-edit',
      expense_number: 'EXP-000105',
      category_id: CAT_1,
      branch_id: BRANCH_MAIN,
      branch_organization_id: ORG_A,
      amount: 2000,
      quantity: 1,
      unit_price: 2000,
      payment_method: 'BANK_TRANSFER',
      description: 'Original',
      notes: null,
      expense_date: '2026-12-17',
      status: 'COMPLETED',
      performed_by: 'u-admin',
      account_id: ACCT_OK,
    };

    // 1. Digital amount change -> 422, zero UPDATEs
    const hAmt = createStatefulHarness(digitalBase);
    await assert.rejects(
      () => hAmt.repo.updateExpense('exp-dig-edit', { amount: 2500, unit_price: 2500 }, 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 422 && err.code === 'DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE'
    );
    assert.equal(hAmt.getUpdateExecutions(), 0);

    // 2. Digital account_id change -> 422, zero UPDATEs
    const hAcct = createStatefulHarness(digitalBase);
    await assert.rejects(
      () => hAcct.repo.updateExpense('exp-dig-edit', { account_id: ACCT_OTHER_ORG } as any, 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 422 && err.code === 'DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE'
    );
    assert.equal(hAcct.getUpdateExecutions(), 0);

    // 3. Digital payment_method change (BANK_TRANSFER -> EASYPAISA) -> 422, zero UPDATEs
    const hMeth = createStatefulHarness(digitalBase);
    await assert.rejects(
      () => hMeth.repo.updateExpense('exp-dig-edit', { payment_method: 'EASYPAISA' }, 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 422 && err.code === 'DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE'
    );
    assert.equal(hMeth.getUpdateExecutions(), 0);

    // 4. Digital -> CASH transition -> 422, zero UPDATEs
    const hToCash = createStatefulHarness(digitalBase);
    await assert.rejects(
      () => hToCash.repo.updateExpense('exp-dig-edit', { payment_method: 'CASH' }, 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 422 && err.code === 'DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE'
    );
    assert.equal(hToCash.getUpdateExecutions(), 0);

    // 5. CASH -> Digital transition -> 422, zero UPDATEs
    const hToDig = createStatefulHarness({ ...digitalBase, id: 'exp-cash-edit', payment_method: 'CASH', account_id: null });
    await assert.rejects(
      () => hToDig.repo.updateExpense('exp-cash-edit', { payment_method: 'BANK_TRANSFER' }, 'u-admin', ORG_A),
      (err: unknown) => err instanceof ExpenseRepoError && err.statusCode === 422 && err.code === 'DIGITAL_EXPENSE_FINANCIAL_IMMUTABLE'
    );
    assert.equal(hToDig.getUpdateExecutions(), 0);

    // 6. Non-financial edit on digital expense (description only) -> allowed
    const hNonFin = createStatefulHarness(digitalBase);
    const updated = await hNonFin.repo.updateExpense('exp-dig-edit', { description: 'Updated note' }, 'u-admin', ORG_A);
    assert.equal(updated.description, 'Updated note');
    assert.equal(hNonFin.getUpdateExecutions(), 1);

    // 7. Existing valid CASH amount edit -> preserved
    const hCashAmt = createStatefulHarness({ ...digitalBase, id: 'exp-cash-amt', payment_method: 'CASH', account_id: null, amount: 500, unit_price: 500 });
    const updatedCash = await hCashAmt.repo.updateExpense('exp-cash-amt', { amount: 700, unit_price: 700 }, 'u-admin', ORG_A);
    assert.equal(updatedCash.amount, 700);
    assert.equal(hCashAmt.committedCash.length, 1);
  });
});
