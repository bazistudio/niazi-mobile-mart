import { create } from 'zustand';

export type StockThresholdFilter =
  | 'all'
  | 'in_stock'
  | '0'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '50'
  | '100'
  | '200';

export const STOCK_THRESHOLD_OPTIONS: ReadonlyArray<{
  value: StockThresholdFilter;
  label: string;
}> = [
  { value: 'all', label: 'All Stock' },
  { value: 'in_stock', label: 'In Stock' },
  { value: '0', label: '0 Stock' },
  { value: '1', label: '1 Stock' },
  { value: '2', label: '2 Stock' },
  { value: '3', label: '3 Stock' },
  { value: '4', label: '4 Stock' },
  { value: '5', label: '5 Stock' },
  { value: '50', label: '50 Stock' },
  { value: '100', label: '100 Stock' },
  { value: '200', label: '200 Stock' },
];

export function matchesStockThreshold(
  stock: number | null | undefined,
  filter: StockThresholdFilter
): boolean {
  if (filter === 'all') return true;
  const qty = Number(stock ?? 0);
  if (filter === 'in_stock') return qty >= 1;
  const threshold = Number(filter);
  return qty <= threshold;
}

const PENDING_VOUCHER_STORAGE_KEY = 'nmm_voucher_pending_admin_products';

function loadPendingIds(): string[] {
  try {
    const raw = localStorage.getItem(PENDING_VOUCHER_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function savePendingIds(ids: string[]): void {
  try {
    localStorage.setItem(PENDING_VOUCHER_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage quota errors
  }
}

interface InventoryUIState {
  isAddProductOpen: boolean;
  setAddProductOpen: (isOpen: boolean) => void;
  stockThresholdFilter: StockThresholdFilter;
  setStockThresholdFilter: (filter: StockThresholdFilter) => void;
  pendingVoucherProductIds: string[];
  markVoucherProductPending: (productId: string) => void;
  clearVoucherProductPending: (productId: string) => void;
}

export const useInventoryUIStore = create<InventoryUIState>((set) => ({
  isAddProductOpen: false,
  setAddProductOpen: (isOpen) => set({ isAddProductOpen: isOpen }),
  stockThresholdFilter: 'all',
  setStockThresholdFilter: (filter) => set({ stockThresholdFilter: filter }),
  pendingVoucherProductIds: loadPendingIds(),
  markVoucherProductPending: (productId) =>
    set((state) => {
      if (!productId || state.pendingVoucherProductIds.includes(productId)) return state;
      const next = [productId, ...state.pendingVoucherProductIds];
      savePendingIds(next);
      return { pendingVoucherProductIds: next };
    }),
  clearVoucherProductPending: (productId) =>
    set((state) => {
      if (!productId || !state.pendingVoucherProductIds.includes(productId)) return state;
      const next = state.pendingVoucherProductIds.filter((id) => id !== productId);
      savePendingIds(next);
      return { pendingVoucherProductIds: next };
    }),
}));
