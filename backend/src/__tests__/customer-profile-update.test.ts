import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { assertSafeTestDatabase } from './test-db-guard.js';
import {
  createCustomer,
  updateCustomer,
  listCustomers,
  getCustomerDetail,
} from '../repositories/customer.repo.js';

function resolveLocalTestDbUrl(): string {
  let raw = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
  if (!raw) {
    const envPath = path.join(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^\s*(?:TEST_DATABASE_URL|DATABASE_URL)\s*=\s*(.+)\s*$/);
        if (m) {
          raw = m[1].trim().replace(/^["']|["']$/g, '');
          break;
        }
      }
    }
  }
  if (!raw) {
    throw new Error('TEST_DATABASE_URL / DATABASE_URL not configured for local test run');
  }
  const parsed = new URL(raw);
  parsed.pathname = '/niazi_local_test';
  const safeUrl = parsed.toString();
  assertSafeTestDatabase(safeUrl);
  return safeUrl;
}

test('Customer profile update persists email, address, notes across list & detail without altering ledger/balances', async () => {
  const testDbUrl = resolveLocalTestDbUrl();
  const pool = new Pool({ connectionString: testDbUrl, ssl: false });

  let createdId: string | null = null;
  const suffix = Date.now().toString().slice(-6);
  const syntheticName = `SYNTH_PROFILE_${suffix}`;
  const syntheticPhone = `03009${suffix}`;

  try {
    const dbCheck = await pool.query<{ db: string }>('SELECT current_database() AS db');
    assert.equal(dbCheck.rows[0]?.db, 'niazi_local_test', 'Must run exclusively on niazi_local_test');

    // 1. Create synthetic customer
    const created = await createCustomer(pool, {
      name: syntheticName,
      phone: syntheticPhone,
      credit_limit: 25000,
    });
    createdId = created.id;
    assert.equal(created.email, null);
    assert.equal(created.address, null);
    assert.equal(created.notes, null);

    // 2. Update email, address, and notes together
    const updated = await updateCustomer(pool, createdId, {
      email: 'synthetic.user@example.test',
      address: 'Synthetic Plaza Suite 10',
      notes: 'Synthetic profile note',
    });
    assert.equal(updated.email, 'synthetic.user@example.test');
    assert.equal(updated.address, 'Synthetic Plaza Suite 10');
    assert.equal(updated.notes, 'Synthetic profile note');
    assert.equal(updated.credit_limit, 25000);
    assert.equal(updated.is_active, true);

    // 3. Retrieve through listCustomers (CustomerSummaryDto)
    const listed = await listCustomers(pool, { search: syntheticPhone, limit: 10, offset: 0 });
    const summary = listed.find((c) => c.id === createdId);
    assert.ok(summary, 'Updated customer must appear in listCustomers');
    assert.equal(summary.email, 'synthetic.user@example.test');
    assert.equal(summary.address, 'Synthetic Plaza Suite 10');
    assert.equal(summary.notes, 'Synthetic profile note');
    assert.equal(summary.outstanding_balance, 0);

    // 4. Retrieve through getCustomerDetail and confirm agreement with list
    const detail = await getCustomerDetail(pool, createdId);
    assert.ok(detail, 'Updated customer must appear in getCustomerDetail');
    assert.equal(detail.customer.email, summary.email);
    assert.equal(detail.customer.address, summary.address);
    assert.equal(detail.customer.notes, summary.notes);
    assert.equal(detail.outstanding_balance, 0);
    assert.equal(detail.ledger_entry_count, 0);

    // 5. Omit email/address/notes on partial update -> existing values preserved
    const partial = await updateCustomer(pool, createdId, {
      name: `${syntheticName}_RENAMED`,
    });
    assert.equal(partial.name, `${syntheticName}_RENAMED`);
    assert.equal(partial.email, 'synthetic.user@example.test');
    assert.equal(partial.address, 'Synthetic Plaza Suite 10');
    assert.equal(partial.notes, 'Synthetic profile note');
    assert.equal(partial.credit_limit, 25000);

    // 6. Explicitly clear fields -> null/empty clearing behavior preserved
    const cleared = await updateCustomer(pool, createdId, {
      email: null,
      address: '',
      notes: null,
    });
    assert.equal(cleared.email, null);
    assert.equal(cleared.address, '');
    assert.equal(cleared.notes, null);

    // 7. Verify ledger entries & balances remain completely untouched
    const ledgerCount = await pool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM customer_ledger_entries WHERE customer_id = $1',
      [createdId]
    );
    assert.equal(Number(ledgerCount.rows[0]?.cnt ?? -1), 0);
  } finally {
    if (createdId) {
      await pool.query('DELETE FROM customers WHERE id = $1', [createdId]).catch(() => {});
    }
    await pool.end();
  }
});
