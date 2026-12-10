/**
 * Step 3A: Exchange Credit-Difference Remediation — Isolated DB-Free Regression Tests
 * Operation: NMM-STEP-3A-EXCHANGE-CREDIT-DIFFERENCE-REMEDIATION-001
 *
 * Strictly database-free: exercises real `processAtomicExchange()` with an in-memory stub
 * Pool/PoolClient that records all SQL writes (customer_ledger_entries, sale_payments,
 * cash_movements, sales UPDATE). Zero PostgreSQL connections.
 *
 * Covers:
 *   1. Higher-value replacement (2600 -> 2700, diff +100) with explicit CREDIT-only dto.payments
 *      and undefined legacy fields -> NO synthetic CASH, NO cash_movements, +100 customer ledger debit,
 *      balance 15600 -> 15700, replacement sale UNPAID.
 *   2. Higher-value replacement with explicit CASH allocation (100) -> CASH sale_payment + cash_movement,
 *      no customer ledger debit, PAID.
 *   3. Higher-value replacement with explicit digital (EASYPAISA) allocation (100) -> EASYPAISA sale_payment,
 *      NO cash_movements, no customer ledger debit, PAID.
 *   4. Mixed CREDIT (60) + CASH (40) on +100 diff -> 40 CASH sale_payment + 40 cash_movement,
 *      +60 customer ledger debit (15600 -> 15660), PARTIALLY_PAID.
 *   5. Equal-value exchange (2600 -> 2600, diff 0) -> no artificial debit/credit or cash_movements.
 *   6. Lower-value replacement (2600 -> 2500, diff -100, refund CREDIT) -> -100 credit to customer ledger
 *      (15600 -> 15500), no cash_movements.
 *   7. Legacy payment_method='CASH' without dto.payments -> legacy fallback preserved (100 CASH).
 *   8. Legacy payment_method='CREDIT' without dto.payments -> +100 customer ledger debit, no CASH.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { processAtomicExchange } from '../repositories/exchange.repo.js';

interface RecordedWrites {
  customerLedgerInserts: Array<{ entry_type: string; debit: number; credit: number; balance_after: number; description: string }>;
  salePaymentInserts: Array<{ amount: number; payment_method: string; notes: string | null }>;
  cashMovementInserts: Array<{ direction: string; amount: number; payment_method: string }>;
  saleStatusUpdates: Array<{ paid_amount: number; payment_status: string }>;
}

function makeExchangeStubPool(opts: {
  initialCustomerBalance: number;
  originalUnitPrice: number;
  replacementUnitPrice: number;
}) {
  const writes: RecordedWrites = {
    customerLedgerInserts: [],
    salePaymentInserts: [],
    cashMovementInserts: [],
    saleStatusUpdates: [],
  };

  let counterVal = 15;
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      const s = sql.trim();

      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }

      // Idempotency check
      if (s.includes('FROM exchange_requests') || s.includes('FROM sales WHERE idempotency_key')) {
        return { rows: [], rowCount: 0 };
      }

      // Original sale lookup
      if (s.includes('FROM sales') && (s.includes('WHERE id = $1') || s.includes('FOR UPDATE'))) {
        return {
          rows: [
            {
              id: 'orig-sale-14',
              invoice_number: 'MAIN-U01-202612-000014',
              branch_id: 'branch-main',
              customer_id: 'cust-1',
              customer_name_snapshot: 'Test Customer',
              customer_phone_snapshot: '03001234567',
              total_amount: opts.originalUnitPrice,
              paid_amount: 0,
              payment_status: 'UNPAID',
              sale_status: 'COMPLETED',
            },
          ],
          rowCount: 1,
        };
      }

      // Original sale lines
      if (s.includes('FROM sale_lines')) {
        return {
          rows: [
            {
              id: 'orig-line-1',
              sale_id: 'orig-sale-14',
              product_id: 'prod-8plus',
              product_name_snapshot: '8plusSale',
              sku_snapshot: 'SKU-8P',
              quantity: 1,
              unit_price: opts.originalUnitPrice,
              cost_price_snapshot: 2000,
              discount: 0,
              line_total: opts.originalUnitPrice,
            },
          ],
          rowCount: 1,
        };
      }

      // Prior returned qty
      if (s.includes('FROM sales_return_lines')) {
        return { rows: [{ returned_qty: '0' }], rowCount: 1 };
      }

      // Replacement product lookup
      if (s.includes('FROM products')) {
        return {
          rows: [
            {
              id: 'prod-8g',
              name: '8GSale',
              sku: 'SKU-8G',
              sale_price: opts.replacementUnitPrice,
              purchase_price: 2100,
              average_cost: 2100,
              cost_price: 2100,
              is_active: 1,
            },
          ],
          rowCount: 1,
        };
      }

      // Stock update returning previous_stock / new_stock
      if (s.startsWith('UPDATE stock') || s.startsWith('INSERT INTO stock')) {
        return { rows: [{ previous_stock: 10, new_stock: 10, quantity: 10 }], rowCount: 1 };
      }

      // Inventory stock check
      if (s.includes('FROM stock') || s.includes('FROM branch_stock') || s.includes('FROM branch_inventory') || s.includes('FROM inventory')) {
        return { rows: [{ id: 'stk-1', quantity: 10, stock: 10, stock_qty: 10 }], rowCount: 1 };
      }

      // Branch lookup
      if (s.includes('FROM branches')) {
        return { rows: [{ id: 'branch-main', code: 'MAIN', name: 'Main Branch', organization_id: 'org-1' }], rowCount: 1 };
      }

      // Customer lookup
      if (s.includes('FROM customers')) {
        return {
          rows: [{ id: 'cust-1', name: 'Test Customer', phone: '03001234567', credit_limit: 500000, is_active: 1 }],
          rowCount: 1,
        };
      }

      // Counter increment
      if (s.includes('UPDATE counters') || s.includes('INSERT INTO counters')) {
        counterVal += 1;
        return { rows: [{ value: counterVal }], rowCount: 1 };
      }

      // Open cash session check
      if (s.includes('FROM cash_sessions')) {
        return { rows: [{ id: 'sess-main-1' }], rowCount: 1 };
      }

      // Customer balance sum
      if (s.includes('SUM(debit) - SUM(credit)') && s.includes('customer_ledger_entries')) {
        return { rows: [{ bal: String(opts.initialCustomerBalance), balance: String(opts.initialCustomerBalance) }], rowCount: 1 };
      }

      // Record customer_ledger_entries INSERT
      if (s.startsWith('INSERT INTO customer_ledger_entries')) {
        // Exchange debit INSERT: [id, customerId, replacementSaleId, invoiceNumber, remainingCredit, newBal, desc, userId, now]
        // Exchange credit refund INSERT: [id, customerId, returnId, returnNumber, refundAmount, newBal, desc, userId, now]
        if (s.includes("'SALE'")) {
          writes.customerLedgerInserts.push({
            entry_type: 'SALE',
            debit: Number(params[4]),
            credit: 0,
            balance_after: Number(params[5]),
            description: String(params[6]),
          });
        } else if (s.includes("'RETURN'")) {
          writes.customerLedgerInserts.push({
            entry_type: 'RETURN',
            debit: 0,
            credit: Number(params[4]),
            balance_after: Number(params[5]),
            description: String(params[6]),
          });
        }
        return { rows: [], rowCount: 1 };
      }

      // Record sale_payments INSERT
      if (s.startsWith('INSERT INTO sale_payments')) {
        const isOffset = s.includes("'OTHER'");
        writes.salePaymentInserts.push({
          amount: Number(params[2]),
          payment_method: isOffset ? 'OTHER' : String(params[3]),
          notes: isOffset ? String(params[4]) : (params[5] as string | null) ?? null,
        });
        return { rows: [], rowCount: 1 };
      }

      // Record cash_movements INSERT
      if (s.startsWith('INSERT INTO cash_movements')) {
        const isOut = s.includes("'OUT'");
        writes.cashMovementInserts.push({
          direction: isOut ? 'OUT' : 'IN',
          amount: Number(params[3]),
          payment_method: 'CASH',
        });
        return { rows: [], rowCount: 1 };
      }

      // Record sales payment_status UPDATE
      if (s.startsWith('UPDATE sales') && s.includes('payment_status')) {
        writes.saleStatusUpdates.push({
          paid_amount: Number(params[0]),
          payment_status: String(params[2]),
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 1 };
    },
    release: () => {
      /* no-op */
    },
  };

  const pool = {
    connect: async () => client,
    query: client.query,
  } as unknown as Pool;

  return { pool, writes };
}

