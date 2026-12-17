'use client';

import React, { useEffect, useState } from 'react';
import { Trash2, Banknote, Printer, Tag, Sparkles, AlertTriangle } from 'lucide-react';
import { usePosStore } from '../store/usePosStore';
import { DocumentService } from '../services/document/document.service';
import toast from 'react-hot-toast';
import { CreditCustomerModal } from './modals/CreditCustomerModal';
import { LedgerSettlementModal } from './modals/LedgerSettlementModal';
import { MultiPaymentModal } from './MultiPaymentModal';
import { DiscountModal } from './DiscountModal';
import { DBCustomer } from '@/types/db.types';
import { CustomerSelector } from './CustomerSelector';
import { customerApi } from '@/services/customer.api';
import { CreditLimitWarningModal } from './modals/CreditLimitWarningModal';
import { usePrinterStore } from '@/features/settings/printer/store/printer.store';
import { formatExchangeReceipt, ExchangeReceiptData, DEFAULT_PRODUCT_SALE_URDU_POLICY } from '@/features/settings/printer/utils/printFormatter';
import { usePrintStore } from '@/lib/printer';
import { GlobalLoadingOverlay } from '@/components/ui/GlobalLoadingOverlay';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { CashSessionOpenModal, useCashStore } from '@/features/cash';
import { ExchangeSettlementModal } from './modals/ExchangeSettlementModal';
import { ExchangeResultSummaryModal } from './modals/ExchangeResultSummaryModal';
import { accountsApi, BusinessAccount } from '@/services/accounts.api';

