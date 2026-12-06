import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { X, CreditCard, Banknote, Smartphone } from 'lucide-react';
import { DBCustomer } from '@/types/db.types';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ledgerApi } from '@/services/ledger.api';
import { accountsApi, SelectableAccount } from '@/services/accounts.api';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { invalidateQueries } from '@/lib/react-query/invalidate';
import { usePrintStore } from '@/lib/printer';
import { usePrinterStore } from '@/features/settings/printer/store/printer.store';
import { printFormatter } from '@/features/settings/printer/utils/printFormatter';
import { useOrganizationStore } from '@/store/useOrganizationStore';

interface ReceivePaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  customer: DBCustomer | null;
  onPaymentSuccess?: () => void;
}

export const ReceivePaymentModal = ({ isOpen, onClose, customer, onPaymentSuccess }: ReceivePaymentModalProps) => {
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('Cash');
  const [accounts, setAccounts] = useState<SelectableAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');

  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const activeShopId = useOrganizationStore(
    (s) => s.activeShopId || s.activeShop?._id || s.activeShop?.id || null
  );
  const { openPreview } = usePrintStore();
  const { settings, shopHeader, isHydrated, fetchSettings } = usePrinterStore();

  React.useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  React.useEffect(() => {
    if (!isOpen) return;
    accountsApi.listSelectableAccounts()
      .then((list) => setAccounts(list))
      .catch(() => setAccounts([]));
  }, [isOpen]);

  const paymentMutation = useMutation({
    mutationFn: ledgerApi.recordPayment,
    onSuccess: (data: any) => {
      invalidateQueries.customers(queryClient, user);
      invalidateQueries.ledger(queryClient, user, 'CUSTOMER', customer?.id);
      queryClient.invalidateQueries({ queryKey: ['accounts'] });
      queryClient.invalidateQueries({ queryKey: ['history'] });
      setAmount('');
      setSelectedAccountId('');
      // Attempt to Print Receipt automatically
      if (isHydrated && settings && shopHeader && data?.data?.paymentId) {
        // Construct a mock ledger object since the backend just returns IDs right now
        // Ideally we fetch the full ledger object, or construct it from the inputs
        const payAmount = Number(amount) || 0;
        const newBal = typeof data?.data?.newBalance === 'number'
          ? data.data.newBalance
          : (typeof (customer as any)?.balance === 'number' ? (customer as any).balance - payAmount : ((customer as any)?.currentBalance ?? 0));
        const prevBal = typeof data?.data?.newBalance === 'number'
          ? data.data.newBalance + payAmount
          : ((customer as any)?.balance ?? (customer as any)?.currentBalance ?? (newBal + payAmount));

        const mockLedger = {
          transactionId: data.data.receiptNumber || data.data.paymentId,
          receiptNumber: data.data.receiptNumber,
          createdAt: new Date().toISOString(),
          customerId: customer,
          customerName: customer?.name,
          customer: customer,
          type: 'payment',
          amount: payAmount,
          debitAccount: method.toLowerCase() === 'bank transfer' ? 'bank' : method.toLowerCase(),
          description: `Payment Received (${method})`,
          previousBalance: prevBal,
          currentBalance: newBal,
          newBalance: newBal,
        };
        const html = printFormatter.formatPaymentReceipt(mockLedger, settings, shopHeader);
        openPreview({ html, documentType: 'PaymentReceipt', referenceId: data.data.paymentId, title: 'Payment Receipt' });
      }

      onClose();
      if (onPaymentSuccess) {
        onPaymentSuccess();
      }
    },
    onError: (err: any) => {
      console.error('Failed to save payment', err);
      toast.error(err.response?.data?.message || 'Failed to save payment');
    }
  });

  if (!isOpen || !customer) return null;

  const isCash = method.toLowerCase() === 'cash';

  const handleSave = async () => {
    if (!amount || isNaN(Number(amount))) return;

    if (!activeShopId) {
      toast.error('No branch selected. Please select a branch before recording a payment.');
      return;
    }
    if (!isCash && !selectedAccountId) {
      toast.error(`Please select a business account for ${method} receipt.`);
      return;
    }
    paymentMutation.mutate({
      partyId: customer?.id,
      partyType: 'CUSTOMER',
      amount: Number(amount),
      method: method.toLowerCase() === 'bank transfer' ? 'bank' : method.toLowerCase() as any,
      branchId: activeShopId || null,
      accountId: isCash ? null : selectedAccountId,
    });
  };

  const isSaving = paymentMutation.isPending;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-xl w-full max-w-md overflow-hidden animate-in fade-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-gray-800">
          <h3 className="text-lg font-bold text-gray-900 dark:text-white">Receive Payment</h3>
          <button            onClick={onClose}
            className="text-gray-400 hover:text-gray-500 dark:hover:text-gray-300 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-6">
          {/* Customer Info */}
          <div className="bg-gray-50 dark:bg-gray-800/50 p-4 rounded-xl border border-gray-100 dark:border-gray-800 flex justify-between items-center">
            <div>
              <p className="text-sm text-gray-500 dark:text-gray-400">Customer</p>
              <p className="font-semibold text-gray-900 dark:text-white">{customer?.name}</p>
            </div>
            <div className="text-right">
              <p className="text-sm text-gray-500 dark:text-gray-400">Outstanding</p>
              <p className="font-bold text-red-600 dark:text-red-400">Rs {customer.currentBalance.toLocaleString()}</p>
            </div>
          </div>

          {/* Amount Input */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
              Amount Received
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <span className="text-gray-500 sm:text-sm">Rs</span>
              </div>
              <input
                type="number"
                className="block w-full pl-9 pr-3 py-3 border border-gray-300 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#006970] focus:border-transparent text-lg font-semibold transition-colors"
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleSave();
                  }
                }}
                autoFocus
              />
            </div>
          </div>

          {/* Payment Method */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
              Payment Method
            </label>
            <div className="grid grid-cols-2 gap-3">
              {[
                { name: 'Cash', icon: Banknote },
                { name: 'Bank Transfer', icon: CreditCard },
                { name: 'Easypaisa', icon: Smartphone },
                { name: 'JazzCash', icon: Smartphone },
              ].map((m) => {
                const Icon = m.icon;
                const isSelected = method === m.name;
                return (
                  <button
                    key={m.name}
                    onClick={() => setMethod(m.name)}
                    className={`flex items-center gap-2 p-3 rounded-xl border text-sm font-medium transition-all ${
                      isSelected
                        ? 'border-[#006970] bg-[#006970]/5 text-[#006970] dark:border-[#00B4BB] dark:bg-[#00B4BB]/10 dark:text-[#00B4BB]'
                        : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:border-gray-300 dark:hover:border-gray-600'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {m.name}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Business Account Selector for Bank / EasyPaisa / JazzCash */}
          {!isCash && (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                Credit To Business Account ({method})
              </label>
              <select
                value={selectedAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
                className="block w-full px-3 py-2.5 border border-gray-300 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#006970]"
              >
                <option value="">-- Select Business Account --</option>
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} ({acc.account_type}) — {acc.account_number_masked}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 bg-gray-50 dark:bg-gray-800/50 border-t border-gray-200 dark:border-gray-800 flex justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-700 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={!amount || isSaving}
            className="px-6 py-2 text-sm font-medium text-white bg-[#006970] hover:bg-[#00585e] rounded-lg shadow-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {isSaving ? 'Saving...' : 'Save Payment'}
          </button>
        </div>

      </div>
    </div>
  );
};
