/**
 * Branch Online Payments / Remittances Repository (Stage CM-1)
 *
 * Represents Event B: branch-recorded online payments/remittances on the Cash Management page.
 * Completely separate from Event A (POS digital sale receipts in `sale_payments` -> `POS_INFLOW`).
 *
 * Security & Accounting Invariants:
 *  - organization_id, branch_id, cash_session_id, and user_id are supplied from trusted server context.
 *  - Branch-safe listing uses a dedicated SQL projection that NEVER selects business_accounts or
 *    reconciliation metadata.
 *  - Recording a payment stores it as PENDING and NEVER mutates account_ledger_entries.
 *  - Reconciling a payment locks BOTH the branch_online_payments row and the target business_accounts
 *    row (SELECT ... FOR UPDATE), validates org ownership + account_type match + active status,
 *    derives current balance from account_ledger_entries (single source of truth), inserts exactly
 *    one TRANSFER_IN ledger entry, and updates the payment to RECONCILED in a single transaction.
 */

import { Pool, PoolClient } from 'pg';

export type BranchOnlinePaymentMethod = 'EASYPAISA' | 'JAZZCASH' | 'BANK_TRANSFER';
export type BranchOnlinePaymentStatus = 'PENDING' | 'RECONCILED';

const VALID_METHODS: readonly BranchOnlinePaymentMethod[] = [
  'EASYPAISA',
  'JAZZCASH',
  'BANK_TRANSFER',
];

const METHOD_TO_ACCOUNT_TYPE: Record<BranchOnlinePaymentMethod, 'EASYPAISA' | 'JAZZCASH' | 'BANK'> = {
  EASYPAISA: 'EASYPAISA',
  JAZZCASH: 'JAZZCASH',
  BANK_TRANSFER: 'BANK',
};

export interface TrustedBranchPaymentContext {
  organization_id: string;
  branch_id: string;
  user_id: string;
  cash_session_id: string;
}

export interface RecordBranchOnlinePaymentDto {
  payment_method: BranchOnlinePaymentMethod;
  amount: number;
  reference_number?: string | null;
  notes?: string | null;
  idempotency_key?: string | null;
}

/** Branch-safe projection: zero real account details, zero balances, zero reconciliation metadata. */
export interface BranchSafeOnlinePayment {
  id: string;
  branch_id: string;
  cash_session_id: string;
  recorded_by: string;
  payment_method: BranchOnlinePaymentMethod;
  amount: number;
  reference_number: string | null;
  notes: string | null;
  status: BranchOnlinePaymentStatus;
  created_at: string;
}

/** Organization Admin projection: includes organization-wide attribution and reconciliation metadata. */
export interface AdminBranchOnlinePayment extends BranchSafeOnlinePayment {
  organization_id: string;
  reconciled_by: string | null;
  reconciled_at: string | null;
  reconciled_account_id: string | null;
  reconciled_ledger_entry_id: string | null;
  updated_at: string;
}

export interface ListBranchOnlinePaymentsFilter {
  organization_id: string;
  /** Required when scope === 'BRANCH'; optional branch filter when scope === 'ADMIN'. */
  branch_id?: string | null;
  scope: 'BRANCH' | 'ADMIN';
  status?: BranchOnlinePaymentStatus;
  limit?: number;
  offset?: number;
}

export interface ReconcileBranchOnlinePaymentInput {
  payment_id: string;
  target_account_id: string;
  organization_id: string;
  reconciled_by: string;
}

export interface ReconcileBranchOnlinePaymentResult {
  payment: AdminBranchOnlinePayment;
  ledger_entry_id: string;
  balance_after: number;
}

export class BranchOnlinePaymentRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'BranchOnlinePaymentRepoError';
  }
}

