/**
 * Mobile Sale PostgreSQL Repository
 *
 * Implements atomic, concurrency-safe mobile device checkout:
 *  - Verifies and locks requested mobile devices with SELECT FOR UPDATE
 *  - Enforces branch/organization isolation
 *  - Verifies status = 'IN_STOCK' (fails if already SOLD or under INSPECTION)
 *  - Generates concurrency-safe user-scoped invoice number
 *  - Creates core sales record with performed_by = authenticated user UUID
 *  - Inserts mobile_sale_items with immutable snapshots and sold_by attribution
 *  - Records sale_payments (CASH, CARD, BANK_TRANSFER, EASYPAISA, JAZZCASH, OTHER)
 *  - Posts to customer_ledger_entries if credit is used (enforces credit limit)
 *  - Enforces active cash_sessions when CASH payment is accepted & inserts cash_movements
 *  - Updates mobile_devices: status -> 'SOLD', sale_id -> sales.id
 *  - Inserts mobile_device_movements audit row (movement_type = 'SOLD')
 *  - Returns complete invoice and cashier/receipt payload
 */

import { Pool, PoolClient } from 'pg';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { writeChangeLogEntry } from './change_log.repo';

// ─── Domain Types & Errors ────────────────────────────────────────────────────

export class MobileSaleRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'MobileSaleRepoError';
  }
}

export interface MobileSaleItemInput {
  deviceId: string;
  salePrice: number;
}

export interface MobileSalePaymentInput {
  method: 'CASH' | 'CARD' | 'BANK_TRANSFER' | 'BANK' | 'EASYPAISA' | 'JAZZCASH' | 'OTHER' | 'CREDIT';
  amount: number;
  referenceNumber?: string | null;
  notes?: string | null;
  accountId?: string | null;
  account_id?: string | null;
}

const DIGITAL_MOBILE_SALE_METHODS = new Set(['EASYPAISA', 'JAZZCASH', 'BANK_TRANSFER', 'BANK']);
const ACCOUNT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METHOD_TO_EXPECTED_ACCOUNT_TYPE: Record<string, string> = {
  EASYPAISA: 'EASYPAISA',
  JAZZCASH: 'JAZZCASH',
  BANK_TRANSFER: 'BANK',
  BANK: 'BANK',
};

/**
 * Canonicalizes a Mobile POS payment method to match the PostgreSQL
 * `sale_payments_payment_method_check` constraint (matching sale.repo.ts):
 *   BANK -> BANK_TRANSFER
 * Business account type validation remains separate (`BANK_TRANSFER` -> `BANK`).
 */
export function normalizeMobileSalePaymentMethod(method: string | null | undefined): string {
  const upper = String(method ?? '').trim().toUpperCase();
  if (upper === 'BANK') {
    return 'BANK_TRANSFER';
  }
  return upper;
}

/**
 * Normalizes a payment leg's target business account ID.
 * - Non-digital methods (including CASH, CREDIT, CARD, OTHER) always normalize to null.
 * - Digital methods (EASYPAISA, JAZZCASH, BANK_TRANSFER, BANK) accept camelCase `accountId`
 *   or snake_case `account_id`, trimmed to a non-empty string or null.
 */
