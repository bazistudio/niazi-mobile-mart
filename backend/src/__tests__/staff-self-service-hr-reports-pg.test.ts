/**
 * Phase D-2B / D-2B-2: Isolated PostgreSQL & HTTP-Level Regression Suite
 * Staff/Cashier Unified HR & Reports Self-Service
 *
 * Strictly isolated to `127.0.0.1:5432/niazi_local_test`.
 * Verifies:
 * - Service-level & HTTP-level 401/403/400/200 on all 4 route aliases:
 *   `/api/v1/hr/me/summary`, `/api/hr/me/summary`,
 *   `/api/v1/reports/me/activity`, `/api/reports/me/activity`
 * - Strict server-side `req.identity.user_id` + `organization_id` + `branch_id` ownership
 * - Query parameter tampering (`?user_id=`, `?employee_id=`, `?branch_id=`, `?organization_id=`) ignored
 * - Date validation, range limits, pagination bounds
 * - Exact seeded activity totals & cross-user / cross-org exclusion
 */

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import http from 'node:http';
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { NIAZI_ORGANIZATION_ID } from '../auth';
import { getSelfHrSummary } from '../services/hr.service';
import { buildHrRouter } from '../routes/hr.routes';
import { createReportsRouter } from '../routes/reports.routes';

const TEST_ENV_PATH = path.resolve(__dirname, '../../.env.test.local');

function loadIsolatedTestDbUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (fs.existsSync(TEST_ENV_PATH)) {
    const line = fs
      .readFileSync(TEST_ENV_PATH, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('DATABASE_URL='));
    if (line) return line.slice('DATABASE_URL='.length).trim();
  }
  throw new Error('Missing isolated test DATABASE_URL in backend/.env.test.local');
}

