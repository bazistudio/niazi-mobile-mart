/**
 * Focused PostgreSQL Integration Test Suite — Gate 6F-2 Remote Offline Device Authorization
 * Operation: NMM-V145-GATE-6F-2-OFFLINE-DEVICE-AUTHORIZATION-BACKEND-IMPLEMENTATION-001
 *
 * Strictly targets isolated local test database: niazi_local_test (127.0.0.1:5432).
 * Uses synthetic organization/branch/user fixtures; never modifies pre-existing shop data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { Pool } from 'pg';

import {
  OfflineDeviceRepository,
  OfflineDeviceError,
  hashDeviceCredential,
  verifyDeviceCredential,
} from '../repositories/offline_device.repo';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://postgres:postgres@127.0.0.1:5432/niazi_local_test';

function assertIsolatedTestDatabase(dbName: string): void {
  assert.equal(
    dbName,
    'niazi_local_test',
    `SAFETY ABORT: Refusing to run against "${dbName}". Only "niazi_local_test" is permitted.`,
  );
}

test('Gate 6F-2: Remote Offline Device Authorization Backend (niazi_local_test)', async (t) => {
  const pool = new Pool({ connectionString: TEST_DB_URL });

  const idRes = await pool.query<{ db: string }>('SELECT current_database() AS db');
  assertIsolatedTestDatabase(idRes.rows[0]?.db ?? '');

  const repo = new OfflineDeviceRepository(pool);
  const now = new Date().toISOString();

  // Create isolated synthetic org, branch, admin user, and cashier user
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const branchId = crypto.randomUUID();
  const otherBranchId = crypto.randomUUID();
  const adminUserId = crypto.randomUUID();
  const cashierUserId = crypto.randomUUID();

  await pool.query(
    `INSERT INTO organizations (id, name, created_at, updated_at)
     VALUES ($1, $2, $3, $3), ($4, $5, $3, $3)`,
    [orgId, `Gate6F2 Test Org ${orgId.slice(0, 8)}`, now, otherOrgId, `Gate6F2 Other Org ${otherOrgId.slice(0, 8)}`],
  );
  await pool.query(
    `INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
     VALUES ($1, $2, 'Gate6F2 Branch A', $6, 1, $3, $3), ($4, $5, 'Gate6F2 Other Branch', $7, 1, $3, $3)`,
    [
      branchId,
      orgId,
      now,
      otherBranchId,
      otherOrgId,
      `G6F2A_${branchId.slice(0, 6)}`,
      `G6F2B_${otherBranchId.slice(0, 6)}`,
    ],
  );
  await pool.query(
    `INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
     VALUES ($1, $2, 'Gate6F2 Admin', $3, 'hash', 'ADMIN', 1, $4, $4),
            ($5, $2, 'Gate6F2 Cashier', $6, 'hash', 'CASHIER', 1, $4, $4)`,
    [
      adminUserId,
      branchId,
      `g6f2_admin_${adminUserId.slice(0, 8)}`,
      now,
      cashierUserId,
      `g6f2_cashier_${cashierUserId.slice(0, 8)}`,
    ],
  );

  try {
    let deviceId = '';
    let initialCredential = '';
    let rotatedCredential = '';

    await t.test('1. Device registration defaults to DISABLED, stores only SHA-256 hash, returns credential once', async () => {
      const reg = await repo.registerDevice(orgId, adminUserId, {
        branch_id: branchId,
        assigned_user_id: cashierUserId,
        device_label: 'Counter-PC-01',
      });
      deviceId = reg.device.id;
      initialCredential = reg.credential;

      assert.equal(reg.device.status, 'DISABLED');
      assert.equal(reg.device.organization_id, orgId);
      assert.equal(reg.device.branch_id, branchId);
      assert.ok(initialCredential.length >= 40, '256-bit base64url credential expected');
      assert.equal((reg.device as unknown as Record<string, unknown>)['credential_hash'], undefined);

      const rawRow = await pool.query<{ credential_hash: string }>(
        `SELECT credential_hash FROM offline_authorized_devices WHERE id = $1`,
        [deviceId],
      );
      assert.equal(rawRow.rows[0].credential_hash, hashDeviceCredential(initialCredential));
      assert.notEqual(rawRow.rows[0].credential_hash, initialCredential);
      assert.equal(verifyDeviceCredential(initialCredential, rawRow.rows[0].credential_hash), true);
      assert.equal(verifyDeviceCredential('wrong-credential', rawRow.rows[0].credential_hash), false);

      const listed = await repo.listDevices(orgId);
      assert.equal(listed.length, 1);
      assert.equal((listed[0] as unknown as Record<string, unknown>)['credential_hash'], undefined);
    });

    await t.test('2. Fail-closed policy enforcement: missing/disabled policies & NULL/non-positive lease reject lease', async () => {
      // Enable device first, but policies are still missing
      await repo.enableDevice(orgId, deviceId, adminUserId);

      // Missing org policy -> rejected
      await assert.rejects(() => repo.requestLease(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'ORG_OFFLINE_DISABLED';
      });

      // Invalid non-positive max_lease_minutes -> rejected
      await assert.rejects(
        () => repo.upsertOrgPolicy(orgId, adminUserId, { offline_enabled: true, max_lease_minutes: 0 }),
        (err: unknown) => err instanceof OfflineDeviceError && err.code === 'INVALID_LEASE_DURATION',
      );

      // Org policy disabled -> rejected
      await repo.upsertOrgPolicy(orgId, adminUserId, { offline_enabled: false, max_lease_minutes: 60 });
      await assert.rejects(() => repo.requestLease(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'ORG_OFFLINE_DISABLED';
      });

      // Org enabled, NULL max_lease_minutes, branch policy missing -> rejected
      await repo.upsertOrgPolicy(orgId, adminUserId, { offline_enabled: true, max_lease_minutes: null });
      await assert.rejects(() => repo.requestLease(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'BRANCH_OFFLINE_DISABLED';
      });

      // Branch policy disabled -> rejected
      await repo.upsertBranchPolicy(orgId, branchId, adminUserId, { offline_enabled: false });
      await assert.rejects(() => repo.requestLease(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'BRANCH_OFFLINE_DISABLED';
      });

      // Branch enabled, but org max_lease_minutes still NULL -> rejected
      await repo.upsertBranchPolicy(orgId, branchId, adminUserId, { offline_enabled: true });
      await assert.rejects(() => repo.requestLease(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'LEASE_DURATION_NOT_CONFIGURED';
      });
    });

    await t.test('3. Lease issuance, heartbeat without lease extension, and expired lease rejection', async () => {
      await repo.upsertOrgPolicy(orgId, adminUserId, { offline_enabled: true, max_lease_minutes: 30 });

      const grant = await repo.requestLease(deviceId, initialCredential);
      assert.equal(grant.device_id, deviceId);
      assert.equal(grant.organization_id, orgId);
      assert.equal(grant.branch_id, branchId);
      assert.equal(grant.lease_version, 2);
      const diffMs = Date.parse(grant.lease_expires_at) - Date.parse(grant.lease_issued_at);
      assert.equal(diffMs, 30 * 60_000);

      // Heartbeat updates last_heartbeat_at and does NOT extend lease_expires_at
      const hb = await repo.heartbeat(deviceId, initialCredential);
      assert.equal(hb.lease_expires_at, grant.lease_expires_at);
      assert.ok(hb.last_heartbeat_at);

      // Simulate expired lease -> heartbeat must fail closed
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      await pool.query(
        `UPDATE offline_authorized_devices SET lease_expires_at = $2 WHERE id = $1`,
        [deviceId, pastIso],
      );
      await assert.rejects(() => repo.heartbeat(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'LEASE_EXPIRED';
      });

      // Re-issue fresh lease
      const fresh = await repo.requestLease(deviceId, initialCredential);
      assert.equal(fresh.lease_version, 3);
    });

    await t.test('4. Credential rotation invalidates old credential immediately; new credential works', async () => {
      const rot = await repo.rotateCredential(orgId, deviceId, adminUserId);
      rotatedCredential = rot.credential;
      assert.notEqual(rotatedCredential, initialCredential);
      assert.equal(rot.device.lease_version, 4);

      // Old credential rejected with generic 401
      await assert.rejects(() => repo.heartbeat(deviceId, initialCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.status === 401 && err.code === 'AUTH_FAILED';
      });
      // Unknown device ID returns same generic 401
      await assert.rejects(() => repo.heartbeat(crypto.randomUUID(), rotatedCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.status === 401 && err.code === 'AUTH_FAILED';
      });
      // New credential succeeds
      const hb = await repo.heartbeat(deviceId, rotatedCredential);
      assert.equal(hb.device_id, deviceId);
    });

    await t.test('5. Cross-organization isolation and disabled device rejection', async () => {
      await assert.rejects(() => repo.getDevice(otherOrgId, deviceId), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.status === 404;
      });
      await assert.rejects(
        () =>
          repo.registerDevice(orgId, adminUserId, {
            branch_id: otherBranchId,
            assigned_user_id: cashierUserId,
            device_label: 'Cross-Org-Attempt',
          }),
        (err: unknown) => err instanceof OfflineDeviceError && err.status === 404,
      );

      // Disable device -> lease & heartbeat rejected
      await repo.disableDevice(orgId, deviceId, adminUserId);
      await assert.rejects(() => repo.requestLease(deviceId, rotatedCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'DEVICE_NOT_ENABLED';
      });
      await assert.rejects(() => repo.heartbeat(deviceId, rotatedCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'DEVICE_NOT_ENABLED';
      });
    });

    await t.test('6. Concurrent lease vs revocation serializes safely; revocation is permanent', async () => {
      await repo.enableDevice(orgId, deviceId, adminUserId);

      // Fire lease request and permanent revocation concurrently
      const [leaseRes, revokeRes] = await Promise.allSettled([
        repo.requestLease(deviceId, rotatedCredential),
        repo.revokeDevice(orgId, deviceId, adminUserId, 'Lost terminal'),
      ]);
      assert.equal(revokeRes.status, 'fulfilled');
      assert.ok(leaseRes.status === 'fulfilled' || leaseRes.status === 'rejected');

      // After revocation commits, NO lease, heartbeat, enable, or credential rotation may succeed
      await assert.rejects(() => repo.requestLease(deviceId, rotatedCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'DEVICE_NOT_ENABLED';
      });
      await assert.rejects(() => repo.heartbeat(deviceId, rotatedCredential), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'DEVICE_NOT_ENABLED';
      });
      await assert.rejects(() => repo.enableDevice(orgId, deviceId, adminUserId), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'DEVICE_REVOKED';
      });
      await assert.rejects(() => repo.rotateCredential(orgId, deviceId, adminUserId), (err: unknown) => {
        return err instanceof OfflineDeviceError && err.code === 'DEVICE_REVOKED';
      });

      // Verify append-only audit log recorded the lifecycle events without any plaintext secret
      const auditRes = await pool.query<{ event_type: string; metadata_json: string }>(
        `SELECT event_type, metadata_json FROM offline_device_audit_log WHERE organization_id = $1`,
        [orgId],
      );
      const types = new Set(auditRes.rows.map((r) => r.event_type));
      for (const expected of [
        'ORG_POLICY_UPDATED',
        'BRANCH_POLICY_UPDATED',
        'REGISTERED',
        'ENABLED',
        'DISABLED',
        'CREDENTIAL_ROTATED',
        'LEASE_ISSUED',
        'HEARTBEAT',
        'REVOKED',
      ]) {
        assert.ok(types.has(expected), `Expected audit event ${expected}`);
      }
      for (const row of auditRes.rows) {
        assert.ok(!row.metadata_json.includes(initialCredential), 'Plaintext initial credential leaked in audit');
        assert.ok(!row.metadata_json.includes(rotatedCredential), 'Plaintext rotated credential leaked in audit');
      }
    });
  } finally {
    await pool.end();
  }
});
