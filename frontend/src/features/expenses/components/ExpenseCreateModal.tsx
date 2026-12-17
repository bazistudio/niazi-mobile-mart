import React, { useState, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useExpensesStore } from '../store/expenses.store';
import { expensesApi } from '@/services/expenses.api';
import { accountsApi, SelectableAccount } from '@/services/accounts.api';
import { queryKeys } from '@/lib/react-query/queryKeys';
import { useAuthStore } from '@/lib/auth/core/auth.store';
import { useOrganizationStore } from '@/store/useOrganizationStore';
import { usePrintStore } from '@/lib/printer';
import {
  X,
  Plus,
  ReceiptText,
  Store,
  Tag,
  Zap,
  Home,
  Wifi,
  Coffee,
  Flame,
  Check,
  CreditCard,
  Banknote,
  Smartphone,
  Loader2,
  Calculator,
  Package,
  Trash2,
  ListChecks,
  Pencil,
  Printer,
} from 'lucide-react';
import toast from 'react-hot-toast';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

interface ExpenseDraftItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

/**
 * FIX-01: Returns the current calendar date in Asia/Karachi (PKT, UTC+5).
 * Uses local date components to avoid the UTC midnight-shift that causes
 * new Date().toISOString().split('T')[0] to return yesterday between
 * 00:00–04:59 PKT (since UTC is 5 hours behind PKT).
 * Returns: YYYY-MM-DD string in Pakistan Standard Time.
 */
function getPKTDateString(): string {
  const now = new Date();
  // PKT is UTC+5; add 5 hours to UTC time to get PKT wall-clock date
  const pktOffset = 5 * 60; // minutes
  const utcMinutes = now.getTime() / 60000;
  const pktDate = new Date((utcMinutes + pktOffset) * 60000);
  const y = pktDate.getUTCFullYear();
  const m = String(pktDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(pktDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Preset common expense templates with icons
const QUICK_EXPENSE_PRESETS = [
  { name: 'Electricity Bill', icon: Zap, defaultDesc: 'Monthly Electricity Utility Bill' },
  { name: 'Shop Rent', icon: Home, defaultDesc: 'Monthly Shop Rent Payment' },
  { name: 'PTCL & Internet', icon: Wifi, defaultDesc: 'Internet & Landline Telephone Bill' },
  { name: 'Tea & Refreshments', icon: Coffee, defaultDesc: 'Daily Tea, Milk & Staff Refreshments' },
  { name: 'Gas Cylinder', icon: Flame, defaultDesc: 'Gas Cylinder Refill / Shop Heating' },
];

// ISO/IEC 15417 Code128B patterns (codes 0..106) for real scannable 80mm thermal barcodes
const CODE128_PATTERNS: readonly string[] = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
  '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
  '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
  '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
  '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
  '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112',
];

function buildCode128BSvg(value: string): string {
  const sanitized = value.replace(/[^\x20-\x7E]/g, '').trim();
  if (!sanitized) return '';
  const codes: number[] = [104]; // Start Code B
  for (let i = 0; i < sanitized.length; i++) {
    codes.push(sanitized.charCodeAt(i) - 32);
  }
  let checksum = 104;
  for (let i = 1; i < codes.length; i++) {
    checksum += codes[i] * i;
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop

  const quiet = 10;
  let x = quiet;
  const rects: string[] = [];
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code];
    for (let i = 0; i < pattern.length; i++) {
      const w = Number(pattern[i]);
      if (i % 2 === 0) {
        rects.push(`<rect x="${x}" y="0" width="${w}" height="44" fill="#000" />`);
      }
      x += w;
    }
  }
  const totalWidth = x + quiet;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} 44" style="width:100%;max-width:68mm;height:40px;display:block;margin:0 auto;">${rects.join('')}</svg>`;
}

function escapeReceiptHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildExpense80mmReceiptHtml(params: {
  expenseNumber: string;
  branchName: string;
  categoryName: string;
  paymentMethod: string;
  expenseDate: string;
  referenceNo: string;
  remarks: string;
  items: ExpenseDraftItem[];
  grandTotal: number;
}): string {
  const barcodeSvg = buildCode128BSvg(params.expenseNumber);
  const rowsHtml = params.items
    .map(
      (it, idx) => `
      <tr>
        <td style="padding:3px 0;vertical-align:top;">${idx + 1}. ${escapeReceiptHtml(it.description)}</td>
        <td style="padding:3px 4px;text-align:center;vertical-align:top;white-space:nowrap;">${it.quantity}×${it.unitPrice.toLocaleString()}</td>
        <td style="padding:3px 0;text-align:right;vertical-align:top;font-weight:700;white-space:nowrap;">${it.amount.toLocaleString()}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Expense Invoice ${escapeReceiptHtml(params.expenseNumber)}</title>
  <style>
    @page { size: 80mm auto; margin: 0; }
    * { box-sizing: border-box; }
    body { width: 80mm; margin: 0 auto; padding: 4mm 3.5mm; font-family: Arial, Helvetica, sans-serif; color: #000; font-size: 11px; line-height: 1.35; }
    .center { text-align: center; }
    .divider { border-top: 1px dashed #000; margin: 6px 0; }
    table { width: 100%; border-collapse: collapse; }
    .meta td { padding: 1.5px 0; font-size: 10.5px; }
    .meta td:last-child { text-align: right; font-weight: 700; }
  </style>
</head>
<body>
  <div class="center">
    <div style="font-size:15px;font-weight:800;letter-spacing:0.4px;">NIAZI MOBILE MART</div>
    <div style="font-size:11px;font-weight:700;margin-top:2px;">${escapeReceiptHtml(params.branchName)}</div>
    <div style="font-size:10px;text-transform:uppercase;letter-spacing:0.6px;margin-top:2px;">EXPENSE VOUCHER / INVOICE</div>
  </div>
  <div class="divider"></div>
  <table class="meta">
    <tr><td>Invoice #:</td><td>${escapeReceiptHtml(params.expenseNumber)}</td></tr>
    <tr><td>Date:</td><td>${escapeReceiptHtml(params.expenseDate)}</td></tr>
    <tr><td>Category:</td><td>${escapeReceiptHtml(params.categoryName)}</td></tr>
    <tr><td>Payment:</td><td>${escapeReceiptHtml(params.paymentMethod.replace(/_/g, ' '))}</td></tr>
    ${params.referenceNo ? `<tr><td>Ref / Bill #:</td><td>${escapeReceiptHtml(params.referenceNo)}</td></tr>` : ''}
  </table>
  <div class="divider"></div>
  <table>
    <thead>
      <tr style="border-bottom:1px solid #000;font-size:10px;text-transform:uppercase;">
        <th style="text-align:left;padding-bottom:3px;">Item</th>
        <th style="text-align:center;padding-bottom:3px;">Qty×Rate</th>
        <th style="text-align:right;padding-bottom:3px;">PKR</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="divider"></div>
  <table>
    <tr style="font-size:13px;font-weight:800;">
      <td>GRAND TOTAL</td>
      <td style="text-align:right;">Rs. ${params.grandTotal.toLocaleString()}</td>
    </tr>
  </table>
  ${params.remarks ? `<div class="divider"></div><div style="font-size:10px;"><strong>Remarks:</strong> ${escapeReceiptHtml(params.remarks)}</div>` : ''}
  <div class="divider"></div>
  <div class="center" style="margin-top:6px;">
    ${barcodeSvg}
    <div style="font-size:11px;font-weight:700;letter-spacing:1px;margin-top:3px;">${escapeReceiptHtml(params.expenseNumber)}</div>
    <div style="font-size:9px;margin-top:2px;">Scan barcode for expense lookup / return</div>
  </div>
</body>
</html>`;
}

export const ExpenseCreateModal: React.FC<Props> = ({ isOpen, onClose }) => {
  const { categories, addExpense, fetchCategories, isAdding } = useExpensesStore();
  const activeShop = useOrganizationStore((s) => s.activeShop);
  const { openPreview } = usePrintStore();

  // Form states
  const [categoryId, setCategoryId] = useState('');
  const [items, setItems] = useState<ExpenseDraftItem[]>([]);
  const [quantity, setQuantity] = useState('1');
  const [unitPrice, setUnitPrice] = useState('');
  const [amount, setAmount] = useState('');
  const queryClient = useQueryClient();
  const currentUser = useAuthStore((s) => s.user);
  const isOrgAdmin = String(currentUser?.role || '').toUpperCase() === 'ADMIN';
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'BANK_TRANSFER' | 'EASYPAISA' | 'JAZZCASH' | 'CARD' | 'OTHER'>('CASH');
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [selectableAccounts, setSelectableAccounts] = useState<SelectableAccount[]>([]);
  const isDigitalMethod = paymentMethod === 'BANK_TRANSFER' || paymentMethod === 'EASYPAISA' || paymentMethod === 'JAZZCASH' || paymentMethod === 'CARD';

  useEffect(() => {
    if (!isOrgAdmin || !isDigitalMethod) return;
    let cancelled = false;
    accountsApi
      .listSelectableAccounts()
      .then((accs) => {
        if (!cancelled) setSelectableAccounts(accs);
      })
      .catch(() => {
        if (!cancelled) setSelectableAccounts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isOrgAdmin, isDigitalMethod]);
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  // FIX-01: PKT-safe date initialisation — not .toISOString() which returns UTC
  const [expenseDate, setExpenseDate] = useState(getPKTDateString());
  const [referenceNo, setReferenceNo] = useState('');

  // Category quick-add / edit / delete inline state
  const [isAddingCategory, setIsAddingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [isSavingCategory, setIsSavingCategory] = useState(false);
  const [isEditingCategory, setIsEditingCategory] = useState(false);
  const [editCategoryName, setEditCategoryName] = useState('');
  const [isConfirmingDeleteCategory, setIsConfirmingDeleteCategory] = useState(false);
  const [isMutatingCategory, setIsMutatingCategory] = useState(false);
  const [isLoadingCategories, setIsLoadingCategories] = useState(false);

  // Auto-load all default + manually added categories whenever modal opens
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    setItems([]);
    setQuantity('1');
    setUnitPrice('');
    setAmount('');
    setPaymentMethod('CASH');
    setSelectedAccountId('');
    setDescription('');
    setNotes('');
    setReferenceNo('');
    // EXP-FIX-03 / FIX-01: reset to PKT business date, not UTC date
    setExpenseDate(getPKTDateString());
    setIsAddingCategory(false);
    setNewCategoryName('');
    setIsEditingCategory(false);
    setEditCategoryName('');
    setIsConfirmingDeleteCategory(false);

    setIsLoadingCategories(true);
    fetchCategories()
      .catch(() => {
        if (!cancelled) toast.error('Failed to load expense categories');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingCategories(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, fetchCategories]);

  // Select first active category once loaded without overwriting an existing valid user selection
  useEffect(() => {
    if (!isOpen) return;
    const activeCategories = categories.filter((c) => c.is_active);
    if (activeCategories.length === 0) return;
    const currentStillActive = activeCategories.some((c) => c.id === categoryId);
    if (!categoryId || !currentStillActive) {
      setCategoryId(activeCategories[0].id);
    }
  }, [isOpen, categories, categoryId]);

  if (!isOpen) return null;

  // Handle Quantity change: recalculate total if unitPrice is provided
  const handleQuantityChange = (val: string) => {
    setQuantity(val);
    const q = parseFloat(val);
    const up = parseFloat(unitPrice);
    if (!isNaN(q) && q > 0 && !isNaN(up) && up > 0) {
      setAmount(String(Math.round(q * up)));
    }
  };

  // Handle Unit Price change: recalculate total using quantity (defaults to 1 if empty)
  const handleUnitPriceChange = (val: string) => {
    setUnitPrice(val);
    const up = parseFloat(val);
    const q = parseFloat(quantity) || 1;
    if (!isNaN(up) && up > 0 && q > 0) {
      setAmount(String(Math.round(q * up)));
    } else if (val === '') {
      setAmount('');
    }
  };

  // Handle direct Total Amount change: if user types lump sum directly
  const handleTotalAmountChange = (val: string) => {
    setAmount(val);
    const tot = parseFloat(val);
    const q = parseFloat(quantity);
    if (!isNaN(tot) && tot > 0) {
      if (!isNaN(q) && q > 1) {
        setUnitPrice(String(Math.round(tot / q)));
      } else {
        setUnitPrice(val);
      }
    } else if (val === '') {
      setUnitPrice('');
    }
  };

  // Handle Preset Click: selects category if exists, or fills description
  const handlePresetClick = (preset: typeof QUICK_EXPENSE_PRESETS[0]) => {
    setDescription(preset.defaultDesc);
    const matching = categories.find(
      (c) =>
        c.name.toLowerCase().includes(preset.name.toLowerCase()) ||
        preset.name.toLowerCase().includes(c.name.toLowerCase())
    );
    if (matching) {
      setCategoryId(matching.id);
    }
  };

  // Handle Inline Category Creation
  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCategoryName.trim()) return;

    try {
      setIsSavingCategory(true);
      const created = await expensesApi.createCategory({
        name: newCategoryName.trim(),
        description: `Custom expense category created from quick-entry`,
      });
      await fetchCategories();
      setCategoryId(created.id);
      setNewCategoryName('');
      setIsAddingCategory(false);
      toast.success(`Category "${created.name}" created and selected!`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to create category');
    } finally {
      setIsSavingCategory(false);
    }
  };

  // Add current item to invoice list and reset only item-entry fields
  const handleNextExpense = () => {
    const numAmount = Math.round(parseFloat(amount));
    if (isNaN(numAmount) || numAmount <= 0) {
      toast.error('Enter a valid amount before clicking Next Expense');
      return;
    }

    const parsedQty = Math.max(1, Math.round(parseFloat(quantity) || 1));
    const parsedUnitPrice = unitPrice
      ? Math.round(parseFloat(unitPrice))
      : Math.round(numAmount / parsedQty);
    const itemDesc = description.trim() || `Expense Item #${items.length + 1}`;

    setItems((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        description: itemDesc,
        quantity: parsedQty,
        unitPrice: parsedUnitPrice,
        amount: numAmount,
      },
    ]);

    // Reset only item-level fields so repeated clicks cannot duplicate the item
    setDescription('');
    setQuantity('1');
    setUnitPrice('');
    setAmount('');
  };

  const handleRemoveItem = (id: string) => {
    setItems((prev) => prev.filter((it) => it.id !== id));
  };

  // Handle Inline Category Rename (Edit)
  const handleStartEditCategory = () => {
    const selected = categories.find((c) => c.id === categoryId && c.is_active);
    if (!selected) return;
    setIsAddingCategory(false);
    setIsConfirmingDeleteCategory(false);
    setEditCategoryName(selected.name);
    setIsEditingCategory(true);
  };

  const handleSaveEditCategory = async () => {
    const trimmed = editCategoryName.trim();
    if (!trimmed || !categoryId || isMutatingCategory) return;
    try {
      setIsMutatingCategory(true);
      await expensesApi.updateCategory(categoryId, { name: trimmed });
      await fetchCategories();
      setIsEditingCategory(false);
      setEditCategoryName('');
      toast.success(`Category renamed to "${trimmed}"`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update category');
    } finally {
      setIsMutatingCategory(false);
    }
  };

  // Handle Inline Category Soft-Delete (is_active: false — preserves historical expense FKs)
  const handleConfirmDeleteCategory = async () => {
    if (!categoryId || isMutatingCategory) return;
    const selected = categories.find((c) => c.id === categoryId);
    try {
      setIsMutatingCategory(true);
      await expensesApi.updateCategory(categoryId, { is_active: false });
      await fetchCategories();
      const remaining = useExpensesStore.getState().categories.filter((c) => c.is_active && c.id !== categoryId);
      setCategoryId(remaining.length > 0 ? remaining[0].id : '');
      setIsConfirmingDeleteCategory(false);
      toast.success(`Category "${selected?.name || 'Selected'}" removed`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to remove category');
    } finally {
      setIsMutatingCategory(false);
    }
  };

  // Shared invoice validation & single-save pathway (used by both Record Expense and Save & Print)
  const saveExpenseInvoice = async (shouldPrint: boolean) => {
    if (isAdding) return;

    if (!categoryId) {
      toast.error('Please select an expense category');
      return;
    }

    if (isDigitalMethod && !selectedAccountId) {
      toast.error('Please select a business account for digital expenses');
      return;
    }

    // Collect previously added items + any valid currently-entered item
    const allItems: ExpenseDraftItem[] = [...items];
    const hasPendingEntry = amount.trim() !== '' || description.trim() !== '';

    if (hasPendingEntry) {
      const numAmount = Math.round(parseFloat(amount));
      if (isNaN(numAmount) || numAmount <= 0) {
        toast.error('Please enter a valid amount for the current item');
        return;
      }
      const parsedQty = Math.max(1, Math.round(parseFloat(quantity) || 1));
      const parsedUnitPrice = unitPrice
        ? Math.round(parseFloat(unitPrice))
        : Math.round(numAmount / parsedQty);
      allItems.push({
        id: 'pending',
        description: description.trim() || `Expense Item #${allItems.length + 1}`,
        quantity: parsedQty,
        unitPrice: parsedUnitPrice,
        amount: numAmount,
      });
    }

    if (allItems.length === 0) {
      toast.error('Please enter a valid amount');
      return;
    }

    // Combine notes and reference number if provided
    let combinedNotes = notes.trim();
    if (referenceNo.trim()) {
      combinedNotes = combinedNotes
        ? `Ref #: ${referenceNo.trim()} | ${combinedNotes}`
        : `Ref #: ${referenceNo.trim()}`;
    }

    // EXP-FIX-03: Always use branch scope — no org-wide null override
    const branchId = activeShop?.id || activeShop?._id || null;
    const invoiceTotal = allItems.reduce((sum, it) => sum + it.amount, 0);

    let createdExpense;
    if (allItems.length === 1) {
      const single = allItems[0];
      let finalDescription = single.description;
      const breakdownTag =
        single.quantity > 1 || single.unitPrice !== single.amount
          ? `[Qty: ${single.quantity} × Rs. ${single.unitPrice.toLocaleString()} = Rs. ${single.amount.toLocaleString()}]`
          : '';
      if (breakdownTag) {
        finalDescription = finalDescription
          ? `${finalDescription} ${breakdownTag}`
          : breakdownTag;
      }

      createdExpense = await addExpense({
        category_id: categoryId,
        branch_id: branchId,
        amount: single.amount,
        quantity: single.quantity,
        unit_price: single.unitPrice,
        payment_method: paymentMethod,
        account_id: isDigitalMethod ? selectedAccountId || null : null,
        description: finalDescription || null,
        notes: combinedNotes ? combinedNotes : null,
        expense_date: expenseDate || null,
      } as any);
    } else {
      // Multi-item single invoice: 1 EXP-XXXXXX row + 1 atomic cash_movements OUT
      // Preserve quantity=1 and unit_price=invoiceTotal to satisfy amount invariant
      const itemsBreakdown = allItems
        .map(
          (it, idx) =>
            `${idx + 1}. ${it.description} (${it.quantity}×Rs.${it.unitPrice.toLocaleString()}=Rs.${it.amount.toLocaleString()})`
        )
        .join(', ');

      createdExpense = await addExpense({
        category_id: categoryId,
        branch_id: branchId,
        amount: invoiceTotal,
        quantity: 1,
        unit_price: invoiceTotal,
        payment_method: paymentMethod,
        account_id: isDigitalMethod ? selectedAccountId || null : null,
        description: itemsBreakdown,
        notes: combinedNotes ? combinedNotes : null,
        expense_date: expenseDate || null,
      } as any);
    }

    if (createdExpense) {
      queryClient.invalidateQueries({ queryKey: ['cash'] });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
    }

    if (shouldPrint) {
      try {
        const expenseNumber = createdExpense?.expense_number;
        if (!expenseNumber) {
          toast.error('Expense saved, but invoice number was unavailable for printing');
        } else {
          const categoryName =
            categories.find((c) => c.id === categoryId)?.name || 'Expense';
          const receiptHtml = buildExpense80mmReceiptHtml({
            expenseNumber,
            branchName: branchLabel,
            categoryName,
            paymentMethod,
            expenseDate: createdExpense.expense_date || expenseDate,
            referenceNo: referenceNo.trim(),
            remarks: notes.trim(),
            items: allItems,
            grandTotal: Number(createdExpense.amount ?? invoiceTotal),
          });
          openPreview({
            html: receiptHtml,
            documentType: 'ExpenseVoucher',
            referenceId: createdExpense.id,
            title: `Expense Invoice ${expenseNumber}`,
          });
        }
      } catch (printErr: any) {
        toast.error(
          printErr?.message || 'Expense was saved, but opening 80mm print preview failed'
        );
      }
    }

    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveExpenseInvoice(false);
  };

  const branchLabel = activeShop?.name || 'Active Branch';
  const parsedQtyPreview = Math.max(1, Math.round(parseFloat(quantity) || 1));
  const parsedUnitPreview = Math.round(parseFloat(unitPrice) || 0);
  const parsedTotalPreview = Math.round(parseFloat(amount) || 0);
  const addedItemsTotal = items.reduce((sum, it) => sum + it.amount, 0);
  const runningInvoiceTotal =
    addedItemsTotal + (!isNaN(parsedTotalPreview) && parsedTotalPreview > 0 ? parsedTotalPreview : 0);
  const totalItemCount =
    items.length + (!isNaN(parsedTotalPreview) && parsedTotalPreview > 0 ? 1 : 0);

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4 sm:p-6 bg-overlay backdrop-blur-sm animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="record-expense-title"
    >
      {/* Wider 2-column desktop layout (max-w-4xl) while preserving max-h-[86vh] */}
      <div className="bg-surface rounded-2xl shadow-modal w-full max-w-4xl overflow-hidden border border-border flex flex-col max-h-[86vh] animate-scale-up">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-3.5 border-b border-border bg-surface shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center font-bold shadow-2xs">
              <ReceiptText className="w-4 h-4" />
            </div>
            <div>
              <h2
                id="record-expense-title"
                className="text-sm font-bold text-text-primary tracking-tight"
              >
                Record Business Expense
              </h2>
              <p className="text-[11px] font-bold text-text-secondary uppercase tracking-wider mt-0.5">
                Single or multi-item expense invoice • {branchLabel}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-text-muted hover:text-danger hover:bg-surface-hover rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring cursor-pointer"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form Body — 2-column desktop layout, scrollable only when viewport requires */}
        <form
          onSubmit={handleSubmit}
          className="flex flex-col flex-1 min-h-0"
        >
          <div className="px-6 py-4 overflow-y-auto custom-scrollbar flex-1">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* LEFT COLUMN: Category, Active Item Entry + Next Expense, Payment & Date */}
              <div className="lg:col-span-7 space-y-3.5">
                {/* EXP-FIX-03: Branch label (read-only) */}
                <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-surface-hover border border-border">
                  <Store className="w-3.5 h-3.5 text-primary shrink-0" />
                  <span className="text-[11px] font-bold text-text-primary truncate">{branchLabel}</span>
                  <span className="ml-auto text-[10px] font-bold text-text-muted uppercase tracking-wider">Branch Expense</span>
                </div>

          {/* 2. Category Selection with "+ New Category" button */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-bold text-text-secondary uppercase tracking-wider">
                Expense Category *
              </label>
              {!isAddingCategory ? (
                <button
                  type="button"
                  onClick={() => setIsAddingCategory(true)}
                  className="inline-flex items-center gap-1 text-[11px] font-bold text-primary hover:text-primary-hover uppercase tracking-wider transition-colors cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>New Category</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsAddingCategory(false)}
                  className="text-[11px] font-bold text-text-muted hover:text-text-primary uppercase tracking-wider transition-colors cursor-pointer"
                >
                  Cancel
                </button>
              )}
            </div>

            {/* Inline Quick-Add Category Form */}
            {isAddingCategory ? (
              <div className="p-3 mb-2 bg-primary/5 border border-primary/20 rounded-xl space-y-2 animate-fade-in">
                <p className="text-[11px] font-bold text-text-primary uppercase tracking-wider flex items-center gap-1.5">
                  <Tag className="w-3 h-3 text-primary" />
                  <span>Create new category for future use</span>
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    placeholder="e.g. Generator Fuel, Water Bottles"
                    className="flex-1 px-3 py-1.5 text-[11px] font-bold bg-surface border border-border rounded-lg text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring"
                    autoFocus
                  />
                  <button
                    type="button"
                    disabled={isSavingCategory || !newCategoryName.trim()}
                    onClick={handleCreateCategory}
                    className="px-3 py-1.5 text-[11px] font-bold bg-primary hover:bg-primary-hover text-white rounded-lg transition-colors disabled:opacity-disabled flex items-center gap-1 cursor-pointer uppercase tracking-wider"
                  >
                    {isSavingCategory ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Check className="w-3 h-3" />
                    )}
                    <span>Save</span>
                  </button>
                </div>
              </div>
            ) : isEditingCategory ? (
              <div className="p-3 mb-2 bg-primary/5 border border-primary/20 rounded-xl space-y-2 animate-fade-in">
                <p className="text-[11px] font-bold text-text-primary uppercase tracking-wider flex items-center gap-1.5">
                  <Pencil className="w-3 h-3 text-primary" />
                  <span>Rename selected category</span>
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={editCategoryName}
                    onChange={(e) => setEditCategoryName(e.target.value)}
                    placeholder="Category name"
                    className="flex-1 px-3 py-1.5 text-[11px] font-bold bg-surface border border-border rounded-lg text-text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring"
                    autoFocus
                  />
                  <button
                    type="button"
                    disabled={isMutatingCategory || !editCategoryName.trim()}
                    onClick={handleSaveEditCategory}
                    className="px-3 py-1.5 text-[11px] font-bold bg-primary hover:bg-primary-hover text-white rounded-lg transition-colors disabled:opacity-disabled flex items-center gap-1 cursor-pointer uppercase tracking-wider"
                  >
                    {isMutatingCategory ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    disabled={isMutatingCategory}
                    onClick={() => { setIsEditingCategory(false); setEditCategoryName(''); }}
                    className="px-2.5 py-1.5 text-[11px] font-bold text-text-secondary hover:text-text-primary bg-surface border border-border rounded-lg cursor-pointer uppercase tracking-wider"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <select
                    required
                    value={categoryId}
                    onChange={(e) => {
                      setCategoryId(e.target.value);
                      setIsConfirmingDeleteCategory(false);
                    }}
                    disabled={isLoadingCategories}
                    className="flex-1 px-3 py-2 border border-border rounded-xl bg-surface text-[11px] font-bold text-text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
                  >
                    <option value="" disabled>
                      {isLoadingCategories ? 'Loading categories...' : 'Select Category'}
                    </option>
                    {categories
                      .filter((c) => c.is_active)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleStartEditCategory}
                    disabled={!categoryId || isMutatingCategory}
                    title="Rename selected category"
                    aria-label="Edit selected category"
                    className="p-2 border border-border rounded-xl bg-surface hover:bg-surface-hover text-text-secondary hover:text-primary transition-colors disabled:opacity-disabled cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsConfirmingDeleteCategory((v) => !v)}
                    disabled={!categoryId || isMutatingCategory}
                    title="Delete selected category"
                    aria-label="Delete selected category"
                    className="p-2 border border-border rounded-xl bg-surface hover:bg-danger/10 text-text-secondary hover:text-danger transition-colors disabled:opacity-disabled cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                {isConfirmingDeleteCategory && categoryId && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-danger/10 border border-danger/30 text-[11px]">
                    <span className="font-bold text-danger truncate">
                      Remove &ldquo;{categories.find((c) => c.id === categoryId)?.name}&rdquo;?
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={isMutatingCategory}
                        onClick={handleConfirmDeleteCategory}
                        className="px-2.5 py-1 rounded bg-danger text-white font-bold uppercase tracking-wider cursor-pointer disabled:opacity-disabled"
                      >
                        {isMutatingCategory ? 'Removing...' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        disabled={isMutatingCategory}
                        onClick={() => setIsConfirmingDeleteCategory(false)}
                        className="px-2 py-1 rounded bg-surface border border-border text-text-secondary font-bold uppercase tracking-wider cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Quick-Preset Category Pills */}
            <div className="mt-2">
              <div className="flex flex-wrap gap-1.5">
                {QUICK_EXPENSE_PRESETS.map((preset, idx) => {
                  const Icon = preset.icon;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handlePresetClick(preset)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold bg-surface-hover hover:bg-primary/10 text-text-secondary hover:text-primary border border-border hover:border-primary/30 transition-all cursor-pointer shadow-2xs"
                    >
                      <Icon className="w-2.5 h-2.5 text-primary" />
                      <span>{preset.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 3. Quantity, One-Piece Unit Price & Total Amount Calculator Section */}
          <div className="p-3.5 bg-surface-hover/60 border border-border rounded-xl space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-text-secondary uppercase tracking-wider flex items-center gap-1.5">
                <Calculator className="w-3.5 h-3.5 text-primary" />
                <span>Quantity & Unit Price Calculator</span>
              </span>
              {parsedUnitPreview > 0 && parsedTotalPreview > 0 && (
                <span className="px-2 py-0.5 rounded-md bg-primary/10 text-primary text-[11px] font-bold">
                  {parsedQtyPreview} × Rs. {parsedUnitPreview.toLocaleString()} = Rs.{' '}
                  {parsedTotalPreview.toLocaleString()}
                </span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              {/* Quantity */}
              <div>
                <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                  Quantity (Qty)
                </label>
                <div className="relative">
                  <Package className="w-3.5 h-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={quantity}
                    onChange={(e) => handleQuantityChange(e.target.value)}
                    placeholder="1"
                    className="w-full pl-7 pr-2.5 py-2 border border-border rounded-lg bg-surface text-[11px] font-bold text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
                  />
                </div>
              </div>

              {/* 1 Piece / Unit Price */}
              <div>
                <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                  1 Piece Price (PKR)
                </label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-text-muted">
                    Rs.
                  </span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={unitPrice}
                    onChange={(e) => handleUnitPriceChange(e.target.value)}
                    placeholder="e.g. 50"
                    className="w-full pl-8 pr-2.5 py-2 border border-border rounded-lg bg-surface text-[11px] font-bold text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
                  />
                </div>
              </div>

              {/* Total Amount */}
              <div>
                <label className="block text-[11px] font-bold text-primary uppercase tracking-wider mb-1">
                  Total Amount *
                </label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-primary">
                    Rs.
                  </span>
                  <input
                    required={items.length === 0}
                    type="number"
                    min="1"
                    step="1"
                    value={amount}
                    onChange={(e) => handleTotalAmountChange(e.target.value)}
                    placeholder="e.g. 300"
                    className="w-full pl-8 pr-2.5 py-2 border border-primary/50 rounded-lg bg-surface text-[11px] font-bold text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
                  />
                </div>
              </div>
            </div>

            {/* Active Item Description + Next Expense Action */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2 pt-1">
              <div className="flex-1">
                <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                  Item Description <span className="text-text-muted">(e.g. Bottles, Roti, Chai)</span>
                </label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="e.g. Bottles, Roti, Chai, Biscuits"
                  className="w-full px-3 py-2 border border-border rounded-lg bg-surface text-[11px] font-bold text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
                />
              </div>
              <button
                type="button"
                onClick={handleNextExpense}
                disabled={!amount || Math.round(parseFloat(amount)) <= 0}
                className="px-3.5 py-2 text-[11px] font-bold uppercase tracking-wider text-primary bg-primary/10 hover:bg-primary/20 border border-primary/30 rounded-lg transition-colors disabled:opacity-disabled flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Next Expense</span>
              </button>
            </div>
          </div>

          {/* 4. Payment Method Channel — EXP-FIX-04: CARD and OTHER added */}
          <div>
            <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1.5">
              Payment Channel *
            </label>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { method: 'CASH', label: 'Cash', Icon: Banknote },
                  ...(isOrgAdmin
                    ? ([
                        { method: 'BANK_TRANSFER', label: 'Bank', Icon: CreditCard },
                        { method: 'EASYPAISA', label: 'EasyPaisa', Icon: Smartphone },
                        { method: 'JAZZCASH', label: 'JazzCash', Icon: Smartphone },
                        { method: 'CARD', label: 'Card', Icon: CreditCard },
                        { method: 'OTHER', label: 'Other', Icon: Banknote },
                      ] as const)
                    : []),
                ] as const
              ).map(({ method, label, Icon }) => (
                <button
                  key={method}
                  type="button"
                  onClick={() => {
                    setPaymentMethod(method);
                    if (method === 'CASH') setSelectedAccountId('');
                  }}
                  className={`flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl border text-center transition-all cursor-pointer ${
                    paymentMethod === method
                      ? 'bg-primary/10 border-primary text-primary font-bold shadow-2xs'
                      : 'bg-surface border-border text-text-secondary hover:bg-surface-hover'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span className="text-[11px] font-bold uppercase tracking-wider truncate">{label}</span>
                </button>
              ))}
            </div>
            {isOrgAdmin && isDigitalMethod && (
              <div className="mt-2">
                <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                  Business Account *
                </label>
                <select
                  value={selectedAccountId}
                  onChange={(e) => setSelectedAccountId(e.target.value)}
                  required
                  className="w-full px-3 py-2 border border-border rounded-xl bg-surface text-xs font-bold text-text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring"
                >
                  <option value="">Select active business account...</option>
                  {selectableAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({acc.account_type} • {acc.account_number_masked})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 5. Expense Date & Reference Number */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                Expense Date
              </label>
              <input
                type="date"
                value={expenseDate}
                onChange={(e) => setExpenseDate(e.target.value)}
                className="w-full px-3 py-2 border border-border rounded-xl bg-surface text-[11px] font-bold text-text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
              />
            </div>

            <div>
              <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                Ref / Bill # <span className="text-text-muted">(Opt)</span>
              </label>
              <input
                type="text"
                value={referenceNo}
                onChange={(e) => setReferenceNo(e.target.value)}
                placeholder="e.g. Consumer or Bill #"
                className="w-full px-3 py-2 border border-border rounded-xl bg-surface text-[11px] font-bold text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring shadow-2xs"
              />
            </div>
          </div>

              </div>
              {/* END LEFT COLUMN */}

              {/* RIGHT COLUMN: Live Invoice Items List + Remarks */}
              <div className="lg:col-span-5 flex flex-col gap-3.5">
                <div className="p-3.5 bg-surface-hover/50 border border-border rounded-xl flex flex-col flex-1 min-h-[210px]">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-border">
                    <span className="text-[11px] font-bold text-text-secondary uppercase tracking-wider flex items-center gap-1.5">
                      <ListChecks className="w-3.5 h-3.5 text-primary" />
                      <span>Invoice Items ({totalItemCount})</span>
                    </span>
                    <span className="text-xs font-extrabold text-primary tabular-nums">
                      Rs. {runningInvoiceTotal.toLocaleString()}
                    </span>
                  </div>

                  <div className="flex-1 overflow-y-auto custom-scrollbar space-y-1.5 max-h-[250px] pr-0.5">
                    {items.map((item, idx) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-surface border border-border text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="font-bold text-text-primary truncate">
                            {idx + 1}. {item.description}
                          </div>
                          <div className="text-[10px] text-text-muted tabular-nums">
                            {item.quantity} × Rs. {item.unitPrice.toLocaleString()}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-bold text-text-primary tabular-nums">
                            Rs. {item.amount.toLocaleString()}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(item.id)}
                            className="p-1 text-text-muted hover:text-danger rounded transition-colors cursor-pointer"
                            aria-label={`Remove ${item.description}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}

                    {/* Active item preview row */}
                    {parsedTotalPreview > 0 ? (
                      <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-primary/5 border border-dashed border-primary/40 text-[11px]">
                        <div className="min-w-0">
                          <div className="font-bold text-primary truncate">
                            {items.length + 1}. {description.trim() || 'Current Item (Active)'}
                          </div>
                          <div className="text-[10px] text-text-secondary tabular-nums">
                            {parsedQtyPreview} × Rs. {(parsedUnitPreview || parsedTotalPreview).toLocaleString()} • Entering now
                          </div>
                        </div>
                        <span className="font-bold text-primary tabular-nums shrink-0">
                          Rs. {parsedTotalPreview.toLocaleString()}
                        </span>
                      </div>
                    ) : items.length === 0 ? (
                      <div className="py-8 text-center text-[11px] text-text-muted">
                        Enter an item amount and click <strong className="text-text-secondary">Next Expense</strong> to add multiple items to this invoice.
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Remarks */}
                <div>
                  <label className="block text-[11px] font-bold text-text-secondary uppercase tracking-wider mb-1">
                    Remarks <span className="text-text-muted">(Opt)</span>
                  </label>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={2}
                    placeholder="Paid to vendor / Utility paid via cash drawer"
                    className="w-full px-3 py-2 border border-border rounded-xl bg-surface text-[11px] font-bold text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus-ring resize-none shadow-2xs"
                  />
                </div>
              </div>
              {/* END RIGHT COLUMN */}
            </div>
          </div>

          {/* Footer Actions — Pinned cleanly outside scrollable body */}
          <div className="px-6 py-3.5 border-t border-border flex items-center justify-between gap-3 bg-surface shrink-0">
            <div className="text-xs font-bold text-text-secondary tabular-nums">
              Invoice Total:{' '}
              <span className="text-sm font-extrabold text-primary">
                Rs. {runningInvoiceTotal.toLocaleString()}
              </span>
              {totalItemCount > 1 && (
                <span className="ml-1.5 text-[11px] text-text-muted">
                  ({totalItemCount} items • 1 invoice)
                </span>
              )}
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-text-secondary hover:text-text-primary bg-surface-hover rounded-xl transition-colors cursor-pointer border border-border"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isAdding || !categoryId || runningInvoiceTotal <= 0}
                onClick={() => saveExpenseInvoice(true)}
                className="px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-primary bg-primary/10 hover:bg-primary/20 border border-primary/30 rounded-xl transition-all disabled:opacity-disabled flex items-center gap-1.5 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Save &amp; Print (80mm)</span>
              </button>
              <button
                type="submit"
                disabled={isAdding || !categoryId || runningInvoiceTotal <= 0}
                className="px-5 py-2 text-[11px] font-bold uppercase tracking-wider text-white bg-primary hover:bg-primary-hover active:bg-primary-active rounded-xl transition-all shadow-2xs hover:shadow-xs disabled:opacity-disabled flex items-center gap-1.5 cursor-pointer"
              >
                {isAdding ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Recording...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>Record Expense</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
