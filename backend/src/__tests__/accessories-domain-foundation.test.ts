/**
 * Patch 1 — Stage 3A: Accessories Shared-Backend Foundation Unit Tests
 * Zero DB connection required (mocked Pool/PoolClient).
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  STARTER_ACCESSORY_CATEGORIES,
  LEGACY_UNVERIFIED_LABEL,
  slugifyCategoryName,
  validateAccessoryCategoryAssignment,
  getAccessoriesAnalytics,
  AccessoriesRepoError,
} from '../repositories/accessories.repo';
import { listProducts } from '../repositories/product.repo';
import { BranchService, BranchServiceError } from '../services/branch.service';
import { completeSaleTx, SaleRepoError } from '../repositories/sale.repo';

describe('Stage 3A — Accessories Shared-Backend Foundation', () => {
  it('defines all 7 required starter accessory categories with clean slugs', () => {
    assert.strictEqual(STARTER_ACCESSORY_CATEGORIES.length, 7);
    const names = STARTER_ACCESSORY_CATEGORIES.map((c) => c.name);
    assert.deepStrictEqual(names, [
      'Cases',
      'Chargers',
      'Cables',
      'Handsfree',
      'Protectors',
      'Power Banks',
      'Other Accessories',
    ]);
    assert.strictEqual(slugifyCategoryName('  Fast Chargers 65W! '), 'fast-chargers-65w');
  });

  it('rejects assigning an Accessories category to a non-ACC product', async () => {
    const mockDb = { query: async () => ({ rows: [] }) } as any;
    await assert.rejects(
      () =>
        validateAccessoryCategoryAssignment(mockDb, {
          productTypeCode: 'GEN',
          accessoryCategoryId: 'cat-1',
          organizationId: 'org-1',
        }),
      (err: unknown) => err instanceof AccessoriesRepoError && err.statusCode === 400
    );
  });

  it('rejects cross-organization and inactive accessory category assignments', async () => {
    const crossOrgDb = {
      query: async () => ({ rows: [{ id: 'cat-1', organization_id: 'org-OTHER', is_active: true }] }),
    } as any;
    await assert.rejects(
      () =>
        validateAccessoryCategoryAssignment(crossOrgDb, {
          productTypeCode: 'ACC',
          accessoryCategoryId: 'cat-1',
          organizationId: 'org-1',
        }),
      (err: unknown) => err instanceof AccessoriesRepoError && err.statusCode === 403
    );

    const inactiveDb = {
      query: async () => ({ rows: [{ id: 'cat-1', organization_id: 'org-1', is_active: false }] }),
    } as any;
    await assert.rejects(
      () =>
        validateAccessoryCategoryAssignment(inactiveDb, {
          productTypeCode: 'ACC',
          accessoryCategoryId: 'cat-1',
          organizationId: 'org-1',
        }),
      (err: unknown) => err instanceof AccessoriesRepoError && err.statusCode === 400
    );
  });

  it('rejects non-ACC product in multi-line Accessories POS checkout before stock/financial writes', async () => {
    let callCount = 0;
    const mockClient = {
      query: async (sql: string, params?: unknown[]) => {
        callCount++;
        if (sql.includes('FROM branches')) {
          return { rows: [{ id: 'branch-1', is_active: true }] };
        }
        if (sql.includes('FROM products p')) {
          const pid = params?.[0];
          if (pid === 'acc-1') {
            return {
              rows: [{
                id: 'acc-1', name: 'Type-C Cable', sku: 'A-001',
                purchase_price: 200, average_cost: 200, sale_price: 400, is_active: 1,
                product_type_code: 'ACC', accessory_category_id: 'cat-1', accessory_category_name: 'Cables',
              }],
            };
          }
          return {
            rows: [{
              id: 'gen-2', name: 'LCD Panel', sku: 'P-001',
              purchase_price: 5000, average_cost: 5000, sale_price: 6500, is_active: 1,
              product_type_code: 'GEN', accessory_category_id: null, accessory_category_name: null,
            }],
          };
        }
        return { rows: [] };
      },
    } as any;

    await assert.rejects(
      () =>
        completeSaleTx(
          mockClient,
          {
            items: [
              { product_id: 'acc-1', quantity: 1, unit_price: 400 },
              { product_id: 'gen-2', quantity: 1, unit_price: 6500 },
            ],
            payments: [{ method: 'CASH', amount: 6900 }],
          },
          'user-1',
          null,
          'branch-1',
          false,
          { requiredDomain: 'accessories' }
        ),
      (err: unknown) =>
        err instanceof SaleRepoError &&
        err.statusCode === 400 &&
        err.message.includes('not an Accessories (ACC) product')
    );
    // Only the 1 branch SELECT + 2 product SELECTs ran — zero INSERT/UPDATE stock or ledger writes occurred
    assert.strictEqual(callCount, 3);
  });

  it('separates current stock valuation from period sales and buckets legacy null-snapshot rows', async () => {
    let qIdx = 0;
    const mockPool = {
      query: async () => {
        qIdx++;
        if (qIdx === 1) {
          return { rows: [{ total_skus: '12', total_qty: '150', total_val: '45000', low_stock: '3' }] };
        }
        if (qIdx === 2) {
          return {
            rows: [
              { category_label: 'Cables', is_legacy: false, units_sold: '10', revenue: '5000', cogs: '2000' },
              { category_label: LEGACY_UNVERIFIED_LABEL, is_legacy: true, units_sold: '4', revenue: '1600', cogs: '800' },
            ],
          };
        }
        if (qIdx === 3) {
          return { rows: [{ total_ret: '500', units_ret: '1' }] };
        }
        return {
          rows: [{
            branch_id: 'b-1', branch_name: 'Main Branch',
            stock_quantity: '150', stock_valuation: '45000', period_revenue: '5000', period_cogs: '2000',
          }],
        };
      },
    } as any;

    const report = await getAccessoriesAnalytics(mockPool, {
      organization_id: 'org-1',
      branch_id: null,
      start_date: '2026-12-01',
      end_date: '2026-12-31',
      brand_id: null,
      accessory_category_id: null,
      include_branch_comparison: true,
    });

    assert.strictEqual(report.current_inventory.total_stock_valuation, 45000);
    assert.strictEqual(report.period_sales.total_revenue, 5000);
    assert.strictEqual(report.period_sales.gross_profit, 3000);
    assert.strictEqual(report.period_sales.legacy_unverified_revenue, 1600);
    assert.strictEqual(report.period_returns.total_return_amount, 500);
    assert.strictEqual(report.branch_comparison.length, 1);
  });

  it('BUG-4FB-01: listProducts uses ct.code (product_types alias), not c.code (colors alias)', async () => {
    const executedSql: string[] = [];
    const mockPool = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('information_schema.columns')) {
          return { rows: [{ column_name: 'type_id' }, { column_name: 'accessory_category_id' }] };
        }
        if (sql.includes('information_schema.tables')) {
          return { rows: [{ table_name: 'product_types' }] };
        }
        return { rows: [] };
      },
    } as any;

    await listProducts(mockPool, { is_active: true, domain: 'accessories', branch_id: 'branch-1' });
    await listProducts(mockPool, { is_active: true, domain: 'products', branch_id: 'branch-1' });
    await listProducts(mockPool, { is_active: true, branch_id: 'branch-1' });

    const productQueries = executedSql.filter((s) => s.includes('FROM products p'));
    assert.strictEqual(productQueries.length, 3);
    assert.ok(productQueries[0].includes("UPPER(COALESCE(ct.code, '')) = 'ACC'"));
    assert.ok(!productQueries[0].includes("UPPER(COALESCE(c.code, ''))"));
    assert.ok(productQueries[1].includes("UPPER(COALESCE(ct.code, '')) <> 'ACC'"));
    assert.ok(!productQueries[2].includes("= 'ACC'") && !productQueries[2].includes("<> 'ACC'"));
  });

  it('BUG-4FB-02: BranchService.listBranches enforces organization_id scope and fails closed when missing', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        const orgId = params[0];
        if (orgId === 'org-1') {
          return { rows: [{ id: 'b-1', organization_id: 'org-1', name: 'Main Branch' }] };
        }
        if (orgId === 'org-2') {
          return { rows: [{ id: 'b-2', organization_id: 'org-2', name: 'Test Branch A' }] };
        }
        return { rows: [] };
      },
    } as any;

    const svc = new BranchService(mockPool);
    const org1Branches = await svc.listBranches('org-1');
    const org2Branches = await svc.listBranches('org-2');

    assert.strictEqual(org1Branches.length, 1);
    assert.strictEqual(org1Branches[0].organization_id, 'org-1');
    assert.strictEqual(org2Branches.length, 1);
    assert.strictEqual(org2Branches[0].organization_id, 'org-2');
    assert.ok(calls[0].sql.includes('WHERE organization_id = $1'));

    await assert.rejects(
      () => svc.listBranches(''),
      (err: unknown) => err instanceof BranchServiceError && err.statusCode === 403
    );
  });
});
