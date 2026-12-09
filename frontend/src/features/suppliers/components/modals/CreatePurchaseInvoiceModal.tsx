"use client";

import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  X,
  Plus,
  Trash2,
  FileText,
  Truck,
  Receipt,
  Printer,
  Download,
  Pencil,
  Package,
  CheckCircle2,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { httpClient } from '@/lib/http/httpClient';
import { invalidateQueries } from '@/lib/react-query/invalidate';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { DynamicMasterSelect } from '@/features/inventory/components/master-data/DynamicMasterSelect';
import { useMasterData } from '@/features/inventory/hooks/useMasterData';
import { useInventoryStore } from '@/features/inventory/core/inventory.store';

export interface PurchaseInvoiceItem {
  id: string;
  productName: string;
  quantity: number;
  purchasePrice: number;
  salePrice: number;
  categoryId: string;
  categoryName: string;
  brandId: string;
  brandName: string;
  companyId: string;
  companyName: string;
  colorId: string;
  colorName: string;
  qualityId: string;
  qualityName: string;
}

export type SupplierInvoiceStage = 'DEMAND_DRAFT' | 'RECEIVED_INVENTORY';

export interface SupplierPurchaseInvoiceRecord {
  id: string;
  supplier_id: string;
  supplier_name?: string;
  supplier_invoice_number: string | null;
  invoice_date: string;
  invoice_stage: SupplierInvoiceStage;
  payment_method: 'CASH' | 'BANK' | 'WALLET' | 'CREDIT';
  paid_amount: number;
  pending_amount: number;
  total_amount: number;
  notes: string | null;
  items: PurchaseInvoiceItem[];
  created_at: string;
}

const LOCAL_INVOICES_KEY = 'nmm_supplier_purchase_invoices_drafts';

