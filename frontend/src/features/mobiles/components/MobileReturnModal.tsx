import React, { useState, useEffect, useRef } from 'react';
import { X, Search, RotateCcw, AlertCircle, CheckCircle2, Loader2, Smartphone } from 'lucide-react';
import { mobileApi } from '../services/mobile.api';
import { httpClient } from '@/lib/http/httpClient';

type RefundMethod = 'CASH' | 'BANK_TRANSFER' | 'JAZZCASH' | 'EASYPAISA' | 'CUSTOMER_CREDIT';

interface LookupItem {
  mobileSaleItemId: string;
  saleId: string;
  invoiceNumber: string;
  saleDate: string;
  branchId: string;
  deviceId: string;
  brand: string;
  model: string;
  imei1: string;
  imei2: string | null;
  originalSalePrice: number;
  deviceStatus: string;
  isReturned: boolean;
  customerId: string | null;
  customerName: string | null;
}

interface BusinessAccountOption {
  id: string;
  name: string;
  account_type?: string;
}

interface MobileReturnModalProps {
  isOpen: boolean;
  onClose: () => void;
  branchId?: string;
  onReturnSuccess?: () => void;
}

export const MobileReturnModal: React.FC<MobileReturnModalProps> = ({
  isOpen,
  onClose,
  branchId,
  onReturnSuccess,
}) => {
  const [query, setQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<LookupItem[]>([]);
  const [selected, setSelected] = useState<LookupItem | null>(null);

  const [refundAmount, setRefundAmount] = useState<string>('');
  const [refundMethod, setRefundMethod] = useState<RefundMethod>('CASH');
  const [accountId, setAccountId] = useState<string>('');
  const [accounts, setAccounts] = useState<BusinessAccountOption[]>([]);
  const [damageNotes, setDamageNotes] = useState('');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const submitLockRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return;
    httpClient
      .get<{ accounts?: BusinessAccountOption[] } | BusinessAccountOption[]>('/api/accounts')
      .then((res) => {
        const list = Array.isArray(res) ? res : res?.accounts || [];
        setAccounts(list);
      })
      .catch(() => {
        setAccounts([]);
      });
  }, [isOpen]);

  if (!isOpen) return null;

  const handleLookup = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchError('Enter an invoice number or 15-digit IMEI');
      return;
    }
    setIsSearching(true);
    setSearchError(null);
    setSubmitError(null);
    setSuccessMsg(null);
    setSelected(null);
    try {
      const res = await mobileApi.lookupMobileSaleForReturn(trimmed, branchId);
      const items = res?.items || [];
      setResults(items);
      if (items.length === 0) {
        setSearchError('No sold mobile found for that invoice number or IMEI');
      } else if (items.length === 1 && !items[0].isReturned && items[0].deviceStatus === 'SOLD') {
        setSelected(items[0]);
        setRefundAmount(String(items[0].originalSalePrice));
      }
    } catch (err: unknown) {
      setSearchError(err instanceof Error ? err.message : 'Failed to look up mobile sale');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSelectItem = (item: LookupItem) => {
    setSelected(item);
    setRefundAmount(String(item.originalSalePrice));
    setSubmitError(null);
    setSuccessMsg(null);
  };

  const requiresDigitalAccount =
    refundMethod === 'BANK_TRANSFER' ||
    refundMethod === 'JAZZCASH' ||
    refundMethod === 'EASYPAISA';

  const handleConfirmReturn = async () => {
    if (!selected || submitLockRef.current) return;
    const parsedRefund = Number(refundAmount);
    if (!Number.isFinite(parsedRefund) || parsedRefund <= 0) {
      setSubmitError('Refund amount must be greater than 0');
      return;
    }
    if (parsedRefund > selected.originalSalePrice) {
      setSubmitError(
        `Refund amount (Rs ${parsedRefund.toLocaleString()}) cannot exceed original sale price (Rs ${selected.originalSalePrice.toLocaleString()})`
      );
      return;
    }
    if (requiresDigitalAccount && !accountId) {
      setSubmitError(`Please select a business account for ${refundMethod}`);
      return;
    }
    if (refundMethod === 'CUSTOMER_CREDIT' && !selected.customerId) {
      setSubmitError('CUSTOMER_CREDIT requires a registered customer on the original sale');
      return;
    }

    submitLockRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const res = await mobileApi.createMobileReturn({
        mobile_sale_item_id: selected.mobileSaleItemId,
        refund_amount: parsedRefund,
        refund_method: refundMethod,
        account_id: requiresDigitalAccount ? accountId : null,
        damage_notes: damageNotes.trim() || null,
      });
      setSuccessMsg(
        `Returned ${selected.brand} ${selected.model} (IMEI: ${selected.imei1}) — Status: ${res.return.newDeviceStatus}, Refund: Rs ${res.return.refundAmount.toLocaleString()} via ${res.return.refundMethod}`
      );
      setSelected(null);
      setResults([]);
      setQuery('');
      setDamageNotes('');
      onReturnSuccess?.();
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to process mobile return');
    } finally {
      setIsSubmitting(false);
      submitLockRef.current = false;
    }
  };

  const deductionPreview =
    selected && Number.isFinite(Number(refundAmount)) && Number(refundAmount) >= 0
      ? Math.max(0, selected.originalSalePrice - Number(refundAmount))
      : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-2xl rounded-xl bg-surface border border-border shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border bg-surface-hover">
          <div className="flex items-center gap-2">
            <RotateCcw className="w-4 h-4 text-primary" />
            <h2 className="text-sm font-bold text-text-primary">Mobile Return (Direct to IN_STOCK)</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-text-muted hover:text-text-primary hover:bg-surface"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          {/* Invoice / IMEI Lookup */}
          <form onSubmit={handleLookup} className="flex gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-text-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Scan or enter Mobile Invoice # or 15-digit IMEI..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-background border border-border rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-focus-ring"
              />
            </div>
            <button
              type="submit"
              disabled={isSearching}
              className="px-4 py-2 text-xs font-semibold bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1.5"
            >
              {isSearching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
              Lookup
            </button>
          </form>

          {searchError && (
            <div className="flex items-center gap-2 text-xs text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{searchError}</span>
            </div>
          )}

          {successMsg && (
            <div className="flex items-center gap-2 text-xs text-success bg-success/10 border border-success/30 rounded-lg px-3 py-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          {/* Lookup Results */}
          {results.length > 0 && !selected && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-text-secondary">Select sold device to return:</p>
              {results.map((item) => {
                const eligible = !item.isReturned && item.deviceStatus === 'SOLD';
                return (
                  <button
                    key={item.mobileSaleItemId}
                    type="button"
                    disabled={!eligible}
                    onClick={() => handleSelectItem(item)}
                    className={`w-full text-left p-3 rounded-lg border transition-colors ${
                      eligible
                        ? 'border-border bg-background hover:border-primary cursor-pointer'
                        : 'border-border/50 bg-surface-hover opacity-60 cursor-not-allowed'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-text-primary flex items-center gap-1.5">
                        <Smartphone className="w-3.5 h-3.5 text-primary" />
                        {item.brand} {item.model}
                      </span>
                      <span className="text-xs font-bold text-primary">
                        Rs {item.originalSalePrice.toLocaleString()}
                      </span>
                    </div>
                    <div className="text-xs text-text-muted mt-1 flex flex-wrap gap-3">
                      <span>Invoice: {item.invoiceNumber}</span>
                      <span>IMEI: {item.imei1}</span>
                      <span>Customer: {item.customerName || 'Walk-in'}</span>
                      <span>Status: {item.isReturned ? 'ALREADY RETURNED' : item.deviceStatus}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Selected Device Return Form */}
          {selected && (
            <div className="space-y-4 border border-border rounded-xl p-4 bg-background/50">
              <div className="flex items-start justify-between">
                <div>
                  <div className="text-sm font-bold text-text-primary">
                    {selected.brand} {selected.model}
                  </div>
                  <div className="text-xs text-text-muted mt-0.5">
                    Invoice: <span className="font-mono">{selected.invoiceNumber}</span> • IMEI:{' '}
                    <span className="font-mono">{selected.imei1}</span> • Customer:{' '}
                    {selected.customerName || 'Walk-in'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] uppercase text-text-muted font-semibold">Original Sale Price</div>
                  <div className="text-base font-bold text-primary">
                    Rs {selected.originalSalePrice.toLocaleString()}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-text-secondary mb-1">
                    Return / Refund Price (Rs) *
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={selected.originalSalePrice}
                    value={refundAmount}
                    onChange={(e) => {
                      setRefundAmount(e.target.value);
                      setSubmitError(null);
                    }}
                    className="w-full px-3 py-2 text-sm bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-focus-ring"
                  />
                  {deductionPreview > 0 && (
                    <p className="text-[11px] text-warning mt-1">
                      Damage / Condition Deduction: Rs {deductionPreview.toLocaleString()}
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-text-secondary mb-1">
                    Refund Method *
                  </label>
                  <select
                    value={refundMethod}
                    onChange={(e) => {
                      setRefundMethod(e.target.value as RefundMethod);
                      setSubmitError(null);
                    }}
                    className="w-full px-3 py-2 text-sm bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-focus-ring"
                  >
                    <option value="CASH">Cash (Branch Drawer)</option>
                    <option value="BANK_TRANSFER">Bank Transfer</option>
                    <option value="JAZZCASH">JazzCash</option>
                    <option value="EASYPAISA">EasyPaisa</option>
                    <option value="CUSTOMER_CREDIT" disabled={!selected.customerId}>
                      Customer Credit {selected.customerId ? '' : '(Requires Registered Customer)'}
                    </option>
                  </select>
                </div>
              </div>

              {requiresDigitalAccount && (
                <div>
                  <label className="block text-xs font-semibold text-text-secondary mb-1">
                    Business Account *
                  </label>
                  <select
                    value={accountId}
                    onChange={(e) => setAccountId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-focus-ring"
                  >
                    <option value="">Select account...</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-text-secondary mb-1">
                  Damage / Return Notes (Optional)
                </label>
                <textarea
                  rows={2}
                  value={damageNotes}
                  onChange={(e) => setDamageNotes(e.target.value)}
                  placeholder="Note any fault, crack, or reason for reduced return price..."
                  className="w-full px-3 py-2 text-sm bg-surface border border-border rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-focus-ring resize-none"
                />
              </div>

              <div className="text-[11px] text-text-muted bg-surface px-3 py-2 rounded-lg border border-border">
                Returned device will transition directly to <strong>IN_STOCK</strong> in its branch inventory.
              </div>

              {submitError && (
                <div className="flex items-center gap-2 text-xs text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{submitError}</span>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="px-4 py-2 text-xs font-semibold rounded-lg border border-border text-text-secondary hover:bg-surface-hover"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleConfirmReturn()}
                  className="px-4 py-2 text-xs font-semibold rounded-lg bg-primary text-white hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1.5"
                >
                  {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Confirm Mobile Return
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
