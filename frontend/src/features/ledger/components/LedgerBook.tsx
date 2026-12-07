import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { useLedger } from '../hooks/useLedger';
import {
  Download, FileText, ArrowDownRight, ArrowUpRight,
  Printer, ChevronDown, ChevronUp, CreditCard, TrendingUp,
  TrendingDown, AlertCircle, Receipt
} from 'lucide-react';
import { format } from 'date-fns';
import { usePrintStore } from '@/lib/printer';
import { usePrinterStore } from '@/features/settings/printer/store/printer.store';
import { printFormatter } from '@/features/settings/printer/utils/printFormatter';
import { downloadHtmlAsPdf } from '@/lib/printer/pdfExport';
import { SelectedParty } from '../hooks/useLedger';
import { InvoicePreviewModal } from '@/features/history/components/InvoicePreviewModal';
import { HistoryItem } from '@/features/history/types/history.types';
import { Eye } from 'lucide-react';
import { ReceivePaymentModal } from '@/features/customers/components/ledger/ReceivePaymentModal';
import { MakeSupplierPaymentModal } from '@/features/suppliers/components/modals/MakeSupplierPaymentModal';
import { salesApi } from '@/services/sales.api';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const highlightText = (text: string | undefined, query: string) => {
  if (!text || !query) return text;
  const parts = text.split(new RegExp(`(${query})`, 'gi'));
  return parts.map((part, i) =>
    part.toLowerCase() === query.toLowerCase()
      ? <span key={i} className="bg-yellow-200 text-black px-0.5 rounded">{part}</span>
      : part
  );
};

const formatRs = (n: number) => `Rs ${Math.abs(n).toLocaleString()}`;

// ─── Sub-components ───────────────────────────────────────────────────────────

interface SummaryTileProps {
  label: string;
  value: string;
  sub?: string;
  colorClass?: string;
}
const SummaryTile: React.FC<SummaryTileProps> = ({ label, value, sub, colorClass = 'text-gray-900 dark:text-white' }) => (
  <div className="bg-gray-50 dark:bg-gray-900/60 p-4 rounded-xl border border-gray-100 dark:border-gray-700 min-w-[150px] flex-1">
    <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">{label}</p>
    <p className={`text-2xl font-black leading-tight ${colorClass}`}>{value}</p>
    {sub && <p className="text-[10px] font-semibold text-gray-400 mt-0.5">{sub}</p>}
  </div>
);

