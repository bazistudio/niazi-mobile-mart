/**
 * Tauri IPC Client for Niazi Mobile Mart
 * Provides graceful fallback in browser mode and native IPC in Tauri mode.
 */

export interface HealthResponse {
  status: string;
  app_name: string;
  version: string;
  engine: string;
  timestamp_ms: number;
}

export type StaffRole =
  | 'ADMIN'
  | 'SHOP_ADMIN'
  | 'BRANCH_ADMIN'
  | 'MANAGER'
  | 'ACCOUNTANT'
  | 'SALESMAN'
  | 'CASHIER'
  | 'REPAIR_MECHANIC'
  | 'STAFF'
  | 'PUBLIC_USER';

export interface StaffOperationalLimits {
  max_discount_percent: number;
  can_price_override: boolean;
  can_refund: boolean;
  can_void_sale: boolean;
  can_view_profit: boolean;
}

export interface StaffAccessProfile {
  role_name?: string;
  permissions?: string[];
  allowed_pages?: string[];
  allowed_actions?: string[];
  limits?: StaffOperationalLimits;
}

export type UserStatus = 'active' | 'disabled' | 'pending' | 'rejected';

export interface SanitizedUser {
  id: string;
  name: string;
  username: string;
  role: StaffRole;
  status: UserStatus;
  is_active: boolean;
  must_change_password: boolean;
  has_pin: boolean;
  access_profile: StaffAccessProfile;
  branch_id?: string | null;
  branch_name?: string | null;
  created_at: string;
}

export interface BootstrapAdminPayload {
  name: string;
  username: string;
  password: string;
  pin?: string;
}

export interface UpdateCheckResponse {
  available: boolean;
  version: string;
  body?: string | null;
  current_version: string;
}

export interface UpdateProgressPayload {
  downloaded: number;
  total?: number | null;
  percentage?: number | null;
  status: 'downloading' | 'installing' | 'completed' | 'error';
  error?: string | null;
}

export interface BootstrapAdminResponse {
  user: SanitizedUser;
  recovery_key: string;
}

export interface RegisterStaffPayload {
  name: string;
  username: string;
  password: string;
}

export interface SessionContext {
  is_authenticated: boolean;
  is_locked: boolean;
  user_id: string | null;
  username: string | null;
  role: StaffRole | null;
  login_time_ms: number | null;
  access_profile: StaffAccessProfile | null;
}

export interface AuthResponse {
  user: SanitizedUser;
  session: SessionContext;
}

import { getAuthToken } from '../auth/core/auth.session';
import { composeAbortSignals } from '../http/abortUtils';

export const DEFAULT_CENTRAL_API_URL = 'https://niazi-server-860232188829.asia-south1.run.app';

export const isTauriEnvironment = (): boolean => {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
};

export const setCustomApiBaseUrl = (url: string): void => {
  if (typeof window !== 'undefined') {
    const cleanUrl = url.trim().replace(/\/+$/, '');
    localStorage.setItem('niazi_api_url', cleanUrl);
    (window as any).__API_BASE_URL__ = cleanUrl;
  }
};

export const getApiBaseUrl = (): string => {
  if (typeof window !== 'undefined') {
    if ((window as any).__API_BASE_URL__) {
      return (window as any).__API_BASE_URL__;
    }
    const storedUrl = localStorage.getItem('niazi_api_url');
    if (storedUrl && storedUrl.trim().length > 0) {
      return storedUrl.trim();
    }
  }
  const viteUrl = (import.meta as any).env?.VITE_API_BASE_URL;
  if (viteUrl && viteUrl.trim().length > 0) {
    return viteUrl.trim();
  }
  return DEFAULT_CENTRAL_API_URL;
};

// PERF-E: Default 10 s hard timeout for all HTTP calls via AbortController.
const HTTP_TIMEOUT_MS = 10_000;

export interface HttpFetchOptions extends RequestInit {
  timeoutMs?: number;
}

export async function httpFetch<T>(path: string, options: HttpFetchOptions = {}): Promise<T> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const url = `${getApiBaseUrl()}${path}`;
  if (import.meta.env?.DEV) {
    try {
      const u = new URL(url);
      const bId = u.searchParams.get('branch_id');
      console.log(`[API DEV] ${options.method || 'GET'} ${u.pathname}${bId ? ` [branch_id=${bId}]` : ''}`);
    } catch {}
  }

  // PACKAGE 3B-D: Merge caller signal with timeout signal via composeAbortSignals
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : HTTP_TIMEOUT_MS;
  const { signal: composedSignal, cleanup, isTimeout } = composeAbortSignals(options.signal, timeoutMs);

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
      signal: composedSignal,
    });
  } catch (fetchErr: any) {
    // If the request aborted due to timeout, surface clear TimeoutError
    if (isTimeout() || fetchErr?.name === 'TimeoutError') {
      const timeoutErr = new Error(`Request timeout after ${timeoutMs}ms: ${options.method || 'GET'} ${path}`);
      timeoutErr.name = 'TimeoutError';
      (timeoutErr as any).isTimeout = true;
      throw timeoutErr;
    }
    throw fetchErr;
  } finally {
    cleanup();
  }

  if (!res.ok) {
    let errorMsg = `HTTP Error ${res.status}`;
    try {
      const errData = await res.json();
      if (errData) {
        if (typeof errData === 'string') {
          errorMsg = errData;
        } else if (errData.message) {
          errorMsg = typeof errData.message === 'string' ? errData.message : JSON.stringify(errData.message);
        } else if (errData.error) {
          errorMsg = typeof errData.error === 'string' ? errData.error : JSON.stringify(errData.error);
        }
      }
    } catch {
      // Ignore JSON error
    }
    const err = new Error(errorMsg);
    (err as any).status = res.status;
    throw err;
  }

  const text = await res.text();
  if (!text) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}

