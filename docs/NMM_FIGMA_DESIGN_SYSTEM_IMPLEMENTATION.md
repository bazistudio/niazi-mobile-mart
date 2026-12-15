# Niazi Mobile Mart (NMM) — Figma Design System Implementation & Round-Trip Guide

**Document Status:** Authoritative Master Reference  
**Application Baseline:** `v1.4.7` (`ca55c97bb74a747ab1e489e5741ac2ca1711653d`)  
**Repository:** `D:\niazi mobile mart` (`bazistudio/niazi-mobile-mart`)  
**Figma File:** `Niazi Mobile Mart — Complete POS Design System` (`BnlFAwnIo3hDebQrBWIUjW`)

> **Authoritative Synchronization Rule:**  
> **Figma is the approved visual and interaction specification. React/CSS is the executable application implementation. Neither side automatically overwrites the other. Every synchronization must be reviewed and approved.**

---

## 1. Purpose and Scope

This guide is the permanent reference for translating Niazi Mobile Mart (NMM) designs between **Figma** and the **React / Vite / Tailwind CSS** frontend without losing visual consistency, breaking business logic, or rebuilding components from memory.

It governs:
- Design tokens (colors, typography, subtle surfaces, light/dark modes).
- Reusable Figma components and their React `nmm-ui` counterparts.
- Responsive layouts (Desktop `1440×900`, Tablet `768×900`, Mobile `390×844`).
- Interactive prototypes, visual verification, and independent acceptance gates.

---

## 2. Figma File Identity & Page Architecture

- **File Name:** `Niazi Mobile Mart — Complete POS Design System`
- **File Key:** `BnlFAwnIo3hDebQrBWIUjW`
- **Local Plugin Tooling:** `D:\NMM-Figma-Assistant\` (official Figma Desktop Plugin API, `allowedDomains: ["none"]`, zero MCP quota dependency).

| Page ID | Page Name | Role |
|---|---|---|
| `0:1` | `01 — Foundations & Design System` | `NMM Tokens` color variables, typography styles, 13 ComponentSets, 10 standalone Components |
| `1:2` | `02 — Complete POS Application` | Final Shop Admin Dashboard (Desktop/Tablet/Mobile) + Interactive Prototype flows (14 frames, 36 reactions) |
| `1:3` | `03 — Prototype, Responsive & Final QA` | Phase 3 Component Interaction Showcase (`41:2`, 7 verified `ON_CLICK` → `SCROLL_TO` reactions) |

*(Identifiers verified via Figma Desktop Plugin API Mode A/C/D read-back during Phases 3 & 5; Figma was not modified during Phase 7 Task 1.)*

---

## 3. Design Tokens & Typography

### 3.1 Color Tokens (`NMM Tokens` — 27 Variables) & CSS Custom Properties (`frontend/src/index.css`)

| Semantic Token | Light Mode (`:root`) | Dark Mode (`.dark`) | Status in Git |
|---|---|---|---|
| `--color-primary-subtle` | `#e6f4f5` | `#0d3b3e` | **Uncommitted** in `frontend/src/index.css` (L52, L237) |
| `--color-success-subtle` | `#dcfce7` | `#14532d` | **Uncommitted** in `frontend/src/index.css` (L45, L238) |
| `--color-warning-subtle` | `#fef3c7` | `#78350f` | **Uncommitted** in `frontend/src/index.css` (L47, L239) |
| `--color-danger-subtle` | `#fee2e2` | `#7f1d1d` | **Uncommitted** in `frontend/src/index.css` (L49, L240) |
| `--color-info-subtle` | `#dbeafe` | `#1e3a8a` | **Uncommitted** in `frontend/src/index.css` (L51, L241) |

> **Critical Dependency Note:** `NmmBadge.tsx` (L12–16), `NmmKpiCard.tsx` (L15–19), and `NmmAlert.tsx` (L15–18) committed in `ca55c97` directly reference all five `var(--color-*-subtle)` custom properties. `frontend/src/index.css` must be committed in a dedicated token commit before `ca55c97` is built on any clean checkout or CI runner.

