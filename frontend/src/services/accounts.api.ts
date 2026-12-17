/**
 * Business Accounts API — Phase 1 (org-admin only)
 * Uses httpClient which routes through httpFetch → bearer JWT → backend.
 */

import { httpClient } from '@/lib/http/httpClient';

export type AccountType = 'JAZZCASH' | 'EASYPAISA' | 'BANK';
export type LedgerDirection = 'IN' | 'OUT';

export interface BusinessAccount {
  id: string;
  organization_id: string;
  branch_id: string | null;
  name: string;
  account_type: AccountType;
  account_holder_name: string;
  account_number: string;
  account_number_masked: string;
  iban: string | null;
  bank_name: string | null;
  opening_balance: number;
  currency: string;
  is_active: boolean;
  current_balance: number;
  created_at: string;
  updated_at: string;
}

export interface LedgerEntry {
  id: string;
  account_id: string;
  entry_type: string;
  direction: LedgerDirection;
  amount: number;
  balance_after: number;
  reference_type: string | null;
  reference_number: string | null;
  description: string | null;
  created_at: string;
}

export interface AccountStatement {
  account: BusinessAccount;
  entries: LedgerEntry[];
  total: number;
  page: number;
  page_size: number;
}

export interface CreateAccountPayload {
  name: string;
  account_type: AccountType;
  account_holder_name: string;
  account_number: string;
  iban?: string | null;
  bank_name?: string | null;
  opening_balance: number;
  opening_balance_note?: string | null;
}

export interface SelectableAccount {
  id: string;
  name: string;
  account_type: AccountType;
  account_holder_name: string;
  account_number_masked: string;
  bank_name: string | null;
  currency: string;
}

export const accountsApi = {
  async listAccounts(): Promise<BusinessAccount[]> {
    const data = await httpClient.get<{ accounts: BusinessAccount[] }>('/api/accounts');
    return data.accounts;
  },

  async listSelectableAccounts(): Promise<SelectableAccount[]> {
    const data = await httpClient.get<{ accounts: SelectableAccount[] }>('/api/accounts/selectable');
    return Array.isArray(data?.accounts) ? data.accounts : [];
  },

  async createAccount(payload: CreateAccountPayload): Promise<BusinessAccount> {
    const data = await httpClient.post<{ account: BusinessAccount }>('/api/accounts', payload);
    return data.account;
  },

  async getStatement(
    accountId: string,
    page = 1,
    pageSize = 20
  ): Promise<AccountStatement> {
    return httpClient.get<AccountStatement>(
      `/api/accounts/${encodeURIComponent(accountId)}/statement?page=${page}&page_size=${pageSize}`
    );
  },
};

export type BranchOnlinePaymentMethod = 'EASYPAISA' | 'JAZZCASH' | 'BANK_TRANSFER';
export type BranchOnlinePaymentStatus = 'PENDING' | 'RECONCILED';

export interface BranchSafeOnlinePayment {
  id: string;
  branch_id: string;
  cash_session_id: string;
  recorded_by: string;
  payment_method: BranchOnlinePaymentMethod;
  amount: number;
  reference_number: string | null;
  notes: string | null;
  status: BranchOnlinePaymentStatus;
  created_at: string;
}

export interface AdminBranchOnlinePayment extends BranchSafeOnlinePayment {
  organization_id: string;
  reconciled_by: string | null;
  reconciled_at: string | null;
  reconciled_account_id: string | null;
  reconciled_ledger_entry_id: string | null;
  updated_at: string;
}

export interface RecordBranchOnlinePaymentPayload {
  payment_method: BranchOnlinePaymentMethod;
  amount: number;
  cash_session_id?: string;
  reference_number?: string;
  notes?: string;
  idempotency_key?: string;
}

export const branchOnlinePaymentsApi = {
  async list(params?: {
    branch_id?: string;
    status?: BranchOnlinePaymentStatus;
    limit?: number;
  }): Promise<Array<BranchSafeOnlinePayment | AdminBranchOnlinePayment>> {
    const qs = new URLSearchParams();
    if (params?.branch_id) qs.set('branch_id', params.branch_id);
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    const data = await httpClient.get<{
      payments: Array<BranchSafeOnlinePayment | AdminBranchOnlinePayment>;
    }>(`/api/cash/online-payments${query}`);
    return Array.isArray(data?.payments) ? data.payments : [];
  },

  async record(payload: RecordBranchOnlinePaymentPayload): Promise<BranchSafeOnlinePayment> {
    const data = await httpClient.post<{ payment: BranchSafeOnlinePayment }>(
      '/api/cash/online-payments',
      payload
    );
    return data.payment;
  },

  async reconcile(
    paymentId: string,
    accountId: string
  ): Promise<{ payment: AdminBranchOnlinePayment; ledger_entry_id: string; balance_after: number }> {
    return httpClient.post<{
      payment: AdminBranchOnlinePayment;
      ledger_entry_id: string;
      balance_after: number;
    }>(`/api/cash/online-payments/${encodeURIComponent(paymentId)}/reconcile`, {
      account_id: accountId,
    });
  },
};
