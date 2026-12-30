import React, { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { usePrintStore } from '@/lib/printer';
import { downloadHtmlAsPdf } from '@/lib/printer/pdfExport';
import { useBranches } from '@/features/hr/hooks/useBranches';
import { NmmAlert, NmmButton } from '@/components/nmm-ui';
import { financialReportsApi } from '@/features/reports/services/financialReports.api';
import {
  FULL_MONTH_NAMES,
  getPktTodayYmd,
  type ClosingRecordSummary,
  type FinancialPeriodType,
} from '@/features/reports/types/financialReports.types';
import { ReportsHubHeader } from '@/features/reports/components/ReportsHubHeader';
import { DailyClosingTab } from '@/features/reports/components/DailyClosingTab';
import { MonthlyLedgerTab } from '@/features/reports/components/MonthlyLedgerTab';
import { AnnualClosingTab } from '@/features/reports/components/AnnualClosingTab';
import { ClosingHistoryTab } from '@/features/reports/components/ClosingHistoryTab';
import { ClosingApprovalPreviewModal } from '@/features/reports/components/ClosingApprovalPreviewModal';
import {
  buildAnnualClosingBookA4Html,
  buildDailyClosingA4Html,
  buildMonthlyLedgerA4Html,
} from '@/features/reports/utils/financialReportPrintTemplates';

const REPORTS_TABS = [
  { id: 'daily', label: 'Daily Closing' },
  { id: 'monthly', label: 'Monthly Ledger' },
  { id: 'annual', label: 'Annual Closing' },
  { id: 'history', label: 'Closing History' },
] as const;

type ReportsTabId = (typeof REPORTS_TABS)[number]['id'];

const ORG_ADMIN_ROLES = new Set(['ADMIN', 'OWNER', 'SUPER_ADMIN', 'MULTI_ADMIN']);
const BRANCH_ADMIN_ROLES = new Set(['ADMIN', 'OWNER', 'SUPER_ADMIN', 'MULTI_ADMIN', 'SHOP_ADMIN', 'SHOPADMIN']);
const REPORT_VIEW_ROLES = new Set([
  'ADMIN',
  'OWNER',
  'SUPER_ADMIN',
  'MULTI_ADMIN',
  'SHOP_ADMIN',
  'SHOPADMIN',
  'MANAGER',
]);

type ModalState =
  | {
      isOpen: true;
      mode: 'approve';
      targetType: FinancialPeriodType;
      periodKey: string;
      periodLabel: string;
      scopeLabel: string;
      blockingExceptionCount: number;
      summary: {
        net_sales_revenue: number;
        gross_profit: number;
        net_operating_result: number;
        closing_cash_and_bank: number;
      };
    }
  | {
      isOpen: true;
      mode: 'reopen';
      record: ClosingRecordSummary;
    }
  | {
      isOpen: false;
    };

function extractApiError(err: unknown, fallback: string): string {
  if (!err) return fallback;
  if (typeof err === 'string') return err;
  const e = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
  return e.response?.data?.error || e.response?.data?.message || e.message || fallback;
}

export function OrganizationReportsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') || 'daily';
  const activeTab: ReportsTabId = REPORTS_TABS.some((t) => t.id === rawTab)
    ? (rawTab as ReportsTabId)
    : 'daily';

  const { user } = useAuthStore();
  const { branches } = useBranches();
  const openPrintPreview = usePrintStore((s) => s.openPreview);
  const queryClient = useQueryClient();

  const normalizedRole = String(user?.role || '').toUpperCase();
  const canViewReports = REPORT_VIEW_ROLES.has(normalizedRole);
  const isOrgAdmin = ORG_ADMIN_ROLES.has(normalizedRole);
  const canApproveBranchPeriod = BRANCH_ADMIN_ROLES.has(normalizedRole);

  const todayPkt = useMemo(() => getPktTodayYmd(), []);
  const currentYear = Number(todayPkt.slice(0, 4)) || 2026;
  const currentMonth = Number(todayPkt.slice(5, 7)) || 12;
  const availableYears = useMemo(
    () => [currentYear + 1, currentYear, currentYear - 1, currentYear - 2].filter((y) => y >= 2024),
    [currentYear]
  );

  const [selectedBranchId, setSelectedBranchId] = useState<string>(
    isOrgAdmin ? 'all' : user?.branch_id || 'all'
  );
  const [selectedDatePkt, setSelectedDatePkt] = useState<string>(todayPkt);
  const [selectedYear, setSelectedYear] = useState<number>(currentYear);
  const [selectedMonth, setSelectedMonth] = useState<number>(currentMonth);
  const [historyTypeFilter, setHistoryTypeFilter] = useState<'ALL' | FinancialPeriodType>('ALL');
  const [historyStatusFilter, setHistoryStatusFilter] = useState<'ALL' | 'CLOSED' | 'REOPENED'>('ALL');
  const [historySearch, setHistorySearch] = useState<string>('');
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);
  const [modalState, setModalState] = useState<ModalState>({ isOpen: false });
  const [modalError, setModalError] = useState<string | null>(null);

  const effectiveBranchId = isOrgAdmin ? selectedBranchId : user?.branch_id || '';
  const scopeLabel = useMemo(() => {
    if (!effectiveBranchId || effectiveBranchId === 'all') {
      return 'All Branches (Consolidated)';
    }
    const found = branches.find((b) => b.id === effectiveBranchId);
    return found?.name || effectiveBranchId;
  }, [effectiveBranchId, branches]);

  // ── Live Queries (zero mock fallback) ──────────────────────────────────────
  const dailyQuery = useQuery({
    queryKey: ['reports', 'daily-closing', effectiveBranchId, selectedDatePkt],
    queryFn: () =>
      financialReportsApi.getDailyClosing({
        date: selectedDatePkt,
        branchId: effectiveBranchId,
      }),
    enabled: canViewReports && activeTab === 'daily',
    staleTime: 30_000,
    retry: 1,
  });

  const monthlyQuery = useQuery({
    queryKey: ['reports', 'monthly-ledger', effectiveBranchId, selectedYear, selectedMonth],
    queryFn: () =>
      financialReportsApi.getMonthlyLedger({
        year: selectedYear,
        month: selectedMonth,
        branchId: effectiveBranchId,
      }),
    enabled: canViewReports && activeTab === 'monthly',
    staleTime: 30_000,
    retry: 1,
  });

  const annualQuery = useQuery({
    queryKey: ['reports', 'annual-summary', effectiveBranchId, selectedYear],
    queryFn: () =>
      financialReportsApi.getAnnualSummary({
        year: selectedYear,
        branchId: effectiveBranchId,
      }),
    enabled: canViewReports && activeTab === 'annual',
    staleTime: 60_000,
    retry: 1,
  });

  const historyQuery = useQuery({
    queryKey: [
      'reports',
      'closings-history',
      effectiveBranchId,
      historyTypeFilter,
      historyStatusFilter,
      historySearch,
    ],
    queryFn: () =>
      financialReportsApi.listClosingHistory({
        branchId: effectiveBranchId,
        periodType: historyTypeFilter === 'ALL' ? undefined : historyTypeFilter,
        status: historyStatusFilter === 'ALL' ? undefined : historyStatusFilter,
        search: historySearch.trim() || undefined,
        limit: 100,
      }),
    enabled: canViewReports && activeTab === 'history',
    staleTime: 15_000,
    retry: 1,
  });

  // ── Live Mutations ─────────────────────────────────────────────────────────
  const approveMutation = useMutation({
    mutationFn: financialReportsApi.approveClosing,
    onSuccess: (created) => {
      toast.success(`Period ${created.period_type} ${created.period_key} approved and frozen.`);
      setModalError(null);
      setModalState({ isOpen: false });
      queryClient.invalidateQueries({ queryKey: ['reports'] });
    },
    onError: (err) => {
      setModalError(extractApiError(err, 'Failed to approve financial closing.'));
    },
  });

  const reopenMutation = useMutation({
    mutationFn: financialReportsApi.reopenClosing,
    onSuccess: (updated) => {
      toast.success(`Period ${updated.period_type} ${updated.period_key} reopened with audit trail.`);
      setModalError(null);
      setModalState({ isOpen: false });
      queryClient.invalidateQueries({ queryKey: ['reports'] });
    },
    onError: (err) => {
      setModalError(extractApiError(err, 'Failed to reopen financial closing.'));
    },
  });

  const activeQuery =
    activeTab === 'daily'
      ? dailyQuery
      : activeTab === 'monthly'
        ? monthlyQuery
        : activeTab === 'annual'
          ? annualQuery
          : historyQuery;

  const periodSummaryLabel = useMemo(() => {
    if (activeTab === 'daily') return `Daily Closing • ${selectedDatePkt} • ${scopeLabel}`;
    if (activeTab === 'monthly') {
      return `Monthly Ledger • ${FULL_MONTH_NAMES[selectedMonth - 1] || 'Month'} ${selectedYear} • ${scopeLabel}`;
    }
    if (activeTab === 'annual') return `FY ${selectedYear} Annual Statement • ${scopeLabel}`;
    return `Closing History • ${historyQuery.data?.closings?.length ?? 0} Records`;
  }, [activeTab, selectedDatePkt, selectedMonth, selectedYear, scopeLabel, historyQuery.data]);

  const canExport =
    (activeTab === 'daily' && Boolean(dailyQuery.data)) ||
    (activeTab === 'monthly' && Boolean(monthlyQuery.data)) ||
    (activeTab === 'annual' && Boolean(annualQuery.data));

  const buildActiveA4Document = () => {
    const organizationName = 'Niazi Mobile Mart';
    if (activeTab === 'daily' && dailyQuery.data) {
      return {
        html: buildDailyClosingA4Html(dailyQuery.data, {
          organizationName,
          scopeLabel,
          preparedBy: user?.name || user?.username || 'Admin',
        }),
        title: `Daily Closing — ${dailyQuery.data.period.start_date_pkt}`,
        filename: `NMM-Daily-Closing-${dailyQuery.data.period.start_date_pkt}`,
        referenceId: `DAILY-${dailyQuery.data.period.start_date_pkt}`,
      };
    }
    if (activeTab === 'monthly' && monthlyQuery.data) {
      const ym = monthlyQuery.data.period.period_key;
      return {
        html: buildMonthlyLedgerA4Html(monthlyQuery.data, { organizationName, scopeLabel }),
        title: `Monthly Ledger — ${ym}`,
        filename: `NMM-Monthly-Ledger-${ym}`,
        referenceId: `MONTHLY-${ym}`,
      };
    }
    if (activeTab === 'annual' && annualQuery.data) {
      return {
        html: buildAnnualClosingBookA4Html(annualQuery.data, { organizationName, scopeLabel }),
        title: `FY ${annualQuery.data.year} Annual Financial Book`,
        filename: `NMM-Annual-Book-FY${annualQuery.data.year}`,
        referenceId: `ANNUAL-${annualQuery.data.year}`,
      };
    }
    return null;
  };

  const handlePrintA4 = () => {
    const doc = buildActiveA4Document();
    if (!doc) {
      toast.error('Load a Daily, Monthly, or Annual report before printing.');
      return;
    }
    openPrintPreview({
      html: doc.html,
      documentType: 'Generic',
      referenceId: doc.referenceId,
      title: doc.title,
      paperSize: 'A4',
      orientation: 'portrait',
    });
  };

  const handleDownloadPdf = async () => {
    if (isExportingPdf) return;
    const doc = buildActiveA4Document();
    if (!doc) {
      toast.error('Load a Daily, Monthly, or Annual report before exporting PDF.');
      return;
    }
    setIsExportingPdf(true);
    try {
      await downloadHtmlAsPdf(doc.html, doc.filename);
      toast.success(`PDF generated: ${doc.filename}.pdf`);
    } catch {
      toast.error('Failed to export PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleConfirmModal = (notesOrReason: string) => {
    if (!modalState.isOpen) return;
    setModalError(null);
    if (modalState.mode === 'approve') {
      approveMutation.mutate({
        period_type: modalState.targetType,
        period_key: modalState.periodKey,
        branch_id: effectiveBranchId === 'all' ? null : effectiveBranchId,
        notes: notesOrReason.trim() || null,
      });
    } else {
      reopenMutation.mutate({
        closing_id: modalState.record.id,
        reason: notesOrReason.trim(),
      });
    }
  };

  if (!canViewReports) {
    return (
      <div className="p-6 max-w-3xl mx-auto">
        <NmmAlert severity="danger" title="Access Denied">
          <div className="flex items-center gap-2 text-xs">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>Financial closing and ledger reports require Organization Admin, Branch Admin, or Manager authorization.</span>
          </div>
        </NmmAlert>
      </div>
    );
  }

  const canApproveCurrentScope =
    effectiveBranchId === 'all' ? isOrgAdmin : canApproveBranchPeriod;

  return (
    <div className="flex flex-col w-full min-w-0">
      {/* Horizontal Top Tab Strip */}
      <div className="w-full border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900/80 px-4 sm:px-6 overflow-x-auto">
        <nav aria-label="Financial report tabs" className="flex items-center gap-6 min-w-max">
          {REPORTS_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSearchParams({ tab: tab.id })}
                className={`py-3.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  isActive
                    ? 'border-[#006970] text-[#006970] dark:border-[#33c9cf] dark:text-[#33c9cf] font-semibold'
                    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Main Live Reports Content */}
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] w-full mx-auto">
        <ReportsHubHeader
          selectedBranchId={effectiveBranchId || 'all'}
          branches={branches}
          onBranchChange={setSelectedBranchId}
          canSelectAllBranches={isOrgAdmin}
          periodSummaryLabel={periodSummaryLabel}
          onRefresh={() => activeQuery.refetch()}
          isRefreshing={activeQuery.isFetching}
          onPrintA4={handlePrintA4}
          onDownloadPdf={handleDownloadPdf}
          isExportingPdf={isExportingPdf}
          canExport={canExport}
          printButtonLabel={activeTab === 'annual' ? 'Print Annual Book (A4)' : 'Print A4'}
        />

        {/* Honest Loading & Error States — NEVER substitutes mock or zero data */}
        {activeQuery.isLoading && (
          <div className="bg-surface rounded-xl border border-border p-12 flex flex-col items-center justify-center gap-2 text-text-muted text-xs">
            <Loader2 className="w-5 h-5 animate-spin text-primary" />
            <span>Loading live financial report from PostgreSQL...</span>
          </div>
        )}

        {activeQuery.isError && !activeQuery.isLoading && (
          <NmmAlert
            severity="danger"
            title="Unable to Load Financial Report"
            action={
              <NmmButton
                variant="outline"
                size="sm"
                onClick={() => activeQuery.refetch()}
                leadingIcon={<RefreshCw className="w-3.5 h-3.5" />}
              >
                Retry
              </NmmButton>
            }
          >
            {extractApiError(
              activeQuery.error,
              'The financial reporting endpoint returned an error. No placeholder or demo values are shown.'
            )}
          </NmmAlert>
        )}

        {!activeQuery.isLoading && !activeQuery.isError && activeTab === 'daily' && dailyQuery.data && (
          <DailyClosingTab
            data={dailyQuery.data}
            scopeLabel={scopeLabel}
            canApprove={canApproveCurrentScope}
            onDateChange={setSelectedDatePkt}
            onRequestApprove={() => {
              const d = dailyQuery.data;
              setModalError(null);
              setModalState({
                isOpen: true,
                mode: 'approve',
                targetType: 'DAILY',
                periodKey: d.period.period_key,
                periodLabel: `Daily Closing — ${d.period.start_date_pkt}`,
                scopeLabel,
                blockingExceptionCount: d.exceptions.filter((e) => e.severity === 'ERROR').length,
                summary: {
                  net_sales_revenue: d.flows.net_sales_revenue,
                  gross_profit: d.flows.gross_profit,
                  net_operating_result: d.flows.net_operating_result,
                  closing_cash_and_bank:
                    d.closing_balances.cash_in_drawers + d.closing_balances.bank_and_digital_balance,
                },
              });
            }}
          />
        )}

        {!activeQuery.isLoading && !activeQuery.isError && activeTab === 'monthly' && monthlyQuery.data && (
          <MonthlyLedgerTab
            data={monthlyQuery.data}
            selectedYear={selectedYear}
            selectedMonth={selectedMonth}
            availableYears={availableYears}
            canApprove={canApproveCurrentScope}
            onYearChange={setSelectedYear}
            onMonthChange={setSelectedMonth}
            onRequestApprove={() => {
              const m = monthlyQuery.data;
              setModalError(null);
              setModalState({
                isOpen: true,
                mode: 'approve',
                targetType: 'MONTHLY',
                periodKey: m.period.period_key,
                periodLabel: `Monthly Ledger — ${FULL_MONTH_NAMES[m.month - 1]} ${m.year}`,
                scopeLabel,
                blockingExceptionCount: m.exceptions.filter((e) => e.severity === 'ERROR').length,
                summary: {
                  net_sales_revenue: m.flows.net_sales_revenue,
                  gross_profit: m.flows.gross_profit,
                  net_operating_result: m.flows.net_operating_result,
                  closing_cash_and_bank:
                    m.closing_balances.cash_in_drawers + m.closing_balances.bank_and_digital_balance,
                },
              });
            }}
          />
        )}

        {!activeQuery.isLoading && !activeQuery.isError && activeTab === 'annual' && annualQuery.data && (
          <AnnualClosingTab
            data={annualQuery.data}
            scopeLabel={scopeLabel}
            availableYears={availableYears}
            canApproveAnnual={isOrgAdmin}
            onYearChange={setSelectedYear}
            onOpenMonth={(month) => {
              setSelectedMonth(month);
              setSearchParams({ tab: 'monthly' });
            }}
            onRequestApprove={() => {
              const a = annualQuery.data;
              setModalError(null);
              setModalState({
                isOpen: true,
                mode: 'approve',
                targetType: 'ANNUAL',
                periodKey: String(a.year),
                periodLabel: `FY ${a.year} Annual Closing`,
                scopeLabel,
                blockingExceptionCount: a.exceptions.filter((e) => e.severity === 'ERROR').length,
                summary: {
                  net_sales_revenue: a.annual_flows.net_sales_revenue,
                  gross_profit: a.annual_flows.gross_profit,
                  net_operating_result: a.annual_flows.net_operating_result,
                  closing_cash_and_bank:
                    a.closing_balances.cash_in_drawers + a.closing_balances.bank_and_digital_balance,
                },
              });
            }}
          />
        )}

        {!activeQuery.isLoading && !activeQuery.isError && activeTab === 'history' && historyQuery.data && (
          <ClosingHistoryTab
            records={historyQuery.data.closings}
            typeFilter={historyTypeFilter}
            statusFilter={historyStatusFilter}
            search={historySearch}
            onTypeFilterChange={setHistoryTypeFilter}
            onStatusFilterChange={setHistoryStatusFilter}
            onSearchChange={setHistorySearch}
            canReopen={isOrgAdmin}
            onRequestReopen={(record) => {
              setModalError(null);
              setModalState({
                isOpen: true,
                mode: 'reopen',
                record,
              });
            }}
          />
        )}
      </div>

      {/* Live Approval / Reopen Modal */}
      {modalState.isOpen && (
        <ClosingApprovalPreviewModal
          isOpen={modalState.isOpen}
          mode={modalState.mode}
          periodLabel={
            modalState.mode === 'approve'
              ? modalState.periodLabel
              : `${modalState.record.period_type} — ${modalState.record.period_key}`
          }
          scopeLabel={
            modalState.mode === 'approve'
              ? modalState.scopeLabel
              : modalState.record.branch_name || 'All Branches (Consolidated)'
          }
          blockingExceptionCount={
            modalState.mode === 'approve' ? modalState.blockingExceptionCount : 0
          }
          isSubmitting={approveMutation.isPending || reopenMutation.isPending}
          errorMessage={modalError}
          summary={modalState.mode === 'approve' ? modalState.summary : undefined}
          onClose={() => {
            setModalError(null);
            setModalState({ isOpen: false });
          }}
          onConfirm={handleConfirmModal}
        />
      )}
    </div>
  );
}

export default OrganizationReportsPage;
