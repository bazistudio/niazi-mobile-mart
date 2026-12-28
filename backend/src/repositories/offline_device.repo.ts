import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';

export class OfflineDeviceError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'OfflineDeviceError';
    this.status = status;
    this.code = code;
  }
}

export type OfflineDeviceStatus = 'DISABLED' | 'ENABLED' | 'REVOKED';

export interface OfflineOrgPolicyDto {
  organization_id: string;
  offline_enabled: boolean;
  max_lease_minutes: number | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface OfflineBranchPolicyDto {
  branch_id: string;
  organization_id: string;
  offline_enabled: boolean;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Public device DTO — NEVER includes `credential_hash` or plaintext secrets. */
export interface OfflineDeviceDto {
  id: string;
  organization_id: string;
  branch_id: string;
  assigned_user_id: string;
  device_label: string;
  status: OfflineDeviceStatus;
  lease_version: number;
  lease_issued_at: string | null;
  lease_expires_at: string | null;
  last_heartbeat_at: string | null;
  last_sync_at: string | null;
  app_version: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  revocation_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceRegistrationResult {
  device: OfflineDeviceDto;
  credential: string; // Returned ONCE; never persisted in plaintext
}

export interface LeaseGrantDto {
  device_id: string;
  organization_id: string;
  branch_id: string;
  assigned_user_id: string;
  lease_version: number;
  lease_issued_at: string;
  lease_expires_at: string;
}

export interface HeartbeatResultDto {
  device_id: string;
  status: OfflineDeviceStatus;
  lease_version: number;
  lease_expires_at: string | null;
  last_heartbeat_at: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && UUID_RE.test(value);
}

/** Generates a 256-bit cryptographically secure device credential. */
export function generateDeviceCredential(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Computes lowercase hex SHA-256 hash of a device credential. */
export function hashDeviceCredential(credential: string): string {
  return crypto.createHash('sha256').update(credential, 'utf8').digest('hex');
}

/** Constant-time credential verification with explicit buffer length check. */
export function verifyDeviceCredential(presented: string, storedHexHash: string): boolean {
  if (!presented || !storedHexHash) return false;
  const computed = Buffer.from(hashDeviceCredential(presented), 'utf8');
  const expected = Buffer.from(storedHexHash, 'utf8');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

const DEVICE_PUBLIC_COLUMNS = `
  id, organization_id, branch_id, assigned_user_id, device_label,
  status, lease_version, lease_issued_at, lease_expires_at,
  last_heartbeat_at, last_sync_at, app_version, revoked_at, revoked_by,
  revocation_reason, created_at, updated_at
`;

function mapPgError(err: unknown): never {
  if (err instanceof OfflineDeviceError) throw err;
  const pgErr = err as { code?: string; message?: string };
  if (pgErr?.code === '42P01') {
    throw new OfflineDeviceError(
      503,
      'SCHEMA_NOT_READY',
      'Offline device authorization schema (Migration 063) is not available',
    );
  }
  if (pgErr?.code === 'P0001' || pgErr?.code === '23514' || pgErr?.code === '23503') {
    throw new OfflineDeviceError(
      400,
      'CONSTRAINT_VIOLATION',
      'Operation rejected by authorization or ownership constraints',
    );
  }
  if (pgErr?.code === '23505') {
    throw new OfflineDeviceError(409, 'CONFLICT', 'Resource conflict');
  }
  throw new OfflineDeviceError(500, 'INTERNAL_ERROR', 'Internal offline authorization error');
}

export class OfflineDeviceRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure on broken connection
      }
      mapPgError(err);
    } finally {
      client.release();
    }
  }

  private async insertAuditEvent(
    client: PoolClient,
    params: {
      organization_id: string;
      device_id: string | null;
      branch_id: string | null;
      actor_user_id: string | null;
      event_type: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const now = new Date().toISOString();
    await client.query(
      `INSERT INTO offline_device_audit_log
         (id, organization_id, device_id, branch_id, actor_user_id, event_type, correlation_id, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8)`,
      [
        crypto.randomUUID(),
        params.organization_id,
        params.device_id,
        params.branch_id,
        params.actor_user_id,
        params.event_type,
        JSON.stringify(params.metadata ?? {}),
        now,
      ],
    );
  }

  // -------------------------------------------------------------------------
  // Organization Policy
  // -------------------------------------------------------------------------

  async getOrgPolicy(organizationId: string): Promise<OfflineOrgPolicyDto | null> {
    try {
      const res = await this.pool.query<OfflineOrgPolicyDto>(
        `SELECT organization_id, offline_enabled, max_lease_minutes, updated_by, created_at, updated_at
           FROM offline_org_policies
          WHERE organization_id = $1`,
        [organizationId],
      );
      return res.rows[0] ?? null;
    } catch (err) {
      mapPgError(err);
    }
  }

  async upsertOrgPolicy(
    organizationId: string,
    actorUserId: string,
    input: { offline_enabled: boolean; max_lease_minutes: number | null },
  ): Promise<OfflineOrgPolicyDto> {
    if (
      input.max_lease_minutes !== null &&
      (!Number.isInteger(input.max_lease_minutes) || input.max_lease_minutes <= 0)
    ) {
      throw new OfflineDeviceError(
        400,
        'INVALID_LEASE_DURATION',
        'max_lease_minutes must be a positive integer or null',
      );
    }

    return this.withTransaction(async (client) => {
      const now = new Date().toISOString();
      const res = await client.query<OfflineOrgPolicyDto>(
        `INSERT INTO offline_org_policies
           (organization_id, offline_enabled, max_lease_minutes, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (organization_id) DO UPDATE
           SET offline_enabled = EXCLUDED.offline_enabled,
               max_lease_minutes = EXCLUDED.max_lease_minutes,
               updated_by = EXCLUDED.updated_by,
               updated_at = EXCLUDED.updated_at
         RETURNING organization_id, offline_enabled, max_lease_minutes, updated_by, created_at, updated_at`,
        [organizationId, input.offline_enabled, input.max_lease_minutes, actorUserId, now],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: null,
        branch_id: null,
        actor_user_id: actorUserId,
        event_type: 'ORG_POLICY_UPDATED',
        metadata: {
          offline_enabled: input.offline_enabled,
          max_lease_minutes: input.max_lease_minutes,
        },
      });

      return res.rows[0];
    });
  }

  // -------------------------------------------------------------------------
  // Branch Policy
  // -------------------------------------------------------------------------

  async getBranchPolicy(
    organizationId: string,
    branchId: string,
  ): Promise<OfflineBranchPolicyDto | null> {
    try {
      const branchCheck = await this.pool.query(
        `SELECT id FROM branches WHERE id = $1 AND organization_id = $2`,
        [branchId, organizationId],
      );
      if (branchCheck.rowCount === 0) {
        throw new OfflineDeviceError(404, 'BRANCH_NOT_FOUND', 'Branch not found in organization');
      }

      const res = await this.pool.query<OfflineBranchPolicyDto>(
        `SELECT branch_id, organization_id, offline_enabled, updated_by, created_at, updated_at
           FROM offline_branch_policies
          WHERE branch_id = $1 AND organization_id = $2`,
        [branchId, organizationId],
      );
      return res.rows[0] ?? null;
    } catch (err) {
      mapPgError(err);
    }
  }

  async upsertBranchPolicy(
    organizationId: string,
    branchId: string,
    actorUserId: string,
    input: { offline_enabled: boolean },
  ): Promise<OfflineBranchPolicyDto> {
    return this.withTransaction(async (client) => {
      const branchCheck = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND organization_id = $2 FOR SHARE`,
        [branchId, organizationId],
      );
      if (branchCheck.rowCount === 0) {
        throw new OfflineDeviceError(404, 'BRANCH_NOT_FOUND', 'Branch not found in organization');
      }

      const now = new Date().toISOString();
      const res = await client.query<OfflineBranchPolicyDto>(
        `INSERT INTO offline_branch_policies
           (branch_id, organization_id, offline_enabled, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (branch_id) DO UPDATE
           SET offline_enabled = EXCLUDED.offline_enabled,
               updated_by = EXCLUDED.updated_by,
               updated_at = EXCLUDED.updated_at
         RETURNING branch_id, organization_id, offline_enabled, updated_by, created_at, updated_at`,
        [branchId, organizationId, input.offline_enabled, actorUserId, now],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: null,
        branch_id: branchId,
        actor_user_id: actorUserId,
        event_type: 'BRANCH_POLICY_UPDATED',
        metadata: { offline_enabled: input.offline_enabled },
      });

      return res.rows[0];
    });
  }

  // -------------------------------------------------------------------------
  // Device Registration & Management
  // -------------------------------------------------------------------------

  async registerDevice(
    organizationId: string,
    actorUserId: string,
    input: { branch_id: string; assigned_user_id: string; device_label: string },
  ): Promise<DeviceRegistrationResult> {
    const label = input.device_label.trim();
    if (!label || label.length > 120) {
      throw new OfflineDeviceError(400, 'INVALID_LABEL', 'device_label must be 1-120 characters');
    }

    return this.withTransaction(async (client) => {
      // Verify branch belongs to authenticated organization
      const branchCheck = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND organization_id = $2 FOR SHARE`,
        [input.branch_id, organizationId],
      );
      if (branchCheck.rowCount === 0) {
        throw new OfflineDeviceError(404, 'BRANCH_NOT_FOUND', 'Branch not found in organization');
      }

      const deviceId = crypto.randomUUID();
      const credential = generateDeviceCredential();
      const credentialHash = hashDeviceCredential(credential);
      const now = new Date().toISOString();

      const res = await client.query<OfflineDeviceDto>(
        `INSERT INTO offline_authorized_devices
           (id, organization_id, branch_id, assigned_user_id, device_label, credential_hash,
            status, lease_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'DISABLED', 1, $7, $7)
         RETURNING ${DEVICE_PUBLIC_COLUMNS}`,
        [deviceId, organizationId, input.branch_id, input.assigned_user_id, label, credentialHash, now],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: deviceId,
        branch_id: input.branch_id,
        actor_user_id: actorUserId,
        event_type: 'REGISTERED',
        metadata: { assigned_user_id: input.assigned_user_id, device_label: label },
      });

      return { device: res.rows[0], credential };
    });
  }

