/**
 * Live Financial Reports & Period Closing API Client
 *
 * Connects directly to /api/v1/reports/* via the authenticated httpClient.
 * Never falls back to mock or fabricated data on failure.
 */

import { httpClient } from '@/lib/http/httpClient';
import type {
  AnnualClosingReportDto,
  ClosingRecordDetailDto,
  ClosingRecordSummary,
  DailyClosingReportDto,
  FinancialPeriodType,
  MonthlyLedgerReportDto,
} from '../types/financialReports.types';

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      qs.set(key, String(val));
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

export const financialReportsApi = {
  getDailyClosing: async (params: {
    date: string;
    branchId?: string | null;
  }): Promise<DailyClosingReportDto> => {
    const query = buildQuery({
      date: params.date,
      branch_id: params.branchId && params.branchId !== 'all' ? params.branchId : 'all',
    });
    return httpClient.get<DailyClosingReportDto>(`/api/v1/reports/daily-closing${query}`);
  },

  getMonthlyLedger: async (params: {
    year: number;
    month: number;
    branchId?: string | null;
  }): Promise<MonthlyLedgerReportDto> => {
    const query = buildQuery({
      year: params.year,
      month: params.month,
      branch_id: params.branchId && params.branchId !== 'all' ? params.branchId : 'all',
    });
    return httpClient.get<MonthlyLedgerReportDto>(`/api/v1/reports/monthly-ledger${query}`);
  },

  getAnnualSummary: async (params: {
    year: number;
    branchId?: string | null;
  }): Promise<AnnualClosingReportDto> => {
    const query = buildQuery({
      year: params.year,
      branch_id: params.branchId && params.branchId !== 'all' ? params.branchId : 'all',
    });
    return httpClient.get<AnnualClosingReportDto>(`/api/v1/reports/annual-summary${query}`);
  },

  listClosingHistory: async (params: {
    branchId?: string | null;
    periodType?: FinancialPeriodType;
    status?: 'CLOSED' | 'REOPENED';
    search?: string;
    limit?: number;
  }): Promise<{ closings: ClosingRecordSummary[] }> => {
    const query = buildQuery({
      branch_id: params.branchId && params.branchId !== 'all' ? params.branchId : 'all',
      period_type: params.periodType,
      status: params.status,
      search: params.search,
      limit: params.limit ?? 100,
    });
    return httpClient.get<{ closings: ClosingRecordSummary[] }>(`/api/v1/reports/closings/history${query}`);
  },

  getClosingDetail: async (closingId: string): Promise<ClosingRecordDetailDto> => {
    return httpClient.get<ClosingRecordDetailDto>(
      `/api/v1/reports/closings/${encodeURIComponent(closingId)}`
    );
  },

  approveClosing: async (payload: {
    period_type: FinancialPeriodType;
    period_key: string;
    branch_id?: string | null;
    notes?: string | null;
  }): Promise<ClosingRecordSummary> => {
    return httpClient.post<ClosingRecordSummary>('/api/v1/reports/closings/approve', {
      period_type: payload.period_type,
      period_key: payload.period_key,
      branch_id: payload.branch_id && payload.branch_id !== 'all' ? payload.branch_id : null,
      notes: payload.notes?.trim() || null,
    });
  },

  reopenClosing: async (payload: {
    closing_id: string;
    reason: string;
  }): Promise<ClosingRecordSummary> => {
    return httpClient.post<ClosingRecordSummary>('/api/v1/reports/closings/reopen', {
      closing_id: payload.closing_id,
      reason: payload.reason.trim(),
    });
  },
};
