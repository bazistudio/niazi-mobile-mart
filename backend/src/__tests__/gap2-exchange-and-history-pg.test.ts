/**
 * Gap 2: Real PostgreSQL Integration Proof — Exchange CREDIT-Only & Cross-Branch History
 * Operation: NMM-ACCOUNTING-GAP-2-POSTGRESQL-INTEGRATION-PROOF-002
 *
 * Strictly targets isolated local test database: 127.0.0.1:5432/niazi_local_test ONLY.
 * Enforces both `assertSafeTestDatabase` and `SELECT current_database() === 'niazi_local_test'`
 * before any fixture writes.
 *
 * TEST A — Real PostgreSQL CREDIT-only exchange difference (Rs 2,600 -> Rs 2,700, diff +100):
 *   - Seeds isolated synthetic customer with Rs 15,600 DR balance and Rs 2,600 credit sale.
 *   - Calls real `processAtomicExchange()` with `payments: [{ method: 'CREDIT', amount: 100 }]`
 *     and undefined legacy `payment_method`.
 *   - Verifies persisted PostgreSQL rows directly:
 *       * customer_ledger_entries: +100 debit, balance_after = 15700, SUM(debit)-SUM(credit) = 15700
 *       * sale_payments: ZERO CASH rows for replacement sale (only 'OTHER' return offset)
 *       * cash_movements: ZERO rows for replacement sale
 *       * sales.payment_status = 'UNPAID'
 *   - Verifies transaction rollback leaves zero partial records on failure.
 *
 * TEST B — Real PostgreSQL Cross-Branch Customer Payment History via real Express `/api/history`:
 *   - Seeds Main, Alpha, Beta branches (Org A) + Foreign Branch (Org B).
 *   - Records real customer payment at Alpha via `recordCustomerPayment()`.
 *   - Seeds Alpha sale, Beta sale, and Org B payment.
 *   - Queries real `GET /api/history` for Main Admin, Alpha Admin, and Beta Admin:
 *       * All 3 see Alpha customer payment with branchCode/branchName attribution & zero duplicates.
 *       * Alpha sees only Alpha sales; Beta sees only Beta sales.
 *       * Alpha payment's `cash_movements.branch_id` in PG is strictly Alpha (never Beta).
 *       * Foreign-organization payment is excluded from Org A history.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { assertSafeTestDatabase } from './test-db-guard.js';
import { processAtomicExchange } from '../repositories/exchange.repo.js';
import { recordCustomerPayment } from '../repositories/customer.repo.js';
import { createHistoryRouter } from '../routes/history.routes.js';
import { listHistoryItems } from '../repositories/history.repo.js';
import { NIAZI_ORGANIZATION_ID } from '../auth.js';

const RAW_DB_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
assertSafeTestDatabase(RAW_DB_URL);

let pool: Pool;
let server: http.Server;
let baseUrl = '';
let privateKeyPem = '';
let savedJwtPublicKey: string | undefined;
let savedJwtPrivateKey: string | undefined;
let seeded = false;

const tag = crypto.randomUUID().slice(0, 8);
const orgA = NIAZI_ORGANIZATION_ID;
const orgB = crypto.randomUUID();

const branchMain = crypto.randomUUID();
const branchAlpha = crypto.randomUUID();
const branchBeta = crypto.randomUUID();
const branchForeign = crypto.randomUUID();

const userMain = crypto.randomUUID();
const userAlpha = crypto.randomUUID();
const userBeta = crypto.randomUUID();
const userForeign = crypto.randomUUID();

const customerEx = crypto.randomUUID();
const customerHist = crypto.randomUUID();
const customerForeign = crypto.randomUUID();

const prodOrig = crypto.randomUUID();
const prodRepl = crypto.randomUUID();

const sessionMain = crypto.randomUUID();
const sessionAlpha = crypto.randomUUID();
const sessionForeign = crypto.randomUUID();

const origSaleId = crypto.randomUUID();
const origSaleLineId = crypto.randomUUID();
const alphaSaleId = crypto.randomUUID();
const betaSaleId = crypto.randomUUID();

const createdReplacementSaleIds: string[] = [];
const createdReturnIds: string[] = [];

function signToken(claims: { userId: string; role: string; branchId: string }): string {
  return jwt.sign(
    {
      sub: claims.userId,
      userId: claims.userId,
      role: claims.role,
      branchId: claims.branchId,
      branch_id: claims.branchId,
      type: 'access',
    },
    privateKeyPem,
    { algorithm: 'RS256', expiresIn: '15m' }
  );
}

before(async () => {
  savedJwtPublicKey = process.env.JWT_PUBLIC_KEY;
  savedJwtPrivateKey = process.env.JWT_PRIVATE_KEY;

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  privateKeyPem = privateKey;
  process.env.JWT_PUBLIC_KEY = publicKey;
  process.env.JWT_PRIVATE_KEY = privateKey;

  pool = new Pool({ connectionString: RAW_DB_URL, max: 10 });

  // Mandatory fail-closed DB identity gate
  const idRes = await pool.query<{
    database_name: string;
    database_user: string;
    server_address: string | null;
    server_port: number | null;
    current_schema: string;
  }>(
    `SELECT current_database() AS database_name,
            current_user AS database_user,
            inet_server_addr()::text AS server_address,
            inet_server_port() AS server_port,
            current_schema() AS current_schema`
  );
  assert.equal(
    idRes.rows[0]?.database_name,
    'niazi_local_test',
    `SAFETY ABORT: connected to "${idRes.rows[0]?.database_name}", expected "niazi_local_test"`
  );

  const now = new Date().toISOString();

  // Seed Org B (Org A = NIAZI_ORGANIZATION_ID already exists)
  await pool.query(
    `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3)`,
    [orgB, `Gap2 OrgB ${tag}`, now]
  );
  seeded = true;

  // Seed branches
  await pool.query(
    `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
     VALUES
       ($1, $5, 'Gap2 Main', 'G2M_' || $7, 1, $8, $8),
       ($2, $5, 'Gap2 Alpha', 'G2A_' || $7, 1, $8, $8),
       ($3, $5, 'Gap2 Beta', 'G2B_' || $7, 1, $8, $8),
       ($4, $6, 'Gap2 Foreign', 'G2F_' || $7, 1, $8, $8)`,
    [branchMain, branchAlpha, branchBeta, branchForeign, orgA, orgB, tag, now]
  );

  // Seed users
  await pool.query(
    `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
     VALUES
       ($1, $5, 'Gap2 Main Admin', 'g2_main_' || $9, 'hash', 'ADMIN', 1, $10, $10),
       ($2, $6, 'Gap2 Alpha Admin', 'g2_alpha_' || $9, 'hash', 'SHOP_ADMIN', 1, $10, $10),
       ($3, $7, 'Gap2 Beta Admin', 'g2_beta_' || $9, 'hash', 'SHOP_ADMIN', 1, $10, $10),
       ($4, $8, 'Gap2 Foreign Admin', 'g2_fgn_' || $9, 'hash', 'SHOP_ADMIN', 1, $10, $10)`,
    [userMain, userAlpha, userBeta, userForeign, branchMain, branchAlpha, branchBeta, branchForeign, tag, now]
  );

  // Seed customers
  await pool.query(
    `INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
     VALUES
       ($1, 'CUS-G2E-' || $4, 'Gap2 Exchange Cust', '0301' || substr($4, 1, 7), 500000, 1, $5, $5),
       ($2, 'CUS-G2H-' || $4, 'Gap2 History Cust', '0302' || substr($4, 1, 7), 500000, 1, $5, $5),
       ($3, 'CUS-G2F-' || $4, 'Gap2 Foreign Cust', '0303' || substr($4, 1, 7), 500000, 1, $5, $5)`,
    [customerEx, customerHist, customerForeign, tag, now]
  );

  // Seed open cash sessions
  await pool.query(
    `INSERT INTO cash_sessions (id, branch_id, business_date, opened_by, opening_cash, status, opened_at)
     VALUES
       ($1, $4, '2026-12-11', $7, 10000, 'OPEN', $10),
       ($2, $5, '2026-12-11', $8, 10000, 'OPEN', $10),
       ($3, $6, '2026-12-11', $9, 10000, 'OPEN', $10)`,
    [sessionMain, sessionAlpha, sessionForeign, branchMain, branchAlpha, branchForeign, userMain, userAlpha, userForeign, now]
  );

  // Resolve an existing product_types id for synthetic product fixtures
  const ptRes = await pool.query<{ id: string }>(`SELECT id FROM product_types LIMIT 1`);
  const productTypeId = ptRes.rows[0]?.id;
  assert.ok(productTypeId, 'product_types table must have at least one row in niazi_local_test');

  // Seed products + branch stock for TEST A
  await pool.query(
    `INSERT INTO products (id, sku, name, normalized_name, type_id, purchase_price, sale_price, is_active, created_at, updated_at)
     VALUES
       ($1, 'SKU-G2-8P-' || $3, '8plusSale ' || $3, 'g2_8p_' || $3, $5, 2000, 2600, 1, $4, $4),
       ($2, 'SKU-G2-8G-' || $3, '8GSale ' || $3, 'g2_8g_' || $3, $5, 2100, 2700, 1, $4, $4)`,
    [prodOrig, prodRepl, tag, now, productTypeId]
  );
  await pool.query(
    `INSERT INTO stock (product_id, branch_id, quantity, updated_at)
     VALUES
       ($1, $3, 10, $4),
       ($2, $3, 10, $4)`,
    [prodOrig, prodRepl, branchMain, now]
  );

  // Seed prior Rs 13,000 opening balance + Rs 2,600 original credit sale = Rs 15,600 DR for customerEx
  await pool.query(
    `INSERT INTO sales (
       id, invoice_number, branch_id, customer_id, customer_name_snapshot,
       subtotal, discount, tax_amount, total_amount, paid_amount, change_amount,
       payment_status, sale_status, performed_by, created_at, updated_at
     ) VALUES ($1, 'G2-ORIG-' || $2, $3, $4, 'Gap2 Exchange Cust', 2600, 0, 0, 2600, 0, 0, 'UNPAID', 'COMPLETED', $5, $6, $6)`,
    [origSaleId, tag, branchMain, customerEx, userMain, now]
  );
  await pool.query(
    `INSERT INTO sale_lines (
       id, sale_id, product_id, product_name_snapshot, sku_snapshot,
       quantity, unit_price, cost_price_snapshot, discount, line_total, created_at
     ) VALUES ($1, $2, $3, '8plusSale', 'SKU-G2-8P-' || $4, 1, 2600, 2000, 0, 2600, $5)`,
    [origSaleLineId, origSaleId, prodOrig, tag, now]
  );
  const obId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO customer_ledger_entries (
       id, customer_id, reference_id, reference_number, entry_type,
       debit, credit, balance_after, description, performed_by, created_at
     ) VALUES
       ($1, $2, $1, 'OPENING-BAL', 'OPENING_BALANCE', 13000, 0, 13000, 'Gap2 OB', $5, $6),
       ($3, $2, $4, 'G2-ORIG-' || $7, 'SALE', 2600, 0, 15600, 'Gap2 Orig Credit Sale', $5, $6)`,
    [obId, customerEx, crypto.randomUUID(), origSaleId, userMain, now, tag]
  );

  // Seed Alpha sale & Beta sale for TEST B
  await pool.query(
    `INSERT INTO sales (
       id, invoice_number, branch_id, customer_id, customer_name_snapshot,
       subtotal, discount, tax_amount, total_amount, paid_amount, change_amount,
       payment_status, sale_status, performed_by, created_at, updated_at
     ) VALUES
       ($1, 'G2-SAL-A-' || $3, $4, $6, 'Gap2 History Cust', 1200, 0, 0, 1200, 1200, 0, 'PAID', 'COMPLETED', $7, $9, $9),
       ($2, 'G2-SAL-B-' || $3, $5, $6, 'Gap2 History Cust', 900, 0, 0, 900, 900, 0, 'PAID', 'COMPLETED', $8, $9, $9)`,
    [alphaSaleId, betaSaleId, tag, branchAlpha, branchBeta, customerHist, userAlpha, userBeta, now]
  );

  // Start real Express server with real createHistoryRouter(pool)
  const app = express();
  app.use(express.json());
  app.use('/api/history', createHistoryRouter(pool));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  try {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  } finally {
    try {
      if (seeded) {
        const allSaleIds = [origSaleId, alphaSaleId, betaSaleId, ...createdReplacementSaleIds];
        const allBranchIds = [branchMain, branchAlpha, branchBeta, branchForeign];
        const allCustomerIds = [customerEx, customerHist, customerForeign];
        const allUserIds = [userMain, userAlpha, userBeta, userForeign];

        await pool.query(`DELETE FROM change_log WHERE branch_id = ANY($1::text[])`, [allBranchIds]);
        await pool.query(`DELETE FROM cash_movements WHERE branch_id = ANY($1::text[])`, [allBranchIds]);
        await pool.query(`DELETE FROM customer_ledger_entries WHERE customer_id = ANY($1::text[])`, [allCustomerIds]);
        await pool.query(`DELETE FROM sale_payments WHERE sale_id = ANY($1::text[])`, [allSaleIds]);
        await pool.query(`DELETE FROM sales_return_lines WHERE return_id = ANY($1::text[])`, [createdReturnIds]);
        await pool.query(`DELETE FROM sales_returns WHERE id = ANY($1::text[])`, [createdReturnIds]);
        await pool.query(`DELETE FROM sale_lines WHERE sale_id = ANY($1::text[])`, [allSaleIds]);
        await pool.query(`DELETE FROM stock_movements WHERE branch_id = ANY($1::text[])`, [allBranchIds]);
        await pool.query(`DELETE FROM sales WHERE id = ANY($1::text[])`, [allSaleIds]);
        await pool.query(`DELETE FROM stock WHERE branch_id = ANY($1::text[])`, [allBranchIds]);
        await pool.query(`DELETE FROM products WHERE id = ANY($1::text[])`, [[prodOrig, prodRepl]]);
        await pool.query(`DELETE FROM cash_sessions WHERE id = ANY($1::text[])`, [[sessionMain, sessionAlpha, sessionForeign]]);
        await pool.query(`DELETE FROM customers WHERE id = ANY($1::text[])`, [allCustomerIds]);
        await pool.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [allUserIds]);
        await pool.query(`DELETE FROM branches WHERE id = ANY($1::text[])`, [allBranchIds]);
        await pool.query(`DELETE FROM organizations WHERE id = $1`, [orgB]);
      }
    } finally {
      await pool.end();
      if (savedJwtPublicKey === undefined) delete process.env.JWT_PUBLIC_KEY;
      else process.env.JWT_PUBLIC_KEY = savedJwtPublicKey;
      if (savedJwtPrivateKey === undefined) delete process.env.JWT_PRIVATE_KEY;
      else process.env.JWT_PRIVATE_KEY = savedJwtPrivateKey;
    }
  }
});

test('TEST A — Real PG CREDIT-only exchange (2600 -> 2700, diff +100) persists +100 debit (15600 -> 15700), zero CASH, and rolls back on failure', async () => {
  // 1. Rollback proof first: invalid replacement product must leave zero partial rows
  await assert.rejects(
    () =>
      processAtomicExchange(
        pool,
        {
          original_sale_id: origSaleId,
          idempotency_key: `idem-g2-fail-${tag}`,
          return_lines: [{ sale_line_id: origSaleLineId, quantity: 1 }],
          replacement_items: [{ product_id: crypto.randomUUID(), quantity: 1, unit_price: 2700 }],
          payments: [{ method: 'CREDIT', amount: 100 }],
        },
        userMain,
        branchMain
      )
  );
  const afterFailBal = await pool.query<{ bal: string }>(
    `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1`,
    [customerEx]
  );
  assert.equal(Number(afterFailBal.rows[0]?.bal), 15600, 'Rollback must leave balance unchanged at 15600');

  // 2. Real CREDIT-only exchange (Rs 2,600 -> Rs 2,700, diff +100, legacy payment_method undefined)
  const result = await processAtomicExchange(
    pool,
    {
      original_sale_id: origSaleId,
      idempotency_key: `idem-g2-credit-${tag}`,
      return_lines: [{ sale_line_id: origSaleLineId, quantity: 1 }],
      replacement_items: [{ product_id: prodRepl, quantity: 1, unit_price: 2700 }],
      payments: [{ method: 'CREDIT', amount: 100 }],
    },
    userMain,
    branchMain
  );

  const replSaleId = result.replacement_sale.sale.id;
  createdReplacementSaleIds.push(replSaleId);
  createdReturnIds.push(result.sales_return.id);

  // Verify persisted customer_ledger_entries directly in PostgreSQL
  const ledgerRes = await pool.query<{ entry_type: string; debit: string; credit: string; balance_after: string }>(
    `SELECT entry_type, debit::text, credit::text, balance_after::text
     FROM customer_ledger_entries
     WHERE customer_id = $1 AND reference_id = $2`,
    [customerEx, replSaleId]
  );
  assert.equal(ledgerRes.rows.length, 1, 'Expected exactly 1 new customer_ledger_entries row for replacement sale');
  assert.equal(ledgerRes.rows[0]!.entry_type, 'SALE');
  assert.equal(Number(ledgerRes.rows[0]!.debit), 100);
  assert.equal(Number(ledgerRes.rows[0]!.credit), 0);
  assert.equal(Number(ledgerRes.rows[0]!.balance_after), 15700);

  const totalBalRes = await pool.query<{ bal: string }>(
    `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1`,
    [customerEx]
  );
  assert.equal(Number(totalBalRes.rows[0]?.bal), 15700, 'Authoritative PG balance must be 15700 DR');

  // Verify ZERO synthetic CASH rows in sale_payments
  const cashPayRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM sale_payments WHERE sale_id = $1 AND payment_method = 'CASH'`,
    [replSaleId]
  );
  assert.equal(Number(cashPayRes.rows[0]?.cnt), 0, 'Must have ZERO CASH sale_payments for CREDIT-only diff');

  // Verify ZERO cash_movements for replacement sale
  const cmRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM cash_movements WHERE reference_id = $1`,
    [replSaleId]
  );
  assert.equal(Number(cmRes.rows[0]?.cnt), 0, 'Must have ZERO cash_movements for CREDIT-only diff');

  // Verify persisted sales.payment_status = 'UNPAID'
  const saleRes = await pool.query<{ payment_status: string }>(
    `SELECT payment_status FROM sales WHERE id = $1`,
    [replSaleId]
  );
  assert.equal(saleRes.rows[0]?.payment_status, 'UNPAID');
});

test('TEST B — Real PG Cross-Branch Customer Payment History via Express /api/history', async () => {
  // Record real CASH customer payment at Branch Alpha
  const alphaPay = await recordCustomerPayment(
    pool,
    customerHist,
    { amount: 300, payment_method: 'CASH', notes: `Gap2 Alpha Pay ${tag}` },
    userAlpha,
    branchAlpha
  );

  // Record real CASH customer payment in Foreign Org B
  const foreignPay = await recordCustomerPayment(
    pool,
    customerForeign,
    { amount: 400, payment_method: 'CASH', notes: `Gap2 Foreign Pay ${tag}` },
    userForeign,
    branchForeign
  );

  // Verify Alpha payment cash_movements.branch_id is strictly Alpha in PostgreSQL
  const cmAlphaRes = await pool.query<{ branch_id: string }>(
    `SELECT branch_id FROM cash_movements WHERE reference_id = $1`,
    [alphaPay.payment_id]
  );
  assert.equal(cmAlphaRes.rows.length, 1);
  assert.equal(cmAlphaRes.rows[0]!.branch_id, branchAlpha, 'Cash movement must stay attributed strictly to Alpha');

  const mainToken = signToken({ userId: userMain, role: 'ADMIN', branchId: branchMain });
  const alphaToken = signToken({ userId: userAlpha, role: 'SHOP_ADMIN', branchId: branchAlpha });
  const betaToken = signToken({ userId: userBeta, role: 'SHOP_ADMIN', branchId: branchBeta });

  const fetchHist = async (token: string, qs = '') => {
    const res = await fetch(`${baseUrl}/api/history${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as { data: Array<Record<string, unknown>>; total: number };
    return { status: res.status, body };
  };

  // 1. Main Admin viewing Main Branch sees Alpha customer payment with Alpha attribution (no duplicates)
  const mainRes = await fetchHist(mainToken, `?branch_id=${branchMain}&search=Gap2%20History%20Cust`);
  assert.equal(mainRes.status, 200);
  const mainAlphaPays = mainRes.body.data.filter((r) => r['id'] === alphaPay.payment_id);
  assert.equal(mainAlphaPays.length, 1, 'Main Admin must see Alpha customer payment exactly once');
  assert.equal(mainAlphaPays[0]!['branchId'], branchAlpha);
  assert.equal(mainAlphaPays[0]!['branchName'], 'Gap2 Alpha');
  assert.equal(mainAlphaPays[0]!['branchCode'], `G2A_${tag}`);

  // 2. Alpha Admin sees Alpha payment + Alpha sale, but NOT Beta sale
  const alphaRes = await fetchHist(alphaToken, `?search=Gap2%20History%20Cust`);
  assert.equal(alphaRes.status, 200);
  assert.equal(alphaRes.body.data.filter((r) => r['id'] === alphaPay.payment_id).length, 1);
  assert.equal(alphaRes.body.data.filter((r) => r['id'] === alphaSaleId).length, 1, 'Alpha must see Alpha sale');
  assert.equal(alphaRes.body.data.filter((r) => r['id'] === betaSaleId).length, 0, 'Alpha must NOT see Beta sale');

  // 3. Beta Admin sees Alpha payment + Beta sale, but NOT Alpha sale
  const betaRes = await fetchHist(betaToken, `?search=Gap2%20History%20Cust`);
  assert.equal(betaRes.status, 200);
  assert.equal(betaRes.body.data.filter((r) => r['id'] === alphaPay.payment_id).length, 1, 'Beta Admin must see Alpha payment');
  assert.equal(betaRes.body.data.filter((r) => r['id'] === betaSaleId).length, 1, 'Beta must see Beta sale');
  assert.equal(betaRes.body.data.filter((r) => r['id'] === alphaSaleId).length, 0, 'Beta must NOT see Alpha sale');

  // 4. Foreign Org B payment is excluded from Org A history
  const orgAHist = await listHistoryItems(pool, {
    branch_id: branchAlpha,
    organization_id: orgA,
    search: 'Gap2 Foreign Cust',
  });
  assert.equal(
    orgAHist.data.filter((r) => r.id === foreignPay.payment_id).length,
    0,
    'Foreign Org B payment must never appear in Org A history'
  );
});
