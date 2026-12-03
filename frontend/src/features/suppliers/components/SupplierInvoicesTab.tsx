"use client";

import React, { useState, useMemo } from 'react';
import { Search, Receipt, Plus, FileText, Pencil, PackageCheck, Send } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { httpClient } from '@/lib/http/httpClient';
import {
  loadLocalSupplierInvoices,
  SupplierPurchaseInvoiceRecord,
} from './modals/CreatePurchaseInvoiceModal';

interface SupplierInvoicesTabProps {
  suppliers: any[];
  onCreateNewInvoice: () => void;
  onEditInvoice: (invoice: SupplierPurchaseInvoiceRecord) => void;
}

export const SupplierInvoicesTab: React.FC<SupplierInvoicesTabProps> = ({
  suppliers,
  onCreateNewInvoice,
  onEditInvoice,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [stageFilter, setStageFilter] = useState<'ALL' | 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY'>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'PAID' | 'PARTIAL' | 'PENDING'>('ALL');

  const { data: invoicesResponse, isLoading } = useQuery({
    queryKey: ['supplier-purchase-invoices'],
    queryFn: async () => {
      const localDrafts = loadLocalSupplierInvoices();
      try {
        const res = await httpClient.get<any>('/api/v1/purchases');
        const remote: any[] = Array.isArray(res) ? res : res?.data || [];
        const byId = new Map<string, any>();
        localDrafts.forEach((d) => byId.set(d.id, d));
        remote.forEach((r) => byId.set(r.id, r));
        return Array.from(byId.values());
      } catch {
        return localDrafts;
      }
    },
    staleTime: 10000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const invoices: any[] = Array.isArray(invoicesResponse) ? invoicesResponse : [];

  const supplierNameById = useMemo(() => {
    const map = new Map<string, string>();
    suppliers.forEach((s: any) => map.set(s.id, s.name));
    return map;
  }, [suppliers]);

  const counts = useMemo(() => {
    let demand = 0;
    let received = 0;
    invoices.forEach((inv: any) => {
      const st = inv.invoice_stage || 'RECEIVED_INVENTORY';
      if (st === 'DEMAND_DRAFT') demand += 1;
      else received += 1;
    });
    return { all: invoices.length, demand, received };
  }, [invoices]);

  const filteredInvoices = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return invoices.filter((inv: any) => {
      const stage = inv.invoice_stage || 'RECEIVED_INVENTORY';
      if (stageFilter !== 'ALL' && stage !== stageFilter) return false;

      const supName = (inv.supplier_name || supplierNameById.get(inv.supplier_id) || '').toLowerCase();
      const invNo = (inv.supplier_invoice_number || inv.purchase_number || inv.invoice_number || '').toLowerCase();
      const matchesSearch = !q || supName.includes(q) || invNo.includes(q);
      if (!matchesSearch) return false;

      if (statusFilter === 'ALL') return true;
      const total = Number(inv.total_amount ?? inv.total ?? 0);
      const paid = Number(inv.paid_amount ?? inv.paid ?? 0);
      const computedStatus = paid >= total && total > 0 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'PENDING';
      return computedStatus === statusFilter;
    });
  }, [invoices, searchTerm, stageFilter, statusFilter, supplierNameById]);

  return (
    <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm flex-1 flex flex-col overflow-hidden">
      {/* Stage Filter Pills + Search Toolbar */}
      <div className="p-4 border-b border-gray-100 dark:border-gray-800 flex flex-col gap-3 bg-gray-50/50 dark:bg-gray-800/20">
        {/* Top row: Demand vs Received Filter Pills */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setStageFilter('ALL')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                stageFilter === 'ALL'
                  ? 'bg-[#006970] text-white shadow-xs'
                  : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700'
              }`}
            >
              All Invoices ({counts.all})
            </button>
            <button
              type="button"
              onClick={() => setStageFilter('DEMAND_DRAFT')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                stageFilter === 'DEMAND_DRAFT'
                  ? 'bg-amber-500 text-white shadow-xs'
                  : 'bg-white dark:bg-gray-800 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 hover:bg-amber-50 dark:hover:bg-amber-950/30'
              }`}
            >
              <Send className="w-3.5 h-3.5" />
              Demand Invoices ({counts.demand})
            </button>
            <button
              type="button"
              onClick={() => setStageFilter('RECEIVED_INVENTORY')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                stageFilter === 'RECEIVED_INVENTORY'
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'bg-white dark:bg-gray-800 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
              }`}
            >
              <PackageCheck className="w-3.5 h-3.5" />
              Received &amp; In Inventory ({counts.received})
            </button>
          </div>

          <button
            type="button"
            onClick={onCreateNewInvoice}
            className="flex items-center justify-center gap-1.5 bg-linear-to-r from-[#006970] to-[#008990] hover:from-[#00585e] hover:to-[#00767c] text-white px-4 py-2 rounded-xl text-xs font-bold transition-all shadow-md active:scale-95"
          >
            <Plus className="w-4 h-4" />
            New Purchase Invoice
          </button>
        </div>

        {/* Second row: Search + Payment Status Filter */}
        <div className="flex flex-col sm:flex-row items-center gap-2.5">
          <div className="relative w-full sm:w-80">
            <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search by invoice # or supplier..."
              className="block w-full pl-9 pr-3 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#006970] text-xs shadow-2xs"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            className="w-full sm:w-auto px-3 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#006970]"
          >
            <option value="ALL">All Payment Statuses</option>
            <option value="PAID">Paid</option>
            <option value="PARTIAL">Partial</option>
            <option value="PENDING">Pending Payable</option>
          </select>
        </div>
      </div>

      {/* Invoices Table */}
      <div className="flex-1 overflow-auto custom-scrollbar">
        <table className="min-w-full divide-y divide-gray-100 dark:divide-gray-800">
          <thead className="bg-gray-50/80 dark:bg-gray-800/80 sticky top-0 z-10 backdrop-blur-sm">
            <tr>
              <th className="px-4 py-3 text-left text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Date</th>
              <th className="px-4 py-3 text-left text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Invoice #</th>
              <th className="px-4 py-3 text-left text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Stage</th>
              <th className="px-4 py-3 text-left text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Supplier</th>
              <th className="px-4 py-3 text-center text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Items</th>
              <th className="px-4 py-3 text-right text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Total</th>
              <th className="px-4 py-3 text-right text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Paid</th>
              <th className="px-4 py-3 text-right text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Pending</th>
              <th className="px-4 py-3 text-right text-[11px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Actions</th>
            </tr>
          </thead>
          <tbody className="bg-white dark:bg-gray-900 divide-y divide-gray-50 dark:divide-gray-800/50">
            {filteredInvoices.map((inv: any) => {
              const stage = inv.invoice_stage || 'RECEIVED_INVENTORY';
              const isDemand = stage === 'DEMAND_DRAFT';
              const total = Number(inv.total_amount ?? inv.total ?? 0);
              const paid = Number(inv.paid_amount ?? inv.paid ?? 0);
              const pending = Math.max(0, total - paid);
              const itemCount = Array.isArray(inv.items) ? inv.items.length : Number(inv.item_count ?? 0);
              const supName = inv.supplier_name || supplierNameById.get(inv.supplier_id) || 'Unknown Supplier';

              return (
                <tr key={inv.id} className="hover:bg-[#006970]/5 dark:hover:bg-[#006970]/10 transition-colors">
                  <td className="px-4 py-3.5 text-xs text-gray-600 dark:text-gray-300 whitespace-nowrap">
                    {inv.invoice_date || inv.created_at?.slice(0, 10) || '—'}
                  </td>
                  <td className="px-4 py-3.5 text-xs font-bold text-gray-900 dark:text-white whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5 text-[#006970] dark:text-[#00B4BB]" />
                      {inv.supplier_invoice_number || inv.purchase_number || inv.invoice_number || '—'}
                    </span>
                  </td>
                  <td className="px-4 py-3.5 whitespace-nowrap">
                    {isDemand ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                        <Send className="w-3 h-3" />
                        Demand Draft
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                        <PackageCheck className="w-3 h-3" />
                        In Inventory
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3.5 text-xs font-semibold text-gray-900 dark:text-white whitespace-nowrap">
                    {supName}
                  </td>
                  <td className="px-4 py-3.5 text-xs font-bold text-center text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">
                    {itemCount}
                  </td>
                  <td className="px-4 py-3.5 text-xs font-bold text-right text-gray-900 dark:text-white tabular-nums whitespace-nowrap">
                    Rs {total.toLocaleString()}
                  </td>
                  <td className="px-4 py-3.5 text-xs font-semibold text-right text-emerald-600 dark:text-emerald-400 tabular-nums whitespace-nowrap">
                    Rs {paid.toLocaleString()}
                  </td>
                  <td className="px-4 py-3.5 text-xs font-black text-right text-orange-600 dark:text-orange-400 tabular-nums whitespace-nowrap">
                    Rs {pending.toLocaleString()}
                  </td>
                  <td className="px-4 py-3.5 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onEditInvoice(inv)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                        isDemand
                          ? 'bg-amber-500 hover:bg-amber-600 text-white shadow-xs'
                          : 'bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200'
                      }`}
                      title={
                        isDemand
                          ? 'Re-open demand invoice to adjust received quantities & add stock to inventory'
                          : 'Open invoice details'
                      }
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      {isDemand ? 'Edit & Receive' : 'View / Edit'}
                    </button>
                  </td>
                </tr>
              );
            })}
            {filteredInvoices.length === 0 && (
              <tr>
                <td colSpan={9} className="px-6 py-16 text-center">
                  <div className="flex flex-col items-center justify-center text-gray-500 dark:text-gray-400">
                    <Receipt className="w-12 h-12 mb-3 opacity-20" />
                    <p className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                      {isLoading ? 'Loading purchase invoices...' : 'No supplier purchase invoices found'}
                    </p>
                    <p className="text-xs text-gray-400 mt-1">
                      Create a Demand Draft to send to your supplier, then re-open it here when the parcel arrives to add received stock to inventory.
                    </p>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
