# NMM — Patch 2 Independent Audit Findings & Required Patch Fixes

**Companion Plan:** `docs/2027/plan's n roadmap/PATCH_2_AUDIT_AND_EXECUTION_PLAN.md`  
**Audit Date:** 2026-12-31  
**Audited Baseline:** `v1.5.1` (Release 111)  
**Verified Commit SHA:** `89ca8a8661a406dab7724066e3c2200cae7d756e`  
**Safety Tag:** `v1.5.1-2026-safety-lock` (anchored to `89ca8a8661a406dab7724066e3c2200cae7d756e`)  
**Patch 2 Branch:** `feature/test-verify-fix-patch2` (local + `origin/feature/test-verify-fix-patch2` @ `89ca8a8661a406dab7724066e3c2200cae7d756e`)  
**Mobile App Branch (Isolated):** `feature/mobile-app-playstore` (local only @ `89ca8a8661a406dab7724066e3c2200cae7d756e` — NOT pushed, NOT mixed with Patch 2)  
**Audit Mode Completed:** Stages 0–4 — STRICT READ-ONLY (0 source edits, 0 DB writes, 0 Git mutations)

---

## 1. Executive Summary

Independent read-only audits across the complete Niazi Mobile Mart `v1.5.1` production codebase (backend routes, repositories, migrations, 3 POS workflows, accounting/HR/vouchers/repairs, frontend UI, print/PDF templates, and Tauri desktop config) identified **21 verified findings**:

| Audit Stage | Scope | Status | Total | HIGH | MEDIUM | LOW |
|---|---|---|---:|---:|---:|---:|
| **Stage 0** | Baseline, Git, Cloud Run, Cloud SQL & Inventory Preflight | `PASS` | 0 | 0 | 0 | 0 |
| **Stage 1** | Backend Security, Architecture, WS, Migrations & CI | `PASS WITH FINDINGS` | 7 | 2 | 4 | 1 |
| **Stage 2** | Three POS Workflows (Products, Accessories, Mobiles) | `PASS WITH FINDINGS` | 5 | 1 | 3 | 1 |
| **Stage 3** | Business Accounting, Ledgers, Vouchers, HR & Repairs | `PASS WITH FINDINGS` | 4 | 2 | 2 | 0 |
| **Stage 4** | Frontend Security, Print/PDF XSS, Tauri CSP & Tests | `PASS WITH FINDINGS` | 5 | 2 | 2 | 1 |
| **Total** | **Full `v1.5.1` Codebase** | **Ready for Stage 5** | **21** | **7** | **11** | **3** |

### Production Baseline Preserved
- **Cloud Run (`niazi-server`, `asia-south1`):** `niazi-server-00176-jom` (`v1.5.1`, 100% traffic, immutable digest `sha256:2f4e8c424a8dd61c13b959512677e6a25c946418b0b3963c598701ad0fd42af6`).
- **Rollback Revision:** `niazi-server-00173-tud` (`v1.5.0`, 0% traffic).
- **Cloud SQL (`niazi-mobile-mart-508317:asia-south1:niazi-postgres` / `niazi_mobile_mart`, PG 17.12):** `76/76` contiguous migrations verified (`0` gaps, `0` duplicates).

---

## 2. Stage 1 — Backend Security & Architecture Findings (`S1-01` – `S1-07`)

### `S1-01` [HIGH] — Silent SQL Failure Masks on Financial Queries
- **Affected Files:**
  - `backend/src/repositories/profit.repo.ts` (lines 339–341)
  - `backend/src/repositories/sales_analytics.repo.ts` (lines 378–380)
- **Evidence:** Six authoritative financial queries attach `.catch(() => ({ rows: [{}] }))`, silently converting SQL/connection errors into zeroed financial metrics instead of failing loudly.
- **Required Patch Fix:** Remove silent `.catch(() => ({ rows: [{}] }))` masks so database/query errors propagate cleanly to structured error handling and never display fabricated `Rs 0` financial reports.
- **Verification Gate:** Unit tests verifying query errors reject/return HTTP 500 instead of returning zeroed totals; financial report regression tests pass.

