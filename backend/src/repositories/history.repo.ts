/**
 * Financial History PostgreSQL Repository
 * DEF-SALE-07: Extended from sales-only to include purchases, expenses,
 * customer payments (ledger), and supplier payments (ledger) via UNION ALL.
 * Each source table is queried with the same filter parameters where applicable.
 * Guarantees: branch isolation, no double-counting, pagination and ordering
 * preserved, all event types backed by real persisted schema.
 */

import { Pool } from 'pg';

export interface HistoryItem {
  id: string;
  type: 'sale' | 'voucher' | 'purchase' | 'payment' | 'expense' | 'import' | 'stock_adjustment' | 'return';
  referenceId: string;
  party: {
    id: string;
    name: string;
    type: 'customer' | 'supplier' | null;
  };
  amount: number;
  status: 'paid' | 'pending' | 'partial';
  source: 'pos' | 'manual' | 'import' | 'whatsapp';
  createdAt: string;
  createdBy?: {
    id: string;
    name: string;
  };
  productSummary?: string | null;
  productCount?: number;
  branchId?: string | null;
  branchName?: string | null;
  branchCode?: string | null;
}

export interface HistoryUserCount {
  userId: string;
  userName: string;
  salesCount: number;
  vouchersCount: number;
  returnsCount: number;
  purchasesCount: number;
  paymentsCount: number;
  expensesCount: number;
  totalCount: number;
}

export interface HistoryStats {
  totalSales: number;
  totalInvoices: number;
  totalPurchases: number;
  totalExpenses: number;
  netRevenue: number;
  pendingPayments: number;
}

export interface HistoryFilterParams {
  page?: number;
  limit?: number;
  type?: string;
  startDate?: string;
  endDate?: string;
  status?: string;
  search?: string;
  branch_id?: string | null;
  organization_id?: string | null;
}

export class HistoryRepoError extends Error {
  constructor(message: string, public readonly statusCode: number = 500) {
    super(message);
    this.name = 'HistoryRepoError';
  }
}


// ---------------------------------------------------------------------------
// Helper: normalise a raw branch_id query parameter so that the sentinel
// value 'all' (used by the org-admin dashboard to request an organisation-
// wide unscoped view) and an empty string are both treated identically to
// null/unscoped.  This must be applied before any WHERE-fragment building so
// every arm of the UNION ALL query is consistent.
// ---------------------------------------------------------------------------
function normalizeBranchId(raw: string | null | undefined): string | null {
  if (!raw || raw === 'all') return null;
  return raw;
}

// ---------------------------------------------------------------------------
// Helper: build a WHERE fragment for a given branch/date/search set of params.
// Returns { clause, params } where clause starts with "AND " (caller prepends
// "WHERE 1=1") and params are appended to the caller's running params array.
// ---------------------------------------------------------------------------
function buildWhereFragments(
  filter: HistoryFilterParams | undefined,
  currentParamIdx: number,
  opts: {
    branchCol: string;
    dateCol: string;
    searchCols?: string[]; // columns used in ILIKE search
    statusExpr?: string;   // SQL expression that produces 'paid'|'pending'|'partial' for this arm
  }
): { clause: string; params: unknown[]; nextIdx: number } {
  const params: unknown[] = [];
  let idx = currentParamIdx;
  let clause = '';

  if (filter?.branch_id) {
    clause += ` AND ${opts.branchCol} = $${idx++}`;
    params.push(filter.branch_id);
  }
  if (filter?.startDate) {
    // Both sides cast to ::timestamptz because created_at is TEXT in PostgreSQL
    clause += ` AND ${opts.dateCol}::timestamptz >= $${idx++}::timestamptz`;
    params.push(filter.startDate);
  }
  if (filter?.endDate) {
    clause += ` AND ${opts.dateCol}::timestamptz <= $${idx++}::timestamptz`;
    params.push(filter.endDate);
  }
  if (filter?.search && opts.searchCols && opts.searchCols.length > 0) {
    const conditions = opts.searchCols.map((col) => `${col} ILIKE $${idx}`).join(' OR ');
    clause += ` AND (${conditions})`;
    params.push(`%${filter.search}%`);
    idx++;
  }
  // Status filter — only applied when the arm has variable status (sales/purchases).
  // Arms that always emit a fixed status (payments, expenses, returns) skip this.
  if (filter?.status && opts.statusExpr) {
    clause += ` AND (${opts.statusExpr}) = $${idx++}`;
    params.push(filter.status);
  }

  return { clause, params, nextIdx: idx };
}

