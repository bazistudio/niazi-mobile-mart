'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Search, UserCircle2, X, FileText, Ban, BookOpen, AlertCircle } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { customerApi } from '@/services/customer.api';
import { salesApi } from '@/services/sales.api';
import { usePosStore, SaleCustomer } from '../store/usePosStore';
import { queryKeys } from '@/lib/react-query/queryKeys';
import { DBCustomer } from '@/types/db.types';

/**
 * Resolves a customer's POS eligibility state from backend-provided fields
 * (canonical source: payment.engine.ts projected-outstanding model via customer.repo.ts),
 * with an identical fallback when optional fields are absent on offline/cached rows.
 */
export function resolvePosCustomerEligibility(customer: {
  is_active?: boolean;
  creditLimit?: number;
  currentBalance?: number;
  availableCredit?: number;
  creditLimitReached?: boolean;
  posEligibility?: 'ACTIVE' | 'CREDIT_LIMIT_REACHED' | 'BLOCKED';
}): {
  isBlocked: boolean;
  isCreditLimitReached: boolean;
  availableCredit: number;
  eligibility: 'ACTIVE' | 'CREDIT_LIMIT_REACHED' | 'BLOCKED';
} {
  const creditLimit = Math.max(0, customer.creditLimit ?? 0);
  const currentBalance = customer.currentBalance ?? 0;
  const availableCredit =
    typeof customer.availableCredit === 'number'
      ? Math.max(0, customer.availableCredit)
      : Math.max(0, creditLimit - currentBalance);

  const isBlocked =
    customer.posEligibility === 'BLOCKED' || customer.is_active === false;

  const isCreditLimitReached =
    !isBlocked &&
    (customer.posEligibility === 'CREDIT_LIMIT_REACHED' ||
      customer.creditLimitReached === true ||
      (creditLimit > 0 && currentBalance >= creditLimit) ||
      (creditLimit === 0 && currentBalance > 0));

  const eligibility: 'ACTIVE' | 'CREDIT_LIMIT_REACHED' | 'BLOCKED' = isBlocked
    ? 'BLOCKED'
    : isCreditLimitReached
      ? 'CREDIT_LIMIT_REACHED'
      : 'ACTIVE';

  return {
    isBlocked,
    isCreditLimitReached,
    availableCredit,
    eligibility,
  };
}

const BLOCKED_CUSTOMER_SALE_TOAST =
  'Customer is blocked and cannot be selected for a new sale. Use View Ledger to inspect history or collect payments.';

interface CustomerSelectorProps {
  /** When true, always renders the search surface even if a customer is already selected.
   *  Used by PosCustomerLedgerPanel which shows its own customer-details card. */
  searchOnly?: boolean;
  /** Optional ref forwarded to the underlying search input (for programmatic focus). */
  inputFocusRef?: React.RefObject<HTMLInputElement | null>;
}