### `S1-02` [HIGH] — 46/74 Backend Tests Unwired & Zero CI Verification Gate
- **Affected Files:**
  - `backend/package.json`
  - `backend/src/__tests__/` (76 files total = 74 `*.test.ts` + 2 DB guard helpers `test-db-guard.ts`, `test-db-preload.ts`)
  - `.github/workflows/release.yml` (and missing PR/CI workflow)
- **Evidence:** Only 28 of 74 backend test files are wired into `package.json` scripts (21 unit + 7 integration); 46 test files are never executed by default scripts. `.github/workflows/release.yml` runs zero tests/lint checks and no PR CI workflow exists.
- **Required Patch Fix:**
  1. Wire all valid unit test suites into deterministic `backend/package.json` test scripts (keeping DB-isolated integration suites cleanly separated).
  2. Add a lightweight GitHub Actions CI workflow (typecheck + unit tests + frontend build) on PRs and feature branches.
- **Verification Gate:** Full wired unit test suite passes cleanly with zero false-positive skips; CI workflow syntax validated.

### `S1-03` [MEDIUM] — WebSocket Origin Policy & Disabled-User Check
- **Affected Files:**
  - `backend/src/websocket/wsServer.ts` (lines 37–43, 138)
- **Evidence:** When `WS_ALLOWED_ORIGINS` is unset (currently unset on Cloud Run), `wsServer.ts` allows all origins. WebSocket handshake also verifies JWT signature/expiry without confirming `users.is_active = 1` in DB.
- **Required Patch Fix:**
  1. Configure explicit `WS_ALLOWED_ORIGINS` allowlist in production (and tighten fallback behavior in non-dev environments).
  2. Verify active user status (`is_active = 1`) on WebSocket handshake, consistent with HTTP auth middleware.
- **Verification Gate:** Unit tests covering allowed origin, rejected foreign origin, and disabled-user WebSocket rejection.

### `S1-04` [MEDIUM] — Disk PEM Fallback in `getAlternativePublicKeys()`
- **Affected Files:**
  - `backend/src/middleware/auth.ts` (lines 181–197)
- **Evidence:** `getAlternativePublicKeys()` scans local disk PEM files in addition to the pinned `JWT_PUBLIC_KEY` environment variable.
- **Required Patch Fix:** Restrict production JWT verification strictly to explicitly configured key material (`JWT_PUBLIC_KEY` / key-rotation env var) and disable implicit disk PEM scanning when `NODE_ENV === 'production'`.
- **Verification Gate:** Auth middleware unit tests verifying pinned key acceptance and rejection of unconfigured disk keys in production mode.

### `S1-05` [MEDIUM] — Customer Recovery Digital Payment Missing Account-Type Validation
- **Affected Files:**
  - `backend/src/repositories/customer.repo.ts` (lines 1388–1404)
- **Evidence:** Customer digital payment/recovery posting validates `account_id` existence/org/branch, but does not validate that `business_accounts.account_type` matches the selected `payment_method` (unlike `mobile_sale.repo.ts`).
- **Required Patch Fix:** Enforce shared `payment_method ↔ account_type` compatibility validation (e.g., `JAZZCASH` → `JAZZCASH`, `EASYPAISA` → `EASYPAISA`, `BANK`/`BANK_TRANSFER` → `BANK`) before persisting payment or posting to `account_ledger_entries`.
- **Verification Gate:** Unit + isolated PG tests proving mismatched method/account combinations are rejected atomically.

### `S1-06` [MEDIUM] — Migration Registry Lacks SQL Content Checksum
- **Affected Files:**
  - `backend/src/database/migrate.ts` (lines 44–50)
- **Evidence:** `public.schema_migrations` records version/name/applied timestamp without a SHA-256 content checksum, preventing automated drift detection if a historical migration file is modified.
- **Required Patch Fix:** Add non-breaking checksum recording/verification in `migrate.ts` (optional column or companion check) without altering historical applied migrations.
- **Verification Gate:** Migration runner unit test verifying checksum generation and drift warning/detection.

### `S1-07` [LOW] — Pre-Existing Failing Mock in `gate3-regression.test.ts`
- **Affected Files:**
  - `backend/src/__tests__/gate3-regression.test.ts`
