/**
 * Customer repository for the TypeScript backend.
 *
 * Mirrors PostgresCustomerRepository in
 * src-tauri/src/repositories/postgres_customer_repo.rs (574 lines).
 *
 * MIGRATION SCOPE: Language migration only — no redesign, no new features.
 * Rust PostgreSQL behavior = TypeScript PostgreSQL behavior.
 *
 * Key preservation notes:
 *  - is_active is stored as INTEGER 0/1 in PostgreSQL; mapped back to boolean.
 *  - list_customers uses a dynamic query builder; LIMIT/OFFSET appended as literals
 *    (matching Rust which uses format!("{query} LIMIT {limit}")).
 *  - search uses ONE bound parameter referenced three times ($1 ILIKE).
 *  - customer_code on Postgres path = "CUST-{uuid_simple_8chars}" (not sequential).
 *    See customer_service.rs lines 70-79: Postgres path uses Uuid::new_v4().simple().
 *  - record_customer_payment IS implemented on the Postgres path (TypeScript backend).
 *    The Rust sqlite path noted "not implemented" in customer_service.rs line 281 — that
 *    was the Rust path only. The TypeScript backend fully implements this function.
 *  - deactivate_customer: UPDATE SET is_active = 0; NotFound if rows_affected == 0.
 *  - Transaction safety: only sync-path functions (create_customer_tx, update_customer_tx,
 *    record_customer_payment_tx) use transactions. Direct API calls use pool.query().
 *    TypeScript mirrors this: no transactions in API-path functions.
 */

import { Pool, PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { writeChangeLogEntry, writeChangeLogOrgWide } from './change_log.repo';
import { NIAZI_ORGANIZATION_ID } from '../auth';

// ─── Error class (mirrors Rust AppError → HTTP mapping) ──────────────────────

export class CustomerRepoError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'CustomerRepoError';
  }
}

// ─── Domain types (mirrors src-tauri/src/domain/customer.rs) ─────────────────