export const CartSummary: React.FC = () => {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const [isCashOpenModalOpen, setCashOpenModalOpen] = useState(false);

  // Voucher return refund settlement state (used ONLY when linkedSourceType === 'VOUCHER')
  const [voucherRefundMethod, setVoucherRefundMethod] = useState<
    'CASH' | 'BANK' | 'EASYPAISA' | 'JAZZCASH' | 'CUSTOMER_CREDIT'
  >('CASH');
  const [voucherRefundAccountId, setVoucherRefundAccountId] = useState<string>('');
  const [voucherReturnReason, setVoucherReturnReason] = useState<string>('');
  const [digitalAccounts, setDigitalAccounts] = useState<BusinessAccount[]>([]);

  const clearCart = usePosStore((s) => s.clearCart);
  const activeSession = usePosStore((s) => s.saleTabs.find(t => t.id === s.activeTabId));
  const setSessionMode = usePosStore((s) => s.setSessionMode);
  const setInvoiceDiscount = usePosStore((s) => s.setInvoiceDiscount);
  const completeTransaction = usePosStore((s) => s.completeTransaction);
  const setCheckoutIdempotencyKey = usePosStore((s) => s.setCheckoutIdempotencyKey);
  const setCustomer = usePosStore((s) => s.setCustomer);
  const processCashReturn = usePosStore((s) => s.processCashReturn);
  const processReturn = usePosStore((s) => s.processReturn);
  const isReturnMode = usePosStore((s) => s.saleTabs.find(t => t.id === s.activeTabId)?.isReturnMode ?? false);
  const enterCashReturnMode = usePosStore((s) => s.enterCashReturnMode);
  const exitCashReturnMode = usePosStore((s) => s.exitCashReturnMode);
  const prepareReplaceExchange = usePosStore((s) => s.prepareReplaceExchange);
  const returnLines = usePosStore((s) => s.saleTabs.find(t => t.id === s.activeTabId)?.returnLines ?? []);

  // Phase 1B: Drawer cash balance for State B review banner
  const currentDrawerCash = useCashStore((s) => s.summary?.expected_closing_cash ?? s.currentSession?.opening_cash ?? 0);

  const { settings, shopHeader, fetchSettings, isHydrated } = usePrinterStore();

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const [isCustomerModalOpen, setCustomerModalOpen] = useState(false);
  const [isLedgerModalOpen, setLedgerModalOpen] = useState(false);
  const [activeSettlementCustomer, setActiveSettlementCustomer] = useState<DBCustomer | null>(null);
  const [isMultiPaymentOpen, setMultiPaymentOpen] = useState(false);
  const [isDiscountModalOpen, setDiscountModalOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<'sale' | 'print' | null>(null);

  // GAP-03: Exchange settlement modal state
  const [isExchangeModalOpen, setExchangeModalOpen] = useState(false);
  const [pendingExchangeShouldPrint, setPendingExchangeShouldPrint] = useState(false);
  const [isExitReplaceConfirmOpen, setExitReplaceConfirmOpen] = useState(false);
  const { openPreview } = usePrintStore();
  
  const selectedCustomer = activeSession?.customer && activeSession.customer.id !== 'walk-in'
    ? activeSession.customer
    : null;

  const [pendingTransaction, setPendingTransaction] = useState<{
    paymentBreakdown: { method: string; amount: number }[];
    customerObj: { id: string; name: string; phone?: string } | null;
    shouldPrint: boolean;
    projectedBalance: number;
  } | null>(null);

  const [isProcessing, setIsProcessing] = useState(false);

  // Editable Total Due States
  const [isEditingTotal, setIsEditingTotal] = useState(false);
  const [editedTotal, setEditedTotal] = useState('');

  // Global Keyboard Shortcuts
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // Ctrl + Delete : Clear Cart
      if (e.ctrlKey && e.key === 'Delete') {
        e.preventDefault();
        handleClearCart();
      }
      // Ctrl + S : Cash Sale
      if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleCashSale();
      }
      // Ctrl + P or F12 : Pay & Print / POS Sale
      if ((e.ctrlKey && e.key.toLowerCase() === 'p') || e.key === 'F12') {
        e.preventDefault();
        e.stopPropagation();
        const targetEl = e.target as HTMLElement | null;
        if (targetEl && (targetEl.tagName === 'INPUT' || targetEl.tagName === 'TEXTAREA' || targetEl.isContentEditable)) {
          return;
        }
        handlePayAndPrint();
      }
      // Ctrl + L : Handled globally by lock terminal
      // F2 : Dedicated inline customer search handled by CustomerSelector
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [
    activeSession?.cart?.length,
    activeSession?.returnedItems?.length,
    activeSession?.customer?.id,
    activeSession?.linkedInvoiceId,
    activeSession?.invoiceDiscountValue,
  ]);

  // Phase 1B: Window-level Escape listener — active during State B (isReturnMode=true).
  // Fix for Defect #4: Escape must cancel return mode from anywhere on screen,
  // not only when focus is on the Cash Return button.
  useEffect(() => {
    if (!isReturnMode) return;
    const handleEscapeKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        exitCashReturnMode();
        toast('Return cancelled.', { icon: '↩️' });
      }
    };
    window.addEventListener('keydown', handleEscapeKey);
    return () => window.removeEventListener('keydown', handleEscapeKey);
  }, [isReturnMode, exitCashReturnMode]);

  if (!activeSession) return null;

  const cart = activeSession.cart ?? [];
  const returnedItems = activeSession.returnedItems ?? [];
  const isCartEmpty = cart.length === 0 && returnedItems.length === 0;
  // Strict Minimum Selling Price Guard: cart line price must be at least product cost (below cost is blocked)
  const hasInvalidPrice = cart.some(item => item.costPrice > 0 && item.unitPrice < item.costPrice);
  const hasCustomer = !!(activeSession.customer && activeSession.customer.id !== 'walk-in');
  const hasLinkedInvoice = !!activeSession.linkedInvoiceId;
  const hasDiscount = (activeSession.invoiceDiscountValue || 0) > 0;
  const canClearCart = !isCartEmpty || hasCustomer || hasLinkedInvoice || hasDiscount;

  // Render-time display calculations
  const subtotal = cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const returnTotal = returnedItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);

  const preDiscountTotal = subtotal - returnTotal;
  let invoiceDiscountAmount = 0;
  if (activeSession.invoiceDiscountType === 'percentage') {
    invoiceDiscountAmount = Math.max(0, preDiscountTotal) * ((activeSession.invoiceDiscountValue || 0) / 100);
  } else {
    invoiceDiscountAmount = activeSession.invoiceDiscountValue || 0;
  }
  const grandTotal = preDiscountTotal - invoiceDiscountAmount;

  // Selected return lines refund amount (used when in return mode)
  const selectedReturnLines = returnLines.filter((l) => l.selectedForReturn && l.returnableQty > 0);
  const selectedRefundAmt = selectedReturnLines.reduce(
    (sum, l) => sum + l.originalUnitPrice * l.returnQty,
    0
  );
  const effectiveGrandTotal = isReturnMode
    ? (returnLines.length > 0 ? selectedRefundAmt : Math.abs(grandTotal))
    : grandTotal;

  // Load business digital accounts lazily when a voucher is loaded in POS
  const isVoucherSession = activeSession?.linkedSourceType === 'VOUCHER' && Boolean(activeSession?.linkedVoucher);
  useEffect(() => {
    if (!isVoucherSession) return;
    let cancelled = false;
    accountsApi
      .listSelectableAccounts()
      .then((accs) => {
        if (!cancelled && Array.isArray(accs)) setDigitalAccounts(accs as any);
      })
      .catch(() => {
        // Non-fatal if cashier role does not have accounts list permission
      });
    return () => {
      cancelled = true;
    };
  }, [isVoucherSession]);

  // Phase 2: Unified Return handler (renamed from handleCashReturn).
  // Routes through processReturn() which auto-detects the correct refund method:
  //   - Walk-in customer → CASH
  //   - Registered credit sale → CREDIT
  //   - Registered with excess → ReturnOverflowModal (advance or cash payout)
  //
  // State A (isReturnMode=false, first click):
  //   - If no invoice: open invoice lookup.
  //   - If no cart items: show error.
  //   - Otherwise: processReturn() calls enterCashReturnMode() → State B.
  // State B (isReturnMode=true, second click):
  //   - processReturn() resolves method, may show modal, then submits.
  //   - ESC / clearCart cancels via exitCashReturnMode.
  const handleReturn = async () => {
    if (!activeSession) return;

    // State A: not yet in return mode
    if (!isReturnMode) {
      if (!activeSession.linkedInvoiceId) {
        // No invoice linked — guide the cashier to select one first.
        window.dispatchEvent(new CustomEvent('pos:open-invoice-lookup', { detail: { heading: 'Select Sale Invoice for Return' } }));
        toast('Select the original sale invoice to proceed with the return.', { icon: '🔍' });
        return;
      }
      if (activeSession.cart.length === 0) {
        toast.error('Add items to return before processing a return.');
        return;
      }
      // Delegate to store: sets isReturnMode=true and shows prep toast (State A -> B)
      try {
        await processReturn();
      } catch {
        // processReturn already toasts on error
      }
      return;
    }

    // State B: already in return mode — second click confirms (State B -> C)
    if (isProcessing) return; // duplicate-click guard
    setIsProcessing(true);
    try {
      if (isVoucherSession) {
        await processReturn({
          refundMethod: voucherRefundMethod,
          refundAccountId:
            voucherRefundMethod === 'BANK' ||
            voucherRefundMethod === 'EASYPAISA' ||
            voucherRefundMethod === 'JAZZCASH'
              ? voucherRefundAccountId.trim() || null
              : null,
          reason: voucherReturnReason.trim() || 'POS Voucher Return',
        });
        setVoucherRefundMethod('CASH');
        setVoucherRefundAccountId('');
        setVoucherReturnReason('');
      } else {
        await processReturn();
      }
    } catch {
      // processReturn already toasts on error; it also calls exitCashReturnMode on failure
    } finally {
      setIsProcessing(false);
    }
  };

  const handleClearCart = () => {
    if (!canClearCart) return;
    if (window.confirm('Are you sure you want to clear the current sale tab?')) {
      clearCart();
      toast.success('Cart cleared');
    }
  };

  // GAP-03: In replace mode with returned items, always show exchange settlement first.
  const handleCashSale = () => {
    if (isCartEmpty) {
      toast.error('Cart is empty');
      return;
    }
    if (hasInvalidPrice) {
      toast.error('Cannot proceed with sale: One or more cart items have a selling price at or below cost price.', { duration: 4000 });
      return;
    }

    if (activeSession.mode === 'replace' && returnedItems.length > 0) {
      setPendingExchangeShouldPrint(false);
      setExchangeModalOpen(true);
      return;
    }

    if (selectedCustomer) {
      setPendingAction('sale');
      setActiveSettlementCustomer(selectedCustomer as any);
      setLedgerModalOpen(true);
      return;
    }

    setPendingAction('sale');
    setMultiPaymentOpen(true);
  };

  // GAP-03: Same interception for Pay & Print.
  const handlePayAndPrint = () => {
    if (isCartEmpty) {
      toast.error('Cart is empty');
      return;
    }
    if (hasInvalidPrice) {
      toast.error('Cannot proceed with sale: One or more cart items have a selling price at or below cost price.', { duration: 4000 });
      return;
    }

    if (activeSession.mode === 'replace' && returnedItems.length > 0) {
      setPendingExchangeShouldPrint(true);
      setExchangeModalOpen(true);
      return;
    }

    if (selectedCustomer) {
      setPendingAction('print');
      setActiveSettlementCustomer(selectedCustomer as any);
      setLedgerModalOpen(true);
      return;
    }

    setPendingAction('print');
    setMultiPaymentOpen(true);
  };

  const triggerReceiptPrint = async (orderData: any, targetCustomer: { id: string; name: string; phone?: string } | null) => {
    if (!orderData) return;
    try {
      const activeShop = useOrganizationStore.getState().activeShop;
      const realShopProfile = {
        name: shopHeader?.name || activeShop?.name || 'Niazi Mobile Mart',
        address: shopHeader?.address || (activeShop as any)?.address || 'Main Branch',
        phone1: shopHeader?.phone || (activeShop as any)?.phone || '',
      };
      const authUser = useAuthStore.getState().user;
      const paidAmt = orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || 0);
      const netLedgerDelta = (orderData.totalAmount || 0) - paidAmt;
      let prevBal: number | undefined = undefined;
      let currBal: number | undefined = undefined;
      if (targetCustomer && (typeof (targetCustomer as any).currentBalance === 'number' || orderData.customerBalanceAfter !== undefined)) {
        if (typeof orderData.customerBalanceAfter === 'number') {
          const after = orderData.customerBalanceAfter;
          currBal = after;
          prevBal = after - netLedgerDelta;
        } else if (typeof (targetCustomer as any).currentBalance === 'number') {
          const before = Number((targetCustomer as any).currentBalance);
          prevBal = before;
          currBal = before + netLedgerDelta;
        }
      }
      const invoiceExtras = {
        customer: targetCustomer ?? null,
        cashier: authUser ? (authUser.role ? `${authUser.name} (${authUser.role})` : authUser.name) : null,
        previousBalance: prevBal,
        currentBalance: currBal,
      };
      const mappedTransaction: any = {
        transactionId: orderData.orderNumber || orderData.transactionId || orderData._id || `TXN-${Date.now()}`,
        items:
          orderData.items?.map((i: any) => ({
            productId: i.productId || i.product_id || i.id,
            id: i.id || i.productId || i.product_id,
            productName: i.name || i.productName || i.product_name || 'Item',
            quantity: i.quantity || 1,
            unitPrice: i.price || i.unitPrice || i.unit_price || 0,
            discount: i.discount || 0,
            subtotal: (i.price || i.unitPrice || i.unit_price || 0) * (i.quantity || 1),
            specs: i.specs || undefined,
          })) || [],
        subtotal: orderData.subtotal || 0,
        discountTotal: orderData.discountAmount || orderData.discountTotal || 0,
        grandTotal: orderData.totalAmount || orderData.grandTotal || 0,
        totalPaid: orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || orderData.grandTotal || 0),
        remainingDue: orderData.creditAmount ?? Math.max((orderData.totalAmount || 0) - (orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || 0)), 0),
        changeReturned: orderData.changeAmount ?? 0,
        paymentBreakdown: (orderData.payments && orderData.payments.length > 0)
          ? orderData.payments.map((p: any) => ({ method: p.payment_method || p.method || 'cash', amount: p.amount || 0 }))
          : [{ method: orderData.paymentMethod || 'cash', amount: orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || orderData.grandTotal || 0) }],
        createdAt: orderData.createdAt || Date.now(),
      };
      const invoice = DocumentService.buildInvoice(mappedTransaction as any, realShopProfile as any, invoiceExtras);
      usePosStore.getState().setLastInvoice(invoice);
      await DocumentService.logPrint(invoice.invoiceId, 'PRINT');
    } catch (printErr) {
      console.error('Failed to trigger receipt print:', printErr);
    }
  };

  // Phase 2: Dedicated Product Replace / Exchange Receipt Printing Dispatch
  const triggerExchangePrint = async (
    exchangeRes: any,
    targetCustomer?: { id: string; name: string; phone?: string } | null
  ) => {
    try {
      const activeShop = useOrganizationStore.getState().activeShop;
      const authUser = useAuthStore.getState().user;
      const realShopProfile = {
        name: activeShop?.name || 'Niazi Mobile Mart',
        address: (activeShop as any)?.address || '',
        phone: (activeShop as any)?.phone || '',
        branchName: activeShop?.name || 'Main Branch',
        taxNumber: '',
        footerText: 'Thank you for shopping with us!',
        returnPolicy: shopHeader?.returnPolicy || DEFAULT_PRODUCT_SALE_URDU_POLICY,
      };

      const sr = exchangeRes.sales_return;
      const rLines = exchangeRes.return_lines || [];
      const repLines = exchangeRes.replacement_sale?.lines || [];
      const repSale = exchangeRes.replacement_sale?.sale;

      const exchangeData: ExchangeReceiptData = {
        invoiceNo: repSale?.invoice_number || `EXC-${Date.now()}`,
        date: new Date(repSale?.created_at || sr?.created_at || Date.now()).toLocaleString(),
        cashier: authUser ? (authUser.role ? `${authUser.name} (${authUser.role})` : authUser.name) : 'Cashier',
        customer: targetCustomer
          ? { name: targetCustomer.name, phone: targetCustomer.phone }
          : { name: 'Walk-In Customer' },
        shop: (shopHeader as any) || realShopProfile,
        returnedItems: rLines.map((l: any) => ({
          name: l.product_name_snapshot || 'Returned Item',
          qty: l.quantity,
          unitPrice: l.unit_price,
          total: l.return_amount ?? (l.quantity * l.unit_price),
          imei: l.sku_snapshot || undefined,
        })),
        returnedCredit: Number(sr?.total_amount || 0),
        replacementItems: repLines.map((l: any) => ({
          name: l.product_name_snapshot || 'Replacement Item',
          qty: l.quantity,
          unitPrice: l.unit_price,
          total: l.line_total ?? (l.quantity * l.unit_price),
          imei: l.sku_snapshot || undefined,
        })),
        replacementValue: Number(repSale?.total_amount || 0),
        settlementType: exchangeRes.settlement_type,
        cashCollected: exchangeRes.settlement_type === 'POSITIVE_COLLECTION' ? Number(exchangeRes.difference || 0) : 0,
        cashRefunded: exchangeRes.settlement_type === 'NEGATIVE_REFUND' ? Number(exchangeRes.cash_refunded || Math.abs(exchangeRes.difference || 0)) : 0,
        refundMethod: exchangeRes.refund_method || undefined,
        customerBalanceAfter: exchangeRes.customer_balance_after !== null && exchangeRes.customer_balance_after !== undefined ? Number(exchangeRes.customer_balance_after) : undefined,
      };

      if (!settings) return;
      const html = formatExchangeReceipt(exchangeData, settings);
      openPreview({
        html,
        documentType: 'SaleInvoice',
        referenceId: exchangeData.invoiceNo,
        title: `Exchange Receipt - ${exchangeData.invoiceNo}`,
      });
      await DocumentService.logPrint(exchangeData.invoiceNo, 'PRINT');
    } catch (printErr) {
      console.error('Failed to trigger exchange receipt print:', printErr);
      // Fallback to order receipt if exchange print fails
      if (exchangeRes?.order) {
        await triggerReceiptPrint(exchangeRes.order, targetCustomer ?? null);
      }
    }
  };

  // GAP-03: Called by ExchangeSettlementModal onConfirm.
  // Routes to atomic exchange backend endpoint (returns + replacement sale in 1 transaction)
  const processExchange = usePosStore((s) => s.processExchange);
  // F-04: server-authoritative exchange result
  const lastExchangeResult = usePosStore((s) => s.lastExchangeResult);
  const clearLastExchangeResult = usePosStore((s) => s.clearLastExchangeResult);
  const handleExchangeConfirm = async (options?: {
    refundMethod?: 'CASH' | 'CREDIT';
    voucherRefundMethod?: 'CASH' | 'BANK' | 'EASYPAISA' | 'JAZZCASH' | 'CUSTOMER_CREDIT';
    refundAccountId?: string | null;
    paymentBreakdown?: { method: string; amount: number; account_id?: string | null }[];
  }) => {
    setExchangeModalOpen(false);

    // If customer owes positive difference and no explicit paymentBreakdown was chosen in modal, fall back to MultiPaymentModal
    if (grandTotal > 0 && (!options?.paymentBreakdown || options.paymentBreakdown.length === 0)) {
      setPendingAction(pendingExchangeShouldPrint ? 'print' : 'sale');
      setMultiPaymentOpen(true);
      return;
    }

    setIsProcessing(true);
    try {
      const res = await processExchange({
        refundMethod: options?.refundMethod,
        voucherRefundMethod: options?.voucherRefundMethod,
        refundAccountId: options?.refundAccountId,
        paymentBreakdown: options?.paymentBreakdown,
      });
      toast.success(
        isVoucherSession
          ? 'Voucher replacement processed. Returned stock quarantined for ADMIN approval.'
          : 'Exchange processed successfully.'
      );
      window.dispatchEvent(new CustomEvent('pos:sale-completed'));
      if (pendingExchangeShouldPrint && res?.exchangeResult) {
        await triggerExchangePrint(res.exchangeResult, selectedCustomer ? { id: selectedCustomer.id, name: selectedCustomer.name, phone: selectedCustomer.phone } : null);
      } else if (pendingExchangeShouldPrint && res?.order) {
        await triggerReceiptPrint(res.order, selectedCustomer ? { id: selectedCustomer.id, name: selectedCustomer.name, phone: selectedCustomer.phone } : null);
      }
    } catch (error: any) {
      const msg = (error?.message || '').toLowerCase();
      if (msg.includes('cash session') || msg.includes('open a cash session') || msg.includes('till')) {
        setCashOpenModalOpen(true);
      } else {
        toast.error(error?.message || 'Exchange failed to process');
      }
    } finally {
      setIsProcessing(false);
      setPendingExchangeShouldPrint(false);
    }
  };

  const handleMultiPaymentConfirm = async (
    paymentBreakdown: { method: string; amount: number }[],
    shouldPrint: boolean = false
  ) => {
    setMultiPaymentOpen(false);

    if (activeSession.mode === 'replace' && (activeSession.returnedItems?.length ?? 0) > 0) {
      setIsProcessing(true);
      try {
        const res = await processExchange({
          paymentBreakdown,
        });
        toast.success('Exchange processed successfully.');
        window.dispatchEvent(new CustomEvent('pos:sale-completed'));
        if (shouldPrint || pendingAction === 'print') {
          if (res?.exchangeResult) {
            await triggerExchangePrint(res.exchangeResult, selectedCustomer ? { id: selectedCustomer.id, name: selectedCustomer.name, phone: selectedCustomer.phone } : null);
          } else if (res?.order) {
            await triggerReceiptPrint(res.order, selectedCustomer ? { id: selectedCustomer.id, name: selectedCustomer.name, phone: selectedCustomer.phone } : null);
          }
        }
      } catch (error: any) {
        const msg = (error?.message || '').toLowerCase();
        if (msg.includes('cash session') || msg.includes('open a cash session') || msg.includes('till')) {
          setCashOpenModalOpen(true);
        } else {
          toast.error(error?.message || 'Exchange failed to process');
        }
      } finally {
        setIsProcessing(false);
      }
      return;
    }

    await processTransaction(paymentBreakdown, null, shouldPrint || pendingAction === 'print');
  };

  const handleLedgerSuccess = (receivedAmount: number, settledCustomer?: DBCustomer) => {
    setLedgerModalOpen(false);
    const targetCust = settledCustomer || activeSettlementCustomer || selectedCustomer;
    if (!targetCust || !targetCust.id || targetCust.id === 'walk-in') {
      toast.error('No valid customer selected for credit sale.');
      return;
    }
    const payments = receivedAmount > 0 ? [{ method: 'cash', amount: receivedAmount }] : [];
    processTransaction(
      payments,
      { id: targetCust.id, name: targetCust.name, phone: targetCust.phone },
      pendingAction === 'print'
    );
  };

  const processTransaction = async (
    paymentBreakdown: { method: string; amount: number }[] = [],
    customerObj: { id: string; name: string; phone?: string } | null = null,
    shouldPrint: boolean = false
  ) => {
    if (!activeSession) return;

    const targetCustomer =
      customerObj || (selectedCustomer ? { id: selectedCustomer.id, name: selectedCustomer.name, phone: selectedCustomer.phone } : null);

    // Credit limit warning verification
    if (selectedCustomer) {
      const { currentBalance = 0, creditLimit = 0 } = selectedCustomer;
      const totalPaid = paymentBreakdown.reduce((sum, p) => sum + p.amount, 0);
      const dueAmount = grandTotal - totalPaid;

      // Warn if increasing debt and exceeding limit
      if (dueAmount > 0) {
        const projectedBalance = currentBalance + dueAmount;
        if (projectedBalance > creditLimit) {
          setPendingTransaction({ paymentBreakdown, customerObj: targetCustomer, shouldPrint, projectedBalance });
          return;
        }
      }
    }

    executeTransaction(paymentBreakdown, targetCustomer, shouldPrint);
  };

  const executeTransaction = async (
    paymentBreakdown: { method: string; amount: number }[],
    targetCustomer: { id: string; name: string; phone?: string } | null,
    shouldPrint: boolean
  ) => {
    const isRefund = grandTotal < 0;
    setIsProcessing(true);

    // P0 fix: reuse the persisted idempotency key for retries of the same checkout.
    // Generate a fresh key only on the first call; clearCart() resets it for a new sale.
    let idempotencyKey = activeSession.checkoutIdempotencyKey ?? null;
    if (!idempotencyKey) {
      idempotencyKey = `pos_txn_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      setCheckoutIdempotencyKey(idempotencyKey);
    }

    try {
      const result = await completeTransaction(paymentBreakdown, targetCustomer, idempotencyKey);
      if (result && (result.transaction || result.order)) {
        const orderData = result.transaction || result.order;

        const activeShop = useOrganizationStore.getState().activeShop;
        const realShopProfile = {
          name: shopHeader?.name || activeShop?.name || 'Niazi Mobile Mart',
          address: shopHeader?.address || (activeShop as any)?.address || 'Main Branch',
          phone1: shopHeader?.phone || (activeShop as any)?.phone || '',
        };

        const mappedTransaction: any = {
          transactionId: orderData.orderNumber || orderData.transactionId || orderData._id || `TXN-${Date.now()}`,
          items:
            orderData.items?.map((i: any) => ({
              productId: i.productId || i.product_id || i.id,
              id: i.id || i.productId || i.product_id,
              productName: i.name || i.productName || i.product_name || 'Item',
              quantity: i.quantity || 1,
              unitPrice: i.price || i.unitPrice || i.unit_price || 0,
              discount: i.discount || 0,
              subtotal: (i.price || i.unitPrice || i.unit_price || 0) * (i.quantity || 1),
              specs: i.specs || undefined,
            })) || [],
          subtotal: orderData.subtotal || 0,
          discountTotal: orderData.discountAmount || orderData.discountTotal || 0,
          grandTotal: orderData.totalAmount || orderData.grandTotal || 0,
          // DEF-SALE-01 fix: use actual paid/credit amounts from the committed sale record.
          // orderData.paidAmount / totalPaid = amount actually received (set from sale.paid_amount).
          // orderData.creditAmount = outstanding balance owed (set from saleResult.credit_amount).
          totalPaid: orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || orderData.grandTotal || 0),
          remainingDue: orderData.creditAmount ?? Math.max((orderData.totalAmount || 0) - (orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || 0)), 0),
          changeReturned: orderData.changeAmount ?? 0,
          paymentBreakdown: (orderData.payments && orderData.payments.length > 0)
            ? orderData.payments.map((p: any) => ({ method: p.payment_method || p.method || 'cash', amount: p.amount || 0 }))
            : [{ method: orderData.paymentMethod || 'cash', amount: orderData.paidAmount ?? orderData.totalPaid ?? (orderData.totalAmount || orderData.grandTotal || 0) }],
          createdAt: orderData.createdAt || Date.now(),
        };

        if (shouldPrint) {
          // DEF-SALE-06: pass real customer and cashier to receipt
          const authUser = useAuthStore.getState().user;
          const netLedgerDelta = (mappedTransaction.grandTotal || 0) - (mappedTransaction.totalPaid || 0);
          let prevBal: number | undefined = undefined;
          let currBal: number | undefined = undefined;
          if (targetCustomer && (typeof (targetCustomer as any).currentBalance === 'number' || orderData.customerBalanceAfter !== undefined)) {
            if (typeof orderData.customerBalanceAfter === 'number') {
              const after = orderData.customerBalanceAfter;
              currBal = after;
              prevBal = after - netLedgerDelta;
            } else if (typeof (targetCustomer as any).currentBalance === 'number') {
              const before = Number((targetCustomer as any).currentBalance);
              prevBal = before;
              currBal = before + netLedgerDelta;
            }
          }
          const invoiceExtras = {
            customer: targetCustomer ?? null,
            cashier: authUser ? (authUser.role ? `${authUser.name} (${authUser.role})` : authUser.name) : null,
            previousBalance: prevBal,
            currentBalance: currBal,
          };
          const invoice = DocumentService.buildInvoice(mappedTransaction as any, realShopProfile as any, invoiceExtras);
          // Set in store to trigger unified thermal printing in InvoiceReceipt.tsx
          usePosStore.getState().setLastInvoice(invoice);
          await DocumentService.logPrint(invoice.invoiceId, 'PRINT');
        }

        toast.success(isRefund ? `Refund Processed. Paid: Rs ${Math.abs(grandTotal).toLocaleString()}` : 'Sale completed successfully');

        // Dispatch sale completed event to trigger rotating green border effect
        window.dispatchEvent(new CustomEvent('pos:sale-completed'));

        // Reset customer selection
        setCustomer(null);
      }
    } catch (error: any) {
      const msg = (error?.message || '').toLowerCase();
      if (msg.includes('cash session') || msg.includes('open a cash session') || msg.includes('till')) {
        setCashOpenModalOpen(true);
      }
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="flex flex-col w-full bg-surface border border-border rounded-xl shadow-card p-3 gap-2.5 shrink-0 select-none">
      {/* Loaded Voucher Identity Banner */}
      {isVoucherSession && activeSession.linkedVoucher && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-1.5 py-0.5 rounded bg-amber-600 text-white text-[10px] font-black uppercase tracking-wider">
              Voucher
            </span>
            <span className="font-mono font-bold text-amber-800 dark:text-amber-300 truncate">
              {activeSession.linkedVoucher.voucherNumber}
            </span>
            <span className="text-[10px] text-text-muted">
              ({activeSession.linkedVoucher.voucherType})
            </span>
          </div>
          <span className="text-[11px] font-bold text-amber-800 dark:text-amber-300 tabular-nums">
            Returnable: {activeSession.linkedVoucher.returnableQty} / {activeSession.linkedVoucher.deliveredQty}
            {activeSession.linkedVoucher.alreadyReturnedQty > 0 && (
              <span className="ml-1 text-text-muted font-normal">
                (Returned: {activeSession.linkedVoucher.alreadyReturnedQty})
              </span>
            )}
          </span>
        </div>
      )}

      {/* Exchange Mode Return Banner */}
      {activeSession.mode === 'replace' && returnTotal > 0 && (
        <div className="flex justify-between items-center px-2.5 py-1.5 rounded-lg bg-warning/10 border border-warning/20 text-xs">
          <span className="text-warning font-bold uppercase tracking-wider text-[10px]">Returned Value</span>
          <span className="font-black text-warning tabular-nums">- Rs {returnTotal.toLocaleString()}</span>
        </div>
      )}

      {/* Subtotal & Payment Method Row */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 pt-1 border-t border-border/70">
        {/* Payment Methods Pills */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="px-2.5 py-1 rounded-lg text-xs font-bold bg-emerald-600 text-white shadow-xs cursor-default">
            Cash
          </span>
          <button
            type="button"
            onClick={() => setMultiPaymentOpen(true)}
            className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-surface-hover hover:bg-border text-text-secondary transition-colors"
          >
            Bank
          </button>
          <button
            type="button"
            onClick={() => setMultiPaymentOpen(true)}
            className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-surface-hover hover:bg-border text-text-secondary transition-colors"
          >
            EasyPaisa
          </button>
          <button
            type="button"
            onClick={() => setMultiPaymentOpen(true)}
            className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-surface-hover hover:bg-border text-text-secondary transition-colors"
          >
            JazzCash
          </button>
          <button
            type="button"
            onClick={() => {
              if (selectedCustomer) {
                setActiveSettlementCustomer(selectedCustomer as any);
                setLedgerModalOpen(true);
              } else {
                setCustomerModalOpen(true);
              }
            }}
            className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-surface-hover hover:bg-border text-text-secondary transition-colors"
          >
            Khata
          </button>
        </div>

        {/* Subtotal */}
        <div className="flex items-center gap-1.5 text-xs text-text-muted shrink-0 self-end sm:self-center">
          <span className="text-[10px] uppercase font-bold tracking-wider">Subtotal:</span>
          <span className="font-bold text-text-primary tabular-nums">Rs {subtotal.toLocaleString()}</span>
        </div>
      </div>

      {/* Phase 1B: Cash Return State B review banner — visible during return preparation */}
      {isReturnMode && (() => {
        const selectedLines = returnLines.filter(l => l.selectedForReturn && l.returnableQty > 0);
        const totalReturnQty = selectedLines.reduce((s, l) => s + l.returnQty, 0);
        const totalRefundAmt = selectedLines.reduce((s, l) => s + l.originalUnitPrice * l.returnQty, 0);
        const drawerInsufficient = totalRefundAmt > currentDrawerCash;
        return (
          <div className="flex flex-col gap-1 px-2.5 py-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-300 dark:border-red-800 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-red-700 dark:text-red-400 font-black uppercase tracking-wider text-[10px]">⚠ RETURN PREPARED — CONFIRM OR ESC</span>
              <button
                type="button"
                onClick={() => { exitCashReturnMode(); toast('Return cancelled.', { icon: '↩️' }); }}
                className="text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-200 font-bold text-[10px] underline ml-2 shrink-0"
              >
                Cancel (ESC)
              </button>
            </div>
            <div className="flex items-center justify-between text-[10px] text-text-secondary tabular-nums">
              <span>
                <span className="font-semibold">{selectedLines.length}</span> line{selectedLines.length !== 1 ? 's' : ''} · <span className="font-semibold">{totalReturnQty}</span> unit{totalReturnQty !== 1 ? 's' : ''}
              </span>
              <span className={`font-bold ${drawerInsufficient ? 'text-orange-600 dark:text-orange-400' : 'text-text-muted'}`}>
                Drawer: Rs {currentDrawerCash.toLocaleString()}
                {drawerInsufficient && <span className="ml-1 text-orange-600 dark:text-orange-400">(⚠ low)</span>}
              </span>
            </div>
            {isVoucherSession && (
              <div className="mt-1.5 pt-1.5 border-t border-red-200 dark:border-red-800/60 flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  <span className="text-[10px] font-bold text-red-700 dark:text-red-300 uppercase">
                    Refund Method:
                  </span>
                  <div className="flex items-center gap-1 flex-wrap">
                    {(['CASH', 'BANK', 'EASYPAISA', 'JAZZCASH', 'CUSTOMER_CREDIT'] as const).map((m) => {
                      const hasCustomer = !!selectedCustomer && selectedCustomer.id !== 'walk-in';
                      const disabled = m === 'CUSTOMER_CREDIT' && !hasCustomer;
                      return (
                        <button
                          key={m}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            setVoucherRefundMethod(m);
                            setVoucherRefundAccountId('');
                          }}
                          className={`px-2 py-0.5 rounded text-[10px] font-bold border transition-colors ${
                            voucherRefundMethod === m
                              ? 'bg-red-600 text-white border-red-600'
                              : 'bg-white dark:bg-gray-800 text-text-secondary border-border hover:bg-surface-hover disabled:opacity-40 disabled:cursor-not-allowed'
                          }`}
                        >
                          {m === 'CUSTOMER_CREDIT' ? 'Credit' : m}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {(voucherRefundMethod === 'BANK' ||
                  voucherRefundMethod === 'EASYPAISA' ||
                  voucherRefundMethod === 'JAZZCASH') && (() => {
                  const matchingAccs = digitalAccounts.filter(
                    (a) => String(a.account_type).toUpperCase() === voucherRefundMethod
                  );
                  return matchingAccs.length > 0 ? (
                    <select
                      value={voucherRefundAccountId}
                      onChange={(e) => setVoucherRefundAccountId(e.target.value)}
                      className="h-7 px-2 rounded border border-red-300 dark:border-red-700 bg-white dark:bg-gray-900 text-[11px] text-text-primary"
                    >
                      <option value="">-- Select {voucherRefundMethod} account * --</option>
                      {matchingAccs.map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {acc.account_holder_name} ({acc.account_number_masked})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={voucherRefundAccountId}
                      onChange={(e) => setVoucherRefundAccountId(e.target.value)}
                      placeholder={`Enter ${voucherRefundMethod} account ID / ref *`}
                      className="h-7 px-2 rounded border border-red-300 dark:border-red-700 bg-white dark:bg-gray-900 text-[11px] text-text-primary"
                    />
                  );
                })()}
                <input
                  type="text"
                  value={voucherReturnReason}
                  onChange={(e) => setVoucherReturnReason(e.target.value)}
                  placeholder="Return reason (optional)"
                  className="h-7 px-2 rounded border border-border bg-white dark:bg-gray-900 text-[11px] text-text-primary"
                />
              </div>
            )}
          </div>
        );
      })()}


      {/* Total Due Row: High Visual Dominance */}
      <div className="flex justify-between items-center pt-0.5">
        <div className="flex flex-col">
          <span className={`text-xs font-black uppercase tracking-widest ${isReturnMode ? 'text-red-600 dark:text-red-400' : 'text-text-secondary'}`}>
            {isReturnMode ? 'REFUND AMOUNT' : grandTotal < 0 ? 'Refund Due' : 'Total Due'}
          </span>
          <span className="text-[10px] text-text-muted font-medium">
            {isEditingTotal ? 'Type adjusted total & Enter' : 'Tap to adjust total'}
          </span>
        </div>

        <div className={`flex items-baseline ${isReturnMode || grandTotal < 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
          <span className="text-sm mr-1 font-bold">
            {isReturnMode || grandTotal < 0 ? '-Rs' : 'Rs'}
          </span>
          {isEditingTotal ? (
            <input
              ref={(input) => {
                if (input) input.select();
              }}
              type="number"
              value={editedTotal}
              onChange={(e) => setEditedTotal(e.target.value)}
              onBlur={() => {
                setIsEditingTotal(false);
                if (editedTotal !== '') {
                  const newTotal = parseFloat(editedTotal) || 0;
                  const discount = Math.abs(preDiscountTotal) - newTotal;
                  setInvoiceDiscount('fixed', discount > 0 ? discount : 0);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                }
              }}
              className="text-2xl font-black tabular-nums tracking-tight bg-transparent focus:outline-none w-32 text-right no-spinners border-b-2 border-primary"
            />
          ) : (
            <span
              onClick={() => {
                if (isReturnMode) return; // Disallow manual discount editing during return preparation
                setEditedTotal(Math.abs(grandTotal).toString());
                setIsEditingTotal(true);
              }}
              title={isReturnMode ? 'Refund amount from selected items' : 'Click to edit total due (auto-calculates discount)'}
              className={`text-2xl sm:text-3xl font-black tabular-nums tracking-tight transition-opacity ${
                isReturnMode
                  ? 'cursor-default'
                  : 'cursor-pointer hover:opacity-85 border-b-2 border-dashed border-transparent hover:border-primary/50'
              }`}
            >
              {Math.abs(effectiveGrandTotal).toLocaleString()}
            </span>
          )}
        </div>
      </div>

      {/* Primary Checkout Actions Footer */}
      <div className="grid grid-cols-12 gap-2 pt-1">
        {/* Clear Cart Button */}
        <button
          type="button"
          onClick={handleClearCart}
          disabled={!canClearCart || isProcessing}
          title="Clear Cart (Ctrl+Delete)"
          className="col-span-3 h-11 flex items-center justify-center gap-1.5 rounded-xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/30 transition-all disabled:opacity-disabled shadow-xs"
        >
          <Trash2 className="h-4 w-4" />
          <span className="text-xs font-bold hidden sm:inline">Clear Cart</span>
        </button>

        {/* Quick Cash Sale Button */}
        <button
          type="button"
          onClick={handleCashSale}
          disabled={isCartEmpty || isProcessing || hasInvalidPrice}
          id="pos-btn-sale"
          title="Quick Cash Sale (Ctrl+S) [Ctrl+Enter]"
          onKeyDown={(e) => {
            if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-pay-print')?.focus();
            }
          }}
          className="col-span-4 h-11 flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 transition-all shadow-xs disabled:opacity-disabled focus:outline-none focus:ring-2 focus:ring-primary"
        >
          <Banknote className="h-4 w-4" />
          <span className="text-xs font-black uppercase tracking-wider">SALE</span>
        </button>

        {/* Pay & Print Button */}
        <button
          type="button"
          onClick={handlePayAndPrint}
          disabled={isCartEmpty || isProcessing || hasInvalidPrice}
          id="pos-btn-pay-print"
          title="Pay & Print / Split Tender (Ctrl+P)"
          onKeyDown={(e) => {
            if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-cash-return')?.focus();
            } else if (e.key === 'Tab' && e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-sale')?.focus();
            }
          }}
          className="col-span-5 h-11 flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white transition-all shadow-sm hover:shadow disabled:opacity-disabled font-black focus:outline-none focus:ring-2 focus:ring-emerald-400"
        >
          <Printer className="h-4 w-4" />
          <span className="text-xs font-black uppercase tracking-wider">PAY & PRINT (F12)</span>
        </button>
      </div>

      {/* Extra Action Buttons Row (Directly below SALE / PAY & PRINT) */}
      <div className="grid grid-cols-3 gap-2 pt-1 border-t border-border/60">
        {/* 1. Return — Phase 2 unified return button */}
        <button
          type="button"
          onClick={handleReturn}
          id="pos-btn-cash-return"
          disabled={isProcessing}
          title={isReturnMode ? 'Confirm Return (second click submits the transaction)' : 'Process Sales Return (Cash or Customer Credit)'}
          onKeyDown={(e) => {
            // Phase 1B Defect #4 fix: ESC is now handled by the window-level listener
            // in the useEffect above (active during isReturnMode). No button-focus
            // dependency required — Escape cancels from anywhere on the screen.
            if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-product-replace')?.focus();
            } else if (e.key === 'Tab' && e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-pay-print')?.focus();
            }
          }}
          className={`h-9 px-2 rounded-xl text-white text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-1.5 focus:outline-none focus:ring-2 disabled:opacity-disabled ${
            isReturnMode
              ? 'bg-red-600 hover:bg-red-700 active:bg-red-800 ring-2 ring-red-400 focus:ring-red-400 animate-pulse'
              : 'bg-amber-500 hover:bg-amber-600 active:bg-amber-700 focus:ring-amber-400'
          }`}
        >
          <Banknote className="h-3.5 w-3.5" />
          <span className="truncate">{isReturnMode ? 'CONFIRM RETURN' : 'Return'}</span>
        </button>

        {/* 2. Product Replace */}
        <button
          type="button"
          id="pos-btn-product-replace"
          title={
            activeSession.mode === 'replace' && (activeSession.returnedItems?.length ?? 0) > 0 && activeSession.cart.length > 0
              ? 'Review Replace Invoice & Finalize'
              : activeSession.linkedInvoiceId && activeSession.cart.length > 0
              ? 'Select Items for Replace'
              : 'Exchange / Replace Product'
          }
          onClick={() => {
            // Case 1: In replace mode with BOTH returned items and new items added -> CONFIRM & SETTLE
            if (activeSession.mode === 'replace' && (activeSession.returnedItems?.length ?? 0) > 0 && activeSession.cart.length > 0) {
              setPendingExchangeShouldPrint(false);
              setExchangeModalOpen(true);
              return;
            }

            // Case 2: Cart has invoice items loaded and replace button is clicked to initiate replace
            if (activeSession.cart.length > 0 && activeSession.linkedInvoiceId && (activeSession.returnedItems?.length ?? 0) === 0) {
              const rLines = activeSession.returnLines ?? [];
              const selectedRLines = rLines.filter(l => l.selectedForReturn && l.returnableQty > 0);

              // Subcase: Multi-item/quantity invoice where return selection has NOT been prepared yet
              if (activeSession.cart.length > 1 || (activeSession.cart[0]?.quantity ?? 1) > 1) {
                if (!activeSession.isReturnMode && selectedRLines.length === 0) {
                  // Enter return selection mode first, matching return flow
                  enterCashReturnMode();
                  toast('Select items and quantities from the invoice to return for replacement, then click Replace again.', {
                    icon: '🔁',
                    duration: 5000,
                  });
                  return;
                }
              }

              // Settle the returned items into replace mode
              prepareReplaceExchange();
              window.dispatchEvent(new CustomEvent('pos:set-scan-destination', { detail: { bucket: 'new' } }));
              toast.success('Original item(s) set for return. Now scan or search the new replacement product.', {
                icon: '🔁',
                duration: 6000,
              });
              return;
            }

            // Case 3: In replace mode with returned items and NO new items yet -> remind operator to add replacement product
            if (activeSession.mode === 'replace' && (activeSession.returnedItems?.length ?? 0) > 0 && activeSession.cart.length === 0) {
              window.dispatchEvent(new CustomEvent('pos:set-scan-destination', { detail: { bucket: 'new' } }));
              toast('Scan or search the new replacement product to exchange against returned items.', {
                icon: '🔍',
                duration: 4000,
              });
              return;
            }

            // Case 4: In replace mode and clicked to exit
            if (activeSession.mode === 'replace') {
              // Only open warning if user has actually added replacement items or returns and there is no confirmation action
              const hasItems = (activeSession.cart?.length ?? 0) > 0 || (activeSession.returnedItems?.length ?? 0) > 0;
              if (hasItems) {
                // If there are returned items but no new items yet, offer safe reset
                if (window.confirm('Do you want to cancel Product Replace and return to standard sale?')) {
                  clearCart();
                  setSessionMode('sale');
                  toast.success('Standard Sale Mode Active');
                }
                return;
              }
              setSessionMode('sale');
              toast.success('Standard Sale Mode', { icon: '🛒' });
            } else {
              setSessionMode('replace');
              toast.success('Product Replace Mode Active', { icon: '🔁' });
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-return-invoice')?.focus();
            } else if (e.key === 'Tab' && e.shiftKey) {
              e.preventDefault();
              document.getElementById('pos-btn-cash-return')?.focus();
            }
          }}
          className={`h-9 px-2 rounded-xl text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
            activeSession.mode === 'replace' && (activeSession.returnedItems?.length ?? 0) > 0 && activeSession.cart.length > 0
              ? 'bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white ring-2 ring-indigo-400 animate-pulse'
              : activeSession.mode === 'replace' || (activeSession.linkedInvoiceId && activeSession.cart.length > 0 && activeSession.isReturnMode)
              ? 'bg-indigo-700 text-white ring-2 ring-indigo-400'
              : 'bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span className="truncate">
            {activeSession.mode === 'replace' && (activeSession.returnedItems?.length ?? 0) > 0 && activeSession.cart.length > 0
              ? 'CONFIRM REPLACE'
              : activeSession.linkedInvoiceId && activeSession.cart.length > 0 && activeSession.isReturnMode
              ? 'SET FOR REPLACE'
              : 'Product Replace'}
          </span>
        </button>

        {/* 3. Return by Invoice */}
        <button
          type="button"
          onClick={() => {
            const ev = new CustomEvent('pos:open-invoice-lookup');
            window.dispatchEvent(ev);
          }}
          className="h-9 px-2 rounded-xl bg-sky-600 hover:bg-sky-700 active:bg-sky-800 text-white text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-1.5"
          id="pos-btn-return-invoice" title="Lookup Past Invoice for Return"
        >
          <Tag className="h-3.5 w-3.5" />
          <span className="truncate">Return by Invoice</span>
        </button>
      </div>

      {/* Credit Customer Modal (for MultiPayment credit pick when no customer is selected) */}
      {isCustomerModalOpen && (
        <CreditCustomerModal
          onClose={() => setCustomerModalOpen(false)}
          onSelect={(customer) => {
            if (customer) {
              const saleCust = {
                id: customer.id || (customer as any)._id,
                name: customer.name,
                phone: customer.phone || customer.mobile,
                mobile: customer.mobile || customer.phone,
                currentBalance: customer.currentBalance ?? 0,
                creditLimit: customer.creditLimit ?? 0,
              };
              setCustomer(saleCust);
              setActiveSettlementCustomer(customer);
              setCustomerModalOpen(false);
              setLedgerModalOpen(true);
            } else {
              setCustomer(null);
              setActiveSettlementCustomer(null);
              setCustomerModalOpen(false);
            }
          }}
        />
      )}

      {/* Ledger Settlement Modal */}
      {isLedgerModalOpen && (activeSettlementCustomer || selectedCustomer) && (
        <LedgerSettlementModal
          customer={(activeSettlementCustomer || selectedCustomer) as any}
          invoiceTotal={grandTotal}
          onClose={() => {
            setLedgerModalOpen(false);
            setActiveSettlementCustomer(null);
          }}
          onSuccess={handleLedgerSuccess}
        />
      )}

      {/* Preset Discounts Modal */}
      {isDiscountModalOpen && (
        <DiscountModal isOpen={isDiscountModalOpen} onClose={() => setDiscountModalOpen(false)} />
      )}

      {/* Multi-Payment / Split Tender Modal */}
      {isMultiPaymentOpen && (
        <MultiPaymentModal
          isOpen={isMultiPaymentOpen}
          grandTotal={grandTotal}
          isProcessing={isProcessing}
          onClose={() => setMultiPaymentOpen(false)}
          onConfirm={handleMultiPaymentConfirm}
          onCreditSelect={() => {
            setMultiPaymentOpen(false);
            if (selectedCustomer) {
              setActiveSettlementCustomer(selectedCustomer as any);
              setLedgerModalOpen(true);
            } else {
              setCustomerModalOpen(true);
            }
          }}
        />
      )}

      {/* Credit Limit Warning Modal — WIRED UP TO PREVENT CHECKOUT FREEZES */}
      {pendingTransaction && selectedCustomer && (
        <CreditLimitWarningModal
          customer={selectedCustomer as any}
          projectedBalance={pendingTransaction.projectedBalance}
          onProceed={() => {
            const { paymentBreakdown, customerObj, shouldPrint } = pendingTransaction;
            setPendingTransaction(null);
            executeTransaction(paymentBreakdown, customerObj, shouldPrint);
          }}
          onCancel={() => {
            setPendingTransaction(null);
          }}
          onLimitUpdated={(updatedCustomer) => {
            setCustomer(updatedCustomer);
          }}
        />
      )}

      {/* Cash Session Open Modal if drawer is closed during checkout */}
      <CashSessionOpenModal
        isOpen={isCashOpenModalOpen}
        onClose={() => setCashOpenModalOpen(false)}
      />

      {/* GAP-03: Exchange Settlement Modal — shown when replace mode checkout is initiated */}
      {isExchangeModalOpen && (
        <ExchangeSettlementModal
          summary={{
            returnedValue: returnTotal,
            replacementValue: subtotal,
            exchangeDifference: grandTotal,
            hasLinkedInvoice: !!activeSession.linkedInvoiceId,
            linkedInvoiceId: activeSession.linkedInvoiceId,
          }}
          isProcessing={isProcessing}
          hasCustomerAccount={!!selectedCustomer && selectedCustomer.id !== 'walk-in'}
          isVoucher={isVoucherSession}
          voucherNumber={activeSession.linkedVoucher?.voucherNumber}
          originalPaymentMethod={activeSession.linkedOriginalPaymentMethod}
          originalPaymentStatus={activeSession.linkedOriginalPaymentStatus}
          digitalAccounts={digitalAccounts}
          onConfirm={handleExchangeConfirm}
          onCancel={() => setExchangeModalOpen(false)}
          onSelectInvoice={() => {
            setExchangeModalOpen(false);
            window.dispatchEvent(new CustomEvent('pos:open-invoice-lookup', { detail: { heading: 'Select Original Invoice for Exchange' } }));
          }}
        />
      )}

      {/* F-04: Show server-confirmed exchange result after successful exchange */}
      {lastExchangeResult && (
        <ExchangeResultSummaryModal
          result={lastExchangeResult}
          onClose={clearLastExchangeResult}
          onPrint={() => {
            triggerExchangePrint(
              lastExchangeResult,
              selectedCustomer ? { id: selectedCustomer.id, name: selectedCustomer.name, phone: selectedCustomer.phone } : null
            );
            clearLastExchangeResult();
          }}
        />
      )}

      {/* Phase 2: Confirmation Dialog when Exiting Replace Mode with Active Items */}
      {isExitReplaceConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-surface border border-border rounded-2xl shadow-2xl max-w-sm w-full p-5 flex flex-col gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-500 border border-amber-500/20 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-black text-text-primary">Exit Exchange Mode?</h4>
                <p className="text-xs text-text-muted">The exchange cart contains unsaved items</p>
              </div>
            </div>
            <p className="text-xs text-text-secondary leading-relaxed bg-surface-hover/70 p-3 rounded-xl border border-border">
              Returning to standard Sale mode will discard any returned items and reset the linked invoice. Your customer selection will be preserved.
            </p>
            <div className="grid grid-cols-2 gap-2 pt-2">
              <button
                type="button"
                onClick={() => setExitReplaceConfirmOpen(false)}
                className="h-9 px-3 rounded-xl border border-border bg-surface hover:bg-surface-hover text-xs font-bold text-text-secondary transition-colors"
              >
                Keep Exchange
              </button>
              <button
                type="button"
                onClick={() => {
                  setExitReplaceConfirmOpen(false);
                  clearCart();
                  setSessionMode('sale');
                  toast.success('Exchange discarded. Standard Sale Mode active.');
                }}
                className="h-9 px-3 rounded-xl bg-red-600 hover:bg-red-700 text-xs font-bold text-white transition-colors shadow-xs"
              >
                Discard & Exit
              </button>
            </div>
          </div>
        </div>
      )}

      <GlobalLoadingOverlay isOpen={isProcessing} message="Processing Transaction..." />
    </div>
  );
};

export default CartSummary;