- **Evidence:** Pre-existing outdated mock expectation causes 1 failure in full-suite runs (`418 passed, 1 failed`), predating Release 111.
- **Required Patch Fix:** Update the stale mock fixture in `gate3-regression.test.ts` to match the verified current production contract (without weakening any assertion).
- **Verification Gate:** `gate3-regression.test.ts` passes cleanly alongside the full backend suite.

---

## 3. Stage 2 — Three POS Workflows Findings (`S2-01` – `S2-05`)

### `S2-01` [HIGH] — Asymmetric Products vs. Accessories POS Domain Isolation
- **Affected Files:**
  - `backend/src/routes/sale.routes.ts` (line 99 vs. lines 121–123)
  - `backend/src/repositories/sale.repo.ts` (line 405 — already supports `requiredDomain`)
  - `frontend/src/features/pos/store/usePosStore.ts` (lines 1044–1060)
- **Evidence:** `POST /api/sales/accessories` (`sale.routes.ts:121–123`) enforces `{ requiredDomain: 'accessories' }`, preventing products from leaking into Accessories POS. However, `POST /api/sales` (`sale.routes.ts:99`) omits `{ requiredDomain: 'products' }`, and `usePosStore.ts` lacks a reciprocal guard blocking `ACC` items in Products POS.
- **Required Patch Fix:**
  1. Pass `{ requiredDomain: 'products' }` in `POST /api/sales` (`sale.routes.ts:99`) so backend strictly rejects `ACC` items on the Products POS endpoint.
  2. Add reciprocal `ACC` domain guard in `usePosStore.ts` for Products POS cart operations.
- **Verification Gate:** Backend + frontend unit tests proving Products POS rejects `ACC` SKUs, Accessories POS rejects non-`ACC` SKUs, and valid same-domain sales succeed unchanged.

### `S2-02` [MEDIUM] — Missing `account_type` Validation on Product/Accessory Sales & Exchanges
- **Affected Files:**
  - `backend/src/repositories/sale.repo.ts` (line 1163)
  - `backend/src/repositories/exchange.repo.ts` (line 1013)
- **Evidence:** Digital payments in `sale.repo.ts` and `exchange.repo.ts` do not validate `business_accounts.account_type` against `payment_method` (unlike `mobile_sale.repo.ts:1093–1115`).
- **Required Patch Fix:** Reuse one canonical backend `payment_method ↔ account_type` validator helper across `sale.repo.ts`, `exchange.repo.ts`, `mobile_sale.repo.ts`, `customer.repo.ts`, `supplier.repo.ts`, `purchase.repo.ts`, and `expense.repo.ts`.
- **Verification Gate:** Unit tests verifying mismatched digital method/account is rejected with HTTP 400 and zero ledger/sale writes.

### `S2-03` [MEDIUM] — Return Cash-Movement Sync Classification Mismatch
- **Affected Files:**
  - `backend/src/repositories/returns.repo.ts` (line 657)
- **Evidence:** `returns.repo.ts:657` emits `syncCashMovement.movement_type = 'SALE_PAYMENT'` instead of `'RETURN_REFUND'`, misclassifying cash return outflows in sync payloads.
- **Required Patch Fix:** Change `syncCashMovement.movement_type` on line 657 to `'RETURN_REFUND'` and confirm downstream sync consumers handle `'RETURN_REFUND'` cleanly.
- **Verification Gate:** Return repository unit tests asserting exact `movement_type === 'RETURN_REFUND'` and cash-session net reconciliation.

### `S2-04` [MEDIUM] — Digital Refund Policy / Outbound `account_ledger_entries` Gap
- **Affected Files:**
  - `backend/src/repositories/returns.repo.ts`
  - `backend/src/repositories/mobile_sale.repo.ts`
- **Evidence:** Returns currently support only `CASH` and `CUSTOMER_CREDIT` refunds; there is no outbound digital refund path posting to `account_ledger_entries`.
- **Required Patch Fix:** Either explicitly document & enforce `CASH` / `CUSTOMER_CREDIT`-only refunds at API validation level (if business policy), OR implement atomic outbound digital refund posting to `account_ledger_entries` with account validation and idempotency (requires explicit owner policy decision before implementation).
- **Verification Gate:** Owner decision recorded + regression tests matching the approved policy.