  async listDevices(organizationId: string): Promise<OfflineDeviceDto[]> {
    try {
      const res = await this.pool.query<OfflineDeviceDto>(
        `SELECT ${DEVICE_PUBLIC_COLUMNS}
           FROM offline_authorized_devices
          WHERE organization_id = $1
          ORDER BY created_at DESC`,
        [organizationId],
      );
      return res.rows;
    } catch (err) {
      mapPgError(err);
    }
  }

  async getDevice(organizationId: string, deviceId: string): Promise<OfflineDeviceDto> {
    try {
      const res = await this.pool.query<OfflineDeviceDto>(
        `SELECT ${DEVICE_PUBLIC_COLUMNS}
           FROM offline_authorized_devices
          WHERE id = $1 AND organization_id = $2`,
        [deviceId, organizationId],
      );
      if (res.rowCount === 0) {
        throw new OfflineDeviceError(404, 'DEVICE_NOT_FOUND', 'Device not found');
      }
      return res.rows[0];
    } catch (err) {
      mapPgError(err);
    }
  }

  async enableDevice(
    organizationId: string,
    deviceId: string,
    actorUserId: string,
  ): Promise<OfflineDeviceDto> {
    return this.withTransaction(async (client) => {
      const locked = await client.query<OfflineDeviceDto>(
        `SELECT ${DEVICE_PUBLIC_COLUMNS}
           FROM offline_authorized_devices
          WHERE id = $1 AND organization_id = $2
            FOR UPDATE`,
        [deviceId, organizationId],
      );
      if (locked.rowCount === 0) {
        throw new OfflineDeviceError(404, 'DEVICE_NOT_FOUND', 'Device not found');
      }
      const existing = locked.rows[0];
      if (existing.status === 'REVOKED') {
        throw new OfflineDeviceError(409, 'DEVICE_REVOKED', 'Revoked devices cannot be enabled');
      }

      const now = new Date().toISOString();
      const updated = await client.query<OfflineDeviceDto>(
        `UPDATE offline_authorized_devices
            SET status = 'ENABLED', updated_at = $3
          WHERE id = $1 AND organization_id = $2
         RETURNING ${DEVICE_PUBLIC_COLUMNS}`,
        [deviceId, organizationId, now],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: deviceId,
        branch_id: existing.branch_id,
        actor_user_id: actorUserId,
        event_type: 'ENABLED',
      });

      return updated.rows[0];
    });
  }

  async disableDevice(
    organizationId: string,
    deviceId: string,
    actorUserId: string,
  ): Promise<OfflineDeviceDto> {
    return this.withTransaction(async (client) => {
      const locked = await client.query<OfflineDeviceDto>(
        `SELECT ${DEVICE_PUBLIC_COLUMNS}
           FROM offline_authorized_devices
          WHERE id = $1 AND organization_id = $2
            FOR UPDATE`,
        [deviceId, organizationId],
      );
      if (locked.rowCount === 0) {
        throw new OfflineDeviceError(404, 'DEVICE_NOT_FOUND', 'Device not found');
      }
      const existing = locked.rows[0];
      if (existing.status === 'REVOKED') {
        throw new OfflineDeviceError(409, 'DEVICE_REVOKED', 'Revoked devices cannot be disabled');
      }

      const now = new Date().toISOString();
      const updated = await client.query<OfflineDeviceDto>(
        `UPDATE offline_authorized_devices
            SET status = 'DISABLED', updated_at = $3
          WHERE id = $1 AND organization_id = $2
         RETURNING ${DEVICE_PUBLIC_COLUMNS}`,
        [deviceId, organizationId, now],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: deviceId,
        branch_id: existing.branch_id,
        actor_user_id: actorUserId,
        event_type: 'DISABLED',
      });

      return updated.rows[0];
    });
  }

  async revokeDevice(
    organizationId: string,
    deviceId: string,
    actorUserId: string,
    reason?: string | null,
  ): Promise<OfflineDeviceDto> {
    return this.withTransaction(async (client) => {
      const locked = await client.query<OfflineDeviceDto>(
        `SELECT ${DEVICE_PUBLIC_COLUMNS}
           FROM offline_authorized_devices
          WHERE id = $1 AND organization_id = $2
            FOR UPDATE`,
        [deviceId, organizationId],
      );
      if (locked.rowCount === 0) {
        throw new OfflineDeviceError(404, 'DEVICE_NOT_FOUND', 'Device not found');
      }
      const existing = locked.rows[0];
      if (existing.status === 'REVOKED') {
        throw new OfflineDeviceError(409, 'ALREADY_REVOKED', 'Device is already revoked');
      }

      const now = new Date().toISOString();
      const cleanReason = reason && reason.trim() ? reason.trim().slice(0, 500) : 'Revoked by administrator';
      const updated = await client.query<OfflineDeviceDto>(
        `UPDATE offline_authorized_devices
            SET status = 'REVOKED',
                revoked_at = $3,
                revoked_by = $4,
                revocation_reason = $5,
                updated_at = $3
          WHERE id = $1 AND organization_id = $2
         RETURNING ${DEVICE_PUBLIC_COLUMNS}`,
        [deviceId, organizationId, now, actorUserId, cleanReason],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: deviceId,
        branch_id: existing.branch_id,
        actor_user_id: actorUserId,
        event_type: 'REVOKED',
        metadata: { reason: cleanReason },
      });

      return updated.rows[0];
    });
  }

  async rotateCredential(
    organizationId: string,
    deviceId: string,
    actorUserId: string,
  ): Promise<DeviceRegistrationResult> {
    return this.withTransaction(async (client) => {
      const locked = await client.query<OfflineDeviceDto>(
        `SELECT ${DEVICE_PUBLIC_COLUMNS}
           FROM offline_authorized_devices
          WHERE id = $1 AND organization_id = $2
            FOR UPDATE`,
        [deviceId, organizationId],
      );
      if (locked.rowCount === 0) {
        throw new OfflineDeviceError(404, 'DEVICE_NOT_FOUND', 'Device not found');
      }
      const existing = locked.rows[0];
      if (existing.status === 'REVOKED') {
        throw new OfflineDeviceError(409, 'DEVICE_REVOKED', 'Cannot rotate credentials for a revoked device');
      }

      const credential = generateDeviceCredential();
      const credentialHash = hashDeviceCredential(credential);
      const now = new Date().toISOString();

      const updated = await client.query<OfflineDeviceDto>(
        `UPDATE offline_authorized_devices
            SET credential_hash = $3,
                lease_version = lease_version + 1,
                updated_at = $4
          WHERE id = $1 AND organization_id = $2
         RETURNING ${DEVICE_PUBLIC_COLUMNS}`,
        [deviceId, organizationId, credentialHash, now],
      );

      await this.insertAuditEvent(client, {
        organization_id: organizationId,
        device_id: deviceId,
        branch_id: existing.branch_id,
        actor_user_id: actorUserId,
        event_type: 'CREDENTIAL_ROTATED',
        metadata: { new_lease_version: updated.rows[0].lease_version },
      });

      return { device: updated.rows[0], credential };
    });
  }

  // -------------------------------------------------------------------------
  // Device-Authenticated Operations (Fail-Closed)
  // -------------------------------------------------------------------------

  private async authenticateAndValidateDevicePolicy(
    client: PoolClient,
    deviceId: string,
    presentedCredential: string,
  ): Promise<{
    device: OfflineDeviceDto & { credential_hash: string };
    maxLeaseMinutes: number | null;
  }> {
    const devRes = await client.query<OfflineDeviceDto & { credential_hash: string }>(
      `SELECT ${DEVICE_PUBLIC_COLUMNS}, credential_hash
         FROM offline_authorized_devices
        WHERE id = $1
          FOR UPDATE`,
      [deviceId],
    );
    if (devRes.rowCount === 0) {
      throw new OfflineDeviceError(401, 'AUTH_FAILED', 'Invalid device credentials');
    }
    const device = devRes.rows[0];
    if (!verifyDeviceCredential(presentedCredential, device.credential_hash)) {
      throw new OfflineDeviceError(401, 'AUTH_FAILED', 'Invalid device credentials');
    }
    if (device.status !== 'ENABLED') {
      throw new OfflineDeviceError(403, 'DEVICE_NOT_ENABLED', 'Device is not authorized for offline operation');
    }

    // Verify organization policy (fail-closed)
    const orgPolicyRes = await client.query<{ offline_enabled: boolean; max_lease_minutes: number | null }>(
      `SELECT offline_enabled, max_lease_minutes
         FROM offline_org_policies
        WHERE organization_id = $1
          FOR SHARE`,
      [device.organization_id],
    );
    if (orgPolicyRes.rowCount === 0 || !orgPolicyRes.rows[0].offline_enabled) {
      throw new OfflineDeviceError(403, 'ORG_OFFLINE_DISABLED', 'Organization offline policy is disabled');
    }

    // Verify branch policy (fail-closed)
    const branchPolicyRes = await client.query<{ offline_enabled: boolean }>(
      `SELECT offline_enabled
         FROM offline_branch_policies
        WHERE branch_id = $1 AND organization_id = $2
          FOR SHARE`,
      [device.branch_id, device.organization_id],
    );
    if (branchPolicyRes.rowCount === 0 || !branchPolicyRes.rows[0].offline_enabled) {
      throw new OfflineDeviceError(403, 'BRANCH_OFFLINE_DISABLED', 'Branch offline policy is disabled');
    }

    // Verify assigned user is still active in the organization/branch
    const userRes = await client.query<{ is_active: number }>(
      `SELECT u.is_active
         FROM users u
         JOIN branches b ON b.id = u.branch_id
        WHERE u.id = $1 AND b.organization_id = $2`,
      [device.assigned_user_id, device.organization_id],
    );
    if (userRes.rowCount === 0 || userRes.rows[0].is_active !== 1) {
      throw new OfflineDeviceError(403, 'ASSIGNED_USER_INACTIVE', 'Assigned user is no longer active');
    }

    return { device, maxLeaseMinutes: orgPolicyRes.rows[0].max_lease_minutes };
  }

  async requestLease(deviceId: string, presentedCredential: string): Promise<LeaseGrantDto> {
    return this.withTransaction(async (client) => {
      const { device, maxLeaseMinutes } = await this.authenticateAndValidateDevicePolicy(
        client,
        deviceId,
        presentedCredential,
      );

      if (maxLeaseMinutes === null || maxLeaseMinutes <= 0) {
        throw new OfflineDeviceError(
          403,
          'LEASE_DURATION_NOT_CONFIGURED',
          'Organization max_lease_minutes is not configured',
        );
      }

      const nowMs = Date.now();
      const issuedAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + maxLeaseMinutes * 60_000).toISOString();

      const updated = await client.query<{ lease_version: number }>(
        `UPDATE offline_authorized_devices
            SET lease_version = lease_version + 1,
                lease_issued_at = $2,
                lease_expires_at = $3,
                updated_at = $2
          WHERE id = $1
         RETURNING lease_version`,
        [device.id, issuedAt, expiresAt],
      );

      const newLeaseVersion = updated.rows[0].lease_version;
      await this.insertAuditEvent(client, {
        organization_id: device.organization_id,
        device_id: device.id,
        branch_id: device.branch_id,
        actor_user_id: device.assigned_user_id,
        event_type: 'LEASE_ISSUED',
        metadata: { lease_version: newLeaseVersion, lease_expires_at: expiresAt },
      });

      return {
        device_id: device.id,
        organization_id: device.organization_id,
        branch_id: device.branch_id,
        assigned_user_id: device.assigned_user_id,
        lease_version: newLeaseVersion,
        lease_issued_at: issuedAt,
        lease_expires_at: expiresAt,
      };
    });
  }

  async heartbeat(
    deviceId: string,
    presentedCredential: string,
    appVersion?: string | null,
  ): Promise<HeartbeatResultDto> {
    let normalizedVersion: string | null = null;
    if (appVersion !== undefined && appVersion !== null) {
      const trimmed = String(appVersion).trim();
      if (!trimmed || trimmed.length > 32) {
        throw new OfflineDeviceError(
          400,
          'VALIDATION_ERROR',
          'app_version must be a non-empty string of at most 32 characters',
        );
      }
      normalizedVersion = trimmed;
    }

    return this.withTransaction(async (client) => {
      const { device } = await this.authenticateAndValidateDevicePolicy(
        client,
        deviceId,
        presentedCredential,
      );

      const nowMs = Date.now();
      if (device.lease_expires_at && Date.parse(device.lease_expires_at) <= nowMs) {
        throw new OfflineDeviceError(403, 'LEASE_EXPIRED', 'Device offline lease has expired');
      }

      const now = new Date(nowMs).toISOString();
      await client.query(
        `UPDATE offline_authorized_devices
            SET last_heartbeat_at = $2,
                app_version = COALESCE($3, app_version),
                updated_at = $2
          WHERE id = $1`,
        [device.id, now, normalizedVersion],
      );

      await this.insertAuditEvent(client, {
        organization_id: device.organization_id,
        device_id: device.id,
        branch_id: device.branch_id,
        actor_user_id: device.assigned_user_id,
        event_type: 'HEARTBEAT',
        metadata: { lease_version: device.lease_version },
      });

      return {
        device_id: device.id,
        status: device.status,
        lease_version: device.lease_version,
        lease_expires_at: device.lease_expires_at,
        last_heartbeat_at: now,
      };
    });
  }
}
