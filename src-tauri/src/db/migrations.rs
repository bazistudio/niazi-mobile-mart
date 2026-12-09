use chrono::Utc;
use rusqlite::Connection;
use tracing::info;

use crate::db::errors::{DbError, DbResult};

/// Represents an immutable database schema migration
pub struct Migration {
    pub version: i32,
    pub name: &'static str,
    pub up: &'static str,
}

/// Registry of permanent database schema migrations for Niazi Mobile Mart
pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "001_initial_core_schema",
        up: r#"
        -- Schema migrations tracking table
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );

        -- Permanent single organization table (Niazi Mobile Mart ONLY - no SaaS multi-tenancy)
        CREATE TABLE IF NOT EXISTS organizations (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL,
            currency TEXT NOT NULL DEFAULT 'PKR',
            currency_symbol TEXT NOT NULL DEFAULT 'Rs',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Seed fixed canonical organization for Niazi Mobile Mart
        INSERT OR IGNORE INTO organizations (id, name, currency, currency_symbol, created_at, updated_at)
        VALUES ('00000000-0000-0000-0000-000000000001', 'Niazi Mobile Mart', 'PKR', 'Rs', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

        -- Controlled physical retail branches belonging exclusively to Niazi Mobile Mart
        CREATE TABLE IF NOT EXISTS branches (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
            name TEXT NOT NULL,
            code TEXT NOT NULL UNIQUE,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Seed default Main Branch
        INSERT OR IGNORE INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
        VALUES ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', 'Main Branch', 'MAIN', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

        -- Staff users table with UUID v4 primary keys and optional branch assignment
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
            name TEXT NOT NULL,
            username TEXT NOT NULL COLLATE NOCASE,
            login_key_hash TEXT NOT NULL,
            pin_hash TEXT,
            role TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
            pin_locked_until_ms INTEGER,
            failed_login_attempts INTEGER NOT NULL DEFAULT 0,
            login_locked_until_ms INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);
        CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
        CREATE INDEX IF NOT EXISTS idx_users_is_active ON users(is_active);
        CREATE INDEX IF NOT EXISTS idx_users_branch_id ON users(branch_id);

        -- Staff access profiles and operational limits
        CREATE TABLE IF NOT EXISTS user_access_profiles (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            allowed_pages TEXT NOT NULL,
            allowed_actions TEXT NOT NULL,
            max_discount_percent REAL NOT NULL DEFAULT 5.0,
            can_price_override INTEGER NOT NULL DEFAULT 0,
            can_refund INTEGER NOT NULL DEFAULT 0,
            can_void_sale INTEGER NOT NULL DEFAULT 0,
            can_view_profit INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Publicly published rate catalog for Play Store mobile application
        -- STRICT DATA ISOLATION: NEVER stores cost, supplier, stock counts, or margins
        CREATE TABLE IF NOT EXISTS public_rates (
            product_id TEXT PRIMARY KEY CHECK(length(product_id) = 36),
            product_name TEXT NOT NULL,
            category TEXT NOT NULL,
            selling_rate INTEGER NOT NULL CHECK(selling_rate >= 0),
            currency TEXT NOT NULL DEFAULT 'PKR',
            is_public INTEGER NOT NULL DEFAULT 1,
            published_by TEXT REFERENCES users(id),
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_public_rates_is_public ON public_rates(is_public);
        "#,
    },
    Migration {
        version: 2,
        name: "002_product_and_inventory_schema",
        up: r#"
        -- 1. Categories (Catalog Taxonomy)
        CREATE TABLE IF NOT EXISTS categories (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL,
            code TEXT NOT NULL UNIQUE,
            description TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- 2. Brands (Manufacturers / Brands)
        CREATE TABLE IF NOT EXISTS brands (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL,
            code TEXT NOT NULL UNIQUE,
            description TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- 3. Units (Packaging & Stock Units)
        CREATE TABLE IF NOT EXISTS units (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL,
            symbol TEXT,
            conversion_factor INTEGER NOT NULL DEFAULT 1 CHECK(conversion_factor >= 1),
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- 4. Products (Core Retail Catalog Master Data)
        CREATE TABLE IF NOT EXISTS products (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL,
            sku TEXT NOT NULL UNIQUE,
            barcode TEXT UNIQUE,
            category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
            brand_id TEXT REFERENCES brands(id) ON DELETE SET NULL,
            unit_id TEXT REFERENCES units(id) ON DELETE RESTRICT,
            purchase_price INTEGER NOT NULL CHECK(purchase_price >= 0),
            sale_price INTEGER NOT NULL CHECK(sale_price >= 0),
            low_stock_threshold INTEGER NOT NULL DEFAULT 5 CHECK(low_stock_threshold >= 0),
            is_active INTEGER NOT NULL DEFAULT 1,
            description TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_products_category_id ON products(category_id);
        CREATE INDEX IF NOT EXISTS idx_products_brand_id ON products(brand_id);
        CREATE INDEX IF NOT EXISTS idx_products_unit_id ON products(unit_id);
        CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);
        CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode);
        CREATE INDEX IF NOT EXISTS idx_products_is_active ON products(is_active);

        -- 5. Branch Stock State (Per-product stock per controlled branch)
        CREATE TABLE IF NOT EXISTS stock (
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
            quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
            updated_at TEXT NOT NULL,
            PRIMARY KEY (product_id, branch_id)
        );

        CREATE INDEX IF NOT EXISTS idx_stock_branch_id ON stock(branch_id);

        -- 6. Stock Movements (Immutable Historical Inventory Ledger)
        CREATE TABLE IF NOT EXISTS stock_movements (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            movement_type TEXT NOT NULL CHECK(movement_type IN ('IN', 'OUT', 'ADJUSTMENT', 'TRANSFER_IN', 'TRANSFER_OUT')),
            quantity INTEGER NOT NULL CHECK(quantity > 0),
            previous_stock INTEGER NOT NULL CHECK(previous_stock >= 0),
            resulting_stock INTEGER NOT NULL CHECK(resulting_stock >= 0),
            reason TEXT,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            reference_id TEXT,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements(product_id);
        CREATE INDEX IF NOT EXISTS idx_stock_movements_branch ON stock_movements(branch_id);
        CREATE INDEX IF NOT EXISTS idx_stock_movements_created ON stock_movements(created_at);
        "#,
    },
    Migration {
        version: 3,
        name: "003_auth_security_fields",
        up: r#"
        ALTER TABLE users ADD COLUMN recovery_key_hash TEXT;
        ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
        "#,
    },
    Migration {
        version: 4,
        name: "004_sales_and_invoices_schema",
        up: r#"
        -- Atomic sequential counter table for collision-safe invoice numbering
        CREATE TABLE IF NOT EXISTS counters (
            name TEXT PRIMARY KEY,
            value INTEGER NOT NULL DEFAULT 0
        );

        INSERT OR IGNORE INTO counters (name, value) VALUES ('invoice', 0);

        -- Sales / Invoice Header Table
        CREATE TABLE IF NOT EXISTS sales (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            invoice_number TEXT NOT NULL UNIQUE,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            customer_id TEXT,
            customer_name_snapshot TEXT,
            subtotal INTEGER NOT NULL CHECK(subtotal >= 0),
            discount INTEGER NOT NULL DEFAULT 0 CHECK(discount >= 0),
            tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0),
            total_amount INTEGER NOT NULL CHECK(total_amount >= 0),
            paid_amount INTEGER NOT NULL CHECK(paid_amount >= 0),
            change_amount INTEGER NOT NULL DEFAULT 0 CHECK(change_amount >= 0),
            payment_status TEXT NOT NULL CHECK(payment_status IN ('PAID', 'PARTIALLY_PAID', 'UNPAID')),
            sale_status TEXT NOT NULL CHECK(sale_status IN ('COMPLETED', 'VOIDED', 'REFUNDED')),
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            notes TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_invoice_number ON sales(invoice_number);
        CREATE INDEX IF NOT EXISTS idx_sales_branch_id ON sales(branch_id);
        CREATE INDEX IF NOT EXISTS idx_sales_created_at ON sales(created_at);
        CREATE INDEX IF NOT EXISTS idx_sales_sale_status ON sales(sale_status);

        -- Sale Line Items (Immutable Historical Snapshot)
        CREATE TABLE IF NOT EXISTS sale_lines (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
            product_name_snapshot TEXT NOT NULL,
            sku_snapshot TEXT NOT NULL,
            unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
            cost_price_snapshot INTEGER NOT NULL DEFAULT 0 CHECK(cost_price_snapshot >= 0),
            quantity INTEGER NOT NULL CHECK(quantity > 0),
            discount INTEGER NOT NULL DEFAULT 0 CHECK(discount >= 0),
            line_total INTEGER NOT NULL CHECK(line_total >= 0),
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sale_lines_sale_id ON sale_lines(sale_id);
        CREATE INDEX IF NOT EXISTS idx_sale_lines_product_id ON sale_lines(product_id);

        -- Sale Payments (Payment records)
        CREATE TABLE IF NOT EXISTS sale_payments (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
            amount INTEGER NOT NULL CHECK(amount > 0),
            payment_method TEXT NOT NULL CHECK(payment_method IN ('CASH', 'CARD', 'BANK_TRANSFER', 'OTHER')),
            reference_number TEXT,
            notes TEXT,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sale_payments_sale_id ON sale_payments(sale_id);
        "#,
    },
    Migration {
        version: 5,
        name: "005_customers_and_ledger",
        up: r#"
        -- Counters for sequential customer codes and payment receipts
        INSERT OR IGNORE INTO counters (name, value) VALUES ('customer_code', 0);
        INSERT OR IGNORE INTO counters (name, value) VALUES ('payment_receipt', 0);

        -- Customers master table
        CREATE TABLE IF NOT EXISTS customers (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            customer_code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            phone TEXT NOT NULL,
            alternate_phone TEXT,
            email TEXT,
            address TEXT,
            notes TEXT,
            credit_limit INTEGER NOT NULL DEFAULT 0 CHECK(credit_limit >= 0),
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_code ON customers(customer_code);
        CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
        CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_customers_is_active ON customers(is_active);

        -- Customer Ledger Entries (Append-only Auditable Financial Journal)
        CREATE TABLE IF NOT EXISTS customer_ledger_entries (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
            reference_id TEXT,
            reference_number TEXT,
            entry_type TEXT NOT NULL CHECK(entry_type IN ('SALE', 'PAYMENT', 'ADJUSTMENT')),
            debit INTEGER NOT NULL DEFAULT 0 CHECK(debit >= 0),
            credit INTEGER NOT NULL DEFAULT 0 CHECK(credit >= 0),
            balance_after INTEGER NOT NULL CHECK(balance_after >= 0),
            description TEXT NOT NULL,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer_id ON customer_ledger_entries(customer_id);
        CREATE INDEX IF NOT EXISTS idx_customer_ledger_created_at ON customer_ledger_entries(created_at);
        CREATE INDEX IF NOT EXISTS idx_customer_ledger_reference_id ON customer_ledger_entries(reference_id);
        CREATE INDEX IF NOT EXISTS idx_customer_ledger_entry_type ON customer_ledger_entries(entry_type);

        -- Customer index on sales table
        CREATE INDEX IF NOT EXISTS idx_sales_customer_id ON sales(customer_id);
        "#,
    },
    Migration {
        version: 6,
        name: "006_suppliers_purchasing_and_payables",
        up: r#"
        -- Counters for sequential supplier codes, purchases, and supplier payment receipts
        INSERT OR IGNORE INTO counters (name, value) VALUES ('supplier_code', 0);
        INSERT OR IGNORE INTO counters (name, value) VALUES ('purchase_number', 0);
        INSERT OR IGNORE INTO counters (name, value) VALUES ('supplier_payment_receipt', 0);

        -- Suppliers master table
        CREATE TABLE IF NOT EXISTS suppliers (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            supplier_code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            phone TEXT NOT NULL,
            alternate_phone TEXT,
            email TEXT,
            address TEXT,
            notes TEXT,
            credit_limit INTEGER NOT NULL DEFAULT 0 CHECK(credit_limit >= 0),
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_code ON suppliers(supplier_code);
        CREATE INDEX IF NOT EXISTS idx_suppliers_phone ON suppliers(phone);
        CREATE INDEX IF NOT EXISTS idx_suppliers_name ON suppliers(name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_suppliers_is_active ON suppliers(is_active);

        -- Purchases header table
        CREATE TABLE IF NOT EXISTS purchases (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            purchase_number TEXT NOT NULL UNIQUE,
            supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            subtotal INTEGER NOT NULL CHECK(subtotal >= 0),
            discount INTEGER NOT NULL DEFAULT 0 CHECK(discount >= 0),
            total_amount INTEGER NOT NULL CHECK(total_amount >= 0),
            paid_amount INTEGER NOT NULL DEFAULT 0 CHECK(paid_amount >= 0),
            credit_amount INTEGER NOT NULL DEFAULT 0 CHECK(credit_amount >= 0),
            payment_status TEXT NOT NULL CHECK(payment_status IN ('PAID', 'PARTIALLY_PAID', 'UNPAID')),
            status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK(status IN ('COMPLETED', 'CANCELLED')),
            notes TEXT,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_number ON purchases(purchase_number);
        CREATE INDEX IF NOT EXISTS idx_purchases_supplier_id ON purchases(supplier_id);
        CREATE INDEX IF NOT EXISTS idx_purchases_branch_id ON purchases(branch_id);
        CREATE INDEX IF NOT EXISTS idx_purchases_payment_status ON purchases(payment_status);
        CREATE INDEX IF NOT EXISTS idx_purchases_created_at ON purchases(created_at);

        -- Purchase Lines item table
        CREATE TABLE IF NOT EXISTS purchase_lines (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            purchase_id TEXT NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
            product_name_snapshot TEXT NOT NULL,
            sku_snapshot TEXT NOT NULL,
            quantity INTEGER NOT NULL CHECK(quantity > 0),
            unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
            discount INTEGER NOT NULL DEFAULT 0 CHECK(discount >= 0),
            line_total INTEGER NOT NULL CHECK(line_total >= 0),
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_purchase_lines_purchase_id ON purchase_lines(purchase_id);
        CREATE INDEX IF NOT EXISTS idx_purchase_lines_product_id ON purchase_lines(product_id);

        -- Supplier Ledger Entries (Append-only Auditable Financial Journal)
        CREATE TABLE IF NOT EXISTS supplier_ledger_entries (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
            reference_id TEXT,
            reference_number TEXT,
            entry_type TEXT NOT NULL CHECK(entry_type IN ('PURCHASE', 'PAYMENT', 'ADJUSTMENT')),
            debit INTEGER NOT NULL DEFAULT 0 CHECK(debit >= 0),
            credit INTEGER NOT NULL DEFAULT 0 CHECK(credit >= 0),
            balance_after INTEGER NOT NULL CHECK(balance_after >= 0),
            description TEXT NOT NULL,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_supplier_ledger_supplier_id ON supplier_ledger_entries(supplier_id);
        CREATE INDEX IF NOT EXISTS idx_supplier_ledger_created_at ON supplier_ledger_entries(created_at);
        CREATE INDEX IF NOT EXISTS idx_supplier_ledger_reference_id ON supplier_ledger_entries(reference_id);
        CREATE INDEX IF NOT EXISTS idx_supplier_ledger_entry_type ON supplier_ledger_entries(entry_type);
        "#,
    },
    Migration {
        version: 7,
        name: "007_cash_management_and_daily_closing",
        up: r#"
        -- Expense Categories table
        CREATE TABLE IF NOT EXISTS expense_categories (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            description TEXT,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_expense_categories_name ON expense_categories(name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_expense_categories_is_active ON expense_categories(is_active);

        -- Seed standard operational expense categories
        INSERT OR IGNORE INTO expense_categories (id, name, description, is_active, created_at, updated_at) VALUES
            ('e0000001-0000-0000-0000-000000000001', 'Rent', 'Store rent and premises lease', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000002', 'Electricity', 'Electricity bills and power charges', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000003', 'Internet', 'Broadband and mobile data communication', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000004', 'Staff Salary', 'Employee salaries, wages, and bonuses', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000005', 'Transport', 'Logistics, delivery, and travel expenses', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000006', 'Maintenance', 'Shop repairs, equipment and tool upkeep', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000007', 'Office Supplies', 'Packaging, stationery, and store supplies', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('e0000001-0000-0000-0000-000000000008', 'Miscellaneous', 'General sundry and tea/refreshments', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

        -- Atomic sequential counter table for collision-safe expense numbering
        INSERT OR IGNORE INTO counters (name, value) VALUES ('expense_number', 0);

        -- Expenses table
        CREATE TABLE IF NOT EXISTS expenses (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            expense_number TEXT NOT NULL UNIQUE,
            category_id TEXT NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            amount INTEGER NOT NULL CHECK(amount > 0),
            payment_method TEXT NOT NULL,
            description TEXT NOT NULL,
            notes TEXT,
            expense_date TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK(status IN ('COMPLETED', 'CANCELLED')),
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_expense_number ON expenses(expense_number);
        CREATE INDEX IF NOT EXISTS idx_expenses_category_id ON expenses(category_id);
        CREATE INDEX IF NOT EXISTS idx_expenses_branch_id ON expenses(branch_id);
        CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses(status);
        CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date);
        CREATE INDEX IF NOT EXISTS idx_expenses_created_at ON expenses(created_at);

        -- Daily Cash Sessions
        CREATE TABLE IF NOT EXISTS cash_sessions (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            business_date TEXT NOT NULL,
            opening_cash INTEGER NOT NULL DEFAULT 0 CHECK(opening_cash >= 0),
            expected_closing_cash INTEGER,
            actual_closing_cash INTEGER,
            cash_variance INTEGER,
            status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN', 'CLOSED')),
            opened_at TEXT NOT NULL,
            closed_at TEXT,
            opened_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            closed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            notes TEXT
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_session_per_branch ON cash_sessions(branch_id) WHERE status = 'OPEN';
        CREATE INDEX IF NOT EXISTS idx_cash_sessions_branch_id ON cash_sessions(branch_id);
        CREATE INDEX IF NOT EXISTS idx_cash_sessions_business_date ON cash_sessions(business_date);
        CREATE INDEX IF NOT EXISTS idx_cash_sessions_status ON cash_sessions(status);
        CREATE INDEX IF NOT EXISTS idx_cash_sessions_opened_at ON cash_sessions(opened_at);

        -- Append-only Auditable Cash Movements
        CREATE TABLE IF NOT EXISTS cash_movements (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            session_id TEXT REFERENCES cash_sessions(id) ON DELETE SET NULL,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            movement_type TEXT NOT NULL CHECK(movement_type IN ('SALE_PAYMENT', 'CUSTOMER_PAYMENT', 'SUPPLIER_PAYMENT', 'EXPENSE', 'CASH_ADJUSTMENT')),
            direction TEXT NOT NULL CHECK(direction IN ('IN', 'OUT')),
            amount INTEGER NOT NULL CHECK(amount > 0),
            reference_id TEXT,
            reference_number TEXT,
            payment_method TEXT NOT NULL DEFAULT 'CASH',
            description TEXT NOT NULL,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_cash_movements_session_id ON cash_movements(session_id);
        CREATE INDEX IF NOT EXISTS idx_cash_movements_branch_id ON cash_movements(branch_id);
        CREATE INDEX IF NOT EXISTS idx_cash_movements_type ON cash_movements(movement_type);
        CREATE INDEX IF NOT EXISTS idx_cash_movements_direction ON cash_movements(direction);
        CREATE INDEX IF NOT EXISTS idx_cash_movements_created_at ON cash_movements(created_at);
        CREATE INDEX IF NOT EXISTS idx_cash_movements_reference_id ON cash_movements(reference_id);
        "#,
    },
    Migration {
        version: 8,
        name: "008_returns_and_stock_reversal",
        up: r#"
        -- Counters for sequential sales and purchase return numbers
        INSERT OR IGNORE INTO counters (name, value) VALUES ('sales_return_number', 0);
        INSERT OR IGNORE INTO counters (name, value) VALUES ('purchase_return_number', 0);

        -- Sales Returns header table
        CREATE TABLE IF NOT EXISTS sales_returns (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            return_number TEXT NOT NULL UNIQUE,
            sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
            customer_name_snapshot TEXT,
            total_amount INTEGER NOT NULL CHECK(total_amount > 0),
            refund_method TEXT NOT NULL CHECK(refund_method IN ('CASH', 'CUSTOMER_CREDIT')),
            status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK(status IN ('COMPLETED', 'CANCELLED')),
            reason TEXT,
            notes TEXT,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_returns_number ON sales_returns(return_number);
        CREATE INDEX IF NOT EXISTS idx_sales_returns_sale_id ON sales_returns(sale_id);
        CREATE INDEX IF NOT EXISTS idx_sales_returns_branch_id ON sales_returns(branch_id);
        CREATE INDEX IF NOT EXISTS idx_sales_returns_customer_id ON sales_returns(customer_id);
        CREATE INDEX IF NOT EXISTS idx_sales_returns_created_at ON sales_returns(created_at);
        CREATE INDEX IF NOT EXISTS idx_sales_returns_status ON sales_returns(status);

        -- Sales Return Lines table
        CREATE TABLE IF NOT EXISTS sales_return_lines (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            return_id TEXT NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
            sale_line_id TEXT NOT NULL REFERENCES sale_lines(id) ON DELETE RESTRICT,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
            product_name_snapshot TEXT NOT NULL,
            sku_snapshot TEXT NOT NULL,
            unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
            quantity INTEGER NOT NULL CHECK(quantity > 0),
            return_amount INTEGER NOT NULL CHECK(return_amount >= 0),
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sales_return_lines_return_id ON sales_return_lines(return_id);
        CREATE INDEX IF NOT EXISTS idx_sales_return_lines_sale_line_id ON sales_return_lines(sale_line_id);
        CREATE INDEX IF NOT EXISTS idx_sales_return_lines_product_id ON sales_return_lines(product_id);

        -- Purchase Returns header table
        CREATE TABLE IF NOT EXISTS purchase_returns (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            return_number TEXT NOT NULL UNIQUE,
            purchase_id TEXT NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
            supplier_name_snapshot TEXT,
            total_amount INTEGER NOT NULL CHECK(total_amount > 0),
            settlement_method TEXT NOT NULL CHECK(settlement_method IN ('CASH', 'SUPPLIER_CREDIT')),
            status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK(status IN ('COMPLETED', 'CANCELLED')),
            reason TEXT,
            notes TEXT,
            performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_returns_number ON purchase_returns(return_number);
        CREATE INDEX IF NOT EXISTS idx_purchase_returns_purchase_id ON purchase_returns(purchase_id);
        CREATE INDEX IF NOT EXISTS idx_purchase_returns_branch_id ON purchase_returns(branch_id);
        CREATE INDEX IF NOT EXISTS idx_purchase_returns_supplier_id ON purchase_returns(supplier_id);
        CREATE INDEX IF NOT EXISTS idx_purchase_returns_created_at ON purchase_returns(created_at);
        CREATE INDEX IF NOT EXISTS idx_purchase_returns_status ON purchase_returns(status);

        -- Purchase Return Lines table
        CREATE TABLE IF NOT EXISTS purchase_return_lines (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            return_id TEXT NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
            purchase_line_id TEXT NOT NULL REFERENCES purchase_lines(id) ON DELETE RESTRICT,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
            product_name_snapshot TEXT NOT NULL,
            sku_snapshot TEXT NOT NULL,
            unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
            quantity INTEGER NOT NULL CHECK(quantity > 0),
            return_amount INTEGER NOT NULL CHECK(return_amount >= 0),
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_return_id ON purchase_return_lines(return_id);
        CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_purchase_line_id ON purchase_return_lines(purchase_line_id);
        CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_product_id ON purchase_return_lines(product_id);
        "#,
    },
    Migration {
        version: 9,
        name: "009_product_average_cost",
        up: r#"
        -- Add average_cost column to products table with default 0 and non-negative check
        ALTER TABLE products ADD COLUMN average_cost INTEGER NOT NULL DEFAULT 0 CHECK(average_cost >= 0);

        -- Initialize existing products: set average_cost = purchase_price if available and average_cost is 0
        UPDATE products SET average_cost = purchase_price WHERE average_cost = 0;
        "#,
    },
    Migration {
        version: 10,
        name: "010_profitability_and_cogs",
        up: r#"
        -- 1. Performance Indexes for Profitability and COGS Analytics
        CREATE INDEX IF NOT EXISTS idx_sales_status_created ON sales(sale_status, created_at);
        CREATE INDEX IF NOT EXISTS idx_sales_returns_status_created ON sales_returns(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_sale_lines_product_cost ON sale_lines(product_id, cost_price_snapshot);
        CREATE INDEX IF NOT EXISTS idx_sales_return_lines_sale_line ON sales_return_lines(sale_line_id);

        -- 2. Historical Backfill Safety Rule:
        -- Backfill legacy sale lines where cost_price_snapshot = 0.
        -- We reconstruct cost using the product's average_cost if established (> 0),
        -- falling back to purchase_price.
        -- Never modifies any non-zero snapshots, and only executes for unpopulated legacy rows.
        UPDATE sale_lines
        SET cost_price_snapshot = (
            SELECT CASE
                WHEN p.average_cost > 0 THEN p.average_cost
                WHEN p.purchase_price > 0 THEN p.purchase_price
                ELSE 0
            END
            FROM products p
            WHERE p.id = sale_lines.product_id
        )
        WHERE cost_price_snapshot = 0;
        "#,
    },
    Migration {
        version: 11,
        name: "011_add_organization_is_initialized",
        up: r#"
        ALTER TABLE organizations ADD COLUMN is_initialized INTEGER NOT NULL DEFAULT 0;

        -- Mark initialized if active admins already exist
        UPDATE organizations
        SET is_initialized = 1
        WHERE (SELECT COUNT(*) FROM users WHERE role = 'ADMIN' AND is_active = 1) > 0;
        "#,
    },
    Migration {
        version: 12,
        name: "012_add_terminals_and_offline_sync_queue",
        up: r#"
        CREATE TABLE IF NOT EXISTS terminals (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
            branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
            device_name TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            is_offline_terminal INTEGER NOT NULL DEFAULT 0,
            registered_centrally INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_seen_at TEXT
        );

        CREATE TABLE IF NOT EXISTS offline_sync_queue (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            client_event_id TEXT NOT NULL UNIQUE CHECK(length(client_event_id) = 36),
            terminal_id TEXT NOT NULL REFERENCES terminals(id) ON DELETE CASCADE,
            organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            event_type TEXT NOT NULL,
            payload TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING',
            attempt_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            last_attempt_at TEXT,
            server_event_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sync_queue_status ON offline_sync_queue(status);
        CREATE INDEX IF NOT EXISTS idx_sync_queue_terminal ON offline_sync_queue(terminal_id);
        "#,
    },
    Migration {
        version: 13,
        name: "013_add_sync_cursors",
        up: r#"
        CREATE TABLE IF NOT EXISTS sync_cursors (
            stream_name TEXT NOT NULL,
            organization_id TEXT NOT NULL,
            last_applied_sequence INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (stream_name, organization_id)
        );
        "#,
    },
    Migration {
        version: 14,
        name: "014_master_data_foundation",
        up: r#"
        -- 1. Companies Master Table
        CREATE TABLE IF NOT EXISTS companies (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL UNIQUE,
            code TEXT NOT NULL UNIQUE,
            description TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- 2. Qualities Master Table
        CREATE TABLE IF NOT EXISTS qualities (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL UNIQUE,
            code TEXT NOT NULL UNIQUE,
            description TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- 3. Colors Master Table
        CREATE TABLE IF NOT EXISTS colors (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            name TEXT NOT NULL UNIQUE,
            code TEXT NOT NULL UNIQUE,
            description TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Seed canonical Companies
        INSERT OR IGNORE INTO companies (id, name, code, description, is_active, created_at, updated_at) VALUES
            ('00000000-0000-0000-0000-000000000101', 'Official Importer', 'CMP-OFFICIAL', 'Official Authorized Importer', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000102', 'China Direct', 'CMP-CHINA', 'Direct Sourcing from China', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000103', 'Local Wholesale', 'CMP-LOCAL', 'Local Wholesale Market', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000104', 'Niazi Trading', 'CMP-NIAZI', 'Niazi Internal Direct Sourcing', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

        -- Seed canonical Qualities
        INSERT OR IGNORE INTO qualities (id, name, code, description, is_active, created_at, updated_at) VALUES
            ('00000000-0000-0000-0000-000000000201', 'Original / 100% Genuine', 'QLT-ORIGINAL', '100% Original Genuine Product', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000202', 'A+ Master Copy', 'QLT-MASTER-COPY', 'A+ Grade Master Replica', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000203', 'High Copy', 'QLT-HIGH-COPY', 'High Quality Market Copy', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000204', 'Standard Market Quality', 'QLT-STANDARD', 'Standard Commercial Grade', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000205', 'Refurbished / Used', 'QLT-REFURBISHED', 'Refurbished or Used Grade', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

        -- Seed canonical Colors
        INSERT OR IGNORE INTO colors (id, name, code, description, is_active, created_at, updated_at) VALUES
            ('00000000-0000-0000-0000-000000000301', 'Black', 'CLR-BLACK', 'Black Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000302', 'White', 'CLR-WHITE', 'White Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000303', 'Blue', 'CLR-BLUE', 'Blue Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000304', 'Gold', 'CLR-GOLD', 'Gold Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000305', 'Silver', 'CLR-SILVER', 'Silver Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000306', 'Green', 'CLR-GREEN', 'Green Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000307', 'Red', 'CLR-RED', 'Red Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
            ('00000000-0000-0000-0000-000000000308', 'Purple', 'CLR-PURPLE', 'Purple Color Variant', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        "#,
    },
    Migration {
        version: 15,
        name: "015_product_identity_and_normalization",
        up: r#"
        ALTER TABLE products ADD COLUMN normalized_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE products ADD COLUMN company_id TEXT REFERENCES companies(id);
        ALTER TABLE products ADD COLUMN quality_id TEXT REFERENCES qualities(id);
        ALTER TABLE products ADD COLUMN color_id TEXT REFERENCES colors(id);
        "#,
    },
    Migration {
        version: 16,
        name: "016_local_auth_snapshot",
        up: r#"
        CREATE TABLE IF NOT EXISTS local_auth_snapshot (
            user_id TEXT PRIMARY KEY,
            username TEXT NOT NULL COLLATE NOCASE,
            organization_id TEXT NOT NULL,
            branch_id TEXT,
            role TEXT NOT NULL,
            credential_hash TEXT NOT NULL,
            access_profile_json TEXT NOT NULL DEFAULT '{}',
            credential_version INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            synced_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_auth_snapshot_username ON local_auth_snapshot(username);
        CREATE INDEX IF NOT EXISTS idx_auth_snapshot_status ON local_auth_snapshot(status);
        "#,
    },
    Migration {
        version: 17,
        name: "017_multi_payment",
        up: r#"
        CREATE TABLE new_sale_payments (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
            amount INTEGER NOT NULL CHECK(amount > 0),
            payment_method TEXT NOT NULL CHECK(payment_method IN ('CASH', 'CARD', 'BANK_TRANSFER', 'EASYPAISA', 'JAZZCASH', 'OTHER')),
            reference_number TEXT,
            notes TEXT,
            created_at TEXT NOT NULL
        );

        INSERT INTO new_sale_payments (id, sale_id, amount, payment_method, reference_number, notes, created_at)
        SELECT id, sale_id, amount, payment_method, reference_number, notes, created_at FROM sale_payments;

        DROP TABLE sale_payments;

        ALTER TABLE new_sale_payments RENAME TO sale_payments;

        CREATE INDEX IF NOT EXISTS idx_sale_payments_sale_id ON sale_payments(sale_id);
        "#,
    },
    // ── Phase 1.1: canonical Party identity ──────────────────────────────────
    // Additive only. Each ALTER TABLE lives in its own migration because the
    // runner tolerates "duplicate column name" by skipping the REST of a batch;
    // one statement per migration keeps that tolerance safe.
    Migration {
        version: 18,
        name: "018_parties_table",
        up: r#"
        CREATE TABLE IF NOT EXISTS parties (
            id TEXT PRIMARY KEY CHECK(length(id) = 36),
            display_name TEXT NOT NULL CHECK(length(trim(display_name)) > 0),
            company_name TEXT,
            phone TEXT NOT NULL DEFAULT '',
            alternate_phone TEXT,
            email TEXT,
            address TEXT,
            notes TEXT,
            is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_parties_phone ON parties(phone);
        CREATE INDEX IF NOT EXISTS idx_parties_display_name ON parties(display_name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_parties_is_active ON parties(is_active);
        "#,
    },
    Migration {
        version: 19,
        name: "019_customers_party_id",
        up: r#"
        ALTER TABLE customers ADD COLUMN party_id TEXT REFERENCES parties(id) ON DELETE RESTRICT;
        "#,
    },
    Migration {
        version: 20,
        name: "020_suppliers_party_id",
        up: r#"
        ALTER TABLE suppliers ADD COLUMN party_id TEXT REFERENCES parties(id) ON DELETE RESTRICT;
        "#,
    },
    Migration {
        version: 21,
        name: "021_parties_backfill",
        up: r#"
        CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_party_id ON customers(party_id) WHERE party_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_party_id ON suppliers(party_id) WHERE party_id IS NOT NULL;

        -- Deterministic backfill (identical rule to PostgreSQL 007): party.id = role.id.
        -- Backfilled parties use the sentinel updated_at '1970-01-01T00:00:00+00:00'
        -- so any real later edit wins the updated_at guard.
        INSERT OR IGNORE INTO parties (id, display_name, company_name, phone, alternate_phone, email, address, notes, is_active, created_at, updated_at)
        SELECT c.id, COALESCE(NULLIF(trim(c.name), ''), c.customer_code), NULL, c.phone, c.alternate_phone, c.email, c.address, c.notes, c.is_active,
               c.created_at, '1970-01-01T00:00:00+00:00'
        FROM customers c
        WHERE c.party_id IS NULL;

        UPDATE customers
        SET party_id = id
        WHERE party_id IS NULL
          AND EXISTS (SELECT 1 FROM parties p WHERE p.id = customers.id)
          AND NOT EXISTS (SELECT 1 FROM customers o WHERE o.party_id = customers.id);

        -- A supplier whose UUID equals a customer UUID is left unlinked (never merged silently).
        INSERT OR IGNORE INTO parties (id, display_name, company_name, phone, alternate_phone, email, address, notes, is_active, created_at, updated_at)
        SELECT s.id, COALESCE(NULLIF(trim(s.name), ''), s.supplier_code), NULL, s.phone, s.alternate_phone, s.email, s.address, s.notes, s.is_active,
               s.created_at, '1970-01-01T00:00:00+00:00'
        FROM suppliers s
        WHERE s.party_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = s.id);

        UPDATE suppliers
        SET party_id = id
        WHERE party_id IS NULL
          AND EXISTS (SELECT 1 FROM parties p WHERE p.id = suppliers.id)
          AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = suppliers.id)
          AND NOT EXISTS (SELECT 1 FROM suppliers o WHERE o.party_id = suppliers.id);
        "#,
    },
    Migration {
        version: 22,
        name: "022_fix_public_rates_fk",
        up: r#"
        -- SQLite cannot ALTER a foreign key constraint directly.
        -- Recreate public_rates with ON DELETE SET NULL on published_by.
        -- Preserves all columns, data, indexes, and constraints.
        CREATE TABLE public_rates_new (
            product_id TEXT PRIMARY KEY CHECK(length(product_id) = 36),
            product_name TEXT NOT NULL,
            category TEXT NOT NULL,
            selling_rate INTEGER NOT NULL CHECK(selling_rate >= 0),
            currency TEXT NOT NULL DEFAULT 'PKR',
            is_public INTEGER NOT NULL DEFAULT 1,
            published_by TEXT REFERENCES users(id) ON DELETE SET NULL,
            updated_at TEXT NOT NULL
        );
        INSERT INTO public_rates_new SELECT product_id, product_name, category, selling_rate, currency, is_public, published_by, updated_at FROM public_rates;
        DROP TABLE public_rates;
        ALTER TABLE public_rates_new RENAME TO public_rates;
        CREATE INDEX IF NOT EXISTS idx_public_rates_is_public ON public_rates(is_public);
        "#,
    },
    Migration {
        version: 23,
        name: "023_opening_stock_and_user_counters",
        up: r#"
        CREATE TABLE IF NOT EXISTS opening_stock_entries (
            id TEXT PRIMARY KEY,
            organization_id TEXT NOT NULL,
            branch_id TEXT NOT NULL,
            product_id TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            unit_cost INTEGER NOT NULL DEFAULT 0,
            reference_number TEXT,
            performed_by TEXT,
            notes TEXT,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS user_invoice_counters (
            branch_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            period_yyyymm TEXT NOT NULL,
            next_value INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (branch_id, user_id, period_yyyymm)
        );
        "#,
    },
    Migration {
        version: 24,
        name: "024_product_compatible_models",
        up: r#"
        CREATE TABLE IF NOT EXISTS product_compatible_models (
            id TEXT PRIMARY KEY,
            product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            model_name TEXT NOT NULL,
            normalized_model TEXT NOT NULL,
            brand_id TEXT REFERENCES brands(id) ON DELETE SET NULL,
            notes TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_compatible_models_product ON product_compatible_models(product_id);
        CREATE INDEX IF NOT EXISTS idx_compatible_models_normalized ON product_compatible_models(normalized_model);
        "#,
    },
    Migration {
        version: 25,
        name: "025_offline_pos_storage_foundation",
        up: r#"
        -- Gate 6C: Dormant local offline POS storage foundation (online-first remains authoritative)
        CREATE TABLE IF NOT EXISTS local_installation_metadata (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            installation_id TEXT NOT NULL CHECK (length(installation_id) = 36),
            organization_id TEXT NOT NULL CHECK (length(organization_id) = 36) REFERENCES organizations(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL CHECK (length(branch_id) = 36) REFERENCES branches(id) ON DELETE RESTRICT,
            device_id TEXT CHECK (device_id IS NULL OR length(device_id) = 36),
            device_label TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS offline_pos_outbox (
            local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE CHECK (length(event_id) = 36),
            idempotency_key TEXT NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) > 0),
            payload_fingerprint TEXT NOT NULL CHECK (length(payload_fingerprint) = 64),
            organization_id TEXT NOT NULL CHECK (length(organization_id) = 36) REFERENCES organizations(id) ON DELETE RESTRICT,
            branch_id TEXT NOT NULL CHECK (length(branch_id) = 36) REFERENCES branches(id) ON DELETE RESTRICT,
            device_id TEXT CHECK (device_id IS NULL OR length(device_id) = 36),
            user_id TEXT NOT NULL CHECK (length(user_id) = 36) REFERENCES users(id) ON DELETE RESTRICT,
            event_type TEXT NOT NULL CHECK (length(trim(event_type)) > 0),
            payload_json TEXT NOT NULL,
            sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'SYNCED', 'FAILED', 'CONFLICT')),
            retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
            last_error TEXT,
            local_created_at TEXT NOT NULL,
            synced_at TEXT,
            CHECK (
                (sync_status = 'SYNCED' AND synced_at IS NOT NULL)
                OR (sync_status <> 'SYNCED' AND synced_at IS NULL)
            )
        );

        CREATE INDEX IF NOT EXISTS idx_offline_outbox_status_seq
            ON offline_pos_outbox (sync_status, local_seq ASC);
        CREATE INDEX IF NOT EXISTS idx_offline_outbox_org_branch
            ON offline_pos_outbox (organization_id, branch_id);

        CREATE TRIGGER IF NOT EXISTS trg_offline_pos_outbox_synced_immutable
        BEFORE UPDATE ON offline_pos_outbox
        FOR EACH ROW
        WHEN OLD.sync_status = 'SYNCED'
        BEGIN
            SELECT RAISE(ABORT, 'SYNCED offline outbox events are immutable');
        END;
        "#,
    },
];

/// Migration engine that executes pending migrations deterministically in a transaction
pub struct MigrationRunner;

impl MigrationRunner {
    /// Executes all unapplied migrations against the given SQLite connection
    pub fn run(conn: &mut Connection) -> DbResult<usize> {
        // Ensure schema_migrations exists first
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )?;

        // Query applied versions and drop statement before running transactions
        let applied_versions: Vec<i32> = {
            let mut stmt = conn.prepare("SELECT version FROM schema_migrations ORDER BY version ASC")?;
            let versions = stmt
                .query_map([], |row| row.get(0))?
                .filter_map(|r| r.ok())
                .collect();
            versions
        };

        let mut applied_count = 0;

        for migration in MIGRATIONS {
            if !applied_versions.contains(&migration.version) {
                info!(
                    "Applying migration {} - {}",
                    migration.version, migration.name
                );

                let tx = conn.transaction()?;

                // Execute migration batch
                if let Err(e) = tx.execute_batch(migration.up) {
                    let err_str = e.to_string();
                    if err_str.contains("duplicate column name") {
                        info!(
                            "Column already exists, proceeding with migration {} ({})",
                            migration.version, migration.name
                        );
                    } else {
                        return Err(DbError::MigrationError(format!(
                            "Failed migration {} ({}): {e}",
                            migration.version, migration.name
                        )));
                    }
                }

                if migration.version == 15 {
                    // 1. Backfill normalized_name for all existing products using canonical normalize_product_name
                    let mut stmt = tx.prepare("SELECT id, name FROM products")?;
                    let rows: Vec<(String, String)> = stmt
                        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                        .filter_map(|r| r.ok())
                        .collect();
                    drop(stmt);

                    for (id, name) in &rows {
                        let norm = crate::domain::product::normalize_product_name(name);
                        tx.execute(
                            "UPDATE products SET normalized_name = ?1 WHERE id = ?2",
                            rusqlite::params![norm, id],
                        )?;
                    }

                    // 2. HARD GATE - PRODUCT COLLISION PREFLIGHT
                    // Identity key: category_id + normalized_name + COALESCE(brand_id, NIL) + COALESCE(unit_id, NIL) + COALESCE(quality_id, NIL) + COALESCE(color_id, NIL)
                    let mut check_stmt = tx.prepare(
                        "SELECT id, name, normalized_name, category_id,
                                COALESCE(brand_id, '00000000-0000-0000-0000-000000000000') as b_id,
                                COALESCE(unit_id, '00000000-0000-0000-0000-000000000000') as u_id,
                                COALESCE(quality_id, '00000000-0000-0000-0000-000000000000') as q_id,
                                COALESCE(color_id, '00000000-0000-0000-0000-000000000000') as c_id
                         FROM products"
                    )?;

                    use std::collections::HashMap;
                    struct ProdRecord {
                        id: String,
                        name: String,
                        normalized_name: String,
                        category_id: String,
                        brand_id: String,
                        unit_id: String,
                        quality_id: String,
                        color_id: String,
                    }

                    let mut map: HashMap<String, Vec<ProdRecord>> = HashMap::new();
                    let prod_iter = check_stmt.query_map([], |row| {
                        Ok(ProdRecord {
                            id: row.get(0)?,
                            name: row.get(1)?,
                            normalized_name: row.get(2)?,
                            category_id: row.get(3)?,
                            brand_id: row.get(4)?,
                            unit_id: row.get(5)?,
                            quality_id: row.get(6)?,
                            color_id: row.get(7)?,
                        })
                    })?;

                    for p_res in prod_iter {
                        let p = p_res?;
                        let key = format!("{}:{}:{}:{}:{}:{}", p.category_id, p.normalized_name, p.brand_id, p.unit_id, p.quality_id, p.color_id);
                        map.entry(key).or_default().push(p);
                    }
                    drop(check_stmt);

                    let collisions: Vec<(&String, &Vec<ProdRecord>)> = map.iter().filter(|(_, list)| list.len() > 1).collect();

                    if !collisions.is_empty() {
                        let mut report = format!("HARD STOP: Collision preflight discovered {} duplicate product identity groups!\n", collisions.len());
                        for (group_idx, (key, list)) in collisions.iter().enumerate() {
                            report.push_str(&format!("\nGroup #{}: key='{}', count={}\n", group_idx + 1, key, list.len()));
                            for prod in *list {
                                report.push_str(&format!(
                                    "  - ID: {}, Name: '{}', Normalized: '{}', Category: {}, Brand: {}, Unit: {}, Quality: {}, Color: {}\n",
                                    prod.id, prod.name, prod.normalized_name, prod.category_id, prod.brand_id, prod.unit_id, prod.quality_id, prod.color_id
                                ));
                            }
                        }
                        tracing::error!("{}", report);
                        return Err(DbError::MigrationError(report));
                    }

                    // 3. ZERO collisions confirmed: create UNIQUE index
                    tx.execute_batch(
                        "CREATE UNIQUE INDEX IF NOT EXISTS idx_products_composite_identity ON products (
                            category_id,
                            normalized_name,
                            COALESCE(brand_id, '00000000-0000-0000-0000-000000000000'),
                            COALESCE(unit_id, '00000000-0000-0000-0000-000000000000'),
                            COALESCE(quality_id, '00000000-0000-0000-0000-000000000000'),
                            COALESCE(color_id, '00000000-0000-0000-0000-000000000000')
                        );"
                    )?;
                }

                // Record applied migration
                let now = Utc::now().to_rfc3339();
                tx.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                    rusqlite::params![migration.version, migration.name, now],
                )?;

                tx.commit()?;
                applied_count += 1;
            }
        }

        if applied_count > 0 {
            info!("Successfully executed {applied_count} database migrations");
        }

        Ok(applied_count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    #[test]
    fn test_migration_execution_and_idempotency() {
        let mut conn = Connection::open_in_memory().unwrap();
        // Enable foreign keys
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        // 1. First run applies all migrations in MIGRATIONS
        let count = MigrationRunner::run(&mut conn).unwrap();
        assert_eq!(count, MIGRATIONS.len());

        // Verify permanent tables exist (29 base tables + 3 Phase 1 master tables + 1 auth snapshot = 33 tables)
        let tables_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN (
                    'organizations', 'branches', 'users', 'user_access_profiles', 'public_rates',
                    'categories', 'brands', 'units', 'products', 'stock', 'stock_movements',
                    'counters', 'sales', 'sale_lines', 'sale_payments',
                    'customers', 'customer_ledger_entries',
                    'suppliers', 'purchases', 'purchase_lines', 'supplier_ledger_entries',
                    'expense_categories', 'expenses', 'cash_sessions', 'cash_movements',
                    'sales_returns', 'sales_return_lines', 'purchase_returns', 'purchase_return_lines',
                    'companies', 'qualities', 'colors', 'local_auth_snapshot'
                )",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables_count, 33);

        // Verify users table has recovery_key_hash and must_change_password
        let user_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(users)").unwrap();
            stmt.query_map([], |row| row.get(1))
                .unwrap()
                .filter_map(|r| r.ok())
                .collect()
        };
        assert!(user_cols.contains(&"recovery_key_hash".to_string()));
        assert!(user_cols.contains(&"must_change_password".to_string()));

        // Verify Niazi Mobile Mart organization is locked in
        let org_name: String = conn
            .query_row(
                "SELECT name FROM organizations WHERE id='00000000-0000-0000-0000-000000000001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(org_name, "Niazi Mobile Mart");

        let org_currency: String = conn
            .query_row(
                "SELECT currency FROM organizations WHERE id='00000000-0000-0000-0000-000000000001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(org_currency, "PKR");

        let org_symbol: String = conn
            .query_row(
                "SELECT currency_symbol FROM organizations WHERE id='00000000-0000-0000-0000-000000000001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(org_symbol, "Rs");

        // Verify minor_unit column does NOT exist in organizations
        let has_minor_unit: bool = {
            let mut stmt = conn.prepare("PRAGMA table_info(organizations)").unwrap();
            let cols = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .filter_map(|r| r.ok())
                .collect::<Vec<_>>();
            cols.contains(&"minor_unit".to_string())
        };
        assert!(!has_minor_unit, "minor_unit column must NOT exist in organizations table");

        // Verify default Main branch exists
        let branch_name: String = conn
            .query_row(
                "SELECT name FROM branches WHERE code='MAIN'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(branch_name, "Main Branch");

        // Verify public_rates stores integer PKR rupees (1 stored integer = 1 PKR)
        conn.execute(
            "INSERT INTO public_rates (product_id, product_name, category, selling_rate, currency, is_public, updated_at)
             VALUES ('11111111-1111-1111-1111-111111111111', 'Samsung S24 Ultra', 'Smartphones', 380000, 'PKR', 1, '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let stored_rate: i64 = conn.query_row(
            "SELECT selling_rate FROM public_rates WHERE product_id='11111111-1111-1111-1111-111111111111'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(stored_rate, 380000, "1 stored integer = 1 PKR rupee (380000 == Rs 380,000)");

        // Verify Phase 7 Product Catalog & Inventory tables work with constraints
        conn.execute(
            "INSERT INTO categories (id, name, code, description, is_active, created_at, updated_at)
             VALUES ('22222222-2222-2222-2222-222222222222', 'Smartphones', 'CAT-SMARTPHONE', 'Mobile Phones', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO brands (id, name, code, description, is_active, created_at, updated_at)
             VALUES ('33333333-3333-3333-3333-333333333333', 'Samsung', 'BRD-SAMSUNG', 'Samsung Electronics', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO units (id, name, symbol, conversion_factor, is_active, created_at, updated_at)
             VALUES ('44444444-4444-4444-4444-444444444444', 'Piece', 'pcs', 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO products (id, name, sku, barcode, category_id, brand_id, unit_id, purchase_price, sale_price, low_stock_threshold, is_active, description, created_at, updated_at)
             VALUES ('55555555-5555-5555-5555-555555555555', 'Samsung Galaxy S24 Ultra', 'SKU-S24-ULTRA', '8806091234567',
                     '22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333', '44444444-4444-4444-4444-444444444444',
                     320000, 380000, 5, 1, 'Flagship Smartphone', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // Verify Branch Stock row
        conn.execute(
            "INSERT INTO stock (product_id, branch_id, quantity, updated_at)
             VALUES ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000002', 10, '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // Verify Stock Movement record
        conn.execute(
            "INSERT INTO stock_movements (id, product_id, branch_id, movement_type, quantity, previous_stock, resulting_stock, reason, performed_by, reference_id, created_at)
             VALUES ('66666666-6666-6666-6666-666666666666', '55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000002',
                     'IN', 10, 0, 10, 'Opening Stock', NULL, 'OPENING', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // 2. Second run is idempotent (0 applied)
        let second_run = MigrationRunner::run(&mut conn).unwrap();
        assert_eq!(second_run, 0);
    }

    #[test]
    fn test_migration_004_sales_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        MigrationRunner::run(&mut conn).unwrap();

        // 1. Verify counters table exists and has initial 'invoice' row
        let counter_val: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'invoice'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(counter_val, 0);

        // 2. Verify sales table columns
        let sales_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(sales)").unwrap();
            stmt.query_map([], |row| row.get(1))
                .unwrap()
                .filter_map(|r| r.ok())
                .collect()
        };
        assert!(sales_cols.contains(&"invoice_number".to_string()));
        assert!(sales_cols.contains(&"branch_id".to_string()));
        assert!(sales_cols.contains(&"subtotal".to_string()));
        assert!(sales_cols.contains(&"total_amount".to_string()));
        assert!(sales_cols.contains(&"paid_amount".to_string()));
        assert!(sales_cols.contains(&"payment_status".to_string()));
        assert!(sales_cols.contains(&"sale_status".to_string()));

        // 3. Verify unique constraint on invoice_number
        conn.execute(
            "INSERT INTO sales (id, invoice_number, branch_id, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, created_at, updated_at)
             VALUES ('11111111-1111-1111-1111-111111111111', 'INV-000001', '00000000-0000-0000-0000-000000000002', 1000, 0, 0, 1000, 1000, 0, 'PAID', 'COMPLETED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // Inserting duplicate invoice_number must fail
        let dup_res = conn.execute(
            "INSERT INTO sales (id, invoice_number, branch_id, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, created_at, updated_at)
             VALUES ('22222222-2222-2222-2222-222222222222', 'INV-000001', '00000000-0000-0000-0000-000000000002', 1000, 0, 0, 1000, 1000, 0, 'PAID', 'COMPLETED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        );
        assert!(dup_res.is_err(), "Duplicate invoice_number must be rejected by UNIQUE constraint");

        // 4. Verify sale_lines table & foreign key with valid 36-char UUIDs
        conn.execute(
            "INSERT INTO categories (id, name, code, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000010', 'Cat', 'CAT1', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO units (id, name, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000020', 'Piece', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO products (id, name, sku, category_id, unit_id, purchase_price, sale_price, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000030', 'Item 1', 'SKU-1', '00000000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000020', 500, 1000, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, unit_price, cost_price_snapshot, quantity, discount, line_total, created_at)
             VALUES ('00000000-0000-0000-0000-000000000040', '11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000030', 'Item 1', 'SKU-1', 1000, 500, 1, 0, 1000, '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // 5. Verify sale_payments table & foreign key with valid 36-char UUIDs
        conn.execute(
            "INSERT INTO sale_payments (id, sale_id, amount, payment_method, created_at)
             VALUES ('00000000-0000-0000-0000-000000000050', '11111111-1111-1111-1111-111111111111', 1000, 'CASH', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();
    }

    #[test]
    fn test_migration_005_customers_and_ledger() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        MigrationRunner::run(&mut conn).unwrap();

        // 1. Verify counters for customer_code and payment_receipt
        let cus_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'customer_code'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(cus_counter, 0);

        let rec_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'payment_receipt'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rec_counter, 0);

        // 2. Verify customers table insert & constraints
        conn.execute(
            "INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
             VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'CUS-000001', 'Ali Khan', '03001234567', 50000, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // Unique constraint on customer_code
        let dup_code = conn.execute(
            "INSERT INTO customers (id, customer_code, name, phone, credit_limit, is_active, created_at, updated_at)
             VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'CUS-000001', 'Bilal', '03009876543', 0, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        );
        assert!(dup_code.is_err(), "Duplicate customer_code must fail");

        // 3. Verify customer_ledger_entries insert & foreign key
        conn.execute(
            "INSERT INTO customer_ledger_entries (id, customer_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, created_at)
             VALUES ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'INV-000001', 'SALE', 10000, 0, 10000, 'Credit Sale INV-000001', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // Verify balance query SUM(debit) - SUM(credit)
        let balance: i64 = conn.query_row(
            "SELECT COALESCE(SUM(debit) - SUM(credit), 0) FROM customer_ledger_entries WHERE customer_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(balance, 10000);
    }

    #[test]
    fn test_migration_006_suppliers_and_purchases() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        MigrationRunner::run(&mut conn).unwrap();

        // 1. Verify counters for supplier_code, purchase_number, supplier_payment_receipt
        let sup_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'supplier_code'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sup_counter, 0);

        let pur_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'purchase_number'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pur_counter, 0);

        let pay_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'supplier_payment_receipt'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pay_counter, 0);

        // 2. Verify suppliers table insert & unique constraint
        conn.execute(
            "INSERT INTO suppliers (id, supplier_code, name, phone, credit_limit, is_active, created_at, updated_at)
             VALUES ('11111111-2222-3333-4444-555555555555', 'SUP-000001', 'Samsung Wholesaler', '03111234567', 100000, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let dup_code = conn.execute(
            "INSERT INTO suppliers (id, supplier_code, name, phone, credit_limit, is_active, created_at, updated_at)
             VALUES ('22222222-3333-4444-5555-666666666666', 'SUP-000001', 'Another Supplier', '03221234567', 0, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        );
        assert!(dup_code.is_err(), "Duplicate supplier_code must fail");

        // 3. Verify purchases table insert & foreign keys
        conn.execute(
            "INSERT INTO purchases (id, purchase_number, supplier_id, branch_id, subtotal, discount, total_amount, paid_amount, credit_amount, payment_status, status, created_at, updated_at)
             VALUES ('33333333-4444-5555-6666-777777777777', 'PUR-000001', '11111111-2222-3333-4444-555555555555', '00000000-0000-0000-0000-000000000002', 50000, 0, 50000, 20000, 30000, 'PARTIALLY_PAID', 'COMPLETED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // 4. Verify supplier_ledger_entries insert & balance
        conn.execute(
            "INSERT INTO supplier_ledger_entries (id, supplier_id, reference_id, reference_number, entry_type, debit, credit, balance_after, description, created_at)
             VALUES ('44444444-5555-6666-7777-888888888888', '11111111-2222-3333-4444-555555555555', '33333333-4444-5555-6666-777777777777', 'PUR-000001', 'PURCHASE', 30000, 0, 30000, 'Credit Purchase PUR-000001', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let payable_balance: i64 = conn.query_row(
            "SELECT COALESCE(SUM(debit) - SUM(credit), 0) FROM supplier_ledger_entries WHERE supplier_id = '11111111-2222-3333-4444-555555555555'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(payable_balance, 30000);
    }

    #[test]
    fn test_migration_007_cash_management_and_expenses() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        MigrationRunner::run(&mut conn).unwrap();

        // 1. Verify expense_number counter initialized
        let exp_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'expense_number'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(exp_counter, 0);

        // 2. Verify seeded default expense categories (8 categories)
        let cat_count: i64 = conn
            .query_row("SELECT count(*) FROM expense_categories WHERE is_active = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(cat_count, 8);

        // 3. Verify unique category name constraint
        let dup_cat = conn.execute(
            "INSERT INTO expense_categories (id, name, description, is_active, created_at, updated_at)
             VALUES ('e0000002-0000-0000-0000-000000000001', 'Rent', 'Duplicate Rent', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        );
        assert!(dup_cat.is_err(), "Duplicate category name (case-insensitive) must be rejected");

        // 4. Verify expenses insert & constraints
        conn.execute(
            "INSERT INTO expenses (id, expense_number, category_id, branch_id, amount, payment_method, description, status, created_at, updated_at, expense_date)
             VALUES ('55555555-5555-5555-5555-555555555555', 'EXP-000001', 'e0000001-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002', 25000, 'CASH', 'Monthly Shop Rent', 'COMPLETED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let dup_exp = conn.execute(
            "INSERT INTO expenses (id, expense_number, category_id, branch_id, amount, payment_method, description, status, created_at, updated_at, expense_date)
             VALUES ('66666666-6666-6666-6666-666666666666', 'EXP-000001', 'e0000001-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002', 15000, 'CASH', 'Another Expense', 'COMPLETED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        );
        assert!(dup_exp.is_err(), "Duplicate expense_number must be rejected");

        // 5. Verify cash_sessions and single OPEN session per branch constraint
        conn.execute(
            "INSERT INTO cash_sessions (id, branch_id, business_date, opening_cash, status, opened_at)
             VALUES ('77777777-7777-7777-7777-777777777777', '00000000-0000-0000-0000-000000000002', '2026-01-01', 20000, 'OPEN', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let dup_open_session = conn.execute(
            "INSERT INTO cash_sessions (id, branch_id, business_date, opening_cash, status, opened_at)
             VALUES ('88888888-8888-8888-8888-888888888888', '00000000-0000-0000-0000-000000000002', '2026-01-01', 10000, 'OPEN', '2026-01-01T01:00:00Z')",
            [],
        );
        assert!(dup_open_session.is_err(), "Multiple OPEN sessions for the same branch must be rejected by unique index");

        // 6. Verify cash_movements insert
        conn.execute(
            "INSERT INTO cash_movements (id, session_id, branch_id, movement_type, direction, amount, reference_id, reference_number, payment_method, description, created_at)
             VALUES ('99999999-9999-9999-9999-999999999999', '77777777-7777-7777-7777-777777777777', '00000000-0000-0000-0000-000000000002', 'EXPENSE', 'OUT', 25000, '55555555-5555-5555-5555-555555555555', 'EXP-000001', 'CASH', 'Monthly Shop Rent', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let total_out: i64 = conn.query_row(
            "SELECT COALESCE(SUM(amount), 0) FROM cash_movements WHERE session_id = '77777777-7777-7777-7777-777777777777' AND direction = 'OUT'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(total_out, 25000);
    }

    #[test]
    fn test_migration_008_returns_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();

        let applied = MigrationRunner::run(&mut conn).unwrap();
        assert!(applied >= 8);

        // 1. Verify counters for sales and purchase returns
        let sr_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'sales_return_number'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sr_counter, 0);

        let pr_counter: i64 = conn
            .query_row("SELECT value FROM counters WHERE name = 'purchase_return_number'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pr_counter, 0);

        // 2. Verify sales_returns table columns
        let mut stmt = conn.prepare("PRAGMA table_info(sales_returns)").unwrap();
        let sr_cols: Vec<String> = stmt
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert!(sr_cols.contains(&"id".to_string()));
        assert!(sr_cols.contains(&"return_number".to_string()));
        assert!(sr_cols.contains(&"sale_id".to_string()));
        assert!(sr_cols.contains(&"branch_id".to_string()));
        assert!(sr_cols.contains(&"customer_id".to_string()));
        assert!(sr_cols.contains(&"total_amount".to_string()));
        assert!(sr_cols.contains(&"refund_method".to_string()));
        assert!(sr_cols.contains(&"status".to_string()));

        // 3. Verify sales_return_lines table columns
        let mut stmt = conn.prepare("PRAGMA table_info(sales_return_lines)").unwrap();
        let srl_cols: Vec<String> = stmt
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert!(srl_cols.contains(&"id".to_string()));
        assert!(srl_cols.contains(&"return_id".to_string()));
        assert!(srl_cols.contains(&"sale_line_id".to_string()));
        assert!(srl_cols.contains(&"product_id".to_string()));
        assert!(srl_cols.contains(&"quantity".to_string()));
        assert!(srl_cols.contains(&"return_amount".to_string()));

        // 4. Verify purchase_returns table columns
        let mut stmt = conn.prepare("PRAGMA table_info(purchase_returns)").unwrap();
        let pr_cols: Vec<String> = stmt
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert!(pr_cols.contains(&"id".to_string()));
        assert!(pr_cols.contains(&"return_number".to_string()));
        assert!(pr_cols.contains(&"purchase_id".to_string()));
        assert!(pr_cols.contains(&"branch_id".to_string()));
        assert!(pr_cols.contains(&"supplier_id".to_string()));
        assert!(pr_cols.contains(&"total_amount".to_string()));
        assert!(pr_cols.contains(&"settlement_method".to_string()));
        assert!(pr_cols.contains(&"status".to_string()));

        // 5. Verify purchase_return_lines table columns
        let mut stmt = conn.prepare("PRAGMA table_info(purchase_return_lines)").unwrap();
        let prl_cols: Vec<String> = stmt
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert!(prl_cols.contains(&"id".to_string()));
        assert!(prl_cols.contains(&"return_id".to_string()));
        assert!(prl_cols.contains(&"purchase_line_id".to_string()));
        assert!(prl_cols.contains(&"product_id".to_string()));
        assert!(prl_cols.contains(&"unit_cost".to_string()));
        assert!(prl_cols.contains(&"quantity".to_string()));
        assert!(prl_cols.contains(&"return_amount".to_string()));
    }

    #[test]
    fn test_migration_009_product_average_cost() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        // 1. Run migrations up to 008 manually first
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        ).unwrap();

        for m in &MIGRATIONS[0..8] {
            conn.execute_batch(m.up).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, "2026-01-01T00:00:00Z"],
            ).unwrap();
        }

        // Insert a sample product prior to migration 009
        conn.execute(
            "INSERT INTO categories (id, name, code, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000010', 'Phones', 'PHN', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO products (id, name, sku, category_id, purchase_price, sale_price, low_stock_threshold, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000030', 'Samsung A15', 'SAM-A15', '00000000-0000-0000-0000-000000000010', 30000, 35000, 5, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // 2. Now run MigrationRunner to execute pending migrations
        let executed = MigrationRunner::run(&mut conn).unwrap();
        assert!(executed >= 1);

        // 3. Verify column exists on products table
        let mut stmt = conn.prepare("PRAGMA table_info(products)").unwrap();
        let prod_cols: Vec<String> = stmt
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert!(prod_cols.contains(&"average_cost".to_string()));

        // 4. Verify existing product initialized with purchase_price
        let (avg_cost, purch_price): (i64, i64) = conn
            .query_row(
                "SELECT average_cost, purchase_price FROM products WHERE id = '00000000-0000-0000-0000-000000000030'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();

        assert_eq!(purch_price, 30000);
        assert_eq!(avg_cost, 30000, "Existing product average_cost must be initialized to purchase_price");
    }

    #[test]
    fn test_migration_010_profitability_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();

        // 1. Run migrations up to 009 manually first
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        ).unwrap();

        for m in &MIGRATIONS[0..9] {
            conn.execute_batch(m.up).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, "2026-01-01T00:00:00Z"],
            ).unwrap();
        }

        // Insert prerequisite data: branch, category, product, sale, and sale lines
        conn.execute(
            "INSERT INTO categories (id, name, code, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000010', 'Phones', 'PHN', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO products (id, name, sku, category_id, purchase_price, average_cost, sale_price, low_stock_threshold, is_active, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000030', 'Samsung A15', 'SAM-A15', '00000000-0000-0000-0000-000000000010', 30000, 32000, 35000, 5, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        let branch_id = "00000000-0000-0000-0000-000000000002";
        conn.execute(
            "INSERT INTO sales (id, invoice_number, branch_id, subtotal, discount, tax_amount, total_amount, paid_amount, change_amount, payment_status, sale_status, created_at, updated_at)
             VALUES ('00000000-0000-0000-0000-000000000040', 'INV-000001', ?1, 70000, 0, 0, 70000, 70000, 0, 'PAID', 'COMPLETED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            params![branch_id],
        ).unwrap();

        // Line 1: legacy cost_price_snapshot = 0
        conn.execute(
            "INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, unit_price, cost_price_snapshot, quantity, discount, line_total, created_at)
             VALUES ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-000000000040', '00000000-0000-0000-0000-000000000030', 'Samsung A15', 'SAM-A15', 35000, 0, 1, 0, 35000, '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // Line 2: existing cost_price_snapshot = 29000 (must NOT be overwritten)
        conn.execute(
            "INSERT INTO sale_lines (id, sale_id, product_id, product_name_snapshot, sku_snapshot, unit_price, cost_price_snapshot, quantity, discount, line_total, created_at)
             VALUES ('00000000-0000-0000-0000-000000000052', '00000000-0000-0000-0000-000000000040', '00000000-0000-0000-0000-000000000030', 'Samsung A15', 'SAM-A15', 35000, 29000, 1, 0, 35000, '2026-01-01T00:00:00Z')",
            [],
        ).unwrap();

        // 2. Run MigrationRunner to execute migration 010 (and subsequent pending migrations)
        let executed = MigrationRunner::run(&mut conn).unwrap();
        assert!(executed >= 1);

        // 3. Verify all four required indexes exist
        let indexes: Vec<String> = {
            let mut stmt = conn.prepare("SELECT name FROM sqlite_master WHERE type='index'").unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };

        assert!(indexes.contains(&"idx_sales_status_created".to_string()), "idx_sales_status_created missing");
        assert!(indexes.contains(&"idx_sales_returns_status_created".to_string()), "idx_sales_returns_status_created missing");
        assert!(indexes.contains(&"idx_sale_lines_product_cost".to_string()), "idx_sale_lines_product_cost missing");
        assert!(indexes.contains(&"idx_sales_return_lines_sale_line".to_string()), "idx_sales_return_lines_sale_line missing");

        // 4. Verify historical backfill:
        // Line 1 (was 0) should be backfilled to product.average_cost (32000)
        let cost_1: i64 = conn.query_row(
            "SELECT cost_price_snapshot FROM sale_lines WHERE id = '00000000-0000-0000-0000-000000000051'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(cost_1, 32000, "Legacy 0 cost snapshot should be backfilled to product average_cost");

        // Line 2 (was 29000) should remain 29000 (never overwritten!)
        let cost_2: i64 = conn.query_row(
            "SELECT cost_price_snapshot FROM sale_lines WHERE id = '00000000-0000-0000-0000-000000000052'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(cost_2, 29000, "Established non-zero cost snapshot must NEVER be overwritten");

        // 5. Verify idempotency
        let second_run = MigrationRunner::run(&mut conn).unwrap();
        assert_eq!(second_run, 0);
    }

    #[test]
    fn test_migrations_018_021_parties_foundation_backfill() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        // Apply 001-017 exactly as an existing v1.2.34 terminal has them.
        for m in &MIGRATIONS[0..17] {
            conn.execute_batch(m.up).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, "2026-01-01T00:00:00Z"],
            )
            .unwrap();
        }
        assert_eq!(MIGRATIONS[16].version, 17);

        let ts = "2026-02-01T00:00:00+00:00";
        conn.execute(
            "INSERT INTO customers (id, customer_code, name, phone, email, credit_limit, is_active, created_at, updated_at)
             VALUES ('11111111-1111-4111-8111-111111111111', 'CUS-000001', 'Ali', '0300', 'a@x.pk', 5000, 1, ?1, ?1),
                    ('22222222-2222-4222-8222-222222222222', 'CUS-000002', '  ', '0301', NULL, 0, 0, ?1, ?1)",
            params![ts],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO suppliers (id, supplier_code, name, phone, credit_limit, is_active, created_at, updated_at)
             VALUES ('33333333-3333-4333-8333-333333333333', 'SUP-000001', 'Hall Road Parts', '0302', 0, 1, ?1, ?1),
                    ('11111111-1111-4111-8111-111111111111', 'SUP-000002', 'Colliding', '0303', 0, 1, ?1, ?1)",
            params![ts],
        )
        .unwrap();

        let applied = MigrationRunner::run(&mut conn).unwrap();
        assert_eq!(applied, MIGRATIONS.len() - 17, "018..latest must apply on an existing 017 database");

        let parties: i64 = conn.query_row("SELECT COUNT(*) FROM parties", [], |r| r.get(0)).unwrap();
        assert_eq!(parties, 3, "2 customers + 1 non-colliding supplier");
        let unlinked_customers: i64 = conn
            .query_row("SELECT COUNT(*) FROM customers WHERE party_id IS NULL OR party_id <> id", [], |r| r.get(0))
            .unwrap();
        assert_eq!(unlinked_customers, 0);
        let linked_supplier: Option<String> = conn
            .query_row("SELECT party_id FROM suppliers WHERE supplier_code = 'SUP-000001'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(linked_supplier.as_deref(), Some("33333333-3333-4333-8333-333333333333"));
        let colliding: Option<String> = conn
            .query_row("SELECT party_id FROM suppliers WHERE supplier_code = 'SUP-000002'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(colliding, None, "a supplier sharing a customer UUID is never merged silently");

        let blank_name: String = conn
            .query_row("SELECT display_name FROM parties WHERE id = '22222222-2222-4222-8222-222222222222'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(blank_name, "CUS-000002");
        let (name, credit, email): (String, i64, Option<String>) = conn
            .query_row(
                "SELECT name, credit_limit, email FROM customers WHERE id = '11111111-1111-4111-8111-111111111111'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((name.as_str(), credit, email.as_deref()), ("Ali", 5000, Some("a@x.pk")), "role data untouched");
        let sentinel: i64 = conn
            .query_row("SELECT COUNT(*) FROM parties WHERE updated_at = '1970-01-01T00:00:00+00:00'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sentinel, 3);

        // Constraints
        assert!(conn
            .execute("UPDATE customers SET party_id = '11111111-1111-4111-8111-111111111111' WHERE customer_code = 'CUS-000002'", [])
            .is_err(), "one customer role per party");
        assert!(conn
            .execute("UPDATE customers SET party_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' WHERE customer_code = 'CUS-000002'", [])
            .is_err(), "party_id must reference parties");

        assert_eq!(MigrationRunner::run(&mut conn).unwrap(), 0, "idempotent");
    }
}
