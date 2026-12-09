import React, { useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useBarcodeScanner } from '@/features/pos/hooks/useBarcodeScanner';
import toast from 'react-hot-toast';

/**
 * GlobalBarcodeRouter
 * Intercepts scanned invoice barcodes from ANY page across the application.
 * When an invoice barcode is scanned:
 * 1. If user is NOT on POS page, navigates instantly to /dashboard/shop-admin/pos.
 * 2. Emits 'pos:open-invoice-lookup' event with the scanned invoice number.
 * 3. Opens the Invoice Lookup / Return modal with the invoice pre-loaded and ready.
 */
export const PENDING_INVOICE_SCAN_KEY = 'nmm:pending-invoice-scan';

export const GlobalBarcodeRouter: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();

  const handleGlobalScan = (scannedCode: string) => {
    const trimmed = scannedCode.trim();
    if (!trimmed || trimmed.length < 2) return;

    // Strip optional Code-39 barcode asterisks (* ... *) before matching
    const cleaned = trimmed.replace(/^\*+\s*|\s*\*+$/g, '').trim();
    if (!cleaned || cleaned.length < 2) return;

    // Check if scanned code is an Invoice / Return / Voucher pattern or 4-8 digit suffix
    const isInvoiceCode =
      /^(ORD|RET|INV|TP|VCH|MAIN|BRANCH|[A-Z0-9]{2,8}-(?:U\d|POS|VCH))/i.test(cleaned) ||
      /^\d{4,8}$/.test(cleaned);

    if (isInvoiceCode) {
      const codeUpper = cleaned.toUpperCase();
      const currentPath = location.pathname;

      if (!currentPath.includes('/dashboard/shop-admin/pos')) {
        toast.success(`Invoice scanned: ${codeUpper} — Navigating to POS...`, {
          icon: '🧾',
          duration: 3000,
        });

        // Deterministic handoff: persist pending scan before navigating so SaleWorkspace
        // consumes it immediately upon mount without any fragile setTimeout race.
        try {
          sessionStorage.setItem(
            PENDING_INVOICE_SCAN_KEY,
            JSON.stringify({ prefill: codeUpper, directLoad: true, ts: Date.now() })
          );
        } catch {
          // Fallback if sessionStorage is unavailable
        }

        navigate('/dashboard/shop-admin/pos');
      } else {
        // Already on POS page: dispatch event directly
        window.dispatchEvent(
          new CustomEvent('pos:open-invoice-lookup', {
            detail: { prefill: codeUpper, directLoad: true },
          })
        );
        toast(`Invoice scanned: ${codeUpper}`, { icon: '🧾', duration: 2500 });
      }
    }
  };

  // Only active globally when outside the POS page so SaleWorkspace handles POS-level scans
  const isPosPage = location.pathname.includes('/dashboard/shop-admin/pos');
  useBarcodeScanner({
    onScan: handleGlobalScan,
    enabled: !isPosPage,
  });

  return null;
};