### `S2-05` [LOW] — Cross-Domain Exchange Policy Not Enforced
- **Affected Files:**
  - `backend/src/repositories/exchange.repo.ts`
- **Evidence:** `exchange.repo.ts` does not enforce `ACC` vs. `products` domain matching between returned and replacement items.
- **Required Patch Fix:** Confirm owner business policy (whether cross-domain exchanges are intentionally allowed or should be restricted to same domain) and enforce/test accordingly.
- **Verification Gate:** Exchange unit test verifying approved domain policy.

---

## 4. Stage 3 — Business Accounting & Operations Findings (`S3-01` – `S3-04`)

### `S3-01` [HIGH] — Digital Voucher Payments Missing Account Validation & Ledger Posting
- **Affected Files:**
  - `backend/src/repositories/voucher.repo.ts` (lines 82, 143–147, 873–891)
- **Evidence:** `voucher.repo.ts` accepts and persists `account_id` on digital voucher payments with **zero** `business_accounts` existence/org/branch/active/type validation and **zero** `account_ledger_entries` postings — causing silent bank/wallet balance drift.
- **Required Patch Fix:**
  1. Validate `account_id` (exists, active, same `organization_id`, authorized `branch_id`, compatible `account_type`).
  2. Atomically insert the corresponding `account_ledger_entries` row (INFLOW/OUTFLOW per voucher type) with idempotency protection inside the same DB transaction.
- **Verification Gate:** Unit + isolated PostgreSQL tests proving atomic voucher + `account_ledger_entries` posting, rollback on invalid account, and zero double-posting on retry.

### `S3-02` [HIGH] — HR Salary Payments Unlinked from Cash, Digital Accounts & Expenses
- **Affected Files:**
  - `backend/src/repositories/hr.repo.ts` (`processSalaryPayment`)
- **Evidence:** `processSalaryPayment` records payroll settlement inside HR tables with **zero** integration into `cash_movements` (for CASH salaries), `account_ledger_entries` (for BANK/wallet salaries), or `expenses` / financial closing totals — leaving daily/monthly cash & bank reconciliation short by total payroll paid.
- **Required Patch Fix:**
  1. For `CASH` salary payments: require open cash session and post atomic `cash_movements` outflow.
  2. For digital salary payments: validate `business_accounts` and post atomic `account_ledger_entries` outflow.
  3. Confirm whether payroll should also appear in `expenses` or as a dedicated financial closing line item (owner policy confirmation required before coding so no double-counting occurs).
- **Verification Gate:** Unit + isolated PostgreSQL reconciliation test proving salary payout updates exact cash/bank balance and daily/monthly closing without double-counting.

### `S3-03` [MEDIUM] — Missing `account_type` Validation on Supplier, Purchase & Expense Digital Payments
- **Affected Files:**
  - `backend/src/repositories/supplier.repo.ts` (line 855)
  - `backend/src/repositories/purchase.repo.ts` (line 883)
  - `backend/src/repositories/expense.repo.ts` (lines 497, 766)
- **Evidence:** All three repositories validate `account_id` ownership but omit `account_type ↔ payment_method` compatibility validation.
- **Required Patch Fix:** Apply the shared canonical `payment_method ↔ account_type` validator helper (same helper as `S1-05` and `S2-02`) across all three repositories.
- **Verification Gate:** Unit tests for each repository rejecting mismatched `payment_method` / `account_type` with HTTP 400 and zero DB mutations.

### `S3-04` [MEDIUM] — Digital Repair Payments Missing Business-Account Ledger Integration
- **Affected Files:**
  - `backend/src/repositories/repair.repo.ts`
- **Evidence:** `repair.repo.ts` has no `business_accounts` validation or `account_ledger_entries` posting for digital repair payments.
- **Required Patch Fix:** Add `account_id` validation and atomic `account_ledger_entries` inflow posting for digital repair payments (preserving existing `CASH` movement behavior).
- **Verification Gate:** Unit + isolated PostgreSQL tests confirming digital repair payment posts atomically to `account_ledger_entries` and CASH repairs remain unchanged.

