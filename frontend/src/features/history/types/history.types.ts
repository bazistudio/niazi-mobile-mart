export type HistoryItem = {
  id: string;
  type: "sale" | "voucher" | "purchase" | "payment" | "expense" | "import" | "stock_adjustment" | "return";
  referenceId: string;

  party: {
    id: string;
    name: string;
    type: "customer" | "supplier" | null;
  };

  amount: number;
  status: "paid" | "pending" | "partial";

  source: "pos" | "manual" | "import" | "whatsapp";

  createdAt: string;
  createdBy?: {
    id: string;
    name: string;
  };
  productSummary?: string | null;
  productCount?: number;
  previousBalance?: number;
  currentBalance?: number;
  paymentMethod?: string;
};

export type HistoryUserCount = {
  userId: string;
  userName: string;
  salesCount: number;
  vouchersCount: number;
  returnsCount: number;
  purchasesCount: number;
  paymentsCount: number;
  expensesCount: number;
  totalCount: number;
};

export type HistoryStats = {
  totalSales: number;
  totalInvoices: number;
  totalPurchases?: number;
  totalExpenses: number;
  netRevenue: number;
  pendingPayments: number;
};

export type HistoryFilterParams = {
  page: number;
  limit: number;
  type?: string;
  startDate?: string;
  endDate?: string;
  status?: string;
  search?: string;
  /** Branch UUID when an org-admin has selected a specific branch; null / undefined = org-wide. */
  branch_id?: string | null;
};

export type LedgerTraceItem = {
  id: string;
  step: "Invoice Created" | "Stock Movement" | "Ledger Entry" | "Payment";
  description: string;
  timestamp: string;
  amount?: number;
  status?: string;
};
