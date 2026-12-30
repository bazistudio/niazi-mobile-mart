/**
 * Stage 1D-2 — Pure helpers for Mobile POS digital payment account selection.
 *
 * Mirrors Stage 1D-1 backend account-type compatibility rules:
 *   EASYPAISA     -> EASYPAISA
 *   JAZZCASH      -> JAZZCASH
 *   BANK_TRANSFER -> BANK
 *   BANK          -> BANK
 *
 * Frontend validation is UX-only; the Stage 1D-1 backend remains authoritative
 * for account ownership, active state, branch access, and ledger posting.
 */

export type MobileSalePaymentMethod =
  | 'CASH'
  | 'JAZZCASH'
  | 'EASYPAISA'
  | 'BANK_TRANSFER'
  | 'BANK'
  | 'CARD'
  | 'CREDIT';

export type DigitalBusinessAccountType = 'JAZZCASH' | 'EASYPAISA' | 'BANK';

export interface MobileSplitPaymentLine {
  id: string;
  method: MobileSalePaymentMethod;
  amount: number;
  reference?: string;
  accountId?: string | null;
}

export interface MobileSelectableAccountLike {
  id: string;
  name: string;
  account_type: string;
  account_number_masked: string;
  bank_name?: string | null;
}

export const DIGITAL_PAYMENT_METHOD_TO_ACCOUNT_TYPE: Readonly<
  Record<string, DigitalBusinessAccountType>
> = {
  EASYPAISA: 'EASYPAISA',
  JAZZCASH: 'JAZZCASH',
  BANK_TRANSFER: 'BANK',
  BANK: 'BANK',
};

export function isDigitalMobilePaymentMethod(method: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    DIGITAL_PAYMENT_METHOD_TO_ACCOUNT_TYPE,
    String(method || '').trim().toUpperCase()
  );
}

export function getRequiredAccountTypeForMethod(
  method: string
): DigitalBusinessAccountType | null {
  const key = String(method || '').trim().toUpperCase();
  return DIGITAL_PAYMENT_METHOD_TO_ACCOUNT_TYPE[key] ?? null;
}

export function filterCompatibleAccounts<T extends { id: string; account_type: string }>(
  accounts: readonly T[],
  method: string
): T[] {
  const requiredType = getRequiredAccountTypeForMethod(method);
  if (!requiredType) return [];
  return accounts.filter(
    (acc) => String(acc.account_type || '').trim().toUpperCase() === requiredType
  );
}

export function formatSelectableAccountLabel(acc: MobileSelectableAccountLike): string {
  const parts = [acc.name];
  if (acc.bank_name && acc.account_type === 'BANK') {
    parts.push(acc.bank_name);
  }
  const masked = acc.account_number_masked ? ` (${acc.account_number_masked})` : '';
  return `${parts.join(' · ')} — ${acc.account_type}${masked}`;
}

/**
 * Applies a partial update to a split payment line while ensuring accountId
 * stays valid for the line's payment method:
 * - Switching to a non-digital method (CASH, CARD, CREDIT) always clears accountId.
 * - Switching to an incompatible digital method clears accountId (never silently
 *   auto-selects an arbitrary account).
 */
export function applyPaymentLinePatch(
  line: MobileSplitPaymentLine,
  patch: Partial<Pick<MobileSplitPaymentLine, 'method' | 'amount' | 'reference' | 'accountId'>>,
  accounts: readonly { id: string; account_type: string }[]
): MobileSplitPaymentLine {
  const next: MobileSplitPaymentLine = { ...line, ...patch };
  const requiredType = getRequiredAccountTypeForMethod(next.method);

  if (!requiredType) {
    return { ...next, accountId: null };
  }

  if (next.accountId) {
    const stillCompatible = filterCompatibleAccounts(accounts, next.method).some(
      (acc) => acc.id === next.accountId
    );
    if (!stillCompatible) {
      return { ...next, accountId: null };
    }
  }

  return next;
}

/**
 * Validates that every digital payment leg with amount > 0 has a selected,
 * type-compatible business account before submission.
 */
export function validateDigitalPaymentAccounts(
  lines: readonly MobileSplitPaymentLine[],
  accounts: readonly { id: string; account_type: string }[],
  accountsLoading: boolean,
  accountsError: string | null
): string | null {
  const activeDigitalLines = lines.filter(
    (line) =>
      Number.isFinite(line.amount) &&
      line.amount > 0 &&
      isDigitalMobilePaymentMethod(line.method)
  );

  if (activeDigitalLines.length === 0) {
    return null;
  }

  if (accountsLoading) {
    return 'Business accounts are still loading. Please wait a moment and try again.';
  }

  if (accountsError) {
    return 'Unable to load business accounts. Please retry loading accounts before submitting a digital payment.';
  }

  for (const line of activeDigitalLines) {
    const requiredType = getRequiredAccountTypeForMethod(line.method)!;
    const compatible = filterCompatibleAccounts(accounts, line.method);
    if (compatible.length === 0) {
      return `No active ${requiredType} business account is available for ${line.method}. Please configure one or use another payment method.`;
    }
    const selectedId = typeof line.accountId === 'string' ? line.accountId.trim() : '';
    if (!selectedId || !compatible.some((acc) => acc.id === selectedId)) {
      return `Please select a valid ${requiredType} business account for the ${line.method} payment.`;
    }
  }

  return null;
}

export interface MobileSalePaymentPayloadItem {
  method: MobileSalePaymentMethod;
  amount: number;
  referenceNumber: string | null;
  accountId?: string | null;
}

/**
 * Builds the canonical `payments` array for POST /api/mobiles/sales.
 * - Digital legs include their own selected `accountId`.
 * - CASH and other non-digital legs omit `accountId`.
 */
export function buildMobileSalePaymentsPayload(
  lines: readonly MobileSplitPaymentLine[]
): MobileSalePaymentPayloadItem[] {
  return lines.map((p) => {
    const base: MobileSalePaymentPayloadItem = {
      method: p.method,
      amount: p.amount,
      referenceNumber: p.reference ?? null,
    };
    if (isDigitalMobilePaymentMethod(p.method)) {
      const trimmed = typeof p.accountId === 'string' ? p.accountId.trim() : '';
      base.accountId = trimmed || null;
    }
    return base;
  });
}
