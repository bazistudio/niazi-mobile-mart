import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock, Plus, RefreshCw, Send, AlertCircle } from 'lucide-react';
import {
  accountsApi,
  branchOnlinePaymentsApi,
  AdminBranchOnlinePayment,
  BranchOnlinePaymentMethod,
  BranchOnlinePaymentStatus,
  BusinessAccount,
} from '@/services/accounts.api';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { queryKeys } from '@/lib/react-query/queryKeys';

const METHOD_LABELS: Record<BranchOnlinePaymentMethod, string> = {
  EASYPAISA: 'EasyPaisa',
  JAZZCASH: 'JazzCash',
  BANK_TRANSFER: 'Bank Transfer',
};

const METHOD_TO_ACCOUNT_TYPE: Record<BranchOnlinePaymentMethod, 'EASYPAISA' | 'JAZZCASH' | 'BANK'> = {
  EASYPAISA: 'EASYPAISA',
  JAZZCASH: 'JAZZCASH',
  BANK_TRANSFER: 'BANK',
};

const ALLOWED_RECORD_ROLES = new Set(['ADMIN', 'SHOP_ADMIN', 'CASHIER', 'ACCOUNTANT', 'MANAGER']);

function fmtPkr(amount: number): string {
  return `PKR ${Number(amount || 0).toLocaleString('en-PK')}`;
}

interface BranchOption {
  branch_id: string;
  branch_name: string;
}

interface BranchOnlinePaymentsPanelProps {
  mode: 'branch' | 'admin';
  branchId?: string | null;
  branchName?: string | null;
  cashSessionId?: string | null;
  sessionIsOpen?: boolean;
  branches?: BranchOption[];
}

