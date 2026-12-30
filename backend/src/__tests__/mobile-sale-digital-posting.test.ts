/**
 * Stage 1D-1 (M-1) Regression Tests — Mobile POS Digital Account Posting
 *
 * Pure + mocked-pool tests (ZERO database writes).
 * Covers:
 *   1. CASH-only mobile sale (cash_movements posted, 0 account_ledger_entries, account_id = NULL)
 *   2. Individual digital methods: EASYPAISA, JAZZCASH, BANK_TRANSFER, BANK (including opening_balance fallback)
 *   3. Split CASH + Digital payment in one atomic transaction
 *   4. Multiple digital legs (different accounts + same account sequential balance_after)
 *   5. Allocation capping (posts only actual allocated amount, never excess tendered amount)
 *   6. Fail-closed validation (missing, empty, malformed UUID, unknown 404, inactive 400,
 *      cross-org 403, cross-branch 403, incompatible account_type 400)
 *   7. Transaction rollback on failure at account lookup, sale_payments insert,
 *      account_ledger_entries insert, or post-posting step
 *   8. Idempotency payload hash stability & accountId differentiation + CASH NULL normalization
 */

import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import {
  computeMobilePayloadHash,
  executeMobileSale,
  MobileSaleRepoError,
  normalizeMobileSalePaymentAccountId,
  normalizeMobileSalePaymentMethod,
} from '../repositories/mobile_sale.repo';

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000099';
const BRANCH_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_BRANCH_ID = '22222222-2222-4222-8222-222222222299';
const USER_ID = '11111111-1111-4111-8111-111111111111';

const ACCT_EASYPAISA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ACCT_JAZZCASH = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const ACCT_BANK = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const ACCT_UNKNOWN = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';

const IDENTITY = {
  userId: USER_ID,
  username: 'ali_cashier',
  role: 'CASHIER',
  organizationId: ORG_ID,
  branchId: BRANCH_ID,
};

interface MockAccount {
  id: string;
  organization_id: string;
  branch_id: string | null;
  account_type: string;
  is_active: boolean;
  opening_balance: number;
  last_balance?: number | null;
}

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

function createMobileSaleMockPool(opts: {
  accounts?: Record<string, MockAccount>;
  hasOpenCashSession?: boolean;
  failOnSql?: string;
} = {}): { pool: Pool; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const accounts = opts.accounts ?? {};
  const hasOpenCashSession = opts.hasOpenCashSession ?? true;

  const mockClient = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });

      if (opts.failOnSql && sql.includes(opts.failOnSql)) {
        throw new Error(`Simulated DB error on: ${opts.failOnSql}`);
      }

      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.includes('FROM mobile_devices')) {
        return {
          rows: [
            {
              id: 'dev-1',
              brand: 'Samsung',
              model: 'A55',
              color: 'Navy',
              storage: '256GB',
              status: 'IN_STOCK',
              cost_price: 70000,
              expected_sale_price: 80000,
              branch_id: BRANCH_ID,
              organization_id: ORG_ID,
            },
          ],
        };
      }
      if (sql.includes('FROM mobile_imei_identifiers')) {
        return { rows: [{ slot: 'IMEI1', imei: '354829104829104' }] };
      }
      if (sql.includes('SELECT code FROM branches')) {
        return { rows: [{ code: 'MAIN' }] };
      }
      if (sql.includes('INSERT INTO user_invoice_counters')) {
        return { rows: [{ seq_value: 101 }] };
      }
      if (sql.includes('FROM business_accounts')) {
        const acctId = String(params?.[0] ?? '');
        const found = accounts[acctId];
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('SELECT balance_after') && sql.includes('FROM account_ledger_entries')) {
        const acctId = String(params?.[0] ?? '');
        const found = accounts[acctId];
        if (found && found.last_balance !== undefined && found.last_balance !== null) {
          return { rows: [{ balance_after: String(found.last_balance) }] };
        }
        return { rows: [] };
      }
      if (sql.includes('FROM cash_sessions')) {
        return { rows: hasOpenCashSession ? [{ id: 'sess-open-1' }] : [] };
      }
      return { rows: [] };
    },
    release: () => {},
  };

  const pool = {
    connect: async () => mockClient as unknown as PoolClient,
    query: async () => ({ rows: [] }),
  } as unknown as Pool;

  return { pool, queries };
}

