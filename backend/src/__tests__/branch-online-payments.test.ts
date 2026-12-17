/**
 * Stage CM-1 — Branch Online Payments Repository Unit Tests
 *
 * Mocked-pool unit tests verifying:
 *  - Record operation: validation, session ownership, PENDING status, zero ledger writes, idempotency
 *  - Listing operation: strict branch-safe SQL projection vs Admin projection, org/branch scoping
 *  - Reconciliation operation: dual FOR UPDATE locks, org/type/active validation, single TRANSFER_IN,
 *    duplicate conflict (409), and full rollback on ledger or update failure
 *
 * NOTE: These are mocked-pool unit tests. Real PostgreSQL row-lock concurrency and FK constraints
 * will be verified separately against the isolated test database in Stage CM-4.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';

import {
  recordBranchOnlinePayment,
  listBranchOnlinePayments,
  reconcileBranchOnlinePayment,
  BranchOnlinePaymentRepoError,
  TrustedBranchPaymentContext,
} from '../repositories/branch_online_payments.repo';

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const BRANCH_MAIN = 'branch-main';
const BRANCH_ALPHA = 'branch-alpha';
const SESSION_MAIN = 'session-main-1';
const USER_CASHIER = 'user-cashier-1';
const USER_ADMIN = 'user-admin-1';
const ACCT_EP = '11111111-1111-1111-1111-111111111111';
const ACCT_JC = '22222222-2222-2222-2222-222222222222';
const ACCT_OTHER_ORG = '33333333-3333-3333-3333-333333333333';
const ACCT_INACTIVE = '44444444-4444-4444-4444-444444444444';
const PAY_1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LEDGER_1 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const BASE_CTX: TrustedBranchPaymentContext = {
  organization_id: ORG_A,
  branch_id: BRANCH_MAIN,
  user_id: USER_CASHIER,
  cash_session_id: SESSION_MAIN,
};

function createMockDb(options?: {
  failLedgerInsert?: boolean;
  failPaymentUpdate?: boolean;
  simulateUniqueRace?: boolean;
}) {
  const executedSql: string[] = [];
  const ledgerEntries: Array<Record<string, unknown>> = [
    { id: 'ob-1', account_id: ACCT_EP, direction: 'IN', amount: 10000 },
  ];
  const sessions: Record<string, { id: string; branch_id: string; status: string; organization_id: string }> = {
    [SESSION_MAIN]: { id: SESSION_MAIN, branch_id: BRANCH_MAIN, status: 'OPEN', organization_id: ORG_A },
    'session-alpha': { id: 'session-alpha', branch_id: BRANCH_ALPHA, status: 'OPEN', organization_id: ORG_A },
    'session-org-b': { id: 'session-org-b', branch_id: 'branch-b', status: 'OPEN', organization_id: ORG_B },
    'session-closed': { id: 'session-closed', branch_id: BRANCH_MAIN, status: 'CLOSED', organization_id: ORG_A },
  };
  const accounts: Record<string, { id: string; organization_id: string; account_type: string; is_active: boolean }> = {
    [ACCT_EP]: { id: ACCT_EP, organization_id: ORG_A, account_type: 'EASYPAISA', is_active: true },
    [ACCT_JC]: { id: ACCT_JC, organization_id: ORG_A, account_type: 'JAZZCASH', is_active: true },
    [ACCT_OTHER_ORG]: { id: ACCT_OTHER_ORG, organization_id: ORG_B, account_type: 'EASYPAISA', is_active: true },
    [ACCT_INACTIVE]: { id: ACCT_INACTIVE, organization_id: ORG_A, account_type: 'EASYPAISA', is_active: false },
  };
  const payments: Array<Record<string, unknown>> = [];
  let committed = false;
  let rolledBack = false;
  let clientReleased = false;
  let raceTriggered = false;

  const queryFn = async (sqlText: string, params: unknown[] = []) => {
    const sql = sqlText.replace(/\s+/g, ' ').trim();
    executedSql.push(sql);

    if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
    if (sql === 'COMMIT') {
      committed = true;
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'ROLLBACK') {
      rolledBack = true;
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes('FROM cash_sessions cs')) {
      const s = sessions[String(params[0])];
      return { rows: s ? [s] : [], rowCount: s ? 1 : 0 };
    }

    if (sql.includes('FROM branch_online_payments') && sql.includes('idempotency_key = $2')) {
      const match = payments.find(
        (p) => p['organization_id'] === params[0] && p['idempotency_key'] === params[1]
      );
      return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO branch_online_payments')) {
      if (options?.simulateUniqueRace && !raceTriggered) {
        raceTriggered = true;
        payments.push({
          id: PAY_1,
          organization_id: params[0],
          branch_id: params[1],
          cash_session_id: params[2],
          recorded_by: params[3],
          payment_method: params[4],
          amount: params[5],
          reference_number: params[6],
          notes: params[7],
          idempotency_key: params[8],
          status: 'PENDING',
          reconciled_by: null,
          reconciled_at: null,
          reconciled_account_id: null,
          reconciled_ledger_entry_id: null,
          created_at: '2026-12-17T10:00:00Z',
          updated_at: '2026-12-17T10:00:00Z',
        });
        const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      const row = {
        id: PAY_1,
        organization_id: params[0],
        branch_id: params[1],
        cash_session_id: params[2],
        recorded_by: params[3],
        payment_method: params[4],
        amount: params[5],
        reference_number: params[6],
        notes: params[7],
        idempotency_key: params[8],
        status: 'PENDING',
        reconciled_by: null,
        reconciled_at: null,
        reconciled_account_id: null,
        reconciled_ledger_entry_id: null,
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
      };
      payments.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.includes('FROM branch_online_payments') && sql.includes('FOR UPDATE')) {
      const match = payments.find((p) => p['id'] === params[0]);
      return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
    }

    if (sql.includes('FROM business_accounts') && sql.includes('FOR UPDATE')) {
      const acct = accounts[String(params[0])];
      return { rows: acct ? [acct] : [], rowCount: acct ? 1 : 0 };
    }

    if (sql.includes('FROM account_ledger_entries') && sql.includes('SUM(')) {
      const bal = ledgerEntries
        .filter((e) => e['account_id'] === params[0])
        .reduce((acc, e) => acc + (e['direction'] === 'IN' ? Number(e['amount']) : -Number(e['amount'])), 0);
      return { rows: [{ balance: String(bal) }], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO account_ledger_entries')) {
      if (options?.failLedgerInsert) {
        throw new Error('Simulated ledger insert failure');
      }
      const entry = {
        id: LEDGER_1,
        organization_id: params[0],
        account_id: params[1],
        branch_id: params[2],
        entry_type: 'TRANSFER_IN',
        direction: 'IN',
        amount: params[3],
        balance_after: params[4],
      };
      ledgerEntries.push(entry);
      return { rows: [{ id: LEDGER_1 }], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE branch_online_payments')) {
      if (options?.failPaymentUpdate) {
        throw new Error('Simulated payment update failure');
      }
      const match = payments.find((p) => p['id'] === params[0] && p['status'] === 'PENDING');
      if (!match) return { rows: [], rowCount: 0 };
      match['status'] = 'RECONCILED';
      match['reconciled_by'] = params[1];
      match['reconciled_at'] = '2026-12-17T11:00:00Z';
      match['reconciled_account_id'] = params[2];
      match['reconciled_ledger_entry_id'] = params[3];
      return { rows: [match], rowCount: 1 };
    }

    if (sql.includes('FROM branch_online_payments') && sql.includes('ORDER BY created_at DESC')) {
      const orgId = params[0];
      const hasBranch = sql.includes('AND branch_id = $2');
      const filtered = payments.filter((p) => {
        if (p['organization_id'] !== orgId) return false;
        if (hasBranch && p['branch_id'] !== params[1]) return false;
        return true;
      });
      return { rows: filtered, rowCount: filtered.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const client = {
    query: queryFn,
    release: () => {
      clientReleased = true;
    },
  };

  const pool = {
    query: queryFn,
    connect: async () => client,
  } as unknown as Pool;

  return {
    pool,
    executedSql,
    payments,
    ledgerEntries,
    getState: () => ({ committed, rolledBack, clientReleased }),
  };
}

describe('Stage CM-1 — Branch Online Payments Repository', () => {
  it('records valid branch payment as PENDING with zero ledger writes', async () => {
    const db = createMockDb();
    const res = await recordBranchOnlinePayment(db.pool, BASE_CTX, {
      payment_method: 'EASYPAISA',
      amount: 6500,
      reference_number: 'EP-1001',
      notes: 'Main branch remittance',
    });

    assert.equal(res.status, 'PENDING');
    assert.equal(res.amount, 6500);
    assert.equal(res.branch_id, BRANCH_MAIN);
    assert.equal(db.ledgerEntries.length, 1); // Only initial opening balance
    assert.equal(db.getState().committed, true);
    assert.equal(db.getState().clientReleased, true);
  });

  it('rejects fractional, zero, negative amounts and unsupported methods', async () => {
    const db = createMockDb();
    await assert.rejects(
      () => recordBranchOnlinePayment(db.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: 100.5 }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 400
    );
    await assert.rejects(
      () => recordBranchOnlinePayment(db.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: 0 }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 400
    );
    await assert.rejects(
      () => recordBranchOnlinePayment(db.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: -500 }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 400
    );
    await assert.rejects(
      () =>
        recordBranchOnlinePayment(db.pool, BASE_CTX, {
          payment_method: 'CASH' as unknown as 'EASYPAISA',
          amount: 500,
        }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 400
    );
  });

  it('rejects cash session from another branch, another org, or closed session', async () => {
    const db = createMockDb();
    await assert.rejects(
      () =>
        recordBranchOnlinePayment(
          db.pool,
          { ...BASE_CTX, cash_session_id: 'session-alpha' },
          { payment_method: 'JAZZCASH', amount: 2000 }
        ),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 403
    );
    await assert.rejects(
      () =>
        recordBranchOnlinePayment(
          db.pool,
          { ...BASE_CTX, cash_session_id: 'session-org-b' },
          { payment_method: 'JAZZCASH', amount: 2000 }
        ),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 403
    );
    await assert.rejects(
      () =>
        recordBranchOnlinePayment(
          db.pool,
          { ...BASE_CTX, cash_session_id: 'session-closed' },
          { payment_method: 'JAZZCASH', amount: 2000 }
        ),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 409
    );
  });

  it('handles idempotency: same payload returns existing, different payload returns 409, and 23505 race resolves safely', async () => {
    const db = createMockDb();
    const first = await recordBranchOnlinePayment(db.pool, BASE_CTX, {
      payment_method: 'EASYPAISA',
      amount: 6500,
      idempotency_key: 'idem-1',
    });
    const replay = await recordBranchOnlinePayment(db.pool, BASE_CTX, {
      payment_method: 'EASYPAISA',
      amount: 6500,
      idempotency_key: 'idem-1',
    });
    assert.equal(replay.id, first.id);
    assert.equal(db.payments.length, 1);

    await assert.rejects(
      () =>
        recordBranchOnlinePayment(db.pool, BASE_CTX, {
          payment_method: 'EASYPAISA',
          amount: 9999,
          idempotency_key: 'idem-1',
        }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 409
    );

    const raceDb = createMockDb({ simulateUniqueRace: true });
    const raceRes = await recordBranchOnlinePayment(raceDb.pool, BASE_CTX, {
      payment_method: 'EASYPAISA',
      amount: 6500,
      idempotency_key: 'idem-race',
    });
    assert.equal(raceRes.id, PAY_1);
  });

  it('enforces strict branch-safe SQL projection without account/reconciliation fields', async () => {
    const db = createMockDb();
    await recordBranchOnlinePayment(db.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: 6500 });
    db.payments.push({
      id: 'other-branch-pay',
      organization_id: ORG_A,
      branch_id: BRANCH_ALPHA,
      cash_session_id: 'session-alpha',
      recorded_by: 'u2',
      payment_method: 'BANK_TRANSFER',
      amount: 65400,
      reference_number: null,
      notes: null,
      status: 'PENDING',
      created_at: '2026-12-17T10:05:00Z',
    });

    const branchList = await listBranchOnlinePayments(db.pool, {
      organization_id: ORG_A,
      branch_id: BRANCH_MAIN,
      scope: 'BRANCH',
    });
    assert.equal(branchList.length, 1);
    assert.equal(branchList[0].branch_id, BRANCH_MAIN);
    assert.equal('reconciled_account_id' in branchList[0], false);

    const lastSql = db.executedSql[db.executedSql.length - 1];
    assert.equal(lastSql.includes('business_accounts'), false);
    assert.equal(lastSql.includes('reconciled_account_id'), false);

    const adminList = await listBranchOnlinePayments(db.pool, {
      organization_id: ORG_A,
      scope: 'ADMIN',
    });
    assert.equal(adminList.length, 2);
  });

  it('reconciles PENDING payment atomically with dual FOR UPDATE locks and rejects duplicates/mismatches/cross-org', async () => {
    const db = createMockDb();
    await recordBranchOnlinePayment(db.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: 6500 });

    // Cross-org account rejected
    await assert.rejects(
      () =>
        reconcileBranchOnlinePayment(db.pool, {
          payment_id: PAY_1,
          target_account_id: ACCT_OTHER_ORG,
          organization_id: ORG_A,
          reconciled_by: USER_ADMIN,
        }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 403
    );

    // Account type mismatch rejected
    await assert.rejects(
      () =>
        reconcileBranchOnlinePayment(db.pool, {
          payment_id: PAY_1,
          target_account_id: ACCT_JC,
          organization_id: ORG_A,
          reconciled_by: USER_ADMIN,
        }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 400
    );

    // Inactive account rejected
    await assert.rejects(
      () =>
        reconcileBranchOnlinePayment(db.pool, {
          payment_id: PAY_1,
          target_account_id: ACCT_INACTIVE,
          organization_id: ORG_A,
          reconciled_by: USER_ADMIN,
        }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 409
    );

    // Valid reconciliation succeeds
    const rec = await reconcileBranchOnlinePayment(db.pool, {
      payment_id: PAY_1,
      target_account_id: ACCT_EP,
      organization_id: ORG_A,
      reconciled_by: USER_ADMIN,
    });
    assert.equal(rec.payment.status, 'RECONCILED');
    assert.equal(rec.payment.reconciled_account_id, ACCT_EP);
    assert.equal(rec.ledger_entry_id, LEDGER_1);
    assert.equal(rec.balance_after, 16500); // 10000 opening + 6500 TRANSFER_IN
    assert.equal(db.ledgerEntries.length, 2);

    // Verify lock ordering: payment FOR UPDATE before business_accounts FOR UPDATE
    const payLockIdx = db.executedSql.findIndex((s) => s.includes('FROM branch_online_payments') && s.includes('FOR UPDATE'));
    const acctLockIdx = db.executedSql.findIndex((s) => s.includes('FROM business_accounts') && s.includes('FOR UPDATE'));
    assert.ok(payLockIdx >= 0 && acctLockIdx > payLockIdx);

    // Second reconciliation returns 409 and adds zero ledger entries
    await assert.rejects(
      () =>
        reconcileBranchOnlinePayment(db.pool, {
          payment_id: PAY_1,
          target_account_id: ACCT_EP,
          organization_id: ORG_A,
          reconciled_by: USER_ADMIN,
        }),
      (e: unknown) => e instanceof BranchOnlinePaymentRepoError && e.statusCode === 409
    );
    assert.equal(db.ledgerEntries.length, 2);
  });

  it('rolls back entire transaction if ledger insert or payment update fails', async () => {
    const db1 = createMockDb({ failLedgerInsert: true });
    await recordBranchOnlinePayment(db1.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: 6500 });
    await assert.rejects(() =>
      reconcileBranchOnlinePayment(db1.pool, {
        payment_id: PAY_1,
        target_account_id: ACCT_EP,
        organization_id: ORG_A,
        reconciled_by: USER_ADMIN,
      })
    );
    assert.equal(db1.getState().rolledBack, true);
    assert.equal(db1.payments[0]['status'], 'PENDING');

    const db2 = createMockDb({ failPaymentUpdate: true });
    await recordBranchOnlinePayment(db2.pool, BASE_CTX, { payment_method: 'EASYPAISA', amount: 6500 });
    await assert.rejects(() =>
      reconcileBranchOnlinePayment(db2.pool, {
        payment_id: PAY_1,
        target_account_id: ACCT_EP,
        organization_id: ORG_A,
        reconciled_by: USER_ADMIN,
      })
    );
    assert.equal(db2.getState().rolledBack, true);
  });
});
