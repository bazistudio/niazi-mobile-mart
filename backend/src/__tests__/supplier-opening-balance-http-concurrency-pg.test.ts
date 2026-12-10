/**
 * Phase 4 Step 5: Real HTTP-level PostgreSQL Concurrency Integration Test
 *
 * Proves that two genuinely concurrent HTTP POST /api/suppliers/:id/opening-balance
 * requests against the real Express router, auth middleware, SupplierService,
 * SupplierRepo, and PostgreSQL uniqueness constraint produce:
 *   1. Exactly one HTTP 201 Created response
 *   2. Exactly one HTTP 409 Conflict response
 *   3. Exactly one persisted OPENING_BALANCE row in supplier_ledger_entries
 *      with reconciled payable balance (debit = 5000, balance_after = 5000)
 *
 * Target database: niazi_local_test ONLY (enforced by DB identity gate).
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { buildSupplierRouter } from '../routes/supplier.routes.js';
import { assertSafeTestDatabase } from './test-db-guard.js';

const DEFAULT_LOCAL_TEST_DB = 'postgresql://postgres:postgres@127.0.0.1:5432/niazi_local_test';

function resolveTestDatabaseUrl(): string {
  const raw = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || DEFAULT_LOCAL_TEST_DB;
  assertSafeTestDatabase(raw);
  return raw;
}

const DATABASE_URL = resolveTestDatabaseUrl();

let pool: Pool;
let server: http.Server;
let baseUrl = '';

let savedJwtPublicKey: string | undefined;
let savedJwtPrivateKey: string | undefined;
let privateKeyPem = '';
let seeded = false;

const orgId = crypto.randomUUID();
const branchId = crypto.randomUUID();
const userId = crypto.randomUUID();
const supplierId = crypto.randomUUID();

function signAdminToken(): string {
  return jwt.sign(
    {
      sub: userId,
      userId,
      organizationId: orgId,
      branchId,
      role: 'ADMIN',
      username: `admin-${userId.slice(0, 8)}`,
      fullName: 'HTTP Concurrency Test Admin',
      type: 'access',
    },
    privateKeyPem,
    {
      algorithm: 'RS256',
      expiresIn: '15m',
    }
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

  pool = new Pool({
    connectionString: DATABASE_URL,
    max: 10,
  });

  // Mandatory DB Identity Gate
  const idRes = await pool.query<{
    db: string;
    usr: string;
    host: string | null;
    port: number | null;
    schema: string;
  }>(
    `SELECT current_database() AS db,
            current_user AS usr,
            inet_server_addr()::text AS host,
            inet_server_port() AS port,
            current_schema() AS schema`
  );
  const identity = idRes.rows[0];
  assert.equal(
    identity?.db,
    'niazi_local_test',
    `Refusing to run against non-test database: ${identity?.db}`
  );

  const now = new Date().toISOString();
  const tag = orgId.slice(0, 8);

  // Seed synthetic isolated fixtures
  await pool.query(
    `INSERT INTO organizations (id, name, created_at, updated_at)
     VALUES ($1, $2, $3, $3)`,
    [orgId, `P4S5 Org ${tag}`, now]
  );
  seeded = true;

  await pool.query(
    `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)`,
    [branchId, orgId, `P4S5 Branch ${tag}`, `P4S5_${tag}`, now]
  );

  await pool.query(
    `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
     VALUES ($1, $2, 'P4S5 Admin', $3, 'hash', 'ADMIN', 1, $4, $4)`,
    [userId, branchId, `p4s5_admin_${tag}`, now]
  );

  await pool.query(
    `INSERT INTO suppliers (id, supplier_code, name, phone, credit_limit, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 100000, 1, $5, $5)`,
    [supplierId, `SUP-P4S5-${tag}`, `P4S5 Supplier ${tag}`, `0315${tag.slice(0, 7)}`, now]
  );

  const app = express();
  app.use(express.json());
  app.use('/api/suppliers', buildSupplierRouter(pool));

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
        await pool.query(`DELETE FROM supplier_ledger_entries WHERE supplier_id = $1`, [supplierId]);
        await pool.query(`DELETE FROM suppliers WHERE id = $1`, [supplierId]);
        await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
        await pool.query(`DELETE FROM branches WHERE id = $1`, [branchId]);
        await pool.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
      }
    } finally {
      await pool.end();
      if (savedJwtPublicKey === undefined) {
        delete process.env.JWT_PUBLIC_KEY;
      } else {
        process.env.JWT_PUBLIC_KEY = savedJwtPublicKey;
      }
      if (savedJwtPrivateKey === undefined) {
        delete process.env.JWT_PRIVATE_KEY;
      } else {
        process.env.JWT_PRIVATE_KEY = savedJwtPrivateKey;
      }
    }
  }
});

test('concurrent POST /api/suppliers/:id/opening-balance yields exactly one 201 and one 409 with single persisted ledger row', async () => {
  const token = signAdminToken();
  const url = `${baseUrl}/api/suppliers/${supplierId}/opening-balance`;
  const payload = JSON.stringify({
    amount: 5000,
    date: '2026-12-10',
    notes: 'Concurrent HTTP opening balance test',
  });

  const sendRequest = () =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: payload,
    });

  const results = await Promise.allSettled([sendRequest(), sendRequest()]);

  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.status, 'fulfilled', `HTTP request failed unexpectedly: ${r.status === 'rejected' ? r.reason : ''}`);
  }

  const responses = (results as PromiseFulfilledResult<Response>[]).map((r) => r.value);
  const parsed = await Promise.all(
    responses.map(async (res) => ({
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    }))
  );
  const statuses = parsed.map((p) => p.status).sort((a, b) => a - b);

  assert.deepEqual(
    statuses,
    [201, 409],
    `Expected [201, 409] from concurrent opening-balance requests, got ${JSON.stringify(statuses)}`
  );

  const created = parsed.find((p) => p.status === 201)!;
  const conflict = parsed.find((p) => p.status === 409)!;

  assert.equal(created.body['supplier_id'], supplierId, '201 response must include supplier_id');
  assert.equal(created.body['opening_balance'], 5000, '201 response must report opening_balance = 5000');
  assert.equal(created.body['new_balance'], 5000, '201 response must report new_balance = 5000');
  assert.ok(typeof created.body['entry_id'] === 'string' && created.body['entry_id'].length > 0, '201 response must include entry_id');

  assert.ok(
    typeof conflict.body['error'] === 'string' &&
      conflict.body['error'].toLowerCase().includes('already been set'),
    `409 response must report duplicate opening balance error, got: ${JSON.stringify(conflict.body)}`
  );

  const ledgerRes = await pool.query<{
    cnt: string;
    debit: string;
    balance_after: string;
    entry_type: string;
  }>(
    `SELECT COUNT(*)::text AS cnt,
            MIN(debit)::text AS debit,
            MIN(balance_after)::text AS balance_after,
            MIN(entry_type) AS entry_type
     FROM supplier_ledger_entries
     WHERE supplier_id = $1 AND entry_type = 'OPENING_BALANCE'`,
    [supplierId]
  );

  const row = ledgerRes.rows[0];
  assert.equal(Number(row?.cnt), 1, 'Expected exactly 1 OPENING_BALANCE row in supplier_ledger_entries');
  assert.equal(Number(row?.debit), 5000, 'Expected debit = 5000');
  assert.equal(Number(row?.balance_after), 5000, 'Expected balance_after = 5000');
  assert.equal(row?.entry_type, 'OPENING_BALANCE');
});