// ─── Entry type badge ─────────────────────────────────────────────────────────
const EntryTypeBadge: React.FC<{ entryType: string }> = ({ entryType }) => {
  const map: Record<string, { label: string; cls: string }> = {
    SALE:            { label: 'Sale',            cls: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300' },
    PAYMENT:         { label: 'Payment',         cls: 'bg-green-100  text-green-700  dark:bg-green-900/30  dark:text-green-300'  },
    PURCHASE:        { label: 'Purchase',        cls: 'bg-blue-100   text-blue-700   dark:bg-blue-900/30   dark:text-blue-300'   },
    ADJUSTMENT:      { label: 'Adjust',          cls: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300' },
    CREDIT_NOTE:     { label: 'Credit',          cls: 'bg-teal-100   text-teal-700   dark:bg-teal-900/30   dark:text-teal-300'   },
    RETURN:          { label: 'Return',          cls: 'bg-rose-100   text-rose-700   dark:bg-rose-900/30   dark:text-rose-300'   },
    OPENING_BALANCE: { label: 'Opening Balance', cls: 'bg-sky-100    text-sky-700    dark:bg-sky-900/30    dark:text-sky-300'    },
  };
  const badge = map[entryType] ?? { label: entryType, cls: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300' };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider ${badge.cls}`}>
      {badge.label}
    </span>
  );
};

// ─── Main Component ───────────────────────────────────────────────────────────

interface LedgerBookProps {
  initialParty?: SelectedParty | null;
  readonly?: boolean;
}

export const LedgerBook: React.FC<LedgerBookProps> = ({ initialParty, readonly }) => {
  const {
    selectedParty,
    activeTab,
    setActiveTab,
    searchQuery,
    setSearchQuery,
    timeline,
    openInvoices,
    allocations,
    isLedgerLoading,
    refetchLedger,
  } = useLedger(initialParty);

  const { openPreview } = usePrintStore();
  const { settings, shopHeader, isHydrated, fetchSettings } = usePrinterStore();
  const [expandedRows, setExpandedRows]       = useState<Record<string, boolean>>({});
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [previewInvoiceItem, setPreviewInvoiceItem] = useState<HistoryItem | null>(null);

  React.useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  if (!selectedParty) return null;

  const isCustomer    = selectedParty.type === 'CUSTOMER';
  const balance       = selectedParty.balance ?? 0;
  const absBalance    = Math.abs(balance);
  const balanceLabel  = balance < 0 ? 'Advance (CR)' : balance > 0 ? 'Outstanding (DR)' : 'Settled';
  const balanceColor  = balance < 0 ? 'text-green-600 dark:text-green-400' : balance > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400';
  const openDue       = openInvoices.reduce((s: number, inv: any) => s + (inv.remainingAmount ?? 0), 0);

  const toggleRow = (id: string) => setExpandedRows(prev => ({ ...prev, [id]: !prev[id] }));

  const handlePrintReceipt = async (e: React.MouseEvent, entry: any) => {
    e.stopPropagation();
    if (!isHydrated || !settings || !shopHeader) return;
    const currentBal = typeof entry.runningBalance === 'number' ? entry.runningBalance : (typeof entry.balance === 'number' ? entry.balance : 0);
    const payAmt = entry.amount || 0;
    const refNo = entry.transactionId || entry.reference_number || entry.id;

    // For customer ledger rows linked to a POS sale, directly reprint the full sale invoice with customer + balance snapshot
    if (isCustomer && entry.entry_type !== 'OPENING_BALANCE') {
      try {
        let orderRes = entry.reference_id ? await salesApi.getOrderById(entry.reference_id) : null;
        if (!orderRes?.success && refNo) {
          const byInv = await salesApi.getOrders({ orderNumber: refNo });
          if (byInv?.success && byInv.data && byInv.data.length > 0) {
            orderRes = await salesApi.getOrderById(byInv.data[0].id);
          }
        }
        if (orderRes?.success && orderRes.order) {
          const refMatches = timeline.filter((t: any) =>
            t.id === entry.id ||
            (refNo && t.transactionId === refNo) ||
            (entry.reference_id && t.reference_id === entry.reference_id)
          );
          const latest = refMatches[0] || entry;
          const currBal = Number(latest.runningBalance ?? currentBal);
          const netDelta = refMatches.reduce((acc: number, row: any) => acc + Number(row.debit || 0) - Number(row.credit || 0), 0);
          const prevBal = currBal - netDelta;
          const enrichedOrder = {
            ...orderRes.order,
            customer: selectedParty ? { id: selectedParty.id, name: selectedParty.name } : orderRes.order.customer,
            customerName: selectedParty?.name || orderRes.order.customerName,
            previousBalance: prevBal,
            currentBalance: currBal,
          };
          const hasMobileLines = enrichedOrder.items && enrichedOrder.items.some((i: any) => i.lineType === 'MOBILE' || (i.imei && i.lineType !== 'PRODUCT'));
          const html = hasMobileLines
            ? printFormatter.formatMobileSaleInvoice(enrichedOrder, settings, shopHeader)
            : printFormatter.formatSaleInvoice(enrichedOrder, settings, shopHeader);
          openPreview({
            html,
            documentType: hasMobileLines ? 'MobileSaleInvoice' : 'SaleInvoice',
            referenceId: refNo,
            title: `Invoice – ${refNo}`,
          });
          return;
        }
      } catch {
        // fall through to payment receipt
      }
    }

    const prevBal = currentBal + payAmt;
    const payload = {
      ...entry,
      transactionId: refNo,
      amount: payAmt,
      customerId: isCustomer ? selectedParty : null,
      supplierId: !isCustomer ? selectedParty : null,
      customerName: selectedParty?.name,
      customer: selectedParty,
      previousBalance: prevBal,
      currentBalance: currentBal,
      debitAccount: (entry.description && entry.description.includes('('))
        ? (entry.description.match(/\(([^)]+)\)/)?.[1] || entry.debitAccount || 'CASH')
        : (entry.debitAccount || 'CASH'),
    };
    const html = printFormatter.formatPaymentReceipt(payload, settings, shopHeader);
    openPreview({ html, documentType: 'PaymentReceipt', referenceId: entry.id, title: `Payment Receipt – ${entry.transactionId}` });
  };

  const handlePrintLedger = () => {
    if (!isHydrated || !settings || !shopHeader || !selectedParty) return;
    const html = printFormatter.formatLedgerStatement(selectedParty, timeline, settings, shopHeader, 'Full Ledger');
    openPreview({ html, documentType: 'Generic', referenceId: 'ledger', title: 'Ledger Statement' });
  };

  const [isPdfLoading, setIsPdfLoading] = React.useState(false);

  const handleExportPdf = async () => {
    if (!isHydrated || !settings || !shopHeader || !selectedParty) return;
    if (isPdfLoading) return;
    setIsPdfLoading(true);
    toast.loading('Preparing PDF...', { id: 'ledger-pdf' });
    try {
      const html = printFormatter.formatLedgerStatement(selectedParty, timeline, settings, shopHeader, 'Full Ledger');
      await downloadHtmlAsPdf(html, `Ledger_${selectedParty.name.replace(/\s+/g, '_')}`);
      toast.success('PDF download started.', { id: 'ledger-pdf' });
    } catch (err) {
      toast.error('Failed to generate PDF. Please try again.', { id: 'ledger-pdf' });
    } finally {
      setIsPdfLoading(false);
    }
  };

  // Build a minimal "customer" / "supplier" object for payment modals
  const partyForModal: any = {
    id:          selectedParty.id,
    name:        selectedParty.name,
    balance:     selectedParty.balance,
    credit_limit: selectedParty.creditLimit ?? 0,
  };

  const onPaymentSuccess = () => {
    setPaymentModalOpen(false);
    refetchLedger();
  };

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-5">
      {/* ── Header / summary card ── */}
      {!readonly && (
        <div className="bg-white dark:bg-gray-800 rounded-2xl p-6 border border-gray-200 dark:border-gray-700 shadow-sm">
          {/* Party name + type */}
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 mb-5">
            <div>
              <div className="flex items-center gap-2 mb-0.5">
                {isCustomer
                  ? <TrendingUp className="w-5 h-5 text-orange-500" />
                  : <TrendingDown className="w-5 h-5 text-blue-500" />}
                <h2 className="text-2xl font-black text-gray-900 dark:text-white leading-tight">
                  {selectedParty.name}
                </h2>
              </div>
              <p className="text-xs font-bold uppercase tracking-widest text-gray-400">
                {isCustomer ? 'Customer — Receivables Ledger' : 'Supplier — Payables Ledger'}
              </p>
            </div>

            {/* Record Payment CTA */}
            <button
              onClick={() => setPaymentModalOpen(true)}
              className="flex items-center gap-2 px-5 py-3 bg-[#006970] hover:bg-[#005a60] text-white font-black rounded-xl shadow-md transition-all active:scale-95 whitespace-nowrap"
            >
              {isCustomer
                ? <><Receipt className="w-4 h-4" /> Receive Payment</>
                : <><CreditCard className="w-4 h-4" /> Pay Supplier</>}
            </button>
          </div>

          {/* Summary tiles */}
          <div className="flex flex-wrap gap-3">
            <SummaryTile
              label="Current Balance"
              value={`Rs ${absBalance.toLocaleString()}`}
              sub={balanceLabel}
              colorClass={balanceColor}
            />
            <SummaryTile
              label={isCustomer ? 'Open Invoices Due' : 'Pending Purchases'}
              value={`Rs ${openDue.toLocaleString()}`}
              sub={`${openInvoices.length} active`}
              colorClass="text-orange-600 dark:text-orange-400"
            />
            <SummaryTile
              label="Total Transactions"
              value={String(timeline.length)}
              sub="entries in view"
            />
            {selectedParty.creditLimit != null && selectedParty.creditLimit > 0 && (
              <SummaryTile
                label={isCustomer ? 'Credit Limit' : 'Credit Extended'}
                value={`Rs ${selectedParty.creditLimit.toLocaleString()}`}
              />
            )}
          </div>
        </div>
      )}

      {/* ── Transaction table card ── */}
      <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-sm overflow-hidden">

        {/* Toolbar */}
        <div className="px-5 py-4 border-b border-gray-200 dark:border-gray-700 bg-gray-50/80 dark:bg-gray-800/60 flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
          {/* Tabs */}
          <div className="flex gap-1">
            {(['all', 'invoices', 'payments'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`px-4 py-1.5 text-sm font-bold rounded-lg capitalize transition-colors ${
                  activeTab === tab
                    ? 'bg-[#006970] text-white shadow-sm'
                    : 'text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>

          {/* Search + actions */}
          <div className="flex items-center gap-2">
            <input
              type="text"
              placeholder="Search reference or description…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#006970] w-52 sm:w-64"
            />
            <button
              onClick={handlePrintLedger}
              title="Print Ledger"
              className="p-2 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
            >
              <Printer className="w-4 h-4" />
            </button>
            <button
              onClick={handleExportPdf}
              title={isPdfLoading ? 'Preparing PDF...' : 'Export PDF'}
              disabled={isPdfLoading}
              className="p-2 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto min-h-[320px]">
          {isLedgerLoading ? (
            <div className="flex items-center justify-center py-20">
              <div className="w-8 h-8 border-4 border-[#006970] border-t-transparent rounded-full animate-spin" />
            </div>
          ) : timeline.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-20 text-gray-400">
              <AlertCircle className="w-10 h-10 mb-3 opacity-50" />
              <p className="text-sm font-bold">No transactions found</p>
              <p className="text-xs mt-1">
                {searchQuery ? 'Try a different search term' : 'No entries recorded yet'}
              </p>
            </div>
          ) : (
            <table className="w-full text-xs text-left">
              <thead className="bg-gray-100 dark:bg-gray-900 text-[11px] font-black uppercase tracking-wider text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700">
                <tr>
                  <th className="px-1 py-2.5 w-4" />
                  <th className="px-2 py-2.5 whitespace-nowrap">Date</th>
                  <th className="px-2 py-2.5 whitespace-nowrap">Reference</th>
                  <th className="px-2 py-2.5 whitespace-nowrap">Type</th>
                  {isCustomer && <th className="px-2 py-2.5 whitespace-nowrap">Product</th>}
                  <th className="px-2 py-2.5 hidden 2xl:table-cell">Description</th>
                  <th className="px-2 py-2.5 text-right whitespace-nowrap">Debit (Dr)</th>
                  <th className="px-2 py-2.5 text-right whitespace-nowrap">Credit (Cr)</th>
                  <th className="px-2 py-2.5 text-right whitespace-nowrap">Balance</th>
                  <th className="px-2 py-2.5 text-center whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {timeline.map((entry: any) => {
                  const isPayment        = entry.type === 'payment';
                  const entryType        = entry.entry_type as string ?? (isPayment ? 'PAYMENT' : 'SALE');
                  const debitAmt         = typeof entry.debit  === 'number' ? entry.debit  : (isCustomer && !isPayment ? entry.amount : 0);
                  const creditAmt        = typeof entry.credit === 'number' ? entry.credit : (isPayment ? entry.amount : 0);
                  const bal              = typeof entry.runningBalance === 'number' ? entry.runningBalance : 0;
                  const entryAllocations = isPayment ? allocations.filter((a: any) => a.paymentEntryId === entry.id) : [];
                  const hasDetails       = isPayment ? entryAllocations.length > 0 : (entry.items?.length ?? 0) > 0;
                  const isExpanded       = expandedRows[entry.id] ?? false;

                  const rowIcon = isPayment
                    ? <ArrowDownRight className="w-4 h-4 text-green-500 flex-shrink-0" />
                    : <FileText className="w-4 h-4 text-orange-500 flex-shrink-0" />;

                  return (
                    <React.Fragment key={entry.id}>
                      <tr
                        className={`group transition-colors ${hasDetails ? 'cursor-pointer' : ''} hover:bg-blue-50/60 dark:hover:bg-blue-900/10`}
                        onClick={() => hasDetails && toggleRow(entry.id)}
                      >
                        {/* Expand toggle */}
                        <td className="px-1 py-2.5 text-center">
                          {hasDetails && (
                            <button
                              className="text-gray-400 group-hover:text-blue-500 transition-colors"
                              onClick={e => { e.stopPropagation(); toggleRow(entry.id); }}
                            >
                              {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                            </button>
                          )}
                        </td>

                        {/* Date */}
                        <td className="px-2 py-2.5 text-gray-500 dark:text-gray-400 whitespace-nowrap text-xs font-semibold">
                          {format(new Date(entry.timestamp), 'dd MMM yyyy')}<br />
                          <span className="text-[10px] opacity-70">{format(new Date(entry.timestamp), 'hh:mm a')}</span>
                        </td>

                        {/* Reference */}
                        <td className="px-2 py-2.5">
                          <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-1 whitespace-nowrap">
                              {rowIcon}
                              <span className="font-extrabold text-gray-900 dark:text-white text-xs">
                                {highlightText(entry.transactionId, searchQuery)}
                              </span>
                            </div>
                            {entry.branch_name && (
                              <span className="inline-flex w-fit items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700">
                                {entry.branch_code || entry.branch_name}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Type badge */}
                        <td className="px-2 py-2.5 whitespace-nowrap">
                          <EntryTypeBadge entryType={entryType} />
                        </td>

                        {/* Product (Customer Ledger — mirrors History page) */}
                        {isCustomer && (
                          <td className="px-2 py-2.5">
                            {entry.product_summary ? (
                              <div className="flex flex-col gap-0.5">
                                {entry.product_summary === 'Multi Product' ? (
                                  <span className="inline-flex w-fit items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 whitespace-nowrap">
                                    Multi Product
                                  </span>
                                ) : (
                                  <span className="text-xs font-bold text-gray-800 dark:text-gray-200 max-w-[110px] truncate" title={entry.product_summary}>
                                    {highlightText(entry.product_summary, searchQuery)}
                                  </span>
                                )}
                                {typeof entry.sale_total === 'number' && entry.sale_total > 0 && (
                                  <span className="text-[10px] font-semibold text-gray-500 dark:text-gray-400 whitespace-nowrap">
                                    Sale: Rs {entry.sale_total.toLocaleString()}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-xs text-gray-400">—</span>
                            )}
                          </td>
                        )}

                        {/* Description */}
                        <td className="px-2 py-2.5 hidden 2xl:table-cell text-gray-600 dark:text-gray-300 max-w-[150px] truncate text-xs" title={entry.description}>
                          {highlightText(entry.description, searchQuery)}
                        </td>

                        {/* Debit */}
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">
                          {debitAmt > 0 ? (
                            <span className="font-black text-red-600 dark:text-red-400">
                              {formatRs(debitAmt)}
                            </span>
                          ) : (
                            <span className="text-gray-300 dark:text-gray-600 text-xs font-semibold">—</span>
                          )}
                        </td>

                        {/* Credit */}
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">
                          {creditAmt > 0 ? (
                            <span className="font-black text-green-600 dark:text-green-400">
                              {formatRs(creditAmt)}
                            </span>
                          ) : (
                            <span className="text-gray-300 dark:text-gray-600 text-xs font-semibold">—</span>
                          )}
                        </td>

                        {/* Running balance */}
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">
                          <span className={`font-black ${bal < 0 ? 'text-green-600 dark:text-green-400' : bal > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-500'}`}>
                            {formatRs(bal)}
                          </span>
                          <span className={`ml-1 text-[10px] font-black ${bal < 0 ? 'text-green-500' : bal > 0 ? 'text-red-500' : 'text-gray-400'}`}>
                            {bal < 0 ? 'CR' : bal > 0 ? 'DR' : ''}
                          </span>
                        </td>

                        {/* Actions */}
                        <td className="px-2 py-2.5 text-center whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              const isSale = !isPayment && entry.debitAccount === "receivable";
                              const currentBal = typeof entry.runningBalance === 'number' ? entry.runningBalance : (typeof entry.balance === 'number' ? entry.balance : 0);
                              const payAmt = entry.amount || 0;
                              const prevBal = isSale ? (currentBal - payAmt) : (currentBal + payAmt);
                              setPreviewInvoiceItem({
                                id: entry.reference_id || entry.transactionId || entry.id,
                                referenceId: entry.transactionId || entry.id,
                                type: isSale ? "sale" : "payment",
                                party: { id: selectedParty.id || "", name: selectedParty.name || "", type: isCustomer ? "customer" : "supplier" },
                                amount: payAmt,
                                status: "paid",
                                source: "pos",
                                createdAt: new Date(entry.timestamp).toISOString(),
                                previousBalance: prevBal,
                                currentBalance: currentBal,
                                paymentMethod: (entry.description && entry.description.includes('(')) 
                                  ? (entry.description.match(/\(([^)]+)\)/)?.[1] || entry.debitAccount || 'CASH')
                                  : (entry.debitAccount || 'CASH'),
                              });
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-bold text-[#006970] bg-[#006970]/10 hover:bg-[#006970]/20 dark:text-teal-400 dark:bg-teal-900/30 rounded-md transition-colors"
                            title="View Details"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            <span>Details</span>
                          </button>
                          {(isCustomer || isPayment) && (
                            <button
                              type="button"
                              onClick={e => handlePrintReceipt(e, entry)}
                              title="Reprint invoice"
                              className="ml-1.5 inline-flex items-center justify-center p-1.5 rounded-lg text-gray-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors align-middle"
                            >
                              <Printer className="w-4 h-4" />
                            </button>
                          )}
                        </td>
                      </tr>

                      {/* ── Expanded: payment allocations ── */}
                      {isExpanded && isPayment && entryAllocations.length > 0 && (
                        <tr className="bg-green-50/40 dark:bg-green-900/10">
                          <td colSpan={9} className="px-10 py-4 border-l-4 border-green-400">
                            <p className="text-[11px] font-black uppercase tracking-widest text-green-600 dark:text-green-400 mb-2">
                              Settled Against Invoices
                            </p>
                            <div className="space-y-1.5">
                              {entryAllocations.map((alloc: any) => (
                                <div key={alloc._id} className="flex justify-between items-center bg-white dark:bg-gray-800 px-3 py-2 rounded-lg border border-green-100 dark:border-green-900">
                                  <span className="font-bold text-sm text-gray-800 dark:text-gray-200">{alloc.orderNumber}</span>
                                  <span className="font-black text-sm text-green-700 dark:text-green-400">Rs {alloc.amountAllocated.toLocaleString()}</span>
                                </div>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}

                      {/* ── Expanded: invoice line items ── */}
                      {isExpanded && !isPayment && (entry.items?.length ?? 0) > 0 && (
                        <tr className="bg-orange-50/40 dark:bg-orange-900/10">
                          <td colSpan={9} className="px-10 py-4 border-l-4 border-orange-400">
                            <p className="text-[11px] font-black uppercase tracking-widest text-orange-600 dark:text-orange-400 mb-2">
                              Invoice Line Items
                            </p>
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-gray-500 font-bold border-b border-orange-100 dark:border-orange-900">
                                  <th className="text-left pb-1">Item</th>
                                  <th className="text-right pb-1">Qty</th>
                                  <th className="text-right pb-1">Unit Price</th>
                                  <th className="text-right pb-1">Total</th>
                                </tr>
                              </thead>
                              <tbody>
                                {entry.items.map((item: any, idx: number) => {
                                  const qty = item.qty ?? item.quantity ?? 0;
                                  const price = item.price ?? 0;
                                  return (
                                    <tr key={idx} className="text-gray-700 dark:text-gray-300">
                                      <td className="py-1 font-semibold">{item.productId?.name ?? item.name ?? 'Item'}</td>
                                      <td className="py-1 text-right">{qty}</td>
                                      <td className="py-1 text-right">Rs {price.toLocaleString()}</td>
                                      <td className="py-1 text-right font-bold">Rs {(qty * price).toLocaleString()}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {previewInvoiceItem && (
        <InvoicePreviewModal
          item={previewInvoiceItem}
          onClose={() => setPreviewInvoiceItem(null)}
        />
      )}

      {/* ── Payment modals ── */}
      {isCustomer && (
        <ReceivePaymentModal
          isOpen={paymentModalOpen}
          onClose={() => setPaymentModalOpen(false)}
          customer={partyForModal}
          onPaymentSuccess={onPaymentSuccess}
        />
      )}
      {!isCustomer && (
        <MakeSupplierPaymentModal
          isOpen={paymentModalOpen}
          onClose={() => setPaymentModalOpen(false)}
          supplier={partyForModal}
          onPaymentSuccess={onPaymentSuccess}
        />
      )}
    </div>
  );
};
