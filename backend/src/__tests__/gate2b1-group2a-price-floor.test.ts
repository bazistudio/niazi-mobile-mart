/**
 * Gate 2B-1 — Group 2A Price-Floor Regression Tests (Offline-Safe, Mocked Pool)
 *
 * Covers:
 *   A. Voucher price-floor enforcement (createVoucher, createVoucherTx, deliverVoucherTx)
 *   B. Repair spare-part price-floor enforcement (addRepairPartTx catalog + manual + trusted DB cost)
 *   C. Purchase completion price-floor (new_sale_price >= unit_cost) + top-level discount
 *   D. Supplier receiveStock delegation forwarding new_sale_price
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';

import { createVoucher } from '../services/voucher.service.js';
import { createVoucherTx, deliverVoucherTx, VoucherRepoError } from '../repositories/voucher.repo.js';
import { addRepairPartTx, RepairRepoError } from '../repositories/repair.repo.js';
import { completePurchase, PurchaseRepoError } from '../repositories/purchase.repo.js';
import { receiveStock } from '../repositories/product.repo.js';
import { NIAZI_ORGANIZATION_ID, type RequestIdentity } from '../auth.js';

const ADMIN_IDENTITY: RequestIdentity = {
  user_id: 'admin-1',
  username: 'admin',
  role: 'ADMIN',
  organization_id: NIAZI_ORGANIZATION_ID,
  branch_id: 'branch-1',
  access_profile: {
    allowed_pages: ['*'],
    allowed_actions: ['*'],
    limits: {
      max_discount_percent: 100,
      can_price_override: true,
      can_refund: true,
      can_void_sale: true,
      can_view_profit: true,
    },
  },
  authenticated_at_ms: Date.now(),
};

describe('Group 2A-A: Voucher Price-Floor Enforcement', () => {
  it('createVoucher rejects voucher_sale_price < locked_purchase_price even for ADMIN', async () => {
    const mockPool = { connect: async () => { throw new Error('Should reject before DB connect'); } } as unknown as Pool;
    await assert.rejects(
      () =>
        createVoucher(mockPool, ADMIN_IDENTITY, {
          voucher_type: 'DIRECT_ADVANCE',
          product_name: 'LCD Screen',
          voucher_qty: 1,
          locked_purchase_price: 2000,
          voucher_sale_price: 1999,
          idempotency_key: 'idem-v-1',
        }),
      (err: any) => err instanceof VoucherRepoError && err.statusCode === 400
    );
  });

  it('createVoucher allows voucher_sale_price === locked_purchase_price (equal-to-cost)', async () => {
    const mockClient = {
      query: async (sql: string) => {
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM pos_direct_vouchers WHERE idempotency_key')) return { rows: [], rowCount: 0 };
        if (sql.includes('INSERT INTO pos_voucher_counters')) return { rows: [{ next_value: 2 }], rowCount: 1 };
        if (sql.includes('INSERT INTO pos_voucher_payments')) {
          return {
            rows: [{
              id: 'vp-1', voucher_id: 'v-1', amount: 2000, method: 'BANK_TRANSFER',
              reference_number: null, session_id: null, cash_movement_id: null,
              customer_ledger_id: null, notes: null, performed_by: 'admin-1',
              created_at: new Date().toISOString(),
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO pos_direct_vouchers')) {
          return {
            rows: [{
              id: 'v-1',
              voucher_number: 'VCH-00001',
              voucher_type: 'DIRECT_ADVANCE',
              organization_id: NIAZI_ORGANIZATION_ID,
              branch_id: 'branch-1',
              customer_id: null,
              customer_name_snapshot: 'Walk-in',
              customer_phone_snapshot: null,
              product_id: null,
              product_name: 'LCD Screen',
              voucher_qty: 1,
              delivered_qty: 0,
              matched_qty: 0,
              locked_purchase_price: 2000,
              catalog_sale_price: 2000,
              voucher_sale_price: 2000,
              payment_method: 'CASH',
              payment_status: 'UNPAID',
              paid_amount: 0,
              status: 'PENDING_RECEIPT',
              performed_by: 'admin-1',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool = { connect: async () => mockClient } as unknown as Pool;
    const res = await createVoucher(mockPool, ADMIN_IDENTITY, {
      voucher_type: 'DIRECT_ADVANCE',
      product_name: 'LCD Screen',
      voucher_qty: 1,
      locked_purchase_price: 2000,
      voucher_sale_price: 2000,
      payments: [{ method: 'BANK_TRANSFER', amount: 2000 }],
      idempotency_key: 'idem-v-eq',
    });
    assert.equal(res.voucher.voucher_sale_price, 2000);
  });

  it('createVoucherTx rejects when trusted DB product cost exceeds untrusted client locked_purchase_price', async () => {
    const mockClient = {
      query: async (sql: string) => {
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM pos_direct_vouchers WHERE idempotency_key')) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM products WHERE id')) {
          return { rows: [{ id: 'prod-1', purchase_price: 3000, average_cost: 2800 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool = { connect: async () => mockClient } as unknown as Pool;

    await assert.rejects(
      () =>
        createVoucher(mockPool, ADMIN_IDENTITY, {
          voucher_type: 'DIRECT_ADVANCE',
          product_id: 'prod-1',
          product_name: 'Catalog Item',
          voucher_qty: 1,
          locked_purchase_price: 500, // untrusted low client value
          catalog_sale_price: 3500,
          voucher_sale_price: 2500,   // below DB purchase_price 3000
          idempotency_key: 'idem-v-db',
        }),
      (err: any) => err instanceof VoucherRepoError && err.statusCode === 400
    );
  });

  it('deliverVoucherTx rejects delivery when voucher_sale_price < trusted product cost', async () => {
    const mockClient = {
      query: async (sql: string) => {
        if (sql.includes('FROM pos_voucher_deliveries WHERE idempotency_key')) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM pos_direct_vouchers WHERE id')) {
          return {
            rows: [{
              id: 'v-del-1',
              voucher_number: 'VCH-00009',
              voucher_type: 'PRE_BOOKING',
              organization_id: NIAZI_ORGANIZATION_ID,
              branch_id: 'branch-1',
              customer_id: 'cust-1',
              product_id: 'prod-1',
              product_name: 'Catalog Item',
              voucher_qty: 2,
              delivered_qty: 0,
              matched_qty: 2,
              locked_purchase_price: 1000,
              voucher_sale_price: 1500,
              status: 'READY_FOR_DELIVERY',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('SELECT purchase_price, average_cost FROM products')) {
          return { rows: [{ purchase_price: 2000, average_cost: 2000 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as any;

    await assert.rejects(
      () =>
        deliverVoucherTx(mockClient, {
          voucher_id: 'v-del-1',
          organization_id: NIAZI_ORGANIZATION_ID,
          branch_id: 'branch-1',
          quantity_delivered: 1,
          performed_by: 'admin-1',
          idempotency_key: 'idem-del-1',
        }),
      (err: any) => err instanceof VoucherRepoError && err.statusCode === 400
    );
  });
});

describe('Group 2A-B: Repair Spare-Part Price-Floor Enforcement', () => {
  function makeRepairPartPool(dbProduct?: { purchase_price: number; average_cost: number }) {
    let stockUpdated = false;
    let lastInsertedPartCost: unknown = undefined;
    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM repair_jobs')) {
          return { rows: [{ id: 'job-1', branch_id: 'branch-1', job_id: 'REP-001', status: 'In Progress' }], rowCount: 1 };
        }
        if (sql.includes('SELECT purchase_price, average_cost FROM products')) {
          return { rows: dbProduct ? [dbProduct] : [], rowCount: dbProduct ? 1 : 0 };
        }
        if (sql.includes('FROM branches')) {
          return { rows: [{ id: 'branch-1' }], rowCount: 1 };
        }
        if (sql.includes('SELECT quantity FROM stock')) {
          return { rows: [{ quantity: 5 }], rowCount: 1 };
        }
        if (sql.includes('UPDATE stock')) {
          stockUpdated = true;
          return { rows: [{ previous_stock: 5, resulting_stock: 4 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO repair_parts')) {
          lastInsertedPartCost = params[6];
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const pool = {
      connect: async () => mockClient,
      query: async (sql: string) => {
        if (sql.includes('FROM repair_jobs')) {
          return {
            rows: [{
              id: 'job-1', job_id: 'REP-001', branch_id: 'branch-1',
              device_type: 'Phone', device_brand: 'Apple', device_model: 'iPhone',
              device_color: 'Black', device_imei: '', problem_description: 'Screen',
              customer_name: 'Walk-in', status: 'In Progress', timeline: '[]',
              initial_inspection: '[]', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    return { pool, wasStockUpdated: () => stockUpdated, getLastInsertedPartCost: () => lastInsertedPartCost };
  }

  it('rejects catalog-backed repair part when price < trusted DB product cost (ignoring low client cost)', async () => {
    const { pool, wasStockUpdated } = makeRepairPartPool({ purchase_price: 1500, average_cost: 1400 });
    await assert.rejects(
      () =>
        addRepairPartTx(pool, 'job-1', {
          product_id: 'prod-1',
          product_name: 'Battery',
          qty: 1,
          cost: 100,   // untrusted low client cost
          price: 1200, // below DB 1500
        }, 'admin-1', NIAZI_ORGANIZATION_ID),
      (err: any) => err instanceof RepairRepoError && err.statusCode === 400
    );
    assert.equal(wasStockUpdated(), false, 'stock must not be deducted when price floor rejects');
  });

  it('allows catalog-backed repair part when price === trusted DB product cost and persists authoritativePartCost', async () => {
    const { pool, wasStockUpdated, getLastInsertedPartCost } = makeRepairPartPool({ purchase_price: 1500, average_cost: 1400 });
    const res = await addRepairPartTx(pool, 'job-1', {
      product_id: 'prod-1',
      product_name: 'Battery',
      qty: 1,
      cost: 100, // untrusted low client cost must not be persisted
      price: 1500,
    }, 'admin-1', NIAZI_ORGANIZATION_ID);
    assert.ok(res);
    assert.equal(wasStockUpdated(), true);
    assert.equal(getLastInsertedPartCost(), 1500);
  });

  it('rejects manual repair part (no product_id) when price < cost and allows equal/above', async () => {
    const { pool } = makeRepairPartPool();
    await assert.rejects(
      () =>
        addRepairPartTx(pool, 'job-1', {
          product_name: 'Custom Flex',
          qty: 1,
          cost: 800,
          price: 750,
        }, 'admin-1', NIAZI_ORGANIZATION_ID),
      (err: any) => err instanceof RepairRepoError && err.statusCode === 400
    );

    const okEq = await addRepairPartTx(pool, 'job-1', {
      product_name: 'Custom Flex',
      qty: 1,
      cost: 800,
      price: 800,
    }, 'admin-1', NIAZI_ORGANIZATION_ID);
    assert.ok(okEq);
  });
});

describe('Group 2A-C & 2A-D: Purchase Completion Price-Floor, Top-Level Discount & Supplier receiveStock', () => {
  function makePurchasePool(captured: { headerParams?: unknown[]; salePriceUpdates: unknown[] }) {
    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM suppliers WHERE id')) return { rows: [{ id: 'sup-1', name: 'Test Supplier' }], rowCount: 1 };
        if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: 'branch-1', name: 'Main' }], rowCount: 1 };
        if (sql.includes('FROM products WHERE id = ANY')) return { rows: [{ id: '11111111-1111-1111-1111-111111111111', name: 'Phone Case', sku: 'PC-1' }, { id: 'prod-1', name: 'Phone Case', sku: 'PC-1' }], rowCount: 2 };
        if (sql.includes('UPDATE counters')) return { rows: [{ value: 1 }], rowCount: 1 };
        if (sql.includes('INSERT INTO purchases')) {
          captured.headerParams = params;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT average_cost FROM products')) return { rows: [{ average_cost: 400 }], rowCount: 1 };
        if (sql.includes('SELECT COALESCE(SUM(quantity)')) return { rows: [{ total_qty: 0 }], rowCount: 1 };
        if (sql.includes('UPDATE products')) {
          captured.salePriceUpdates.push(params[2]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM supplier_ledger_entries')) return { rows: [{ balance: 0 }], rowCount: 1 };
        if (sql.includes('SELECT id FROM stock_movements')) return { rows: [{ id: 'sm-1' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    return {
      connect: async () => mockClient,
      query: async (sql: string) => {
        if (sql.includes('SELECT quantity FROM stock')) return { rows: [{ quantity: 5 }], rowCount: 1 };
        if (sql.includes('SELECT average_cost, purchase_price, sale_price FROM products')) {
          return { rows: [{ average_cost: 500, purchase_price: 500, sale_price: 500 }], rowCount: 1 };
        }
        if (sql.includes('SELECT id FROM stock_movements')) return { rows: [{ id: 'sm-1' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
  }

  it('completePurchase rejects new_sale_price < unit_cost', async () => {
    const pool = makePurchasePool({ salePriceUpdates: [] });
    await assert.rejects(
      () =>
        completePurchase(pool, {
          supplier_id: 'sup-1',
          branch_id: 'branch-1',
          lines: [{ product_id: 'prod-1', quantity: 5, unit_cost: 500, new_sale_price: 499 }],
        }, 'admin-1'),
      (err: any) => err instanceof PurchaseRepoError && err.statusCode === 400
    );
  });

  it('completePurchase allows new_sale_price === unit_cost and preserves top-level discount', async () => {
    const captured: { headerParams?: unknown[]; salePriceUpdates: unknown[] } = { salePriceUpdates: [] };
    const pool = makePurchasePool(captured);
    const res = await completePurchase(pool, {
      supplier_id: 'sup-1',
      branch_id: 'branch-1',
      discount: 200,
      lines: [{ product_id: 'prod-1', quantity: 5, unit_cost: 500, new_sale_price: 500 }],
    }, 'admin-1');
    assert.equal(captured.headerParams?.[4], 2500); // subtotal
    assert.equal(captured.headerParams?.[5], 200);  // discount
    assert.equal(res.total_amount, 2300);
    assert.equal(captured.salePriceUpdates[0], 500);
  });

  it('completePurchase rejects negative or non-finite top-level discount with 400 and combines line + header discount', async () => {
    const poolNeg = makePurchasePool({ salePriceUpdates: [] });
    await assert.rejects(
      () =>
        completePurchase(poolNeg, {
          supplier_id: 'sup-1',
          branch_id: 'branch-1',
          discount: -50,
          lines: [{ product_id: 'prod-1', quantity: 5, unit_cost: 500, new_sale_price: 500 }],
        }, 'admin-1'),
      (err: any) => err instanceof PurchaseRepoError && err.statusCode === 400
    );

    const poolNaN = makePurchasePool({ salePriceUpdates: [] });
    await assert.rejects(
      () =>
        completePurchase(poolNaN, {
          supplier_id: 'sup-1',
          branch_id: 'branch-1',
          discount: 'abc' as any,
          lines: [{ product_id: 'prod-1', quantity: 5, unit_cost: 500, new_sale_price: 500 }],
        }, 'admin-1'),
      (err: any) => err instanceof PurchaseRepoError && err.statusCode === 400
    );

    const captured: { headerParams?: unknown[]; salePriceUpdates: unknown[] } = { salePriceUpdates: [] };
    const poolCombined = makePurchasePool(captured);
    const res = await completePurchase(poolCombined, {
      supplier_id: 'sup-1',
      branch_id: 'branch-1',
      discount: 200,
      lines: [{ product_id: 'prod-1', quantity: 5, unit_cost: 500, discount: 100, new_sale_price: 500 }],
    }, 'admin-1');
    assert.equal(captured.headerParams?.[4], 2500); // subtotal
    assert.equal(captured.headerParams?.[5], 300);  // line discount (100) + header discount (200)
    assert.equal(res.total_amount, 2200);
  });

  it('receiveStock supplier delegation forwards new_sale_price and rejects below unit_cost', async () => {
    const pid = '11111111-1111-1111-1111-111111111111';
    const bid = '22222222-2222-2222-2222-222222222222';
    const poolReject = makePurchasePool({ salePriceUpdates: [] });
    await assert.rejects(
      () =>
        receiveStock(poolReject, {
          product_id: pid,
          branch_id: bid,
          quantity_received: 5,
          unit_cost: 500,
          new_sale_price: 450,
          supplier_id: 'sup-1',
        }, 'admin-1'),
      (err: any) => err instanceof PurchaseRepoError && err.statusCode === 400
    );

    const captured: { headerParams?: unknown[]; salePriceUpdates: unknown[] } = { salePriceUpdates: [] };
    const poolOk = makePurchasePool(captured);
    const res = await receiveStock(poolOk, {
      product_id: pid,
      branch_id: bid,
      quantity_received: 5,
      unit_cost: 500,
      new_sale_price: 500,
      supplier_id: 'sup-1',
    }, 'admin-1');
    assert.equal(captured.salePriceUpdates[0], 500);
    assert.equal(res.new_sale_price, 500);
  });
});