export interface Customer {
  id: string;
  customer_code: string;
  name: string;
  phone: string;
  alternate_phone: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  credit_limit: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export type PosCustomerEligibility = 'ACTIVE' | 'CREDIT_LIMIT_REACHED' | 'BLOCKED';

export interface CustomerSummaryDto {
  id: string;
  customer_code: string;
  name: string;
  phone: string;
  email: string | null;
  address: string | null;
  notes: string | null;
  credit_limit: number;
  outstanding_balance: number;
  is_active: boolean;
  created_at: string;
  available_credit: number;
  credit_limit_reached: boolean;
  pos_eligibility: PosCustomerEligibility;
}

/**
 * Derives POS credit & lifecycle eligibility directly from the canonical
 * payment.engine.ts projected-outstanding model:
 *   B1 = B0 + I - T, projectedOutstanding = max(0, B1)
 *   - credit_limit === 0: projectedOutstanding <= 0
 *   - credit_limit > 0:   projectedOutstanding <= credit_limit
 * Maximum zero-tender invoice headroom is therefore max(0, credit_limit - B0).
 * Credit limit is exhausted when an active customer owes >= credit_limit (for credit_limit > 0)
 * or carries positive debt on a 0-credit account (credit_limit === 0 && B0 > 0).
 */
export function deriveCustomerPosEligibility(
  isActive: boolean,
  creditLimit: number,
  outstandingBalance: number
): {
  available_credit: number;
  credit_limit_reached: boolean;
  pos_eligibility: PosCustomerEligibility;
} {
  const safeLimit = Number.isFinite(creditLimit) ? Math.max(0, creditLimit) : 0;
  const safeBalance = Number.isFinite(outstandingBalance) ? outstandingBalance : 0;
  const availableCredit = Math.max(0, safeLimit - safeBalance);
  const creditLimitReached =
    (safeLimit > 0 && safeBalance >= safeLimit) ||
    (safeLimit === 0 && safeBalance > 0);
  const posEligibility: PosCustomerEligibility = !isActive
    ? 'BLOCKED'
    : creditLimitReached
      ? 'CREDIT_LIMIT_REACHED'
      : 'ACTIVE';

  return {
    available_credit: availableCredit,
    credit_limit_reached: creditLimitReached,
    pos_eligibility: posEligibility,
  };
}

export interface CustomerDetailDto {
  customer: Customer;
  outstanding_balance: number;
  total_sales_count: number;
  total_sales_amount: number;
  last_transaction_date: string | null;
  ledger_entry_count?: number;
}

export interface CreateCustomerDto {
  name: string;
  phone: string;
  alternate_phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit?: number | null;
}

export interface UpdateCustomerDto {
  name?: string | null;
  phone?: string | null;
  alternate_phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
  credit_limit?: number | null;
  is_active?: boolean | null;
}

export interface CustomerFilter {
  search?: string | null;
  is_active?: boolean | null;
  limit?: number | null;
  offset?: number | null;
}

export interface CustomerLedgerEntry {
  id: string;
  customer_id: string;
  reference_id: string | null;
  reference_number: string | null;
  entry_type: string;
  debit: number;
  credit: number;
  balance_after: number;
  description: string;
  performed_by: string | null;
  created_at: string;
}

export interface CustomerStatementProductDto {
  product_name: string;
  quantity: number;
  unit_price: number;
  category: string | null;
  quality: string | null;
  color: string | null;
  brand: string | null;
  company: string | null;
}

export interface CustomerStatementRowDto {
  id: string;
  date: string;
  reference_id?: string | null;
  reference_number: string | null;
  description: string;
  entry_type: string;
  debit: number;
  credit: number;
  balance: number;
  branch_id?: string | null;
  branch_name?: string | null;
  branch_code?: string | null;
  product_summary?: string | null;
  products?: CustomerStatementProductDto[];
  exchange_return_products?: CustomerStatementProductDto[];
  sale_total?: number | null;
  exchange_return_number?: string | null;
  exchange_return_amount?: number | null;
  exchange_sale_number?: string | null;
  exchange_sale_amount?: number | null;
}

export interface CustomerStatementDto {
  customer_id: string;
  customer_name: string;
  customer_code: string;
  phone: string;
  credit_limit: number;
  current_balance: number;
  entries: CustomerStatementRowDto[];
}

// ─── Row mapper (mirrors map_customer_row in postgres_customer_repo.rs) ───────

function mapCustomerRow(row: Record<string, unknown>): Customer {
  // is_active is stored as INTEGER 0/1 in PostgreSQL
  // Rust: let is_active_int: i32 = row.try_get(9)?; customer.is_active = is_active_int == 1
  const isActiveRaw = row['is_active'];
  let isActive: boolean;
  if (typeof isActiveRaw === 'boolean') {
    isActive = isActiveRaw;
  } else {
    isActive = Number(isActiveRaw) === 1;
  }

  return {
    id: row['id'] as string,
    customer_code: row['customer_code'] as string,
    name: row['name'] as string,
    phone: row['phone'] as string,
    alternate_phone: (row['alternate_phone'] as string | null) ?? null,
    email: (row['email'] as string | null) ?? null,
    address: (row['address'] as string | null) ?? null,
    notes: (row['notes'] as string | null) ?? null,
    credit_limit: Number(row['credit_limit']),
    is_active: isActive,
    created_at: row['created_at'] as string,
    updated_at: row['updated_at'] as string,
  };
}

// ─── Validation (mirrors customer_service.rs validation) ─────────────────────

export function validateCreateCustomer(dto: CreateCustomerDto): string | null {
  const name = (dto.name ?? '').trim();
  if (!name) return 'Customer name cannot be empty';

  const phone = (dto.phone ?? '').trim();
  if (!phone) return 'Customer phone number cannot be empty';

  const creditLimit = dto.credit_limit ?? 0;
  if (creditLimit < 0) return 'Credit limit cannot be negative';

  return null;
}

export function validateUpdateCustomer(dto: UpdateCustomerDto): string | null {
  if (dto.name !== undefined && dto.name !== null) {
    if (!dto.name.trim()) return 'Customer name cannot be empty';
  }
  if (dto.phone !== undefined && dto.phone !== null) {
    if (!dto.phone.trim()) return 'Customer phone number cannot be empty';
  }
  if (dto.credit_limit !== undefined && dto.credit_limit !== null) {
    if (dto.credit_limit < 0) return 'Credit limit cannot be negative';
  }
  return null;
}

// ─── Repository functions ─────────────────────────────────────────────────────

/**
 * Inserts a new customer.
 * Mirrors PostgresCustomerRepository::create_customer().
 *
 * customer_code on Postgres path uses UUID-simple format:
 *   customer_service.rs line 71: format!("CUST-{:08}", Uuid::new_v4().simple())
 *   simple() produces a 32-char hex string; {:08} formats a u128 — the Rust
 *   simple() Display is the full 32-char hex, NOT padded to 8 digits.
 *   So the pattern is: "CUST-" + first 8 chars of UUID simple (hex, no dashes).
 *
 * Wait — re-reading carefully: `Uuid::new_v4().simple()` returns a Simple formatter
 * and `{:08}` would format it as a string. In Rust `format!("{:08}", uuid.simple())`
 * produces the full 32-character UUID hex string (width 8 is ignored since the string
 * is already 32 chars). So customer_code = "CUST-" + 32-char-hex.
 *
 * Example: "CUST-550e8400e29b41d4a716446655440000"
 */
export async function createCustomer(pool: Pool, dto: CreateCustomerDto): Promise<Customer> {
  const validationErr = validateCreateCustomer(dto);
  if (validationErr) {
    throw new CustomerRepoError(validationErr, 400);
  }

  const id = uuidv4();
  const now = new Date().toISOString();

  // Postgres path customer_code: "CUST-" + uuid_simple (32-char hex no dashes)
  const codeUuid = uuidv4().replace(/-/g, '');
  const customerCode = `CUST-${codeUuid}`;

  const name = dto.name.trim();
  const phone = dto.phone.trim();
  const alternatePhone = dto.alternate_phone ? dto.alternate_phone.trim() || null : null;
  const email = dto.email ? dto.email.trim() || null : null;
  const address = dto.address ? dto.address.trim() || null : null;
  const notes = dto.notes ? dto.notes.trim() || null : null;
  const creditLimit = dto.credit_limit ?? 0;

  try {
    const result = await pool.query(
      `INSERT INTO customers
         (id, customer_code, name, phone, alternate_phone, email, address, notes,
          credit_limit, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, $11)
       RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
                 credit_limit, is_active, created_at, updated_at`,
      [id, customerCode, name, phone, alternatePhone, email, address, notes, creditLimit, now, now]
    );

    if (!result.rows[0]) {
      throw new CustomerRepoError('Failed to insert customer: no row returned', 500);
    }

    return mapCustomerRow(result.rows[0]);
  } catch (err: unknown) {
    // Rust: unique_violation → Conflict("Customer code '...' already exists")
    // pg error code 23505 = unique_violation
    if ((err as { code?: string }).code === '23505') {
      throw new CustomerRepoError(`Customer code '${customerCode}' already exists`, 409);
    }
    if (err instanceof CustomerRepoError) throw err;
    throw new CustomerRepoError(
      `Failed to insert customer: ${(err as Error).message}`,
      500
    );
  }
}

/**
 * Fetches a customer by ID.
 * Mirrors PostgresCustomerRepository::get_customer_by_id().
 * Returns null if not found (Rust returns Option<Customer>).
 */
export async function getCustomerById(pool: Pool, id: string): Promise<Customer | null> {
  const result = await pool.query(
    `SELECT id, customer_code, name, phone, alternate_phone, email, address, notes,
            credit_limit, is_active, created_at, updated_at
     FROM customers
     WHERE id = $1`,
    [id]
  );

  if (!result.rows[0]) return null;
  return mapCustomerRow(result.rows[0]);
}

/**
 * Fetches a customer by phone (trimmed input).
 * Mirrors PostgresCustomerRepository::get_customer_by_phone().
 * Returns null if not found.
 */
export async function getCustomerByPhone(pool: Pool, phone: string): Promise<Customer | null> {
  const result = await pool.query(
    `SELECT id, customer_code, name, phone, alternate_phone, email, address, notes,
            credit_limit, is_active, created_at, updated_at
     FROM customers
     WHERE phone = $1
     LIMIT 1`,
    [phone.trim()]
  );

  if (!result.rows[0]) return null;
  return mapCustomerRow(result.rows[0]);
}

/**
 * Calculates authoritative outstanding balance.
 * Mirrors PostgresCustomerRepository::calculate_outstanding_balance().
 *
 * SQL: SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
 *      FROM customer_ledger_entries WHERE customer_id = $1
 */
export async function calculateOutstandingBalance(pool: Pool, customerId: string): Promise<number> {
  const result = await pool.query(
    `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
     FROM customer_ledger_entries
     WHERE customer_id = $1`,
    [customerId]
  );

  return Number(result.rows[0]?.['balance'] ?? 0);
}

/**
 * Rich customer profile with financial stats.
 * Mirrors PostgresCustomerRepository::get_customer_detail().
 *
 * Throws NotFound (404) if customer doesn't exist.
 */
export async function getCustomerDetail(pool: Pool, id: string): Promise<CustomerDetailDto> {
  const customer = await getCustomerById(pool, id);
  if (!customer) {
    throw new CustomerRepoError(`Customer '${id}' not found`, 404);
  }

  const outstandingBalance = await calculateOutstandingBalance(pool, id);

  // COUNT(*) and SUM(total_amount) from sales WHERE customer_id = id AND sale_status != 'CANCELLED'
  // Mirrors Rust get_customer_detail which queries sales for total_sales_count + total_sales_amount
  const salesResult = await pool.query(
    `SELECT COUNT(*) AS total_sales_count, COALESCE(SUM(total_amount), 0) AS total_sales_amount
     FROM sales
     WHERE customer_id = $1 AND sale_status != 'CANCELLED'`,
    [id]
  );

  // Last transaction date and ledger entry count
  const ledgerResult = await pool.query(
    `SELECT COUNT(*)::BIGINT AS ledger_entry_count,
            MAX(created_at) AS last_created_at
     FROM customer_ledger_entries
     WHERE customer_id = $1`,
    [id]
  );

  return {
    customer,
    outstanding_balance: outstandingBalance,
    total_sales_count: Number(salesResult.rows[0]?.['total_sales_count'] ?? 0),
    total_sales_amount: Number(salesResult.rows[0]?.['total_sales_amount'] ?? 0),
    last_transaction_date: (ledgerResult.rows[0]?.['last_created_at'] as string | null) ?? null,
    ledger_entry_count: Number(ledgerResult.rows[0]?.['ledger_entry_count'] ?? 0),
  };
}

/**
 * Lists customers with optional filters.
 * Mirrors PostgresCustomerRepository::list_customers().
 *
 * Critical: LIMIT/OFFSET are appended as literals (not bound params) matching Rust behavior.
 * Search binds ONE parameter ($param_n) used THREE times for name ILIKE, phone ILIKE,
 * customer_code ILIKE.
 *
 * Default: limit=50, offset=0 (Rust: filter.limit.unwrap_or(50), filter.offset.unwrap_or(0))
 */
export async function listCustomers(
  pool: Pool,
  filter: CustomerFilter
): Promise<CustomerSummaryDto[]> {
  const params: unknown[] = [];

  let query = `
    SELECT c.id, c.customer_code, c.name, c.phone, c.email, c.address, c.notes, c.credit_limit, c.is_active, c.created_at,
           COALESCE(SUM(cle.debit) - SUM(cle.credit), 0)::BIGINT AS outstanding_balance
    FROM customers c
    LEFT JOIN customer_ledger_entries cle ON cle.customer_id = c.id
    WHERE 1=1
  `;

  // is_active filter — Rust binds as 0/1 integer
  if (filter.is_active !== undefined && filter.is_active !== null) {
    const activeInt = filter.is_active ? 1 : 0;
    params.push(activeInt);
    query += ` AND c.is_active = $${params.length}`;
  }

  // search filter — ILIKE against name, phone, customer_code
  // Rust: ONE bound param referenced three times with OR
  if (filter.search !== undefined && filter.search !== null && filter.search.trim() !== '') {
    const searchPattern = `%${filter.search.trim()}%`;
    params.push(searchPattern);
    const paramIdx = params.length;
    query += ` AND (c.name ILIKE $${paramIdx} OR c.phone ILIKE $${paramIdx} OR c.customer_code ILIKE $${paramIdx})`;
  }

  query += ` GROUP BY c.id ORDER BY c.name ASC`;

  // LIMIT/OFFSET as literals (mirrors Rust: format!("{query} LIMIT {limit} OFFSET {offset}"))
  const limit = filter.limit ?? 50;
  const offset = filter.offset ?? 0;
  query += ` LIMIT ${limit} OFFSET ${offset}`;

  const result = await pool.query(query, params);

  return result.rows.map((row: Record<string, unknown>) => {
    const isActiveRaw = row['is_active'];
    let isActive: boolean;
    if (typeof isActiveRaw === 'boolean') {
      isActive = isActiveRaw;
    } else {
      isActive = Number(isActiveRaw) === 1;
    }

    const creditLimit = Number(row['credit_limit']);
    const outstandingBalance = Number(row['outstanding_balance']);
    const eligibility = deriveCustomerPosEligibility(isActive, creditLimit, outstandingBalance);

    return {
      id: row['id'] as string,
      customer_code: row['customer_code'] as string,
      name: row['name'] as string,
      phone: row['phone'] as string,
      email: (row['email'] as string | null) ?? null,
      address: (row['address'] as string | null) ?? null,
      notes: (row['notes'] as string | null) ?? null,
      credit_limit: creditLimit,
      outstanding_balance: outstandingBalance,
      is_active: isActive,
      created_at: row['created_at'] as string,
      available_credit: eligibility.available_credit,
      credit_limit_reached: eligibility.credit_limit_reached,
      pos_eligibility: eligibility.pos_eligibility,
    };
  });
}

/**
 * Searches customers by name, phone, or customer code.
 * Mirrors PostgresCustomerRepository::search_customers() which delegates to list_customers.
 * When includeInactive is true (POS search), returns both active and blocked customers
 * so cashiers can identify blocked customers and open their ledger without creating a sale.
 */
export async function searchCustomers(
  pool: Pool,
  query: string,
  includeInactive = false
): Promise<CustomerSummaryDto[]> {
  return listCustomers(pool, {
    search: query,
    is_active: includeInactive ? null : true,
    limit: 50,
    offset: null,
  });
}

/**
 * Updates an existing customer.
 * Mirrors PostgresCustomerRepository::update_customer().
 *
 * Pattern: fetch existing → merge dto fields → UPDATE → return Customer.
 * Fields kept from existing if dto field is None/null:
 *   name, phone, alternate_phone, email, address, notes, credit_limit, is_active.
 *
 * Throws NotFound (404) if customer doesn't exist.
 */
export async function updateCustomer(
  pool: Pool,
  id: string,
  dto: UpdateCustomerDto
): Promise<Customer> {
  const existing = await getCustomerById(pool, id);
  if (!existing) {
    throw new CustomerRepoError(`Customer '${id}' not found`, 404);
  }

  const now = new Date().toISOString();

  // Merge: keep existing value if dto field is null/undefined
  const name = dto.name != null ? dto.name : existing.name;
  const phone = dto.phone != null ? dto.phone : existing.phone;
  const alternatePhone = dto.alternate_phone !== undefined ? dto.alternate_phone : existing.alternate_phone;
  const email = dto.email !== undefined ? dto.email : existing.email;
  const address = dto.address !== undefined ? dto.address : existing.address;
  const notes = dto.notes !== undefined ? dto.notes : existing.notes;
  const creditLimit = dto.credit_limit != null ? dto.credit_limit : existing.credit_limit;
  // is_active: Rust uses dto.is_active.unwrap_or(existing.is_active)
  const isActive = dto.is_active != null ? dto.is_active : existing.is_active;
  // is_active stored as 0/1 integer
  const isActiveInt = isActive ? 1 : 0;

  const result = await pool.query(
    `UPDATE customers
     SET name = $1, phone = $2, alternate_phone = $3, email = $4, address = $5,
         notes = $6, credit_limit = $7, is_active = $8, updated_at = $9
     WHERE id = $10
     RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
               credit_limit, is_active, created_at, updated_at`,
    [name, phone, alternatePhone, email, address, notes, creditLimit, isActiveInt, now, id]
  );

  if (!result.rows[0]) {
    throw new CustomerRepoError(`Customer '${id}' not found`, 404);
  }

  return mapCustomerRow(result.rows[0]);
}

/**
 * Deactivates a customer (soft delete — never hard deletes).
 * Mirrors PostgresCustomerRepository::deactivate_customer().
 *
 * SQL: UPDATE customers SET is_active = 0 WHERE id = $1
 * If rows_affected == 0: NotFound error.
 */
export async function deactivateCustomer(pool: Pool, id: string): Promise<void> {
  const result = await pool.query(
    `UPDATE customers SET is_active = 0, updated_at = $2 WHERE id = $1`,
    [id, new Date().toISOString()]
  );

  if (result.rowCount === 0) {
    throw new CustomerRepoError(`Customer '${id}' not found`, 404);
  }
}

/**
 * Blocks a customer administratively.
 * Reversible soft block — preserves all ledger records, sales, balances, and history.
 *
 * Returns updated Customer object.
 * If customer is not found: 404.
 */
export async function blockCustomer(pool: Pool, id: string): Promise<Customer> {
  const now = new Date().toISOString();
  const result = await pool.query(
    `UPDATE customers 
     SET is_active = 0, updated_at = $2 
     WHERE id = $1 
     RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
               credit_limit, is_active, created_at, updated_at`,
    [id, now]
  );

  if (result.rowCount === 0) {
    throw new CustomerRepoError(`Customer '${id}' not found`, 404);
  }

  return mapCustomerRow(result.rows[0] as Record<string, unknown>);
}

/**
 * Unblocks / reactivates a customer administratively.
 * Restores active status (is_active = 1) without altering any financial balances or credit limits.
 *
 * Returns updated Customer object.
 * If customer is not found: 404.
 */
export async function unblockCustomer(pool: Pool, id: string): Promise<Customer> {
  const now = new Date().toISOString();
  const result = await pool.query(
    `UPDATE customers 
     SET is_active = 1, updated_at = $2 
     WHERE id = $1 
     RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
               credit_limit, is_active, created_at, updated_at`,
    [id, now]
  );

  if (result.rowCount === 0) {
    throw new CustomerRepoError(`Customer '${id}' not found`, 404);
  }

  return mapCustomerRow(result.rows[0] as Record<string, unknown>);
}

export interface CustomerLifecycleActor {
  organizationId?: string | null;
  branchId?: string | null;
  userId?: string | null;
  reason?: string | null;
}

export interface CustomerLifecycleResult {
  customer: Customer;
  changed: boolean;
}

/**
 * WG4 (F-06): Atomic customer lifecycle transition (BLOCK or UNBLOCK).
 * Executes row lock (FOR UPDATE), conditional status update, and org-wide
 * change_log insertion inside a SINGLE PostgreSQL transaction:
 *   - If audit/change_log insertion fails, the status update is rolled back.
 *   - Works safely when Org Admin identity.branch_id is NULL (via writeChangeLogOrgWide).
 *   - Idempotent: if customer is already in target state, commits with changed=false
 *     and does NOT emit a duplicate audit/change_log event.
 */
async function setCustomerLifecycleStatusTx(
  pool: Pool,
  id: string,
  targetActive: boolean,
  actor: CustomerLifecycleActor
): Promise<CustomerLifecycleResult> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');

