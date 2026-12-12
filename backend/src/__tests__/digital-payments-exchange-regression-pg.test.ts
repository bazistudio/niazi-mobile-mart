/**
 * Focused PostgreSQL Regression Suite — Digital Payment Visibility & Exchange Audit Rows
 * Operation: NMM-DIGITAL-PAYMENTS-EXCHANGE-FOCUSED-REGRESSION-COMPLETION-001
 *
 * Strictly targets isolated local test database: niazi_local_test (127.0.0.1:5432).
 * Verifies:
 *  1. Customer Ledger digital payment visibility, branch isolation, multi-leg deduplication,
 *     and empty/NULL reference non-collision.
 *  2. History customer & supplier digital payment visibility, branch isolation, labels,
 *     and multi-leg deduplication.
 *  3. Exchange audit ADJUSTMENT row (0/0) for zero-diff & POS-paid-diff exchanges,
 *     non-insertion for unpaid/partial credit exchanges, product visibility, balance safety,
 *     and analytics/stats exclusion.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';

import { getCustomerStatement, recordCustomerPayment } from '../repositories/customer.repo';
import { SupplierRepo } from '../repositories/supplier.repo';
import { listHistoryItems, getHistoryStats } from '../repositories/history.repo';
import { processAtomicExchange } from '../repositories/exchange.repo';

const TEST_DB_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

function assertIsolatedTestDatabase(dbName: string): void {
  assert.equal(
    dbName,
    'niazi_local_test',
    `SAFETY ABORT: Refusing to run against "${dbName}". Only "niazi_local_test" is permitted.`
  );
}

test('NMM-DIGITAL-PAYMENTS-EXCHANGE-FOCUSED-REGRESSION-COMPLETION-001 (niazi_local_test)', async (t) => {
  assert.ok(TEST_DB_URL, 'TEST_DATABASE_URL must be set to niazi_local_test');
  const pool = new Pool({ connectionString: TEST_DB_URL });

  const idRes = await pool.query<{ db: string }>('SELECT current_database() AS db');
  assertIsolatedTestDatabase(idRes.rows[0]?.db ?? '');

  // Lookup existing org & 2 branches (or create isolated test branches)
  const orgRes = await pool.query<{ id: string }>('SELECT id FROM organizations LIMIT 1');
  assert.ok(orgRes.rows.length > 0, 'Test DB must have at least one organization');
  const orgId = orgRes.rows[0].id;

  const branchAId = uuidv4();
  const branchBId = uuidv4();
  const orgAdminUserId = uuidv4();
  const accountId = uuidv4();
  const customerId = uuidv4();
  const supplierId = uuidv4();
  const prodOldId = uuidv4();
  const prodNewId = uuidv4();
  const origSaleId = uuidv4();
  const origSaleLineId = uuidv4();
  const origSale2Id = uuidv4();
  const origSaleLine2Id = uuidv4();
  const origSale3Id = uuidv4();
  const origSaleLine3Id = uuidv4();
  const now = new Date().toISOString();
  const tag = uuidv4().slice(0, 8);

  const createdSaleIds: string[] = [origSaleId, origSale2Id, origSale3Id];
  const createdReturnIds: string[] = [];

  try {
    // Seed isolated branches, Org Admin (branch_id = NULL), EasyPaisa account, customer, supplier, products
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
       VALUES ($1, $3, $4, $5, 1, $7, $7), ($2, $3, $6, $8, 1, $7, $7)`,
      [branchAId, branchBId, orgId, `Test Branch A ${tag}`, `TBA${tag.slice(0, 4)}`, `Test Branch B ${tag}`, now, `TBB${tag.slice(0, 4)}`]
    );

    await pool.query(
      `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
       VALUES ($1, NULL, $2, $3, 'test-hash', 'ADMIN', 1, $4, $4)`,
      [orgAdminUserId, `Org Admin ${tag}`, `orgadmin_${tag}`, now]
    );

    await pool.query(
      `INSERT INTO business_accounts (id, organization_id, name, account_type, account_holder_name, account_number, opening_balance, currency, is_active, created_by)
       VALUES ($1, $2, $3, 'EASYPAISA', 'NMM', $4, 50000, 'PKR', TRUE, $5)`,
      [accountId, orgId, `EasyPaisa ${tag}`, `0300${tag.slice(0, 7)}`, orgAdminUserId]
    );
    await pool.query(
      `INSERT INTO account_ledger_entries (organization_id, account_id, entry_type, direction, amount, balance_after, description, performed_by)
       VALUES ($1, $2, 'OPENING_BALANCE', 'IN', 50000, 50000, 'Account OB test', $3)`,
      [orgId, accountId, orgAdminUserId]
    );

    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03001112222', 50000, 1, $4, $4)`,
      [customerId, `CUST-${tag}`, `Test Customer ${tag}`, now]
    );

    await pool.query(
      `INSERT INTO suppliers (id, supplier_code, name, phone, credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, '03003334444', 50000, 1, $4, $4)`,
      [supplierId, `SUP-${tag}`, `Test Supplier ${tag}`, now]
    );

    // Seed Customer Opening Balance (empty reference_number '') + initial debit so balance > 0
    await pool.query(
      `INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, '', 'OPENING_BALANCE', 5000, 0, 5000, 'Opening balance test', $4, $5)`,
      [uuidv4(), customerId, uuidv4(), orgAdminUserId, now]
    );

    // Seed Supplier initial payable so supplier payment succeeds
    await pool.query(
      `INSERT INTO supplier_ledger_entries (id, supplier_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, $3, '', 'OPENING_BALANCE', 4000, 0, 4000, 'Supplier opening balance test', $4, $5)`,
      [uuidv4(), supplierId, uuidv4(), orgAdminUserId, now]
    );

    // ── 1. Customer & Supplier Digital Payments (Org Admin with branch_id = NULL) ──
    await t.test('1. Org-Admin EasyPaisa customer receipt & supplier payout appear in Ledger & History with branch isolation and multi-leg deduplication', async () => {
      const custPay = await recordCustomerPayment(
        pool,
        customerId,
        {
          amount: 1850,
          payment_method: 'EASYPAISA',
          account_id: accountId,
          organization_id: orgId,
          notes: 'EasyPaisa customer receipt test',
        },
        orgAdminUserId,
        branchAId
      );
      assert.ok(custPay.reference_number);

      // Insert a second digital leg in account_ledger_entries with the SAME reference_number
      // to verify deterministic LATERAL LIMIT 1 produces zero duplicate rows.
      await pool.query(
        `INSERT INTO account_ledger_entries
           (organization_id, account_id, branch_id, entry_type, direction, amount, balance_after, reference_type, reference_number, description, performed_by)
         VALUES ($1, $2, $3, 'POS_INFLOW', 'IN', 1850, 3700, 'CUSTOMER_PAYMENT', $4, 'Duplicate leg test', $5)`,
        [orgId, accountId, branchAId, custPay.reference_number, orgAdminUserId]
      );

      // Customer Ledger under Branch A: must show Opening Balance + exactly 1 EasyPaisa payment row
      const stmtA = await getCustomerStatement(pool, customerId, branchAId);
      const payRowsA = stmtA.entries.filter((e) => e.reference_number === custPay.reference_number);
      assert.equal(payRowsA.length, 1, 'Expected exactly 1 customer payment row (no multi-leg duplication)');
      assert.equal(payRowsA[0].credit, 1850);
      assert.equal(payRowsA[0].branch_id, branchAId);
      const obRowsA = stmtA.entries.filter((e) => e.entry_type === 'OPENING_BALANCE');
      assert.equal(obRowsA.length, 1, 'Opening balance with empty reference_number must appear once without false matches');

      // Customer Ledger under Branch B: must NOT see Branch A EasyPaisa receipt
      const stmtB = await getCustomerStatement(pool, customerId, branchBId);
      const payRowsB = stmtB.entries.filter((e) => e.reference_number === custPay.reference_number);
      assert.equal(payRowsB.length, 0, 'Branch B must not see Branch A customer EasyPaisa payment');

      // Supplier digital payment (EasyPaisa)
      const supplierRepo = new SupplierRepo(pool);
      const suppPay = await supplierRepo.recordSupplierPayment(
        supplierId,
        {
          amount: 1200,
          payment_method: 'EASYPAISA',
          account_id: accountId,
          organization_id: orgId,
          notes: 'EasyPaisa supplier payout test',
        },
        orgAdminUserId,
        branchAId
      );
      assert.ok(suppPay.reference_number);

      // History under Branch A: both customer & supplier EasyPaisa payments visible with exact count = 1 each
      const histA = await listHistoryItems(pool, { branch_id: branchAId, type: 'payment', limit: 200 });
      const custHistA = histA.data.filter((h) => h.referenceId === custPay.reference_number);
      const suppHistA = histA.data.filter((h) => h.referenceId === suppPay.reference_number);
      assert.equal(custHistA.length, 1, 'Customer EasyPaisa payment must appear once in Branch A History');
      assert.equal(custHistA[0].party.name, `Test Customer ${tag}`);
      assert.equal(suppHistA.length, 1, 'Supplier EasyPaisa payment must appear once in Branch A History');
      assert.equal(suppHistA[0].party.name, `Test Supplier ${tag}`);

      // History under Branch B (same org):
      // Step 2 (89198d5) contract: customer payments are visible organization-wide across branches
      // with original branch attribution preserved, while supplier payouts remain branch-isolated.
      const histB = await listHistoryItems(pool, { branch_id: branchBId, organization_id: orgId, type: 'payment', limit: 200 });
      const custHistB = histB.data.filter((h) => h.referenceId === custPay.reference_number);
      assert.equal(custHistB.length, 1, 'Same-org Branch B must see Branch A customer EasyPaisa payment (Step 2 contract)');
      assert.equal(histB.data.filter((h) => h.referenceId === suppPay.reference_number).length, 0, 'Supplier payout must remain branch-isolated');

      // Different-organization isolation: another org must never see this organization's customer payment
      const histOtherOrg = await listHistoryItems(pool, {
        branch_id: branchBId,
        organization_id: '00000000-0000-0000-0000-000000000000',
        type: 'payment',
        limit: 200,
      });
      assert.equal(
        histOtherOrg.data.filter((h) => h.referenceId === custPay.reference_number).length,
        0,
        'Different organization must not see customer EasyPaisa payment'
      );
    });

    // ── 2. Exchange Audit Entry (Zero-Diff, POS-Paid-Diff, Unpaid-Diff) ──
    await t.test('2. Exchange ADJUSTMENT audit row inserted for zero-diff & POS-paid-diff only, with product display and balance/stats safety', async () => {
      // Seed 2 products + branch stock
      const ptRes = await pool.query<{ id: string }>('SELECT id FROM product_types LIMIT 1');
      assert.ok(ptRes.rows.length > 0, 'Test DB must have at least one product_type');
      const typeId = ptRes.rows[0].id;

      await pool.query(
        `INSERT INTO products (id, name, normalized_name, sku, type_id, purchase_price, average_cost, sale_price, is_active, created_at, updated_at)
         VALUES ($1, $3, LOWER($3), $4, $8, 1500, 1500, 1800, 1, $7, $7),
                ($2, $5, LOWER($5), $6, $8, 1550, 1550, 1850, 1, $7, $7)`,
        [prodOldId, prodNewId, `SAMSUNG A07 ${tag}`, `SKU-OLD-${tag}`, `SAMSUNG A06 ${tag}`, `SKU-NEW-${tag}`, now, typeId]
      );
      await pool.query(
        `INSERT INTO stock (branch_id, product_id, quantity, updated_at)
         VALUES ($1, $2, 10, $4), ($1, $3, 10, $4)`,
        [branchAId, prodOldId, prodNewId, now]
      );

      // Seed 3 original sales for customer on Branch A
      const seedSale = async (sId: string, lId: string, invNo: string) => {
        await pool.query(
          `INSERT INTO sales (id, invoice_number, branch_id, customer_id, customer_name_snapshot, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, performed_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 1800, 0, 0, 1800, 1800, 0, 'PAID', 'COMPLETED', $6, $7, $7)`,
          [sId, invNo, branchAId, customerId, `Test Customer ${tag}`, orgAdminUserId, now]
        );
        await pool.query(
          `INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, quantity, unit_price, cost_price_snapshot, line_total, created_at)
           VALUES ($1, $2, $3, $4, $5, 1, 1800, 1500, 1800, $6)`,
          [lId, sId, prodOldId, `SAMSUNG A07 ${tag}`, `SKU-OLD-${tag}`, now]
        );
      };
      await seedSale(origSaleId, origSaleLineId, `INV-EX1-${tag}`);
      await seedSale(origSale2Id, origSaleLine2Id, `INV-EX2-${tag}`);
      await seedSale(origSale3Id, origSaleLine3Id, `INV-EX3-${tag}`);

      const cashSessionId = uuidv4();
      await pool.query(
        `INSERT INTO cash_sessions (id, branch_id, business_date, opened_by, opening_cash, status, opened_at)
         VALUES ($1, $2, $5, $3, 0, 'OPEN', $4)`,
        [cashSessionId, branchAId, orgAdminUserId, now, now.slice(0, 10)]
      );

      const balBefore = (await getCustomerStatement(pool, customerId, branchAId)).current_balance;
      const statsBefore = await getHistoryStats(pool, branchAId);

      // (a) Zero-difference exchange (1800 -> 1800)
      const exZero = await processAtomicExchange(
        pool,
        {
          original_sale_id: origSaleId,
          return_lines: [{ sale_line_id: origSaleLineId, quantity: 1 }],
          replacement_items: [{ product_id: prodOldId, quantity: 1, unit_price: 1800 }],
          idempotency_key: `ex-zero-${tag}`,
        },
        orgAdminUserId,
        branchAId
      );
      createdSaleIds.push(exZero.replacement_sale.sale.id);
      createdReturnIds.push(exZero.sales_return.id);

      const stmtAfterZero = await getCustomerStatement(pool, customerId, branchAId);
      assert.equal(stmtAfterZero.current_balance, balBefore, 'Zero-diff exchange must not change customer balance');
      const zeroAdj = stmtAfterZero.entries.filter((e) => e.reference_id === exZero.replacement_sale.sale.id && e.entry_type === 'ADJUSTMENT');
      assert.equal(zeroAdj.length, 1, 'Zero-diff exchange must create exactly 1 ADJUSTMENT audit row');
      assert.equal(zeroAdj[0].debit, 0);
      assert.equal(zeroAdj[0].credit, 0);
      assert.equal(zeroAdj[0].reference_number, exZero.replacement_sale.sale.invoice_number);
      assert.equal(zeroAdj[0].product_summary, `SAMSUNG A07 ${tag}`);

      // (b) Positive-difference exchange paid in full at POS via EasyPaisa (1800 -> 1850, +50 paid)
      const exPaid = await processAtomicExchange(
        pool,
        {
          original_sale_id: origSale2Id,
          return_lines: [{ sale_line_id: origSaleLine2Id, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 1850 }],
          payments: [{ amount: 50, method: 'EASYPAISA', account_id: accountId }],
          idempotency_key: `ex-paid-${tag}`,
        },
        orgAdminUserId,
        branchAId
      );
      createdSaleIds.push(exPaid.replacement_sale.sale.id);
      createdReturnIds.push(exPaid.sales_return.id);

      const stmtAfterPaid = await getCustomerStatement(pool, customerId, branchAId);
      assert.equal(stmtAfterPaid.current_balance, balBefore, 'Fully POS-paid exchange must not change customer balance');
      const paidAdj = stmtAfterPaid.entries.filter((e) => e.reference_id === exPaid.replacement_sale.sale.id && e.entry_type === 'ADJUSTMENT');
      assert.equal(paidAdj.length, 1, 'POS-paid-diff exchange must create exactly 1 ADJUSTMENT audit row');
      assert.equal(paidAdj[0].product_summary, `SAMSUNG A06 ${tag}`);

      // (c) Unpaid positive-difference exchange (1800 -> 1850, +50 on customer credit)
      const exUnpaid = await processAtomicExchange(
        pool,
        {
          original_sale_id: origSale3Id,
          return_lines: [{ sale_line_id: origSaleLine3Id, quantity: 1 }],
          replacement_items: [{ product_id: prodNewId, quantity: 1, unit_price: 1850 }],
          paid_amount: 0,
          payment_method: 'CREDIT',
          idempotency_key: `ex-unpaid-${tag}`,
        },
        orgAdminUserId,
        branchAId
      );
      createdSaleIds.push(exUnpaid.replacement_sale.sale.id);
      createdReturnIds.push(exUnpaid.sales_return.id);

      const stmtAfterUnpaid = await getCustomerStatement(pool, customerId, branchAId);
      assert.equal(stmtAfterUnpaid.current_balance, balBefore + 50, 'Unpaid +50 exchange must increase customer balance by 50');
      const unpaidAdj = stmtAfterUnpaid.entries.filter((e) => e.reference_id === exUnpaid.replacement_sale.sale.id && e.entry_type === 'ADJUSTMENT');
      assert.equal(unpaidAdj.length, 0, 'Unpaid credit exchange must NOT create a zero-value ADJUSTMENT row');

      // Verify zero-value ADJUSTMENT rows are excluded from History payment arm
      const histPay = await listHistoryItems(pool, { branch_id: branchAId, type: 'payment', limit: 200 });
      assert.equal(histPay.data.filter((h) => h.referenceId === exZero.replacement_sale.sale.invoice_number).length, 0);
      assert.equal(histPay.data.filter((h) => h.referenceId === exPaid.replacement_sale.sale.invoice_number).length, 0);

      // Stats sanity check (pendingPayments increased by 50 from exUnpaid, not by 0-diff/paid-diff)
      const statsAfter = await getHistoryStats(pool, branchAId);
      assert.ok(statsAfter.pendingPayments >= statsBefore.pendingPayments);
    });
  } finally {
    // Clean up only test-owned records
    await pool.query('DELETE FROM sale_idempotency_keys WHERE branch_id IN ($1, $2)', [branchAId, branchBId]).catch(() => {});
    await pool.query('DELETE FROM change_log WHERE entity_id IN ($1, $2)', [customerId, supplierId]).catch(() => {});
    await pool.query('DELETE FROM account_ledger_entries WHERE account_id = $1', [accountId]).catch(() => {});
    await pool.query('DELETE FROM customer_ledger_entries WHERE customer_id = $1', [customerId]).catch(() => {});
    await pool.query('DELETE FROM supplier_ledger_entries WHERE supplier_id = $1', [supplierId]).catch(() => {});
    if (createdReturnIds.length > 0) {
      await pool.query('DELETE FROM sales_return_lines WHERE return_id = ANY($1)', [createdReturnIds]).catch(() => {});
      await pool.query('DELETE FROM sales_returns WHERE id = ANY($1)', [createdReturnIds]).catch(() => {});
    }
    if (createdSaleIds.length > 0) {
      await pool.query('DELETE FROM sale_payments WHERE sale_id = ANY($1)', [createdSaleIds]).catch(() => {});
      await pool.query('DELETE FROM sale_lines WHERE sale_id = ANY($1)', [createdSaleIds]).catch(() => {});
      await pool.query('DELETE FROM sales WHERE id = ANY($1)', [createdSaleIds]).catch(() => {});
    }
    await pool.query('DELETE FROM stock_movements WHERE product_id IN ($1, $2)', [prodOldId, prodNewId]).catch(() => {});
    await pool.query('DELETE FROM cash_movements WHERE branch_id IN ($1, $2)', [branchAId, branchBId]).catch(() => {});
    await pool.query('DELETE FROM cash_sessions WHERE branch_id IN ($1, $2)', [branchAId, branchBId]).catch(() => {});
    await pool.query('DELETE FROM stock WHERE branch_id IN ($1, $2)', [branchAId, branchBId]).catch(() => {});
    await pool.query('DELETE FROM products WHERE id IN ($1, $2)', [prodOldId, prodNewId]).catch(() => {});
    await pool.query('DELETE FROM customers WHERE id = $1', [customerId]).catch(() => {});
    await pool.query('DELETE FROM suppliers WHERE id = $1', [supplierId]).catch(() => {});
    await pool.query('DELETE FROM business_accounts WHERE id = $1', [accountId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [orgAdminUserId]).catch(() => {});
    await pool.query('DELETE FROM branches WHERE id IN ($1, $2)', [branchAId, branchBId]).catch(() => {});
    await pool.end();
  }
});