function normalizeOptionalText(val: string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  const trimmed = String(val).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapBranchSafeRow(row: Record<string, unknown>): BranchSafeOnlinePayment {
  return {
    id: String(row['id']),
    branch_id: String(row['branch_id']),
    cash_session_id: String(row['cash_session_id']),
    recorded_by: String(row['recorded_by']),
    payment_method: String(row['payment_method']) as BranchOnlinePaymentMethod,
    amount: Number(row['amount']),
    reference_number: row['reference_number'] != null ? String(row['reference_number']) : null,
    notes: row['notes'] != null ? String(row['notes']) : null,
    status: String(row['status']) as BranchOnlinePaymentStatus,
    created_at: String(row['created_at']),
  };
}

function mapAdminRow(row: Record<string, unknown>): AdminBranchOnlinePayment {
  return {
    ...mapBranchSafeRow(row),
    organization_id: String(row['organization_id']),
    reconciled_by: row['reconciled_by'] != null ? String(row['reconciled_by']) : null,
    reconciled_at: row['reconciled_at'] != null ? String(row['reconciled_at']) : null,
    reconciled_account_id: row['reconciled_account_id'] != null ? String(row['reconciled_account_id']) : null,
    reconciled_ledger_entry_id:
      row['reconciled_ledger_entry_id'] != null ? String(row['reconciled_ledger_entry_id']) : null,
    updated_at: String(row['updated_at']),
  };
}

function payloadsMatch(
  existing: Record<string, unknown>,
  ctx: TrustedBranchPaymentContext,
  method: BranchOnlinePaymentMethod,
  amount: number,
  referenceNumber: string | null,
  notes: string | null
): boolean {
  return (
    String(existing['branch_id']) === ctx.branch_id &&
    String(existing['cash_session_id']) === ctx.cash_session_id &&
    String(existing['payment_method']) === method &&
    Number(existing['amount']) === amount &&
    normalizeOptionalText(existing['reference_number'] as string | null) === referenceNumber &&
    normalizeOptionalText(existing['notes'] as string | null) === notes
  );
}

/**
 * Record a new branch-owned online payment/remittance in PENDING status.
 * Never inserts into account_ledger_entries and never modifies business_accounts balances.
 */
export async function recordBranchOnlinePayment(
  pool: Pool,
  ctx: TrustedBranchPaymentContext,
  dto: RecordBranchOnlinePaymentDto
): Promise<BranchSafeOnlinePayment> {
  if (!ctx.organization_id?.trim() || !ctx.branch_id?.trim() || !ctx.user_id?.trim() || !ctx.cash_session_id?.trim()) {
    throw new BranchOnlinePaymentRepoError(
      'Trusted organization_id, branch_id, cash_session_id, and user_id are required.',
      400
    );
  }

  const method = String(dto.payment_method || '').toUpperCase() as BranchOnlinePaymentMethod;
  if (!VALID_METHODS.includes(method)) {
    throw new BranchOnlinePaymentRepoError(
      `Invalid payment_method. Must be one of: ${VALID_METHODS.join(', ')}`,
      400
    );
  }

  if (typeof dto.amount !== 'number' || !Number.isFinite(dto.amount) || !Number.isInteger(dto.amount) || dto.amount <= 0) {
    throw new BranchOnlinePaymentRepoError('amount must be a positive integer PKR value.', 400);
  }

  const referenceNumber = normalizeOptionalText(dto.reference_number);
  const notes = normalizeOptionalText(dto.notes);
  const idempotencyKey = normalizeOptionalText(dto.idempotency_key);

  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify cash session exists, is OPEN, and belongs to the exact trusted organization & branch
    const sessionRes = await client.query(
      `SELECT cs.id, cs.branch_id, cs.status, b.organization_id
       FROM cash_sessions cs
       JOIN branches b ON b.id = cs.branch_id
       WHERE cs.id = $1`,
      [ctx.cash_session_id]
    );

    if (sessionRes.rows.length === 0) {
      throw new BranchOnlinePaymentRepoError('Cash session not found.', 404);
    }

    const sessionRow = sessionRes.rows[0] as Record<string, unknown>;
    if (String(sessionRow['organization_id']) !== ctx.organization_id) {
      throw new BranchOnlinePaymentRepoError('Access denied: Cash session belongs to another organization.', 403);
    }
    if (String(sessionRow['branch_id']) !== ctx.branch_id) {
      throw new BranchOnlinePaymentRepoError('Access denied: Cash session belongs to another branch.', 403);
    }
    if (String(sessionRow['status']).toUpperCase() !== 'OPEN') {
      throw new BranchOnlinePaymentRepoError('Cannot record online payment on a closed cash session.', 409);
    }

    // Pre-check idempotency key if supplied
    if (idempotencyKey) {
      const existingRes = await client.query(
        `SELECT id, branch_id, cash_session_id, recorded_by, payment_method,
                amount::BIGINT AS amount, reference_number, notes, status, created_at
         FROM branch_online_payments
         WHERE organization_id = $1 AND idempotency_key = $2`,
        [ctx.organization_id, idempotencyKey]
      );
      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0] as Record<string, unknown>;
        if (!payloadsMatch(existing, ctx, method, dto.amount, referenceNumber, notes)) {
          throw new BranchOnlinePaymentRepoError(
            'Idempotency key already used with a different payment payload.',
            409
          );
        }
        await client.query('COMMIT');
        return mapBranchSafeRow(existing);
      }
    }

    try {
      const insertRes = await client.query(
        `INSERT INTO branch_online_payments
           (organization_id, branch_id, cash_session_id, recorded_by,
            payment_method, amount, reference_number, notes, idempotency_key, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')
         RETURNING id, branch_id, cash_session_id, recorded_by, payment_method,
                   amount::BIGINT AS amount, reference_number, notes, status, created_at`,
        [
          ctx.organization_id,
          ctx.branch_id,
          ctx.cash_session_id,
          ctx.user_id,
          method,
          dto.amount,
          referenceNumber,
          notes,
          idempotencyKey,
        ]
      );
      await client.query('COMMIT');
      return mapBranchSafeRow(insertRes.rows[0] as Record<string, unknown>);
    } catch (insertErr: unknown) {
      // Handle concurrent duplicate idempotency_key race (PostgreSQL 23505 unique_violation)
      const pgCode = (insertErr as { code?: string })?.code;
      if (pgCode === '23505' && idempotencyKey) {
        await client.query('ROLLBACK');
        const raceRes = await pool.query(
          `SELECT id, branch_id, cash_session_id, recorded_by, payment_method,
                  amount::BIGINT AS amount, reference_number, notes, status, created_at
           FROM branch_online_payments
           WHERE organization_id = $1 AND idempotency_key = $2`,
          [ctx.organization_id, idempotencyKey]
        );
        if (raceRes.rows.length > 0) {
          const existing = raceRes.rows[0] as Record<string, unknown>;
          if (!payloadsMatch(existing, ctx, method, dto.amount, referenceNumber, notes)) {
            throw new BranchOnlinePaymentRepoError(
              'Idempotency key already used with a different payment payload.',
              409
            );
          }
          return mapBranchSafeRow(existing);
        }
      }
      throw insertErr;
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore secondary rollback error if already rolled back
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * List branch online payments using two strictly separated SQL projections:
 *  - scope === 'BRANCH': strictly requires organization_id + branch_id; NEVER selects reconciliation or account fields.
 *  - scope === 'ADMIN': organization-scoped; optional branch_id filter; includes reconciliation metadata.
 */
export async function listBranchOnlinePayments(
  pool: Pool,
  filter: ListBranchOnlinePaymentsFilter
): Promise<BranchSafeOnlinePayment[] | AdminBranchOnlinePayment[]> {
  if (!filter.organization_id?.trim()) {
    throw new BranchOnlinePaymentRepoError('organization_id is required.', 400);
  }

  const limit = Math.min(200, Math.max(1, filter.limit ?? 100));
  const offset = Math.max(0, filter.offset ?? 0);

  if (filter.scope === 'BRANCH') {
    if (!filter.branch_id?.trim()) {
      throw new BranchOnlinePaymentRepoError('branch_id is required for branch-scoped listing.', 400);
    }

    const params: unknown[] = [filter.organization_id, filter.branch_id];
    let where = 'WHERE organization_id = $1 AND branch_id = $2';
    if (filter.status) {
      params.push(filter.status);
      where += ` AND status = $${params.length}`;
    }
    params.push(limit, offset);

    const res = await pool.query(
      `SELECT id, branch_id, cash_session_id, recorded_by, payment_method,
              amount::BIGINT AS amount, reference_number, notes, status, created_at
       FROM branch_online_payments
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.rows.map((r) => mapBranchSafeRow(r as Record<string, unknown>));
  }

  // ADMIN projection — organization-scoped, optional branch filter
  const params: unknown[] = [filter.organization_id];
  let where = 'WHERE organization_id = $1';
  if (filter.branch_id?.trim()) {
    params.push(filter.branch_id.trim());
    where += ` AND branch_id = $${params.length}`;
  }
  if (filter.status) {
    params.push(filter.status);
    where += ` AND status = $${params.length}`;
  }
  params.push(limit, offset);

  const res = await pool.query(
    `SELECT id, organization_id, branch_id, cash_session_id, recorded_by, payment_method,
            amount::BIGINT AS amount, reference_number, notes, status,
            reconciled_by, reconciled_at, reconciled_account_id, reconciled_ledger_entry_id,
            created_at, updated_at
     FROM branch_online_payments
     ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return res.rows.map((r) => mapAdminRow(r as Record<string, unknown>));
}

/**
 * Atomically reconcile a PENDING branch online payment into an organization-owned business_accounts record.
 * Locks payment row -> locks business_accounts row -> derives current balance from account_ledger_entries
 * -> inserts one TRANSFER_IN ledger entry -> marks payment RECONCILED -> commits.
 */
export async function reconcileBranchOnlinePayment(
  pool: Pool,
  input: ReconcileBranchOnlinePaymentInput
): Promise<ReconcileBranchOnlinePaymentResult> {
  if (
    !input.payment_id?.trim() ||
    !input.target_account_id?.trim() ||
    !input.organization_id?.trim() ||
    !input.reconciled_by?.trim()
  ) {
    throw new BranchOnlinePaymentRepoError(
      'payment_id, target_account_id, organization_id, and reconciled_by are required.',
      400
    );
  }

  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock target branch payment row
    const payRes = await client.query(
      `SELECT id, organization_id, branch_id, cash_session_id, recorded_by, payment_method,
              amount::BIGINT AS amount, reference_number, notes, status,
              reconciled_by, reconciled_at, reconciled_account_id, reconciled_ledger_entry_id,
              created_at, updated_at
       FROM branch_online_payments
       WHERE id = $1
       FOR UPDATE`,
      [input.payment_id]
    );

    if (payRes.rows.length === 0) {
      throw new BranchOnlinePaymentRepoError('Branch online payment not found.', 404);
    }

    const paymentRow = payRes.rows[0] as Record<string, unknown>;
    if (String(paymentRow['organization_id']) !== input.organization_id) {
      throw new BranchOnlinePaymentRepoError(
        'Access denied: Payment belongs to another organization.',
        403
      );
    }
    if (String(paymentRow['status']) !== 'PENDING') {
      throw new BranchOnlinePaymentRepoError('Payment has already been reconciled.', 409);
    }

    const paymentMethod = String(paymentRow['payment_method']) as BranchOnlinePaymentMethod;
    const expectedAccountType = METHOD_TO_ACCOUNT_TYPE[paymentMethod];
    const amount = Number(paymentRow['amount']);

    // 2. Lock target business account row
    const acctRes = await client.query(
      `SELECT id, organization_id, account_type, is_active
       FROM business_accounts
       WHERE id = $1
       FOR UPDATE`,
      [input.target_account_id]
    );

    if (acctRes.rows.length === 0) {
      throw new BranchOnlinePaymentRepoError('Target business account not found.', 404);
    }

    const acctRow = acctRes.rows[0] as Record<string, unknown>;
    if (String(acctRow['organization_id']) !== input.organization_id) {
      throw new BranchOnlinePaymentRepoError(
        'Access denied: Target business account belongs to another organization.',
        403
      );
    }
    if (!Boolean(acctRow['is_active'])) {
      throw new BranchOnlinePaymentRepoError('Cannot reconcile into an inactive business account.', 409);
    }
    if (String(acctRow['account_type']) !== expectedAccountType) {
      throw new BranchOnlinePaymentRepoError(
        `Account type mismatch: ${paymentMethod} payment requires a ${expectedAccountType} account.`,
        400
      );
    }

    // 3. Derive current balance from account_ledger_entries (canonical single source of truth)
    const balRes = await client.query<{ balance: string }>(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::BIGINT AS balance
       FROM account_ledger_entries
       WHERE account_id = $1`,
      [input.target_account_id]
    );
    const currentBalance = Number(balRes.rows[0]?.balance ?? 0);
    const balanceAfter = currentBalance + amount;

    // 4. Insert exactly one TRANSFER_IN ledger entry
    const description = `Branch online remittance reconciled (${paymentMethod})`;
    const ledgerRes = await client.query(
      `INSERT INTO account_ledger_entries
         (organization_id, account_id, branch_id, entry_type, direction,
          amount, balance_after, reference_type, reference_number, description, performed_by)
       VALUES ($1, $2, $3, 'TRANSFER_IN', 'IN', $4, $5, 'BRANCH_ONLINE_PAYMENT', $6, $7, $8)
       RETURNING id`,
      [
        input.organization_id,
        input.target_account_id,
        String(paymentRow['branch_id']),
        amount,
        balanceAfter,
        paymentRow['reference_number'] != null ? String(paymentRow['reference_number']) : String(paymentRow['id']),
        description,
        input.reconciled_by,
      ]
    );
    const ledgerEntryId = String((ledgerRes.rows[0] as Record<string, unknown>)['id']);

    // 5. Update branch payment to RECONCILED
    const updateRes = await client.query(
      `UPDATE branch_online_payments
       SET status = 'RECONCILED',
           reconciled_by = $2,
           reconciled_at = NOW(),
           reconciled_account_id = $3,
           reconciled_ledger_entry_id = $4,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $5 AND status = 'PENDING'
       RETURNING id, organization_id, branch_id, cash_session_id, recorded_by, payment_method,
                 amount::BIGINT AS amount, reference_number, notes, status,
                 reconciled_by, reconciled_at, reconciled_account_id, reconciled_ledger_entry_id,
                 created_at, updated_at`,
      [
        input.payment_id,
        input.reconciled_by,
        input.target_account_id,
        ledgerEntryId,
        input.organization_id,
      ]
    );

    if (updateRes.rows.length === 0) {
      throw new BranchOnlinePaymentRepoError('Payment reconciliation state conflict.', 409);
    }

    await client.query('COMMIT');

    return {
      payment: mapAdminRow(updateRes.rows[0] as Record<string, unknown>),
      ledger_entry_id: ledgerEntryId,
      balance_after: balanceAfter,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore secondary rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}
