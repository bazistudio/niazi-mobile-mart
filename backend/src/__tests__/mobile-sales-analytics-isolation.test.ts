/**
 * Stage 1E-1B Regression Tests: Mobile Sales Analytics Organization Isolation,
 * Sale-Date Filtering (PKT Half-Open Boundaries), and Return/Resale Safety.
 *
 * Uses an in-memory relational evaluator over the exact SQL & parameters emitted
 * by getMobileAnalytics() and saGetMobiles() — zero real database writes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { getMobileAnalytics, type SaFilters } from '../repositories/sales_analytics.repo';
import { saGetMobiles } from '../services/sales_analytics.service';
import type { RequestIdentity } from '../auth';

const ORG_A = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const BRANCH_A1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
const BRANCH_A2 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2';
const BRANCH_B1 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1';

interface MockMobileDevice {
  id: string;
  organization_id: string;
  branch_id: string;
  status: 'IN_STOCK' | 'INSPECTION' | 'SOLD';
  created_at: string;
}

interface MockSale {
  id: string;
  sale_status: 'COMPLETED' | 'VOIDED';
  created_at: string;
}

interface MockMobileSaleItem {
  id: string;
  sale_id: string;
  device_id: string;
  organization_id: string;
  branch_id: string;
  sale_price: number;
  cost_price_snapshot: number;
  is_return: boolean;
}

interface MockMobileReturn {
  id: string;
  organization_id: string;
  mobile_sale_item_id: string;
}

interface MockDbFixture {
  devices: MockMobileDevice[];
  sales: MockSale[];
  saleItems: MockMobileSaleItem[];
  returns: MockMobileReturn[];
}

/**
 * Evaluates the exact CTE query emitted by getMobileAnalytics() against an in-memory
 * dataset while capturing SQL and bind parameters for structural verification.
 */
function createAnalyticsMockPool(fixture: MockDbFixture) {
  let lastSql = '';
  let lastParams: unknown[] = [];

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      lastSql = sql;
      lastParams = params;

      const orgId = String(params[0] ?? '');
      const hasBranch = sql.includes('md.branch_id = $');
      const hasStart = sql.includes('s.created_at >= $');
      const hasEndLt = sql.includes('s.created_at < $');
      const hasEndLte = sql.includes('s.created_at <= $');

      let idx = 1;
      const branchId = hasBranch ? String(params[idx++]) : null;
      const startIso = hasStart ? String(params[idx++]) : null;
      const endIso = hasEndLt || hasEndLte ? String(params[idx++]) : null;

      const inDateRange = (ts: string) => {
        if (startIso && ts < startIso) return false;
        if (endIso) {
          if (hasEndLt && !(ts < endIso)) return false;
          if (hasEndLte && !(ts <= endIso)) return false;
        }
        return true;
      };

      // CTE 1: inventory_agg
      const matchedDevices = fixture.devices.filter((d) => {
        if (d.organization_id !== orgId) return false;
        if (branchId && d.branch_id !== branchId) return false;
        return inDateRange(d.created_at);
      });

      const total_devices = matchedDevices.length;
      const devices_in_stock = matchedDevices.filter((d) => d.status === 'IN_STOCK').length;

      // CTE 2: sold_agg
      const saleById = new Map(fixture.sales.map((s) => [s.id, s]));
      const deviceById = new Map(fixture.devices.map((d) => [d.id, d]));

      const matchedSales = fixture.saleItems.filter((msi) => {
        const s = saleById.get(msi.sale_id);
        const md = deviceById.get(msi.device_id);
        if (!s || !md) return false;
        if (msi.organization_id !== orgId) return false;
        if (md.organization_id !== orgId) return false;
        if (s.sale_status === 'VOIDED') return false;
        if (msi.is_return) return false;
        const hasReturnRow = fixture.returns.some(
          (mr) => mr.mobile_sale_item_id === msi.id && mr.organization_id === orgId
        );
        if (hasReturnRow) return false;
        if (branchId && msi.branch_id !== branchId) return false;
        return inDateRange(s.created_at);
      });

      const devices_sold = matchedSales.length;
      const total_sale_revenue = matchedSales.reduce((acc, m) => acc + m.sale_price, 0);
      const total_cogs = matchedSales.reduce((acc, m) => acc + m.cost_price_snapshot, 0);

      return {
        rows: [
          {
            total_devices: String(total_devices),
            devices_sold: String(devices_sold),
            devices_in_stock: String(devices_in_stock),
            total_sale_revenue: String(total_sale_revenue),
            total_cogs: String(total_cogs),
          },
        ],
        rowCount: 1,
      };
    },
  } as unknown as Pool;

  return {
    pool,
    getLastSql: () => lastSql,
    getLastParams: () => lastParams,
  };
}

