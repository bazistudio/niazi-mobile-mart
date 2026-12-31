# Niazi Mobile Mart — 2027 Patch Release 2 Audit & Execution Plan

**Status:** SAVED PLAN — EXECUTION NOT YET AUTHORIZED  
**Prepared:** 2026-12-31  
**Baseline Release:** Release 111 (`v1.5.1`)  
**Verified Production Commit (`main` / `origin/main` / tag `v1.5.1`):** `89ca8a8661a406dab7724066e3c2200cae7d756e`  
**Live Cloud Run Revision:** `niazi-server-00176-jom` (`100%` traffic, `asia-south1`, digest `sha256:2f4e8c424a8dd61c13b959512677e6a25c946418b0b3963c598701ad0fd42af6`)  
**Production Database:** `niazi_mobile_mart` (PostgreSQL `17.12`, `76/76` contiguous migrations, backup `1798707354784`)  
**Audit Archive Reference:** `NMM_v1.5.1_RELEASE_111_AUDIT_20261231_89ca8a8.zip` (`1,133` files, SHA-256 `0EF55F592224E9782E38FBD1ED09D2D689F3ED9E3F53F534179E0194912A0989`)

---

## 1. Strict 2027 Preparation Rules

1. **No freeze branch created yet.**
2. **No mobile application development started or mixed into this track.**
3. **One production safety tag only** — created strictly as a recovery marker *after* the independent read-only audit report is reviewed and approved by the owner.
4. **No existing GitHub branches deleted, merged, renamed, or reused** (`48` existing branches, including `30` `feature/*` branches, preserved intact until historically classified).
5. **No production database writes, migrations, deployments, or source edits** without separate explicit per-stage authorization.
6. **Every fix on Patch 2** must follow: `Read-Only Audit → Owner Approval → Isolated Branch → Fix → Regression Test → Independent Audit → Release Decision`.

---

## 2. Verified `v1.5.1` Architecture & Sales Workflows

### Core Stack
- **Frontend / Desktop:** React 19 + TypeScript + Vite + Zustand + TanStack Query + Tauri 2 (Rust)
- **Backend:** Express 4 TypeScript (`27` route modules, `32` repository modules, `74` backend test files)
- **Database:** PostgreSQL (`76` sequential migrations `001`–`076`, transactional advisory-locked runner decoupled from server startup)
- **Cloud:** Google Cloud Run (`asia-south1`) + Private-IP Cloud SQL (`niazi-postgres`)

### Three Sales Workflows (Verified from Frontend Routing)

| Sales Workflow | Route | Implementation | Audit Focus |
| --- | --- | --- | --- |
| **Products POS** | `/dashboard/shop-admin/pos` | Shared `POSPage` + `usePosStore` | Session isolation, catalog filtering, stock deduction, sales history, returns/exchanges |
| **Accessories POS** | `/dashboard/shop-admin/accessories/pos` | Shared `POSPage` + `usePosStore` (accessories domain) | Verify zero session/catalog/stock/history cross-leakage with Products POS |
| **Mobile Sales** | `/dashboard/shop-admin/mobiles/sale` | Separate Mobile Sales page (`MobileSaleDashboard`) | Independent IMEI-level checkout, digital account posting, stock, returns, history |

---

## 3. Initial Audit Findings Requiring Investigation (Pre-Patch 2)

> These are **investigation findings** from the initial independent source inspection — not yet confirmed production defects until verified in Stages 0–4.

| # | Area | Finding | Priority |
| --- | --- | --- | --- |
| 1 | **Test Execution Coverage** | `74` backend test files exist; package scripts explicitly run `21` unit and `7` integration tests (`46` test files outside routine selection). | **High** |
| 2 | **CI / Release Gate** | GitHub release workflow builds Tauri but does not explicitly enforce backend tests or frontend lint as a release gate. | **High** |
| 3 | **Desktop Security (Tauri)** | `src-tauri/tauri.conf.json` has `csp: null`. | **High** |
| 4 | **Browser Session Security** | Browser JWT storage uses `localStorage` (requires full XSS & session-security review). | **High** |
| 5 | **HTML Rendering / Print** | Print preview and PDF export use HTML insertion paths (verify escaping & injection surfaces across all templates). | **High** |
| 6 | **POS Domain Separation** | Products POS and Accessories POS share `POSPage` and `usePosStore` (verify zero cross-domain leakage). | **High** |
| 7 | **Financial Reporting** | Reconcile Daily/Monthly/Annual closing reports against underlying POS, Purchase, Expense, Customer, Supplier, Cash, and Account transactions. | **High** |
| 8 | **Migration Content Integrity** | `schema_migrations` tracks `version` + `name` without a stored SQL content checksum (assess drift detection). | **Medium** |