export const BranchOnlinePaymentsPanel: React.FC<BranchOnlinePaymentsPanelProps> = ({
  mode,
  branchId,
  branchName,
  cashSessionId,
  sessionIsOpen = false,
  branches = [],
}) => {
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const roleUpper = String(user?.role || '').toUpperCase();
  const isOrgAdmin = roleUpper === 'ADMIN';
  const canRecord = ALLOWED_RECORD_ROLES.has(roleUpper);
  const orgScopeKey = user?.id || 'anon';

  // Branch record form state
  const [showForm, setShowForm] = useState(false);
  const [method, setMethod] = useState<BranchOnlinePaymentMethod>('EASYPAISA');
  const [amountInput, setAmountInput] = useState('');
  const [referenceInput, setReferenceInput] = useState('');
  const [notesInput, setNotesInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Admin filter & reconcile state
  const [selectedBranchFilter, setSelectedBranchFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<BranchOnlinePaymentStatus | ''>('');
  const [reconcilingPaymentId, setReconcilingPaymentId] = useState<string | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [reconcileError, setReconcileError] = useState<string | null>(null);

  const effectiveMode: 'branch' | 'admin' = mode === 'admin' && isOrgAdmin ? 'admin' : 'branch';

  const {
    data: payments = [],
    isLoading,
    isError,
    error,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: [
      'cash',
      'online-payments',
      effectiveMode,
      orgScopeKey,
      effectiveMode === 'admin' ? selectedBranchFilter || 'all' : branchId || 'none',
      statusFilter || 'all',
    ],
    queryFn: () =>
      branchOnlinePaymentsApi.list({
        branch_id: effectiveMode === 'admin' ? selectedBranchFilter || undefined : undefined,
        status: statusFilter || undefined,
      }),
    enabled: effectiveMode === 'admin' ? isOrgAdmin : Boolean(branchId),
    staleTime: 30_000,
  });

  // Only fetch organization business accounts in ADMIN mode
  const { data: adminAccounts = [] } = useQuery<BusinessAccount[]>({
    queryKey: queryKeys.accounts.all,
    queryFn: () => accountsApi.listAccounts(),
    enabled: effectiveMode === 'admin' && isOrgAdmin,
    staleTime: 60_000,
  });

  const branchNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of branches) {
      map.set(b.branch_id, b.branch_name);
    }
    return map;
  }, [branches]);

  const recordMutation = useMutation({
    mutationFn: () => {
      const parsedAmount = Number(amountInput);
      if (!Number.isInteger(parsedAmount) || parsedAmount <= 0) {
        throw new Error('Amount must be a positive whole PKR number.');
      }
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `bop-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      return branchOnlinePaymentsApi.record({
        payment_method: method,
        amount: parsedAmount,
        cash_session_id: cashSessionId || undefined,
        reference_number: referenceInput.trim() || undefined,
        notes: notesInput.trim() || undefined,
        idempotency_key: idempotencyKey,
      });
    },
    onSuccess: () => {
      setAmountInput('');
      setReferenceInput('');
      setNotesInput('');
      setFormError(null);
      setShowForm(false);
      queryClient.invalidateQueries({ queryKey: ['cash', 'online-payments'] });
    },
    onError: (err: unknown) => {
      setFormError(err instanceof Error ? err.message : 'Failed to record online payment.');
    },
  });

  const reconcileMutation = useMutation({
    mutationFn: ({ paymentId, accountId }: { paymentId: string; accountId: string }) =>
      branchOnlinePaymentsApi.reconcile(paymentId, accountId),
    onSuccess: () => {
      setReconcilingPaymentId(null);
      setSelectedAccountId('');
      setReconcileError(null);
      queryClient.invalidateQueries({ queryKey: ['cash', 'online-payments'] });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
    },
    onError: (err: unknown) => {
      setReconcileError(err instanceof Error ? err.message : 'Failed to reconcile payment.');
    },
  });

  const totalPending = useMemo(
    () => payments.filter((p) => p.status === 'PENDING').reduce((sum, p) => sum + Number(p.amount), 0),
    [payments]
  );

  return (
    <div className="flex flex-col gap-3 w-full rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Send className="w-4 h-4 text-blue-600 dark:text-blue-400" />
          <span className="text-xs font-bold uppercase tracking-wider text-neutral-600 dark:text-neutral-300">
            {effectiveMode === 'admin'
              ? 'All-Branch Online Payments & Reconciliation'
              : `Branch Online Payments${branchName ? ` — ${branchName}` : ''}`}
          </span>
          {isFetching && !isLoading && <RefreshCw className="w-3 h-3 text-neutral-400 animate-spin" />}
        </div>

        <div className="flex items-center gap-2">
          {effectiveMode === 'admin' && (
            <>
              <select
                value={selectedBranchFilter}
                onChange={(e) => setSelectedBranchFilter(e.target.value)}
                className="text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-2 py-1 text-neutral-700 dark:text-neutral-200"
              >
                <option value="">All Branches</option>
                {branches.map((b) => (
                  <option key={b.branch_id} value={b.branch_id}>
                    {b.branch_name}
                  </option>
                ))}
              </select>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as BranchOnlinePaymentStatus | '')}
                className="text-xs rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-2 py-1 text-neutral-700 dark:text-neutral-200"
              >
                <option value="">All Statuses</option>
                <option value="PENDING">Pending</option>
                <option value="RECONCILED">Reconciled</option>
              </select>
            </>
          )}

          {effectiveMode === 'branch' && canRecord && (
            <button
              type="button"
              disabled={!sessionIsOpen}
              onClick={() => {
                setFormError(null);
                setShowForm((prev) => !prev);
              }}
              className="flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
              title={sessionIsOpen ? 'Record online payment' : 'Open a cash session first'}
            >
              <Plus className="w-3.5 h-3.5" />
              Record Online Payment
            </button>
          )}
        </div>
      </div>

      {/* Record form (Branch mode, authorized recording roles only) */}
      {effectiveMode === 'branch' && canRecord && showForm && (
        <div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-950/20 p-3 flex flex-col gap-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <select
              value={method}
              onChange={(e) => setMethod(e.target.value as BranchOnlinePaymentMethod)}
              className="text-xs rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-2.5 py-2"
            >
              <option value="EASYPAISA">EasyPaisa</option>
              <option value="JAZZCASH">JazzCash</option>
              <option value="BANK_TRANSFER">Bank Transfer</option>
            </select>
            <input
              type="number"
              min={1}
              step={1}
              placeholder="Amount (PKR)"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              className="text-xs rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-2.5 py-2"
            />
            <input
              type="text"
              placeholder="Reference / TID (optional)"
              value={referenceInput}
              onChange={(e) => setReferenceInput(e.target.value)}
              className="text-xs rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-2.5 py-2"
            />
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              placeholder="Notes (optional)"
              value={notesInput}
              onChange={(e) => setNotesInput(e.target.value)}
              className="flex-1 text-xs rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-2.5 py-2"
            />
            <button
              type="button"
              disabled={recordMutation.isPending}
              onClick={() => {
                setFormError(null);
                recordMutation.mutate();
              }}
              className="px-3 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              {recordMutation.isPending ? 'Saving...' : 'Save Payment'}
            </button>
          </div>
          {formError && (
            <p className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1">
              <AlertCircle className="w-3.5 h-3.5" /> {formError}
            </p>
          )}
        </div>
      )}

      {/* Pending summary pill */}
      <div className="flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400 px-1">
        <span>{payments.length} recorded transaction(s)</span>
        <span>
          Pending total: <strong className="text-amber-600 dark:text-amber-400">{fmtPkr(totalPending)}</strong>
        </span>
      </div>

      {reconcileError && (
        <div className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg px-3 py-2">
          {reconcileError}
        </div>
      )}

      {isLoading ? (
        <p className="text-xs text-neutral-400 py-3 text-center">Loading online payments...</p>
      ) : isError ? (
        <div className="flex items-center justify-between text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
          <span>{error instanceof Error ? error.message : 'Failed to load online payments.'}</span>
          <button type="button" onClick={() => refetch()} className="underline cursor-pointer">
            Retry
          </button>
        </div>
      ) : payments.length === 0 ? (
        <p className="text-xs text-neutral-400 py-3 text-center">
          No online payments recorded for this view yet.
        </p>
      ) : (
        <div className="overflow-x-auto max-h-60 overflow-y-auto">
          <table className="w-full text-xs text-left">
            <thead className="text-[11px] uppercase text-neutral-400 border-b border-neutral-100 dark:border-neutral-800">
              <tr>
                {effectiveMode === 'admin' && <th className="py-1.5 pr-2">Branch</th>}
                <th className="py-1.5 pr-2">Method</th>
                <th className="py-1.5 pr-2">Amount</th>
                <th className="py-1.5 pr-2">Reference</th>
                <th className="py-1.5 pr-2">Status</th>
                {effectiveMode === 'admin' && <th className="py-1.5 text-right">Reconcile</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {payments.map((p) => {
                const adminP = p as AdminBranchOnlinePayment;
                const compatibleAccounts = adminAccounts.filter(
                  (a) => a.is_active && a.account_type === METHOD_TO_ACCOUNT_TYPE[p.payment_method]
                );
                const isReconcilingThis = reconcilingPaymentId === p.id;

                return (
                  <tr key={p.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/40">
                    {effectiveMode === 'admin' && (
                      <td className="py-2 pr-2 font-medium text-neutral-700 dark:text-neutral-200">
                        {branchNameMap.get(p.branch_id) || p.branch_id}
                      </td>
                    )}
                    <td className="py-2 pr-2 font-semibold text-neutral-800 dark:text-neutral-100">
                      {METHOD_LABELS[p.payment_method] || p.payment_method}
                    </td>
                    <td className="py-2 pr-2 font-bold tabular-nums text-neutral-900 dark:text-white">
                      {fmtPkr(p.amount)}
                    </td>
                    <td className="py-2 pr-2 text-neutral-500 dark:text-neutral-400">
                      {p.reference_number || '—'}
                    </td>
                    <td className="py-2 pr-2">
                      {p.status === 'RECONCILED' ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                          <CheckCircle2 className="w-3 h-3" /> Reconciled
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                          <Clock className="w-3 h-3" /> Pending
                        </span>
                      )}
                    </td>
                    {effectiveMode === 'admin' && (
                      <td className="py-2 text-right">
                        {adminP.status === 'RECONCILED' ? (
                          <span className="text-[11px] text-neutral-400">Verified</span>
                        ) : isReconcilingThis ? (
                          <div className="inline-flex items-center gap-1.5">
                            <select
                              value={selectedAccountId}
                              onChange={(e) => setSelectedAccountId(e.target.value)}
                              className="text-[11px] rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-800 px-1.5 py-1"
                            >
                              <option value="">Select Account</option>
                              {compatibleAccounts.map((a) => (
                                <option key={a.id} value={a.id}>
                                  {a.name} ({a.account_number_masked})
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={!selectedAccountId || reconcileMutation.isPending}
                              onClick={() => {
                                setReconcileError(null);
                                reconcileMutation.mutate({
                                  paymentId: p.id,
                                  accountId: selectedAccountId,
                                });
                              }}
                              className="px-2 py-1 text-[11px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded cursor-pointer"
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setReconcilingPaymentId(null);
                                setSelectedAccountId('');
                              }}
                              className="px-1.5 py-1 text-[11px] text-neutral-500 hover:text-neutral-800 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setReconcileError(null);
                              setReconcilingPaymentId(p.id);
                              setSelectedAccountId(compatibleAccounts[0]?.id || '');
                            }}
                            className="px-2.5 py-1 text-[11px] font-semibold text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/40 cursor-pointer"
                          >
                            Reconcile
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
