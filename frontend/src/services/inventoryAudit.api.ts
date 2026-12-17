/**
 * Inventory Audit API Client (Stage IA-3)
 *
 * Wraps the six persistent backend endpoints implemented in Stage IA-2:
 *   POST   /api/v1/inventory/audits
 *   GET    /api/v1/inventory/audits
 *   GET    /api/v1/inventory/audits/:sessionId
 *   PATCH  /api/v1/inventory/audits/:sessionId/items/:productId
 *   GET    /api/v1/inventory/audits/:sessionId/items/:productId/revisions
 *   POST   /api/v1/inventory/audits/:sessionId/complete
 */

import { httpClient } from '@/lib/http/httpClient';

export type AuditSessionStatus = 'IN_PROGRESS' | 'COMPLETED';
export type AuditItemStatus = 'UNCOUNTED' | 'MATCHED' | 'SURPLUS' | 'SHORTAGE';

export interface InventoryAuditSession {
  id: string;
  session_code: string;
  organization_id: string;
  branch_id: string;
  started_by: string;
  started_at: string;
  updated_at: string;
  status: AuditSessionStatus;
  completed_by: string | null;
  completed_at: string | null;
}

export interface InventoryAuditItemView {
  id: string;
  session_id: string;
  product_id: string;
  product_name: string;
  sku: string;
  barcode: string | null;
  category: string | null;
  brand: string | null;
  company: string | null;
  color: string | null;
  quality: string | null;
  initial_system_qty: number;
  live_qty: number;
  counted_system_qty: number | null;
  audit_quantity: number | null;
  variance: number | null;
  audit_status: AuditItemStatus;
  recount_required: boolean;
  note: string | null;
  counted_by: string | null;
  counted_at: string | null;
}

export interface InventoryAuditSessionWithItems {
  session: InventoryAuditSession;
  items: InventoryAuditItemView[];
}

export interface InventoryAuditItemRevision {
  id: string;
  audit_item_id: string;
  counted_system_qty: number;
  audit_quantity: number;
  variance: number;
  audit_status: Exclude<AuditItemStatus, 'UNCOUNTED'>;
  note: string | null;
  counted_by: string;
  counted_at: string;
}

export interface SaveAuditItemResponse {
  item_id: string;
  counted_system_qty: number;
  audit_quantity: number;
  variance: number;
  audit_status: Exclude<AuditItemStatus, 'UNCOUNTED'>;
  revision_id: string;
}

export const inventoryAuditApi = {
  async startSession(branchId: string): Promise<InventoryAuditSession> {
    const data = await httpClient.post<{ session: InventoryAuditSession }>('/api/v1/inventory/audits', {
      branch_id: branchId,
    });
    return data.session;
  },

  async listSessions(branchId: string, status?: AuditSessionStatus): Promise<InventoryAuditSession[]> {
    const qs = new URLSearchParams({ branch_id: branchId });
    if (status) qs.set('status', status);
    const data = await httpClient.get<{ sessions: InventoryAuditSession[] }>(
      `/api/v1/inventory/audits?${qs.toString()}`
    );
    return Array.isArray(data?.sessions) ? data.sessions : [];
  },

  async getSessionWithItems(sessionId: string, branchId: string): Promise<InventoryAuditSessionWithItems> {
    const qs = new URLSearchParams({ branch_id: branchId });
    return httpClient.get<InventoryAuditSessionWithItems>(
      `/api/v1/inventory/audits/${encodeURIComponent(sessionId)}?${qs.toString()}`
    );
  },

  async saveItem(
    sessionId: string,
    productId: string,
    payload: { branch_id: string; audit_quantity: number; note?: string | null }
  ): Promise<SaveAuditItemResponse> {
    return httpClient.patch<SaveAuditItemResponse>(
      `/api/v1/inventory/audits/${encodeURIComponent(sessionId)}/items/${encodeURIComponent(productId)}`,
      payload
    );
  },

  async getItemRevisions(
    sessionId: string,
    productId: string,
    branchId: string
  ): Promise<InventoryAuditItemRevision[]> {
    const qs = new URLSearchParams({ branch_id: branchId });
    const data = await httpClient.get<{ revisions: InventoryAuditItemRevision[] }>(
      `/api/v1/inventory/audits/${encodeURIComponent(sessionId)}/items/${encodeURIComponent(productId)}/revisions?${qs.toString()}`
    );
    return Array.isArray(data?.revisions) ? data.revisions : [];
  },

  async completeSession(sessionId: string, branchId: string): Promise<InventoryAuditSession> {
    const data = await httpClient.post<{ session: InventoryAuditSession }>(
      `/api/v1/inventory/audits/${encodeURIComponent(sessionId)}/complete`,
      { branch_id: branchId }
    );
    return data.session;
  },
};