export function normalizeMobileSalePaymentAccountId(
  p: Pick<MobileSalePaymentInput, 'method' | 'accountId' | 'account_id'>
): string | null {
  const method = normalizeMobileSalePaymentMethod(p.method);
  if (!DIGITAL_MOBILE_SALE_METHODS.has(method)) {
    return null;
  }
  const raw = p.accountId ?? p.account_id ?? null;
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface CompleteMobileSaleDto {
  items: MobileSaleItemInput[];
  payments: MobileSalePaymentInput[];
  customerId?: string | null;
  branchId?: string | null;
  notes?: string | null;
  idempotencyKey?: string | null;
  /**
   * Phase 4 Stage C — Cashier-controlled advance application.
   * Whole PKR integer >= 0. Omitting is equivalent to 0.
   * Walk-in sales (customerId = null) must omit or pass 0.
   * Backend validates against live locked customer ledger balance.
   */
  advanceApplied?: number | null;
}

export interface MobileSaleResult {
  saleId: string;
  invoiceNumber: string;
  branchId: string;
  customerId: string | null;
  customerName: string | null;
  subtotal: number;
  discount: number;
  totalAmount: number;
  paidAmount: number;
  changeAmount: number;
  creditAmount: number;
  paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
  /** Phase 4 Stage C — Advance amount applied to this invoice (0 when not used). */
  advanceApplied: number;
  devices: Array<{
    deviceId: string;
    brand: string;
    model: string;
    imei1: string;
    imei2: string | null;
    salePrice: number;
    costPrice: number;
  }>;
  payments: Array<{
    id: string;
    method: string;
    amount: number;
  }>;
  cashier: {
    userId: string;
    name: string;
    role: string;
  };
  customerBalanceAfter: number | null;
  createdAt: string;
}

function getPeriodYYYYMM(): string {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${year}${month}`;
}


// ─── Idempotency Helpers (Phase 2) ──────────────────────────────────────────

/**
 * Validates idempotency key according to strict Phase 2 security contract.
 * Rejects whitespace, colons, alien prefixes, and length > 128.
 * Preserves null/undefined for backward compatibility.
 */
export function validateMobileIdempotencyKey(key?: string | null): string | null {
  if (key === undefined || key === null) {
    return null;
  }
  if (typeof key !== 'string') {
    throw new MobileSaleRepoError('Invalid idempotency key: must be a string.', 400);
  }
  if (key.length === 0) {
    throw new MobileSaleRepoError('Invalid idempotency key: cannot be empty string.', 400);
  }
  if (key !== key.trim()) {
    throw new MobileSaleRepoError('Invalid idempotency key: leading or trailing whitespace is not permitted.', 400);
  }
  if (key.length > 128) {
    throw new MobileSaleRepoError('Invalid idempotency key: exceeds maximum length of 128 characters.', 400);
  }
  if (key.includes(':')) {
    throw new MobileSaleRepoError('Invalid idempotency key: colon character is reserved and not permitted.', 400);
  }
  if (
    key.startsWith('pos_txn_') ||
    key.startsWith('pos_exchange_') ||
    key.startsWith('exchange:') ||
    key.startsWith('mobiles:')
  ) {
    throw new MobileSaleRepoError('Invalid idempotency key: reserved workflow prefix.', 400);
  }
  return key;
}

/**
 * Computes deterministic canonical SHA-256 hash of the financially binding fields.
 * Items are canonically sorted by deviceId using locale-independent ASCII comparison.
 * Payments preserve exact submission order because order dictates allocation.
 * Informational metadata (notes, references) is excluded.
 */
export function computeMobilePayloadHash(dto: CompleteMobileSaleDto, authoritativeBranchId: string): string {
  const canonical = {
    branch_id: authoritativeBranchId,
    customer_id: dto.customerId ?? null,
    items: [...dto.items]
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0))
      .map((i) => ({
        deviceId: i.deviceId,
        salePrice: i.salePrice,
      })),
    payments: dto.payments
      ? dto.payments.map((p) => ({
          method: normalizeMobileSalePaymentMethod(p.method),
          amount: p.amount,
          accountId: normalizeMobileSalePaymentAccountId(p),
        }))
      : [],
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Derives deterministic 32-bit signed integer pair for PostgreSQL pg_advisory_xact_lock.
 * Scoped to workflow namespace 'mobiles', branch_id, and rawKey.
 */
function computeMobileAdvisoryLockKeys(branchId: string, rawKey: string): [number, number] {
  const hash = createHash('sha256').update(`mobiles:${branchId}:${rawKey}`).digest();
  const k1 = hash.readInt32BE(0);
  const k2 = hash.readInt32BE(4);
  return [k1, k2];
}

/**
 * Reconstructs original MobileSaleResult from committed immutable database records.
 * Verifies workflow ownership via mobile_sale_items existence.
 */
async function reconstructMobileSaleResult(
  pool: Pool,
  saleId: string,
  authoritativeBranchId: string
): Promise<MobileSaleResult | null> {
  const saleRes = await pool.query(
    `SELECT id, invoice_number, branch_id, customer_id, customer_name_snapshot,
            subtotal, discount, total_amount, paid_amount, change_amount,
            payment_status, performed_by, created_at
     FROM sales
     WHERE id = $1`,
    [saleId]
  );
  if (saleRes.rows.length === 0) {
    return null;
  }
  const s = saleRes.rows[0];

  // Verify branch match
  if (s.branch_id !== authoritativeBranchId) {
    throw new MobileSaleRepoError('Cross-branch sale access denied during idempotency replay.', 403);
  }

  // 1. Query mobile_sale_items and verify workflow ownership
  const itemsRes = await pool.query(
    `SELECT device_id, brand_snapshot, model_snapshot, imei1_snapshot, imei2_snapshot,
            sale_price, cost_price_snapshot
     FROM mobile_sale_items
     WHERE sale_id = $1
     ORDER BY created_at ASC, id ASC`,
    [saleId]
  );
  if (itemsRes.rows.length === 0) {
    throw new MobileSaleRepoError('Idempotency key collision detected with non-mobile workflow.', 409);
  }

  const devices: MobileSaleResult['devices'] = itemsRes.rows.map((r: any) => ({
    deviceId: r.device_id,
    brand: r.brand_snapshot,
    model: r.model_snapshot,
    imei1: r.imei1_snapshot,
    imei2: r.imei2_snapshot,
    salePrice: Number(r.sale_price),
    costPrice: Number(r.cost_price_snapshot),
  }));

  // 2. Query original sale_payments
  const paymentsRes = await pool.query(
    `SELECT id, payment_method, amount
     FROM sale_payments
     WHERE sale_id = $1
     ORDER BY created_at ASC, id ASC`,
    [saleId]
  );
  const payments: MobileSaleResult['payments'] = paymentsRes.rows.map((r: any) => ({
    id: r.id,
    method: r.payment_method,
    amount: Number(r.amount),
  }));

  // 3. Query cashier attribution
  let cashier = {
    userId: s.performed_by || '',
    name: 'Unknown Cashier',
    role: 'STAFF',
  };
  if (s.performed_by) {
    const userRes = await pool.query(
      `SELECT id, username, role FROM users WHERE id = $1`,
      [s.performed_by]
    );
    if (userRes.rows.length > 0) {
      cashier = {
        userId: userRes.rows[0].id,
        name: userRes.rows[0].username,
        role: userRes.rows[0].role,
      };
    }
  }

  const subtotal = Number(s.subtotal);
  const discount = Number(s.discount);
  const totalAmount = Number(s.total_amount);
  const paidAmount = Number(s.paid_amount);
  const changeAmount = Number(s.change_amount);
  const creditAmount = Math.max(0, totalAmount - paidAmount);

  // 4. CL-3 (CL3-02) — Structured ledger replay (entry_type-based with legacy fallback)
  // New CL-3 sales post one SALE debit (totalAmount) and, when newPaymentApplied > 0,
  // one PAYMENT credit (newPaymentApplied = paidAmount - advanceApplied).
  // Legacy pre-CL-3 sales may have 'Advance applied' and/or 'Mobile Sale Credit' SALE rows.
  let customerBalanceAfter: number | null = null;
  let advanceApplied = 0;

  if (s.customer_id) {
    const ledgerEntries = await pool.query(
      `SELECT entry_type, debit, credit, balance_after, description
       FROM customer_ledger_entries
       WHERE reference_id = $1`,
      [saleId]
    );

    if (ledgerEntries.rows.length > 0) {
      const legacyAdvanceRows = ledgerEntries.rows.filter(
        (row: any) =>
          typeof row.description === 'string' &&
          row.description.startsWith('Advance applied')
      );
      const legacyCreditRows = ledgerEntries.rows.filter(
        (row: any) =>
          typeof row.description === 'string' &&
          row.description.startsWith('Mobile Sale Credit')
      );

      if (legacyAdvanceRows.length > 1) {
        throw new MobileSaleRepoError(
          `Ledger integrity error: multiple advance-consumption entries found for sale '${saleId}'. Manual investigation required.`,
          500
        );
      }
      if (legacyCreditRows.length > 1) {
        throw new MobileSaleRepoError(
          `Ledger integrity error: multiple credit-debt entries found for sale '${saleId}'. Manual investigation required.`,
          500
        );
      }

      if (legacyAdvanceRows.length > 0) {
        // Legacy pre-CL-3 format
        const advanceRow = legacyAdvanceRows[0];
        const creditRow = legacyCreditRows[0] ?? null;
        advanceApplied = Number(advanceRow.debit);
        customerBalanceAfter = creditRow !== null ? Number(creditRow.balance_after) : Number(advanceRow.balance_after);
      } else {
        // CL-3 structured format: identify by entry_type ('SALE' posted first, 'PAYMENT' posted second)
        const saleRows = ledgerEntries.rows.filter((row: any) => row.entry_type === 'SALE');
        const paymentRows = ledgerEntries.rows.filter((row: any) => row.entry_type === 'PAYMENT');
        if (saleRows.length > 1 || paymentRows.length > 1) {
          throw new MobileSaleRepoError(
            `Ledger integrity error: duplicate SALE or PAYMENT entries found for sale '${saleId}'. Manual investigation required.`,
            500
          );
        }
        const saleRow = saleRows[0] ?? null;
        const paymentRow = paymentRows[0] ?? null;
        const newPaymentCredited = paymentRow ? Number(paymentRow.credit) : 0;
        advanceApplied = Math.max(0, paidAmount - newPaymentCredited);
        if (paymentRow !== null) {
          customerBalanceAfter = Number(paymentRow.balance_after);
        } else if (saleRow !== null) {
          customerBalanceAfter = Number(saleRow.balance_after);
        }
      }
    }
  }

  return {
    saleId: s.id,
    invoiceNumber: s.invoice_number,
    branchId: s.branch_id,
    customerId: s.customer_id ?? null,
    customerName: s.customer_name_snapshot ?? 'Walk-In Customer',
    subtotal,
    discount,
    totalAmount,
    paidAmount,
    changeAmount,
    creditAmount,
    paymentStatus: s.payment_status,
    advanceApplied,
    devices,
    payments,
    cashier,
    customerBalanceAfter,
    createdAt: s.created_at,
  };
}

// ─── Core Transactional Sale Execution ─────────────────────────────────────────

export async function executeMobileSale(
  pool: Pool,
  dto: CompleteMobileSaleDto,
  authIdentity: {
    userId: string;
    username: string;
    role: string;
    organizationId: string;
    branchId: string | null;
  },
  isOrgAdmin: boolean
): Promise<MobileSaleResult> {
  if (!dto.items || dto.items.length === 0) {
    throw new MobileSaleRepoError('Cart cannot be empty. At least one mobile device must be selected.', 400);
  }

  // Branch Scoping: Org-Admin may specify branchId; staff always locked to token branch_id
  const branchId = isOrgAdmin && dto.branchId ? dto.branchId : authIdentity.branchId;
  if (!branchId) {
    throw new MobileSaleRepoError('Branch ID is required to process mobile sale.', 400);
  }
  const organizationId = authIdentity.organizationId;
  const uid = authIdentity.userId;

  // Phase 1: Defensive validation for item prices (Safe Integer Whole PKR)
  let subtotalSum = 0;
  for (const item of dto.items) {
    if (!item.deviceId || typeof item.deviceId !== 'string') {
      throw new MobileSaleRepoError('Invalid device ID in sale cart.', 400);
    }
    if (
      typeof item.salePrice !== 'number' ||
      !Number.isSafeInteger(item.salePrice) ||
      item.salePrice < 0
    ) {
      throw new MobileSaleRepoError(
        `Invalid sale price for device ${item.deviceId}. Price must be a non-negative whole PKR integer.`,
        400
      );
    }
    subtotalSum += item.salePrice;
    if (!Number.isSafeInteger(subtotalSum)) {
      throw new MobileSaleRepoError('Aggregate sale subtotal exceeds safe integer bounds.', 400);
    }
  }

  // Validate duplicate device IDs in same request
  const uniqueDeviceIds = new Set(dto.items.map((i) => i.deviceId));
  if (uniqueDeviceIds.size !== dto.items.length) {
    throw new MobileSaleRepoError('Duplicate mobile device entries found in the cart.', 400);
  }

  // Phase 1: Defensive validation for payment tender lines before database acquisition
  const paymentsList = dto.payments || [];
  let tenderCheckSum = 0;
  for (const p of paymentsList) {
    if (
      typeof p.amount !== 'number' ||
      !Number.isSafeInteger(p.amount) ||
      p.amount < 0
    ) {
      throw new MobileSaleRepoError(
        `Invalid payment amount for ${p.method || 'tender'}. Amount must be a non-negative whole PKR integer.`,
        400
      );
    }
    if (p.amount > 0 && p.method !== 'CREDIT') {
      tenderCheckSum += p.amount;
      if (!Number.isSafeInteger(tenderCheckSum)) {
        throw new MobileSaleRepoError('Aggregate payment tender exceeds safe integer bounds.', 400);
      }
    }
  }

  // Defense-in-depth: Validate idempotency key contract directly inside repository
  const rawIdempotencyKey = validateMobileIdempotencyKey(dto.idempotencyKey);
  const storageKey = rawIdempotencyKey ? `mobiles:${rawIdempotencyKey}` : null;
  let incomingHash: string | null = null;
  if (rawIdempotencyKey) {
    incomingHash = computeMobilePayloadHash(dto, branchId);
    // ── Tier 1: Fast-Path Read-Only Check (No transaction client acquired) ──
    let existingRow: Record<string, unknown> | null = null;
    try {
      const existingRes = await pool.query(
        'SELECT sale_id, payload_hash FROM sale_idempotency_keys WHERE idempotency_key = $1 AND branch_id = $2',
        [storageKey, branchId]
      );
      if (existingRes.rows.length > 0) {
        existingRow = existingRes.rows[0] as Record<string, unknown>;
      }
    } catch (lookupErr: unknown) {
      const msg = (lookupErr as Error).message || String(lookupErr);
      if (
        msg.includes('sale_idempotency_keys') ||
        msg.includes('does not exist') ||
        (lookupErr as { code?: string }).code === '42P01'
      ) {
        console.error('[mobile_sale.repo] sale_idempotency_keys table missing. Failing closed.');
        throw new MobileSaleRepoError(
          'Sale service is temporarily unavailable: required idempotency schema has not been applied. Contact system administrator.',
          500
        );
      }
      throw lookupErr;
    }

    if (existingRow) {
      const storedHash = existingRow['payload_hash'] as string | null;
      if (storedHash === null || storedHash !== incomingHash) {
        throw new MobileSaleRepoError(
          `Idempotency key '${rawIdempotencyKey}' was already used for a different payload. Submit a new request with a unique idempotency key.`,
          409
        );
      }
      const existingSaleId = existingRow['sale_id'] as string;
      const replayedResult = await reconstructMobileSaleResult(pool, existingSaleId, branchId);
      if (replayedResult) {
        return replayedResult;
      }
      throw new MobileSaleRepoError('Original sale record could not be resolved during idempotency replay.', 500);
    }
  }

  const client: PoolClient = await pool.connect();

  try {
    await client.query('BEGIN');

    // ── Tier 2: Transaction-Scoped Advisory Lock & Re-Check Under Lock ──
    if (rawIdempotencyKey && storageKey && incomingHash) {
      const [k1, k2] = computeMobileAdvisoryLockKeys(branchId, rawIdempotencyKey);
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

      // Re-check under exclusive lock
      const recheck = await client.query(
        'SELECT sale_id, payload_hash FROM sale_idempotency_keys WHERE idempotency_key = $1 AND branch_id = $2',
        [storageKey, branchId]
      );

      if (recheck.rows.length > 0) {
        // Another concurrent transaction committed while we waited!
        await client.query('ROLLBACK');
        const row = recheck.rows[0] as Record<string, unknown>;
        const storedHash = row['payload_hash'] as string | null;
        if (storedHash === null || storedHash !== incomingHash) {
          throw new MobileSaleRepoError(
            `Idempotency key '${rawIdempotencyKey}' was already used for a different payload. Submit a new request with a unique idempotency key.`,
            409
          );
        }
        const existingSaleId = row['sale_id'] as string;
        const replayedResult = await reconstructMobileSaleResult(pool, existingSaleId, branchId);
        if (replayedResult) {
          return replayedResult;
        }
        throw new MobileSaleRepoError('Original sale record could not be resolved during idempotency replay.', 500);
      }
    }

    // 1. Fetch & Lock Customer if specified
    let customerOpt: { id: string; name: string; credit_limit: number; is_active: number } | null = null;
    if (dto.customerId && dto.customerId !== 'walk-in') {
      const custRes = await client.query(
        'SELECT id, name, credit_limit, is_active FROM customers WHERE id = $1 FOR UPDATE',
        [dto.customerId]
      );
      if (custRes.rows.length === 0) {
        throw new MobileSaleRepoError(`Customer with ID '${dto.customerId}' not found.`, 404);
      }
      const c = custRes.rows[0];
      if (c.is_active !== 1) {
        throw new MobileSaleRepoError(`Customer '${c.name}' is inactive. Cannot proceed with sale.`, 400);
      }
      customerOpt = {
        id: c.id,
        name: c.name,
        credit_limit: Number(c.credit_limit ?? 0),
        is_active: c.is_active,
      };
    }

    // Phase C2: Validate and resolve customer advance application
    // Must occur inside the FOR UPDATE customer lock to serialize concurrent balance reads.
    const rawAdvance = dto.advanceApplied;
    let safeAdvanceApplied = 0;

    if (rawAdvance !== undefined && rawAdvance !== null && rawAdvance !== 0) {
      // Walk-in sales cannot carry an advance (route layer also enforces this, but fail defensively here)
      if (!customerOpt) {
        throw new MobileSaleRepoError(
          'Advance application requires a registered customer. Walk-in sales cannot use advance credit.',
          400
        );
      }
      // Reject non-integer, non-finite, negative, or non-safe values
      if (
        typeof rawAdvance !== 'number' ||
        !Number.isSafeInteger(rawAdvance) ||
        rawAdvance < 0
      ) {
        throw new MobileSaleRepoError(
          'Invalid advanceApplied: must be a non-negative whole PKR integer.',
          400
        );
      }
      // Read live authoritative customer ledger balance under the FOR UPDATE lock
      const advBalRes = await client.query(
        'SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal FROM customer_ledger_entries WHERE customer_id = $1',
        [customerOpt.id]
      );
      const liveBalance = Number(advBalRes.rows[0]?.bal ?? 0);
      // availableAdvance is positive only when balance is negative (customer has credit)
      const availableAdvance = Math.max(0, -liveBalance);

      if (rawAdvance > availableAdvance) {
        throw new MobileSaleRepoError(
          `Insufficient customer advance balance. Requested: Rs ${rawAdvance.toLocaleString()}, Available: Rs ${availableAdvance.toLocaleString()}.`,
          400
        );
      }
      // Advance cannot exceed the invoice total
      if (rawAdvance > subtotalSum) {
        throw new MobileSaleRepoError(
          `Advance applied (Rs ${rawAdvance.toLocaleString()}) cannot exceed invoice total (Rs ${subtotalSum.toLocaleString()}).`,
          400
        );
      }
      safeAdvanceApplied = rawAdvance;
    }

    // 2. Lock & Validate each mobile device in deterministic sorted order (Deadlock prevention)
    const sortedDeviceIds = Array.from(uniqueDeviceIds).sort();
    const lockedDevices: Array<{
      id: string;
      brand: string;
      model: string;
      color: string | null;
      storage: string | null;
      status: string;
      cost_price: number;
      expected_sale_price: number | null;
      branch_id: string;
      organization_id: string;
      imei1: string;
      imei2: string | null;
    }> = [];

    for (const devId of sortedDeviceIds) {
      const devRes = await client.query(
        `SELECT d.id, d.brand, d.model, d.color, d.storage, d.status, d.cost_price,
                d.expected_sale_price, d.branch_id, d.organization_id
         FROM mobile_devices d
         WHERE d.id = $1
         FOR UPDATE`,
        [devId]
      );

      if (devRes.rows.length === 0) {
        throw new MobileSaleRepoError(`Mobile device '${devId}' does not exist.`, 404);
      }

      const d = devRes.rows[0];

      // Verify Org and Branch ownership
      if (d.organization_id !== organizationId) {
        throw new MobileSaleRepoError(`Access denied: Device does not belong to your organization.`, 403);
      }
      if (d.branch_id !== branchId) {
        throw new MobileSaleRepoError(`Access denied: Device belongs to another branch.`, 403);
      }

      // Concurrency Gate: must be strictly IN_STOCK
      if (d.status === 'SOLD') {
        throw new MobileSaleRepoError(
          `Conflict: Mobile '${d.brand} ${d.model}' (ID: ${d.id}) has already been sold.`,
          409
        );
      }
      if (d.status !== 'IN_STOCK') {
        throw new MobileSaleRepoError(
          `Device '${d.brand} ${d.model}' cannot be sold because its current status is '${d.status}'.`,
          400
        );
      }

      // Fetch IMEIs for snapshot
      const imeiRes = await client.query(
        `SELECT imei, slot FROM mobile_imei_identifiers WHERE device_id = $1 ORDER BY slot ASC`,
        [devId]
      );
      const imei1 = imeiRes.rows.find((r) => r.slot === 'IMEI1')?.imei ?? '';
      const imei2 = imeiRes.rows.find((r) => r.slot === 'IMEI2')?.imei ?? null;

      if (!imei1) {
        throw new MobileSaleRepoError(`Device '${d.brand} ${d.model}' is missing registered IMEI1.`, 400);
      }

      lockedDevices.push({
        id: d.id,
        brand: d.brand,
        model: d.model,
        color: d.color,
        storage: d.storage,
        status: d.status,
        cost_price: Number(d.cost_price ?? 0),
        expected_sale_price: d.expected_sale_price ? Number(d.expected_sale_price) : null,
        branch_id: d.branch_id,
        organization_id: d.organization_id,
        imei1,
        imei2,
      });
    }

    // 3. Compute Totals & Enforce Minimum Sale Price Floor (Selling price must be at least purchase cost)
    for (const item of dto.items) {
      const dev = lockedDevices.find((d) => d.id === item.deviceId);
      if (dev && dev.cost_price > 0 && item.salePrice < dev.cost_price) {
        throw new MobileSaleRepoError(
          `Cannot complete sale: Selling price (Rs ${item.salePrice.toLocaleString()}) for '${dev.brand} ${dev.model}' cannot be below purchase cost (Rs ${dev.cost_price.toLocaleString()}).`,
          400
        );
      }
    }

    const subtotal = dto.items.reduce((acc, item) => acc + item.salePrice, 0);
    const totalAmount = subtotal; // Net amount

    // 4. Validate Payments & Allocation
    const paymentsList = dto.payments || [];
    let totalTendered = 0;
    const cleanPayments: Array<{
      id: string;
      method: string;
      amount: number;
      reference_number: string | null;
      notes: string | null;
      account_id: string | null;
    }> = [];

    for (const p of paymentsList) {
      if (
        typeof p.amount !== 'number' ||
        !Number.isSafeInteger(p.amount) ||
        p.amount < 0
      ) {
        throw new MobileSaleRepoError(
          `Invalid payment amount for ${p.method || 'tender'}. Amount must be a non-negative whole PKR integer.`,
          400
        );
      }
      if (p.amount > 0) {
        const normalizedMethod = normalizeMobileSalePaymentMethod(p.method);
        if (normalizedMethod === 'CREDIT') {
          // Handled via ledger allocation
          continue;
        }
        totalTendered += p.amount;
        if (!Number.isSafeInteger(totalTendered)) {
          throw new MobileSaleRepoError('Aggregate payment tender exceeds safe integer bounds.', 400);
        }
        cleanPayments.push({
          id: uuidv4(),
          method: normalizedMethod,
          amount: p.amount,
          reference_number: p.referenceNumber ?? null,
          notes: p.notes ?? null,
          account_id: normalizeMobileSalePaymentAccountId(p),
        });
      }
    }

    let recordedPaid = 0;
    let changeAmount = 0;
    let creditAmount = 0;
    let paymentStatus: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';

    // Phase C2: effectivePayable is the portion the customer must cover with tender.
    // Advance pre-pays safeAdvanceApplied, so tender only needs to cover the remainder.
    const effectivePayable = totalAmount - safeAdvanceApplied;

    if (totalTendered >= effectivePayable) {
      // Full tender covers effective payable; advance covers the rest.
      recordedPaid = totalAmount; // Full invoice is paid (advance + tender)
      changeAmount = totalTendered - effectivePayable; // Change on tender above effective payable
      creditAmount = 0;
      paymentStatus = 'PAID';
    } else {
      // Tender is less than effective payable; remaining goes to customer credit.
      recordedPaid = safeAdvanceApplied + totalTendered; // Advance + actual tender
      changeAmount = 0;
      creditAmount = effectivePayable - totalTendered; // Unpaid remainder after advance and tender
      paymentStatus = totalTendered > 0 || safeAdvanceApplied > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
    }

    if (creditAmount > 0 && !customerOpt) {
      throw new MobileSaleRepoError(
        'Credit purchases require a registered customer. Walk-in customers must pay full balance.',
        400
      );
    }

    const now = new Date().toISOString();

    // 5. Generate Concurrency-Safe User-Scoped Invoice Number
    const branchCodeRow = await client.query('SELECT code FROM branches WHERE id = $1', [branchId]);
    const branchCode: string = (branchCodeRow.rows[0]?.code as string) || 'MAIN';

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_invoice_counters (
        branch_id UUID NOT NULL,
        user_id UUID NOT NULL,
        period_yyyymm VARCHAR(10) NOT NULL,
        next_value BIGINT NOT NULL DEFAULT 1,
        PRIMARY KEY (branch_id, user_id, period_yyyymm)
      )
    `);

    const effectiveUserId = uid || '00000000-0000-0000-0000-000000000001';
    let userCode = 'U01';
    try {
      const shortHex = uid.replace(/-/g, '').slice(-2).toUpperCase();
      userCode = `U${shortHex}`;
    } catch {
      userCode = 'U01';
    }

    const periodYYYYMM = getPeriodYYYYMM();
    const seqRow = await client.query(
      `INSERT INTO user_invoice_counters (branch_id, user_id, period_yyyymm, next_value)
       VALUES ($1, $2, $3, 2)
       ON CONFLICT (branch_id, user_id, period_yyyymm)
       DO UPDATE SET next_value = user_invoice_counters.next_value + 1
       RETURNING (user_invoice_counters.next_value - 1) AS seq_value`,
      [branchId, effectiveUserId, periodYYYYMM]
    );
    const rawVal = seqRow.rows[0]?.seq_value ?? seqRow.rows[0]?.next_value;
    const seqValue = Number(rawVal);
    if (isNaN(seqValue) || seqValue <= 0) {
      throw new MobileSaleRepoError('Failed to generate valid sequential invoice counter.', 500);
    }
    const invoiceNumber = `${branchCode}-${userCode}-${periodYYYYMM}-${String(seqValue).padStart(6, '0')}`;
    const saleId = uuidv4();

    // 6. Handle Customer Ledger Posting (CL-3 / CL3-01)
    // For every registered-customer Mobile POS sale with totalAmount > 0:
    //   1. SALE debit = full totalAmount (gross invoice visibility).
    //   2. PAYMENT credit = newPaymentApplied (= recordedPaid - safeAdvanceApplied),
    //      ONLY when newPaymentApplied > 0.
    //      - Excludes change (recordedPaid is already capped at totalAmount).
    //      - Excludes safeAdvanceApplied (already credited when advance was originally received).
    // Net ledger change = totalAmount - newPaymentApplied = safeAdvanceApplied + creditAmount.
    // Final balance = initialBalance + safeAdvanceApplied + creditAmount.
    let customerBalanceAfter: number | null = null;
    const newPaymentApplied = Math.max(0, recordedPaid - safeAdvanceApplied);

    if (customerOpt && totalAmount > 0) {
      const cid = customerOpt.id;

      // Authoritative balance read under customer FOR UPDATE lock
      const outstandingRow = await client.query(
        'SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT as bal FROM customer_ledger_entries WHERE customer_id = $1',
        [cid]
      );
      const initialBalance = Number(outstandingRow.rows[0]?.bal ?? 0);
      let runningBalance = initialBalance;

      // Credit limit enforcement on remaining unpaid debt
      if (creditAmount > 0) {
        const projectedFinalBalance = initialBalance + safeAdvanceApplied + creditAmount;
        const projectedOutstanding = Math.max(0, projectedFinalBalance);

        if (customerOpt.credit_limit === 0 && projectedOutstanding > 0) {
          throw new MobileSaleRepoError(
            `Credit purchase not allowed for customer '${customerOpt.name}'. Credit limit is 0, but sale leaves Rs ${creditAmount.toLocaleString()} unpaid.`,
            400
          );
        }

        if (customerOpt.credit_limit > 0 && projectedOutstanding > customerOpt.credit_limit) {
          throw new MobileSaleRepoError(
            `Customer credit limit exceeded. Current balance: Rs ${initialBalance.toLocaleString()}, ` +
            `Projected debt: Rs ${projectedOutstanding.toLocaleString()}, Limit: Rs ${customerOpt.credit_limit.toLocaleString()}`,
            400
          );
        }
      }

      // Entry 1: Gross SALE debit for full invoice totalAmount
      runningBalance += totalAmount;
      const saleDesc =
        creditAmount > 0
          ? `Mobile Sale Invoice ${invoiceNumber} (Due: Rs ${creditAmount.toLocaleString()})`
          : `Mobile Sale Invoice ${invoiceNumber}`;

      await client.query(
        `INSERT INTO customer_ledger_entries (
           id, customer_id, reference_id, reference_number, entry_type,
           debit, credit, balance_after, description, performed_by, created_at
         ) VALUES ($1, $2, $3, $4, 'SALE', $5, 0, $6, $7, $8, $9)`,
        [
          uuidv4(),
          cid,
          saleId,
          invoiceNumber,
          totalAmount,
          runningBalance,
          saleDesc,
          uid,
          now,
        ]
      );

      // Entry 2: PAYMENT credit for newly applied tender (excluding change & prior advance)
      if (newPaymentApplied > 0) {
        runningBalance -= newPaymentApplied;
        const paymentDesc = `Payment received for Mobile Sale Invoice ${invoiceNumber}`;
        await client.query(
          `INSERT INTO customer_ledger_entries (
             id, customer_id, reference_id, reference_number, entry_type,
             debit, credit, balance_after, description, performed_by, created_at
           ) VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
          [
            uuidv4(),
            cid,
            saleId,
            invoiceNumber,
            newPaymentApplied,
            runningBalance,
            paymentDesc,
            uid,
            now,
          ]
        );
      }

      customerBalanceAfter = runningBalance;
    }

    // 7. Insert Master Sale Header
    await client.query(
      `INSERT INTO sales (
         id, invoice_number, branch_id, customer_id, customer_name_snapshot,
         subtotal, discount, tax_amount, total_amount, paid_amount, change_amount,
         payment_status, sale_status, performed_by, notes, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        saleId,
        invoiceNumber,
        branchId,
        customerOpt?.id ?? null,
        customerOpt?.name ?? 'Walk-In Customer',
        subtotal,
        0,
        0,
        totalAmount,
        recordedPaid,
        changeAmount,
        paymentStatus,
        'COMPLETED',
        uid,
        dto.notes ? `[MOBILE_POS] ${dto.notes}` : '[MOBILE_POS] Mobile Device Sale',
        now,
        now,
      ]
    );

    // 8. Insert mobile_sale_items, update mobile_devices status to 'SOLD', and insert mobile_device_movements
    const insertedDevicesPayload: MobileSaleResult['devices'] = [];

    for (const item of dto.items) {
      const lockedDev = lockedDevices.find((d) => d.id === item.deviceId)!;
      const saleItemId = uuidv4();

      await client.query(
        `INSERT INTO mobile_sale_items (
           id, sale_id, device_id, organization_id, branch_id,
           sold_by, sold_by_role_snapshot, brand_snapshot, model_snapshot,
           imei1_snapshot, imei2_snapshot, cost_price_snapshot, sale_price,
           is_return, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, FALSE, $14)`,
        [
          saleItemId,
          saleId,
          lockedDev.id,
          organizationId,
          branchId,
          uid,
          authIdentity.role,
          lockedDev.brand,
          lockedDev.model,
          lockedDev.imei1,
          lockedDev.imei2,
          lockedDev.cost_price,
          item.salePrice,
          now,
        ]
      );

      // Transition Status
      await client.query(
        `UPDATE mobile_devices
         SET status = 'SOLD', sale_id = $1, updated_by = $2, updated_at = $3
         WHERE id = $4`,
        [saleId, uid, now, lockedDev.id]
      );

      // Append Audit Movement
      const movementId = uuidv4();
      await client.query(
        `INSERT INTO mobile_device_movements (
           id, device_id, organization_id, movement_type,
           from_branch_id, to_branch_id, from_status, to_status,
           notes, performed_by, created_at
         ) VALUES ($1, $2, $3, 'SOLD', $4, NULL, 'IN_STOCK', 'SOLD', $5, $6, $7)`,
        [
          movementId,
          lockedDev.id,
          organizationId,
          branchId,
          `Sold via Mobile POS Invoice ${invoiceNumber} by ${authIdentity.username} (${authIdentity.role})`,
          uid,
          now,
        ]
      );

      insertedDevicesPayload.push({
        deviceId: lockedDev.id,
        brand: lockedDev.brand,
        model: lockedDev.model,
        imei1: lockedDev.imei1,
        imei2: lockedDev.imei2,
        salePrice: item.salePrice,
        costPrice: lockedDev.cost_price,
      });
    }

    // 9. Insert sale_payments & 9b. Atomic Digital Account Ledger Posting (Stage 1D-1 / M-1)
    let remainingAllocation = recordedPaid;
    const finalPaymentsList: Array<{ id: string; method: string; amount: number }> = [];
    const runningBalanceByAccount = new Map<string, number>();

    for (const p of cleanPayments) {
      if (remainingAllocation <= 0) break;
      const allocated = Math.min(p.amount, remainingAllocation);
      if (allocated > 0) {
        const isDigital = DIGITAL_MOBILE_SALE_METHODS.has(p.method);
        let validatedAccount: {
          id: string;
          organization_id: string;
          branch_id: string | null;
          account_type: string | null;
          is_active: boolean;
          opening_balance: number;
        } | null = null;

        if (isDigital) {
          const acctId = p.account_id;
          if (!acctId) {
            throw new MobileSaleRepoError(
              `A valid business account (account_id) is required for ${p.method} mobile POS payments.`,
              400
            );
          }
          if (!ACCOUNT_UUID_RE.test(acctId)) {
            throw new MobileSaleRepoError(
              `Invalid business account ID format for ${p.method} mobile POS payment.`,
              400
            );
          }

          const acctRes = await client.query<{
            id: string;
            organization_id: string;
            branch_id: string | null;
            account_type: string | null;
            is_active: boolean;
            opening_balance: string | number | null;
          }>(
            `SELECT id, organization_id, branch_id, account_type, is_active, opening_balance
             FROM business_accounts
             WHERE id = $1
             FOR UPDATE`,
            [acctId]
          );

          if (!acctRes.rows || acctRes.rows.length === 0) {
            throw new MobileSaleRepoError('Selected business account not found.', 404);
          }
          const acctRow = acctRes.rows[0]!;
          if (!acctRow.is_active) {
            throw new MobileSaleRepoError('Selected business account is inactive.', 400);
          }
          if (acctRow.organization_id !== organizationId) {
            throw new MobileSaleRepoError('Selected business account belongs to a different organization.', 403);
          }
          if (acctRow.branch_id && acctRow.branch_id !== branchId) {
            throw new MobileSaleRepoError('Selected business account is scoped to a different branch.', 403);
          }

          const expectedType = METHOD_TO_EXPECTED_ACCOUNT_TYPE[p.method];
          const actualType = String(acctRow.account_type ?? '').trim().toUpperCase();
          if (expectedType && actualType && actualType !== expectedType) {
            throw new MobileSaleRepoError(
              `Selected business account type '${actualType}' does not match payment method '${p.method}' (expected '${expectedType}').`,
              400
            );
          }

          validatedAccount = {
            id: acctRow.id,
            organization_id: acctRow.organization_id,
            branch_id: acctRow.branch_id,
            account_type: acctRow.account_type,
            is_active: acctRow.is_active,
            opening_balance: Number(acctRow.opening_balance ?? 0),
          };
        }

        const persistedAccountId = validatedAccount ? validatedAccount.id : null;

        await client.query(
          `INSERT INTO sale_payments (id, sale_id, amount, payment_method, reference_number, notes, account_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [p.id, saleId, allocated, p.method, p.reference_number, p.notes, persistedAccountId, now]
        );

        if (validatedAccount) {
          let currentBalance = runningBalanceByAccount.get(validatedAccount.id);
          if (currentBalance === undefined) {
            const lastLedRes = await client.query<{ balance_after: string | number }>(
              `SELECT balance_after
               FROM account_ledger_entries
               WHERE account_id = $1
               ORDER BY created_at DESC, id DESC
               LIMIT 1`,
              [validatedAccount.id]
            );
            currentBalance =
              lastLedRes.rows && lastLedRes.rows.length > 0
                ? Number(lastLedRes.rows[0]!.balance_after)
                : validatedAccount.opening_balance;
          }

          const balanceAfter = currentBalance + allocated;
          runningBalanceByAccount.set(validatedAccount.id, balanceAfter);

          await client.query(
            `INSERT INTO account_ledger_entries
               (organization_id, account_id, branch_id, entry_type, direction,
                amount, balance_after, reference_type, reference_number, description, performed_by)
             VALUES ($1, $2, $3, 'POS_INFLOW', 'IN', $4, $5, 'SALE_PAYMENT', $6, $7, $8)`,
            [
              validatedAccount.organization_id,
              validatedAccount.id,
              branchId,
              allocated,
              balanceAfter,
              invoiceNumber,
              `Mobile Sale Payment ${invoiceNumber} (${p.method}) [Payment ${p.id}]`,
              uid,
            ]
          );
        }

        finalPaymentsList.push({
          id: p.id,
          method: p.method,
          amount: allocated,
        });
        remainingAllocation -= allocated;
      }
    }

    // 10. Record Cash Movement for CASH portion if present (Enforces open cash session)
    const allocatedCash = finalPaymentsList
      .filter((p) => p.method === 'CASH')
      .reduce((sum, p) => sum + p.amount, 0);

    if (allocatedCash > 0) {
      const openSessionRow = await client.query(
        "SELECT id FROM cash_sessions WHERE branch_id = $1 AND status = 'OPEN' LIMIT 1",
        [branchId]
      );
      const openSessionId: string | null = openSessionRow.rows[0]?.id ?? null;

      if (!openSessionId) {
        throw new MobileSaleRepoError(
          'No open cash register session found for this branch. Please open a cash session before accepting cash payments.',
          400
        );
      }

      const cashMvId = uuidv4();
      await client.query(
        `INSERT INTO cash_movements (
           id, session_id, branch_id, movement_type, direction,
           amount, reference_id, reference_number, payment_method,
           description, performed_by, created_at
         ) VALUES ($1, $2, $3, 'SALE_PAYMENT', 'IN', $4, $5, $6, 'CASH', $7, $8, $9)`,
        [
          cashMvId,
          openSessionId,
          branchId,
          allocatedCash,
          saleId,
          invoiceNumber,
          `Mobile Sale Cash Payment ${invoiceNumber}`,
          uid,
          now,
        ]
      );
    }

    // Write change log entry
    await writeChangeLogEntry(client, {
      organizationId,
      branchId,
      eventType: 'SALE_COMPLETED',
      entityType: 'sale',
      entityId: saleId,
      payloadStr: JSON.stringify({
        invoiceNumber,
        mobileCount: dto.items.length,
        totalAmount,
        paidAmount: recordedPaid,
        performedBy: uid,
        performedByRole: authIdentity.role,
      }),
    });

    // Persist Idempotency Record atomically (Strict plain INSERT without ON CONFLICT DO NOTHING)
    if (rawIdempotencyKey && storageKey && incomingHash) {
      try {
        await client.query(
          `INSERT INTO sale_idempotency_keys (idempotency_key, branch_id, sale_id, payload_hash, created_at)
           VALUES ($1, $2, $3, $4, now())`,
          [storageKey, branchId, saleId, incomingHash]
        );
      } catch (insertErr: unknown) {
        const errCode = (insertErr as { code?: string })?.code;
        if (errCode === '23505') {
          // PostgreSQL unique violation: key already exists
          throw new MobileSaleRepoError(
            `Idempotency key '${rawIdempotencyKey}' was already used. Submit a new request with a unique idempotency key.`,
            409
          );
        }
        throw insertErr;
      }
    }

    await client.query('COMMIT');

    return {
      saleId,
      invoiceNumber,
      branchId,
      customerId: customerOpt?.id ?? null,
      customerName: customerOpt?.name ?? 'Walk-In Customer',
      subtotal,
      discount: 0,
      totalAmount,
      paidAmount: recordedPaid,
      changeAmount,
      creditAmount,
      paymentStatus,
      advanceApplied: safeAdvanceApplied,
      devices: insertedDevicesPayload,
      payments: finalPaymentsList,
      cashier: {
        userId: authIdentity.userId,
        name: authIdentity.username,
        role: authIdentity.role,
      },
      customerBalanceAfter,
      createdAt: now,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// ITEM #4 — MOBILE RETURNS (INVOICE/IMEI LOOKUP + ATOMIC RETURN TRANSACTION)
// ============================================================================

export type MobileRefundMethod =
  | 'CASH'
  | 'BANK_TRANSFER'
  | 'JAZZCASH'
  | 'EASYPAISA'
  | 'CUSTOMER_CREDIT';

export const VALID_MOBILE_REFUND_METHODS: MobileRefundMethod[] = [
  'CASH',
  'BANK_TRANSFER',
  'JAZZCASH',
  'EASYPAISA',
  'CUSTOMER_CREDIT',
];

export interface MobileReturnLookupItem {
  mobileSaleItemId: string;
  saleId: string;
  invoiceNumber: string;
  saleDate: string;
  branchId: string;
  deviceId: string;
  brand: string;
  model: string;
  imei1: string;
  imei2: string | null;
  originalSalePrice: number;
  deviceStatus: string;
  isReturned: boolean;
  customerId: string | null;
  customerName: string | null;
}

export interface ExecuteMobileReturnDto {
  mobileSaleItemId: string;
  refundAmount: number;
  refundMethod: MobileRefundMethod;
  accountId?: string | null;
  damageNotes?: string | null;
  branchId?: string | null;
}

export interface MobileReturnResult {
  returnId: string;
  mobileSaleItemId: string;
  saleId: string;
  invoiceNumber: string;
  deviceId: string;
  newDeviceStatus: 'IN_STOCK';
  originalSalePrice: number;
  refundAmount: number;
  deductionAmount: number;
  refundMethod: MobileRefundMethod;
  damageNotes: string | null;
  cashMovementId: string | null;
  accountLedgerEntryId: string | null;
  customerLedgerEntryId: string | null;
  unpaidReversed?: number;
  advanceRestored?: number;
  exchangeOffsetRestored?: number;
  tenderCreditIssued?: number;
  fundedOutflow?: number;
  customerBalanceAfter?: number | null;
  createdAt: string;
}

/**
 * Look up sold mobile device(s) eligible for return by invoice number or 15-digit IMEI.
 * Scoped strictly to authenticated organization (and branch for non-org-admins).
 */
export async function lookupMobileSaleForReturn(
  pool: Pool,
  organizationId: string,
  branchId: string | null,
  rawQuery: string
): Promise<MobileReturnLookupItem[]> {
  const q = (rawQuery ?? '').trim();
  if (!q) {
    throw new MobileSaleRepoError('Invoice number or IMEI query is required', 400);
  }
  const params: unknown[] = [organizationId, q];
  let branchFilter = '';
  if (branchId) {
    params.push(branchId);
    branchFilter = ` AND msi.branch_id = $${params.length}`;
  }

  const { rows } = await pool.query<{
    mobile_sale_item_id: string;
    sale_id: string;
    invoice_number: string;
    sale_date: string;
    branch_id: string;
    device_id: string;
    brand_snapshot: string;
    model_snapshot: string;
    imei1_snapshot: string;
    imei2_snapshot: string | null;
    sale_price: string;
    device_status: string;
    is_return: boolean;
    customer_id: string | null;
    customer_name: string | null;
  }>(
    `SELECT
       msi.id AS mobile_sale_item_id,
       msi.sale_id,
       s.invoice_number,
       s.created_at AS sale_date,
       msi.branch_id,
       msi.device_id,
       msi.brand_snapshot,
       msi.model_snapshot,
       msi.imei1_snapshot,
       msi.imei2_snapshot,
       msi.sale_price,
       d.status AS device_status,
       msi.is_return,
       s.customer_id,
       c.name AS customer_name
     FROM mobile_sale_items msi
     JOIN sales s ON s.id = msi.sale_id
     JOIN mobile_devices d ON d.id = msi.device_id
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE msi.organization_id = $1
       AND (
         lower(trim(s.invoice_number)) = lower($2)
         OR msi.imei1_snapshot = $2
         OR msi.imei2_snapshot = $2
       )${branchFilter}
     ORDER BY msi.created_at DESC
     LIMIT 20`,
    params
  );

  return rows.map((r) => ({
    mobileSaleItemId: r.mobile_sale_item_id,
    saleId: r.sale_id,
    invoiceNumber: r.invoice_number,
    saleDate: r.sale_date,
    branchId: r.branch_id,
    deviceId: r.device_id,
    brand: r.brand_snapshot,
    model: r.model_snapshot,
    imei1: r.imei1_snapshot,
    imei2: r.imei2_snapshot,
    originalSalePrice: Number(r.sale_price),
    deviceStatus: r.device_status,
    isReturned: Boolean(r.is_return),
    customerId: r.customer_id,
    customerName: r.customer_name,
  }));
}

/**
 * Atomically process a serialized mobile return:
 *  1. Locks mobile_sale_items + mobile_devices FOR UPDATE
 *  2. Verifies org/branch scope, SOLD status, and not previously returned
 *  3. Validates 0 < refundAmount <= authoritative DB original_sale_price
 *  4. Transitions mobile_devices directly to IN_STOCK (sale_id = NULL)
 *  5. Marks mobile_sale_items.is_return = TRUE
 *  6. Appends mobile_device_movements (RETURNED -> IN_STOCK)
 *  7. Posts exactly 1 refund accounting entry (CASH / BANK_TRANSFER / JAZZCASH / EASYPAISA / CUSTOMER_CREDIT)
 *  8. Inserts mobile_returns (UNIQUE mobile_sale_item_id)
 */
export async function executeMobileReturn(
  pool: Pool,
  dto: ExecuteMobileReturnDto,
  authIdentity: {
    userId: string;
    organizationId: string;
    branchId: string | null;
    role: string;
  },
  isOrgAdmin: boolean
): Promise<MobileReturnResult> {
  if (!dto.mobileSaleItemId || typeof dto.mobileSaleItemId !== 'string') {
    throw new MobileSaleRepoError('mobileSaleItemId is required', 400);
  }
  if (
    typeof dto.refundAmount !== 'number' ||
    !Number.isSafeInteger(dto.refundAmount) ||
    dto.refundAmount <= 0
  ) {
    throw new MobileSaleRepoError(
      'refundAmount must be a positive whole PKR integer',
      400
    );
  }
  if (!VALID_MOBILE_REFUND_METHODS.includes(dto.refundMethod)) {
    throw new MobileSaleRepoError(
      `refundMethod must be one of: ${VALID_MOBILE_REFUND_METHODS.join(', ')}`,
      400
    );
  }

  const refundAmount = dto.refundAmount;
  const damageNotes =
    typeof dto.damageNotes === 'string' && dto.damageNotes.trim().length > 0
      ? dto.damageNotes.trim()
      : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. CL-4A Canonical Lock Order: unlocked sale_id lookup -> sales FOR UPDATE -> customers FOR UPDATE -> msi/d FOR UPDATE
    const saleLookupRes = await client.query<{ sale_id: string }>(
      `SELECT sale_id FROM mobile_sale_items WHERE id = $1`,
      [dto.mobileSaleItemId]
    );
    if (saleLookupRes.rows.length === 0) {
      throw new MobileSaleRepoError('Mobile sale item not found', 404);
    }
    const targetSaleId = saleLookupRes.rows[0].sale_id;

    const saleLockRes = await client.query<{
      id: string;
      invoice_number: string;
      customer_id: string | null;
      total_amount: string;
      paid_amount: string;
      change_amount: string;
    }>(
      `SELECT id, invoice_number, customer_id, total_amount, paid_amount, change_amount
       FROM sales
       WHERE id = $1
       FOR UPDATE`,
      [targetSaleId]
    );
    if (saleLockRes.rows.length === 0) {
      throw new MobileSaleRepoError('Original sale not found', 404);
    }
    const lockedSale = saleLockRes.rows[0];

    if (lockedSale.customer_id) {
      const custLockRes = await client.query<{ id: string }>(
        `SELECT id FROM customers WHERE id = $1 FOR UPDATE`,
        [lockedSale.customer_id]
      );
      if (custLockRes.rows.length === 0) {
        throw new MobileSaleRepoError('Original sale customer not found', 404);
      }
    }

    const itemRes = await client.query<{
      id: string;
      sale_id: string;
      device_id: string;
      organization_id: string;
      branch_id: string;
      imei1_snapshot: string;
      sale_price: string;
      is_return: boolean;
      invoice_number: string;
      customer_id: string | null;
      device_status: string;
    }>(
      `SELECT
         msi.id,
         msi.sale_id,
         msi.device_id,
         msi.organization_id,
         msi.branch_id,
         msi.imei1_snapshot,
         msi.sale_price,
         msi.is_return,
         s.invoice_number,
         s.customer_id,
         d.status AS device_status
       FROM mobile_sale_items msi
       JOIN sales s ON s.id = msi.sale_id
       JOIN mobile_devices d ON d.id = msi.device_id
       WHERE msi.id = $1
       FOR UPDATE OF msi, d`,
      [dto.mobileSaleItemId]
    );

    if (itemRes.rows.length === 0) {
      throw new MobileSaleRepoError('Mobile sale item not found', 404);
    }

    const row = itemRes.rows[0];

    // Fail-fast walk-in CUSTOMER_CREDIT rejection before any mutation
    if (dto.refundMethod === 'CUSTOMER_CREDIT' && !row.customer_id) {
      throw new MobileSaleRepoError(
        'CUSTOMER_CREDIT refund requires a registered customer on the original sale',
        422
      );
    }

    // 2. Organization & branch authorization
    if (row.organization_id !== authIdentity.organizationId) {
      throw new MobileSaleRepoError('Mobile sale item does not belong to your organization', 403);
    }
    if (!isOrgAdmin && authIdentity.branchId && row.branch_id !== authIdentity.branchId) {
      throw new MobileSaleRepoError('Mobile sale item belongs to a different branch', 403);
    }
    if (row.is_return) {
      throw new MobileSaleRepoError('This mobile device has already been returned for this sale', 409);
    }
    if (row.device_status !== 'SOLD') {
      throw new MobileSaleRepoError(
        `Device is not eligible for return (current status: ${row.device_status})`,
        409
      );
    }

    // 3. Authoritative original sale price validation
    const originalSalePrice = Number(row.sale_price);
    if (refundAmount > originalSalePrice) {
      throw new MobileSaleRepoError(
        `Refund amount (${refundAmount}) cannot exceed original sale price (${originalSalePrice})`,
        400
      );
    }
    const deductionAmount = Number((originalSalePrice - refundAmount).toFixed(2));

    // 3b. CL-4A: Strict 4-component payment & ledger classification + cumulative waterfall BEFORE any mutation
    const saleTotalAmount = Number(lockedSale.total_amount ?? 0);
    const salePaidAmount = Number(lockedSale.paid_amount ?? 0);
    const saleChangeAmount = Number(lockedSale.change_amount ?? 0);
    if (
      !Number.isSafeInteger(saleTotalAmount) || saleTotalAmount < 0 ||
      !Number.isSafeInteger(salePaidAmount) || salePaidAmount < 0 ||
      !Number.isSafeInteger(saleChangeAmount) || saleChangeAmount < 0 ||
      salePaidAmount > saleTotalAmount
    ) {
      throw new MobileSaleRepoError('Original sale monetary fields are invalid or exceed safe integer bounds', 422);
    }

    const payClassRes = await client.query<{
      invalid_rows: string;
      advance_sum: string;
      exchange_sum: string;
      raw_tender_sum: string;
    }>(
      `SELECT
         COUNT(*) FILTER (
           WHERE payment_method IS NULL
              OR amount IS NULL
              OR payment_method NOT IN ('CASH','CARD','BANK_TRANSFER','EASYPAISA','JAZZCASH','OTHER','CREDIT')
              OR (payment_method = 'CREDIT' AND amount < 0)
              OR (payment_method <> 'CREDIT' AND amount <= 0)
              OR (payment_method = 'OTHER' AND notes IS NOT NULL AND btrim(notes) <> ''
                  AND notes NOT LIKE 'Customer Advance Applied:%'
                  AND notes NOT LIKE 'Exchange Return Offset:%')
         )::INT AS invalid_rows,
         COALESCE(SUM(amount) FILTER (
           WHERE payment_method = 'OTHER' AND notes LIKE 'Customer Advance Applied:%' AND amount > 0
         ), 0)::BIGINT AS advance_sum,
         COALESCE(SUM(amount) FILTER (
           WHERE payment_method = 'OTHER' AND notes LIKE 'Exchange Return Offset:%' AND amount > 0
         ), 0)::BIGINT AS exchange_sum,
         COALESCE(SUM(amount) FILTER (
           WHERE (payment_method IN ('CASH','CARD','BANK_TRANSFER','EASYPAISA','JAZZCASH') AND amount > 0)
              OR (payment_method = 'OTHER' AND (notes IS NULL OR btrim(notes) = '') AND amount > 0)
         ), 0)::BIGINT AS raw_tender_sum
       FROM sale_payments
       WHERE sale_id = $1`,
      [row.sale_id]
    );
    const pRow = payClassRes.rows[0];
    const invalidPayRows = Number(pRow?.invalid_rows ?? 0);
    const payAdvanceSum = Number(pRow?.advance_sum ?? 0);
    const saleX = Number(pRow?.exchange_sum ?? 0);
    const rawTender = Number(pRow?.raw_tender_sum ?? 0);
    if (
      invalidPayRows > 0 ||
      !Number.isSafeInteger(payAdvanceSum) || payAdvanceSum < 0 ||
      !Number.isSafeInteger(saleX) || saleX < 0 ||
      !Number.isSafeInteger(rawTender) || rawTender < 0 ||
      saleChangeAmount > rawTender
    ) {
      throw new MobileSaleRepoError('Original mobile sale payment records are malformed or ambiguous; refund blocked', 422);
    }

    let saleA = 0;
    if (row.customer_id) {
      const ledRes = await client.query<{
        entry_type: string;
        debit: string;
        credit: string;
        description: string;
      }>(
        `SELECT entry_type, debit, credit, description
         FROM customer_ledger_entries
         WHERE reference_id = $1 AND customer_id = $2`,
        [row.sale_id, row.customer_id]
      );
      const lRows = ledRes.rows;
      const legacyAdv = lRows.filter((r) => r.entry_type === 'SALE' && typeof r.description === 'string' && r.description.startsWith('Advance applied'));
      const legacyCredit = lRows.filter((r) => r.entry_type === 'SALE' && typeof r.description === 'string' && r.description.startsWith('Mobile Sale Credit '));
      const cl3Sale = lRows.filter((r) => r.entry_type === 'SALE' && typeof r.description === 'string' && r.description.startsWith('Mobile Sale Invoice '));
      const cl3Pay = lRows.filter((r) => r.entry_type === 'PAYMENT' && typeof r.description === 'string' && r.description.startsWith('Payment received for Mobile Sale Invoice '));
      const matchedCount = legacyAdv.length + legacyCredit.length + cl3Sale.length + cl3Pay.length;

      if (
        matchedCount !== lRows.length ||
        legacyAdv.length > 1 || legacyCredit.length > 1 || cl3Sale.length > 1 || cl3Pay.length > 1 ||
        ((legacyAdv.length > 0 || legacyCredit.length > 0) && (cl3Sale.length > 0 || cl3Pay.length > 0))
      ) {
        throw new MobileSaleRepoError('Conflicting, duplicate, or unknown mobile sale ledger structure; refund blocked', 500);
      }
      for (const r of lRows) {
        const d = Number(r.debit);
        const c = Number(r.credit);
        if (!Number.isSafeInteger(d) || d < 0 || !Number.isSafeInteger(c) || c < 0) {
          throw new MobileSaleRepoError('Invalid ledger debit/credit value on original mobile sale', 500);
        }
      }
      if (cl3Sale.length === 1) {
        if (Number(cl3Sale[0].debit) !== saleTotalAmount || Number(cl3Sale[0].credit) !== 0) {
          throw new MobileSaleRepoError('CL-3 SALE ledger debit does not match original sale total', 500);
        }
        const payCred = cl3Pay.length === 1 ? Number(cl3Pay[0].credit) : 0;
        if (cl3Pay.length === 1 && (Number(cl3Pay[0].debit) !== 0 || payCred <= 0 || payCred > salePaidAmount)) {
          throw new MobileSaleRepoError('CL-3 PAYMENT ledger row has invalid debit/credit shape', 500);
        }
        if (payAdvanceSum !== 0) {
          throw new MobileSaleRepoError('Mobile sale advance attribution disagreement with sale_payments', 500);
        }
        saleA = salePaidAmount - payCred;
      } else if (legacyAdv.length === 1 || legacyCredit.length === 1) {
        if (legacyCredit.length === 1) {
          if (Number(legacyCredit[0].debit) !== saleTotalAmount - salePaidAmount || Number(legacyCredit[0].credit) !== 0) {
            throw new MobileSaleRepoError('Legacy Mobile Sale Credit debit does not match unpaid debt', 500);
          }
        }
        if (legacyAdv.length === 1) {
          const advDeb = Number(legacyAdv[0].debit);
          if (advDeb <= 0 || Number(legacyAdv[0].credit) !== 0 || advDeb > salePaidAmount) {
            throw new MobileSaleRepoError('Legacy Advance applied row has invalid debit/credit shape', 500);
          }
          saleA = advDeb;
        }
      }
    }

    const saleT = rawTender - saleChangeAmount;
    if (saleA + saleX + saleT !== salePaidAmount) {
      throw new MobileSaleRepoError(
        `Original mobile sale payment reconciliation failed (A=${saleA} + X=${saleX} + T=${saleT} != paid=${salePaidAmount}); refund blocked`,
        422
      );
    }

    const saleU = row.customer_id ? saleTotalAmount - salePaidAmount : 0;

    const priorRetRes = await client.query<{ prior_eligible: string }>(
      `SELECT COALESCE(SUM(refund_amount), 0)::BIGINT AS prior_eligible
       FROM mobile_returns
       WHERE sale_id = $1
         AND refund_method IN ('CASH', 'BANK_TRANSFER', 'JAZZCASH', 'EASYPAISA', 'CUSTOMER_CREDIT')`,
      [row.sale_id]
    );
    const priorEligible = Number(priorRetRes.rows[0]?.prior_eligible ?? 0);
    const remU = Math.max(0, saleU - priorEligible);
    const remA = row.customer_id ? Math.max(0, saleA - Math.max(0, priorEligible - saleU)) : 0;
    const remX = row.customer_id ? Math.max(0, saleX - Math.max(0, priorEligible - saleU - saleA)) : 0;
    const remT = Math.max(0, saleT - Math.max(0, priorEligible - saleU - saleA - saleX));
    const totalRemainingCap = remU + remA + remX + remT;

    if (refundAmount > totalRemainingCap) {
      throw new MobileSaleRepoError(
        `Cannot process mobile return of Rs ${refundAmount}: only Rs ${totalRemainingCap} of eligible sale capacity remains`,
        422
      );
    }

    const unpaidReversed = row.customer_id ? Math.min(refundAmount, remU) : 0;
    const afterU = refundAmount - unpaidReversed;
    const advanceRestored = row.customer_id ? Math.min(afterU, remA) : 0;
    const afterA = afterU - advanceRestored;
    const exchangeOffsetRestored = row.customer_id ? Math.min(afterA, remX) : 0;
    const tenderPortion = afterA - exchangeOffsetRestored;
    const isCashOrDigital = dto.refundMethod !== 'CUSTOMER_CREDIT';
    const tenderCreditIssued = isCashOrDigital ? 0 : tenderPortion;
    const fundedOutflow = isCashOrDigital ? tenderPortion : 0;

    if (isCashOrDigital && fundedOutflow > remT) {
      throw new MobileSaleRepoError(
        `Cannot refund Rs ${fundedOutflow} via ${dto.refundMethod}: only Rs ${remT} of retained tender remains refundable`,
        422
      );
    }
    const now = new Date().toISOString();
    const returnId = uuidv4();

    // 4. Transition device directly to IN_STOCK & mark sale item returned
    await client.query(
      `UPDATE mobile_devices
       SET status = 'IN_STOCK', sale_id = NULL, updated_by = $1, updated_at = $2
       WHERE id = $3`,
      [authIdentity.userId, now, row.device_id]
    );

    await client.query(
      `UPDATE mobile_sale_items SET is_return = TRUE WHERE id = $1`,
      [row.id]
    );

    // 5. Append RETURNED movement
    const movementNote = damageNotes
      ? `Mobile return (${row.invoice_number}): refund Rs ${refundAmount} of Rs ${originalSalePrice}. Notes: ${damageNotes}`
      : `Mobile return (${row.invoice_number}): refund Rs ${refundAmount} of Rs ${originalSalePrice}`;

    await client.query(
      `INSERT INTO mobile_device_movements (
         id, device_id, organization_id, movement_type,
         from_branch_id, to_branch_id, from_status, to_status,
         notes, performed_by, created_at
       ) VALUES ($1, $2, $3, 'RETURNED', $4, $4, 'SOLD', 'IN_STOCK', $5, $6, $7)`,
      [uuidv4(), row.device_id, row.organization_id, row.branch_id, movementNote, authIdentity.userId, now]
    );

    // 6. Post refund accounting entries (CL-4A: outflow only for fundedOutflow > 0 + paired customer ledger for registered customers)
    let cashMovementId: string | null = null;
    let accountLedgerEntryId: string | null = null;
    let customerLedgerEntryId: string | null = null;
    let resolvedAccountId: string | null = null;
    let customerBalanceAfter: number | null = null;

    if (dto.refundMethod === 'CASH') {
      if (fundedOutflow > 0) {
        const sessionRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_sessions
           WHERE branch_id = $1 AND status = 'OPEN'
           ORDER BY opened_at DESC LIMIT 1
           FOR UPDATE`,
          [row.branch_id]
        );
        if (sessionRes.rows.length === 0) {
          throw new MobileSaleRepoError(
            'An open branch cash session is required to process a CASH mobile return',
            400
          );
        }
        cashMovementId = uuidv4();
        await client.query(
          `INSERT INTO cash_movements (
             id, session_id, branch_id, movement_type, direction, amount,
             reference_id, description, performed_by, created_at
           ) VALUES ($1, $2, $3, 'RETURN_REFUND', 'OUT', $4, $5, $6, $7, $8)`,
          [
            cashMovementId,
            sessionRes.rows[0].id,
            row.branch_id,
            fundedOutflow,
            returnId,
            `Mobile Return Cash Refund (${row.invoice_number})`,
            authIdentity.userId,
            now,
          ]
        );
      }
    } else if (
      dto.refundMethod === 'BANK_TRANSFER' ||
      dto.refundMethod === 'JAZZCASH' ||
      dto.refundMethod === 'EASYPAISA'
    ) {
      if (fundedOutflow > 0) {
        if (!dto.accountId || typeof dto.accountId !== 'string') {
          throw new MobileSaleRepoError(
            `accountId is required for ${dto.refundMethod} refund`,
            400
          );
        }
        const acctRes = await client.query<{ id: string; opening_balance: string }>(
          `SELECT id, opening_balance FROM business_accounts
           WHERE id = $1 AND organization_id = $2
           FOR UPDATE`,
          [dto.accountId, row.organization_id]
        );
        if (acctRes.rows.length === 0) {
          throw new MobileSaleRepoError(
            'Selected digital/bank account not found in your organization',
            404
          );
        }
        resolvedAccountId = acctRes.rows[0].id;
        const lastEntryRes = await client.query<{ balance_after: string }>(
          `SELECT balance_after FROM account_ledger_entries
           WHERE account_id = $1
           ORDER BY created_at DESC LIMIT 1`,
          [resolvedAccountId]
        );
        const currentBal =
          lastEntryRes.rows.length > 0
            ? Number(lastEntryRes.rows[0].balance_after)
            : Number(acctRes.rows[0].opening_balance || 0);
        const balanceAfterInt = currentBal - fundedOutflow;
        if (!Number.isSafeInteger(balanceAfterInt)) {
          throw new MobileSaleRepoError('Calculated account balance exceeds safe integer bounds for account ledger', 400);
        }
        accountLedgerEntryId = uuidv4();
        await client.query(
          `INSERT INTO account_ledger_entries (
             id, account_id, organization_id, branch_id, direction, entry_type,
             amount, balance_after, reference_type, reference_number,
             description, performed_by, created_at
           ) VALUES ($1, $2, $3, $4, 'OUT', 'WITHDRAWAL', $5, $6, 'MOBILE_RETURN', $7, $8, $9, $10)`,
          [
            accountLedgerEntryId,
            resolvedAccountId,
            row.organization_id,
            row.branch_id,
            fundedOutflow,
            balanceAfterInt,
            row.invoice_number,
            `Mobile Return ${dto.refundMethod} Refund (${row.invoice_number})`,
            authIdentity.userId,
            now,
          ]
        );
      }
    }

    // CL-4A: Registered-customer ledger posting for ALL refund methods (CASH, digital, CUSTOMER_CREDIT)
    if (row.customer_id) {
      const balRes = await client.query<{ bal: string }>(
        `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS bal
         FROM customer_ledger_entries
         WHERE customer_id = $1`,
        [row.customer_id]
      );
      const currentBal = Number(balRes.rows[0]?.bal ?? 0);
      const balAfterReturn = currentBal - refundAmount;
      if (!Number.isSafeInteger(currentBal) || !Number.isSafeInteger(balAfterReturn)) {
        throw new MobileSaleRepoError(
          'Customer ledger balance exceeds safe integer bounds',
          400
        );
      }
      customerLedgerEntryId = uuidv4();
      await client.query(
        `INSERT INTO customer_ledger_entries (
           id, customer_id, reference_id, reference_number, entry_type,
           debit, credit, balance_after, description, performed_by, created_at
         ) VALUES ($1, $2, $3, $4, 'RETURN', 0, $5, $6, $7, $8, $9)`,
        [
          customerLedgerEntryId,
          row.customer_id,
          returnId,
          row.invoice_number,
          refundAmount,
          balAfterReturn,
          `Mobile Return (${row.invoice_number})`,
          authIdentity.userId,
          now,
        ]
      );
      if (fundedOutflow > 0) {
        const balAfterAdj = balAfterReturn + fundedOutflow;
        await client.query(
          `INSERT INTO customer_ledger_entries (
             id, customer_id, reference_id, reference_number, entry_type,
             debit, credit, balance_after, description, performed_by, created_at
           ) VALUES ($1, $2, $3, $4, 'ADJUSTMENT', $5, 0, $6, $7, $8, $9)`,
          [
            uuidv4(),
            row.customer_id,
            returnId,
            row.invoice_number,
            fundedOutflow,
            balAfterAdj,
            `${dto.refundMethod} refund paid for Mobile Return (${row.invoice_number})`,
            authIdentity.userId,
            now,
          ]
        );
        customerBalanceAfter = balAfterAdj;
      } else {
        customerBalanceAfter = balAfterReturn;
      }
    }

    // 7. Insert authoritative mobile_returns record (with durable CL-4A 5-component allocation)
    try {
      await client.query(
        `INSERT INTO mobile_returns (
           id, organization_id, branch_id, sale_id, mobile_sale_item_id, device_id,
           customer_id, invoice_number_snapshot, imei1_snapshot,
           original_sale_price, refund_amount, deduction_amount, refund_method,
           account_id, cash_movement_id, account_ledger_entry_id, customer_ledger_entry_id,
           damage_notes, performed_by, created_at,
           unpaid_reversed, advance_restored, exchange_offset_restored, tender_credit_issued, funded_outflow
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9,
           $10, $11, $12, $13,
           $14, $15, $16, $17,
           $18, $19, $20,
           $21, $22, $23, $24, $25
         )`,
        [
          returnId,
          row.organization_id,
          row.branch_id,
          row.sale_id,
          row.id,
          row.device_id,
          row.customer_id,
          row.invoice_number,
          row.imei1_snapshot,
          originalSalePrice,
          refundAmount,
          deductionAmount,
          dto.refundMethod,
          resolvedAccountId,
          cashMovementId,
          accountLedgerEntryId,
          customerLedgerEntryId,
          damageNotes,
          authIdentity.userId,
          now,
          unpaidReversed,
          advanceRestored,
          exchangeOffsetRestored,
          tenderCreditIssued,
          fundedOutflow,
        ]
      );
    } catch (pgErr: unknown) {
      const code = (pgErr as { code?: string })?.code;
      if (code === '23505') {
        throw new MobileSaleRepoError(
          'This mobile device has already been returned for this sale',
          409
        );
      }
      throw pgErr;
    }

    await client.query('COMMIT');

    return {
      returnId,
      mobileSaleItemId: row.id,
      saleId: row.sale_id,
      invoiceNumber: row.invoice_number,
      deviceId: row.device_id,
      newDeviceStatus: 'IN_STOCK',
      originalSalePrice,
      refundAmount,
      deductionAmount,
      refundMethod: dto.refundMethod,
      damageNotes,
      cashMovementId,
      accountLedgerEntryId,
      customerLedgerEntryId,
      unpaidReversed,
      advanceRestored,
      exchangeOffsetRestored,
      tenderCreditIssued,
      fundedOutflow,
      customerBalanceAfter,
      createdAt: now,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
