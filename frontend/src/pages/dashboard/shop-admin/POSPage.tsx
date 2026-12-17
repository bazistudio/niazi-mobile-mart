import React, { useEffect, useRef, useState } from 'react';
import { PosHeader } from '@/features/pos/components/PosHeader';
import { SaleWorkspace } from '@/features/pos/components/SaleWorkspace';
import { ReturnOverflowModal } from '@/features/pos/components/ReturnOverflowModal';
import { InvoiceReceipt } from '@/features/pos/components/invoice/InvoiceReceipt';
import { usePosStore } from '@/features/pos/store/usePosStore';
import { toast } from 'react-hot-toast';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { Store, Headphones } from 'lucide-react';

export interface POSPageProps {
  domain?: 'products' | 'accessories';
}

export function POSPage({ domain = 'products' }: POSPageProps) {
  const { saleTabs, selectPosDomain } = usePosStore();
  const { viewMode } = useOrganizationStore();
  const [mounted, setMounted] = useState(false);
  const notified = useRef(false);

  // Sync POS store domain & isolated session on mount or domain change
  useEffect(() => {
    selectPosDomain(domain);
  }, [domain, selectPosDomain]);

  // Fix hydration mismatch by only rendering after mount, and handle recovery toast
  // Global POS Keyboard Shortcuts
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // 1. Ctrl + Enter -> Focus SALE Button
      if (e.ctrlKey && e.key === 'Enter') {
        e.preventDefault();
        const saleBtn = document.getElementById('pos-btn-sale');
        if (saleBtn) {
          saleBtn.focus();
        }
        return;
      }

      // 2. Ctrl + Shift + C -> Focus Customer Search & Select
      if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('pos:focus-customer-search'));
        return;
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  useEffect(() => {
    setMounted(true);
    
    if (!notified.current) {
      notified.current = true;
      // If we boot up and there is more than 1 tab, OR the 1 tab has items, we consider it a recovery
      const hasRecoveredData = saleTabs.length > 1 || saleTabs[0].cart.length > 0 || saleTabs[0].status !== 'draft';
      if (hasRecoveredData) {
        toast.success(`Recovered Previous POS Session (${saleTabs.length} active sales restored)`, {
          duration: 1500,
          position: 'bottom-center',
          style: {
            background: '#006970',
            color: '#fff',
            fontWeight: '600'
          }
        });
      }
    }
  }, [saleTabs]);

  if (!mounted) return null;

  if (viewMode === 'organization') {
    return (
      <div className="flex flex-col items-center justify-center flex-1 h-full w-full bg-gray-50 dark:bg-gray-900">
        <Store className="w-16 h-16 text-gray-400 mb-4" />
        <h2 className="text-xl font-bold text-gray-700 dark:text-gray-200">Select a shop to start selling</h2>
        <p className="text-gray-500 mt-2">The POS system requires a specific shop context.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 h-full w-full min-h-0 relative">
      {domain === 'accessories' && (
        <div className="flex items-center justify-between px-4 py-1.5 bg-[#006970] text-white text-xs font-semibold shrink-0">
          <div className="flex items-center gap-2">
            <Headphones className="w-3.5 h-3.5" />
            <span>Accessories POS — Accessories-Only Catalog &amp; Checkout</span>
          </div>
          <span className="opacity-85">Domain: ACC</span>
        </div>
      )}
      <PosHeader />
      <SaleWorkspace domain={domain} />
      <ReturnOverflowModal />
      <InvoiceReceipt />
    </div>
  );
}

export default POSPage;
