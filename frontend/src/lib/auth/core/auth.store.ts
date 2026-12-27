// /lib/auth/store/auth.store.ts

import { create } from "zustand";
import { AuthUser } from "@/types/auth/auth";
import { AuthSession } from "@/types/auth/session";
import { setSession, clearSession } from "@/lib/auth/core/auth.session";
import { getQueryClient } from "@/components/providers/ReactQueryProvider";
import { isTauriEnvironment, tauriClient } from "@/lib/tauri/tauriClient";
import { nmmWsClient } from "@/lib/ws/wsClient";
import { useTerminalStore } from "@/store/useTerminalStore";
import { invalidateMasterDataCache } from "@/features/inventory/api/inventory.api";
import { useInventoryStore } from "@/features/inventory/core/inventory.store";
import { usePosStore } from "@/features/pos/store/usePosStore";
import { useOrganizationStore } from "@/store/useOrganizationStore";

export interface DailyWelcomePayload {
  is_first_login_today: boolean;
  message: string;
  attendance_date: string;
  check_in_at: string;
  status: 'PRESENT' | 'LATE';
  late_minutes: number;
  late_threshold_minutes: number;
}

interface AuthState {
  user: AuthUser | null;
  session: AuthSession | null;
  isAuthenticated: boolean;
  isHydrated: boolean; // true once AuthHydrator has finished its first check
  dailyWelcome: DailyWelcomePayload | null;

  // actions
  setAuth: (user: AuthUser, session: AuthSession, dailyWelcome?: DailyWelcomePayload | null) => void;
  dismissDailyWelcome: () => void;
  logout: () => void;        // sync for interceptor hard-logout
  logoutAsync: () => Promise<void>; // async with API call for UI logout
  updateUser: (user: Partial<AuthUser>) => void;
  setHydrated: () => void;   // called by AuthHydrator when done
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  session: null,
  isAuthenticated: false,
  isHydrated: false,
  dailyWelcome: null,

  // -------------------------
  // LOGIN / SET AUTH
  // -------------------------
  setAuth: (user, session, dailyWelcome) => {
    setSession(session); // persist session

    set({
      user,
      session,
      isAuthenticated: true,
      isHydrated: true, // hydration complete — user is logged in
      dailyWelcome: dailyWelcome !== undefined ? dailyWelcome : get().dailyWelcome,
    });
  },

  dismissDailyWelcome: () => set({ dailyWelcome: null }),

  setHydrated: () => set({ isHydrated: true }),

  // -------------------------
  // LOGOUT (sync — for interceptor hard-logout)
  // -------------------------
  logout: () => {
    // 1. Native desktop session destruction
    if (isTauriEnvironment()) {
      tauriClient.authLogout().catch(console.error);
    }

    // 2. Terminate real-time WebSocket connection and stop heartbeats
    try {
      nmmWsClient.dispose();
    } catch (wsErr) {
      console.warn("[AuthStore] WS dispose error:", wsErr);
    }

    // 3. Clear terminal lock persistent state
    try {
      useTerminalStore.getState().unlockTerminal();
    } catch {}

    // 4. Invalidate in-memory master data caches
    try {
      invalidateMasterDataCache();
    } catch (cacheErr) {
      console.warn("[AuthStore] Master cache invalidation error:", cacheErr);
    }

    // 5. Reset inventory and POS stores to prevent cross-session leaks
    try {
      useInventoryStore.setState({
        products: [],
        totalProducts: 0,
        searchTerm: '',
        categories: [],
        status: 'idle',
        error: null,
      });
      usePosStore.getState().clearAllSessions();
      usePosStore.setState({
        lastInvoice: null,
        lastExchangeResult: null,
        returnOverflowState: null,
      });
      useOrganizationStore.getState().clear();
    } catch (storeErr) {
      console.warn("[AuthStore] Store reset error:", storeErr);
    }

    // 6. Purge browser authentication storage & credentials
    clearSession();

    // 7. Purge all cached queries (customer records, inventory, finances)
    getQueryClient().clear();

    // 8. Reset in-memory auth state
    set({ user: null, session: null, isAuthenticated: false, isHydrated: true, dailyWelcome: null });
  },

  // -------------------------
  // LOGOUT ASYNC — for UI logout button & workstation handoff
  // -------------------------
  logoutAsync: async () => {
    // 1. Native desktop session destruction
    if (isTauriEnvironment()) {
      try {
        await tauriClient.authLogout();
      } catch (err) {
        console.warn("[Tauri authLogout error]", err);
      }
    }

    // 2. Terminate real-time WebSocket connection and stop heartbeats
    try {
      nmmWsClient.dispose();
    } catch (wsErr) {
      console.warn("[AuthStore] WS dispose error:", wsErr);
    }

    // 3. Clear terminal lock persistent state
    try {
      useTerminalStore.getState().unlockTerminal();
    } catch {}

    // 4. Invalidate in-memory master data caches
    try {
      invalidateMasterDataCache();
    } catch (cacheErr) {
      console.warn("[AuthStore] Master cache invalidation error:", cacheErr);
    }

    // 5. Reset inventory and POS stores to prevent cross-session leaks
    try {
      useInventoryStore.setState({
        products: [],
        totalProducts: 0,
        searchTerm: '',
        categories: [],
        status: 'idle',
        error: null,
      });
      usePosStore.getState().clearAllSessions();
      usePosStore.setState({
        lastInvoice: null,
        lastExchangeResult: null,
        returnOverflowState: null,
      });
      useOrganizationStore.getState().clear();
    } catch (storeErr) {
      console.warn("[AuthStore] Store reset error:", storeErr);
    }

    // 6. Purge browser authentication storage & credentials
    clearSession();

    // 7. Purge all cached queries (customer records, inventory, finances)
    getQueryClient().clear();

    // 8. Reset in-memory auth state
    set({ user: null, session: null, isAuthenticated: false, dailyWelcome: null });

    // 9. Route cleanly to login screen
    window.location.href = "/auth/login";
  },

  // -------------------------
  // UPDATE USER (role/shop changes etc.)
  // -------------------------
  updateUser: (updatedUser) => {
    const current = get().user;

    if (!current) return;

    const newUser = {
      ...current,
      ...updatedUser,
    };

    set({
      user: newUser,
    });
  },
}));
