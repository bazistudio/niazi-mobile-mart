import { DBCustomer } from '@/types/db.types';
import { tauriClient, CustomerSummaryDto, Customer } from '@/lib/tauri/tauriClient';

function mapSummaryToDBCustomer(c: CustomerSummaryDto): DBCustomer {
  return {
    id: c.id,
    _id: c.id,
    accountCode: c.customer_code,
    name: c.name,
    mobile: c.phone,
    phone: c.phone,
    email: c.email ?? undefined,
    address: c.address ?? undefined,
    notes: c.notes ?? undefined,
    currentBalance: c.outstanding_balance,
    creditLimit: c.credit_limit,
    is_active: c.is_active ?? true,
    availableCredit: c.available_credit,
    creditLimitReached: c.credit_limit_reached,
    posEligibility: c.pos_eligibility,
    createdAt: new Date(c.created_at).getTime(),
  } as DBCustomer;
}

function mapCustomerToDBCustomer(c: Customer, balance = 0): DBCustomer {
  return {
    id: c.id,
    _id: c.id,
    accountCode: c.customer_code,
    name: c.name,
    mobile: c.phone,
    phone: c.phone,
    email: c.email ?? undefined,
    address: c.address ?? undefined,
    notes: c.notes ?? undefined,
    currentBalance: balance,
    creditLimit: c.credit_limit,
    is_active: c.is_active ?? true,
    createdAt: new Date(c.created_at).getTime(),
  } as DBCustomer;
}