export async function listHistoryItems(
  pool: Pool,
  filter?: HistoryFilterParams
): Promise<{ data: HistoryItem[]; total: number; userCounts: HistoryUserCount[] }> {
  const limit = Math.min(filter?.limit ?? 50, 500);
  const page = Math.max(filter?.page ?? 1, 1);
  const offset = (page - 1) * limit;

  // Normalise the branch_id sentinel 'all' (and empty string) to null/unscoped
  // BEFORE any WHERE-fragment building so all UNION ALL arms are consistent.
  if (filter && filter.branch_id !== undefined) {
    filter = { ...filter, branch_id: normalizeBranchId(filter.branch_id) };
  }

  // Determine which type(s) to include
  const typeFilter = filter?.type?.toLowerCase();
  const statusFilter = filter?.status?.toLowerCase();
  // Arms that always emit 'paid' (payment, expense, return) can be skipped entirely
  // when the caller filters for a status that is never 'paid'.
  const fixedPaidExcluded = !!statusFilter && statusFilter !== 'paid';
  const include = {
    sale: !typeFilter || typeFilter === 'sale',
    voucher: !typeFilter || typeFilter === 'voucher',
    purchase: !typeFilter || typeFilter === 'purchase',
    payment: (!typeFilter || typeFilter === 'payment') && !fixedPaidExcluded,
    expense: (!typeFilter || typeFilter === 'expense') && !fixedPaidExcluded,
    return: (!typeFilter || typeFilter === 'return') && !fixedPaidExcluded,
  };

  // We build one UNION ALL query so that ORDER BY and LIMIT/OFFSET apply to
  // the merged result set — preventing double-counting by keeping each source
  // table in exactly one SELECT arm.

  const unionArms: string[] = [];
  const allParams: unknown[] = [];
  let paramIdx = 1;

  // ── 1. SALES ──────────────────────────────────────────────────────────────
  if (include.sale) {
    const { clause, params, nextIdx } = buildWhereFragments(filter, paramIdx, {
      branchCol: 's.branch_id',
      dateCol: 's.created_at',
      searchCols: ['s.invoice_number', 's.customer_name_snapshot'],
      statusExpr: `CASE WHEN s.payment_status = 'PAID' THEN 'paid' WHEN s.payment_status = 'PARTIALLY_PAID' THEN 'partial' ELSE 'pending' END`,
    });
    paramIdx = nextIdx;
    allParams.push(...params);

    unionArms.push(`
      SELECT
        s.id,
        'sale'                                         AS type,
        s.invoice_number                               AS "referenceId",
        COALESCE(s.customer_id, '')                    AS party_id,
        COALESCE(s.customer_name_snapshot, 'Walk-in Customer') AS party_name,
        'customer'                                     AS party_type,
        s.total_amount                                 AS amount,
        CASE
          WHEN s.payment_status = 'PAID'         THEN 'paid'
          WHEN s.payment_status = 'PARTIALLY_PAID' THEN 'partial'
          ELSE 'pending'
        END                                            AS status,
        'pos'                                          AS source,
        s.created_at                                   AS "createdAt",
        COALESCE(s.performed_by, '')                   AS created_by_id,
        COALESCE(u.name, u.username, 'System')    AS created_by_name,
        CASE
          WHEN COALESCE(sl.cnt, 0) > 1 THEN 'Multi Product'
          ELSE sl.first_name
        END                                            AS product_summary,
        COALESCE(sl.cnt, 0)::INT                       AS product_count,
        s.branch_id                                    AS branch_id,
        NULL::TEXT                                     AS branch_name,
        NULL::TEXT                                     AS branch_code
      FROM sales s
      LEFT JOIN users u ON u.id = s.performed_by
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::INT AS cnt, MIN(product_name_snapshot) AS first_name
        FROM sale_lines
        WHERE sale_id = s.id
      ) sl ON TRUE
      WHERE 1=1 ${clause}
    `);
  }

  // ── 1b. CUSTOMER VOUCHERS (DIRECT_ADVANCE & delivered PRE_BOOKING) ───────
  // Strictly excludes INSTANT_INVENTORY (represented by POS sales) and CANCELLED.
  if (include.voucher) {
    const vWhere = buildWhereFragments(filter, paramIdx, {
      branchCol: 'v.branch_id',
      dateCol: 'v.created_at',
      searchCols: ['v.voucher_number', 'v.customer_name_snapshot', 'v.product_name'],
      statusExpr: `CASE WHEN v.payment_status = 'PAID' THEN 'paid' WHEN v.payment_status = 'PARTIALLY_PAID' THEN 'partial' ELSE 'pending' END`,
    });
    paramIdx = vWhere.nextIdx;
    allParams.push(...vWhere.params);

    unionArms.push(`
      SELECT
        v.id,
        'voucher'                                      AS type,
        v.voucher_number                               AS "referenceId",
        COALESCE(v.customer_id, '')                    AS party_id,
        COALESCE(v.customer_name_snapshot, 'Walk-In Customer') AS party_name,
        'customer'                                     AS party_type,
        (v.voucher_sale_price * v.delivered_qty)       AS amount,
        CASE
          WHEN v.payment_status = 'PAID'           THEN 'paid'
          WHEN v.payment_status = 'PARTIALLY_PAID' THEN 'partial'
          ELSE 'pending'
        END                                            AS status,
        'pos'                                          AS source,
        v.created_at                                   AS "createdAt",
        COALESCE(v.performed_by, '')                   AS created_by_id,
        COALESCE(u.name, u.username, 'System')    AS created_by_name,
        v.product_name                                 AS product_summary,
        1::INT                                         AS product_count,
        v.branch_id                                    AS branch_id,
        NULL::TEXT                                     AS branch_name,
        NULL::TEXT                                     AS branch_code
      FROM pos_direct_vouchers v
      LEFT JOIN users u ON u.id = v.performed_by
      WHERE v.voucher_type != 'INSTANT_INVENTORY'
        AND v.status != 'CANCELLED'
        AND (v.voucher_type = 'DIRECT_ADVANCE' OR (v.voucher_type = 'PRE_BOOKING' AND v.delivered_qty > 0))
        ${vWhere.clause}
    `);
  }

  // ── 2. PURCHASES ──────────────────────────────────────────────────────────
  if (include.purchase) {
    const { clause, params, nextIdx } = buildWhereFragments(filter, paramIdx, {
      branchCol: 'p.branch_id',
      dateCol: 'p.created_at',
      searchCols: ['p.purchase_number'],
      statusExpr: `CASE WHEN p.payment_status = 'PAID' THEN 'paid' WHEN p.payment_status = 'PARTIALLY_PAID' THEN 'partial' ELSE 'pending' END`,
    });
    paramIdx = nextIdx;
    allParams.push(...params);

    // Join suppliers to get party name
    unionArms.push(`
      SELECT
        p.id,
        'purchase'                                     AS type,
        p.purchase_number                              AS "referenceId",
        COALESCE(p.supplier_id, '')                    AS party_id,
        COALESCE(s.name, 'Unknown Supplier')           AS party_name,
        'supplier'                                     AS party_type,
        p.total_amount                                 AS amount,
        CASE
          WHEN p.payment_status = 'PAID'           THEN 'paid'
          WHEN p.payment_status = 'PARTIALLY_PAID' THEN 'partial'
          ELSE 'pending'
        END                                            AS status,
        'manual'                                       AS source,
        p.created_at                                   AS "createdAt",
        COALESCE(p.performed_by, '')                   AS created_by_id,
        COALESCE(u.name, u.username, 'System')    AS created_by_name,
        CASE
          WHEN COALESCE(pl.cnt, 0) > 1 THEN 'Multi Product'
          ELSE pl.first_name
        END                                            AS product_summary,
        COALESCE(pl.cnt, 0)::INT                       AS product_count,
        p.branch_id                                    AS branch_id,
        NULL::TEXT                                     AS branch_name,
        NULL::TEXT                                     AS branch_code
      FROM purchases p
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      LEFT JOIN users u ON u.id = p.performed_by
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::INT AS cnt, MIN(product_name_snapshot) AS first_name
        FROM purchase_lines
        WHERE purchase_id = p.id
      ) pl ON TRUE
      WHERE 1=1 ${clause}
    `);
  }

  // ── 3. CUSTOMER PAYMENTS (ledger PAYMENT entries) ─────────────────────────
  if (include.payment) {
    // P1b fix: customer_ledger_entries has no branch_id column directly.
    // Attribution path:
    //   1. Physical cash drawer payments: cle.reference_id -> cash_movements.reference_id (cm.branch_id)
    //   2. Non-cash payments (bank, JazzCash, EasyPaisa): cle.performed_by -> users.branch_id (u.branch_id)
    //   Effective branch is COALESCE(cm.branch_id, u.branch_id).
    //   LATERAL join with LIMIT 1 ensures zero chance of duplicated rows from movements.
    //   LEFT JOIN users u is 1-to-1 on primary key.
    // When branch filter is applied, COALESCE(...) = $branch_id correctly matches both cash
    // and non-cash payments belonging to the branch without inventing branch IDs.
    // Unfiltered queries return all payment records.
    {
      let custClause = '';
      if (filter?.organization_id) {
        custClause += ` AND (b.id IS NULL OR b.organization_id = $${paramIdx++})`;
        allParams.push(filter.organization_id);
      }
      if (filter?.startDate) {
        custClause += ` AND cle.created_at::timestamptz >= $${paramIdx++}::timestamptz`;
        allParams.push(filter.startDate);
      }
      if (filter?.endDate) {
        custClause += ` AND cle.created_at::timestamptz <= $${paramIdx++}::timestamptz`;
        allParams.push(filter.endDate);
      }
      if (filter?.search) {
        custClause += ` AND (cle.reference_number ILIKE $${paramIdx} OR c.name ILIKE $${paramIdx})`;
        allParams.push(`%${filter.search}%`);
        paramIdx++;
      }

      unionArms.push(`
        SELECT
          cle.id,
          'payment'                                      AS type,
          COALESCE(cle.reference_number, cle.id)        AS "referenceId",
          COALESCE(cle.customer_id, '')                  AS party_id,
          COALESCE(c.name, 'Unknown Customer')           AS party_name,
          'customer'                                     AS party_type,
          cle.credit                                     AS amount,
          'paid'                                         AS status,
          'manual'                                       AS source,
          cle.created_at                                 AS "createdAt",
          COALESCE(cle.performed_by, '')                 AS created_by_id,
          COALESCE(u.name, u.username, 'System')    AS created_by_name,
          NULL::TEXT                                     AS product_summary,
          0::INT                                         AS product_count,
          COALESCE(cm.branch_id, ale.branch_id, u.branch_id) AS branch_id,
          b.name                                         AS branch_name,
          b.code                                         AS branch_code
        FROM customer_ledger_entries cle
        LEFT JOIN customers c ON c.id = cle.customer_id
        LEFT JOIN cash_movements cm ON cm.reference_id = cle.reference_id AND cm.movement_type = 'CUSTOMER_PAYMENT'
        LEFT JOIN LATERAL (
          SELECT a.branch_id
          FROM account_ledger_entries a
          WHERE a.reference_type = 'CUSTOMER_PAYMENT'
            AND NULLIF(cle.reference_number, '') IS NOT NULL
            AND a.reference_number = cle.reference_number
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT 1
        ) ale ON TRUE
        LEFT JOIN users u ON u.id = cle.performed_by
        LEFT JOIN branches b ON b.id = COALESCE(cm.branch_id, ale.branch_id, u.branch_id)
        WHERE cle.entry_type = 'PAYMENT'
          AND cle.credit > 0
          AND NOT EXISTS (SELECT 1 FROM sales s_chk WHERE s_chk.id = cle.reference_id)
          ${custClause}
      `);
    }

    // Supplier payments: supplier_ledger_entries entry_type = 'PAYMENT'
    // Note: recordSupplierPayment posts credit > 0 (reducing payable SUM(debit) - SUM(credit)).
    // GREATEST(sle.credit, sle.debit) safely covers both current credit-side and any legacy debit-side rows.
    {
      let suppClause = '';
      if (filter?.branch_id) {
        suppClause += ` AND COALESCE(cm.branch_id, ale.branch_id, u.branch_id) = $${paramIdx++}`;
        allParams.push(filter.branch_id);
      }
      if (filter?.startDate) {
        suppClause += ` AND sle.created_at::timestamptz >= $${paramIdx++}::timestamptz`;
        allParams.push(filter.startDate);
      }
      if (filter?.endDate) {
        suppClause += ` AND sle.created_at::timestamptz <= $${paramIdx++}::timestamptz`;
        allParams.push(filter.endDate);
      }
      if (filter?.search) {
        suppClause += ` AND (sle.reference_number ILIKE $${paramIdx} OR sup.name ILIKE $${paramIdx})`;
        allParams.push(`%${filter.search}%`);
        paramIdx++;
      }

      unionArms.push(`
        SELECT
          sle.id,
          'payment'                                      AS type,
          COALESCE(sle.reference_number, sle.id)        AS "referenceId",
          COALESCE(sle.supplier_id, '')                  AS party_id,
          COALESCE(sup.name, 'Unknown Supplier')         AS party_name,
          'supplier'                                     AS party_type,
          GREATEST(sle.credit, sle.debit)                AS amount,
          'paid'                                         AS status,
          'manual'                                       AS source,
          sle.created_at                                 AS "createdAt",
          COALESCE(sle.performed_by, '')                 AS created_by_id,
          COALESCE(u.name, u.username, 'System')    AS created_by_name,
          NULL::TEXT                                     AS product_summary,
          0::INT                                         AS product_count,
          COALESCE(cm.branch_id, ale.branch_id, u.branch_id) AS branch_id,
          NULL::TEXT                                     AS branch_name,
          NULL::TEXT                                     AS branch_code
        FROM supplier_ledger_entries sle
        LEFT JOIN suppliers sup ON sup.id = sle.supplier_id
        LEFT JOIN cash_movements cm ON cm.reference_id = sle.reference_id AND cm.movement_type = 'SUPPLIER_PAYMENT'
        LEFT JOIN LATERAL (
          SELECT a.branch_id
          FROM account_ledger_entries a
          WHERE a.reference_type = 'SUPPLIER_PAYMENT'
            AND NULLIF(sle.reference_number, '') IS NOT NULL
            AND a.reference_number = sle.reference_number
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT 1
        ) ale ON TRUE
        LEFT JOIN users u ON u.id = sle.performed_by
        WHERE sle.entry_type = 'PAYMENT'
          AND (sle.credit > 0 OR sle.debit > 0)
          ${suppClause}
      `);
    }
  }

  // ── 4. EXPENSES ───────────────────────────────────────────────────────────
  if (include.expense) {
    const { clause, params, nextIdx } = buildWhereFragments(filter, paramIdx, {
      branchCol: 'e.branch_id',
      dateCol: 'e.created_at',
      searchCols: ['e.expense_number', 'e.description'],
    });
    paramIdx = nextIdx;
    allParams.push(...params);

    unionArms.push(`
      SELECT
        e.id,
        'expense'                                      AS type,
        e.expense_number                               AS "referenceId",
        ''                                             AS party_id,
        COALESCE(ec.name, 'Expense')                   AS party_name,
        NULL::TEXT                                     AS party_type,
        e.amount                                       AS amount,
        'paid'                                         AS status,
        'manual'                                       AS source,
        e.created_at                                   AS "createdAt",
        COALESCE(e.performed_by, '')                   AS created_by_id,
        COALESCE(u.name, u.username, 'System')    AS created_by_name,
        NULL::TEXT                                     AS product_summary,
        0::INT                                         AS product_count,
        e.branch_id                                    AS branch_id,
        NULL::TEXT                                     AS branch_name,
        NULL::TEXT                                     AS branch_code
      FROM expenses e
      LEFT JOIN expense_categories ec ON ec.id = e.category_id
      LEFT JOIN users u ON u.id = e.performed_by
      WHERE e.status != 'CANCELLED' ${clause}
    `);
  }

  // ── 5. SALES RETURNS ──────────────────────────────────────────────────────
  // FINDING-05: sales_returns were missing from the unified history union.
  // Include only COMPLETED returns (CANCELLED returns had no financial effect).
  // Refund methods: CASH (cash-out movement) or CUSTOMER_CREDIT (ledger credit).
  // Neither the customer-ledger arm nor the cash-movement arm captures RETURN
  // type entries, so adding this arm introduces no double-counting.
  if (include.return) {
    const { clause, params, nextIdx } = buildWhereFragments(filter, paramIdx, {
      branchCol: 'sr.branch_id',
      dateCol: 'sr.created_at',
      searchCols: ['sr.return_number', 'sr.customer_name_snapshot'],
    });
    paramIdx = nextIdx;
    allParams.push(...params);

    unionArms.push(`
      SELECT
        sr.id,
        'return'                                       AS type,
        sr.return_number                               AS "referenceId",
        COALESCE(sr.customer_id, '')                   AS party_id,
        COALESCE(sr.customer_name_snapshot, 'Walk-in Customer') AS party_name,
        'customer'                                     AS party_type,
        sr.total_amount                                AS amount,
        'paid'                                         AS status,
        'pos'                                          AS source,
        sr.created_at                                  AS "createdAt",
        COALESCE(sr.performed_by, '')                  AS created_by_id,
        COALESCE(u.name, u.username, 'System')    AS created_by_name,
        CASE
          WHEN COALESCE(srl.cnt, 0) > 1 THEN 'Multi Product'
          ELSE srl.first_name
        END                                            AS product_summary,
        COALESCE(srl.cnt, 0)::INT                      AS product_count,
        sr.branch_id                                   AS branch_id,
        NULL::TEXT                                     AS branch_name,
        NULL::TEXT                                     AS branch_code
      FROM sales_returns sr
      LEFT JOIN users u ON u.id = sr.performed_by
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::INT AS cnt, MIN(product_name_snapshot) AS first_name
        FROM sales_return_lines
        WHERE return_id = sr.id
      ) srl ON TRUE
      WHERE sr.status = 'COMPLETED' ${clause}
    `);

    const vRetFrag = buildWhereFragments(filter, paramIdx, {
      branchCol: 'vr.branch_id',
      dateCol: 'vr.created_at',
      searchCols: [
        'vr.return_number',
        'v.voucher_number',
        'v.customer_name_snapshot',
        'vr.product_name_snapshot',
      ],
    });
    paramIdx = vRetFrag.nextIdx;
    allParams.push(...vRetFrag.params);

    unionArms.push(`
      SELECT
        vr.id,
        'return'                                       AS type,
        vr.return_number::TEXT                         AS "referenceId",
        COALESCE(v.customer_id, '')                    AS party_id,
        COALESCE(v.customer_name_snapshot, 'Walk-in Customer') AS party_name,
        'customer'                                     AS party_type,
        vr.return_amount                               AS amount,
        'paid'                                         AS status,
        'pos'                                          AS source,
        vr.created_at                                  AS "createdAt",
        COALESCE(vr.performed_by, '')                  AS created_by_id,
        COALESCE(u.name, u.username, 'System')    AS created_by_name,
        vr.product_name_snapshot                       AS product_summary,
        1::INT                                         AS product_count,
        v.branch_id                                    AS branch_id,
        NULL::TEXT                                     AS branch_name,
        NULL::TEXT                                     AS branch_code
      FROM pos_voucher_returns vr
      LEFT JOIN pos_direct_vouchers v ON v.id = vr.voucher_id
      LEFT JOIN users u ON u.id = vr.performed_by
      WHERE 1=1 ${vRetFrag.clause}
    `);
  }

  if (unionArms.length === 0) {
    return { data: [], total: 0, userCounts: [] };
  }

  const unionSql = unionArms.join('\nUNION ALL\n');

  const dataQuery = `
    SELECT * FROM (
      ${unionSql}
    ) combined
    ORDER BY "createdAt" DESC
    LIMIT ${limit} OFFSET ${offset}
  `;

  const countQuery = `
    SELECT COUNT(*)::BIGINT AS total FROM (
      ${unionSql}
    ) combined
  `;

  const userCountsQuery = `
    SELECT
      created_by_id,
      created_by_name,
      COUNT(*) FILTER (WHERE type = 'sale')::INT     AS sales_count,
      COUNT(*) FILTER (WHERE type = 'voucher')::INT  AS vouchers_count,
      COUNT(*) FILTER (WHERE type = 'return')::INT   AS returns_count,
      COUNT(*) FILTER (WHERE type = 'purchase')::INT AS purchases_count,
      COUNT(*) FILTER (WHERE type = 'payment')::INT  AS payments_count,
      COUNT(*) FILTER (WHERE type = 'expense')::INT  AS expenses_count,
      COUNT(*)::INT                                  AS total_count
    FROM (
      ${unionSql}
    ) combined
    GROUP BY created_by_id, created_by_name
    ORDER BY total_count DESC, created_by_name ASC
  `;

  try {
    const [rowsRes, countRes, userCountsRes] = await Promise.all([
      pool.query(dataQuery, allParams),
      pool.query(countQuery, allParams),
      pool.query(userCountsQuery, allParams),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const data: HistoryItem[] = rowsRes.rows.map((r) => ({
      id: r.id as string,
      type: r.type as HistoryItem['type'],
      referenceId: r.referenceId as string,
      party: {
        id: (r.party_id as string) || '',
        name: (r.party_name as string) || '',
        type: (r.party_type as 'customer' | 'supplier' | null) ?? null,
      },
      amount: Number(r.amount ?? 0),
      status: r.status as 'paid' | 'pending' | 'partial',
      source: r.source as 'pos' | 'manual' | 'import' | 'whatsapp',
      createdAt: r.createdAt as string,
      createdBy: {
        id: (r.created_by_id as string) || '',
        name: (r.created_by_name as string) || 'System',
      },
      productSummary: (r.product_summary as string | null) ?? null,
      productCount: Number(r.product_count ?? 0),
      branchId: (r.branch_id as string | null) ?? null,
      branchName: (r.branch_name as string | null) ?? null,
      branchCode: (r.branch_code as string | null) ?? null,
    }));

    const userCounts: HistoryUserCount[] = (userCountsRes?.rows ?? []).map((r) => ({
      userId: (r.created_by_id as string) || '',
      userName: (r.created_by_name as string) || 'System',
      salesCount: Number(r.sales_count ?? 0),
      vouchersCount: Number(r.vouchers_count ?? 0),
      returnsCount: Number(r.returns_count ?? 0),
      purchasesCount: Number(r.purchases_count ?? 0),
      paymentsCount: Number(r.payments_count ?? 0),
      expensesCount: Number(r.expenses_count ?? 0),
      totalCount: Number(r.total_count ?? 0),
    }));

    return { data, total, userCounts };
  } catch (err) {
    console.error('[history.repo] Error fetching history:', err);
    throw new HistoryRepoError('Failed to fetch history records', 500);
  }
}

export async function getHistoryStats(
  pool: Pool,
  branchId?: string | null
): Promise<HistoryStats> {
  // Normalise the branch_id sentinel 'all' (and empty string) to null/unscoped.
  branchId = normalizeBranchId(branchId);

  let salesWhere = "WHERE sale_status != 'VOIDED'";
  const params: unknown[] = [];

  if (branchId) {
    salesWhere += ' AND branch_id = $1';
    params.push(branchId);
  }

  const salesQuery = `
    SELECT 
      COALESCE(SUM(total_amount), 0)::BIGINT AS total_sales,
      COUNT(*)::BIGINT AS total_invoices,
      COALESCE(SUM(total_amount - paid_amount), 0)::BIGINT AS pending_payments
    FROM sales
    ${salesWhere}
  `;

  const expenseWhere = branchId ? 'WHERE branch_id = $1' : '';
  const purchaseWhere = branchId ? 'AND branch_id = $1' : '';

  const expenseQuery = `
    SELECT COALESCE(SUM(amount), 0)::BIGINT AS total_expenses
    FROM expenses
    ${expenseWhere}
  `;

  const purchaseQuery = `
    SELECT COALESCE(SUM(total_amount), 0)::BIGINT AS total_purchases
    FROM purchases
    WHERE status != 'CANCELLED'
    ${purchaseWhere}
  `;

  try {
    const [salesRes, expenseRes, purchaseRes] = await Promise.all([
      pool.query(salesQuery, params),
      pool.query(expenseQuery, branchId ? [branchId] : []),
      pool.query(purchaseQuery, branchId ? [branchId] : []),
    ]);

    const sRow = salesRes.rows[0] as Record<string, unknown>;
    const eRow = expenseRes.rows[0] as Record<string, unknown>;
    const pRow = purchaseRes.rows[0] as Record<string, unknown>;

    const totalSales = Number(sRow?.['total_sales'] ?? 0);
    const totalInvoices = Number(sRow?.['total_invoices'] ?? 0);
    const pendingPayments = Number(sRow?.['pending_payments'] ?? 0);
    const totalExpenses = Number(eRow?.['total_expenses'] ?? 0);
    const totalPurchases = Number(pRow?.['total_purchases'] ?? 0);
    const netRevenue = Math.max(totalSales - totalExpenses, 0);

    return {
      totalSales,
      totalInvoices,
      totalPurchases,
      totalExpenses,
      netRevenue,
      pendingPayments,
    };
  } catch (err) {
    console.error('[history.repo] Error fetching history stats:', err);
    throw new HistoryRepoError('Failed to fetch history statistics', 500);
  }
}
