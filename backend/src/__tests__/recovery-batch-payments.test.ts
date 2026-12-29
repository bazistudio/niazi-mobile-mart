import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  recordBatchRecoveryPayments,
  CustomerRepoError,
} from '../repositories/customer.repo';

function makeMockPool(queryImpl: (sql: string, params?: unknown[]) => Promise<any>) {
  const calls: string[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push(sql);
      return queryImpl(sql, params);
    },
    release: () => {},
  };
  const pool = {
    connect: async () => client,
  };
  return { pool: pool as any, calls };
}

describe('Recovery List Batch Payments (Stage 1)', () => {
  it('rejects empty items, invalid idempotency_key, duplicate customer_id, non-positive amount, and unsupported payment_method', async () => {
    const { pool } = makeMockPool(async () => ({ rows: [], rowCount: 0 }));

    await assert.rejects(
      () => recordBatchRecoveryPayments(pool, { idempotency_key: 'short', payment_method: 'CASH', items: [{ customer_id: 'c1', amount: 100 }] }, 'u1', 'b1', 'org1'),
      CustomerRepoError
    );

    await assert.rejects(
      () => recordBatchRecoveryPayments(pool, { idempotency_key: 'idem-key-12345', payment_method: 'CASH', items: [] }, 'u1', 'b1', 'org1'),
      CustomerRepoError
    );

    await assert.rejects(
      () =>
        recordBatchRecoveryPayments(
          pool,
          {
            idempotency_key: 'idem-key-12345',
            payment_method: 'CASH',
            items: [
              { customer_id: 'c1', amount: 100 },
              { customer_id: 'c1', amount: 200 },
            ],
          },
          'u1',
          'b1',
          'org1'
        ),
      /Duplicate customer_id/
    );

    await assert.rejects(
      () => recordBatchRecoveryPayments(pool, { idempotency_key: 'idem-key-12345', payment_method: 'CASH', items: [{ customer_id: 'c1', amount: 0 }] }, 'u1', 'b1', 'org1'),
      /Invalid payment amount/
    );

    await assert.rejects(
      () => recordBatchRecoveryPayments(pool, { idempotency_key: 'idem-key-12345', payment_method: 'CRYPTO', items: [{ customer_id: 'c1', amount: 500 }] }, 'u1', 'b1', 'org1'),
      /Unsupported payment_method/
    );
  });

  it('locks customers in ascending order, posts all payments in one transaction, and commits final response', async () => {
    const lockedIds: string[] = [];
    let counter = 10;
    const { pool, calls } = makeMockPool(async (sql: string, params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM branches WHERE id = $1')) return { rows: [{ organization_id: 'org-1' }], rowCount: 1 };
      if (sql.includes('INSERT INTO customer_recovery_batch_idempotency')) return { rows: [{ idempotency_key: params?.[0] }], rowCount: 1 };
      if (sql.includes('FROM customers WHERE id = $1 FOR UPDATE')) {
        lockedIds.push(String(params?.[0]));
        return { rows: [{ id: params?.[0], name: `Cust ${params?.[0]}` }], rowCount: 1 };
      }
      if (sql.includes('FROM customer_ledger_entries')) return { rows: [{ balance: '10000' }], rowCount: 1 };
      if (sql.includes('INSERT INTO counters')) return { rows: [{ value: ++counter }], rowCount: 1 };
      if (sql.includes('FROM cash_sessions')) return { rows: [{ id: 'sess-1' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });

    const res = await recordBatchRecoveryPayments(
      pool,
      {
        idempotency_key: 'idem-batch-0001',
        payment_method: 'CASH',
        notes: 'Recovery Boy',
        items: [
          { customer_id: 'cust-b', amount: 3000 },
          { customer_id: 'cust-a', amount: 2000 },
        ],
      },
      'user-1',
      'branch-1',
      'org-1'
    );

    assert.deepEqual(lockedIds, ['cust-a', 'cust-b']);
    assert.equal(res.batch_count, 2);
    assert.equal(res.total_amount, 5000);
    assert.deepEqual(res.results.map((r) => r.customer_id), ['cust-a', 'cust-b']);
    assert.equal(res.results[0].new_balance, 8000);
    assert.equal(res.results[1].new_balance, 7000);
    assert.ok(calls.includes('COMMIT'));
    assert.ok(!calls.includes('ROLLBACK'));
  });

  it('rolls back entire batch if second customer is missing (zero partial commits)', async () => {
    const { pool, calls } = makeMockPool(async (sql: string, params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM branches WHERE id = $1')) return { rows: [{ organization_id: 'org-1' }], rowCount: 1 };
      if (sql.includes('INSERT INTO customer_recovery_batch_idempotency')) return { rows: [{ idempotency_key: params?.[0] }], rowCount: 1 };
      if (sql.includes('FROM customers WHERE id = $1 FOR UPDATE')) {
        if (params?.[0] === 'cust-b') return { rows: [], rowCount: 0 };
        return { rows: [{ id: params?.[0], name: 'Cust A' }], rowCount: 1 };
      }
      if (sql.includes('FROM customer_ledger_entries')) return { rows: [{ balance: '5000' }], rowCount: 1 };
      if (sql.includes('INSERT INTO counters')) return { rows: [{ value: 1 }], rowCount: 1 };
      if (sql.includes('FROM cash_sessions')) return { rows: [{ id: 'sess-1' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });

    await assert.rejects(
      () =>
        recordBatchRecoveryPayments(
          pool,
          {
            idempotency_key: 'idem-batch-rollback',
            payment_method: 'CASH',
            items: [
              { customer_id: 'cust-a', amount: 1000 },
              { customer_id: 'cust-b', amount: 2000 },
            ],
          },
          'user-1',
          'branch-1',
          'org-1'
        ),
      /not found/
    );

    assert.ok(calls.includes('ROLLBACK'));
    assert.ok(!calls.includes('COMMIT'));
  });

  it('replays stored response for same key + same payload, and rejects 409 for mismatched payload/scope', async () => {
    const storedResponse = {
      idempotency_key: 'idem-batch-replay',
      batch_count: 1,
      total_amount: 1500,
      payment_method: 'CASH',
      results: [{ customer_id: 'cust-a', amount: 1500, payment_id: 'p1', reference_number: 'RCP-000001', new_balance: 3500 }],
    };

    const { pool } = makeMockPool(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM branches WHERE id = $1')) return { rows: [{ organization_id: 'org-1' }], rowCount: 1 };
      if (sql.includes('INSERT INTO customer_recovery_batch_idempotency')) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT organization_id, branch_id, payload_hash, response_json')) {
        const canonical = JSON.stringify({
          organization_id: 'org-1',
          branch_id: 'branch-1',
          payment_method: 'CASH',
          account_id: null,
          notes: 'Recovery List Collection',
          items: [{ customer_id: 'cust-a', amount: 1500 }],
        });
        const hash = crypto.createHash('sha256').update(canonical).digest('hex');
        return { rows: [{ organization_id: 'org-1', branch_id: 'branch-1', payload_hash: hash, response_json: storedResponse }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const replay = await recordBatchRecoveryPayments(
      pool,
      { idempotency_key: 'idem-batch-replay', payment_method: 'CASH', items: [{ customer_id: 'cust-a', amount: 1500 }] },
      'user-1',
      'branch-1',
      'org-1'
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.total_amount, 1500);

    await assert.rejects(
      () =>
        recordBatchRecoveryPayments(
          pool,
          { idempotency_key: 'idem-batch-replay', payment_method: 'CASH', items: [{ customer_id: 'cust-a', amount: 9999 }] },
          'user-1',
          'branch-1',
          'org-1'
        ),
      /Idempotency key already used/
    );
  });
});
