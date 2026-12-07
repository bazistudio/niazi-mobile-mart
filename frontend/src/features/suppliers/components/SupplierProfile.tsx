import React, { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { supplierApi } from '@/services/supplier.api';
import { purchaseApi } from '@/services/purchase.api';
import { LedgerBook } from '@/features/ledger/components/LedgerBook';
import { Phone, MapPin, FileText, ShoppingCart, DollarSign, Calendar, Printer, Edit, CreditCard, ArrowLeft, Building2, ChevronDown, ChevronUp, Download, ClipboardList, ChevronRight, Loader2 } from 'lucide-react';
import { usePrintStore } from '@/lib/printer';
import { downloadHtmlAsPdf } from '@/lib/printer/pdfExport';
import { usePrinterStore } from '@/features/settings/printer/store/printer.store';
import { printFormatter } from '@/features/settings/printer/utils/printFormatter';
import { useLedger } from '@/features/ledger/hooks/useLedger';
import { MakeSupplierPaymentModal } from './modals/MakeSupplierPaymentModal';
import { SupplierFormDrawer } from './modals/AddSupplierDrawer';
import { SetSupplierOpeningBalanceModal } from './modals/SetSupplierOpeningBalanceModal';
import { usePermissions } from '@/lib/auth/usePermissions';

interface SupplierProfileProps {
  id: string;
}

export const SupplierProfile: React.FC<SupplierProfileProps> = ({ id }) => {
  const navigate = useNavigate();
  const { role } = usePermissions();
  const isOrgAdmin = role === 'SUPER_ADMIN' || role === 'MULTI_ADMIN' || role === 'OWNER' || role === 'ADMIN';
  const [detail, setDetail] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const { openPreview } = usePrintStore();
  const { settings, shopHeader, isHydrated, fetchSettings } = usePrinterStore();
  const [isPdfLoading, setIsPdfLoading] = useState(false);
  const [expandedPurchases, setExpandedPurchases] = useState<Record<string, boolean>>({});
  const [expandedDemands, setExpandedDemands] = useState<Record<string, boolean>>({});
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isOpeningBalanceModalOpen, setIsOpeningBalanceModalOpen] = useState(false);

  // Load demands for this supplier (persistent demand history)
  const { data: supplierDemands = [], isFetching: isFetchingDemands } = useQuery({
    queryKey: ['supplier-demands', id],
    queryFn: () => purchaseApi.listDemands({ supplier_id: id, limit: 50, offset: 0 }),
    enabled: !!id,
    staleTime: 60_000,
  });

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const togglePurchase = (pid: string) => {
    setExpandedPurchases(prev => ({ ...prev, [pid]: !prev[pid] }));
  };

  const handlePrintPurchase = (e: React.MouseEvent, p: any) => {
    e.stopPropagation();
    if (!settings || !shopHeader) return;
    const html = printFormatter.formatPurchaseInvoice({
      invoiceNumber: p.purchaseNumber,
      createdAt: p.createdAt,
      supplierId: { name: detail?.supplier?.name },
      items: p.items.map((i: any) => ({ name: i.productId?.name || 'Unknown Item', qty: i.qty || i.quantity || 0, price: i.price || 0, total: (i.qty || i.quantity || 0) * (i.price || 0) })),
      totalAmount: p.totalAmount,
      paymentMethod: p.paymentMethod || 'Cash',
      status: p.status
    }, settings, shopHeader);
    openPreview({ html, documentType: 'PurchaseInvoice', referenceId: p.purchaseNumber, title: 'Purchase Invoice' });
  };

  const { rawTimeline, refetchLedger } = useLedger(detail?.supplier ? {
    id: detail.supplier.id,
    type: 'SUPPLIER',
    name: detail.supplier.name,
    balance: detail.supplier.currentBalance || 0
  } : null);

  const fetchDetail = async () => {
    try {
      const res = await supplierApi.getSupplierDetail(id);
      setDetail(res.data);
    } catch (err) {
      console.error(err);
    }
  };

  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      await fetchDetail();
      setLoading(false);
    };
    loadData();
  }, [id]);

  if (loading) {
    return (
      <div className="flex justify-center items-center h-64">
        <div className="animate-spin w-8 h-8 border-4 border-primary border-t-transparent rounded-full"></div>
      </div>
    );
  }

  if (!detail || !detail.supplier) {
    return (
      <div className="flex justify-center items-center h-64 text-text-muted text-sm">
        Supplier not found
      </div>
    );
  }

  const { supplier, stats } = detail;
  const actualBalance = supplier.currentBalance || 0;
  // ACCOUNTING CONVENTION: outstanding_balance = SUM(debit) - SUM(credit)
  //   Positive = payable owed to supplier (shop owes supplier)
  //   Negative = advance given to supplier (supplier owes shop / overpayment)
  //   Zero     = settled
  const isPayable = actualBalance > 0;
  const isAdvance = actualBalance < 0;

  const handlePrintFullLedger = () => {
    if (!isHydrated || !settings || !shopHeader || !rawTimeline) {
      toast.error('Printer settings not ready. Please wait and try again.');
      return;
    }
    const html = printFormatter.formatLedgerStatement(
      { id: supplier.id, type: 'SUPPLIER', name: supplier.name, balance: actualBalance },
      rawTimeline,
      settings,
      shopHeader,
      'Full Ledger'
    );
    openPreview({ html, documentType: 'Generic', referenceId: 'ledger', title: 'Ledger Statement' });
  };

  const handleDownloadFullLedgerPDF = async () => {
    if (!isHydrated || !settings || !shopHeader || !rawTimeline) {
      toast.error('Printer settings not ready. Please wait and try again.');
      return;
    }
    if (isPdfLoading) return;
    setIsPdfLoading(true);
    toast.loading('Preparing PDF...', { id: 'supplier-ledger-pdf' });
    try {
      const html = printFormatter.formatLedgerStatement(
        { id: supplier.id, type: 'SUPPLIER', name: supplier.name, balance: actualBalance },
        rawTimeline,
        settings,
        shopHeader,
        'Full Ledger'
      );
      await downloadHtmlAsPdf(html, `Ledger_${supplier.name.replace(/\s+/g, '_')}`);
      toast.success('PDF download started.', { id: 'supplier-ledger-pdf' });
    } catch (err) {
      toast.error('Failed to generate PDF. Please try again.', { id: 'supplier-ledger-pdf' });
    } finally {
      setIsPdfLoading(false);
    }
  };

  const handleNewPurchase = () => {
    navigate(`/dashboard/shop-admin/inventory/demand?supplierId=${supplier.id}`);
  };

  return (
    <div className="space-y-6 max-w-7xl mx-auto -mt-[30px] pb-10">
      {/* Top Bar Navigation */}
      <div className="flex items-center gap-4">
        <button 
          onClick={() => navigate('/dashboard/shop-admin/suppliers')}
          className="p-1.5 hover:bg-surface-hover rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring cursor-pointer"
        >
          <ArrowLeft className="w-5 h-5 text-text-secondary" />
        </button>
        <h1 className="text-2xl font-black text-text-primary tracking-tight">Supplier Profile</h1>
      </div>

      {/* Wide Profile Header */}
      <div className="bg-gradient-to-r from-[#006970] to-[#008990] dark:from-[#004d52] dark:to-[#006970] rounded-3xl p-6 md:p-8 text-white shadow-lg relative overflow-hidden">
        <div className="absolute -right-20 -top-20 w-64 h-64 bg-white/5 rounded-full blur-3xl"></div>
        <div className="absolute right-20 -bottom-20 w-64 h-64 bg-black/10 rounded-full blur-3xl"></div>
        
        <div className="relative z-10 flex flex-col md:flex-row justify-between gap-8 items-start md:items-center">
          <div className="space-y-4">
            <div>
              <h2 className="text-3xl font-black tracking-tight">{supplier.name}</h2>
              {supplier.companyName && (
                <div className="flex items-center gap-2 mt-1 text-white/80 font-medium">
                  <Building2 className="w-4 h-4" />
                  <span>{supplier.companyName}</span>
                </div>
              )}
            </div>
            
            <div className="flex flex-wrap gap-4 text-sm font-medium text-white/90">
              <div className="flex items-center gap-2 bg-black/10 px-3 py-1.5 rounded-lg backdrop-blur-sm">
                <Phone className="w-4 h-4 text-white/70" />
                <span>{supplier.phone || 'N/A'}</span>
              </div>
              <div className="flex items-center gap-2 bg-black/10 px-3 py-1.5 rounded-lg backdrop-blur-sm">
                <MapPin className="w-4 h-4 text-white/70" />
                <span>{supplier.address || 'No Address Provided'}</span>
              </div>
              <div className="flex items-center gap-2 bg-black/10 px-3 py-1.5 rounded-lg backdrop-blur-sm">
                <Calendar className="w-4 h-4 text-white/70" />
                <span>Last TX: {stats.lastTransactionDate ? new Date(stats.lastTransactionDate).toLocaleDateString() : 'N/A'}</span>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 shrink-0 w-full md:w-auto">
            <button 
              onClick={handleNewPurchase}
              className="flex items-center justify-center gap-2 px-5 py-3 bg-white text-[#006970] hover:bg-gray-50 active:scale-95 transition-all font-bold rounded-xl shadow-sm"
            >
              <ShoppingCart className="w-5 h-5" /> New Purchase
            </button>
            <button 
              onClick={() => setIsPaymentModalOpen(true)}
              className="flex items-center justify-center gap-2 px-5 py-3 bg-orange-500 hover:bg-orange-600 active:scale-95 transition-all font-bold rounded-xl text-white shadow-sm"
            >
              <CreditCard className="w-5 h-5" /> Make Payment
            </button>
            {isOrgAdmin && (
              <button
                onClick={() => setIsOpeningBalanceModalOpen(true)}
                className="flex items-center justify-center gap-2 px-4 py-3 bg-white/15 hover:bg-white/25 active:scale-95 transition-all font-bold rounded-xl text-white border border-white/25 shadow-sm text-sm"
              >
                <DollarSign className="w-4 h-4" /> Opening Balance
              </button>
            )}
          </div>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
        <div className="bg-surface rounded-xl p-5 border border-border shadow-card relative overflow-hidden group">
          <div className="absolute right-0 top-0 w-20 h-20 bg-primary/5 rounded-bl-full transition-transform group-hover:scale-110"></div>
          <div className="relative">
            <div className="w-10 h-10 bg-primary/10 text-primary rounded-lg flex items-center justify-center mb-3">
              <DollarSign className="w-5 h-5" />
            </div>
            <p className="text-xs font-bold text-text-muted uppercase tracking-widest mb-1">Total Purchases</p>
            <p className="text-2xl font-black text-text-primary tabular-nums tracking-tight">Rs {stats.totalPurchases.toLocaleString()}</p>
          </div>
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-6 border border-gray-100 dark:border-gray-800 shadow-sm relative overflow-hidden group">
          <div className={`absolute right-0 top-0 w-24 h-24 rounded-bl-full transition-transform group-hover:scale-110 ${isPayable ? 'bg-orange-500/5 dark:bg-orange-500/10' : 'bg-green-500/5 dark:bg-green-500/10'}`}></div>
          <div className="relative">
            <div className={`w-12 h-12 rounded-xl flex items-center justify-center mb-4 ${isPayable ? 'bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400' : 'bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400'}`}>
              <FileText className="w-6 h-6" />
            </div>
            <p className="text-xs font-bold text-gray-500 uppercase tracking-widest mb-1">{isPayable ? 'Total Payable' : 'Advance Given'}</p>
            <p className={`text-3xl font-black tabular-nums tracking-tight ${isPayable ? 'text-orange-600 dark:text-orange-400' : 'text-green-600 dark:text-green-400'}`}>
              Rs {Math.abs(actualBalance).toLocaleString()}
            </p>
          </div>
        </div>

        <div className="bg-white dark:bg-gray-900 rounded-2xl p-6 border border-gray-100 dark:border-gray-800 shadow-sm relative overflow-hidden group">
          <div className="absolute right-0 top-0 w-24 h-24 bg-[#006970]/5 dark:bg-[#006970]/10 rounded-bl-full transition-transform group-hover:scale-110"></div>
          <div className="relative">
            <div className="w-12 h-12 bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/20 dark:text-[#00B4BB] rounded-xl flex items-center justify-center mb-4">
              <ShoppingCart className="w-6 h-6" />
            </div>
            <p className="text-xs font-bold text-gray-500 uppercase tracking-widest mb-1">Purchase Invoices</p>
            <p className="text-3xl font-black text-gray-900 dark:text-white tabular-nums tracking-tight">{stats.purchaseCount}</p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        
        {/* Left Column: Recent Purchases & Tools */}
        <div className="lg:col-span-1 space-y-6">
          {/* Quick Actions */}
          <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 border border-gray-100 dark:border-gray-800 shadow-sm space-y-2">
            <h3 className="text-xs font-bold text-gray-500 uppercase tracking-widest mb-4">Export Tools</h3>
            <button 
              onClick={handlePrintFullLedger}
              className="w-full flex items-center gap-3 px-4 py-3 bg-gray-50 hover:bg-gray-100 dark:bg-gray-800 dark:hover:bg-gray-700/80 active:scale-95 transition-all font-semibold rounded-xl text-gray-700 dark:text-gray-300"
            >
              <Printer className="w-5 h-5 text-gray-400" /> Print Ledger
            </button>
            <button 
              onClick={handleDownloadFullLedgerPDF}
              className="w-full flex items-center gap-3 px-4 py-3 bg-gray-50 hover:bg-gray-100 dark:bg-gray-800 dark:hover:bg-gray-700/80 active:scale-95 transition-all font-semibold rounded-xl text-gray-700 dark:text-gray-300"
            >
              <Download className="w-5 h-5 text-gray-400" /> Export PDF
            </button>
            <button 
              onClick={() => setIsEditModalOpen(true)}
              className="w-full flex items-center gap-3 px-4 py-3 bg-gray-50 hover:bg-gray-100 dark:bg-gray-800 dark:hover:bg-gray-700/80 active:scale-95 transition-all font-semibold rounded-xl text-gray-700 dark:text-gray-300 mt-4 border border-gray-200 dark:border-gray-700"
            >
              <Edit className="w-5 h-5 text-gray-400" /> Edit Supplier
            </button>
          </div>

          {/* Recent Purchases Widget */}
          <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 border border-gray-100 dark:border-gray-800 shadow-sm">
            <h3 className="text-xs font-bold text-gray-500 uppercase tracking-widest mb-4">Recent Purchases</h3>
            <div className="space-y-3">
              {stats.recentPurchases.length === 0 && (
                <div className="text-sm text-gray-500 text-center py-6 bg-gray-50 dark:bg-gray-800/50 rounded-xl">No recent purchases</div>
              )}
              {stats.recentPurchases.length > 0 && stats.recentPurchases.map((p: any) => (
                <div key={p._id || p.purchaseNumber} className="border border-gray-100 dark:border-gray-800 rounded-xl overflow-hidden bg-white dark:bg-gray-800/20">
                  <div 
                    className="flex justify-between items-center text-sm cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/80 p-3 transition-colors"
                    onClick={() => togglePurchase(p._id || p.purchaseNumber)}
                  >
                    <div className="flex items-center gap-3">
                      <button className="text-gray-400 hover:text-[#006970]">
                        {expandedPurchases[p._id || p.purchaseNumber] ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                      </button>
                      <div>
                        <div className="font-bold text-gray-900 dark:text-white tracking-tight">{p.purchaseNumber || p.transactionId}</div>
                        <div className="text-xs text-gray-500 mt-0.5">{new Date(p.createdAt || p.timestamp).toLocaleDateString()}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 text-right">
                      <div>
                        <div className="font-black text-gray-900 dark:text-white tabular-nums">Rs {(p.totalAmount || p.amount)?.toLocaleString()}</div>
                        {p.status && (
                          <div className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full inline-block mt-1 ${p.status === 'paid' ? 'bg-emerald-100 text-emerald-700' : 'bg-orange-100 text-orange-700'}`}>
                            {p.status}
                          </div>
                        )}
                      </div>
                      <button 
                        onClick={(e) => handlePrintPurchase(e, p)}
                        className="p-2 text-gray-400 hover:text-[#006970] hover:bg-[#006970]/10 rounded-lg transition-colors"
                        title="Print/PDF"
                      >
                        <Printer className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  
                  {expandedPurchases[p._id || p.purchaseNumber] && p.items && (
                    <div className="px-3 pb-3 pt-1 bg-gray-50 dark:bg-gray-800/80 text-xs space-y-1.5 border-t border-gray-100 dark:border-gray-800">
                      <div className="font-bold text-gray-400 uppercase tracking-widest flex justify-between pb-1">
                        <span>Item</span>
                        <span>Amount</span>
                      </div>
                      {p.items.map((item: any, idx: number) => (
                        <div key={idx} className="flex justify-between text-gray-700 dark:text-gray-300 font-medium">
                          <span>{item.qty || item.quantity}x {item.productId?.name || 'Item'}</span>
                          <span className="tabular-nums">Rs {((item.qty || item.quantity) * item.price).toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Demand History Widget */}
          <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 border border-gray-100 dark:border-gray-800 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xs font-bold text-gray-500 uppercase tracking-widest">Demand History</h3>
              {isFetchingDemands && <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" />}
            </div>
            {supplierDemands.length === 0 && !isFetchingDemands ? (
              <div className="text-sm text-gray-500 text-center py-6 bg-gray-50 dark:bg-gray-800/50 rounded-xl">
                <ClipboardList className="w-7 h-7 mx-auto mb-2 text-gray-300 dark:text-gray-700" />
                No demand orders
              </div>
            ) : (
              <div className="space-y-2">
                {supplierDemands.map((d: any) => {
                  const isExp = expandedDemands[d.id];
                  const statusColors: Record<string, string> = {
                    DRAFT: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
                    ORDERED: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
                    PARTIALLY_RECEIVED: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
                    RECEIVED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
                    CANCELLED: 'bg-red-100 text-red-600 dark:bg-red-900/40 dark:text-red-300',
                  };
                  const badgeCls = statusColors[d.status] || 'bg-gray-100 text-gray-700';
                  const totalReq = d.items?.reduce((s: number, i: any) => s + (i.requested_quantity || 0), 0) ?? 0;
                  const totalRec = d.items?.reduce((s: number, i: any) => s + (i.received_quantity || 0), 0) ?? 0;
                  return (
                    <div key={d.id} className="border border-gray-100 dark:border-gray-800 rounded-xl overflow-hidden bg-white dark:bg-gray-800/20">
                      <div
                        className="flex justify-between items-center text-sm cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/80 p-3 transition-colors"
                        onClick={() => setExpandedDemands(prev => ({ ...prev, [d.id]: !prev[d.id] }))}
                      >
                        <div className="flex items-center gap-2">
                          <button className="text-gray-400 hover:text-[#006970]">
                            {isExp ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                          </button>
                          <div>
                            <div className="font-bold text-gray-900 dark:text-white tracking-tight text-xs">{d.demand_number}</div>
                            <div className="text-[10px] text-gray-500 mt-0.5">{new Date(d.created_at).toLocaleDateString()}</div>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={`text-[9px] font-black px-1.5 py-0.5 rounded uppercase tracking-wide ${badgeCls}`}>
                            {d.status?.replace('_', ' ')}
                          </span>
                          <div className="text-right">
                            <div className="text-xs font-black text-gray-900 dark:text-white tabular-nums">
                              Rs {Number(d.total_estimated_amount).toLocaleString()}
                            </div>
                            <div className="text-[10px] text-gray-500">{totalRec}/{totalReq} rcvd</div>
                          </div>
                        </div>
                      </div>
                      {isExp && d.items && d.items.length > 0 && (
                        <div className="px-3 pb-3 pt-1 bg-gray-50 dark:bg-gray-800/80 border-t border-gray-100 dark:border-gray-800">
                          <div className="text-[10px] font-bold text-gray-400 uppercase tracking-widest flex justify-between pb-1">
                            <span>Product</span><span>Req / Rcvd</span>
                          </div>
                          {d.items.map((item: any) => (
                            <div key={item.id} className="flex justify-between text-xs text-gray-700 dark:text-gray-300 font-medium py-0.5">
                              <span className="truncate max-w-[130px]">{item.product_name || item.product_id}</span>
                              <span className="tabular-nums shrink-0">{item.received_quantity}/{item.requested_quantity}</span>
                            </div>
                          ))}
                          <button
                            className="mt-2 text-[10px] font-bold text-[#006970] hover:underline flex items-center gap-1"
                            onClick={() => navigate(`/dashboard/shop-admin/inventory/demand?supplierId=${d.supplier_id}`)}
                          >
                            <ClipboardList className="w-3 h-3" /> Open Demand Page
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Ledger Component */}
        <div className="lg:col-span-3">
          <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden h-full">
            <LedgerBook 
              initialParty={{
                id: supplier.id,
                type: 'SUPPLIER',
                name: supplier.name,
                balance: actualBalance
              }}
              readonly={true}
            />
          </div>
        </div>

      </div>

      <MakeSupplierPaymentModal
        isOpen={isPaymentModalOpen}
        onClose={() => setIsPaymentModalOpen(false)}
        supplier={supplier}
        onPaymentSuccess={() => {
          fetchDetail();
          refetchLedger();
        }}
      />

      <SupplierFormDrawer
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        suppliers={[]} // Pass empty or fetched if needed, only used for phone dupe check
        editingSupplier={supplier}
      />

      <SetSupplierOpeningBalanceModal
        isOpen={isOpeningBalanceModalOpen}
        onClose={() => setIsOpeningBalanceModalOpen(false)}
        supplier={{ id: supplier.id, name: supplier.name }}
        onSuccess={() => {
          fetchDetail();
          refetchLedger();
        }}
      />
    </div>
  );
};
