import React, { useState, useEffect, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  ClipboardCheck,
  Search,
  PlusCircle,
  CheckCircle2,
  RefreshCw,
  AlertTriangle,
  History,
  Lock,
  X,
} from 'lucide-react';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import {
  inventoryAuditApi,
  InventoryAuditItemRevision,
  InventoryAuditItemView,
} from '@/services/inventoryAudit.api';

type VarianceFilter = 'all' | 'uncounted' | 'matched' | 'surplus' | 'shortage' | 'recount';

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-PK', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function hasAuditAccess(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false;
  const u = user as Record<string, unknown>;
  if (String(u['role'] || '').toUpperCase() === 'ADMIN') return true;
  const actions =
    (u['allowed_actions'] as unknown[]) ||
    ((u['permissions'] as Record<string, unknown> | undefined)?.['actions'] as unknown[]) ||
    ((u['access_profile'] as Record<string, unknown> | undefined)?.['allowed_actions'] as unknown[]) ||
    [];
  return Array.isArray(actions) && actions.some((a) => String(a).toLowerCase() === 'inventory:audit');
}

export const InventoryAuditTab: React.FC = () => {
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const activeShopId = useOrganizationStore((s) => s.activeShopId);

  const isOrgAdmin = String(user?.role || '').toUpperCase() === 'ADMIN';
  const assignedBranchId = (user as any)?.branch_id || (user as any)?.branchId || '';
  const branchId = isOrgAdmin ? activeShopId || assignedBranchId : assignedBranchId;
  const canAudit = hasAuditAccess(user);

  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [brandFilter, setBrandFilter] = useState('');
  const [companyFilter, setCompanyFilter] = useState('');
  const [colorFilter, setColorFilter] = useState('');
  const [qualityFilter, setQualityFilter] = useState('');
  const [varianceFilter, setVarianceFilter] = useState<VarianceFilter>('all');

  // Per-row unsaved input state (never treated as persisted until backend PATCH succeeds)
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [savingProductIds, setSavingProductIds] = useState<Record<string, boolean>>({});

  // Revision history modal state
  const [revModalItem, setRevModalItem] = useState<InventoryAuditItemView | null>(null);
  const [revisions, setRevisions] = useState<InventoryAuditItemRevision[]>([]);
  const [revisionsLoading, setRevisionsLoading] = useState(false);

  // Reset selected session & draft inputs when branch changes
  useEffect(() => {
    setSelectedSessionId('');
    setDraftInputs({});
  }, [branchId]);

  const sessionsQuery = useQuery({
    queryKey: ['inventory-audit', 'sessions', branchId],
    queryFn: () => inventoryAuditApi.listSessions(branchId),
    enabled: Boolean(canAudit && branchId),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });

  // Auto-select latest IN_PROGRESS session (or latest session) when sessions load
  useEffect(() => {
    const list = sessionsQuery.data ?? [];
    if (list.length === 0) {
      setSelectedSessionId('');
      return;
    }
    if (!selectedSessionId || !list.some((s) => s.id === selectedSessionId)) {
      const inProgress = list.find((s) => s.status === 'IN_PROGRESS');
      setSelectedSessionId((inProgress ?? list[0]!).id);
    }
  }, [sessionsQuery.data, selectedSessionId]);

  const detailQuery = useQuery({
    queryKey: ['inventory-audit', 'detail', branchId, selectedSessionId],
    queryFn: () => inventoryAuditApi.getSessionWithItems(selectedSessionId, branchId),
    enabled: Boolean(canAudit && branchId && selectedSessionId),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });

  const activeSession = detailQuery.data?.session ?? null;
  const items = detailQuery.data?.items ?? [];
  const isCompleted = activeSession?.status === 'COMPLETED';

  const startSessionMutation = useMutation({
    mutationFn: () => inventoryAuditApi.startSession(branchId),
    onSuccess: (session) => {
      setDraftInputs({});
      setSelectedSessionId(session.id);
      queryClient.invalidateQueries({ queryKey: ['inventory-audit', 'sessions', branchId] });
      toast.success(`Started audit ${session.session_code} (${formatDateTime(session.started_at)})`);
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to start inventory audit.');
    },
  });

  const completeSessionMutation = useMutation({
    mutationFn: () => {
      if (!selectedSessionId) throw new Error('No active session selected.');
      return inventoryAuditApi.completeSession(selectedSessionId, branchId);
    },
    onSuccess: (session) => {
      queryClient.invalidateQueries({ queryKey: ['inventory-audit', 'sessions', branchId] });
      queryClient.invalidateQueries({ queryKey: ['inventory-audit', 'detail', branchId, session.id] });
      toast.success(`Audit ${session.session_code} marked COMPLETED (read-only).`);
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : 'Failed to complete audit session.');
    },
  });

  const handleSaveRow = async (item: InventoryAuditItemView, qtyToSave: number) => {
    if (!selectedSessionId || isCompleted || savingProductIds[item.product_id]) return;
    if (!Number.isInteger(qtyToSave) || qtyToSave < 0) {
      toast.error('Audit quantity must be a non-negative whole number.');
      return;
    }

    const sessionAtSubmit = selectedSessionId;
    setSavingProductIds((prev) => ({ ...prev, [item.product_id]: true }));
    try {
      await inventoryAuditApi.saveItem(sessionAtSubmit, item.product_id, {
        branch_id: branchId,
        audit_quantity: qtyToSave,
        note: item.note,
      });
      setDraftInputs((prev) => {
        const next = { ...prev };
        delete next[item.product_id];
        return next;
      });
      queryClient.invalidateQueries({ queryKey: ['inventory-audit', 'detail', branchId, sessionAtSubmit] });
    } catch (err: unknown) {
      setDraftInputs((prev) => ({ ...prev, [item.product_id]: String(qtyToSave) }));
      toast.error(err instanceof Error ? err.message : 'Failed to save count.');
    } finally {
      setSavingProductIds((prev) => ({ ...prev, [item.product_id]: false }));
    }
  };

  const handleQuickAction = (item: InventoryAuditItemView, action: 'match' | 'surplus' | 'short') => {
    if (isCompleted) return;
    const rawDraft = draftInputs[item.product_id];
    const parsedDraft = rawDraft !== undefined && rawDraft.trim() !== '' ? Number(rawDraft) : null;
    const liveQty = item.live_qty;

    let targetQty: number;
    if (action === 'match') {
      targetQty = liveQty;
    } else if (action === 'surplus') {
      targetQty =
        parsedDraft !== null && Number.isInteger(parsedDraft) && parsedDraft > liveQty ? parsedDraft : liveQty + 1;
    } else {
      if (liveQty <= 0) {
        toast('Live stock is 0 — cannot mark Short.', { icon: 'ℹ️' });
        return;
      }
      targetQty =
        parsedDraft !== null && Number.isInteger(parsedDraft) && parsedDraft < liveQty && parsedDraft >= 0
          ? parsedDraft
          : Math.max(0, liveQty - 1);
    }
    void handleSaveRow(item, targetQty);
  };

  const openRevisions = async (item: InventoryAuditItemView) => {
    if (!selectedSessionId) return;
    setRevModalItem(item);
    setRevisionsLoading(true);
    try {
      const revs = await inventoryAuditApi.getItemRevisions(selectedSessionId, item.product_id, branchId);
      setRevisions(revs);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Failed to load revision history.');
      setRevisions([]);
    } finally {
      setRevisionsLoading(false);
    }
  };

  const specOptions = useMemo(() => {
    const uniq = (vals: Array<string | null>) =>
      Array.from(new Set(vals.filter((v): v is string => Boolean(v && v !== '-')))).sort((a, b) =>
        a.localeCompare(b)
      );
    return {
      categories: uniq(items.map((r) => r.category)),
      brands: uniq(items.map((r) => r.brand)),
      companies: uniq(items.map((r) => r.company)),
      colors: uniq(items.map((r) => r.color)),
      qualities: uniq(items.map((r) => r.quality)),
    };
  }, [items]);

  const summary = useMemo(() => {
    let counted = 0;
    let uncounted = 0;
    let matched = 0;
    let surplus = 0;
    let shortage = 0;
    let recount = 0;
    let netVariance = 0;

    for (const r of items) {
      if (r.recount_required) recount++;
      if (r.audit_status === 'UNCOUNTED') {
        uncounted++;
      } else {
        counted++;
        netVariance += r.variance ?? 0;
        if (r.audit_status === 'MATCHED') matched++;
        else if (r.audit_status === 'SURPLUS') surplus++;
        else if (r.audit_status === 'SHORTAGE') shortage++;
      }
    }
    return { total: items.length, counted, uncounted, matched, surplus, shortage, recount, netVariance };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((row) => {
      if (varianceFilter === 'recount' && !row.recount_required) return false;
      if (varianceFilter !== 'all' && varianceFilter !== 'recount' && row.audit_status.toLowerCase() !== varianceFilter) {
        return false;
      }
      if (categoryFilter && (row.category || '') !== categoryFilter) return false;
      if (brandFilter && (row.brand || '') !== brandFilter) return false;
      if (companyFilter && (row.company || '') !== companyFilter) return false;
      if (colorFilter && (row.color || '') !== colorFilter) return false;
      if (qualityFilter && (row.quality || '') !== qualityFilter) return false;
      if (!q) return true;
      return (
        row.product_name.toLowerCase().includes(q) ||
        row.sku.toLowerCase().includes(q) ||
        (row.barcode || '').toLowerCase().includes(q)
      );
    });
  }, [items, searchQuery, varianceFilter, categoryFilter, brandFilter, companyFilter, colorFilter, qualityFilter]);

  if (!canAudit) {
    return (
      <div className="p-8 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl text-center">
        <Lock className="w-8 h-8 text-gray-400 mx-auto mb-2" />
        <p className="text-sm font-bold text-gray-800 dark:text-gray-200">Inventory Audit Restricted</p>
        <p className="text-xs text-gray-500 mt-1">
          Only Organization Administrators or users explicitly granted <code className="font-mono">inventory:audit</code> permission can access Inventory Audit.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Persistent Session Header */}
      <div className="p-4 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ClipboardCheck className="w-5 h-5 text-[#006970] dark:text-[#00B4BB]" />
            <h2 className="text-sm font-black uppercase tracking-wide text-gray-900 dark:text-white">
              Inventory Audit
            </h2>
            {activeSession && (
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  isCompleted
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300'
                }`}
              >
                {activeSession.status === 'COMPLETED' ? 'Completed (Read-Only)' : 'In Progress (Multi-Day)'}
              </span>
            )}
          </div>
          {activeSession ? (
            <div className="text-[11px] text-gray-500 dark:text-gray-400">
              Session: <strong>{activeSession.session_code}</strong> • Started:{' '}
              <strong>{formatDateTime(activeSession.started_at)}</strong> • Last Updated:{' '}
              <strong>{formatDateTime(activeSession.updated_at)}</strong>
            </div>
          ) : (
            <div className="text-[11px] text-gray-500 dark:text-gray-400">
              Observational audit — live sales, purchases, and transfers continue without locks.
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(sessionsQuery.data?.length ?? 0) > 0 && (
            <select
              value={selectedSessionId}
              onChange={(e) => {
                setSelectedSessionId(e.target.value);
                setDraftInputs({});
              }}
              className="px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-medium text-gray-700 dark:text-gray-200"
            >
              {(sessionsQuery.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.session_code} ({s.status === 'COMPLETED' ? 'Done' : 'Open'}) — {formatDateTime(s.started_at)}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            disabled={!branchId || startSessionMutation.isPending}
            onClick={() => startSessionMutation.mutate()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#006970] hover:bg-[#00555B] text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            {startSessionMutation.isPending ? 'Starting...' : 'Start New Audit'}
          </button>

          {activeSession && !isCompleted && (
            <button
              type="button"
              disabled={completeSessionMutation.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Complete audit "${activeSession.session_code}"? Completed audits become read-only and do NOT adjust live stock.`
                  )
                ) {
                  completeSessionMutation.mutate();
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-600 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 text-xs font-bold disabled:opacity-50 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Complete Audit
            </button>
          )}
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
        <div className="p-2.5 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Total</div>
          <div className="text-lg font-black text-gray-900 dark:text-white">{summary.total}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Counted</div>
          <div className="text-lg font-black text-[#006970] dark:text-[#00B4BB]">{summary.counted}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Uncounted</div>
          <div className="text-lg font-black text-gray-600 dark:text-gray-300">{summary.uncounted}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/40 dark:bg-emerald-950/20">
          <div className="text-[10px] uppercase font-bold text-emerald-700 dark:text-emerald-400">Matched</div>
          <div className="text-lg font-black text-emerald-700 dark:text-emerald-400">{summary.matched}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-blue-200 dark:border-blue-900/50 bg-blue-50/40 dark:bg-blue-950/20">
          <div className="text-[10px] uppercase font-bold text-blue-700 dark:text-blue-400">Surplus (+)</div>
          <div className="text-lg font-black text-blue-700 dark:text-blue-400">{summary.surplus}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/40 dark:bg-red-950/20">
          <div className="text-[10px] uppercase font-bold text-red-700 dark:text-red-400">Shortage (-)</div>
          <div className="text-lg font-black text-red-700 dark:text-red-400">{summary.shortage}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/50 dark:bg-amber-950/20">
          <div className="text-[10px] uppercase font-bold text-amber-700 dark:text-amber-400">Recount</div>
          <div className="text-lg font-black text-amber-700 dark:text-amber-400">{summary.recount}</div>
        </div>
        <div className="p-2.5 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Net Var</div>
          <div className="text-lg font-black text-gray-900 dark:text-white">
            {summary.netVariance > 0 ? `+${summary.netVariance}` : summary.netVariance}
          </div>
        </div>
      </div>

      {/* 5-Spec Filter Bar */}
      <div className="flex flex-wrap items-center gap-2 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl p-2.5">
        <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs">
          <option value="">Category</option>
          {specOptions.categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={brandFilter} onChange={(e) => setBrandFilter(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs">
          <option value="">Brand</option>
          {specOptions.brands.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <select value={companyFilter} onChange={(e) => setCompanyFilter(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs">
          <option value="">Company</option>
          {specOptions.companies.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={colorFilter} onChange={(e) => setColorFilter(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs">
          <option value="">Color</option>
          {specOptions.colors.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={qualityFilter} onChange={(e) => setQualityFilter(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs">
          <option value="">Quality</option>
          {specOptions.qualities.map((q) => <option key={q} value={q}>{q}</option>)}
        </select>

        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search product, SKU, or barcode..."
            className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs"
          />
        </div>

        <button
          type="button"
          onClick={() => {
            setCategoryFilter('');
            setBrandFilter('');
            setCompanyFilter('');
            setColorFilter('');
            setQualityFilter('');
            setSearchQuery('');
            setVarianceFilter('all');
          }}
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-xs font-medium text-gray-600 dark:text-gray-300 cursor-pointer"
        >
          ✕ Reset
        </button>
      </div>

      {/* Variance & Recount Filter Pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(['all', 'uncounted', 'matched', 'surplus', 'shortage', 'recount'] as VarianceFilter[]).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setVarianceFilter(f)}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold capitalize cursor-pointer ${
              varianceFilter === f
                ? 'bg-[#006970] text-white'
                : 'bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
            }`}
          >
            {f === 'recount' ? `Recount Required (${summary.recount})` : f}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void detailQuery.refetch()}
          title="Refresh live stock quantities"
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-xs text-gray-600 dark:text-gray-300 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${detailQuery.isFetching ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Error State */}
      {(sessionsQuery.isError || detailQuery.isError) && (
        <div className="p-3 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
          {((sessionsQuery.error || detailQuery.error) as Error)?.message || 'Failed to load inventory audit data.'}
        </div>
      )}

      {/* Audit Table */}
      <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl overflow-x-auto">
        {detailQuery.isLoading || sessionsQuery.isLoading ? (
          <div className="p-8 text-center text-xs text-gray-500">Loading persistent inventory audit...</div>
        ) : !activeSession ? (
          <div className="p-8 text-center text-xs text-gray-500">
            No audit sessions for this branch yet. Click &ldquo;Start New Audit&rdquo; to begin.
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="p-8 text-center text-xs text-gray-500">
            No products match the current filters.
          </div>
        ) : (
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50 text-[11px] uppercase text-gray-500">
                <th className="py-2.5 px-3">Product Name</th>
                <th className="py-2.5 px-2">Category</th>
                <th className="py-2.5 px-2">Brand</th>
                <th className="py-2.5 px-2">Company</th>
                <th className="py-2.5 px-2">Color</th>
                <th className="py-2.5 px-2">Quality</th>
                <th className="py-2.5 px-2 text-right">Live Qty</th>
                <th className="py-2.5 px-2 text-right">Audit Quantity</th>
                <th className="py-2.5 px-3 text-center">Audit Action</th>
                <th className="py-2.5 px-3 text-right">Status / Var</th>
                <th className="py-2.5 px-2 text-center">History</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {filteredItems.map((row) => {
                const isSaving = Boolean(savingProductIds[row.product_id]);
                const displayInput =
                  draftInputs[row.product_id] !== undefined
                    ? draftInputs[row.product_id]
                    : row.audit_quantity !== null
                      ? String(row.audit_quantity)
                      : '';

                return (
                  <tr key={row.id} className="hover:bg-gray-50/70 dark:hover:bg-gray-800/30">
                    <td className="py-2.5 px-3">
                      <div className="font-bold text-gray-900 dark:text-white">{row.product_name}</div>
                      {row.sku && <div className="text-[10px] text-gray-500">{row.sku}</div>}
                    </td>
                    <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.category || '-'}</td>
                    <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300 font-medium">{row.brand || '-'}</td>
                    <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.company || '-'}</td>
                    <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.color || '-'}</td>
                    <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.quality || '-'}</td>
                    <td className="py-2.5 px-2 text-right font-bold tabular-nums">
                      <div className={row.live_qty === 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'}>
                        {row.live_qty}
                      </div>
                      {row.initial_system_qty !== row.live_qty && (
                        <div className="text-[10px] text-gray-400">Init: {row.initial_system_qty}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-right">
                      <input
                        type="text"
                        inputMode="numeric"
                        disabled={isCompleted || isSaving}
                        value={displayInput}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v !== '' && !/^\d+$/.test(v)) return;
                          setDraftInputs((prev) => ({ ...prev, [row.product_id]: v }));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && displayInput.trim() !== '') {
                            void handleSaveRow(row, Number(displayInput));
                          }
                        }}
                        placeholder="Audit Qty"
                        className="w-20 px-2 py-1 text-right rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-bold tabular-nums disabled:opacity-50"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          type="button"
                          disabled={isCompleted || isSaving}
                          onClick={() => handleQuickAction(row, 'match')}
                          className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer disabled:opacity-40 ${
                            row.audit_status === 'MATCHED' && !row.recount_required
                              ? 'bg-emerald-600 text-white'
                              : 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300'
                          }`}
                        >
                          Match
                        </button>
                        <button
                          type="button"
                          disabled={isCompleted || isSaving}
                          onClick={() => handleQuickAction(row, 'surplus')}
                          className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer disabled:opacity-40 ${
                            row.audit_status === 'SURPLUS' && !row.recount_required
                              ? 'bg-blue-600 text-white'
                              : 'bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-950/40 dark:text-blue-300'
                          }`}
                        >
                          Surplus
                        </button>
                        <button
                          type="button"
                          disabled={isCompleted || isSaving || row.live_qty === 0}
                          onClick={() => handleQuickAction(row, 'short')}
                          className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer disabled:opacity-40 ${
                            row.audit_status === 'SHORTAGE' && !row.recount_required
                              ? 'bg-red-600 text-white'
                              : 'bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/40 dark:text-red-300'
                          }`}
                        >
                          Short
                        </button>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-black tabular-nums">
                      {row.recount_required ? (
                        <div className="inline-flex flex-col items-end">
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 text-[10px]">
                            <AlertTriangle className="w-3 h-3" /> Recount Required
                          </span>
                          <span className="text-[10px] text-gray-400 font-normal">
                            Saved: {row.audit_quantity} (sys {row.counted_system_qty})
                          </span>
                        </div>
                      ) : row.audit_status === 'UNCOUNTED' ? (
                        <span className="text-gray-400 font-medium">Uncounted</span>
                      ) : row.audit_status === 'MATCHED' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Match
                        </span>
                      ) : row.audit_status === 'SURPLUS' ? (
                        <span className="text-blue-600 dark:text-blue-400">+{row.variance}</span>
                      ) : (
                        <span className="text-red-600 dark:text-red-400">{row.variance}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-center">
                      {row.counted_at ? (
                        <button
                          type="button"
                          onClick={() => void openRevisions(row)}
                          title="View count revision history"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 dark:border-gray-700 text-[11px] text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 cursor-pointer"
                        >
                          <History className="w-3 h-3" />
                        </button>
                      ) : (
                        <span className="text-gray-300">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Revision History Modal */}
      {revModalItem && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl max-w-lg w-full p-4 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                  Count Revision History — {revModalItem.product_name}
                </h3>
                <p className="text-[11px] text-gray-500">Immutable chronological count trail</p>
              </div>
              <button
                type="button"
                onClick={() => setRevModalItem(null)}
                className="p-1 text-gray-400 hover:text-gray-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {revisionsLoading ? (
              <p className="text-xs text-gray-500 py-4 text-center">Loading revisions...</p>
            ) : revisions.length === 0 ? (
              <p className="text-xs text-gray-500 py-4 text-center">No revisions recorded yet.</p>
            ) : (
              <div className="max-h-64 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                {revisions.map((r, idx) => (
                  <div key={r.id} className="py-2 flex items-center justify-between">
                    <div>
                      <span className="font-bold text-gray-800 dark:text-gray-200">#{idx + 1}</span>{' '}
                      <span className="text-gray-600 dark:text-gray-300">
                        Physical: <strong>{r.audit_quantity}</strong> (System: {r.counted_system_qty})
                      </span>
                      <div className="text-[10px] text-gray-400">{formatDateTime(r.counted_at)}</div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        r.audit_status === 'MATCHED'
                          ? 'bg-emerald-100 text-emerald-800'
                          : r.audit_status === 'SURPLUS'
                            ? 'bg-blue-100 text-blue-800'
                            : 'bg-red-100 text-red-800'
                      }`}
                    >
                      {r.audit_status} ({r.variance > 0 ? `+${r.variance}` : r.variance})
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default InventoryAuditTab;
