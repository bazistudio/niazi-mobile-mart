/**
 * Direct Advance Voucher — Pure In-Memory Service & Accounting Unit Tests
 *
 * Uses mocked pg.Pool / PoolClient (zero database connections or writes).
 * Verifies:
 *   1. INSTANT_INVENTORY registration-only invariant (no duplicate SALE or PAYMENT)
 *   2. DIRECT_ADVANCE immediate delivery + SALE debit + split-tender PAYMENT credit
 *   3. PRE_BOOKING zero initial delivery + advance PAYMENT credit + deferred SALE debit on delivery
 *   4. Whole-rupee integer enforcement & cross-branch RBAC rejection
 *   5. Safe cancellation boundary (rejects when payments or deliveries exist)
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { RequestIdentity } from '../auth';
import {
  createVoucher,
  deliverVoucher,
  cancelVoucher,
  matchVoucherInventory,
} from '../services/voucher.service';
import { VoucherRepoError } from '../repositories/voucher.repo';
import { listHistoryItems } from '../repositories/history.repo';
import { getProfitSummary } from '../repositories/profit.repo';
import { getAnalyticsOverview } from '../repositories/sales_analytics.repo';

const BRANCH_MAIN = '00000000-0000-0000-0000-000000000002';
const BRANCH_ALPHA = '00000000-0000-0000-0000-000000000004';
const ORG_ID = '00000000-0000-0000-0000-000000000001';
const USER_ID = '00000000-0000-0000-0000-000000000010';
const CUSTOMER_ID = '00000000-0000-0000-0000-000000000020';
const PRODUCT_ID = '00000000-0000-0000-0000-000000000030';
const VOUCHER_ID = '00000000-0000-0000-0000-000000000040';

const cashierIdentity: RequestIdentity = {
  user_id: USER_ID,
  username: 'cashier1',
  role: 'CASHIER',
  organization_id: ORG_ID,
  branch_id: BRANCH_MAIN,
  access_profile: {
    allowed_pages: ['pos'],
    allowed_actions: ['pos:sale'],
    limits: {
      max_discount_percent: 10,
      can_price_override: true,
      can_refund: false,
      can_void_sale: false,
      can_view_profit: false,
    },
  },
  authenticated_at_ms: Date.now(),
};

interface QueryLog {
  sql: string;
  params?: unknown[];
}

function makeMockPool(options?: {
  customerBalance?: number;
  customerCreditLimit?: number;
  voucherRow?: Record<string, unknown>;
}) {
  const queries: QueryLog[] = [];
  const custBalance = options?.customerBalance ?? 0;
  const custCreditLimit = options?.customerCreditLimit ?? 100000;

  const handleQuery = async (sql: string, params?: unknown[]) => {
    const clean = sql.replace(/\s+/g, ' ').trim();
    queries.push({ sql: clean, params });

    if (clean === 'BEGIN' || clean === 'COMMIT' || clean === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (clean.includes('FROM customers WHERE id = $1')) {
      return {
        rows: [{ id: CUSTOMER_ID, name: 'Ali Khan', phone: '03001234567', credit_limit: String(custCreditLimit) }],
        rowCount: 1,
      };
    }
    if (clean.includes('FROM customer_ledger_entries WHERE customer_id = $1')) {
      return { rows: [{ balance: String(custBalance) }], rowCount: 1 };
    }
    if (clean.includes('FROM products WHERE id = $1')) {
      return { rows: [{ id: PRODUCT_ID, name: 'X680 LCD', sale_price: 2200, purchase_price: 1500 }], rowCount: 1 };
    }
    if (clean.includes('FROM branches WHERE id = $1')) {
      return { rows: [{ code: 'MAIN' }], rowCount: 1 };
    }
    if (clean.includes('INSERT INTO voucher_counters')) {
      return { rows: [{ seq: '1' }], rowCount: 1 };
    }
    if (clean.includes('FROM cash_sessions')) {
      return { rows: [{ id: '00000000-0000-0000-0000-000000000099' }], rowCount: 1 };
    }
    if (clean.includes('INSERT INTO pos_direct_vouchers')) {
      const p = params ?? [];
      const row = {
        id: p[0],
        voucher_number: p[1],
        voucher_type: p[2],
        organization_id: p[3],
        branch_id: p[4],
        customer_id: p[5],
        customer_name_snapshot: p[6],
        customer_phone_snapshot: p[7],
        product_id: p[8],
        product_name: p[9],
        spec_category: p[10],
        spec_quality: p[11],
        spec_color: p[12],
        spec_brand: p[13],
        spec_company: p[14],
        voucher_qty: p[15],
        delivered_qty: p[16],
        matched_qty: 0,
        remaining_qty: Number(p[16]),
        locked_purchase_price: p[17],
        catalog_sale_price: p[18],
        voucher_sale_price: p[19],
        total_sale_amount: Number(p[15]) * Number(p[19]),
        payment_method: p[20],
        payment_status: p[21],
        paid_amount: p[22],
        cash_movement_id: null,
        customer_ledger_id: p[23],
        sale_id: null,
        status: p[24],
        notes: p[25],
        performed_by: p[26],
        created_at: p[27],
        updated_at: p[27],
      };
      return { rows: [row], rowCount: 1 };
    }
    if (clean.includes('FROM pos_direct_vouchers WHERE id = $1')) {
      if (options?.voucherRow) {
        return { rows: [options.voucherRow], rowCount: 1 };
      }
      // Return last inserted voucher row from queries
      return { rows: [], rowCount: 0 };
    }
    if (clean.includes('INSERT INTO pos_voucher_payments')) {
      const p = params ?? [];
      return {
        rows: [{
          id: p[0],
          organization_id: p[1],
          branch_id: p[2],
          voucher_id: p[3],
          payment_method: p[4],
          amount: p[5],
          reference_number: p[6],
          notes: p[7],
          cash_movement_id: p[8],
          customer_ledger_id: p[9],
          is_reversed: false,
          reversed_by_payment_id: null,
          performed_by: p[10],
          created_at: p[11],
        }],
        rowCount: 1,
      };
    }
    if (clean.includes('INSERT INTO pos_voucher_deliveries')) {
      const p = params ?? [];
      return {
        rows: [{
          id: p[0],
          voucher_id: p[1],
          quantity_delivered: p[2],
          customer_ledger_id: p[3],
          idempotency_key: p[4],
          performed_by: p[5],
          notes: p[6],
          created_at: p[7],
        }],
        rowCount: 1,
      };
    }
    if (clean.includes('FROM pos_voucher_deliveries WHERE voucher_id = $1 AND idempotency_key = $2')) {
      return { rows: [], rowCount: 0 };
    }
    if (clean.includes('UPDATE pos_direct_vouchers')) {
      const base = options?.voucherRow ?? {};
      return {
        rows: [{
          ...base,
          delivered_qty: clean.includes('delivered_qty = $1') ? params?.[0] : base['delivered_qty'],
          status: clean.includes("status = 'CANCELLED'") ? 'CANCELLED' : base['status'],
        }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };

  const mockClient = {
    query: handleQuery,
    release: () => {},
  };

  const mockPool = {
    connect: async () => mockClient,
    query: handleQuery,
  } as unknown as import('pg').Pool;

  return { mockPool, queries };
}

describe('Direct Advance Voucher — Service & Accounting Invariants', () => {
  it('1. Rejects initial payments on INSTANT_INVENTORY registration-only vouchers', async () => {
    const { mockPool } = makeMockPool();
    await assert.rejects(
      () =>
        createVoucher(mockPool, cashierIdentity, {
          voucher_type: 'INSTANT_INVENTORY',
          product_id: PRODUCT_ID,
          product_name: 'X680 LCD',
          locked_purchase_price: 1500,
          catalog_sale_price: 2200,
          voucher_sale_price: 2000,
          idempotency_key: 'test-idemp-1',
          payments: [{ method: 'CASH', amount: 2000 }],
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 400
    );
  });

  it('2. INSTANT_INVENTORY creates zero ledger debits/credits and zero cash movements', async () => {
    const { mockPool, queries } = makeMockPool();
    const res = await createVoucher(mockPool, cashierIdentity, {
      voucher_type: 'INSTANT_INVENTORY',
      product_id: PRODUCT_ID,
      product_name: 'X680 LCD',
      locked_purchase_price: 1500,
      catalog_sale_price: 2200,
      voucher_sale_price: 2000,
      voucher_qty: 1,
      idempotency_key: 'test-idemp-2',
    });

    assert.equal(res.voucher.voucher_type, 'INSTANT_INVENTORY');
    assert.equal(res.voucher.payment_status, 'REGISTRATION_ONLY');
    assert.equal(res.voucher.delivered_qty, 0);
    assert.equal(res.payments.length, 0);

    const ledgerInserts = queries.filter((q) => q.sql.includes('INSERT INTO customer_ledger_entries'));
    const cashInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    assert.equal(ledgerInserts.length, 0);
    assert.equal(cashInserts.length, 0);
  });

  it('3. DIRECT_ADVANCE split payment (Cash 10k + Bank 15k on 50k): posts 50k SALE debit, 25k PAYMENT credit, and 10k CASH movement only', async () => {
    const { mockPool, queries } = makeMockPool({ customerBalance: 0, customerCreditLimit: 100000 });
    const res = await createVoucher(mockPool, cashierIdentity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: CUSTOMER_ID,
      product_name: 'Infinix Display',
      voucher_qty: 1,
      locked_purchase_price: 40000,
      voucher_sale_price: 50000,
      idempotency_key: 'test-idemp-3',
      payments: [
        { method: 'CASH', amount: 10000 },
        { method: 'BANK', amount: 15000 },
      ],
    });

    assert.equal(res.voucher.voucher_type, 'DIRECT_ADVANCE');
    assert.equal(res.voucher.delivered_qty, 1);
    assert.equal(res.voucher.payment_method, 'SPLIT');
    assert.equal(res.voucher.payment_status, 'PARTIALLY_PAID');
    assert.equal(res.voucher.paid_amount, 25000);
    assert.equal(res.payments.length, 2);
    assert.equal(res.customer_balance_after, 25000);

    const cashInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    assert.equal(cashInserts.length, 1);
    assert.equal(cashInserts[0]!.params?.[3], 10000);
  });

  it('4. PRE_BOOKING starts with delivered_qty=0 and posts PAYMENT credit only; SALE debit is posted on deliverVoucher', async () => {
    const { mockPool, queries } = makeMockPool({ customerBalance: 0 });
    const created = await createVoucher(mockPool, cashierIdentity, {
      voucher_type: 'PRE_BOOKING',
      customer_id: CUSTOMER_ID,
      product_name: 'iPhone 16 Pro',
      voucher_qty: 1,
      locked_purchase_price: 40000,
      voucher_sale_price: 50000,
      idempotency_key: 'test-idemp-4',
      payments: [{ method: 'CASH', amount: 20000 }],
    });

    assert.equal(created.voucher.delivered_qty, 0);
    assert.equal(created.customer_balance_after, -20000);

    const saleDebitsAtCreate = queries.filter(
      (q) => q.sql.includes('INSERT INTO customer_ledger_entries') && q.sql.includes("'SALE'")
    );
    assert.equal(saleDebitsAtCreate.length, 0);

    // Now deliver 1 unit
    const deliverPool = makeMockPool({
      customerBalance: -20000,
      voucherRow: {
        ...created.voucher,
        id: VOUCHER_ID,
        voucher_qty: 1,
        delivered_qty: 0,
        matched_qty: 0,
        remaining_qty: 0,
        voucher_sale_price: 50000,
        status: 'PENDING_RECEIPT',
      },
    });
    const delivered = await deliverVoucher(deliverPool.mockPool, cashierIdentity, VOUCHER_ID, {
      quantity_delivered: 1,
      idempotency_key: 'deliver-idemp-4',
    });
    assert.equal(delivered.voucher.delivered_qty, 1);
    assert.equal(delivered.customer_balance_after, 30000);
  });

  it('5. Rejects cross-branch access for non-admin cashier with 403', async () => {
    const { mockPool } = makeMockPool();
    await assert.rejects(
      () =>
        createVoucher(mockPool, cashierIdentity, {
          voucher_type: 'DIRECT_ADVANCE',
          branch_id: BRANCH_ALPHA,
          customer_id: CUSTOMER_ID,
          product_name: 'Test Item',
          locked_purchase_price: 1000,
          voucher_sale_price: 1500,
          idempotency_key: 'test-idemp-5',
          payments: [{ method: 'CASH', amount: 1500 }],
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 403
    );
  });

  it('6. Rejects cancellation when voucher already has recorded payments', async () => {
    const { mockPool } = makeMockPool({
      voucherRow: {
        id: VOUCHER_ID,
        voucher_number: 'MAIN-VCH-202611-000001',
        voucher_type: 'PRE_BOOKING',
        organization_id: ORG_ID,
        branch_id: BRANCH_MAIN,
        customer_id: CUSTOMER_ID,
        customer_name_snapshot: 'Ali Khan',
        customer_phone_snapshot: null,
        product_id: null,
        product_name: 'iPhone 16 Pro',
        spec_category: null,
        spec_quality: null,
        spec_color: null,
        spec_brand: null,
        spec_company: null,
        voucher_qty: 1,
        delivered_qty: 0,
        matched_qty: 0,
        remaining_qty: 0,
        locked_purchase_price: 40000,
        catalog_sale_price: null,
        voucher_sale_price: 50000,
        total_sale_amount: 50000,
        payment_method: 'CASH',
        payment_status: 'PARTIALLY_PAID',
        paid_amount: 20000,
        cash_movement_id: null,
        customer_ledger_id: null,
        sale_id: null,
        status: 'PENDING_RECEIPT',
        notes: null,
        performed_by: USER_ID,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });

    await assert.rejects(
      () => cancelVoucher(mockPool, cashierIdentity, VOUCHER_ID, { reason: 'Changed mind' }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 400
    );
  });

  it('7. VCH-04: Rejects voucher creation without idempotency_key', async () => {
    const { mockPool } = makeMockPool();
    await assert.rejects(
      () =>
        createVoucher(mockPool, cashierIdentity, {
          voucher_type: 'INSTANT_INVENTORY',
          product_name: 'Test Product',
          locked_purchase_price: 1000,
          voucher_sale_price: 1500,
        }),
      (err: unknown) =>
        err instanceof VoucherRepoError &&
        err.statusCode === 400 &&
        err.message.includes('idempotency_key is required')
    );
  });

  it('8. VCH-02: DIRECT_ADVANCE with existing customer advance correctly sets voucher paid_amount and status PAID without cash receipt', async () => {
    // Customer has advance balance of -50000 (credit)
    const { mockPool, queries } = makeMockPool({
      customerBalance: -50000,
      customerCreditLimit: 100000,
    });
    const res = await createVoucher(mockPool, cashierIdentity, {
      voucher_type: 'DIRECT_ADVANCE',
      customer_id: CUSTOMER_ID,
      product_name: 'Samsung A55',
      voucher_qty: 1,
      locked_purchase_price: 40000,
      voucher_sale_price: 50000,
      idempotency_key: 'test-vch-02-advance',
      payments: [], // No fresh cash paid; entire amount covered by advance
    });

    assert.equal(res.voucher.voucher_type, 'DIRECT_ADVANCE');
    assert.equal(res.voucher.delivered_qty, 1);
    assert.equal(res.voucher.paid_amount, 50000, 'Voucher paid_amount must reflect advance applied');
    assert.equal(res.voucher.payment_status, 'PAID', 'Voucher status must be PAID when advance covers total');

    // Customer ledger should have SALE debit of 50000, and balance_after should be 0
    const saleDebits = queries.filter(
      (q) => q.sql.includes('INSERT INTO customer_ledger_entries') && q.sql.includes("'SALE'")
    );
    assert.equal(saleDebits.length, 1);
    assert.equal(res.customer_balance_after, 0);

    // No new payment credits or cash movements should be created
    const payCredits = queries.filter(
      (q) => q.sql.includes('INSERT INTO customer_ledger_entries') && q.sql.includes("'PAYMENT'")
    );
    const cashInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    assert.equal(payCredits.length, 0);
    assert.equal(cashInserts.length, 0);
  });

  it('9. VCH-03: deliverVoucher enforces idempotency and does not post duplicate SALE debit on replay', async () => {
    let deliveryChecked = false;
    let ledgerCount = 0;

    const mockPoolWithDelivery = {
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          const clean = sql.replace(/\s+/g, ' ').trim();
          if (clean === 'BEGIN' || clean === 'COMMIT' || clean === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
          }
          if (clean.includes('FROM pos_voucher_deliveries WHERE voucher_id = $1 AND idempotency_key = $2')) {
            if (deliveryChecked) {
              return {
                rows: [{
                  id: 'del-1',
                  voucher_id: VOUCHER_ID,
                  quantity_delivered: 1,
                  customer_ledger_id: 'ledger-del-1',
                  idempotency_key: 'del-idemp-key-1',
                  request_fingerprint: 'fa95e8f1b825e76fc8406d9a86706e2952022ef94dd1eafc73fa56ab924b2c7e',
                  performed_by: USER_ID,
                  created_at: new Date().toISOString(),
                }],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 0 };
          }
          if (clean.includes('FROM pos_direct_vouchers WHERE id = $1')) {
            return {
              rows: [{
                id: VOUCHER_ID,
                voucher_number: 'MAIN-VCH-202611-000001',
                voucher_type: 'PRE_BOOKING',
                organization_id: ORG_ID,
                branch_id: BRANCH_MAIN,
                customer_id: CUSTOMER_ID,
                voucher_qty: 1,
                delivered_qty: deliveryChecked ? 1 : 0,
                matched_qty: 0,
                voucher_sale_price: 50000,
                status: 'PENDING_RECEIPT',
              }],
              rowCount: 1,
            };
          }
          if (clean.includes('FROM customers WHERE id = $1')) {
            return { rows: [{ id: CUSTOMER_ID }], rowCount: 1 };
          }
          if (clean.includes('FROM customer_ledger_entries WHERE customer_id = $1')) {
            return { rows: [{ balance: '0' }], rowCount: 1 };
          }
          if (clean.includes('INSERT INTO customer_ledger_entries')) {
            ledgerCount++;
            return { rows: [], rowCount: 1 };
          }
          if (clean.includes('INSERT INTO pos_voucher_deliveries')) {
            deliveryChecked = true;
            return { rows: [], rowCount: 1 };
          }
          if (clean.includes('UPDATE pos_direct_vouchers')) {
            return {
              rows: [{
                id: VOUCHER_ID,
                voucher_number: 'MAIN-VCH-202611-000001',
                voucher_type: 'PRE_BOOKING',
                organization_id: ORG_ID,
                branch_id: BRANCH_MAIN,
                customer_id: CUSTOMER_ID,
                voucher_qty: 1,
                delivered_qty: 1,
                matched_qty: 0,
                voucher_sale_price: 50000,
                status: 'PENDING_RECEIPT',
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as import('pg').Pool;

    // First delivery attempt
    const firstDelivery = await deliverVoucher(mockPoolWithDelivery, cashierIdentity, VOUCHER_ID, {
      quantity_delivered: 1,
      idempotency_key: 'del-idemp-key-1',
    });
    assert.equal(firstDelivery.idempotent_replay, false);
    assert.equal(ledgerCount, 1, 'First delivery must post SALE debit');

    // Second delivery attempt with same idempotency_key
    const secondDelivery = await deliverVoucher(mockPoolWithDelivery, cashierIdentity, VOUCHER_ID, {
      quantity_delivered: 1,
      idempotency_key: 'del-idemp-key-1',
    });
    assert.equal(secondDelivery.idempotent_replay, true);
    assert.equal(ledgerCount, 1, 'Replay must NOT post duplicate SALE debit');
  });

  it('11. DEF-03: deliverVoucher rejects conflicting payload with same idempotency_key with 409 Conflict', async () => {
    let checkedFingerprint = false;
    const mockPoolFingerprint = {
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          const clean = sql.replace(/\s+/g, ' ').trim();
          if (clean === 'BEGIN' || clean === 'COMMIT' || clean === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
          }
          if (clean.includes('pg_advisory_xact_lock')) {
            return { rows: [], rowCount: 0 };
          }
          if (clean.includes('FROM pos_voucher_deliveries WHERE voucher_id = $1 AND idempotency_key = $2')) {
            return {
              rows: [{
                id: 'del-1',
                voucher_id: VOUCHER_ID,
                quantity_delivered: 1,
                customer_ledger_id: 'ledger-del-1',
                idempotency_key: 'del-conflicting-key',
                request_fingerprint: 'original-fingerprint-hash',
                performed_by: USER_ID,
                created_at: new Date().toISOString(),
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as import('pg').Pool;

    // Retry with different quantity (2 instead of 1)
    await assert.rejects(
      () =>
        deliverVoucher(mockPoolFingerprint, cashierIdentity, VOUCHER_ID, {
          quantity_delivered: 2,
          idempotency_key: 'del-conflicting-key',
        }),
      (err: unknown) =>
        err instanceof VoucherRepoError &&
        err.statusCode === 409 &&
        err.message.includes('different delivery payload')
    );
  });

  it('10. VCH-01: PRE_BOOKING allows inventory matching before physical delivery', async () => {
    let updatedVoucherMatched = 0;
    const mockPoolMatch = {
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          const clean = sql.replace(/\s+/g, ' ').trim();
          if (clean === 'BEGIN' || clean === 'COMMIT' || clean === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
          }
          if (clean.includes('FROM pos_direct_vouchers WHERE id = $1')) {
            return {
              rows: [{
                id: VOUCHER_ID,
                voucher_number: 'MAIN-VCH-202611-000001',
                voucher_type: 'PRE_BOOKING',
                organization_id: ORG_ID,
                branch_id: BRANCH_MAIN,
                customer_id: CUSTOMER_ID,
                product_id: PRODUCT_ID,
                product_name: 'iPhone 16 Pro',
                voucher_qty: 1,
                delivered_qty: 0, // Undelivered PRE_BOOKING
                matched_qty: 0,
                remaining_qty: 0,
                locked_purchase_price: 40000,
                voucher_sale_price: 50000,
                status: 'PENDING_RECEIPT',
              }],
              rowCount: 1,
            };
          }
          if (clean.includes('FROM purchase_lines pl')) {
            return {
              rows: [{
                id: 'pl-1',
                purchase_id: 'purch-1',
                product_id: PRODUCT_ID,
                quantity: '5',
                unit_cost: '40000',
                branch_id: BRANCH_MAIN,
              }],
              rowCount: 1,
            };
          }
          if (clean.includes('FROM pos_voucher_inventory_matches WHERE purchase_line_id = $1')) {
            return { rows: [{ total: '0' }], rowCount: 1 };
          }
          if (clean.includes('INSERT INTO pos_voucher_inventory_matches')) {
            return {
              rows: [{
                id: 'match-1',
                organization_id: ORG_ID,
                voucher_id: VOUCHER_ID,
                purchase_id: 'purch-1',
                purchase_line_id: 'pl-1',
                stock_movement_in_id: null,
                stock_movement_out_id: null,
                branch_id: BRANCH_MAIN,
                product_id: PRODUCT_ID,
                quantity_matched: 1,
                locked_unit_cost: 40000,
                actual_receiving_cost: 40000,
                unit_cost_discrepancy: 0,
                total_cost_discrepancy: 0,
                reconciliation_notes: null,
                matched_by: USER_ID,
                created_at: new Date().toISOString(),
              }],
              rowCount: 1,
            };
          }
          if (clean.includes('UPDATE pos_direct_vouchers')) {
            updatedVoucherMatched = 1;
            return {
              rows: [{
                id: VOUCHER_ID,
                voucher_number: 'MAIN-VCH-202611-000001',
                voucher_type: 'PRE_BOOKING',
                organization_id: ORG_ID,
                branch_id: BRANCH_MAIN,
                customer_id: CUSTOMER_ID,
                product_id: PRODUCT_ID,
                product_name: 'iPhone 16 Pro',
                voucher_qty: 1,
                delivered_qty: 0,
                matched_qty: 1,
                voucher_sale_price: 50000,
                status: 'FULFILLED',
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as import('pg').Pool;

    const res = await matchVoucherInventory(mockPoolMatch, cashierIdentity, VOUCHER_ID, {
      product_id: PRODUCT_ID,
      purchase_line_id: '00000000-0000-0000-0000-000000000088',
      quantity_matched: 1,
    });
    assert.equal(res.voucher.matched_qty, 1);
    assert.equal(updatedVoucherMatched, 1);
  });

  it('12. Rejects missing or unsupported payment method with controlled 400 (never 500)', async () => {
    const { mockPool } = makeMockPool();
    await assert.rejects(
      () =>
        createVoucher(mockPool, cashierIdentity, {
          voucher_type: 'DIRECT_ADVANCE',
          branch_id: BRANCH_MAIN,
          customer_id: CUSTOMER_ID,
          product_name: 'Screen Panel',
          voucher_qty: 1,
          locked_purchase_price: 5000,
          voucher_sale_price: 10000,
          idempotency_key: 'idem-bad-method-1',
          payments: [{ method: undefined as unknown as string, amount: 5000 }],
        }),
      (err: unknown) => err instanceof VoucherRepoError && err.statusCode === 400
    );
  });

  it('13. Full-credit DIRECT_ADVANCE (10k, paid 0): posts 10k SALE debit, 0 payment credit, 0 cash movements, ON_ACCOUNT', async () => {
    const { mockPool, queries } = makeMockPool({ customerCreditLimit: 50000, customerBalance: 0 });
    const result = await createVoucher(mockPool, cashierIdentity, {
      voucher_type: 'DIRECT_ADVANCE',
      branch_id: BRANCH_MAIN,
      customer_id: CUSTOMER_ID,
      product_name: 'Display Unit',
      voucher_qty: 1,
      locked_purchase_price: 7000,
      voucher_sale_price: 10000,
      idempotency_key: 'idem-full-credit-1',
      payments: [],
    });
    assert.equal(result.voucher.payment_status, 'ON_ACCOUNT');
    assert.equal(result.voucher.payment_method, 'CREDIT');
    assert.equal(result.voucher.paid_amount, 0);
    const cashInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    const ledgerInserts = queries.filter((q) => q.sql.includes('INSERT INTO customer_ledger_entries'));
    assert.equal(cashInserts.length, 0);
    assert.equal(ledgerInserts.length, 1);
  });

  it('14. Partial non-cash DIRECT_ADVANCE (10k, paid 4k BANK): posts 10k SALE debit, 4k PAYMENT credit, 0 physical cash movements', async () => {
    const { mockPool, queries } = makeMockPool({ customerCreditLimit: 50000, customerBalance: 0 });
    const result = await createVoucher(mockPool, cashierIdentity, {
      voucher_type: 'DIRECT_ADVANCE',
      branch_id: BRANCH_MAIN,
      customer_id: CUSTOMER_ID,
      product_name: 'Display Unit',
      voucher_qty: 1,
      locked_purchase_price: 7000,
      voucher_sale_price: 10000,
      idempotency_key: 'idem-partial-bank-1',
      payments: [{ method: 'BANK', amount: 4000, reference_number: 'TXN-99' }],
    });
    assert.equal(result.voucher.payment_status, 'PARTIALLY_PAID');
    assert.equal(result.voucher.paid_amount, 4000);
    const cashInserts = queries.filter((q) => q.sql.includes('INSERT INTO cash_movements'));
    const ledgerInserts = queries.filter((q) => q.sql.includes('INSERT INTO customer_ledger_entries'));
    assert.equal(cashInserts.length, 0);
    assert.equal(ledgerInserts.length, 2);
  });

  it('15. History integration: includes eligible pos_direct_vouchers and excludes INSTANT_INVENTORY & CANCELLED', async () => {
    const seenSql: string[] = [];
    const mockHistoryPool = {
      query: async (sql: string) => {
        seenSql.push(sql);
        if (sql.includes('COUNT(*)')) return { rows: [{ total: '1' }], rowCount: 1 };
        return {
          rows: [{
            id: VOUCHER_ID,
            type: 'sale',
            referenceId: 'MAIN-VCH-202612-000001',
            party_id: CUSTOMER_ID,
            party_name: 'Ali',
            party_type: 'customer',
            amount: 10000,
            status: 'paid',
            source: 'pos',
            createdAt: '2026-12-02T10:00:00Z',
          }],
          rowCount: 1,
        };
      },
    } as unknown as import('pg').Pool;

    const res = await listHistoryItems(mockHistoryPool, { branch_id: BRANCH_MAIN, type: 'voucher' });
    assert.equal(res.data.length, 1);
    assert.equal(res.data[0]!.referenceId, 'MAIN-VCH-202612-000001');
    const unionSql = seenSql.join('\n');
    assert.match(unionSql, /FROM pos_direct_vouchers/);
    assert.match(unionSql, /'voucher'\s+AS type/);
    assert.match(unionSql, /voucher_type != 'INSTANT_INVENTORY'/);
    assert.match(unionSql, /status != 'CANCELLED'/);
  });

  it('16. Dashboard profit summary: includes eligible voucher sales & historical COGS without double-counting', async () => {
    const mockProfitPool = {
      query: async (sql: string) => {
        if (sql.includes('FROM pos_direct_vouchers')) {
          return { rows: [{ voucher_gross_sales: '10000', voucher_cogs: '7000', voucher_invoices: '1', voucher_items_sold: '1' }], rowCount: 1 };
        }
        return { rows: [{}], rowCount: 1 };
      },
    } as unknown as import('pg').Pool;

    const summary = await getProfitSummary(mockProfitPool, { branch_id: BRANCH_MAIN, start_date: '2026-12-01', end_date: '2026-12-02' });
    assert.equal(summary.gross_sales, 10000);
    assert.equal(summary.net_sales, 10000);
    assert.equal(summary.total_cogs, 7000);
    assert.equal(summary.gross_profit, 3000);
    assert.equal(summary.total_invoices, 1);
    assert.equal(summary.total_items_sold, 1);
  });

  it('17. Sales Analytics overview: applies CTE date+branch filters to voucher_cash_received and separates cash vs credit', async () => {
    let voucherQuerySql = '';
    const mockSaPool = {
      query: async (sql: string) => {
        if (sql.includes('eligible_vouchers')) {
          voucherQuerySql = sql;
          return { rows: [{ voucher_gross_sales: '10000', voucher_cogs: '7000', voucher_invoices: '1', voucher_cash_received: '4000' }], rowCount: 1 };
        }
        if (sql.includes('FROM customer_ledger_entries')) {
          return { rows: [{ credit_sales: '10000' }], rowCount: 1 };
        }
        return { rows: [{}], rowCount: 1 };
      },
    } as unknown as import('pg').Pool;

    const overview = await getAnalyticsOverview(mockSaPool, { branch_id: BRANCH_MAIN, start_date: '2026-12-01', end_date: '2026-12-02' });
    assert.equal(overview.gross_sales, 10000);
    assert.equal(overview.total_cogs, 7000);
    assert.equal(overview.gross_profit, 3000);
    assert.equal(overview.cash_received, 4000);
    assert.equal(overview.credit_sales, 10000);
    assert.match(voucherQuerySql, /WITH eligible_vouchers AS/);
    assert.match(voucherQuerySql, /v\.branch_id = \$1/);
    assert.match(voucherQuerySql, /v\.created_at >= \$2/);
    assert.match(voucherQuerySql, /v\.created_at <= \$3/);
    assert.match(voucherQuerySql, /JOIN eligible_vouchers ev ON vp\.voucher_id = ev\.id/);
  });

  it('18. Phase 4A — Supplier DEMAND_DRAFT: persists invoice_stage=DEMAND_DRAFT with zero product/stock/ledger/cash mutations', async () => {
    const { completePurchase } = await import('../repositories/purchase.repo');
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('FROM suppliers WHERE id = $1')) {
          return { rows: [{ id: 'sup-1', name: 'Test Supplier' }], rowCount: 1 };
        }
        if (sql.includes('FROM branches WHERE id = $1')) {
          return { rows: [{ id: BRANCH_MAIN }], rowCount: 1 };
        }
        if (sql.includes('UPDATE counters')) {
          return { rows: [{ value: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool = { connect: async () => mockClient } as unknown as import('pg').Pool;

    const result = await completePurchase(
      mockPool,
      {
        supplier_id: 'sup-1',
        branch_id: BRANCH_MAIN,
        invoice_stage: 'DEMAND_DRAFT',
        lines: [{ product_name: 'X682 Charging Flex', quantity: 100, purchase_price: 250, sale_price: 350 }],
      },
      USER_ID
    );

    assert.equal(result.payment_status, 'UNPAID');
    assert.equal(result.paid_amount, 0);
    const allSql = executedSql.map((e) => e.sql).join('\n');
    assert.doesNotMatch(allSql, /INSERT INTO products/);
    assert.doesNotMatch(allSql, /INSERT INTO stock_movements/);
    assert.doesNotMatch(allSql, /INSERT INTO supplier_ledger_entries/);
    assert.doesNotMatch(allSql, /INSERT INTO cash_movements/);
    const purchaseInsert = executedSql.find((e) => e.sql.includes('INSERT INTO purchases'));
    assert.ok(purchaseInsert, 'INSERT INTO purchases must execute');
    assert.match(purchaseInsert.sql, /invoice_stage/);
    assert.ok(purchaseInsert.params.includes('DEMAND_DRAFT'));
  });

  it('19. Phase 4A — Draft partial receiving (88 of 100) + TEXT[] cast + duplicate receiving blocked with 409', async () => {
    const { updateOrReceivePurchaseDraft } = await import('../repositories/purchase.repo');
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    let currentStatus = 'DRAFT';
    let currentStage = 'DEMAND_DRAFT';

    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('FROM purchases WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [{ id: 'pur-1', purchase_number: 'PUR-000001', supplier_id: 'sup-1', branch_id: BRANCH_MAIN, status: currentStatus, invoice_stage: currentStage }],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM suppliers WHERE id = $1')) {
          return { rows: [{ id: 'sup-1', name: 'Test Supplier' }], rowCount: 1 };
        }
        if (sql.includes('FROM products WHERE id = ANY')) {
          return { rows: [{ id: 'prod-1', name: 'X682 Flex', sku: 'SKU-1' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE purchases')) {
          currentStatus = 'COMPLETED';
          currentStage = 'RECEIVED_INVENTORY';
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT average_cost FROM products')) {
          return { rows: [{ average_cost: '250' }], rowCount: 1 };
        }
        if (sql.includes('SUM(quantity)')) {
          return { rows: [{ total_qty: '0' }], rowCount: 1 };
        }
        if (sql.includes('SELECT quantity FROM stock')) {
          return { rows: [{ quantity: '88' }], rowCount: 1 };
        }
        if (sql.includes('SUM(debit) - SUM(credit)')) {
          return { rows: [{ balance: '0' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool = { connect: async () => mockClient } as unknown as import('pg').Pool;

    // Partial receive: 88 of 100
    const res = await updateOrReceivePurchaseDraft(
      mockPool,
      'pur-1',
      {
        supplier_id: 'sup-1',
        branch_id: BRANCH_MAIN,
        invoice_stage: 'RECEIVED_INVENTORY',
        lines: [{ product_id: 'prod-1', quantity: 88, unit_cost: 250, new_sale_price: 350 }],
      },
      USER_ID
    );
    assert.equal(res.total_amount, 88 * 250);
    const prodSelect = executedSql.find((e) => e.sql.includes('FROM products WHERE id = ANY'));
    assert.ok(prodSelect, 'Product lookup must execute');
    assert.match(prodSelect.sql, /ANY\(\$1::text\[\]\)/);
    assert.doesNotMatch(prodSelect.sql, /::uuid\[\]/);
    const stockUpsert = executedSql.find((e) => e.sql.includes('INSERT INTO stock '));
    assert.ok(stockUpsert, 'Stock upsert must execute');
    assert.equal(stockUpsert.params[2], 88);

    // Repeated receive attempt must be blocked with 409 Conflict
    await assert.rejects(
      () =>
        updateOrReceivePurchaseDraft(
          mockPool,
          'pur-1',
          {
            supplier_id: 'sup-1',
            branch_id: BRANCH_MAIN,
            invoice_stage: 'RECEIVED_INVENTORY',
            lines: [{ product_id: 'prod-1', quantity: 88, unit_cost: 250 }],
          },
          USER_ID
        ),
      (err: any) => err?.statusCode === 409
    );
  });

  it('20. Phase 4A — POS Voucher persists supplier_id & supplier_invoice_number in SQL', async () => {
    const db = makeMockPool({ customerBalance: 0 });
    await createVoucher(
      db.mockPool,
      cashierIdentity,
      {
        voucher_type: 'DIRECT_ADVANCE',
        branch_id: BRANCH_MAIN,
        customer_id: CUSTOMER_ID,
        product_name: 'X682 Charging Flex',
        voucher_qty: 1,
        locked_purchase_price: 250,
        voucher_sale_price: 350,
        supplier_id: 'sup-99',
        supplier_invoice_number: 'SUP-INV-777',
        payments: [{ method: 'CASH', amount: 350 }],
        idempotency_key: 'idem-sup-attr-01',
      }
    );

    const voucherInsert = db.queries.find((q) => q.sql.includes('INSERT INTO pos_direct_vouchers'));
    assert.ok(voucherInsert, 'INSERT INTO pos_direct_vouchers must execute');
    assert.match(voucherInsert.sql, /supplier_id,\s*supplier_invoice_number/);
    assert.ok((voucherInsert.params ?? []).includes('sup-99'));
    assert.ok((voucherInsert.params ?? []).includes('SUP-INV-777'));
  });

  it('21. Gap A — completePurchase (Path 1) uses ANY($1::text[]) for existing product_id lookup', async () => {
    const { completePurchase } = await import('../repositories/purchase.repo');
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('FROM suppliers WHERE id = $1')) {
          return { rows: [{ id: 'sup-1', name: 'Test Supplier' }], rowCount: 1 };
        }
        if (sql.includes('FROM branches WHERE id = $1')) {
          return { rows: [{ id: BRANCH_MAIN }], rowCount: 1 };
        }
        if (sql.includes('FROM products WHERE id = ANY')) {
          return { rows: [{ id: PRODUCT_ID, name: 'Oppo A54', sku: 'SKU-54', average_cost: '1500', sale_price: '1700' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE counters')) {
          return { rows: [{ value: 2 }], rowCount: 1 };
        }
        if (sql.includes('SELECT average_cost FROM products')) {
          return { rows: [{ average_cost: '1500' }], rowCount: 1 };
        }
        if (sql.includes('SUM(quantity)')) {
          return { rows: [{ total_qty: '0' }], rowCount: 1 };
        }
        if (sql.includes('SELECT quantity FROM stock')) {
          return { rows: [{ quantity: '5' }], rowCount: 1 };
        }
        if (sql.includes('SUM(debit) - SUM(credit)')) {
          return { rows: [{ balance: '0' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool = { connect: async () => mockClient } as unknown as import('pg').Pool;

    const res = await completePurchase(
      mockPool,
      {
        supplier_id: 'sup-1',
        branch_id: BRANCH_MAIN,
        lines: [{ product_id: PRODUCT_ID, quantity: 5, unit_cost: 1560, new_sale_price: 1700 }],
      },
      USER_ID
    );

    assert.equal(res.total_amount, 5 * 1560);
    const prodSelect = executedSql.find((e) => e.sql.includes('FROM products WHERE id = ANY'));
    assert.ok(prodSelect, 'completePurchase product lookup must execute');
    assert.match(prodSelect.sql, /ANY\(\$1::text\[\]\)/);
    assert.doesNotMatch(prodSelect.sql, /::uuid\[\]/);
    assert.deepEqual(prodSelect.params, [[PRODUCT_ID]]);
  });

  it('22. Gap B — SupplierRepo.getSupplierDetail uses ANY($1::text[]) for purchase_lines lookup', async () => {
    const { SupplierRepo } = await import('../repositories/supplier.repo');
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('FROM suppliers WHERE id = $1')) {
          return {
            rows: [{
              id: 'sup-1', supplier_code: 'SUP-001', name: 'Test Supplier',
              phone: '03001234567', alternate_phone: null, email: null, address: null,
              notes: null, credit_limit: '0', is_active: true,
              created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM purchases') && sql.includes('ORDER BY created_at DESC LIMIT 10')) {
          return {
            rows: [
              { id: 'pur-1', purchase_number: 'PUR-000001', total_amount: '5000', paid_amount: '0', credit_amount: '5000', payment_status: 'UNPAID', status: 'COMPLETED', notes: null, created_at: '2026-12-01T00:00:00Z' },
              { id: 'pur-2', purchase_number: 'PUR-000002', total_amount: '3000', paid_amount: '3000', credit_amount: '0', payment_status: 'PAID', status: 'COMPLETED', notes: null, created_at: '2026-12-02T00:00:00Z' },
            ],
            rowCount: 2,
          };
        }
        if (sql.includes('FROM purchase_lines')) {
          return {
            rows: [
              { purchase_id: 'pur-1', id: 'pl-1', product_name_snapshot: 'Oppo A54', sku_snapshot: 'SKU-54', quantity: '5', unit_cost: '1000', line_total: '5000' },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as import('pg').Pool;

    const repo = new SupplierRepo(mockPool);
    const detail = await repo.getSupplierDetail('sup-1');
    assert.ok(detail, 'Supplier detail must be returned');
    assert.equal(detail.recent_purchases.length, 2);
    assert.equal(detail.recent_purchases[0]!.lines.length, 1);

    const linesQuery = executedSql.find((e) => e.sql.includes('FROM purchase_lines'));
    assert.ok(linesQuery, 'purchase_lines query must execute');
    assert.match(linesQuery.sql, /WHERE purchase_id = ANY\(\$1::text\[\]\)/);
    assert.doesNotMatch(linesQuery.sql, /::uuid\[\]/);
    assert.deepEqual(linesQuery.params, [['pur-1', 'pur-2']]);
  });

  it('23. Gap C1 — getLowStockItems uses WHERE p.is_active = 1 on INTEGER schema', async () => {
    const modPath = require.resolve('../repositories/product.repo');
    delete require.cache[modPath];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getLowStockItems } = require(modPath) as typeof import('../repositories/product.repo');

    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const integerPool = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              { column_name: 'category_id', data_type: 'text' },
              { column_name: 'is_active', data_type: 'integer' },
            ],
            rowCount: 2,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as import('pg').Pool;

    await getLowStockItems(integerPool, BRANCH_MAIN);
    const q = executedSql.find((e) => e.sql.includes('FROM products p'));
    assert.ok(q, 'Low-stock query must execute for INTEGER schema');
    assert.match(q.sql, /WHERE p\.is_active = 1/);
    assert.doesNotMatch(q.sql, /WHERE p\.is_active = TRUE/);
    assert.deepEqual(q.params, [BRANCH_MAIN]);
  });

  it('24. Gap C2 — getLowStockItems uses WHERE p.is_active = TRUE on BOOLEAN schema', async () => {
    const modPath = require.resolve('../repositories/product.repo');
    delete require.cache[modPath];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getLowStockItems } = require(modPath) as typeof import('../repositories/product.repo');

    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const boolPool = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              { column_name: 'category_id', data_type: 'text' },
              { column_name: 'is_active', data_type: 'boolean' },
            ],
            rowCount: 2,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as import('pg').Pool;

    await getLowStockItems(boolPool, BRANCH_MAIN);
    const q = executedSql.find((e) => e.sql.includes('FROM products p'));
    assert.ok(q, 'Low-stock query must execute for BOOLEAN schema');
    assert.match(q.sql, /WHERE p\.is_active = TRUE/);
    assert.doesNotMatch(q.sql, /WHERE p\.is_active = 1/);
    assert.deepEqual(q.params, [BRANCH_MAIN]);
  });

  it('25. BLK-02 — listPurchases returns invoice_stage and batch-loaded purchase_lines using ANY($1::text[])', async () => {
    const { listPurchases } = await import('../repositories/purchase.repo');
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('FROM purchases p')) {
          return {
            rows: [
              {
                id: 'pur-draft-1', purchase_number: 'PUR-000010', supplier_id: 'sup-1',
                supplier_name: 'Niazi Wholesale', branch_id: BRANCH_MAIN,
                subtotal: '25000', discount: '0', total_amount: '25000',
                paid_amount: '0', credit_amount: '25000', payment_status: 'UNPAID',
                status: 'DRAFT', invoice_stage: 'DEMAND_DRAFT', notes: null,
                performed_by: USER_ID, created_at: '2026-12-03T10:00:00Z',
                updated_at: '2026-12-03T10:00:00Z', payment_method: 'CREDIT', account_id: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM purchase_lines')) {
          return {
            rows: [
              {
                id: 'pl-10', purchase_id: 'pur-draft-1', product_id: PRODUCT_ID,
                product_name_snapshot: 'X682 Charging Flex', sku_snapshot: 'SKU-682',
                quantity: '100', unit_cost: '250', discount: '0', line_total: '25000',
                created_at: '2026-12-03T10:00:00Z',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as import('pg').Pool;

    const list = await listPurchases(mockPool, { branch_id: BRANCH_MAIN });
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, 'pur-draft-1');
    assert.equal(list[0]!.invoice_stage, 'DEMAND_DRAFT');
    assert.equal(list[0]!.items?.length, 1);
    assert.equal(list[0]!.items![0]!.quantity, 100);

    const linesQuery = executedSql.find((e) => e.sql.includes('FROM purchase_lines'));
    assert.ok(linesQuery, 'purchase_lines batch query must execute');
    assert.match(linesQuery.sql, /WHERE purchase_id = ANY\(\$1::text\[\]\)/);
    assert.doesNotMatch(linesQuery.sql, /::uuid\[\]/);
    assert.deepEqual(linesQuery.params, [['pur-draft-1']]);
  });

  it('26. BLK-04 — Cashier & Manager voucher new_product persists pending_admin_review = true', async () => {
    const { isOrgAdmin } = await import('../auth');
    const managerIdentity: RequestIdentity = { ...cashierIdentity, role: 'MANAGER' };
    assert.equal(isOrgAdmin(cashierIdentity), false);
    assert.equal(isOrgAdmin(managerIdentity), false);

    for (const [idx, actor] of [cashierIdentity, managerIdentity].entries()) {
      const db = makeMockPool({ customerBalance: 0 });
      await createVoucher(db.mockPool, actor, {
        voucher_type: 'DIRECT_ADVANCE',
        branch_id: BRANCH_MAIN,
        customer_id: CUSTOMER_ID,
        product_name: 'X682 Charging Flex',
        voucher_qty: 1,
        locked_purchase_price: 250,
        voucher_sale_price: 350,
        new_product: {
          name: 'X682 Charging Flex',
          sku: `PRD-BLK04-${idx}`,
          purchase_price: 250,
          catalog_sale_price: 350,
          open_stock: 5,
        },
        payments: [{ method: 'CASH', amount: 350 }],
        idempotency_key: `idem-blk04-nonadmin-${idx}`,
      });

      const prodInsert = db.queries.find((q) => q.sql.includes('INSERT INTO products'));
      assert.ok(prodInsert, `INSERT INTO products must execute for ${actor.role}`);
      assert.match(prodInsert.sql, /pending_admin_review/);
      assert.equal(prodInsert.params?.[16], true, `${actor.role} must set pending_admin_review = true`);
    }
  });

  it('27. BLK-04 — Org Admin voucher new_product persists pending_admin_review = false', async () => {
    const { isOrgAdmin } = await import('../auth');
    const orgAdminIdentity: RequestIdentity = { ...cashierIdentity, role: 'ADMIN' };
    assert.equal(isOrgAdmin(orgAdminIdentity), true);

    const db = makeMockPool({ customerBalance: 0 });
    await createVoucher(db.mockPool, orgAdminIdentity, {
      voucher_type: 'DIRECT_ADVANCE',
      branch_id: BRANCH_MAIN,
      customer_id: CUSTOMER_ID,
      product_name: 'X682 Charging Flex Admin',
      voucher_qty: 1,
      locked_purchase_price: 250,
      voucher_sale_price: 350,
      new_product: {
        name: 'X682 Charging Flex Admin',
        sku: 'PRD-BLK04-ADM',
        purchase_price: 250,
        catalog_sale_price: 350,
        open_stock: 5,
      },
      payments: [{ method: 'CASH', amount: 350 }],
      idempotency_key: 'idem-blk04-admin-1',
    });

    const prodInsert = db.queries.find((q) => q.sql.includes('INSERT INTO products'));
    assert.ok(prodInsert, 'INSERT INTO products must execute for Org Admin');
    assert.match(prodInsert.sql, /pending_admin_review/);
    assert.equal(prodInsert.params?.[16], false, 'Org Admin must set pending_admin_review = false');
  });

  it('28. BLK-04 — updateProduct clears pending_admin_review ONLY when clearPendingReview=true (Org Admin)', async () => {
    const { updateProduct } = await import('../repositories/product.repo');
    const makeProductPool = () => {
      const executed: Array<{ sql: string; params: unknown[] }> = [];
      const row = {
        id: PRODUCT_ID, name: 'X682 Flex', normalized_name: 'x682 flex', sku: 'SKU-1',
        barcode: null, category_id: '00000000-0000-0000-0000-000000000010',
        brand_id: null, company_id: null, quality_id: null, color_id: null,
        unit_id: '00000000-0000-0000-0000-000000000020',
        purchase_price: 250, average_cost: 250, sale_price: 350,
        low_stock_threshold: 2, description: null, is_active: true,
        pending_admin_review: true,
        created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
      };
      const mockClient = {
        query: async (sql: string, params: unknown[] = []) => {
          executed.push({ sql, params });
          if (sql.includes('SELECT') && sql.includes('FROM products WHERE id = $1 FOR UPDATE')) {
            return { rows: [row], rowCount: 1 };
          }
          if (sql.includes('UPDATE products SET')) {
            return { rows: [{ ...row, pending_admin_review: params[17] ? false : row.pending_admin_review }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      };
      const pool = {
        connect: async () => mockClient,
        query: async (sql: string) => {
          if (sql.includes('information_schema.columns')) {
            return { rows: [{ column_name: 'category_id', data_type: 'text' }, { column_name: 'is_active', data_type: 'boolean' }], rowCount: 2 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as import('pg').Pool;
      return { pool, executed };
    };

    // Org Admin (clearPendingReview: true) -> clears flag
    const adminRun = makeProductPool();
    const adminRes = await updateProduct(adminRun.pool, PRODUCT_ID, { sale_price: 360 }, { clearPendingReview: true });
    const adminUpdate = adminRun.executed.find((e) => e.sql.includes('UPDATE products SET'));
    assert.ok(adminUpdate, 'UPDATE products must execute for Org Admin');
    assert.match(adminUpdate.sql, /pending_admin_review = CASE WHEN \$18::boolean THEN FALSE ELSE pending_admin_review END/);
    assert.equal(adminUpdate.params[17], true);
    assert.equal(adminRes.pending_admin_review, false);

    // Non-Admin (clearPendingReview: false) -> cannot clear flag
    const nonAdminRun = makeProductPool();
    const nonAdminRes = await updateProduct(nonAdminRun.pool, PRODUCT_ID, { sale_price: 360 }, { clearPendingReview: false });
    const nonAdminUpdate = nonAdminRun.executed.find((e) => e.sql.includes('UPDATE products SET'));
    assert.ok(nonAdminUpdate, 'UPDATE products must execute for non-Admin');
    assert.equal(nonAdminUpdate.params[17], false);
    assert.equal(nonAdminRes.pending_admin_review, true);
  });
});