function makeIdentity(overrides: Partial<RequestIdentity> = {}): RequestIdentity {
  return {
    user_id: 'user-1',
    username: 'admin1',
    role: 'ADMIN',
    organization_id: ORG_A,
    branch_id: null,
    access_profile: { allowed_pages: ['*'], allowed_actions: ['*'] },
    ...overrides,
  } as RequestIdentity;
}

describe('Stage 1E-1B: Mobile Sales Analytics Organization Isolation', () => {
  const multiOrgFixture: MockDbFixture = {
    devices: [
      { id: 'd-a1', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-12-05T10:00:00.000Z' },
      { id: 'd-a2', organization_id: ORG_A, branch_id: BRANCH_A2, status: 'IN_STOCK', created_at: '2026-12-06T10:00:00.000Z' },
      { id: 'd-b1', organization_id: ORG_B, branch_id: BRANCH_B1, status: 'SOLD', created_at: '2026-12-05T10:00:00.000Z' },
    ],
    sales: [
      { id: 's-a1', sale_status: 'COMPLETED', created_at: '2026-12-10T10:00:00.000Z' },
      { id: 's-b1', sale_status: 'COMPLETED', created_at: '2026-12-10T10:00:00.000Z' },
    ],
    saleItems: [
      { id: 'msi-a1', sale_id: 's-a1', device_id: 'd-a1', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 60000, cost_price_snapshot: 50000, is_return: false },
      { id: 'msi-b1', sale_id: 's-b1', device_id: 'd-b1', organization_id: ORG_B, branch_id: BRANCH_B1, sale_price: 90000, cost_price_snapshot: 75000, is_return: false },
    ],
    returns: [],
  };

  it('Org A admin with branch_id=NULL sees only Org A records and never leaks Org B', async () => {
    const mock = createAnalyticsMockPool(multiOrgFixture);
    const res = await saGetMobiles(mock.pool, makeIdentity({ role: 'ADMIN', organization_id: ORG_A, branch_id: null }), {
      branch_id: null,
    });

    assert.equal(res.total_devices, 2);
    assert.equal(res.devices_in_stock, 1);
    assert.equal(res.devices_sold, 1);
    assert.equal(res.total_sale_revenue, 60000);
    assert.equal(res.total_cogs, 50000);
    assert.equal(res.gross_profit, 10000);
    assert.equal(res.gross_margin_pct, 16.67);
    assert.ok(mock.getLastSql().includes('md.organization_id = $1'));
    assert.ok(mock.getLastSql().includes('msi.organization_id = $1'));
    assert.equal(mock.getLastParams()[0], ORG_A);
  });

  it('Org A SHOP_ADMIN is locked to their own branch and ignores foreign branch_id', async () => {
    const mock = createAnalyticsMockPool(multiOrgFixture);
    const res = await saGetMobiles(
      mock.pool,
      makeIdentity({ role: 'SHOP_ADMIN', organization_id: ORG_A, branch_id: BRANCH_A1 }),
      { branch_id: BRANCH_B1 }
    );

    assert.equal(res.total_devices, 1);
    assert.equal(res.devices_in_stock, 0);
    assert.equal(res.devices_sold, 1);
    assert.equal(res.total_sale_revenue, 60000);
    assert.equal(mock.getLastParams()[0], ORG_A);
    assert.equal(mock.getLastParams()[1], BRANCH_A1);
  });

  it('Empty organization returns valid zeroed SaMobileSummary with all expected keys', async () => {
    const mock = createAnalyticsMockPool(multiOrgFixture);
    const res = await getMobileAnalytics(mock.pool, '33333333-3333-3333-3333-333333333333', {});
    assert.deepEqual(res, {
      total_devices: 0,
      devices_sold: 0,
      devices_in_stock: 0,
      total_sale_revenue: 0,
      total_cogs: 0,
      gross_profit: 0,
      gross_margin_pct: 0,
    });
  });

  it('Fails closed when organizationId is blank', async () => {
    const mock = createAnalyticsMockPool(multiOrgFixture);
    await assert.rejects(() => getMobileAnalytics(mock.pool, '   ', {}), /organizationId is required/i);
  });
});

describe('Stage 1E-1B: Sale-Date Semantics & PKT Half-Open Boundaries', () => {
  const dateFixture: MockDbFixture = {
    devices: [
      // Acquired in Nov, sold in Dec -> MUST count as Dec sale, NOT Dec inventory creation
      { id: 'd-nov-sold-dec', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-11-15T10:00:00.000Z' },
      // Acquired in Dec, sold in Jan -> MUST count as Dec inventory creation, NOT Dec sale
      { id: 'd-dec-sold-jan', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-12-10T10:00:00.000Z' },
      // Acquired in Dec, unsold -> Dec inventory + in_stock, 0 sold
      { id: 'd-dec-unsold', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'IN_STOCK', created_at: '2026-12-12T10:00:00.000Z' },
      // Sold at exact PKT start boundary (2026-12-01 00:00:00.000 PKT = 2026-11-30T19:00:00.000Z)
      { id: 'd-start-edge', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-11-01T10:00:00.000Z' },
      // Sold 1ms before PKT exclusive end (2026-12-31 23:59:59.999 PKT = 2026-12-31T18:59:59.999Z)
      { id: 'd-end-edge', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-11-02T10:00:00.000Z' },
      // Sold at exact next-period PKT start (2027-01-01 00:00:00.000 PKT = 2026-12-31T19:00:00.000Z) -> EXCLUDED from Dec
      { id: 'd-next-period', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-11-03T10:00:00.000Z' },
    ],
    sales: [
      { id: 's-1', sale_status: 'COMPLETED', created_at: '2026-12-10T08:00:00.000Z' },
      { id: 's-2', sale_status: 'COMPLETED', created_at: '2027-01-02T08:00:00.000Z' },
      { id: 's-start', sale_status: 'COMPLETED', created_at: '2026-11-30T19:00:00.000Z' },
      { id: 's-end', sale_status: 'COMPLETED', created_at: '2026-12-31T18:59:59.999Z' },
      { id: 's-next', sale_status: 'COMPLETED', created_at: '2026-12-31T19:00:00.000Z' },
    ],
    saleItems: [
      { id: 'msi-1', sale_id: 's-1', device_id: 'd-nov-sold-dec', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 45000, cost_price_snapshot: 40000, is_return: false },
      { id: 'msi-2', sale_id: 's-2', device_id: 'd-dec-sold-jan', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 55000, cost_price_snapshot: 50000, is_return: false },
      { id: 'msi-start', sale_id: 's-start', device_id: 'd-start-edge', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 30000, cost_price_snapshot: 25000, is_return: false },
      { id: 'msi-end', sale_id: 's-end', device_id: 'd-end-edge', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 20000, cost_price_snapshot: 15000, is_return: false },
      { id: 'msi-next', sale_id: 's-next', device_id: 'd-next-period', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 99000, cost_price_snapshot: 80000, is_return: false },
    ],
    returns: [],
  };

  it('filters sold metrics by authoritative sales.created_at using PKT half-open [start, next_start) bounds', async () => {
    const mock = createAnalyticsMockPool(dateFixture);
    const f: SaFilters = { start_date: '2026-12-01', end_date: '2026-12-31' };
    const res = await getMobileAnalytics(mock.pool, ORG_A, f);

    // SQL uses half-open < on next-day PKT midnight UTC ISO
    assert.ok(mock.getLastSql().includes('s.created_at >= $2'));
    assert.ok(mock.getLastSql().includes('s.created_at < $3'));
    assert.equal(mock.getLastParams()[1], '2026-11-30T19:00:00.000Z');
    assert.equal(mock.getLastParams()[2], '2026-12-31T19:00:00.000Z');

    // Inventory created in Dec: d-dec-sold-jan + d-dec-unsold = 2 (1 in_stock)
    assert.equal(res.total_devices, 2);
    assert.equal(res.devices_in_stock, 1);

    // Sold in Dec PKT: s-1 (45k/40k) + s-start (30k/25k) + s-end (20k/15k) = 3 devices, 95k rev, 80k COGS
    // s-2 (Jan) and s-next (2027-01-01 00:00:00 PKT) are strictly excluded
    assert.equal(res.devices_sold, 3);
    assert.equal(res.total_sale_revenue, 95000);
    assert.equal(res.total_cogs, 80000);
    assert.equal(res.gross_profit, 15000);
  });
});

describe('Stage 1E-1B: Returns, Resales, Voided Sales & No-Join-Multiplication', () => {
  const lifecycleFixture: MockDbFixture = {
    devices: [
      // Device sold once, returned, then resold legitimately
      { id: 'd-resold', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'SOLD', created_at: '2026-12-01T10:00:00.000Z' },
      // Device sold and returned (remains IN_STOCK)
      { id: 'd-returned', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'IN_STOCK', created_at: '2026-12-02T10:00:00.000Z' },
      // Device linked to a VOIDED sale
      { id: 'd-voided', organization_id: ORG_A, branch_id: BRANCH_A1, status: 'IN_STOCK', created_at: '2026-12-03T10:00:00.000Z' },
    ],
    sales: [
      { id: 's-orig', sale_status: 'COMPLETED', created_at: '2026-12-05T10:00:00.000Z' },
      { id: 's-resale', sale_status: 'COMPLETED', created_at: '2026-12-08T10:00:00.000Z' },
      { id: 's-ret-only', sale_status: 'COMPLETED', created_at: '2026-12-06T10:00:00.000Z' },
      { id: 's-void', sale_status: 'VOIDED', created_at: '2026-12-07T10:00:00.000Z' },
    ],
    saleItems: [
      // Original sale returned (is_return = true)
      { id: 'msi-orig', sale_id: 's-orig', device_id: 'd-resold', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 50000, cost_price_snapshot: 42000, is_return: true },
      // Legitimate subsequent resale (is_return = false)
      { id: 'msi-resale', sale_id: 's-resale', device_id: 'd-resold', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 48000, cost_price_snapshot: 42000, is_return: false },
      // Returned sale even if is_return flag lagged -> blocked by NOT EXISTS mobile_returns guard
      { id: 'msi-ret-only', sale_id: 's-ret-only', device_id: 'd-returned', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 35000, cost_price_snapshot: 30000, is_return: false },
      // Voided sale
      { id: 'msi-void', sale_id: 's-void', device_id: 'd-voided', organization_id: ORG_A, branch_id: BRANCH_A1, sale_price: 40000, cost_price_snapshot: 35000, is_return: false },
    ],
    returns: [
      { id: 'mr-1', organization_id: ORG_A, mobile_sale_item_id: 'msi-orig' },
      { id: 'mr-2', organization_id: ORG_A, mobile_sale_item_id: 'msi-ret-only' },
    ],
  };

  it('excludes returned & voided sales, preserves legitimate resale, and never joins payments/movements', async () => {
    const mock = createAnalyticsMockPool(lifecycleFixture);
    const res = await getMobileAnalytics(mock.pool, ORG_A, {
      start_date: '2026-12-01',
      end_date: '2026-12-31',
    });

    // Only msi-resale (48k rev / 42k COGS) is counted as a valid completed sale
    assert.equal(res.total_devices, 3);
    assert.equal(res.devices_in_stock, 2);
    assert.equal(res.devices_sold, 1);
    assert.equal(res.total_sale_revenue, 48000);
    assert.equal(res.total_cogs, 42000);
    assert.equal(res.gross_profit, 6000);
    assert.equal(res.gross_margin_pct, 12.5);

    // Structural guarantee against one-to-many join multiplication
    const sql = mock.getLastSql();
    assert.ok(!sql.includes('sale_payments'), 'Must not join sale_payments into device/sale aggregates');
    assert.ok(!sql.includes('mobile_device_movements'), 'Must not join mobile_device_movements into aggregates');
    assert.ok(sql.includes("s.sale_status != 'VOIDED'"));
    assert.ok(sql.includes('msi.is_return = FALSE'));
    assert.ok(sql.includes('NOT EXISTS (SELECT 1 FROM mobile_returns mr'));
  });
});