describe('Phase D-2B-2: Staff/Cashier Self-Service HR & Reports (Isolated PG + HTTP)', () => {
  let pool: Pool;
  let server: http.Server;
  let baseUrl = '';
  let privateKeyPem = '';
  let savedJwtPublicKey: string | undefined;
  let savedJwtPrivateKey: string | undefined;

  const orgId = NIAZI_ORGANIZATION_ID;
  const branchId = uuidv4();
  const foreignOrgId = uuidv4();
  const foreignBranchId = uuidv4();
  const cashierAId = uuidv4();
  const staffBId = uuidv4();
  const publicUserId = uuidv4();
  const customerId = uuidv4();
  const saleAId = uuidv4();
  const saleBId = uuidv4();
  const returnAId = uuidv4();
  const ledgerPayAId = uuidv4();

  function signToken(claims: { userId: string; username: string; role: string; branchId: string | null }): string {
    return jwt.sign(
      {
        sub: claims.userId,
        username: claims.username,
        role: claims.role,
        branch_id: claims.branchId,
        access_profile: {
          allowed_pages: [],
          allowed_actions: [],
          limits: { max_discount_percent: 0, can_price_override: false, can_refund: false, can_void_sale: false, can_view_profit: false },
        },
      },
      privateKeyPem,
      { algorithm: 'RS256', expiresIn: '1h' }
    );
  }

  before(async () => {
    const dbUrl = loadIsolatedTestDbUrl();
    const parsed = new URL(dbUrl);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error(`REFUSED: Non-local DB host ${parsed.hostname}`);
    }
    if (parsed.pathname !== '/niazi_local_test') {
      throw new Error(`REFUSED: Expected /niazi_local_test, got ${parsed.pathname}`);
    }
    pool = new Pool({ connectionString: dbUrl });
    const idCheck = await pool.query<{ db: string }>('SELECT current_database() AS db');
    if (idCheck.rows[0].db !== 'niazi_local_test') {
      throw new Error(`REFUSED: Connected to ${idCheck.rows[0].db}, expected niazi_local_test`);
    }

    // Ephemeral RS256 keypair for real JWT auth middleware
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    privateKeyPem = privateKey;
    savedJwtPublicKey = process.env.JWT_PUBLIC_KEY;
    savedJwtPrivateKey = process.env.JWT_PRIVATE_KEY;
    process.env.JWT_PUBLIC_KEY = publicKey;
    process.env.JWT_PRIVATE_KEY = privateKey;

    const now = '2026-12-10T10:00:00.000Z';
    const suffix = branchId.slice(0, 6);

    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3) ON CONFLICT (id) DO NOTHING`,
      [orgId, 'Niazi Mobile Mart', now]
    );
    await pool.query(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3)`,
      [foreignOrgId, `Foreign Org ${suffix}`, now]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [branchId, orgId, `D2B2 Branch ${suffix}`, `D2${suffix.slice(0, 3)}`, now]
    );
    await pool.query(
      `INSERT INTO branches (id, organization_id, name, code, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [foreignBranchId, foreignOrgId, `Foreign Branch ${suffix}`, `F2${suffix.slice(0, 3)}`, now]
    );

    for (const u of [
      { id: cashierAId, name: `d2b2_cashier_a_${suffix}`, role: 'CASHIER', bid: branchId },
      { id: staffBId, name: `d2b2_staff_b_${suffix}`, role: 'STAFF', bid: branchId },
      { id: publicUserId, name: `d2b2_public_${suffix}`, role: 'PUBLIC_USER', bid: branchId },
    ]) {
      await pool.query(
        `INSERT INTO users (id, username, name, login_key_hash, role, branch_id, is_active, status, created_at, updated_at)
         VALUES ($1, $2, $2, 'secret_hash_must_not_leak', $3, $4, 1, 'ACTIVE', $5, $5)`,
        [u.id, u.name, u.role, u.bid, now]
      );
    }

    await pool.query(
      `INSERT INTO staff_salary_configs (id, user_id, organization_id, salary_type, monthly_salary, effective_from, created_at, updated_at)
       VALUES ($1, $2, $3, 'MONTHLY', 26000.00, '2026-01-01', $4, $4),
              ($5, $6, $3, 'MONTHLY', 52000.00, '2026-01-01', $4, $4)`,
      [uuidv4(), cashierAId, orgId, now, uuidv4(), staffBId]
    );

    await pool.query(
      `INSERT INTO staff_attendance (id, user_id, organization_id, branch_id, attendance_date, first_login_at, status, late_minutes, source, created_at, updated_at)
       VALUES ($1, $2, $3, $4, '2026-12-10', $5, 'PRESENT', 0, 'LOGIN', $5, $5),
              ($6, $7, $3, $4, '2026-12-10', $5, 'LATE', 30, 'LOGIN', $5, $5)`,
      [uuidv4(), cashierAId, orgId, branchId, now, uuidv4(), staffBId]
    );

    // Seed customer + own sales / return / ledger payment for Cashier A, plus Staff B sale (must be excluded for A)
    await pool.query(
      `INSERT INTO customers (id, customer_code, name, phone, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [customerId, `CUST-${suffix}`, `D2B2 Cust ${suffix}`, `0300${suffix}`, now]
    );
    await pool.query(
      `INSERT INTO sales (id, branch_id, invoice_number, customer_id, subtotal, total_amount, paid_amount, payment_status, sale_status, performed_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 1500.00, 1500.00, 1500.00, 'PAID', 'COMPLETED', $5, $6, $6),
              ($7, $2, $8, $4, 9999.00, 9999.00, 9999.00, 'PAID', 'COMPLETED', $9, $6, $6)`,
      [saleAId, branchId, `INV-A-${suffix}`, customerId, cashierAId, now, saleBId, `INV-B-${suffix}`, staffBId]
    );
    await pool.query(
      `INSERT INTO sales_returns (id, branch_id, sale_id, return_number, total_amount, refund_method, performed_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 300.00, 'CASH', $5, $6, $6)`,
      [returnAId, branchId, saleAId, `RET-A-${suffix}`, cashierAId, now]
    );
    await pool.query(
      `INSERT INTO customer_ledger_entries (id, customer_id, entry_type, reference_number, debit, credit, balance_after, description, performed_by, created_at)
       VALUES ($1, $2, 'PAYMENT', $3, 0, 500.00, 0, 'Cash payment', $4, $5)`,
      [ledgerPayAId, customerId, `RCP-A-${suffix}`, cashierAId, now]
    );

    // Mount real Express routers on both /api/* and /api/v1/*
    const app = express();
    app.use(express.json());
    const hrRouter = buildHrRouter(pool);
    const reportsRouter = createReportsRouter(pool);
    app.use('/api/hr', hrRouter);
    app.use('/api/v1/hr', hrRouter);
    app.use('/api/reports', reportsRouter);
    app.use('/api/v1/reports', reportsRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedJwtPublicKey === undefined) delete process.env.JWT_PUBLIC_KEY;
    else process.env.JWT_PUBLIC_KEY = savedJwtPublicKey;
    if (savedJwtPrivateKey === undefined) delete process.env.JWT_PRIVATE_KEY;
    else process.env.JWT_PRIVATE_KEY = savedJwtPrivateKey;

    if (!pool) return;
    await pool.query(`DELETE FROM customer_ledger_entries WHERE id = $1`, [ledgerPayAId]);
    await pool.query(`DELETE FROM sales_returns WHERE id = $1`, [returnAId]);
    await pool.query(`DELETE FROM sales WHERE id IN ($1, $2)`, [saleAId, saleBId]);
    await pool.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
    await pool.query(`DELETE FROM staff_daily_payroll_accruals WHERE user_id IN ($1, $2)`, [cashierAId, staffBId]);
    await pool.query(`DELETE FROM staff_attendance WHERE user_id IN ($1, $2)`, [cashierAId, staffBId]);
    await pool.query(`DELETE FROM staff_salary_configs WHERE user_id IN ($1, $2)`, [cashierAId, staffBId]);
    await pool.query(`DELETE FROM users WHERE id IN ($1, $2, $3)`, [cashierAId, staffBId, publicUserId]);
    await pool.query(`DELETE FROM branches WHERE id IN ($1, $2)`, [branchId, foreignBranchId]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [foreignOrgId]);
    await pool.end();
  });

  it('service-level: returns strictly own profile/salary/attendance and blocks cross-org', async () => {
    const resA = await getSelfHrSummary(pool, {
      user_id: cashierAId,
      organization_id: orgId,
      start_date: '2026-12-01',
      end_date: '2026-12-31',
      limit: 50,
      offset: 0,
    });
    assert.equal(resA.profile?.user_id, cashierAId);
    assert.equal(Number(resA.salary_config?.monthly_salary), 26000);
    assert.equal(resA.attendance_records.length, 1);
    assert.equal(JSON.stringify(resA).includes('secret_hash_must_not_leak'), false);

    const resCrossOrg = await getSelfHrSummary(pool, {
      user_id: cashierAId,
      organization_id: foreignOrgId,
      start_date: '2026-12-01',
      end_date: '2026-12-31',
      limit: 50,
      offset: 0,
    });
    assert.equal(resCrossOrg.profile, null);
    assert.equal(resCrossOrg.attendance_records.length, 0);
  });

  it('HTTP: enforces 401 unauthenticated & 403 PUBLIC_USER across all 4 aliases', async () => {
    const publicToken = signToken({ userId: publicUserId, username: 'pub', role: 'PUBLIC_USER', branchId });
    for (const ep of ['/api/v1/hr/me/summary', '/api/hr/me/summary', '/api/v1/reports/me/activity', '/api/reports/me/activity']) {
      const r401 = await fetch(`${baseUrl}${ep}`);
      assert.equal(r401.status, 401, `Expected 401 on ${ep}`);

      const r403 = await fetch(`${baseUrl}${ep}`, { headers: { Authorization: `Bearer ${publicToken}` } });
      assert.equal(r403.status, 403, `Expected 403 for PUBLIC_USER on ${ep}`);
    }
  });

  it('HTTP: enforces own-data ownership (tampered user_id/employee_id/branch_id/org_id ignored) & exact totals on both aliases', async () => {
    const tokenA = signToken({ userId: cashierAId, username: 'cashierA', role: 'CASHIER', branchId });
    const tokenB = signToken({ userId: staffBId, username: 'staffB', role: 'STAFF', branchId });

    // HR summary: Cashier A tries to tamper with ?user_id=staffB&employee_id=staffB
    for (const ep of ['/api/v1/hr/me/summary', '/api/hr/me/summary']) {
      const res = await fetch(
        `${baseUrl}${ep}?start_date=2026-12-01&end_date=2026-12-31&user_id=${staffBId}&employee_id=${staffBId}`,
        { headers: { Authorization: `Bearer ${tokenA}` } }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { profile: { user_id: string }; salary_config: { monthly_salary: string } };
      assert.equal(body.profile.user_id, cashierAId);
      assert.equal(Number(body.salary_config.monthly_salary), 26000);
    }

    // Reports activity: Cashier A gets exact seeded totals (1500 sale, 300 return, 500 payment) & excludes Staff B's 9999 sale
    for (const ep of ['/api/v1/reports/me/activity', '/api/reports/me/activity']) {
      const res = await fetch(
        `${baseUrl}${ep}?start_date=2026-12-10&end_date=2026-12-10&user_id=${staffBId}&employee_id=${staffBId}&branch_id=${foreignBranchId}&organization_id=${foreignOrgId}`,
        { headers: { Authorization: `Bearer ${tokenA}` } }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        summary: {
          sales_count: number; sales_total: number;
          returns_count: number; returns_total: number;
          payments_collected_count: number; payments_collected_total: number;
        };
        activities: Array<{ type: string; amount: number }>;
      };
      assert.equal(body.summary.sales_count, 1);
      assert.equal(body.summary.sales_total, 1500);
      assert.equal(body.summary.returns_count, 1);
      assert.equal(body.summary.returns_total, 300);
      assert.equal(body.summary.payments_collected_count, 1);
      assert.equal(body.summary.payments_collected_total, 500);
      assert.equal(body.activities.length, 3);
    }

    // Staff B sees only Staff B's 9999 sale (and 0 of Cashier A's records)
    const resB = await fetch(
      `${baseUrl}/api/v1/reports/me/activity?start_date=2026-12-10&end_date=2026-12-10`,
      { headers: { Authorization: `Bearer ${tokenB}` } }
    );
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as { summary: { sales_count: number; sales_total: number; returns_count: number } };
    assert.equal(bodyB.summary.sales_count, 1);
    assert.equal(bodyB.summary.sales_total, 9999);
    assert.equal(bodyB.summary.returns_count, 0);
  });

  it('HTTP: enforces 400 validation for invalid dates, reversed ranges, span > max, and invalid limit/offset', async () => {
    const tokenA = signToken({ userId: cashierAId, username: 'cashierA', role: 'CASHIER', branchId });
    const headers = { Authorization: `Bearer ${tokenA}` };

    // Invalid calendar date (Feb 30)
    assert.equal((await fetch(`${baseUrl}/api/v1/hr/me/summary?start_date=2026-02-30`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/v1/reports/me/activity?start_date=2026-02-30`, { headers })).status, 400);

    // Reversed range
    assert.equal((await fetch(`${baseUrl}/api/v1/hr/me/summary?start_date=2026-12-20&end_date=2026-12-10`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/v1/reports/me/activity?start_date=2026-12-20&end_date=2026-12-10`, { headers })).status, 400);

    // Range > 90 days on reports
    assert.equal((await fetch(`${baseUrl}/api/v1/reports/me/activity?start_date=2026-01-01&end_date=2026-12-01`, { headers })).status, 400);

    // Invalid limit / offset
    assert.equal((await fetch(`${baseUrl}/api/v1/hr/me/summary?limit=0`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/v1/hr/me/summary?offset=-1`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/v1/reports/me/activity?limit=101`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/v1/reports/me/activity?offset=-5`, { headers })).status, 400);
  });
});
