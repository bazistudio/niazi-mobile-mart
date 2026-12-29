import { httpClient } from '@/lib/http/httpClient';

export interface OfflineOrgPolicy {
  organization_id: string;
  offline_enabled: boolean;
  max_lease_minutes: number | null;
  policy?: Record<string, unknown> | null;
}

export interface OfflineBranchPolicy {
  branch_id: string;
  organization_id: string;
  offline_enabled: boolean;
  policy?: Record<string, unknown> | null;
}

export interface OfflineDeviceRecord {
  id: string;
  organization_id: string;
  branch_id: string;
  assigned_user_id: string;
  device_label: string;
  status: string;
  is_enabled?: boolean;
  revoked_at?: string | null;
  revoke_reason?: string | null;
  last_heartbeat_at?: string | null;
  last_lease_granted_at?: string | null;
  app_version?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface RegisterDeviceResponse {
  device: OfflineDeviceRecord;
  credential: string;
}

export const offlineDeviceApi = {
  getOrgPolicy: async (): Promise<OfflineOrgPolicy> => {
    return httpClient.get<OfflineOrgPolicy>('/api/v1/offline-devices/policies/org');
  },

  updateOrgPolicy: async (payload: {
    offline_enabled: boolean;
    max_lease_minutes: number | null;
  }): Promise<OfflineOrgPolicy> => {
    return httpClient.put<OfflineOrgPolicy>('/api/v1/offline-devices/policies/org', payload);
  },

  getBranchPolicy: async (branchId: string): Promise<OfflineBranchPolicy> => {
    return httpClient.get<OfflineBranchPolicy>(
      `/api/v1/offline-devices/policies/branches/${encodeURIComponent(branchId)}`
    );
  },

  updateBranchPolicy: async (
    branchId: string,
    payload: { offline_enabled: boolean }
  ): Promise<OfflineBranchPolicy> => {
    return httpClient.put<OfflineBranchPolicy>(
      `/api/v1/offline-devices/policies/branches/${encodeURIComponent(branchId)}`,
      payload
    );
  },

  listDevices: async (): Promise<OfflineDeviceRecord[]> => {
    return httpClient.get<OfflineDeviceRecord[]>('/api/v1/offline-devices');
  },

  registerDevice: async (payload: {
    branch_id: string;
    assigned_user_id: string;
    device_label: string;
  }): Promise<RegisterDeviceResponse> => {
    return httpClient.post<RegisterDeviceResponse>('/api/v1/offline-devices', payload);
  },

  enableDevice: async (deviceId: string): Promise<OfflineDeviceRecord> => {
    return httpClient.post<OfflineDeviceRecord>(
      `/api/v1/offline-devices/${encodeURIComponent(deviceId)}/enable`,
      {}
    );
  },

  disableDevice: async (deviceId: string): Promise<OfflineDeviceRecord> => {
    return httpClient.post<OfflineDeviceRecord>(
      `/api/v1/offline-devices/${encodeURIComponent(deviceId)}/disable`,
      {}
    );
  },

  revokeDevice: async (deviceId: string, reason?: string): Promise<OfflineDeviceRecord> => {
    return httpClient.post<OfflineDeviceRecord>(
      `/api/v1/offline-devices/${encodeURIComponent(deviceId)}/revoke`,
      { reason: reason?.trim() || undefined }
    );
  },

  rotateDeviceCredential: async (deviceId: string): Promise<RegisterDeviceResponse> => {
    return httpClient.post<RegisterDeviceResponse>(
      `/api/v1/offline-devices/${encodeURIComponent(deviceId)}/rotate-credential`,
      {}
    );
  },
};