### 3.2 Typography Scale (6 Figma Text Styles + CSS Scale)

- **Font Families:** Inter & Poppins (Figma); `--font-family-sans` & `--font-family-mono` (`frontend/src/index.css` L186–187).
- **Scale Tokens:** `--type-heading-lg` (`--text-2xl`), `--type-heading-md` (`--text-xl`), `--type-heading-sm` (`--text-lg`), `--type-body` (`--text-sm`), `--type-label` (`--text-xs`), `--type-caption` (`11px`), plus `--leading-tight` (`1.25`), `--leading-normal` (`1.5`), `--leading-relaxed` (`1.625`).

---

## 4. Figma Component Inventory (`23` Reusable Definitions, `84` Variants)

Verified via Mode A Read-Only Audit on Page `0:1`:
- **13 ComponentSets** (multi-variant interactive/semantic primitives: Buttons, Inputs, Badges, Alerts, KPI Cards, Tabs/Filters, Navigation items, Form controls, Table/Status elements).
- **10 Standalone Components** (structural shells, headers, cards, empty states, dividers, section wrappers).
- **84 Total Variants** across all ComponentSets, using native Auto Layout and `NMM Tokens` variable bindings.

---

## 5. React Component Inventory (`frontend/src/components/nmm-ui/`)

Committed in `ca55c97bb74a747ab1e489e5741ac2ca1711653d`:

| File | Exported Component | Status | Active Dashboard Usage |
|---|---|---|---|
| `NmmButton.tsx` | `NmmButton` | Implemented & Verified | `ShopAdminDashboard.tsx` (Daily Invoices CTA) |
| `NmmBadge.tsx` | `NmmBadge` | Implemented & Verified | `ExecutiveKpiCard.tsx`, `BusinessAlertsSection.tsx` |
| `NmmKpiCard.tsx` | `NmmKpiCard` | Implemented & Verified (P3 a11y fixed) | `ExecutiveKpiCard.tsx` (all 10 executive KPI cards) |
| `NmmAlert.tsx` | `NmmAlert` | Implemented & Verified (P3 a11y fixed) | `BusinessAlertsSection.tsx` (nominal + active alerts) |
| `NmmInput.tsx` | `NmmInput` | Implemented (build-verified; 0 active call sites) | Ready for future form adoption (`SearchInput` preserved) |
| `NmmEmptyState.tsx` | `NmmEmptyState` | Implemented (build-verified; 0 active call sites) | Ready for future empty-list adoption |
| `index.ts` | Barrel exports | Implemented & Verified | Imported via `@/components/nmm-ui` |

**Files Modified in `ca55c97`:**
1. `frontend/src/features/dashboard/components/shop-admin/ShopAdminDashboard.tsx`
2. `frontend/src/components/layout/Topbar.tsx`
3. `frontend/src/features/organization/components/dashboard/ExecutiveKpiCard.tsx`
4. `frontend/src/features/organization/components/dashboard/BusinessAlertsSection.tsx`

---

## 6. Figma-to-React Mapping Table

| Figma Component / Spec | React Equivalent | Implementation Status |
|---|---|---|
| Button (ComponentSet) | `NmmButton` | **Implemented & Verified** |
| Badge / Status Pill (ComponentSet) | `NmmBadge` | **Implemented & Verified** |
| KPI Card (ComponentSet) | `NmmKpiCard` + `ExecutiveKpiCard` | **Implemented & Verified** |
| Alert Banner (ComponentSet) | `NmmAlert` + `BusinessAlertsSection` | **Implemented & Verified** |
| Text Input (ComponentSet) | `NmmInput` | **Implemented (not yet adopted in screens)** |
| Empty State (Standalone) | `NmmEmptyState` | **Implemented (not yet adopted in screens)** |
| Remaining 17 Figma Components (Modals, Tables, Drawers, Sidebars, Tabs, Selects, etc.) | Existing feature-local components | **Designed in Figma — Not yet unified in `nmm-ui`** |

---

## 7. React-to-Figma Mapping Table