---

## 4. Six-Stage Patch 2 Audit & Improvement Plan (No Mobile App)

### Stage 0 — Production Baseline Reconciliation *(Read-Only)*
- Reconcile local repository, branch, HEAD, and working tree.
- Reconcile GitHub `main` and Release 111 (`v1.5.1`).
- Classify all `48` existing GitHub branches (preserving every branch with unique commits ahead of `main`).
- Verify live Cloud Run revision (`niazi-server-00176-jom`), digest, and Cloud SQL migration/backup evidence.

### Stage 1 — Backend Security & Architecture Audit *(Read-Only)*
- Audit all `27` route modules and all `32` repository modules.
- Verify authentication (`auth.ts`), role/permission middleware, and organization/branch isolation.
- Verify SQL parameterization, transaction boundaries, and error propagation.
- Audit migrations `001`–`076` and `migrate.ts` integrity.
- Audit WebSocket (`/ws` + `pgListener`) authentication, lifecycle, and isolation.
- Classify all `46` non-selected backend test files and existing CI workflows.

### Stage 2 — Three POS Workflows Audit *(Read-Only First)*
- **Products POS**, **Accessories POS**, and **Mobile Sales**.
- Verify item-add methods, catalog isolation, stock deduction, checkout (CASH, digital business accounts, customer credit), sales history, returns, exchanges, and zero cross-domain leakage.

### Stage 3 — Business Accounting & Operations Audit *(Read-Only First)*
- Customer & Supplier ledgers (`+DR` customer owes shop / `-CR` shop owes customer; supplier `SUM(debit) - SUM(credit)`).
- Daily cash sessions, PKT boundaries, and digital business accounts.
- Purchases, drafts vs. received inventory, and inventory valuation.
- Expenses, vouchers, HR, attendance, and payroll.
- Daily, Monthly, and Annual (2026 → 2027) financial closing reconciliation.

### Stage 4 — Frontend & Desktop Verification *(Read-Only First)*
- Audit all key dashboard pages (`Admin`, `Shop Admin`, `Customers`, `Suppliers`, `Inventory`, `POS`, `Reports`, `HR`, `Settings`).
- Verify forms, validation, API contracts, role-based navigation, print/PDF HTML escaping, Tauri `csp` & updater/native integration.

### Stage 5 — Patch 2 Defect Resolution *(Separate Implementation Authorization Required)*
- Publish prioritized Defect & Risk Register for owner review.
- Create **one** production safety tag on `main` (`89ca8a8`) after owner approval.
- Open isolated Patch 2 development branch (`feature/test-verify-fix-patch2`) from `89ca8a8`.
- Implement isolated fixes one by one with independent regression tests, isolated PostgreSQL + browser/Tauri acceptance, and a final Patch 2 release-readiness audit.

---

## 5. 10-Step NMM `2026 → 2027` Execution Flow

```text
STEP 01  Read-only source and Git reconciliation (Stage 0)
         ↓
STEP 02  Independent backend security & architecture audit (Stage 1)
         ↓
STEP 03  Independent frontend / 3-POS workflows audit (Stages 2 & 4)
         ↓
STEP 04  Financial & operational accounting audit (Stage 3)
         ↓
STEP 05  Complete Defect & Risk Register report
         ↓
STEP 06  Owner reviews and approves findings
         ↓
STEP 07  Create ONE production safety tag on main (89ca8a8)
         ↓
STEP 08  Begin Patch 2 on isolated branch (feature/test-verify-fix-patch2)
         ↓
STEP 09  Fix → Test → Verify → Independent Audit (Stage 5)
         ↓
STEP 10  Patch 2 release-readiness decision
```

---

## 6. Hard-Stop Governance

- **No step proceeds automatically.** Every transition from read-only audit to tagging, branching, code edits, database migrations, or Cloud Run deployment requires explicit owner authorization.
