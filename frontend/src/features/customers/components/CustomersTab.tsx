"use client";

import React, { useState, useMemo, useEffect } from 'react';
import {
  Plus,
  Search,
  Edit,
  BookOpen,
  Users,
  DollarSign,
  Activity,
  Ban,
  CheckCircle2,
  Filter,
  ArrowUpDown,
  UserCheck,
  UserX,
  AlertTriangle,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Printer,
  Download,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { customerApi } from '@/services/customer.api';
import { useNavigate } from 'react-router-dom';
import { CustomerFormDrawer } from './modals/AddCustomerDrawer';
import { BlockCustomerModal } from './modals/DeleteCustomerModal';
import { usePrintStore } from '@/lib/printer';
import { downloadHtmlAsPdf } from '@/lib/printer/pdfExport';
import toast from 'react-hot-toast';
import { queryKeys } from '@/lib/react-query/queryKeys';
import { invalidateQueries } from '@/lib/react-query/invalidate';
import { useAuthStore } from '@/lib/auth/core/auth.store';

type StatusFilter = 'active' | 'blocked' | 'limit_full' | 'all';
type BalanceSortOption = 'name_asc' | 'top_credit' | 'lower_credit' | 'zero_balance';

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;

export const CustomersTab = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const isOrgAdmin = user?.role === 'ADMIN';

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [balanceSortOption, setBalanceSortOption] = useState<BalanceSortOption>('name_asc');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(25);

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<any>(null);
  const [actionCustomer, setActionCustomer] = useState<{ customer: any; mode: 'block' | 'unblock' } | null>(null);

  const isFiltered = searchTerm.trim() !== '' || statusFilter !== 'active' || balanceSortOption !== 'name_asc';

  const handleResetFilters = () => {
    setSearchTerm('');
    setStatusFilter('active');
    setBalanceSortOption('name_asc');
    setCurrentPage(1);
  };

  const { openPreview } = usePrintStore();
  const [isExportingPdf, setIsExportingPdf] = useState(false);

  const escapeHtml = (val: unknown): string => {
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  const buildCustomersReportHtml = () => {
    const totalReceivables = filteredCustomers.reduce((sum: number, c: any) => sum + Number(c.currentBalance ?? c.balance ?? 0), 0);
    const totalLimit = filteredCustomers.reduce((sum: number, c: any) => sum + Number(c.creditLimit || 0), 0);
    const rowsHtml = filteredCustomers.map((c: any, idx: number) => {
      const bal = Number(c.currentBalance ?? c.balance ?? 0);
      const balText = bal > 0 ? `Rs ${bal.toLocaleString()} DR` : bal < 0 ? `Rs ${Math.abs(bal).toLocaleString()} CR` : 'Rs 0';
      const statusLabel = c.isActive === false ? 'BLOCKED' : 'ACTIVE';
      return `<tr>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:center;">${idx + 1}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-weight:600;">${escapeHtml(c.name)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;color:#4b5563;">${c.address ? escapeHtml(c.address) : '—'}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;">${c.phone ? escapeHtml(c.phone) : '—'}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;">${balText}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:right;">Rs ${Number(c.creditLimit || 0).toLocaleString()}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:center;">${statusLabel}</td>
      </tr>`;
    }).join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Customers List</title></head>
      <body style="font-family:Arial,sans-serif;padding:24px;color:#111827;">
        <div style="display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #006970;padding-bottom:10px;margin-bottom:16px;">
          <div>
            <h1 style="margin:0;font-size:20px;color:#006970;">Niazi Mobile Mart — Customers Directory &amp; Balances</h1>
            <p style="margin:4px 0 0;font-size:12px;color:#6b7280;">Generated: ${escapeHtml(new Date().toLocaleString())} | Filter: ${escapeHtml(statusFilter.toUpperCase())} | Customers: ${filteredCustomers.length}</p>
          </div>
          <div style="text-align:right;font-size:12px;">
            <div><strong>Total Receivables:</strong> Rs ${totalReceivables.toLocaleString()}</div>
            <div><strong>Total Credit Limit:</strong> Rs ${totalLimit.toLocaleString()}</div>
          </div>
        </div>
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead>
            <tr style="background:#f3f4f6;text-align:left;">
              <th style="padding:8px;border-bottom:2px solid #d1d5db;text-align:center;">#</th>
              <th style="padding:8px;border-bottom:2px solid #d1d5db;">Customer Name</th>
              <th style="padding:8px;border-bottom:2px solid #d1d5db;">Address</th>
              <th style="padding:8px;border-bottom:2px solid #d1d5db;">Phone</th>
              <th style="padding:8px;border-bottom:2px solid #d1d5db;text-align:right;">Current Balance</th>
              <th style="padding:8px;border-bottom:2px solid #d1d5db;text-align:right;">Credit Limit</th>
              <th style="padding:8px;border-bottom:2px solid #d1d5db;text-align:center;">Status</th>
            </tr>
          </thead>
          <tbody>${rowsHtml || '<tr><td colspan="7" style="padding:16px;text-align:center;color:#6b7280;">No customers found.</td></tr>'}</tbody>
        </table>
      </body></html>`;
  };

  const handlePrintCustomersList = () => {
    if (filteredCustomers.length === 0) {
      toast.error('No customers to print');
      return;
    }
    const html = buildCustomersReportHtml();
    openPreview({ html, documentType: 'Generic', referenceId: 'customers-list', title: 'Customers Directory & Balances', paperSize: 'A4' });
  };

  const handleExportCustomersPdf = async () => {
    if (filteredCustomers.length === 0) {
      toast.error('No customers to export');
      return;
    }
    if (isExportingPdf) return;
    setIsExportingPdf(true);
    toast.loading('Preparing Customers PDF...', { id: 'customers-pdf' });
    try {
      const html = buildCustomersReportHtml();
      await downloadHtmlAsPdf(html, `Customers_List_${new Date().toISOString().slice(0, 10)}`);
      toast.success('Customers PDF downloaded.', { id: 'customers-pdf' });
    } catch {
      toast.error('Failed to generate Customers PDF.', { id: 'customers-pdf' });
    } finally {
      setIsExportingPdf(false);
    }
  };

  const { data: customerResponse, isLoading } = useQuery({
    queryKey: queryKeys.customers.all,
    queryFn: () => customerApi.getCustomers(1, 5000),
    staleTime: 30000,
    retry: 1,
    refetchOnWindowFocus: false,
  });

  const customers = customerResponse?.data || [];

  const counts = useMemo(() => {
    let active = 0;
    let blocked = 0;
    let limitFull = 0;

    customers.forEach((c: any) => {
      const isActive = c.is_active !== false;
      if (isActive) {
        active++;
        if (c.creditLimit > 0 && (c.currentBalance || 0) >= c.creditLimit) {
          limitFull++;
        }
      } else {
        blocked++;
      }
    });

    return { total: customers.length, active, blocked, limitFull };
  }, [customers]);

  const filteredCustomers = useMemo(() => {
    return customers
      .filter((c: any) => {
        // 1. Text Search Filter (Name, Phone, Code)
        const term = searchTerm.trim().toLowerCase();
        if (term) {
          const nameMatch = (c.name || '').toLowerCase().includes(term);
          const phoneMatch = ((c.phone || c.mobile || '') as string).includes(term);
          const codeMatch = (c.accountCode || c.id || '').toLowerCase().includes(term);
          if (!nameMatch && !phoneMatch && !codeMatch) return false;
        }

        // 2. Status Filter
        const isActive = c.is_active !== false;
        const isLimitFull = c.creditLimit > 0 && (c.currentBalance || 0) >= c.creditLimit;

        if (statusFilter === 'active' && !isActive) return false;
        if (statusFilter === 'blocked' && isActive) return false;
        if (statusFilter === 'limit_full' && (!isActive || !isLimitFull)) return false;

        // 3. Zero Balance Filter Check
        const bal = c.currentBalance || 0;
        if (balanceSortOption === 'zero_balance' && bal !== 0) {
          return false;
        }

        return true;
      })
      .sort((a: any, b: any) => {
        const balA = a.currentBalance || 0;
        const balB = b.currentBalance || 0;

        switch (balanceSortOption) {
          case 'top_credit':
            return balB - balA; // Highest credit / balance on top
          case 'lower_credit':
            return balA - balB; // Lowest balance on top
          case 'zero_balance':
          case 'name_asc':
          default:
            return (a.name || '').localeCompare(b.name || '');
        }
      });
  }, [customers, searchTerm, statusFilter, balanceSortOption]);

  const totalItems = filteredCustomers.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, totalItems);

  const paginatedCustomers = useMemo(
    () => filteredCustomers.slice(startIndex, startIndex + pageSize),
    [filteredCustomers, startIndex, pageSize]
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, statusFilter, balanceSortOption, pageSize]);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const kpis = useMemo(() => {
    return customers.reduce(
      (acc: any, c: any) => {
        acc.totalBalance += c.currentBalance || 0;
        acc.totalCreditLimit += c.creditLimit || 0;
        return acc;
      },
      { totalBalance: 0, totalCreditLimit: 0 }
    );
  }, [customers]);

  const navigateToLedger = (customerId: string) => {
    navigate(`/dashboard/shop-admin/customers/${customerId}`);
  };

  const handleEdit = (customer: any) => {
    if (!isOrgAdmin) return;
    setEditingCustomer(customer);
    setIsAddModalOpen(true);
  };

  const handleBlockPrompt = (customer: any) => {
    if (!isOrgAdmin) return;
    setActionCustomer({ customer, mode: 'block' });
  };

  const handleUnblockPrompt = (customer: any) => {
    if (!isOrgAdmin) return;
    setActionCustomer({ customer, mode: 'unblock' });
  };

  return (
    <div className="h-full flex flex-col space-y-6">
      {/* KPI Dashboard Section */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-shadow relative overflow-hidden group">
          <div className="absolute -right-4 -top-4 w-24 h-24 bg-[#006970]/5 dark:bg-[#006970]/10 rounded-full group-hover:scale-110 transition-transform duration-500" />
          <div className="flex items-center gap-4 relative">
            <div className="p-3 bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/20 dark:text-[#00B4BB] rounded-xl">
              <Users className="w-6 h-6" />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                Total Customers
              </p>
              <div className="flex items-baseline gap-2 mt-1">
                <h3 className="text-2xl font-black text-gray-900 dark:text-white">
                  {counts.active}
                </h3>
                <span className="text-xs text-gray-400 font-medium">
                  active ({counts.total} total)
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-shadow relative overflow-hidden group">
          <div className="absolute -right-4 -top-4 w-24 h-24 bg-orange-500/5 dark:bg-orange-500/10 rounded-full group-hover:scale-110 transition-transform duration-500" />
          <div className="flex items-center gap-4 relative">
            <div className="p-3 bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400 rounded-xl">
              <DollarSign className="w-6 h-6" />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                Total Balance (Receivables)
              </p>
              <h3 className="text-2xl font-black text-orange-600 dark:text-orange-400 mt-1 tabular-nums">
                Rs {kpis.totalBalance.toLocaleString()}
              </h3>
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-shadow relative overflow-hidden group">
          <div className="absolute -right-4 -top-4 w-24 h-24 bg-blue-500/5 dark:bg-blue-500/10 rounded-full group-hover:scale-110 transition-transform duration-500" />
          <div className="flex items-center gap-4 relative">
            <div className="p-3 bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400 rounded-xl">
              <Activity className="w-6 h-6" />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                Total Credit Limit
              </p>
              <h3 className="text-2xl font-black text-gray-900 dark:text-white mt-1 tabular-nums">
                Rs {kpis.totalCreditLimit.toLocaleString()}
              </h3>
            </div>
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm flex-1 flex flex-col overflow-hidden">
        
        {/* Unified Primary Toolbar */}
        <div className="p-4 border-b border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-800/20 flex flex-col lg:flex-row justify-between items-stretch lg:items-center gap-3">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 flex-1 flex-wrap">
            {/* Search Field */}
            <div className="relative flex-1 min-w-[200px] sm:max-w-xs">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Search className="h-4 w-4 text-gray-400" />
              </div>
              <input
                type="text"
                className="block w-full pl-9 pr-4 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#006970] focus:border-transparent text-sm transition-all shadow-sm"
                placeholder="Search name, phone, code..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
            </div>

            {/* Status Filter Dropdown */}
            <div className="flex items-center gap-2">
              <label className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider shrink-0 hidden sm:inline">
                Status:
              </label>
              <div className="relative">
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
                  className="appearance-none pl-3 pr-8 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-[#006970] focus:border-transparent cursor-pointer shadow-sm transition-all"
                >
                  <option value="active">Active Customers ({counts.active})</option>
                  <option value="blocked">Blocked Customers ({counts.blocked})</option>
                  <option value="limit_full">Limit Full Customers ({counts.limitFull})</option>
                  <option value="all">All Customers ({counts.total})</option>
                </select>
                <Filter className="w-3.5 h-3.5 text-gray-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* Customer Balance & Credit Sort Dropdown (Moved to Header) */}
            <div className="flex items-center gap-2">
              <label className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider shrink-0 hidden sm:inline">
                Sort:
              </label>
              <div className="relative">
                <select
                  value={balanceSortOption}
                  onChange={(e) => setBalanceSortOption(e.target.value as BalanceSortOption)}
                  className="appearance-none pl-3 pr-8 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-[#006970] focus:border-transparent cursor-pointer shadow-sm transition-all"
                >
                  <option value="name_asc">Name (A → Z)</option>
                  <option value="top_credit">Top Credit (Highest Balance First)</option>
                  <option value="lower_credit">Lower Credit (Lowest Balance First)</option>
                  <option value="zero_balance">Zero Balance (0 Balance Only)</option>
                </select>
                <ArrowUpDown className="w-3.5 h-3.5 text-gray-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* Reset Filters & Sort Button */}
            <button
              type="button"
              onClick={handleResetFilters}
              disabled={!isFiltered}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold transition-all shadow-xs ${
                isFiltered
                  ? 'bg-rose-50 hover:bg-rose-100 text-rose-600 dark:bg-rose-950/40 dark:hover:bg-rose-900/50 dark:text-rose-400 border border-rose-200 dark:border-rose-800/60 active:scale-95 cursor-pointer'
                  : 'bg-gray-100 dark:bg-gray-800/60 text-gray-400 dark:text-gray-500 border border-transparent cursor-not-allowed opacity-60'
              }`}
              title="Reset all filters and sorting to default"
            >
              <RotateCcw className={`w-3.5 h-3.5 ${isFiltered ? 'animate-none' : ''}`} />
              <span>Reset</span>
            </button>
            {/* Print Full Customers List Button */}
            <button
              type="button"
              onClick={handlePrintCustomersList}
              disabled={filteredCustomers.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 border border-gray-200 dark:border-gray-700 transition-all shadow-xs disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              title="Print full filtered customers list"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print List</span>
            </button>

            {/* Download Customers List PDF Button */}
            <button
              type="button"
              onClick={handleExportCustomersPdf}
              disabled={filteredCustomers.length === 0 || isExportingPdf}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 border border-gray-200 dark:border-gray-700 transition-all shadow-xs disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              title="Download full filtered customers list as PDF"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{isExportingPdf ? 'PDF...' : 'PDF'}</span>
            </button>
          </div>

          {/* New Customer Button */}
          <button
            onClick={() => {
              setEditingCustomer(null);
              setIsAddModalOpen(true);
            }}
            className="flex items-center justify-center gap-2 bg-linear-to-r from-[#006970] to-[#008990] hover:from-[#00585e] hover:to-[#00767c] text-white px-4 py-2 rounded-xl text-sm font-semibold transition-all shadow-md hover:shadow-lg active:scale-95 shrink-0"
          >
            <Plus className="w-4 h-4" />
            New Customer
          </button>
        </div>

        {/* Data Table */}
        <div className="flex-1 overflow-auto custom-scrollbar">
          <table className="min-w-full divide-y divide-gray-100 dark:divide-gray-800">
            <thead className="bg-gray-50/80 dark:bg-gray-800/80 sticky top-0 z-10 backdrop-blur-sm">
              <tr>
                <th scope="col" className="px-6 py-3 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                  Customer Details
                </th>
                <th scope="col" className="px-6 py-3 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                  Contact Info
                </th>
                <th scope="col" className="px-6 py-3 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                  Current Balance
                </th>
                <th scope="col" className="px-6 py-3 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                  Credit Limit
                </th>
                <th scope="col" className="px-6 py-3 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                  Status
                </th>
                <th scope="col" className="px-6 py-3 text-right text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="bg-white dark:bg-gray-900 divide-y divide-gray-50 dark:divide-gray-800/50">
              {paginatedCustomers.map((customer: any) => {
                const isActive = customer.is_active !== false;
                const isLimitFull = customer.creditLimit > 0 && (customer.currentBalance || 0) >= customer.creditLimit;

                return (
                  <tr
                    key={customer.id}
                    className={`hover:bg-[#006970]/5 dark:hover:bg-[#006970]/10 transition-colors group ${
                      !isActive ? 'opacity-70 bg-gray-50/50 dark:bg-gray-800/10' : ''
                    }`}
                  >
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex items-center">
                        <div
                          className={`shrink-0 h-10 w-10 rounded-xl flex items-center justify-center font-black text-lg shadow-sm ${
                            !isActive
                              ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400'
                              : 'bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/20 dark:text-[#00B4BB]'
                          }`}
                        >
                          {customer.name.charAt(0).toUpperCase()}
                        </div>
                        <div className="ml-4">
                          <button
                            onClick={() => navigateToLedger(customer.id)}
                            className="text-sm font-bold text-gray-900 dark:text-white hover:text-[#006970] dark:hover:text-[#00B4BB] transition-colors"
                          >
                            {customer.name}
                          </button>
                          {customer.address && (
                            <p className="text-xs text-gray-500 dark:text-gray-400 truncate max-w-[260px]" title={customer.address}>{customer.address}</p>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm text-gray-900 dark:text-white font-medium">
                        {customer.phone || customer.mobile || 'N/A'}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div
                        className={`text-sm font-black tabular-nums ${
                          customer.currentBalance > 0
                            ? 'text-orange-600 dark:text-orange-400'
                            : customer.currentBalance < 0
                            ? 'text-blue-600 dark:text-blue-400'
                            : 'text-gray-900 dark:text-gray-300'
                        }`}
                      >
                        Rs {(customer.currentBalance || 0).toLocaleString()}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm text-gray-900 dark:text-gray-300 font-medium tabular-nums">
                        Rs {(customer.creditLimit || 0).toLocaleString()}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      {!isActive ? (
                        <span className="px-2.5 py-1 inline-flex items-center gap-1 text-xs leading-4 font-black uppercase tracking-wider rounded-full shadow-xs bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-400 border border-rose-200 dark:border-rose-800/50">
                          <Ban className="w-3 h-3" />
                          Blocked
                        </span>
                      ) : isLimitFull ? (
                        <span className="px-2.5 py-1 inline-flex items-center gap-1 text-xs leading-4 font-black uppercase tracking-wider rounded-full shadow-xs bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400 border border-amber-200 dark:border-amber-800/50">
                          <AlertTriangle className="w-3 h-3" />
                          Limit Full
                        </span>
                      ) : (
                        <span className="px-2.5 py-1 inline-flex items-center gap-1 text-xs leading-4 font-black uppercase tracking-wider rounded-full shadow-xs bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/50">
                          <CheckCircle2 className="w-3 h-3" />
                          Active
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                      <div className="flex justify-end gap-1.5 opacity-90 group-hover:opacity-100 transition-opacity">
                        {isOrgAdmin && (
                          <button
                            className="p-2 text-gray-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-lg transition-all"
                            title="Edit Customer"
                            onClick={() => handleEdit(customer)}
                          >
                            <Edit className="w-4 h-4" />
                          </button>
                        )}
                        <button
                          className="p-2 text-gray-400 hover:text-[#006970] hover:bg-[#006970]/10 dark:hover:bg-[#006970]/30 rounded-lg transition-all"
                          title="View Ledger & Profile"
                          onClick={() => navigateToLedger(customer.id)}
                        >
                          <BookOpen className="w-4 h-4" />
                        </button>
                        {isOrgAdmin && (
                          isActive ? (
                            <button
                              className="p-2 text-gray-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/30 rounded-lg transition-all"
                              title="Block Customer"
                              onClick={() => handleBlockPrompt(customer)}
                            >
                              <Ban className="w-4 h-4" />
                            </button>
                          ) : (
                            <button
                              className="p-2 text-gray-400 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 rounded-lg transition-all"
                              title="Unblock / Reactivate Customer"
                              onClick={() => handleUnblockPrompt(customer)}
                            >
                              <UserCheck className="w-4 h-4" />
                            </button>
                          )
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredCustomers.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-6 py-12 text-center">
                    <div className="flex flex-col items-center justify-center text-gray-500 dark:text-gray-400">
                      <Users className="w-12 h-12 mb-3 opacity-20" />
                      <p className="text-sm font-medium">
                        {isLoading
                          ? 'Loading customers...'
                          : 'No customers found matching the selected filters.'}
                      </p>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        {!isLoading && totalItems > 0 && (
          <div className="px-4 py-3 border-t border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-800/20 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-3 text-xs text-gray-600 dark:text-gray-400">
              <span className="font-medium tabular-nums">
                Showing <span className="font-bold text-gray-900 dark:text-white">{startIndex + 1}</span>–<span className="font-bold text-gray-900 dark:text-white">{endIndex}</span> of{' '}
                <span className="font-bold text-gray-900 dark:text-white">{totalItems}</span> customers
              </span>
              <span className="text-gray-300 dark:text-gray-700">|</span>
              <div className="flex items-center gap-1.5">
                <label htmlFor="customers-page-size" className="font-medium">
                  Per page:
                </label>
                <select
                  id="customers-page-size"
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  className="px-2 py-1 border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#006970] cursor-pointer"
                >
                  {PAGE_SIZE_OPTIONS.map((size) => (
                    <option key={size} value={size}>
                      {size}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-gray-600 dark:text-gray-400 tabular-nums mr-1">
                Page <span className="font-bold text-gray-900 dark:text-white">{safePage}</span> of{' '}
                <span className="font-bold text-gray-900 dark:text-white">{totalPages}</span>
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setCurrentPage(1)}
                  disabled={safePage <= 1}
                  aria-label="First page"
                  title="First page"
                  className="p-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  <ChevronsLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={safePage <= 1}
                  aria-label="Previous page"
                  title="Previous page"
                  className="p-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safePage >= totalPages}
                  aria-label="Next page"
                  title="Next page"
                  className="p-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setCurrentPage(totalPages)}
                  disabled={safePage >= totalPages}
                  aria-label="Last page"
                  title="Last page"
                  className="p-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  <ChevronsRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <CustomerFormDrawer
        isOpen={isAddModalOpen}
        onClose={() => {
          setIsAddModalOpen(false);
          setEditingCustomer(null);
        }}
        customers={customers}
        editingCustomer={editingCustomer}
      />

      <BlockCustomerModal
        isOpen={Boolean(actionCustomer)}
        onClose={() => setActionCustomer(null)}
        customer={actionCustomer?.customer || null}
        mode={actionCustomer?.mode || 'block'}
        onSuccess={() => {
          invalidateQueries.customers(queryClient, user);
        }}
      />
    </div>
  );
};