export const customerApi = {
  getCustomers: async (page = 1, limit = 100): Promise<{
    success: boolean;
    data: DBCustomer[];
    pagination: { page: number; limit: number; total: number; pages: number };
  }> => {
    try {
      const summaries = await tauriClient.customerList({
        limit,
        offset: (page - 1) * limit,
      });
      const data = summaries.map(mapSummaryToDBCustomer);
      return {
        success: true,
        data,
        pagination: {
          page,
          limit,
          total: data.length,
          pages: Math.ceil(data.length / limit) || 1,
        },
      };
    } catch (err: any) {
      console.error('Failed to get customers via Tauri IPC:', err);
      return {
        success: false,
        data: [],
        pagination: { page: 1, limit, total: 0, pages: 1 },
      };
    }
  },

  searchCustomers: async (
    keyword: string,
    options?: { includeInactive?: boolean }
  ): Promise<{
    success: boolean;
    data: DBCustomer[];
  }> => {
    try {
      if (!keyword || !keyword.trim()) {
        const all = await tauriClient.customerList({
          limit: 50,
          is_active: options?.includeInactive ? null : undefined,
        });
        return {
          success: true,
          data: all.map(mapSummaryToDBCustomer),
        };
      }
      const results = await tauriClient.customerSearch(keyword.trim(), options);
      return {
        success: true,
        data: results.map(mapSummaryToDBCustomer),
      };
    } catch (err: any) {
      console.error('Failed to search customers via Tauri IPC:', err);
      return {
        success: false,
        data: [],
      };
    }
  },

  addCustomer: async (customerData: Partial<DBCustomer>): Promise<{
    success: boolean;
    data: DBCustomer;
    message: string;
  }> => {
    try {
      const created = await tauriClient.customerCreate({
        name: customerData.name || 'Unnamed Customer',
        phone: customerData.phone || customerData.mobile || '',
        alternate_phone: (customerData as any).alternate_phone || null,
        email: (customerData as any).email || null,
        address: (customerData as any).address || null,
        notes: (customerData as any).notes || null,
        credit_limit: customerData.creditLimit ?? 0,
      });
      return {
        success: true,
        data: mapCustomerToDBCustomer(created, 0),
        message: 'Customer created successfully',
      };
    } catch (err: any) {
      console.error('Failed to add customer via Tauri IPC:', err);
      throw new Error(err?.toString() || 'Failed to add customer');
    }
  },

  updateCustomer: async (id: string, customerData: Partial<DBCustomer>): Promise<{
    success: boolean;
    data: DBCustomer;
    message: string;
  }> => {
    try {
      const updated = await tauriClient.customerUpdate(id, {
        name: customerData.name,
        phone: customerData.phone || customerData.mobile,
        alternate_phone: (customerData as any).alternate_phone,
        email: (customerData as any).email,
        address: (customerData as any).address,
        notes: (customerData as any).notes,
        credit_limit: customerData.creditLimit,
        is_active: (customerData as any).is_active,
      });
      const balance = await tauriClient.customerGetBalance(id).catch(() => 0);
      return {
        success: true,
        data: mapCustomerToDBCustomer(updated, balance),
        message: 'Customer updated successfully',
      };
    } catch (err: any) {
      console.error('Failed to update customer via Tauri IPC:', err);
      throw new Error(err?.toString() || 'Failed to update customer');
    }
  },

  deleteCustomer: async (id: string, credential?: { admin_password?: string; admin_pin?: string }): Promise<{
    success: boolean;
    message: string;
  }> => {
    try {
      // Safe deactivation with ADMIN credential gate (password or PIN)
      await tauriClient.customerDeactivate(id, credential);
      return {
        success: true,
        message: 'Customer deactivated successfully',
      };
    } catch (err: any) {
      console.error('Failed to deactivate customer:', err);
      throw new Error(err?.response?.data?.message || err?.message || err?.toString() || 'Failed to deactivate customer');
    }
  },

  blockCustomer: async (
    id: string,
    credential: { admin_password?: string; admin_pin?: string },
    reason?: string | null
  ): Promise<{
    success: boolean;
    changed: boolean;
    message: string;
  }> => {
    if (!credential || (!credential.admin_password?.trim() && !credential.admin_pin?.trim())) {
      throw new Error('Administrator password or PIN is required to block a customer');
    }
    try {
      const res = await tauriClient.customerBlock(id, credential, reason);
      return {
        success: res.success,
        changed: res.changed,
        message: res.message || 'Customer blocked successfully',
      };
    } catch (err: any) {
      console.error('Failed to block customer:', err);
      throw new Error(err?.response?.data?.message || err?.message || err?.toString() || 'Failed to block customer');
    }
  },

  unblockCustomer: async (
    id: string,
    credential: { admin_password?: string; admin_pin?: string },
    reason?: string | null
  ): Promise<{
    success: boolean;
    changed: boolean;
    message: string;
  }> => {
    if (!credential || (!credential.admin_password?.trim() && !credential.admin_pin?.trim())) {
      throw new Error('Administrator password or PIN is required to unblock a customer');
    }
    try {
      const res = await tauriClient.customerUnblock(id, credential, reason);
      return {
        success: res.success,
        changed: res.changed,
        message: res.message || 'Customer unblocked and reactivated successfully',
      };
    } catch (err: any) {
      console.error('Failed to unblock customer:', err);
      throw new Error(err?.response?.data?.message || err?.message || err?.toString() || 'Failed to unblock customer');
    }
  },

  getCustomerDetail: async (id: string): Promise<{
    success: boolean;
    data: {
      customer: DBCustomer;
      stats: {
        totalSales: number;
        outstanding: number;
        invoiceCount: number;
        lastTransactionDate: string | null;
        ledgerEntryCount: number;
        recentInvoices: any[];
      };
    };
  }> => {
    try {
      const detail = await tauriClient.customerGetDetail(id);
      return {
        success: true,
        data: {
          customer: mapCustomerToDBCustomer(detail.customer, detail.outstanding_balance),
          stats: {
            totalSales: detail.total_sales_amount,
            outstanding: detail.outstanding_balance,
            invoiceCount: detail.total_sales_count,
            lastTransactionDate: detail.last_transaction_date,
            ledgerEntryCount: detail.ledger_entry_count ?? 0,
            recentInvoices: [],
          },
        },
      };
    } catch (err: any) {
      console.error('Failed to get customer detail via Tauri IPC:', err);
      throw new Error(err?.toString() || 'Failed to get customer detail');
    }
  },

  getRecoveryList: async (): Promise<DBCustomer[]> => {
    const rows = await tauriClient.customerRecoveryList();
    return rows.map((r) => ({
      id: r.id,
      _id: r.id,
      accountCode: r.customer_code,
      name: r.name,
      mobile: r.phone,
      phone: r.phone,
      address: r.address ?? undefined,
      currentBalance: r.outstanding_balance,
      creditLimit: 0,
      is_active: r.is_active ?? true,
      createdAt: new Date(r.marked_at).getTime(),
    } as DBCustomer));
  },

  markForRecovery: async (customerId: string) => {
    return await tauriClient.customerRecoveryMark(customerId);
  },

  unmarkFromRecovery: async (customerId: string) => {
    return await tauriClient.customerRecoveryUnmark(customerId);
  },

  recordBatchRecoveryPayments: async (payload: {
    idempotency_key: string;
    payment_method: string;
    branch_id?: string;
    account_id?: string | null;
    notes?: string | null;
    items: Array<{ customer_id: string; amount: number }>;
  }) => {
    return await tauriClient.customerRecoveryBatchPayments(payload);
  },
};
