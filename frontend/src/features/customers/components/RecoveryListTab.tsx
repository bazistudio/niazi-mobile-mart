import React, { useState, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search,
  Printer,
  Download,
  Users,
  CheckSquare,
  DollarSign,
  FileText,
  RotateCcw,
  ClipboardList,
  UserPlus,
  UserMinus,
} from 'lucide-react';
import { customerApi } from '@/services/customer.api';
import { queryKeys } from '@/lib/react-query/queryKeys';
import { usePrintStore } from '@/lib/printer';
import { downloadHtmlAsPdf } from '@/lib/printer/pdfExport';
import { NmmButton, NmmBadge, NmmKpiCard, NmmEmptyState } from '@/components/nmm-ui';
import type { DBCustomer } from '@/types/db.types';
import toast from 'react-hot-toast';

type RecoveryStatusFilter = 'all_owing' | 'active' | 'blocked';
type RecoverySortOption = 'highest_balance' | 'lowest_balance' | 'name_asc';
type RecoveryListTabMode = 'selected' | 'non_selected';

const CUSTOMERS_PER_A4_PAGE = 15;
const RECOVERY_PRINT_SELECTION_STORAGE_KEY = 'nmm_recovery_print_selected_ids';

function loadPersistedSelectedIds(): Set<string> {
  try {
    const raw = localStorage.getItem(RECOVERY_PRINT_SELECTION_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0));
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function savePersistedSelectedIds(ids: Set<string>): void {
  try {
    localStorage.setItem(RECOVERY_PRINT_SELECTION_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // ignore storage errors
  }
}

function escapeHtml(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getCustomerBalance(c: DBCustomer): number {
  const raw = Number(c.currentBalance ?? 0);
  return Number.isFinite(raw) ? raw : 0;
}

function isCustomerActive(c: DBCustomer): boolean {
  return (c as any).is_active !== false && (c as any).isActive !== false;
}

function buildRecoveryA4Html(selectedCustomers: DBCustomer[]): string {
  const totalPages = Math.max(1, Math.ceil(selectedCustomers.length / CUSTOMERS_PER_A4_PAGE));
  const grandTotal = selectedCustomers.reduce((sum, c) => sum + getCustomerBalance(c), 0);
  const generatedAt = new Date().toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  const pagesHtml: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const startIdx = pageIdx * CUSTOMERS_PER_A4_PAGE;
    const chunk = selectedCustomers.slice(startIdx, startIdx + CUSTOMERS_PER_A4_PAGE);
    const pageTotal = chunk.reduce((sum, c) => sum + getCustomerBalance(c), 0);
    const isLastPage = pageIdx === totalPages - 1;

    const rowsHtml = chunk
      .map((c, idx) => {
        const serial = startIdx + idx + 1;
        const bal = getCustomerBalance(c);
        const blocked = !isCustomerActive(c);
        const phone = c.phone || c.mobile || '—';
        const address = c.address?.trim() || '—';

        return `
        <tr style="height:12.5mm;page-break-inside:avoid;break-inside:avoid;">
          <td style="border:1px solid #374151;padding:3px 5px;text-align:center;font-weight:700;width:6%;">${serial}</td>
          <td style="border:1px solid #374151;padding:3px 6px;font-weight:700;width:18%;word-break:break-word;">
            ${escapeHtml(c.name)}${blocked ? ' <span style="font-size:8.5px;color:#b91c1c;font-weight:800;">(BLOCKED)</span>' : ''}
          </td>
          <td style="border:1px solid #374151;padding:3px 6px;width:24%;word-break:break-word;line-height:1.25;">
            <div style="font-weight:700;color:#111827;">${escapeHtml(phone)}</div>
            <div style="font-size:9px;color:#4b5563;">${escapeHtml(address)}</div>
          </td>
          <td style="border:1px solid #374151;padding:3px 6px;text-align:right;font-weight:800;white-space:nowrap;width:14%;">Rs ${bal.toLocaleString()} DR</td>
          <td style="border:1px solid #374151;padding:3px 6px;width:19%;background:#ffffff;">&nbsp;</td>
          <td style="border:1px solid #374151;padding:3px 6px;width:19%;background:#ffffff;">&nbsp;</td>
        </tr>`;
      })
      .join('');

    pagesHtml.push(`
      <div class="recovery-page" style="${isLastPage ? 'page-break-after:auto;' : 'page-break-after:always;break-after:page;'}">
        <div style="display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #006970;padding-bottom:6px;margin-bottom:8px;">
          <div>
            <div style="font-size:16px;font-weight:800;color:#006970;letter-spacing:0.3px;">Niazi Mobile Mart — Customer Recovery List</div>
            <div style="font-size:10px;color:#4b5563;margin-top:2px;">
              Date: <strong>${escapeHtml(generatedAt)}</strong> | Selected Customers: <strong>${selectedCustomers.length}</strong> | Page <strong>${pageIdx + 1}</strong> of <strong>${totalPages}</strong>
            </div>
          </div>
          <div style="text-align:right;font-size:10px;color:#111827;">
            <div>Page Receivables: <strong>Rs ${pageTotal.toLocaleString()}</strong></div>
            <div>Total Sheet Receivables: <strong>Rs ${grandTotal.toLocaleString()}</strong></div>
          </div>
        </div>

        <table style="width:100%;border-collapse:collapse;font-size:10px;table-layout:fixed;">
          <thead>
            <tr style="background:#f3f4f6;">
              <th style="border:1px solid #374151;padding:5px 4px;text-align:center;width:6%;">#</th>
              <th style="border:1px solid #374151;padding:5px 6px;text-align:left;width:18%;">Customer Name</th>
              <th style="border:1px solid #374151;padding:5px 6px;text-align:left;width:24%;">Address &amp; Number</th>
              <th style="border:1px solid #374151;padding:5px 6px;text-align:right;width:14%;">Current Outstanding Balance</th>
              <th style="border:1px solid #374151;padding:5px 6px;text-align:center;width:19%;">Recovered Payment</th>
              <th style="border:1px solid #374151;padding:5px 6px;text-align:center;width:19%;">Remaining Balance After Recovery</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>

        <div style="margin-top:12px;padding-top:8px;border-top:1px solid #9ca3af;display:flex;justify-content:space-between;align-items:center;font-size:10px;color:#111827;gap:12px;">
          <span>Total Recovered: __________________</span>
          <span>Recovery Boy: __________________</span>
          <span>Admin Verified: __________________</span>
        </div>
        <div style="margin-top:4px;text-align:right;font-size:9px;color:#6b7280;">
          Snapshot balances at print time • Page ${pageIdx + 1} of ${totalPages}
        </div>
      </div>
    `);
  }

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Niazi Mobile Mart — Customer Recovery List</title>
  <style>
    @page { size: A4 portrait; margin: 12mm; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; color: #111827; background: #ffffff; }
    .recovery-page { width: 100%; padding: 2mm 0; }
  </style>
</head>
<body>
  ${pagesHtml.join('')}
</body>
</html>`;
}

export const RecoveryListTab: React.FC = () => {
  const { openPreview } = usePrintStore();
  const queryClient = useQueryClient();

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<RecoveryStatusFilter>('all_owing');
  const [sortOption, setSortOption] = useState<RecoverySortOption>('highest_balance');
  const [activeListTab, setActiveListTab] = useState<RecoveryListTabMode>('selected');
  // Persisted print-checkbox selection (survives navigation, app refresh, and date changes)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => loadPersistedSelectedIds());
  const [isExportingPdf, setIsExportingPdf] = useState(false);

  // Authoritative persistent recovery list from backend (marked + balance > 0)
  const {
    data: recoveryCustomers = [],
    isLoading: isLoadingRecovery,
    error: recoveryError,
  } = useQuery<DBCustomer[]>({
    queryKey: [...queryKeys.customers.all, 'recovery-list'],
    queryFn: () => customerApi.getRecoveryList(),
  });

  // All customers used to derive Non Selected owing customers (balance > 0 and not marked)
  const {
    data: allCustomers = [],
    isLoading: isLoadingAll,
  } = useQuery<DBCustomer[]>({
    queryKey: [...queryKeys.customers.all, 'recovery-candidates'],
    queryFn: async () => {
      const res = await customerApi.getCustomers(1, 1000);
      return res.data ?? [];
    },
  });

  const isLoading = activeListTab === 'selected' ? isLoadingRecovery : isLoadingRecovery || isLoadingAll;

  const markMutation = useMutation({
    mutationFn: (customerId: string) => customerApi.markForRecovery(customerId),
    onSuccess: (_data, customerId) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.add(customerId);
        savePersistedSelectedIds(next);
        return next;
      });
      queryClient.invalidateQueries({ queryKey: [...queryKeys.customers.all, 'recovery-list'] });
      queryClient.invalidateQueries({ queryKey: [...queryKeys.customers.all, 'recovery-candidates'] });
      toast.success('Customer moved to Selected Recovery List');
    },
    onError: (err: any) => {
      toast.error(err?.message || 'Failed to add customer to Selected Recovery List');
    },
  });

  const unmarkMutation = useMutation({
    mutationFn: (customerId: string) => customerApi.unmarkFromRecovery(customerId),
    onSuccess: (_data, customerId) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(customerId);
        savePersistedSelectedIds(next);
        return next;
      });
      queryClient.invalidateQueries({ queryKey: [...queryKeys.customers.all, 'recovery-list'] });
      queryClient.invalidateQueries({ queryKey: [...queryKeys.customers.all, 'recovery-candidates'] });
      toast.success('Customer moved to Non Selected list');
    },
    onError: (err: any) => {
      toast.error(err?.message || 'Failed to unmark customer');
    },
  });

  // Strictly positive-balance (> 0) customers only — zero and advance (<= 0) are completely excluded
  const selectedRecoveryCustomers = useMemo(
    () => recoveryCustomers.filter((c) => getCustomerBalance(c) > 0),
    [recoveryCustomers]
  );

  // Positive-balance (> 0) customers NOT marked in the Recovery List (e.g., regular payers)
  const nonSelectedOwingCustomers = useMemo(() => {
    const markedSet = new Set(selectedRecoveryCustomers.map((c) => c.id));
    return allCustomers.filter((c) => getCustomerBalance(c) > 0 && !markedSet.has(c.id));
  }, [allCustomers, selectedRecoveryCustomers]);

  // Active tab dataset (both strictly balance > 0)
  const owingCustomers = activeListTab === 'selected' ? selectedRecoveryCustomers : nonSelectedOwingCustomers;

  // Prune any print-selected customer that becomes ineligible (balance <= 0 or unmarked) ONLY after data loads
  useEffect(() => {
    if (isLoadingRecovery) return;
    const eligibleSet = new Set(selectedRecoveryCustomers.map((c) => c.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (eligibleSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      if (changed) {
        savePersistedSelectedIds(next);
        return next;
      }
      return prev;
    });
  }, [selectedRecoveryCustomers, isLoadingRecovery]);

  const filteredCustomers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();

    const filtered = owingCustomers.filter((c) => {
      const active = isCustomerActive(c);
      if (statusFilter === 'active' && !active) return false;
      if (statusFilter === 'blocked' && active) return false;

      if (q) {
        const nameMatch = (c.name || '').toLowerCase().includes(q);
        const phoneMatch = (c.phone || c.mobile || '').toLowerCase().includes(q);
        const addrMatch = (c.address || '').toLowerCase().includes(q);
        return nameMatch || phoneMatch || addrMatch;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (sortOption === 'highest_balance') {
        return getCustomerBalance(b) - getCustomerBalance(a);
      }
      if (sortOption === 'lowest_balance') {
        return getCustomerBalance(a) - getCustomerBalance(b);
      }
      return (a.name || '').localeCompare(b.name || '');
    });
  }, [owingCustomers, statusFilter, searchTerm, sortOption]);

  // Selected customers ordered by current filtered list (only visible eligible customers print)
  const selectedCustomers = useMemo(
    () => filteredCustomers.filter((c) => selectedIds.has(c.id)),
    [filteredCustomers, selectedIds]
  );

  const selectedTotalReceivables = useMemo(
    () => selectedCustomers.reduce((sum, c) => sum + getCustomerBalance(c), 0),
    [selectedCustomers]
  );

  const estimatedA4Pages =
    selectedCustomers.length > 0
      ? Math.ceil(selectedCustomers.length / CUSTOMERS_PER_A4_PAGE)
      : 0;

  const allVisibleSelected =
    filteredCustomers.length > 0 &&
    filteredCustomers.every((c) => selectedIds.has(c.id));

  const handleToggleRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      savePersistedSelectedIds(next);
      return next;
    });
  };

  const handleToggleAllVisible = () => {
    if (allVisibleSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredCustomers.forEach((c) => next.delete(c.id));
        savePersistedSelectedIds(next);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredCustomers.forEach((c) => next.add(c.id));
        savePersistedSelectedIds(next);
        return next;
      });
    }
  };

  const handleResetFilters = () => {
    setSearchTerm('');
    setStatusFilter('all_owing');
    setSortOption('highest_balance');
  };

  const handlePrintA4 = () => {
    if (selectedCustomers.length === 0) {
      toast.error('Please select at least one customer to print the Recovery List');
      return;
    }
    const html = buildRecoveryA4Html(selectedCustomers);
    openPreview({
      html,
      documentType: 'Generic',
      referenceId: `RECOVERY-${Date.now()}`,
      title: `Customer Recovery List (${selectedCustomers.length} Customers)`,
      paperSize: 'A4',
    });
  };

  const handleExportPdf = async () => {
    if (selectedCustomers.length === 0) {
      toast.error('Please select at least one customer to export PDF');
      return;
    }
    try {
      setIsExportingPdf(true);
      const html = buildRecoveryA4Html(selectedCustomers);
      const dateSlug = new Date().toISOString().slice(0, 10);
      await downloadHtmlAsPdf(html, `NMM-Recovery-List-${dateSlug}`);
      toast.success('Recovery List PDF exported');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to export Recovery List PDF');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const activeOwingCount = owingCustomers.filter((c) => isCustomerActive(c)).length;
  const blockedOwingCount = owingCustomers.length - activeOwingCount;

  return (
    <div className="space-y-4">
      {/* Live Summary KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <NmmKpiCard
          title="Owing Customers"
          value={owingCustomers.length}
          subtitle={`${activeOwingCount} active • ${blockedOwingCount} blocked`}
          icon={<Users className="w-4 h-4" />}
          accent="primary"
        />
        <NmmKpiCard
          title="Selected Customers"
          value={selectedCustomers.length}
          subtitle={`of ${filteredCustomers.length} visible`}
          icon={<CheckSquare className="w-4 h-4" />}
          accent="info"
        />
        <NmmKpiCard
          title="Selected Receivables"
          value={`Rs ${selectedTotalReceivables.toLocaleString()}`}
          subtitle="Total due on recovery sheet"
          icon={<DollarSign className="w-4 h-4" />}
          accent="warning"
        />
        <NmmKpiCard
          title="A4 Pages (15 / Page)"
          value={estimatedA4Pages}
          subtitle={estimatedA4Pages > 0 ? `${Math.ceil(estimatedA4Pages / 2)} duplex sheet(s)` : 'Select customers to print'}
          icon={<FileText className="w-4 h-4" />}
          accent="success"
        />
      </div>

      {/* Controls Bar */}
      <div className="bg-surface rounded-xl border border-border p-3.5 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Search + Filters */}
          <div className="flex flex-wrap items-center gap-2 flex-1">
            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-4 h-4 text-text-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search name, phone, address..."
                className="w-full pl-9 pr-3 py-1.5 text-xs bg-surface border border-border rounded-lg text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary"
              />
            </div>

            {/* Status Filter Pills */}
            <div className="flex items-center bg-surface-hover p-0.5 rounded-lg border border-border text-xs">
              {(
                [
                  { id: 'all_owing', label: `All Owing (${owingCustomers.length})` },
                  { id: 'active', label: `Active (${activeOwingCount})` },
                  { id: 'blocked', label: `Blocked (${blockedOwingCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-surface text-primary shadow-2xs'
                      : 'text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Sort */}
            <select
              value={sortOption}
              onChange={(e) => setSortOption(e.target.value as RecoverySortOption)}
              aria-label="Sort recovery list"
              className="px-2.5 py-1.5 text-xs font-semibold bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:border-primary"
            >
              <option value="highest_balance">Sort: Highest Balance</option>
              <option value="lowest_balance">Sort: Lowest Balance</option>
              <option value="name_asc">Sort: Name (A–Z)</option>
            </select>

            {(searchTerm || statusFilter !== 'all_owing' || sortOption !== 'highest_balance') && (
              <NmmButton
                variant="ghost"
                size="sm"
                onClick={handleResetFilters}
                leadingIcon={<RotateCcw className="w-3.5 h-3.5" />}
              >
                Reset
              </NmmButton>
            )}
          </div>

          {/* Selected / Non Selected Toggle + Print / PDF Actions */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex items-center bg-surface-hover p-0.5 rounded-lg border border-border text-xs">
              <button
                type="button"
                onClick={() => setActiveListTab('selected')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold transition-colors cursor-pointer ${
                  activeListTab === 'selected'
                    ? 'bg-primary text-white shadow-2xs'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                <CheckSquare className="w-3.5 h-3.5" />
                <span>Selected ({selectedRecoveryCustomers.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveListTab('non_selected')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold transition-colors cursor-pointer ${
                  activeListTab === 'non_selected'
                    ? 'bg-primary text-white shadow-2xs'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Non Selected ({nonSelectedOwingCustomers.length})</span>
              </button>
            </div>
            <NmmButton
              variant="outline"
              size="sm"
              onClick={handleExportPdf}
              disabled={activeListTab !== 'selected' || selectedCustomers.length === 0 || isExportingPdf}
              loading={isExportingPdf}
              leadingIcon={<Download className="w-3.5 h-3.5" />}
            >
              Export Recovery List (PDF)
            </NmmButton>
            <NmmButton
              variant="primary"
              size="sm"
              onClick={handlePrintA4}
              disabled={activeListTab !== 'selected' || selectedCustomers.length === 0}
              leadingIcon={<Printer className="w-3.5 h-3.5" />}
            >
              Print Recovery List (A4)
            </NmmButton>
          </div>
        </div>

        {recoveryError && (
          <p className="text-xs font-semibold text-danger">
            {(recoveryError as any)?.message || 'Failed to load persistent Recovery List'}
          </p>
        )}

        {activeListTab === 'selected' && selectedCustomers.length === 0 && filteredCustomers.length > 0 && (
          <p className="text-xs text-text-muted">
            Select customers using the checkboxes below to enable A4 Print and PDF Export (15 customers per A4 page / 30 per double-sided sheet).
          </p>
        )}
        {activeListTab === 'non_selected' && (
          <p className="text-xs text-text-muted">
            Showing positive-balance (&gt; 0) customers not currently in the Recovery List. Customers with zero or advance balance are excluded.
          </p>
        )}
      </div>

      {/* Table */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        {isLoading ? (
          <div className="p-10 text-center text-xs text-text-muted">Loading owing customers...</div>
        ) : filteredCustomers.length === 0 ? (
          <div className="p-6">
            <NmmEmptyState
              icon={<ClipboardList className="w-8 h-8" />}
              title={
                owingCustomers.length === 0
                  ? 'No Owing Customers'
                  : 'No Matching Owing Customers'
              }
              description={
                owingCustomers.length === 0
                  ? 'All customers currently have a zero or settled balance.'
                  : 'Try adjusting your search or status filter.'
              }
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-border bg-surface-hover/60 text-[11px] font-bold uppercase tracking-wider text-text-secondary">
                  {activeListTab === 'selected' && (
                    <th className="py-2.5 px-3 w-10">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={handleToggleAllVisible}
                        aria-label={allVisibleSelected ? 'Deselect all visible customers' : 'Select all visible customers'}
                        className="rounded border-border text-primary focus:ring-primary cursor-pointer"
                      />
                    </th>
                  )}
                  <th className="py-2.5 px-3 w-12">#</th>
                  <th className="py-2.5 px-3">Customer Name</th>
                  <th className="py-2.5 px-3">Address</th>
                  <th className="py-2.5 px-3">Mobile Number</th>
                  <th className="py-2.5 px-3 text-right">Remaining Balance</th>
                  <th className="py-2.5 px-3 text-center">Status</th>
                  <th className="py-2.5 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border text-xs">
                {filteredCustomers.map((c, idx) => {
                  const bal = getCustomerBalance(c);
                  const active = isCustomerActive(c);
                  const checked = selectedIds.has(c.id);

                  return (
                    <tr
                      key={c.id}
                      onClick={activeListTab === 'selected' ? () => handleToggleRow(c.id) : undefined}
                      className={`transition-colors ${
                        activeListTab === 'selected' ? 'cursor-pointer ' : ''
                      }${
                        activeListTab === 'selected' && checked ? 'bg-primary/5' : 'hover:bg-surface-hover/50'
                      }`}
                    >
                      {activeListTab === 'selected' && (
                        <td className="py-2.5 px-3" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleRow(c.id)}
                            aria-label={`Select ${c.name}`}
                            className="rounded border-border text-primary focus:ring-primary cursor-pointer"
                          />
                        </td>
                      )}
                      <td className="py-2.5 px-3 font-semibold text-text-muted tabular-nums">
                        {idx + 1}
                      </td>
                      <td className="py-2.5 px-3 font-bold text-text-primary">{c.name}</td>
                      <td className="py-2.5 px-3 text-text-secondary max-w-xs truncate">
                        {c.address || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-text-primary tabular-nums whitespace-nowrap">
                        {c.phone || c.mobile || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-extrabold text-amber-600 dark:text-amber-400 tabular-nums whitespace-nowrap">
                        Rs {bal.toLocaleString()} DR
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <NmmBadge status={active ? 'success' : 'danger'} dot>
                          {active ? 'ACTIVE' : 'BLOCKED'}
                        </NmmBadge>
                      </td>
                      <td className="py-2.5 px-3 text-right" onClick={(e) => e.stopPropagation()}>
                        {activeListTab === 'selected' ? (
                          <button
                            type="button"
                            disabled={unmarkMutation.isPending}
                            onClick={() => unmarkMutation.mutate(c.id)}
                            title="Move customer to Non Selected list"
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold text-danger hover:bg-danger/10 transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <UserMinus className="w-3.5 h-3.5" />
                            <span>Unmark</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={markMutation.isPending}
                            onClick={() => markMutation.mutate(c.id)}
                            title="Add customer to Selected Recovery List"
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold text-primary hover:bg-primary/10 transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <UserPlus className="w-3.5 h-3.5" />
                            <span>Select</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