    const lockRes = await client.query(
      `SELECT id, customer_code, name, phone, alternate_phone, email, address, notes,
              credit_limit, is_active, created_at, updated_at
       FROM customers
       WHERE id = $1
       FOR UPDATE`,
      [id]
    );

    if (lockRes.rowCount === 0 || !lockRes.rows[0]) {
      throw new CustomerRepoError(`Customer '${id}' not found`, 404);
    }

    const existing = mapCustomerRow(lockRes.rows[0] as Record<string, unknown>);

    // Idempotent no-op: do not rewrite row or emit duplicate audit event
    if (existing.is_active === targetActive) {
      await client.query('COMMIT');
      return { customer: existing, changed: false };
    }

    const now = new Date().toISOString();
    const targetInt = targetActive ? 1 : 0;
    const updRes = await client.query(
      `UPDATE customers
       SET is_active = $1, updated_at = $2
       WHERE id = $3
       RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
                 credit_limit, is_active, created_at, updated_at`,
      [targetInt, now, id]
    );

    const updated = mapCustomerRow(updRes.rows[0] as Record<string, unknown>);
    const orgId = actor.organizationId?.trim() || NIAZI_ORGANIZATION_ID;
    let auditBranchId = actor.branchId?.trim() || null;
    if (!auditBranchId) {
      // Org Admin identities often have branch_id = NULL, while change_log.branch_id
      // is NOT NULL with FK to branches(id). Resolve an active branch (preferring MAIN)
      // or fall back to canonical Main Branch ('00000000-0000-0000-0000-000000000002').
      const branchRes = await client.query<{ id: string }>(
        `SELECT id FROM branches WHERE is_active = 1 AND organization_id = $1 ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1`,
        [orgId]
      );
      auditBranchId = branchRes.rows[0]?.id || '00000000-0000-0000-0000-000000000002';
    }

    await writeChangeLogOrgWide(client, {
      organizationId: orgId,
      branchId: auditBranchId,
      eventType: targetActive ? 'CUSTOMER_UNBLOCKED' : 'CUSTOMER_BLOCKED',
      entityType: 'customer',
      entityId: id,
      payloadStr: JSON.stringify({
        customer_id: id,
        name: updated.name,
        is_active: targetActive,
        reason: actor.reason ?? null,
        performed_by: actor.userId ?? null,
      }),
      notifyBranchId: null,
    });

    await client.query('COMMIT');
    return { customer: updated, changed: true };
  } catch (err: unknown) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof CustomerRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(
      `Failed to ${targetActive ? 'unblock' : 'block'} customer: ${msg}`,
      500
    );
  } finally {
    client.release();
  }
}

export async function blockCustomerTx(
  pool: Pool,
  id: string,
  actor: CustomerLifecycleActor
): Promise<CustomerLifecycleResult> {
  return setCustomerLifecycleStatusTx(pool, id, false, actor);
}

export async function unblockCustomerTx(
  pool: Pool,
  id: string,
  actor: CustomerLifecycleActor
): Promise<CustomerLifecycleResult> {
  return setCustomerLifecycleStatusTx(pool, id, true, actor);
}

/**
 * Gets customer ledger history (recent first, paginated).
 * Mirrors PostgresCustomerRepository::get_ledger().
 *
 * Defaults: limit=100, offset=0
 * Order: created_at DESC, id DESC
 */
export async function getCustomerLedger(
  pool: Pool,
  customerId: string,
  limit?: number | null,
  offset?: number | null
): Promise<CustomerLedgerEntry[]> {
  const effectiveLimit = limit ?? 100;
  const effectiveOffset = offset ?? 0;

  const result = await pool.query(
    `SELECT id, customer_id, reference_id, reference_number, entry_type,
            debit, credit, balance_after, description, performed_by, created_at
     FROM customer_ledger_entries
     WHERE customer_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2 OFFSET $3`,
    [customerId, effectiveLimit, effectiveOffset]
  );

  return result.rows.map((row: Record<string, unknown>): CustomerLedgerEntry => ({
    id: row['id'] as string,
    customer_id: row['customer_id'] as string,
    reference_id: (row['reference_id'] as string | null) ?? null,
    reference_number: (row['reference_number'] as string | null) ?? null,
    entry_type: row['entry_type'] as string,
    debit: Number(row['debit']),
    credit: Number(row['credit']),
    balance_after: Number(row['balance_after']),
    description: row['description'] as string,
    performed_by: (row['performed_by'] as string | null) ?? null,
    created_at: row['created_at'] as string,
  }));
}

/**
 * Gets printable customer statement (chronological, all entries).
 * Mirrors PostgresCustomerRepository::get_statement().
 *
 * Order: created_at ASC, id ASC (opposite of get_ledger).
 * current_balance = balance_after of the last entry (or 0 if no entries).
 *
 * Throws NotFound (404) if customer doesn't exist.
 */
