import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  updateOrReceivePurchaseDraft,
  PurchaseRepoError,
  type CompletePurchaseDto,
} from '../repositories/purchase.repo';

interface MockAccount {
  id: string;
  organization_id: string;
  branch_id: string | null;
  account_type: string;
  is_active: boolean;
  balance?: number;
}

function makeDraftPool(opts: {
  draftStatus?: 'DRAFT' | 'COMPLETED';
  invoiceStage?: 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY';
  branchOrgId?: string;
  account?: MockAccount | null;
  openCashSession?: boolean;
  failOnAccountLedgerInsert?: boolean;
} = {}) {
  const executed: Array<{ sql: string; params?: unknown[] }> = [];
  let committed = false;
  let rolledBack = false;
  const accountLedgerInserts: Array<{ params?: unknown[] }> = [];
  const cashMovementInserts: Array<{ params?: unknown[] }> = [];
  const supplierLedgerInserts: Array<{ sql: string; params?: unknown[] }> = [];
  let purchaseHeaderUpdate: unknown[] | undefined;

  const client = {
    query: async (sql: string, params?: unknown[]) => {
      executed.push({ sql, params });
      if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
      if (sql === 'COMMIT') {
        committed = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'ROLLBACK') {
        rolledBack = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM purchases WHERE id = $1 FOR UPDATE')) {
        return {
          rows: [
            {
              id: 'draft-1',
              purchase_number: 'PUR-000101',
              supplier_id: 'sup-1',
              branch_id: 'branch-1',
              status: opts.draftStatus ?? 'DRAFT',
              invoice_stage: opts.invoiceStage ?? 'DEMAND_DRAFT',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM suppliers WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ id: 'sup-1', name: 'Test Supplier' }], rowCount: 1 };
      }
      if (sql.includes('FROM products WHERE id = ANY')) {
        return { rows: [{ id: 'prod-1', name: 'Adapter', sku: 'SKU-1' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE purchases')) {
        purchaseHeaderUpdate = params;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT average_cost FROM products')) {
        return { rows: [{ average_cost: '1000' }], rowCount: 1 };
      }
      if (sql.includes('SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM stock')) {
        return { rows: [{ total_qty: '5' }], rowCount: 1 };
      }
      if (sql.includes('SELECT quantity FROM stock WHERE product_id')) {
        return { rows: [{ quantity: '15' }], rowCount: 1 };
      }
      if (sql.includes('FROM supplier_ledger_entries WHERE supplier_id')) {
        return { rows: [{ balance: '0' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO supplier_ledger_entries')) {
        supplierLedgerInserts.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT organization_id FROM branches WHERE id = $1')) {
        return { rows: [{ organization_id: opts.branchOrgId ?? 'org-1' }], rowCount: 1 };
      }
      if (sql.includes("FROM cash_sessions WHERE status = 'OPEN'")) {
        if (opts.openCashSession === false) return { rows: [], rowCount: 0 };
        return { rows: [{ id: 'sess-1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO cash_movements')) {
        cashMovementInserts.push({ params });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM business_accounts')) {
        if (!opts.account) return { rows: [], rowCount: 0 };
        return { rows: [opts.account], rowCount: 1 };
      }
      if (sql.includes('FROM account_ledger_entries WHERE account_id')) {
        return { rows: [{ balance: String(opts.account?.balance ?? 50000) }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO account_ledger_entries')) {
        if (opts.failOnAccountLedgerInsert) {
          throw new Error('simulated account ledger failure');
        }
        accountLedgerInserts.push({ params });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };

  const pool = { connect: async () => client } as any;
  return {
    pool,
    get committed() { return committed; },
    get rolledBack() { return rolledBack; },
    accountLedgerInserts,
    cashMovementInserts,
    supplierLedgerInserts,
    get purchaseHeaderUpdate() { return purchaseHeaderUpdate; },
  };
}

function baseDto(overrides: Partial<CompletePurchaseDto> = {}): CompletePurchaseDto {
  return {
    supplier_id: 'sup-1',
    branch_id: 'branch-1',
    invoice_stage: 'RECEIVED_INVENTORY',
    paid_amount: 10000,
    payment_method: 'CASH',
    account_id: null,
    lines: [{ product_id: 'prod-1', quantity: 10, unit_cost: 1000, discount: 0 }],
    ...overrides,
  };
}

describe('Stage 1B — Purchase Draft Digital Account Posting (P-1)', () => {
  it('preserves CASH draft receiving: creates cash OUT movement and zero account_ledger_entries', async () => {
    const ctx = makeDraftPool();
    const res = await updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'CASH', paid_amount: 10000 }), 'user-1');

    assert.equal(ctx.committed, true);
    assert.equal(ctx.cashMovementInserts.length, 1);
    assert.equal(ctx.accountLedgerInserts.length, 0);
    assert.equal(res.supplier_new_balance, 0);
  });

  for (const [method, acctType] of [
    ['BANK', 'BANK'],
    ['BANK_TRANSFER', 'BANK'],
    ['EASYPAISA', 'EASYPAISA'],
    ['JAZZCASH', 'JAZZCASH'],
  ] as const) {
    it(`posts atomic account_ledger_entries OUT for ${method} and persists payment_method + account_id`, async () => {
      const ctx = makeDraftPool({
        account: { id: `acct-${method}`, organization_id: 'org-1', branch_id: null, account_type: acctType, is_active: true, balance: 50000 },
      });
      const res = await updateOrReceivePurchaseDraft(
        ctx.pool,
        'draft-1',
        baseDto({ payment_method: method, account_id: `acct-${method}`, paid_amount: 10000 }),
        'user-1'
      );

      assert.equal(ctx.committed, true);
      assert.equal(ctx.cashMovementInserts.length, 0);
      assert.equal(ctx.accountLedgerInserts.length, 1);
      const aleParams = ctx.accountLedgerInserts[0].params!;
      assert.equal(aleParams[0], 'org-1');
      assert.equal(aleParams[1], `acct-${method}`);
      assert.equal(aleParams[2], 'branch-1');
      assert.equal(aleParams[3], 10000);
      assert.equal(aleParams[4], 40000); // 50000 - 10000 OUT
      // Persisted on purchases header
      assert.equal(ctx.purchaseHeaderUpdate?.[9], method);
      assert.equal(ctx.purchaseHeaderUpdate?.[10], `acct-${method}`);
      assert.equal(res.supplier_new_balance, 0);
    });
  }

  it('rejects missing account_id for digital payment and rolls back', async () => {
    const ctx = makeDraftPool();
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'EASYPAISA', account_id: null }), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 400
    );
    assert.equal(ctx.rolledBack, true);
    assert.equal(ctx.committed, false);
  });

  it('rejects unknown account_id with 404 and rolls back', async () => {
    const ctx = makeDraftPool({ account: null });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'BANK', account_id: 'missing-acct' }), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 404
    );
    assert.equal(ctx.rolledBack, true);
  });

  it('rejects inactive business account with 400 and rolls back', async () => {
    const ctx = makeDraftPool({
      account: { id: 'acct-1', organization_id: 'org-1', branch_id: null, account_type: 'BANK', is_active: false },
    });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'BANK', account_id: 'acct-1' }), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 400
    );
    assert.equal(ctx.rolledBack, true);
  });

  it('rejects cross-organization account with 403 and rolls back', async () => {
    const ctx = makeDraftPool({
      branchOrgId: 'org-1',
      account: { id: 'acct-1', organization_id: 'org-OTHER', branch_id: null, account_type: 'BANK', is_active: true },
    });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'BANK', account_id: 'acct-1' }), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 403
    );
    assert.equal(ctx.rolledBack, true);
  });

  it('rejects account scoped to a different branch with 403 and rolls back', async () => {
    const ctx = makeDraftPool({
      account: { id: 'acct-1', organization_id: 'org-1', branch_id: 'branch-OTHER', account_type: 'JAZZCASH', is_active: true },
    });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'JAZZCASH', account_id: 'acct-1' }), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 403
    );
    assert.equal(ctx.rolledBack, true);
  });

  it('rejects payment method / account_type mismatch with 400 and rolls back', async () => {
    const ctx = makeDraftPool({
      account: { id: 'acct-1', organization_id: 'org-1', branch_id: null, account_type: 'BANK', is_active: true },
    });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'EASYPAISA', account_id: 'acct-1' }), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 400
    );
    assert.equal(ctx.rolledBack, true);
  });

  it('posts only actual paid amount for partial payment and computes exact remaining supplier payable', async () => {
    const ctx = makeDraftPool({
      account: { id: 'acct-ep', organization_id: 'org-1', branch_id: null, account_type: 'EASYPAISA', is_active: true, balance: 20000 },
    });
    // Total Rs 12,000, paid Rs 3,200 via EASYPAISA -> supplier payable = Rs 8,800
    const res = await updateOrReceivePurchaseDraft(
      ctx.pool,
      'draft-1',
      baseDto({
        payment_method: 'EASYPAISA',
        account_id: 'acct-ep',
        paid_amount: 3200,
        lines: [{ product_id: 'prod-1', quantity: 12, unit_cost: 1000, discount: 0 }],
      }),
      'user-1'
    );

    assert.equal(ctx.committed, true);
    assert.equal(res.total_amount, 12000);
    assert.equal(res.paid_amount, 3200);
    assert.equal(res.credit_amount, 8800);
    assert.equal(res.supplier_new_balance, 8800);
    assert.equal(ctx.accountLedgerInserts.length, 1);
    assert.equal(ctx.accountLedgerInserts[0].params?.[3], 3200);
    assert.equal(ctx.accountLedgerInserts[0].params?.[4], 16800);
  });

  it('creates zero cash or account_ledger_entries for credit purchase (paid_amount = 0)', async () => {
    const ctx = makeDraftPool();
    const res = await updateOrReceivePurchaseDraft(
      ctx.pool,
      'draft-1',
      baseDto({ payment_method: 'BANK_TRANSFER', account_id: null, paid_amount: 0 }),
      'user-1'
    );

    assert.equal(ctx.committed, true);
    assert.equal(ctx.cashMovementInserts.length, 0);
    assert.equal(ctx.accountLedgerInserts.length, 0);
    assert.equal(res.supplier_new_balance, 10000);
  });

  it('rolls back entire transaction when account_ledger_entries insert fails', async () => {
    const ctx = makeDraftPool({
      account: { id: 'acct-1', organization_id: 'org-1', branch_id: null, account_type: 'BANK', is_active: true },
      failOnAccountLedgerInsert: true,
    });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto({ payment_method: 'BANK', account_id: 'acct-1' }), 'user-1'),
      /simulated account ledger failure/
    );
    assert.equal(ctx.rolledBack, true);
    assert.equal(ctx.committed, false);
  });

  it('rejects duplicate receiving of an already COMPLETED draft with 409 (prevents double-posting)', async () => {
    const ctx = makeDraftPool({ draftStatus: 'COMPLETED', invoiceStage: 'RECEIVED_INVENTORY' });
    await assert.rejects(
      () => updateOrReceivePurchaseDraft(ctx.pool, 'draft-1', baseDto(), 'user-1'),
      (e: unknown) => e instanceof PurchaseRepoError && e.statusCode === 409
    );
    assert.equal(ctx.rolledBack, true);
    assert.equal(ctx.accountLedgerInserts.length, 0);
    assert.equal(ctx.cashMovementInserts.length, 0);
  });
});
