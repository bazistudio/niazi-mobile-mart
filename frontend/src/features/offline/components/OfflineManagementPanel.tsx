import React, { useState, useEffect, useCallback } from 'react';
import {
  WifiOff,
  Server,
  ShieldAlert,
  ShieldCheck,
  RefreshCw,
  Plus,
  KeyRound,
  Ban,
  Power,
  PowerOff,
  Copy,
  Check,
  AlertTriangle,
  X,
} from 'lucide-react';
import {
  offlineDeviceApi,
  type OfflineOrgPolicy,
  type OfflineBranchPolicy,
  type OfflineDeviceRecord,
} from '../services/offlineDevice.api';
import { useBranches } from '@/features/hr/hooks/useBranches';
import { getHRStaffList } from '@/features/hr/services/hr.api';
import type { BackendStaffMember } from '@/features/hr/types/hr.types';
import { useAuthStore } from '@/lib/auth/core/auth.store';

export const OfflineManagementPanel: React.FC = () => {
  const user = useAuthStore((s) => s.user);
  const isCanonicalOrgAdmin = String(user?.role || '').toUpperCase() === 'ADMIN';

  const { branches } = useBranches();
  const [staffList, setStaffList] = useState<BackendStaffMember[]>([]);

  const [orgPolicy, setOrgPolicy] = useState<OfflineOrgPolicy | null>(null);
  const [orgEnabledDraft, setOrgEnabledDraft] = useState(false);
  const [maxLeaseDraft, setMaxLeaseDraft] = useState<string>('1440');

  const [selectedBranchId, setSelectedBranchId] = useState<string>('');
  const [branchPolicy, setBranchPolicy] = useState<OfflineBranchPolicy | null>(null);
  const [branchSaving, setBranchSaving] = useState(false);

  const [devices, setDevices] = useState<OfflineDeviceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingOrg, setSavingOrg] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  // Register new PC form
  const [showRegister, setShowRegister] = useState(false);
  const [regBranchId, setRegBranchId] = useState('');
  const [regUserId, setRegUserId] = useState('');
  const [regLabel, setRegLabel] = useState('');
  const [regSubmitting, setRegSubmitting] = useState(false);

  // One-time plaintext credential modal (in-memory React state ONLY — never persisted or logged)
  const [oneTimeCred, setOneTimeCred] = useState<{
    deviceId: string;
    deviceLabel: string;
    credential: string;
    title: string;
  } | null>(null);
  const [copiedCred, setCopiedCred] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [policyRes, devicesRes, staffRes] = await Promise.all([
        offlineDeviceApi.getOrgPolicy(),
        offlineDeviceApi.listDevices(),
        getHRStaffList().catch(() => [] as BackendStaffMember[]),
      ]);
      setOrgPolicy(policyRes);
      setOrgEnabledDraft(Boolean(policyRes.offline_enabled));
      setMaxLeaseDraft(
        policyRes.max_lease_minutes !== null && policyRes.max_lease_minutes !== undefined
          ? String(policyRes.max_lease_minutes)
          : ''
      );
      setDevices(Array.isArray(devicesRes) ? devicesRes : []);
      setStaffList(Array.isArray(staffRes) ? staffRes : []);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load offline management settings';
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isCanonicalOrgAdmin) {
      void loadAll();
    } else {
      setLoading(false);
    }
  }, [isCanonicalOrgAdmin, loadAll]);

  useEffect(() => {
    if (!selectedBranchId && branches.length > 0) {
      setSelectedBranchId(branches[0].id);
      setRegBranchId(branches[0].id);
    }
  }, [branches, selectedBranchId]);

  useEffect(() => {
    if (!selectedBranchId || !isCanonicalOrgAdmin) return;
    let active = true;
    offlineDeviceApi
      .getBranchPolicy(selectedBranchId)
      .then((res) => {
        if (active) setBranchPolicy(res);
      })
      .catch(() => {
        if (active) setBranchPolicy(null);
      });
    return () => {
      active = false;
    };
  }, [selectedBranchId, isCanonicalOrgAdmin]);

  const handleSaveOrgPolicy = async () => {
    setSavingOrg(true);
    setError(null);
    try {
      const parsedLease = maxLeaseDraft.trim() ? Number(maxLeaseDraft.trim()) : null;
      if (parsedLease !== null && (!Number.isInteger(parsedLease) || parsedLease <= 0)) {
        setError('Max lease duration must be a positive whole number of minutes.');
        return;
      }
      const updated = await offlineDeviceApi.updateOrgPolicy({
        offline_enabled: orgEnabledDraft,
        max_lease_minutes: parsedLease,
      });
      setOrgPolicy(updated);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to update organization offline policy');
    } finally {
      setSavingOrg(false);
    }
  };

  const handleToggleBranchPolicy = async (nextEnabled: boolean) => {
    if (!selectedBranchId) return;
    setBranchSaving(true);
    setError(null);
    try {
      const updated = await offlineDeviceApi.updateBranchPolicy(selectedBranchId, {
        offline_enabled: nextEnabled,
      });
      setBranchPolicy(updated);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to update branch offline policy');
    } finally {
      setBranchSaving(false);
    }
  };

  const handleRegisterDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regBranchId || !regUserId || !regLabel.trim()) {
      setError('Branch, assigned user, and device label are required.');
      return;
    }
    setRegSubmitting(true);
    setError(null);
    try {
      const res = await offlineDeviceApi.registerDevice({
        branch_id: regBranchId,
        assigned_user_id: regUserId,
        device_label: regLabel.trim(),
      });
      setOneTimeCred({
        deviceId: res.device.id,
        deviceLabel: res.device.device_label,
        credential: res.credential,
        title: 'New Branch Server / PC Registered',
      });
      setCopiedCred(false);
      setRegLabel('');
      setShowRegister(false);
      await loadAll();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to register device');
    } finally {
      setRegSubmitting(false);
    }
  };

  const runDeviceAction = async (
    deviceId: string,
    fn: () => Promise<unknown>,
    onCred?: (res: { device: OfflineDeviceRecord; credential: string }) => void
  ) => {
    setActionBusyId(deviceId);
    setError(null);
    try {
      const res = await fn();
      if (onCred && res && typeof res === 'object' && 'credential' in res) {
        onCred(res as { device: OfflineDeviceRecord; credential: string });
      }
      await loadAll();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Device action failed');
    } finally {
      setActionBusyId(null);
    }
  };

  const branchNameById = (id: string) => branches.find((b) => b.id === id)?.name || id.slice(0, 8);
  const staffNameById = (id: string) => {
    const s = staffList.find((u) => u.user_id === id);
    return s ? `${s.full_name} (${s.username})` : id.slice(0, 8);
  };

  const getConnectionStatus = (lastHeartbeatAt?: string | null) => {
    if (!lastHeartbeatAt) {
      return {
        label: 'Not Recently Seen',
        badgeClass: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
      };
    }
    const ms = Date.parse(lastHeartbeatAt);
    if (Number.isNaN(ms)) {
      return {
        label: 'Not Recently Seen',
        badgeClass: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
      };
    }
    const ageMs = Date.now() - ms;
    if (ageMs <= 5 * 60 * 1000) {
      return {
        label: 'Online',
        badgeClass: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
      };
    }
    if (ageMs <= 24 * 60 * 60 * 1000) {
      return {
        label: 'Offline',
        badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
      };
    }
    return {
      label: 'Not Recently Seen',
      badgeClass: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
    };
  };

  if (!isCanonicalOrgAdmin) {
    return (
      <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl p-6 flex items-start gap-3">
        <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <div>
          <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-200">
            Organization Administrator (`ADMIN`) Role Required
          </h3>
          <p className="text-xs text-amber-800 dark:text-amber-300 mt-1">
            Offline device registration, branch server approval, and organization offline policies are restricted to canonical Organization Administrators (`ADMIN`).
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Status Notice */}
      <div className="bg-teal-50/70 dark:bg-teal-950/30 border border-teal-200/80 dark:border-teal-800/60 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-start gap-3">
          <WifiOff className="w-5 h-5 text-[#006970] dark:text-[#33c9cf] shrink-0 mt-0.5" />
          <div>
            <div className="text-sm font-semibold text-gray-900 dark:text-white">
              Offline Readiness &amp; Branch Server Authorization (Dormant by Default)
            </div>
            <p className="text-xs text-gray-600 dark:text-gray-400 mt-0.5">
              Existing online POS, inventory, ledger, and HR workflows remain 100% unchanged. Manage organization/branch offline policies and authorized PCs here.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 cursor-pointer self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-900/25 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Policy Row: Organization Master + Per-Branch */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Organization Master Policy */}
        <div className="bg-white dark:bg-gray-800/90 rounded-xl p-5 border border-gray-200/80 dark:border-gray-700/80 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                Organization Master Offline Policy
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Master kill-switch and maximum offline lease duration across all branches.
              </p>
            </div>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                orgPolicy?.offline_enabled
                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                  : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
              }`}
            >
              {orgPolicy?.offline_enabled ? 'ENABLED' : 'OFF (SAFE DEFAULT)'}
            </span>
          </div>

          <div className="flex items-center justify-between py-2 border-y border-gray-100 dark:border-gray-700/60">
            <label htmlFor="org-offline-toggle" className="text-xs font-medium text-gray-700 dark:text-gray-200">
              Allow Authorized Offline Leases
            </label>
            <input
              id="org-offline-toggle"
              type="checkbox"
              checked={orgEnabledDraft}
              onChange={(e) => setOrgEnabledDraft(e.target.checked)}
              className="h-4 w-4 accent-[#006970] cursor-pointer"
            />
          </div>

          <div className="flex items-end gap-3">
            <div className="flex-1">
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                Max Lease Duration (minutes)
              </label>
              <input
                type="number"
                min={1}
                value={maxLeaseDraft}
                onChange={(e) => setMaxLeaseDraft(e.target.value)}
                placeholder="e.g. 1440 (24h)"
                className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-white"
              />
            </div>
            <button
              type="button"
              onClick={handleSaveOrgPolicy}
              disabled={savingOrg}
              className="px-4 py-2 rounded-lg text-xs font-semibold bg-[#006970] hover:bg-[#00555b] disabled:opacity-50 text-white cursor-pointer"
            >
              {savingOrg ? 'Saving...' : 'Save Policy'}
            </button>
          </div>
        </div>

        {/* Branch-Level Policy */}
        <div className="bg-white dark:bg-gray-800/90 rounded-xl p-5 border border-gray-200/80 dark:border-gray-700/80 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                Branch Offline Policy
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Enable or disable offline readiness for a specific retail branch.
              </p>
            </div>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                branchPolicy?.offline_enabled
                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                  : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
              }`}
            >
              {branchPolicy?.offline_enabled ? 'BRANCH ENABLED' : 'BRANCH OFF'}
            </span>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
              Select Branch
            </label>
            <select
              value={selectedBranchId}
              onChange={(e) => setSelectedBranchId(e.target.value)}
              className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-white"
            >
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              disabled={!selectedBranchId || branchSaving || Boolean(branchPolicy?.offline_enabled)}
              onClick={() => void handleToggleBranchPolicy(true)}
              className="flex-1 py-2 px-3 rounded-lg text-xs font-semibold bg-[#006970] hover:bg-[#00555b] disabled:opacity-40 text-white cursor-pointer"
            >
              Enable Branch
            </button>
            <button
              type="button"
              disabled={!selectedBranchId || branchSaving || !branchPolicy?.offline_enabled}
              onClick={() => void handleToggleBranchPolicy(false)}
              className="flex-1 py-2 px-3 rounded-lg text-xs font-semibold border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 cursor-pointer"
            >
              Disable Branch
            </button>
          </div>
        </div>
      </div>

      {/* Registered PCs / Branch Servers Table */}
      <div className="bg-white dark:bg-gray-800/90 rounded-xl border border-gray-200/80 dark:border-gray-700/80 shadow-sm overflow-hidden">
        <div className="p-5 border-b border-gray-100 dark:border-gray-700/60 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Server className="w-4 h-4 text-[#006970]" />
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                Registered PCs &amp; Branch Servers ({devices.length})
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Approve, disable, revoke, or rotate credentials for authorized branch computers.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowRegister((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#006970] hover:bg-[#00555b] text-white cursor-pointer self-start sm:self-auto"
          >
            <Plus className="w-3.5 h-3.5" />
            Register PC / Server
          </button>
        </div>

        {showRegister && (
          <form
            onSubmit={handleRegisterDevice}
            className="p-5 bg-gray-50/80 dark:bg-gray-900/50 border-b border-gray-200/80 dark:border-gray-700/80 grid grid-cols-1 md:grid-cols-4 gap-3 items-end"
          >
            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                Branch
              </label>
              <select
                value={regBranchId}
                onChange={(e) => setRegBranchId(e.target.value)}
                required
                className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-white"
              >
                <option value="">Select branch...</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                Assigned User
              </label>
              <select
                value={regUserId}
                onChange={(e) => setRegUserId(e.target.value)}
                required
                className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-white"
              >
                <option value="">Select user...</option>
                {staffList.map((u) => (
                  <option key={u.user_id} value={u.user_id}>
                    {u.full_name} ({u.role})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                PC / Server Label
              </label>
              <input
                type="text"
                value={regLabel}
                onChange={(e) => setRegLabel(e.target.value)}
                required
                placeholder="e.g. Main Branch Server PC-01"
                className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-white"
              />
            </div>
            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={regSubmitting}
                className="flex-1 py-2 px-3 rounded-lg text-xs font-semibold bg-[#006970] hover:bg-[#00555b] disabled:opacity-50 text-white cursor-pointer"
              >
                {regSubmitting ? 'Registering...' : 'Register'}
              </button>
              <button
                type="button"
                onClick={() => setShowRegister(false)}
                className="py-2 px-3 rounded-lg text-xs font-semibold border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-gray-50 dark:bg-gray-900/50 text-gray-500 dark:text-gray-400 uppercase text-[11px] border-b border-gray-200 dark:border-gray-700">
                <th className="py-3 px-4 font-semibold">PC / Server Label</th>
                <th className="py-3 px-4 font-semibold">Branch</th>
                <th className="py-3 px-4 font-semibold">Assigned User</th>
                <th className="py-3 px-4 font-semibold">Installed Version</th>
                <th className="py-3 px-4 font-semibold">Connection</th>
                <th className="py-3 px-4 font-semibold">Auth Status</th>
                <th className="py-3 px-4 font-semibold">Last Heartbeat</th>
                <th className="py-3 px-4 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
              {devices.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-gray-400">
                    {loading ? 'Loading registered PCs...' : 'No PCs registered yet. Click "Register PC / Server" to add one.'}
                  </td>
                </tr>
              ) : (
                devices.map((d) => {
                  const statusUpper = String(d.status || '').toUpperCase();
                  const isRevoked = statusUpper === 'REVOKED' || Boolean(d.revoked_at);
                  const isEnabled = statusUpper === 'ENABLED' || statusUpper === 'ACTIVE';
                  const busy = actionBusyId === d.id;
                  return (
                    <tr key={d.id} className="hover:bg-gray-50/70 dark:hover:bg-gray-700/30">
                      <td className="py-3 px-4 font-semibold text-gray-900 dark:text-white">
                        <div>{d.device_label}</div>
                        <div className="text-[10px] font-mono text-gray-400">{d.id}</div>
                      </td>
                      <td className="py-3 px-4 text-gray-700 dark:text-gray-300">
                        {branchNameById(d.branch_id)}
                      </td>
                      <td className="py-3 px-4 text-gray-700 dark:text-gray-300">
                        {staffNameById(d.assigned_user_id)}
                      </td>
                      <td className="py-3 px-4">
                        {d.app_version ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="font-mono font-semibold text-gray-800 dark:text-gray-200">
                              v{d.app_version}
                            </span>
                            {d.app_version.startsWith('1.10.') && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300">
                                Release 110
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-gray-400">Unknown</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {(() => {
                          const conn = getConnectionStatus(d.last_heartbeat_at);
                          return (
                            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${conn.badgeClass}`}>
                              {conn.label}
                            </span>
                          );
                        })()}
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            isRevoked
                              ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
                              : isEnabled
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                          }`}
                        >
                          {statusUpper || 'REGISTERED'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-gray-500 dark:text-gray-400">
                        {d.last_heartbeat_at ? new Date(d.last_heartbeat_at).toLocaleString() : 'Never'}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1.5">
                          {!isRevoked && !isEnabled && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void runDeviceAction(d.id, () => offlineDeviceApi.enableDevice(d.id))}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 cursor-pointer"
                            >
                              <Power className="w-3 h-3" /> Enable
                            </button>
                          )}
                          {!isRevoked && isEnabled && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void runDeviceAction(d.id, () => offlineDeviceApi.disableDevice(d.id))}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 hover:bg-amber-100 border border-amber-200 cursor-pointer"
                            >
                              <PowerOff className="w-3 h-3" /> Disable
                            </button>
                          )}
                          {!isRevoked && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                void runDeviceAction(
                                  d.id,
                                  () => offlineDeviceApi.rotateDeviceCredential(d.id),
                                  (res) => {
                                    setOneTimeCred({
                                      deviceId: res.device.id,
                                      deviceLabel: res.device.device_label,
                                      credential: res.credential,
                                      title: 'Rotated Device Credential',
                                    });
                                    setCopiedCred(false);
                                  }
                                )
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-gray-100 text-gray-700 hover:bg-gray-200 border border-gray-200 cursor-pointer"
                            >
                              <KeyRound className="w-3 h-3" /> Rotate Key
                            </button>
                          )}
                          {!isRevoked && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                const reason = window.prompt('Reason for revoking this PC (optional):') ?? undefined;
                                void runDeviceAction(d.id, () => offlineDeviceApi.revokeDevice(d.id, reason));
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-red-50 text-red-700 hover:bg-red-100 border border-red-200 cursor-pointer"
                            >
                              <Ban className="w-3 h-3" /> Revoke
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* One-Time Plaintext Credential Modal (cleared immediately on close) */}
      {oneTimeCred && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-[#006970]" />
                <h4 className="text-sm font-bold text-gray-900 dark:text-white">{oneTimeCred.title}</h4>
              </div>
              <button
                type="button"
                onClick={() => setOneTimeCred(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-lg p-3">
              Copy this device credential now for <strong>{oneTimeCred.deviceLabel}</strong>. For security, it will <strong>never be shown again</strong> after you close this dialog.
            </p>
            <div className="p-3 rounded-lg bg-gray-100 dark:bg-slate-800 font-mono text-xs break-all text-gray-900 dark:text-gray-100 select-all">
              {oneTimeCred.credential}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(oneTimeCred.credential);
                  setCopiedCred(true);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold border border-gray-200 dark:border-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                {copiedCred ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedCred ? 'Copied' : 'Copy Credential'}
              </button>
              <button
                type="button"
                onClick={() => setOneTimeCred(null)}
                className="px-4 py-2 rounded-lg text-xs font-semibold bg-[#006970] hover:bg-[#00555b] text-white cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