export async function getCustomerStatement(
  pool: Pool,
  customerId: string,
  branchId?: string | null,
  organizationId?: string | null
): Promise<CustomerStatementDto> {
  const customer = await getCustomerById(pool, customerId);
  if (!customer) {
    throw new CustomerRepoError(`Customer '${customerId}' not found`, 404);
  }

  const queryParams: unknown[] = [customerId];
  let branchFilterSql = '';
  if (branchId && branchId.trim()) {
    queryParams.push(branchId.trim());
    // GAP-01: include v.branch_id (vouchers), ale.branch_id (digital account receipts), sr.branch_id (returns), and always include OPENING_BALANCE
    branchFilterSql += ` AND (cle.entry_type = 'OPENING_BALANCE' OR COALESCE(s.branch_id, v.branch_id, cm.branch_id, ale.branch_id, sr.branch_id, u.branch_id) = $${queryParams.length})`;
  }
  if (organizationId && organizationId.trim()) {
    queryParams.push(organizationId.trim());
    // Tenant isolation: only include entries unattributed to a branch (e.g. OPENING_BALANCE)
    // or attributed to a branch belonging to the caller's organization.
    branchFilterSql += ` AND (b.id IS NULL OR b.organization_id = $${queryParams.length})`;
  }

  const result = await pool.query(
    `SELECT cle.id, cle.created_at AS date, cle.reference_id, cle.reference_number, cle.description, cle.entry_type,
            cle.debit, cle.credit, cle.balance_after AS balance,
            COALESCE(s.branch_id, v.branch_id, cm.branch_id, ale.branch_id, sr.branch_id, u.branch_id) AS branch_id,
            b.name AS branch_name,
            b.code AS branch_code,
            COALESCE(si_agg.product_summary, sr_agg.product_summary, v.product_name) AS product_summary,
            COALESCE(si_agg.products, sr_agg.products, v_agg.products, '[]'::json) AS products,
            COALESCE(ex_ret_prods.products, '[]'::json) AS exchange_return_products,
            COALESCE(s.total_amount, (v.voucher_sale_price * v.delivered_qty)) AS sale_total,
            COALESCE(ex.exchange_return_number, ex_ret.exchange_return_number) AS exchange_return_number,
            COALESCE(ex.exchange_return_amount, ex_ret.exchange_return_amount) AS exchange_return_amount,
            COALESCE(ex.exchange_sale_number, ex_ret.exchange_sale_number) AS exchange_sale_number,
            COALESCE(ex.exchange_sale_amount, ex_ret.exchange_sale_amount) AS exchange_sale_amount
     FROM customer_ledger_entries cle
     LEFT JOIN sales s ON s.id = cle.reference_id OR (NULLIF(cle.reference_number, '') IS NOT NULL AND s.invoice_number = cle.reference_number)
     LEFT JOIN LATERAL (
       SELECT er.id AS exchange_return_id,
              er.return_number AS exchange_return_number,
              er.total_amount AS exchange_return_amount,
              s.invoice_number AS exchange_sale_number,
              s.total_amount AS exchange_sale_amount
       FROM sale_payments sp
       JOIN sales_returns er ON er.return_number = sp.reference_number AND er.branch_id = s.branch_id AND er.customer_id = cle.customer_id
       WHERE sp.sale_id = s.id
         AND sp.payment_method = 'OTHER'
         AND sp.notes LIKE 'Exchange Return Offset:%'
         AND NULLIF(sp.reference_number, '') IS NOT NULL
       ORDER BY sp.created_at DESC, sp.id DESC
       LIMIT 1
     ) ex ON s.id IS NOT NULL
     LEFT JOIN LATERAL (
       SELECT COALESCE(
                JSON_AGG(
                  JSON_BUILD_OBJECT(
                    'product_name', COALESCE(srl.product_name_snapshot, sl.product_name_snapshot, p.name),
                    'quantity', srl.quantity,
                    'unit_price', srl.unit_price,
                    'category', pt.name,
                    'quality', q.name,
                    'color', c.name,
                    'brand', br.name,
                    'company', cmp.name
                  ) ORDER BY srl.created_at ASC, srl.id ASC
                ),
                '[]'::json
              ) AS products
       FROM sales_return_lines srl
       LEFT JOIN sale_lines sl ON sl.id = srl.sale_line_id
       LEFT JOIN products p ON p.id = COALESCE(srl.product_id, sl.product_id)
       LEFT JOIN product_types pt ON pt.id = p.type_id
       LEFT JOIN qualities q ON q.id = p.quality_id
       LEFT JOIN colors c ON c.id = p.color_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN companies cmp ON cmp.id = p.company_id
       WHERE srl.return_id = ex.exchange_return_id
     ) ex_ret_prods ON ex.exchange_return_id IS NOT NULL
     LEFT JOIN pos_direct_vouchers v ON v.id = cle.reference_id OR (NULLIF(cle.reference_number, '') IS NOT NULL AND v.voucher_number = cle.reference_number)
     LEFT JOIN LATERAL (
       SELECT JSON_BUILD_ARRAY(
                JSON_BUILD_OBJECT(
                  'product_name', COALESCE(v.product_name, vp.name),
                  'quantity', COALESCE(v.delivered_qty, v.voucher_qty, 1),
                  'unit_price', COALESCE(v.voucher_sale_price, 0),
                  'category', COALESCE(vpt.name, vpt_s.name, CASE WHEN v.spec_category ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN NULL ELSE NULLIF(v.spec_category, '') END),
                  'quality', COALESCE(vq.name, vq_s.name, CASE WHEN v.spec_quality ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN NULL ELSE NULLIF(v.spec_quality, '') END),
                  'color', COALESCE(vc.name, vc_s.name, CASE WHEN v.spec_color ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN NULL ELSE NULLIF(v.spec_color, '') END),
                  'brand', COALESCE(vbr.name, vbr_s.name, CASE WHEN v.spec_brand ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN NULL ELSE NULLIF(v.spec_brand, '') END),
                  'company', COALESCE(vcmp.name, vcmp_s.name, CASE WHEN v.spec_company ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN NULL ELSE NULLIF(v.spec_company, '') END)
                )
              ) AS products
       FROM (SELECT 1) AS _v_once
       LEFT JOIN products vp ON vp.id = v.product_id
       LEFT JOIN product_types vpt ON vpt.id = vp.type_id
       LEFT JOIN qualities vq ON vq.id = vp.quality_id
       LEFT JOIN colors vc ON vc.id = vp.color_id
       LEFT JOIN brands vbr ON vbr.id = vp.brand_id
       LEFT JOIN companies vcmp ON vcmp.id = vp.company_id
       LEFT JOIN product_types vpt_s ON vpt_s.id::text = v.spec_category
       LEFT JOIN qualities vq_s ON vq_s.id::text = v.spec_quality
       LEFT JOIN colors vc_s ON vc_s.id::text = v.spec_color
       LEFT JOIN brands vbr_s ON vbr_s.id::text = v.spec_brand
       LEFT JOIN companies vcmp_s ON vcmp_s.id::text = v.spec_company
       LIMIT 1
     ) v_agg ON v.id IS NOT NULL
     LEFT JOIN LATERAL (
       SELECT STRING_AGG(sl.product_name_snapshot, '<br/>' ORDER BY sl.created_at ASC, sl.id ASC) AS product_summary,
              COALESCE(
                JSON_AGG(
                  JSON_BUILD_OBJECT(
                    'product_name', sl.product_name_snapshot,
                    'quantity', sl.quantity,
                    'unit_price', sl.unit_price,
                    'category', pt.name,
                    'quality', q.name,
                    'color', c.name,
                    'brand', br.name,
                    'company', cmp.name
                  ) ORDER BY sl.created_at ASC, sl.id ASC
                ),
                '[]'::json
              ) AS products
       FROM sale_lines sl
       LEFT JOIN products p ON p.id = sl.product_id
       LEFT JOIN product_types pt ON pt.id = p.type_id
       LEFT JOIN qualities q ON q.id = p.quality_id
       LEFT JOIN colors c ON c.id = p.color_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN companies cmp ON cmp.id = p.company_id
       WHERE sl.sale_id = s.id
     ) si_agg ON s.id IS NOT NULL
     LEFT JOIN cash_movements cm ON cm.reference_id = cle.reference_id OR (NULLIF(cle.reference_number, '') IS NOT NULL AND cm.reference_number = cle.reference_number)
     LEFT JOIN LATERAL (
       SELECT a.branch_id
       FROM account_ledger_entries a
       WHERE a.reference_type = 'CUSTOMER_PAYMENT'
         AND NULLIF(cle.reference_number, '') IS NOT NULL
         AND a.reference_number = cle.reference_number
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT 1
     ) ale ON TRUE
     LEFT JOIN sales_returns sr ON sr.id = cle.reference_id OR (NULLIF(cle.reference_number, '') IS NOT NULL AND sr.return_number = cle.reference_number)
     LEFT JOIN LATERAL (
       SELECT STRING_AGG(COALESCE(srl.product_name_snapshot, sl.product_name_snapshot, p.name), '<br/>' ORDER BY srl.created_at ASC, srl.id ASC) AS product_summary,
              COALESCE(
                JSON_AGG(
                  JSON_BUILD_OBJECT(
                    'product_name', COALESCE(srl.product_name_snapshot, sl.product_name_snapshot, p.name),
                    'quantity', srl.quantity,
                    'unit_price', srl.unit_price,
                    'category', pt.name,
                    'quality', q.name,
                    'color', c.name,
                    'brand', br.name,
                    'company', cmp.name
                  ) ORDER BY srl.created_at ASC, srl.id ASC
                ),
                '[]'::json
              ) AS products
       FROM sales_return_lines srl
       LEFT JOIN sale_lines sl ON sl.id = srl.sale_line_id
       LEFT JOIN products p ON p.id = COALESCE(srl.product_id, sl.product_id)
       LEFT JOIN product_types pt ON pt.id = p.type_id
       LEFT JOIN qualities q ON q.id = p.quality_id
       LEFT JOIN colors c ON c.id = p.color_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN companies cmp ON cmp.id = p.company_id
       WHERE srl.return_id = sr.id
     ) sr_agg ON sr.id IS NOT NULL
     LEFT JOIN LATERAL (
       SELECT sr.return_number AS exchange_return_number,
              sr.total_amount AS exchange_return_amount,
              rs.invoice_number AS exchange_sale_number,
              rs.total_amount AS exchange_sale_amount
       FROM sale_payments sp
       JOIN sales rs ON rs.id = sp.sale_id AND rs.branch_id = sr.branch_id AND rs.customer_id = cle.customer_id
       WHERE NULLIF(sr.return_number, '') IS NOT NULL
         AND sr.customer_id = cle.customer_id
         AND sp.reference_number = sr.return_number
         AND sp.payment_method = 'OTHER'
         AND sp.notes LIKE 'Exchange Return Offset:%'
       ORDER BY sp.created_at DESC, sp.id DESC
       LIMIT 1
     ) ex_ret ON s.id IS NULL AND sr.id IS NOT NULL
     LEFT JOIN users u ON u.id = cle.performed_by
     LEFT JOIN branches b ON b.id = COALESCE(s.branch_id, v.branch_id, cm.branch_id, ale.branch_id, sr.branch_id, u.branch_id)
     WHERE cle.customer_id = $1${branchFilterSql}
     ORDER BY
       CASE WHEN cle.entry_type = 'OPENING_BALANCE' THEN 0 ELSE 1 END ASC,
       cle.created_at ASC,
       COALESCE(cle.reference_id, cle.id) ASC,
       CASE cle.entry_type
         WHEN 'SALE' THEN 1
         WHEN 'RETURN' THEN 1
         WHEN 'PAYMENT' THEN 2
         WHEN 'ADJUSTMENT' THEN 2
         ELSE 3
       END ASC,
       cle.id ASC`,
    queryParams
  );

  const entries: CustomerStatementRowDto[] = result.rows.map(
    (row: Record<string, unknown>): CustomerStatementRowDto => ({
      id: row['id'] as string,
      date: row['date'] as string,
      reference_id: (row['reference_id'] as string | null) ?? null,
      reference_number: (row['reference_number'] as string | null) ?? null,
      description: row['description'] as string,
      entry_type: row['entry_type'] as string,
      debit: Number(row['debit']),
      credit: Number(row['credit']),
      balance: Number(row['balance']),
      branch_id: (row['branch_id'] as string | null) ?? null,
      branch_name: (row['branch_name'] as string | null) ?? null,
      branch_code: (row['branch_code'] as string | null) ?? null,
      product_summary: (row['product_summary'] as string | null) ?? null,
      products: Array.isArray(row['products'])
        ? (row['products'] as Record<string, unknown>[]).map((p) => ({
            product_name: String(p['product_name'] ?? ''),
            quantity: Number(p['quantity'] ?? 1),
            unit_price: Number(p['unit_price'] ?? 0),
            category: (p['category'] as string | null) ?? null,
            quality: (p['quality'] as string | null) ?? null,
            color: (p['color'] as string | null) ?? null,
            brand: (p['brand'] as string | null) ?? null,
            company: (p['company'] as string | null) ?? null,
          }))
        : [],
      exchange_return_products: Array.isArray(row['exchange_return_products'])
        ? (row['exchange_return_products'] as Record<string, unknown>[]).map((p) => ({
            product_name: String(p['product_name'] ?? ''),
            quantity: Number(p['quantity'] ?? 1),
            unit_price: Number(p['unit_price'] ?? 0),
            category: (p['category'] as string | null) ?? null,
            quality: (p['quality'] as string | null) ?? null,
            color: (p['color'] as string | null) ?? null,
            brand: (p['brand'] as string | null) ?? null,
            company: (p['company'] as string | null) ?? null,
          }))
        : [],
      sale_total: row['sale_total'] != null ? Number(row['sale_total']) : null,
      exchange_return_number: (row['exchange_return_number'] as string | null) ?? null,
      exchange_return_amount: row['exchange_return_amount'] != null ? Number(row['exchange_return_amount']) : null,
      exchange_sale_number: (row['exchange_sale_number'] as string | null) ?? null,
      exchange_sale_amount: row['exchange_sale_amount'] != null ? Number(row['exchange_sale_amount']) : null,
    })
  );

  // current_balance = last entry's balance_after (Rust tracks this as current_balance variable)
  const lastEntry = entries[entries.length - 1];
  const currentBalance = lastEntry ? lastEntry.balance : 0;

  return {
    customer_id: customer.id,
    customer_name: customer.name,
    customer_code: customer.customer_code,
    phone: customer.phone,
    credit_limit: customer.credit_limit,
    current_balance: currentBalance,
    entries,
  };
}