export function loadLocalSupplierInvoices(): SupplierPurchaseInvoiceRecord[] {
  try {
    const raw = localStorage.getItem(LOCAL_INVOICES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function upsertLocalSupplierInvoice(record: SupplierPurchaseInvoiceRecord) {
  try {
    const existing = loadLocalSupplierInvoices();
    const idx = existing.findIndex((r) => r.id === record.id);
    if (idx >= 0) {
      existing[idx] = record;
    } else {
      existing.unshift(record);
    }
    localStorage.setItem(LOCAL_INVOICES_KEY, JSON.stringify(existing));
  } catch {
    // ignore storage quota errors
  }
}

interface CreatePurchaseInvoiceModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  suppliers: any[];
  defaultSupplierId?: string;
  mode?: 'modal' | 'inline';
  editingInvoice?: SupplierPurchaseInvoiceRecord | null;
  onSaved?: (stage: SupplierInvoiceStage) => void;
  onCancelEdit?: () => void;
}

export const CreatePurchaseInvoiceModal: React.FC<CreatePurchaseInvoiceModalProps> = ({
  isOpen = true,
  onClose,
  suppliers,
  defaultSupplierId = '',
  mode = 'modal',
  editingInvoice = null,
  onSaved,
  onCancelEdit,
}) => {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();

  // Master data for resolving 5 spec labels
  const { options: categoryOptions } = useMasterData('category');
  const { options: brandOptions } = useMasterData('brand');
  const { options: companyOptions } = useMasterData('company');
  const { options: colorOptions } = useMasterData('color');
  const { options: qualityOptions } = useMasterData('quality');

  const resolveName = (options: { id: string; name: string }[], id: string) =>
    options.find((o) => o.id === id)?.name || '';

  // Invoice header state
  const [purchaseMode, setPurchaseMode] = useState<SupplierInvoiceStage>(
    editingInvoice?.invoice_stage || 'RECEIVED_INVENTORY'
  );
  const [supplierId, setSupplierId] = useState(defaultSupplierId);
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'BANK' | 'WALLET' | 'CREDIT'>('CREDIT');
  const [paidAmount, setPaidAmount] = useState('0');
  const [notes, setNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const productNameInputRef = useRef<HTMLInputElement>(null);
  const submissionIdempotencyKeyRef = useRef<string | null>(null);

  // Current product draft form (with 5 inventory specs)
  const catalogProducts = useInventoryStore((s) => s.products);
  const catalogInventory = catalogProducts;
  const fetchProducts = useInventoryStore((s) => s.fetchProducts);
  const fetchInventory = fetchProducts;
  const [showProductSuggestions, setShowProductSuggestions] = useState(false);

  useEffect(() => {
    if (catalogProducts.length === 0) {
      fetchProducts?.();
    }
    const invCount = Array.isArray(catalogInventory)
      ? catalogInventory.length
      : catalogInventory && typeof catalogInventory === 'object'
        ? Object.keys(catalogInventory).length
        : 0;
    if (invCount === 0) {
      fetchInventory?.();
    }
  }, [catalogProducts.length, catalogInventory, fetchProducts, fetchInventory]);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [productName, setProductName] = useState('');

  const stockByProductId = useMemo(() => {
    const map = new Map<string, number>();
    const rows = Array.isArray(catalogInventory)
      ? catalogInventory
      : catalogInventory && typeof catalogInventory === 'object'
        ? Object.values(catalogInventory as Record<string, any>)
        : [];
    for (const inv of rows) {
      if (inv && inv.product_id) {
        map.set(inv.product_id, (map.get(inv.product_id) ?? 0) + Number(inv.quantity ?? 0));
      }
    }
    return map;
  }, [catalogInventory]);

  const productSuggestions = useMemo(() => {
    const q = productName.trim().toLowerCase();
    if (!q) return catalogProducts.slice(0, 8);
    return catalogProducts
      .filter((p) => p.name.toLowerCase().includes(q) || (p.sku && p.sku.toLowerCase().includes(q)))
      .slice(0, 8);
  }, [catalogProducts, productName]);
  const [quantity, setQuantity] = useState('1');
  const [purchasePrice, setPurchasePrice] = useState('');
  const [salePrice, setSalePrice] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [brandId, setBrandId] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [colorId, setColorId] = useState('');
  const [qualityId, setQualityId] = useState('');

  // Right-side added products list
  const [items, setItems] = useState<PurchaseInvoiceItem[]>([]);

  useEffect(() => {
    if (isOpen) {
      submissionIdempotencyKeyRef.current = null;
      if (editingInvoice) {
        setPurchaseMode(editingInvoice.invoice_stage || 'DEMAND_DRAFT');
        setSupplierId(editingInvoice.supplier_id || defaultSupplierId || '');
        setInvoiceNumber(editingInvoice.supplier_invoice_number || '');
        setInvoiceDate(editingInvoice.invoice_date || new Date().toISOString().slice(0, 10));
        setPaymentMethod(editingInvoice.payment_method || 'CREDIT');
        setPaidAmount(String(editingInvoice.paid_amount ?? 0));
        setNotes(editingInvoice.notes || '');
        setItems(Array.isArray(editingInvoice.items) ? editingInvoice.items : []);
        resetProductDraft();
      } else {
        setPurchaseMode('RECEIVED_INVENTORY');
        setSupplierId(defaultSupplierId || '');
        setInvoiceNumber('');
        setInvoiceDate(new Date().toISOString().slice(0, 10));
        setPaymentMethod('CREDIT');
        setPaidAmount('0');
        setNotes('');
        setItems([]);
        resetProductDraft();
      }
    }
  }, [isOpen, defaultSupplierId, suppliers, editingInvoice]);

  const resetProductDraft = () => {
    setEditingItemId(null);
    setProductName('');
    setQuantity('1');
    setPurchasePrice('');
    setSalePrice('');
    setCategoryId('');
    setBrandId('');
    setCompanyId('');
    setColorId('');
    setQualityId('');
  };

  const selectedSupplier = useMemo(
    () => suppliers.find((s: any) => s.id === supplierId) || null,
    [suppliers, supplierId]
  );

  const subtotal = useMemo(
    () => items.reduce((sum, item) => sum + item.quantity * item.purchasePrice, 0),
    [items]
  );

  const totalQty = useMemo(
    () => items.reduce((sum, item) => sum + item.quantity, 0),
    [items]
  );

  const effectivePaid = paymentMethod === 'CREDIT' ? 0 : Math.max(0, Number(paidAmount) || 0);
  const pendingPayable = Math.max(0, subtotal - effectivePaid);

  const handleAddOrUpdateProduct = () => {
    const trimmedName = productName.trim();
    const qtyNum = Number(quantity);
    const purNum = Number(purchasePrice);
    const saleNum = Number(salePrice) || 0;

    if (!trimmedName) {
      toast.error('Please enter a product name.');
      return;
    }
    if (!qtyNum || qtyNum <= 0) {
      toast.error('Quantity must be greater than 0.');
      return;
    }
    if (!purNum || purNum <= 0) {
      toast.error('Purchase price must be greater than 0.');
      return;
    }

    const newItem: PurchaseInvoiceItem = {
      id: editingItemId || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      productName: trimmedName,
      quantity: qtyNum,
      purchasePrice: purNum,
      salePrice: saleNum,
      categoryId,
      categoryName: resolveName(categoryOptions, categoryId),
      brandId,
      brandName: resolveName(brandOptions, brandId),
      companyId,
      companyName: resolveName(companyOptions, companyId),
      colorId,
      colorName: resolveName(colorOptions, colorId),
      qualityId,
      qualityName: resolveName(qualityOptions, qualityId),
    };

    if (editingItemId) {
      setItems((prev) => prev.map((it) => (it.id === editingItemId ? newItem : it)));
      toast.success(`Updated "${trimmedName}" in invoice list.`);
    } else {
      setItems((prev) => [...prev, newItem]);
      toast.success(`Added "${trimmedName}" to invoice list.`);
    }

    resetProductDraft();
  };

  const handleAddAndNextItem = () => {
    const prevLen = items.length;
    handleAddOrUpdateProduct();
    // Focus Product Name input for rapid multi-item entry (preserving supplier, header & existing items)
    setTimeout(() => {
      productNameInputRef.current?.focus();
    }, 0);
    void prevLen;
  };

  const handleEditItem = (item: PurchaseInvoiceItem) => {
    setEditingItemId(item.id);
    setProductName(item.productName);
    setQuantity(String(item.quantity));
    setPurchasePrice(String(item.purchasePrice));
    setSalePrice(item.salePrice ? String(item.salePrice) : '');
    setCategoryId(item.categoryId);
    setBrandId(item.brandId);
    setCompanyId(item.companyId);
    setColorId(item.colorId);
    setQualityId(item.qualityId);
  };

  const handleRemoveItem = (id: string) => {
    setItems((prev) => prev.filter((it) => it.id !== id));
    if (editingItemId === id) {
      resetProductDraft();
    }
  };

  // Build printable / PDF HTML for the full supplier purchase invoice
  const buildInvoiceHtml = () => {
    const esc = (v: string) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const isDraft = purchaseMode === 'DEMAND_DRAFT';
    const docTitle = isDraft
      ? 'DEMAND DRAFT — NOT ADDED TO INVENTORY'
      : 'PURCHASE INVOICE — ADDED TO INVENTORY';
    const accentColor = isDraft ? '#b45309' : '#006970';
    const badgeBg = isDraft ? '#fef3c7' : '#e6f4f4';
    const badgeBorder = isDraft ? '#f59e0b' : '#006970';
    const supplierName = esc(selectedSupplier?.name || '—');
    const supplierCompany = selectedSupplier?.companyName ? ` (${esc(selectedSupplier.companyName)})` : '';
    const supplierPhone = selectedSupplier?.phone ? esc(selectedSupplier.phone) : '—';
    const invNo = esc(invoiceNumber.trim() || (isDraft ? 'DEMAND-DRAFT' : 'DRAFT'));
    const dateStr = esc(invoiceDate);

    const rowsHtml = items
      .map((item, idx) => {
        const specs = [
          item.categoryName,
          item.brandName,
          item.companyName,
          item.colorName,
          item.qualityName,
        ]
          .filter(Boolean)
          .join(' • ');
        const lineTotal = item.quantity * item.purchasePrice;
        return `
          <tr>
            <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:center;">${idx + 1}</td>
            <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;">
              <div style="font-weight:700;color:#111827;">${esc(item.productName)}</div>
              ${specs ? `<div style="font-size:11px;color:#4b5563;margin-top:2px;">${esc(specs)}</div>` : ''}
            </td>
            <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;">${item.quantity}</td>
            <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;">Rs ${item.purchasePrice.toLocaleString()}</td>
            ${isDraft ? '' : `<td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;">Rs ${item.salePrice.toLocaleString()}</td>`}
            <td style="padding:8px 6px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;">Rs ${lineTotal.toLocaleString()}</td>
          </tr>
        `;
      })
      .join('');

    return `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#111827;padding:24px;max-width:800px;margin:0 auto;background:#ffffff;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid ${accentColor};padding-bottom:14px;margin-bottom:18px;">
          <div>
            <h1 style="margin:0;font-size:22px;color:${accentColor};letter-spacing:0.5px;">NIAZI MOBILE MART</h1>
            <div style="display:inline-block;margin-top:6px;padding:4px 10px;border-radius:6px;background:${badgeBg};border:1px solid ${badgeBorder};font-size:11px;font-weight:800;color:${accentColor};letter-spacing:0.4px;">${docTitle}</div>
          </div>
          <div style="text-align:right;font-size:12px;">
            <div><strong>${isDraft ? 'Draft Ref #:' : 'Invoice #:'}</strong> ${invNo}</div>
            <div><strong>Date:</strong> ${dateStr}</div>
            <div><strong>Status:</strong> ${isDraft ? 'DEMAND DRAFT' : 'RECEIVED IN INVENTORY'}</div>
            ${isDraft ? '' : `<div><strong>Payment Mode:</strong> ${esc(paymentMethod)}</div>`}
          </div>
        </div>

        <div style="display:flex;justify-content:space-between;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:18px;font-size:12px;">
          <div>
            <div style="font-size:10px;text-transform:uppercase;color:#6b7280;font-weight:700;">Supplier</div>
            <div style="font-size:14px;font-weight:700;margin-top:2px;">${supplierName}${supplierCompany}</div>
            <div style="color:#4b5563;margin-top:2px;">Phone: ${supplierPhone}</div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:10px;text-transform:uppercase;color:#6b7280;font-weight:700;">Summary</div>
            <div style="margin-top:2px;">Total Products: <strong>${items.length}</strong></div>
            <div>Total Quantity: <strong>${totalQty}</strong></div>
          </div>
        </div>

        <table style="width:100%;border-collapse:collapse;font-size:12px;margin-bottom:18px;">
          <thead>
            <tr style="background:${accentColor};color:#ffffff;">
              <th style="padding:8px 6px;text-align:center;width:36px;">#</th>
              <th style="padding:8px 6px;text-align:left;">Product &amp; Specs</th>
              <th style="padding:8px 6px;text-align:right;width:60px;">Qty</th>
              <th style="padding:8px 6px;text-align:right;width:100px;">${isDraft ? 'Est. Purchase' : 'Purchase'}</th>
              ${isDraft ? '' : '<th style="padding:8px 6px;text-align:right;width:100px;">Sale Price</th>'}
              <th style="padding:8px 6px;text-align:right;width:110px;">${isDraft ? 'Est. Total' : 'Line Total'}</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>

        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;">
          <div style="flex:1;font-size:12px;color:#4b5563;">
            ${notes.trim() ? `<div><strong>Notes:</strong> ${esc(notes.trim())}</div>` : ''}
            ${isDraft ? '<div style="margin-top:8px;padding:8px 10px;background:#fffbeb;border:1px solid #fcd34d;border-radius:6px;color:#92400e;font-size:11px;font-weight:600;">Notice: This is a supplier Demand Draft only. Inventory stock has NOT been received and no payment or supplier ledger entry has been posted.</div>' : ''}
          </div>
          <div style="width:280px;border:1px solid #e5e7eb;border-radius:8px;padding:12px;background:#f9fafb;font-size:13px;">
            <div style="display:flex;justify-content:space-between;margin-bottom:6px;">
              <span>${isDraft ? 'Estimated Subtotal:' : 'Invoice Subtotal:'}</span>
              <strong>Rs ${subtotal.toLocaleString()}</strong>
            </div>
            ${
              isDraft
                ? '<div style="border-top:1px solid #d1d5db;padding-top:8px;font-size:11px;color:#92400e;font-weight:700;">Status: DEMAND DRAFT (No Ledger Posting)</div>'
                : `<div style="display:flex;justify-content:space-between;margin-bottom:6px;color:#059669;">
              <span>Paid Now:</span>
              <strong>Rs ${effectivePaid.toLocaleString()}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;border-top:1px solid #d1d5db;padding-top:8px;font-size:14px;color:#ea580c;">
              <span><strong>Pending (Supplier Ledger):</strong></span>
              <strong>Rs ${pendingPayable.toLocaleString()}</strong>
            </div>`
            }
          </div>
        </div>
      </div>
    `;
  };

  const handleDirectPrint = () => {
    if (items.length === 0) {
      toast.error('Add at least one product to the invoice list before printing.');
      return;
    }
    const win = window.open('', '_blank', 'width=900,height=700');
    if (!win) {
      toast.error('Pop-up blocked. Please allow pop-ups to print.');
      return;
    }
    win.document.write(`
      <!doctype html>
      <html>
        <head>
          <title>Supplier Purchase Invoice ${invoiceNumber || ''}</title>
        </head>
        <body style="margin:0;background:#fff;">
          ${buildInvoiceHtml()}
          <script>
            window.onload = function() {
              window.print();
              setTimeout(function() { window.close(); }, 300);
            };
          </script>
        </body>
      </html>
    `);
    win.document.close();
  };

  const handleDownloadPdf = async () => {
    if (items.length === 0) {
      toast.error('Add at least one product to the invoice list before downloading PDF.');
      return;
    }
    setIsExportingPdf(true);
    try {
      const html2pdfModule: any = await import('html2pdf.js');
      const html2pdf = html2pdfModule.default || html2pdfModule;
      const container = document.createElement('div');
      container.innerHTML = buildInvoiceHtml();
      const safeInv = (invoiceNumber.trim() || invoiceDate).replace(/[^a-zA-Z0-9_-]/g, '_');
      await html2pdf()
        .set({
          margin: 8,
          filename: `Supplier_Purchase_Invoice_${safeInv}.pdf`,
          image: { type: 'jpeg', quality: 0.98 },
          html2canvas: { scale: 2, useCORS: true },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
        })
        .from(container)
        .save();
      toast.success('Purchase invoice PDF downloaded!');
    } catch (err: any) {
      console.error('[CreatePurchaseInvoiceModal] PDF export failed:', err);
      toast.error('Failed to generate PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleSaveWithStage = async (stage: SupplierInvoiceStage) => {
    if (items.length === 0) {
      toast.error('Please add at least one product to the invoice list on the right.');
      return;
    }

    setIsSubmitting(true);
    const localRecord: SupplierPurchaseInvoiceRecord = {
      id: editingInvoice?.id || `pinv-${Date.now()}`,
      supplier_id: supplierId || '',
      supplier_name: selectedSupplier?.name || 'Direct / No Supplier',
      supplier_invoice_number: invoiceNumber.trim() || `INV-${Date.now().toString().slice(-6)}`,
      invoice_date: invoiceDate,
      invoice_stage: stage,
      payment_method: paymentMethod,
      paid_amount: stage === 'DEMAND_DRAFT' ? 0 : effectivePaid,
      pending_amount: stage === 'DEMAND_DRAFT' ? subtotal : pendingPayable,
      total_amount: subtotal,
      notes: notes.trim() || null,
      items,
      created_at: editingInvoice?.created_at || new Date().toISOString(),
    };

    try {
      const payload = {
        id: editingInvoice?.id || undefined,
        supplier_id: supplierId || null,
        supplier_invoice_number: localRecord.supplier_invoice_number,
        invoice_date: invoiceDate,
        invoice_stage: stage,
        add_to_inventory: stage === 'RECEIVED_INVENTORY',
        payment_method: paymentMethod,
        paid_amount: localRecord.paid_amount,
        pending_amount: localRecord.pending_amount,
        total_amount: subtotal,
        notes: notes.trim() || null,
        items: items.map((it) => ({
          product_name: it.productName,
          quantity: it.quantity,
          purchase_price: it.purchasePrice,
          sale_price: it.salePrice,
          category_id: it.categoryId || null,
          brand_id: it.brandId || null,
          company_id: it.companyId || null,
          color_id: it.colorId || null,
          quality_id: it.qualityId || null,
        })),
      };

      const isPersistedDbInvoice = Boolean(
        editingInvoice?.id && !editingInvoice.id.startsWith('pinv-')
      );

      // Stable per-submission idempotency key for new POST requests (reused across retries)
      if (!isPersistedDbInvoice && !submissionIdempotencyKeyRef.current) {
        submissionIdempotencyKeyRef.current = `pinv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      }
      const postPayload = isPersistedDbInvoice
        ? payload
        : { ...payload, idempotency_key: submissionIdempotencyKeyRef.current };

      const response: any = isPersistedDbInvoice
        ? await httpClient.put(`/api/v1/purchases/${editingInvoice!.id}`, payload)
        : await httpClient.post('/api/v1/purchases', postPayload);

      // Rotate idempotency key only after logical submission succeeds
      submissionIdempotencyKeyRef.current = null;

      const persistedId = response?.purchase_id || response?.id || localRecord.id;
      upsertLocalSupplierInvoice({ ...localRecord, id: String(persistedId) });
      invalidateQueries.suppliers(queryClient, user);
      if (stage === 'RECEIVED_INVENTORY') {
        queryClient.invalidateQueries({ queryKey: ['inventory'] });
      }
      queryClient.invalidateQueries({ queryKey: ['supplier-purchase-invoices'] });
      toast.success(
        stage === 'DEMAND_DRAFT'
          ? 'Demand invoice draft saved (inventory not updated yet).'
          : 'Stock added to inventory & supplier ledger updated!'
      );
      if (mode === 'inline') {
        setItems([]);
        setInvoiceNumber('');
        setPaidAmount('0');
        setNotes('');
        resetProductDraft();
        onSaved?.(stage);
      } else {
        onClose?.();
      }
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 404 || status === 501) {
        // Save locally for Phase 2 frontend preview until Phase 3 backend endpoint is live
        upsertLocalSupplierInvoice(localRecord);
        queryClient.invalidateQueries({ queryKey: ['supplier-purchase-invoices'] });
        toast.success(
          stage === 'DEMAND_DRAFT'
            ? 'Demand draft saved in Invoices tab (ready to edit & receive when parcel arrives).'
            : 'Invoice marked Received (In Inventory) in Invoices tab. Backend sync activates in Phase 3.'
        );
        if (mode === 'inline') {
          setItems([]);
          setInvoiceNumber('');
          setPaidAmount('0');
          setNotes('');
          resetProductDraft();
          onSaved?.(stage);
        } else {
          onClose?.();
        }
      } else {
        toast.error(err?.response?.data?.message || err?.message || 'Failed to save purchase invoice.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if (mode === 'modal' && !isOpen) return null;

  const cardContent = (
    <div
      className={
        mode === 'inline'
          ? 'bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 rounded-2xl shadow-sm w-full flex-1 flex flex-col overflow-hidden'
          : 'bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-2xl shadow-2xl w-full max-w-[96vw] xl:max-w-[1380px] max-h-[92vh] flex flex-col overflow-hidden'
      }
    >
        {/* Compact Header with Supplier, Invoice # & Date inline */}
        <div className="px-5 py-3 border-b border-gray-100 dark:border-gray-800 flex flex-wrap items-center justify-between gap-3 bg-gray-50/70 dark:bg-gray-800/40 shrink-0">
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="p-2 bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/20 dark:text-[#00B4BB] rounded-xl">
              <Receipt className="w-4 h-4" />
            </div>
            <h2 className="text-sm font-black text-gray-900 dark:text-white tracking-tight">
              Purchase Invoice
            </h2>
          </div>

          <div className="flex-1 grid grid-cols-1 sm:grid-cols-3 gap-2.5 max-w-3xl">
            <div className="relative">
              <Truck className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                value={supplierId}
                onChange={(e) => setSupplierId(e.target.value)}
                aria-label="Supplier"
                className="block w-full pl-8 pr-2.5 py-1.5 border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs font-medium focus:outline-none focus:ring-2 focus:ring-[#006970]"
              >
                <option value="">Select Supplier (Optional)</option>
                {suppliers.map((s: any) => (
                  <option key={s.id} value={s.id}>
                    {s.name}{s.companyName ? ` — ${s.companyName}` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="relative">
              <FileText className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder="Supplier Invoice # (e.g. SUP-001)"
                aria-label="Supplier Invoice Number"
                className="block w-full pl-8 pr-2.5 py-1.5 border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-[#006970]"
              />
            </div>

            <div>
              <input
                type="date"
                value={invoiceDate}
                onChange={(e) => setInvoiceDate(e.target.value)}
                aria-label="Invoice Date"
                className="block w-full px-2.5 py-1.5 border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-[#006970]"
              />
            </div>
          </div>

          {mode === 'modal' && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* 2-Column Body */}
        <div className="flex-1 overflow-y-auto lg:overflow-hidden grid grid-cols-1 lg:grid-cols-12">
          {/* LEFT COLUMN: Entry Form */}
          <div className="lg:col-span-7 p-4 space-y-3.5 lg:overflow-y-auto custom-scrollbar border-b lg:border-b-0 lg:border-r border-gray-100 dark:border-gray-800">
            {/* 0. Explicit Purchase Mode Selector */}
            <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setPurchaseMode('DEMAND_DRAFT')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                    purchaseMode === 'DEMAND_DRAFT'
                      ? 'bg-amber-500 text-white shadow-xs'
                      : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
                  }`}
                >
                  DEMAND DRAFT
                </button>
                <button
                  type="button"
                  onClick={() => setPurchaseMode('RECEIVED_INVENTORY')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                    purchaseMode === 'RECEIVED_INVENTORY'
                      ? 'bg-[#006970] text-white shadow-xs'
                      : 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
                  }`}
                >
                  ADD IN INVENTORY
                </button>
              </div>
              <span
                className={`text-[11px] font-semibold ${
                  purchaseMode === 'DEMAND_DRAFT'
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-[#006970] dark:text-[#00B4BB]'
                }`}
              >
                {purchaseMode === 'DEMAND_DRAFT'
                  ? 'Draft only — does NOT add stock or post ledger entries'
                  : 'Finalizes purchase — adds stock & updates supplier ledger'}
              </span>
            </div>

            {/* 1. Add Product + 5 Inventory Specs */}
            <div className="border border-gray-200 dark:border-gray-800 rounded-xl p-4 bg-gray-50/50 dark:bg-gray-800/20 space-y-3.5">
              <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-800 pb-2">
                <span className="text-xs font-black uppercase tracking-wider text-[#006970] dark:text-[#00B4BB] flex items-center gap-1.5">
                  <Package className="w-4 h-4" />
                  {editingItemId ? 'Edit Product in Invoice' : 'Add Product & 5 Inventory Specs'}
                </span>
                {editingItemId && (
                  <button
                    type="button"
                    onClick={resetProductDraft}
                    className="text-xs text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 underline"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>

              {/* Product Name, Qty, Purchase Price, Sale Price */}
              <div className="grid grid-cols-12 gap-2.5">
                <div className="col-span-12 sm:col-span-5 relative">
                  <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 mb-1">
                    Product Name *
                  </label>
                  <input
                    ref={productNameInputRef}
                    type="text"
                    value={productName}
                    onFocus={() => setShowProductSuggestions(true)}
                    onBlur={() => setTimeout(() => setShowProductSuggestions(false), 150)}
                    onChange={(e) => {
                      setProductName(e.target.value);
                      setShowProductSuggestions(true);
                    }}
                    placeholder="Search or enter product name (e.g. X682)"
                    className="w-full px-3 py-2 border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs focus:outline-none focus:ring-2 focus:ring-[#006970]"
                  />
                  {showProductSuggestions && productSuggestions.length > 0 && (
                    <div className="absolute z-30 left-0 right-0 mt-1 max-h-60 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg">
                      {productSuggestions.map((p) => {
                        const catId = p.categoryId || '';
                        const bId = p.brandId || '';
                        const coId = p.companyId || '';
                        const clId = p.colorId || '';
                        const qId = p.qualityId || '';
                        const catName = resolveName(categoryOptions, catId);
                        const bName = resolveName(brandOptions, bId);
                        const coName = resolveName(companyOptions, coId);
                        const clName = resolveName(colorOptions, clId);
                        const qName = resolveName(qualityOptions, qId);
                        const specParts = [catName, bName, coName, clName, qName].filter(Boolean);
                        const stockQty = stockByProductId.has(p.id)
                          ? stockByProductId.get(p.id)!
                          : Number(p.stock ?? 0);
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              const pur = Number(p.purchasePrice ?? 0);
                              const sal = Number(p.price ?? 0);
                              // Auto-apply specs to form
                              setPurchasePrice(String(pur));
                              setSalePrice(String(sal));
                              setCategoryId(catId);
                              setBrandId(bId);
                              setCompanyId(coId);
                              setColorId(clId);
                              setQualityId(qId);
                              // Immediately add to right-side demand/invoice list
                              setItems((prev) => [
                                ...prev,
                                {
                                  id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                                  productName: p.name,
                                  quantity: 1,
                                  purchasePrice: pur,
                                  salePrice: sal,
                                  categoryId: catId,
                                  categoryName: catName,
                                  brandId: bId,
                                  brandName: bName,
                                  companyId: coId,
                                  companyName: coName,
                                  colorId: clId,
                                  colorName: clName,
                                  qualityId: qId,
                                  qualityName: qName,
                                },
                              ]);
                              setProductName('');
                              setShowProductSuggestions(false);
                            }}
                            className="w-full text-left px-3 py-2 hover:bg-teal-50 dark:hover:bg-teal-900/30 border-b border-gray-100 dark:border-gray-800 last:border-b-0 flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-gray-900 dark:text-white truncate">
                                {p.name}
                              </div>
                              {specParts.length > 0 && (
                                <div className="text-[10px] text-gray-500 dark:text-gray-400 truncate">
                                  {specParts.join(' • ')}
                                </div>
                              )}
                            </div>
                            <span
                              className={`text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 tabular-nums ${
                                stockQty > 0
                                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                                  : 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
                              }`}
                            >
                              Stock: {stockQty}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                <div className="col-span-4 sm:col-span-2">
                  <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 mb-1">
                    Qty *
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value)}
                    className="w-full px-2.5 py-2 text-right border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs tabular-nums"
                  />
                </div>
                <div className="col-span-4 sm:col-span-2">
                  <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 mb-1">
                    Purchase *
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={purchasePrice}
                    onChange={(e) => setPurchasePrice(e.target.value)}
                    placeholder="0"
                    className="w-full px-2.5 py-2 text-right border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs tabular-nums"
                  />
                </div>
                <div className="col-span-4 sm:col-span-3">
                  <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 mb-1">
                    Sale Price
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={salePrice}
                    onChange={(e) => setSalePrice(e.target.value)}
                    placeholder="0"
                    className="w-full px-2.5 py-2 text-right border border-gray-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs tabular-nums"
                  />
                </div>
              </div>

              {/* 5 Inventory Specs */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 pt-1">
                <div>
                  <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1">
                    1. Type / Category
                  </label>
                  <DynamicMasterSelect
                    entity="category"
                    value={categoryId}
                    onChange={setCategoryId}
                    showAddButton
                    hideAllOption
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1">
                    2. Brand
                  </label>
                  <DynamicMasterSelect
                    entity="brand"
                    value={brandId}
                    onChange={setBrandId}
                    showAddButton
                    hideAllOption
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1">
                    3. Company
                  </label>
                  <DynamicMasterSelect
                    entity="company"
                    value={companyId}
                    onChange={setCompanyId}
                    showAddButton
                    hideAllOption
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1">
                    4. Color
                  </label>
                  <DynamicMasterSelect
                    entity="color"
                    value={colorId}
                    onChange={setColorId}
                    showAddButton
                    hideAllOption
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1">
                    5. Quality
                  </label>
                  <DynamicMasterSelect
                    entity="quality"
                    value={qualityId}
                    onChange={setQualityId}
                    showAddButton
                    hideAllOption
                  />
                </div>
                <div className="flex items-end gap-1.5">
                  <button
                    type="button"
                    onClick={handleAddOrUpdateProduct}
                    className="flex-1 flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg bg-[#006970] hover:bg-[#00585e] text-white text-xs font-bold shadow-xs transition-all active:scale-95"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {editingItemId ? 'Update Item' : 'Add to Invoice'}
                  </button>
                  {!editingItemId && (
                    <button
                      type="button"
                      onClick={handleAddAndNextItem}
                      title="Add this item and focus Product Name for the next item"
                      className="flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-[#006970] text-[#006970] dark:text-[#00B4BB] dark:border-[#00B4BB] hover:bg-[#006970]/10 text-xs font-bold transition-all active:scale-95 whitespace-nowrap"
                    >
                      Add &amp; Next Item
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* 3. Payment & Notes */}
            <div className="border border-gray-200 dark:border-gray-800 rounded-xl p-4 space-y-3">
              {purchaseMode === 'RECEIVED_INVENTORY' && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 uppercase tracking-wider mb-1">
                    Payment Type
                  </label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as any)}
                    className="block w-full px-3 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs font-medium"
                  >
                    <option value="CREDIT">Credit (Full Pending)</option>
                    <option value="CASH">Cash Paid</option>
                    <option value="BANK">Bank Transfer</option>
                    <option value="WALLET">Mobile Wallet</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 uppercase tracking-wider mb-1">
                    Amount Paid Now
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    disabled={paymentMethod === 'CREDIT'}
                    value={paymentMethod === 'CREDIT' ? '0' : paidAmount}
                    onChange={(e) => setPaidAmount(e.target.value)}
                    className="block w-full px-3 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs font-bold tabular-nums disabled:opacity-50"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-orange-600 dark:text-orange-400 uppercase tracking-wider mb-1">
                    Pending (Add to Ledger)
                  </label>
                  <div className="px-3 py-2 rounded-xl border border-orange-300 dark:border-orange-800 bg-orange-50/70 dark:bg-orange-950/30 text-orange-700 dark:text-orange-300 text-xs font-black tabular-nums">
                    Rs {pendingPayable.toLocaleString()}
                  </div>
                </div>
              </div>
              )}

              <div>
                <label className="block text-[11px] font-bold text-gray-600 dark:text-gray-300 uppercase tracking-wider mb-1">
                  Notes (Optional)
                </label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Parcel / delivery notes..."
                  className="block w-full px-3 py-2 border border-gray-200 dark:border-gray-700 rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-xs"
                />
              </div>
            </div>
          </div>

          {/* RIGHT COLUMN: Live Invoice Product List & Summary */}
          <div className="lg:col-span-5 flex flex-col bg-gray-50/60 dark:bg-gray-950/40 lg:overflow-hidden">
            <div className="px-5 py-3.5 border-b border-gray-200 dark:border-gray-800 flex items-center justify-between bg-white dark:bg-gray-900 shrink-0">
              <div>
                <h3 className="text-xs font-black uppercase tracking-wider text-gray-900 dark:text-white">
                  Invoice Product List
                </h3>
                <p className="text-[11px] text-gray-500 dark:text-gray-400">
                  {selectedSupplier ? selectedSupplier.name : 'No supplier selected'}
                  {invoiceNumber.trim() ? ` • #${invoiceNumber.trim()}` : ''}
                </p>
              </div>
              <span className="px-2.5 py-1 rounded-full text-[11px] font-black bg-[#006970]/10 text-[#006970] dark:bg-[#006970]/25 dark:text-[#00B4BB]">
                {items.length} {items.length === 1 ? 'Product' : 'Products'} ({totalQty} Qty)
              </span>
            </div>

            {/* Scrollable Added Products */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 custom-scrollbar">
              {items.length === 0 ? (
                <div className="h-full min-h-[220px] flex flex-col items-center justify-center text-center text-gray-400 dark:text-gray-500 border-2 border-dashed border-gray-200 dark:border-gray-800 rounded-xl p-6">
                  <Package className="w-10 h-10 mb-2 opacity-30" />
                  <p className="text-xs font-bold text-gray-600 dark:text-gray-400">
                    No products added yet
                  </p>
                  <p className="text-[11px] mt-1">
                    Fill product details &amp; 5 specs on the left and click &ldquo;Add to Invoice&rdquo; to build the full purchase invoice here.
                  </p>
                </div>
              ) : (
                items.map((item, idx) => {
                  const specs = [
                    item.categoryName,
                    item.brandName,
                    item.companyName,
                    item.colorName,
                    item.qualityName,
                  ].filter(Boolean);
                  const lineTotal = item.quantity * item.purchasePrice;
                  return (
                    <div
                      key={item.id}
                      className={`p-3 rounded-xl border bg-white dark:bg-gray-900 shadow-2xs transition-all ${
                        editingItemId === item.id
                          ? 'border-[#006970] ring-2 ring-[#006970]/20'
                          : 'border-gray-200 dark:border-gray-800'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] font-black text-gray-400">#{idx + 1}</span>
                            <span className="text-xs font-black text-gray-900 dark:text-white truncate">
                              {item.productName}
                            </span>
                          </div>
                          {specs.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1.5">
                              {specs.map((sp, i) => (
                                <span
                                  key={i}
                                  className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-[10px] font-semibold text-gray-600 dark:text-gray-300"
                                >
                                  {sp}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleEditItem(item)}
                            className="p-1 text-gray-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-lg"
                            title="Edit product"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(item.id)}
                            className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 rounded-lg"
                            title="Remove product"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-2 pt-2 border-t border-gray-100 dark:border-gray-800 flex items-center justify-between text-[11px] tabular-nums">
                        <span className="text-gray-500 dark:text-gray-400 flex items-center gap-1.5 flex-wrap">
                          <span>Qty:</span>
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={item.quantity ?? 1}
                            onChange={(e) => {
                              const nextQty = Math.max(1, Math.round(Number(e.target.value) || 1));
                              setItems((prev) =>
                                prev.map((it) => (it.id === item.id ? { ...it, quantity: nextQty } : it))
                              );
                            }}
                            className="w-14 px-1.5 py-0.5 text-center font-bold text-gray-900 dark:text-white border border-gray-200 dark:border-gray-700 rounded bg-white dark:bg-gray-800"
                          />
                          <span>• Pur: <strong className="text-blue-600 dark:text-blue-400">Rs {Number(item.purchasePrice ?? 0).toLocaleString()}</strong></span>
                          <span>• Sale: <strong className="text-emerald-600 dark:text-emerald-400">Rs {Number(item.salePrice ?? 0).toLocaleString()}</strong></span>
                        </span>
                        <span className="font-black text-gray-900 dark:text-white">
                          Rs {Number(lineTotal ?? 0).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Full Invoice Summary Box */}
            <div className="p-4 border-t border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 space-y-1.5 shrink-0">
              <div className="flex justify-between text-xs text-gray-600 dark:text-gray-300">
                <span>Invoice Subtotal</span>
                <span className="font-bold tabular-nums">Rs {subtotal.toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-xs text-emerald-600 dark:text-emerald-400">
                <span>Paid Now ({paymentMethod})</span>
                <span className="font-bold tabular-nums">Rs {effectivePaid.toLocaleString()}</span>
              </div>
              <div className="border-t border-gray-200 dark:border-gray-800 pt-2 flex justify-between text-sm font-black">
                <span className="text-gray-900 dark:text-white">Pending to Supplier Ledger</span>
                <span className="text-orange-600 dark:text-orange-400 tabular-nums">
                  Rs {pendingPayable.toLocaleString()}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Footer with Direct Print, Download PDF, Cancel, Save */}
        <div className="px-6 py-3.5 border-t border-gray-100 dark:border-gray-800 bg-gray-50/70 dark:bg-gray-800/40 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDirectPrint}
              disabled={items.length === 0}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-bold text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 transition-all"
            >
              <Printer className="w-4 h-4 text-[#006970] dark:text-[#00B4BB]" />
              Direct Print
            </button>
            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={items.length === 0 || isExportingPdf}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-bold text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 transition-all"
            >
              <Download className="w-4 h-4 text-[#006970] dark:text-[#00B4BB]" />
              {isExportingPdf ? 'Generating PDF...' : 'Download PDF'}
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            {editingInvoice && onCancelEdit && (
              <button
                type="button"
                onClick={onCancelEdit}
                className="px-3.5 py-2 rounded-xl border border-gray-200 dark:border-gray-700 text-xs font-semibold text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
              >
                Cancel Edit
              </button>
            )}
            {mode === 'modal' && onClose && (
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-xl border border-gray-200 dark:border-gray-700 text-xs font-semibold text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              disabled={isSubmitting || items.length === 0}
              onClick={() => handleSaveWithStage('DEMAND_DRAFT')}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border-2 border-amber-500 text-amber-700 dark:text-amber-300 bg-amber-50/70 dark:bg-amber-950/30 hover:bg-amber-100 dark:hover:bg-amber-900/40 text-xs font-bold disabled:opacity-50 transition-all"
              title="Save as Demand Draft to send to supplier (does NOT add stock to inventory yet)"
            >
              <FileText className="w-4 h-4" />
              Save Demand Draft
            </button>
            <button
              type="button"
              disabled={isSubmitting || items.length === 0}
              onClick={() => handleSaveWithStage('RECEIVED_INVENTORY')}
              className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-linear-to-r from-[#006970] to-[#008990] hover:from-[#00585e] hover:to-[#00767c] text-white text-xs font-bold shadow-md disabled:opacity-50 transition-all"
              title="Receive stock and add all listed products into Inventory & Supplier Ledger"
            >
              <CheckCircle2 className="w-4 h-4" />
              {isSubmitting ? 'Saving...' : 'Add in Inventory'}
            </button>
          </div>
        </div>
      </div>
  );

  if (mode === 'inline') {
    return cardContent;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-3 sm:p-4">
      {cardContent}
    </div>
  );
};