describe('Stage 1D-1 (M-1) — Mobile POS Digital Account Posting', () => {
  test('1. CASH-only sale posts cash_movements, zero account_ledger_entries, and NULL sale_payments.account_id', async () => {
    const { pool, queries } = createMobileSaleMockPool();

    const res = await executeMobileSale(
      pool,
      {
        items: [{ deviceId: 'dev-1', salePrice: 80000 }],
        // Even if caller erroneously passes accountId on CASH, it must normalize to NULL
        payments: [{ method: 'CASH', amount: 80000, accountId: ACCT_BANK }],
      },
      IDENTITY,
      false
    );

    assert.equal(res.paidAmount, 80000);
    const spInserts = queries.filter((q) => q.sql.includes('INSERT INTO sale_payments'));
    const cmInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    const aleInserts = queries.filter((q) => q.sql.includes('INSERT INTO account_ledger_entries'));

    assert.equal(spInserts.length, 1);
    assert.equal(spInserts[0]!.params?.[6], null, 'CASH sale_payments.account_id must be NULL');
    assert.equal(cmInserts.length, 1);
    assert.equal(aleInserts.length, 0, 'CASH-only sale must not write account_ledger_entries');
    assert.ok(queries.some((q) => q.sql === 'COMMIT'));
  });

  for (const tc of [
    { method: 'EASYPAISA' as const, persistedMethod: 'EASYPAISA', acctId: ACCT_EASYPAISA, acctType: 'EASYPAISA', opening: 5000, lastBal: null, expectedAfter: 85000 },
    { method: 'JAZZCASH' as const, persistedMethod: 'JAZZCASH', acctId: ACCT_JAZZCASH, acctType: 'JAZZCASH', opening: 3000, lastBal: 12000, expectedAfter: 92000 },
    { method: 'BANK_TRANSFER' as const, persistedMethod: 'BANK_TRANSFER', acctId: ACCT_BANK, acctType: 'BANK', opening: 50000, lastBal: null, expectedAfter: 130000 },
    { method: 'BANK' as const, persistedMethod: 'BANK_TRANSFER', acctId: ACCT_BANK, acctType: 'BANK', opening: 10000, lastBal: 25000, expectedAfter: 105000 },
  ]) {
    test(`2. Digital method ${tc.method} posts POS_INFLOW IN ledger entry, persists ${tc.persistedMethod} & account_id, and computes balance_after`, async () => {
      const { pool, queries } = createMobileSaleMockPool({
        hasOpenCashSession: false, // Digital-only does not require cash session
        accounts: {
          [tc.acctId]: {
            id: tc.acctId,
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
            account_type: tc.acctType,
            is_active: true,
            opening_balance: tc.opening,
            last_balance: tc.lastBal,
          },
        },
      });

      const res = await executeMobileSale(
        pool,
        {
          items: [{ deviceId: 'dev-1', salePrice: 80000 }],
          payments: [{ method: tc.method, amount: 80000, accountId: tc.acctId }],
        },
        IDENTITY,
        false
      );

      assert.equal(res.paidAmount, 80000);
      const spInserts = queries.filter((q) => q.sql.includes('INSERT INTO sale_payments'));
      const aleInserts = queries.filter((q) => q.sql.includes('INSERT INTO account_ledger_entries'));
      const cmInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));

      assert.equal(spInserts.length, 1);
      assert.equal(spInserts[0]!.params?.[3], tc.persistedMethod, `sale_payments.payment_method must persist as ${tc.persistedMethod}`);
      assert.equal(spInserts[0]!.params?.[6], tc.acctId);
      assert.equal(cmInserts.length, 0);
      assert.equal(aleInserts.length, 1);
      assert.ok(aleInserts[0]!.sql.includes("'POS_INFLOW', 'IN'"));
      assert.ok(aleInserts[0]!.sql.includes("'SALE_PAYMENT'"));
      assert.equal(aleInserts[0]!.params?.[0], ORG_ID);
      assert.equal(aleInserts[0]!.params?.[1], tc.acctId);
      assert.equal(aleInserts[0]!.params?.[2], BRANCH_ID);
      assert.equal(aleInserts[0]!.params?.[3], 80000);
      assert.equal(aleInserts[0]!.params?.[4], tc.expectedAfter);
      assert.equal(aleInserts[0]!.params?.[5], res.invoiceNumber);
      assert.ok(queries.some((q) => q.sql === 'COMMIT'));
    });
  }

  test('3. Split CASH + EASYPAISA posts both cash_movements and account_ledger_entries atomically', async () => {
    const { pool, queries } = createMobileSaleMockPool({
      accounts: {
        [ACCT_EASYPAISA]: {
          id: ACCT_EASYPAISA,
          organization_id: ORG_ID,
          branch_id: null, // org-wide shared account
          account_type: 'EASYPAISA',
          is_active: true,
          opening_balance: 1000,
          last_balance: 4000,
        },
      },
    });

    const res = await executeMobileSale(
      pool,
      {
        items: [{ deviceId: 'dev-1', salePrice: 80000 }],
        payments: [
          { method: 'CASH', amount: 30000 },
          { method: 'EASYPAISA', amount: 50000, account_id: ACCT_EASYPAISA }, // snake_case alias supported
        ],
      },
      IDENTITY,
      false
    );

    assert.equal(res.paidAmount, 80000);
    const spInserts = queries.filter((q) => q.sql.includes('INSERT INTO sale_payments'));
    const cmInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    const aleInserts = queries.filter((q) => q.sql.includes('INSERT INTO account_ledger_entries'));

    assert.equal(spInserts.length, 2);
    assert.equal(spInserts[0]!.params?.[6], null);
    assert.equal(spInserts[1]!.params?.[6], ACCT_EASYPAISA);
    assert.equal(cmInserts.length, 1);
    assert.equal(cmInserts[0]!.params?.[3], 30000);
    assert.equal(aleInserts.length, 1);
    assert.equal(aleInserts[0]!.params?.[3], 50000);
    assert.equal(aleInserts[0]!.params?.[4], 54000);
  });

  test('4. Multiple digital legs: different accounts AND same account sequential running balance', async () => {
    const { pool, queries } = createMobileSaleMockPool({
      hasOpenCashSession: false,
      accounts: {
        [ACCT_BANK]: {
          id: ACCT_BANK,
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          account_type: 'BANK',
          is_active: true,
          opening_balance: 10000,
          last_balance: null,
        },
        [ACCT_JAZZCASH]: {
          id: ACCT_JAZZCASH,
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          account_type: 'JAZZCASH',
          is_active: true,
          opening_balance: 2000,
          last_balance: 7000,
        },
      },
    });

    await executeMobileSale(
      pool,
      {
        items: [{ deviceId: 'dev-1', salePrice: 80000 }],
        payments: [
          { method: 'BANK_TRANSFER', amount: 25000, accountId: ACCT_BANK },
          { method: 'BANK', amount: 35000, accountId: ACCT_BANK },
          { method: 'JAZZCASH', amount: 20000, accountId: ACCT_JAZZCASH },
        ],
      },
      IDENTITY,
      false
    );

    const aleInserts = queries.filter((q) => q.sql.includes('INSERT INTO account_ledger_entries'));
    assert.equal(aleInserts.length, 3);
    // Leg 1 -> ACCT_BANK: opening 10000 + 25000 = 35000
    assert.equal(aleInserts[0]!.params?.[1], ACCT_BANK);
    assert.equal(aleInserts[0]!.params?.[3], 25000);
    assert.equal(aleInserts[0]!.params?.[4], 35000);
    // Leg 2 -> ACCT_BANK (sequential): 35000 + 35000 = 70000
    assert.equal(aleInserts[1]!.params?.[1], ACCT_BANK);
    assert.equal(aleInserts[1]!.params?.[3], 35000);
    assert.equal(aleInserts[1]!.params?.[4], 70000);
    // Leg 3 -> ACCT_JAZZCASH: last 7000 + 20000 = 27000
    assert.equal(aleInserts[2]!.params?.[1], ACCT_JAZZCASH);
    assert.equal(aleInserts[2]!.params?.[3], 20000);
    assert.equal(aleInserts[2]!.params?.[4], 27000);
  });

  test('5. Allocation capping: posts only actual allocated digital amount, not excess tendered amount', async () => {
    const { pool, queries } = createMobileSaleMockPool({
      accounts: {
        [ACCT_EASYPAISA]: {
          id: ACCT_EASYPAISA,
          organization_id: ORG_ID,
          branch_id: BRANCH_ID,
          account_type: 'EASYPAISA',
          is_active: true,
          opening_balance: 5000,
          last_balance: null,
        },
      },
    });

    // Device price = 80,000. Customer tenders 50,000 CASH + 40,000 EASYPAISA (10,000 excess).
    // Allocated to EASYPAISA is capped at 30,000.
    const res = await executeMobileSale(
      pool,
      {
        items: [{ deviceId: 'dev-1', salePrice: 80000 }],
        payments: [
          { method: 'CASH', amount: 50000 },
          { method: 'EASYPAISA', amount: 40000, accountId: ACCT_EASYPAISA },
        ],
      },
      IDENTITY,
      false
    );

    assert.equal(res.paidAmount, 80000);
    assert.equal(res.changeAmount, 10000);
    const aleInserts = queries.filter((q) => q.sql.includes('INSERT INTO account_ledger_entries'));
    assert.equal(aleInserts.length, 1);
    assert.equal(aleInserts[0]!.params?.[3], 30000, 'Must post capped allocated amount 30000, not 40000');
    assert.equal(aleInserts[0]!.params?.[4], 35000);
  });

  test('6. Fail-closed account validation rejects missing, empty, malformed, unknown, inactive, cross-org, cross-branch, and type-mismatch', async () => {
    const cases: Array<{
      label: string;
      method: 'EASYPAISA' | 'JAZZCASH' | 'BANK_TRANSFER' | 'BANK';
      accountId?: string | null;
      accounts?: Record<string, MockAccount>;
      expectedStatus: number;
    }> = [
      { label: 'missing accountId', method: 'JAZZCASH', accountId: undefined, expectedStatus: 400 },
      { label: 'empty accountId', method: 'EASYPAISA', accountId: '   ', expectedStatus: 400 },
      { label: 'malformed UUID', method: 'BANK_TRANSFER', accountId: 'not-a-uuid', expectedStatus: 400 },
      { label: 'unknown account', method: 'BANK', accountId: ACCT_UNKNOWN, accounts: {}, expectedStatus: 404 },
      {
        label: 'inactive account',
        method: 'JAZZCASH',
        accountId: ACCT_JAZZCASH,
        accounts: {
          [ACCT_JAZZCASH]: {
            id: ACCT_JAZZCASH,
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
            account_type: 'JAZZCASH',
            is_active: false,
            opening_balance: 0,
          },
        },
        expectedStatus: 400,
      },
      {
        label: 'cross-organization account',
        method: 'EASYPAISA',
        accountId: ACCT_EASYPAISA,
        accounts: {
          [ACCT_EASYPAISA]: {
            id: ACCT_EASYPAISA,
            organization_id: OTHER_ORG_ID,
            branch_id: BRANCH_ID,
            account_type: 'EASYPAISA',
            is_active: true,
            opening_balance: 0,
          },
        },
        expectedStatus: 403,
      },
      {
        label: 'cross-branch account',
        method: 'BANK_TRANSFER',
        accountId: ACCT_BANK,
        accounts: {
          [ACCT_BANK]: {
            id: ACCT_BANK,
            organization_id: ORG_ID,
            branch_id: OTHER_BRANCH_ID,
            account_type: 'BANK',
            is_active: true,
            opening_balance: 0,
          },
        },
        expectedStatus: 403,
      },
      {
        label: 'incompatible account_type',
        method: 'EASYPAISA',
        accountId: ACCT_BANK,
        accounts: {
          [ACCT_BANK]: {
            id: ACCT_BANK,
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
            account_type: 'BANK',
            is_active: true,
            opening_balance: 0,
          },
        },
        expectedStatus: 400,
      },
    ];

    for (const c of cases) {
      const { pool, queries } = createMobileSaleMockPool({ accounts: c.accounts });
      await assert.rejects(
        () =>
          executeMobileSale(
            pool,
            {
              items: [{ deviceId: 'dev-1', salePrice: 80000 }],
              payments: [{ method: c.method, amount: 80000, accountId: c.accountId }],
            },
            IDENTITY,
            false
          ),
        (err: unknown) => err instanceof MobileSaleRepoError && err.statusCode === c.expectedStatus,
        `Case '${c.label}' must throw MobileSaleRepoError(${c.expectedStatus})`
      );
      assert.ok(queries.some((q) => q.sql === 'ROLLBACK'), `Case '${c.label}' must ROLLBACK`);
      assert.ok(!queries.some((q) => q.sql === 'COMMIT'), `Case '${c.label}' must never COMMIT`);
    }
  });

  test('7. Transaction rollback on DB failure at account lookup, sale_payments, account_ledger_entries, or change log', async () => {
    const failurePoints = [
      'FROM business_accounts',
      'INSERT INTO sale_payments',
      'INSERT INTO account_ledger_entries',
      'INSERT INTO change_log',
    ];

    for (const failSql of failurePoints) {
      const { pool, queries } = createMobileSaleMockPool({
        failOnSql: failSql,
        accounts: {
          [ACCT_JAZZCASH]: {
            id: ACCT_JAZZCASH,
            organization_id: ORG_ID,
            branch_id: BRANCH_ID,
            account_type: 'JAZZCASH',
            is_active: true,
            opening_balance: 1000,
          },
        },
      });

      await assert.rejects(() =>
        executeMobileSale(
          pool,
          {
            items: [{ deviceId: 'dev-1', salePrice: 80000 }],
            payments: [{ method: 'JAZZCASH', amount: 80000, accountId: ACCT_JAZZCASH }],
          },
          IDENTITY,
          false
        )
      );

      assert.ok(queries.some((q) => q.sql === 'ROLLBACK'), `Failure at '${failSql}' must ROLLBACK`);
      assert.ok(!queries.some((q) => q.sql === 'COMMIT'), `Failure at '${failSql}' must never COMMIT`);
    }
  });

  test('8. Idempotency payload hash includes normalized accountId, canonicalizes BANK == BANK_TRANSFER, and normalizes CASH accountId to NULL', () => {
    assert.equal(normalizeMobileSalePaymentMethod('BANK'), 'BANK_TRANSFER');
    assert.equal(normalizeMobileSalePaymentMethod('bank'), 'BANK_TRANSFER');
    assert.equal(normalizeMobileSalePaymentMethod('BANK_TRANSFER'), 'BANK_TRANSFER');
    assert.equal(normalizeMobileSalePaymentMethod('CASH'), 'CASH');
    assert.equal(normalizeMobileSalePaymentAccountId({ method: 'CASH', accountId: ACCT_BANK }), null);
    assert.equal(normalizeMobileSalePaymentAccountId({ method: 'JAZZCASH', account_id: ` ${ACCT_JAZZCASH} ` }), ACCT_JAZZCASH);

    const baseDto = {
      items: [{ deviceId: 'dev-1', salePrice: 80000 }],
      payments: [{ method: 'JAZZCASH' as const, amount: 80000, accountId: ACCT_JAZZCASH }],
    };
    const sameViaSnakeCase = {
      items: [{ deviceId: 'dev-1', salePrice: 80000 }],
      payments: [{ method: 'JAZZCASH' as const, amount: 80000, account_id: ACCT_JAZZCASH }],
    };
    const diffAccountDto = {
      items: [{ deviceId: 'dev-1', salePrice: 80000 }],
      payments: [{ method: 'JAZZCASH' as const, amount: 80000, accountId: ACCT_EASYPAISA }],
    };
    const diffAmountDto = {
      items: [{ deviceId: 'dev-1', salePrice: 80000 }],
      payments: [{ method: 'JAZZCASH' as const, amount: 75000, accountId: ACCT_JAZZCASH }],
    };

    const h1 = computeMobilePayloadHash(baseDto, BRANCH_ID);
    const h2 = computeMobilePayloadHash(sameViaSnakeCase, BRANCH_ID);
    const h3 = computeMobilePayloadHash(diffAccountDto, BRANCH_ID);
    const h4 = computeMobilePayloadHash(diffAmountDto, BRANCH_ID);

    assert.equal(h1, h2, 'camelCase and snake_case account IDs must hash identically');
    assert.notEqual(h1, h3, 'Different target account IDs must produce different payload hashes');
    assert.notEqual(h1, h4, 'Different payment amounts must produce different payload hashes');

    // Canonical equivalence: BANK and BANK_TRANSFER must hash identically
    const bankHash = computeMobilePayloadHash(
      { items: [{ deviceId: 'dev-1', salePrice: 80000 }], payments: [{ method: 'BANK', amount: 80000, accountId: ACCT_BANK }] },
      BRANCH_ID
    );
    const bankTransferHash = computeMobilePayloadHash(
      { items: [{ deviceId: 'dev-1', salePrice: 80000 }], payments: [{ method: 'BANK_TRANSFER', amount: 80000, accountId: ACCT_BANK }] },
      BRANCH_ID
    );
    assert.equal(bankHash, bankTransferHash, 'BANK and BANK_TRANSFER must produce identical canonical payload hashes');

    const cash1 = computeMobilePayloadHash(
      { items: [{ deviceId: 'dev-1', salePrice: 80000 }], payments: [{ method: 'CASH', amount: 80000 }] },
      BRANCH_ID
    );
    const cash2 = computeMobilePayloadHash(
      { items: [{ deviceId: 'dev-1', salePrice: 80000 }], payments: [{ method: 'CASH', amount: 80000, accountId: ACCT_BANK }] },
      BRANCH_ID
    );
    assert.equal(cash1, cash2, 'CASH payments must normalize accountId to NULL consistently');
  });
});