test('1. Higher-value replacement (2600 -> 2700) with explicit CREDIT-only dto.payments posts +100 receivable debit and ZERO synthetic CASH', async () => {
  const { pool, writes } = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2700,
  });

  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2700 }],
      payments: [{ method: 'CREDIT', amount: 100 }],
    },
    'user-1',
    'branch-main'
  );

  // Zero CASH tender synthesized
  const cashSalePayments = writes.salePaymentInserts.filter((p) => p.payment_method === 'CASH');
  assert.equal(cashSalePayments.length, 0, 'Must NOT create any CASH sale_payment for CREDIT-only allocation');
  assert.equal(writes.cashMovementInserts.length, 0, 'Must NOT create any cash_movements for CREDIT-only allocation');

  // Exactly one +100 customer receivable debit -> 15600 + 100 = 15700
  assert.equal(writes.customerLedgerInserts.length, 1);
  assert.equal(writes.customerLedgerInserts[0]!.entry_type, 'SALE');
  assert.equal(writes.customerLedgerInserts[0]!.debit, 100);
  assert.equal(writes.customerLedgerInserts[0]!.credit, 0);
  assert.equal(writes.customerLedgerInserts[0]!.balance_after, 15700);
  assert.equal(result.customer_balance_after, 15700);
  assert.equal(result.replacement_sale.sale.payment_status, 'UNPAID');
});