export const tauriClient = {
  isTauri: isTauriEnvironment,

  // â”€â”€ Baseline Diagnostics â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async healthCheck(): Promise<HealthResponse> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<HealthResponse>('health_check');
    }
    try {
      const health = await httpFetch<HealthResponse>('/api/health');
      return health;
    } catch {
      return {
        status: 'ok',
        app_name: 'Niazi Mobile Mart (Web Fallback)',
        version: '1.0.1',
        engine: 'Browser Runtime',
        timestamp_ms: Date.now(),
      };
    }
  },

  async ping(message?: string): Promise<string> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string>('ping', { message });
    }
    return `pong (web fallback): ${message || 'hello'}`;
  },

  // â”€â”€ Auto-Updater â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async checkAppUpdate(): Promise<UpdateCheckResponse> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<UpdateCheckResponse>('check_app_update');
    }
    return {
      available: false,
      version: '1.1.3',
      body: 'Web fallback â€” updater is active only in native desktop app.',
      current_version: '1.1.3',
    };
  },

  async downloadAndInstallUpdate(): Promise<void> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<void>('download_and_install_update');
    }
    throw new Error('Automatic updates are supported in desktop mode only.');
  },

  async relaunchApp(): Promise<void> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<void>('relaunch_app');
    }
    window.location.reload();
  },

  async openExternalUrl(url: string): Promise<void> {
    if (isTauriEnvironment()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke<void>('open_external_url', { url });
        return;
      } catch {
        window.open(url, '_blank');
        return;
      }
    }
    window.open(url, '_blank');
  },

  // â”€â”€ Native Staff Authentication â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async authLogin(username: string, loginKey: string): Promise<AuthResponse> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<AuthResponse>('auth_login', {
        username,
        loginKey,
      });
    }
    const data = await httpFetch<{ token: string; user: SanitizedUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password: loginKey }),
    });

    if (data.token && typeof window !== 'undefined') {
      localStorage.setItem('niazi_token', data.token);
    }

    return {
      user: data.user,
      session: {
        is_authenticated: true,
        is_locked: false,
        user_id: data.user.id,
        username: data.user.username,
        role: data.user.role,
        login_time_ms: Date.now(),
        access_profile: data.user.access_profile,
      },
    };
  },

  async authLoginSnapshot(username: string, credential: string): Promise<AuthResponse> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      const session = await invoke<SessionContext>('auth_login_snapshot', {
        username,
        credential,
      });
      const user = await invoke<SanitizedUser | null>('auth_get_current_user');
      if (!user) {
        throw new Error('Failed to retrieve user after snapshot authentication');
      }
      return {
        user,
        session,
      };
    }
    throw new Error('Native snapshot authentication requires desktop environment');
  },

  async authBootstrapCentralSnapshots(token: string): Promise<void> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke<void>('auth_bootstrap_central_snapshots', { token });
    }
  },

  async authSyncSession(token: string): Promise<SessionContext> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SessionContext>('auth_sync_session', { token });
    }
    return {
      is_authenticated: true,
      is_locked: false,
      user_id: null,
      username: null,
      role: null,
      login_time_ms: Date.now(),
      access_profile: null,
    };
  },

  async authLogout(): Promise<void> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('auth_logout');
      return;
    }
    try {
      await httpFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore
    }
  },

  async authLock(): Promise<SessionContext> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SessionContext>('auth_lock');
    }
    return {
      is_authenticated: true,
      is_locked: true,
      user_id: null,
      username: null,
      role: null,
      login_time_ms: Date.now(),
      access_profile: null,
    };
  },

  async authUnlock(pin: string): Promise<SessionContext> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SessionContext>('auth_unlock', { pin });
    }
    return {
      is_authenticated: true,
      is_locked: false,
      user_id: null,
      username: null,
      role: null,
      login_time_ms: Date.now(),
      access_profile: null,
    };
  },

  async getCurrentSession(): Promise<SessionContext> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SessionContext>('auth_get_current_session');
    }
    return {
      is_authenticated: false,
      is_locked: false,
      user_id: null,
      username: null,
      role: null,
      login_time_ms: null,
      access_profile: null,
    };
  },

  async getCurrentUser(): Promise<SanitizedUser | null> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser | null>('auth_get_current_user');
    }
    return null;
  },

  async checkPermission(page?: string, action?: string): Promise<boolean> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<boolean>('auth_check_permission', { page, action });
    }
    return true;
  },

  async checkDiscountLimit(requestedDiscount: number): Promise<boolean> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<boolean>('auth_check_discount_limit', { requestedDiscount });
    }
    return true;
  },

  // â”€â”€ First-Run Bootstrap & Password Security â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  /**
   * Three-State Central Bootstrap Authority Resolution:
   * - CENTRAL_INITIALIZED: Central PostgreSQL org is initialized. Proceed to Sign In screen.
   * - CENTRAL_NOT_INITIALIZED: Central PostgreSQL org is genuinely uninitialized. Proceed to Initial Admin Setup.
   * - CENTRAL_UNREACHABLE: Central API is unreachable (network error/offline). Display connection alert banner, NEVER redirect to Setup.
   */
  async getBootstrapStatusState(): Promise<'CENTRAL_INITIALIZED' | 'CENTRAL_NOT_INITIALIZED' | 'CENTRAL_UNREACHABLE'> {
    const apiBaseUrl = getApiBaseUrl();

    // CENTRAL API IS AUTHORITATIVE FOR PRODUCTION BOOTSTRAP & AUTH
    if (apiBaseUrl) {
      try {
        const res = await httpFetch<{ initialized: boolean; is_bootstrap_required: boolean }>('/api/v1/auth/bootstrap-status');
        if (res.is_bootstrap_required || !res.initialized) {
          return 'CENTRAL_NOT_INITIALIZED';
        }
        return 'CENTRAL_INITIALIZED';
      } catch (err) {
        console.warn('[AUTH_BOOTSTRAP] Central API unreachable during bootstrap check:', err);
        return 'CENTRAL_UNREACHABLE';
      }
    }

    return 'CENTRAL_UNREACHABLE';
  },

  async authCheckBootstrapStatus(): Promise<boolean> {
    const state = await this.getBootstrapStatusState();
    return state === 'CENTRAL_NOT_INITIALIZED';
  },

  async authBootstrapFirstAdmin(payload: BootstrapAdminPayload): Promise<BootstrapAdminResponse> {
    if (getApiBaseUrl()) {
      return await httpFetch<BootstrapAdminResponse>('/api/v1/auth/bootstrap-first-admin', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<BootstrapAdminResponse>('auth_bootstrap_first_admin', { payload });
    }
    throw new Error('API Base URL or Native Tauri environment required for administrator bootstrap');
  },

  async authChangePassword(currentPassword: string, newPassword: string): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>('/api/v1/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('auth_change_password', { currentPassword, newPassword });
      return;
    }
  },

  async authForcedChangePassword(newPassword: string): Promise<void> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('auth_forced_change_password', { newPassword });
      return;
    }
  },

  async authRegisterStaff(payload: RegisterStaffPayload): Promise<SanitizedUser> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser>('auth_register_staff', { payload });
    }
    throw new Error('Native Tauri environment required for staff registration');
  },

  // â”€â”€ Staff Access Management (Admin) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async adminListUsers(): Promise<SanitizedUser[]> {
    if (getApiBaseUrl()) {
      return await httpFetch<SanitizedUser[]>('/api/v1/users');
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser[]>('admin_list_users');
    }
    try {
      const raw = typeof window !== 'undefined' ? localStorage.getItem('nmm_browser_staff_users') : null;
      if (raw) {
        const list = JSON.parse(raw);
        if (Array.isArray(list) && list.length > 0) {
          return list.map((u: any) => ({
            id: u.id || u._id,
            name: u.name,
            username: u.username,
            role: (u.roleId || u.role || 'ADMIN').toUpperCase() as StaffRole,
            status: u.status || 'active',
            is_active: u.status === 'active' || u.is_active !== false,
            must_change_password: !!u.mustChangePassword,
            has_pin: !!u.hasPin,
            access_profile: u.access_profile || { role_name: u.roleName || 'Staff', permissions: [] },
            created_at: u.createdAt || new Date().toISOString(),
          }));
        }
      }
    } catch {}

    return [
      { id: '00000000-0000-0000-0000-000000000001', name: 'IMRAN KHAN NIAZI', username: 'imran khan', role: 'ADMIN', status: 'active', is_active: true, must_change_password: false, has_pin: true, access_profile: { role_name: 'Organization Admin', permissions: [] }, created_at: '2026-01-01T00:00:00Z' },
      { id: '00000000-0000-0000-0000-000000000002', name: 'ZAIN ULLAH', username: 'zk', role: 'MANAGER', status: 'active', is_active: true, must_change_password: false, has_pin: true, access_profile: { role_name: 'Manager', permissions: [] }, created_at: '2026-01-01T00:00:00Z' },
      { id: '00000000-0000-0000-0000-000000000003', name: 'RAJA ABDUL REHMAN', username: 'raja', role: 'CASHIER', status: 'active', is_active: true, must_change_password: false, has_pin: true, access_profile: { role_name: 'Cashier', permissions: [] }, created_at: '2026-01-01T00:00:00Z' },
      { id: '00000000-0000-0000-0000-000000000004', name: 'MOHAMMAD BAKHSH CHISHTI', username: 'bashi', role: 'SALESMAN', status: 'active', is_active: true, must_change_password: false, has_pin: true, access_profile: { role_name: 'Salesman', permissions: [] }, created_at: '2026-01-01T00:00:00Z' },
      { id: '00000000-0000-0000-0000-000000000005', name: 'NAVEED GUL', username: 'gul', role: 'ACCOUNTANT', status: 'active', is_active: true, must_change_password: false, has_pin: true, access_profile: { role_name: 'Accountant', permissions: [] }, created_at: '2026-01-01T00:00:00Z' },
      { id: '00000000-0000-0000-0000-000000000006', name: 'FAIZAN KHAN', username: 'faizan', role: 'REPAIR_MECHANIC', status: 'active', is_active: true, must_change_password: false, has_pin: true, access_profile: { role_name: 'Repair Mechanic', permissions: [] }, created_at: '2026-01-01T00:00:00Z' },
    ];
  },

  async adminApproveStaff(userId: string): Promise<SanitizedUser> {
    if (getApiBaseUrl()) {
      const res = await httpFetch<{ message: string; user: SanitizedUser }>(`/api/v1/users/${userId}/approve`, {
        method: 'POST',
      });
      return res.user;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser>('admin_approve_staff', { userId });
    }
    throw new Error('Native Tauri environment or API Base URL required');
  },

  async adminRejectStaff(userId: string): Promise<SanitizedUser> {
    if (getApiBaseUrl()) {
      const res = await httpFetch<{ message: string; user: SanitizedUser }>(`/api/v1/users/${userId}/reject`, {
        method: 'POST',
      });
      return res.user;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser>('admin_reject_staff', { userId });
    }
    throw new Error('Native Tauri environment or API Base URL required');
  },

  async adminResetStaffPassword(userId: string, temporaryPassword: string): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>(`/api/v1/users/${userId}/reset-credentials`, {
        method: 'POST',
        body: JSON.stringify({ password: temporaryPassword }),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('admin_reset_staff_password', { userId, temporaryPassword });
      return;
    }
  },

  async adminRecoverAccess(recoveryToken: string, newLoginKey: string, targetUsername?: string): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>('/api/v1/auth/admin-recovery', {
        method: 'POST',
        body: JSON.stringify({
          recovery_key: recoveryToken,
          new_password: newLoginKey,
          target_username: targetUsername,
        }),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('admin_recover_access', { recoveryToken, newLoginKey });
      return;
    }
    throw new Error('API Base URL or Native Tauri environment required for emergency recovery');
  },

  async adminCreateUser(payload: {
    name: string;
    username: string;
    password?: string;
    login_key?: string;
    pin?: string;
    role: StaffRole;
    branch_id?: string | null;
    access_profile?: StaffAccessProfile;
  }): Promise<SanitizedUser> {
    if (getApiBaseUrl()) {
      const effectivePassword = payload.password || payload.login_key || (payload.pin ? `Niazi@${payload.pin}` : 'Niazi@123');
      return await httpFetch<SanitizedUser>('/api/v1/users', {
        method: 'POST',
        body: JSON.stringify({
          name: payload.name,
          username: payload.username,
          password: effectivePassword,
          login_key: effectivePassword,
          pin: payload.pin,
          role: payload.role,
          branch_id: payload.branch_id,
          access_profile: payload.access_profile,
        }),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser>('admin_create_user', { payload });
    }
    throw new Error('API Base URL or Tauri environment required');
  },

  async adminUpdateUser(payload: {
    user_id: string;
    name?: string;
    username?: string;
    role?: StaffRole;
    status?: 'ACTIVE' | 'DISABLED' | 'PENDING' | 'REJECTED';
    is_active?: boolean;
    branch_id?: string | null;
    access_profile?: StaffAccessProfile;
  }): Promise<SanitizedUser> {
    if (getApiBaseUrl()) {
      return await httpFetch<SanitizedUser>(`/api/v1/users/${payload.user_id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: payload.name,
          username: payload.username,
          role: payload.role,
          status: payload.status,
          branch_id: payload.branch_id,
          access_profile: payload.access_profile,
        }),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SanitizedUser>('admin_update_user', { payload });
    }
    throw new Error('API Base URL or Tauri environment required');
  },

  async adminResetCredentials(payload: {
    user_id: string;
    new_login_key?: string;
    new_pin?: string;
  }): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>(`/api/v1/users/${payload.user_id}/reset-credentials`, {
        method: 'POST',
        body: JSON.stringify({
          password: payload.new_login_key,
          pin: payload.new_pin,
        }),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('admin_reset_credentials', { payload });
      return;
    }
    throw new Error('API Base URL or Tauri environment required');
  },

  async adminVerifyPassword(password: string): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>('/api/auth/verify-admin-password', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('admin_verify_password', { password });
      return;
    }
    throw new Error('API Base URL or Tauri environment required');
  },

  async adminDeleteUser(userId: string, credential?: { admin_password?: string; admin_pin?: string }): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>(`/api/v1/users/${userId}`, {
        method: 'DELETE',
        body: JSON.stringify(credential || {}),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('admin_delete_user', { userId });
      return;
    }
    throw new Error('API Base URL or Tauri environment required');
  },

  // â”€â”€ Catalog Domain (Phase 7 Domain 1) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async categoryCreate(dto: CreateCategoryDto): Promise<Category> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Category>('category_create', { dto });
    }
    return {
      id: `cat_${Date.now()}`,
      name: dto.name,
      code: dto.code || 'CAT',
      description: dto.description || null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async categoryGet(id: string): Promise<Category> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Category>('category_get', { id });
    }
    return {
      id,
      name: 'Category',
      code: 'CAT',
      description: null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async categoryList(): Promise<Category[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Category[]>('category_list');
    }
    return [];
  },

  async categoryUpdate(id: string, dto: UpdateCategoryDto): Promise<Category> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Category>('category_update', { id, dto });
    }
    return {
      id,
      name: dto.name || 'Category',
      code: 'CAT',
      description: dto.description || null,
      is_active: dto.is_active ?? true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async brandCreate(dto: CreateBrandDto): Promise<Brand> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Brand>('brand_create', { dto });
    }
    return {
      id: `brd_${Date.now()}`,
      name: dto.name,
      code: dto.code || 'BRD',
      description: dto.description || null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async brandGet(id: string): Promise<Brand> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Brand>('brand_get', { id });
    }
    return {
      id,
      name: 'Brand',
      code: 'BRD',
      description: null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async brandList(): Promise<Brand[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Brand[]>('brand_list');
    }
    return [];
  },

  async brandUpdate(id: string, dto: UpdateBrandDto): Promise<Brand> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Brand>('brand_update', { id, dto });
    }
    return {
      id,
      name: dto.name || 'Brand',
      code: 'BRD',
      description: dto.description || null,
      is_active: dto.is_active ?? true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  },

  async unitCreate(dto: CreateUnitDto): Promise<Unit> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Unit>('unit_create', { dto });
    }
    throw new Error('Tauri environment required');
  },

  async unitGet(id: string): Promise<Unit> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Unit>('unit_get', { id });
    }
    throw new Error('Tauri environment required');
  },

  async unitList(): Promise<Unit[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Unit[]>('unit_list');
    }
    return [];
  },

  async unitUpdate(id: string, dto: UpdateUnitDto): Promise<Unit> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Unit>('unit_update', { id, dto });
    }
    throw new Error('Tauri environment required');
  },

  async companyCreate(dto: { name: string; code?: string; description?: string | null }): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('company_create', { dto });
    }
    throw new Error('Tauri environment required');
  },

  async companyGet(id: string): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('company_get', { id });
    }
    throw new Error('Tauri environment required');
  },

  async companyList(): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('company_list');
    }
    return [];
  },

  async companyUpdate(id: string, dto: { name?: string; description?: string | null; is_active?: boolean }): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('company_update', { id, dto });
    }
    throw new Error('Tauri environment required');
  },

  async qualityCreate(dto: { name: string; code?: string; description?: string | null }): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('quality_create', { dto });
    }
    throw new Error('Tauri environment required');
  },

  async qualityGet(id: string): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('quality_get', { id });
    }
    throw new Error('Tauri environment required');
  },

  async qualityList(): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('quality_list');
    }
    return [];
  },

  async qualityUpdate(id: string, dto: { name?: string; description?: string | null; is_active?: boolean }): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('quality_update', { id, dto });
    }
    throw new Error('Tauri environment required');
  },

  async colorCreate(dto: { name: string; code?: string; description?: string | null }): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('color_create', { dto });
    }
    throw new Error('Tauri environment required');
  },

  async colorGet(id: string): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('color_get', { id });
    }
    throw new Error('Tauri environment required');
  },

  async colorList(): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('color_list');
    }
    return [];
  },

  async colorUpdate(id: string, dto: { name?: string; description?: string | null; is_active?: boolean }): Promise<{ id: string; name: string; code: string; description?: string | null; is_active: boolean; created_at: string; updated_at: string }> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke('color_update', { id, dto });
    }
    throw new Error('Tauri environment required');
  },

  // ── Product Domain (Phase 7 Domain 1 — TypeScript Backend Transfer) ───────────────
  async productCreate(dto: CreateProductDto): Promise<Product> {
    return await httpFetch<Product>('/api/products', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async productUpdate(id: string, dto: UpdateProductDto): Promise<Product> {
    return await httpFetch<Product>(`/api/products/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(dto),
    });
  },

  async productGet(id: string): Promise<Product> {
    return await httpFetch<Product>(`/api/products/${encodeURIComponent(id)}`);
  },

  async productGetBySku(sku: string): Promise<Product> {
    const products = await httpFetch<Product[]>(`/api/products?search=${encodeURIComponent(sku)}`);
    const found = products.find((p) => p.sku.toLowerCase() === sku.toLowerCase());
    if (!found) throw new Error(`Product not found with SKU: ${sku}`);
    return found;
  },

  async productGetByBarcode(barcode: string): Promise<Product> {
    const products = await httpFetch<Product[]>(`/api/products?search=${encodeURIComponent(barcode)}`);
    const found = products.find((p) => p.barcode && p.barcode.toLowerCase() === barcode.toLowerCase());
    if (!found) throw new Error(`Product not found with Barcode: ${barcode}`);
    return found;
  },

  async productList(filter?: ProductFilter): Promise<Product[]> {
    const params = new URLSearchParams();
    if (filter) {
      if (filter.search) params.set('search', filter.search);
      if (filter.category_id) params.set('category_id', filter.category_id);
      if (filter.brand_id) params.set('brand_id', filter.brand_id);
      if (filter.company_id) params.set('company_id', filter.company_id);
      if (filter.color_id) params.set('color_id', filter.color_id);
      if (filter.quality_id) params.set('quality_id', filter.quality_id);
      if (filter.is_active !== undefined && filter.is_active !== null) {
        params.set('is_active', String(filter.is_active));
      }
      if (filter.limit !== undefined && filter.limit !== null) params.set('limit', String(filter.limit));
      if (filter.offset !== undefined && filter.offset !== null) params.set('offset', String(filter.offset));
      if (filter.branch_id) params.set('branch_id', filter.branch_id);
      if (filter.domain) params.set('domain', filter.domain);
      if (filter.accessory_category_id) params.set('accessory_category_id', filter.accessory_category_id);
    }
    const qs = params.toString();
    return await httpFetch<Product[]>(`/api/products${qs ? '?' + qs : ''}`);
  },

  async accessoryCategoriesList(includeInactive = false): Promise<AccessoryCategory[]> {
    const qs = includeInactive ? '?include_inactive=true' : '';
    return await httpFetch<AccessoryCategory[]>(`/api/products/accessory-categories${qs}`);
  },

  async accessoryCategoryCreate(name: string): Promise<AccessoryCategory> {
    return await httpFetch<AccessoryCategory>('/api/products/accessory-categories', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },

  async accessoryCategoryUpdate(
    catId: string,
    dto: UpdateAccessoryCategoryDto
  ): Promise<AccessoryCategory> {
    return await httpFetch<AccessoryCategory>(
      `/api/products/accessory-categories/${encodeURIComponent(catId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(dto),
      }
    );
  },

  async productDeactivate(id: string, credential?: { admin_password?: string; admin_pin?: string }): Promise<void> {
    await httpFetch<void>(`/api/products/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify(credential || {}),
    });
  },

  // â”€â”€ Inventory Foundation Domain (Phase 7: all paths redirect to TypeScript Express) â”€â”€
  // Phase 7: inventoryIncrease and inventoryDecrease now route to the PostgreSQL backend
  // via the atomic /api/v1/inventory/delta endpoint. The Tauri IPC (SQLite) path is retired.
  async inventoryIncrease(dto: IncreaseStockDto): Promise<number> {
    const res = await httpFetch<{ data?: number; newStock?: number }>('/api/v1/inventory/delta', {
      method: 'POST',
      body: JSON.stringify({
        product_id: dto.product_id,
        branch_id: dto.branch_id,
        delta: Math.abs(dto.quantity || 0),
        reason: dto.reason ?? 'Stock Increase',
        reference_id: dto.reference_id ?? null,
      }),
    });
    return typeof res.data === 'number' ? res.data : typeof res === 'number' ? res : 0;
  },

  async inventoryDecrease(dto: DecreaseStockDto): Promise<number> {
    const res = await httpFetch<{ data?: number; newStock?: number }>('/api/v1/inventory/delta', {
      method: 'POST',
      body: JSON.stringify({
        product_id: dto.product_id,
        branch_id: dto.branch_id,
        delta: -Math.abs(dto.quantity || 0),
        reason: dto.reason ?? 'Stock Decrease',
        reference_id: dto.reference_id ?? null,
      }),
    });
    return typeof res.data === 'number' ? res.data : typeof res === 'number' ? res : 0;
  },

  async inventoryAdjust(dto: AdjustStockDto): Promise<number> {
    const res = await httpFetch<{ data?: any, newStock?: number }>('/api/v1/inventory/adjust', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
    return typeof res.data === 'number' ? res.data : typeof res === 'number' ? res : (dto.target_quantity ?? 0);
  },

  async inventoryTransfer(dto: TransferStockDto): Promise<void> {
    await httpFetch('/api/v1/inventory/transfer', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async inventoryGetStock(productId: string, branchId: string): Promise<number> {
    // Backend returns Record<string, number> (product_id → quantity map), not an array.
    // Fix: query by branch_id only, then look up productId as a key in the returned map.
    const stockMap = await httpFetch<Record<string, number>>(
      `/api/inventory?branch_id=${encodeURIComponent(branchId)}`
    ).catch(() => ({} as Record<string, number>));
    return Number(stockMap?.[productId] ?? 0);
  },

  async inventoryGetStockMap(branchId: string): Promise<Record<string, number>> {
    return await httpFetch<Record<string, number>>(`/api/inventory?branch_id=${encodeURIComponent(branchId)}`);
  },

  async inventoryGetMovements(
    productId?: string,
    branchId?: string,
    limit?: number
  ): Promise<StockMovement[]> {
    // F-08 Fix: Removed SQLite/Tauri IPC path. Reads from PostgreSQL via backend REST API
    // for both Tauri desktop and web environments, ensuring movement history reflects
    // the central authoritative stock_movements table rather than the local SQLite copy.
    const params = new URLSearchParams();
    if (productId) params.set('product_id', productId);
    if (branchId) params.set('branch_id', branchId);
    if (limit != null) params.set('limit', String(limit));
    const qs = params.toString();
    return await httpFetch<StockMovement[]>(`/api/v1/inventory/movements${qs ? `?${qs}` : ''}`);
  },

  async inventoryGetLowStock(branchId: string): Promise<LowStockItemDto[]> {
    // F-08 Fix: Removed SQLite/Tauri IPC path. Reads from PostgreSQL via backend REST API
    // for both Tauri desktop and web environments, ensuring low-stock data reflects
    // the central authoritative stock table rather than the local SQLite copy.
    return await httpFetch<LowStockItemDto[]>(`/api/v1/inventory/low-stock?branch_id=${encodeURIComponent(branchId)}`);
  },

  // â”€â”€ Organization & Branch Operations â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async branchList(): Promise<Branch[]> {
    return await httpFetch<Branch[]>('/api/v1/branches');
  },

  async branchGetMain(): Promise<Branch | null> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Branch | null>('branch_get_main');
    }
    return {
      id: '00000000-0000-0000-0000-000000000002',
      organization_id: '00000000-0000-0000-0000-000000000001',
      name: 'Main Branch',
      code: 'MAIN',
      is_active: true,
      is_warehouse: 0,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
  },

  async organizationGetDashboardStats(): Promise<OrganizationDashboardStats> {
    const products = await httpFetch<any[]>('/api/products').catch(() => []);
    const users = await httpFetch<any[]>('/api/users').catch(() => []);
    const branches = await httpFetch<Branch[]>('/api/v1/branches');
    const lowStockCount = products.filter((p) => (p.quantity || 0) <= (p.low_stock_threshold || 5)).length;
    const activeStaffCount = users.filter((u) => u.status === 'active' || u.is_active).length;
    const categoryCount = new Set(
      products.map((p: any) => p.category_id).filter((id: any) => id != null)
    ).size;
    const activeBranchCount = branches.filter((b) => b.is_active === true).length;

    return {
      product_count: products.length,
      category_count: categoryCount,
      active_staff_count: activeStaffCount || 1,
      low_stock_count: lowStockCount,
      active_branch_count: activeBranchCount,
    };
  },

  // ── Customer & Ledger Domain (Phase 15) ─────────────────────────────────
  async customerCreate(dto: CreateCustomerDto): Promise<Customer> {
    if (getApiBaseUrl()) {
      return await httpFetch<Customer>('/api/customers', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Customer>('storage_customer_create', { dto });
    }
    throw new Error('API endpoint required');
  },

  async customerUpdate(id: string, dto: UpdateCustomerDto): Promise<Customer> {
    if (getApiBaseUrl()) {
      return await httpFetch<Customer>(`/api/customers/${id}`, {
        method: 'PUT',
        body: JSON.stringify(dto),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Customer>('storage_customer_update', { id, dto });
    }
    throw new Error('API endpoint required');
  },

  async customerBlock(
    id: string,
    credential: { admin_password?: string; admin_pin?: string },
    reason?: string | null
  ): Promise<{ success: boolean; changed: boolean; message: string; customer: Customer }> {
    if (getApiBaseUrl()) {
      return await httpFetch<{ success: boolean; changed: boolean; message: string; customer: Customer }>(
        `/api/v1/customers/${encodeURIComponent(id)}/block`,
        {
          method: 'POST',
          body: JSON.stringify({ ...credential, reason: reason ?? undefined }),
        }
      );
    }
    throw new Error('API endpoint required for authenticated customer block');
  },

  async customerUnblock(
    id: string,
    credential: { admin_password?: string; admin_pin?: string },
    reason?: string | null
  ): Promise<{ success: boolean; changed: boolean; message: string; customer: Customer }> {
    if (getApiBaseUrl()) {
      return await httpFetch<{ success: boolean; changed: boolean; message: string; customer: Customer }>(
        `/api/v1/customers/${encodeURIComponent(id)}/unblock`,
        {
          method: 'POST',
          body: JSON.stringify({ ...credential, reason: reason ?? undefined }),
        }
      );
    }
    throw new Error('API endpoint required for authenticated customer unblock');
  },

  async customerGetById(id: string): Promise<Customer> {
    if (getApiBaseUrl()) {
      return await httpFetch<Customer>(`/api/v1/customers/${id}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Customer>('storage_customer_get_by_id', { id });
    }
    throw new Error('API endpoint required');
  },

  async customerGetDetail(id: string): Promise<CustomerDetailDto> {
    if (getApiBaseUrl()) {
      return await httpFetch<CustomerDetailDto>(`/api/v1/customers/${id}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<CustomerDetailDto>('storage_customer_get_detail', { id });
    }
    const customer = await this.customerGetById(id);
    return {
      customer,
      outstanding_balance: 0,
      total_sales_count: 0,
      total_sales_amount: 0,
      last_transaction_date: null,
    };
  },

  async customerList(filter?: CustomerFilter): Promise<CustomerSummaryDto[]> {
    if (getApiBaseUrl()) {
      const params = new URLSearchParams();
      if (filter?.search) params.append('search', filter.search);
      if (filter?.is_active !== undefined && filter?.is_active !== null) params.append('is_active', String(filter.is_active));
      if (filter?.limit) params.append('limit', String(filter.limit));
      if (filter?.offset) params.append('offset', String(filter.offset));
      const qs = params.toString() ? `?${params.toString()}` : '';
      return await httpFetch<CustomerSummaryDto[]>(`/api/customers${qs}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<CustomerSummaryDto[]>('storage_customer_list', { filter });
    }
    throw new Error('API endpoint required');
  },

  async customerRecoveryList(): Promise<Array<{
    id: string;
    customer_code: string;
    name: string;
    phone: string;
    address: string | null;
    outstanding_balance: number;
    is_active: boolean;
    membership_id: string;
    marked_by_user_id: string;
    marked_at: string;
  }>> {
    if (getApiBaseUrl()) {
      const res = await httpFetch<{ success: boolean; data: any[] }>('/api/customers/recovery-list');
      return Array.isArray(res) ? res : (res?.data ?? []);
    }
    throw new Error('API endpoint required');
  },

  async customerRecoveryMark(customerId: string): Promise<{
    customer_id: string;
    is_active: boolean;
    already_marked: boolean;
    outstanding_balance: number;
  }> {
    if (getApiBaseUrl()) {
      const res = await httpFetch<{ success: boolean; data: any }>(
        `/api/customers/recovery-list/${encodeURIComponent(customerId)}`,
        { method: 'POST' }
      );
      return res?.data ?? res;
    }
    throw new Error('API endpoint required');
  },

  async customerRecoveryUnmark(customerId: string): Promise<{
    customer_id: string;
    is_active: boolean;
    unmarked: boolean;
  }> {
    if (getApiBaseUrl()) {
      const res = await httpFetch<{ success: boolean; data: any }>(
        `/api/customers/recovery-list/${encodeURIComponent(customerId)}`,
        { method: 'DELETE' }
      );
      return res?.data ?? res;
    }
    throw new Error('API endpoint required');
  },

  async customerRecoveryBatchPayments(payload: {
    idempotency_key: string;
    payment_method: string;
    branch_id?: string;
    account_id?: string | null;
    notes?: string | null;
    items: Array<{ customer_id: string; amount: number }>;
  }): Promise<{
    idempotency_key: string;
    batch_count: number;
    total_amount: number;
    payment_method: string;
    replayed?: boolean;
    results: Array<{
      customer_id: string;
      amount: number;
      payment_id: string;
      reference_number: string;
      new_balance: number;
    }>;
  }> {
    if (getApiBaseUrl()) {
      return await httpFetch(`/api/customers/recovery-list/batch-payments`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }
    throw new Error('API endpoint required');
  },

  async customerSearch(
    query: string,
    options?: { includeInactive?: boolean }
  ): Promise<CustomerSummaryDto[]> {
    const includeInactive = options?.includeInactive === true;
    if (getApiBaseUrl()) {
      const params = new URLSearchParams({ search: query });
      if (includeInactive) {
        params.append('include_inactive', 'true');
      }
      return await httpFetch<CustomerSummaryDto[]>(`/api/customers?${params.toString()}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      if (includeInactive) {
        return await invoke<CustomerSummaryDto[]>('storage_customer_list', {
          filter: { search: query, is_active: null, limit: 50, offset: 0 },
        });
      }
      return await invoke<CustomerSummaryDto[]>('storage_customer_search', { query });
    }
    throw new Error('API endpoint required');
  },

  async customerGetLedger(
    customerId: string,
    limit?: number,
    offset?: number
  ): Promise<CustomerLedgerEntry[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<CustomerLedgerEntry[]>('storage_customer_get_ledger', {
        customerId,
        limit,
        offset,
      });
    }
    return [];
  },

  async customerGetStatement(customerId: string): Promise<CustomerStatementDto> {
    try {
      return await httpFetch<CustomerStatementDto>(`/api/v1/customers/${encodeURIComponent(customerId)}/ledger`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CustomerStatementDto>('storage_customer_get_statement', {
          customerId,
        });
      }
      throw e;
    }
  },

  async customerGetBalance(customerId: string): Promise<number> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<number>('storage_customer_get_balance', { customerId });
    }
    return 0;
  },

  async customerRecordPayment(
    dto: RecordCustomerPaymentDto
  ): Promise<CustomerPaymentResultDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<CustomerPaymentResultDto>('storage_customer_record_payment', {
        dto,
      });
    }
    throw new Error('Tauri environment required');
  },

  async customerDeactivate(id: string, credential?: { admin_password?: string; admin_pin?: string }): Promise<void> {
    if (getApiBaseUrl()) {
      await httpFetch<void>(`/api/v1/customers/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        body: JSON.stringify(credential || {}),
      });
      return;
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('storage_customer_deactivate', { id });
      return;
    }
    throw new Error('API Base URL or Tauri environment required');
  },

  // â”€â”€ Supplier & Procurement Domain (Phase 16) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async supplierCreate(dto: CreateSupplierDto): Promise<Supplier> {
    if (getApiBaseUrl()) {
      return await httpFetch<Supplier>('/api/v1/suppliers', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Supplier>('storage_supplier_create', { dto });
    }
    throw new Error('API endpoint required');
  },

  async supplierUpdate(id: string, dto: UpdateSupplierDto): Promise<Supplier> {
    if (getApiBaseUrl()) {
      return await httpFetch<Supplier>(`/api/v1/suppliers/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(dto),
      });
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Supplier>('storage_supplier_update', { id, dto });
    }
    throw new Error('API endpoint required');
  },

  async supplierGetById(id: string): Promise<Supplier | null> {
    if (getApiBaseUrl()) {
      return await httpFetch<Supplier | null>(`/api/v1/suppliers/${encodeURIComponent(id)}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<Supplier | null>('storage_supplier_get_by_id', { id });
    }
    throw new Error('API endpoint required');
  },

  async supplierGetDetail(id: string): Promise<SupplierDetailDto> {
    if (getApiBaseUrl()) {
      return await httpFetch<SupplierDetailDto>(`/api/v1/suppliers/${encodeURIComponent(id)}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SupplierDetailDto>('storage_supplier_get_detail', { id });
    }
    throw new Error('API endpoint required');
  },

  async supplierList(filter?: SupplierFilter): Promise<SupplierSummaryDto[]> {
    if (getApiBaseUrl()) {
      const params = new URLSearchParams();
      if (filter?.search) params.set('search', filter.search);
      if (filter?.is_active !== undefined && filter?.is_active !== null) {
        params.set('is_active', String(filter.is_active));
      }
      if (filter?.limit !== undefined && filter?.limit !== null) {
        params.set('limit', String(filter.limit));
      }
      if (filter?.offset !== undefined && filter?.offset !== null) {
        params.set('offset', String(filter.offset));
      }
      const qs = params.toString() ? `?${params.toString()}` : '';
      return await httpFetch<SupplierSummaryDto[]>(`/api/v1/suppliers${qs}`);
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SupplierSummaryDto[]>('storage_supplier_list', { filter });
    }
    throw new Error('API endpoint required');
  },

  async supplierSearch(query: string): Promise<SupplierSummaryDto[]> {
    if (getApiBaseUrl()) {
      return await httpFetch<SupplierSummaryDto[]>(
        `/api/v1/suppliers/search?q=${encodeURIComponent(query)}`
      );
    }
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SupplierSummaryDto[]>('storage_supplier_search', { query });
    }
    throw new Error('API endpoint required');
  },

  async supplierGetBalance(supplierId: string): Promise<number> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<number>('storage_supplier_get_balance', { supplierId });
    }
    return 0;
  },

  async supplierGetLedger(
    supplierId: string,
    limit?: number,
    offset?: number
  ): Promise<SupplierLedgerEntry[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SupplierLedgerEntry[]>('storage_supplier_get_ledger', {
        supplierId,
        limit,
        offset,
      });
    }
    return [];
  },

  async supplierGetStatement(supplierId: string): Promise<SupplierStatementDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SupplierStatementDto>('storage_supplier_get_statement', {
        supplierId,
      });
    }
    throw new Error('Tauri environment required');
  },

  async supplierRecordPayment(
    dto: RecordSupplierPaymentDto
  ): Promise<SupplierPaymentResultDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SupplierPaymentResultDto>('storage_supplier_record_payment', {
        dto,
      });
    }
    throw new Error('Tauri environment required');
  },

  async supplierDeactivate(id: string): Promise<void> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('storage_supplier_deactivate', { id });
      return;
    }
    throw new Error('API endpoint required');
  },



  // â”€â”€ Sales & Checkout Domain (Phase 4B Typed Storage Bridge) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async saleComplete(dto: CompleteSaleDto): Promise<SaleResultDto> {
    return await httpFetch<SaleResultDto>('/api/sales', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async saleCompleteAccessories(dto: CompleteSaleDto): Promise<SaleResultDto> {
    return await httpFetch<SaleResultDto>('/api/sales/accessories', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async salesExchange(dto: ProcessExchangeDto): Promise<ExchangeResultDto> {
    return await httpFetch<ExchangeResultDto>('/api/sales/exchange', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async saleGetById(id: string): Promise<Sale | null> {
    try {
      return await httpFetch<Sale>(`/api/sales/${encodeURIComponent(id)}`);
    } catch (e: any) {
      if (e?.status === 404) return null;
      throw e;
    }
  },

  async saleGetByInvoice(invoiceNumber: string): Promise<Sale | null> {
    try {
      return await httpFetch<Sale>(`/api/sales/invoice/${encodeURIComponent(invoiceNumber)}`);
    } catch (e: any) {
      if (e?.status === 404) return null;
      throw e;
    }
  },

  /**
   * POS scanner fast-path: fetches sale header + lines + payments in ONE HTTP request.
   * Eliminates 3 sequential calls (getByInvoice → getLines → getPayments).
   * Returns null when invoice not found (404).
   */
  async saleGetInvoiceFull(
    invoiceNumber: string,
    branchId?: string | null
  ): Promise<{ sale: Sale; lines: SaleLine[]; payments: SalePayment[] } | null> {
    try {
      const trimmedBranchId = typeof branchId === 'string' ? branchId.trim() : '';
      const qs = trimmedBranchId ? `?branch_id=${encodeURIComponent(trimmedBranchId)}` : '';
      return await httpFetch<{ sale: Sale; lines: SaleLine[]; payments: SalePayment[] }>(
        `/api/sales/invoice/${encodeURIComponent(invoiceNumber)}/full${qs}`
      );
    } catch (e: any) {
      if (e?.status === 404) return null;
      throw e;
    }
  },

  async saleList(filter?: SaleFilterDto): Promise<Sale[]> {
    const params = new URLSearchParams();
    if (filter) {
      if (filter.branch_id) params.set('branch_id', filter.branch_id);
      if (filter.customer_id) params.set('customer_id', filter.customer_id);
      if (filter.payment_status) params.set('payment_status', filter.payment_status);
      if (filter.sale_status) params.set('sale_status', filter.sale_status);
      if (filter.start_date) params.set('start_date', filter.start_date);
      if (filter.end_date) params.set('end_date', filter.end_date);
      if (filter.search) params.set('search', filter.search);
      if (filter.domain) params.set('domain', filter.domain);
      if (filter.limit !== undefined && filter.limit !== null) params.set('limit', String(filter.limit));
      if (filter.offset !== undefined && filter.offset !== null) params.set('offset', String(filter.offset));
    }
    const qs = params.toString();
    return await httpFetch<Sale[]>(`/api/sales${qs ? '?' + qs : ''}`);
  },

  async saleGetLines(saleId: string): Promise<SaleLine[]> {
    return await httpFetch<SaleLine[]>(`/api/sales/${encodeURIComponent(saleId)}/lines`);
  },

  async saleGetPayments(saleId: string): Promise<SalePayment[]> {
    return await httpFetch<SalePayment[]>(`/api/sales/${encodeURIComponent(saleId)}/payments`);
  },

  // â”€â”€ Purchasing Domain (Phase 16 Typed Storage Bridge) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async purchaseComplete(dto: CompletePurchaseDto): Promise<PurchaseResultDto> {
    return await httpFetch<PurchaseResultDto>('/api/purchases', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async purchaseGetById(id: string): Promise<Purchase | null> {
    try {
      return await httpFetch<Purchase | null>(`/api/purchases/` + id, { method: 'GET' });
    } catch (e: any) {
      if (e.status === 404) return null;
      throw e;
    }
  },

  async purchaseGetByNumber(purchaseNumber: string): Promise<Purchase | null> {
    const list = await httpFetch<Purchase[]>('/api/purchases?number=' + encodeURIComponent(purchaseNumber), { method: 'GET' });
    return list.length > 0 ? list[0] : null;
  },

  async purchaseList(filter?: PurchaseFilterDto): Promise<Purchase[]> {
    const params = new URLSearchParams();
    if (filter) {
      Object.entries(filter).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          params.append(key, String(value));
        }
      });
    }
    const qs = params.toString() ? '?' + params.toString() : '';
    return await httpFetch<Purchase[]>('/api/purchases' + qs, { method: 'GET' });
  },

  async purchaseGetLines(purchaseId: string): Promise<PurchaseLine[]> {
    return await httpFetch<PurchaseLine[]>(`/api/purchases/` + purchaseId + `/lines`, { method: 'GET' });
  },

  // ── Demand Domain ──────────────────────────────────────────────────────────
  async demandSave(dto: SaveDemandDto): Promise<SaveDemandResultDto> {
    return await httpFetch<SaveDemandResultDto>('/api/purchases/demands', {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  },

  async demandList(filter?: DemandFilterDto): Promise<SupplierDemand[]> {
    const params = new URLSearchParams();
    if (filter) {
      Object.entries(filter).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          params.append(key, String(value));
        }
      });
    }
    const qs = params.toString() ? '?' + params.toString() : '';
    return await httpFetch<SupplierDemand[]>('/api/purchases/demands' + qs, { method: 'GET' });
  },

  async demandGet(id: string): Promise<SupplierDemand | null> {
    try {
      return await httpFetch<SupplierDemand>('/api/purchases/demands/' + encodeURIComponent(id), { method: 'GET' });
    } catch (e: any) {
      if (e.status === 404) return null;
      throw e;
    }
  },

  async demandUpdateStatus(id: string, status: 'ORDERED' | 'CANCELLED'): Promise<SupplierDemand> {
    return await httpFetch<SupplierDemand>('/api/purchases/demands/' + encodeURIComponent(id) + '/status', {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  },

  // â”€â”€ Expense Domain (Phase 17) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Workstream D: expense functions now use httpFetch for browser mode;
  // Tauri IPC remains the path for the desktop app.

  async expenseCategoryCreate(dto: CreateExpenseCategoryDto): Promise<ExpenseCategory> {
    try {
      return await httpFetch<ExpenseCategory>('/api/expenses/categories', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      // Phase 1A: HTTP responses (4xx/5xx) have .status set by httpFetch — re-throw
      // immediately so validation errors surface in the UI without an IPC retry.
      // Mutating operation: never retry via IPC after an ambiguous network failure
      // (the original POST may have already succeeded).
      if (typeof (e as any).status === 'number' || isTauriEnvironment() === false) throw e;
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<ExpenseCategory>('expense_category_create', { dto });
    }
  },

  async expenseCategoryUpdate(id: string, dto: UpdateExpenseCategoryDto): Promise<ExpenseCategory> {
    try {
      return await httpFetch<ExpenseCategory>(`/api/expenses/categories/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      // Phase 1A: Re-throw HTTP errors immediately. PUT is idempotent but we still
      // surface the error rather than silently retrying through IPC.
      if (typeof (e as any).status === 'number' || isTauriEnvironment() === false) throw e;
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<ExpenseCategory>('expense_category_update', { id, dto });
    }
  },

  async expenseCategoryList(activeOnly?: boolean): Promise<ExpenseCategory[]> {
    try {
      const qs = activeOnly === false ? '?active_only=false' : '';
      return await httpFetch<ExpenseCategory[]>(`/api/expenses/categories${qs}`);
    } catch (e) {
      // Phase 1A: Re-throw HTTP errors (4xx/5xx) — a server-side error must not
      // silently return an empty list. Only fall back for true network failures.
      if (typeof (e as any).status === 'number') throw e;
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<ExpenseCategory[]>('expense_category_list', { activeOnly });
      }
      return [];
    }
  },

  async expenseCreate(dto: CreateExpenseDto): Promise<Expense> {
    try {
      return await httpFetch<Expense>('/api/expenses', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      // Phase 1A: Re-throw ALL errors without IPC fallback.
      // (1) HTTP errors (status is a number) must surface — 422 NO_OPEN_SESSION, etc.
      // (2) For ambiguous network failures, DO NOT retry via IPC: the original POST
      //     may have already committed to the database, and a second IPC call risks
      //     creating a duplicate expense record.
      throw e;
    }
  },

  async expenseGetById(id: string): Promise<Expense | null> {
    try {
      return await httpFetch<Expense>(`/api/expenses/${encodeURIComponent(id)}`);
    } catch (e) {
      // Phase 1A: Re-throw HTTP errors (4xx/5xx) — a 404 or 403 must surface, not
      // silently return null. Only fall back for true network failures.
      if (typeof (e as any).status === 'number') throw e;
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<Expense | null>('expense_get_by_id', { id });
      }
      return null;
    }
  },

  async expenseList(filter?: ExpenseFilterDto): Promise<Expense[]> {
    try {
      const params = new URLSearchParams();
      if (filter?.branch_id) params.append('branch_id', filter.branch_id);
      if (filter?.created_by_user_id) params.append('created_by_user_id', filter.created_by_user_id); // FEATURE-01
      if (filter?.category_id) params.append('category_id', filter.category_id);
      if (filter?.payment_method) params.append('payment_method', filter.payment_method);
      if (filter?.status) params.append('status', filter.status);
      if (filter?.search) params.append('search', filter.search);
      if (filter?.start_date) params.append('start_date', filter.start_date);
      if (filter?.end_date) params.append('end_date', filter.end_date);
      if (filter?.limit != null) params.append('limit', String(filter.limit));
      if (filter?.offset != null) params.append('offset', String(filter.offset));
      const qs = params.toString();
      return await httpFetch<Expense[]>(`/api/expenses${qs ? `?${qs}` : ''}`);
    } catch (e) {
      // Phase 1A: Re-throw HTTP errors (4xx/5xx) — a server-side error must not
      // silently return an empty list. Only fall back for true network failures.
      if (typeof (e as any).status === 'number') throw e;
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<Expense[]>('expense_list', { filter });
      }
      return [];
    }
  },

  async expenseCancel(id: string, reason?: string | null): Promise<Expense> {
    try {
      return await httpFetch<Expense>(`/api/expenses/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason ?? null }),
      });
    } catch (e) {
      // Phase 1A: Re-throw ALL errors without IPC fallback.
      // (1) HTTP errors (status is a number) must surface — 422, 404, 409, etc.
      // (2) For ambiguous network failures, DO NOT retry via IPC: the original POST
      //     may have already cancelled the expense, and a second IPC call risks a
      //     double-cancel or conflicting state.
      throw e;
    }
  },

  async expenseUpdate(id: string, dto: UpdateExpenseDto): Promise<Expense> {
    try {
      return await httpFetch<Expense>(`/api/expenses/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      // Re-throw ALL errors without IPC fallback — PUT may have already committed.
      throw e;
    }
  },

  async expenseSummary(filter?: ExpenseFilterDto): Promise<ExpenseSummary> {
    try {
      const params = new URLSearchParams();
      if (filter?.branch_id) params.append('branch_id', filter.branch_id);
      if (filter?.start_date) params.append('start_date', filter.start_date);
      if (filter?.end_date) params.append('end_date', filter.end_date);
      if (filter?.category_id) params.append('category_id', filter.category_id);
      // FEATURE-01: Note — organization_id for ADMIN org-wide is resolved server-side from JWT; no param needed
      const qs = params.toString();
      return await httpFetch<ExpenseSummary>(`/api/expenses/summary${qs ? `?${qs}` : ''}`);
    } catch (e) {
      if (typeof (e as any).status === 'number') throw e;
      // Network failure fallback: return zeroed summary
      return { total_amount: 0, total_count: 0, cash_total: 0, non_cash_total: 0, cancelled_count: 0, by_payment_method: [], by_branch: [] };
    }
  },

  // ── Cash Management & Daily Closing Domain (Phase 17) ──────────────────────
  async cashSessionOpen(dto: OpenCashSessionDto): Promise<CashSession> {
    try {
      return await httpFetch<CashSession>('/api/cash/sessions/open', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashSession>('cash_session_open', { dto });
      }
      throw e;
    }
  },

  async cashSessionGetCurrent(branchId?: string): Promise<CashSession | null> {
    try {
      const qs = branchId ? `?branch_id=${encodeURIComponent(branchId)}` : '';
      const res = await httpFetch<{ session: CashSession | null }>(`/api/cash/sessions/current${qs}`);
      return res?.session ?? null;
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashSession | null>('cash_session_get_current', { branchId });
      }
      return null;
    }
  },

  async cashSessionGetById(id: string): Promise<CashSession> {
    try {
      return await httpFetch<CashSession>(`/api/cash/sessions/${encodeURIComponent(id)}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashSession>('cash_session_get_by_id', { id });
      }
      throw e;
    }
  },

  async cashSessionClose(dto: CloseCashSessionDto): Promise<CashSession> {
    try {
      return await httpFetch<CashSession>('/api/cash/sessions/close', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashSession>('cash_session_close', { dto });
      }
      throw e;
    }
  },

  async cashSessionList(branchId?: string, limit?: number, offset?: number): Promise<CashSession[]> {
    try {
      const params = new URLSearchParams();
      if (branchId) params.append('branch_id', branchId);
      if (limit) params.append('limit', String(limit));
      if (offset) params.append('offset', String(offset));
      const qs = params.toString();
      return await httpFetch<CashSession[]>(`/api/cash/sessions${qs ? `?${qs}` : ''}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashSession[]>('cash_session_list', { branchId, limit, offset });
      }
      return [];
    }
  },

  async cashAdjustmentCreate(dto: CreateCashAdjustmentDto): Promise<CashMovement> {
    try {
      return await httpFetch<CashMovement>('/api/cash/movements', {
        method: 'POST',
        body: JSON.stringify({
          branch_id: dto.branch_id,
          movement_type: 'CASH_ADJUSTMENT',
          direction: dto.direction,
          amount: dto.amount,
          description: dto.reason,
        }),
      });
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashMovement>('cash_adjustment_create', { dto });
      }
      throw e;
    }
  },

  async cashMovementList(filter?: CashMovementFilterDto): Promise<CashMovement[]> {
    try {
      const params = new URLSearchParams();
      if (filter?.branch_id) params.append('branch_id', filter.branch_id);
      if (filter?.limit) params.append('limit', String(filter.limit));
      const qs = params.toString();
      return await httpFetch<CashMovement[]>(`/api/cash/movements${qs ? `?${qs}` : ''}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<CashMovement[]>('cash_movement_list', { filter });
      }
      return [];
    }
  },

  async cashDailySummary(branchId?: string, businessDate?: string): Promise<DailyCashSummaryDto> {
    try {
      const params = new URLSearchParams();
      if (branchId) params.append('branch_id', branchId);
      if (businessDate) params.append('date', businessDate);
      const qs = params.toString();
      return await httpFetch<DailyCashSummaryDto>(`/api/cash/summary${qs ? `?${qs}` : ''}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<DailyCashSummaryDto>('cash_daily_summary', { branchId, businessDate });
      }
      throw e;
    }
  },

  // CMA-2: Organization Admin only — all-branch cash session status and daily totals.
  async cashOrganizationSummary(): Promise<OrgCashSummaryDto> {
    try {
      return await httpFetch<OrgCashSummaryDto>('/api/cash/organization-summary');
    } catch (e) {
      if (isTauriEnvironment()) {
        // Tauri desktop does not yet expose a native command for this endpoint;
        // fall through so the error surfaces cleanly.
      }
      throw e;
    }
  },


  // â”€â”€ Returns & Stock Reversal Domain (Phase 18) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async salesReturnGetReturnable(saleId: string): Promise<SaleReturnableInfoDto> {
    try {
      return await httpFetch<SaleReturnableInfoDto>(`/api/returns/sale/${encodeURIComponent(saleId)}/returnable`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<SaleReturnableInfoDto>('sales_return_get_returnable', { saleId });
      }
      throw e;
    }
  },

  async salesReturnCreate(dto: CreateSalesReturnDto): Promise<SalesReturnResultDto> {
    try {
      return await httpFetch<SalesReturnResultDto>('/api/returns', {
        method: 'POST',
        body: JSON.stringify(dto),
      });
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<SalesReturnResultDto>('sales_return_create', { dto });
      }
      throw e;
    }
  },

  async salesReturnGet(id: string): Promise<SalesReturnDetailDto> {
    try {
      return await httpFetch<SalesReturnDetailDto>(`/api/returns/${encodeURIComponent(id)}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<SalesReturnDetailDto>('sales_return_get', { id });
      }
      throw e;
    }
  },

  async salesReturnList(filter?: SalesReturnFilterDto): Promise<SalesReturn[]> {
    try {
      const params = new URLSearchParams();
      if (filter) {
        if (filter.branch_id) params.set('branch_id', filter.branch_id);
        if (filter.customer_id) params.set('customer_id', filter.customer_id);
        if (filter.sale_id) params.set('sale_id', filter.sale_id);
        if (filter.start_date) params.set('start_date', filter.start_date);
        if (filter.end_date) params.set('end_date', filter.end_date);
        if (filter.status) params.set('status', filter.status);
        if (filter.limit != null) params.set('limit', String(filter.limit));
      }
      const qs = params.toString();
      return await httpFetch<SalesReturn[]>(`/api/returns${qs ? '?' + qs : ''}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<SalesReturn[]>('sales_return_list', { filter });
      }
      return [];
    }
  },

  async salesReturnGetBySale(saleId: string): Promise<SalesReturn[]> {
    try {
      return await httpFetch<SalesReturn[]>(`/api/returns?sale_id=${encodeURIComponent(saleId)}`);
    } catch (e) {
      if (isTauriEnvironment()) {
        const { invoke } = await import('@tauri-apps/api/core');
        return await invoke<SalesReturn[]>('sales_return_get_by_sale', { saleId });
      }
      return [];
    }
  },

  async purchaseReturnGetReturnable(purchaseId: string): Promise<PurchaseReturnableInfoDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PurchaseReturnableInfoDto>('purchase_return_get_returnable', { purchaseId });
    }
    throw new Error('Tauri environment required');
  },

  async purchaseReturnCreate(dto: CreatePurchaseReturnDto): Promise<PurchaseReturnResultDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PurchaseReturnResultDto>('purchase_return_create', { dto });
    }
    throw new Error('Tauri environment required');
  },

  async purchaseReturnGet(id: string): Promise<PurchaseReturnDetailDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PurchaseReturnDetailDto>('purchase_return_get', { id });
    }
    throw new Error('Tauri environment required');
  },

  async purchaseReturnList(filter?: PurchaseReturnFilterDto): Promise<PurchaseReturn[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PurchaseReturn[]>('purchase_return_list', { filter });
    }
    return [];
  },

  async purchaseReturnGetByPurchase(purchaseId: string): Promise<PurchaseReturn[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PurchaseReturn[]>('purchase_return_get_by_purchase', { purchaseId });
    }
    return [];
  },

  // â”€â”€ Profitability & COGS (Phase 20) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async profitGetPeriod(
    startDate?: string | null,
    endDate?: string | null,
    branchId?: string | null
  ): Promise<PeriodProfitabilityDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PeriodProfitabilityDto>('profit_get_period', {
        startDate: startDate || null,
        endDate: endDate || null,
        branchId: branchId || null,
      });
    }
    return {
      start_date: startDate || null,
      end_date: endDate || null,
      gross_revenue: 0,
      discounts: 0,
      net_revenue: 0,
      cogs: 0,
      gross_profit: 0,
      gross_margin: 0,
      sales_count: 0,
      returns_count: 0,
    };
  },

  async profitGetDaily(
    startDate?: string | null,
    endDate?: string | null,
    branchId?: string | null
  ): Promise<DailyProfitabilityDto[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<DailyProfitabilityDto[]>('profit_get_daily', {
        startDate: startDate || null,
        endDate: endDate || null,
        branchId: branchId || null,
      });
    }
    return [];
  },

  async profitGetProduct(
    productId?: string | null,
    startDate?: string | null,
    endDate?: string | null,
    branchId?: string | null
  ): Promise<ProductProfitabilityDto[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<ProductProfitabilityDto[]>('profit_get_product', {
        productId: productId || null,
        startDate: startDate || null,
        endDate: endDate || null,
        branchId: branchId || null,
      });
    }
    return [];
  },

  async profitGetSale(saleId: string): Promise<SaleProfitabilityDto | null> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SaleProfitabilityDto | null>('profit_get_sale', { saleId });
    }
    return null;
  },

  async organizationGetDashboardBalances(): Promise<DashboardBalancesDto> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<DashboardBalancesDto>('organization_get_dashboard_balances');
    }
    return await httpFetch<DashboardBalancesDto>('/api/organization/balances');
  },

  async profitGetDashboardSummary(branchId?: string | null): Promise<DashboardProfitSummaryDto> {
    let url = '/api/reports/profit';
    if (branchId) {
      url += `?branch_id=${encodeURIComponent(branchId)}`;
    }
    return await httpFetch<DashboardProfitSummaryDto>(url);
  },

  // â”€â”€ Sync Engine Commands â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  async syncGetStatus(): Promise<SyncEngineStatus> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SyncEngineStatus>('sync_get_status');
    }
    return { pending_count: 0, is_online: true, is_syncing: false };
  },

  async syncTriggerNow(): Promise<SyncEngineStatus> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SyncEngineStatus>('sync_trigger_now');
    }
    return { pending_count: 0, is_online: true, is_syncing: false };
  },

  async syncListConflicts(limit?: number): Promise<SyncQueueItem[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SyncQueueItem[]>('sync_list_conflicts', { limit });
    }
    return [];
  },

  async syncListFailed(limit?: number): Promise<SyncQueueItem[]> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SyncQueueItem[]>('sync_list_failed', { limit });
    }
    return [];
  },

  async syncRetryFailedItem(clientEventId: string): Promise<SyncQueueItem> {
    if (isTauriEnvironment()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<SyncQueueItem>('sync_retry_failed_item', { clientEventId });
    }
    throw new Error('Sync queue retry requires native Tauri environment');
  },
};

// â”€â”€ Type Definitions for Organization & Branch â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface Branch {
  id: string;
  organization_id: string;
  name: string;
  code: string;
  is_active: boolean;
  /** 1 = Central Warehouse (stock-holding only, not a retail POS branch); 0 = retail branch.
   *  Added by migration 030_central_warehouse_location.sql. Defaults to 0 for all legacy rows. */
  is_warehouse?: number;
  created_at: string;
  updated_at: string;
}

export interface OrganizationDashboardStats {
  product_count: number;
  category_count: number;
  active_staff_count: number;
  low_stock_count: number;
  active_branch_count: number;
}

// â”€â”€ Type Definitions for Catalog & Inventory Foundation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface Category {
  id: string;
  name: string;
  code: string;
  description: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateCategoryDto {
  name: string;
  code: string;
  description?: string | null;
}

export interface UpdateCategoryDto {
  name?: string | null;
  description?: string | null;
  is_active?: boolean | null;
}

export interface Brand {
  id: string;
  name: string;
  code: string;
  description: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateBrandDto {
  name: string;
  code: string;
  description?: string | null;
}

export interface UpdateBrandDto {
  name?: string | null;
  description?: string | null;
  is_active?: boolean | null;
}

export interface Unit {
  id: string;
  name: string;
  symbol: string | null;
  conversion_factor: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateUnitDto {
  name: string;
  symbol?: string | null;
  conversion_factor: number;
}

export interface UpdateUnitDto {
  name?: string | null;
  symbol?: string | null;
  conversion_factor?: number | null;
  is_active?: boolean | null;
}

export interface Product {
  id: string;
  name: string;
  sku: string;
  barcode: string | null;
  category_id: string;
  brand_id: string | null;
  company_id?: string | null;
  color_id?: string | null;
  quality_id?: string | null;
  unit_id: string | null;
  purchase_price: number; // Stored in whole Pakistani Rupees - Last Purchase Cost (1 stored integer = 1 PKR)
  average_cost: number;   // Stored in whole Pakistani Rupees - Weighted Average Cost (1 stored integer = 1 PKR)
  sale_price: number;     // Stored in whole Pakistani Rupees (1 stored integer = 1 PKR)
  low_stock_threshold: number;
  quantity?: number;
  min_stock_level?: number;
  /** Stock in Central Warehouse (id=...0003). Present on org-wide catalog responses. */
  warehouse_stock?: number;
  /** Stock in Main Branch (id=...0002). Present on org-wide catalog responses. */
  main_branch_stock?: number;
  /** Compatible phone/device model names. */
  compatible_models?: string[];
  brand_name?: string | null;
  company_name?: string | null;
  quality_name?: string | null;
  color_name?: string | null;
  unit_name?: string | null;
  category_name?: string | null;
  accessory_category_id?: string | null;
  accessory_category_name?: string | null;
  is_active: boolean;
  description: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateProductDto {
  name: string;
  sku: string;
  barcode?: string | null;
  category_id: string;
  brand_id?: string | null;
  company_id?: string | null;
  color_id?: string | null;
  quality_id?: string | null;
  unit_id?: string | null;
  purchase_price: number;
  average_cost?: number | null;
  sale_price: number;
  low_stock_threshold?: number | null;
  description?: string | null;
  initial_branch_id?: string | null;
  initial_quantity?: number | null;
  branch_id?: string | null;
  compatible_models?: string[] | null;
  accessory_category_id?: string | null;
}

export interface UpdateProductDto {
  name?: string | null;
  sku?: string | null;
  barcode?: string | null;
  category_id?: string | null;
  brand_id?: string | null;
  company_id?: string | null;
  color_id?: string | null;
  quality_id?: string | null;
  unit_id?: string | null;
  purchase_price?: number | null;
  average_cost?: number | null;
  sale_price?: number | null;
  low_stock_threshold?: number | null;
  is_active?: boolean | null;
  description?: string | null;
  compatible_models?: string[] | null;
  accessory_category_id?: string | null;
}

export interface AccessoryCategory {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface UpdateAccessoryCategoryDto {
  name?: string;
  is_active?: boolean;
}

export interface ProductFilter {
  category_id?: string | null;
  brand_id?: string | null;
  company_id?: string | null;
  color_id?: string | null;
  quality_id?: string | null;
  domain?: 'accessories' | 'products' | null;
  accessory_category_id?: string | null;
  search?: string | null;
  is_active?: boolean | null;
  limit?: number | null;
  offset?: number | null;
  branch_id?: string | null;
}

export type StockMovementType = 'IN' | 'OUT' | 'ADJUSTMENT' | 'TRANSFER_IN' | 'TRANSFER_OUT';

export interface StockMovement {
  id: string;
  product_id: string;
  branch_id: string;
  movement_type: StockMovementType;
  quantity: number;
  previous_stock: number;
  resulting_stock: number;
  reason: string | null;
  performed_by: string | null;
  reference_id: string | null;
  created_at: string;
}

export interface IncreaseStockDto {
  product_id: string;
  branch_id: string;
  quantity: number;
  reason?: string | null;
  reference_id?: string | null;
}

export interface DecreaseStockDto {
  product_id: string;
  branch_id: string;
  quantity: number;
  reason?: string | null;
  reference_id?: string | null;
}

export interface AdjustStockDto {
  product_id: string;
  branch_id: string;
  target_quantity: number;
  reason?: string | null;
  reference_id?: string | null;
}

export interface TransferStockDto {
  transfer_id?: string | null;
  idempotency_key?: string | null;
  product_id: string;
  from_branch_id: string;
  to_branch_id: string;
  quantity: number;
  reason?: string | null;
  reference_id?: string | null;
  domain?: 'accessories' | null;
}

export interface LowStockItemDto {
  product_id: string;
  product_name: string;
  sku: string;
  branch_id: string;
  branch_name: string;
  current_quantity: number;
  low_stock_threshold: number;
}

// â”€â”€ Type Definitions for Customer & Customer Ledger (Phase 15) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface Customer {
  id: string;
  customer_code: string;
  name: string;
  phone: string;
  alternate_phone: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  credit_limit: number; // Stored in whole PKR, 0 = unlimited credit
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export type PosCustomerEligibility = 'ACTIVE' | 'CREDIT_LIMIT_REACHED' | 'BLOCKED';

export interface CustomerSummaryDto {
  id: string;
  customer_code: string;
  name: string;
  phone: string;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit: number;
  outstanding_balance: number; // In whole PKR
  is_active: boolean;
  created_at: string;
  available_credit?: number;
  credit_limit_reached?: boolean;
  pos_eligibility?: PosCustomerEligibility;
}

export interface CustomerDetailDto {
  customer: Customer;
  outstanding_balance: number;
  total_sales_count: number;
  total_sales_amount: number;
  last_transaction_date: string | null;
  ledger_entry_count?: number;
}

export interface CreateCustomerDto {
  name: string;
  phone: string;
  alternate_phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit?: number | null;
}

export interface UpdateCustomerDto {
  name?: string | null;
  phone?: string | null;
  alternate_phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit?: number | null;
  is_active?: boolean | null;
}

export interface CustomerFilter {
  search?: string | null;
  is_active?: boolean | null;
  limit?: number | null;
  offset?: number | null;
}

export type CustomerLedgerEntryType = 'SALE' | 'PAYMENT' | 'ADJUSTMENT';

export interface CustomerLedgerEntry {
  id: string;
  customer_id: string;
  reference_id: string | null;
  reference_number: string | null;
  entry_type: CustomerLedgerEntryType;
  debit: number;
  credit: number;
  balance_after: number;
  description: string;
  performed_by: string | null;
  created_at: string;
}

export interface CustomerStatementRowDto {
  id: string;
  date: string;
  reference_number: string | null;
  description: string;
  entry_type: string;
  debit: number;
  credit: number;
  balance: number;
}

export interface CustomerStatementDto {
  customer_id: string;
  customer_name: string;
  customer_code: string;
  phone: string;
  credit_limit: number;
  current_balance: number;
  entries: CustomerStatementRowDto[];
}

export interface RecordCustomerPaymentDto {
  customer_id: string;
  amount: number;
  payment_method: string;
  reference_number?: string | null;
  notes?: string | null;
}

export interface AllocatedSaleDto {
  sale_id: string;
  invoice_number: string;
  amount_allocated: number;
  previous_paid: number;
  new_paid: number;
  total_amount: number;
  payment_status: string;
}

export interface CustomerPaymentResultDto {
  payment_id: string;
  receipt_number: string;
  customer_id: string;
  amount_paid: number;
  previous_balance: number;
  new_balance: number;
  allocated_sales: AllocatedSaleDto[];
}

// â”€â”€ Type Definitions for Sales & Checkout (Phase 15) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export type PaymentStatus = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
export type SaleStatus = 'COMPLETED' | 'VOIDED' | 'REFUNDED';

export interface Sale {
  id: string;
  invoice_number: string;
  branch_id: string;
  customer_id: string | null;
  customer_name_snapshot: string | null;
  subtotal: number;
  discount: number;
  tax_amount: number;
  total_amount: number;
  paid_amount: number;
  change_amount: number;
  payment_status: PaymentStatus;
  sale_status: SaleStatus;
  performed_by: string | null;
  cashier_name?: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface SaleLine {
  id: string;
  sale_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string;
  unit_price: number;
  cost_price_snapshot: number;
  quantity: number;
  discount: number;
  line_total: number;
  created_at: string;
  specs?: string;
  line_type?: 'PRODUCT' | 'MOBILE';
  imei1?: string;
  device_id?: string;
}

export interface SalePayment {
  id: string;
  sale_id: string;
  amount: number;
  payment_method: string;
  reference_number: string | null;
  notes: string | null;
  created_at: string;
}

export interface SaleItemDto {
  product_id: string;
  quantity: number;
  discount?: number | null;
}

export interface SalePaymentInputDto {
  method: string;
  amount: number;
  reference_number?: string | null;
  notes?: string | null;
}

export interface CompleteSaleDto {
  branch_id?: string | null;
  customer_id?: string | null;
  items: SaleItemDto[];
  discount?: number | null;
  paid_amount?: number | null;
  payment_method?: string | null;
  payments?: SalePaymentInputDto[] | null;
  notes?: string | null;
  // DEF-SALE-12: client-supplied idempotency key for duplicate submission protection
  idempotency_key?: string | null;
}

export interface ProcessExchangeReturnLineDto {
  sale_line_id: string;
  quantity: number;
}

export interface ProcessExchangeDto {
  original_sale_id: string;
  return_lines: ProcessExchangeReturnLineDto[];
  replacement_items: SaleItemDto[];
  replacement_discount?: number | null;
  refund_method?: 'CASH' | 'CREDIT' | null;
  payments?: SalePaymentInputDto[] | null;
  payment_method?: string | null;
  paid_amount?: number | null;
  notes?: string | null;
  reason?: string | null;
  idempotency_key: string;
}

export interface ExchangeResultDto {
  success: boolean;
  sales_return: any;
  return_lines: any[];
  replacement_sale: SaleResultDto;
  difference: number;
  settlement_type: 'POSITIVE_COLLECTION' | 'NEGATIVE_REFUND' | 'BALANCED_ZERO';
  refund_method?: 'CASH' | 'CREDIT' | null;
  cash_refunded?: number | null;
  customer_balance_after?: number | null;
}

export interface SaleResultDto {
  sale: Sale;
  lines: SaleLine[];
  payments: SalePayment[];
  credit_amount: number;
  customer_balance_after: number | null;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
}

export interface SaleFilterDto {
  customer_id?: string | null;
  branch_id?: string | null;
  payment_status?: string | null;
  sale_status?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  search?: string | null;
  domain?: 'accessories' | null;
  limit?: number | null;
  offset?: number | null;
}

// â”€â”€ Type Definitions for Suppliers & Purchasing (Phase 16) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface Supplier {
  id: string;
  supplier_code: string;
  name: string;
  phone: string;
  alternate_phone: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  credit_limit: number; // 0 = unlimited credit
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface SupplierSummaryDto {
  id: string;
  supplier_code: string;
  name: string;
  phone: string;
  credit_limit: number;
  outstanding_balance: number; // In whole PKR
  is_active: boolean;
}

export interface SupplierDetailDto {
  supplier: Supplier;
  outstanding_balance: number;
  total_purchases_count: number;
  total_purchases_amount: number;
  last_transaction_date: string | null;
  recent_purchases: Purchase[];
  recent_payments: SupplierLedgerEntry[];
}

export interface CreateSupplierDto {
  name: string;
  phone: string;
  alternate_phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit?: number | null;
}

export interface UpdateSupplierDto {
  name?: string | null;
  phone?: string | null;
  alternate_phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit?: number | null;
  is_active?: boolean | null;
}

export interface SupplierFilter {
  search?: string | null;
  is_active?: boolean | null;
  limit?: number | null;
  offset?: number | null;
}

export type SupplierLedgerEntryType = 'PURCHASE' | 'PAYMENT' | 'ADJUSTMENT';

export interface SupplierLedgerEntry {
  id: string;
  supplier_id: string;
  reference_id: string | null;
  reference_number: string | null;
  entry_type: SupplierLedgerEntryType;
  debit: number;
  credit: number;
  balance_after: number;
  description: string;
  performed_by: string | null;
  created_at: string;
}

export interface SupplierStatementRowDto {
  date: string;
  reference_number: string | null;
  entry_type: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
}

export interface SupplierStatementDto {
  supplier: Supplier;
  start_date: string | null;
  end_date: string | null;
  opening_balance: number;
  closing_balance: number;
  total_debit: number;
  total_credit: number;
  rows: SupplierStatementRowDto[];
}

export interface RecordSupplierPaymentDto {
  supplier_id: string;
  amount: number;
  payment_method: string;
  reference_number?: string | null;
  notes?: string | null;
}

export interface AllocatedPurchaseDto {
  purchase_id: string;
  purchase_number: string;
  amount_allocated: number;
  previous_paid: number;
  new_paid: number;
  total_amount: number;
  payment_status: string;
}

export interface SupplierPaymentResultDto {
  payment_id: string;
  receipt_number: string;
  supplier_id: string;
  amount_paid: number;
  previous_balance: number;
  new_balance: number;
  allocated_purchases: AllocatedPurchaseDto[];
}

export type PurchasePaymentStatus = 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
export type PurchaseStatus = 'COMPLETED' | 'CANCELLED';

export interface Purchase {
  id: string;
  purchase_number: string;
  supplier_id: string;
  branch_id: string;
  subtotal: number;
  discount: number;
  total_amount: number;
  paid_amount: number;
  credit_amount: number;
  payment_status: PurchasePaymentStatus;
  status: PurchaseStatus;
  notes: string | null;
  performed_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PurchaseLine {
  id: string;
  purchase_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string;
  quantity: number;
  unit_cost: number;
  discount: number;
  line_total: number;
  created_at: string;
}

export interface PurchaseItemDto {
  product_id: string;
  quantity: number;
  unit_cost?: number | null;
  discount?: number | null;
}

export interface CompletePurchaseDto {
  branch_id?: string | null;
  supplier_id: string;
  items: PurchaseItemDto[];
  discount?: number | null;
  paid_amount?: number | null;
  payment_method?: string | null;
  supplier_invoice_ref?: string | null;
  demand_id?: string | null;
  notes?: string | null;
  idempotency_key?: string | null; // client-generated UUID to prevent duplicate submit on retry
}

export interface PurchaseResultDto {
  purchase: Purchase;
  lines: PurchaseLine[];
  credit_amount: number;
  supplier_balance_after: number;
}

export interface PurchaseFilterDto {
  supplier_id?: string | null;
  branch_id?: string | null;
  payment_status?: string | null;
  status?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  limit?: number | null;
  offset?: number | null;
}

// ── Demand Types ──────────────────────────────────────────────────────────────
export type DemandStatus = 'DRAFT' | 'ORDERED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CANCELLED';

export interface DemandItemInput {
  product_id: string;
  requested_quantity: number;
  estimated_unit_cost?: number | null;
}

export interface SaveDemandDto {
  id?: string | null;
  supplier_id?: string | null;
  customer_id?: string | null;
  branch_id?: string | null;
  items: DemandItemInput[];
  notes?: string | null;
}

export interface SupplierDemandItem {
  id: string;
  demand_id: string;
  product_id: string;
  product_name?: string | null;
  sku?: string | null;
  requested_quantity: number;
  received_quantity: number;
  estimated_unit_cost: number;
  actual_unit_cost: number | null;
  estimated_line_total: number;
  actual_line_total: number | null;
  fulfilled_purchase_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SupplierDemand {
  id: string;
  demand_number: string;
  supplier_id: string | null;
  customer_id: string | null;
  branch_id: string;
  status: DemandStatus;
  total_estimated_amount: number;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  supplier_name?: string | null;
  customer_name?: string | null;
  items?: SupplierDemandItem[];
}

export interface DemandFilterDto {
  supplier_id?: string | null;
  branch_id?: string | null;
  status?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface SaveDemandResultDto {
  demand: SupplierDemand;
  items: SupplierDemandItem[];
}

// â”€â”€ Type Definitions for Expenses & Cash Management (Phase 17) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface ExpenseCategory {
  id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateExpenseCategoryDto {
  name: string;
  description?: string | null;
}

export interface UpdateExpenseCategoryDto {
  name?: string | null;
  description?: string | null;
  is_active?: boolean | null;
}

export type ExpenseStatus = 'COMPLETED' | 'CANCELLED';

export interface Expense {
  id: string;
  expense_number: string;
  category_id: string;
  category_name?: string | null;
  branch_id: string;
  branch_name?: string | null;      // FEATURE-01: originating branch name
  amount: number;
  quantity?: number | null;
  unit_price?: number | null;
  payment_method: string;
  description: string | null;
  notes: string | null;
  expense_date: string;
  status: ExpenseStatus;
  performed_by: string | null;
  performed_by_name?: string | null;    // authenticated creator name
  performed_by_role?: string | null;    // FEATURE-01: creator role
  created_at: string;
  updated_at: string;
}

export interface CreateExpenseDto {
  category_id: string;
  branch_id?: string | null;
  amount: number;
  quantity?: number | null;
  unit_price?: number | null;
  payment_method?: string | null;
  account_id?: string | null;
  description?: string | null;
  notes?: string | null;
  expense_date?: string | null;
}

export interface ExpenseFilterDto {
  search?: string | null;
  branch_id?: string | null;
  organization_id?: string | null;      // FEATURE-01: ADMIN org-wide scope
  created_by_user_id?: string | null;   // FEATURE-01: filter by creator
  category_id?: string | null;
  status?: string | null;
  payment_method?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface UpdateExpenseDto {
  category_id?: string | null;
  amount?: number;
  quantity?: number | null;
  unit_price?: number | null;
  payment_method?: string | null;
  description?: string;
  notes?: string | null;
  expense_date?: string | null;
  reason?: string | null;
}

export interface ExpenseSummaryByMethod {
  payment_method: string;
  total_amount: number;
  count: number;
}

export interface ExpenseSummaryByBranch {
  branch_id: string;
  branch_name: string | null;
  total_amount: number;
  total_count: number;
  cash_total: number;
}

export interface ExpenseSummary {
  total_amount: number;
  total_count: number;
  cash_total: number;
  non_cash_total: number;
  cancelled_count: number;
  by_payment_method: ExpenseSummaryByMethod[];
  by_branch: ExpenseSummaryByBranch[];  // FEATURE-01: branch-wise totals for ADMIN
}

export type CashSessionStatus = 'OPEN' | 'CLOSED';

export interface CashSession {
  id: string;
  branch_id: string;
  business_date: string;
  opening_cash: number;
  expected_closing_cash: number | null;
  actual_closing_cash: number | null;
  cash_variance: number | null;
  status: CashSessionStatus;
  opened_at: string;
  closed_at: string | null;
  opened_by: string;
  closed_by: string | null;
  notes: string | null;
  branch_name?: string | null;
}

export interface OpenCashSessionDto {
  branch_id?: string | null;
  business_date?: string | null;
  opening_cash: number;
  notes?: string | null;
}

export interface CloseCashSessionDto {
  session_id: string;
  actual_closing_cash: number;
  notes?: string | null;
}

export type CashMovementType =
  | 'SALE_PAYMENT'
  | 'CUSTOMER_PAYMENT'
  | 'SUPPLIER_PAYMENT'
  | 'EXPENSE'
  | 'CASH_ADJUSTMENT';

export type CashMovementDirection = 'IN' | 'OUT';

export interface CashMovement {
  id: string;
  branch_id: string;
  session_id: string | null;
  movement_type: CashMovementType;
  direction: CashMovementDirection;
  amount: number;
  reference_id: string | null;
  reference_number: string | null;
  payment_method: string;
  description: string | null;
  performed_by: string | null;
  created_at: string;
}

export interface CreateCashAdjustmentDto {
  branch_id?: string | null;
  direction: CashMovementDirection;
  amount: number;
  reason: string;
}

export interface CashMovementFilterDto {
  branch_id?: string | null;
  session_id?: string | null;
  movement_type?: string | null;
  direction?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface DailyCashSummaryDto {
  session_id: string | null;
  session_status: string;
  business_date: string;
  opening_cash: number;
  cash_sales: number;
  customer_payments: number;
  supplier_payments: number;
  cash_expenses: number;
  cash_in_adjustments: number;
  cash_out_adjustments: number;
  total_cash_in: number;
  total_cash_out: number;
  expected_closing_cash: number;
  actual_closing_cash: number | null;
  cash_variance: number | null;
}

// CMA-2: Per-branch summary row returned by GET /api/cash/organization-summary.
// Mirrors DailyCashSummaryDto but business_date and session_id may be null
// for branches that have no session today (session_status = 'NONE').
export interface OrgBranchCashSummary {
  branch_id: string;
  branch_name: string;
  branch_code: string;
  is_active: boolean;
  session_id: string | null;
  session_status: string;       // 'OPEN' | 'CLOSED' | 'NONE'
  business_date: string | null; // null when session_status is 'NONE'
  opening_cash: number;
  cash_sales: number;
  customer_payments: number;
  supplier_payments: number;
  cash_expenses: number;
  cash_in_adjustments: number;
  cash_out_adjustments: number;
  total_cash_in: number;
  total_cash_out: number;
  expected_closing_cash: number;
  actual_closing_cash: number | null;
  cash_variance: number | null;
  error: string | null;
}

// CMA-2: Organization-wide cash overview returned by GET /api/cash/organization-summary.
export interface OrgCashSummaryDto {
  generated_at: string;
  organization_id: string;
  branches: OrgBranchCashSummary[];
  org_totals: {
    total_opening_cash: number;
    total_cash_in: number;
    total_cash_out: number;
    total_expected_cash: number;
    total_cash_sales: number;
    total_customer_payments: number;
    total_supplier_payments: number;
    total_expenses: number;
    open_session_count: number;
    closed_session_count: number;
    no_session_count: number;
  };
}

// â”€â”€ Type Definitions for Returns & Stock Reversal (Phase 18) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export type SalesRefundMethod = 'CASH' | 'CUSTOMER_CREDIT' | 'CREDIT' | 'EXCHANGE';
export type PurchaseSettlementMethod = 'CASH' | 'SUPPLIER_CREDIT';
export type ReturnStatus = 'COMPLETED' | 'CANCELLED';

export interface SalesReturn {
  id: string;
  return_number: string;
  sale_id: string;
  branch_id: string;
  customer_id: string | null;
  customer_name_snapshot: string | null;
  total_amount: number;
  refund_method: SalesRefundMethod;
  status: ReturnStatus;
  reason: string | null;
  notes: string | null;
  performed_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SalesReturnLine {
  id: string;
  return_id: string;
  sale_line_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string;
  unit_price: number;
  quantity: number;
  return_amount: number;
  created_at: string;
}

export interface SalesReturnDetailDto {
  sales_return: SalesReturn;
  lines: SalesReturnLine[];
  original_invoice_number: string;
}

export interface SaleReturnableLineDto {
  sale_line_id: string;
  product_id: string;
  product_name: string;
  sku: string;
  original_unit_price: number;
  original_quantity: number;
  already_returned_quantity: number;
  returnable_quantity: number;
  // Explicit typed backend response aliases
  unit_price?: number;
  returned_quantity?: number;
  remaining_quantity?: number;
}

export interface SaleReturnableInfoDto {
  sale_id: string;
  invoice_number: string;
  branch_id: string;
  customer_id: string | null;
  customer_name: string | null;
  sale_status: string;
  lines: SaleReturnableLineDto[];
}

export interface CreateSalesReturnLineDto {
  sale_line_id: string;
  quantity: number;
}

export interface CreateSalesReturnDto {
  sale_id: string;
  lines: CreateSalesReturnLineDto[];
  refund_method: string;
  reason?: string | null;
  notes?: string | null;
}

export interface SalesReturnResultDto {
  sales_return: SalesReturn;
  lines: SalesReturnLine[];
  customer_balance_after: number | null;
  cash_refunded: number | null;
}

export interface SalesReturnFilterDto {
  branch_id?: string | null;
  customer_id?: string | null;
  sale_id?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  status?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface PurchaseReturn {
  id: string;
  return_number: string;
  purchase_id: string;
  branch_id: string;
  supplier_id: string | null;
  supplier_name_snapshot: string | null;
  total_amount: number;
  settlement_method: PurchaseSettlementMethod;
  status: ReturnStatus;
  reason: string | null;
  notes: string | null;
  performed_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PurchaseReturnLine {
  id: string;
  return_id: string;
  purchase_line_id: string;
  product_id: string;
  product_name_snapshot: string;
  sku_snapshot: string;
  unit_cost: number;
  quantity: number;
  return_amount: number;
  created_at: string;
}

export interface PurchaseReturnDetailDto {
  purchase_return: PurchaseReturn;
  lines: PurchaseReturnLine[];
  original_purchase_number: string;
}

export interface PurchaseReturnableLineDto {
  purchase_line_id: string;
  product_id: string;
  product_name: string;
  sku: string;
  original_unit_cost: number;
  original_quantity: number;
  already_returned_quantity: number;
  returnable_quantity: number;
  current_available_stock: number;
}

export interface PurchaseReturnableInfoDto {
  purchase_id: string;
  purchase_number: string;
  branch_id: string;
  supplier_id: string | null;
  supplier_name: string | null;
  purchase_status: string;
  lines: PurchaseReturnableLineDto[];
}

export interface CreatePurchaseReturnLineDto {
  purchase_line_id: string;
  quantity: number;
}

export interface CreatePurchaseReturnDto {
  purchase_id: string;
  lines: CreatePurchaseReturnLineDto[];
  settlement_method: string;
  reason?: string | null;
  notes?: string | null;
}

export interface PurchaseReturnResultDto {
  purchase_return: PurchaseReturn;
  lines: PurchaseReturnLine[];
  supplier_payable_after: number | null;
  cash_settled: number | null;
}

export interface PurchaseReturnFilterDto {
  branch_id?: string | null;
  supplier_id?: string | null;
  purchase_id?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  status?: string | null;
  limit?: number | null;
  offset?: number | null;
}

// â”€â”€ Type Definitions for Profitability & COGS (Phase 20) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface ProfitMetricsDto {
  gross_revenue: number;
  discounts: number;
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
  orders_count: number;
}

export interface PeriodProfitabilityDto {
  start_date: string | null;
  end_date: string | null;
  gross_revenue: number;
  discounts: number;
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
  sales_count: number;
  returns_count: number;
}

export interface DailyProfitabilityDto {
  date: string;
  gross_revenue: number;
  discounts: number;
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
}

export interface ProductProfitabilityDto {
  product_id: string;
  product_name: string;
  sku: string;
  quantity_sold: number;
  quantity_returned: number;
  net_quantity: number;
  gross_revenue: number;
  discounts: number;
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
}

export interface SaleProfitabilityDto {
  sale_id: string;
  invoice_number: string;
  gross_revenue: number;
  discounts: number;
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin: number;
}

export interface DashboardBalancesDto {
  customer_receivables: number;
  supplier_payables: number;
}

export interface DashboardProfitSummaryDto {
  today: ProfitMetricsDto;
  this_week: ProfitMetricsDto;
  this_month: ProfitMetricsDto;
  total: ProfitMetricsDto;
}

export interface SyncEngineStatus {
  pending_count: number;
  is_online: boolean;
  is_syncing: boolean;
  is_auth_paused?: boolean;
  conflict_count?: number;
  failed_count?: number;
  last_synced_at?: string;
  last_error?: string;
}

export interface SyncQueueItem {
  id: string;
  client_event_id: string;
  terminal_id: string;
  organization_id: string;
  branch_id: string;
  event_type: string;
  payload: string;
  status: 'PENDING' | 'SYNCING' | 'FAILED' | 'SYNCED' | 'CONFLICT' | 'FAILED_PERMANENT';
  attempt_count: number;
  last_error?: string | null;
  last_attempt_at?: string | null;
  server_event_id?: string | null;
  created_at: string;
  updated_at: string;
}