// ─── Transaction-path functions (sync handler use only) ──────────────────────
// These mirror create_customer_tx and update_customer_tx in postgres_customer_repo.rs.
// They are NOT called by the HTTP API handlers — only by the sync projection path.

/**
 * Creates or upserts a customer within an existing transaction.
 * Mirrors PostgresCustomerRepository::create_customer_tx() — ON CONFLICT DO UPDATE.
 * Used by the sync handler only (CUSTOMER_CREATED event projection).
 */
export async function createCustomerTx(
  client: PoolClient,
  customer: Customer
): Promise<Customer> {
  const isActiveInt = customer.is_active ? 1 : 0;

  const result = await client.query(
    `INSERT INTO customers
       (id, customer_code, name, phone, alternate_phone, email, address, notes,
        credit_limit, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO UPDATE
       SET customer_code  = EXCLUDED.customer_code,
           name           = EXCLUDED.name,
           phone          = EXCLUDED.phone,
           alternate_phone = EXCLUDED.alternate_phone,
           email          = EXCLUDED.email,
           address        = EXCLUDED.address,
           notes          = EXCLUDED.notes,
           credit_limit   = EXCLUDED.credit_limit,
           is_active      = EXCLUDED.is_active,
           updated_at     = EXCLUDED.updated_at
     RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
               credit_limit, is_active, created_at, updated_at`,
    [
      customer.id,
      customer.customer_code,
      customer.name,
      customer.phone,
      customer.alternate_phone,
      customer.email,
      customer.address,
      customer.notes,
      customer.credit_limit,
      isActiveInt,
      customer.created_at,
      customer.updated_at,
    ]
  );

  if (!result.rows[0]) {
    throw new CustomerRepoError('Failed to upsert customer: no row returned', 500);
  }

  return mapCustomerRow(result.rows[0]);
}

/**
 * Updates an existing customer within an existing transaction.
 * Mirrors PostgresCustomerRepository::update_customer_tx().
 * Used by the sync handler only (CUSTOMER_UPDATED event projection).
 */
export async function updateCustomerTx(
  client: PoolClient,
  customer: Customer
): Promise<Customer> {
  const isActiveInt = customer.is_active ? 1 : 0;

  const result = await client.query(
    `UPDATE customers
     SET name = $1, phone = $2, alternate_phone = $3, email = $4, address = $5,
         notes = $6, credit_limit = $7, is_active = $8, updated_at = $9
     WHERE id = $10
     RETURNING id, customer_code, name, phone, alternate_phone, email, address, notes,
               credit_limit, is_active, created_at, updated_at`,
    [
      customer.name,
      customer.phone,
      customer.alternate_phone,
      customer.email,
      customer.address,
      customer.notes,
      customer.credit_limit,
      isActiveInt,
      customer.updated_at,
      customer.id,
    ]
  );

  if (!result.rows[0]) {
    throw new CustomerRepoError(`Customer '${customer.id}' not found for update`, 404);
  }

  return mapCustomerRow(result.rows[0]);
}

// ─── Payment Recording ───────────────────────────────────────────────────────

export interface RecordCustomerPaymentDto {
  amount: number;              // whole PKR rupees, must be > 0
  payment_method: string;      // CASH | BANK | EASYPAISA | JAZZCASH | …
  notes?: string | null;
  reference_number?: string | null; // external / idempotency key
  account_id?: string | null;  // business_accounts.id required for BANK/EASYPAISA/JAZZCASH
  organization_id?: string | null;
}

export interface CustomerPaymentResult {
  payment_id: string;
  reference_number: string;
  new_balance: number;
}

/**
 * Record a customer receivable payment (credit entry in customer_ledger_entries).
 *
 * Flow (atomic transaction):
 *   1. Validate customer exists.
 *   2. Read current balance (SUM debit - SUM credit) FOR UPDATE on the customer row.
 *   3. Compute balance_after = current_balance - amount  (payment reduces receivable).
 *   4. Generate receipt number via counters table: RCP-000001 format.
 *   5. INSERT customer_ledger_entries (entry_type='PAYMENT', credit=amount, debit=0).
 *   6. If payment_method='CASH': INSERT cash_movements (IN) into open session.
 *   7. COMMIT.
 *
 * Mirrors the Tauri / SQLite path in postgres_customer_repo.rs::record_payment().
 */
export interface BatchRecoveryPaymentItemDto {
  customer_id: string;
  amount: number;
}

export interface BatchRecoveryPaymentDto {
  idempotency_key: string;
  payment_method: string;
  notes?: string | null;
  account_id?: string | null;
  items: BatchRecoveryPaymentItemDto[];
}

export interface BatchRecoveryPaymentItemResult extends CustomerPaymentResult {
  customer_id: string;
  amount: number;
}

