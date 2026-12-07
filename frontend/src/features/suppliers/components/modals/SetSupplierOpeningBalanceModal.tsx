import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { X, Scale } from 'lucide-react';
import { ledgerApi } from '@/services/ledger.api';

interface SetSupplierOpeningBalanceModalProps {
  isOpen: boolean;
  onClose: () => void;
  supplier: { id: string; name: string };
  onSuccess?: () => void;
}

export const SetSupplierOpeningBalanceModal: React.FC<SetSupplierOpeningBalanceModalProps> = ({
  isOpen,
  onClose,
  supplier,
  onSuccess,
}) => {
  const [amount, setAmount] = useState('');
  const [balanceType, setBalanceType] = useState<'PAYABLE' | 'ADVANCE'>('PAYABLE');
  const [notes, setNotes] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  if (!isOpen || !supplier) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const num = Math.round(Number(amount));
    if (!num || num <= 0) {
      toast.error('Please enter a valid positive opening balance amount.');
      return;
    }
    setIsSaving(true);
    try {
      await ledgerApi.setSupplierOpeningBalance(supplier.id, {
        amount: num,
        balance_type: balanceType,
        notes: notes.trim() || null,
      });
      toast.success('Supplier opening balance recorded successfully.');
      setAmount('');
      setNotes('');
      onClose();
      onSuccess?.();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || 'Failed to set supplier opening balance.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-xl w-full max-w-md overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <Scale className="w-5 h-5 text-[#006970]" />
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">Set Supplier Opening Balance</h3>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-500">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          <div className="bg-gray-50 dark:bg-gray-800/60 p-3.5 rounded-xl border border-gray-100 dark:border-gray-800">
            <p className="text-xs text-gray-500 dark:text-gray-400">Supplier</p>
            <p className="font-bold text-gray-900 dark:text-white">{supplier.name}</p>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
              Balance Direction
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setBalanceType('PAYABLE')}
                className={`p-3 rounded-xl border text-left text-xs font-semibold transition-all ${
                  balanceType === 'PAYABLE'
                    ? 'border-orange-500 bg-orange-50 dark:bg-orange-950/30 text-orange-700 dark:text-orange-300'
                    : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
                }`}
              >
                <div className="font-bold">Payable (We Owe)</div>
                <div className="text-[11px] opacity-80 mt-0.5">Increases supplier payable</div>
              </button>
              <button
                type="button"
                onClick={() => setBalanceType('ADVANCE')}
                className={`p-3 rounded-xl border text-left text-xs font-semibold transition-all ${
                  balanceType === 'ADVANCE'
                    ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                    : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
                }`}
              >
                <div className="font-bold">Advance (They Owe)</div>
                <div className="text-[11px] opacity-80 mt-0.5">Credit / advance with supplier</div>
              </button>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Opening Balance Amount (Rs)
            </label>
            <input
              type="number"
              min="1"
              step="1"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 50000"
              className="w-full px-4 py-2.5 rounded-xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-white font-semibold"
              autoFocus
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Notes (Optional)
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Carried forward from previous ledger"
              className="w-full px-4 py-2.5 rounded-xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-sm"
            />
          </div>

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 border border-gray-300 dark:border-gray-700 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving || !amount}
              className="px-5 py-2 text-sm font-bold text-white bg-[#006970] hover:bg-[#00585e] rounded-lg disabled:opacity-50"
            >
              {isSaving ? 'Saving...' : 'Save Opening Balance'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
