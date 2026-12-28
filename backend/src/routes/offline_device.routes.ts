import { Router, Request, Response } from 'express';
import { Pool } from 'pg';
import { buildAuthMiddleware, isOrgAdmin, RequestIdentity } from '../auth';
import {
  isValidUuid,
  OfflineDeviceError,
  OfflineDeviceRepository,
} from '../repositories/offline_device.repo';

function requireOrgAdmin(req: Request, res: Response): RequestIdentity | null {
  const identity = req.identity;
  if (!identity || !isOrgAdmin(identity)) {
    res.status(403).json({
      error: 'Access denied: Organization administrator role required',
      code: 'FORBIDDEN',
    });
    return null;
  }
  return identity;
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof OfflineDeviceError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: 'Internal offline authorization error', code: 'INTERNAL_ERROR' });
}

export function buildOfflineDeviceRouter(pool: Pool): Router {
  const router = Router();
  const repo = new OfflineDeviceRepository(pool);

  // -------------------------------------------------------------------------
  // Device-Authenticated Endpoints (Credential Auth, Fail-Closed)
  // -------------------------------------------------------------------------

  router.post('/heartbeat', async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = body['device_id'];
    const credential = body['credential'];
    const rawAppVersion = body['app_version'];

    if (!isValidUuid(deviceId) || typeof credential !== 'string' || !credential.trim()) {
      res.status(401).json({ error: 'Invalid device credentials', code: 'AUTH_FAILED' });
      return;
    }

    let appVersion: string | null = null;
    if (rawAppVersion !== undefined && rawAppVersion !== null) {
      if (typeof rawAppVersion !== 'string' || !rawAppVersion.trim() || rawAppVersion.trim().length > 32) {
        res.status(400).json({
          error: 'app_version must be a non-empty string of at most 32 characters',
          code: 'VALIDATION_ERROR',
        });
        return;
      }
      appVersion = rawAppVersion.trim();
    }

    try {
      const result = await repo.heartbeat(deviceId, credential, appVersion);
      res.status(200).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/lease/request', async (req: Request, res: Response): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = body['device_id'];
    const credential = body['credential'];

    if (!isValidUuid(deviceId) || typeof credential !== 'string' || !credential.trim()) {
      res.status(401).json({ error: 'Invalid device credentials', code: 'AUTH_FAILED' });
      return;
    }

    try {
      const grant = await repo.requestLease(deviceId, credential);
      res.status(200).json(grant);
    } catch (err) {
      handleError(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Administrator Endpoints (JWT Auth + Org Admin Only)
  // -------------------------------------------------------------------------
  router.use(buildAuthMiddleware(pool));

  router.get('/policies/org', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    try {
      const policy = await repo.getOrgPolicy(identity.organization_id);
      res.status(200).json({
        organization_id: identity.organization_id,
        offline_enabled: policy?.offline_enabled ?? false,
        max_lease_minutes: policy?.max_lease_minutes ?? null,
        policy,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/policies/org', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body['offline_enabled'] !== 'boolean') {
      res.status(400).json({ error: 'offline_enabled must be a boolean', code: 'VALIDATION_ERROR' });
      return;
    }
    const maxLeaseRaw = body['max_lease_minutes'];
    if (
      maxLeaseRaw !== undefined &&
      maxLeaseRaw !== null &&
      (typeof maxLeaseRaw !== 'number' || !Number.isInteger(maxLeaseRaw) || maxLeaseRaw <= 0)
    ) {
      res.status(400).json({
        error: 'max_lease_minutes must be a positive integer or null',
        code: 'INVALID_LEASE_DURATION',
      });
      return;
    }

    try {
      const updated = await repo.upsertOrgPolicy(identity.organization_id, identity.user_id, {
        offline_enabled: body['offline_enabled'],
        max_lease_minutes: (maxLeaseRaw as number | null | undefined) ?? null,
      });
      res.status(200).json(updated);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/policies/branches/:branchId', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { branchId } = req.params as { branchId: string };
    if (!isValidUuid(branchId)) {
      res.status(400).json({ error: 'Invalid branchId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const policy = await repo.getBranchPolicy(identity.organization_id, branchId);
      res.status(200).json({
        branch_id: branchId,
        organization_id: identity.organization_id,
        offline_enabled: policy?.offline_enabled ?? false,
        policy,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.put('/policies/branches/:branchId', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { branchId } = req.params as { branchId: string };
    if (!isValidUuid(branchId)) {
      res.status(400).json({ error: 'Invalid branchId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body['offline_enabled'] !== 'boolean') {
      res.status(400).json({ error: 'offline_enabled must be a boolean', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const updated = await repo.upsertBranchPolicy(
        identity.organization_id,
        branchId,
        identity.user_id,
        { offline_enabled: body['offline_enabled'] },
      );
      res.status(200).json(updated);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isValidUuid(body['branch_id'])) {
      res.status(400).json({ error: 'Valid branch_id UUID is required', code: 'VALIDATION_ERROR' });
      return;
    }
    if (!isValidUuid(body['assigned_user_id'])) {
      res.status(400).json({ error: 'Valid assigned_user_id UUID is required', code: 'VALIDATION_ERROR' });
      return;
    }
    if (typeof body['device_label'] !== 'string' || !body['device_label'].trim()) {
      res.status(400).json({ error: 'device_label is required', code: 'VALIDATION_ERROR' });
      return;
    }

    try {
      const result = await repo.registerDevice(identity.organization_id, identity.user_id, {
        branch_id: body['branch_id'],
        assigned_user_id: body['assigned_user_id'],
        device_label: body['device_label'],
      });
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    try {
      const devices = await repo.listDevices(identity.organization_id);
      res.status(200).json(devices);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/:deviceId', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { deviceId } = req.params as { deviceId: string };
    if (!isValidUuid(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const device = await repo.getDevice(identity.organization_id, deviceId);
      res.status(200).json(device);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:deviceId/enable', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { deviceId } = req.params as { deviceId: string };
    if (!isValidUuid(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const device = await repo.enableDevice(identity.organization_id, deviceId, identity.user_id);
      res.status(200).json(device);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:deviceId/disable', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { deviceId } = req.params as { deviceId: string };
    if (!isValidUuid(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const device = await repo.disableDevice(identity.organization_id, deviceId, identity.user_id);
      res.status(200).json(device);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:deviceId/revoke', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { deviceId } = req.params as { deviceId: string };
    if (!isValidUuid(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const reason = typeof body['reason'] === 'string' ? body['reason'] : null;
    try {
      const device = await repo.revokeDevice(
        identity.organization_id,
        deviceId,
        identity.user_id,
        reason,
      );
      res.status(200).json(device);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:deviceId/rotate-credential', async (req: Request, res: Response): Promise<void> => {
    const identity = requireOrgAdmin(req, res);
    if (!identity) return;
    const { deviceId } = req.params as { deviceId: string };
    if (!isValidUuid(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId UUID', code: 'VALIDATION_ERROR' });
      return;
    }
    try {
      const result = await repo.rotateCredential(
        identity.organization_id,
        deviceId,
        identity.user_id,
      );
      res.status(200).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