---

## 5. Stage 4 — Frontend & Desktop Security Findings (`S4-01` – `S4-05`)

### `S4-01` [HIGH] — Unescaped HTML Injection / Stored XSS in Print & PDF Sinks
- **Affected Files:**
  - `frontend/src/features/settings/printer/utils/printFormatter.ts` (lines 357–363, 521, 559, 562–564, 577–578)
  - `frontend/src/features/settings/printer/components/PrintPreview.tsx` (line 145)
  - `frontend/src/lib/printer/pdfExport.ts` (line 5)
  - `frontend/src/features/suppliers/components/modals/CreatePurchaseInvoiceModal.tsx` (line 464)
- **Evidence:**
  - `printFormatter.ts` escapes `item.name`/`item.specs`, but leaves `shop.logoUrl`, `shop.name`, `shop.address`, `shop.phone`, `shop.taxNumber`, `shop.footerText`, `invoice.customer.name`, and `invoice.customer.phone` unescaped.
  - `PrintPreview.tsx:145` renders `previewHtml` via `dangerouslySetInnerHTML` without `DOMPurify`.
  - `pdfExport.ts:5` writes raw `html` into `element.innerHTML = html`.
  - `CreatePurchaseInvoiceModal.tsx:464` interpolates `${invoiceNumber || ''}` unescaped inside `<title>` in `win.document.write(...)`.
- **Required Patch Fix:**
  1. Escape **every** dynamic field in `printFormatter.ts` (and validate `logoUrl` scheme strictly to `https://`, `http://`, or `data:image/`).
  2. Escape `invoiceNumber` with `esc(...)` in `CreatePurchaseInvoiceModal.tsx:464`.
  3. Sanitize HTML with `DOMPurify.sanitize(...)` before `dangerouslySetInnerHTML` in `PrintPreview.tsx` and before `element.innerHTML` in `pdfExport.ts`.
- **Verification Gate:** Frontend unit tests injecting `<img src=x onerror=alert(1)>` and `</title><script>alert(1)</script>` payloads into shop/customer/invoice fields and verifying zero executable markup in rendered output.

### `S4-02` [HIGH] — Tauri Desktop WebView CSP Disabled (`"csp": null`)
- **Affected Files:**
  - `src-tauri/tauri.conf.json` (line 27)
- **Evidence:** `"csp": null` disables Content Security Policy across the entire Tauri desktop WebView, turning any HTML injection (`S4-01`) into full script execution.
- **Required Patch Fix:** Define an explicit, tested Tauri CSP string in `src-tauri/tauri.conf.json` allowing only `'self'`, required API/WebSocket origins (`https://niazi-server-ghhlf5auoa-el.a.run.app`, `wss://...`, localhost dev), inline styles where required by Tailwind/print preview, and `data:`/`blob:` images — blocking arbitrary inline/remote `<script>` execution.
- **Verification Gate:** Desktop build + smoke test verifying login, live API/WS, printer preview, PDF export, and updater all work with zero CSP violations.

### `S4-03` [MEDIUM] — Plaintext Bearer JWT Stored in Browser `localStorage`
- **Affected Files:**
  - `frontend/src/lib/auth/core/auth.session.ts` (lines 15–17, 43)
  - `frontend/src/lib/tauri/tauriClient.ts` (line 310)
- **Evidence:** Live RS256 Bearer JWT is persisted in plaintext `localStorage` under both `niazi_token` and `niazi_session`.
- **Required Patch Fix:** Mitigate XSS first (`S4-01` + `S4-02`), eliminate duplicate token storage inside `niazi_session`, and plan HttpOnly cookie / Tauri secure-storage token migration for desktop & web sessions.
- **Verification Gate:** Auth session tests confirming single-source token handling and clean purge on logout/expiry.

### `S4-04` [MEDIUM] — Frontend Tests Unwired from `frontend/package.json`
- **Affected Files:**
  - `frontend/package.json`
  - `frontend/tests/financialReportsMockData.test.ts`
  - `frontend/tests/mobileSaleDigitalAccountSelector.test.ts`