| React / Vite Artifact | Figma Representation | Transfer Rule |
|---|---|---|
| Verified Vite screenshots (`1440×900`, `768×900`, `390×844`) | Visual reference captures (`D:\NMM-Figma-Assistant\phase5-captures\`) | Capture clean Light Mode states before reconstructing frames |
| `frontend/src/index.css` token values | `NMM Tokens` variable collection (Page `0:1`) | Sync hex values only after token review |
| `nmm-ui` component props & states | ComponentSet variants (Page `0:1`) | Mirror approved states/variants; never paste raw TSX into Figma |
| `Topbar.tsx` & `ShopAdminDashboard.tsx` layout | Editable Auto Layout frames `46:298`, `46:387`, `46:453` (Page `1:2`) | Represent layout & navigation; never transfer backend/DB/business logic |

---

## 8. Desktop, Tablet & Mobile Dashboard References (Page `1:2`)

| Viewport | Dimensions | Figma Frame ID | Figma Frame Name |
|---|---|---|---|
| Desktop | `1440 × 900` | `46:298` | `NMM — Final Shop Admin Dashboard — Light Mode` |
| Tablet | `768 × 900` | `46:387` | `NMM — Final Shop Admin Dashboard — Tablet` |
| Mobile | `390 × 844` | `46:453` | `NMM — Final Shop Admin Dashboard — Mobile` |

---

## 9. Prototype & Interaction Architecture (Page `1:2`)

- **3 Flow Starting Points:** `46:298` (Desktop), `46:387` (Tablet), `46:453` (Mobile).
- **14 Prototype Destination & Overlay Frames:**
  - Daily Invoices: `47:522` (List), `47:531` (Detail).
  - New Sale Demo Flow: `47:540` (Entry), `47:549` (Review), `47:558` (Confirmation).
  - Module Destinations: `47:565` (Sales & Analytics), `47:572` (Inventory & Stock), `47:579` (Customers & Receivables), `47:586` (Suppliers & Payables), `47:593` (Repairs & Lab), `47:600` (HR & Staff).
  - Overlays: `47:611` (Branch Selector), `47:617` (Global Search), `47:623` (Mobile Navigation).
- **36 Verified Reactions:** `ON_CLICK` → `NAVIGATE` / `OVERLAY` / `CLOSE` (`36/36` read-back verified, `0` errors).
- **Phase 3 Showcase (Page `1:3`):** Frame `41:2` with `7` verified `ON_CLICK` → `SCROLL_TO` reactions.

---

## 10. Token Synchronization Rules

1. Every semantic color used in `nmm-ui` must exist in both `NMM Tokens` (Figma) and `frontend/src/index.css` (`:root` + `.dark`).
2. Never ship a component referencing a `var(--token)` that is uncommitted or missing from `index.css`.
3. Additive token changes require a dedicated, auditable diff; existing token renames require a cross-codebase impact audit.

---

## 11. Component Synchronization Rules

1. Build reusable primitives in `frontend/src/components/nmm-ui/` first, exported via `index.ts`.
2. Adopt progressively into existing feature components without rewriting business logic or state hooks.
3. Never duplicate existing Figma ComponentSets; reuse live component instances (`createInstance()`).

---

## 12. Responsive Design Implementation Rules

- Validate every redesigned screen at **3 mandatory viewports**: Desktop (`1440×900`), Tablet (`768×900`), and Mobile (`390×844`).
- Preserve the `Topbar.tsx` responsive contract (`pl-14 pr-3 lg:px-6`, `min-h-12 h-auto lg:h-12`, `flex-wrap lg:flex-nowrap`) so the mobile drawer button (`≡`), `SearchInput`, `ShopSwitcher`, and `Online` pill never overlap.

---

## 13. Accessibility Requirements

- Interactive cards (`NmmKpiCard` with `onClick`) must use native `<button type="button">` with HTML5-valid phrasing internals (`<span>`) and `focus-visible` rings — never bare `<div role="button">` without keyboard handling.
- Never nest block alert containers (`<div role="alert">`) inside `<button>`; place a separate accessible `<button type="button" aria-label="...">` inside the alert's `action` slot (as enforced in `BusinessAlertsSection.tsx`).
- Form inputs (`NmmInput`) must preserve `htmlFor`/`id` association and `aria-invalid={Boolean(error)}`.

---

## 14. Business Logic Preservation Requirements & Permanent Safeguards

1. **No backend/API/DB/accounting modifications** during visual redesign unless separately authorized.
2. **No broad source replacement** from Figma-generated code.
3. **Preserve existing component APIs and application behavior** (routes, modals, permissions such as `cc.perms.canViewSales`).
4. **Keep online-first production architecture** — no accidental migration of the application to offline-first.
5. **No unapproved Dark Mode redesign** (Light Mode is the current target; Dark Mode must remain unbroken and separately audited before redesign).
6. **No unapproved changes** to customer balances, sales, purchases, payroll, or inventory logic.
7. **Every module must undergo independent validation** (read-only audit + build + responsive visual check) before commit/merge.

---

## 15. Future Module Implementation Workflow (Figma → React)

1. **Preflight Audit:** Verify Git baseline, protected files, and existing module business logic.
2. **Design Spec Review:** Confirm Figma tokens, ComponentSet variants, and responsive frames.
3. **Scoped Implementation:** Add/extend `nmm-ui` primitives, then adopt into target module views without touching API/store/accounting logic.
4. **Build & A11y Verification:** Run `npm --prefix frontend run build` and static accessibility checks.
5. **Independent Audit & Isolated Commit:** Audit exact diff and SHA-256 manifest before committing.

---

## 16. Figma Redesign Workflow (React → Figma)

1. Capture clean Vite screenshots at `1440×900`, `768×900`, and `390×844`.
2. Run Mode A Read-Only Audit in `D:\NMM-Figma-Assistant` to verify baseline integrity.
3. Update or add frames on Page `1:2` using existing ComponentSet instances from Page `0:1` (duplicate-guarded).
4. Wire prototype interactions and verify read-back (`errors: []`).

---

## 17. Screenshot Capture & Visual Comparison Standards

- Store local captures outside the NMM Git repository (e.g., `D:\NMM-Figma-Assistant\phase5-captures\`).
- Capture exact viewports (`1440×900`, `768×900`, `390×844`) in Light Mode with zero console/runtime errors.
- Record pixel dimensions and SHA-256 hashes for auditability.

---

## 18. Independent Validation & Acceptance Gates

Every design-system phase requires:
1. **Preflight Gate:** Repo root, branch, HEAD, `git status --short`, protected-path check.
2. **Build Gate:** `npm --prefix frontend run build` exit `0` + `git diff --check` exit `0`.
3. **Browser / Visual Gate:** 3-viewport Light Mode verification (plus Dark Mode when Dark Mode is in scope).
4. **Post-Commit Gate:** Exact commit manifest, parent SHA, and blob/CRLF SHA-256 verification.

---

## 19. Design-System Versioning & Change Management

- Track design-system milestones by Git commit SHA and NMM release tag (current baseline: `v1.4.7` + `ca55c97`).
- Keep design-system UI commits isolated from backend/accounting/migration commits.
- Never mix protected pre-existing working-tree files into design-system commits.

---

## 20. Known Limitations & Outstanding Work

- **`frontend/src/index.css` Token Commit Pending:** The 5 `--color-*-subtle` tokens (Light & Dark) and typography scale variables are currently uncommitted and must be committed before pushing `ca55c97` for clean-checkout compatibility.
- **Dark Mode Browser Verification:** Not yet separately browser-verified for the Phase 4 dashboard.
- **Remaining 17 Figma Components:** Designed in Figma (`0:1`) but not yet extracted into `frontend/src/components/nmm-ui/`.

---

## 21. Proposed Future Module Implementation Roadmap

*(Proposed sequence only — not authorization to modify these modules.)*

1. **Shop Admin Dashboard** *(Phase 4 complete; `index.css` token commit pending)*
2. **Sales and Daily Invoices**
3. **Mobile Inventory and Stock**
4. **Customers and Receivables**
5. **Suppliers and Payables**
6. **Repairs and Service Centre**
7. **HR and Staff**
8. **Reports and Settings**
9. **Remaining Application Screens**