export const CustomerSelector: React.FC<CustomerSelectorProps> = ({ searchOnly = false, inputFocusRef }) => {
  const navigate = useNavigate();
  const [searchMode, setSearchMode] = useState<'customer' | 'invoice'>('customer');
  const [searchTerm, setSearchTerm] = useState('');
  const [isDropdownOpen, setDropdownOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const dropdownRef = useRef<HTMLDivElement>(null);
  const internalInputRef = useRef<HTMLInputElement>(null);
  // Use externally-provided ref when given (allows parent to call .focus())
  const inputRef = (inputFocusRef as React.RefObject<HTMLInputElement> | undefined) ?? internalInputRef;

  const activeSession = usePosStore((s) => s.saleTabs.find(t => t.id === s.activeTabId));
  const setCustomer = usePosStore((s) => s.setCustomer);
  const loadInvoice = usePosStore((s) => s.loadInvoice);

  const activeCustomer = activeSession?.customer && activeSession.customer.id !== 'walk-in'
    ? activeSession.customer
    : null;

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Customer Search Query (POS includes blocked customers for visibility & ledger access)
  // ──────────────────────────────────────────────────────────────────────────
  const { data: customerResponse, isLoading: isCustomersLoading } = useQuery({
    queryKey: [...queryKeys.customers.search(searchTerm), 'pos-include-inactive'],
    queryFn: () => customerApi.searchCustomers(searchTerm, { includeInactive: true }),
    enabled: searchMode === 'customer' && searchTerm.trim().length > 0,
    staleTime: 30000,
  });

  const customerResults: DBCustomer[] = customerResponse?.data || [];

  // Default keyboard focus to first selectable (non-blocked) customer when results update
  useEffect(() => {
    if (searchMode !== 'customer' || customerResults.length === 0) return;
    const firstSelectable = customerResults.findIndex(
      (c) => !resolvePosCustomerEligibility(c).isBlocked
    );
    setSelectedIndex(firstSelectable >= 0 ? firstSelectable : -1);
  }, [searchMode, customerResults]);

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Invoice Search Query (for Return/Replace lookup)
  // ──────────────────────────────────────────────────────────────────────────
  const [invoiceResults, setInvoiceResults] = useState<any[]>([]);
  const [isInvoicesLoading, setIsInvoicesLoading] = useState(false);

  useEffect(() => {
    if (searchMode !== 'invoice' || !searchTerm.trim()) {
      setInvoiceResults([]);
      return;
    }

    const timer = setTimeout(async () => {
      setIsInvoicesLoading(true);
      try {
        const res = await salesApi.getOrders({ orderNumber: searchTerm.trim(), limit: 8 });
        if (res.success && res.data) {
          setInvoiceResults(res.data);
        }
      } catch (err) {
        console.error('Failed to search invoices', err);
      } finally {
        setIsInvoicesLoading(false);
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [searchMode, searchTerm]);

  // Listen for global shortcut (Ctrl+Shift+C) to focus customer search
  useEffect(() => {
    const handleFocusCustomer = () => {
      setSearchMode('customer');
      setDropdownOpen(true);
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 50);
    };
    window.addEventListener('pos:focus-customer-search', handleFocusCustomer);
    return () => window.removeEventListener('pos:focus-customer-search', handleFocusCustomer);
  }, []);

  // Click outside to close dropdown
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Keyboard shortcut F2 to focus search
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        inputRef.current?.focus();
        setDropdownOpen(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const handleSelectCustomer = (customer: DBCustomer) => {
    const eligibility = resolvePosCustomerEligibility(customer);
    if (eligibility.isBlocked) {
      toast.error(BLOCKED_CUSTOMER_SALE_TOAST, { id: 'pos-blocked-customer' });
      return;
    }

    const saleCust: SaleCustomer = {
      id: customer.id || (customer as any)._id,
      name: customer.name,
      phone: customer.phone || customer.mobile,
      mobile: customer.mobile || customer.phone,
      currentBalance: customer.currentBalance ?? 0,
      creditLimit: customer.creditLimit ?? 0,
    };
    setCustomer(saleCust);
    setSearchTerm('');
    setDropdownOpen(false);
    setSelectedIndex(0);
  };

  const handleViewCustomerLedger = (customer: DBCustomer) => {
    const customerId = customer.id || (customer as any)._id;
    if (!customerId) return;
    // Navigate directly to customer ledger/profile without selecting them in POS or starting a sale
    setDropdownOpen(false);
    setSearchTerm('');
    navigate(`/dashboard/shop-admin/customers/${customerId}`);
  };

  const handleSelectInvoice = (order: any) => {
    loadInvoice(order);
    setSearchTerm('');
    setDropdownOpen(false);
    setSelectedIndex(0);
  };

  const handleClearCustomer = () => {
    setCustomer(null);
    setSearchTerm('');
    setTimeout(() => inputRef.current?.focus(), 50);
  };

  const currentResultsCount = searchMode === 'customer' ? customerResults.length : invoiceResults.length;

  const findNextSelectableCustomerIndex = (fromIndex: number, direction: 1 | -1): number => {
    let idx = fromIndex + direction;
    while (idx >= 0 && idx < customerResults.length) {
      if (!resolvePosCustomerEligibility(customerResults[idx]).isBlocked) {
        return idx;
      }
      idx += direction;
    }
    return fromIndex;
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isDropdownOpen || currentResultsCount === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (searchMode === 'customer') {
        setSelectedIndex((prev) => findNextSelectableCustomerIndex(prev, 1));
      } else {
        setSelectedIndex((prev) => (prev < currentResultsCount - 1 ? prev + 1 : prev));
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (searchMode === 'customer') {
        setSelectedIndex((prev) => findNextSelectableCustomerIndex(prev, -1));
      } else {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : 0));
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (searchMode === 'customer') {
        const target = selectedIndex >= 0 ? customerResults[selectedIndex] : undefined;
        if (!target) {
          if (customerResults.length > 0 && customerResults.every((c) => resolvePosCustomerEligibility(c).isBlocked)) {
            toast.error(BLOCKED_CUSTOMER_SALE_TOAST, { id: 'pos-blocked-customer' });
          }
          return;
        }
        handleSelectCustomer(target);
      } else if (searchMode === 'invoice' && invoiceResults[selectedIndex]) {
        handleSelectInvoice(invoiceResults[selectedIndex]);
      }
    } else if (e.key === 'Escape') {
      setDropdownOpen(false);
    }
  };

  // ──────────────────────────────────────────────────────────────────────────
  // A. Selected Customer Card View (skipped when searchOnly=true)
  // ──────────────────────────────────────────────────────────────────────────
  if (activeCustomer && !searchOnly) {
    const currentBalance = activeCustomer.currentBalance ?? 0;
    const creditLimit = activeCustomer.creditLimit ?? 0;
    const eligibility = resolvePosCustomerEligibility({
      is_active: true,
      creditLimit,
      currentBalance,
    });
    const availableCredit = eligibility.availableCredit;
    const usagePercentage = creditLimit > 0 ? (currentBalance / creditLimit) * 100 : 0;

    let statusColor = 'text-success bg-success/10 border-success/20';
    let dotColor = 'bg-success';
    let statusText = 'Safe';
    let isWarning = false;

    if (eligibility.isCreditLimitReached) {
      statusColor = 'text-blue-700 dark:text-blue-300 bg-blue-100 dark:bg-blue-900/40 border-blue-200 dark:border-blue-800';
      dotColor = 'bg-blue-600 dark:bg-blue-400';
      statusText = 'Credit Limit Reached';
      isWarning = true;
    } else if (usagePercentage > 80) {
      statusColor = 'text-warning bg-warning/10 border-warning/20';
      dotColor = 'bg-warning';
      statusText = 'Near Limit';
      isWarning = true;
    }

    return (
      <div className="border border-border rounded-xl p-2.5 bg-surface shadow-xs relative select-none">
        <button
          type="button"
          onClick={handleClearCustomer}
          className="absolute top-2 right-2 text-text-muted hover:text-text-primary p-1 rounded-md hover:bg-surface-hover transition-colors"
          title="Clear Customer (Reset to Walk-in)"
        >
          <X className="w-3.5 h-3.5" />
        </button>

        <div className="flex items-center gap-2 mb-1.5 pr-6">
          <div className="w-6 h-6 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <UserCircle2 className="w-4 h-4" />
          </div>
          <span className="font-bold text-xs text-text-primary truncate">{activeCustomer.name}</span>
          <div className={`px-2 py-0.2 rounded-full text-[9px] font-black border flex items-center gap-1 ${statusColor}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
            {statusText}
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 text-xs pt-1 border-t border-border/60">
          <div className="flex flex-col">
            <span className="text-[10px] text-text-muted font-medium uppercase tracking-wider">Balance</span>
            <span className="font-black text-text-primary tabular-nums text-xs">
              Rs {currentBalance.toLocaleString()}
            </span>
          </div>
          <div className="flex flex-col">
            <span className="text-[10px] text-text-muted font-medium uppercase tracking-wider">Limit</span>
            <span className="font-bold text-text-secondary tabular-nums text-xs">
              Rs {creditLimit.toLocaleString()}
            </span>
          </div>
          <div className="flex flex-col">
            <span className="text-[10px] text-text-muted font-medium uppercase tracking-wider">Available</span>
            <span
              className={`font-black tabular-nums text-xs ${
                eligibility.isCreditLimitReached
                  ? 'text-blue-600 dark:text-blue-400'
                  : isWarning
                    ? 'text-danger'
                    : 'text-success'
              }`}
            >
              Rs {availableCredit.toLocaleString()}
            </span>
          </div>
        </div>
      </div>
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // B. Unified Customer / Invoice Search Surface
  // ──────────────────────────────────────────────────────────────────────────
  return (
    <div className="relative select-none" ref={dropdownRef}>
      {/* Mode Switcher Pills */}
      <div className="flex items-center justify-between gap-1 mb-1.5">
        <div className="flex items-center gap-0.5 bg-surface-hover/80 p-0.5 rounded-lg border border-border/60">
          <button
            type="button"
            onClick={() => {
              setSearchMode('customer');
              setSearchTerm('');
              setSelectedIndex(0);
              inputRef.current?.focus();
            }}
            className={`px-2.5 py-0.5 rounded-md text-[10px] font-black transition-all ${
              searchMode === 'customer'
                ? 'bg-primary text-white shadow-xs'
                : 'text-text-muted hover:text-text-primary'
            }`}
          >
            Customer
          </button>
          <button
            type="button"
            onClick={() => {
              setSearchMode('invoice');
              setSearchTerm('');
              setSelectedIndex(0);
              inputRef.current?.focus();
            }}
            className={`px-2.5 py-0.5 rounded-md text-[10px] font-black transition-all ${
              searchMode === 'invoice'
                ? 'bg-primary text-white shadow-xs'
                : 'text-text-muted hover:text-text-primary'
            }`}
          >
            Invoice
          </button>
        </div>

        <span className="text-[10px] text-text-muted font-medium">
          {searchMode === 'customer' ? 'F2 to focus' : 'Load for Return'}
        </span>
      </div>

      {/* Input Field */}
      <div className="relative">
        <Search className="h-4 w-4 text-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id="pos-customer-search-input"
          ref={inputRef}
          type="text"
          className="w-full pl-9 pr-3 py-2 text-xs border border-border rounded-xl bg-surface text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary focus:ring-2 focus:ring-focus-ring transition-all"
          placeholder={
            searchMode === 'customer'
              ? 'Search customer (Name, Phone, Khata)...'
              : 'Search invoice (INV-..., Order #)...'
          }
          value={searchTerm}
          onChange={(e) => {
            setSearchTerm(e.target.value);
            setDropdownOpen(true);
            setSelectedIndex(0);
          }}
          onFocus={() => {
            if (searchTerm.trim().length > 0) setDropdownOpen(true);
          }}
          onKeyDown={handleKeyDown}
        />
      </div>

      {/* Dropdown Results */}
      {isDropdownOpen && searchTerm.trim().length > 0 && (
        <div className="absolute z-50 mt-1.5 w-full bg-surface border border-border rounded-xl shadow-modal max-h-60 overflow-y-auto custom-scrollbar p-1">
          {/* Customer Results */}
          {searchMode === 'customer' && (
            <>
              {isCustomersLoading ? (
                <div className="p-3 text-xs text-text-muted text-center">Searching customers...</div>
              ) : customerResults.length > 0 ? (
                <ul className="space-y-1">
                  {customerResults.map((cust, index) => {
                    const eligibility = resolvePosCustomerEligibility(cust);
                    const isBlocked = eligibility.isBlocked;
                    const isCreditLimitReached = eligibility.isCreditLimitReached;
                    const isHighlighted = !isBlocked && index === selectedIndex;

                    if (isBlocked) {
                      return (
                        <li
                          key={cust.id || (cust as any)._id}
                          aria-disabled="true"
                          data-customer-eligibility="BLOCKED"
                          className="px-3 py-2 rounded-lg border border-red-200/80 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/25 opacity-80 cursor-not-allowed flex justify-between items-center gap-2 transition-colors"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            toast.error(BLOCKED_CUSTOMER_SALE_TOAST, { id: 'pos-blocked-customer' });
                          }}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                          }}
                        >
                          <div className="flex flex-col min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-xs font-bold truncate text-red-700 dark:text-red-400">
                                {cust.name}
                              </span>
                              <span className="px-1.5 py-0.5 rounded-full text-[9px] font-black uppercase tracking-wider bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300 border border-red-200 dark:border-red-800 inline-flex items-center gap-0.5 shrink-0">
                                <Ban className="w-2.5 h-2.5" />
                                Blocked
                              </span>
                            </div>
                            <span className="text-[10px] text-red-600/80 dark:text-red-400/80 truncate">
                              {cust.phone || cust.mobile || 'No phone'} · New sales disabled
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-xs font-black tabular-nums text-red-700/80 dark:text-red-400/80">
                              Rs {(cust.currentBalance || 0).toLocaleString()}
                            </span>
                            <button
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                handleViewCustomerLedger(cust);
                              }}
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                              }}
                              className="px-2 py-1 rounded-md bg-white dark:bg-gray-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer shadow-2xs transition-colors"
                              title="Open Customer Ledger & Receive Payment (does not start a sale)"
                            >
                              <BookOpen className="w-3 h-3" />
                              View Ledger
                            </button>
                          </div>
                        </li>
                      );
                    }

                    if (isCreditLimitReached) {
                      return (
                        <li
                          key={cust.id || (cust as any)._id}
                          data-customer-eligibility="CREDIT_LIMIT_REACHED"
                          className={`px-3 py-2 rounded-lg cursor-pointer flex justify-between items-center gap-2 transition-colors border ${
                            isHighlighted
                              ? 'bg-blue-100/80 dark:bg-blue-950/50 border-blue-300 dark:border-blue-700 text-blue-800 dark:text-blue-200 font-bold'
                              : 'bg-blue-50/60 dark:bg-blue-950/20 border-blue-200/70 dark:border-blue-900/50 hover:bg-blue-100/60 dark:hover:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                          }`}
                          onMouseEnter={() => setSelectedIndex(index)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSelectCustomer(cust);
                          }}
                        >
                          <div className="flex flex-col min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-xs font-bold truncate text-blue-700 dark:text-blue-300">
                                {cust.name}
                              </span>
                              <span className="px-1.5 py-0.5 rounded-full text-[9px] font-black uppercase tracking-wider bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-200 border border-blue-200 dark:border-blue-700 inline-flex items-center gap-0.5 shrink-0">
                                <AlertCircle className="w-2.5 h-2.5" />
                                Credit Limit Reached
                              </span>
                            </div>
                            <span className="text-[10px] text-blue-600/80 dark:text-blue-400/80 truncate">
                              {cust.phone || cust.mobile || 'No phone'} · Cash sales allowed
                            </span>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-xs font-black tabular-nums text-blue-700 dark:text-blue-300">
                              Rs {(cust.currentBalance || 0).toLocaleString()}
                            </div>
                            <div className="text-[9px] font-semibold tabular-nums text-blue-600/80 dark:text-blue-400/80">
                              Limit: Rs {(cust.creditLimit || 0).toLocaleString()}
                            </div>
                          </div>
                        </li>
                      );
                    }

                    return (
                      <li
                        key={cust.id || (cust as any)._id}
                        data-customer-eligibility="ACTIVE"
                        className={`px-3 py-2 rounded-lg cursor-pointer flex justify-between items-center transition-colors ${
                          isHighlighted
                            ? 'bg-primary/10 text-primary font-bold'
                            : 'hover:bg-surface-hover text-text-primary'
                        }`}
                        onMouseEnter={() => setSelectedIndex(index)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectCustomer(cust);
                        }}
                      >
                        <div className="flex flex-col min-w-0">
                          <span className="text-xs font-bold truncate">{cust.name}</span>
                          <span className="text-[10px] text-text-muted">
                            {cust.phone || cust.mobile || 'No phone'}
                          </span>
                        </div>
                        <div className="text-xs font-black tabular-nums text-text-secondary shrink-0">
                          Rs {(cust.currentBalance || 0).toLocaleString()}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="p-3 text-xs text-text-muted text-center">No customers found</div>
              )}
            </>
          )}

          {/* Invoice Results */}
          {searchMode === 'invoice' && (
            <>
              {isInvoicesLoading ? (
                <div className="p-3 text-xs text-text-muted text-center">Searching previous invoices...</div>
              ) : invoiceResults.length > 0 ? (
                <ul className="space-y-0.5">
                  {invoiceResults.map((order, index) => {
                    const orderId = order.orderNumber || order._id;
                    const itemsCount = order.items?.length || 0;
                    const total = order.totalAmount || order.grandTotal || 0;
                    const customerName = order.customer?.name || order.partyId?.name || 'Walk-In';
                    const dateStr = order.createdAt ? new Date(order.createdAt).toLocaleDateString() : '';

                    return (
                      <li
                        key={order._id || orderId}
                        className={`px-3 py-2 rounded-lg cursor-pointer flex justify-between items-center transition-colors ${
                          index === selectedIndex
                            ? 'bg-primary/10 text-primary font-bold'
                            : 'hover:bg-surface-hover text-text-primary'
                        }`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectInvoice(order);
                        }}
                      >
                        <div className="flex flex-col min-w-0">
                          <div className="flex items-center gap-1.5">
                            <FileText className="w-3.5 h-3.5 text-primary shrink-0" />
                            <span className="text-xs font-bold truncate">{orderId}</span>
                            <span className="text-[10px] text-text-muted">({dateStr})</span>
                          </div>
                          <span className="text-[10px] text-text-muted truncate">
                            {customerName} • {itemsCount} items
                          </span>
                        </div>
                        <div className="text-xs font-black tabular-nums text-primary shrink-0">
                          Rs {total.toLocaleString()}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="p-3 text-xs text-text-muted text-center">No invoices found for "{searchTerm}"</div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default CustomerSelector;