- **Evidence:** `frontend/package.json` only has `dev`, `build`, `preview`, and `lint` scripts; neither existing test file is wired into `npm test`.
- **Required Patch Fix:** Add a deterministic `test` script in `frontend/package.json` executing all `frontend/tests/*.test.ts` files and wire it into CI alongside `S1-02`.
- **Verification Gate:** `npm test` in `frontend/` runs and passes all frontend test suites.

### `S4-05` [LOW] — Hardcoded Browser Fallback Staff Roster & Unawaited PDF Export Promise
- **Affected Files:**
  - `frontend/src/lib/tauri/tauriClient.ts` (lines 563–570)
  - `frontend/src/lib/printer/pdfExport.ts` (line 16)
- **Evidence:** `adminListUsers()` returns hardcoded real-looking staff names/IDs in browser fallback mode; `downloadHtmlAsPdf()` omits `return` / `await` on `html2pdf().set(opt).from(element).save()`.
- **Required Patch Fix:**
  1. Return `await html2pdf().set(opt).from(element).save()` in `pdfExport.ts:16`.
  2. Replace hardcoded real staff names in browser fallback with empty list or explicit dev-only mock guard (`import.meta.env.DEV`).
- **Verification Gate:** Unit test verifying `downloadHtmlAsPdf` returns a Promise and propagates errors.

---

## 6. Recommended Stage 5 Execution Batches (On `feature/test-verify-fix-patch2`)

Execute **one batch at a time** with preflight → external backup → implementation → independent read-only audit → exact-path commit:

| Batch | Included Findings | Focus Area | Risk / Priority |
|---|---|---|---|
| **Batch 5A** | `S1-01`, `S2-01` | Financial reporting error integrity + Products/Accessories POS domain isolation | **CRITICAL / FIRST** |
| **Batch 5B** | `S3-01`, `S3-02`, `S3-04` | Digital voucher accounting, HR salary accounting, digital repair payment accounting | **HIGH (Financial Reconciliation)** |
| **Batch 5C** | `S1-05`, `S2-02`, `S3-03`, `S2-03` | Unified `payment_method ↔ account_type` validator across all 7 repos + return cash-movement classification | **HIGH (Consistency)** |
| **Batch 5D** | `S4-01`, `S4-02`, `S4-03`, `S4-05` | Print/PDF XSS escaping + `DOMPurify` + Tauri CSP + PDF promise + fallback cleanup | **HIGH (Desktop/Web Security)** |
| **Batch 5E** | `S1-03`, `S1-04`, `S1-06` | WebSocket origin & active-user check, prod PEM restriction, migration checksum | **MEDIUM (Backend Hardening)** |
| **Batch 5F** | `S1-02`, `S1-07`, `S4-04` | Wire all backend + frontend tests, fix `gate3-regression.test.ts`, add CI workflow | **HIGH (Regression Shield)** |
| **Policy Review** | `S2-04`, `S2-05` | Owner business-rule sign-off on digital refunds & cross-domain exchanges before coding | **Owner Decision First** |

---

## 7. Established Strengths That Must Not Regress

- Pinned RS256 JWT verification & router-level authentication coverage across all 27 backend route modules.
- Parameterized PostgreSQL queries across all 32 repositories.
- WebSocket tenant (`organization_id` / `branch_id`) scoping in `connectionRegistry.ts`.
- Mobile POS digital account posting (`Stage 1D-1`–`1D-3A`), Mobile procurement digital account validation (`Stage 1E-1A`), Mobile sales analytics isolation (`Stage 1E-1B`), Financial closing DRAFT exclusion (`Stage 1E-1C`), Purchase org/branch authorization (`Stage 1E-1D`), and Customer Recovery List batch posting (`Stage 4B`–`4E`).
- Tauri v2 minimal capabilities (`src-tauri/capabilities/default.json`) and signed GitHub Releases updater.
- Protected files & historical branches: keep all 8 historical remote branches untouched and never mix `feature/mobile-app-playstore` into Patch 2.
