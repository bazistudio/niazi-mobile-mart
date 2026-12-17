'use client';

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { CategoryFilterBar } from './CategoryFilterBar';
import { ProductCardGrid } from './ProductCardGrid';
import { CartPanel } from './CartPanel';
import { PosCustomerLedgerPanel } from './PosCustomerLedgerPanel';
import { InvoiceLookupModal } from './modals/InvoiceLookupModal';
import { useInventoryStore } from '@/features/inventory/core/inventory.store';
import { productService } from '@/features/inventory/services/product.service';
import type { InventoryProduct } from '@/features/inventory/types';
import { usePosStore } from '../store/usePosStore';
import { DBInventory } from '@/types/db.types';
import { useBarcodeScanner } from '../hooks/useBarcodeScanner';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { salesApi } from '@/services/sales.api';
import { tauriClient } from '@/lib/tauri/tauriClient';
import { useInventoryRealtimeSync } from '@/features/inventory/hooks/useInventoryRealtimeSync';
import toast from 'react-hot-toast';

export interface SaleWorkspaceProps {
  domain?: 'products' | 'accessories';
}

export const SaleWorkspace: React.FC<SaleWorkspaceProps> = ({ domain = 'products' }) => {
  const [isInvoiceLookupOpen, setInvoiceLookupOpen] = useState(false);
  const [invoiceLookupHeading, setInvoiceLookupHeading] = useState<string | undefined>(undefined);
  const [isSaleSuccess, setIsSaleSuccess] = useState(false);
  // Mobile panel toggle: 'cart' | 'customer'
  const [mobilePanel, setMobilePanel] = useState<'cart' | 'customer'>('cart');

  const activeShopId = useOrganizationStore((s) => s.activeShop?._id || s.activeShopId);
  const storeProducts = useInventoryStore((s) => s.products);
  const storeInventoryStatus = useInventoryStore((s) => s.status);
  const fetchProducts = useInventoryStore((s) => s.fetchProducts);
  const setDomainProducts = usePosStore((s) => s.setDomainProducts);

  const [accessoriesProducts, setAccessoriesProducts] = useState<InventoryProduct[]>([]);
  const [accessoriesStatus, setAccessoriesStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');

  const products = domain === 'accessories' ? accessoriesProducts : storeProducts;
  const inventoryStatus = domain === 'accessories' ? accessoriesStatus : storeInventoryStatus;

  // O(1) barcode/SKU lookup index — rebuilt only when products array changes
  const barcodeIndex = useMemo(() => {
    const idx = new Map<string, (typeof products)[0]>();
    for (const p of products) {
      if (p.barcode) idx.set(p.barcode.toLowerCase(), p);
      if (p.sku) idx.set(p.sku.toLowerCase(), p);
    }
    return idx;
  }, [products]);

  // Scanner queue: holds scans that arrive before products are loaded (FIFO order)
  const pendingScanQueueRef = useRef<string[]>([]);
  const isDrainingRef = useRef<boolean>(false);
  const addToCart = usePosStore((s) => s.addToCart);
  const loadInvoice = usePosStore((s) => s.loadInvoice);
  const activeSession = usePosStore((s) => s.saleTabs.find(t => t.id === s.activeTabId));
  const isReturnMode = activeSession?.mode === 'replace';

  // Track a prefill value that the scanner or external caller wants to seed into the modal
  const [invoiceLookupPrefill, setInvoiceLookupPrefill] = useState<string | undefined>(undefined);

  /**
   * Hardware Barcode Scanner Handler
   * Direct-to-Cart Flow:
   * 1. If scanned code matches an invoice pattern/suffix:
   *    Directly queries salesApi. If a unique matching invoice is found,
   *    fetches the full invoice lines and loads all items straight into the POS cart!
   *    If not found or ambiguous, falls back to opening InvoiceLookupModal pre-filled.
   * 2. Otherwise matches against product barcodes/SKU and adds product to cart.
   */
  const handleScanComplete = useCallback(
    async (scannedCode: string) => {
      const trimmed = scannedCode.trim();
      if (!trimmed || trimmed.length < 2) return;

      // --- Route 1: Invoice / Voucher barcode ---
      // Strip optional Code-39 barcode asterisks (* ... *) before matching
      const cleanedScan = trimmed.replace(/^\*+\s*|\s*\*+$/g, '').trim();
      // Matches standard formats:
      //  - ORD-..., RET-..., VCH-...
      //  - MAIN-U01-..., MAIN-POS-..., LHR-..., etc. (branch-user-date format)
      //  - INV-..., TP-...
      //  - 4-to-8 digit numeric invoice/voucher suffixes (e.g. 001087, 002045, 000016)
      const isInvoiceCode =
        /^(ORD|RET|INV|TP|VCH|MAIN|BRANCH|[A-Z0-9]{2,8}-(?:U\d|POS|VCH))/i.test(cleanedScan) ||
        /^\d{4,8}$/.test(cleanedScan);

      if (isInvoiceCode) {
        const query = cleanedScan.toUpperCase();
        try {
          // PERF-B: Single HTTP call returns sale/voucher header + lines + payments combined.
          // Replaces the previous 3-call chain (getOrders → getOrderById → getSaleLines).
          const full = await tauriClient.saleGetInvoiceFull(query, activeShopId);

          if (full) {
            // Map to the Order shape loadInvoice() expects (same as salesApi.mapSaleToOrder)
            const { sale, lines, payments } = full;
            const rawFull = full as any;
            const rawSale = sale as any;
            const isVoucher =
              rawFull.source_type === 'VOUCHER' ||
              rawSale.source_type === 'VOUCHER' ||
              Boolean(rawFull.voucher);
            const orderLines = lines.map((l: any) => ({
              id: l.id,
              productId: l.product_id,
              productName: l.product_name_snapshot,
              sku: l.sku_snapshot,
              unitPrice: l.unit_price,
              costPrice: l.cost_price_snapshot,
              quantity: l.quantity,
              discount: l.discount,
              lineTotal: l.line_total,
              lineType: l.line_type ?? 'PRODUCT',
              specs: l.specs,
            }));
            const orderPayments = payments.map((p: any) => ({
              id: p.id,
              method: p.payment_method,
              amount: p.amount,
              referenceNumber: p.reference_number,
              notes: p.notes,
            }));
            const fullOrder = {
              id: sale.id,
              _id: sale.id,
              orderNumber: sale.invoice_number,
              invoiceNumber: sale.invoice_number,
              transactionId: sale.invoice_number,
              branchId: sale.branch_id,
              customerId: sale.customer_id,
              customerName: sale.customer_name_snapshot,
              subtotal: sale.subtotal,
              discount: sale.discount,
              totalAmount: sale.total_amount,
              paidAmount: sale.paid_amount,
              changeAmount: sale.change_amount,
              paymentStatus: sale.payment_status,
              status: sale.sale_status,
              items: orderLines,
              payments: orderPayments,
              createdAt: sale.created_at,
              sourceType: isVoucher ? ('VOUCHER' as const) : ('SALE' as const),
              returnableQty: rawSale.returnable_qty,
              voucher: rawFull.voucher ?? undefined,
            };
            loadInvoice(fullOrder);
            toast.success(
              isVoucher
                ? `Voucher ${sale.invoice_number || query} loaded!`
                : `Invoice ${sale.invoice_number || query} loaded!`,
              {
                icon: isVoucher ? '🎟️' : '🛒',
                duration: 3500,
              }
            );
            return;
          }
        } catch (err: any) {
          console.error('[SaleWorkspace] Fast invoice lookup failed:', err);
          const msg = String(err?.message ?? '');
          const isAmbiguous = err?.status === 409 || /ambiguous/i.test(msg);
          if (isAmbiguous) {
            window.dispatchEvent(
              new CustomEvent('pos:open-invoice-lookup', {
                detail: { prefill: query },
              })
            );
            toast(`Multiple invoices match ${query} — select the exact invoice`, {
              icon: '🔍',
              duration: 3500,
            });
            return;
          }
        }

        // Fallback: not found — open InvoiceLookupModal pre-filled so operator can inspect/correct
        window.dispatchEvent(
          new CustomEvent('pos:open-invoice-lookup', {
            detail: { prefill: query },
          })
        );
        toast(`Invoice ${query} not found — opening search`, { icon: '🔍', duration: 2500 });
        return;
      }

      // --- Route 2: Product barcode / SKU ---
      // If catalog is still loading, buffer into FIFO queue instead of failing with false "not found"
      if (inventoryStatus !== 'success') {
        pendingScanQueueRef.current.push(trimmed);
        toast(`Catalog loading... queued barcode: ${trimmed}`, {
          icon: '⏳',
          duration: 2000,
          id: `queue-${trimmed}`,
        });
        return;
      }

      // PERF-A3: O(1) hash lookup instead of O(n) linear scan across all products
      const matchedProduct = barcodeIndex.get(trimmed.toLowerCase());

      if (matchedProduct) {
        const isOutOfStock = (matchedProduct.stock || 0) <= 0;
        if (!isReturnMode && isOutOfStock) {
          toast.error(`Out of stock: ${matchedProduct.name}`);
          return;
        }

        const specParts = [
          matchedProduct.category && matchedProduct.category !== '-' && matchedProduct.category.toLowerCase() !== 'uncategorized' ? matchedProduct.category : '',
          matchedProduct.quality && matchedProduct.quality !== '-' ? matchedProduct.quality : '',
          matchedProduct.color && matchedProduct.color !== '-' ? matchedProduct.color : '',
          matchedProduct.brand && matchedProduct.brand !== '-' ? matchedProduct.brand : '',
          matchedProduct.company && matchedProduct.company !== '-' ? matchedProduct.company : '',
        ].filter(p => Boolean(p && String(p).trim().length > 0));
        const specsSnapshot = specParts.length > 0 ? specParts.join(' • ') : undefined;

        const dbProduct: DBInventory = {
          id: matchedProduct.id || (matchedProduct as any)._id,
          sku: matchedProduct.sku || '',
          barcode: matchedProduct.barcode || '',
          name: matchedProduct.name,
          costPrice: matchedProduct.purchasePrice ?? (matchedProduct as any).costPrice ?? 0,
          salePrice: matchedProduct.price ?? (matchedProduct as any).salePrice ?? 0,
          stock: matchedProduct.stock ?? 0,
          reservedStock: 0,
          lastUpdated: Date.now(),
          specs: specsSnapshot,
        };

        addToCart(dbProduct, isReturnMode);
        toast.success(`Scanned: ${matchedProduct.name}`, { icon: '🏷️', duration: 2000 });
      } else {
        toast.error(`Barcode not found: ${trimmed}`, { duration: 3000 });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [barcodeIndex, products, isReturnMode, addToCart, loadInvoice, activeShopId]
  );

  // Listen for custom event to open invoice lookup from extra actions toolbar or scanner
  useEffect(() => {
    const handleOpenLookup = (e: Event) => {
      // Read optional heading and prefill from event detail
      // SCANNER-FIX-02: detail.prefill carries the ORD-NNNNN string when scanner fires this event
      const detail = (e as CustomEvent<{ heading?: string; prefill?: string; directLoad?: boolean }>).detail;
      if (detail?.directLoad && detail?.prefill) {
        handleScanComplete(detail.prefill);
        return;
      }
      setInvoiceLookupHeading(detail?.heading);
      setInvoiceLookupPrefill(detail?.prefill);
      setInvoiceLookupOpen(true);
    };
    window.addEventListener('pos:open-invoice-lookup', handleOpenLookup);

    // Deterministic handoff: consume any pending invoice scan queued by GlobalBarcodeRouter
    try {
      const rawPending = sessionStorage.getItem('nmm:pending-invoice-scan');
      if (rawPending) {
        sessionStorage.removeItem('nmm:pending-invoice-scan');
        const pending = JSON.parse(rawPending) as {
          prefill?: string;
          directLoad?: boolean;
          ts?: number;
        };
        const isFresh = typeof pending.ts === 'number' && Date.now() - pending.ts < 15000;
        if (isFresh && pending.prefill) {
          if (pending.directLoad) {
            handleScanComplete(pending.prefill);
          } else {
            setInvoiceLookupPrefill(pending.prefill);
            setInvoiceLookupOpen(true);
          }
        }
      }
    } catch {
      // Ignore storage read errors
    }

    return () => window.removeEventListener('pos:open-invoice-lookup', handleOpenLookup);
  }, [handleScanComplete]);

  // Listen for sale completion to trigger green animated border
  useEffect(() => {
    const handleSaleDone = () => {
      setIsSaleSuccess(true);
      setTimeout(() => setIsSaleSuccess(false), 3500);
    };
    window.addEventListener('pos:sale-completed', handleSaleDone);
    return () => window.removeEventListener('pos:sale-completed', handleSaleDone);
  }, []);

  // Reload inventory on initial mount and when activeShopId or domain changes
  useEffect(() => {
    // Clear pending scanner queue when branch/shop or domain changes to avoid cross-branch/domain replay
    pendingScanQueueRef.current = [];
    isDrainingRef.current = false;

    if (domain === 'accessories') {
      let cancelled = false;
      setAccessoriesStatus('loading');
      setAccessoriesProducts([]);
      setDomainProducts([]);
      productService
        .getProducts({ page: 1, limit: 500, domain: 'accessories' })
        .then((res) => {
          if (cancelled) return;
          setAccessoriesProducts(res.products);
          setDomainProducts(res.products);
          setAccessoriesStatus('success');
        })
        .catch(() => {
          if (cancelled) return;
          setAccessoriesProducts([]);
          setDomainProducts([]);
          setAccessoriesStatus('error');
        });
      return () => {
        cancelled = true;
      };
    }

    setDomainProducts(null);
    fetchProducts();
  }, [fetchProducts, activeShopId, domain, setDomainProducts]);

  // PERF-D: Subscribe to WebSocket realtime hints for live stock updates
  useInventoryRealtimeSync();

  // PERF-A6: Drain queued scanner input in FIFO order once products are loaded
  // If the scanner fires before products are ready, scans are buffered in pendingScanQueueRef.
  useEffect(() => {
    if (inventoryStatus === 'success' && pendingScanQueueRef.current.length > 0 && !isDrainingRef.current) {
      isDrainingRef.current = true;
      const itemsToDrain = [...pendingScanQueueRef.current];
      pendingScanQueueRef.current = [];

      // Drain sequentially in FIFO order
      for (const queued of itemsToDrain) {
        handleScanComplete(queued);
      }
      isDrainingRef.current = false;
    }
  }, [inventoryStatus, handleScanComplete]);

  // Activate headless barcode scanner
  // Activate headless barcode scanner (disabled when InvoiceLookupModal is open to prevent duplicate processing)
  useBarcodeScanner({ onScan: handleScanComplete, enabled: !isInvoiceLookupOpen });

  return (
    <main className="flex-1 flex flex-col min-h-0 bg-background overflow-hidden p-2 sm:p-3 gap-2 select-none">
      {/* Mobile Panel Toggle Strip — hidden on lg+ (desktop uses side-by-side columns) */}
      <div className="lg:hidden flex shrink-0 rounded-xl overflow-hidden border border-border shadow-xs">
        <button
          type="button"
          onClick={() => setMobilePanel('cart')}
          className={`flex-1 py-2 text-xs font-black uppercase tracking-wider transition-colors ${
            mobilePanel === 'cart'
              ? 'bg-primary text-white'
              : 'bg-surface text-text-secondary hover:bg-surface-hover'
          }`}
        >
          🛒 POS Cart
        </button>
        <button
          type="button"
          onClick={() => setMobilePanel('customer')}
          className={`flex-1 py-2 text-xs font-black uppercase tracking-wider transition-colors ${
            mobilePanel === 'customer'
              ? 'bg-primary text-white'
              : 'bg-surface text-text-secondary hover:bg-surface-hover'
          }`}
        >
          👤 Customer
        </button>
      </div>

      {/* Main Dual-Column Content: Left 2/3 (8 cols) & Right 1/3 (4 cols) */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-3 min-h-0 overflow-hidden">
        {/* Left 2/3: Full-Width POS Cart Workspace */}
        {/* On mobile: only visible when mobilePanel === 'cart' */}
        <div className={`lg:col-span-8 min-h-0 overflow-hidden ${
          mobilePanel === 'cart' ? 'flex flex-col' : 'hidden lg:flex lg:flex-col'
        }`}>
          <CartPanel isSaleSuccess={isSaleSuccess} />
        </div>

        {/* Right 1/3: Customer & Ledger Panel */}
        {/* On mobile: only visible when mobilePanel === 'customer' */}
        <div className={`lg:col-span-4 min-h-0 overflow-hidden ${
          mobilePanel === 'customer' ? 'flex flex-col' : 'hidden lg:flex lg:flex-col'
        }`}>
          <PosCustomerLedgerPanel isSaleSuccess={isSaleSuccess} />
        </div>
      </div>

      {/* Invoice Lookup Modal for Return by Invoice action and scanner invoice routing */}
      {isInvoiceLookupOpen && (
        <InvoiceLookupModal
          isOpen={isInvoiceLookupOpen}
          onClose={() => {
            setInvoiceLookupOpen(false);
            setInvoiceLookupHeading(undefined);
            setInvoiceLookupPrefill(undefined);
          }}
          heading={invoiceLookupHeading}
          initialSearchTerm={invoiceLookupPrefill}
        />
      )}
    </main>
  );
};

export default SaleWorkspace;