export interface BatchRecoveryPaymentResult {
  idempotency_key: string;
  batch_count: number;
  total_amount: number;
  payment_method: string;
  results: BatchRecoveryPaymentItemResult[];
  replayed?: boolean;
}

const SUPPORTED_BATCH_PAYMENT_METHODS = new Set<string>([
  'CASH',
  'BANK',
  'BANK_TRANSFER',
  'EASYPAISA',
  'JAZZCASH',
]);

/**
 * Transaction-aware single-customer payment helper.
 * Caller owns BEGIN / COMMIT / ROLLBACK and client.release().
 */
export async function recordCustomerPaymentInClient(
  client: PoolClient,
  customerId: string,
  dto: RecordCustomerPaymentDto,
  performedBy?: string | null,
  branchId?: string | null
): Promise<CustomerPaymentResult> {
  if (!dto.amount || dto.amount <= 0) {
    throw new CustomerRepoError('Payment amount must be greater than zero', 400);
  }

  const { v4: uuidv4 } = await import('uuid');

  // 1. Lock customer row to ensure serializable payment ordering
  const custResult = await client.query(
    `SELECT id, name FROM customers WHERE id = $1 FOR UPDATE`,
    [customerId]
  );
  if (!custResult.rows[0]) {
    throw new CustomerRepoError(`Customer '${customerId}' not found`, 404);
  }
  const customerName = custResult.rows[0].name as string;

  // 2. Compute current balance
  const balResult = await client.query<{ balance: string }>(
    `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
     FROM customer_ledger_entries
     WHERE customer_id = $1`,
    [customerId]
  );
  const currentBalance = Number(balResult.rows[0]?.balance ?? 0);

  // 3. balance_after = receivable decreases when customer pays
  const balanceAfter = currentBalance - dto.amount;

  // 4. Atomic receipt number: RCP-000001
  const counterResult = await client.query<{ value: number }>(
    `INSERT INTO counters (name, value)
     VALUES ('receipt_number', 1)
     ON CONFLICT (name)
     DO UPDATE SET value = counters.value + 1
     RETURNING value`
  );
  const counterValue = Number(counterResult.rows[0]?.value ?? 1);
  const receiptNumber = dto.reference_number?.trim() || `RCP-${String(counterValue).padStart(6, '0')}`;

  // 5. INSERT customer_ledger_entries
  const entryId = uuidv4();
  const now = new Date().toISOString();
  const paymentMethod = (dto.payment_method ?? 'CASH').toUpperCase();
  const description = dto.notes?.trim()
    ? `Payment received (${paymentMethod}) - ${dto.notes.trim()}`
    : `Payment received (${paymentMethod})`;

  await client.query(
    `INSERT INTO customer_ledger_entries
       (id, customer_id, reference_id, reference_number, entry_type,
        debit, credit, balance_after, description, performed_by, created_at)
     VALUES ($1, $2, $3, $4, 'PAYMENT', 0, $5, $6, $7, $8, $9)`,
    [
      entryId,
      customerId,
      entryId,
      receiptNumber,
      dto.amount,
      balanceAfter,
      description,
      performedBy ?? null,
      now,
    ]
  );

  // 6. Cash movement (IN) for CASH payments
  if (paymentMethod === 'CASH') {
    if (!branchId) {
      throw new CustomerRepoError('branch_id is required for cash customer payments', 400);
    }
    const sessionResult = await client.query<{ id: string }>(
      `SELECT id FROM cash_sessions
       WHERE status = 'OPEN' AND branch_id = $1
       ORDER BY opened_at DESC LIMIT 1`,
      [branchId]
    );
    if (!sessionResult.rows[0]) {
      throw new CustomerRepoError(
        'No open cash session found for this branch. Please open a cash session before recording cash payments.',
        400
      );
    }
    const sessionId = sessionResult.rows[0].id;
    const movementId = uuidv4();

    await client.query(
      `INSERT INTO cash_movements
         (id, session_id, branch_id, movement_type, direction, amount,
          reference_id, reference_number, payment_method, description, performed_by, created_at)
       VALUES ($1, $2,
         (SELECT branch_id FROM cash_sessions WHERE id = $2),
         'CUSTOMER_PAYMENT', 'IN', $3, $4, $5, 'CASH', $6, $7, $8)`,
      [
        movementId,
        sessionId,
        dto.amount,
        entryId,
        receiptNumber,
        `Customer payment: ${customerName} - ${receiptNumber}`,
        performedBy ?? null,
        now,
      ]
    );
  } else if (
    paymentMethod === 'BANK' ||
    paymentMethod === 'BANK_TRANSFER' ||
    paymentMethod === 'EASYPAISA' ||
    paymentMethod === 'JAZZCASH'
  ) {
    const acctId = dto.account_id?.trim();
    if (!acctId) {
      throw new CustomerRepoError(
        `A valid business account (account_id) is required for ${paymentMethod} customer receipts.`,
        400
      );
    }
    const acctRes = await client.query<{ id: string; organization_id: string; is_active: boolean }>(
      `SELECT id, organization_id, is_active FROM business_accounts WHERE id = $1 FOR UPDATE`,
      [acctId]
    );
    if (!acctRes.rowCount || acctRes.rowCount === 0) {
      throw new CustomerRepoError('Selected business account not found', 404);
    }
    const acct = acctRes.rows[0];
    if (!acct.is_active) {
      throw new CustomerRepoError('Selected business account is inactive', 400);
    }
    if (dto.organization_id && acct.organization_id !== dto.organization_id) {
      throw new CustomerRepoError('Selected business account belongs to a different organization', 403);
    }
    const acctBalRes = await client.query<{ balance: string }>(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::BIGINT AS balance
       FROM account_ledger_entries WHERE account_id = $1`,
      [acct.id]
    );
    const acctBalAfter = Number(acctBalRes.rows[0]?.balance ?? 0) + dto.amount;
    await client.query(
      `INSERT INTO account_ledger_entries
         (organization_id, account_id, branch_id, entry_type, direction,
          amount, balance_after, reference_type, reference_number, description, performed_by)
       VALUES ($1, $2, $3, 'POS_INFLOW', 'IN', $4, $5, 'CUSTOMER_PAYMENT', $6, $7, $8)`,
      [
        acct.organization_id,
        acct.id,
        branchId ?? null,
        dto.amount,
        acctBalAfter,
        receiptNumber,
        `Customer receipt: ${customerName} (${paymentMethod}) - ${receiptNumber}`,
        performedBy ?? null,
      ]
    );
  }

  if (!branchId) {
    throw new CustomerRepoError('branch_id is required for payment recording', 400);
  }
  const orgRow = await client.query<{ organization_id: string }>(
    'SELECT organization_id FROM branches WHERE id = $1',
    [branchId]
  );
  const orgId = orgRow.rows[0]?.organization_id;
  if (orgId) {
    await writeChangeLogEntry(client, {
      organizationId: orgId,
      branchId,
      eventType: 'PAYMENT_RECEIVED',
      entityType: 'customer_payment',
      entityId: entryId,
      payloadStr: JSON.stringify({
        customer_id: customerId,
        amount: dto.amount,
        payment_method: paymentMethod,
        receipt_number: receiptNumber,
        balance_after: balanceAfter,
      }),
    });
  }

  return {
    payment_id: entryId,
    reference_number: receiptNumber,
    new_balance: balanceAfter,
  };
}

export async function recordCustomerPayment(
  pool: Pool,
  customerId: string,
  dto: RecordCustomerPaymentDto,
  performedBy?: string | null,
  branchId?: string | null
): Promise<CustomerPaymentResult> {
  if (!dto.amount || dto.amount <= 0) {
    throw new CustomerRepoError('Payment amount must be greater than zero', 400);
  }

  const client: PoolClient = await pool.connect();
  let rollbackErr: Error | undefined;

  try {
    await client.query('BEGIN');
    const result = await recordCustomerPaymentInClient(client, customerId, dto, performedBy, branchId);
    await client.query('COMMIT');
    return result;
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    if (err instanceof CustomerRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(`Failed to record customer payment: ${msg}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}

export async function recordBatchRecoveryPayments(
  pool: Pool,
  dto: BatchRecoveryPaymentDto,
  performedBy?: string | null,
  branchId?: string | null,
  organizationId?: string | null
): Promise<BatchRecoveryPaymentResult> {
  const idempotencyKey = typeof dto.idempotency_key === 'string' ? dto.idempotency_key.trim() : '';
  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 128 || /\s/.test(idempotencyKey)) {
    throw new CustomerRepoError('idempotency_key must be an 8-128 character non-whitespace string', 400);
  }

  if (!branchId || !branchId.trim()) {
    throw new CustomerRepoError('branch_id is required for batch recovery payments', 400);
  }
  const normalizedBranchId = branchId.trim();

  const paymentMethod = typeof dto.payment_method === 'string' ? dto.payment_method.trim().toUpperCase() : '';
  if (!SUPPORTED_BATCH_PAYMENT_METHODS.has(paymentMethod)) {
    throw new CustomerRepoError(
      `Unsupported payment_method '${paymentMethod}'. Allowed: ${Array.from(SUPPORTED_BATCH_PAYMENT_METHODS).join(', ')}`,
      400
    );
  }

  if (!Array.isArray(dto.items) || dto.items.length === 0) {
    throw new CustomerRepoError('items must be a non-empty array of customer payments', 400);
  }

  const seenCustomers = new Set<string>();
  const normalizedItems: BatchRecoveryPaymentItemDto[] = [];
  for (const raw of dto.items) {
    const cid = typeof raw?.customer_id === 'string' ? raw.customer_id.trim() : '';
    if (!cid) {
      throw new CustomerRepoError('Every item must include a valid customer_id', 400);
    }
    if (seenCustomers.has(cid)) {
      throw new CustomerRepoError(`Duplicate customer_id '${cid}' in batch`, 400);
    }
    if (typeof raw.amount !== 'number' || !Number.isFinite(raw.amount) || raw.amount <= 0) {
      throw new CustomerRepoError(`Invalid payment amount for customer '${cid}': must be a positive number`, 400);
    }
    const rounded = Math.round(raw.amount);
    if (rounded <= 0) {
      throw new CustomerRepoError(`Invalid payment amount for customer '${cid}': must be greater than zero`, 400);
    }
    seenCustomers.add(cid);
    normalizedItems.push({ customer_id: cid, amount: rounded });
  }

  // Deterministic ascending customer_id sort prevents deadlocks across concurrent batches
  const sortedItems = [...normalizedItems].sort((a, b) => a.customer_id.localeCompare(b.customer_id));

  const crypto = await import('crypto');
  const notes = typeof dto.notes === 'string' && dto.notes.trim() ? dto.notes.trim() : 'Recovery List Collection';
  const accountId = typeof dto.account_id === 'string' && dto.account_id.trim() ? dto.account_id.trim() : null;

  const client: PoolClient = await pool.connect();
  let rollbackErr: Error | undefined;

  try {
    await client.query('BEGIN');

    // Resolve authoritative organization_id from branch
    const branchRow = await client.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id = $1',
      [normalizedBranchId]
    );
    const effectiveOrgId = branchRow.rows[0]?.organization_id || organizationId || '00000000-0000-0000-0000-000000000001';
    if (organizationId && branchRow.rows[0]?.organization_id && branchRow.rows[0].organization_id !== organizationId) {
      throw new CustomerRepoError('Branch does not belong to the authorized organization', 403);
    }

    const canonicalPayload = JSON.stringify({
      organization_id: effectiveOrgId,
      branch_id: normalizedBranchId,
      payment_method: paymentMethod,
      account_id: accountId,
      notes,
      items: sortedItems,
    });
    const payloadHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

    // 1. Atomic durable idempotency claim (temporary {} updated before COMMIT; rolled back on failure)
    const claimRes = await client.query<{ idempotency_key: string }>(
      `INSERT INTO customer_recovery_batch_idempotency
         (idempotency_key, organization_id, branch_id, performed_by, payload_hash, response_json)
       VALUES ($1, $2, $3, $4, $5, '{}'::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING idempotency_key`,
      [idempotencyKey, effectiveOrgId, normalizedBranchId, performedBy ?? null, payloadHash]
    );

    if (!claimRes.rows[0]) {
      const existingRes = await client.query<{
        organization_id: string;
        branch_id: string;
        payload_hash: string;
        response_json: BatchRecoveryPaymentResult;
      }>(
        `SELECT organization_id, branch_id, payload_hash, response_json
         FROM customer_recovery_batch_idempotency
         WHERE idempotency_key = $1
         FOR UPDATE`,
        [idempotencyKey]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new CustomerRepoError('Concurrent batch submission failed; please retry', 409);
      }
      if (
        existing.organization_id !== effectiveOrgId ||
        existing.branch_id !== normalizedBranchId ||
        existing.payload_hash !== payloadHash
      ) {
        throw new CustomerRepoError(
          'Idempotency key already used with a different payload or branch/organization scope',
          409
        );
      }
      await client.query('COMMIT');
      return {
        ...existing.response_json,
        replayed: true,
      };
    }

    // 2. Process all payments sequentially in deterministic ascending customer_id order
    const results: BatchRecoveryPaymentItemResult[] = [];
    let totalAmount = 0;

    for (const item of sortedItems) {
      const payRes = await recordCustomerPaymentInClient(
        client,
        item.customer_id,
        {
          amount: item.amount,
          payment_method: paymentMethod,
          notes,
          account_id: accountId,
          organization_id: effectiveOrgId,
        },
        performedBy ?? null,
        normalizedBranchId
      );
      totalAmount += item.amount;
      results.push({
        customer_id: item.customer_id,
        amount: item.amount,
        ...payRes,
      });
    }

    const finalResponse: BatchRecoveryPaymentResult = {
      idempotency_key: idempotencyKey,
      batch_count: results.length,
      total_amount: totalAmount,
      payment_method: paymentMethod,
      results,
    };

    // 3. Persist final committed response before COMMIT
    await client.query(
      `UPDATE customer_recovery_batch_idempotency
       SET response_json = $1::jsonb
       WHERE idempotency_key = $2`,
      [JSON.stringify(finalResponse), idempotencyKey]
    );

    await client.query('COMMIT');
    return finalResponse;
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    if (err instanceof CustomerRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(`Failed to record batch recovery payments: ${msg}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}

// ─── Opening Balance ──────────────────────────────────────────────────────────

export type OpeningBalanceDirection = 'debit' | 'credit';

export interface SetOpeningBalanceDto {
  /** Positive integer amount in the system monetary unit (whole PKR rupees). */
  amount: number;
  /** 'debit'  → customer owes shop  (debit = amount, credit = 0).
   *  'credit' → shop owes customer  (debit = 0,      credit = amount). */
  direction: OpeningBalanceDirection;
  /** ISO-8601 calendar date string, e.g. '2024-12-31'.  Must not be in the future. */
  balance_as_of: string;
  /** Required non-empty explanation recorded for audit purposes. */
  notes: string;
  /** Optional legacy customer code or reference from the source POS. */
  reference_number?: string | null;
}

export interface SetOpeningBalanceResult {
  entry_id: string;
  balance_after: number;
  direction: OpeningBalanceDirection;
  amount: number;
  balance_as_of: string;
}

/**
 * Records the single opening-balance ledger entry for a customer that has no
 * prior ledger activity.
 *
 * Authorization: MUST only be called for an authenticated org-admin identity.
 *   The route handler enforces isOrgAdmin() before calling this function.
 *
 * Flow (atomic transaction):
 *   1. BEGIN.
 *   2. SELECT customer FOR UPDATE — validates existence, active status, org scope.
 *   3. Confirm zero prior ledger entries → 409 if any exist.
 *   4. Compute balance_after from the direction.
 *   5. INSERT customer_ledger_entries (entry_type = 'OPENING_BALANCE').
 *   6. writeChangeLogOrgWide() — inside the same transaction (atomic audit).
 *   7. COMMIT.
 *
 * Uniqueness guarantee:
 *   The partial unique index customer_ledger_entries_opening_balance_unique
 *   (added by migration 040) enforces at most one OPENING_BALANCE row per
 *   customer at the DB level.  PostgreSQL error 23505 from that index is
 *   surfaced as CustomerRepoError(409) so the route handler can map it to
 *   HTTP 409 explicitly.
 *
 * Balance convention (ledger-as-source-of-truth):
 *   calculateOutstandingBalance() = SUM(debit) - SUM(credit).
 *   For a debit opening entry: balance_after =  amount  (customer owes shop).
 *   For a credit opening entry: balance_after = -amount (shop owes customer).
 */
export async function setCustomerOpeningBalance(
  pool: Pool,
  customerId: string,
  dto: SetOpeningBalanceDto,
  performedBy?: string | null,
  branchId?: string | null
): Promise<SetOpeningBalanceResult> {
  // ── Input validation ──────────────────────────────────────────────────────
  if (!Number.isInteger(dto.amount) || dto.amount <= 0) {
    throw new CustomerRepoError('amount must be a positive integer (whole rupees)', 400);
  }
  if (dto.direction !== 'debit' && dto.direction !== 'credit') {
    throw new CustomerRepoError("direction must be 'debit' or 'credit'", 400);
  }
  const notes = (dto.notes ?? '').trim();
  if (!notes) {
    throw new CustomerRepoError('notes is required and must not be empty', 400);
  }
  // Validate balance_as_of: must be a valid ISO date and not in the future.
  const balanceAsOf = (dto.balance_as_of ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(balanceAsOf)) {
    throw new CustomerRepoError('balance_as_of must be an ISO date string (YYYY-MM-DD)', 400);
  }
  const asOfMs = Date.parse(balanceAsOf);
  if (isNaN(asOfMs)) {
    throw new CustomerRepoError('balance_as_of is not a valid date', 400);
  }
  // Allow today but not tomorrow.  Use UTC midnight comparison to avoid
  // timezone-induced off-by-one rejections on the posting day itself.
  const todayUtc = new Date();
  todayUtc.setUTCHours(23, 59, 59, 999);
  if (asOfMs > todayUtc.getTime()) {
    throw new CustomerRepoError('balance_as_of must not be a future date', 400);
  }

  const client: PoolClient = await pool.connect();
  let rollbackErr: Error | undefined;

  try {
    await client.query('BEGIN');

    // ── 1. Lock customer row ───────────────────────────────────────────────
    const custResult = await client.query<{ id: string; name: string; is_active: unknown }>(
      `SELECT id, name, is_active FROM customers WHERE id = $1 FOR UPDATE`,
      [customerId]
    );
    if (!custResult.rows[0]) {
      throw new CustomerRepoError(`Customer '${customerId}' not found`, 404);
    }
    const customerRow = custResult.rows[0];
    // is_active is stored as INTEGER 0/1
    const isActive =
      typeof customerRow.is_active === 'boolean'
        ? customerRow.is_active
        : Number(customerRow.is_active) === 1;
    if (!isActive) {
      throw new CustomerRepoError(
        `Customer '${customerId}' is inactive and cannot receive an opening balance`,
        409
      );
    }

    // ── 2. Verify no prior ledger entries exist ────────────────────────────
    const existingResult = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::TEXT AS cnt FROM customer_ledger_entries WHERE customer_id = $1`,
      [customerId]
    );
    const existingCount = parseInt(existingResult.rows[0]?.cnt ?? '0', 10);
    if (existingCount > 0) {
      throw new CustomerRepoError(
        `Customer already has ${existingCount} ledger ${existingCount === 1 ? 'entry' : 'entries'}. ` +
        'An opening balance can only be set for customers with no prior ledger activity.',
        409
      );
    }

    // ── 3. Compute debit / credit / balance_after ──────────────────────────
    const debit  = dto.direction === 'debit'  ? dto.amount : 0;
    const credit = dto.direction === 'credit' ? dto.amount : 0;
    // balance_after = SUM(debit) - SUM(credit) after this single entry
    const balanceAfter = debit - credit;

    // ── 4. INSERT ledger entry ─────────────────────────────────────────────
    const entryId = uuidv4();
    const now = new Date().toISOString();
    const refNum = dto.reference_number?.trim() || null;
    const description = refNum
      ? `Opening balance (as of ${balanceAsOf}) — ${notes} [ref: ${refNum}]`
      : `Opening balance (as of ${balanceAsOf}) — ${notes}`;

    await client.query(
      `INSERT INTO customer_ledger_entries
         (id, customer_id, reference_id, reference_number, entry_type,
          debit, credit, balance_after, description, performed_by, balance_as_of, created_at)
       VALUES ($1, $2, $3, $4, 'OPENING_BALANCE', $5, $6, $7, $8, $9, $10, $11)`,
      [
        entryId,
        customerId,
        entryId,      // self-reference (no parent sale/payment)
        refNum,
        debit,
        credit,
        balanceAfter,
        description,
        performedBy ?? null,
        balanceAsOf,
        now,
      ]
    );

    // ── 5. Atomic audit event (writeChangeLogOrgWide — must not be in a try/catch) ─
    //
    // The spec mandates that the ledger entry and the audit event commit
    // together or roll back together.  writeChangeLogOrgWide is called
    // OUTSIDE a nested try/catch so any failure aborts the transaction.
    let auditBranchId = branchId?.trim() || null;
    if (!auditBranchId) {
      // Org admin users often have branch_id = NULL.  change_log.branch_id has an
      // ON DELETE RESTRICT foreign key constraint to branches(id). Find an active branch
      // or fall back to canonical Main Branch ('00000000-0000-0000-0000-000000000002').
      const branchRes = await client.query<{ id: string }>(
        `SELECT id FROM branches WHERE is_active = 1 ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1`
      );
      auditBranchId = branchRes.rows[0]?.id || '00000000-0000-0000-0000-000000000002';
    }
    await writeChangeLogOrgWide(client, {
      organizationId: NIAZI_ORGANIZATION_ID,
      branchId: auditBranchId,
      notifyBranchId: null,   // org-wide notification
      eventType: 'OPENING_BALANCE_POSTED',
      entityType: 'customer_opening_balance',
      entityId: entryId,
      payloadStr: JSON.stringify({
        customer_id:   customerId,
        entry_id:      entryId,
        amount:        dto.amount,
        direction:     dto.direction,
        balance_after: balanceAfter,
        balance_as_of: balanceAsOf,
        performed_by:  performedBy ?? null,
        reference_number: refNum,
      }),
    });

    await client.query('COMMIT');

    return {
      entry_id:      entryId,
      balance_after: balanceAfter,
      direction:     dto.direction,
      amount:        dto.amount,
      balance_as_of: balanceAsOf,
    };
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    // PostgreSQL unique-violation on the partial index (migration 040)
    if ((err as { code?: string }).code === '23505') {
      throw new CustomerRepoError(
        'An opening balance entry already exists for this customer. ' +
        'Each customer may only have one opening balance.',
        409
      );
    }
    if (err instanceof CustomerRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(`Failed to set opening balance: ${msg}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}

// ─── Persistent Organization-Wide Customer Recovery List (Migration 069) ─────

export interface RecoveryListCustomerDto {
  id: string;
  customer_code: string;
  name: string;
  phone: string;
  address: string | null;
  outstanding_balance: number;
  is_active: boolean;
  membership_id: string;
  marked_by_user_id: string;
  marked_at: string;
}

/**
 * Pure read-only retrieval of active organization-wide recovery list members
 * whose authoritative ledger balance is strictly > 0 (includes Active & Blocked).
 */
export async function listRecoveryCustomers(pool: Pool): Promise<RecoveryListCustomerDto[]> {
  try {
    const result = await pool.query(
      `SELECT
         c.id,
         c.customer_code,
         c.name,
         c.phone,
         c.address,
         c.is_active,
         m.id AS membership_id,
         m.marked_by_user_id,
         m.marked_at,
         COALESCE(SUM(l.debit) - SUM(l.credit), 0)::BIGINT AS outstanding_balance
       FROM public.customer_recovery_memberships m
       INNER JOIN public.customers c ON c.id = m.customer_id
       LEFT JOIN public.customer_ledger_entries l ON l.customer_id = c.id
       WHERE m.is_active = TRUE
       GROUP BY c.id, c.customer_code, c.name, c.phone, c.address, c.is_active,
                m.id, m.marked_by_user_id, m.marked_at
       HAVING COALESCE(SUM(l.debit) - SUM(l.credit), 0) > 0
       ORDER BY COALESCE(SUM(l.debit) - SUM(l.credit), 0) DESC, c.name ASC`
    );

    return result.rows.map((row) => ({
      id: row['id'] as string,
      customer_code: row['customer_code'] as string,
      name: row['name'] as string,
      phone: row['phone'] as string,
      address: (row['address'] as string | null) ?? null,
      outstanding_balance: Number(row['outstanding_balance'] ?? 0),
      is_active: row['is_active'] === true || row['is_active'] === 1,
      membership_id: row['membership_id'] as string,
      marked_by_user_id: row['marked_by_user_id'] as string,
      marked_at: row['marked_at'] instanceof Date
        ? row['marked_at'].toISOString()
        : String(row['marked_at']),
    }));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(`Failed to list recovery customers: ${msg}`, 500);
  }
}

/**
 * Persistently marks a customer for the organization-wide Recovery List.
 * Acquires the shared transaction-scoped advisory lock BEFORE reading
 * authoritative balance so concurrent balance-clearing payments serialize cleanly.
 */
export async function markCustomerForRecovery(
  pool: Pool,
  customerId: string,
  markedByUserId: string
): Promise<{ customer_id: string; is_active: boolean; already_marked: boolean; outstanding_balance: number }> {
  const client = await pool.connect();
  let rollbackErr: Error | undefined;
  try {
    await client.query('BEGIN');

    // Acquire shared advisory lock FIRST (matches trigger in migration 069)
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('nmm_recovery'), hashtext($1))`,
      [customerId]
    );

    // Verify customer exists
    const custRes = await client.query(
      `SELECT id FROM public.customers WHERE id = $1`,
      [customerId]
    );
    if (custRes.rows.length === 0) {
      throw new CustomerRepoError(`Customer '${customerId}' not found`, 404);
    }

    // Fresh authoritative balance read after lock acquisition
    const balRes = await client.query(
      `SELECT COALESCE(SUM(debit) - SUM(credit), 0)::BIGINT AS balance
       FROM public.customer_ledger_entries
       WHERE customer_id = $1`,
      [customerId]
    );
    const balance = Number(balRes.rows[0]?.['balance'] ?? 0);
    if (balance <= 0) {
      throw new CustomerRepoError(
        'Cannot mark customer for recovery when outstanding balance is zero or negative',
        400
      );
    }

    // Idempotent insert guarded by uq_customer_recovery_active partial unique index
    const insertRes = await client.query(
      `INSERT INTO public.customer_recovery_memberships (
         customer_id, is_active, marked_by_user_id, marked_at, created_at, updated_at
       ) VALUES ($1, TRUE, $2, NOW(), NOW(), NOW())
       ON CONFLICT (customer_id) WHERE is_active = TRUE DO NOTHING
       RETURNING id`,
      [customerId, markedByUserId]
    );

    await client.query('COMMIT');

    return {
      customer_id: customerId,
      is_active: true,
      already_marked: insertRes.rows.length === 0,
      outstanding_balance: balance,
    };
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    if (err instanceof CustomerRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(`Failed to mark customer for recovery: ${msg}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}

/**
 * Explicitly unmarks a customer from the Recovery List (unmark_reason = 'MANUAL').
 * Preserves historical membership rows; acquires the same advisory lock.
 */
export async function unmarkCustomerForRecovery(
  pool: Pool,
  customerId: string,
  unmarkedByUserId: string
): Promise<{ customer_id: string; is_active: boolean; unmarked: boolean }> {
  const client = await pool.connect();
  let rollbackErr: Error | undefined;
  try {
    await client.query('BEGIN');

    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('nmm_recovery'), hashtext($1))`,
      [customerId]
    );

    const updRes = await client.query(
      `UPDATE public.customer_recovery_memberships
       SET
         is_active = FALSE,
         unmarked_by_user_id = $2,
         unmarked_at = NOW(),
         unmark_reason = 'MANUAL',
         updated_at = NOW()
       WHERE customer_id = $1
         AND is_active = TRUE
       RETURNING id`,
      [customerId, unmarkedByUserId]
    );

    await client.query('COMMIT');

    return {
      customer_id: customerId,
      is_active: false,
      unmarked: updRes.rows.length > 0,
    };
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    if (err instanceof CustomerRepoError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new CustomerRepoError(`Failed to unmark customer from recovery: ${msg}`, 500);
  } finally {
    client.release(rollbackErr);
  }
}
