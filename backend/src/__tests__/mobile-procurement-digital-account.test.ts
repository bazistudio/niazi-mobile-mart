/**
 * Stage 1E-1A Regression Tests: Mobile Digital Procurement Account Validation & Reference Linkage
 *
 * Uses transaction-aware mocked pg.Pool / PoolClient — zero real database writes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  MobileRepo,
  MobileRepoError,
  normalizeMobilePurchasePaymentMethod,
  type RegisterMobileDeviceInput,
} from '../repositories/mobile.repo';

const ORG_A = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const BRANCH_1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const BRANCH_2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const USER_1 = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const SUPPLIER_1 = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const SESSION_1 = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

const ACCT_BANK_ACTIVE = '00000001-0000-4000-8000-000000000001';
const ACCT_EP_ACTIVE = '00000002-0000-4000-8000-000000000002';
const ACCT_JC_ACTIVE = '00000003-0000-4000-8000-000000000003';
const ACCT_INACTIVE = '00000004-0000-4000-8000-000000000004';
const ACCT_OTHER_ORG = '00000005-0000-4000-8000-000000000005';
const ACCT_OTHER_BRANCH = '00000006-0000-4000-8000-000000000006';
const ACCT_BRANCH_1 = '00000007-0000-4000-8000-000000000007';
const ACCT_MISSING = '00000099-0000-4000-8000-000000000099';

interface MockAccount {
  id: string;
  organization_id: string;
  branch_id: string | null;
  account_type: string;
  is_active: boolean;
  opening_balance: number;
  last_balance?: number;
}

const DEFAULT_ACCOUNTS: Record<string, MockAccount> = {
  [ACCT_BANK_ACTIVE]: {
    id: ACCT_BANK_ACTIVE,
    organization_id: ORG_A,
    branch_id: null,
    account_type: 'BANK',
    is_active: true,
    opening_balance: 100000,
    last_balance: 100000,
  },
  [ACCT_EP_ACTIVE]: {
    id: ACCT_EP_ACTIVE,
    organization_id: ORG_A,
    branch_id: null,
    account_type: 'EASYPAISA',
    is_active: true,
    opening_balance: 50000,
    last_balance: 50000,
  },
  [ACCT_JC_ACTIVE]: {
    id: ACCT_JC_ACTIVE,
    organization_id: ORG_A,
    branch_id: null,
    account_type: 'JAZZCASH',
    is_active: true,
    opening_balance: 40000,
    last_balance: 40000,
  },
  [ACCT_INACTIVE]: {
    id: ACCT_INACTIVE,
    organization_id: ORG_A,
    branch_id: null,
    account_type: 'BANK',
    is_active: false,
    opening_balance: 10000,
  },
  [ACCT_OTHER_ORG]: {
    id: ACCT_OTHER_ORG,
    organization_id: ORG_B,
    branch_id: null,
    account_type: 'BANK',
    is_active: true,
    opening_balance: 10000,
  },
  [ACCT_OTHER_BRANCH]: {
    id: ACCT_OTHER_BRANCH,
    organization_id: ORG_A,
    branch_id: BRANCH_2,
    account_type: 'BANK',
    is_active: true,
    opening_balance: 10000,
  },
  [ACCT_BRANCH_1]: {
    id: ACCT_BRANCH_1,
    organization_id: ORG_A,
    branch_id: BRANCH_1,
    account_type: 'BANK',
    is_active: true,
    opening_balance: 80000,
    last_balance: 80000,
  },
};

interface RecordedInsert {
  table: string;
  sql: string;
  params: unknown[];
}

function createMockTxPool(opts?: {
  accounts?: Record<string, MockAccount>;
  hasOpenCashSession?: boolean;
  supplierBalance?: number;
}) {
  const accounts = opts?.accounts ?? DEFAULT_ACCOUNTS;
  const hasOpenCashSession = opts?.hasOpenCashSession ?? true;
  const supplierBalance = opts?.supplierBalance ?? 20000;

  const inserts: RecordedInsert[] = [];
  const txEvents: string[] = [];
  let released = false;

  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
        txEvents.push(s);
        return { rows: [], rowCount: 0 };
      }

      // Active IMEI check
      if (s.includes('FROM mobile_imei_identifiers mi')) {
        return { rows: [], rowCount: 0 };
      }

      // Branch row lock for serial/voucher number
      if (s.startsWith('SELECT id FROM branches WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ id: params[0] }], rowCount: 1 };
      }
      if (s.includes('AS next_no')) {
        return { rows: [{ next_no: '1001' }], rowCount: 1 };
      }

      // Supplier active check or lock
      if (s.startsWith('SELECT is_active FROM suppliers WHERE id = $1')) {
        return { rows: [{ is_active: 1 }], rowCount: 1 };
      }
      if (s.startsWith('SELECT id FROM suppliers WHERE id = $1 FOR UPDATE')) {
        return params[0] === SUPPLIER_1
          ? { rows: [{ id: SUPPLIER_1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      // Open cash session check
      if (s.includes('FROM cash_sessions WHERE branch_id = $1')) {
        return hasOpenCashSession
          ? { rows: [{ id: SESSION_1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      // Business account FOR UPDATE lookup
      if (s.includes('FROM business_accounts') && s.includes('FOR UPDATE')) {
        const acct = accounts[String(params[0])];
        return acct ? { rows: [acct], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      // Account ledger last balance
      if (s.includes('FROM account_ledger_entries') && s.includes('ORDER BY created_at DESC')) {
        const acct = accounts[String(params[0])];
        if (acct && acct.last_balance !== undefined) {
          return { rows: [{ balance_after: String(acct.last_balance) }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      // Supplier ledger last balance
      if (s.includes('FROM supplier_ledger_entries') && s.includes('ORDER BY created_at DESC')) {
        return { rows: [{ balance_after: String(supplierBalance) }], rowCount: 1 };
      }

      // Track INSERTs
      const insertMatch = /^INSERT INTO\s+([a-z_]+)/i.exec(s);
      if (insertMatch) {
        inserts.push({ table: insertMatch[1], sql: s, params });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
    release() {
      released = true;
    },
  };

  const pool = {
    async connect() {
      return client;
    },
  } as unknown as Pool;

  return {
    pool,
    inserts,
    txEvents,
    isReleased: () => released,
    insertsFor: (table: string) => inserts.filter((i) => i.table === table),
  };
}

function buildBaseInput(
  overrides: Partial<RegisterMobileDeviceInput> = {}
): RegisterMobileDeviceInput {
  return {
    organization_id: ORG_A,
    branch_id: BRANCH_1,
    created_by: USER_1,
    brand: 'Samsung',
    model: 'Galaxy S24',
    storage: '256GB',
    pta_status: 'PTA_APPROVED',
    condition: 'NEW',
    cost_price: 50000,
    expected_sale_price: 58000,
    supplier_id: SUPPLIER_1,
    imeis: [{ imei: '359999000111222', slot: 'IMEI1' }],
    inspection: {
      body_grade: 'PRISTINE',
      screen_condition: 'ORIGINAL',
    },
    ...overrides,
  };
}

describe('Stage 1E-1A: normalizeMobilePurchasePaymentMethod', () => {
  it('normalizes BANK to BANK_TRANSFER and preserves canonical methods', () => {
    assert.equal(normalizeMobilePurchasePaymentMethod('BANK'), 'BANK_TRANSFER');
    assert.equal(normalizeMobilePurchasePaymentMethod(' bank '), 'BANK_TRANSFER');
    assert.equal(normalizeMobilePurchasePaymentMethod('BANK_TRANSFER'), 'BANK_TRANSFER');
    assert.equal(normalizeMobilePurchasePaymentMethod('EASYPAISA'), 'EASYPAISA');
    assert.equal(normalizeMobilePurchasePaymentMethod('JAZZCASH'), 'JAZZCASH');
    assert.equal(normalizeMobilePurchasePaymentMethod('CASH'), 'CASH');
    assert.equal(normalizeMobilePurchasePaymentMethod('CREDIT'), 'CREDIT');
  });

  it('rejects unsupported methods with 400 MobileRepoError', () => {
    assert.throws(
      () => normalizeMobilePurchasePaymentMethod('CRYPTO'),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 400
    );
  });
});

describe('Stage 1E-1A: Digital Account Validation & Reference Linkage', () => {
  it('accepts valid BANK_TRANSFER account and posts PURCHASE_PAYMENT/OUT with deviceId reference_number', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    const deviceId = await repo.registerMobileDeviceTx(
      buildBaseInput({
        payments: [{ method: 'BANK_TRANSFER', amount: 50000, account_id: ACCT_BANK_ACTIVE }],
      })
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'COMMIT']);
    assert.equal(mock.isReleased(), true);
    assert.equal(mock.insertsFor('cash_movements').length, 0);
    assert.equal(mock.insertsFor('supplier_ledger_entries').length, 0);

    const ale = mock.insertsFor('account_ledger_entries');
    assert.equal(ale.length, 1);
    assert.ok(ale[0].sql.includes("'PURCHASE_PAYMENT', 'OUT'"));
    assert.ok(ale[0].sql.includes("'MOBILE_PURCHASE'"));
    // Params: [orgId, acc.id, branchId, amount, balanceAfter, deviceId, description, createdBy]
    assert.equal(ale[0].params[0], ORG_A);
    assert.equal(ale[0].params[1], ACCT_BANK_ACTIVE);
    assert.equal(ale[0].params[2], BRANCH_1);
    assert.equal(ale[0].params[3], 50000);
    assert.equal(ale[0].params[4], 50000); // 100000 - 50000
    assert.equal(ale[0].params[5], deviceId);
    assert.ok(String(ale[0].params[6]).includes('via BANK_TRANSFER'));
    assert.ok(String(ale[0].params[6]).includes(`[${deviceId}]`));
  });

  it('normalizes BANK alias to BANK_TRANSFER and validates BANK account type', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    const deviceId = await repo.registerMobileDeviceTx(
      buildBaseInput({
        payments: [{ method: 'BANK', amount: 30000, account_id: ACCT_BRANCH_1 }],
      })
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'COMMIT']);
    const ale = mock.insertsFor('account_ledger_entries');
    assert.equal(ale.length, 1);
    assert.equal(ale[0].params[1], ACCT_BRANCH_1);
    assert.equal(ale[0].params[3], 30000);
    assert.equal(ale[0].params[4], 50000); // 80000 - 30000
    assert.equal(ale[0].params[5], deviceId);
    assert.ok(String(ale[0].params[6]).includes('via BANK_TRANSFER'));
  });

  it('accepts valid EASYPAISA and JAZZCASH accounts with exact device reference linkage', async () => {
    const mockEp = createMockTxPool();
    const repoEp = new MobileRepo(mockEp.pool);
    const devEp = await repoEp.registerMobileDeviceTx(
      buildBaseInput({
        payments: [{ method: 'EASYPAISA', amount: 25000, account_id: ACCT_EP_ACTIVE }],
      })
    );
    const aleEp = mockEp.insertsFor('account_ledger_entries');
    assert.equal(aleEp.length, 1);
    assert.equal(aleEp[0].params[1], ACCT_EP_ACTIVE);
    assert.equal(aleEp[0].params[4], 25000); // 50000 - 25000
    assert.equal(aleEp[0].params[5], devEp);
    assert.ok(String(aleEp[0].params[6]).includes('via EASYPAISA'));

    const mockJc = createMockTxPool();
    const repoJc = new MobileRepo(mockJc.pool);
    const devJc = await repoJc.registerMobileDeviceTx(
      buildBaseInput({
        payments: [{ method: 'JAZZCASH', amount: 15000, account_id: ACCT_JC_ACTIVE }],
      })
    );
    const aleJc = mockJc.insertsFor('account_ledger_entries');
    assert.equal(aleJc.length, 1);
    assert.equal(aleJc[0].params[1], ACCT_JC_ACTIVE);
    assert.equal(aleJc[0].params[4], 25000); // 40000 - 15000
    assert.equal(aleJc[0].params[5], devJc);
    assert.ok(String(aleJc[0].params[6]).includes('via JAZZCASH'));
  });

  it('rejects inactive account (400) with ROLLBACK and zero financial posting', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    await assert.rejects(
      () =>
        repo.registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'BANK_TRANSFER', amount: 50000, account_id: ACCT_INACTIVE }],
          })
        ),
      (err: unknown) =>
        err instanceof MobileRepoError &&
        err.statusCode === 400 &&
        /inactive/i.test(err.message)
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(mock.insertsFor('account_ledger_entries').length, 0);
    assert.equal(mock.insertsFor('cash_movements').length, 0);
    assert.equal(mock.insertsFor('supplier_ledger_entries').length, 0);
  });

  it('rejects wrong account type (400) for both canonical and BANK alias methods', async () => {
    const mock1 = createMockTxPool();
    const repo1 = new MobileRepo(mock1.pool);
    await assert.rejects(
      () =>
        repo1.registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'EASYPAISA', amount: 20000, account_id: ACCT_BANK_ACTIVE }],
          })
        ),
      (err: unknown) =>
        err instanceof MobileRepoError &&
        err.statusCode === 400 &&
        /does not match payment method/i.test(err.message)
    );
    assert.deepEqual(mock1.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(mock1.insertsFor('account_ledger_entries').length, 0);

    const mock2 = createMockTxPool();
    const repo2 = new MobileRepo(mock2.pool);
    await assert.rejects(
      () =>
        repo2.registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'BANK', amount: 20000, account_id: ACCT_JC_ACTIVE }],
          })
        ),
      (err: unknown) =>
        err instanceof MobileRepoError &&
        err.statusCode === 400 &&
        /BANK_TRANSFER/.test(err.message)
    );
    assert.deepEqual(mock2.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(mock2.insertsFor('account_ledger_entries').length, 0);
  });

  it('rejects cross-organization account (403) with zero financial posting', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    await assert.rejects(
      () =>
        repo.registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'BANK_TRANSFER', amount: 50000, account_id: ACCT_OTHER_ORG }],
          })
        ),
      (err: unknown) =>
        err instanceof MobileRepoError &&
        err.statusCode === 403 &&
        /different organization/i.test(err.message)
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(mock.insertsFor('account_ledger_entries').length, 0);
  });

  it('rejects foreign-branch account (403) with zero financial posting', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    await assert.rejects(
      () =>
        repo.registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'BANK_TRANSFER', amount: 50000, account_id: ACCT_OTHER_BRANCH }],
          })
        ),
      (err: unknown) =>
        err instanceof MobileRepoError &&
        err.statusCode === 403 &&
        /different branch/i.test(err.message)
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'ROLLBACK']);
    assert.equal(mock.insertsFor('account_ledger_entries').length, 0);
  });

  it('rejects missing account_id (400), malformed UUID (400), and unknown account (404)', async () => {
    const mockMissingId = createMockTxPool();
    await assert.rejects(
      () =>
        new MobileRepo(mockMissingId.pool).registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'BANK', amount: 10000, account_id: null }],
          })
        ),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 400
    );

    const mockBadUuid = createMockTxPool();
    await assert.rejects(
      () =>
        new MobileRepo(mockBadUuid.pool).registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'EASYPAISA', amount: 10000, account_id: 'not-a-uuid' }],
          })
        ),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 400
    );

    const mockNotFound = createMockTxPool();
    await assert.rejects(
      () =>
        new MobileRepo(mockNotFound.pool).registerMobileDeviceTx(
          buildBaseInput({
            payments: [{ method: 'JAZZCASH', amount: 10000, account_id: ACCT_MISSING }],
          })
        ),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 404
    );
  });

  it('rejects invalid second split-payment leg BEFORE writing any cash or ledger rows', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    await assert.rejects(
      () =>
        repo.registerMobileDeviceTx(
          buildBaseInput({
            payments: [
              { method: 'CASH', amount: 20000 },
              { method: 'BANK', amount: 30000, account_id: ACCT_OTHER_BRANCH },
            ],
          })
        ),
      (err: unknown) => err instanceof MobileRepoError && err.statusCode === 403
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'ROLLBACK']);
    // Pre-write Pass 1 guarantees leg 1 (CASH) was never even inserted before leg 2 failed
    assert.equal(mock.insertsFor('cash_movements').length, 0);
    assert.equal(mock.insertsFor('account_ledger_entries').length, 0);
    assert.equal(mock.insertsFor('supplier_ledger_entries').length, 0);
  });

  it('posts split CASH + BANK + CREDIT atomically with zero duplicate posting and sequential same-account balances', async () => {
    const mock = createMockTxPool();
    const repo = new MobileRepo(mock.pool);

    const deviceId = await repo.registerMobileDeviceTx(
      buildBaseInput({
        cost_price: 50000,
        payments: [
          { method: 'CASH', amount: 10000 },
          { method: 'BANK', amount: 15000, account_id: ACCT_BANK_ACTIVE },
          { method: 'BANK_TRANSFER', amount: 5000, account_id: ACCT_BANK_ACTIVE },
          { method: 'CREDIT', amount: 20000 },
        ],
      })
    );

    assert.deepEqual(mock.txEvents, ['BEGIN', 'COMMIT']);

    const cash = mock.insertsFor('cash_movements');
    assert.equal(cash.length, 1);
    assert.ok(cash[0].sql.includes("'MOBILE_PURCHASE', 'OUT'"));
    assert.equal(cash[0].params[3], 10000);
    assert.equal(cash[0].params[4], deviceId);

    const ale = mock.insertsFor('account_ledger_entries');
    assert.equal(ale.length, 2);
    assert.equal(ale[0].params[3], 15000);
    assert.equal(ale[0].params[4], 85000); // 100000 - 15000
    assert.equal(ale[0].params[5], deviceId);
    assert.equal(ale[1].params[3], 5000);
    assert.equal(ale[1].params[4], 80000); // 85000 - 5000 (sequential in-tx running balance)
    assert.equal(ale[1].params[5], deviceId);

    const sup = mock.insertsFor('supplier_ledger_entries');
    assert.equal(sup.length, 1);
    assert.ok(sup[0].sql.includes("'PURCHASE'"));
    assert.equal(sup[0].params[2], deviceId);
    assert.equal(sup[0].params[4], 20000); // debit
    assert.equal(sup[0].params[5], 40000); // 20000 + 20000
  });
});
