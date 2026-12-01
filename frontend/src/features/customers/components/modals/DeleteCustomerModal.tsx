'use client';

import React, { useState, useCallback } from 'react';
import { X, ShieldAlert, Ban, AlertTriangle, Hash, CheckCircle2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { settingsApi } from '@/features/settings/services/settings.api';
import { customerApi } from '@/services/customer.api';
import type { DBCustomer } from '@/types/db.types';

type Stage = 'authorize' | 'confirm';

interface BlockCustomerModalProps {
  isOpen: boolean;
  onClose: () => void;
  customer: DBCustomer | null;
  onSuccess: () => void;
  mode?: 'block' | 'unblock';
}

export const BlockCustomerModal: React.FC<BlockCustomerModalProps> = ({
  isOpen,
  onClose,
  customer,
  onSuccess,
  mode = 'block',
}) => {
  const [stage, setStage] = useState<Stage>('authorize');
  const [credTab, setCredTab] = useState<'password' | 'pin'>('password');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  const resetState = useCallback(() => {
    setStage('authorize');
    setCredTab('password');
    setPassword('');
    setPin('');
    setAuthError(null);
    setIsVerifying(false);
    setIsProcessing(false);
  }, []);

  const handleClose = useCallback(() => {
    resetState();
    onClose();
  }, [resetState, onClose]);

  // Stage 1 — verify admin credential (password or PIN)
  const handleVerifyPassword = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setAuthError(null);

      if (credTab === 'pin') {
        if (!pin.trim() || !/^\d{4}$/.test(pin.trim())) {
          setAuthError('Please enter your 4-digit administrator PIN.');
          return;
        }
      } else {
        if (!password.trim()) {
          setAuthError('Please enter your administrator password.');
          return;
        }
      }

      setIsVerifying(true);
      try {
        await settingsApi.verifyAdminCredential(
          credTab === 'pin' ? { admin_pin: pin.trim() } : { admin_password: password.trim() }
        );
        // Credential verified — advance to final confirmation
        setStage('confirm');
      } catch (err: any) {
        const msg = err?.message ?? '';
        if (msg.includes('LOCKED_OUT') || msg.includes('locked')) {
          setAuthError('Too many failed attempts. PIN entry locked for 5 minutes.');
        } else if (msg.includes('NO_PIN_CONFIGURED')) {
          setAuthError('No PIN is configured on this admin account. Use password instead.');
        } else {
          setAuthError(credTab === 'pin' ? 'Incorrect administrator PIN.' : 'Incorrect administrator password.');
        }
      } finally {
        setIsVerifying(false);
      }
    },
    [credTab, password, pin]
  );

  // Stage 2 — final explicit block or unblock
  const handleToggleBlock = useCallback(async () => {
    if (!customer) return;

    setIsProcessing(true);
    try {
      const customerId = customer.id ?? customer._id;
      const credential = credTab === 'pin'
        ? { admin_pin: pin.trim() }
        : { admin_password: password.trim() };

      if (mode === 'unblock') {
        await customerApi.unblockCustomer(customerId, credential);
        toast.success(`Customer "${customer.name}" has been unblocked and reactivated successfully.`);
      } else {
        await customerApi.blockCustomer(customerId, credential);
        toast.success(
          `Customer "${customer.name}" has been blocked. Ledger history & balances remain preserved.`
        );
      }
      resetState();
      onSuccess();
      onClose();
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : `Failed to ${mode} customer.`;
      toast.error(errMsg);
    } finally {
      setIsProcessing(false);
    }
  }, [customer, mode, credTab, password, pin, resetState, onSuccess, onClose]);

  if (!isOpen || !customer) return null;

  const isBlock = mode === 'block';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
      <div
        className="w-full max-w-md bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-gray-100 dark:border-gray-800 overflow-hidden transform transition-all"
        role="dialog"
        aria-modal="true"
        aria-labelledby="block-customer-title"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-gray-100 dark:border-gray-800">
          <div className="flex items-center gap-3">
            <div className={`p-2.5 rounded-xl ${isBlock ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400' : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400'}`}>
              {isBlock ? <Ban className="w-5 h-5" /> : <CheckCircle2 className="w-5 h-5" />}
            </div>
            <div>
              <h3 id="block-customer-title" className="font-bold text-gray-900 dark:text-white text-base">
                {isBlock ? 'Block Customer' : 'Unblock Customer'}
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                ADMIN Authorization Gate
              </p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            aria-label="Close dialog"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6">
          {stage === 'authorize' ? (
            <form onSubmit={handleVerifyPassword} className="space-y-4">
              <div className="p-4 bg-amber-50 dark:bg-amber-950/30 rounded-xl border border-amber-200 dark:border-amber-800/40 text-amber-900 dark:text-amber-200 text-sm">
                <div className="flex items-start gap-3">
                  <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold">Security Verification:</span> You are about to {isBlock ? 'block' : 'unblock'}{' '}
                    <span className="font-bold underline">{customer.name}</span>. Verify your administrator credential to proceed.
                  </div>
                </div>
              </div>

              {/* Credential tab switcher */}
              <div className="flex rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                <button
                  type="button"
                  onClick={() => { setCredTab('password'); setAuthError(null); }}
                  className={`flex-1 py-2 text-xs font-bold uppercase tracking-wider transition-colors ${ credTab === 'password' ? 'bg-amber-600 text-white' : 'bg-gray-50 dark:bg-gray-800 text-gray-500 hover:text-gray-700 dark:hover:text-gray-200' }`}
                >
                  Password
                </button>
                <button
                  type="button"
                  onClick={() => { setCredTab('pin'); setAuthError(null); }}
                  className={`flex-1 py-2 text-xs font-bold uppercase tracking-wider transition-colors flex items-center justify-center gap-1.5 ${ credTab === 'pin' ? 'bg-amber-600 text-white' : 'bg-gray-50 dark:bg-gray-800 text-gray-500 hover:text-gray-700 dark:hover:text-gray-200' }`}
                >
                  <Hash className="w-3.5 h-3.5" /> PIN
                </button>
              </div>

              {credTab === 'password' ? (
                <div>
                  <label className="block text-xs font-bold text-gray-700 dark:text-gray-300 uppercase tracking-wider mb-2">
                    Admin Password
                  </label>
                  <input
                    type="password"
                    autoFocus
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your administrator password"
                    disabled={isVerifying}
                    className="w-full px-4 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 transition-all outline-none"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-bold text-gray-700 dark:text-gray-300 uppercase tracking-wider mb-2">
                    Admin PIN (4 digits)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    pattern="\d{4}"
                    maxLength={4}
                    autoFocus
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                    placeholder="••••"
                    disabled={isVerifying}
                    className="w-full px-4 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-gray-900 dark:text-white text-sm text-center tracking-[0.5em] focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 transition-all outline-none"
                  />
                </div>
              )}
              {authError && (
                <p className="text-xs text-red-600 dark:text-red-400 font-medium">
                  {authError}
                </p>
              )}

              <div className="flex items-center justify-end gap-3 pt-3">
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isVerifying}
                  className="px-4 py-2 text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-xl transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isVerifying || (credTab === 'password' ? !password.trim() : pin.length !== 4)}
                  className={`px-5 py-2 text-sm font-bold text-white ${isBlock ? 'bg-amber-600 hover:bg-amber-700' : 'bg-emerald-600 hover:bg-emerald-700'} disabled:opacity-50 disabled:cursor-not-allowed rounded-xl shadow-sm transition-all`}
                >
                  {isVerifying ? 'Verifying...' : `Authorize ${isBlock ? 'Block' : 'Unblock'}`}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className={`p-4 rounded-xl border text-sm ${isBlock ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/40 text-amber-900 dark:text-amber-200' : 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/40 text-emerald-900 dark:text-emerald-200'}`}>
                <div className="flex items-start gap-3">
                  {isBlock ? (
                    <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                  ) : (
                    <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <span className="font-bold">Confirmation:</span> Are you sure you want to {isBlock ? 'block' : 'unblock'}{' '}
                    <span className="font-bold underline">{customer.name}</span>?
                    <p className={`mt-2 text-xs ${isBlock ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'}`}>
                      {isBlock ? (
                        <>
                          • The customer will be marked as blocked.<br />
                          • Blocked customers cannot create new credit sales.<br />
                          • All sales history, ledger balances, and audit records remain 100% intact.
                        </>
                      ) : (
                        <>
                          • The customer will be reactivated as an active customer.<br />
                          • They will immediately be available for standard POS sales and credit transactions.
                        </>
                      )}
                    </p>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-3">
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isProcessing}
                  className="px-4 py-2 text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-xl transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleToggleBlock}
                  disabled={isProcessing}
                  className={`px-5 py-2 text-sm font-bold text-white ${isBlock ? 'bg-amber-600 hover:bg-amber-700' : 'bg-emerald-600 hover:bg-emerald-700'} disabled:opacity-50 disabled:cursor-not-allowed rounded-xl shadow-sm transition-all`}
                >
                  {isProcessing ? 'Processing...' : isBlock ? 'Confirm & Block' : 'Confirm & Unblock'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// Backwards-compatible export alias for any legacy imports
export const DeleteCustomerModal = BlockCustomerModal;


