'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Search, X, Ban, BookOpen, AlertCircle } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { customerApi } from '@/services/customer.api';
import { DBCustomer } from '@/types/db.types';
import { queryKeys } from '@/lib/react-query/queryKeys';
import { resolvePosCustomerEligibility } from '../CustomerSelector';

const BLOCKED_CUSTOMER_SALE_TOAST =
  'Customer is blocked and cannot be selected for a new sale. Use View Ledger to inspect history or collect payments.';

interface Props {
  onClose: () => void;
  onSelect: (customer: DBCustomer) => void;
}

export const CreditCustomerModal: React.FC<Props> = ({ onClose, onSelect }) => {
  const navigate = useNavigate();
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const { data: customerResponse, isLoading } = useQuery({
    queryKey: queryKeys.customers.all,
    queryFn: () => customerApi.getCustomers(),
    staleTime: 30000,
    retry: 1,
    refetchOnWindowFocus: false,
  });

  const customers = customerResponse?.data || [];

  const filtered = customers.filter(c =>
    c.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    (c.mobile || '').includes(searchTerm) ||
    (c.accountCode || '').toLowerCase().includes(searchTerm.toLowerCase())
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const firstSelectable = filtered.findIndex(
      (c) => !resolvePosCustomerEligibility(c).isBlocked
    );
    setSelectedIndex(firstSelectable >= 0 ? firstSelectable : -1);
  }, [searchTerm, customers.length]);

  const handleSafeSelect = (customer: DBCustomer) => {
    if (resolvePosCustomerEligibility(customer).isBlocked) {
      toast.error(BLOCKED_CUSTOMER_SALE_TOAST, { id: 'pos-blocked-customer' });
      return;
    }
    onSelect(customer);
  };

  const handleViewLedger = (customer: DBCustomer) => {
    const customerId = customer.id || customer._id;
    if (!customerId) return;
    onClose();
    navigate(`/dashboard/shop-admin/customers/${customerId}`);
  };

  const findNextSelectableIndex = (fromIndex: number, direction: 1 | -1): number => {
    let idx = fromIndex + direction;
    while (idx >= 0 && idx < filtered.length) {
      if (!resolvePosCustomerEligibility(filtered[idx]).isBlocked) {
        return idx;
      }
      idx += direction;
    }
    return fromIndex;
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose();
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => findNextSelectableIndex(prev, 1));
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => findNextSelectableIndex(prev, -1));
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = selectedIndex >= 0 ? filtered[selectedIndex] : undefined;
      if (!target) {
        if (filtered.length > 0 && filtered.every((c) => resolvePosCustomerEligibility(c).isBlocked)) {
          toast.error(BLOCKED_CUSTOMER_SALE_TOAST, { id: 'pos-blocked-customer' });
        }
        return;
      }
      handleSafeSelect(target);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="bg-white dark:bg-gray-900 rounded-xl shadow-2xl w-full max-w-lg overflow-hidden flex flex-col border border-gray-200 dark:border-gray-800">
        
        <div className="flex justify-between items-center p-4 border-b border-gray-100 dark:border-gray-800">
          <h2 className="text-lg font-bold text-gray-900 dark:text-white">Credit Customer</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-4 border-b border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50">
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Search className="h-4 w-4 text-gray-400" />
            </div>
            <input
              ref={inputRef}
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Search by Name / Mobile / Account Code..."
              className="block w-full pl-10 pr-3 py-2.5 border border-gray-300 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
        </div>

        <div className="max-h-80 overflow-y-auto p-2 space-y-1">
          {isLoading ? (
            <div className="p-8 text-center text-sm text-gray-500">
              Loading customers...
            </div>
          ) : filtered.length > 0 ? (
            filtered.map((customer, idx) => {
              const eligibility = resolvePosCustomerEligibility(customer);

              if (eligibility.isBlocked) {
                return (
                  <div
                    key={customer.id || customer._id}
                    aria-disabled="true"
                    data-customer-eligibility="BLOCKED"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      toast.error(BLOCKED_CUSTOMER_SALE_TOAST, { id: 'pos-blocked-customer' });
                    }}
                    className="p-3 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/25 opacity-80 cursor-not-allowed flex justify-between items-center gap-3 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="font-bold text-red-700 dark:text-red-400 text-sm truncate">
                          {customer.name}
                        </p>
                        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-black uppercase bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300 border border-red-200 dark:border-red-800 inline-flex items-center gap-0.5 shrink-0">
                          <Ban className="w-3 h-3" />
                          Blocked
                        </span>
                      </div>
                      <p className="text-xs text-red-600/80 dark:text-red-400/80 font-mono mt-0.5 truncate">
                        {customer.accountCode || 'NO-CODE'} • {customer.mobile} · New sales disabled
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <div className="text-right">
                        <p className="text-[10px] text-red-600/80 dark:text-red-400/80">Balance</p>
                        <p className="font-bold text-red-700 dark:text-red-400 tabular-nums text-xs">
                          Rs {customer.currentBalance.toLocaleString()}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          handleViewLedger(customer);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-gray-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40 text-xs font-bold inline-flex items-center gap-1 cursor-pointer transition-colors"
                        title="Open Customer Ledger (does not select customer for sale)"
                      >
                        <BookOpen className="w-3.5 h-3.5" />
                        View Ledger
                      </button>
                    </div>
                  </div>
                );
              }

              if (eligibility.isCreditLimitReached) {
                return (
                  <div
                    key={customer.id || customer._id}
                    data-customer-eligibility="CREDIT_LIMIT_REACHED"
                    onClick={() => handleSafeSelect(customer)}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    className={`p-3 rounded-lg cursor-pointer flex justify-between items-center gap-3 transition-colors border ${
                      idx === selectedIndex
                        ? 'bg-blue-100/80 dark:bg-blue-950/50 border-blue-300 dark:border-blue-700'
                        : 'bg-blue-50/60 dark:bg-blue-950/20 border-blue-200 dark:border-blue-900/50 hover:bg-blue-100/60 dark:hover:bg-blue-950/40'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="font-bold text-blue-700 dark:text-blue-300 text-sm truncate">
                          {customer.name}
                        </p>
                        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-black uppercase bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-200 border border-blue-200 dark:border-blue-700 inline-flex items-center gap-0.5 shrink-0">
                          <AlertCircle className="w-3 h-3" />
                          Credit Limit Reached
                        </span>
                      </div>
                      <p className="text-xs text-blue-600/80 dark:text-blue-400/80 font-mono mt-0.5 truncate">
                        {customer.accountCode || 'NO-CODE'} • {customer.mobile} · Cash sales allowed
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[10px] text-blue-600/80 dark:text-blue-400/80 mb-0.5">Balance</p>
                      <p className="font-bold text-blue-700 dark:text-blue-300 tabular-nums text-xs">
                        Rs {customer.currentBalance.toLocaleString()}
                      </p>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={customer.id || customer._id}
                  data-customer-eligibility="ACTIVE"
                  onClick={() => handleSafeSelect(customer)}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`p-3 rounded-lg cursor-pointer flex justify-between items-center transition-colors ${idx === selectedIndex ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800/50 border' : 'border border-transparent hover:bg-gray-50 dark:hover:bg-gray-800'}`}
                >
                  <div>
                    <p className="font-bold text-gray-900 dark:text-gray-100 text-sm">{customer.name}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400 font-mono mt-0.5">{customer.accountCode || 'NO-CODE'} • {customer.mobile}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-0.5">Balance</p>
                    <p className="font-bold text-red-600 dark:text-red-400 tabular-nums">Rs {customer.currentBalance.toLocaleString()}</p>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="p-8 text-center text-sm text-gray-500">
              No customers found.
            </div>
          )}
        </div>

        <div className="p-3 bg-gray-50 dark:bg-gray-800/80 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center text-xs text-gray-500">
          <span>Use <kbd className="border rounded px-1">↑</kbd> <kbd className="border rounded px-1">↓</kbd> to navigate</span>
          <span>Press <kbd className="border rounded px-1 font-bold">ENTER</kbd> to select</span>
        </div>
      </div>
    </div>
  );
};
