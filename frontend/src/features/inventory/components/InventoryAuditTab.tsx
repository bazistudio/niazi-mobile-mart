import React, { useState, useEffect, useMemo, useCallback } from 'react';
import toast from 'react-hot-toast';
import {
  ClipboardCheck,
  Search,
  Printer,
  Save,
  PlusCircle,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import { useInventoryStore } from '@/features/inventory/core/inventory.store';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { usePermissions } from '@/lib/auth/usePermissions';
import { PERMISSIONS } from '@/constants/permissions';

type VarianceFilter = 'all' | 'uncounted' | 'matched' | 'surplus' | 'shortage';

interface AuditItemEntry {
  systemSnapshot: number;
  physicalInput: string;
  note: string;
}

interface AuditSessionDraft {
  sessionId: string;
  branchId: string;
  branchName: string;
  userId: string;
  auditorName: string;
  auditDate: string;
  createdAt: string;
  updatedAt: string;
  entries: Record<string, AuditItemEntry>;
}

interface SessionIndexEntry {
  sessionId: string;
  auditDate: string;
  updatedAt: string;
}

const makeIndexKey = (branchId: string, userId: string) =>
  `nmm:inventory-audit-index:${branchId}:${userId}`;

const makeSessionKey = (branchId: string, userId: string, sessionId: string) =>
  `nmm:inventory-audit:${branchId}:${userId}:${sessionId}`;

const generateSessionId = () =>
  `AUD-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const parsePhysicalQty = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
};

const safeReadIndex = (branchId: string, userId: string): SessionIndexEntry[] => {
  try {
    const raw = localStorage.getItem(makeIndexKey(branchId, userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SessionIndexEntry =>
        Boolean(item && typeof item.sessionId === 'string' && typeof item.auditDate === 'string')
    );
  } catch {
    return [];
  }
};

const safeReadSession = (
  branchId: string,
  userId: string,
  sessionId: string
): AuditSessionDraft | null => {
  try {
    const raw = localStorage.getItem(makeSessionKey(branchId, userId, sessionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuditSessionDraft>;
    if (
      !parsed ||
      parsed.branchId !== branchId ||
      parsed.userId !== userId ||
      parsed.sessionId !== sessionId ||
      !parsed.entries ||
      typeof parsed.entries !== 'object'
    ) {
      return null;
    }
    return parsed as AuditSessionDraft;
  } catch {
    return null;
  }
};

export const InventoryAuditTab: React.FC = () => {
  const { hasPermission } = usePermissions();
  const canViewStock = hasPermission(PERMISSIONS.INVENTORY_VIEW);

  const user = useAuthStore((s) => s.user);
  const activeShopId = useOrganizationStore((s) => s.activeShopId);

  const products = useInventoryStore((s) => s.products);
  const status = useInventoryStore((s) => s.status);
  const fetchProducts = useInventoryStore((s) => s.fetchProducts);

  const branchId = activeShopId || (user as any)?.branch_id || (user as any)?.branchId || '';
  const userId = user?.id || (user as any)?._id || user?.username || '';
  const auditorName = user?.name || user?.username || 'Unknown User';

  const branchName =
    (user as any)?.branch_name ||
    (user as any)?.branchName ||
    (branchId ? `Branch (${branchId.slice(0, 8)})` : 'No Branch Selected');

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [brandFilter, setBrandFilter] = useState('');
  const [companyFilter, setCompanyFilter] = useState('');
  const [colorFilter, setColorFilter] = useState('');
  const [qualityFilter, setQualityFilter] = useState('');
  const [varianceFilter, setVarianceFilter] = useState<VarianceFilter>('all');
  const [auditDate, setAuditDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [sessionId, setSessionId] = useState<string>(() => generateSessionId());
  const [savedSessions, setSavedSessions] = useState<SessionIndexEntry[]>([]);
  const [entries, setEntries] = useState<Record<string, AuditItemEntry>>({});
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);

  // Load all inventory products (including 0-stock) for the selected branch
  useEffect(() => {
    if (canViewStock && branchId && products.length === 0) {
      void fetchProducts?.();
    }
  }, [canViewStock, branchId, products.length, fetchProducts]);

  // Isolate and restore branch + user session when branchId or userId changes
  useEffect(() => {
    if (!branchId || !userId) {
      setEntries({});
      setSavedSessions([]);
      setLastSavedAt(null);
      return;
    }

    const index = safeReadIndex(branchId, userId);
    setSavedSessions(index);

    if (index.length > 0) {
      const latest = index[0]!;
      const loaded = safeReadSession(branchId, userId, latest.sessionId);
      if (loaded) {
        setSessionId(loaded.sessionId);
        setAuditDate(loaded.auditDate);
        setEntries(loaded.entries);
        setLastSavedAt(loaded.updatedAt);
        return;
      }
    }

    // Start a fresh session for this branch + user
    const freshId = generateSessionId();
    setSessionId(freshId);
    setAuditDate(new Date().toISOString().slice(0, 10));
    setEntries({});
    setLastSavedAt(null);
  }, [branchId, userId]);

  // System Stock Snapshot Protection:
  // Capture systemSnapshot ONLY for products not yet recorded in this audit session.
  // Never overwrite an already-captured baseline when live stock refreshes.
  useEffect(() => {
    if (!branchId || products.length === 0) return;
    setEntries((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const p of products) {
        const pid = p.id || (p as any)._id;
        if (!pid) continue;
        if (!next[pid]) {
          next[pid] = {
            systemSnapshot: typeof p.stock === 'number' && Number.isFinite(p.stock) ? p.stock : 0,
            physicalInput: '',
            note: '',
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [branchId, products]);

  const handleSaveDraft = useCallback(() => {
    if (!branchId || !userId) {
      toast.error('Select a branch before saving an audit draft.');
      return;
    }
    const now = new Date().toISOString();
    const draft: AuditSessionDraft = {
      sessionId,
      branchId,
      branchName,
      userId,
      auditorName,
      auditDate,
      createdAt: lastSavedAt || now,
      updatedAt: now,
      entries,
    };

    try {
      localStorage.setItem(makeSessionKey(branchId, userId, sessionId), JSON.stringify(draft));
      const existing = safeReadIndex(branchId, userId).filter((s) => s.sessionId !== sessionId);
      const nextIndex: SessionIndexEntry[] = [
        { sessionId, auditDate, updatedAt: now },
        ...existing,
      ].slice(0, 20);
      localStorage.setItem(makeIndexKey(branchId, userId), JSON.stringify(nextIndex));
      setSavedSessions(nextIndex);
      setLastSavedAt(now);
      setStorageWarning(null);
      toast.success(`Audit draft saved locally (${sessionId}).`);
    } catch {
      setStorageWarning('Local browser storage is unavailable. Draft kept in memory only.');
      toast.error('Unable to write to localStorage.');
    }
  }, [branchId, userId, sessionId, branchName, auditorName, auditDate, lastSavedAt, entries]);

  const handleStartNewAudit = useCallback(async () => {
    if (!branchId || !userId) return;
    if (fetchProducts) {
      await fetchProducts();
    }
    const latestProducts = useInventoryStore.getState().products;
    const freshId = generateSessionId();
    const freshEntries: Record<string, AuditItemEntry> = {};
    for (const p of latestProducts) {
      const pid = p.id || (p as any)._id;
      if (!pid) continue;
      freshEntries[pid] = {
        systemSnapshot: typeof p.stock === 'number' && Number.isFinite(p.stock) ? p.stock : 0,
        physicalInput: '',
        note: '',
      };
    }
    setSessionId(freshId);
    setAuditDate(new Date().toISOString().slice(0, 10));
    setEntries(freshEntries);
    setLastSavedAt(null);
    toast.success(`Started new audit ${freshId} with ${latestProducts.length} product(s) (including 0 stock).`);
  }, [branchId, userId, fetchProducts]);

  const handleSelectSession = useCallback(
    (targetSessionId: string) => {
      if (!branchId || !userId) return;
      const loaded = safeReadSession(branchId, userId, targetSessionId);
      if (!loaded) {
        toast.error('Saved audit draft could not be loaded.');
        return;
      }
      setSessionId(loaded.sessionId);
      setAuditDate(loaded.auditDate);
      setEntries(loaded.entries);
      setLastSavedAt(loaded.updatedAt);
      toast.success(`Resumed audit session ${loaded.sessionId}.`);
    },
    [branchId, userId]
  );

  const handleClearCurrentDraft = useCallback(() => {
    if (!branchId || !userId) return;
    const confirmed = window.confirm(
      `Clear all physical counts and notes in current draft "${sessionId}"? This only affects this local draft and does not modify inventory.`
    );
    if (!confirmed) return;

    const cleared: Record<string, AuditItemEntry> = {};
    for (const [pid, entry] of Object.entries(entries)) {
      cleared[pid] = {
        systemSnapshot: entry.systemSnapshot,
        physicalInput: '',
        note: '',
      };
    }
    setEntries(cleared);
    try {
      localStorage.removeItem(makeSessionKey(branchId, userId, sessionId));
      const nextIndex = safeReadIndex(branchId, userId).filter((s) => s.sessionId !== sessionId);
      localStorage.setItem(makeIndexKey(branchId, userId), JSON.stringify(nextIndex));
      setSavedSessions(nextIndex);
      setLastSavedAt(null);
    } catch {
      // Non-fatal
    }
    toast.success('Current audit draft cleared.');
  }, [branchId, userId, sessionId, entries]);

  const handlePhysicalChange = (productId: string, value: string) => {
    if (value !== '' && (!/^\d*\.?\d*$/.test(value) || value.startsWith('-'))) {
      return;
    }
    setEntries((prev) => {
      const current = prev[productId] || { systemSnapshot: 0, physicalInput: '', note: '' };
      return {
        ...prev,
        [productId]: { ...current, physicalInput: value },
      };
    });
  };

  const handleNoteChange = (productId: string, note: string) => {
    setEntries((prev) => {
      const current = prev[productId] || { systemSnapshot: 0, physicalInput: '', note: '' };
      return {
        ...prev,
        [productId]: { ...current, note },
      };
    });
  };

  const handleAuditQuickAction = (productId: string, systemSnapshot: number, action: 'match' | 'surplus' | 'short') => {
    setEntries((prev) => {
      const current = prev[productId] || { systemSnapshot, physicalInput: '', note: '' };
      const parsed = parsePhysicalQty(current.physicalInput);
      let nextQty: number;
      if (action === 'match') {
        nextQty = systemSnapshot;
      } else if (action === 'surplus') {
        // If auditor already entered a surplus quantity (> systemSnapshot), keep their exact manual count
        nextQty = parsed !== null && parsed > systemSnapshot ? parsed : systemSnapshot + 1;
      } else {
        if (systemSnapshot <= 0) {
          toast('Stock is already 0 — enter Audit Quantity or mark Match/Surplus.', { icon: 'ℹ️' });
          return prev;
        }
        // If auditor already entered a shortage quantity (< systemSnapshot), keep their exact manual count
        nextQty = parsed !== null && parsed < systemSnapshot ? parsed : Math.max(0, systemSnapshot - 1);
      }
      return {
        ...prev,
        [productId]: { ...current, systemSnapshot, physicalInput: String(nextQty) },
      };
    });
  };

  const auditRows = useMemo(() => {
    return products.map((p) => {
      const pid = p.id || (p as any)._id || '';
      const liveStock = typeof p.stock === 'number' && Number.isFinite(p.stock) ? p.stock : 0;
      const entry = entries[pid] || { systemSnapshot: liveStock, physicalInput: '', note: '' };
      const physical = parsePhysicalQty(entry.physicalInput);
      const variance = physical === null ? null : physical - entry.systemSnapshot;
      const state: Exclude<VarianceFilter, 'all'> =
        variance === null
          ? 'uncounted'
          : variance === 0
            ? 'matched'
            : variance > 0
              ? 'surplus'
              : 'shortage';

      const category = p.category || '-';
      const brand = p.brand || '-';
      const company = p.company || '-';
      const color = p.color || '-';
      const quality = p.quality || '-';

      const specs = [category, brand, company, color, quality]
        .filter((v) => v && v !== '-' && String(v).toLowerCase() !== 'uncategorized')
        .join(' • ');

      return {
        id: pid,
        name: p.name || 'Unnamed Product',
        sku: p.sku || '',
        barcode: p.barcode || '',
        category,
        brand,
        company,
        color,
        quality,
        specs,
        liveStock,
        systemSnapshot: entry.systemSnapshot,
        liveDiffers: liveStock !== entry.systemSnapshot,
        physicalInput: entry.physicalInput,
        physical,
        variance,
        state,
        note: entry.note,
      };
    });
  }, [products, entries]);

  const specOptions = useMemo(() => {
    const uniq = (vals: string[]) =>
      Array.from(new Set(vals.filter((v) => v && v !== '-'))).sort((a, b) => a.localeCompare(b));
    return {
      categories: uniq(auditRows.map((r) => r.category)),
      brands: uniq(auditRows.map((r) => r.brand)),
      companies: uniq(auditRows.map((r) => r.company)),
      colors: uniq(auditRows.map((r) => r.color)),
      qualities: uniq(auditRows.map((r) => r.quality)),
    };
  }, [auditRows]);

  const summary = useMemo(() => {
    let counted = 0;
    let uncounted = 0;
    let matched = 0;
    let surplus = 0;
    let shortage = 0;
    let netVariance = 0;

    for (const r of auditRows) {
      if (r.variance === null) {
        uncounted++;
      } else {
        counted++;
        netVariance += r.variance;
        if (r.variance === 0) matched++;
        else if (r.variance > 0) surplus++;
        else shortage++;
      }
    }

    return {
      total: auditRows.length,
      counted,
      uncounted,
      matched,
      surplus,
      shortage,
      netVariance,
    };
  }, [auditRows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return auditRows.filter((row) => {
      if (varianceFilter !== 'all' && row.state !== varianceFilter) return false;
      if (categoryFilter && row.category !== categoryFilter) return false;
      if (brandFilter && row.brand !== brandFilter) return false;
      if (companyFilter && row.company !== companyFilter) return false;
      if (colorFilter && row.color !== colorFilter) return false;
      if (qualityFilter && row.quality !== qualityFilter) return false;
      if (!q) return true;
      return (
        row.name.toLowerCase().includes(q) ||
        row.sku.toLowerCase().includes(q) ||
        row.barcode.toLowerCase().includes(q) ||
        row.specs.toLowerCase().includes(q)
      );
    });
  }, [auditRows, searchQuery, varianceFilter, categoryFilter, brandFilter, companyFilter, colorFilter, qualityFilter]);

  const handlePrintReport = () => {
    const win = window.open('', '_blank', 'width=960,height=740');
    if (!win) {
      toast.error('Pop-up blocked. Please allow pop-ups to print the audit report.');
      return;
    }

    const rowsHtml = filteredRows
      .map((r, idx) => {
        const varLabel =
          r.variance === null
            ? 'Uncounted'
            : r.variance > 0
              ? `+${r.variance}`
              : String(r.variance);
        return `
          <tr>
            <td style="padding:7px 6px;border-bottom:1px solid #e5e7eb;text-align:center;">${idx + 1}</td>
            <td style="padding:7px 6px;border-bottom:1px solid #e5e7eb;">
              <div style="font-weight:700;color:#111827;">${escapeHtml(r.name)}</div>
              ${r.sku || r.barcode ? `<div style="font-size:10px;color:#6b7280;">SKU: ${escapeHtml(r.sku || '—')} | Barcode: ${escapeHtml(r.barcode || '—')}</div>` : ''}
              ${r.specs ? `<div style="font-size:10px;color:#4b5563;">${escapeHtml(r.specs)}</div>` : ''}
            </td>
            <td style="padding:7px 6px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;">${r.systemSnapshot}</td>
            <td style="padding:7px 6px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;">${r.physical === null ? '—' : r.physical}</td>
            <td style="padding:7px 6px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;">${escapeHtml(varLabel)}</td>
            <td style="padding:7px 6px;border-bottom:1px solid #e5e7eb;font-size:11px;color:#374151;">${escapeHtml(r.note || '—')}</td>
          </tr>
        `;
      })
      .join('');

    win.document.write(`
      <!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>Inventory Audit Report - ${escapeHtml(branchName)}</title>
        </head>
        <body style="font-family:Arial,Helvetica,sans-serif;color:#111827;padding:24px;margin:0;background:#fff;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #006970;padding-bottom:12px;margin-bottom:16px;">
            <div>
              <h1 style="margin:0;font-size:20px;color:#006970;">INVENTORY AUDIT REPORT</h1>
              <div style="display:inline-block;margin-top:6px;padding:4px 10px;border-radius:6px;background:#fef3c7;border:1px solid #f59e0b;color:#92400e;font-size:11px;font-weight:800;">
                AUDIT REPORT ONLY — NO STOCK ADJUSTED
              </div>
            </div>
            <div style="text-align:right;font-size:12px;">
              <div><strong>Branch:</strong> ${escapeHtml(branchName)}</div>
              <div><strong>Branch ID:</strong> ${escapeHtml(branchId)}</div>
              <div><strong>Audit Date:</strong> ${escapeHtml(auditDate)}</div>
              <div><strong>Auditor:</strong> ${escapeHtml(auditorName)}</div>
              <div><strong>Session Ref:</strong> ${escapeHtml(sessionId)} (Local Draft)</div>
            </div>
          </div>

          <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px;font-size:12px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;">
            <div><strong>Total:</strong> ${summary.total}</div>
            <div><strong>Counted:</strong> ${summary.counted}</div>
            <div><strong>Uncounted:</strong> ${summary.uncounted}</div>
            <div><strong>Matched:</strong> ${summary.matched}</div>
            <div><strong>Surplus (+):</strong> ${summary.surplus}</div>
            <div><strong>Shortage (-):</strong> ${summary.shortage}</div>
            <div><strong>Net Variance (Counted Only):</strong> ${summary.netVariance > 0 ? `+${summary.netVariance}` : summary.netVariance}</div>
          </div>

          <p style="font-size:11px;color:#4b5563;margin:0 0 12px 0;">
            Note: System quantities reflect the audit snapshot captured when this session started. Uncounted items are excluded from Net Variance. No inventory or ledger adjustments have been applied.
          </p>

          <table style="width:100%;border-collapse:collapse;font-size:12px;">
            <thead>
              <tr style="background:#006970;color:#fff;">
                <th style="padding:7px 6px;width:36px;text-align:center;">#</th>
                <th style="padding:7px 6px;text-align:left;">Product</th>
                <th style="padding:7px 6px;width:95px;text-align:right;">System Snapshot</th>
                <th style="padding:7px 6px;width:85px;text-align:right;">Physical</th>
                <th style="padding:7px 6px;width:85px;text-align:right;">Variance</th>
                <th style="padding:7px 6px;text-align:left;">Notes</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <script>window.onload = function(){ window.print(); };</script>
        </body>
      </html>
    `);
    win.document.close();
  };

  if (!canViewStock) {
    return (
      <div className="p-6 text-center text-sm text-red-600 dark:text-red-400">
        Access denied: You do not have permission to view or audit branch inventory.
      </div>
    );
  }

  if (!branchId) {
    return (
      <div className="p-8 text-center space-y-2">
        <AlertTriangle className="w-8 h-8 text-amber-500 mx-auto" />
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Select a Branch to Audit</h2>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Branch-only Inventory Audit requires an active branch selection.
        </p>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 space-y-4">
      {/* Header & Session Controls */}
      <div className="flex flex-wrap items-start justify-between gap-3 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl p-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="w-5 h-5 text-[#006970] dark:text-[#00B4BB]" />
            <h2 className="text-base font-black tracking-tight text-gray-900 dark:text-white">
              INVENTORY AUDIT
            </h2>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#006970]/10 text-[#006970] dark:bg-[#00B4BB]/20 dark:text-[#00B4BB]">
              {branchName}
            </span>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
              Device-Local Draft Only
            </span>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Auditor: <strong>{auditorName}</strong> • Session: <strong>{sessionId}</strong> • Date:{' '}
            <input
              type="date"
              value={auditDate}
              onChange={(e) => setAuditDate(e.target.value)}
              className="ml-1 px-1.5 py-0.5 border border-gray-200 dark:border-gray-700 rounded bg-white dark:bg-gray-800 text-xs text-gray-800 dark:text-gray-200"
            />
            {lastSavedAt ? ` • Last saved: ${new Date(lastSavedAt).toLocaleTimeString()}` : ''}
          </p>
          <p className="text-[11px] text-amber-700 dark:text-amber-300">
            Count &amp; report only — this tab does NOT adjust stock or post ledger entries. Drafts are stored locally on this PC and are not synced across devices.
          </p>
          {storageWarning && (
            <p className="text-[11px] text-red-600 dark:text-red-400 font-semibold">{storageWarning}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {savedSessions.length > 0 && (
            <select
              aria-label="Resume saved audit session"
              value={sessionId}
              onChange={(e) => handleSelectSession(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-700 dark:text-gray-200"
            >
              {!savedSessions.some((s) => s.sessionId === sessionId) && (
                <option value={sessionId}>Current: {sessionId}</option>
              )}
              {savedSessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.sessionId} ({s.auditDate})
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={handleSaveDraft}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#006970] hover:bg-[#00585e] text-white text-xs font-bold"
          >
            <Save className="w-3.5 h-3.5" />
            Save Draft
          </button>
          <button
            type="button"
            onClick={handleStartNewAudit}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-bold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            Start New Audit
          </button>
          <button
            type="button"
            onClick={handleClearCurrentDraft}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 text-xs font-bold hover:bg-red-50 dark:hover:bg-red-950/30"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Clear Current Draft
          </button>
          <button
            type="button"
            onClick={handlePrintReport}
            disabled={filteredRows.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-bold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40"
          >
            <Printer className="w-3.5 h-3.5 text-[#006970] dark:text-[#00B4BB]" />
            Print / PDF Report
          </button>
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
        <div className="p-3 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Total</div>
          <div className="text-lg font-black text-gray-900 dark:text-white">{summary.total}</div>
        </div>
        <div className="p-3 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Counted</div>
          <div className="text-lg font-black text-[#006970] dark:text-[#00B4BB]">{summary.counted}</div>
        </div>
        <div className="p-3 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Uncounted</div>
          <div className="text-lg font-black text-gray-600 dark:text-gray-300">{summary.uncounted}</div>
        </div>
        <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/40 dark:bg-emerald-950/20">
          <div className="text-[10px] uppercase font-bold text-emerald-700 dark:text-emerald-400">Matched</div>
          <div className="text-lg font-black text-emerald-700 dark:text-emerald-400">{summary.matched}</div>
        </div>
        <div className="p-3 rounded-xl border border-blue-200 dark:border-blue-900/50 bg-blue-50/40 dark:bg-blue-950/20">
          <div className="text-[10px] uppercase font-bold text-blue-700 dark:text-blue-400">Surplus (+)</div>
          <div className="text-lg font-black text-blue-700 dark:text-blue-400">{summary.surplus}</div>
        </div>
        <div className="p-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/40 dark:bg-red-950/20">
          <div className="text-[10px] uppercase font-bold text-red-700 dark:text-red-400">Shortage (-)</div>
          <div className="text-lg font-black text-red-700 dark:text-red-400">{summary.shortage}</div>
        </div>
        <div className="p-3 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <div className="text-[10px] uppercase font-bold text-gray-500">Net Variance</div>
          <div className="text-lg font-black text-gray-900 dark:text-white">
            {summary.netVariance > 0 ? `+${summary.netVariance}` : summary.netVariance}
          </div>
        </div>
      </div>

      {/* 5-Spec Filter Bar + Search & Reset */}
      <div className="flex flex-wrap items-center gap-2 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl p-2.5">
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-700 dark:text-gray-200"
        >
          <option value="">Category</option>
          {specOptions.categories.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <select
          value={brandFilter}
          onChange={(e) => setBrandFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-700 dark:text-gray-200"
        >
          <option value="">Brand</option>
          {specOptions.brands.map((b) => (
            <option key={b} value={b}>{b}</option>
          ))}
        </select>
        <select
          value={companyFilter}
          onChange={(e) => setCompanyFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-700 dark:text-gray-200"
        >
          <option value="">Company</option>
          {specOptions.companies.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <select
          value={colorFilter}
          onChange={(e) => setColorFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-700 dark:text-gray-200"
        >
          <option value="">Color</option>
          {specOptions.colors.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <select
          value={qualityFilter}
          onChange={(e) => setQualityFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-700 dark:text-gray-200"
        >
          <option value="">Quality</option>
          {specOptions.qualities.map((q) => (
            <option key={q} value={q}>{q}</option>
          ))}
        </select>

        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search product, SKU, or barcode..."
            className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#006970]"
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
          className="px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-xs font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
        >
          ✕ Reset
        </button>
      </div>

      {/* Variance Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['all', 'uncounted', 'matched', 'surplus', 'shortage'] as VarianceFilter[]).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setVarianceFilter(f)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold capitalize transition-colors ${
                varianceFilter === f
                  ? 'bg-[#006970] text-white'
                  : 'bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800'
              }`}
            >
              {f}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void fetchProducts?.()}
            title="Refresh live stock (preserves captured audit snapshot)"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Audit Table (No payment/price columns — Product + 5 Specs + Qty + Match/Surplus/Short Actions) */}
      <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-xl overflow-x-auto">
        {status === 'loading' && products.length === 0 ? (
          <div className="p-8 text-center text-xs text-gray-500">Loading branch inventory...</div>
        ) : filteredRows.length === 0 ? (
          <div className="p-8 text-center text-xs text-gray-500">
            No products match the current search or filter. Click &ldquo;Start New Audit&rdquo; to load all branch products.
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
                <th className="py-2.5 px-2 text-right">Current Qty</th>
                <th className="py-2.5 px-2 text-right">Audit Quantity</th>
                <th className="py-2.5 px-3 text-center">Audit Action</th>
                <th className="py-2.5 px-3 text-right">Status / Var</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {filteredRows.map((row) => (
                <tr key={row.id} className="hover:bg-gray-50/70 dark:hover:bg-gray-800/30">
                  <td className="py-2.5 px-3">
                    <div className="font-bold text-gray-900 dark:text-white">{row.name}</div>
                    {row.sku && <div className="text-[10px] text-gray-500">{row.sku}</div>}
                  </td>
                  <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.category}</td>
                  <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300 font-medium">{row.brand}</td>
                  <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.company}</td>
                  <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.color}</td>
                  <td className="py-2.5 px-2 text-gray-700 dark:text-gray-300">{row.quality}</td>
                  <td className="py-2.5 px-2 text-right font-bold tabular-nums text-gray-900 dark:text-white">
                    <span className={row.systemSnapshot === 0 ? 'text-red-600 dark:text-red-400' : ''}>
                      {row.systemSnapshot}
                    </span>
                  </td>
                  <td className="py-2.5 px-2 text-right">
                    <input
                      type="text"
                      inputMode="decimal"
                      value={row.physicalInput}
                      onChange={(e) => handlePhysicalChange(row.id, e.target.value)}
                      placeholder="Audit Qty"
                      className="w-20 px-2 py-1 text-right rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-bold tabular-nums text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#006970]"
                    />
                  </td>
                  <td className="py-2.5 px-3">
                    <div className="flex items-center justify-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleAuditQuickAction(row.id, row.systemSnapshot, 'match')}
                        className={`px-2 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                          row.state === 'matched'
                            ? 'bg-emerald-600 text-white'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                        }`}
                      >
                        Match
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAuditQuickAction(row.id, row.systemSnapshot, 'surplus')}
                        className={`px-2 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                          row.state === 'surplus'
                            ? 'bg-blue-600 text-white'
                            : 'bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800'
                        }`}
                      >
                        Surplus
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAuditQuickAction(row.id, row.systemSnapshot, 'short')}
                        disabled={row.systemSnapshot === 0}
                        className={`px-2 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-40 ${
                          row.state === 'shortage'
                            ? 'bg-red-600 text-white'
                            : 'bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800'
                        }`}
                      >
                        Short
                      </button>
                    </div>
                  </td>
                  <td className="py-2.5 px-3 text-right font-black tabular-nums">
                    {row.variance === null ? (
                      <span className="text-gray-400 font-medium">Uncounted</span>
                    ) : row.variance === 0 ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Match
                      </span>
                    ) : row.variance > 0 ? (
                      <span className="text-blue-600 dark:text-blue-400">+{row.variance}</span>
                    ) : (
                      <span className="text-red-600 dark:text-red-400">{row.variance}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

export default InventoryAuditTab;