test('2. Higher-value replacement (2600 -> 2700) with explicit CASH allocation records 100 CASH and zero ledger debit', async () => {
  const { pool, writes } = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2700,
  });

  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2700 }],
      payments: [{ method: 'CASH', amount: 100 }],
    },
    'user-1',
    'branch-main'
  );

  assert.equal(writes.customerLedgerInserts.length, 0);
  assert.equal(writes.cashMovementInserts.length, 1);
  assert.equal(writes.cashMovementInserts[0]!.amount, 100);
  assert.equal(result.replacement_sale.sale.payment_status, 'PAID');
});

test('3. Higher-value replacement (2600 -> 2700) with explicit EASYPAISA records digital payment and zero cash_movements', async () => {
  const { pool, writes } = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2700,
  });

  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2700 }],
      payments: [{ method: 'EASYPAISA', amount: 100 }],
    },
    'user-1',
    'branch-main'
  );

  const digitalPayments = writes.salePaymentInserts.filter((p) => p.payment_method === 'EASYPAISA');
  assert.equal(digitalPayments.length, 1);
  assert.equal(digitalPayments[0]!.amount, 100);
  assert.equal(writes.cashMovementInserts.length, 0);
  assert.equal(writes.customerLedgerInserts.length, 0);
  assert.equal(result.replacement_sale.sale.payment_status, 'PAID');
});

test('4. Mixed CREDIT (60) + CASH (40) on +100 diff records 40 CASH and +60 customer receivable debit', async () => {
  const { pool, writes } = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2700,
  });

  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2700 }],
      payments: [
        { method: 'CREDIT', amount: 60 },
        { method: 'CASH', amount: 40 },
      ],
    },
    'user-1',
    'branch-main'
  );

  assert.equal(writes.cashMovementInserts.length, 1);
  assert.equal(writes.cashMovementInserts[0]!.amount, 40);
  assert.equal(writes.customerLedgerInserts.length, 1);
  assert.equal(writes.customerLedgerInserts[0]!.debit, 60);
  assert.equal(writes.customerLedgerInserts[0]!.balance_after, 15660);
  assert.equal(result.replacement_sale.sale.payment_status, 'PARTIALLY_PAID');
});

test('5. Equal-value exchange (2600 -> 2600) creates zero cash_movements and zero ledger debits', async () => {
  const { pool, writes } = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2600,
  });

  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2600 }],
    },
    'user-1',
    'branch-main'
  );

  assert.equal(writes.cashMovementInserts.length, 0);
  assert.equal(writes.customerLedgerInserts.length, 0);
  assert.equal(result.replacement_sale.sale.payment_status, 'PAID');
});

test('6. Lower-value replacement (2600 -> 2500, refund CREDIT) credits -100 to customer ledger (15600 -> 15500)', async () => {
  const { pool, writes } = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2500,
  });

  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2500 }],
      refund_method: 'CREDIT',
    },
    'user-1',
    'branch-main'
  );

  assert.equal(writes.cashMovementInserts.length, 0);
  assert.equal(writes.customerLedgerInserts.length, 1);
  assert.equal(writes.customerLedgerInserts[0]!.entry_type, 'RETURN');
  assert.equal(writes.customerLedgerInserts[0]!.credit, 100);
  assert.equal(writes.customerLedgerInserts[0]!.balance_after, 15500);
  assert.equal(result.customer_balance_after, 15500);
});

test('7 & 8. Legacy payment_method fallback preserved when dto.payments is omitted', async () => {
  const cashRun = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2700,
  });
  await processAtomicExchange(
    cashRun.pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2700 }],
      payment_method: 'CASH',
    },
    'user-1',
    'branch-main'
  );
  assert.equal(cashRun.writes.cashMovementInserts.length, 1);
  assert.equal(cashRun.writes.cashMovementInserts[0]!.amount, 100);

  const creditRun = makeExchangeStubPool({
    initialCustomerBalance: 15600,
    originalUnitPrice: 2600,
    replacementUnitPrice: 2700,
  });
  await processAtomicExchange(
    creditRun.pool,
    {
      original_sale_id: 'orig-sale-14',
      idempotency_key: `idem-exchange-${Math.random().toString(36).slice(2)}`,
      return_lines: [{ sale_line_id: 'orig-line-1', quantity: 1 }],
      replacement_items: [{ product_id: 'prod-8g', quantity: 1, unit_price: 2700 }],
      payment_method: 'CREDIT',
    },
    'user-1',
    'branch-main'
  );
  assert.equal(creditRun.writes.cashMovementInserts.length, 0);
  assert.equal(creditRun.writes.customerLedgerInserts.length, 1);
  assert.equal(creditRun.writes.customerLedgerInserts[0]!.debit, 100);
  assert.equal(creditRun.writes.customerLedgerInserts[0]!.balance_after, 15700);
});
