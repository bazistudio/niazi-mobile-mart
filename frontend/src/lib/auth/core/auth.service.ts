// /lib/auth/core/auth.service.ts
//
// SINGLE CLIENT-SIDE AUTHENTICATION AUTHORITY (PHASE 2A)
// Orchestrates login, logout, token persistence, and startup hydration.
// Enforces fail-closed desktop session synchronization and browser/desktop parity.

import { AuthUser } from "@/types/auth/auth";
import { AuthSession } from "@/types/auth/session";
import { setSession, getSession, getAuthToken, clearSession, isSessionValid, getDeviceId } from "./auth.session";
import { useAuthStore } from "./auth.store";
import { isTauriEnvironment, tauriClient, getApiBaseUrl } from "@/lib/tauri/tauriClient";
import { composeAbortSignals } from "@/lib/http/abortUtils";

export class AuthService {
  /**
   * Single authoritative entry point for user login.
   * Central API HTTP + Tauri Native Sync with FAIL-CLOSED guarantee.
   */
  static async login(identifier: string, password: string): Promise<{ user: AuthUser; token: string; session: AuthSession }> {
    const apiBaseUrl = getApiBaseUrl();

    // 1. Central API HTTP Mode
    if (apiBaseUrl) {
      let response: Response | null = null;
      let netError: Error | null = null;

      const { signal, cleanup, isTimeout } = composeAbortSignals(null, 10_000);
      try {
        const url = `${apiBaseUrl}/api/v1/auth/login`;
        response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: identifier, password: password }),
          signal,
        });
      } catch (err: any) {
        if (isTimeout() || err?.name === 'TimeoutError') {
          const timeoutErr = new Error('Authentication request timed out after 10000ms');
          timeoutErr.name = 'TimeoutError';
          netError = timeoutErr;
        } else {
          netError = err;
        }
      } finally {
        cleanup();
      }

      if (response) {
        if (!response.ok) {
          let errMessage = "Invalid credentials or central authentication failure";
          let errCode: string | undefined;
          let retryAfterMs: number | undefined;

          try {
            const errData = await response.json();
            if (errData) {
              errMessage = errData.error || errData.message || errMessage;
              errCode = errData.code;
              if (errData.retry_after_ms !== undefined) {
                retryAfterMs = Number(errData.retry_after_ms);
              }
            }
          } catch {}

          if (response.status === 429 && !retryAfterMs) {
            const retryHeader = response.headers.get("Retry-After");
            if (retryHeader) {
              const seconds = parseInt(retryHeader, 10);
              if (!isNaN(seconds)) retryAfterMs = seconds * 1000;
            }
          }

          const errorObj: any = new Error(errMessage);
          errorObj.status = response.status;
          errorObj.code = errCode;
          errorObj.retryAfterMs = retryAfterMs;
          throw errorObj;
        }

        const data = await response.json();
        const rawUser = data.user;
        const token = data.token;

        const assignedBranch = rawUser.branch_id || rawUser.branchId || rawUser.shopId || null;
        let user: AuthUser = {
          id: rawUser.id,
          name: rawUser.name,
          username: rawUser.username,
          email: `${rawUser.username}@local`,
          role: (rawUser.role ? rawUser.role.toUpperCase() : "STAFF") as any,
          status: (rawUser.status ? rawUser.status.toLowerCase() : (rawUser.is_active ? "active" : "suspended")) as any,
          mustChangePassword: rawUser.must_change_password,
          branchId: assignedBranch,
          branch_id: assignedBranch,
          shopId: assignedBranch || undefined,
          permissions: rawUser.access_profile ? rawUser.access_profile.allowed_actions : [],
          createdAt: rawUser.created_at,
        };

        // Strict Desktop Session Synchronization (FAILS CLOSED ON ERROR)
        if (isTauriEnvironment()) {
          // 1. Establish Native Online Session via JWT
          try {
            await tauriClient.authSyncSession(token);
          } catch (syncErr: any) {
            // FAIL CLOSED: Do not swallow native auth error!
            throw new Error(`Central login succeeded but native desktop session synchronization failed: ${syncErr?.message || syncErr}`);
          }

          // 2. Bootstrap Offline Snapshot Post-Authentication (Non-fatal)
          try {
            await tauriClient.authBootstrapCentralSnapshots(token);
          } catch (bootstrapErr) {
            console.warn("[AuthService] Failed to bootstrap central snapshots:", bootstrapErr);
          }

          const nativeUser = await tauriClient.getCurrentUser();
          if (nativeUser) {
              const nativeBranch = nativeUser.branch_id || null;
              user = {
                id: nativeUser.id,
                name: nativeUser.name,
                username: nativeUser.username,
                email: `${nativeUser.username}@local`,
                role: (nativeUser.role ? nativeUser.role.toUpperCase() : "STAFF") as any,
                status: (nativeUser.status ? nativeUser.status.toLowerCase() : (nativeUser.is_active ? "active" : "suspended")) as any,
                mustChangePassword: nativeUser.must_change_password,
                branchId: nativeBranch,
                branch_id: nativeBranch,
                shopId: nativeBranch || undefined,
                permissions: nativeUser.access_profile ? nativeUser.access_profile.allowed_actions : [],
                createdAt: nativeUser.created_at,
              };
            }
          }

        const session: AuthSession = {
          expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
          deviceId: getDeviceId(),
          user,
          token: token,
        };

        // Single Point of Session Persistence & UI State Update
        setSession(session);
        const dailyWelcome = data?.daily_welcome?.is_first_login_today ? data.daily_welcome : null;
        useAuthStore.getState().setAuth(user, session, dailyWelcome);

        return { user, token, session };
      }

      // Offline Snapshot Fallback when Network Error occurs in Tauri Mode
      if (netError && isTauriEnvironment()) {
        const snapshotRes = await tauriClient.authLoginSnapshot(identifier, password);
        const existingToken = getAuthToken();
        if (existingToken && existingToken !== "native-tauri-session") {
          await tauriClient.authSyncSession(existingToken).catch(() => {});
        }

        const snapBranch = snapshotRes.user.branch_id || null;
        const user: AuthUser = {
          id: snapshotRes.user.id,
          name: snapshotRes.user.name,
          username: snapshotRes.user.username,
          email: `${snapshotRes.user.username}@local`,
          role: (snapshotRes.user.role ? snapshotRes.user.role.toUpperCase() : "STAFF") as any,
          status: (snapshotRes.user.status ? snapshotRes.user.status.toLowerCase() : (snapshotRes.user.is_active ? "active" : "suspended")) as any,
          mustChangePassword: snapshotRes.user.must_change_password,
          branchId: snapBranch,
          branch_id: snapBranch,
          shopId: snapBranch || undefined,
          permissions: snapshotRes.user.access_profile ? snapshotRes.user.access_profile.allowed_actions : [],
          createdAt: snapshotRes.user.created_at,
        };

        const session: AuthSession = {
          expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
          deviceId: "native-desktop",
          user,
          token: existingToken || "native-tauri-session",
        };

        setSession(session);
        useAuthStore.getState().setAuth(user, session);

        return { user, token: existingToken || "native-tauri-session", session };
      }

      if (netError) {
        throw netError;
      }
    }

    // 2. Native Tauri IPC Local Dev Mode (when apiBaseUrl is unset)
    if (isTauriEnvironment()) {
      const res = await tauriClient.authLogin(identifier, password);

      const resBranch = res.user.branch_id || null;
      const user: AuthUser = {
        id: res.user.id,
        name: res.user.name,
        username: res.user.username,
        email: `${res.user.username}@local`,
        role: (res.user.role ? res.user.role.toUpperCase() : "STAFF") as any,
        status: (res.user.status ? res.user.status.toLowerCase() : (res.user.is_active ? "active" : "suspended")) as any,
        mustChangePassword: res.user.must_change_password,
        branchId: resBranch,
        branch_id: resBranch,
        shopId: resBranch || undefined,
        permissions: res.user.access_profile ? res.user.access_profile.allowed_actions : [],
        createdAt: res.user.created_at,
      };

      const existingToken = getAuthToken();
      const validToken = (existingToken && existingToken !== "native-tauri-session") ? existingToken : undefined;

      const session: AuthSession = {
        expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
        deviceId: "native-desktop",
        user,
        token: validToken || "native-tauri-session",
      };

      setSession(session);
      useAuthStore.getState().setAuth(user, session);

      return { user, token: validToken || "native-tauri-session", session };
    }

    throw new Error("No Central API URL configured and not running in native desktop shell");
  }

  /**
   * Local snapshot PIN authentication in Tauri desktop mode.
   */
  static async loginWithSnapshot(username: string, pin: string) {
    if (!isTauriEnvironment()) {
      throw new Error("Local snapshot PIN login is supported in native desktop mode only.");
    }

    const res = await tauriClient.authLoginSnapshot(username, pin);

    const existingToken = getAuthToken();
    if (existingToken && existingToken !== "native-tauri-session") {
      await tauriClient.authSyncSession(existingToken).catch(() => {});
    }

    const user: AuthUser = {
      id: res.user.id,
      name: res.user.name,
      username: res.user.username,
      email: `${res.user.username}@local`,
      role: (res.user.role ? res.user.role.toUpperCase() : "STAFF") as any,
      status: (res.user.status ? res.user.status.toLowerCase() : (res.user.is_active ? "active" : "suspended")) as any,
      mustChangePassword: res.user.must_change_password,
      permissions: res.user.access_profile ? res.user.access_profile.allowed_actions : [],
      createdAt: res.user.created_at,
    };

    const session: AuthSession = {
      expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
      deviceId: "native-desktop",
      user,
      token: existingToken || "native-tauri-session",
    };

    setSession(session);
    useAuthStore.getState().setAuth(user, session);

    return { user, token: existingToken || "native-tauri-session", session };
  }

  /**
   * Single point of Logout orchestration.
   */
  static async logout(): Promise<void> {
    const token = getAuthToken();

    if (isTauriEnvironment()) {
      try {
        await tauriClient.authLogout();
      } catch (err) {
        console.warn("[AuthService] Tauri authLogout warning:", err);
      }
    } else if (token && getApiBaseUrl()) {
      const { signal, cleanup } = composeAbortSignals(null, 5_000);
      try {
        const url = `${getApiBaseUrl()}/api/auth/logout`;
        await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          signal,
        });
      } catch (err) {
        console.warn("[AuthService] Central API logout warning:", err);
      } finally {
        cleanup();
      }
    }

    clearSession();
    useAuthStore.getState().logout();
  }

  /**
   * App boot hydration orchestrator (called once by AuthHydrator).
   */
  static async hydrate(): Promise<void> {
    if (isTauriEnvironment()) {
      try {
        const session = await tauriClient.getCurrentSession();
        const token = getAuthToken();

        if (session && session.is_authenticated && session.user_id) {
          if (token && token !== "native-tauri-session") {
            try {
              await tauriClient.authSyncSession(token);
            } catch (syncErr) {
              console.warn("[AuthService.hydrate] Non-fatal authSyncSession warning:", syncErr);
            }
          }

          const rawUser = await tauriClient.getCurrentUser();
          if (rawUser) {
            const user: AuthUser = {
              id: rawUser.id,
              name: rawUser.name,
              username: rawUser.username,
              email: `${rawUser.username}@local`,
              role: (rawUser.role ? rawUser.role.toUpperCase() : "STAFF") as any,
              status: (rawUser.status ? rawUser.status.toLowerCase() : (rawUser.is_active ? "active" : "suspended")) as any,
              mustChangePassword: rawUser.must_change_password,
              permissions: rawUser.access_profile ? rawUser.access_profile.allowed_actions : [],
              createdAt: rawUser.created_at,
            };

            const validToken = (token && token !== "native-tauri-session") ? token : undefined;

            const authSession: AuthSession = {
              expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
              deviceId: "native-desktop",
              user,
              token: validToken,
            };

            setSession(authSession);
            useAuthStore.getState().setAuth(user, authSession);
            return;
          }
        }

        useAuthStore.getState().setHydrated();
      } catch (err) {
        console.warn("[AuthService.hydrate] Failed to query native session:", err);
        useAuthStore.getState().setHydrated();
      }
      return;
    }

    // Browser Mode Hydration
    const session = getSession();
    if (session && isSessionValid(session)) {
      if (session.user) {
        useAuthStore.getState().setAuth(session.user, session);
      }

      try {
        const freshUser = await AuthService.getMeUser();
        if (freshUser) {
          useAuthStore.getState().setAuth(freshUser, session);
        } else {
          await AuthService.logout();
        }
      } catch (err: any) {
        if (err?.response?.status === 401 || String(err?.message || '').includes('401')) {
          await AuthService.logout();
        } else {
          console.warn("[AuthService.hydrate] Could not refresh user profile:", err?.message);
        }
      }
    } else {
      if (session) {
        await AuthService.logout();
      } else {
        useAuthStore.getState().setHydrated();
      }
    }
  }

  /**
   * Retrieves current authenticated profile via Tauri IPC or Central Axum API.
   */
  static async getMeUser(): Promise<AuthUser | null> {
    if (isTauriEnvironment()) {
      const rawUser = await tauriClient.getCurrentUser();
      if (!rawUser) return null;

      const rawBranch = rawUser.branch_id || null;
      return {
        id: rawUser.id,
        name: rawUser.name,
        username: rawUser.username,
        email: `${rawUser.username}@local`,
        role: (rawUser.role ? rawUser.role.toUpperCase() : "STAFF") as any,
        status: (rawUser.status ? rawUser.status.toLowerCase() : (rawUser.is_active ? "active" : "suspended")) as any,
        mustChangePassword: rawUser.must_change_password,
        branchId: rawBranch,
        branch_id: rawBranch,
        shopId: rawBranch || undefined,
        permissions: rawUser.access_profile ? rawUser.access_profile.allowed_actions : [],
        createdAt: rawUser.created_at,
      };
    }

    const token = getAuthToken();
    if (!token) return null;

    const { signal, cleanup } = composeAbortSignals(null, 10_000);
    try {
      const url = `${getApiBaseUrl()}/api/auth/me`;
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });

      if (!response.ok) return null;

      const data = await response.json();
      const u = data.identity || data.user || data;
      if (!u || (!u.id && !u.user_id)) return null;

      const assignedBranch = u.branch_id || u.branchId || u.shopId || null;
      return {
        id: u.id || u.user_id,
        name: u.name || u.username,
        username: u.username,
        email: `${u.username}@local`,
        role: (u.role ? u.role.toUpperCase() : "STAFF") as any,
        status: (u.status ? u.status.toLowerCase() : (u.is_active ? "active" : "disabled")) as any,
        mustChangePassword: !!u.must_change_password,
        branchId: assignedBranch,
        branch_id: assignedBranch,
        shopId: assignedBranch || undefined,
        permissions: u.access_profile?.allowed_actions || [],
        createdAt: u.created_at || new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  /**
   * Dedicated Terminal PIN Unlock (DEF-BROWSER-01)
   * Calls /api/auth/unlock with the session's active Bearer token.
   * Does NOT alter the existing session token or expiry.
   */
  static async unlock(pin: string): Promise<{ success: boolean }> {
    const token = getAuthToken();
    if (!token) {
      throw new Error('No authenticated session token found. Please log in.');
    }

    const apiBaseUrl = getApiBaseUrl();
    const url = `${apiBaseUrl}/api/auth/unlock`;
    const { signal, cleanup } = composeAbortSignals(null, 10_000);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pin }),
        signal,
      });
    } finally {
      cleanup();
    }

    if (!response.ok) {
      let errMessage = 'Incorrect PIN. Please try again.';
      let statusCode = response.status;
      try {
        const data = await response.json();
        if (data && (data.error || data.message)) {
          errMessage = data.error || data.message;
        }
      } catch {}
      const err: Error & { status?: number } = new Error(errMessage);
      err.status = statusCode;
      throw err;
    }

    return { success: true };
  }

  /**
   * Application-facing access point for current Bearer token.
   */
  static getToken(): string | null {
    return getAuthToken();
  }

  /**
   * Returns current authenticated user or null.
   */
  static getCurrentUser(): AuthUser | null {
    return useAuthStore.getState().user || getSession()?.user || null;
  }

  /**
   * Returns boolean indicating if user is authenticated.
   */
  static isAuthenticated(): boolean {
    return useAuthStore.getState().isAuthenticated || (getSession() !== null && isSessionValid(getSession()));
  }
}
